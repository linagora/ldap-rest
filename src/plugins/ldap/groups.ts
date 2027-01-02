/**
 * @module plugins/ldap/groups
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * Plugin to manage groups into LDAP server
 * - add/delete groups
 * - add/delete members of groups
 * - detect user deletion to remove them from groups (hook)
 */
import { Type } from '@sinclair/typebox';
import type { Express, Request, Response } from 'express';

import DmPlugin, { defineRoute, type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import type { OptionSet } from '../../config/options.js';
import type { Hooks } from '../../hooks.js';
import type ldapActions from '../../lib/ldapActions.js';
import type {
  AttributesList,
  AttributeValue,
  LdapList,
  ModifyRequest,
  SearchResult,
} from '../../lib/ldapActions.js';
import { assertModifyRequest } from '../../lib/ldapActions.js';
import {
  jsonBody,
  ok,
  tryMethod,
  wantJson,
  WriteResponse,
} from '../../lib/expressFormatedResponses.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import { listLimited, listedIds } from '../../lib/limitedList.js';
import {
  renameWithReferences,
  sendRenameOutcome,
  type ReferenceRewriter,
} from '../../lib/renameCascade.js';
import { loadEntitySchema } from '../../lib/schemaFile.js';
import { staticSchemaUrl } from '../../lib/staticFiles.js';
import {
  TRANSIT_NOTE_MAX_LENGTH,
  transitAddressChanges,
  type TransitAddressRequest,
} from '../../lib/authz/transit.js';
import {
  assertedRdnValue,
  escapeDnValue,
  escapeLdapFilter,
  getParentDn,
  getRdn,
  assertRfc4514Escapes,
  isDnInBranch,
  isDnSyntax,
  isDummyMemberDn,
  namesByDn,
  normalizeDn,
  movedToTrash,
  organizationLink,
  parseDn,
  substringSearchFilter,
  validateDnValue,
} from '../../lib/utils.js';
import {
  BadRequestError,
  ConflictError,
  HttpError,
  isAuthzRefusal,
  NotFoundError,
  UnprocessableEntityError,
} from '../../lib/errors.js';
import type { Schema } from '../../config/schema.js';
import {
  assertClientMaySet,
  modifiedAttributeNames,
  toDirectoryEntry,
} from '../../config/schema.js';
import {
  applyFixedDefaults,
  EntityValidator,
} from '../../lib/entitySchema/validator.js';

export interface postAdd {
  cn?: string;
  [key: string]: AttributeValue | undefined;
}
export type postModify = ModifyRequest;

/**
 * Shared OpenAPI schemas surfaced by this plugin. Picked up by
 * scripts/generate-openapi.ts and merged into `components.schemas`.
 *
 * @openapi-component
 * Group:
 *   type: object
 *   description: An LDAP group entry (groupOfNames / groupOfUniqueNames).
 *   required: [dn, cn]
 *   properties:
 *     dn:
 *       type: string
 *       description: Fully-qualified distinguished name of the entry.
 *       example: cn=admins,ou=groups,dc=example,dc=com
 *     cn:
 *       type: string
 *       description: Common name (RDN attribute) of the group.
 *       example: admins
 *     description:
 *       type: string
 *       example: Server administrators
 *     member:
 *       type: array
 *       items: { type: string }
 *       description: DNs of the group's members.
 *       example:
 *         - uid=alice,ou=users,dc=example,dc=com
 *         - uid=bob,ou=users,dc=example,dc=com
 * GroupCreate:
 *   type: object
 *   required: [cn]
 *   properties:
 *     cn:
 *       type: string
 *       description: Common name of the new group.
 *     description:
 *       type: string
 *     member:
 *       type: array
 *       items: { type: string }
 *       description: Initial members (DNs).
 *   example:
 *     cn: admins
 *     description: Server administrators
 *     member:
 *       - uid=alice,ou=users,dc=example,dc=com
 * GroupModify:
 *   type: object
 *   description: |
 *     Partial update. Each provided attribute is replaced wholesale. Use
 *     the dedicated `/members` endpoints to add/remove members one at a
 *     time without supplying the full list.
 *   properties:
 *     description: { type: string }
 *     member:
 *       type: array
 *       items: { type: string }
 *   example:
 *     description: Updated description
 * Error:
 *   type: object
 *   required: [error]
 *   properties:
 *     error:
 *       type: string
 *       description: What was refused, in English.
 *     code:
 *       type: string
 *       description: |
 *         For a client to explain the refusal in its own words, when there
 *         is one: `unique` (a value already used), `mailDomain` (an address
 *         outside the authorised mail domains), `forbidden` (the caller may
 *         not act on this branch), `ruleGroupMembers` (the members of a rule
 *         group are the server's to compute), `invalidRule` (a membership
 *         rule refused), `ruleMatchesNone` (a rule selecting no account for
 *         a group that cannot be empty), `readOnly` (an attribute the schema
 *         declares read-only), `generated` (an attribute the server
 *         computes), `invalidState` (an account created in a state the
 *         schema does not declare), `referenced` (an entry another one still
 *         points to, under `referentialIntegrity: restrict`), `missingTarget`
 *         (a restored entry whose restricted link names an entry gone while
 *         it was in the trash). Absent for any other refusal, which
 *         only `error` describes. The Twake groups API answers its own codes
 *         (`INVALID_INPUT`, `REFUSED`…).
 *     attribute:
 *       type: string
 *       description: |
 *         The attribute refused, for `unique`, `mailDomain`,
 *         `ruleGroupMembers`, `invalidRule`, `readOnly`, `generated`,
 *         `invalidState`, `referenced` and `missingTarget`, as the schema
 *         names it.
 *     value:
 *       type: string
 *       description: |
 *         The value refused, for `unique`, `mailDomain`, `invalidRule` and
 *         `missingTarget`, and for `invalidState` when it is a single value.
 *     trashId:
 *       type: string
 *       description: |
 *         For `unique`, when the value is held by an entry in the trash
 *         that the caller may restore or purge: its id in the trash API.
 *     domains:
 *       type: array
 *       items: { type: string }
 *       description: The authorised mail domains, for `mailDomain`.
 *     condition:
 *       type: integer
 *       description: |
 *         The condition of the rule at fault, counted from 1, for
 *         `invalidRule`.
 *     field:
 *       type: string
 *       description: |
 *         The field of the condition at fault (`organization`, `state`…),
 *         or `include` / `exclude`, for `invalidRule`.
 *   example:
 *     error: 'entity: "value" is already used (attribute must be unique)'
 *     code: unique
 *     attribute: attribute
 *     value: value
 */
export const GroupsQuery = Type.Object({
  ids: Type.Optional(Type.String()),
  match: Type.Optional(Type.String()),
  attribute: Type.Optional(Type.String()),
  attributes: Type.Optional(Type.String()),
  limit: Type.Optional(
    Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
  ),
});

export const GroupParams = Type.Object({ cn: Type.String({ minLength: 1 }) });

export const GroupMemberParams = Type.Object({
  cn: Type.String({ minLength: 1 }),
  member: Type.String({ minLength: 1 }),
});

export const GroupMembersBody = Type.Object({
  member: Type.Union([Type.String(), Type.Array(Type.String())]),
});

export const GroupMoveBody = Type.Object({
  targetOrgDn: Type.String(),
  transitTarget: Type.Optional(Type.String()),
  transitNote: Type.Optional(
    Type.String({ maxLength: TRANSIT_NOTE_MAX_LENGTH })
  ),
});

// `newId` as for every flat entity; `newCn`, its former name, still taken
export const GroupRenameBody = Type.Object({
  newId: Type.Optional(Type.String()),
  newCn: Type.Optional(Type.String()),
});

import {
  groupsOptions,
  groupsOptionsOf,
  organizationOptionsOf,
  type GroupsOptions,
  type OrganizationOptions,
} from './ldap.options.js';

export default class LdapGroups extends DmPlugin {
  static optionDefinitions: OptionSet = groupsOptions;

  name = 'ldapGroups';
  roles: Role[] = ['api', 'configurable'] as const;
  base?: string;
  ldap: ldapActions;
  cn: string;
  schema?: Schema;

  private get groupSettings(): GroupsOptions {
    return groupsOptionsOf(this.config);
  }

  private get orgSettings(): OrganizationOptions {
    return organizationOptionsOf(this.config);
  }

  constructor(server: DM) {
    super(server);
    this.ldap = server.ldap;
    this.base = this.groupSettings.ldap_group_base;
    this.cn = this.groupSettings.ldap_groups_main_attribute;
    if (!this.base) {
      this.base = this.config.ldap_base;
      this.logger.warn(`LDAP group base is not defined, using "${this.base}"`);
    }
    if (!this.base) {
      throw new Error('LDAP base is not defined, please set --ldap-group-base');
    }
    // Not on the fallback: groups would then be declared for the whole
    // directory, and any entry outside the other bases given their classes.
    if (this.groupSettings.ldap_group_base)
      server.ldap.declareObjectClasses(
        this.base,
        this.groupSettings.group_class
      );
  }

  async init(): Promise<void> {
    const file = this.groupSettings.group_schema;
    if (file)
      this.schema = await loadEntitySchema(this, file, 'group', schema =>
        this.adaptSchema(schema)
      );
  }

  /**
   * The loaded group schema, before it is used: a subclass declares there
   * the attributes it writes.
   */
  protected adaptSchema(schema: Schema): Schema {
    return schema;
  }

  /**
   * Remove deleted entries from groups once the delete has landed: a delete
   * refused, failed or turned into something else by another plugin leaves
   * the memberships alone — except a move into the trash, which frees the DN
   * all the same.
   */
  hooks: Hooks = {
    ldapdeletedone: async (dn: string | string[]) => {
      const dns = Array.isArray(dn) ? dn : [dn];
      this.logger.debug(
        `User deletion detected, removing from groups: ${dns.join(', ')}`
      );
      await Promise.all(
        dns.map(entry => this.deleteMemberFromAll(entry))
      ).catch(err => {
        this.logger.error('Failed to process user deletion in groups:', err);
      });
    },

    ldaprenamedone: async (oldDn, newDn) => {
      if (!movedToTrash(this.config.trash_base, oldDn, newDn)) return;
      // The trash DN too: the refint overlay renames the members to it on
      // its own, after the move has answered, before or after this runs.
      // Left there, a restore would bring them back with the entry.
      await this.deleteMemberFromAll(oldDn, newDn).catch(err => {
        this.logger.error(
          'Failed to process a move to the trash in groups:',
          err
        );
      });
    },
  };

  /**
   * API routes
   */

  api(app: Express): void {
    /**
     * @openapi
     * summary: List groups
     * description: |
     *   Returns every group under the configured group base. The optional
     *   `match` query is matched against the attributes named by
     *   `attribute`, as a substring — the same semantics as the flat entity
     *   lists. Without `attribute` it is either a raw LDAP filter (when it
     *   contains `=`) or an exact value of the RDN attribute.
     *
     *   `ids` and `limit` work as on the flat lists: `ids` reads several
     *   groups by RDN value, and with `limit` at most that many come back,
     *   `X-Result-Truncated: true` saying others were left out. Without
     *   `limit`, a directory whose size limit is below the number of
     *   matches makes it a `422`.
     * parameters:
     *   - in: query
     *     name: ids
     *     schema: { type: string }
     *     description: |
     *       Comma-separated RDN values (`cn`) to read, each matched exactly,
     *       at most 200, combined with `match` when both are given. Empty
     *       names nothing: the answer is `{}`.
     *     example: admins,editors
     *   - in: query
     *     name: match
     *     schema: { type: string }
     *     description: Substring to look for, LDAP filter, or exact value.
     *     example: admin
     *   - in: query
     *     name: attribute
     *     schema: { type: string }
     *     description: |
     *       LDAP attribute name to match `match` against, as a substring.
     *       Several may be given, separated by commas; a group matching any
     *       of them is returned. Each name must be indexed for a substring
     *       search, or the directory scans the branch.
     *     example: cn,mail
     *   - in: query
     *     name: attributes
     *     schema: { type: string }
     *     description: Comma-separated list of attributes to return.
     *     example: cn,description,member
     *   - in: query
     *     name: limit
     *     schema: { type: integer, minimum: 1 }
     *     description: |
     *       Return at most this many groups, counted among those the caller
     *       may read. When more match, the response carries
     *       `X-Result-Truncated: true`, as it does when the directory
     *       refused to list every match.
     *     example: 6
     * responses:
     *   '200':
     *     description: Group list.
     *     headers:
     *       X-Result-Truncated:
     *         description: |
     *           `true` when `limit` was given and the answer may not hold
     *           every match. Absent otherwise.
     *         schema: { type: string, enum: ['true'] }
     *     content:
     *       application/json:
     *         schema:
     *           type: array
     *           items: { $ref: '#/components/schemas/Group' }
     *         example:
     *           - dn: cn=admins,ou=groups,dc=example,dc=com
     *             cn: admins
     *             description: Server administrators
     *             member:
     *               - uid=alice,ou=users,dc=example,dc=com
     *           - dn: cn=editors,ou=groups,dc=example,dc=com
     *             cn: editors
     *             description: Content editors
     *             member: []
     *   '400':
     *     description: |
     *       Invalid `match` query, `match` or `attribute` tests an
     *       attribute the listing never returns, `limit` is not a positive
     *       integer, or `ids` names more than 200 groups.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '422':
     *     description: |
     *       No `limit` was given and more groups match than the directory
     *       will list in one answer (LDAP `sizeLimitExceeded`).
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '503':
     *     description: |
     *       `match` names attributes, or `attributes` was given, and the
     *       directory schema, needed to tell whether one is hidden, could
     *       not be read.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // List groups
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/ldap/groups`,
      query: GroupsQuery,
      handler: async ({ req, res, query }) => {
        const args: { filter?: string; attributes?: string[] } = {};
        if (query.match) {
          if (query.attribute) {
            // The client named what it is searching in, so search in it — as
            // a substring, as the flat lists do. Building the filter on the
            // RDN attribute whatever was asked answered "no entry matches"
            // to every search by mail address the console sends.
            args.filter = substringSearchFilter(query.match, query.attribute);
            await this.checkClientFilter(args.filter);
          } else if (/=/.test(query.match)) {
            // Custom filter syntax - validate strictly to prevent LDAP injection
            // A client asks for `(member=<DN>)`, and a DN holds `.`, `@` and
            // `'`. `\` stays refused: it escapes in a filter. The allowed set
            // is in docs/usage/plugins/ldap/groups.md.
            if (!/^[\w*=()&|, .@'-]+$/.test(query.match)) {
              throw new BadRequestError(
                'Invalid match query: contains forbidden characters'
              );
            }
            // Use as-is (backward compatibility for advanced queries)
            args.filter = query.match;
            await this.checkClientFilter(args.filter);
          } else {
            // Simple value - escape to prevent LDAP injection
            const escapedMatch = escapeLdapFilter(query.match);
            args.filter = `(${this.cn}=${escapedMatch})`;
          }
        }
        if (query.ids !== undefined) {
          const ids = listedIds(query.ids);
          // Nothing named, nothing read: not the whole branch
          if (ids.length === 0) return ok(res, {});
          const clauses = ids.map(id => `(${this.cn}=${escapeLdapFilter(id)})`);
          const byId =
            clauses.length === 1 ? clauses[0] : `(|${clauses.join('')})`;
          args.filter = args.filter ? `(&${byId}${args.filter})` : byId;
        }
        if (query.attributes) args.attributes = query.attributes.split(',');
        await this.readHiddenTypes(Boolean(query.attributes));
        const limit = query.limit;
        let listed: { entries: LdapList; truncated: boolean };
        try {
          listed = await this.listGroupsLimited({ ...args, limit, req });
        } catch (err) {
          // The directory's refusal to list that many, which the caller can
          // do something about. With `limit`, the listing answers it itself.
          if (limit !== undefined || extractLdapCode(err) !== 4) throw err;
          throw new UnprocessableEntityError(
            "Too many groups to list at once: the directory's size limit " +
              'was exceeded. Narrow the search, or pass `limit`.'
          );
        }
        if (listed.truncated) res.set('X-Result-Truncated', 'true');
        return ok(res, this.hideNeverReturn(listed.entries));
      },
    });

    /**
     * @openapi
     * summary: Get group by CN
     * description: |
     *   The `:cn` segment may be either the group's RDN value (e.g.
     *   `admins`) or its full DN. Returns the raw LDAP entry.
     * responses:
     *   '200':
     *     description: Group entry.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Group' }
     *         example:
     *           dn: cn=admins,ou=groups,dc=example,dc=com
     *           cn: admins
     *           description: Server administrators
     *           member:
     *             - uid=alice,ou=users,dc=example,dc=com
     *   '404':
     *     description: Group not found.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Get group by cn or DN
    defineRoute(app, {
      method: 'get',
      path: `${this.config.api_prefix}/v1/ldap/groups/:cn`,
      params: GroupParams,
      handler: async ({ req, res }) => this.apiGet(req, res),
    });

    /**
     * @openapi
     * summary: Create group
     * requestBody:
     *   required: true
     *   content:
     *     application/json:
     *       schema: { $ref: '#/components/schemas/GroupCreate' }
     * responses:
     *   '200':
     *     description: Group created.
     *     content:
     *       application/json:
     *         example: { success: true }
     *   '400':
     *     description: Validation error.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Add group
    defineRoute(app, {
      method: 'post',
      path: `${this.config.api_prefix}/v1/ldap/groups`,
      responses: { 200: WriteResponse },
      handler: async ({ req, res }) => this.apiAdd(req, res, this.cn),
    });

    /**
     * @openapi
     * summary: Delete group
     * responses:
     *   '200':
     *     description: Group deleted.
     *     content:
     *       application/json:
     *         example: { success: true }
     *   '404':
     *     description: Group not found.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Delete group
    defineRoute(app, {
      method: 'delete',
      path: `${this.config.api_prefix}/v1/ldap/groups/:cn`,
      responses: { 200: WriteResponse },
      params: GroupParams,
      handler: async ({ req, res }) => this.apiDelete(req, res),
    });

    /**
     * @openapi
     * summary: Modify group
     * requestBody:
     *   required: true
     *   content:
     *     application/json:
     *       schema: { $ref: '#/components/schemas/GroupModify' }
     * responses:
     *   '200':
     *     description: Group updated.
     *     content:
     *       application/json:
     *         example: { success: true }
     *   '404':
     *     description: Group not found.
     */
    // Modify group
    defineRoute(app, {
      method: 'put',
      path: `${this.config.api_prefix}/v1/ldap/groups/:cn`,
      responses: { 200: WriteResponse },
      params: GroupParams,
      handler: async ({ req, res }) => this.apiModify(req, res),
    });

    /**
     * @openapi
     * summary: Add members to group
     * requestBody:
     *   required: true
     *   content:
     *     application/json:
     *       schema:
     *         type: object
     *         required: [member]
     *         properties:
     *           member:
     *             oneOf:
     *               - type: string
     *               - type: array
     *                 items: { type: string }
     *             description: One DN or a list of DNs to add.
     *       example:
     *         member:
     *           - uid=carol,ou=users,dc=example,dc=com
     *           - uid=dave,ou=users,dc=example,dc=com
     * responses:
     *   '200':
     *     description: Members added.
     *     content:
     *       application/json:
     *         example: { success: true }
     *   '400':
     *     description: A member does not exist or is not a DN; none is added.
     */
    // Add member to group
    defineRoute(app, {
      method: 'post',
      path: `${this.config.api_prefix}/v1/ldap/groups/:cn/members`,
      responses: { 200: WriteResponse },
      params: GroupParams,
      body: GroupMembersBody,
      handler: async ({ req, params, res, body }) => {
        const cn = params.cn;
        const dn = this.routeGroupDn(cn);
        const members = Array.isArray(body.member)
          ? body.member
          : [body.member];
        await this.judgedGroup(dn, () =>
          this.ldap.authorize('ldapmodifyrequest', [
            dn,
            { add: { member: members } },
            this.opNumber(),
            req,
          ])
        );
        await tryMethod(res, this.addMember.bind(this), cn, body.member, req);
      },
    });

    /**
     * @openapi
     * summary: Remove member from group
     * description: |
     *   `:member` is the URL-encoded DN of the member to remove.
     * responses:
     *   '200':
     *     description: Member removed.
     *     content:
     *       application/json:
     *         example: { success: true }
     *   '400':
     *     description: The member is the placeholder (`--group-dummy-user`), which cannot be removed.
     *   '404':
     *     description: Group or member not found.
     *   '409':
     *     description: The member is the last one of the group and no placeholder is configured to take its place.
     */
    // Delete member from group
    defineRoute(app, {
      method: 'delete',
      path: `${this.config.api_prefix}/v1/ldap/groups/:cn/members/:member`,
      responses: { 200: WriteResponse },
      params: GroupMemberParams,
      handler: async ({ req, params, res }) => {
        const cn = params.cn;
        const member = params.member;
        const dn = this.routeGroupDn(cn);
        await this.judgedGroup(dn, () =>
          this.ldap.authorize('ldapmodifyrequest', [
            dn,
            { delete: { member: [member] } },
            this.opNumber(),
            req,
          ])
        );
        await tryMethod(res, this.deleteMember.bind(this), cn, member, req);
      },
    });

    // Move group to different organization (only if organization attributes are configured)
    if (
      this.orgSettings.ldap_organization_link_attribute &&
      this.orgSettings.ldap_organization_path_attribute
    ) {
      /**
       * @openapi
       * summary: Move group to another organization
       * description: |
       *   Only registered when both
       *   `--ldap-organization-link-attribute` and
       *   `--ldap-organization-path-attribute` are configured.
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
       *             description: DN of the destination organization.
       *           transitTarget:
       *             type: string
       *             description: |
       *               On a hand-over to the transit branch, the organization
       *               the group is for: only an administrator writing it may
       *               claim the group. Needs
       *               `--authz-transit-target-attribute`.
       *           transitNote:
       *             type: string
       *             maxLength: 500
       *             description: |
       *               On a hand-over to the transit branch, a note for the
       *               administrators who claim it. Needs
       *               `--authz-transit-note-attribute`.
       *       example:
       *         targetOrgDn: ou=engineering,ou=organizations,dc=example,dc=com
       * responses:
       *   '200':
       *     description: Group moved.
       *     content:
       *       application/json:
       *         example: { success: true }
       */
      defineRoute(app, {
        method: 'post',
        path: `${this.config.api_prefix}/v1/ldap/groups/:cn/move`,
        responses: { 200: WriteResponse },
        params: GroupParams,
        body: GroupMoveBody,
        handler: async ({ req, params, res, body }) => {
          const cn = params.cn;
          const dn = this.routeGroupDn(cn);
          const linkAttr = this.orgSettings.ldap_organization_link_attribute;
          const address = {
            transitTarget: body.transitTarget,
            transitNote: body.transitNote,
          };
          const addressed = transitAddressChanges(
            this.server.loadedPlugins,
            address
          );
          await this.judgedGroup(dn, () =>
            this.ldap.authorize('ldapmodifyrequest', [
              dn,
              { replace: { [linkAttr]: body.targetOrgDn, ...addressed } },
              this.opNumber(),
              req,
            ])
          );
          await tryMethod(
            res,
            this.moveGroup.bind(this),
            cn,
            body.targetOrgDn,
            req,
            address
          );
        },
      });
    }

    /**
     * @openapi
     * summary: Rename group (change CN)
     * description: |
     *   Changes the group's CN, and so its DN, and rewrites the references
     *   other entries hold to the old DN: the groups holding it as a member
     *   or an owner, and every pointer a loaded schema declares towards the
     *   groups branch, as the rename of an account does. The rewrite is
     *   finished when the call returns. It is made with the server's rights,
     *   whatever the caller may write.
     *
     *   Re-issuing the same rename is a repair, not an error: when the group
     *   already carries the new CN, the reference rewrite runs alone, with the
     *   caller's rights. That is how a `207` is finished off; an
     *   administrator of the whole directory may have to send it.
     * requestBody:
     *   required: true
     *   content:
     *     application/json:
     *       schema:
     *         type: object
     *         properties:
     *           newId:
     *             type: string
     *             description: New CN value (RDN attribute).
     *           newCn:
     *             type: string
     *             description: Former name of `newId`, still accepted.
     *       example:
     *         newId: site-admins
     * responses:
     *   '200':
     *     description: Group renamed and every reference rewritten.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/FlatRenameResult' }
     *         example:
     *           success: true
     *           dn: cn=site-admins,ou=groups,dc=example,dc=com
     *           referencesUpdated: 2
     *   '207':
     *     description: |
     *       Group renamed, but at least one reference could not be
     *       rewritten. The rename is not rolled back. The same request
     *       writes what is left, with its caller's rights.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/FlatRenameResult' }
     *   '400':
     *     description: Missing or invalid `newId`.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '404':
     *     description: Group not found.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     *   '409':
     *     description: The CN is already taken.
     *     content:
     *       application/json:
     *         schema: { $ref: '#/components/schemas/Error' }
     */
    // Rename group (change cn)
    defineRoute(app, {
      method: 'post',
      path: `${this.config.api_prefix}/v1/ldap/groups/:cn/rename`,
      params: GroupParams,
      body: GroupRenameBody,
      handler: async ({ req, params, res, body }) => {
        const cn = params.cn;
        const newName = body.newId ?? body.newCn;
        if (typeof newName !== 'string' || newName.length === 0)
          throw new BadRequestError('newId is required');
        if (
          body.newId !== undefined &&
          body.newCn !== undefined &&
          body.newId !== body.newCn
        )
          throw new BadRequestError('newId and newCn name different groups');
        const dn = this.routeGroupDn(cn);
        // Renamed into the groups branch, as a group, or not at all
        const newDn = /,/.test(newName)
          ? this.routeGroupDn(newName)
          : this.toGroupDn(newName);
        await this.ldap.authorize('ldaprenamerequest', [dn, newDn, req]);
        // Judged: the entry renamed must be a group. A group already
        // renamed where it stands is a retry finishing the rewrite, and it is
        // the new DN that must be a group then.
        const renamed =
          normalizeDn(getParentDn(dn)) === normalizeDn(getParentDn(newDn)) &&
          !(await this.storedGroupDn(dn)) &&
          !!(await this.storedGroupDn(newDn));
        await this.judgedGroup(renamed ? newDn : dn, () => Promise.resolve());
        const outcome = await renameWithReferences({
          dn,
          newDn,
          label: 'group',
          newName,
          rules: this.requirePlugin<ReferenceRewriter>('ldapEnterpriseRules'),
          storedDn: entry => this.storedGroupDn(entry),
          rename: () => this.renameGroup(cn, newName, req),
          hookBus: this.hookBus,
          req,
        });
        sendRenameOutcome(res, outcome);
      },
    });
  }

  /**
   * The DN of an entry as the directory spells it, undefined when it holds
   * none. Read as the server: the rename was judged first, and a read as the
   * caller would be judged by itself
   */
  private async storedGroupDn(dn: string): Promise<string | undefined> {
    try {
      // As the server: the rename was judged first, this only shapes the answer
      const result = (await this.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['1.1'] },
        dn
      )) as SearchResult;
      return result.searchEntries[0]?.dn;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether a member is the placeholder `groupOfNames` needs to stay valid
   * with no real member.
   *
   * Compared as DNs, not as text: the directory answers with its own spelling
   * of a DN, and `uid=fakeUser,ou=users,…` configured must match the
   * `uid=fakeuser, ou=users,…` it may hold.
   *
   * @param member DN of a member
   * @returns true for the placeholder
   */
  isDummyMember(
    member: string,
    placeholder = this.groupSettings.group_dummy_user
  ): boolean {
    return isDummyMemberDn(member, placeholder);
  }

  /**
   * An entry with the placeholder taken out of its members. It is there for
   * the directory's schema, not for anyone reading the group: listed, it
   * reads as a person, and a client editing the list would offer to remove
   * the one member the server refuses to remove.
   *
   * @param entry group as read
   * @returns the same entry, members filtered
   */
  withoutDummyMember<T extends Record<string, unknown>>(entry: T): T {
    const members = entry.member;
    if (members === undefined) return entry;
    const list = Array.isArray(members) ? members : [members];
    const placeholder = this.groupSettings.group_dummy_user;
    return {
      ...entry,
      member: list.filter(m => !this.isDummyMember(m as string, placeholder)),
    };
  }

  async apiGet(req: Request, res: Response): Promise<void> {
    if (!wantJson(req, res)) return;
    const cn = req.params.cn as string;
    const dn = this.routeGroupDn(cn);
    try {
      // A group only: another entry named alike is not one
      const result = (await this.ldap.search(
        { paged: false, scope: 'base', filter: this.groupFilter() },
        dn,
        req
      )) as SearchResult;
      if (result.searchEntries.length === 0) {
        throw new NotFoundError('Group not found');
      }
      await this.readHiddenTypes();
      res.json(
        this.hideNeverReturn(this.withoutDummyMember(result.searchEntries[0]))
      );
    } catch (err) {
      // LDAP NoSuchObjectError (code 32) means not found
      if (
        (err as { code?: number }).code &&
        (err as { code?: number }).code === 32
      ) {
        throw new NotFoundError('Group not found');
      }
      // A DN the directory refuses that the syntax check let through
      if (extractLdapCode(err) === 34)
        throw new BadRequestError(`${cn} is not a valid DN`);
      throw err;
    }
  }

  async apiAdd(
    req: Request,
    res: Response,
    ...requiredFields: string[]
  ): Promise<void> {
    const body = jsonBody(req, res, ...requiredFields) as postAdd | false;
    if (!body) return;
    await this.server.ldap.canonicalAttributes(body as AttributesList);
    assertClientMaySet(this.schema, Object.keys(body), this.cn);
    const cn = body[this.cn];
    // Given as a DN, it is created in the groups branch or not at all; a
    // bare RDN lies there as a name does, and is read as `addGroup` reads it
    if (typeof cn === 'string' && namesByDn(cn, this.cn))
      this.routeGroupDn(/,/.test(cn) ? cn : `${cn},${this.base as string}`);
    // One member is a list of one, as for any `array`
    const members: string[] = !body.member
      ? []
      : Array.isArray(body.member)
        ? (body.member as string[])
        : [body.member as string];
    // The classes are the plugin's, whatever was sent, as on the flat routes
    const additional: AttributesList = Object.fromEntries(
      Object.entries(body).filter(
        ([key, _value]) =>
          key !== this.cn &&
          key !== 'member' &&
          key !== 'objectClass' &&
          _value !== undefined
      )
    ) as AttributesList;
    await tryMethod(
      res,
      this.addGroup.bind(this),
      cn,
      members,
      additional,
      req
    );
  }

  async apiDelete(req: Request, res: Response): Promise<void> {
    if (!wantJson(req, res)) return;
    const cn = req.params.cn as string;
    if (!cn) throw new BadRequestError('cn is required');
    const dn = this.routeGroupDn(cn);
    await this.judgedGroup(dn, () =>
      this.ldap.authorize('ldapdeleterequest', [dn, req])
    );
    await tryMethod(res, this.deleteGroup.bind(this), cn, req);
  }

  async apiModify(req: Request, res: Response): Promise<void> {
    const body = jsonBody(req, res) as postModify | false;
    if (!body) return;
    assertModifyRequest(body);
    const cn = req.params.cn as string;
    if (!cn) throw new BadRequestError('cn is required');
    const dn = this.routeGroupDn(cn);
    await this.server.ldap.canonicalChanges(body);
    assertClientMaySet(this.schema, modifiedAttributeNames(body));
    await this.judgedGroup(dn, () =>
      this.ldap.authorize('ldapmodifyrequest', [dn, body, this.opNumber(), req])
    );
    await tryMethod(res, this.modifyGroup.bind(this), dn, body, req);
  }

  /**
   * LDAP group methods
   */

  async addGroup(
    cn: string,
    members: string[] = [],
    additional: AttributesList = {},
    req?: Request
  ): Promise<boolean> {
    if (typeof cn !== 'string')
      throw new BadRequestError(`${this.cn} must be a string`);
    await this.server.ldap.canonicalAttributes(additional);
    let dn: string;
    if (namesByDn(cn, this.cn)) {
      // As on a flat entry, the caller's DN is held to the escapes RFC 4514
      // defines before anything is decoded; checking `cn` before `,base`
      // keeps a trailing backslash from escaping the separator
      assertRfc4514Escapes(cn, `${this.cn} DN`);
      // A bare RDN lies in the groups branch, as a name does; an escaped
      // comma is one RDN, so `parseDn` splits on the separators it sees
      const [, ...parent] = parseDn(cn);
      const name = assertedRdnValue(cn, this.cn);
      // As on a flat entry: a DN that cannot name the group is refused, not
      // kept whole as its name
      if (name === null)
        throw new BadRequestError(
          `${this.cn} must be a value, or a "${this.cn}=…,${this.base as string}" DN`
        );
      cn = name;
      // The RDN rebuilt from the folded name, the branch as sent: the RDN and
      // the naming attribute spell one value, whichever spelling was sent
      dn = `${this.cn}=${escapeDnValue(cn)},${parent.length ? parent.join(',') : (this.base as string)}`;
    } else {
      dn = `${this.cn}=${escapeDnValue(cn)},${this.base}`;
    }
    try {
      validateDnValue(cn, this.cn);
    } catch (err) {
      // `validateDnValue` throws a plain Error: without this, a name the
      // directory cannot take came back as a 500 on a wrong request
      throw new BadRequestError(
        err instanceof Error ? err.message : 'Invalid name'
      );
    }
    let entry = this.candidateGroup(cn, members, additional);

    // The entry written, judged before the checks reading the directory and
    // before the external members are created: none of it is for a caller
    // who may not create the group. Its default attributes are judged too:
    // one may set the organization link.
    await this.ldap.authorize('ldapaddrequest', [dn, { ...entry }, req]);
    await this.validateMembers(dn, members, req);
    const candidate = await this.validateNewGroup(dn, {
      objectClass: entry.objectClass,
      [this.cn]: cn,
      member: members,
      ...additional,
    });
    // Written from what validation left, as `addEntry` in `ldapFlat` does:
    // the defaults are built without the request, so one under a name the
    // validator dropped is kept as for a key left out. The placeholder member
    // keeps the `groupOfNames` valid, so it survives.
    delete candidate.member;
    entry = {
      ...this.candidateGroup(cn, [], {}),
      member: entry.member,
      ...candidate,
    };
    toDirectoryEntry(this.schema, entry);
    [dn, entry] = await this.hookBus.chain('ldapgroupadd', [dn, entry]);
    let res;
    try {
      res = await this.ldap.add(dn, entry, req);
    } catch (err) {
      // A rule that refused the write chose its own status: wrapping it in a
      // plain Error turned a 409 into a 500. The schema now carries `unique`
      // and `mailDomainScope`, so this is the ordinary path, not the rare one.
      if (err instanceof HttpError || isAuthzRefusal(err)) throw err;
      throw new Error(`Failed to add group ${dn}: ${String(err)}`, {
        cause: err,
      });
    }
    this.hookBus.notify('ldapgroupadddone', dn, entry);
    return res;
  }

  /**
   * The entry `addGroup` writes, as the plugin's own hooks receive it. Built
   * in one place, so that a creation judged before it is made — here, or by
   * a plugin checking something first — is the creation made.
   *
   * @param cn the group's cn
   * @param members member DNs
   * @param additional attributes sent
   * @returns the entry
   */
  candidateGroup(
    cn: string,
    members: string[],
    additional: AttributesList
  ): AttributesList {
    // Build entry
    const objectClasses = [...this.groupSettings.group_class];

    // Add twakeGroup objectClass if group has mail or twake-specific attributes
    // Only add if not already using twakeStaticGroup (which includes all these attributes)
    if (
      (additional.mail ||
        additional.twakeMailboxType ||
        additional.twakeDepartmentLink ||
        additional.twakeDepartmentPath) &&
      !objectClasses.includes('twakeGroup') &&
      !objectClasses.includes('twakeStaticGroup')
    ) {
      objectClasses.push('twakeGroup');
    }

    const entry: AttributesList = {
      // Classes from --group-class (with twakeGroup added if mail present)
      objectClass: objectClasses,
      // Default attributes from --group-default-attributes
      ...this.groupSettings.group_default_attributes,
      // cn calculated here
      [this.cn]: cn,
      // members with at least one fake member to satisfy LDAP groupOfNames schema
      member: [this.groupSettings.group_dummy_user],
      ...additional,
    };
    if (members.length) (entry.member as string[]).push(...members);
    applyFixedDefaults(this.schema, entry);
    return entry;
  }

  async modifyGroup(
    cn: string,
    changes: {
      add?: AttributesList;
      replace?: AttributesList;
      delete?: string[] | AttributesList;
    },
    req?: Request
  ): Promise<boolean> {
    // `MEMBER` is `member`: the guards below compare names as the write
    // gives them
    await this.server.ldap.canonicalChanges(changes);
    let dn = this.toGroupDn(cn);
    const op = this.opNumber();
    [dn, changes] = await this.hookBus.chain('ldapgroupmodify', [
      dn,
      changes,
      op,
    ]);
    if (changes.add) {
      if (changes.add.member)
        throw new BadRequestError('Use dedicated API to add members');
      if (changes.add[this.cn])
        throw new BadRequestError(`${this.cn} attribute is unique, cannot add`);
    }
    if (changes.delete) {
      if (changes.delete instanceof Object) {
        if ((changes.delete as AttributesList).member)
          throw new BadRequestError('Use dedicated API to delete members');
        if ((changes.delete as AttributesList)[this.cn])
          throw new BadRequestError(`Cannot delete ${this.cn} attribute`);
      }
      if (Array.isArray(changes.delete)) {
        if (changes.delete.includes('member'))
          throw new BadRequestError('Use dedicated API to delete members');
        if (changes.delete.includes(this.cn))
          throw new BadRequestError(`Cannot delete ${this.cn} attribute`);
      }
    }
    if (changes.replace) {
      if (changes.replace.member)
        throw new BadRequestError('Use dedicated API to replace members');
      if (changes.replace[this.cn])
        throw new BadRequestError(
          `Use dedicated API to change ${this.cn} attribute`
        );
    }

    // Before the checks reading the directory, as on a creation
    await this.ldap.authorize('ldapmodifyrequest', [dn, changes, op, req]);
    changes = await this.validateChanges(dn, changes);
    const res = await this.ldap.modify(dn, changes, req);
    this.hookBus.notify('ldapgroupmodifydone', dn, changes, op);
    return res;
  }

  async renameGroup(
    cn: string,
    newCn: string,
    req?: Request
  ): Promise<boolean> {
    if (!/,/.test(cn)) {
      validateDnValue(cn, this.cn);
    }
    if (!/,/.test(newCn)) {
      validateDnValue(newCn, this.cn);
    }
    let dn = this.toGroupDn(cn);
    let newDn = this.toGroupDn(newCn);
    [dn, newDn] = await this.hookBus.chain('ldapgrouprename', [dn, newDn]);
    const res = await this.ldap.rename(dn, newDn, req);
    this.hookBus.notify('ldapgrouprenamedone', dn, newDn);
    return res;
  }

  async deleteGroup(cn: string, req?: Request): Promise<boolean> {
    let dn = this.toGroupDn(cn);
    dn = await this.hookBus.chain('ldapgroupdelete', dn);
    const res = await this.ldap.delete(dn, req);
    this.hookBus.notify('ldapgroupdeletedone', dn);
    return res;
  }

  /**
   * Add members to a group.
   *
   * With `req`, the change is judged as a modification of the group, and
   * each member must be an entry the caller can read: the routes used to
   * call this without it, which every authorization plugin reads as an
   * internal call and lets through — anyone authenticated could join any
   * group, a team mailbox included (#325).
   *
   * @param cn group cn or DN
   * @param member member DN(s)
   * @param req the request, to authorize the change against its caller
   */
  async addMember(
    cn: string,
    member: string | string[],
    req?: Request
  ): Promise<boolean> {
    const dn = this.toGroupDn(cn);
    if (!Array.isArray(member)) member = [member];
    [, member] = await this.hookBus.chain('ldapgroupaddmember', [cn, member]);
    // Before the members are looked for, and the external ones created
    await this.ldap.authorize('ldapmodifyrequest', [
      dn,
      { add: { member } },
      this.opNumber(),
      req,
    ]);
    await this.validateMembers(dn, member, req);
    return await this.ldap
      .modify(
        dn,
        {
          add: { member },
        },
        req
      )
      .catch(err => {
        if (err instanceof HttpError || isAuthzRefusal(err)) throw err;
        throw new Error(`Failed to add member(s) to ${dn}: ${String(err)}`, {
          cause: err,
        });
      });
  }

  /**
   * Remove a member from a group; with `req`, judged as a modification of
   * the group, as {@link addMember} is.
   *
   * @param cn group cn or DN
   * @param member member DN
   * @param req the request, to authorize the change against its caller
   */
  async deleteMember(
    cn: string,
    member: string,
    req?: Request
  ): Promise<boolean> {
    const dn = this.toGroupDn(cn);
    [, member] = await this.hookBus.chain('ldapgroupdeletemember', [
      cn,
      member,
    ]);
    // Refusing the placeholder is an answer to the client, not a fault:
    // a plain Error made it a 500.
    if (this.isDummyMember(member))
      throw new BadRequestError('Cannot delete dummy member from group');
    return await this.removeMember(dn, member, req).catch(err => {
      if (extractLdapCode(err) === 16)
        throw new NotFoundError(`${member} is not a member of ${dn}`);
      if (err instanceof HttpError || isAuthzRefusal(err)) throw err;
      throw new Error(
        `Failed to delete member ${member} from ${dn}: ${String(err)}`,
        { cause: err }
      );
    });
  }

  /**
   * Take a member out of a group. The last member of a `groupOfNames` cannot
   * simply go — the schema wants one (objectClassViolation): the placeholder
   * takes its place in the same change, as it does in a group created empty.
   * With no placeholder configured, the group cannot be left empty, which is
   * the caller's to resolve, not a fault of the server.
   *
   * @param dn group DN
   * @param member member DN
   * @param req the request, to authorize the change against its caller
   */
  private async removeMember(
    dn: string,
    member: string,
    req?: Request
  ): Promise<boolean> {
    return await this.ldap
      .modify(dn, { delete: { member } }, req)
      .catch(err => {
        if (extractLdapCode(err) !== 65) throw err;
        const placeholder = this.groupSettings.group_dummy_user;
        if (!placeholder)
          throw new ConflictError(
            `Cannot remove ${member}, the last member of ${dn}: a group needs at least one member`
          );
        return this.ldap.modify(
          dn,
          { add: { member: placeholder }, delete: { member } },
          req
        );
      });
  }

  /**
   * Remove an entry from every group holding it.
   *
   * @param memberDn the entry's DN
   * @param aliases other DNs it may be held under: the one the refint
   *   overlay renames it to while this runs
   */
  async deleteMemberFromAll(
    memberDn: string,
    ...aliases: string[]
  ): Promise<void> {
    const dns = [memberDn, ...aliases];
    const wanted = new Set(dns.map(dn => normalizeDn(dn)));
    const filters = dns.map(dn => `(member=${escapeLdapFilter(dn)})`);
    const filter = filters.length === 1 ? filters[0] : `(|${filters.join('')})`;
    // As the server: a deleted entry leaves every group, whoever deleted it,
    // trashed groups under the group base included: restored, one would hand
    // the membership to the next entry created with this DN
    const res = (await this.ldap.system
      .search(
        {
          filter,
          paged: false,
          attributes: [this.cn, 'member'],
          includeTrash: true,
        },
        this.base as string
      )
      .catch(err => {
        throw new Error(
          `Failed to search groups from ${this.base}: ${String(err)}`,
          { cause: err }
        );
      })) as SearchResult;

    const held = (entry: Record<string, unknown>): string[] =>
      ([] as unknown[])
        .concat(entry.member ?? [])
        .map(String)
        .filter(value => wanted.has(normalizeDn(value)));

    await Promise.all(
      res.searchEntries.map(async entry => {
        for (const value of held(entry)) {
          try {
            await this.removeMember(entry.dn, value);
          } catch (err) {
            // A group deleted in the meantime has no member left to remove
            const code = extractLdapCode(err);
            if (code === 32) return;
            // 16: refint removed or renamed it meanwhile; what it was
            // renamed to is removed below, read again
            if (code === 16) continue;
            this.logger.error(
              `Failed to remove ${value} from group ${entry.dn}:`,
              err
            );
          }
        }
        if (aliases.length === 0) return;
        // Renamed by refint between the search and the removal
        const again = (await this.ldap.system
          .search(
            { paged: false, scope: 'base', attributes: ['member'] },
            entry.dn
          )
          .catch(() => ({ searchEntries: [] }))) as SearchResult;
        for (const value of held(again.searchEntries[0] ?? {}))
          await this.removeMember(entry.dn, value).catch(err => {
            const code = extractLdapCode(err);
            if (code === 16 || code === 32) return;
            this.logger.error(
              `Failed to remove ${value} from group ${entry.dn}:`,
              err
            );
          });
      })
    );
  }

  /**
   * Move a group to a different organization by updating organization link and path attributes
   * This method should only be called when organization attributes are configured
   * @param cn Group cn or DN
   * @param targetOrgDn DN of the target organization
   * @param address on a hand-over to the transit branch, who the group is
   *   for and a note for them
   * @returns Success status
   */
  async moveGroup(
    cn: string,
    targetOrgDn: string,
    req?: Request,
    address: TransitAddressRequest = {}
  ): Promise<{ success: boolean }> {
    const linkAttr = this.orgSettings.ldap_organization_link_attribute;
    const pathAttr = this.orgSettings.ldap_organization_path_attribute;
    const dn = this.toGroupDn(cn);
    const addressed = transitAddressChanges(this.server.loadedPlugins, address);

    // Judged before the group and the target are read, as the server: which
    // organization holds a group, and whether either is there, are not for
    // a caller who may not move it there
    await this.ldap.authorize('ldapmodifyrequest', [
      dn,
      { replace: { [linkAttr]: targetOrgDn, ...addressed } },
      this.opNumber(),
      req,
    ]);

    // Get current group to check if it has department attributes
    let currentGroup: SearchResult;
    try {
      // As the server: the move was judged first (authorize), this only shapes the answer
      currentGroup = (await this.ldap.system.search(
        { paged: false, scope: 'base' },
        dn
      )) as SearchResult;
    } catch (err) {
      // A base search of a DN that is not there fails with noSuchObject
      if (extractLdapCode(err) === 32)
        throw new NotFoundError(`Group ${dn} not found`);
      throw err;
    }

    if (currentGroup.searchEntries.length === 0) {
      throw new NotFoundError(`Group ${dn} not found`);
    }

    const group = currentGroup.searchEntries[0];
    const currentDeptLink = organizationLink(group[linkAttr]);

    // Check if group has department link attribute
    if (!currentDeptLink) {
      throw new BadRequestError(
        `Group ${dn} does not have ${linkAttr} attribute and cannot be moved`
      );
    }

    // Prevent moving to the same location
    if (currentDeptLink === targetOrgDn) {
      throw new BadRequestError('Group is already in the target organization');
    }

    // Verify target organization exists and get its path
    let targetOrg: SearchResult;
    try {
      // As the server: the move was judged first (authorize), this only shapes the answer
      targetOrg = (await this.ldap.system.search(
        {
          paged: false,
          scope: 'base',
          attributes: [pathAttr, 'ou', 'o'],
        },
        targetOrgDn
      )) as SearchResult;
    } catch (err) {
      const code = extractLdapCode(err);
      if (code === 32)
        throw new NotFoundError(`Target organization ${targetOrgDn} not found`);
      if (code === 34)
        throw new BadRequestError(`${targetOrgDn} is not a valid DN`);
      throw new Error(
        `Target organization ${targetOrgDn} not found: ${err instanceof Error && err.message ? err.message : String(err)}`
      );
    }

    if (targetOrg.searchEntries.length === 0) {
      throw new NotFoundError(`Target organization ${targetOrgDn} not found`);
    }

    const targetPath = targetOrg.searchEntries[0][pathAttr] as
      string | undefined;

    if (!targetPath) {
      throw new Error(
        `Target organization ${targetOrgDn} does not have ${pathAttr} attribute`
      );
    }

    // Update group's department link and path
    await this.ldap.modify(
      dn,
      {
        replace: {
          [linkAttr]: targetOrgDn,
          [pathAttr]: targetPath,
          ...addressed,
        },
      },
      req
    );

    this.logger.info(
      `Group ${dn} moved from ${currentDeptLink} to ${targetOrgDn}`
    );

    return { success: true };
  }

  /**
   * List groups from LDAP
   * @param param0 {filter, attributes, req}:
   * - filter: LDAP filter (default '(objectClass=*)')
   * - attributes: attributes to fetch (default ['cn','member'])
   * - req: incoming request, forwarded to the authorization hooks
   * @returns LdapList (Record<string, AttributesList>)
   */
  async listGroups({
    filter,
    attributes,
    req,
  }: {
    filter?: string;
    attributes?: string[];
    req?: Request;
  } = {}): Promise<LdapList> {
    const _res: AsyncGenerator<SearchResult> = (await this.ldap
      .search(
        {
          filter: filter || '(objectClass=*)',
          attributes: attributes || [this.cn, 'member'],
          paged: true,
        },
        this.base as string,
        req
      )
      .catch(err => {
        throw new Error(
          `Failed to list groups from ${this.base}: ${String(err)}`,
          { cause: err }
        );
      })) as AsyncGenerator<SearchResult>;
    let entries: LdapList = {};
    for await (const r of _res) {
      for (const entry of r.searchEntries) {
        // An entry under the group base holding no main attribute is not a
        // group but something keeping them — an `ou=` container, typically.
        // The search asked for that attribute, so the client answers with an
        // empty array rather than with nothing, and an array is truthy: `!s`
        // let the container through and keyed the listing on `''`, which a
        // console shows as a row with no name.
        const raw = entry[this.cn];
        if (Array.isArray(raw) && raw.length === 0) continue;
        const s = raw as string;
        if (!s) continue;
        // `member` is absent when the caller did not ask for it: wrapping
        // `undefined` in an array made those listings read `"member":[null]`.
        entries[s] = this.withoutDummyMember(entry);
      }
    }

    entries = await this.hookBus.chain('_ldapgrouplist', entries);
    return entries;
  }

  /**
   * List groups as the flat lists do: at most `limit`, and whether some were
   * left out. The bound counts what the caller may read, the search's
   * authorization filter having run first.
   *
   * @param options.filter LDAP filter, every group when absent
   * @param options.attributes attributes to return, `cn` and `member` when
   *        absent
   * @param options.req incoming request, forwarded to the authorization hooks
   * @param options.limit keep at most this many groups, all when absent
   * @returns the groups, keyed by their RDN value, and whether any were left
   *          out
   * @throws the directory's refusal (LDAP code 4) to list them all, when no
   *         `limit` was given
   */
  async listGroupsLimited({
    filter,
    attributes,
    req,
    limit,
  }: {
    filter?: string;
    attributes?: string[];
    req?: Request;
    limit?: number;
  }): Promise<{ entries: LdapList; truncated: boolean }> {
    const listed = await listLimited(this.ldap, {
      base: this.base as string,
      mainAttribute: this.cn,
      filter,
      attributes: attributes || [this.cn, 'member'],
      req,
      limit,
    });
    let entries: LdapList = {};
    for (const [cn, entry] of Object.entries(listed.entries))
      entries[cn] = this.withoutDummyMember(entry);
    entries = await this.hookBus.chain('_ldapgrouplist', entries);
    return { entries, truncated: listed.truncated };
  }

  /**
   * Simple formatter for listGroups()
   * @param cn main attribute value (partial or full)
   * @param partial boolean, true for partial search (default false)
   * @param attributes array of attributes to return
   * @param req incoming request, forwarded to the authorization hooks
   * @returns LdapList (means Record<string, AttributesList> where key is the --ldap-user-main-attribute value [default: cn])
   */
  async searchGroupsByName(
    cn: string,
    partial = false,
    attributes: string[] = [this.cn, 'member'],
    req?: Request
  ): Promise<LdapList> {
    const value = escapeLdapFilter(cn);
    const filter = partial
      ? `(${this.cn}=*${value}*)`
      : `(${this.cn}=${value})`;
    return await this.listGroups({ filter, attributes, req });
  }

  /**
   * The DN of a group named by its `cn`, or given as a DN: one with a comma.
   * A DN the directory would refuse is answered 400 rather than its error.
   *
   * @param cn the group's name, or its DN
   * @returns its DN
   */
  protected toGroupDn(cn: string): string {
    // A DN, as `addGroup` reads one: a separator, not any comma (an escaped
    // comma is one RDN), or the main attribute asserted by the first RDN
    if (!/[,;]/.test(cn) && !namesByDn(cn, this.cn))
      return `${this.cn}=${escapeDnValue(cn)},${this.base}`;
    if (!isDnSyntax(cn)) throw new BadRequestError(`${cn} is not a valid DN`);
    return cn;
  }

  /**
   * {@link toGroupDn} for a route serving the groups branch: what is not
   * below it, nor named as these groups are (`cn=`), is no group of these
   * routes, whatever entry it is (#395). The branch may be the whole
   * directory, which is the default: the naming is what tells an account
   * from a group there. A multi-valued RDN holding the main attribute
   * passes here; the group class, checked next, is what settles it.
   *
   * @param cn the group's name, or its DN
   * @returns its DN
   */
  protected routeGroupDn(cn: string): string {
    const dn = this.toGroupDn(cn);
    const base = this.base as string;
    const type = normalizeDn(`${this.cn}=x`).split('=')[0];
    if (
      !isDnInBranch(dn, base) ||
      normalizeDn(dn) === normalizeDn(base) ||
      // Any assertion of the RDN, the unescaped `+` apart
      !normalizeDn(getRdn(dn))
        .split(/(?<!\\)\+/)
        .some(assertion => assertion.startsWith(`${type}=`))
    )
      throw new NotFoundError('Group not found');
    return dn;
  }

  /**
   * A filter matching a group: one of the classes this plugin gives groups
   * (`--group-class`), or a standard group class.
   */
  private groupFilter(): string {
    const classes = new Set(
      [
        ...this.groupSettings.group_class,
        'groupOfNames',
        'groupOfUniqueNames',
        'groupOfURLs',
        'posixGroup',
      ].filter(name => name && name.toLowerCase() !== 'top')
    );
    return `(|${[...classes].map(name => `(objectClass=${escapeLdapFilter(name)})`).join('')})`;
  }

  /**
   * That the entry a route writes is a group, once the write is judged:
   * another entry named alike is not one, and is not written as one (#395).
   *
   * Judged first, a caller who may not make the write gets the refusal
   * whether the entry is there, a group or not; only one who may learns
   * that it is none.
   *
   * @param dn the entry, from {@link routeGroupDn}
   * @param judge the authorization of the write, as `ldap.authorize`
   */
  protected async judgedGroup(
    dn: string,
    judge: () => Promise<void>
  ): Promise<void> {
    await judge();
    let found: SearchResult;
    try {
      // As the server: the write was judged, this only shapes the answer
      found = (await this.ldap.system.search(
        {
          paged: false,
          scope: 'base',
          filter: this.groupFilter(),
          attributes: ['1.1'],
        },
        dn
      )) as SearchResult;
    } catch (err) {
      const code = extractLdapCode(err);
      if (code === 32) throw new NotFoundError('Group not found');
      if (code === 34) throw new BadRequestError(`${dn} is not a valid DN`);
      throw err;
    }
    if (!found.searchEntries?.length)
      throw new NotFoundError('Group not found');
  }

  /**
   * Verify that each member exists in LDAP
   *
   * It calls ldapgroupvalidatemembers hook before validation
   * so that plugins can modify the members list and/or the group DN
   * and/or create missing members on the fly
   *
   * With `req`, each member is looked up as the caller sees the directory:
   * an entry an authorization plugin hides from them is refused as one that
   * does not exist, so that an administrator cannot put an account of
   * another branch in a group of theirs. `--groups-allow-unexistent-members`
   * still accepts a member that does not exist, but not one that does and
   * is hidden — which tells the caller it exists, a smaller leak than the
   * membership it would otherwise grant.
   *
   * @param dn Group DN (given to hooks)
   * @param members Array of member DNs to check
   * @param req the request, whose caller must be able to read each member
   * @returns nothing, throw if error
   */
  async validateMembers(
    dn: string,
    members: string[],
    req?: Request
  ): Promise<void> {
    [, members] = await this.hookBus.chain('ldapgroupvalidatemembers', [
      dn,
      members,
    ]);
    const allowMissing = this.groupSettings.groups_allow_unexistent_members;
    if (allowMissing && !req) return;
    if (!members || !members.length) return;
    try {
      // Parallelize member validation with global concurrency limit
      await Promise.all(
        members.map(m =>
          this.server.ldap.queryLimit(async () => {
            let found: SearchResult;
            try {
              found = (await this.ldap.search(
                { paged: false, scope: 'base' },
                m,
                req
              )) as SearchResult;
            } catch (e) {
              if (isAuthzRefusal(e)) throw e;
              if (allowMissing) return;
              const code = extractLdapCode(e);
              if (code === 32)
                throw new BadRequestError(`Member ${m} not found`);
              if (code === 34)
                throw new BadRequestError(`Member ${m} is not a valid DN`);
              // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
              throw new Error(`Member ${m} not found: ${e}`);
            }
            // Filtered out by an authorization plugin: there, but not for
            // this caller. Only asked of a caller's request, so that an
            // internal call keeps accepting what it always accepted.
            if (req && !found.searchEntries?.length)
              throw new BadRequestError(`Member ${m} not found`);
          })
        )
      );
    } catch (err) {
      if (err instanceof HttpError || isAuthzRefusal(err)) throw err;
      throw new Error(`Failed to find member(s): ${String(err)}`, {
        cause: err,
      });
    }
  }

  /**
   * Check a new group's entry, after the `ldapgroupvalidatenew` hooks, and
   * convert it in place.
   *
   * @returns the entry the hooks handed on; `addGroup` writes its
   *   attributes over the entry it judged, the members aside
   */
  async validateNewGroup(
    dn: string,
    entry: AttributesList
  ): Promise<AttributesList> {
    [, entry] = await this.hookBus.chain('ldapgroupvalidatenew', [dn, entry]);
    return await this.validator().validateNew(entry);
  }

  /**
   * Check a change, after the `ldapgroupvalidatechanges` hooks, and convert
   * it in place.
   *
   * @returns the change the hooks handed on
   */
  async validateChanges(
    dn: string,
    changes: ModifyRequest
  ): Promise<ModifyRequest> {
    [, changes] = await this.hookBus.chain('ldapgroupvalidatechanges', [
      dn,
      changes,
    ]);
    await this.validator().validateChanges(changes);
    return changes;
  }

  /** The schema's rules; the pointer lookups run as the server */
  validator(): EntityValidator {
    return new EntityValidator(this.schema, {
      entryExists: async (dn): Promise<boolean> => {
        try {
          const result = (await this.ldap.system.search(
            { paged: false, scope: 'base', attributes: ['dn'] },
            dn
          )) as SearchResult;
          return result.searchEntries.length > 0;
        } catch {
          return false;
        }
      },
      loadedPlugins: this.server.loadedPlugins,
      singularName: 'group',
    });
  }

  /**
   * Provide configuration for config API
   */
  getConfigApiData(): Record<string, unknown> {
    const apiPrefix = this.config.api_prefix || '/api';

    // Where a static plugin serves the file, whatever its name
    const schemaUrl = this.groupSettings.group_schema
      ? staticSchemaUrl(this.server, this.groupSettings.group_schema)
      : undefined;

    return {
      enabled: true,
      base: this.base || '',
      mainAttribute: this.cn || 'cn',
      objectClass: this.groupSettings.group_class,
      schema: this.schema,
      schemaUrl,
      // The placeholder the routes hide from `member`, for a client to hide
      // it where they cannot, the audit's deltas first: compared as a DN
      // (isDummyMemberDn). A placeholder, not a secret; absent when none.
      dummyUser: this.groupSettings.group_dummy_user || undefined,
      endpoints: {
        list: `${apiPrefix}/v1/ldap/groups`,
        get: `${apiPrefix}/v1/ldap/groups/:id`,
        create: `${apiPrefix}/v1/ldap/groups`,
        update: `${apiPrefix}/v1/ldap/groups/:id`,
        delete: `${apiPrefix}/v1/ldap/groups/:id`,
        addMember: `${apiPrefix}/v1/ldap/groups/:id/members`,
        removeMember: `${apiPrefix}/v1/ldap/groups/:id/members/:memberId`,
        rename: `${apiPrefix}/v1/ldap/groups/:id/rename`,
        move: `${apiPrefix}/v1/ldap/groups/:id/move`,
      },
    };
  }
}
