/**
 * A type answers under its OID and each of its names: an attribute a listing
 * hides stays hidden whichever one the schema, the client or the directory
 * uses. Most cases read the directory; those named "stubbed" replace the
 * read, for answers OpenLDAP does not give (it always answers the first name
 * of the type).
 */
import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import type LdapFlat from '../../../src/abstract/ldapFlat';
import type { SchemaAttribute, Schema } from '../../../src/config/schema';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import { parseSchema, SchemaIndex } from '../../../src/lib/ldapSchema';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

type Entries = Record<string, Record<string, unknown>>;

describe('Listings hide attributes by type', function () {
  let server: DM;
  let groups: LdapGroups;
  let users: LdapFlat;
  let request: ReturnType<typeof supertest>;
  let shipped: Schema;
  const name = 'hiddentype.one';
  const added = 'hiddentype.added';
  let groupEntryDn: string;
  let userDn: string;
  let orgDn: string;

  /** The users schema, hiding these names instead of declaring them. */
  const hiding = (...hidden: string[]): Schema => {
    const attributes: Record<string, SchemaAttribute> = {
      ...shipped.attributes,
    };
    delete attributes.sn;
    for (const attribute of hidden)
      attributes[attribute] = {
        type: 'string',
        neverReturn: true,
      } as SchemaAttribute;
    return { ...shipped, attributes };
  };

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS, 'DM_LDAP_TOP_ORGANIZATION']);
  });

  before(async () => {
    server = new DM();
    await server.ready;
    server.config.ldap_flat_schema = ['./static/schemas/twake/users.json'];
    server.config.group_schema = '';
    const flat = new LdapFlatGeneric(server);
    groups = new LdapGroups(server);
    await server.registerPlugin('ldapFlatGeneric', flat);
    await server.registerPlugin('ldapGroups', groups);
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    server.setupErrorMiddleware();
    request = supertest(server.app);
    users = flat.instances.find(i => i.pluralName === 'users')!;
    shipped = users.schema!;
    users.schema = hiding('surname', 'localityName');

    orgDn = `ou=${name},${process.env.DM_LDAP_TOP_ORGANIZATION}`;
    groupEntryDn = `cn=${name},${groups.base}`;
    userDn = `uid=${name},${users.base}`;
    await server.ldap.add(orgDn, {
      objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
      ou: name,
      l: 'HiddenPlace',
      twakeDepartmentPath: name,
    });
    await server.ldap.add(groupEntryDn, {
      objectClass: ['top', 'inetOrgPerson'],
      cn: name,
      sn: 'HiddenSurname',
    });
    await server.ldap.add(userDn, {
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid: name,
      cn: name,
      sn: 'HiddenSurname',
      twakeDepartmentLink: orgDn,
      twakeDepartmentPath: name,
    });
  });

  after(async () => {
    if (!server) return;
    for (const dn of [
      groupEntryDn,
      userDn,
      `uid=${added},${users.base}`,
      orgDn,
    ])
      await server.ldap.delete(dn).catch(() => undefined);
  });

  const get = (
    path: string,
    query: Record<string, string> = {}
  ): supertest.Test =>
    request
      .get(`/api/v1/ldap/${path}`)
      .query(query)
      .set('Accept', 'application/json');

  /** Run `test` while the directory schema cannot be read, nor was before. */
  const withoutSchema = async (test: () => Promise<void>): Promise<void> => {
    const schema = (
      server.ldap as unknown as {
        schema: {
          schemaCache?: unknown;
          lastIndex?: unknown;
          schemaIndex?: unknown;
        };
      }
    ).schema;
    const { schemaCache, lastIndex } = schema;
    schema.schemaCache = schema.lastIndex = undefined;
    schema.schemaIndex = async () => {
      throw new Error('subschema unreadable');
    };
    try {
      await test();
    } finally {
      delete schema.schemaIndex;
      Object.assign(schema, { schemaCache, lastIndex });
    }
  };

  /** Run `test` while the lists answer one entry holding `attributes`. */
  const withAnswer = async (
    attributes: Record<string, unknown>,
    test: () => Promise<void>
  ): Promise<void> => {
    const entries: Entries = {
      [name]: { dn: 'cn=x,dc=example,dc=com', cn: name, ...attributes },
    };
    const lists = [
      [groups, 'listGroupsLimited'],
      [users, 'listEntriesLimited'],
    ] as unknown as [Record<string, unknown>, string][];
    for (const [plugin, method] of lists)
      plugin[method] = async () => ({ entries, truncated: false });
    try {
      await test();
    } finally {
      for (const [plugin, method] of lists) delete plugin[method];
    }
  };

  describe('declared under another name than the one answered', () => {
    const cases: [string, () => string, Record<string, string>, string][] = [
      ['the flat list', () => 'users', { ids: name }, 'HiddenSurname'],
      [
        'the flat list, asked for it',
        () => 'users',
        { ids: name, attributes: 'uid,sn' },
        'HiddenSurname',
      ],
      [
        'the flat list, asked for its OID',
        () => 'users',
        { ids: name, attributes: 'uid,2.5.4.4' },
        'HiddenSurname',
      ],
      ['a flat entry', () => `users/${name}`, {}, 'HiddenSurname'],
      [
        'the group list',
        () => 'groups',
        { ids: name, attributes: 'cn,surname' },
        'HiddenSurname',
      ],
      [
        'an organization',
        () => `organizations/${encodeURIComponent(orgDn)}`,
        {},
        'HiddenPlace',
      ],
      [
        'the subnodes of an organization',
        () => `organizations/${encodeURIComponent(orgDn)}/subnodes`,
        {},
        'HiddenSurname',
      ],
      [
        'the search in its subnodes',
        () => `organizations/${encodeURIComponent(orgDn)}/subnodes/search`,
        { q: name },
        'HiddenSurname',
      ],
      [
        'the search in its tree',
        () => `organizations/${encodeURIComponent(orgDn)}/search`,
        { q: name },
        'HiddenPlace',
      ],
    ];
    for (const [what, path, query, secret] of cases)
      it(`should leave it out of ${what}`, async () => {
        const res = await get(path(), query);
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        const body = JSON.stringify(res.body);
        expect(body).to.include(name);
        expect(body).to.not.include(secret);
      });

    it('should not find an entry of an organization by it', async () => {
      const search = `organizations/${encodeURIComponent(orgDn)}/subnodes/search`;
      const found = await get(search, { q: name });
      expect(JSON.stringify(found.body)).to.include(userDn);
      const res = await get(search, { q: 'HiddenSur' });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body).to.deep.equal([]);
    });

    it('should not find an organization by it', async () => {
      const parent = encodeURIComponent(process.env.DM_LDAP_TOP_ORGANIZATION!);
      const searches = [
        `organizations/${parent}/subnodes/search`,
        `organizations/${parent}/search`,
      ];
      for (const search of searches) {
        const found = await get(search, { q: name });
        expect(JSON.stringify(found.body), search).to.include(orgDn);
      }
      users.schema = hiding('organizationalUnitName', 'twakeDepartmentPath');
      try {
        for (const search of searches) {
          const res = await get(search, { q: name });
          expect(res.status, JSON.stringify(res.body)).to.equal(200);
          expect(JSON.stringify(res.body), search).to.not.include(orgDn);
        }
      } finally {
        users.schema = hiding('surname', 'localityName');
      }
    });

    it('should leave it out of a group', async () => {
      const cn = 'hiddentype.group';
      await groups.addGroup(cn, [], { o: 'HiddenOrganization' });
      users.schema = hiding('organizationName');
      try {
        const res = await get(`groups/${cn}`);
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(res.body.cn).to.equal(cn);
        expect(JSON.stringify(res.body)).to.not.include('HiddenOrganization');
      } finally {
        users.schema = hiding('surname', 'localityName');
        await groups.deleteGroup(cn);
      }
    });

    it('should leave it out of the top organization', async () => {
      users.schema = hiding('organizationalUnitName');
      try {
        const res = await get('organizations/top');
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(res.body).to.have.property('dn');
        expect(res.body).to.not.have.property('ou');
      } finally {
        users.schema = hiding('surname', 'localityName');
      }
    });

    it('should leave it out of the answer to a flat creation', async () => {
      users.schema = {
        strict: false,
        attributes: {
          uid: { type: 'string' },
          userid: { type: 'string', neverReturn: true },
        },
      };
      try {
        const res = await request
          .post('/api/v1/ldap/users')
          .set('Accept', 'application/json')
          .send({
            uid: added,
            cn: added,
            sn: added,
            twakeDepartmentLink: orgDn,
            twakeDepartmentPath: name,
          });
        expect(res.status, JSON.stringify(res.body)).to.be.oneOf([200, 201]);
        expect(res.body).to.have.property('dn');
        expect(res.body).to.not.have.property('uid');
      } finally {
        users.schema = hiding('surname', 'localityName');
      }
    });
  });

  for (const resource of ['groups', 'users'])
    describe(`${resource}, stubbed answers`, () => {
      it('should hide every name and form of the type', () =>
        withAnswer(
          {
            sn: 'HIDDEN',
            SurName: 'HIDDEN',
            '2.5.4.4': 'HIDDEN',
            'OID.2.5.4.4': 'HIDDEN',
            'sn;lang-fr': 'HIDDEN',
            'oid.2.5.4.35': 'HIDDEN',
          },
          async () => {
            const res = await get(resource, { attributes: 'cn,2.5.4.4' });
            expect(res.status, JSON.stringify(res.body)).to.equal(200);
            expect(res.body[name]).to.deep.equal({
              dn: 'cn=x,dc=example,dc=com',
              cn: name,
            });
          }
        ));

      it('should not hide its supertype nor its siblings', () =>
        withAnswer({ name: 'shown', givenName: 'shown' }, async () => {
          const res = await get(resource);
          expect(res.status, JSON.stringify(res.body)).to.equal(200);
          expect(res.body[name]).to.include({
            name: 'shown',
            givenName: 'shown',
          });
        }));
    });

  describe('when the directory schema cannot be read', () => {
    it('should refuse a list of named attributes', () =>
      withoutSchema(async () => {
        for (const resource of ['groups', 'users']) {
          const res = await get(resource, { attributes: 'cn' });
          expect(res.status, JSON.stringify(res.body)).to.equal(503);
        }
      }));

    it('should refuse it too when the schema lists no attribute types', async () => {
      const ldap = server.ldap as { schemaIndex?: unknown };
      ldap.schemaIndex = async () => new SchemaIndex(parseSchema({}));
      try {
        for (const resource of ['groups', 'users']) {
          const res = await get(resource, { attributes: 'cn,sn' });
          expect(res.status, JSON.stringify(res.body)).to.equal(503);
        }
      } finally {
        delete ldap.schemaIndex;
      }
    });

    it('should still answer, hiding the declared names, and warn once', () =>
      withoutSchema(async () => {
        const warnings: string[] = [];
        const { warn } = server.logger;
        server.logger.warn = ((message: string) => {
          warnings.push(message);
          return server.logger;
        }) as typeof warn;
        try {
          for (const path of [
            'groups',
            'groups',
            `groups/${encodeURIComponent(`cn=nobody,${groups.base}`)}`,
            'users',
            `users/${name}`,
            'organizations/top',
            `organizations/${encodeURIComponent(orgDn)}/subnodes`,
          ]) {
            const res = await get(path);
            expect(res.status, `${path} ${JSON.stringify(res.body)}`).to.equal(
              path.includes('nobody') ? 404 : 200
            );
          }
          await withAnswer({ surname: 'HIDDEN' }, async () => {
            const res = await get('groups');
            expect(res.body[name]).to.not.have.property('surname');
          });
        } finally {
          server.logger.warn = warn;
        }
        expect(
          warnings.filter(w => /hidden.*by name only/.test(w))
        ).to.have.length(3);
      }));

    it('should keep the types of the last schema read', async () => {
      const ldap = server.ldap as { schemaIndex?: unknown };
      await server.ldap.schemaIndex();
      ldap.schemaIndex = async () => {
        throw new Error('subschema unreadable');
      };
      try {
        const res = await get(`users/${name}`);
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(JSON.stringify(res.body)).to.not.include('HiddenSurname');
      } finally {
        delete ldap.schemaIndex;
      }
    });
  });
});
