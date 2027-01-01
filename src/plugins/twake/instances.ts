/**
 * @module plugins/twake/instances
 *
 * Gives every account this server creates its workplace instance, once its
 * entry is written, from the Cloudery or from the cozy-stack admin API. The
 * address is reserved on the entry when the instance is asked for; once the
 * instance exists, `user.created` is published and the entry marked. The
 * event is sent at least once.
 *
 * See `docs/usage/plugins/integrations/instances.md`.
 */
import { AsyncLocalStorage } from 'async_hooks';

import { Type } from '@sinclair/typebox';
import type { Express, Request } from 'express';

import DmPlugin, { defineRoute, type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import type { Hooks } from '../../hooks.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../../lib/errors.js';
import {
  ClouderyProvider,
  CozyStackProvider,
  type FoundInstance,
  type InstanceProvider,
  InstanceRefusedError,
  instanceSlug,
  type InstanceRequest,
  MAX_SLUG_NUMBER,
  matrixId,
  numberedSlug,
  slugAt,
} from '../../lib/instanceProviders.js';
import type {
  AttributesList,
  ModifyOptions,
  SearchResult,
} from '../../lib/ldapActions.js';
import { extractLdapCode } from '../../lib/ldapCodes.js';
import { emailDomain } from '../../lib/mailDomains.js';
import { currentOperation } from '../../lib/operation.js';
import {
  canonicalDn,
  escapeLdapFilter,
  isChildOf,
  isDirectChildOf,
  normalizeDn,
  rdnTypes,
  rdnValue,
  unescapeDnValue,
} from '../../lib/utils.js';
import type RabbitMq from '../rabbitmq.js';

import {
  AccountServicesRegistry,
  type AccountServiceProvider,
} from './accountServices.js';
import {
  isTombstone,
  lifecycleAttributes,
  type LifecycleAttributes,
} from './lifecycleAttributes.js';
import {
  slugDashes,
  twakeInstancesOptions,
  type TwakeInstancesOptions,
} from './twakeInstances.options.js';

export interface WorkplaceCreated {
  twakeId?: string;
  internalEmail?: string;
  workplaceFqdn?: string;
}

/** An account's instance request, and the id `user.created` names it by. */
interface Account extends InstanceRequest {
  twakeId: string;
  /** The organization id came from the DN, not from the provider settings */
  fromDn?: boolean;
  /**
   * The slug the other `--twake-instance-slug-dashes` value gives, when it
   * differs: an account may have its instance there from before
   */
  otherId?: string;
}

/** A `--twake-instance-dn` expression that read a DN, and where it sits. */
interface PatternMatch {
  exec: RegExpExecArray;
  index: number;
}

/**
 * The provider refused the instance. A call that timed out or failed on the
 * way may have been accepted, so its reservation is kept: the next attempt
 * finds the instance, or asks for it again.
 */
const refusal = (err: unknown): boolean =>
  err instanceof InstanceRefusedError || err instanceof ConflictError;

const first = (value: unknown): string | undefined => {
  const one = (Array.isArray(value) ? value[0] : value) as
    string | Buffer | undefined;
  const text = one === undefined || one === null ? '' : one.toString();
  return text || undefined;
};

const REPLACED = /(^|\/)twake\/(cozy|cloudery)Provision(\.js)?$/;

export const EnsureInstanceBody = Type.Object({
  dn: Type.Optional(Type.String()),
  mail: Type.Optional(Type.String()),
});

export const EnsureInstanceResponse = Type.Object({
  state: Type.Union([Type.Literal('ready'), Type.Literal('pending')]),
});

export default class TwakeInstances extends DmPlugin {
  static optionDefinitions = twakeInstancesOptions;

  name = 'twakeInstances';
  roles: Role[] = ['consistency', 'api'] as const;

  dependencies = {
    rabbitmq: 'core/rabbitmq',
    accountServices: 'core/twake/accountServices',
  };

  private readonly settings: TwakeInstancesOptions;
  protected readonly patterns: RegExp[];
  protected readonly provider: InstanceProvider;
  protected readonly fqdnAttribute: string;
  protected readonly sentAttribute: string;
  private readonly locale: string;
  /** Whether a slug keeps its `-` */
  private readonly dashes: boolean;
  private readonly lifecycle: LifecycleAttributes;
  /** The Cloudery offer of each `--twake-instance-dn` expression, when several */
  private readonly offers: string[] = [];
  /** Work on one account, or organization, waits for the work before it */
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Organizations a member's add is announcing, by lowercased id */
  private readonly announcing = new Map<string, Promise<unknown>>();
  /** Set while this plugin writes the mark for a request: not a caller's modify */
  private readonly marking = new AsyncLocalStorage<true>();
  /** The address of each account a delete takes, by operation and DN key */
  private readonly deleting = new Map<number, Map<string, string>>();

  constructor(server: DM) {
    super(server);
    const settings = this.options(twakeInstancesOptions);
    this.settings = settings;
    const replaced = (server.config.plugin || []).find(p => REPLACED.test(p));
    if (replaced)
      throw new Error(
        `${this.name}: ${replaced} gives accounts their instance too; load one of them`
      );
    this.patterns = settings.twake_instance_dn.map(p => new RegExp(p, 'i'));
    const groups = new Set(['uid']);
    for (const p of this.patterns)
      for (const [, name] of p.source.matchAll(/\(\?<(\w+)>/g))
        groups.add(name);
    for (const [, name] of settings.twake_instance_id.matchAll(/\{(\w+)\}/g))
      if (!groups.has(name))
        throw new Error(
          `${this.name}: --twake-instance-id names {${name}}, which no --twake-instance-dn group captures`
        );
    this.lifecycle = lifecycleAttributes(server.config);
    this.fqdnAttribute = settings.twake_instance_fqdn_attribute;
    this.sentAttribute = settings.twake_instance_sent_attribute;
    const timeout = settings.twake_instance_timeout;
    if (settings.twake_instance_provider === 'cozy-stack') {
      if (
        !settings.twake_instance_cozy_url ||
        !settings.twake_instance_cozy_domain
      )
        throw new Error(
          `${this.name}: --twake-instance-cozy-url and --twake-instance-cozy-domain are required`
        );
      this.provider = new CozyStackProvider(
        settings.twake_instance_cozy_url.replace(/\/$/, ''),
        settings.twake_instance_cozy_user,
        settings.twake_instance_cozy_passphrase,
        settings.twake_instance_cozy_domain,
        settings.twake_instance_cozy_context,
        settings.twake_instance_cozy_apps,
        timeout
      );
      this.locale = settings.twake_instance_locale || 'fr';
      this.dashes = slugDashes(settings, 'cozy-stack');
    } else if (settings.twake_instance_provider === 'cloudery') {
      if (
        !settings.twake_instance_cloudery_url ||
        !settings.twake_instance_cloudery_domain
      )
        throw new Error(
          `${this.name}: --twake-instance-cloudery-url and --twake-instance-cloudery-domain are required`
        );
      const offers = settings.twake_instance_cloudery_offer
        .split(';')
        .map(o => o.trim());
      // Ends with `;` like the expressions of DM_TWAKE_INSTANCE_DN
      if (offers.length > 1 && offers[offers.length - 1] === '') offers.pop();
      if (offers.length > 1 && offers.length > this.patterns.length)
        throw new Error(
          `${this.name}: --twake-instance-cloudery-offer has more offers than --twake-instance-dn has expressions`
        );
      if (offers.length > 1) this.offers = offers;
      this.provider = new ClouderyProvider(
        settings.twake_instance_cloudery_url.replace(/\/$/, ''),
        settings.twake_instance_cloudery_token,
        settings.twake_instance_cloudery_domain,
        offers.length > 1 ? '' : offers[0],
        timeout
      );
      this.locale = settings.twake_instance_locale || 'en';
      this.dashes = slugDashes(settings, 'cloudery');
    } else {
      throw new Error(
        `${this.name}: --twake-instance-provider must be cloudery or cozy-stack`
      );
    }
  }

  init(): void {
    this.service(AccountServicesRegistry)?.register(this.workplaceService);
  }

  /**
   * An account's instance, as the directory records its progress: the
   * reserved or final address, then the mark once announced. See
   * docs/usage/plugins/integrations/account-services.md
   */
  private readonly workplaceService: AccountServiceProvider = {
    service: 'workplace',
    concerns: ({ dn, entry }) => this.account(dn, entry) !== undefined,
    check: ({ entry }) => {
      const fqdn = first(this.value(entry, this.fqdnAttribute));
      if (!fqdn) return Promise.resolve({ state: 'missing' });
      if (first(this.value(entry, this.sentAttribute)))
        return Promise.resolve({ state: 'ready', url: `https://${fqdn}` });
      return Promise.resolve({
        state: 'pending',
        message: `${fqdn} is being built, or waits for its organization`,
      });
    },
    setup: async ({ dn }, req) => {
      await this.ensureInstance(dn, req);
    },
  };

  hooks: Hooks = {
    // The address and the mark are this plugin's to write: one supplied by
    // the caller would skip the provider, or the event
    ldapaddrequest: ([dn, entry, req]) => {
      if (this.match(dn) || this.isOrganization(dn)) {
        const owned = [
          this.fqdnAttribute,
          this.sentAttribute,
          this.organizationFqdn,
        ].map(a => a.toLowerCase());
        for (const key of Object.keys(entry))
          if (owned.includes(key.toLowerCase())) delete entry[key];
      }
      return [dn, entry, req];
    },
    // A caller's modify may not set the mark either: user.created would never
    // be sent. Clearing it stays allowed, it is how an account is announced
    // again. The address is left in: ensureInstance checks it
    ldapmodifyrequest: ([dn, changes, op, req]) => {
      if (
        req &&
        !this.marking.getStore() &&
        (this.match(dn) || this.isOrganization(dn))
      ) {
        const mark = this.sentAttribute.toLowerCase();
        // A name may still carry `;binary`, the one option a write keeps
        const isMark = (name: string): boolean =>
          name.split(';')[0].toLowerCase() === mark;
        for (const set of [changes.add, changes.replace])
          for (const key of Object.keys(set ?? {}))
            if (isMark(key) && first(set![key])) delete set![key];
      }
      return [dn, changes, op, req];
    },
    ldapaddafter: async (dn, entry) => {
      const account = await this.storedAccount(dn, entry);
      if (!account) return;
      await this.serialized(this.key(dn), async () => {
        try {
          await this.provide(dn, entry, account);
        } catch (err) {
          this.logger.error({
            plugin: this.name,
            event: 'create',
            dn,
            error: String(err),
          });
        }
      });
      if (account.orgId) await this.announcing.get(account.orgId.toLowerCase());
    },
    // A numbered slug is not the one the DN gives: the address is read
    // before the entry goes
    ldapdeleterequest: async ([dns, req]) => {
      const op = currentOperation();
      if (op === undefined || !(this.provider instanceof CozyStackProvider))
        return [dns, req];
      for (const dn of [dns].flat()) {
        if (!this.match(dn)) continue;
        // As the server: the address is read whoever deletes the account
        const res = (await this.server.ldap.system
          .search(
            { paged: false, scope: 'base', attributes: [this.fqdnAttribute] },
            dn
          )
          .catch(() => undefined)) as SearchResult | undefined;
        const entry = res?.searchEntries[0];
        const known = entry && first(this.value(entry, this.fqdnAttribute));
        if (!known) continue;
        if (!this.deleting.has(op)) this.deleting.set(op, new Map());
        this.deleting.get(op)!.set(this.key(dn), known);
      }
      return [dns, req];
    },
    ldapdeletedone: async dns => {
      const provider = this.provider;
      if (!(provider instanceof CozyStackProvider)) return;
      const op = currentOperation();
      const known = op === undefined ? undefined : this.deleting.get(op);
      for (const dn of Array.isArray(dns) ? dns : [dns]) {
        const match = this.match(dn);
        const uid = this.uid(dn);
        if (!match || !uid) continue;
        const id = this.id(uid, match.exec);
        const otherId = this.id(uid, match.exec, !this.dashes);
        const address = known?.get(this.key(dn));
        // Only a numbered form of the account's own slug: a caller may have
        // written the address. destroy() still checks the OIDC id
        const slug = (address && this.slugAt([id, otherId], address)) || id;
        // Queued before a re-create of the same DN, whose add comes after
        await this.serialized(this.key(dn), async () => {
          // A numbered address holding no instance, or another account's, may
          // not be the account's: its own slug comes next
          for (const candidate of new Set([slug, id])) {
            try {
              // An instance another entry holds the address of is its own
              const at = provider.address({
                id: candidate,
              } as InstanceRequest);
              if (await this.holder(dn, at))
                throw new ConflictError(
                  `${at} belongs to another user, left in place`
                );
              // Away from the address the entry held, only its uid says whose
              // the instance is
              if (
                at !== address?.toLowerCase() &&
                (await this.namesake(dn, uid))
              )
                throw new ConflictError(
                  `${at} may belong to another account of uid ${uid}, left in place`
                );
              if (await provider.destroy(candidate, uid)) break;
            } catch (err) {
              const entry = {
                plugin: this.name,
                event: 'destroy',
                dn,
                error: String(err),
              };
              // Left in place on purpose: nothing failed
              if (err instanceof ConflictError) this.logger.warn(entry);
              else {
                this.logger.error(entry);
                // The state is unknown
                break;
              }
            }
          }
        });
      }
    },
    ldapdeleteend: op => {
      this.deleting.delete(op);
    },
  };

  /**
   * Without a broker `user.created` could not be sent, and with the Cloudery
   * no address would ever arrive: the server does not start.
   */
  async api(app: Express): Promise<void> {
    const rabbitmq = this.requirePlugin<RabbitMq>('rabbitmq');
    if (!rabbitmq || !(await rabbitmq.getRawClient()))
      throw new Error(`${this.name}: RabbitMQ is required and unreachable`);
    // Without them every add would stay pending, with an error log only
    const schema = await this.server.ldap.schemaIndex();
    const missing = [
      this.fqdnAttribute,
      this.sentAttribute,
      ...(this.settings.twake_instance_organization_base
        ? [
            this.organizationDomain,
            this.organizationFqdn,
            this.organizationName,
          ]
        : []),
    ].filter(a => a && !schema.getAttributeType(a));
    if (missing.length)
      throw new Error(
        `${this.name}: the directory schema defines no ${missing.join(', ')}; load a schema that does, or name other attributes`
      );
    if (
      this.organizationFqdn &&
      this.organizationFqdn.toLowerCase() ===
        this.organizationName.toLowerCase()
    )
      throw new Error(
        `${this.name}: an organization's name and address cannot share the attribute ${this.organizationName}`
      );
    /**
     * @openapi
     * summary: Make sure an account has its workplace instance
     * description: |
     *   Writes a missing address and announces the account when its instance
     *   exists, and asks for the instance when it does not. Answers `ready`
     *   once the address is written, `pending` while the instance is built.
     *   The caller reads and writes the account with its own rights.
     * tags:
     *   - Twake
     * requestBody:
     *   required: true
     *   content:
     *     application/json:
     *       schema:
     *         type: object
     *         description: The account, by DN or by mail.
     *         properties:
     *           dn: { type: string }
     *           mail: { type: string }
     * responses:
     *   '200':
     *     description: Done or under way.
     *     content:
     *       application/json:
     *         example: { state: ready }
     *   '400':
     *     description: Neither a DN nor a mail, or a malformed one.
     *   '404':
     *     description: No such account the caller can read.
     */
    defineRoute(app, {
      method: 'post',
      path: `${this.config.api_prefix}/v1/twake/instances/ensure`,
      body: EnsureInstanceBody,
      responses: { 200: EnsureInstanceResponse },
      handler: async ({ req, res, body }) => {
        let dn = body.dn;
        if (dn === undefined && body.mail) {
          const found = await this.findByMail(body.mail, req);
          if (!found) throw new NotFoundError(`No account for ${body.mail}`);
          dn = found.dn as string;
        }
        if (!dn) throw new BadRequestError('Give the account as dn or mail');
        res.json({ state: await this.ensureInstance(dn, req) });
      },
    });
    if (!(this.provider instanceof ClouderyProvider)) return;
    await rabbitmq.subscribe(
      this.settings.twake_instance_auth_exchange,
      this.settings.twake_instance_workplace_created_key,
      this.settings.twake_instance_queue,
      message => this.onWorkplaceCreated(message)
    );
  }

  /**
   * Make sure this account has its instance: covers a refused or lost
   * creation, and a `workplace.created` that never arrived. With a request,
   * the account is read and written with the caller's rights.
   */
  async ensureInstance(
    dn: string,
    req?: Request
  ): Promise<'ready' | 'pending'> {
    let orgId: string | undefined;
    const state = await this.serialized(this.key(dn), async () => {
      const entry = await this.read(dn, req);
      if (!entry) throw new NotFoundError(`No entry at ${dn}`);
      const account = await this.storedAccount(dn, entry);
      if (!account) throw new BadRequestError(`${dn} gets no instance`);
      orgId = account.orgId;
      if (first(this.value(entry, this.sentAttribute))) return 'ready';
      // A write that changes nothing, so a caller who may read the account
      // but not write it is refused before the provider or the broker hear
      // of it
      if (req)
        await this.server.ldap.modify(
          dn,
          { replace: { [this.sentAttribute]: [] } },
          req
        );
      const known = first(this.value(entry, this.fqdnAttribute));
      // The address may be a reservation: only the provider says it is built
      const confirmed = known && (await this.confirm(dn, account, known));
      if (confirmed && confirmed.found?.ready) {
        await this.ready(
          dn,
          entry,
          confirmed.account,
          confirmed.found.fqdn,
          req
        );
        return 'ready';
      }
      return this.provide(
        dn,
        entry,
        account,
        req,
        confirmed && confirmed.found ? confirmed : undefined
      );
    });
    // Outside the account's queue: the announce releases its members
    if (orgId) await this.announcing.get(orgId.toLowerCase());
    return state;
  }

  /**
   * Ask for an organization's own instance, which the Cloudery also needs as
   * an organization. `organization.created` follows once it exists. For the
   * application that creates organizations to call.
   */
  async ensureOrganization(org: {
    id: string;
    name: string;
    domain: string;
  }): Promise<'ready' | 'pending'> {
    return this.serialized(`organization:${org.id}`, async () => {
      const entry = await this.findOrganization(org.id);
      if (!entry) throw new NotFoundError(`No organization ${org.id}`);
      // organization.created reads the name from the entry, which an entry
      // written before it was kept there lacks
      if (org.name && !first(this.value(entry, this.organizationName))) {
        // As the server: the instance provisioning records its own progress, whoever's write started it
        await this.server.ldap.system.modify(entry.dn as string, {
          replace: { [this.organizationName]: org.name },
        });
        entry[this.organizationName] = org.name;
      }
      const known =
        (this.organizationFqdn &&
          first(this.value(entry, this.organizationFqdn))) ||
        undefined;
      const request = this.organizationRequest(org);
      // The address may be a reservation: only the provider says it is built
      const found = await this.find(entry.dn as string, request, known);
      // Marked: link it again (idempotent) and release what is still held
      if (first(this.value(entry, this.sentAttribute))) {
        if (found?.ready) await this.organizationReady(entry, found.fqdn);
        else await this.releaseMembers(entry.dn as string);
        return 'ready';
      }
      let fqdn = found?.ready && found.fqdn;
      if (!found)
        fqdn = await this.createOrganizationInstance(
          entry.dn as string,
          org,
          request
        );
      if (!fqdn) return 'pending';
      await this.organizationReady(entry, fqdn);
      return 'ready';
    });
  }

  private organizationRequest(org: {
    id: string;
    name: string;
    domain: string;
  }): InstanceRequest {
    return {
      id: org.id,
      email: this.organizationMail(org.id, org.domain),
      publicName: org.name,
      locale: this.locale,
      orgId: org.id,
      orgDomain: org.domain,
      offer: this.settings.twake_instance_cloudery_organization_offer,
    };
  }

  /**
   * The Cloudery builds no member instance for an organization it does not
   * have, so a member asks for a missing one first. The organization is
   * marked when its own workplace.created arrives, or announced here when its
   * instance is already built: on a caller's request, only when that caller
   * may write the organization. Not serialized on the organization: its work
   * releases members, which would wait on this one.
   */
  private async requestOrganization(id: string, req?: Request): Promise<void> {
    if (!(this.provider instanceof ClouderyProvider)) return;
    const entry = await this.findOrganization(id);
    if (!entry || first(this.value(entry, this.sentAttribute))) return;
    const name = first(this.value(entry, this.organizationName));
    const domain = first(this.value(entry, this.organizationDomain));
    if (!name || !domain) {
      this.logger.warn(
        `${this.name}: organization ${id} has no ${this.organizationName} or ${this.organizationDomain}, so its instance cannot be asked for`
      );
      return;
    }
    const request = this.organizationRequest({ id, name, domain });
    const found = await this.find(entry.dn as string, request);
    if (found) {
      const key = id.toLowerCase();
      if (!found.ready || this.announcing.has(key)) return;
      // The announce writes the organization with this plugin's rights.
      // Judged on the mark it sets, and only judged: a write could undo a
      // mark set since the read above
      if (req)
        await this.server.ldap.authorize('ldapmodifyrequest', [
          entry.dn as string,
          { replace: { [this.sentAttribute]: [] } },
          this.opNumber(),
          req,
        ]);
      if (!this.announcing.has(key))
        this.announcing.set(
          key,
          this.ensureOrganization({ id, name, domain })
            .catch(err => {
              this.logger.error({
                plugin: this.name,
                event: 'organization',
                id,
                error: String(err),
              });
            })
            .finally(() => this.announcing.delete(key))
        );
      return;
    }
    try {
      await this.createOrganizationInstance(
        entry.dn as string,
        { id, name, domain },
        request
      );
    } catch (err) {
      // Another member of the same new organization may have asked first
      if (!(await this.provider.find(request))) throw err;
    }
  }

  /**
   * Ask for an organization's instance, and for the Cloudery organization
   * first. With an organization address attribute, the address is reserved
   * on the organization entry while the instance is built, as an account's.
   */
  private async createOrganizationInstance(
    dn: string,
    org: { id: string; name: string; domain: string },
    request: InstanceRequest
  ): Promise<string | undefined> {
    const address = this.provider.address(request);
    if (
      this.organizationFqdn &&
      !(await this.reserve(dn, this.organizationFqdn, address))
    )
      throw new ConflictError(`${address} belongs to another user`);
    const takeBack = async (): Promise<void> => {
      if (this.organizationFqdn)
        await this.unreserve(dn, this.organizationFqdn, address);
    };
    try {
      // No instance is asked for yet
      if (this.provider instanceof ClouderyProvider)
        await this.provider.createOrganization(org);
    } catch (err) {
      await takeBack();
      throw err;
    }
    try {
      return await this.provider.create(request);
    } catch (err) {
      if (refusal(err)) await takeBack();
      throw err;
    }
  }

  async onWorkplaceCreated(message: WorkplaceCreated): Promise<void> {
    const { internalEmail, workplaceFqdn } = message;
    if (!internalEmail || !workplaceFqdn) return;
    // An organization's instance carries its id and its own address; any
    // other message is an account's, even one whose uid is an organization id
    const org =
      message.twakeId && (await this.findOrganization(message.twakeId));
    if (org) {
      const id = (message.twakeId as string).toLowerCase();
      const domain = first(this.value(org, this.organizationDomain));
      const mail = internalEmail.toLowerCase();
      if (
        domain
          ? this.organizationMail(id, domain) === mail
          : mail.startsWith(`${id}@`)
      )
        return this.serialized(`organization:${message.twakeId}`, async () => {
          const current = await this.read(org.dn as string);
          if (current) await this.organizationReady(current, workplaceFqdn);
        });
    }
    const found = await this.findByMail(internalEmail);
    if (!found) {
      this.logger.debug(`${this.name}: no account here for ${internalEmail}`);
      return;
    }
    await this.settle(found.dn as string, workplaceFqdn);
  }

  private async settle(dn: string, fqdn: string): Promise<void> {
    await this.serialized(this.key(dn), async () => {
      const entry = await this.read(dn);
      const account = entry && this.account(dn, entry);
      if (!entry || !account) return;
      if (first(this.value(entry, this.sentAttribute))) return;
      await this.ready(dn, entry, account, fqdn);
    });
  }

  /**
   * Find the instance, or ask for it, from the instance its written address
   * names when there is one. Its address is reserved while it is built, and
   * written down for good once it exists.
   */
  private async provide(
    dn: string,
    entry: AttributesList,
    account: Account,
    req?: Request,
    known?: { account: Account; found?: FoundInstance }
  ): Promise<'ready' | 'pending'> {
    if (account.orgId) await this.requestOrganization(account.orgId, req);
    const claimed = known ?? (await this.claim(dn, account));
    let fqdn = claimed.found?.ready && claimed.found.fqdn;
    if (!claimed.found) {
      const address = this.provider.address(claimed.account);
      try {
        fqdn = await this.provider.create(claimed.account);
      } catch (err) {
        if (refusal(err)) await this.unreserve(dn, this.fqdnAttribute, address);
        throw err;
      }
    }
    if (!fqdn) return 'pending';
    await this.ready(dn, entry, claimed.account, fqdn, req);
    return 'ready';
  }

  /**
   * The account's slug, or, with `twake_instance_slug_numbered`, its first
   * numbered form (`slug2`, `slug3`…) when another account holds it: distinct
   * uids can reduce to one slug, and the directory tells them apart. The first
   * one that is the account's own instance, or free, is the account's. Unless
   * its instance is built, its address is reserved on the entry, so that no
   * other account takes the instance while it is built. Without the setting,
   * a slug another account holds refuses the instance.
   */
  private async claim(
    dn: string,
    account: Account
  ): Promise<{ account: Account; found?: FoundInstance }> {
    const last = this.settings.twake_instance_slug_numbered
      ? MAX_SLUG_NUMBER
      : 1;
    let refused: unknown;
    for (let n = 1; n <= last; n++) {
      const candidate = n === 1 ? account : this.numbered(account, n);
      try {
        const found = await this.find(dn, candidate);
        if (
          !found?.ready &&
          !(await this.reserve(
            dn,
            this.fqdnAttribute,
            this.provider.address(candidate),
            { declaredClasses: this.config.user_class }
          ))
        )
          throw new ConflictError(
            `${this.provider.address(candidate)} belongs to another user`
          );
        return { account: candidate, found };
      } catch (err) {
        if (!(err instanceof ConflictError)) throw err;
        refused = err;
      }
    }
    if (last === 1) throw refused;
    const highest = this.numbered(account, MAX_SLUG_NUMBER).id;
    // An operator's to settle: no form of the slug is left to give
    this.logger.error({
      plugin: this.name,
      event: 'slug',
      dn,
      uid: account.twakeId,
      slug: account.id,
      error: `every form of the slug up to ${highest} is another account's`,
    });
    throw new ConflictError(
      `${account.id}: held by other accounts up to ${highest}`
    );
  }

  /**
   * Write this address on the entry at `dn`, as the instance being built
   * there, unless another entry holds it. Two entries may write one address
   * at once: within this replica the writes of one address wait for each
   * other, and across replicas the entry whose DN sorts first keeps it, the
   * other taking its own back.
   *
   * @returns whether the entry holds the address
   */
  private async reserve(
    dn: string,
    attribute: string,
    address: string,
    options: ModifyOptions = {}
  ): Promise<boolean> {
    const lower = address.toLowerCase();
    return this.serialized(`address:${lower}`, async () => {
      if (await this.holder(dn, lower)) return false;
      // As the server: the instance provisioning records its own progress, whoever's write started it
      await this.server.ldap.system.modify(
        dn,
        { replace: { [attribute]: lower } },
        undefined,
        options
      );
      const self = this.key(dn);
      if (
        (await this.holders(dn, lower)).every(other => self < this.key(other))
      )
        return true;
      await this.unreserve(dn, attribute, lower);
      return false;
    });
  }

  /** Take back a reservation, when the entry still holds that address */
  private async unreserve(
    dn: string,
    attribute: string,
    address: string
  ): Promise<void> {
    // As the server: the instance provisioning records its own progress, whoever's write started it
    await this.server.ldap.system
      .modify(dn, { delete: { [attribute]: address.toLowerCase() } })
      .catch(() => undefined);
  }

  /** The account under the `n`th form of its slug, `slug2` for 2 */
  private numbered(account: Account, n: number): Account {
    return {
      ...account,
      id: numberedSlug(account.id, n, this.provider.slugMaxLength),
    };
  }

  /**
   * The instance at the address written on the account at `dn`. A modify can
   * write it, so it is the account's only at its slug's address or at a
   * numbered form of it, whatever `twake_instance_slug_numbered` says now, and
   * only when no other entry holds it. It may be a reservation, so the
   * provider is asked about it as that slug, the instance's OIDC id with the
   * Cloudery, and says whether it is built. Any other address is not the
   * account's.
   */
  private async confirm(
    dn: string,
    account: Account,
    known: string
  ): Promise<{ account: Account; found?: FoundInstance }> {
    const address = known.toLowerCase();
    const id = this.slugAt(
      account.otherId ? [account.id, account.otherId] : [account.id],
      address
    );
    if (!id) return { account };
    const asked = id === account.id ? account : { ...account, id };
    return { account: asked, found: await this.find(dn, asked, known) };
  }

  /**
   * The instance at this request's address, or at `at`, once the directory
   * says it is not another entry's: an instance is the one of the entry whose
   * address attribute names it. The provider compares the OIDC id only.
   */
  private async find(
    dn: string,
    request: InstanceRequest,
    at?: string
  ): Promise<FoundInstance | undefined> {
    await this.unheld(dn, (at ?? this.provider.address(request)).toLowerCase());
    return this.provider.find(request, at);
  }

  /** Refuse an address another entry than `dn` holds. */
  private async unheld(dn: string, address: string): Promise<void> {
    if (await this.holder(dn, address))
      throw new ConflictError(`${address} belongs to another user`);
  }

  /**
   * The entry other than `dn` whose address attribute, or organization
   * address attribute, holds this address, built or being built. A tombstone
   * keeps its address, so a deleted account's instance stays its own.
   */
  private async holder(
    dn: string,
    address: string
  ): Promise<string | undefined> {
    return (await this.holders(dn, address))[0];
  }

  /** The entries other than `dn` that hold this address */
  private async holders(dn: string, address: string): Promise<string[]> {
    const value = escapeLdapFilter(address.toLowerCase());
    const attributes = [
      ...new Set(
        [this.fqdnAttribute, this.organizationFqdn]
          .filter(Boolean)
          .map(a => a.toLowerCase())
      ),
    ];
    const filter =
      attributes.length === 1
        ? `(${attributes[0]}=${value})`
        : `(|${attributes.map(a => `(${a}=${value})`).join('')})`;
    return this.others(dn, filter, attributes);
  }

  /**
   * Whether an entry other than `dn` has this uid, the OIDC id of its
   * instance. Copies a plugin derives from accounts are not accounts, unless
   * `twake_instance_dn` takes them for one.
   */
  private async namesake(dn: string, uid: string): Promise<boolean> {
    const filter = `(uid=${escapeLdapFilter(uid)})`;
    return (await this.others(dn, filter, ['uid'])).some(
      other => !this.server.isDerived(other) || this.match(other)
    );
  }

  /** The entries other than `dn` that match `filter` */
  private async others(
    dn: string,
    filter: string,
    attributes: string[]
  ): Promise<string[]> {
    // As the server: whose an instance is is read whoever's write asks.
    // A trashed account still holds its instance, and may be restored
    const res = (await this.server.ldap.system.search(
      { paged: false, scope: 'sub', filter, attributes, includeTrash: true },
      this.config.ldap_base
    )) as SearchResult;
    const self = this.key(dn);
    return res.searchEntries
      .map(e => e.dn)
      .filter(other => this.key(other) !== self);
  }

  /**
   * The slug among `ids`, or the numbered form of one, whose instance is at
   * this address
   */
  private slugAt(ids: string[], address: string): string | undefined {
    return slugAt(
      ids,
      address,
      id => this.provider.address({ id } as InstanceRequest),
      this.provider.slugMaxLength
    );
  }

  protected async ready(
    dn: string,
    entry: AttributesList,
    account: Account,
    fqdn: string,
    req?: Request
  ): Promise<void> {
    // An account another tool created may lack the classes these writes need
    const options = { declaredClasses: this.config.user_class };
    if (first(this.value(entry, this.fqdnAttribute)) !== fqdn)
      await this.server.ldap.modify(
        dn,
        { replace: { [this.fqdnAttribute]: fqdn } },
        req,
        options
      );
    if (first(this.value(entry, this.sentAttribute))) return;
    // The Cloudery refuses a member's user.created until its organization is
    // linked; organizationReady sends it then. Only members below the
    // organization entry are held, as only those are found to be released
    const org =
      this.provider instanceof ClouderyProvider &&
      account.orgId &&
      (await this.findOrganization(account.orgId));
    if (org && !first(this.value(org, this.sentAttribute))) {
      if (isChildOf(dn, org.dn as string)) {
        this.logger.info(
          `${this.name}: ${dn} waits for organization ${account.orgId}`
        );
        return;
      }
      this.logger.warn(
        `${this.name}: ${dn} is not below its organization entry, so it is announced before organization ${account.orgId} is linked; clear its ${this.sentAttribute} and send it again once the organization is announced`
      );
    }
    const matrix = matrixId(account.email);
    const now = new Date();
    const sentAt = now.toISOString();
    await this.announce(
      this.settings.twake_instance_auth_exchange,
      this.settings.twake_instance_user_created_key,
      {
        twakeId: account.twakeId,
        internalEmail: account.email,
        workplaceFqdn: fqdn,
        ...(matrix ? { matrixId: matrix } : {}),
        ...(account.orgId ? { organizationId: account.orgId } : {}),
        ...(account.orgDomain
          ? {
              domain: account.orgDomain,
              organizationDomain: account.orgDomain,
            }
          : {}),
        ...(account.phone ? { mobile: account.phone } : {}),
        // cozy-stack decodes an int64; Twake Quota reads epoch milliseconds
        timestamp: now.getTime(),
      }
    );
    await this.marking.run(true, () =>
      this.server.ldap.modify(
        dn,
        { replace: { [this.sentAttribute]: sentAt } },
        req,
        options
      )
    );
  }

  private async organizationReady(
    entry: AttributesList,
    fqdn: string
  ): Promise<void> {
    const dn = entry.dn as string;
    const id = first(this.value(entry, this.organizationId));
    // The link is idempotent: an organization marked by an earlier version
    // was never linked, and gets linked on its next replay
    if (id && this.provider instanceof ClouderyProvider)
      await this.provider.linkOrganization(id, fqdn);
    // Done once announced: an organization entry need not hold its address.
    // Its members are still released, in case a previous run stopped midway
    if (first(this.value(entry, this.sentAttribute)))
      return this.releaseMembers(dn);
    if (
      this.organizationFqdn &&
      first(this.value(entry, this.organizationFqdn)) !== fqdn
    )
      // As the server: the instance provisioning records its own progress, whoever's write started it
      await this.server.ldap.system.modify(dn, {
        replace: { [this.organizationFqdn]: fqdn },
      });
    const domain = first(this.value(entry, this.organizationDomain));
    const name = first(this.value(entry, this.organizationName));
    await this.announce(
      this.settings.twake_instance_b2b_exchange,
      this.settings.twake_instance_organization_created_key,
      {
        organizationId: id,
        workplaceFqdn: fqdn,
        ...(name ? { organization: name } : {}),
        ...(domain ? { domain } : {}),
      }
    );
    // As the server: the instance provisioning records its own progress, whoever's write started it
    await this.server.ldap.system.modify(dn, {
      replace: { [this.sentAttribute]: new Date().toISOString() },
    });
    await this.releaseMembers(dn);
  }

  /** Send the user.created held while the organization at `dn` was pending */
  private async releaseMembers(dn: string): Promise<void> {
    // As the server: the members held back are released whoever may read them
    const members = (await this.server.ldap.system.search(
      {
        paged: false,
        scope: 'sub',
        filter: `(&(${this.fqdnAttribute}=*)(!(${this.sentAttribute}=*)))`,
      },
      dn
    )) as SearchResult;
    // Each member on its own, so one that fails does not hold back the rest
    let failed = 0;
    for (const member of members.searchEntries) {
      try {
        await this.release(member);
      } catch (err) {
        failed++;
        this.logger.error(
          `${this.name}: ${member.dn} not released: ${String(err)}`
        );
      }
    }
    if (failed)
      throw new Error(
        `${this.name}: ${failed} member(s) of ${dn} not released`
      );
  }

  /** Announce a held member, with the address rule ensureInstance applies */
  private async release(member: AttributesList): Promise<void> {
    const dn = member.dn as string;
    const account = this.account(dn, member);
    const known = first(this.value(member, this.fqdnAttribute));
    if (!account || !known) return;
    const { found } = await this.confirm(dn, account, known);
    if (found?.ready) return this.settle(dn, found.fqdn);
    // A reservation: workplace.created sends it once the instance is built
    if (found) return;
    this.logger.warn(
      `${this.name}: ${dn} stays held, its address ${known} is not confirmed; ensureInstance sends it once it is`
    );
  }

  /**
   * Run `work` once the work already queued for `key` is over. One replica
   * only: across replicas, `user.created` may still be sent twice.
   */
  private async serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const lower = key.toLowerCase();
    const before = this.queues.get(lower) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(work);
    const tail = run.catch(() => undefined);
    this.queues.set(lower, tail);
    void tail.then(() => {
      if (this.queues.get(lower) === tail) this.queues.delete(lower);
    });
    return run;
  }

  private get organizationId(): string {
    return this.settings.twake_instance_organization_id_attribute;
  }

  private get organizationDomain(): string {
    return this.settings.twake_instance_organization_domain_attribute;
  }

  private get organizationName(): string {
    return this.settings.twake_instance_organization_name_attribute;
  }

  private get organizationFqdn(): string {
    return this.settings.twake_instance_organization_fqdn_attribute;
  }

  private organizationMail(id: string, domain: string): string {
    return `${id}@${domain}`.toLowerCase();
  }

  private isOrganization(dn: string): boolean {
    const base = this.settings.twake_instance_organization_base;
    return base ? isDirectChildOf(dn, base) : false;
  }

  /**
   * The id the organization's own entry spells, for an id captured from a
   * client's DN: the caller may write the branch in another case, and the
   * Cloudery branch and the slug should not follow it. The captured value
   * stands when there is no entry or no organization base.
   */
  private async storedOrganizationId(id: string): Promise<string> {
    const entry = await this.findOrganization(id).catch(() => undefined);
    return entry ? rdnValue(entry.dn as string) : id;
  }

  /** `account()`, with a captured organization id read from its entry. */
  private async storedAccount(
    dn: string,
    entry: AttributesList
  ): Promise<Account | undefined> {
    const account = this.account(dn, entry);
    if (!account?.fromDn || !account.orgId) return account;
    const orgId = await this.storedOrganizationId(account.orgId);
    return orgId === account.orgId ? account : { ...account, orgId };
  }

  private async findOrganization(
    id: string
  ): Promise<AttributesList | undefined> {
    const base = this.settings.twake_instance_organization_base;
    if (!base) return undefined;
    // As the server: the instance provisioning finds its organization, whoever's write started it
    const res = (await this.server.ldap.system.search(
      {
        paged: false,
        scope: 'one',
        filter: `(${this.organizationId}=${escapeLdapFilter(id)})`,
      },
      base
    )) as SearchResult;
    return res.searchEntries[0];
  }

  private async read(
    dn: string,
    req?: Request
  ): Promise<AttributesList | undefined> {
    try {
      const res = (await this.server.ldap.search(
        { paged: false, scope: 'base' },
        dn,
        req
      )) as SearchResult;
      return res.searchEntries[0];
    } catch (err) {
      const code = extractLdapCode(err);
      if (code === 32) return undefined;
      if (code === 34) throw new BadRequestError(`Invalid DN: ${dn}`);
      throw err;
    }
  }

  protected async announce(
    exchange: string,
    key: string,
    message: Record<string, unknown>
  ): Promise<void> {
    const rabbitmq = this.requirePlugin<RabbitMq>('rabbitmq');
    // publish() drops a message silently without a client
    if (!rabbitmq || !(await rabbitmq.getRawClient()))
      throw new Error(`${this.name}: RabbitMQ unreachable, ${key} not sent`);
    await rabbitmq.publish(exchange, key, message);
    this.logger.info({ plugin: this.name, event: key, exchange });
  }

  /** What to ask for this account, when it gets an instance at all. */
  protected account(dn: string, entry: AttributesList): Account | undefined {
    const matched = this.match(dn);
    if (!matched) return undefined;
    const match = matched.exec;
    // A tombstone put back (a refused SCIM create restores it) is no account
    if (isTombstone(entry, this.lifecycle)) return undefined;
    const skip = this.settings.twake_instance_skip_attribute;
    if (
      skip &&
      first(this.value(entry, skip))?.toLowerCase() ===
        this.settings.twake_instance_skip_value.toLowerCase()
    )
      return undefined;
    const email = first(this.value(entry, 'mail'));
    const uid = first(this.value(entry, 'uid'));
    if (!email || !uid) {
      this.logger.warn(`${this.name}: ${dn} has no mail or uid, no instance`);
      return undefined;
    }
    const cozy = this.provider instanceof CozyStackProvider;
    const captured = match.groups?.org && unescapeDnValue(match.groups.org);
    const orgId =
      captured ||
      (cozy ? this.settings.twake_instance_cozy_org_id : '') ||
      undefined;
    const orgDomain = match.groups?.org
      ? emailDomain(email) || undefined
      : (cozy && this.settings.twake_instance_cozy_org_domain) || undefined;
    const offer = this.offers[matched.index];
    const id = this.id(uid, match);
    const otherId = this.id(uid, match, !this.dashes);
    if (!id) {
      this.logger.warn(
        `${this.name}: ${dn} gives no instance slug, no instance`
      );
      return undefined;
    }
    return {
      id,
      ...(otherId && otherId !== id ? { otherId } : {}),
      // cozyProvision's OIDC id, the uid; the Cloudery's is the slug unless
      // --twake-instance-cloudery-oidc says uid
      ...(cozy || this.settings.twake_instance_cloudery_oidc === 'uid'
        ? { oidc: uid }
        : {}),
      twakeId: uid,
      email,
      publicName:
        first(this.value(entry, 'displayName')) ||
        first(this.value(entry, 'cn')) ||
        uid,
      locale: first(this.value(entry, 'preferredLanguage')) || this.locale,
      phone: first(this.value(entry, 'mobile')),
      ...(captured ? { fromDn: true } : {}),
      ...(orgId ? { orgId } : {}),
      ...(orgDomain ? { orgDomain } : {}),
      ...(offer ? { offer } : {}),
    };
  }

  /**
   * The expression that takes this DN for an account's, and where it sits.
   *
   * Each expression reads the canonical DN first: a client may spell the
   * branch differently, and a space or an escape inside a captured value
   * would otherwise be captured as written. The canonical form keeps the
   * caller's case, which an organization id is sent as. An expression written
   * with the directory's own spelling — `\2C`, a doubled space — does not
   * match that form, so the DN as sent is tried next.
   */
  private match(dn: string): PatternMatch | undefined {
    let canonical: string | undefined;
    try {
      canonical = canonicalDn(dn);
    } catch {
      canonical = undefined;
    }
    const sent = this.separators(dn);
    for (const [index, pattern] of this.patterns.entries()) {
      const exec =
        (canonical !== undefined ? pattern.exec(canonical) : null) ??
        pattern.exec(sent);
      if (exec) return { exec, index };
    }
    return undefined;
  }

  /**
   * The DN with a comma inside a value written `\2C`, as the directory writes
   * it: an expression's `[^,]` cannot then read that comma as an RDN
   * separator and name the branch of an entry beside it.
   */
  private separators(dn: string): string {
    let out = '';
    for (let i = 0; i < dn.length; i++) {
      if (dn[i] !== '\\' || i + 1 === dn.length) {
        out += dn[i];
        continue;
      }
      const next = dn[i + 1];
      const hex = dn.slice(i + 1, i + 3);
      if (next === ',') {
        out += '\\2C';
        i++;
      } else if (/^[0-9a-f]{2}$/i.test(hex) && parseInt(hex, 16) === 0x2c) {
        out += '\\2C';
        i += 2;
      } else {
        out += dn.slice(i, i + 2);
        i++;
      }
    }
    return out;
  }

  /** The uid of an account's DN, under any name or alias of the type. */
  private uid(dn: string): string {
    try {
      return rdnTypes(dn).includes('uid') ? rdnValue(dn) : '';
    } catch {
      return '';
    }
  }

  /** One queue per entry, whatever spelling its DN came in. */
  private key(dn: string): string {
    try {
      return normalizeDn(dn);
    } catch {
      return dn.toLowerCase();
    }
  }

  private id(
    uid: string,
    match: RegExpExecArray,
    dashes = this.dashes
  ): string {
    const groups: Record<string, string> = { uid, ...match.groups };
    return instanceSlug(
      this.settings.twake_instance_id.replace(
        /\{(\w+)\}/g,
        (_, name: string) => groups[name] ?? ''
      ),
      {
        maxLength: this.provider.slugMaxLength,
        dashes,
      }
    );
  }

  protected value(entry: AttributesList, attribute: string): unknown {
    const lower = attribute.toLowerCase();
    const key = Object.keys(entry).find(k => k.toLowerCase() === lower);
    return key ? entry[key] : undefined;
  }

  protected async findByMail(
    email: string,
    req?: Request
  ): Promise<AttributesList | undefined> {
    const res = (await this.server.ldap.search(
      {
        paged: false,
        scope: 'sub',
        filter: `(mail=${escapeLdapFilter(email)})`,
      },
      this.config.ldap_base,
      req
    )) as SearchResult;
    return res.searchEntries.find(e => this.match(e.dn));
  }
}
