/**
 * @module lib/appAccountsSync
 *
 * The work of `bin/sync-app-accounts.mjs`: create the principal accounts that
 * are missing, delete the applicative accounts whose user is gone. An entry is
 * deleted only when what it is and that nobody holds its mail are both sure.
 *
 * @group Libraries
 */
import type { DM } from '../bin/index.js';

import { heldByUser, valuesOf, type SearchEntry } from './appAccounts.js';
import type { AttributesList, SearchResult } from './ldapActions.js';
import { extractLdapCode } from './ldapCodes.js';
import { escapeDnValue, isDnInBranch } from './utils.js';

export interface AppAccountsSyncOptions {
  /** Say what would be changed, and change nothing */
  dryRun?: boolean;
  /** Leave the progress out, and log the changes and doubts as `info` only */
  quiet?: boolean;
  /** Where the progress, the changes and the doubts go; the logger if unset */
  print?: (line: string) => void;
}

export interface AppAccountsSyncResult {
  principalsCreated: number;
  appAccountsDeleted: number;
  principalsDeleted: number;
  /** Entries no user was found for, kept because of a doubt */
  kept: number;
  errors: number;
}

/** The end of the uid `twake/appAccountsApi` gives an app account */
const APP_ACCOUNT_UID = /_c\d{8}$/i;

const messageOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * Bring the applicative branch in line with the users.
 *
 * @throws when the configuration is incomplete, when a branch cannot be read,
 *   or when the users found cannot be all of them. Nothing is deleted then.
 */
export async function syncAppAccounts(
  server: DM,
  { dryRun = false, quiet = false, print }: AppAccountsSyncOptions = {}
): Promise<AppAccountsSyncResult> {
  const { config, logger } = server;
  // As the server: a command line has no caller
  const ldap = server.ldap.system;
  const mailAttr = config.mail_attribute || 'mail';
  const applicativeBase = config.applicative_account_base as string | undefined;
  const userBase = config.ldap_base;
  const userAttr = config.app_accounts_user_attribute || mailAttr;
  const report = (line: string): void => {
    if (print && !quiet) print(line);
    else logger.info(line);
  };
  const info = (line: string): void => {
    if (!quiet) report(line);
  };

  if (!applicativeBase)
    throw new Error('DM_APPLICATIVE_ACCOUNT_BASE is not configured');
  if (!userBase) throw new Error('DM_LDAP_BASE is not configured');

  const exists = async (dn: string): Promise<boolean> => {
    try {
      const found = (await ldap.search(
        { scope: 'base', paged: false },
        dn
      )) as SearchResult;
      return found.searchEntries.length > 0;
    } catch (err) {
      if (extractLdapCode(err) === 32) return false;
      throw err;
    }
  };

  if (!(await exists(applicativeBase)))
    throw new Error(
      `Applicative base ${applicativeBase} does not exist. Create it first (e.g. an organizationalUnit entry) before running this sync.`
    );

  info('Starting applicative accounts synchronization...');
  info(`User base: ${userBase}`);
  info(`Applicative base: ${applicativeBase}`);
  if (dryRun) info('DRY RUN MODE: No changes will be made');

  const result: AppAccountsSyncResult = {
    principalsCreated: 0,
    appAccountsDeleted: 0,
    principalsDeleted: 0,
    kept: 0,
    errors: 0,
  };

  info('Step 1: Checking users and creating missing principal accounts...');
  const copied = ['cn', 'sn', 'givenName', mailAttr, 'displayName'];
  const found = (await ldap.search(
    { paged: false, filter: `(${mailAttr}=*)`, attributes: copied },
    userBase
  )) as SearchResult;
  // The applicative branch usually lies below the base of the users, and its
  // entries hold their mails: counted as users, they would own themselves
  const users = found.searchEntries.filter(
    ({ dn }) => !isDnInBranch(dn, applicativeBase)
  );
  info(`Found ${users.length} users with mail attribute`);

  const userMails = new Set<string>();
  for (const user of users) {
    const mails = valuesOf(user, mailAttr);
    for (const value of mails) userMails.add(value.toLowerCase());
    // The API keys the principal account on the first one
    const mail = mails[0];
    if (!mail) continue;
    const principalDn = `uid=${escapeDnValue(mail)},${applicativeBase}`;
    try {
      if (await exists(principalDn)) continue;
      report(`Missing principal account for ${mail}`);
      if (dryRun) {
        report(`  Would create: ${principalDn}`);
      } else {
        const attrs: AttributesList = {
          objectClass: ['inetOrgPerson'],
          uid: mail,
        };
        for (const attr of copied) {
          const values = valuesOf(user, attr);
          if (values.length > 0) attrs[attr] = values;
        }
        await ldap.add(principalDn, attrs);
        report(`  Created: ${principalDn}`);
      }
      result.principalsCreated++;
    } catch (err) {
      if (extractLdapCode(err) === 68) {
        report(`  Already created: ${principalDn}`);
        continue;
      }
      logger.error(`Error processing user ${mail}: ${messageOf(err)}`);
      result.errors++;
    }
  }

  info('\nStep 2: Checking applicative accounts for orphans...');
  const accounts = (
    (await ldap.search(
      { paged: false, filter: '(uid=*)', attributes: ['uid', mailAttr] },
      applicativeBase
    )) as SearchResult
  ).searchEntries;
  info(`Found ${accounts.length} entries in applicative base`);
  if (accounts.length === 0) return result;

  if (userMails.size === 0)
    throw new Error(
      `No user with a mail found under ${userBase}: no applicative account is deleted. Check the base and what the bind DN can read.`
    );
  if (found.searchReferences.length > 0)
    throw new Error(
      `The directory refers to other servers for a part of ${userBase}, whose users are not seen: no applicative account is deleted.`
    );

  // The uids left in the branch, among which the principal accounts
  const left = new Set(
    accounts.flatMap(entry =>
      valuesOf(entry, 'uid').map(uid => uid.toLowerCase())
    )
  );
  const principals: SearchEntry[] = [];
  const appAccounts: SearchEntry[] = [];
  const keep = (dn: string, reason: string): void => {
    report(`Kept: ${dn}: ${reason}`);
    result.kept++;
  };

  for (const entry of accounts) {
    const uids = valuesOf(entry, 'uid').map(uid => uid.toLowerCase());
    const mails = valuesOf(entry, mailAttr).map(mail => mail.toLowerCase());
    const isAppAccount = uids.some(uid => APP_ACCOUNT_UID.test(uid));
    if (uids.some(uid => userMails.has(uid))) continue;
    if (mails.some(mail => userMails.has(mail))) {
      if (!isAppAccount)
        keep(
          entry.dn,
          `a user holds one of its mails, but none holds ${uids[0]}`
        );
      continue;
    }
    if (mails.length === 0) keep(entry.dn, 'no mail tells whose it is');
    else if (uids.some(uid => mails.includes(uid))) principals.push(entry);
    else if (isAppAccount) appAccounts.push(entry);
    else
      keep(
        entry.dn,
        `no user holds ${mails.join(', ')}, but it is neither a principal account nor an app account`
      );
  }

  /** @returns whether the entry is gone, or would be */
  const deleteOrphan = async (
    entry: SearchEntry,
    kind: 'principal' | 'applicative'
  ): Promise<boolean> => {
    const { dn } = entry;
    const mails = valuesOf(entry, mailAttr);
    try {
      // By the directory's own matching, and for a user created since
      for (const mail of mails)
        if (await heldByUser(server, mail, mailAttr, applicativeBase))
          return false;
      const principal = mails.find(mail => left.has(mail.toLowerCase()));
      if (kind === 'applicative' && principal !== undefined) {
        keep(
          dn,
          `the principal account ${principal} stays and may hold its password, ` +
            (userAttr === mailAttr
              ? `revoke it with the API, with ${mails[0]} as the user`
              : 'remove that password, then this entry, by hand')
        );
        return false;
      }
      report(
        `Orphaned ${kind} account: ${valuesOf(entry, 'uid')[0]} (no user with mail ${mails.join(', ')})`
      );
      if (dryRun) {
        report(`  Would delete: ${dn}`);
      } else {
        try {
          await ldap.delete(dn);
        } catch (err) {
          if (extractLdapCode(err) !== 32 || (await exists(dn))) throw err;
          report(`  Already deleted: ${dn}`);
          return true;
        }
        report(`  Deleted: ${dn}`);
      }
      if (kind === 'principal') result.principalsDeleted++;
      else result.appAccountsDeleted++;
      return true;
    } catch (err) {
      logger.error(`Error processing account ${dn}: ${messageOf(err)}`);
      result.errors++;
      return false;
    }
  };

  // The principal accounts first: one holds the passwords of its app
  // accounts, and only they tell which password is whose
  for (const entry of principals)
    if (await deleteOrphan(entry, 'principal'))
      for (const uid of valuesOf(entry, 'uid')) left.delete(uid.toLowerCase());
  for (const entry of appAccounts) await deleteOrphan(entry, 'applicative');

  return result;
}
