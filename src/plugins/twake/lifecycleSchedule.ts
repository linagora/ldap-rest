/**
 * @module plugins/twake/lifecycleSchedule
 *
 * A daily task acting on the lifecycle dates an administrator sets on an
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
import type { AttributeValue, SearchResult } from '../../lib/ldapActions.js';
import { escapeLdapFilter, parseDirectoryDate } from '../../lib/utils.js';
import { startOfUtcDay } from '../ldap/enterpriseRules.js';

import { first, lifecycleAttributes, valueOf } from './lifecycleAttributes.js';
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
  disabledValue?: string;
  disableAttr?: string;
  deletionAttr?: string;
}

/** Milliseconds from now to the next local midnight. */
function msToNextLocalMidnight(now: Date = new Date()): number {
  const next = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    0,
    0
  );
  return next.getTime() - now.getTime();
}

export default class TwakeLifecycleSchedule extends DmPlugin {
  static optionDefinitions = twakeLifecycleScheduleOptions;

  name = 'twakeLifecycleSchedule';
  roles: Role[] = ['api', 'configurable'] as const;
  configApiKey = 'lifecycle';

  dependencies = {
    ldapFlatGeneric: 'core/ldap/flatGeneric',
  };

  private midnightTimer?: ReturnType<typeof setTimeout>;
  private dailyTimer?: ReturnType<typeof setInterval>;

  /**
   * Catch up on dates that passed while the server was down, then arm the
   * daily task: its first run at the next local midnight, the rest a
   * configured interval apart. Unreferenced, so a server with nothing else to
   * do still exits.
   */
  init(): void {
    const { twake_lifecycle_schedule_enabled: enabled } = this.options(
      twakeLifecycleScheduleOptions
    );
    if (!enabled) {
      this.logger.info(`${this.name}: disabled, no scheduled lifecycle action`);
      return;
    }
    this.runSafely();
    this.midnightTimer = setTimeout(() => {
      this.runSafely();
      const interval = this.options(
        twakeLifecycleScheduleOptions
      ).twake_lifecycle_schedule_interval;
      this.dailyTimer = setInterval(() => this.runSafely(), interval * 1000);
      this.dailyTimer.unref?.();
    }, msToNextLocalMidnight());
    this.midnightTimer.unref?.();
  }

  close(): void {
    if (this.midnightTimer) clearTimeout(this.midnightTimer);
    if (this.dailyTimer) clearInterval(this.dailyTimer);
    this.midnightTimer = undefined;
    this.dailyTimer = undefined;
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
     *   Lists the accounts the caller administers whose disable date or
     *   deletion date falls within the coming `days` (7 by default). The
     *   listing is scoped like any other read: an account the caller may not
     *   read is not shown.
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
      disabled += await this.disableDue(entity, slots);
      deleted += await this.deleteDue(entity, slots);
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
    const disabledValue =
      states && Object.hasOwn(states, 'disabled')
        ? String(states.disabled)
        : undefined;
    const disableAttr =
      lifecycleAttributes(this.config).disableAt ||
      roleAttribute(schema, 'accountDisableDate');
    const deletionAttr = roleAttribute(schema, 'accountExpiry');
    const canDisable = Boolean(statusAttr && disabledValue && disableAttr);
    if (!deletionAttr && !canDisable) return undefined;
    return { statusAttr, disabledValue, disableAttr, deletionAttr };
  }

  private async disableDue(
    entity: FlatEntity,
    { statusAttr, disabledValue, disableAttr }: LifecycleSlots
  ): Promise<number> {
    if (!statusAttr || !disabledValue || !disableAttr) return 0;
    // Skipping the already-disabled at the directory keeps the sweep idempotent
    const filter = `(&(${disableAttr}=*)(!(${statusAttr}=${escapeLdapFilter(disabledValue)})))`;
    const due = await this.dueEntries(entity, disableAttr, filter, [
      statusAttr,
    ]);
    for (const dn of due) {
      await this.server.ldap.system.modify(dn, {
        replace: { [statusAttr]: disabledValue },
      });
      this.logger.info(`${this.name}: disabled ${dn}`);
    }
    return due.length;
  }

  private async deleteDue(
    entity: FlatEntity,
    { deletionAttr }: LifecycleSlots
  ): Promise<number> {
    if (!deletionAttr) return 0;
    const due = await this.dueEntries(
      entity,
      deletionAttr,
      `(${deletionAttr}=*)`,
      []
    );
    for (const dn of due) {
      await this.server.ldap.system.delete(dn);
      this.logger.info(`${this.name}: deleted ${dn}`);
    }
    return due.length;
  }

  /**
   * The DNs under an entity's branch whose date in `dateAttr` is today or
   * earlier. Collected before any write, so the paged search is not disturbed
   * by the deletes and modifies it drives.
   */
  private async dueEntries(
    entity: FlatEntity,
    dateAttr: string,
    filter: string,
    extra: string[]
  ): Promise<string[]> {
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
    const due: string[] = [];
    for await (const page of pages) {
      for (const entry of page.searchEntries) {
        const date = dateOf(entry, dateAttr);
        if (date !== undefined && date <= today) due.push(entry.dn);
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
    for (const entity of this.userEntities()) {
      if (upcoming.length >= limit) {
        truncated = true;
        break;
      }
      const slots = this.slotsOf(entity);
      if (!slots) continue;
      const { disableAttr, deletionAttr } = slots;
      const dateAttrs = [disableAttr, deletionAttr].filter((a): a is string =>
        Boolean(a)
      );
      if (dateAttrs.length === 0) continue;
      const displayAttr = roleAttribute(entity.schema, 'displayName');
      const filter = `(|${dateAttrs.map(a => `(${a}=*)`).join('')})`;
      // Scoped to the caller: the request-bound search filters out what the
      // caller may not read, and refuses a caller administering nothing.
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
      let full = false;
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

/** Midnight UTC of the date in `attr`, in ms, or undefined when unreadable. */
function dateOf(
  entry: Record<string, AttributeValue>,
  attr: string
): number | undefined {
  const raw = first(valueOf(entry, attr));
  if (raw === undefined) return undefined;
  const date = parseDirectoryDate(raw);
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
  const date = parseDirectoryDate(raw);
  if (!date) return undefined;
  const day = startOfUtcDay(date);
  return day >= today && day <= cutoff ? raw : undefined;
}
