# Upgrading

What to check before deploying, newest first. Only releases that need a
decision or a configuration change appear here; see the
[CHANGELOG](../../CHANGELOG.md) for everything else.

## From 2.16.0

### Links to mail domains that no longer exist

**Who is affected:** a deployment that loads `core/ldap/enterpriseRules`, with
an organization linking a domain entry that is gone or has no domain name, or
accounts linked to an organization that is gone.

Such a link used to lift the
[mail domain rule](plugins/ldap/enterprise-rules.md#mail-domains) below it. When
no other domain is linked there or above, every address is now refused (`409`),
and so is the move of an organization holding mail entries. Find the links to
missing entries with [this script](#links-to-deleted-accounts), with
`for attr in twakeDomainLink twakeDepartmentLink`, and repair them.

### `core/auth/authzPerRoute` ignores a trailing slash

**Who is affected:** a deployment that loads `core/auth/authzPerRoute`, with
callers that send a trailing slash.

`/api/hello/` is now judged as `/api/hello`. The rule `GET:/api/hello/**` used
to open it and no longer does: the caller gets `403`. Add a rule on
`/api/hello` where that access is wanted. The same goes for the index of a
directory under `--static-path`: `/static/` needs a rule on `/static`
([details](plugins/auth/authz-per-route.md#rule-syntax)).

### `core/auth/authzDynamic` may refuse `organizations/top`

**Who is affected:** a deployment that loads `core/auth/authzDynamic`, with
tokens that may not read the top organization.

`GET /api/v1/ldap/organizations/top` answered them the top organization. It now
answers the first of the token's `bases` that is an organization it may read,
and `403` when there is none. Give `read` on an organization to the tokens that
need this route
([details](plugins/auth/authz-dynamic.md#security-considerations)).

### Members of team mailboxes

**Who is affected:** a deployment that loads `twake/teamMailboxes.json`, or a
schema giving an attribute the `members` role outside `--ldap-group-base`, on a
directory whose `refint` overlay does not cover that attribute.

An account deleted from now on leaves these members
([details](plugins/ldap/enterprise-rules.md#deletion-and-references)). Those
deleted before are still listed: find them with
[this script](#links-to-deleted-accounts), with `for attr in member`, and remove
them:

- Leave out the placeholder (`--group-dummy-user`, `cn=fakeuser` by default):
  it has no entry, so the script lists it.
- The directory refuses to remove the last member of a group
  (`65 objectClassViolation`). Add the placeholder in the same change, or delete
  the team mailbox if it is no longer used:

  ```ldif
  dn: cn=support,ou=teammailboxes,dc=example,dc=com
  changetype: modify
  add: member
  member: cn=fakeuser
  -
  delete: member
  member: uid=gone,ou=users,dc=example,dc=com
  ```

To keep the former behaviour, set `"referentialIntegrity": "ignore"` on the
attribute.

## From 2.15.6

### The Docker image is based on Debian, without npm

**Who is affected:** a deployment that runs its own commands in the image, or
builds another image from it. One that only starts the server has nothing to do;
the download grows by about 30%.

- `npm` and `npx` are gone. Replace `npx ldap-rest` with `ldap-rest`, and
  likewise `sync-james`, `sync-app-accounts` and `cleanup-external-users`.
- `wget` is gone as well. For a health check of your own, run
  `node /app/node_modules/ldap-rest/bin/healthcheck.mjs`, as the image does.
- In a `Dockerfile` starting from this image, replace `apk add` with
  `apt-get install`, and install npm packages in a stage of their own, from the
  `node:26-trixie-slim` image: a native module built on Alpine does not load.

### `core/bcl`: upgrade the instances sharing a store together

**Who is affected:** a deployment that loads `core/bcl` in several instances
sharing one `ldap`, `postgres` or `valkey` store.

A logout token delivered late no longer undoes a newer one, but an instance
still on the previous version keeps overwriting, or deleting, what the others
wrote. Upgrade all the instances at once, or accept that until the last one is
upgraded, a late token may revive sessions a newer one ended.

A Valkey user restricted by ACL needs one more right, see below.

### The `ldap` storage needs the assertion control to delete records

**Who is affected:** a deployment with `--storage-backend ldap` on a directory
without the assertion control, `1.3.6.1.1.12`. OpenLDAP has it. To check:

```bash
ldapsearch -x -H ldap://ldap.example.com -b '' -s base supportedControl
```

Without it, expired records are no longer deleted, as the delete could take a
record just written: they accumulate under `--storage-ldap-base`, and a warning
says so once. Delete the old ones with the instances stopped, or choose another
backend ([details](plugins/utilities/storage.md#ldap)).

### `core/bcl` needs `EVAL` on a restricted Valkey user

**Who is affected:** a deployment that loads `core/bcl` with
`--storage-backend valkey`, when the Valkey or Redis user is restricted by ACL.

Allow this user the `EVAL` command (`+eval`). Without it, a logout token naming
a `sub` is not recorded and the provider is answered `400`
([details](plugins/utilities/storage.md#valkey)).

## From 2.15.5

### `core/auth/llng` refuses some encoded slashes

**Who is affected:** a deployment that loads `core/auth/llng`, with entries
whose name holds a slash, sent as `%2F` in the path.

Such a request is now answered `400` when the slash, read as a separator or as
a character of the name, does not select the same location rule. With the key
`^/api/v1/ldap/groups/[^/]+/members`, the members of the group `a/b` were
judged by `default`. To serve them, write the key with `[^?]+` instead of
`[^/]+`, and not with `.+`, which also matches a `?`. The log names the two rules
([details](plugins/auth/llng.md#location-rules-and-letter-case)).

### `core/auth/llng` refuses some queries

**Who is affected:** a deployment that loads `core/auth/llng`, with location
keys that hold a wildcard matching a `?` (`[^/]+`, `.+`, `[^a-z]`) or that do
not start with `^`.

The handler matches the keys against the path and the query together. A request
whose query makes another rule apply than the path alone is now answered `400`,
unless the key tests the query on purpose, with a `?` of its own (`\?`, `[?]`,
`[?&]`). Such keys go on working.

Write `[^/?]+` instead of `[^/]+`, `[^?]+` instead of `.+`, and start the keys
with `^`: the query then never changes the rule. Keys without a wildcard, such
as `^/api/v1/ldap/users`, need no change. The log names the two rules
([details](plugins/auth/llng.md#location-rules-and-letter-case)).

### `core/auth/llng` requires `lemonldap-ng-handler` 0.10.5

**Who is affected:** a deployment that loads `core/auth/llng`.

With earlier versions, a configuration reload kept the previous location rules
before the new ones, so a rule made stricter was ignored until a restart.

Before upgrading, check `vhostMaintenance`, `vhostHttps` and `vhostPort` in the
LemonLDAP::NG configuration of this virtual host: they now apply even when the
global option is not set.

### Writes naming an attribute by an unknown OID are refused

**Who is affected:** a client that names attributes by their OID in its writes,
on a directory whose schema does not list them all to the service account.

Such a write is now answered `400` when neither the directory schema nor the
server knows the OID. Check the OIDs your clients write: use the name of the
attribute, or let the service account read the whole schema.

### Listings when the schema does not list the organization link

**Who is affected:** a deployment with `--ldap-organization-link-attribute`,
on a directory whose schema does not list that attribute to the service account.

An entry without a link is then read once more if it holds another attribute
the schema does not list, which slows large listings. Let the service account
read the whole schema: nothing more is read then, even with `attributes=+`.

## From 2.15.4

### `core/auth/llng` refuses ambiguous URLs

**Who is affected:** a deployment that loads `core/auth/llng`, with a client
that writes these characters unencoded in the URL, such as a script passing a
DN with an escaped comma (`cn=Doe\,John`) to `curl`.

Such a request is now answered `400`. Encode the character: `%5C` for a
backslash in the path, `%23` for a `#`. Browsers and HTTP libraries that encode
path parameters are not affected
([details](plugins/auth/llng.md#location-rules-and-letter-case)).

Also check the location keys ending with `$`: they should end with `/?$`, to
cover the path with a trailing slash too.

### App accounts revoked on a directory that salts passwords

**Who is affected:** a deployment loading `twake/appAccountsApi` on a directory
that hashes the passwords it is given (`olcPPolicyHashCleartext: TRUE`).

Up to 2.15.4, deleting an app account on such a directory left its password on
the principal account (`uid=<mail>`), which it may still open. Revocations made
from now on remove it; those already made need a check. List the principal
accounts holding more passwords than they have app accounts, with a bind DN that
reads `userPassword`. With another `--mail-attribute`, replace `mail` in the filter,
in the attributes asked for and in `MAIL`:

```bash
ldapsearch -x -LLL -o ldif-wrap=no -D "$BIND_DN" -W \
  -b "ou=applicative,dc=example,dc=com" "(mail=*)" uid mail userPassword |
python3 -c '
import base64, sys

MAIL = "mail"  # the --mail-attribute of the server

held, apps = {}, {}
for block in sys.stdin.read().split("\n\n"):
    entry = {}
    for line in block.splitlines():
        name, _, value = line.partition(":")
        if value.startswith(":"):  # base64
            value = base64.b64decode(value[1:]).decode("utf-8", "replace")
        entry.setdefault(name.lower(), []).append(value.strip().lower())
    mails = set(entry.get(MAIL.lower(), []))
    principal = mails & set(entry.get("uid", []))
    for uid in principal:
        held[uid] = len(entry.get("userpassword", []))
    if not principal:  # an app account
        for mail in mails:
            apps[mail] = apps.get(mail, 0) + 1

if not any(held.values()):
    print("WARNING: no userPassword read, check the bind DN", file=sys.stderr)
for uid, count in held.items():
    if count > apps.get(uid, 0):
        print(uid, count, "passwords", apps.get(uid, 0), "app accounts")
'
```

Nothing in the directory tells a left-over password from one in use. For each
account listed, delete every `userPassword` of the principal account, then
revoke the user's app accounts and create new ones: all their devices need the
new passwords.

### App accounts created before the upgrade

**Who is affected:** the same deployments, and the clients of
`DELETE /api/v1/users/{user}/app-accounts/{uid}`.

Accounts created from now on record which password of the principal account is
theirs, in `labeledURI`: the bind DN must be allowed to write it. An older
account is revoked as before when its password can be identified; otherwise the
answer is a new `409`, and nothing changes. Repeating the call with
`revokeUnidentified=true` removes every password that cannot be identified; the
other devices set up before the upgrade then need a new app account. See
[which password is whose](plugins/integrations/app-accounts.md#which-password-is-whose).

### App accounts deleted by `sync-app-accounts`

**Who is affected:** a deployment where `sync-app-accounts` ran without
`--dry-run`, by hand or from cron.

Up to 2.15.4, the command could delete app accounts, and principal accounts,
whose user was still there, and miss those of deleted users. The password of an
app account deleted this way may remain on the principal account, which it still
opens, though the API no longer lists the device. Look for them with
[the check above](#app-accounts-revoked-on-a-directory-that-salts-passwords),
whether the directory salts passwords or not, and follow its instructions.
Users whose principal account was deleted need new app accounts.

Before the next run, check the output of `sync-app-accounts --dry-run`: it may
list accounts of deleted users that were missed until now. Entries it cannot
attribute are now kept and reported
([details](plugins/integrations/app-accounts.md#command-line-utility)).

### IPv6 clients of one /64 share a rate limit counter

**Who is affected:** a deployment loading `core/auth/rateLimit` with IPv6
clients.

Failed attempts and concurrent requests are now counted per /64 instead of per
address. Clients of one network, such as the hosts of one subnet, reach
`--rate-limit-max` together, are refused together, and share the requests in
flight at once ([details](plugins/auth/rate-limit.md)).

### Wrong TOTP codes are limited per user

**Who is affected:** a deployment loading `core/auth/totp`.

Wrong codes sent from anywhere can now have a client refused for up to 15
minutes, when its address is not among the last five the user authenticated
from, as after a restart. The worst case is a reverse proxy without
`core/auth/trustedProxy`: all clients share its address, so anybody can lock a
user out. Load it
([details](plugins/auth/totp.md#limit-on-wrong-codes)).

### The `trusted-proxy` bypass and other sites

**Who is affected:** a deployment with
`--authz-dynamic-bypass trusted-proxy` where a browser changes the directory,
either from a console served from another origin than ldap-rest, or with no
`Sec-Fetch-Site` while `--base-url` is unset: a browser before Safari 16.4 or
Firefox 90, or any browser on a console reached over plain `http://` (other
than `localhost`).

Such changes are now refused (`403`). List the console's origin in
`--auth-trusted-origin` (`DM_AUTH_TRUSTED_ORIGINS`), for instance
`https://console.example.com`, or set `--base-url` to the public URL of
ldap-rest. Both are now checked at startup under this bypass: a `--base-url`
that is not a URL, or a trusted origin with a path, stops the server. Scripts
and servers, which send no browser header, are not affected
([details](plugins/auth/authz-dynamic.md#trusted-proxy-and-other-sites)).

## From 2.15.3

### Writes that ask for more rights

**Who is affected:** a deployment loading `core/auth/authzLinid1`, or running
the `twake/lifecycleSchedule` task.

- **Naming an administrator, a helpdesk or a reader** asks for write on the
  account named. An administrator whose own account is attached to an
  organization they do not write no longer names themselves on a
  sub-organization: attach the account to one they write, or let an
  administrator of both do it
  ([details](plugins/auth/authz-linid1.md#naming-a-role-holder)).
- **Setting a deletion date** on an account asks for the right to delete it: a
  synchronization service with write and no delete is refused. Give it the right,
  or stop it from sending new dates. Where the task runs on another instance than
  the API, load the plugin on both, with the task off on the API's
  ([details](plugins/twake/lifecycle-schedule.md#who-may-set-a-deletion-date)).

## From 2.15.1

### Accounts announced with an ISO date

**Who is affected:** a deployment that loads `twake/instances`, has run
2.10.0 or later, and whose cozy-stack consumes the auth exchange.

Since 2.10.0, `user.created` carried its `timestamp` as an ISO date, which
cozy-stack refuses. The accounts announced with it are marked as sent, but
their instances never got their email, Matrix ID and organization contacts.
Replaying the dead-letter queue does not help: its messages still hold the
ISO date.

Announce these accounts again after the upgrade. The mark
(`twakeCreatedEventAt`, or `--twake-instance-sent-attribute`) holds the time
the event was sent, as an ISO date in UTC: list the accounts matching
`(twakeCreatedEventAt=*)` and keep those marked after the deployment first
ran 2.10.0 or later, and before this upgrade. For each, clear the mark, then
call `POST /api/v1/twake/instances/ensure` with its `dn`: clearing the mark
sends nothing by itself. See
[making sure an account has its instance](plugins/integrations/instances.md#making-sure-an-account-has-its-instance).

## From 2.13.1

### Hand-overs addressed to an organization moved before the upgrade

**Who is affected:** a deployment loading `core/auth/authzLinid1` with
`--authz-transit-branch` and `--authz-transit-target-attribute`.

An organization DN that names nothing is now judged on the top organization.
A hand-over addressed to an organization moved before the upgrade still names
its former DN: only an administrator of the whole tree claims it. Re-address
those entries to the organization where it now is. Moves made after the
upgrade take the addressee along, with `core/ldap/enterpriseRules`. See
[an organization that names nothing](plugins/auth/authz-linid1.md#an-organization-that-names-nothing).

### Groups holding a trash DN

**Who is affected:** a deployment loading `core/ldap/trash` on a directory
running the `refint` overlay.

The overlay could rename the members of a trashed entry to its trash DN
before ldap-rest removed them: the groups kept it, and a restore brought the
entry back into all of them, rule groups included. Entries trashed from now on
leave their groups. For those trashed before, look for members under
`--trash-base` in the groups and remove them; the rule groups are repaired by
their next recompute (`--rule-group-recompute-interval`).

## From 2.13.0

### App accounts of accounts already in the trash

**Who is affected:** a deployment loading `core/ldap/trash` and
`twake/appAccountsConsistency`.

An account moved to the trash now loses its applicative accounts. One trashed
before the upgrade still has them, and its device passwords still work, until
it is restored or purged. Purge those that should not come back. See
[app accounts](plugins/integrations/app-accounts.md#an-account-in-the-trash).

## From 2.12.0

### Searches above the trash leave it out

**Who is affected:** a plugin of your own searching from a base that holds
`--trash-base`.

`LdapActions.search` drops the trashed entries from such a search, and its
`ldapsearchresult` hooks no longer see them. A search reading one entry
(`scope: base`) or the trash itself still sees them. A plugin keeping links
consistent, which must also maintain the entries that may be restored, passes
`includeTrash: true`. The scheduled lifecycle, the password-expiry notices
and the rule-group recomputation skip trashed entries. See
[trash](plugins/ldap/trash.md#a-trashed-entry-is-no-one).

### A restore may be refused with `missingTarget`

**Who is affected:** a client of `POST /api/v1/trash/{id}/restore`, with
`core/ldap/enterpriseRules` loaded.

The restore drops the links to entries deleted while the entry was in the
trash, as their delete would have. A `referentialIntegrity: restrict` link
whose target is gone refuses it with `409`, code `missingTarget`, naming the
attribute and the value: restore the target first. See
[trash](plugins/ldap/trash.md#a-trashed-entry-is-no-one).

## From 2.11.0

### The group rename answers like an account's

**Who is affected:** a client of `POST /api/v1/ldap/groups/{cn}/rename`.

The answer carries `dn` and `referencesUpdated` beside `success`, and is a
`207` with `"success": false` when some reference to the group could not be
rewritten: the group is renamed, and sending the same request again finishes
the rewrite. The body takes `newId`; `newCn` is still accepted. See
[groups](plugins/ldap/groups.md#rename-group).

### An organization moves only with `ldap/departmentSync`

**Who is affected:** a deployment loading `core/ldap/organizations` without
`core/ldap/departmentSync`, and a client of
`POST /api/v1/ldap/organizations/{dn}/move`.

The move answers once the entries attached to the organization follow it,
which `departmentSync` does: without it the move is refused with `503`, and
the server warns at startup. The answer carries `referencesUpdated`, and is
a `207` naming what was left behind, which the same request finishes. Moving
the top organization or the transit branch, into the transit branch, or out
of the organization tree is refused with `400`. See
[organizations](plugins/ldap/organizations.md#move-organization).

### A groups list too long for the directory is a `422`

**Who is affected:** a client of `GET /api/v1/ldap/groups`.

A list the directory refuses as too long answered `500`; it answers `422`,
as the flat lists do. Pass `limit` to get the first groups, with
`X-Result-Truncated: true` when others were left out. See
[groups](plugins/ldap/groups.md#list-groups).

## From 2.10.0

### Password-policy listings are bounded and list current locks only

**Who is affected:** a client of `core/ldap/passwordPolicy`'s
`GET /api/v1/password-policy/locked-accounts` or
`GET /api/v1/password-policy/expiring-soon`.

- Both return at most 100 accounts unless the client asks for more with
  `limit` (up to 1000), and say `truncated: true` when more matched. A
  client that needs every account must raise `limit` and show the count as
  a lower bound when `truncated` is set.
- `locked-accounts` lists only the accounts locked now by failed binds: an
  account disabled by an administrator (`000001010000Z`, SCIM's
  `active: false`) and a lock whose `pwdLockoutDuration` has run out are no
  longer there. `password-status` still reports both.

See [password policy](plugins/ldap/password-policy.md#list-locked-accounts).

## From 2.9.2

### Legacy `sub` logout marks no longer lock a person out

**Who is affected:** a deployment loading `core/auth/openidconnect` and
`core/bcl` that upgraded from a release before 2.9.0 to 2.9.0-2.9.2 while
logout marks were held.

Those releases refused every session of a person whose logout mark was
written by a release before 2.9.0, a fresh login included, until the mark
expired (a week by default): the browser looped between the application and
the provider (`ERR_TOO_MANY_REDIRECTS`). Now older sessions stay ended and a
new login goes through. Until those legacy marks expire, at most
`--bcl-retention` after the upgrade, a restart may make these people log in
again, silently when their provider session is alive. Nothing to do. See
[back-channel logout](plugins/auth/back-channel-logout.md) for how a legacy
mark is dated and how to find it in LDAP to remove it by hand.

### Deletion events carry their time

**Who is affected:** a deployment publishing `deleted` with
`core/twake/lifecycleEvents`, in particular one feeding Twake Quota, and one
whose other tools read a deletion date written with
`--twake-lifecycle-deleted-at-format generalizedTime`.

- A consumer ordering a deletion against a creation, as Twake Quota does,
  needs the time in the `deleted` payload: add `"deletedAt": "$deletedAt"` to
  that target, and with `core/twake/tombstone` set
  `--twake-lifecycle-deleted-at-attribute` (the server now warns when it is
  empty). See
  [feeding Twake Quota](plugins/integrations/lifecycle-events.md#feeding-twake-quota).
- A source naming the deletion-date attribute in a `deleted` event, such as
  `"deletedAt": "$roomNumber"`, now carries the time a removal was observed,
  where it was left out unless the entry held a date.
- A replay of a tombstone holding no readable date no longer publishes a
  target carrying that date: it is logged as an error (`result: undated`).
- A `generalizedTime` deletion date is now written with its milliseconds,
  `20261210152400.123Z`. LDAP-Rest reads both forms, and so does a
  GeneralizedTime attribute of the directory; a tool of your own reading the
  value as exactly `YYYYMMDDHHMMSSZ` must accept the fraction.

### Audit history

**Who is affected:** a deployment that wants to enable the new `audit` plugin
with its queryable History endpoint.

The plugin is off until `--audit-enabled` is set, and emits only the winston
stream until `--audit-postgres-url` names a PostgreSQL database. That queryable
sink needs the optional `pg` package installed in the deployment; without it,
the server refuses to start with a URL configured. Leave `--audit-postgres-url`
empty to run with the stream alone — then `pg` is not needed, and the console
hides the History tab.

The History endpoint is scoped by `authzLinid1`, the only authorization
plugin that implements it: load it, or the endpoint refuses every request with
`503` rather than disclose every tenant's records. A caller it cannot place is
refused with `403`. See [audit](plugins/ldap/audit.md#scope-and-the-live-search).

### Helpdesk and reader roles need a schema amendment

**Who is affected:** a deployment that wants to grant the new `authzLinid1`
helpdesk or reader roles.

The roles are off until `--authz-helpdesk-attribute` and
`--authz-reader-attribute` name the organization attributes that hold the
account DNs, and the directory's schema defines those attributes. The stock
organization schema no longer declares them, so a console shows the fields
only where the deployment adds them. Amend the directory schema (see
[`twake-role-links-schema-amendment.ldif`](../client-development/examples/ldif/twake-role-links-schema-amendment.ldif))
and set both options. Until both are set, the links store nothing and grant
nothing
([details](plugins/auth/authz-linid1.md#helpdesk-and-reader-roles)).

### Schema amendments applied as written may have dropped Twake classes

**Who is affected:** a deployment that applied
`twake-role-links-schema-amendment.ldif`,
`twake-disable-date-schema-amendment.ldif` or
`twake-mailbox-type-schema-amendment.ldif` as shipped before this release.

Their `replace: olcObjectClasses` replaced every object class of the Twake
schema entry with the one it named. Count what is left:

```bash
ldapsearch -Y EXTERNAL -H ldapi:/// -LLL -b 'cn={N}twake,cn=schema,cn=config' olcObjectClasses | grep -c '^olcObjectClasses:'
```

Fewer classes than the stock Twake schema defines (`twakeAccount`,
`twakeWhitePages`, `twakeDepartment`, the group classes…) means they were
lost: add the missing ones back from the stock schema, with
`add: olcObjectClasses`, then re-apply the amendments, which now delete and
re-add only the class they change.

### Addressed hand-overs need a schema amendment

**Who is affected:** a deployment with a transit branch that wants a
hand-over to name the organization the entry is for.

Nothing changes until `--authz-transit-target-attribute` and
`--authz-transit-note-attribute` are set. Add the two attributes to the
directory's schema first (see
[`twake-transit-address-schema-amendment.ldif`](../client-development/examples/ldif/twake-transit-address-schema-amendment.ldif)),
then set both options: the server refuses to start with only one of them, or
with no `--authz-transit-branch`
([details](plugins/auth/authz-linid1.md#handing-an-entry-over-to-an-organization)).
To let a sender find an addressee they do not read, also set
`--authz-transit-target-base`
([details](plugins/auth/authz-linid1.md#finding-the-addressee)).

### Scheduled lifecycle task

**Who is affected:** every Twake-schema deployment. The scheduled disable date
is new; what you must do depends on whether you want the feature.

A new disable date sits beside the existing deletion date: on it, the scheduled
task moves an account to the disabled state, as it deletes the account on the
deletion date. The date lives in `twakeDisableDate` (role `accountDisableDate`),
which is **not** in the stock schema: a console shows a "Disable date" field
only where the deployment adds the attribute to its own user schema.

- **Not using scheduled disable:** nothing to do. Without the attribute the
  field does not appear; without the plugin no date is acted on.
- **Using it:** add the attribute to the directory — apply
  [`twake-disable-date-schema-amendment.ldif`](../client-development/examples/ldif/twake-disable-date-schema-amendment.ldif)
  (or name an existing attribute with `--twake-lifecycle-disable-at-attribute`)
  and declare it in your user schema — **and** load `core/twake/lifecycleSchedule`.
  Storing a disable date without the plugin loaded does nothing: no task acts on
  it.

The task is **off by default**, because it disables and deletes accounts: load
alone is not enough, turn it on with `--twake-lifecycle-schedule-enabled`
(`DM_TWAKE_LIFECYCLE_SCHEDULE_ENABLED`). It then runs on a plain interval
(`--twake-lifecycle-schedule-interval`, an hour by default); the first run, one
interval after start-up, catches up on every date already past, so review the
disable and deletion dates in the directory before enabling it.

`GET ${api_prefix}/v1/lifecycle/upcoming` requires an authorization plugin that
filters searches (one registering an `ldapsearchfilter` hook); with none it
answers `503` rather than read unscoped. It is only as scoped to the caller as
that plugin is configured to be.

### Trashed entries are filed by original parent

**Who is affected:** deployments loading `core/ldap/trash`.

A deleted entry now lands one level deeper, under a container the trash
creates for its original parent: `uid=jdoe,ou=<32 hex digits>,ou=trash,…`
instead of `uid=jdoe,ou=trash,…`. Entries already in the trash stay where they
are and are still restored and purged.

- A script or tool reading the trash with a one-level search must search its
  subtree.
- The account ldap-rest binds with must be allowed to create entries anywhere
  under `--trash-base`, not only directly beneath it.

### Organizations are no longer trashed

**Who is affected:** deployments loading `core/ldap/trash` whose
`--trash-watched-bases` covers the organization tree, or is empty.

Deleting an organization now removes it for good: it no longer goes to the
trash and cannot be restored. Organizations already in the trash stay there
until purged. One an earlier release trashed together with its sub-tree
cannot be purged by the retention (it is not a leaf: a warning is logged each
run) and stays until removed by hand, leaf first; only a childless
organization goes at the end of the retention
([details](plugins/ldap/trash.md#organizations)).

## From 2.9.0

### LemonLDAP::NG location keys are written decoded

**Who is affected:** a deployment that loads `core/auth/llng` and writes a
character percent-encoded in a location key, such as
`^/api/v1/ldap/groups/%C3%A9quipe`.

`lemonldap-ng-handler` 0.10.1 and later, which LDAP-Rest now requires, match
the location keys against the request path decoded. A key holding a
percent-encoded character matches nothing, and the paths it names fall to the
`default` rule. LDAP-Rest 2.9.0 installed from npm may already run such a
handler. LDAP-Rest now stops at startup on such a key: write the character
itself (`^/api/v1/ldap/groups/équipe`). `%3F` is the exception, and stays
encoded ([details](plugins/auth/llng.md#location-rules-and-letter-case)).

## From 2.8.0

### Moving an entry out of a branch requires `delete` on that branch

**Who is affected:** a deployment using `core/auth/authzPerBranch`,
`authzLinid1` or `authzDynamic` whose administrators move or rename an entry
out of a branch they hold with `read` but not `delete`.

Moving or renaming an entry out of a branch now requires `delete` on the source
branch, where `read` was enough before. An administrator who could move an
entry out on `read` alone is answered `403`; grant them `delete` on that branch
to allow the move again.

### The SCIM base header no longer outranks a template or map

**Who is affected:** a deployment setting `--scim-user-base-header` or
`--scim-group-base-header` together with `--scim-user-base-template`,
`--scim-group-base-template`, or a templated `"*"` entry in `--scim-base-map`.

The request header now ranks below the per-tenant map, wildcard and template;
before, it outranked them. For such callers the template (or map entry) now
wins and the header is ignored. To keep routing a caller by its header, move
that caller to an explicit `--scim-base-map` entry.

### A roll-back past the back-channel-logout fix re-opens it

**Who is affected:** a deployment loading `core/auth/openidconnect` together
with `core/bcl`, that rolls back to a release before this one while logout
marks are still held in the shared store.

A "log out everywhere" now leaves its `sub` mark in place and weighs each
session's age against it. The earlier releases instead cleared that mark at the
next login. Roll back, and the old code meets the marks this release wrote and
clears them again on login, so a logout issued before the roll-back stops
ending the older sessions it was meant to — the fixed behaviour is lost at
once. Nothing needs to be done to upgrade; a roll-back, if it is necessary,
should be weighed against this. No configuration changes.

## From 2.5.0

### A console on another origin must be trusted for changes

**Who is affected:** a deployment loading `core/auth/openidconnect` or
`core/auth/llng` whose console is served from an origin other than
`--base-url`.

A request that changes something (`POST`, `PUT`, `PATCH`, `DELETE`) and that a
browser reports as coming from another origin is refused with `403`. List the
console's origin, with no path, in `--auth-trusted-origin` (or
`DM_AUTH_TRUSTED_ORIGINS`, comma-separated); with OpenID Connect, an origin
already in `--oidc-logout-origins` is trusted too. A console served by
ldap-rest itself needs nothing, nor does a client authenticated by a token,
HMAC, TOTP or JWT
([details](plugins/auth/README.md#cookie-sessions-and-other-sites)).

With `core/auth/llng`, a `--base-url` (`DM_BASE_URL`) that is set but is not
a URL now stops the server at startup: fix it or leave it empty.

### An unreadable schema or a missing storage package stops the server

**Who is affected:** a deployment loading `core/ldap/groups` or
`core/ldap/organizations` with a `--group-schema` or `--organization-schema`
that cannot be read or parsed, or `core/storage` with the `postgres` or
`valkey` backend and without the `pg` or `iovalkey` package.

The server used to log the error and serve anyway: groups or organizations
without the rules of their schema, a store failing every operation. It now
refuses to start (`Cannot load the group schema from …`, or `requires the
optional dependency …`): fix the path or the file, or install the package. A
database or a Valkey that does not answer at startup still does not stop the
server.

## From 2.4.1

### Invalid plugin overrides stop the server

**Who is affected:** a deployment loading a plugin as `module:name:{json}` whose
overrides are not a JSON object: a typo, a trailing `module:name:`, a string,
`null` or a list.

The server used to log the error and load the plugin without its overrides,
so an authentication or authorization instance ran without the
`auth_path_prefix` or `authz_for` it was given. It now refuses to start
(`Overrides for plugin … are not valid JSON`): fix the JSON. Overrides holding
several keys, which `--plugin` and `DM_PLUGINS` used to cut at their commas,
now load whole.

## From 2.4.0

### LemonLDAP::NG access rules are JavaScript

**Who is affected:** a deployment that loads `core/auth/llng` with access rules
copied from its documentation.

Those rules were Perl, and the Node.js handler runs them as JavaScript:
`$groups =~ /\badmins\b/` grants every user. Rewrite the rules of the virtual
host LDAP-Rest protects in JavaScript
([examples](plugins/auth/llng.md#example-llng-authorization-rules)).

### LemonLDAP::NG location keys are written in lower case

**Who is affected:** a deployment that loads `core/auth/llng`.

`core/auth/llng` gives the handler the request path in lower case. A location
key of a virtual host it protects that may need a capital letter, such as
`^/scim/v2/Users`, stops the server at startup: write it in lower case
(`^/scim/v2/users`) or start it with `(?i)`. A configuration reloaded with such
a key makes the plugin answer 503 until it is corrected
([details](plugins/auth/llng.md#location-rules-and-letter-case)).

## From 2.3.2

### An instance is the account whose address names it

**Who is affected:** a deployment that loads `twake/instances` or
`twake/clouderyProvision`.

An instance whose email is not the account's `mail` is no longer refused:
the instance is the account's whose address attribute names it. An instance
that a deleted account left on the Cloudery, and whose address no entry holds
any more, is given to the next account with the same slug. Load
`core/twake/tombstone` to keep a deleted account's entry, hence its address
and its instance, or remove such instances from the Cloudery
([details](plugins/integrations/instances.md#which-account-an-instance-is)).

### The address is written before the instance is built

**Who is affected:** a deployment that loads `twake/instances` or
`twake/clouderyProvision`, and whatever reads its address attribute
(`twakeWorkspaceUrl`, or `--twake-instance-fqdn-attribute`).

The address attribute now means the address of the account's instance, built
or being built: it is written when the instance is asked for, as a
reservation, no longer once the instance is built. The mark
(`twakeCreatedEventAt`, or `--twake-instance-sent-attribute`) says the
instance is built and announced, `(twakeCreatedEventAt=*)`. An address without
the mark, `(&(twakeWorkspaceUrl=*)(!(twakeCreatedEventAt=*)))`, is reserved,
being built, or, with the Cloudery, built and waiting for its organization.
A LemonLDAP login that sends the user to the address may land on an instance
still being built; `core/twake/drive` takes the `404` it then gets. The
pending accounts to make sure of are those without the mark,
`(&(mail=*)(!(twakeCreatedEventAt=*)))`, no longer those without an address.
With `twake/clouderyProvision`, which writes no mark, a reservation is an
address without `twakeOrganizationId`
([details](plugins/integrations/instances.md#what-the-address-and-the-mark-say)).

### Slugs keep no dash with the Cloudery

**Who is affected:** a deployment that loads `twake/instances` or
`twake/clouderyProvision` with the Cloudery, and whose uids hold a `-`.

`--twake-instance-slug-dashes` defaults to `auto`: no `-` in a slug with the
Cloudery, which refuses it, and kept with cozy-stack. A uid like
`jean-claude.dusse` now gets `jeanclaudedusse`. An account whose address holds
the dashed slug, or a numbered form of it, keeps its instance there: the
address is asked about as before. An account with no address yet gets the new
slug. `twake/clouderyProvision` provisions on a SCIM create only, so only its
new accounts are concerned. Give `--twake-instance-slug-dashes true` to keep
the former slugs ([configuration](configuration.md#coretwakeinstances)).

## From 2.2.2

### The bulk import writes below the base its schema names

**Who is affected:** every deployment loading `core/ldap/bulkImport` or
`core/ldap/enterpriseRules`.

The schema file is now read in the format the documentation points it at: the
entity one (`entity.base`, `entity.mainAttribute`, `attributes`), as the
shipped `static/schemas/twake/*.json` are written, or the flat import one.
The documented
`--bulk-import-schemas "users:./static/schemas/twake/users.json"` therefore
imports into `ou=users,<base>` under `uid`, instead of writing `cn=…,<base>`
at the directory root with none of the schema's attributes read. Rows written
there before are left where they are: delete them or move them into the
branch, no entity covers them.

A schema naming neither `base` nor `entity.base` is no longer loaded; give it
the base to write into.

`core/ldap/enterpriseRules` now refuses a write carrying a mail address on an
entry no entity covers, with a `400`. That covers the bulk import, the app
accounts (`appAccountsApi` is exempt: its accounts copy the user's address),
SCIM and any custom plugin writing a mail address outside a branch an entity
declares. Declare the branch as a flat resource, or write the entry below one.
See [bulk import](plugins/ldap/bulk-import.md#schema-configuration-format).

### The bulk import refuses columns the schema does not declare

**Who is affected:** deployments loading `core/ldap/bulkImport` with a schema
that sets `"strict": true`.

A non-empty column the schema does not declare fails its row, as the API of
the same entity refuses it. So does a column under an attribute the API does
not let a client set, `"generated": true` or `"readOnly": true`, the main
attribute excepted. In the shipped `twake/users.json`, that covers
`twakeAccountStatus` and `twakeDeliveryMode`, which an import may set today.
Remove the column, or declare the attribute in the schema; the flat import
format (`properties`) declares no `strict` and keeps accepting such columns.
See [bulk import](plugins/ldap/bulk-import.md#declared-attributes).

## From 2.1.1

### TOTP requires the user name

**Who is affected:** every deployment loading `core/auth/totp`.

`Authorization: Bearer <code>` is refused. Write
`Authorization: Bearer <name>:<code>`, where `<name>` is the name given in
`--auth-totp`; the server checks only that user's secret. A code is accepted
once per user, so a replay, or a second request with the same code inside its
time step, is refused: wait for the next code. Each process remembers its own
accepted codes; with several replicas a code can be used once against each
until they share state. Update the bundled `TotpAuthClient` to pass `user`;
see [TOTP](plugins/auth/totp.md#usage).

### Rate limits use the TCP peer without `trustedProxy`

**Who is affected:** a deployment that relied on a reverse proxy overwriting
`X-Forwarded-For` and did not load `core/auth/trustedProxy`.

`rateLimit`, `crowdsec` and `weblogs` no longer read the header themselves:
without `trustedProxy` the TCP peer is the client, so every request through a
proxy shares one rate-limit counter and one CrowdSec lookup. Load
`core/auth/trustedProxy` with the proxy addresses; it now reads an appended
chain from the right, so the proxy need not overwrite the header. See
[trusted proxy](plugins/auth/trusted-proxy.md).

### OpenID Connect requires a session key of its own

**Who is affected:** every deployment loading `core/auth/openidconnect`.

`--oidc-session-secret` / `DM_OIDC_SESSION_SECRET` is now required, and the
plugin refuses to start without it or with a value equal to, or a fragment
of, `DM_OIDC_CLIENT_SECRET`. The cookie holds the whole session, so its key
must not be the client secret known to the provider's administrators. Set a
key of its own, at least 32 characters; see
[OIDC](plugins/auth/oidc.md#session-key). Give it to every replica.

Sessions opened before the upgrade were encrypted with the client secret
and are refused: every user signs in again. During a rolling upgrade, old
and new replicas reject each other's cookies until the rollout completes.
A later rotation keeps the previous key in the list while its sessions
expire ([OIDC](plugins/auth/oidc.md#session-key)).

## From 2.0.3

### An `authzDynamic` flag must be a JSON boolean

**Who is affected:** a deployment loading `core/auth/authzDynamic` whose
token entries hold a `read`, `write` or `delete` flag in `description` as a
string or a number (`"true"`, `"yes"`, `1`) instead of the boolean `true`.

That flag grants nothing after the upgrade: the permission is refused on
the branch, and each reload logs `… not a boolean: permission refused`,
naming the token entry and the branch. Write the JSON boolean `true` for the
permissions the token holds. A flag written `"false"`, `"no"` or `"0"`
refuses too, as it was meant to.

### A malformed trusted proxy stops the server

**Who is affected:** a deployment whose `--trusted-proxy` /
`DM_TRUSTED_PROXIES` holds something that is neither an address nor an
`address/prefix` network, such as `10.0.0.0/2.`, `10.0.0.0/24x` or `:::`.

`core/auth/trustedProxy` refuses it at startup (`Invalid trusted proxy
address "…"`) instead of reading its leading digits and trusting another
network: `10.0.0.0/2.` was read as `10.0.0.0/2`, a network covering
`0.0.0.0/2`. An IPv4-mapped address remains accepted. A trusted entry
carrying a zone index (`fe80::1%eth0`) is refused too: the same link-local
address names another host on another link. Fix the entry.

## From 2.0.2

### A console on another origin must be trusted for logout

**Who is affected:** a deployment whose console is served from an origin
other than `--base-url`, for example a front-end calling the API with its own
`apiBaseUrl`.

`/logout` refuses a request a browser reports as coming from another site.
List the console's origin in `--oidc-logout-origins` (or
`DM_OIDC_LOGOUT_ORIGINS`, comma-separated); otherwise its sign-out link
answers `403` and the session stays. A console served by ldap-rest itself,
from `--base-url`, needs nothing.

### The organization tree is held to branches

**Who is affected:** a deployment using `core/auth/authzLinid1`, or
`core/auth/authzPerBranch` with `--authz-filter-attached-entries`.

An administrator no longer reads the organizations of another branch: a
single read answers `404`, and a subnode listing or a search returns only the
branches they hold. The tree names every branch, its description and its
local administrators, which an administrator of one branch has no business
reading. `organizations/top` still answers one of their branches — or the
top organization for a caller named in no `twakeLocalAdminLink` — and the
transit branch's own entry stays readable so that the console can open its
card from the scope banner. Naming the tree top directly is refused like any
organization outside their branches.

A console drawing the whole tree from an administrator's session draws their
branches only. A client that listed the tree to let one administrator choose
another branch as a destination loses that choice; the write was refused on
the destination branch anyway.

## From 1.3.0

### A plugin with its own `service` member

**Who is affected:** a plugin built outside this repository that declares a
field, getter or method named `service`.

`DmPlugin` now has `service(token)`, which returns the instance another plugin
provides under a service token. Rename the plugin's own `service` member. See
[plugin services](../plugin-development/services.md).

### A plugin with its own `provides` member

**Who is affected:** a plugin built outside this repository that declares a
field named `provides`.

`DmPlugin` now has `provides`, the services a plugin offers to others. Rename
the plugin's own `provides` member, or it becomes the list of services the
plugin declares. See
[plugin services](../plugin-development/services.md#providing-a-service).

### A path parameter is percent-decoded once

**Who is affected:** a client that encoded a path parameter twice to reach an
identifier holding `%`, sending `/users/100%2525` for the entry `100%`.

The parameter is decoded once now, as RFC 3986 spells it: an identifier
holding `%` goes out as `100%25`. A parameter still encoded twice names the
escaped text, so `/users/100%2525` addresses the entry `100%25`
([details](../client-development/api/rest-api.md#url-encoding)).

### A paged search opens its connection on the first page

**Who is affected:** a plugin calling `ldap.search()` with paging, leaving the
returned generator unread and expecting a connection to have been opened, or
expecting a connection or hook error from the call itself.

A paged search takes its pooled connection when the first page is read, not
when `search()` is called. A generator that is never walked holds no
connection, and the next request can use the slot. A connection or bind
failure, the 30 s wait for a pooled connection and an `ldapsearchresult` hook
that refuses are answered on the first page, not by the call; a read that
must fail when it is made uses `paged: false`.

### A deletion date written in another shape

**Who is affected:** a deployment whose writer writes the lifecycle deletion
date as something other than an ISO 8601 date or a GeneralizedTime with its
zone — for example `date '+%F %T'` (`2025-01-01 12:00:00`), an RFC 2822 date,
or a US-style `01/02/2025`.

The deletion date is read only in those two shapes now, where the default
`iso8601` mode handed anything else to `new Date()`. An unreadable date makes
`erase` answer `409` without `force`, leaves `deletedAt` out of the events,
and a rule whose payload holds only `$changed.<date>` publishes nothing. Write
an ISO 8601 date, such as with `date -u '+%Y-%m-%dT%H:%M:%SZ'`, or a
GeneralizedTime with its zone, and see
[lifecycle events](plugins/integrations/lifecycle-events.md#configuration).

## From 1.2.1

### A plugin written against the old hooks API

**Who is affected:** a deployment loading a plugin built outside this
repository that calls `launchHooks` / `launchHooksChained`, or subscribes
to a `*done` hook with its arguments packed in one tuple.

Hooks are raised through `this.hookBus`, and every hook is declared in
`src/hooks.ts`: a plugin raising or subscribing to a hook the server does
not declare no longer compiles. A notified hook — `ldapadddone`,
`ldapaddafter`, `ldapmodifydone`, `ldaprenamedone`, `ldapgroupadddone`,
`ldapgroupmodifydone`, `ldapgrouprenamedone`, `ldapexternaluseradded` — now
gets its arguments one by one: `(dn, entry, context) => …`, not
`([dn, entry], context) => …`. The packed form still compiles — parameters
are bivariant — and then reads the DN's first character, so a plugin left
as it was stops reacting without saying so. `ldapgroupdeletemember` threads
`[cn, member]`, a single member DN, as it always handed one.

A test waiting for a hook to land waits on `await server.hookBus.settled()`
rather than sleeping. See [hooks](../plugin-development/hooks.md#the-bus).

### A plugin with its own `options` or `optionDefinitions` member

**Who is affected:** a plugin built outside this repository that declares a
field, getter or method named `options`, or a static field named
`optionDefinitions`.

`DmPlugin` now has `options()`, which returns the values a plugin declared
through `optionDefinitions`. Rename the plugin's own `options` member; a
plugin that does not declare options keeps reading `this.config` as before.

### A plugin extending `TwakePlugin`

**Who is affected:** a plugin built outside this repository whose class extends
`TwakePlugin`.

The base constructor takes the WebAdmin URL, token and concurrency instead of
the names of the options holding them:

```ts
import { jamesOptionsOf } from 'ldap-rest/plugin-twake-james.options';

const options = jamesOptionsOf(server.config);
super(server, {
  url: options.james_webadmin_url,
  token: options.james_webadmin_token,
  concurrency: options.james_concurrency,
  urlOption: 'james_webadmin_url',
  tokenOption: 'james_webadmin_token',
  concurrencyOption: 'james_concurrency',
});
```

The three `*Option` fields only name the option in the startup error and the
missing-token warning. `concurrency` must be a positive integer; the base
refuses anything else, naming `concurrencyOption`.

### A plugin building SCIM's exported helpers

**Who is affected:** a plugin built outside this repository that constructs
`ScimUsers`, `ScimGroups`, `ScimBulk`, `ScimDiscovery` or `BaseResolver`, or
calls `scimBodyParser`.

These take the SCIM options instead of a plain `Config`:

```ts
import { scimOptionsOf } from 'ldap-rest/plugin-scim-scim.options';

const options = scimOptionsOf(config);
```

`BaseResolver` keeps its `(config, options)` form; the others take the checked
values beside what they already require.

### An invalid SCIM or Twake value

**Who is affected:** a deployment setting a SCIM limit to zero or a negative
number, giving a per-instance override of the wrong JSON type, or setting the
James, Calendar, Drive or migration proxy concurrency to the wrong type.

These options now refuse a value below 1 when the plugin loads: a zero used
to be silently replaced by the default, and a negative value used as it was.
Remove the option to keep the default, or give it a positive number.

A per-instance override (`--plugin core/scim:name:{...}`) must also use the
option's JSON type: `{"scim_max_results": "50"}` and `{"scim_user_base":
null}` are refused, where the quoted number used to be coerced and the null
treated as unset. The applicative accounts options refuse the same:
`{"max_app_accounts": "5"}` used to be kept as the string, and
`{"applicative_account_attribute": "cn"}` was spread into `['c', 'n']`.

The James, Calendar, Drive and migration proxy concurrency used to replace a
value that was not a number with `10`, and now refuses it. A zero or a
negative value was already refused by `p-limit`, and the message now names
the option. The other Twake options also refuse a value of the wrong JSON
type in an override.

A zero `--twake-group-max-page-limit`, `--twake-instance-timeout`,
`--cloudery-workflow-poll-interval-ms` or
`--cloudery-workflow-max-attempts` used to be replaced by the default and is
now refused.

The authentication and authorization options are checked the same way. A zero
`--rate-limit-window-ms`, `--rate-limit-max`, `--crowdsec-cache-ttl`,
`--authz-per-branch-cache-ttl` or `--authz-dynamic-cache-ttl` used to be
replaced by the default and is now refused. A zero `--auth-totp-step` or
`--auth-hmac-window` was accepted and broke the plugin — every counter was
`Infinity`, every signature not made in the same millisecond was refused — and
is now refused at startup. A zero `--ldap-organization-max-subnodes`,
`--ldap-raw-max-results`, `--ppolicy-warn-days`, `--ppolicy-min-length` or
`--bcl-retention` used to be replaced by the default and is now refused.

`ConfigParser` keeps an empty string for a string option. A plugin reads the
declared default instead when that default is not empty, as its `|| default`
used to: `DM_COZY_ADMIN_USER=` gives `admin`, `DM_CLOUDERY_OFFER=` gives
`b2b_twake_default`. An option whose empty value means something says so in
its declaration (`--cozy-apps`, `--cozy-user-deleted-routing-key`,
`--twake-instance-cozy-apps`, `--twake-instance-cozy-context`,
`--twake-instance-cloudery-offer`) and keeps it; an option whose default is
empty keeps the empty string.

### The group member check option

**Who is affected:** a deployment passing `--group-allow-unexistent-members`.

That spelling was stored under a key the groups plugin never read, so it never
disabled member validation. The option is now `--groups-allow-unexistent-members`
and `DM_ALLOW_UNEXISTENT_MEMBERS`, which the plugin reads; the old spelling is
gone.

### A config key a plugin did not declare

**Who is affected:** a plugin built outside this repository reading an option
through `this.config.<name>` without declaring it.

`Config` no longer has an index signature, so such a read does not compile.
Declare the option with `defineOptions` and read it through `this.options()`
(see [plugin options](../plugin-development/options.md)); the declaration also
makes the option known to the startup report and its `env` variable read.

### Node 22 or later is required

**Who is affected:** a deployment running on Node 20 (end of life
2026-04-30). A deployment of the published image is not: it is built on Node 24.

`engines` declares `>=22`, and the CI runs the suite on 22, 24 and 26. Node
20 is neither tested nor supported.

### Values past 4096 characters, and an address with a trailing or empty label

**Who is affected:** a deployment whose schemas accept a value longer than
4096 characters, or an address such as `a@b.c.` or `a@b..c` in an attribute
whose pattern came with the shipped schemas.

A schema `test` pattern is no longer run on a value longer than 4096
characters; the value is answered 400, naming the length, before the pattern
sees it, so that a pattern cannot be made to walk several kilobytes. This
holds for every attribute in every schema which carries a pattern, a
deployment's own included, and none of the shipped schemas declares a longer
limit. An attribute holding longer values declares its own `maxLength`, a
whole number of characters, or the server refuses to load the schema:

```json
{
  "sshPublicKey": {
    "type": "array",
    "items": { "type": "string", "maxLength": 16384, "test": "^[^\\r\\n]*$" }
  }
}
```

The address patterns shipped with the schemas no longer accept a trailing dot
or an empty label: `a@b.c.`, `a@b..c` and `a@.b.c` are refused. Entries already holding
such a value stay as they are; the value is refused the next time that
attribute is written. A deployment that copied one of these patterns keeps
its own copy, unbounded only if it declares no `maxLength`; the patterns to
use are in the
[schema reference](../../docs/client-development/schemas/README.md#test-optional).

### A `null` under a name the schema does not declare

**Who is affected:** a client sending `null` to an entity whose schema does
not declare the attribute, or to an entity without a schema — the
`dhcpHosts` and `dnsRecords` schemas shipped with `"strict": false` among
them.

Such a write answered 500, with nothing written. It now succeeds: the key is
left out of a creation or an `add`, and clears the attribute in a `replace`.
No action is required. A strict schema still answers 400 for such a name, and
the value is written as if the key were left out, so a client relying on the
500 to notice a misspelt attribute no longer hears about it — see
[what a value must look like](../client-development/schemas/README.md#what-a-value-must-look-like).

## From 1.2.0 to 1.2.1

### `{org}` once in a Twake branch pattern

**Who is affected:** a deployment whose `--twake-group-base`,
`--twake-group-user-base` or `--twake-space-base` holds `{org}` more than
once. None is known.

The server refuses to start on such a pattern. It filled the first `{org}`
only and read the organization back from the first one, so a second
occurrence never worked; now that every occurrence is filled, the two
readings would disagree.

## From 1.1 to 1.2.0

### The process stops on an uncaught exception

**Who is affected:** every deployment; a supervisor, Kubernetes or systemd,
restarts the process, as it should.

An exception nothing caught was logged and the process kept serving in a
state nobody knew. The binary now shuts down and exits with 1. On
`SIGTERM` it also drains what is in flight within `--shutdown-timeout`
(20 s) and closes its connections before the signal ends it, where the
signal ended the process at once, the broker connection closed first when
`core/rabbitmq` was loaded. A host assembling the server in its own
process gets neither unless it asks: `run()` no longer installs the handlers
that logged an uncaught exception or an unhandled rejection and kept the
process alive, so without `exitOnCrash()` or handlers of its own, Node's
action applies and the process ends on either. See
[shutdown](operations.md#shutdown).

### The readiness of a pod follows the directory

**Who is affected:** a deployment of the Helm chart, whose probes now call
`GET /healthz` and `GET /readyz` instead of opening the listen port.

A pod leaves the endpoints while the directory does not answer, where it
kept receiving requests and answering 500; a rollout started during a
directory outage waits for the directory. Both routes are served without
authentication: an Ingress routing `/` exposes them, keep the two paths to
the cluster. See [operations](operations.md#health-and-readiness).

### `--ldap-dn` and `--ldap-pwd` are required

**Who is affected:** a deployment that left one of them unset, and so bound
as `cn=admin,dc=example,dc=com` or with the password `admin`; the published
Docker image carried both in its `ENV`, and the Helm chart's example only set
the password.

The server now stops at startup naming the missing option. Set `DM_LDAP_DN`
and `DM_LDAP_PWD` (or `--ldap-dn` and `--ldap-pwd`) to the values that were
implied.

### Every entity route checks the shape of a value

**Who is affected:** a script or connector writing through `/api/v1/ldap/<entity>`,
`/api/v1/ldap/groups` or `/api/v1/ldap/organizations` text that is not a
number for a `number` or `integer`, a `delete` of a `required` attribute as
a whole, or a change naming an attribute a strict schema does not declare;
one writing through `/api/v1/ldap/<entity>` several values for an attribute
the schema does not type `array`; and one changing a `fixed` attribute of a
group, which the server dropped from the change and answered 200. The
server now answers 400, naming the attribute. A group creation sending a
value under a `fixed` attribute now writes the schema's default, or the
value when the schema gives none, where it wrote nothing. The shipped LSC connector sends shapes that stay
accepted, a list of one in a `replace` and one value for an `array` on a
creation; its whole-attribute delete is refused for a `required` attribute,
as any, and a group synchronisation that forces `objectClass` or another
`fixed` attribute now has the whole update refused: keep those attributes
out of the group updates.

Send one value for a single-valued attribute, a list for an `array` (one
value, or a list of one, is taken either way), numbers as numbers or digits,
and `null` or `[]` in a `replace` to clear an attribute. The rules are in
[what a value must look like](../client-development/schemas/README.md#what-a-value-must-look-like).

### `--logger`: `console` or `file`

A `DM_LOGGER` set to anything else wrote `error.log` in the working
directory; the server now stops at startup. Set `DM_LOGGER=file` to keep
that file, and `DM_LOG_FILE` to name another one. An empty `DM_LOGGER` is
`console`.

## From 1.0 to 1.1.0

### The static files can no longer be framed by another origin

`core/static` sends `Content-Security-Policy: frame-ancestors 'self'` and
`X-Frame-Options: SAMEORIGIN`. A page of another origin, another sub-domain
or port of the same site included, that showed one of its applications in an
`<iframe>`, a portal for instance, now shows an empty frame. Name it:

```bash
--static-csp "frame-ancestors 'self' https://portal.example.com"
--static-frame-options off
```

See [security headers](plugins/utilities/static.md#security-headers).

### `--static-name`: an empty value is `static`

With `DM_STATIC_NAME=` the files were served at the root while the
configuration API and SCIM announced `/static`; they are now served under
`/static`. Slashes around the name are left out (`/static/` is `static`). A
name Express would not match as written, with an empty, `.` or `..` segment,
or what a URL encodes or Express reads as route syntax in it (a space, a
letter outside ASCII, `:`, `*`, `?`, `#`, `%`, brackets, quotes…), stops
the server at startup.

## From 0.26 to 1.0.0

Every breaking change since 0.26.0. Authorization fails closed in 1.0.0:
what used to pass because a call site forgot the request, or because a
name was spelled otherwise, is now judged, and may be refused.

### Attribute names in a write: one name per attribute, no option

**Who is affected:** a client, a CSV of the bulk import or a plugin writing
an attribute with an option other than `;binary` (`title;lang-fr`,
`member;x-tag`), or naming one attribute twice in one part of a write
(`mail` and `MAIL`, `mail` and `rfc822Mailbox`).

Every add and modify now names its attributes as this server does before
it is judged: the name is resolved through the directory schema, so `MAIL`,
`rfc822Mailbox` and `0.9.2342.19200300.100.1.3` are all written `mail`.
The spelling kept is the configuration's or a loaded schema's, else the
first name the directory declares. An option other than `;binary` is
refused with a 400: a tagged value is one of its own, which the rules
guarding the attribute would not see. Two names for one attribute in one
`add`, `replace` or `delete` are refused with a 400 too. Values already
stored under an option are still read, but cannot be written or deleted
through ldap-rest: clean them up in the directory.

A rename gives the entry one value of the attribute it is already named by
(`cn=new` for a group named by `cn`): a new RDN holding several values, or
naming another attribute, is refused with a 400. The directory writes the
values of the new RDN on the entry, where no check of a write saw them.

When the directory schema cannot be read, the names, aliases and OIDs of
the standard types (`cn`, `mail`, `uid`, `ou`…) are still resolved, as are
the spellings of the configuration and the schemas. A name given as another
OID is refused, and another alias is written as given.

### SCIM group members are looked up as the caller

**Who is affected:** a SCIM client writing group members by DN, and one
that tells an absent user from a hidden one by the message of
`PUT /Users/{id}`.

A member given by DN in `POST`, `PUT` or `PATCH /Groups` was taken as it
stood. It is now looked up as the caller, as a member given by id is: a DN
the caller cannot read, or that names no entry, is left out of the group,
and under a model judging by branch a member in a refused branch makes the
whole write refused. A DN outside the user base is left out, compared RDN by
RDN. A client that wrote members it may not read asks an administrator
whose rules cover them.

`PUT /Users/{id}` on a user that is not there answered `Resource not found`;
it now answers `User {id} not found`, as it did for a user the caller may
not read. The status, `404`, is unchanged.

### The group routes take a DN for a group only

**Who is affected:** a client calling `/api/v1/ldap/groups/{cn}` with a
DN rather than a name.

A DN given to these routes, to read, write, delete, create or rename a
group, must name a group below the groups branch (`--ldap-group-base`),
named by the groups' main attribute (`--ldap-groups-main-attribute`, `cn`
by default) and of a group class (`--group-class`, or a standard one) the
caller reads; anything else answers `404 Group not found`, and a DN the
directory would refuse `400`. A client that managed the organization
groups of `core/twake/groups` by DN through these routes, when they lie
outside `--ldap-group-base`, uses `/api/v1/organizations/{id}/groups`.
A deployment whose groups carry a class of their own, and none of the
standard ones, declares it in `--group-class`.

### Reference data still in use is not deleted

**Who is affected:** a deployment loading the shipped `twake` or `example`
schemas with `core/ldap/enterpriseRules`.

Deleting a mail domain an organization links, or a nomenclature value an
entry holds (account status, delivery mode, personal title, list type,
mailbox type), answers `409 still referenced` instead of leaving the
reference naming nothing. Change the referrers first. A deployment with
its own schemas marks its pointers `"referentialIntegrity": "restrict"` to
get the same. References are looked for under the base each entity is
configured with; a base the directory does not hold is logged once and
holds none.

### Plugins: an operation naming no request is judged as the caller

**Who is affected:** a third-party plugin calling `this.server.ldap.search`,
`add`, `modify`, `rename` or `delete` without a request, from a route, while
an authorization plugin is loaded. `move` is the server's and stays unjudged:
move an entry for a caller with `rename`.

Such an operation used to pass unjudged, as the server's. While an
authenticated request is being served, it is now judged as that request's
caller, and refused where the caller may not. Hand the request down
(`ldap.forRequest(req)`), or, for the server's own work, go through
`ldap.system`. Hooks run outside the request and keep acting as the server.

Under `core/auth/authzDynamic`, a hook's operations that named no request
used to be judged against the token, through an async context of the
plugin's own; they now act as the server, as under the other authorization
plugins. A hook writing on the caller's behalf passes the request it is
handed. That context, `authzContext`, is no longer exported: read the token
off the request (`req.authzToken`).

### An authorization plugin needs an authentication plugin

**Who is affected:** a deployment loading `core/auth/authzPerBranch`,
`core/auth/authzLinid1` or `core/auth/authzPerRoute` without any
authentication plugin.

Such a server no longer starts. No request carried an identity, so each of
these plugins stepped aside and every request passed, whatever the rules
said. Load the authentication plugin the rules were written for, or remove
the authorization plugins to serve the directory openly, as it already was.

### Nested branch rules of `authzPerBranch`

**Who is affected:** a deployment of `core/auth/authzPerBranch` whose rules
for one user, or one group, name a branch and a sub-branch of it.

The rule of the sub-branch now applies to everything below it, whatever
order the two are written in. It used to apply only where it matched
exactly — the sub-branch entry, and writes on its direct children, judged
on their parent — and below that the first rule written won. A sub-branch rule that
was ignored, a restriction or a grant, now takes effect in single reads and
writes and in searches: a search on the parent no longer lists what the
sub-branch rule refuses, so a listing may now be shorter. Check such rules:
they now mean what they say.

`default` no longer adds to what the rules grant: it applies to a
permission none of the rules that apply sets. A rule's `read`, `write` or
`delete` set to `false` now refuses, where `"default": {"read": true}` used
to grant it anyway. A permission a rule leaves unset is still the
default's, not the broader rule's.

Renaming or moving an entry a rule names, or one holding such an entry, now
needs read and write permission at each of those rules, and deleting it
needs delete there; changing the entry itself needs that rule's write
permission, as does creating it. A write setting the organization link and
changing anything besides the link and its path needs write where the
entry stands — its branch, or under `--authz-filter-attached-entries` the
organization it leaves: it used to need only read there, so the rest of
the write — a password, say — went through. Moving an entry between
organizations is unchanged.

### Organization groups need read access to the organization

**Who is affected:** a deployment loading an authorization plugin together
with `core/twake/groups` (and `core/twake/spaces`, which goes through it).

The `/organizations/{id}/groups` and `/organizations/{id}/spaces` routes read
as the caller. A client calling them must be granted read access to the
organization, its groups and its users, write access to change them and
delete access to delete one. An organization it cannot read answers `404`,
and a user it cannot read `404 USER_NOT_FOUND` where it used to get `403`.

Under `core/auth/authzLinid1` or `--authz-filter-attached-entries`, groups
written in an organization's branch now carry its link
(`--ldap-organization-link-attribute`): creating or changing a group needs
write on the organization, and a group without a link is read and changed by
every administrator. Link the groups written before; this script is an
example to adapt to your patterns, attribute names and organization names
(it expects plain ones, without spaces or commas):

```sh
# Connection to the directory, as for any ldapsearch
OPTS="-H ldap://localhost -D cn=admin,dc=example,dc=com -w secret"
# --twake-group-organization-dn and --twake-group-base, {org} left out
ORGS="dc=example,dc=com"
for org in $(ldapsearch $OPTS -LLL -s one -b "$ORGS" '(ou=*)' ou |
  sed -n 's/^ou: //p'); do
  ldapsearch $OPTS -LLL -o ldif-wrap=no -s one \
    -b "ou=groups,ou=$org,$ORGS" '(!(twakeDepartmentLink=*))' objectClass |
    awk -v link="ou=$org,$ORGS" '
      function flush() {
        if (!dn) return
        print "dn: " dn "\nchangetype: modify"
        # The class is added only to a group lacking one allowing the link
        if (!held) print "add: objectClass\nobjectClass: twakeGroup\n-"
        print "add: twakeDepartmentLink\ntwakeDepartmentLink: " link "\n"
        dn = ""
      }
      /^dn: / { flush(); dn = substr($0, 5); held = 0 }
      tolower($0) ~ /^objectclass: (twakegroup|twakestaticgroup)$/ { held = 1 }
      END { flush() }'
done | ldapmodify $OPTS
```

### The organization link holds one organization

**Who is affected:** a client or a CSV writing several organization links on
one entry, or an empty one.

A write giving the organization link (`--ldap-organization-link-attribute`)
several values, or an empty value, is refused with a 400: only one of them
was judged. Under any spelling of the attribute, adding a link to an entry
that had none is judged as a move: write where it goes and, judged by
branch, read where it stands.

### Smaller changes in answers

- `GET /api/v1/ldap/raw/search` below a base the caller may not read
  answers 404, as for a base that is not there; under `authzPerBranch`
  judging by DN it answered 403.
- Changing only the case of an account's mail is refused (409) while an
  applicative copy holds the old spelling, which the directory takes for
  the same address.

### External members in a domain the directory declares

**Who is affected:** a deployment of `core/ldap/externalUsersInGroups`
adding as external members addresses in a mail domain the directory
declares, without listing it in `--mail-domain`.

Such a member is refused, as one in a `--mail-domain` already was. The
managed domains are now also those of the directory's domain branches,
[docs](plugins/ldap/external-users.md#important-notes); `GET /config` lists
them in `managedDomains`.

### Quota and app accounts need read access to the account

**Who is affected:** a deployment loading an authorization plugin
(`core/auth/authzPerBranch`, `authzLinid1`, `authzDynamic`) together with
`core/twake/james` or `core/twake/appAccountsApi`.

`GET /users/{user}/quota-usage` and the app account routes answer `404` for
an account the caller cannot read. A client calling them must be granted
read access to the accounts it asks about, as it already needed write
access to create or delete an app account.

## To 0.24.0

### Links to deleted accounts

**Who is affected:** a deployment using the Twake schemas, or any schema
whose links to accounts now carry `referentialIntegrity: "remove"`
([details](plugins/ldap/enterprise-rules.md#deletion-and-references)).

Accounts deleted from now on leave the links naming them. Those deleted
before still appear as managers, local administrators, delegates or owners,
and an account created again at the same address gets their rights. List
the dangling ones and remove them:

```sh
# Connection to the directory, as for any ldapsearch
OPTS="-H ldap://localhost -D cn=admin,dc=example,dc=com -w secret"
BASE="dc=example,dc=com"
for attr in twakeLocalAdminLink twakeManagerLink twakeDelegatedUsers \
  owner manager; do
  ldapsearch $OPTS -LLL -o ldif-wrap=no -b "$BASE" "($attr=*)" "$attr" |
    sed -n -e 's/^dn: //p' -e "s/^$attr: />/p" |
    while IFS= read -r line; do
      case "$line" in
        ">"*) target="${line#>}"
          ldapsearch $OPTS -LLL -s base -b "$target" dn >/dev/null 2>&1 ||
            echo "$dn: $attr $target" ;;
        *) dn="$line" ;;
      esac
    done
done
```

Then, for each line, delete that value
(`ldapmodify`, `delete: <attribute>` with the DN shown). `owner` and
`manager` may also be listed for entries no schema marks `remove`, an
account's `manager` say: check before deleting those.

## To 0.22.0

### James follows the mail domains

**Who is affected:** a deployment that loads `twake/james` and holds mail
domain entries (`twake/nomenclature/twakeDomain.json`, or any schema giving
an attribute the `domainName` role).

From now on, adding a domain entry creates the domain in James, and deleting
one removes it there. A domain an organization still links, or that an
address still uses, can no longer be deleted (`409`): unlink it and move the
addresses first. The domains the directory already holds are not created in
James at startup: check that James knows each of them
(`GET /domains` on the WebAdmin) before relying on the directory.

If `core/ldap/trash` watches the domain branch, as it does when
`--trash-watched-bases` is empty, a warning in the log says so: keep the
domains out of the trash,
[details](plugins/integrations/james-mail.md#trash).

To let the administrators of the whole directory add and delete domains
while every administrator keeps reading them, name the domain branch in
`--authz-global-write-branches`
([global branches](plugins/auth/authz-linid1.md#global-branches)).

## To 0.21.0

### Accounts another tool created

**Who is affected:** a deployment that loads `twake/instances` with the
Cloudery, where another tool creates accounts under `--twake-instance-dn`
without the classes of `--user-class` (a plain `inetOrgPerson`, say).

Those accounts have an instance but neither its address nor the mark: the
directory refused the write. Once deployed,
[make sure of each pending account](plugins/integrations/instances.md#making-sure-an-account-has-its-instance): the call gives it the class it needs.

### Several password policies

**Who is affected:** a deployment that loads `core/ldap/passwordPolicy`
without `--ppolicy-default-dn`, whose directory holds several `pwdPolicy`
entries.

`GET /password-policy` answers `{}` and accounts without
`pwdPolicySubentry` are reported without expiry, until
`--ppolicy-default-dn` names the policy slapd's `olcPPolicyDefault` names. A
warning in the log says so.

## To 0.20.3

### Members whose uid the Cloudery refused as a slug

**Who is affected:** a deployment that loads `twake/instances` with the
Cloudery, whose members were created through SCIM or the API with a `uid`
holding characters such as `_` or `@`.

Those members got no instance: the Cloudery refused their slug. Once
deployed,
[make sure of each pending account](plugins/integrations/instances.md#making-sure-an-account-has-its-instance).
Two members whose `uid`s reduce to the same slug cannot both have an
instance: the second call answers `409`,
[details](plugins/integrations/instances.md#providers).

## To 0.20.2

### Members of organizations created before 0.13.0

**Who is affected:** a deployment that loads `twake/instances` with the
Cloudery and has organizations created before 0.13.0 that got members since.

Those members have neither an address nor the mark, and adding another
member does not release them. Once deployed,
[make sure of each pending account](plugins/integrations/instances.md#making-sure-an-account-has-its-instance),
as a caller who may write the organization entry. The first call announces
the organization, and each member's `user.created` follows once its instance
is built, [details](plugins/integrations/instances.md#organizations).

## To 0.20.0

### Team mailboxes keep their members to their domain

**Who is affected:** a deployment that loads `twake/james` and has team
mailboxes whose members, or some of them, have their address at another
domain than the mailbox's.

A write that adds such a member, or moves a team mailbox to a domain its
members are not at, is now refused with a `409`. The team mailboxes already
holding one stay as they are until their members or their address change,
[details](plugins/integrations/james-mailboxes.md#members-belong-to-the-mailboxs-domain).

To keep cross-domain team mailboxes, set `--james-team-mailbox-any-domain`
(`DM_JAMES_TEAM_MAILBOX_ANY_DOMAIN=true`).

## To 0.19.0

### Forwards are no longer copied to Twake Mail

**Who is affected:** a deployment that loads `twake/james` and stores
forwards in `--forward-attribute` (`mailForwardingAddress` by default).

`twake/james` no longer applies the changes of that attribute to Twake Mail's
forwards: users set them in Twake Mail. The forwards already in Twake Mail
stay as they are, except those left on an address an account takes, removed
as before,
[details](plugins/integrations/james-mail.md#forwards-left-on-an-address).

To keep the directory as the owner of the forwards, set
`--james-sync-forwards` (`DM_JAMES_SYNC_FORWARDS=true`); it then overwrites
what users set in Twake Mail,
[details](plugins/integrations/james-mail.md#forwards).

## To 0.18.0

### Mailing lists are no longer copied to James

**Who is affected:** a deployment that loads `twake/james`.

`twake/james` no longer creates, fills or deletes James address groups
(`/address/groups`) for mailing lists, the groups with a `mail` whose
`twakeMailboxType` is `mailingList` or is not set. Twake Mail must read them
from LDAP with its `LDAPMailingList` mailet: without it, a mail sent to a
list address is no longer delivered to its members.

The address groups already created for these lists stay in James. Delete
them: `GET /address/groups` lists the address groups,
`DELETE /address/groups/{group}` deletes one.

`--james-mailing-list-branches` now only keeps team mailboxes out of these
branches.

### The Twake schemas translate their hints and form sections

**Who is affected:** a deployment serving the shipped Twake schemas
(`twake/*.json`, or a schema extending one) to a client that reads `hint` or
`group` as a plain string.

These are now maps keyed by language tag, as `label` already was:
`{ "en": "Mailbox Settings", "fr": "Paramètres de messagerie" }`. Such a client
shows them as `[object Object]`, or not at all: upgrade it along with the
server.

## To 0.17.0

### The quota attribute defaults to `mailQuotaSize`

**Who is affected:** a deployment that loads `twake/james` or
`core/ldap/onChange`, or runs `bin/sync-james.mjs`, without setting
`--quota-attribute` (`DM_QUOTA_ATTRIBUTE`).

The default is now `mailQuotaSize`, the attribute the Twake schemas define,
instead of `mailQuota`. A directory that holds the quota in `mailQuota` must
set `DM_QUOTA_ATTRIBUTE=mailQuota` (or `--quota-attribute mailQuota`):
without it, quota changes are no longer sent to the mail server. A deployment
that already sets the option is unchanged.

## To 0.16.0

### Space events need the organization domain attribute

**Who is affected:** a deployment of `core/twake/spaces` with `--rabbitmq-url`
and `--twake-group-organization-dn`.

The space events now carry the organization's domain, read from
`--twake-instance-organization-domain-attribute` (default `twakeDomain`). The
server does not start when the directory schema does not define that
attribute: load a schema that does, or point the option at one it defines.

## To 0.15.0

### A DN option read from the environment splits on `;` only

**Who is affected:** a deployment that sets `DM_LDAP_RAW_BASE`,
`DM_JAMES_MAILING_LIST_BRANCHES`, `DM_TWAKE_TOMBSTONE_DN`,
`DM_TWAKE_TOMBSTONE_GROUP_BASES` or `DM_TWAKE_INSTANCE_DN`, or gives
`--ldap-raw-bases` or `--james-mailing-list-branches`.

Their values are no longer cut on spaces or commas: a DN such as
`DM_LDAP_RAW_BASE="ou=My Unit,dc=example,dc=com"` stays whole. Separate
several DNs with `;`, as already documented.

### HMAC and TOTP entries are no longer split on spaces

**Who is affected:** a deployment that sets `DM_AUTH_HMAC` or `DM_AUTH_TOTP`,
or gives `--auth-hmacs` or `--auth-totps`.

Separate entries with `,`, `;` or newlines. A name may now hold spaces, as in
`id:secret:Registration Service`. A list separated by spaces is read as one
entry: an HMAC list gives one service, the others cannot authenticate (their
requests get 401, and a warning is logged), and a TOTP list stops the server.

`core/auth/hmac` and `core/auth/totp` also stop the server on an entry that
cannot work, instead of skipping it with a warning: an HMAC entry with an
empty id, secret or name or fewer than 3 fields, a TOTP entry with an empty
secret or name, more than 3 fields, a secret that is not Base32 or digits that
are not an integer from 6 to 10. A TOTP entry such as `secret:name:abc` used
to register a user whose code was the string `NaN`.

### The plural command-line form of an array option splits on `;` first

**Who is affected:** a deployment that gives a plural form such as
`--auth-tokens`, `--ldap-urls` or `--plugins`.

A value containing `;` is now split on `;` and not on `,`, as the environment
variable does: `--auth-tokens 'a;b;c'` was one token and is now three, and
`--auth-tokens 'a;b,c'` was `a;b` and `c` and is now `a` and `b,c`. A value
without `;` is split as before.

`--authz-dynamic-bypass` and `--twake-space-class` now split on commas in their
singular form, as the other options holding identifiers do.

### An empty environment variable or a number that is not one

**Who is affected:** a deployment that sets an array option, a number or a JSON
option to an empty value, or a number option to something else than an integer.

- An array variable that is empty, only holds whitespace or only holds
  separators (`DM_GROUP_CLASSES=`, `DM_GROUP_CLASSES=,`) keeps the default
  instead of giving an empty list, which was a silent misconfiguration (a
  server without object class, for instance). `DM_LDAP_OPERATIONAL_ATTRIBUTES=`
  used to give `[]` and now gives the default; an option with a non-empty
  default cannot be given an empty list from the environment.
- `DM_LDAP_URL=` is the exception: its default, `ldap://localhost`, is a guess,
  not a fallback, so an empty value still stops the server. Set the variable
  or leave it out.
- An empty number or JSON value (`DM_PORT=`) keeps its default instead of
  giving `NaN` or stopping the server.
- A number option takes an integer only: `DM_PORT=abc`, `DM_PORT=1e3`,
  `DM_PORT=8080abc`, `--port ''` or `--port --log-level debug` stop the server
  instead of giving `NaN` or a truncated value.

Booleans and strings are unchanged.

### An array option on the command line replaces its default

**Who is affected:** a deployment that gives, on the command line, an array
option that has a default: `--user-class`, `--group-class`,
`--ldap-organization-class`, `--external-branch-class`,
`--scim-user-object-class`, `--scim-group-object-class`,
`--applicative-account-attribute`, `--ldap-operational-attribute` or
`--ldap-url`, in their singular or plural form.

Their values used to be added to the default, and now replace it. Repeat the
default values you want to keep:

```bash
# Until now: top, twakeAccount, twakeWhitePages, twakeExtra
ldap-rest --user-class twakeExtra

# Now
ldap-rest --user-class top,twakeAccount,twakeWhitePages,twakeExtra
```

Without its default classes, an entry is created without its structural
class. Without the default operational attributes, `appAccountsConsistency`
recreates an applicative account with `userPassword` and the attributes the
directory generates. The defaults are listed in
[the configuration reference](configuration.md).

`--ldap-url ldap://ldap.example.com` no longer keeps `ldap://localhost` next
to it.

An environment variable already replaced the default, and values given on the
command line are still added to it.

## To 0.14.0

### `--twake-instance-organization-account` is removed

**Who is affected:** a deployment that sets
`--twake-instance-organization-account` or
`DM_TWAKE_INSTANCE_ORGANIZATION_ACCOUNT`.

The option is ignored, and no account gets the organization's address any
more. An account that already got it keeps it. To copy the address to
accounts yourself, set `--twake-instance-organization-fqdn-attribute`. The
organization entry then keeps the address, but only for organizations
announced from then on. An organization already announced does not get it:
take its address from its account or from the Cloudery.

### HMAC refuses a body it does not sign

**Who is affected:** a client of `core/auth/hmac` that sends a body with a
GET, DELETE or HEAD, or a signed body under a `charset` other than UTF-8.

These methods are signed without a body, so one they carried reached the
route unsigned; and the signature covers the bytes, not the charset that says
how to read them. Both are now answered `401`: send GET, DELETE and HEAD
without a body (and without `Transfer-Encoding`, which announces one), and
bodies in UTF-8
([#257](https://github.com/linagora/ldap-rest/issues/257)).

## To 0.13.3

### HMAC hashes the body bytes received

**Who is affected:** a client of `core/auth/hmac` that signs a body other than
the bytes it sends.

The server used to hash the body re-serialized with `JSON.stringify` after
parsing, and now hashes the bytes received, as documented. A client that
sends its body as `JSON.stringify` writes it and hashes that string, as the
bundled browser client does, sees no change. One that hashed a
`JSON.stringify` rendering but sent other bytes (indented JSON, spaces after
`:`, a form body hashed as the JSON of its fields) is now refused with `401`:
hash the bytes sent instead, before compressing them if the request carries
a `Content-Encoding`.

A request without a body is signed with an empty `body-hash`, as documented.
0.13.2 hashed the `{}` the parser left for a request that carries
`Content-Type: application/json` without a body, and required
`sha256("{}")`. A client that signs this way is now refused with `401`. The
bundled browser client sends no `Content-Type` without a body and is not
affected.

## To 0.13.2

### HMAC refuses a body it cannot check

**Who is affected:** a client of `core/auth/hmac` that sends a POST, PATCH or
PUT body other than `application/json`, `application/x-www-form-urlencoded`
or `application/scim+json` — in particular a bulk import upload
(`multipart/form-data`).

Such a body is read by its route after the signature is checked, so the
signature never covered it. The request is now answered `401`, and the
bundled browser client throws on a `FormData` body instead of signing it
without its body. The bulk import API, whose upload its route reads, cannot
be used under HMAC: use another authentication for it.

## To 0.13.0

### An OpenID Connect session ends with its access token

**Who is affected:** a deployment loading `core/auth/openidconnect`.

A session used to last as long as its cookie, a day of inactivity and a week
at most. It now ends when its access token expires, unless the provider gave
a refresh token to renew it: a browser then goes back through the provider,
silently while the provider's own session lasts, and a client asking for
JSON only (`Accept: application/json`) is answered `401`.

To keep sessions going without that round trip, have the provider issue
refresh tokens to the client
([details](plugins/auth/oidc.md#session-lifetime)).

### SCIM `active` reads the lock value

**Who is affected:** a SCIM client of a directory with ppolicy lockouts. An
account locked out after failed binds now reads `active: true`, is left out
of `active eq false`, and keeps its lockout on `"active": true`; only the
configured lock value reads as inactive. See
[the SCIM plugin documentation](plugins/integrations/scim.md#deactivating-an-account-active).

### twake/instances links an organization before its members

**Who is affected:** a deployment running 0.12.0 with
`--twake-instance-provider cloudery` and `--twake-instance-organization-base`.

0.12.0 sent each member's `user.created` at once and marked the member, while
the Cloudery refused it because the organization was not linked to its
instance. The plugin now links the organization and holds its members until
then, but only releases members that are not marked, so those already marked
are not sent again on their own.

To repair an organization, clear `--twake-instance-sent-attribute` on its
marked members, then replay its `workplace.created` or call
`ensureOrganization` for it ([details](plugins/integrations/instances.md#organizations)).

### Trash watched bases are separated by `;`

**Who is affected:** a deployment loading `core/ldap/trash` with
`--trash-watched-bases` set.

The list was split on commas, so a DN such as `ou=users,dc=example,dc=com`
became the suffixes `ou=users`, `dc=example` and `dc=com`, and the trash
caught deletes in every branch under `dc=com`. Each base is now a whole DN,
and bases are separated by `;`:
`ou=users,dc=example,dc=com;ou=groups,dc=example,dc=com`. A single DN needs
no change. A list of full DNs joined by commas, such as
`ou=users,dc=example,dc=com,ou=groups,dc=example,dc=com`, or a list of RDNs,
such as `ou=users,ou=groups`, now reads as one DN that no entry sits under,
so the trash catches nothing and deletes there are permanent: rewrite it with
`;`, each branch as its full DN. The server logs a warning at startup for a
watched base that is not one DN under `--ldap-base`.

## To 0.12.0

### twake/instances replaces cozyProvision and clouderyProvision

**Who is affected:** a deployment loading `core/twake/cozyProvision` or
`core/twake/clouderyProvision`.

Replace the plugin with `core/twake/instances`
([doc](plugins/integrations/instances.md)); the server refuses to start with
both. Its options are its own. From cozyProvision, with
`--twake-instance-provider cozy-stack` and `--twake-instance-dn` set to the
accounts' branch:

- `--cozy-admin-url` → `--twake-instance-cozy-url`
- `--cozy-admin-user` → `--twake-instance-cozy-user`
- `--cozy-admin-passphrase` → `--twake-instance-cozy-passphrase`
- `--cozy-org-domain` → `--twake-instance-cozy-domain` (the instances'
  domain) and `--twake-instance-cozy-org-domain`
- `--cozy-org-id` → `--twake-instance-cozy-org-id`
- `--cozy-context-name` → `--twake-instance-cozy-context`
- `--cozy-apps` → `--twake-instance-cozy-apps`
- `--cozy-default-locale` → `--twake-instance-locale`
- `--cozy-auth-exchange` → `--twake-instance-auth-exchange`
- `--cozy-b2b-exchange` → `--twake-instance-b2b-exchange`
- `--cozy-user-created-routing-key` → `--twake-instance-user-created-key`

From clouderyProvision, with `--twake-instance-provider cloudery`:

- `--cloudery-manager-url` → `--twake-instance-cloudery-url`
- `--cloudery-manager-token` → `--twake-instance-cloudery-token`
- `--cloudery-offer` → `--twake-instance-cloudery-offer`
- `--cloudery-domain` → `--twake-instance-cloudery-domain`
- `--cloudery-default-locale` → `--twake-instance-locale`
- `--cloudery-fqdn-attribute` → `--twake-instance-fqdn-attribute`
- `--cloudery-user-branch` → `--twake-instance-dn`, with an `org` group for
  the organization id; `--twake-instance-id '{uid}{org}'` keeps the slugs

What no longer happens:

- An account gets its instance on any add under `--twake-instance-dn`, not
  only a SCIM create.
- `domain.user.deleted` is not published, and `--cozy-user-deleted-routing-key`
  has no plugin to read it. With the Cloudery, deleting an account no longer
  deletes its instance; cozy-stack instances still are.
- clouderyProvision's writes on a SCIM create are gone:
  `twakeOrganizationId`, `twakeOrganizationRole`, `twakeInvited`,
  `twakePhones`, `cn` set to the userName, and the lower-casing of the SCIM
  `userName`. The `x-cloudery-org-*` headers are not read; the organization
  comes from the DN. `--cloudery-org-*`, `--cloudery-phones-attribute`,
  `--cloudery-invited-attribute` and the workflow polling options are gone:
  the address arrives with `workplace.created` instead.
- With cozy-stack, the instance address drops the uid's dots and lower-cases
  it, as the Cloudery's slugs do: an account whose uid holds a dot or a
  capital gets a different address than cozyProvision gave it. Its OIDC id
  is still the uid.

`user.created` keeps its fields, `twakeId` still being the account's uid.

## To 0.11.0

### Group reads are judged

**Who is affected:** a deployment loading `core/ldap/groups` with an
authorization plugin.

Listing the groups and reading one went to the directory without the
request, so no authorization plugin saw them: any authenticated caller read
every group with its members. They are judged like any other read now.
Under `core/auth/authzPerBranch` without `--authz-filter-attached-entries`,
that means a `read` grant on the group base (`ou=groups`, or
`--ldap-group-base`): **a caller without one is answered `403`** where the
list used to come back.

### authzLinid1 judges accounts and groups by their organization

**Who is affected:** every deployment using `core/auth/authzLinid1`.

It now works as with `--authz-filter-attached-entries`, whatever the option
says. Without it, a flat `ou=users` was nobody's branch: no administrator
could list or change an account.

- An administrator lists the accounts and groups attached to their branches,
  and those attached to none.
- **The organization tree is readable by every administrator**, not only their
  own branches: an organization is reference data. `organizations/top` still
  answers their own branches, so a console starts there. Writes to the tree
  are judged as before.
- **A caller named in no `twakeLocalAdminLink` is refused every read** but the
  top organization's own entry.
- An account stored under the organization tree without a
  `twakeDepartmentLink` becomes readable by every administrator. **Where
  accounts sit under the tree, give them their link before upgrading.** This
  lists the accounts that have none, under `twakeDepartmentLink: missing`:

  ```bash
  npm run audit:directory -- --schema static/schemas/twake/users.json \
    --base ou=users,<base> --filter '(!(twakeDepartmentLink=*))'
  ```

## To 0.10.0

### LDAP base is now required

**Who is affected:** a deployment that starts `ldap-rest` without
`--ldap-base` (or `DM_LDAP_BASE`).

The server refuses to start without it. It used to take the second RDN of
`--ldap-dn` — `dc=example` for `cn=admin,dc=example,dc=com` — so subtree
searches failed or found nothing. Set `--ldap-base` to the DN under which
the entries are searched.

### Group rules now apply

**Who is affected:** a deployment whose `--authz-per-branch-config` declares
a `groups` section.

That section granted nothing: permissions came from `users` and `default`
alone. A member of a configured group now also gets what its rule grants.
**Check the `groups` rules before upgrading.**

### An identity naming several entries is refused

**Who is affected:** a directory where the same `uid` appears twice — one
without a `unique` overlay, or one where a homonym was left in the trash
while the uid was reused.

`authzLinid1` refuses every request of such a caller with a `403`.
`authzPerBranch` keeps the uid's `users` rules and withholds the `groups`
rules. Both log a warning naming the identity and the number of entries it
matched.

**Check your directory before upgrading:**

```bash
ldapsearch -x -b "<base>" "(uid=<uid>)" dn
```

must answer one entry. Where it answers two, remove the duplicate — the
trash included — or restore the uniqueness the `unique` overlay enforces.

### `onLdapChange` gives full values

**Who is affected:** plugins listening to `onLdapChange` that read the values
of an `add`, or of a `delete` naming values, as the values added or removed.

Each attribute now maps to all its values before and after the write. Adding
`c` to `member: [a, b]` gave `[null, [c]]` and gives `[[a, b], [a, b, c]]`.
Compute what was added or removed as the difference of the two sides, as the
plugins shipped with LDAP-Rest do. A `replace` with the current value no
longer fires the hook.

## To 0.9.0

### Two authorization plugins judging the same requests no longer start

**Who is affected:** anyone loading two of `core/auth/authzPerBranch`,
`core/auth/authzLinid1` and `core/auth/authzDynamic` together — including
`authzPerBranch` beside `authzDynamic`, where the branch plugin judged the
tokens too.

Every plugin judging LDAP operations registers the same hooks, and all of
them run: the first refusal wins. Loaded together, they composed as an AND
nobody had decided, and the 403 did not say whose refusal it was. The server
now refuses to start, naming both plugins. Two ways out:

- **Scope each plugin to its own callers** with `authz_for`, the instance
  names of the authentication plugins whose requests it judges — so that no
  request is judged by both:

  ```bash
  --plugin core/auth/authzDynamic
  --plugin 'core/auth/openidconnect:oidc:{"auth_path_prefix":"/api/admin"}'
  --plugin 'core/auth/authzPerBranch:authzPerBranch:{"authz_for":["oidc"]}'
  ```

- **Keep the AND**, if it was meant, with `--authz-combine`. Behaviour is
  then what it was, and the startup log says the two compose.

`authzPerRoute` is not concerned: it registers no LDAP hook, and route plus
branch stays a combination that starts as before.

**Hosts assembling the server themselves** — `registerPlugin` after `ready`
rather than `--plugin` — get the same refusal, out of the `registerPlugin`
call that brings the second plugin. A plugin arriving is judged against what
is already there: register the authentication plugins an `authz_for` names,
and the plugins `--authz-scope-source` names, before the plugin naming them.

A lone `authzPerBranch` is not refused, but mind its default: unset,
`--authz-per-branch-config` grants read everywhere and write nowhere to
**every** authenticated identity, whatever authenticated it. The startup
line `authzPerBranch judges … for every authenticated request (…)` names the
authenticators it judges; one it was not written for needs an `authz_for`.

`GET /v1/authz/scope` changes in two ways. It answers with a plugin that
judges the caller, lists every plugin judging them under `sources`, and says
which one answered under `source` — `--authz-scope-source` chooses when
several can. And when the only plugins judging the caller cannot describe a
scope — `authzPerRoute`, `authzDynamic` — it answers `described: false` with
no entity instead of `unrestricted: true` with `create: true` everywhere. A
client that enumerates the entities it may create offers nothing there
rather than everything. An anonymous caller is answered `401` as soon as any
authorization plugin is loaded, where it used to be told `unrestricted`.

### A second word after an option taking a list is refused

**Who is affected:** anyone whose command line puts two values after one
`--plugin`, `--authz-for`, `--mail-domain` or other list option.

`--authz-for oidc authToken` read as `["oidc"]`: the second word was dropped
in silence, and for `authz_for` that is a population smaller than the
command line says — requests of `authToken` that nothing judges. The server
now refuses to start on it, naming the option. Repeat the option for each
value (`--authz-for oidc --authz-for authToken`), or use the plural form
where there is one (`--plugins "a b"`), or the environment variable, which
splits on spaces and commas.

### `getLogger()` may return `undefined`, and its type says so

**Who is affected:** anyone building a plugin or a host in TypeScript
against the package's `expressformatedresponses` export and calling
`getLogger()`.

The logger is installed by the `DM` constructor, and before that there is
none. The type used to say `winston.Logger`, so a reader without a guard
compiled and threw `Cannot read properties of undefined` at runtime — from
inside an error path, which is how #182 and #199 happened. It now says
`winston.Logger | undefined`, and such a reader stops compiling:

```ts
getLogger().info('…'); // no longer compiles
getLogger()?.info('…'); // logs when there is a logger
```

A plugin holds `this.logger`, which is always set; `getLogger()` is for a
helper with no server in hand. `setLogger` accepts `undefined` as well, so a
test restoring the state it found no longer needs a cast.

### OpenID Connect honours `auth_path_prefix`

**Who is affected:** anyone running `core/auth/openidconnect`, and in
particular anyone who gave it an `auth_path_prefix`.

The plugin did not go through the authentication dispatcher: it mounted its
own middleware in `api()`, which kept its registration order, and it never
read `auth_path_prefix`. Three consequences, all of them now gone:

- **Scoping did nothing.** An instance scoped to `/api/admin` guarded the
  whole server. It now guards `/api/admin` — and **the paths it used to
  guard by accident are no longer guarded by it**. Check that another
  authentication plugin covers them, or drop the prefix to keep guarding
  everything. The startup line naming unguarded routes works again and is
  the fastest way to tell.
- **Authorization could run before the identity.** With
  `core/auth/authzPerRoute` loaded, a named OIDC instance landed in the
  parallel batch and mounted after it, so every rule was judged with no
  `req.user` — and an unidentified request is passed, not refused. Rules
  that read as enforced were inert.
- **Two authentications composed as an AND.** A valid `Authorization:
Bearer` answered by a catch-all token plugin was then redirected to the
  provider anyway. Only the plugin whose claim is most specific runs now.

`/login`, `/logout`, `/callback` and `/backchannel-logout` are claimed by
the plugin whatever its scope, so a catch-all authentication no longer
answers the provider's redirect with a 401.

Unauthenticated requests are unchanged: a browser is redirected, an API
client receives 401.

### `core/auth/llng` refuses a request the handler named nobody for

**Who is affected:** anyone whose LemonLDAP::NG configuration has a `skip`
rule on a path this plugin guards.

`skip` makes the handler return immediately — no session read, no
`Lm-Remote-User` header — and the plugin published `req.user = undefined`.
Every authorization plugin skips its check when a request carries no
identity, so the rule meant "authenticated, and scoped by nobody" rather
than "no authentication on this path". Such a request now answers 401.

Serve those paths from a virtual host this plugin does not guard, or scope
the plugin with `auth_path_prefix` so they fall outside it.

### `authzDynamic` no longer steps aside for another authenticator

**Who is affected:** anyone loading `core/auth/authzDynamic` beside another
authentication plugin on the same paths — `core/auth/token`,
`core/auth/openidconnect`, `core/auth/llng`.

The plugin returned early as soon as a request already carried a `req.user`,
so the token ACLs were applied to nothing. With `core/auth/token` registered
first, its static tokens reached the whole directory as unscoped
administrators; registered the other way round, the same configuration
demanded both credentials. Which one a deployment got was plugin import
order.

The ACLs now apply to the token a request carries, whoever else identified
it, and a request carrying none is refused. **A deployment relying on the
old behaviour will start answering 401** — its callers authenticate with the
other plugin and have no dynamic token.

`--authz-dynamic-bypass` names what may pass without a token:

```
--authz-dynamic-bypass any-authenticated   # what the plugin did before 0.9.0
--authz-dynamic-bypass ops-admin           # one identity, as another plugin publishes it
--authz-dynamic-bypass trusted-proxy       # what core/auth/trustedProxy vouched for
```

`any-authenticated` restores the previous behaviour in one line. The
difference is that it is now written down, logged per request with the
reason, and announced at startup when this plugin shares its paths with
another authenticator.

`trusted-proxy` is the composition the old code's comment described and
never performed: `core/auth/trustedProxy` sets `req.trustedProxy` and
`req.proxyAuthUser`, never `req.user`, so that pair never took the early
return — while every authenticator that does set it, did.

### An identity that does not resolve is refused

**Who is affected:** anyone running an authorization plugin that resolves
identities against the directory — `core/auth/authzLinid1` — behind an
authenticator that publishes something other than the directory's
`ldap_user_main_attribute`.

Every authorization hook skipped its check when `resolveUser` answered
null: a `warn`, then the read, the write or the delete went ahead. With
`authzLinid1`, whose `resolveUser` searches
`(<ldap_user_main_attribute>=<identity>)`, an authenticator publishing
anything else resolved to nothing on every request — `core/auth/openidconnect`
publishes the OIDC `sub`, `core/auth/llng` whatever `whatToTrace` traces — so
anyone the identity provider admitted read, wrote and deleted across the
whole tree, behind a line a `notice` production log does not show.

An authenticated identity that does not resolve is now refused, with the same
403 as any other refusal. **Check your logs before upgrading**: a deployment
in this state looks healthy, and the requests that were passing will start
answering 403.

```
grep 'could not be resolved' <your log>
```

If that matches, the caller's identity and the plugin's model disagree, and
the upgrade turns an open door into a refusal — which may be a service
outage where the door was being used. `--authz-unresolved-user allow`
restores the old behaviour while you fix the pairing; it keeps the warning,
and it keeps the door open.

An **anonymous** request is unchanged: no identity at all is still skipped,
and the route's own authentication is what answers it.

Both answers are cached now, negatives included, for the plugin's own cache
TTL. An identity added to the directory after being refused waits out that
TTL.

### `/subnodes/search` caps what it returns

**Who is affected:** a client reading the whole answer of
`/api/v1/ldap/organizations/<dn>/subnodes/search` and expecting every match.

It returned every attached entry it found, which is the one shape a directory
with a size limit cannot answer: past that limit the server refuses the
search rather than shortening it. It now caps them at
`--ldap-organization-max-subnodes` (default 50) and ends the list with the
`moreIndicator` row `/subnodes` already used, so the two endpoints answer the
same shape.

A client that treats every row as an entry will show that row as one. Drop
whatever carries `_isMoreIndicator` — see
[the endpoint's notes](plugins/ldap/organizations.md#get-organization-subnodes).

The same row can now also appear among the **child organizations**, which
were never capped and still are not: it says the directory refused to list
them all, and it carries no `_totalCount`, nothing having counted them.

### `/subnodes/search` is authorized, and lists the children by page

**Who is affected:** anyone whose callers reach that route with a token that
does not hold the whole directory, and anyone running against Active
Directory.

Neither of its searches carried the request, and an authorization plugin
skips its check when there is none — the same gap the flat routes had until
0.8.2. A caller now sees what its branch grants it, where it used to see
everything the directory held; a caller outside its branch is refused. This
is a fix, but it changes what an existing client receives.

The child organizations of both routes are also searched by page now. On
OpenLDAP that changes nothing — the server's size limit bounds a paged
search as it does an unpaged one. On **Active Directory** it does: an
unpaged search answered at most `MaxPageSize` entries (1000 by default) and
said nothing about the rest, so a node with more children than that now
returns all of them, and a client holding the answer in memory receives a
larger one than before.

### Back-Channel Logout keeps its marks in `core/storage`

`core/bcl/ldap` and `core/bcl/file` are gone, and with them
`--bcl-ldap-base`, `--bcl-ldap-object-class`, `--bcl-file-directory` and
`--bcl-sweep-interval`. One plugin, `core/bcl`, keeps what a logout killed in
`core/storage`, so a deployment chooses where records live once and every
consumer of that store follows. Sweeping is now `--storage-sweep-interval`;
`--bcl-retention` stays, because how long a mark is kept is Back-Channel
Logout's policy rather than the store's. See
[Storage](plugins/utilities/storage.md) and
[Back-Channel Logout](plugins/auth/back-channel-logout.md).

**Marks written before this are not read.** The key is namespaced now, and
the LDAP branch is the store's rather than the plugin's. Back-Channel Logout
shipped in no release — 0.8.2 predates it — so this can only affect an
instance running a build from `master`. If yours is one, everything logged out
within the retention window stops counting once you upgrade, and the old
`ou=BclTombstones` branch, or the old `--bcl-file-directory`, is left behind
for you to remove.

### Judging an account by what it is attached to

`--authz-filter-attached-entries` changes what a branch grant means, so it is
off by default and nothing moves until you set it.

Every account of a directory lives in the same `ou=users`, so a branch check
on its parent says the same thing about all of them: either every
administrator reaches every account, or none does. With the option on, an
account is judged by the organization its `twakeDepartmentLink` names —
listings drop the accounts attached elsewhere, and a write is refused on an
account outside the branch you hold. Entries attached to nothing, which is
what an organization or a nomenclature value is, stay readable by every
administrator.

**Turn it on only where a branch is a department.** Where a branch is a
tenant, the option also stops refusing a read on the branch it targets — the
organization tree and the reference data become readable across branches, and
what keeps one customer out of another's data is then the per-entry filter
alone.

It is honoured by `core/auth/authzPerBranch` and `core/auth/authzLinid1`.
`core/auth/authzDynamic` registers its own hooks and never sees the filter:
setting the option there does nothing at all.

## To 0.8.0

### Node 20 is the floor

**Who is affected:** anyone installing on Node 18 or older.

`engines` declares `>=20` — the version Debian 13 ships — and the CI runs the
suite on 20, 22, 24 and 26. Older runtimes are neither tested nor supported.

**`core/auth/llng` is the one plugin that does not follow.** It needs
`lemonldap-ng-handler`, which depends on the native `re2`, and no single `re2`
release installs on every supported Node: up to `1.24.0` it builds on 20 but
not on 26, and from `1.24.1` it declares `engines: >=22`. npm answers an
unsatisfied dependency of this kind by leaving an _optional_ package out
without a word, so on some runtimes the handler is simply absent.

Everything else builds, tests and runs there regardless. A server that
configures `core/auth/llng` on a runtime where the handler could not be
installed now fails at startup, naming the plugin and the missing package,
rather than accepting requests an authentication plugin cannot check. Check
after upgrading that the runtime you deploy on carries it:

```bash
node -e "require('lemonldap-ng-handler'); console.log('present')"
```

### The LLNG handler now needs a working configuration at startup

**Who is affected:** every deployment configuring `core/auth/llng`.

The handler used to do nothing at startup: `--llng-ini` was read into the
configuration but never handed to it, so every request failed with a `500`
regardless of what the file said. It is now initialized once, before the
server starts serving — which means the file finally matters, and two ways
it can be wrong now stop the server instead of answering `500`:

- `--llng-ini` defaults to `/etc/lemonldap-ng/lemonldap-ng.ini`, and a file at
  that path with no `[node-handler] nodeVhosts` listing this server — the
  normal state until now, since nothing read it — refuses to start where it
  used to start and answer `500` to every request instead;
- an LLNG configuration store (`[configuration] baseConfigUrl` and the rest)
  unreachable when the server boots crash-loops it under an orchestrator,
  until the portal or config store it depends on comes up.

List this server before upgrading:

```ini
[node-handler]
nodeVhosts = api.example.com
```

and, if the LLNG configuration store starts after this server does, sequence
the two or give the container a restart policy that tolerates a few
failures at boot.

### The Twake schemas now need `core/ldap/enterpriseRules`

**Who is affected:** every deployment loading `static/schemas/twake/*`.

Those schemas mark `twakeDepartmentPath`, `twakeAccountStatus` and
`twakeDeliveryMode` both `required` and `generated` — a client may not send
them, and a plugin has to fill them. Load the one that does:

```bash
--plugin core/ldap/enterpriseRules
```

Without it, a creation answers `400` naming the attribute, on the flat routes
as on `POST /ldap/organizations` and `POST /ldap/groups`. That refusal is
deliberate: the previous release wrote the entry anyway, missing an attribute
its own schema called required and that no client could ever add.

**The nomenclature has to hold what the schema defaults name.** The user
schema points at `cn=normal,ou=twakeDeliveryMode,ou=nomenclature,<base>` and
`cn=active,ou=twakeAccountStatus,ou=nomenclature,<base>`. A directory never
seeded with those entries answers `400` on every creation, naming the DN that
does not resolve — rather than storing a dangling one on each account.

### Clients must stop sending the computed attributes

**Who is affected:** anything that creates or updates users, groups or
organizations against the Twake schemas.

`uid` (generated from the local part of `mail`), `twakeDepartmentPath`,
`twakeAccountStatus` and `twakeDeliveryMode` are refused in a request body
with a `400` naming the attribute. Drop them from the payload — the server
fills them.

To keep the old behaviour, copy the schema and remove the markers: each of
these is a `generated` or `readOnly` flag in the JSON, not code.

### Run the audit before switching

**Who is affected:** every directory holding entries written before this
release.

```bash
npm run audit:directory -- --schema static/schemas/twake/users.json \
  --plugin core/ldap/enterpriseRules
```

It reads the branch as it stands and reports what the schema would now refuse,
quoting each rule's own `hint`. Two rules tightened in ways that only show on
stored data:

- an array's `items.test` and `items.branch` are enforced on the flat,
  organization and group routes, where they never were —
  `mailAlternateAddress` has carried a pattern since 0.7.0 and accepted
  anything — and an array of pointers must name existing entries;
- a pointer's `branch` is compared RDN by RDN. A DN that merely ended with the
  branch as text, `uid=x,xou=users,dc=example,dc=com` against
  `ou=users,dc=example,dc=com`, used to pass.

Stored values are left alone. The refusal comes at the next update of an
offending entry, which is why it is worth knowing beforehand.

### `employeeNumber` is unique, apart from the `UNIT` placeholder

**Who is affected:** directories where accounts share a placeholder employee
number other than `UNIT`.

`static/schemas/twake/users.json` declares `employeeNumber` unique, exempting
the value `UNIT` — the placeholder the interface these schemas replace uses
for an account standing for a unit rather than a person. Once
`core/ldap/enterpriseRules` is loaded, every creation or update carrying a
value another account already holds answers `409`; `UNIT` is let through
however many accounts carry it.

A deployment whose placeholder is spelled otherwise has to say so, or its
second holder of that value is refused, and every existing holder at its next
update of the attribute. The audit cannot warn: uniqueness spans the whole
directory, and it only checks what each entry says on its own.

Find the shared values before switching:

```bash
ldapsearch -LLL -b "ou=users,<base>" "(employeeNumber=*)" employeeNumber \
  | awk '/^employeeNumber:/ {print $2}' | sort | uniq -cd
```

Then name yours in a copy of the schema, as
`static/schemas/example/users.json` does:

```json
"unique": { "sentinel": "YOUR-PLACEHOLDER" }
```

### Calendar resource ids, and the branch they are looked for in

**Who is affected:** deployments loading `core/twake/calendar` (the plugin
`calendarResources` was renamed to).

Three things changed in how an LDAP entry is matched to a Calendar resource.
A resource whose DN is `cn=…` or `uid=…` directly under the configured base,
with no escape in its value, keeps the identifier it had and needs nothing.

**`--calendar-resource-base` must be a full DN.** The branch was tested by
asking whether the DN _contained_ the configured value as text, so a partial
value like `ou=resources` matched — and matched a sibling branch such as
`ou=resourcesArchive` with it. It is compared by DN components now, which
also fixes the other direction: a DN written with spaces after its commas was
not recognised as a resource at all. Give the option the whole DN; the plugin
warns at startup when the value is not one under `--ldap-base`.

**The identifier is read from the entry's own RDN.** It used to come from an
unanchored search for `cn=` or `uid=` anywhere in the DN, so an entry whose
own RDN was neither borrowed the one of an ancestor; failing that, creation
fell back to a slug of the entry's name, under which modification and
deletion then found nothing. An RDN value carrying an escape — `cn=Salle\, 2`
— was cut at the escape.

So an entry of either of those shapes is now created, patched and deleted in
Calendar under a different identifier than before. **The resource Calendar
already holds under the old one is not migrated**: rename it there, or delete
it and let the next write recreate it. List what is affected before
upgrading — every resource whose RDN attribute is neither `cn` nor `uid`, and
every one whose RDN value contains a `\`.

**A modification or a deletion outside the base no longer reaches Calendar.**
Only creation checked the branch; the other two acted on any entry of the
entity whose DN yielded an identifier.

### Renaming an entry, and what the cascade reaches

**Who is affected:** anyone calling the new
`POST /v1/ldap/{resource}/{id}/rename`. Nothing changes for a deployment
that does not.

The identifier of a flat entry can be changed. The entry's DN changes with
it, so everything naming that DN has to be rewritten, and the endpoint waits
for that before it answers.

What it rewrites is read from the schemas, never from a list of attribute
names: every `pointer` — single or in an array — whose `branch` admits the
renamed entry, and every attribute carrying the `members` or `owners` role.
**Load `core/ldap/enterpriseRules`**: without it the entry is renamed and
nothing else is touched.

What it cannot reach is a DN held in a plain `string` attribute that carries
no role. Declare it a `pointer`, or give it its role, and it is covered.

A directory running OpenLDAP's `refint` overlay already fixes the attributes
it is configured for — usually `member`, `owner`, `uniqueMember` and
`memberOf` — in a task of its own, after the rename has answered. The server
converges with it rather than fighting it: what the overlay has already
fixed counts as done. `refint` is not a substitute, though. It never sees a
deployment's own pointers, `twakeManagerLink` and `twakeLocalAdminLink`
among them — and losing the second one silently costs an administrator every
branch they administer.

### A rename answers `207` when it could not finish

The rename of the entry and the rewrite of what points at it are separate
writes, and a directory has no transaction to hold them together.

If the rename itself fails, nothing else has happened and the directory's own
refusal is what you get. Once it succeeds the rename is a fact, and an error
would tell you the opposite — so a rewrite that fails answers `207` with the
attributes and the counts that could not be written. The referring DNs are
not in the body, where the caller has no business reading them; they are in
the log, at `error`, with the attribute and both DNs.

**Re-issue the identical request to finish it.** A rename whose source is
already gone and whose target is already there runs the rewrite alone. That
is also what to do if the server dies between the two writes.

### `unique` is not widened on a rename

A schema marking its identifier `unique: { "branches": [...] }` gets the
RDN's own branch checked on a rename, and nothing more: the wider check runs
from the add and modify hooks, which a rename does not go through. The
endpoint's own description says so too.

### Creating an entry that already exists answers `409`

**Who is affected:** any client that reads a failed creation by its status
code or by the text of its message — a bulk import recording per-line errors
most of all.

Two creations of the same entry racing past the existence checks answered
`500`, the add path having wrapped every LDAP error in a plain `Error`. The
directory's own `entryAlreadyExists` is now recognised once, in
`lib/ldapActions`, so every creation route answers `409` alike: the flat
routes, `POST /ldap/groups`, the organization routes, and the external
members `core/ldap/externalUsersInGroups` inserts.

The message is `Entry <dn> already exists`. The flat routes used to say
`<entity> <dn> already exists`, and `core/ldap/bulkImport` used to record
`LDAP add error: …` in its per-line `errors[]`; both read the same now.
SCIM still answers `uniqueness`, the numeric code being carried on the
error it is given.

### A flat schema may not claim a URL an LDAP plugin serves

**Who is affected:** anyone passing `--ldap-flat-schema` a schema whose
`entity.pluralName` is `groups`, `organizations`, `raw` or `bulk-import`
beside the plugin of the same name — `static/schemas/twake/groups.json` is
exactly that.

Both used to load, sharing a hook prefix and a URL; Express answered with
whichever registered first, and the loser stayed advertised by the
configuration API while being unreachable in fact. The schema is now dropped
with an error naming the holder. **Load one or the other, not both.**

### Organization paths: nothing to convert

**Who is affected:** directories written before the path order was settled.

`twakeDepartmentPath` reads from the root down, the entry's own name last.
What is already stored in the old order — the entry's own name first, the top
organization's last — is still accepted as it stands, so no organization
becomes unwritable on upgrade. Only paths the server computes from now on
follow the new order, and the two forms coexist until an entry is rewritten.

### The search cache works now, and is off by default

**Who is affected:** deployments that set `--ldap-cache-ttl` (or
`DM_LDAP_CACHE_TTL`) explicitly. Everyone else keeps exactly the behaviour
they had.

The base-scope search cache stored nothing since it was written: the branch
that would have kept a result could not be reached, so every read went to the
directory whatever the option said. It caches now — which means a deployment
that had set the option gets a working cache for the first time, where it used
to get none.

What a write through this service drops is what it changed, its subtree
included, whatever case the DN is written in. What this service cannot know
about, it cannot drop: another replica of it, an LSC synchronisation, a
hand-run `ldapmodify`. A cached read stays as it was until its TTL runs out.

So `--ldap-cache-ttl` now defaults to `0`, which means no caching at all. Set
it only where this service is the sole writer of the entries it reads, and
keep the value under the staleness you are willing to serve.

### `calendarResources` is renamed `calendar`

**Who is affected:** deployments loading `core/twake/calendarResources`, and
plugins importing `ldap-rest/plugin-twake-calendarresources` or looking the
plugin up by name.

Besides calendar resources, the plugin propagates user email and name changes
to the Twake Calendar registered users; the old name hid that. Nothing breaks
yet: `core/twake/calendarResources` still loads the same plugin, registered
under its old name, and logs a deprecation warning. It will be removed in a
future major release, so switch now by **replacing** the old name with the new
one:

```bash
# before
DM_PLUGINS="…,core/twake/calendarResources"
# after
DM_PLUGINS="…,core/twake/calendar"
```

Do not list both: they register under different names, so the loader does not
see a duplicate and runs two instances — every resource change and every user
email or name change is then sent to Calendar twice.

Plugin code should import `ldap-rest/plugin-twake-calendar` and look the
plugin up as `calendar`. Configuration flags (`--calendar-*`) are unchanged.

## To 0.7.0

### `externalId` on Groups is no longer served

**Who is affected:** anyone provisioning Groups from an identity provider and
reading `externalId` back, or filtering on it.

A Group's `externalId` used to answer its `entryUUID`. RFC 7643 section 3.1
makes `externalId` the _provisioning client's_ identifier, so the id Okta or
Entra ID sent was discarded on write, and `filter=externalId eq "<their id>"`
searched `entryUUID` and matched nothing.

Name an attribute to store it in:

```bash
--scim-group-external-id-attribute description
```

Left unset, `externalId` is simply not supported on Groups — absent from
answers, and refused in filters. That is the honest behaviour; the previous
one looked like support and was not.

Users are unaffected: theirs was already stored in `employeeNumber`.

**Migrating existing Groups.** Values sent before this release were never
stored, so there is nothing to convert — re-send them from the provisioning
side once the flag is set.

### `active` is now writable, and needs an attribute your directory holds

**Who is affected:** every SCIM deployment. Deactivations that used to be
silently dropped now reach the directory.

`active` is modelled on the presence of one LDAP attribute:

```bash
--scim-user-lock-attribute pwdAccountLockedTime   # default
--scim-user-lock-value     000001010000Z          # default, "locked forever"
```

The default is the ppolicy overlay's convention, and **`pwdAccountLockedTime`
only exists where slapd loads that overlay**. On a directory without it —
plain OpenLDAP, 389-ds, AD — a deactivation is refused by the schema and
answers `400 invalidValue` naming the flags. Point them elsewhere:

```bash
--scim-user-lock-attribute nsAccountLock
--scim-user-lock-value     TRUE
```

Two configuration mistakes are now refused at startup rather than accepted
and silently ineffective: naming an attribute without a value, and a name
that is not an LDAP attribute description. Two more are warned about. See
[the SCIM plugin documentation](plugins/integrations/scim.md#deactivating-an-account-active) for the
detail.

**Verify once, by hand, that a deactivation actually prevents a bind.**
Nothing here can check that your directory honours the value you chose:
`active` is read back from the mere presence of the attribute, so a value the
directory stores and ignores still reads as `false`.

**One deliberate deviation from RFC 7644 section 3.5.1:** a `PUT` that omits
`active` leaves the lock as it stands rather than clearing it. Clearing it
would release locks SCIM never set — a ppolicy auto-lockout after failed
binds, or one an administrator placed — so a routine profile sync would
defeat the brute-force control. Send `"active": true` to reactivate
deliberately.

### `forRequest()` for plugin authors

No action needed to upgrade. If you maintain a plugin that serves HTTP
requests, `this.server.ldap.forRequest(req)` returns a directory whose methods
carry the request, so the authorization hooks always see it. The unbound
methods take the request as a trailing optional argument, and omitting it
skips every authorization check silently. See the
[plugin development guide](../plugin-development/README.md#using-ldap-operations).

## To 0.6.2

### Writes that a bypass was letting through are now refused

**Who is affected:** deployments using `core/auth/authzPerBranch` or
`core/auth/authzLinid1` together with `plugins/ldap/onChange` or
`plugins/ldap/organizations`.

Both plugins rebuilt the hook tuple without the request, which made every
authorization plugin registered after them skip its check. Every `modify`,
and every `rename` for the second, went through unchecked.

**Check your grants before rolling this out widely.** An identity whose
grants were never quite right may start seeing `403` where it saw `200`. That
is the fix, not a regression.

Whether a given deployment was exposed was decided by plugin load order,
which is a race — it could differ from one restart to the next.
`core/auth/authzDynamic` was never affected: it reads its token from an
`AsyncLocalStorage` rather than from the request.

## To 0.6.1

### SCIM reads are authorized

**Who is affected:** any SCIM identity granted `write` without `read` on the
same branch.

Every search the SCIM plugin issued omitted the request, so
`ldapsearchrequest` — the hook the authorization plugins use — skipped its
check, and any authenticated identity could read any branch the plugin was
pointed at.

**An identity that writes now needs `read` on the same branch.** A SCIM write
answers with the resource it just changed, so it reads the entry back; a
grant of `write` without `read` no longer serves a write.

`GET /Users`, `GET /Users/{id}` and their Group counterparts answer `403`
where read is denied.
