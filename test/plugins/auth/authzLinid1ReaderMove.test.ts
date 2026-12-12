/**
 * Taking an entry out of an organization, by moving it or by changing its
 * organization link, asks for delete there: a reader of an organization who
 * administers another may not carry the first one's entries into the second,
 * then administer them there.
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
import AuthzLinid1 from '../../../src/plugins/auth/authzLinid1';
import LdapDepartmentSync from '../../../src/plugins/ldap/departmentSync';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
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

describe('AuthzLinid1: leaving an organization asks delete there', function () {
  let server: DM;
  let request: ReturnType<typeof supertest>;
  let userBranch: string;
  let orgP: string;
  let orgC: string;
  let orgT: string;
  let movedC: string;
  // Reader of P (so of C), administrator of T
  const READER_P = 'rm.reader.p';
  // Reader of C only, administrator of T
  const READER_C = 'rm.reader.c';
  // Administrator of P and of T
  const ADMIN = 'rm.admin';
  const IN_C = 'rm.user.c';
  const accounts = [READER_P, READER_C, ADMIN, IN_C];

  let previousSchema: string | undefined;
  let previousReader: string | undefined;

  const as = (uid: string): Record<string, string> => ({
    'X-Test-User': uid,
    Accept: 'application/json',
  });
  const dnOf = (uid: string): string => `uid=${uid},${userBranch}`;

  const account = (uid: string, org: string): AttributesList => ({
    objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
    uid,
    cn: uid,
    sn: 'Move',
    givenName: 'Test',
    displayName: `Test ${uid}`,
    mail: `${uid}@example.com`,
    twakeDepartmentLink: org,
    twakeDepartmentPath: 'RmOrg',
  });

  const linkOf = async (uid: string): Promise<unknown> => {
    const res = (await server.ldap.search(
      { paged: false, scope: 'base', attributes: ['twakeDepartmentLink'] },
      dnOf(uid)
    )) as SearchResult;
    return res.searchEntries[0]?.twakeDepartmentLink;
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

  const cleanOrgs = async (): Promise<void> => {
    for (const dn of [movedC, orgC, orgP, orgT])
      await server.ldap.delete(dn).catch(() => undefined);
  };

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
    const base = process.env.DM_LDAP_BASE as string;
    const top = process.env.DM_LDAP_TOP_ORGANIZATION as string;
    userBranch = `ou=users,${base}`;
    orgP = `ou=RmOrgP,${top}`;
    orgC = `ou=RmOrgC,${orgP}`;
    orgT = `ou=RmOrgT,${top}`;
    movedC = `ou=RmOrgC,${orgT}`;

    previousSchema = process.env.DM_LDAP_FLAT_SCHEMA;
    process.env.DM_LDAP_FLAT_SCHEMA = './static/schemas/twake/users.json';
    previousReader = process.env.DM_AUTHZ_READER_ATTRIBUTE;
    process.env.DM_AUTHZ_READER_ATTRIBUTE = 'twakeReaderLink';

    server = new DM();
    await server.ready;

    await server.registerPlugin('testAuth', new TestAuthPlugin(server));
    await server.registerPlugin('authzLinid1', new AuthzLinid1(server));
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    // Organizations move only where something makes their entries follow
    await server.registerPlugin(
      'ldapDepartmentSync',
      new LdapDepartmentSync(server)
    );
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  beforeEach(async function () {
    this.timeout(20000);
    for (const uid of accounts)
      await server.ldap.delete(dnOf(uid)).catch(() => undefined);
    await cleanOrgs();
    for (const [dn, ou, extra] of [
      [
        orgP,
        'RmOrgP',
        {
          twakeLocalAdminLink: [dnOf(ADMIN)],
          twakeReaderLink: [dnOf(READER_P)],
        },
      ],
      [orgC, 'RmOrgC', { twakeReaderLink: [dnOf(READER_C)] }],
      [
        orgT,
        'RmOrgT',
        {
          twakeLocalAdminLink: [dnOf(READER_P), dnOf(READER_C), dnOf(ADMIN)],
        },
      ],
    ] as [string, string, AttributesList][]) {
      await server.ldap.add(dn, {
        objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
        ou,
        twakeDepartmentPath: dn === orgC ? 'RmOrgP / RmOrgC' : ou,
        ...extra,
      });
    }
    for (const [uid, org] of [
      [READER_P, orgT],
      [READER_C, orgT],
      [ADMIN, orgT],
      [IN_C, orgC],
    ] as [string, string][])
      await server.ldap.add(dnOf(uid), account(uid, org));
  });

  after(async () => {
    if (!server) return;
    for (const uid of accounts)
      await server.ldap.delete(dnOf(uid)).catch(() => undefined);
    await cleanOrgs();
    if (previousSchema === undefined) delete process.env.DM_LDAP_FLAT_SCHEMA;
    else process.env.DM_LDAP_FLAT_SCHEMA = previousSchema;
    if (previousReader === undefined)
      delete process.env.DM_AUTHZ_READER_ATTRIBUTE;
    else process.env.DM_AUTHZ_READER_ATTRIBUTE = previousReader;
  });

  const moveOrg = (uid: string): supertest.Test =>
    request
      .post(`/api/v1/ldap/organizations/${encodeURIComponent(orgC)}/move`)
      .set(as(uid))
      .send({ targetOrgDn: orgT });

  const relink = (uid: string): supertest.Test =>
    request
      .put(`/api/v1/ldap/users/${IN_C}`)
      .set(as(uid))
      .send({ replace: { twakeDepartmentLink: orgT } });

  it('refuses a reader of the parent the move of an organization into a branch they administer', async () => {
    const res = await moveOrg(READER_P);
    expect(res.status).to.equal(403);
    expect(await exists(orgC)).to.equal(true);
    expect(await exists(movedC)).to.equal(false);
  });

  it('refuses a reader of the source the relink of its account into a branch they administer', async () => {
    const res = await relink(READER_P);
    expect(res.status).to.equal(403);
    expect(await linkOf(IN_C)).to.equal(orgC);
  });

  it('refuses a reader of the organization alone the relink of its account', async () => {
    const res = await relink(READER_C);
    expect(res.status).to.equal(403);
    expect(await linkOf(IN_C)).to.equal(orgC);
  });

  it('lets an administrator of both ends move the organization', async () => {
    const res = await moveOrg(ADMIN);
    expect(res.status).to.equal(200);
    expect(await exists(movedC)).to.equal(true);
  });

  it('lets an administrator of both ends relink the account', async () => {
    const res = await relink(ADMIN);
    expect(res.status).to.equal(200);
    expect(await linkOf(IN_C)).to.equal(orgT);
  });
});
