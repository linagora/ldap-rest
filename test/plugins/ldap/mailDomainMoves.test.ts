/**
 * The mail domain rule on what changes an entry's organization: the way into
 * transit, which it does not hold back, and the claim, which it judges (#1022).
 *
 * The tree: World > Alma (doma.test) > Elba > Deep, World > Bern (domb.test),
 * World > Cork (doma.test), World > Free, and World > Transit (domt.test).
 */
import { expect } from 'chai';
import supertest from 'supertest';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import type { Role } from '../../../src/abstract/plugin';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import LdapDepartmentSync from '../../../src/plugins/ldap/departmentSync';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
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

const LINK = 'twakeDepartmentLink';
const tag = `mdm${Date.now()}`;
const ALMA = `${tag}.alma`;
const BERN = `${tag}.bern`;
const BOTH = `${tag}.both`;
const ACCOUNT = `${tag}.account`;
const GROUP = `${tag}.group`;

describe('Mail domains when an entry changes organization', function () {
  // Writes the fixtures, with no rule to refuse them
  let raw: DM;
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let base: string;
  let world: string;
  let alma: string;
  let elba: string;
  let deep: string;
  let bern: string;
  let cork: string;
  let free: string;
  let transit: string;
  let domains: string;
  let trash: string;
  let written: string[] = [];
  const saved: Record<string, string | undefined> = {};

  const userDn = (uid: string): string => `uid=${uid},ou=users,${base}`;
  const groupDn = (): string => `cn=${GROUP},ou=groups,${base}`;
  const domainDn = (name: string): string => `dc=${tag}${name},${domains}`;

  const add = async (dn: string, entry: AttributesList): Promise<void> => {
    await raw.ldap.add(dn, entry);
    written.push(dn);
  };
  const account = (
    uid: string,
    org: string,
    mail: string,
    extra: AttributesList = {}
  ): AttributesList => ({
    objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
    uid,
    cn: uid,
    sn: 'Domains',
    givenName: 'Test',
    displayName: 'Test Domains',
    mail,
    [LINK]: org,
    twakeDepartmentPath: 'Domains',
    ...extra,
  });
  const group = (org: string, mail: string): AttributesList => ({
    objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
    cn: GROUP,
    member: userDn(BOTH),
    mail,
    [LINK]: org,
    twakeDepartmentPath: 'Domains',
  });

  const read = async (dn: string, name: string): Promise<unknown> => {
    const res = (await raw.ldap
      .search({ paged: false, scope: 'base', attributes: [name] }, dn)
      .catch(() => ({ searchEntries: [] }))) as SearchResult;
    const value = res.searchEntries[0]?.[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const linkOf = (dn: string): Promise<unknown> => read(dn, LINK);

  const moveAccount = (caller: string, targetOrgDn: string): supertest.Test =>
    request
      .post(`/api/v1/ldap/users/${ACCOUNT}/move`)
      .set('X-Test-User', caller)
      .type('json')
      .send({ targetOrgDn });
  const replaceOn = (
    caller: string,
    replace: Record<string, unknown>
  ): supertest.Test =>
    request
      .put(`/api/v1/ldap/users/${ACCOUNT}`)
      .set('X-Test-User', caller)
      .type('json')
      .send({ replace });
  const expectRefused = (
    res: supertest.Response,
    attribute: string,
    value: string,
    allowed: string[]
  ): void => {
    expect(res.status, JSON.stringify(res.body)).to.equal(409);
    expect(res.body).to.deep.include({
      code: 'mailDomain',
      attribute,
      value,
      domains: allowed,
    });
  };

  const serve = async (): Promise<DM> => {
    const dm = new DM();
    await dm.ready;
    await dm.registerPlugin('testAuth', new TestAuthPlugin(dm));
    await dm.registerPlugin('authzLinid1', new AuthzLinid1(dm));
    await dm.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(dm));
    await dm.registerPlugin('ldapGroups', new LdapGroups(dm));
    await dm.registerPlugin('ldapOrganizations', new LdapOrganizations(dm));
    await dm.registerPlugin('ldapEnterpriseRules', new LdapEnterpriseRules(dm));
    await dm.registerPlugin('ldapDepartmentSync', new LdapDepartmentSync(dm));
    dm.setupErrorMiddleware();
    return dm;
  };

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS_WITH_ORG]);
  });

  before(async function () {
    this.timeout(30000);
    base = process.env.DM_LDAP_BASE as string;
    world = `ou=${tag}World,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
    alma = `ou=Alma,${world}`;
    elba = `ou=Elba,${alma}`;
    deep = `ou=Deep,${elba}`;
    bern = `ou=Bern,${world}`;
    cork = `ou=Cork,${world}`;
    free = `ou=Free,${world}`;
    transit = `ou=Transit,${world}`;
    domains = `ou=${tag}domains,${base}`;
    trash = `ou=${tag}trash,${base}`;
    for (const [key, value] of Object.entries({
      DM_AUTHZ_TRANSIT_BRANCH: transit,
      DM_LDAP_FLAT_SCHEMA: './static/schemas/twake/users.json',
      DM_GROUP_SCHEMA: './static/schemas/twake/groups.json',
      DM_ORGANIZATION_SCHEMA: './static/schemas/twake/organizations.json',
      DM_TRASH_BASE: trash,
    })) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    raw = new DM();
    await raw.ready;
    server = await serve();
    request = supertest(server.app);
  });

  beforeEach(async function () {
    this.timeout(20000);
    for (const dn of [domains, trash])
      await add(dn, {
        objectClass: ['top', 'organizationalUnit'],
        ou: dn.slice(3, dn.indexOf(',')),
      });
    for (const name of ['doma', 'domb', 'domt'])
      await add(domainDn(name), {
        objectClass: ['top', 'domain', 'domainRelatedObject'],
        dc: `${tag}${name}`,
        associatedDomain: `${name}.test`,
      });
    for (const [dn, domain, admins] of [
      [world, '', []],
      [alma, 'doma', [ALMA, BOTH]],
      [elba, '', []],
      [deep, '', []],
      [bern, 'domb', [BERN, BOTH]],
      [cork, 'doma', [BOTH]],
      [free, '', [BOTH]],
      [transit, 'domt', []],
    ] as [string, string, string[]][])
      await add(dn, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou: dn.slice(3, dn.indexOf(',')),
        twakeDepartmentPath: dn.slice(3, dn.indexOf(',')),
        ...(domain && { twakeDomainLink: domainDn(domain) }),
        ...(admins.length && { twakeLocalAdminLink: admins.map(userDn) }),
      });
    for (const uid of [ALMA, BERN, BOTH])
      await add(userDn(uid), account(uid, alma, `${uid}@doma.test`));
  });

  afterEach(async function () {
    this.timeout(20000);
    await server.hookBus.settled();
    // Where a move may have put them
    for (const parent of [bern, cork, free])
      for (const dn of [`ou=Deep,ou=Elba,${parent}`, `ou=Elba,${parent}`])
        await raw.ldap.delete(dn).catch(() => undefined);
    for (const dn of written.reverse())
      await raw.ldap.delete(dn).catch(() => undefined);
    written = [];
  });

  after(() => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  describe('through transit (#1022)', () => {
    const mail = 'a1@doma.test';

    beforeEach(() => add(userDn(ACCOUNT), account(ACCOUNT, alma, mail)));

    it('puts an account in transit whatever its address', async () => {
      const res = await moveAccount(ALMA, transit);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await linkOf(userDn(ACCOUNT))).to.equal(transit);
    });

    it('puts a group in transit, the branch spelled otherwise', async () => {
      await add(groupDn(), group(alma, 'g1@doma.test'));
      const res = await request
        .post(`/api/v1/ldap/groups/${GROUP}/move`)
        .set('X-Test-User', ALMA)
        .type('json')
        .send({ targetOrgDn: transit.replace('ou=Transit,', 'OU=transit, ') });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
    });

    it('still checks an address sent with the transit link', async () => {
      const res = await replaceOn(ALMA, {
        [LINK]: transit,
        mail: 'a2@doma.test',
      });
      expectRefused(res, 'mail', 'a2@doma.test', ['domt.test']);
    });

    it('checks the stored address on the claim', async () => {
      expect((await moveAccount(ALMA, transit)).status).to.equal(200);
      const refused = await moveAccount(BERN, bern);
      expectRefused(refused, 'mail', mail, ['domb.test']);
      expect(await linkOf(userDn(ACCOUNT))).to.equal(transit);
    });

    it('claims with a new address sent in the same write', async () => {
      expect((await moveAccount(ALMA, transit)).status).to.equal(200);
      const claimed = await replaceOn(BERN, {
        [LINK]: bern,
        mail: 'a1@domb.test',
      });
      expect(claimed.status, JSON.stringify(claimed.body)).to.equal(200);
      expect(await linkOf(userDn(ACCOUNT))).to.equal(bern);
      expect(await read(userDn(ACCOUNT), 'mail')).to.equal('a1@domb.test');
    });

    describe('with changes other than a replace', () => {
      const claim = (changes: Record<string, unknown>): supertest.Test =>
        request
          .put(`/api/v1/ldap/users/${ACCOUNT}`)
          .set('X-Test-User', BERN)
          .type('json')
          .send({ replace: { [LINK]: bern }, ...changes });
      const ALIAS = 'mailAlternateAddress';
      const values = async (name: string): Promise<string[]> => {
        const res = (await raw.ldap.search(
          { paged: false, scope: 'base', attributes: [name] },
          userDn(ACCOUNT)
        )) as SearchResult;
        const value = res.searchEntries[0][name] ?? [];
        return (Array.isArray(value) ? value : [value]).map(String).sort();
      };
      const inTransit = (attributes: AttributesList): Promise<void> =>
        raw.ldap
          .modify(userDn(ACCOUNT), {
            replace: { [LINK]: transit, ...attributes },
          })
          .then(() => undefined);

      it('checks the address an added one does not replace', async () => {
        await inTransit({});
        for (const name of ['mail', 'MAIL'])
          expectRefused(
            await claim({ add: { [name]: 'a1@domb.test' } }),
            'mail',
            mail,
            ['domb.test']
          );
        expect(await linkOf(userDn(ACCOUNT))).to.equal(transit);
      });

      it('checks the alias an added one does not replace', async () => {
        await inTransit({ mail: 'a1@domb.test', [ALIAS]: 'a3@doma.test' });
        expectRefused(
          await claim({ add: { [ALIAS]: 'a3@domb.test' } }),
          ALIAS,
          'a3@doma.test',
          ['domb.test']
        );
      });

      it('checks the alias a delete leaves', async () => {
        await inTransit({
          mail: 'a1@domb.test',
          [ALIAS]: ['a3@doma.test', 'a4@doma.test'],
        });
        expectRefused(
          await claim({ delete: { [ALIAS]: 'a3@doma.test' } }),
          ALIAS,
          'a4@doma.test',
          ['domb.test']
        );
      });

      it('claims when the write deletes the alias not allowed', async () => {
        await inTransit({
          mail: 'a1@domb.test',
          [ALIAS]: ['a3@doma.test', 'a3@domb.test'],
        });
        const res = await claim({
          add: { [ALIAS]: 'a4@domb.test' },
          delete: { [ALIAS.toLowerCase()]: 'A3@doma.test' },
        });
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(await linkOf(userDn(ACCOUNT))).to.equal(bern);
        expect(await values(ALIAS)).to.deep.equal([
          'a3@domb.test',
          'a4@domb.test',
        ]);
      });

      it('claims when the write deletes every alias', async () => {
        await inTransit({ mail: 'a1@domb.test', [ALIAS]: 'a3@doma.test' });
        const res = await claim({ delete: [ALIAS] });
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(await values(ALIAS)).to.deep.equal([]);
      });
    });

    it('holds an organization below transit to the rule', async () => {
      const below = `ou=Below,${transit}`;
      await add(below, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou: 'Below',
        twakeDepartmentPath: 'Below',
        twakeLocalAdminLink: userDn(ALMA),
      });
      const res = await moveAccount(ALMA, below);
      expectRefused(res, 'mail', mail, ['domt.test']);
    });
  });
});
