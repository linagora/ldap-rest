/**
 * @module plugins/twake/lifecycleSchedule
 *
 * A scheduled task acting on the lifecycle dates an administrator sets on an
 * account: it disables the account on its disable date, and deletes it on its
 * deletion date. The deletion goes through the normal delete path, so
 * `core/ldap/trash` moves it to the trash when loaded, and the usual
 * `onLdapEntryChange` / lifecycle events fire for both transitions.
 *
 * The dates and the states are read by schema role, as `core/ldap/accountLifecycle`
 * reads them: `accountDisableDate` and `accountExpiry` for the dates,
 * `accountStatus` with its named `states` for the target state. The disable
 * date attribute may also be named by `--twake-lifecycle-disable-at-attribute`,
 * which takes precedence over the role when set.
 *
 * Ahead of either date, it raises `onLifecycleDue` once per account, kind,
 * date and reminder delay (`--twake-lifecycle-reminder-days`, or the account's
 * own `accountReminderDays` value), recorded in `core/storage`.
 *
 * `GET /v1/lifecycle/upcoming` reads, scoped to the caller's branches, what is
 * due in the coming days, for the console's upcoming view.
 *
 * See `docs/usage/plugins/twake/lifecycle-schedule.md`.
 */
import { Type, type Static } from '@sinclair/typebox';
import type { Express, Request } from 'express';

import DmPlugin, { defineRoute, type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import { roleAttribute, type Schema } from '../../config/schema.js';
import type { Hooks, LifecycleDue } from '../../hooks.js';
import { ServiceUnavailableError } from '../../lib/errors.js';
import type {
  AttributesList,
  AttributeValue,
  ModifyRequest,
  SearchResult,
} from '../../lib/ldapActions.js';
import {
  escapeLdapFilter,
  isDnSyntax,
  normalizeDn,
  organizationLink,
} from '../../lib/utils.js';
import { startOfUtcDay } from '../ldap/enterpriseRules.js';
import type Storage from '../storage.js';

import {
  first,
  isTombstone,
  lifecycleAttributes,
  parseDeletedAt,
  valueOf,
} from './lifecycleAttributes.js';
import {
  twakeLifecycleScheduleOptions,
  twakeLifecycleScheduleOptionsOf,
} from './twakeLifecycleSchedule.options.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Window of `GET /upcoming` when the caller names none. */
const DEFAULT_DAYS = 7;
/** Entries `GET /upcoming` returns at most when the caller names no limit. */
const DEFAULT_LIMIT = 100;
/** Storage namespace of the reminders already raised. */
const REMINDERS = 'lifecycleReminder';
/** Longest reminder delay, in days, as long as the `upcoming` window. */
const MAX_REMINDER_DAYS = 3660;

export const UpcomingQuery = Type.Object({
  days: Type.Optional(Type.Integer({ minimum: 1, maximum: 3660 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
});

/**
 * An account due in the window. Its organization link, when it has one, is
 * under the attribute the entity's schema gives the `organizationLink` role
 * (`twakeDepartmentLink` in Twake), as an entry read would.
 */
export const UpcomingEntry = Type.Object(
  {
    dn: Type.String(),
    id: Type.String(),
    entity: Type.String(),
    displayName: Type.Optional(Type.String()),
    disableOn: Type.Optional(Type.String()),
    deletionDate: Type.Optional(Type.String()),
  },
  { additionalProperties: Type.String() }
);

export const UpcomingResponse = Type.Object({
  days: Type.Integer(),
  upcoming: Type.Array(UpcomingEntry),
  truncated: Type.Boolean(),
});

type UpcomingEntryType = Static<typeof UpcomingEntry>;

/** The part of a flat entity this plugin reads. */
interface FlatEntity {
  singularName: string;
  pluralName: string;
  base: string;
  mainAttribute: string;
  schema?: Schema;
}

/** The attributes and values a user entity carries its lifecycle in. */
interface LifecycleSlots {
  statusAttr?: string;
  enabledValue?: string;
  disabledValue?: string;
  disableAttr?: string;
  deletionAttr?: string;
  /** The account's own reminder delays, overriding the configured ones */
  reminderAttr?: string;
}

/** A reminder found due, before it is raised. */
type Reminder = LifecycleDue & { key: string };

/**
 * `--twake-lifecycle-reminder-days`, each a whole number of days. A value that
 * is not one stops the server: read as nothing, the reminders it asked for
 * would never be raised.
 */
export function parseReminderDays(values: readonly string[]): number[] {
  const days = values.map(value => {
    const n = /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
    if (!(n >= 1 && n <= MAX_REMINDER_DAYS))
      throw new Error(
        `--twake-lifecycle-reminder-days: "${value}" is not a number of days between 1 and ${MAX_REMINDER_DAYS}`
      );
    return n;
  });
  return [...new Set(days)].sort((a, b) => a - b);
}

/**
 * The delays an account's `accountReminderDays` value sets, or undefined when
 * it sets none. A `0` among them means no reminder, whatever else is there;
 * a value that is not a whole number up to the option's bound is skipped.
 */
function accountReminderDays(
  value: AttributeValue | undefined
): number[] | undefined {
  const values = (
    value === undefined ? [] : Array.isArray(value) ? value : [value]
  )
    .map(v => v.toString().trim())
    .filter(v => /^\d+$/.test(v))
    .map(Number)
    .filter(n => n <= MAX_REMINDER_DAYS);
  if (values.length === 0) return undefined;
  if (values.includes(0)) return [];
  return [...new Set(values)].sort((a, b) => a - b);
}

export default class TwakeLifecycleSchedule extends DmPlugin {
  static optionDefinitions = twakeLifecycleScheduleOptions;

  name = 'twakeLifecycleSchedule';
  roles: Role[] = ['api', 'configurable'] as const;
  configApiKey = 'lifecycle';

  dependencies = {
    ldapFlatGeneric: 'core/ldap/flatGeneric',
  };

  private timer?: ReturnType<typeof setInterval>;
  /** Set while a run is going, so a slow one is not overlapped by the next. */
  private running = false;
  private readonly reminderDays: number[];

  constructor(server: DM) {
    super(server);
    this.reminderDays = parseReminderDays(
      this.options(twakeLifecycleScheduleOptions).twake_lifecycle_reminder_days
    );
  }

  hooks: Hooks = {
    // The sweep deletes as the server, so the date is judged when it is set,
    // as the deletion it asks for. A creation is not: there is no entry yet
    // to refuse the deletion of.
    ldapmodifyrequest: async ([dn, changes, op, req]) => {
      if (req && (await this.schedulesDeletion(dn, changes)))
        await this.server.ldap.authorize('ldapdeleterequest', [dn, req]);
      return [dn, changes, op, req];
    },
  };

  /**
   * Whether a modify gives an entry a deletion date it does not hold yet. The
   * attribute alone tells, whatever branch the entry is in: it may be moved
   * into a swept one later.
   */
  private async schedulesDeletion(
    dn: string,
    changes: ModifyRequest
  ): Promise<boolean> {
    for (const entity of this.userEntities()) {
      const attr = roleAttribute(entity.schema, 'accountExpiry');
      if (!attr) continue;
      const dates = [
        ...writtenValues(changes.add, attr),
        ...writtenValues(changes.replace, attr),
      ];
      if (dates.length === 0) continue;
      // As the server: the judgement's own read. Unread, the date is a new one
      const stored = (await this.server.ldap.system
        .search({ paged: false, scope: 'base', attributes: [attr] }, dn)
        .catch(() => undefined)) as SearchResult | undefined;
      const held = writtenValues(stored?.searchEntries[0], attr);
      if (dates.some(date => !held.includes(date))) return true;
    }
    return false;
  }

  /**
   * Arm the task on a plain interval. The sweep is idempotent, so no clock
   * alignment is needed; the first tick, one interval in, catches up on dates
   * that passed while the server was down. Unreferenced, so a server with
   * nothing else to do still exits.
   */
  init(): void {
    const {
      twake_lifecycle_schedule_enabled: enabled,
      twake_lifecycle_schedule_interval: interval,
    } = this.options(twakeLifecycleScheduleOptions);
    if (!enabled) {
      this.logger.info(`${this.name}: disabled, no scheduled lifecycle action`);
      return;
    }
    this.timer = setInterval(() => this.runSafely(), interval * 1000);
    this.timer.unref?.();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Without `core/storage` nothing remembers which reminders were raised, so
   * every run, and every restart, would raise them again.
   */
  assertComposition(): void {
    if (!this.remindersOn()) return;
    if (!this.server.loadedPlugins['storage'])
      throw new Error(
        `${this.name}: reminders (--twake-lifecycle-reminder-days, or an accountReminderDays role) need core/storage loaded, to raise each one once`
      );
  }

  /** Whether the task runs, and any account may have a reminder delay. */
  private remindersOn(): boolean {
    return (
      this.options(twakeLifecycleScheduleOptions)
        .twake_lifecycle_schedule_enabled &&
      (this.reminderDays.length > 0 ||
        this.userEntities().some(entity => this.slotsOf(entity)?.reminderAttr))
    );
  }

  afterLoad(): void {
    if (this.remindersOn() && !this.hookBus.has('onLifecycleDue'))
      this.logger.warn(
        `${this.name}: reminders are configured but nothing subscribes to onLifecycleDue (core/twake/lifecycleEvents with disableDue or deletionDue rules), none will be raised`
      );
    if (!this.searchesFiltered())
      this.logger.warn(
        `${this.name}: nothing filters searches (no ldapsearchfilter hook), ${this.config.api_prefix}/v1/lifecycle/upcoming will refuse every request`
      );
    for (const entity of this.userEntities()) {
      const slots = this.slotsOf(entity);
      if (
        slots &&
        slots.disableAttr &&
        slots.disabledValue &&
        !slots.enabledValue
      )
        this.logger.warn(
          `${this.name}: ${entity.pluralName} declare no enabled state, so no account there is ever disabled`
        );
    }
  }

  /**
   * Whether a hook actually narrows searches to the caller. The `upcoming`
   * read is only safe behind one; an authorization plugin's mere presence is
   * not it (one loaded without its config scopes nothing).
   */
  private searchesFiltered(): boolean {
    return this.hookBus.has('ldapsearchfilter');
  }

  getConfigApiData(): Record<string, unknown> {
    const opts = twakeLifecycleScheduleOptionsOf(this.config);
    const entities: Record<string, unknown> = {};
    for (const entity of this.userEntities()) {
      const slots = this.slotsOf(entity);
      if (!slots) continue;
      entities[entity.pluralName] = {
        status: slots.statusAttr,
        disableDate: slots.disableAttr,
        deletionDate: slots.deletionAttr,
        reminderDays: slots.reminderAttr,
      };
    }
    return {
      enabled: opts.twake_lifecycle_schedule_enabled,
      intervalSeconds: opts.twake_lifecycle_schedule_interval,
      reminderDays: this.reminderDays,
      entities,
      endpoints: {
        upcoming: `${this.config.api_prefix}/v1/lifecycle/upcoming`,
      },
    };
  }

  api(app: Express): void {
    /**
     * @openapi
     * summary: Scheduled lifecycle actions due soon
     * description: |
     *   Lists accounts whose disable date or deletion date falls within the
     *   coming `days` (7 by default), as the sweeps act on them: a disable
     *   date only on an account still enabled, a deletion date whatever the
     *   state, a tombstone excepted. Each account carries its organization
     *   link, under the attribute its schema gives the `organizationLink`
     *   role. Requires an authorization plugin that
     *   filters searches (answers `503` with none); the listing is only as
     *   scoped to the caller as that plugin is configured to be.
     * tags:
     *   - Twake
     * parameters:
     *   - in: query
     *     name: days
     *     schema: { type: integer, minimum: 1, maximum: 3660, default: 7 }
     *   - in: query
     *     name: limit
     *     schema: { type: integer, minimum: 1, maximum: 1000, default: 100 }
     * responses:
     *   '200':
     *     description: The scheduled actions due in the window.
     */
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/lifecycle/upcoming`,
      query: UpcomingQuery,
      responses: { 200: UpcomingResponse },
      handler: async ({ req, res, query }) => {
        // The window reads across every branch; only an ldapsearchfilter hook
        // keeps a result to the caller's own. Without one the read would be
        // unscoped, so it is refused rather than served open.
        if (!this.searchesFiltered())
          throw new ServiceUnavailableError(
            `${this.name}: ${this.config.api_prefix}/v1/lifecycle/upcoming needs a search-filtering authorization plugin`
          );
        const days = query.days ?? DEFAULT_DAYS;
        const limit = query.limit ?? DEFAULT_LIMIT;
        res.json(await this.upcoming(req, days, limit));
      },
    });
    this.logger.info(
      `${this.name}: upcoming at ${this.config.api_prefix}/v1/lifecycle/upcoming`
    );
  }

  /** Run the disable, delete and reminder sweeps now. */
  async run(): Promise<{
    disabled: number;
    deleted: number;
    reminded: number;
  }> {
    let disabled = 0;
    let deleted = 0;
    let reminded = 0;
    const reminders: Reminder[] = [];
    for (const entity of this.userEntities()) {
      const slots = this.slotsOf(entity);
      if (!slots) continue;
      // The two sweeps are independent: a disable sweep that fails on one
      // entity still lets the delete sweep, and the next entity, run.
      try {
        disabled += await this.disableDue(entity, slots);
      } catch (err: unknown) {
        this.logger.warn(
          `${this.name}: disable sweep failed on ${entity.base}: ${String(err)}`
        );
      }
      try {
        deleted += await this.deleteDue(entity, slots);
      } catch (err: unknown) {
        this.logger.warn(
          `${this.name}: delete sweep failed on ${entity.base}: ${String(err)}`
        );
      }
      try {
        reminders.push(...(await this.remindersDue(entity, slots)));
      } catch (err: unknown) {
        this.logger.warn(
          `${this.name}: reminder sweep failed on ${entity.base}: ${String(err)}`
        );
      }
    }
    if (reminders.length) reminded = await this.remind(reminders);
    if (disabled || deleted || reminded)
      this.logger.info(
        `${this.name}: disabled ${disabled}, deleted ${deleted}, reminded ${reminded}`
      );
    return { disabled, deleted, reminded };
  }

  private runSafely(): void {
    if (this.running) return;
    this.running = true;
    this.run()
      .catch((err: unknown) =>
        this.logger.warn(`${this.name}: scheduled run failed: ${String(err)}`)
      )
      .finally(() => {
        this.running = false;
      });
  }

  private userEntities(): FlatEntity[] {
    const flat = this.server.loadedPlugins['ldapFlatGeneric'] as
      { instances?: FlatEntity[] } | undefined;
    return flat?.instances ?? [];
  }

  private slotsOf(entity: FlatEntity): LifecycleSlots | undefined {
    const schema = entity.schema;
    const statusAttr = roleAttribute(schema, 'accountStatus');
    const states = statusAttr
      ? schema?.attributes[statusAttr]?.states
      : undefined;
    const valueFor = (name: string): string | undefined =>
      states && Object.hasOwn(states, name) ? String(states[name]) : undefined;
    const enabledValue = valueFor('enabled');
    const disabledValue = valueFor('disabled');
    const disableAttr =
      lifecycleAttributes(this.config).disableAt ||
      roleAttribute(schema, 'accountDisableDate');
    const deletionAttr = roleAttribute(schema, 'accountExpiry');
    const reminderAttr = roleAttribute(schema, 'accountReminderDays');
    // The enabled value is needed too: the sweep disables only accounts still
    // in it, so an account already sunk to another state is never overwritten.
    const canDisable = Boolean(
      statusAttr && enabledValue && disabledValue && disableAttr
    );
    if (!deletionAttr && !canDisable) return undefined;
    return {
      statusAttr,
      enabledValue,
      disabledValue,
      disableAttr,
      deletionAttr,
      reminderAttr,
    };
  }

  /** Accounts the disable sweep acts on, once their date has come. */
  private static disableFilter({
    statusAttr,
    enabledValue,
    disabledValue,
    disableAttr,
  }: LifecycleSlots): string | undefined {
    if (!statusAttr || !enabledValue || !disabledValue || !disableAttr)
      return undefined;
    // Only accounts still enabled: one already disabled, or sunk to another
    // state, is left as it is.
    return `(&(${disableAttr}=*)(${statusAttr}=${escapeLdapFilter(enabledValue)}))`;
  }

  /** Accounts the delete sweep acts on, once their date has come. */
  private deletionFilter({ deletionAttr }: LifecycleSlots): string | undefined {
    if (!deletionAttr) return undefined;
    // When `twake/tombstone` soft-deletes in place and keeps the deletion
    // date, a tombstone would match again every run and its delete replay a
    // no-op; skipping the already-marked keeps that out of the sweep.
    const { deleted: tombstoneAttr, deletedValue } = lifecycleAttributes(
      this.config
    );
    const notTombstoned = tombstoneAttr
      ? `(!(${tombstoneAttr}=${escapeLdapFilter(deletedValue)}))`
      : '';
    return `(&(${deletionAttr}=*)${notTombstoned})`;
  }

  private async disableDue(
    entity: FlatEntity,
    slots: LifecycleSlots
  ): Promise<number> {
    const filter = TwakeLifecycleSchedule.disableFilter(slots);
    const { statusAttr, disabledValue, disableAttr } = slots;
    if (!filter || !statusAttr || !disabledValue || !disableAttr) return 0;
    const due = await this.dueEntries(entity, disableAttr, filter, [
      statusAttr,
    ]);
    let disabled = 0;
    for (const { dn } of due) {
      try {
        // Clear the date in the same modify: the account is no longer matched,
        // so re-enabling it by hand is not undone the next run.
        await this.server.ldap.system.modify(dn, {
          replace: { [statusAttr]: disabledValue },
          delete: { [disableAttr]: [] },
        });
        disabled += 1;
        this.logger.info(`${this.name}: disabled ${dn}`);
      } catch (err: unknown) {
        this.logger.warn(
          `${this.name}: could not disable ${dn}: ${String(err)}`
        );
      }
    }
    return disabled;
  }

  private async deleteDue(
    entity: FlatEntity,
    slots: LifecycleSlots
  ): Promise<number> {
    const filter = this.deletionFilter(slots);
    const { deletionAttr } = slots;
    if (!filter || !deletionAttr) return 0;
    const due = await this.dueEntries(entity, deletionAttr, filter, []);
    let deleted = 0;
    for (const { dn, raw } of due) {
      // Strip the date on the live entry first, so the copy that lands in the
      // trash carries none: a later restore is not re-deleted at once.
      try {
        await this.server.ldap.system.modify(dn, {
          delete: { [deletionAttr]: [] },
        });
      } catch (err: unknown) {
        this.logger.warn(
          `${this.name}: could not clear the deletion date of ${dn}, not deleting it: ${String(err)}`
        );
        continue;
      }
      try {
        await this.server.ldap.system.delete(dn);
        deleted += 1;
        this.logger.info(`${this.name}: deleted ${dn}`);
      } catch (err: unknown) {
        // Put the date back so the next run retries; if even that fails, say
        // the date is now gone so the account is not silently stranded.
        try {
          await this.server.ldap.system.modify(dn, {
            add: { [deletionAttr]: raw },
          });
          this.logger.warn(
            `${this.name}: could not delete ${dn}, its deletion date is kept for a later run: ${String(err)}`
          );
        } catch (restoreErr: unknown) {
          this.logger.warn(
            `${this.name}: could not delete ${dn} and could not restore its deletion date (now cleared): ${String(err)}; ${String(restoreErr)}`
          );
        }
      }
    }
    return deleted;
  }

  /**
   * The entries under an entity's branch whose date in `dateAttr` is today or
   * earlier, each with that raw date. Collected before any write, so the paged
   * search is not disturbed by the deletes and modifies it drives.
   */
  private async dueEntries(
    entity: FlatEntity,
    dateAttr: string,
    filter: string,
    extra: string[]
  ): Promise<{ dn: string; raw: string }[]> {
    const today = startOfUtcDay();
    const due: { dn: string; raw: string }[] = [];
    for await (const row of this.datedEntries(
      entity,
      dateAttr,
      filter,
      extra
    )) {
      const raw = first(valueOf(row, dateAttr));
      const date = dateOf(row, dateAttr);
      if (raw !== undefined && date !== undefined && date <= today)
        due.push({ dn: row.dn as string, raw });
    }
    return due;
  }

  private async *datedEntries(
    entity: FlatEntity,
    dateAttr: string,
    filter: string,
    extra: string[]
  ): AsyncGenerator<Record<string, AttributeValue>> {
    // As the server: a scheduled task acts for nobody in particular and must
    // see every branch.
    const pages = (await this.server.ldap.system.search(
      {
        scope: 'sub',
        filter,
        attributes: [entity.mainAttribute, dateAttr, ...extra],
        paged: { pageSize: 100 },
      },
      entity.base
    )) as AsyncGenerator<SearchResult>;
    for await (const page of pages)
      for (const entry of page.searchEntries) yield entry;
  }

  /**
   * The reminders due on an entity's accounts: for each date still to come,
   * the smallest of the account's delays that its days left have reached.
   * Only that one: the larger ones passed unseen (a date set late, a server
   * down) are not worth raising beside it, and are never due again.
   */
  private async remindersDue(
    entity: FlatEntity,
    slots: LifecycleSlots
  ): Promise<Reminder[]> {
    const { reminderAttr } = slots;
    if (this.reminderDays.length === 0 && !reminderAttr) return [];
    // Nothing to raise them to: left for a run that has a subscriber.
    if (!this.hookBus.has('onLifecycleDue')) return [];
    const today = startOfUtcDay();
    const reminders: Reminder[] = [];
    const kinds: [LifecycleDue['kind'], string | undefined, string?][] = [
      [
        'disable',
        slots.disableAttr,
        TwakeLifecycleSchedule.disableFilter(slots),
      ],
      ['deletion', slots.deletionAttr, this.deletionFilter(slots)],
    ];
    for (const [kind, dateAttr, filter] of kinds) {
      if (!dateAttr || !filter) continue;
      for await (const row of this.datedEntries(
        entity,
        dateAttr,
        filter,
        reminderAttr ? [reminderAttr] : []
      )) {
        const day = dateOf(row, dateAttr);
        if (day === undefined) continue;
        const daysLeft = Math.round((day - today) / DAY_MS);
        if (daysLeft < 1) continue;
        const delays =
          (reminderAttr
            ? accountReminderDays(valueOf(row, reminderAttr))
            : undefined) ?? this.reminderDays;
        const reminderDays = delays.find(d => d >= daysLeft);
        if (reminderDays === undefined) continue;
        const dn = row.dn as string;
        const dueAt = new Date(day);
        reminders.push({
          dn,
          kind,
          dueAt,
          daysLeft,
          reminderDays,
          key: [
            kind,
            normalizeDn(dn),
            dueAt.toISOString().slice(0, 10),
            reminderDays,
          ].join('|'),
        });
      }
    }
    return reminders;
  }

  /**
   * Raise each reminder not raised yet, and record it until its date is
   * past. Recorded only once a subscriber took it and none threw; any other
   * is raised again at the next run. Counted once recorded.
   */
  private async remind(reminders: Reminder[]): Promise<number> {
    const store = this.requirePlugin<Storage>('storage')?.store;
    if (!store) return 0;
    let reminded = 0;
    for (const { key, ...due } of reminders) {
      let taken: boolean;
      try {
        // A store that cannot answer raises nothing: an outage must not turn
        // into a reminder on every run.
        if ((await store.get(REMINDERS, key)) !== null) continue;
        taken = (await this.hookBus.callStrict('onLifecycleDue', due)).includes(
          true
        );
      } catch (err: unknown) {
        this.logger.warn(
          `${this.name}: reminder of the ${due.kind} of ${due.dn} not raised, retried next run: ${String(err)}`
        );
        continue;
      }
      if (!taken) {
        this.logger.debug(
          `${this.name}: no subscriber took the reminder of the ${due.kind} of ${due.dn}`
        );
        continue;
      }
      try {
        await store.set(
          REMINDERS,
          key,
          new Date().toISOString(),
          due.dueAt.getTime() + DAY_MS
        );
      } catch (err: unknown) {
        this.logger.warn(
          `${this.name}: raised the reminder of the ${due.kind} of ${due.dn} but could not record it, the next run raises it again: ${String(err)}`
        );
        continue;
      }
      reminded += 1;
      this.logger.info(
        `${this.name}: reminded the ${due.kind} of ${due.dn} in ${due.daysLeft} day(s)`
      );
    }
    return reminded;
  }

  private async upcoming(
    req: Request,
    days: number,
    limit: number
  ): Promise<Static<typeof UpcomingResponse>> {
    const today = startOfUtcDay();
    const cutoff = today + days * DAY_MS;
    const upcoming: UpcomingEntryType[] = [];
    let truncated = false;
    let full = false;
    const tombstone = lifecycleAttributes(this.config);
    for (const entity of this.userEntities()) {
      if (full) break;
      const slots = this.slotsOf(entity);
      if (!slots) continue;
      // What each sweep acts on, so the view never announces what the task
      // will skip: a disable only on an account still enabled
      const disableFilter = TwakeLifecycleSchedule.disableFilter(slots);
      const deletionFilter = this.deletionFilter(slots);
      const filters = [disableFilter, deletionFilter].filter((f): f is string =>
        Boolean(f)
      );
      if (filters.length === 0) continue;
      const disableAttr = disableFilter ? slots.disableAttr : undefined;
      const deletionAttr = deletionFilter ? slots.deletionAttr : undefined;
      const { statusAttr, enabledValue } = slots;
      const displayAttr = roleAttribute(entity.schema, 'displayName');
      const linkAttr =
        roleAttribute(entity.schema, 'organizationLink') ||
        this.config.ldap_organization_link_attribute;
      const filter =
        filters.length === 1 ? filters[0] : `(|${filters.join('')})`;
      // Request-bound, so an ldapsearchfilter hook narrows the result to the
      // caller; how much it narrows is the authorization plugin's to decide.
      const pages = (await this.server.ldap.search(
        {
          scope: 'sub',
          filter,
          attributes: [
            entity.mainAttribute,
            ...[
              disableAttr,
              deletionAttr,
              disableAttr ? statusAttr : undefined,
              deletionAttr ? tombstone.deleted : undefined,
              displayAttr,
              linkAttr,
            ].filter((a): a is string => Boolean(a)),
          ],
          paged: { pageSize: 100 },
        },
        entity.base,
        req
      )) as AsyncGenerator<SearchResult>;
      for await (const page of pages) {
        for (const entry of page.searchEntries) {
          const row = entry as Record<string, AttributeValue>;
          // The filter matched one of the two: each date is listed only
          // when its own sweep would act on it
          const enabled =
            disableAttr !== undefined &&
            statusAttr !== undefined &&
            enabledValue !== undefined &&
            sameValue(first(valueOf(row, statusAttr)), enabledValue);
          const disableOn = enabled
            ? within(row, disableAttr, today, cutoff)
            : undefined;
          const deletionDate =
            deletionAttr && !isTombstone(row, tombstone)
              ? within(row, deletionAttr, today, cutoff)
              : undefined;
          if (disableOn === undefined && deletionDate === undefined) continue;
          if (upcoming.length >= limit) {
            truncated = true;
            full = true;
            break;
          }
          const link = linkAttr
            ? organizationLink(valueOf(row, linkAttr))
            : undefined;
          upcoming.push({
            dn: entry.dn,
            id: String(first(valueOf(row, entity.mainAttribute)) ?? ''),
            entity: entity.singularName,
            ...(displayAttr
              ? { displayName: first(valueOf(row, displayAttr)) }
              : {}),
            ...(linkAttr && link ? { [linkAttr]: link } : {}),
            ...(disableOn !== undefined ? { disableOn } : {}),
            ...(deletionDate !== undefined ? { deletionDate } : {}),
          });
        }
        if (full) break;
      }
    }
    return { days, upcoming, truncated };
  }
}

/** The values a list gives an attribute, empty ones left out: they clear it. */
function writtenValues(
  list: AttributesList | undefined,
  attr: string
): string[] {
  return Object.entries(list ?? {})
    .filter(([name]) => name.split(';')[0].toLowerCase() === attr.toLowerCase())
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .map(value => String(value ?? ''))
    .filter(value => value !== '');
}

/**
 * Midnight UTC of the date in `attr`, in ms, or undefined when unreadable.
 * Parsed strictly, see `docs/usage/plugins/twake/lifecycle-schedule.md`.
 */
function dateOf(
  entry: Record<string, AttributeValue>,
  attr: string
): number | undefined {
  const raw = first(valueOf(entry, attr));
  if (raw === undefined) return undefined;
  const date = parseDeletedAt(raw);
  return date ? startOfUtcDay(date) : undefined;
}

/**
 * Whether an account's state is `expected`: as DNs when both are, a state
 * being often a nomenclature entry, else without case, as the directory
 * matches the sweep's filter
 */
function sameValue(value: string | undefined, expected: string): boolean {
  if (value === undefined) return false;
  // isDnSyntax parses as normalizeDn does: a DN it accepts normalizes
  if (isDnSyntax(value) && isDnSyntax(expected))
    return normalizeDn(value) === normalizeDn(expected);
  return value.trim().toLowerCase() === expected.trim().toLowerCase();
}

/** The raw date in `attr` when its day falls within `[today, cutoff]`. */
function within(
  entry: Record<string, AttributeValue>,
  attr: string | undefined,
  today: number,
  cutoff: number
): string | undefined {
  if (!attr) return undefined;
  const raw = first(valueOf(entry, attr));
  if (raw === undefined) return undefined;
  const date = parseDeletedAt(raw);
  if (!date) return undefined;
  const day = startOfUtcDay(date);
  return day >= today && day <= cutoff ? raw : undefined;
}
