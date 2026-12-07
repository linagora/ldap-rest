/**
 * @module lib/storage/pgPool
 *
 * The PostgreSQL plumbing shared by the keyed `storage/postgres` store and the
 * `ldap/audit` sink: load the optional `pg` package, open a pool with sane
 * timeouts and a bound error listener, quote identifiers, and probe a table.
 * Each caller keeps only its own DDL and queries, so the two cannot drift.
 */
import { AsyncResource } from 'node:async_hooks';

import type winston from 'winston';

import { UnusableBackend } from './store.js';

export type Pg = typeof import('pg');
export type PgPool = InstanceType<Pg['Pool']>;

export const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : JSON.stringify(err);

/** Quote one identifier for SQL, doubling any embedded quote. */
export const quoteIdentifier = (identifier: string): string =>
  `"${identifier.replace(/"/g, '""')}"`;

/** `schema.table` or `table`, each part quoted. */
export const quoteTable = (table: string): string =>
  table.split('.').map(quoteIdentifier).join('.');

export interface PgPoolOptions {
  url: string;
  logger: winston.Logger;
  /** Named in the log line of a dropped connection. */
  name: string;
  /** Pool size cap; small by default so an outage cannot fan out. */
  max?: number;
  connectionTimeoutMillis?: number;
  /** Abort a query the server never answers, so a pool slot is not held. */
  queryTimeoutMillis?: number;
}

/**
 * Load `pg`, turning its absence into a clear {@link UnusableBackend} the
 * server refuses to start on, rather than a bare module-not-found.
 *
 * @param driver how to import `pg` (a seam a test can stand in for)
 * @param missing the sentence naming what is missing and why it is needed
 */
export async function loadPg(
  driver: () => Promise<Pg>,
  missing: string
): Promise<Pg> {
  try {
    return await driver();
  } catch (err) {
    throw new UnusableBackend(`${missing} (${errorText(err)})`);
  }
}

/**
 * A pool with bounded timeouts and an `'error'` listener bound to this moment
 * — without one, a connection the server drops while idle takes the whole
 * process down.
 */
export function createPgPool(pg: Pg, opts: PgPoolOptions): PgPool {
  const queryTimeout = opts.queryTimeoutMillis ?? 30000;
  const pool = new pg.Pool({
    connectionString: opts.url,
    connectionTimeoutMillis: opts.connectionTimeoutMillis ?? 10000,
    query_timeout: queryTimeout,
    statement_timeout: queryTimeout,
    max: opts.max ?? 10,
    allowExitOnIdle: true,
  });
  pool.on(
    'error',
    AsyncResource.bind((err: Error) =>
      opts.logger.warn(`${opts.name}: connection lost: ${errorText(err)}`)
    )
  );
  return pool;
}

/** Whether a table (its already-quoted name) exists. */
export async function tableExists(
  pool: PgPool,
  quoted: string
): Promise<boolean> {
  const found = await pool.query<{ t: string | null }>(
    'SELECT to_regclass($1) AS t',
    [quoted]
  );
  return Boolean(found.rows[0]?.t);
}
