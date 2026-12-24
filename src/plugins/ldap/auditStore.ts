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
import { normalizeDn } from '../../lib/utils.js';

import type { AuditRecord } from './auditRecord.js';

/** A History read is bounded to this long, so a scan cannot pin a connection. */
const READ_TIMEOUT_MS = 10000;

/** Filters the History endpoint narrows a query by. */
export interface AuditQuery {
  entryUuid?: string;
  dn?: string;
  actor?: string;
  /**
   * An organization, compared normalized with either end of a record: its
   * own organization, or where a move took it
   */
  org?: string;
  /** With `org`, the organizations under it too */
  orgSubtree?: boolean;
  operation?: string;
  /** `account`, `group` or `organization` */
  type?: string;
  /** A value a record's deltas add or remove, compared case-insensitively */
  value?: string;
  /**
   * Lowercased names of the attributes `value` is not looked for in: a record
   * may hold them from before they were hidden
   */
  hiddenAttributes?: string[];
  /** A Date already parsed and validated by the route. */
  from?: Date;
  to?: Date;
}

/**
 * What a caller reads, from the authorization layer: a record is shown when
 * either end's organization — its own, or a move's far end — is one of
 * `branches` or under one. `global` also shows the records that carry no
 * organization.
 */
export interface AuditScope {
  branches: string[];
  global: boolean;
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
    // `org`/`org_to` are the organization DNs as recorded, for display;
    // `org_key`/`org_to_key` are their normalized form, which the scope matches
    // against the caller's branches (equal, or under them) — a normalized key
    // is what makes `=`/`LIKE` on a DN sound.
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
        org_key text,
        org_to_key text,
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
    // The History page scopes by the two org keys and pages by id, newest first.
    await index('org_key_id', 'org_key, id DESC');
    await index('org_to_key_id', 'org_to_key, id DESC');
    this.logger.info(`audit: created table ${this.table}`);
  }

  /** Append a record. Throws on failure; the caller logs and carries on. */
  async record(rec: AuditRecord): Promise<void> {
    const pool = await this.pool();
    await pool.query(
      `INSERT INTO ${this.quoted}
        (time, actor, source, request_id, dn, entry_uuid, entry_type,
         operation, org, org_to, org_key, org_to_key, deltas)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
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
        rec.org ? normalizeDn(rec.org) : null,
        rec.orgTo ? normalizeDn(rec.orgTo) : null,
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
    eq('operation', filters.operation);
    eq('entry_type', filters.type);
    if (filters.org !== undefined) {
      const org = [normalizeDn(filters.org)];
      if (filters.orgSubtree)
        where.push(
          `(${this.underAny('org_key', org, args)} OR ` +
            `${this.underAny('org_to_key', org, args)})`
        );
      else {
        args.push(org[0]);
        where.push(
          `(org_key = $${args.length} OR org_to_key = $${args.length})`
        );
      }
    }
    if (filters.value !== undefined) {
      args.push(filters.hiddenAttributes ?? []);
      const hidden = args.length;
      args.push(filters.value.toLowerCase());
      where.push(
        `EXISTS (SELECT 1 FROM jsonb_each(deltas) d, ` +
          `jsonb_array_elements_text(` +
          `COALESCE(d.value->'added', '[]'::jsonb) || ` +
          `COALESCE(d.value->'removed', '[]'::jsonb)) v ` +
          `WHERE lower(v) = $${args.length} AND ` +
          `split_part(regexp_replace(lower(d.key), '^oid[.]', ''), ';', 1) ` +
          `<> ALL($${hidden}::text[]))`
      );
    }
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
   * Whether a key column is under one of `branches`: equal to it, or joined to
   * it by a `,` (so `o=ab` cannot match `o=abc`). The branch is `LIKE`-escaped
   * so a DN value cannot smuggle a wildcard. Empty `branches` matches nothing.
   */
  private underAny(
    column: string,
    branches: string[],
    args: unknown[]
  ): string {
    if (branches.length === 0) return 'FALSE';
    const terms: string[] = [];
    args.push(branches);
    terms.push(`${column} = ANY($${args.length}::text[])`);
    for (const branch of branches) {
      args.push(`%,${likeEscape(branch)}`);
      terms.push(`${column} LIKE $${args.length} ESCAPE '\\'`);
    }
    return `(${terms.join(' OR ')})`;
  }

  /**
   * The scope as a WHERE fragment. A caller with no branch sees nothing, not
   * even the org-less records: the scope fails closed, never open.
   */
  private scopeClause(scope: AuditScope, args: unknown[]): string {
    const branches = scope.branches
      .map(normalizeDn)
      .filter(branch => branch.length > 0);
    if (branches.length === 0) return 'FALSE';
    const terms = [
      this.underAny('org_key', branches, args),
      this.underAny('org_to_key', branches, args),
    ];
    if (scope.global) terms.push('(org_key IS NULL AND org_to_key IS NULL)');
    return `(${terms.join(' OR ')})`;
  }

  /**
   * A page of rows the caller may see, newest first, with `id` below `cursor`
   * when one is given. Scope is enforced in SQL so no cross-tenant row is read
   * only to be filtered out. Reads fail closed by rethrowing.
   *
   * The scope's per-branch `LIKE '%,'||branch` is a leading wildcard, so the
   * read is not sargable and scans; it runs under a `statement_timeout` set for
   * this query alone (not the pool, whose sweeps must run unbounded) so a slow
   * read cannot pin a connection and starve the audit writes.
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
    where.push(this.scopeClause(scope, args));
    if (cursor !== undefined) {
      args.push(cursor);
      where.push(`id < $${args.length}`);
    }
    args.push(limit);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const sql = `SELECT id, time, actor, source, request_id, dn, entry_uuid,
              entry_type, operation, org, org_to, deltas
         FROM ${this.quoted} ${whereSql}
         ORDER BY id DESC LIMIT $${args.length}`;
    const client = await pool.connect();
    try {
      // SET LOCAL lives for the transaction, so it bounds this read alone.
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = ${READ_TIMEOUT_MS}`);
      const res = await client.query(sql, args);
      await client.query('COMMIT');
      return res.rows.map(rowToAuditRow);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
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

/** Escape the `LIKE` metacharacters, with `\` as the escape character. */
function likeEscape(value: string): string {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`);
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
