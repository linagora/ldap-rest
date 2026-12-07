/**
 * The audit plugin end to end: it advertises History only with a PostgreSQL
 * sink, serves a scoped, paged, filtered History read, records nothing while
 * disabled, and attributes a trash restore and purge to the real caller (the
 * folded actor-context fix).
 *
 * Needs the embedded directory and a PostgreSQL database named by
 * `DM_TEST_POSTGRES_URL`; the read-path cases seed rows straight into the sink,
 * the actor cases drive real writes through the trash API.
 */
import { expect } from 'chai';
import supertest from 'supertest';
import { Pool } from 'pg';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import type { SearchResult } from '../../../src/lib/ldapActions';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type { Role } from '../../../src/abstract/plugin';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import AuthzScope from '../../../src/plugins/auth/authzScope';
import ConfigApi from '../../../src/plugins/configApi';
import OnLdapChange from '../../../src/plugins/ldap/onChange';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import TrashApi from '../../../src/plugins/ldap/trashApi';
import LdapAudit from '../../../src/plugins/ldap/audit';
import type { AuditRecord } from '../../../src/plugins/ldap/auditRecord';
import type AuditStore from '../../../src/plugins/ldap/auditStore';
import type { AuditScope } from '../../../src/plugins/ldap/auditStore';
import { skipIfMissingEnvVars } from '../../helpers/env';

class TestAuthPlugin extends AuthBase {
  name = 'testAuth';
  roles: Role[] = ['auth'] as const;
  authMethod(req: DmRequest, res: Response, next: () => void): void {
    const user = req.headers['x-test-user'];
    if (typeof user === 'string' && user) {
      req.user = user;
      return next();
    }
    res.status(401).json({ error: 'Unauthorized' });
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

/** Poll until `probe` returns a truthy value, or give up. */
async function waitFor<T>(probe: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 50; i++) {
    const value = await probe();
    if (value) return value;
    await sleep(100);
  }
  return probe();
}

describe('LdapAudit', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let audit: LdapAudit;
  let store: AuditStore;
  let admin: Pool;
  let base: string;
  let top: string;
  let orgA: string;
  let orgB: string;
  let trashBase: string;
  const table = 'audit_history_it';
  const env: Record<string, string | undefined> = {};

  const as = (uid: string): Record<string, string> => ({
    'X-Test-User': uid,
    Accept: 'application/json',
  });

  const ADMIN_A = 'aud.admin.a';
  const ADMIN_B = 'aud.admin.b';

  const seedRecord = (over: Partial<AuditRecord>): AuditRecord => ({
    time: new Date().toISOString(),
    actor: 'seed',
    source: 'rest',
    requestId: 'seed',
    dn: 'uid=seed,dc=example,dc=com',
    type: 'account',
    operation: 'changed',
    deltas: {},
    ...over,
  });

  before(function () {
    skipIfMissingEnvVars(this, [
      'DM_LDAP_DN',
      'DM_LDAP_PWD',
      'DM_LDAP_BASE',
      'DM_LDAP_TOP_ORGANIZATION',
      'DM_TEST_POSTGRES_URL',
    ]);
  });

  before(async function () {
    this.timeout(60000);
    base = process.env.DM_LDAP_BASE as string;
    top = process.env.DM_LDAP_TOP_ORGANIZATION as string;
    orgA = `ou=AudOrgA,${top}`;
    orgB = `ou=AudOrgB,${top}`;
    trashBase = `ou=audtrash,${base}`;

    admin = new Pool({ connectionString: process.env.DM_TEST_POSTGRES_URL });
    await admin.query(`DROP TABLE IF EXISTS ${table}`);

    const keep = (name: string, value?: string): void => {
      env[name] = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    keep('DM_PLUGINS', undefined);
    keep('DM_AUDIT_ENABLED', 'true');
    keep('DM_AUDIT_POSTGRES_URL', process.env.DM_TEST_POSTGRES_URL);
    keep('DM_AUDIT_TABLE', table);
    keep('DM_TRASH_BASE', trashBase);
    keep('DM_TRASH_WATCHED_BASES', top);
    keep('DM_TRASH_AUTO_CREATE', 'true');
    keep('DM_TRASH_PURGE_INTERVAL', '0');

    server = new DM();
    await server.ready;

    // Seed the directory as the server, before onChange and audit are
    // registered, so the seeding leaves no audit record of its own.
    for (const [org, ou, adminUid] of [
      [orgA, 'AudOrgA', ADMIN_A],
      [orgB, 'AudOrgB', ADMIN_B],
    ] as [string, string, string][]) {
      await server.ldap.delete(org).catch(() => undefined);
      await server.ldap.add(org, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou,
        twakeDepartmentPath: ou,
        twakeLocalAdminLink: `uid=${adminUid},${org}`,
      });
      await server.ldap.add(`uid=${adminUid},${org}`, {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid: adminUid,
        cn: adminUid,
        sn: 'Admin',
        mail: `${adminUid}@example.com`,
      });
    }

    await server.registerPlugin('configApi', new ConfigApi(server));
    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    await server.registerPlugin('authzLinid1', new AuthzLinid1(server));
    const scope = new AuthzScope(server);
    await server.registerPlugin('authzScope', scope);
    scope.afterLoad();
    await server.registerPlugin('onLdapChange', new OnLdapChange(server));
    await server.registerPlugin('trash', new TrashPlugin(server));
    await server.registerPlugin('trashApi', new TrashApi(server));
    audit = new LdapAudit(server);
    await server.registerPlugin('ldapAudit', audit);
    store = (audit as unknown as { store: AuditStore }).store;
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  after(async function () {
    this.timeout(30000);
    for (const dn of [`uid=${ADMIN_A},${orgA}`, `uid=${ADMIN_B},${orgB}`])
      await server?.ldap.delete(dn).catch(() => undefined);
    for (const org of [orgA, orgB])
      await server?.ldap.delete(org).catch(() => undefined);
    await server?.shutdown();
    await admin?.query(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
    await admin?.end().catch(() => undefined);
    for (const [name, value] of Object.entries(env))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  it('advertises History because a PostgreSQL sink is configured', async () => {
    const res = await request.get('/api/v1/config').set(as(ADMIN_A));
    expect(res.status).to.equal(200);
    expect(res.body.features.audit).to.include({
      enabled: true,
      history: true,
    });
    expect(res.body.features.audit.endpoints.history).to.equal('/api/v1/audit');
  });

  describe('History read', function () {
    before(async () => {
      await admin.query(`DELETE FROM ${table}`);
      // Ten records per organization, newest last.
      for (let i = 0; i < 10; i++) {
        await store.record(
          seedRecord({
            org: orgA,
            dn: `uid=a${i},${orgA}`,
            actor: ADMIN_A,
            operation: i % 2 ? 'created' : 'changed',
          })
        );
        await store.record(
          seedRecord({
            org: orgB,
            dn: `uid=b${i},${orgB}`,
            actor: ADMIN_B,
            operation: 'changed',
          })
        );
      }
    });

    it("shows a caller only their own branch's records", async () => {
      const a = await request.get('/api/v1/audit?limit=100').set(as(ADMIN_A));
      expect(a.status).to.equal(200);
      expect(a.body.entries.length).to.equal(10);
      expect(a.body.entries.every((e: AuditRecord) => e.org === orgA)).to.equal(
        true
      );
      const b = await request.get('/api/v1/audit?limit=100').set(as(ADMIN_B));
      expect(b.body.entries.every((e: AuditRecord) => e.org === orgB)).to.equal(
        true
      );
      // Not an oracle: B's records are simply absent from A's page.
      expect(a.body.entries.some((e: AuditRecord) => e.org === orgB)).to.equal(
        false
      );
    });

    it('pages on the returned cursor', async () => {
      const first = await request.get('/api/v1/audit?limit=4').set(as(ADMIN_A));
      expect(first.body.entries.length).to.equal(4);
      expect(first.body.cursor).to.be.a('string');
      const second = await request
        .get(`/api/v1/audit?limit=4&cursor=${first.body.cursor}`)
        .set(as(ADMIN_A));
      expect(second.body.entries.length).to.equal(4);
      const firstDns = new Set(
        first.body.entries.map((e: AuditRecord) => e.dn)
      );
      expect(
        second.body.entries.every((e: AuditRecord) => !firstDns.has(e.dn))
      ).to.equal(true);
    });

    it('honours the operation filter', async () => {
      const res = await request
        .get('/api/v1/audit?limit=100&operation=created')
        .set(as(ADMIN_A));
      expect(res.body.entries.length).to.be.greaterThan(0);
      expect(
        res.body.entries.every((e: AuditRecord) => e.operation === 'created')
      ).to.equal(true);
    });

    it('refuses with 403 a caller no authorization plugin places', async () => {
      const res = await request
        .get('/api/v1/audit?limit=100')
        .set(as('aud.nobody.anywhere'));
      expect(res.status).to.equal(403);
      expect(res.body.entries).to.equal(undefined);
      // Refused by the History's own scoping, not earlier on the way
      expect(JSON.stringify(res.body)).to.match(/can scope this request/);
    });

    describe('with several scoping plugins', function () {
      let saved: typeof server.loadedPlugins;
      type Answer = () => Promise<AuditScope | undefined>;
      let answer: Answer;

      // Placed first, so it is asked before authzLinid1.
      beforeEach(() => {
        saved = server.loadedPlugins;
        const fake = {
          name: 'fakeAuthz',
          roles: ['authz'],
          readableScope: () => answer(),
        } as unknown as (typeof saved)[string];
        server.loadedPlugins = { fakeAuthz: fake, ...saved };
      });
      afterEach(() => {
        server.loadedPlugins = saved;
      });

      const orgsOf = async (uid: string): Promise<Set<string>> => {
        const res = await request.get('/api/v1/audit?limit=100').set(as(uid));
        expect(res.status).to.equal(200);
        return new Set(res.body.entries.map((e: AuditRecord) => e.org));
      };

      it('asks the next plugin when the first cannot place the caller', async () => {
        answer = (): ReturnType<Answer> => Promise.resolve(undefined);
        expect([...(await orgsOf(ADMIN_A))]).to.deep.equal([orgA]);
      });

      it('takes the scope of the first plugin that places the caller', async () => {
        answer = (): ReturnType<Answer> =>
          Promise.resolve({ branches: [orgB], excluded: [], global: false });
        expect([...(await orgsOf(ADMIN_A))]).to.deep.equal([orgB]);
      });

      it('shows nothing when that plugin fails, rather than ask another', async () => {
        answer = (): ReturnType<Answer> =>
          Promise.reject(new Error('directory down'));
        expect((await orgsOf(ADMIN_A)).size).to.equal(0);
      });
    });

    it('rejects an unparseable date or cursor with 400, not 500', async () => {
      const bad = await request
        .get('/api/v1/audit?from=not-a-date')
        .set(as(ADMIN_A));
      expect(bad.status).to.equal(400);
      const badCursor = await request
        .get('/api/v1/audit?cursor=abc')
        .set(as(ADMIN_A));
      expect(badCursor.status).to.equal(400);
    });
  });

  describe('actor attribution of a trash restore and purge', function () {
    const uuidOf = async (dn: string): Promise<string> => {
      const res = (await server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['entryUUID'] },
        dn
      )) as SearchResult;
      return String(res.searchEntries[0]?.entryUUID);
    };

    // A scope wide enough to read back whatever the writes under test produced.
    const everything = (): AuditScope => ({
      branches: [],
      excluded: [],
      global: true,
    });

    const recordFor = async (
      uuid: string,
      operation: string
    ): Promise<AuditRecord | undefined> =>
      waitFor(async () => {
        const rows = await store.page(
          { entryUuid: uuid, operation },
          everything(),
          50
        );
        return rows[0];
      });

    it('records a restore as a first-class event, attributed to the caller', async () => {
      const dn = `uid=aud.restore,${orgA}`;
      await server.ldap.system
        .delete(`uid=aud.restore,${trashBase}`)
        .catch(() => undefined);
      await server.ldap.add(dn, {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid: 'aud.restore',
        cn: 'aud.restore',
        sn: 'R',
        mail: 'aud.restore@example.com',
      });
      const uuid = await uuidOf(dn);
      // Trash it as the server, then restore it as the administrator.
      await server.ldap.system.delete(dn);
      const res = await request
        .post('/api/v1/trash/uid=aud.restore/restore')
        .set(as(ADMIN_A))
        .send({});
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const rec = await recordFor(uuid, 'restored');
      expect(rec, 'the restore is recorded as "restored"').to.not.equal(
        undefined
      );
      expect(rec!.actor).to.equal(ADMIN_A);
      // Re-keyed onto the live DN, not the trash DN, so it sits with the rest
      // of the entry's history.
      expect(rec!.dn).to.equal(dn);
      await server.ldap.system.delete(dn).catch(() => undefined);
    });

    it('records a purge as "purged", attributed to the caller', async () => {
      const dn = `uid=aud.purge,${orgA}`;
      await server.ldap.add(dn, {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid: 'aud.purge',
        cn: 'aud.purge',
        sn: 'P',
        mail: 'aud.purge@example.com',
      });
      const uuid = await uuidOf(dn);
      await server.ldap.system.delete(dn);
      const res = await request
        .delete('/api/v1/trash/uid=aud.purge')
        .set(as(ADMIN_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const rec = await recordFor(uuid, 'purged');
      expect(rec, 'a purge is recorded as "purged"').to.not.equal(undefined);
      expect(rec!.actor).to.equal(ADMIN_A);
      expect(rec!.dn).to.equal(dn);
    });

    it('records a trashed group as "deleted" on the original DN, typed group', async () => {
      const dn = `cn=aud.grp,${orgA}`;
      await server.ldap.system.delete(dn).catch(() => undefined);
      await server.ldap.system
        .delete(`cn=aud.grp,${trashBase}`)
        .catch(() => undefined);
      await server.ldap.add(dn, {
        objectClass: ['top', 'groupOfNames'],
        cn: 'aud.grp',
        member: [`uid=${ADMIN_A},${orgA}`],
      });
      const uuid = await uuidOf(dn);
      // Delete as the administrator, so the move into the trash is attributed.
      const req = { user: ADMIN_A } as unknown as import('express').Request;
      await server.ldap.delete(dn, req);
      const rec = await recordFor(uuid, 'deleted');
      expect(rec, 'a trashed group is recorded as "deleted"').to.not.equal(
        undefined
      );
      expect(rec!.dn).to.equal(dn);
      expect(rec!.type).to.equal('group');
      expect(rec!.org).to.equal(orgA);
      expect(rec!.actor).to.equal(ADMIN_A);
      await server.ldap.system
        .delete(`cn=aud.grp,${trashBase}`)
        .catch(() => undefined);
    });
  });
});

describe('LdapAudit, without a search-filtering authorization plugin', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let admin: Pool;
  const table = 'audit_history_noauthz';
  const env: Record<string, string | undefined> = {};

  class TestAuthPlugin extends AuthBase {
    name = 'testAuth';
    roles: Role[] = ['auth'] as const;
    authMethod(req: DmRequest, res: Response, next: () => void): void {
      req.user = 'someone';
      next();
    }
  }

  before(function () {
    skipIfMissingEnvVars(this, [
      'DM_LDAP_DN',
      'DM_LDAP_PWD',
      'DM_LDAP_BASE',
      'DM_TEST_POSTGRES_URL',
    ]);
  });

  before(async function () {
    this.timeout(30000);
    admin = new Pool({ connectionString: process.env.DM_TEST_POSTGRES_URL });
    await admin.query(`DROP TABLE IF EXISTS ${table}`);
    const keep = (name: string, value?: string): void => {
      env[name] = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    keep('DM_PLUGINS', undefined);
    keep('DM_AUDIT_ENABLED', 'true');
    keep('DM_AUDIT_POSTGRES_URL', process.env.DM_TEST_POSTGRES_URL);
    keep('DM_AUDIT_TABLE', table);
    server = new DM();
    await server.ready;
    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    await server.registerPlugin('onLdapChange', new OnLdapChange(server));
    await server.registerPlugin('ldapAudit', new LdapAudit(server));
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  after(async function () {
    this.timeout(15000);
    await server?.shutdown();
    await admin?.query(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
    await admin?.end().catch(() => undefined);
    for (const [name, value] of Object.entries(env))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  it('refuses the History rather than disclose every tenant (503)', async () => {
    const res = await request
      .get('/api/v1/audit')
      .set({ Accept: 'application/json' });
    expect(res.status).to.equal(503);
  });
});

describe('LdapAudit, disabled', function () {
  let server: DM;
  const env: Record<string, string | undefined> = {};

  before(function () {
    skipIfMissingEnvVars(this, ['DM_LDAP_DN', 'DM_LDAP_PWD', 'DM_LDAP_BASE']);
  });

  before(async function () {
    this.timeout(30000);
    env.DM_PLUGINS = process.env.DM_PLUGINS;
    delete process.env.DM_PLUGINS;
    env.DM_AUDIT_ENABLED = process.env.DM_AUDIT_ENABLED;
    process.env.DM_AUDIT_ENABLED = 'false';
    server = new DM();
    await server.ready;
    await server.registerPlugin('onLdapChange', new OnLdapChange(server));
  });

  after(async function () {
    this.timeout(15000);
    await server?.shutdown();
    for (const [name, value] of Object.entries(env))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  it('does nothing: no sink, no advertisement, no subscription', async () => {
    const audit = new LdapAudit(server);
    await server.registerPlugin('ldapAudit', audit);
    expect(audit.getConfigApiData()).to.equal(undefined);
    expect((audit as unknown as { store: unknown }).store).to.equal(null);
    const branch = `ou=auditoff,${process.env.DM_LDAP_BASE}`;
    await server.ldap.delete(branch).catch(() => undefined);
    await server.ldap.add(branch, {
      objectClass: ['top', 'organizationalUnit'],
      ou: 'auditoff',
    });
    await server.ldap.delete(branch).catch(() => undefined);
    // The disabled plugin built no emit logger, so nothing was recorded.
    expect((audit as unknown as { emitLogger: unknown }).emitLogger).to.equal(
      undefined
    );
  });
});
