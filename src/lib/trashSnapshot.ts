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
 * It holds only what the trashed entry itself no longer carries: the links,
 * the entry's own `description` from before the trash overwrote it, and who
 * deleted it. Where the entry came from and when are read back from the
 * `description` the trash writes ({@link parseTrashMetadata}), so they live in
 * one place, not two. It is kept in the `storage` plugin, keyed by the trash
 * DN; the purge and the explicit delete drop it with the entry, so it carries
 * no deadline of its own beyond a far horizon against an orphaned record.
 * Restore re-applies the references it names and skips those already present,
 * so it is correct whether or not they were stripped.
 *
 * @group Libraries
 */

/** The namespace the trash snapshots live under in the storage plugin. */
export const TRASH_SNAPSHOT_NAMESPACE = 'trash';

/**
 * The store wants a deadline; the snapshot is not meant to expire on its own —
 * the purge, the explicit delete and an overwrite drop it with the entry. This
 * far horizon only bounds a record orphaned by an entry removed outside the
 * plugin, so it never lingers forever.
 */
export const TRASH_SNAPSHOT_TTL_MS = 10 * 365 * 86400_000;

/** One attribute of one entry that referenced the trashed DN by value. */
export interface TrashReference {
  /** The entry holding the reference (a group, an organization). */
  dn: string;
  /** The attribute naming the trashed DN (member, owner, local admin…). */
  attribute: string;
}

export interface TrashSnapshot {
  /** Who moved it, when a request carried a name. */
  deletedBy?: string;
  /** The references other entries held to it, to put back on restore. */
  references: TrashReference[];
}

export function encodeSnapshot(snapshot: TrashSnapshot): string {
  return JSON.stringify(snapshot);
}

/**
 * The original DN and the deletion time the trash records on a moved entry,
 * in one line. Written to the dedicated metadata attribute when one is
 * configured (server-only, non-forgeable), and — for backward compatibility
 * with entries trashed before it, and deployments that configure none — to the
 * free-text `description` otherwise.
 */
export function encodeTrashMetadata(originalDn: string, date: Date): string {
  return `Deleted on ${date.toISOString()} from ${originalDn}`;
}

/** An attribute's values read case-insensitively, as a list of strings. */
function attributeValues(
  entry: Record<string, unknown>,
  attribute: string
): string[] {
  const want = attribute.toLowerCase();
  for (const key of Object.keys(entry))
    if (key.toLowerCase() === want) return descriptionValues(entry[key]);
  return [];
}

/**
 * Where a trashed entry came from and when, read authoritatively. The
 * configured metadata attribute is server-only — a client write to it is
 * refused — so it cannot be forged; `description` is read only as a fallback,
 * for an entry trashed before the attribute was configured. A planted
 * `description` line can therefore never win over the real origin.
 *
 * @param entry the trashed entry
 * @param metadataAttr the configured metadata attribute, when any
 */
export function findTrashOrigin(
  entry: Record<string, unknown>,
  metadataAttr?: string
): { originalDn: string; deletedAt: string } | undefined {
  if (metadataAttr)
    for (const text of attributeValues(entry, metadataAttr)) {
      const parsed = parseTrashMetadata(text);
      if (parsed) return parsed;
    }
  return findTrashMetadata(entry.description);
}

const TRASH_METADATA = /^Deleted on (\S+) from (.+)$/;

export function parseTrashMetadata(
  description: string
): { originalDn: string; deletedAt: string } | undefined {
  const match = TRASH_METADATA.exec(description.trim());
  if (!match) return undefined;
  return { deletedAt: match[1], originalDn: match[2] };
}

/** Normalise a `description` attribute value to its string values. */
export function descriptionValues(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]).map(v => String(v));
}

/**
 * The trash metadata among an entry's `description` values. The trash adds its
 * line without dropping the entry's own description, so a value is searched
 * for rather than assumed to be the only one.
 */
export function findTrashMetadata(
  value: unknown
): { originalDn: string; deletedAt: string } | undefined {
  for (const text of descriptionValues(value)) {
    const parsed = parseTrashMetadata(text);
    if (parsed) return parsed;
  }
  return undefined;
}

/** The snapshot kept under a key, or undefined when it cannot be read. */
export function decodeSnapshot(
  value: string | null
): TrashSnapshot | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as TrashSnapshot;
    if (!Array.isArray(parsed?.references)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}
