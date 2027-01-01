/**
 * What a store does when other writes keep getting in first: wait a little,
 * try again, and give up soon enough for whoever waits for the answer.
 */
import { expect } from 'chai';

import Store, { type StoredRecord } from '../../../src/lib/storage/store';

/** Loses its first `lost` tries, then writes. */
class Contended extends Store {
  name = 'contended';
  tries = 0;
  kept: StoredRecord | null = null;
  constructor(private lost: number) {
    super({} as ConstructorParameters<typeof Store>[0]);
  }
  protected load(): Promise<StoredRecord | null> {
    return Promise.resolve(this.kept);
  }
  protected save(): Promise<void> {
    return Promise.resolve();
  }
  protected drop(): Promise<void> {
    return Promise.resolve();
  }
  protected tryUpdate(
    _key: string,
    next: (current: StoredRecord | null) => StoredRecord | null
  ): Promise<boolean> {
    if (++this.tries <= this.lost) return Promise.resolve(false);
    this.kept = next(this.kept);
    return Promise.resolve(true);
  }
  sweep(): Promise<number> {
    return Promise.resolve(0);
  }
}

describe('Keyed storage, when other writes get in first', function () {
  const realTimeout = globalThis.setTimeout;
  const realRandom = Math.random;
  let pauses: number[];

  beforeEach(() => {
    pauses = [];
    // The longest pauses there can be, without waiting for them
    Math.random = (): number => 1;
    globalThis.setTimeout = ((work: () => void, ms: number) => {
      pauses.push(ms);
      return realTimeout(work, 0);
    }) as typeof setTimeout;
  });

  afterEach(() => {
    globalThis.setTimeout = realTimeout;
    Math.random = realRandom;
  });

  const update = (store: Store): Promise<void> =>
    store.update('bcl', 'k', () => ({
      value: 'v',
      deadline: Date.now() + 60_000,
    }));

  it('should not wait when nothing got in first', async () => {
    await update(new Contended(0));
    expect(pauses).to.deep.equal([]);
  });

  it('should wait longer after each try, then write', async () => {
    const store = new Contended(4);
    await update(store);
    expect(store.kept?.value).to.equal('v');
    expect(pauses).to.deep.equal([2, 4, 8, 16]);
  });

  it('should give up within the time a provider waits, and say so', async () => {
    const store = new Contended(Infinity);
    let raised: unknown;
    try {
      await update(store);
    } catch (err) {
      raised = err;
    }
    expect(String(raised)).to.match(/another write got in first 50 times/);
    expect(pauses.reduce((sum, ms) => sum + ms, 0)).to.be.at.most(2500);
  });
});
