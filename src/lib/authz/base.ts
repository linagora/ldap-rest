/**
 * @module lib/authz/base
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * Base class for authorization plugins
 * Provides common functionality for permission-based access control
 * @group Libraries
 */
import type { SearchOptions } from 'ldapts';

import DmPlugin, { type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import type { BranchPermissions } from '../../config/args.js';
import { roleAttribute, type Schema } from '../../config/schema.js';
import type { Hooks, TransitHandOver } from '../../hooks.js';
import {
  assertIdentityMode,
  identityFor,
  type DmRequest,
} from '../auth/base.js';
import type {
  AttributesList,
  ModifyRequest,
  SearchResult,
} from '../ldapActions.js';
import {
  AmbiguousIdentityError,
  AuthzRefusedError,
  BadRequestError,
  ServiceUnavailableError,
} from '../errors.js';
import { filterAttributeKey } from '../ldapFilter.js';
import type { SchemaIndex } from '../ldapSchema.js';
import type { TrashReference } from '../trashSnapshot.js';
import {
  escapeLdapFilter,
  getParentDn,
  getRdn,
  isDnInBranch,
  knownAttributeName,
  normalizeDn,
  organizationLink,
  parseDn,
  rdnValuesOf,
} from '../utils.js';

import { authzFor, servesRequest } from './composition.js';
import {
  TRANSIT_NOTE_MAX_LENGTH,
  keptTransitAddress,
  transitAddressAttributes,
  transitTargetBases,
  type TransitAddressAttributes,
} from './transit.js';

/**
 * Whether two DNs name the same entry, as the directory reads them.
 *
 * @param a one DN
 * @param b the other
 * @returns true when they normalize to the same string
 */
function sameDn(a: string, b: string): boolean {
  if (!a || !b) return false;
  try {
    return normalizeDn(a) === normalizeDn(b);
  } catch {
    return false;
  }
}

/**
 * The rule of the most specific configured branch holding `target`.
 *
 * Branches are compared as DNs, whatever the case and spacing a rule or the
 * directory spells them in. Among one subject's rules, the narrowest branch
 * holding the target applies: a rule on `ou=payroll,ou=acme` takes over from
 * one on `ou=acme` for everything below it, whichever was written first.
 * Rules of different subjects (a user and their groups) are combined by the
 * caller.
 *
 * @param rules the subject's rules, by branch
 * @param target the branch judged
 * @returns the rule that applies, or null when no branch holds the target
 */
export function mostSpecificBranchRule<T>(
  rules: Iterable<[string, T]>,
  target: string
): T | null {
  let found: T | null = null;
  let depth = -1;
  for (const [branch, rule] of rules) {
    if (!isDnInBranch(target, branch)) continue;
    // RDN by RDN: an escaped comma inside a value is not a separator
    const parts = parseDn(branch).length;
    if (parts > depth) [found, depth] = [rule, parts];
  }
  return found;
}

/**
 * Abstract base class for authorization plugins
 * Provides common utility methods and interface for LDAP-based authorization
 */
export default abstract class AuthzBase extends DmPlugin {
  /**
   * Searches whose projection we widened to carry the organization link.
   *
   * The filter cannot ask `opts` whether the caller wanted the attribute: by
   * then `opts` is the widened one and would answer yes about an attribute
   * we added ourselves. A mark on the options keeps the question answerable.
   *
   * A symbol key rather than a set of the objects touched: authorization
   * judges a search before any other plugin, and one rewriting it after —
   * `twake/tombstone` narrows the filter of a SCIM search — hands on a copy.
   * An object spread copies the key; a set would no longer know the copy.
   */
  protected static readonly widenedForLink = Symbol('widened for the link');

  /** Searches widened to carry `objectClass`, by the same means and for the same reason. */
  protected static readonly widenedForObjectClass = Symbol(
    'widened for object classes'
  );

  roles: Role[] = ['authz'] as const;
  cacheTTL!: number;

  /** What `--authz-unresolved-user` accepts. */
  private static readonly UNRESOLVED_POLICIES = ['deny', 'allow'] as const;

  /**
   * @param server DM object
   */
  constructor(server: DM) {
    super(server);
    // Refused here rather than read leniently at request time: the option
    // decides whether an identity the model cannot place is refused, and
    // `Allow`, `true` or a trailing space would all have meant `deny` in
    // silence — 403s for everyone, with nothing saying the value was not
    // understood.
    assertIdentityMode(this.config, this.constructor.name);
    // Its shape here, its names once the authenticators are loaded
    // (`assertAuthzComposition`).
    authzFor(this.config, this.constructor.name);
    const policy = (this.config.authz_unresolved_user as string) ?? 'deny';
    if (
      !(AuthzBase.UNRESOLVED_POLICIES as readonly string[]).includes(policy)
    ) {
      throw new Error(
        `${this.constructor.name}: unknown --authz-unresolved-user ` +
          `"${policy}". Known: ${AuthzBase.UNRESOLVED_POLICIES.join(', ')}.`
      );
    }
    this.assertTransitAddress();
    // The organizations a hand-over names follow them when they move
    this.organizationPointers = [
      this.transitAddress()?.target,
      this.transitOriginAttribute(),
    ].filter((attribute): attribute is string => !!attribute);
    // Said rather than refused: several authorization plugins share one
    // configuration, and only some of them judge by attachment.
    if (this.config.authz_transit_branch && !this.filtersAttachedEntries())
      this.logger.warn(
        `${this.constructor.name}: --authz-transit-branch is ignored, ` +
          'entries are not judged by their attachment here ' +
          '(--authz-filter-attached-entries)'
      );
  }

  /**
   * Whether a search asked for this attribute.
   *
   * No projection at all means every user attribute, and so does `*`. `+`
   * does not: it asks for the operational attributes, and the organization
   * link is a user attribute — a search for `+` alone comes back without it,
   * which is the very case the filter cannot judge, since an entry that
   * arrived without its link looks attached to nothing.
   */
  protected static wantsAttribute(
    opts: SearchOptions | undefined,
    attr: string
  ): boolean {
    const asked = opts?.attributes;
    if (asked === undefined) return true;
    const list = (Array.isArray(asked) ? asked : [asked]).map(a =>
      String(a).toLowerCase()
    );
    if (list.length === 0) return true;
    if (list.includes('*')) return true;
    return list.includes(attr.toLowerCase());
  }

  /**
   * Extract the branch DN to check permissions against
   * For a DN like "uid=user,ou=users,ou=org,dc=example,dc=com"
   * we need to check permissions on the parent branch
   *
   * Handles escaped commas in DN values (e.g., "cn=Smith\, John")
   */
  extractBranchDn(dn: string): string {
    return getParentDn(dn);
  }

  /**
   * Whether an entry attached to an organization is judged by that
   * organization rather than by the branch it is stored in:
   * `--authz-filter-attached-entries`, off by default.
   */
  protected filtersAttachedEntries(): boolean {
    return Boolean(this.config.authz_filter_attached_entries);
  }

  /**
   * Whether this plugin judges entries by their organization link: a plugin
   * writing entries in an organization's branch gives them one then.
   */
  judgesByAttachment(): boolean {
    return this.filtersAttachedEntries();
  }

  /**
   * Branches the broad read of `filtersAttachedEntries` leaves out: there,
   * only a caller holding the branch reads. None unless a plugin names some.
   */
  protected globalBranches(): string[] {
    return [];
  }

  /**
   * Why `user` may not search under `base`, or `undefined` when they may:
   * the judgement of `ldapsearchrequest`, for `authzScope` to ask it of a
   * branch without searching it.
   *
   * Filtering, a search is granted broadly — the groups, the nomenclatures,
   * the entries attached to the caller's branches — and what is held to a
   * branch is judged one entry at a time by `ldapsearchfilter`: an account by
   * its link, an organization by the branch it sits in. Only a global branch
   * asks for the branch itself. Otherwise the branch decides. Where a branch
   * is a tenant rather than a department, letting a listing cross it is
   * letting a customer read another.
   *
   * @param user the caller's DN
   * @param base the base of the search
   * @returns the end of the refusal's message, after the caller's name
   */
  async searchRefusal(user: string, base: string): Promise<string | undefined> {
    if (this.filtersAttachedEntries()) {
      if ((await this.getAuthorizedBranches(user)).length === 0)
        return 'administers no branch';
      if (!this.globalBranches().some(branch => isDnInBranch(base, branch)))
        return undefined;
    }
    return (await this.getUserPermissions(user, base)).read
      ? undefined
      : `does not have read permission for branch ${base}`;
  }

  /**
   * What taking an entry out of a branch, by a move or a rename, asks of the
   * caller there. Removing an entry from a branch is as much a write to that
   * branch as deleting it, and the destination is judged on `write`; so the
   * source asks for `delete`, not the `read` every administrator may hold by
   * default. Otherwise read on a branch would be enough to move its entries
   * (or a whole subtree) into a branch the caller writes, and take them over
   * under the destination's rules. A model that means read to be enough
   * overrides this.
   */
  protected sourcePermission(_branch: string): keyof BranchPermissions {
    return 'delete';
  }

  /**
   * `dn` as the directory names it, read as the server. OpenLDAP reads a DN
   * through its schema and matching rules — `2.5.4.11=payroll`,
   * `ou=payroll\20` and `ou=payroll` are one entry — further than a text
   * comparison can follow, so a write is judged on the entry it acts on,
   * by the name the rules know it by. An entry that is not there keeps the
   * spelling given: the write fails on it anyway.
   */
  protected async storedDn(dn: string): Promise<string> {
    try {
      // As the server: the judgement's own read: as the caller, it would be judged by itself
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['1.1'] },
        dn
      )) as SearchResult;
      const found = res.searchEntries?.[0]?.dn;
      if (found) return String(found);
    } catch (err) {
      // A DN the client wrote wrongly is a 400, and keeps the write from
      // going on to a spelling the rules do not know
      if ((err as { code?: unknown })?.code === 34)
        throw new BadRequestError(`Invalid DN: ${dn}`);
      // Any other failure might not stop the write that follows, judged
      // then on a spelling the rules may not know: refused, as the outage
      // it is rather than a denial. Recognized by its code alone, not by a
      // message that may echo the DN asked for.
      if ((err as { code?: unknown })?.code !== 32) {
        // The directory's diagnostic stays here: SCIM hands the message on
        this.logger.error(
          `${this.name}: ${dn} could not be read to be authorized: ${String(err)}`
        );
        throw new ServiceUnavailableError('Directory unavailable');
      }
    }
    return dn;
  }

  /**
   * Whether the directory holds `dn`, read as the server: as the caller, the
   * read would be judged by itself. Only a missing entry is `false`: any
   * other failure is the outage it is, as in {@link storedDn}.
   */
  protected async entryExists(dn: string): Promise<boolean> {
    try {
      // As the server: the judgement's own read: as the caller, it would be judged by itself
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['1.1'] },
        dn
      )) as SearchResult;
      return (res.searchEntries?.length ?? 0) > 0;
    } catch (err) {
      if ((err as { code?: unknown })?.code === 32) return false;
      this.logger.error(
        `${this.name}: ${dn} could not be read to be authorized: ${String(err)}`
      );
      throw new ServiceUnavailableError('Directory unavailable');
    }
  }

  /**
   * The organization a judgement stands on when it reads one in an entry:
   * the organization an entry is linked to, or the one a hand-over is
   * addressed to. That DN while the directory holds it; once it names
   * nothing, the top organization, so that only an administrator of the
   * whole tree may act on what it governs.
   *
   * Such a DN is copied into entries, and a move or a delete of the
   * organization can leave a copy behind: a write that failed (a `207`), an
   * attribute nothing follows, a race. Judged as it stands, the former DN of
   * a moved organization sits under its former parent, whose administrators
   * would gain what it governs, and its new administrators would lose it.
   * Whatever left it there, a DN naming nothing grants nothing.
   *
   * The DN comes back as the directory names it, as {@link storedDn} gives
   * it: one read for both.
   *
   * @param dn the organization read in the entry, or written by the request
   * @param written whether the request writes it: a malformed DN is then
   *   the client's error, a `400`, rather than an organization naming nothing
   * @returns the branch to judge on
   * @throws ServiceUnavailableError when the directory cannot tell
   * @throws BadRequestError for a malformed DN the request writes
   */
  protected async standingOrganization(
    dn: string,
    written = false
  ): Promise<string> {
    try {
      // As the server: the judgement's own read: as the caller, it would be judged by itself
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['1.1'] },
        dn
      )) as SearchResult;
      const found = res.searchEntries?.[0]?.dn;
      if (found) return String(found);
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      if (code === 34 && written)
        throw new BadRequestError(`Invalid DN: ${dn}`);
      if (code !== 32 && code !== 34) {
        this.logger.error(
          `${this.name}: ${dn} could not be read to be authorized: ${String(err)}`
        );
        throw new ServiceUnavailableError('Directory unavailable');
      }
    }
    const top =
      this.config.ldap_top_organization || this.config.ldap_base || dn;
    this.logger.warn(
      `${this.name}: ${dn} names no entry: what it governs is judged on ${top}`
    );
    return top;
  }

  /**
   * A DN about to be written, under its parent as the directory names it:
   * see {@link storedDn}.
   */
  protected async storedParent(dn: string): Promise<string> {
    const parent = getParentDn(dn);
    if (parent === dn) return dn;
    return `${getRdn(dn)},${await this.storedDn(parent)}`;
  }

  /**
   * The branch a write is judged against.
   *
   * An account is stored in the same `ou=users` as everyone else, so its
   * parent says nothing about who may touch it: what governs it is the
   * organization it is attached to, which is read from the stored entry. An
   * entry attached nowhere falls back to its parent, which is what an
   * organization or a nomenclature value wants.
   *
   * Creation is not routed through here on purpose: `ldapaddrequest` reads
   * the link off the entry being written and is not behind the flag, so
   * unifying the two would judge an add on `ou=users` whenever the flag is
   * off — a relaxation in the default configuration.
   */
  protected async effectiveBranch(dn: string): Promise<string> {
    const linkAttr = this.config.ldap_organization_link_attribute;
    if (!linkAttr || !this.filtersAttachedEntries())
      return this.extractBranchDn(dn);

    let link: string | undefined;
    try {
      // As the server: the judgement's own read: as the caller, it would be judged by itself
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: [linkAttr] },
        dn
      )) as SearchResult;
      const stored = organizationLink(
        AuthzBase.valuesOf(
          res.searchEntries?.[0],
          linkAttr,
          await this.attributeTypes()
        )
      );
      if (stored) link = stored;
    } catch {
      // Unreadable or absent: fall back to the parent, which is what an
      // entry with no organization of its own is judged on anyway.
    }
    return link ? this.standingOrganization(link) : this.extractBranchDn(dn);
  }

  /**
   * The flat branches holding entries that are not branches of their own:
   * the user, group and other schema-driven stores. An entry created there is
   * judged on the organization it links to, not on the store it lands in.
   */
  private flatBases(): string[] {
    const bases: string[] = [];
    const flat = this.server.loadedPlugins['ldapFlatGeneric'] as
      { instances?: { base?: string }[] } | undefined;
    for (const instance of flat?.instances ?? [])
      if (instance.base) bases.push(instance.base);
    const groups = this.server.loadedPlugins['ldapGroups'] as
      { base?: string } | undefined;
    // Without `--ldap-group-base` the plugin falls back to `--ldap-base`:
    // that is the directory root, not a flat store holding groups.
    if (groups?.base && this.config.ldap_group_base) bases.push(groups.base);
    const bulk = this.server.loadedPlugins['ldapBulkImport'] as
      { bases?: () => string[] } | undefined;
    if (typeof bulk?.bases === 'function')
      // A bulk import base at the directory root, or under the top
      // organization, is a branch of the tree itself, not a flat store
      // holding attached entries: the same rule as the groups base above. A
      // row imported there would be judged on its link alone.
      bases.push(
        ...bulk
          .bases()
          .filter(
            base =>
              !sameDn(base, this.config.ldap_base || '') &&
              !isDnInBranch(base, this.config.ldap_top_organization || '')
          )
      );
    if (this.config.ldap_users_base) bases.push(this.config.ldap_users_base);
    if (this.config.ldap_group_base) bases.push(this.config.ldap_group_base);
    if (this.config.applicative_account_base)
      bases.push(this.config.applicative_account_base);
    if (this.config.external_members_branch)
      bases.push(this.config.external_members_branch);
    if (this.config.scim_user_base) bases.push(this.config.scim_user_base);
    if (this.config.scim_group_base) bases.push(this.config.scim_group_base);
    // The conventional stores when no plugin or option names them: a
    // deployment without `ldapFlatGeneric` still keeps users and groups there.
    if (this.config.ldap_base) {
      bases.push(`ou=users,${this.config.ldap_base}`);
      bases.push(`ou=groups,${this.config.ldap_base}`);
    }
    return bases;
  }

  /** Whether `dn` is one of the flat branches an attached entry lands in. */
  private isFlatBase(dn: string): boolean {
    let target: string;
    try {
      target = normalizeDn(dn);
    } catch {
      return false;
    }
    return this.flatBases().some(base => {
      try {
        return normalizeDn(base) === target;
      } catch {
        return false;
      }
    });
  }

  /**
   * The organization entries are handed over through between
   * administrators: `--authz-transit-branch`. It only means something when
   * entries are judged by their attachment, and is `undefined` otherwise.
   */
  transitBranch(): string | undefined {
    if (!this.filtersAttachedEntries()) return undefined;
    const dn = String(this.config.authz_transit_branch ?? '').trim();
    return dn.length > 0 ? dn : undefined;
  }

  /**
   * Whether an organization link leaves its entry in transit: attached to
   * the transit branch, or to nothing at all. An account created by another
   * tool than this one often carries no link, and every administrator can
   * see it; in transit, one of them can also claim it.
   *
   * @param link the link the entry carries, `undefined` for none
   * @param key the transit branch as {@link transitKey} gives it
   */
  protected inTransit(
    link: string | undefined,
    key: string | undefined = this.transitKey()
  ): boolean {
    // No link counts as in transit only where a transit branch is
    // configured. Without one, such an entry is judged on its parent, not
    // claimable by any administrator with write on the destination alone.
    if (link === undefined) return key !== undefined;
    return key !== undefined && normalizeDn(link) === key;
  }

  /**
   * Whether the stored entry at `dn` is an organization of the tree: under
   * `--ldap-top-organization` and carrying one of `--ldap-organization-class`.
   *
   * An organization carries no link and is judged by the branch it sits in.
   * Without this, {@link inTransit} reads its missing link as "in transit",
   * and the modify hook would let any administrator relink it with write on
   * the destination alone, then name themselves its administrator. Read as
   * the server; under the top organization but unreadable, judged as an
   * organization, so the write falls back to its branch rather than transit.
   */
  protected async isStoredOrganization(dn: string): Promise<boolean> {
    const top = this.config.ldap_top_organization;
    if (!top || !isDnInBranch(dn, top)) return false;
    const organizationClasses = (this.config.ldap_organization_class ?? [])
      .filter(name => name.toLowerCase() !== 'top')
      .map(name => name.toLowerCase());
    if (organizationClasses.length === 0) return true;
    try {
      // As the server: the judgement's own read, before the write is judged
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['objectClass'] },
        dn
      )) as SearchResult;
      const entry = res.searchEntries[0];
      if (!entry) return true;
      const classes = AuthzBase.valuesOf(entry, 'objectClass').map(name =>
        name.toLowerCase()
      );
      return organizationClasses.some(name => classes.includes(name));
    } catch {
      return true;
    }
  }

  /**
   * The attribute an entry in transit keeps the organization it was handed
   * over from in: `--authz-transit-origin-attribute`, with a transit branch
   * to hand it over through. `undefined` records nothing.
   */
  protected transitOriginAttribute(): string | undefined {
    if (this.transitBranch() === undefined) return undefined;
    const name = String(
      this.config.authz_transit_origin_attribute ?? ''
    ).trim();
    return name.length > 0 ? name : undefined;
  }

  /**
   * Refuse an addressed hand-over configured so that it cannot work: one of
   * its two attributes without the other, no transit branch to hand over
   * through, or an attribute the server already writes for something else.
   */
  private assertTransitAddress(): void {
    const target = String(
      this.config.authz_transit_target_attribute ?? ''
    ).trim();
    const note = String(this.config.authz_transit_note_attribute ?? '').trim();
    const where = `${this.constructor.name}: `;
    const bases = (this.config.authz_transit_target_base ?? [])
      .map(base => String(base).trim())
      .filter(Boolean);
    if (!target && !note) {
      if (bases.length > 0)
        throw new Error(
          where +
            '--authz-transit-target-base needs ' +
            '--authz-transit-target-attribute and ' +
            '--authz-transit-note-attribute'
        );
      return;
    }
    if (!target || !note)
      throw new Error(
        where +
          '--authz-transit-target-attribute and ' +
          '--authz-transit-note-attribute go together: set both or neither'
      );
    if (!String(this.config.authz_transit_branch ?? '').trim())
      throw new Error(
        where +
          '--authz-transit-target-attribute and ' +
          '--authz-transit-note-attribute need --authz-transit-branch'
      );
    const taken = [
      this.config.ldap_organization_link_attribute,
      this.config.ldap_organization_path_attribute,
      this.config.authz_transit_origin_attribute,
    ]
      .map(name =>
        String(name ?? '')
          .trim()
          .toLowerCase()
      )
      .filter(Boolean);
    if (
      target.toLowerCase() === note.toLowerCase() ||
      [target, note].some(name => taken.includes(name.toLowerCase()))
    )
      throw new Error(
        where +
          '--authz-transit-target-attribute and ' +
          '--authz-transit-note-attribute must name two attributes of ' +
          'their own, not each other, the organization link or path, or ' +
          'the transit origin'
      );
    this.assertTransitTargetBases(bases);
  }

  /**
   * Refuse a `--authz-transit-target-base` that would let senders search
   * outside the organizations: one that is no DN, lies outside the top
   * organization, or within the transit branch, which is no addressee.
   *
   * @param bases the bases, trimmed
   */
  private assertTransitTargetBases(bases: string[]): void {
    const top = String(this.config.ldap_top_organization ?? '').trim();
    const transit = String(this.config.authz_transit_branch ?? '').trim();
    for (const base of bases) {
      let allowed: boolean;
      try {
        allowed =
          !!top &&
          isDnInBranch(base, top) &&
          !(transit && isDnInBranch(base, transit));
      } catch {
        allowed = false;
      }
      if (!allowed)
        throw new Error(
          `${this.constructor.name}: --authz-transit-target-base ${base} ` +
            'must be an organization under --ldap-top-organization, ' +
            'outside the transit branch'
        );
    }
  }

  /**
   * The attributes an entry in transit keeps its addressee and note in:
   * `--authz-transit-target-attribute` and `--authz-transit-note-attribute`,
   * with a transit branch to hand it over through. `undefined` addresses
   * nothing.
   */
  transitAddress(): TransitAddressAttributes | undefined {
    if (this.transitBranch() === undefined) return undefined;
    return transitAddressAttributes(this.config);
  }

  /**
   * Where any sender searches the organization they hand an entry over to,
   * by name and path only: `--authz-transit-target-base`, when this plugin
   * keeps the addressee ({@link transitAddress}). Empty otherwise.
   */
  transitTargetBases(): string[] {
    if (!this.transitAddress()) return [];
    return transitTargetBases(this.config);
  }

  /**
   * Refuse authorization plugins keeping a hand-over's address in
   * different attributes: see {@link keptTransitAddress}. Refuse too a
   * `--authz-transit-target-base` nothing serves: the search it opens is
   * `core/auth/authzScope`'s route, and without it the option does nothing.
   */
  assertComposition(): void {
    keptTransitAddress(this.server.loadedPlugins);
    if (
      this.transitTargetBases().length > 0 &&
      !this.server.loadedPlugins['authzScope']
    )
      throw new Error(
        `${this.constructor.name}: --authz-transit-target-base needs ` +
          'core/auth/authzScope, which serves the addressee search'
      );
  }

  /** Whether a modify names an attribute, whatever case it spells it in. */
  private static changesName(
    changes: ModifyRequest,
    attr: string,
    parts: ('add' | 'replace' | 'delete')[] = ['add', 'replace', 'delete']
  ): boolean {
    const key = attr.toLowerCase();
    return parts.some(part => {
      const list = changes[part];
      if (!list) return false;
      const names = Array.isArray(list) ? list : Object.keys(list);
      return names.some(name => name.split(';')[0].toLowerCase() === key);
    });
  }

  /**
   * The organization a hand-over is addressed to, as the directory names it.
   *
   * Any organization of the tree: the sender needs no right on it. Read as
   * the server for that reason, and refused alike whether it is missing or
   * is something else, so that a sender learns nothing more of an entry
   * they may not read than that it is no organization. The transit branch
   * is no addressee: an entry handed over to it is for anyone.
   *
   * @throws BadRequestError when `dn` names no organization
   */
  private async addresseeOrganization(dn: string): Promise<string> {
    const refused = new BadRequestError(`${dn} is not an organization`);
    const top = this.config.ldap_top_organization;
    let inTree: boolean;
    try {
      inTree = !!top && isDnInBranch(dn, top);
    } catch {
      throw refused;
    }
    if (!inTree) throw refused;
    let entry: AttributesList | undefined;
    try {
      // As the server: the addressee is any organization, readable or not
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['objectClass'] },
        dn
      )) as SearchResult;
      entry = res.searchEntries[0];
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      if (code === 32 || code === 34) throw refused;
      this.logger.error(
        `${this.name}: ${dn} could not be read as an addressee: ${String(err)}`
      );
      throw new ServiceUnavailableError('Directory unavailable');
    }
    if (!entry) throw refused;
    const organizationClasses = (this.config.ldap_organization_class ?? [])
      .map(name => name.toLowerCase())
      .filter(name => name !== 'top');
    const classes = AuthzBase.valuesOf(entry, 'objectClass').map(name =>
      name.toLowerCase()
    );
    if (
      organizationClasses.length > 0 &&
      !organizationClasses.some(name => classes.includes(name))
    )
      throw refused;
    const stored = String(entry.dn);
    if (this.inTransit(stored))
      throw new BadRequestError(
        'The transit branch is not an addressee: hand the entry over ' +
          'without one to leave it to any administrator'
      );
    return stored;
  }

  /**
   * A modify with the address of a hand-over checked and kept: the
   * organization an entry in transit is for, and the note for it.
   *
   * Both are written only on an entry the write leaves in transit; the
   * addressee must be an organization, kept as the directory names it, and
   * the note one value of at most {@link TRANSIT_NOTE_MAX_LENGTH}
   * characters. A move out of transit removes both, and so does a hand-over
   * for what it does not write: an entry arrives in transit with the
   * address its sender gives it, or none.
   *
   * @param dn the entry modified
   * @param changes the modify as it stands
   * @returns the modify, with the addressee as stored and the removals added
   * @throws BadRequestError for an address the write may not give
   */
  protected async recordTransitAddress(
    dn: string,
    changes: ModifyRequest
  ): Promise<ModifyRequest> {
    const address = this.transitAddress();
    const linkAttr = this.config.ldap_organization_link_attribute;
    if (!address || !linkAttr) return changes;

    const given = (attr: string): string[] => [
      ...AuthzBase.valuesOf(changes.replace, attr),
      ...AuthzBase.valuesOf(changes.add, attr),
    ];
    const targets = given(address.target);
    const notes = given(address.note);
    const writes = targets.length > 0 || notes.length > 0;
    const relinks = AuthzBase.changesName(changes, linkAttr);
    if (!relinks && !writes) return changes;

    let stored: AttributesList | undefined;
    try {
      // As the server: the server's bookkeeping of a hand-over, not the caller's read
      const res = (await this.server.ldap.system.search(
        {
          paged: false,
          scope: 'base',
          attributes: [linkAttr, address.target, address.note],
        },
        dn
      )) as SearchResult;
      stored = res.searchEntries[0];
    } catch (err) {
      // A missing entry fails the write anyway. An address cannot be judged
      // unread, so its write is refused; a move goes on as the origin's
      // does, its stale address left: nothing reads it outside transit, and
      // the next hand-over removes what it does not write.
      if (writes && (err as { code?: unknown })?.code !== 32)
        throw new ServiceUnavailableError('Directory unavailable');
    }
    if (!stored) return changes;

    const from = organizationLink(AuthzBase.valuesOf(stored, linkAttr));
    const next = AuthzBase.changesName(changes, linkAttr, ['add', 'replace'])
      ? organizationLink(given(linkAttr))
      : relinks
        ? undefined
        : from;
    const wasInTransit = this.inTransit(from);
    const goesInTransit = this.inTransit(next);

    let out = changes;
    if (writes) {
      // An organization carries no link, which reads as "in transit"
      if (
        !goesInTransit ||
        (next === undefined && (await this.isStoredOrganization(dn)))
      )
        throw new BadRequestError(
          `${address.target} and ${address.note} are written only on an ` +
            'entry left in transit'
        );
      if (targets.length > 1 || notes.length > 1)
        throw new BadRequestError(
          `${address.target} and ${address.note} hold one value each`
        );
      if ([...targets, ...notes].some(value => value.trim() === ''))
        throw new BadRequestError(
          `${address.target} and ${address.note} cannot hold an empty value`
        );
      if (notes.length > 0 && [...notes[0]].length > TRANSIT_NOTE_MAX_LENGTH)
        throw new BadRequestError(
          `${address.note} holds at most ${TRANSIT_NOTE_MAX_LENGTH} characters`
        );
      if (targets.length > 0) {
        const target = await this.addresseeOrganization(targets[0]);
        const spell = (
          list: AttributesList | undefined
        ): AttributesList | undefined =>
          list &&
          Object.fromEntries(
            Object.entries(list).map(([name, value]) => [
              name,
              name.split(';')[0].toLowerCase() === address.target.toLowerCase()
                ? target
                : value,
            ])
          );
        out = {
          ...out,
          ...(out.add ? { add: spell(out.add) } : {}),
          ...(out.replace ? { replace: spell(out.replace) } : {}),
        };
      }
    }

    // Deleting an attribute the entry does not hold is an LDAP error.
    if (relinks && (!goesInTransit || !wasInTransit)) {
      const stale = [address.target, address.note].filter(
        attr =>
          AuthzBase.valuesOf(stored, attr).length > 0 &&
          !AuthzBase.changesName(out, attr)
      );
      if (stale.length > 0)
        out = {
          ...out,
          delete: Array.isArray(out.delete)
            ? [...out.delete, ...stale]
            : {
                ...out.delete,
                ...Object.fromEntries(stale.map(attr => [attr, []])),
              },
        };
    }
    return out;
  }

  /**
   * Announce, once the write has landed, an entry handed over in transit to
   * an organization: `onTransitHandOver`, for a subscriber to tell its
   * administrators.
   *
   * Every authorization plugin judging by attachment sees the same write,
   * so the first to see it announces it, and the others find it announced.
   */
  private announceHandOver(
    dn: string,
    changes: ModifyRequest,
    context: TransitHandOver['context'] | undefined
  ): void {
    const address = this.transitAddress();
    if (!address || AuthzBase.announced.has(changes)) return;
    // The server's own bookkeeping hands nothing over: an organization
    // moved, and the hand-overs addressed to it follow it
    if (context?.bookkeeping) return;
    const target = organizationLink([
      ...AuthzBase.valuesOf(changes.replace, address.target),
      ...AuthzBase.valuesOf(changes.add, address.target),
    ]);
    if (!target) return;
    AuthzBase.announced.add(changes);
    const note = [
      ...AuthzBase.valuesOf(changes.replace, address.note),
      ...AuthzBase.valuesOf(changes.add, address.note),
    ][0];
    this.hookBus.notify('onTransitHandOver', {
      dn,
      target,
      ...(note !== undefined ? { note } : {}),
      context: context ?? {},
    });
  }

  /** The writes {@link announceHandOver} announced already. */
  private static readonly announced = new WeakSet<ModifyRequest>();

  /**
   * A modify that changes an entry's organization link, with the origin of
   * a hand-over recorded: put in transit, the entry keeps the organization
   * it leaves in {@link transitOriginAttribute}; claimed out of it, it loses
   * it. The administrator who claims it can then tell where it comes from.
   *
   * The changes are left alone when they already name the attribute, and
   * when the stored entry cannot be read: a failed read must not cost the
   * move itself, which is judged elsewhere.
   *
   * @param dn the entry modified
   * @param changes the modify as it stands
   * @returns the modify, with the origin set or removed
   */
  protected async recordTransitOrigin(
    dn: string,
    changes: ModifyRequest
  ): Promise<ModifyRequest> {
    const origin = this.transitOriginAttribute();
    const linkAttr = this.config.ldap_organization_link_attribute;
    if (!origin || !linkAttr) return changes;

    // Attribute names are compared as LDAP does, ignoring case and options:
    // the option may be spelt otherwise than the schema, or the client.
    const same = (name: string, attr: string): boolean =>
      name.split(';')[0].toLowerCase() === attr.toLowerCase();
    const named = (list: AttributesList | undefined, attr: string): boolean =>
      list !== undefined && Object.keys(list).some(name => same(name, attr));
    const deleted = (attr: string): boolean =>
      Array.isArray(changes.delete)
        ? changes.delete.some(name => same(name, attr))
        : named(changes.delete, attr);
    let next: string | undefined;
    if (named(changes.replace, linkAttr))
      next = organizationLink(AuthzBase.valuesOf(changes.replace, linkAttr));
    else if (named(changes.add, linkAttr))
      next = organizationLink(AuthzBase.valuesOf(changes.add, linkAttr));
    else if (!deleted(linkAttr)) return changes;
    if (
      named(changes.replace, origin) ||
      named(changes.add, origin) ||
      deleted(origin)
    )
      return changes;

    let stored: AttributesList | undefined;
    try {
      // As the server: the server's bookkeeping of a move, not the caller's read
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: [linkAttr, origin] },
        dn
      )) as SearchResult;
      stored = res.searchEntries[0];
    } catch {
      // Unreadable: the move goes on without its origin.
    }
    if (!stored) return changes;

    const from = organizationLink(AuthzBase.valuesOf(stored, linkAttr));
    const wasInTransit = this.inTransit(from);
    const goesInTransit = this.inTransit(next);
    if (!wasInTransit && goesInTransit && from)
      return { ...changes, replace: { ...changes.replace, [origin]: from } };
    // Deleting an attribute the entry does not hold is an LDAP error.
    if (
      wasInTransit &&
      !goesInTransit &&
      AuthzBase.valuesOf(stored, origin).length > 0
    )
      return {
        ...changes,
        delete: Array.isArray(changes.delete)
          ? [...changes.delete, origin]
          : { ...changes.delete, [origin]: [] },
      };
    return changes;
  }

  /** What a modify keeps of a hand-over: its origin, its address. */
  private async transitBookkeeping(
    dn: string,
    changes: ModifyRequest
  ): Promise<ModifyRequest> {
    return this.recordTransitAddress(
      dn,
      await this.recordTransitOrigin(dn, changes)
    );
  }

  /**
   * The transit branch in the form DNs are compared in. A listing asks once
   * and hands it to {@link inTransit} for every entry, rather than parsing
   * the same constant DN a few thousand times.
   */
  private transitKey(): string | undefined {
    const transit = this.transitBranch();
    return transit === undefined ? undefined : normalizeDn(transit);
  }

  /**
   * The DN of the entry an identity names, or null when none does.
   *
   * Searched under `server.ldap.base`, the base every other search uses:
   * `--ldap-base`, which the server refuses to start without.
   *
   * The search leaves the trash out: a deleted account is no one, and a live
   * one may have taken its identity since, which would otherwise read as two.
   *
   * More than one entry is a refusal, not a pick: which one comes first is
   * the server's business, and differs between replicas. A failed search
   * propagates rather than reading as "no such user", so a caller that
   * caches the answer does not cache an outage as a fact.
   *
   * @throws AmbiguousIdentityError when several entries carry the identity
   */
  protected async findUserDn(uid: string): Promise<string | null> {
    const filter = `(${this.config.ldap_user_main_attribute || 'uid'}=${escapeLdapFilter(uid)})`;
    // As the server: resolving the caller, before anything can be judged as them
    const result = (await this.server.ldap.system.search(
      {
        paged: false,
        filter,
        attributes: ['dn'],
        scope: 'sub',
      },
      this.server.ldap.base
    )) as SearchResult;
    const entries = result.searchEntries ?? [];
    if (entries.length > 1)
      throw new AmbiguousIdentityError(uid, entries.length);
    if (entries.length === 0) return null;
    const dn = entries[0].dn;
    return typeof dn === 'string' ? dn : String(dn);
  }

  /**
   * The identities {@link findUserDn} finds an entry by: every value of
   * `--ldap-user-main-attribute` it holds, whatever its RDN, and those a write
   * is about to give it.
   *
   * @param dn the entry
   * @param written the values the write gives it
   * @param creating whether the entry is being created, so holds none
   * @returns the identities, and whether the entry was found
   * @throws ServiceUnavailableError when the directory cannot tell
   */
  protected async identitiesOf(
    dn: string,
    written: (AttributesList | undefined)[] = [],
    creating = false
  ): Promise<{ identities: string[]; found: boolean }> {
    const attr = this.config.ldap_user_main_attribute || 'uid';
    const identities = rdnValuesOf(dn, attr);
    const index = written.some(Boolean)
      ? await this.attributeTypes()
      : undefined;
    for (const list of written)
      for (const [name, value] of Object.entries(list ?? {}))
        // A name no schema tells from it may be one of its own
        if (AuthzBase.sameAttribute(name, attr, index) ?? true)
          identities.push(...[value ?? []].flat().map(String));
    let found = false;
    if (!creating)
      try {
        // As the server: the judgement's own read: as the caller, it would be judged by itself
        const res = (await this.server.ldap.system.search(
          { paged: false, scope: 'base', attributes: [attr] },
          dn
        )) as SearchResult;
        const entry = res.searchEntries?.[0];
        found = entry !== undefined;
        // All that comes back is what was asked for, whatever it is named
        for (const [name, value] of Object.entries(entry ?? {}))
          if (name !== 'dn') identities.push(...[value].flat().map(String));
      } catch (err) {
        if ((err as { code?: unknown })?.code !== 32) {
          this.logger.error(
            `${this.name}: ${dn} could not be read to be authorized: ${String(err)}`
          );
          throw new ServiceUnavailableError('Directory unavailable');
        }
      }
    return { identities: identities.filter(value => value !== ''), found };
  }

  /**
   * Resolve user identifier to the format expected by getUserPermissions
   * This allows different implementations:
   * - authzLinid1: converts uid to userDn via LDAP
   * - authzPerBranch: uses uid directly
   *
   * Returns null if user cannot be resolved (will skip authorization)
   */
  abstract resolveUser(uid: string): Promise<string | null>;

  /**
   * Get user's permissions for a specific branch
   * Must be implemented by subclasses
   */
  abstract getUserPermissions(
    user: string,
    branch: string
  ): Promise<BranchPermissions>;

  /**
   * Get list of branches user has access to (for read permission by default)
   * Must be implemented by subclasses
   */
  abstract getAuthorizedBranches(user: string): Promise<string[]>;

  /**
   * Every branch one of the caller's rules names, whatever it grants: the
   * branches where what applies differs from the branch above.
   */
  abstract ruleBranches(user: string): Promise<string[]>;

  /**
   * The branches `dn` administers.
   *
   * Taking over an administrator account grants everything it administers,
   * so it is not an ordinary entry of the branch it is attached to. How an
   * administrator is named is the model's: a directory attribute
   * (`authzLinid1`) or a key of the configuration (`authzPerBranch`). Empty
   * for a model that names none.
   *
   * @param _dn the entry about to be written
   * @param _written the values the write gives it, for a model where they
   *   decide what it administers
   * @param _creating whether the entry is being created, so holds none
   * @returns the branches it administers, once written included
   */
  protected administeredBranches(
    _dn: string,
    _written?: (AttributesList | undefined)[],
    _creating?: boolean
  ): Promise<string[]> {
    return Promise.resolve([]);
  }

  /**
   * Where this model reads administrators from: the base holding the branches
   * it gives, then the branches under it judged by something else than the
   * caller's rules. Empty for a model that reads none.
   */
  protected administrationBases(): string[] {
    return [];
  }

  /**
   * Whether the caller writes every branch this model may give: an
   * administrator of the whole tree, whom the links of an entry cannot refuse.
   * One of their rules names the base or a branch above it: write that only a
   * default gives does not count. The narrowest rule holding a branch decides
   * there, so each rule and the base granting write leaves none refused.
   */
  private async writesEveryBranch(user: string): Promise<boolean> {
    const bases = this.administrationBases();
    const rules = await this.ruleBranches(user);
    if (!bases.length || !rules.some(rule => isDnInBranch(bases[0], rule)))
      return false;
    for (const branch of [...bases, ...rules])
      if (!(await this.getUserPermissions(user, branch)).write) return false;
    return true;
  }

  /**
   * The branches a trashed entry would administer once restored: what
   * {@link administeredBranches} would read then. Given by the references
   * recorded, and by those the directory holds to either DN. Empty for a
   * model that reads none there.
   *
   * @param _dn the DN the entry had
   * @param _trashDn the DN it has in the trash
   * @param _references the references recorded, as
   *   {@link DmPlugin.judgeReferences} gives them
   * @returns the branches they give it
   */
  protected referencedBranches(
    _dn: string,
    _trashDn: string,
    _references: TrashReference[]
  ): Promise<string[]> {
    return Promise.resolve([]);
  }

  /**
   * The entries holding a reference in one of these attributes, under any
   * name of its type. An attribute no schema tells apart from them counts.
   */
  protected async holdersIn(
    references: TrashReference[],
    attributes: string[]
  ): Promise<string[]> {
    const index = await this.attributeTypes();
    return references
      .filter(({ attribute }) =>
        attributes.some(
          name => AuthzBase.sameAttribute(attribute, name, index) ?? true
        )
      )
      .map(({ dn }) => dn);
  }

  /** The caller references are judged for, if any: who writes all is not. */
  private async judgedByReferences(
    req?: DmRequest
  ): Promise<string | undefined> {
    if (this.shouldSkipAuthorization(req)) return undefined;
    const user = await this.resolveCaller(req!);
    if (!user || (await this.writesEveryBranch(user))) return undefined;
    return user;
  }

  /** See {@link DmPlugin.needsReferences} */
  async needsReferences(req?: DmRequest): Promise<boolean> {
    return (await this.judgedByReferences(req)) !== undefined;
  }

  /**
   * See {@link DmPlugin.judgeReferences}: {@link guardAdministratorAccount},
   * on what the entry administers once restored.
   */
  async judgeReferences(
    dn: string,
    trashDn: string,
    references: TrashReference[],
    req?: DmRequest
  ): Promise<void> {
    const user = await this.judgedByReferences(req);
    if (user === undefined) return;
    await this.guardBranchesOf(
      user,
      dn,
      await this.referencedBranches(dn, trashDn, references)
    );
  }

  /**
   * Refuse a write on an account some organization names as one of its
   * administrators, unless the caller holds every such branch with write.
   *
   * Judged by attachment alone, the account would otherwise follow the
   * branch it is attached to: a local administrator could claim an
   * administrator account in transit or attached to their own branch, then
   * reset its password and use the rights it carries.
   *
   * @param user the resolved caller
   * @param dn the entry about to be written
   * @param written the values the write gives it
   * @param creating whether the entry is being created, so holds none
   * @throws AuthzRefusedError when the caller does not hold one of them
   */
  protected async guardAdministratorAccount(
    user: string,
    dn: string,
    written?: (AttributesList | undefined)[],
    creating?: boolean
  ): Promise<void> {
    await this.guardBranchesOf(
      user,
      dn,
      await this.administeredBranches(dn, written, creating)
    );
  }

  /** Refuse a write on `dn` unless the caller writes every branch given. */
  private async guardBranchesOf(
    user: string,
    dn: string,
    branches: string[]
  ): Promise<void> {
    for (const branch of branches) {
      if (!(await this.getUserPermissions(user, branch)).write)
        throw new AuthzRefusedError(
          `User ${user} may not write administrator account ${dn}: no ` +
            `write permission for branch ${branch}`
        );
    }
  }

  /**
   * The attributes naming the accounts an entry gives a role to, for
   * {@link guardRoleHolders}. Empty for a model that reads none from the
   * directory.
   */
  protected roleHolderAttributes(): string[] {
    return [];
  }

  /**
   * Refuse a role given to an account the caller may not write.
   *
   * {@link guardAdministratorAccount} leaves the account a role names to
   * those who write every organization naming it: naming one is a write on it.
   * A name the entry already holds is not judged again, and removing one is
   * judged as any other write. A caller who writes the whole tree names
   * anyone, an account attached to nothing included.
   *
   * @param user the resolved caller
   * @param req the request, for the refusal's wording
   * @param dn the entry being written
   * @param written the values the write gives it
   * @param creating whether the entry is being created, so holds none
   * @throws AuthzRefusedError for an account the caller may not write, in the
   *   same words whether it is there or not
   */
  private async guardRoleHolders(
    user: string,
    req: DmRequest,
    dn: string,
    written: (AttributesList | undefined)[],
    creating: boolean
  ): Promise<void> {
    for (const attr of this.roleHolderAttributes()) {
      const named = written
        .flatMap(list => AuthzBase.valuesOf(list, attr))
        .filter(value => value.trim() !== '');
      if (named.length === 0) continue;
      const held = new Set(
        (creating ? [] : await this.storedValues(dn, attr)).map(normalizeDn)
      );
      const added = named.filter(value => !held.has(normalizeDn(value)));
      if (added.length === 0) continue;
      const top = this.config.ldap_top_organization || this.server.ldap.base;
      if ((await this.getUserPermissions(user, top)).write) return;
      for (const account of added)
        if (!(await this.mayWriteAccount(user, account)))
          throw new AuthzRefusedError(
            `User ${req.user} may not name ${account} in ${attr} of ${dn}: ` +
              'no write permission on that account'
          );
    }
  }

  /**
   * Whether the caller holds write where an account is attached, and on every
   * branch it administers.
   */
  private async mayWriteAccount(user: string, dn: string): Promise<boolean> {
    const account = await this.storedDn(dn);
    for (const branch of [
      await this.effectiveBranch(account),
      ...(await this.administeredBranches(account)),
    ])
      if (!(await this.getUserPermissions(user, branch)).write) return false;
    return true;
  }

  /**
   * Whether the caller holds write on a branch a rule names for them, or on
   * the one given, which a default may grant.
   */
  private async writesSomeBranch(
    user: string,
    given: string
  ): Promise<boolean> {
    for (const branch of [given, ...(await this.ruleBranches(user))])
      if ((await this.getUserPermissions(user, branch)).write) return true;
    return false;
  }

  /**
   * Whether a write changes nothing but the organization link and the path
   * that goes with it: what moving an entry between organizations writes.
   *
   * @param besides the other attributes the move may write
   */
  private onlyRelinks(changes: ModifyRequest, besides: string[] = []): boolean {
    const allowed = [
      this.config.ldap_organization_link_attribute,
      this.config.ldap_organization_path_attribute,
      ...besides,
    ]
      .filter((attr): attr is string => typeof attr === 'string')
      .map(attr => attr.toLowerCase());
    const touched = [
      ...Object.keys(changes.add ?? {}),
      ...Object.keys(changes.replace ?? {}),
      ...(Array.isArray(changes.delete)
        ? changes.delete
        : Object.keys(changes.delete ?? {})),
    ];
    // `attr;option` names the same attribute
    return touched.every(attr =>
      allowed.includes(String(attr).split(';')[0].toLowerCase())
    );
  }

  /**
   * An entry a rule names is under that rule as well as under what judged
   * the write, and moving it takes along the rules naming what lies below
   * it, which name nothing afterwards (`departmentSync` relinks the
   * accounts attached there to the new DN): the first of these branches
   * where `user` lacks one of `permissions`.
   *
   * Only those: an entry no rule names is under the rule the caller judges.
   *
   * @param subtree whether the rules below `dn` count too: a move, or a
   *   delete, which `trash` turns into one
   */
  private async refusingRule(
    user: string,
    dn: string,
    permissions: (keyof BranchPermissions)[],
    subtree: boolean
  ): Promise<string | undefined> {
    const target = normalizeDn(dn);
    for (const branch of await this.ruleBranches(user)) {
      const named = normalizeDn(branch) === target;
      if (!named && !(subtree && isDnInBranch(branch, dn))) continue;
      const held = await this.getUserPermissions(user, branch);
      if (permissions.some(permission => !held[permission])) return branch;
    }
    return undefined;
  }

  /**
   * Whether this request is none of this plugin's business.
   *
   * Two cases, and only two: a request with no identity (anonymous, skipped
   * by design), and one that authentication plugins outside `--authz-for`
   * vouched for — another population, judged by another model. An identity
   * of *this* population that does not resolve is not skipped here: that is
   * a configuration error, and `resolveCaller` refuses it. Inferring "not
   * mine" from "cannot place it" is exactly the confusion this keeps apart.
   *
   * Subclasses overriding it must call this one.
   */
  protected shouldSkipAuthorization(req?: DmRequest): boolean {
    return !req?.user || !servesRequest(req, this.config);
  }

  /** What `resolveUser` answered for an identity, and when. */
  private resolutionCache = new Map<
    string,
    { user: string | null; at: number }
  >();
  /**
   * Bumped by every invalidation. A resolution that started before a write
   * may have read the status or the identity before it, so it must not put
   * what it read back into the cache afterwards.
   */
  private resolutionGeneration = 0;
  /** How many identities to remember at once. A cap, not a threshold. */
  private static readonly RESOLUTION_CACHE_MAX = 10000;
  /** Said once, when the cap is reached: a log line per request helps nobody. */
  private resolutionCacheFullWarned = false;

  /**
   * Resolve the caller, or say what an identity that does not resolve means.
   *
   * `shouldSkipAuthorization` covers the request that carries no identity at
   * all — anonymous, and skipped by design. This covers the other case: a
   * request that *was* authenticated, whose identity this plugin's model
   * cannot place.
   *
   * Returning the operation untouched behind a `warn` made a configuration
   * mismatch an open door rather than a refusal.
   * `authzLinid1` resolves `req.user` by searching
   * `(<ldap_user_main_attribute>=<identity>)`, so an authenticator
   * publishing anything else — `core/auth/openidconnect` publishes the OIDC
   * `sub`, `core/auth/llng` whatever `whatToTrace` traces — resolved to
   * nothing on every request, and read, write and delete went through
   * across the whole tree, with a line a `notice` production log does not
   * show. (`authzPerBranch` fails the other way: the identity is its own key,
   * so a mismatch yields all-false permissions and a refusal.)
   *
   * An authenticated identity that does not resolve is a failure of the
   * configuration, not an absence of one, so it is refused.
   * `--authz-unresolved-user allow` restores the old behaviour for a
   * deployment that turns out to rely on it — a security fix should not
   * rewrite every configuration by itself.
   *
   * Both answers are cached for `cacheTTL`, negatives included: a mismatch
   * would otherwise turn every request into a directory search, so a
   * configuration mistake would also become a load problem. The TTL cuts
   * both ways, and neither way is free:
   *
   *  - an identity that appears in the directory after being refused waits
   *    out the TTL before it is looked up again;
   *  - a *positive* answer can go stale. `authzLinid1` resolves an identity
   *    to a DN, so an administrator whose own entry is renamed or moved is
   *    still resolved to the former DN, where no organization names them:
   *    every operation is refused until the TTL runs out. A rename, a
   *    delete or a status change therefore drops what was resolved, which
   *    closes the window for the case that produces it; a change made
   *    directly in the directory still waits.
   *
   * `authzScope` resolves the identity itself (`authzScope.ts`), outside
   * this cache, so during such a window it can describe a scope the hooks
   * no longer grant.
   *
   * @param req the request being authorized, which carries an identity
   * @returns the resolved user, or null when the policy is to allow it
   * @throws AuthzRefusedError when the policy is to deny it
   */
  /** Said once: a rule keyed on a value the authenticator did not publish. */
  private fallbackWarned = false;

  protected async resolveCaller(req: DmRequest): Promise<string | null> {
    const { value, fellBack } = identityFor(req, this.config);
    if (fellBack && !this.fallbackWarned) {
      this.fallbackWarned = true;
      this.logger.warn(
        `${this.name}: --authz-identity asks for req.userName and the ` +
          'authenticator published none, so permissions are read for ' +
          'req.user instead. Rules written on logins will not match'
      );
    }
    const identity = value as string;
    const now = Date.now();
    const cached = this.resolutionCache.get(identity);
    let user: string | null;
    if (cached && now - cached.at < this.cacheTTL) {
      user = cached.user;
    } else {
      const generation = this.resolutionGeneration;
      user = await this.resolveUser(identity);
      if (this.resolutionCache.size >= AuthzBase.RESOLUTION_CACHE_MAX)
        for (const [key, entry] of this.resolutionCache)
          if (now - entry.at >= this.cacheTTL) this.resolutionCache.delete(key);
      // Under the bound after the prune, or not at all: storing anyway would
      // make the constant a threshold rather than a cap, and the case that
      // reaches it — an identity provider where every user is a new key — is
      // exactly the one this fix is about.
      if (
        generation === this.resolutionGeneration &&
        this.resolutionCache.size < AuthzBase.RESOLUTION_CACHE_MAX
      )
        this.resolutionCache.set(identity, { user, at: now });
      else if (
        generation === this.resolutionGeneration &&
        !this.resolutionCacheFullWarned
      ) {
        this.resolutionCacheFullWarned = true;
        this.logger.warn(
          `${this.name}: more than ${AuthzBase.RESOLUTION_CACHE_MAX} ` +
            'identities resolved within one cache window, so resolutions ' +
            'are no longer cached and each request costs a lookup'
        );
      }
    }
    if (user) return user;
    if (this.config.authz_unresolved_user === 'allow') {
      this.logger.warn(
        `User ${identity} could not be resolved by ${this.name}; ` +
          'allowed by --authz-unresolved-user allow'
      );
      return null;
    }
    throw new AuthzRefusedError(
      `User ${identity} could not be resolved by ` +
        `${this.name}, so no permission can be read for them`
    );
  }

  /**
   * The attribute linking an organization to the mail domains its entries
   * may use: the organization schema's `domainLink` role, or
   * `--enterprise-domain-link-attribute`, as `enterpriseRules` reads it.
   *
   * @returns the attribute name, or undefined when no domain is linked
   */
  protected domainLinkAttribute(): string | undefined {
    const organizations = this.server.loadedPlugins['ldapOrganizations'] as
      { schema?: Schema } | undefined;
    return (
      roleAttribute(organizations?.schema, 'domainLink') ||
      this.config.enterprise_domain_link_attribute ||
      undefined
    );
  }

  /**
   * The organization a write attaches an entry to, among the link values it
   * gives: one at most. The judgement reads one, so a second would attach
   * the entry to an organization nobody judged; and an empty value, which
   * the directory stores, would make the entry read as attached to none.
   *
   * @throws BadRequestError when a value is empty or the values name
   * several organizations
   */
  private static organizationLinks(
    linkAttr: string,
    values: string[]
  ): string[] {
    if (values.some(value => value.trim() === ''))
      throw new BadRequestError(`${linkAttr} cannot hold an empty value`);
    const links = [
      ...new Map(values.map(value => [normalizeDn(value), value])).values(),
    ];
    if (links.length > 1)
      throw new BadRequestError(
        `${linkAttr} attaches an entry to one organization, not ${links.length}`
      );
    return links;
  }

  /**
   * The directory schema, to tell an attribute under another name of its
   * type; the last one read when it cannot be, if any.
   */
  private async attributeTypes(): Promise<SchemaIndex | undefined> {
    try {
      return await this.server.ldap.schemaIndex();
    } catch (err) {
      this.logger.debug(
        `${this.name}: attribute types could not be read: ${String(err)}`
      );
      return this.server.ldap.lastSchemaIndex();
    }
  }

  /**
   * Whether two descriptions name one attribute, whatever their case and
   * options: a directory may answer under the name it was asked, an OID or
   * an alias. The definition of a type lists all its names, so that of
   * either one tells.
   *
   * @param index the directory schema, when one was read
   * @returns undefined when neither type is known: it cannot be told
   */
  private static sameAttribute(
    a: string,
    b: string,
    index?: SchemaIndex
  ): boolean | undefined {
    const [one, other] = [a, b].map(filterAttributeKey);
    if (one === other) return true;
    for (const typeOf of [
      (name: string): unknown => index?.getAttributeType(name),
      knownAttributeName,
    ]) {
      const [type, otherType] = [one, other].map(typeOf);
      if (type !== undefined || otherType !== undefined)
        return type === otherType;
    }
    return undefined;
  }

  /**
   * The organization links of an answered entry, under any name of their
   * type. An entry with none recognized, but holding an attribute that may
   * be one for all the schema tells, is read again as the server, for the
   * link alone: what comes back is the link, whatever it is named.
   *
   * @param entry entry about to be answered
   * @param linkAttr the organization link attribute
   * @param index the directory schema, when one was read
   * @returns the links, none for an entry attached to nothing, or undefined
   *   when the entry is no longer there
   * @throws ServiceUnavailableError when the directory cannot tell
   */
  private async linksOf(
    entry: AttributesList,
    linkAttr: string,
    index?: SchemaIndex
  ): Promise<string[] | undefined> {
    const links = AuthzBase.valuesOf(entry, linkAttr, index);
    if (links.length > 0) return links;
    // ldapts answers an attribute asked for and absent as an empty list
    const unsure = Object.entries(entry).some(
      ([name, value]) =>
        name !== 'dn' &&
        !(Array.isArray(value) && value.length === 0) &&
        AuthzBase.sameAttribute(name, linkAttr, index) === undefined
    );
    if (!unsure) return [];
    const dn = String(entry.dn);
    try {
      // As the server: the judgement's own read: as the caller, it would be judged by itself
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: [linkAttr] },
        dn
      )) as SearchResult;
      const stored = res.searchEntries?.[0];
      if (!stored) return undefined;
      return Object.entries(stored)
        .filter(([name]) => name !== 'dn')
        .flatMap(([, value]) => value)
        .map(String);
    } catch (err) {
      if ((err as { code?: unknown })?.code === 32) return undefined;
      this.logger.error(
        `${this.name}: ${dn} could not be read to be authorized: ${String(err)}`
      );
      throw new ServiceUnavailableError('Directory unavailable');
    }
  }

  /**
   * Remove from an answer an attribute the search was widened for, under any
   * name but those the caller asked it by. An attribute that cannot be told
   * from it goes too, unless a selector (`+`) may have brought it.
   */
  private static dropWidened(
    result: SearchResult,
    opts: SearchOptions | undefined,
    attr: string,
    index?: SchemaIndex
  ): void {
    const asked = new Set(
      [opts?.attributes ?? []].flat().map(name => String(name).toLowerCase())
    );
    asked.delete(attr.toLowerCase());
    const unsure = !asked.has('+') && !asked.has('*');
    for (const entry of result.searchEntries)
      for (const name of Object.keys(entry)) {
        if (name === 'dn' || asked.has(name.toLowerCase())) continue;
        if (AuthzBase.sameAttribute(name, attr, index) ?? unsure)
          delete entry[name];
      }
  }

  /**
   * The values a write gives an attribute, whatever case its name is
   * spelled in.
   */
  private static valuesOf(
    list: AttributesList | undefined,
    attr: string,
    index?: SchemaIndex
  ): string[] {
    if (!list) return [];
    const out: string[] = [];
    for (const [name, value] of Object.entries(list)) {
      if (!AuthzBase.sameAttribute(name, attr, index)) continue;
      if (value === undefined || value === null) continue;
      for (const v of Array.isArray(value) ? value : [value])
        out.push(String(v));
    }
    return out;
  }

  /**
   * The values of an attribute on stored entries, read as the server, not
   * as the caller.
   */
  private async storedValues(dn: string, attr: string): Promise<string[]> {
    try {
      // As the server: the judgement's own read: as the caller, it would be judged by itself
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: [attr] },
        dn
      )) as SearchResult;
      return AuthzBase.valuesOf(res.searchEntries?.[0], attr);
    } catch {
      return [];
    }
  }

  /**
   * Refuse a delegated administrator a mail domain their branch was not
   * given.
   *
   * The domains an organization's entries may use are those it links and
   * those every organization above it links (`enterpriseRules`). Writing an
   * organization only asks for write on its parent, so an administrator
   * could create a sub-organization of their branch linked to any domain of
   * the directory — another customer's — and create addresses in it (#325).
   *
   * A domain newly linked to an organization must therefore be one an
   * organization above it already links. Only a caller accepted by
   * {@link mayLinkAnyDomain} may link another. Removing a link narrows
   * nothing above the caller's own branch and is judged as any other write.
   *
   * @param user the resolved caller
   * @param req the request, for the refusal's wording
   * @param dn the organization being written
   * @param submitted the domain DNs the write gives it
   * @param attr the domain link attribute
   * @param creating whether the organization is being created, so holds none
   */
  private async guardDomainLinks(
    user: string,
    req: DmRequest,
    dn: string,
    submitted: string[],
    attr: string,
    creating: boolean
  ): Promise<void> {
    if (submitted.length === 0) return;
    const held = new Set(
      (creating ? [] : await this.storedValues(dn, attr)).map(normalizeDn)
    );
    const added = submitted.filter(d => !held.has(normalizeDn(d)));
    if (added.length === 0) return;

    const top = this.config.ldap_top_organization;
    const stop = normalizeDn(top || this.server.ldap.base);
    const inherited = new Set<string>();
    let cursor = getParentDn(dn);
    const seen = new Set<string>();
    while (cursor && !seen.has(normalizeDn(cursor))) {
      const key = normalizeDn(cursor);
      seen.add(key);
      if (key !== stop && !isDnInBranch(cursor, stop)) break;
      for (const d of await this.storedValues(cursor, attr))
        inherited.add(normalizeDn(d));
      if (key === stop) break;
      const parent = getParentDn(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    const foreign = added.filter(d => !inherited.has(normalizeDn(d)));
    if (foreign.length === 0) return;

    if (await this.mayLinkAnyDomain(user)) return;
    throw new AuthzRefusedError(
      `User ${req.user} may not link ${dn} to domain ` +
        `${foreign[0]}: no organization above it is linked to it`
    );
  }

  /**
   * Whether a caller links an organization to any mail domain, not only to
   * those an organization above it links: one holding write on the top
   * organization, who creates the organizations domains are given to. A
   * plugin knowing another such caller says so here; `GET /authz/scope`
   * reports the answer.
   *
   * @param user the resolved caller
   */
  async mayLinkAnyDomain(user: string): Promise<boolean> {
    const top = this.config.ldap_top_organization;
    if (!top) return false;
    return (await this.getUserPermissions(user, top)).write === true;
  }

  /** Forget what was resolved: a write changed an identity or its status. */
  protected clearResolutionCache(): void {
    this.resolutionGeneration++;
    this.resolutionCache.clear();
  }

  /**
   * The write-authorization decision for a modify: the caller must hold
   * `write` on the branch the entry stands in, and a move must satisfy the
   * source and destination permissions. Throws {@link AuthzRefusedError} when
   * the caller may not make the write.
   *
   * A role that grants a narrower write than this gate allows (a helpdesk, for
   * one) substitutes its own authorization for this method, but still runs the
   * entry-guards below ({@link guardAdministratorAccount},
   * {@link refuseNamedWriteRule}, {@link guardModifyDomainLinks}).
   */
  protected async authorizeModifyWrite(
    user: string,
    dn: string,
    judged: string,
    changes: ModifyRequest,
    req: DmRequest
  ): Promise<void> {
    // Check if this is a move operation (changing organization link)
    const linkAttr = this.config.ldap_organization_link_attribute;
    // Whatever case the write spells the attribute in, and whether it
    // replaces the link or adds one to an entry that had none: either
    // attaches the entry to the organization named
    const newLinks = linkAttr
      ? AuthzBase.organizationLinks(linkAttr, [
          ...AuthzBase.valuesOf(changes.replace, linkAttr),
          ...AuthzBase.valuesOf(changes.add, linkAttr),
        ])
      : [];
    // An organization is judged by the branch it sits in, never claimed
    // from transit: it carries no link, so the transit shortcut below would
    // otherwise let any administrator relink it with write on the
    // destination alone, then name themselves its administrator. A link set
    // on an organization is an ordinary write, judged on its branch.
    if (
      linkAttr &&
      newLinks.length > 0 &&
      !(await this.isStoredOrganization(judged))
    ) {
      // For move operations, we need to check:
      // 1. `delete` on the source (current location) — `write` when the
      //    destination is a transit branch
      // 2. `write` on the destination (new location)
      //
      // Judging by attachment, the transit branch changes both ends: an
      // entry in transit is claimed with write on the destination alone,
      // and one is put in transit with write on the organization it
      // leaves — an administrator lets go only of what they manage.

      // The source: the organization the entry is linked to, or its parent
      // branch when that cannot be read.
      //
      // Only the search is inside the `try`, not the refusal below: a
      // `catch` reaching the refusal would turn a read that failed into a
      // judgement of the parent branch, letting a caller who can read the
      // entry's parent but not the organization it is linked to move it out,
      // unlogged.
      let sourceBranch = this.extractBranchDn(judged);
      // Whether the stored entry was read: one that could not be is not
      // the same as one attached to nothing, and is not in transit.
      let read = false;
      let storedLink: string | undefined;
      const addressAttr = this.transitAddress()?.target;
      let addressee: string | undefined;
      try {
        // As the server: the judgement's own read: as the caller, it would be judged by itself
        const currentEntry = (await this.server.ldap.system.search(
          {
            paged: false,
            scope: 'base',
            attributes: addressAttr ? [linkAttr, addressAttr] : [linkAttr],
          },
          dn
        )) as SearchResult;
        const entry = currentEntry.searchEntries[0];
        if (entry) {
          read = true;
          storedLink = organizationLink(
            AuthzBase.valuesOf(entry, linkAttr, await this.attributeTypes())
          );
          if (addressAttr)
            addressee = organizationLink(
              AuthzBase.valuesOf(entry, addressAttr)
            );
        }
      } catch {
        // The entry could not be read: its parent branch stands in.
      }
      if (storedLink)
        sourceBranch = await this.standingOrganization(storedLink);
      if (addressee) addressee = await this.standingOrganization(addressee);

      const destBranch = await this.standingOrganization(newLinks[0], true);

      const byAttachment = this.filtersAttachedEntries();
      const fromTransit = byAttachment && read && this.inTransit(storedLink);
      const toTransit = byAttachment && this.inTransit(destBranch);

      // Handed over to an organization, an entry is that organization's to
      // claim, or to give another addressee: write there, or above it.
      if (
        fromTransit &&
        addressee &&
        !(await this.getUserPermissions(user, addressee)).write
      )
        throw new AuthzRefusedError(
          `User ${req.user} may not claim ${dn}: it is handed over to ` +
            `${addressee}, and they do not have write permission there`
        );

      if (!fromTransit) {
        const needed = toTransit
          ? 'write'
          : this.sourcePermission(sourceBranch);
        const sourcePermissions = await this.getUserPermissions(
          user,
          sourceBranch
        );
        if (!sourcePermissions[needed]) {
          throw new AuthzRefusedError(
            `User ${req.user} does not have ${needed} permission for source branch ${sourceBranch}`
          );
        }
      }

      if (!toTransit) {
        const destPermissions = await this.getUserPermissions(user, destBranch);
        if (!destPermissions.write) {
          throw new AuthzRefusedError(
            `User ${req.user} does not have write permission for destination branch ${destBranch}`
          );
        }
      } else if (fromTransit) {
        // From transit to transit asks nothing of either end, but it is
        // still an administrator's gesture: a role that only reads a branch
        // hands nothing over.
        if (!(await this.writesSomeBranch(user, sourceBranch)))
          throw new AuthzRefusedError(`User ${req.user} administers no branch`);
      }
      // What the write carries besides the link and its path, a password
      // say, is a write on the entry where it stands: in its branch, or,
      // judged by attachment, in the organization it leaves. Claimed from
      // transit, it lands in the destination, already judged on write. Left
      // in transit, only its address changes hands with it.
      const address = fromTransit ? this.transitAddress() : undefined;
      if (
        (!fromTransit || toTransit) &&
        !this.onlyRelinks(changes, address && [address.target, address.note])
      ) {
        const branch = byAttachment
          ? sourceBranch
          : this.extractBranchDn(judged);
        if (!(await this.getUserPermissions(user, branch)).write)
          throw new AuthzRefusedError(
            `User ${req.user} does not have write permission for branch ${branch}`
          );
      }
    } else {
      // Any other modification, and an organization's own link, are judged
      // by write permission on the entry's current branch.
      const branchToCheck = await this.effectiveBranch(judged);
      const permissions = await this.getUserPermissions(user, branchToCheck);

      if (!permissions.write) {
        throw new AuthzRefusedError(
          `User ${req.user} does not have write permission for branch ${branchToCheck}`
        );
      }
    }
  }

  /**
   * Refuse the write when a rule names the entry and denies `write` on it. An
   * entry-guard: it runs whatever authorized the write.
   */
  protected async refuseNamedWriteRule(
    user: string,
    judged: string,
    req: DmRequest
  ): Promise<void> {
    const named = await this.refusingRule(user, judged, ['write'], false);
    if (named)
      throw new AuthzRefusedError(
        `User ${req.user} does not have write permission for branch ${named}`
      );
  }

  /**
   * Refuse a domain link the caller may not add. An entry-guard: it runs
   * whatever authorized the write.
   */
  protected async guardModifyDomainLinks(
    user: string,
    dn: string,
    changes: ModifyRequest,
    req: DmRequest
  ): Promise<void> {
    const domainAttr = this.domainLinkAttribute();
    if (!domainAttr) return;
    await this.guardDomainLinks(
      user,
      req,
      dn,
      [
        ...AuthzBase.valuesOf(changes.add, domainAttr),
        ...AuthzBase.valuesOf(changes.replace, domainAttr),
      ],
      domainAttr,
      false
    );
  }

  /**
   * Common hooks for all authorization plugins
   */
  hooks: Hooks = {
    /**
     * A rename moves the entry an identity resolves to, so what was
     * resolved is dropped.
     *
     * `authzLinid1` keys its permissions on the administrator's DN: renamed
     * or moved, they resolve to a DN no organization names any more, and
     * every operation of theirs is refused until the TTL runs out. The
     * whole map goes rather than one key, since what is cached is
     * identity → DN and the hook carries DNs: a handful of lookups is
     * cheaper than working out which identity moved.
     */
    ldaprenamedone: (): void => {
      this.clearResolutionCache();
    },

    /**
     * A delete removes the entry an identity resolves to, exactly as a
     * rename moves it, so what was resolved is dropped the same way.
     *
     * An administrator deleted through the API is, for `authzLinid1`, still
     * resolved to the former DN where the organization still names them:
     * their session keeps its rights until the TTL runs out. Like the rename
     * hook, the whole map goes rather than one key — the hook carries the
     * deleted DN, and the cache keys identities, so a handful of lookups is
     * cheaper than working out which identity the DN held.
     */
    ldapdeletedone: (): void => {
      this.clearResolutionCache();
    },

    ldapmodifydone: (dn, changes, _op, context): void => {
      this.announceHandOver(dn, changes, context);
    },

    ldapmodifyrequest: async ([dn, changes, opNumber, req]: [
      string,
      ModifyRequest,
      number,
      DmRequest?,
    ]): Promise<[string, ModifyRequest, number, DmRequest?]> => {
      if (this.shouldSkipAuthorization(req)) {
        return [dn, await this.transitBookkeeping(dn, changes), opNumber, req];
      }

      const user = await this.resolveCaller(req!);
      if (!user) {
        return [dn, await this.transitBookkeeping(dn, changes), opNumber, req];
      }

      // The entry written, as the directory and the rules name it
      const judged = await this.storedDn(dn);
      await this.guardAdministratorAccount(user, judged, [
        changes.add,
        changes.replace,
      ]);

      await this.authorizeModifyWrite(user, dn, judged, changes, req!);
      await this.refuseNamedWriteRule(user, judged, req!);
      await this.guardModifyDomainLinks(user, dn, changes, req!);
      await this.guardRoleHolders(
        user,
        req!,
        judged,
        [changes.add, changes.replace],
        false
      );

      return [dn, await this.transitBookkeeping(dn, changes), opNumber, req];
    },

    ldapaddrequest: async ([dn, entry, req]: [
      string,
      AttributesList,
      DmRequest?,
    ]): Promise<[string, AttributesList, DmRequest?]> => {
      if (this.shouldSkipAuthorization(req)) {
        return [dn, entry, req];
      }

      const user = await this.resolveCaller(req!);
      if (!user) {
        return [dn, entry, req];
      }

      // A DN an organization still names may have no entry: creating one
      // there would take over what the name administers.
      await this.guardAdministratorAccount(user, dn, [entry], true);

      // If the entry has an organization link, check permissions for that
      // organization. The branch the DN lands in is judged too, unless it is
      // a flat store holding attached entries: an organization may not be
      // created under another tenant's tree because it links to one of the
      // caller's own.
      const linkAttr = this.config.ldap_organization_link_attribute;
      // Whatever case the entry spells the attribute in
      const links = linkAttr
        ? AuthzBase.organizationLinks(
            linkAttr,
            AuthzBase.valuesOf(entry, linkAttr)
          )
        : [];
      // The entry created, under its parent as the directory names it
      const judged = await this.storedParent(dn);
      const location = this.extractBranchDn(judged);
      const organizationClasses = (this.config.ldap_organization_class ?? [])
        .filter(name => name.toLowerCase() !== 'top')
        .map(name => name.toLowerCase());
      const isOrganization = AuthzBase.valuesOf(entry, 'objectClass')
        .map(name => String(name).toLowerCase())
        .some(name => organizationClasses.includes(name));
      const branches = new Set<string>();
      if (links.length > 0) {
        branches.add(await this.standingOrganization(links[0], true));
        if (isOrganization || !this.isFlatBase(location))
          branches.add(location);
      } else {
        // For organizations (ou entries) or entries without link, check the
        // parent DN
        branches.add(location);
      }

      for (const branch of branches) {
        const permissions = await this.getUserPermissions(user, branch);
        if (!permissions.write) {
          throw new AuthzRefusedError(
            `User ${req!.user} does not have write permission for branch ${branch}`
          );
        }
      }
      // Nor where a rule refuses it, at the very DN created
      const named = await this.refusingRule(user, judged, ['write'], false);
      if (named)
        throw new AuthzRefusedError(
          `User ${req!.user} does not have write permission for branch ${named}`
        );

      const domainAttr = this.domainLinkAttribute();
      if (domainAttr)
        await this.guardDomainLinks(
          user,
          req!,
          dn,
          AuthzBase.valuesOf(entry, domainAttr),
          domainAttr,
          true
        );
      await this.guardRoleHolders(user, req!, dn, [entry], true);

      return [dn, entry, req];
    },

    ldapsearchrequest: async ([base, opts, req]: [
      string,
      SearchOptions,
      DmRequest?,
    ]): Promise<[string, SearchOptions, DmRequest?]> => {
      if (this.shouldSkipAuthorization(req)) {
        return [base, opts, req];
      }

      const user = await this.resolveCaller(req!);
      if (!user) {
        return [base, opts, req];
      }

      // Filtering, the search is granted broadly and `ldapsearchfilter`
      // below holds the accounts to the caller's branches: refusing it here
      // would take the tree and the reference data with it.
      const refusal = await this.searchRefusal(user, base);
      if (refusal) throw new AuthzRefusedError(`User ${req!.user} ${refusal}`);

      if (this.filtersAttachedEntries()) {
        // Granting the broad read also means supplying the means to enforce
        // it. A caller asking only for the fields it displays — the normal
        // client shape, and what SCIM does — would otherwise get entries
        // carrying no organization link, which `ldapsearchfilter` cannot tell
        // from entries attached to nothing: the filter would pass everything.
        // The attribute is added here and removed again there for callers
        // that did not ask for it.
        const linkAttr = this.config.ldap_organization_link_attribute;
        if (linkAttr && !AuthzBase.wantsAttribute(opts, linkAttr)) {
          const asked = opts.attributes;
          const list = Array.isArray(asked)
            ? asked.map(String)
            : [String(asked)];
          opts = {
            ...opts,
            attributes: [...list, linkAttr],
            [AuthzBase.widenedForLink]: true,
          } as SearchOptions;
        }
        // The organization classes tell an organization from an account or a
        // group carrying no link; the caller may not have asked for them.
        if (linkAttr && !AuthzBase.wantsAttribute(opts, 'objectClass')) {
          const asked = opts.attributes;
          const list = Array.isArray(asked)
            ? asked.map(String)
            : [String(asked)];
          opts = {
            ...opts,
            attributes: [...list, 'objectClass'],
            [AuthzBase.widenedForObjectClass]: true,
          } as SearchOptions;
        }
        return [base, opts, req];
      }

      return [base, opts, req];
    },

    /**
     * Drop what this caller may not read from a search it was granted.
     *
     * Judged by branch, the search was granted on its base: each entry is
     * kept only where the caller may read it, a rule narrower than the base
     * refusing part of what it holds. Judged by attachment, the accounts
     * attached outside the branches this caller manages are dropped.
     *
     * Runs after the cache and carries the request, so what one caller may
     * not see never reaches another. An organization is judged by the branch
     * it sits in: the tree names every branch, its description and its local
     * administrators, which an administrator of one branch has no business
     * reading. A group or a nomenclature value carrying no link is left
     * alone: those are the reference data every administrator reads.
     *
     * So is an entry attached to the transit branch: it is waiting for an
     * administrator to claim it.
     */
    ldapsearchfilter: async ([result, req, opts]: [
      SearchResult,
      DmRequest?,
      SearchOptions?,
    ]): Promise<[SearchResult, DmRequest?, SearchOptions?]> => {
      const pass: [SearchResult, DmRequest?, SearchOptions?] = [
        result,
        req,
        opts,
      ];
      if (this.shouldSkipAuthorization(req)) return pass;
      if (!result?.searchEntries?.length) return pass;

      const user = await this.resolveCaller(req!);
      if (!user) return pass;

      // Judged by branch, a search is granted on its base, and a rule
      // narrower than the base may refuse part of what it holds: each entry
      // is read only where the caller may read it.
      if (!this.filtersAttachedEntries()) {
        const keys = await this.ruleBranches(user);
        const kept = [];
        // An entry is under its parent's rule unless a rule names it
        const byParent = new Map<string, boolean>();
        const named = new Set(keys.map(normalizeDn));
        for (const entry of result.searchEntries) {
          const dn = String(entry.dn);
          const parent = normalizeDn(getParentDn(dn));
          const own = named.has(normalizeDn(dn));
          let readable = own ? undefined : byParent.get(parent);
          if (readable === undefined) {
            readable = (await this.getUserPermissions(user, dn)).read === true;
            if (!own) byParent.set(parent, readable);
          }
          if (readable) kept.push(entry);
          else
            this.logger.debug(
              `${this.name}: hiding ${dn} from ${req!.user}, refused by a narrower branch rule`
            );
        }
        result.searchEntries = kept;
        return pass;
      }

      // A search above a global branch, from the root say, would otherwise
      // bring back what it holds
      const global = this.globalBranches();
      if (global.length) {
        const readable = new Map<string, boolean>();
        const kept = [];
        for (const entry of result.searchEntries) {
          const branch = global.find(dn => isDnInBranch(entry.dn, dn));
          if (branch !== undefined) {
            if (!readable.has(branch))
              readable.set(
                branch,
                (await this.getUserPermissions(user, branch)).read === true
              );
            if (!readable.get(branch)) {
              this.logger.debug(
                `${this.name}: hiding ${String(entry.dn)} from ${req!.user}, in the global branch ${branch}`
              );
              continue;
            }
          }
          kept.push(entry);
        }
        result.searchEntries = kept;
      }

      const linkAttr = this.config.ldap_organization_link_attribute;
      if (!linkAttr) return pass;
      const branches = await this.getAuthorizedBranches(user);
      if (branches.length === 0) return pass;

      // RDN by RDN, as everywhere else a DN is compared to a branch
      // (`isDnInBranch`): a text suffix ignores the spaces a hand-written
      // grant may carry after its commas, and reads an escaped separator as
      // one that was not escaped. Either way the verdict is wrong — the
      // account of the administrator holding the branch would be hidden.
      const within = (dn: string): boolean =>
        branches.some(branch => isDnInBranch(dn, branch));
      const transitKey = this.transitKey();

      // Within a branch the caller holds, a narrower rule may still refuse
      // the entry: asked once per DN
      const readable = new Map<string, boolean>();
      // A page shares a few links between many accounts. The whole verdict,
      // `within` included, is kept per value as spelled, so it never has to
      // decide whether two spellings name the same DN. `readsOrganisation`
      // skips `within`: it must never answer from this map.
      const verdicts = new Map<string, boolean>();
      const reads = async (value: string): Promise<boolean> => {
        const known = verdicts.get(value);
        if (known !== undefined) return known;
        let verdict = false;
        const branch = await this.standingOrganization(value);
        if (within(branch)) {
          const key = normalizeDn(branch);
          if (!readable.has(key))
            readable.set(
              key,
              (await this.getUserPermissions(user, branch)).read === true
            );
          verdict = readable.get(key)!;
        }
        verdicts.set(value, verdict);
        return verdict;
      };

      // An organization under a global write branch is read by every
      // administrator, and `within` would refuse it: asked of the rules.
      const readsOrganisation = async (value: string): Promise<boolean> => {
        const key = normalizeDn(value);
        if (!readable.has(key))
          readable.set(
            key,
            (await this.getUserPermissions(user, value)).read === true
          );
        return readable.get(key)!;
      };

      // An organization is an entry under the tree top carrying one of the
      // configured classes, as `core/ldap/organizations` reads one: `ou=users`
      // and `ou=nomenclature` sit outside the tree and stay reference data,
      // and an account or a group carrying no link is not an organization.
      // The transit branch is not hidden: the console opens its card from the
      // scope banner, and it is where entries change hands.
      const index = await this.attributeTypes();
      const top = this.config.ldap_top_organization;
      const organizationClasses = (this.config.ldap_organization_class ?? [])
        .filter(name => name.toLowerCase() !== 'top')
        .map(name => name.toLowerCase());
      const organization = (dn: string, entry: AttributesList): boolean => {
        if (transitKey && normalizeDn(dn) === transitKey) return false;
        if (!top || !isDnInBranch(dn, top)) return false;
        const classes = AuthzBase.valuesOf(entry, 'objectClass', index).map(
          name => name.toLowerCase()
        );
        return organizationClasses.some(name => classes.includes(name));
      };

      const attached = [];
      for (const entry of result.searchEntries) {
        const values = await this.linksOf(entry, linkAttr, index);
        // Gone since it was answered
        if (!values) continue;
        if (values.length === 0) {
          // An organization with no link is the branch itself: read it only
          // where the caller reads that branch, as its accounts are.
          const dn = String(entry.dn);
          if (organization(dn, entry) && !(await readsOrganisation(dn))) {
            this.logger.debug(
              `${this.name}: hiding ${dn} from ${req!.user}, outside the branches they hold`
            );
            continue;
          }
          attached.push(entry);
          continue;
        }
        let shown = false;
        for (const value of values)
          if (await reads(value)) {
            shown = true;
            break;
          }
        // In transit: every administrator sees it, so that one can claim it.
        if (shown || values.some(value => this.inTransit(value, transitKey))) {
          attached.push(entry);
          continue;
        }
        // Attached outside every branch this caller holds. A link that
        // matches nothing configured lands here too: hidden rather than
        // shown, since a wrong link would otherwise be a way to be seen by
        // everyone — but said out loud, so support can find the entry.
        this.logger.debug(
          `${this.name}: hiding ${String(entry.dn)} from ${req!.user}, attached to ${values[0]}`
        );
      }
      result.searchEntries = attached;

      // The link was added to the projection so the judgement above could be
      // made; a caller that did not ask for it must not receive it.
      if (
        (opts as { [key: symbol]: unknown } | undefined)?.[
          AuthzBase.widenedForLink
        ]
      )
        AuthzBase.dropWidened(result, opts, linkAttr, index);

      // The classes were added to the projection for the same reason.
      if (
        (opts as { [key: symbol]: unknown } | undefined)?.[
          AuthzBase.widenedForObjectClass
        ]
      )
        AuthzBase.dropWidened(result, opts, 'objectClass', index);

      return [result, req, opts];
    },

    getOrganisationTop: async ([req, defaultTop]: [
      DmRequest | undefined,
      AttributesList,
    ]): Promise<[DmRequest | undefined, AttributesList]> => {
      // If no user, return default
      if (this.shouldSkipAuthorization(req as DmRequest)) {
        return [req, defaultTop];
      }

      const user = await this.resolveCaller(req as DmRequest);
      if (!user) {
        return [req, defaultTop];
      }

      // Get authorized branches for this user
      const authorizedBranches = await this.getAuthorizedBranches(user);

      // If user has specific authorized branches, return them as top organizations
      if (authorizedBranches.length > 0) {
        const orgs: AttributesList[] = [];
        for (const branch of authorizedBranches) {
          try {
            const result = await this.server.ldap.search(
              { paged: false, scope: 'base' },
              branch,
              req
            );
            if ((result as SearchResult).searchEntries.length === 1) {
              orgs.push((result as SearchResult).searchEntries[0]);
            }
          } catch (err) {
            this.logger.warn(
              // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
              `Failed to fetch authorized branch ${branch}: ${err}`
            );
          }
        }

        if (orgs.length === 1) {
          return [req, orgs[0]];
        } else if (orgs.length > 1) {
          // Return the first one - subclass can override this behavior
          return [req, orgs[0]];
        }
      }

      // Return default if no authorized branches
      return [req, defaultTop];
    },

    ldaprenamerequest: async ([oldDn, newDn, req]: [
      string,
      string,
      DmRequest?,
    ]): Promise<[string, string, DmRequest?]> => {
      if (this.shouldSkipAuthorization(req)) {
        return [oldDn, newDn, req];
      }

      const user = await this.resolveCaller(req!);
      if (!user) {
        return [oldDn, newDn, req];
      }

      // For rename/move operations, we need to check:
      // 1. `delete` on the source (current location), or what else
      //    `sourcePermission` asks
      // 2. `write` on the destination (new location)

      // Extract source and destination branches, as the directory names
      // them
      const from = await this.storedDn(oldDn);
      await this.guardAdministratorAccount(user, from);
      const to = await this.storedParent(newDn);
      await this.guardAdministratorAccount(user, to);
      // Renamed where it stands, an entry leaves no branch: it is judged
      // where a modify of it is, on its organization link when entries are
      // judged by attachment, which the flat `ou=users` grants nobody
      const inPlace =
        normalizeDn(getParentDn(from)) === normalizeDn(getParentDn(to));
      let sourceBranch: string;
      if (inPlace) {
        // A retry finishing a 207: the old DN is gone, the entry and its
        // link are read at the new one
        const entry = (await this.entryExists(from)) ? from : to;
        sourceBranch = await this.effectiveBranch(entry);
      } else sourceBranch = this.extractBranchDn(from);
      const destBranch = inPlace ? sourceBranch : this.extractBranchDn(to);

      // Check the source permission (`delete`, or what else it asks)
      const sourcePermissions = await this.getUserPermissions(
        user,
        sourceBranch
      );
      const needed = this.sourcePermission(sourceBranch);
      if (!sourcePermissions[needed]) {
        throw new AuthzRefusedError(
          `User ${req!.user} does not have ${needed} permission for source branch ${sourceBranch}`
        );
      }

      // A branch a rule names, or holding one, is moved out of that rule:
      // the caller must be able to read and write there, or the move would
      // lift what it refuses
      const named = await this.refusingRule(
        user,
        from,
        ['read', 'write'],
        true
      );
      if (named)
        throw new AuthzRefusedError(
          `User ${req!.user} does not have read and write permission for branch ${named}`
        );

      // Check write permission on destination
      const destPermissions = await this.getUserPermissions(user, destBranch);
      if (!destPermissions.write) {
        throw new AuthzRefusedError(
          `User ${req!.user} does not have write permission for destination branch ${destBranch}`
        );
      }
      // Nor where a rule refuses it, at the very DN the entry takes
      const target = await this.refusingRule(user, to, ['write'], false);
      if (target)
        throw new AuthzRefusedError(
          `User ${req!.user} does not have write permission for branch ${target}`
        );

      return [oldDn, newDn, req];
    },

    ldapdeleterequest: async ([dn, req]: [
      string | string[],
      DmRequest?,
    ]): Promise<[string | string[], DmRequest?]> => {
      if (this.shouldSkipAuthorization(req)) {
        return [dn, req];
      }

      const user = await this.resolveCaller(req!);
      if (!user) {
        return [dn, req];
      }

      // Check delete permission on the branch of every target entry.
      const targets = Array.isArray(dn) ? dn : [dn];
      for (const given of targets) {
        const target = await this.storedDn(given);
        await this.guardAdministratorAccount(user, target);
        const branchToCheck = await this.effectiveBranch(target);
        const permissions = await this.getUserPermissions(user, branchToCheck);
        if (!permissions.delete) {
          throw new AuthzRefusedError(
            `User ${req!.user} does not have delete permission for branch ${branchToCheck}`
          );
        }
        const named = await this.refusingRule(user, target, ['delete'], true);
        if (named)
          throw new AuthzRefusedError(
            `User ${req!.user} does not have delete permission for branch ${named}`
          );
      }

      return [dn, req];
    },
  };
}
