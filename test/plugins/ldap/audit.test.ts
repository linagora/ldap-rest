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
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type { Role } from '../../../src/abstract/plugin';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import AuthzPerBranch from '../../../src/plugins/auth/authzPerBranch';
import AuthzScope from '../../../src/plugins/auth/authzScope';
import ConfigApi from '../../../src/plugins/configApi';
import OnLdapChange from '../../../src/plugins/ldap/onChange';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import TrashApi from '../../../src/plugins/ldap/trashApi';
import LdapAudit from '../../../src/plugins/ldap/audit';
import type { AuditRecord } from '../../../src/plugins/ldap/auditRecord';
import type AuditStore from '../../../src/plugins/ldap/auditStore';
import type { AuditScope } from '../../../src/plugins/ldap/auditStore';
import { AuthzRefusedError } from '../../../src/lib/errors';
import { isDnInBranch } from '../../../src/lib/utils';
import {
  trashContainerOf,
  trashDnFor,
  trashSlotId,
} from '../../../src/lib/trashSlot';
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
    keep('DM_AUTHZ_GLOBAL_BRANCHES', `ou=audglobal,${base}`);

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

  const uuidOf = async (dn: string): Promise<string> => {
    const res = (await server.ldap.system.search(
      { paged: false, scope: 'base', attributes: ['entryUUID'] },
      dn
    )) as SearchResult;
    return String(res.searchEntries[0]?.entryUUID);
  };

  // A scope wide enough to read back whatever the writes under test produced.
  const everything = (): AuditScope => ({
    branches: [base],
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

    describe('of an attribute the API never returns', () => {
      const hidingPlugin = 'audHidingSchema';

      before(async () => {
        // Hidden under another name than the one the directory answers
        server.loadedPlugins[hidingPlugin] = {
          name: hidingPlugin,
          schema: {
            attributes: { surname: { type: 'string', neverReturn: true } },
          },
        } as unknown as (typeof server.loadedPlugins)[string];
        // As recorded before the attribute was hidden
        await store.record(
          seedRecord({
            org: orgA,
            dn: `uid=hidden,${orgA}`,
            actor: 'aud.hidden',
            deltas: {
              sn: { added: ['HiddenNew'], removed: ['HiddenOld'] },
              'sn;lang-fr': { added: ['HiddenNew'] },
              title: { added: ['shown'] },
            },
          })
        );
      });

      after(async () => {
        delete server.loadedPlugins[hidingPlugin];
        await admin.query(`DELETE FROM ${table} WHERE actor = 'aud.hidden'`);
      });

      it('should redact it in a stored record', async () => {
        const res = await request
          .get('/api/v1/audit?actor=aud.hidden')
          .set(as(ADMIN_A));
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(res.body.entries).to.have.length(1);
        expect(res.body.entries[0].deltas).to.deep.equal({
          sn: { changed: true },
          'sn;lang-fr': { changed: true },
          title: { added: ['shown'] },
        });
      });

      it('should not find a record by its value', async () => {
        for (const [value, found] of [
          ['HiddenNew', 0],
          ['hiddenold', 0],
          ['shown', 1],
        ] as [string, number][]) {
          const res = await request
            .get(`/api/v1/audit?value=${value}`)
            .set(as(ADMIN_A));
          expect(res.status, JSON.stringify(res.body)).to.equal(200);
          expect(res.body.entries, value).to.have.length(found);
        }
      });

      it('should redact it in a new record', async () => {
        const dn = `uid=${ADMIN_A},${orgA}`;
        const uuid = await uuidOf(dn);
        await server.ldap.modify(dn, { replace: { sn: 'HiddenWritten' } });
        try {
          const rec = await waitFor(async () =>
            (await store.page({ entryUuid: uuid }, everything(), 50)).find(
              row => row.deltas.sn
            )
          );
          expect(rec?.deltas.sn).to.deep.equal({ changed: true });
        } finally {
          await server.ldap.modify(dn, { replace: { sn: 'Admin' } });
          await waitFor(async () => {
            const rows = await store.page(
              { entryUuid: uuid },
              everything(),
              50
            );
            return rows.filter(row => row.deltas.sn).length > 1;
          });
          await admin.query(`DELETE FROM ${table} WHERE entry_uuid = $1`, [
            uuid,
          ]);
        }
      });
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

    it('refuses with 403 a caller the authorization layer refuses', async () => {
      // As a disabled account: refused by every hook, so by the History too.
      const linid1 = server.loadedPlugins.authzLinid1 as AuthzLinid1;
      const real = linid1.resolveUser.bind(linid1);
      linid1.resolveUser = (uid: string): Promise<string | null> =>
        uid === 'aud.disabled'
          ? Promise.reject(new AuthzRefusedError(`User ${uid} is not enabled`))
          : real(uid);
      try {
        const res = await request
          .get('/api/v1/audit?limit=100')
          .set(as('aud.disabled'));
        expect(res.status).to.equal(403);
        expect(res.body.entries).to.equal(undefined);
      } finally {
        linid1.resolveUser = real;
      }
    });

    it('resolves the caller through the shared resolution cache', async () => {
      const linid1 = server.loadedPlugins.authzLinid1 as AuthzLinid1;
      const real = linid1.resolveUser.bind(linid1);
      let lookups = 0;
      linid1.resolveUser = (uid: string): Promise<string | null> => {
        lookups++;
        return real(uid);
      };
      try {
        for (let i = 0; i < 2; i++) {
          const res = await request
            .get('/api/v1/audit?limit=1')
            .set(as(ADMIN_A));
          expect(res.status).to.equal(200);
        }
        expect(lookups).to.be.at.most(1);
      } finally {
        linid1.resolveUser = real;
      }
    });

    it('refuses with 403 a caller no authorization plugin places', async () => {
      const res = await request
        .get('/api/v1/audit?limit=100')
        .set(as('aud.nobody.anywhere'));
      expect(res.status).to.equal(403);
      expect(res.body.entries).to.equal(undefined);
      // Even where the operator lets an unresolved identity through the
      // hooks, the History does not serve it unscoped.
      const policy = server.config.authz_unresolved_user;
      server.config.authz_unresolved_user = 'allow';
      try {
        const allowed = await request
          .get('/api/v1/audit?limit=100')
          .set(as('aud.nobody.elsewhere'));
        expect(allowed.status).to.equal(403);
        expect(JSON.stringify(allowed.body)).to.match(/can scope this request/);
      } finally {
        server.config.authz_unresolved_user = policy;
      }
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
          Promise.resolve({ branches: [orgB], global: false });
        expect([...(await orgsOf(ADMIN_A))]).to.deep.equal([orgB]);
      });

      it('shows nothing when that plugin fails, rather than ask another', async () => {
        answer = (): ReturnType<Answer> =>
          Promise.reject(new Error('directory down'));
        expect((await orgsOf(ADMIN_A)).size).to.equal(0);
      });
    });

    it('follows an entry by its DN across a rename', async () => {
      const dn = `uid=${ADMIN_A},${orgA}`;
      const uuid = await uuidOf(dn);
      await store.record(
        seedRecord({ org: orgA, dn: `uid=former,${orgA}`, entryUUID: uuid })
      );
      await store.record(seedRecord({ org: orgA, dn, entryUUID: uuid }));
      const res = await request
        .get(`/api/v1/audit?entry=${encodeURIComponent(dn)}`)
        .set(as(ADMIN_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.entries.map((e: AuditRecord) => e.dn)).to.have.members([
        dn,
        `uid=former,${orgA}`,
      ]);
    });

    it('answers 404 for an entry the caller cannot read, or that is not there', async () => {
      // Attached to B: an account attached to nothing is anybody's to read
      const inB = `uid=aud.entry.b,${orgB}`;
      await server.ldap.add(inB, {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid: 'aud.entry.b',
        cn: 'aud.entry.b',
        sn: 'B',
        mail: 'aud.entry.b@example.com',
        twakeDepartmentLink: orgB,
        twakeDepartmentPath: 'AudOrgB',
      });
      try {
        const seen = await request
          .get(`/api/v1/audit?entry=${encodeURIComponent(inB)}`)
          .set(as(ADMIN_B));
        expect(seen.status, JSON.stringify(seen.body)).to.equal(200);
        const hidden = await request
          .get(`/api/v1/audit?entry=${encodeURIComponent(inB)}`)
          .set(as(ADMIN_A));
        expect(hidden.status).to.equal(404);
      } finally {
        await server.ldap.delete(inB).catch(() => undefined);
      }
      const missing = await request
        .get(`/api/v1/audit?entry=${encodeURIComponent(`uid=nobody,${orgA}`)}`)
        .set(as(ADMIN_A));
      expect(missing.status).to.equal(404);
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
      // A repeated filter is an array, not one value: refused, not widened
      const twice = await request
        .get(
          `/api/v1/audit?entry=${encodeURIComponent(orgA)}&entry=${encodeURIComponent(orgB)}`
        )
        .set(as(ADMIN_A));
      expect(twice.status).to.equal(400);
    });
  });

  /**
   * The History scope must never show a record the live search filter of
   * authzLinid1 hides from the same caller. Each fixture is written once, then
   * read both ways, for an organization administrator and for the holder of
   * the top organization.
   */
  describe('scope against the live search filter (authzLinid1)', function () {
    const TOP_ADMIN = 'aud.admin.top';
    let topAdminDn: string;
    let fixtures: Record<string, string>;
    const uuids: Record<string, string> = {};

    before(async function () {
      this.timeout(30000);
      const users = `ou=users,${base}`;
      const globalBranch = `ou=audglobal,${base}`;
      topAdminDn = `uid=${TOP_ADMIN},${users}`;
      fixtures = {
        linkedA: `uid=aud.eq.a,${users}`,
        linkedB: `uid=aud.eq.b,${users}`,
        linkless: `uid=aud.eq.loose,${users}`,
        inOrgA: `uid=aud.eq.inorg,${orgA}`,
        outsideTop: `ou=aud.eq.out,${base}`,
        inGlobal: `ou=aud.eq.g,${globalBranch}`,
        linkedInGlobal: `uid=aud.eq.gl,${globalBranch}`,
      };
      const account = (uid: string, link?: string): AttributesList => ({
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid,
        cn: uid,
        sn: 'Eq',
        mail: `${uid}@example.com`,
        ...(link ? { twakeDepartmentLink: link } : {}),
      });
      const unit = (ou: string): AttributesList => ({
        objectClass: ['top', 'organizationalUnit'],
        ou,
      });
      const cleanup = [...Object.values(fixtures), globalBranch, topAdminDn];
      for (const dn of cleanup)
        await server.ldap.system.delete(dn).catch(() => undefined);
      await server.ldap.add(topAdminDn, account(TOP_ADMIN));
      await server.ldap.system.modify(top, {
        add: {
          objectClass: 'twakeDepartment',
          twakeLocalAdminLink: topAdminDn,
        },
      });
      await server.ldap.add(globalBranch, unit('audglobal'));
      const entries: Record<string, AttributesList> = {
        linkedA: account('aud.eq.a', orgA),
        linkedB: account('aud.eq.b', orgB),
        linkless: account('aud.eq.loose'),
        inOrgA: account('aud.eq.inorg'),
        outsideTop: unit('aud.eq.out'),
        inGlobal: unit('aud.eq.g'),
        linkedInGlobal: account('aud.eq.gl', orgA),
      };
      for (const [name, dn] of Object.entries(fixtures)) {
        await server.ldap.add(dn, entries[name]);
        uuids[name] = await uuidOf(dn);
        await recordFor(uuids[name], 'created');
      }
    });

    after(async function () {
      this.timeout(30000);
      await server.ldap.system
        .modify(top, {
          delete: {
            twakeLocalAdminLink: topAdminDn,
            objectClass: 'twakeDepartment',
          },
        })
        .catch(() => undefined);
      for (const dn of [
        ...Object.values(fixtures),
        `ou=audglobal,${base}`,
        topAdminDn,
      ])
        await server.ldap.system.delete(dn).catch(() => undefined);
    });

    const live = async (uid: string, dn: string): Promise<boolean> => {
      try {
        const res = (await server.ldap.search(
          { paged: false, scope: 'base', attributes: ['*'] },
          dn,
          { user: uid, headers: {} } as unknown as DmRequest
        )) as SearchResult;
        return res.searchEntries.length > 0;
      } catch {
        return false;
      }
    };
    const inHistory = async (
      uid: string,
      uuid: string,
      operation?: string
    ): Promise<boolean> => {
      const res = await request
        .get(
          `/api/v1/audit?entryUuid=${uuid}` +
            (operation ? `&operation=${operation}` : '')
        )
        .set(as(uid));
      expect(res.status).to.equal(200);
      return res.body.entries.length > 0;
    };
    const both = async (
      uid: string
    ): Promise<Record<string, [boolean, boolean]>> => {
      const seen: Record<string, [boolean, boolean]> = {};
      for (const [name, dn] of Object.entries(fixtures))
        seen[name] = [await live(uid, dn), await inHistory(uid, uuids[name])];
      return seen;
    };

    it('shows an organization administrator nothing live hides', async () => {
      // [live, History]: the History is narrower on entries that carry no
      // organization, which live are reference data every administrator reads.
      expect(await both(ADMIN_A)).to.deep.equal({
        linkedA: [true, true],
        linkedB: [false, false],
        linkless: [true, false],
        inOrgA: [true, true],
        outsideTop: [true, false],
        inGlobal: [false, false],
        linkedInGlobal: [false, false],
      });
    });

    it('shows the holder of the top organization what it reads live', async () => {
      expect(await both(TOP_ADMIN)).to.deep.equal({
        linkedA: [true, true],
        linkedB: [true, true],
        linkless: [true, true],
        inOrgA: [true, true],
        outsideTop: [true, true],
        inGlobal: [true, true],
        linkedInGlobal: [true, true],
      });
    });

    it('shows no org-less record to a holder of the tree who cannot read a global branch', async () => {
      // As when --authz-global-organization lies outside what they hold.
      const linid1 = server.loadedPlugins.authzLinid1 as AuthzLinid1;
      const real = linid1.getUserPermissions.bind(linid1);
      linid1.getUserPermissions = (
        user,
        branch
      ): ReturnType<AuthzLinid1['getUserPermissions']> =>
        isDnInBranch(branch, `ou=audglobal,${base}`)
          ? Promise.resolve({ read: false, write: false, delete: false })
          : real(user, branch);
      try {
        expect(await inHistory(TOP_ADMIN, uuids.linkless)).to.equal(false);
        expect(await inHistory(TOP_ADMIN, uuids.linkedB)).to.equal(true);
      } finally {
        linid1.getUserPermissions = real;
      }
    });

    it('hides a move into a global branch from the organization it left', async () => {
      const from = `uid=aud.eq.mv,ou=users,${base}`;
      const to = `uid=aud.eq.mv,ou=audglobal,${base}`;
      for (const dn of [from, to])
        await server.ldap.system.delete(dn).catch(() => undefined);
      await server.ldap.add(from, {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid: 'aud.eq.mv',
        cn: 'aud.eq.mv',
        sn: 'Eq',
        mail: 'aud.eq.mv@example.com',
        twakeDepartmentLink: orgA,
      });
      try {
        const uuid = await uuidOf(from);
        await server.ldap.system.move(from, to);
        await recordFor(uuid, 'moved');
        expect([
          await live(ADMIN_A, to),
          await inHistory(ADMIN_A, uuid, 'moved'),
        ]).to.deep.equal([false, false]);
        expect([
          await live(TOP_ADMIN, to),
          await inHistory(TOP_ADMIN, uuid, 'moved'),
        ]).to.deep.equal([true, true]);
      } finally {
        for (const dn of [from, to])
          await server.ldap.system.delete(dn).catch(() => undefined);
      }
    });
  });

  describe('actor attribution of a trash restore and purge', function () {
    it('records a restore as a first-class event, attributed to the caller', async () => {
      const dn = `uid=aud.restore,${orgA}`;
      await server.ldap.system
        .delete(trashDnFor(dn, trashBase))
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
        .post(
          `/api/v1/trash/${trashSlotId(trashDnFor(dn, trashBase), trashBase)}/restore`
        )
        .set(as(ADMIN_A))
        .send({});
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const rec = await recordFor(uuid, 'restored');
      expect(rec, 'the restore is recorded as "restored"').to.not.equal(
        undefined
      );
      expect(rec!.actor).to.equal(ADMIN_A);
      // Keyed on the live DN, not the trash DN, so it sits with the rest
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
        .delete(
          `/api/v1/trash/${trashSlotId(trashDnFor(dn, trashBase), trashBase)}`
        )
        .set(as(ADMIN_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const rec = await recordFor(uuid, 'purged');
      expect(rec, 'a purge is recorded as "purged"').to.not.equal(undefined);
      expect(rec!.actor).to.equal(ADMIN_A);
      // Kept on the trash DN; the `deleted` record of the same entryUUID names
      // the original one.
      expect(rec!.dn).to.equal(trashDnFor(dn, trashBase));
    });

    it('records a trashed group as "deleted" on the original DN, typed group', async () => {
      const dn = `cn=aud.grp,${orgA}`;
      await server.ldap.system.delete(dn).catch(() => undefined);
      await server.ldap.system
        .delete(trashDnFor(dn, trashBase))
        .catch(() => undefined);
      await server.ldap.add(dn, {
        objectClass: ['top', 'groupOfNames'],
        cn: 'aud.grp',
        member: [`uid=${ADMIN_A},${orgA}`],
      });
      const uuid = await uuidOf(dn);
      // Emptied by the tests above, so this delete creates it again
      const container = trashContainerOf(dn, trashBase);
      await server.ldap.system.delete(container).catch(() => undefined);
      // Delete as the administrator, so the move into the trash is attributed.
      const req = { user: ADMIN_A } as unknown as import('express').Request;
      await server.ldap.delete(dn, req);
      const rec = await recordFor(uuid, 'deleted');
      expect(rec, 'a trashed group is recorded as "deleted"').to.not.equal(
        undefined
      );
      expect(
        await store.page(
          { entryUuid: await uuidOf(container) },
          everything(),
          1
        ),
        'the trash container is bookkeeping, not History'
      ).to.deep.equal([]);
      expect(rec!.dn).to.equal(dn);
      expect(rec!.type).to.equal('group');
      expect(rec!.org).to.equal(orgA);
      expect(rec!.actor).to.equal(ADMIN_A);
      await server.ldap.system
        .delete(trashDnFor(dn, trashBase))
        .catch(() => undefined);
    });
  });
});

describe('LdapAudit, with no authorization plugin that scopes the History', function () {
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
    // Filters searches, but does not implement the History scope.
    keep(
      'DM_AUTHZ_PER_BRANCH_CONFIG',
      JSON.stringify({
        users: {
          someone: { [process.env.DM_LDAP_BASE as string]: { read: true } },
        },
      })
    );
    server = new DM();
    await server.ready;
    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    await server.registerPlugin('authzPerBranch', new AuthzPerBranch(server));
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
