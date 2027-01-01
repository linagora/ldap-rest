/**
 * Keyed storage kept in the directory.
 *
 * The same contract as the file store, against a real directory, plus the two
 * things that belong to this backend: a record written twice takes the update
 * path rather than failing — recognised by the LDAP result code and not by
 * the wording of a message this repository writes about itself — and the
 * branch is left as it was found.
 */
import { createHash } from 'node:crypto';

import { expect } from 'chai';
import {
  Client,
  InsufficientAccessError,
  UnavailableCriticalExtensionError,
} from 'ldapts';

import { DM } from '../../../src/bin';
import LdapStore from '../../../src/plugins/storage/ldap';
import type { SearchResult } from '../../../src/lib/ldapActions';
import { skipIfMissingEnvVars, LDAP_ENV_VARS } from '../../helpers/env';
import { itUpdatesAtomically } from '../../helpers/storeUpdate';

describe('Keyed storage, in the directory', function () {
  let server: DM;
  let store: LdapStore;
  let other: LdapStore;
  let branch: string;
  const inAnHour = (): number => Date.now() + 3600_000;

  before(function () {
    skipIfMissingEnvVars(this, [...LDAP_ENV_VARS]);
  });

  before(async function () {
    this.timeout(20000);
    branch = `ou=StorageRecords,${process.env.DM_LDAP_BASE as string}`;
    server = new DM();
    await server.ready;
    await server.ldap
      .add(branch, {
        objectClass: ['top', 'organizationalUnit'],
        ou: 'StorageRecords',
      })
      .catch(() => undefined);
    store = new LdapStore(server, branch, 'applicationProcess');
    other = new LdapStore(server, branch, 'applicationProcess');
  });

  after(async () => {
    store?.stopSweeping();
    const res = (await server.ldap
      .search({ paged: false, scope: 'one' }, branch)
      .catch(() => ({ searchEntries: [] }))) as SearchResult;
    for (const e of res.searchEntries || [])
      await server.ldap.delete(String(e.dn)).catch(() => undefined);
    await server.ldap.delete(branch).catch(() => undefined);
  });

  it('should give back what was kept', async () => {
    await store.set('bcl', 'k1', 'hello', inAnHour());
    expect(await store.get('bcl', 'k1')).to.equal('hello');
  });

  it('should know nothing of a key never written', async () => {
    expect(await store.get('bcl', 'never')).to.equal(null);
  });

  it('should keep two consumers apart', async () => {
    await store.set('bcl', 'shared', 'from bcl', inAnHour());
    await store.set('locks', 'shared', 'from locks', inAnHour());
    expect(await store.get('bcl', 'shared')).to.equal('from bcl');
    expect(await store.get('locks', 'shared')).to.equal('from locks');
  });

  it('should take the same key twice without raising', async () => {
    // Writing an existing record is ordinary. It is recognised by the LDAP
    // result code 68, so this also says the code survives the wrapper.
    await store.set('bcl', 'twice', 'first', inAnHour());
    await store.set('bcl', 'twice', 'second', inAnHour());
    expect(await store.get('bcl', 'twice')).to.equal('second');
  });

  it('should answer expiry on read, before any sweep', async () => {
    await store.set('bcl', 'stale', 'gone', Date.now() - 1000);
    expect(await store.get('bcl', 'stale')).to.equal(null);
  });

  it('should forget a key on demand', async () => {
    await store.set('bcl', 'k2', 'here', inAnHour());
    await store.delete('bcl', 'k2');
    expect(await store.get('bcl', 'k2')).to.equal(null);
  });

  itUpdatesAtomically(() => [store, other]);

  /** A store of another instance, stopped after its search or before a delete. */
  const slowed = (at: {
    searched?: () => Promise<unknown>;
    deleting?: () => Promise<unknown>;
  }): LdapStore => {
    const real = server.ldap.system;
    const system = {
      search: async (
        ...args: Parameters<typeof real.search>
      ): ReturnType<typeof real.search> => {
        const found = await real.search(...args);
        if (args[0].scope === 'one') await at.searched?.();
        return found;
      },
      add: real.add.bind(real),
      modify: real.modify.bind(real),
      delete: async (
        ...args: Parameters<typeof real.delete>
      ): Promise<boolean> => {
        await at.deleting?.();
        return real.delete(...args);
      },
    };
    return new LdapStore(
      { logger: server.logger, ldap: { system } } as unknown as DM,
      branch,
      'applicationProcess'
    );
  };

  describe('when a sweep meets a write', () => {
    const newRecord = (): { value: string; deadline: number } => ({
      value: 'new',
      deadline: inAnHour(),
    });
    const pause = (ms: number): Promise<void> =>
      new Promise(resolve => setTimeout(resolve, ms));

    const writes: Record<string, (key: string) => Promise<void>> = {
      update: (key): Promise<void> => store.update('bcl', key, newRecord),
      set: (key): Promise<void> => store.set('bcl', key, 'new', inAnHour()),
    };
    for (const [name, write] of Object.entries(writes)) {
      it(`should keep the record written by ${name} after the search`, async () => {
        const key = `searched-${name}`;
        await store.set('bcl', key, 'old', Date.now() - 1000);
        await slowed({ searched: () => write(key) }).sweep();
        expect(await store.get('bcl', key)).to.equal('new');
      });

      it(`should keep the record written by ${name} before the delete`, async () => {
        const key = `deleting-${name}`;
        await store.set('bcl', key, 'old', Date.now() - 1000);
        let written: Promise<void> | undefined;
        await slowed({
          deleting: () => {
            written ??= write(key);
            return pause(40);
          },
        }).sweep();
        expect(written, 'the sweep deleted a record').to.not.equal(undefined);
        await written;
        expect(await store.get('bcl', key)).to.equal('new');
      });
    }

    it('should keep every record written while several sweep', async () => {
      const keys = Array.from({ length: 30 }, (_, i) => `swept-${i}`);
      await Promise.all(
        keys.map(key => store.set('bcl', key, 'old', Date.now() - 1000))
      );
      await Promise.all([
        store.sweep(),
        other.sweep(),
        ...keys.map(key => other.update('bcl', key, newRecord)),
        store.sweep(),
      ]);
      const kept = await Promise.all(keys.map(key => store.get('bcl', key)));
      expect(kept).to.deep.equal(keys.map(() => 'new'));
    });
  });

  describe('with an entry holding no description', () => {
    const emptied = async (key: string): Promise<string> => {
      const cn = createHash('sha256').update(`bcl\u0000${key}`).digest('hex');
      const dn = `cn=${cn},${branch}`;
      await server.ldap.add(dn, {
        objectClass: ['top', 'applicationProcess'],
        cn,
      });
      return dn;
    };
    const descriptions = async (dn: string): Promise<string[]> => {
      const res = (await server.ldap.search(
        { paged: false, scope: 'base', attributes: ['description'] },
        dn
      )) as SearchResult;
      return [res.searchEntries[0].description].flat().map(String);
    };

    it('should read nothing, then keep what is written', async () => {
      const dn = await emptied('bare');
      expect(await store.get('bcl', 'bare')).to.equal(null);
      await store.set('bcl', 'bare', 'v', inAnHour());
      expect(await store.get('bcl', 'bare')).to.equal('v');
      expect(await descriptions(dn)).to.have.length(1);
    });

    it('should lose none of the updates that start from it', async () => {
      for (let round = 0; round < 10; round++) {
        const key = `bare-${round}`;
        const dn = await emptied(key);
        const deadline = inAnHour();
        await Promise.all(
          [200, 100, 300, 99].map((value, i) =>
            [store, other][i % 2].update('bcl', key, kept => ({
              value: String(Math.max(Number(kept?.value ?? 0), value)),
              deadline,
            }))
          )
        );
        expect(await store.get('bcl', key)).to.equal('300');
        expect(await descriptions(dn)).to.deep.equal([
          `${deadline} bcl:${key}\n300`,
        ]);
      }
    });
  });

  describe('when the directory refuses the deletes', () => {
    const { del } = Client.prototype;
    let sent: number;
    /** Refuse each delete asserting something; one that does not is a bug. */
    const refuse = (error: () => Error): void => {
      sent = 0;
      Client.prototype.del = (_dn, controls): Promise<void> => {
        sent++;
        return Promise.reject(
          [controls ?? []].flat().length
            ? error()
            : new Error('asserts nothing')
        );
      };
    };
    const warnings: string[] = [];
    let quiet: LdapStore;

    beforeEach(() => {
      warnings.length = 0;
      const warn = (line: string): void => void warnings.push(line);
      quiet = new LdapStore(
        { logger: { warn }, ldap: server.ldap } as unknown as DM,
        branch,
        'applicationProcess'
      );
    });
    afterEach(() => {
      Client.prototype.del = del;
    });
    const expire = async (...keys: string[]): Promise<void> => {
      await store.sweep();
      for (const key of keys)
        await store.set('bcl', key, 'jane', Date.now() - 1000);
    };

    it('should delete nothing without the assertion control, and say so once', async () => {
      await expire('jane-1', 'jane-2');
      refuse(() => new UnavailableCriticalExtensionError());
      expect(await quiet.sweep()).to.equal(0);
      expect(sent, 'the pass stops at the first refusal').to.equal(1);
      expect(await quiet.sweep()).to.equal(0);
      expect(warnings).to.have.length(1);
      expect(warnings[0]).to.match(/assertion control.*accumulate/);
      Client.prototype.del = del;
      expect(await store.sweep(), 'both are still there').to.equal(2);
    });

    it('should forget a key without the assertion control', async () => {
      await store.set('bcl', 'kept', 'here', inAnHour());
      refuse(() => new UnavailableCriticalExtensionError());
      await quiet.delete('bcl', 'kept');
      expect(await quiet.get('bcl', 'kept')).to.equal(null);
      await quiet.delete('bcl', 'kept');
      await quiet.set('bcl', 'kept', 'again', inAnHour());
      expect(await quiet.get('bcl', 'kept')).to.equal('again');
      expect(warnings).to.deep.equal([]);
    });

    it('should report the refused deletes once per pass, naming no one', async () => {
      await expire('jane-3', 'jane-4');
      refuse(() => new InsufficientAccessError('jane'));
      expect(await quiet.sweep()).to.equal(0);
      expect(sent).to.equal(2);
      expect(warnings).to.deep.equal([
        'storage/ldap: 2 expired record(s) not deleted, LDAP code 50',
      ]);
    });
  });

  it('should replace a value by one differing only in case', async () => {
    const deadline = inAnHour();
    await store.set('bcl', 'case', 'Value', deadline);
    await store.set('bcl', 'case', 'value', deadline);
    expect(await store.get('bcl', 'case')).to.equal('value');
  });

  it('should not log a conflict as a failure, nor whom it is about', async () => {
    const lines: string[] = [];
    const holder = server.ldap as unknown as { logger: unknown };
    const real = holder.logger;
    const keep =
      (level: string) =>
      (...args: unknown[]): void =>
        void lines.push(`${level} ${JSON.stringify(args)}`);
    holder.logger = {
      debug: keep('debug'),
      info: keep('info'),
      warn: keep('warn'),
      error: keep('error'),
    };
    try {
      const deadline = inAnHour();
      // The last delete asserts a value already replaced
      await store.set('bcl', 'iss|sub|jane', '0', Date.now() - 1000);
      await slowed({
        searched: () => store.set('bcl', 'iss|sub|jane', '0', deadline),
      }).sweep();
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          [store, other][i % 2].update('bcl', 'iss|sub|jane', kept => ({
            value: String(Number(kept?.value ?? 0) + 1),
            deadline,
          }))
        )
      );
    } finally {
      holder.logger = real;
    }
    expect(await store.get('bcl', 'iss|sub|jane')).to.equal('10');
    expect(
      lines.some(l => l.includes('as its caller expects')),
      'writes did conflict'
    ).to.equal(true);
    expect(lines.filter(l => !l.startsWith('debug'))).to.deep.equal([]);
    expect(lines.join('\n')).to.not.include('jane');
  });

  it('should reclaim what expired and leave the rest', async () => {
    // The expired records the tests above left: a read does not reclaim them
    await store.sweep();
    await store.set('bcl', 'swept', 'gone', Date.now() - 1000);
    // `get` answers null for an expired record whether or not it was
    // reclaimed, so the assertion is on the branch: one fewer entry.
    const count = async (): Promise<number> =>
      (
        (await server.ldap.search(
          { paged: false, scope: 'one', attributes: ['dn'] },
          branch
        )) as SearchResult
      ).searchEntries.length;
    const before = await count();
    await store.sweep();
    expect(await count(), 'the expired record was reclaimed').to.equal(
      before - 1
    );
    expect(await store.get('bcl', 'k1')).to.equal('hello');
  });
});
