# Plugins

LDAP-Rest is extensible through a plugin system. This section documents all available plugins.

## LDAP Plugins

LDAP entity management:

| Plugin                                   | Description                                               |
| ---------------------------------------- | --------------------------------------------------------- |
| [flat-generic](ldap/flat-generic.md)     | Generic LDAP entity management (users, positions, etc.)   |
| [groups](ldap/groups.md)                 | LDAP group management with member validation              |
| [rule-groups](ldap/rule-groups.md)       | Groups whose members follow a rule                        |
| [organizations](ldap/organizations.md)   | Hierarchical organization management                      |
| [bulk-import](ldap/bulk-import.md)       | Bulk import from CSV                                      |
| [trash](ldap/trash.md)                   | Trash system (soft delete)                                |
| [external-users](ldap/external-users.md) | Automatic external contact creation                       |
| [on-change](ldap/on-change.md)           | LDAP change detection                                     |
| [raw](ldap/raw.md)                       | Low-level browsing: root DSE, schema, entries (read-only) |

## Authentication Plugins

Secure API access:

| Plugin                                             | Description                                    |
| -------------------------------------------------- | ---------------------------------------------- |
| [token](auth/token.md)                             | Bearer token authentication                    |
| [totp](auth/totp.md)                               | TOTP authentication (time-based codes)         |
| [hmac](auth/hmac.md)                               | HMAC-SHA256 signing for backend services       |
| [llng](auth/llng.md)                               | LemonLDAP::NG SSO integration                  |
| [oidc](auth/oidc.md)                               | OpenID Connect / OAuth 2.0                     |
| [saml](auth/saml.md)                               | SAML 2.0                                       |
| [jwt](auth/jwt.md)                                 | OAuth 2.0 access tokens, as a resource server  |
| [back-channel-logout](auth/back-channel-logout.md) | Honour a logout performed at the OIDC provider |

## Authorization Plugins

Access control:

| Plugin                                       | Description                     |
| -------------------------------------------- | ------------------------------- |
| [authz-per-branch](auth/authz-per-branch.md) | Branch-level LDAP authorization |
| [authz-linid1](auth/authz-linid1.md)         | LinID 1.x integration           |

## Security Plugins

Protection and rate limiting:

| Plugin                                 | Description                       |
| -------------------------------------- | --------------------------------- |
| [trusted-proxy](auth/trusted-proxy.md) | X-Forwarded-For header validation |
| [rate-limit](auth/rate-limit.md)       | Request rate limiting             |
| [crowdsec](auth/crowdsec.md)           | IP blocking via CrowdSec          |

## Integration Plugins

Connect to external systems:

| Plugin                                               | Description                          |
| ---------------------------------------------------- | ------------------------------------ |
| [james-mail](integrations/james-mail.md)             | Apache James synchronization         |
| [james-mailboxes](integrations/james-mailboxes.md)   | Apache James team mailboxes          |
| [mail-migration](integrations/mail-migration.md)     | Twake Mail migration proxy           |
| [calendar](integrations/calendar.md)                 | Twake Calendar resources and users   |
| [app-accounts](integrations/app-accounts.md)         | Applicative accounts API             |
| [lifecycle-events](integrations/lifecycle-events.md) | Account lifecycle events to RabbitMQ |
| [lifecycle-schedule](twake/lifecycle-schedule.md)    | Scheduled disable and deletion       |
| [instances](integrations/instances.md)               | Workplace instance of each account   |
| [account-services](integrations/account-services.md) | State and setup of account services  |
| [tombstone](integrations/tombstone.md)               | Deleted accounts kept as tombstones  |
| [groups](integrations/groups.md)                     | Organization groups                  |

## Utility Plugins

| Plugin                          | Description                                                         |
| ------------------------------- | ------------------------------------------------------------------- |
| [static](utilities/static.md)   | Static file server                                                  |
| [weblogs](utilities/weblogs.md) | HTTP logging                                                        |
| [metrics](utilities/metrics.md) | Prometheus metrics on a port of their own                           |
| [storage](utilities/storage.md) | Keyed storage with a deadline, in LDAP, files, PostgreSQL or Valkey |

## Plugin Dependencies

Some plugins require other plugins:

```
core/twake/james
  └─ requires: core/ldap/onChange

core/ldap/externalUsersInGroups
  └─ requires: core/ldap/groups

core/auth/authzPerBranch
  └─ requires: An authentication plugin

core/bcl
  └─ requires: core/storage (refuses to start without it)
```

See [the complete dependencies matrix](../../plugin-development/dependencies.md).

## Load Order

Authentication plugins are loaded first, so their middleware sits ahead of the routes it guards. The list also carries the plugins other plugins depend on, which have to be registered before the batch their consumers land in — `core/storage` is one. The order is defined in `src/plugins/priority.json`.
