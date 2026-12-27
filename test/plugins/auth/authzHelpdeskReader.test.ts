/**
 * authzLinid1 grants two narrower per-organization roles beside the local
 * administrator: a reader, who reads the branch and writes nothing, and a
 * helpdesk, who reads the branch and may only reset a password, lock or
 * unlock, and set the lifecycle state to the enabled or disabled value.
 *
 * Everything else a helpdesk might attempt — any other attribute, a state
 * that is neither value, a create, delete, rename, or a write across the
 * tenant — is refused, fail-closed. The roles are read from the organization,
 * so removing an account from one revokes it at the next token.
 */
import { expect } from 'chai';
import supertest from 'supertest';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import type {
  AttributesList,
  ModifyRequest,
  SearchResult,
} from '../../../src/lib/ldapActions';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type { Role } from '../../../src/abstract/plugin';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import AuthzScope from '../../../src/plugins/auth/authzScope';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import LdapAccountLifecycle from '../../../src/plugins/ldap/accountLifecycle';
import Scim from '../../../src/plugins/scim/scim';
import AccountServices from '../../../src/plugins/twake/accountServices';
import { skipIfMissingEnvVars } from '../../helpers/env';
import { isAuthzRefusal } from '../../../src/lib/errors';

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

describe('AuthzLinid1 helpdesk and reader roles', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let authz: AuthzLinid1;
  let base: string;
  let userBranch: string;
  let orgA: string;
  let orgB: string;
  let subA: string;
  let active: string;
  let disabled: string;
  /** The accounts whose mail service was set up */
  const setUp: string[] = [];
  const ADMIN_A = 'hr.admin.a';
  const ADMIN_B = 'hr.admin.b';
  const HELPDESK_A = 'hr.helpdesk.a';
  const READER_A = 'hr.reader.a';
  const IN_A = 'hr.user.a';
  const IN_B = 'hr.user.b';
  // Attached to a sub-organization of orgA: it tests the administrator floor.
  const IN_SUB = 'hr.user.sub.a';
  const accounts = [ADMIN_A, ADMIN_B, HELPDESK_A, READER_A, IN_A, IN_B, IN_SUB];

  let previousSchema: string | undefined;
  let previousHelpdesk: string | undefined;
  let previousReader: string | undefined;

  const as = (uid: string): Record<string, string> => ({
    'X-Test-User': uid,
    Accept: 'application/json',
  });
  const dnOf = (uid: string): string => `uid=${uid},${userBranch}`;

  before(function () {
    skipIfMissingEnvVars(this, [
      'DM_LDAP_DN',
      'DM_LDAP_PWD',
      'DM_LDAP_BASE',
      'DM_LDAP_TOP_ORGANIZATION',
    ]);
  });

  before(async function () {
    this.timeout(20000);
    base = process.env.DM_LDAP_BASE as string;
    userBranch = `ou=users,${base}`;
    orgA = `ou=HrRoleOrgA,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
    orgB = `ou=HrRoleOrgB,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
    subA = `ou=HrRoleSubA,${orgA}`;
    active = `cn=active,ou=twakeAccountStatus,ou=nomenclature,${base}`;
    disabled = `cn=disabled,ou=twakeAccountStatus,ou=nomenclature,${base}`;

    previousSchema = process.env.DM_LDAP_FLAT_SCHEMA;
    process.env.DM_LDAP_FLAT_SCHEMA = './static/schemas/twake/users.json';
    previousHelpdesk = process.env.DM_AUTHZ_HELPDESK_ATTRIBUTE;
    process.env.DM_AUTHZ_HELPDESK_ATTRIBUTE = 'twakeHelpdeskLink';
    previousReader = process.env.DM_AUTHZ_READER_ATTRIBUTE;
    process.env.DM_AUTHZ_READER_ATTRIBUTE = 'twakeReaderLink';

    server = new DM();
    await server.ready;

    const account = (uid: string, org: string): AttributesList => ({
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid,
      cn: uid,
      sn: 'Role',
      givenName: 'Test',
      displayName: `Test ${uid}`,
      employeeNumber: `HR-${uid}`,
      mail: `${uid}@example.com`,
      userPassword: 'original-secret',
      twakeDepartmentLink: org,
      twakeDepartmentPath: 'HrRoleOrg',
      twakeAccountStatus: active,
    });
    for (const [uid, org] of [
      [ADMIN_A, orgA],
      [ADMIN_B, orgB],
      [HELPDESK_A, orgA],
      [READER_A, orgA],
      [IN_A, orgA],
      [IN_B, orgB],
      [IN_SUB, subA],
    ] as [string, string][]) {
      await server.ldap.delete(dnOf(uid)).catch(() => undefined);
      await server.ldap.add(dnOf(uid), account(uid, org));
    }

    for (const [dn, ou, extra] of [
      [
        orgA,
        'HrRoleOrgA',
        {
          twakeLocalAdminLink: [dnOf(ADMIN_A)],
          twakeHelpdeskLink: [dnOf(HELPDESK_A)],
          twakeReaderLink: [dnOf(READER_A)],
        },
      ],
      [orgB, 'HrRoleOrgB', { twakeLocalAdminLink: [dnOf(ADMIN_B)] }],
      // A sub-organization of orgA. ADMIN_A administers orgA and is named reader
      // of this child; HELPDESK_A is helpdesk of orgA and reader of this child;
      // READER_A is only a reader of orgA and of this child.
      [
        subA,
        'HrRoleSubA',
        {
          twakeReaderLink: [dnOf(ADMIN_A), dnOf(HELPDESK_A), dnOf(READER_A)],
        },
      ],
    ] as [string, string, AttributesList][]) {
      await server.ldap.delete(dn).catch(() => undefined);
      await server.ldap.add(dn, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou,
        twakeDepartmentPath: ou,
        ...extra,
      });
    }

    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    authz = new AuthzLinid1(server);
    await server.registerPlugin('authzLinid1', authz);
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    await server.registerPlugin(
      'ldapAccountLifecycle',
      new LdapAccountLifecycle(server)
    );
    const services = new AccountServices(server);
    await server.registerPlugin('accountServices', services);
    services.register({
      service: 'mail',
      concerns: () => true,
      check: () => Promise.resolve({ state: 'ready' }),
      setup: account => {
        setUp.push(account.dn);
        return Promise.resolve();
      },
    });
    Object.assign(server.config, {
      scim_user_base: userBranch,
      scim_user_object_class: ['twakeAccount', 'twakeWhitePages'],
    });
    await server.registerPlugin('scim', new Scim(server));
    const scope = new AuthzScope(server);
    await server.registerPlugin('authzScope', scope);
    scope.afterLoad();
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  after(async () => {
    for (const uid of accounts)
      await server.ldap.delete(dnOf(uid)).catch(() => undefined);
    for (const dn of [subA, orgA, orgB])
      await server.ldap.delete(dn).catch(() => undefined);
    if (previousSchema === undefined) delete process.env.DM_LDAP_FLAT_SCHEMA;
    else process.env.DM_LDAP_FLAT_SCHEMA = previousSchema;
    if (previousHelpdesk === undefined)
      delete process.env.DM_AUTHZ_HELPDESK_ATTRIBUTE;
    else process.env.DM_AUTHZ_HELPDESK_ATTRIBUTE = previousHelpdesk;
    if (previousReader === undefined)
      delete process.env.DM_AUTHZ_READER_ATTRIBUTE;
    else process.env.DM_AUTHZ_READER_ATTRIBUTE = previousReader;
  });

  // IN_A and IN_SUB are the accounts the write tests change; put them back each
  // time (IN_SUB is attached to the sub-organization).
  beforeEach(async () => {
    for (const [uid, org] of [
      [IN_A, orgA],
      [IN_SUB, subA],
    ] as [string, string][]) {
      await server.ldap.delete(dnOf(uid)).catch(() => undefined);
      await server.ldap.add(dnOf(uid), {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid,
        cn: uid,
        sn: 'Role',
        givenName: 'Test',
        displayName: `Test ${uid}`,
        employeeNumber: `HR-${uid}`,
        mail: `${uid}@example.com`,
        userPassword: 'original-secret',
        twakeDepartmentLink: org,
        twakeDepartmentPath: 'HrRoleOrg',
        twakeAccountStatus: active,
      });
    }
  });

  const read = async (uid: string, attribute: string): Promise<unknown> => {
    const res = (await server.ldap.search(
      { paged: false, scope: 'base', attributes: [attribute] },
      dnOf(uid)
    )) as SearchResult;
    const value = res.searchEntries[0]?.[attribute];
    return Buffer.isBuffer(value) ? value.toString() : value;
  };

  const fullBody = (uid: string): Record<string, unknown> => ({
    givenName: 'New',
    sn: 'Account',
    displayName: 'New Account',
    employeeNumber: `HR-${uid}`,
    mail: `${uid}@example.com`,
    userPassword: 'a-new-password',
    twakeDepartmentLink: orgA,
  });

  describe('reader', () => {
    it('reads the branch and lists its accounts', async () => {
      const res = await request.get('/api/v1/ldap/users').set(as(READER_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body).to.have.property(IN_A);
    });

    it('reads one account of the branch', async () => {
      const res = await request
        .get(`/api/v1/ldap/users/${IN_A}`)
        .set(as(READER_A));
      expect(res.status).to.equal(200);
    });

    it('refuses an attribute write', async () => {
      const res = await request
        .put(`/api/v1/ldap/users/${IN_A}`)
        .set(as(READER_A))
        .send({ replace: { displayName: 'Changed by reader' } });
      expect(res.status).to.equal(403);
    });

    it('refuses a password reset', async () => {
      const res = await request
        .post(`/api/v1/ldap/users/${IN_A}/password`)
        .set(as(READER_A))
        .send({ password: 'taken-over' });
      expect(res.status).to.equal(403);
    });

    it('refuses a status change', async () => {
      const res = await request
        .post(`/api/v1/ldap/users/${IN_A}/status`)
        .set(as(READER_A))
        .send({ state: 'disabled' });
      expect(res.status).to.equal(403);
      expect(await read(IN_A, 'twakeAccountStatus')).to.equal(active);
    });

    it('refuses a delete', async () => {
      const res = await request
        .delete(`/api/v1/ldap/users/${IN_A}`)
        .set(as(READER_A));
      expect(res.status).to.equal(403);
    });

    it('refuses a create', async () => {
      const res = await request
        .post('/api/v1/ldap/users')
        .set(as(READER_A))
        .send(fullBody('hr.reader.new'));
      expect(res.status).to.equal(403);
    });
  });

  describe('helpdesk', () => {
    it('reads the branch and lists its accounts', async () => {
      const res = await request.get('/api/v1/ldap/users').set(as(HELPDESK_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body).to.have.property(IN_A);
    });

    it('resets the password of an account of the branch', async () => {
      const before = await read(IN_A, 'userPassword');
      const res = await request
        .post(`/api/v1/ldap/users/${IN_A}/password`)
        .set(as(HELPDESK_A))
        .send({ password: 'new-secret' });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await read(IN_A, 'userPassword')).not.to.deep.equal(before);
    });

    it('sets the state to disabled and back to active', async () => {
      const off = await request
        .post(`/api/v1/ldap/users/${IN_A}/status`)
        .set(as(HELPDESK_A))
        .send({ state: 'disabled' });
      expect(off.status, JSON.stringify(off.body)).to.equal(200);
      expect(await read(IN_A, 'twakeAccountStatus')).to.equal(disabled);

      const on = await request
        .post(`/api/v1/ldap/users/${IN_A}/status`)
        .set(as(HELPDESK_A))
        .send({ state: 'enabled' });
      expect(on.status, JSON.stringify(on.body)).to.equal(200);
      expect(await read(IN_A, 'twakeAccountStatus')).to.equal(active);
    });

    for (const state of ['noAccess', 'toDelete']) {
      it(`refuses setting the state to ${state}`, async () => {
        const res = await request
          .post(`/api/v1/ldap/users/${IN_A}/status`)
          .set(as(HELPDESK_A))
          .send({ state });
        expect(res.status, JSON.stringify(res.body)).to.equal(403);
        expect(await read(IN_A, 'twakeAccountStatus')).to.equal(active);
      });
    }

    it('refuses any other attribute write', async () => {
      const res = await request
        .put(`/api/v1/ldap/users/${IN_A}`)
        .set(as(HELPDESK_A))
        .send({ replace: { displayName: 'Changed by helpdesk' } });
      expect(res.status).to.equal(403);
      expect(await read(IN_A, 'displayName')).to.equal(`Test ${IN_A}`);
    });

    it('refuses a create', async () => {
      const res = await request
        .post('/api/v1/ldap/users')
        .set(as(HELPDESK_A))
        .send(fullBody('hr.helpdesk.new'));
      expect(res.status).to.equal(403);
    });

    it('refuses a delete', async () => {
      const res = await request
        .delete(`/api/v1/ldap/users/${IN_A}`)
        .set(as(HELPDESK_A));
      expect(res.status).to.equal(403);
    });

    it('refuses a move (rename) of an account out of the branch', async () => {
      const res = await request
        .post(`/api/v1/ldap/users/${IN_A}/move`)
        .set(as(HELPDESK_A))
        .send({ targetOrgDn: orgB });
      expect(res.status).to.equal(403);
    });

    it('refuses resetting the password of an administrator account', async () => {
      const res = await request
        .post(`/api/v1/ldap/users/${ADMIN_A}/password`)
        .set(as(HELPDESK_A))
        .send({ password: 'taken-over' });
      expect(res.status, JSON.stringify(res.body)).to.equal(403);
    });

    it('allows a lock and an unlock through the modify hook', async () => {
      const judge = (changes: ModifyRequest): Promise<unknown> =>
        Promise.resolve(
          authz.hooks.ldapmodifyrequest!([
            dnOf(IN_A),
            changes,
            0,
            { user: HELPDESK_A, headers: {} } as unknown as DmRequest,
          ])
        );
      let error: unknown;
      await judge({
        replace: { pwdAccountLockedTime: '20200101000000Z' },
      }).catch((err: unknown) => (error = err));
      expect(error, 'lock refused').to.equal(undefined);
      await judge({ delete: ['pwdAccountLockedTime'] }).catch(
        (err: unknown) => (error = err)
      );
      expect(error, 'unlock refused').to.equal(undefined);
    });

    it('refuses a disallowed attribute through the modify hook, fail-closed', async () => {
      let error: unknown;
      await Promise.resolve(
        authz.hooks.ldapmodifyrequest!([
          dnOf(IN_A),
          { replace: { displayName: 'Changed in hook' } },
          0,
          { user: HELPDESK_A, headers: {} } as unknown as DmRequest,
        ])
      ).catch((err: unknown) => (error = err));
      expect(isAuthzRefusal(error)).to.equal(true);
    });

    const unlock = (uid: string): Promise<unknown> =>
      Promise.resolve(
        authz.hooks.ldapmodifyrequest!([
          dnOf(uid),
          { delete: ['pwdAccountLockedTime'] },
          0,
          { user: HELPDESK_A, headers: {} } as unknown as DmRequest,
        ])
      );

    // `000001010000Z` is the administrative lock SCIM writes to deactivate an
    // account; a real timestamp is a lock set after failed sign-ins.
    it('refuses lifting the administrative lock through the modify hook', async () => {
      await server.ldap.modify(dnOf(IN_A), {
        replace: { pwdAccountLockedTime: '000001010000Z' },
      });
      let error: unknown;
      await unlock(IN_A).catch((err: unknown) => (error = err));
      expect(isAuthzRefusal(error)).to.equal(true);
    });

    it('allows lifting a lock set after failed sign-ins', async () => {
      await server.ldap.modify(dnOf(IN_A), {
        replace: { pwdAccountLockedTime: '20260102030405Z' },
      });
      let error: unknown;
      await unlock(IN_A).catch((err: unknown) => (error = err));
      expect(error, 'unlock refused').to.equal(undefined);
    });

    // OpenLDAP refuses a multi-valued pwdAccountLockedTime and an unreadable
    // lock cannot be staged in the directory, so these stub the stored-lock
    // read to exercise the two fail-closed guards directly.
    type LockStub = {
      storedLock(dn: string, attribute: string): Promise<string[]>;
    };
    const withStoredLock = async (
      impl: () => Promise<string[]>,
      body: () => Promise<void>
    ): Promise<void> => {
      const stubbed = authz as unknown as LockStub;
      const original = stubbed.storedLock.bind(authz);
      stubbed.storedLock = impl;
      try {
        await body();
      } finally {
        stubbed.storedLock = original;
      }
    };

    it('refuses lifting the administrative lock held beside another value', async () => {
      await withStoredLock(
        () => Promise.resolve(['20260102030405Z', '000001010000Z']),
        async () => {
          let error: unknown;
          await unlock(IN_A).catch((err: unknown) => (error = err));
          expect(isAuthzRefusal(error)).to.equal(true);
        }
      );
    });

    it('refuses a lock change when the stored lock cannot be read', async () => {
      await withStoredLock(
        () => Promise.reject(new Error('read failed')),
        async () => {
          let error: unknown;
          await unlock(IN_A).catch((err: unknown) => (error = err));
          expect(isAuthzRefusal(error)).to.equal(true);
        }
      );
    });
  });

  describe('tenant isolation and the existence oracle', () => {
    // A helpdesk of one tenant must not learn, from the answer, whether an
    // account of another tenant exists: a write on an existing sibling-tenant
    // account, on an absent one, and on an existing but unlinked one must all
    // answer the same — status and body — and so must a read.
    it('answers a cross-tenant account exactly as an absent one', async () => {
      const pw = (id: string): supertest.Test =>
        request
          .post(`/api/v1/ldap/users/${id}/password`)
          .set(as(HELPDESK_A))
          .send({ password: 'taken-over' });

      const sibling = await pw(IN_B); // exists, attached to orgB
      const absent = await pw('hr.user.absent'); // no such entry
      expect(sibling.status).to.equal(403);
      expect(sibling.status).to.equal(absent.status);
      // The body, not only the status: the refusal names no branch to the
      // client, so it cannot be read as an existence oracle.
      expect(sibling.body).to.deep.equal(absent.body);
      expect(await read(IN_B, 'userPassword')).to.not.equal('taken-over');

      const seen = await request
        .get(`/api/v1/ldap/users/${IN_B}`)
        .set(as(HELPDESK_A));
      const unseen = await request
        .get('/api/v1/ldap/users/hr.user.absent')
        .set(as(HELPDESK_A));
      expect(seen.status).to.equal(404);
      expect(seen.status).to.equal(unseen.status);
      expect(seen.body).to.deep.equal(unseen.body);
    });
  });

  describe('scope', () => {
    it('reports each role and its permissions', async () => {
      const roleOn = async (uid: string): Promise<AttributesList> => {
        const res = await request.get('/api/v1/authz/scope').set(as(uid));
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        const branch = (
          res.body.branches as {
            dn: string;
            role?: string;
            write?: boolean;
            read?: boolean;
          }[]
        ).find(entry => entry.dn === orgA);
        return branch as unknown as AttributesList;
      };

      const admin = await roleOn(ADMIN_A);
      expect(admin).to.include({ role: 'admin', write: true });
      const helpdesk = await roleOn(HELPDESK_A);
      expect(helpdesk).to.include({
        role: 'helpdesk',
        read: true,
        write: false,
      });
      const reader = await roleOn(READER_A);
      expect(reader).to.include({ role: 'reader', read: true, write: false });
    });
  });

  // A reader or helpdesk role only widens access: naming an administrator of a
  // parent as reader of a child must not demote them on that child's accounts.
  describe('administrator floor on an enclosing role', () => {
    it('keeps full write on a child it administers through the parent', async () => {
      const res = await request
        .put(`/api/v1/ldap/users/${IN_SUB}`)
        .set(as(ADMIN_A))
        .send({ replace: { displayName: 'Changed by parent admin' } });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await read(IN_SUB, 'displayName')).to.equal(
        'Changed by parent admin'
      );
    });

    it('keeps delete on a child it administers through the parent', async () => {
      const res = await request
        .delete(`/api/v1/ldap/users/${IN_SUB}`)
        .set(as(ADMIN_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
    });

    it('reports the child branch as administered in the scope', async () => {
      const res = await request.get('/api/v1/authz/scope').set(as(ADMIN_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const child = (
        res.body.branches as {
          dn: string;
          role?: string;
          write?: boolean;
          delete?: boolean;
        }[]
      ).find(entry => entry.dn === subA);
      expect(child).to.include({ role: 'admin', write: true, delete: true });
    });

    // #905: a helpdesk adds no permission flag over a reader, but its role is
    // the stronger one; the scope must report what the server enforces.
    it('reports a helpdesk of the parent named reader of the child as helpdesk there', async () => {
      const res = await request.get('/api/v1/authz/scope').set(as(HELPDESK_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const child = (
        res.body.branches as {
          dn: string;
          role?: string;
          read?: boolean;
          write?: boolean;
          delete?: boolean;
        }[]
      ).find(entry => entry.dn === subA);
      expect(child).to.include({
        role: 'helpdesk',
        read: true,
        write: false,
        delete: false,
      });
    });

    it('lets a helpdesk of the parent reset a password on the child it reads', async () => {
      const before = await read(IN_SUB, 'userPassword');
      const res = await request
        .post(`/api/v1/ldap/users/${IN_SUB}/password`)
        .set(as(HELPDESK_A))
        .send({ password: 'new-secret' });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await read(IN_SUB, 'userPassword')).not.to.deep.equal(before);
    });

    it('keeps a helpdesk of the parent to its whitelist on the child', async () => {
      const res = await request
        .put(`/api/v1/ldap/users/${IN_SUB}`)
        .set(as(HELPDESK_A))
        .send({ replace: { displayName: 'Changed by parent helpdesk' } });
      expect(res.status).to.equal(403);
      expect(await read(IN_SUB, 'displayName')).to.equal(`Test ${IN_SUB}`);
    });

    it('reports a reader of the parent and of the child as reader there', async () => {
      const res = await request.get('/api/v1/authz/scope').set(as(READER_A));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const child = (
        res.body.branches as { dn: string; role?: string; write?: boolean }[]
      ).find(entry => entry.dn === subA);
      expect(child).to.include({ role: 'reader', write: false });
    });

    it('does not lift a reader of the parent to write on the child', async () => {
      const res = await request
        .put(`/api/v1/ldap/users/${IN_SUB}`)
        .set(as(READER_A))
        .send({ replace: { displayName: 'Changed by parent reader' } });
      expect(res.status).to.equal(403);
      expect(await read(IN_SUB, 'displayName')).to.equal(`Test ${IN_SUB}`);
    });
  });

  describe('account services', () => {
    const setup = (uid: string) =>
      request.post(`/api/v1/users/${IN_A}/services/mail/setup`).set(as(uid));

    beforeEach(() => {
      setUp.length = 0;
    });

    it('sets a service up for an administrator', async () => {
      const res = await setup(ADMIN_A);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(setUp).to.deep.equal([dnOf(IN_A)]);
    });

    for (const uid of [HELPDESK_A, READER_A])
      it(`refuses the setup to ${uid}`, async () => {
        const res = await setup(uid);
        expect(res.status, JSON.stringify(res.body)).to.equal(403);
        expect(setUp).to.deep.equal([]);
      });

    it('still answers a helpdesk whose SCIM change is already made', async () => {
      const res = await request
        .patch(`/scim/v2/Users/${IN_A}`)
        .set(as(HELPDESK_A))
        .send({
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'replace', path: 'active', value: true }],
        });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
    });
  });

  describe('naming a role holder', () => {
    for (const attribute of ['twakeHelpdeskLink', 'twakeReaderLink'])
      it(`names in ${attribute} only an account the caller writes`, async () => {
        const name = (uid: string) =>
          request
            .put(`/api/v1/ldap/organizations/${encodeURIComponent(subA)}`)
            .set(as(ADMIN_A))
            .send({ add: { [attribute]: [dnOf(uid)] } });
        const refused = await name(IN_B);
        expect(refused.status, JSON.stringify(refused.body)).to.equal(403);
        const named = await name(IN_A);
        expect(named.status, JSON.stringify(named.body)).to.equal(200);
        await server.ldap.modify(subA, {
          delete: { [attribute]: [dnOf(IN_A)] },
        });
      });
  });

  // Last: it changes orgA, which the other tests read.
  describe('revocation at the next token', () => {
    it('revokes a helpdesk removed from the organization', async () => {
      const before = await request
        .post(`/api/v1/ldap/users/${IN_A}/status`)
        .set(as(HELPDESK_A))
        .send({ state: 'disabled' });
      expect(before.status, JSON.stringify(before.body)).to.equal(200);

      // Removed through the server's write path (as the directory owner would,
      // since a local administrator may not edit their own organization's
      // roles): the write fires `ldapmodifydone`, and the role attribute is
      // watched, so the permission cache is dropped — the next token is read
      // afresh, with no manual cache clear here.
      await server.ldap.modify(orgA, {
        delete: { twakeHelpdeskLink: [dnOf(HELPDESK_A)] },
      });

      const after = await request
        .post(`/api/v1/ldap/users/${IN_A}/status`)
        .set(as(HELPDESK_A))
        .send({ state: 'enabled' });
      expect(after.status).to.not.equal(200);
    });
  });
});
