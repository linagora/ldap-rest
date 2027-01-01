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
 * Every write names the values it replaces, and every delete asserts them
 * (RFC 4528), so none takes a record another instance has just written.
 *
 * @group Plugins
 */
import { createHash } from 'node:crypto';

import Store, { type StoredRecord } from '../../lib/storage/store.js';
import type { DM } from '../../bin/index.js';
import type { SearchResult } from '../../lib/ldapActions.js';

/**
 * What the directory answers when another write got in first: the value read
 * is gone (16), the new one is already there (20), or the entry went (32).
 */
const CONFLICTS = [16, 20, 32];
/** What it answers to a delete when the entry holds something else. */
const ASSERTION_FAILED = 122;
/** What it answers when it does not know the assertion control. */
const NO_ASSERTION = 12;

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
    const kept = await this.read(key);
    return kept && LdapStore.decodeRecord(kept);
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
   * modify, which the directory applies whole or refuses.
   *
   * @returns false when another write got in first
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
        { add: { description }, delete: { description: kept } },
        undefined,
        { expectedCodes: CONFLICTS }
      );
      return true;
    } catch (err) {
      const code = codeOf(err);
      if (code !== undefined && CONFLICTS.includes(code)) return false;
      throw err;
    }
  }

  /**
   * Delete an entry if it still holds the values read. The directory compares
   * them ignoring case and spaces, which takes no record for another: their
   * deadlines differ.
   *
   * @returns false when it holds something else
   */
  private async remove(dn: string, kept: string[]): Promise<boolean> {
    try {
      // As the server: the plugins' own storage, not the caller's data
      await this.server.ldap.system.delete(dn, undefined, {
        holding: { description: kept },
      });
    } catch (err) {
      if (codeOf(err) === ASSERTION_FAILED) return false;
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
    const record = next(kept && LdapStore.decodeRecord(kept));
    if (!record) return true;
    const description = LdapStore.encodeRecord(key, record);
    if (!kept) return this.create(key, description);
    if (!kept.length) {
      // No value to name, and two writers adding theirs would both succeed:
      // the entry, which this store did not write, makes way for a new one.
      await this.remove(this.dn(key), kept);
      return false;
    }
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
    const dn = this.dn(key);
    try {
      await this.untilDone(async () => {
        const kept = await this.read(key);
        const record = kept && LdapStore.decodeRecord(kept);
        // What no longer counts is left for the sweep
        if (!record || record.deadline <= Date.now()) return true;
        try {
          return await this.remove(dn, kept);
        } catch (err) {
          if (codeOf(err) !== NO_ASSERTION) throw err;
          // Expired instead of deleted, as a modify can name the values read
          const expired = { value: '', deadline: 0 };
          return this.swap(dn, kept, LdapStore.encodeRecord(key, expired));
        }
      });
    } catch (err) {
      this.logger.warn(
        `${this.name}: cannot drop a record, it may keep counting: ${errorText(err)}`
      );
    }
  }

  /** Set once the directory is known not to take a conditional delete. */
  private keepsExpired = false;

  async sweep(): Promise<number> {
    const now = Date.now();
    let gone = 0;
    const refusals: (number | undefined)[] = [];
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
      const record = LdapStore.decodeRecord(kept);
      // A record nothing can be read from goes too: it cannot expire on its
      // own and would sit there forever.
      if (record !== null && record.deadline > now) continue;
      try {
        if (await this.remove(String(entry.dn), kept)) gone++;
      } catch (err) {
        if (codeOf(err) === NO_ASSERTION) {
          if (!this.keepsExpired)
            this.logger.warn(
              `${this.name}: the directory does not support the assertion ` +
                'control (1.3.6.1.1.12), so expired records are not deleted ' +
                'and accumulate'
            );
          this.keepsExpired = true;
          break;
        }
        refusals.push(codeOf(err));
      }
    }
    // The code only: the error names the entry, and the record a person
    if (refusals.length)
      this.logger.warn(
        `${this.name}: ${refusals.length} expired record(s) not deleted, LDAP ` +
          `code ${[...new Set(refusals)].map(code => code ?? 'unknown').join(', ')}`
      );
    return gone;
  }
}
