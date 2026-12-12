# Integration Plugins

Plugins for connecting LDAP-Rest to external systems.

## Apache James

| Plugin                                | Description                      |
| ------------------------------------- | -------------------------------- |
| [james-mail](james-mail.md)           | User and domain synchronization  |
| [james-mailboxes](james-mailboxes.md) | Team mailbox management          |
| [mail-migration](mail-migration.md)   | Migrated-users list of the proxy |

## Twake

| Plugin                                  | Description                              |
| --------------------------------------- | ---------------------------------------- |
| [calendar](calendar.md)                 | Calendar resources and users sync        |
| [app-accounts](app-accounts.md)         | Applicative accounts API (devices, apps) |
| [lifecycle-events](lifecycle-events.md) | Account lifecycle events to RabbitMQ     |
| [instances](instances.md)               | Workplace instance of each account       |
| [account-services](account-services.md) | State and setup of an account's services |
| [tombstone](tombstone.md)               | Deleted accounts kept as tombstones      |
| [groups](groups.md)                     | Organization groups                      |
| [spaces](spaces.md)                     | Organization spaces, with member roles   |

## Prerequisites

### Apache James

James plugins require:

- Apache James running
- WebAdmin URL configuration
- James authentication token

```bash
--james-webadmin-url "http://localhost:8000"
--james-token "your-james-token"
```

### Dependencies

```
core/twake/james
  ├─ requires: core/ldap/onChange
  ├─ requires: core/ldap/groups
  └─ loads: core/twake/accountServices

core/twake/calendar
  ├─ requires: core/ldap/onChange
  └─ loads: core/twake/accountServices

core/twake/instances
  ├─ requires: core/rabbitmq
  └─ loads: core/twake/accountServices

core/twake/migrationProxy
  └─ requires: core/ldap/onChange

core/twake/lifecycleEvents
  ├─ requires: core/ldap/onChange
  └─ requires: core/rabbitmq

core/twake/spaces
  ├─ requires: core/twake/groups
  ├─ requires: core/ldap/onChange
  └─ requires: core/rabbitmq (with RabbitMQ)
```
