/**
 * The schema guards held on the flat routes and leaked on the others:
 *
 * - a `neverReturn` attribute came back from an organization's subnodes, which
 *   serve other entities' entries;
 * - a computed attribute could be deleted through the organizations and
 *   groups routes, which did not hand the `delete` keys to the guard;
 * - a computed attribute spelt in another case slipped past the guard, which
 *   looked names up verbatim though LDAP folds case.
 */
import { expect } from 'chai';
import supertest from 'supertest';
import type { SearchResult } from 'ldapts';

import { DM } from '../../../src/bin';
import DmPlugin from '../../../src/abstract/plugin';
import LdapFlat from '../../../src/abstract/ldapFlat';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import LdapGroups from '../../../src/plugins/ldap/groups';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import {
  assertClientMaySet,
  modifiedAttributeNames,
  schemaAttribute,
  type Schema,
} from '../../../src/config/schema';
import { parseSchema, SchemaIndex } from '../../../src/lib/ldapSchema';
import { SECRET_ATTRIBUTES } from '../../../src/lib/secretAttributes';
import type { BadRequestError } from '../../../src/lib/errors';
import {
  skipIfMissingEnvVars,
  LDAP_ENV_VARS_WITH_ORG,
} from '../../helpers/env';

describe('Schema guards on every route', function () {
  describe('attribute lookup', () => {
    const schema: Schema = {
      strict: false,
      attributes: {
        twakeDepartmentPath: { type: 'string', generated: true },
        memberOf: { type: 'array', readOnly: true },
        cn: { type: 'string' },
      },
    };

    it('should find an attribute whatever its case and options', () => {
      expect(schemaAttribute(schema, 'TWAKEDEPARTMENTPATH')?.[0]).to.equal(
        'twakeDepartmentPath'
      );
      expect(schemaAttribute(schema, 'memberof;x-opt')?.[0]).to.equal(
        'memberOf'
      );
      expect(schemaAttribute(schema, 'unknown')).to.be.undefined;
    });

    it('should refuse a computed attribute spelt in another case', () => {
      expect(() =>
        assertClientMaySet(schema, ['TWAKEDEPARTMENTPATH'])
      ).to.throw(/computed by the server/);
      expect(() => assertClientMaySet(schema, ['MEMBEROF'])).to.throw(
        /read-only/
      );
      expect(() => assertClientMaySet(schema, ['CN'])).to.not.throw();
    });

    it('tells a client which attribute was refused, and why', () => {
      const refusal = (names: string[]): unknown => {
        try {
          assertClientMaySet(schema, names);
        } catch (err) {
          return (err as BadRequestError).refusal;
        }
        throw new Error('accepted');
      };
      // Named as the schema declares it, whatever the spelling sent
      expect(refusal(['TWAKEDEPARTMENTPATH'])).to.deep.equal({
        code: 'generated',
        attribute: 'twakeDepartmentPath',
      });
      expect(refusal(['memberof;x-opt'])).to.deep.equal({
        code: 'readOnly',
        attribute: 'memberOf',
      });
    });

    it('should count deleted attributes, in both delete forms', () => {
      expect(
        modifiedAttributeNames({
          add: { a: 'x' },
          replace: { b: 'y' },
          delete: ['c'],
        })
      ).to.deep.equal(['a', 'b', 'c']);
      expect(modifiedAttributeNames({ delete: { d: null } })).to.deep.equal([
        'd',
      ]);
    });
  });

  describe('hideNeverReturn', () => {
    /** A plugin on a server whose only loaded schema hides userPassword. */
    class Probe extends DmPlugin {
      name = 'probe';
      hide<T>(data: T): T {
        return this.hideNeverReturn(data);
      }
    }
    const probe = new Probe({
      config: {},
      logger: console,
      hooks: {},
      loadedPlugins: {
        users: {
          schema: {
            strict: false,
            attributes: { userPassword: { type: 'string', neverReturn: true } },
          },
        },
      },
    } as unknown as DM);

    it('should hide the attribute in an entry, a list and a keyed list', () => {
      const entry = { dn: 'uid=a', uid: 'a', userPassword: 'x' };
      expect(probe.hide(entry)).to.deep.equal({ dn: 'uid=a', uid: 'a' });
      expect(probe.hide([entry])).to.deep.equal([{ dn: 'uid=a', uid: 'a' }]);
      expect(probe.hide({ a: entry })).to.deep.equal({
        a: { dn: 'uid=a', uid: 'a' },
      });
    });

    it('should leave a nested list a list', () => {
      // Projected as an entry, an array came back as {"0": …, "1": …}
      expect(probe.hide({ members: ['uid=a', 'uid=b'] })).to.deep.equal({
        members: ['uid=a', 'uid=b'],
      });
      expect(probe.hide([['uid=a']])).to.deep.equal([['uid=a']]);
    });

    it('should follow a schema a plugin loads after it started serving', () => {
      const late = {
        config: {},
        logger: console,
        hooks: {},
        loadedPlugins: { users: {} },
      } as unknown as DM;
      const plugin = new Probe(late);
      const entry = {
        dn: 'uid=a',
        uid: 'a',
        userPassword: 'x',
        secretNote: 'n',
      };
      // A credential attribute is hidden with no schema loaded yet; a
      // schema-only `neverReturn` attribute is not, until the schema arrives.
      expect(plugin.hide(entry)).to.deep.equal({
        dn: 'uid=a',
        uid: 'a',
        secretNote: 'n',
      });
      const users = late.loadedPlugins as unknown as Record<
        string,
        { schema?: Schema }
      >;
      users.users.schema = {
        strict: false,
        attributes: { secretNote: { type: 'string', neverReturn: true } },
      };
      expect(plugin.hide(entry)).to.deep.equal({ dn: 'uid=a', uid: 'a' });
    });

    it('should follow the directory schema last read', () => {
      let index: SchemaIndex | undefined;
      const plugin = new Probe({
        config: {},
        logger: console,
        hooks: {},
        ldap: { lastSchemaIndex: () => index },
        loadedPlugins: {
          users: {
            schema: {
              strict: false,
              attributes: { surname: { type: 'string', neverReturn: true } },
            },
          },
        },
      } as unknown as DM);
      const directory = (definition: string): SchemaIndex =>
        new SchemaIndex(parseSchema({ attributeTypes: [definition] }));
      const entry = { dn: 'uid=a', surname: 'x', sn: 'y', '2.5.4.4': 'z' };

      // None read: the declared name alone
      expect(plugin.hide(entry)).to.deep.equal({
        dn: 'uid=a',
        sn: 'y',
        '2.5.4.4': 'z',
      });
      index = directory("( 2.5.4.4 NAME 'surname' )");
      expect(plugin.hide(entry)).to.deep.equal({ dn: 'uid=a', sn: 'y' });
      index = directory("( 2.5.4.4 NAME ( 'sn' 'surname' ) )");
      expect(plugin.hide(entry)).to.deep.equal({ dn: 'uid=a' });
    });
  });

  describe('hiddenAttributes', () => {
    // A page is projected entry by entry, and the schema may arrive after the
    // plugin started serving: the set is built once per schema, read again
    // when the plugin holds another one.
    const flat = (schema?: Schema): LdapFlat =>
      Object.assign(Object.create(LdapFlat.prototype) as LdapFlat, { schema });
    const hiddenOf = (plugin: LdapFlat): Set<string> =>
      (
        plugin as unknown as { hiddenAttributes(): Set<string> }
      ).hiddenAttributes();
    const users: Schema = {
      strict: false,
      attributes: { secretNote: { type: 'string', neverReturn: true } },
    };

    it('builds the set once, and keeps it', () => {
      const plugin = flat(users);
      const hidden = hiddenOf(plugin);
      // The schema's `neverReturn` attribute, and every credential attribute,
      // which are hidden whatever the schema says.
      expect(hidden.has('secretnote')).to.equal(true);
      for (const secret of SECRET_ATTRIBUTES)
        expect(hidden.has(secret)).to.be.true;
      expect(hiddenOf(plugin)).to.equal(hidden);
    });

    it('reads the schema the plugin holds now', () => {
      const plugin = flat();
      // With no schema, the credential attributes are hidden and nothing else.
      const before = hiddenOf(plugin);
      expect(before.has('userpassword')).to.equal(true);
      expect(before.has('secretnote')).to.equal(false);
      Object.assign(plugin, { schema: users });
      const after = hiddenOf(plugin);
      expect(after.has('secretnote')).to.equal(true);
      expect(after.has('userpassword')).to.equal(true);
    });
  });

  describe('over the API', () => {
    let server: DM;
    let request: ReturnType<typeof supertest>;
    let base: string;
    let orgDn: string;
    let groupCn: string;
    let previousOrgSchema: string | undefined;
    let previousGroupSchema: string | undefined;
    let previousFlatSchema: string | undefined;
    const uid = 'guards.user';

    before(function () {
      skipIfMissingEnvVars(this, [...LDAP_ENV_VARS_WITH_ORG]);
    });

    before(async () => {
      base = process.env.DM_LDAP_BASE as string;
      orgDn = `ou=GuardsOrg,${process.env.DM_LDAP_TOP_ORGANIZATION}`;
      groupCn = 'guardsgroup';

      previousFlatSchema = process.env.DM_LDAP_FLAT_SCHEMA;
      previousOrgSchema = process.env.DM_ORGANIZATION_SCHEMA;
      previousGroupSchema = process.env.DM_GROUP_SCHEMA;
      process.env.DM_LDAP_FLAT_SCHEMA = './static/schemas/twake/users.json';
      process.env.DM_ORGANIZATION_SCHEMA =
        './static/schemas/twake/organizations.json';
      process.env.DM_GROUP_SCHEMA = './static/schemas/twake/groups.json';
      server = new DM();
      await server.ready;

      await server.ldap
        .add(orgDn, {
          objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
          ou: 'GuardsOrg',
          twakeDepartmentPath: 'GuardsOrg',
        })
        .catch(() => undefined);

      await server.registerPlugin(
        'ldapFlatGeneric',
        new LdapFlatGeneric(server)
      );
      const organizations = new LdapOrganizations(server);
      await server.registerPlugin('ldapOrganizations', organizations);
      const groups = new LdapGroups(server);
      await server.registerPlugin('ldapGroups', groups);
      await server.registerPlugin(
        'ldapEnterpriseRules',
        new LdapEnterpriseRules(server)
      );
      server.setupErrorMiddleware();
      request = supertest(server.app);

      await request
        .post('/api/v1/ldap/users')
        .type('json')
        .send({
          cn: 'Guards User',
          sn: 'User',
          givenName: 'Guards',
          displayName: 'Guards User',
          employeeNumber: 'GRD0001',
          mail: `${uid}@example.com`,
          twakeDepartmentLink: orgDn,
          userPassword: 'S3cret-value',
        })
        .expect(201);
    });

    after(async () => {
      await server.ldap
        .delete(`uid=${uid},ou=users,${base}`)
        .catch(() => undefined);
      await server.ldap
        .delete(`cn=${groupCn},${server.config.ldap_group_base as string}`)
        .catch(() => undefined);
      await server.ldap.delete(orgDn).catch(() => undefined);
      const restore = (name: string, value: string | undefined) => {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      };
      restore('DM_LDAP_FLAT_SCHEMA', previousFlatSchema);
      restore('DM_ORGANIZATION_SCHEMA', previousOrgSchema);
      restore('DM_GROUP_SCHEMA', previousGroupSchema);
    });

    const path = async (): Promise<unknown> => {
      const res = (await server.ldap.search(
        { paged: false, scope: 'base', attributes: ['twakeDepartmentPath'] },
        orgDn
      )) as SearchResult;
      return res.searchEntries[0]?.twakeDepartmentPath;
    };

    describe('neverReturn', () => {
      it('should keep a password out of an organization subnodes', async () => {
        const res = await request
          .get(
            `/api/v1/ldap/organizations/${encodeURIComponent(orgDn)}/subnodes`
          )
          .set('Accept', 'application/json');
        expect(res.status).to.equal(200);
        const user = (res.body as Record<string, unknown>[]).find(
          entry => entry.uid === uid
        );
        expect(user, 'the linked user is listed').to.exist;
        expect(user).to.not.have.property('userPassword');
      });

      it('should keep it out of a subnodes search too', async () => {
        const res = await request
          .get(
            `/api/v1/ldap/organizations/${encodeURIComponent(orgDn)}/subnodes/search?q=${uid}`
          )
          .set('Accept', 'application/json');
        expect(res.status).to.equal(200);
        const user = (res.body as Record<string, unknown>[]).find(
          entry => entry.uid === uid
        );
        expect(user, 'the linked user is found').to.exist;
        expect(user).to.not.have.property('userPassword');
      });

      it('should still have written it', async () => {
        const raw = (await server.ldap.search(
          { paged: false, scope: 'base', attributes: ['userPassword'] },
          `uid=${uid},ou=users,${base}`
        )) as SearchResult;
        expect(raw.searchEntries[0]).to.have.property('userPassword');
      });
    });

    describe('deleting a computed attribute', () => {
      for (const [label, body] of [
        ['by name', { delete: ['twakeDepartmentPath'] }],
        ['by name, in another case', { delete: ['TWAKEDEPARTMENTPATH'] }],
        ['in the object form', { delete: { twakeDepartmentPath: null } }],
        [
          'in the object form, with an empty value',
          {
            delete: { twakeDepartmentPath: '' },
          },
        ],
      ] as [string, object][]) {
        it(`should be refused on an organization ${label}`, async () => {
          const res = await request
            .put(`/api/v1/ldap/organizations/${encodeURIComponent(orgDn)}`)
            .type('json')
            .send(body);
          expect(res.status).to.equal(400);
          expect(await path()).to.equal('GuardsOrg');
        });
      }

      it('should be refused on a group', async () => {
        const res = await request
          .put(`/api/v1/ldap/groups/${groupCn}`)
          .type('json')
          .send({ delete: { TWAKEDEPARTMENTPATH: null } });
        expect(res.status).to.equal(400);
        expect(res.body.error).to.match(/computed by the server/);
      });
    });

    describe('setting a computed attribute in another case', () => {
      it('should be refused on an organization', async () => {
        const res = await request
          .put(`/api/v1/ldap/organizations/${encodeURIComponent(orgDn)}`)
          .type('json')
          .send({ replace: { TWAKEDEPARTMENTPATH: 'Fake / Path' } });
        expect(res.status).to.equal(400);
        expect(res.body.error).to.match(/computed by the server/);
        expect(await path()).to.equal('GuardsOrg');
      });

      it('should be refused on a group', async () => {
        const res = await request
          .put(`/api/v1/ldap/groups/${groupCn}`)
          .type('json')
          .send({ replace: { TWAKEDEPARTMENTPATH: 'Fake / Path' } });
        expect(res.status).to.equal(400);
        expect(res.body.error).to.match(/computed by the server/);
        expect(res.body).to.include({
          code: 'generated',
          attribute: 'twakeDepartmentPath',
        });
      });
    });
  });
});
