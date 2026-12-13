/**
 * Rule groups and an organization move followed by `core/ldap/departmentSync`
 * (#953): the writes of the follow are not followed one by one, the rule
 * groups are recomputed once the links name the subtree as it now is, so
 * none is emptied meanwhile, and a retry of the move repairs them.
 */
import { expect } from 'chai';

import { DM } from '../../../src/bin';
import type { SearchResult } from '../../../src/lib/ldapActions';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import OnLdapChange from '../../../src/plugins/ldap/onChange';
import LdapRuleGroups from '../../../src/plugins/ldap/ruleGroups';
import LdapDepartmentSync from '../../../src/plugins/ldap/departmentSync';
import { skipIfMissingEnvVars } from '../../helpers/env';

type Entry = Record<string, unknown>;

const ENV = {
  DM_PLUGINS: undefined,
  DM_LDAP_FLAT_SCHEMA: './test/fixtures/schemas/ruleGroupsUsers.json',
  DM_GROUP_SCHEMA: './test/fixtures/schemas/ruleGroupsGroups.json',
  DM_RULE_GROUP_ATTRIBUTE: 'twakeMembershipRule',
  DM_RULE_GROUP_ACCOUNTS: 'rgusers',
  DM_RULE_GROUP_RECOMPUTE_INTERVAL: '0',
} as Record<string, string | undefined>;

describe('Rule groups and an organization move', function () {
  let server: DM;
  let plugin: LdapRuleGroups;
  let sync: LdapDepartmentSync;
  let base: string;
  let users: string;
  let groups: string;
  let world: string;
  let europe: string;
  let industry: string;
  let rd: string;
  let americas: string;
  let moved: string;
  let active: string;
  let createdUsers = false;
  const saved: Record<string, string | undefined> = {};
  const accounts = ['rgm.a', 'rgm.b', 'rgm.c'];
  const groupNames = ['rgm-europe', 'rgm-industry', 'rgm-americas'];

  const user = (uid: string): string => `uid=${uid},${users}`;
  const group = (cn: string): string => `cn=${cn},${groups}`;
  const below = (org: string): string =>
    JSON.stringify({
      match: 'all',
      conditions: [
        { field: 'organization', value: org, subOrganizations: true },
      ],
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

  /** The member writes each rule group received */
  let memberWrites: Record<string, number> = {};
  const count = (
    dn: string,
    before: Entry | null,
    after: Entry | null
  ): void => {
    const cn = groupNames.find(
      name => dn.toLowerCase() === group(name).toLowerCase()
    );
    if (!cn) return;
    if (JSON.stringify(before?.member) !== JSON.stringify(after?.member))
      memberWrites[cn] = (memberWrites[cn] ?? 0) + 1;
  };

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
    // Directly under the base: departmentSync looks for the accounts below
    // the parent of the top organization
    world = `ou=RgmWorld,${base}`;
    europe = `ou=RgmEurope,${world}`;
    industry = `ou=RgmIndustry,${europe}`;
    rd = `ou=RgmRD,${industry}`;
    americas = `ou=RgmAmericas,${world}`;
    moved = `ou=RgmIndustry,${americas}`;
    active = `cn=active,ou=twakeAccountStatus,ou=nomenclature,${base}`;

    for (const [name, value] of Object.entries({
      ...ENV,
      DM_LDAP_TOP_ORGANIZATION: world,
    })) {
      saved[name] = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    server = new DM();
    await server.ready;

    for (const [dn, ou, path] of [
      [world, 'RgmWorld', ''],
      [europe, 'RgmEurope', 'RgmEurope'],
      [industry, 'RgmIndustry', 'RgmEurope / RgmIndustry'],
      [rd, 'RgmRD', 'RgmEurope / RgmIndustry / RgmRD'],
      [americas, 'RgmAmericas', 'RgmAmericas'],
    ])
      await server.ldap.add(dn, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou,
        ...(path ? { twakeDepartmentPath: path } : {}),
      });
    createdUsers = await server.ldap
      .add(users, { objectClass: ['top', 'organizationalUnit'], ou: 'rgusers' })
      .then(() => true)
      .catch(() => false);
    for (const [uid, org] of [
      ['rgm.a', rd],
      ['rgm.b', rd],
      ['rgm.c', industry],
    ])
      await server.ldap.add(user(uid), {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid,
        cn: uid,
        sn: 'Move',
        mail: `${uid}@rgm.example.com`,
        twakeDepartmentLink: org,
        twakeAccountStatus: active,
      });
    for (const [cn, org] of [
      ['rgm-europe', europe],
      ['rgm-industry', industry],
      ['rgm-americas', americas],
    ])
      await server.ldap.add(group(cn), {
        objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
        cn,
        member: server.config.group_dummy_user as string,
        twakeMembershipRule: below(org),
      });

    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin('ldapGroups', new LdapGroups(server));
    await server.registerPlugin('onLdapChange', new OnLdapChange(server));
    plugin = new LdapRuleGroups(server);
    await server.registerPlugin('ldapRuleGroups', plugin);
    plugin.assertComposition();
    sync = new LdapDepartmentSync(server);
    await server.registerPlugin('ldapDepartmentSync', sync);
    server.hookBus.subscribe('onLdapEntryChange', count);

    await plugin.recomputeAll();
    expect(await membersOf('rgm-europe')).to.deep.equal(accounts);
    expect(await membersOf('rgm-industry')).to.deep.equal(accounts);
    expect(await membersOf('rgm-americas')).to.deep.equal([]);
  });

  after(async function () {
    this.timeout(30000);
    if (!server) return;
    server.hookBus.unsubscribe('onLdapEntryChange', count);
    for (const cn of groupNames)
      await server.ldap.delete(group(cn)).catch(() => undefined);
    for (const uid of accounts)
      await server.ldap.delete(user(uid)).catch(() => undefined);
    if (createdUsers) await server.ldap.delete(users).catch(() => undefined);
    for (const dn of [
      `ou=RgmRD,${moved}`,
      moved,
      rd,
      industry,
      europe,
      americas,
      world,
    ])
      await server.ldap.delete(dn).catch(() => undefined);
    plugin?.close();
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  it('recomputes the rule groups once the subtree is followed', async function () {
    this.timeout(20000);
    memberWrites = {};
    await server.ldap.rename(industry, moved);
    await server.hookBus.settled();

    expect(await membersOf('rgm-europe')).to.deep.equal([]);
    expect(await membersOf('rgm-industry')).to.deep.equal(accounts);
    expect(await membersOf('rgm-americas')).to.deep.equal(accounts);
    // Never emptied: its members did not change, so it was never written
    expect(memberWrites['rgm-industry'] ?? 0).to.equal(0);
    // One write each, not one per account
    expect(memberWrites['rgm-europe']).to.equal(1);
    expect(memberWrites['rgm-americas']).to.equal(1);
  });

  it('repairs the rule groups when the move is followed again', async function () {
    this.timeout(20000);
    // A follow interrupted after the link was written, before its group was
    await server.ldap.system.modify(group('rgm-americas'), {
      delete: { member: user('rgm.c') },
    });
    expect(await membersOf('rgm-americas')).to.deep.equal(['rgm.a', 'rgm.b']);

    const report = await sync.followMove(industry, moved);
    expect(report.failed).to.deep.equal([]);
    expect(await membersOf('rgm-americas')).to.deep.equal(accounts);
  });
});
