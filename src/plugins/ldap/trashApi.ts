/**
 * @module core/ldap/trashApi
 * @author Xavier Guimard <xguimard@linagora.com>
 *
 * List, restore and purge the entries the `core/ldap/trash` plugin moved to
 * the trash branch. The trash itself only moves entries away on deletion and
 * records, in the storage plugin, what a restore needs
 * ({@link module:lib/trashSnapshot}); this plugin serves them.
 *
 * Scope: a trashed entry is shown, restored or purged only to a caller who
 * could write it in the organization it was deleted from. That is judged by
 * the authorization plugins, on the entry's original DN, so the same rules
 * that governed the entry alive govern it in the trash. A caller who may not
 * manage it is answered as for an entry that is not there, never with a
 * refusal that would reveal the entry exists. The links a restore gives back,
 * recorded at the delete or still in the directory, count as if the entry
 * still had them: an account that administers a branch stays out of reach of
 * who may not write that branch.
 *
 * @group Plugins
 */
import { Type, type Static } from '@sinclair/typebox';
import type { Express, Request } from 'express';

import DmPlugin, {
  type Role,
  defineRoute,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
} from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import type { AttributesList, SearchResult } from '../../lib/ldapActions.js';
import { changeContext, type ChangeContext } from '../../lib/changeContext.js';
import { isAuthzRefusal } from '../../lib/errors.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import type Store from '../../lib/storage/store.js';
import {
  CREATED_AT_ATTRIBUTE,
  ENTRY_ID_ATTRIBUTE,
  HAS_CHILDREN_ATTRIBUTE,
  TRASHED_AT_ATTRIBUTE,
  createdAtOf,
  deletedAtOf,
  trashDnOfId,
  trashedAtOf,
  trashOriginOf,
  trashSlotId,
} from '../../lib/trashSlot.js';
import {
  TRASH_SNAPSHOT_NAMESPACE,
  type TrashReference,
  type TrashSnapshot,
  decodeSnapshot,
  descriptionValues,
  parseTrashMetadata,
} from '../../lib/trashSnapshot.js';
import {
  entryKind,
  escapeLdapFilter,
  getRdn,
  isDnInBranch,
  normalizeDn,
  organizationLink,
  parseDn,
} from '../../lib/utils.js';
import type Storage from '../storage.js';

import type LdapEnterpriseRules from './enterpriseRules.js';
import type TrashPlugin from './trash.js';
import {
  isOrganizationEntry,
  organizationOptionsOf,
  trashOptionsOf,
} from './ldap.options.js';

export const TrashIdParams = Type.Object({
  id: Type.String({
    minLength: 1,
    description:
      'The trashed entry, as the listing gives it, e.g. uid=jdoe,ou=<key>',
  }),
});

export const TrashListQuery = Type.Object({
  organization: Type.Optional(
    Type.String({
      description: 'Keep only entries deleted from this organization (its DN).',
    })
  ),
  limit: Type.Optional(
    Type.Number({
      minimum: 1,
      description: 'The most entries to return (default 200).',
    })
  ),
  mail: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        'Keep only entries holding this address, as their mail or one of ' +
        'their aliases.',
    })
  ),
});

export const TrashRestoreBody = Type.Object(
  {
    organization: Type.Optional(
      Type.String({
        description:
          'The organization to attach the restored entry to (its DN). ' +
          'Defaults to the original one; required when that one is gone.',
      })
    ),
  },
  { additionalProperties: false }
);

export const TrashEntry = Type.Object({
  id: Type.String({
    description:
      'The entry within the trash (RDN and container), to pass to restore and purge.',
  }),
  originalDn: Type.String({ description: 'Where the entry will be restored.' }),
  kind: Type.Optional(
    Type.String({ description: "'account' or 'group', for the view's icon." })
  ),
  displayName: Type.Optional(
    Type.String({ description: 'The entry displayName, or its cn.' })
  ),
  mail: Type.Optional(Type.String({ description: 'The entry mail, if any.' })),
  deletedAt: Type.Optional(
    Type.String({ description: 'ISO 8601: when the entry entered the trash.' })
  ),
  deletedBy: Type.Optional(
    Type.String({
      description:
        'Who deleted it, as the request named the caller (the auth ' +
        'identity, a DN or uid per the auth plugin); absent without storage.',
    })
  ),
  organization: Type.Optional(
    Type.String({ description: 'The organization DN it was attached to.' })
  ),
});

export const TrashList = Type.Object({
  entries: Type.Array(TrashEntry),
  truncated: Type.Boolean({
    description:
      'Whether more entries the caller may manage matched than were returned.',
  }),
});

export const TrashError = Type.Object({
  error: Type.String(),
  code: Type.Optional(Type.String({ description: "e.g. 'unique'." })),
  attribute: Type.Optional(
    Type.String({ description: 'The field at fault, e.g. uid or mail.' })
  ),
  value: Type.Optional(Type.String({ description: 'The value at fault.' })),
});

export const TrashRestored = Type.Object({
  restored: Type.String(),
  missingReferences: Type.Optional(
    Type.Array(
      Type.Object({
        attribute: Type.String({
          description: 'The attribute that named the entry, e.g. member.',
        }),
        dn: Type.String({
          description: 'The entry that held the link, as it was then named.',
        }),
      }),
      {
        description:
          'The recorded links that could not be put back, on entries the ' +
          'caller may read or write; absent when there is none.',
      }
    )
  ),
  otherMissingReferences: Type.Optional(
    Type.Number({
      description:
        'How many more links could not be put back, on entries the caller ' +
        'cannot be shown to have access to; absent when there is none.',
    })
  ),
});
export const TrashPurged = Type.Object({ purged: Type.String() });

const DEFAULT_LIMIT = 200;
/** How many entries that cannot be judged are remembered as said */
const WARNED_MAX = 1000;

/** A recorded reference whose holder was found: `dn` is its DN now. */
interface FoundReference extends TrashReference {
  recorded: TrashReference;
  /** The holder as read, for the write to expect it, when it was. */
  holder?: AttributesList;
}

/** The recorded references, as they stand now. */
interface ResolvedReferences {
  found: FoundReference[];
  /** Those whose holder was not found, as recorded. */
  lost: TrashReference[];
}

/** What one request looked up: a listing meets the same holders again. */
class Lookup {
  /** The plugins judging references for its caller. */
  judges?: DmPlugin[];
  /** The entry at a DN, or null when there is none. */
  readonly byDn = new Map<string, AttributesList | null>();
  /** The live entry with an `entryUUID`, in lower case, or null. */
  readonly byId = new Map<string, AttributesList | null>();
}

export default class TrashApi extends DmPlugin {
  name = 'trashApi';
  roles: Role[] = ['api', 'configurable'] as const;
  configApiKey = 'trash';

  dependencies = { trash: 'core/ldap/trash' };

  private trashBase: string;
  private retentionDays: number;
  private storage: Storage | null = null;

  constructor(server: DM) {
    super(server);
    const settings = trashOptionsOf(this.config);
    this.trashBase = settings.trash_base;
    this.retentionDays = settings.trash_retention_days;
    if (!this.trashBase)
      throw new Error(
        'trashApi: needs the trash plugin configured — --trash-base is empty'
      );
  }

  getConfigApiData(): Record<string, unknown> {
    return {
      enabled: true,
      retentionDays: this.retentionDays,
      // Restore can only put memberships back when a snapshot was recorded,
      // which needs the storage plugin loaded.
      membershipRestore: this.snapshotStore() !== null,
      // Read off the trash plugin itself, so the console's promise of a
      // restore follows the very list the delete hook judges by
      base: this.trashBase,
      watchedBases: (this.server.loadedPlugins.trash as TrashPlugin).watched,
      endpoints: {
        list: `${this.config.api_prefix}/v1/trash`,
        restore: `${this.config.api_prefix}/v1/trash/:id/restore`,
        purge: `${this.config.api_prefix}/v1/trash/:id`,
      },
    };
  }

  api(app: Express): void {
    const prefix = `${this.config.api_prefix}/v1/trash`;

    defineRoute(app, {
      method: 'get',
      path: prefix,
      query: TrashListQuery,
      responses: { 200: { schema: TrashList, description: 'Trashed entries' } },
      summary: 'List trashed entries the caller may manage',
      tags: ['Trash'],
      handler: async ({ req, query, res }) => {
        res.json(
          await this.list(req, query.organization, query.limit, query.mail)
        );
      },
    });

    defineRoute(app, {
      method: 'post',
      path: `${prefix}/:id/restore`,
      params: TrashIdParams,
      body: TrashRestoreBody,
      responses: {
        200: { schema: TrashRestored, description: 'Entry restored' },
        403: { schema: TrashError, description: 'Organization not allowed' },
        404: { schema: TrashError, description: 'No such trashed entry' },
        409: {
          schema: TrashError,
          description:
            'Identifier or mail retaken, the original organization is ' +
            'gone and no organization was given, a restricted link ' +
            'names an entry gone meanwhile (code missingTarget), or ' +
            'another entry took its place in the trash',
        },
        503: {
          schema: TrashError,
          description:
            'Uniqueness, what the entry links to, or the links recorded ' +
            'for it could not be verified',
        },
      },
      summary: 'Restore a trashed entry to its organization',
      tags: ['Trash'],
      handler: async ({ req, params, body, res }) => {
        res.json(await this.restore(req, params.id, body.organization));
      },
    });

    defineRoute(app, {
      method: 'delete',
      path: `${prefix}/:id`,
      params: TrashIdParams,
      responses: {
        200: { schema: TrashPurged, description: 'Entry purged' },
        404: { schema: TrashError, description: 'No such trashed entry' },
        409: {
          schema: TrashError,
          description: 'Another entry took its place in the trash',
        },
        503: {
          schema: TrashError,
          description: 'The links recorded for the entry could not be read',
        },
      },
      summary: 'Purge a trashed entry now',
      tags: ['Trash'],
      handler: async ({ req, params, res }) => {
        res.json(await this.purge(req, params.id));
      },
    });

    this.logger.info(`Trash API registered at ${prefix}`);
  }

  /** The storage plugin's store, or null when none is loaded. */
  private snapshotStore(): Store | null {
    this.storage ??= this.requirePlugin<Storage>('storage');
    return this.storage ? this.storage.store : null;
  }

  /** The trash DN an id names, or a 400 when the id names no slot. */
  private trashDnOf(id: string): string {
    const trashDn = trashDnOfId(id, this.trashBase);
    if (!trashDn)
      throw new BadRequestError(
        `Trash id ${id} names no trashed entry: pass an id the listing gives`
      );
    return trashDn;
  }

  /**
   * Read a trashed entry, or null when it is not there: its user attributes,
   * and the same with the operational ones telling it from the next entry
   * filed there, for the write to expect it.
   */
  private async readTrashEntry(
    trashDn: string
  ): Promise<{ entry: AttributesList; stored: AttributesList } | null> {
    try {
      // As the server: the trash is the server's branch; the caller is judged
      // below on the entry's original DN, not on its place in the trash
      const result = (await this.server.ldap.system.search(
        {
          paged: false,
          scope: 'base',
          attributes: [
            '*',
            ENTRY_ID_ATTRIBUTE,
            TRASHED_AT_ATTRIBUTE,
            HAS_CHILDREN_ATTRIBUTE,
          ],
        },
        trashDn
      )) as SearchResult;
      const stored = result.searchEntries?.[0];
      if (!stored) return null;
      const entry = { ...stored };
      delete entry[ENTRY_ID_ATTRIBUTE];
      delete entry[TRASHED_AT_ATTRIBUTE];
      delete entry[HAS_CHILDREN_ATTRIBUTE];
      return { entry, stored };
    } catch {
      return null;
    }
  }

  /** The trashed entries a failure to judge was said about. */
  private readonly warned = new Set<string>();

  /**
   * Warn about an entry that cannot be judged, then say it at `debug` until it
   * can be: a console polling the listing would repeat it each time. Past
   * `WARNED_MAX` entries, all are forgotten.
   */
  private warnOnce(trashDn: string, message: string): void {
    const key = normalizeDn(trashDn);
    if (this.warned.has(key)) {
      this.logger.debug(message);
      return;
    }
    if (this.warned.size >= WARNED_MAX) this.warned.clear();
    this.warned.add(key);
    this.logger.warn(message);
  }

  /**
   * What the trash recorded about an entry, or undefined when it recorded
   * nothing or no storage is loaded.
   *
   * @throws ServiceUnavailableError when the record cannot be read: the
   *   entry may hold links its caller may not touch
   */
  private async snapshotOf(
    trashDn: string
  ): Promise<TrashSnapshot | undefined> {
    const store = this.snapshotStore();
    if (!store) return undefined;
    let reason = 'not a record this version can read';
    try {
      const value = await store.get(
        TRASH_SNAPSHOT_NAMESPACE,
        normalizeDn(trashDn)
      );
      if (value === null) return undefined;
      const snapshot = decodeSnapshot(value);
      if (snapshot) return snapshot;
    } catch (error) {
      reason = String(error);
    }
    this.warnOnce(
      trashDn,
      `Trash: could not read the links recorded for ${trashDn}: ${reason}`
    );
    throw new ServiceUnavailableError(
      'could not read the links recorded for this entry'
    );
  }

  /**
   * Where an entry came from, from the metadata the trash wrote on it. The
   * single source — not duplicated in the snapshot — so it is available with
   * or without the storage plugin.
   */
  private originalDnOf(
    entry: AttributesList,
    trashDn: string
  ): string | undefined {
    return trashOriginOf(entry.description, trashDn, this.trashBase);
  }

  /** The first value of an attribute, or undefined. */
  private firstOf(
    entry: AttributesList,
    attribute: string
  ): string | undefined {
    const value = entry[attribute];
    if (value === undefined || value === null) return undefined;
    const first = Array.isArray(value) ? value[0] : value;
    return first ? String(first) : undefined;
  }

  /** The organization the trashed entry still carries, from its link. */
  private organizationOf(entry: AttributesList): string | undefined {
    const linkAttr = this.config.ldap_organization_link_attribute;
    return linkAttr ? organizationLink(entry[linkAttr]) : undefined;
  }

  /** The entry's kind, shared with the audit so the two never disagree. */
  private kindOf(entry: AttributesList, originalDn: string): string {
    return entryKind(originalDn, entry, {
      groupBase: this.config.ldap_group_base,
      groupClasses: this.config.group_class,
      orgClasses: (this.config.ldap_organization_class ?? []).map(c =>
        c.toLowerCase()
      ),
    });
  }

  /**
   * What the trash recorded about the entry at `trashDn`, when the caller may
   * manage it: it may be written where it was deleted from, and so may an
   * account holding the links a restore gives back, to it and to the entries
   * below it. The snapshot is read and its links followed once, here: those
   * judged are those applied.
   *
   * @param stored the entry as read, operational attributes included
   * @param lookup what the request looked up so far
   * @param restoring whether the links are to be put back: otherwise they are
   *   followed only to be judged
   * @returns undefined when the caller may not manage it, to answer as for
   *   an entry that is not there
   * @throws ServiceUnavailableError when the snapshot or the links cannot be
   *   read
   */
  private async manageable(
    trashDn: string,
    originalDn: string,
    stored: AttributesList,
    req: Request,
    lookup: Lookup,
    restoring = false
  ): Promise<
    { snapshot?: TrashSnapshot; references: ResolvedReferences } | undefined
  > {
    if (!(await this.mayWrite(originalDn, stored, req))) return undefined;
    const snapshot = await this.snapshotOf(trashDn);
    const judge = async (
      dn: string,
      at: string,
      references: TrashReference[]
    ): Promise<void> => {
      for (const plugin of lookup.judges ?? [])
        await plugin.judgeReferences?.(dn, at, references, req);
    };
    try {
      lookup.judges ??= await this.judgesFor(req);
      const judged = lookup.judges.length > 0;
      const references = await this.resolveReferences(
        (judged || restoring) && snapshot ? snapshot.references : [],
        originalDn,
        deletedAtOf(stored, trashDn, this.trashBase),
        lookup,
        !judged
      );
      // Without an identifier, a holder renamed cannot be told from one gone
      const unknown = references.lost.filter(({ entryUUID }) => !entryUUID);
      await judge(originalDn, trashDn, [...references.found, ...unknown]);
      if (this.firstOf(stored, HAS_CHILDREN_ATTRIBUTE) !== 'FALSE')
        for (const below of await this.entriesBelow(trashDn, originalDn))
          await judge(below.dn, below.trashDn, []);
      this.warned.delete(normalizeDn(trashDn));
      return { snapshot, references };
    } catch (error) {
      if (isAuthzRefusal(error)) return undefined;
      this.warnOnce(
        trashDn,
        `Trash: could not judge the links of ${trashDn}: ${String(error)}`
      );
      throw new ServiceUnavailableError(
        'could not read the links a restore would give this entry back'
      );
    }
  }

  /** The plugins whose judgement of references may refuse this caller. */
  private async judgesFor(req: Request): Promise<DmPlugin[]> {
    const judges: DmPlugin[] = [];
    for (const plugin of Object.values(this.server.loadedPlugins))
      if (
        plugin.judgeReferences &&
        ((await plugin.needsReferences?.(req)) ?? true)
      )
        judges.push(plugin);
    return judges;
  }

  /**
   * Find the entries that held the recorded references, as they stand now: by
   * `entryUUID` wherever they were renamed or moved to, the trash left out.
   * One recorded without it is found at its DN, unless the entry there was
   * created after the delete, or in the same second: the directory dates to
   * the second, and a link lost is reported where one given to another entry
   * is not. The entry itself, and those below it, come back
   * with the restore.
   *
   * @param deletedAt when the entry was deleted, if known
   * @param tolerant whether a holder that cannot be looked up is lost: only
   *   when nothing judges the references
   * @throws when the directory cannot tell, unless `tolerant`
   */
  private async resolveReferences(
    references: TrashReference[],
    originalDn: string,
    deletedAt: Date | undefined,
    lookup: Lookup,
    tolerant: boolean
  ): Promise<ResolvedReferences> {
    const resolved: ResolvedReferences = { found: [], lost: [] };
    const attempt = async (reading: Promise<void>): Promise<void> => {
      try {
        await reading;
      } catch (error) {
        if (!tolerant) throw error;
        this.logger.warn(
          `Trash: could not look up what held a link to ${originalDn}: ${String(error)}`
        );
      }
    };
    const deletedSecond =
      deletedAt && new Date(Math.floor(deletedAt.getTime() / 1000) * 1000);
    const returning = ({ dn }: TrashReference): boolean =>
      isDnInBranch(dn, originalDn);
    const inPlace = ({
      dn,
      entryUUID,
    }: TrashReference): AttributesList | undefined => {
      const holder = lookup.byDn.get(dn);
      if (!holder || isDnInBranch(String(holder.dn), this.trashBase))
        return undefined;
      if (entryUUID)
        return this.idOf(holder) === entryUUID.toLowerCase()
          ? holder
          : undefined;
      const createdAt = createdAtOf(holder);
      return createdAt && deletedSecond && createdAt >= deletedSecond
        ? undefined
        : holder;
    };

    const others = references.filter(reference => !returning(reference));
    await Promise.all(
      [...new Set(others.map(({ dn }) => dn))].map(dn =>
        attempt(this.server.ldap.queryLimit(() => this.readHolder(dn, lookup)))
      )
    );
    await attempt(
      this.searchHolders(
        others
          .filter(reference => !inPlace(reference))
          .flatMap(({ entryUUID }) => entryUUID?.toLowerCase() ?? []),
        lookup
      )
    );
    for (const recorded of references) {
      const { dn, attribute, entryUUID } = recorded;
      if (returning(recorded)) {
        resolved.found.push({
          dn,
          attribute,
          recorded,
          ...(entryUUID ? { holder: { [ENTRY_ID_ATTRIBUTE]: entryUUID } } : {}),
        });
        continue;
      }
      const holder =
        inPlace(recorded) ??
        (entryUUID && lookup.byId.get(entryUUID.toLowerCase()));
      if (holder)
        resolved.found.push({
          dn: String(holder.dn),
          attribute,
          recorded,
          holder,
        });
      else resolved.lost.push(recorded);
    }
    return resolved;
  }

  /** The `entryUUID` of an entry, in lower case, or undefined. */
  private idOf(entry: AttributesList): string | undefined {
    return this.firstOf(entry, ENTRY_ID_ATTRIBUTE)?.toLowerCase();
  }

  /** Read the entry at a recorded DN, unless the request did. */
  private async readHolder(dn: string, { byDn }: Lookup): Promise<void> {
    if (byDn.has(dn)) return;
    try {
      // As the server: what is found is judged before anything is written
      const result = (await this.server.ldap.system.search(
        {
          paged: false,
          scope: 'base',
          attributes: [ENTRY_ID_ATTRIBUTE, CREATED_AT_ATTRIBUTE],
        },
        dn
      )) as SearchResult;
      byDn.set(dn, result.searchEntries?.[0] ?? null);
    } catch (error) {
      if (extractLdapCode(error) !== 32) throw error;
      byDn.set(dn, null);
    }
  }

  /** Search the live entries with these ids, but those the request did. */
  private async searchHolders(ids: string[], { byId }: Lookup): Promise<void> {
    const wanted = [...new Set(ids)].filter(id => !byId.has(id));
    if (wanted.length === 0) return;
    const terms = wanted
      .map(id => `(${ENTRY_ID_ATTRIBUTE}=${escapeLdapFilter(id)})`)
      .join('');
    // As the server: what is found is judged before anything is written
    const result = (await this.server.ldap.system.search(
      {
        paged: false,
        scope: 'sub',
        filter: `(|${terms})`,
        attributes: [ENTRY_ID_ATTRIBUTE],
      },
      this.server.ldap.base
    )) as SearchResult;
    for (const id of wanted) byId.set(id, null);
    for (const entry of result.searchEntries) {
      const id = this.idOf(entry);
      if (id) byId.set(id, entry);
    }
  }

  /**
   * The entries below a trashed one: the move takes a subtree along, and a
   * restore brings it back.
   *
   * @returns the DN each had, and the one it has in the trash
   */
  private async entriesBelow(
    trashDn: string,
    originalDn: string
  ): Promise<{ dn: string; trashDn: string }[]> {
    // As the server: the trash is nobody's branch; what is found is judged
    const result = (await this.server.ldap.system.search(
      { paged: false, scope: 'sub', attributes: ['1.1'] },
      trashDn
    )) as SearchResult;
    const depth = parseDn(trashDn).length;
    return result.searchEntries
      .map(entry => ({ trashDn: entry.dn, rdns: parseDn(entry.dn) }))
      .filter(({ rdns }) => rdns.length > depth)
      .map(({ trashDn: at, rdns }) => ({
        dn: [...rdns.slice(0, -depth), originalDn].join(','),
        trashDn: at,
      }));
  }

  /**
   * The entry an id names, judged for the caller, with all a write needs.
   *
   * @throws NotFoundError when it is not there, or not the caller's to
   *   manage. An entry whose original location is unknown cannot be judged,
   *   so it is answered as absent too.
   * @throws ServiceUnavailableError when its snapshot cannot be read
   */
  private async judged(
    req: Request,
    id: string,
    restoring = false
  ): Promise<{
    trashDn: string;
    originalDn: string;
    entry: AttributesList;
    stored: AttributesList;
    snapshot?: TrashSnapshot;
    references: ResolvedReferences;
  }> {
    const trashDn = this.trashDnOf(id);
    const read = await this.readTrashEntry(trashDn);
    const originalDn = read && this.originalDnOf(read.entry, trashDn);
    const managed =
      originalDn &&
      (await this.manageable(
        trashDn,
        originalDn,
        read.stored,
        req,
        new Lookup(),
        restoring
      ));
    if (!managed) throw new NotFoundError(`No trashed entry ${id}`);
    return { trashDn, originalDn, ...read, ...managed };
  }

  /**
   * Whether the caller may write the entry in the organization it was deleted
   * from, judged as creating it there: the authorization plugins refuse with a
   * 403 we turn into "not there", so neither the entry nor its organization is
   * revealed to a caller who may not write it.
   */
  private async mayWrite(
    originalDn: string,
    entry: AttributesList,
    req: Request
  ): Promise<boolean> {
    const attributes = { ...entry };
    delete attributes.dn;
    // Operational attributes, which no create carries: without them, the
    // listing, the restore and the purge judge the same entry
    delete attributes[ENTRY_ID_ATTRIBUTE];
    delete attributes[TRASHED_AT_ATTRIBUTE];
    delete attributes[HAS_CHILDREN_ATTRIBUTE];
    try {
      await this.server.ldap.authorize('ldapaddrequest', [
        originalDn,
        attributes,
        req,
      ]);
      return true;
    } catch (error) {
      if (isAuthzRefusal(error)) return false;
      throw error;
    }
  }

  /**
   * The id of a trashed entry, when the caller of a request may manage it,
   * as the listing would give it to them; nothing otherwise. What a refusal
   * on a value the entry holds may tell, so that the caller can restore or
   * purge it, without telling anyone else where the value is held.
   *
   * @param trashDn the entry, in the trash
   * @param req the request refused
   * @returns its id, or undefined
   */
  async manageableId(
    trashDn: string,
    req: Request
  ): Promise<string | undefined> {
    const id = trashSlotId(trashDn, this.trashBase);
    if (id === undefined) return undefined;
    try {
      const read = await this.readTrashEntry(trashDn);
      const originalDn = read && this.originalDnOf(read.entry, trashDn);
      if (!read || !originalDn) return undefined;
      return (await this.manageable(
        trashDn,
        originalDn,
        read.stored,
        req,
        new Lookup()
      ))
        ? id
        : undefined;
    } catch (error) {
      // A hint, never a reason to fail the refusal it adds to
      this.logger.warn(`Trash: could not judge ${trashDn}: ${String(error)}`);
      return undefined;
    }
  }

  /** The filter matching an address as a mail or an alias. */
  private mailFilter(mail: string): string {
    const attributes = [
      this.config.mail_attribute || 'mail',
      this.config.alias_attribute,
    ].filter((a): a is string => Boolean(a));
    const terms = attributes
      .map(a => `(${a}=${escapeLdapFilter(mail)})`)
      .join('');
    return attributes.length > 1 ? `(|${terms})` : terms;
  }

  private async list(
    req: Request,
    organization: string | undefined,
    limit: number | undefined,
    mail?: string
  ): Promise<{
    entries: TrashSnapshotView[];
    truncated: boolean;
  }> {
    const max = limit ?? DEFAULT_LIMIT;
    let result: SearchResult;
    try {
      // As the server: the trash is nobody's branch; each entry is judged below
      result = (await this.server.ldap.system.search(
        {
          paged: false,
          scope: 'sub',
          attributes: ['*', TRASHED_AT_ATTRIBUTE, HAS_CHILDREN_ATTRIBUTE],
          ...(mail ? { filter: this.mailFilter(mail) } : {}),
        },
        this.trashBase
      )) as SearchResult;
    } catch {
      return { entries: [], truncated: false };
    }
    const wanted = organization ? normalizeDn(organization) : undefined;
    const entries: TrashSnapshotView[] = [];
    const lookup = new Lookup();
    let truncated = false;
    for (const entry of result.searchEntries ?? []) {
      const trashDn = String(entry.dn);
      const id = trashSlotId(trashDn, this.trashBase);
      if (id === undefined) continue;
      let view: TrashSnapshotView | undefined;
      try {
        const originalDn = this.originalDnOf(entry, trashDn);
        if (!originalDn) continue;
        const org = this.organizationOf(entry);
        if (wanted && (!org || normalizeDn(org) !== wanted)) continue;
        const managed = await this.manageable(
          trashDn,
          originalDn,
          entry,
          req,
          lookup
        );
        if (!managed) continue;
        // deletedBy is the only field the entry does not carry; the rest is
        // read from the entry, so the listing is the same with or without
        // the storage plugin.
        const { snapshot } = managed;
        view = {
          id,
          originalDn,
          kind: this.kindOf(entry, originalDn),
          deletedAt: trashedAtOf(entry)?.toISOString(),
          ...(this.displayNameOf(entry)
            ? { displayName: this.displayNameOf(entry) }
            : {}),
          ...(this.firstOf(entry, this.config.mail_attribute || 'mail')
            ? {
                mail: this.firstOf(entry, this.config.mail_attribute || 'mail'),
              }
            : {}),
          ...(snapshot?.deletedBy ? { deletedBy: snapshot.deletedBy } : {}),
          ...(org ? { organization: org } : {}),
        };
      } catch (error) {
        // One unreadable entry must not fail the whole listing: skip it, and
        // keep it out rather than in — a management view fails closed.
        this.warnOnce(
          trashDn,
          `Trash: skipping ${trashDn} in listing: ${String(error)}`
        );
        continue;
      }
      if (entries.length >= max) {
        truncated = true;
        break;
      }
      entries.push(view);
    }
    return { entries, truncated };
  }

  /** The entry's displayName, or its cn. */
  private displayNameOf(entry: AttributesList): string | undefined {
    return this.firstOf(entry, 'displayName') ?? this.firstOf(entry, 'cn');
  }

  private async restore(
    req: Request,
    id: string,
    organization: string | undefined
  ): Promise<Static<typeof TrashRestored>> {
    const { trashDn, originalDn, entry, stored, references } =
      await this.judged(req, id, true);

    const linkAttr = this.config.ldap_organization_link_attribute;
    // Attaching the entry to another organization is only allowed before the
    // move, judged as the caller and checked to exist, so the restore never
    // silently lands the entry back in its old organization or a dangling one.
    if (organization && linkAttr)
      await this.assertCanAttach(
        originalDn,
        entry,
        organization,
        linkAttr,
        req
      );
    else await this.assertOrganizationKept(originalDn, entry);

    // A link replaced above is not the entry's to keep
    const missing = await this.missingTargets(
      originalDn,
      entry,
      organization ? linkAttr : undefined
    );

    // Held until the entry is back in place, so a concurrent restore or write
    // cannot take a value this one just found free (the move enforces none).
    const releaseUnique = await this.assertFree(originalDn, entry);
    // The move and the writes below run as the server, so their change context
    // would be empty; the real caller is named so a restore — and the purge
    // below — is audited with the actor who asked for it.
    const context = changeContext(req);
    try {
      // Restore is privileged and already judged above; the move and the
      // writes below are the server's, like the strip that trashing did.
      // Only the entry judged is moved: a delete may have replaced it since.
      // eslint-disable-next-line no-restricted-syntax
      await this.server.ldap.system.move(trashDn, originalDn, undefined, {
        context,
        expected: stored,
      });

      if (organization && linkAttr)
        await this.server.ldap.system.modify(
          originalDn,
          { replace: { [linkAttr]: organization } },
          undefined,
          { context }
        );

      await this.stripTrashMetadata(originalDn, entry, context);

      await this.dropMissingTargets(originalDn, missing, context);

      const lost = await this.reapplyReferences(
        references,
        originalDn,
        context
      );

      const store = this.snapshotStore();
      if (store)
        await store
          .delete(TRASH_SNAPSHOT_NAMESPACE, normalizeDn(trashDn))
          .catch(() => undefined);

      this.logger.info(`Trash: restored ${originalDn}`);
      return {
        restored: originalDn,
        ...(await this.missingReferences(lost, req)),
      };
    } finally {
      releaseUnique();
    }
  }

  /**
   * Refuse, before the move, a restore into an organization the caller may not
   * write to or that does not exist. Judged as the caller would be judged
   * creating the entry there, so the trash grants nothing the caller lacks.
   */
  private async assertCanAttach(
    originalDn: string,
    entry: AttributesList,
    organization: string,
    linkAttr: string,
    req: Request
  ): Promise<void> {
    if (
      !(await this.mayWrite(
        originalDn,
        { ...entry, [linkAttr]: organization },
        req
      ))
    )
      throw new ForbiddenError(
        `Cannot restore ${originalDn} into ${organization}`
      );
    if (!(await this.isOrganization(organization)))
      throw new BadRequestError(
        `${organization} is not an organization to restore into`
      );
  }

  /**
   * Refuse a restore with the stored link when that organization is gone:
   * the entry would come back attached to nothing a console lists, out of
   * every local administrator's reach. Called once the caller is known to
   * manage the entry, so the answer reveals nothing to anyone else.
   */
  private async assertOrganizationKept(
    originalDn: string,
    entry: AttributesList
  ): Promise<void> {
    const linked = this.organizationOf(entry);
    if (linked && !(await this.isOrganization(linked)))
      throw new ConflictError(
        `Cannot restore ${originalDn}: its organization ${linked} no longer exists, name the organization to restore it into`
      );
  }

  /**
   * Whether a DN names an organization: it sits under `--ldap-top-organization`
   * and carries one of `--ldap-organization-class`. Checked before a re-home so
   * the link cannot be pointed at an ordinary entry (a user DN), and so the
   * post-move link write is not refused after the move already happened.
   */
  private async isOrganization(dn: string): Promise<boolean> {
    try {
      const result = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['objectClass'] },
        dn
      )) as SearchResult;
      return isOrganizationEntry(
        dn,
        result.searchEntries?.[0]?.objectClass,
        organizationOptionsOf(this.config)
      );
    } catch {
      return false;
    }
  }

  /**
   * Take the trash's own metadata line(s) back out of the restored entry's
   * description, leaving the values the entry already carried. The trash adds
   * its line rather than replacing the description, so this never removes a
   * value the entry held — and it needs no snapshot, so it works with or
   * without the storage plugin.
   */
  private async stripTrashMetadata(
    originalDn: string,
    entry: AttributesList,
    context: ChangeContext
  ): Promise<void> {
    const lines = descriptionValues(entry.description).filter(value =>
      parseTrashMetadata(value)
    );
    if (lines.length === 0) return;
    try {
      // Bookkeeping: unstamping the trash's own line is not an edit the caller
      // made, so the audit records the restore (the move) and not this.
      await this.server.ldap.system.modify(
        originalDn,
        { delete: { description: lines } },
        undefined,
        { context: { ...context, bookkeeping: true } }
      );
    } catch (error) {
      this.logger.warn(
        `Trash: restored ${originalDn} but could not drop its trash metadata: ${String(error)}`
      );
    }
  }

  /**
   * The pointers of the entry naming an entry gone while it was in the
   * trash, as `core/ldap/enterpriseRules` reads its schema. A `restrict` one
   * refuses the restore: the entry would come back naming nothing, which a
   * delete of the target would have been refused for. The `remove` ones are
   * returned, to drop once the entry is back. Nothing without that plugin.
   *
   * @param originalDn where the entry is restored
   * @param entry the entry, as read in the trash
   * @param replaced an attribute the restore rewrites, left out
   * @returns the values to drop, per attribute
   * @throws ConflictError `missingTarget` naming the attribute and the value
   * @throws ServiceUnavailableError when the targets could not be checked
   */
  private async missingTargets(
    originalDn: string,
    entry: AttributesList,
    replaced: string | undefined
  ): Promise<[string, string[]][]> {
    const rules = this.requirePlugin<LdapEnterpriseRules>(
      'ldapEnterpriseRules'
    );
    if (!rules) return [];
    let missing: Awaited<ReturnType<LdapEnterpriseRules['missingTargets']>>;
    try {
      missing = await rules.missingTargets(originalDn, entry);
    } catch (error) {
      this.logger.warn(
        `Trash: refusing restore of ${originalDn}, its links could not be checked: ${String(error)}`
      );
      throw new ServiceUnavailableError(
        'could not check what the entry links to, restore refused'
      );
    }
    const kept = ([name]: [string, string[]]): boolean =>
      !replaced || name.toLowerCase() !== replaced.toLowerCase();
    const refused = missing.restrict.find(kept);
    if (refused) {
      const [attribute, [value]] = refused;
      throw new ConflictError(
        `Cannot restore ${originalDn}: its ${attribute} names ${value}, which is gone`,
        { code: 'missingTarget', attribute, value }
      );
    }
    return missing.remove.filter(kept);
  }

  /**
   * Take out of the restored entry the `remove` links naming an entry gone
   * while it was in the trash, as the delete of that entry would have done.
   * A failure is logged: the entry is back, and a stale link is not a reason
   * to undo that.
   */
  private async dropMissingTargets(
    dn: string,
    missing: [string, string[]][],
    context: ChangeContext
  ): Promise<void> {
    for (const [attribute, values] of missing) {
      try {
        // As the server: the restore was judged, these are its bookkeeping
        await this.server.ldap.system.modify(
          dn,
          { delete: { [attribute]: values } },
          undefined,
          { context }
        );
        this.logger.info(
          `Trash: dropped from ${attribute} of ${dn} what was deleted meanwhile: ${values.join('; ')}`
        );
      } catch (error) {
        if (extractLdapCode(error) === 16) continue;
        this.logger.error(
          `Trash: could not drop from ${attribute} of ${dn} what was deleted meanwhile: ${String(error)}`
        );
      }
    }
  }

  /**
   * Refuse a restore that would clash, and hold the uniqueness locks until the
   * restore is done so a concurrent write cannot take a value found free.
   *
   * Two clashes are refused. The identifier — an entry already at the original
   * DN — is checked here. Every value the schema declares unique (mail and its
   * aliases together, an employee id…) is delegated to `ldapEnterpriseRules`,
   * which drives the check off the same `unique` declarations the write path
   * enforces, with its locks, so a restore grants nothing a create could not
   * and the check cannot drift from the schema. The move writes as the server
   * and never meets those rules otherwise. A trashed entry is not counted as a
   * holder, so the entry's own copy still in the trash is not a clash with
   * itself. Without that plugin, nothing enforces the schema's uniqueness on
   * any write path, so the restore matches it and checks only the identifier.
   *
   * @returns a function releasing the uniqueness locks; call it once the
   * restore has written the entry, or failed to, in a `finally`
   * @throws ConflictError when a value is already taken (409, no holder named)
   * @throws ServiceUnavailableError when the uniqueness check cannot run (503):
   * running as the server, an unverifiable restore is refused, not let through
   */
  private async assertFree(
    originalDn: string,
    entry: AttributesList
  ): Promise<() => void> {
    try {
      const existing = (await this.server.ldap.system.search(
        { paged: false, scope: 'base', attributes: ['1.1'] },
        originalDn
      )) as SearchResult;
      if (existing.searchEntries?.length) {
        const rdn = getRdn(originalDn);
        const eq = rdn.indexOf('=');
        throw new ConflictError(
          `Cannot restore ${originalDn}: an entry already holds that identifier`,
          {
            code: 'unique',
            attribute: eq > 0 ? rdn.slice(0, eq) : rdn,
            value: eq > 0 ? rdn.slice(eq + 1) : rdn,
          }
        );
      }
    } catch (error) {
      if (error instanceof ConflictError) throw error;
      // Not there: the DN is free, which is what a restore needs
    }

    const rules = this.requirePlugin<LdapEnterpriseRules>(
      'ldapEnterpriseRules'
    );
    if (!rules) return () => undefined;
    try {
      return await rules.assertUnique(originalDn, entry, this.trashBase);
    } catch (error) {
      if (error instanceof ConflictError) throw error;
      // The uniqueness search could not run (directory unavailable, size
      // limit). As the server, a restore that cannot be verified is refused
      // rather than let a duplicate value in.
      this.logger.warn(
        `Trash: refusing restore of ${originalDn}, uniqueness unverifiable: ${String(error)}`
      );
      throw new ServiceUnavailableError(
        'could not verify uniqueness, restore refused'
      );
    }
  }

  /**
   * Put back the links judged, skipping any already present and those a
   * plugin computes (`DmPlugin.computesReference`).
   *
   * @returns those that are not back, as recorded
   */
  private async reapplyReferences(
    { found, lost }: ResolvedReferences,
    value: string,
    context: ChangeContext
  ): Promise<TrashReference[]> {
    const plugins = Object.values(this.server.loadedPlugins);
    const missing = [...lost];
    for (const { dn, attribute } of lost)
      this.logger.warn(
        `Trash: could not restore ${attribute} on ${dn}: the entry that held it was not found`
      );
    for (const { dn, attribute, recorded, holder } of found) {
      try {
        let computed = false;
        for (const plugin of plugins)
          if (await plugin.computesReference?.(dn, attribute)) {
            computed = true;
            break;
          }
        if (computed) continue;
        // Only the entry judged: another may have taken its DN since
        await this.server.ldap.system.modify(
          dn,
          { add: { [attribute]: value } },
          undefined,
          { context, expected: holder }
        );
      } catch (error) {
        // 20 attributeOrValueExists: the link is already there, which is the
        // state a restore wants. Anything else is logged, not fatal: a
        // missing group should not undo an otherwise good restore.
        if (extractLdapCode(error) === 20) continue;
        this.logger.warn(
          `Trash: could not restore ${attribute} on ${dn}: ${String(error)}`
        );
        missing.push(recorded);
      }
    }
    return missing;
  }

  /**
   * What a restore answers of the links that are not back: named when the
   * caller may read the entry at that DN or write there, counted otherwise,
   * since a name would tell of an entry they never saw.
   */
  private async missingReferences(
    lost: TrashReference[],
    req: Request
  ): Promise<Omit<Static<typeof TrashRestored>, 'restored'>> {
    const named: { attribute: string; dn: string }[] = [];
    for (const { attribute, dn } of lost) {
      try {
        if (
          (await this.server.ldap.readableBy(dn, req)) ||
          (await this.mayWrite(dn, {}, req))
        )
          named.push({ attribute, dn });
      } catch (error) {
        // The entry is back: counted rather than failing its restore
        this.logger.debug(`Trash: could not judge ${dn}: ${String(error)}`);
      }
    }
    const others = lost.length - named.length;
    return {
      ...(named.length ? { missingReferences: named } : {}),
      ...(others ? { otherMissingReferences: others } : {}),
    };
  }

  private async purge(req: Request, id: string): Promise<{ purged: string }> {
    const { trashDn, stored } = await this.judged(req, id);

    // As the server: a purge the caller is entitled to, on nobody's branch.
    // The caller is named so the permanent deletion is audited with the actor.
    // Only the entry judged goes: a delete may have replaced it since.
    await this.server.ldap.system.delete(trashDn, undefined, {
      context: changeContext(req),
      expected: stored,
    });
    const store = this.snapshotStore();
    if (store)
      await store
        .delete(TRASH_SNAPSHOT_NAMESPACE, normalizeDn(trashDn))
        .catch(() => undefined);
    this.logger.info(`Trash: purged ${trashDn}`);
    return { purged: trashDn };
  }
}

interface TrashSnapshotView {
  id: string;
  originalDn: string;
  kind?: string;
  displayName?: string;
  mail?: string;
  deletedAt?: string;
  deletedBy?: string;
  organization?: string;
}
