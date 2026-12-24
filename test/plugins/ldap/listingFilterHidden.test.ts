/**
 * The filter a client gives a listing runs with the service account's rights:
 * it must not test an attribute the listing hides, whatever name it uses.
 */
import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import type LdapFlat from '../../../src/abstract/ldapFlat';
import type { Schema } from '../../../src/config/schema';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import { parseSchema, SchemaIndex } from '../../../src/lib/ldapSchema';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

describe('Listing filters never test a hidden attribute', function () {
  let server: DM;
  let groups: LdapGroups;
  let users: LdapFlat;
  let request: ReturnType<typeof supertest>;
  const name = 'hiddenfilter.one';
  const group = 'hiddenfilter.group';
  let groupEntryDn: string;
  let userDn: string;

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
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
    server.setupErrorMiddleware();
    request = supertest(server.app);
    users = flat.instances.find(i => i.pluralName === 'users')!;
    // Hidden under one of the type's names, when the directory answers `sn`
    const { sn: _sn, ...attributes } = users.schema!.attributes;
    users.schema = {
      ...users.schema,
      attributes: {
        ...attributes,
        surname: { type: 'string', neverReturn: true },
      },
    } as Schema;

    const person = {
      objectClass: ['top', 'inetOrgPerson'],
      cn: name,
      sn: 'HiddenSurname',
      givenName: 'Visible',
      userPassword: 'HiddenSecret',
    };
    // A group listing answers whatever holds a `cn` below its branch
    groupEntryDn = `cn=${name},${groups.base}`;
    userDn = `uid=${name},${users.base}`;
    await server.ldap.add(groupEntryDn, { ...person });
    await server.ldap.add(userDn, { ...person, uid: name });
    await groups.addGroup(group, [userDn]);
  });

  after(async () => {
    if (!server) return;
    await groups.deleteGroup(group).catch(() => undefined);
    for (const dn of [groupEntryDn, userDn])
      await server.ldap.delete(dn).catch(() => undefined);
  });

  const list = (
    resource: string,
    query: Record<string, string>
  ): supertest.Test =>
    request
      .get(`/api/v1/ldap/${resource}`)
      .query(query)
      .set('Accept', 'application/json');

  /** Run `test` while the directory schema cannot be read. */
  const withoutSchema = async (test: () => Promise<void>): Promise<void> => {
    server.ldap.schemaIndex = async () => {
      throw new Error('subschema unreadable');
    };
    try {
      await test();
    } finally {
      delete (server.ldap as { schemaIndex?: unknown }).schemaIndex;
    }
  };

  describe('groups, raw filter', () => {
    for (const [what, match] of [
      ['a credential', '(userPassword=HiddenSecret)'],
      ['a credential nested', `(&(cn=${name})(|(userPassword=HiddenSecret)))`],
      ['a credential by OID', '(2.5.4.35=HiddenSecret)'],
      ['a credential by prefixed OID', '(OID.2.5.4.35=HiddenSecret)'],
      ['a neverReturn attribute', '(surname=HiddenSurname)'],
      ['its other name', '(sn=HiddenSurname)'],
      ['its other name, in another case', '(SN=Hidden*)'],
      ['its OID', '(2.5.4.4=HiddenSurname)'],
      ['its prefixed OID', '(oid.2.5.4.4=HiddenSurname)'],
      ['its supertype', '(name=HiddenSurname)'],
      ['its presence, unparenthesised', 'sn=*'],
    ])
      it(`should refuse ${what}`, async () => {
        const res = await list('groups', { match });
        expect(res.status, JSON.stringify(res.body)).to.equal(400);
        expect(res.body.error).to.match(/does not expose/);
      });

    it('should refuse it combined with ids', async () => {
      const res = await list('groups', {
        ids: name,
        match: '(sn=HiddenSurname)',
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(400);
    });

    it('should refuse a malformed filter', async () => {
      for (const match of ['(cn=foo', '(&(cn=foo)', '(cn=a)(cn=b)', '(=a)']) {
        const res = await list('groups', { match });
        expect(res.status, `${match} ${JSON.stringify(res.body)}`).to.equal(
          400
        );
        expect(res.body.error).to.match(/Invalid LDAP filter/);
      }
    });

    it('should still answer a filter on anything else', async () => {
      for (const [match, found] of [
        [`(member=${userDn})`, group],
        [`(&(objectClass=groupOfNames)(cn=${group}))`, group],
        ['(givenName=Visible)', name],
        [`cn=${group}`, group],
      ]) {
        const res = await list('groups', { match });
        expect(res.status, `${match} ${JSON.stringify(res.body)}`).to.equal(
          200
        );
        expect(Object.keys(res.body), match).to.deep.equal([found]);
      }
    });
  });

  for (const resource of ['groups', 'users'])
    describe(`${resource}, attribute form`, () => {
      for (const attribute of [
        'userPassword',
        'surname',
        'sn',
        'name',
        'cn,sn',
        'cn, SN',
      ])
        it(`should refuse ${attribute}`, async () => {
          const res = await list(resource, { match: 'Hidden', attribute });
          expect(res.status, JSON.stringify(res.body)).to.equal(400);
          expect(res.body.error).to.match(/does not expose/);
        });

      it('should still search the other attributes', async () => {
        const res = await list(resource, {
          match: 'isibl',
          attribute: 'cn,givenName',
        });
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(Object.keys(res.body)).to.deep.equal([name]);
      });

      it('should search a value holding filter metacharacters', async () => {
        const res = await list(resource, {
          match: 'a*)(sn=\\',
          attribute: 'cn',
        });
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
        expect(res.body).to.deep.equal({});
      });
    });

  describe('when the directory schema cannot be read', () => {
    it('should refuse a filter naming attributes', () =>
      withoutSchema(async () => {
        for (const [resource, query] of [
          ['groups', { match: `(cn=${group})` }],
          ['groups', { match: group, attribute: 'cn' }],
          ['users', { match: name, attribute: 'uid' }],
        ] as [string, Record<string, string>][]) {
          const res = await list(resource, query);
          expect(res.status, JSON.stringify(res.body)).to.equal(503);
        }
      }));

    it('should refuse it too when the schema lists no attribute types', async () => {
      server.ldap.schemaIndex = async () => new SchemaIndex(parseSchema({}));
      try {
        const res = await list('groups', { match: '(sn=HiddenSurname)' });
        expect(res.status, JSON.stringify(res.body)).to.equal(503);
      } finally {
        delete (server.ldap as { schemaIndex?: unknown }).schemaIndex;
      }
    });

    it('should still list, by name or identifier too', () =>
      withoutSchema(async () => {
        for (const [resource, query, found] of [
          ['groups', {}, group],
          ['groups', { match: group }, group],
          ['groups', { ids: group }, group],
          ['users', {}, name],
          ['users', { ids: name }, name],
        ] as [string, Record<string, string>, string][]) {
          const res = await list(resource, query);
          expect(res.status, JSON.stringify(res.body)).to.equal(200);
          expect(res.body).to.have.property(found);
        }
      }));
  });
});
