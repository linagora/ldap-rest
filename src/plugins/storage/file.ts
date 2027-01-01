/**
 * @module plugins/storage/file
 *
 * A keyed store kept as files, one per record.
 *
 * For a deployment with no database and no shared cache to lean on. It
 * survives a restart, which is the property that matters: a record a restart
 * forgets is a decision someone made that no longer holds.
 *
 * The key is hashed into the file name — a key is an opaque string and a path
 * component cannot hold one unescaped — and kept verbatim in the file beside
 * the deadline, so an operator reading the directory can tell what a record
 * is about.
 *
 * Writes go to a temporary file and are renamed into place: a reader must
 * never meet a half-written record and read no deadline from it, which would
 * make a live record look expired.
 *
 * @group Plugins
 */
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { join } from 'node:path';

import type winston from 'winston';

import Store, { type StoredRecord } from '../../lib/storage/store.js';
import type { HealthStatus } from '../../lib/health.js';

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : JSON.stringify(err);

export default class FileStore extends Store {
  name = 'storage/file';
  private dir: string;
  /** How long a temporary file must sit before it counts as abandoned. */
  private abandonedAfter: number;

  constructor(
    logger: winston.Logger,
    dir: string,
    abandonedAfterSeconds: number
  ) {
    super(logger);
    this.dir = dir;
    // A write in flight is a matter of milliseconds; the sweep interval is
    // the safest yardstick available, and never less than a minute.
    this.abandonedAfter = Math.max(abandonedAfterSeconds, 60) * 1000;
  }

  /** The directory is created on demand, readable by this user alone. */
  async ready(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  async open(): Promise<void> {
    await this.ready();
  }

  /** A directory this user may write a record in: entered and written */
  async health(): Promise<HealthStatus> {
    if (!(await fs.stat(this.dir)).isDirectory())
      throw new Error(`${this.dir} is not a directory`);
    await fs.access(this.dir, constants.W_OK | constants.X_OK);
    return 'ok';
  }

  private path(key: string): string {
    return join(this.dir, createHash('sha256').update(key).digest('hex'));
  }

  /** `<deadline> <key>\n<value>` — the deadline first, so a short read still has it. */
  private static encode(key: string, record: StoredRecord): string {
    return `${record.deadline} ${FileStore.readable(key)}\n${record.value}\n`;
  }

  private static decode(text: string): StoredRecord | null {
    const cut = text.indexOf('\n');
    if (cut < 0) return null;
    const deadline = parseInt(text.slice(0, cut).split(' ')[0], 10);
    if (!Number.isFinite(deadline)) return null;
    return { deadline, value: text.slice(cut + 1).replace(/\n$/, '') };
  }

  protected async load(key: string): Promise<StoredRecord | null> {
    try {
      return FileStore.decode(await fs.readFile(this.path(key), 'utf8'));
    } catch (err) {
      // ENOENT is the ordinary "absent" outcome. Anything else means the
      // store could not be consulted, a different answer wearing the same
      // face: rethrow, so a security read fails closed.
      if ((err as { code?: string })?.code === 'ENOENT') return null;
      this.logger.warn(`${this.name}: cannot read a record: ${errorText(err)}`);
      throw err;
    }
  }

  /** The last operation queued on each file being written. */
  private queues = new Map<string, Promise<unknown>>();

  /**
   * Run `work` once what was queued on this file is over, so an update or the
   * sweep reads and writes with no write in between. Within this process,
   * which is what this backend is for: a directory is not shared between
   * instances.
   */
  private alone<T>(file: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(file) ?? Promise.resolve()).then(work);
    const over = run
      .catch(() => undefined)
      .then(() => {
        if (this.queues.get(file) === over) this.queues.delete(file);
      });
    this.queues.set(file, over);
    return run;
  }

  protected save(key: string, record: StoredRecord): Promise<void> {
    return this.alone(this.path(key), () => this.write(key, record));
  }

  protected tryUpdate(
    key: string,
    next: (current: StoredRecord | null) => StoredRecord | null
  ): Promise<boolean> {
    return this.alone(this.path(key), async () => {
      const record = next(await this.load(key));
      if (record) await this.write(key, record);
      return true;
    });
  }

  private async write(key: string, record: StoredRecord): Promise<void> {
    await this.ready();
    const target = this.path(key);
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      await fs.writeFile(tmp, FileStore.encode(key, record), { mode: 0o600 });
      await fs.rename(tmp, target);
    } catch (err) {
      // Raised, so the caller knows nothing was kept — but a lost record
      // deserves a line of its own, not only whatever the caller does next.
      this.logger.warn(
        `${this.name}: cannot write a record: ${errorText(err)}`
      );
      await fs.unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  protected drop(key: string): Promise<void> {
    return this.alone(this.path(key), () => this.remove(key));
  }

  private async remove(key: string): Promise<void> {
    await fs.unlink(this.path(key)).catch((err: { code?: string }) => {
      // Not there is the ordinary outcome; anything else leaves a record
      // standing that its owner believes gone.
      if (err?.code !== 'ENOENT')
        this.logger.warn(
          `${this.name}: cannot drop a record, it keeps counting: ${errorText(err)}`
        );
    });
  }

  async sweep(): Promise<number> {
    const now = Date.now();
    let gone = 0;
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch {
      return 0;
    }
    for (const name of names) {
      const file = join(this.dir, name);
      if (name.endsWith('.tmp')) {
        // A write between its temporary file and its rename, possibly in
        // another process sharing the directory. Taking it now would make
        // that rename fail and lose the record it was writing, so only the
        // ones old enough to be nobody's are swept.
        const age = await fs
          .stat(file)
          .then(st => now - st.mtimeMs)
          .catch(() => 0);
        if (age > this.abandonedAfter) {
          await fs.unlink(file).catch(() => undefined);
          gone++;
        }
        continue;
      }
      if (await this.alone(file, () => this.reclaim(file, now))) gone++;
    }
    return gone;
  }

  /** Remove the record in this file if it expired. Returns whether it did. */
  private async reclaim(file: string, now: number): Promise<boolean> {
    let record: StoredRecord | null;
    try {
      record = FileStore.decode(await fs.readFile(file, 'utf8'));
    } catch {
      return false;
    }
    // A record nothing can be read from goes too: it cannot expire on its
    // own and would sit there forever.
    if (record !== null && record.deadline > now) return false;
    await fs.unlink(file).catch(() => undefined);
    return true;
  }
}
