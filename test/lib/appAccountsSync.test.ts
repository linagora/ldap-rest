/**
 * `sync-app-accounts` deletes entries: it may only delete those whose address
 * no user holds. Run against a branch of its own, holding users, applicative
 * accounts and the trash side by side, as below a real `--ldap-base`.
 */
import { expect } from 'chai';

import { DM } from '../../src/bin';
import { syncAppAccounts } from '../../src/lib/appAccountsSync';
import type { AppAccountsSyncResult } from '../../src/lib/appAccountsSync';
import type { AttributesList, SearchResult } from '../../src/lib/ldapActions';
import { escapeDnValue } from '../../src/lib/utils';
import AppAccountsApi from '../../src/plugins/twake/appAccountsApi';
import { skipIfMissingEnvVars } from '../helpers/env';

describe('sync-app-accounts', function () {
  let server: DM;
  let root: string;
  let users: string;
  let apps: string;
  let trash: string;

  let printed: string[] = [];
  const saved: Record<string, string | undefined> = {};
  const set = (key: string, value: string): void => {
    saved[key] = process.env[key];
    process.env[key] = value;
  };

  const sync = (dryRun = false): Promise<AppAccountsSyncResult> =>
    syncAppAccounts(server, {
      dryRun,
      print: line => {
        printed.push(line);
      },
    });

  /** The DNs below a branch, itself left out, deepest first */
  const below = async (base: string): Promise<string[]> =>
    (
      (await server.ldap.search(
        { paged: false, attributes: ['1.1'], includeTrash: true },
        base
      )) as SearchResult
    ).searchEntries
      .map(({ dn }) => dn)
      .filter(dn => dn !== base)
      .sort((a, b) => b.split(',').length - a.split(',').length);

  /** The uids of the applicative branch */
  const appUids = async (): Promise<string[]> =>
    (
      (await server.ldap.search(
        { paged: false, filter: '(uid=*)', attributes: ['uid'] },
        apps
      )) as SearchResult
    ).searchEntries
      .map(({ uid }) => String([uid].flat()[0]))
      .sort();

  const person = async (
    branch: string,
    uid: string,
    mail: string | string[] | undefined,
    more: AttributesList = {}
  ): Promise<void> => {
    await server.ldap.add(`uid=${escapeDnValue(uid)},${branch}`, {
      objectClass: ['inetOrgPerson'],
      uid,
      cn: uid,
      sn: 'Sync',
      ...(mail === undefined ? {} : { mail }),
      ...more,
    });
  };

  /** A user nothing is wrong with, so that the branch is never empty */
  const bystander = async (): Promise<void> => {
    await person(users, 'bystander', 'bystander@example.com');
    await person(apps, 'bystander@example.com', 'bystander@example.com');
  };

  before(function () {
    skipIfMissingEnvVars(this, ['DM_LDAP_DN', 'DM_LDAP_PWD', 'DM_LDAP_BASE']);
  });

  before(async function () {
    this.timeout(25000);
    const ou = `appsync${Date.now()}`;
    root = `ou=${ou},${process.env.DM_LDAP_BASE as string}`;
    users = `ou=users,${root}`;
    apps = `ou=applicative,${root}`;
    trash = `ou=trash,${root}`;
    set('DM_LDAP_BASE', root);
    set('DM_APPLICATIVE_ACCOUNT_BASE', apps);
    set('DM_TRASH_BASE', trash);

    server = new DM();
    await server.ready;
    const branch = (name: string): AttributesList => ({
      objectClass: ['organizationalUnit'],
      ou: name,
    });
    await server.ldap.add(root, branch(ou));
    await server.ldap.add(users, branch('users'));
    await server.ldap.add(apps, branch('applicative'));
    await server.ldap.add(trash, branch('trash'));
  });

  beforeEach(() => {
    printed = [];
  });

  afterEach(async () => {
    for (const branch of [users, apps, trash])
      for (const dn of await below(branch)) await server.ldap.delete(dn);
  });

  after(async () => {
    if (root) {
      for (const dn of await below(root)) await server.ldap.delete(dn);
      await server.ldap.delete(root);
    }
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  it('keeps the app accounts of a user with a dotted mail', async () => {
    await person(users, 'jdoe', 'john.doe@example.com');
    await person(apps, 'john.doe@example.com', 'john.doe@example.com');
    await person(
      apps,
      'john_doe_example_com_c12345678',
      'john.doe@example.com'
    );
    // --app-accounts-user-attribute uid
    await person(apps, 'jdoe_c12345678', 'john.doe@example.com');

    const result = await sync();

    expect(await appUids()).to.deep.equal([
      'jdoe_c12345678',
      'john.doe@example.com',
      'john_doe_example_com_c12345678',
    ]);
    expect(result).to.deep.equal({
      principalsCreated: 0,
      appAccountsDeleted: 0,
      principalsDeleted: 0,
      kept: 0,
      errors: 0,
    });
  });

  it('keeps the principal account of a mail containing _c', async () => {
    await person(users, 'acarter', 'ann_carter@example.com');
    await person(apps, 'ann_carter@example.com', 'ann_carter@example.com');

    await sync();

    expect(await appUids()).to.deep.equal(['ann_carter@example.com']);
  });

  it('compares mails without their case', async () => {
    await person(users, 'jdoe', 'John.Doe@Example.com');
    await person(apps, 'john.doe@example.com', 'john.doe@example.com');
    await person(apps, 'john_doe_c12345678', 'JOHN.DOE@example.com');

    const result = await sync();

    expect(await appUids()).to.have.length(2);
    expect(result.principalsCreated).to.equal(0);
  });

  it('takes a user for the owner by any of its mails', async () => {
    await person(users, 'jdoe', ['jdoe@example.com', 'john@example.com']);
    await person(apps, 'jdoe@example.com', 'jdoe@example.com');
    await person(apps, 'john@example.com', 'john@example.com');
    await person(apps, 'john_example_com_c12345678', 'john@example.com');

    await sync();

    expect(await appUids()).to.have.length(3);
  });

  it('deletes true orphans only', async () => {
    await bystander();
    await person(apps, 'gone@example.com', 'gone@example.com');
    await person(apps, 'gone_example_com_c12345678', 'gone@example.com');
    await person(apps, 'gone_c87654321', 'gone@example.com');

    const result = await sync();

    expect(await appUids()).to.deep.equal(['bystander@example.com']);
    expect(result).to.include({
      principalsDeleted: 1,
      appAccountsDeleted: 2,
      principalsCreated: 0,
      errors: 0,
    });
  });

  it('changes nothing with --dry-run', async () => {
    await bystander();
    await person(users, 'new', 'new@example.com');
    await person(apps, 'gone@example.com', 'gone@example.com');
    await person(apps, 'gone_example_com_c12345678', 'gone@example.com');
    const before = await appUids();

    const result = await sync(true);

    expect(await appUids()).to.deep.equal(before);
    expect(result).to.include({
      principalsCreated: 1,
      principalsDeleted: 1,
      appAccountsDeleted: 1,
    });
    expect(printed.filter(line => line.startsWith('  '))).to.deep.equal([
      `  Would create: uid=new@example.com,${apps}`,
      `  Would delete: uid=gone@example.com,${apps}`,
      `  Would delete: uid=gone_example_com_c12345678,${apps}`,
    ]);
  });

  it('prints nothing with quiet', async () => {
    await bystander();
    await person(users, 'new', 'new@example.com');
    await person(apps, 'nomail', undefined);

    const result = await syncAppAccounts(server, {
      quiet: true,
      print: line => {
        printed.push(line);
      },
    });

    expect(result).to.include({ principalsCreated: 1, kept: 1 });
    expect(printed).to.deep.equal([]);
  });

  it('takes a change another process made meanwhile for done', async () => {
    await person(users, 'new', 'new@example.com');
    await person(apps, 'gone@example.com', 'gone@example.com');
    await person(apps, 'gone_example_com_c12345678', 'gone@example.com');
    const { add, delete: del } = server.ldap;
    // Each write finds itself already made
    server.ldap.add = async (...args: Parameters<typeof add>) => {
      await add.apply(server.ldap, structuredClone(args));
      return add.apply(server.ldap, args);
    };
    server.ldap.delete = async (...args: Parameters<typeof del>) => {
      await del.apply(server.ldap, args);
      return del.apply(server.ldap, args);
    };
    let result: AppAccountsSyncResult;
    try {
      result = await sync();
    } finally {
      server.ldap.add = add;
      server.ldap.delete = del;
    }

    expect(await appUids()).to.deep.equal(['new@example.com']);
    expect(result).to.deep.equal({
      principalsCreated: 0,
      appAccountsDeleted: 0,
      principalsDeleted: 0,
      kept: 0,
      errors: 0,
    });
    expect(printed.join('\n')).to.match(/Already created/);
    expect(printed.join('\n')).to.match(/Already deleted/);
  });

  it('deletes nothing when no user is found', async () => {
    await person(users, 'nomail', undefined);
    await person(apps, 'jdoe@example.com', 'jdoe@example.com');
    await person(apps, 'jdoe_example_com_c12345678', 'jdoe@example.com');

    let error: unknown;
    await sync().catch((err: unknown) => {
      error = err;
    });

    expect(await appUids()).to.have.length(2);
    expect(String(error)).to.match(/no user/i);
  });

  it('deletes nothing when the user search fails or is partial', async () => {
    await bystander();
    await person(apps, 'gone@example.com', 'gone@example.com');
    const { search } = server.ldap;
    const answers: ((result: SearchResult) => SearchResult)[] = [
      () => {
        throw new Error('Size limit exceeded');
      },
      result => ({ ...result, searchReferences: ['ldap://other/dc=x'] }),
    ];
    for (const answer of answers) {
      server.ldap.search = (async (
        ...args: Parameters<typeof search>
      ): Promise<unknown> => {
        const result = (await search.apply(server.ldap, args)) as SearchResult;
        return args[1] === root ? answer(result) : result;
      }) as typeof search;
      let failed = false;
      try {
        await sync();
      } catch {
        failed = true;
      } finally {
        server.ldap.search = search;
      }
      expect(failed).to.equal(true);
      expect(await appUids()).to.have.length(2);
    }
  });

  it('asks the directory again before it deletes', async () => {
    await bystander();
    await person(users, 'late', 'late@example.com');
    await person(apps, 'late@example.com', 'late@example.com');
    await person(apps, 'late_example_com_c12345678', 'late@example.com');
    const { search } = server.ldap;
    let first = true;
    // The user appears after the users were listed
    server.ldap.search = (async (
      ...args: Parameters<typeof search>
    ): Promise<unknown> => {
      const result = (await search.apply(server.ldap, args)) as SearchResult;
      if (args[1] !== root || !first) return result;
      first = false;
      return {
        ...result,
        searchEntries: result.searchEntries.filter(
          ({ dn }) => !dn.startsWith('uid=late,')
        ),
      };
    }) as typeof search;
    let result: AppAccountsSyncResult;
    try {
      result = await sync();
    } finally {
      server.ldap.search = search;
    }

    expect(first).to.equal(false);
    expect(await appUids()).to.have.length(3);
    expect(result.kept).to.equal(0);
  });

  it('takes no applicative account for a user', async () => {
    await bystander();
    await person(apps, 'gone_example_com_c12345678', 'gone@example.com');

    const result = await sync();

    expect(result.principalsCreated).to.equal(0);
    expect(await appUids()).to.deep.equal(['bystander@example.com']);
  });

  it('takes no trashed user for a user', async () => {
    await bystander();
    await person(trash, 'gone', 'gone@example.com');
    await person(apps, 'gone@example.com', 'gone@example.com');
    await person(apps, 'gone_example_com_c12345678', 'gone@example.com');

    await sync();

    expect(await appUids()).to.deep.equal(['bystander@example.com']);
  });

  it('keeps what it cannot attribute, and counts it', async () => {
    await bystander();
    // No mail; neither a principal account nor an app account
    await person(apps, 'gone_c12345678', undefined);
    await person(apps, 'backup-service', 'backup@example.com');

    const result = await sync();

    expect(await appUids()).to.deep.equal([
      'backup-service',
      'bystander@example.com',
      'gone_c12345678',
    ]);
    expect(result).to.include({ kept: 2, errors: 0 });
  });

  it('keeps an app account whose principal account stays', async () => {
    await person(users, 'jdoe', 'new@example.com');
    // Holds the password of the app account, and still has an owner
    await person(apps, 'old@example.com', [
      'old@example.com',
      'new@example.com',
    ]);
    await person(apps, 'old_example_com_c12345678', 'old@example.com');

    const result = await sync();

    expect(await appUids()).to.deep.equal([
      'new@example.com',
      'old@example.com',
      'old_example_com_c12345678',
    ]);
    expect(result).to.include({ kept: 2, principalsCreated: 1 });
    const kept = printed.filter(line => line.startsWith('Kept: '));
    expect(kept).to.have.length(2);
    expect(kept[0]).to.match(/uid=old@example\.com,.*none holds old@/);
    expect(kept[1]).to.contain('with old@example.com as the user');
  });

  it('keeps an app account when its principal cannot be deleted', async () => {
    await bystander();
    await person(apps, 'gone@example.com', 'gone@example.com');
    await person(apps, 'gone_example_com_c12345678', 'gone@example.com');
    // An entry with children cannot be deleted
    await person(`uid=gone@example.com,${apps}`, 'child', undefined);

    const result = await sync();

    expect(await appUids()).to.include('gone_example_com_c12345678');
    expect(result.errors).to.equal(1);
  });

  it('creates the principal account of a mail to escape in a DN', async () => {
    await person(users, 'jdoe', 'john+doe@example.com');

    const result = await sync();

    expect(await appUids()).to.deep.equal(['john+doe@example.com']);
    expect(result).to.include({ principalsCreated: 1, errors: 0 });
    expect((await sync()).principalsCreated).to.equal(0);
  });

  /** Call a handler of the API, and what it answers */
  const call = async (
    handler: 'createAccount' | 'deleteAccount',
    params: Record<string, string>
  ): Promise<{ status: number; body: { uid?: string } }> => {
    const api = new AppAccountsApi(server) as unknown as Record<
      typeof handler,
      (req: unknown, res: unknown, revoke: boolean) => Promise<void>
    >;
    const answer = { status: 200, body: {} };
    const res = {
      status: (status: number) => Object.assign(answer, { status }) && res,
      json: (body: object) => Object.assign(answer, { body }),
    };
    await api[handler]({ params, body: {} }, res, false);
    return answer;
  };

  it('keeps the accounts the API creates', async () => {
    await person(users, 'jdoe', 'john.doe@example.com');
    await sync();
    const { uid } = (
      await call('createAccount', { user: 'john.doe@example.com' })
    ).body;
    expect(uid).to.match(/^john_doe_example_com_c\d{8}$/);

    const result = await sync();

    expect(await appUids()).to.include(uid);
    expect(result).to.include({ appAccountsDeleted: 0, kept: 0 });
  });

  it('says how to revoke an app account it keeps', async () => {
    await person(users, 'jdoe', 'old@example.com');
    await sync();
    const uid = (await call('createAccount', { user: 'old@example.com' })).body
      .uid as string;
    await server.ldap.modify(`uid=jdoe,${users}`, {
      replace: { mail: 'new@example.com' },
    });
    await server.ldap.modify(`uid=old@example.com,${apps}`, {
      add: { mail: 'new@example.com' },
    });

    expect((await sync()).kept).to.equal(2);
    expect(printed.join('\n')).to.contain('with old@example.com as the user');
    server.config.app_accounts_user_attribute = 'uid';
    try {
      await sync(true);
      expect(printed.pop()).to.match(/then this entry, by hand$/);
      expect(
        (await call('deleteAccount', { user: 'jdoe', uid })).status
      ).to.equal(403);
    } finally {
      delete server.config.app_accounts_user_attribute;
    }
    expect(
      (await call('deleteAccount', { user: 'old@example.com', uid })).status
    ).to.equal(200);
    expect(await appUids()).not.to.include(uid);
    const [principal] = (
      (await server.ldap.search(
        { paged: false, scope: 'base', attributes: ['userPassword'] },
        `uid=old@example.com,${apps}`
      )) as SearchResult
    ).searchEntries;
    expect([principal.userPassword ?? []].flat()).to.have.length(0);
  });
});
