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
 * `entryUUID`, so each is a column of its own.
 *
 * See `docs/usage/plugins/ldap/audit.md`.
 */
import { AsyncResource } from 'node:async_hooks';

import type winston from 'winston';

import { UnusableBackend } from '../../lib/storage/store.js';
import { outsideAnyRequest } from '../../lib/requestContext.js';

import type { AuditRecord } from './auditRecord.js';

type Pg = typeof import('pg');
type Pool = InstanceType<Pg['Pool']>;

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : JSON.stringify(err);

const quote = (identifier: string): string =>
  `"${identifier.replace(/"/g, '""')}"`;

/** Filters the History endpoint narrows a query by. */
export interface AuditQuery {
  entryUuid?: string;
  dn?: string;
  actor?: string;
  org?: string;
  operation?: string;
  from?: string;
  to?: string;
}

/** A stored record as read back, with the columns scope and paging need. */
export interface AuditRow extends AuditRecord {
  /** Row identifier, the paging cursor is built from it. */
  id: string;
}

export default class AuditStore {
  private logger: winston.Logger;
  private url: string;
  private table: string;
  /** `schema.table` or `table`, each part quoted. */
  private quoted: string;
  private connection?: Promise<Pool>;
  private closed = false;

  constructor(logger: winston.Logger, url: string, table: string) {
    this.logger = logger;
    this.url = url;
    this.table = table;
    this.quoted = table.split('.').map(quote).join('.');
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
   * The pool, once the table is known to be there. A failure is not kept: the
   * next operation tries again, so a database down at startup does not leave
   * the sink unusable once it is back.
   */
  private pool(): Promise<Pool> {
    if (this.closed) return Promise.reject(new Error('audit: store closed'));
    // Outside the request it may be opened for: the connection outlives it
    this.connection ??= outsideAnyRequest(() => this.connect()).catch(err => {
      this.connection = undefined;
      throw err;
    });
    return this.connection;
  }

  private async connect(): Promise<Pool> {
    let pg: Pg;
    try {
      pg = await this.driver();
    } catch (err) {
      throw new UnusableBackend(
        'audit: --audit-postgres-url is set but the optional dependency ' +
          '"pg" is not installed. Install it for the queryable History ' +
          `sink, or leave --audit-postgres-url empty to only emit the ` +
          `winston audit stream. (${errorText(err)})`
      );
    }
    const pool = new pg.Pool({
      connectionString: this.url,
      connectionTimeoutMillis: 10000,
      allowExitOnIdle: true,
    });
    // An idle connection the server drops is reported here; without a
    // listener, that event takes the whole process down. Bound to this moment:
    // a drop belongs to no request the pool is serving.
    pool.on(
      'error',
      AsyncResource.bind((err: Error) =>
        this.logger.warn(`audit: connection lost: ${errorText(err)}`)
      )
    );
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
  private async ensureTable(pool: Pool): Promise<void> {
    const found = await pool.query<{ t: string | null }>(
      'SELECT to_regclass($1) AS t',
      [this.quoted]
    );
    if (found.rows[0]?.t) return;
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
    for (const column of ['entry_uuid', 'time', 'org', 'actor'])
      await pool.query(
        `CREATE INDEX IF NOT EXISTS ${quote(`${bare}_${column}`)} ` +
          `ON ${table} (${column})`
      );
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

  /**
   * A page of rows matching the filters, newest first, with `id` below
   * `cursor` when one is given. The caller filters the rows by scope and pages
   * on the returned `id`; reads fail closed (rethrow), so a management view is
   * never served a partial listing it would read as complete.
   */
  async query(
    filters: AuditQuery,
    limit: number,
    cursor?: string
  ): Promise<AuditRow[]> {
    const pool = await this.pool();
    const where: string[] = [];
    const args: unknown[] = [];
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
      args.push(new Date(filters.from));
      where.push(`time >= $${args.length}`);
    }
    if (filters.to !== undefined) {
      args.push(new Date(filters.to));
      where.push(`time <= $${args.length}`);
    }
    if (cursor !== undefined) {
      args.push(cursor);
      where.push(`id < $${args.length}`);
    }
    args.push(limit);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const res = await pool.query(
      `SELECT id, time, actor, source, request_id, dn, entry_uuid, entry_type,
              operation, org, org_to, deltas
         FROM ${this.quoted} ${clause}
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
