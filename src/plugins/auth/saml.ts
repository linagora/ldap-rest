/**
 * @module plugins/auth/saml
 * @group Plugins
 *
 * SAML 2.0 service provider, on top of lasso.js. What it checks, what it
 * keeps and where: docs/usage/plugins/auth/saml.md
 */
import {
  createHash,
  createPrivateKey,
  randomBytes,
  randomUUID,
  X509Certificate,
} from 'crypto';
import { readFileSync } from 'fs';

import bodyParser from 'body-parser';
import type { Express, Request, Response } from 'express';

import type { Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import AuthBase, { type DmRequest } from '../../lib/auth/base.js';
import { baseAndTrustedOrigins, crossSite } from '../../lib/auth/crossSite.js';
import { routeKey } from '../../lib/auth/routeKey.js';
import {
  cookiesOf,
  seal,
  sealingKey,
  unseal,
} from '../../lib/auth/sealedCookie.js';
import {
  badRequest,
  forbidden,
  messageOf,
  serverError,
  unauthorized,
} from '../../lib/expressFormatedResponses.js';
import { keepRawBody } from '../../lib/rawBody.js';
import type Store from '../../lib/storage/store.js';
import type Storage from '../storage.js';

import { samlOptions, type SamlOptions } from './auth.options.js';

type Lasso = typeof import('lasso.js');
type LassoServer = import('lasso.js').Server;
type LassoLogin = import('lasso.js').Login;
type LassoLogout = import('lasso.js').Logout;

const PREFIX = '/saml';
const METADATA = `${PREFIX}/metadata`;
const LOGIN = `${PREFIX}/login`;
const ACS = `${PREFIX}/acs`;
const LOGOUT = `${PREFIX}/logout`;
const SLO = `${PREFIX}/slo`;
const SLO_SOAP = `${SLO}/soap`;

/** `__Host-`: a sibling subdomain cannot set it over this server's */
const SESSION_COOKIE = '__Host-ldap-rest-saml';
/** Followed by the RelayState, so that two tabs can log in at once */
const LOGIN_COOKIE = 'ldap-rest-saml-';

const SESSIONS = 'saml-session';
const ANSWERED = 'saml-answered';
/** By `sessionNames`: the Lasso session a logout request is checked against */
const NAMED = 'saml-named';
/** By `sessionNames`: when the provider ended the sessions of that name */
const ENDED = 'saml-ended';

/** How long the identity provider has to answer a login */
const LOGIN_TTL_MS = 10 * 60 * 1000;
/** Keeps the login cookie under the 4096 bytes browsers accept */
const MAX_RETURN_LENGTH = 1024;
/** A thousand groups with long DNs take about 300 kB once encrypted */
const MAX_RESPONSE_SIZE = '512kb';

/** Leaves the format to the identity provider */
const UNSPECIFIED = 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified';
const TRANSIENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient';
const BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings';

/** What the store keeps of a session, under the digest of its cookie */
interface SessionRecord {
  user: string;
  userName: string;
  /** Lasso's own session, which a logout needs */
  lasso: string;
  /** When it was opened, in milliseconds */
  since: number;
  /** What a logout request may name it by, from `sessionNames` */
  names: string[];
}

/** What the browser carries, sealed, while it is at the identity provider */
interface PendingLogin {
  /** Lasso's dump: ties the response to the request, by InResponseTo */
  login: string;
  returnTo: string;
  deadline: number;
  /**
   * Digest of the session cookie held when it left. SameSite=Lax keeps that
   * cookie out of the response a provider on another site posts.
   */
  previous?: string;
}

const escapeXml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const unescapeXml = (text: string): string =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

const digest = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

/**
 * The names a logout request can give to sessions: a NameID with each of the
 * indexes, or the NameID alone for all its sessions.
 */
const sessionNames = (nameId: string, indexes: string[]): string[] =>
  (indexes.length ? indexes.map(index => [nameId, index]) : [[nameId]]).map(
    name => digest(JSON.stringify(name))
  );

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/**
 * Whether a request is a browser opening a page, which can be sent to the
 * identity provider, rather than a call whose caller needs a 401.
 */
const opensPage = (req: Request): boolean => {
  if (req.method !== 'GET') return false;
  const mode = req.headers['sec-fetch-mode'];
  if (mode !== undefined) return mode === 'navigate';
  return /\btext\/html\b/i.test(req.headers.accept ?? '');
};

/**
 * When the identity provider says the session must end, in milliseconds.
 *
 * A `<` of a value is always escaped, so the tag matched is a real one.
 */
const sessionEndOf = (assertion: string): number | undefined => {
  const statement = /<(?:[\w.-]+:)?AuthnStatement\b[^>]*>/.exec(assertion)?.[0];
  const end = /\bSessionNotOnOrAfter\s*=\s*["']([^"']+)["']/.exec(
    statement ?? ''
  )?.[1];
  return end === undefined ? undefined : Date.parse(end);
};

export default class Saml extends AuthBase {
  static optionDefinitions = samlOptions;

  name = 'saml';
  // A scoped instance must carry a name, and a front-end looks for the
  // logout route here whatever it is.
  configApiKey = 'saml';
  roles: Role[] = ['auth', 'configurable'] as const;
  dependencies = { storage: 'core/storage' };

  private readonly settings: SamlOptions;
  /** `--base-url` without its trailing slash */
  private readonly baseUrl: string;
  private readonly origins: readonly string[];
  private readonly metadata: string;
  private readonly idpMetadata: string;
  private readonly idpEntityId: string;
  private readonly privateKey: string;
  private readonly certificate: string;
  private readonly loginKey: Buffer;
  private lasso?: Lasso;
  private sp?: LassoServer;
  private storage?: Storage;

  constructor(server: DM) {
    super(server);
    this.settings = this.options(samlOptions);
    const baseUrl = this.config.base_url ?? '';
    if (!baseUrl)
      throw new Error(`${this.name}: missing config parameter base_url`);
    this.origins = baseAndTrustedOrigins(this.config, this.name);
    const url = new URL(baseUrl);
    if (
      url.protocol !== 'https:' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    )
      throw new Error(
        `${this.name}: --base-url must be https: browsers send the cookies a ` +
          'SAML login needs over https only, localhost excepted'
      );
    if (url.search || url.hash)
      throw new Error(
        `${this.name}: --base-url must carry neither a query nor a fragment`
      );
    this.baseUrl = url.href.endsWith('/') ? url.href.slice(0, -1) : url.href;

    this.privateKey = this.read('saml_private_key_file');
    this.certificate = this.read('saml_certificate_file');
    this.idpMetadata = this.read('saml_idp_metadata_file');
    this.idpEntityId = this.entityIdOf(this.idpMetadata);
    this.loginKey = sealingKey(this.privateKey, 'ldap-rest saml login');
    this.metadata = this.buildMetadata();
  }

  /** The content of the file an option names */
  private read(
    option:
      | 'saml_private_key_file'
      | 'saml_certificate_file'
      | 'saml_idp_metadata_file'
  ): string {
    const flag = `--${option.replace(/_/g, '-')}`;
    const file = this.settings[option];
    if (!file) throw new Error(`${this.name}: ${flag} is required`);
    try {
      return readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error(`${this.name}: cannot read ${flag}: ${messageOf(err)}`);
    }
  }

  /** The only identity provider the metadata describe */
  private entityIdOf(metadata: string): string {
    // A comment matches as a whole, so what it holds is not counted
    const ids = [
      ...metadata.matchAll(
        /<!--[\s\S]*?-->|<(?:[\w.-]+:)?EntityDescriptor\b[^>]*?\sentityID\s*=\s*(?:"([^"]+)"|'([^']+)')/g
      ),
    ]
      .map(match => match[1] ?? match[2])
      .filter(id => id !== undefined)
      .map(unescapeXml);
    if (ids.length !== 1)
      throw new Error(
        `${this.name}: --saml-idp-metadata-file must describe one identity ` +
          `provider, found ${ids.length}`
      );
    return ids[0];
  }

  private buildMetadata(): string {
    let parsed: X509Certificate;
    let matches: boolean;
    try {
      parsed = new X509Certificate(this.certificate);
      matches = parsed.checkPrivateKey(createPrivateKey(this.privateKey));
    } catch (err) {
      throw new Error(
        `${this.name}: --saml-certificate-file and --saml-private-key-file ` +
          `must hold a PEM certificate and its unencrypted key: ${messageOf(err)}`
      );
    }
    if (!matches)
      throw new Error(
        `${this.name}: --saml-private-key-file is not the key of ` +
          '--saml-certificate-file'
      );
    const certificate = parsed.raw.toString('base64');
    const entityId = this.settings.saml_entity_id || this.baseUrl + METADATA;
    const format = this.settings.saml_name_id_format;
    const at = (path: string): string => escapeXml(this.baseUrl + path);
    // Both uses are spelled out: some providers encrypt only for a key that
    // says so
    const keys = ['signing', 'encryption']
      .map(
        use => `    <KeyDescriptor use="${use}">
      <KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>${certificate}</X509Certificate></X509Data></KeyInfo>
    </KeyDescriptor>`
      )
      .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${escapeXml(entityId)}">
  <SPSSODescriptor AuthnRequestsSigned="true" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
${keys}
    <SingleLogoutService Binding="${BINDING}:HTTP-Redirect" Location="${at(SLO)}"/>
    <SingleLogoutService Binding="${BINDING}:HTTP-POST" Location="${at(SLO)}"/>
    <SingleLogoutService Binding="${BINDING}:SOAP" Location="${at(SLO_SOAP)}"/>
${format ? `    <NameIDFormat>${escapeXml(format)}</NameIDFormat>\n` : ''}    <AssertionConsumerService Binding="${BINDING}:HTTP-POST" Location="${at(ACS)}" index="0" isDefault="true"/>
  </SPSSODescriptor>
</EntityDescriptor>
`;
  }

  /** Apart, so that a test can stand in for it */
  private loadLasso(): Promise<Lasso> {
    return import('lasso.js');
  }

  /**
   * Load Lasso and build a first request, so that a key, a certificate or
   * metadata it refuses stop the server rather than fail the first login.
   */
  async init(): Promise<void> {
    try {
      this.lasso = await this.loadLasso();
    } catch (err) {
      throw new Error(
        `${this.name}: lasso.js cannot be loaded. It needs the system Lasso ` +
          `library, then to be installed again (npm install lasso.js): ${messageOf(err)}`
      );
    }
    this.lasso.init();
    try {
      const sp = this.lasso.Server.fromBuffers(
        this.metadata,
        this.privateKey,
        this.certificate
      );
      sp.addProviderFromBuffer(this.idpEntityId, this.idpMetadata);
      if (sp.signatureMethod === undefined)
        throw new Error('lasso.js 0.5.0 or later is needed');
      this.sp = sp;
      this.startLogin('check');
    } catch (err) {
      throw new Error(
        `${this.name}: Lasso refuses the key, the certificate or the ` +
          `identity provider's metadata: ${messageOf(err)}`
      );
    }
  }

  api(app: Express): void {
    if (
      Object.values(this.server.loadedPlugins).some(
        plugin => plugin instanceof Saml
      )
    )
      throw new Error(
        `${this.name}: another instance already serves ${PREFIX}; a server ` +
          'has one SAML identity provider'
      );
    const storage = this.requirePlugin<Storage>('storage');
    if (!storage)
      throw new Error(
        `${this.name}: needs core/storage, which keeps the sessions`
      );
    this.storage = storage;
    this.server.registerBodyParser(
      ACS,
      bodyParser.urlencoded({
        extended: false,
        limit: MAX_RESPONSE_SIZE,
        verify: keepRawBody,
      })
    );
    this.server.registerBodyParser(
      SLO_SOAP,
      bodyParser.text({ type: () => true, verify: keepRawBody })
    );
    super.api(app);
  }

  /** Its own routes come with it, whatever it is scoped to */
  get pathPrefixes(): string[] {
    const configured = super.pathPrefixes;
    return configured.length === 0 ? configured : [...configured, PREFIX];
  }

  getConfigApiData(): Record<string, unknown> {
    return { enabled: true, endpoints: { logout: LOGOUT } };
  }

  protected identitySource(): string {
    const { saml_user_attribute: user, saml_username_attribute: userName } =
      this.settings;
    const main = user ? `the "${user}" attribute` : 'the SAML NameID';
    return `req.user: ${main}; req.userName: ${
      userName ? `the "${userName}" attribute` : 'the same value'
    }`;
  }

  protected trustedOrigins(): readonly string[] {
    return this.origins;
  }

  /**
   * The identity provider's page posts both: the sealed cookie and
   * InResponseTo protect the first, the provider's signature the second.
   */
  protected crossSiteExempt(req: DmRequest): boolean {
    return [ACS, SLO].includes(routeKey(req.path));
  }

  authMethod(req: DmRequest, res: Response, next: () => void): void {
    this.handle(req, res, next).catch((err: unknown) => serverError(res, err));
  }

  private async handle(
    req: DmRequest,
    res: Response,
    next: () => void
  ): Promise<void> {
    const route = routeKey(req.path);
    const reads = req.method === 'GET' || req.method === 'HEAD';
    const posts = req.method === 'POST';
    if (route === METADATA && reads)
      return void res.type('application/samlmetadata+xml').send(this.metadata);
    if (route === LOGIN && reads) return this.sendToProvider(req, res, '/');
    if (route === ACS && posts) return this.consume(req, res);
    if (route === LOGOUT && reads) return this.logout(req, res);
    if (route === SLO && (reads || posts)) return this.singleLogout(req, res);
    if (route === SLO_SOAP && posts) return this.soapLogout(req, res);

    const session = await this.sessionOf(req);
    if (session) {
      this.publishIdentity(req, session.user, session.userName);
      return next();
    }
    if (opensPage(req)) return this.sendToProvider(req, res, req.originalUrl);
    unauthorized(res);
  }

  private get store(): Store {
    if (!this.storage) throw new Error(`${this.name}: api() has not run`);
    return this.storage.store;
  }

  /** The longest a session lasts, in milliseconds */
  private get lifetime(): number {
    return this.settings.saml_session_lifetime * 1000;
  }

  private ready(): { lasso: Lasso; sp: LassoServer } {
    if (!this.lasso || !this.sp)
      throw new Error(`${this.name}: init() has not run`);
    return { lasso: this.lasso, sp: this.sp };
  }

  /** A signed AuthnRequest, for the HTTP-Redirect binding */
  private startLogin(relayState: string): { url: string; dump: string } {
    const { lasso, sp } = this.ready();
    const login = new lasso.Login(sp);
    login.initAuthnRequest(this.idpEntityId, lasso.HttpMethod.REDIRECT);
    login.setAuthnRequestOptions({
      // Left out, Lasso asks for a transient one
      nameIdFormat: this.settings.saml_name_id_format || UNSPECIFIED,
    });
    // Before the message is built: the signature covers it
    login.relayState = relayState;
    const url = login.buildAuthnRequestMsg().responseUrl;
    return { url, dump: login.dump() };
  }

  /**
   * Send the browser to the identity provider.
   *
   * @param req incoming request
   * @param res response, ended here
   * @param returnTo the path to come back to
   */
  private sendToProvider(req: Request, res: Response, returnTo: string): void {
    const state = randomUUID();
    const { url, dump } = this.startLogin(state);
    const held = cookiesOf(req).get(SESSION_COOKIE);
    const pending: PendingLogin = {
      login: dump,
      returnTo:
        returnTo.startsWith('/') && returnTo.length <= MAX_RETURN_LENGTH
          ? returnTo
          : '/',
      deadline: Date.now() + LOGIN_TTL_MS,
      previous: held && digest(held),
    };
    res.cookie(
      LOGIN_COOKIE + state,
      seal(this.loginKey, state, JSON.stringify(pending)),
      {
        httpOnly: true,
        secure: true,
        // The provider's page posts the response, from another site
        sameSite: 'none',
        path: new URL(this.baseUrl + ACS).pathname,
        maxAge: LOGIN_TTL_MS,
      }
    );
    res.set('Cache-Control', 'no-store').redirect(302, url);
  }

  /** The login a response answers, if this browser started it */
  private pendingLogin(req: Request, state: string): PendingLogin | null {
    const sealed = cookiesOf(req).get(LOGIN_COOKIE + state);
    const plain = sealed ? unseal(this.loginKey, state, sealed) : null;
    if (plain === null) return null;
    const pending = JSON.parse(plain) as PendingLogin;
    return pending.deadline > Date.now() ? pending : null;
  }

  /** Assertion Consumer Service: a response of the identity provider */
  private async consume(req: DmRequest, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const response = textOf(body.SAMLResponse);
    const state = textOf(body.RelayState);
    if (!response || !state)
      return badRequest(res, 'SAMLResponse and RelayState are required');
    const pending = this.pendingLogin(req, state);
    if (!pending)
      return this.refuse(res, 'no login of this browser awaits this response');

    const { lasso, sp } = this.ready();
    const login = new lasso.Login(sp, pending.login);
    try {
      login.processResponseMsg(response);
      login.acceptSso();
    } catch (err) {
      return this.refuse(res, messageOf(err));
    }
    const identity = this.identityOf(login);
    if ('refused' in identity) return this.refuse(res, identity.refused);
    const session = login.session?.dump();
    if (!session) return this.refuse(res, 'the response opened no session');

    const now = Date.now();
    const ends = (login.session?.getAssertions(this.idpEntityId) ?? [])
      .map(sessionEndOf)
      .filter(end => end !== undefined);
    const lifetime = this.lifetime;
    const deadline = Math.min(now + lifetime, ...ends);
    if (Number.isNaN(deadline))
      return this.refuse(res, 'its SessionNotOnOrAfter is not a date');
    if (deadline <= now)
      return this.refuse(res, 'the provider says the session is over');

    // The cookie is dropped below, but a copy of it would open the door
    // again to a copy of the response.
    if ((await this.store.get(ANSWERED, state)) !== null)
      return this.refuse(res, 'this response was already used');
    await this.store.set(ANSWERED, state, '1', pending.deadline);

    const held = cookiesOf(req).get(SESSION_COOKIE);
    for (const previous of new Set([pending.previous, held && digest(held)]))
      if (previous) await this.store.delete(SESSIONS, previous);
    const id = randomBytes(32).toString('base64url');
    const nameId = textOf(login.nameId);
    const index = textOf(login.sessionIndex);
    const names = nameId
      ? [
          ...sessionNames(nameId, []),
          ...(index ? sessionNames(nameId, [index]) : []),
        ]
      : [];
    for (const name of names)
      await this.store.set(NAMED, name, session, now + lifetime);
    const record: SessionRecord = {
      ...identity,
      lasso: session,
      since: now,
      names,
    };
    await this.store.set(
      SESSIONS,
      digest(id),
      JSON.stringify(record),
      deadline
    );
    this.logger.info(`${this.name}: ${identity.user} logged in`);

    res.clearCookie(LOGIN_COOKIE + state, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: new URL(this.baseUrl + ACS).pathname,
    });
    res.cookie(SESSION_COOKIE, id, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      expires: new Date(deadline),
    });
    res
      .set('Cache-Control', 'no-store')
      .redirect(303, this.baseUrl + pending.returnTo);
  }

  /** The reason goes to the log only: it helps a forger more than a user */
  private refuse(res: Response, reason: string): void {
    this.logger.warn(`${this.name}: login refused: ${reason}`);
    forbidden(res, 'SAML login refused');
  }

  /**
   * Who the assertion names.
   *
   * @returns the identity, or why there is none a rule could be keyed on
   */
  private identityOf(
    login: LassoLogin
  ): { user: string; userName: string } | { refused: string } {
    const { saml_user_attribute: main, saml_username_attribute: name } =
      this.settings;
    let user: string | undefined;
    if (main) {
      user = this.attribute(login, main);
      if (!user)
        return { refused: `no single value for the "${main}" attribute` };
    } else {
      if (login.nameIdFormat === TRANSIENT)
        return {
          refused:
            'the NameID is transient, so it names nobody twice: set ' +
            '--saml-user-attribute or --saml-name-id-format',
        };
      user = textOf(login.nameId);
      if (!user) return { refused: 'the assertion has no NameID' };
    }
    const userName = name ? this.attribute(login, name) : user;
    if (!userName)
      this.logger.warn(
        `${this.name}: no single value for the "${name}" attribute, so ` +
          'req.userName falls back to req.user'
      );
    return { user, userName: userName ?? user };
  }

  /** The value of an attribute holding exactly one, by name or friendly name */
  private attribute(login: LassoLogin, wanted: string): string | undefined {
    const all = login.attributes;
    const named = all.filter(({ name }) => name === wanted);
    const found = named.length
      ? named
      : all.filter(({ friendlyName }) => friendlyName === wanted);
    const values = found.flatMap(({ values }) => values);
    return values.length === 1 ? textOf(values[0]) : undefined;
  }

  /** The live session of a request; rejects when the store cannot answer */
  private async sessionOf(req: Request): Promise<SessionRecord | null> {
    const id = cookiesOf(req).get(SESSION_COOKIE);
    if (!id) return null;
    const value = await this.store.get(SESSIONS, digest(id));
    if (value === null) return null;
    const session = JSON.parse(value) as SessionRecord;
    const ended = await Promise.all(
      session.names.map(name => this.store.get(ENDED, name))
    );
    return ended.some(at => at !== null && Number(at) >= session.since)
      ? null
      : session;
  }

  private dropSessionCookie(res: Response): void {
    res.clearCookie(SESSION_COOKIE, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
    });
  }

  /** End the session of a request, here only */
  private async endSession(req: Request, res: Response): Promise<void> {
    this.dropSessionCookie(res);
    const id = cookiesOf(req).get(SESSION_COOKIE);
    if (id) await this.store.delete(SESSIONS, digest(id));
  }

  /** `/saml/logout`: end the session here, then at the identity provider */
  private async logout(req: DmRequest, res: Response): Promise<void> {
    if (crossSite(req, this.origins))
      return forbidden(res, 'Cross-site logout refused');
    const session = await this.sessionOf(req);
    await this.endSession(req, res);
    if (!session) return this.loggedOut(res);
    const { lasso, sp } = this.ready();
    let url: string;
    try {
      const logout = new lasso.Logout(sp);
      logout.session = lasso.Session.fromDump(session.lasso);
      logout.initRequest(this.idpEntityId, lasso.HttpMethod.REDIRECT);
      url = logout.buildRequestMsg().responseUrl;
    } catch (err) {
      this.logger.info(
        `${this.name}: the session ends here only, the identity provider ` +
          `takes no logout request: ${messageOf(err)}`
      );
      return this.loggedOut(res);
    }
    res.set('Cache-Control', 'no-store').redirect(302, url);
  }

  /** `/saml/slo`: the provider's answer to a logout, or a logout it asks */
  private async singleLogout(req: DmRequest, res: Response): Promise<void> {
    const source = (
      req.method === 'POST' ? (req.body ?? {}) : req.query
    ) as Record<string, unknown>;
    // Whatever it says, the session here is already closed
    if (textOf(source.SAMLResponse)) return this.loggedOut(res);
    const posted = textOf(source.SAMLRequest);
    if (!posted)
      return badRequest(res, 'SAMLRequest or SAMLResponse is required');

    const logout = this.receiveLogout(
      req.method === 'POST'
        ? posted
        : // The signature covers the query as it was sent
          req.originalUrl.slice(req.originalUrl.indexOf('?') + 1)
    );
    if (!logout) return forbidden(res, 'SAML logout refused');
    await this.endNamed(logout);
    if (!(await this.sessionOf(req))) this.dropSessionCookie(res);
    logout.relayState = textOf(source.RelayState) ?? null;
    const { responseUrl, responseBody } = logout.buildResponseMsg();
    res.set('Cache-Control', 'no-store');
    if (!responseBody) return res.redirect(302, responseUrl);
    const field = (name: string, value: string): string =>
      `<input type="hidden" name="${name}" value="${escapeXml(value)}">`;
    res
      .type('html')
      .send(
        `<!DOCTYPE html><title>Logout</title><body onload="document.forms[0].submit()"><form method="post" action="${escapeXml(responseUrl)}">${field('SAMLResponse', responseBody)}${
          logout.relayState ? field('RelayState', logout.relayState) : ''
        }<button>Continue</button></form>`
      );
  }

  /** `/saml/slo/soap`: a logout the provider's own server asks */
  private async soapLogout(req: DmRequest, res: Response): Promise<void> {
    const message = textOf(req.body);
    if (!message) return badRequest(res, 'A SOAP envelope is required');
    const logout = this.receiveLogout(message);
    if (!logout) return forbidden(res, 'SAML logout refused');
    await this.endNamed(logout);
    const { responseBody } = logout.buildResponseMsg();
    if (!responseBody)
      return badRequest(res, 'The logout request is not a SOAP one');
    res.set('Cache-Control', 'no-store').type('text/xml').send(responseBody);
  }

  /** A logout request the provider signed, or null */
  private receiveLogout(message: string): LassoLogout | null {
    const { lasso, sp } = this.ready();
    const logout = new lasso.Logout(sp);
    try {
      logout.processRequestMsg(message);
      return logout;
    } catch (err) {
      this.logger.warn(
        `${this.name}: logout request refused: ${messageOf(err)}`
      );
      return null;
    }
  }

  /**
   * End the sessions a logout request names, whoever sends it. They are marked
   * rather than deleted, so that none has to be listed: see `sessionOf`.
   *
   * Lasso then needs one of them to answer that the logout succeeded.
   */
  private async endNamed(logout: LassoLogout): Promise<void> {
    const nameId = textOf(logout.nameId);
    const names = nameId ? sessionNames(nameId, logout.sessionIndexes) : [];
    const now = Date.now();
    for (const name of names)
      await this.store.set(ENDED, name, String(now), now + this.lifetime);
    const known = await Promise.all(
      names.map(name => this.store.get(NAMED, name))
    );
    const session = known.find(dump => dump !== null);
    const { lasso } = this.ready();
    try {
      if (session) logout.session = lasso.Session.fromDump(session);
      logout.validateRequest();
      this.logger.info(`${this.name}: the provider logged ${nameId} out`);
    } catch (err) {
      // The answer built next tells the provider it failed
      this.logger.warn(
        `${this.name}: a logout request matches no session: ${messageOf(err)}`
      );
    }
  }

  /**
   * A page rather than a redirect into the API, which would go through the
   * identity provider and log back in whoever it still knows.
   */
  private loggedOut(res: Response): void {
    res
      .set('Cache-Control', 'no-store')
      .type('html')
      .send(
        `<!DOCTYPE html><title>Logged out</title><p>You are logged out.</p><p><a href="${escapeXml(this.baseUrl)}/">Log in again</a></p>`
      );
  }
}
