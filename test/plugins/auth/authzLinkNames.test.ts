/**
 * An entry is judged by its organization link whatever name the directory
 * answers it under: LDAP lets a client ask an attribute in any case, by its
 * OID or by an alias, and some directories answer under the name asked.
 *
 * The other half: an attribute nothing here knows, an operational one the
 * directory leaves out of its schema or one the entry lacks, hides nothing.
 */
import { expect } from 'chai';
import type { Response } from 'express';
import type { SearchOptions } from 'ldapts';
import supertest from 'supertest';

import type { Role } from '../../../src/abstract/plugin';
import { DM } from '../../../src/bin';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import { parseSchema, SchemaIndex } from '../../../src/lib/ldapSchema';
import AuthzPerBranch from '../../../src/plugins/auth/authzPerBranch';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapRaw from '../../../src/plugins/ldap/raw';
import { skipIfMissingEnvVars } from '../../helpers/env';

class TestAuthPlugin extends AuthBase {
  name = 'testAuth';
  roles: Role[] = ['auth'] as const;
  authMethod(req: DmRequest, res: Response, next: () => void): void {
    req.user = String(req.headers['x-test-user']);
    next();
  }
}

const LINK = 'twakeDepartmentLink';
const LINK_OID = '1.3.6.1.4.1.10943.1.50.1.1';

describe('Organization link under another name', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let authz: AuthzPerBranch;
  let base: string;
  let userBranch: string;
  let groupBranch: string;
  let orgA: string;
  let orgB: string;
  let transit: string;
  const ADMIN = 'linknames.admin';
  const IN_A = 'linknames.user.a';
  const IN_B = 'linknames.user.b';
  const LOOSE = 'linknames.user.loose';
  const GROUP_A = 'linknames-group-a';
  const GROUP_B = 'linknames-group-b';
  const GROUP_LOOSE = 'linknames-group-loose';
  const saved: Record<string, string | undefined> = {};
  const created: string[] = [];

  const userDn = (uid: string): string => `uid=${uid},${userBranch}`;
  const groupDn = (cn: string): string => `cn=${cn},${groupBranch}`;

  before(function () {
    skipIfMissingEnvVars(this, [
      'DM_LDAP_DN',
      'DM_LDAP_PWD',
      'DM_LDAP_BASE',
      'DM_LDAP_TOP_ORGANIZATION',
    ]);
  });

  before(async function () {
    this.timeout(20000);
    const top = process.env.DM_LDAP_TOP_ORGANIZATION as string;
    base = process.env.DM_LDAP_BASE as string;
    userBranch = `ou=users,${base}`;
    orgA = `ou=LinkNamesA,${top}`;
    orgB = `ou=LinkNamesB,${top}`;
    transit = `ou=LinkNamesTransit,${top}`;
    const env: Record<string, string> = {
      DM_AUTHZ_FILTER_ATTACHED_ENTRIES: 'true',
      DM_AUTHZ_TRANSIT_BRANCH: transit,
      DM_LDAP_FLAT_SCHEMA: './static/schemas/twake/users.json',
      DM_AUTHZ_PER_BRANCH_CONFIG: JSON.stringify({
        default: { read: false, write: false, delete: false },
        users: {
          [ADMIN]: { [orgA]: { read: true, write: true, delete: true } },
        },
        groups: {},
      }),
    };
    for (const [name, value] of Object.entries(env)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }

    server = new DM();
    await server.ready;
    const groups = new LdapGroups(server);
    groupBranch = groups.base as string;

    const add = async (dn: string, entry: AttributesList): Promise<void> => {
      await server.ldap.delete(dn).catch(() => undefined);
      await server.ldap.add(dn, entry);
      created.unshift(dn);
    };
    for (const [dn, ou] of [
      [orgA, 'LinkNamesA'],
      [orgB, 'LinkNamesB'],
      [transit, 'LinkNamesTransit'],
    ])
      await add(dn, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou,
        twakeDepartmentPath: ou,
      });
    const attached = (org: string | null): AttributesList =>
      org ? { [LINK]: org, twakeDepartmentPath: 'LinkNames' } : {};
    for (const [uid, org] of [
      [IN_A, orgA],
      [IN_B, orgB],
      [LOOSE, null],
    ] as [string, string | null][])
      await add(userDn(uid), {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid,
        cn: uid,
        sn: 'LinkNames',
        mail: `${uid}@example.com`,
        ...attached(org),
      });
    for (const [cn, org] of [
      [GROUP_A, orgA],
      [GROUP_B, orgB],
      [GROUP_LOOSE, null],
    ] as [string, string | null][])
      await add(groupDn(cn), {
        objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
        cn,
        member: userDn(IN_A),
        ...attached(org),
      });

    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    authz = new AuthzPerBranch(server);
    await server.registerPlugin('authzPerBranch', authz);
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin('ldapGroups', groups);
    await server.registerPlugin('ldapRaw', new LdapRaw(server));
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  after(async () => {
    for (const dn of created)
      await server.ldap.delete(dn).catch(() => undefined);
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  /** Run `test` with `index` for the directory schema, or an unreadable one */
  const withSchema = async (
    index: SchemaIndex | undefined,
    test: () => Promise<void>
  ): Promise<void> => {
    const ldap = server.ldap as unknown as Record<string, unknown>;
    ldap.schemaIndex = () =>
      index ? Promise.resolve(index) : Promise.reject(new Error('unreadable'));
    ldap.lastSchemaIndex = () => index;
    try {
      await test();
    } finally {
      delete ldap.schemaIndex;
      delete ldap.lastSchemaIndex;
    }
  };
  const partialSchema = new SchemaIndex(
    parseSchema({
      objectClasses: [],
      attributeTypes: [],
      ldapSyntaxes: [],
      matchingRules: [],
    })
  );

  describe('a directory answering under the name asked', () => {
    /** What the filter leaves of `entries`, for a search asking `asked` */
    const filter = async (
      entries: AttributesList[],
      asked?: string[]
    ): Promise<AttributesList[]> => {
      const req = { user: ADMIN, headers: {} } as unknown as DmRequest;
      const [, opts] = await authz.hooks.ldapsearchrequest!([
        base,
        { scope: 'sub', attributes: asked } as SearchOptions,
        req,
      ]);
      const [result] = await authz.hooks.ldapsearchfilter!([
        {
          searchEntries: entries.map(entry => ({ ...entry })),
          searchReferences: [],
        } as unknown as SearchResult,
        req,
        opts,
      ]);
      return result.searchEntries;
    };
    const shown = async (
      entries: AttributesList[],
      asked?: string[]
    ): Promise<string[]> =>
      (await filter(entries, asked)).map(entry => String(entry.dn));

    const names = [
      LINK.toUpperCase(),
      LINK_OID,
      `OID.${LINK_OID}`,
      `${LINK};x-tag`,
      `${LINK_OID};x-tag`,
    ];
    for (const name of names)
      it(`judges an entry by its link named ${name}`, async () => {
        const page = [
          { dn: groupDn(GROUP_B), cn: GROUP_B, [name]: orgB },
          { dn: groupDn(GROUP_A), cn: GROUP_A, [name]: orgA },
          { dn: userDn(IN_B), uid: IN_B, [name]: [orgB] },
          { dn: groupDn(GROUP_LOOSE), cn: GROUP_LOOSE, [name]: [] },
        ];
        const expected = [groupDn(GROUP_A), groupDn(GROUP_LOOSE)];
        expect(await shown(page, ['cn', name])).to.deep.equal(expected);
        for (const index of [undefined, partialSchema])
          await withSchema(index, async () => {
            expect(await shown(page, ['cn', name])).to.deep.equal(expected);
          });
      });

    it('judges the values of every name the link comes under', async () => {
      expect(
        await shown([
          { dn: userDn('both'), [LINK]: [], [LINK_OID]: orgB },
          { dn: userDn('second'), [`${LINK};x-tag`]: orgB, [LINK_OID]: orgA },
        ])
      ).to.deep.equal([userDn('second')]);
    });

    it('answers the link under the names asked only', async () => {
      const entry = { dn: userDn(IN_A), uid: IN_A, [LINK_OID]: orgA };
      expect(await filter([entry], ['uid', LINK_OID])).to.deep.equal([entry]);
      const [other] = await filter(
        [{ dn: userDn(IN_A), uid: IN_A, [LINK.toLowerCase()]: orgA }],
        ['uid']
      );
      expect(other).to.deep.equal({ dn: userDn(IN_A), uid: IN_A });
    });

    it('tells an organization by its classes, whatever their name', async () => {
      for (const name of ['OBJECTCLASS', '2.5.4.0'])
        expect(
          await shown(
            [
              { dn: orgB, [name]: ['top', 'twakeDepartment'] },
              { dn: orgA, [name]: ['top', 'twakeDepartment'] },
            ],
            ['ou', name]
          ),
          name
        ).to.deep.equal([orgA]);
    });

    describe('when nothing tells the link from another attribute', () => {
      let previous: string | undefined;
      let search: typeof server.ldap.search;
      let reads: string[];
      let answer: (dn: string) => Promise<SearchResult>;

      // A name no schema gives, whatever another suite taught the process
      before(() => {
        previous = server.config.ldap_organization_link_attribute;
        server.config.ldap_organization_link_attribute = 'xLinkNames';
        search = server.ldap.search.bind(server.ldap);
        (server.ldap as unknown as Record<string, unknown>).search = (
          opts: SearchOptions,
          dn: string,
          req?: never
        ) => {
          if (opts.attributes?.[0] !== 'xLinkNames')
            return search(opts, dn, req);
          reads.push(dn);
          return answer(dn);
        };
      });
      beforeEach(() => {
        reads = [];
      });
      after(() => {
        Reflect.deleteProperty(server.ldap, 'search');
        server.config.ldap_organization_link_attribute = previous;
      });

      const page = (): AttributesList[] => [
        { dn: groupDn(GROUP_A), cn: GROUP_A, '1.2.3.4': orgA },
        { dn: groupDn(GROUP_B), cn: GROUP_B, '1.2.3.4': orgB },
        { dn: groupDn(GROUP_LOOSE), cn: GROUP_LOOSE, entryCSN: 'x' },
        { dn: userDn(LOOSE), uid: LOOSE, '1.2.3.4': [] },
      ];

      it('reads the link, and hides only what is attached elsewhere', async () => {
        const links: Record<string, string | string[]> = {
          [groupDn(GROUP_A)]: orgA,
          [groupDn(GROUP_B)]: orgB,
          [groupDn(GROUP_LOOSE)]: [],
        };
        answer = dn =>
          Promise.resolve({
            searchEntries: [{ dn, xLinkNames: links[dn] }],
            searchReferences: [],
          });
        expect(await shown(page())).to.deep.equal([
          groupDn(GROUP_A),
          groupDn(GROUP_LOOSE),
          userDn(LOOSE),
        ]);
        expect(reads).to.deep.equal(Object.keys(links));
      });

      it('does not answer what may be the link unless it was asked', async () => {
        answer = dn =>
          Promise.resolve({
            searchEntries: [{ dn, xLinkNames: orgA }],
            searchReferences: [],
          });
        const dn = groupDn(GROUP_A);
        const entry = { dn, cn: GROUP_A, '1.2.3.4': orgA };
        expect(await filter([entry], ['cn'])).to.deep.equal([
          { dn, cn: GROUP_A },
        ]);
        expect(await filter([entry], ['cn', '1.2.3.4'])).to.deep.equal([entry]);
        // `+` brings attributes the schema may not list
        expect(await filter([entry], ['cn', '+'])).to.deep.equal([entry]);
      });

      it('leaves out an entry removed meanwhile', async () => {
        answer = () =>
          Promise.reject(Object.assign(new Error('gone'), { code: 32 }));
        expect(await shown(page())).to.deep.equal([userDn(LOOSE)]);
      });

      it('answers an outage when the link cannot be read', async () => {
        answer = () => Promise.reject(new Error('down'));
        let status: number | undefined;
        try {
          await shown(page());
        } catch (err) {
          status = (err as { statusCode?: number }).statusCode;
        }
        expect(status).to.equal(503);
      });
    });
  });

  describe('the routes', () => {
    const projections = [
      undefined,
      '*',
      '+',
      '*,+',
      'cn',
      `cn,${LINK}`,
      `cn,${LINK.toUpperCase()}`,
      `cn,${LINK_OID}`,
      'cn,OBJECTCLASS',
      'cn,entryCSN,noSuchAttribute',
    ];
    const get = (path: string, query: object = {}) =>
      request
        .get(`/api/v1/ldap/${path}`)
        .query(query)
        .set('X-Test-User', ADMIN)
        .set('Accept', 'application/json');

    const judges = (named: boolean): void => {
      for (const attributes of projections)
        it(`raw search, attributes=${attributes}`, async () => {
          for (const [branch, filter, expected] of [
            [userBranch, '(uid=linknames.*)', [userDn(IN_A), userDn(LOOSE)]],
            [
              groupBranch,
              '(cn=linknames-*)',
              [groupDn(GROUP_A), groupDn(GROUP_LOOSE)],
            ],
          ] as [string, string, string[]][]) {
            const res = await get('raw/search', {
              base: branch,
              filter,
              ...(attributes ? { attributes } : {}),
            });
            expect(res.status, JSON.stringify(res.body)).to.equal(200);
            expect(
              (res.body.entries as { dn: string }[]).map(entry => entry.dn)
            ).to.have.members(expected);
          }
        });

      it('raw entry', async () => {
        for (const [dn, status] of [
          [userDn(IN_A), 200],
          [userDn(LOOSE), 200],
          [userDn(IN_B), 404],
          [groupDn(GROUP_A), 200],
          [groupDn(GROUP_LOOSE), 200],
          [groupDn(GROUP_B), 404],
        ] as [string, number][])
          expect(
            (await get(`raw/entry/${encodeURIComponent(dn)}`)).status,
            dn
          ).to.equal(status);
      });

      it('users and groups', async () => {
        for (const attributes of [
          undefined,
          // Refused by these routes without the schema (503)
          ...(named
            ? [`uid,cn,${LINK.toUpperCase()}`, 'uid,cn,noSuchAttribute']
            : []),
        ]) {
          const query = attributes ? { attributes } : {};
          const users = await get('users', query);
          expect(users.status, JSON.stringify(users.body)).to.equal(200);
          expect(users.body).to.include.keys(IN_A, LOOSE);
          expect(users.body).not.to.have.property(IN_B);
          const groups = await get('groups', query);
          expect(groups.status, JSON.stringify(groups.body)).to.equal(200);
          expect(groups.body).to.include.keys(GROUP_A, GROUP_LOOSE);
          expect(groups.body).not.to.have.property(GROUP_B);
        }
        for (const [path, status] of [
          [`users/${IN_A}`, 200],
          [`users/${LOOSE}`, 200],
          [`users/${IN_B}`, 404],
          [`groups/${GROUP_A}`, 200],
          [`groups/${GROUP_LOOSE}`, 200],
          [`groups/${GROUP_B}`, 404],
        ] as [string, number][])
          expect((await get(path)).status, path).to.equal(status);
      });
    };

    describe('with the directory schema', () => judges(true));

    for (const spelled of [LINK.toLowerCase(), LINK_OID])
      describe(`with the option spelling the link ${spelled}`, () => {
        let previous: string | undefined;
        before(() => {
          previous = server.config.ldap_organization_link_attribute;
          server.config.ldap_organization_link_attribute = spelled;
        });
        after(() => {
          server.config.ldap_organization_link_attribute = previous;
        });
        judges(true);
      });

    describe('with a schema listing no attribute type', () => {
      before(() => {
        const ldap = server.ldap as unknown as Record<string, unknown>;
        ldap.schemaIndex = () => Promise.resolve(partialSchema);
        ldap.lastSchemaIndex = () => partialSchema;
      });
      after(() => {
        const ldap = server.ldap as unknown as Record<string, unknown>;
        delete ldap.schemaIndex;
        delete ldap.lastSchemaIndex;
      });
      judges(false);
    });
  });

  describe('a write naming the link otherwise', () => {
    const req = { user: ADMIN, headers: {} } as unknown as DmRequest;
    const status = async (run: Promise<unknown>): Promise<number | 'ok'> => {
      try {
        await run;
        return 'ok';
      } catch (err) {
        return (err as { statusCode?: number }).statusCode ?? 500;
      }
    };
    const stored = async (uid: string): Promise<unknown> =>
      (
        (await server.ldap.search(
          { paged: false, scope: 'base', attributes: [LINK] },
          userDn(uid)
        )) as SearchResult
      ).searchEntries[0][LINK];

    for (const name of [LINK.toUpperCase(), LINK_OID, `OID.${LINK_OID}`])
      it(`is judged as a move: ${name}`, async () => {
        expect(
          await status(
            server.ldap.modify(userDn(IN_A), { replace: { [name]: orgB } }, req)
          )
        ).to.equal(403);
        expect(await stored(IN_A)).to.equal(orgA);
      });

    it('is refused by an OID the schema does not give', async () => {
      const inner = (
        server.ldap as unknown as { schema: Record<string, unknown> }
      ).schema;
      inner.schemaIndex = () => Promise.resolve(partialSchema);
      try {
        expect(
          await status(
            server.ldap.modify(
              userDn(IN_A),
              { replace: { [LINK_OID]: orgB } },
              req
            )
          )
        ).to.be.oneOf([400, 403]);
      } finally {
        delete inner.schemaIndex;
      }
      expect(await stored(IN_A)).to.equal(orgA);
    });

    it('claims nothing when the option spells the link its own way', async () => {
      // OpenLDAP answers `twakeDepartmentLink` whatever it is asked
      const previous = server.config.ldap_organization_link_attribute;
      server.config.ldap_organization_link_attribute = LINK.toLowerCase();
      try {
        expect(
          await status(
            server.ldap.modify(userDn(IN_B), { replace: { [LINK]: orgA } }, req)
          )
        ).to.equal(403);
      } finally {
        server.config.ldap_organization_link_attribute = previous;
      }
      expect(await stored(IN_B)).to.equal(orgB);
    });
  });
});
