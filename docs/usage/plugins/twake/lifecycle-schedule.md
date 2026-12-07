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

The disable date needs its own directory attribute, a single-valued generalized
time beside the deletion date. It is **not** in the stock Twake schema: a
deployment that wants scheduled disable adds the attribute and declares it in
its own user schema (so the console shows the field). The amendment is in
[`twake-disable-date-schema-amendment.ldif`](../../../client-development/examples/ldif/twake-disable-date-schema-amendment.ldif);
set its schema indices to slots free in your deployment before applying it. A
deployment whose disable date already lives in another attribute names it with
`--twake-lifecycle-disable-at-attribute` instead.

## The task

The task is **off by default**: loading the plugin is not enough, because the
task disables and deletes accounts. Set `--twake-lifecycle-schedule-enabled`
(`DM_TWAKE_LIFECYCLE_SCHEDULE_ENABLED`) to `true` to turn it on.

Once on, it runs on a plain interval, `--twake-lifecycle-schedule-interval`
seconds apart (an hour by default). The first run, one interval after start-up,
catches up on every date that passed while the server was down, so enabling it
acts on all the overdue accounts at that first run. The interval is kept short
so a server restarted often (rolling updates) still runs the sweep.

The task runs as the server, over every branch, so it does not depend on a
signed-in administrator. It is idempotent: it disables only accounts still in
the enabled state, and once it acts it clears the date it acted on — the
disable date when it disables, the deletion date before it deletes — so neither
an account sunk to another state nor a hand-restored one is acted on again. A
failure on one account is logged and does not stop the rest, and the disable
and delete sweeps run independently.

It acts on **every entity whose schema carries the `accountStatus` and
`accountExpiry` (or `accountDisableDate`) roles**, not only ordinary users —
team mailboxes, for instance, if their schema carries them.

A date is read with the strict canonical-date parser: a value that is not a
canonical directory date (an ISO 8601 date or a zoned generalized time) is
ignored rather than coerced, so a malformed `twakeDisableDate` never triggers a
disable or a deletion.

Keep the trash base (`--trash-base`) **outside** the branches the task sweeps.
A tombstone left under a swept branch still carries its deletion date, so the
next run would try to delete it again.

With `core/twake/tombstone`, which soft-deletes an account in place instead of
moving it, list the deletion-date attribute in
`--twake-tombstone-clear-attributes` so the date is dropped when the account is
tombstoned. The task already skips an account already marked a tombstone, but
dropping the date also keeps it out of the sweep's search.

| Option                                | Default | Meaning                                   |
| ------------------------------------- | ------- | ----------------------------------------- |
| `--twake-lifecycle-schedule-enabled`  | `false` | Run the task; off by default              |
| `--twake-lifecycle-schedule-interval` | `3600`  | Seconds between runs (an hour by default) |

## Upcoming view

`GET ${api_prefix}/v1/lifecycle/upcoming?days=N` lists accounts whose disable
date or deletion date falls within the coming `N` days (7 by default, `limit`
entries at most).

The window reads across every branch; narrowing a result to the caller is an
`ldapsearchfilter` hook's work. The endpoint therefore **requires an
authorization plugin that filters searches**: with none it reads unscoped, so
it answers `503` to every caller instead (and the plugin logs a warning at
start-up). How much the listing is narrowed is that plugin's to decide — the
endpoint is only as scoped as the plugin is configured to be. An authorization
plugin loaded without its configuration may scope nothing.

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
