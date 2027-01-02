import type { SearchResult } from 'ldapts';
import { Type } from '@sinclair/typebox';
import type { Express, Request, Response } from 'express';

import DmPlugin, { defineRoute, type Role } from '../../abstract/plugin.js';
import { DM } from '../../bin/index.js';
import { Hooks } from '../../hooks.js';
import {
  AttributesList,
  AttributeValue,
  assertModifyRequest,
  ModifyRequest,
} from '../../lib/ldapActions.js';
import {
  tryMethodData,
  tryMethod,
  jsonBody,
  multiStatus,
  wantJson,
  WriteResponse,
} from '../../lib/expressFormatedResponses.js';
import {
  assertRfc4514Escapes,
  escapeDnValue,
  escapeLdapFilter,
  getParentDn,
  getRdn,
  isChildOf,
  isDnInBranch,
  normalizeDn,
  rdnValue,
  validateDnValue,
} from '../../lib/utils.js';
import {
  BadRequestError,
  NotFoundError,
  ConflictError,
  HttpError,
  isAuthzRefusal,
  ServiceUnavailableError,
} from '../../lib/errors.js';
import { changeContext } from '../../lib/changeContext.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import { loadEntitySchema } from '../../lib/schemaFile.js';
import { staticSchemaUrl } from '../../lib/staticFiles.js';
import type { Schema } from '../../config/schema.js';
import {
  assertClientMaySet,
  modifiedAttributeNames,
} from '../../config/schema.js';
import {
  applyFixedDefaults,
  EntityValidator,
} from '../../lib/entitySchema/validator.js';

/**
 * Shared OpenAPI schemas surfaced by this plugin. Picked up by
 * scripts/generate-openapi.ts and merged into `components.schemas`.
 *
 * @openapi-component
 * Organization:
 *   type: object
 *   description: An LDAP organizational unit entry.
 *   required: [dn, ou]
 *   properties:
 *     dn:
 *       type: string
 *       description: Fully-qualified distinguished name of the entry.
 *       example: ou=Engineering,ou=organizations,dc=example,dc=com
 *     ou:
 *       type: string
 *       description: Organizational unit name (RDN attribute).
 *       example: Engineering
 *     o:
 *       type: string
 *       description: Organization display name.
 *       example: Engineering Department
 *     l:
 *       type: string
 *       description: Locality / city.
 *       example: Paris
 *     description:
 *       type: string
 *       example: Software engineering division
 *     organizationLink:
 *       type: string
 *       description: DN of the parent organization (link attribute).
 *       example: ou=organizations,dc=example,dc=com
 *     organizationPath:
 *       type: string
 *       description: |
 *         Human-readable slash-separated path to this node, used by the
 *         UI tree. Set automatically on creation and move.
 *       example: Engineering / Backend
 *     member:
 *       type: array
 *       items: { type: string }
 *       description: DNs of entries linked to this organization.
 *       example:
 *         - uid=alice,ou=users,dc=example,dc=com
 * OrgSummary:
 *   type: object
 *   description: Lightweight organization reference (used in node lists).
 *   required: [dn, ou]
 *   properties:
 *     dn: { type: string, example: ou=HR,ou=organizations,dc=example,dc=com }
 *     ou: { type: string, example: HR }
 *     description: { type: string }
 *     objectClass:
 *       type: array
 *       items: { type: string }
 *       example: [top, organizationalUnit]
 * OrganizationCreate:
 *   type: object
 *   required: [ou]
 *   properties:
 *     ou:
 *       type: string
 *       description: Name of the new organizational unit.
 *       example: Marketing
 *     parentDn:
 *       type: string
 *       description: |
 *         DN of the parent organizational unit. Defaults to the configured
 *         top organization when omitted.
 *       example: ou=organizations,dc=example,dc=com
 *     description: { type: string }
 *     l: { type: string }
 *   example:
 *     ou: Marketing
 *     parentDn: ou=organizations,dc=example,dc=com
 *     description: Marketing division
 * OrganizationModify:
 *   type: object
 *   description: |
 *     Partial update. Any provided attribute is replaced wholesale.
 *     `ou` cannot be changed via this endpoint — use the move endpoint
 *     to relocate the node within the tree.
 *   properties:
 *     description: { type: string }
 *     l: { type: string }
 *     o: { type: string }
 *   example:
 *     description: Updated description for Marketing
 */
export const OrganizationParams = Type.Object({
  dn: Type.String({ minLength: 1 }),
});

export const OrganizationSearchQuery = Type.Object({
  q: Type.String({ minLength: 1 }),
});

import {
  organizationOptions,
  hasOrganizationClass,
  type OrganizationOptions,
} from './ldap.options.js';
import type LdapDepartmentSync from './departmentSync.js';
import type LdapEnterpriseRules from './enterpriseRules.js';
import type { FollowReport } from './departmentSync.js';

export default class LdapOrganizations extends DmPlugin {
  static optionDefinitions = organizationOptions;

  name = 'ldapOrganizations';
  roles: Role[] = ['api', 'consistency', 'configurable'] as const;

  private readonly settings: OrganizationOptions;
  pathAttr: string;
  linkAttr: string;
  schema?: Schema;

  constructor(dm: DM) {
    super(dm);
    this.settings = this.options(organizationOptions);
    if (!this.settings.ldap_top_organization) {
      throw new Error('Missing --ldap-top-organization');
    }

    this.pathAttr = this.settings.ldap_organization_path_attribute;
    this.linkAttr = this.settings.ldap_organization_link_attribute;
    dm.ldap.declareObjectClasses(
      this.settings.ldap_top_organization,
      this.settings.ldap_organization_class,
      true
    );
  }

  /**
   * A move answers once the entries attached to the organization follow it,
   * which `core/ldap/departmentSync` does: without it, the move route
   * refuses every move
   */
  afterLoad(): void {
    if (!this.server.loadedPlugins['ldapDepartmentSync'])
      this.logger.warn(
        `${this.name}: core/ldap/departmentSync is not loaded: ` +
          'organizations/:dn/move refuses every move'
      );
  }

  async init(): Promise<void> {
    const file = this.settings.organization_schema;
    if (file) this.schema = await loadEntitySchema(this, file, 'organization');
  }

  /** What was read, without the attributes no client receives. */
  private async withoutHidden<T>(read: Promise<T>): Promise<T> {
    const data = await read;
    await this.readHiddenTypes();
    return this.hideNeverReturn(data);
  }

  /**
   * API routes for LDAP organizations
   * @param app Express application
   */
  api(app: Express): void {
    /**
     * @openapi
     * summary: Get top organization
     * description: |
     *   Returns the single root organizational unit configured via
     *   `--ldap-top-organization`. Authorization plugins may filter the result
     *   to only the branches the caller has access to.
     * responses:
     *   '200':
     *     description: Top organization entry.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Organization' }
     *         example:
     *           dn: ou=organizations,dc=example,dc=com
     *           ou: organizations
     *           description: Root organization
     *           objectClass: [top, organizationalUnit]
     *   '403':
     *     description: The caller may read no organization of the tree.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '404':
     *     description: Top organization not found.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Simple method to get top organization
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/ldap/organizations/top`,
      handler: async ({ req, res }) => {
        await tryMethodData(res, async () =>
          this.withoutHidden(this.getOrganisationTop(req))
        );
      },
    });

    /**
     * @openapi
     * summary: Get organization by DN
     * description: |
     *   The `:dn` segment must be the URL-encoded fully-qualified DN of the
     *   organizational unit (e.g. `ou=Engineering%2Cou=organizations%2Cdc%3Dexample%2Cdc%3Dcom`).
     *   Returns a 404 when the DN does not exist or does not have
     *   `objectClass=organizationalUnit`.
     * responses:
     *   '200':
     *     description: Organization entry.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Organization' }
     *         example:
     *           dn: ou=Engineering,ou=organizations,dc=example,dc=com
     *           ou: Engineering
     *           description: Software engineering division
     *           objectClass: [top, organizationalUnit]
     *   '400':
     *     description: The DN cannot be parsed.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '404':
     *     description: Organization not found.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Get organization by DN
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/ldap/organizations/:dn`,
      params: OrganizationParams,
      handler: async ({ req, params, res }) => {
        const dn = params.dn;
        await tryMethodData(res, async () =>
          this.withoutHidden(this.getOrganisationByDn(dn, req))
        );
      },
    });

    /**
     * @openapi
     * summary: List subnodes of an organization
     * description: |
     *   Returns the direct child organizational units of `:dn`, followed by
     *   up to `ldap_organization_max_subnodes` (default 50) entries (users,
     *   groups) whose organization-link attribute points to it.
     *
     *   Two things bound the answer, and each appends a sentinel entry with
     *   `objectClass: [moreIndicator]` and `_isMoreIndicator: "true"`, which
     *   a client must drop before treating the rest as entries:
     *
     *   - the cap on the attached entries, whose sentinel is at
     *     `more-<dn>` and carries `_totalCount` and `_displayedCount`;
     *   - a directory refusing to list a branch in one answer, whose
     *     sentinel is at `more-organizations-<dn>` and carries
     *     `_displayedCount` alone — nothing counted the rest.
     *
     *   Child organizations are not capped.
     * parameters:
     *   - in: query
     *     name: objectClass
     *     schema: { type: string }
     *     description: |
     *       Filter linked entities by objectClass (e.g. `inetOrgPerson`,
     *       `groupOfNames`). Pass `organizationalUnit` to return only child OUs.
     *     example: inetOrgPerson
     * responses:
     *   '200':
     *     description: List of subnodes.
     *     content:
     *       application/json:
     *         schema:
     *           type: array
     *           items: { $ref: '#/components/schemas/OrgSummary' }
     *         example:
     *           - dn: ou=Backend,ou=Engineering,ou=organizations,dc=example,dc=com
     *             ou: Backend
     *             objectClass: [top, organizationalUnit]
     *           - dn: uid=alice,ou=users,dc=example,dc=com
     *             uid: alice
     *             cn: Alice Smith
     *             objectClass: [top, inetOrgPerson]
     *   '400':
     *     description: The DN cannot be parsed.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '404':
     *     description: Organization not found.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Get subnodes of an organization
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/ldap/organizations/:dn/subnodes`,
      params: OrganizationParams,
      handler: async ({ req, params, res }) => {
        const dn = params.dn;
        await tryMethodData(res, async () =>
          this.withoutHidden(this.getOrganisationSubnodes(dn, req))
        );
      },
    });

    /**
     * @openapi
     * summary: Search subnodes of an organization
     * description: |
     *   Full-text search across child OUs and linked entries (users, groups)
     *   of `:dn`. The `q` parameter is matched against `ou`, `description`,
     *   `uid`, `cn`, `sn`, `givenName`, and `mail`.
     *
     *   Matching attached entries are capped at
     *   `ldap_organization_max_subnodes` (default 50), and the same sentinel
     *   entries as `/subnodes` say when the answer is partial: a client must
     *   drop whatever carries `_isMoreIndicator` before treating the rest as
     *   entries.
     * parameters:
     *   - in: query
     *     name: q
     *     required: true
     *     schema: { type: string }
     *     description: Search query matched against common attributes.
     *     example: alice
     * responses:
     *   '200':
     *     description: Matching entries.
     *     content:
     *       application/json:
     *         schema:
     *           type: array
     *           items: { $ref: '#/components/schemas/OrgSummary' }
     *         example:
     *           - dn: uid=alice,ou=users,dc=example,dc=com
     *             uid: alice
     *             cn: Alice Smith
     *             mail: alice@example.com
     *   '400':
     *     description: Query parameter `q` missing, or the DN cannot be parsed.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Search in organization subnodes
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/ldap/organizations/:dn/subnodes/search`,
      params: OrganizationParams,
      query: OrganizationSearchQuery,
      handler: async ({ req, params, query, res }) => {
        const dn = params.dn;
        await tryMethodData(res, async () =>
          this.withoutHidden(this.searchOrganisationSubnodes(dn, query.q, req))
        );
      },
    });

    /**
     * @openapi
     * summary: Search organizations across a subtree
     * description: |
     *   Searches the organizations under `:dn`, at any depth, and `:dn`
     *   itself. Unlike `/subnodes/search`, which only looks at the direct
     *   children and mixes in the linked users and groups, this answers
     *   organizations only: it is the call behind a department picker over
     *   a tree too wide to list.
     *
     *   `q` is matched against `ou`, `description` and, when
     *   `ldap_organization_path_attribute` is set, the path attribute, so a
     *   query such as `Government / lin` finds a department by its path.
     *
     *   At most `ldap_organization_max_subnodes` (default 50) organizations
     *   are returned. A partial answer ends with a sentinel entry at
     *   `more-organizations-<dn>` carrying `_isMoreIndicator: "true"`, which
     *   a client must drop before treating the rest as organizations, and
     *   which says why the answer is partial:
     *
     *   - more organizations matched than the cap: it carries
     *     `_totalCount` and `_displayedCount`, and a narrower query helps;
     *   - the directory refused to list them all: it carries
     *     `_displayedCount` alone — nothing counted the rest — and the fix
     *     is the size limit of the account ldap-rest binds as.
     * parameters:
     *   - in: query
     *     name: q
     *     required: true
     *     schema: { type: string }
     *     description: Search query matched against name, description and path.
     *     example: lin
     * responses:
     *   '200':
     *     description: Matching organizations.
     *     content:
     *       application/json:
     *         schema:
     *           type: array
     *           items: { $ref: '#/components/schemas/OrgSummary' }
     *         example:
     *           - dn: ou=linagora.com,ou=Government,ou=organization,dc=example,dc=com
     *             ou: linagora.com
     *   '400':
     *     description: Query parameter `q` missing, or the DN cannot be parsed.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Search organizations in a whole subtree
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/ldap/organizations/:dn/search`,
      params: OrganizationParams,
      query: OrganizationSearchQuery,
      handler: async ({ req, params, query, res }) => {
        const dn = params.dn;
        await tryMethodData(res, async () =>
          this.withoutHidden(this.searchOrganisationTree(dn, query.q, req))
        );
      },
    });

    /**
     * @openapi
     * summary: Create organization
     * description: |
     *   Creates a new organizational unit. The `ou` field becomes the RDN.
     *   `parentDn` controls where in the tree the node is placed; it defaults
     *   to the configured top organization, and has to be it or below it.
     * requestBody:
     *   required: true
     *   content:
     *     application/json:
     *       schema: { $ref: '#/components/schemas/OrganizationCreate' }
     * responses:
     *   '200':
     *     description: Organization created.
     *     content:
     *       application/json:
     *         example: { success: true }
     *   '400':
     *     description: Validation error (missing `ou`, invalid DN value, `parentDn` out of the tree, …).
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '409':
     *     description: Organization already exists.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Add organization
    defineRoute(app, {
      method: 'post',
      path: `${this.config.api_prefix}/v1/ldap/organizations`,
      responses: { 200: WriteResponse },
      handler: async ({ req, res }) => this.apiAdd(req, res),
    });

    /**
     * @openapi
     * summary: Modify organization
     * description: |
     *   Partial attribute update. Each key in the body replaces the existing
     *   value for that attribute. The `ou` RDN and the organization path/link
     *   attributes cannot be changed through this endpoint.
     * requestBody:
     *   required: true
     *   content:
     *     application/json:
     *       schema: { $ref: '#/components/schemas/OrganizationModify' }
     * responses:
     *   '200':
     *     description: Organization updated.
     *     content:
     *       application/json:
     *         example: { success: true }
     *   '400':
     *     description: Validation error.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '404':
     *     description: Organization not found.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Modify organization
    defineRoute(app, {
      method: 'put',
      path: `${this.config.api_prefix}/v1/ldap/organizations/:dn`,
      responses: { 200: WriteResponse },
      params: OrganizationParams,
      handler: async ({ req, res }) => this.apiModify(req, res),
    });

    /**
     * @openapi
     * summary: Delete organization
     * description: |
     *   Deletes the organizational unit identified by `:dn`. The operation is
     *   rejected with **409 Conflict** when the OU is not empty: an entry
     *   outside the trash still references this organization via the
     *   organization-link attribute, or the OU has child entries
     *   (sub-organizations).
     * responses:
     *   '200':
     *     description: Organization deleted.
     *     content:
     *       application/json:
     *         example: { success: true }
     *   '404':
     *     description: Organization not found.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '409':
     *     description: Organization is not empty.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Delete organization
    defineRoute(app, {
      method: 'delete',
      path: `${this.config.api_prefix}/v1/ldap/organizations/:dn`,
      responses: { 200: WriteResponse },
      params: OrganizationParams,
      handler: async ({ req, res }) => this.apiDelete(req, res),
    });

    /**
     * @openapi
     * summary: Move organization to another parent
     * description: |
     *   Performs an LDAP `modifyDN` to relocate the organizational unit `:dn`
     *   under `targetOrgDn`, then brings what names it, or an entry below
     *   it, to the new DN: the paths of the moved tree, the organization
     *   link and path of the entries attached to it, and every other pointer
     *   a loaded schema declares. The update is finished when the call
     *   returns.
     *
     *   Moving into a descendant or the current parent is rejected, as is
     *   moving the top organization or the transit branch, or moving into the
     *   transit branch.
     *
     *   Re-issuing the same move is a repair, not an error: when the
     *   organization already stands under `targetOrgDn`, the update runs
     *   alone. That is how a `207` is finished off.
     * requestBody:
     *   required: true
     *   content:
     *     application/json:
     *       schema:
     *         type: object
     *         required: [targetOrgDn]
     *         properties:
     *           targetOrgDn:
     *             type: string
     *             description: DN of the destination organizational unit.
     *       example:
     *         targetOrgDn: ou=divisions,ou=organizations,dc=example,dc=com
     * responses:
     *   '200':
     *     description: Organization moved and every entry naming it updated.
     *     content:
     *       application/json:
     *         schema:
     *           type: object
     *           required: [success, newDn, referencesUpdated]
     *           properties:
     *             success: { type: boolean }
     *             newDn: { type: string }
     *             referencesUpdated: { type: integer }
     *         example:
     *           success: true
     *           newDn: ou=Engineering,ou=divisions,ou=organizations,dc=example,dc=com
     *           referencesUpdated: 12
     *   '207':
     *     description: |
     *       Organization moved, but some entries naming it could not be
     *       updated: `referencesFailed` counts them per attribute (`*` for
     *       a lookup that failed, which the server log names). The move is
     *       not rolled back; re-issuing the same request runs the update
     *       again, lookups included.
     *     content:
     *       application/json:
     *         schema:
     *           type: object
     *           properties:
     *             success: { type: boolean }
     *             newDn: { type: string }
     *             referencesUpdated: { type: integer }
     *             referencesFailed:
     *               type: array
     *               items:
     *                 type: object
     *                 properties:
     *                   attribute: { type: string }
     *                   count: { type: integer }
     *   '400':
     *     description: |
     *       Invalid source or target (circular move, same location, the top
     *       organization, the transit branch, a target out of the tree, …).
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '403':
     *     description: |
     *       The caller may not delete on the parent the organization leaves,
     *       or write on the target; a retry that finishes a move is judged
     *       on the rights held at the retry.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '404':
     *     description: Source or target organization not found.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '409':
     *     description: |
     *       With `core/ldap/enterpriseRules`, an account or a group attached
     *       to the organization, or below it, holds an address of a mail
     *       domain it could not use after the move. Nothing is moved. The
     *       body carries `code: mailDomain`, the `attribute` and `value`
     *       refused, and the authorised `domains`.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '503':
     *     description: |
     *       `core/ldap/departmentSync` is not loaded: nothing would bring the
     *       entries naming the organization to its new DN.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Move organization to a different parent
    defineRoute(app, {
      method: 'post',
      path: `${this.config.api_prefix}/v1/ldap/organizations/:dn/move`,
      params: OrganizationParams,
      handler: async ({ req, res }) => this.apiMove(req, res),
    });
  }

  async apiAdd(req: Request, res: Response): Promise<void> {
    const body = jsonBody(req, res, 'ou') as
      | {
          ou: string;
          parentDn?: string;
          [key: string]: AttributeValue | undefined;
        }
      | false;
    if (!body) return;

    // The path and link attributes are the server's, as this endpoint's own
    // description says. Only the flat entities enforced it.
    assertClientMaySet(this.schema, Object.keys(body), 'ou');
    validateDnValue(body.ou, 'ou');
    if (body.parentDn && typeof body.parentDn !== 'string')
      throw new BadRequestError('parentDn must be a string');
    const parentDn = body.parentDn || this.settings.ldap_top_organization;
    const dn = `ou=${escapeDnValue(body.ou)},${parentDn}`;
    // The classes are the server's, from --ldap-organization-class, as for
    // groups: a body naming them does not choose them
    const entry: AttributesList = {
      ou: body.ou,
      ...Object.fromEntries(
        Object.entries(body).filter(
          ([key]) => key !== 'ou' && key !== 'parentDn'
        )
      ),
      objectClass: this.settings.ldap_organization_class,
    };

    await tryMethod(res, this.addOrganization.bind(this), dn, entry, req);
  }

  async apiModify(req: Request, res: Response): Promise<void> {
    const body = jsonBody(req, res) as ModifyRequest | false;
    if (!body) return;
    assertModifyRequest(body);
    const dn = req.params.dn as string;
    if (!dn) throw new BadRequestError('dn is required');
    assertClientMaySet(this.schema, modifiedAttributeNames(body));
    await tryMethod(res, this.modifyOrganization.bind(this), dn, body, req);
  }

  async apiDelete(req: Request, res: Response): Promise<void> {
    if (!wantJson(req, res)) return;
    const dn = req.params.dn as string;
    if (!dn) throw new BadRequestError('dn is required');
    await tryMethod(res, this.deleteOrganization.bind(this), dn, req);
  }

  async apiMove(req: Request, res: Response): Promise<void> {
    if (!wantJson(req, res)) return;

    const body = jsonBody(req, res, 'targetOrgDn') as
      { targetOrgDn: string } | false;
    if (!body) return;

    const dn = req.params.dn as string;
    if (!dn) throw new BadRequestError('dn is required');

    const { targetOrgDn } = body;

    if (!targetOrgDn || typeof targetOrgDn !== 'string') {
      throw new BadRequestError(
        'Missing or invalid targetOrgDn in request body'
      );
    }

    const outcome = await this.moveOrganization(dn, targetOrgDn, req);
    const answer = {
      success: outcome.failed.length === 0,
      newDn: outcome.newDn,
      referencesUpdated: outcome.updated,
    };
    // The move is a fact: an error would describe a directory that does not
    // exist
    if (outcome.failed.length === 0) res.json(answer);
    else multiStatus(res, { ...answer, referencesFailed: outcome.failed });
  }

  /**
   * Consistency checks on any entry
   */
  hooks: Hooks = {
    /**
     * If ldap_organization_link_attribute and/or ldap_organization_path_attribute
     * are modified, check that:
     * - the link attribute points to an existing organization dn
     * - the path attribute is valid (starts with ldap_top_organization and
     *   each part is separated by ldap_organization_path_separator)
     *
     * If an ou is going to be deleted, check that it is empty
     */
    ldapaddrequest: async ([dn, entry, req]) => {
      // Organizations use LDAP hierarchy (DN), not twakeDepartmentLink
      // Only users/groups have twakeDepartmentLink
      if (!this.isOu(entry)) {
        await this.checkDeptLink(entry);
      }
      // Only check path for organizations, not for users/groups
      if (this.isOu(entry)) await this.checkDeptPath(entry, dn);
      return req !== undefined
        ? [dn, entry, req]
        : ([dn, entry] as [string, AttributesList, Request?]);
    },

    // `req` travels with the tuple — see the note in plugins/ldap/onChange.
    ldapmodifyrequest: async ([dn, changes, op, req]) => {
      let fakeEntryL: AttributesList = {};
      let fakeEntryP: AttributesList = {};
      let isOrgEntry: boolean | undefined;

      // Determine if this is an organization entry
      const checkIsOu = async (): Promise<boolean> => {
        if (isOrgEntry !== undefined) return isOrgEntry;
        if (changes.replace?.objectClass) {
          isOrgEntry = this.isOu({ objectClass: changes.replace.objectClass });
        } else if (changes.add?.objectClass) {
          isOrgEntry = this.isOu({ objectClass: changes.add.objectClass });
        } else {
          // As the server: what kind of entry a write is on, read for the consistency hooks
          const entry = await this.server.ldap.system.search(
            { paged: false, scope: 'base' },
            dn
          );
          isOrgEntry =
            (entry as SearchResult).searchEntries.length > 0 &&
            this.isOu((entry as SearchResult).searchEntries[0]);
        }
        return isOrgEntry;
      };

      /**
       * Deletion of path/link attribute is forbidden
       * - Organizations cannot delete path (they use LDAP hierarchy, not link)
       * - Users/groups cannot delete link or path
       */
      if (changes.delete) {
        // By name, whatever its case and whatever value the object form pairs
        // with it: `{"twakeDepartmentPath": null}` removes the whole attribute.
        const deleted = (
          Array.isArray(changes.delete)
            ? changes.delete.map(String)
            : Object.keys(changes.delete)
        ).map(name => name.split(';')[0].toLowerCase());
        const hasLinkDelete = deleted.includes(this.linkAttr.toLowerCase());
        const hasPathDelete = deleted.includes(this.pathAttr.toLowerCase());

        if (hasLinkDelete || hasPathDelete) {
          const isOu = await checkIsOu();
          if (!isOu && hasLinkDelete) {
            throw new BadRequestError(`An organization link cannot be deleted`);
          }
          if (hasPathDelete) {
            throw new BadRequestError(`An organization path cannot be deleted`);
          }
        }
      }

      /**
       * If link/path attribute is modified, check its validity
       * - Organizations: only validate path
       * - Users/groups: validate both link and path
       */
      if (changes.replace) {
        if (changes.replace[this.linkAttr]) fakeEntryL = { ...changes.replace };
        if (changes.replace[this.pathAttr]) fakeEntryP = { ...changes.replace };
      }
      if (changes.add) {
        if (changes.add[this.linkAttr])
          fakeEntryL = { ...fakeEntryL, ...changes.add };
        if (changes.add[this.pathAttr])
          fakeEntryP = { ...fakeEntryP, ...changes.add };
      }

      // Organizations use LDAP hierarchy, not twakeDepartmentLink
      if (Object.keys(fakeEntryL).length > 0) {
        const isOu = await checkIsOu();
        if (!isOu) {
          await this.checkDeptLink(fakeEntryL);
        }
      }

      if (Object.keys(fakeEntryP).length > 0) {
        const isOu = await checkIsOu();
        if (isOu) {
          await this.checkDeptPath(fakeEntryP, dn);
        }
      }
      return [dn, changes, op, req];
    },

    ldapdeleterequest: async ([dn, req]: [string | string[], Request?]) => {
      // Deletion of a non empty organization is forbidden
      const targets = Array.isArray(dn) ? dn : [dn];
      for (const target of targets) {
        // `OU=Sales,…` names the same entry
        if (/^\s*ou\s*=/i.test(target)) await this.isEmptyOrganization(target);
      }
      return [dn, req] as [string | string[], Request?];
    },

    ldaprenamerequest: ([dn, newdn, req]) => {
      return [dn, newdn, req];
    },
  };

  /**
   * Check if the department link is valid
   * @param entry LDAP entry to check
   */
  async checkDeptLink(entry: AttributesList): Promise<void> {
    if (entry[this.linkAttr]) {
      const linkValue = entry[this.linkAttr];
      const orgDn = (
        Array.isArray(linkValue) ? linkValue[0] : linkValue
      ) as string;
      // Use scope: 'base' to benefit from LDAP cache
      // As the server: a link must lead to an organization, whoever may read it
      const res = await this.server.ldap.system.search(
        { paged: false, scope: 'base' },
        orgDn
      );
      if ((res as SearchResult).searchEntries.length === 0)
        throw new NotFoundError(`Organization ${orgDn} does not exist`);
      if (
        !new RegExp(`(.*,)?${this.settings.ldap_top_organization}`).test(
          (res as SearchResult).searchEntries[0].dn
        )
      )
        throw new BadRequestError(
          `Entry ${orgDn} isn't in top organization branch`
        );
    }
  }

  /**
   * Check if the department path is valid
   *
   * @param entry LDAP entry to check
   * @param dn DN the entry is written at, when the caller knows it. It is
   *   what says whether the entry is an organization and where it hangs
   *   from; a modify carries the changed attributes alone, neither `ou` nor
   *   `objectClass`, so without it the invariants below cannot be checked.
   */
  async checkDeptPath(entry: AttributesList, dn?: string): Promise<void> {
    if (entry[this.pathAttr]) {
      const pathValue = entry[this.pathAttr];
      const path = (
        Array.isArray(pathValue) ? pathValue[0] : pathValue
      ) as string;
      const sep = this.settings.ldap_organization_path_separator;
      const topOrg = this.settings.ldap_top_organization;

      // An organization, told from its DN: an `ou=` entry inside the top
      // organization branch. The payload says so too on a creation, and says
      // nothing at all on a modify.
      const nameFromDn =
        dn && topOrg && /^ou=/i.test(getRdn(dn)) && isDnInBranch(dn, topOrg)
          ? rdnValue(dn)
          : undefined;
      const ouValue = entry.ou;
      const ouName =
        ((Array.isArray(ouValue) ? ouValue[0] : ouValue) as
          string | undefined) || nameFromDn;

      let matchingPath = path;
      if ((this.isOu(entry) || nameFromDn !== undefined) && ouName) {
        // Directories written before the order was settled hold the reverse
        // path, the entry's own name first and the top organization's own
        // name last (`TestOrg / organization`). The server never computes
        // that any more, but it is what those directories contain, and
        // refusing it would make every organization of theirs unwritable on
        // an upgrade. The stored form is taken as it stands; only what the
        // server computes has to follow the new convention.
        const topName = topOrg ? rdnValue(topOrg) : '';
        if (
          topName &&
          path.startsWith(ouName + sep) &&
          path.endsWith(sep + topName)
        )
          return;

        // A path reads from the root down: `Root / Branch / Leaf`, the
        // entry's own name last. This asked for the reverse, so it refused
        // every path the directories it serves actually hold.
        if (path === ouName) {
          // A path that is only the entry's own name says it hangs straight
          // from the top organization. That is not the payload's word to
          // give: an organization anywhere lower would keep a path naming
          // none of its parents, against the very invariant this checks. The
          // DN settles it, when the caller passed one — and it settles
          // nothing for an `ou=` entry outside the organization tree, whose
          // path names no place in a hierarchy this check can read.
          const top = topOrg ? normalizeDn(topOrg) : '';
          if (
            !dn ||
            !top ||
            !isDnInBranch(dn, topOrg) ||
            normalizeDn(dn) === top ||
            normalizeDn(getParentDn(dn)) === top
          )
            return;
          throw new BadRequestError(
            `Organization path "${path}" names no parent, but ${dn} is not directly under ${topOrg}`
          );
        }
        if (!path.endsWith(sep + ouName))
          throw new BadRequestError(
            `Organization path must end with its own name, preceded by separator "${sep}"`
          );
        matchingPath = path.slice(0, path.length - sep.length - ouName.length);
      }

      // What is left is the path of the organization this entry hangs from:
      // the parent for an organization, the department itself for anything
      // else. It has to be a path some organization actually holds — walking
      // the chain element by element was both more work and wrong past two
      // levels, since it compared an ancestor's name against its own
      // ancestors' path.
      // As the server: a path must be one an organization holds, whoever may read it
      const entries = (await this.server.ldap.system.search(
        {
          paged: false,
          scope: 'sub',
          filter: `(${this.pathAttr}=${escapeLdapFilter(matchingPath)})`,
          attributes: ['dn'],
        },
        this.settings.ldap_top_organization
      )) as SearchResult;
      if (!entries.searchEntries || entries.searchEntries.length === 0)
        throw new BadRequestError(
          `Invalid organization path ${path}: no organization holds "${matchingPath}"`
        );
    }
  }

  async isEmptyOrganization(dn: string): Promise<void> {
    // As the server: an organization still holding entries is not empty, whoever may read them
    const res = (await this.server.ldap.system.search({
      paged: false,
      filter: `(${this.settings.ldap_organization_link_attribute}=${escapeLdapFilter(dn)})`,
      attributes: ['dn'],
    })) as SearchResult;
    // A trashed entry keeps its link, but the search leaves the trash out, as
    // the console lists and trees do: otherwise the organization would look
    // empty and a refusal naming nothing visible would hold for the whole
    // retention. The entry is not lost: a restore accepts `{organization}` to
    // attach it elsewhere (and refuses an organization that does not exist)
    // when its original one is gone.
    if (res.searchEntries.length > 0)
      throw new ConflictError(`Organization ${dn} is not empty`);
    // The directory refuses to delete a non-leaf entry, with a code that
    // would answer 500
    let children: SearchResult;
    try {
      // As the server: a child the caller cannot read still holds the delete
      children = (await this.server.ldap.system.search(
        { paged: false, scope: 'one', sizeLimit: 1, attributes: ['dn'] },
        dn
      )) as SearchResult;
    } catch (err) {
      // No such entry: the delete answers that
      if (extractLdapCode(err) === 32) return;
      throw err;
    }
    if (children.searchEntries.length > 0)
      throw new ConflictError(
        `Organization ${dn} is not empty: it has sub-organizations or child entries`
      );
  }

  /**
   * Check if entry is an organisation
   * @param entry LDAP entry to check
   * @returns True if entry is an organisation, false otherwise
   */
  isOu(entry: AttributesList): boolean {
    return hasOrganizationClass(entry.objectClass, this.settings);
  }

  /**
   * Confine an organization write to an actual organization: the entry at
   * `dn` must exist, sit under `--ldap-top-organization`, and be an
   * organizational unit.
   *
   * Called after the operation is authorized, so the read reveals nothing a
   * refused caller could not already learn — the authorization layer turns a
   * denied caller away first, with the same answer whether the entry is there
   * or not. Without this, a principal granted the organization routes alone
   * (route-level authorization, no LDAP-level plugin confining the subtree)
   * could modify, delete or move any entry the directory holds, a user's
   * `userPassword` included.
   *
   * @throws NotFoundError when no organization sits at `dn`
   * @throws BadRequestError when the entry is not an organizational unit
   */
  private async assertStoredOrganization(dn: string): Promise<void> {
    const top = this.settings.ldap_top_organization;
    let entry: AttributesList | undefined;
    try {
      // As the server: the write was authorized first; this only reads to
      // confirm the target is an organization, not whether the caller may see it
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['objectClass'] },
        dn
      )) as SearchResult;
      entry = res.searchEntries[0];
    } catch {
      entry = undefined;
    }
    if (!entry || !top || !isDnInBranch(dn, top))
      throw new NotFoundError(`Organization ${dn} not found`);
    if (!hasOrganizationClass(entry.objectClass, this.settings))
      throw new BadRequestError(`${dn} is not an organizational unit`);
  }

  async getOrganisationTop(
    req?: Request
  ): Promise<AttributesList | AttributesList[]> {
    if (!this.settings.ldap_top_organization)
      throw new BadRequestError('No top organization configured');

    // Get default top organization, as the server: the hook below replaces
    // it with the branches the caller holds, and the top entry is not for
    // every caller to read by naming it.
    const top = await this.server.ldap.system.search(
      { paged: false, scope: 'base' },
      this.settings.ldap_top_organization
    );
    if ((top as SearchResult).searchEntries.length !== 1)
      throw new NotFoundError('Top organization not found');

    const org = (top as SearchResult).searchEntries[0];
    // Call hook to allow plugins (like authzPerBranch) to modify the result
    const [, result] = await this.hookBus.chain('getOrganisationTop', [
      req,
      org,
    ]);

    return result;
  }

  async getOrganisationByDn(
    dn: string,
    req?: Request
  ): Promise<AttributesList> {
    let org;
    try {
      org = await this.server.ldap.search(
        {
          paged: false,
          scope: 'base',
          filter: '(objectClass=organizationalUnit)',
        },
        dn,
        req
      );
    } catch (err) {
      // A base search of a DN that is not there fails with noSuchObject
      const code = extractLdapCode(err);
      if (code === 32) throw new NotFoundError(`Organization ${dn} not found`);
      if (code === 34) throw new BadRequestError(`${dn} is not a valid DN`);
      throw err;
    }
    if ((org as SearchResult).searchEntries.length !== 1)
      throw new NotFoundError(`Organization ${dn} not found`);
    return (org as SearchResult).searchEntries[0];
  }

  async getOrganisationSubnodes(
    dn: string,
    req?: Request
  ): Promise<AttributesList[]> {
    const result: AttributesList[] = [];
    const MAX_LINKED_ENTITIES = this.settings.ldap_organization_max_subnodes;

    // Check if objectClass filter is requested via query parameter
    const objectClassFilter = req?.query?.objectClass as string | undefined;

    // 1. Get direct sub-OUs (children organizational units)
    if (!objectClassFilter || objectClassFilter === 'organizationalUnit') {
      result.push(
        ...(await this.childOrganizations(
          dn,
          '(objectClass=organizationalUnit)',
          MAX_LINKED_ENTITIES,
          req
        ))
      );
    }

    // 2. Get linked entities (users and groups) - limited to MAX_LINKED_ENTITIES
    // Need to search from LDAP base, not just organization tree
    // (e.g., "dc=example,dc=com" from "ou=organizations,dc=example,dc=com")
    const topOrg = this.settings.ldap_top_organization;
    const baseDn = getParentDn(topOrg);
    let filter = `(${this.settings.ldap_organization_link_attribute}=${escapeLdapFilter(
      dn
    )})`;

    // Add objectClass filter if specified
    if (objectClassFilter) {
      filter = `(&${filter}(objectClass=${escapeLdapFilter(
        objectClassFilter
      )}))`;
    }

    this.server.logger.debug(
      `Searching for linked entities with filter: ${filter} in ${baseDn}`
    );
    result.push(
      ...(await this.linkedEntities(
        baseDn,
        filter,
        MAX_LINKED_ENTITIES,
        dn,
        req
      ))
    );

    return result;
  }

  /** Nodes already warned about, so a crowded tree says it once per node. */
  private sizeLimitWarned = new Set<string>();
  /** How many of them to remember. */
  private static readonly SIZE_LIMIT_WARNED_MAX = 500;

  /**
   * Say once per node what only the directory can fix.
   *
   * A console expanding a tree lists the same crowded node on every refresh,
   * and a warning per listing buries the rest of the log while saying
   * nothing new: the answer stays partial until someone raises the size
   * limit. The first listing carries the message, the others go to `debug`.
   *
   * The set is bounded, so a directory with thousands of crowded nodes
   * cannot grow it without end. Past the bound the message is written every
   * time — the loud side of the trade rather than the silent one.
   *
   * @param key node the message is about
   * @param message what to say
   */
  private warnSizeLimit(key: string, message: string): void {
    if (this.sizeLimitWarned.has(key)) {
      this.server.logger.debug(message);
      return;
    }
    if (this.sizeLimitWarned.size < LdapOrganizations.SIZE_LIMIT_WARNED_MAX)
      this.sizeLimitWarned.add(key);
    this.server.logger.warn(message);
  }

  /**
   * The last row of a partial list, saying that it is one.
   *
   * Every list this plugin cuts ends with the same shape, whichever limit
   * cut it; only the DN, the text and the counts differ. `total` is set
   * when the rest was counted — ldap-rest's own cap — and left out when the
   * directory refused to list it, since nothing counted it then.
   *
   * @param dn DN of the row, distinct per kind of list: one answer can carry
   *           two of them
   * @param label what the row reads as
   * @param displayed how many entries the list kept
   * @param total how many there were, when known
   */
  private static moreIndicator(
    dn: string,
    label: string,
    displayed: number,
    total?: number
  ): AttributesList {
    return {
      dn,
      cn: [label],
      objectClass: ['moreIndicator'],
      _isMoreIndicator: 'true',
      ...(total === undefined ? {} : { _totalCount: total.toString() }),
      _displayedCount: displayed.toString(),
    };
  }

  /**
   * The child organizations of a node, and what to do when the directory
   * will not list them all.
   *
   * Every failure used to be read as "no children" (#179): the node's own
   * children were searched without a limit, and a directory answering
   * `sizeLimitExceeded` rather than a long list left the endpoint returning
   * `200 []` with nothing above `debug` to say so. An empty tree is what a
   * console then draws for a branch holding a thousand organizations.
   *
   * Three outcomes, and only one of them is emptiness:
   *
   *  - `noSuchObject` (32): nothing is there. An empty answer is the truth.
   *  - `sizeLimitExceeded` (4): the answer was longer than the server's
   *    limit. Measured against OpenLDAP 2.5, the paged control does not lift
   *    it — `size.prtotal` bounds the whole search, so a paged walk ends on
   *    the same refusal. What does change the answer is asking for a bounded
   *    number: ldapts raises the refusal only when the request carried no
   *    `sizeLimit` of its own, so a second, bounded search comes back with
   *    entries where the first came back with an error. The answer then says
   *    it is partial, through the `moreIndicator` row the attached entries
   *    already use.
   *  - anything else is a failure, and answering `[]` to a failure is how a
   *    broken directory comes to look exactly like an empty one.
   *
   * The first search is paged for the directories where paging *is* what
   * lifts the limit: Active Directory answers an unpaged search with at most
   * `MaxPageSize` entries and expects the control for the rest.
   *
   * @param dn organization whose children are wanted
   * @param filter what those children have to match
   * @param cap how many to keep when the directory will not list them all
   * @param req incoming request, forwarded to the authorization hooks
   * @returns the children, followed by a `moreIndicator` row when the
   *          directory refused to list them all
   */
  private async childOrganizations(
    dn: string,
    filter: string,
    cap: number,
    req?: Request
  ): Promise<AttributesList[]> {
    try {
      const pages = (await this.server.ldap.search(
        { paged: true, scope: 'one', filter },
        dn,
        req
      )) as AsyncGenerator<SearchResult>;
      const children: AttributesList[] = [];
      // A paged search fails from the walk, not from the call above: the
      // generator reaches the directory on its first iteration. One try
      // covers both.
      for await (const page of pages) children.push(...page.searchEntries);
      this.server.logger.debug(`Found ${children.length} sub-OUs for ${dn}`);
      return children;
    } catch (err) {
      const code = extractLdapCode(err);
      if (code === 32) {
        this.server.logger.debug(`No sub-OUs for ${dn}: the node holds none`);
        return [];
      }
      if (code === 34) throw new BadRequestError(`${dn} is not a valid DN`);
      if (code !== 4) throw err;
    }

    // Refused for being too long. Ask again for a bounded number, which the
    // directory answers instead of refusing.
    const bounded = (await this.server.ldap.search(
      { paged: false, scope: 'one', filter, sizeLimit: cap + 1 },
      dn,
      req
    )) as SearchResult;
    const shown = bounded.searchEntries.slice(0, cap);
    // `warn`, not `debug`: the answer is incomplete, and the only fix is on
    // the directory. Nothing else in the response says so to an operator
    // reading logs — but once per node, not once per listing.
    this.warnSizeLimit(
      `children:${dn}`,
      `Organization ${dn} holds more child organizations than the directory ` +
        `will list in one answer, so ${shown.length} are returned and the ` +
        'rest are hidden. Raise the size limit for the account ldap-rest ' +
        'binds as (olcLimits, or olcSizeLimit) to list them all.'
    );
    return [
      ...shown,
      // Distinct from the row the attached entries add: one answer can
      // carry both, and two rows sharing a DN is not a list.
      LdapOrganizations.moreIndicator(
        `more-organizations-${dn}`,
        '... more organizations than the directory will list',
        shown.length
      ),
    ];
  }

  /**
   * The entries attached to an organization without being one.
   *
   * Capped at `cap`, with a `moreIndicator` row counting what was left out —
   * the behaviour this endpoint already had, plus the refusal the children
   * search just learned to survive: a directory that will not walk the whole
   * link filter is told about rather than turned into an empty list.
   *
   * @param baseDn branch the attached entries live in; the organization's
   *        own, for a caller who may not search it
   * @param filter what links them to the organization
   * @param cap how many to return
   * @param dn organization they are attached to, for the indicator's DN
   * @param req incoming request, forwarded to the authorization hooks
   * @returns the entries, followed by a `moreIndicator` row when some were
   *          left out
   */
  private async linkedEntities(
    baseDn: string,
    filter: string,
    cap: number,
    dn: string,
    req?: Request
  ): Promise<AttributesList[]> {
    const kept: AttributesList[] = [];
    let totalCount = 0;
    try {
      const subs = (await this.server.ldap.search(
        { paged: true, filter },
        baseDn,
        req
      )) as AsyncGenerator<SearchResult>;
      for await (const sub of subs) {
        totalCount += sub.searchEntries.length;
        const remaining = cap - kept.length;
        if (remaining > 0) kept.push(...sub.searchEntries.slice(0, remaining));
      }
    } catch (err) {
      // A caller held to branches below the base — judged by DN, or by the
      // bases of a token — may not search it: what they can be shown is
      // what is attached to the organization within its own branch.
      if (
        baseDn !== dn &&
        (isAuthzRefusal(err) || (err as HttpError)?.statusCode === 403)
      )
        return this.linkedEntities(dn, filter, cap, dn, req);
      const code = extractLdapCode(err);
      // `noSuchObject` is not answered with an empty list here, where it is
      // for the children. The base is not the caller's node but the branch
      // the deployment configured — the parent of `ldap_top_organization` —
      // and its absence is a configuration nobody can act on from an empty
      // answer. It keeps raising, as before this change.
      if (code !== 4) throw err;
      const bounded = (await this.server.ldap.search(
        { paged: false, filter, sizeLimit: cap + 1 },
        baseDn,
        req
      )) as SearchResult;
      this.warnSizeLimit(
        `linked:${dn}`,
        `More entries are attached to ${dn} than the directory will list in ` +
          'one answer. Raise the size limit for the account ldap-rest binds ' +
          'as (olcLimits, or olcSizeLimit) to count them all.'
      );
      const shown = bounded.searchEntries.slice(0, cap);
      return [
        ...shown,
        LdapOrganizations.moreIndicator(
          `more-${dn}`,
          '... more elements than the directory will list',
          shown.length
        ),
      ];
    }

    this.server.logger.debug(
      `Found ${totalCount} linked entities for ${dn}, returning ${kept.length}`
    );
    if (totalCount <= cap) return kept;
    return [
      ...kept,
      LdapOrganizations.moreIndicator(
        `more-${dn}`,
        `... ${totalCount - cap} more ${totalCount - cap === 1 ? 'element' : 'elements'}`,
        cap,
        totalCount
      ),
    ];
  }

  async addOrganization(
    dn: string,
    entry: AttributesList,
    req?: Request
  ): Promise<boolean> {
    applyFixedDefaults(this.schema, entry);
    // Before the checks reading the directory: a pointer leading nowhere is
    // not for a caller who may not create here
    await this.server.ldap.authorize('ldapaddrequest', [dn, entry, req]);
    // Out of the tree, no other route could change, move or delete it
    const top = this.settings.ldap_top_organization;
    if (top && !isDnInBranch(getParentDn(dn), top))
      throw new BadRequestError(
        'An organization cannot be created out of the organization tree'
      );
    entry = await this.validator().validateNew(entry);
    // Hooks will validate the organization link and path
    return await this.server.ldap.add(dn, entry, req);
  }

  async modifyOrganization(
    dn: string,
    changes: ModifyRequest,
    req?: Request
  ): Promise<boolean> {
    // Authorize first, so a refused caller is turned away before the entry
    // is read, then confine the write to an actual organization.
    await this.server.ldap.authorize('ldapmodifyrequest', [
      dn,
      changes,
      this.opNumber(),
      req,
    ]);
    await this.assertStoredOrganization(dn);
    await this.validator().validateChanges(changes);
    // Hooks will validate any changes to organization link and path
    return await this.server.ldap.modify(dn, changes, req);
  }

  /** The schema's rules; the pointer lookups run as the server */
  private validator(): EntityValidator {
    return new EntityValidator(this.schema, {
      entryExists: dn => this.entryExists(dn),
      loadedPlugins: this.server.loadedPlugins,
      singularName: 'organization',
    });
  }

  /**
   * Tell whether a DN names an existing entry.
   *
   * @param dn DN to look up
   * @returns true when the directory holds it
   */
  private async entryExists(dn: string): Promise<boolean> {
    try {
      // As the server: a DN value must name an entry, whoever may read it
      const result = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['dn'] },
        dn
      )) as SearchResult;
      return result.searchEntries.length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Move an organization to a different parent organization
   * Uses LDAP modifyDN to change the DN hierarchy
   */
  async moveOrganization(
    dn: string,
    targetOrgDn: string,
    req?: Request
  ): Promise<{ newDn: string } & FollowReport> {
    // The destination is a DN the client wrote: it is written as sent into
    // the new DN, so it is held to the grammar the flat creation paths hold
    // theirs to before anything is built from it
    assertRfc4514Escapes(targetOrgDn, 'targetOrgDn');
    // Extract the RDN (relative DN) from the source DN
    // e.g., "ou=IT,ou=Departments,dc=example,dc=com" -> "ou=IT"
    const rdn = getRdn(dn);

    // Construct the new DN
    const newDn = `${rdn},${targetOrgDn}`;

    // What the server holds in place, refused whoever asks
    const top = this.settings.ldap_top_organization;
    if (top && normalizeDn(dn) === normalizeDn(top))
      throw new BadRequestError('The top organization cannot be moved');
    const transit = String(this.config.authz_transit_branch ?? '').trim();
    if (transit && normalizeDn(dn) === normalizeDn(transit))
      throw new BadRequestError('The transit branch cannot be moved');
    if (transit && isDnInBranch(targetOrgDn, transit))
      throw new BadRequestError(
        'An organization cannot be moved into the transit branch'
      );
    // Out of the tree, it is no organization any more: the entries attached
    // to it would point at an entry with no path, which none can follow
    if (top && !isDnInBranch(targetOrgDn, top))
      throw new BadRequestError(
        'An organization cannot be moved out of the organization tree'
      );

    // Judged before either organization is read, as the server: whether they
    // are there is not for a caller who may not move one there
    await this.server.ldap.authorize('ldaprenamerequest', [dn, newDn, req]);

    // Validate that target organization exists.
    // ldap.search throws on NoSuchObject; treat both that and an empty
    // result set as "not found" (404).
    let targetOrg: SearchResult;
    try {
      // As the server: the move was judged first (authorize), this only shapes the answer
      targetOrg = (await this.server.ldap.system.search(
        { paged: false, scope: 'base' },
        targetOrgDn
      )) as SearchResult;
    } catch (err) {
      throw new NotFoundError(
        `Target organization ${targetOrgDn} not found: ` +
          `${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!targetOrg.searchEntries || targetOrg.searchEntries.length === 0) {
      throw new NotFoundError(`Target organization ${targetOrgDn} not found`);
    }
    if (!this.isOu(targetOrg.searchEntries[0])) {
      throw new BadRequestError(
        `Target ${targetOrgDn} is not an organizational unit`
      );
    }

    // Verify the organization to move exists. Gone, and standing under the
    // target already, it was moved: the same request finishes the update
    let sourceOrg: SearchResult | undefined;
    try {
      // As the server: the move was judged first (authorize), this only shapes the answer
      sourceOrg = (await this.server.ldap.system.search(
        { paged: false, scope: 'base' },
        dn
      )) as SearchResult;
    } catch (err) {
      if (extractLdapCode(err) !== 32)
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        throw new NotFoundError(`Source organization not found: ${err}`);
    }
    // The entry being moved must itself be an organization in the tree, not
    // an arbitrary entry this route was pointed at. An out-of-tree source
    // answers like a missing one.
    if (!top || !isDnInBranch(dn, top)) {
      throw new NotFoundError(`Source organization ${dn} not found`);
    }
    if (!sourceOrg?.searchEntries?.length) {
      if (!(await this.isMovedOrganization(newDn)))
        throw new NotFoundError(`Source organization not found: ${dn}`);
      return {
        newDn,
        ...(await this.follower().followMove(dn, newDn, changeContext(req))),
      };
    }
    if (!this.isOu(sourceOrg.searchEntries[0])) {
      throw new BadRequestError(`${dn} is not an organizational unit`);
    }

    // Prevent moving to itself or creating circular references
    if (newDn === dn) {
      throw new BadRequestError(
        'Cannot move organization to its current location'
      );
    }
    // Reject moving into self or any descendant (case-insensitive DN compare)
    if (
      targetOrgDn.toLowerCase() === dn.toLowerCase() ||
      isChildOf(targetOrgDn, dn)
    ) {
      throw new BadRequestError(
        'Cannot move organization into itself or its descendant'
      );
    }

    const sync = this.follower();
    // Before the rename: refused after it, the link of an entry would stay on
    // a DN that no longer exists
    const rules = this.server.loadedPlugins['ldapEnterpriseRules'] as
      LdapEnterpriseRules | undefined;
    await rules?.checkOrganizationMove(dn, newDn);

    // Perform the LDAP modifyDN operation, then follow it
    let report: FollowReport;
    try {
      report = await sync.moveAndFollow(
        dn,
        newDn,
        () => this.server.ldap.rename(dn, newDn, req),
        changeContext(req)
      );
      this.logger.info(`Moved organization from ${dn} to ${newDn}`);
    } catch (err) {
      if (err instanceof HttpError || isAuthzRefusal(err)) throw err;
      throw new Error(`Failed to move organization: ${String(err)}`, {
        cause: err,
      });
    }

    return { newDn, ...report };
  }

  /**
   * What brings the entries naming a moved organization to its new DN: a
   * move answered without it would leave them on a DN that no longer exists
   */
  private follower(): LdapDepartmentSync {
    const sync = this.server.loadedPlugins['ldapDepartmentSync'] as
      LdapDepartmentSync | undefined;
    if (!sync)
      throw new ServiceUnavailableError(
        'Organizations cannot be moved: core/ldap/departmentSync is not loaded'
      );
    return sync;
  }

  /** Whether `dn` holds an organization of the tree, as the server reads it */
  private async isMovedOrganization(dn: string): Promise<boolean> {
    try {
      // As the server: the move was judged first (authorize), this only shapes the answer
      const found = (await this.server.ldap.system.search(
        { paged: false, scope: 'base' },
        dn
      )) as SearchResult;
      const entry = found.searchEntries?.[0];
      return entry !== undefined && this.isOu(entry);
    } catch {
      return false;
    }
  }

  async deleteOrganization(dn: string, req?: Request): Promise<boolean> {
    // Authorize first, so a refused caller is turned away before the type is
    // read; `ldap.delete` judges it again, harmlessly. Then confine the
    // delete to an actual organization.
    await this.server.ldap.authorize('ldapdeleterequest', [dn, req]);
    await this.assertStoredOrganization(dn);
    // Hook will check that organization is empty before deletion
    try {
      return await this.server.ldap.delete(dn, req);
    } catch (err) {
      if (extractLdapCode(err) === 32)
        throw new NotFoundError(`Organization ${dn} not found`);
      throw err;
    }
  }

  /**
   * The same two searches as `getOrganisationSubnodes`, narrowed by a query.
   *
   * Both go through the helpers that classify a failure rather than reading
   * every one of them as emptiness (#179), and both carry the request the
   * authorization plugins judge them by. The
   * attached entries are capped like the other endpoint's, since an answer
   * the directory refuses to finish is what this is about.
   *
   * @param dn organization to search under
   * @param query what to look for in a name, a description or an identity
   * @param req incoming request, forwarded to the authorization hooks
   * @returns matching organizations then matching attached entries
   */
  async searchOrganisationSubnodes(
    dn: string,
    query: string,
    req?: Request
  ): Promise<AttributesList[]> {
    const result: AttributesList[] = [];
    const cap = this.settings.ldap_organization_max_subnodes;

    // Search for sub-OUs matching the query
    const named = await this.visibleSearchFilter(query, ['ou', 'description']);
    if (named)
      result.push(
        ...(await this.childOrganizations(
          dn,
          `(&(objectClass=organizationalUnit)${named})`,
          cap,
          req
        ))
      );

    // Search for linked entities (users and groups) matching the query
    const topOrg = this.settings.ldap_top_organization;
    const baseDn = getParentDn(topOrg);
    const escapedDn = escapeLdapFilter(dn);
    const displayName = this.config.display_name_attribute || 'displayName';
    const identified = await this.visibleSearchFilter(query, [
      'uid',
      'cn',
      'mail',
      'sn',
      'givenName',
      displayName,
    ]);
    if (!identified) return result;
    const filter = `(&(${this.settings.ldap_organization_link_attribute}=${escapedDn})${identified})`;
    this.server.logger.debug(
      `Searching for linked entities with filter: ${filter} in ${baseDn}`
    );
    result.push(...(await this.linkedEntities(baseDn, filter, cap, dn, req)));

    return result;
  }

  /**
   * The organizations of a whole subtree that match a query.
   *
   * `searchOrganisationSubnodes` looks one level down, which is no help when
   * the tree is a top organization, one country node and a thousand
   * departments below it: a department picker needs the match wherever it
   * sits. The search runs with scope `sub`, so `dn` itself is a candidate
   * too, and the path attribute is matched next to the name so that a query
   * written as a path finds its department.
   *
   * The answer is bounded like the children listing is, and read the same
   * way. The search first goes out without a `sizeLimit`: ldapts swallows a
   * `sizeLimitExceeded` from a request that carried one, so a bounded first
   * attempt would let a directory whose own limit sits below the cap answer
   * a partial list that passes for whole. Unbounded, the refusal raises
   * (code 4), and only then is a bounded search sent, whose answer is
   * partial by construction. When the directory does list everything, the
   * cap is ldap-rest's own, and the rest is counted.
   *
   * The two cuts end the list with different rows, because they call for
   * different fixes: a narrower query for the cap, the size limit of the
   * bind account for the refusal.
   *
   * @param dn organization to search under, itself included
   * @param query what to look for in a name, a description or a path
   * @param req incoming request, forwarded to the authorization hooks
   * @returns the matching organizations, followed by a `moreIndicator` row
   *          when some were left out
   */
  async searchOrganisationTree(
    dn: string,
    query: string,
    req?: Request
  ): Promise<AttributesList[]> {
    const cap = this.settings.ldap_organization_max_subnodes;
    const matching = await this.visibleSearchFilter(query, [
      'ou',
      'description',
      ...(this.pathAttr ? [this.pathAttr] : []),
    ]);
    if (!matching) return [];
    const filter = `(&(objectClass=organizationalUnit)${matching})`;

    // Only `cap` entries are kept; the rest of a broad match is counted, not
    // held, as `linkedEntities` does.
    const kept: AttributesList[] = [];
    let total = 0;
    try {
      const pages = (await this.server.ldap.search(
        { paged: true, scope: 'sub', filter },
        dn,
        req
      )) as AsyncGenerator<SearchResult>;
      // As for the children, the refusal comes from the walk.
      for await (const page of pages) {
        total += page.searchEntries.length;
        const remaining = cap - kept.length;
        if (remaining > 0) kept.push(...page.searchEntries.slice(0, remaining));
      }
    } catch (err) {
      const code = extractLdapCode(err);
      if (code === 32) {
        this.server.logger.debug(`No organizations under ${dn}: no such node`);
        return [];
      }
      if (code === 34) throw new BadRequestError(`${dn} is not a valid DN`);
      if (code !== 4) throw err;

      const bounded = (await this.server.ldap.search(
        { paged: false, scope: 'sub', filter, sizeLimit: cap + 1 },
        dn,
        req
      )) as SearchResult;
      const shown = bounded.searchEntries.slice(0, cap);
      this.warnSizeLimit(
        `search:${dn}`,
        `A search under ${dn} matched more organizations than the directory ` +
          `will list in one answer, so ${shown.length} are returned and the ` +
          'rest are hidden. Raise the size limit for the account ldap-rest ' +
          'binds as (olcLimits, or olcSizeLimit) to search them all.'
      );
      return [
        ...shown,
        LdapOrganizations.moreIndicator(
          `more-organizations-${dn}`,
          '... more organizations than the directory will list',
          shown.length
        ),
      ];
    }

    if (total <= cap) return kept;
    const rest = total - cap;
    return [
      ...kept,
      LdapOrganizations.moreIndicator(
        `more-organizations-${dn}`,
        `... ${rest} more ${rest === 1 ? 'organization' : 'organizations'}, ` +
          'narrow the search',
        cap,
        total
      ),
    ];
  }

  /**
   * Provide configuration for config API
   */
  getConfigApiData(): Record<string, unknown> {
    const apiPrefix = this.config.api_prefix || '/api';

    // Where a static plugin serves the file, whatever its name
    const schemaUrl = this.settings.organization_schema
      ? staticSchemaUrl(this.server, this.settings.organization_schema)
      : undefined;

    return {
      enabled: true,
      topOrganization: this.settings.ldap_top_organization,
      organizationClass: this.settings.ldap_organization_class,
      linkAttribute: this.linkAttr || '',
      pathAttribute: this.pathAttr || '',
      pathSeparator: this.settings.ldap_organization_path_separator,
      maxSubnodes: this.settings.ldap_organization_max_subnodes,
      schema: this.schema,
      schemaUrl,
      endpoints: {
        getTop: `${apiPrefix}/v1/ldap/organizations/top`,
        get: `${apiPrefix}/v1/ldap/organizations/:dn`,
        getSubnodes: `${apiPrefix}/v1/ldap/organizations/:dn/subnodes`,
        searchSubnodes: `${apiPrefix}/v1/ldap/organizations/:dn/subnodes/search`,
        search: `${apiPrefix}/v1/ldap/organizations/:dn/search`,
        create: `${apiPrefix}/v1/ldap/organizations`,
        update: `${apiPrefix}/v1/ldap/organizations/:dn`,
        move: `${apiPrefix}/v1/ldap/organizations/:dn/move`,
        delete: `${apiPrefix}/v1/ldap/organizations/:dn`,
      },
    };
  }
}
