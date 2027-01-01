/**
 * @module plugins/storage/ldap
 *
 * A keyed store kept in the directory itself.
 *
 * One entry per record, under a branch of its own, in the shape
 * `Apache::Session::Browseable::LDAP` uses for the same job: an
 * `applicationProcess` whose `cn` identifies the record and whose
 * `description` carries its content.
 *
 * The key is hashed into the `cn` — a key is an opaque string of no bounded
 * length, and a DN cannot carry one unescaped — and kept verbatim in
 * `description` beside the deadline, so an operator reading the branch can
 * tell what a record is about.
 *
 * Every write names the value it replaces, so none is lost between instances.
 * A delete cannot name one. So an expired record is first replaced by a mark,
 * and only the instance that wrote the mark deletes the entry: no other write
 * touches a marked entry, each waits for it to go.
 *
 * @group Plugins
 */
import { createHash, randomUUID } from 'node:crypto';

import Store, { type StoredRecord } from '../../lib/storage/store.js';
import type { DM } from '../../bin/index.js';
import type { SearchResult } from '../../lib/ldapActions.js';

/** The value given to an entry holding none, so the next write can name it. */
const EMPTY = '0 empty';
/** The mark of an entry about to be deleted: when, and by whose delete. */
const DOOMED = /^0 doomed (\d+) /;
/** How long a mark holds, in milliseconds: past it, its writer has died. */
const DOOMED_FOR = 60_000;
/**
 * What the directory answers when another write got in first: the value read
 * is gone (16), the new one is already there (20), or the entry went (32).
 */
const CONFLICTS = [16, 20, 32];

const codeOf = (err: unknown): number | undefined =>
  (err as { code?: number })?.code;

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : JSON.stringify(err);

export default class LdapStore extends Store {
  name = 'storage/ldap';
  private server: DM;
  private base: string;
  private objectClass: string;

  constructor(server: DM, base: string, objectClass: string) {
    super(server.logger);
    this.server = server;
    this.base = base;
    this.objectClass = objectClass;
  }

  private dn(key: string): string {
    return `cn=${createHash('sha256').update(key).digest('hex')},${this.base}`;
  }

  protected async load(key: string): Promise<StoredRecord | null> {
    return LdapStore.decode(await this.read(key));
  }

  /** The record among the values of an entry; a mark reads as expired. */
  private static decode(kept: string[] | null): StoredRecord | null {
    const values = kept?.filter(value => value !== EMPTY);
    return values?.length ? LdapStore.decodeRecord(values) : null;
  }

  /** Whether another instance is about to delete the entry. */
  private static doomed(kept: string[]): boolean {
    return kept.some(value => {
      const since = DOOMED.exec(value)?.[1];
      return since !== undefined && Date.now() - Number(since) < DOOMED_FOR;
    });
  }

  private static values(description: unknown): string[] {
    return [description ?? []].flat().map(String);
  }

  /** The `description` of the entry as it stands, or null without an entry. */
  private async read(key: string): Promise<string[] | null> {
    try {
      // As the server: the plugins' own storage, not the caller's data
      const res = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['description'] },
        this.dn(key)
      )) as SearchResult;
      const entry = res.searchEntries?.[0];
      return entry ? LdapStore.values(entry.description) : null;
    } catch (err) {
      // 32 is noSuchObject, the ordinary "absent" outcome. Read the code and
      // not the sentence: the sentence is one this repository writes about
      // itself. Any other error is a read that failed, not an absent record:
      // rethrow, so a security read fails closed.
      if (codeOf(err) === 32) return null;
      this.logger.warn(`${this.name}: cannot read a record: ${errorText(err)}`);
      throw err;
    }
  }

  /** Add the entry. Returns false when it is already there. */
  private async create(key: string, description: string): Promise<boolean> {
    const dn = this.dn(key);
    try {
      // As the server: the plugins' own storage, not the caller's data
      await this.server.ldap.system.add(dn, {
        objectClass: ['top', this.objectClass],
        cn: dn.slice(3, dn.indexOf(',')),
        description,
      });
      return true;
    } catch (err) {
      // 68 is entryAlreadyExists, recognised by its code
      if (codeOf(err) === 68) return false;
      throw err;
    }
  }

  /**
   * Replace the values read by another: they are deleted by name in the same
   * modify, which the directory applies whole or refuses. An entry holding
   * none is given `EMPTY` first, for the next try to name: two writers adding
   * their own value would both succeed.
   *
   * @returns false when another write got in first, or the entry was empty
   */
  private async swap(
    dn: string,
    kept: string[],
    description: string
  ): Promise<boolean> {
    try {
      // As the server: the plugins' own storage, not the caller's data
      await this.server.ldap.system.modify(
        dn,
        kept.length
          ? { add: { description }, delete: { description: kept } }
          : { add: { description: EMPTY } },
        undefined,
        { expectedCodes: CONFLICTS }
      );
      return kept.length > 0;
    } catch (err) {
      const code = codeOf(err);
      if (code !== undefined && CONFLICTS.includes(code)) return false;
      throw err;
    }
  }

  /**
   * Delete an entry holding the values read, and nothing else.
   *
   * @returns false when another write got in first, or the entry was empty
   */
  private async reclaim(dn: string, kept: string[]): Promise<boolean> {
    const since = Date.now();
    if (!(await this.swap(dn, kept, `0 doomed ${since} ${randomUUID()}`)))
      return false;
    // Too late to delete before the mark stops holding: a later sweep will
    if (Date.now() - since > DOOMED_FOR / 2) return false;
    try {
      // As the server: the plugins' own storage, not the caller's data
      await this.server.ldap.system.delete(dn);
    } catch (err) {
      if (codeOf(err) !== 32) throw err;
    }
    return true;
  }

  protected async save(key: string, record: StoredRecord): Promise<void> {
    try {
      // A record written twice is ordinary: the later one wins.
      if (!(await this.create(key, LdapStore.encodeRecord(key, record))))
        await this.untilDone(() => this.tryWrite(key, () => record));
    } catch (err) {
      // Raised, so the caller knows nothing was kept
      this.logger.warn(
        `${this.name}: cannot write a record: ${errorText(err)}`
      );
      throw err;
    }
  }

  protected async tryUpdate(
    key: string,
    next: (current: StoredRecord | null) => StoredRecord | null
  ): Promise<boolean> {
    try {
      return await this.tryWrite(key, next);
    } catch (err) {
      this.logger.warn(
        `${this.name}: cannot write a record: ${errorText(err)}`
      );
      throw err;
    }
  }

  private async tryWrite(
    key: string,
    next: (current: StoredRecord | null) => StoredRecord | null
  ): Promise<boolean> {
    const kept = await this.read(key);
    if (kept && LdapStore.doomed(kept)) return false;
    const current = LdapStore.decode(kept);
    const record = next(current);
    if (!record) return true;
    const description = LdapStore.encodeRecord(key, record);
    if (!kept) return this.create(key, description);
    if (kept.length === 1 && kept[0] === description) return true;
    // The directory ignores case and repeated spaces when it compares two
    // values, and refuses to add one equal to the value it replaces: the
    // deadline, a millisecond later, tells them apart.
    const folded = (value: string): string =>
      value.toLowerCase().replace(/\s+/g, ' ').trim();
    return this.swap(
      this.dn(key),
      kept,
      kept.some(value => folded(value) === folded(description))
        ? LdapStore.encodeRecord(key, {
            ...record,
            deadline: record.deadline + 1,
          })
        : description
    );
  }

  protected async drop(key: string): Promise<void> {
    try {
      await this.untilDone(async () => {
        const kept = await this.read(key);
        if (!kept || LdapStore.doomed(kept)) return true;
        return this.reclaim(this.dn(key), kept);
      });
    } catch (err) {
      this.logger.warn(
        `${this.name}: cannot drop a record, it may keep counting: ${errorText(err)}`
      );
    }
  }

  async sweep(): Promise<number> {
    const now = Date.now();
    let gone = 0;
    // As the server: the plugins' own storage, not the caller's data
    const res = (await this.server.ldap.system.search(
      {
        paged: false,
        scope: 'one',
        filter: `(objectClass=${this.objectClass})`,
        attributes: ['description'],
      },
      this.base
    )) as SearchResult;
    for (const entry of res.searchEntries || []) {
      const kept = LdapStore.values(entry.description);
      const record = LdapStore.decode(kept);
      // A record nothing can be read from goes too: it cannot expire on its
      // own and would sit there forever.
      if (record !== null && record.deadline > now) continue;
      if (LdapStore.doomed(kept)) continue;
      if (await this.reclaim(String(entry.dn), kept).catch(() => false)) gone++;
    }
    return gone;
  }
}
