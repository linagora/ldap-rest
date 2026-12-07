/**
 * The queryable audit sink: one row per record in a PostgreSQL table, read
 * back by the History endpoint. Needs a database named by
 * `DM_TEST_POSTGRES_URL`; it creates its own table, filters and pages on it,
 * scopes every read by organization, prunes at retention, and names the
 * missing `pg` package.
 */
import { expect } from 'chai';
import { Pool } from 'pg';

import { UnusableBackend } from '../../../src/lib/storage/store';
import AuditStore, {
  type AuditScope,
} from '../../../src/plugins/ldap/auditStore';
import type { AuditRecord } from '../../../src/plugins/ldap/auditRecord';
import { skipIfMissingEnvVars } from '../../helpers/env';

const warnings: string[] = [];
const logger = {
  warn: (m: string): void => void warnings.push(m),
  info: (): void => undefined,
  debug: (): void => undefined,
  error: (): void => undefined,
} as unknown as ConstructorParameters<typeof AuditStore>[0];

const ORG_ROOT = 'ou=organization,dc=example,dc=com';
const ORG_A = `ou=OrgA,${ORG_ROOT}`;
const ORG_B = `ou=OrgB,${ORG_ROOT}`;
// A caller who reads the whole tree, org-less records included.
const wide: AuditScope = { branches: [], excluded: [], global: true };

const record = (over: Partial<AuditRecord> = {}): AuditRecord => ({
  time: new Date().toISOString(),
  actor: 'alice',
  source: 'rest',
  requestId: 'req',
  dn: 'uid=jdoe,ou=users,dc=example,dc=com',
  entryUUID: 'uuid-1',
  type: 'account',
  operation: 'changed',
  org: ORG_A,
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
    const rows = await store.page({ entryUuid: 'uuid-read' }, wide, 10);
    expect(rows).to.have.lengthOf(1);
    expect(rows[0].actor).to.equal('alice');
    expect(rows[0].operation).to.equal('changed');
    expect(rows[0].deltas).to.deep.equal({
      title: { added: ['lead'], removed: ['dev'] },
    });
  });

  it('keeps both organization ends of a move', async () => {
    await store.record(
      record({ entryUUID: 'uuid-move', operation: 'moved', orgTo: ORG_B })
    );
    const rows = await store.page({ entryUuid: 'uuid-move' }, wide, 10);
    expect(rows[0].org).to.match(/OrgA/);
    expect(rows[0].orgTo).to.match(/OrgB/);
  });

  it('filters by actor and operation, finding the row it should', async () => {
    await store.record(record({ actor: 'bob', entryUUID: 'uuid-bob' }));
    await store.record(
      record({ operation: 'created', entryUUID: 'uuid-made' })
    );
    const byActor = await store.page({ actor: 'bob' }, wide, 100);
    expect(byActor.every(r => r.actor === 'bob')).to.equal(true);
    expect(byActor.some(r => r.entryUUID === 'uuid-bob')).to.equal(true);
    const created = await store.page({ operation: 'created' }, wide, 100);
    expect(created.every(r => r.operation === 'created')).to.equal(true);
    expect(created.some(r => r.entryUUID === 'uuid-made')).to.equal(true);
  });

  it('filters by date range', async () => {
    const old = new Date('2000-01-01T00:00:00Z');
    await store.record(
      record({ entryUUID: 'uuid-old', time: old.toISOString() })
    );
    const before2001 = await store.page(
      { to: new Date('2001-01-01T00:00:00Z') },
      wide,
      100
    );
    expect(before2001.some(r => r.entryUUID === 'uuid-old')).to.equal(true);
    const after2001 = await store.page(
      { from: new Date('2001-01-01T00:00:00Z'), entryUuid: 'uuid-old' },
      wide,
      100
    );
    expect(after2001).to.have.lengthOf(0);
  });

  it('pages newest-first on an opaque cursor', async () => {
    await admin.query(`DELETE FROM ${table}`);
    for (let i = 0; i < 5; i++)
      await store.record(record({ entryUUID: `page-${i}`, dn: `uid=u${i}` }));
    const first = await store.page({}, wide, 2);
    expect(first).to.have.lengthOf(2);
    expect(first[0].entryUUID).to.equal('page-4');
    const second = await store.page({}, wide, 2, first[1].id);
    expect(second).to.have.lengthOf(2);
    expect(Number(second[0].id)).to.be.lessThan(Number(first[1].id));
    expect(second[0].entryUUID).to.equal('page-2');
  });

  it('shows only the organizations in the caller scope', async () => {
    await admin.query(`DELETE FROM ${table}`);
    await store.record(record({ entryUUID: 'mine', org: ORG_A }));
    await store.record(record({ entryUUID: 'theirs', org: ORG_B }));
    await store.record(record({ entryUUID: 'orgless', org: undefined }));
    const onlyA: AuditScope = {
      branches: [ORG_A],
      excluded: [],
      global: false,
    };
    const seen = await store.page({}, onlyA, 100);
    const uuids = seen.map(r => r.entryUUID);
    expect(uuids).to.include('mine');
    expect(uuids).to.not.include('theirs');
    expect(uuids).to.not.include('orgless');
    // Naming another tenant's record by entryUUID does not reach past scope.
    expect(
      await store.page({ entryUuid: 'theirs' }, onlyA, 100)
    ).to.have.lengthOf(0);
    // Org-less records surface only for a caller who reads the whole tree.
    expect(
      await store.page({ entryUuid: 'orgless' }, onlyA, 100)
    ).to.have.lengthOf(0);
    expect(
      (await store.page({ entryUuid: 'orgless' }, wide, 100)).map(
        r => r.entryUUID
      )
    ).to.deep.equal(['orgless']);
  });

  it('scopes an organization under an administered branch', async () => {
    await admin.query(`DELETE FROM ${table}`);
    await store.record(record({ entryUUID: 'under', org: ORG_A }));
    // A caller holding the parent branch sees the organizations beneath it…
    const parent: AuditScope = {
      branches: [ORG_ROOT],
      excluded: [],
      global: false,
    };
    expect(
      (await store.page({}, parent, 100)).map(r => r.entryUUID)
    ).to.deep.equal(['under']);
    // …but a branch that is a textual suffix of the key and not a DN ancestor
    // must not: `u=OrgA,<root>` is a suffix of the stored `ou=OrgA,<root>`, so
    // only the `,` boundary in the pattern keeps it from matching.
    const lookalike: AuditScope = {
      branches: [`u=OrgA,${ORG_ROOT}`],
      excluded: [],
      global: false,
    };
    expect(await store.page({}, lookalike, 100)).to.have.lengthOf(0);
  });

  it('matches on the DN boundary, LIKE metacharacters and all', async () => {
    await admin.query(`DELETE FROM ${table}`);
    // Unescaped, `_` and `%` in a branch are LIKE wildcards (`ou=a_b` would
    // match `ou=aXb`, `ou=a%b` would match `ou=aZZb`), and a `\` is the escape
    // character (`ou=a\5Cb`, stored with a literal backslash, would no longer
    // match its own children).
    const under = (uuid: string, ou: string): Promise<void> =>
      store.record(
        record({ entryUUID: uuid, org: `ou=team,ou=${ou},${ORG_ROOT}` })
      );
    await under('underscore-lookalike', 'aXb');
    await under('underscore', 'a_b');
    await under('percent-lookalike', 'aZZb');
    await under('percent', 'a%b');
    await under('backslash', 'a\\5Cb');
    const scope: AuditScope = {
      branches: ['a_b', 'a%b', 'a\\5Cb'].map(ou => `ou=${ou},${ORG_ROOT}`),
      excluded: [],
      global: false,
    };
    expect(
      (await store.page({}, scope, 100)).map(r => r.entryUUID).sort()
    ).to.deep.equal(['backslash', 'percent', 'underscore']);
  });

  it('subtracts a denied sub-branch from a granted parent', async () => {
    await admin.query(`DELETE FROM ${table}`);
    const payroll = `ou=payroll,${ORG_A}`;
    await store.record(record({ entryUUID: 'kept', org: ORG_A }));
    await store.record(record({ entryUUID: 'denied', org: payroll }));
    await store.record(
      record({ entryUUID: 'denied-deep', org: `ou=team,${payroll}` })
    );
    // Read on the organization, denied on one sub-branch under it.
    const scope: AuditScope = {
      branches: [ORG_A],
      excluded: [payroll],
      global: false,
    };
    expect(
      (await store.page({}, scope, 100)).map(r => r.entryUUID)
    ).to.deep.equal(['kept']);
  });

  it('subtracts a denied branch even from a global caller', async () => {
    await admin.query(`DELETE FROM ${table}`);
    await store.record(record({ entryUUID: 'everywhere', org: ORG_A }));
    await store.record(record({ entryUUID: 'secret', org: ORG_B }));
    const scope: AuditScope = { branches: [], excluded: [ORG_B], global: true };
    const uuids = (await store.page({}, scope, 100)).map(r => r.entryUUID);
    expect(uuids).to.include('everywhere');
    expect(uuids).to.not.include('secret');
  });

  it('scopes a move by either end', async () => {
    await admin.query(`DELETE FROM ${table}`);
    await store.record(
      record({
        entryUUID: 'crossing',
        operation: 'moved',
        org: ORG_A,
        orgTo: ORG_B,
      })
    );
    // Readable from the destination even though the source is out of scope.
    const toB: AuditScope = { branches: [ORG_B], excluded: [], global: false };
    expect(
      (await store.page({}, toB, 100)).map(r => r.entryUUID)
    ).to.deep.equal(['crossing']);
    // And from the source.
    const fromA: AuditScope = {
      branches: [ORG_A],
      excluded: [],
      global: false,
    };
    expect(
      (await store.page({}, fromA, 100)).map(r => r.entryUUID)
    ).to.deep.equal(['crossing']);
    // A third organization sees neither end.
    const other: AuditScope = {
      branches: [`ou=OrgC,${ORG_ROOT}`],
      excluded: [],
      global: false,
    };
    expect(await store.page({}, other, 100)).to.have.lengthOf(0);
  });

  it('an empty scope that is not global sees nothing', async () => {
    const closed: AuditScope = { branches: [], excluded: [], global: false };
    expect(await store.page({}, closed, 100)).to.have.lengthOf(0);
  });

  it('prunes rows older than the retention window', async () => {
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();
    await store.record(record({ entryUUID: 'uuid-stale', time: old }));
    // A fresh row must outlive the sweep.
    await store.record(record({ entryUUID: 'uuid-fresh' }));
    const gone = await store.sweep(365);
    expect(gone).to.be.greaterThan(0);
    expect(
      await store.page({ entryUuid: 'uuid-stale' }, wide, 10)
    ).to.have.lengthOf(0);
    expect(
      await store.page({ entryUuid: 'uuid-fresh' }, wide, 10)
    ).to.have.lengthOf(1);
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
