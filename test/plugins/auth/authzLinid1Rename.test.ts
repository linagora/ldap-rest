/**
 * Under authzLinid1, renaming an account or a group where it stands is judged
 * as a modify of it is: on its organization link. Judged on its parent, the
 * flat `ou=users` or `ou=groups` that no organization grants, it was refused
 * to every caller, the global administrator included.
 */
import { expect } from 'chai';
import supertest from 'supertest';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type { Role } from '../../../src/abstract/plugin';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import {
  skipIfMissingEnvVars,
  LDAP_ENV_VARS_WITH_ORG,
} from '../../helpers/env';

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

describe('AuthzLinid1: renaming an account or a group', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let top: string;
  let userBranch: string;
  let groupBranch: string;
  let org: string;
  let other: string;
  let addedClass = false;
  let previousReader: string | undefined;
  let previousSchema: string | undefined;

  const GLOBAL = 'rn.global';
  const LOCAL = 'rn.local';
  const READER = 'rn.reader';
  const OTHER = 'rn.other';
  const ACCOUNT = 'rn.account';
  const ACCOUNT2 = 'rn.account.renamed';
  const GROUP = 'rn.group';
  const GROUP2 = 'rn.group.renamed';
  const callers = [GLOBAL, LOCAL, READER, OTHER];

  const as = (uid: string): Record<string, string> => ({
    'X-Test-User': uid,
    Accept: 'application/json',
  });
  const dnOf = (uid: string): string => `uid=${uid},${userBranch}`;
  const groupDn = (cn: string): string => `cn=${cn},${groupBranch}`;

  const account = (uid: string, link: string): AttributesList => ({
    objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
    uid,
    cn: uid,
    sn: 'Rename',
    givenName: 'Test',
    displayName: `Test ${uid}`,
    mail: `${uid}@example.com`,
    twakeDepartmentLink: link,
    twakeDepartmentPath: 'RnOrg',
  });

  const exists = async (dn: string): Promise<boolean> => {
    try {
      const res = (await server.ldap.search(
        { paged: false, scope: 'base', attributes: ['1.1'] },
        dn
      )) as SearchResult;
      return res.searchEntries.length === 1;
    } catch {
      return false;
    }
  };

  const cleanEntries = async (): Promise<void> => {
    for (const dn of [
      dnOf(ACCOUNT),
      dnOf(ACCOUNT2),
      groupDn(GROUP),
      groupDn(GROUP2),
    ])
      await server.ldap.delete(dn).catch(() => undefined);
  };

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS_WITH_ORG]);
  });

  before(async function () {
    this.timeout(30000);
    const base = process.env.DM_LDAP_BASE as string;
    top = process.env.DM_LDAP_TOP_ORGANIZATION as string;
    userBranch = `ou=users,${base}`;
    groupBranch = process.env.DM_LDAP_GROUP_BASE as string;
    org = `ou=RnOrg,${top}`;
    other = `ou=RnOther,${top}`;

    previousSchema = process.env.DM_LDAP_FLAT_SCHEMA;
    process.env.DM_LDAP_FLAT_SCHEMA = './static/schemas/twake/users.json';
    previousReader = process.env.DM_AUTHZ_READER_ATTRIBUTE;
    process.env.DM_AUTHZ_READER_ATTRIBUTE = 'twakeReaderLink';

    server = new DM();
    await server.ready;

    for (const uid of callers) {
      await server.ldap.delete(dnOf(uid)).catch(() => undefined);
      await server.ldap.add(dnOf(uid), account(uid, other));
    }
    for (const dn of [org, other])
      await server.ldap.delete(dn).catch(() => undefined);
    await server.ldap.add(org, {
      objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
      ou: 'RnOrg',
      twakeDepartmentPath: 'RnOrg',
      twakeLocalAdminLink: [dnOf(LOCAL)],
      twakeReaderLink: [dnOf(READER)],
    });
    await server.ldap.add(other, {
      objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
      ou: 'RnOther',
      twakeDepartmentPath: 'RnOther',
      twakeLocalAdminLink: [dnOf(OTHER)],
    });
    // The global administrator administers the top organization
    try {
      await server.ldap.modify(top, {
        add: {
          objectClass: 'twakeDepartment',
          twakeLocalAdminLink: dnOf(GLOBAL),
        },
      });
      addedClass = true;
    } catch {
      await server.ldap.modify(top, {
        add: { twakeLocalAdminLink: dnOf(GLOBAL) },
      });
    }

    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    await server.registerPlugin('authzLinid1', new AuthzLinid1(server));
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin('ldapGroups', new LdapGroups(server));
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  beforeEach(async () => {
    await cleanEntries();
    await server.ldap.add(dnOf(ACCOUNT), account(ACCOUNT, org));
    await server.ldap.add(groupDn(GROUP), {
      objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
      cn: GROUP,
      member: [dnOf(ACCOUNT)],
      twakeDepartmentLink: org,
      twakeDepartmentPath: 'RnOrg',
    });
  });

  after(async () => {
    if (!server) return;
    await cleanEntries();
    await server.ldap
      .modify(top, {
        delete: addedClass
          ? {
              twakeLocalAdminLink: dnOf(GLOBAL),
              objectClass: 'twakeDepartment',
            }
          : { twakeLocalAdminLink: dnOf(GLOBAL) },
      })
      .catch(() => undefined);
    for (const uid of callers)
      await server.ldap.delete(dnOf(uid)).catch(() => undefined);
    for (const dn of [org, other])
      await server.ldap.delete(dn).catch(() => undefined);
    if (previousSchema === undefined) delete process.env.DM_LDAP_FLAT_SCHEMA;
    else process.env.DM_LDAP_FLAT_SCHEMA = previousSchema;
    if (previousReader === undefined)
      delete process.env.DM_AUTHZ_READER_ATTRIBUTE;
    else process.env.DM_AUTHZ_READER_ATTRIBUTE = previousReader;
  });

  const renameAccount = (uid: string): supertest.Test =>
    request
      .post(`/api/v1/ldap/users/${ACCOUNT}/rename`)
      .set(as(uid))
      .send({ newId: ACCOUNT2 });

  const renameGroup = (uid: string): supertest.Test =>
    request
      .post(`/api/v1/ldap/groups/${GROUP}/rename`)
      .set(as(uid))
      .send({ newId: GROUP2 });

  for (const [who, caller] of [
    ['the global administrator', GLOBAL],
    ['the administrator of its organization', LOCAL],
  ] as [string, string][]) {
    it(`lets ${who} rename an account`, async () => {
      const res = await renameAccount(caller);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await exists(dnOf(ACCOUNT2))).to.equal(true);
    });

    it(`lets ${who} rename a group`, async () => {
      const res = await renameGroup(caller);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await exists(groupDn(GROUP2))).to.equal(true);
    });
  }

  for (const [who, caller] of [
    ['a reader of its organization', READER],
    ['the administrator of another organization', OTHER],
  ] as [string, string][]) {
    it(`refuses ${who} the rename of an account`, async () => {
      const res = await renameAccount(caller);
      expect(res.status).to.equal(403);
      expect(res.body.code).to.equal('forbidden');
      expect(await exists(dnOf(ACCOUNT))).to.equal(true);
    });

    it(`refuses ${who} the rename of a group`, async () => {
      const res = await renameGroup(caller);
      expect(res.status).to.equal(403);
      expect(res.body.code).to.equal('forbidden');
      expect(await exists(groupDn(GROUP))).to.equal(true);
    });
  }
});
