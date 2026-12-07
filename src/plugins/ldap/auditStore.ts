/**
 * @module plugins/ldap/auditStore
 *
 * The queryable sink of the audit history: one indexed PostgreSQL table, one
 * row per directory write, read back by the History endpoint.
 *
 * `pg` is an optional dependency, loaded through the {@link driver} seam only
 * when an audit PostgreSQL URL is configured: a deployment that only emits the
 * winston stream never needs it installed. This table is its own schema, not
 * the keyed `storage` Store: it is queried by organization, actor, time and
 * `entryUUID`, so each is a column of its own. The pool plumbing is shared with
 * `storage/postgres` through `lib/storage/pgPool`.
 *
 * See `docs/usage/plugins/ldap/audit.md`.
 */
import type winston from 'winston';

import {
  createPgPool,
  errorText,
  loadPg,
  quoteIdentifier,
  quoteTable,
  tableExists,
  type Pg,
  type PgPool,
} from '../../lib/storage/pgPool.js';
import { outsideAnyRequest } from '../../lib/requestContext.js';

import type { AuditRecord } from './auditRecord.js';

/** Filters the History endpoint narrows a query by. */
export interface AuditQuery {
  entryUuid?: string;
  dn?: string;
  actor?: string;
  org?: string;
  operation?: string;
  /** A Date already parsed and validated by the route. */
  from?: Date;
  to?: Date;
}

/**
 * The organizations a caller may see. `includeOrgless` lets a global
 * administrator see records that carry no organization (a purge whose original
 * place could not be resolved).
 */
export interface AuditScope {
  orgs: string[];
  includeOrgless: boolean;
}

/** A stored record as read back, with the row id the cursor is built from. */
export interface AuditRow extends AuditRecord {
  id: string;
}

export default class AuditStore {
  private logger: winston.Logger;
  private url: string;
  private table: string;
  private quoted: string;
  private connection?: Promise<PgPool>;
  private closed = false;

  constructor(logger: winston.Logger, url: string, table: string) {
    this.logger = logger;
    this.url = url;
    this.table = table;
    this.quoted = quoteTable(table);
  }

  /** Split out so a test can stand in for a missing package. */
  protected async driver(): Promise<Pg> {
    return import('pg');
  }

  async open(): Promise<void> {
    await this.pool();
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending = this.connection;
    this.connection = undefined;
    if (pending) await (await pending.catch(() => undefined))?.end();
  }

  /**
   * The pool, once the table is known to be there. Single-flight: one failed
   * attempt is not kept, so a database down at startup does not leave the sink
   * unusable once it is back, and an outage does not start one connect per
   * write — concurrent callers share the one in-flight attempt.
   */
  private pool(): Promise<PgPool> {
    if (this.closed) return Promise.reject(new Error('audit: store closed'));
    this.connection ??= outsideAnyRequest(() => this.connect()).catch(err => {
      this.connection = undefined;
      throw err;
    });
    return this.connection;
  }

  private async connect(): Promise<PgPool> {
    const pg = await loadPg(
      () => this.driver(),
      'audit: --audit-postgres-url is set but the optional dependency "pg" ' +
        'is not installed. Install it for the queryable History sink, or ' +
        'leave --audit-postgres-url empty to only emit the winston audit stream.'
    );
    // Small pool: the sink's writes are short and best-effort, and a bounded
    // pool keeps an outage from fanning out into connection attempts.
    const pool = createPgPool(pg, {
      url: this.url,
      logger: this.logger,
      name: 'audit',
      max: 4,
    });
    try {
      await this.ensureTable(pool);
    } catch (err) {
      await pool.end().catch(() => undefined);
      throw new Error(
        `audit: cannot use table ${this.table}: ${errorText(err)}`
      );
    }
    return pool;
  }

  /**
   * Create the table when it is not there.
   *
   * Looked up first: `CREATE … IF NOT EXISTS` still needs the right to create
   * in the schema, which a role granted only this table's rows does not have.
   */
  private async ensureTable(pool: PgPool): Promise<void> {
    if (await tableExists(pool, this.quoted)) return;
    const table = this.quoted;
    const bare = this.table.split('.').pop() as string;
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${table} (
        id bigserial PRIMARY KEY,
        time timestamptz NOT NULL,
        actor text,
        source text,
        request_id text,
        dn text NOT NULL,
        entry_uuid text,
        entry_type text,
        operation text NOT NULL,
        org text,
        org_to text,
        deltas jsonb NOT NULL
      )`
    );
    const index = async (name: string, columns: string): Promise<void> => {
      await pool.query(
        `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`${bare}_${name}`)} ` +
          `ON ${table} (${columns})`
      );
    };
    await index('entry_uuid', 'entry_uuid');
    await index('time', 'time');
    await index('actor', 'actor');
    await index('dn', 'dn');
    await index('operation', 'operation');
    // The History page scopes by org and pages by id, newest first.
    await index('org_id', 'org, id DESC');
    this.logger.info(`audit: created table ${this.table}`);
  }

  /** Append a record. Throws on failure; the caller logs and carries on. */
  async record(rec: AuditRecord): Promise<void> {
    const pool = await this.pool();
    await pool.query(
      `INSERT INTO ${this.quoted}
        (time, actor, source, request_id, dn, entry_uuid, entry_type,
         operation, org, org_to, deltas)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        new Date(rec.time),
        rec.actor ?? null,
        rec.source ?? null,
        rec.requestId ?? null,
        rec.dn,
        rec.entryUUID ?? null,
        rec.type,
        rec.operation,
        rec.org ?? null,
        rec.orgTo ?? null,
        JSON.stringify(rec.deltas),
      ]
    );
  }

  /** The filter clauses and their arguments, appended to `args`. */
  private filterClauses(filters: AuditQuery, args: unknown[]): string[] {
    const where: string[] = [];
    const eq = (column: string, value: string | undefined): void => {
      if (value === undefined) return;
      args.push(value);
      where.push(`${column} = $${args.length}`);
    };
    eq('entry_uuid', filters.entryUuid);
    eq('dn', filters.dn);
    eq('actor', filters.actor);
    eq('org', filters.org);
    eq('operation', filters.operation);
    if (filters.from !== undefined) {
      args.push(filters.from);
      where.push(`time >= $${args.length}`);
    }
    if (filters.to !== undefined) {
      args.push(filters.to);
      where.push(`time <= $${args.length}`);
    }
    return where;
  }

  /**
   * The distinct organizations recorded under the filters, at most `cap` of
   * them. The History endpoint asks `readableBy` of each to build the caller's
   * scope, so the scope is pushed into the page query rather than every row
   * being judged one by one.
   */
  async distinctOrgs(filters: AuditQuery, cap: number): Promise<string[]> {
    const pool = await this.pool();
    const args: unknown[] = [];
    const where = ['org IS NOT NULL', ...this.filterClauses(filters, args)];
    args.push(cap);
    const res = await pool.query<{ org: string }>(
      `SELECT DISTINCT org FROM ${this.quoted}
         WHERE ${where.join(' AND ')} LIMIT $${args.length}`,
      args
    );
    return res.rows.map(row => row.org);
  }

  /**
   * A page of rows the caller may see, newest first, with `id` below `cursor`
   * when one is given. Scope is enforced in SQL — `org = ANY(allowed)`, plus
   * org-less rows for a global administrator — so no cross-tenant row is read
   * only to be filtered out. Reads fail closed by rethrowing.
   */
  async page(
    filters: AuditQuery,
    scope: AuditScope,
    limit: number,
    cursor?: string
  ): Promise<AuditRow[]> {
    const pool = await this.pool();
    const args: unknown[] = [];
    const where = this.filterClauses(filters, args);
    args.push(scope.orgs);
    const orgless = scope.includeOrgless ? ' OR org IS NULL' : '';
    where.push(`(org = ANY($${args.length}::text[])${orgless})`);
    if (cursor !== undefined) {
      args.push(cursor);
      where.push(`id < $${args.length}`);
    }
    args.push(limit);
    const res = await pool.query(
      `SELECT id, time, actor, source, request_id, dn, entry_uuid, entry_type,
              operation, org, org_to, deltas
         FROM ${this.quoted} WHERE ${where.join(' AND ')}
         ORDER BY id DESC LIMIT $${args.length}`,
      args
    );
    return res.rows.map(rowToAuditRow);
  }

  /** Delete rows older than `days` days. Returns how many went. */
  async sweep(days: number): Promise<number> {
    const pool = await this.pool();
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const res = await pool.query(`DELETE FROM ${this.quoted} WHERE time < $1`, [
      cutoff,
    ]);
    return res.rowCount ?? 0;
  }
}

interface DbRow {
  id: string | number;
  time: Date;
  actor: string | null;
  source: string | null;
  request_id: string | null;
  dn: string;
  entry_uuid: string | null;
  entry_type: string | null;
  operation: string;
  org: string | null;
  org_to: string | null;
  deltas: AuditRecord['deltas'];
}

function rowToAuditRow(row: DbRow): AuditRow {
  return {
    id: String(row.id),
    time: row.time.toISOString(),
    ...(row.actor ? { actor: row.actor } : {}),
    ...(row.source ? { source: row.source } : {}),
    ...(row.request_id ? { requestId: row.request_id } : {}),
    dn: row.dn,
    ...(row.entry_uuid ? { entryUUID: row.entry_uuid } : {}),
    type: row.entry_type ?? 'account',
    operation: row.operation as AuditRecord['operation'],
    ...(row.org ? { org: row.org } : {}),
    ...(row.org_to ? { orgTo: row.org_to } : {}),
    deltas: row.deltas ?? {},
  };
}
