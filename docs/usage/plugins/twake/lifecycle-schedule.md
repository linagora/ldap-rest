# Scheduled lifecycle actions

`core/twake/lifecycleSchedule` acts on the lifecycle dates an administrator
sets on an account:

- on the **disable date**, it moves the account to the **disabled** state;
- on the **deletion date**, it **deletes** the account;
- ahead of either date, it raises a **reminder** event, see
  [Reminders](#reminders).

A deletion goes through the ordinary delete path, so `core/ldap/trash` moves
the account to the trash when that plugin is loaded, and `onLdapEntryChange`
and the lifecycle events fire for both transitions, exactly as they do for the
same change made by hand.

LDAP-Rest sends **no mail**: a reminder is an event, which a consumer (Twake
Mail, a notification service) turns into a message if it wants to.
Password-expiry reminders are out of scope of this plugin.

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

## Who may set a deletion date

The task deletes as the server, so whoever sets the date asks for the
deletion. Changing an existing account to give it a new deletion date
therefore asks for the right to **delete** it, beside the right to write it,
and answers `403` without, under an authorization plugin that judges entries
(`authzLinid1`, `authzPerBranch`, `authzDynamic`). Clearing the date, or
sending back the one the account holds, asks only for the write.

- An account is judged where it stands: one claimed from the
  [transit branch](../auth/authz-linid1.md#transit-handing-an-entry-over) is
  given its deletion date once claimed, not in the same change.
- A date given when the account is created is judged as the creation only.
- `authzPerRoute` judges routes, not entries: with it alone, a caller allowed
  to change accounts may also set their deletion date, and so have them
  deleted.
- A bulk import's dry run does not judge the date: the import itself may refuse
  a row the dry run accepted.
- The rule comes with this plugin. Where the task runs on another instance
  than the API, load the plugin on both, and leave the task off on the API's.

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

| Option                                | Default  | Meaning                                                                 |
| ------------------------------------- | -------- | ----------------------------------------------------------------------- |
| `--twake-lifecycle-schedule-enabled`  | `false`  | Run the task; off by default                                            |
| `--twake-lifecycle-schedule-interval` | `3600`   | Seconds between runs (an hour by default)                               |
| `--twake-lifecycle-reminder-days`     | _(none)_ | Days ahead of a date a reminder is raised, e.g. `30,7`; none by default |

## Reminders

With `--twake-lifecycle-reminder-days` (`DM_TWAKE_LIFECYCLE_REMINDER_DAYS`),
a list of whole numbers of days such as `30,7`, the task announces a disable
or a deletion before it happens. It raises the `onLifecycleDue` hook, which
[`core/twake/lifecycleEvents`](../integrations/lifecycle-events.md) publishes
as `disableDue` or `deletionDue` to the targets its rules name. Nothing is
announced by default. Without a rule publishing reminders, `lifecycleEvents`
does not subscribe to the hook and the task warns at start-up.

At each run, for every account whose date is still to come (one day left at
least), the task takes the **smallest delay its days left have reached** and
raises that reminder unless it already did. With `30,7`, a deletion in 20
days is announced once as the 30-day reminder, then once more as the 7-day
one when 7 days are left. A date set 5 days ahead, or a server down from the
30th day before until the 7th, gets the 7-day reminder only: a larger delay
passed unseen is not raised beside it. A server back at 8 days left raises the
30-day reminder then, late, and the 7-day one the next day: a reminder missed
while the server was down is raised at the first run after, as long as the
date has not come.

The same accounts as the sweeps are considered: a disable is announced only
for an account still enabled, a deletion not for a tombstone. A date is read
as the sweeps read it, and its day counted in UTC: a reminder carries the day
the action is taken (midnight UTC) and the whole days left until then.

Each reminder is raised **once per account, kind, date and delay**, across
runs and restarts:

- what was raised is recorded in [`core/storage`](../utilities/storage.md)
  (namespace `lifecycleReminder`), until the day after the date. With
  reminders configured and the task enabled, the server **does not start
  without `core/storage`**: nothing would remember what was sent, so every run
  would send it again;
- a changed date is another date: it gets its own reminders. A date moved by
  a few hours within the same UTC day does not;
- a reminder is recorded only once a subscriber took it and none failed.
  `lifecycleEvents` takes it when the rule matching the account has a target
  for its event, the account is still there and, for a disable, not locked.
  One nobody took (no rule for that account or that event) is not recorded,
  and is raised again at each run, so a rule added later still gets it while
  the date is to come;
- when `lifecycleEvents` cannot deliver it to every target that applies (no
  broker, a publish error), it is not recorded and the next run raises it
  again; the targets that already had it get it again, with the same AMQP
  `messageId`, so a consumer can drop the copy;
- a store that does not answer raises nothing, and the reminder waits for a
  run that can record it;
- an account renamed or moved has another DN, so its reminders may be raised
  again under it.

Two servers running the task over the same branches may each raise a
reminder before either has recorded it: run the task on one instance.

A reminder carries:

| Hook field     | Event source     | Meaning                                                |
| -------------- | ---------------- | ------------------------------------------------------ |
| `dn`           | `$dn.*`, `$attr` | The account; its attributes read as in any event       |
| `kind`         | the event name   | `disable` (`disableDue`) or `deletion` (`deletionDue`) |
| `dueAt`        | `$dueAt`         | The day the action is taken, midnight UTC, ISO 8601    |
| `daysLeft`     | `$daysLeft`      | Whole UTC days from today to that day                  |
| `reminderDays` | `$reminderDays`  | The delay this reminder is for                         |

To tell people, a consumer resolves the recipients from the account: its
mail, or its organization link (`organizationLink` role, `twakeDepartmentLink`
in Twake) to reach the organization's administrators. Put them in the payload,
see the [example rule](../integrations/lifecycle-events.md#reminders).

### Per account

An account can set its own delays in an attribute carrying the
`accountReminderDays` schema role, for a console offering "notify before:
none, 7, 14, 30 days". The role is optional and in no stock schema: a
deployment that wants it declares it on an attribute of its user schema, an
integer, possibly multi-valued:

```json
"twakeReminderDays": { "type": "integer", "role": "accountReminderDays" }
```

When the attribute holds whole numbers of days, they replace
`--twake-lifecycle-reminder-days` for that account, for both dates. A `0`
means no reminder at all, whatever other values the attribute holds. A value
that is not a whole number, or is above 3660 (the option's bound), is ignored,
and an account with no valid value uses the option. Declaring the role turns reminders on even
with the option empty, for the accounts that set a value, so `core/storage` is
then required too.

## Upcoming view

`GET ${api_prefix}/v1/lifecycle/upcoming?days=N` lists accounts whose disable
date or deletion date falls within the coming `N` days (7 by default, `limit`
entries at most).

It lists what the sweeps will act on: a disable date only on an account still
in the `enabled` state, as the disable sweep skips any other, and a deletion
date whatever the account's state, a tombstone excepted. An account already
disabled that still carries a disable date is not listed for it.

Each account carries its organization link, when it has one, under the
attribute its schema gives the `organizationLink` role (`twakeDepartmentLink`
in Twake), as an entry read would: the authorization plugins judge on it
whether the caller may change the account, so a client can offer its row
actions (postpone, cancel) without reading each account again.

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
      "twakeDepartmentLink": "ou=Sales,ou=organization,dc=example,dc=com",
      "disableOn": "20270102000000Z"
    }
  ],
  "truncated": false
}
```

## Configuration published

The plugin declares the `configurable` role and reports, under `lifecycle` in
`GET ${api_prefix}/v1/config`, whether it is enabled, the interval, the date
and status attributes per user entity, the reminder delays and the attribute
of each entity's own ones, and the upcoming endpoint.
