/**
 * @module plugins/auth/authzLinid1
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * Authorization plugin based on twakeLocalAdminLink LDAP attribute
 * Grants permissions to users referenced in organization's twakeLocalAdminLink
 * @group Plugins
 */
import { FilterParser, SearchFilter } from 'ldapts';
import type { Entry, SearchOptions } from 'ldapts';

import type { DM } from '../../bin/index.js';
import { roleAttribute, type Schema } from '../../config/schema.js';
import type { Hooks, MaybePromise } from '../../hooks.js';
import type {
  AttributesList,
  ModifyRequest,
  SearchResult,
} from '../../lib/ldapActions.js';
import type { BranchPermissions } from '../../config/args.js';
import type { DmRequest } from '../../lib/auth/base.js';
import AuthzBase, { mostSpecificBranchRule } from '../../lib/authz/base.js';
import { AuthzRefusedError } from '../../lib/errors.js';
import { schemaForHiding } from '../../lib/hiddenAttributes.js';
import { filterAttributeKey } from '../../lib/ldapFilter.js';
import type { SchemaIndex } from '../../lib/ldapSchema.js';
import type { TrashReference } from '../../lib/trashSnapshot.js';
import {
  escapeLdapFilter,
  isDnInBranch,
  isDummyMemberDn,
  isStandardAttribute,
  knownAttributeName,
  normalizeDn,
  organizationLink,
} from '../../lib/utils.js';
import { lifecycleAttributes } from '../twake/lifecycleAttributes.js';

/** The delegated role a branch grants a caller, strongest first. */
type BranchRole = 'admin' | 'helpdesk' | 'reader';
const ROLE_RANK: Record<BranchRole, number> = {
  admin: 3,
  helpdesk: 2,
  reader: 1,
};

interface CachedPermissions {
  branches: Map<string, BranchPermissions>;
  /** The role each branch grants, for the scope endpoint and the write refinement. */
  roles: Map<string, BranchRole>;
  timestamp: number;
}

/** Whether a filter on an attribute may test a group's member or owner values. */
type TestsReduced = (attribute: string) => boolean;

/**
 * Whether one of a caller's written branches lies in a delegated
 * organization, or is one.
 */
function delegationsIntersect(
  branches: string[],
  delegations: string[]
): boolean {
  const within = (dn: string, branch: string): boolean => {
    try {
      return isDnInBranch(dn, branch);
    } catch {
      return false;
    }
  };
  return delegations.some(delegation =>
    branches.some(branch => within(branch, delegation))
  );
}

/** The node fields the filter guard reads. */
interface FilterNode {
  type?: number;
  attribute?: string;
  matchType?: string;
  value?: unknown;
  initial?: unknown;
  any?: unknown;
  final?: unknown;
  filters?: unknown[];
  filter?: unknown;
}

/** Whether a leaf tests a value the group's delegation would hide. */
function testsReduced(node: FilterNode, reduced: TestsReduced): boolean {
  if (typeof node.attribute === 'string' && node.attribute.length > 0)
    return reduced(node.attribute);
  // An extensible match keeps its attribute in `matchType`; an empty one
  // runs over every attribute and may test a hidden member whatever its
  // matching rule.
  if (typeof node.matchType === 'string' && node.matchType.length > 0)
    return reduced(node.matchType);
  if (node.type === SearchFilter.extensibleMatch) return true;
  return false;
}

/** Whether any test of a parsed filter names a reduced value. */
function filterTouchesReduced(filter: unknown, reduced: TestsReduced): boolean {
  const node = filter as FilterNode | undefined;
  if (!node) return false;
  if (node.type === SearchFilter.and || node.type === SearchFilter.or)
    return (node.filters ?? []).some(child =>
      filterTouchesReduced(child, reduced)
    );
  if (node.type === SearchFilter.not)
    return filterTouchesReduced(node.filter, reduced);
  return testsReduced(node, reduced);
}

import { linid1Options } from './auth.options.js';

export default class AuthzLinid1 extends AuthzBase {
  static optionDefinitions = linid1Options;

  name = 'authzLinid1';
  permissionsCache: Map<string, CachedPermissions> = new Map();
  /**
   * Bumped by every invalidation. A refresh that started before a write may
   * have read the directory before it, so it must not put what it read back
   * into the cache afterwards.
   */
  private permissionsGeneration = 0;

  /** The delegation attribute, when the feature is on. */
  private readonly groupAdminAttr: string;
  private readonly adminAttr: string;
  /** The per-organization helpdesk and reader attributes, empty when off. */
  private readonly helpdeskAttr: string;
  private readonly readerAttr: string;

  /**
   * Marks a search whose projection we widened for the delegation attribute.
   * As in the base class, a symbol survives the copies another plugin makes.
   */
  private static readonly widenedForDelegation = Symbol(
    'widened for the group delegation'
  );

  declare hooks: AuthzBase['hooks'] &
    Pick<
      Hooks,
      | 'ldapmodifydone'
      | 'ldapdeletedone'
      | 'ldaprenamedone'
      | 'ldapsearchrequest'
      | 'ldapsearchfilter'
      | 'ldapmodifyrequest'
    >;

  /** What the classes above declared, read once this one is constructed */
  private readonly declaredByBase: Hooks;

  constructor(server: DM) {
    super(server);
    this.declaredByBase = { ...this.hooks };

    this.cacheTTL = this.options(linid1Options).authz_linid1_cache_ttl * 1000;

    this.adminAttr = this.options(linid1Options).authz_local_admin_attribute;
    this.groupAdminAttr =
      this.options(linid1Options).authz_group_admin_attribute;
    this.helpdeskAttr = this.options(linid1Options).authz_helpdesk_attribute;
    this.readerAttr = this.options(linid1Options).authz_reader_attribute;
    this.logger.info(
      `AuthzLinid1: Authorization based on ${this.adminAttr} attribute enabled`
    );
    if (this.groupAdminAttr)
      this.logger.info(
        `AuthzLinid1: group membership delegated through the ` +
          `${this.groupAdminAttr} attribute`
      );
    if (this.helpdeskAttr)
      this.logger.info(
        `AuthzLinid1: helpdesk role granted through the ` +
          `${this.helpdeskAttr} attribute`
      );
    if (this.readerAttr)
      this.logger.info(
        `AuthzLinid1: reader role granted through the ${this.readerAttr} attribute`
      );

    // Its administrators would be held to it by itself: nobody would
    // administer it, nor anything under it
    const owner = this.globalOrganization();
    const holding =
      owner && this.globalBranches().find(dn => isDnInBranch(owner, dn));
    if (holding)
      throw new Error(
        `AuthzLinid1: --authz-global-organization ${owner} lies in the ` +
          `global branch ${holding}`
      );
    const writeHolding =
      owner && this.globalWriteBranches().find(dn => isDnInBranch(owner, dn));
    if (writeHolding)
      throw new Error(
        `AuthzLinid1: --authz-global-organization ${owner} lies in the ` +
          `global write branch ${writeHolding}`
      );
    // One branch under two rules: the global one, checked first, would
    // hide a write branch it holds from the administrators meant to read
    // it, and a global branch inside a write branch would read as one
    for (const write of this.globalWriteBranches()) {
      const global = this.globalBranches().find(
        dn => isDnInBranch(write, dn) || isDnInBranch(dn, write)
      );
      if (global)
        throw new Error(
          `AuthzLinid1: the global branch ${global} and the global write ` +
            `branch ${write} overlap`
        );
    }

    // A revoked administrator keeps the grants cached until the TTL runs
    // out, and a write through this server says what it touched: drop the
    // map then. A rename or delete moves the organization naming them, so
    // it drops the map too. The base hooks run after, as they do for the
    // other in-process writes.
    const watched = this.roleHolderAttributes();
    const touches = (changes: ModifyRequest, attrs: string[]): boolean => {
      const names = [
        ...Object.keys(changes.add ?? {}),
        ...Object.keys(changes.replace ?? {}),
        ...(Array.isArray(changes.delete)
          ? changes.delete
          : Object.keys(changes.delete ?? {})),
      ].map(name => name.split(';')[0].toLowerCase());
      return attrs.some(attr => names.includes(attr.toLowerCase()));
    };
    this.hooks = {
      ...this.declaredByBase,
      ldapsearchrequest: (
        args
      ): MaybePromise<[string, SearchOptions, DmRequest?]> =>
        this.widenForDelegation(args),
      ldapsearchfilter: (
        args
      ): MaybePromise<[SearchResult, DmRequest?, SearchOptions?]> =>
        this.filterDelegatedGroups(args),
      ldapmodifyrequest: (
        args
      ): MaybePromise<[string, ModifyRequest, number, DmRequest?]> =>
        this.judgeRestrictedWrite(args),
      ldapmodifydone: (dn, changes, op, context): MaybePromise<void> => {
        if (touches(changes, watched)) this.forgetPermissions();
        // A suspension through this server takes effect on the next request
        if (touches(changes, this.statusAttributes()))
          this.clearResolutionCache();
        return this.declaredByBase.ldapmodifydone?.(dn, changes, op, context);
      },
      ldapdeletedone: (dn, context): MaybePromise<void> => {
        this.forgetPermissions();
        return this.declaredByBase.ldapdeletedone?.(dn, context);
      },
      ldaprenamedone: (dn, newDn, context): MaybePromise<void> => {
        this.forgetPermissions();
        return this.declaredByBase.ldaprenamedone?.(dn, newDn, context);
      },
    };
  }

  /** Drop every cached permission lookup. */
  forgetPermissions(): void {
    this.permissionsGeneration++;
    this.permissionsCache.clear();
  }

  /**
   * Add the delegation attribute to a search projection the caller did not
   * ask it in: the filter below cannot tell a delegated group from any other
   * entry without it. It is removed again once the result is judged.
   */
  private async widenForDelegation([base, opts, req]: [
    string,
    SearchOptions,
    DmRequest?,
  ]): Promise<[string, SearchOptions, DmRequest?]> {
    const [judgedBase, initialOpts, judgedReq] = (await this.declaredByBase
      .ldapsearchrequest!([base, opts, req])) as [
      string,
      SearchOptions,
      DmRequest?,
    ];
    const attr = this.groupAdminAttr;
    if (!attr || this.shouldSkipAuthorization(req))
      return [judgedBase, initialOpts, judgedReq];

    let judgedOpts = initialOpts;
    if (!AuthzBase.wantsAttribute(judgedOpts, attr)) {
      const value = judgedOpts.attributes;
      const asked = Array.isArray(value) ? value.map(String) : [String(value)];
      judgedOpts = {
        ...judgedOpts,
        attributes: [...asked, attr],
        [AuthzLinid1.widenedForDelegation]: true,
      } as SearchOptions;
    }
    return [judgedBase, judgedOpts, judgedReq];
  }

  /**
   * Keep a delegated group the attachment filter would hide, and show only
   * the members of it this caller manages. A group the caller administers
   * through its organization keeps the ordinary answer, members included:
   * the delegation is an addition to that path, not a restriction on it.
   */
  private async filterDelegatedGroups([result, req, opts]: [
    SearchResult,
    DmRequest?,
    SearchOptions?,
  ]): Promise<[SearchResult, DmRequest?, SearchOptions?]> {
    const baseFilter = this.declaredByBase.ldapsearchfilter!;
    const passThrough = async (): Promise<
      [SearchResult, DmRequest?, SearchOptions?]
    > => {
      const filtered = (await baseFilter([result, req, opts])) as [
        SearchResult,
        DmRequest?,
        SearchOptions?,
      ];
      this.stripWidened(filtered[0], filtered[2]);
      return filtered;
    };
    const attr = this.groupAdminAttr;
    if (!attr || !result?.searchEntries?.length) return passThrough();
    if (this.shouldSkipAuthorization(req)) return passThrough();
    const user = await this.resolveCaller(req!);
    if (!user) return passThrough();

    // Read before the base filter: it mutates the entries it judges, and a
    // group it drops is one we may have to put back.
    const global = this.globalBranches();
    const delegated = new Map<string, Entry>();
    for (const entry of result.searchEntries) {
      // The attribute first: a user carries none, and the branch test below
      // normalizes the DN against every global branch.
      if (this.delegationsOf(entry, attr).length === 0) continue;
      const dn = String(entry.dn);
      if (this.isGlobalBranch(dn, global)) continue;
      delegated.set(this.dnKey(dn), entry);
    }

    const filtered = (await baseFilter([result, req, opts])) as [
      SearchResult,
      DmRequest?,
      SearchOptions?,
    ];
    const [kept, , keptOpts] = filtered;
    if (delegated.size > 0) {
      const entries = kept.searchEntries ?? [];
      const keptDns = new Set(
        entries.map(entry => this.dnKey(String(entry.dn)))
      );
      const index = await this.memberTypesIndex();
      let touchesReduced = false;
      if (opts?.filter) {
        try {
          touchesReduced = filterTouchesReduced(
            FilterParser.parseString(String(opts.filter)),
            this.memberFilterTest(index)
          );
        } catch {
          // A filter this cannot read is not judged against the trimmed
          // group: keeping the group out is safer than guessing.
          touchesReduced = true;
        }
      }
      const linkAttr = this.config.ldap_organization_link_attribute;
      const widenedLink = (opts as { [key: symbol]: unknown } | undefined)?.[
        AuthzBase.widenedForLink
      ];
      const widenedObjectClass = (
        opts as { [key: symbol]: unknown } | undefined
      )?.[AuthzBase.widenedForObjectClass];
      const branches = await this.getAuthorizedBranches(user);
      const memberOrganization = new Map<string, Promise<string | undefined>>();
      const organizationOf = (dn: string): Promise<string | undefined> => {
        const key = this.dnKey(dn);
        let found = memberOrganization.get(key);
        if (!found) {
          found = this.storedOrganization(dn);
          memberOrganization.set(key, found);
        }
        return found;
      };
      const manages = async (
        dn: string,
        delegations: string[]
      ): Promise<boolean> => {
        const organization = await organizationOf(dn);
        if (!organization) return false;
        if (!this.withinDelegation(organization, delegations)) return false;
        return (
          (await this.getUserPermissions(user, organization)).write === true
        );
      };

      for (const [key, entry] of delegated) {
        if (keptDns.has(key) || touchesReduced) continue;
        const delegations = this.delegationsOf(entry, attr);
        if (!delegationsIntersect(branches, delegations)) continue;
        const copy = { ...entry };
        await this.keepManagedMembers(copy, delegations, manages, index);
        if (widenedLink && linkAttr) delete copy[linkAttr];
        if (widenedObjectClass) delete copy.objectClass;
        entries.push(copy);
      }
      kept.searchEntries = entries;
    }

    this.stripWidened(kept, keptOpts);

    return filtered;
  }

  /** Remove the delegation attribute a search only carried for this judgement. */
  private stripWidened(result: SearchResult, opts?: SearchOptions): void {
    const marked = opts as { [key: symbol]: unknown } | undefined;
    const groupAttr = marked?.[AuthzLinid1.widenedForDelegation]
      ? this.groupAdminAttr
      : undefined;
    if (!groupAttr) return;
    for (const entry of result.searchEntries ?? []) delete entry[groupAttr];
  }

  /**
   * Refine a write a delegated group administrator may make, and leave every
   * other write to the base checks.
   *
   * A delegated group administrator may add or remove members they manage, and
   * change nothing else on the group (see {@link assertDelegatedChanges}). The
   * helpdesk refinement is not here: it substitutes its attribute whitelist for
   * the write-authorization gate in {@link authorizeModifyWrite}, which the one
   * base handler calls, so every other base guard governs a helpdesk write too.
   */
  private async judgeRestrictedWrite([dn, changes, op, req]: [
    string,
    ModifyRequest,
    number,
    DmRequest?,
  ]): Promise<[string, ModifyRequest, number, DmRequest?]> {
    const baseModify = this.declaredByBase.ldapmodifyrequest!;
    const pass = (): Promise<[string, ModifyRequest, number, DmRequest?]> =>
      baseModify([dn, changes, op, req]) as Promise<
        [string, ModifyRequest, number, DmRequest?]
      >;
    const groupAttr = this.groupAdminAttr;
    if (!groupAttr || this.shouldSkipAuthorization(req)) return pass();
    const user = await this.resolveCaller(req!);
    if (!user) return pass();

    const judged = await this.storedDn(dn);
    if (this.isGlobalBranch(judged)) return pass();

    const group = await this.storedGroup(judged, groupAttr);
    if (!group || group.delegations.length === 0) return pass();

    const linkAttr = this.config.ldap_organization_link_attribute;
    const link = linkAttr ? organizationLink(group.entry[linkAttr]) : undefined;
    const branch = link
      ? await this.standingOrganization(link)
      : this.extractBranchDn(judged);
    // The group's own administrators keep every right they had
    if ((await this.getUserPermissions(user, branch)).write) return pass();

    const branches = await this.getAuthorizedBranches(user);
    if (!delegationsIntersect(branches, group.delegations)) return pass();

    await this.assertDelegatedChanges(user, group.delegations, changes, judged);
    return [dn, changes, op, req];
  }

  /**
   * As the base, except a helpdesk-only caller: one named helpdesk on the
   * organization the entry is attached to and holding no write there writes
   * through its narrow attribute whitelist ({@link assertHelpdeskChanges}) in
   * place of the base write gate. Every other base entry-guard still runs,
   * since the one base handler calls this after {@link guardAdministratorAccount}
   * and before the named-rule and domain-link guards. A caller who also holds
   * write on an enclosing branch (an administrator, by the floor) is not a
   * helpdesk here and goes through the base gate for full write.
   */
  protected async authorizeModifyWrite(
    user: string,
    dn: string,
    judged: string,
    changes: ModifyRequest,
    req: DmRequest
  ): Promise<void> {
    if (this.helpdeskAttr && !this.isGlobalBranch(judged)) {
      const branch = await this.effectiveBranch(judged);
      const isHelpdesk = (await this.helpdeskBranchesOf(user)).some(held =>
        this.within(branch, held)
      );
      if (isHelpdesk && !(await this.getUserPermissions(user, branch)).write) {
        await this.assertHelpdeskChanges(user, changes, judged);
        return;
      }
    }
    await super.authorizeModifyWrite(user, dn, judged, changes, req);
  }

  /** The fields a group schema gives its members and owners. */
  private groupAttributes(): { members: string; owners: string } {
    const groups = this.server.loadedPlugins['ldapGroups'] as
      { schema?: Schema } | undefined;
    return {
      members: roleAttribute(groups?.schema, 'members') || 'member',
      owners: roleAttribute(groups?.schema, 'owners') || 'owner',
    };
  }

  /**
   * Tells whether a filter on an attribute may test the member and owner
   * values we reduce: under any name of their types, of a subtype, or of a
   * supertype they answer under (a filter on `distinguishedName`, which both
   * inherit, tests both). One that cannot be told is taken as testing them.
   *
   * @param index the directory schema, when one was read
   */
  private memberFilterTest(index?: SchemaIndex): TestsReduced {
    const { members, owners } = this.groupAttributes();
    // Both are distinguishedName subtypes; the common case needs no schema
    const supertypes = new Set(['distinguishedname']);
    let complete = true;
    for (const attribute of [members, owners]) {
      const seen = new Set<string>();
      let type = index?.getAttributeType(attribute);
      let root = false;
      while (type && !seen.has(type.oid)) {
        seen.add(type.oid);
        for (const name of [type.oid, ...type.names])
          supertypes.add(name.toLowerCase());
        root = !type.sup;
        type = type.sup ? index?.getAttributeType(type.sup) : undefined;
      }
      if (!root) complete = false;
    }
    // With a supertype missing, no type of the schema can be told from it
    const known = complete ? index : undefined;
    return attribute =>
      supertypes.has(filterAttributeKey(attribute)) ||
      this.holdsMembers(attribute, known) !== false;
  }

  /**
   * The directory schema, to tell the member and owner values of an answer.
   * When it cannot be read, or lists no attribute types, the last one that
   * did is used, if any.
   */
  private async memberTypesIndex(): Promise<SchemaIndex | undefined> {
    try {
      return await schemaForHiding(() => this.server.ldap.schemaIndex());
    } catch (err) {
      this.logger.debug(
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        `AuthzLinid1: could not resolve member attribute types: ${err}`
      );
      return this.server.ldap.lastSchemaIndex();
    }
  }

  /**
   * Whether an attribute of an answered group holds members or owners: the
   * directory may answer under the name the client asked, which may be the
   * OID, an alias or a subtype, in any case and with options.
   *
   * @param name attribute description, as the entry carries it
   * @param index the directory schema, when one was read
   * @returns undefined when it cannot be told: the directory schema does not
   *          follow the type up to its root, nor is the name a usual one
   */
  private holdsMembers(name: string, index?: SchemaIndex): boolean | undefined {
    const canonical = (type: string): string =>
      (knownAttributeName(type) ?? type).toLowerCase();
    const { members, owners } = this.groupAttributes();
    const reduced = [members, owners].map(filterAttributeKey);
    const key = filterAttributeKey(name);
    if (reduced.some(own => own === key || canonical(own) === canonical(key)))
      return true;

    const seen = new Set<string>();
    let type = index?.getAttributeType(key);
    while (type && !seen.has(type.oid)) {
      seen.add(type.oid);
      const { oid, names, sup } = type;
      if (
        [oid, ...names, ...(sup ? [sup] : [])].some(own =>
          reduced.includes(own.toLowerCase())
        )
      )
        return true;
      if (!sup) return false;
      type = index?.getAttributeType(sup);
    }
    // A supertype the schema does not give may be one of ours
    if (seen.size > 0) return isStandardAttribute(key) ? false : undefined;

    // Not the names learned from the directory: they come without supertypes
    const safe =
      isStandardAttribute(key) ||
      [
        'dn',
        this.groupAdminAttr,
        this.config.ldap_organization_link_attribute ?? '',
      ].some(own => filterAttributeKey(own) === key);
    return safe ? false : undefined;
  }

  /**
   * Whether `dn` is in a branch only its organization's administrators read.
   *
   * @param dn the DN to judge
   * @param branches the global branches, read once when judging many DNs
   */
  private isGlobalBranch(
    dn: string,
    branches = this.globalBranches()
  ): boolean {
    return branches.some(branch => this.within(dn, branch));
  }

  /**
   * Keep only the members and owners this caller manages, in place. An
   * attribute left with no value is removed from the entry, and so is one
   * that may hold members without our knowing.
   *
   * @param entry group entry about to be answered
   * @param delegations the organizations the group delegates to
   * @param manages tells whether a member's organization is one of them
   * @param index the directory schema, when one was read
   */
  private async keepManagedMembers(
    entry: AttributesList,
    delegations: string[],
    manages: (dn: string, delegations: string[]) => Promise<boolean>,
    index?: SchemaIndex
  ): Promise<void> {
    for (const [attr, value] of Object.entries(entry)) {
      if (value === undefined || value === null) continue;
      const reduced = this.holdsMembers(attr, index);
      if (reduced === undefined) {
        // ldapts answers an attribute asked for and absent as an empty list
        if (Array.isArray(value) && value.length === 0) continue;
        this.logger.debug(
          `AuthzLinid1: leaving ${attr} out of ${String(entry.dn)}: it may ` +
            'hold members'
        );
        delete entry[attr];
        continue;
      }
      if (!reduced) continue;
      const kept: string[] = [];
      for (const dn of (Array.isArray(value) ? value : [value]).map(String))
        if (await manages(dn, delegations)) kept.push(dn);
      // An attribute with no readable value is left out, like an absent one
      if (kept.length === 0) delete entry[attr];
      else entry[attr] = Array.isArray(value) ? kept : kept[0];
    }
  }

  /** The organizations a group delegates membership management to. */
  private delegationsOf(entry: AttributesList, attr: string): string[] {
    const value = entry[attr];
    if (value === undefined || value === null) return [];
    return (Array.isArray(value) ? value : [value])
      .map(item => String(item).trim())
      .filter(Boolean);
  }

  /** Whether a member's organization lies in one of the delegated branches. */
  private withinDelegation(dn: string, delegations: string[]): boolean {
    return delegations.some(branch => this.within(dn, branch));
  }

  /** The organization a member is attached to, and nothing else. */
  private async storedOrganization(dn: string): Promise<string | undefined> {
    const linkAttr = this.config.ldap_organization_link_attribute;
    if (!linkAttr) return undefined;
    let link: string | undefined;
    try {
      // As the server: the judgement's own read: as the caller, it would be judged by itself
      const result = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: [linkAttr] },
        dn
      )) as SearchResult;
      link = organizationLink(result.searchEntries?.[0]?.[linkAttr]);
    } catch {
      return undefined;
    }
    return link && this.standingOrganization(link);
  }

  /** The delegation of a group, and its stored entry. */
  private async storedGroup(
    dn: string,
    attr: string
  ): Promise<{ entry: AttributesList; delegations: string[] } | undefined> {
    const linkAttr = this.config.ldap_organization_link_attribute;
    const attributes = ['dn', attr, ...(linkAttr ? [linkAttr] : [])];
    try {
      const result = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes },
        dn
      )) as SearchResult;
      const entry = result.searchEntries?.[0];
      if (!entry) return undefined;
      return { entry, delegations: this.delegationsOf(entry, attr) };
    } catch {
      return undefined;
    }
  }

  /** A DN as a key two spellings of it share. */
  private dnKey(dn: string): string {
    try {
      return normalizeDn(dn);
    } catch {
      return dn.toLowerCase();
    }
  }

  /** `isDnInBranch`, with a malformed DN judged as outside. */
  private within(dn: string, branch: string): boolean {
    try {
      return isDnInBranch(dn, branch);
    } catch {
      return false;
    }
  }

  /**
   * Refuse a delegated change that is not an add or delete of a member the
   * caller manages.
   */
  private async assertDelegatedChanges(
    user: string,
    delegations: string[],
    changes: ModifyRequest,
    groupDn: string
  ): Promise<void> {
    const { members } = this.groupAttributes();
    // The write names its attributes as the schema does by now: an alias or an
    // OID still there is one nothing resolved, refused on purpose
    const same = (name: string): boolean =>
      name.split(';')[0].toLowerCase() === members.toLowerCase();
    const refuse = (what: string): never => {
      throw new AuthzRefusedError(
        `User ${user} may only add or remove members of ${groupDn}, not ${what}`
      );
    };

    if (changes.replace && Object.keys(changes.replace).length > 0)
      refuse('replace an attribute');
    if (changes.add)
      for (const name of Object.keys(changes.add))
        if (!same(name)) refuse(name);
    if (Array.isArray(changes.delete)) {
      if (changes.delete.length > 0) refuse(`delete ${changes.delete[0]}`);
    } else if (changes.delete) {
      for (const name of Object.keys(changes.delete))
        if (!same(name)) refuse(name);
    }

    // `member` and `member;binary` may both be there: each list is judged
    const values = (part: AttributesList | undefined): string[][] =>
      Object.entries(part ?? {})
        .filter(([name]) => same(name))
        .map(([, value]) =>
          (Array.isArray(value) ? value : [value]).map(item => String(item))
        );
    // An empty list deletes the whole attribute in LDAP: it names no value
    // to judge, and would clear every member, not just the caller's.
    const added = values(changes.add);
    const deleted = Array.isArray(changes.delete) ? [] : values(changes.delete);
    if (added.some(list => list.length === 0)) refuse('add no member');
    if (deleted.some(list => list.length === 0)) refuse('delete every member');
    for (const value of [...added, ...deleted].flat()) {
      if (this.isDummyMember(value)) continue;
      if (await this.managesMember(user, delegations, value)) continue;
      throw new AuthzRefusedError(
        `User ${user} may not manage member ${value} of ${groupDn}`
      );
    }
  }

  /** Whether the caller manages a member: it is attached to one of theirs. */
  private async managesMember(
    user: string,
    delegations: string[],
    dn: string
  ): Promise<boolean> {
    const organization = await this.storedOrganization(dn);
    if (!organization) return false;
    if (!this.withinDelegation(organization, delegations)) return false;
    return (await this.getUserPermissions(user, organization)).write === true;
  }

  /** The group plugin's placeholder, which takes the last member's place. */
  private isDummyMember(dn: string): boolean {
    return isDummyMemberDn(dn, this.config.group_dummy_user);
  }

  /**
   * The groups a caller manages the members of through a delegation, for
   * `GET /authz/scope`. Read on each call: a group's delegation is a handful
   * of entries, and the scope is not on a request's hot path.
   *
   * @param user the caller's DN
   * @returns the delegated groups, empty when the option is off
   */
  async delegatedGroups(
    user: string
  ): Promise<{ dn: string; manageMembers: boolean }[]> {
    const attr = this.groupAdminAttr;
    const base = (
      this.server.loadedPlugins['ldapGroups'] as { base?: string } | undefined
    )?.base;
    if (!attr || !base) return [];
    const branches = await this.getAuthorizedBranches(user);
    if (branches.length === 0) return [];
    try {
      // As the server: the scope describes what the caller's own rules grant
      const result = (await this.server.ldap.system.search(
        {
          paged: false,
          scope: 'sub',
          filter: `(${attr}=*)`,
          attributes: ['dn', attr],
        },
        base
      )) as SearchResult;
      const groups: { dn: string; manageMembers: boolean }[] = [];
      const global = this.globalBranches();
      for (const entry of result.searchEntries ?? []) {
        const dn = String(entry.dn);
        if (this.isGlobalBranch(dn, global)) continue;
        if (delegationsIntersect(branches, this.delegationsOf(entry, attr)))
          groups.push({ dn, manageMembers: true });
      }
      return groups;
    } catch (err) {
      this.logger.error(
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        `AuthzLinid1: could not read delegated groups: ${err}`
      );
      return [];
    }
  }

  /**
   * The attributes naming the holders of each role, for
   * `GET /authz/delegations`: an empty one is a role this server does not
   * grant.
   */
  delegationAttributes(): {
    admin: string;
    helpdesk: string;
    reader: string;
    groupAdmin: string;
  } {
    return {
      admin: this.adminAttr,
      helpdesk: this.helpdeskAttr,
      reader: this.readerAttr,
      groupAdmin: this.groupAdminAttr,
    };
  }

  protected roleHolderAttributes(): string[] {
    return [this.adminAttr, this.helpdeskAttr, this.readerAttr].filter(Boolean);
  }

  /**
   * The organizations naming `dn` one of their administrators, helpdesks or
   * readers. Taking one of those accounts over grants its branches and the
   * operations its role allows, so the base refuses a caller who does not hold
   * them all with write — a helpdesk, holding write on none, may change no
   * such account at all.
   */
  protected async administeredBranches(dn: string): Promise<string[]> {
    return this.organizationsNaming([dn]);
  }

  /** The organizations giving a role to one of these DNs. */
  private async organizationsNaming(dns: string[]): Promise<string[]> {
    const orgBase = this.organizationBase();
    if (!orgBase) return [];
    const attrs = this.roleHolderAttributes();
    const terms = dns
      .map(dn => escapeLdapFilter(dn))
      .flatMap(escaped => attrs.map(attr => `(${attr}=${escaped})`));
    const filter = terms.length === 1 ? terms[0] : `(|${terms.join('')})`;
    const result = (await this.server.ldap.system.search(
      {
        paged: false,
        filter,
        attributes: ['dn'],
        scope: 'sub',
      },
      orgBase
    )) as SearchResult;
    return (result.searchEntries ?? []).map(entry => String(entry.dn));
  }

  /**
   * The organizations giving the trashed entry a role, recorded or still
   * naming one of its DNs.
   */
  protected async referencedBranches(
    dn: string,
    trashDn: string,
    references: TrashReference[]
  ): Promise<string[]> {
    const orgBase = this.organizationBase();
    if (!orgBase) return [];
    const recorded = await this.holdersIn(
      references.filter(({ dn: holder }) => isDnInBranch(holder, orgBase)),
      this.roleHolderAttributes()
    );
    return [...recorded, ...(await this.organizationsNaming([dn, trashDn]))];
  }

  protected administrationBases(): string[] {
    const orgBase = this.organizationBase();
    return orgBase
      ? [orgBase, ...this.globalBranches(), ...this.globalWriteBranches()]
      : [];
  }

  /** The branch the organizations giving roles are looked for under */
  private organizationBase(): string {
    return this.config.ldap_top_organization || this.config.ldap_base || '';
  }

  /**
   * The administrators of the global organization link any domain too: they
   * create and delete the domains (`--authz-global-write-branches`), and the
   * top organization may be a bare container nobody administers.
   */
  async mayLinkAnyDomain(user: string): Promise<boolean> {
    if (await super.mayLinkAnyDomain(user)) return true;
    const owner = this.globalOrganization();
    if (!owner) return false;
    return (await this.getUserPermissions(user, owner)).write === true;
  }

  /** The organization holding the global branches */
  private globalOrganization(): string | undefined {
    return (
      this.options(linid1Options).authz_global_organization ||
      this.config.ldap_top_organization ||
      undefined
    );
  }

  /**
   * Always: the branches this plugin grants are organizations, and what an
   * administrator manages in them is the accounts and groups whose
   * organization link names them, wherever they are stored. Judged by their
   * parent instead, a flat `ou=users` is nobody's branch, and every
   * administrator is refused every account.
   */
  protected filtersAttachedEntries(): boolean {
    return true;
  }

  protected globalBranches(): string[] {
    return this.options(linid1Options).authz_global_branch;
  }

  /**
   * Branches written and deleted in by the holders of the global
   * organization only, and read as the rest of the reference data is: the
   * mail domains, which every administrator needs to read and none but the
   * administrators of the whole directory should add or remove. Unlike
   * {@link globalBranches}, the base class's read checks do not know them: a
   * search there is filtered no more than in any other branch outside the
   * tree.
   */
  private globalWriteBranches(): string[] {
    return this.options(linid1Options).authz_global_write_branch;
  }

  private isGlobalWrite(branch: string): boolean {
    return this.globalWriteBranches().some(dn => isDnInBranch(branch, dn));
  }

  /** The organizations naming `user` a helpdesk, for the write refinement. */
  private async helpdeskBranchesOf(user: string): Promise<string[]> {
    if (!this.helpdeskAttr) return [];
    const roles = await this.rolesOf(user);
    const out: string[] = [];
    for (const [dn, role] of roles) if (role === 'helpdesk') out.push(dn);
    return out;
  }

  /**
   * The role each branch grants the caller, cached with the permissions.
   *
   * @param userDn the caller's DN
   */
  private async rolesOf(userDn: string): Promise<Map<string, BranchRole>> {
    const now = Date.now();
    const cached = this.permissionsCache.get(userDn);
    if (cached && now - cached.timestamp < this.cacheTTL) return cached.roles;
    await this.refreshUserPermissions(userDn);
    return this.permissionsCache.get(userDn)?.roles ?? new Map();
  }

  /**
   * The role a branch grants the caller, for `GET /authz/scope`: `admin`,
   * `helpdesk`, or `reader`. Only a branch {@link getAuthorizedBranches}
   * returns has one.
   *
   * @param user the caller's DN
   * @param branch one of the caller's branches
   */
  async branchRole(user: string, branch: string): Promise<string | undefined> {
    return (await this.rolesOf(user)).get(branch);
  }

  /** The schema of the flat entity holding `dn`, the most specific first. */
  private holdingSchema(dn: string): Schema | undefined {
    const flat = this.server.loadedPlugins['ldapFlatGeneric'] as
      { instances?: { base: string; schema?: Schema }[] } | undefined;
    return (flat?.instances ?? [])
      .filter(
        instance =>
          instance.schema && instance.base && isDnInBranch(dn, instance.base)
      )
      .sort(
        (left, right) =>
          normalizeDn(right.base).length - normalizeDn(left.base).length
      )[0]?.schema;
  }

  /**
   * The attributes a helpdesk may write on the account at `dn`, read from its
   * schema and the lifecycle options: the password and its reset flag (any
   * value), the lifecycle state (only the enabled and disabled values), and
   * the lock (set to lock, removed to unlock — except the administrative lock,
   * whose value is `adminLockValue`). `adminLockValue` is the sentinel SCIM
   * and the lifecycle write to deactivate an account; a helpdesk may lift only
   * a lock set after failed sign-ins, which carries the real lockout time.
   */
  private helpdeskWritable(dn: string): {
    password?: string;
    passwordReset?: string;
    status?: { attribute: string; values: string[] };
    lock?: string;
    adminLockValue?: string;
  } {
    const schema = this.holdingSchema(dn);
    const statusAttr = schema
      ? roleAttribute(schema, 'accountStatus')
      : undefined;
    const states = statusAttr
      ? schema?.attributes[statusAttr]?.states
      : undefined;
    const values = [states?.enabled, states?.disabled]
      .map(value => organizationLink(value))
      .filter((value): value is string => Boolean(value));
    const lifecycle = lifecycleAttributes(this.config);
    return {
      password: schema ? roleAttribute(schema, 'password') : undefined,
      passwordReset: schema
        ? roleAttribute(schema, 'passwordReset')
        : undefined,
      status:
        statusAttr && values.length > 0
          ? { attribute: statusAttr, values }
          : undefined,
      lock: lifecycle.lock || undefined,
      adminLockValue: lifecycle.lockValue || undefined,
    };
  }

  /**
   * Refuse a helpdesk change that is not a password reset, a lock change, or a
   * lifecycle state set to the enabled or disabled value. Anything else — any
   * other attribute, a cleared password or state, a state that is neither
   * value, a delete of anything but the lock — is refused. A lock set or lift
   * is refused when the account carries the administrative lock, which a
   * helpdesk may not touch (see {@link ADMINISTRATIVE_LOCK}).
   */
  private async assertHelpdeskChanges(
    user: string,
    changes: ModifyRequest,
    dn: string
  ): Promise<void> {
    const spec = this.helpdeskWritable(dn);
    const refuse = (what: string): never => {
      throw new AuthzRefusedError(
        `User ${user} may only reset the password, lock, or set the state ` +
          `of ${dn}, not ${what}`
      );
    };
    const same = (name: string, attr?: string): boolean =>
      Boolean(attr) && name.split(';')[0].toLowerCase() === attr!.toLowerCase();
    // The allowed state values are DNs (the schema's `enabled`/`disabled`
    // nomenclature entries); a submitted value that is not a DN normalizes to
    // nothing and matches none, so it is refused rather than compared as text.
    const sameValue = (a: string, b: string): boolean => {
      try {
        return normalizeDn(a) === normalizeDn(b);
      } catch {
        return false;
      }
    };
    const valuesOf = (value: unknown): string[] =>
      value === undefined || value === null
        ? []
        : (Array.isArray(value) ? value : [value]).map(String);
    type Kind = 'password' | 'passwordReset' | 'status' | 'lock';
    const classify = (name: string): Kind | undefined => {
      if (same(name, spec.password)) return 'password';
      if (same(name, spec.passwordReset)) return 'passwordReset';
      if (spec.status && same(name, spec.status.attribute)) return 'status';
      if (same(name, spec.lock)) return 'lock';
      return undefined;
    };

    const deletes = Array.isArray(changes.delete)
      ? changes.delete
      : Object.keys(changes.delete ?? {});
    const touchesLock =
      [changes.replace, changes.add].some(
        part =>
          part && Object.keys(part).some(name => classify(name) === 'lock')
      ) || deletes.some(name => classify(name) === 'lock');
    // Read the stored lock only when a lock change is present: a helpdesk may
    // not set over or lift the administrative lock, only a failed-sign-in one.
    // A read that fails leaves the lock unknown; the guard then fails closed.
    let lockValues: string[] = [];
    let lockUnreadable = false;
    if (touchesLock && spec.lock) {
      try {
        lockValues = await this.storedLock(dn, spec.lock);
      } catch {
        lockUnreadable = true;
      }
    }
    const guardLock = (): void => {
      if (!spec.adminLockValue) return;
      // Fail closed: an unread lock is treated as the administrative lock.
      if (lockUnreadable) refuse('change a lock that could not be read');
      // Any stored value, not only the first: an administrative lock held
      // beside another value is still administrative.
      if (lockValues.some(value => value === spec.adminLockValue))
        refuse('change the administrative lock');
    };

    const set = (name: string, raw: unknown): void => {
      const kind = classify(name);
      if (!kind) refuse(name);
      if (kind === 'lock') guardLock();
      const values = valuesOf(raw);
      // Only the lock is cleared by writing no value (an unlock); clearing a
      // password or a required state is refused.
      if (values.length === 0 && kind !== 'lock') refuse(`clear ${name}`);
      if (kind === 'status')
        for (const value of values)
          if (!spec.status!.values.some(allowed => sameValue(value, allowed)))
            refuse(`set the state to ${value}`);
    };

    for (const part of [changes.replace, changes.add])
      if (part)
        for (const [name, value] of Object.entries(part)) set(name, value);

    // A delete removes an attribute: only the lock (an unlock) is a helpdesk
    // operation, and only when it is not the administrative lock; deleting a
    // password or a state is not.
    for (const name of deletes) {
      if (classify(name) !== 'lock') refuse(`delete ${name}`);
      else guardLock();
    }
  }

  /**
   * Every lock value the account at `dn` holds. Throws when the entry cannot
   * be read, so the caller can fail closed rather than treat an unread lock as
   * absent — a lock cleared on a guess would reactivate the account.
   */
  private async storedLock(dn: string, attribute: string): Promise<string[]> {
    const result = (await this.server.ldap.system.search(
      { paged: false, scope: 'base', attributes: [attribute] },
      dn
    )) as SearchResult;
    const entry = result.searchEntries?.[0];
    if (!entry) throw new Error(`lock of ${dn} could not be read`);
    const key = Object.keys(entry).find(
      name => name.split(';')[0].toLowerCase() === attribute.toLowerCase()
    );
    const value = key ? entry[key] : undefined;
    const values =
      value === undefined || value === null
        ? []
        : Array.isArray(value)
          ? value
          : [value];
    return values.map(one =>
      Buffer.isBuffer(one) ? one.toString() : String(one)
    );
  }

  /**
   * Resolve user - for authzLinid1, convert uid to userDn via LDAP
   *
   * An account the schema marks with a state other than `enabled` is
   * refused: the identity provider may still let it sign in, and the
   * lifecycle state is the directory's way to stop it.
   */
  async resolveUser(uid: string): Promise<string | null> {
    const dn = await this.getUserDn(uid);
    if (!dn) return null;
    if (!(await this.enabled(dn)))
      throw new AuthzRefusedError(`User ${uid} is not enabled`);
    return dn;
  }

  /**
   * The attribute carrying an account's lifecycle state, and the value that
   * means enabled, from the flat entity schema holding `dn`.
   */
  private accountStatus(
    dn: string
  ): { attribute: string; enabled: string } | undefined {
    const flat = this.server.loadedPlugins['ldapFlatGeneric'] as
      { instances?: { base: string; schema?: Schema }[] } | undefined;
    const holding = (flat?.instances ?? [])
      .filter(
        instance =>
          instance.schema && instance.base && isDnInBranch(dn, instance.base)
      )
      .sort(
        (left, right) =>
          normalizeDn(right.base).length - normalizeDn(left.base).length
      );
    for (const instance of holding) {
      const attribute = roleAttribute(instance.schema, 'accountStatus');
      const value = attribute
        ? instance.schema?.attributes[attribute]?.states?.enabled
        : undefined;
      const enabled = organizationLink(value);
      if (attribute && enabled) return { attribute, enabled };
    }
    return undefined;
  }

  /**
   * Whether the account carries the enabled state, or carries no status at
   * all: an entry the schema does not manage keeps the access it had.
   */
  private async enabled(dn: string): Promise<boolean> {
    const status = this.accountStatus(dn);
    if (!status) return true;
    // As the server: the judgement's own read: as the caller, it would be
    // judged by itself. A failed read propagates, as it does for the
    // identity itself: a cached "enabled" from a failed read would reopen
    // the suspension for the whole TTL.
    const result = (await this.server.ldap.system.search(
      { paged: false, scope: 'base', attributes: [status.attribute] },
      dn
    )) as SearchResult;
    const entry = result.searchEntries?.[0];
    // The schema may spell the name in another case than the directory
    const key = Object.keys(entry ?? {}).find(
      name =>
        name.split(';')[0].toLowerCase() === status.attribute.toLowerCase()
    );
    const value = organizationLink(key ? entry?.[key] : undefined);
    return (
      value === undefined || normalizeDn(value) === normalizeDn(status.enabled)
    );
  }

  /** The account status attributes the loaded user schemas declare. */
  private statusAttributes(): string[] {
    const flat = this.server.loadedPlugins['ldapFlatGeneric'] as
      { instances?: { schema?: Schema }[] } | undefined;
    const attributes = new Set<string>();
    for (const instance of flat?.instances ?? []) {
      const attribute = roleAttribute(instance.schema, 'accountStatus');
      if (attribute) attributes.add(attribute);
    }
    return [...attributes];
  }

  /**
   * Get user DN from uid
   *
   * An identity naming several entries is refused (`AmbiguousIdentityError`)
   * rather than answered with `null`: under `--authz-unresolved-user allow`,
   * `null` means "skip authorization", so an ambiguous directory would open
   * every branch. A failed search propagates for the same reason — it used
   * to read as `null` too, and `resolveCaller` then cached it.
   */
  async getUserDn(uid: string): Promise<string | null> {
    return this.findUserDn(uid);
  }

  /**
   * Get user's permissions for a specific branch
   * Searches LDAP for organizations with twakeLocalAdminLink containing the user's DN
   */
  async getUserPermissions(
    userDn: string,
    branch: string
  ): Promise<BranchPermissions> {
    // A global branch is held by whoever holds its organization
    const owner = this.globalOrganization();
    if (this.globalBranches().some(dn => isDnInBranch(branch, dn)))
      return owner && !isDnInBranch(owner, branch)
        ? this.getUserPermissions(userDn, owner)
        : { read: false, write: false, delete: false };
    // A global write branch is written by whoever holds that organization,
    // and read by every administrator, as the rest of the reference data
    if (this.isGlobalWrite(branch)) {
      const held =
        owner && !isDnInBranch(owner, branch)
          ? await this.getUserPermissions(userDn, owner)
          : { read: false, write: false, delete: false };
      return {
        read:
          held.read || (await this.getAuthorizedBranches(userDn)).length > 0,
        write: held.write,
        delete: held.delete,
      };
    }
    return this.ownPermissions(userDn, branch);
  }

  /**
   * A user's permissions on a branch from the organizations naming them,
   * the global branches aside
   */
  private async ownPermissions(
    userDn: string,
    branch: string
  ): Promise<BranchPermissions> {
    const now = Date.now();

    // Check cache
    const cached = this.permissionsCache.get(userDn);
    if (cached && now - cached.timestamp < this.cacheTTL) {
      const branchPerms = this.findBranchPermissions(cached.branches, branch);
      if (branchPerms) {
        return branchPerms;
      }
    }

    // Refresh permissions from LDAP. What this read answers the caller
    // even when a write invalidated the cache meanwhile: answering from a
    // read that started before the write orders this request before it,
    // which is the same ordering a check-then-act write would have.
    const branches = await this.refreshUserPermissions(userDn);
    const branchPerms = this.findBranchPermissions(branches, branch);
    if (branchPerms) return branchPerms;

    // No permissions found - return default deny
    return { read: false, write: false, delete: false };
  }

  /**
   * Refresh user permissions from LDAP.
   *
   * The local-admin attribute grants read, write and delete on an
   * organization; the helpdesk and reader attributes, when configured, grant
   * read only — the helpdesk's narrow write is vetted per request by
   * {@link judgeRestrictedWrite}. A branch named by several attributes keeps
   * the union of their permissions and the strongest of their roles.
   *
   * @param userDn the administrator's DN
   * @returns the branches this lookup read, whether or not it was cached
   */
  async refreshUserPermissions(
    userDn: string
  ): Promise<Map<string, BranchPermissions>> {
    const generation = this.permissionsGeneration;
    const branches = new Map<string, BranchPermissions>();
    const roles = new Map<string, BranchRole>();
    const orgBase =
      this.config.ldap_top_organization || this.config.ldap_base || '';
    const escaped = escapeLdapFilter(userDn);

    const grant = async (
      attr: string,
      permissions: BranchPermissions,
      role: BranchRole
    ): Promise<void> => {
      if (!attr) return;
      try {
        // As the server: the caller's rights, read before any judgement
        const result = (await this.server.ldap.system.search(
          {
            paged: false,
            filter: `(${attr}=${escaped})`,
            attributes: ['dn'],
            scope: 'sub',
          },
          orgBase
        )) as SearchResult;
        for (const entry of result.searchEntries ?? []) {
          const dn = typeof entry.dn === 'string' ? entry.dn : String(entry.dn);
          const held = branches.get(dn);
          branches.set(
            dn,
            held
              ? {
                  read: held.read || permissions.read,
                  write: held.write || permissions.write,
                  delete: held.delete || permissions.delete,
                }
              : { ...permissions }
          );
          const previous = roles.get(dn);
          if (!previous || ROLE_RANK[role] > ROLE_RANK[previous])
            roles.set(dn, role);
        }
      } catch (err) {
        this.logger.error(
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          `Failed to refresh ${attr} permissions for user ${userDn}: ${err}`
        );
      }
    };

    if (orgBase) {
      await grant(
        this.adminAttr,
        { read: true, write: true, delete: true },
        'admin'
      );
      await grant(
        this.helpdeskAttr,
        { read: true, write: false, delete: false },
        'helpdesk'
      );
      await grant(
        this.readerAttr,
        { read: true, write: false, delete: false },
        'reader'
      );
    }

    // A reader or helpdesk role must only widen access, never narrow it.
    // Because the most specific branch wins, naming an administrator reader
    // or helpdesk of a sub-organization they already administer through a
    // parent would otherwise demote them there. Give every branch the floor
    // of the branches that enclose it: an enclosing write/delete grant flows
    // down, so the caller keeps on the narrower branch at least what they
    // hold above it. Its role is the strongest of the roles held on it and on
    // every enclosing branch, even when no permission flag changes: a
    // helpdesk of the parent named reader of a child keeps its helpdesk write
    // there (authorizeModifyWrite), so the child reports `helpdesk`.
    // A reader of a parent stays a reader of the child.
    for (const [dn, permissions] of branches) {
      // Only a reader or helpdesk branch can be widened: an administrator
      // branch already holds every right, so nothing above raises it.
      const role = roles.get(dn);
      if (role !== 'reader' && role !== 'helpdesk') continue;
      for (const [enclosing, enclosingPermissions] of branches) {
        if (enclosing === dn || !this.within(dn, enclosing)) continue;
        permissions.read ||= enclosingPermissions.read;
        permissions.write ||= enclosingPermissions.write;
        permissions.delete ||= enclosingPermissions.delete;
        const enclosingRole = roles.get(enclosing);
        const held = roles.get(dn);
        if (
          enclosingRole &&
          (!held || ROLE_RANK[enclosingRole] > ROLE_RANK[held])
        )
          roles.set(dn, enclosingRole);
      }
    }

    // A write invalidated the map while this refresh was searching: what
    // was read may predate it, and the next call must search again.
    if (generation === this.permissionsGeneration)
      this.permissionsCache.set(userDn, {
        branches,
        roles,
        timestamp: Date.now(),
      });
    return branches;
  }

  /**
   * Get list of branches user has access to
   */
  async getAuthorizedBranches(userDn: string): Promise<string[]> {
    const now = Date.now();

    // Check cache
    const cached = this.permissionsCache.get(userDn);
    if (!cached || now - cached.timestamp >= this.cacheTTL) {
      return Array.from((await this.refreshUserPermissions(userDn)).keys());
    }

    return Array.from(cached.branches.keys());
  }

  /**
   * The organizations a caller reads, for the audit History, which scopes its
   * records by the organization each one carries: the judgement the search
   * filter makes of an account by its link. The global branches are the
   * exception, judged by their own rules wherever they sit: the audit records
   * any change touching one with no organization.
   *
   * `global` lets the caller also read the records that carry no
   * organization. Only a caller holding the base or the top organization, and
   * reading every global branch, is global. See
   * `docs/usage/plugins/ldap/audit.md`.
   *
   * @returns undefined when this plugin does not place the caller
   * @throws AuthzRefusedError when the caller is refused, as by every hook
   */
  async readableScope(
    req: DmRequest
  ): Promise<{ branches: string[]; global: boolean } | undefined> {
    if (this.shouldSkipAuthorization(req)) return undefined;
    const user = await this.resolveCaller(req);
    if (!user) return undefined;
    const branches = await this.getAuthorizedBranches(user);
    const top = this.config.ldap_top_organization;
    const holdsTree = branches.some(
      branch =>
        isDnInBranch(this.server.ldap.base, branch) ||
        (top ? isDnInBranch(top, branch) : false)
    );
    let global = holdsTree;
    for (const branch of holdsTree ? this.globalBranches() : [])
      if ((await this.getUserPermissions(user, branch)).read !== true)
        global = false;
    return { branches, global };
  }

  /** The organizations naming the user an administrator */
  ruleBranches(userDn: string): Promise<string[]> {
    return this.getAuthorizedBranches(userDn);
  }

  /**
   * The caller's rights on a branch: see {@link mostSpecificBranchRule}.
   */
  private findBranchPermissions(
    branchPerms: Map<string, BranchPermissions>,
    targetBranch: string
  ): BranchPermissions | null {
    return mostSpecificBranchRule(branchPerms.entries(), targetBranch);
  }
}
