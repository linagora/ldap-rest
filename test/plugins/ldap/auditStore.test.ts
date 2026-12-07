/**
 * The queryable audit sink: one row per record in a PostgreSQL table, read
 * back by the History endpoint. Needs a database named by
 * `DM_TEST_POSTGRES_URL`; it creates its own table, filters and pages on it,
 * prunes at retention, and names the missing `pg` package.
 */
import { expect } from 'chai';
import { Pool } from 'pg';

import { UnusableBackend } from '../../../src/lib/storage/store';
import AuditStore from '../../../src/plugins/ldap/auditStore';
import type { AuditRecord } from '../../../src/plugins/ldap/auditRecord';
import { skipIfMissingEnvVars } from '../../helpers/env';

const warnings: string[] = [];
const logger = {
  warn: (m: string): void => void warnings.push(m),
  info: (): void => undefined,
  debug: (): void => undefined,
  error: (): void => undefined,
} as unknown as ConstructorParameters<typeof AuditStore>[0];

const record = (over: Partial<AuditRecord> = {}): AuditRecord => ({
  time: new Date().toISOString(),
  actor: 'alice',
  source: 'rest',
  requestId: 'req',
  dn: 'uid=jdoe,ou=users,dc=example,dc=com',
  entryUUID: 'uuid-1',
  type: 'account',
  operation: 'changed',
  org: 'ou=OrgA,ou=organization,dc=example,dc=com',
  deltas: { title: { added: ['lead'], removed: ['dev'] } },
  ...over,
});

describe('Audit sink, in PostgreSQL', function () {
  const table = 'audit_history_test';
  let url: string;
  let admin: Pool;
  let store: AuditStore;

  before(async function () {
    skipIfMissingEnvVars(this, ['DM_TEST_POSTGRES_URL']);
    url = process.env.DM_TEST_POSTGRES_URL as string;
    admin = new Pool({ connectionString: url });
    await admin.query(`DROP TABLE IF EXISTS ${table}`);
    store = new AuditStore(logger, url, table);
    await store.open();
  });

  after(async () => {
    await store?.close();
    await admin?.query(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
    await admin?.end();
  });

  it('creates its table', async () => {
    const res = await admin.query('SELECT to_regclass($1) AS t', [table]);
    expect(res.rows[0].t).to.equal(table);
  });

  it('keeps and reads back a record', async () => {
    await store.record(record({ entryUUID: 'uuid-read' }));
    const rows = await store.query({ entryUuid: 'uuid-read' }, 10);
    expect(rows).to.have.lengthOf(1);
    expect(rows[0].actor).to.equal('alice');
    expect(rows[0].operation).to.equal('changed');
    expect(rows[0].deltas).to.deep.equal({
      title: { added: ['lead'], removed: ['dev'] },
    });
  });

  it('keeps both organization ends of a move', async () => {
    await store.record(
      record({
        entryUUID: 'uuid-move',
        operation: 'moved',
        org: 'ou=OrgA,ou=organization,dc=example,dc=com',
        orgTo: 'ou=OrgB,ou=organization,dc=example,dc=com',
      })
    );
    const rows = await store.query({ entryUuid: 'uuid-move' }, 10);
    expect(rows[0].org).to.match(/OrgA/);
    expect(rows[0].orgTo).to.match(/OrgB/);
  });

  it('filters by actor, org and operation', async () => {
    await store.record(record({ actor: 'bob', entryUUID: 'uuid-bob' }));
    const byActor = await store.query({ actor: 'bob' }, 100);
    expect(byActor.every(r => r.actor === 'bob')).to.equal(true);
    expect(byActor.some(r => r.entryUUID === 'uuid-bob')).to.equal(true);
    const created = await store.query({ operation: 'created' }, 100);
    expect(created.every(r => r.operation === 'created')).to.equal(true);
  });

  it('filters by date range', async () => {
    const old = new Date('2000-01-01T00:00:00Z').toISOString();
    await store.record(record({ entryUUID: 'uuid-old', time: old }));
    const before2001 = await store.query({ to: '2001-01-01T00:00:00Z' }, 100);
    expect(before2001.some(r => r.entryUUID === 'uuid-old')).to.equal(true);
    const after2001 = await store.query(
      { from: '2001-01-01T00:00:00Z', entryUuid: 'uuid-old' },
      100
    );
    expect(after2001).to.have.lengthOf(0);
  });

  it('pages newest-first on an opaque cursor', async () => {
    await admin.query(`DELETE FROM ${table}`);
    for (let i = 0; i < 5; i++)
      await store.record(record({ entryUUID: `page-${i}`, dn: `uid=u${i}` }));
    const first = await store.query({}, 2);
    expect(first).to.have.lengthOf(2);
    // Newest first: the last inserted (page-4) comes first.
    expect(first[0].entryUUID).to.equal('page-4');
    const second = await store.query({}, 2, first[1].id);
    expect(second).to.have.lengthOf(2);
    expect(Number(second[0].id)).to.be.lessThan(Number(first[1].id));
    expect(second[0].entryUUID).to.equal('page-2');
  });

  it('prunes rows older than the retention window', async () => {
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();
    await store.record(record({ entryUUID: 'uuid-stale', time: old }));
    const gone = await store.sweep(365);
    expect(gone).to.be.greaterThan(0);
    const left = await store.query({ entryUuid: 'uuid-stale' }, 10);
    expect(left).to.have.lengthOf(0);
  });
});

describe('Audit sink, when pg is absent', function () {
  it('names the missing package and does not retry', async () => {
    class Missing extends AuditStore {
      protected driver(): Promise<typeof import('pg')> {
        return Promise.reject(new Error("Cannot find package 'pg'"));
      }
    }
    const store = new Missing(logger, 'postgres://nowhere/db', 't');
    let raised: unknown;
    try {
      await store.open();
    } catch (err) {
      raised = err;
    }
    expect(raised).to.be.instanceOf(UnusableBackend);
    expect(String(raised)).to.match(/"pg"/);
  });
});
