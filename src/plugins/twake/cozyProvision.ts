/**
 * @module plugins/twake/cozyProvision
 *
 * Provisions a Cozy instance and publishes lifecycle events on RabbitMQ when
 * users are created or deleted via SCIM. Depends on cozy-stack admin API and
 * an AMQP broker reachable from the ldap-rest process.
 *
 * Hooks:
 *   - scimusercreatedone: POST /instances on cozy admin, then publish
 *     `auth` / `user.created` so downstream services (cozy-stack, etc.)
 *     can react.
 *   - scimuserdeletedone: publish `b2b` / `domain.user.deleted` so peer
 *     instances can clean up the deleted user's contact card.
 *
 * AMQP transport is provided by the shared `rabbitmq` plugin (declared as a
 * dependency). This plugin builds the lifecycle messages and hands them to
 * that plugin to publish; the broker connection, optional-dependency import,
 * and "broker absent ⇒ skip" handling all live there.
 */
import { Buffer } from 'buffer';

import DmPlugin, { type Role } from '../../abstract/plugin.js';
import type { DM } from '../../bin/index.js';
import { Hooks } from '../../hooks.js';
import type RabbitMq from '../rabbitmq.js';
import type { ScimUser } from '../scim/types.js';
import type { SearchResult } from '../../lib/ldapActions.js';
import { escapeLdapFilter, getRdn, normalizeDn } from '../../lib/utils.js';

import { cozyOptions, cozyOptionsOf } from './cozy.options.js';

export default class CozyProvision extends DmPlugin {
  static optionDefinitions = cozyOptions;

  name = 'cozyProvision';
  roles: Role[] = ['consistency'] as const;

  dependencies = { rabbitmq: 'core/rabbitmq' };

  private readonly cozyAdminUrl: string;
  private readonly cozyAdminPassphrase: string;
  private readonly cozyAdminUser: string;
  private readonly cozyOrgId: string;
  private readonly cozyOrgDomain: string;
  private readonly cozyDefaultLocale: string;
  private readonly cozyContextName: string;
  private readonly cozyApps: string;
  private readonly authExchange: string;
  private readonly b2bExchange: string;
  private readonly userCreatedRoutingKey: string;
  private readonly userDeletedRoutingKey: string;
  private readonly cozyAdminAuthHeader: string;

  constructor(server: DM) {
    super(server);
    const settings = cozyOptionsOf(server.config);

    this.cozyAdminUrl = settings.cozy_admin_url.replace(/\/$/, '');
    this.cozyAdminUser = settings.cozy_admin_user;
    this.cozyAdminPassphrase = settings.cozy_admin_passphrase;
    this.cozyOrgId = settings.cozy_org_id;
    this.cozyOrgDomain = settings.cozy_org_domain;
    this.cozyDefaultLocale = settings.cozy_default_locale;
    this.cozyContextName = settings.cozy_context_name;
    this.cozyApps = settings.cozy_apps;
    this.authExchange = settings.cozy_auth_exchange;
    this.b2bExchange = settings.cozy_b2b_exchange;
    this.userCreatedRoutingKey = settings.cozy_user_created_routing_key;
    // Empty turns the deletion event off, for a deployment that publishes it
    // elsewhere.
    this.userDeletedRoutingKey = settings.cozy_user_deleted_routing_key;
    this.cozyAdminAuthHeader = `Basic ${Buffer.from(
      `${this.cozyAdminUser}:${this.cozyAdminPassphrase}`
    ).toString('base64')}`;

    if (!this.cozyAdminUrl) {
      this.logger.warn(
        `${this.name}: cozy_admin_url is empty — Cozy instance creation will be skipped`
      );
    }
    if (!this.cozyOrgDomain) {
      this.logger.warn(
        `${this.name}: cozy_org_domain is empty — workplaceFqdn cannot be composed`
      );
    }
  }

  hooks: Hooks = {
    scimusercreatedone: async (user: ScimUser, dn: string): Promise<void> => {
      const ok = await this.createCozyInstance(user, dn);
      if (ok) {
        await this.publishUserCreated(user);
      }
    },
    scimuserdeletedone: async (id: string, dn: string): Promise<void> => {
      // The instance is named by the SCIM userName alone and the org domain
      // is deployment-wide, so under a multi-tenant SCIM base two tenants'
      // users share one instance name. Destroy it only when no other
      // directory entry still carries this userName, or one tenant's delete
      // would wipe another tenant's instance.
      if (await this.otherEntryHoldsUserName(id, dn)) {
        this.logger.warn({
          plugin: this.name,
          event: 'destroyCozyInstance',
          id,
          result: 'skipped',
          reason: 'userName_held_by_another_entry',
        });
        return;
      }
      const ok = await this.destroyCozyInstance(id);
      if (ok) {
        await this.publishUserDeleted(id);
      }
    },
  };

  /**
   * Whether a directory entry other than `dn` still carries userName `id`
   * under `--ldap-base`. Read as the server: ownership is checked whoever
   * triggered the SCIM operation. The RDN attribute is taken from `dn` so the
   * check follows the configured identifier, not a hard-coded `uid`.
   */
  private async otherEntryHoldsUserName(
    id: string,
    dn: string
  ): Promise<boolean> {
    if (!dn) return false;
    const rdnAttr = getRdn(dn).split('=')[0] || 'uid';
    const filter = `(${rdnAttr}=${escapeLdapFilter(id)})`;
    try {
      // A trashed copy counts as a holder too: its instance is kept for a
      // restore
      const res = (await this.server.ldap.system.search(
        {
          paged: false,
          scope: 'sub',
          filter,
          attributes: ['dn'],
          includeTrash: true,
        },
        this.config.ldap_base
      )) as SearchResult;
      const self = normalizeDn(dn);
      return res.searchEntries.some(e => normalizeDn(e.dn) !== self);
    } catch (err) {
      // Fail closed: if ownership cannot be established, do not destroy.
      this.logger.error({
        plugin: this.name,
        event: 'otherEntryHoldsUserName',
        id,
        result: 'error',
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        error: `${err}`,
      });
      return true;
    }
  }

  /**
   * POST /instances on the cozy-stack admin API. Returns true on success
   * (including 409 idempotent "already exists").
   */
  private async createCozyInstance(
    user: ScimUser,
    dn?: string
  ): Promise<boolean> {
    if (!this.cozyAdminUrl) return false;

    const id = this.extractId(user);
    if (!id) {
      this.logger.warn({
        plugin: this.name,
        event: 'createCozyInstance',
        message: 'user has no userName/id — skipping',
      });
      return false;
    }
    if (!this.cozyOrgDomain) {
      this.logger.error({
        plugin: this.name,
        event: 'createCozyInstance',
        id,
        message: 'cozy_org_domain not configured — cannot compose Domain',
      });
      return false;
    }

    const domain = `${id}.${this.cozyOrgDomain}`;
    const params = new URLSearchParams();
    params.set('Domain', domain);
    params.set('Locale', this.extractLocale(user));
    const email = this.extractPrimaryEmail(user);
    if (email) params.set('Email', email);
    const publicName = this.extractPublicName(user);
    if (publicName) params.set('PublicName', publicName);
    const phone = this.extractPrimaryPhone(user);
    if (phone) params.set('Phone', phone);
    if (this.cozyOrgId) params.set('OrgID', this.cozyOrgId);
    if (this.cozyOrgDomain) params.set('OrgDomain', this.cozyOrgDomain);
    if (this.cozyContextName) params.set('ContextName', this.cozyContextName);
    if (this.cozyApps) params.set('Apps', this.cozyApps);
    // Set the cozy instance's OIDCID to the user's SCIM userName so the
    // sub claim from the OP after authentication matches the instance and
    // cozy-stack's OIDC callback succeeds. Without this the callback fails
    // with `Invalid sub: <sub> != ""`.
    params.set('OIDCID', id);

    const url = `${this.cozyAdminUrl}/instances?${params.toString()}`;

    const log = {
      plugin: this.name,
      event: 'createCozyInstance',
      id,
      domain,
      email: email || undefined,
    };

    try {
      const res = await this.fetch(url, {
        method: 'POST',
        headers: {
          Authorization: this.cozyAdminAuthHeader,
          Accept: 'application/json',
        },
      });
      if (!res.ok) {
        if (res.status === 409) {
          // A 409 is idempotent only when this userName is ours. If another
          // directory entry already holds it, the existing instance belongs
          // to that entry: do not claim it, and publish no user.created.
          if (dn && (await this.otherEntryHoldsUserName(id, dn))) {
            this.logger.warn({
              ...log,
              result: 'conflict',
              reason: 'userName_held_by_another_entry',
              http_status: res.status,
            });
            return false;
          }
          this.logger.info({
            ...log,
            result: 'already_exists',
            http_status: res.status,
          });
          return true;
        }
        this.logger.error({
          ...log,
          result: 'error',
          http_status: res.status,
          http_status_text: res.statusText,
        });
        return false;
      }
      this.logger.info({
        ...log,
        result: 'success',
        http_status: res.status,
      });
      await this.markInstanceOnboarded(domain);
      return true;
    } catch (err) {
      this.logger.error({
        ...log,
        result: 'error',
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        error: `${err}`,
      });
      return false;
    }
  }

  /**
   * PATCH /instances/<domain>?OnboardingFinished=true on the cozy admin API.
   *
   * SCIM-provisioned users have no signup flow to complete (the admin already
   * provisioned them), so the per-user instance should land directly in the
   * onboarded state. Without this PATCH the instance stays in onboarding and
   * the user gets dropped onto a setup wizard at first OIDC login.
   */
  private async markInstanceOnboarded(domain: string): Promise<void> {
    const url = `${this.cozyAdminUrl}/instances/${encodeURIComponent(
      domain
    )}?OnboardingFinished=true`;
    const log = {
      plugin: this.name,
      event: 'markInstanceOnboarded',
      domain,
    };
    try {
      const res = await this.fetch(url, {
        method: 'PATCH',
        headers: {
          Authorization: this.cozyAdminAuthHeader,
          Accept: 'application/json',
        },
      });
      if (!res.ok) {
        this.logger.error({
          ...log,
          result: 'error',
          http_status: res.status,
          http_status_text: res.statusText,
        });
        return;
      }
      this.logger.info({
        ...log,
        result: 'success',
        http_status: res.status,
      });
    } catch (err) {
      this.logger.error({
        ...log,
        result: 'error',
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        error: `${err}`,
      });
    }
  }

  /**
   * DELETE /instances/<domain> on the cozy-stack admin API. The SCIM delete
   * hook only removed the LDAP entry; without this, a subsequent re-import
   * of the same userName re-attaches to a stale cozy instance whose
   * per-user state (oidc_id, sharings, contacts, ...) no longer matches
   * the operator's intent. A 404 from cozy-stack is treated as success so
   * the lifecycle stays idempotent.
   */
  private async destroyCozyInstance(id: string): Promise<boolean> {
    if (!this.cozyAdminUrl) return false;
    if (!this.cozyOrgDomain) {
      this.logger.error({
        plugin: this.name,
        event: 'destroyCozyInstance',
        id,
        message: 'cozy_org_domain not configured — cannot compose Domain',
      });
      return false;
    }

    const domain = `${id}.${this.cozyOrgDomain}`;
    const url = `${this.cozyAdminUrl}/instances/${encodeURIComponent(domain)}`;
    const log = {
      plugin: this.name,
      event: 'destroyCozyInstance',
      id,
      domain,
    };

    try {
      const res = await this.fetch(url, {
        method: 'DELETE',
        headers: {
          Authorization: this.cozyAdminAuthHeader,
          Accept: 'application/json',
        },
      });
      if (res.ok || res.status === 404) {
        this.logger.info({
          ...log,
          result: res.ok ? 'success' : 'not_found',
          http_status: res.status,
        });
        return true;
      }
      this.logger.error({
        ...log,
        result: 'error',
        http_status: res.status,
        http_status_text: res.statusText,
      });
      return false;
    } catch (err) {
      this.logger.error({
        ...log,
        result: 'error',
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        error: `${err}`,
      });
      return false;
    }
  }

  /**
   * Publish user.created on the `auth` topic exchange. Payload matches what
   * cozy-stack's stack.user.created consumer expects: a `twakeId` identifier,
   * the `organizationDomain` so the consumer can match the instance, and
   * optional `internalEmail` / `mobile` fields used for org-contact-sync.
   * Sending `sub` instead of `twakeId`, or `email` instead of `internalEmail`,
   * causes cozy-stack to nack the message.
   */
  private async publishUserCreated(user: ScimUser): Promise<void> {
    const rabbitmq = this.rabbitmq();
    if (!rabbitmq) return;

    const id = this.extractId(user);
    if (!id) return;
    const email = this.extractPrimaryEmail(user);
    const mobile = this.extractPrimaryPhone(user);

    const message: Record<string, unknown> = {
      twakeId: id,
      domain: this.cozyOrgDomain,
      organizationDomain: this.cozyOrgDomain,
      workplaceFqdn: `${id}.${this.cozyOrgDomain}`,
    };
    if (email) message.internalEmail = email;
    if (mobile) message.mobile = mobile;

    try {
      await rabbitmq.publish(
        this.authExchange,
        this.userCreatedRoutingKey,
        message
      );
      this.logger.info({
        plugin: this.name,
        event: 'publishUserCreated',
        result: 'success',
        exchange: this.authExchange,
        routingKey: this.userCreatedRoutingKey,
        twakeId: id,
      });
    } catch (err) {
      this.logger.error({
        plugin: this.name,
        event: 'publishUserCreated',
        twakeId: id,
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        error: `${err}`,
      });
    }
  }

  /**
   * Publish domain.user.deleted on the `b2b` topic exchange so peer cozy
   * instances can drop the deleted user's contact card.
   */
  private async publishUserDeleted(id: string): Promise<void> {
    if (!this.userDeletedRoutingKey) return;
    const rabbitmq = this.rabbitmq();
    if (!rabbitmq) return;
    if (!this.cozyOrgDomain) {
      this.logger.error({
        plugin: this.name,
        event: 'publishUserDeleted',
        id,
        message:
          'cozy_org_domain not configured — cannot compose workplaceFqdn',
      });
      return;
    }

    const message: Record<string, unknown> = {
      workplaceFqdn: `${id}.${this.cozyOrgDomain}`,
      domain: this.cozyOrgDomain,
    };

    try {
      await rabbitmq.publish(
        this.b2bExchange,
        this.userDeletedRoutingKey,
        message
      );
      this.logger.info({
        plugin: this.name,
        event: 'publishUserDeleted',
        result: 'success',
        exchange: this.b2bExchange,
        routingKey: this.userDeletedRoutingKey,
        workplaceFqdn: message.workplaceFqdn,
      });
    } catch (err) {
      this.logger.error({
        plugin: this.name,
        event: 'publishUserDeleted',
        id,
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        error: `${err}`,
      });
    }
  }

  /**
   * Resolve the shared `rabbitmq` plugin (declared as a dependency, so it loads
   * first). Returns null and warns once if it is absent, letting the publish
   * paths no-op cleanly.
   */
  private rabbitmq(): RabbitMq | null {
    return this.requirePlugin<RabbitMq>('rabbitmq');
  }

  private extractId(user: ScimUser): string | null {
    if (typeof user.userName === 'string' && user.userName.length > 0) {
      return user.userName;
    }
    if (typeof user.id === 'string' && user.id.length > 0) {
      return user.id;
    }
    return null;
  }

  private extractPrimaryEmail(user: ScimUser): string | null {
    const emails = user.emails;
    if (!emails || emails.length === 0) return null;
    const primary = emails.find(e => e.primary);
    const value = (primary || emails[0]).value;
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  private extractPrimaryPhone(user: ScimUser): string | null {
    const phones = user.phoneNumbers;
    if (!phones || phones.length === 0) return null;
    const primary = phones.find(p => p.primary);
    const value = (primary || phones[0]).value;
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  /**
   * Best-effort display name for the cozy instance's `public_name` setting,
   * which downstream features (org-contact sync, sharing, mailer, …) read
   * from the instance settings document. Without it cozy-stack's
   * SyncCreatedOrgContact bails with "missing public_name in settings".
   *
   * Order of preference: SCIM displayName → name.formatted →
   * givenName + familyName → userName/id.
   */
  private extractPublicName(user: ScimUser): string | null {
    if (
      typeof user.displayName === 'string' &&
      user.displayName.trim().length > 0
    ) {
      return user.displayName.trim();
    }
    const formatted = user.name?.formatted;
    if (typeof formatted === 'string' && formatted.trim().length > 0) {
      return formatted.trim();
    }
    const given = user.name?.givenName?.trim() ?? '';
    const family = user.name?.familyName?.trim() ?? '';
    const composed = `${given} ${family}`.trim();
    if (composed.length > 0) return composed;
    return this.extractId(user);
  }

  private extractLocale(user: ScimUser): string {
    if (typeof user.locale === 'string' && user.locale.length > 0) {
      return user.locale;
    }
    if (
      typeof user.preferredLanguage === 'string' &&
      user.preferredLanguage.length > 0
    ) {
      return user.preferredLanguage;
    }
    return this.cozyDefaultLocale;
  }
}
