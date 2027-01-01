/**
 * Keyed storage kept as files.
 *
 * The contract is thin on purpose — a key, a value, a deadline — so what is
 * worth testing is the handful of promises a consumer is allowed to lean on:
 *
 *  - a value comes back, and only until its deadline;
 *  - expiry is answered **on read**, whatever the sweeper has done, because a
 *    consumer must never be told a record is alive when it is not;
 *  - two consumers cannot collide, which is what the namespace is for;
 *  - the storage is reclaimed, and a temporary a write is still holding is
 *    not taken with it.
 */
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';

import { expect } from 'chai';

import FileStore from '../../../src/plugins/storage/file';
import { itUpdatesAtomically } from '../../helpers/storeUpdate';

const quiet = {
  warn: (): void => undefined,
  debug: (): void => undefined,
} as unknown as ConstructorParameters<typeof FileStore>[0];

describe('Keyed storage, in files', function () {
  let dir: string;
  let store: FileStore;
  const inAnHour = (): number => Date.now() + 3600_000;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'storage-file-'));
    store = new FileStore(quiet, dir, 600);
    await store.ready();
  });

  after(() => {
    store?.stopSweeping();
    rmSync(dir, { recursive: true, force: true });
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

  it('should answer expiry on read, before any sweep', async () => {
    await store.set('bcl', 'stale', 'gone', Date.now() - 1000);
    expect(
      await store.get('bcl', 'stale'),
      'a consumer must never be told an expired record is alive'
    ).to.equal(null);
  });

  it('should give back the record with its deadline, until then', async () => {
    const deadline = inAnHour();
    await store.set('bcl', 'rec', 'v', deadline);
    expect(await store.getRecord('bcl', 'rec')).to.deep.equal({
      value: 'v',
      deadline,
    });
    expect(await store.getRecord('bcl', 'never')).to.equal(null);
    await store.set('bcl', 'rec-stale', 'v', Date.now() - 1000);
    expect(await store.getRecord('bcl', 'rec-stale')).to.equal(null);
  });

  it('should forget a key on demand', async () => {
    await store.set('bcl', 'k2', 'here', inAnHour());
    await store.delete('bcl', 'k2');
    expect(await store.get('bcl', 'k2')).to.equal(null);
  });

  it('should keep the records unreadable by anyone else', async () => {
    const names = (await fs.readdir(dir)).filter(n => !n.endsWith('.tmp'));
    expect(names.length).to.be.greaterThan(0);
    expect((await fs.stat(join(dir, names[0]))).mode & 0o777).to.equal(0o600);
  });

  it('should leave a temporary a write may still be holding', async () => {
    const inflight = join(dir, 'inflight.tmp');
    await fs.writeFile(inflight, 'busy');
    await store.sweep();
    expect(await fs.readdir(dir)).to.include('inflight.tmp');
    await fs.unlink(inflight);
  });

  it('should reclaim what expired, and what an interrupted write left', async () => {
    await store.set('bcl', 'swept', 'gone', Date.now() - 1000);
    const abandoned = join(dir, 'abandoned.tmp');
    await fs.writeFile(abandoned, 'nobody');
    const past = new Date(Date.now() - 3600_000);
    await fs.utimes(abandoned, past, past);

    // `get` answers null for an expired record whether or not it was
    // reclaimed, and the abandoned temporary alone would satisfy a count
    // greater than zero. So the assertion is on the storage: one fewer file,
    // and the live ones still there.
    const before = (await fs.readdir(dir)).filter(n => !n.endsWith('.tmp'));
    await store.sweep();
    const after = (await fs.readdir(dir)).filter(n => !n.endsWith('.tmp'));
    expect(after.length, 'the expired record was reclaimed').to.equal(
      before.length - 1
    );
    expect(await fs.readdir(dir)).to.not.include('abandoned.tmp');
    expect(await store.get('bcl', 'k1')).to.equal('hello');
  });

  // One instance: a directory is not shared between several
  itUpdatesAtomically(() => [store]);

  it('should raise an update it could not write', async () => {
    const real = fs.rename;
    fs.rename = (): Promise<void> => Promise.reject(new Error('disk full'));
    let raised: unknown;
    try {
      await store.update('bcl', 'unwritten', () => ({
        value: 'v',
        deadline: inAnHour(),
      }));
    } catch (err) {
      raised = err;
    } finally {
      fs.rename = real;
    }
    expect(String(raised)).to.match(/disk full/);
    // And the key is not stuck behind the failure
    await store.set('bcl', 'unwritten', 'later', inAnHour());
    expect(await store.get('bcl', 'unwritten')).to.equal('later');
  });

  it('should not sweep a record written while it read the expired one', async () => {
    await store.set('bcl', 'resweep', 'old', Date.now() - 1000);
    const real = fs.readFile;
    let writing: Promise<void> | undefined;
    fs.readFile = (async (...args: Parameters<typeof real>) => {
      const text = await real(...args);
      if (!writing && String(text).includes(' bcl:resweep\n')) {
        writing = store.set('bcl', 'resweep', 'new', inAnHour());
        // Time for that write to land, if nothing holds it back
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return text;
    }) as typeof real;
    try {
      await store.sweep();
      expect(writing, 'the sweep read the record').to.not.equal(undefined);
      await writing;
    } finally {
      fs.readFile = real;
    }
    expect(await store.get('bcl', 'resweep')).to.equal('new');
  });

  it('should not let a colon in a namespace reach another consumer', async () => {
    // Joined on a colon, ('bcl', 'x:y') and ('bcl:x', 'y') would be the same
    // string and one record would answer for both — which is the promise
    // "two consumers cannot collide" quietly failing.
    await store.set('bcl', 'x:y', 'written by (bcl, x:y)', inAnHour());
    await store.set('bcl:x', 'y', 'written by (bcl:x, y)', inAnHour());
    expect(await store.get('bcl', 'x:y')).to.equal('written by (bcl, x:y)');
    expect(await store.get('bcl:x', 'y')).to.equal('written by (bcl:x, y)');
  });

  it('should keep a value that has a newline in it', async () => {
    // The record's own format puts the deadline on the first line and the
    // value after it, so a value with newlines is where a naive split breaks.
    await store.set('bcl', 'multi', 'one\ntwo\nthree', inAnHour());
    expect(await store.get('bcl', 'multi')).to.equal('one\ntwo\nthree');
  });
});
