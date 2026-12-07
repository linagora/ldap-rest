/**
 * @module core/trash
 * Intercepts deletes on a watched branch and moves the entry to the trash
 * instead, recording when and from where. Before the move it captures the
 * links other entries held to it, so a restore can put them back, and it
 * purges entries past their retention. See docs/usage/plugins/ldap/trash.md.
 *
 * @author Xavier Guimard <xguimard@linagora.com>
 */

import type { Entry } from 'ldapts';
import type { Request } from 'express';

import DmPlugin, { type Role } from '../../abstract/plugin.js';
import { roleAttribute, type Schema } from '../../config/schema.js';
import type { Hooks } from '../../hooks.js';
import type { SearchResult } from '../../lib/ldapActions.js';
import { BadRequestError } from '../../lib/errors.js';
import { changeContext } from '../../lib/changeContext.js';
import {
  escapeLdapFilter,
  isDnInBranch,
  normalizeDn,
  organizationLink,
  parseDirectoryDate,
  parseDn,
} from '../../lib/utils.js';
import type Store from '../../lib/storage/store.js';
import {
  TRASH_SNAPSHOT_NAMESPACE,
  type TrashReference,
  type TrashSnapshot,
  encodeSnapshot,
  encodeTrashMetadata,
  parseTrashMetadata,
} from '../../lib/trashSnapshot.js';
import type Storage from '../storage.js';
import { readOptions } from '../../config/options.js';
import { linid1Options } from '../auth/auth.options.js';

import { trashOptions } from './ldap.options.js';

class TrashPlugin extends DmPlugin {
  static optionDefinitions = trashOptions;

  name = 'trash';
  roles: Role[] = ['consistency'] as const;

  private watchedBases: string[] = [];
  private trashBase: string = '';
  private addMetadata: boolean = true;
  private autoCreateTrash: boolean = true;
  private trashInitialized: boolean = false;
  private retentionMs: number = 30 * 86400_000;
  private purgeIntervalSeconds: number = 3600;
  private purgeTimer?: ReturnType<typeof setInterval>;
  private storage: Storage | null = null;

  constructor(dm: typeof DmPlugin.prototype.server) {
    super(dm);

    // Parse configuration
    const settings = this.options(trashOptions);
    this.trashBase = settings.trash_base;

    const watchedBases = settings.trash_watched_bases;
    if (typeof watchedBases === 'string' && watchedBases) {
      // A DN holds commas: bases are separated by `;`
      this.watchedBases = watchedBases
        .split(';')
        .map((base: string) => base.trim())
        .filter((base: string) => base.length > 0);
    }
    const ldapBase = this.config.ldap_base;
    if (ldapBase) {
      const suffix = parseDn(normalizeDn(ldapBase));
      // Compared RDN by RDN: as a substring, `dc=com` is also in `dc=company`
      const holdsBase = (rdns: string[]): boolean =>
        rdns.some((_, i) => suffix.every((rdn, j) => rdns[i + j] === rdn));
      for (const base of this.watchedBases) {
        // Full DNs joined by commas still end with the base: it shows again
        // above it
        if (
          !isDnInBranch(base, ldapBase) ||
          holdsBase(parseDn(normalizeDn(base)).slice(0, -suffix.length))
        )
          this.logger.warn(
            `Trash watched base "${base}" is not one DN under ${ldapBase}: ` +
              `--trash-watched-bases takes full DNs separated by ";", and ` +
              `as written the trash may catch nothing under it`
          );
      }
    }

    this.addMetadata = settings.trash_add_metadata !== 'false';
    this.autoCreateTrash = settings.trash_auto_create !== 'false';
    this.retentionMs = settings.trash_retention_days * 86400_000;
    this.purgeIntervalSeconds = settings.trash_purge_interval;

    this.logger.info(
      `Trash plugin initialized: base=${this.trashBase}, watched=${this.watchedBases.join(';')}, metadata=${this.addMetadata}`
    );
  }

  /** The retention after which a trashed entry is purged, in milliseconds. */
  get retention(): number {
    return this.retentionMs;
  }

  init(): void {
    this.startPurging();
  }

  close(): void {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    this.purgeTimer = undefined;
  }

  /**
   * Check if a DN is in a watched branch
   */
  private isWatched(dn: string): boolean {
    // NEVER intercept deletes from trash itself (prevent infinite loop)
    if (isDnInBranch(dn, this.trashBase)) {
      return false;
    }

    if (this.watchedBases.length === 0) {
      // If no watched bases configured, watch everything except trash
      return true;
    }

    return this.watchedBases.some(base => isDnInBranch(dn, base));
  }

  /**
   * Extract RDN from DN (e.g., "uid=john" from "uid=john,ou=users,dc=example,dc=com")
   */
  private extractRDN(dn: string): string {
    const parts = dn.split(',');
    return parts[0];
  }

  /**
   * Build trash DN from original DN
   * uid=john,ou=users,dc=example,dc=com -> uid=john,ou=trash,dc=example,dc=com
   */
  private buildTrashDN(dn: string): string {
    const rdn = this.extractRDN(dn);
    return `${rdn},${this.trashBase}`;
  }

  /**
   * Ensure trash branch exists in LDAP
   */
  private async ensureTrashExists(): Promise<void> {
    if (this.trashInitialized) return;

    if (!this.autoCreateTrash) {
      this.trashInitialized = true;
      return;
    }

    try {
      // As the server: the trash branch is the server's, whoever's delete needs it
      const result = (await this.server.ldap.system.search(
        { paged: false },
        this.trashBase
      )) as SearchResult;

      if (result.searchEntries.length > 0) {
        this.logger.debug(`Trash branch ${this.trashBase} already exists`);
        this.trashInitialized = true;
        return;
      }
    } catch {
      // Branch doesn't exist, try to create it
      this.logger.info(`Creating trash branch ${this.trashBase}`);
    }

    try {
      const rdn = this.extractRDN(this.trashBase);
      const ouName = rdn.split('=')[1];

      // As the server: the trash branch is the server's, whoever's delete needs it
      await this.server.ldap.system.add(this.trashBase, {
        objectClass: ['top', 'organizationalUnit'],
        ou: ouName,
        description: 'LDAP Trash - Deleted entries are moved here',
      });

      this.logger.info(`Trash branch ${this.trashBase} created successfully`);
      this.trashInitialized = true;
    } catch (error) {
      this.logger.error(
        `Failed to create trash branch ${this.trashBase}: ${String(error)}`
      );
      throw new Error(
        `Trash plugin: Unable to create trash branch ${this.trashBase}. Please create it manually or set DM_TRASH_AUTO_CREATE=false`
      );
    }
  }

  /**
   * Remove old entry from trash if it exists (to allow overwrite)
   */
  private async removeOldTrashEntry(trashDn: string): Promise<void> {
    try {
      // As the server: the trash is the server's; the delete moving an entry there was judged
      const result = (await this.server.ldap.system.search(
        { paged: false },
        trashDn
      )) as SearchResult;

      if (result.searchEntries.length > 0) {
        this.logger.info(
          `Removing old trash entry ${trashDn} before overwrite`
        );
        // As the server: the trash is the server's; the delete moving an entry there was judged
        await this.server.ldap.system.delete(trashDn);
        this.logger.debug(`Old trash entry ${trashDn} deleted`);
        // Its snapshot shares the trash DN as key: drop it so the slot never
        // keeps a snapshot describing an entry that is no longer there
        const store = this.snapshotStore();
        if (store)
          await store
            .delete(TRASH_SNAPSHOT_NAMESPACE, normalizeDn(trashDn))
            .catch(() => undefined);
      }
    } catch (error) {
      // Entry doesn't exist, that's fine
      this.logger.debug(
        `No old trash entry to remove at ${trashDn}: ${String(error)}`
      );
    }
  }

  /**
   * Add metadata to trash entry (deletedAt, originalDN)
   */
  private async addMetadataToTrash(
    trashDn: string,
    originalDn: string
  ): Promise<void> {
    if (!this.addMetadata) return;

    try {
      const metadata = encodeTrashMetadata(originalDn, new Date());

      // As the server: the trash is the server's; the delete moving an entry there was judged
      await this.server.ldap.system.modify(trashDn, {
        replace: {
          description: metadata,
        },
      });

      this.logger.debug(`Metadata added to ${trashDn}`);
    } catch (error) {
      this.logger.warn(
        `Failed to add metadata to ${trashDn}: ${String(error)}. Entry moved to trash but without metadata.`
      );
      // Don't throw - metadata is optional
    }
  }

  /** The storage plugin's store, or null when none is loaded. */
  private snapshotStore(): Store | null {
    this.storage ??= this.requirePlugin<Storage>('storage');
    return this.storage ? this.storage.store : null;
  }

  /** The member and owner attributes of the loaded group schema. */
  private groupAttributes(): { members: string; owners: string } {
    const groups = this.server.loadedPlugins['ldapGroups'] as
      { schema?: Schema } | undefined;
    return {
      members: roleAttribute(groups?.schema, 'members') || 'member',
      owners: roleAttribute(groups?.schema, 'owners') || 'owner',
    };
  }

  /**
   * The entries that name `dn` by value — groups it belongs to or owns,
   * organizations it administers — so a restore can put those links back.
   */
  private async referencesTo(dn: string): Promise<TrashReference[]> {
    const escaped = escapeLdapFilter(dn);
    const groupBase = this.config.ldap_group_base;
    const orgBase = this.config.ldap_top_organization || this.config.ldap_base;
    const { members, owners } = this.groupAttributes();
    // readOptions, not this.config nor this.options (which only takes this
    // plugin's own definitions): it applies authzLinid1's declared names and
    // defaults the same way that plugin reads them
    const linid1 = readOptions(linid1Options, this.config);
    const adminAttr = linid1.authz_local_admin_attribute;
    const delegationAttr = linid1.authz_group_admin_attribute;
    const lookups: { base?: string; attribute: string }[] = [
      { base: groupBase, attribute: members },
      { base: groupBase, attribute: owners },
      { base: orgBase, attribute: adminAttr },
    ];
    if (delegationAttr)
      lookups.push({ base: groupBase, attribute: delegationAttr });

    const references: TrashReference[] = [];
    const seen = new Set<string>();
    for (const { base, attribute } of lookups) {
      if (!base) continue;
      try {
        // As the server: a restore must find every link the entry had,
        // wherever it is kept and whoever may read it
        const result = (await this.server.ldap.system.search(
          {
            paged: false,
            scope: 'sub',
            filter: `(${attribute}=${escaped})`,
            attributes: ['dn'],
          },
          base
        )) as SearchResult;
        for (const entry of result.searchEntries ?? []) {
          const key = `${normalizeDn(String(entry.dn))}\u0000${attribute.toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          references.push({ dn: String(entry.dn), attribute });
        }
      } catch (error) {
        this.logger.debug(
          `Trash: could not read ${attribute} references of ${dn}: ${String(error)}`
        );
      }
    }
    return references;
  }

  /** The organization an entry is attached to, from its link attribute. */
  private async organizationOf(dn: string): Promise<string | undefined> {
    const linkAttr = this.config.ldap_organization_link_attribute;
    if (!linkAttr) return undefined;
    try {
      // As the server: the entry's own organization, to scope a later restore
      const result = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: [linkAttr] },
        dn
      )) as SearchResult;
      return organizationLink(result.searchEntries?.[0]?.[linkAttr]);
    } catch {
      return undefined;
    }
  }

  /**
   * Record, in the storage plugin, what a restore of `originalDn` needs: its
   * organization and the links other entries held to it. Storage is optional:
   * without it the entry is still trashed, but its memberships cannot be put
   * back, so the loss is logged rather than hidden.
   */
  private async captureSnapshot(
    originalDn: string,
    trashDn: string,
    req?: Request
  ): Promise<TrashSnapshot | null> {
    const store = this.snapshotStore();
    if (!store) return null;
    try {
      const context = changeContext(req);
      const references = await this.referencesTo(originalDn);
      const organization = await this.organizationOf(originalDn);
      return {
        originalDn,
        trashDn,
        deletedAt: new Date().toISOString(),
        ...(context.actor ? { deletedBy: context.actor } : {}),
        ...(organization ? { organization } : {}),
        references,
      };
    } catch (error) {
      this.logger.warn(
        `Trash: could not read the restore references of ${originalDn}: ${String(error)}`
      );
      return null;
    }
  }

  /**
   * Persist a snapshot gathered before the move, once the move has succeeded:
   * a snapshot is never left describing an entry that failed to reach the
   * trash.
   */
  private async persistSnapshot(snapshot: TrashSnapshot): Promise<void> {
    const store = this.snapshotStore();
    if (!store) return;
    try {
      await store.set(
        TRASH_SNAPSHOT_NAMESPACE,
        normalizeDn(snapshot.trashDn),
        encodeSnapshot(snapshot),
        this.snapshotDeadline()
      );
    } catch (error) {
      this.logger.warn(
        `Trash: could not record a restore snapshot for ${snapshot.originalDn}: ${String(error)}`
      );
    }
  }

  /**
   * When a restore snapshot must stop being kept. A snapshot has to outlive
   * the entry it describes, or a restore of a still-present entry would lose
   * its memberships. The entry is removed by the purge, not by the snapshot's
   * own deadline — so the deadline trails the purge: when the purge is off the
   * entry lives until an explicit delete (which drops the snapshot), and the
   * snapshot must not expire on its own meanwhile; when it is on, the entry is
   * removed around the retention, plus up to one purge interval, and the purge
   * drops the snapshot with it.
   */
  private snapshotDeadline(): number {
    if (this.purgeIntervalSeconds <= 0)
      return Date.now() + 100 * 365 * 86400_000;
    return (
      Date.now() +
      this.retentionMs +
      this.purgeIntervalSeconds * 1000 +
      86400_000
    );
  }

  /** Start the periodic purge of entries past the retention. */
  private startPurging(): void {
    if (this.purgeTimer || this.purgeIntervalSeconds <= 0 || !this.trashBase)
      return;
    const run = (): void => {
      this.purgeExpired().catch(error =>
        this.logger.warn(`Trash: purge failed: ${String(error)}`)
      );
    };
    this.purgeTimer = setInterval(run, this.purgeIntervalSeconds * 1000);
    // Unreferenced, so the server still exits with nothing else to do
    this.purgeTimer.unref?.();
    // Off the init call stack: the first pass runs once registration settled
    setTimeout(run, 0).unref?.();
  }

  /** The deletion time the metadata records, or undefined when unreadable. */
  private deletedAtOf(entry: Entry): Date | undefined {
    const value = entry.description;
    const text = Array.isArray(value)
      ? String(value[0])
      : value
        ? String(value)
        : '';
    const parsed = parseTrashMetadata(text);
    if (!parsed) return undefined;
    return parseDirectoryDate(parsed.deletedAt) ?? undefined;
  }

  /** Delete trashed entries whose deletion is older than the retention. */
  async purgeExpired(): Promise<void> {
    if (!this.trashBase) return;
    const cutoff = Date.now() - this.retentionMs;
    let result: SearchResult;
    try {
      // As the server: the trash is the server's, and nobody's branch
      result = (await this.server.ldap.system.search(
        { paged: false, scope: 'one', attributes: ['description'] },
        this.trashBase
      )) as SearchResult;
    } catch (error) {
      this.logger.debug(
        `Trash: could not list ${this.trashBase} to purge: ${String(error)}`
      );
      return;
    }
    const store = this.snapshotStore();
    for (const entry of result.searchEntries ?? []) {
      const deletedAt = this.deletedAtOf(entry);
      // An entry whose age cannot be read is left alone rather than purged
      if (deletedAt === undefined || deletedAt.getTime() > cutoff) continue;
      const dn = String(entry.dn);
      try {
        // As the server: a purge is the retention firing, not a caller's delete
        await this.server.ldap.system.delete(dn);
        if (store)
          await store
            .delete(TRASH_SNAPSHOT_NAMESPACE, normalizeDn(dn))
            .catch(() => undefined);
        this.logger.info(`Trash: purged ${dn} past its retention`);
      } catch (error) {
        this.logger.warn(`Trash: could not purge ${dn}: ${String(error)}`);
      }
    }
  }

  hooks: Hooks = {
    /**
     * Intercept LDAP delete operations and move to trash instead
     * This is a chained hook that receives a DN or array of DNs
     * and can modify or filter them before deletion
     */
    ldapdeleterequest: async ([dn, req]: [string | string[], Request?]) => {
      // Convert to array for easier processing
      const dnsToProcess = Array.isArray(dn) ? dn : [dn];
      const dnsToDelete: string[] = [];

      for (const currentDn of dnsToProcess) {
        // Check if this DN is in a watched branch
        if (!this.isWatched(currentDn)) {
          this.logger.debug(
            `Trash plugin: ${currentDn} not in watched branches, allowing native delete`
          );
          dnsToDelete.push(currentDn); // Allow native delete
          continue;
        }

        this.logger.info(`Trash plugin: Intercepting delete of ${currentDn}`);

        // Ensure trash branch exists
        await this.ensureTrashExists();

        // Build trash DN
        const trashDn = this.buildTrashDN(currentDn);

        // Remove old trash entry if exists (overwrite)
        await this.removeOldTrashEntry(trashDn);

        // Before the move: the group and organization plugins strip every
        // reference to the entry once it is moved, so this is the last moment
        // its memberships can be read for a later restore.
        const snapshot = await this.captureSnapshot(currentDn, trashDn, req);

        try {
          // Use LDAP move to atomically move entry to trash
          this.logger.debug(
            `Moving ${currentDn} to ${trashDn} using LDAP move (atomic)`
          );

          // The delete was judged; the move into the trash is the server's
          // eslint-disable-next-line no-restricted-syntax
          await this.server.ldap.move(currentDn, trashDn, req);

          this.logger.info(`Entry ${currentDn} moved to trash at ${trashDn}`);

          // Only once the entry is in the trash: a snapshot must never outlive
          // a move that failed.
          if (snapshot) await this.persistSnapshot(snapshot);

          // Add metadata (non-blocking)
          await this.addMetadataToTrash(trashDn, currentDn);

          // Don't add to dnsToDelete - this DN is already moved to trash
        } catch (error) {
          this.logger.error(
            `Trash plugin: Failed to move ${currentDn} to trash: ${String(error)}`
          );

          // A DN the client wrote wrongly keeps its 400: wrapping it here
          // would make the answer a 5xx
          if (error instanceof BadRequestError) throw error;

          // Check if it's a permission error
          if (
            error instanceof Error &&
            (error.message.includes('Insufficient access') ||
              error.message.includes('permissions') ||
              error.message.includes('access denied'))
          ) {
            throw new Error(
              `Trash plugin: Insufficient LDAP permissions to move ${currentDn} to trash. ` +
                `Please grant modifyDN permissions or disable trash plugin. Original error: ${error.message}`
            );
          }

          // Re-throw other errors
          throw new Error(
            `Trash plugin: Failed to move ${currentDn} to trash: ${String(error)}`
          );
        }
      }

      // Return the list of DNs that should still be deleted normally
      // If input was an array, return array; if single string, return string or undefined
      // Returning undefined indicates no deletion should occur (all handled by trash)
      return [
        Array.isArray(dn) ? dnsToDelete : (dnsToDelete[0] ?? undefined),
        req,
      ] as [string | string[], Request?];
    },
  };
}

export default TrashPlugin;
