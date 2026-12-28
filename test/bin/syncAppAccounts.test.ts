/**
 * The `sync-app-accounts` command itself, as built: what it prints at the
 * default log level, and its options, which are not the server's. The work it
 * does is tested in test/lib/appAccountsSync.test.ts.
 */
import { spawnSync } from 'child_process';
import { join } from 'path';

import { expect } from 'chai';

import { DM } from '../../src/bin';
import { skipIfMissingEnvVars } from '../helpers/env';

describe('sync-app-accounts command', function () {
  this.timeout(30000);
  let server: DM;
  let root: string;
  let apps: string;

  const run = (
    ...args: string[]
  ): { status: number | null; stdout: string; stderr: string } => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DM_LDAP_BASE: root,
      DM_APPLICATIVE_ACCOUNT_BASE: apps,
    };
    delete env.DM_LOG_LEVEL;
    return spawnSync(
      process.execPath,
      [join(__dirname, '../../bin/sync-app-accounts.mjs'), ...args],
      { env, encoding: 'utf8' }
    );
  };

  before(function () {
    skipIfMissingEnvVars(this, ['DM_LDAP_DN', 'DM_LDAP_PWD', 'DM_LDAP_BASE']);
  });

  before(async () => {
    const ou = `appsynccmd${Date.now()}`;
    root = `ou=${ou},${process.env.DM_LDAP_BASE as string}`;
    apps = `ou=applicative,${root}`;
    server = new DM();
    await server.ready;
    await server.ldap.add(root, { objectClass: ['organizationalUnit'], ou });
    await server.ldap.add(apps, {
      objectClass: ['organizationalUnit'],
      ou: 'applicative',
    });
    for (const [branch, uid, mail] of [
      [root, 'jdoe', 'jdoe@example.com'],
      [apps, 'gone@example.com', 'gone@example.com'],
    ])
      await server.ldap.add(`uid=${uid},${branch}`, {
        objectClass: ['inetOrgPerson'],
        uid,
        cn: uid,
        sn: 'Sync',
        mail,
      });
  });

  after(async () => {
    if (!apps) return;
    for (const dn of [
      `uid=jdoe@example.com,${apps}`,
      `uid=gone@example.com,${apps}`,
      `uid=jdoe,${root}`,
      apps,
      root,
    ])
      await server.ldap.delete(dn).catch(() => undefined);
  });

  it('prints what it would do, and starts with --strict-options', () => {
    for (const flag of ['--dry-run', '-n']) {
      const { status, stdout, stderr } = run(flag, '--strict-options');

      expect(status, stderr).to.equal(0);
      expect(stdout).to.contain(`Would create: uid=jdoe@example.com,${apps}`);
      expect(stdout).to.contain(`Would delete: uid=gone@example.com,${apps}`);
      expect(stdout).to.contain('Principal accounts to delete: 1');
      expect(stderr).not.to.contain('Unknown configuration');
    }
  });

  it('prints the summary only with --quiet', () => {
    const { status, stdout, stderr } = run('--quiet', '--strict-options');

    expect(status, stderr).to.equal(0);
    expect(stdout).to.contain('Principal accounts created: 1');
    expect(stdout).to.contain('Principal accounts deleted: 1');
    expect(stdout + stderr).not.to.contain('uid=');
  });
});
