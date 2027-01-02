/**
 * Abstract class for plugins
 * @author Xavier Guimard <xguimard@linagora.com>
 */
import type { Express, Request } from 'express';
import type winston from 'winston';

import type { Config, DM } from '../bin/index.js';
import type { Hooks, MaybePromise } from '../hooks.js';
import type HookBus from '../lib/hookBus.js';
import type { HealthStatus } from '../lib/health.js';
import {
  providedService,
  type ServiceProvider,
  type ServiceToken,
} from '../lib/services/index.js';
import { timedOutbound } from '../lib/metrics.js';
import {
  neverReturnAttributes,
  withoutAttributes,
  type Schema,
} from '../config/schema.js';
import {
  optionInputs,
  readOptions,
  sameOptionInputs,
  type OptionsOf,
  type OptionSet,
} from '../config/options.js';
import configArgs from '../config/args.js';
import { filterAttributeKey } from '../lib/ldapFilter.js';
import { SECRET_ATTRIBUTES } from '../lib/secretAttributes.js';
import {
  assertFilterTestsNoHidden,
  parseClientFilter,
  resolveHiddenTypes,
  schemaForHiding,
} from '../lib/hiddenAttributes.js';
import type { AttributesList, SearchResult } from '../lib/ldapActions.js';
import type { TrashReference } from '../lib/trashSnapshot.js';
import { escapeLdapFilter, substringSearchFilter } from '../lib/utils.js';

const parsedOptionKeys = new Set(
  configArgs.map(entry => entry[0].replace(/^--?/, '').replace(/-/g, '_'))
);

export {
  asyncHandler,
  escapeDnValue,
  unescapeDnValue,
  escapeLdapFilter,
  validateDnValue,
} from '../lib/utils.js';
export { defineRoute, registeredRoutes } from '../lib/route.js';
export { serviceToken } from '../lib/services/index.js';
export type { ServiceProvider, ServiceToken } from '../lib/services/index.js';
export {
  HttpError,
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  UriTooLongError,
  TooManyRequestsError,
  BadGatewayError,
  ServiceUnavailableError,
  GatewayTimeoutError,
} from '../lib/errors.js';

export { defineOptions, opt } from '../config/options.js';
export type {
  ArrayOption,
  BooleanOption,
  JsonOption,
  NumberOption,
  OptionSet,
  OptionSpec,
  OptionsOf,
  StringOption,
  StringOrFalseOption,
} from '../config/options.js';

export type { HealthStatus };

export type Role =
  | 'auth'
  | 'authz'
  | 'protect'
  | 'api'
  | 'logging'
  | 'demo'
  | 'consistency'
  | 'configurable';

export default abstract class DmPlugin {
  /** Options this plugin declares, see `docs/plugin-development/options.md` */
  static optionDefinitions: OptionSet = {};

  /**
   * Properties inherited from parent (DM)
   */

  /* parent object (DM server) */
  server: DM;
  /* Global configuration */
  config: Config;
  /* The server's hooks, typed */
  hookBus: HookBus;
  /* Logger */
  logger: winston.Logger;

  /* The hooks `registerPlugin` registered for this plugin */
  registeredHooks: Hooks = {};

  /**
   * Interfaces
   */

  /* Hooks to register */
  hooks?: Hooks;

  /* Needed plugins */
  dependencies?: Record<string, string>;

  /**
   * Services this plugin provides, each bound to its token. A consumer
   * reaches them with `service(token)`, see
   * `docs/plugin-development/services.md`.
   */
  provides?: ServiceProvider<unknown>[];

  /* Plugin roles for categorization */
  roles?: Role[] | undefined;

  /**
   * Operational attributes this plugin follows through `onLdapEntryChange`,
   * e.g. `pwdAccountLockedTime`. A search returns none unless asked by name,
   * so `core/ldap/onChange` requests these beside `*`.
   */
  followedOperationalAttributes?: string[];

  /**
   * Branches whose entries this plugin derives from other entries and keeps
   * in step with them, e.g. the applicative accounts copied from an account.
   * A delete there is final: the trash never keeps such an entry. And a
   * restore from the trash does not count one as holding a value.
   */
  derivedBranches?: string[];

  /**
   * Attributes this plugin keeps an organization DN in, outside any schema:
   * an authorization plugin's transit addressee and origin. With
   * `core/ldap/enterpriseRules`, moving or renaming the organization
   * rewrites them, as it rewrites the pointers a schema declares. A
   * deletion leaves them: an organization DN that names nothing grants
   * nothing.
   */
  organizationPointers?: string[];

  /**
   * Whether this plugin computes a reference itself: the `member` of a rule
   * group. A trash restore does not put such a reference back from its
   * snapshot, and a caller's rename neither rewrites nor counts it; the
   * plugin decides, from the directory as it now is.
   *
   * @param holder entry holding the reference
   * @param attribute attribute holding it
   */
  computesReference?(holder: string, attribute: string): Promise<boolean>;

  /**
   * Judge the references a restore would give an entry back, for an
   * authorization plugin that reads rights from them: an organization naming
   * it an administrator, a group that rules name. Those recorded when it was
   * trashed are given; the plugin looks for those the directory still holds,
   * which may name either DN (`refint` follows the move, both ways).
   *
   * @param dn DN the entry had
   * @param trashDn DN it has in the trash
   * @param references the entries recorded as naming it, under the DN they
   *   have now, and in which attribute. One gone is left out when its
   *   `entryUUID` was recorded, and given as recorded otherwise
   * @param req the request restoring, purging or listing it
   * @throws AuthzRefusedError when the caller may not write an account
   *   holding these references
   */
  judgeReferences?(
    dn: string,
    trashDn: string,
    references: TrashReference[],
    req?: Request
  ): Promise<void>;

  /**
   * Whether {@link judgeReferences} may refuse the caller of a request
   * anything. `false` spares looking up the references, and the plugin is not
   * asked; without this method it always is.
   *
   * A plugin overriding an inherited {@link judgeReferences} overrides this
   * one too: the inherited answer knows nothing of its stricter judgement,
   * and would skip it. One extending the authorization base class overrides
   * `referencedBranches` instead: both ask whether the caller is judged the
   * same way.
   */
  needsReferences?(req?: Request): Promise<boolean>;

  /**
   * Awaited by `registerPlugin` once the plugin's dependencies are
   * registered, before its `api()` and hooks: what the plugin needs before
   * it serves and a constructor cannot wait for, a file to read or a
   * connection to open.
   *
   * Called once, and not again after a failure. Throwing here, or rejecting,
   * refuses the plugin and `DM.ready` rejects: the plugin is not registered
   * and its `close()` is called at once, so what was opened on the way is
   * let go of there. `close()` must therefore cope with a plugin `init()`
   * left halfway.
   */
  init?(): MaybePromise<void>;

  /* Function to register API */
  api?(app: Express): MaybePromise<void>;

  /* Function to provide configuration for config API */
  getConfigApiData?(): MaybePromise<Record<string, unknown> | undefined>;

  /** Key of that configuration under `features`; the instance name otherwise */
  configApiKey?: string;

  /**
   * Called once every plugin is loaded, before the first request.
   *
   * A constructor and `api()` run while the others are still loading, so
   * neither can see what a configuration amounts to as a whole — which
   * authenticators are loaded beside this one, whether two plugins claim the
   * same thing. This is where a plugin says, once, that a combination is
   * ambiguous: the check that catches a mispairing before a request does
   * rather than after.
   */
  afterLoad?(): void;

  /**
   * Called once every plugin is loaded, before `afterLoad`: refuse a
   * configuration this plugin cannot serve.
   *
   * `afterLoad` is an opinion, logged and served anyway. Throwing here, or
   * rejecting, stops the server from starting — for a setting that would
   * otherwise make the plugin answer on behalf of something that is not
   * there, or a service it cannot work without.
   */
  assertComposition?(): MaybePromise<void>;

  /**
   * Asked by `GET /readyz`: `degraded` when a resource this plugin depends
   * on does not answer while the server still serves. Only the directory
   * makes the server not ready, see `docs/usage/operations.md`.
   */
  health?(): MaybePromise<HealthStatus>;

  /**
   * Called once by the shutdown, after the server stopped serving, or right
   * after an `init()` that failed: let go of what this plugin holds, a
   * connection, a timer, a queue. See `docs/usage/operations.md#shutdown`.
   */
  close?(): MaybePromise<void>;

  /* Uniq name of this plugin */
  abstract name: string;

  /**
   * Call another service: `fetch`, timed into the outbound metrics under
   * this plugin's name, see `docs/usage/operations.md#metrics`.
   */
  protected fetch(
    url: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit
  ): Promise<Response> {
    return timedOutbound(this.name, () => fetch(url, init));
  }

  /**
   * Constructor
   * @param server DM object
   */
  constructor(server: DM) {
    this.server = server;
    this.config = server.config;
    this.hookBus = server.hookBus;
    this.logger = server.logger;
    this.registeredHooks = server.hooks;
    // Check the declared options before the plugin reads one
    this.options((this.constructor as typeof DmPlugin).optionDefinitions);
  }

  /** Values of the options this plugin declares, read and checked */
  options<T extends OptionSet>(definitions: T): OptionsOf<T> {
    const declared = (this.constructor as typeof DmPlugin).optionDefinitions;
    if (definitions !== declared)
      throw new Error(
        `${this.constructor.name}: options() takes the definitions the ` +
          'plugin declares'
      );
    // Read on the request path — once per search entry in some plugins — for
    // values that only change when the configuration or the environment does
    const cached = this.optionsCache;
    if (
      cached &&
      sameOptionInputs(declared, this.config, cached.inputs, parsedOptionKeys)
    )
      return cached.value as OptionsOf<T>;
    const inputs = optionInputs(declared, this.config, parsedOptionKeys);
    const value = readOptions(
      declared,
      this.config,
      parsedOptionKeys,
      message => this.logger.warn(message)
    );
    this.optionsCache = { inputs, value };
    return value as OptionsOf<T>;
  }

  /** What {@link options} last read, and the values it read it from */
  private optionsCache?: { inputs: unknown[]; value: unknown };

  /**
   * Uniq ID, to be used when calling hooks
   *
   * Example: plugin/ldap/groups has 2 events for some operations,
   * it uses opNumber to permit to plugin to link the 2 calls
   *
   * @returns uniq operation number
   */
  opNumber(): number {
    return this.server.operationSequence++;
  }

  /**
   * Leave out of data about to be sent every attribute a loaded schema marks
   * `neverReturn`, and every credential attribute, which are hidden whatever
   * the schema says.
   *
   * A flat entity hides its own attributes, but an organization's subnodes are
   * users, groups, positions…, each described by another plugin's schema: an
   * answer mixing entities has to honour all of them, or `/users/<uid>` hides
   * a password hash that `/organizations/<org>/subnodes` hands out.
   *
   * Compared by attribute type, as {@link readHiddenTypes} last read them:
   * a handler awaits it first.
   *
   * @param data an entry, a list of entries, or entries keyed by identifier
   * @returns the same shape, without the hidden attributes
   */
  protected hideNeverReturn<T>(data: T): T {
    const hidden = this.hiddenByType(this.hiddenEverywhere());
    if (hidden.size === 0 || !data || typeof data !== 'object') return data;
    // Only a plain object is an entry: projecting an array as one turns it
    // into an object keyed by index.
    const project = (entry: unknown): unknown =>
      entry && typeof entry === 'object' && !Array.isArray(entry)
        ? withoutAttributes(entry, hidden)
        : entry;
    if (Array.isArray(data)) return (data as unknown[]).map(project) as T;
    // An entry carries its dn; a keyed list carries entries as values
    if ('dn' in data) return withoutAttributes(data, hidden);
    return Object.fromEntries(
      Object.entries(data).map(([key, entry]) => [key, project(entry)])
    ) as T;
  }

  /**
   * Read the directory schema, for the answer about to be projected to hide
   * attributes under every name of their types.
   *
   * @param named whether the client named the attributes it wants: it may
   *        have used any name of a type, so the answer is refused without the
   *        schema. Otherwise it is logged, and the types of the last schema
   *        read are used, or the declared names alone.
   * @throws ServiceUnavailableError when the schema cannot be read and
   *         `named` is set
   */
  protected async readHiddenTypes(named = false): Promise<void> {
    try {
      await schemaForHiding(() => this.server.ldap.schemaIndex());
      this.hiddenTypesWarned = false;
    } catch (err) {
      if (named) throw err;
      if (this.hiddenTypesWarned) return;
      this.hiddenTypesWarned = true;
      this.logger.warn(
        `${this.name}: ${err instanceof Error ? err.message : String(err)}; ` +
          'attributes are hidden ' +
          (this.server.ldap.lastSchemaIndex()?.schema.attributeTypes.length
            ? 'by the types last read'
            : 'by name only')
      );
    }
  }

  /** Whether the last schema read failed, so a failure is logged once */
  private hiddenTypesWarned = false;

  /**
   * Hidden names with every name of their types, as far as the schema last
   * read tells.
   *
   * @param hidden lowercased attribute names
   * @returns the same set while no schema was read
   */
  protected hiddenByType(hidden: ReadonlySet<string>): ReadonlySet<string> {
    const index = this.server.ldap?.lastSchemaIndex();
    return index ? resolveHiddenTypes(hidden, index).names : hidden;
  }

  /**
   * What {@link hideNeverReturn} leaves out, for data that is not an entry.
   *
   * @returns lowercased names, compared with `filterAttributeKey`
   */
  protected neverReturned(): ReadonlySet<string> {
    return this.hiddenByType(this.hiddenEverywhere());
  }

  /**
   * The filter of a search box over attributes the server chose, less those
   * {@link hideNeverReturn} hides: whether an entry is found would tell their
   * value. Without the directory schema, they are told as the answers do,
   * see {@link readHiddenTypes}.
   *
   * @param query what the client looks for, as a substring
   * @param attributes the attributes to look in
   * @returns the filter, or null when every attribute is hidden
   */
  protected async visibleSearchFilter(
    query: string,
    attributes: string[]
  ): Promise<string | null> {
    await this.readHiddenTypes();
    const everywhere = this.hiddenEverywhere();
    const index = this.server.ldap.lastSchemaIndex();
    const hidden = index
      ? resolveHiddenTypes(everywhere, index).filterNames
      : everywhere;
    const visible = attributes.filter(
      name => !hidden.has(filterAttributeKey(name))
    );
    return visible.length > 0
      ? substringSearchFilter(query, visible.join(','))
      : null;
  }

  /**
   * Refuse a filter written by a client when it tests an attribute the
   * answer hides, under any name of its type or through a supertype. Give it
   * the client's part only, not the clauses the server adds.
   *
   * @param filter the client's filter
   * @param hidden lowercased names of what the answer hides, by default what
   *        {@link hideNeverReturn} does
   * @throws BadRequestError when the filter is malformed or tests a hidden
   *         attribute
   * @throws ServiceUnavailableError when the directory schema cannot be read
   */
  protected async checkClientFilter(
    filter: string,
    hidden: ReadonlySet<string> = this.hiddenEverywhere()
  ): Promise<void> {
    const parsed = parseClientFilter(filter);
    const index = await schemaForHiding(() => this.server.ldap.schemaIndex());
    assertFilterTestsNoHidden(
      parsed,
      resolveHiddenTypes(hidden, index).filterNames,
      'this listing'
    );
  }

  /**
   * The attributes the schemas of the loaded plugins mark `neverReturn`,
   * together with the credential attributes, rebuilt only when one of those
   * schemas is not the one read last time.
   *
   * The list of schemas is read on each answer, as a host may register a
   * plugin after the server started serving. The credential attributes are
   * added whatever the schemas say, so a listing never serves a password.
   *
   * @returns lowercased attribute names
   */
  private hiddenEverywhere(): ReadonlySet<string> {
    const schemas: Schema[] = [];
    const isSchema = (value: unknown): value is Schema =>
      typeof (value as Schema | undefined)?.attributes === 'object';
    for (const plugin of Object.values(this.server.loadedPlugins)) {
      const candidate = plugin as unknown as {
        schema?: unknown;
        instances?: { schema?: unknown }[];
      };
      if (isSchema(candidate.schema)) schemas.push(candidate.schema);
      if (Array.isArray(candidate.instances))
        for (const instance of candidate.instances)
          if (isSchema(instance.schema)) schemas.push(instance.schema);
    }
    const cached = this.hiddenFromSchemas;
    if (
      cached &&
      cached.schemas.length === schemas.length &&
      schemas.every((schema, i) => schema === cached.schemas[i])
    )
      return cached.hidden;
    // Credential attributes are never served, as the raw API and SCIM
    // already hold: a listing asked for `pwdHistory` would otherwise hand
    // out previous password hashes.
    const hidden = new Set([
      ...neverReturnAttributes(schemas),
      ...SECRET_ATTRIBUTES,
    ]);
    this.hiddenFromSchemas = { schemas, hidden };
    return hidden;
  }

  /** The set {@link hiddenEverywhere} last built, and the schemas it read */
  private hiddenFromSchemas?: {
    schemas: Schema[];
    hidden: ReadonlySet<string>;
  };

  /** Names already warned about by requirePlugin, so each warns at most once. */
  private missingPluginsWarned?: Set<string>;

  /** Services already warned about by service(), so each warns at most once. */
  private missingServicesWarned?: Set<ServiceToken<unknown>>;

  /**
   * Reach a service another plugin provides. Declare the providing plugin in
   * `dependencies` so it registers first. Returns null and logs a single
   * warning when nothing provides it, so the consumer skips its feature
   * rather than throwing.
   *
   * @param token the service wanted
   * @returns the provided instance, or null
   */
  protected service<T>(token: ServiceToken<T>): T | null {
    const provided = providedService(this.server.services, token);
    if (provided !== undefined) return provided;
    if (!this.missingServicesWarned)
      this.missingServicesWarned = new Set<ServiceToken<unknown>>();
    if (!this.missingServicesWarned.has(token)) {
      this.missingServicesWarned.add(token);
      this.logger.warn(
        `${this.name}: service '${token.name}' is not provided — its features will be skipped`
      );
    }
    return null;
  }

  /**
   * Resolve a sibling plugin by its registry name (the value of its `name`
   * property). Declare it in `dependencies` so it loads first. Returns null and
   * logs a single warning if it is absent, letting the caller no-op cleanly
   * rather than throw. Use this instead of indexing `server.loadedPlugins`
   * directly so consumers share one typed, log-once lookup.
   */
  protected requirePlugin<T extends DmPlugin>(name: string): T | null {
    const plugin = this.server.loadedPlugins[name] as T | undefined;
    if (plugin) return plugin;
    if (!this.missingPluginsWarned) this.missingPluginsWarned = new Set();
    if (!this.missingPluginsWarned.has(name)) {
      this.missingPluginsWarned.add(name);
      this.logger.warn(
        `${this.name}: required plugin '${name}' is not loaded — its features will be skipped`
      );
    }
    return null;
  }

  /**
   * The user a route is asked about, by `uid` across the directory, with
   * `attributes` (all when none are given): the first entry the caller may
   * read, or null, so that a user the caller cannot read gets the answer a
   * user that is not there gets. The search leaves the trash out, as every
   * search across the base does.
   */
  protected async findReadableUser(
    username: string,
    req: Request,
    attributes?: string[]
  ): Promise<AttributesList | null> {
    // As the server: found across branches, then answered only if the
    // caller can read it
    const found = (await this.server.ldap.system.search(
      {
        scope: 'sub',
        filter: `(uid=${escapeLdapFilter(username)})`,
        paged: false,
        ...(attributes ? { attributes } : {}),
      },
      this.config.ldap_base || ''
    )) as SearchResult;
    for (const entry of found.searchEntries ?? [])
      if (await this.server.ldap.readableBy(String(entry.dn), req))
        return entry;
    return null;
  }
}
