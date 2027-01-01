/**
 * What `Store.update` promises, whatever the backend: no write of another
 * instance is lost between the read and the write.
 * @module test/helpers/storeUpdate
 */
import { expect } from 'chai';

import type Store from '../../src/lib/storage/store';
import type { StoredRecord } from '../../src/lib/storage/store';

/** Keep the larger number and the later deadline. */
const larger =
  (value: number, deadline: number) =>
  (kept: StoredRecord | null): StoredRecord => ({
    value: String(Math.max(Number(kept?.value ?? 0), value)),
    deadline: Math.max(kept?.deadline ?? 0, deadline),
  });

/**
 * @param stores the instances sharing the records; called once they are open
 */
export function itUpdatesAtomically(stores: () => Store[]): void {
  const inAnHour = (): number => Date.now() + 3600_000;

  it('should give an update the kept record, or null', async () => {
    const [store] = stores();
    const deadline = inAnHour();
    const seen: (StoredRecord | null)[] = [];
    const write =
      (value: string) =>
      (kept: StoredRecord | null): StoredRecord => {
        seen.push(kept);
        return { value, deadline };
      };
    await store.update('bcl', 'merged', write('first'));
    await store.update('bcl', 'merged', write('second'));
    // What is already there is not written again
    await store.update('bcl', 'merged', write('second'));
    expect(seen).to.deep.equal([
      null,
      { value: 'first', deadline },
      { value: 'second', deadline },
    ]);
    expect(await store.getRecord('bcl', 'merged')).to.deep.equal({
      value: 'second',
      deadline,
    });
  });

  it('should give an update nothing of an expired record, and replace it', async () => {
    const [store] = stores();
    await store.set('bcl', 'merged-stale', '900', Date.now() + 20);
    await new Promise(resolve => setTimeout(resolve, 40));
    await store.update('bcl', 'merged-stale', larger(5, inAnHour()));
    expect(await store.get('bcl', 'merged-stale')).to.equal('5');
  });

  it('should lose no update made at the same time', async () => {
    const all = stores();
    const base = inAnHour();
    // Numbers of two and three digits: compared as strings, 99 would win
    const values = Array.from({ length: 12 }, (_, i) => 120 - i * 7);
    for (let round = 0; round < 5; round++) {
      const key = `race-${round}`;
      await Promise.all(
        values.map((value, i) =>
          // The smallest number carries the latest deadline
          all[i % all.length].update('bcl', key, larger(value, base + i))
        )
      );
      expect(await all[0].getRecord('bcl', key)).to.deep.equal({
        value: '120',
        deadline: base + values.length - 1,
      });
    }
  });

  it('should let another write in between start an update over', async () => {
    const all = stores();
    const other = all[all.length - 1];
    const deadline = inAnHour();
    const total = (kept: StoredRecord | null): StoredRecord => ({
      value: String(Number(kept?.value ?? 0) + 1),
      deadline,
    });
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        (i % 2 ? all[0] : other).update('bcl', 'counted', total)
      )
    );
    expect(await other.get('bcl', 'counted')).to.equal('10');
  });
}
