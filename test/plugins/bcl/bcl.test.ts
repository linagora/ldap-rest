/**
 * Back-Channel Logout over the shared store.
 *
 * The policy is what lives here now: which keys a token kills, how long a
 * mark is kept, and which sessions a `sub` logout outlives. Where the marks go is
 * `core/storage`'s business, and this suite uses the file backend so it needs
 * no directory server.
 *
 * The behaviours below are the ones three review rounds settled on the
 * original plugins; the move must not lose any of them.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { expect } from 'chai';

import { DM } from '../../../src/bin';
import Bcl from '../../../src/plugins/bcl';
import Storage from '../../../src/plugins/storage';
import type { OidcSessionClaims } from '../../../src/hooks';

describe('Back-Channel Logout, over the shared store', function () {
  let server: DM;
  let storage: Storage;
  let bcl: Bcl;
  let dir: string;
  const ISS = 'https://sso.example.com';
  let suiteStart = 0;
  const previous: Record<string, string | undefined> = {};

  const record = async (claims: OidcSessionClaims): Promise<void> =>
    (bcl.hooks.oidclogouttoken as (c: OidcSessionClaims) => Promise<void>)(
      claims
    );
  const alive = async (claims: OidcSessionClaims): Promise<boolean> => {
    const [, valid] = await (
      bcl.hooks.oidcsessionvalid as (
        a: [OidcSessionClaims, boolean]
      ) => Promise<[OidcSessionClaims, boolean]>
    )([claims, true]);
    return valid;
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bcl-'));
    for (const k of [
      'DM_STORAGE_BACKEND',
      'DM_STORAGE_FILE_DIRECTORY',
      'DM_STORAGE_SWEEP_INTERVAL',
      'DM_BCL_RETENTION',
    ])
      previous[k] = process.env[k];
    process.env.DM_STORAGE_BACKEND = 'file';
    process.env.DM_STORAGE_FILE_DIRECTORY = dir;
    process.env.DM_STORAGE_SWEEP_INTERVAL = '0';
    process.env.DM_BCL_RETENTION = '3600';

    server = new DM();
    await server.ready;
    storage = new Storage(server);
    await server.registerPlugin('storage', storage);
    suiteStart = Math.floor(Date.now() / 1000);
    bcl = new Bcl(server);
    // What `registerPlugin` does, and in its order: the dependency loop
    // first, then `api()`, then the hooks.
    bcl.api();
  });

  after(async () => {
    await storage?.close();
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(previous))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });

  it('should refuse to start without somewhere to keep what it kills', async () => {
    // `requirePlugin` warns and answers null, which is right for a feature
    // that can be skipped. This one cannot: skipping it leaves every session
    // outliving the logout that closed it, and nothing saying so.
    const bare = new DM();
    await bare.ready;
    expect(() => new Bcl(bare).api()).to.throw(/needs core\/storage/);
  });

  it('should find the store although it was built before it', async () => {
    // The refusal above must answer for the configuration, not for the order
    // of two `--plugin` arguments: a plugin is constructed before
    // `registerPlugin` reads its `dependencies` and loads what they name, so
    // `core/bcl` listed first is built with nothing loaded yet. Resolving in
    // the constructor refused that configuration; resolving in `api()`,
    // which runs after the dependency loop, does not.
    const other = new DM();
    await other.ready;
    const early = new Bcl(other);

    // One storage instance at a time is the plugin's own rule, so the
    // suite's hands the guard over for the length of this test. Its store
    // keeps working — `release` clears the guard, not the object.
    Storage.release(storage);
    const late = new Storage(other);
    try {
      await other.registerPlugin('storage', late);
      expect(() => early.api()).to.not.throw();
      await early.hooks.oidclogouttoken!({ iss: ISS, sid: 'S7' });
      const [, valid] = await early.hooks.oidcsessionvalid!([
        { iss: ISS, sid: 'S7' },
        true,
      ]);
      expect(
        valid,
        'a plugin built first still records what a token kills'
      ).to.equal(false);
    } finally {
      await late.close();
    }
  });

  it('should say so rather than answer for a store it never took', async () => {
    // Reading `undefined` as "nothing is recorded" is the fail-open this
    // plugin exists to prevent, so a hook running before `api()` says what
    // is missing.
    const unregistered = new Bcl(server);
    let raised: Error | undefined;
    await Promise.resolve(
      unregistered.hooks.oidclogouttoken!({ iss: ISS, sid: 'S8' })
    ).catch((err: Error) => (raised = err));
    expect(raised?.message).to.match(/before api\(\)/);
  });

  it('should kill the session a token names', async () => {
    await record({ iss: ISS, sid: 'S1' });
    expect(await alive({ iss: ISS, sid: 'S1' })).to.equal(false);
  });

  it('should leave another session alone', async () => {
    expect(await alive({ iss: ISS, sid: 'S2' })).to.equal(true);
  });

  it('should refuse a session it cannot check, rather than let it through', async () => {
    // No mark is recorded for this session, so it would be alive. A read the
    // store cannot answer must not be mistaken for "no mark": the session is
    // refused while the store is down.
    const store = (
      storage as unknown as {
        store: {
          getRecord: (ns: string, key: string) => Promise<unknown>;
        };
      }
    ).store;
    const real = store.getRecord.bind(store);
    store.getRecord = (): Promise<unknown> =>
      Promise.reject(new Error('store unreachable'));
    try {
      expect(await alive({ iss: ISS, sid: 'Sdown' })).to.equal(false);
    } finally {
      store.getRecord = real;
    }
  });

  it('should kill the one session /logout names, not its siblings', async () => {
    // `/logout` names the session by the id given at login: the provider's
    // `sid` and `sub` are shared by every session of that person in Dex.
    await record({ iss: ISS, session: 'L1' });
    expect(
      await alive({ iss: ISS, sid: 'S9', sub: 'carol', session: 'L1' })
    ).to.equal(false);
    expect(
      await alive({ iss: ISS, sid: 'S9', sub: 'carol', session: 'L2' })
    ).to.equal(true);
  });

  it('should kill every session of a sub when the token names one', async () => {
    await record({ iss: ISS, sub: 'alice' });
    // A session of alice's whose own sid was never named.
    expect(
      await alive({ iss: ISS, sid: 'never-named', sub: 'alice' })
    ).to.equal(false);
  });

  it('should end the sessions a log-out-everywhere predates, not the later ones', async () => {
    // A `sub` mark ends every session of that person issued before the logout,
    // and only those: a login after it is not revived by it, and a copy of an
    // older cookie — a stolen one included — stays dead. The session the
    // logout actually named by its own `sid` is ended outright, whatever its
    // age. The mark keeps the logout's issued-at; sessions carry the id token's.
    await record({ iss: ISS, sid: 'S3', sub: 'bob', iat: 1000 });

    expect(
      await alive({ iss: ISS, sid: 'S4', sub: 'bob', iat: 500 }),
      'a session issued before the logout is ended'
    ).to.equal(false);
    expect(
      await alive({ iss: ISS, sid: 'S4', sub: 'bob', iat: 2000 }),
      'a session issued after it is not'
    ).to.equal(true);
    expect(
      await alive({ iss: ISS, sid: 'S3', sub: 'bob', iat: 2000 }),
      'and the session the logout named by sid stays dead whatever its age'
    ).to.equal(false);
    expect(
      await alive({ iss: ISS, sub: 'bob' }),
      'a session with no issued-at to weigh is ended, not let through'
    ).to.equal(false);
  });

  it('should stop counting a mark past its retention', async () => {
    // The configuration is read when the server is built, so the environment
    // is the wrong lever here: the retention is changed on the object the
    // plugin reads.
    server.config.bcl_retention = 1;
    const shortLived = new Bcl(server);
    shortLived.api();
    server.config.bcl_retention = 3600;
    await shortLived.hooks.oidclogouttoken!({ iss: ISS, sid: 'S5' });
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(
      await alive({ iss: ISS, sid: 'S5' }),
      'an expired mark must not keep anyone out'
    ).to.equal(true);
  });

  it('should not turn a refusal already given back into an acceptance', async () => {
    const [, valid] = await (
      bcl.hooks.oidcsessionvalid as (
        a: [OidcSessionClaims, boolean]
      ) => Promise<[OidcSessionClaims, boolean]>
    )([{ iss: ISS, sid: 'S2' }, false]);
    expect(valid).to.equal(false);
  });

  it('should take the same token twice without raising', async () => {
    await record({ iss: ISS, sid: 'S6' });
    await record({ iss: ISS, sid: 'S6' });
    expect(await alive({ iss: ISS, sid: 'S6' })).to.equal(false);
  });

  it('should let a session issued in the same second as the logout survive', async () => {
    // "at or after" is the line: a session whose issued-at equals the logout
    // time is not undone by it. A same-second collision resolves for the login.
    await record({ iss: ISS, sub: 'dave', iat: 1000 });
    expect(
      await alive({ iss: ISS, sub: 'dave', iat: 1000 }),
      'issued-at equal to the logout time stands'
    ).to.equal(true);
  });

  it('should not let an older logout token undo a newer one', async () => {
    await record({ iss: ISS, sub: 'erin', iat: 200 });
    await record({ iss: ISS, sub: 'erin', iat: 100 });
    expect(
      await alive({ iss: ISS, sub: 'erin', iat: 150 }),
      'ended by the newer logout, delivered first'
    ).to.equal(false);
    expect(await alive({ iss: ISS, sub: 'erin', iat: 200 })).to.equal(true);
    // Compared as numbers: as strings, '99' is after '1000'
    await record({ iss: ISS, sub: 'erin', iat: 1000 });
    await record({ iss: ISS, sub: 'erin', iat: 99 });
    expect(await alive({ iss: ISS, sub: 'erin', iat: 999 })).to.equal(false);
  });

  it('should keep the newest of the logouts delivered at once', async () => {
    const iats = [500, 1000, 99, 700, 100, 300];
    await Promise.all(iats.map(iat => record({ iss: ISS, sub: 'frank', iat })));
    expect(await alive({ iss: ISS, sub: 'frank', iat: 999 })).to.equal(false);
    expect(await alive({ iss: ISS, sub: 'frank', iat: 1000 })).to.equal(true);
  });

  it('should never bring the deadline of a sub mark forward', async () => {
    const key = `${ISS}|sub|grace`;
    const deadline = Date.now() + 2 * 3600_000;
    await storage.store.set('bcl', key, '100', deadline);
    await record({ iss: ISS, sub: 'grace', iat: 200 });
    expect(await storage.store.getRecord('bcl', key)).to.deep.equal({
      value: '200',
      deadline,
    });
  });

  it('should keep ending every session on a mark it cannot read', async () => {
    const key = `${ISS}|sub|heidi`;
    await storage.store.set('bcl', key, 'garbled', Date.now() + 1000);
    await record({ iss: ISS, sub: 'heidi', iat: 100 });
    const kept = await storage.store.getRecord('bcl', key);
    expect(kept?.value).to.equal('garbled');
    expect(kept?.deadline, 'as long as the new logout').to.be.greaterThan(
      Date.now() + 3500_000
    );
    expect(await alive({ iss: ISS, sub: 'heidi', iat: 5000 })).to.equal(false);
  });

  it('should raise a sub logout the store did not keep', async () => {
    // What makes `openidconnect` answer 400, and the provider retry.
    const store = storage.store;
    const real = store.update.bind(store);
    store.update = (): Promise<void> =>
      Promise.reject(new Error('store unreachable'));
    let raised: unknown;
    try {
      await record({ iss: ISS, sub: 'ivan', iat: 100 });
    } catch (err) {
      raised = err;
    } finally {
      store.update = real;
    }
    expect(String(raised)).to.match(/store unreachable/);
  });

  describe('a legacy sub mark, the constant "1" a release before 2.9.0 wrote', () => {
    // Retention is 3600 s in this suite, so a mark written at W has the
    // deadline W + 3600 s. The Bcl instance was built in `before()`, so a
    // session issued before the suite started predates the process.
    const now = (): number => Math.floor(Date.now() / 1000);
    const writtenAgo = (sub: string, seconds: number): Promise<void> =>
      storage.store.set(
        'bcl',
        `${ISS}|sub|${sub}`,
        '1',
        Date.now() - seconds * 1000 + 3600_000
      );

    it('ends the sessions that predate it, and lets a fresh login through', async () => {
      await writtenAgo('predate', 600);
      expect(
        await alive({ iss: ISS, sub: 'predate', iat: now() - 7200 }),
        'a session issued two hours ago'
      ).to.equal(false);
      expect(
        await alive({ iss: ISS, sub: 'predate', iat: now() }),
        'a login made now is no session the logout ended'
      ).to.equal(true);
    });

    it('dates the logout at the write time when it is later than this process start', async () => {
      // A rolling upgrade: an old instance wrote the mark after this process
      // started. Start the process two hours back so the estimate (written
      // 10 minutes ago) is the later, which only the estimate can refuse.
      const probe = bcl as unknown as { processStart: number };
      const saved = probe.processStart;
      probe.processStart = now() - 7200;
      try {
        await writtenAgo('rolling', 600);
        expect(
          await alive({ iss: ISS, sub: 'rolling', iat: now() - 1200 }),
          'issued after the process start, before the estimate'
        ).to.equal(false);
        expect(
          await alive({ iss: ISS, sub: 'rolling', iat: now() }),
          'issued after the estimate'
        ).to.equal(true);
      } finally {
        probe.processStart = saved;
      }
    });

    it('ends a session that carries no issued-at', async () => {
      await writtenAgo('noiat', 600);
      expect(await alive({ iss: ISS, sub: 'noiat' })).to.equal(false);
    });

    it('ignores an estimate in the future, from a retention lowered since', async () => {
      // A deadline two hours away with a retention of one hour puts
      // `deadline - retention` an hour ahead: no logout happened then.
      await storage.store.set(
        'bcl',
        `${ISS}|sub|lowered`,
        '1',
        Date.now() + 2 * 3600_000
      );
      expect(
        await alive({ iss: ISS, sub: 'lowered', iat: suiteStart - 10 })
      ).to.equal(false);
      expect(await alive({ iss: ISS, sub: 'lowered', iat: now() })).to.equal(
        true
      );
    });

    it('is not undone by an older logout token delivered late', async () => {
      await writtenAgo('late', 600);
      await record({ iss: ISS, sub: 'late', iat: 100 });
      expect(
        await alive({ iss: ISS, sub: 'late', iat: suiteStart - 10 }),
        'ended by the legacy mark'
      ).to.equal(false);
      expect(await alive({ iss: ISS, sub: 'late', iat: now() + 1 })).to.equal(
        true
      );
    });

    it('never dates the logout before this process started', async () => {
      // A deadline a second away puts `deadline - retention` an hour back,
      // before the process existed: the start of the process is the later.
      await storage.store.set(
        'bcl',
        `${ISS}|sub|early`,
        '1',
        Date.now() + 1000
      );
      expect(
        await alive({ iss: ISS, sub: 'early', iat: suiteStart - 10 }),
        'a session older than the process'
      ).to.equal(false);
      expect(
        await alive({ iss: ISS, sub: 'early', iat: now() + 1 }),
        'a session newer than the process'
      ).to.equal(true);
    });
  });

  it('no longer subscribes to oidclogin', async () => {
    // The fix weighs a session's age instead of clearing the mark at login,
    // so the plugin reacts to no login event.
    expect((bcl.hooks as Record<string, unknown>).oidclogin).to.equal(
      undefined
    );
  });
});
