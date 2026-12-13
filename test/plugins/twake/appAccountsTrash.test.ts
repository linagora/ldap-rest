/**
 * The trash moves an account instead of deleting it, which changes no mail:
 * `appAccountsConsistency` must take the move in for the account's delete and
 * the move out for its creation (#949). Otherwise the applicative passwords
 * of a trashed account still open its mailbox, and their copy of its mail
 * refuses its restore as a duplicate.
 *
 * The trash watches every branch here, as it does by default: the applicative
 * branch included, which it must leave alone.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { expect } from 'chai';
import supertest from 'supertest';

import { DM } from '../../../src/bin';
import type {
  AttributesList,
  SearchResult,
} from '../../../src/lib/ldapActions';
import AppAccountsConsistency from '../../../src/plugins/twake/appAccountsConsistency';
import LdapEnterpriseRules from '../../../src/plugins/ldap/enterpriseRules';
import LdapFlatGeneric from '../../../src/plugins/ldap/flatGeneric';
import OnChange from '../../../src/plugins/ldap/onChange';
import Storage from '../../../src/plugins/storage';
import TrashPlugin from '../../../src/plugins/ldap/trash';
import TrashApi from '../../../src/plugins/ldap/trashApi';
import { parseTrashMetadata } from '../../../src/lib/trashSnapshot';
import { trashDnFor, trashSlotId } from '../../../src/lib/trashSlot';
import { skipIfMissingEnvVars } from '../../helpers/env';
import { waitForEntry, waitForNoEntry } from '../../helpers/waitFor';

describe('Applicative accounts of a trashed account', function () {
  let server: DM;
  let storage: Storage;
  let request: ReturnType<typeof supertest>;
  let dir: string;
  let userBranch: string;
  let appBranch: string;
  let trashBase: string;

  const tag = `apptrash${Date.now()}`;
  let n = 0;

  const saved: Record<string, string | undefined> = {};
  const set = (key: string, value: string): void => {
    saved[key] = process.env[key];
    process.env[key] = value;
  };

  const created: string[] = [];
  const mailOf = (uid: string): string => `${uid}@example.com`;
  const dnOf = (uid: string): string => `uid=${uid},${userBranch}`;
  const principalOf = (uid: string): string =>
    `uid=${mailOf(uid)},${appBranch}`;
  const deviceOf = (uid: string): string => `uid=${uid}_c12345678,${appBranch}`;
  const idOf = (uid: string): string =>
    trashSlotId(trashDnFor(dnOf(uid), trashBase), trashBase)!;

  const exists = async (dn: string): Promise<boolean> => {
    try {
      const res = (await server.ldap.search(
        { paged: false, scope: 'base', attributes: ['1.1'] },
        dn
      )) as SearchResult;
      return res.searchEntries.length > 0;
    } catch {
      return false;
    }
  };

  /** An account with its principal applicative account and one device's */
  const account = async (): Promise<string> => {
    const uid = `${tag}.${n++}`;
    created.push(uid);
    await server.ldap.add(dnOf(uid), {
      objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
      uid,
      cn: uid,
      sn: 'Trash',
      givenName: 'App',
      displayName: 'App Trash',
      description: 'Staff',
      mail: mailOf(uid),
    } as AttributesList);
    await waitForEntry(server, principalOf(uid));
    await server.ldap.add(deviceOf(uid), {
      objectClass: ['top', 'inetOrgPerson'],
      uid: `${uid}_c12345678`,
      cn: uid,
      sn: 'Trash',
      mail: mailOf(uid),
      userPassword: 'device-secret',
    });
    return uid;
  };

  before(function () {
    skipIfMissingEnvVars(this, ['DM_LDAP_DN', 'DM_LDAP_PWD', 'DM_LDAP_BASE']);
  });

  before(async function () {
    this.timeout(25000);
    const base = process.env.DM_LDAP_BASE as string;
    userBranch = `ou=users,${base}`;
    appBranch = `ou=${tag},${base}`;
    trashBase = `ou=trash,${base}`;

    dir = mkdtempSync(join(tmpdir(), 'apptrash-'));
    set('DM_LDAP_FLAT_SCHEMA', './static/schemas/twake/users.json');
    set('DM_STORAGE_BACKEND', 'file');
    set('DM_STORAGE_FILE_DIRECTORY', dir);
    set('DM_STORAGE_SWEEP_INTERVAL', '0');
    set('DM_TRASH_BASE', trashBase);
    // Every branch, as by default: the applicative one included
    set('DM_TRASH_WATCHED_BASES', '');
    set('DM_TRASH_PURGE_INTERVAL', '0');
    set('DM_APPLICATIVE_ACCOUNT_BASE', appBranch);

    server = new DM();
    await server.ready;
    server.config.mail_attribute = 'mail';
    await server.ldap.add(appBranch, {
      objectClass: ['top', 'organizationalUnit'],
      ou: tag,
    });

    await server.registerPlugin('onLdapChange', new OnChange(server));
    await server.registerPlugin('ldapFlatGeneric', new LdapFlatGeneric(server));
    await server.registerPlugin(
      'ldapEnterpriseRules',
      new LdapEnterpriseRules(server)
    );
    storage = new Storage(server);
    await server.registerPlugin('storage', storage);
    await server.registerPlugin('trash', new TrashPlugin(server));
    await server.registerPlugin('trashApi', new TrashApi(server));
    await server.registerPlugin(
      'appAccountsConsistency',
      new AppAccountsConsistency(server)
    );
    server.setupErrorMiddleware();
    request = supertest(server.app);
  });

  after(async function () {
    this.timeout(15000);
    for (const uid of created)
      for (const dn of [
        dnOf(uid),
        trashDnFor(dnOf(uid), trashBase),
        principalOf(uid),
        deviceOf(uid),
        trashDnFor(principalOf(uid), trashBase),
        trashDnFor(deviceOf(uid), trashBase),
      ])
        await server?.ldap.delete(dn).catch(() => undefined);
    await server?.ldap.delete(appBranch).catch(() => undefined);
    await storage?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  it('deletes them for good when the account goes to the trash', async () => {
    const uid = await account();
    await server.ldap.delete(dnOf(uid));
    expect(await exists(trashDnFor(dnOf(uid), trashBase))).to.equal(true);

    await waitForNoEntry(server, principalOf(uid));
    await waitForNoEntry(server, deviceOf(uid));
    // Not moved to the trash themselves: they would still hold the mail
    expect(await exists(trashDnFor(principalOf(uid), trashBase))).to.equal(
      false
    );
    expect(await exists(trashDnFor(deviceOf(uid), trashBase))).to.equal(false);
  });

  it('creates the principal account again on restore, without the trash line', async () => {
    const uid = await account();
    await server.ldap.delete(dnOf(uid));
    await waitForNoEntry(server, principalOf(uid));

    const res = await request
      .post(`/api/v1/trash/${encodeURIComponent(idOf(uid))}/restore`)
      .set('Accept', 'application/json');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);

    await waitForEntry(server, principalOf(uid));
    const principal = (
      (await server.ldap.search(
        { paged: false, scope: 'base' },
        principalOf(uid)
      )) as SearchResult
    ).searchEntries[0];
    const descriptions = [principal.description].flat().map(String);
    expect(descriptions).to.include('Staff');
    expect(descriptions.filter(d => parseTrashMetadata(d))).to.deep.equal([]);
    // The device passwords stay revoked
    expect(await exists(deviceOf(uid))).to.equal(false);
  });

  it('restores an account whose copy an earlier release left behind', async () => {
    const uid = await account();
    await server.ldap.delete(dnOf(uid));
    await waitForNoEntry(server, principalOf(uid));
    // As 2.13.0 and before left it: the copy still holding the mail
    await server.ldap.add(principalOf(uid), {
      objectClass: ['top', 'inetOrgPerson'],
      uid: mailOf(uid),
      cn: uid,
      sn: 'Trash',
      mail: mailOf(uid),
    });

    const res = await request
      .post(`/api/v1/trash/${encodeURIComponent(idOf(uid))}/restore`)
      .set('Accept', 'application/json');
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(await exists(dnOf(uid))).to.equal(true);
  });

  it('deletes a leftover copy when the account is purged', async () => {
    const uid = await account();
    await server.ldap.delete(dnOf(uid));
    await waitForNoEntry(server, principalOf(uid));
    await server.ldap.add(principalOf(uid), {
      objectClass: ['top', 'inetOrgPerson'],
      uid: mailOf(uid),
      cn: uid,
      sn: 'Trash',
      mail: mailOf(uid),
    });

    const res = await request
      .delete(`/api/v1/trash/${encodeURIComponent(idOf(uid))}`)
      .set('Accept', 'application/json');
    expect(res.status, JSON.stringify(res.body)).to.be.oneOf([200, 204]);
    await waitForNoEntry(server, principalOf(uid));
  });

  it('still refuses a new account the mail a leftover copy holds', async () => {
    // Taking it would hand the new account the old one's device passwords
    const uid = `${tag}.${n++}`;
    created.push(uid);
    await server.ldap.add(principalOf(uid), {
      objectClass: ['top', 'inetOrgPerson'],
      uid: mailOf(uid),
      cn: uid,
      sn: 'Trash',
      mail: mailOf(uid),
    });
    let refused: unknown;
    await server.ldap
      .add(dnOf(uid), {
        objectClass: ['top', 'twakeAccount', 'twakeWhitePages'],
        uid,
        cn: uid,
        sn: 'Trash',
        givenName: 'App',
        displayName: 'App Trash',
        mail: mailOf(uid),
      } as AttributesList)
      .catch((e: unknown) => (refused = e));
    expect(String(refused)).to.match(/must be unique/);
  });
});
