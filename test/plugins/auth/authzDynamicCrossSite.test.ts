/**
 * The `trusted-proxy` bypass and changes a browser sends from another site:
 * the proxy's credential goes with them whichever page asks, so its word does
 * not count for them.
 */
import { expect } from 'chai';
import type { Request, Response } from 'express';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import type { Role } from '../../../src/abstract/plugin';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import AuthzDynamic, {
  type AuthzDynamicRequest,
} from '../../../src/plugins/auth/authzDynamic';
import TrustedProxy from '../../../src/plugins/auth/trustedProxy';
import { ssha } from '../../../src/plugins/auth/authzDynamicHash';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

const ROUTE = '/api/v1/ldap/users/bob/password';
const TOKEN = 'dynamic-token-for-cross-site';
const EVIL = 'https://evil.example.test';
const CONSOLE = 'https://console.example.test';
const BASE_URL = 'https://ldap-rest.example.test';

/** What the route saw, when the request reached it */
const echo = (req: Request, res: Response): void => {
  res.json({ token: (req as AuthzDynamicRequest).authzToken?.cn ?? null });
};

/** An authenticator answering a route itself, as OIDC does `/callback` */
class Answering extends AuthBase {
  name = 'answering';
  roles: Role[] = ['auth'];

  authMethod(req: DmRequest, res: Response, next: () => void): void {
    if (req.path === '/callback') res.json({ answered: true });
    else next();
  }
}

/** A second authenticator, which vouches for everyone */
class Vouching extends AuthBase {
  name = 'vouching';
  roles: Role[] = ['auth'];

  authMethod(req: DmRequest, _res: Response, next: () => void): void {
    this.publishIdentity(req, 'carol');
    next();
  }
}

describe('authzDynamic, trusted-proxy bypass and other sites', function () {
  let tokensOu: string;
  let fixtureServer: DM;

  before(async function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
    this.timeout(20000);
    const baseDn = process.env.DM_LDAP_BASE as string;
    tokensOu = `ou=authz-cross-site-tokens,${baseDn}`;
    fixtureServer = new DM();
    await fixtureServer.ready;
    await fixtureServer.ldap
      .add(tokensOu, {
        objectClass: ['top', 'organizationalUnit'],
        ou: 'authz-cross-site-tokens',
      })
      .catch(() => undefined);
    await fixtureServer.ldap
      .add(`cn=writer,${tokensOu}`, {
        objectClass: ['top', 'inetOrgPerson'],
        cn: 'writer',
        sn: 'writer',
        userPassword: ssha(TOKEN),
        description: JSON.stringify({
          tenant: 'cross-site-tenant',
          bases: [{ dn: `ou=users,${baseDn}`, read: true, write: true }],
        }),
      })
      .catch(() => undefined);
  });

  after(async () => {
    await fixtureServer?.ldap
      .delete(`cn=writer,${tokensOu}`)
      .catch(() => undefined);
    await fixtureServer?.ldap.delete(tokensOu).catch(() => undefined);
  });

  const configure = async (
    config: Record<string, unknown> = {}
  ): Promise<DM> => {
    const server = new DM();
    await server.ready;
    Object.assign(server.config, {
      trusted_proxy: ['127.0.0.1', '::1'],
      authz_dynamic_base: tokensOu,
      authz_dynamic_bypass: ['trusted-proxy'],
      base_url: BASE_URL,
      auth_trusted_origin: [CONSOLE],
      ...config,
    });
    return server;
  };

  /** The authenticators registered around authzDynamic, in this order */
  type Others = {
    before?: (new (server: DM) => AuthBase)[];
    after?: (new (server: DM) => AuthBase)[];
  };

  const build = async (
    config: Record<string, unknown> = {},
    { before = [], after = [] }: Others = {}
  ): Promise<ReturnType<typeof supertest>> => {
    const server = await configure(config);
    await server.registerPlugin('trustedProxy', new TrustedProxy(server));
    const register = async (plugin: AuthBase): Promise<void> => {
      await server.registerPlugin(plugin.name, plugin);
    };
    for (const Other of before) await register(new Other(server));
    await register(new AuthzDynamic(server));
    for (const Other of after) await register(new Other(server));
    server.app.post(ROUTE, echo);
    server.app.get(ROUTE, echo);
    server.setupErrorMiddleware();
    return supertest(server.app);
  };

  const post = (
    request: ReturnType<typeof supertest>,
    headers: Record<string, string>
  ): supertest.Test =>
    request
      .post(ROUTE)
      .set('Auth-User', 'alice')
      .set('Accept', 'application/json')
      .set(headers)
      .send({ password: 'x' });

  const refused = (res: supertest.Response): void => {
    expect(res.status, JSON.stringify(res.body)).to.equal(403);
    expect(res.body.error).to.equal('Cross-site request refused');
    expect(res.body, 'the route is not reached').to.not.have.property('token');
  };

  // A request the proxy's word covers is settled at once; one it does not
  // cover waits for the second authenticator: the deferred verdict
  for (const second of [false, true]) {
    const others: Others = second ? { after: [Vouching] } : {};
    const verdict = second ? ' (deferred verdict)' : '';
    const beside = second ? ' beside a second authenticator' : '';

    for (const [name, headers] of [
      ['a foreign Origin', { Origin: EVIL }],
      ['Sec-Fetch-Site: cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
    ] as [string, Record<string, string>][])
      it(`refuses a POST with ${name}${verdict}`, async () => {
        const request = await build({}, others);
        refused(await post(request, headers));
      });

    it(`refuses a form posted from another site${verdict}`, async () => {
      const request = await build({}, others);
      const res = await request
        .post(ROUTE)
        .set('Auth-User', 'alice')
        .set('Accept', 'application/json')
        .set('Sec-Fetch-Site', 'same-site')
        .set('Origin', EVIL)
        .type('form')
        .send('password=x');
      refused(res);
    });

    for (const [name, headers] of [
      ['the --base-url origin', { Origin: BASE_URL }],
      ['a trusted origin', { Origin: CONSOLE, 'Sec-Fetch-Site': 'same-site' }],
      ['the same origin', { 'Sec-Fetch-Site': 'same-origin' }],
      ['a client sending no browser header', {}],
    ] as [string, Record<string, string>][])
      it(`serves a POST from ${name}${beside}`, async () => {
        const request = await build({}, others);
        const res = await post(request, headers);
        expect(res.status, JSON.stringify(res.body)).to.equal(200);
      });

    it(`serves a GET from another site${beside}`, async () => {
      const request = await build({}, others);
      const res = await request
        .get(ROUTE)
        .set('Auth-User', 'alice')
        .set('Sec-Fetch-Site', 'cross-site')
        .set('Origin', EVIL);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
    });
  }

  it('refuses at once a caller another authenticator named first', async () => {
    const request = await build({}, { before: [Vouching] });
    refused(await post(request, { Origin: EVIL }));
  });

  // The proxy's word is counted before the identity another one published
  it('serves a trusted origin, whoever another authenticator named', async () => {
    const request = await build({}, { before: [Vouching] });
    const res = await post(request, { Origin: CONSOLE });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
  });

  it('answers 401 to a cross-site Auth-User from an untrusted peer', async () => {
    const request = await build({ trusted_proxy: ['10.0.0.1'] });
    const res = await post(request, { Origin: EVIL });
    expect(res.status, JSON.stringify(res.body)).to.equal(401);
    expect(res.body, 'the route is not reached').to.not.have.property('token');
  });

  it('leaves a later authenticator to answer its own route', async () => {
    const request = await build({}, { after: [Answering] });
    const res = await request
      .post('/callback')
      .set('Auth-User', 'alice')
      .set('Sec-Fetch-Site', 'cross-site')
      .set('Origin', EVIL)
      .type('form')
      .send('code=c&state=s');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body).to.deep.equal({ answered: true });
  });

  it('judges a bearer token by its own ACLs, from another site', async () => {
    const request = await build();
    const res = await post(request, {
      Origin: EVIL,
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.token).to.equal('writer');
  });

  it('lets another bypass entry apply to a request from another site', async () => {
    const request = await build(
      { authz_dynamic_bypass: ['trusted-proxy', 'carol'] },
      { after: [Vouching] }
    );
    const res = await post(request, { Origin: EVIL });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
  });

  it('refuses a malformed --auth-trusted-origin at startup', async () => {
    const server = await configure({
      auth_trusted_origin: [`${CONSOLE}/app`],
    });
    expect(() => new AuthzDynamic(server)).to.throw(
      /--auth-trusted-origin holds .*, which is not an origin/
    );
  });

  it('refuses a malformed --base-url at startup', async () => {
    const server = await configure({ base_url: 'ldap-rest.example.test' });
    expect(() => new AuthzDynamic(server)).to.throw(
      /--base-url holds "ldap-rest.example.test", which is not a URL/
    );
  });

  it('ignores it without the trusted-proxy bypass', async () => {
    const server = await configure({
      auth_trusted_origin: [`${CONSOLE}/app`],
      base_url: 'ldap-rest.example.test',
      authz_dynamic_bypass: ['carol'],
    });
    expect(() => new AuthzDynamic(server)).to.not.throw();
  });
});
