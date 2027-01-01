/**
 * @module plugins/auth/authzScope
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * Tells a client what the signed-in administrator may actually do, before it
 * offers them a button that will fail.
 *
 * In a local-administration model the scope *is* the interface: a manager
 * administers a few branches of the tree and nothing else, and an application
 * that cannot name those branches leaves them guessing. This endpoint answers
 * both halves — which branches, and which entities can be created in them —
 * by asking the authorization plugin in force, whichever one that is.
 * @group Plugins
 */
import { Type } from '@sinclair/typebox';
import type { Express, Response } from 'express';

import DmPlugin, { defineRoute, type Role } from '../../abstract/plugin.js';
import { identityFor, type DmRequest } from '../../lib/auth/base.js';
import {
  authzFor,
  EVERYONE,
  overlap,
  servesRequest,
} from '../../lib/authz/composition.js';
import type { BranchPermissions } from '../../config/args.js';
import type { AttributesList, SearchResult } from '../../lib/ldapActions.js';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  isAuthzRefusal,
} from '../../lib/errors.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import {
  escapeLdapFilter,
  getParentDn,
  isDnInBranch,
  normalizeDn,
  organizationLink,
  substringSearchFilter,
} from '../../lib/utils.js';
import {
  TRANSIT_NOTE_MAX_LENGTH,
  keptTransitAddress,
} from '../../lib/authz/transit.js';
import { roleAttribute, type Schema } from '../../config/schema.js';
import { hasOrganizationClass } from '../ldap/ldap.options.js';

/** A group whose members the caller may manage through a delegation. */
interface DelegatedGroup {
  dn: string;
  manageMembers: boolean;
}

/** The part of an authorization plugin this endpoint needs. */
interface AuthzLike extends DmPlugin {
  resolveUser(uid: string): Promise<string | null>;
  getAuthorizedBranches(user: string): Promise<string[]>;
  getUserPermissions(user: string, branch: string): Promise<BranchPermissions>;
  /** `--authz-transit-branch`, where the plugin honours it. */
  transitBranch?(): string | undefined;
  /** The groups the caller manages through a delegation. */
  delegatedGroups?(user: string): Promise<DelegatedGroup[]>;
  /** Whether the caller links an organization to any mail domain. */
  mayLinkAnyDomain?(user: string): Promise<boolean>;
  /** Why the caller may not search under a base, if they may not. */
  searchRefusal?(user: string, base: string): Promise<string | undefined>;
  /** The role a branch grants the caller (admin, helpdesk, reader). */
  branchRole?(user: string, branch: string): Promise<string | undefined>;
  /** `--authz-transit-target-base`, where the plugin keeps the addressee. */
  transitTargetBases?(): string[];
  /** The attributes naming the holders of each role, where roles are named. */
  delegationAttributes?(): DelegationAttributes;
}

/** The attributes naming role holders; an empty one is a role not granted. */
interface DelegationAttributes {
  admin: string;
  helpdesk: string;
  reader: string;
  groupAdmin: string;
}

/** Organizations `GET /authz/delegations` answers when no limit is named. */
const DELEGATIONS_DEFAULT_LIMIT = 100;
/** The most organizations, and groups, `GET /authz/delegations` answers. */
const DELEGATIONS_MAX_LIMIT = 1000;
/** Entries `GET /authz/delegations` reads from the directory at a time. */
const DELEGATIONS_PAGE_SIZE = 100;

export const DelegationsQuery = Type.Object({
  base: Type.Optional(Type.String({ minLength: 1 })),
  entry: Type.Optional(Type.String({ minLength: 1 })),
  account: Type.Optional(Type.String({ minLength: 1 })),
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: DELEGATIONS_MAX_LIMIT })
  ),
});

const RoleHolders = {
  admins: Type.Array(Type.String()),
  helpdesk: Type.Array(Type.String()),
  readers: Type.Array(Type.String()),
};

export const DelegationsResponse = Type.Object({
  organizations: Type.Array(
    Type.Object({
      dn: Type.String(),
      name: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
      ...RoleHolders,
    })
  ),
  groups: Type.Array(
    Type.Object({
      dn: Type.String(),
      organizations: Type.Array(Type.String()),
    })
  ),
  effective: Type.Optional(Type.Object(RoleHolders)),
  enclosing: Type.Optional(Type.Boolean()),
  truncated: Type.Boolean(),
});

/** Who holds which role on one organization. */
interface Holders {
  admins: string[];
  helpdesk: string[];
  readers: string[];
}

/** An organization naming role holders, as `GET /authz/delegations` answers it. */
interface DelegatedOrganization extends Holders {
  dn: string;
  name?: string;
  path?: string;
}

/** The answer of `GET /authz/delegations`. */
interface Delegations {
  organizations: DelegatedOrganization[];
  groups: { dn: string; organizations: string[] }[];
  effective?: Holders;
  enclosing?: boolean;
  truncated: boolean;
}

/** The most organizations `GET /authz/transit-targets` answers. */
const TRANSIT_TARGETS_DEFAULT_CAP = 50;

export const TransitTargetsQuery = Type.Object({
  q: Type.String({ minLength: 1 }),
});

export const TransitTargetsResponse = Type.Object({
  organizations: Type.Array(
    Type.Object({
      dn: Type.String(),
      name: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
    })
  ),
  truncated: Type.Boolean(),
});

/** One entity, and whether the caller may create one. */
interface CreatableEntity {
  name: string;
  base: string;
  create: boolean;
}

/** An entity a client can create into, as the plugins declare it. */
interface EntityInfo {
  name: string;
  base: string;
  /**
   * Whether its entries may carry the organization link. The add hook checks
   * write on the linked organization for those, and on the branch the entry
   * lands in for the others.
   */
  linkable: boolean;
}

export const ScopeResponse = Type.Object({
  user: Type.Union([Type.String(), Type.Null()]),
  unrestricted: Type.Boolean(),
  described: Type.Boolean(),
  source: Type.Union([Type.String(), Type.Null()]),
  sources: Type.Array(Type.String()),
  branches: Type.Array(
    Type.Object({
      dn: Type.String(),
      read: Type.Optional(Type.Boolean()),
      write: Type.Optional(Type.Boolean()),
      delete: Type.Optional(Type.Boolean()),
      role: Type.Optional(Type.String()),
      name: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
    })
  ),
  transit: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  transitAddress: Type.Optional(
    Type.Union([
      Type.Object({
        targetAttribute: Type.String(),
        noteAttribute: Type.String(),
        noteMaxLength: Type.Number(),
        targetBases: Type.Array(Type.String()),
      }),
      Type.Null(),
    ])
  ),
  delegatedGroups: Type.Optional(
    Type.Array(
      Type.Object({
        dn: Type.String(),
        manageMembers: Type.Boolean(),
      })
    )
  ),
  linksAnyDomain: Type.Boolean(),
  passwordPolicies: Type.Optional(Type.Boolean()),
  entities: Type.Array(
    Type.Object({
      name: Type.String(),
      base: Type.String(),
      create: Type.Boolean(),
    })
  ),
});

export default class AuthzScope extends DmPlugin {
  name = 'authzScope';
  roles: Role[] = ['api'] as const;

  /** The target bases a partial addressee search was already logged for. */
  private sizeLimitWarned = new Set<string>();
  /** How many of them to remember: some keys come from the request */
  private static readonly SIZE_LIMIT_WARNED_MAX = 500;

  /**
   * Register `GET {api_prefix}/v1/authz/scope`.
   *
   * @param app Express application
   */
  api(app: Express): void {
    /**
     * @openapi
     * summary: Administration scope of the current user
     * description: |
     *   Returns the branches the signed-in user administers, the permissions
     *   held on each, and — per entity — whether they may create a new entry.
     *   A client uses it to show the scope explicitly and to hide actions that
     *   would be refused.
     *
     *   With no authorization plugin judging the caller the server grants
     *   everything, and the answer says so through `unrestricted: true`.
     *   When plugins judge the caller and none of them can describe a scope
     *   (`authzPerRoute`, `authzDynamic`), the answer is `described: false`
     *   with nothing in it: no model can say what will be granted, and a
     *   client should not offer what it cannot know.
     *
     *   `sources` names the authorization plugins judging the caller, and
     *   `source` the one this scope comes from — the first loaded, or the one
     *   `--authz-scope-source` names — so a client can tell a scope from one
     *   model among several from the server's whole answer.
     *
     *   Each branch carries its `read`, `write` and `delete` permissions and,
     *   with `authzLinid1`, a `role`: `admin` (full), `helpdesk`, or `reader`.
     *   A `helpdesk` branch has `write: false` but still lets the caller reset
     *   a password, lock or unlock, and set the lifecycle state to the enabled
     *   or disabled value; a client uses the role to offer those and hide the
     *   rest. It is absent when the describing plugin cannot name one.
     *
     *   `transit` is the transit branch (`--authz-transit-branch`) when the
     *   describing plugin judges entries by their attachment, `null`
     *   otherwise. Every administrator may put an entry they manage there,
     *   and claim one from it into a branch they write.
     *
     *   `transitAddress` names the attributes an entry in transit carries its
     *   addressee and its note in, when a loaded authorization plugin keeps
     *   them (`--authz-transit-target-attribute`), `null` otherwise. A hand-over
     *   (`POST …/move` to `transit`) may then give `transitTarget`, any
     *   organization, and `transitNote`, at most `noteMaxLength` characters.
     *   An entry with an addressee is claimed only by a caller writing that
     *   organization or a branch above it. `targetBases` lists
     *   `--authz-transit-target-base`: where `GET /authz/transit-targets`
     *   finds an addressee the caller does not read (empty when off).
     *
     *   `delegatedGroups` lists the groups the caller reads, and whose
     *   members of their own organizations they may add or remove, through
     *   `--authz-group-admin-attribute`. It is absent when that option is off
     *   or the caller has none.
     *
     *   `linksAnyDomain` says whether the caller may link an organization to
     *   any mail domain, rather than only to those an organization above it
     *   links: with `authzLinid1`, an administrator holding write on the top
     *   organization or on `--authz-global-organization`. `true` when
     *   unrestricted, `false` when the describing plugin cannot tell, and
     *   when the scope is not described. Like the rest of the scope, it is
     *   the answer of `source` alone: another authorization plugin judging
     *   the same caller may still refuse the link — `authzPerBranch`
     *   grants it on the top organization only.
     *
     *   `passwordPolicies` says whether the caller may list the password
     *   policies (`GET /password-policies`), so a client offers them without
     *   asking for them and being refused: the judgement the describing
     *   plugin makes of a search of `--ppolicy-base` — with `authzLinid1`
     *   and `--authz-global-branches` holding it, only those who read that
     *   branch. `true` when unrestricted, `false` when the scope is not
     *   described, and absent when `core/ldap/passwordPolicy` is not loaded.
     *   It is the answer of `source` too: another authorization plugin
     *   judging the same caller (`--authz-combine`) may still refuse the
     *   listing, and so may a route-level gate (`authzPerRoute`).
     * tags:
     *   - Authorization
     * responses:
     *   '200':
     *     description: Scope of the current user.
     *     content:
     *       application/json:
     *         example:
     *           user: uid=alice,ou=users,dc=example,dc=com
     *           unrestricted: false
     *           described: true
     *           source: authzLinid1
     *           sources: [authzLinid1]
     *           branches:
     *             - dn: ou=Sales,ou=organization,dc=example,dc=com
     *               read: true
     *               write: true
     *               delete: true
     *               role: admin
     *           transit: ou=Transit,ou=organization,dc=example,dc=com
     *           transitAddress:
     *             targetAttribute: twakeTransitTarget
     *             noteAttribute: twakeTransitNote
     *             noteMaxLength: 500
     *             targetBases: ['ou=organization,dc=example,dc=com']
     *           delegatedGroups:
     *             - dn: cn=all-staff,ou=groups,dc=example,dc=com
     *               manageMembers: true
     *           linksAnyDomain: false
     *           passwordPolicies: false
     *           entities:
     *             - name: users
     *               base: ou=users,dc=example,dc=com
     *               create: true
     *   '401':
     *     description: No authenticated user.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/authz/scope`,
      responses: { 200: ScopeResponse },
      handler: async ({ req, res }) => this.scope(req as DmRequest, res),
    });

    /**
     * @openapi
     * summary: Organizations a hand-over may be addressed to
     * description: |
     *   Searches the organizations under `--authz-transit-target-base` whose
     *   name or path contains `q`, for a sender to pick the addressee of a
     *   hand-over to transit (`transitTarget`) among organizations they may
     *   not read. Only the DN, the name and the path of each are answered:
     *   no other attribute, no attached entry, no listing. The transit
     *   branch, which is no addressee, is left out.
     *
     *   Any caller who may put an entry in transit may search — one holding
     *   write on at least one branch, as the describing plugin judges them;
     *   others are refused with 403. The route answers 404 when no base is
     *   configured: a sender then finds only the organizations they read,
     *   through `/ldap/organizations/:dn/search`.
     *
     *   At most `ldap_organization_max_subnodes` (default 50) organizations
     *   are returned, sorted by path; `truncated` says more matched, and a
     *   narrower query helps.
     * parameters:
     *   - in: query
     *     name: q
     *     required: true
     *     schema: { type: string }
     *     description: Substring of the name or the path of the organization.
     *     example: eng
     * tags:
     *   - Authorization
     * responses:
     *   '200':
     *     description: Matching organizations.
     *     content:
     *       application/json:
     *         example:
     *           organizations:
     *             - dn: ou=Engineering,ou=organization,dc=example,dc=com
     *               name: Engineering
     *               path: Engineering
     *           truncated: false
     *   '401':
     *     description: No authenticated user.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '403':
     *     description: The caller may not put an entry in transit.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '404':
     *     description: No `--authz-transit-target-base` is configured.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/authz/transit-targets`,
      query: TransitTargetsQuery,
      responses: { 200: TransitTargetsResponse },
      handler: async ({ req, query, res }) => {
        res.json(await this.transitTargets(req as DmRequest, query.q));
      },
    });

    /**
     * @openapi
     * summary: Who holds a role on the organizations
     * description: |
     *   Lists, in one request, the organizations naming an administrator, a
     *   helpdesk or a reader (`--authz-local-admin-attribute`,
     *   `--authz-helpdesk-attribute`, `--authz-reader-attribute`), and the
     *   groups delegating the management of their members
     *   (`--authz-group-admin-attribute`). Everything is read as the
     *   caller, through their own read filter: nothing is answered that the
     *   caller could not read one organization or group at a time.
     *
     *   Give at most one of:
     *
     *   - `base`: every organization of that subtree naming a role holder
     *     (the top organization when nothing is given), and the groups
     *     delegating to one of its organizations or to one above it. A
     *     subtree the caller does not read, or that does not exist, answers
     *     nothing: `base` filters, it does not tell which DNs exist;
     *   - `entry`: the organizations from the one an entry belongs to (the
     *     entry itself for an organization, the one its organization link
     *     names otherwise) up to the top, as far as the caller reads them.
     *     `effective` gives each holder once, in the strongest role held
     *     along that chain, as the scope rules it; `enclosing: true` says
     *     the chain goes on above what the caller reads, without naming
     *     those organizations. The groups are those delegating to one of
     *     the organizations of the chain;
     *   - `account`: only the organizations naming that account, and the
     *     groups delegating to one of them or to an organization above.
     *
     *   The role lists give the attribute values as stored (DNs): a client
     *   reads the accounts' names itself (`ids=` on the flat lists). An
     *   organization lists every holder of each of its roles, whatever the
     *   mode. Organizations come sorted by path (by chain for `entry`),
     *   groups by DN; at most `limit` (default 100, at most 1000) of each
     *   are answered, and `truncated` says more matched, or that the
     *   directory's size limit ended the read.
     *
     *   Anyone holding a branch may call it (administrators, helpdesk,
     *   readers), each seeing what they read; a caller holding none is
     *   refused with 403. The route answers 404 when no authorization plugin
     *   names role holders (only `authzLinid1` does).
     * parameters:
     *   - in: query
     *     name: base
     *     schema: { type: string }
     *     description: The subtree whose organizations are listed.
     *     example: ou=Sales,ou=organization,dc=example,dc=com
     *   - in: query
     *     name: entry
     *     schema: { type: string }
     *     description: An entry whose chain of organizations is listed.
     *     example: uid=bob,ou=users,dc=example,dc=com
     *   - in: query
     *     name: account
     *     schema: { type: string }
     *     description: An account whose roles are listed.
     *     example: uid=alice,ou=users,dc=example,dc=com
     *   - in: query
     *     name: limit
     *     schema: { type: integer, minimum: 1, maximum: 1000 }
     *     description: The most organizations, and groups, answered.
     * tags:
     *   - Authorization
     * responses:
     *   '200':
     *     description: The role holders the caller reads.
     *     content:
     *       application/json:
     *         example:
     *           organizations:
     *             - dn: ou=France,ou=Sales,ou=organization,dc=example,dc=com
     *               name: France
     *               path: Sales / France
     *               admins: ['uid=alice,ou=users,dc=example,dc=com']
     *               helpdesk: []
     *               readers: ['uid=carol,ou=users,dc=example,dc=com']
     *           groups:
     *             - dn: cn=all-staff,ou=groups,dc=example,dc=com
     *               organizations: ['ou=Sales,ou=organization,dc=example,dc=com']
     *           truncated: false
     *   '400':
     *     description: More than one of `base`, `entry` and `account`, or a malformed DN.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '401':
     *     description: No authenticated user.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '403':
     *     description: The caller holds no branch.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '404':
     *     description: |
     *       No authorization plugin names role holders, or the entry is not
     *       found or not read by the caller.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/authz/delegations`,
      query: DelegationsQuery,
      responses: { 200: DelegationsResponse },
      handler: async ({ req, query, res }) => {
        res.json(await this.delegations(req as DmRequest, query));
      },
    });
  }

  /**
   * Whether a plugin can say who may do what where.
   *
   * The `authz` role says a plugin restricts something, not that it can
   * answer that: `authzPerRoute` gates URLs and `authzDynamic` reads a token,
   * and neither resolves a user or a branch. Both carry the role, and
   * `authzPerRoute` sits in priority.json, so it is registered before any
   * branch-level plugin — picking by role alone made this endpoint answer 500
   * to every caller on any server combining the two. The capability is what
   * is asked for.
   *
   * @param plugin a loaded plugin
   * @returns true when it resolves users and reads branch permissions
   */
  private static canDescribe(plugin: DmPlugin): plugin is AuthzLike {
    if (!plugin.roles?.includes('authz')) return false;
    const candidate = plugin as unknown as Partial<AuthzLike>;
    return (
      typeof candidate.resolveUser === 'function' &&
      typeof candidate.getAuthorizedBranches === 'function' &&
      typeof candidate.getUserPermissions === 'function'
    );
  }

  /** @returns the loaded plugins able to describe a scope, in load order */
  private describers(): AuthzLike[] {
    return Object.values(this.server.loadedPlugins).filter(plugin =>
      AuthzScope.canDescribe(plugin)
    );
  }

  /**
   * Whether a plugin judges this request.
   *
   * One that authenticates too — `authzDynamic` — judges the requests it
   * vouched for, which carry its token; the others, the requests of the
   * authenticators `--authz-for` gives them, and only when they carry an
   * identity: an anonymous request passes every one of them.
   *
   * @param plugin an authorization plugin
   * @param req the request
   * @returns true when the plugin's verdict applies to it
   */
  private static judges(plugin: DmPlugin, req: DmRequest): boolean {
    if (plugin.roles?.includes('auth'))
      return Boolean(req.authenticators?.includes(plugin.name));
    return Boolean(req.user) && servesRequest(req, plugin.config);
  }

  /**
   * Refuse a `--authz-scope-source` naming nothing that can describe a scope.
   *
   * Read leniently, a typo would fall back to the first plugin loaded, which
   * is the choice the option exists to take away from load order.
   */
  assertComposition(): void {
    const named = this.config.authz_scope_source;
    if (!named) return;
    const describers = this.describers().map(plugin => plugin.name);
    if (!describers.includes(named))
      throw new Error(
        `${this.name}: --authz-scope-source names ${named}, which is not a ` +
          'loaded plugin able to describe a scope' +
          (describers.length > 0 ? ` (loaded: ${describers.join(', ')})` : '')
      );
  }

  /**
   * Say, at startup, when the scope depends on which plugin loaded first.
   *
   * Two plugins able to describe a scope, both judging one caller, is two
   * models of what that caller may do; the hooks apply both, and this
   * endpoint can only describe one. Without `--authz-scope-source` it is
   * the first loaded — import-completion order for plugins outside
   * priority.json, which is not a decision anyone took.
   */
  afterLoad(): void {
    if (this.config.authz_scope_source) return;
    const describers = this.describers();
    const authenticators = this.server.authenticators;
    const population = (plugin: AuthzLike): string[] | typeof EVERYONE =>
      authzFor(plugin.config, plugin.name) ?? EVERYONE;
    for (let i = 0; i < describers.length; i++)
      for (let j = i + 1; j < describers.length; j++) {
        const a = describers[i];
        const b = describers[j];
        if (!overlap(population(a), population(b), authenticators)) continue;
        this.logger.warn(
          `${this.name}: ${a.name} and ${b.name} can both describe the scope ` +
            `of one caller, and ${a.name} answers because it loaded first. ` +
            'Set --authz-scope-source to choose; the answer lists both under ' +
            '`sources`'
        );
        return;
      }
  }

  /**
   * Entities a client can create, as declared by the loaded plugins.
   *
   * @returns entity name and branch, one per creatable entity
   */
  private entities(): EntityInfo[] {
    const linkAttr = (
      this.config.ldap_organization_link_attribute || ''
    ).toLowerCase();
    // The add hook reads the configured link attribute, so the question is
    // whether the schema lets an entry carry it. With no schema, nothing stops
    // a client sending it.
    const linkable = (schema?: { attributes?: object }): boolean =>
      Boolean(linkAttr) &&
      (!schema?.attributes ||
        Object.keys(schema.attributes).some(
          name => name.toLowerCase() === linkAttr
        ));

    const out: EntityInfo[] = [];
    const flat = this.server.loadedPlugins['ldapFlatGeneric'] as
      | {
          instances?: {
            base: string;
            pluralName: string;
            schema?: { attributes?: object };
          }[];
        }
      | undefined;
    for (const instance of flat?.instances || [])
      out.push({
        name: instance.pluralName,
        base: instance.base,
        linkable: linkable(instance.schema),
      });

    const groups = this.server.loadedPlugins['ldapGroups'] as
      { base?: string; schema?: { attributes?: object } } | undefined;
    if (groups?.base)
      out.push({
        name: 'groups',
        base: groups.base,
        linkable: linkable(groups.schema),
      });

    if (
      this.server.loadedPlugins['ldapOrganizations'] &&
      this.config.ldap_top_organization
    )
      out.push({
        name: 'organizations',
        base: this.config.ldap_top_organization,
        linkable: false,
      });
    return out;
  }

  /**
   * The authorization plugins judging a caller, and the one describing them.
   *
   * An anonymous caller is refused as soon as anything authorizes: every
   * plugin skips a request without an identity, so nothing would judge
   * them here and the answer would be `unrestricted` — the one an
   * identified caller of the same server does not get. Only a server with
   * no authorization at all is unrestricted, and it is for anyone.
   *
   * The describing plugin is the named source when it judges the caller,
   * the first loaded otherwise. A describer that does not judge this caller
   * (`--authz-for`) is not their model, whatever it would answer.
   *
   * @param req the request
   * @throws UnauthorizedError for an anonymous caller where anything
   *   authorizes
   */
  private describing(req: DmRequest): {
    authz: AuthzLike | undefined;
    sources: DmPlugin[];
  } {
    const describers = this.describers();
    const authorizes = Object.values(this.server.loadedPlugins).some(plugin =>
      plugin.roles?.includes('authz')
    );
    if (authorizes && !req.user)
      throw new UnauthorizedError('No authenticated user');
    const sources = Object.values(this.server.loadedPlugins).filter(
      plugin =>
        plugin.roles?.includes('authz') && AuthzScope.judges(plugin, req)
    );
    const judging = describers.filter(plugin => sources.includes(plugin));
    const named = this.config.authz_scope_source;
    const authz = judging.find(plugin => plugin.name === named) ?? judging[0];
    return { authz, sources };
  }

  /**
   * The organizations a hand-over may be addressed to, by name and path:
   * `GET /authz/transit-targets`.
   *
   * Read as the server under `--authz-transit-target-base`, which the
   * deployment chose to show every sender; nothing else of them is read.
   *
   * @param req the request
   * @param q what the name or the path contains
   * @throws NotFoundError when the describing plugin names no base
   * @throws ForbiddenError when the caller may put no entry in transit
   */
  private async transitTargets(
    req: DmRequest,
    q: string
  ): Promise<{
    organizations: { dn: string; name?: string; path?: string }[];
    truncated: boolean;
  }> {
    const { authz, sources } = this.describing(req);
    const unconfigured = new NotFoundError(
      'No --authz-transit-target-base configured'
    );
    if (!authz) {
      // Something judges this caller and cannot say whether they hand over
      if (sources.length > 0)
        throw new ForbiddenError('No authorization model describes you');
      throw unconfigured;
    }
    const bases = authz.transitTargetBases?.() ?? [];
    if (bases.length === 0) throw unconfigured;

    // Whoever may put an entry in transit: putting one there asks for write
    // on the organization it leaves, so a caller writing no branch hands
    // nothing over, even one holding read or delete there
    const identity = identityFor(req, authz.config).value as string;
    const user = await authz.resolveUser(identity);
    if (!user) throw new UnauthorizedError(`Unknown user ${identity}`);
    let sends = false;
    for (const dn of await authz.getAuthorizedBranches(user))
      if ((await authz.getUserPermissions(user, dn)).write === true) {
        sends = true;
        break;
      }
    if (!sends)
      throw new ForbiddenError('You may not hand an entry over to transit');

    const cap =
      Number(this.config.ldap_organization_max_subnodes) ||
      TRANSIT_TARGETS_DEFAULT_CAP;
    const pathAttr = this.pathAttribute();
    const filter = `(&${AuthzScope.anyOf(
      AuthzScope.organizationClasses(authz).map(name => `(objectClass=${name})`)
    )}${substringSearchFilter(q, pathAttr ? `ou,${pathAttr}` : 'ou')})`;
    // Not addressees: the transit branch (the search leaves the trash out)
    const excluded = [authz.transitBranch?.()]
      .map(dn => String(dn ?? '').trim())
      .filter(Boolean);

    const found = new Map<
      string,
      { dn: string; name?: string; path?: string }
    >();
    let truncated = false;
    const attributes = ['ou', ...(pathAttr ? [pathAttr] : [])];
    for (const base of bases) {
      const under = await this.transitTargetsUnder(
        base,
        filter,
        attributes,
        excluded,
        cap
      );
      if (under.partial) truncated = true;
      for (const entry of under.entries) {
        const dn = String(entry.dn);
        const key = normalizeDn(dn);
        if (found.has(key)) continue;
        found.set(key, { dn, ...AuthzScope.label(entry, pathAttr) });
      }
    }
    const organizations = [...found.values()].sort((a, b) =>
      (a.path ?? a.name ?? a.dn).localeCompare(b.path ?? b.name ?? b.dn)
    );
    if (organizations.length > cap) {
      truncated = true;
      organizations.length = cap;
    }
    return { organizations, truncated };
  }

  /**
   * The organizations under one `--authz-transit-target-base` matching a
   * filter, the excluded branches left out, at most `cap` of them.
   *
   * As `LdapOrganizations.searchOrganisationTree` does, and for the same
   * reason, the search first goes out without a `sizeLimit`: ldapts
   * swallows a `sizeLimitExceeded` from a request that carried one, so a
   * bounded first attempt would let a directory whose own limit sits below
   * the cap answer a partial list that passes for whole. Unbounded, the
   * refusal raises (code 4), and only then is a bounded search sent, whose
   * answer is partial by construction.
   *
   * @param base where to search, as the server
   * @param filter which organizations
   * @param attributes what to read of each
   * @param excluded branches whose organizations are no addressees
   * @param cap how many to keep
   * @returns the entries kept, and whether others matched
   */
  private async transitTargetsUnder(
    base: string,
    filter: string,
    attributes: string[],
    excluded: string[],
    cap: number
  ): Promise<{ entries: AttributesList[]; partial: boolean }> {
    const eligible = (entry: AttributesList): boolean =>
      !excluded.some(branch => isDnInBranch(String(entry.dn), branch));
    const kept: AttributesList[] = [];
    let total = 0;
    try {
      // As the server: the deployment shows these names to every sender
      const pages = (await this.server.ldap.system.search(
        { paged: true, scope: 'sub', filter, attributes },
        base
      )) as AsyncGenerator<SearchResult>;
      // A refusal comes from the walk, not from the call above
      for await (const page of pages)
        for (const entry of page.searchEntries ?? []) {
          if (!eligible(entry)) continue;
          total++;
          if (kept.length < cap) kept.push(entry);
        }
      return { entries: kept, partial: total > cap };
    } catch (err) {
      const code = extractLdapCode(err);
      if (code === 32) {
        this.logger.warn(
          `${this.name}: --authz-transit-target-base ${base} does not exist`
        );
        return { entries: [], partial: false };
      }
      if (code !== 4) throw err;
    }
    // As the server, bounded: the directory refused to list them all
    const bounded = (await this.server.ldap.system.search(
      { paged: false, scope: 'sub', filter, attributes, sizeLimit: cap + 1 },
      base
    )) as SearchResult;
    // Once per base: a picker searches at every keystroke
    const message =
      `${this.name}: a search under ${base} matched more organizations than ` +
      'the directory will list in one answer, so the addressees answered ' +
      'are partial. Raise the size limit for the account ldap-rest binds ' +
      'as (olcLimits, or olcSizeLimit) to search them all.';
    this.warnSizeLimit('transit', base, message);
    return {
      entries: (bounded.searchEntries ?? []).filter(eligible).slice(0, cap),
      partial: true,
    };
  }

  /**
   * The classes an organization carries, `top` aside: the plugin's
   * `--ldap-organization-class`, as `hasOrganizationClass` reads it, and
   * `organizationalUnit` when none is configured.
   */
  private static organizationClasses(authz: AuthzLike): string[] {
    const classes = (authz.config.ldap_organization_class ?? [])
      .map(name => String(name))
      .filter(name => name.toLowerCase() !== 'top');
    return classes.length === 0 ? ['organizationalUnit'] : classes;
  }

  /** An LDAP OR of filter terms, the term itself when there is one. */
  private static anyOf(terms: string[]): string {
    return terms.length === 1 ? terms[0] : `(|${terms.join('')})`;
  }

  /** The values of an attribute as strings, empty ones left out. */
  private static values(value: unknown): string[] {
    if (value === undefined || value === null) return [];
    return (Array.isArray(value) ? (value as unknown[]) : [value])
      .map(one =>
        Buffer.isBuffer(one) ? one.toString('utf8') : String(one as string)
      )
      .map(one => one.trim())
      .filter(Boolean);
  }

  /** `isDnInBranch`, with a malformed DN judged as outside. */
  private static within(dn: string, branch: string): boolean {
    try {
      return isDnInBranch(dn, branch);
    } catch {
      return false;
    }
  }

  /**
   * Who holds a role on the organizations: `GET /authz/delegations`.
   *
   * Read as the caller, so the hooks keep out what they may not read: the
   * answer is what the caller would gather reading the organizations and the
   * groups one at a time, in one request.
   *
   * @param req the request
   * @param query `base`, `entry` or `account`, and `limit`
   * @throws BadRequestError when more than one mode is given, or for a
   *   malformed `base` or `entry`
   * @throws NotFoundError when no authorization plugin names role holders
   * @throws ForbiddenError when the caller holds no branch
   */
  private async delegations(
    req: DmRequest,
    query: { base?: string; entry?: string; account?: string; limit?: number }
  ): Promise<Delegations> {
    const modes = [query.base, query.entry, query.account].filter(
      value => value !== undefined
    );
    if (modes.length > 1)
      throw new BadRequestError('Give one of base, entry or account');

    const { authz, sources } = this.describing(req);
    const unserved = new NotFoundError(
      'No authorization plugin names role holders'
    );
    if (!authz) {
      if (sources.length > 0)
        throw new ForbiddenError('No authorization model describes you');
      throw unserved;
    }
    const attributes = authz.delegationAttributes?.();
    if (!attributes?.admin) throw unserved;

    const identity = identityFor(req, authz.config).value as string;
    const user = await authz.resolveUser(identity);
    if (!user) throw new UnauthorizedError(`Unknown user ${identity}`);
    // Administrators, helpdesk and readers: whoever holds a branch
    if ((await authz.getAuthorizedBranches(user)).length === 0)
      throw new ForbiddenError('You hold no branch');

    const limit = query.limit ?? DELEGATIONS_DEFAULT_LIMIT;
    const tree = this.config.ldap_top_organization || this.server.ldap.base;
    const roles = [
      attributes.admin,
      attributes.helpdesk,
      attributes.reader,
    ].filter(Boolean);
    const classes = AuthzScope.organizationClasses(authz);
    const classFilter = AuthzScope.anyOf(
      classes.map(name => `(objectClass=${name})`)
    );
    const pathAttr = this.pathAttribute();
    const read = ['ou', 'o', 'cn', ...(pathAttr ? [pathAttr] : []), ...roles];
    const describe = (entry: AttributesList): DelegatedOrganization => ({
      dn: String(entry.dn),
      ...AuthzScope.label(entry, pathAttr),
      ...this.holders(entry, attributes),
    });
    const holdsRole = (organization: Holders): boolean =>
      organization.admins.length > 0 ||
      organization.helpdesk.length > 0 ||
      organization.readers.length > 0;

    if (query.entry !== undefined) {
      const chain = await this.chainOf(
        query.entry,
        req,
        tree,
        classes,
        classFilter,
        read
      );
      const visible = chain.organizations.map(describe);
      const effective = AuthzScope.effective(visible);
      const organizations = visible.filter(holdsRole);
      const groups = await this.delegatingGroups(
        attributes.groupAdmin,
        req,
        delegations =>
          chain.dns.some(dn =>
            delegations.some(delegation => AuthzScope.within(dn, delegation))
          ),
        limit
      );
      return {
        organizations: organizations.slice(0, limit),
        groups: groups.groups,
        effective,
        enclosing: chain.enclosing,
        truncated: organizations.length > limit || groups.truncated,
      };
    }

    const base = query.base ?? tree;
    const account = query.account;
    const holding =
      account === undefined
        ? roles.map(attr => `(${attr}=*)`)
        : roles.map(attr => `(${attr}=${escapeLdapFilter(account)})`);
    const walked = await this.walkDelegations(
      base,
      `(&${classFilter}${AuthzScope.anyOf(holding)})`,
      read,
      req
    );
    const organizations = walked.entries
      .map(describe)
      .filter(holdsRole)
      .sort((a, b) =>
        (a.path ?? a.name ?? a.dn).localeCompare(b.path ?? b.name ?? b.dn)
      );
    const named = organizations.map(organization => organization.dn);
    // Under the subtree; for an account, the groups whose delegation it
    // exercises, as the scope lists them: one of its organizations lies in
    // a delegated one
    const relevant =
      account === undefined
        ? // Delegating within the subtree, or above it: a delegation on an
          // enclosing organization covers the members of the subtree too
          (delegations: string[]): boolean =>
            delegations.some(
              delegation =>
                AuthzScope.within(delegation, base) ||
                AuthzScope.within(base, delegation)
            )
        : (delegations: string[]): boolean =>
            named.some(dn =>
              delegations.some(delegation => AuthzScope.within(dn, delegation))
            );
    const groups = await this.delegatingGroups(
      attributes.groupAdmin,
      req,
      relevant,
      limit
    );
    return {
      organizations: organizations.slice(0, limit),
      groups: groups.groups,
      truncated:
        walked.partial || organizations.length > limit || groups.truncated,
    };
  }

  /** The holders of each role an organization entry names. */
  private holders(
    entry: AttributesList,
    attributes: DelegationAttributes
  ): Holders {
    const of = (attr: string): string[] =>
      attr ? AuthzScope.values(entry[attr]) : [];
    return {
      admins: of(attributes.admin),
      helpdesk: of(attributes.helpdesk),
      readers: of(attributes.reader),
    };
  }

  /**
   * Each holder once, in the strongest role held along a chain: the role
   * an enclosing organization grants flows down, as the scope rules it.
   *
   * @param chain the organizations of the chain the caller reads
   */
  private static effective(chain: Holders[]): Holders {
    const rank = new Map<string, { dn: string; rank: number }>();
    const hold = (dns: string[], level: number): void => {
      for (const dn of dns) {
        let key: string;
        try {
          key = normalizeDn(dn);
        } catch {
          key = dn.toLowerCase();
        }
        const held = rank.get(key);
        if (!held || held.rank < level) rank.set(key, { dn, rank: level });
      }
    };
    for (const organization of chain) {
      hold(organization.admins, 3);
      hold(organization.helpdesk, 2);
      hold(organization.readers, 1);
    }
    const out: Holders = { admins: [], helpdesk: [], readers: [] };
    for (const { dn, rank: level } of rank.values())
      (level === 3
        ? out.admins
        : level === 2
          ? out.helpdesk
          : out.readers
      ).push(dn);
    return out;
  }

  /**
   * The organizations from the one an entry belongs to up to the top, as
   * the caller reads them.
   *
   * @param dn the entry
   * @param req the request, so the hooks judge each read
   * @param tree the top of the organizations
   * @param classes the classes an organization carries
   * @param classFilter the filter matching them
   * @param attributes what to read of each organization
   * @returns the DNs of the chain, the organizations of it the caller
   *   reads, and whether some of it is out of their reach
   * @throws NotFoundError when the caller reads no such entry
   */
  private async chainOf(
    dn: string,
    req: DmRequest,
    tree: string,
    classes: string[],
    classFilter: string,
    attributes: string[]
  ): Promise<{
    dns: string[];
    organizations: AttributesList[];
    enclosing: boolean;
  }> {
    const linkAttr = this.config.ldap_organization_link_attribute;
    const own = await this.readAs(req, dn, undefined, [
      'objectClass',
      ...(linkAttr ? [linkAttr] : []),
      ...attributes,
    ]);
    if (!own) throw new NotFoundError(`${dn} not found`);
    const isOrganization =
      AuthzScope.within(dn, tree) &&
      hasOrganizationClass(own.objectClass, {
        ldap_organization_class: classes,
      });
    const start = isOrganization
      ? String(own.dn)
      : linkAttr
        ? organizationLink(own[linkAttr])
        : undefined;
    const none = { dns: [], organizations: [], enclosing: false };
    if (!start) return none;
    // A malformed link names no organization: the entry belongs to none
    try {
      normalizeDn(start);
    } catch {
      return none;
    }

    const dns: string[] = [];
    for (let current = start; ;) {
      dns.push(current);
      if (!AuthzScope.within(current, tree)) break;
      let parent: string;
      try {
        if (normalizeDn(current) === normalizeDn(tree)) break;
        parent = getParentDn(current);
        if (normalizeDn(parent) === normalizeDn(current)) break;
      } catch {
        break;
      }
      current = parent;
    }

    const organizations: AttributesList[] = [];
    let enclosing = false;
    for (const organization of dns) {
      if (isOrganization && organization === start) {
        organizations.push(own);
        continue;
      }
      let entry: AttributesList | undefined;
      try {
        entry = await this.readAs(req, organization, classFilter, attributes);
      } catch (err) {
        // Refused as the caller: out of their reach, like one hidden
        if (!isAuthzRefusal(err)) throw err;
      }
      if (entry) organizations.push(entry);
      else enclosing = true;
    }
    return { dns, organizations, enclosing };
  }

  /**
   * One entry as the caller reads it.
   *
   * @returns the entry, or undefined when it is missing or hidden from them
   * @throws BadRequestError for a malformed DN
   */
  private async readAs(
    req: DmRequest,
    dn: string,
    filter: string | undefined,
    attributes: string[]
  ): Promise<AttributesList | undefined> {
    try {
      const result = (await this.server.ldap.search(
        {
          paged: false,
          scope: 'base',
          attributes,
          ...(filter ? { filter } : {}),
        },
        dn,
        req
      )) as SearchResult;
      return result.searchEntries?.[0];
    } catch (err) {
      const code = extractLdapCode(err);
      if (code === 32) return undefined;
      if (code === 34) throw new BadRequestError(`${dn} is not a valid DN`);
      throw err;
    }
  }

  /**
   * The groups delegating the management of their members, as the caller
   * reads them, those `relevant` keeps, sorted by DN, at most `limit`.
   *
   * @param attr `--authz-group-admin-attribute`, empty when off
   * @param req the request
   * @param relevant whether a group's delegated organizations concern the answer
   * @param limit how many to keep
   */
  private async delegatingGroups(
    attr: string,
    req: DmRequest,
    relevant: (delegations: string[]) => boolean,
    limit: number
  ): Promise<{
    groups: { dn: string; organizations: string[] }[];
    truncated: boolean;
  }> {
    const base = (
      this.server.loadedPlugins['ldapGroups'] as { base?: string } | undefined
    )?.base;
    if (!attr || !base) return { groups: [], truncated: false };
    const walked = await this.walkDelegations(base, `(${attr}=*)`, [attr], req);
    const groups = walked.entries
      .map(entry => ({
        dn: String(entry.dn),
        organizations: AuthzScope.values(entry[attr]),
      }))
      .filter(group => group.organizations.length > 0)
      .filter(group => relevant(group.organizations))
      .sort((a, b) => a.dn.localeCompare(b.dn));
    return {
      groups: groups.slice(0, limit),
      truncated: walked.partial || groups.length > limit,
    };
  }

  /**
   * Every entry under `base` matching `filter`, as the caller reads them, a
   * page at a time. A directory whose size limit ends the walk leaves what
   * was read, said to be partial.
   *
   * @returns nothing for a base that does not exist: hidden and missing
   *   read alike, so the answer tells no one which DNs exist
   * @throws BadRequestError when it is not a DN
   */
  private async walkDelegations(
    base: string,
    filter: string,
    attributes: string[],
    req: DmRequest
  ): Promise<{ entries: AttributesList[]; partial: boolean }> {
    const entries: AttributesList[] = [];
    try {
      const pages = (await this.server.ldap.search(
        {
          paged: { pageSize: DELEGATIONS_PAGE_SIZE },
          scope: 'sub',
          filter,
          attributes,
        },
        base,
        req
      )) as AsyncGenerator<SearchResult>;
      // A refusal comes from the walk, not from the call above
      for await (const page of pages)
        entries.push(...(page.searchEntries ?? []));
      return { entries, partial: false };
    } catch (err) {
      const code = extractLdapCode(err);
      if (code === 32) return { entries: [], partial: false };
      if (code === 34) throw new BadRequestError(`${base} is not a valid DN`);
      if (code !== 4) throw err;
    }
    const message =
      `${this.name}: a delegation listing under ${base} matched more entries ` +
      'than the directory will list in one answer, so it is partial. Raise ' +
      'the size limit for the account ldap-rest binds as (olcLimits, or ' +
      'olcSizeLimit) to list them all.';
    this.warnSizeLimit('delegations', base, message);
    return { entries, partial: true };
  }

  /**
   * Warn once per base, whatever its spelling, then say it at `debug`. The
   * bases remembered are bounded: past `SIZE_LIMIT_WARNED_MAX`, a new one is
   * said at `debug` too, so that a caller naming many bounds neither the
   * memory nor the log.
   *
   * @param walk which walk was cut
   * @param base the base it was cut under
   * @param message what to say
   */
  private warnSizeLimit(
    walk: 'transit' | 'delegations',
    base: string,
    message: string
  ): void {
    let dn: string;
    try {
      dn = normalizeDn(base);
    } catch {
      dn = base.toLowerCase();
    }
    const key = `${walk}:${dn}`;
    if (
      this.sizeLimitWarned.has(key) ||
      this.sizeLimitWarned.size >= AuthzScope.SIZE_LIMIT_WARNED_MAX
    ) {
      this.logger.debug(message);
      return;
    }
    this.sizeLimitWarned.add(key);
    this.logger.warn(message);
  }

  /**
   * Answer the scope request.
   *
   * @param req Express request, carrying the authenticated user
   * @param res Express response
   */
  private async scope(req: DmRequest, res: Response): Promise<void> {
    const { authz, sources } = this.describing(req);
    const sourceNames = sources.map(plugin => plugin.name);

    if (!authz) {
      if (sources.length === 0) {
        res.json({
          user: req.user ?? null,
          unrestricted: true,
          described: true,
          source: null,
          sources: [],
          branches: [],
          linksAnyDomain: true,
          ...this.passwordPolicies(true),
          entities: this.entities().map(({ name, base }) => ({
            name,
            base,
            create: true,
          })),
        });
        return;
      }
      // Something restricts this caller and nothing can say what. Answering
      // `unrestricted` with `create: true` everywhere — what this endpoint
      // did — hands a client an authorization judgement it then acts on,
      // and the refusal comes from the route or the token instead. Nothing
      // is offered rather than everything: a client enumerating entities
      // reads a missing one as not creatable.
      res.json({
        user: req.user ?? null,
        unrestricted: false,
        described: false,
        source: null,
        sources: sourceNames,
        branches: [],
        linksAnyDomain: false,
        ...this.passwordPolicies(false),
        entities: [],
      });
      return;
    }

    // The name the hooks key on, not `req.user` as such: under
    // `--authz-identity req.userName` the hooks judge the login, and a scope
    // read for the other name describes somebody else.
    const identity = identityFor(req, authz.config).value as string;
    const user = await authz.resolveUser(identity);
    if (!user) throw new UnauthorizedError(`Unknown user ${identity}`);

    const branchDns = await authz.getAuthorizedBranches(user);
    const branches = [];
    const known = new Map<string, BranchPermissions>();
    const permissionsOn = async (dn: string): Promise<BranchPermissions> => {
      let permissions = known.get(dn);
      if (!permissions) {
        permissions = await authz.getUserPermissions(user, dn);
        known.set(dn, permissions);
      }
      return permissions;
    };
    for (const dn of branchDns) {
      const permissions = await permissionsOn(dn);
      // A helpdesk branch reads but does not write; the role tells the client
      // it may still reset passwords, lock and set the state there.
      const role = await authz.branchRole?.(user, dn);
      branches.push({
        dn,
        ...permissions,
        ...(role ? { role } : {}),
        ...(await this.branchLabel(dn)),
      });
    }

    // "Can I create a user?" is not a question about the user branch: an entry
    // is scoped by the organization it is attached to, so the answer turns on
    // the branches the caller administers rather than on where the entry
    // lands. It turns on *write* on one of them, which is what the add hook
    // checks — administering a branch read-only used to report `create: true`
    // and every submission then came back 403, which is exactly the round trip
    // this endpoint exists to spare the client.
    const writable = branchDns.some(dn => known.get(dn)?.write === true);
    // Organizations are the exception: they are not attached to a branch, they
    // *are* one, so the add hook checks write permission on the node the new
    // one hangs from — the top of the tree, which is where the create endpoint
    // puts it when the client names no parent. A local administrator of
    // ou=Sales writes in their own branch and not there, and answering
    // `writable` offered them a "new organization" button whose every
    // submission came back 403.
    //
    // Only an entry that can carry the link is scoped that way, though. The
    // add hook checks the others — positions, nomenclature rows — against the
    // branch they land in, so answering `writable` for them offered a "new
    // position" to an administrator of ou=Sales, and the creation was refused.
    const tree = this.config.ldap_top_organization;
    const entities: CreatableEntity[] = [];
    for (const { name, base, linkable } of this.entities()) {
      const create =
        tree && base === tree
          ? (await permissionsOn(tree)).write === true
          : linkable
            ? writable
            : (await permissionsOn(base)).write === true;
      entities.push({ name, base, create });
    }

    const delegated = await authz.delegatedGroups?.(user);
    res.json({
      user,
      unrestricted: false,
      described: true,
      source: authz.name,
      sources: sourceNames,
      branches,
      // Where any administrator may hand an entry over, and claim one from.
      transit: authz.transitBranch?.() ?? null,
      transitAddress: this.transitAddress(authz.transitTargetBases?.() ?? []),
      ...(delegated && delegated.length > 0
        ? { delegatedGroups: delegated }
        : {}),
      // The question the domain link guard asks, of the describing plugin
      // only: another one judging this caller may still refuse
      linksAnyDomain: (await authz.mayLinkAnyDomain?.(user)) === true,
      ...this.passwordPolicies(await this.readsPolicies(authz, user)),
      entities,
    });
  }

  /**
   * The `transitAddress` field: the attributes the move routes write, as a
   * client reads them. Those of whichever loaded plugin keeps them, not only
   * of the plugin describing the scope.
   *
   * @param targetBases where the describing plugin lets a sender search
   *   the addressee, `--authz-transit-target-base`
   */
  private transitAddress(targetBases: string[]): {
    targetAttribute: string;
    noteAttribute: string;
    noteMaxLength: number;
    targetBases: string[];
  } | null {
    const address = keptTransitAddress(this.server.loadedPlugins);
    return address
      ? {
          targetAttribute: address.target,
          noteAttribute: address.note,
          noteMaxLength: TRANSIT_NOTE_MAX_LENGTH,
          targetBases,
        }
      : null;
  }

  /** The password policy plugin, when loaded. */
  private policyPlugin(): { policyBase(): string } | undefined {
    return this.server.loadedPlugins['ldapPasswordPolicy'] as unknown as
      { policyBase(): string } | undefined;
  }

  /**
   * The `passwordPolicies` field: nothing when no plugin serves the policies,
   * so that "not served" is not read as "not yours".
   *
   * @param may whether the caller may list them
   */
  private passwordPolicies(may: boolean): { passwordPolicies?: boolean } {
    return this.policyPlugin() ? { passwordPolicies: may } : {};
  }

  /**
   * Whether the describing plugin lets the caller list the password
   * policies: the judgement its search hook makes of the listing, asked
   * without the listing. A plugin that cannot say does not offer them, as
   * `linksAnyDomain` does not.
   *
   * @param authz the describing plugin
   * @param user the caller's DN
   */
  private async readsPolicies(
    authz: AuthzLike,
    user: string
  ): Promise<boolean> {
    const plugin = this.policyPlugin();
    if (!plugin || !authz.searchRefusal) return false;
    return (await authz.searchRefusal(user, plugin.policyBase())) === undefined;
  }

  /**
   * The attribute an organization keeps its path in. The role first, as the
   * enterprise rules read it: a deployment naming the path attribute only
   * through the schema got raw DNs in the sidebar.
   */
  private pathAttribute(): string | undefined {
    const organizations = this.server.loadedPlugins['ldapOrganizations'] as
      { schema?: Schema } | undefined;
    return (
      roleAttribute(organizations?.schema, 'organizationPath') ||
      this.config.ldap_organization_path_attribute ||
      undefined
    );
  }

  /** The name and the path of an organization entry, as a client shows it. */
  private static label(
    entry: AttributesList,
    pathAttr: string | undefined
  ): { name?: string; path?: string } {
    const first = (value: unknown): string | undefined => {
      const one = Array.isArray(value) ? (value[0] as unknown) : value;
      if (typeof one === 'string') return one || undefined;
      if (Buffer.isBuffer(one)) return one.toString('utf8') || undefined;
      return undefined;
    };
    const name = first(entry.ou) || first(entry.o) || first(entry.cn);
    const path = pathAttr ? first(entry[pathAttr]) : undefined;
    return { ...(name ? { name } : {}), ...(path ? { path } : {}) };
  }

  /**
   * Read the display name and path of a branch, so a client can show the
   * scope in the words the directory uses rather than as a raw DN.
   *
   * @param dn branch to describe
   * @returns name and path when the entry carries them
   */
  private async branchLabel(
    dn: string
  ): Promise<{ name?: string; path?: string }> {
    const pathAttr = this.pathAttribute();
    try {
      // As the server: names of the branches the caller holds, which the rules already granted
      const result = (await this.server.ldap.system.search(
        {
          paged: false,
          scope: 'base',
          attributes: ['ou', 'o', 'cn', ...(pathAttr ? [pathAttr] : [])],
        },
        dn
      )) as SearchResult;
      const entry = result?.searchEntries?.[0] as AttributesList | undefined;
      if (!entry) return {};
      return AuthzScope.label(entry, pathAttr);
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
    } catch (err) {
      return {};
    }
  }
}
