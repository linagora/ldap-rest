/**
 * An organization DN read in an entry — its link, the addressee of its
 * hand-over — grants nothing once it names no entry: what it governs is
 * judged on the top organization. With `core/ldap/enterpriseRules`, a
 * move takes the hand-overs addressed to the moved organization along.
 *
 * The tree: World (G) > Europe (A) > Industry (B) > RD, and
 * World > Americas > North (C).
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
import type { TransitHandOver } from '../../../src/hooks';
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import LdapDepartmentSync from '../../../src/plugins/ldap/departmentSync';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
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

const TARGET = 'twakeTransitTarget';
// A string attribute the test schema allows on accounts
const ORIGIN = 'departmentNumber';
const LINK = 'twakeDepartmentLink';
const tag = `stand${Date.now()}`;
const G = `${tag}.world`;
const A = `${tag}.europe`;
const B = `${tag}.industry`;
const C = `${tag}.north`;
const HANDED = `${tag}.handed`;
const ORPHAN = `${tag}.orphan`;
const GHOST = `${tag}.ghost`;
const LEFT = `${tag}.left`;
const admins = [G, A, B, C];
const accounts = [HANDED, ORPHAN, GHOST, LEFT];

const as = (uid: string): Record<string, string> => ({
  'X-Test-User': uid,
  Accept: 'application/json',
});

describe('Authorization on an organization DN that names nothing', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let userBranch: string;
  let world: string;
  let europe: string;
  let industry: string;
  let rd: string;
  let americas: string;
  let north: string;
  let gone: string;
  let transit: string;
  const saved: Record<string, string | undefined> = {};

  let announced: TransitHandOver[] = [];
  const listen = (handOver: TransitHandOver): void => {
    announced.push(handOver);
  };
  const dnOf = (uid: string): string => `uid=${uid},${userBranch}`;
  const stored = async (dn: string, attr: string): Promise<string[]> => {
    const res = (await server.ldap.search(
      { paged: false, scope: 'base', attributes: [attr] },
      dn
    )) as SearchResult;
    const value = res.searchEntries[0]?.[attr];
    if (value === undefined) return [];
    return (Array.isArray(value) ? value : [value]).map(String);
  };
  const move = (
    uid: string,
    caller: string,
    body: Record<string, string>
  ): supertest.Test =>
    request.post(`/api/v1/ldap/users/${uid}/move`).set(as(caller)).send(body);

  const organizations = (): [string, string, string[]][] => [
    [world, `${tag}World`, [G]],
    [europe, `${tag}Europe`, [A]],
    [industry, `${tag}Industry`, [B]],
    [rd, `${tag}RD`, []],
    [gone, `${tag}Gone`, []],
    [americas, `${tag}Americas`, []],
    [north, `${tag}North`, [C]],
    [transit, `${tag}Transit`, []],
  ];

  before(function () {
    skipIfMissingEnvVars(this, [
      'DM_LDAP_DN',
      'DM_LDAP_PWD',
      'DM_LDAP_BASE',
      'DM_LDAP_TOP_ORGANIZATION',
    ]);
  });

  before(async function () {
    this.timeout(30000);
    const top = process.env.DM_LDAP_TOP_ORGANIZATION as string;
    userBranch = `ou=users,${process.env.DM_LDAP_BASE}`;
    world = `ou=${tag}World,${top}`;
    europe = `ou=${tag}Europe,${world}`;
    industry = `ou=${tag}Industry,${europe}`;
    rd = `ou=${tag}RD,${industry}`;
    gone = `ou=${tag}Gone,${europe}`;
    americas = `ou=${tag}Americas,${world}`;
    north = `ou=${tag}North,${americas}`;
    transit = `ou=${tag}Transit,${top}`;

    for (const [key, value] of Object.entries({
      DM_AUTHZ_TRANSIT_BRANCH: transit,
      DM_AUTHZ_TRANSIT_TARGET_ATTRIBUTE: TARGET,
      DM_AUTHZ_TRANSIT_ORIGIN_ATTRIBUTE: ORIGIN,
      DM_AUTHZ_TRANSIT_NOTE_ATTRIBUTE: 'twakeTransitNote',
      DM_LDAP_FLAT_SCHEMA: './static/schemas/twake/users.json',
    })) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }

    server = new DM();
    await server.ready;
    const groups = new LdapGroups(server);

    for (const [dn, ou, holders] of organizations()) {
      await server.ldap.add(dn, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou,
        twakeDepartmentPath: ou,
        ...(holders.length ? { twakeLocalAdminLink: holders.map(dnOf) } : {}),
      });
    }
    const account = (uid: string, org: string): AttributesList => ({
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid,
      cn: uid,
      sn: 'Standing',
      givenName: 'Test',
      displayName: 'Test Standing',
      mail: `${uid}@example.com`,
      [LINK]: org,
      twakeDepartmentPath: 'Standing',
    });
    for (const [uid, org] of [
      [G, world],
      [A, europe],
      [B, industry],
      [C, north],
      [HANDED, europe],
      [LEFT, industry],
      [ORPHAN, europe],
      // Linked to nothing, as a failed rewrite would leave it: written
      // before the plugins that would refuse it are loaded
      [GHOST, `ou=${tag}Ghost,${europe}`],
    ]) {
      await server.ldap.delete(dnOf(uid)).catch(() => undefined);
      await server.ldap.add(dnOf(uid), account(uid, org));
    }

    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    await server.registerPlugin('authzLinid1', new AuthzLinid1(server));
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin('ldapGroups', groups);
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    await server.registerPlugin(
      'ldapEnterpriseRules',
      new LdapEnterpriseRules(server)
    );
    await server.registerPlugin(
      'ldapDepartmentSync',
      new LdapDepartmentSync(server)
    );
    server.hookBus.subscribe('onTransitHandOver', listen);
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  after(async function () {
    this.timeout(15000);
    server?.hookBus.unsubscribe('onTransitHandOver', listen);
    for (const uid of [...admins, ...accounts])
      await server?.ldap.delete(dnOf(uid)).catch(() => undefined);
    // Leaves first, wherever the move put them
    const all = [
      `ou=${tag}RD,ou=${tag}Industry,${north}`,
      `ou=${tag}Industry,${north}`,
      ...organizations()
        .map(([dn]) => dn)
        .reverse(),
    ];
    for (const dn of all) await server?.ldap.delete(dn).catch(() => undefined);
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  it('takes a hand-over along when its organization moves', async function () {
    this.timeout(20000);
    const handed = await move(HANDED, A, {
      targetOrgDn: transit,
      transitTarget: rd,
    });
    expect(handed.status, JSON.stringify(handed.body)).to.equal(200);
    // Put in transit from Industry: its origin names Industry
    const left = await move(LEFT, B, { targetOrgDn: transit });
    expect(left.status, JSON.stringify(left.body)).to.equal(200);
    expect(await stored(dnOf(LEFT), ORIGIN)).to.deep.equal([industry]);
    await server.hookBus.settled();
    announced = [];

    const moved = await request
      .post(`/api/v1/ldap/organizations/${encodeURIComponent(industry)}/move`)
      .set(as(G))
      .type('json')
      .send({ targetOrgDn: north });
    expect(moved.status, JSON.stringify(moved.body)).to.equal(200);
    await server.hookBus.settled();

    const movedIndustry = `ou=${tag}Industry,${north}`;
    expect(
      (await stored(dnOf(HANDED), TARGET)).map(dn => dn.toLowerCase())
    ).to.deep.equal([`ou=${tag}RD,${movedIndustry}`.toLowerCase()]);
    expect(
      (await stored(dnOf(LEFT), ORIGIN)).map(dn => dn.toLowerCase())
    ).to.deep.equal([movedIndustry.toLowerCase()]);
    // The same organization, renamed: no new hand-over to tell
    expect(announced).to.deep.equal([]);

    // The former parent no longer claims it, its new administrators do
    const former = await move(HANDED, A, { targetOrgDn: europe });
    expect(former.status).to.equal(403);
    const claimed = await move(HANDED, B, { targetOrgDn: movedIndustry });
    expect(claimed.status, JSON.stringify(claimed.body)).to.equal(200);
  });

  it('leaves a hand-over to an organization gone to no one below the top', async () => {
    const handed = await move(ORPHAN, A, {
      targetOrgDn: transit,
      transitTarget: gone,
    });
    expect(handed.status, JSON.stringify(handed.body)).to.equal(200);
    await server.ldap.delete(gone);

    // Its DN sits under Europe and under World, whose administrators
    // would otherwise claim it
    for (const caller of [A, G]) {
      const res = await move(ORPHAN, caller, { targetOrgDn: europe });
      expect(res.status, caller).to.equal(403);
    }
    expect(await stored(dnOf(ORPHAN), LINK)).to.deep.equal([transit]);
  });

  it('judges an account linked to nothing on the top organization', async () => {
    const res = await request
      .put(`/api/v1/ldap/users/${GHOST}`)
      .set(as(A))
      .type('json')
      .send({ replace: { displayName: 'Taken' } });
    expect(res.status).to.equal(403);

    const list = await request.get('/api/v1/ldap/users').set(as(A));
    expect(list.status).to.equal(200);
    expect(JSON.stringify(list.body)).to.not.include(GHOST);
  });
});
