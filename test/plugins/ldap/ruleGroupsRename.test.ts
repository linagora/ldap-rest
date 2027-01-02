/**
 * Rule groups through a rename made by its route: what rules name (a
 * position, a title) or select (an account) is renamed, its references are
 * rewritten, and every rule group is right when the rename answers, no member
 * leaving one on the way (#1033).
 */
import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import type {
  AttributesList,
  ModifyRequest,
  SearchResult,
} from '../../../src/lib/ldapActions';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import LdapGroups from '../../../src/plugins/ldap/groups';
import OnLdapChange from '../../../src/plugins/ldap/onChange';
import LdapRuleGroups from '../../../src/plugins/ldap/ruleGroups';
import { skipIfMissingEnvVars } from '../../helpers/env';
import { waitFor } from '../../helpers/waitFor';

const ENV = {
  DM_PLUGINS: undefined,
  DM_GROUP_SCHEMA: './test/fixtures/schemas/ruleGroupsGroups.json',
  DM_RULE_GROUP_ATTRIBUTE: 'twakeMembershipRule',
  DM_RULE_GROUP_ACCOUNTS: 'rgusers',
  DM_RULE_GROUP_RECOMPUTE_INTERVAL: '0',
  DM_GROUP_DUMMY_USER: 'cn=fakeuser',
} as Record<string, string | undefined>;

const HOLDERS = ['rgr.a', 'rgr.b', 'rgr.c', 'rgr.d', 'rgr.e', 'rgr.f'];
const GROUPS = ['rgr-1', 'rgr-2', 'rgr-3', 'rgr-4', 'rgr-5'];

describe('LdapRuleGroups, renames by the routes', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let plugin: LdapRuleGroups;
  let base: string;
  let users: string;
  let groups: string;
  let titles: string;
  let active: string;
  const saved: Record<string, string | undefined> = {};
  /** What was taken out of a group, by any write */
  const removed: string[] = [];

  const user = (uid: string): string => `uid=${uid},${users}`;
  const group = (cn: string): string => `cn=${cn},${groups}`;
  const position = (cn: string): string => `cn=${cn},ou=positions,${base}`;
  const title = (cn: string): string => `cn=${cn},${titles}`;
  const naming = (field: string, value: string): unknown => ({
    match: 'all',
    conditions: [{ field, value }],
  });

  const read = async (
    dn: string,
    attribute: string
  ): Promise<string[] | undefined> => {
    server.ldap.invalidateCache(dn);
    const res = (await server.ldap.system.search(
      { paged: false, scope: 'base', attributes: [attribute] },
      dn
    )) as SearchResult;
    const value = res.searchEntries[0]?.[attribute];
    return value === undefined ? undefined : [value].flat().map(String);
  };
  const membersOf = async (cn: string): Promise<string[]> =>
    ((await read(group(cn), 'member')) ?? [])
      .filter(m => m.startsWith('uid='))
      .map(m => m.split(',')[0].slice(4))
      .sort();
  const ruleOf = async (cn: string): Promise<string> =>
    String((await read(group(cn), 'twakeMembershipRule'))?.[0]);

  const addGroup = async (cn: string, rule: unknown): Promise<void> => {
    const res = await request.post('/api/v1/ldap/groups').send({
      cn,
      twakeDepartmentLink: process.env.DM_LDAP_TOP_ORGANIZATION,
      twakeDepartmentPath: 'Rgr',
      twakeMembershipRule: JSON.stringify(rule),
    });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
  };
  const addHolder = (uid: string, extra: AttributesList): Promise<boolean> =>
    server.ldap.add(user(uid), {
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid,
      cn: uid,
      sn: 'Rename',
      displayName: uid,
      mail: `${uid}@rgr.example.com`,
      twakeAccountStatus: active,
      ...extra,
    });
  const addName = (dn: string): Promise<boolean> =>
    server.ldap.add(dn, {
      objectClass: ['top', 'twakePosition'],
      cn: dn.split(',')[0].slice(3),
    });
  const rename = (
    resource: string,
    id: string,
    newId: string
  ): supertest.Test =>
    request
      .post(`/api/v1/ldap/${resource}/${encodeURIComponent(id)}/rename`)
      .send({ newId });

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
    titles = `ou=rgtitles,${base}`;
    active = `cn=active,ou=twakeAccountStatus,ou=nomenclature,${base}`;
    for (const [name, value] of Object.entries(ENV)) {
      saved[name] = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    server = new DM();
    await server.ready;
    server.config.ldap_flat_schema = [
      './test/fixtures/schemas/ruleGroupsUsers.json',
      './static/schemas/example/positions.json',
      './test/fixtures/schemas/ruleGroupsTitles.json',
    ];
    for (const ou of ['rgusers', 'rgtitles'])
      await server.ldap.add(`ou=${ou},${base}`, {
        objectClass: ['top', 'organizationalUnit'],
        ou,
      });

    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin('ldapGroups', new LdapGroups(server));
    await server.registerPlugin('onLdapChange', new OnLdapChange(server));
    plugin = new LdapRuleGroups(server);
    await server.registerPlugin('ldapRuleGroups', plugin);
    await server.registerPlugin(
      'ldapEnterpriseRules',
      new LdapEnterpriseRules(server)
    );
    server.hookBus.subscribe('ldapmodifydone', (dn, changes: ModifyRequest) => {
      if (
        dn.endsWith(groups) &&
        !Array.isArray(changes.delete) &&
        changes.delete?.member
      )
        removed.push(dn);
    });
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  const clean = async (): Promise<void> => {
    await server.hookBus.settled();
    for (const cn of GROUPS)
      await server.ldap.delete(group(cn)).catch(() => undefined);
    for (const uid of [...HOLDERS, 'rgr.z'])
      await server.ldap.delete(user(uid)).catch(() => undefined);
    for (const cn of ['Rgr Old', 'Rgr New', 'RGR OLD'])
      for (const dn of [position(cn), title(cn)])
        await server.ldap.delete(dn).catch(() => undefined);
    await server.hookBus.settled();
    removed.length = 0;
  };

  beforeEach(async function () {
    this.timeout(20000);
    await clean();
  });

  after(async function () {
    this.timeout(30000);
    if (server) {
      await clean();
      for (const dn of [users, titles])
        await server.ldap.delete(dn).catch(() => undefined);
    }
    plugin?.close();
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  for (const { resource, field, attribute, at } of [
    {
      resource: 'positions',
      field: 'position',
      attribute: 'title',
      at: position,
    },
    {
      resource: 'rgtitles',
      field: 'personalTitle',
      attribute: 'personalTitle',
      at: title,
    },
  ]) {
    it(`keeps every holder of a ${field} in its rule groups`, async () => {
      await addName(at('Rgr Old'));
      for (const uid of HOLDERS)
        await addHolder(uid, { [attribute]: at('Rgr Old') });
      for (const cn of GROUPS) await addGroup(cn, naming(field, at('Rgr Old')));

      const res = await rename(resource, 'Rgr Old', 'Rgr New');
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.referencesUpdated).to.equal(HOLDERS.length);

      const check = async (): Promise<void> => {
        for (const cn of GROUPS) {
          expect(await membersOf(cn), cn).to.deep.equal(HOLDERS);
          expect(await ruleOf(cn), cn).to.include(at('Rgr New'));
        }
        expect(removed).to.deep.equal([]);
      };
      // As the answer arrives, and once nothing runs any more
      await check();
      await server.hookBus.settled();
      await check();
    });
  }

  it('fills the groups whose rule named the new name already', async () => {
    // Left by a position deleted since
    await addName(position('Rgr New'));
    await addGroup('rgr-1', naming('position', position('Rgr New')));
    await server.ldap.delete(position('Rgr New'));
    await addName(position('Rgr Old'));
    for (const uid of HOLDERS)
      await addHolder(uid, { title: position('Rgr Old') });
    await server.hookBus.settled();
    expect(await membersOf('rgr-1')).to.deep.equal([]);

    const res = await rename('positions', 'Rgr Old', 'Rgr New');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(await membersOf('rgr-1')).to.deep.equal(HOLDERS);
  });

  it('keeps the holders when only the case of the name changes', async () => {
    await addName(position('Rgr Old'));
    for (const uid of HOLDERS)
      await addHolder(uid, { title: position('Rgr Old') });
    for (const cn of GROUPS)
      await addGroup(cn, naming('position', position('Rgr Old')));
    const res = await rename('positions', 'Rgr Old', 'RGR OLD');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    await server.hookBus.settled();
    for (const cn of GROUPS)
      expect(await membersOf(cn), cn).to.deep.equal(HOLDERS);
    expect(removed).to.deep.equal([]);
  });

  it('follows a renamed account in its groups and the lists naming it', async () => {
    await addName(position('Rgr Old'));
    for (const uid of ['rgr.a', 'rgr.b'])
      await addHolder(uid, { title: position('Rgr Old') });
    await addHolder('rgr.c', {});
    const rule = naming('position', position('Rgr Old')) as object;
    await addGroup('rgr-1', rule);
    await addGroup('rgr-2', rule);
    await addGroup('rgr-3', { ...rule, exclude: [user('rgr.a')] });
    await addGroup('rgr-4', { ...rule, include: [user('rgr.c')] });

    for (const [from, to] of [
      ['rgr.a', 'rgr.z'],
      ['rgr.c', 'rgr.d'],
    ]) {
      const res = await rename('rgusers', from, to);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
    }

    expect(await membersOf('rgr-1')).to.deep.equal(['rgr.b', 'rgr.z']);
    expect(await membersOf('rgr-2')).to.deep.equal(['rgr.b', 'rgr.z']);
    expect(await membersOf('rgr-3')).to.deep.equal(['rgr.b']);
    expect(await ruleOf('rgr-3')).to.include(user('rgr.z'));
    expect(await membersOf('rgr-4')).to.deep.equal(['rgr.b', 'rgr.d', 'rgr.z']);
    expect(await ruleOf('rgr-4')).to.include(user('rgr.d'));
  });

  it('lets back in, on the retry, a holder the rewrite left behind', async () => {
    await addName(position('Rgr Old'));
    for (const uid of HOLDERS)
      await addHolder(uid, { title: position('Rgr Old') });
    for (const cn of GROUPS)
      await addGroup(cn, naming('position', position('Rgr Old')));

    const refuse = (
      args: [string, ModifyRequest, number, unknown?]
    ): typeof args => {
      if (args[0] === user('rgr.a')) throw new Error('refused');
      return args;
    };
    server.hookBus.subscribe('ldapmodifyrequest', refuse as never);
    try {
      const res = await rename('positions', 'Rgr Old', 'Rgr New');
      expect(res.status, JSON.stringify(res.body)).to.equal(207);
    } finally {
      server.hookBus.unsubscribe('ldapmodifyrequest', refuse as never);
    }
    for (const cn of GROUPS) {
      expect(await membersOf(cn), cn).to.deep.equal(HOLDERS.slice(1));
      expect(await ruleOf(cn), cn).to.include(position('Rgr New'));
    }

    const res = await rename('positions', 'Rgr Old', 'Rgr New');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    await server.hookBus.settled();
    for (const cn of GROUPS)
      expect(await membersOf(cn), cn).to.deep.equal(HOLDERS);
  });

  it('gives the rules of a deleted entry to no other one', async () => {
    await addName(position('Rgr Old'));
    await addGroup('rgr-1', naming('position', position('Rgr Old')));
    await server.ldap.delete(position('Rgr Old'));
    // Never renamed: an entry of its own, which the retry branch meets
    await addName(position('Rgr New'));
    let announced = 0;
    const count = (): void => void announced++;
    server.hookBus.subscribe('onReferencesRewritten', count);
    try {
      const res = await rename('positions', 'Rgr Old', 'Rgr New');
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
    } finally {
      server.hookBus.unsubscribe('onReferencesRewritten', count);
    }
    await server.hookBus.settled();
    expect(announced).to.equal(0);
    expect(await ruleOf('rgr-1')).to.include(position('Rgr Old'));
  });

  it('judges an account on the rule as it is when the group is written', async () => {
    for (const cn of ['Rgr Old', 'Rgr New']) await addName(position(cn));
    await addHolder('rgr.a', { title: position('Rgr Old') });
    await addGroup('rgr-1', naming('position', position('Rgr Old')));
    // The rule is rewritten once followAccount has listed the groups
    const internals = plugin as unknown as {
      ruleGroups(withMembers: boolean, trash?: boolean): Promise<unknown>;
    };
    const list = internals.ruleGroups.bind(plugin);
    internals.ruleGroups = async (withMembers, trash) => {
      const listed = await list(withMembers, trash);
      await server.ldap.system.modify(group('rgr-1'), {
        replace: {
          twakeMembershipRule: JSON.stringify(
            naming('position', position('Rgr New'))
          ),
        },
      });
      return listed;
    };
    try {
      await server.ldap.modify(user('rgr.a'), {
        replace: { title: position('Rgr New') },
      });
      await waitFor(
        async () => (await ruleOf('rgr-1')).includes(position('Rgr New')),
        { what: 'the rule to be rewritten' }
      );
      await server.hookBus.settled();
    } finally {
      internals.ruleGroups = list;
    }
    expect(await membersOf('rgr-1')).to.deep.equal(['rgr.a']);
    expect(removed).to.deep.equal([]);
  });
});
