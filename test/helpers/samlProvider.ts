/**
 * A SAML identity provider played by lasso.js, and a browser keeping the
 * cookies as one does: by path, and not across sites unless they say so.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';

import type { Response as ExpressResponse } from 'express';
import type { Context } from 'mocha';
import supertest from 'supertest';

import { DM } from '../../src/bin';
import type { Config } from '../../src/config/args';
import type { DmRequest } from '../../src/lib/auth/base';
import ConfigApi from '../../src/plugins/configApi';
import Saml from '../../src/plugins/auth/saml';
import Storage from '../../src/plugins/storage';

export const BASE_URL = 'https://dm.example.test';
export const SP = `${BASE_URL}/saml/metadata`;
export const IDP = 'https://idp.example.test/saml';
const PROTOCOL = 'urn:oasis:names:tc:SAML:2.0:protocol';
const REDIRECT = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';

export const EMAIL = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';
export const TRANSIENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient';

/** The identity provider's side of lasso.js, which the plugin does not use */
interface IdpLogin {
  processAuthnRequestMsg(query: string): void;
  validateRequestMsg(): void;
  setNameId(nameId: string, format?: string): void;
  setAttributes(attributes: { name: string; values: string[] }[]): void;
  buildAssertion(method?: string, instant?: string, lifetime?: number): void;
  buildResponseMsg(): { responseBody: string };
  readonly session: unknown;
}
interface IdpLogout {
  session: unknown;
  initRequest(providerId?: string, method?: number): void;
  buildRequestMsg(): { responseUrl: string; responseBody: string };
  processRequestMsg(query: string): void;
  validateRequest(): void;
}
interface Lasso {
  init(): boolean;
  HttpMethod: { REDIRECT: number; SOAP: number };
  Server: {
    fromBuffers(...args: string[]): {
      addProviderFromBuffer(id: string, xml: string): void;
    };
  };
  Login: new (server: unknown) => IdpLogin;
  Logout: new (server: unknown) => IdpLogout;
}

/**
 * lasso.js, or the suite skipped where the system library is missing —
 * except in CI, where a skip would pass for a success.
 */
export const lassoOrSkip = async (context: Context): Promise<Lasso> => {
  try {
    return (await import('lasso.js')) as unknown as Lasso;
  } catch (err) {
    if (process.env.CI) throw err;
    return context.skip();
  }
};

/** A directory of its own for each suite's keys, metadata and records */
export class Files {
  readonly dir = mkdtempSync(join(tmpdir(), 'saml-'));

  path(name: string, content?: string): string {
    const file = join(this.dir, name);
    if (content !== undefined) writeFileSync(file, content);
    return file;
  }

  /** A key and its self-signed certificate */
  pair(name: string): { key: string; cert: string } {
    const key = this.path(`${name}.key`);
    const cert = this.path(`${name}.crt`);
    execFileSync(
      'openssl',
      `req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=${name} -keyout ${key} -out ${cert}`.split(
        ' '
      ),
      { stdio: 'ignore' }
    );
    return { key, cert };
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export const idpMetadata = (cert: string, slo = true): string => {
  const der = readFileSync(cert, 'utf8').replace(/-----[^-]+-----|\s/g, '');
  return `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${IDP}"><IDPSSODescriptor protocolSupportEnumeration="${PROTOCOL}"><KeyDescriptor use="signing"><KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>${der}</X509Certificate></X509Data></KeyInfo></KeyDescriptor>${
    slo
      ? `<SingleLogoutService Binding="${REDIRECT}" Location="${IDP}/slo"/>`
      : ''
  }<SingleSignOnService Binding="${REDIRECT}" Location="${IDP}/sso"/></IDPSSODescriptor></EntityDescriptor>`;
};

interface Cookie {
  value: string;
  path: string;
  sameSite: string;
  line: string;
}

export class Browser {
  readonly cookies = new Map<string, Cookie>();

  constructor(readonly request: ReturnType<typeof supertest>) {}

  private header(path: string, crossSitePost: boolean): string {
    return [...this.cookies]
      .filter(
        ([, cookie]) =>
          path.startsWith(cookie.path) &&
          (!crossSitePost || cookie.sameSite === 'none')
      )
      .map(([name, cookie]) => `${name}=${cookie.value}`)
      .join('; ');
  }

  private keep(res: supertest.Response): supertest.Response {
    for (const line of ([] as string[]).concat(
      res.headers['set-cookie'] ?? []
    )) {
      const [pair, ...attributes] = line.split('; ');
      const cut = pair.indexOf('=');
      const attribute = (name: string): string | undefined =>
        attributes
          .find(a => a.toLowerCase().startsWith(`${name}=`))
          ?.slice(name.length + 1);
      const expires = attribute('expires');
      if (expires && Date.parse(expires) <= Date.now())
        this.cookies.delete(pair.slice(0, cut));
      else
        this.cookies.set(pair.slice(0, cut), {
          value: pair.slice(cut + 1),
          path: attribute('path') ?? '/',
          sameSite: (attribute('samesite') ?? 'lax').toLowerCase(),
          line,
        });
    }
    return res;
  }

  async metadata(): Promise<string> {
    // superagent keeps the body of a type it does not know only when asked
    return (await this.request.get('/saml/metadata').buffer(true)).text;
  }

  /** Open a page */
  async open(
    url: string,
    headers: Record<string, string> = {}
  ): Promise<supertest.Response> {
    const path = url.replace(BASE_URL, '');
    return this.keep(
      await this.request
        .get(path)
        .set({ Accept: 'text/html', ...headers })
        .set('Cookie', this.header(path, false))
    );
  }

  /** Submit a form of the identity provider's page */
  async post(
    path: string,
    form: Record<string, string>
  ): Promise<supertest.Response> {
    return this.keep(
      await this.request
        .post(path)
        .type('form')
        .set({ Origin: new URL(IDP).origin, 'Sec-Fetch-Site': 'cross-site' })
        .set('Cookie', this.header(path, true))
        .send(form)
    );
  }
}

export interface Answer {
  nameId?: string;
  format?: string;
  attributes?: { name: string; friendlyName?: string; values: string[] }[];
  lifetime?: number;
}

export class World {
  readonly files = new Files();
  private readonly spPair = this.files.pair('sp');
  private readonly idpPair = this.files.pair('idp');
  private readonly dms: DM[] = [];

  constructor(private readonly lasso: Lasso) {
    lasso.init();
  }

  /** The options of a working plugin */
  config(changes: Partial<Config> = {}): Partial<Config> {
    return {
      base_url: BASE_URL,
      saml_private_key_file: this.spPair.key,
      saml_certificate_file: this.spPair.cert,
      saml_idp_metadata_file: this.files.path(
        'idp.xml',
        idpMetadata(this.idpPair.cert)
      ),
      storage_backend: 'file',
      storage_file_directory: this.files.path('records'),
      ...changes,
    };
  }

  get idpCertificate(): string {
    return this.idpPair.cert;
  }

  /** A server guarded by the plugin, with a route saying who is there */
  async server(
    changes: Partial<Config> = {},
    name?: string
  ): Promise<{ dm: DM; saml: Saml; storage: Storage; browser: Browser }> {
    const dm = new DM();
    await dm.ready;
    this.dms.push(dm);
    Object.assign(dm.config, this.config(changes));
    const storage = new Storage(dm);
    await dm.registerPlugin('core/storage', storage);
    const saml = new Saml(dm);
    await dm.registerPlugin('core/auth/saml', saml, name);
    await dm.registerPlugin('core/configApi', new ConfigApi(dm));
    const whoAmI = (req: DmRequest, res: ExpressResponse): void => {
      res.json({ user: req.user, userName: req.userName });
    };
    dm.app.get('/api/whoami', whoAmI);
    dm.app.post('/api/whoami', whoAmI);
    return { dm, saml, storage, browser: new Browser(supertest(dm.app)) };
  }

  private idp(
    metadata: string,
    pair = this.idpPair
  ): ReturnType<Lasso['Server']['fromBuffers']> {
    const idp = this.lasso.Server.fromBuffers(
      idpMetadata(pair.cert),
      readFileSync(pair.key, 'utf8'),
      readFileSync(pair.cert, 'utf8')
    );
    idp.addProviderFromBuffer(SP, metadata);
    return idp;
  }

  /** What the provider posts back for the request the browser was sent with */
  async answer(
    browser: Browser,
    location: string,
    answer: Answer = {},
    signedBy?: { key: string; cert: string }
  ): Promise<{
    form: { SAMLResponse: string; RelayState: string };
    login: IdpLogin;
  }> {
    const metadata = await browser.metadata();
    const url = new URL(location);
    const login = new this.lasso.Login(this.idp(metadata, signedBy));
    login.processAuthnRequestMsg(url.search.slice(1));
    login.validateRequestMsg();
    login.setNameId(
      answer.nameId ?? 'alice@example.test',
      answer.format ?? EMAIL
    );
    login.setAttributes(answer.attributes ?? []);
    login.buildAssertion(undefined, undefined, answer.lifetime);
    return {
      form: {
        SAMLResponse: login.buildResponseMsg().responseBody,
        RelayState: url.searchParams.get('RelayState') ?? '',
      },
      login,
    };
  }

  /** A whole login from a page, up to the redirect back to it */
  async login(
    browser: Browser,
    page = '/api/whoami',
    answer: Answer = {}
  ): Promise<{
    res: supertest.Response;
    form: { SAMLResponse: string; RelayState: string };
    login: IdpLogin;
  }> {
    const start = await browser.open(page);
    const answered = await this.answer(browser, start.headers.location, answer);
    return { res: await browser.post('/saml/acs', answered.form), ...answered };
  }

  /** A logout the provider asks, for the session of one of its logins */
  async logoutRequest(browser: Browser, login: IdpLogin): Promise<string> {
    return (await this.logoutMessage(browser, login, 'REDIRECT')).responseUrl;
  }

  /** The same over SOAP: the envelope the provider's server posts */
  async soapLogout(
    browser: Browser,
    login: IdpLogin
  ): Promise<{ url: string; envelope: string }> {
    const { responseUrl, responseBody } = await this.logoutMessage(
      browser,
      login,
      'SOAP'
    );
    return { url: responseUrl, envelope: responseBody };
  }

  private async logoutMessage(
    browser: Browser,
    login: IdpLogin,
    binding: 'REDIRECT' | 'SOAP'
  ): Promise<{ responseUrl: string; responseBody: string }> {
    const metadata = await browser.metadata();
    const logout = new this.lasso.Logout(this.idp(metadata));
    logout.session = login.session;
    logout.initRequest(SP, this.lasso.HttpMethod[binding]);
    return logout.buildRequestMsg();
  }

  /** A logout request Lasso would not write: any indexes, or none */
  signedLogout(nameId: string, indexes: string[]): string {
    const xml = `<samlp:LogoutRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${new Date().toISOString()}"><saml:Issuer>${IDP}</saml:Issuer><saml:NameID Format="${EMAIL}">${nameId}</saml:NameID>${indexes
      .map(index => `<samlp:SessionIndex>${index}</samlp:SessionIndex>`)
      .join('')}</samlp:LogoutRequest>`;
    const query = `SAMLRequest=${encodeURIComponent(
      deflateRawSync(xml).toString('base64')
    )}&SigAlg=${encodeURIComponent('http://www.w3.org/2001/04/xmldsig-more#rsa-sha256')}`;
    const signature = sign(
      'sha256',
      Buffer.from(query),
      readFileSync(this.idpPair.key, 'utf8')
    ).toString('base64');
    return `${BASE_URL}/saml/slo?${query}&Signature=${encodeURIComponent(signature)}`;
  }

  /** What the provider makes of a logout request of this server */
  async readLogout(browser: Browser, login: IdpLogin, location: string) {
    const metadata = await browser.metadata();
    const logout = new this.lasso.Logout(this.idp(metadata));
    logout.processRequestMsg(new URL(location).search.slice(1));
    logout.session = login.session;
    logout.validateRequest();
  }

  async closeServers(): Promise<void> {
    for (const dm of this.dms.splice(0))
      for (const plugin of Object.values(dm.loadedPlugins))
        await plugin.close?.();
  }
}
