/**
 * @module lib/appAccounts
 *
 * Whose an applicative account is, for the API and for `sync-app-accounts`:
 * see docs/usage/plugins/integrations/app-accounts.md.
 *
 * @group Libraries
 */
import type { DM } from '../bin/index.js';

import type { SearchResult } from './ldapActions.js';
import { escapeLdapFilter, isDnInBranch } from './utils.js';

export type SearchEntry = SearchResult['searchEntries'][number];

/** An attribute's values as strings, none when it is absent */
export const valuesOf = (
  entry: SearchEntry | undefined,
  name: string
): string[] =>
  [entry?.[name] ?? []]
    .flat()
    .map(String)
    .filter(value => value !== '');

/**
 * Whether an entry outside the applicative branch holds a mail. One in the
 * trash holds none.
 */
export async function heldByUser(
  server: DM,
  mail: string,
  mailAttr: string,
  applicativeBase: string
): Promise<boolean> {
  // As the server: across branches, and nothing found is answered
  const result = (await server.ldap.system.search(
    {
      scope: 'sub',
      filter: `(${mailAttr}=${escapeLdapFilter(mail)})`,
      paged: false,
      attributes: [mailAttr],
    },
    server.config.ldap_base || ''
  )) as SearchResult;
  return (result.searchEntries || []).some(
    entry => !isDnInBranch(entry.dn, applicativeBase)
  );
}
