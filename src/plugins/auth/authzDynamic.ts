/**
 * @module plugins/auth/authzDynamic
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * LDAP-backed authentication + per-branch authorization plugin.
 *
 * Tokens are stored as entries under a dedicated LDAP branch (one entry per
 * bearer token). The plugin caches them and enforces read / write / delete
 * permissions on subsequent LDAP operations — so each client is scoped to
 * its own subtree without touching the process configuration.
 *
 * Entry shape (conventions, overridable via CLI):
 *   dn: cn=<token-name>,<authz-dynamic-base>
 *   cn: <token-name>
 *   userPassword: {SSHA}…             ← secret, hashed
 *   description: {"tenant":"acme",     ← JSON config
 *                "bases":[
 *                  {"dn":"ou=users,ou=acme,dc=example,dc=com",
 *                   "read":true,"write":true,"delete":true}
 *                ]}
 *
 * The entry is treated as "token for tenant `acme`, permitted to read/write/
 * delete under `ou=users,ou=acme,…`". Multiple bases per token are allowed.
 * Sub-branch matching is used (a permission on `ou=acme` covers
 * `ou=users,ou=acme`).
 */

import { randomBytes } from 'crypto';

import { Type } from '@sinclair/typebox';
import type { Express, Response } from 'express';
import type { SearchOptions } from 'ldapts';

import { defineRoute, type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import AuthBase, { type DmRequest } from '../../lib/auth/base.js';
import {
  baseAndTrustedOrigins,
  changesState,
  crossSite,
} from '../../lib/auth/crossSite.js';
import { runTogether } from '../../lib/authz/composition.js';
import {
  AuthzRefusedError,
  ForbiddenError,
  isAuthzRefusal,
  NotFoundError,
  UnauthorizedError,
} from '../../lib/errors.js';
import type {
  AttributesList,
  AttributeValue,
  ModifyRequest,
  SearchResult,
} from '../../lib/ldapActions.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import type { Hooks } from '../../hooks.js';
import {
  forbidden,
  ok,
  unauthorized,
} from '../../lib/expressFormatedResponses.js';
import {
  escapeDnValue,
  escapeLdapFilter,
  getParentDn,
  isDnInBranch,
  parseDirectoryDate,
} from '../../lib/utils.js';
import { hasOrganizationClass } from '../ldap/ldap.options.js';

import { dynamicOptions } from './auth.options.js';
import { sshaHash, verifyLdapPassword } from './authzDynamicHash.js';

// Spliced into the tenant branch templates and into a token's cn
const TENANT = '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$';

export const TokenCreateBody = Type.Object({
  tenant: Type.String({ pattern: TENANT }),
  name: Type.Optional(Type.String({ maxLength: 200 })),
});

export const TokenListQuery = Type.Object({
  // Only compared: a hand-made token's tenant need not match TENANT
  tenant: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
});

// Any cn: a token made by hand is listed, so it has to be revocable too. It
// only ever reaches an escaped filter
export const TokenParams = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 256 }),
});

export interface TokenSummary {
  id: string;
  tenant: string;
  name?: string;
  createdAt?: string;
}

export interface BranchAcl {
  dn: string;
  read?: boolean;
  write?: boolean;
  delete?: boolean;
}

export interface TokenConfig {
  tenant?: string;
  name?: string;
  bases?: BranchAcl[];
}

export interface TokenEntry {
  dn: string;
  cn: string;
  tenant: string;
  hash: string;
  bases: BranchAcl[];
}

/** Extends DmRequest with the resolved token entry for downstream hooks. */
export interface AuthzDynamicRequest extends DmRequest {
  authzToken?: TokenEntry;
}

/** A request whose verdict waits for the end of the authentication chain. */
interface PendingRequest extends AuthzDynamicRequest {
  authzDynamicPending?: boolean;
  authzDynamicPendingReason?: string;
  authzDynamicBypass?: string[];
}

function asString(v: AttributeValue | undefined): string | undefined {
  if (v == null) return undefined;
  if (Array.isArray(v)) {
    const first = v[0];
    return first == null
      ? undefined
      : Buffer.isBuffer(first)
        ? first.toString()
        : String(first);
  }
  if (Buffer.isBuffer(v)) return v.toString();
  return String(v);
}

export default class AuthzDynamic extends AuthBase {
  static optionDefinitions = dynamicOptions;

  name = 'authzDynamic';
  roles: Role[] = ['auth', 'authz', 'configurable'] as const;

  private tokens: TokenEntry[] = [];
  private lastLoad = 0;
  private lastFailure = 0;
  private readonly cacheTtlMs: number;
  private readonly failureBackoffMs: number;
  private readonly base: string;
  private readonly tokenAttr: string;
  private readonly configAttr: string;
  private readonly tenantAttr: string;
  private readonly reloadEndpoint: boolean;
  private readonly tokenAdmins: string[];
  private readonly tenantBranches: string[];
  private loading?: Promise<void>;
  private loadGeneration = 0;
  private landedGeneration = 0;
  /** Where a browser may send a change the trusted proxy vouches for */
  private readonly origins: readonly string[];

  constructor(server: DM) {
    super(server);
    const settings = this.options(dynamicOptions);
    this.base = settings.authz_dynamic_base;
    this.cacheTtlMs = settings.authz_dynamic_cache_ttl * 1000;
    // Backoff window after a failed reload, so that LDAP outages don't turn
    // into a per-request retry storm. Defaults to max(1/4 × TTL, 5s).
    this.failureBackoffMs = Math.max(Math.floor(this.cacheTtlMs / 4), 5000);
    this.tokenAttr = settings.authz_dynamic_token_attribute;
    this.configAttr = settings.authz_dynamic_config_attribute;
    this.tenantAttr = settings.authz_dynamic_tenant_attribute;
    this.reloadEndpoint = settings.authz_dynamic_reload_endpoint;
    this.tokenAdmins = settings.authz_dynamic_token_admin;
    this.tenantBranches = settings.authz_dynamic_tenant_branch;
    // Read and checked under this bypass only, so that no other deployment
    // fails to start on a value this plugin never uses. A bypass added to a
    // running server trusts no origin: it refuses rather than guesses
    this.origins = settings.authz_dynamic_bypass.includes('trusted-proxy')
      ? baseAndTrustedOrigins(this.config, this.name)
      : [];

    if (!this.base) {
      throw new Error(
        'authzDynamic requires --authz-dynamic-base (the LDAP branch holding token entries)'
      );
    }
    if (this.tokenAdmins.length > 0) {
      if (this.tenantBranches.length === 0)
        throw new Error(
          'authzDynamic: --authz-dynamic-token-admin needs --authz-dynamic-tenant-branch, the branches a new token is scoped to'
        );
      const unscoped = this.tenantBranches.filter(b => !b.includes('{tenant}'));
      // A template without the placeholder would give every tenant's token
      // the same branch
      if (unscoped.length > 0)
        throw new Error(
          `authzDynamic: --authz-dynamic-tenant-branch ${unscoped.join(', ')} has no {tenant} placeholder`
        );
      // Issued tokens are organizationalRole + simpleSecurityObject entries,
      // whose schema has these two attributes, not arbitrary ones
      if (
        this.tokenAttr !== 'userPassword' ||
        this.configAttr !== 'description'
      )
        throw new Error(
          'authzDynamic: --authz-dynamic-token-admin stores tokens in userPassword and description; drop --authz-dynamic-token-attribute and --authz-dynamic-config-attribute'
        );
    }
  }

  api(app: Express): void {
    // Register the AuthBase middleware (runs authMethod per request).
    super.api(app);

    if (this.reloadEndpoint) {
      const prefix = this.config.api_prefix || '/api';
      /**
       * @openapi
       * summary: Reload the authz-dynamic token cache
       * description: |
       *   Forces an immediate reload of all token entries from the LDAP
       *   branch configured via `--authz-dynamic-base`.
       *
       *   **Conditional registration:** this endpoint is only added to the
       *   router when the server was started with
       *   `--authz-dynamic-reload-endpoint true`.  It will be absent
       *   (404) otherwise.
       *
       *   **Authentication required:** the request must carry a valid
       *   `Authorization: Bearer <token>` header that matches an existing
       *   entry in the token cache.  An unauthenticated or unrecognised
       *   token receives a `401` response.
       *
       *   On success the response includes the number of tokens now held
       *   in the in-memory cache.  This count can be used to verify that
       *   the expected entries are present after adding or removing tokens
       *   in LDAP.
       * security:
       *   - BearerAuth: []
       * responses:
       *   '200':
       *     description: Cache reloaded successfully.
       *     content:
       *       application/json:
       *         schema:
       *           type: object
       *           required: [success, tokens]
       *           properties:
       *             success:
       *               type: boolean
       *               example: true
       *             tokens:
       *               type: integer
       *               description: Number of token entries now in the cache.
       *               example: 3
       *         example:
       *           success: true
       *           tokens: 3
       *   '401':
       *     description: Missing, invalid, or unrecognised bearer token.
       */
      defineRoute(app, {
        method: 'post',
        path: `${prefix}/v1/authz-dynamic/reload`,
        handler: async ({ req, res }) => {
          // Only an already-authenticated token may trigger reload.
          const typed = req as AuthzDynamicRequest;
          if (!typed.authzToken) {
            unauthorized(res);
            return;
          }
          await this.reload();
          ok(res, { success: true, tokens: this.tokens.length });
        },
      });
      this.logger.info(
        `authzDynamic reload endpoint registered at ${prefix}/v1/authz-dynamic/reload`
      );
    }

    if (this.tokenAdmins.length > 0) this.tokenApi(app);
  }

  /** See docs/usage/plugins/auth/authz-dynamic.md. */
  private tokenApi(app: Express): void {
    // Literal paths: the OpenAPI generator reads them from here
    const prefix = this.config.api_prefix || '/api';

    /**
     * @openapi
     * summary: Issue a token for a tenant
     * description: |
     *   Generates a bearer token scoped to the tenant's branches
     *   (`--authz-dynamic-tenant-branch`, `{tenant}` replaced), with read,
     *   write and delete on each. Only the hash is stored: **the token is
     *   returned once**, in this response.
     *
     *   Reserved to the identities named by `--authz-dynamic-token-admin`;
     *   a request authenticated with one of this plugin's tokens is refused.
     * requestBody:
     *   required: true
     *   content:
     *     application/json:
     *       example:
     *         tenant: acme
     *         name: SCIM provisioning
     * responses:
     *   '200':
     *     description: Token issued.
     *     content:
     *       application/json:
     *         example:
     *           id: acme-3f9c2a1b7d4e
     *           tenant: acme
     *           name: SCIM provisioning
     *           token: q8Vb0n2c...
     *   '403':
     *     description: The caller may not manage tokens.
     *   '404':
     *     description: One of the tenant's branches does not exist.
     */
    defineRoute(app, {
      method: 'post',
      path: `${prefix}/v1/authz-dynamic/tokens`,
      body: TokenCreateBody,
      handler: async ({ req, res, body }) => {
        this.requireTokenAdmin(req as AuthzDynamicRequest);
        ok(res, await this.issueToken(body.tenant, body.name));
      },
    });

    /**
     * @openapi
     * summary: List issued tokens
     * description: |
     *   Lists the tokens under `--authz-dynamic-base`, optionally for one
     *   tenant. Hashes are never returned.
     * responses:
     *   '200':
     *     description: The tokens.
     *     content:
     *       application/json:
     *         example:
     *           - id: acme-3f9c2a1b7d4e
     *             tenant: acme
     *             name: SCIM provisioning
     *             createdAt: '2026-12-16T10:12:00.000Z'
     */
    defineRoute(app, {
      method: 'get',
      path: `${prefix}/v1/authz-dynamic/tokens`,
      query: TokenListQuery,
      handler: async ({ req, res, query }) => {
        this.requireTokenAdmin(req as AuthzDynamicRequest);
        ok(res, await this.listTokens(query.tenant));
      },
    });

    /**
     * @openapi
     * summary: Revoke a token
     * description: |
     *   Deletes the token entry and reloads the cache, so this instance
     *   refuses the token from the next request on; other replicas refuse it
     *   at their next reload. Idempotent: an unknown id answers `200`.
     * responses:
     *   '200':
     *     description: Token revoked, or already absent.
     *     content:
     *       application/json:
     *         example:
     *           id: acme-3f9c2a1b7d4e
     */
    defineRoute(app, {
      method: 'delete',
      path: `${prefix}/v1/authz-dynamic/tokens/:id`,
      params: TokenParams,
      handler: async ({ req, res, params }) => {
        this.requireTokenAdmin(req as AuthzDynamicRequest);
        await this.revokeToken(params.id);
        ok(res, { id: params.id });
      },
    });

    this.logger.info(
      `authzDynamic token API registered at ${prefix}/v1/authz-dynamic/tokens`
    );
  }

  /**
   * A request carrying one of this plugin's tokens is refused whoever else
   * vouched for it: a tenant must not be able to mint itself a wider token.
   */
  private requireTokenAdmin(req: AuthzDynamicRequest): void {
    if (req.authzToken)
      throw new ForbiddenError('A tenant token may not manage tokens');
    if (!req.user) throw new UnauthorizedError();
    if (!this.tokenAdmins.includes(req.user))
      throw new ForbiddenError(`${req.user} may not manage tokens`);
  }

  private async issueToken(
    tenant: string,
    name?: string
  ): Promise<TokenSummary & { token: string }> {
    const bases: BranchAcl[] = this.tenantBranches.map(template => ({
      dn: template.split('{tenant}').join(escapeDnValue(tenant)),
      read: true,
      write: true,
      delete: true,
    }));
    for (const { dn } of bases) {
      if (!(await this.entryExists(dn)))
        throw new NotFoundError(`No branch ${dn} for tenant ${tenant}`);
    }

    const id = `${tenant}-${randomBytes(6).toString('hex')}`;
    const token = randomBytes(32).toString('base64url');
    const config: TokenConfig = { tenant, ...(name ? { name } : {}), bases };
    await this.server.ldap.system.add(this.tokenDn(id), {
      objectClass: ['top', 'organizationalRole', 'simpleSecurityObject'],
      cn: id,
      [this.tokenAttr]: sshaHash('sha512', token),
      [this.configAttr]: JSON.stringify(config),
    });
    await this.reload();
    this.logger.info(`authzDynamic: issued token ${id} for tenant ${tenant}`);
    return { id, tenant, ...(name ? { name } : {}), token };
  }

  private async tokenEntries(
    filter: string,
    attributes: string[]
  ): Promise<SearchResult['searchEntries']> {
    const result = (await this.server.ldap.system.search(
      {
        filter,
        scope: 'sub',
        paged: false,
        attributes: ['cn', this.tokenAttr, ...attributes],
      },
      this.base
    )) as SearchResult;
    return (result.searchEntries || []).filter(
      entry => asString(entry.cn) && asString(entry[this.tokenAttr])
    );
  }

  private async listTokens(tenant?: string): Promise<TokenSummary[]> {
    const tokens: TokenSummary[] = [];
    for (const entry of await this.tokenEntries('(cn=*)', [
      this.configAttr,
      this.tenantAttr,
      'createTimestamp',
    ])) {
      const id = asString(entry.cn) as string;
      let config: TokenConfig = {};
      try {
        config = (JSON.parse(asString(entry[this.configAttr]) || '{}') ||
          {}) as TokenConfig;
      } catch {
        // Listed all the same: an operator has to see it to revoke it
      }
      const owner = this.tenantOf(entry, id, config);
      if (tenant && owner !== tenant) continue;
      const created = entry.createTimestamp
        ? parseDirectoryDate(entry.createTimestamp)
        : null;
      tokens.push({
        id,
        tenant: owner,
        ...(typeof config.name === 'string' ? { name: config.name } : {}),
        ...(created ? { createdAt: created.toISOString() } : {}),
      });
    }
    return tokens.sort((a, b) => a.id.localeCompare(b.id));
  }

  private async revokeToken(id: string): Promise<void> {
    // By cn, as listed: a token made by hand need not sit at cn=<id>,<base>
    for (const entry of await this.tokenEntries(
      `(cn=${escapeLdapFilter(id)})`,
      []
    )) {
      try {
        await this.server.ldap.system.delete(String(entry.dn));
        this.logger.info(`authzDynamic: revoked token ${id} (${entry.dn})`);
      } catch (err) {
        if ((err as { code?: number }).code !== 32) throw err;
      }
    }
    // Even for an absent entry: the cache may still hold one deleted by hand.
    // A failed load is an error: the revoked token would stay valid.
    await this.loadTokens();
  }

  /**
   * The tenant a token entry acts as: the `tenant` of its JSON, else the
   * tenant attribute (default `cn`), else its cn. The cache and the listing
   * share it, so `GET /tokens?tenant=` finds the tokens acting as that tenant.
   *
   * @param entry token entry
   * @param cn its cn
   * @param config its parsed JSON, if any
   * @returns the tenant
   */
  private tenantOf(
    entry: SearchResult['searchEntries'][number],
    cn: string,
    config?: TokenConfig
  ): string {
    if (config && typeof config.tenant === 'string' && config.tenant)
      return config.tenant;
    return this.tenantAttr === 'cn'
      ? cn
      : asString(entry[this.tenantAttr]) || cn;
  }

  private tokenDn(id: string): string {
    return `cn=${escapeDnValue(id)},${this.base}`;
  }

  private async entryExists(dn: string): Promise<boolean> {
    try {
      const result = (await this.server.ldap.system.search(
        {
          filter: '(objectClass=*)',
          scope: 'base',
          paged: false,
          attributes: ['dn'],
        },
        dn
      )) as SearchResult;
      return (result.searchEntries || []).length > 0;
    } catch (err) {
      if ((err as { code?: number }).code === 32) return false;
      throw err;
    }
  }

  /**
   * Load token entries from LDAP. Swallows errors so a transient LDAP hiccup
   * does not poison the cache — the previous snapshot stays in use.
   */
  async reload(): Promise<void> {
    try {
      await this.loadTokens();
    } catch (err) {
      this.lastFailure = Date.now();
      this.logger.error(
        `authzDynamic: failed to load tokens from ${this.base}: ${String(err)}`
      );
    }
  }

  /** {@link reload}, throwing when the directory cannot be read. */
  private async loadTokens(): Promise<void> {
    // A load started before a revocation must not land after the one the
    // revocation started, or it would put the revoked token back. Only a
    // newer load that landed supersedes it: one that failed must not throw
    // the revocation's away
    const generation = ++this.loadGeneration;
    const attrs = Array.from(
      new Set(['dn', 'cn', this.tokenAttr, this.configAttr, this.tenantAttr])
    );
    // As the server: the token store, loaded by the server whatever request triggers it
    const result = (await this.server.ldap.system.search(
      {
        filter: '(objectClass=*)',
        scope: 'sub',
        paged: false,
        attributes: attrs,
      },
      this.base
    )) as SearchResult;

    const next: TokenEntry[] = [];
    for (const entry of result.searchEntries || []) {
      const dn = typeof entry.dn === 'string' ? entry.dn : String(entry.dn);
      const cn = asString(entry.cn) || '';
      const hash = asString(entry[this.tokenAttr]) || '';
      if (!hash) continue; // skip container OUs / entries without secret

      let parsed: TokenConfig | undefined;
      let bases: BranchAcl[] = [];
      const cfgRaw = asString(entry[this.configAttr]);
      if (cfgRaw) {
        try {
          parsed = JSON.parse(cfgRaw) as TokenConfig;
          if (parsed && Array.isArray(parsed.bases)) {
            bases = parsed.bases
              .filter(b => b && typeof b.dn === 'string' && b.dn.length > 0)
              .map(b => ({
                dn: b.dn,
                read: this.aclFlag(b.read, 'read', b.dn, dn),
                write: this.aclFlag(b.write, 'write', b.dn, dn),
                delete: this.aclFlag(b.delete, 'delete', b.dn, dn),
              }));
          }
        } catch (err) {
          this.logger.warn(
            `authzDynamic: invalid JSON in ${this.configAttr} of ${dn}: ${String(err)}`
          );
        }
      }

      next.push({
        dn,
        cn,
        tenant: this.tenantOf(entry, cn, parsed),
        hash,
        bases,
      });
    }

    if (generation < this.landedGeneration) return;
    this.landedGeneration = generation;
    this.tokens = next;
    this.lastLoad = Date.now();
    this.lastFailure = 0;
    this.logger.info(
      `authzDynamic: loaded ${next.length} token(s) from ${this.base}`
    );
  }

  /**
   * Read one ACL flag of a token's JSON.
   *
   * Only the boolean `true` grants the permission: every string is truthy,
   * `"false"`, `"no"` and `"0"` included.
   *
   * @param value flag as the token's JSON holds it
   * @param flag flag name, for the warning
   * @param branch branch the flag applies to
   * @param tokenDn DN of the token entry
   * @returns whether the permission is granted
   */
  private aclFlag(
    value: unknown,
    flag: string,
    branch: string,
    tokenDn: string
  ): boolean {
    if (typeof value === 'boolean') return value;
    if (value !== undefined)
      this.logger.warn(
        `authzDynamic: ${flag} flag of ${branch} in ${tokenDn} is ${String(
          JSON.stringify(value)
        )}, not a boolean: permission refused`
      );
    return false;
  }

  /**
   * Ensure the cache is fresh (blocks if reloading).
   *
   * On a bootstrap or successful reload the cache is valid for
   * `cacheTtlMs`. If the load fails, we still refuse to retry on every
   * request — `failureBackoffMs` (default 1/4 of TTL, min 5 s) keeps the
   * previous snapshot in use and shields LDAP from a thundering-herd
   * during an outage.
   */
  private async ensureFresh(): Promise<void> {
    const now = Date.now();
    if (this.lastLoad > 0 && now - this.lastLoad < this.cacheTtlMs) return;
    // Under a current failure window, stick with the previous snapshot.
    if (
      this.lastFailure > 0 &&
      now - this.lastFailure < this.failureBackoffMs
    ) {
      return;
    }
    if (this.loading) return this.loading;
    this.loading = this.reload().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  /**
   * The caller a trusted proxy named, where the bypass counts its word.
   *
   * `trustedProxy` marks the *address* it trusts, and fills `proxyAuthUser`
   * only when the proxy named someone. Accepting the mark alone would hand
   * the whole directory to every host of a `--trusted-proxy` range —
   * `10.0.0.0/8` being all of it — with no token and no ACL. The vouch has to
   * name a caller.
   */
  private proxyVouch(req: DmRequest, allowed: string[]): string | undefined {
    const proxied = req as DmRequest & {
      trustedProxy?: boolean;
      proxyAuthUser?: string;
    };
    return allowed.includes('trusted-proxy') && proxied.trustedProxy === true
      ? proxied.proxyAuthUser
      : undefined;
  }

  /** Whether a browser asks for a change on behalf of another site */
  private crossSiteChange(req: DmRequest): boolean {
    return changesState(req) && crossSite(req, this.origins);
  }

  /**
   * Whether this request is allowed past the token ACLs without a token.
   *
   * The plugin used to step aside as soon as anything else had set
   * `req.user`, which is not a decision anyone wrote down: with
   * `core/auth/token` and this plugin both unscoped, the dispatcher runs the
   * token plugin first, it sets `req.user`, and every LDAP operation of that
   * request was then checked against no ACL at all — a branch-unrestricted
   * administrator. Registered the other way round, the same configuration
   * demanded both credentials. An ordering accident decided which.
   *
   * The comment that justified it named `trustedProxy + authzDynamic`, a
   * composition that never worked: `trustedProxy` sets `req.trustedProxy`
   * and `req.proxyAuthUser`, never `req.user`, so that pair never took this
   * path — while every authenticator that does set it, did.
   *
   * So the bypass is named now. `--authz-dynamic-bypass` lists the
   * identities that may skip the ACLs, plus `trusted-proxy` for the
   * composition the comment meant and `any-authenticated` for the old
   * behaviour, which a deployment relying on it can ask for in one line.
   *
   * @param req request being authenticated
   * @returns what allowed it past, or undefined when nothing does
   */
  private bypassReason(req: DmRequest, allowed: string[]): string | undefined {
    if (allowed.length === 0) return undefined;
    const vouched = this.proxyVouch(req, allowed);
    // Not for another site's change: the proxy's own credential (an SSO
    // cookie, HTTP Basic) goes with a browser whichever page asks
    if (vouched && !this.crossSiteChange(req))
      return `trusted-proxy vouching for ${vouched}`;
    if (!req.user) return undefined;
    if (allowed.includes('any-authenticated')) return 'any-authenticated';
    if (allowed.includes(req.user)) return `identity ${req.user}`;
    return undefined;
  }

  /**
   * Say, once and at startup, when a configuration is ambiguous.
   *
   * The dispatcher runs every authenticator claiming the winning prefix, so
   * this plugin sharing one with another means each request carries two
   * verdicts — and, before the bypass was named, which of them decided the
   * ACLs depended on registration order. A deployment reading as "tokens are
   * scoped to their tenant's branches" deserves to hear that on the first
   * line of its log rather than from an incident.
   */
  protected identitySource(): string {
    return "req.user and req.userName: the token's tenant";
  }

  /**
   * Refuse a token API no caller can reach, or that another instance serves.
   *
   * The token admins are identities another authenticator publishes. Where
   * this plugin authenticates the token API as well, it refuses a request
   * carrying none of its tokens unless the bypass lets that identity
   * through, and the API refuses one carrying a token of its own: an admin
   * outside the bypass, or this plugin alone on that path, is never served.
   * Where nothing authenticates it, nobody is an admin. And of two instances
   * serving the API, the first registered answers every call: the second's
   * admins and branches are never read.
   *
   * Judged on the server `--plugin` loads, once every plugin is there. A
   * plugin registered on a running server is asked on arrival, before the
   * ones registered after it: a server assembled that way answers for its
   * own composition, as it does for its routes.
   *
   * @throws Error when a token admin can never call the token API
   */
  assertComposition(): void {
    if (this.tokenAdmins.length === 0 || this.server.composed) return;
    const path = this.tokenApiPath;
    const rival = Object.values(this.server.loadedPlugins).find(
      plugin =>
        plugin !== this &&
        plugin instanceof AuthzDynamic &&
        plugin.tokenAdmins.length > 0 &&
        plugin.tokenApiPath === path
    );
    if (rival)
      throw new Error(
        `authzDynamic: ${this.name} and ${rival.name} both serve ${path}, and only the first registered answers: give --authz-dynamic-token-admin to one of them`
      );
    const guards = this.server.authenticatorsFor(path);
    if (guards.length === 0)
      throw new Error(
        `authzDynamic: no authentication plugin guards ${path}, so no caller there is ever a token admin`
      );
    if (!guards.includes(this)) return;
    const scope =
      'scope this plugin with auth_path_prefix to the paths tenants call';
    if (guards.length === 1)
      throw new Error(
        `authzDynamic: this plugin alone authenticates ${path}, where the token admins' identities come from another authenticator: ${scope}, or load theirs beside it`
      );
    const bypass = this.options(dynamicOptions).authz_dynamic_bypass;
    if (bypass.includes('any-authenticated')) return;
    const refused = this.tokenAdmins.filter(admin => !bypass.includes(admin));
    if (refused.length > 0)
      throw new Error(
        `authzDynamic: this plugin authenticates ${path} and refuses the token admin(s) ${refused.join(', ')}, absent from --authz-dynamic-bypass: ${scope}, or add them to the bypass`
      );
  }

  /** Where the token API is served: the path {@link tokenApi} mounts. */
  private get tokenApiPath(): string {
    return `${this.config.api_prefix || '/api'}/v1/authz-dynamic/tokens`;
  }

  afterLoad(): void {
    super.afterLoad();
    // The dispatcher's rule, not a looser one: it runs the plugins claiming
    // the longest matching prefix, so an unscoped plugin and a scoped one
    // never see the same request, nor do `/api` and `/api/admin`. Reading
    // either as sharing said here what the composition check contradicts.
    const sharing = Object.values(this.server.loadedPlugins)
      .filter(
        plugin =>
          plugin !== this &&
          plugin.roles?.includes('auth') &&
          runTogether(this, {
            name: plugin.name,
            pathPrefixes: (plugin as AuthBase).pathPrefixes || [],
          })
      )
      .map(plugin => plugin.name);
    if (sharing.length === 0) return;
    const bypass = this.options(dynamicOptions).authz_dynamic_bypass;
    this.logger.warn(
      `authzDynamic: ${sharing.join(', ')} authenticate the same paths as ` +
        'this plugin, so a request can arrive already identified. It is ' +
        (bypass.length === 0
          ? 'checked against the ACLs of the token it carries, and refused ' +
            'without one — set --authz-dynamic-bypass to let an identity ' +
            'through without a token.'
          : `let through without a token when it matches ${bypass.join(', ')} ` +
            '(--authz-dynamic-bypass), and checked against its token ACLs ' +
            'otherwise.')
    );
  }

  /**
   * The verdict `authMethod` could not reach on its own.
   *
   * A bypass is written in terms of the identity another authenticator
   * publishes, and the dispatcher runs them in registration order: asked
   * first, this plugin sees no identity yet and would refuse the very
   * request the bypass is for — order deciding the answer again, which is
   * the shape of the bug this fixes. So `authMethod` defers, and the
   * dispatcher calls this once every authenticator has run and before any
   * route: `req.user` is final here, and nothing has answered yet.
   *
   * A middleware of our own would not do. `api()` runs during registration,
   * and this plugin is not in `priority.json` — nor could it be, since a
   * named instance is matched by exact string and falls back into the
   * parallel batch — so the middleware would land wherever this plugin fell
   * among the others, and a route plugin registered first would answer
   * before the refusal.
   *
   * @param req request whose verdict was deferred
   * @param res response, ended when the request is refused
   * @param next continuation, called when it is allowed
   */
  afterChain(req: DmRequest, res: Response, next: () => void): void {
    const pending = req as PendingRequest;
    if (!pending.authzDynamicPending) return next();
    pending.authzDynamicPending = false;
    const allowed =
      pending.authzDynamicBypass ??
      this.options(dynamicOptions).authz_dynamic_bypass;
    const bypass = this.bypassReason(pending, allowed);
    if (bypass) {
      this.logger.info(
        `authzDynamic: request allowed past the token ACLs (${bypass})`
      );
      return next();
    }
    // The reason the deferral was taken rather than a generic sentence: the
    // same request logs the same line whether or not a bypass is configured.
    this.refuse(
      pending,
      res,
      allowed,
      pending.authzDynamicPendingReason ||
        'authzDynamic: no token on a request no bypass covers'
    );
  }

  /**
   * Refuse a request neither a token nor a bypass let through: `403` when
   * the trusted proxy named a caller and only the cross-site check set that
   * aside, `401` otherwise.
   *
   * @param req request refused
   * @param res response, ended here
   * @param allowed the bypass entries
   * @param warning why no token let it through
   */
  private refuse(
    req: DmRequest,
    res: Response,
    allowed: string[],
    warning: string
  ): void {
    const vouched = this.proxyVouch(req, allowed);
    if (vouched && this.crossSiteChange(req)) {
      // An administrator will have to find out why a console stopped working
      this.logger.warn(
        `authzDynamic: cross-site ${req.method} refused although the ` +
          `trusted proxy named ${vouched}; a console served from another ` +
          `origin must be listed in --auth-trusted-origin ` +
          // Already prefixed above
          `(${warning.replace(/^authzDynamic: /, '')})`
      );
      forbidden(res, 'Cross-site request refused');
      return;
    }
    this.logger.warn(warning);
    unauthorized(res);
  }

  /**
   * Refuse a request carrying no token of ours — unless a bypass may cover
   * it, in which case the verdict waits for the rest of the chain.
   *
   * A bypass names the identity another authenticator publishes, and the
   * dispatcher runs them in registration order: asked first, this plugin
   * sees no identity yet, and refusing there would make the answer depend on
   * that order again. So the request is marked and the middleware mounted in
   * `api()` decides, after every authenticator has run.
   *
   * @param req request with no usable token
   * @param res response, ended when the request is refused
   * @param next continuation, called when the verdict is deferred
   * @param warning what to log when it is refused outright
   */
  private refuseOrDefer(
    req: DmRequest,
    res: Response,
    next: () => void,
    warning: string,
    allowed: string[]
  ): void {
    const bypass = this.bypassReason(req, allowed);
    if (bypass) {
      this.logger.info(
        `authzDynamic: request allowed past the token ACLs (${bypass})`
      );
      this.passThrough(req, next);
      return;
    }
    if (!req.user && allowed.length > 0) {
      // Including a bearer nobody here knows: that is what another
      // authenticator's own credential looks like from in here, and it is
      // the case the deferral exists for. The refusal is only postponed —
      // and it keeps the sentence it would have been refused with.
      const pending = req as PendingRequest;
      pending.authzDynamicPending = true;
      pending.authzDynamicPendingReason = warning;
      pending.authzDynamicBypass = allowed;
      this.passThrough(req, next);
      return;
    }
    this.refuse(req, res, allowed, warning);
  }

  authMethod(req: DmRequest, res: Response, next: () => void): void {
    const allowed = this.options(dynamicOptions).authz_dynamic_bypass;
    const bypass = this.bypassReason(req, allowed);
    if (bypass) {
      // No token, so no frame: the hooks find nothing and enforce nothing,
      // which is the point. Said out loud, since it is the one path where
      // this plugin lets an operation through unchecked.
      this.logger.info(
        `authzDynamic: request allowed past the token ACLs (${bypass})`
      );
      this.passThrough(req, next);
      return;
    }
    void this.ensureFresh()
      .then(() => {
        const header = req.headers['authorization'];
        if (!header || !/^Bearer\s+/.test(header)) {
          this.refuseOrDefer(
            req,
            res,
            next,
            'authzDynamic: missing or invalid Authorization header',
            allowed
          );
          return;
        }
        const token = header.slice(header.indexOf(' ') + 1).trim();
        if (!token) {
          this.refuseOrDefer(
            req,
            res,
            next,
            'authzDynamic: empty bearer token',
            allowed
          );
          return;
        }

        // Linear scan — number of tokens is expected to be small (tens / low
        // hundreds). If scaling is ever needed, index by hash scheme buckets.
        let match: TokenEntry | undefined;
        for (const entry of this.tokens) {
          if (verifyLdapPassword(token, entry.hash)) {
            match = entry;
            break;
          }
        }

        if (!match) {
          const masked =
            token.length > 8 ? `${token.substring(0, 8)}...` : '***';
          // A bearer this plugin does not know may well be another
          // authenticator's credential — `core/auth/token`'s static token,
          // typically — so the bypass gets its say before the refusal.
          this.refuseOrDefer(
            req,
            res,
            next,
            `authzDynamic: unauthorized token ${masked}`,
            allowed
          );
          return;
        }

        // An identity another authenticator published is left in place:
        // the dispatcher ran it first, and the authorization plugins keyed
        // on `req.user` have already been configured for what it publishes.
        // What this plugin needs is its token on the request, so its own
        // ACLs are enforced — which is the whole point of not stepping
        // aside any more.
        if (!req.user) this.publishIdentity(req, match.tenant);
        // The hooks read it off the request, which the dispatcher keeps as
        // the one being served for the operations that are not handed it
        (req as AuthzDynamicRequest).authzToken = match;
        next();
      })
      .catch(err => {
        this.logger.error(`authzDynamic: authMethod error: ${String(err)}`);
        unauthorized(res);
      });
  }

  /**
   * Authorization hooks. These run after the auth middleware has populated
   * `req.authzToken`, so we can read the allowed bases directly from the
   * request.
   */
  hooks: Hooks = {
    ldapsearchrequest: ([base, opts, req]: [
      string,
      SearchOptions,
      DmRequest?,
    ]): [string, SearchOptions, DmRequest?] => {
      const token = this.activeToken(req);
      if (!token) return [base, opts, req];
      this.requireBranchPermission(token, base, 'read');
      return [base, opts, req];
    },

    ldapaddrequest: ([dn, entry, req]: [string, AttributesList, DmRequest?]): [
      string,
      AttributesList,
      DmRequest?,
    ] => {
      const token = this.activeToken(req);
      if (!token) return [dn, entry, req];
      this.requireBranchPermission(token, getParentDn(dn), 'write');
      return [dn, entry, req];
    },

    ldapmodifyrequest: ([dn, changes, opNumber, req]: [
      string,
      ModifyRequest,
      number,
      DmRequest?,
    ]): [string, ModifyRequest, number, DmRequest?] => {
      const token = this.activeToken(req);
      if (!token) return [dn, changes, opNumber, req];
      this.requireBranchPermission(token, getParentDn(dn), 'write');
      return [dn, changes, opNumber, req];
    },

    // Enforce delete permission on every target DN's parent branch.
    ldapdeleterequest: ([dn, req]: [string | string[], DmRequest?]): [
      string | string[],
      DmRequest?,
    ] => {
      const token = this.activeToken(req);
      if (!token) return [dn, req];
      const list = Array.isArray(dn) ? dn : [dn];
      for (const target of list) {
        this.requireBranchPermission(token, getParentDn(target), 'delete');
      }
      return [dn, req];
    },

    ldaprenamerequest: ([oldDn, newDn, req]: [string, string, DmRequest?]): [
      string,
      string,
      DmRequest?,
    ] => {
      const token = this.activeToken(req);
      if (!token) return [oldDn, newDn, req];
      // Taking an entry out of its branch removes it from there: ask for
      // delete, not the read a shared branch may grant, or read on a branch
      // would be enough to move its entries into one the caller writes and
      // take them over.
      this.requireBranchPermission(token, getParentDn(oldDn), 'delete');
      this.requireBranchPermission(token, getParentDn(newDn), 'write');
      return [oldDn, newDn, req];
    },

    // `organizations/top` is read as the server: what it answers is judged
    // here. A token that may not read it gets the first organization of the
    // tree it may read, and is refused when it has none.
    getOrganisationTop: async ([req, top]: [
      DmRequest | undefined,
      AttributesList,
    ]): Promise<[DmRequest | undefined, AttributesList]> => {
      const token = this.activeToken(req);
      if (!token) return [req, top];
      const topDn = asString(top.dn) ?? '';
      if (this.allows(token, topDn, 'read')) return [req, top];
      for (const acl of token.bases) {
        if (!acl.read) continue;
        const entry = await this.organizationAt(acl.dn, req);
        if (entry) return [req, entry];
      }
      throw this.refusal(token, topDn, 'read');
    },
  };

  /**
   * The organization a token's branch names, when it is one of the tree.
   *
   * @param dn the branch, as the token's configuration spells it
   * @param req the request, its token judging the read
   * @returns the entry, or `undefined` when the branch is no organization
   */
  private async organizationAt(
    dn: string,
    req?: DmRequest
  ): Promise<AttributesList | undefined> {
    try {
      const tree = this.config.ldap_top_organization;
      if (!tree || !isDnInBranch(dn, tree)) return undefined;
    } catch {
      return undefined; // a DN the parser refuses names no branch
    }
    try {
      const { searchEntries } = (await this.server.ldap.search(
        { paged: false, scope: 'base' },
        dn,
        req
      )) as SearchResult;
      const entry = searchEntries[0];
      return hasOrganizationClass(entry?.objectClass, {
        ldap_organization_class: this.config.ldap_organization_class ?? [],
      })
        ? entry
        : undefined;
    } catch (err) {
      // Nothing there, no DN for the directory, or refused by another
      // authorization plugin: the next branch may do
      if (isAuthzRefusal(err)) return undefined;
      const code = extractLdapCode(err);
      if (code === 32 || code === 34) return undefined;
      throw err;
    }
  }

  /**
   * The token of the request an operation is made for: the one it names,
   * or the one being served (`ldapActions` fills it in). An operation the
   * server makes as itself (`ldap.system`) has none, and is not judged.
   */
  private activeToken(req?: DmRequest): TokenEntry | undefined {
    return (req as AuthzDynamicRequest | undefined)?.authzToken;
  }

  /**
   * Throw an AuthzRefusedError (403) if the token cannot perform `permission` on
   * the branch containing `branchOrDn`. Any ACL entry that is `branchOrDn`
   * itself or a parent of it (sub-branch match) qualifies.
   *
   * The client-facing message omits the target DN to avoid leaking tenant
   * topology through authorization failures; the full context is still
   * logged server-side at debug level for operators.
   */
  private requireBranchPermission(
    token: TokenEntry,
    branchOrDn: string,
    permission: 'read' | 'write' | 'delete'
  ): void {
    if (!this.allows(token, branchOrDn, permission))
      throw this.refusal(token, branchOrDn, permission);
  }

  /** Log a refusal, and the error that answers it. */
  private refusal(
    token: TokenEntry,
    branchOrDn: string,
    permission: 'read' | 'write' | 'delete'
  ): AuthzRefusedError {
    this.logger.debug(
      `authzDynamic: token "${token.tenant}" denied ${permission} on ${branchOrDn}`
    );
    // Its class lets the error serializer recognise the refusal even after
    // intermediate plugins (e.g. ldapGroups) wrap the error, which would
    // otherwise drop `statusCode` and surface as a 500.
    return new AuthzRefusedError(
      `Token does not have ${permission} permission on this branch`
    );
  }

  /** Whether an ACL entry of the token grants `permission` on `branchOrDn`. */
  private allows(
    token: TokenEntry,
    branchOrDn: string,
    permission: 'read' | 'write' | 'delete'
  ): boolean {
    for (const acl of token.bases) {
      let inside: boolean;
      try {
        inside = isDnInBranch(branchOrDn, acl.dn);
      } catch {
        // A DN the parser refuses names no branch: it grants nothing, and it
        // must not hide the branches that follow it.
        continue;
      }
      if (!inside) continue;
      if (acl[permission]) return true;
    }
    return false;
  }

  /** Expose current cache (primarily for the configApi auto-discovery). */
  getConfigApiData(): Record<string, unknown> {
    return {
      enabled: true,
      base: this.base,
      cacheTtlSeconds: this.cacheTtlMs / 1000,
      tokenCount: this.tokens.length,
      reloadEndpoint: this.reloadEndpoint
        ? `${this.config.api_prefix || '/api'}/v1/authz-dynamic/reload`
        : undefined,
      tokenAttribute: this.tokenAttr,
      configAttribute: this.configAttr,
      tenantAttribute: this.tenantAttr,
      // Intentionally NOT exposing hashes or actual DNs of tokens
      // to avoid leaking tenant topology via the config endpoint.
    };
  }

  // Used internally by tests / eager refresh
  _tokens(): TokenEntry[] {
    return this.tokens;
  }
}
