import { expect } from 'chai';
import type { Response } from 'express';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import AuthBase, { type DmRequest } from '../../../src/lib/auth/base';
import AuthzDynamic from '../../../src/plugins/auth/authzDynamic';
import AuthToken from '../../../src/plugins/auth/token';
import {
  sshaHash,
  verifyLdapPassword,
} from '../../../src/plugins/auth/authzDynamicHash';
import type { Config } from '../../../src/config/args';
import type { SearchResult } from '../../../src/lib/ldapActions';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';

/** An authenticator that vouches for nobody and refuses nothing. */
class PassThrough extends AuthBase {
  name = 'passThrough';
  authMethod(_req: DmRequest, _res: Response, next: () => void): void {
    next();
  }
}

const ADMIN_TOKEN = 'token-api-admin-secret';
const OTHER_TOKEN = 'token-api-other-secret';
const PATH = '/api/v1/authz-dynamic/tokens';

describe('authzDynamic token API', function () {
  let baseDn: string;
  let tokensOu: string;
  let tenantsOu: string;
  let fixture: DM;
  const saved: Record<string, string | undefined> = {};

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  before(async function () {
    this.timeout(20000);
    baseDn = process.env.DM_LDAP_BASE as string;
    tokensOu = `ou=authz-token-api,${baseDn}`;
    tenantsOu = `ou=authz-token-tenants,${baseDn}`;
    for (const k of ['DM_AUTHZ_DYNAMIC_BASE', 'DM_AUTHZ_DYNAMIC_BYPASS'])
      saved[k] = process.env[k];
    process.env.DM_AUTHZ_DYNAMIC_BASE = tokensOu;
    delete process.env.DM_AUTHZ_DYNAMIC_BYPASS;

    fixture = new DM();
    await fixture.ready;
    const ou = (dn: string, name: string): Promise<unknown> =>
      fixture.ldap
        .add(dn, { objectClass: ['top', 'organizationalUnit'], ou: name })
        .catch(() => undefined);
    await ou(tokensOu, 'authz-token-api');
    await ou(tenantsOu, 'authz-token-tenants');
    await ou(`ou=acme,${tenantsOu}`, 'acme');
    await ou(`ou=users,ou=acme,${tenantsOu}`, 'users');
    await ou(`ou=groups,ou=acme,${tenantsOu}`, 'groups');
  });

  after(async () => {
    const tokens = (await fixture?.ldap
      .search({ filter: '(cn=*)', scope: 'one', paged: false }, tokensOu)
      .catch(() => undefined)) as SearchResult | undefined;
    for (const entry of tokens?.searchEntries || [])
      await fixture.ldap.delete(String(entry.dn)).catch(() => undefined);
    for (const dn of [
      `ou=users,ou=acme,${tenantsOu}`,
      `ou=groups,ou=acme,${tenantsOu}`,
      `ou=acme,${tenantsOu}`,
      tenantsOu,
      tokensOu,
    ])
      await fixture?.ldap.delete(dn).catch(() => undefined);
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });

  const templates = (): string[] => [
    `ou=users,ou={tenant},${tenantsOu}`,
    `ou=groups,ou={tenant},${tenantsOu}`,
  ];

  /**
   * Static tokens for `ops` (a token admin) and `other` (not one), both let
   * past the dynamic ACLs, as an HMAC service is in a deployment.
   */
  const build = async (
    admins = ['ops'],
    extra: Partial<Config> = {}
  ): Promise<{
    request: ReturnType<typeof supertest>;
    dynamic: AuthzDynamic;
  }> => {
    const server = new DM();
    await server.ready;
    server.config.auth_token = [`${ADMIN_TOKEN}:ops`, `${OTHER_TOKEN}:other`];
    server.config.authz_dynamic_bypass = ['ops', 'other'];
    server.config.authz_dynamic_token_admin = admins;
    server.config.authz_dynamic_tenant_branch = templates();
    Object.assign(server.config, extra);
    const dynamic = new AuthzDynamic(server);
    await server.registerPlugin('authToken', new AuthToken(server));
    await server.registerPlugin('authzDynamic', dynamic);
    server.setupErrorMiddleware();
    return { request: supertest(server.app), dynamic };
  };

  const stored = async (
    id: string
  ): Promise<SearchResult['searchEntries'][number]> =>
    (
      (await fixture.ldap.search(
        { filter: '(objectClass=*)', scope: 'base', paged: false },
        `cn=${id},${tokensOu}`
      )) as SearchResult
    ).searchEntries[0];

  it('issues a token scoped to the tenant branches, stored hashed', async () => {
    const { request, dynamic } = await build();
    const res = await request
      .post(PATH)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({ tenant: 'acme', name: 'SCIM' });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body.id).to.match(/^acme-[0-9a-f]{12}$/);
    expect(res.body).to.include({ tenant: 'acme', name: 'SCIM' });

    const entry = await stored(res.body.id);
    const hash = String(entry.userPassword);
    expect(hash).to.match(/^\{SSHA512\}/);
    expect(hash).to.not.include(res.body.token);
    expect(verifyLdapPassword(res.body.token, hash)).to.equal(true);

    const cached = dynamic._tokens().find(t => t.cn === res.body.id);
    expect(cached?.tenant).to.equal('acme');
    expect(cached?.bases).to.deep.equal(
      templates().map(t => ({
        dn: t.replace('{tenant}', 'acme'),
        read: true,
        write: true,
        delete: true,
      }))
    );
  });

  it('lists tokens by tenant without their hashes', async () => {
    const { request } = await build();
    const issued = await request
      .post(PATH)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({ tenant: 'acme' });
    const list = await request
      .get(`${PATH}?tenant=acme`)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(list.status).to.equal(200);
    const mine = (list.body as Array<Record<string, unknown>>).find(
      t => t.id === issued.body.id
    );
    expect(mine).to.include({ tenant: 'acme' });
    expect(JSON.stringify(list.body)).to.not.match(/SSHA|userPassword|token"/);

    const none = await request
      .get(`${PATH}?tenant=nobody`)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(none.body).to.deep.equal([]);
  });

  it('revokes a token at once, and again without error', async () => {
    const { request, dynamic } = await build();
    const issued = await request
      .post(PATH)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({ tenant: 'acme' });
    const id = issued.body.id as string;
    expect(dynamic._tokens().some(t => t.cn === id)).to.equal(true);

    for (let i = 0; i < 2; i++) {
      const res = await request
        .delete(`${PATH}/${id}`)
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body).to.deep.equal({ id });
    }
    expect(dynamic._tokens().some(t => t.cn === id)).to.equal(false);
    expect(await stored(id).catch(() => undefined)).to.equal(undefined);
  });

  it('refuses a tenant whose branches do not exist', async () => {
    const { request, dynamic } = await build();
    await dynamic.reload();
    const before = dynamic._tokens().length;
    const res = await request
      .post(PATH)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({ tenant: 'ghost' });
    expect(res.status).to.equal(404);
    await dynamic.reload();
    expect(dynamic._tokens().length).to.equal(before);
  });

  for (const tenant of ['a,ou=b2b', '../x', '', 'x'.repeat(64)])
    it(`refuses the tenant ${JSON.stringify(tenant)}`, async () => {
      const { request } = await build();
      const res = await request
        .post(PATH)
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
        .send({ tenant });
      expect(res.status).to.equal(400);
    });

  it('refuses an identity that is not a token admin', async () => {
    const { request } = await build();
    for (const call of [
      request.post(PATH).send({ tenant: 'acme' }),
      request.get(PATH),
      request.delete(`${PATH}/acme-000000000000`),
    ]) {
      const res = await call.set('Authorization', `Bearer ${OTHER_TOKEN}`);
      expect(res.status, JSON.stringify(res.body)).to.equal(403);
    }
  });

  it('refuses a tenant token, even one named as admin', async () => {
    const { request } = await build();
    const issued = await request
      .post(PATH)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({ tenant: 'acme' });

    // Beside an authenticator that lets every request through, the only
    // composition where a tenant token reaches the API: the startup check
    // refuses this plugin alone there
    const server = new DM();
    await server.ready;
    server.config.authz_dynamic_token_admin = ['acme'];
    server.config.authz_dynamic_tenant_branch = templates();
    server.config.authz_dynamic_bypass = ['acme'];
    await server.registerPlugin('passThrough', new PassThrough(server));
    const dynamic = new AuthzDynamic(server);
    await server.registerPlugin('authzDynamic', dynamic);
    server.setupErrorMiddleware();
    await dynamic.reload();

    const res = await supertest(server.app)
      .post(PATH)
      .set('Authorization', `Bearer ${issued.body.token}`)
      .send({ tenant: 'acme' });
    expect(res.status, JSON.stringify(res.body)).to.equal(403);
  });

  /** A token entry written by hand, as before the API existed. */
  const handMade = (cn: string, attrs: Record<string, string>): Promise<void> =>
    fixture.ldap
      .add(`cn=${cn},${tokensOu}`, {
        objectClass: ['top', 'organizationalRole', 'simpleSecurityObject'],
        cn,
        userPassword: sshaHash('sha512', `${cn}-secret`),
        ...attrs,
      })
      .then(() => undefined);

  it('lists a hand-made token under the tenant its requests act as', async () => {
    // No tenant in its JSON: the tenant attribute decides, here `ou`
    await handMade('handmade-ou', { ou: 'acme', description: '{"bases":[]}' });
    const { request, dynamic } = await build(['ops'], {
      authz_dynamic_tenant_attribute: 'ou',
    });
    await dynamic.reload();
    expect(
      dynamic._tokens().find(t => t.cn === 'handmade-ou')?.tenant
    ).to.equal('acme');

    const list = await request
      .get(`${PATH}?tenant=acme`)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(list.status).to.equal(200);
    expect(
      (list.body as Array<Record<string, unknown>>).find(
        t => t.id === 'handmade-ou'
      )
    ).to.include({ tenant: 'acme' });
  });

  it('revokes a hand-made token whatever its cn', async () => {
    const id = 'Acme Corp';
    await handMade(id, {
      description: JSON.stringify({ tenant: 'acme', bases: [] }),
    });
    const { request, dynamic } = await build();
    const list = await request
      .get(PATH)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(
      (list.body as Array<Record<string, unknown>>).map(t => t.id)
    ).to.include(id);

    const res = await request
      .delete(`${PATH}/${encodeURIComponent(id)}`)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(res.body).to.deep.equal({ id });
    expect(dynamic._tokens().some(t => t.cn === id)).to.equal(false);
    expect(await stored(id).catch(() => undefined)).to.equal(undefined);
  });

  describe('a token API no admin can reach', () => {
    /**
     * `ops` is a token admin; `authToken`, unscoped, publishes it when
     * `withToken`, and authzDynamic is scoped to `prefix` when given.
     *
     * @returns why registering authzDynamic failed, undefined when it did not
     */
    const compose = async ({
      withToken = true,
      prefix,
      bypass = [],
    }: {
      withToken?: boolean;
      prefix?: string;
      bypass?: readonly string[];
    }): Promise<string | undefined> => {
      const server = new DM();
      await server.ready;
      server.config.auth_token = [`${ADMIN_TOKEN}:ops`];
      server.config.authz_dynamic_token_admin = ['ops'];
      server.config.authz_dynamic_tenant_branch = templates();
      if (withToken)
        await server.registerPlugin('authToken', new AuthToken(server));
      const dynamic = new AuthzDynamic(
        server.withConfig({
          ...server.config,
          authz_dynamic_bypass: [...bypass],
          ...(prefix ? { auth_path_prefix: prefix } : {}),
        })
      );
      return server.registerPlugin('authzDynamic', dynamic).then(
        () => undefined,
        (err: Error) => err.message
      );
    };

    it('refuses to start when the bypass leaves an admin out', async () => {
      expect(await compose({})).to.match(
        /ops, absent from --authz-dynamic-bypass/
      );
    });

    it('refuses to start when it alone authenticates the API', async () => {
      expect(await compose({ withToken: false, bypass: ['ops'] })).to.match(
        /alone authenticates/
      );
    });

    it('refuses to start when nothing authenticates the API', async () => {
      expect(
        await compose({ withToken: false, prefix: '/scim/v2/clients' })
      ).to.match(/no authentication plugin guards/);
    });

    for (const [label, setup] of [
      ['the admin in the bypass', { bypass: ['ops'] }],
      ['any-authenticated in the bypass', { bypass: ['any-authenticated'] }],
      ['the plugin scoped to the tenants', { prefix: '/scim/v2/clients' }],
    ] as const)
      it(`starts with ${label}`, async () => {
        expect(await compose({ ...setup })).to.equal(undefined);
      });
  });

  it('serves no token API without token admins', async () => {
    const { request } = await build([]);
    const res = await request
      .get(PATH)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(res.status).to.equal(404);
  });

  it('refuses token admins without tenant branches, or with an unscoped one', async () => {
    const server = new DM();
    await server.ready;
    server.config.authz_dynamic_token_admin = ['ops'];
    server.config.authz_dynamic_tenant_branch = [];
    expect(() => new AuthzDynamic(server)).to.throw(/tenant-branch/);
    server.config.authz_dynamic_tenant_branch = [`ou=users,${tenantsOu}`];
    expect(() => new AuthzDynamic(server)).to.throw(/\{tenant\}/);
  });
});

describe('authzDynamic token cache, a load overtaken by a revocation', () => {
  it('keeps the newer load when an older one lands after it', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let calls = 0;
    const plugin = Object.create(AuthzDynamic.prototype) as AuthzDynamic;
    Object.assign(plugin, {
      logger: {
        debug: (): void => undefined,
        info: (): void => undefined,
        warn: (): void => undefined,
        error: (): void => undefined,
      },
      base: 'ou=tokens,dc=example,dc=com',
      tokenAttr: 'userPassword',
      configAttr: 'description',
      tenantAttr: 'cn',
      tokens: [],
      loadGeneration: 0,
      server: {
        ldap: {
          system: {
            // The first load read the directory before the revocation
            search: async (): Promise<unknown> => {
              if (calls++ > 0) return { searchEntries: [] };
              await gate;
              return {
                searchEntries: [
                  {
                    dn: 'cn=t,ou=tokens,dc=example,dc=com',
                    cn: 't',
                    userPassword: '{SSHA512}x',
                    description: '{"tenant":"acme"}',
                  },
                ],
              };
            },
          },
        },
      },
    });

    const older = plugin.reload();
    // The revocation's own load
    await (plugin as unknown as { loadTokens(): Promise<void> }).loadTokens();
    release();
    await older;
    expect(plugin._tokens()).to.deep.equal([]);
  });
});
