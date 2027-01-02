import { expect } from 'chai';
import supertest from 'supertest';
import type { Request } from 'express';
import { Client } from 'ldapts';

import { DM } from '../../../src/bin';
import PasswordPolicy from '../../../src/plugins/ldap/passwordPolicy';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

describe('PasswordPolicy Plugin', () => {
  let dm: DM;

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  beforeEach(async () => {
    dm = new DM();
    await dm.ready;
  });

  afterEach(() => {
    if (dm) {
      dm.stop();
    }
  });

  describe('API Endpoints', () => {
    it('should expose GET /password-policy endpoint', async () => {
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .get('/api/v1/password-policy')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(200);
      expect(response.body).to.be.an('object');
      // Policy may be empty if ppolicy overlay not configured
    });

    it('should return 404 for non-existent user password status', async () => {
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .get('/api/v1/users/nonexistent-user-12345/password-status')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(404);
    });

    it('should expose GET /password-policy/expiring-soon endpoint', async () => {
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .get('/api/v1/password-policy/expiring-soon')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(200);
      expect(response.body).to.have.property('warningDays');
      expect(response.body).to.have.property('users');
      expect(response.body.users).to.be.an('array');
    });

    it('should accept days parameter for expiring-soon', async () => {
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .get('/api/v1/password-policy/expiring-soon?days=7')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(200);
      expect(response.body.warningDays).to.equal(7);
    });

    it('should refuse a days parameter that is not a number', async () => {
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const response = await supertest(dm.app).get(
        '/api/v1/password-policy/expiring-soon?days=soon'
      );
      expect(response.status).to.equal(400);
      expect(response.body.error).to.equal(
        'Invalid request: query.days: Expected integer'
      );
    });

    it('should refuse a days parameter below one', async () => {
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const response = await supertest(dm.app).get(
        '/api/v1/password-policy/expiring-soon?days=0'
      );
      expect(response.status).to.equal(400);
      expect(response.body.error).to.equal(
        'Invalid request: query.days: Expected integer to be greater or equal to 1'
      );
    });

    it('should expose GET /password-policy/locked-accounts endpoint', async () => {
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .get('/api/v1/password-policy/locked-accounts')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(200);
      expect(response.body).to.have.property('accounts');
      expect(response.body.accounts).to.be.an('array');
      expect(response.body.truncated).to.be.a('boolean');
    });

    it('bounds the windows and the listings', async () => {
      await dm.registerPlugin('passwordPolicy', new PasswordPolicy(dm));
      const request = supertest(dm.app);
      for (const path of [
        '/api/v1/password-policy/expiring-soon?limit=0',
        '/api/v1/password-policy/expiring-soon?limit=1001',
        '/api/v1/password-policy/locked-accounts?limit=0',
        '/api/v1/password-policy/locked-accounts?limit=1001',
      ]) {
        const response = await request.get(path);
        expect(response.status, path).to.equal(400);
      }
      const response = await request.get(
        '/api/v1/password-policy/expiring-soon?limit=1000'
      );
      expect(response.status).to.equal(200);
      expect(response.body.truncated).to.be.a('boolean');
    });
  });

  describe('Password Validation (when enabled)', () => {
    it('should expose POST /password/validate when ppolicy_validate_complexity is true', async () => {
      dm.config.ppolicy_validate_complexity = true;
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .post('/api/v1/password/validate')
        .send({ password: 'Test123!@#Strong' })
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(200);
      expect(response.body).to.have.property('valid');
      expect(response.body).to.have.property('errors');
    });

    it('answers a JSON 405 for a method it does not serve', async () => {
      dm.config.ppolicy_validate_complexity = true;
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const response = await supertest(dm.app)
        .put('/api/v1/password/validate')
        .set('Accept', 'application/json');
      expect(response.status).to.equal(405);
      expect(response.headers.allow).to.equal('POST');
      expect(response.type).to.equal('application/json');
    });

    it('leaves the path free when the option is off', async () => {
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);
      dm.app.post('/api/v1/password/validate', (_req, res) => {
        res.json({ mine: true });
      });

      const response = await supertest(dm.app)
        .post('/api/v1/password/validate')
        .set('Accept', 'application/json');
      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({ mine: true });
    });

    it('should answer 400 to a body that is not JSON', async () => {
      dm.config.ppolicy_validate_complexity = true;
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const response = await supertest(dm.app)
        .post('/api/v1/password/validate')
        .timeout(2000)
        .type('text/plain')
        .send('Test123!@#Strong');

      expect(response.status).to.equal(400);
    });

    it('should refuse a password that is not text', async () => {
      dm.config.ppolicy_validate_complexity = true;
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const response = await supertest(dm.app)
        .post('/api/v1/password/validate')
        .send({ password: 5 })
        .set('Content-Type', 'application/json');
      expect(response.status).to.equal(400);
      expect(response.body.error).to.equal(
        'Invalid request: body.password: Expected string'
      );
    });

    it('should reject password too short', async () => {
      dm.config.ppolicy_validate_complexity = true;
      dm.config.ppolicy_min_length = 12;
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .post('/api/v1/password/validate')
        .send({ password: 'Short1!' })
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(200);
      expect(response.body.valid).to.be.false;
      expect(response.body.errors).to.include('Minimum 12 characters required');
    });

    it('should reject password without uppercase', async () => {
      dm.config.ppolicy_validate_complexity = true;
      dm.config.ppolicy_require_uppercase = true;
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .post('/api/v1/password/validate')
        .send({ password: 'lowercaseonly123!' })
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(200);
      expect(response.body.valid).to.be.false;
      expect(response.body.errors).to.include(
        'At least one uppercase letter required'
      );
    });

    it('should reject password without lowercase', async () => {
      dm.config.ppolicy_validate_complexity = true;
      dm.config.ppolicy_require_lowercase = true;
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .post('/api/v1/password/validate')
        .send({ password: 'UPPERCASEONLY123!' })
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(200);
      expect(response.body.valid).to.be.false;
      expect(response.body.errors).to.include(
        'At least one lowercase letter required'
      );
    });

    it('should reject password without digit', async () => {
      dm.config.ppolicy_validate_complexity = true;
      dm.config.ppolicy_require_digit = true;
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .post('/api/v1/password/validate')
        .send({ password: 'NoDigitsHere!@#' })
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(200);
      expect(response.body.valid).to.be.false;
      expect(response.body.errors).to.include('At least one digit required');
    });

    it('should reject password without special character', async () => {
      dm.config.ppolicy_validate_complexity = true;
      dm.config.ppolicy_require_special = true;
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .post('/api/v1/password/validate')
        .send({ password: 'NoSpecialChars123' })
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(200);
      expect(response.body.valid).to.be.false;
      expect(response.body.errors).to.include(
        'At least one special character required'
      );
    });

    it('should accept valid password', async () => {
      dm.config.ppolicy_validate_complexity = true;
      dm.config.ppolicy_min_length = 12;
      dm.config.ppolicy_require_uppercase = true;
      dm.config.ppolicy_require_lowercase = true;
      dm.config.ppolicy_require_digit = true;
      dm.config.ppolicy_require_special = true;
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .post('/api/v1/password/validate')
        .send({ password: 'ValidP@ssw0rd123!' })
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(200);
      expect(response.body.valid).to.be.true;
      expect(response.body.errors).to.be.empty;
    });

    it('should return 400 when password is missing', async () => {
      dm.config.ppolicy_validate_complexity = true;
      const plugin = new PasswordPolicy(dm);
      await dm.registerPlugin('passwordPolicy', plugin);

      const request = supertest(dm.app);
      const response = await request
        .post('/api/v1/password/validate')
        .send({})
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json');

      expect(response.status).to.equal(400);
    });
  });

  describe('Config API Data', () => {
    it('should provide config API data', () => {
      const plugin = new PasswordPolicy(dm);
      const configData = plugin.getConfigApiData();

      expect(configData).to.exist;
      expect(configData).to.have.property('name', 'ldapPasswordPolicy');
      expect(configData).to.have.property('enabled', true);
      expect(configData).to.have.property('endpoints');
      expect(configData).to.have.property('config');
    });

    it('should include validatePassword endpoint when enabled', () => {
      dm.config.ppolicy_validate_complexity = true;
      const plugin = new PasswordPolicy(dm);
      const configData = plugin.getConfigApiData() as Record<string, unknown>;
      const endpoints = configData?.endpoints as Record<string, unknown>;

      expect(endpoints).to.have.property('validatePassword');
      expect(endpoints?.validatePassword).to.not.be.undefined;
    });

    it('should not include validatePassword endpoint when disabled', () => {
      dm.config.ppolicy_validate_complexity = false;
      const plugin = new PasswordPolicy(dm);
      const configData = plugin.getConfigApiData() as Record<string, unknown>;
      const endpoints = configData?.endpoints as Record<string, unknown>;

      expect(endpoints?.validatePassword).to.be.undefined;
    });

    it('should include complexityRules when validation enabled', () => {
      dm.config.ppolicy_validate_complexity = true;
      dm.config.ppolicy_min_length = 16;
      dm.config.ppolicy_require_uppercase = true;
      dm.config.ppolicy_require_lowercase = false;
      const plugin = new PasswordPolicy(dm);
      const configData = plugin.getConfigApiData() as Record<string, unknown>;
      const config = configData?.config as Record<string, unknown>;
      const rules = config?.complexityRules as Record<string, unknown>;

      expect(rules).to.exist;
      expect(rules.minLength).to.equal(16);
      expect(rules.requireUppercase).to.be.true;
      expect(rules.requireLowercase).to.be.false;
    });

    it('should not include complexityRules when validation disabled', () => {
      dm.config.ppolicy_validate_complexity = false;
      const plugin = new PasswordPolicy(dm);
      const configData = plugin.getConfigApiData() as Record<string, unknown>;
      const config = configData?.config as Record<string, unknown>;

      expect(config?.complexityRules).to.be.undefined;
    });
  });
});

describe('PasswordPolicy Plugin: policy management', () => {
  let dm: DM;
  let plugin: PasswordPolicy;
  let request: ReturnType<typeof supertest>;
  let policyBase: string;
  let userDn: string;
  const api = '/api/v1/password-policies';

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  before(async () => {
    const base = process.env.DM_LDAP_BASE as string;
    policyBase = `ou=ppolicyMgmt,${base}`;
    userDn = `uid=ppolicy.mgmt,ou=users,${base}`;
    dm = new DM();
    await dm.ready;
    await dm.ldap.delete(userDn).catch(() => undefined);
    await dm.ldap.add(policyBase, {
      objectClass: ['top', 'organizationalUnit'],
      ou: 'ppolicyMgmt',
    });
    await dm.ldap.add(`cn=default,${policyBase}`, {
      objectClass: ['top', 'person', 'pwdPolicy'],
      cn: 'default',
      sn: 'default',
      pwdAttribute: 'userPassword',
      pwdMaxAge: '31536000',
    });
    dm.config.ppolicy_base = policyBase;
    dm.config.ldap_users_base = `ou=users,${base}`;
    dm.config.ppolicy_default_dn = `cn=default,${policyBase}`;
    plugin = new PasswordPolicy(dm);
    await dm.registerPlugin('passwordPolicy', plugin);
    dm.setupErrorMiddleware();
    request = supertest(dm.app);
  });

  after(async () => {
    if (!dm) return;
    await dm.ldap.delete(userDn).catch(() => undefined);
    for (const cn of ['default', 'aged', 'software', 'checked', 'huge'])
      await dm.ldap.delete(`cn=${cn},${policyBase}`).catch(() => undefined);
    await dm.ldap.delete(policyBase).catch(() => undefined);
    dm.stop();
  });

  it('creates a policy with typed values', async () => {
    const res = await request
      .post(api)
      .send({ cn: 'aged', pwdMaxAge: 864000, pwdLockout: true });
    expect(res.status).to.equal(201);
    expect(res.body).to.deep.include({
      dn: `cn=aged,${policyBase}`,
      cn: 'aged',
      isDefault: false,
      pwdAttribute: 'userPassword',
      pwdMaxAge: 864000,
      pwdLockout: true,
    });
    const created = await request.post(api).send({ cn: 'software' });
    expect(created.status).to.equal(201);
  });

  it('refuses a second policy of the same name', async () => {
    const res = await request.post(api).send({ cn: 'aged' });
    expect(res.status).to.equal(409);
  });

  it('refuses unknown, read-only and wrongly typed attributes', async () => {
    for (const body of [
      { cn: 'bad', description: 'x' },
      { cn: 'bad', pwdCheckModule: '/tmp/evil.so' },
      { cn: 'bad', pwdMaxAge: '10' },
      { cn: 'bad', pwdMaxAge: -1 },
      { cn: 'bad', pwdLockout: 'TRUE' },
      { cn: 'bad', pwdCheckQuality: 3 },
      { pwdMaxAge: 10 },
    ]) {
      const res = await request.post(api).send(body);
      expect(res.status, JSON.stringify(body)).to.equal(400);
    }
    expect((await request.get(`${api}/bad`)).status).to.equal(404);
  });

  it('answers a JSON 405 for a method the endpoint does not serve', async () => {
    for (const res of [
      await request.put(`${api}/nonexistent`),
      await request.patch(api),
    ]) {
      expect(res.status).to.equal(405);
      expect(res.headers.allow).to.be.a('string');
      expect(res.type).to.equal('application/json');
      expect(res.body).to.deep.equal({ error: 'Method Not Allowed' });
    }
    expect((await request.patch(api)).headers.allow).to.equal(
      'GET, HEAD, POST'
    );
  });

  it('answers JSON for the other paths the plugin owns', async () => {
    for (const path of [
      '/api/v1/password-policy',
      '/api/v1/password-policy/expiring-soon',
    ]) {
      const res = await request.put(path);
      expect(res.status, path).to.equal(405);
      expect(res.type, path).to.equal('application/json');
    }
  });

  it('leaves OPTIONS to Express, which lists the methods', async () => {
    const res = await request.options(api);
    expect(res.status).to.equal(200);
    expect(res.headers.allow).to.match(/GET/);
  });

  it('answers 400, not 500, for a name too long for the directory', async () => {
    // back-mdb cannot key a DN that long and answers `other` (80) without a
    // diagnostic: the client must be told what it can fix, and nothing is
    // created
    const cn = 'y'.repeat(300);
    const res = await request.post(api).send({ cn });
    expect(res.status, JSON.stringify(res.body)).to.equal(400);
    expect(res.body.error).to.match(/too long/);
    expect((await request.get(`${api}/${cn}`)).status).to.equal(404);
  });

  it('counts the escaping the RDN needs', async () => {
    // 150 commas are 150 bytes raw and 300 once escaped: the name is short,
    // the RDN the directory keys is not
    const cn = ','.repeat(150);
    const res = await request.post(api).send({ cn });
    expect(res.status, JSON.stringify(res.body)).to.equal(400);
    expect(res.body.error).to.match(/too long/);
  });

  it('leaves an `other` failure with a short name a 500', async () => {
    // 80 without a long name is the server's failure: blaming the client
    // would hide it
    const add = dm.ldap.add;
    dm.ldap.add = (() =>
      Promise.reject(
        Object.assign(new Error('LDAP add error'), { code: 80 })
      )) as typeof dm.ldap.add;
    try {
      const res = await request.post(api).send({ cn: 'short' });
      expect(res.status, JSON.stringify(res.body)).to.equal(500);
    } finally {
      dm.ldap.add = add;
    }
  });

  it('blames the name from the RDN length the directory mapping uses', async () => {
    // `cn=` and 198 letters are 201 bytes, the first the shared rule
    // blames: the policy's own sentence holds from there, not further on
    const add = dm.ldap.add;
    dm.ldap.add = (() =>
      Promise.reject(
        Object.assign(new Error('LDAP add error'), { code: 80 })
      )) as typeof dm.ldap.add;
    try {
      const long = await request.post(api).send({ cn: 'y'.repeat(198) });
      expect(long.status, JSON.stringify(long.body)).to.equal(400);
      expect(long.body.error).to.equal(
        'The policy name is too long for the directory'
      );
      const short = await request.post(api).send({ cn: 'y'.repeat(197) });
      expect(short.status, JSON.stringify(short.body)).to.equal(500);
    } finally {
      dm.ldap.add = add;
    }
  });

  it('lists the policies, marking the default one', async () => {
    const res = await request.get(api);
    expect(res.status).to.equal(200);
    const names = (res.body.policies as { cn: string }[]).map(p => p.cn);
    expect(names).to.deep.equal(['aged', 'default', 'software']);
    const flags = (res.body.policies as { isDefault: boolean }[]).map(
      p => p.isDefault
    );
    expect(flags).to.deep.equal([false, true, false]);
  });

  it('lists the attributes a policy can be given, as the schema defines them', async () => {
    // pwdMaxLength appeared in OpenLDAP 2.5, pwdCheckModuleArg in 2.6
    const schema = (await dm.ldap.search(
      { scope: 'base', attributes: ['attributeTypes'], paged: false },
      'cn=subschema'
    )) as unknown as { searchEntries: { attributeTypes?: string[] }[] };
    const defined = (name: string): boolean =>
      (schema.searchEntries[0].attributeTypes || []).some(type =>
        type.includes(`NAME '${name}'`)
      );
    const res = await request.get(api);
    const attributes = res.body.attributes as string[];
    expect(attributes).to.include.members(['pwdMaxAge', 'pwdMinLength']);
    expect(attributes).not.to.include.members(['pwdAttribute', 'cn']);
    for (const name of [
      'pwdMaxLength',
      'pwdMaxIdle',
      'pwdMinDelay',
      'pwdMaxDelay',
      'pwdCheckModuleArg',
      'pwdUseCheckModule',
    ])
      expect(attributes.includes(name), name).to.equal(defined(name));
  });

  it('lists every attribute when the schema cannot be read', async () => {
    const ldap = dm.ldap as unknown as { schemaIndex: () => Promise<unknown> };
    const schemaIndex = ldap.schemaIndex;
    ldap.schemaIndex = () => Promise.reject(new Error('unreadable'));
    try {
      const res = await request.get(api);
      expect(res.status).to.equal(200);
      expect(res.body.attributes).to.include.members([
        'pwdMaxLength',
        'pwdCheckModuleArg',
      ]);
    } finally {
      ldap.schemaIndex = schemaIndex;
    }
  });

  it('reads an attribute the default policy lacks as absent', async () => {
    const res = await request.get('/api/v1/password-policy');
    expect(res.status).to.equal(200);
    expect(res.body).to.include({
      pwdMaxAge: 31536000,
      pwdAllowUserChange: true,
    });
  });

  it('gives the checker class to a policy given a module argument', async () => {
    // pwdCheckModuleArg appeared in OpenLDAP 2.6
    const schema = (await dm.ldap.search(
      { scope: 'base', attributes: ['attributeTypes'], paged: false },
      'cn=subschema'
    )) as unknown as { searchEntries: { attributeTypes?: string[] }[] };
    const known = (schema.searchEntries[0].attributeTypes || []).some(type =>
      type.includes("NAME 'pwdCheckModuleArg'")
    );
    const arg = 'minQuality 3\nclass-digit 0123456789 0 1 0\n';
    const res = await request
      .patch(`${api}/aged`)
      .send({ pwdCheckModuleArg: arg });
    if (!known) {
      expect(res.status).to.equal(400);
      expect(res.body.error).to.include('pwdCheckModuleArg');
      return;
    }
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.pwdCheckModuleArg).to.equal(arg);
    const entry = (await dm.ldap.search(
      { scope: 'base', attributes: ['objectClass'], paged: false },
      `cn=aged,${policyBase}`
    )) as unknown as { searchEntries: { objectClass: string[] }[] };
    expect(entry.searchEntries[0].objectClass).to.include('pwdPolicyChecker');
  });

  it('takes a policy name as a value, not as a filter', async () => {
    const res = await request.get(`${api}/*`);
    expect(res.status).to.equal(404);
  });

  it('sets and removes attributes', async () => {
    let res = await request
      .patch(`${api}/software`)
      .send({ pwdMinLength: 12, pwdMustChange: false });
    expect(res.status).to.equal(200);
    expect(res.body).to.deep.include({
      pwdMinLength: 12,
      pwdMustChange: false,
    });

    res = await request.patch(`${api}/software`).send({ pwdMinLength: null });
    expect(res.status).to.equal(200);
    expect(res.body).not.to.have.property('pwdMinLength');
    expect(res.body).to.have.property('pwdMustChange', false);
  });

  it('accepts back what it served, but no change to a read-only value', async () => {
    const served = (await request.get(`${api}/software`)).body as Record<
      string,
      unknown
    >;
    let res = await request
      .patch(`${api}/software`)
      .send({ ...served, pwdInHistory: 5 });
    expect(res.status).to.equal(200);
    expect(res.body).to.have.property('pwdInHistory', 5);

    res = await request
      .patch(`${api}/software`)
      .send({ dn: (served.dn as string).toUpperCase(), pwdInHistory: 6 });
    expect(res.status).to.equal(200);

    res = await request
      .patch(`${api}/software`)
      .send({ pwdAttribute: 'userCertificate' });
    expect(res.status).to.equal(400);
  });

  it('applies to each account the policy it names', async () => {
    await dm.ldap.add(userDn, {
      objectClass: ['top', 'inetOrgPerson', 'twakeWhitePages'],
      uid: 'ppolicy.mgmt',
      cn: 'Ppolicy Mgmt',
      sn: 'Mgmt',
      userPassword: 'Initial-Passw0rd',
      pwdPolicySubentry: `cn=aged,${policyBase}`,
      twakeDepartmentLink: policyBase,
    });

    let status = await request.get(
      '/api/v1/users/ppolicy.mgmt/password-status'
    );
    expect(status.status).to.equal(200);
    expect(status.body.policy).to.equal(`cn=aged,${policyBase}`);
    expect(status.body.assignedPolicy).to.equal(`cn=aged,${policyBase}`);
    expect(status.body.daysUntilExpiration).to.equal(10);
    expect(status.body.isLocked).to.equal(false);
    expect(status.body.lockedAt).to.equal(null);
    expect(
      (await request.post('/api/v1/users/ppolicy.mgmt/unlock')).status
    ).to.equal(200);

    let expiring = await request.get(
      '/api/v1/password-policy/expiring-soon?days=14'
    );
    const listed = (
      expiring.body.users as { dn: string; twakeDepartmentLink?: string }[]
    ).find(u => u.dn.toLowerCase() === userDn.toLowerCase());
    expect(listed?.twakeDepartmentLink).to.equal(policyBase);

    const res = await request
      .put('/api/v1/users/ppolicy.mgmt/password-policy')
      .send({ policy: 'software' });
    expect(res.status).to.equal(200);
    expect(res.body.policy).to.equal(`cn=software,${policyBase}`);

    status = await request.get('/api/v1/users/ppolicy.mgmt/password-status');
    expect(status.body.policy).to.equal(`cn=software,${policyBase}`);
    expect(status.body.expiresAt).to.equal(null);

    expiring = await request.get(
      '/api/v1/password-policy/expiring-soon?days=14'
    );
    expect(
      (expiring.body.users as { dn: string }[]).map(u => u.dn.toLowerCase())
    ).not.to.include(userDn.toLowerCase());
  });

  it('refuses a policy that is not a name', async () => {
    const res = await request
      .put('/api/v1/users/ppolicy.mgmt/password-policy')
      .send({ policy: 5 });
    expect(res.status).to.equal(400);
    expect(res.body.error).to.equal(
      'Invalid request: body.policy: Expected union value'
    );
  });

  it('refuses to delete a policy still applied, or the default one', async () => {
    expect((await request.delete(`${api}/software`)).status).to.equal(409);
    expect((await request.delete(`${api}/default`)).status).to.equal(409);
  });

  it('leaves no unhandled rejection behind a refused delete', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      expect((await request.delete(`${api}/software`)).status).to.equal(409);
      // Let the rejection surface, if the lock's tail kept it
      await new Promise(resolve => setTimeout(resolve, 50));
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(unhandled).to.eql([]);
  });

  it('serialises a delete and an assignment of one policy', async () => {
    const raceDn = `cn=race,${policyBase}`;
    const raceUser = `uid=ppolicy.race,ou=users,${process.env.DM_LDAP_BASE}`;
    await dm.ldap.delete(raceUser).catch(() => undefined);
    await dm.ldap.delete(raceDn).catch(() => undefined);
    await dm.ldap.add(raceDn, {
      objectClass: ['top', 'person', 'pwdPolicy'],
      cn: 'race',
      sn: 'race',
      pwdAttribute: 'userPassword',
    });
    await dm.ldap.add(raceUser, {
      objectClass: ['top', 'inetOrgPerson'],
      uid: 'ppolicy.race',
      cn: 'Ppolicy Race',
      sn: 'Race',
      userPassword: 'Initial-Passw0rd',
    });

    // Hold the delete after its "still applied" search: without the lock the
    // assignment would land in that window and the delete would remove the
    // policy the account now names
    const originalDelete = dm.ldap.delete.bind(dm.ldap);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const reached = new Promise<void>(resolve => (entered = resolve));
    dm.ldap.delete = (async (dn: string, req?: Request) => {
      if (dn === raceDn) {
        entered();
        await gate;
      }
      return originalDelete(dn, req);
    }) as typeof dm.ldap.delete;

    const methods = plugin as unknown as {
      deletePolicy(cn: string): Promise<void>;
      assignPolicy(userId: string, policy: string | null): Promise<unknown>;
    };
    try {
      const deleting = methods.deletePolicy('race');
      await reached;
      const assigning = methods.assignPolicy('ppolicy.race', 'race');
      // The window the assignment would use without the lock
      await new Promise(resolve => setTimeout(resolve, 50));
      release();
      const [deleted, assigned] = await Promise.allSettled([
        deleting,
        assigning,
      ]);
      expect(deleted.status).to.equal('fulfilled');
      expect(assigned.status).to.equal('rejected');
    } finally {
      dm.ldap.delete = originalDelete;
      await dm.ldap.delete(raceUser).catch(() => undefined);
      await dm.ldap.delete(raceDn).catch(() => undefined);
    }
  });

  it('gives an account back the default policy', async () => {
    const res = await request
      .put('/api/v1/users/ppolicy.mgmt/password-policy')
      .send({ policy: null });
    expect(res.status).to.equal(200);
    expect(res.body.policy).to.equal(null);
    const again = await request
      .put('/api/v1/users/ppolicy.mgmt/password-policy')
      .send({ policy: null });
    expect(again.status).to.equal(200);

    let status = await request.get(
      '/api/v1/users/ppolicy.mgmt/password-status'
    );
    expect(status.body.policy).to.equal(`cn=default,${policyBase}`);
    expect(status.body.assignedPolicy).to.equal(null);
    expect(status.body.daysUntilExpiration).to.be.above(360);

    // Named explicitly, the default policy is told from falling back to it
    await request
      .put('/api/v1/users/ppolicy.mgmt/password-policy')
      .send({ policy: 'default' })
      .expect(200);
    status = await request.get('/api/v1/users/ppolicy.mgmt/password-status');
    expect(status.body.policy).to.equal(`cn=default,${policyBase}`);
    expect(status.body.assignedPolicy).to.equal(`cn=default,${policyBase}`);
    await request
      .put('/api/v1/users/ppolicy.mgmt/password-policy')
      .send({ policy: null })
      .expect(200);
  });

  it('refuses to assign an unknown policy', async () => {
    const res = await request
      .put('/api/v1/users/ppolicy.mgmt/password-policy')
      .send({ policy: 'nope' });
    expect(res.status).to.equal(404);
    const missing = await request
      .put('/api/v1/users/ppolicy.mgmt/password-policy')
      .send({});
    expect(missing.status).to.equal(400);
  });

  it('deletes a policy no longer applied', async () => {
    expect((await request.delete(`${api}/software`)).status).to.equal(200);
    expect((await request.get(`${api}/software`)).status).to.equal(404);
  });

  it('reports no default policy rather than guessing among several', async () => {
    dm.config.ppolicy_default_dn = '';
    try {
      const plugin = new PasswordPolicy(dm) as unknown as {
        readPolicyConfig(): Promise<{ dn?: string }>;
      };
      expect((await plugin.readPolicyConfig()).dn).to.equal(undefined);
    } finally {
      dm.config.ppolicy_default_dn = `cn=default,${policyBase}`;
    }
  });

  it('answers a missing policy base as holding no policy', async () => {
    dm.config.ppolicy_base = `ou=absent,${policyBase}`;
    try {
      const list = await request.get(api);
      expect(list.status).to.equal(200);
      expect(list.body.policies).to.deep.equal([]);
      expect((await request.get(`${api}/default`)).status).to.equal(404);
      const created = await request.post(api).send({ cn: 'nowhere' });
      expect(created.status).to.equal(404);
      expect(created.body.error).to.include('--ppolicy-base');
    } finally {
      dm.config.ppolicy_base = policyBase;
    }
  });

  it('does not replace a configured default that holds no policy', async () => {
    dm.config.ppolicy_default_dn = `cn=absent,${policyBase}`;
    // A base holding exactly one policy, which discovery would adopt
    dm.config.ppolicy_base = `cn=default,${policyBase}`;
    try {
      const plugin = new PasswordPolicy(dm) as unknown as {
        readPolicyConfig(): Promise<{ dn?: string }>;
      };
      expect((await plugin.readPolicyConfig()).dn).to.equal(undefined);
    } finally {
      dm.config.ppolicy_default_dn = `cn=default,${policyBase}`;
      dm.config.ppolicy_base = policyBase;
    }
  });

  it('refuses an integer that cannot be written as a decimal', async () => {
    // `1e21` goes out as `1e+21`, which the directory refuses; 2⁵³ is the
    // first integer a JSON number no longer holds exactly
    for (const pwdMaxAge of [
      1e21,
      9007199254740992,
      2 ** 60,
      Number.MAX_VALUE,
    ]) {
      const res = await request.post(api).send({ cn: 'huge', pwdMaxAge });
      expect(res.status, String(pwdMaxAge)).to.equal(400);
      expect(res.body.error).to.match(/between 0 and 9007199254740991/);
    }
    expect((await request.get(`${api}/huge`)).status).to.equal(404);
  });

  it('refuses such an integer on a change too', async () => {
    const res = await request.patch(`${api}/aged`).send({ pwdMaxAge: 1e21 });
    expect(res.status, JSON.stringify(res.body)).to.equal(400);
    expect(res.body.error).to.match(/between 0 and 9007199254740991/);
    // The policy keeps the value it had
    expect((await request.get(`${api}/aged`)).body.pwdMaxAge).to.equal(864000);
  });

  it('accepts every integer the directory stores', async () => {
    // 3000000000 is past 2³¹: a bound the directory does not have would
    // refuse it, while its INTEGER syntax takes it
    for (const pwdMaxAge of [3000000000, Number.MAX_SAFE_INTEGER]) {
      const res = await request.post(api).send({ cn: 'huge', pwdMaxAge });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      expect(res.body.pwdMaxAge).to.equal(pwdMaxAge);
      await dm.ldap.delete(`cn=huge,${policyBase}`).catch(() => undefined);
    }
  });
});

describe('PasswordPolicy Plugin: unlocking an account', () => {
  let dm: DM;
  let plugin: PasswordPolicy;
  let request: ReturnType<typeof supertest>;
  let policyDn: string;
  let userDn: string;
  const password = 'Unlock-Passw0rd';

  const bind = async (pwd: string): Promise<void> => {
    const client = new Client({
      url: (process.env.DM_TEST_LDAP_URI || process.env.DM_LDAP_URL) as string,
    });
    try {
      await client.bind(userDn, pwd);
    } finally {
      await client.unbind();
    }
  };

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  before(async () => {
    const base = process.env.DM_LDAP_BASE as string;
    policyDn = `cn=ppolicyLockout,${base}`;
    userDn = `uid=ppolicy.lockout,ou=users,${base}`;
    dm = new DM();
    await dm.ready;
    await dm.ldap.delete(userDn).catch(() => undefined);
    await dm.ldap.delete(policyDn).catch(() => undefined);
    await dm.ldap.add(policyDn, {
      objectClass: ['top', 'person', 'pwdPolicy'],
      cn: 'ppolicyLockout',
      sn: 'ppolicyLockout',
      pwdAttribute: 'userPassword',
      pwdLockout: 'TRUE',
      pwdMaxFailure: '2',
      pwdLockoutDuration: '0',
    });
    await dm.ldap.add(userDn, {
      objectClass: ['top', 'inetOrgPerson'],
      uid: 'ppolicy.lockout',
      cn: 'Ppolicy Lockout',
      sn: 'Lockout',
      userPassword: password,
      pwdPolicySubentry: policyDn,
    });
    dm.config.ldap_users_base = `ou=users,${base}`;
    plugin = new PasswordPolicy(dm);
    await dm.registerPlugin('passwordPolicy', plugin);
    dm.setupErrorMiddleware();
    request = supertest(dm.app);
  });

  before(async function () {
    // Without the ppolicy overlay, the directory counts no failure
    await bind('wrong').catch(() => undefined);
    const status = await request.get(
      '/api/v1/users/ppolicy.lockout/password-status'
    );
    if (!status.body.failureCount) this.skip();
    await bind(password);
  });

  after(async () => {
    if (!dm) return;
    await dm.ldap.delete(userDn).catch(() => undefined);
    await dm.ldap.delete(policyDn).catch(() => undefined);
    dm.stop();
  });

  it('unlocks an account the directory locked after failed binds', async () => {
    for (let i = 0; i < 3; i++) await bind('wrong').catch(() => undefined);
    let status = await request.get(
      '/api/v1/users/ppolicy.lockout/password-status'
    );
    expect(status.body.isLocked).to.equal(true);
    expect(status.body.failureCount).to.be.greaterThan(0);
    const listed = async (): Promise<string[]> => {
      const res = await request.get('/api/v1/password-policy/locked-accounts');
      expect(res.status).to.equal(200);
      return (res.body.accounts as { dn: string }[]).map(a =>
        a.dn.toLowerCase()
      );
    };
    expect(await listed()).to.include(userDn.toLowerCase());
    let refused = false;
    await bind(password).catch(() => (refused = true));
    expect(refused).to.equal(true);

    const res = await request.post('/api/v1/users/ppolicy.lockout/unlock');
    expect(res.status).to.equal(200);
    expect(res.body).to.deep.equal({
      success: true,
      message: 'Account unlocked',
    });

    status = await request.get('/api/v1/users/ppolicy.lockout/password-status');
    expect(status.body.isLocked).to.equal(false);
    expect(await listed()).not.to.include(userDn.toLowerCase());
    await bind(password);
    status = await request.get('/api/v1/users/ppolicy.lockout/password-status');
    expect(status.body.failureCount).to.equal(0);
  });

  it('reports no lock under a policy without lockout, as the directory', async () => {
    const offDn = `cn=ppolicyNoLockout,${process.env.DM_LDAP_BASE}`;
    const follow = (dn: string): Promise<unknown> =>
      dm.ldap.modify(userDn, { replace: { pwdPolicySubentry: dn } });
    const isLocked = async (): Promise<boolean> =>
      (await request.get('/api/v1/users/ppolicy.lockout/password-status')).body
        .isLocked as boolean;
    const isListed = async (): Promise<boolean> =>
      (
        (await request.get('/api/v1/password-policy/locked-accounts')).body
          .accounts as { dn: string }[]
      ).some(a => a.dn.toLowerCase() === userDn.toLowerCase());

    await dm.ldap.delete(offDn).catch(() => undefined);
    await dm.ldap.add(offDn, {
      objectClass: ['top', 'person', 'pwdPolicy'],
      cn: 'ppolicyNoLockout',
      sn: 'ppolicyNoLockout',
      pwdAttribute: 'userPassword',
      pwdLockout: 'FALSE',
    });
    try {
      for (let i = 0; i < 3; i++) await bind('wrong').catch(() => undefined);
      expect(await isLocked()).to.equal(true);
      await follow(offDn);
      await bind(password);
      const ignored = await request.get(
        '/api/v1/users/ppolicy.lockout/password-status'
      );
      // The attribute is still there, and reported as not locking
      expect(ignored.body.lockedAt).to.be.a('string');
      expect(ignored.body.isLocked).to.equal(false);
      expect(await isListed()).to.equal(false);

      await dm.ldap.modify(userDn, {
        replace: { pwdAccountLockedTime: '000001010000Z' },
      });
      await bind(password);
      expect(await isLocked()).to.equal(false);

      // The same attribute under the policy with lockout
      await follow(policyDn);
      let refused = false;
      await bind(password).catch(() => (refused = true));
      expect(refused).to.equal(true);
      expect(await isLocked()).to.equal(true);
    } finally {
      await follow(policyDn);
      await request.post('/api/v1/users/ppolicy.lockout/unlock');
      await dm.ldap.delete(offDn).catch(() => undefined);
    }
  });

  it('keeps a lock when the assigned policy cannot be read', async () => {
    const offDn = `cn=ppolicyNoLockout,${process.env.DM_LDAP_BASE}`;
    const internals = plugin as unknown as {
      readPolicyAt(dn: string): Promise<unknown>;
    };
    const read = internals.readPolicyAt;
    const configured = dm.config.ppolicy_default_dn;
    await dm.ldap.delete(offDn).catch(() => undefined);
    await dm.ldap.add(offDn, {
      objectClass: ['top', 'person', 'pwdPolicy'],
      cn: 'ppolicyNoLockout',
      sn: 'ppolicyNoLockout',
      pwdAttribute: 'userPassword',
      pwdLockout: 'FALSE',
    });
    try {
      dm.config.ppolicy_default_dn = offDn;
      internals.readPolicyAt = dn =>
        dn.toLowerCase() === policyDn.toLowerCase()
          ? Promise.resolve(null)
          : read.call(plugin, dn);
      for (const lock of ['000001010000Z', '20200101000000Z']) {
        await dm.ldap.modify(userDn, {
          replace: { pwdAccountLockedTime: lock },
        });
        let refused = false;
        await bind(password).catch(() => (refused = true));
        expect(refused, lock).to.equal(true);
        const status = await request.get(
          '/api/v1/users/ppolicy.lockout/password-status'
        );
        expect(status.body.policy, lock).to.equal(offDn);
        expect(status.body.isLocked, lock).to.equal(true);
      }
      // The listing leaves the marker out anyway: the dated lock is left
      const res = await request.get('/api/v1/password-policy/locked-accounts');
      expect(
        (res.body.accounts as { dn: string }[]).map(a => a.dn.toLowerCase())
      ).to.include(userDn.toLowerCase());
    } finally {
      internals.readPolicyAt = read;
      dm.config.ppolicy_default_dn = configured;
      await request.post('/api/v1/users/ppolicy.lockout/unlock');
      await dm.ldap.delete(offDn).catch(() => undefined);
    }
  });

  it('leaves the failures of an account that is not locked', async () => {
    await bind('wrong').catch(() => undefined);
    const status = await request.get(
      '/api/v1/users/ppolicy.lockout/password-status'
    );
    expect(status.body.isLocked).to.equal(false);
    expect(status.body.failureCount).to.equal(1);
    // By DN, which bypasses ldap_users_base
    const res = await request.post(
      `/api/v1/users/${encodeURIComponent(userDn)}/unlock`
    );
    expect(res.status).to.equal(200);
    const after = await request.get(
      '/api/v1/users/ppolicy.lockout/password-status'
    );
    expect(after.body.failureCount).to.equal(1);
    await bind(password);
  });
});

describe('PasswordPolicy.calculateStatus', () => {
  interface Status {
    expiresAt: string | null;
    daysUntilExpiration: number | null;
    isExpired: boolean;
  }

  const calculate = (pwdMaxAge: number): Status => {
    const plugin = Object.create(PasswordPolicy.prototype) as {
      settings: { ppolicy_warn_days: number };
      calculateStatus(
        dn: string,
        entry: Record<string, unknown>,
        policy: Record<string, unknown>
      ): Status;
    };
    Object.defineProperty(plugin, 'settings', {
      value: { ppolicy_warn_days: 14 },
    });
    return plugin.calculateStatus(
      'uid=jdoe,ou=users,dc=example,dc=com',
      {
        dn: 'uid=jdoe,ou=users,dc=example,dc=com',
        pwdChangedTime: '20261031120000Z',
      },
      {
        dn: 'cn=default,ou=policies,dc=example,dc=com',
        pwdMaxAge,
      }
    );
  };

  it('reports an expiry beyond the date range as no expiry', () => {
    const status = calculate(9_000_000_000_000);

    expect(status.expiresAt).to.equal(null);
    expect(status.daysUntilExpiration).to.equal(null);
    expect(status.isExpired).to.equal(false);
  });

  it('keeps an expiry inside the date range', () => {
    const status = calculate(864000);

    expect(status.expiresAt).to.not.equal(null);
    expect(Number.isNaN(Date.parse(status.expiresAt as string))).to.equal(
      false
    );
    expect(Number.isSafeInteger(status.daysUntilExpiration)).to.equal(true);
  });
});

describe('PasswordPolicy: the times it reads', () => {
  // As the plugin reads one, without a server: the time itself is all this
  // does
  const plugin = Object.create(PasswordPolicy.prototype) as unknown as {
    parsePolicyTime: (value: string | undefined) => Date | null;
  };

  for (const [text, expected] of [
    // An offset and a fraction, which the plugin used to drop
    ['20261031120000.5+0200', '2026-10-31T10:00:00.500Z'],
    ['20261031120000.5', '2026-10-31T12:00:00.500Z'],
    // A year it used to read as 1950
    ['00500101000000Z', '0050-01-01T00:00:00.000Z'],
    // Minutes and seconds, which the syntax makes optional
    ['2026103112', '2026-10-31T12:00:00.000Z'],
    ['202610311200Z', '2026-10-31T12:00:00.000Z'],
  ]) {
    it(`reads ${text} as ${expected}`, () => {
      expect(plugin.parsePolicyTime(text)?.toISOString()).to.equal(expected);
    });
  }

  it('reads no time from a date the directory does not hold', () => {
    // It used to roll the 61st day over into April
    expect(plugin.parsePolicyTime('00520261031120Z')).to.equal(null);
    expect(plugin.parsePolicyTime('20261301000000Z')).to.equal(null);
    expect(plugin.parsePolicyTime(undefined)).to.equal(null);
  });
});

describe('PasswordPolicy: the status it computes', () => {
  // The status of an entry the directory hands over, without a server: the
  // times it is built from are all this reads
  const plugin = Object.create(PasswordPolicy.prototype) as unknown as {
    settings: { ppolicy_warn_days: number; ppolicy_default_dn: string };
    calculateStatus(
      dn: string,
      entry: Record<string, unknown>,
      policy: Record<string, unknown>
    ): Record<string, unknown>;
  };
  Object.defineProperty(plugin, 'settings', {
    value: { ppolicy_warn_days: 7, ppolicy_default_dn: 'cn=p,dc=x' },
  });

  it('expires a password from the instant its time names', () => {
    // 12:00:00.5 at +0200 is 10:00:00.5 UTC; `pwdMaxAge` counts from there
    const status = plugin.calculateStatus(
      'uid=x,dc=x',
      { userPassword: 'x', pwdChangedTime: '20261031120000.5+0200' },
      { pwdMaxAge: 864000 }
    );
    expect(status.lastChanged).to.equal('2026-10-31T10:00:00.500Z');
    expect(status.expiresAt).to.equal('2026-11-10T10:00:00.500Z');
  });

  it('reports a lock at the instant its time names', () => {
    // Midnight at +0200 is ten in the evening the day before, in UTC
    const status = plugin.calculateStatus(
      'uid=x,dc=x',
      { pwdAccountLockedTime: '20200101000000+0200' },
      { pwdLockoutDuration: 3600 }
    );
    expect(status.lockedAt).to.equal('2019-12-31T22:00:00.000Z');
  });

  it('reports no lock date for the permanent marker', () => {
    const status = plugin.calculateStatus(
      'uid=x,dc=x',
      { pwdAccountLockedTime: '000001010000Z' },
      {}
    );
    expect(status.isLocked).to.equal(true);
    expect(status.lockedAt).to.equal(null);
  });

  it('reports a lock as the policy read enforces it', () => {
    for (const pwdAccountLockedTime of ['000001010000Z', '20200101000000Z']) {
      const isLocked = (policy: Record<string, unknown>): unknown =>
        plugin.calculateStatus('uid=a,dc=x', { pwdAccountLockedTime }, policy)
          .isLocked;
      expect(isLocked({ dn: 'cn=p,dc=x', pwdLockout: false })).to.equal(false);
      expect(isLocked({ dn: 'cn=p,dc=x', pwdLockout: true })).to.equal(true);
      // Not the configured default, so a guess at the one slapd applies
      expect(isLocked({ dn: 'cn=q,dc=x', pwdLockout: false })).to.equal(true);
      // No policy read: nothing says the directory ignores the lock
      expect(isLocked({})).to.equal(true);
    }
  });

  it('tells a policy assigned from one fallen back to', () => {
    const policy = { dn: 'cn=default,dc=x' };
    let status = plugin.calculateStatus('uid=x,dc=x', {}, policy);
    expect(status.policy).to.equal('cn=default,dc=x');
    expect(status.assignedPolicy).to.equal(null);
    status = plugin.calculateStatus(
      'uid=x,dc=x',
      { pwdPolicySubentry: 'cn=default,dc=x' },
      policy
    );
    expect(status.assignedPolicy).to.equal('cn=default,dc=x');
  });
});

describe('PasswordPolicy: the accounts it lists', () => {
  // The listings over entries the directory hands over, without a server:
  // each entry is judged by the policy its `pwdPolicySubentry` names
  type Listing = Record<string, unknown> & { dn: string };
  const LINK = 'twakeDepartmentLink';
  const DAY = 86400000;
  const policies: Record<string, Record<string, unknown>> = {
    'cn=short,dc=x': { pwdLockoutDuration: 3600, pwdMaxAge: 10 * 86400 },
    'cn=forever,dc=x': { pwdLockoutDuration: 0 },
  };
  let pages: Array<Array<Record<string, unknown>>> = [];
  let failure: Error | undefined;
  let asked: Record<string, unknown> | undefined;
  const warnings: string[] = [];

  const plugin = Object.create(PasswordPolicy.prototype) as unknown as {
    findLockedAccounts(
      limit: number
    ): Promise<{ accounts: Listing[]; truncated: boolean }>;
    findExpiringPasswords(
      days: number,
      limit: number
    ): Promise<{ users: Listing[]; truncated: boolean }>;
  };
  Object.defineProperties(plugin, {
    settings: { value: {} },
    config: {
      value: { ldap_base: 'dc=x', ldap_organization_link_attribute: LINK },
    },
    logger: { value: { warn: (msg: string) => warnings.push(msg) } },
    warnedSizeLimit: { value: false, writable: true },
    policyFor: {
      value: async (entry: { pwdPolicySubentry?: string }) =>
        policies[entry.pwdPolicySubentry ?? ''] ?? {},
    },
    server: {
      value: {
        ldap: {
          search: async (opts: Record<string, unknown>): Promise<unknown> => {
            asked = opts;
            return (async function* () {
              for (const page of pages) yield { searchEntries: page };
              if (failure) throw failure;
            })();
          },
        },
      },
    },
  });

  const time = (ms: number): string =>
    new Date(ms).toISOString().replace(/[-:T]/g, '').replace(/\..*/, 'Z');

  beforeEach(() => {
    pages = [];
    failure = undefined;
    asked = undefined;
    warnings.length = 0;
  });

  it('lists only the accounts locked now by failed binds', async () => {
    const now = Date.now();
    pages = [
      [
        {
          dn: 'uid=disabled,dc=x',
          pwdAccountLockedTime: '000001010000Z',
          pwdPolicySubentry: 'cn=short,dc=x',
        },
        {
          dn: 'uid=ranout,dc=x',
          pwdAccountLockedTime: time(now - 2 * 3600000),
          pwdPolicySubentry: 'cn=short,dc=x',
        },
      ],
      [
        {
          dn: 'uid=locked,dc=x',
          uid: 'locked',
          pwdAccountLockedTime: time(now - 60000),
          pwdFailureTime: [time(now - 70000), time(now - 60000)],
          pwdPolicySubentry: 'cn=short,dc=x',
          [LINK]: 'ou=sales,dc=x',
        },
        {
          dn: 'uid=forever,dc=x',
          pwdAccountLockedTime: time(now - 30 * DAY),
          pwdPolicySubentry: 'cn=forever,dc=x',
        },
      ],
    ];
    const { accounts, truncated } = await plugin.findLockedAccounts(10);
    expect(accounts.map(a => a.dn)).to.deep.equal([
      'uid=locked,dc=x',
      'uid=forever,dc=x',
    ]);
    expect(accounts[0]).to.include({
      uid: 'locked',
      failureCount: 2,
      [LINK]: 'ou=sales,dc=x',
    });
    expect(accounts[1]).not.to.have.property(LINK);
    expect(truncated).to.equal(false);
    // Paged, and asking for the link the authorization plugins judge on
    expect(asked?.paged).to.deep.equal({ pageSize: 100 });
    expect(asked?.attributes).to.include(LINK);
  });

  it('stops at the limit, saying more matched', async () => {
    const now = Date.now();
    pages = [
      ['a', 'b', 'c'].map(uid => ({
        dn: `uid=${uid},dc=x`,
        pwdAccountLockedTime: time(now - 60000),
        pwdPolicySubentry: 'cn=short,dc=x',
      })),
    ];
    let listed = await plugin.findLockedAccounts(2);
    expect(listed.accounts).to.have.length(2);
    expect(listed.truncated).to.equal(true);
    listed = await plugin.findLockedAccounts(3);
    expect(listed.accounts).to.have.length(3);
    expect(listed.truncated).to.equal(false);
  });

  it('serves what it read before the size limit, said incomplete', async () => {
    pages = [
      [
        {
          dn: 'uid=a,dc=x',
          pwdAccountLockedTime: time(Date.now() - 60000),
          pwdPolicySubentry: 'cn=short,dc=x',
        },
      ],
    ];
    failure = Object.assign(new Error('Size Limit Exceeded'), { code: 4 });
    const listed = await plugin.findLockedAccounts(10);
    expect(listed.accounts.map(a => a.dn)).to.deep.equal(['uid=a,dc=x']);
    expect(listed.truncated).to.equal(true);
    // Said once, not on every listing
    expect((await plugin.findLockedAccounts(10)).truncated).to.equal(true);
    expect(warnings).to.have.length(1);
    expect(warnings[0]).to.match(/size limit/);
  });

  it('still fails on any other error', async () => {
    failure = Object.assign(new Error('Busy'), { code: 51 });
    let thrown: unknown;
    await plugin.findLockedAccounts(10).catch(error => (thrown = error));
    expect(thrown).to.equal(failure);
  });

  it('lists the soonest expiries first, at most the limit', async () => {
    const now = Date.now();
    // Changed 9, 8 and 5 days ago under a 10-day maximum age
    pages = [
      [8, 9, 5].map(ago => ({
        dn: `uid=ago${ago},dc=x`,
        pwdChangedTime: time(now - ago * DAY),
        pwdPolicySubentry: 'cn=short,dc=x',
        [LINK]: `ou=o${ago},dc=x`,
      })),
    ];
    let listed = await plugin.findExpiringPasswords(7, 2);
    expect(listed.users.map(u => u.dn)).to.deep.equal([
      'uid=ago9,dc=x',
      'uid=ago8,dc=x',
    ]);
    expect(listed.users[0]).to.include({
      [LINK]: 'ou=o9,dc=x',
      daysUntilExpiration: 1,
    });
    expect(listed.truncated).to.equal(true);
    listed = await plugin.findExpiringPasswords(7, 3);
    expect(listed.users).to.have.length(3);
    expect(listed.truncated).to.equal(false);
  });
});

// The per-user routes take `:id` as the client sends it, and a value holding
// `=` was passed straight through as a DN. A principal granted these routes
// could then read or unlock any entry — an administrator account outside the
// users base included (GHSA-j8v9-9cfr-3j8x).
describe('PasswordPolicy: user DN confinement', function () {
  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  let dm: DM;
  let container: string;
  let outsideDn: string;

  beforeEach(async () => {
    dm = new DM();
    await dm.ready;
    const base = process.env.DM_LDAP_BASE as string;
    // Two levels below the base, so it is never a direct child of the users
    // base (which defaults to the base here): the entry exists, yet the
    // confinement must still refuse it.
    container = `ou=j8v9ppguard,${base}`;
    outsideDn = `cn=j8v9ppguard,${container}`;
    await dm.ldap.delete(outsideDn).catch(() => undefined);
    await dm.ldap.delete(container).catch(() => undefined);
    await dm.ldap.add(container, {
      objectClass: ['top', 'organizationalUnit'],
      ou: 'j8v9ppguard',
    });
    await dm.ldap.add(outsideDn, {
      objectClass: ['top', 'organizationalRole'],
      cn: 'j8v9ppguard',
    });
  });

  afterEach(async () => {
    if (!dm) return;
    await dm.ldap.delete(outsideDn).catch(() => undefined);
    await dm.ldap.delete(container).catch(() => undefined);
    dm.stop();
  });

  it('does not report the status of an entry outside the users base', async () => {
    const plugin = new PasswordPolicy(dm);
    await dm.registerPlugin('passwordPolicy', plugin);
    const res = await supertest(dm.app)
      .get(`/api/v1/users/${encodeURIComponent(outsideDn)}/password-status`)
      .set('Accept', 'application/json');
    expect(res.status).to.equal(404);
  });
});
