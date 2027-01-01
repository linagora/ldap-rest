/**
 * @module lib/storage/store
 *
 * A small keyed store, and what every backend of it shares.
 *
 * What a consumer gets is deliberately thin: a key, a value, a deadline, and
 * the promise that the value stops being returned once that deadline passes.
 * Nothing here knows why a record exists — Back-Channel Logout tombstones
 * were the first use, a refresh-token lock and a shared counter are the ones
 * in sight, and none of them is this layer's business.
 *
 * Two rules the backends do not get to reinterpret:
 *
 *  - **Expiry is enforced on read.** Not every backend can expire a record by
 *    itself, and the one that can (Valkey's TTL) must still agree with the
 *    others about when a record died. A sweeper running late is then a
 *    storage cost, never a wrong answer.
 *  - **The deadline belongs to the consumer.** How long a record lives is the
 *    policy of whoever wrote it; the store is told an instant and respects
 *    it. A backend deciding for itself is how four of them come to disagree
 *    about the same question.
 *
 * Keys are namespaced so two consumers cannot collide in one LDAP branch or
 * one directory.
 *
 * @group Libraries
 */
import type winston from 'winston';

import type { HealthStatus } from '../health.js';

/** What a backend keeps: a value, and when it stops counting. */
export interface StoredRecord {
  value: string;
  deadline: number;
}

/** How many times a conditional write is tried. */
const WRITE_TRIES = 50;
/**
 * The longest pause between two tries, in milliseconds. All the pauses of a
 * write add up to 2.5 seconds at most, as an identity provider waits for the
 * answer to its logout token.
 */
const LONGEST_PAUSE = 50;

/**
 * A backend no retry can make work, such as a driver that is not installed:
 * thrown by `open`, it stops the server where any other failure is retried.
 */
export class UnusableBackend extends Error {}

export default abstract class Store {
  /** Name of the backend, for the log lines it writes. */
  abstract name: string;
  protected logger: winston.Logger;
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(logger: winston.Logger) {
    this.logger = logger;
  }

  /* What a backend implements, and nothing else */

  /** Read one record, or null when nothing is kept under this key. */
  protected abstract load(key: string): Promise<StoredRecord | null>;
  /** Write one record, replacing whatever was there. */
  protected abstract save(key: string, record: StoredRecord): Promise<void>;
  /**
   * Read one record and write what `next` makes of it, unless another write
   * got in between: one attempt, which `update` repeats.
   *
   * `next` is given null for a key that holds nothing readable, and answers
   * null to leave what is there. The write must be conditional in the backend
   * itself: a check made here says nothing of another instance's write.
   *
   * @returns false when another write got in first, nothing being written
   */
  protected abstract tryUpdate(
    key: string,
    next: (current: StoredRecord | null) => StoredRecord | null
  ): Promise<boolean>;
  /** Drop one key. A key that is not there is not an error. */
  protected abstract drop(key: string): Promise<void>;
  /** Drop every expired record. Returns how many went. */
  abstract sweep(): Promise<number>;

  /**
   * Whether the backend answers, asked by the readiness probe; a backend
   * with a resource of its own asks it and throws when it does not answer.
   */
  health(): Promise<HealthStatus> {
    return Promise.resolve('ok');
  }

  /**
   * The key a backend actually sees, namespaced so two consumers cannot
   * collide.
   *
   * Joined on NUL, not on a colon: `('bcl', 'x:y')` and `('bcl:x', 'y')`
   * would otherwise be the same string, and one record would answer for
   * both. A consumer picks its namespace in code, so a colon in one is
   * unlikely — but for a store about to hold session state, holding by
   * construction beats holding by convention. `lib/ldapActions` moved its own
   * cache keys to NUL for the same reason.
   */
  protected static scoped(namespace: string, key: string): string {
    return `${namespace}\u0000${key}`;
  }

  /** The same pair, for a human reading a record. Never used to look one up. */
  protected static readable(scoped: string): string {
    return scoped.replace('\u0000', ':');
  }

  /**
   * `<deadline> <key>\n<value>`, for a backend that keeps a record as one
   * string: the deadline first, so a short read still has it, and the key
   * beside it so an operator can tell what a record is about.
   */
  protected static encodeRecord(key: string, record: StoredRecord): string {
    return `${record.deadline} ${Store.readable(key)}\n${record.value}`;
  }

  protected static decodeRecord(value: unknown): StoredRecord | null {
    const text = String(value);
    const cut = text.indexOf('\n');
    const head = cut < 0 ? text : text.slice(0, cut);
    const deadline = parseInt(head.split(' ')[0], 10);
    if (!Number.isFinite(deadline)) return null;
    return { deadline, value: cut < 0 ? '' : text.slice(cut + 1) };
  }

  /**
   * Reach whatever the backend keeps its records in. Every operation opens
   * on its own; calling this early only moves a failure to startup, where an
   * operator reads it, instead of the first request that needs the store.
   *
   * @throws UnusableBackend when retrying cannot help
   */
  async open(): Promise<void> {
    // Nothing to reach for a backend that shares the server's own resources.
  }

  /** Set by `close`: a backend opens nothing past it */
  protected closed = false;

  /** Stop sweeping and let go of any connection. */
  close(): Promise<void> {
    this.closed = true;
    this.stopSweeping();
    return Promise.resolve();
  }

  /**
   * The value kept under this key, or null.
   *
   * A record past its deadline is not one: it is answered as absent, whatever
   * the sweeper has or has not done. Consumers rely on this — a Back-Channel
   * Logout mark that outlives its session would keep out a person who has
   * since logged in again.
   *
   * `null` means "nothing is kept under this key", not "could not read": a
   * backend that cannot answer rejects, so a security read fails closed
   * rather than mistaking an outage for an absent record.
   */
  async get(namespace: string, key: string): Promise<string | null> {
    return (await this.getRecord(namespace, key))?.value ?? null;
  }

  /**
   * The record kept under this key, value and deadline, or null.
   *
   * What `get` answers, with the deadline beside the value for a consumer
   * that needs to know when the record was meant to end — a retention that
   * is a fixed span makes the deadline tell when it was written. The same
   * promises hold: a record past its deadline is answered as absent, and a
   * backend that cannot answer rejects instead of answering null.
   */
  async getRecord(
    namespace: string,
    key: string
  ): Promise<StoredRecord | null> {
    const scoped = Store.scoped(namespace, key);
    const record = await this.load(scoped);
    // Left for the sweeper: dropping it here could take the record another
    // request has just written in its place.
    return record && record.deadline > Date.now() ? record : null;
  }

  /** Keep `value` under this key until `deadline`, an epoch in milliseconds. */
  async set(
    namespace: string,
    key: string,
    value: string,
    deadline: number
  ): Promise<void> {
    await this.save(Store.scoped(namespace, key), { value, deadline });
  }

  /**
   * Replace the record under this key by what `merge` makes of it, with no
   * write of another instance lost in between, where `set` overwrites blindly.
   *
   * `merge` is given null when nothing is kept, a record past its deadline
   * included. It runs again on the new record whenever another write got in
   * first, so it must have no effect of its own.
   *
   * Rejects when the backend cannot answer, or when other writes keep getting
   * in first: the caller then knows nothing was kept.
   */
  async update(
    namespace: string,
    key: string,
    merge: (current: StoredRecord | null) => StoredRecord
  ): Promise<void> {
    const scoped = Store.scoped(namespace, key);
    const next = (kept: StoredRecord | null): StoredRecord | null => {
      const current = kept && kept.deadline > Date.now() ? kept : null;
      const record = merge(current);
      return current?.value === record.value &&
        current.deadline === record.deadline
        ? null
        : record;
    };
    await this.untilDone(() => this.tryUpdate(scoped, next));
  }

  /**
   * Repeat a conditional write until it goes through, `attempt` answering
   * false when another write got in first. The pauses are random, so writers
   * that met once do not meet again at each try.
   */
  protected async untilDone(attempt: () => Promise<boolean>): Promise<void> {
    for (let tries = 1; ; tries++) {
      if (await attempt()) return;
      if (tries === WRITE_TRIES)
        throw new Error(
          `${this.name}: cannot write a record: another write got in first ${tries} times`
        );
      const pause = Math.random() * Math.min(LONGEST_PAUSE, 2 ** tries);
      await new Promise(resolve => setTimeout(resolve, pause));
    }
  }

  /** Forget this key. */
  async delete(namespace: string, key: string): Promise<void> {
    await this.drop(Store.scoped(namespace, key));
  }

  /**
   * Run the sweeper every `seconds`, and once now.
   *
   * Unreferenced, so a server with nothing else to do still exits, and a
   * sweep that fails warns rather than taking the server with it: reads
   * enforce expiry anyway, so the cost of a failed sweep is storage.
   */
  startSweeping(seconds: number): void {
    if (this.sweeper || seconds <= 0) return;
    const run = (): void => {
      this.sweep()
        .then(n => {
          if (n > 0) this.logger.debug(`${this.name}: swept ${n} record(s)`);
        })
        .catch(err => {
          this.logger.warn(
            `${this.name}: sweep failed: ${err instanceof Error ? err.message : JSON.stringify(err)}`
          );
        });
    };
    this.sweeper = setInterval(run, seconds * 1000);
    this.sweeper.unref?.();
    run();
  }

  stopSweeping(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }
}
