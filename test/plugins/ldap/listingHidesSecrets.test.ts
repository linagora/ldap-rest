/**
 * The entity and group listing routes serve whatever attributes the client
 * names. They must still never hand out credential material — previous
 * password hashes and the like — which only the raw API and SCIM used to
 * keep out (GHSA-x7jg-66x8-f335). The directory read is replaced here with
 * an entry carrying `pwdHistory`, so the test is about the projection the
 * route applies, not about what the directory happens to store.
 */
import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import LdapGroups from '../../../src/plugins/ldap/groups';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

describe('Listing routes never serve credential attributes', function () {
  let server: DM;
  let users: LdapFlatGeneric;
  let groups: LdapGroups;
  let request: ReturnType<typeof supertest>;

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  before(async () => {
    server = new DM();
    await server.ready;
    server.config.ldap_flat_schema = ['./static/schemas/twake/users.json'];
    server.config.group_schema = '';
    users = new LdapFlatGeneric(server);
    groups = new LdapGroups(server);
    await server.registerPlugin('ldapFlatGeneric', users);
    await server.registerPlugin('ldapGroups', groups);
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  it('drops pwdHistory from the flat entity listing even when asked for it', async () => {
    // The generic plugin serves each schema through an instance; the route's
    // `this` is that instance, not the wrapper.
    const instance =
      users.instances.find(i => i.pluralName === 'users') ?? users.instances[0];
    (
      instance as unknown as {
        listEntriesLimited: () => Promise<{
          entries: Record<string, Record<string, unknown>>;
          truncated: boolean;
        }>;
      }
    ).listEntriesLimited = async () => ({
      entries: {
        jdoe: {
          dn: 'uid=jdoe,ou=users,dc=example,dc=com',
          uid: 'jdoe',
          pwdHistory: 'PREVIOUS-HASH',
        },
      },
      truncated: false,
    });
    const res = await request
      .get('/api/v1/ldap/users?attributes=uid,pwdHistory')
      .set('Accept', 'application/json');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(JSON.stringify(res.body)).to.not.include('pwdHistory');
    expect(res.body.jdoe?.uid).to.equal('jdoe');
  });

  it('drops pwdHistory from the group listing even when asked for it', async () => {
    (
      groups as unknown as {
        listGroups: () => Promise<Record<string, Record<string, unknown>>>;
      }
    ).listGroups = async () => ({
      admins: {
        dn: 'cn=admins,dc=example,dc=com',
        cn: 'admins',
        pwdHistory: 'PREVIOUS-HASH',
      },
    });
    const res = await request
      .get('/api/v1/ldap/groups?attributes=cn,pwdHistory')
      .set('Accept', 'application/json');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(JSON.stringify(res.body)).to.not.include('pwdHistory');
    expect(res.body.admins?.cn).to.equal('admins');
  });
});
