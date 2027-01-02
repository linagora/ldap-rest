import type {
  AttributesList,
  AttributeValue,
  ModifyRequest,
} from '../lib/ldapActions.js';
import { BadRequestError } from '../lib/errors.js';
import { filterAttributeKey } from '../lib/ldapFilter.js';
import {
  assertRfc4514Escapes,
  getCompiledRegex,
  isDnInBranch,
  isDnSyntax,
  normalizeDn,
} from '../lib/utils.js';

/**
 * Scalar and container types an entity schema may declare.
 *
 * `pointer` is a DN reference validated against `branch`; `date` is an LDAP
 * generalized time (`yyyyMMddHHmmss[.SSS]Z`).
 */
export type SchemaAttributeType =
  'string' | 'number' | 'integer' | 'boolean' | 'date' | 'array' | 'pointer';

/**
 * Semantic role of an attribute: what it *means*, independent of the concrete
 * LDAP attribute holding it. Core code is written against roles so that a
 * deployment with a different directory layout reuses it unchanged — the name
 * of the attribute and the values it takes are configuration.
 *
 * The type is a plain string: the list below is what the core itself looks
 * for, and a deployment is free to add its own for its plugins.
 *
 * | Role               | Meaning                                              |
 * | ------------------ | ---------------------------------------------------- |
 * | `identifier`       | RDN value of the entry                               |
 * | `displayName`      | Human-readable name                                  |
 * | `primaryEmail`     | Main mail address                                    |
 * | `emailAliases`     | Further addresses of the same mailbox                |
 * | `emailQuota`       | Mailbox size limit, in bytes                         |
 * | `organizationLink` | DN of the organization the entry belongs to          |
 * | `organizationPath` | Human-readable path of that organization             |
 * | `members`          | DNs of the members of a group                        |
 * | `owners`           | DNs allowed to write to a restricted group           |
 * | `accountStatus`    | Lifecycle state of an account (enabled / disabled…)  |
 * | `password`         | Credential                                           |
 * | `passwordReset`    | Flag forcing a password change at next login         |
 * | `accountExpiry`    | Date after which the account is to be removed        |
 * | `accountDisableDate` | Date on which the account is to be disabled         |
 * | `accountReminderDays` | Days before those dates a reminder is raised        |
 * | `domainLink`       | DNs of the mail domains an organization may use      |
 * | `domainName`       | Domain name carried by a domain entry                |
 *
 * Clients look for more: `givenName` and `surname` name the parts of a
 * person's name, which a form composes the `displayName` from.
 */
export type SchemaRole = string;

/**
 * A piece of text a client shows, in one or several languages.
 *
 * A plain string is the text itself. A map is keyed by language tag, and a
 * client picks the closest one it can:
 *
 * ```json
 * "label": { "en": "Department", "fr": "Département" }
 * ```
 *
 * These words belong to the deployment, not to the product — they name *its*
 * entities and attributes — so their translations belong in its schemas
 * rather than in a catalogue shipped with the code.
 */
export type LocalizedText = string | Record<string, string>;

/**
 * Pick the text of a {@link LocalizedText} for a language: the exact tag,
 * then its primary language, then English, then whatever the map holds.
 *
 * @param text plain string or map keyed by language tag
 * @param language tag to look for, English when omitted
 * @returns the text, or undefined when there is none
 */
export function localizedText(
  text: LocalizedText | undefined,
  language = 'en'
): string | undefined {
  if (text === undefined || text === null) return undefined;
  if (typeof text === 'string') return text || undefined;
  const primary = language.split('-')[0].toLowerCase();
  for (const key of [language, primary, 'en']) if (text[key]) return text[key];
  return Object.values(text).find(Boolean);
}

/**
 * Refusal of a value that failed its schema `test`, for a `BadRequestError`.
 *
 * When the schema carries a `hint`, the message says what a valid value
 * looks like instead of only that this one was not. The hint lives next to
 * the pattern so the two cannot drift apart, and so a client can show it
 * under the field *before* the user gets it wrong. Its English text is
 * quoted, the language of every other API message.
 *
 * @param name attribute name
 * @param attr its schema definition
 * @returns the message
 */
export function invalidValueMessage(
  name: string,
  attr: SchemaAttribute | undefined
): string {
  const hint = localizedText(attr?.hint || attr?.items?.hint);
  return `Invalid value for attribute "${name}"${hint ? `: ${hint}` : ''}`;
}

/**
 * Refusal of a value longer than its attribute accepts, for a
 * `BadRequestError`. Said apart from {@link invalidValueMessage}: the value
 * is not malformed, it is longer than the attribute may hold.
 *
 * @param name attribute name
 * @param maxLength the length it may not exceed
 * @returns the message
 */
export function tooLongMessage(name: string, maxLength: number): string {
  return `Attribute "${name}" accepts at most ${maxLength} characters`;
}

/** Roles the core itself looks for. See {@link SchemaRole}. */
export const CORE_ROLES = [
  'identifier',
  'displayName',
  'primaryEmail',
  'emailAliases',
  'emailQuota',
  'organizationLink',
  'organizationPath',
  'members',
  'owners',
  'accountStatus',
  'password',
  'passwordReset',
  'accountExpiry',
  'accountDisableDate',
  'accountReminderDays',
  'domainLink',
  'domainName',
] as const;

/**
 * How a uniqueness constraint is evaluated.
 *
 * By default the value must be unique among the entries of the entity's own
 * branch. `branches` widens the search to a shared namespace — a mail address
 * belongs to accounts *and* to distribution lists — and `attributes` names the
 * other attributes that hold values of that same namespace.
 */
export interface UniqueConstraint {
  /**
   * Extra branches searched besides the entity's own base. Each entry may use
   * the `__ldap_base__` placeholder, like `branch`.
   */
  branches?: string[];
  /**
   * Other attributes sharing the value namespace, searched alongside the
   * attribute itself (e.g. `mailAlternateAddress` for `mail`).
   */
  attributes?: string[];
  /**
   * Value exempted from the check. A directory may use a placeholder for
   * non-individual entries (a shared payroll number, say); that value is
   * allowed to repeat.
   */
  sentinel?: string;
  /** Extra LDAP filter narrowing the search, e.g. `(objectClass=twakeAccount)` */
  filter?: string;
}

/**
 * Derivation of a generated attribute from another attribute of the same
 * entry. Used for identifiers built from the mail address, where the client
 * never supplies the value.
 */
export interface GeneratedFrom {
  /** Source attribute, e.g. `mail` */
  attribute: string;
  /**
   * Regex whose first capturing group is the generated value. Applied to the
   * source value; when it does not match, the whole source value is used.
   */
  extract?: string;
  /** Lowercase the result */
  lowercase?: boolean;
  /**
   * Characters to drop from the extracted value, as an extended regular
   * expression. A mail local part may legally hold `+`, `'` or `!`, which an
   * identifier charset usually refuses; without this the entry becomes
   * uncreatable, since the client may not send the generated attribute
   * either. `[^a-zA-Z0-9._-]` keeps what a `uid` accepts.
   */
  strip?: string;
  /**
   * What to do when the generated value is already taken. `error` (the
   * default) refuses the creation; `suffix` appends `-2`, `-3`, … until a free
   * value is found.
   */
  onCollision?: 'error' | 'suffix';
}

export interface SchemaAttribute {
  type: SchemaAttributeType;
  items?: {
    type: string;
    test?: string | RegExp;
    hint?: LocalizedText;
    branch?: string[];
    /** Longest value, in UTF-16 code units, before `test` runs on it */
    maxLength?: number;
  };
  default?: AttributeValue;
  required?: boolean;
  test?: string | RegExp;
  /**
   * Longest value, in UTF-16 code units, `test` is asked to judge: a longer one is
   * refused before the pattern reads it. Without it, the length is
   * {@link DEFAULT_MAX_LENGTH}; an attribute holding longer values declares
   * it here, the reason being in `docs/client-development/schemas/README.md`.
   */
  maxLength?: number;
  /**
   * Plain-language description of `test`, shown to the user *before* they get
   * a value wrong — "A phone number such as 999 9999". It travels with the
   * schema so the pattern and its explanation cannot drift apart, and so a
   * client never has to hardcode either.
   */
  hint?: LocalizedText;
  /**
   * What the attribute is, for a client to show on demand — a tooltip next to
   * the label — where its label alone does not say: "Employee ID" names a
   * number, not whose records hold it.
   */
  help?: LocalizedText;
  branch?: string[];
  fixed?: boolean;
  /** Semantic role(s) — see {@link SchemaRole} */
  role?: SchemaRole | SchemaRole[];
  /**
   * Computed server-side. Refused when a client supplies it; still writable by
   * the core and by plugins.
   *
   * The refusal is about *attribute names in a payload*, not about the entry
   * being immutable: an endpoint parameter that happens to end up in a
   * generated attribute is not one of them. `POST /ldap/{resource}/{id}/rename`
   * takes a `newId` and `POST /ldap/{resource}/{id}/move` a `targetOrgDn`, and
   * both then write a `generated` attribute themselves — while
   * `PUT /ldap/{resource}/{id}` naming that attribute is still refused.
   */
  generated?: boolean;
  /** How a `generated` value is derived from another attribute */
  generatedFrom?: GeneratedFrom;
  /**
   * Operational or derived attribute: refused in input and never written.
   * `memberOf` is the archetype — membership is driven from the group side.
   */
  readOnly?: boolean;
  /**
   * Never returned to a client, though it may still be written. Covers the
   * write-only attributes of a password reset.
   */
  neverReturn?: boolean;
  /** Value must be unique; `true` means "unique within this entity" */
  unique?: boolean | UniqueConstraint;
  /**
   * Canonicalisation applied to an incoming value before it is stored.
   *
   * `byteSize` reads a human-readable size (`5GB`, `500MB`, `2048`) and stores
   * the number of bytes, so the same value means the same thing whether it
   * arrived on a creation or an update.
   */
  normalize?: 'byteSize';
  /**
   * Whether a client's "search everywhere" should include this attribute.
   *
   * Which attributes can be searched at all is a property of the deployment,
   * not of the code: a substring filter on an attribute the directory has not
   * indexed scans the branch. A schema that marks none leaves the client to
   * guess — every returnable, single-valued, non-pointer attribute — which is
   * right for a small branch and wrong for a large one. Marking even one
   * attribute replaces the guess entirely, so the list is exactly what the
   * deployment indexed.
   */
  searchable?: boolean;
  /**
   * Named states of a lifecycle attribute, mapping a semantic name the API
   * speaks (`enabled`, `disabled`) to the concrete value this directory
   * stores. What "disabled" *is* — a DN in a nomenclature, a string, a
   * boolean — is a property of the deployment, never of the code.
   */
  states?: Record<string, AttributeValue>;
  /**
   * For a `pointer`, or a list of them: what deleting the entry it points at
   * does to the reference. `restrict` refuses the deletion while any entry
   * still references it; `remove` takes the deleted DN out of the attribute;
   * `ignore` leaves the reference dangling. The default is `remove` for an
   * attribute carrying the `members` role, `ignore` for any other.
   */
  referentialIntegrity?: 'restrict' | 'remove' | 'ignore';
  /**
   * For a `members`-role attribute: refuse to delete the entry while it still
   * has members. The placeholder member some directories need to keep a
   * `groupOfNames` valid (`--group-dummy-user`) does not count.
   */
  deleteGuard?: 'nonEmpty';
  /**
   * For a mail attribute: which set of domains the address must belong to.
   *
   * `organization` walks up from the entry's organization, collecting the
   * domains declared on it and on each of its ancestors; `directory` accepts
   * any domain declared anywhere in the directory. When no domain is declared
   * at all, any address passes.
   */
  mailDomainScope?: 'organization' | 'directory';
  /**
   * Accept a subdomain of an authorised domain — `list@lists.example.org`
   * under `example.org`. Off by default: the domain must match exactly.
   */
  allowSubdomains?: boolean;
  /** Section of a form the attribute belongs to, e.g. `Mailbox settings` */
  group?: LocalizedText;
  /** Name a client shows for this attribute, in one or several languages */
  label?: LocalizedText;
}

export interface Schema {
  strict: boolean;
  attributes: {
    [key: string]: SchemaAttribute;
  };
  /**
   * Metadata about the entity itself, present in a schema file loaded by
   * `ldapFlatGeneric` (the whole file is parsed as a `Schema`, so this is what
   * that parse actually carries — narrowing to the declared type must not
   * silently drop it). A schema attached to a plugin without its own file
   * carries none of this.
   */
  entity?: {
    /** Name a client shows for the collection, in one or several languages */
    label?: LocalizedText;
    /** Same, for a single entry */
    singularLabel?: LocalizedText;
    /**
     * What a client shows for an entry, keyed by its main attribute value:
     * the readable name of a nomenclature value a pointer lands on
     */
    valueLabels?: Record<string, LocalizedText>;
  };
}

/**
 * Tell whether an attribute carries a given semantic role.
 *
 * @param attr attribute definition
 * @param role role to look for
 * @returns true when the attribute declares that role
 */
export function hasRole(
  attr: SchemaAttribute | undefined,
  role: SchemaRole
): boolean {
  if (!attr?.role) return false;
  return Array.isArray(attr.role)
    ? attr.role.includes(role)
    : attr.role === role;
}

/**
 * Find the attribute of a schema carrying a given semantic role.
 *
 * This is the lookup that keeps core code free of concrete attribute names:
 * `roleAttribute(schema, 'accountStatus')` returns `twakeAccountStatus` for a
 * Twake directory and whatever another deployment chose for its own.
 *
 * @param schema entity schema
 * @param role role to look for
 * @returns attribute name, or undefined when no attribute declares that role
 */
export function roleAttribute(
  schema: Schema | undefined,
  role: SchemaRole
): string | undefined {
  if (!schema) return undefined;
  for (const [name, attr] of Object.entries(schema.attributes)) {
    if (hasRole(attr, role)) return name;
  }
  return undefined;
}

/**
 * Find every attribute of a schema carrying a given semantic role.
 *
 * @param schema entity schema
 * @param role role to look for
 * @returns attribute names, in declaration order
 */
export function roleAttributes(
  schema: Schema | undefined,
  role: SchemaRole
): string[] {
  if (!schema) return [];
  return Object.entries(schema.attributes)
    .filter(([, attr]) => hasRole(attr, role))
    .map(([name]) => name);
}

/**
 * Find an attribute definition by the name a request or the directory uses.
 *
 * LDAP attribute names are case-insensitive and may carry options
 * (`cn;lang-fr`), while schema keys are written in one spelling. Looking a
 * name up verbatim lets `TWAKEDEPARTMENTPATH` slip past a rule written for
 * `twakeDepartmentPath`, though the directory treats both as the same.
 *
 * @param schema entity schema
 * @param name attribute name, in any case, with or without options
 * @returns the schema's own spelling and the definition, or undefined
 */
export function schemaAttribute(
  schema: Schema | undefined,
  name: string
): [string, SchemaAttribute] | undefined {
  if (!schema) return undefined;
  const base = name.split(';')[0];
  const exact = Object.hasOwn(schema.attributes, base)
    ? schema.attributes[base]
    : undefined;
  if (exact) return [base, exact];
  const lower = base.toLowerCase();
  for (const [key, attr] of Object.entries(schema.attributes)) {
    if (key.toLowerCase() === lower) return [key, attr];
  }
  return undefined;
}

/**
 * Every attribute name a modify request touches: added, replaced or deleted.
 *
 * A delete counts as much as a replace: removing a computed attribute is
 * setting it, to nothing, and nothing the client does afterwards can put it
 * back. `delete` comes as a list of names or as an object of values to remove.
 *
 * @param body modify request
 * @returns attribute names, as the client spelt them
 */
export function modifiedAttributeNames(body: {
  add?: object;
  replace?: object;
  delete?: string[] | object;
}): string[] {
  return [
    ...Object.keys(body.add || {}),
    ...Object.keys(body.replace || {}),
    ...(Array.isArray(body.delete)
      ? body.delete.map(String)
      : Object.keys(body.delete || {})),
  ];
}

/**
 * The text the directory stores for a JSON value. ldapts throws on anything
 * but a string or a Buffer, which reached the client as a 500: a number is
 * written as text where the schema declares one, a boolean as LDAP's
 * `TRUE` / `FALSE`, and anything else is refused.
 *
 * The attribute is read as a request names it, under any case and with or
 * without a `;binary` option: the value is converted by its type, as the
 * validator accepted it.
 *
 * @param schema schema of the entry, if any
 * @param field attribute name
 * @param value value as the client sent it
 * @returns the value to write
 * @throws BadRequestError when the value cannot be written as text
 */
export function toDirectoryValue(
  schema: Schema | undefined,
  field: string,
  value: AttributeValue
): AttributeValue {
  if (
    (value as unknown) === null ||
    typeof value === 'string' ||
    Buffer.isBuffer(value)
  )
    return value;
  const attr = schemaAttribute(schema, field)?.[1];
  const asText = (v: unknown, type: string | undefined): string | Buffer => {
    if (typeof v === 'string' || Buffer.isBuffer(v)) return v;
    if (
      typeof v === 'number' &&
      Number.isFinite(v) &&
      (type === 'number' || type === 'integer')
    )
      return String(v);
    if (typeof v === 'boolean' && type === 'boolean')
      return v ? 'TRUE' : 'FALSE';
    throw new BadRequestError(
      `Attribute "${field}" must be a string or an array of strings`
    );
  };
  if (Array.isArray(value))
    return (value as unknown[]).map(v =>
      asText(v, attr?.items?.type ?? attr?.type)
    ) as string[] | Buffer[];
  return asText(value, attr?.type);
}

/**
 * {@link toDirectoryValue} on every value of an entry about to be created,
 * in place.
 *
 * @param schema schema of the entry, if any
 * @param entry attributes sent by the client
 */
export function toDirectoryEntry(
  schema: Schema | undefined,
  entry: AttributesList
): void {
  for (const [field, value] of Object.entries(entry))
    entry[field] = toDirectoryValue(schema, field, value);
}

/**
 * {@link toDirectoryValue} on every value a modify request carries, in place:
 * added, replaced, and deleted when `delete` names values.
 *
 * @param schema schema of the entry, if any
 * @param changes modify request
 */
export function toDirectoryChanges(
  schema: Schema | undefined,
  changes: ModifyRequest
): void {
  if (changes.add) toDirectoryEntry(schema, changes.add);
  if (changes.replace) toDirectoryEntry(schema, changes.replace);
  if (changes.delete && !Array.isArray(changes.delete))
    toDirectoryEntry(schema, changes.delete);
}

/**
 * Lowercased names of the attributes marked `neverReturn` in any of the given
 * schemas.
 *
 * @param schemas schemas to read, undefined entries skipped
 * @returns lowercased attribute names
 */
export function neverReturnAttributes(
  schemas: Iterable<Schema | undefined>
): Set<string> {
  const hidden = new Set<string>();
  for (const schema of schemas) {
    if (!schema) continue;
    for (const [name, attr] of Object.entries(schema.attributes)) {
      if (attr.neverReturn) hidden.add(name.toLowerCase());
    }
  }
  return hidden;
}

/**
 * Copy an entry without the attributes of a hidden set.
 *
 * @param entry entry about to be serialised
 * @param hidden lowercased attribute names to leave out, whatever the options
 *        or the `OID.` prefix they are answered with
 * @returns the entry itself when nothing is hidden, a filtered copy otherwise
 */
export function withoutAttributes<T extends object>(
  entry: T,
  hidden: ReadonlySet<string>
): T {
  if (hidden.size === 0) return entry;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(entry)) {
    if (hidden.has(filterAttributeKey(name))) continue;
    out[name] = value;
  }
  return out as T;
}

/**
 * Check the DNs an attribute carries: a `pointer`, or an array whose `items`
 * are pointers or declare a `branch`.
 *
 * Each DN has to sit inside one of the declared branches, compared RDN by RDN
 * (a suffix match reads `uid=x,xou=users,…` as inside `ou=users,…`), and a
 * pointer has to name an entry that exists. The flat entities checked the
 * branch of a single pointer; organizations and groups read neither `items`
 * rule, so an organization accepted a domain link to a DN outside the domains
 * branch, or to none at all — and lost its mail-domain restriction with it.
 *
 * @param field attribute name, for the messages
 * @param attr its schema definition
 * @param value value submitted
 * @param entryExists tells whether a DN names an existing entry
 * @throws BadRequestError naming the first DN that breaks a rule
 */
export async function checkDnValues(
  field: string,
  attr: SchemaAttribute,
  value: AttributeValue,
  entryExists: (dn: string) => Promise<boolean>
): Promise<void> {
  const single = attr.type === 'pointer';
  const branches = single ? attr.branch : attr.items?.branch;
  const mustExist = single || attr.items?.type === 'pointer';
  if (!mustExist && !branches?.length) return;
  if (single && typeof value !== 'string')
    throw new BadRequestError(
      `Attribute "${field}" must be a string (DN pointer)`
    );

  const dns = (Array.isArray(value) ? value : [value]).map(item =>
    String(item)
  );
  // A base search of '' answers the root DSE, so an empty DN would pass as
  // existing
  if (dns.includes(''))
    throw new BadRequestError(`Attribute "${field}" must point to a DN`);
  for (const dn of dns) {
    assertRfc4514Escapes(dn, `Attribute "${field}"`);
    if (branches?.length && !branches.some(branch => isDnInBranch(dn, branch)))
      throw new BadRequestError(
        `Attribute "${field}" must point to a DN within allowed branches: ${branches.join(', ')}`
      );
    let exists = false;
    if (mustExist) {
      try {
        exists = await entryExists(dn);
      } catch {
        // A read that failed leaves it absent
      }
      if (!exists)
        throw new BadRequestError(
          `Attribute "${field}" points to invalid or non-existent DN: ${dn}`
        );
    }
  }
}

/**
 * Longest value a pattern is asked to judge when the schema declares no
 * `maxLength`. See `docs/client-development/schemas/README.md`.
 */
export const DEFAULT_MAX_LENGTH = 4096;

/**
 * The length a value is judged against: `maxLength` on the attribute, else
 * the one on its `items`, else {@link DEFAULT_MAX_LENGTH}.
 */
export function maxLengthOf(attr: SchemaAttribute | undefined): number {
  return attr?.maxLength ?? attr?.items?.maxLength ?? DEFAULT_MAX_LENGTH;
}

/**
 * Tell whether every value of an attribute matches its pattern: `test`, or
 * `items.test` for the elements of an array.
 *
 * A value longer than {@link maxLengthOf} is refused without running the
 * pattern: see {@link SchemaAttribute.maxLength}.
 *
 * @param attr schema definition
 * @param value value submitted
 * @returns false when one value does not match, or is too long
 */
export function matchesPattern(
  attr: SchemaAttribute,
  value: AttributeValue
): boolean {
  const pattern = attr.test ?? attr.items?.test;
  if (!pattern) return true;
  const maxLength = maxLengthOf(attr);
  const regex =
    typeof pattern === 'string' ? getCompiledRegex(pattern) : pattern;
  // The pattern never sees a value past the length, as `tooLongValue` says
  return (Array.isArray(value) ? value : [value]).every(
    item => String(item).length <= maxLength && regex.test(String(item))
  );
}

/**
 * The value past the length its attribute accepts, if one is: what a refusal
 * says, where the pattern would only have said the value is wrong.
 *
 * The default length applies to an attribute carrying a pattern, which it
 * keeps within what the pattern was written for; an attribute without one is
 * bounded only by the `maxLength` its schema declares.
 *
 * @param attr schema definition
 * @param value value submitted
 * @returns the too long value, or undefined when none is
 */
export function tooLongValue(
  attr: SchemaAttribute,
  value: AttributeValue
): AttributeValue | undefined {
  const declared = attr.maxLength ?? attr.items?.maxLength;
  if (declared === undefined && !(attr.test ?? attr.items?.test))
    return undefined;
  const maxLength = declared ?? DEFAULT_MAX_LENGTH;
  return (Array.isArray(value) ? value : [value]).find(
    item => String(item).length > maxLength
  );
}

/**
 * The state of an `accountStatus` attribute that `value` names, as the
 * schema writes it, as text: a DN as a DN, whatever its case and spacing,
 * any other value without case. Undefined unless `value` is a single value
 * naming one of the states the schema declares.
 *
 * @param attr the status attribute's definition
 * @param value the value a client sent
 * @returns the declared value, as the schema writes it
 */
export function declaredState(
  attr: SchemaAttribute,
  value: unknown
): string | undefined {
  const one = Array.isArray(value)
    ? value.length === 1
      ? (value[0] as unknown)
      : undefined
    : value;
  if (typeof one !== 'string' || one.trim() === '') return undefined;
  const asDn = isDnSyntax(one) ? normalizeDn(one) : undefined;
  for (const [, state] of Object.entries(attr.states ?? {})) {
    if (Array.isArray(state)) continue;
    const declared = String(state);
    if (
      asDn !== undefined && isDnSyntax(declared)
        ? normalizeDn(declared) === asDn
        : declared.trim().toLowerCase() === one.trim().toLowerCase()
    )
      return declared;
  }
  return undefined;
}

/**
 * Write the account state a creation names as the schema spells it: a state
 * is matched, as the sweeps and the authorization plugins match it, against
 * the schema's value. Values that name no declared state are left alone,
 * {@link assertClientMaySet} refusing them.
 *
 * @param schema entity schema, when one is loaded
 * @param values the values of the creation, changed in place
 */
export function declaredStates(
  schema: Schema | undefined,
  values: Record<string, unknown>
): void {
  if (!schema) return;
  for (const name of Object.keys(values)) {
    // A name carrying an option is refused, not a state
    if (name.includes(';')) continue;
    const attr = schemaAttribute(schema, name)?.[1];
    if (!attr || !hasRole(attr, 'accountStatus') || !attr.states) continue;
    const declared = declaredState(attr, values[name]);
    if (declared !== undefined) values[name] = declared;
  }
}

/**
 * Refuse a payload naming an attribute the server owns.
 *
 * `generated` and `readOnly` say a value is not the client's to set. The flat
 * entities enforce it on their own paths; organizations and groups have their
 * own routes and need the same guard, or an endpoint promising that a computed
 * path "cannot be changed here" quietly accepts one.
 *
 * A creation may still name the account's state: the `accountStatus`
 * attribute takes one of the states its schema declares, so that an account
 * prepared ahead of its start is never usable, not even between two
 * requests. Any other value is refused; a change goes through `/status`.
 *
 * @param schema entity schema, when one is loaded
 * @param names attribute names carried by the request
 * @param mainAttribute RDN attribute, exempt when nothing derives it
 * @param created the values of a creation, by the names in `names`
 * @throws BadRequestError naming the first attribute the client may not set
 */
export function assertClientMaySet(
  schema: Schema | undefined,
  names: string[],
  mainAttribute?: string,
  created?: Record<string, unknown>
): void {
  if (!schema) return;
  for (const name of names) {
    if (name === 'dn') continue;
    const found = schemaAttribute(schema, name);
    if (!found) continue;
    const [key, attr] = found;
    if (
      mainAttribute &&
      key.toLowerCase() === mainAttribute.toLowerCase() &&
      !attr.generatedFrom
    )
      continue;
    if (!attr.generated && !attr.readOnly) continue;
    // Named as the schema names it: under an option, the value would reach
    // the directory under a name it does not know
    if (
      created &&
      !attr.readOnly &&
      !name.includes(';') &&
      hasRole(attr, 'accountStatus') &&
      attr.states &&
      Object.keys(attr.states).length > 0
    ) {
      const value = created[name];
      if (declaredState(attr, value) !== undefined) continue;
      throw new BadRequestError(
        `Attribute "${name}" takes at creation one of the states the schema declares (${Object.entries(
          attr.states
        )
          .map(([state]) => state)
          .join(', ')}), not ${JSON.stringify(value)}`,
        {
          code: 'invalidState',
          attribute: key,
          ...(typeof value === 'string' ? { value } : {}),
        }
      );
    }
    throw new BadRequestError(
      attr.readOnly
        ? `Attribute "${name}" is read-only and cannot be set`
        : `Attribute "${name}" is computed by the server and cannot be set`,
      // Named as the schema declares it, the name a client's form knows
      { code: attr.readOnly ? 'readOnly' : 'generated', attribute: key }
    );
  }
}

/**
 * A plugin able to say whether it fills a given generated attribute.
 *
 * Declaring the method is the whole contract: an entity asks before it
 * exempts a required attribute from its check, so the answer has to be about
 * that attribute, not about a role the plugin happens to carry.
 */
export interface GeneratedAttributeFiller {
  fillsGeneratedAttribute?: (
    name: string,
    attr: SchemaAttribute,
    schema: Schema
  ) => boolean;
}

/**
 * Name the first required attribute a new entry fails to provide.
 *
 * A `generated` attribute is exempt: it is filled by a hook *after*
 * validation, on purpose — checks must see the payload as the client sent it,
 * never a value the server has already rewritten.
 *
 * Exempt only when something will actually fill it. `generatedFrom` is
 * derived by the entity itself; for the rest, ask the loaded plugins about
 * *this* attribute rather than trusting a role a dozen of them carry. With no
 * filler — a server upgraded without adding `core/ldap/enterpriseRules` —
 * exempting would write an entry missing an attribute its own schema calls
 * required, silently, and the client could not supply it either since
 * `generated` is refused as input. The entry would be unwritable by any
 * route, so demand it and say so instead.
 *
 * Every entity runs this check: the flat branches, the organizations and the
 * groups, each wording the refusal in its own terms.
 *
 * @param schema entity schema, when one is loaded
 * @param entry entry as the client sent it
 * @param plugins loaded plugins, asked about each generated attribute
 * @returns the attribute name to complain about, or undefined
 */
export function missingRequiredAttribute(
  schema: Schema | undefined,
  entry: Record<string, unknown>,
  plugins: Record<string, unknown>
): string | undefined {
  if (!schema) return undefined;
  const filledByAPlugin = (field: string, attr: SchemaAttribute): boolean =>
    Object.values(plugins).some(plugin => {
      const filler = (plugin as GeneratedAttributeFiller)
        .fillsGeneratedAttribute;
      return (
        typeof filler === 'function' && filler.call(plugin, field, attr, schema)
      );
    });
  for (const [field, attr] of Object.entries(schema.attributes)) {
    const value = entry[field];
    const missing =
      value === undefined ||
      value === null ||
      value === '' ||
      (Array.isArray(value) && value.length === 0);
    if (!attr.required || !missing) continue;
    if (attr.generated && (attr.generatedFrom || filledByAPlugin(field, attr)))
      continue;
    return field;
  }
  return undefined;
}
