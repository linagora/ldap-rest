/**
 * `active: false` writes the ppolicy lock, which slapd enforces only under a
 * policy whose `pwdLockout` is TRUE: the server says so when it is not.
 */
import { expect } from 'chai';
import { Client } from 'ldapts';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import { PpolicyLockCheck } from '../../../src/lib/ppolicyLock';
import Scim from '../../../src/plugins/scim/scim';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

describe('SCIM active and the password policy', function () {
  const uid = `scimlock${Date.now()}`;
  const password = 'Scim-Lock-Passw0rd';
  const saved: Record<string, string | undefined> = {};
  let server: DM;
  let userDn: string;
  let warnings: string[];
  let request: ReturnType<typeof supertest>;

  const policyDn = (name: string): string =>
    `cn=${uid}${name},${process.env.DM_LDAP_BASE}`;
  const canBind = async (): Promise<boolean> => {
    const client = new Client({ url: process.env.DM_LDAP_URL as string });
    try {
      await client.bind(userDn, password);
      return true;
    } catch {
      return false;
    } finally {
      await client.unbind();
    }
  };

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  before(async () => {
    const base = process.env.DM_LDAP_BASE as string;
    for (const [key, value] of Object.entries({
      DM_SCIM_USER_BASE: `ou=users,${base}`,
      DM_SCIM_GROUP_BASE: `ou=groups,${base}`,
    })) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    userDn = `uid=${uid},ou=users,${base}`;
    server = new DM();
    await server.ready;
    new Scim(server).api(server.app);
    request = supertest(server.app);
    for (const [name, pwdLockout] of [
      ['On', 'TRUE'],
      ['Off', 'FALSE'],
      ['Unset', undefined],
    ] as const)
      await server.ldap.add(policyDn(name), {
        objectClass: ['top', 'person', 'pwdPolicy'],
        cn: `${uid}${name}`,
        sn: name,
        pwdAttribute: 'userPassword',
        ...(pwdLockout ? { pwdLockout } : {}),
      });
  });

  after(async () => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    if (!server) return;
    for (const name of ['On', 'Off', 'Unset'])
      await server.ldap.delete(policyDn(name)).catch(() => undefined);
  });

  beforeEach(async () => {
    warnings = [];
    server.logger.warn = ((message: unknown) => {
      warnings.push(String(message));
      return server.logger;
    }) as typeof server.logger.warn;
    await server.ldap.add(userDn, {
      objectClass: ['top', 'inetOrgPerson'],
      uid,
      cn: 'Scim Lock',
      sn: 'Lock',
      userPassword: password,
    });
  });

  afterEach(async () => {
    server.config.ppolicy_default_dn = '';
    await server.ldap.delete(userDn).catch(() => undefined);
  });

  const follow = (name: string): Promise<boolean> =>
    server.ldap.modify(userDn, {
      replace: { pwdPolicySubentry: policyDn(name) },
    });
  const patch = async (active: boolean): Promise<void> => {
    const res = await request
      .patch(`/scim/v2/Users/${uid}`)
      .set('Content-Type', 'application/scim+json')
      .send({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'replace', path: 'active', value: active }],
      });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.active).to.equal(active);
  };
  const ignored = (policy: string): RegExp =>
    new RegExp(`${userDn}.*pwdLockout to TRUE: ${policyDn(policy)}`);

  it('says nothing when the policy enforces the lock', async () => {
    await follow('On');
    await patch(false);
    expect(await canBind()).to.equal(false);
    expect(warnings).to.deep.equal([]);
  });

  for (const policy of ['Off', 'Unset'])
    it(`warns under a policy with lockout ${policy.toLowerCase()}`, async () => {
      await follow(policy);
      await patch(false);
      expect(await canBind()).to.equal(true);
      expect(warnings).to.have.lengthOf(1);
      expect(warnings[0]).to.match(ignored(policy));
      await patch(true);
      expect(warnings).to.have.lengthOf(1);
    });

  it('warns on a PUT and on a creation too', async () => {
    await follow('Off');
    const user = {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      userName: uid,
      name: { familyName: 'Lock' },
      active: false,
    };
    const put = await request
      .put(`/scim/v2/Users/${uid}`)
      .set('Content-Type', 'application/scim+json')
      .send(user);
    expect(put.status, JSON.stringify(put.body)).to.equal(200);
    expect(warnings).to.have.lengthOf(1);
    // Already locked: a client that sends its users at each sync is told once
    await request
      .put(`/scim/v2/Users/${uid}`)
      .set('Content-Type', 'application/scim+json')
      .send(user)
      .expect(200);
    expect(warnings).to.have.lengthOf(1);
    await server.ldap.delete(userDn);

    server.config.ppolicy_default_dn = policyDn('Off');
    const post = await request
      .post('/scim/v2/Users')
      .set('Content-Type', 'application/scim+json')
      .send(user);
    expect(post.status, JSON.stringify(post.body)).to.equal(201);
    expect(warnings).to.have.lengthOf(2);
    expect(warnings[1]).to.match(ignored('Off'));
  });

  it('warns when the policy named is gone: the default does not apply', async () => {
    server.config.ppolicy_default_dn = policyDn('On');
    await follow('Gone');
    await patch(false);
    expect(await canBind()).to.equal(true);
    expect(warnings).to.have.lengthOf(1);
    expect(warnings[0]).to.include(policyDn('Gone'));
  });

  it('warns once when it knows no policy', async () => {
    await patch(false);
    await patch(true);
    await patch(false);
    // As another plugin writing the same lock
    await new PpolicyLockCheck(
      server.ldap,
      server.logger,
      'pwdAccountLockedTime',
      () => undefined
    ).check(userDn);
    expect(warnings).to.have.lengthOf(1);
    expect(warnings[0]).to.include('--ppolicy-default-dn');
  });

  it('leaves another lock attribute alone', async () => {
    await follow('Off');
    await new PpolicyLockCheck(
      server.ldap,
      server.logger,
      'nsAccountLock',
      () => undefined
    ).check(userDn);
    expect(warnings).to.deep.equal([]);
  });
});
