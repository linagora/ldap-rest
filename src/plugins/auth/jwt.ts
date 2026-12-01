/**
 * @module plugins/auth/jwt
 *
 * Bearer JWT access tokens issued by an OAuth 2.0 / OpenID Connect provider,
 * checked against the provider's published keys: ldap-rest as a resource
 * server, for machine clients using the client_credentials grant.
 * See `docs/usage/plugins/auth/jwt.md`.
 * @group Plugins
 */
import { createPrivateKey, type KeyObject } from 'crypto';
import { readFileSync } from 'fs';
import { performance } from 'perf_hooks';

import type { Response } from 'express';
import {
  compactDecrypt,
  createLocalJWKSet,
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  decodeProtectedHeader,
  errors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
  type JWTVerifyOptions,
  type RemoteJWKSetOptions,
} from 'jose';

import AuthBase, { type DmRequest } from '../../lib/auth/base.js';
import {
  forbidden,
  serviceUnavailable,
  unauthorized,
} from '../../lib/expressFormatedResponses.js';
import type { Role } from '../../abstract/plugin.js';

import {
  JWT_ALGORITHMS,
  JWT_CONTENT_ENCRYPTIONS,
  JWT_HMAC_ALGORITHMS,
  JWT_KEY_MANAGEMENT_ALGORITHMS,
  jwtOptions,
  type JwtIssuerSettings,
  type JwtOptions,
} from './auth.options.js';

const DISCOVERY_TIMEOUT_MS = 5_000;

/**
 * What jose throws for a token it refuses, as opposed to keys it could not
 * get: the first answers 401, the second 503, since the caller's token may
 * well be valid.
 */
const TOKEN_ERRORS = new Set([
  'ERR_JWT_INVALID',
  'ERR_JWS_INVALID',
  'ERR_JWT_EXPIRED',
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  'ERR_JOSE_ALG_NOT_ALLOWED',
  'ERR_JOSE_NOT_SUPPORTED',
  'ERR_JWE_INVALID',
  'ERR_JWE_DECRYPTION_FAILED',
  'ERR_JWKS_NO_MATCHING_KEY',
]);

const BEARER = /^Bearer[ \t]+([^\s]+)[ \t]*$/i;

const codeOf = (err: unknown): unknown =>
  err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;

/** The `iss` an unverified token carries, when it is readable */
const issuerOf = (token: string): string | undefined => {
  try {
    const { iss } = decodeJwt(token);
    return typeof iss === 'string' ? iss : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The keys are unavailable, and the failure was logged where it happened:
 * the requests answered 503 meanwhile log it at debug level only
 */
class KeysUnavailable extends Error {}

/** Whether a URL reaches this host only, where plain http carries no risk */
const loopback = (url: URL): boolean =>
  ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

/** The fields an entry of `--jwt-issuers` may hold, and their type */
const ISSUER_FIELDS: Record<
  keyof JwtIssuerSettings,
  'string' | 'array' | 'string-or-array' | 'boolean'
> = {
  jwks_uri: 'string',
  secret: 'string-or-array',
  decryption_key: 'string',
  decryption_key_file: 'string',
  key_management_algorithm: 'array',
  content_encryption: 'array',
  encrypted_only: 'boolean',
  audience: 'array',
  algorithm: 'array',
  identity_claim: 'string',
  allowed_client: 'array',
  type: 'string',
  identity_prefix: 'string',
};

/** The minimum secret size each HMAC algorithm requires, in bytes */
const HMAC_SECRET_BYTES: Record<string, number> = {
  HS256: 32,
  HS384: 48,
  HS512: 64,
};

/** The key size each symmetric key-wrap algorithm requires, in bytes */
const KEY_WRAP_BYTES: Record<string, number> = {
  A128KW: 16,
  A192KW: 24,
  A256KW: 32,
  A128GCMKW: 16,
  A192GCMKW: 24,
  A256GCMKW: 32,
};

/** The content encryption key size each `enc` requires, in bytes */
const CONTENT_KEY_BYTES: Record<string, number> = {
  A128GCM: 16,
  A192GCM: 24,
  A256GCM: 32,
  'A128CBC-HS256': 32,
  'A192CBC-HS384': 48,
  'A256CBC-HS512': 64,
};

/** The JWE key management algorithms a symmetric key can serve */
const symmetricKeyManagement = (alg: string): boolean =>
  alg === 'dir' || /^A(128|192|256)(GCM)?KW$/.test(alg);

/** The key type a JWE key management algorithm needs */
const keyTypeOf = (alg: string): 'rsa' | 'ec' | 'oct' | undefined => {
  if (alg.startsWith('RSA-OAEP')) return 'rsa';
  if (alg.startsWith('ECDH-ES')) return 'ec';
  if (symmetricKeyManagement(alg)) return 'oct';
  return undefined;
};

/** What decrypts a JWE token, loaded once at startup */
interface Decryption {
  /** A private key, or the raw key `dir` and the AES key-wrap algorithms use */
  key: KeyObject | Uint8Array;
  keyManagement: string[];
  contentEncryption: string[];
  /** The `kid` the key names, when it names one */
  kid?: string;
}

/** `cty` of a JWT carrying a nested JWT, case-insensitively */
const isJwtContentType = (cty: string): boolean => {
  const normalized = cty.toLowerCase();
  return (
    (normalized.includes('/') ? normalized : `application/${normalized}`) ===
    'application/jwt'
  );
};

/**
 * An issuer this server trusts, with its own keys: a provider that cannot be
 * reached answers 503 for its own tokens only.
 */
interface Trusted {
  issuer: string;
  /** Where the administrator names it, for the messages */
  option: string;
  jwksUri?: URL;
  /** HMAC secrets, in the order they are tried; exclusive with jwksUri */
  secrets?: Uint8Array[];
  /** What decrypts this issuer's JWE tokens, when it issues any */
  decryption?: Decryption;
  /** Refuse a plain JWS from this issuer */
  encryptedOnly: boolean;
  claim: string;
  /** Put before the identity, so that two issuers' clients stay apart */
  prefix: string;
  allowed: string[];
  algorithms: string[];
  verifyOptions: JWTVerifyOptions;
  keys?: Promise<JWTVerifyGetKey>;
  /** `performance.now()` of the last failed discovery, immune to clock steps */
  failedAt?: number;
}

export default class AuthJwt extends AuthBase {
  static optionDefinitions = jwtOptions;
  /**
   * How long a failure to get the keys — discovery or JWKS — is kept before
   * a request tries again, so that a provider outage does not turn every
   * request into an outbound fetch
   */
  static retryMs = 30_000;
  /** jose's cache settings, left to its defaults outside the tests */
  static remoteOptions: RemoteJWKSetOptions = {};

  name = 'authJwt';
  roles: Role[] = ['auth'] as const;

  private readonly settings: JwtOptions;
  /** The trusted issuers, by the exact `iss` their tokens carry */
  private readonly trusted = new Map<string, Trusted>();
  /** Whether `--jwt-issuers` lists them, rather than `--jwt-issuer` */
  private readonly several: boolean;
  /**
   * ldap-rest's own decryption key, shared by every issuer that does not
   * name one: the same key can be registered at several providers
   */
  private readonly globalDecryption?: Decryption;

  constructor(...args: ConstructorParameters<typeof AuthBase>) {
    super(...args);
    this.settings = this.options(jwtOptions);
    this.globalDecryption = this.decryption(
      this.settings.jwt_decryption_key.trim(),
      this.settings.jwt_decryption_key_file.trim(),
      this.settings.jwt_key_management_algorithm,
      this.settings.jwt_content_encryption,
      ''
    );
    const issuers = Object.entries(this.settings.jwt_issuers ?? {});
    this.several = issuers.length > 0;
    if (!this.several) {
      // A value from a secret file often ends with a newline
      const issuer = this.settings.jwt_issuer.trim();
      if (!issuer)
        throw new Error(
          `${this.name}: --jwt-issuer is required, unless --jwt-issuers is set`
        );
      this.trust(issuer, {}, '');
      return;
    }
    // Two sources of trust would leave it unclear which one a token answers
    // to. A global secret would also let its holder sign for every issuer.
    if (
      this.settings.jwt_issuer.trim() ||
      this.settings.jwt_jwks_uri.trim() ||
      this.settings.jwt_secret.length > 0
    )
      throw new Error(
        `${this.name}: --jwt-issuers replaces --jwt-issuer, --jwt-jwks-uri ` +
          'and --jwt-secret; name every issuer, its jwks_uri or its secret, ' +
          'in --jwt-issuers'
      );
    for (const [issuer, entry] of issuers) {
      const where = `--jwt-issuers "${issuer}": `;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        throw new Error(`${this.name}: ${where}must be a JSON object`);
      // An unknown field is refused rather than ignored: `audiences` for
      // `audience` would otherwise drop the audience check without a word
      for (const [field, value] of Object.entries(entry)) {
        const kind = ISSUER_FIELDS[field as keyof JwtIssuerSettings];
        if (!kind)
          throw new Error(
            `${this.name}: ${where}unknown field "${field}" ` +
              `(expected ${Object.keys(ISSUER_FIELDS).join(', ')})`
          );
        const list =
          Array.isArray(value) && value.every(v => typeof v === 'string');
        const ok =
          kind === 'string'
            ? typeof value === 'string'
            : kind === 'array'
              ? list
              : kind === 'boolean'
                ? typeof value === 'boolean'
                : typeof value === 'string' || list;
        if (!ok)
          throw new Error(
            `${this.name}: ${where}"${field}" must be ` +
              (kind === 'string'
                ? 'a string'
                : kind === 'array'
                  ? 'a list of strings'
                  : kind === 'boolean'
                    ? 'true or false'
                    : 'a string or a list of strings')
          );
      }
      // The key is compared with the token's iss as is: no trimming
      if (issuer !== issuer.trim() || !issuer)
        throw new Error(
          `${this.name}: ${where}an issuer is named exactly as its tokens carry it`
        );
      this.trust(issuer, entry, where);
    }
    if (this.trusted.size > 1) this.checkPrefixes();
  }

  /**
   * The published identity is the prefix followed by the token's identity:
   * with one prefix starting another, or empty, two issuers could publish
   * the same one ("b:" + "admin" from B, "" + "b:admin" from A). Prefixes
   * none of which starts another keep every issuer's identities apart.
   */
  private checkPrefixes(): void {
    const all = [...this.trusted.values()];
    for (const t of all)
      if (!t.prefix)
        throw new Error(
          `${this.name}: ${t.option}: identity_prefix is required when ` +
            'several issuers are trusted, so that their identities stay apart'
        );
    for (const t of all)
      for (const other of all)
        if (other !== t && t.prefix.startsWith(other.prefix))
          throw new Error(
            `${this.name}: identity_prefix ${JSON.stringify(t.prefix)} of ` +
              `${t.issuer} starts with ${JSON.stringify(other.prefix)} of ` +
              `${other.issuer}: an identity of one could be taken for one ` +
              'of the other'
          );
  }

  /**
   * Check one issuer's settings, fill in the `--jwt-*` defaults and add it
   * to the trusted ones. `where` names the entry of `--jwt-issuers`, empty
   * for `--jwt-issuer`.
   */
  private trust(issuer: string, entry: JwtIssuerSettings, where: string): void {
    const s = this.settings;
    const option = (field: string): string =>
      where ? `${where}${field}` : `--jwt-${field.replace(/_/g, '-')}`;
    const claim = (entry.identity_claim ?? s.jwt_identity_claim).trim();
    const jwksUri = (entry.jwks_uri ?? (where ? '' : s.jwt_jwks_uri)).trim();
    const audience = (entry.audience ?? s.jwt_audience)
      .map(a => a.trim())
      .filter(Boolean);
    const type = (entry.type ?? s.jwt_type).trim();
    const allowed = (entry.allowed_client ?? s.jwt_allowed_client)
      .map(c => c.trim())
      .filter(Boolean);
    const algorithms = entry.algorithm ?? s.jwt_algorithm;
    // --jwt-secret never applies to --jwt-issuers: one secret would let its
    // holder sign for every issuer
    const rawSecret = where ? entry.secret : s.jwt_secret;
    const secrets = (Array.isArray(rawSecret) ? rawSecret : [rawSecret])
      .filter((value): value is string => typeof value === 'string')
      .map(value => value.trim())
      .filter(Boolean);
    const secretOption = where ? option('secret') : '--jwt-secret';
    if (!claim)
      throw new Error(`${this.name}: ${option('identity_claim')} is empty`);
    if (algorithms.length === 0)
      throw new Error(
        `${this.name}: ${option('algorithm')} lists no algorithm`
      );
    const refused = algorithms.filter(alg => !JWT_ALGORITHMS.includes(alg));
    if (refused.length > 0)
      throw new Error(
        `${this.name}: ${option('algorithm')} ${refused.join(', ')} refused; ` +
          `known algorithms: ${JWT_ALGORITHMS.join(', ')}`
      );
    // A JWKS publishes public keys: reading one as an HMAC secret would let
    // anyone holding the published key sign tokens. HS* therefore needs its
    // own shared secret, and the two key sources never mix.
    const hmac = algorithms.filter(alg => JWT_HMAC_ALGORITHMS.includes(alg));
    if (secrets.length > 0) {
      if (jwksUri)
        throw new Error(
          `${this.name}: ${secretOption} and ${option('jwks_uri')} are ` +
            'exclusive: a shared secret verifies HS* tokens, a JWKS ' +
            'asymmetric ones'
        );
      if (hmac.length !== algorithms.length)
        throw new Error(
          `${this.name}: ${option('algorithm')} must list only HS* ` +
            `algorithms when ${secretOption} is set, such as HS256`
        );
      const required = Math.max(...hmac.map(alg => HMAC_SECRET_BYTES[alg]));
      for (const secret of secrets) {
        const bytes = Buffer.byteLength(secret, 'utf8');
        if (bytes < required)
          throw new Error(
            `${this.name}: ${secretOption} is ${bytes} bytes, but ` +
              `${hmac.join(', ')} needs at least ${required}`
          );
      }
    } else if (hmac.length > 0) {
      throw new Error(
        `${this.name}: ${option('algorithm')} lists ${hmac.join(', ')}, ` +
          `which needs ${secretOption}`
      );
    }
    // A per-issuer key is for a provider that registered its own key; left
    // out, the global key is ldap-rest's, shared by every issuer
    const ownDecryption =
      entry.decryption_key !== undefined ||
      entry.decryption_key_file !== undefined ||
      entry.key_management_algorithm !== undefined ||
      entry.content_encryption !== undefined;
    const decryption = ownDecryption
      ? this.decryption(
          (entry.decryption_key ?? '').trim(),
          (entry.decryption_key_file ?? '').trim(),
          entry.key_management_algorithm ?? [],
          entry.content_encryption ?? [],
          where
        )
      : this.globalDecryption;
    const encryptedOnly = entry.encrypted_only ?? s.jwt_encrypted_only;
    if (encryptedOnly && !decryption)
      throw new Error(
        `${this.name}: ${where ? `${where}encrypted_only` : '--jwt-encrypted-only'} ` +
          'needs a decryption key'
      );
    this.httpUrl(issuer, where ? `--jwt-issuers "${issuer}"` : '--jwt-issuer');
    this.trusted.set(issuer, {
      issuer,
      option: where ? `--jwt-issuers "${issuer}"` : '--jwt-issuer',
      jwksUri: jwksUri ? this.httpUrl(jwksUri, option('jwks_uri')) : undefined,
      secrets:
        secrets.length > 0
          ? secrets.map(secret => new TextEncoder().encode(secret))
          : undefined,
      decryption,
      encryptedOnly,
      claim,
      prefix: entry.identity_prefix ?? '',
      allowed,
      algorithms,
      verifyOptions: {
        issuer,
        audience: audience.length > 0 ? audience : undefined,
        algorithms,
        clockTolerance: s.jwt_clock_tolerance,
        requiredClaims: ['exp'],
        ...(type ? { typ: type } : {}),
      },
    });
  }

  /**
   * What decrypts this issuer's JWE tokens, if it issues any. A JWE carries
   * no readable `iss`, so the key and the algorithms it serves are checked
   * here, once, rather than on the request path.
   */
  private decryption(
    inline: string,
    file: string,
    keyManagement: string[],
    contentEncryption: string[],
    where: string
  ): Decryption | undefined {
    const keyOption = where ? `${where}decryption_key` : '--jwt-decryption-key';
    const fileOption = where
      ? `${where}decryption_key_file`
      : '--jwt-decryption-key-file';
    const algOption = where
      ? `${where}key_management_algorithm`
      : '--jwt-key-management-algorithm';
    const encOption = where
      ? `${where}content_encryption`
      : '--jwt-content-encryption';
    if (inline && file)
      throw new Error(
        `${this.name}: ${keyOption} and ${fileOption} are exclusive`
      );
    if (!inline && !file) {
      if (keyManagement.length > 0 || contentEncryption.length > 0)
        throw new Error(
          `${this.name}: ${algOption} and ${encOption} need ${keyOption}`
        );
      return undefined;
    }
    if (keyManagement.length === 0)
      throw new Error(`${this.name}: ${keyOption} needs ${algOption}`);
    if (contentEncryption.length === 0)
      throw new Error(`${this.name}: ${keyOption} needs ${encOption}`);
    const refusedAlg = keyManagement.filter(
      alg => !JWT_KEY_MANAGEMENT_ALGORITHMS.includes(alg)
    );
    if (refusedAlg.length > 0)
      throw new Error(
        `${this.name}: ${algOption} ${refusedAlg.join(', ')} refused; ` +
          `known algorithms: ${JWT_KEY_MANAGEMENT_ALGORITHMS.join(', ')}`
      );
    const refusedEnc = contentEncryption.filter(
      enc => !JWT_CONTENT_ENCRYPTIONS.includes(enc)
    );
    if (refusedEnc.length > 0)
      throw new Error(
        `${this.name}: ${encOption} ${refusedEnc.join(', ')} refused; ` +
          `known content encryptions: ${JWT_CONTENT_ENCRYPTIONS.join(', ')}`
      );
    let raw: string;
    try {
      raw = inline || readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error(
        `${this.name}: cannot read ${fileOption} ${file}: ${String(err)}`
      );
    }
    return this.parseDecryptionKey(
      raw.trim(),
      keyManagement,
      contentEncryption,
      file ? `${fileOption} ${file}` : keyOption
    );
  }

  /**
   * Read a private key or an `oct` JWK and check that it can serve every
   * algorithm the issuer accepts.
   */
  private parseDecryptionKey(
    raw: string,
    keyManagement: string[],
    contentEncryption: string[],
    where: string
  ): Decryption {
    if (!raw) throw new Error(`${this.name}: ${where} is empty`);
    let key: KeyObject | Uint8Array;
    let kid: string | undefined;
    if (raw.startsWith('{')) {
      let jwk: unknown;
      try {
        jwk = JSON.parse(raw);
      } catch (err) {
        throw new Error(
          `${this.name}: ${where} is not valid JSON: ${String(err)}`
        );
      }
      if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk))
        throw new Error(`${this.name}: ${where} is not a JWK object`);
      const record = jwk as Record<string, unknown>;
      if (typeof record.kid === 'string') kid = record.kid;
      if (record.kty === 'oct') {
        if (typeof record.k !== 'string')
          throw new Error(`${this.name}: ${where} has no "k" member`);
        key = new Uint8Array(Buffer.from(record.k, 'base64url'));
      } else {
        try {
          key = createPrivateKey({ key: jwk as JsonWebKey, format: 'jwk' });
        } catch (err) {
          throw new Error(
            `${this.name}: ${where} is not a private JWK: ${String(err)}`
          );
        }
      }
    } else {
      try {
        key = createPrivateKey(raw);
      } catch (err) {
        throw new Error(
          `${this.name}: ${where} is not an unencrypted PEM private key: ` +
            String(err)
        );
      }
    }
    const types = new Set(keyManagement.map(keyTypeOf));
    if (types.size !== 1 || types.has(undefined))
      throw new Error(
        `${this.name}: ${where}: ${keyManagement.join(', ')} do not all ` +
          'use the same kind of key'
      );
    const expected = [...types][0];
    const actual = key instanceof Uint8Array ? 'oct' : key.asymmetricKeyType;
    if (actual !== expected)
      throw new Error(
        `${this.name}: ${where} is a ${actual ?? 'non-asymmetric'} key, ` +
          `not ${expected} as ${keyManagement.join(', ')} requires`
      );
    // A key of the wrong size only fails when a token arrives, as a 401
    // with no hint at the configuration
    if (key instanceof Uint8Array) {
      for (const alg of keyManagement) {
        const size = KEY_WRAP_BYTES[alg];
        if (size !== undefined && key.length !== size)
          throw new Error(
            `${this.name}: ${where} is ${key.length} bytes, but ${alg} ` +
              `needs ${size}`
          );
        if (alg === 'dir')
          for (const enc of contentEncryption) {
            const needed = CONTENT_KEY_BYTES[enc];
            if (needed !== undefined && key.length !== needed)
              throw new Error(
                `${this.name}: ${where} is ${key.length} bytes, but dir ` +
                  `with ${enc} needs ${needed}`
              );
          }
      }
    } else if (expected === 'rsa') {
      const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
      if (bits > 0 && bits < 2048)
        throw new Error(
          `${this.name}: ${where} is a ${bits}-bit RSA key; RSA-OAEP needs ` +
            'at least 2048 bits'
        );
    }
    return { key, keyManagement, contentEncryption, kid };
  }

  /**
   * An http(s) URL, or a startup refusal. Whoever can alter the keys on
   * their way can sign any identity, so plain http off this host is said.
   */
  private httpUrl(value: string, what: string): URL {
    const url = URL.canParse(value) ? new URL(value) : undefined;
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:'))
      throw new Error(`${this.name}: ${what} "${value}" is not an http(s) URL`);
    if (url.protocol === 'http:' && !loopback(url))
      this.logger.warn(
        `${this.name}: ${what} ${value} is plain http: the signing keys can ` +
          'be replaced on their way'
      );
    return url;
  }

  /** Unknown as soon as one issuer lets every one of its clients in */
  protected knownIdentities(): string[] | undefined {
    const known: string[] = [];
    for (const t of this.trusted.values()) {
      if (t.allowed.length === 0) return undefined;
      known.push(...t.allowed.map(c => t.prefix + c));
    }
    return known;
  }

  protected identitySource(): string {
    const claims = [...new Set([...this.trusted.values()].map(t => t.claim))];
    return (
      `req.user and req.userName: the token's ` +
      `${claims.map(c => `"${c}"`).join(' or ')} claim` +
      (this.several ? `, from ${this.trusted.size} issuers` : '')
    );
  }

  afterLoad(): void {
    super.afterLoad();
    for (const t of this.trusted.values())
      if (!t.verifyOptions.audience)
        this.logger.warn(
          `${this.name}: no audience for ${t.issuer}, so a token it ` +
            'signed for any other service is accepted here too'
        );
  }

  authMethod(req: DmRequest, res: Response, next: () => void): void {
    const match = BEARER.exec(req.headers.authorization ?? '');
    if (!match) {
      res.set('WWW-Authenticate', 'Bearer');
      return unauthorized(res);
    }
    void this.verify(match[1], req, res, next);
  }

  private refuse(res: Response, reason: string): void {
    this.logger.warn(`${this.name}: token refused: ${reason}`);
    res.set('WWW-Authenticate', 'Bearer error="invalid_token"');
    unauthorized(res);
  }

  private async verify(
    token: string,
    req: DmRequest,
    res: Response,
    next: () => void
  ): Promise<void> {
    const parts = token.split('.').length;
    if (parts === 5) return this.verifyEncrypted(token, req, res, next);
    if (parts !== 3) return this.refuse(res, 'not a compact JWT');
    // Refused before the keys are fetched: a token that cannot verify is
    // answered 401 even with the provider unreachable, and does not reach it
    let alg: unknown;
    try {
      ({ alg } = decodeProtectedHeader(token));
    } catch {
      alg = undefined;
    }
    const trusted = this.trustedFor(token);
    if (!trusted) return this.refuse(res, 'unreadable, or issuer not trusted');
    if (trusted.encryptedOnly)
      return this.refuse(res, 'this issuer requires an encrypted token');
    if (typeof alg !== 'string' || !trusted.algorithms.includes(alg))
      return this.refuse(res, 'unreadable, or alg not allowed');
    const payload = await this.checked(token, trusted, res);
    if (payload) this.identity(req, res, next, payload, trusted);
  }

  /**
   * A JWE token, whose plaintext is the signed JWT. The outer key only says
   * who can read it: the `iss` of the inner JWS is what selects the keys that
   * authenticate it, as for a plain JWS.
   */
  private async verifyEncrypted(
    token: string,
    req: DmRequest,
    res: Response,
    next: () => void
  ): Promise<void> {
    let header: ReturnType<typeof decodeProtectedHeader>;
    try {
      header = decodeProtectedHeader(token);
    } catch {
      return this.refuse(res, 'unreadable JWE header');
    }
    const { alg, enc, kid, cty, zip } = header as {
      alg?: unknown;
      enc?: unknown;
      kid?: unknown;
      cty?: unknown;
      zip?: unknown;
    };
    // Refused rather than decompressed: this server never issues one
    if (zip !== undefined) return this.refuse(res, 'compressed JWE refused');
    if (typeof alg !== 'string' || typeof enc !== 'string')
      return this.refuse(res, 'JWE without alg or enc');
    // The decryption key is ldap-rest's: the same key can be registered at
    // several providers, so the keys are tried once each, not once per issuer
    const keys = new Set<Decryption>();
    for (const t of this.trusted.values())
      if (t.decryption) keys.add(t.decryption);
    if (this.globalDecryption) keys.add(this.globalDecryption);
    const candidates = [...keys].filter(
      d =>
        d.keyManagement.includes(alg) &&
        d.contentEncryption.includes(enc) &&
        (typeof kid !== 'string' || d.kid === undefined || d.kid === kid)
    );
    if (candidates.length === 0)
      return this.refuse(res, 'no trusted key decrypts this JWE');
    let refusedKey = false;
    for (const d of candidates) {
      let plaintext: Uint8Array;
      try {
        ({ plaintext } = await compactDecrypt(token, d.key, {
          keyManagementAlgorithms: [alg],
          contentEncryptionAlgorithms: [enc],
        }));
      } catch {
        // Another configured key may be the one the token was encrypted to
        continue;
      }
      if (typeof cty === 'string' && !isJwtContentType(cty))
        return this.refuse(res, `JWE cty ${cty} is not JWT`);
      const inner = new TextDecoder().decode(plaintext);
      if (inner.split('.').length !== 3)
        return this.refuse(res, 'JWE payload is not a JWS');
      const issuer = issuerOf(inner);
      const trusted = issuer ? this.trusted.get(issuer) : undefined;
      if (!trusted)
        return this.refuse(res, 'the inner JWT names an untrusted issuer');
      if (!trusted.decryption)
        return this.refuse(
          res,
          'the inner JWT names an issuer that does not accept encrypted tokens'
        );
      // The same pre-check as a plain JWS, before any key is fetched
      let innerAlg: unknown;
      try {
        ({ alg: innerAlg } = decodeProtectedHeader(inner));
      } catch {
        return this.refuse(res, 'unreadable inner JWT header');
      }
      if (
        typeof innerAlg !== 'string' ||
        !trusted.algorithms.includes(innerAlg)
      )
        return this.refuse(res, 'unreadable, or alg not allowed');
      // Two entries may name the same key: another candidate can be the one
      // this issuer accepts
      if (trusted.decryption !== d) {
        refusedKey = true;
        continue;
      }
      const payload = await this.checked(inner, trusted, res);
      if (payload) this.identity(req, res, next, payload, trusted);
      return;
    }
    return this.refuse(
      res,
      refusedKey
        ? 'the inner JWT names an issuer that does not accept this key'
        : 'no key decrypts this JWE'
    );
  }

  /**
   * Verify a token, and answer the request when it cannot be: 401 for a
   * token jose refuses, 503 when the keys could not be had.
   *
   * @returns the claims, or undefined once the response is sent
   */
  private async checked(
    token: string,
    t: Trusted,
    res: Response
  ): Promise<JWTPayload | undefined> {
    try {
      return await this.verified(token, t);
    } catch (err) {
      const code = codeOf(err);
      if (typeof code === 'string' && TOKEN_ERRORS.has(code))
        this.refuse(res, code);
      else {
        if (err instanceof KeysUnavailable)
          this.logger.debug(`${this.name}: 503: ${err.message}`);
        else
          this.logger.error(
            `${this.name}: cannot verify tokens: ${String(err)}`
          );
        serviceUnavailable(res);
      }
      return undefined;
    }
  }

  /** Publish the caller a verified token names, or refuse it */
  private identity(
    req: DmRequest,
    res: Response,
    next: () => void,
    payload: JWTPayload,
    t: Trusted
  ): void {
    const identity = payload[t.claim];
    if (typeof identity !== 'string' || identity.length === 0)
      return this.refuse(res, `no "${t.claim}" claim`);
    if (t.allowed.length > 0 && !t.allowed.includes(identity)) {
      this.logger.warn(`${this.name}: client ${identity} is not allowed`);
      return forbidden(res);
    }
    this.publishIdentity(req, t.prefix + identity);
    next();
  }

  /**
   * The issuer whose keys judge a token, chosen by the `iss` the token
   * carries before its signature is checked. That only narrows the keys to
   * one issuer's, which must then verify it: the keys of every issuer are
   * never tried in turn, which would let any of them vouch for a token
   * naming another. An unknown issuer is refused without fetching anything.
   */
  private trustedFor(token: string): Trusted | undefined {
    const issuer = issuerOf(token);
    return issuer ? this.trusted.get(issuer) : undefined;
  }

  private async verified(token: string, t: Trusted): Promise<JWTPayload> {
    if (t.secrets) return this.hmacVerified(token, t);
    const keys = await this.keySet(t);
    try {
      return (await jwtVerify(token, keys, t.verifyOptions)).payload;
    } catch (err) {
      // A set whose keys carry no `kid` can offer several candidates: jose
      // hands them over rather than trying each one
      if (codeOf(err) !== 'ERR_JWKS_MULTIPLE_MATCHING_KEYS') throw err;
      for await (const key of err as AsyncIterable<CryptoKey>) {
        try {
          return (await jwtVerify(token, key, t.verifyOptions)).payload;
        } catch (inner) {
          if (codeOf(inner) !== 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED')
            throw inner;
        }
      }
      throw new errors.JWSSignatureVerificationFailed();
    }
  }

  /**
   * Check an HS* token against each of the issuer's secrets, in order, so a
   * rotation keeps the previous secret valid until its tokens expire.
   */
  private async hmacVerified(token: string, t: Trusted): Promise<JWTPayload> {
    let refused: Error | undefined;
    for (const secret of t.secrets ?? []) {
      try {
        return (await jwtVerify(token, secret, t.verifyOptions)).payload;
      } catch (err) {
        // A claim failure is final: another secret would not fix it
        if (codeOf(err) !== 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED') throw err;
        refused = err instanceof Error ? err : undefined;
      }
    }
    throw refused ?? new errors.JWSSignatureVerificationFailed();
  }

  /**
   * The provider's keys, once discovery has named them. A failed discovery
   * is answered 503 for {@link AuthJwt.retryMs} before a request tries again.
   */
  private keySet(t: Trusted): Promise<JWTVerifyGetKey> {
    if (t.keys && t.failedAt === undefined) return t.keys;
    if (
      t.failedAt !== undefined &&
      performance.now() - t.failedAt < AuthJwt.retryMs
    )
      return Promise.reject(
        new KeysUnavailable(`discovery of ${t.issuer} failed, retrying shortly`)
      );
    t.failedAt = undefined;
    t.keys = this.locateJwks(t).then(
      uri => this.remoteSet(t, uri),
      (err: unknown) => {
        t.failedAt = performance.now();
        this.logger.error(
          `${this.name}: discovery of ${t.issuer} failed: ${String(err)}`
        );
        throw new KeysUnavailable(
          `discovery of ${t.issuer} failed, retrying shortly`
        );
      }
    );
    return t.keys;
  }

  /**
   * jose caches the set for 10 minutes and fetches it again sooner for a
   * token naming a key it does not hold, at most every 30 seconds after a
   * success. After a failure it neither waits nor keeps the keys it held:
   * here a failed fetch is followed by {@link AuthJwt.retryMs} without fetching,
   * during which the last keys fetched still verify tokens.
   */
  private remoteSet(t: Trusted, uri: URL): JWTVerifyGetKey {
    const remote = createRemoteJWKSet(uri, {
      ...AuthJwt.remoteOptions,
      [customFetch]: (url, init) => this.fetch(url, init),
    });
    let failedAt: number | undefined;
    /** The keys held when the last fetch failed, imported once */
    let local: JWTVerifyGetKey | undefined;
    const held: JWTVerifyGetKey = (...args) =>
      local
        ? local(...args)
        : Promise.reject(
            new KeysUnavailable(
              `the JWKS of ${t.issuer} could not be fetched, retrying shortly`
            )
          );
    return async (...args) => {
      if (
        failedAt !== undefined &&
        performance.now() - failedAt < AuthJwt.retryMs
      )
        return held(...args);
      try {
        const key = await remote(...args);
        failedAt = undefined;
        return key;
      } catch (err) {
        const code = codeOf(err);
        if (
          typeof code === 'string' &&
          (TOKEN_ERRORS.has(code) || code === 'ERR_JWKS_MULTIPLE_MATCHING_KEYS')
        )
          throw err;
        this.logger.error(
          `${this.name}: cannot fetch the JWKS of ${t.issuer} at ` +
            `${uri.href}: ${String(err)}`
        );
        failedAt = performance.now();
        const jwks = remote.jwks();
        local = jwks ? createLocalJWKSet(jwks) : undefined;
        return held(...args);
      }
    };
  }

  /** Read once: a provider moving its JWKS needs a restart */
  private async locateJwks(t: Trusted): Promise<URL> {
    if (t.jwksUri) return t.jwksUri;
    const issuer = t.issuer;
    const where = `${issuer.endsWith('/') ? issuer.slice(0, -1) : issuer}/.well-known/openid-configuration`;
    // No redirect, as jose follows none for the JWKS
    const response = await this.fetch(where, {
      redirect: 'error',
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`${where} answered ${response.status}`);
    const document = (await response.json()) as {
      issuer?: unknown;
      jwks_uri?: unknown;
    };
    // OpenID Connect Discovery 1.0 section 4.3: a document naming another
    // issuer is not this provider's
    if (document.issuer !== issuer)
      throw new Error(
        `${where} names issuer ${JSON.stringify(document.issuer)}, not ${issuer}` +
          (typeof document.issuer === 'string' &&
          document.issuer.replace(/\/$/, '') === issuer.replace(/\/$/, '')
            ? `: write ${this.several ? 'the --jwt-issuers key' : '--jwt-issuer'} ` +
              'exactly as the provider names itself, ' +
              'trailing slash included, since tokens carry that value'
            : '')
      );
    if (typeof document.jwks_uri !== 'string')
      throw new Error(`${where} names no jwks_uri`);
    return this.httpUrl(document.jwks_uri, `${where} jwks_uri`);
  }
}
