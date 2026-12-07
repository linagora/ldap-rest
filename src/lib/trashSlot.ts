/**
 * @module lib/trashSlot
 *
 * Where the trash files an entry: `<rdn>,ou=<key>,<trash base>`, the key being
 * derived from the entry's original parent DN. Deleting the same DN again
 * replaces the earlier copy, while entries sharing an RDN in different
 * branches never meet. Entries filed directly under the trash base
 * (`<rdn>,<trash base>`) still read as slots.
 *
 * @group Libraries
 */
import { createHash } from 'crypto';

import { getParentDn, getRdn, normalizeDn, parseDn } from './utils.js';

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
