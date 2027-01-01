import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect } from 'chai';
import express from 'express';
import type { Express, RequestHandler } from 'express';
import request from 'supertest';

import { DM } from '../../../src/bin';
import AuthLLNG from '../../../src/plugins/auth/llng';
import {
  loadLlng,
  llngFixture,
  llngVhost,
  type LlngFixture,
  type LlngModule,
} from '../../helpers/llngHandler';

describe('LemonLDAP::NG location rules and the letter case of the path', () => {
  describe('location keys', () => {
    /** A handler whose compiled keys are `sources`, for every request */
    const withKeys = (
      sources: string[]
    ): { Plugin: typeof AuthLLNG; list: Array<{ source: string }> } => {
      const list = sources.map(source => ({ source }));
      const handler = {
        init: async (): Promise<unknown> => ({
          tsv: { locationRegexp: { [llngVhost]: list } },
        }),
        run: (
          req: { headers: Record<string, string> },
          _res: unknown,
          next: () => void
        ): void => {
          req.headers['Lm-Remote-User'] = 'dwho';
          next();
        },
      };
      const Plugin = class extends AuthLLNG {
        protected async loadHandler(): Promise<never> {
          return handler as never;
        }
      };
      return { Plugin, list };
    };

    const startup = async (
      Plugin: typeof AuthLLNG
    ): Promise<{ plugin: AuthLLNG; error?: Error }> => {
      const dm = new DM();
      await dm.ready;
      const plugin = new Plugin(dm);
      try {
        await plugin.api({} as Express);
        return { plugin };
      } catch (err) {
        return { plugin, error: err as Error };
      }
    };

    // Keys as RE2 compiles them: the handler escapes every `/`
    const needCapital = [
      '^\\/scim\\/v2\\/Users',
      '^\\/x\\/\\x55sers',
      '^\\/x\\/\\x{55}sers',
      '^\\/x\\/\\125sers',
      '^\\/x\\/\\p{Lu}',
      '^\\/x\\/\\p{Uppercase}',
      '^\\/x\\/\\p{Uppercase_Letter}',
      '^\\/x\\/É',
      '^\\/x\\/\\x{FF21}',
      '^\\/x\\/[À-Ö]',
      '^\\/x\\/[[:upper:]]',
      '^\\/x\\/\\QUsers\\E',
      '^\\/x\\/[A-Z]',
      '^\\/x\\/[\\x41-\\x5a]',
      '^\\/x\\/U?',
      '^(?i:\\/a)\\/Users',
      '(?i)\\/a(?-i:\\/Users)',
    ];
    for (const key of needCapital)
      it(`refuses at startup the key ${key}`, async () => {
        const { Plugin } = withKeys(['^\\/api\\/v1', key]);
        const { error } = await startup(Plugin);
        expect(error?.message).to.include(key);
        expect(error?.message).to.include('(?i)');
      });

    // lemonldap-ng-handler matches the keys against the decoded path
    const encoded = [
      '^\\/x\\/%C3%A9quipe',
      '^\\/x\\/%c3%a9quipe',
      '^\\/x\\/%41',
      '^\\/x\\/a%2Fb',
      // Another branch of the key does not inherit the query of the first
      '^\\/a\\?q=1|^\\/b%41',
      '^\\/x(?:\\?q=1|\\/y%41)',
      '^\\/x\\Q/y%41\\E',
    ];
    for (const key of encoded)
      it(`refuses at startup the encoded key ${key}`, async () => {
        const { Plugin } = withKeys(['^\\/api\\/v1', key]);
        const { error } = await startup(Plugin);
        expect(error?.message).to.include(key);
        expect(error?.message).to.include('decoded');
      });

    const matchLowerCase = [
      '^\\/x\\/\\D+\\S*\\w\\.',
      '(?i)^\\/scim\\/v2\\/Users',
      '^(?i)\\/scim\\/v2\\/Groups',
      '^(?i:\\/scim\\/v2\\/Users)',
      '^\\/x\\/[Uu]sers',
      '^\\/x\\/[A-Za-z]',
      '^\\/x\\/[^A-Z]',
      '^\\/x\\/[[:alpha:]]',
      '^\\/x\\/\\x75sers',
      '^\\/x\\/équipe',
      '^\\/x\\/a%3Fb',
      '^\\/x\\?y=%41',
      '^\\/x[?]y=%C3%A9',
      '^\\/x\\x3Fy=%41',
      '^\\/x\\x{3f}y=%41',
      '^\\/x\\77y=%41',
      '^\\/x\\Q?y=%41\\E',
      '^\\/x(?:\\?y=%41|\\/z)',
      '^\\/x\\/[À-ÿ]',
      '^\\/scim\\/v2\\/(?P<kind>schemas)',
    ];
    for (const key of matchLowerCase)
      it(`accepts the key ${key}`, async () => {
        const { Plugin } = withKeys([key]);
        const { error } = await startup(Plugin);
        expect(error).to.equal(undefined);
      });

    it('refuses the handler when it gives no compiled keys to read', async () => {
      const dm = new DM();
      await dm.ready;
      const Plugin = class extends AuthLLNG {
        protected async loadHandler(): Promise<never> {
          return {
            init: async (): Promise<unknown> => ({}),
            run: (): void => undefined,
          } as never;
        }
      };
      const { error } = await startup(Plugin);
      expect(error?.message).to.include('not supported');
    });

    it('stops serving when a reloaded configuration brings one', async () => {
      const { Plugin, list } = withKeys(['^\\/api\\/v1']);
      const { plugin, error } = await startup(Plugin);
      expect(error).to.equal(undefined);
      list.push({ source: '^\\/scim\\/v2\\/Users' });

      const app = express();
      app.use(plugin.authMethod.bind(plugin) as RequestHandler);
      app.get('/api/v1/ldap/users', (_req, res) => {
        res.json({});
      });
      await request(app).get('/api/v1/ldap/users').expect(503);
    });
  });

  describe('with the real handler', function () {
    let llng: LlngModule | undefined;
    let fixture: LlngFixture;
    let app: Express;
    let bob: string;
    let carol: string;
    let guest: string;

    before(async function () {
      llng = await loadLlng();
      if (!llng) return this.skip();
      fixture = llngFixture({
        '^/api/v1/ldap/users': '/\\bhr\\b/.test($groups)',
        '^/api/v1/ldap/groups/admins': '/\\badmins\\b/.test($groups)',
        '^/api/v1/ldap/groups/équipe': '/\\badmins\\b/.test($groups)',
        '^/api/v1/ldap/groups/[^/]+/members': '/\\badmins\\b/.test($groups)',
        '^/api/v1/ldap/organizations/[^?]+/members': '/\\bhr\\b/.test($groups)',
        '^/api/v1/ldap/areas/.+/members': '/\\bguests\\b/.test($groups)',
        '^/api/v1/ldap/areas/[^/]+\\?view=short$':
          '/\\bguests\\b/.test($groups)',
        '^/api/v1/ldap/areas/empty\\?$': '/\\bguests\\b/.test($groups)',
        '^/api/v1/ldap/organizations.$': '/\\bguests\\b/.test($groups)',
        '^/api/v1/ldap/titles/?$': '/\\bhr\\b/.test($groups)',
        // Refuses only guests, so that a refusal by `default` is covered too
        default: '!/\\bguests\\b/.test($groups)',
      });
      bob = fixture.session('bob-session', { uid: 'bob', groups: 'staff' });
      carol = fixture.session('carol-session', { uid: 'carol', groups: 'hr' });
      guest = fixture.session('guest-session', {
        uid: 'gus',
        groups: 'guests',
      });

      const dm = new DM();
      await dm.ready;
      dm.config.llng_ini = fixture.ini;
      const plugin = new AuthLLNG(dm);
      await plugin.api({} as Express);

      app = express();
      app.use(plugin.authMethod.bind(plugin) as RequestHandler);
      app.get('/api/v1/ldap/users{/:id}', (req, res) => {
        res.json({ path: req.path, id: req.params.id ?? null });
      });
      app.get('/api/v1/ldap/groups/:id', (req, res) => {
        res.json({ id: req.params.id });
      });
      app.get('/api/v1/ldap/groups/:id/members', (req, res) => {
        res.json({ membersOf: req.params.id });
      });
      app.get('/api/v1/ldap/organizations', (_req, res) => {
        res.json({});
      });
      app.get('/api/v1/ldap/organizations/:id/members', (req, res) => {
        res.json({ membersOf: req.params.id });
      });
      app.get('/api/v1/ldap/organizations/:id/rename', (req, res) => {
        res.json({ rename: req.params.id });
      });
      app.get('/api/v1/ldap/areas/:id{/:action}', (req, res) => {
        res.json(req.params);
      });
      app.get('/api/v1/ldap/titles', (_req, res) => {
        res.json({});
      });
    });

    after(async () => {
      if (llng) await llng.shutdown();
      fixture?.remove();
    });

    const get = (path: string, cookie: string): request.Test =>
      request(app).get(path).set('Host', llngVhost).set('Cookie', cookie);

    it('applies a location rule to the path whatever its case', async () => {
      await get('/api/v1/ldap/users', bob).expect(403);
      await get('/API/V1/LDAP/USERS', bob).expect(403);
      await get('/Api/V1/Ldap/Users/carol?x=Y', bob).expect(403);
      await get('/api/v1/ldap/organizations', bob).expect(200);
    });

    it('applies it to a letter sent percent-encoded', async () => {
      const res = await get('/api/v1/ldap/groups/%41dmins', carol);
      expect(res.status).to.equal(403);
      await get('/api/v1/ldap/groups/staff', carol).expect(200);
    });

    it('applies it to a non-ASCII letter whatever its case', async () => {
      await get('/api/v1/ldap/groups/%C3%A9quipe', carol).expect(403);
      await get('/api/v1/ldap/groups/%c3%a9quipe', carol).expect(403);
      await get('/api/v1/ldap/groups/%C3%89QUIPE', carol).expect(403);
    });

    it('does not let an encoded slash escape the key of its route', async () => {
      const groups = '/api/v1/ldap/groups';
      await get(`${groups}/a/members`, bob).expect(403);
      for (const slash of ['%2F', '%2f', '%252F', '%2F%2F'])
        await get(`${groups}/a${slash}b/members`, bob).expect(400);
      const res = await get(`${groups}/a%2Fb`, bob).expect(200);
      expect(res.body).to.deep.equal({ id: 'a/b' });
    });

    it('applies a key with [^?]+ to a slash in a name, not to the query', async () => {
      const organizations = '/api/v1/ldap/organizations';
      // The key grants carol and refuses bob, whom `default` grants
      const res = await get(`${organizations}/a%2Fb/members`, carol).expect(
        200
      );
      expect(res.body).to.deep.equal({ membersOf: 'a/b' });
      await get(`${organizations}/a%2Fb/members`, bob).expect(403);
      await get(`${organizations}/a/members?x=1`, bob).expect(403);
      await get(`${organizations}/a/rename?/members`, bob).expect(200);
    });

    it('does not let a query select the key of another route', async () => {
      const groups = '/api/v1/ldap/groups';
      // The key refuses bob, whom `default` grants
      await get(`${groups}/a?/members`, bob).expect(400);
      await get(`${groups}/a/members?/x`, bob).expect(403);
      await get(`${groups}/a?attributes=cn&base=ou=a/b`, bob).expect(200);
      // The key grants gus, whom `default` refuses
      const areas = '/api/v1/ldap/areas';
      await get(`${areas}/a/members?x=1`, guest).expect(200);
      await get(`${areas}/a/rename?x=1`, guest).expect(403);
      await get(`${areas}/a/rename?/members`, guest).expect(400);
    });

    it('applies a key testing the query on purpose', async () => {
      const areas = '/api/v1/ldap/areas';
      await get(`${areas}/a?view=short`, guest).expect(200);
      await get(`${areas}/a?view=long`, guest).expect(403);
      await get(`${areas}/a?/b?view=short`, guest).expect(403);
      await get(`${areas}/a?b?view=short`, guest).expect(400);
    });

    // lemonldap-ng-handler before 0.10.2 rejected a refusal by `default`,
    // and answered 503 (#855)
    it('answers 403 to a user the default rule refuses', async () => {
      await get('/api/v1/ldap/organizations', guest).expect(403);
      await get('/api/v1/ldap/organizations', bob).expect(200);
      await get('/api/v1/ldap/users', guest).expect(403);
    });

    it('routes the request as it was sent', async () => {
      const res = await get('/API/V1/LDAP/USERS/CaRoL', carol).expect(200);
      expect(res.body).to.deep.equal({
        path: '/API/V1/LDAP/USERS/CaRoL',
        id: 'CaRoL',
      });
    });

    // Sent raw: a client parsing the URL with WHATWG `URL` rewrites these
    // paths before sending, so they would never reach the server.
    describe('sent raw', () => {
      let server: http.Server;

      before(async () => {
        server = app.listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
      });

      after(() => {
        server?.close();
      });

      const raw = (
        path: string,
        cookie: string,
        method = 'GET'
      ): Promise<{ status: number; body: string }> =>
        new Promise((resolve, reject) => {
          const { port } = server.address() as AddressInfo;
          http
            .request(
              {
                host: '127.0.0.1',
                port,
                path,
                method,
                headers: { Host: llngVhost, Cookie: cookie },
              },
              res => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', chunk => (body += chunk));
                res.on('end', () =>
                  resolve({ status: res.statusCode ?? 0, body })
                );
              }
            )
            .on('error', reject)
            .end();
        });

      const refused = {
        'a dot segment': [
          '/api/v1/ldap/users/..',
          '/api/v1/ldap/users/%2e%2e',
          '/api/v1/ldap/users/%2E%2E',
          '/api/v1/ldap/users/.',
        ],
        'a literal backslash in the path': [
          `http://${llngVhost}/api\\v1\\ldap\\users`,
          '/api/v1/ldap/users/a\\b',
        ],
        'a literal "#"': ['/api/v1/ldap/titles#', '/api/v1/ldap/titles?x#'],
        'an empty path': ['?', '?x=/members', '?a%2Fb'],
        'a malformed host': [`http://${llngVhost};/api/v1/ldap/organizations`],
      };
      for (const [what, paths] of Object.entries(refused))
        it(`refuses ${what}`, async () => {
          for (const path of paths)
            expect((await raw(path, bob)).status, path).to.equal(400);
        });

      const users = '/api/v1/ldap/users';
      const served: Array<[string, string]> = [
        [`${users}/c%C3%A9line`, 'céline'],
        [`${users}/a%5Cb`, 'a\\b'],
        [`${users}/a%23b`, 'a#b'],
        [`${users}/a%2Fb`, 'a/b'],
        [`${users}/a%20b`, 'a b'],
        [
          `${users}/uid=o'brien,ou=a+b;c,dc=example`,
          "uid=o'brien,ou=a+b;c,dc=example",
        ],
        [`${users}/"<a>\`{b|c}^"`, '"<a>`{b|c}^"'],
        [`${users}/a..b`, 'a..b'],
        [`${users}/...`, '...'],
        [`${users}/john.doe@example.com`, 'john.doe@example.com'],
        [`${users}/carol?filter=a\\..\\b&next=/../x`, 'carol'],
        [`http://${llngVhost}${users}/carol?x=1`, 'carol'],
        [`http://${llngVhost}:8081${users}/o'{b}"`, 'o\'{b}"'],
      ];
      for (const [path, id] of served)
        it(`serves ${path}`, async () => {
          const { status, body } = await raw(path, carol);
          expect(status).to.equal(200);
          expect((JSON.parse(body) as { id: string }).id).to.equal(id);
          expect((await raw(path, bob)).status).to.equal(403);
        });

      it('does not refuse the other request targets', async () => {
        // The router serves none of them; the answer is its own
        expect((await raw('//api/v1/ldap/organizations', bob)).status).to.equal(
          404
        );
        expect((await raw(`http://${llngVhost}`, bob)).status).to.equal(404);
        expect((await raw('*', bob, 'OPTIONS')).status).to.not.equal(400);
      });

      // supertest drops the "?" of an empty query
      it('reads an empty query as any other', async () => {
        for (const [path, status] of [
          ['/api/v1/ldap/organizations?', 400],
          ['/api/v1/ldap/areas/empty?', 200],
          ['/api/v1/ldap/areas/empty', 403],
          ['/api/v1/ldap/titles?', 403],
        ] as const)
          expect((await raw(path, guest)).status, path).to.equal(status);
      });

      it('applies a key ending with /?$ with and without a final slash', async () => {
        for (const path of ['/api/v1/ldap/titles', '/api/v1/ldap/titles/']) {
          expect((await raw(path, bob)).status, path).to.equal(403);
          expect((await raw(path, carol)).status, path).to.equal(200);
        }
      });
    });
  });
});
