/**
 * Who made a write, through which door, and under which request
 * @module lib/changeContext
 */
import { randomUUID } from 'crypto';

import type { Request } from 'express';

import type { DmRequest } from './auth/base.js';

export interface ChangeContext {
  /** The caller, under the name a person would use when there is one */
  actor?: string;
  /** Shared by every write of one request */
  requestId?: string;
  /** `rest`, `scim`, or what the plugin serving the request declared */
  source?: string;
  /**
   * A write a plugin makes for its own bookkeeping, not an edit the caller
   * asked for: the trash stamping or unstamping its metadata on an entry it
   * moves. The audit skips it, so a move in or out of the trash is recorded
   * once (as the move it is) and not again as a spurious description change.
   * Nor is a hand-over announced for it (`onTransitHandOver`).
   */
  bookkeeping?: boolean;
  /**
   * A write following an organization's move (`core/ldap/departmentSync`):
   * a link, a path or a pointer of its subtree. A plugin deriving something
   * from each write skips it, and follows the move once, on
   * `onOrganizationMoved`.
   */
  organizationMove?: boolean;
  /**
   * A write of a rename that rewrites its references (`lib/renameCascade`):
   * the rename itself, or a reference to the renamed entry. A plugin deriving
   * something from each write skips it, and follows the rename once, on
   * `onReferencesRewritten`.
   */
  renameCascade?: boolean;
}

const sources = new WeakMap<Request, string>();
const renameCascades = new WeakSet<Request>();
const requestIds = new WeakMap<Request, string>();

/**
 * Declare the door a request came through, for the writes it makes.
 *
 * @param req the request
 * @param source its name, e.g. `scim`
 */
export function setChangeSource(req: Request, source: string): void {
  sources.set(req, source);
}

/**
 * Mark the writes a request makes from now on as those of one rename and its
 * references, see {@link ChangeContext.renameCascade}.
 *
 * @param req the request
 */
export function setRenameCascade(req: Request): void {
  renameCascades.add(req);
}

/**
 * The identifier of a request, shared by its writes, its log lines and the
 * `X-Request-Id` of its answer.
 *
 * Generated rather than read from an `X-Request-Id` header: a client could
 * otherwise make the writes of two requests look like one.
 *
 * @param req the request
 * @returns its identifier, the same on every call
 */
export function requestId(req: Request): string {
  let id = requestIds.get(req);
  if (!id) {
    id = randomUUID();
    requestIds.set(req, id);
  }
  return id;
}

/**
 * The context of a write, handed to the "done" hooks.
 *
 * @param req the request behind the write; none for a scheduled task or a
 * message consumer, whose context is empty
 * @returns the context
 */
export function changeContext(req?: Request): ChangeContext {
  if (!req) return {};
  const { user, userName } = req as DmRequest;
  return {
    actor: userName ?? user,
    requestId: requestId(req),
    source: sources.get(req) ?? 'rest',
    ...(renameCascades.has(req) ? { renameCascade: true } : {}),
  };
}
