/**
 * SCIM single-resource routes act only on entries of the resource's object
 * class. A `/Users` route is for people and a `/Groups` route for groups;
 * neither may read, change or delete an entry of another kind that happens
 * to sit at the DN an id resolves to, or to carry the id attribute.
 */
import { expect } from 'chai';
import supertest from 'supertest';

import Scim from '../../../src/plugins/scim/scim';
import { DM } from '../../../src/bin';

describe('SCIM single-resource object-class confinement (integration)', function () {
  let server: DM;
  let plugin: Scim;
  let userBase: string;
  let groupBase: string;
  let savedUserBase: string | undefined;
  let savedGroupBase: string | undefined;

  const PERSON = 'ppjv-person';
  const USER_DECOY = 'ppjv-account';
  const GROUP_DECOY = 'ppjv-role';

  before(async function () {
    if (
      !process.env.DM_LDAP_DN ||
      !process.env.DM_LDAP_PWD ||
      !process.env.DM_LDAP_BASE
    ) {
      this.skip();
      return;
    }
    const baseDn = process.env.DM_LDAP_BASE;
    userBase = `ou=users,${baseDn}`;
    groupBase = `ou=groups,${baseDn}`;
    savedUserBase = process.env.DM_SCIM_USER_BASE;
    savedGroupBase = process.env.DM_SCIM_GROUP_BASE;
    process.env.DM_SCIM_USER_BASE = userBase;
    process.env.DM_SCIM_GROUP_BASE = groupBase;
    server = new DM();
    plugin = new Scim(server);
    plugin.api(server.app);
    await server.ready;
  });

  after(() => {
    if (savedUserBase === undefined) delete process.env.DM_SCIM_USER_BASE;
    else process.env.DM_SCIM_USER_BASE = savedUserBase;
    if (savedGroupBase === undefined) delete process.env.DM_SCIM_GROUP_BASE;
    else process.env.DM_SCIM_GROUP_BASE = savedGroupBase;
  });

  // The fixtures are set once and never mutated: the point of the suite is
  // that the decoys are *not* reached, so no case removes one. Setting them in
  // `before` means a directory that refuses one (a schema requiring an
  // attribute the fixture omits) fails here, once and unambiguously, rather
  // than once per case. The person is created through the SCIM API so it
  // carries whatever the deployment's schema requires; the decoys, being of
  // the wrong class on purpose, cannot go through that API and are written to
  // the directory directly.
  before(async function () {
    if (!server) return;
    await supertest(server.app)
      .post('/scim/v2/Users')
      .set('Content-Type', 'application/scim+json')
      .send({
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        userName: PERSON,
        name: { familyName: PERSON },
      })
      .expect(201);
    await plugin.ldap.add(`uid=${USER_DECOY},${userBase}`, {
      objectClass: ['top', 'account'],
      uid: USER_DECOY,
    });
    await plugin.ldap.add(`cn=${GROUP_DECOY},${groupBase}`, {
      objectClass: ['top', 'organizationalRole'],
      cn: GROUP_DECOY,
    });
  });

  after(async () => {
    if (!plugin) return;
    for (const dn of [
      `uid=${PERSON},${userBase}`,
      `uid=${USER_DECOY},${userBase}`,
      `cn=${GROUP_DECOY},${groupBase}`,
    ])
      await plugin.ldap.delete(dn).catch(() => undefined);
  });

  const exists = async (dn: string): Promise<boolean> => {
    try {
      const res = (await plugin.ldap.search(
        { paged: false, scope: 'base', attributes: ['dn'] },
        dn
      )) as { searchEntries?: unknown[] };
      return (res.searchEntries?.length ?? 0) > 0;
    } catch {
      return false;
    }
  };

  it('serves a user that is a person', async () => {
    await supertest(server.app)
      .get(`/scim/v2/Users/${PERSON}`)
      .set('Accept', 'application/scim+json')
      .expect(200);
  });

  it('answers 404 for a non-person entry under the user base', async () => {
    await supertest(server.app)
      .get(`/scim/v2/Users/${USER_DECOY}`)
      .set('Accept', 'application/scim+json')
      .expect(404);
  });

  it('answers 404 for a non-group entry under the group base', async () => {
    await supertest(server.app)
      .get(`/scim/v2/Groups/${GROUP_DECOY}`)
      .set('Accept', 'application/scim+json')
      .expect(404);
  });

  it('refuses to delete a non-group entry, and leaves it standing', async () => {
    await supertest(server.app)
      .delete(`/scim/v2/Groups/${GROUP_DECOY}`)
      .set('Accept', 'application/scim+json')
      .expect(404);
    expect(await exists(`cn=${GROUP_DECOY},${groupBase}`)).to.equal(true);
  });

  it('refuses to lock a non-person entry through PATCH active=false', async () => {
    await supertest(server.app)
      .patch(`/scim/v2/Users/${USER_DECOY}`)
      .set('Content-Type', 'application/scim+json')
      .send({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'replace', path: 'active', value: false }],
      })
      .expect(404);
  });

  it('refuses to overwrite a non-person entry through PUT', async () => {
    // PUT is the one path where replace() reads the entry before the hook
    // chain and writes to the DN it hands back: it too must not reach a decoy.
    await supertest(server.app)
      .put(`/scim/v2/Users/${USER_DECOY}`)
      .set('Content-Type', 'application/scim+json')
      .send({
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        userName: USER_DECOY,
        name: { familyName: 'Overwritten' },
      })
      .expect(404);
    expect(await exists(`uid=${USER_DECOY},${userBase}`)).to.equal(true);
  });
});
