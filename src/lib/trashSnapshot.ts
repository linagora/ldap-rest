/**
 * @module lib/trashSnapshot
 *
 * What the trash records about an entry before it moves it away, so that a
 * restore can put the entry back where it was and with the links it had. A
 * move to the trash frees the entry's DN, and the group and organization
 * plugins then strip every reference to it (`deleteMemberFromAll`,
 * referential integrity): the references would otherwise dangle. The snapshot
 * is the only copy of them once the move has happened.
 *
 * It is kept in the `storage` plugin, keyed by the trash DN, with a deadline
 * at the retention. Restore re-applies the references it names and skips those
 * already present, so it is correct whether or not they were stripped.
 *
 * @group Libraries
 */

/** The namespace the trash snapshots live under in the storage plugin. */
export const TRASH_SNAPSHOT_NAMESPACE = 'trash';

/** One attribute of one entry that referenced the trashed DN by value. */
export interface TrashReference {
  /** The entry holding the reference (a group, an organization). */
  dn: string;
  /** The attribute naming the trashed DN (member, owner, local admin…). */
  attribute: string;
}

export interface TrashSnapshot {
  /** The DN the entry had before it was moved to the trash. */
  originalDn: string;
  /** The DN it now has in the trash branch. */
  trashDn: string;
  /** When it was moved, ISO 8601. */
  deletedAt: string;
  /** Who moved it, when a request carried a name. */
  deletedBy?: string;
  /** The organization it was attached to, from its link attribute. */
  organization?: string;
  /** The references other entries held to it, to put back on restore. */
  references: TrashReference[];
}

export function encodeSnapshot(snapshot: TrashSnapshot): string {
  return JSON.stringify(snapshot);
}

/**
 * The free-text `description` the trash writes on a moved entry, holding the
 * original DN and the deletion time. It survives the snapshot's retention in
 * the store, so the purge and the listing read the deletion time from it.
 */
export function encodeTrashMetadata(originalDn: string, date: Date): string {
  return `Deleted on ${date.toISOString()} from ${originalDn}`;
}

const TRASH_METADATA = /^Deleted on (\S+) from (.+)$/;

export function parseTrashMetadata(
  description: string
): { originalDn: string; deletedAt: string } | undefined {
  const match = TRASH_METADATA.exec(description.trim());
  if (!match) return undefined;
  return { deletedAt: match[1], originalDn: match[2] };
}

/** The snapshot kept under a key, or undefined when it cannot be read. */
export function decodeSnapshot(
  value: string | null
): TrashSnapshot | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as TrashSnapshot;
    if (
      typeof parsed?.originalDn !== 'string' ||
      !Array.isArray(parsed.references)
    )
      return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}
