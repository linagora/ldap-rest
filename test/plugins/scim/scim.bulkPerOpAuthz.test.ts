/**
 * A SCIM Bulk envelope passes the route check once, for `POST` on the bulk
 * path. Each operation it carries must still be judged on its own method and
 * path: a caller allowed to POST to /Bulk and /Users must not be able to smuggle
 * a DELETE of a user through the envelope. Bulk fires `scimbulkoperation` per
 * inner operation and authzPerRoute refuses, as a 403 for that operation, what
 * its rules would refuse for a direct request.
 */
import { expect } from 'chai';
import supertest from 'supertest';

import Scim from '../../../src/plugins/scim/scim';
import AuthToken from '../../../src/plugins/auth/token';
import AuthzPerRoute from '../../../src/plugins/auth/authzPerRoute';
import { DM } from '../../../src/bin';

describe('SCIM Bulk per-operation route authorization (integration)', function () {
  let server: DM;
  let scim: Scim;
  let userBase: string;
  let groupBase: string;
  let savedUserBase: string | undefined;
  let savedGroupBase: string | undefined;
  let savedTokens: string | undefined;
  let savedRoutes: string | undefined;

  const VICTIM = 'ffxx-victim';
  const CREATED = 'ffxx-created';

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
    savedTokens = process.env.DM_AUTH_TOKENS;
    savedRoutes = process.env.DM_AUTHZ_PER_ROUTES;
    process.env.DM_SCIM_USER_BASE = userBase;
    process.env.DM_SCIM_GROUP_BASE = groupBase;
    // prov may create users and post bulk envelopes, but holds no rule that
    // permits deleting a user.
    process.env.DM_AUTH_TOKENS = 'tok-prov:prov';
    process.env.DM_AUTHZ_PER_ROUTES =
      'prov:POST:/scim/v2/Users,prov:POST:/scim/v2/Bulk';
    server = new DM();
    await server.ready;
    await server.registerPlugin('authToken', new AuthToken(server));
    await server.registerPlugin('authzPerRoute', new AuthzPerRoute(server));
    scim = new Scim(server);
    scim.api(server.app);
  });

  after(() => {
    const restore = (key: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('DM_SCIM_USER_BASE', savedUserBase);
    restore('DM_SCIM_GROUP_BASE', savedGroupBase);
    restore('DM_AUTH_TOKENS', savedTokens);
    restore('DM_AUTHZ_PER_ROUTES', savedRoutes);
  });

  beforeEach(async () => {
    await scim.ldap.add(`uid=${VICTIM},${userBase}`, {
      objectClass: ['top', 'inetOrgPerson', 'organizationalPerson', 'person'],
      uid: VICTIM,
      cn: VICTIM,
      sn: VICTIM,
    });
  });

  afterEach(async () => {
    for (const uid of [VICTIM, CREATED])
      await scim.ldap.delete(`uid=${uid},${userBase}`).catch(() => undefined);
  });

  const exists = async (dn: string): Promise<boolean> => {
    try {
      const res = (await scim.ldap.search(
        { paged: false, scope: 'base', attributes: ['dn'] },
        dn
      )) as { searchEntries?: unknown[] };
      return (res.searchEntries?.length ?? 0) > 0;
    } catch {
      return false;
    }
  };

  it('refuses a delete the caller could not make directly, serving the allowed create', async () => {
    const res = await supertest(server.app)
      .post('/scim/v2/Bulk')
      .set('Authorization', 'Bearer tok-prov')
      .set('Content-Type', 'application/scim+json')
      .send({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:BulkRequest'],
        Operations: [
          {
            method: 'POST',
            path: '/Users',
            data: {
              schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
              userName: CREATED,
              name: { familyName: 'Created' },
            },
          },
          {
            method: 'DELETE',
            path: `/Users/${VICTIM}`,
          },
        ],
      });

    expect(res.status).to.equal(200);
    const byMethod = Object.fromEntries(
      (res.body.Operations as { method?: string; status: string }[]).map(op => [
        op.method,
        op.status,
      ])
    );
    // The create prov is allowed to make goes through.
    expect(byMethod.POST).to.equal('201');
    // The delete it has no rule for is refused, not carried by the envelope.
    expect(byMethod.DELETE).to.equal('403');
    // And the entry it targeted is still there.
    expect(await exists(`uid=${VICTIM},${userBase}`)).to.equal(true);
  });

  it('refuses an inner path with extra segments instead of acting on its id alone', async () => {
    // A path deeper than `/Users/:id` is dispatched on its second segment
    // while the rest is dropped, so the route check would be shown a path
    // other than the one that ran. Such a path is refused outright, as a
    // direct request to it would be, and nothing is deleted.
    const res = await supertest(server.app)
      .post('/scim/v2/Bulk')
      .set('Authorization', 'Bearer tok-prov')
      .set('Content-Type', 'application/scim+json')
      .send({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:BulkRequest'],
        Operations: [
          { method: 'DELETE', path: `/Users/../../Users/${VICTIM}` },
        ],
      });

    expect(res.status).to.equal(200);
    expect(res.body.Operations[0].status).to.equal('400');
    expect(await exists(`uid=${VICTIM},${userBase}`)).to.equal(true);
  });
});
