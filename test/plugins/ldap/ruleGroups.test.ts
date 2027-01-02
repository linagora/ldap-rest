/**
 * Rule groups: the server keeps the members of a group holding a rule up to
 * date through the writes of the accounts and a full recompute, refuses hand
 * edits of them, previews a rule as the caller sees the directory, and lets
 * a local administrator save only a rule confined to what they write.
 *
 * Every account, organization and group lives under names of its own, so the
 * recompute — which runs as the server — never touches another suite's.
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
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import LdapGroups from '../../../src/plugins/ldap/groups';
import OnLdapChange from '../../../src/plugins/ldap/onChange';
import LdapRuleGroups from '../../../src/plugins/ldap/ruleGroups';
import type { RewriteRights } from '../../../src/lib/renameCascade';
import { skipIfMissingEnvVars } from '../../helpers/env';
import { waitFor } from '../../helpers/waitFor';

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

const ENV = {
  DM_PLUGINS: undefined,
  DM_LDAP_FLAT_SCHEMA: './test/fixtures/schemas/ruleGroupsUsers.json',
  DM_GROUP_SCHEMA: './test/fixtures/schemas/ruleGroupsGroups.json',
  DM_RULE_GROUP_ATTRIBUTE: 'twakeMembershipRule',
  DM_RULE_GROUP_ACCOUNTS: 'rgusers',
  DM_RULE_GROUP_RECOMPUTE_INTERVAL: '0',
} as Record<string, string | undefined>;

describe('LdapRuleGroups', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let plugin: LdapRuleGroups;
  let base: string;
  let users: string;
  let groups: string;
  let top: string;
  let sales: string;
  let germany: string;
  let hr: string;
  let admins: string;
  let active: string;
  let disabled: string;
  let manager: string;
  let renamedHr: string;
  const saved: Record<string, string | undefined> = {};
  const created: string[] = [];

  const user = (uid: string): string => `uid=${uid},${users}`;
  const group = (cn: string): string => `cn=${cn},${groups}`;
  const as = (uid: string): Record<string, string> => ({
    'X-Test-User': uid,
    Accept: 'application/json',
  });

  const account = (
    uid: string,
    org: string,
    extra: AttributesList = {}
  ): AttributesList => ({
    objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
    uid,
    cn: uid,
    sn: 'Rule',
    displayName: `Rule ${uid}`,
    mail: `${uid}@rg.example.com`,
    twakeDepartmentLink: org,
    twakeAccountStatus: active,
    ...extra,
  });

  const membersOf = async (cn: string): Promise<string[]> => {
    const res = (await server.ldap.system.search(
      { paged: false, scope: 'base', attributes: ['member'] },
      group(cn)
    )) as SearchResult;
    const value = res.searchEntries[0]?.member ?? [];
    return (Array.isArray(value) ? value : [value])
      .map(String)
      .filter(m => m.startsWith('uid='))
      .map(m => m.split(',')[0].slice(4))
      .sort();
  };

  const ruleOf = async (cn: string): Promise<unknown> => {
    const res = (await server.ldap.system.search(
      { paged: false, scope: 'base', attributes: ['twakeMembershipRule'] },
      group(cn)
    )) as SearchResult;
    const value = res.searchEntries[0]?.twakeMembershipRule;
    return Array.isArray(value) ? undefined : JSON.parse(String(value));
  };

  const sameMembers =
    (cn: string, expected: string[]) => async (): Promise<boolean> =>
      JSON.stringify(await membersOf(cn)) === JSON.stringify(expected.sort());

  const createGroup = (
    who: string,
    cn: string,
    org: string,
    rule?: unknown,
    extra: Record<string, unknown> = {}
  ): supertest.Test => {
    created.push(group(cn));
    return request
      .post('/api/v1/ldap/groups')
      .set(as(who))
      .send({
        cn,
        twakeDepartmentLink: org,
        twakeDepartmentPath: 'Rg',
        ...(rule === undefined
          ? {}
          : { twakeMembershipRule: JSON.stringify(rule) }),
        ...extra,
      });
  };

  const inSales = (
    extra: Record<string, unknown> = {}
  ): Record<string, unknown> => ({
    match: 'all',
    conditions: [
      { field: 'organization', value: sales, subOrganizations: true },
    ],
    ...extra,
  });

  before(function () {
    skipIfMissingEnvVars(this, [
      'DM_LDAP_DN',
      'DM_LDAP_PWD',
      'DM_LDAP_BASE',
      'DM_LDAP_GROUP_BASE',
      'DM_LDAP_TOP_ORGANIZATION',
    ]);
  });

  before(async function () {
    this.timeout(30000);
    base = process.env.DM_LDAP_BASE as string;
    users = `ou=rgusers,${base}`;
    groups = process.env.DM_LDAP_GROUP_BASE as string;
    top = `ou=RgTop,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
    sales = `ou=RgSales,${top}`;
    germany = `ou=RgGermany,${sales}`;
    hr = `ou=RgHr,${top}`;
    renamedHr = `ou=RgHuman,${top}`;
    admins = `ou=RgAdmins,${top}`;
    active = `cn=active,ou=twakeAccountStatus,ou=nomenclature,${base}`;
    disabled = `cn=disabled,ou=twakeAccountStatus,ou=nomenclature,${base}`;
    manager = `cn=RgManager,ou=positions,${base}`;

    for (const [name, value] of Object.entries({
      ...ENV,
      DM_LDAP_TOP_ORGANIZATION: top,
    })) {
      saved[name] = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    server = new DM();
    await server.ready;

    const org = (dn: string, ou: string, admin?: string): Promise<boolean> =>
      server.ldap.add(dn, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou,
        twakeDepartmentPath: ou,
        ...(admin ? { twakeLocalAdminLink: admin } : {}),
      });
    await server.ldap.add(users, {
      objectClass: ['top', 'organizationalUnit'],
      ou: 'rgusers',
    });
    await org(top, 'RgTop', user('rg.global'));
    await org(sales, 'RgSales', user('rg.sales'));
    await org(germany, 'RgGermany');
    await org(hr, 'RgHr', user('rg.hr'));
    await org(admins, 'RgAdmins');
    await server.ldap
      .add(manager, { objectClass: ['top', 'twakePosition'], cn: 'RgManager' })
      .catch(() => undefined);
    for (const admin of ['rg.global', 'rg.sales', 'rg.hr'])
      await server.ldap.add(user(admin), account(admin, admins));
    await server.ldap.add(
      user('alice'),
      account('alice', sales, { title: manager })
    );
    await server.ldap.add(user('bob'), account('bob', germany));
    await server.ldap.add(
      user('carol'),
      account('carol', hr, { twakeAccountStatus: disabled })
    );

    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    await server.registerPlugin('authzLinid1', new AuthzLinid1(server));
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin('ldapGroups', new LdapGroups(server));
    await server.registerPlugin('onLdapChange', new OnLdapChange(server));
    plugin = new LdapRuleGroups(server);
    await server.registerPlugin('ldapRuleGroups', plugin);
    plugin.assertComposition();
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  after(async function () {
    this.timeout(30000);
    for (const dn of created)
      await server?.ldap.delete(dn).catch(() => undefined);
    if (server) {
      for (const uid of [
        'rg.global',
        'rg.sales',
        'rg.hr',
        'alice',
        'bob',
        'carol',
        'dave',
        'erin',
        'erin2',
      ])
        await server.ldap.delete(user(uid)).catch(() => undefined);
      for (const dn of [
        germany,
        `ou=RgDeutschland,${sales}`,
        sales,
        hr,
        renamedHr,
        admins,
        top,
        users,
        manager,
      ])
        await server.ldap.delete(dn).catch(() => undefined);
    }
    plugin?.close();
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  describe('saving a rule', () => {
    it('creates a group with the accounts its rule selects', async () => {
      const res = await createGroup('rg.sales', 'rg-sales', sales, inSales());
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await membersOf('rg-sales')).to.deep.equal(['alice', 'bob']);
      expect(await ruleOf('rg-sales')).to.deep.equal(inSales());
    });

    it('brings the members along when a rule is set on a group', async () => {
      expect(
        (await createGroup('rg.global', 'rg-static', top)).status
      ).to.equal(200);
      const rule = {
        match: 'all',
        conditions: [{ field: 'position', value: manager }],
      };
      const res = await request
        .put(`/api/v1/ldap/groups/rg-static`)
        .set(as('rg.global'))
        .send({ replace: { twakeMembershipRule: JSON.stringify(rule) } });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await membersOf('rg-static')).to.deep.equal(['alice']);
    });

    it('keeps an excluded account out though it matches', async () => {
      const res = await request
        .put(`/api/v1/ldap/groups/rg-sales`)
        .set(as('rg.sales'))
        .send({
          replace: {
            twakeMembershipRule: JSON.stringify(
              inSales({ exclude: [user('bob')] })
            ),
          },
        });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await membersOf('rg-sales')).to.deep.equal(['alice']);
      await request
        .put(`/api/v1/ldap/groups/rg-sales`)
        .set(as('rg.sales'))
        .send({ replace: { twakeMembershipRule: JSON.stringify(inSales()) } })
        .expect(200);
      expect(await membersOf('rg-sales')).to.deep.equal(['alice', 'bob']);
    });

    it('refuses an invalid rule with 400', async () => {
      for (const [rule, refusal] of [
        ['not json', {}],
        [
          { match: 'all', conditions: [{ field: 'uid', value: 'x' }] },
          { condition: 1 },
        ],
        [
          {
            match: 'all',
            conditions: [{ field: 'state', value: 'enabled' }],
            filter: '(uid=*)',
          },
          {},
        ],
        [
          {
            match: 'all',
            conditions: [
              { field: 'organization', value: `ou=RgNowhere,${top}` },
            ],
          },
          {
            condition: 1,
            field: 'organization',
            value: `ou=RgNowhere,${top}`,
          },
        ],
      ] as [unknown, Record<string, unknown>][]) {
        const res = await request
          .put(`/api/v1/ldap/groups/rg-sales`)
          .set(as('rg.global'))
          .send({
            replace: {
              twakeMembershipRule:
                typeof rule === 'string' ? rule : JSON.stringify(rule),
            },
          });
        expect(res.status, JSON.stringify(res.body)).to.equal(400);
        const { error, ...rest } = res.body as Record<string, unknown>;
        expect(error).to.match(/^Invalid membership rule: /);
        expect(rest).to.deep.equal({ code: 'invalidRule', ...refusal });
      }
      expect(await ruleOf('rg-sales')).to.deep.equal(inSales());
    });
  });

  describe('a rule selecting no account', () => {
    it('is refused with ruleMatchesNone when a group cannot be empty', async () => {
      expect(
        (await createGroup('rg.global', 'rg-matches-none', top)).status
      ).to.equal(200);
      const previous = server.config.group_dummy_user;
      // Read by this plugin on each write: none left to keep the group
      server.config.group_dummy_user = '';
      try {
        const res = await request
          .put('/api/v1/ldap/groups/rg-matches-none')
          .set(as('rg.global'))
          .send({
            replace: {
              twakeMembershipRule: JSON.stringify({
                match: 'all',
                conditions: [
                  { field: 'mailDomain', value: 'nobody.example.org' },
                ],
              }),
            },
          });
        expect(res.status, JSON.stringify(res.body)).to.equal(400);
        expect(res.body).to.include({ code: 'ruleMatchesNone' });
      } finally {
        server.config.group_dummy_user = previous;
      }
    });
  });

  describe('authorization', () => {
    it('refuses a local administrator a rule on an organization they do not write', async () => {
      const res = await createGroup('rg.sales', 'rg-denied-hr', sales, {
        match: 'all',
        conditions: [{ field: 'organization', value: hr }],
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(403);
    });

    it('refuses a local administrator a rule reaching beyond any organization', async () => {
      for (const [cn, rule] of [
        [
          'rg-denied-global',
          { match: 'all', conditions: [{ field: 'state', value: 'enabled' }] },
        ],
        [
          'rg-denied-any',
          {
            match: 'any',
            conditions: [
              { field: 'organization', value: sales },
              { field: 'position', value: manager },
            ],
          },
        ],
      ] as [string, unknown][]) {
        const res = await createGroup('rg.sales', cn, sales, rule);
        expect(res.status, `${cn}: ${JSON.stringify(res.body)}`).to.equal(403);
      }
    });

    it('refuses including an account the caller does not read, and previews without it', async () => {
      const hidden = await createGroup(
        'rg.sales',
        'rg-include-hidden',
        sales,
        inSales({ include: [user('carol')] })
      );
      expect(hidden.status, JSON.stringify(hidden.body)).to.equal(400);
      expect(hidden.body).to.include({
        code: 'invalidRule',
        field: 'include',
        value: user('carol'),
      });
      const preview = await request
        .post('/api/v1/ldap/groups/rule-preview')
        .set(as('rg.sales'))
        .send({ rule: inSales({ include: [user('carol')] }) });
      expect(preview.status, JSON.stringify(preview.body)).to.equal(200);
      expect(
        (preview.body.entries as { id: string }[]).map(e => e.id)
      ).to.deep.equal(['alice', 'bob']);
      const visible = await createGroup(
        'rg.global',
        'rg-include-carol',
        sales,
        inSales({ include: [user('carol')] })
      );
      expect(visible.status, JSON.stringify(visible.body)).to.equal(200);
      expect(await membersOf('rg-include-carol')).to.deep.equal([
        'alice',
        'bob',
        'carol',
      ]);
    });

    it('lets the global administrator save a rule naming no organization', async () => {
      const res = await createGroup('rg.global', 'rg-enabled', top, {
        match: 'all',
        conditions: [
          { field: 'state', value: 'enabled' },
          { field: 'mailDomain', value: 'rg.example.com' },
        ],
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(await membersOf('rg-enabled')).to.deep.equal([
        'alice',
        'bob',
        'rg.global',
        'rg.hr',
        'rg.sales',
      ]);
    });
  });

  describe('hand edits', () => {
    const computed = { code: 'ruleGroupMembers', attribute: 'member' };

    it('refuses adding or removing a member of a rule group with 409', async () => {
      const add = await request
        .post('/api/v1/ldap/groups/rg-sales/members')
        .set(as('rg.global'))
        .send({ member: user('carol') });
      expect(add.status, JSON.stringify(add.body)).to.equal(409);
      expect(add.body).to.include(computed);
      const remove = await request
        .delete(
          `/api/v1/ldap/groups/rg-sales/members/${encodeURIComponent(user('alice'))}`
        )
        .set(as('rg.sales'));
      expect(remove.status, JSON.stringify(remove.body)).to.equal(409);
      expect(remove.body).to.include(computed);
      expect(await membersOf('rg-sales')).to.deep.equal(['alice', 'bob']);
    });

    it('refuses members sent with a rule', async () => {
      const res = await createGroup(
        'rg.global',
        'rg-with-members',
        sales,
        inSales(),
        {
          member: [user('carol')],
        }
      );
      expect(res.status, JSON.stringify(res.body)).to.equal(409);
      expect(res.body).to.include(computed);
    });

    it('still lets members of a static group be edited', async () => {
      expect(
        (await createGroup('rg.global', 'rg-static-2', top)).status
      ).to.equal(200);
      await request
        .post('/api/v1/ldap/groups/rg-static-2/members')
        .set(as('rg.global'))
        .send({ member: user('carol') })
        .expect(200);
    });
  });

  describe('following the accounts', () => {
    it('removes an account moved to another organization', async () => {
      await server.ldap.modify(user('alice'), {
        replace: { twakeDepartmentLink: hr },
      });
      await waitFor(sameMembers('rg-sales', ['bob']), {
        what: 'alice to leave rg-sales',
      });
      await server.ldap.modify(user('alice'), {
        replace: { twakeDepartmentLink: sales },
      });
      await waitFor(sameMembers('rg-sales', ['alice', 'bob']), {
        what: 'alice to come back',
      });
    });

    it('recomputes a rule group restored from the trash', async () => {
      const trash = `ou=trash-rg,${base}`;
      const trashed = `cn=rg-sales,${trash}`;
      const previous = server.config.trash_base;
      server.config.trash_base = trash;
      await server.ldap.add(trash, {
        objectClass: ['top', 'organizationalUnit'],
        ou: 'trash-rg',
      });
      try {
        await server.ldap.move(group('rg-sales'), trashed);
        // Left as it was while in the trash
        await server.ldap.modify(user('alice'), {
          replace: { twakeDepartmentLink: hr },
        });
        await server.ldap.move(trashed, group('rg-sales'));
        await waitFor(sameMembers('rg-sales', ['bob']), {
          what: 'the restored group to be recomputed',
        });
      } finally {
        await server.ldap
          .move(trashed, group('rg-sales'))
          .catch(() => undefined);
        server.config.trash_base = previous;
        await server.ldap.delete(trash).catch(() => undefined);
        await server.ldap.modify(user('alice'), {
          replace: { twakeDepartmentLink: sales },
        });
        await waitFor(sameMembers('rg-sales', ['alice', 'bob']), {
          what: 'alice to come back',
        });
      }
    });

    it('adds a new account of a sub-organization, and removes it once deleted', async () => {
      await server.ldap.add(user('dave'), account('dave', germany));
      await waitFor(sameMembers('rg-sales', ['alice', 'bob', 'dave']), {
        what: 'dave to join rg-sales',
      });
      await server.ldap.delete(user('dave'));
      await waitFor(sameMembers('rg-sales', ['alice', 'bob']), {
        what: 'dave to leave rg-sales',
      });
    });

    it('follows a renamed account', async () => {
      await server.ldap.add(user('erin'), account('erin', sales));
      await waitFor(sameMembers('rg-sales', ['alice', 'bob', 'erin']), {
        what: 'erin to join',
      });
      await server.ldap.rename(user('erin'), user('erin2'));
      await waitFor(sameMembers('rg-sales', ['alice', 'bob', 'erin2']), {
        what: 'erin2 to replace erin',
      });
      await server.ldap.delete(user('erin2'));
      await waitFor(sameMembers('rg-sales', ['alice', 'bob']), {
        what: 'erin2 to leave',
      });
    });

    it('leaves a write that changes nothing a rule reads alone', async () => {
      await server.ldap.modify(user('bob'), {
        replace: { description: 'unrelated' },
      });
      expect(await membersOf('rg-sales')).to.deep.equal(['alice', 'bob']);
    });
  });

  describe('a trash restore', () => {
    it('leaves the members of a rule group to the rule (#952)', async () => {
      expect(await plugin.computesReference(group('rg-sales'), 'member')).to.be
        .true;
      expect(await plugin.computesReference(group('rg-sales'), 'owner')).to.be
        .false;
      expect(await plugin.computesReference(user('alice'), 'member')).to.be
        .false;
    });
  });

  describe('the full recompute', () => {
    it('repairs what the hooks missed', async () => {
      // A write of the group itself: no account changed, so nothing follows
      await server.ldap.system.modify(group('rg-sales'), {
        add: { member: user('carol') },
        delete: { member: user('bob') },
      });
      expect(await membersOf('rg-sales')).to.deep.equal(['alice', 'carol']);
      const totals = await plugin.recomputeAll();
      expect(totals.added).to.be.at.least(1);
      expect(totals.removed).to.be.at.least(1);
      expect(await membersOf('rg-sales')).to.deep.equal(['alice', 'bob']);
    });
  });

  describe('preview', () => {
    const enabled = {
      match: 'all',
      conditions: [{ field: 'state', value: 'enabled' }],
    };

    it('answers the matching accounts the caller reads, saving nothing', async () => {
      const res = await request
        .post('/api/v1/ldap/groups/rule-preview')
        .set(as('rg.sales'))
        .send({ rule: enabled });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const ids = (res.body.entries as { id: string }[]).map(e => e.id);
      expect(ids).to.deep.equal(['alice', 'bob']);
      expect(res.body.count).to.equal(2);
      expect(res.body.entries[0].displayName).to.equal('Rule alice');

      const global = await request
        .post('/api/v1/ldap/groups/rule-preview')
        .set(as('rg.global'))
        .send({ rule: enabled, limit: 1 });
      expect(global.status).to.equal(200);
      expect(global.body.count).to.equal(5);
      expect(global.body.entries).to.have.length(1);
    });

    it('refuses an invalid rule with 400', async () => {
      const res = await request
        .post('/api/v1/ldap/groups/rule-preview')
        .set(as('rg.global'))
        .send({
          rule: { match: 'all', conditions: [{ field: 'x', value: 'y' }] },
        });
      expect(res.status).to.equal(400);
      expect(res.body).to.include({ code: 'invalidRule', condition: 1 });
    });
  });

  describe('renames', () => {
    it('rewrites a rule naming a renamed organization', async () => {
      expect(
        (
          await createGroup('rg.global', 'rg-germany', top, {
            match: 'all',
            conditions: [{ field: 'organization', value: germany }],
          })
        ).status
      ).to.equal(200);
      expect(await membersOf('rg-germany')).to.deep.equal(['bob']);
      await server.ldap.rename(germany, `ou=RgDeutschland,${sales}`);
      await waitFor(
        async () =>
          JSON.stringify(await ruleOf('rg-germany')).includes('RgDeutschland'),
        { what: 'the rule to follow the organization' }
      );
    });

    it('leaves a rule another move rewrote meanwhile (#951)', async () => {
      const onlyIn = (org: string): unknown => ({
        match: 'all',
        conditions: [{ field: 'organization', value: org }],
      });
      expect(
        (await createGroup('rg.global', 'rg-race', top, onlyIn(hr))).status
      ).to.equal(200);
      // Another move rewrites the rule once this one has listed the groups
      const internals = plugin as unknown as {
        ruleGroups(
          withMembers: boolean,
          includeTrash?: boolean
        ): Promise<unknown>;
      };
      const list = internals.ruleGroups.bind(plugin);
      let listed = false;
      internals.ruleGroups = async (withMembers, includeTrash) => {
        const groups = await list(withMembers, includeTrash);
        if (!withMembers && includeTrash) {
          await server.ldap.system.modify(group('rg-race'), {
            replace: { twakeMembershipRule: JSON.stringify(onlyIn(admins)) },
          });
          listed = true;
        }
        return groups;
      };
      try {
        await server.ldap.rename(hr, renamedHr);
        await waitFor(async () => listed, {
          what: 'the rename to be followed',
        });
        await server.hookBus.settled();
      } finally {
        internals.ruleGroups = list;
      }
      expect(await ruleOf('rg-race')).to.deep.equal(onlyIn(admins));
    });
  });

  describe('configuration', () => {
    it('is advertised', () => {
      const data = plugin.getConfigApiData();
      expect(data).to.include({
        enabled: true,
        attribute: 'twakeMembershipRule',
        accounts: 'rgusers',
      });
      expect(data.fields).to.have.keys(
        'organization',
        'position',
        'personalTitle',
        'state',
        'mailDomain'
      );
      expect((data.endpoints as Record<string, string>).preview).to.equal(
        '/api/v1/ldap/groups/rule-preview'
      );
      const groupsPlugin = server.loadedPlugins['ldapGroups'] as LdapGroups;
      expect(
        groupsPlugin.schema?.attributes.twakeMembershipRule?.role
      ).to.equal('membershipRule');
    });

    it('refuses to start half configured', () => {
      const without = (name: string, value: string | undefined): void => {
        const previous = process.env[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
        try {
          expect(() => new LdapRuleGroups(new DM())).to.throw(Error);
        } finally {
          process.env[name] = previous;
        }
      };
      without('DM_RULE_GROUP_ATTRIBUTE', undefined);
      without('DM_RULE_GROUP_ACCOUNTS', undefined);
      without('DM_RULE_GROUP_RECOMPUTE_INTERVAL', '10');
      const other = new LdapRuleGroups(server);
      (other as unknown as { accounts: string }).accounts = 'nothing';
      expect(() => other.assertComposition()).to.throw(/nothing/);
    });
  });

  // Last: the plugin stays registered
  describe('renames with enterpriseRules', () => {
    let rules: LdapEnterpriseRules;

    before(async () => {
      rules = new LdapEnterpriseRules(server);
      await server.registerPlugin('ldapEnterpriseRules', rules);
    });

    it('answers 200 to the rename of a member of a rule group (#1021)', async () => {
      await server.ldap.add(user('erin'), account('erin', sales));
      await waitFor(sameMembers('rg-sales', ['alice', 'bob', 'erin']), {
        what: 'erin to join',
      });
      const res = await request
        .post('/api/v1/ldap/rgusers/erin/rename')
        .set(as('rg.global'))
        .send({ newId: 'erin2' });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body).to.include({ success: true, referencesUpdated: 0 });
      await waitFor(sameMembers('rg-sales', ['alice', 'bob', 'erin2']), {
        what: 'erin2 to replace erin',
      });
      await server.ldap.delete(user('erin2'));
      await waitFor(sameMembers('rg-sales', ['alice', 'bob']), {
        what: 'erin2 to leave',
      });
    });

    // On a DN no entry carries: the directory's `refint` has nothing to do
    for (const rights of [
      { as: 'caller', req: { user: 'rg.global' } as DmRequest },
      { as: 'server' },
    ] as RewriteRights[])
      it(`rewrites the members of a static group only, as the ${rights.as} (#1021)`, async () => {
        const [ghost, ghost2] = [user('ghost'), user('ghost2')];
        expect(
          (await createGroup('rg.global', 'rg-hand', top)).status
        ).to.equal(200);
        for (const cn of ['rg-hand', 'rg-sales'])
          await server.ldap.system.modify(group(cn), {
            add: { member: ghost },
          });
        const report = await rules.rewriteReferences(
          await rules.findReferences(ghost),
          ghost,
          ghost2,
          rights
        );
        expect(report).to.deep.equal({ updated: 1, failed: [] });
        expect(await membersOf('rg-hand')).to.deep.equal(['ghost2']);
        await server.ldap.system.delete(group('rg-hand'));
        await server.ldap.system.modify(group('rg-sales'), {
          delete: { member: [ghost] },
        });
      });
  });
});
