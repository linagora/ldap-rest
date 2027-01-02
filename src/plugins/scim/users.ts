/**
 * @module plugins/scim/users
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * SCIM Users resource handler — direct access via ldapActions.
 */
import type winston from 'winston';

import type ldapActions from '../../lib/ldapActions.js';
import type {
  AttributesList,
  ModifyRequest,
  SearchResult,
} from '../../lib/ldapActions.js';
import type { DmRequest } from '../../lib/auth/base.js';
import type HookBus from '../../lib/hookBus.js';
import { PpolicyLockCheck } from '../../lib/ppolicyLock.js';
import {
  escapeDnValue,
  escapeLdapFilter,
  isChildOf,
  validateDnValue,
} from '../../lib/utils.js';
import { registerSecretAttributes } from '../../lib/secretAttributes.js';

import { BaseResolver } from './baseResolver.js';
import type { ScimOptions } from './scim.options.js';
import {
  type ResourceMapping,
  type ScimUser,
  type ListResponse,
  type PatchRequest,
  SCHEMA_LIST_RESPONSE,
} from './types.js';
import {
  DEFAULT_USER_MAPPING,
  attributeKey,
  attributeValue,
  loadMappingFile,
  mergeMapping,
  replaceableLdapAttributes,
  ldapToScimUser,
  scimUserToLdap,
  requiredLdapAttributes,
  resolveLockConfig,
  isLocked,
  writeOnlyLdapAttributes,
  type MappingContext,
} from './mapping.js';
import { scimFilterToLdap } from './filter.js';
import { pagedSearch } from './list.js';
import { scimClassFilter } from './objectClass.js';
import { patchToModifyRequest, writePatch } from './patch.js';
import {
  extractLdapCode,
  kindOf,
  ScimError,
  scimInvalidValue,
  scimNotFound,
  scimUniqueness,
} from './errors.js';

export interface ListQuery {
  filter?: string;
  startIndex?: number;
  count?: number;
  attributes?: string[];
  excludedAttributes?: string[];
  sortBy?: string;
  sortOrder?: 'ascending' | 'descending';
}

export interface ScimUsersOptions {
  ldap: ldapActions;
  options: ScimOptions;
  logger: winston.Logger;
  baseResolver: BaseResolver;
  hookBus: HookBus;
  /** `--ppolicy-default-dn`, to tell whether the directory enforces a lock */
  defaultPolicy?: () => string | undefined;
}

/**
 * Does this change set write or clear the attribute backing `active`? A
 * PATCH writes it under the name the directory answered, whatever case the
 * configuration spelled it in.
 */
function touchesLock(changes: ModifyRequest, lockAttribute: string): boolean {
  const lock = lockAttribute.toLowerCase();
  const del = changes.delete;
  return [
    ...Object.keys(changes.replace || {}),
    ...Object.keys(changes.add || {}),
    ...(Array.isArray(del) ? del : Object.keys(del || {})),
  ].some(name => name.toLowerCase() === lock);
}

export class ScimUsers {
  private readonly ldap: ldapActions;
  private readonly options: ScimOptions;
  private readonly logger: winston.Logger;
  private readonly baseResolver: BaseResolver;
  private readonly hookBus: HookBus;
  private readonly mapping: ResourceMapping;
  private readonly rdnAttribute: string;
  private readonly objectClass: string[];
  private readonly idAttribute: string;
  private readonly maxResults: number;
  private readonly maxScanned: number;
  private readonly scimPrefix: string;
  private readonly lockAttribute: string;
  private readonly lockValue: string;
  private readonly lockCheck: PpolicyLockCheck;

  constructor(opts: ScimUsersOptions) {
    this.ldap = opts.ldap;
    this.options = opts.options;
    this.logger = opts.logger;
    this.baseResolver = opts.baseResolver;
    this.hookBus = opts.hookBus;

    this.rdnAttribute = this.options.scim_user_rdn_attribute;
    this.objectClass = this.options.scim_user_object_class;
    this.idAttribute = this.options.scim_id_attribute;
    this.maxResults = this.options.scim_max_results;
    this.maxScanned = this.options.scim_max_scanned;
    this.scimPrefix = this.options.scim_prefix;
    const lock = resolveLockConfig(
      this.options.scim_user_lock_attribute,
      this.options.scim_user_lock_value
    );
    this.lockAttribute = lock.attribute;
    this.lockValue = lock.value;
    this.lockCheck = new PpolicyLockCheck(
      this.ldap,
      this.logger,
      lock.attribute,
      () => opts.defaultPolicy?.()
    );

    const override = this.options.scim_user_mapping;
    this.mapping = mergeMapping(
      DEFAULT_USER_MAPPING,
      override ? loadMappingFile(override) : undefined
    );
    // A writeOnly mapping attribute holds a secret this deployment names its
    // own way; keep it out of the logs as well as out of the API responses.
    registerSecretAttributes(writeOnlyLdapAttributes(this.mapping));
  }

  private ctx(req?: DmRequest): MappingContext {
    return {
      idAttribute: this.idAttribute,
      rdnAttribute: this.rdnAttribute,
      resourceType: 'User',
      baseUrl:
        this.options.scim_base_url ||
        (req?.protocol && req.get
          ? `${req.protocol}://${String(req.get('host') || '')}`
          : ''),
      scimPrefix: this.scimPrefix,
      lockAttribute: this.lockAttribute,
      lockValue: this.lockValue,
    };
  }

  /**
   * LDAP attributes to fetch. The lock attribute backing SCIM `active` is
   * operational on most directories, so it is never returned unless asked
   * for by name.
   */
  private ldapAttributes(withWriteOnly = false): string[] {
    return requiredLdapAttributes(
      this.mapping,
      [this.lockAttribute],
      withWriteOnly
    );
  }

  /** Whether a SCIM id is the RDN value, so its DN is built, not searched */
  private get idIsRdn(): boolean {
    return (
      this.idAttribute === 'rdn' ||
      this.idAttribute.toLowerCase() === this.rdnAttribute.toLowerCase()
    );
  }

  /**
   * The object class a single-resource read must match. A `/Users` route
   * acts on people only: without this, an entry of another kind that shares
   * the DN or the id attribute under the base is reached through it.
   */
  private classFilter(): string {
    return scimClassFilter(this.objectClass);
  }

  /**
   * DN of the entry a SCIM id names.
   *
   * With `--scim-id-attribute rdn` the id is the RDN value and the DN is
   * built from it. With any other attribute (`entryUUID`…) the id is that
   * attribute's value, so the entry is searched for under the user base: an
   * id the server answered must name the same entry when the client sends it
   * back.
   */
  private async dnForId(id: string, req: DmRequest): Promise<string> {
    const base = this.baseResolver.userBase(req);
    if (this.idIsRdn)
      return `${this.rdnAttribute}=${escapeDnValue(id)},${base}`;
    let result: SearchResult;
    try {
      result = (await this.ldap.forRequest(req).search(
        {
          filter: `(&${this.classFilter()}(${this.idAttribute}=${escapeLdapFilter(id)}))`,
          scope: 'sub',
          paged: false,
          attributes: ['dn'],
        },
        base
      )) as SearchResult;
    } catch (err) {
      if (extractLdapCode(err) === 32)
        throw scimNotFound(`User ${id} not found`);
      throw err;
    }
    // An id names one entry: none, or several, is not this one
    if (result.searchEntries?.length !== 1) {
      throw scimNotFound(`User ${id} not found`);
    }
    return result.searchEntries[0].dn;
  }

  async get(req: DmRequest, id: string): Promise<ScimUser> {
    return this.getByDn(req, await this.dnForId(id, req), id);
  }

  private async getByDn(
    req: DmRequest,
    dn: string,
    id: string
  ): Promise<ScimUser> {
    let result: SearchResult;
    try {
      result = (await this.ldap.forRequest(req).search(
        {
          filter: this.classFilter(),
          paged: false,
          scope: 'base',
          attributes: this.ldapAttributes(),
        },
        dn
      )) as SearchResult;
    } catch (err) {
      if (extractLdapCode(err) === 32) {
        throw scimNotFound(`User ${id} not found`);
      }
      throw err;
    }
    if (!result.searchEntries || result.searchEntries.length === 0) {
      throw scimNotFound(`User ${id} not found`);
    }
    return ldapToScimUser(result.searchEntries[0], this.mapping, this.ctx(req));
  }

  async list(
    req: DmRequest,
    query: ListQuery
  ): Promise<ListResponse<ScimUser>> {
    const base = this.baseResolver.userBase(req);
    const startIndex = Math.max(1, query.startIndex || 1);
    const count = Math.min(
      this.maxResults,
      Math.max(0, query.count ?? this.maxResults)
    );

    let ldapFilter = this.classFilter();
    let idEquals: string | undefined;
    if (query.filter) {
      const translated = scimFilterToLdap(query.filter, this.mapping, {
        lockAttribute: this.lockAttribute,
        lockValue: this.lockValue,
        supportsActive: true,
      });
      if (translated.idEquals) {
        idEquals = translated.idEquals;
      } else {
        ldapFilter = `(&${ldapFilter}${translated.ldapFilter})`;
      }
    }

    if (idEquals) {
      // Short-circuit: id eq "..." → direct base-scope lookup
      try {
        const user = await this.get(req, idEquals);
        return {
          schemas: [SCHEMA_LIST_RESPONSE],
          totalResults: 1,
          startIndex: 1,
          itemsPerPage: 1,
          Resources: [user],
        };
      } catch (err) {
        if (err instanceof ScimError && err.statusCode === 404) {
          return {
            schemas: [SCHEMA_LIST_RESPONSE],
            totalResults: 0,
            startIndex: 1,
            itemsPerPage: 0,
            Resources: [],
          };
        }
        throw err;
      }
    }

    const { entries, totalResults } = await pagedSearch({
      directory: this.ldap.forRequest(req),
      base,
      filter: ldapFilter,
      attributes: this.ldapAttributes(),
      startIndex,
      count,
      maxScanned: this.maxScanned,
    });

    // sortBy / sortOrder are parsed for backwards compatibility but not
    // applied — see ServiceProviderConfig.sort.supported = false. Full sort
    // support would require mapping SCIM paths back to LDAP attributes and
    // issuing a server-side ordered search.
    void query.sortBy;
    void query.sortOrder;

    const resources = entries.map(e =>
      ldapToScimUser(e, this.mapping, this.ctx(req))
    );

    return {
      schemas: [SCHEMA_LIST_RESPONSE],
      totalResults,
      startIndex,
      itemsPerPage: resources.length,
      Resources: resources,
    };
  }

  async create(req: DmRequest, resource: ScimUser): Promise<ScimUser> {
    if (!resource.userName) {
      throw scimInvalidValue('userName is required');
    }
    // The hooks read the body as a User: refuse a malformed one before they do
    scimUserToLdap(resource, this.mapping, this.ctx(req), this.objectClass);
    const [user] = await this.hookBus.chain('scimusercreate', [resource, req]);

    const { rdn, attributes } = scimUserToLdap(
      user,
      this.mapping,
      this.ctx(req),
      this.objectClass
    );
    if (!rdn) throw scimInvalidValue('userName is required');
    validateDnValue(rdn, this.rdnAttribute);
    // The mapping may spell the RDN attribute in another case; set its key
    // rather than adding a second spelling of the same attribute
    attributes[
      attributeKey(attributes, this.rdnAttribute) ?? this.rdnAttribute
    ] = rdn;

    const base = this.baseResolver.userBase(req);
    const dn = `${this.rdnAttribute}=${escapeDnValue(rdn)},${base}`;

    try {
      await this.ldap.forRequest(req).add(dn, attributes);
    } catch (err) {
      if (extractLdapCode(err) === 68) {
        throw scimUniqueness(`User ${rdn} already exists`);
      }
      // The lock attribute is written here whenever the body said
      // `active: false`, and a directory without the schema for it refuses
      // the whole add.
      if (attributeValue(attributes, this.lockAttribute) !== undefined) {
        throw this.lockSchemaError(err);
      }
      throw err;
    }

    if (attributeValue(attributes, this.lockAttribute) !== undefined)
      await this.lockCheck.check(dn);

    const created = await this.getByDn(req, dn, rdn);
    this.hookBus.notify('scimusercreatedone', created, dn);
    return created;
  }

  async replace(
    req: DmRequest,
    id: string,
    resource: ScimUser
  ): Promise<ScimUser> {
    const dn = await this.dnForId(id, req);
    // Fetch current LDAP entry so we only delete attributes that actually
    // exist on the entry (avoids noSuchAttribute errors on atomic modify).
    let currentResult: SearchResult;
    try {
      currentResult = (await this.ldap.forRequest(req).search(
        {
          filter: this.classFilter(),
          paged: false,
          scope: 'base',
          attributes: this.ldapAttributes(),
        },
        dn
      )) as SearchResult;
    } catch (err) {
      // The answer a user hidden from the caller gets: the generic one told
      // an absent user from a hidden one
      if (extractLdapCode(err) === 32)
        throw scimNotFound(`User ${id} not found`);
      throw err;
    }
    if (!currentResult.searchEntries?.length) {
      throw scimNotFound(`User ${id} not found`);
    }
    const currentEntry = currentResult.searchEntries[0] as AttributesList;

    const hookInput = await this.hookBus.chain('scimuserupdate', [
      id,
      resource,
      req,
    ]);
    const incoming = hookInput[1];

    const merge = this.options.scim_put_semantics === 'merge';
    const { attributes, active } = scimUserToLdap(
      incoming,
      this.mapping,
      this.ctx(req),
      this.objectClass,
      !merge
    );
    const changes: ModifyRequest = { replace: {}, delete: [] };
    const skipAttrs = new Set(
      [
        'objectClass',
        'entryUUID',
        'createTimestamp',
        'modifyTimestamp',
        this.rdnAttribute,
        // The lock attribute is not a mapped attribute: `active` decides it,
        // below, and a body that says nothing about `active` must leave it
        // alone. Clearing it here would silently release a lock the directory
        // owns — a ppolicy auto-lockout, or one an administrator set.
        this.lockAttribute,
      ].map(name => name.toLowerCase())
    );
    const hasAttrValue = (v: unknown): boolean => {
      if (v == null) return false;
      if (typeof v === 'string') return v.length > 0;
      if (Array.isArray(v)) return v.length > 0 && v.some(x => x != null);
      return true;
    };
    const { writable, writeOnly } = replaceableLdapAttributes(this.mapping);
    const seen = new Set<string>();
    for (const attr of this.ldapAttributes(true)) {
      const name = attr.toLowerCase();
      if (seen.has(name) || skipAttrs.has(name) || !writable.has(name))
        continue;
      seen.add(name);
      const value = attributeValue(attributes, attr);
      if (value != null) {
        changes.replace![attr] = value;
      } else if (
        !merge &&
        !writeOnly.has(name) &&
        hasAttrValue(attributeValue(currentEntry, attr))
      ) {
        (changes.delete as string[]).push(attr);
      }
    }
    // `active` is a full-replace attribute like any other, but only when the
    // body actually carries it. RFC 7644 section 3.5.1 would have omission
    // clear it; here that would defeat a lockout no SCIM client set, so
    // omission means "unchanged" and the deviation is documented.
    const wasLocked = isLocked(currentEntry, {
      lockAttribute: this.lockAttribute,
      lockValue: this.lockValue,
    });
    if (active === false) {
      changes.replace![this.lockAttribute] = this.lockValue;
    } else if (active === true && wasLocked) {
      (changes.delete as string[]).push(this.lockAttribute);
    }

    if (Object.keys(changes.replace || {}).length === 0) delete changes.replace;
    if ((changes.delete as string[]).length === 0) delete changes.delete;

    if (changes.replace || changes.delete) {
      // An LDAP modify is atomic: noSuchAttribute (0x10) means *nothing* was
      // applied. Swallowing it was meant to absorb a delete of an attribute
      // the snapshot said was there and the entry no longer holds — but with
      // `active` in the same change set it answered 200 to a deactivation
      // the directory had rolled back, and the account kept binding. The
      // deletes are already derived from the snapshot, so a 16 here is a
      // concurrent modification, not a routine no-op: report it.
      try {
        await this.ldap.forRequest(req).modify(dn, changes);
      } catch (err) {
        if (active !== undefined) throw this.lockSchemaError(err);
        if (extractLdapCode(err) !== 16) throw err;
        throw new ScimError(
          409,
          `${dn} changed while this PUT was being applied; nothing was ` +
            `written. Retry the request.`
        );
      }
      if (active === false && !wasLocked) await this.lockCheck.check(dn);
    }

    const updated = await this.get(req, id);
    this.hookBus.notify('scimuserupdatedone', id, updated);
    return updated;
  }

  async patch(
    req: DmRequest,
    id: string,
    patch: PatchRequest
  ): Promise<ScimUser> {
    const dn = await this.dnForId(id, req);
    let locks = false;
    await writePatch(dn, async () => {
      const current = await this.currentEntry(req, dn, id); // ensure exists
      const changes = await patchToModifyRequest(patch, {
        mapping: this.mapping,
        lockAttribute: this.lockAttribute,
        lockValue: this.lockValue,
        supportsActive: true,
        current,
      });
      // An empty change set still goes to ldapActions rather than returning
      // early: `ldapmodifyrequest` — where write permission is checked — runs
      // before the changes are examined, and an empty one touches the
      // directory not at all. Answering 200 without it told a caller with no
      // write permission that its write had succeeded.
      //
      // `req` reaches ldapActions bound: the authorization plugins judge
      // `ldapmodifyrequest` by it.
      try {
        await this.ldap
          .forRequest(req)
          .modify(dn, changes, { permissive: true });
      } catch (err) {
        if (touchesLock(changes, this.lockAttribute)) {
          throw this.lockSchemaError(err);
        }
        throw err;
      }
      locks = attributeValue(changes.replace ?? {}, this.lockAttribute) != null;
    });
    if (locks) await this.lockCheck.check(dn);
    const updated = await this.get(req, id);
    this.hookBus.notify('scimuserupdatedone', id, updated);
    return updated;
  }

  /**
   * Re-raise a directory refusal that names the schema, pointing at the flag
   * that caused it.
   *
   * The generic translation in `errors` cannot do this: it sees the error,
   * not the configuration. Only this class knows which attribute was
   * configured to back `active`, and the shipped default —
   * `pwdAccountLockedTime` — exists only where slapd loads the ppolicy
   * overlay, which is the common way to meet this.
   */
  private lockSchemaError(err: unknown): unknown {
    const code = extractLdapCode(err);
    if (code !== 17 && code !== 65) return err;
    const message = err instanceof Error ? err.message : String(err);
    return scimInvalidValue(
      `The directory rejected '${this.lockAttribute}', the attribute backing ` +
        `'active': ${message}. Point --scim-user-lock-attribute and ` +
        `--scim-user-lock-value at an attribute this directory defines ` +
        `(nsAccountLock / TRUE on 389-ds); the default needs the ppolicy ` +
        `overlay.`
    );
  }

  /** Fetch the raw LDAP entry backing a SCIM id, or raise 404. */
  private async currentEntry(
    req: DmRequest,
    dn: string,
    id: string
  ): Promise<AttributesList> {
    let result: SearchResult;
    try {
      result = (await this.ldap.forRequest(req).search(
        {
          filter: this.classFilter(),
          paged: false,
          scope: 'base',
          attributes: this.ldapAttributes(true),
        },
        dn
      )) as SearchResult;
    } catch (err) {
      if (extractLdapCode(err) === 32) {
        throw scimNotFound(`User ${id} not found`);
      }
      throw err;
    }
    if (!result.searchEntries?.length) {
      throw scimNotFound(`User ${id} not found`);
    }
    return result.searchEntries[0];
  }

  async delete(req: DmRequest, id: string): Promise<void> {
    await this.get(req, id); // ensure exists
    const [finalId] = await this.hookBus.chain('scimuserdelete', [id, req]);
    const dn = await this.dnForId(finalId, req);
    await this.ldap.forRequest(req).delete(dn);
    this.hookBus.notify('scimuserdeletedone', finalId, dn);
  }

  /**
   * Given a SCIM member value (typically an id), return the LDAP DN.
   * Used by Groups PATCH and Bulk reference resolution.
   */
  async resolveRef(req: DmRequest, value: string): Promise<string | undefined> {
    if (typeof value !== 'string')
      throw scimInvalidValue(
        `A member value must be a string, got ${kindOf(value)}`
      );
    if (!value) return undefined;
    const base = this.baseResolver.userBase(req);
    // Client-supplied DN: only accept when it falls under the tenant's base,
    // otherwise a client could reference an entry outside its own subtree.
    // Under it, it is looked up as a name is: as the caller, so that an
    // entry hidden from them is one they cannot put in a group.
    const given = value.includes('=') && value.includes(',');
    if (given && !isChildOf(value, base)) return undefined;
    const dn = given
      ? value
      : `${this.rdnAttribute}=${escapeDnValue(value)},${base}`;
    try {
      const res = (await this.ldap
        .forRequest(req)
        .search(
          { paged: false, scope: 'base', attributes: ['dn'] },
          dn
        )) as SearchResult;
      if (res.searchEntries && res.searchEntries.length > 0) {
        return res.searchEntries[0].dn;
      }
    } catch (err) {
      // Only "no such object" is a miss. Anything else — an authorization
      // refusal, a broken connection — must not be read as an absent member,
      // which would silently drop the reference from the group.
      if (extractLdapCode(err) !== 32) throw err;
      // Not there under that DN; try a filter.
    }
    // A DN names one entry: no filter finds it elsewhere
    if (given) return undefined;
    // A member value is a SCIM id: the RDN value, or the value of the id
    // attribute when ids are not RDNs
    const byName = `(${this.rdnAttribute}=${escapeLdapFilter(value)})`;
    const filter = this.idIsRdn
      ? byName
      : `(|${byName}(${this.idAttribute}=${escapeLdapFilter(value)}))`;
    try {
      const res = (await this.ldap.forRequest(req).search(
        {
          filter,
          scope: 'sub',
          paged: false,
          attributes: ['dn'],
        },
        base
      )) as SearchResult;
      if (res.searchEntries && res.searchEntries.length > 0) {
        return res.searchEntries[0].dn;
      }
    } catch (err) {
      if (extractLdapCode(err) !== 32) throw err;
      // The base itself is absent: no match, same as an empty result.
    }
    return undefined;
  }

  get userMapping(): ResourceMapping {
    return this.mapping;
  }
}
