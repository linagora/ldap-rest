/**
 * @module plugins/twake/accountServices
 *
 * The state of an account's Twake services, and the replay of one service's
 * part of the account's creation. The routes know no service: each
 * integration registers its own check and setup with
 * {@link AccountServicesRegistry}, and loads this plugin as a dependency.
 *
 * See `docs/usage/plugins/integrations/account-services.md`.
 */
import { Type, type Static } from '@sinclair/typebox';
import type { Express, Request } from 'express';

import DmPlugin, {
  defineRoute,
  serviceToken,
  type Role,
} from '../../abstract/plugin.js';
import { BadRequestError, HttpError, NotFoundError } from '../../lib/errors.js';
import type { AttributesList, SearchResult } from '../../lib/ldapActions.js';
import { escapeLdapFilter, isInTrash } from '../../lib/utils.js';

import {
  accountServicesOptions,
  type AccountServicesOptions,
} from './accountServices.options.js';

export const ACCOUNT_SERVICES = ['mail', 'calendar', 'workplace'] as const;
export type AccountServiceName = (typeof ACCOUNT_SERVICES)[number];

const ServiceName = Type.Union(ACCOUNT_SERVICES.map(s => Type.Literal(s)));

export const AccountServiceStatus = Type.Object({
  service: ServiceName,
  state: Type.Union([
    Type.Literal('ready'),
    Type.Literal('pending'),
    Type.Literal('missing'),
    Type.Literal('error'),
  ]),
  message: Type.Optional(Type.String()),
  url: Type.Optional(Type.String()),
});
export type AccountServiceStatusType = Static<typeof AccountServiceStatus>;

/** What a provider reads of a service: its status without its name */
export type AccountServiceState = Omit<AccountServiceStatusType, 'service'>;

export const AccountServicesList = Type.Array(AccountServiceStatus);

export const AccountServicesParams = Type.Object({
  id: Type.String({ minLength: 1 }),
});

export const AccountServiceSetupParams = Type.Object({
  id: Type.String({ minLength: 1 }),
  service: ServiceName,
});

/** The account a provider is asked about, read as the server */
export interface ServiceAccount {
  dn: string;
  entry: AttributesList;
}

/** What an integration contributes for its service. */
export interface AccountServiceProvider {
  readonly service: AccountServiceName;
  /**
   * Whether this account is meant to have the service at all: one that is
   * not is left out of its list, and refused a setup
   */
  concerns(account: ServiceAccount): boolean;
  /**
   * Read the state, changing nothing. `signal` aborts once the check has
   * run out of time: its answer is no longer waited for.
   */
  check(
    account: ServiceAccount,
    signal: AbortSignal
  ): Promise<AccountServiceState>;
  /**
   * Do again what the account's creation does for this service. The
   * caller's write on the account is judged before; a provider writing the
   * directory does so with `req`.
   */
  setup(account: ServiceAccount, req: Request): Promise<void>;
}

export interface AccountServicesApi {
  register(provider: AccountServiceProvider): void;
}

export const AccountServicesRegistry =
  serviceToken<AccountServicesApi>('accountServices');

const messageOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * The caller's refusals, answered as such rather than as a service's state:
 * those of the directory write a provider makes with the caller's request
 * (a value refused, a write refused, the entry gone). Providers report what
 * a service answered as plain errors; a 404 is still only passed on once
 * the account is found gone, so that a service not knowing the user never
 * reads as "no such account".
 */
const CALLER_ERRORS = [400, 401, 403, 404];

export default class AccountServices
  extends DmPlugin
  implements AccountServicesApi
{
  static optionDefinitions = accountServicesOptions;

  name = 'accountServices';
  roles: Role[] = ['api', 'configurable'] as const;
  provides = [AccountServicesRegistry.with(this)];

  private readonly providers = new Map<
    AccountServiceName,
    AccountServiceProvider
  >();

  private get settings(): AccountServicesOptions {
    return this.options(accountServicesOptions);
  }

  register(provider: AccountServiceProvider): void {
    if (this.providers.has(provider.service)) {
      this.logger.warn(
        `${this.name}: ${provider.service} already has a provider; this one is ignored`
      );
      return;
    }
    this.providers.set(provider.service, provider);
  }

  /** The providers, in the order of {@link ACCOUNT_SERVICES} */
  private get loaded(): AccountServiceProvider[] {
    return ACCOUNT_SERVICES.flatMap(s => {
      const provider = this.providers.get(s);
      return provider ? [provider] : [];
    });
  }

  /** Advertised once an integration registered a service, absent before */
  getConfigApiData(): Record<string, unknown> | undefined {
    const services = this.loaded.map(p => p.service);
    if (!services.length) return undefined;
    const prefix = `${this.config.api_prefix}/v1/users/:id/services`;
    return {
      enabled: true,
      services,
      endpoints: { list: prefix, setup: `${prefix}/:service/setup` },
    };
  }

  api(app: Express): void {
    const prefix = `${this.config.api_prefix}/v1/users/:id/services`;

    /**
     * @openapi
     * summary: Read the state of an account's Twake services
     * description: |
     *   One status per service of an integration loaded, among `mail`,
     *   `calendar` and `workplace`, that the account is meant to have.
     *   `state` is `ready`, `pending` (being set up), `missing` (not set up)
     *   or `error`, with `message` saying why; `url` is the address of the
     *   account's instance, once ready. Each service is checked on its own
     *   and within `--twake-account-services-timeout`: one that does not
     *   answer in time reads `error`, the others are still answered. The
     *   caller needs to read the account.
     * tags:
     *   - Twake
     * responses:
     *   '200':
     *     description: The services' states.
     *     content:
     *       application/json:
     *         example:
     *           - { service: mail, state: ready }
     *           - { service: calendar, state: missing }
     *           - service: workplace
     *             state: ready
     *             url: https://alice.example.org
     *   '404':
     *     description: No such account the caller can read.
     */
    defineRoute(app, {
      method: 'get',
      path: prefix,
      params: AccountServicesParams,
      responses: { 200: AccountServicesList },
      handler: async ({ req, res, params }) => {
        const account = await this.findAccount(params.id, req);
        const statuses = await Promise.all(
          this.loaded.map(async p => {
            const concerned = this.concerns(p, account);
            if (concerned === false) return undefined;
            return concerned === true ? this.check(p, account) : concerned;
          })
        );
        res.json(statuses.filter(s => s !== undefined));
      },
    });

    /**
     * @openapi
     * summary: Set up one of an account's Twake services again
     * description: |
     *   Does again what the account's creation does for this service, then
     *   answers its new state, as the list does. For `workplace`, it makes
     *   sure of the instance: one already `ready` is left as it is, not
     *   provisioned again. A service that fails reads `error` with its
     *   message. The caller needs to write the account.
     * tags:
     *   - Twake
     * responses:
     *   '200':
     *     description: The service's state after the setup.
     *     content:
     *       application/json:
     *         example: { service: workplace, state: pending }
     *   '400':
     *     description: The account is not meant to have this service.
     *   '403':
     *     description: The caller may read the account but not write it.
     *   '404':
     *     description: |
     *       No such account the caller can read, or no integration loaded
     *       for this service.
     */
    defineRoute(app, {
      method: 'post',
      path: `${prefix}/:service/setup`,
      params: AccountServiceSetupParams,
      responses: { 200: AccountServiceStatus },
      handler: async ({ req, res, params }) => {
        const account = await this.findAccount(params.id, req);
        const provider = this.providers.get(params.service);
        if (!provider)
          throw new NotFoundError(`No ${params.service} integration loaded`);
        const concerned = this.concerns(provider, account);
        if (concerned === false)
          throw new BadRequestError(`${params.id} gets no ${params.service}`);
        if (concerned !== true) {
          res.json(concerned);
          return;
        }
        // A write that changes nothing: a caller who may read the account
        // but not write it is refused before any service hears of it
        await this.server.ldap.authorize('ldapmodifyrequest', [
          account.dn,
          {},
          this.opNumber(),
          req,
        ]);
        try {
          await provider.setup(account, req);
        } catch (err) {
          if (
            err instanceof HttpError &&
            CALLER_ERRORS.includes(err.statusCode) &&
            (err.statusCode !== 404 || !(await this.read(account.dn)))
          )
            throw err;
          this.logger.error({
            plugin: this.name,
            event: 'setup',
            service: provider.service,
            dn: account.dn,
            error: messageOf(err),
          });
          res.json({
            service: provider.service,
            state: 'error',
            message: messageOf(err),
          });
          return;
        }
        // The setup wrote the entry: the check reads it as it is now, and
        // the entry before the setup would answer a state that may be gone
        const after = await this.read(account.dn);
        res.json(
          after
            ? await this.check(provider, after)
            : {
                service: provider.service,
                state: 'error',
                message: `${account.dn} could not be read after the setup`,
              }
        );
      },
    });
  }

  /**
   * Whether the provider concerns the account, or an `error` status when it
   * cannot tell, so that one provider never fails the whole list
   */
  private concerns(
    provider: AccountServiceProvider,
    account: ServiceAccount
  ): boolean | AccountServiceStatusType {
    try {
      return provider.concerns(account);
    } catch (err) {
      this.logger.warn({
        plugin: this.name,
        event: 'concerns',
        service: provider.service,
        dn: account.dn,
        error: messageOf(err),
      });
      return {
        service: provider.service,
        state: 'error',
        message: messageOf(err),
      };
    }
  }

  /**
   * The provider's check, as an `error` status when it fails or does not
   * answer in time, so that one service never holds back the others.
   */
  private async check(
    provider: AccountServiceProvider,
    account: ServiceAccount
  ): Promise<AccountServiceStatusType> {
    const timeout = this.settings.twake_account_services_timeout;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<AccountServiceState>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({
          state: 'error',
          message: `${provider.service} did not answer within ${timeout} ms`,
        });
      }, timeout);
    });
    const checked = provider
      .check(account, controller.signal)
      .catch((err: unknown): AccountServiceState => {
        // Already answered as late; the abort is what ended the check
        if (controller.signal.aborted) return { state: 'error' };
        this.logger.warn({
          plugin: this.name,
          event: 'check',
          service: provider.service,
          dn: account.dn,
          error: messageOf(err),
        });
        return { state: 'error', message: messageOf(err) };
      });
    try {
      return {
        service: provider.service,
        ...(await Promise.race([checked, late])),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The account by its uid, across the directory, as `quota-usage` finds
   * it: the first entry the caller may read, or a 404, so that an account
   * the caller cannot read answers as one that is not there. The trash is
   * left out: a deleted account keeps its `uid` there, which a live one may
   * have taken since, and a setup must never reach the deleted one.
   */
  private async findAccount(
    uid: string,
    req: Request
  ): Promise<ServiceAccount> {
    // As the server: found across branches, then answered only if the
    // caller can read it
    const found = (await this.server.ldap.system.search(
      {
        scope: 'sub',
        filter: `(uid=${escapeLdapFilter(uid)})`,
        paged: false,
      },
      this.config.ldap_base
    )) as SearchResult;
    for (const entry of found.searchEntries ?? []) {
      const dn = String(entry.dn);
      if (isInTrash(dn, this.config.trash_base)) continue;
      if (await this.server.ldap.readableBy(dn, req)) return { dn, entry };
    }
    throw new NotFoundError(`No account ${uid}`);
  }

  private async read(dn: string): Promise<ServiceAccount | undefined> {
    // As the server: the caller's read was judged when the account was found
    const res = (await this.server.ldap.system
      .search({ scope: 'base', paged: false }, dn)
      .catch(() => undefined)) as SearchResult | undefined;
    const entry = res?.searchEntries[0];
    return entry ? { dn, entry } : undefined;
  }
}
