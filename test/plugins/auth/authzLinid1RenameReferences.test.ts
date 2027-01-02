/**
 * Whose rights the references to a renamed entry are rewritten with: the
 * server's once the rename is done, whatever its caller may write, and the
 * caller's own on a retry, where nothing tells which entry was renamed.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { expect } from 'chai';
import supertest from 'supertest';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import DmPlugin, { type Role } from '../../../src/abstract/plugin';
import type { Schema } from '../../../src/config/schema';
import type { Hooks } from '../../../src/hooks';
import type { ChangeContext } from '../../../src/lib/changeContext';
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import { normalizeDn } from '../../../src/lib/utils';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapOnChange from '../../../src/plugins/ldap/onChange';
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

/** Keeps what the audit is told of each change */
class ChangeSpy extends DmPlugin {
  name = 'changeSpy';
  roles: Role[] = ['consistency'] as const;
  seen: { dn: string; context: ChangeContext }[] = [];
  hooks: Hooks = {
    onLdapEntryChange: (dn, _before, _after, context) => {
      this.seen.push({ dn: normalizeDn(dn), context });
    },
  };
}

/**
 * Where the groups below name accounts and groups too: `refint`, when the
 * directory runs it, follows `member` and `owner` by itself
 */
const POINTER = 'seeAlso';

describe('AuthzLinid1: the references to a renamed entry', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let spy: ChangeSpy;
  let top: string;
  let userBranch: string;
  let groupBranch: string;
  let org: string;
  let other: string;
  let schemaFile: string;
  let topClassAdded = false;
  const previous: Record<string, string | undefined> = {};

  const GLOBAL = 'rr.global';
  const LOCAL = 'rr.local';
  const LOCAL2 = 'rr.local.renamed';
  const COLLEAGUE = 'rr.colleague';
  const COLLEAGUE2 = 'rr.colleague.renamed';
  const ACCOUNT = 'rr.account';
  const ACCOUNT2 = 'rr.account.renamed';
  /** An account deleted since, still named */
  const GONE = 'rr.gone';
  const GROUP = 'rr.group';
  const GROUP2 = 'rr.group.renamed';
  /** A group of the other organization */
  const HOLDER = 'rr.holder';

  const dnOf = (uid: string): string => `uid=${uid},${userBranch}`;
  const groupDn = (cn: string): string => `cn=${cn},${groupBranch}`;

  const values = async (dn: string, attribute: string): Promise<string[]> => {
    const res = (await server.ldap.system.search(
      { paged: false, scope: 'base', attributes: [attribute] },
      dn
    )) as SearchResult;
    const value = res.searchEntries[0]?.[attribute];
    if (value === undefined) return [];
    return (Array.isArray(value) ? value : [value]).map(v => String(v));
  };

  const account = (uid: string): AttributesList => ({
    objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
    uid,
    cn: uid,
    sn: 'Rename',
    givenName: 'Test',
    displayName: `Test ${uid}`,
    mail: `${uid}@example.com`,
    twakeDepartmentLink: org,
    twakeDepartmentPath: 'RrOrg',
  });

  const clean = async (): Promise<void> => {
    for (const dn of [
      ...[HOLDER, GROUP, GROUP2].map(groupDn),
      ...[GLOBAL, LOCAL, LOCAL2, COLLEAGUE, COLLEAGUE2, ACCOUNT, ACCOUNT2].map(
        dnOf
      ),
      org,
      other,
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
    org = `ou=RrOrg,${top}`;
    other = `ou=RrOther,${top}`;

    const schema = JSON.parse(
      fs.readFileSync('./static/schemas/twake/groups.json', 'utf8')
    ) as Schema;
    schema.attributes[POINTER] = {
      type: 'array',
      items: { type: 'pointer', branch: [userBranch, groupBranch] },
    };
    schemaFile = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'ldap-rest-rename-')),
      'groups.json'
    );
    fs.writeFileSync(schemaFile, JSON.stringify(schema));

    for (const [name, value] of Object.entries({
      DM_LDAP_FLAT_SCHEMA: './static/schemas/twake/users.json',
      DM_ORGANIZATION_SCHEMA: './static/schemas/twake/organizations.json',
      DM_GROUP_SCHEMA: schemaFile,
    })) {
      previous[name] = process.env[name];
      process.env[name] = value;
    }

    server = new DM();
    await server.ready;
    spy = new ChangeSpy(server);
    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    await server.registerPlugin('authzLinid1', new AuthzLinid1(server));
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin('ldapGroups', new LdapGroups(server));
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    await server.registerPlugin(
      'ldapEnterpriseRules',
      new LdapEnterpriseRules(server)
    );
    await server.registerPlugin('ldapOnChange', new LdapOnChange(server));
    await server.registerPlugin('changeSpy', spy);
    server.setupErrorMiddleware();
    request = supertest(server.app);

    topClassAdded = !(await values(top, 'objectClass')).some(
      name => name.toLowerCase() === 'twakedepartment'
    );
    await server.ldap.modify(top, {
      add: {
        ...(topClassAdded ? { objectClass: 'twakeDepartment' } : {}),
        twakeLocalAdminLink: dnOf(GLOBAL),
      },
    });
  });

  beforeEach(async function () {
    this.timeout(20000);
    await clean();
    await server.ldap.add(org, {
      objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
      ou: 'RrOrg',
      twakeDepartmentPath: 'RrOrg',
      twakeLocalAdminLink: [dnOf(LOCAL), dnOf(COLLEAGUE)],
    });
    await server.ldap.add(other, {
      objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
      ou: 'RrOther',
      twakeDepartmentPath: 'RrOther',
      twakeManagerLink: [dnOf(ACCOUNT)],
    });
    for (const uid of [GLOBAL, LOCAL, COLLEAGUE, ACCOUNT])
      await server.ldap.add(dnOf(uid), account(uid));
    // The cleaning took it out with the account
    if (!(await values(top, 'twakeLocalAdminLink')).includes(dnOf(GLOBAL)))
      await server.ldap.modify(top, {
        add: { twakeLocalAdminLink: dnOf(GLOBAL) },
      });
    const group = (cn: string, link: string, named: string[]) => ({
      objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
      cn,
      member: named,
      [POINTER]: named,
      twakeDepartmentLink: link,
      twakeDepartmentPath: 'RrOrg',
    });
    await server.ldap.add(groupDn(GROUP), group(GROUP, org, [dnOf(ACCOUNT)]));
    await server.ldap.add(
      groupDn(HOLDER),
      group(HOLDER, other, [dnOf(ACCOUNT), groupDn(GROUP)])
    );
    await server.hookBus.settled();
    spy.seen = [];
  });

  after(async () => {
    if (server) {
      await clean();
      await server.ldap
        .modify(top, { delete: { twakeLocalAdminLink: dnOf(GLOBAL) } })
        .catch(() => undefined);
      if (topClassAdded)
        await server.ldap
          .modify(top, { delete: { objectClass: 'twakeDepartment' } })
          .catch(() => undefined);
    }
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    if (schemaFile)
      fs.rmSync(path.dirname(schemaFile), { recursive: true, force: true });
  });

  const rename = (
    caller: string,
    resource: string,
    id: string,
    newId: string
  ): supertest.Test =>
    request
      .post(`/api/v1/ldap/${resource}/${id}/rename`)
      .set('X-Test-User', caller)
      .send({ newId });

  const describeAs = (caller: string): supertest.Test =>
    request
      .put(`/api/v1/ldap/users/${ACCOUNT}`)
      .set('X-Test-User', caller)
      .send({ replace: { displayName: 'Changed' } });

  it('an administrator renaming themselves keeps their role (#1012)', async () => {
    // What they may write is cached under their former DN from here
    expect((await describeAs(LOCAL)).status).to.equal(200);
    const res = await rename(LOCAL, 'users', LOCAL, LOCAL2);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(await values(org, 'twakeLocalAdminLink')).to.have.members([
      dnOf(LOCAL2),
      dnOf(COLLEAGUE),
    ]);
    const next = await describeAs(LOCAL2);
    expect(next.status, JSON.stringify(next.body)).to.equal(200);
    expect((await describeAs(LOCAL)).status).to.equal(403);
  });

  it('an administrator renamed by a colleague keeps their role (#1012)', async () => {
    const res = await rename(LOCAL, 'users', COLLEAGUE, COLLEAGUE2);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(await values(org, 'twakeLocalAdminLink')).to.have.members([
      dnOf(LOCAL),
      dnOf(COLLEAGUE2),
    ]);
    expect((await describeAs(COLLEAGUE2)).status).to.equal(200);
  });

  it('follows an account into the other organizations (#1013)', async () => {
    const res = await rename(LOCAL, 'users', ACCOUNT, ACCOUNT2);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(await values(other, 'twakeManagerLink')).to.deep.equal([
      dnOf(ACCOUNT2),
    ]);
    for (const attribute of ['member', POINTER])
      expect(
        await values(groupDn(HOLDER), attribute),
        attribute
      ).to.have.members([dnOf(ACCOUNT2), groupDn(GROUP)]);
  });

  it('follows a group into the other organizations (#1013)', async () => {
    const res = await rename(LOCAL, 'groups', GROUP, GROUP2);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    for (const attribute of ['member', POINTER])
      expect(
        await values(groupDn(HOLDER), attribute),
        attribute
      ).to.have.members([dnOf(ACCOUNT), groupDn(GROUP2)]);
  });

  it('names the caller as the author of the rewrites', async () => {
    await rename(LOCAL, 'users', ACCOUNT, ACCOUNT2);
    await server.hookBus.settled();
    const of = (dn: string): ChangeContext[] =>
      spy.seen.filter(s => s.dn === normalizeDn(dn)).map(s => s.context);
    const [renamed] = of(dnOf(ACCOUNT2));
    expect(renamed.requestId).to.be.a('string');
    for (const holder of [other, groupDn(HOLDER)]) {
      const contexts = of(holder);
      expect(contexts, holder).to.not.be.empty;
      for (const context of contexts)
        expect(context).to.deep.equal({
          actor: LOCAL,
          requestId: renamed.requestId,
          source: 'rest',
        });
    }
  });

  describe('a retry naming an account that is gone', () => {
    beforeEach(async () => {
      await server.ldap.modify(groupDn(HOLDER), {
        add: { member: dnOf(GONE), [POINTER]: dnOf(GONE) },
      });
    });

    it('gives its groups and role to nobody its caller may not', async () => {
      await server.ldap.modify(org, {
        add: { twakeLocalAdminLink: dnOf(GONE) },
      });
      const res = await rename(LOCAL, 'users', GONE, ACCOUNT);
      expect(res.status, JSON.stringify(res.body)).to.equal(207);
      expect(res.body.referencesUpdated).to.equal(0);
      expect(res.body.referencesFailed).to.have.deep.members([
        { attribute: 'twakeLocalAdminLink', count: 1 },
        { attribute: 'member', count: 1 },
        { attribute: POINTER, count: 1 },
      ]);
      const admins = await values(org, 'twakeLocalAdminLink');
      expect(admins).to.include(dnOf(GONE));
      expect(admins).to.not.include(dnOf(ACCOUNT));
      for (const attribute of ['member', POINTER])
        expect(await values(groupDn(HOLDER), attribute), attribute).to.include(
          dnOf(GONE)
        );
    });

    it('is refused when another organization gives it a role', async () => {
      await server.ldap.modify(other, {
        add: { twakeLocalAdminLink: dnOf(GONE) },
      });
      const res = await rename(LOCAL, 'users', GONE, ACCOUNT);
      expect(res.status).to.equal(403);
      expect(await values(other, 'twakeLocalAdminLink')).to.deep.equal([
        dnOf(GONE),
      ]);
    });

    it('is finished by an administrator of the whole directory', async () => {
      const res = await rename(GLOBAL, 'users', GONE, COLLEAGUE);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      for (const attribute of ['member', POINTER])
        expect(await values(groupDn(HOLDER), attribute), attribute).to.include(
          dnOf(COLLEAGUE)
        );
    });
  });
});
