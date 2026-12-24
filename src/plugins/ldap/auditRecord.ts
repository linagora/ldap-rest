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
  entryKind,
  isDnInBranch,
  normalizeDn,
  organizationOfEntry,
} from '../../lib/utils.js';

import { diffEntries } from './onChange.js';

/** Values beyond this count are summarised, not listed, in a delta. */
export const DEFAULT_MAX_DELTA_VALUES = 100;

/**
 * A single value longer than this is truncated in a delta, so one large
 * attribute (a base64 blob mis-declared as text, say) cannot make a record —
 * and the winston line it must also fit on — unbounded.
 */
export const DEFAULT_MAX_VALUE_LENGTH = 1024;

export const AuditDeltaSchema = Type.Object({
  added: Type.Optional(Type.Array(Type.String())),
  removed: Type.Optional(Type.Array(Type.String())),
  /** Total added, present with a bounded `added` sample when it was capped. */
  addedCount: Type.Optional(Type.Integer()),
  /** Total removed, present with a bounded `removed` sample when capped. */
  removedCount: Type.Optional(Type.Integer()),
  /** Set when the value list was sampled (more values than the count cap). */
  truncated: Type.Optional(Type.Boolean()),
  /** Set when a single value was shortened (longer than the length cap). */
  valueTruncated: Type.Optional(Type.Boolean()),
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
  /** `--group-classes`, to tell a group from an account by its class. */
  groupClasses?: string[];
  /** `--trash-base`, so a move into/out of it reads as a delete/restore. */
  trashBase?: string;
  /**
   * `--authz-global-branches`: a change with either end in one, by DN or by
   * link, is recorded with no organization.
   */
  globalBranches?: string[];
  /** `--ldap-organization-class`, lowercased, to tell an organization. */
  orgClasses?: string[];
  /** Schema-aware binary test, so a binary value surfaced as text is redacted. */
  isBinaryAttribute?: (name: string) => boolean;
  /** Whether the API never returns an attribute, so its values are redacted. */
  isHiddenAttribute?: (name: string) => boolean;
  /** Cap on the values a single delta lists; the rest is summarised. */
  maxDeltaValues?: number;
  /** Cap on a single value's length; a longer one is truncated. */
  maxValueLength?: number;
  /** Attribute names (lowercased) left out of the deltas, e.g. `entryUUID`. */
  ignoreDeltaAttributes?: string[];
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
  // A password-like, binary or never returned attribute is only ever recorded
  // as having changed: its bytes, or its would-be cleartext, never reach the
  // log or the table. The schema-aware test catches a binary value surfaced as a string.
  if (
    isSecretAttribute(attribute) ||
    hasBytes(before) ||
    hasBytes(after) ||
    topology.isBinaryAttribute?.(attribute) ||
    topology.isHiddenAttribute?.(attribute)
  )
    return { changed: true };
  const beforeSet = new Set(toStrings(before));
  const afterSet = new Set(toStrings(after));
  const added = [...afterSet].filter(v => !beforeSet.has(v));
  const removed = [...beforeSet].filter(v => !afterSet.has(v));
  const countCap = topology.maxDeltaValues ?? DEFAULT_MAX_DELTA_VALUES;
  const lengthCap = topology.maxValueLength ?? DEFAULT_MAX_VALUE_LENGTH;
  const delta: AttributeDelta = {};
  let listTruncated = false;
  let valueTruncated = false;
  const cap = (values: string[]): string[] => {
    const kept = values.slice(0, countCap).map(v => {
      if (v.length <= lengthCap) return v;
      valueTruncated = true;
      return v.slice(0, lengthCap);
    });
    if (values.length > countCap) listTruncated = true;
    return kept;
  };
  if (added.length) {
    delta.added = cap(added);
    if (added.length > countCap) delta.addedCount = added.length;
  }
  if (removed.length) {
    delta.removed = cap(removed);
    if (removed.length > countCap) delta.removedCount = removed.length;
  }
  if (listTruncated) delta.truncated = true;
  if (valueTruncated) delta.valueTruncated = true;
  return delta;
}

/** The added/removed (or redacted) deltas between two states of an entry. */
export function auditDeltas(
  before: Entry | null,
  after: Entry | null,
  topology: AuditTopology = {}
): Record<string, AttributeDelta> {
  const diff = diffEntries(before, after);
  // `entryUUID` and the like are read only to key a card across a move. Not
  // edits: diffed, they would show as added on every creation and removed on
  // every deletion.
  const ignore = new Set(
    (topology.ignoreDeltaAttributes ?? []).map(name => name.toLowerCase())
  );
  const deltas: Record<string, AttributeDelta> = {};
  for (const [attribute, [b, a]] of Object.entries(diff))
    if (!ignore.has(attribute.toLowerCase()))
      deltas[attribute] = deltaFor(attribute, b, a, topology);
  return deltas;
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
 * a `restored` keyed on the original DN; a native delete of a trashed entry
 * as a `purged` keyed on the trash DN.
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
      // A purge: the permanent removal of an already-trashed entry, kept on
      // the trash DN. The trash's metadata is user-writable, so it is not read:
      // the `deleted` record with the same entryUUID names the original DN.
      return placedOne('purged', beforeDn, before, orgFor);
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

/** Whether an end of the change lies in a global branch, by DN or by link. */
function inGlobalBranch(entry: Entry | null, topology: AuditTopology): boolean {
  const branches = topology.globalBranches ?? [];
  if (!entry || branches.length === 0) return false;
  const link = topology.linkAttr
    ? valueOf(entry, topology.linkAttr)
    : undefined;
  const places = [
    String(entry.dn),
    ...(link === undefined ? [] : toStrings(link)),
  ];
  return places.some(place =>
    branches.some(branch => {
      try {
        return isDnInBranch(place, branch);
      } catch {
        // A link value that is not a DN: kept without an organization rather
        // than losing the record
        return true;
      }
    })
  );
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
 * record: a write a plugin marked as its own bookkeeping (the trash stamping
 * an entry it moved), or a modify that changed nothing.
 */
export function buildAuditRecord(
  _dn: string,
  before: Entry | null,
  after: Entry | null,
  context: ChangeContext,
  topology: AuditTopology,
  now: Date = new Date()
): AuditRecord | null {
  // A plugin's own bookkeeping write is tied to the operation that made it
  // (the trash metadata stamp/unstamp), not guessed from the content, so a
  // real edit that happens to look like trash metadata is never dropped.
  if (context.bookkeeping) return null;
  const placed = place(before, after, topology);
  // Live, the global branch's own rules decide who reads such an entry, not
  // its organization: org-less, the record is shown to a global caller only.
  if (inGlobalBranch(before, topology) || inGlobalBranch(after, topology)) {
    delete placed.org;
    delete placed.orgTo;
  }
  const deltas = auditDeltas(before, after, topology);
  if (placed.operation === 'changed' && Object.keys(deltas).length === 0)
    return null;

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
      groupClasses: topology.groupClasses,
      orgClasses: topology.orgClasses,
    }),
    operation: placed.operation,
    ...(placed.org ? { org: placed.org } : {}),
    ...(placed.orgTo ? { orgTo: placed.orgTo } : {}),
    deltas,
  };
}
