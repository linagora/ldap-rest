#!/usr/bin/env node
/**
 * Sync utility to verify and fix consistency between users and applicative accounts
 * Ensures principal accounts exist for all users with mail
 * Removes orphaned applicative accounts
 */

import { DM } from '../dist/bin/index.js';
import { syncAppAccounts } from '../dist/lib/appAccountsSync.js';

// Parse command line arguments
const args = process.argv.slice(2);
const quiet = args.includes('--quiet') || args.includes('-q');
const dryRun = args.includes('--dry-run') || args.includes('-n');

if (args.includes('--help') || args.includes('-h')) {
  console.log(`
Usage: sync-app-accounts [options]

Synchronizes applicative accounts with LDAP users.
Ensures consistency between the users and the applicative branch.

Operations performed:
  1. Create missing principal accounts (uid=mail) for users with mail
  2. Delete orphaned principal accounts (uid=mail that no user has)
  3. Delete orphaned applicative accounts (*_cXXXXXXXX whose mail no user has)

An entry is kept, and reported, when it cannot be told whose it is. Nothing is
deleted when no user is found. Always run it with --dry-run first.

Options:
  --quiet, -q      Only show summary and errors
  --dry-run, -n    Show what would be changed without making changes
  --help, -h       Show this help message

Environment variables:
  DM_LDAP_BASE                    LDAP search base (required)
  DM_APPLICATIVE_ACCOUNT_BASE     Applicative accounts base (required)
  DM_MAIL_ATTRIBUTE               Mail attribute name (default: mail)
  DM_TRASH_BASE                   Trash branch, as given to the server: its
                                  entries are no users
`);
  process.exit(0);
}

async function main() {
  const dm = new DM();
  await dm.ready;

  let result;
  try {
    result = await syncAppAccounts(dm, { dryRun, quiet });
  } catch (err) {
    dm.logger.error(`Error during synchronization: ${err.message}`);
    return 1;
  }

  dm.logger.info('\n' + '='.repeat(60));
  dm.logger.info('Synchronization summary:');
  dm.logger.info(
    `  Principal accounts ${dryRun ? 'to create' : 'created'}: ${result.principalsCreated}`
  );
  dm.logger.info(
    `  Applicative accounts ${dryRun ? 'to delete' : 'deleted'}: ${result.appAccountsDeleted}`
  );
  dm.logger.info(
    `  Principal accounts ${dryRun ? 'to delete' : 'deleted'}: ${result.principalsDeleted}`
  );
  if (result.kept > 0) {
    dm.logger.info(`  Entries kept, to check: ${result.kept}`);
  }
  dm.logger.info(`  Errors: ${result.errors}`);
  dm.logger.info('='.repeat(60));
  return result.errors > 0 ? 1 : 0;
}

// Pooled LDAP connections keep the event loop alive: exit explicitly
main()
  .then(code => process.exit(code))
  .catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
