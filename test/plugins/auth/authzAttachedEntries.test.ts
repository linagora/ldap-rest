/**
 * An account is governed by the organization it is attached to, not by the
 * branch it is stored in.
 *
 * Every account of a directory lives in the same `ou=users`, so a branch
 * check on its parent says the same thing about all of them: either every
 * administrator reaches every account, or none does. Neither is what a local
 * administrator is. What tells them apart is `twakeDepartmentLink`, so that
 * is what read filtering and write checks go by.
 *
 * Entries attached to nothing — an organization, a nomenclature value — keep
 * being judged on their parent, and stay visible to any administrator: they
 * are the reference data every console reads.
 *
 * The case the change could plausibly break is the one about the cache:
 * filtering runs after it, so what one caller may not see must never reach
 * the next from there. Two administrators reading the same entry in a row is
 * exactly the shape that would expose it.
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
import AuthzPerBranch from '../../../src/plugins/auth/authzPerBranch';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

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

describe('Authorization by attachment', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let base: string;
  let userBranch: string;
  let orgA: string;
  let orgB: string;
  const ADMIN_A = 'attach.admin.a';
  const ADMIN_B = 'attach.admin.b';
  const ADMIN_C = 'attach.admin.c';
  const IN_A = 'attach.user.a';
  const IN_B = 'attach.user.b';
  const LOOSE = 'attach.user.loose';
  let previousConfig: string | undefined;
  let previousTtl: string | undefined;
  let previousFilter: string | undefined;
  let previousCacheTtl: string | undefined;
  let authz: AuthzPerBranch;

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  before(async function () {
    this.timeout(20000);
    base = process.env.DM_LDAP_BASE as string;
    userBranch = `ou=users,${base}`;
    orgA = `ou=AttachOrgA,${base}`;
    orgB = `ou=AttachOrgB,${base}`;

    // The whole point of this file, and off by default: see
    // `authz_filter_attached_entries`.
    // The cache holds base-scope, unpaginated reads only, and is off by
    // default. Without it the case below cannot fail for the reason it names.
    previousCacheTtl = process.env.DM_LDAP_CACHE_TTL;
    process.env.DM_LDAP_CACHE_TTL = '60';
    previousFilter = process.env.DM_AUTHZ_FILTER_ATTACHED_ENTRIES;
    process.env.DM_AUTHZ_FILTER_ATTACHED_ENTRIES = 'true';
    previousConfig = process.env.DM_AUTHZ_PER_BRANCH_CONFIG;
    previousTtl = process.env.DM_AUTHZ_PER_BRANCH_CACHE_TTL;
    process.env.DM_AUTHZ_PER_BRANCH_CONFIG = JSON.stringify({
      default: { read: false, write: false, delete: false },
      users: {
        [ADMIN_A]: { [orgA]: { read: true, write: true, delete: true } },
        [ADMIN_B]: { [orgB]: { read: true, write: true, delete: true } },
        // A grant written the way a hand-written one often is, with a space
        // after each comma: the branch is the same one, spelled differently.
        [ADMIN_C]: {
          [`ou=AttachOrgA, ${base}`]: {
            read: true,
            write: false,
            delete: false,
          },
        },
      },
      groups: {},
    });
    process.env.DM_AUTHZ_PER_BRANCH_CACHE_TTL = '60';

    server = new DM();
    await server.ready;
    server.config.ldap_flat_schema = ['./static/schemas/twake/users.json'];

    for (const [dn, ou] of [
      [orgA, 'AttachOrgA'],
      [orgB, 'AttachOrgB'],
    ] as [string, string][])
      await server.ldap
        .add(dn, {
          objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
          ou,
          twakeDepartmentPath: ou,
        })
        .catch(() => undefined);

    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    authz = new AuthzPerBranch(server);
    await server.registerPlugin('authzPerBranch', authz);
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    server.setupErrorMiddleware();
    request = supertest(server.app);

    const account = (
      uid: string,
      org: string | null,
      num: string
    ): AttributesList => ({
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid,
      cn: uid,
      sn: 'Attach',
      givenName: 'Test',
      displayName: 'Test Attach',
      mail: `${uid}@example.com`,
      employeeNumber: num,
      ...(org
        ? { twakeDepartmentLink: org, twakeDepartmentPath: 'AttachOrg' }
        : {}),
      twakeAccountStatus: `cn=active,ou=twakeAccountStatus,ou=nomenclature,${base}`,
      twakeDeliveryMode: [
        `cn=normal,ou=twakeDeliveryMode,ou=nomenclature,${base}`,
      ],
    });

    for (const [uid, org, num] of [
      [IN_A, orgA, 'ATT00001'],
      [IN_B, orgB, 'ATT00002'],
      [LOOSE, null, 'ATT00003'],
    ] as [string, string | null, string][]) {
      await server.ldap
        .delete(`uid=${uid},${userBranch}`)
        .catch(() => undefined);
      await server.ldap.add(`uid=${uid},${userBranch}`, account(uid, org, num));
    }
  });

  after(async () => {
    for (const uid of [IN_A, IN_B, LOOSE])
      await server.ldap
        .delete(`uid=${uid},${userBranch}`)
        .catch(() => undefined);
    for (const dn of [orgA, orgB])
      await server.ldap.delete(dn).catch(() => undefined);
    if (previousConfig === undefined)
      delete process.env.DM_AUTHZ_PER_BRANCH_CONFIG;
    else process.env.DM_AUTHZ_PER_BRANCH_CONFIG = previousConfig;
    if (previousTtl === undefined)
      delete process.env.DM_AUTHZ_PER_BRANCH_CACHE_TTL;
    else process.env.DM_AUTHZ_PER_BRANCH_CACHE_TTL = previousTtl;
    if (previousFilter === undefined)
      delete process.env.DM_AUTHZ_FILTER_ATTACHED_ENTRIES;
    else process.env.DM_AUTHZ_FILTER_ATTACHED_ENTRIES = previousFilter;
    if (previousCacheTtl === undefined) delete process.env.DM_LDAP_CACHE_TTL;
    else process.env.DM_LDAP_CACHE_TTL = previousCacheTtl;
  });

  const list = async (who: string): Promise<Record<string, unknown>> => {
    const res = await request
      .get('/api/v1/ldap/users')
      .set('X-Test-User', who)
      .set('Accept', 'application/json');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    return res.body as Record<string, unknown>;
  };

  it('should show an administrator the accounts attached to their branch', async () => {
    const seen = await list(ADMIN_A);
    expect(Object.keys(seen)).to.include(IN_A);
  });

  it('should hide the accounts attached elsewhere', async () => {
    const seen = await list(ADMIN_A);
    expect(Object.keys(seen)).not.to.include(IN_B);
  });

  it('should leave an unattached entry visible to every administrator', async () => {
    for (const who of [ADMIN_A, ADMIN_B]) {
      const seen = await list(who);
      expect(Object.keys(seen), who).to.include(LOOSE);
    }
  });

  it('should not serve one administrator what another was allowed to see', async () => {
    // The listing is paginated and never cached, so it cannot exercise this.
    // A single-entry read is base-scope and unpaginated, which is exactly
    // what the cache holds: A reads an entry of their branch, B asks for the
    // same DN, and the answer must be B's own — not A's, served from the
    // cache. A reads it again afterwards, to show the cache was not emptied
    // on B's behalf either.
    const read = async (who: string): Promise<number> =>
      (
        await request
          .get(`/api/v1/ldap/users/${IN_A}`)
          .set('X-Test-User', who)
          .set('Accept', 'application/json')
      ).status;

    expect(await read(ADMIN_A), 'A reads their own').to.equal(200);
    expect(
      await read(ADMIN_B),
      'B must not get it from the cache'
    ).to.not.equal(200);
    expect(await read(ADMIN_A), 'A still reads their own').to.equal(200);
  });

  it('should show each administrator their own accounts in a listing', async () => {
    const a = Object.keys(await list(ADMIN_A));
    const b = Object.keys(await list(ADMIN_B));
    expect(a).to.include(IN_A);
    expect(a).not.to.include(IN_B);
    expect(b).to.include(IN_B);
    expect(b).not.to.include(IN_A);
  });

  it('should still filter when the caller asks for a narrow projection', async () => {
    // "Ask only for the fields you display" is the normal client shape, and
    // what SCIM does. An entry that came back without its organization link
    // is indistinguishable from one attached to nothing, so the filter would
    // pass everything: the feature would be off exactly where it is wanted.
    const res = await request
      .get('/api/v1/ldap/users?attributes=uid,cn,mail')
      .set('X-Test-User', ADMIN_A)
      .set('Accept', 'application/json');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    const seen = res.body as Record<string, Record<string, unknown>>;
    expect(Object.keys(seen)).to.include(IN_A);
    expect(Object.keys(seen)).not.to.include(IN_B);
  });

  it('should read by identifier only the accounts the caller may see', async () => {
    const res = await request
      .get('/api/v1/ldap/users')
      .query({ ids: `${IN_A},${IN_B}`, attributes: 'uid,cn' })
      .set('X-Test-User', ADMIN_A)
      .set('Accept', 'application/json');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(Object.keys(res.body)).to.deep.equal([IN_A]);
  });

  it('should not hand back the link attribute nobody asked for', async () => {
    const res = await request
      .get('/api/v1/ldap/users?attributes=uid,cn,mail')
      .set('X-Test-User', ADMIN_A)
      .set('Accept', 'application/json');
    const seen = res.body as Record<string, Record<string, unknown>>;
    expect(seen[IN_A]).to.not.have.property('twakeDepartmentLink');
  });

  it('should match a branch spelled with spaces after its commas', async () => {
    // The grant above is orgA written `ou=AttachOrgA, <base>`. Compared as
    // text it is not the `ou=AttachOrgA,<base>` the directory answers with,
    // so the administrator holding that branch would be shown none of their
    // accounts — the failure `isDnInBranch` exists to prevent.
    const seen = await list(ADMIN_C);
    expect(Object.keys(seen)).to.include(IN_A);
    expect(Object.keys(seen)).not.to.include(IN_B);
  });

  it('should refuse to read one account attached to another branch', async () => {
    const res = await request
      .get(`/api/v1/ldap/users/${IN_B}`)
      .set('X-Test-User', ADMIN_A)
      .set('Accept', 'application/json');
    expect(res.status, JSON.stringify(res.body)).to.not.equal(200);
  });

  it('should refuse a deletion of an account attached to another branch', async () => {
    const res = await request
      .delete(`/api/v1/ldap/users/${IN_B}`)
      .set('X-Test-User', ADMIN_A)
      .set('Accept', 'application/json');
    expect(res.status, JSON.stringify(res.body)).to.equal(403);
    // The refusal has to be the entry still being there, not just the code.
    const still = (await server.ldap.search(
      { paged: false, scope: 'base', attributes: ['dn'] },
      `uid=${IN_B},${userBranch}`
    )) as SearchResult;
    expect(still.searchEntries.length).to.equal(1);
  });

  it('should filter a search that asks for the DN alone', async () => {
    // What SCIM does. The entry comes back carrying no attribute at all, so
    // nothing on it says where it is attached: the link has to be added to
    // the projection or the filter has nothing to judge.
    const seen = (await server.ldap.search(
      {
        paged: false,
        scope: 'sub',
        filter: `(uid=${IN_B})`,
        attributes: ['dn'],
      },
      userBranch,
      { user: ADMIN_A } as unknown as Parameters<typeof server.ldap.search>[2]
    )) as SearchResult;
    expect(seen.searchEntries.length).to.equal(0);
  });

  it('should filter a search asking for the operational attributes', async () => {
    // `+` is not `*`: it asks for the operational attributes, and the
    // organization link is a user attribute. A search for `+` alone comes
    // back without it, so treating `+` as "everything" left the entry
    // looking attached to nothing — visible, with its DN and its metadata.
    const seen = (await server.ldap.search(
      {
        paged: false,
        scope: 'sub',
        filter: `(uid=${IN_B})`,
        attributes: ['+'],
      },
      userBranch,
      { user: ADMIN_A } as unknown as Parameters<typeof server.ldap.search>[2]
    )) as SearchResult;
    expect(seen.searchEntries.length).to.equal(0);
  });

  it('should refuse a write on an account attached to another branch', async () => {
    const res = await request
      .put(`/api/v1/ldap/users/${IN_B}`)
      .set('X-Test-User', ADMIN_A)
      .type('json')
      .send({ replace: { description: 'reached across' } });
    expect(res.status, JSON.stringify(res.body)).to.equal(403);
  });

  it('should allow a write on an account attached to their own', async () => {
    const res = await request
      .put(`/api/v1/ldap/users/${IN_A}`)
      .set('X-Test-User', ADMIN_A)
      .type('json')
      .send({ replace: { description: 'own branch' } });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
  });

  describe('a page of entries sharing their links', () => {
    const all = { read: true, write: true, delete: true };
    let commaOrg: string;
    let narrowOrg: string;
    let previousAuthConfig: typeof authz.authConfig;

    before(async () => {
      // The entries below are handed to the hook, never written to the
      // directory; the organizations they link to are: a link naming
      // nothing is judged on the top organization
      commaOrg = `ou=Sales\\, East,${base}`;
      narrowOrg = `ou=Narrow,${orgA}`;
      for (const [dn, ou] of [
        [commaOrg, 'Sales, East'],
        [narrowOrg, 'Narrow'],
      ])
        await server.ldap
          .add(dn, { objectClass: ['top', 'organizationalUnit'], ou })
          .catch(() => undefined);
      previousAuthConfig = authz.authConfig;
      authz.authConfig = {
        default: { read: false, write: false, delete: false },
        users: {
          [ADMIN_A]: {
            [orgA]: all,
            [commaOrg]: all,
            [narrowOrg]: { read: false, write: false, delete: false },
          },
          [ADMIN_B]: { [orgB]: all },
        },
        groups: {},
      };
    });

    after(async () => {
      authz.authConfig = previousAuthConfig;
      for (const dn of [commaOrg, narrowOrg])
        await server.ldap.delete(dn).catch(() => undefined);
    });

    const filter = async (
      who: string,
      entries: AttributesList[]
    ): Promise<string[]> => {
      const [result] = await Promise.resolve(
        authz.hooks.ldapsearchfilter!([
          {
            searchEntries: entries.map(entry => ({ ...entry })),
            searchReferences: [],
          } as unknown as SearchResult,
          { user: who, headers: {} } as unknown as DmRequest,
          { scope: 'sub' },
        ])
      );
      return result.searchEntries.map(entry => String(entry.dn));
    };

    const linked = (name: string, link: string | string[]): AttributesList => ({
      dn: `uid=${name},${userBranch}`,
      objectClass: ['top', 'twakeAccount'],
      twakeDepartmentLink: link,
    });

    // Each link comes back several times, in several spellings, and the
    // escaped separator reads as a single RDN outside every branch.
    const page = (): AttributesList[] => [
      linked('out1', orgB),
      linked('in1', orgA),
      linked('out2', orgB),
      linked('in2', `ou=AttachOrgA, ${base}`),
      linked('in3', `OU=attachorga,${base.toUpperCase()}`),
      linked('in4', orgA),
      linked('out3', orgB),
      linked('in5', `ou=AttachOrgA, ${base}`),
      linked('comma1', `ou=Sales\\2C East,${base}`),
      linked('comma2', commaOrg),
      linked('comma3', `ou=sales\\2c east,${base}`),
      linked('escaped1', `ou=AttachOrgA\\2C${base}`),
      linked('escaped2', `ou=AttachOrgA\\2C${base}`),
      linked('narrow1', narrowOrg),
      linked('narrow2', narrowOrg),
      linked('both1', [orgB, orgA]),
      linked('both2', [orgB, `ou=AttachOrgA\\2C${base}`]),
      linked('both3', [orgB, orgA]),
    ];
    const dns = (...names: string[]): string[] =>
      names.map(name => `uid=${name},${userBranch}`);
    const shown = (): string[] =>
      dns(
        'in1',
        'in2',
        'in3',
        'in4',
        'in5',
        'comma1',
        'comma2',
        'comma3',
        'both1',
        'both3'
      );

    it('should show the entries attached to a held branch, whatever the spelling of the link', async () => {
      expect(await filter(ADMIN_A, page())).to.deep.equal(shown());
    });

    it('should judge an entry in a page as it judges it alone, in any order', async () => {
      const alone: string[] = [];
      for (const entry of page())
        alone.push(...(await filter(ADMIN_A, [entry])));
      expect(alone).to.deep.equal(shown());
      expect(await filter(ADMIN_A, page().reverse())).to.deep.equal(
        shown().reverse()
      );
    });

    it('should not carry a verdict from one caller to the next', async () => {
      expect(await filter(ADMIN_B, page())).to.deep.equal(
        dns('out1', 'out2', 'out3', 'both1', 'both2', 'both3')
      );
      expect(await filter(ADMIN_A, page())).to.deep.equal(shown());
    });

    it('should place each link value in the branches once per page', async () => {
      // Counts the walks over the caller's branches, one per value placed in
      // them: a page repeating a handful of links must not pay per entry.
      const original = authz.getAuthorizedBranches.bind(authz);
      let walks = 0;
      authz.getAuthorizedBranches = async (uid: string) => {
        const branches = await original(uid);
        return Object.assign([...branches], {
          some(...args: Parameters<string[]['some']>): boolean {
            walks++;
            return Array.prototype.some.apply(branches, args);
          },
        });
      };
      try {
        const entries = page();
        expect(await filter(ADMIN_A, entries)).to.deep.equal(shown());
        // Every value is asked: an entry linked to two stops at the first
        // that shows it, and each of them lists a hidden one first.
        const distinct = new Set(
          entries.flatMap(entry =>
            ([] as unknown[]).concat(entry.twakeDepartmentLink).map(String)
          )
        );
        expect(walks).to.equal(distinct.size);
      } finally {
        // Back to the prototype's method, not an own copy shadowing it
        Reflect.deleteProperty(authz, 'getAuthorizedBranches');
      }
    });

    it('should not show an account attached to an organization read outside the held branches', async () => {
      // The default lets every administrator read the organization's own
      // entry, which is judged by the rules alone; an account attached to it
      // is judged by the branches held, and none holds it.
      const top = server.config.ldap_top_organization as string;
      const shared = `ou=AttachShared,${top}`;
      const saved = authz.authConfig;
      authz.authConfig = {
        ...saved,
        default: { read: true, write: false, delete: false },
      };
      try {
        expect(
          await filter(ADMIN_A, [
            {
              dn: shared,
              objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
            },
            linked('attached', shared),
          ])
        ).to.deep.equal([shared]);
      } finally {
        authz.authConfig = saved;
      }
    });
  });
});
