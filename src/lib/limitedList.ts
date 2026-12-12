/**
 * A list of entries under one base, keyed by their main attribute, bounded
 * by a `limit` and saying when it was cut: shared by the flat lists and the
 * groups list, so both answer `limit` the same way.
 */
import type { Request } from 'express';

import type ldapActions from './ldapActions.js';
import type {
  AttributesList,
  LdapList,
  SearchOptions,
  SearchResult,
} from './ldapActions.js';
import { BadRequestError } from './errors.js';
import { extractLdapCode } from './ldapCodes.js';

/** RFC 4511 `maxInt`: the most a search request's size limit can say. */
const LDAP_MAX_INT = 2147483647;

/**
 * Entries keyed by their main attribute, up to `limit` distinct identifiers.
 *
 * Counted after the entries without that attribute are dropped, not as the
 * directory counts them: a subtree search returns the branch's own entry
 * too, and it names nothing a client could ask for. When the search named
 * the attribute, ldapts gives such an entry an empty array rather than
 * nothing, so emptiness is read from the first value.
 *
 * @param mainAttribute attribute holding the identifier
 * @param limit how many identifiers to keep, all when absent
 * @returns the map being filled, and `add`, false once an entry past `limit`
 *          was met and left out
 */
function entryCollector(
  mainAttribute: string,
  limit?: number
): { entries: LdapList; add(batch: AttributesList[]): boolean } {
  const entries: LdapList = {};
  const seen = new Set<string>();
  return {
    entries,
    add(batch: AttributesList[]): boolean {
      for (const e of batch) {
        const value = e[mainAttribute];
        const first = Array.isArray(value) ? value[0] : value;
        if (first === undefined || first === null || first === '') continue;
        const id = String(first);
        if (!seen.has(id)) {
          if (limit !== undefined && seen.size >= limit) return false;
          seen.add(id);
        }
        entries[id] = e;
      }
      return true;
    },
  };
}

/** The options of `listLimited`: the branch, its key, and the search. */
export interface LimitedListOptions {
  /** the branch searched, below its own entry */
  base: string;
  /** attribute holding the identifier the entries are keyed by */
  mainAttribute: string;
  /** LDAP filter, every entry of the branch when absent */
  filter?: string;
  /** attributes to return, all when absent */
  attributes?: string[];
  /** incoming request, forwarded to the authorization hooks */
  req?: Request;
  /** keep at most this many entries, all when absent */
  limit?: number;
}

/**
 * List entries, and say whether some were left out.
 *
 * What the answers are is in docs/usage/plugins/ldap/flat-generic.md
 * ("Long lists"). What the code has to work around: a search carrying a
 * `sizeLimit` is never refused by ldapts — it returns the entries it got
 * and drops the result code, including when the server cut the answer at
 * its own, lower, limit. A bounded search therefore cannot prove a list
 * whole, and only serves as the fallback once the paged walk, which can,
 * has been refused. Its answer is flagged as truncated whatever it holds.
 *
 * @returns the entries, keyed by main attribute, and whether any were left
 *          out
 */
export async function listLimited(
  ldap: ldapActions,
  { base, mainAttribute, filter, attributes, req, limit }: LimitedListOptions
): Promise<{ entries: LdapList; truncated: boolean }> {
  const walk: SearchOptions = {
    // `limit + 2`: the branch's own entry, `limit` entries and the one
    // that says there are more, so that a first page can settle it.
    paged: limit === undefined ? true : { pageSize: Math.min(limit + 2, 100) },
    filter: filter || '(objectClass=*)',
  };
  if (attributes && attributes.length > 0) {
    // Entries are keyed, and counted, by the main attribute: a list that
    // leaves it out would drop every entry.
    const main = mainAttribute.toLowerCase();
    walk.attributes = attributes.some(a => a.toLowerCase() === main)
      ? attributes
      : [...attributes, mainAttribute];
  }
  // One collector for both searches: an `ldapsearchfilter` hook may have
  // let through, before the walk was refused, entries the bounded search
  // spends its `sizeLimit` on without returning.
  const list = entryCollector(mainAttribute, limit);
  try {
    const pages = (await ldap.search(
      walk,
      base,
      req
    )) as AsyncGenerator<SearchResult>;
    // A paged search fails from the walk, not from the call above. Leaving
    // the loop early returns the generator, which releases the connection.
    for await (const page of pages) {
      if (!list.add(page.searchEntries))
        return { entries: list.entries, truncated: true };
    }
    return { entries: list.entries, truncated: false };
  } catch (err) {
    if (limit === undefined || extractLdapCode(err) !== 4) throw err;
  }
  try {
    const bounded = (await ldap.search(
      {
        ...walk,
        paged: false,
        // One over: room for the branch's own entry, which is dropped.
        sizeLimit: Math.min(limit + 1, LDAP_MAX_INT),
      },
      base,
      req
    )) as SearchResult;
    list.add(bounded.searchEntries);
  } catch (err) {
    // Reached only if the bound was lost on the way — an `ldapsearchopts`
    // hook rewriting the options. ldapts then raises the refusal and drops
    // the entries sent before it, so all that is left to answer is that
    // some exist.
    if (extractLdapCode(err) !== 4) throw err;
  }
  return { entries: list.entries, truncated: true };
}

/** The most identifiers a list's `ids=` reads in one request */
export const MAX_LISTED_IDS = 200;

/**
 * The identifiers `ids` names, once each, empty ones dropped.
 *
 * @param ids the comma-separated query value
 * @throws BadRequestError when more than {@link MAX_LISTED_IDS} are named
 */
export function listedIds(ids: string): string[] {
  const unique = [
    ...new Set(
      ids
        .split(',')
        .map(id => id.trim())
        .filter(Boolean)
    ),
  ];
  if (unique.length > MAX_LISTED_IDS)
    throw new BadRequestError(
      `ids names ${unique.length} identifiers, at most ${MAX_LISTED_IDS} are read at once`
    );
  return unique;
}
