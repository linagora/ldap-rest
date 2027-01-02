/**
 * @module plugins/ldap/enterpriseRules
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * Business rules an enterprise directory needs on top of declarative schema
 * validation: uniqueness across a shared namespace, mail addresses confined to
 * the domains an organization owns, computed organization paths, normalised
 * quotas, and referential integrity on deletion.
 *
 * Nothing here knows a concrete attribute name, a domain, or a nomenclature
 * value. Every rule is driven by the loaded entity schemas — their semantic
 * `role`s and their per-attribute markers (`unique`, `mailDomainScope`,
 * `normalize`, `referentialIntegrity`, `deleteGuard`) — so the same code
 * serves a directory laid out differently without a line of change.
 *
 * ## Order of evaluation
 *
 * Checks run **before** transformations, and both run inside the same hook.
 * A check therefore always sees the payload as the client sent it: uniqueness
 * and domain rules validate the address that was submitted, never one the
 * server has already rewritten, and an identifier derived from that address
 * cannot influence the check that justified it.
 *
 * ## What "a reference" is, and the one case this cannot see
 *
 * Three rules — the delete guard, the removal of a deleted DN and the rename
 * cascade — have to find every entry naming another one by its DN. They look
 * in two places, both declared
 * by the schemas: every `pointer` (single, or under `items`) whose `branch`
 * admits the target, and every attribute carrying the `members` or `owners`
 * role. The second is not redundant: a group's member list cannot be a
 * pointer, since pointer validation requires the target to exist and a group
 * legitimately holds the DN of an external member that has none.
 *
 * A deployment whose schema stores a DN in an attribute that is neither of
 * those — a plain `string` carrying no role — is therefore not covered: its
 * value is left naming the old DN after a rename, does not hold a deletion
 * back, and is not removed when that DN is deleted. Declare such an attribute as a `pointer`, or give it the
 * role it plays. No marker is invented here to cover the gap: a marker
 * meaning "this happens to contain a DN" would be a third way of saying what
 * `pointer` and the roles already say.
 * @group Plugins
 */
import type { Request } from 'express';

import DmPlugin, { type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import type { Hooks } from '../../hooks.js';
import type {
  AttributesList,
  AttributeValue,
  ModifyRequest,
  SearchResult,
} from '../../lib/ldapActions.js';
import type {
  Schema,
  SchemaAttribute,
  UniqueConstraint,
} from '../../config/schema.js';
import {
  hasRole,
  invalidValueMessage,
  roleAttribute,
} from '../../config/schema.js';
import {
  escapeLdapFilter,
  getParentDn,
  parseDirectoryDate,
  isDnInBranch,
  isDummyMemberDn,
  movedToTrash,
  normalizeDn,
  rdnValue,
} from '../../lib/utils.js';
import { isComputedReference } from '../../lib/computedReferences.js';
import { changeContext, type ChangeContext } from '../../lib/changeContext.js';
import type { RewriteRights } from '../../lib/renameCascade.js';
import { BadRequestError, ConflictError } from '../../lib/errors.js';
import {
  entityBindings,
  type EntityBinding,
} from '../../lib/entityBindings.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import { emailDomain } from '../../lib/mailDomains.js';
import { currentOperation } from '../../lib/operation.js';
import { currentRequest } from '../../lib/requestContext.js';
import { ENTRY_ID_ATTRIBUTE } from '../../lib/trashSlot.js';

/**
 * One attribute of one entity that may hold the DN of another entry, as the
 * schemas declare it. See the module header for what counts as a reference.
 */
interface ReferringAttribute {
  /** Entity whose entries may hold the reference */
  binding: EntityBinding;
  /** Attribute name, in the schema's own spelling */
  name: string;
  /** Its schema definition */
  attr: SchemaAttribute;
  /**
   * The element rules of a DN-valued attribute: the attribute itself when it
   * is a `pointer`, its `items` block otherwise. Undefined when the attribute
   * was retained for the role it carries and declares no element rules:
   * `restrict` applies to pointers only, `remove` to both.
   */
  pointer?: { branch?: string[] };
  /** True when the schema declares a list rather than a single value */
  multiValued: boolean;
}

/**
 * One place a DN is stored: which entry, in which attribute, and what that
 * attribute currently holds there.
 */
export interface DnReference {
  /** Entry holding the reference */
  dn: string;
  /** Attribute it sits in, in the schema's spelling */
  attribute: string;
  /**
   * Every value the attribute holds in that entry, as the directory spells
   * them. Kept whole rather than reduced to the matching one: a rewrite
   * deletes the spelling the directory actually stores, not the one the
   * caller typed, and it has to know whether the new DN is already there.
   */
  values: string[];
  /** True when the schema declares a list rather than a single value */
  multiValued: boolean;
  /** `entryUUID` of that entry, when the directory shows one */
  entryUUID?: string;
}

/** What a reference rewrite did, and what it could not do. */
export interface ReferenceRewriteReport {
  /** References rewritten */
  updated: number;
  /**
   * References left naming the old DN, counted per attribute. The referring
   * DNs are deliberately absent: the caller owns the entry it renamed, not
   * the entries pointing at it — the same care `checkUnique` and
   * `guardReferences` take. They are in the log.
   */
  failed: { attribute: string; count: number }[];
}

/** Attribute values, always as a list of strings. */
function valueList(value: AttributeValue | undefined): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map(v => String(v));
  return [String(value)];
}

/**
 * Read an attribute from an entry the directory returned.
 *
 * LDAP attribute names are case-insensitive and may come back with options
 * (`member;x-origin`), while a schema is written in one spelling. Indexing
 * the entry verbatim returned nothing whenever the two differed.
 *
 * @param entry entry as read from the directory
 * @param name attribute name, in any case
 * @returns its values, empty when the entry does not carry it
 */
function entryValues(entry: Record<string, unknown>, name: string): string[] {
  for (const [key, value] of Object.entries(entry)) {
    if (spells(key, name)) return valueList(value as AttributeValue);
  }
  return [];
}

/**
 * Whether a key, as a client or the directory spells it, names an attribute:
 * `MAIL` and `mail;lang-en` are `mail`.
 *
 * @param key attribute description, in any case, options included
 * @param name attribute name, as a schema writes it
 */
function spells(key: string, name: string): boolean {
  return key.split(';')[0].toLowerCase() === name.toLowerCase();
}

/**
 * Every value of an attribute, under each of its spellings.
 *
 * @param entry entry as read or submitted
 * @param name attribute name, in any case
 * @returns its values, empty when no key names it
 */
function allValues(entry: AttributesList | null, name: string): string[] {
  return Object.entries(entry || {})
    .filter(([key]) => spells(key, name))
    .flatMap(([, value]) => valueList(value));
}

/**
 * The values of an attribute an entry keeps through a modify: those it
 * neither replaces nor deletes. A value it adds does not take the place of
 * the stored ones.
 *
 * @param current entry as stored
 * @param name attribute name, in any case
 * @param changes the modify
 * @returns the values kept, under every spelling of the attribute
 */
function keptValues(
  current: AttributesList,
  name: string,
  changes: ModifyRequest
): string[] {
  const deleted: [string, string[]][] = Array.isArray(changes.delete)
    ? changes.delete.map(key => [key, []])
    : Object.entries(changes.delete || {}).map(([key, value]) => [
        key,
        valueList(value),
      ]);
  // One description at a time: a change to `mail` leaves `mail;lang-en`
  return Object.entries(current)
    .filter(([key]) => spells(key, name))
    .flatMap(([key, value]) => {
      const same = (other: string): boolean =>
        other.toLowerCase() === key.toLowerCase();
      if (Object.keys(changes.replace || {}).some(same)) return [];
      const gone = deleted.filter(([other]) => same(other));
      // Naming no value, a delete removes the attribute
      if (gone.some(([, values]) => values.length === 0)) return [];
      const removed = gone.flatMap(([, values]) =>
        values.map(v => v.toLowerCase())
      );
      return valueList(value).filter(v => !removed.includes(v.toLowerCase()));
    });
}

/**
 * Respell, in place, the keys that name a schema attribute in another case
 * (`MAIL` for `mail`) the way the schema does, so that the rewrites reading
 * values by name — the path, the defaults, the sizes — find them. A key with
 * options names a value of its own, and is left as sent, as is one whose
 * schema spelling is sent too.
 *
 * @param schema the entity's schema
 * @param values attributes as submitted; mutated
 */
function respell(schema: Schema, values: AttributesList | undefined): void {
  if (!values) return;
  const names = Object.keys(schema.attributes);
  for (const key of Object.keys(values)) {
    if (key.includes(';')) continue;
    const name = names.find(n => n !== key && spells(key, n));
    if (!name || name in values) continue;
    values[name] = values[key];
    delete values[key];
  }
}

/**
 * Canonical form of a DN, or the value itself when it cannot be parsed as
 * one — an unparsable value is simply not the DN we are looking for.
 *
 * @param value value read from the directory
 * @returns comparable form
 */
function asDn(value: string): string {
  try {
    return normalizeDn(value);
  } catch {
    return value;
  }
}

/**
 * Branches a uniqueness search has to cover: the entity's own base, plus the
 * extra branches the schema declares.
 *
 * A branch another one already contains is dropped: the searches are subtree
 * scoped, so a nested branch would only be walked twice for the same answer —
 * which is what every shipped schema does, declaring the whole base next to an
 * entity living in one of its branches.
 *
 * @param own base of the entity being written
 * @param extra branches the constraint declares besides it
 * @returns the branches to search, the widest ones kept
 */
function uniquenessBases(own: string, extra?: string[]): string[] {
  const contains = (branch: string, dn: string): boolean =>
    dn === branch || dn.endsWith(`,${branch}`);
  const kept: string[] = [];
  for (const candidate of [own, ...(extra || [])]) {
    const low = candidate.toLowerCase();
    if (kept.some(k => contains(k.toLowerCase(), low))) continue;
    for (let i = kept.length - 1; i >= 0; i--)
      if (contains(low, kept[i].toLowerCase())) kept.splice(i, 1);
    kept.push(candidate);
  }
  return kept;
}

/** Byte multipliers, decimal as directories and mail servers count them. */
const SIZE_UNITS: Record<string, number> = {
  B: 1,
  KB: 1000,
  MB: 1000000,
  GB: 1000000000,
  TB: 1000000000000,
};

/**
 * Read a human-readable size and return a number of bytes.
 *
 * `5GB`, `500 MB`, `2048` and `2048B` are all accepted; the multipliers are
 * decimal (1 GB = 10⁹ bytes), which is what mail servers report.
 *
 * @param raw value as submitted
 * @returns the size in bytes
 * @throws BadRequestError when the value is not a size, or when its number of
 * bytes is one a `Number` cannot hold exactly
 */
export function parseByteSize(raw: AttributeValue): number {
  if (typeof raw === 'number') return assertSafeSize(Math.round(raw));
  const text = String(raw).trim();
  const match = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)?$/i.exec(text);
  if (!match) throw new BadRequestError(`"${text}" is not a valid size`);
  const unit = (match[2] || 'B').toUpperCase();
  return assertSafeSize(Math.round(parseFloat(match[1]) * SIZE_UNITS[unit]));
}

/**
 * Refuse a byte count no `Number` holds exactly.
 *
 * A larger one is rounded (`1e21`), or not a number at all (`Infinity`), and
 * is written as such: the directory stores something else than what was
 * asked, and a mail server is handed a quota it cannot use.
 */
function assertSafeSize(size: number): number {
  if (!Number.isSafeInteger(size))
    throw new BadRequestError('the size is too large to be written');
  return size;
}

/**
 * Tell whether the enterprise rules fill a generated attribute: a default the
 * server owns, applied on creation, or the organization path, derived from the
 * link or from the tree.
 *
 * A function of the schema alone, so that `audit:directory` asks the same
 * question the server asks without loading the plugin.
 *
 * @param name attribute name
 * @param attr its schema definition
 * @param schema schema it belongs to
 * @returns true when the rules supply a value
 */
export function fillsGeneratedAttribute(
  name: string,
  attr: SchemaAttribute,
  schema: Schema
): boolean {
  if (attr.default !== undefined && (attr.generated || attr.normalize))
    return true;
  return roleAttribute(schema, 'organizationPath') === name;
}

/**
 * Start of a day, in UTC.
 *
 * A directory stores generalized times in UTC, and a console that lets someone
 * pick a day stores it as `yyyyMMdd000000Z`. Comparing that against the
 * server's *local* midnight refused a date picked today on every server west
 * of UTC, where local midnight comes hours after midnight UTC: the deployment's
 * timezone decided whether the form worked. Both sides are in UTC now.
 *
 * @param now instant to take the day from, the current one by default
 * @returns midnight UTC of that day, in milliseconds
 */
export function startOfUtcDay(now: Date = new Date()): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

/**
 * Tell whether a mail address belongs to one of a set of domains.
 *
 * An address with several `@`, or nothing before it, belongs to none: the
 * bulk import and SCIM write values the schema's pattern has not seen. The
 * rest of the address format is the schema's business. A single `*` among the
 * domains authorises every domain.
 *
 * @param mail address to test
 * @param domains authorised domains; an empty list authorises everything
 * @param allowSubdomains accept `list@lists.example.org` under `example.org`
 * @returns true when the address is authorised
 */
export function mailInDomains(
  mail: string,
  domains: string[],
  allowSubdomains = false
): boolean {
  if (domains.length === 0) return true;
  if (domains.includes('*')) return true;
  const host = emailDomain(mail).toLowerCase();
  if (!host) return false;
  return domains.some(domain => {
    const d = domain.toLowerCase();
    return host === d || (allowSubdomains && host.endsWith(`.${d}`));
  });
}

import {
  enterpriseRulesOptions,
  groupsOptionsOf,
  organizationOptionsOf,
  type EnterpriseRulesOptions,
  type OrganizationOptions,
} from './ldap.options.js';
import type TrashApi from './trashApi.js';

/** The mail domains an entry may use. */
interface AllowedDomains {
  names: string[];
  /**
   * Links followed to nothing: a domain entry gone or without a name, or the
   * entry's own organization gone
   */
  unresolved: string[];
}

/** The mail domains an organization links itself. */
interface DeclaredDomains extends AllowedDomains {
  /** There is no such organization */
  missing: boolean;
}

/**
 * What the deletion of the entry an attribute names does to the reference.
 * A deleted entry leaves what it was a member of, unless the schema says
 * otherwise: the next one created with its DN would be a member in its place.
 */
function onTargetDeleted(
  attr: SchemaAttribute
): SchemaAttribute['referentialIntegrity'] {
  return (
    attr.referentialIntegrity ??
    (hasRole(attr, 'members') ? 'remove' : undefined)
  );
}

export default class LdapEnterpriseRules extends DmPlugin {
  static optionDefinitions = enterpriseRulesOptions;

  name = 'ldapEnterpriseRules';
  roles: Role[] = ['consistency'] as const;

  /** Placeholder member some directories keep to satisfy `groupOfNames` */
  private dummyMember?: string;
  /** Root of the organization tree */
  private topOrganization?: string;

  private readonly enterpriseSettings: EnterpriseRulesOptions;
  private readonly orgSettings: OrganizationOptions;

  /**
   * The write holding each unique value, by `attribute=value`. A second
   * write of the same value waits for the first to end, so its search sees
   * the entry the first wrote. The directory's own `unique` overlay is the
   * only guard across replicas.
   */
  private readonly uniqueLocks = new Map<string, Promise<void>>();
  /** What releases the locks a write took, by operation number */
  private readonly uniqueReleases = new Map<number, (() => void)[]>();
  /** The keys each operation already holds, so a second check skips them */
  private readonly uniqueHeld = new Map<number, Set<string>>();

  constructor(server: DM) {
    super(server);
    this.enterpriseSettings = this.options(enterpriseRulesOptions);
    this.orgSettings = organizationOptionsOf(server.config);
    this.dummyMember = groupsOptionsOf(server.config).group_dummy_user;
    this.topOrganization = this.orgSettings.ldap_top_organization;
    this.logger.info('Enterprise directory rules enabled');
  }

  /**
   * Tell whether this plugin fills a given generated attribute.
   *
   * `ldapFlat` exempts a required attribute from its check when the schema
   * marks it generated, which is only sound if something will honour the
   * bargain. It asks every loaded plugin, so the answer has to be about this
   * attribute, not about a role a dozen plugins happen to carry.
   *
   * @param name attribute the entity is about to demand
   * @param attr its schema definition
   * @param schema schema it belongs to
   * @returns true when a hook here will supply a value
   */
  fillsGeneratedAttribute(
    name: string,
    attr: SchemaAttribute,
    schema: Schema
  ): boolean {
    return fillsGeneratedAttribute(name, attr, schema);
  }

  /**
   * Find the entity a DN belongs to: the binding with the longest matching
   * base, so a group branch nested inside the user branch still wins over it.
   *
   * @param dn entry being written
   * @returns the binding, or undefined when the DN belongs to no known entity
   */
  private resolveEntity(dn: string): EntityBinding | undefined {
    // By DN components, not by text: `uid=x, ou=users,…` addresses the same
    // entry as `uid=x,ou=users,…`, and matching the text let the spaced form
    // skip every rule — uniqueness, domains, dates, the path, the delete guard.
    const target = normalizeDn(dn);
    let best: EntityBinding | undefined;
    let bestDepth = -1;
    for (const binding of entityBindings(this.server)) {
      const base = normalizeDn(binding.base);
      if (target === base) continue;
      if (!isDnInBranch(dn, binding.base)) continue;
      if (!binding.subtree && normalizeDn(getParentDn(dn)) !== base) continue;
      const depth = base.split(',').length;
      if (depth > bestDepth) {
        best = binding;
        bestDepth = depth;
      }
    }
    return best;
  }

  /**
   * Refuse a write carrying a mail address on an entry no entity covers.
   *
   * The domain and uniqueness rules are declared by the entity schemas: an
   * entry outside every entity is written with nothing to judge its
   * addresses, and the mail server provisions the entry wherever it is. An
   * address that no rule can check is refused rather than trusted, so the
   * entry has to land in a branch the deployment declares.
   *
   * @param dn entry being written
   * @param values attributes as submitted
   * @throws BadRequestError when one of them holds a mail address
   */
  private guardMailOutsideEntity(dn: string, values: AttributesList): void {
    const watched = new Set<string>();
    for (const binding of entityBindings(this.server)) {
      for (const [name, attr] of Object.entries(binding.schema.attributes)) {
        if (
          attr.mailDomainScope ||
          hasRole(attr, 'primaryEmail') ||
          hasRole(attr, 'emailAliases')
        )
          watched.add(name);
      }
    }
    for (const name of watched) {
      if (allValues(values, name).length === 0) continue;
      throw new BadRequestError(
        `"${name}" is set on ${dn}, which no entity covers: no rule checks that address. ` +
          'Declare the branch as a flat resource, or write the entry below one'
      );
    }
  }

  /**
   * Whether an organization link names the transit branch itself: as for the
   * authorization plugins, an organization below it is like any other
   */
  private isInTransit(link: string | undefined): boolean {
    const transit = String(this.config.authz_transit_branch ?? '').trim();
    return !!transit && !!link && normalizeDn(link) === normalizeDn(transit);
  }

  hooks: Hooks = {
    ldapaddrequest: async ([dn, entry, req]) => {
      const entity = this.resolveEntity(dn);
      if (entity) {
        respell(entity.schema, entry);
        await this.runChecks(entity, dn, entry, null, req);
        await this.runTransformations(entity, dn, entry, true);
      } else if (req) {
        // The server's own bookkeeping — the copy another plugin keeps of an
        // account, an entry a migration writes — names no request: this rule
        // is about what a caller writes.
        this.guardMailOutsideEntity(dn, entry);
      }
      return req !== undefined
        ? [dn, entry, req]
        : ([dn, entry] as [string, AttributesList, Request?]);
    },

    ldapmodifyrequest: async ([dn, changes, op, req]) => {
      const entity = this.resolveEntity(dn);
      if (!entity) {
        // A change may add the address that would have it provisioned
        if (req)
          this.guardMailOutsideEntity(dn, {
            ...(changes.add || {}),
            ...(changes.replace || {}),
          });
        return [dn, changes, op, req];
      }
      respell(entity.schema, changes.add);
      respell(entity.schema, changes.replace);

      // A modify only carries what changes; rules that need the rest of the
      // entry — the organization a mail address is checked against, say — read
      // it from the directory.
      const submitted: AttributesList = {
        ...(changes.add || {}),
        ...(changes.replace || {}),
      };
      if (Object.keys(submitted).length === 0) return [dn, changes, op, req];

      const current = await this.readEntry(dn);

      // Moving an entry replaces its organization link and nothing else, so
      // the addresses already stored were never re-examined against the
      // organization now responsible for them — `/move` walked straight past
      // the domain rule this plugin exists to enforce. When the link changes,
      // the stored mail-scoped values the write keeps are checked as if they
      // had been sent.
      // Whatever the spelling of the keys: `TWAKEDEPARTMENTLINK` moves the
      // entry as surely. Not on the way into transit: the claim checks them
      // against the organization receiving the entry.
      const linkAttr = roleAttribute(entity.schema, 'organizationLink');
      const toCheck: AttributesList = { ...submitted };
      const sent = (name: string): boolean =>
        Object.keys(toCheck).some(key => spells(key, name));
      if (
        linkAttr &&
        sent(linkAttr) &&
        current &&
        !this.isInTransit(allValues(submitted, linkAttr)[0])
      ) {
        for (const [name, attr] of Object.entries(entity.schema.attributes)) {
          if (!attr.mailDomainScope) continue;
          const kept = keptValues(current, name, changes);
          if (kept.length)
            toCheck[name] = [
              ...new Set([...valueList(submitted[name]), ...kept]),
            ];
        }
      }

      await this.runChecks(entity, dn, toCheck, current, req);
      await this.runTransformations(entity, dn, submitted, false);

      // Write the transformed values back where they came from.
      for (const [name, value] of Object.entries(submitted)) {
        if (changes.replace && name in changes.replace)
          changes.replace[name] = value;
        else if (changes.add && name in changes.add) changes.add[name] = value;
        else {
          changes.replace = changes.replace || {};
          changes.replace[name] = value;
        }
      }
      return [dn, changes, op, req];
    },

    ldapdeleterequest: async ([dn, req]: [string | string[], Request?]) => {
      for (const target of Array.isArray(dn) ? dn : [dn]) {
        await this.guardDelete(target);
      }
      return [dn, req] as [string | string[], Request?];
    },

    ldapdeletedone: async (dn: string | string[], context?: ChangeContext) => {
      for (const target of Array.isArray(dn) ? dn : [dn]) {
        await this.removeReferences(target, context);
      }
    },

    ldaprenamedone: async (oldDn, newDn, context) => {
      if (movedToTrash(this.config.trash_base, oldDn, newDn))
        await this.removeReferences(oldDn, context);
    },

    ldapaddend: op => this.releaseUnique(op),
    ldapmodifyend: op => this.releaseUnique(op),
  };

  /**
   * Validate a payload against the schema markers that need the directory:
   * uniqueness, mail domains and lifecycle dates.
   *
   * @param entity entity the entry belongs to
   * @param dn entry being written; excluded from uniqueness searches
   * @param values attributes as submitted
   * @param current entry as currently stored, on a modification
   * @param req request the write came from, judged for what a refusal tells
   */
  private async runChecks(
    entity: EntityBinding,
    dn: string,
    values: AttributesList,
    current: AttributesList | null,
    req?: Request
  ): Promise<void> {
    const names = Object.keys(entity.schema.attributes);
    const unique: { name: string; attr: SchemaAttribute; list: string[] }[] =
      [];
    for (const [key, value] of Object.entries(values)) {
      // Its rule whatever the spelling: a write to `MAIL` or `mail;lang-en`
      // is one to `mail`, and found no rule under that name
      const name = names.find(n => spells(key, n));
      if (!name) continue;
      const attr = entity.schema.attributes[name];
      const list = valueList(value);
      if (list.length === 0) continue;

      if (attr.unique) unique.push({ name, attr, list });
      if (attr.mailDomainScope) {
        await this.checkMailDomains(entity, name, attr, list, values, current);
      }
      if (hasRole(attr, 'accountExpiry')) {
        this.checkNotInThePast(name, attr, list);
      }
    }
    // Take every unique lock of the write at once, in one global order: a
    // write checking its attributes one by one waits on itself when two of
    // them name the same value, and two writes wait on each other in opposite
    // orders when they share values under different attributes.
    const keys = [
      ...new Set(
        unique.flatMap(({ name, attr, list }) =>
          this.uniqueKeys(entity, name, attr, list, dn, current)
        )
      ),
    ].sort();
    if (keys.length > 0) await this.lockUnique(keys);
    for (const { name, attr, list } of unique) {
      await this.checkUnique(entity, name, attr, list, dn, current, {
        req,
      });
    }
  }

  /**
   * Take one lock, waiting for the write already holding it, and return the
   * function that lets it go.
   *
   * @param key `attribute=value` pair
   * @returns the release to call once the write is done
   */
  private async acquireLock(key: string): Promise<() => void> {
    const previous = this.uniqueLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const heldPromise = new Promise<void>(resolve => (release = resolve));
    const tail = previous.then(() => heldPromise);
    this.uniqueLocks.set(key, tail);
    await previous.catch(() => undefined);
    return () => {
      release();
      if (this.uniqueLocks.get(key) === tail) this.uniqueLocks.delete(key);
    };
  }

  /**
   * Take the locks of the unique values a write is about to check, waiting
   * for the writes already holding them. Released by the end hook of the
   * operation that took them.
   *
   * @param keys `attribute=value` pairs, in a stable order
   */
  private async lockUnique(keys: string[]): Promise<void> {
    const op = currentOperation();
    const held =
      op === undefined
        ? undefined
        : (this.uniqueHeld.get(op) ?? new Set<string>());
    if (op !== undefined && held) this.uniqueHeld.set(op, held);
    for (const key of keys) {
      if (held?.has(key)) continue;
      held?.add(key);
      const done = await this.acquireLock(key);
      if (op === undefined) {
        // No write to release it later: the check runs outside one
        done();
        continue;
      }
      const releases = this.uniqueReleases.get(op) ?? [];
      releases.push(done);
      this.uniqueReleases.set(op, releases);
    }
  }

  /**
   * Take the locks for a set of keys outside any operation, returning a
   * function that lets them all go.
   *
   * `lockUnique` ties a lock to the write that took it and drops it on that
   * write's end hook; a privileged write that checks uniqueness before it
   * writes — a trash restore — runs outside any such operation, so it holds
   * the locks explicitly across its write and releases them itself.
   *
   * @param keys `attribute=value` pairs, in a stable order
   * @returns the release for every lock taken
   */
  private async acquireUnique(keys: string[]): Promise<() => void> {
    const releases: (() => void)[] = [];
    for (const key of keys) releases.push(await this.acquireLock(key));
    return () => {
      for (const release of releases) release();
    };
  }

  /**
   * The pointers of an entry about to come back from the trash that name an
   * entry deleted, or renamed, while it was there. Nothing maintained them
   * meanwhile: the delete guard and the removal of a deleted DN search the
   * entity branches, and the trash lies beside them.
   *
   * Only what the entry's schema declares is looked at, as on a delete:
   * - a `pointer` whose target is gone: its target had to exist when it was
   *   written, so a DN that no longer resolves names an entry that is gone;
   * - a `members` or `owners` list: only the DNs under a loaded entity's
   *   branch, as a group may hold an external member that has no entry, and
   *   never the placeholder member. A `members` list counts as `remove`
   *   when it declares nothing, as a delete takes a member out of its
   *   groups.
   *
   * @param dn DN the entry will have once restored
   * @param values its attributes, as read in the trash
   * @returns the values to refuse (`restrict` pointers) and to drop
   *   (`remove`), per attribute; empty when the entry is not an entity's
   * @throws when the directory cannot say whether a target exists: a restore
   *   is refused rather than made on a guess
   */
  async missingTargets(
    dn: string,
    values: AttributesList
  ): Promise<{ restrict: [string, string[]][]; remove: [string, string[]][] }> {
    const found = { restrict: [], remove: [] } as {
      restrict: [string, string[]][];
      remove: [string, string[]][];
    };
    const entity = this.resolveEntity(dn);
    if (!entity) return found;
    const managed = entityBindings(this.server).map(b => b.base);
    for (const [key, value] of Object.entries(values)) {
      const name = Object.keys(entity.schema.attributes).find(n =>
        spells(key, n)
      );
      if (!name) continue;
      const attr = entity.schema.attributes[name];
      const integrity = onTargetDeleted(attr);
      if (integrity !== 'restrict' && integrity !== 'remove') continue;
      const pointer = attr.type === 'pointer' || attr.items?.type === 'pointer';
      const byRole = hasRole(attr, 'members') || hasRole(attr, 'owners');
      // `restrict` applies to pointers only, as on a delete
      if (!pointer && (integrity === 'restrict' || !byRole)) continue;
      const targets = valueList(value).filter(
        target =>
          pointer ||
          (!isDummyMemberDn(target, this.dummyMember) &&
            managed.some(base => isDnInBranch(target, base)))
      );
      const gone: string[] = [];
      for (const target of targets)
        if (!(await this.exists(target))) gone.push(target);
      if (gone.length > 0) found[integrity].push([name, gone]);
    }
    return found;
  }

  /**
   * Whether an entry exists, as the server sees the directory.
   *
   * @throws when the directory cannot answer, rather than say no
   */
  private async exists(dn: string): Promise<boolean> {
    try {
      // As the server: whether a target exists, whoever may read it
      const result = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['1.1'] },
        dn
      )) as SearchResult;
      return (result.searchEntries?.length ?? 0) > 0;
    } catch (err) {
      if (extractLdapCode(err) === 32) return false;
      throw err;
    }
  }

  /**
   * Check an entry against the schema's uniqueness constraints alone — not the
   * domain or date rules — taking the same cross-attribute locks the write
   * path takes and holding them until the returned function is called.
   *
   * A privileged write that moves an entry in past the hooks, a trash restore,
   * writes as the server: the uniqueness a create is held to is never checked
   * otherwise, and two concurrent restores could take one value (two users on
   * one mail breaks routing). Driven by the schema's `unique` declarations, so
   * it covers the alias attributes and cross-attribute groups the write path
   * covers and cannot drift from them. Entries under `ignoreBranch` do not
   * count as holders: the copy of the entry still sitting in the trash is not
   * a clash with itself, nor is another trashed entry. Nor do the copies a
   * plugin derives from entries ({@link DmPlugin.derivedBranches}): one
   * holding a value of the entry coming back is the entry's own, left behind
   * when it went. The refusal names no holder, as {@link checkUnique} does
   * not.
   *
   * @param dn DN the entry will have once written
   * @param values its attributes, as read
   * @param ignoreBranch a branch whose entries do not count as holders
   * @returns a function releasing the locks; call it once the write has landed
   * or failed, in a `finally`
   * @throws ConflictError when a live entry already holds a unique value
   */
  async assertUnique(
    dn: string,
    values: AttributesList,
    ignoreBranch?: string
  ): Promise<() => void> {
    const entity = this.resolveEntity(dn);
    if (!entity) return () => undefined;
    const submitted: AttributesList = { ...values };
    respell(entity.schema, submitted);
    const names = Object.keys(entity.schema.attributes);
    const unique: { name: string; attr: SchemaAttribute; list: string[] }[] =
      [];
    for (const [key, value] of Object.entries(submitted)) {
      const name = names.find(n => spells(key, n));
      if (!name) continue;
      const attr = entity.schema.attributes[name];
      if (!attr.unique) continue;
      const list = valueList(value);
      if (list.length > 0) unique.push({ name, attr, list });
    }
    if (unique.length === 0) return () => undefined;

    const keys = [
      ...new Set(
        unique.flatMap(({ name, attr, list }) =>
          this.uniqueKeys(entity, name, attr, list, dn, null)
        )
      ),
    ].sort();
    const release = await this.acquireUnique(keys);
    const ignore = (found: string): boolean =>
      (!!ignoreBranch && isDnInBranch(found, ignoreBranch)) ||
      this.server.isDerived(found);
    try {
      for (const { name, attr, list } of unique)
        await this.checkUnique(entity, name, attr, list, dn, null, { ignore });
    } catch (error) {
      release();
      throw error;
    }
    return release;
  }

  /** Let go of the locks a write took, once it has ended */
  private releaseUnique(op: number): void {
    this.uniqueHeld.delete(op);
    const releases = this.uniqueReleases.get(op);
    if (!releases) return;
    this.uniqueReleases.delete(op);
    for (const release of releases) release();
  }

  /**
   * Apply the value rewrites the server owns: normalisation, defaults for
   * attributes it fills itself, and the organization path derived from the
   * organization link.
   *
   * @param entity entity the entry belongs to
   * @param values attributes as submitted; mutated in place
   * @param creating true on a creation, where defaults apply
   */
  private async runTransformations(
    entity: EntityBinding,
    dn: string,
    values: AttributesList,
    creating: boolean
  ): Promise<void> {
    for (const [name, attr] of Object.entries(entity.schema.attributes)) {
      // A default the server owns: the initial account status, a quota floor.
      // It is applied only when the client said nothing, and only at creation
      // — and *before* the normalisation below, so that a default is held to
      // the same rules as a value the client sent. A schema is JSON, so a
      // default may be a number; a directory stores strings, and handing
      // ldapts a number throws from inside the encoder, well after the request
      // was accepted.
      if (
        creating &&
        values[name] === undefined &&
        attr.default !== undefined &&
        (attr.generated || attr.normalize)
      ) {
        values[name] = Array.isArray(attr.default)
          ? attr.default.map(v => String(v))
          : String(attr.default);
        // A default is filled after validation, so it never met the existence
        // check a submitted pointer meets. Left unchecked, a directory that
        // was never seeded with the nomenclature row the schema names stores a
        // dangling DN on every single entry — while the identical value, had
        // the client sent it, would have been refused. The deployment is what
        // is wrong here, so say which schema value has no target.
        if (attr.type === 'pointer' || attr.items?.type === 'pointer') {
          for (const target of valueList(values[name])) {
            if (!(await this.readEntry(target)))
              throw new BadRequestError(
                `Schema default for "${name}" points to a non-existent entry: ${target}`
              );
          }
        }
      }

      if (attr.normalize === 'byteSize' && values[name] !== undefined) {
        const list = valueList(values[name]);
        try {
          values[name] = Array.isArray(values[name])
            ? list.map(v => String(parseByteSize(v)))
            : String(parseByteSize(list[0]));
        } catch {
          throw new BadRequestError(invalidValueMessage(name, attr));
        }
      }
    }

    const pathAttr = roleAttribute(entity.schema, 'organizationPath');
    if (!pathAttr) return;
    // Computed when the schema says the server owns it, or when nobody sent
    // one. A schema copy that drops `generated` hands the path back to the
    // client, as the upgrade notes promise: overwriting what it sent would
    // turn that promise into a silent substitution.
    if (
      !entity.schema.attributes[pathAttr]?.generated &&
      values[pathAttr] !== undefined
    )
      return;

    const linkAttr = roleAttribute(entity.schema, 'organizationLink');
    if (linkAttr) {
      // An entry attached to an organization takes that organization's path.
      const link = valueList(values[linkAttr])[0];
      if (!link) return;
      const path = await this.organizationPath(link);
      if (path === undefined)
        // Leaving the previous value in place made the path name a different
        // organization than the link — the two attributes exist to say the
        // same thing, and disagreeing silently is worse than refusing.
        throw new BadRequestError(
          `Organization ${link} has no ${pathAttr}, so "${pathAttr}" cannot be computed`
        );
      values[pathAttr] = path;
      return;
    }

    // An organization has no link: it *is* the tree, so its path is its
    // parent's plus its own name. A rename cascades to the descendants
    // through `core/ldap/departmentSync`, not from here.
    if (!creating) return;
    const name =
      valueList(values[roleAttribute(entity.schema, 'identifier') || ''])[0] ||
      rdnValue(dn);
    if (!name) return;
    // The path stops below the top organization, the way `organizationDomains`
    // stops its walk there: a directory migrated from the old convention keeps
    // a path on the top organization itself, and reading it as the parent's
    // gave every organization created since a path starting with a name no
    // organization path is supposed to hold.
    const parent = getParentDn(dn);
    const stop = (
      this.topOrganization ||
      this.config.ldap_base ||
      ''
    ).toLowerCase();
    const parentPath =
      !stop || parent.toLowerCase().endsWith(`,${stop}`)
        ? await this.organizationPath(parent)
        : undefined;
    const separator = this.orgSettings.ldap_organization_path_separator;
    values[pathAttr] = parentPath ? `${parentPath}${separator}${name}` : name;
  }

  /** The locks a unique check takes, from the plan it searches with */
  private uniqueKeys(
    entity: EntityBinding,
    name: string,
    attr: SchemaAttribute,
    values: string[],
    dn: string,
    current: AttributesList | null
  ): string[] {
    return this.uniquePlan(entity, name, attr, values, dn, current).keys;
  }

  /**
   * What a unique check searches for and the locks it needs: the attributes
   * and values, the bases, the excluded DN and the constraint's filter.
   */
  private uniquePlan(
    entity: EntityBinding,
    name: string,
    attr: SchemaAttribute,
    values: string[],
    dn: string,
    current: AttributesList | null
  ): {
    attributes: string[];
    toCheck: string[];
    keys: string[];
    bases: string[];
    selfDn: string | null;
    constraintFilter?: string;
  } {
    const constraint: UniqueConstraint =
      typeof attr.unique === 'object' ? attr.unique : {};
    const attributes = [name, ...(constraint.attributes || [])];
    const selfDn = current ? dn : null;
    // `branches` widens the search, it does not move it: it used to *replace*
    // the entity's own base, so a schema naming only a neighbouring branch —
    // the lists a mail address is also shared with, say — stopped enforcing
    // uniqueness where its own entries live, and two users could hold the
    // same address. The shipped schemas hid it by naming the whole base.
    const bases = uniquenessBases(entity.base, constraint.branches);
    /** Whether a value accepted under `other` was looked for as here */
    const covers = (other: string): boolean => {
      if (other === name) return true;
      const unique = entity.schema.attributes[other]?.unique;
      if (!unique) return false;
      const theirs: UniqueConstraint = typeof unique === 'object' ? unique : {};
      const spanned = [other, ...(theirs.attributes || [])];
      const wide = uniquenessBases(entity.base, theirs.branches);
      return (
        (!theirs.filter || theirs.filter === constraint.filter) &&
        theirs.sentinel === constraint.sentinel &&
        attributes.every(a => spanned.includes(a)) &&
        bases.every(b => wide.some(w => isDnInBranch(b, w)))
      );
    };
    // Compared as stored, exactly: whether two spellings are one value is
    // the attribute's matching rule, which this cannot read
    // Under every spelling the directory answers, options included
    const held = new Set(
      attributes.filter(covers).flatMap(a => allValues(current, a))
    );

    const toCheck = values.filter(
      value =>
        (constraint.sentinel === undefined || value !== constraint.sentinel) &&
        !held.has(value)
    );
    const keys = [
      ...new Set(
        toCheck.flatMap(value =>
          attributes.map(a => `${a.toLowerCase()}=${value.toLowerCase()}`)
        )
      ),
    ].sort();
    return {
      attributes,
      toCheck,
      keys,
      bases,
      selfDn,
      constraintFilter: constraint.filter,
    };
  }

  /**
   * The trash id of the entry holding a value, when it is in the trash and
   * the caller may manage it there: the one holder a refusal names, so that
   * an administrator can restore or purge it rather than look for an entry
   * no search shows. Nothing for any other holder or caller.
   */
  private async manageableTrashId(
    holder: string,
    req: Request | undefined
  ): Promise<string | undefined> {
    const trash = this.config.trash_base;
    const api = this.server.loadedPlugins.trashApi as TrashApi | undefined;
    if (!trash || !api || !req || !isDnInBranch(holder, trash))
      return undefined;
    return api.manageableId(holder, req);
  }

  /**
   * Refuse a value already used elsewhere.
   *
   * Two things the rule this replaces got wrong are fixed here: values are
   * compared by content, and the entry being updated is excluded from the
   * search — so re-sending an unchanged name no longer conflicts with itself.
   *
   * Nor with its copies: a value the entry already holds, as stored, is not
   * looked for again, or the copies other plugins keep of the entry — the
   * applicative accounts of `appAccountsConsistency` carry its mail — would
   * hold it against it. Held under another attribute, it is skipped only
   * when that attribute's own constraint looked for it wherever this one
   * looks: a value accepted under a narrower one is checked here.
   *
   * @param entity entity the entry belongs to
   * @param name attribute being checked
   * @param attr its schema definition
   * @param values values submitted for it
   * @param dn entry being written
   * @param current entry as stored, on a modification; its DN is excluded
   * @param options.ignore holders this predicate accepts do not count as a
   *   clash
   * @param options.req request the write came from, judged for what the
   *   refusal tells; the one being served when none is given
   * @throws ConflictError, naming a trashed holder only to a caller who may
   *   manage it
   */
  private async checkUnique(
    entity: EntityBinding,
    name: string,
    attr: SchemaAttribute,
    values: string[],
    dn: string,
    current: AttributesList | null,
    {
      ignore,
      req = currentRequest(),
    }: { ignore?: (foundDn: string) => boolean; req?: Request } = {}
  ): Promise<void> {
    const { attributes, toCheck, bases, selfDn, constraintFilter } =
      this.uniquePlan(entity, name, attr, values, dn, current);

    for (const value of toCheck) {
      const terms = attributes
        .map(a => `(${a}=${escapeLdapFilter(value)})`)
        .join('');
      let filter = attributes.length > 1 ? `(|${terms})` : terms;
      if (constraintFilter) filter = `(&${constraintFilter}${filter})`;

      for (const base of bases) {
        // As the server: a value is taken or not whoever may read the entry holding it.
        // A trashed entry under these bases holds its values until it is
        // purged, so that its restore never meets a clash
        const result = (await this.server.ldap.system.search(
          {
            paged: false,
            scope: 'sub',
            filter,
            attributes: ['dn'],
            includeTrash: true,
          },
          base
        )) as SearchResult;
        for (const found of result.searchEntries || []) {
          const foundDn = String(found.dn);
          if (selfDn && foundDn.toLowerCase() === selfDn.toLowerCase())
            continue;
          if (ignore?.(foundDn)) continue;
          // The search above runs with the server's own visibility, on
          // purpose: the question is about the directory, not about what this
          // caller may read. Naming the holder back would answer a question
          // the caller was never allowed to ask — a manager scoped to one
          // branch could probe any address and be told which entry, in which
          // branch, already holds it. The operator gets the DN in the log.
          this.logger.warn(
            `${name}="${value}" refused for ${selfDn || 'a new entry'}: already held by ${foundDn}`
          );
          const trashId = await this.manageableTrashId(foundDn, req);
          throw new ConflictError(
            `${entity.label}: "${value}" is already used (${name} must be unique)` +
              (trashId ? `, by an entry in the trash` : ''),
            {
              code: 'unique',
              attribute: name,
              value,
              ...(trashId && { trashId }),
            }
          );
        }
      }
    }
  }

  /**
   * Refuse a mail address outside the domains its organization may use.
   *
   * @param entity entity the entry belongs to
   * @param name the mail attribute
   * @param attr its schema definition
   * @param values addresses submitted
   * @param submitted attributes as submitted, read for the organization link
   * @param current entry as stored, when the link is not being changed
   * @throws BadRequestError when no organization can be resolved
   * @throws ConflictError when the address is outside the authorised domains
   */
  private async checkMailDomains(
    entity: EntityBinding,
    name: string,
    attr: SchemaAttribute,
    values: string[],
    submitted: AttributesList,
    current: AttributesList | null
  ): Promise<void> {
    const domains =
      attr.mailDomainScope === 'directory'
        ? { names: await this.directoryDomains(), unresolved: [] }
        : await this.organizationDomains(entity, submitted, current);
    this.assertMailDomains(name, attr, values, domains);
  }

  /**
   * Refuse a mail address outside a list of domains.
   *
   * @param name the mail attribute
   * @param attr its schema definition
   * @param values its addresses
   * @param allowed authorised domains; none authorises everything, unless a
   *   link to one leads nowhere: what it restricted to is not known
   * @throws ConflictError when an address is outside them
   */
  private assertMailDomains(
    name: string,
    attr: SchemaAttribute,
    values: string[],
    allowed: AllowedDomains
  ): void {
    const { names: domains, unresolved } = allowed;
    if (domains.length === 0) {
      if (unresolved.length === 0 || values.length === 0) return;
      throw new ConflictError(
        `The mail domain of "${values[0]}" cannot be checked: ` +
          'its organization does not exist, or links only to mail domains ' +
          'that do not exist or have no name',
        { code: 'mailDomain', attribute: name, value: values[0], domains }
      );
    }

    for (const value of values) {
      if (!mailInDomains(value, domains, attr.allowSubdomains)) {
        throw new ConflictError(
          `The mail domain of "${value}" is not one of the authorised domains (${domains.join(', ')})`,
          { code: 'mailDomain', attribute: name, value, domains }
        );
      }
    }
  }

  /**
   * Refuse the move of an organization that would leave an entry with a mail
   * address outside the domains its organization may use after it. Checked
   * before the rename: `core/ldap/departmentSync` rewrites the links after
   * it, and a write refused then leaves the entry on a DN that is gone.
   *
   * The entries are those whose link is rewritten and whose stored addresses
   * that write checks. The trash is left out: no entity covers what it holds.
   *
   * @param oldDn the organization's DN before the move
   * @param newDn its DN after it
   * @throws ConflictError when an address is outside the authorised domains
   */
  async checkOrganizationMove(oldDn: string, newDn: string): Promise<void> {
    if (!this.topOrganization) return;
    const followed = getParentDn(this.topOrganization);
    const referring = this.referringAttributes(oldDn);
    const known = new Map<string, DeclaredDomains>();
    // By link; null for an organization that is gone already, whose links are
    // not rewritten
    const allowed = new Map<string, AllowedDomains | null>();
    let directory: AllowedDomains | undefined;
    for (const binding of entityBindings(this.server)) {
      const linkAttr = roleAttribute(binding.schema, 'organizationLink');
      // The `directory` scope too: the write giving the new link checks it
      const mailAttrs = Object.entries(binding.schema.attributes).filter(
        ([, attr]) => attr.mailDomainScope
      );
      if (!linkAttr || mailAttrs.length === 0) continue;
      // Out of the branch departmentSync searches, a link is rewritten as
      // any other pointer is
      const isPointer = referring.some(
        r => r.binding.base === binding.base && r.name === linkAttr
      );
      for (const { link, entry } of await this.entriesLinkedBelow(
        binding,
        linkAttr,
        mailAttrs.map(([name]) => name),
        oldDn
      )) {
        const dn = String(entry.dn);
        if (!isPointer && !isDnInBranch(dn, followed)) continue;
        if (this.resolveEntity(dn)?.schema !== binding.schema) continue;
        const key = normalizeDn(link);
        let domains = allowed.get(key);
        if (domains === undefined) {
          domains = (await this.exists(link))
            ? await this.domainsFrom(link, known, { oldDn, newDn })
            : null;
          allowed.set(key, domains);
        }
        if (!domains) continue;
        for (const [name, attr] of mailAttrs) {
          const values = allValues(entry, name);
          if (values.length === 0) continue;
          const authorised =
            attr.mailDomainScope === 'directory'
              ? (directory ??= {
                  names: await this.directoryDomains(),
                  unresolved: [],
                })
              : domains;
          try {
            this.assertMailDomains(name, attr, values, authorised);
          } catch (err) {
            this.logger.warn(
              `Move of ${oldDn} to ${newDn} refused for ${dn}: ${String(err)}`
            );
            throw err;
          }
        }
      }
    }
  }

  /**
   * The entries of an entity holding a mail address and attached to an
   * organization or below it. The descendants are told here: a DN attribute
   * has no substring rule, and a filter on its end would match nothing. A
   * mail attribute is found with its options too (`mail;lang-fr`).
   *
   * @param binding the entity
   * @param linkAttr its attribute naming the organization
   * @param mailAttrs its mail attributes
   * @param orgDn the organization
   * @returns each entry, with the link that attaches it
   */
  private async entriesLinkedBelow(
    binding: EntityBinding,
    linkAttr: string,
    mailAttrs: string[],
    orgDn: string
  ): Promise<{ link: string; entry: AttributesList }[]> {
    const found: { link: string; entry: AttributesList }[] = [];
    const holdsMail = mailAttrs.map(name => `(${name}=*)`).join('');
    try {
      // As the server: the move is judged on every entry it would rewrite, whoever may read them
      const results = await this.server.ldap.system.search(
        {
          paged: true,
          scope: binding.subtree ? 'sub' : 'one',
          filter: `(&(${linkAttr}=*)(|${holdsMail}))`,
          attributes: [linkAttr, ...mailAttrs],
        },
        binding.base
      );
      for await (const result of results as AsyncGenerator<SearchResult>)
        for (const entry of result.searchEntries) {
          const link = allValues(entry, linkAttr).find(value =>
            isDnInBranch(value, orgDn)
          );
          if (link) found.push({ link, entry });
        }
    } catch (err) {
      // A branch the directory does not hold holds no entry
      if (extractLdapCode(err) !== 32) throw err;
    }
    return found;
  }

  /**
   * Domains an entry may use, from the organization it is attached to: see
   * {@link domainsFrom}.
   *
   * @param entity entity the entry belongs to
   * @param submitted attributes as submitted
   * @param current entry as stored, when the link is not being changed
   * @returns the authorised domains
   */
  private async organizationDomains(
    entity: EntityBinding,
    submitted: AttributesList,
    current: AttributesList | null
  ): Promise<AllowedDomains> {
    const none: AllowedDomains = { names: [], unresolved: [] };
    const linkAttr = roleAttribute(entity.schema, 'organizationLink');
    if (!linkAttr) return none;
    const link =
      allValues(submitted, linkAttr)[0] ||
      allValues(current, linkAttr)[0] ||
      undefined;
    if (!link) return none;
    return this.domainsFrom(link);
  }

  /**
   * Domains an organization allows, walking up from it to the root of the
   * tree and collecting what each level declares. An organization that
   * declares none inherits whatever its ancestors allow; when nobody declares
   * anything, no restriction applies.
   *
   * @param link the organization
   * @param known what each organization declares itself, by normalized DN:
   *   filled here, for a caller asking about several organizations
   * @param move a move not made yet: the walk goes on from `oldDn` to the
   *   parent of `newDn`
   * @returns the authorised domains
   */
  private async domainsFrom(
    link: string,
    known = new Map<string, DeclaredDomains>(),
    move?: { oldDn: string; newDn: string }
  ): Promise<AllowedDomains> {
    const orgSchema = entityBindings(this.server).find(
      b => b.label === 'organization'
    )?.schema;
    const domainLinkAttr =
      roleAttribute(orgSchema, 'domainLink') ||
      this.enterpriseSettings.enterprise_domain_link_attribute;
    const domains: string[] = [];
    const unresolved: string[] = [];
    if (!domainLinkAttr) return { names: domains, unresolved };

    const seen = new Set<string>();
    let cursor: string | undefined = link;
    const base = this.config.ldap_base;
    const stop = normalizeDn(this.topOrganization || base || '');

    const domainNameAttr = this.domainNameAttribute();
    while (cursor && !seen.has(cursor.toLowerCase())) {
      seen.add(cursor.toLowerCase());
      const key = normalizeDn(cursor);
      let own = known.get(key);
      if (!own) {
        own = await this.declaredDomains(
          cursor,
          domainLinkAttr,
          domainNameAttr
        );
        known.set(key, own);
      }
      domains.push(...own.names);
      unresolved.push(...own.unresolved);
      // The ancestors of a missing one may still allow domains
      if (own.missing && cursor === link) unresolved.push(link);
      // A link outside the tree never meets its root. Above the directory's
      // own base, a read may be answered with a referral
      if (key === stop || (base && key === normalizeDn(base))) break;
      const parent: string = getParentDn(
        move && key === normalizeDn(move.oldDn) ? move.newDn : cursor
      );
      cursor = parent === cursor ? undefined : parent;
    }
    // A domain linked at several levels is one domain: the refusal listed it
    // once per level (#350)
    const names = domains.filter(
      (domain, i) =>
        domains.findIndex(d => d.toLowerCase() === domain.toLowerCase()) === i
    );
    return { names, unresolved };
  }

  /**
   * Domains an organization links itself, its ancestors left out.
   *
   * @param orgDn the organization
   * @param domainLinkAttr its attribute naming domain entries
   * @param domainNameAttr the attribute naming the domain in those
   * @returns the domains, and the links that lead to none
   */
  private async declaredDomains(
    orgDn: string,
    domainLinkAttr: string,
    domainNameAttr: string
  ): Promise<DeclaredDomains> {
    const org = await this.readEntry(orgDn);
    const declared: DeclaredDomains = {
      names: [],
      unresolved: [],
      missing: !org,
    };
    for (const domainDn of allValues(org, domainLinkAttr)) {
      const domain = await this.readEntry(domainDn);
      const names = allValues(domain, domainNameAttr);
      if (names.length === 0) {
        declared.unresolved.push(domainDn);
        this.logger.warn(
          `Organization ${orgDn} links to domain ${domainDn}, which does not exist or has no "${domainNameAttr}": it allows no mail address`
        );
      }
      declared.names.push(...names);
    }
    return declared;
  }

  /**
   * Attribute holding the mail domain of a domain entry.
   *
   * Role first, as its sibling `domainLink` is: a deployment naming the
   * attribute otherwise and declaring the role is exactly what the marker is
   * for, and reading only the option made the rule search an attribute its
   * entries do not have — and accept every address, silently.
   *
   * @returns the attribute name
   */
  private domainNameAttribute(): string {
    for (const binding of entityBindings(this.server)) {
      const name = roleAttribute(binding.schema, 'domainName');
      if (name) return name;
    }
    return this.enterpriseSettings.enterprise_domain_name_attribute;
  }

  /** Every mail domain declared anywhere in the directory. */
  private async directoryDomains(): Promise<string[]> {
    const base = this.config.ldap_base;
    if (!base) return [];
    const domainNameAttr = this.domainNameAttribute();
    // As the server: the domains declared anywhere, whoever may read them
    const result = (await this.server.ldap.system.search(
      {
        paged: false,
        scope: 'sub',
        filter: `(${domainNameAttr}=*)`,
        attributes: [domainNameAttr],
      },
      base
    )) as SearchResult;
    const domains: string[] = [];
    for (const entry of result.searchEntries || [])
      domains.push(...allValues(entry as AttributesList, domainNameAttr));
    return domains;
  }

  /**
   * Refuse a lifecycle date that has already passed. The comparison is against
   * the start of the current day *in UTC*, the timezone the values themselves
   * are written in, so scheduling something for today is allowed — which is
   * what "not earlier than today" means to the person filling the form,
   * wherever the server happens to stand.
   *
   * @param name attribute being checked
   * @param attr its schema definition
   * @param values dates submitted
   * @throws BadRequestError when a date is unreadable or in the past
   */
  private checkNotInThePast(
    name: string,
    attr: SchemaAttribute,
    values: string[]
  ): void {
    const startOfToday = startOfUtcDay();
    for (const value of values) {
      const date = parseDirectoryDate(value);
      if (!date) {
        throw new BadRequestError(invalidValueMessage(name, attr));
      }
      if (date.getTime() < startOfToday) {
        throw new BadRequestError(
          `Attribute "${name}" must not be earlier than today`
        );
      }
    }
  }

  /**
   * Read the human-readable path of an organization.
   *
   * @param orgDn DN of the organization
   * @returns the path, or undefined when the organization carries none
   */
  private async organizationPath(orgDn: string): Promise<string | undefined> {
    const orgSchema = entityBindings(this.server).find(
      b => b.label === 'organization'
    )?.schema;
    const pathAttr =
      roleAttribute(orgSchema, 'organizationPath') ||
      this.orgSettings.ldap_organization_path_attribute;
    if (!pathAttr) return undefined;
    const org = await this.readEntry(orgDn);
    if (!org) return undefined;
    return valueList(org[pathAttr])[0];
  }

  /**
   * Refuse a deletion that would leave the directory inconsistent: an entry
   * other entries still point at, or a group that still has members.
   *
   * @param dn entry about to be deleted
   * @throws ConflictError naming what still depends on the entry
   */
  private async guardDelete(dn: string): Promise<void> {
    const entity = this.resolveEntity(dn);
    if (entity) {
      for (const [name, attr] of Object.entries(entity.schema.attributes)) {
        if (attr.deleteGuard !== 'nonEmpty') continue;
        const entry = await this.readEntry(dn);
        // Compared as a DN: a placeholder the directory spells
        // `uid=fakeuser, ou=users,…` counted as a real member, and an empty
        // group then refused to be deleted.
        const members = valueList(entry?.[name]).filter(
          member => !isDummyMemberDn(member, this.dummyMember)
        );
        if (members.length > 0) {
          throw new ConflictError(
            `Cannot delete ${entity.label} ${dn}: it still has ${members.length} member(s)`
          );
        }
      }
    }
    await this.guardReferences(dn);
  }

  /**
   * Refuse to delete an entry that a `referentialIntegrity: restrict` pointer
   * still names. The pointers are read from the schemas themselves, so a new
   * reference is protected by declaring it, not by editing this file.
   *
   * @param dn entry about to be deleted
   * @throws ConflictError naming the attribute, not the referencing entry
   */
  private async guardReferences(dn: string): Promise<void> {
    for (const candidate of this.referringAttributes(dn)) {
      // `ignore` says a reference may be left dangling by a
      // deletion. It says nothing about a rename, which is why the rewrite
      // below does not filter on it.
      if (!candidate.pointer) continue;
      if (candidate.attr.referentialIntegrity !== 'restrict') continue;

      const referrer = (await this.searchReferrers(candidate, dn))[0];
      if (referrer) {
        // Same reasoning as checkUnique: the caller owns the DN being
        // deleted, not the one pointing at it.
        this.logger.warn(
          `Delete of ${dn} refused: still referenced by ${String(referrer.dn)} (${candidate.name})`
        );
        throw new ConflictError(
          `Cannot delete ${dn}: still referenced by another entry (${candidate.name})`,
          { code: 'referenced', attribute: candidate.name }
        );
      }
    }
  }

  /**
   * Take a deleted DN out of every `referentialIntegrity: remove` pointer
   * still naming it, and out of the members of every entity. The `member` of
   * those under `--ldap-group-base` is left to `core/ldap/groups`.
   *
   * Written with the server's own rights, not the caller's: the deletion was
   * authorized, and the entries naming it are often outside what the caller
   * may write — the organization a deleted account administered. A link left
   * behind is a right waiting for the next entry given the same DN.
   *
   * A failure is logged, not thrown: the entry is already gone.
   *
   * @param dn entry just deleted
   * @param context change context of the deletion, to attribute these writes
   */
  private async removeReferences(
    dn: string,
    context?: ChangeContext
  ): Promise<void> {
    const gone = asDn(dn);
    const seen = new Set<string>();
    const groupBase = (
      this.server.loadedPlugins['ldapGroups'] as { base?: string } | undefined
    )?.base;
    for (const candidate of this.referringAttributes(dn)) {
      if (onTargetDeleted(candidate.attr) !== 'remove') continue;
      // `core/ldap/groups` takes a deleted entry out of every `member` under its
      // base, the whole directory without `--ldap-group-base`, whatever the
      // entity. It looks at no other attribute: `uniqueMember` is done here
      if (
        !candidate.attr.referentialIntegrity &&
        candidate.name.toLowerCase() === 'member' &&
        groupBase &&
        isDnInBranch(candidate.binding.base, groupBase)
      )
        continue;
      let referrers: Record<string, unknown>[];
      try {
        referrers = await this.searchReferrers(candidate, dn);
      } catch (err) {
        // A branch that is gone holds nothing: searchReferrers answers that
        this.logger.error(
          `Delete of ${dn}: could not look for ${candidate.name} references: ${String(err)}`
        );
        continue;
      }
      for (const entry of referrers) {
        const holder = String(entry.dn);
        // Same reason as in findReferences: two entities can share a branch.
        const key = `${asDn(holder)} ${candidate.name.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const obsolete = entryValues(entry, candidate.name).filter(
          value => asDn(value) === gone
        );
        if (obsolete.length === 0) continue;
        const write = (add?: ModifyRequest['add']): Promise<boolean> =>
          // As the server: a reference to a deleted entry goes, whoever may write its holder
          this.server.ldap.system.modify(
            holder,
            { ...(add ? { add } : {}), delete: { [candidate.name]: obsolete } },
            undefined,
            { context }
          );
        try {
          await write().catch((err: unknown) => {
            // 65 objectClassViolation: the last member of a `groupOfNames`,
            // which the placeholder replaces, as in a group
            if (
              extractLdapCode(err) !== 65 ||
              !hasRole(candidate.attr, 'members') ||
              !this.dummyMember
            )
              throw err;
            return write({ [candidate.name]: this.dummyMember });
          });
        } catch (err) {
          // 16 noSuchAttribute: `refint` removed it first.
          if (extractLdapCode(err) === 16) continue;
          this.logger.error(
            `Delete of ${dn}: could not remove it from ${candidate.name} of ${holder}: ${String(err)}`
          );
        }
      }
    }
  }

  /**
   * Every attribute of every loaded entity that could hold this DN.
   *
   * This is the traversal the delete guard, the removal and the rename
   * cascade share: it
   * knows no attribute name, only what the schemas declare — a `pointer`
   * (single or under `items`) whose `branch` admits the DN's parent, or an
   * attribute carrying the `members` or `owners` role. The module header says
   * why both are needed and what neither covers.
   *
   * The branch narrowing is what keeps the searches few: only the attributes
   * that could legally name an entry of this branch are looked into.
   *
   * @param dn entry being deleted or renamed
   * @returns one candidate per (entity, attribute) pair
   */
  private referringAttributes(dn: string): ReferringAttribute[] {
    const parent = getParentDn(dn);
    const out: ReferringAttribute[] = [];
    for (const binding of entityBindings(this.server)) {
      for (const [name, attr] of Object.entries(binding.schema.attributes)) {
        const pointer = attr.type === 'pointer' ? attr : attr.items;
        const byRole = hasRole(attr, 'members') || hasRole(attr, 'owners');
        if (!pointer && !byRole) continue;
        // Only look where the entry could be a legal target. The question is
        // the one `isDnInBranch` answers, and asking it here too leaves one
        // spelling of the rule in the code rather than four.
        const branches = pointer?.branch || [];
        if (branches.length > 0 && !branches.some(b => isDnInBranch(parent, b)))
          continue;
        out.push({
          binding,
          name,
          attr,
          pointer,
          multiValued: attr.type === 'array',
        });
      }
      // The organization DNs plugins keep in attributes no schema declares
      const top = this.config.ldap_top_organization;
      if (!top || !isDnInBranch(dn, top)) continue;
      const declared = Object.keys(binding.schema.attributes).map(name =>
        name.toLowerCase()
      );
      for (const name of this.pluginPointers()) {
        if (declared.includes(name.toLowerCase())) continue;
        const pointer: SchemaAttribute = { type: 'pointer', branch: [top] };
        out.push({
          binding,
          name,
          attr: pointer,
          pointer,
          multiValued: false,
        });
      }
    }
    return out;
  }

  /**
   * The attributes loaded plugins keep an organization DN in, outside any
   * schema: see {@link DmPlugin.organizationPointers}.
   */
  private pluginPointers(): string[] {
    const seen = new Map<string, string>();
    for (const plugin of Object.values(this.server.loadedPlugins))
      for (const name of plugin.organizationPointers ?? [])
        if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
    return [...seen.values()];
  }

  /**
   * Entries whose attribute holds a given DN.
   *
   * Run without a request, like every other lookup here: these rules answer
   * about the directory as a whole. A rename that only rewrote the references
   * its caller happens to be able to read would leave the rest silently
   * wrong.
   *
   * @param candidate entity and attribute to look into
   * @param dn DN to look for
   * @returns the matching entries, carrying that attribute
   */
  /** The bases found missing, said once each */
  private readonly missingBases = new Set<string>();

  private async searchReferrers(
    candidate: ReferringAttribute,
    dn: string
  ): Promise<Record<string, unknown>[]> {
    // As the server: the references to an entry, whoever may read their holders.
    // The trash too, where it lies under this base: a trashed entry may be
    // restored, so its links are removed, rewritten and guarded as a live
    // one's
    const result = (await this.server.ldap.system
      .search(
        {
          paged: false,
          scope: 'sub',
          filter: `(${candidate.name}=${escapeLdapFilter(dn)})`,
          attributes: ['dn', candidate.name, ENTRY_ID_ATTRIBUTE],
          includeTrash: true,
        },
        candidate.binding.base
      )
      .catch((err: unknown) => {
        // A branch the directory does not hold holds no reference: a schema
        // loaded for an entity this deployment has none of. Said once, as a
        // base set wrong would turn the restriction off without a word.
        if (extractLdapCode(err) !== 32) throw err;
        const base = candidate.binding.base;
        if (!this.missingBases.has(base)) {
          this.missingBases.add(base);
          this.logger.warn(
            `${this.name}: ${base} is not in the directory: no reference to an entry is looked for there`
          );
        }
        return { searchEntries: [] };
      })) as SearchResult;
    return result.searchEntries || [];
  }

  /**
   * Every reference the directory holds to a DN.
   *
   * A reference is a stored value, so this answers about a DN whether or not
   * an entry still carries it — which is what lets the rename ask again
   * afterwards, and what lets a repair run find what an interrupted one left
   * behind.
   *
   * @param dn DN to look for
   * @returns one entry per (referring entry, attribute) pair
   */
  async findReferences(dn: string): Promise<DnReference[]> {
    const found: DnReference[] = [];
    const seen = new Set<string>();
    await Promise.all(
      this.referringAttributes(dn).map(candidate =>
        this.server.ldap.queryLimit(async () => {
          for (const entry of await this.searchReferrers(candidate, dn)) {
            const holder = String(entry.dn);
            // Two entities can share a branch — the shipped groups live
            // inside the base the organizations declare — so the same entry
            // can be reached twice for the same attribute. Rewriting it twice
            // would fail the second time, on a value no longer there.
            const key = `${asDn(holder)} ${candidate.name.toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const [entryUUID] = entryValues(entry, ENTRY_ID_ATTRIBUTE);
            found.push({
              dn: holder,
              attribute: candidate.name,
              values: entryValues(entry, candidate.name),
              multiValued: candidate.multiValued,
              ...(entryUUID ? { entryUUID } : {}),
            });
          }
        })
      )
    );
    return found;
  }

  /**
   * Identity of a reference, for comparing the two passes below.
   *
   * @param reference reference to name
   * @returns a key equal for the same attribute of the same entry
   */
  private static referenceKey(reference: DnReference): string {
    return `${asDn(reference.dn)} ${reference.attribute.toLowerCase()}`;
  }

  /**
   * Point every reference at the new DN.
   *
   * Each rewrite is attempted on its own and its failure collected rather
   * than thrown: the rename itself has already been committed by the time
   * this runs, so refusing the whole thing would report a directory state
   * that does not exist. The caller answers 207 with this report.
   *
   * The write is a plain modify, never the group plugin's member API: that
   * one fires member validation, which creates missing external members —
   * work that has no business running while an existing DN is being respelled.
   *
   * **The directory may have done part of the work already.** OpenLDAP's
   * `refint` overlay rewrites the attributes it is configured for — `member`,
   * `owner`, `uniqueMember`, `manager`, `memberOf` in the stock configuration
   * — the moment a `modifyDN` lands, and knows nothing of the rest. Which
   * attributes, and whether the overlay is there at all, is a property of the
   * deployment. So the references are looked for a second time, *after* the
   * rename: what is still stale is what this has to write, and what is no
   * longer there was written by the directory itself and counts as done.
   * Re-adding a value the overlay had already added is refused with
   * `attributeOrValueExists`, which would have been reported as a 207 on a
   * directory that was in fact perfectly consistent.
   *
   * @param references what {@link findReferences} found, before the rename
   * @param oldDn DN as it was
   * @param newDn DN as it now is
   * @param rights whose rights the writes are made with
   * @returns how many references now name the new DN, and what was left behind
   */
  async rewriteReferences(
    references: DnReference[],
    oldDn: string,
    newDn: string,
    rights: RewriteRights
  ): Promise<ReferenceRewriteReport> {
    const stale = asDn(oldDn);
    const target = asDn(newDn);
    if (stale === target) return { updated: 0, failed: [] };

    const context =
      rights.as === 'caller' ? changeContext(rights.req) : rights.context;
    // Bound to the request for the caller's rights, so each rewrite is
    // authorized on the branch it writes in
    const ldap =
      rights.as === 'caller'
        ? this.server.ldap.forRequest(rights.req)
        : {
            // As the server: the rename was authorized, whoever may write the holders
            modify: (dn: string, changes: ModifyRequest): Promise<boolean> =>
              this.server.ldap.system.modify(dn, changes, undefined, {
                context,
              }),
          };
    // A plugin's own attributes are its bookkeeping, written as the server
    // whoever renamed: the plugin keeps them, and judges them itself
    const owned = new Set(this.pluginPointers().map(n => n.toLowerCase()));
    const bookkeeping = {
      modify: (dn: string, changes: ModifyRequest): Promise<boolean> =>
        this.server.ldap.system.modify(dn, changes, undefined, {
          context: { ...context, bookkeeping: true },
        }),
    };

    // What still names the old DN, and how the directory spells it now.
    const remaining = new Map<string, DnReference>();
    let stillStale = await this.findReferences(oldDn);
    // What a plugin computes is the plugin's to write. A rename no API asked
    // for keeps the write, should the plugin not follow
    if (rights.as === 'caller' || !rights.withComputed) {
      const computed = await this.computedKeys([...references, ...stillStale]);
      const written = (reference: DnReference): boolean =>
        !computed.has(LdapEnterpriseRules.referenceKey(reference));
      stillStale = stillStale.filter(written);
      references = references.filter(written);
    }
    for (const reference of stillStale)
      remaining.set(LdapEnterpriseRules.referenceKey(reference), reference);

    // Everything found before the rename and no longer found now was
    // respelled by the directory while we were not looking.
    let updated = references.filter(
      reference => !remaining.has(LdapEnterpriseRules.referenceKey(reference))
    ).length;
    const failed = new Map<string, number>();

    await Promise.all(
      [...remaining.values()].map(reference =>
        this.server.ldap.queryLimit(async () => {
          try {
            await this.applyRewrite(
              owned.has(reference.attribute.toLowerCase()) ? bookkeeping : ldap,
              reference,
              stale,
              target,
              newDn
            );
            updated++;
          } catch (err) {
            // The operator needs both DNs and the attribute to finish by
            // hand; the client is told the attribute and a count, no more.
            this.logger.error(
              `Rename ${oldDn} -> ${newDn}: could not rewrite ${reference.attribute} of ${reference.dn}: ${String(err)}`
            );
            failed.set(
              reference.attribute,
              (failed.get(reference.attribute) || 0) + 1
            );
          }
        })
      )
    );

    return {
      updated,
      failed: [...failed].map(([attribute, count]) => ({ attribute, count })),
    };
  }

  /**
   * The keys of the references a plugin computes itself: the members of a
   * rule group, which the plugin brings to the new DN.
   */
  private async computedKeys(references: DnReference[]): Promise<Set<string>> {
    const distinct = new Map(
      references.map(reference => [
        LdapEnterpriseRules.referenceKey(reference),
        reference,
      ])
    );
    const computed = new Set<string>();
    await Promise.all(
      [...distinct].map(([key, { dn, attribute }]) =>
        this.server.ldap.queryLimit(async () => {
          if (
            await isComputedReference(this.server.loadedPlugins, dn, attribute)
          )
            computed.add(key);
        })
      )
    );
    return computed;
  }

  /**
   * Respell one reference, converging when the directory is respelling it at
   * the same moment.
   *
   * `refint` does its fixups in a task of its own, *after* the `modifyDN` has
   * answered, so a rewrite of one of its attributes is a race nobody can win
   * by looking first: the overlay may land between the search and the modify.
   * Both outcomes of that race say the same thing —
   * `attributeOrValueExists` that the new DN is already in, `noSuchAttribute`
   * that the old one is already out — so the entry is read again and the
   * remaining half, if any, is applied. Anything else is a real failure.
   *
   * @param ldap directory to write through, bound to the request
   * @param reference reference to rewrite
   * @param stale canonical form of the old DN
   * @param target canonical form of the new DN
   * @param newDn new DN, as it is to be written
   * @throws whatever the directory answered, when it is not a race
   */
  private async applyRewrite(
    ldap: { modify(dn: string, changes: ModifyRequest): Promise<boolean> },
    reference: DnReference,
    stale: string,
    target: string,
    newDn: string
  ): Promise<void> {
    const changes = this.rewrite(reference, stale, target, newDn);
    if (!changes) return;
    try {
      await ldap.modify(reference.dn, changes);
      return;
    } catch (err) {
      const code = (err as { code?: number }).code;
      // 20 attributeOrValueExists, 16 noSuchAttribute
      if (code !== 20 && code !== 16) throw err;
      this.logger.debug(
        `Rewrite of ${reference.attribute} on ${reference.dn} met a concurrent one (code ${code}); reading it back`
      );
    }

    const fresh = {
      ...reference,
      values: await this.freshValues(reference.dn, reference.attribute),
    };
    const retry = this.rewrite(fresh, stale, target, newDn);
    // Nothing of the old DN is left: the directory finished the job itself.
    if (!retry) return;
    await ldap.modify(fresh.dn, retry);
  }

  /**
   * Read one attribute of one entry, past the cache.
   *
   * The cached copy may predate a write nobody here made — `refint` fixing
   * its own attributes — and the cache is only invalidated by the writes
   * this process performs.
   *
   * @param dn entry to read
   * @param name attribute to read
   * @returns its values, as the directory spells them
   */
  private async freshValues(dn: string, name: string): Promise<string[]> {
    this.server.ldap.invalidateCache(dn);
    // As the server: a re-read of what this rewrite wrote
    const result = (await this.server.ldap.system.search(
      { paged: false, scope: 'base', attributes: [name] },
      dn
    )) as SearchResult;
    const entry = result.searchEntries?.[0];
    return entry ? entryValues(entry, name) : [];
  }

  /**
   * The modification that respells one reference.
   *
   * A list has the stale values deleted and the new one added, so the other
   * members of a group are left alone — and nothing is added when the new DN
   * is already there, which is what a repair run finds. A single-valued
   * attribute is replaced instead: `ldapActions` emits an `add` before a
   * `delete`, which a single-valued attribute refuses, and the replacement is
   * built from the values read so that a directory holding more than the
   * schema says loses none of them.
   *
   * @param reference reference to rewrite
   * @param stale canonical form of the old DN
   * @param target canonical form of the new DN
   * @param newDn new DN, as it is to be written
   * @returns the changes, or undefined when there is nothing to do
   */
  private rewrite(
    reference: DnReference,
    stale: string,
    target: string,
    newDn: string
  ): ModifyRequest | undefined {
    const attribute = reference.attribute;
    // Nothing moved, so nothing to respell. Worth saying rather than
    // computing: the two branches below both read "the new DN is already
    // there", and would delete the reference instead of leaving it.
    if (stale === target) return undefined;
    const obsolete = reference.values.filter(value => asDn(value) === stale);
    // The entry matched the search but holds no value equal to the DN: the
    // directory's matching rule was looser than a DN comparison. Nothing to
    // rewrite, and nothing to guess.
    if (obsolete.length === 0) return undefined;
    const already = reference.values.some(value => asDn(value) === target);

    if (!reference.multiValued) {
      const kept: string[] = [];
      for (const value of reference.values) {
        const replaced = asDn(value) === stale ? newDn : value;
        if (!kept.some(seen => asDn(seen) === asDn(replaced)))
          kept.push(replaced);
      }
      return { replace: { [attribute]: kept } };
    }
    return already
      ? { delete: { [attribute]: obsolete } }
      : { delete: { [attribute]: obsolete }, add: { [attribute]: newDn } };
  }

  /**
   * Read a single entry, without a request so the lookup is not narrowed by
   * the caller's own permissions: these rules answer about the directory as a
   * whole, not about what one manager may see.
   *
   * @param dn entry to read
   * @returns the entry, or null when it does not exist
   * @throws whatever else the directory answers: taken for a missing entry, a
   *   failed read would lift the rule asking, a mail domain restriction say
   */
  private async readEntry(dn: string): Promise<AttributesList | null> {
    try {
      // As the server: these rules answer about the whole directory, not one caller's view
      const result = (await this.server.ldap.system.search(
        { paged: false, scope: 'base' },
        dn
      )) as SearchResult;
      return result?.searchEntries?.[0] || null;
    } catch (err) {
      // 32 noSuchObject, 34 invalidDNSyntax: no entry has that name
      const code = extractLdapCode(err);
      if (code === 32 || code === 34) return null;
      throw err;
    }
  }
}
