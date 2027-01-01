import { expect } from 'chai';
import express from 'express';
import type { Express, RequestHandler } from 'express';
import request from 'supertest';

import { DM } from '../../../src/bin';
import AuthLLNG from '../../../src/plugins/auth/llng';
import { llngVhost } from '../../helpers/llngHandler';

const groups = '/api/v1/ldap/groups';

/** The routes a slash in a group name, or a query, can be confused between */
const routes = (plugin: AuthLLNG): Express => {
  const app = express();
  app.use(plugin.authMethod.bind(plugin) as RequestHandler);
  app.get(`${groups}/:cn`, (req, res) => {
    res.json({ cn: req.params.cn });
  });
  app.get(`${groups}/:cn/members`, (req, res) => {
    res.json({ membersOf: req.params.cn });
  });
  app.get(`${groups}/:cn/rename`, (req, res) => {
    res.json({ rename: req.params.cn });
  });
  return app;
};

// llngPathCase.test.ts holds the cases run with the real handler, which one
// process initializes only once
describe('LemonLDAP::NG location rules, the encoded slash and the query', () => {
  /** The plugin's routes, behind a handler holding `keys`, and its warnings */
  const serve = async (
    keys: string[],
    instance: Record<string, unknown> = {}
  ): Promise<{ app: Express; list: RegExp[]; warnings: string[] }> => {
    const list = keys.map(key => new RegExp(key, 'i'));
    const handler = {
      init: async (): Promise<unknown> => ({
        tsv: { locationRegexp: { [llngVhost]: list } },
        resolveAlias: (req: { headers: { host: string } }): string =>
          req.headers.host === 'alias.example.com'
            ? llngVhost
            : req.headers.host,
        ...instance,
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
    const dm = new DM();
    await dm.ready;
    const plugin = new Plugin(dm);
    const warnings: string[] = [];
    plugin.logger = Object.create(plugin.logger, {
      warn: { value: (message: string) => warnings.push(message) },
    }) as typeof plugin.logger;
    await plugin.api({} as Express);
    return { app: routes(plugin), list, warnings };
  };

  const status = async (
    app: Express,
    path: string,
    host = llngVhost
  ): Promise<number> => (await request(app).get(path).set('Host', host)).status;

  const members = `^${groups}/[^/]+/members`;

  const refused: Array<[string, string[], string]> = [
    ['a key missed by the slash', [members], '/a%2Fb/members'],
    ['a lower-case encoding', [members], '/a%2fb/members'],
    ['a nested encoding', [members], '/a%252Fb/members'],
    ['a deeper one', [members], '/a%25252fb/members'],
    ['a capital in the path', [members], '/A%2FB/Members'],
    ['a query', [members], '/a%2Fb/members?x=1'],
    ['repeated slashes', [members], '/a%2F%2Fb/members'],
    ['a name that is a slash', [members], '/%2F/members'],
    ['a slash ending the name', [`^${groups}/[^/]+$`], '/a%2F'],
    ['a key with [^/]*', [`^${groups}/[^/]*/members`], '/a%2Fb/members'],
    ['a key gained by the slash', [members], '/a%2Fmembers'],
    ['a narrow key gained', [`^${groups}/[\\w-]+/members`], '/a%2Fmembers'],
    ['a class with a slash', [`^${groups}/[\\w/-]+/members`], '/a%2Fb/members'],
    ['a name spelled in a key', [`^${groups}/a/b/`], '/a%2Fb/members'],
    [
      'a later key instead of the first',
      [members, `^${groups}/`],
      '/a%2Fb/members',
    ],
    [
      'the same key written twice',
      [`^${groups}/a/b`, members, `^${groups}/a/b`, `^${groups}`],
      '/a%2Fb/members',
    ],
  ];
  for (const [what, keys, path] of refused)
    it(`refuses ${what}`, async () => {
      const { app } = await serve(keys);
      expect(await status(app, groups + path)).to.equal(400);
    });

  const served: Array<[string, string[], string]> = [
    ['a key with [^?]+', [`^${groups}/[^?]+/members`], '/a%2Fb/members'],
    ['a key accepting a slash', [`^${groups}/.+/members`], '/a%2Fb/members'],
    ['a name spelled with [^?]', [`^${groups}/a[^?]b/`], '/a%2Fb/members'],
    ['a prefix', [`^${groups}`], '/a%2Fb/members'],
    ['a first key covering both', [`^${groups}`, members], '/a%2Fb/members'],
    ['keys matching neither', ['^/scim/v2'], '/a%2Fb/members'],
    ['a virtual host with no key', [], '/a%2Fb/members'],
    // As for any character the class does not list
    ['a narrow class', [`^${groups}/[\\w-]+/members`], '/a%2Fb/members'],
    ['a %2F in the query only', [members], '/a/members?x=b%2Fc'],
    ['a key on the query', ['\\?x=b%2Fc$'], '/a%2Fb/members?x=b%2Fc'],
    // Decoded five times at most, as the handler does
    ['a slash left encoded', [members], '/a%2525252525252Fb/members'],
  ];
  for (const [what, keys, path] of served)
    it(`serves ${what}`, async () => {
      const { app, warnings } = await serve(keys);
      expect(await status(app, groups + path)).to.equal(200);
      expect(warnings).to.deep.equal([]);
    });

  it('tells the operator which rules and what to write', async () => {
    const { app, list, warnings } = await serve([members]);
    await status(app, `${groups}/a%2Fb/members`);
    expect(warnings).to.have.length(1);
    expect(warnings[0]).to.include(list[0].source);
    expect(warnings[0]).to.include('default');
    expect(warnings[0]).to.include('[^?]+');
  });

  it('reads the rules of the virtual host an alias names', async () => {
    const { app } = await serve([members]);
    const alias = 'alias.example.com';
    expect(await status(app, `${groups}/a%2Fb/members`, alias)).to.equal(400);
    expect(await status(app, `${groups}/a%2Fb`, alias)).to.equal(200);
  });

  it('reads the rules again when the configuration reloads', async () => {
    const { app, list } = await serve([]);
    expect(await status(app, `${groups}/a%2Fb/members`)).to.equal(200);
    list.push(new RegExp(members, 'i'));
    expect(await status(app, `${groups}/a%2Fb/members`)).to.equal(400);
  });

  describe('with a query', () => {
    const explicit = `^${groups}/[^/]+\\?.*admin`;
    const loose = `^${groups}/.+/members`;

    const refused: Array<[string, string[], string]> = [
      ['a segment run past it', [members], '/a?/members'],
      ['a path run past it', [loose], '/a/rename?/members'],
      ['a value holding a path', [loose], '/a?base=x/members'],
      ['another rule for the path', [members, `^${groups}/`], '/a?/members'],
      ['an earlier rule', [`^${groups}/a.b`, `^${groups}/`], '/a?b'],
      ['a second "?"', [members], '/a?b?/members'],
      ['a missing name', [`^${groups}/[^/]+$`], '/?attributes=cn'],
      ['a key with no anchor', ['members'], '/a?attributes=members'],
      ['a class listing a "?"', [`^${groups}/[\\w?-]+/members`], '/a?/members'],
      ['a range holding a "?"', [`^${groups}/[!-~]+/members`], '/a?/members'],
      ['a narrow range', [`^${groups}/a[:-?]/members`], '/a?/members'],
      ['a wide range', [`^${groups}/a[?-_]/members`], '/a?/members'],
      ['a negated class', [`^${groups}/a\\W/members`], '/a?/members'],
      [
        'an explicit "?" matching another one',
        [`^${groups}/.+/members\\?x=1`],
        '/a/rename?/members?x=1',
      ],
      [
        'an explicit "?" in another branch',
        [`^${groups}/[^/]+(?:/members|\\?debug)`],
        '/a?/members',
      ],
      [
        'the same, with a second "?"',
        [`^${groups}/[^/]+(?:/members|\\?debug)`],
        '/a?/members?debug',
      ],
      ['an optional "?"', [`^${groups}/a\\??.b`], '/a?b'],
      // The key matches the path read by the handler, not the one routed
      [
        'an encoded slash as well',
        [`^${groups}/.+/b/members`],
        '/a%2Fb/members?x/b/members',
      ],
    ];
    for (const [what, keys, path] of refused)
      it(`refuses ${what}`, async () => {
        const { app, warnings } = await serve(keys);
        expect(await status(app, groups + path)).to.equal(400);
        expect(warnings).to.have.length(1);
      });

    const served: Array<[string, string[], string]> = [
      ['a prefix', [`^${groups}`], '/a?attributes=cn,mail&match=*a*'],
      ['a segment', [members], '/a/members?base=ou=a/b'],
      ['a value holding a path', [members], '/a?next=/x/members'],
      ['a path holding one', [loose], '/a/members?next=/x/members'],
      ['a key with [^/?]+', [`^${groups}/[^/?]+/members`], '/a?/members'],
      ['a key with [^?]+', [`^${groups}/[^?]+/members`], '/a/rename?/members'],
      ['a key ending with $', [`^${groups}/a$`, `^${groups}`], '/a?x=1'],
      ['a key ending with \\b', [`^${groups}/a\\b`], '/a?x=1'],
      ['keys matching neither', ['^/scim/v2'], '/a?/members'],
      ['a virtual host with no key', [], '/a?/members'],
      ['an encoded "?" in a name', [members], '/a%3Fb/members'],
      // Keys testing the query on purpose
      ['an explicit "?"', [`^${groups}/a\\?x=1`], '/a?x=1'],
      ['one in a class', [`^${groups}/a[?]x=1`], '/a?x=1'],
      ['an encoded one', [`^${groups}/a\\x3Fx=1`], '/a?x=1'],
      ['an optional one', [`^${groups}/a(?:\\?.*)?$`], '/a?x=1'],
      ['one after a wildcard', [explicit], '/a?admin'],
      ['one, and a second "?"', [explicit], '/a?b?admin'],
      ['one, and a path before a "?"', [explicit], '/a?/b?admin'],
      ['two', [`^${groups}/a\\?.*\\?x`], '/a?b?x'],
      [
        'one branch of a key',
        [`^${groups}/[^/]+(?:/members|\\?debug)`],
        '/a?debug',
      ],
      ['a first parameter', ['[?&]debug=1'], '/a?debug=1'],
      ['a later parameter', ['[?&]debug=1(?:&|$)'], '/a?x=1&debug=1&y=2'],
    ];
    for (const [what, keys, path] of served)
      it(`serves ${what}`, async () => {
        const { app, warnings } = await serve(keys);
        expect(await status(app, groups + path)).to.equal(200);
        expect(warnings).to.deep.equal([]);
      });

    it('tells the operator which rules and what to write', async () => {
      const { app, list, warnings } = await serve([members, `^${groups}/`]);
      await status(app, `${groups}/a?/members`);
      expect(warnings).to.have.length(1);
      expect(warnings[0]).to.include(list[0].source);
      expect(warnings[0]).to.include(`selects ${list[1].source} (`);
      expect(warnings[0]).to.include('[^/?]+');
    });

    it('reads a bounded part of a long query', async () => {
      const { app } = await serve([loose]);
      const long = '&a'.repeat(4000);
      const started = Date.now();
      expect(await status(app, `${groups}/a?${long}/members`)).to.equal(400);
      expect(Date.now() - started).to.be.below(1000);
    });
  });

  it('refuses only such paths when the rules cannot be read', async () => {
    const unknown = await serve([]);
    const host = 'other.example.com';
    expect(await status(unknown.app, `${groups}/a%2Fb/members`, host)).to.equal(
      400
    );
    expect(await status(unknown.app, `${groups}/a/members`, host)).to.equal(
      200
    );
    expect(await status(unknown.app, `${groups}/a?x=1`, host)).to.equal(400);
    const unresolved = await serve([], { resolveAlias: undefined });
    expect(await status(unresolved.app, `${groups}/a%2Fb`)).to.equal(400);
    expect(await status(unresolved.app, `${groups}/a`)).to.equal(200);
  });
});
