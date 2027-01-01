import { readdirSync, readFileSync } from 'node:fs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { expect } from 'chai';

import type { Config } from '../../../src/config/args';
import Saml from '../../../src/plugins/auth/saml';
import {
  BASE_URL,
  Browser,
  EMAIL,
  IDP,
  idpMetadata,
  lassoOrSkip,
  SP,
  TRANSIENT,
  World,
} from '../../helpers/samlProvider';

const SESSION = '__Host-ldap-rest-saml';

describe('SAML', function () {
  let world: World;

  before(async function () {
    world = new World(await lassoOrSkip(this));
  });
  afterEach(() => world?.closeServers());
  after(() => world?.files.remove());

  const whoAmI = async (browser: Browser) =>
    (await browser.open('/api/whoami', { Accept: 'application/json' })).body;

  /** The warnings a plugin logs from now on */
  const warningsOf = (saml: Saml): string[] => {
    const logged: string[] = [];
    const plugin = saml as unknown as { logger: object };
    plugin.logger = Object.assign(Object.create(plugin.logger), {
      warn: (message: string) => logged.push(message),
    });
    return logged;
  };

  describe('login', () => {
    it('should send a page to the provider, and back to it once logged in', async () => {
      const { browser } = await world.server();

      const start = await browser.open('/api/whoami?a=1&b=2');
      expect(start.status).to.equal(302);
      expect(start.headers.location.startsWith(`${IDP}/sso?`)).to.equal(true);
      expect(start.headers.location).to.match(/[?&]Signature=/);
      expect(
        new URL(start.headers.location).searchParams.get('SigAlg')
      ).to.match(/rsa-sha256$/);
      expect(start.headers['cache-control']).to.equal('no-store');

      const { form } = await world.answer(browser, start.headers.location);
      const res = await browser.post('/saml/acs', form);
      expect(res.status).to.equal(303);
      expect(res.headers.location).to.equal(`${BASE_URL}/api/whoami?a=1&b=2`);
      expect(await whoAmI(browser)).to.deep.equal({
        user: 'alice@example.test',
        userName: 'alice@example.test',
      });
    });

    it('should answer 401 to a call, which cannot follow a login', async () => {
      const { browser } = await world.server();
      const calls: Record<string, string>[] = [
        { Accept: '*/*' },
        { Accept: 'application/json' },
        { Accept: 'text/html', 'Sec-Fetch-Mode': 'cors' },
      ];
      for (const headers of calls)
        expect((await browser.open('/api/whoami', headers)).status).to.equal(
          401
        );
      const posted = await browser.request
        .post('/api/whoami')
        .set('Accept', 'text/html');
      expect(posted.status).to.equal(401);
    });

    it('should protect its cookies', async () => {
      const { browser } = await world.server();
      const start = await browser.open('/api/whoami');
      const pending = [...browser.cookies.values()][0].line;
      expect(pending)
        .to.include('Path=/saml/acs')
        .and.include('HttpOnly')
        .and.include('Secure')
        .and.include('SameSite=None');
      expect(pending.length).to.be.below(4096);

      const { form } = await world.answer(browser, start.headers.location);
      await browser.post('/saml/acs', form);
      expect([...browser.cookies.keys()]).to.deep.equal([SESSION]);
      expect(browser.cookies.get(SESSION)?.line)
        .to.include('Path=/;')
        .and.include('HttpOnly')
        .and.include('Secure')
        .and.include('SameSite=Lax')
        .and.not.include('Domain');
    });

    it('should let two tabs log in at once', async () => {
      const { browser } = await world.server();
      const one = await browser.open('/api/one');
      const two = await browser.open('/api/two');
      for (const [start, page] of [
        [one, '/api/one'],
        [two, '/api/two'],
      ] as const) {
        const { form } = await world.answer(browser, start.headers.location);
        const res = await browser.post('/saml/acs', form);
        expect(res.headers.location).to.equal(BASE_URL + page);
      }
    });

    it('should start from its own route too', async () => {
      const { browser } = await world.server();
      const { res } = await world.login(browser, '/saml/login');
      expect(res.status).to.equal(303);
      expect(res.headers.location).to.equal(`${BASE_URL}/`);
    });

    it('should leave the provider ten minutes', async () => {
      const real = Date.now;
      for (const [minutes, status] of [
        [9, 303],
        [11, 403],
      ]) {
        const { browser } = await world.server();
        const start = await browser.open('/api/whoami');
        const { form } = await world.answer(browser, start.headers.location);
        Date.now = () => real() + minutes * 60_000;
        try {
          expect((await browser.post('/saml/acs', form)).status).to.equal(
            status
          );
        } finally {
          Date.now = real;
        }
        await world.closeServers();
      }
    });

    it('should never come back to another site', async () => {
      const { browser } = await world.server();
      const { res } = await world.login(browser, '//evil.example/x');
      expect(new URL(res.headers.location).origin).to.equal(BASE_URL);
    });

    it('should keep only a digest of the session cookie', async () => {
      const { browser } = await world.server({
        storage_file_directory: world.files.path('digest'),
      });
      await world.login(browser);
      const id = browser.cookies.get(SESSION)?.value as string;
      const dir = world.files.path('digest');
      const kept = readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry =>
          readFileSync(`${entry.parentPath}/${entry.name}`, 'utf8')
        );
      expect(kept.some(text => text.includes('alice'))).to.equal(true);
      expect(kept.some(text => text.includes(id))).to.equal(false);
    });

    it('should accept a response larger than the default form limit', async () => {
      const { browser } = await world.server();
      const { res } = await world.login(browser, '/api/whoami', {
        attributes: [
          {
            name: 'groups',
            values: Array.from(
              { length: 1500 },
              (_, i) => `cn=group${i},ou=groups`
            ),
          },
        ],
      });
      expect(res.status).to.equal(303);
    });
  });

  describe('refuses', () => {
    const refused = async (
      browser: Browser,
      form: Record<string, string>
    ): Promise<void> => {
      const res = await browser.post('/saml/acs', form);
      expect(res.status).to.equal(403);
      expect(res.body.error).to.equal('SAML login refused');
      expect(browser.cookies.has(SESSION)).to.equal(false);
    };

    it('a response replayed with a copy of the cookie', async () => {
      const { browser } = await world.server();
      const start = await browser.open('/api/whoami');
      const thief = new Browser(browser.request);
      for (const [name, cookie] of browser.cookies)
        thief.cookies.set(name, cookie);
      const { form } = await world.answer(browser, start.headers.location);

      expect((await browser.post('/saml/acs', form)).status).to.equal(303);
      await refused(thief, form);
    });

    it('a response another browser asked for', async () => {
      const { browser } = await world.server();
      const start = await browser.open('/api/whoami');
      const { form } = await world.answer(browser, start.headers.location);
      await refused(new Browser(browser.request), form);
    });

    it('a response to another request of this browser', async () => {
      const { browser } = await world.server();
      const one = await browser.open('/api/one');
      const two = await browser.open('/api/two');
      const { form } = await world.answer(browser, one.headers.location);
      const RelayState = new URL(two.headers.location).searchParams.get(
        'RelayState'
      ) as string;
      await refused(browser, { ...form, RelayState });
    });

    it('a login cookie moved to another RelayState', async () => {
      const { browser } = await world.server();
      const start = await browser.open('/api/whoami');
      const { form } = await world.answer(browser, start.headers.location);
      const [[, cookie]] = [...browser.cookies];
      const other = '00000000-0000-4000-8000-000000000000';
      browser.cookies.set(`ldap-rest-saml-${other}`, cookie);
      await refused(browser, { ...form, RelayState: other });
    });

    it('a modified response', async () => {
      const { browser } = await world.server();
      const start = await browser.open('/api/whoami');
      const { form } = await world.answer(browser, start.headers.location);
      const xml = Buffer.from(form.SAMLResponse, 'base64').toString();
      const forged = xml.replaceAll('alice@', 'admin@');
      expect(forged).to.not.equal(xml);
      await refused(browser, {
        ...form,
        SAMLResponse: Buffer.from(forged).toString('base64'),
      });
    });

    it('a response with its signatures removed', async () => {
      const { browser } = await world.server();
      const start = await browser.open('/api/whoami');
      const { form } = await world.answer(browser, start.headers.location);
      const xml = Buffer.from(form.SAMLResponse, 'base64').toString();
      const bare = xml.replace(
        /<(?:\w+:)?Signature\b[\s\S]*?<\/(?:\w+:)?Signature>/g,
        ''
      );
      expect(bare).to.not.equal(xml);
      await refused(browser, {
        ...form,
        SAMLResponse: Buffer.from(bare).toString('base64'),
      });
    });

    it('a response signed by another key', async () => {
      const { browser } = await world.server();
      const start = await browser.open('/api/whoami');
      const { form } = await world.answer(
        browser,
        start.headers.location,
        {},
        world.files.pair('rogue')
      );
      await refused(browser, form);
    });

    it('a form without a response or a RelayState', async () => {
      const { browser } = await world.server();
      for (const form of [{}, { SAMLResponse: 'x' }, { RelayState: 'x' }])
        expect(
          (await browser.post('/saml/acs', form as Record<string, string>))
            .status
        ).to.equal(400);
    });

    it('a transient NameID, which names nobody twice', async () => {
      const { browser } = await world.server();
      const start = await browser.open('/api/whoami');
      const { form } = await world.answer(browser, start.headers.location, {
        nameId: '_abc',
        format: TRANSIENT,
      });
      await refused(browser, form);
    });

    it('an assertion for another audience, and says so in the log', async () => {
      const { browser, saml } = await world.server();
      const start = await browser.open('/api/whoami');
      // The provider knows this server by another name, and checks no signature
      const old = 'urn:old-name';
      const metadata = await browser.metadata();
      browser.metadata = async () =>
        metadata
          .replace(`entityID="${SP}"`, `entityID="${old}"`)
          .replace('AuthnRequestsSigned="true"', 'AuthnRequestsSigned="false"');
      const url = new URL(start.headers.location);
      const request = inflateRawSync(
        Buffer.from(url.searchParams.get('SAMLRequest') as string, 'base64')
      ).toString();
      expect(request).to.include(SP);
      const renamed = new URLSearchParams({
        SAMLRequest: deflateRawSync(request.replace(SP, old)).toString(
          'base64'
        ),
        RelayState: url.searchParams.get('RelayState') as string,
      });
      const { form } = await world.answer(browser, `${IDP}/sso?${renamed}`);
      const logged = warningsOf(saml);
      await refused(browser, form);
      expect(logged.join()).to.match(/intended for another audience/);
    });

    it('a user attribute that is missing or has two values', async () => {
      const { browser } = await world.server({ saml_user_attribute: 'uid' });
      for (const attributes of [
        [],
        [{ name: 'uid', values: ['alice', 'admin'] }],
        [
          { name: 'uid', values: ['alice'] },
          { name: 'uid', values: ['admin'] },
        ],
      ]) {
        const start = await browser.open('/api/whoami');
        const { form } = await world.answer(browser, start.headers.location, {
          attributes,
        });
        await refused(browser, form);
      }
    });
  });

  describe('identity', () => {
    it('should come from the attributes, whatever the NameID', async () => {
      const { browser } = await world.server({
        saml_user_attribute: 'uid',
        saml_username_attribute: 'mail',
      });
      await world.login(browser, '/api/whoami', {
        nameId: '_abc',
        format: TRANSIENT,
        attributes: [
          { name: 'uid', values: ['alice'] },
          { name: 'mail', values: ['a@example.test'] },
        ],
      });
      expect(await whoAmI(browser)).to.deep.equal({
        user: 'alice',
        userName: 'a@example.test',
      });
    });

    it('should find an attribute by its friendly name', async () => {
      const { browser } = await world.server({ saml_user_attribute: 'uid' });
      await world.login(browser, '/api/whoami', {
        attributes: [
          {
            name: 'urn:oid:0.9.2342.19200300.100.1.1',
            friendlyName: 'uid',
            values: ['alice'],
          },
        ],
      });
      expect((await whoAmI(browser)).user).to.equal('alice');
    });

    it('should fall back to req.user without the name attribute', async () => {
      const { browser } = await world.server({
        saml_username_attribute: 'mail',
      });
      await world.login(browser);
      expect((await whoAmI(browser)).userName).to.equal('alice@example.test');
    });
  });

  describe('session', () => {
    it('should end with its lifetime', async () => {
      const { browser } = await world.server({ saml_session_lifetime: 1 });
      await world.login(browser);
      const held = new Map(browser.cookies);
      expect((await whoAmI(browser)).user).to.equal('alice@example.test');
      await new Promise(resolve => setTimeout(resolve, 1100));
      for (const [name, cookie] of held) browser.cookies.set(name, cookie);
      const res = await browser.open('/api/whoami', { Accept: '*/*' });
      expect(res.status).to.equal(401);
    });

    it('should end when the provider says, a value imitating it aside', async () => {
      const until = (ms: number): string => new Date(ms).toISOString();
      const inOneHour = Date.now() + 3600_000;
      const answering = async (
        end: string
      ): Promise<{ browser: Browser; logged: string }> => {
        const { browser, saml } = await world.server();
        const logged = warningsOf(saml);
        const held = saml as unknown as { lasso: typeof import('lasso.js') };
        const assertion = `<saml:Assertion><saml:AttributeValue>AuthnStatement SessionNotOnOrAfter="${until(0)}"</saml:AttributeValue><saml:AuthnStatement AuthnInstant="x" SessionNotOnOrAfter="${end}"/></saml:Assertion>`;
        held.lasso = {
          ...held.lasso,
          Login: class extends held.lasso.Login {
            get session(): InstanceType<typeof held.lasso.Session> | null {
              const dump = super.session?.dump() ?? null;
              return { dump: () => dump, getAssertions: () => [assertion] };
            }
          },
        };
        await world.login(browser);
        await world.closeServers();
        return { browser, logged: logged.join() };
      };

      const line = (await answering(until(inOneHour))).browser.cookies.get(
        SESSION
      )?.line as string;
      const expires = Date.parse(/Expires=([^;]+)/.exec(line)?.[1] as string);
      expect(Math.abs(expires - inOneHour)).to.be.below(2000);
      for (const [end, reason] of [
        [until(Date.now() - 1000), /the session is over/],
        ['not a date', /SessionNotOnOrAfter is not a date/],
      ] as const) {
        const { browser, logged } = await answering(end);
        expect(browser.cookies.has(SESSION)).to.equal(false);
        expect(logged).to.match(reason);
      }
    });

    it('should replace the one the browser held', async () => {
      const { browser } = await world.server();
      const one = await browser.open('/api/one');
      const two = await browser.open('/api/two');
      const old = new Browser(browser.request);
      await browser.post(
        '/saml/acs',
        (await world.answer(browser, one.headers.location)).form
      );
      for (const [name, cookie] of browser.cookies)
        old.cookies.set(name, cookie);
      // Same site, so that the browser sends the session it holds
      for (const cookie of browser.cookies.values()) cookie.sameSite = 'none';
      await browser.post(
        '/saml/acs',
        (await world.answer(browser, two.headers.location)).form
      );
      expect((await whoAmI(browser)).user).to.equal('alice@example.test');
      expect(await whoAmI(old)).to.not.have.property('user');
    });

    it('should replace it when the provider is on another site', async () => {
      const { browser } = await world.server();
      await world.login(browser);
      const old = new Browser(browser.request);
      for (const [name, cookie] of browser.cookies)
        old.cookies.set(name, cookie);
      expect((await whoAmI(old)).user).to.equal('alice@example.test');

      const { res } = await world.login(browser, '/saml/login');
      expect(res.status).to.equal(303);
      expect((await whoAmI(browser)).user).to.equal('alice@example.test');
      expect(await whoAmI(old)).to.not.have.property('user');
    });

    it('should refuse everyone while the store does not answer', async () => {
      const { browser, storage } = await world.server();
      await world.login(browser);
      storage.store.get = () => Promise.reject(new Error('down'));
      const res = await browser.open('/api/whoami');
      expect(res.status).to.equal(500);
      expect(res.body).to.not.have.property('user');
    });

    it('should not serve a change another site asks for', async () => {
      const { browser } = await world.server();
      await world.login(browser);
      const cookie = `${SESSION}=${browser.cookies.get(SESSION)?.value}`;
      const post = (site: string) =>
        browser.request
          .post('/api/whoami')
          .set({ Cookie: cookie, 'Sec-Fetch-Site': site });
      expect((await post('cross-site')).status).to.equal(403);
      expect((await post('same-origin')).status).to.equal(200);
    });
  });

  describe('logout', () => {
    it('should end the session here and at the provider', async () => {
      const { browser } = await world.server();
      const { login } = await world.login(browser);
      const held = new Map(browser.cookies);

      const res = await browser.open('/saml/logout');
      expect(res.status).to.equal(302);
      expect(res.headers.location.startsWith(`${IDP}/slo?`)).to.equal(true);
      expect(new URL(res.headers.location).searchParams.get('SigAlg')).to.match(
        /rsa-sha256$/
      );
      await world.readLogout(browser, login, res.headers.location);

      expect(browser.cookies.size).to.equal(0);
      for (const [name, cookie] of held) browser.cookies.set(name, cookie);
      expect(await whoAmI(browser)).to.not.have.property('user');
    });

    it('should show a page when the provider takes no logout', async () => {
      const { browser } = await world.server({
        saml_idp_metadata_file: world.files.path(
          'no-slo.xml',
          idpMetadata(world.idpCertificate, false)
        ),
      });
      await world.login(browser);
      const res = await browser.open('/saml/logout');
      expect(res.status).to.equal(200);
      expect(res.text).to.include('logged out');
      expect(browser.cookies.size).to.equal(0);
    });

    it('should refuse a link of another site', async () => {
      const { browser } = await world.server();
      await world.login(browser);
      const res = await browser.open('/saml/logout', {
        'Sec-Fetch-Site': 'cross-site',
      });
      expect(res.status).to.equal(403);
      expect((await whoAmI(browser)).user).to.equal('alice@example.test');
    });

    it('should honour a logout the provider asks', async () => {
      const { browser } = await world.server();
      const { login } = await world.login(browser);
      const held = new Map(browser.cookies);
      const url = await world.logoutRequest(browser, login);
      const res = await browser.open(url);
      expect(res.status).to.equal(302);
      expect(res.headers.location).to.match(/[?&]SAMLResponse=/);
      for (const [name, cookie] of held) browser.cookies.set(name, cookie);
      expect(await whoAmI(browser)).to.not.have.property('user');
    });

    it('should not end the session of someone else', async () => {
      const { browser } = await world.server();
      const { login } = await world.login(browser);
      const other = new Browser(browser.request);
      await world.login(other, '/api/whoami', { nameId: 'bob@example.test' });
      const res = await other.open(await world.logoutRequest(browser, login));
      expect(res.status).to.equal(302);
      expect((await whoAmI(other)).user).to.equal('bob@example.test');
    });

    /** What the answer to a logout request says */
    const statusOf = (xml: string): string =>
      [...xml.matchAll(/StatusCode[^>]*Value="[^"]*:([^":]+)"/g)]
        .map(([, status]) => status)
        .join();
    const redirected = (res: { headers: Record<string, string> }): string =>
      statusOf(
        inflateRawSync(
          Buffer.from(
            new URL(res.headers.location).searchParams.get(
              'SAMLResponse'
            ) as string,
            'base64'
          )
        ).toString()
      );
    const soap = (browser: Browser, envelope: string) =>
      browser.request
        .post('/saml/slo/soap')
        .set('Content-Type', 'text/xml')
        .send(envelope)
        .buffer(true)
        .parse((res, done) => {
          let text = '';
          res.on('data', chunk => (text += chunk));
          res.on('end', () => done(null, text));
        });

    it("should honour a logout the provider's server asks", async () => {
      const { browser } = await world.server();
      const { login } = await world.login(browser);
      const other = new Browser(browser.request);
      await world.login(other);
      const { url, envelope } = await world.soapLogout(browser, login);
      expect(url).to.equal(`${BASE_URL}/saml/slo/soap`);

      const res = await soap(browser, envelope);
      expect(res.status).to.equal(200);
      expect(res.headers['content-type']).to.match(/^text\/xml/);
      expect(res.body).to.include('Envelope');
      expect(statusOf(res.body as string)).to.equal('Success');
      expect(await whoAmI(browser)).to.not.have.property('user');
      // The same person, through another session at the provider
      expect((await whoAmI(other)).user).to.equal('alice@example.test');
    });

    it('should refuse an unsigned or altered SOAP request', async () => {
      const { browser } = await world.server();
      const { login } = await world.login(browser);
      const { envelope } = await world.soapLogout(browser, login);
      const unsigned = envelope.replace(
        /<(\w+:)?Signature\b[\s\S]*<\/(\w+:)?Signature>/,
        ''
      );
      expect(unsigned).to.not.equal(envelope);
      for (const [message, status] of [
        [unsigned, 403],
        [envelope.replace('SessionIndex>_', 'SessionIndex>_0'), 403],
        ['<x/>', 403],
        ['', 400],
        [new URL(world.signedLogout('x', [])).search.slice(1), 400],
      ] as const)
        expect((await soap(browser, message)).status).to.equal(status);
      expect((await whoAmI(browser)).user).to.equal('alice@example.test');
    });

    it('should honour it without the session cookie', async () => {
      const { browser } = await world.server();
      const { login } = await world.login(browser);
      const res = await new Browser(browser.request).open(
        await world.logoutRequest(browser, login)
      );
      expect(redirected(res)).to.equal('Success');
      expect(await whoAmI(browser)).to.not.have.property('user');
    });

    it('should end every session of a NameID named without an index', async () => {
      const { browser } = await world.server();
      const second = new Browser(browser.request);
      const bob = new Browser(browser.request);
      await world.login(browser);
      await world.login(second);
      await world.login(bob, '/api/whoami', { nameId: 'bob@example.test' });

      const url = world.signedLogout('alice@example.test', []);
      const res = await new Browser(browser.request).open(url);
      expect(redirected(res)).to.equal('Success');
      expect(await whoAmI(browser)).to.not.have.property('user');
      expect(await whoAmI(second)).to.not.have.property('user');
      expect((await whoAmI(bob)).user).to.equal('bob@example.test');

      // Nor the sessions to come
      await world.login(browser);
      expect((await whoAmI(browser)).user).to.equal('alice@example.test');
    });

    it('should end every session a request lists', async () => {
      const { browser } = await world.server();
      const browsers = [0, 1, 2].map(() => new Browser(browser.request));
      const indexes: string[] = [];
      for (const each of browsers) {
        const { login } = await world.login(each);
        const { envelope } = await world.soapLogout(each, login);
        indexes.push(/SessionIndex>([^<]+)</.exec(envelope)?.[1] as string);
      }
      expect(new Set(indexes).size).to.equal(3);
      const res = await browser.open(
        world.signedLogout('alice@example.test', [
          'unknown',
          ...indexes.slice(1),
        ])
      );
      expect(redirected(res)).to.equal('Success');
      const left = await Promise.all(browsers.map(whoAmI));
      expect(left.map(({ user }) => user)).to.deep.equal([
        'alice@example.test',
        undefined,
        undefined,
      ]);
    });

    it('should say it failed for a session it does not know', async () => {
      const { browser } = await world.server();
      await world.login(browser);
      for (const url of [
        world.signedLogout('nobody@example.test', []),
        world.signedLogout('alice@example.test', ['unknown']),
      ])
        expect(redirected(await browser.open(url))).to.match(/RequestDenied/);
      expect((await whoAmI(browser)).user).to.equal('alice@example.test');
    });

    it('should not say it succeeded when the store does not answer', async () => {
      const { browser, storage } = await world.server();
      const { login } = await world.login(browser);
      const { envelope } = await world.soapLogout(browser, login);
      storage.store.set = () => Promise.reject(new Error('down'));
      expect((await soap(browser, envelope)).status).to.equal(500);
    });

    it('should refuse an unsigned or altered logout request', async () => {
      const { browser } = await world.server();
      const { login } = await world.login(browser);
      const url = await world.logoutRequest(browser, login);
      const unsigned = url.replace(/&SigAlg=.*$/, '');
      expect(unsigned).to.not.equal(url);
      for (const bad of [
        unsigned,
        url.replace(/Signature=..../, 'Signature=AAAA'),
      ])
        expect((await browser.open(bad)).status).to.equal(403);
      expect((await whoAmI(browser)).user).to.equal('alice@example.test');
    });
  });

  describe('scoped to a branch', () => {
    it('should keep its own routes, and be found in the configuration', async () => {
      const { browser, dm } = await world.server(
        { auth_path_prefix: ['/api/admin'] },
        'admins'
      );
      dm.app.get('/api/admin/x', (_req, res) => {
        res.json({});
      });
      expect((await browser.open('/api/admin/x')).status).to.equal(302);
      expect((await browser.open('/api/whoami')).status).to.equal(200);
      expect((await world.login(browser, '/api/admin/x')).res.status).to.equal(
        303
      );
      const config = await browser.request.get('/api/v1/config');
      expect(config.body.features.saml).to.deep.equal({
        enabled: true,
        endpoints: { logout: '/saml/logout' },
      });
    });
  });

  describe('NameID format', () => {
    const asked = async (changes: Partial<Config>): Promise<string> => {
      const { browser } = await world.server(changes);
      const start = await browser.open('/api/whoami');
      const request = new URL(start.headers.location).searchParams.get(
        'SAMLRequest'
      ) as string;
      return inflateRawSync(Buffer.from(request, 'base64')).toString();
    };

    it('should be left to the provider by default', async () => {
      expect(await asked({}))
        .to.include('nameid-format:unspecified')
        .and.not.include('transient');
    });

    it('should be the one configured', async () => {
      expect(await asked({ saml_name_id_format: EMAIL })).to.include(EMAIL);
    });
  });

  describe('metadata', () => {
    it('should describe the service provider to anyone', async () => {
      const { browser } = await world.server({ saml_name_id_format: EMAIL });
      const xml = await browser.metadata();
      expect(xml)
        .to.include(`entityID="${SP}"`)
        .and.include(`Location="${BASE_URL}/saml/acs"`)
        .and.include(`<NameIDFormat>${EMAIL}</NameIDFormat>`);
      expect(xml).to.not.include('PRIVATE');
    });

    it('should ignore a commented-out provider in those of the provider', async () => {
      const { browser } = await world.server({
        saml_idp_metadata_file: world.files.path(
          'commented.xml',
          idpMetadata(world.idpCertificate).replace(
            '<IDPSSODescriptor',
            '<!-- <EntityDescriptor entityID="old"/> --><IDPSSODescriptor'
          )
        ),
      });
      await world.login(browser);
      expect(browser.cookies.has(SESSION)).to.equal(true);
    });
  });

  describe('refuses to start', () => {
    const cases: [string, () => Partial<Config>, RegExp][] = [
      ['without a base URL', () => ({ base_url: '' }), /base_url/],
      [
        'on plain http',
        () => ({ base_url: 'http://dm.example.test' }),
        /must be https/,
      ],
      [
        'without the provider metadata',
        () => ({ saml_idp_metadata_file: '' }),
        /--saml-idp-metadata-file is required/,
      ],
      [
        'with an unreadable file',
        () => ({ saml_private_key_file: '/nonexistent' }),
        /cannot read --saml-private-key-file/,
      ],
      [
        "with another certificate's key",
        () => ({ saml_private_key_file: world.files.pair('other').key }),
        /is not the key of/,
      ],
      [
        'with metadata of two providers',
        () => ({
          saml_idp_metadata_file: world.files.path(
            'two.xml',
            `<EntitiesDescriptor>${idpMetadata(world.idpCertificate).repeat(2)}</EntitiesDescriptor>`
          ),
        }),
        /one identity provider, found 2/,
      ],
      [
        'with metadata Lasso refuses',
        () => ({
          saml_idp_metadata_file: world.files.path(
            'bad.xml',
            '<EntityDescriptor entityID="x"/>'
          ),
        }),
        /Lasso refuses/,
      ],
    ];
    for (const [title, changes, message] of cases)
      it(title, async () => {
        let error: unknown;
        await world.server(changes()).catch((err: unknown) => (error = err));
        expect(String(error)).to.match(message);
      });

    it('with a lasso.js too old to name the sessions to end', async () => {
      const real = Saml.prototype['loadLasso'];
      Saml.prototype['loadLasso'] = async function (this: Saml) {
        const lasso = await real.call(this);
        const fromBuffers = (
          ...args: Parameters<typeof lasso.Server.fromBuffers>
        ) =>
          Object.defineProperty(
            lasso.Server.fromBuffers(...args),
            'signatureMethod',
            { value: undefined }
          );
        return { ...lasso, Server: { fromBuffers } } as unknown as typeof lasso;
      };
      let error: unknown;
      try {
        await world.server().catch((err: unknown) => (error = err));
      } finally {
        Saml.prototype['loadLasso'] = real;
      }
      expect(String(error)).to.match(/lasso\.js 0\.5\.0 or later/);
    });

    it('twice on one server', async () => {
      const { dm } = await world.server();
      let error: unknown;
      await dm
        .registerPlugin('core/auth/saml', new Saml(dm), 'second')
        .catch((err: unknown) => (error = err));
      expect(String(error)).to.match(/another instance/);
    });
  });
});
