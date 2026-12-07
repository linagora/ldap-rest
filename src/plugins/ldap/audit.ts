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

import {
  buildAuditRecord,
  type AuditRecord,
  type AuditTopology,
} from './auditRecord.js';
import AuditStore, { type AuditQuery, type AuditRow } from './auditStore.js';
import { auditOptions } from './audit.options.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Records `GET /v1/audit` returns at most when the caller names no limit. */
const DEFAULT_LIMIT = 100;
/** Rows read per round-trip while filling a scoped page. */
const SCAN_BATCH = 200;

export const AuditDelta = Type.Object({
  added: Type.Optional(Type.Array(Type.String())),
  removed: Type.Optional(Type.Array(Type.String())),
  changed: Type.Optional(Type.Boolean()),
});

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
    ])
  ),
  from: Type.Optional(Type.String({ description: 'ISO 8601 lower bound.' })),
  to: Type.Optional(Type.String({ description: 'ISO 8601 upper bound.' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  cursor: Type.Optional(
    Type.String({ description: 'The cursor a previous page returned.' })
  ),
});

export const AuditHistoryEntry = Type.Object({
  time: Type.String(),
  actor: Type.Optional(Type.String()),
  source: Type.Optional(Type.String()),
  requestId: Type.Optional(Type.String()),
  dn: Type.String(),
  entryUUID: Type.Optional(Type.String()),
  type: Type.String(),
  operation: Type.String(),
  org: Type.Optional(Type.String()),
  orgTo: Type.Optional(Type.String()),
  deltas: Type.Record(Type.String(), AuditDelta),
});

export const AuditHistoryResponse = Type.Object({
  entries: Type.Array(AuditHistoryEntry),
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
  private store: AuditStore | null = null;
  private retentionDays = 365;
  private emitLogger?: winston.Logger;
  private onChange = (
    dn: string,
    before: Entry | null,
    after: Entry | null,
    context: ChangeContext
  ): void => this.record(dn, before, after, context);
  private midnightTimer?: ReturnType<typeof setTimeout>;
  private dailyTimer?: ReturnType<typeof setInterval>;

  async init(): Promise<void> {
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

    if (opts.audit_postgres_url) {
      this.store = new AuditStore(
        this.logger,
        opts.audit_postgres_url,
        opts.audit_table
      );
      // Fails with a clear message when pg is absent, so the server does not
      // start advertising a History it cannot back.
      await this.store.open();
      this.armRetention();
      this.logger.info(
        `${this.name}: History at ${this.config.api_prefix}/v1/audit, ` +
          `retention ${this.retentionDays} days`
      );
    } else {
      this.logger.info(`${this.name}: emitting the audit stream only`);
    }
  }

  close(): void {
    this.hookBus.unsubscribe('onLdapEntryChange', this.onChange);
    if (this.midnightTimer) clearTimeout(this.midnightTimer);
    if (this.dailyTimer) clearInterval(this.dailyTimer);
    this.midnightTimer = undefined;
    this.dailyTimer = undefined;
    void this.store?.close();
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
    return {
      linkAttr: this.config.ldap_organization_link_attribute,
      topOrg: this.config.ldap_top_organization,
      groupBase: this.config.ldap_group_base,
    };
  }

  /** Build, emit and (best-effort) store the record for one change. */
  private record(
    dn: string,
    before: Entry | null,
    after: Entry | null,
    context: ChangeContext
  ): void {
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
    // The table is best-effort: a failure there must never break the directory
    // write this records, so it is logged and dropped, like the store's drop.
    if (this.store)
      this.store
        .record(rec)
        .catch((err: unknown) =>
          this.logger.warn(
            `${this.name}: could not store a record, it stays in the stream only: ${String(err)}`
          )
        );
  }

  /**
   * Prune at the next local midnight, then once a day. Unreferenced, so a
   * server with nothing else to do still exits.
   */
  private armRetention(): void {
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
     *   set.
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
    const limit = query.limit ?? DEFAULT_LIMIT;
    const filters: AuditQuery = {
      entryUuid: query.entryUuid,
      dn: query.dn,
      actor: query.actor,
      org: query.org,
      operation: query.operation,
      from: query.from,
      to: query.to,
    };
    const entries: Static<typeof AuditHistoryEntry>[] = [];
    const readable = new Map<string, Promise<boolean>>();
    let scanCursor = query.cursor;
    let lastCollected: string | undefined;
    let hasMore = false;
    scan: while (true) {
      const batch = await store.query(filters, SCAN_BATCH, scanCursor);
      if (batch.length === 0) break;
      for (const row of batch) {
        scanCursor = row.id;
        if (!(await this.visible(row, req, readable))) continue;
        if (entries.length < limit) {
          entries.push(toHistoryEntry(row));
          lastCollected = row.id;
        } else {
          // One more the caller may see: there is a next page.
          hasMore = true;
          break scan;
        }
      }
      if (batch.length < SCAN_BATCH) break;
    }
    return {
      entries,
      ...(hasMore && lastCollected ? { cursor: lastCollected } : {}),
    };
  }

  /**
   * Whether the caller may see a record: judged on the organizations it was
   * written for, as `core/ldap/trashApi` judges a trashed entry. The scope
   * resolves on the STORED org — a deleted entry has no current place — and a
   * move is shown to a caller who may read either end.
   */
  private async visible(
    row: AuditRow,
    req: Request,
    readable: Map<string, Promise<boolean>>
  ): Promise<boolean> {
    const branches = [row.org, row.orgTo].filter((b): b is string =>
      Boolean(b)
    );
    // A record with no organization cannot be scoped by one: fall back to the
    // entry's own DN, so it fails closed where an authorization plugin scopes.
    if (branches.length === 0) branches.push(row.dn);
    for (const branch of branches) {
      let pending = readable.get(branch);
      if (!pending) {
        pending = this.server.ldap.readableBy(branch, req);
        readable.set(branch, pending);
      }
      if (await pending) return true;
    }
    return false;
  }
}

function toHistoryEntry(row: AuditRow): Static<typeof AuditHistoryEntry> {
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
