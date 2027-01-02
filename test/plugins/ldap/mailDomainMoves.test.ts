/**
 * The mail domain rule on what changes an entry's organization: the way into
 * transit, which it does not hold back (#1022), the claim, which it judges,
 * and the move of an organization, refused whole before anything is renamed
 * when an entry attached to it could not follow (#1023).
 *
 * The tree: World > Alma (doma.test) > Elba > Deep, World > Bern (domb.test),
 * World > Cork (doma.test), World > Free, and World > Transit (domt.test).
 */
import { expect } from 'chai';
import { Client } from 'ldapts';
import supertest from 'supertest';
import type { Response } from 'express';

import { DM } from '../../../src/bin';
import type { Role } from '../../../src/abstract/plugin';
import type { SchemaAttribute } from '../../../src/config/schema';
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
  const moveElba = (
    targetOrgDn: string,
    on: ReturnType<typeof supertest> = request
  ): supertest.Test =>
    on
      .post(`/api/v1/ldap/organizations/${encodeURIComponent(elba)}/move`)
      .set('X-Test-User', BOTH)
      .type('json')
      .send({ targetOrgDn });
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

  describe('moving an organization (#1023)', () => {
    const mail = 'e1@doma.test';
    const expectNothingMoved = async (): Promise<void> => {
      expect(await read(elba, 'ou')).to.equal('Elba');
      expect(await read(`ou=Elba,${bern}`, 'ou')).to.equal(undefined);
    };

    it('refuses it whole for an account the new parents do not allow', async () => {
      await add(userDn(ACCOUNT), account(ACCOUNT, elba, mail));
      expectRefused(await moveElba(bern), 'mail', mail, ['domb.test']);
      await expectNothingMoved();
      expect(await linkOf(userDn(ACCOUNT))).to.equal(elba);
    });

    it('refuses it for an account below it, and for an alias', async () => {
      await add(
        userDn(ACCOUNT),
        account(ACCOUNT, deep, 'e1@domb.test', { mailAlternateAddress: mail })
      );
      const res = await moveElba(bern);
      expectRefused(res, 'mailAlternateAddress', mail, ['domb.test']);
      await expectNothingMoved();
    });

    it('refuses it for an address no domain of the directory covers', async () => {
      const flat = server.loadedPlugins['ldapFlatGeneric'] as LdapFlatGeneric;
      const rule = flat.instances[0].schema?.attributes.mail as SchemaAttribute;
      const rules = server.loadedPlugins['ldapEnterpriseRules'] as unknown as {
        directoryDomains(): Promise<string[]>;
      };
      const scope = rule.mailDomainScope;
      const original = rules.directoryDomains.bind(rules);
      let reads = 0;
      rules.directoryDomains = () => {
        reads++;
        return original();
      };
      rule.mailDomainScope = 'directory';
      try {
        // Another organization's domain, which this scope allows
        await add(userDn(`${ACCOUNT}0`), account(`${ACCOUNT}0`, elba, mail));
        await add(userDn(ACCOUNT), account(ACCOUNT, elba, 'e1@nowhere.test'));
        const res = await moveElba(bern);
        expect(res.status, JSON.stringify(res.body)).to.equal(409);
        expect(res.body).to.include({
          code: 'mailDomain',
          value: 'e1@nowhere.test',
        });
        expect(reads).to.equal(1);
        await expectNothingMoved();

        await raw.ldap.delete(userDn(ACCOUNT));
        const moved = await moveElba(bern);
        expect(moved.status, JSON.stringify(moved.body)).to.equal(200);
      } finally {
        rule.mailDomainScope = scope;
        rules.directoryDomains = original;
      }
    });

    it('refuses it for an address held with an option only', async () => {
      const { mail: address, ...entry } = account(ACCOUNT, elba, mail);
      // Written past the server, which accepts no such option
      const client = new Client({ url: process.env.DM_LDAP_URL as string });
      await client.bind(
        process.env.DM_LDAP_DN as string,
        process.env.DM_LDAP_PWD as string
      );
      await client.add(userDn(ACCOUNT), {
        ...(entry as Record<string, string | string[]>),
        'mail;lang-fr': address as string,
      });
      await client.unbind();
      written.push(userDn(ACCOUNT));
      const res = await moveElba(bern);
      expectRefused(res, 'mail', mail, ['domb.test']);
      await expectNothingMoved();
    });

    it('names the entry refusing it in the server log', async () => {
      await add(userDn(ACCOUNT), account(ACCOUNT, elba, mail));
      const { logger } = server;
      const warn = logger.warn;
      const lines: string[] = [];
      logger.warn = ((line: unknown) => {
        lines.push(String(line));
        return logger;
      }) as typeof logger.warn;
      try {
        expect((await moveElba(bern)).status).to.equal(409);
      } finally {
        logger.warn = warn;
      }
      expect(lines.join('\n')).to.include(userDn(ACCOUNT));
    });

    it('refuses it for a group', async () => {
      await add(groupDn(), group(elba, 'g1@doma.test'));
      const res = await moveElba(bern);
      expectRefused(res, 'mail', 'g1@doma.test', ['domb.test']);
      await expectNothingMoved();
    });

    it('refuses it when the links are rewritten as pointers', async () => {
      // The accounts lie out of the branch departmentSync searches
      const key = 'DM_LDAP_TOP_ORGANIZATION';
      const top = process.env[key];
      process.env[key] = world;
      try {
        const nested = supertest((await serve()).app);
        await add(userDn(ACCOUNT), account(ACCOUNT, elba, mail));
        const res = await moveElba(bern, nested);
        expectRefused(res, 'mail', mail, ['domb.test']);
        await expectNothingMoved();
      } finally {
        process.env[key] = top;
      }
    });

    it('moves it when the new parents allow the address', async () => {
      await add(userDn(ACCOUNT), account(ACCOUNT, deep, mail));
      const res = await moveElba(cork);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await linkOf(userDn(ACCOUNT))).to.equal(`ou=Deep,ou=Elba,${cork}`);
    });

    it('moves it when no domain is left to restrict the address', async () => {
      await add(userDn(ACCOUNT), account(ACCOUNT, elba, mail));
      const res = await moveElba(free);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await linkOf(userDn(ACCOUNT))).to.equal(`ou=Elba,${free}`);
    });

    it('keeps the domains linked within what moves', async () => {
      await raw.ldap.modify(elba, {
        add: { twakeDomainLink: domainDn('doma') },
      });
      await add(userDn(ACCOUNT), account(ACCOUNT, deep, mail));
      const res = await moveElba(bern);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await linkOf(userDn(ACCOUNT))).to.equal(`ou=Deep,ou=Elba,${bern}`);
    });

    it('is not held back by a trashed account, whose link follows', async () => {
      const trashed = `uid=${ACCOUNT},${trash}`;
      await add(trashed, account(ACCOUNT, elba, mail));
      const res = await moveElba(bern);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await linkOf(trashed)).to.equal(`ou=Elba,${bern}`);
    });

    it('is not held back by a link to an organization already gone', async () => {
      const ghost = `ou=Ghost,${elba}`;
      await add(userDn(ACCOUNT), account(ACCOUNT, ghost, mail));
      const res = await moveElba(bern);
      // Nothing rewrites that link, before the check as after it
      expect(res.status, JSON.stringify(res.body)).to.equal(207);
      expect(await linkOf(userDn(ACCOUNT))).to.equal(ghost);
    });

    it('finishes a move already made without checking it again', async () => {
      await add(userDn(ACCOUNT), account(ACCOUNT, elba, mail));
      await raw.ldap.rename(elba, `ou=Elba,${bern}`);
      const res = await moveElba(bern);
      expect(res.status, JSON.stringify(res.body)).to.equal(207);
    });

    it('moves it as before without enterpriseRules', async () => {
      await add(userDn(ACCOUNT), account(ACCOUNT, elba, mail));
      // Its hooks stay subscribed: only the check before the rename is gone
      const rules = server.loadedPlugins['ldapEnterpriseRules'];
      delete server.loadedPlugins['ldapEnterpriseRules'];
      try {
        const res = await moveElba(bern);
        expect(res.status, JSON.stringify(res.body)).to.equal(207);
        expect(await read(`ou=Elba,${bern}`, 'ou')).to.equal('Elba');
      } finally {
        server.loadedPlugins['ldapEnterpriseRules'] = rules;
      }
    });

    it('reads each organization and each domain once, not per account', async () => {
      for (let i = 0; i < 6; i++)
        await add(
          userDn(`${ACCOUNT}${i}`),
          account(`${ACCOUNT}${i}`, i % 2 ? elba : deep, `n${i}@domb.test`)
        );
      const rules = server.loadedPlugins['ldapEnterpriseRules'] as unknown as {
        readEntry(dn: string): Promise<unknown>;
        checkOrganizationMove(oldDn: string, newDn: string): Promise<void>;
      };
      const original = rules.readEntry.bind(rules);
      const reads: string[] = [];
      rules.readEntry = dn => {
        reads.push(dn);
        return original(dn);
      };
      try {
        await rules.checkOrganizationMove(elba, `ou=Elba,${bern}`);
      } finally {
        rules.readEntry = original;
      }
      expect(reads).to.include(bern).and.to.not.include(alma);
      expect(reads).to.have.lengthOf(new Set(reads).size);
    });
  });
});
