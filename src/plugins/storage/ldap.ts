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
 * @group Plugins
 */
import { createHash } from 'node:crypto';

import Store, { type StoredRecord } from '../../lib/storage/store.js';
import type { DM } from '../../bin/index.js';
import type { AttributesList, SearchResult } from '../../lib/ldapActions.js';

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

  private entry(dn: string, description: string): AttributesList {
    return {
      objectClass: ['top', this.objectClass],
      cn: dn.slice(3, dn.indexOf(',')),
      description,
    };
  }

  protected async load(key: string): Promise<StoredRecord | null> {
    const kept = await this.read(key);
    return kept && LdapStore.decodeRecord(kept);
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
      return entry ? [entry.description ?? []].flat().map(String) : null;
    } catch (err) {
      // 32 is noSuchObject, the ordinary "absent" outcome. Read the code and
      // not the sentence: the sentence is one this repository writes about
      // itself. Any other error is a read that failed, not an absent record:
      // rethrow, so a security read fails closed.
      if ((err as { code?: number })?.code === 32) return null;
      this.logger.warn(`${this.name}: cannot read a record: ${errorText(err)}`);
      throw err;
    }
  }

  protected async save(key: string, record: StoredRecord): Promise<void> {
    const dn = this.dn(key);
    const description = LdapStore.encodeRecord(key, record);
    try {
      // As the server: the plugins' own storage, not the caller's data
      await this.server.ldap.system.add(dn, this.entry(dn, description));
    } catch (err) {
      // 68 is entryAlreadyExists, the ordinary case when a record is written
      // twice: the later one wins. Anything else is a write that did not
      // happen, and is raised so the caller knows nothing was kept.
      if ((err as { code?: number })?.code !== 68) {
        this.logger.warn(
          `${this.name}: cannot write a record: ${errorText(err)}`
        );
        throw err;
      }
      // As the server: the plugins' own storage, not the caller's data
      await this.server.ldap.system.modify(dn, { replace: { description } });
    }
  }

  /**
   * The value read is deleted by name in the same modify that adds the new
   * one: the directory applies both or neither, and refuses them once another
   * write has replaced that value.
   */
  protected async tryUpdate(
    key: string,
    next: (current: StoredRecord | null) => StoredRecord | null
  ): Promise<boolean> {
    const dn = this.dn(key);
    const kept = await this.read(key);
    const record = next(kept && LdapStore.decodeRecord(kept));
    if (!record) return true;
    const description = LdapStore.encodeRecord(key, record);
    try {
      if (kept)
        // As the server: the plugins' own storage, not the caller's data
        await this.server.ldap.system.modify(dn, {
          add: { description },
          ...(kept.length ? { delete: { description: kept } } : {}),
        });
      // As the server: the plugins' own storage, not the caller's data
      else await this.server.ldap.system.add(dn, this.entry(dn, description));
      return true;
    } catch (err) {
      // Another write got in first: the value read is gone (16), the new one
      // is already there (20), the entry went (32) or came (68).
      const code = (err as { code?: number })?.code;
      if (code !== undefined && (kept ? [16, 20, 32] : [68]).includes(code))
        return false;
      this.logger.warn(
        `${this.name}: cannot write a record: ${errorText(err)}`
      );
      throw err;
    }
  }

  protected async drop(key: string): Promise<void> {
    // As the server: the plugins' own storage, not the caller's data
    await this.server.ldap.system
      .delete(this.dn(key))
      .catch((err: { code?: number }) => {
        if (err?.code !== 32)
          this.logger.warn(
            `${this.name}: cannot drop a record, it keeps counting: ${errorText(err)}`
          );
      });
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
      const record = LdapStore.decodeRecord(entry.description);
      // A record nothing can be read from goes too: it cannot expire on its
      // own and would sit there forever.
      if (record !== null && record.deadline > now) continue;
      // As the server: the plugins' own storage, not the caller's data
      await this.server.ldap.system
        .delete(String(entry.dn))
        .catch(() => undefined);
      gone++;
    }
    return gone;
  }
}
