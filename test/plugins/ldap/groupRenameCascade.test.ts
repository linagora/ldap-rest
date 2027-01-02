/**
 * Renaming a group rewrites the groups holding it as a member or an owner, on
 * the contract of an account's rename: 200 with `referencesUpdated`, a retry
 * finishing a rewrite left undone, `newId` with `newCn` kept as its alias.
 */
import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import {
  skipIfMissingEnvVars,
  LDAP_ENV_VARS_WITH_ORG,
} from '../../helpers/env';

describe('Group rename, reference cascade', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let base: string;
  let groupBranch: string;
  let orgDn: string;
  let memberDn: string;
  let previousOrganizationSchema: string | undefined;
  let previousGroupSchema: string | undefined;

  const INNER = 'grc.inner';
  const RENAMED = 'grc.inner.renamed';
  const OUTER = 'grc.outer';
  const OWNED = 'grc.owned';
  const TAKEN = 'grc.taken';
  const MEMBER = 'grc.member';

  const groupDn = (cn: string): string => `cn=${cn},${groupBranch}`;

  const values = async (dn: string, attribute: string): Promise<string[]> => {
    const res = (await server.ldap.search(
      { paged: false, scope: 'base', attributes: [attribute] },
      dn
    )) as SearchResult;
    const value = res.searchEntries[0]?.[attribute];
    if (value === undefined) return [];
    return (Array.isArray(value) ? value : [value]).map(v =>
      String(v).toLowerCase()
    );
  };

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

  const group = (cn: string, extra: AttributesList = {}): AttributesList => ({
    objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
    cn,
    member: [memberDn],
    twakeDepartmentLink: orgDn,
    twakeDepartmentPath: 'GrcOrg',
    ...extra,
  });

  const clean = async (): Promise<void> => {
    for (const cn of [INNER, RENAMED, OUTER, OWNED, TAKEN])
      await server.ldap.delete(groupDn(cn)).catch(() => undefined);
    await server.ldap.delete(memberDn).catch(() => undefined);
    await server.ldap.delete(orgDn).catch(() => undefined);
  };

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS_WITH_ORG]);
  });

  before(async function () {
    this.timeout(30000);
    base = process.env.DM_LDAP_BASE as string;
    groupBranch = process.env.DM_LDAP_GROUP_BASE as string;
    orgDn = `ou=GrcOrg,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
    memberDn = `uid=${MEMBER},ou=users,${base}`;

    previousOrganizationSchema = process.env.DM_ORGANIZATION_SCHEMA;
    process.env.DM_ORGANIZATION_SCHEMA =
      './static/schemas/twake/organizations.json';
    previousGroupSchema = process.env.DM_GROUP_SCHEMA;
    process.env.DM_GROUP_SCHEMA = './static/schemas/twake/groups.json';

    server = new DM();
    await server.ready;
    server.config.ldap_flat_schema = ['./static/schemas/twake/users.json'];

    await server.registerPlugin('ldapGroups', new LdapGroups(server));
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin(
      'ldapEnterpriseRules',
      new LdapEnterpriseRules(server)
    );
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  after(async () => {
    if (server) await clean();
    if (previousOrganizationSchema === undefined)
      delete process.env.DM_ORGANIZATION_SCHEMA;
    else process.env.DM_ORGANIZATION_SCHEMA = previousOrganizationSchema;
    if (previousGroupSchema === undefined) delete process.env.DM_GROUP_SCHEMA;
    else process.env.DM_GROUP_SCHEMA = previousGroupSchema;
  });

  beforeEach(async function () {
    this.timeout(20000);
    await clean();
    await server.ldap.add(orgDn, {
      objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
      ou: 'GrcOrg',
      twakeDepartmentPath: 'GrcOrg',
    });
    await server.ldap.add(memberDn, {
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid: MEMBER,
      cn: MEMBER,
      sn: 'Cascade',
      givenName: 'Test',
      displayName: `Test ${MEMBER}`,
      mail: `${MEMBER}@example.com`,
      twakeDepartmentLink: orgDn,
      twakeDepartmentPath: 'GrcOrg',
    });
    await server.ldap.add(groupDn(INNER), group(INNER));
    await server.ldap.add(
      groupDn(OUTER),
      group(OUTER, { member: [memberDn, groupDn(INNER)] })
    );
    await server.ldap.add(
      groupDn(OWNED),
      group(OWNED, { owner: [groupDn(INNER)] })
    );
    await server.ldap.add(groupDn(TAKEN), group(TAKEN));
  });

  const rename = (body: object): supertest.Test =>
    request
      .post(`/api/v1/ldap/groups/${INNER}/rename`)
      .set('Accept', 'application/json')
      .send(body);

  it('rewrites the groups holding it as a member or an owner', async () => {
    const res = await rename({ newId: RENAMED });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body).to.include({
      success: true,
      dn: groupDn(RENAMED),
      referencesUpdated: 2,
    });
    expect(await exists(groupDn(RENAMED))).to.equal(true);
    const members = await values(groupDn(OUTER), 'member');
    expect(members).to.include(groupDn(RENAMED).toLowerCase());
    expect(members).to.not.include(groupDn(INNER).toLowerCase());
    expect(await values(groupDn(OWNED), 'owner')).to.deep.equal([
      groupDn(RENAMED).toLowerCase(),
    ]);
  });

  it('still takes newCn', async () => {
    const res = await rename({ newCn: RENAMED });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.referencesUpdated).to.equal(2);
  });

  it('finishes, on the same request, a rewrite left undone', async () => {
    // The rename happened, the references did not follow. Written back by
    // hand: the test directory's `refint` overlay would otherwise follow it.
    await server.ldap.rename(groupDn(INNER), groupDn(RENAMED));
    // `refint`, when the directory runs it, follows the rename after
    // answering it: wait for it, so it does not undo what is written back
    const inner = groupDn(INNER).toLowerCase();
    for (let i = 0; i < 20; i++) {
      const members = await values(groupDn(OUTER), 'member');
      const owners = await values(groupDn(OWNED), 'owner');
      if (!members.includes(inner) && !owners.includes(inner)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await server.ldap.modify(groupDn(OUTER), {
      replace: { member: [memberDn, groupDn(INNER)] },
    });
    await server.ldap.modify(groupDn(OWNED), {
      replace: { owner: [groupDn(INNER)] },
    });
    const res = await rename({ newId: RENAMED });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.referencesUpdated).to.equal(2);
    expect(await values(groupDn(OUTER), 'member')).to.include(
      groupDn(RENAMED).toLowerCase()
    );
    expect(await values(groupDn(OWNED), 'owner')).to.deep.equal([
      groupDn(RENAMED).toLowerCase(),
    ]);
    // And once more: nothing left, still a 200
    const again = await rename({ newId: RENAMED });
    expect(again.status).to.equal(200);
    expect(again.body.referencesUpdated).to.equal(0);
  });

  it('changes only the case of a name, once, references kept (#1034)', async () => {
    const respelled = INNER.toUpperCase();
    let renames = 0;
    const count = (): void => void renames++;
    server.hookBus.subscribe('ldaprenamedone', count);
    try {
      // The second request is a retry of the first: it writes nothing
      for (const wanted of [1, 1]) {
        const res = await rename({ newId: respelled });
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(res.body).to.deep.equal({
          success: true,
          dn: groupDn(respelled),
          referencesUpdated: 0,
        });
        await server.hookBus.settled();
        expect(renames).to.equal(wanted);
        const { searchEntries } = (await server.ldap.search(
          { paged: false, scope: 'base', attributes: ['cn', 'member'] },
          groupDn(INNER)
        )) as SearchResult;
        expect(searchEntries[0]).to.deep.include({
          dn: groupDn(respelled),
          cn: respelled,
          member: memberDn,
        });
      }
    } finally {
      server.hookBus.unsubscribe('ldaprenamedone', count);
    }
    // `refint` respells the references once it has answered
    await new Promise(resolve => setTimeout(resolve, 300));
    server.ldap.invalidateCache(groupBranch);
    expect(await values(groupDn(OUTER), 'member')).to.have.members([
      memberDn.toLowerCase(),
      groupDn(INNER).toLowerCase(),
    ]);
    expect(await values(groupDn(OWNED), 'owner')).to.deep.equal([
      groupDn(INNER).toLowerCase(),
    ]);
  });

  it('takes no retry for a group renamed under another parent', async () => {
    await server.ldap.rename(groupDn(INNER), groupDn(RENAMED));
    const res = await rename({
      newId: `cn=${RENAMED},ou=elsewhere,${groupBranch}`,
    });
    expect(res.status).to.be.oneOf([400, 404]);
  });

  it('refuses a name already taken', async () => {
    const res = await rename({ newId: TAKEN });
    expect(res.status).to.equal(409);
    expect(await exists(groupDn(INNER))).to.equal(true);
  });

  it('refuses a body naming no new name, or two', async () => {
    expect((await rename({})).status).to.equal(400);
    expect((await rename({ newId: RENAMED, newCn: TAKEN })).status).to.equal(
      400
    );
  });

  it('answers 404 for a group that is not there', async () => {
    const res = await request
      .post(`/api/v1/ldap/groups/grc.nowhere/rename`)
      .set('Accept', 'application/json')
      .send({ newId: 'grc.elsewhere' });
    expect(res.status).to.equal(404);
  });
});
