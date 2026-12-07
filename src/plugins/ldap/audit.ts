/**
 * @module plugins/ldap/audit
 *
 * Record one entry per directory write, for the console "History" view. Two
 * paths that must not be confused:
 *
 * - EMIT: every write, while the plugin is enabled, is emitted as one
 *   structured line through a dedicated `audit` winston logger (stdout by
 *   default). syslog, Loki and the like are winston transports an operator
 *   adds at deployment; this plugin writes no per-sink code.
 * - QUERY: when `--audit-postgres-url` is set, each record is ALSO written to
 *   an indexed PostgreSQL table, and `GET ${api_prefix}/v1/audit` serves a
 *   scoped, paged History read backed by it. PostgreSQL is the only queryable
 *   sink; `/v1/config` advertises History only then.
 *
 * The emit is the source of truth: a write that fails to reach the table is
 * logged and dropped, never allowed to break the directory write it audits.
 *
 * See `docs/usage/plugins/ldap/audit.md`.
 */
import { Type, type Static } from '@sinclair/typebox';
import type { Express, Request } from 'express';
import type { Entry } from 'ldapts';
import winston from 'winston';

import DmPlugin, { defineRoute, type Role } from '../../abstract/plugin.js';
import type { ChangeContext } from '../../lib/changeContext.js';
import { BadRequestError, ServiceUnavailableError } from '../../lib/errors.js';
import { UnusableBackend } from '../../lib/storage/store.js';

import {
  buildAuditRecord,
  AuditRecordSchema,
  type AuditRecord,
  type AuditTopology,
} from './auditRecord.js';
import AuditStore, {
  type AuditQuery,
  type AuditScope,
  type AuditRow,
} from './auditStore.js';
import { auditOptions } from './audit.options.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Records `GET /v1/audit` returns at most when the caller names no limit. */
const DEFAULT_LIMIT = 100;
/** Distinct organizations the scope is built from, at most, per request. */
const MAX_SCOPE_ORGS = 1000;
/** Record writes allowed in flight before further ones are dropped (logged). */
const MAX_INFLIGHT_WRITES = 200;
/** How long drops are counted before a single aggregated warning. */
const DROP_WARN_INTERVAL = 5000;

export const AuditHistoryQuery = Type.Object({
  entryUuid: Type.Optional(Type.String()),
  dn: Type.Optional(Type.String()),
  actor: Type.Optional(Type.String()),
  org: Type.Optional(Type.String()),
  operation: Type.Optional(
    Type.Union([
      Type.Literal('created'),
      Type.Literal('changed'),
      Type.Literal('moved'),
      Type.Literal('deleted'),
      Type.Literal('restored'),
      Type.Literal('purged'),
    ])
  ),
  from: Type.Optional(Type.String({ description: 'ISO 8601 lower bound.' })),
  to: Type.Optional(Type.String({ description: 'ISO 8601 upper bound.' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  cursor: Type.Optional(
    Type.String({ description: 'The cursor a previous page returned.' })
  ),
});

export const AuditHistoryResponse = Type.Object({
  entries: Type.Array(AuditRecordSchema),
  cursor: Type.Optional(
    Type.String({ description: 'Pass as `cursor` for the next page.' })
  ),
});

export default class LdapAudit extends DmPlugin {
  static optionDefinitions = auditOptions;

  name = 'ldapAudit';
  roles: Role[] = ['api', 'configurable'] as const;
  configApiKey = 'audit';

  private enabled = false;
  private initialised = false;
  private store: AuditStore | null = null;
  private retentionDays = 365;
  private emitLogger?: winston.Logger;
  private onChange = (
    dn: string,
    before: Entry | null,
    after: Entry | null,
    context: ChangeContext
  ): Promise<void> => this.record(dn, before, after, context);
  // A bare modifyDN (trash in/out, out-of-band move) reaches the audit alone,
  // on its own hook: the moved entry reads the same on both ends, so it is
  // recorded as a move from the old DN to the new.
  private onMove = (
    oldDn: string,
    newDn: string,
    entry: Entry,
    context: ChangeContext
  ): Promise<void> =>
    this.record(
      newDn,
      { ...entry, dn: oldDn },
      { ...entry, dn: newDn },
      context
    );
  private midnightTimer?: ReturnType<typeof setTimeout>;
  private dailyTimer?: ReturnType<typeof setInterval>;
  private dropWarnTimer?: ReturnType<typeof setTimeout>;
  private dropped = 0;
  private lastDropError = '';
  private pending = new Set<Promise<void>>();

  async init(): Promise<void> {
    // registerPlugin calls init once, but a double call must not subscribe or
    // arm timers twice.
    if (this.initialised) return;
    this.initialised = true;
    const opts = this.options(auditOptions);
    this.enabled = opts.audit_enabled;
    if (!this.enabled) {
      this.logger.info(`${this.name}: disabled, no audit recorded`);
      return;
    }
    this.retentionDays = opts.audit_retention_days;
    // Read into `before`/`after` so a card keeps its history across move and
    // rename, not only its DN.
    this.followedOperationalAttributes = ['entryUUID'];
    this.emitLogger = winston.createLogger({
      level: 'info',
      format: winston.format.json(),
      transports: [new winston.transports.Console()],
    });
    this.hookBus.subscribe('onLdapEntryChange', this.onChange);
    this.hookBus.subscribe('onLdapMove', this.onMove);

    if (opts.audit_postgres_url) {
      this.store = new AuditStore(
        this.logger,
        opts.audit_postgres_url,
        opts.audit_table
      );
      try {
        await this.store.open();
      } catch (err) {
        // Only a missing driver is fatal: the server must not advertise a
        // History it can never back. A database merely down at startup is not
        // — the pool reconnects on the next write or read.
        if (err instanceof UnusableBackend) throw err;
        this.logger.warn(
          `${this.name}: audit database not reachable at startup, retrying lazily: ${String(err)}`
        );
      }
      this.armRetention();
      this.logger.info(
        `${this.name}: History at ${this.config.api_prefix}/v1/audit, ` +
          `retention ${this.retentionDays} days`
      );
    } else {
      this.logger.info(`${this.name}: emitting the audit stream only`);
    }
  }

  async close(): Promise<void> {
    this.hookBus.unsubscribe('onLdapEntryChange', this.onChange);
    this.hookBus.unsubscribe('onLdapMove', this.onMove);
    if (this.midnightTimer) clearTimeout(this.midnightTimer);
    if (this.dailyTimer) clearInterval(this.dailyTimer);
    if (this.dropWarnTimer) clearTimeout(this.dropWarnTimer);
    this.midnightTimer = undefined;
    this.dailyTimer = undefined;
    this.dropWarnTimer = undefined;
    await Promise.allSettled([...this.pending]);
    await this.store?.close();
  }

  getConfigApiData(): Record<string, unknown> | undefined {
    if (!this.enabled) return undefined;
    const history = this.store !== null;
    return {
      enabled: true,
      history,
      retentionDays: this.retentionDays,
      endpoints: history
        ? { history: `${this.config.api_prefix}/v1/audit` }
        : {},
    };
  }

  private topology(extra: Partial<AuditTopology> = {}): AuditTopology {
    return {
      linkAttr: this.config.ldap_organization_link_attribute,
      topOrg: this.config.ldap_top_organization,
      groupBase: this.config.ldap_group_base,
      trashBase: this.config.trash_base,
      orgClasses: (this.config.ldap_organization_class ?? [])
        .map(c => c.toLowerCase())
        .filter(c => c !== 'top'),
      ...extra,
    };
  }

  /** Build, emit and (best-effort) store the record for one change. */
  private async record(
    dn: string,
    before: Entry | null,
    after: Entry | null,
    context: ChangeContext
  ): Promise<void> {
    let topology = this.topology();
    try {
      const index = await this.server.ldap.schemaIndex();
      topology = this.topology({
        isBinaryAttribute: (name: string) => index.isBinaryAttribute(name),
      });
    } catch {
      // The schema could not be read: the Buffer check still guards binary
      // values, only a binary value surfaced as text would not be caught.
    }
    let rec: AuditRecord | null;
    try {
      rec = buildAuditRecord(dn, before, after, context, topology);
    } catch (err) {
      this.logger.warn(
        `${this.name}: could not build a record: ${String(err)}`
      );
      return;
    }
    if (!rec) return;
    // The winston stream is the source of truth, so it is written first.
    this.emitLogger?.info({ message: 'ldap.audit', ...rec });
    this.storeRecord(rec);
  }

  /**
   * Write a record to the sink, best-effort. Bounded in flight so a slow or
   * down database cannot pile writes up without limit; a drop is counted and
   * reported once per interval, not once per record.
   */
  private storeRecord(rec: AuditRecord): void {
    if (!this.store) return;
    if (this.pending.size >= MAX_INFLIGHT_WRITES) {
      this.noteDropped('too many audit writes in flight');
      return;
    }
    const write = this.store
      .record(rec)
      .catch((err: unknown) => this.noteDropped(String(err)))
      .finally(() => this.pending.delete(write));
    this.pending.add(write);
  }

  private noteDropped(reason: string): void {
    this.dropped += 1;
    this.lastDropError = reason;
    if (this.dropWarnTimer) return;
    this.dropWarnTimer = setTimeout(() => {
      this.logger.warn(
        `${this.name}: ${this.dropped} record(s) not stored (the stream still ` +
          `has them); last reason: ${this.lastDropError}`
      );
      this.dropped = 0;
      this.dropWarnTimer = undefined;
    }, DROP_WARN_INTERVAL);
    this.dropWarnTimer.unref?.();
  }

  /**
   * Catch up on retention now, then prune at the next local midnight and once
   * a day after. Unreferenced timers, so a server with nothing else to do
   * still exits.
   */
  private armRetention(): void {
    this.sweepSafely();
    const now = new Date();
    const nextMidnight = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1
    );
    this.midnightTimer = setTimeout(() => {
      this.sweepSafely();
      this.dailyTimer = setInterval(() => this.sweepSafely(), DAY_MS);
      this.dailyTimer.unref?.();
    }, nextMidnight.getTime() - now.getTime());
    this.midnightTimer.unref?.();
  }

  private sweepSafely(): void {
    this.store
      ?.sweep(this.retentionDays)
      .then(gone => {
        if (gone) this.logger.info(`${this.name}: pruned ${gone} records`);
      })
      .catch((err: unknown) =>
        this.logger.warn(`${this.name}: retention sweep failed: ${String(err)}`)
      );
  }

  api(app: Express): void {
    if (!this.enabled || !this.store) return;

    /**
     * @openapi
     * summary: Directory change history
     * description: |
     *   Lists audit records, newest first, scoped to the organizations the
     *   caller may read and paged by an opaque `cursor`. Backed by the
     *   PostgreSQL sink, so it is only mounted when `--audit-postgres-url` is
     *   set, and refuses (503) unless an authorization plugin scopes searches.
     * tags:
     *   - Audit
     * responses:
     *   '200':
     *     description: A scoped page of audit records.
     */
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/audit`,
      query: AuditHistoryQuery,
      responses: {
        200: { schema: AuditHistoryResponse, description: 'Audit records' },
      },
      summary: 'Directory change history',
      tags: ['Audit'],
      handler: async ({ req, query, res }) => {
        res.json(await this.history(req, query));
      },
    });
    this.logger.info(
      `${this.name}: History registered at ${this.config.api_prefix}/v1/audit`
    );
  }

  private async history(
    req: Request,
    query: Static<typeof AuditHistoryQuery>
  ): Promise<Static<typeof AuditHistoryResponse>> {
    const store = this.store;
    if (!store) return { entries: [] };
    // Without a search-filtering authorization plugin, scope would resolve
    // open and the History would disclose every tenant's records. Refuse
    // rather than serve unscoped, as the lifecycle "upcoming" read does.
    if (!this.hookBus.has('ldapsearchfilter'))
      throw new ServiceUnavailableError(
        `${this.name}: ${this.config.api_prefix}/v1/audit needs a ` +
          'search-filtering authorization plugin'
      );
    const limit = query.limit ?? DEFAULT_LIMIT;
    const { filters, cursor } = parseHistoryQuery(query);

    // Build the caller's scope once, in SQL terms: the organizations they may
    // read, among those actually recorded under the filters, plus — for a
    // global administrator — the org-less records (a purge whose original
    // place could not be resolved).
    const candidates = await store.distinctOrgs(filters, MAX_SCOPE_ORGS);
    const orgs: string[] = [];
    for (const org of candidates)
      if (await this.readableSafe(org, req)) orgs.push(org);
    const scope: AuditScope = {
      orgs,
      includeOrgless: await this.readableSafe(this.server.ldap.base, req),
    };

    const rows = await store.page(filters, scope, limit + 1, cursor);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      entries: page.map(toHistoryEntry),
      ...(hasMore && page.length ? { cursor: page[page.length - 1].id } : {}),
    };
  }

  /**
   * Whether the caller may read a branch, failing CLOSED on any error: a
   * transient directory failure must hide a row, never disclose it or 500.
   */
  private async readableSafe(dn: string, req: Request): Promise<boolean> {
    try {
      return await this.server.ldap.readableBy(dn, req);
    } catch (err) {
      this.logger.warn(
        `${this.name}: could not judge read access to ${dn}, hiding it: ${String(err)}`
      );
      return false;
    }
  }
}

/**
 * The parsed, validated filters. An unparseable `from`/`to` or a non-numeric
 * `cursor` is a client error (400), not a database 500.
 */
function parseHistoryQuery(query: Static<typeof AuditHistoryQuery>): {
  filters: AuditQuery;
  cursor?: string;
} {
  const date = (name: string, raw: string | undefined): Date | undefined => {
    if (raw === undefined) return undefined;
    const value = new Date(raw);
    if (Number.isNaN(value.getTime()))
      throw new BadRequestError(`Invalid ${name} date: ${raw}`);
    return value;
  };
  if (query.cursor !== undefined && !/^\d+$/.test(query.cursor))
    throw new BadRequestError(`Invalid cursor: ${query.cursor}`);
  return {
    filters: {
      entryUuid: query.entryUuid,
      dn: query.dn,
      actor: query.actor,
      org: query.org,
      operation: query.operation,
      from: date('from', query.from),
      to: date('to', query.to),
    },
    cursor: query.cursor,
  };
}

function toHistoryEntry(row: AuditRow): Static<typeof AuditRecordSchema> {
  return {
    time: row.time,
    ...(row.actor ? { actor: row.actor } : {}),
    ...(row.source ? { source: row.source } : {}),
    ...(row.requestId ? { requestId: row.requestId } : {}),
    dn: row.dn,
    ...(row.entryUUID ? { entryUUID: row.entryUUID } : {}),
    type: row.type,
    operation: row.operation,
    ...(row.org ? { org: row.org } : {}),
    ...(row.orgTo ? { orgTo: row.orgTo } : {}),
    deltas: row.deltas,
  };
}
