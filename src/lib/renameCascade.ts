/**
 * @module lib/renameCascade
 *
 * A rename that rewrites the references to the renamed entry: the contract
 * the flat entities and the groups share. The references are found while the
 * old DN is still there, the entry is renamed, and every reference is pointed
 * at the new DN. Re-issuing the same rename once the entry carries its new
 * name runs the rewrite alone: that is how a partial one is finished.
 */
import type { Request, Response } from 'express';

import type DmPlugin from '../abstract/plugin.js';

import {
  changeContext,
  setRenameCascade,
  type ChangeContext,
} from './changeContext.js';
import { ConflictError, NotFoundError } from './errors.js';
import { multiStatus } from './expressFormatedResponses.js';
import type HookBus from './hookBus.js';
import { normalizeDn, rdnValue } from './utils.js';

/** A reference to the renamed entry, as the rewriter finds it */
export type Reference = unknown;

/** Whose rights the references are rewritten with */
export type RewriteRights =
  | {
      as: 'server';
      /** Change context of the rename, to attribute the writes */
      context?: ChangeContext;
      /**
       * Rewrite too the references a plugin computes itself, left to that
       * plugin otherwise (see `lib/computedReferences`)
       */
      withComputed?: boolean;
    }
  /**
   * Each write judged as its caller's own, but for the attributes a plugin
   * keeps for its own use (`organizationPointers`), written as the server
   */
  | { as: 'caller'; req: Request };

/**
 * What a rename needs from the plugin that knows what references what
 * (`ldapEnterpriseRules`), declared by its shape: a server without it still
 * renames, without a cascade. The references it finds are handed back to it
 * untouched: opaque here.
 */
export interface ReferenceRewriter extends DmPlugin {
  /** Every reference the directory holds to an entry, before it is renamed */
  findReferences(dn: string): Promise<Reference[]>;
  /** Point them all at the new DN, collecting what could not be written */
  rewriteReferences(
    references: Reference[],
    oldDn: string,
    newDn: string,
    rights: RewriteRights
  ): Promise<RewriteReport>;
}

export interface RewriteReport {
  updated: number;
  failed: { attribute: string; count: number }[];
}

/** The answer of a rename: `failed` empty means a 200, otherwise a 207. */
export interface RenameOutcome {
  dn: string;
  updated: number;
  failed: { attribute: string; count: number }[];
}

export interface RenameCascade {
  dn: string;
  newDn: string;
  /** What the entry is called in the errors, e.g. `user`, `group` */
  label: string;
  /** The new identifier, as the client gave it, for the conflict's message */
  newName: string;
  /** The rewriter, `null` when none is loaded */
  rules: ReferenceRewriter | null;
  /**
   * The DN of an entry as the directory spells it, undefined when it holds
   * none. Read as the server: a read as the caller would hide, or refuse, an
   * entry the rename was already judged on
   */
  storedDn(dn: string): Promise<string | undefined>;
  /** The rename itself, already authorized */
  rename(): Promise<unknown>;
  /** Where the end of the rewrite is announced */
  hookBus: HookBus;
  req: Request;
}

/**
 * Rename an entry and rewrite the references to it.
 *
 * @throws NotFoundError when neither the entry nor its new name is there
 * @throws ConflictError when the new name is already taken
 */
export async function renameWithReferences(
  cascade: RenameCascade
): Promise<RenameOutcome> {
  const { dn, newDn, label, rules, req } = cascade;
  const sameName = normalizeDn(dn) === normalizeDn(newDn);
  const source = await cascade.storedDn(dn);
  const target = sameName ? source : await cascade.storedDn(newDn);
  let references: Reference[] = [];
  let rights: RewriteRights = { as: 'caller', req };

  if (sameName) {
    if (!source) throw new NotFoundError(`${label} not found`);
    // Another spelling of the same DN, `boss` into `Boss`: the directory
    // compares DNs without case, so no reference needs rewriting. Spelled so
    // already, it is a rename that already happened: nothing to do, and a 200
    // makes a retry safe
    if (rdnValue(source) !== rdnValue(newDn)) await cascade.rename();
  } else if (source) {
    if (target)
      throw new ConflictError(`${label} "${cascade.newName}" already exists`);
    // Asked while the old DN is still live: afterwards nothing answers for
    // it
    references = (await rules?.findReferences(dn)) || [];
    // Before the rename: its own write carries the mark too
    setRenameCascade(req);
    // The commit point: a failure here leaves the directory untouched
    await cascade.rename();
    // The rename was authorized, and the entries naming it are often outside
    // what its caller may write, their own role link first
    rights = { as: 'server', context: changeContext(req) };
  } else if (target) {
    // The rename happened and the rewrite did not finish: the same request
    // is the repair. With the caller's rights: nothing proves that the entry
    // at the new DN is the one renamed, and the server's would hand an account
    // of theirs the groups and roles still naming a deleted one. Not marked
    // nor announced as a rename for the same reason: a plugin would hand it
    // what it keeps under the old DN (the rules of `ruleGroups`), and follows
    // each rewrite on its own instead
    references = (await rules?.findReferences(dn)) || [];
  } else {
    throw new NotFoundError(`${label} not found`);
  }

  try {
    const report =
      rules && references.length > 0
        ? await rules.rewriteReferences(references, dn, newDn, rights)
        : { updated: 0, failed: [] };
    return { dn: newDn, updated: report.updated, failed: report.failed };
  } finally {
    // Whatever became of the rewrite: the entry has its new name, and no
    // retry announces it
    if (source && !sameName)
      await cascade.hookBus.notifyAndWait(
        'onReferencesRewritten',
        dn,
        newDn,
        changeContext(req)
      );
  }
}

/**
 * Answer a rename: 200 when every reference was rewritten, 207 naming what
 * was not. The rename is a fact either way: an error would describe a
 * directory that does not exist.
 */
export function sendRenameOutcome(res: Response, outcome: RenameOutcome): void {
  const answer = {
    success: outcome.failed.length === 0,
    dn: outcome.dn,
    referencesUpdated: outcome.updated,
  };
  if (outcome.failed.length === 0) res.json(answer);
  else multiStatus(res, { ...answer, referencesFailed: outcome.failed });
}
