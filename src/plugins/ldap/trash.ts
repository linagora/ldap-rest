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
import type {
  AttributesList,
  ModifyRequest,
  SearchResult,
} from '../../lib/ldapActions.js';
import { BadRequestError, ForbiddenError } from '../../lib/errors.js';
import { changeContext } from '../../lib/changeContext.js';
import {
  escapeLdapFilter,
  isDnInBranch,
  normalizeDn,
  parseDirectoryDate,
  parseDn,
} from '../../lib/utils.js';
import { attributeNameParts } from '../../lib/ldapSchema.js';
import type Store from '../../lib/storage/store.js';
import {
  TRASH_SNAPSHOT_NAMESPACE,
  TRASH_SNAPSHOT_TTL_MS,
  type TrashReference,
  type TrashSnapshot,
  descriptionValues,
  encodeSnapshot,
  encodeTrashMetadata,
  findTrashOrigin,
  parseTrashMetadata,
} from '../../lib/trashSnapshot.js';
import type Storage from '../storage.js';
import { readOptions } from '../../config/options.js';
import { linid1Options } from '../auth/auth.options.js';

import type LdapEnterpriseRules from './enterpriseRules.js';
import { trashOptions } from './ldap.options.js';

class TrashPlugin extends DmPlugin {
  static optionDefinitions = trashOptions;

  name = 'trash';
  roles: Role[] = ['consistency'] as const;

  private watchedBases: string[] = [];
  private trashBase: string = '';
  private addMetadata: boolean = true;
  /** The server-only attribute the origin is written to, when configured. */
  private metadataAttr: string = '';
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
    this.metadataAttr = settings.trash_metadata_attribute.trim();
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
  private async removeOldTrashEntry(
    trashDn: string,
    req?: Request
  ): Promise<void> {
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
        // A permanent deletion of the occupant a re-created uid displaces:
        // carry the caller's context so the audit attributes the purge.
        await this.server.ldap.system.delete(trashDn, undefined, {
          context: changeContext(req),
        });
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
    originalDn: string,
    req?: Request
  ): Promise<void> {
    if (!this.addMetadata) return;

    const metadata = encodeTrashMetadata(originalDn, new Date());
    // The trash's own stamp, not an edit the caller asked for: marked
    // bookkeeping so the audit records the move and not the stamp, and carrying
    // the deleter's context for the audit's sake.
    const context = { ...changeContext(req), bookkeeping: true };
    try {
      // A user could plant `Deleted on … from cn=victim` on a live entry's
      // `description`, so that after the move the first match takes the planted
      // origin over the real one. The planted values are dropped first, by a
      // targeted delete (not a whole-list replace, which would fold a
      // concurrent real description edit into this bookkeeping write and lose
      // it from the audit).
      const planted = descriptionValues(
        await this.descriptionOf(trashDn)
      ).filter(value => parseTrashMetadata(value));
      if (planted.length)
        await this.server.ldap.system.modify(
          trashDn,
          { delete: { description: planted } },
          undefined,
          { context }
        );

      // The origin goes to the server-only attribute when one is configured —
      // a client cannot forge it there — and to `description` otherwise, where
      // the stripping above keeps a planted line from ever winning.
      let stamped = false;
      if (this.metadataAttr)
        try {
          await this.server.ldap.system.modify(
            trashDn,
            { replace: { [this.metadataAttr]: [metadata] } },
            undefined,
            { context }
          );
          stamped = true;
        } catch (error) {
          // Most likely the schema does not allow the attribute on this entry.
          // An entry without its origin could no longer be restored.
          this.logger.warn(
            `Trash: cannot write ${this.metadataAttr} on ${trashDn} (${String(error)}); ` +
              'the origin is kept in description instead. Check that every ' +
              'trashed entry may hold that attribute.'
          );
        }
      if (!stamped)
        await this.server.ldap.system.modify(
          trashDn,
          { add: { description: metadata } },
          undefined,
          { context }
        );

      this.logger.debug(`Metadata added to ${trashDn}`);
    } catch (error) {
      this.logger.warn(
        `Failed to add metadata to ${trashDn}: ${String(error)}. Entry moved to trash but without metadata.`
      );
      // Don't throw - metadata is optional
    }
  }

  /** The `description` values the trashed entry carries, for de-duplication. */
  private async descriptionOf(trashDn: string): Promise<unknown> {
    const result = (await this.server.ldap.system.search(
      { paged: false, scope: 'base', attributes: ['description'] },
      trashDn
    )) as SearchResult;
    return result.searchEntries[0]?.description;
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
   * The entries that name `dn` by value, so a restore can put those links
   * back. When `ldapEnterpriseRules` is loaded, its `findReferences` is the
   * authority — it covers every DN-valued attribute the schemas declare, the
   * same set deletion strips, so the list does not drift from it (a manager,
   * a mailbox delegate…). Without it, a narrower built-in sweep stands in.
   */
  private async collectReferences(dn: string): Promise<TrashReference[]> {
    const rules = this.requirePlugin<LdapEnterpriseRules>(
      'ldapEnterpriseRules'
    );
    if (!rules) return this.referencesFallback(dn);
    const found = await rules.findReferences(dn);
    return found.map(reference => ({
      dn: reference.dn,
      attribute: reference.attribute,
    }));
  }

  /**
   * The references `collectReferences` finds without `ldapEnterpriseRules`:
   * group membership and ownership, and the organization roles.
   */
  private async referencesFallback(dn: string): Promise<TrashReference[]> {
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

  /**
   * Record, in the storage plugin, what a restore of `originalDn` needs that
   * the trashed entry no longer carries: the links other entries held to it,
   * and who deleted it. Where it came from, when, and its own description stay
   * on the entry (the metadata is added to `description`, not substituted for
   * it), read back on restore. Storage is optional: without it the entry is
   * still trashed, but the links cannot be put back, so the loss is logged
   * rather than hidden.
   */
  private async captureSnapshot(
    originalDn: string,
    req?: Request
  ): Promise<TrashSnapshot | null> {
    const store = this.snapshotStore();
    if (!store) return null;
    try {
      const context = changeContext(req);
      const references = await this.collectReferences(originalDn);
      return {
        ...(context.actor ? { deletedBy: context.actor } : {}),
        references,
      };
    } catch (error) {
      this.logger.warn(
        `Trash: could not read the restore data of ${originalDn}: ${String(error)}`
      );
      return null;
    }
  }

  /**
   * Persist a snapshot gathered before the move, once the move has succeeded:
   * a snapshot is never left describing an entry that failed to reach the
   * trash.
   */
  private async persistSnapshot(
    trashDn: string,
    snapshot: TrashSnapshot
  ): Promise<void> {
    const store = this.snapshotStore();
    if (!store) return;
    try {
      await store.set(
        TRASH_SNAPSHOT_NAMESPACE,
        normalizeDn(trashDn),
        encodeSnapshot(snapshot),
        Date.now() + TRASH_SNAPSHOT_TTL_MS
      );
    } catch (error) {
      this.logger.warn(
        `Trash: could not record a restore snapshot for ${trashDn}: ${String(error)}`
      );
    }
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
    const parsed = findTrashOrigin(entry, this.metadataAttr || undefined);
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
        {
          paged: false,
          scope: 'one',
          attributes: [
            'description',
            ...(this.metadataAttr ? [this.metadataAttr] : []),
          ],
        },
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

  /**
   * Refuse a client write naming the server-only metadata attribute. The trash
   * writes the origin there as the server (no request behind it, so `req` is
   * undefined and it passes); a request that names it is trying to forge the
   * origin a restore and the audit trust, so it is refused outright.
   */
  private async guardMetadataAttribute(
    names: string[],
    req?: Request
  ): Promise<void> {
    if (!req || !this.metadataAttr || names.length === 0) return;
    // The names reach the request hooks already canonical (an alias or an OID
    // is renamed before), so the configured name is put through the same
    // resolution to compare like with like.
    const probe: AttributesList = { [this.metadataAttr]: [] };
    try {
      await this.server.ldap.canonicalAttributes(probe);
    } catch {
      // Unresolvable: compared as configured
    }
    const guarded = new Set(
      [this.metadataAttr, ...Object.keys(probe)].map(
        n => attributeNameParts(n).base
      )
    );
    if (names.some(name => guarded.has(attributeNameParts(name).base)))
      throw new ForbiddenError(
        `Attribute "${this.metadataAttr}" is managed by the trash and cannot be set`
      );
  }

  hooks: Hooks = {
    ldapaddrequest: async ([dn, entry, req]: [
      string,
      AttributesList,
      Request?,
    ]) => {
      await this.guardMetadataAttribute(Object.keys(entry), req);
      return [dn, entry, req] as [string, AttributesList, Request?];
    },
    ldapmodifyrequest: async ([dn, changes, op, req]: [
      string,
      ModifyRequest,
      number,
      Request?,
    ]) => {
      await this.guardMetadataAttribute(
        [
          ...Object.keys(changes.add ?? {}),
          ...Object.keys(changes.replace ?? {}),
          ...(Array.isArray(changes.delete)
            ? changes.delete
            : Object.keys(changes.delete ?? {})),
        ],
        req
      );
      return [dn, changes, op, req] as [
        string,
        ModifyRequest,
        number,
        Request?,
      ];
    },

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
        await this.removeOldTrashEntry(trashDn, req);

        // Before the move: the group and organization plugins strip every
        // reference to the entry once it is moved, so this is the last moment
        // its memberships can be read for a later restore.
        const snapshot = await this.captureSnapshot(currentDn, req);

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
          if (snapshot) await this.persistSnapshot(trashDn, snapshot);

          // Add metadata (non-blocking)
          await this.addMetadataToTrash(trashDn, currentDn, req);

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
