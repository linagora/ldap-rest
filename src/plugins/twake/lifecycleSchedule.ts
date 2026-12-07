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
 * `GET /v1/lifecycle/upcoming` reads, scoped to the caller's branches, what is
 * due in the coming days, for the console's upcoming view.
 *
 * See `docs/usage/plugins/twake/lifecycle-schedule.md`.
 */
import { Type, type Static } from '@sinclair/typebox';
import type { Express, Request } from 'express';

import DmPlugin, { defineRoute, type Role } from '../../abstract/plugin.js';
import { roleAttribute, type Schema } from '../../config/schema.js';
import { ServiceUnavailableError } from '../../lib/errors.js';
import type { AttributeValue, SearchResult } from '../../lib/ldapActions.js';
import { escapeLdapFilter } from '../../lib/utils.js';
import { startOfUtcDay } from '../ldap/enterpriseRules.js';

import {
  first,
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

export const UpcomingQuery = Type.Object({
  days: Type.Optional(Type.Integer({ minimum: 1, maximum: 3660 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
});

export const UpcomingEntry = Type.Object({
  dn: Type.String(),
  id: Type.String(),
  entity: Type.String(),
  displayName: Type.Optional(Type.String()),
  disableOn: Type.Optional(Type.String()),
  deletionDate: Type.Optional(Type.String()),
});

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

  afterLoad(): void {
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
      };
    }
    return {
      enabled: opts.twake_lifecycle_schedule_enabled,
      intervalSeconds: opts.twake_lifecycle_schedule_interval,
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
     *   coming `days` (7 by default). Requires an authorization plugin that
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

  /** Run the disable and delete sweeps now. */
  async run(): Promise<{ disabled: number; deleted: number }> {
    let disabled = 0;
    let deleted = 0;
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
    }
    if (disabled || deleted)
      this.logger.info(
        `${this.name}: disabled ${disabled}, deleted ${deleted}`
      );
    return { disabled, deleted };
  }

  private runSafely(): void {
    this.run().catch((err: unknown) =>
      this.logger.warn(`${this.name}: scheduled run failed: ${String(err)}`)
    );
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
    };
  }

  private async disableDue(
    entity: FlatEntity,
    { statusAttr, enabledValue, disabledValue, disableAttr }: LifecycleSlots
  ): Promise<number> {
    if (!statusAttr || !enabledValue || !disabledValue || !disableAttr)
      return 0;
    // Only accounts still enabled: one already disabled, or sunk to another
    // state, is left as it is.
    const filter = `(&(${disableAttr}=*)(${statusAttr}=${escapeLdapFilter(enabledValue)}))`;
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
    { deletionAttr }: LifecycleSlots
  ): Promise<number> {
    if (!deletionAttr) return 0;
    // When `twake/tombstone` soft-deletes in place and keeps the deletion
    // date, a tombstone would match again every run and its delete replay a
    // no-op; skipping the already-marked keeps that out of the sweep.
    const { deleted: tombstoneAttr, deletedValue } = lifecycleAttributes(
      this.config
    );
    const notTombstoned = tombstoneAttr
      ? `(!(${tombstoneAttr}=${escapeLdapFilter(deletedValue)}))`
      : '';
    const due = await this.dueEntries(
      entity,
      deletionAttr,
      `(&(${deletionAttr}=*)${notTombstoned})`,
      []
    );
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
    const due: { dn: string; raw: string }[] = [];
    for await (const page of pages) {
      for (const entry of page.searchEntries) {
        const row = entry as Record<string, AttributeValue>;
        const raw = first(valueOf(row, dateAttr));
        const date = dateOf(row, dateAttr);
        if (raw !== undefined && date !== undefined && date <= today)
          due.push({ dn: entry.dn, raw });
      }
    }
    return due;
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
    for (const entity of this.userEntities()) {
      if (full) break;
      const slots = this.slotsOf(entity);
      if (!slots) continue;
      const { disableAttr, deletionAttr } = slots;
      const dateAttrs = [disableAttr, deletionAttr].filter((a): a is string =>
        Boolean(a)
      );
      if (dateAttrs.length === 0) continue;
      const displayAttr = roleAttribute(entity.schema, 'displayName');
      const filter = `(|${dateAttrs.map(a => `(${a}=*)`).join('')})`;
      // Request-bound, so an ldapsearchfilter hook narrows the result to the
      // caller; how much it narrows is the authorization plugin's to decide.
      const pages = (await this.server.ldap.search(
        {
          scope: 'sub',
          filter,
          attributes: [
            entity.mainAttribute,
            ...dateAttrs,
            ...(displayAttr ? [displayAttr] : []),
          ],
          paged: { pageSize: 100 },
        },
        entity.base,
        req
      )) as AsyncGenerator<SearchResult>;
      for await (const page of pages) {
        for (const entry of page.searchEntries) {
          const row = entry as Record<string, AttributeValue>;
          const disableOn = within(row, disableAttr, today, cutoff);
          const deletionDate = within(row, deletionAttr, today, cutoff);
          if (disableOn === undefined && deletionDate === undefined) continue;
          if (upcoming.length >= limit) {
            truncated = true;
            full = true;
            break;
          }
          upcoming.push({
            dn: entry.dn,
            id: String(first(valueOf(row, entity.mainAttribute)) ?? ''),
            entity: entity.singularName,
            ...(displayAttr
              ? { displayName: first(valueOf(row, displayAttr)) }
              : {}),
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
