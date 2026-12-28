/**
 * Revoking an app account on a directory that salts the passwords it is given
 * (`olcPPolicyHashCleartext`): the app account and the principal account then
 * hold different values for the same password.
 */
import { expect } from 'chai';
import { Client } from 'ldapts';
import request from 'supertest';

import { DM } from '../../../src/bin';
import {
  ssha,
  verifyLdapPassword,
} from '../../../src/plugins/auth/authzDynamicHash';
import AuthToken from '../../../src/plugins/auth/token';
import OnChange from '../../../src/plugins/ldap/onChange';
import AppAccountsApi from '../../../src/plugins/twake/appAccountsApi';
import AppAccountsConsistency from '../../../src/plugins/twake/appAccountsConsistency';
import { hasExternalLdap } from '../../helpers/env';
import { getGlobalTestLdapServer } from '../../helpers/ldapServer';
import { waitForEntry, waitForNoEntry } from '../../helpers/waitFor';

// After the image's memberof and refint
const PPOLICY = 'olcOverlay={2}ppolicy,olcDatabase={1}mdb,cn=config';
const TOKEN = 'revocation-token';
const FINGERPRINT = /^urn:ldap-rest:principal-password:sha256:[0-9a-f]{64}$/;

interface Created {
  uid: string;
  pwd: string;
}

describe('App accounts revocation on a salting directory', function () {
  this.timeout(30000);

  const user = `revoke-${Date.now()}`;
  const mail = `${user}@example.com`;
  let base: string;
  let userDn: string;
  let principalDn: string;
  let dm: DM;

  const api = (server = dm) => ({
    list: () =>
      request(server.app)
        .get(`/api/v1/users/${mail}/app-accounts`)
        .set('Authorization', `Bearer ${TOKEN}`),
    create: (name = 'device') =>
      request(server.app)
        .post(`/api/v1/users/${mail}/app-accounts`)
        .set('Authorization', `Bearer ${TOKEN}`)
        .send({ name }),
    remove: (uid: string, query = '') =>
      request(server.app)
        .delete(`/api/v1/users/${mail}/app-accounts/${uid}${query}`)
        .set('Authorization', `Bearer ${TOKEN}`),
  });

  const created = async (name?: string): Promise<Created> => {
    const res = await api().create(name);
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    return res.body as Created;
  };

  const dnOf = (uid: string): string => `uid=${uid},${base}`;

  /** What a service does with a device's password */
  const opens = async (dn: string, password: string): Promise<boolean> => {
    const client = new Client({ url: process.env.DM_LDAP_URL as string });
    try {
      await client.bind(dn, password);
      return true;
    } catch (err) {
      expect((err as { code?: number }).code, String(err)).to.equal(49);
      return false;
    } finally {
      await client.unbind();
    }
  };

  const read = async (dn: string, attribute: string): Promise<string[]> => {
    const result = (await dm.ldap.search(
      { scope: 'sub', paged: false, attributes: [attribute] },
      dn
    )) as { searchEntries: Record<string, string | string[]>[] };
    return [result.searchEntries[0][attribute] ?? []].flat().map(String);
  };

  const exists = async (dn: string): Promise<boolean> =>
    read(dn, 'uid').then(
      () => true,
      () => false
    );

  /** As an earlier release left it: nothing records which password is its own */
  const makeLegacy = async (uid: string): Promise<void> => {
    if ((await read(dnOf(uid), 'labeledURI')).length > 0)
      await dm.ldap.modify(dnOf(uid), { delete: ['labeledURI'] });
  };

  /** Change the directory behind the server's back, no hook running */
  const directly = async (
    work: (client: Client) => Promise<unknown>
  ): Promise<void> => {
    const client = new Client({ url: process.env.DM_LDAP_URL as string });
    await client.bind(
      process.env.DM_LDAP_DN as string,
      process.env.DM_LDAP_PWD
    );
    try {
      await work(client);
    } finally {
      await client.unbind();
    }
  };

  /** Create an account, something else happening once its password is added */
  const createWhile = async (
    work: (client: Client) => Promise<unknown>,
    after = (dn: string): boolean => dn === principalDn
  ): Promise<request.Response> => {
    let done = false;
    const res = await withStub(
      'modify',
      async (real, dn, ...rest) => {
        const result = await real(dn, ...rest);
        if (after(dn) && !done) {
          done = true;
          await directly(work);
        }
        return result;
      },
      () => api().create()
    );
    expect(done).to.be.true;
    return res;
  };

  /** The errors logged meanwhile */
  const errorsOf = async (run: () => Promise<unknown>): Promise<string[]> => {
    const logger = dm.logger as any;
    const { error } = logger;
    const errors: string[] = [];
    logger.error = (message: string) => errors.push(message);
    try {
      await run();
    } finally {
      logger.error = error;
    }
    return errors;
  };

  const appAccounts = async (): Promise<string[]> => {
    const found = (await dm.ldap.search(
      { scope: 'sub', filter: `(mail=${mail})`, paged: false },
      base
    )) as { searchEntries: { dn: string }[] };
    return found.searchEntries
      .map(({ dn }) => dn)
      .filter(dn => dn !== principalDn);
  };

  /** Run something with an operation of `dm.ldap` replaced */
  const withStub = async <T>(
    name: 'modify' | 'delete' | 'search',
    stub: (
      real: (...args: any[]) => Promise<any>,
      ...args: any[]
    ) => Promise<any>,
    run: () => Promise<T>
  ): Promise<T> => {
    const ldap = dm.ldap as any;
    const real = ldap[name].bind(ldap);
    ldap[name] = (...args: any[]) => stub(real, ...args);
    try {
      return await run();
    } finally {
      delete ldap[name];
    }
  };

  /** Revoke an account up to the deletion of its entry, which fails */
  const interruptRemoval = async (uid: string): Promise<void> => {
    const failed = await withStub(
      'delete',
      async () => {
        throw new Error('simulated: directory gone');
      },
      () => api().remove(uid)
    );
    expect(failed.status).to.equal(500);
  };

  /** Store a device's password again on the principal, under another salt */
  const saltAgain = async ({ pwd }: Created): Promise<void> => {
    const stored = (await read(principalDn, 'userPassword')).filter(value =>
      verifyLdapPassword(pwd, value)
    );
    await dm.ldap.modify(principalDn, { delete: { userPassword: stored } });
    await dm.ldap.modify(principalDn, { add: { userPassword: pwd } });
  };

  const serve = async (max = 5): Promise<DM> => {
    const server = new DM();
    server.config.auth_token = [TOKEN];
    server.config.applicative_account_base = base;
    server.config.mail_attribute = 'mail';
    server.config.max_app_accounts = max;
    await server.ready;
    await server.registerPlugin('authToken', new AuthToken(server));
    await server.registerPlugin('onLdapChange', new OnChange(server));
    await server.registerPlugin(
      'appAccountsConsistency',
      new AppAccountsConsistency(server)
    );
    await server.registerPlugin('appAccountsApi', new AppAccountsApi(server));
    return server;
  };

  const config = async (ldif: string[]): Promise<void> =>
    (await getGlobalTestLdapServer()).modifyConfig([...ldif, ''].join('\n'));

  before(async function () {
    // cn=config is reachable only in the embedded server's container
    if (hasExternalLdap()) this.skip();
    await config([
      `dn: ${PPOLICY}`,
      'changetype: modify',
      'replace: olcPPolicyHashCleartext',
      'olcPPolicyHashCleartext: TRUE',
    ]);
    base = `ou=applicative,${process.env.DM_LDAP_BASE}`;
    userDn = `uid=${user},ou=users,${process.env.DM_LDAP_BASE}`;
    principalDn = `uid=${mail},${base}`;
    dm = await serve();
    for (const ou of ['users', 'applicative'])
      await dm.ldap
        .add(`ou=${ou},${process.env.DM_LDAP_BASE}`, {
          objectClass: ['organizationalUnit', 'top'],
          ou,
        })
        .catch(() => undefined);
  });

  after(async () => {
    if (hasExternalLdap()) return;
    await config([
      `dn: ${PPOLICY}`,
      'changetype: modify',
      // Deleting the attribute would leave the running overlay hashing
      'replace: olcPPolicyHashCleartext',
      'olcPPolicyHashCleartext: FALSE',
    ]);
  });

  beforeEach(async () => {
    await dm.ldap.add(userDn, {
      objectClass: 'inetOrgPerson',
      uid: user,
      cn: 'Revoke Me',
      sn: 'Me',
      mail,
    });
    await waitForEntry(dm, principalDn);
  });

  afterEach(async () => {
    await dm.ldap.delete(userDn).catch(() => undefined);
    await waitForNoEntry(dm, principalDn);
    const left = (await dm.ldap.search(
      { scope: 'sub', filter: `(mail=${mail})`, paged: false },
      base
    )) as { searchEntries: { dn: string }[] };
    for (const { dn } of left.searchEntries)
      await dm.ldap.delete(dn).catch(() => undefined);
  });

  it('closes the principal account to the revoked device only', async () => {
    const phone = await created('phone');
    const laptop = await created('laptop');
    // The premise: the directory salted each copy
    const stored = await read(principalDn, 'userPassword');
    expect(stored).to.have.lengthOf(2);
    for (const value of stored) expect(value).to.match(/^\{SSHA\}/);
    expect(stored).to.not.include(
      (await read(dnOf(phone.uid), 'userPassword'))[0]
    );
    expect(await opens(principalDn, phone.pwd)).to.be.true;

    await api().remove(phone.uid).expect(200, { uid: phone.uid });

    expect(await opens(principalDn, phone.pwd), 'revoked').to.be.false;
    expect(await opens(principalDn, laptop.pwd), 'other device').to.be.true;
    expect(await exists(dnOf(phone.uid))).to.be.false;
  });

  it('answers 409 when the password was stored again under another salt', async () => {
    const phone = await created('phone');
    const laptop = await created('laptop');
    await saltAgain(phone);

    const refused = await api().remove(phone.uid);
    expect(refused.status, JSON.stringify(refused.body)).to.equal(409);
    expect(refused.body.error).to.match(/revokeUnidentified=true/);
    expect(await exists(dnOf(phone.uid))).to.be.true;
    expect(await opens(principalDn, phone.pwd)).to.be.true;

    await api().remove(phone.uid, '?revokeUnidentified=true').expect(200);
    expect(await opens(principalDn, phone.pwd)).to.be.false;
    expect(await opens(principalDn, laptop.pwd)).to.be.true;
  });

  it('still finishes a revocation beside a legacy account', async () => {
    const old = await created('old');
    const phone = await created('phone');
    await makeLegacy(old.uid);
    await interruptRemoval(phone.uid);
    await api().remove(phone.uid).expect(200);
    expect(await opens(principalDn, old.pwd)).to.be.true;
  });

  it('reads a recorded fingerprint in any case', async () => {
    const phone = await created('phone');
    const laptop = await created('laptop');
    const [recorded] = await read(dnOf(phone.uid), 'labeledURI');
    await dm.ldap.modify(dnOf(phone.uid), {
      replace: { labeledURI: recorded.toUpperCase() },
    });
    await api().remove(phone.uid).expect(200);
    expect(await opens(principalDn, phone.pwd)).to.be.false;
    expect(await opens(principalDn, laptop.pwd)).to.be.true;
  });

  it('has the removal judged on the values it removes', async () => {
    const phone = await created('phone');
    await created('laptop');
    const stored = (await read(principalDn, 'userPassword')).filter(value =>
      verifyLdapPassword(phone.pwd, value)
    );
    const ldap = dm.ldap as any;
    const real = ldap.authorize.bind(ldap);
    const judged: unknown[] = [];
    ldap.authorize = async (hook: string, args: any[]) => {
      if (hook === 'ldapmodifyrequest') judged.push(args[1]);
      return real(hook, args);
    };
    try {
      await interruptRemoval(phone.uid);
      await api().remove(phone.uid).expect(200);
    } finally {
      delete ldap.authorize;
    }
    expect(judged).to.have.lengthOf(2);
    expect(judged[0]).to.deep.equal({ delete: { userPassword: stored } });
    // Nothing left to remove, but never the whole attribute
    expect((judged[1] as any).delete.userPassword).to.have.lengthOf(1);
  });

  it('takes no password of an entry below the principal for its own', async () => {
    const { uid, pwd } = await created();
    const below = `cn=below,${principalDn}`;
    await dm.ldap.add(below, {
      objectClass: ['organizationalRole', 'simpleSecurityObject'],
      cn: 'below',
      userPassword: 'elsewhere',
    });
    try {
      await withStub(
        'search',
        async (real, ...args) => {
          const result = await real(...args);
          result.searchEntries?.reverse?.();
          return result;
        },
        () => api().remove(uid).expect(200)
      );
      expect(await opens(principalDn, pwd)).to.be.false;
      expect(await opens(below, 'elsewhere')).to.be.true;
    } finally {
      await dm.ldap.delete(below);
    }
  });

  it('records the fingerprint, and never answers it', async () => {
    const { uid } = await created();
    const recorded = await read(dnOf(uid), 'labeledURI');
    expect(recorded).to.have.lengthOf(1);
    expect(recorded[0]).to.match(FINGERPRINT);
    const list = await api().list().expect(200);
    expect(JSON.stringify(list.body)).to.not.match(/urn:|SSHA|labeledURI/i);
  });

  it('finishes a revocation interrupted before the app account went', async () => {
    const phone = await created('phone');
    const laptop = await created('laptop');
    await interruptRemoval(phone.uid);
    expect(await exists(dnOf(phone.uid)), 'kept for replay').to.be.true;

    await api().remove(phone.uid).expect(200);
    expect(await exists(dnOf(phone.uid))).to.be.false;
    expect(await opens(principalDn, laptop.pwd)).to.be.true;
  });

  it('keeps the account when the directory says 16 but still holds the value', async () => {
    const { uid, pwd } = await created();
    const res = await withStub(
      'modify',
      async () => {
        throw Object.assign(new Error('No such attribute'), { code: 16 });
      },
      () => api().remove(uid)
    );
    expect(res.status).to.equal(500);
    expect(await exists(dnOf(uid))).to.be.true;
    expect(await opens(principalDn, pwd)).to.be.true;
  });

  it('carries on when a concurrent revocation removed the value first', async () => {
    const { uid, pwd } = await created();
    const res = await withStub(
      'modify',
      async (real, ...args) => {
        await real(...args);
        return real(...args);
      },
      () => api().remove(uid)
    );
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    expect(await exists(dnOf(uid))).to.be.false;
    expect(await opens(principalDn, pwd)).to.be.false;
  });

  it('deletes an app account whose principal account went with its user', async () => {
    const { uid } = await created();
    await directly(async client => {
      await client.del(userDn);
      await client.del(principalDn);
    });
    await api().remove(uid).expect(200);
    expect(await exists(dnOf(uid))).to.be.false;
  });

  it('keeps an app account whose principal account is not found beside its user', async () => {
    const { uid } = await created();
    await dm.ldap.delete(principalDn);
    const res = await api().remove(uid);
    expect(res.status).to.equal(500);
    expect(res.body.error).to.match(/principal account is not found/);
    expect(await exists(dnOf(uid))).to.be.true;
  });

  it('refuses the principal account itself as an app account', async () => {
    const { pwd } = await created();
    await api().remove(mail).expect(403);
    expect(await opens(principalDn, pwd)).to.be.true;
  });

  it('drops a forged fingerprint copied from the user', async () => {
    const forged = `urn:ldap-rest:principal-password:sha256:${'0'.repeat(64)}`;
    await dm.ldap.modify(userDn, {
      add: { labeledURI: [forged, 'https://example.com/ me'] },
    });
    const server = await serve();
    const plugin = server.loadedPlugins.appAccountsApi as any;
    plugin.settings.applicative_account_attribute = [
      ...plugin.settings.applicative_account_attribute,
      'labeledURI',
    ];
    const res = await api(server).create().expect(200);
    const recorded = await read(dnOf(res.body.uid), 'labeledURI');
    expect(recorded).to.not.include(forged);
    expect(recorded).to.include('https://example.com/ me');
    expect(recorded.filter(v => FINGERPRINT.test(v))).to.have.lengthOf(1);
  });

  describe('accounts of earlier releases', () => {
    it('revokes the only one whose password is not identified', async () => {
      const old = await created('old');
      const recent = await created('recent');
      await makeLegacy(old.uid);

      await api().remove(old.uid).expect(200);
      expect(await opens(principalDn, old.pwd)).to.be.false;
      expect(await opens(principalDn, recent.pwd)).to.be.true;
    });

    it('answers 409 and changes nothing when several could be meant', async () => {
      const first = await created('first');
      const second = await created('second');
      const recent = await created('recent');
      await makeLegacy(first.uid);
      await makeLegacy(second.uid);

      const refused = await api().remove(first.uid);
      expect(refused.status).to.equal(409);
      expect(refused.body.error).to.match(/revokeUnidentified=true/);
      expect(await exists(dnOf(first.uid))).to.be.true;
      for (const { pwd } of [first, second, recent])
        expect(await opens(principalDn, pwd)).to.be.true;

      await api().remove(first.uid, '?revokeUnidentified=true').expect(200);
      expect(await exists(dnOf(first.uid))).to.be.false;
      expect(await exists(dnOf(second.uid)), 'other account kept').to.be.true;
      expect(await opens(principalDn, first.pwd)).to.be.false;
      expect(await opens(principalDn, second.pwd)).to.be.false;
      expect(await opens(principalDn, recent.pwd)).to.be.true;

      // Its password went with the first one's: nothing left to identify
      await api().remove(second.uid).expect(200);
      expect(await opens(principalDn, recent.pwd)).to.be.true;
    });

    it('answers 409 beside a password an earlier revocation left', async () => {
      const { uid, pwd } = await created();
      await makeLegacy(uid);
      await dm.ldap.modify(principalDn, {
        add: { userPassword: ssha('left-behind') },
      });
      await api().remove(uid).expect(409);
      await api().remove(uid, '?revokeUnidentified=true').expect(200);
      expect(await read(principalDn, 'userPassword')).to.have.lengthOf(0);
      expect(await opens(principalDn, pwd)).to.be.false;
    });

    it('answers 409 when a recorded password is not found either', async () => {
      const old = await created('old');
      const recent = await created('recent');
      await makeLegacy(old.uid);
      await dm.ldap.modify(dnOf(recent.uid), {
        replace: {
          labeledURI: `urn:ldap-rest:principal-password:sha256:${'0'.repeat(64)}`,
        },
      });
      // Only the old one's password is left
      const own = (await read(principalDn, 'userPassword')).filter(value =>
        verifyLdapPassword(recent.pwd, value)
      );
      await dm.ldap.modify(principalDn, { delete: { userPassword: own } });
      await api().remove(old.uid).expect(409);
      expect(await opens(principalDn, old.pwd)).to.be.true;
    });

    it('refuses a value of the parameter that is not a boolean', async () => {
      await api().remove('whatever', '?revokeUnidentified=maybe').expect(400);
    });
  });

  it('holds the maximum against creations sent at once', async () => {
    const server = await serve(2);
    const answers = await Promise.all(
      [1, 2, 3, 4, 5].map(n => api(server).create(`device ${n}`))
    );
    expect(answers.map(({ status }) => status).sort()).to.deep.equal([
      200, 200, 400, 400, 400,
    ]);
    expect(await read(principalDn, 'userPassword')).to.have.lengthOf(2);
  });

  it('keeps both halves right under creations and revocations sent at once', async () => {
    const olds = [await created(), await created()];
    const [news] = await Promise.all([
      Promise.all([created(), created()]),
      ...olds.map(({ uid }) => api().remove(uid).expect(200)),
    ]);
    for (const { pwd } of olds)
      expect(await opens(principalDn, pwd)).to.be.false;
    for (const { pwd } of news)
      expect(await opens(principalDn, pwd)).to.be.true;
  });

  it('answers 503 rather than wait without end, and keeps the order', async () => {
    const { uid, pwd } = await created();
    const plugin = dm.loadedPlugins.appAccountsApi as any;
    const wait = plugin.queueWait;
    let release!: () => void;
    const hung = new Promise<void>(resolve => (release = resolve));
    let reached!: () => void;
    const started = new Promise<void>(resolve => (reached = resolve));
    try {
      await withStub(
        'delete',
        async (real, ...args) => {
          reached();
          await hung;
          return real(...args);
        },
        async () => {
          const first = api()
            .remove(uid)
            .then(res => res);
          await started;
          plugin.queueWait = 100;
          const second = await api().create('late');
          expect(second.status, JSON.stringify(second.body)).to.equal(503);
          expect(second.body).to.not.have.property('pwd');
          // Queued behind the one that gave up, it still waits for the first
          plugin.queueWait = wait;
          let ended = false;
          const third = api()
            .create('next')
            .then(res => {
              ended = true;
              return res;
            });
          await new Promise(resolve => setTimeout(resolve, 200));
          expect(ended).to.be.false;
          release();
          expect((await first).status).to.equal(200);
          expect((await third).status).to.equal(200);
        }
      );
    } finally {
      release();
      plugin.queueWait = wait;
    }
    expect(await appAccounts()).to.have.lengthOf(1);
    expect(await opens(principalDn, pwd)).to.be.false;
    expect(plugin.queues.size).to.equal(0);
  });

  it('rolls back an account whose user goes away meanwhile', async () => {
    const res = await createWhile(client => client.del(userDn));
    expect(res.status, JSON.stringify(res.body)).to.equal(404);
    expect(res.body).to.not.have.property('pwd');
    expect(await read(principalDn, 'userPassword')).to.have.lengthOf(0);
    expect(await appAccounts()).to.deep.equal([]);
    await dm.ldap.delete(principalDn);
  });

  it('answers 404 when the principal account went with its user first', async () => {
    const res = await withStub(
      'modify',
      async (real, dn, ...rest) => {
        if (dn === principalDn)
          await directly(async client => {
            await client.del(userDn);
            await client.del(principalDn);
          });
        return real(dn, ...rest);
      },
      () => api().create()
    );
    expect(res.status, JSON.stringify(res.body)).to.equal(404);
    expect(await appAccounts()).to.deep.equal([]);
  });

  it('rolls back an account deleted while it is created', async () => {
    const other = await created('other');
    const res = await createWhile(async client => {
      for (const dn of await appAccounts())
        if (dn !== dnOf(other.uid)) await client.del(dn);
    });
    expect(res.status, JSON.stringify(res.body)).to.equal(500);
    expect(res.body).to.not.have.property('pwd');
    expect(await read(principalDn, 'userPassword')).to.have.lengthOf(1);
    expect(await opens(principalDn, other.pwd)).to.be.true;
  });

  it('says what to do when that password cannot be identified', async () => {
    const plugin = dm.loadedPlugins.appAccountsApi as any;
    plugin.storedPassword = async () => undefined;
    try {
      const errors = await errorsOf(async () => {
        const res = await createWhile(async client => {
          for (const dn of await appAccounts()) await client.del(dn);
        });
        expect(res.status, JSON.stringify(res.body)).to.equal(500);
        expect(res.body).to.not.have.property('pwd');
      });
      expect(errors.join()).to.match(/delete every userPassword/);
    } finally {
      delete plugin.storedPassword;
    }
  });

  // Before the stored password is read, and once it is known
  for (const [when, after] of [
    ['added', (dn: string) => dn === principalDn],
    ['recorded', (dn: string) => dn !== principalDn],
  ] as const)
    it(`reports no password left when the user is trashed once it is ${when}`, async () => {
      const trash = `ou=revocation-trash,${process.env.DM_LDAP_BASE}`;
      const before = dm.config.trash_base;
      await dm.ldap.add(trash, {
        objectClass: ['organizationalUnit', 'top'],
        ou: 'revocation-trash',
      });
      dm.config.trash_base = trash;
      try {
        const errors = await errorsOf(async () => {
          const res = await createWhile(async client => {
            await client.modifyDN(userDn, `uid=${user},${trash}`);
            for (const dn of [...(await appAccounts()), principalDn])
              await client.del(dn);
          }, after);
          expect(res.status, JSON.stringify(res.body)).to.equal(404);
        });
        expect(errors).to.deep.equal([]);
      } finally {
        dm.config.trash_base = before;
        await dm.ldap.delete(`uid=${user},${trash}`).catch(() => undefined);
        await dm.ldap.delete(trash);
      }
    });

  describe('with a bind DN the directory hides from', () => {
    const serviceDn = () => `cn=blind-service,${process.env.DM_LDAP_BASE}`;
    const hidden = {
      'the passwords of the principal account': {
        attrs: ' attrs=userPassword',
        error: /not readable/,
      },
      'the principal account': {
        attrs: '',
        error: /principal account is not found/,
      },
    };

    for (const [what, { attrs, error }] of Object.entries(hidden))
      describe(what, () => {
        let blind: DM;

        before(async () => {
          await dm.ldap.add(serviceDn(), {
            objectClass: ['organizationalRole', 'simpleSecurityObject'],
            cn: 'blind-service',
            userPassword: 'blind',
          });
          await config([
            'dn: olcDatabase={1}mdb,cn=config',
            'changetype: modify',
            'add: olcAccess',
            `olcAccess: {0}to dn.exact="${principalDn}"${attrs} by dn.exact="${serviceDn()}" none by * break`,
            `olcAccess: {1}to * by dn.exact="${serviceDn()}" write by * break`,
          ]);
          const env = {
            dn: process.env.DM_LDAP_DN,
            pwd: process.env.DM_LDAP_PWD,
          };
          process.env.DM_LDAP_DN = serviceDn();
          process.env.DM_LDAP_PWD = 'blind';
          try {
            blind = await serve();
          } finally {
            process.env.DM_LDAP_DN = env.dn;
            process.env.DM_LDAP_PWD = env.pwd;
          }
        });

        after(async () => {
          await config([
            'dn: olcDatabase={1}mdb,cn=config',
            'changetype: modify',
            'delete: olcAccess',
            'olcAccess: {0}',
            'olcAccess: {1}',
          ]);
          await dm.ldap.delete(serviceDn()).catch(() => undefined);
        });

        it('does not take it for a revoked password', async () => {
          const { uid, pwd } = await created();
          const res = await api(blind).remove(uid);
          expect(res.status, JSON.stringify(res.body)).to.equal(500);
          expect(res.body.error).to.match(error);
          expect(await exists(dnOf(uid))).to.be.true;
          expect(await opens(principalDn, pwd)).to.be.true;
        });
      });
  });
});
