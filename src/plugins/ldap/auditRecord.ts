/**
 * @module plugins/ldap/auditRecord
 *
 * Turn an `onLdapEntryChange` into the structured record the audit plugin
 * emits and stores. Pure: no directory read, no clock but the one passed in,
 * so the emit and the queryable sink record the same thing and a test can
 * assert the shape.
 *
 * See `docs/usage/plugins/ldap/audit.md`.
 */
import { Type, type Static } from '@sinclair/typebox';
import type { Entry } from 'ldapts';

import type { AttributeValue } from '../../lib/ldapActions.js';
import type { ChangeContext } from '../../lib/changeContext.js';
import { isSecretAttribute } from '../../lib/secretAttributes.js';
import {
  findTrashMetadata,
  parseTrashMetadata,
} from '../../lib/trashSnapshot.js';
import {
  entryKind,
  isDnInBranch,
  normalizeDn,
  organizationOfEntry,
} from '../../lib/utils.js';

import { diffEntries } from './onChange.js';

/** Values beyond this count are summarised, not listed, in a delta. */
export const DEFAULT_MAX_DELTA_VALUES = 100;

export const AuditDeltaSchema = Type.Object({
  added: Type.Optional(Type.Array(Type.String())),
  removed: Type.Optional(Type.Array(Type.String())),
  /** Total added, present with a bounded `added` sample when it was capped. */
  addedCount: Type.Optional(Type.Integer()),
  /** Total removed, present with a bounded `removed` sample when capped. */
  removedCount: Type.Optional(Type.Integer()),
  /** Set when the lists were capped to a sample. */
  truncated: Type.Optional(Type.Boolean()),
  /** Set, with no value, for a redacted (password-like or binary) attribute. */
  changed: Type.Optional(Type.Boolean()),
});

export const AuditRecordSchema = Type.Object({
  time: Type.String(),
  actor: Type.Optional(Type.String()),
  source: Type.Optional(Type.String()),
  requestId: Type.Optional(Type.String()),
  dn: Type.String(),
  entryUUID: Type.Optional(Type.String()),
  type: Type.String(),
  operation: Type.Union([
    Type.Literal('created'),
    Type.Literal('changed'),
    Type.Literal('moved'),
    Type.Literal('deleted'),
    Type.Literal('restored'),
    Type.Literal('purged'),
  ]),
  /** The organization at write time; the before-end on a plain move. */
  org: Type.Optional(Type.String()),
  /** The after-end organization, present only on a plain move that changed it. */
  orgTo: Type.Optional(Type.String()),
  deltas: Type.Record(Type.String(), AuditDeltaSchema),
});

export type AttributeDelta = Static<typeof AuditDeltaSchema>;
export type AuditRecord = Static<typeof AuditRecordSchema>;
export type AuditOperation = AuditRecord['operation'];

/** What {@link buildAuditRecord} needs to place and classify an entry. */
export interface AuditTopology {
  /** `--ldap-organization-link-attribute`, the entry's organization pointer. */
  linkAttr?: string;
  /** `--ldap-top-organization`, the root the organization branches sit under. */
  topOrg?: string;
  /** `--ldap-group-base`, to tell a group from an account. */
  groupBase?: string;
  /** `--trash-base`, so a move into/out of it reads as a delete/restore. */
  trashBase?: string;
  /** `--ldap-organization-class`, lowercased, to tell an organization. */
  orgClasses?: string[];
  /** Schema-aware binary test, so a binary value surfaced as text is redacted. */
  isBinaryAttribute?: (name: string) => boolean;
  /** Cap on the values a single delta lists; the rest is summarised. */
  maxDeltaValues?: number;
}

const lower = (name: string): string => name.toLowerCase();

/** An attribute's value read case-insensitively, as LDAP matches names. */
function valueOf(entry: Entry, attribute: string): AttributeValue | undefined {
  const want = lower(attribute);
  for (const key of Object.keys(entry))
    if (key !== 'dn' && lower(key) === want) return entry[key];
  return undefined;
}

/** Whether a value carries bytes: a Buffer, or an array holding one. */
function hasBytes(value: AttributeValue | null | undefined): boolean {
  if (Buffer.isBuffer(value)) return true;
  return Array.isArray(value) && value.some(v => Buffer.isBuffer(v));
}

function toStrings(value: AttributeValue | null | undefined): string[] {
  if (value === null || value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).map(v => String(v));
}

/** Build one attribute's delta, redacted or value-capped as needed. */
function deltaFor(
  attribute: string,
  before: AttributeValue | null,
  after: AttributeValue | null,
  topology: AuditTopology
): AttributeDelta {
  // A password-like or binary attribute is only ever recorded as having
  // changed: its bytes, or its would-be cleartext, never reach the log or the
  // table. The schema-aware test catches a binary value surfaced as a string.
  if (
    isSecretAttribute(attribute) ||
    hasBytes(before) ||
    hasBytes(after) ||
    topology.isBinaryAttribute?.(attribute)
  )
    return { changed: true };
  const beforeSet = new Set(toStrings(before));
  const afterSet = new Set(toStrings(after));
  const added = [...afterSet].filter(v => !beforeSet.has(v));
  const removed = [...beforeSet].filter(v => !afterSet.has(v));
  const cap = topology.maxDeltaValues ?? DEFAULT_MAX_DELTA_VALUES;
  const delta: AttributeDelta = {};
  let truncated = false;
  if (added.length) {
    delta.added = added.slice(0, cap);
    if (added.length > cap) {
      delta.addedCount = added.length;
      truncated = true;
    }
  }
  if (removed.length) {
    delta.removed = removed.slice(0, cap);
    if (removed.length > cap) {
      delta.removedCount = removed.length;
      truncated = true;
    }
  }
  if (truncated) delta.truncated = true;
  return delta;
}

/** The added/removed (or redacted) deltas between two states of an entry. */
export function auditDeltas(
  before: Entry | null,
  after: Entry | null,
  topology: AuditTopology = {}
): Record<string, AttributeDelta> {
  const diff = diffEntries(before, after);
  const deltas: Record<string, AttributeDelta> = {};
  for (const [attribute, [b, a]] of Object.entries(diff))
    deltas[attribute] = deltaFor(attribute, b, a, topology);
  return deltas;
}

/** Whether a `changed` delta is nothing but the trash's own description line. */
function onlyTrashBookkeeping(deltas: Record<string, AttributeDelta>): boolean {
  const keys = Object.keys(deltas);
  if (keys.length !== 1 || keys[0].toLowerCase() !== 'description')
    return false;
  const { added = [], removed = [] } = deltas[keys[0]];
  const values = [...added, ...removed];
  return values.length > 0 && values.every(v => Boolean(parseTrashMetadata(v)));
}

interface Placed {
  operation: AuditOperation;
  /** The DN the record is keyed on (the live/original side for trash). */
  dn: string;
  /** The entry the record's identity (type, uuid) is read from. */
  entry: Entry;
  org?: string;
  orgTo?: string;
}

/**
 * Classify the change and name the side the record is keyed on. A move into
 * the trash reads as a `deleted` keyed on the original DN; a move out of it as
 * a `restored` keyed on the original DN; a native delete of a trashed entry (a
 * purge) as a `deleted` re-keyed onto the original DN recovered from the trash
 * metadata, so `?dn=<original>` finds the whole life of the entry.
 */
function place(
  before: Entry | null,
  after: Entry | null,
  topology: AuditTopology
): Placed {
  const inTrash = (dn: string): boolean =>
    Boolean(topology.trashBase) && isDnInBranch(dn, topology.trashBase!);
  const orgFor = (dn: string, entry: Entry): string | undefined =>
    organizationOfEntry(
      { ...entry, dn },
      { linkAttr: topology.linkAttr, topOrg: topology.topOrg }
    );

  if (!before) return placedOne('created', String(after!.dn), after!, orgFor);
  if (!after) {
    const beforeDn = String(before.dn);
    if (inTrash(beforeDn)) {
      // A purge: the permanent removal of an already-trashed entry, stated as
      // its own operation so the console can tell it from the soft delete that
      // put it there. Re-keyed onto the original DN the trash recorded, so it
      // sits with the rest of the entry's history and scopes by its real
      // organization rather than the trash branch.
      const original = findTrashMetadata(before.description)?.originalDn;
      const dn = original ?? beforeDn;
      return placedOne('purged', dn, before, orgFor);
    }
    return placedOne('deleted', beforeDn, before, orgFor);
  }
  const beforeDn = String(before.dn);
  const afterDn = String(after.dn);
  if (normalizeDn(beforeDn) === normalizeDn(afterDn))
    return placedOne('changed', afterDn, after, orgFor);
  if (inTrash(afterDn) && !inTrash(beforeDn))
    return placedOne('deleted', beforeDn, before, orgFor);
  if (inTrash(beforeDn) && !inTrash(afterDn))
    return placedOne('restored', afterDn, after, orgFor);
  // A plain move: both ends are recorded.
  const org = orgFor(beforeDn, before);
  const orgAfter = orgFor(afterDn, after);
  const orgTo =
    orgAfter && (!org || normalizeDn(orgAfter) !== normalizeDn(org))
      ? orgAfter
      : undefined;
  return {
    operation: 'moved',
    dn: afterDn,
    entry: after,
    ...(org ? { org } : {}),
    ...(orgTo ? { orgTo } : {}),
  };
}

function placedOne(
  operation: AuditOperation,
  dn: string,
  entry: Entry,
  orgFor: (dn: string, entry: Entry) => string | undefined
): Placed {
  const org = orgFor(dn, entry);
  return { operation, dn, entry, ...(org ? { org } : {}) };
}

/**
 * The record for one `onLdapEntryChange`, or null when it carries nothing to
 * record (a modify that changed nothing, or only the trash's own bookkeeping).
 */
export function buildAuditRecord(
  _dn: string,
  before: Entry | null,
  after: Entry | null,
  context: ChangeContext,
  topology: AuditTopology,
  now: Date = new Date()
): AuditRecord | null {
  const placed = place(before, after, topology);
  const deltas = auditDeltas(before, after, topology);
  if (placed.operation === 'changed') {
    if (Object.keys(deltas).length === 0) return null;
    // The trash writes its own description line on the entry it moves and
    // strips it on restore: that is bookkeeping, not a change an administrator
    // made, and the move itself is already recorded.
    if (onlyTrashBookkeeping(deltas)) return null;
  }

  const uuid =
    valueOf(placed.entry, 'entryUUID') ??
    (after ? valueOf(after, 'entryUUID') : undefined) ??
    (before ? valueOf(before, 'entryUUID') : undefined);
  const entryUUID = uuid === undefined ? undefined : toStrings(uuid)[0];

  return {
    time: now.toISOString(),
    ...(context.actor ? { actor: context.actor } : {}),
    ...(context.source ? { source: context.source } : {}),
    ...(context.requestId ? { requestId: context.requestId } : {}),
    dn: placed.dn,
    ...(entryUUID ? { entryUUID } : {}),
    type: entryKind(placed.dn, placed.entry, {
      groupBase: topology.groupBase,
      orgClasses: topology.orgClasses,
    }),
    operation: placed.operation,
    ...(placed.org ? { org: placed.org } : {}),
    ...(placed.orgTo ? { orgTo: placed.orgTo } : {}),
    deltas,
  };
}
