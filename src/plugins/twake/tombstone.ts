/**
 * @module plugins/twake/tombstone
 *
 * Turns the delete of an account into a tombstone: the entry stays, flagged
 * as deleted, dated, locked, with the reason and without the attributes the
 * deployment wants gone. The address it holds cannot be taken again until the
 * tombstone is erased.
 *
 * SCIM treats a tombstone as gone. Erasing removes the entry and its group
 * memberships, once the deletion is old enough or when forced, and announces
 * nothing: the deletion already did.
 *
 * See `docs/usage/plugins/integrations/tombstone.md`.
 */
import { AsyncLocalStorage } from 'async_hooks';

import { Type } from '@sinclair/typebox';
import type { Express, Request, Response } from 'express';

import DmPlugin, { defineRoute, type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import type { Hooks } from '../../hooks.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../lib/errors.js';
import { prefixCoversPath } from '../../lib/auth/base.js';
import { changeContext } from '../../lib/changeContext.js';
import type { AttributesList, SearchResult } from '../../lib/ldapActions.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import { PpolicyLockCheck } from '../../lib/ppolicyLock.js';
import {
  escapeLdapFilter,
  isDnInBranch,
  normalizeDn,
} from '../../lib/utils.js';
import { scimOptionsOf } from '../scim/scim.options.js';

import {
  first,
  formatDeletedAt,
  isTombstone,
  lifecycleAttributes,
  parseDeletedAt,
  valueOf,
  type LifecycleAttributes,
} from './lifecycleAttributes.js';
import {
  twakeTombstoneOptions,
  twakeTombstoneOptionsOf,
} from './twakeTombstone.options.js';

const REASON = /^[A-Za-z0-9_.-]{1,64}$/;

export const EraseTombstoneBody = Type.Object({
  dn: Type.String(),
  force: Type.Optional(Type.Boolean()),
});

export const EraseTombstoneResponse = Type.Object({
  success: Type.Boolean(),
});

export default class TwakeTombstone extends DmPlugin {
  static optionDefinitions = twakeTombstoneOptions;

  name = 'twakeTombstone';
  roles: Role[] = ['consistency', 'api'] as const;

  private readonly attrs: LifecycleAttributes;
  private readonly lockCheck: PpolicyLockCheck;
  /** The attributes only a delete writes, lowercased. */
  private readonly marks: string[];
  private readonly patterns: RegExp[];
  private readonly defaultReason: string;
  private readonly reasonHeader: string;
  private readonly reasons: string[];
  private readonly clearAttributes: string[];
  private readonly eraseMinAge: number;
  private readonly groupBases: string[];
  private readonly scimPrefix: string;

  /** Deletes asked for through {@link tombstone}, with their reason. */
  private readonly reasonFor = new Map<string, string>();
  /** Entries being erased: their delete must reach the directory. */
  private readonly erasing = new Set<string>();
  /** Set while this plugin writes a tombstone: not a caller's modify. */
  private readonly writing = new AsyncLocalStorage<true>();

  constructor(server: DM) {
    super(server);
    const settings = twakeTombstoneOptionsOf(server.config);
    this.attrs = lifecycleAttributes(server.config);
    this.lockCheck = new PpolicyLockCheck(
      server.ldap,
      this.logger,
      this.attrs.lock,
      () => this.config.ppolicy_default_dn
    );
    if (!this.attrs.deleted)
      throw new Error(
        `${this.name}: --twake-lifecycle-deleted-attribute is required`
      );
    this.marks = [this.attrs.deleted, this.attrs.deletedAt, this.attrs.reason]
      .filter(Boolean)
      .map(a => a.toLowerCase());
    // Operator configuration, not request data: the option holds DN regular
    // expressions by design, see the tombstone documentation.
    this.patterns = settings.twake_tombstone_dn.map(p => new RegExp(p, 'i'));
    this.reasons = settings.twake_tombstone_reasons;
    this.defaultReason = this.checkReason(
      settings.twake_tombstone_default_reason
    );
    this.reasonHeader = settings.twake_tombstone_reason_header.toLowerCase();
    this.clearAttributes = settings.twake_tombstone_clear_attributes;
    this.eraseMinAge = settings.twake_tombstone_erase_min_age;
    this.groupBases = settings.twake_tombstone_group_bases.length
      ? settings.twake_tombstone_group_bases
      : [server.config.ldap_group_base || server.config.ldap_base || ''];
    this.scimPrefix = scimOptionsOf(server.config).scim_prefix;
    if (this.patterns.length === 0)
      this.logger.warn(
        `${this.name}: --twake-tombstone-dn is empty, every delete stays a delete`
      );
    if (!this.attrs.deletedAt)
      this.logger.warn(
        `${this.name}: --twake-lifecycle-deleted-at-attribute is empty, ` +
          'tombstones are not dated: an erase needs force, and a deletion ' +
          'cannot be replayed with its date'
      );
  }

  /**
   * Last in the delete and add chains: a plugin that may refuse the request
   * judges it before a tombstone is written or erased.
   */
  afterLoad(): void {
    for (const name of ['ldapdeleterequest', 'ldapaddrequest'] as const) {
      const own = this.hooks?.[name];
      if (own) this.hookBus.toLast(name, own);
    }
  }

  hooks: Hooks = {
    ldapdeleterequest: async ([dn, req]) => {
      const kept: string[] = [];
      for (const one of Array.isArray(dn) ? dn : [dn]) {
        if (!this.erasing.has(one)) {
          const entry = await this.read(one);
          // An expression written with an escape or a doubled space may match
          // only the stored spelling: the directory answers the DN with the
          // client's spacing folded away, even when it accepted that spacing.
          if (
            entry &&
            (this.matches(one) || this.matches(entry.dn as string))
          ) {
            await this.writeTombstone(one, entry, this.reasonOf(one, req), req);
            continue;
          }
        }
        kept.push(one);
      }
      return [kept, req];
    },

    // A tombstone is made by a judged delete only: a modify making one would
    // announce a deletion without the delete right, one rewriting its marks
    // would revive the account unannounced. The lock stays the caller's, and
    // so do these attributes on a live account, whatever else they hold.
    ldapmodifyrequest: async ([dn, changes, op, req]) => {
      if (!req || this.writing.getStore()) return [dn, changes, op, req];
      // A name may still carry `;binary`, the one option a write keeps
      const bare = (name: string): string => name.split(';')[0];
      const written = [changes.add, changes.replace, changes.delete].flatMap(
        set => (Array.isArray(set) ? set : Object.keys(set ?? {}))
      );
      if (!written.some(a => this.marks.includes(bare(a).toLowerCase())))
        return [dn, changes, op, req];
      const entry = await this.read(dn);
      if (!entry || !(this.matches(dn) || this.matches(entry.dn as string)))
        return [dn, changes, op, req];
      const makesOne = [changes.add, changes.replace].some(
        set =>
          set &&
          isTombstone(
            Object.fromEntries(
              Object.entries(set).map(([name, value]) => [bare(name), value])
            ),
            this.attrs
          )
      );
      if (makesOne || isTombstone(entry, this.attrs))
        throw new ForbiddenError(
          `The deletion attributes of ${dn} are written by its delete only`
        );
      return [dn, changes, op, req];
    },

    // The modify guard holds only where the expressions match, so a rename
    // could step around it: a tombstone taken out of them is revived by a
    // plain modify and brought back, an entry given the deleted value outside
    // them becomes a tombstone once brought in. A tombstone is not renamed,
    // and the deleted value does not enter a matched DN by a rename.
    ldaprenamerequest: async ([dn, newDn, req]) => {
      if (!req || this.patterns.length === 0) return [dn, newDn, req];
      const entry = await this.read(dn);
      if (
        entry &&
        isTombstone(entry, this.attrs) &&
        (this.matches(dn) ||
          this.matches(entry.dn as string) ||
          this.matches(newDn))
      )
        throw new ForbiddenError(
          `${dn} holds the deleted value: a rename may not make or move a tombstone`
        );
      return [dn, newDn, req];
    },

    ldapaddrequest: async ([dn, entry, req]) => {
      if (this.isScim(req) && this.matches(dn)) {
        const existing = await this.read(dn);
        if (existing && isTombstone(existing, this.attrs))
          await this.replace(dn, existing, req!);
      }
      return [dn, entry, req];
    },

    ldapsearchrequest: ([base, opts, req]) => {
      if (!this.isScim(req)) return [base, opts, req];
      const filter = opts.filter || '(objectClass=*)';
      const hidden = `(!(${this.attrs.deleted}=${escapeLdapFilter(this.attrs.deletedValue)}))`;
      return [
        base,
        {
          ...opts,
          filter: `(&${String(filter).startsWith('(') ? String(filter) : `(${String(filter)})`}${hidden})`,
        },
        req,
      ];
    },
  };

  api(app: Express): void {
    /**
     * @openapi
     * summary: Erase a tombstone
     * description: |
     *   Removes a deleted account for good, with its group memberships. Its
     *   deletion date must be readable and older than
     *   `--twake-tombstone-erase-min-age`, unless `force` is true. Nothing is
     *   published.
     * tags:
     *   - Twake
     * requestBody:
     *   required: true
     *   content:
     *     application/json:
     *       schema:
     *         type: object
     *         required: [dn]
     *         properties:
     *           dn: { type: string }
     *           force: { type: boolean, default: false }
     * responses:
     *   '200':
     *     description: Erased.
     *     content:
     *       application/json:
     *         example: { success: true }
     *   '404':
     *     description: No tombstone at this DN.
     *   '409':
     *     description: The deletion is too recent, or its date cannot be read, and `force` is not set.
     */
    defineRoute(app, {
      method: 'post',
      path: `${this.config.api_prefix}/v1/twake/tombstones/erase`,
      body: EraseTombstoneBody,
      responses: { 200: EraseTombstoneResponse },
      handler: async ({ req, res, body }) => {
        await this.erase(body.dn, { force: body.force === true, req });
        res.json({ success: true });
      },
    });
  }

  /**
   * Delete an entry as a tombstone recording this reason. Goes through the
   * directory's delete, so every plugin judging deletes judges this one.
   */
  async tombstone(dn: string, reason: string, req?: Request): Promise<void> {
    if (!this.matches(dn))
      throw new BadRequestError(
        `${dn} is not an entry that becomes a tombstone`
      );
    this.reasonFor.set(dn, this.checkReason(reason));
    try {
      await this.server.ldap.delete(dn, req);
    } finally {
      this.reasonFor.delete(dn);
    }
  }

  /**
   * Remove a tombstone and its group memberships. Refused when its deletion
   * date is unreadable or younger than the configured age, unless forced.
   */
  async erase(
    dn: string,
    { force = false, req }: { force?: boolean; req?: Request } = {}
  ): Promise<void> {
    // Judged before the tombstone is read, as the server: whether there is
    // one, and since when, is not for a caller who may not erase it
    await this.server.ldap.authorize('ldapdeleterequest', [dn, req]);
    const entry = await this.read(dn);
    if (!entry || !isTombstone(entry, this.attrs))
      throw new NotFoundError(`No tombstone at ${dn}`);
    if (!force) {
      const raw = first(valueOf(entry, this.attrs.deletedAt));
      const at = raw && parseDeletedAt(raw);
      if (!at)
        throw new ConflictError(
          `${dn} holds no readable deletion date (--twake-lifecycle-deleted-at-attribute); force it to erase now`
        );
      if (Date.now() - at.getTime() < this.eraseMinAge * 1000)
        throw new ConflictError(
          `${dn} was deleted less than ${this.eraseMinAge} seconds ago; force it to erase now`
        );
    }
    this.erasing.add(dn);
    try {
      await this.server.ldap.delete(dn, req);
    } finally {
      this.erasing.delete(dn);
    }
    // Only once the delete has been judged and has landed: a refused erase
    // keeps the memberships.
    await this.leaveGroups(dn);
    this.logger.info({ plugin: this.name, event: 'erase', dn, force });
  }

  /**
   * Whether a delete of this DN, asked for now, writes a tombstone instead of
   * reaching the directory: not when it erases one.
   */
  keeps(dn: string): boolean {
    return !this.erasing.has(dn) && this.matches(dn);
  }

  /**
   * core/ldap/trash moves a deleted entry away before this plugin, last in
   * the delete chain, sees it: no tombstone would be written, and an erase
   * would move the tombstone instead of removing it.
   */
  assertComposition(): void {
    if (!this.server.loadedPlugins.trash) return;
    // Read as core/ldap/trash reads it, none meaning every branch
    const watched = String(this.config.trash_watched_bases || '')
      .split(';')
      .map(base => base.trim())
      .filter(Boolean);
    const clash = this.patterns.filter(p => {
      const branch = p.source.replace(/\$$/, '');
      return (
        watched.length === 0 ||
        watched.some(
          base => isDnInBranch(branch, base) || isDnInBranch(base, branch)
        )
      );
    });
    if (clash.length)
      throw new Error(
        `${this.name}: core/ldap/trash watches the branch of ${clash
          .map(p => p.source)
          .join(', ')}, and would move those entries instead of leaving ` +
          `a tombstone. Leave that branch out of --trash-watched-bases, or ` +
          `load one of the two plugins only`
      );
  }

  /**
   * Erase a tombstone so a SCIM create can take its identity. The directory
   * may still refuse the add; the tombstone and its memberships are then put
   * back once the response is sent.
   */
  private async replace(
    dn: string,
    tombstone: AttributesList,
    req: Request
  ): Promise<void> {
    const groups = await this.groupsOf(dn);
    const dummy = this.config.group_dummy_user;
    const placeholders = new Set(dummy ? await this.groupsOf(dummy) : []);
    await this.erase(dn, { force: true, req });
    const res = req.res;
    if (!res) return;
    // Not on 'close': it also fires when the client goes away, possibly
    // before the add is issued, and 'finish' then never fires at all. The
    // handler ends the response once the add has settled, client or not.
    const end = res.end.bind(res);
    res.end = ((...args: unknown[]) => {
      res.end = end;
      const ended = (end as (...a: unknown[]) => Response)(...args);
      this.restore(dn, tombstone, groups, placeholders).catch((err: unknown) =>
        this.logger.error({
          plugin: this.name,
          event: 'restore',
          dn,
          error: String(err),
        })
      );
      return ended;
    }) as typeof end;
  }

  /**
   * Put back a tombstone the add did not replace, with its memberships. A
   * group the erase left holding only the placeholder loses it again.
   */
  private async restore(
    dn: string,
    tombstone: AttributesList,
    groups: string[],
    placeholders: Set<string>
  ): Promise<void> {
    if (await this.read(dn)) return;
    // ldapts lists an attribute asked for by name even when the entry has
    // none, and an add refuses an attribute without values.
    const attributes = Object.fromEntries(
      Object.entries(tombstone).filter(
        ([name, value]) =>
          name !== 'dn' && !(Array.isArray(value) && value.length === 0)
      )
    );
    // As the server: the tombstone of a judged delete is the server's bookkeeping
    await this.server.ldap.system.add(dn, attributes);
    const dummy = this.config.group_dummy_user;
    for (const group of groups) {
      // As the server: the tombstone of a judged delete is the server's bookkeeping
      await this.server.ldap.system.modify(group, { add: { member: dn } });
      if (!dummy || placeholders.has(group)) continue;
      // As the server: the tombstone of a judged delete is the server's bookkeeping
      await this.server.ldap.system
        .modify(group, { delete: { member: dummy } })
        .catch((err: unknown) => {
          // No placeholder: the group was not left empty.
          if (extractLdapCode(err) !== 16) throw err;
        });
    }
    this.logger.warn({ plugin: this.name, event: 'restore', dn });
  }

  /**
   * Whether this DN names an entry the expressions keep. A client may spell
   * the DN differently from the expression; the directory stores the entry
   * at its canonical DN, so the expressions read that too. The DN as sent is
   * still tried: an expression written with the directory's own spelling
   * (`\2C`, a doubled space) matches only that form.
   */
  private matches(dn: string): boolean {
    if (this.patterns.some(p => p.test(dn))) return true;
    let canonical: string;
    try {
      canonical = normalizeDn(dn);
    } catch {
      return false;
    }
    return this.patterns.some(p => p.test(canonical));
  }

  private isScim(req?: Request): boolean {
    // The parsed path, as the router matched it: the raw URL of a request
    // line in absolute form starts with a scheme, not with the prefix
    return (
      typeof req?.path === 'string' &&
      prefixCoversPath(this.scimPrefix, `${req.baseUrl ?? ''}${req.path}`)
    );
  }

  private checkReason(reason: string): string {
    const ok = this.reasons.length
      ? this.reasons.includes(reason)
      : REASON.test(reason);
    if (!ok)
      throw new BadRequestError(
        `Unknown deletion reason "${reason}"${this.reasons.length ? `; known: ${this.reasons.join(', ')}` : ''}`
      );
    return reason;
  }

  private reasonOf(dn: string, req?: Request): string {
    const given = this.reasonFor.get(dn);
    if (given) return given;
    const header = req?.headers?.[this.reasonHeader];
    const value = Array.isArray(header) ? header[0] : header;
    return value ? this.checkReason(value) : this.defaultReason;
  }

  private async read(dn: string): Promise<AttributesList | undefined> {
    try {
      // As the server: the tombstone of a judged delete is the server's bookkeeping
      // Named, so an operational lock or deletion date is read too
      const res = (await this.server.ldap.system.search(
        {
          paged: false,
          scope: 'base',
          attributes: ['*', this.attrs.lock, this.attrs.deletedAt].filter(
            Boolean
          ),
        },
        dn
      )) as SearchResult;
      return res.searchEntries[0];
    } catch (err) {
      const code = extractLdapCode(err);
      if (code === 32) return undefined;
      if (code === 34) throw new BadRequestError(`Invalid DN: ${dn}`);
      throw err;
    }
  }

  private async writeTombstone(
    dn: string,
    entry: AttributesList,
    reason: string,
    req?: Request
  ): Promise<void> {
    const { attrs } = this;
    if (isTombstone(entry, attrs)) {
      // Deleting a tombstone again writes nothing, and a write changing
      // nothing announces nothing: say so to whoever replays the deletion,
      // with the date the first deletion wrote.
      this.hookBus.notify('twakedeletionreplay', dn, entry, changeContext(req));
      this.logger.info({ plugin: this.name, event: 'replay', dn });
      return;
    }
    const replace: AttributesList = {
      [attrs.deleted]: attrs.deletedValue,
      [attrs.lock]: attrs.lockValue,
    };
    if (attrs.deletedAt)
      replace[attrs.deletedAt] = formatDeletedAt(
        new Date(),
        attrs.deletedAtFormat
      );
    if (attrs.reason) replace[attrs.reason] = reason;
    const clear = this.clearAttributes.filter(
      a => valueOf(entry, a) !== undefined
    );
    // Announced as the deleting request, not authorized as it: the delete
    // already was, and a caller may hold delete rights without write ones.
    await this.writing.run(true, () =>
      this.server.ldap.modify(
        dn,
        clear.length ? { replace, delete: clear } : { replace },
        undefined,
        { context: changeContext(req) }
      )
    );
    this.logger.info({ plugin: this.name, event: 'tombstone', dn, reason });
    await this.lockCheck.check(dn);
  }

  private async groupsOf(dn: string): Promise<string[]> {
    const found: string[] = [];
    for (const base of this.groupBases.filter(Boolean)) {
      try {
        // As the server: the tombstone of a judged delete is the server's bookkeeping.
        // Trashed groups under this base too: restored, one would hand the
        // membership to the next account taking this identity
        const groups = (await this.server.ldap.system.search(
          {
            paged: false,
            scope: 'sub',
            filter: `(member=${escapeLdapFilter(dn)})`,
            attributes: ['dn'],
            includeTrash: true,
          },
          base
        )) as SearchResult;
        found.push(...groups.searchEntries.map(g => g.dn));
      } catch (err) {
        if (extractLdapCode(err) !== 32) throw err;
      }
    }
    return found;
  }

  private async leaveGroups(dn: string): Promise<void> {
    for (const group of await this.groupsOf(dn))
      await this.leaveGroup(group, dn);
  }

  /**
   * core/ldap/groups and refint clean the same memberships once the delete
   * lands, so each outcome of a race with them counts as done.
   */
  private async leaveGroup(group: string, dn: string): Promise<void> {
    const dummy = this.config.group_dummy_user;
    let placeholder = false;
    for (let attempt = 0; ; attempt++) {
      try {
        // As the server: the tombstone of a judged delete is the server's bookkeeping
        await this.server.ldap.system.modify(
          group,
          placeholder
            ? { add: { member: dummy! }, delete: { member: dn } }
            : { delete: { member: dn } }
        );
        return;
      } catch (err) {
        const code = extractLdapCode(err);
        // Already removed.
        if (code === 16) return;
        if (attempt >= 2) throw err;
        // The last member of a groupOfNames hands its place to the
        // placeholder core/ldap/groups keeps in empty groups; one already
        // there means someone else did, and only the member is left to go.
        if (code === 65 && dummy) placeholder = true;
        else if (code === 20) placeholder = false;
        else throw err;
      }
    }
  }
}
