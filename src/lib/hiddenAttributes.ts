/**
 * What an API hides, compared by attribute type rather than by spelling: a
 * type answers under its OID and under each of its names.
 * @module lib/hiddenAttributes
 */
import { FilterParser } from 'ldapts';

import { BadRequestError, ServiceUnavailableError } from './errors.js';
import { filterAttributeKey, filterAttributeNames } from './ldapFilter.js';
import type { SchemaIndex } from './ldapSchema.js';

/** Hidden names resolved to their types, lowercased */
export interface HiddenTypes {
  /** the given names, with the OID and every name of their types */
  names: ReadonlySet<string>;
  /**
   * The same with their supertypes: an assertion on a supertype also tests
   * its subtypes (RFC 4511 §4.5.1.7.1).
   */
  filterNames: ReadonlySet<string>;
}

/** What was resolved, per schema read and per hidden set */
const resolved = new WeakMap<
  SchemaIndex,
  WeakMap<ReadonlySet<string>, HiddenTypes>
>();

/**
 * Resolve hidden attribute names to the directory's attribute types.
 *
 * Kept for as long as both arguments are the same objects, so a set must not
 * be modified once given here.
 *
 * @param hidden lowercased names; one the schema does not know stands alone
 * @param index the directory schema
 */
export function resolveHiddenTypes(
  hidden: ReadonlySet<string>,
  index: SchemaIndex
): HiddenTypes {
  let bySet = resolved.get(index);
  if (!bySet) resolved.set(index, (bySet = new WeakMap()));
  const known = bySet.get(hidden);
  if (known) return known;

  const names = new Set(hidden);
  const filterNames = new Set(hidden);
  for (const name of hidden) {
    const type = index.getAttributeType(filterAttributeKey(name));
    if (!type) continue;
    for (const own of [type.oid, ...type.names]) names.add(own.toLowerCase());
    const seen = new Set<string>();
    let current: typeof type | undefined = type;
    while (current && !seen.has(current.oid)) {
      seen.add(current.oid);
      for (const own of [current.oid, ...current.names])
        filterNames.add(own.toLowerCase());
      current = current.sup ? index.getAttributeType(current.sup) : undefined;
    }
  }
  const types = { names, filterNames };
  bySet.set(hidden, types);
  return types;
}

/** The refusal of what cannot be answered safely without the schema. */
export function hiddenTypesUnknown(err: unknown): ServiceUnavailableError {
  return new ServiceUnavailableError(
    'The directory schema is needed to hide attributes by type: ' +
      `${err instanceof Error ? err.message : String(err)}`
  );
}

/**
 * The directory schema, for hiding attributes by type. One without attribute
 * types, as an ACL on their values gives, resolves nothing: it counts as
 * unreadable.
 *
 * @param read reads the schema
 * @throws ServiceUnavailableError when the schema cannot be read
 */
export async function schemaForHiding(
  read: () => Promise<SchemaIndex>
): Promise<SchemaIndex> {
  let index: SchemaIndex;
  try {
    index = await read();
  } catch (err) {
    throw hiddenTypesUnknown(err);
  }
  if (index.schema.attributeTypes.length === 0)
    throw hiddenTypesUnknown('it lists no attribute types');
  return index;
}

/**
 * Parse a filter written by a client, before it reaches the directory.
 *
 * @throws BadRequestError naming the offending expression
 */
export function parseClientFilter(filter: string): unknown {
  try {
    return FilterParser.parseString(filter);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new BadRequestError(
      `Invalid LDAP filter ${JSON.stringify(filter)}: ${detail}. ` +
        'A filter must be parenthesised, e.g. (cn=foo) or (|(cn=*foo*)(ou=*foo*))'
    );
  }
}

/**
 * Refuse a filter testing a hidden attribute: the search runs with the
 * service account's rights, so whether it matches would tell the value.
 *
 * @param parsed what {@link parseClientFilter} returned
 * @param hidden lowercased names, {@link HiddenTypes.filterNames} once
 *        resolved
 * @param api what refuses, for the message
 * @throws BadRequestError when the filter tests a hidden attribute
 */
export function assertFilterTestsNoHidden(
  parsed: unknown,
  hidden: ReadonlySet<string>,
  api: string
): void {
  if (hidden.size === 0) return;
  for (const name of filterAttributeNames(parsed)) {
    // An extensible match without an attribute runs over every attribute
    if (name === '')
      throw new BadRequestError(
        `The filter matches on every attribute, which ${api} does ` +
          'not expose while attributes are hidden'
      );
    if (hidden.has(filterAttributeKey(name)))
      throw new BadRequestError(
        `The filter tests an attribute ${api} does not expose`
      );
  }
}
