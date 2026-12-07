# Scheduled lifecycle actions

`core/twake/lifecycleSchedule` acts on the lifecycle dates an administrator
sets on an account:

- on the **disable date**, it moves the account to the **disabled** state;
- on the **deletion date**, it **deletes** the account.

A deletion goes through the ordinary delete path, so `core/ldap/trash` moves
the account to the trash when that plugin is loaded, and `onLdapEntryChange`
and the lifecycle events fire for both transitions, exactly as they do for the
same change made by hand.

Password-expiry reminders and any mail sending are **out of scope** of this
plugin.

## Which attributes

The plugin reads the dates and the state by schema role, so a deployment with
its own directory layout reuses it unchanged:

| What          | Schema role          | Twake attribute                     |
| ------------- | -------------------- | ----------------------------------- |
| Disable date  | `accountDisableDate` | `twakeDisableDate`                  |
| Deletion date | `accountExpiry`      | `twakeDeletionDate`                 |
| State         | `accountStatus`      | `twakeAccountStatus` (named states) |

The disable date attribute may also be named by
`--twake-lifecycle-disable-at-attribute`
(`DM_TWAKE_LIFECYCLE_DISABLE_AT_ATTRIBUTE`), which takes precedence over the
role when set. The disabled state is the `disabled` entry of the status
attribute's `states` map.

A date is read as any other directory date; its day is compared against the
current day in UTC, so an account is disabled or deleted once its date's day
has arrived.

The disable date needs its own directory attribute. Add it to the schema, beside
the deletion date, as a single-valued generalized time — for OpenLDAP:

```
olcAttributeTypes: ( TwakeAttributType:18 NAME 'twakeDisableDate'
  DESC 'Date on which the account is to be disabled'
  EQUALITY generalizedTimeMatch ORDERING generalizedTimeOrderingMatch
  SYNTAX 1.3.6.1.4.1.1466.115.121.1.24 SINGLE-VALUE )
```

and list `twakeDisableDate` in the account object class. A deployment whose
disable date already lives in another attribute names it with
`--twake-lifecycle-disable-at-attribute` instead.

## The daily task

The task runs once a day. Its first run is at the next local midnight; later
runs are `--twake-lifecycle-schedule-interval` seconds apart (a day by
default). The server also runs it once at start-up, to catch up on dates that
passed while it was down.

The task runs as the server, over every branch, so it does not depend on a
signed-in administrator. It is idempotent: an account already disabled is left
alone, and a deletion that lands in the trash is not deleted again.

| Option                                | Default | Meaning                                       |
| ------------------------------------- | ------- | --------------------------------------------- |
| `--twake-lifecycle-schedule-enabled`  | `true`  | Run the task; set `false` to pause it         |
| `--twake-lifecycle-schedule-interval` | `86400` | Seconds between runs after the first midnight |

## Upcoming view

`GET ${api_prefix}/v1/lifecycle/upcoming?days=N` lists the accounts whose
disable date or deletion date falls within the coming `N` days (7 by default,
`limit` entries at most). The listing is scoped like any other read: an account
the caller may not read is not shown, and a caller administering nothing is
refused.

```json
{
  "days": 7,
  "upcoming": [
    {
      "dn": "uid=jdoe,ou=users,dc=example,dc=com",
      "id": "jdoe",
      "entity": "user",
      "displayName": "Jane Doe",
      "disableOn": "20270102000000Z"
    }
  ],
  "truncated": false
}
```

## Configuration published

The plugin declares the `configurable` role and reports, under `lifecycle` in
`GET ${api_prefix}/v1/config`, whether it is enabled, the interval, the date
and status attributes per user entity, and the upcoming endpoint.
