/**
 * @module lib/trashSlot
 *
 * Where the trash files an entry: `<rdn>,ou=<key>,<trash base>`, the key being
 * derived from the entry's original parent DN. Deleting the same DN again
 * replaces the earlier copy, while entries sharing an RDN in different
 * branches never meet. Entries filed directly under the trash base
 * (`<rdn>,<trash base>`) still read as slots.
 *
 * The placement is also what the trash trusts about an entry. The origin line
 * in `description` can be planted by whoever may edit the entry before its
 * delete, so it counts only when it names the place the entry was filed from;
 * the deletion time is the `modifyTimestamp` the move set, which no client
 * writes.
 *
 * @group Libraries
 */
import { createHash } from 'crypto';

import { descriptionValues, parseTrashMetadata } from './trashSnapshot.js';
import {
  getParentDn,
  getRdn,
  normalizeDn,
  parseDirectoryDate,
  parseDn,
} from './utils.js';
import type { AttributeValue } from './ldapActions.js';

const CONTAINER_RDN = /^ou=[0-9a-f]{32}$/;

function isContainer(rdn: string): boolean {
  return CONTAINER_RDN.test(normalizeDn(rdn));
}

/** The key of a parent DN: opaque, so it needs no DN escaping. */
function containerKey(parentDn: string): string {
  return createHash('sha256')
    .update(normalizeDn(parentDn))
    .digest('hex')
    .slice(0, 32);
}

/** The container an entry at `dn` is filed under in the trash. */
export function trashContainerOf(dn: string, trashBase: string): string {
  return `ou=${containerKey(getParentDn(dn))},${trashBase}`;
}

/** The trash DN an entry at `dn` is filed at. */
export function trashDnFor(dn: string, trashBase: string): string {
  return `${getRdn(dn)},${trashContainerOf(dn, trashBase)}`;
}

/**
 * The id of a trash DN, its DN relative to the trash base, or undefined when
 * it is not a slot: the base, a container, or an entry under a trashed one.
 */
export function trashSlotId(
  trashDn: string,
  trashBase: string
): string | undefined {
  const base = normalizeDn(trashBase);
  const parent = getParentDn(trashDn);
  if (normalizeDn(parent) === base)
    return isContainer(getRdn(trashDn)) ? undefined : getRdn(trashDn);
  if (normalizeDn(getParentDn(parent)) === base && isContainer(getRdn(parent)))
    return `${getRdn(trashDn)},${getRdn(parent)}`;
  return undefined;
}

/**
 * The trash DN an id names, or undefined when the id is not a slot: one RDN,
 * or one RDN and a container. Nothing else can step out of the trash.
 */
export function trashDnOfId(id: string, trashBase: string): string | undefined {
  const rdns = parseDn(id);
  if (
    (rdns.length === 1 && !isContainer(rdns[0])) ||
    (rdns.length === 2 && isContainer(rdns[1]))
  )
    return `${id},${trashBase}`;
  return undefined;
}

/**
 * Where the entry at `trashDn` came from: the DN of a trash line in its
 * description that files to this very slot. An entry filed flat can only be
 * held to its RDN. Lines naming different origins leave it unknown.
 */
export function trashOriginOf(
  description: unknown,
  trashDn: string,
  trashBase: string
): string | undefined {
  const flat = normalizeDn(getParentDn(trashDn)) === normalizeDn(trashBase);
  const slot = normalizeDn(flat ? getRdn(trashDn) : trashDn);
  let origin: string | undefined;
  for (const text of descriptionValues(description)) {
    const claimed = parseTrashMetadata(text)?.originalDn;
    if (!claimed) continue;
    let filed: string;
    try {
      filed = normalizeDn(
        flat ? getRdn(claimed) : trashDnFor(claimed, trashBase)
      );
    } catch {
      continue;
    }
    if (filed !== slot) continue;
    if (origin !== undefined && normalizeDn(origin) !== normalizeDn(claimed))
      return undefined;
    origin ??= claimed;
  }
  return origin;
}

/** The operational attribute {@link trashedAtOf} reads: request it by name. */
export const TRASHED_AT_ATTRIBUTE = 'modifyTimestamp';

/**
 * The operational attribute telling the entry of a slot from the one that
 * replaced it there: request it by name, with {@link TRASHED_AT_ATTRIBUTE}.
 */
export const ENTRY_ID_ATTRIBUTE = 'entryUUID';

/**
 * The operational attribute telling whether entries lie below this one:
 * request it by name.
 */
export const HAS_CHILDREN_ATTRIBUTE = 'hasSubordinates';

/** When the entry entered the trash, or undefined when unreadable. */
export function trashedAtOf(entry: Record<string, unknown>): Date | undefined {
  const raw = entry[TRASHED_AT_ATTRIBUTE];
  const first: unknown = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined || first === null) return undefined;
  return parseDirectoryDate(first as AttributeValue) ?? undefined;
}
