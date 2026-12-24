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
import type { DmRequest } from '../../lib/auth/base.js';
import type { ChangeContext } from '../../lib/changeContext.js';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  isAuthzRefusal,
} from '../../lib/errors.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import { filterAttributeKey } from '../../lib/ldapFilter.js';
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
/** Record writes allowed in flight before further ones are dropped (logged). */
const MAX_INFLIGHT_WRITES = 200;
/** How long drops are counted before a single aggregated warning. */
const DROP_WARN_INTERVAL = 5000;
/** How long a failed schema read waits before the binary test is retried. */
const BINARY_RETRY_INTERVAL = 60000;

export const AuditHistoryError = Type.Object({ error: Type.String() });

export const AuditHistoryQuery = Type.Object({
  entryUuid: Type.Optional(Type.String()),
  dn: Type.Optional(Type.String()),
  actor: Type.Optional(Type.String()),
  /** An entry by its DN, followed across renames and moves */
  entry: Type.Optional(
    Type.String({
      description:
        'DN of a live entry the caller may read: its records under every ' +
        'name it had, by its entryUUID.',
    })
  ),
  org: Type.Optional(
    Type.String({
      description:
        'An organization, matched with either end of a record (where it ' +
        'was, or where a move took it), DN spelling aside.',
    })
  ),
  orgSubtree: Type.Optional(
    Type.Boolean({
      description: 'With org, the organizations under it too.',
    })
  ),
  type: Type.Optional(
    Type.Union([
      Type.Literal('account'),
      Type.Literal('group'),
      Type.Literal('organization'),
    ])
  ),
  value: Type.Optional(
    Type.String({
      description:
        'A value the record adds or removes, case-insensitively: an ' +
        "account's DN gives the groups it joined or left.",
    })
  ),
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
  // The write path stays synchronous: it must not sit behind a directory read
  // (the schema is resolved once, below), so a slow directory cannot slow the
  // write being audited. The store write alone is deferred, bounded and dropped
  // under pressure.
  private onChange = (
    dn: string,
    before: Entry | null,
    after: Entry | null,
    context: ChangeContext
  ): void => this.record(dn, before, after, context);
  // See the onLdapMove declaration in hooks.ts. The moved entry reads the same
  // on both ends, so it is recorded as a move from the old DN to the new.
  private onMove = (
    oldDn: string,
    newDn: string,
    entry: Entry,
    context: ChangeContext
  ): void =>
    this.record(
      newDn,
      { ...entry, dn: oldDn },
      { ...entry, dn: newDn },
      context
    );
  // Whether an attribute holds octets, resolved once from the live schema and
  // cached. Until then — and should the schema never load — every value is
  // recorded as changed only: a deployment's own binary attribute is known by
  // its syntax alone, so a guess by name could leak it as text.
  private binaryTest: (name: string) => boolean = () => true;
  private binaryResolved = false;
  // One schema read in flight at a time, retried at most once a minute, so a
  // burst of writes during an outage does not fan out into a search per write.
  private binaryInFlight?: Promise<void>;
  private binaryNextTry = 0;
  private closed = false;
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
    this.closed = false;
    // Resolve the binary-attribute test now, off the write path.
    void this.resolveBinaryTest();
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

  /**
   * Warn once, when every plugin is loaded, that History will refuse every
   * request (503) unless an authorization plugin implements `readableScope`,
   * currently authzLinid1 only — the gate {@link history} enforces at request
   * time, surfaced at startup.
   */
  afterLoad(): void {
    if (this.enabled && this.store && this.scopers().length === 0)
      this.logger.warn(
        `${this.name}: no authorization plugin scopes the History (one ` +
          `implementing readableScope, such as authzLinid1), ` +
          `${this.config.api_prefix}/v1/audit will refuse every request`
      );
  }

  async close(): Promise<void> {
    // Mark closed before draining so a write still in flight does not re-arm
    // the drop-warning timer or start a new store write after the drain.
    this.closed = true;
    this.hookBus.unsubscribe('onLdapEntryChange', this.onChange);
    this.hookBus.unsubscribe('onLdapMove', this.onMove);
    if (this.dailyTimer) clearInterval(this.dailyTimer);
    if (this.dropWarnTimer) clearTimeout(this.dropWarnTimer);
    this.dailyTimer = undefined;
    this.dropWarnTimer = undefined;
    // Drain writes and any in-flight sweep, then report what the drain dropped
    // (its warning timer was just cleared, so it would otherwise go unsaid).
    await Promise.allSettled([...this.pending]);
    if (this.dropped)
      this.logger.warn(
        `${this.name}: ${this.dropped} record(s) not stored (the stream still ` +
          `has them); last reason: ${this.lastDropError}`
      );
    await this.store?.close();
  }

  /**
   * Resolve the binary-attribute test from the live schema, once. One read is
   * in flight at a time and a failed one is not retried for a minute, so a
   * burst of writes while the schema is unreachable does not fan out into a
   * schema search per write.
   */
  private resolveBinaryTest(): Promise<void> {
    if (this.binaryResolved) return Promise.resolve();
    if (this.binaryInFlight) return this.binaryInFlight;
    if (Date.now() < this.binaryNextTry) return Promise.resolve();
    this.binaryInFlight = (async (): Promise<void> => {
      try {
        const index = await this.server.ldap.schemaIndex();
        this.binaryTest = (name: string): boolean =>
          index.isBinaryAttribute(name);
        this.binaryResolved = true;
      } catch {
        this.binaryNextTry = Date.now() + BINARY_RETRY_INTERVAL;
      } finally {
        this.binaryInFlight = undefined;
      }
    })();
    return this.binaryInFlight;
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

  private topology(): AuditTopology {
    const hidden = this.neverReturned();
    return {
      linkAttr: this.config.ldap_organization_link_attribute,
      topOrg: this.config.ldap_top_organization,
      groupBase: this.config.ldap_group_base,
      groupClasses: this.config.group_class,
      trashBase: this.config.trash_base,
      globalBranches: this.config.authz_global_branch,
      orgClasses: (this.config.ldap_organization_class ?? [])
        .map(c => c.toLowerCase())
        .filter(c => c !== 'top'),
      isBinaryAttribute: this.binaryTest,
      isHiddenAttribute: name => hidden.has(filterAttributeKey(name)),
      ignoreDeltaAttributes: this.followedOperationalAttributes,
    };
  }

  /** Build, emit and (best-effort) store the record for one change. */
  private record(
    dn: string,
    before: Entry | null,
    after: Entry | null,
    context: ChangeContext
  ): void {
    // Refresh the binary test off the write path if the schema was not up yet.
    if (!this.binaryResolved) void this.resolveBinaryTest();
    let rec: AuditRecord | null;
    try {
      rec = buildAuditRecord(dn, before, after, context, this.topology());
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
    if (!this.store || this.closed) return;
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
    // A write failing during the close drain must not re-arm the timer.
    if (this.dropWarnTimer || this.closed) return;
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
   * Sweep now, then once a day. The sweep deletes against an absolute cutoff,
   * so the time of day it runs at does not matter. The timer is unreferenced,
   * so a server with nothing else to do still exits.
   */
  private armRetention(): void {
    if (this.closed) return;
    this.sweepSafely();
    this.dailyTimer = setInterval(() => this.sweepSafely(), DAY_MS);
    this.dailyTimer.unref?.();
  }

  private sweepSafely(): void {
    if (this.closed || !this.store) return;
    // Tracked in `pending` so close() awaits an in-flight sweep.
    const sweep: Promise<void> = this.store
      .sweep(this.retentionDays)
      .then(gone => {
        if (gone) this.logger.info(`${this.name}: pruned ${gone} records`);
      })
      .catch((err: unknown) => {
        this.logger.warn(
          `${this.name}: retention sweep failed: ${String(err)}`
        );
      })
      .finally(() => this.pending.delete(sweep));
    this.pending.add(sweep);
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
     *   set, and refuses (503) unless an authorization plugin implementing
     *   the History scope is loaded, currently `authzLinid1` only.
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
        404: {
          schema: AuditHistoryError,
          description: 'The entry asked for is not there, or not readable',
        },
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
    if (!store || this.closed) return { entries: [] };
    // Without an authorization plugin able to scope it, the History would
    // disclose every tenant's records. Refuse rather than serve unscoped.
    const scopers = this.scopers();
    if (scopers.length === 0)
      throw new ServiceUnavailableError(
        `${this.name}: ${this.config.api_prefix}/v1/audit needs an ` +
          'authorization plugin that scopes it'
      );
    const limit = query.limit ?? DEFAULT_LIMIT;
    const { filters, cursor } = parseHistoryQuery(query);
    // An entry by its DN: what it is now, as the caller reads it, gives the
    // entryUUID it kept through every rename and move
    if (query.entry !== undefined) {
      const uuid = await this.entryUuidOf(query.entry, req);
      if (filters.entryUuid !== undefined && filters.entryUuid !== uuid)
        return { entries: [] };
      filters.entryUuid = uuid;
    }

    // Scope is derived from the authorization layer, once — the branches the
    // caller may read — not from the rows: the History never enumerates its own
    // organizations (no cap), and the scope is pushed whole into the query.
    const scope = await this.scopeFor(scopers, req);
    // A record may be older than the schema that hides one of its attributes
    await this.readHiddenTypes();
    const hidden = this.neverReturned();
    filters.hiddenAttributes = [...hidden];
    const rows = await store.page(filters, scope, limit + 1, cursor);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      entries: page.map(row => toHistoryEntry(row, hidden)),
      ...(hasMore && page.length ? { cursor: page[page.length - 1].id } : {}),
    };
  }

  /**
   * The entryUUID of the live entry at `dn`, read as the caller: one they may
   * not read is not found, as one that is not there.
   */
  private async entryUuidOf(dn: string, req: Request): Promise<string> {
    let entry: Entry | undefined;
    try {
      const res = (await this.server.ldap.search(
        { paged: false, scope: 'base', attributes: ['entryUUID'] },
        dn,
        req
      )) as { searchEntries?: Entry[] };
      entry = res.searchEntries?.[0];
    } catch (err) {
      const code = extractLdapCode(err);
      if (code === 34) throw new BadRequestError(`Invalid DN: ${dn}`);
      if (code !== 32 && !isAuthzRefusal(err)) throw err;
    }
    const uuid = entry?.entryUUID ?? entry?.entryuuid;
    const value = Array.isArray(uuid) ? uuid[0] : uuid;
    if (value === undefined || String(value) === '')
      throw new NotFoundError(`Entry not found: ${dn}`);
    return String(value);
  }

  /** The loaded authorization plugins that implement the History scope. */
  private scopers(): { name: string; readableScope: ScopingAuthz }[] {
    return Object.values(this.server.loadedPlugins).filter(
      plugin =>
        plugin.roles?.includes('authz') &&
        typeof (plugin as { readableScope?: unknown }).readableScope ===
          'function'
    ) as unknown as { name: string; readableScope: ScopingAuthz }[];
  }

  /**
   * The caller's read scope, from the first plugin that places them: under
   * composition a single authorization model judges a given request. Fails
   * CLOSED: a caller none places is refused (403), and a plugin that cannot
   * answer hides everything rather than disclosing it.
   */
  private async scopeFor(
    scopers: { name: string; readableScope: ScopingAuthz }[],
    req: Request
  ): Promise<AuditScope> {
    for (const plugin of scopers) {
      let scope;
      try {
        scope = await plugin.readableScope(req as DmRequest);
      } catch (err) {
        // A caller the authorization layer refuses gets its 403, as anywhere.
        if (isAuthzRefusal(err)) throw err;
        this.logger.warn(
          `${this.name}: ${plugin.name} could not scope the request, ` +
            `hiding everything: ${String(err)}`
        );
        return { branches: [], global: false };
      }
      if (scope) return scope;
    }
    throw new ForbiddenError(
      `${this.name}: no authorization plugin can scope this request`
    );
  }
}

/** The scope an authorization plugin opts in to give the History. */
type ScopingAuthz = (req: DmRequest) => Promise<AuditScope | undefined>;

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
    // A JS Date's range (±271821 AD) sits inside PostgreSQL's timestamptz
    // range, so a value that is not NaN is one the column accepts.
    if (Number.isNaN(value.getTime()))
      throw new BadRequestError(`Invalid ${name} date: ${raw}`);
    return value;
  };
  // The cursor is a bigint row id. A non-digit string, or a number past the
  // bigint range, would reach the query and 500; both are a client error.
  if (query.cursor !== undefined) {
    if (
      !/^\d+$/.test(query.cursor) ||
      BigInt(query.cursor) > 9223372036854775807n
    )
      throw new BadRequestError(`Invalid cursor: ${query.cursor}`);
  }
  return {
    filters: {
      entryUuid: query.entryUuid,
      dn: query.dn,
      actor: query.actor,
      org: query.org,
      orgSubtree: query.orgSubtree,
      type: query.type,
      value: query.value,
      operation: query.operation,
      from: date('from', query.from),
      to: date('to', query.to),
    },
    cursor: query.cursor,
  };
}

/** A stored record as answered, the `hidden` attributes redacted. */
function toHistoryEntry(
  row: AuditRow,
  hidden: ReadonlySet<string>
): Static<typeof AuditRecordSchema> {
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
    deltas: Object.fromEntries(
      Object.entries(row.deltas).map(([name, delta]) => [
        name,
        hidden.has(filterAttributeKey(name)) ? { changed: true } : delta,
      ])
    ),
  };
}
