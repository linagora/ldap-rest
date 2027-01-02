/**
 * `organizations/top` is read as the server: what a token gets from it has to
 * be held to the token's branches like any other read.
 */
import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import { AuthzRefusedError } from '../../../src/lib/errors';
import AuthzDynamic, {
  type BranchAcl,
} from '../../../src/plugins/auth/authzDynamic';
import { ssha } from '../../../src/plugins/auth/authzDynamicHash';
import LdapOrganizations from '../../../src/plugins/ldap/organizations';
import {
  skipIfMissingEnvVars,
  LDAP_ENV_VARS_WITH_ORG,
} from '../../helpers/env';

describe('authzDynamic on organizations/top', function () {
  let server: DM;
  let topOrg: string;
  let tokensOu: string;
  let orgDn: string;
  let previousBase: string | undefined;
  const names: string[] = [];

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS_WITH_ORG]);
  });

  before(async () => {
    const base = process.env.DM_LDAP_BASE as string;
    topOrg = process.env.DM_LDAP_TOP_ORGANIZATION as string;
    tokensOu = `ou=top-org-tokens,${base}`;
    orgDn = `ou=TokenTopOrg,${topOrg}`;
    previousBase = process.env.DM_AUTHZ_DYNAMIC_BASE;
    process.env.DM_AUTHZ_DYNAMIC_BASE = tokensOu;

    server = new DM();
    await server.ready;
    const plugin = new AuthzDynamic(server);
    await server.registerPlugin('authzDynamic', plugin);
    await server.registerPlugin(
      'ldapOrganizations',
      new LdapOrganizations(server)
    );

    const system = server.ldap.system;
    await system.add(tokensOu, {
      objectClass: ['top', 'organizationalUnit'],
      ou: 'top-org-tokens',
    });
    await system.add(orgDn, {
      objectClass: ['top', 'organizationalUnit', 'twakeDepartment'],
      ou: 'TokenTopOrg',
      twakeDepartmentPath: 'TokenTopOrg',
    });
    const token = async (cn: string, bases: BranchAcl[]): Promise<void> => {
      names.push(cn);
      await system.add(`cn=${cn},${tokensOu}`, {
        objectClass: ['top', 'inetOrgPerson'],
        cn,
        sn: cn,
        userPassword: ssha(`secret-${cn}`),
        description: JSON.stringify({ tenant: cn, bases }),
      });
    };
    await token('whole', [{ dn: topOrg, read: true }]);
    await token('none', []);
    await token('writer', [{ dn: orgDn, write: true }]);
    await token('outside', [{ dn: `ou=users,${base}`, read: true }]);
    await token('branch', [
      { dn: `ou=users,${base}`, read: true },
      { dn: `ou=Gone,${topOrg}`, read: true },
      { dn: orgDn, read: true },
    ]);
    await token('two', [
      { dn: `ou=Refused,${topOrg}`, read: true },
      { dn: orgDn, read: true },
    ]);
    await plugin.reload();
  });

  after(async () => {
    if (previousBase === undefined) delete process.env.DM_AUTHZ_DYNAMIC_BASE;
    else process.env.DM_AUTHZ_DYNAMIC_BASE = previousBase;
    if (!server) return;
    for (const dn of [
      ...names.map(cn => `cn=${cn},${tokensOu}`),
      tokensOu,
      orgDn,
    ])
      await server.ldap.system.delete(dn).catch(() => undefined);
  });

  const top = (cn: string): supertest.Test =>
    supertest(server.app)
      .get('/api/v1/ldap/organizations/top')
      .set('Authorization', `Bearer secret-${cn}`);

  it('answers the top organization to a token that may read it', async () => {
    const res = await top('whole').expect(200);
    expect(res.body.dn).to.equal(topOrg);
  });

  it('answers the organization a narrower token may read', async () => {
    const res = await top('branch').expect(200);
    expect(res.body.dn).to.equal(orgDn);
  });

  it('goes on to the next branch when another plugin refuses one', async () => {
    const refused = `ou=Refused,${topOrg}`;
    server.hookBus.subscribe('ldapsearchrequest', args => {
      if (args[0] === refused) throw new AuthzRefusedError('not this one');
      return args;
    });
    const res = await top('two').expect(200);
    expect(res.body.dn).to.equal(orgDn);
  });

  for (const cn of ['none', 'writer', 'outside'])
    it(`refuses a token that reads no organization (${cn})`, async () => {
      const res = await top(cn).expect(403);
      expect(JSON.stringify(res.body)).not.to.contain(topOrg);
    });
});
