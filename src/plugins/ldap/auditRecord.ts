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
import type { Entry } from 'ldapts';

import type { AttributeValue } from '../../lib/ldapActions.js';
import type { ChangeContext } from '../../lib/changeContext.js';
import { isSecretAttribute } from '../../lib/secretAttributes.js';
import {
  getParentDn,
  isDnInBranch,
  normalizeDn,
  organizationLink,
} from '../../lib/utils.js';

import { diffEntries } from './onChange.js';

export type AuditOperation = 'created' | 'deleted' | 'moved' | 'changed';

/**
 * How one attribute changed. A password-like or binary attribute is recorded
 * as `changed` with no value; any other attribute lists the values added and
 * removed, never its whole before/after lists.
 */
export interface AttributeDelta {
  added?: string[];
  removed?: string[];
  /** Set, with no value, for a redacted (password-like or binary) attribute. */
  changed?: true;
}

export interface AuditRecord {
  time: string;
  actor?: string;
  source?: string;
  requestId?: string;
  dn: string;
  entryUUID?: string;
  type: string;
  operation: AuditOperation;
  /** The organization at write time; the before-end on a move. */
  org?: string;
  /** The after-end organization, present only on a move that changed it. */
  orgTo?: string;
  deltas: Record<string, AttributeDelta>;
}

/** What {@link buildAuditRecord} needs to place an entry in the directory. */
export interface AuditTopology {
  /** `--ldap-organization-link-attribute`, the entry's organization pointer. */
  linkAttr?: string;
  /** `--ldap-top-organization`, the root the organization branches sit under. */
  topOrg?: string;
  /** `--ldap-group-base`, to tell a group from an account. */
  groupBase?: string;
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
function isBinary(value: AttributeValue | null | undefined): boolean {
  if (Buffer.isBuffer(value)) return true;
  return Array.isArray(value) && value.some(v => Buffer.isBuffer(v));
}

function toStrings(value: AttributeValue | null | undefined): string[] {
  if (value === null || value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).map(v => String(v));
}

/**
 * The organization an entry belongs to: its link attribute when it carries
 * one, else the enclosing organization branch read off its DN.
 */
function organizationOf(
  entry: Entry,
  topology: AuditTopology
): string | undefined {
  if (topology.linkAttr) {
    const link = organizationLink(valueOf(entry, topology.linkAttr));
    if (link) return link;
  }
  return enclosingOrganization(String(entry.dn), topology.topOrg);
}

/**
 * The nearest ancestor of `dn` that is an organization branch under `top`:
 * the entry's parent, or the entry itself when it sits directly under `top`.
 * Undefined when the DN is not within `top`.
 */
export function enclosingOrganization(
  dn: string,
  top: string | undefined
): string | undefined {
  if (!top || !isDnInBranch(dn, top)) return undefined;
  if (normalizeDn(dn) === normalizeDn(top)) return undefined;
  const parent = getParentDn(dn);
  return normalizeDn(parent) === normalizeDn(top) ? dn : parent;
}

/** `group`, `organization` or `account`, from the entry's real DN branch. */
function entryType(dn: string, topology: AuditTopology): string {
  if (topology.groupBase && isDnInBranch(dn, topology.groupBase))
    return 'group';
  if (topology.topOrg && isDnInBranch(dn, topology.topOrg))
    return 'organization';
  return 'account';
}

/** The added/removed (or redacted) deltas between two states of an entry. */
export function auditDeltas(
  before: Entry | null,
  after: Entry | null
): Record<string, AttributeDelta> {
  const diff = diffEntries(before, after);
  const deltas: Record<string, AttributeDelta> = {};
  for (const [attribute, [b, a]] of Object.entries(diff)) {
    // A password-like or binary attribute is only ever recorded as having
    // changed: its bytes never reach the log or the table.
    if (isSecretAttribute(attribute) || isBinary(b) || isBinary(a)) {
      deltas[attribute] = { changed: true };
      continue;
    }
    const beforeSet = new Set(toStrings(b));
    const afterSet = new Set(toStrings(a));
    const added = [...afterSet].filter(v => !beforeSet.has(v));
    const removed = [...beforeSet].filter(v => !afterSet.has(v));
    const delta: AttributeDelta = {};
    if (added.length) delta.added = added;
    if (removed.length) delta.removed = removed;
    deltas[attribute] = delta;
  }
  return deltas;
}

/**
 * The record for one `onLdapEntryChange`, or null when it carries nothing to
 * record (a modify whose only change was to an attribute compared equal).
 */
export function buildAuditRecord(
  dn: string,
  before: Entry | null,
  after: Entry | null,
  context: ChangeContext,
  topology: AuditTopology,
  now: Date = new Date()
): AuditRecord | null {
  let operation: AuditOperation;
  if (!before) operation = 'created';
  else if (!after) operation = 'deleted';
  else if (normalizeDn(String(before.dn)) !== normalizeDn(String(after.dn)))
    operation = 'moved';
  else operation = 'changed';

  const deltas = auditDeltas(before, after);
  if (operation === 'changed' && Object.keys(deltas).length === 0) return null;

  const identityDn = String((before ?? after)!.dn);
  const orgBefore = before ? organizationOf(before, topology) : undefined;
  const orgAfter = after ? organizationOf(after, topology) : undefined;
  let org: string | undefined;
  let orgTo: string | undefined;
  if (operation === 'moved') {
    org = orgBefore ?? orgAfter;
    orgTo =
      orgAfter &&
      (!orgBefore || normalizeDn(orgAfter) !== normalizeDn(orgBefore))
        ? orgAfter
        : undefined;
  } else {
    org = orgAfter ?? orgBefore;
  }

  const uuid = after
    ? valueOf(after, 'entryUUID')
    : before
      ? valueOf(before, 'entryUUID')
      : undefined;
  const entryUUID = uuid === undefined ? undefined : toStrings(uuid)[0];

  return {
    time: now.toISOString(),
    ...(context.actor ? { actor: context.actor } : {}),
    ...(context.source ? { source: context.source } : {}),
    ...(context.requestId ? { requestId: context.requestId } : {}),
    dn,
    ...(entryUUID ? { entryUUID } : {}),
    type: entryType(identityDn, topology),
    operation,
    ...(org ? { org } : {}),
    ...(orgTo ? { orgTo } : {}),
    deltas,
  };
}
