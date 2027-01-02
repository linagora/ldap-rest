# SCIM 2.0 Plugin

The `scim` plugin exposes a [RFC 7643](https://datatracker.ietf.org/doc/html/rfc7643) /
[RFC 7644](https://datatracker.ietf.org/doc/html/rfc7644) compliant endpoint at
`/scim/v2/*`, allowing identity providers like Okta, Microsoft Entra ID (Azure AD),
Google Workspace, and JumpCloud to provision users and groups against the underlying
LDAP directory.

## Overview

- Resources: `/Users`, `/Groups`
- Operations: GET, POST, PUT, PATCH, DELETE, Bulk
- Discovery: `/ServiceProviderConfig`, `/ResourceTypes`, `/Schemas`
- SCIM filter syntax (RFC 7644 §3.4.2.2) translated to LDAP filters
- SCIM PATCH (RFC 7644 §3.5.2) translated to LDAP `ModifyRequest`
- Bulk (RFC 7644 §3.7) with cross-operation `bulkId` references
- Per-request base resolution (multi-tenant) via template or JSON map

The plugin sits on top of `ldapActions` and can operate fully independently from the
generic `ldap/users` / `ldap/groups` plugins — it only needs LDAP credentials and
target branches.

## Quick start

```bash
node lib/bin/index.js \
  --ldap-url ldap://localhost:389 \
  --ldap-base dc=example,dc=com \
  --ldap-dn cn=admin,dc=example,dc=com \
  --ldap-pwd admin \
  --plugin core/auth/token --auth-token 'my-secret:idp1' \
  --plugin core/scim \
  --scim-user-base ou=users,dc=example,dc=com \
  --scim-group-base ou=groups,dc=example,dc=com
```

All SCIM endpoints sit behind the auth middleware registered before the plugin
(Bearer token in this example).

## Configuration

### CLI / environment

| Argument                             | Environment                           | Default                                            | Description                                                                                      |
| ------------------------------------ | ------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `--scim-prefix`                      | `DM_SCIM_PREFIX`                      | `/scim/v2`                                         | Base URL path for all SCIM endpoints                                                             |
| `--scim-user-base`                   | `DM_SCIM_USER_BASE`                   | `{ldap_base}`                                      | LDAP branch containing users                                                                     |
| `--scim-group-base`                  | `DM_SCIM_GROUP_BASE`                  | `{ldap_base}`                                      | LDAP branch containing groups                                                                    |
| `--scim-user-base-template`          | `DM_SCIM_USER_BASE_TEMPLATE`          | —                                                  | DN template with `{user}` placeholder (see _multi-tenant_)                                       |
| `--scim-group-base-template`         | `DM_SCIM_GROUP_BASE_TEMPLATE`         | —                                                  | Same for groups                                                                                  |
| `--scim-base-map`                    | `DM_SCIM_BASE_MAP`                    | —                                                  | Path to JSON file mapping authenticated user → `{userBase, groupBase}`                           |
| `--scim-user-base-header`            | `DM_SCIM_USER_BASE_HEADER`            | —                                                  | Request header naming the user base (single trusted caller; see _multi-tenant_)                  |
| `--scim-group-base-header`           | `DM_SCIM_GROUP_BASE_HEADER`           | —                                                  | Same for groups                                                                                  |
| `--scim-base-header-root`            | `DM_SCIM_BASE_HEADER_ROOT`            | —                                                  | Root that a header-supplied base must be at or under; required to enable the header              |
| `--scim-user-object-class`           | `DM_SCIM_USER_OBJECT_CLASSES`         | `top, inetOrgPerson, organizationalPerson, person` | Object classes for created Users                                                                 |
| `--scim-user-rdn-attribute`          | `DM_SCIM_USER_RDN_ATTRIBUTE`          | `uid`                                              | RDN attribute for Users                                                                          |
| `--scim-user-lock-attribute`         | `DM_SCIM_USER_LOCK_ATTRIBUTE`         | `pwdAccountLockedTime`                             | LDAP attribute whose lock value marks a User as `active: false`                                  |
| `--scim-user-lock-value`             | `DM_SCIM_USER_LOCK_VALUE`             | —                                                  | Value written to that attribute when deactivating (required unless the attribute is the default) |
| `--scim-group-object-class`          | `DM_SCIM_GROUP_OBJECT_CLASSES`        | `top, groupOfNames`                                | Object classes for created Groups                                                                |
| `--scim-group-rdn-attribute`         | `DM_SCIM_GROUP_RDN_ATTRIBUTE`         | `cn`                                               | RDN attribute for Groups                                                                         |
| `--scim-group-external-id-attribute` | `DM_SCIM_GROUP_EXTERNAL_ID_ATTRIBUTE` | —                                                  | LDAP attribute storing a Group's `externalId` (unset: not supported)                             |
| `--scim-id-attribute`                | `DM_SCIM_ID_ATTRIBUTE`                | `rdn`                                              | `rdn` (default) or `entryUUID` for SCIM `id`                                                     |
| `--scim-put-semantics`               | `DM_SCIM_PUT_SEMANTICS`               | `replace`                                          | `replace` (RFC 7644) or `merge`: what a PUT does with the attributes it leaves out               |
| `--scim-user-mapping`                | `DM_SCIM_USER_MAPPING`                | —                                                  | Path to JSON mapping override                                                                    |
| `--scim-group-mapping`               | `DM_SCIM_GROUP_MAPPING`               | —                                                  | Same for Groups                                                                                  |
| `--scim-max-results`                 | `DM_SCIM_MAX_RESULTS`                 | `200`                                              | Maximum page size (caps `count`)                                                                 |
| `--scim-max-scanned`                 | `DM_SCIM_MAX_SCANNED`                 | `10000`                                            | Entries a list may walk before answering `400 tooMany`                                           |
| `--scim-bulk-max-operations`         | `DM_SCIM_BULK_MAX_OPERATIONS`         | `100`                                              | Max `/Bulk` operations per request                                                               |
| `--scim-bulk-max-payload-size`       | `DM_SCIM_BULK_MAX_PAYLOAD_SIZE`       | `1048576`                                          | Max body size of a SCIM request (`/Bulk` included), in bytes                                     |
| `--scim-etag`                        | `DM_SCIM_ETAG`                        | `false`                                            | Advertise ETag support in discovery (not yet implemented)                                        |
| `--scim-base-url`                    | `DM_SCIM_BASE_URL`                    | auto from request                                  | Override external base URL for `meta.location` values                                            |

### Authorization

Every SCIM operation now reaches `ldapActions` with the request attached, so
the authorization plugins (`core/auth/authzPerBranch`,
`core/auth/authzDynamic`, …) apply to reads as well as writes. An identity
denied `read` on a branch gets `403` from `GET /Users`, `GET /Users/{id}` and
their Group counterparts, instead of the data.

An identity that writes needs `read` too: every SCIM write answers with the
resource it just changed, so it reads the entry back. A write-only grant
cannot be served, and answers 403 on the read-back.

Base resolution (see _multi-tenant_ below) is unchanged and independent: it
confines an identity to its own subtree whether or not an authorization plugin
is loaded.

### Authentication

SCIM piggybacks on whichever auth plugin you load. The discovery endpoint
`/ServiceProviderConfig` reflects the active scheme automatically:

- `core/auth/token` → `oauthbearertoken`
- `core/auth/openidconnect` → `oauth2`
- `core/auth/hmac` → `httpbasic`

For Okta / Entra, load `core/auth/token` with a provisioning token.

## Endpoints

All responses have `Content-Type: application/scim+json`.

| Method                    | Path                                       | Description                           |
| ------------------------- | ------------------------------------------ | ------------------------------------- |
| GET                       | `/Users`                                   | List Users (filter, pagination, sort) |
| POST                      | `/Users/.search`                           | List Users from a SearchRequest body  |
| GET                       | `/Users/{id}`                              | Get a User                            |
| POST                      | `/Users`                                   | Create a User                         |
| PUT                       | `/Users/{id}`                              | Replace a User                        |
| PATCH                     | `/Users/{id}`                              | Partial update (add/remove/replace)   |
| DELETE                    | `/Users/{id}`                              | Delete a User                         |
| GET/POST/PUT/PATCH/DELETE | `/Groups[/{id}]`                           | Same operations on Groups             |
| POST                      | `/Groups/.search`                          | List Groups from a SearchRequest body |
| POST                      | `/Bulk`                                    | Batch operations with `bulkId` refs   |
| GET                       | `/ServiceProviderConfig`                   | Capabilities                          |
| GET                       | `/ResourceTypes` / `/ResourceTypes/{name}` | Resource metadata                     |
| GET                       | `/Schemas` / `/Schemas/{urn}`              | Schema definitions                    |

### Default mapping (LDAP ⇄ SCIM User)

| SCIM                                 | LDAP                                                      |
| ------------------------------------ | --------------------------------------------------------- |
| `id`                                 | `uid` (or `entryUUID`)                                    |
| `userName`                           | `uid`                                                     |
| `externalId`                         | `employeeNumber`                                          |
| `name.familyName`                    | `sn`                                                      |
| `name.givenName`                     | `givenName`                                               |
| `name.formatted`                     | `cn`                                                      |
| `displayName`                        | `displayName`                                             |
| `title`                              | `title`                                                   |
| `preferredLanguage`                  | `preferredLanguage`                                       |
| `emails[primary=true].value`         | `mail`                                                    |
| `emails[primary=false].value`        | `mailAlternateAddress`                                    |
| `phoneNumbers[primary=true].value`   | `telephoneNumber`                                         |
| `phoneNumbers[primary=false].value`  | `mobile`                                                  |
| `active`                             | pseudo (false if the lock attribute holds the lock value) |
| `meta.created` / `meta.lastModified` | `createTimestamp` / `modifyTimestamp`                     |

Override with `--scim-user-mapping /path/to/user-mapping.json` (same schema as
`static/schemas/scim/default-mapping.json`).

## Deactivating an account (`active`)

SCIM models account status with the boolean `active` (RFC 7643 §4.1.1), and it
is how Okta, Entra ID and JumpCloud disable a user — they PATCH `active` to
`false` rather than DELETE the resource.

LDAP has no single equivalent, so the plugin models it on **one attribute
holding one value**: `--scim-user-lock-value` in `--scim-user-lock-attribute`
means locked, anything else means active. A ppolicy lockout after failed binds
is a timestamp in `pwdAccountLockedTime`, so it reads as active, and
`"active": true` leaves it in place. It lasts `pwdLockoutDuration`, or until
an administrator clears it when that is 0.

| SCIM              | LDAP                                            |
| ----------------- | ----------------------------------------------- |
| `"active": false` | write `--scim-user-lock-value` to the attribute |
| `"active": true`  | remove the attribute if it holds the lock value |
| lock value absent | `"active": true`                                |

The default targets the ppolicy overlay:

```bash
--scim-user-lock-attribute pwdAccountLockedTime
--scim-user-lock-value     000001010000Z          # "locked forever"
```

`pwdAccountLockedTime` only exists when slapd loads the ppolicy overlay. On a
directory without it — plain OpenLDAP, 389-ds, AD — the directory refuses the
write against its schema, and the plugin answers `400 invalidValue` naming
the attribute and the flags to change, on `/Bulk` as on the single-resource
routes. Point the two flags elsewhere (below).

**The lock holds only under a password policy that sets `pwdLockout` to
`TRUE`.** Under another policy, none, or one that does not exist, slapd stores the value
and ignores it: SCIM answers `200` with `"active": false`, and the account still signs in. Set
it in every policy, and name a default one in slapd (`olcPPolicyDefault`) for
the accounts without `pwdPolicySubentry`; give its DN to this server too, with
`--ppolicy-default-dn`. `pwdMaxFailure: 0` keeps failed binds from locking
accounts.

When it locks an account, the server reads the account's policy, and logs a
warning naming the account when the lock has no effect. The bind user must be
able to read `pwdPolicySubentry` on the accounts
([details](../ldap/password-policy.md#which-policy-applies)) and `pwdLockout`
on the policies: one it may not read is reported as missing. For accounts
without `pwdPolicySubentry`, when `--ppolicy-default-dn` names no policy, it
warns once: it cannot read which one slapd applies by default.

On a directory without the overlay:

```bash
--scim-user-lock-attribute nsAccountLock
--scim-user-lock-value     TRUE
```

**Name the value whenever you name the attribute.** `000001010000Z` is the
ppolicy convention and means nothing to any other attribute: 389-ds reads
`nsAccountLock` as locked only when it says `true`. Setting the attribute
alone would write a value the directory ignores — every deactivation answers
200 and reads back `active: false` while the account keeps binding. The
plugin refuses to start instead.

Two more pairings get a warning at startup rather than a refusal, because
neither can be told apart from a deliberate local schema:

- the ppolicy value `000001010000Z` pinned on some other attribute, which is
  what a deployment template that always sets both flags produces by default
- a value `pwdAccountLockedTime` cannot hold, `TRUE` for instance: it holds a
  GeneralizedTime

**With another attribute than `pwdAccountLockedTime`, nothing tells whether
your directory honours the value you chose.** The checks are on the shape of
the configuration. `active` is read back from the value this plugin wrote, so a
value the directory stores and ignores still reads as `false`. Verify once, by
hand, that a deactivation actually prevents a bind. Do so with
`pwdAccountLockedTime` too when the server warns that it does not know the
policy.

`active` is not a mapping entry and must not be added to a mapping file: it is
handled by these two flags on every path — create, PUT, PATCH and the
`active eq true|false` filter alike.

PUT is a full replacement (RFC 7644 §3.5.1) for every attribute except this
one: a body that omits `active` leaves the lock as it stands. Clearing it
would release locks SCIM never set — a ppolicy auto-lockout, or one an
administrator placed — so a routine profile sync would defeat the
brute-force control. Send `"active": true` to reactivate deliberately.

A PUT also leaves alone the read-only entries, which it neither writes nor
clears, and the write-only ones the body omits: a client cannot read a
password back to send it again, so only a body that carries one replaces it.
A PATCH `add` on a write-only entry replaces its value, and a `remove` clears
it even when the bind account may write the attribute without reading it.

## Writing a custom mapping schema

The mapping file is a plain JSON document describing how each SCIM attribute is
projected to LDAP, and vice versa. A separate file is loaded for `--scim-user-mapping`
and `--scim-group-mapping`.

### File shape

```json
{
  "resourceType": "User",
  "schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"],
  "entries": [
    { "scim": "<scim attribute>", "ldap": "<ldap attribute>" },
    ...
  ]
}
```

Each element of `entries` is a `MappingEntry` with the following optional fields:

| Field           | Purpose                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `scim`          | **Required.** Top-level SCIM attribute name (`userName`, `displayName`, `emails`, …).                                         |
| `ldap`          | Simple 1:1 mapping to an LDAP attribute.                                                                                      |
| `ldapPrimary`   | For multi-valued SCIM attributes (`emails`, `phoneNumbers`, …), the LDAP attribute that stores the _primary_ value.           |
| `ldapSecondary` | LDAP attribute that stores the _non-primary_ values of the same SCIM attribute (array).                                       |
| `sub`           | Object that maps SCIM sub-attributes to LDAP attributes. Used for complex SCIM values like `name.familyName` → `sn`.          |
| `subDn`         | Sub-attribute names in `sub` whose value is a DN (for example `["value"]` for `manager`); they are held to RFC 4514 on write. |
| `multi`         | `"array"` or `"single"` (default) — hints array serialization for `ldap`.                                                     |
| `readOnly`      | `true` to skip this attribute on write: create and PUT ignore it, a PATCH naming it answers `400 mutability`.                 |
| `operational`   | `true` for LDAP operational attributes (e.g. `entryUUID`) — loaded on read only, and read-only.                               |
| `writeOnly`     | `true` to write this attribute but never return it nor accept it in a filter (RFC 7643 §7 `returned: "never"`).               |
| `converter`     | Type of an `ldap` entry's values: `string` (default), `boolean`, `number` or `date` (see below).                              |

LDAP attribute names are case-insensitive: the directory answers them under
its schema spelling, so a mapping may write `displayname` or `mailalternateaddress`
and read and write the same attribute as `displayName` or `mailAlternateAddress`.

Write-only is a property of the LDAP attribute: another entry naming it
returns nothing either. Credential attributes (`userPassword`, `pwdHistory`,
`sambaNTPassword`, `krbPrincipalKey`, `authPassword`, `unicodePwd`, the LAPS
and gMSA passwords…, the list `core/ldap/raw` hides) are
write-only whatever the file says, so a mapping such as
`{ "scim": "password", "ldap": "userPassword" }` lets clients set passwords
without ever reading the stored hash back. An attribute a mapping marks
`writeOnly` is also added to the credential mask that keeps secrets out of the
server's write logs, so a credential a deployment holds under its own attribute
name is not logged in cleartext when a write is recorded or fails.

`converter` turns the directory's text into the JSON type SCIM carries, and
back, on write, on read and in filters (`eq`, `ne`, `gt`, `ge`, `lt`, `le`;
substring operators match the text as given):

| `converter` | SCIM                                   | LDAP                                |
| ----------- | -------------------------------------- | ----------------------------------- |
| `boolean`   | `true` / `false` (or the strings)      | `TRUE` / `FALSE` (RFC 4517 Boolean) |
| `number`    | a JSON integer                         | its decimal text (RFC 4517 Integer) |
| `date`      | `xsd:dateTime`, `2024-01-31T12:00:00Z` | GeneralizedTime, in UTC             |

`number` takes integers only (`1.5`, `1e21` or `0x10` answer `400`), within
±2^53−1; a stored integer beyond that range is answered as its text, which a
JSON number would round. `date` takes a full `xsd:dateTime` with its zone: a
bare date (`2024-01-31`), a time without seconds or a date that does not
exist (`2024-02-30`, `T24:00:00`) is refused, and a fraction is kept down to
the millisecond, truncated (`…12:00:00.750Z` is stored `…120000.75Z`,
`…12:00:00.0229Z` is stored `…120000.022Z`). The instant, once its offset is
applied, must fall within years 0000 to 9999 in UTC, the four-digit year of a
GeneralizedTime (`0000-02-29` is a valid date: year 0 is a leap year of the
proleptic Gregorian calendar); `9999-12-31T23:30:00-01:00` is refused.

A value of the wrong type answers `400 invalidValue` (`invalidFilter` in a
filter). A directory value the converter cannot read is answered as stored,
and so is a directory time outside years 0000 to 9999 in UTC: written as an
ISO date it would carry an expanded year (`+010000-…`, `-000001-…`), which is
no `xsd:dateTime`, and the converter could not write it back.
An unknown `converter` stops the server at startup.

### Merging

The file you provide is **merged on top of the default mapping**: entries whose
`scim` key matches a default entry replace it; new entries are appended. So you can
override only what's different and inherit the rest.

### Example — adding the Enterprise User extension

```json
{
  "resourceType": "User",
  "schemas": [
    "urn:ietf:params:scim:schemas:core:2.0:User",
    "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"
  ],
  "entries": [
    { "scim": "userName", "ldap": "sAMAccountName" },
    {
      "scim": "name",
      "sub": {
        "familyName": "sn",
        "givenName": "givenName",
        "formatted": "displayName"
      }
    },
    {
      "scim": "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:employeeNumber",
      "ldap": "employeeNumber"
    },
    {
      "scim": "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department",
      "ldap": "department"
    },
    {
      "scim": "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:manager",
      "sub": { "value": "manager" },
      "subDn": ["value"]
    }
  ]
}
```

Save it as `/etc/ldap-rest/scim-enterprise.json` and load with
`--scim-user-mapping /etc/ldap-rest/scim-enterprise.json`.

### Example — multi-valued phone numbers with a custom LDAP attribute

```json
{
  "resourceType": "User",
  "schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"],
  "entries": [
    {
      "scim": "phoneNumbers",
      "ldapPrimary": "telephoneNumber",
      "ldapSecondary": "otherTelephone",
      "multi": "array"
    }
  ]
}
```

On write, the entry marked `primary: true` (or the first one) lands in
`telephoneNumber`; the remaining values are written as an array to
`otherTelephone`. On read, both attributes are collected back into a SCIM
`phoneNumbers` array with the primary flag set on the `telephoneNumber` value.

### Filter and PATCH behavior

The mapping is authoritative for the **SCIM filter parser** (RFC 7644 §3.4.2.2)
and the **PATCH applicator** (RFC 7644 §3.5.2). A SCIM filter like
`department eq "Engineering"` will only translate to an LDAP filter if your
mapping contains an entry with `scim: "department"`; otherwise the server returns
`400 invalidFilter`. Same for PATCH: operations on unmapped paths produce
`400 invalidPath`.

A User or Group body is checked against RFC 7643 before anything is written
and before any hook reads it: `userName`, `displayName` and `id` are
strings; a simple attribute takes a string, a number or a boolean, or a list
of them; a complex attribute takes an object whose sub-attributes are scalars
(or, for a reference such as `manager`, an object whose `value` is one); a
multi-valued complex attribute such as `emails` takes a list of objects whose
`value` is a scalar. Anything else is answered
`400 invalidValue`, as is a PATCH operation that is not an object or whose
`op` is not a string. A reference the mapping declares a DN (`subDn`) is
refused with `400 invalidValue` when its value holds an escape RFC 4514 does
not define, as the flat routes hold a client-written DN. The directory
refuses such a value itself on an attribute of DN syntax; this names the
escape in the SCIM answer and applies wherever the mapping declares one.

A PATCH `add`, or a `remove` naming values, changes only the values it names:
values the caller's read did not show, such as group members an
`ldapsearchfilter` hides, stay. Two PATCHes changing different values of
the same attribute both apply. Adding a value already there succeeds where
the directory honours the permissive modify control; removing one another
write just removed replays the PATCH on a fresh read, then answers `409`.
A `replace`, or a `remove` of a whole attribute, sets the attribute to what
the caller sent, and so does a group `PUT` for its members, hidden ones
included. A group left with no member the caller saw gets the
`--group-dummy-user` placeholder.

A member is resolved as the caller sees the directory, whether it is given
by id or by DN: an account or a group the caller cannot read is left out of
the group, as one that does not exist is. A member names a user unless its
`type`, or the endpoint its `$ref` names, says otherwise: a group may hold
another group, and a user and a group can share an id (`--scim-id-attribute`
defaults to the RDN value). A reference that says neither is looked up as a
user first, then as the group at `cn=<value>,<group base>` — not elsewhere
under the group branch, so a user id that outlived its account does not take
a group of that name for it. With `--scim-id-attribute entryUUID`, a bare
value also names the one group holding that id. A group cannot be made a
member of itself (`400 invalidValue`); a cycle through several groups is not
detected. Under
an authorization model judging by branch, a member in a branch the caller
may not read refuses the whole write instead, whether the account exists or
not. A DN outside the user and group bases is left out.

With `--scim-id-attribute` set to another attribute than the RDN, a group's
`members[].value` and `$ref` carry each member's id, which costs one read
per member each time the group is answered; the read is skipped when
`attributes` or `excludedAttributes` leaves `members` out. A member the
caller may not read is answered by its RDN value.

### Schema advertisement

Schemas listed under `GET /scim/v2/Schemas` are read from
`static/schemas/scim/User.json` and `Group.json`. To expose a custom schema to
clients, extend those JSON files (or drop additional files in the same folder and
adjust the loader). Exposing a schema there is **independent** from the
LDAP↔SCIM projection: the schema file describes the public SCIM contract, the
mapping file describes the internal translation.

### Group `externalId`

RFC 7643 §3.1 defines `externalId` as the **provisioning client's** identifier —
the id Okta or Entra ID keeps for its own copy of the resource, which it later
uses to find the group again (`filter=externalId eq "…"`).

For Users it lands in `employeeNumber`. groupOfNames has no attribute meant to
hold one, so nothing is stored unless the deployment names an attribute:

```bash
--scim-group-external-id-attribute description
```

Without it, `externalId` sent on a Group is ignored and a filter on it answers
`400 invalidFilter` — which is at least honest. Any free attribute of your
group entries works; use a mapping override if you would rather name it there.

## PUT: replace or merge

A PUT replaces the resource (RFC 7644 §3.5.1): a mapped attribute the body
leaves out is removed from the entry, and a Group's members are the ones the
body lists. `--scim-put-semantics merge` serves clients written against a
service whose PUT updated only what it was sent: an attribute, a
sub-attribute of `name` or a Group's `members` left out of the body is kept,
the ones sent replace what the entry holds. `active` is kept when left out
under either.

## Filter syntax

SCIM filters are translated to LDAP filters (RFC 4515). Values are always escaped
via `escapeLdapFilter()` — no LDAP injection is possible.

| SCIM                             | LDAP                                      |
| -------------------------------- | ----------------------------------------- |
| `userName eq "alice"`            | `(uid=alice)`                             |
| `name.familyName sw "Du"`        | `(sn=Du*)`                                |
| `emails.value co "@example.com"` | `(mail=*@example.com*)`                   |
| `displayName pr`                 | `(displayName=*)`                         |
| `active eq true`                 | `(!(pwdAccountLockedTime=000001010000Z))` |
| `active pr`                      | `(objectClass=*)`                         |
| `a eq "x" and b eq "y"`          | `(&(a=x)(b=y))`                           |
| `not (a eq "x")`                 | `(!(a=x))`                                |

Unknown SCIM attributes raise `400 invalidFilter`, as does a filter nested
more than 32 levels deep (a parenthesis and a `not (` each count one).

### Searching with POST

`POST /Users/.search` and `POST /Groups/.search` take the query in a
SearchRequest body (RFC 7644 §3.4.3) instead of the URL, which keeps filters
holding personal data out of access logs and proxies. They answer what the
`GET` list answers for the same query:

```json
{
  "schemas": ["urn:ietf:params:scim:api:messages:2.0:SearchRequest"],
  "filter": "userName eq \"alice\"",
  "attributes": ["userName", "name.familyName"],
  "startIndex": 1,
  "count": 10
}
```

`schemas` may be left out. `attributes` and `excludedAttributes` are lists of
strings; a member of the wrong type answers `400 invalidValue`. The search at
the server root (`POST /.search`, across resource types) is not served.

## Pagination

`GET /Users` and `GET /Groups` answer a window over the matching resources
(RFC 7644 §3.4.2.4):

```
GET /scim/v2/Users?startIndex=201&count=100
```

```json
{
  "totalResults": 4213,
  "startIndex": 201,
  "itemsPerPage": 100,
  "Resources": [...]
}
```

- `count` is capped at `--scim-max-results` (200). A `count` of 0 is legal and
  answers `totalResults` with no resource.
- `startIndex` is 1-based, and is not bounded by the page size: any offset into
  the collection is reachable.
- `totalResults` is the real size of the result set, not the size of the page.

Only the requested page is held in memory, but counting the rest still means
walking to the end of the result set. `--scim-max-scanned` bounds that walk at
10000 entries; a query matching more answers `400 tooMany`, which RFC 7644
§3.12 defines for "a filter [that] yields many more results than the server is
willing to calculate or process". Raise the flag, or narrow the query.

If the directory's own size limit is lower than the collection, it refuses the
search first and the answer is the same `tooMany` — raise `sizelimit` in slapd.

## Partial representations (`attributes` / `excludedAttributes`)

Any route that answers a resource accepts the two RFC 7644 §3.9 parameters —
the lists, the single-resource GETs, and the POST/PUT/PATCH answers alike.

```bash
curl '.../Users/alice?attributes=userName,name.familyName'
curl '.../Users?excludedAttributes=emails'
```

- `attributes` replaces the default set: only what you name comes back.
- `excludedAttributes` keeps the default set minus what you name.
- Both accept standard attribute notation, so `name.familyName` and
  `emails.value` narrow a complex or multi-valued attribute rather than
  dropping it whole, and a core schema URN prefix is accepted and stripped.
- `id` and `schemas` are `returned: always` (RFC 7643 §7): they survive an
  exclusion and are added back to an `attributes` list.
- `meta` is `returned: default`, so an `attributes` list that does not name it
  does not get it. Ask for `meta` explicitly if you need `meta.location`.
- The two are mutually exclusive; sending both answers `400 invalidValue`.

The projection applies to the response only — the LDAP search still reads the
attributes the mapping needs.

## Multi-tenant: per-user LDAP bases

SCIM does not expose any tenant concept to clients — resource `id`s are opaque
strings. Internally the plugin can route each authenticated identity to a
different LDAP subtree, so one `ldap-rest` instance can serve many tenants
without any client-visible distinction.

### How `req.user` is populated

Whichever auth plugin runs before SCIM must set `req.user` to a string that
identifies the caller. Supported out of the box:

| Auth plugin               | `req.user` value                                                 |
| ------------------------- | ---------------------------------------------------------------- |
| `core/auth/token`         | the `name` field of `--auth-token "id:secret:name"`              |
| `core/auth/openidconnect` | the subject / preferred_username from the OIDC token             |
| `core/auth/hmac`          | the HMAC key id                                                  |
| `core/auth/trustedProxy`  | the value of `--trusted-proxy-auth-header` (default `Auth-User`) |
| `core/auth/llng`          | the LemonLDAP::NG user id                                        |

In the examples below we use `core/auth/token`, but any of the above works the
same way — the SCIM plugin only reads `req.user`.

### How the base is resolved

The plugin resolves `userBase` and `groupBase` on **every request**, in this
precedence:

1. Explicit entry in a JSON map keyed by `req.user` (`--scim-base-map`).
2. Wildcard `"*"` entry in the same JSON map (applied when no explicit match).
3. DN template with `{user}` placeholder (`--scim-user-base-template` /
   `--scim-group-base-template`).
4. Request header (`--scim-user-base-header` / `--scim-group-base-header`,
   gated by `--scim-base-header-root`) — see the trust note below.
5. Static value (`--scim-user-base` / `--scim-group-base`).
6. Global fallback (`--ldap-base`).

The request header lets the **caller** name its own base. It is therefore
ranked below the per-tenant map, wildcard and template: it only replaces the
static/fallback base, and never pulls a caller resolved by one of those modes
out of its own subtree. It is meant for a single trusted B2B caller (one
shared token, no template) and must not be combined with a per-tenant
template as a tenant-isolation mechanism. The value is honoured only when
`--scim-base-header-root` is set and the header names the root itself or a
DN under it.

### Mode 1 — JSON map (explicit, arbitrary routing)

Use when different tenants live in unrelated branches of the tree, or when you
need to override group base independently of user base.

Create `/etc/ldap-rest/scim-tenants.json`:

```json
{
  "okta-acme": {
    "userBase": "ou=users,ou=acme,dc=example,dc=com",
    "groupBase": "ou=groups,ou=acme,dc=example,dc=com"
  },
  "entra-globex": {
    "userBase": "ou=users,ou=globex,dc=example,dc=com",
    "groupBase": "ou=groups,ou=globex,dc=example,dc=com"
  },
  "*": {
    "userBase": "ou=users,dc=example,dc=com",
    "groupBase": "ou=groups,dc=example,dc=com"
  }
}
```

Run with:

```bash
node lib/bin/index.js \
  --ldap-base dc=example,dc=com \
  --ldap-dn cn=admin,dc=example,dc=com --ldap-pwd admin \
  --plugin core/auth/token \
  --auth-token 'okta-token:okta-acme' \
  --auth-token 'entra-token:entra-globex' \
  --plugin core/scim \
  --scim-base-map /etc/ldap-rest/scim-tenants.json
```

Okta authenticates with `Bearer okta-token` → `req.user = "okta-acme"` →
SCIM operates under `ou=acme`. Entra ID authenticates with `Bearer entra-token`
→ `req.user = "entra-globex"` → operates under `ou=globex`. Any other caller
falls back to the `"*"` entry.

### Mode 2 — Template (symmetric, naming-based)

Use when all tenants follow the same branch pattern and the tenant id happens to
be a safe DN value.

```bash
node lib/bin/index.js \
  ... \
  --plugin core/auth/token \
  --auth-token 'acme-secret:acme' \
  --auth-token 'globex-secret:globex' \
  --plugin core/scim \
  --scim-user-base-template  'ou=users,ou={user},dc=example,dc=com' \
  --scim-group-base-template 'ou=groups,ou={user},dc=example,dc=com'
```

The `{user}` placeholder is substituted with `req.user` **after being sanitized
by `escapeDnValue`**, so any DN-special characters in the identity are properly
escaped and cannot break out of the template. A caller authenticating as `acme`
will see `ou=users,ou=acme,dc=example,dc=com` as its user base.

The template is also honoured for the `"*"` wildcard values in a JSON map, if
those contain `{user}`.

### Mode 3 — Static (single-tenant)

If every caller targets the same subtree, just set:

```bash
--scim-user-base  ou=users,dc=example,dc=com
--scim-group-base ou=groups,dc=example,dc=com
```

No template, no map.

### Mixing modes

Nothing prevents combining them. A common pattern is: explicit map for a few
named partners, template for the common case, static fallback for untagged
tokens.

```bash
--scim-base-map          /etc/ldap-rest/partners.json        # explicit overrides
--scim-user-base-template 'ou=users,ou={user},dc=example,dc=com'
--scim-user-base          ou=users,dc=example,dc=com         # absolute fallback
```

### Debugging the resolution

Enable `--log-level debug` and look for messages such as `LDAP search` with the
computed `base` — you will see the per-request base chosen for each SCIM call.
If your token is missing a `name` part, `req.user` will be `"token <index>"`,
which is unlikely to match any map key — always use `id:secret:name`.

## Examples

### Create a User

```bash
curl -X POST http://localhost:8081/scim/v2/Users \
  -H 'Authorization: Bearer my-secret' \
  -H 'Content-Type: application/scim+json' \
  -d '{
    "schemas":["urn:ietf:params:scim:schemas:core:2.0:User"],
    "userName":"alice",
    "name":{"familyName":"Doe","givenName":"Alice"},
    "emails":[{"value":"alice@example.com","primary":true}]
  }'
```

### PATCH

```bash
curl -X PATCH http://localhost:8081/scim/v2/Users/alice \
  -H 'Authorization: Bearer my-secret' \
  -H 'Content-Type: application/scim+json' \
  -d '{
    "schemas":["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
    "Operations":[
      {"op":"replace","path":"displayName","value":"Alice Doe"}
    ]
  }'
```

### Bulk with `bulkId` cross-reference

```bash
curl -X POST http://localhost:8081/scim/v2/Bulk \
  -H 'Authorization: Bearer my-secret' \
  -H 'Content-Type: application/scim+json' \
  -d '{
    "schemas":["urn:ietf:params:scim:api:messages:2.0:BulkRequest"],
    "Operations":[
      {"method":"POST","bulkId":"u1","path":"/Users",
       "data":{"schemas":["urn:ietf:params:scim:schemas:core:2.0:User"],"userName":"alice"}},
      {"method":"POST","path":"/Groups",
       "data":{"schemas":["urn:ietf:params:scim:schemas:core:2.0:Group"],
               "displayName":"admins","members":[{"value":"bulkId:u1"}]}}
    ]
  }'
```

A Bulk envelope reaches the server as a single `POST /Bulk` request, but each
operation it carries is authorized on its own method and path. When
`authzPerRoute` is loaded, an operation the caller could not make directly
answers `403` in its slot of the Bulk response while the rest still run — see
[Route-Level Authorization](../auth/authz-per-route.md#scim-bulk-operations).

## Error envelope

All errors conform to RFC 7644 §3.12:

```json
{
  "schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"],
  "status": "400",
  "scimType": "invalidFilter",
  "detail": "Unknown attribute path 'foo'"
}
```

The `detail` of a server fault (5xx) is `An error occurred` outside `--debug`;
the log names the failure.

## Hooks

Other plugins can observe and transform SCIM operations via the dynamic hooks
`scimusercreate`, `scimusercreatedone`, `scimuserupdate`, `scimuserupdatedone`,
`scimuserdelete`, `scimuserdeletedone`, and their `scimgroup*` equivalents, plus
`scimbulkdone` for Bulk. Bulk also raises `scimbulkoperation` before each inner
operation, with its method and full path; a subscriber that throws refuses that
operation, which `authzPerRoute` uses to authorize Bulk operations one by one.

`scimgroupcreate` receives the group, the request and the group base. A
group's RDN value is its `displayName`, unless the hook sets `id` on the group
and the group mapping stores nothing in the RDN attribute: that `id` is then
the RDN value. An `id` sent by the client is ignored. A hook returns all
three, so that the hooks after it still get the base.

## Exposing the configuration to client apps (`configApi`)

Load `core/configApi` alongside the SCIM plugin, and `GET /api/v1/config` will
auto-discover SCIM and publish its metadata under `features.scim`. This lets
browser-based editors and dashboards build SCIM-aware UIs without re-parsing
server flags.

```bash
node lib/bin/index.js \
  ... \
  --plugin core/scim \
  --plugin core/static \
  --plugin core/configApi
```

Response shape (truncated):

```json
{
  "apiPrefix": "/api",
  "ldapBase": "dc=example,dc=com",
  "features": {
    "scim": {
      "enabled": true,
      "version": "2.0",
      "prefix": "/scim/v2",
      "endpoints": {
        "users": "/scim/v2/Users",
        "groups": "/scim/v2/Groups",
        "bulk": "/scim/v2/Bulk",
        "serviceProviderConfig": "/scim/v2/ServiceProviderConfig",
        "resourceTypes": "/scim/v2/ResourceTypes",
        "schemas": "/scim/v2/Schemas"
      },
      "schemaUrls": {
        "user": "/static/schemas/scim/User.json",
        "group": "/static/schemas/scim/Group.json",
        "defaultMapping": "/static/schemas/scim/default-mapping.json"
      },
      "capabilities": {
        "patch": true,
        "bulk": true,
        "filter": true,
        "sort": true,
        "etag": false,
        "changePassword": false,
        "maxResults": 200,
        "bulkMaxOperations": 100,
        "bulkMaxPayloadSize": 1048576
      },
      "resourceTypes": [
        {
          "id": "User",
          "endpoint": "/scim/v2/Users",
          "schema": "urn:ietf:params:scim:schemas:core:2.0:User",
          "rdnAttribute": "uid",
          "objectClass": [
            "top",
            "inetOrgPerson",
            "organizationalPerson",
            "person"
          ],
          "filterableAttributes": [
            "userName",
            "externalId",
            "name",
            "displayName",
            "...",
            "id",
            "active"
          ],
          "mapping": [/* same shape as default-mapping.json */]
        },
        {
          "id": "Group",
          "endpoint": "/scim/v2/Groups",
          "schema": "urn:ietf:params:scim:schemas:core:2.0:Group",
          "rdnAttribute": "cn",
          "mapping": [/* ... */]
        }
      ],
      "idStrategy": "rdn",
      "baseResolution": {
        "userBaseTemplate": "ou=users,ou={user},dc=example,dc=com",
        "groupBaseTemplate": null,
        "hasBaseMap": false
      }
    }
  }
}
```

Notable fields:

- `schemaUrls` — direct download URLs of the schema files SCIM reads
  (`User.json` and `Group.json` under `--schemas-path`, with the
  `default-mapping.json` template beside them when it is there), when a
  `core/static` plugin serves them merged, through its schema routes, under
  its own `--static-name` (editor
  UIs typically fetch them to render attribute pickers). Among plugins
  serving different paths, the one registered as `static` is preferred; a
  path an earlier plugin already serves, lies under or holds, is left to
  that one. Absent when
  none serves them: read it with a guard.
- `resourceTypes[].mapping` — the live SCIM↔LDAP mapping used server-side, so
  UI builders can render filter helpers / attribute selectors without second
  round-trip.
- `resourceTypes[].filterableAttributes` — the list of attribute paths accepted
  by the SCIM filter parser.
- `baseResolution` — advertises template/map presence but NOT concrete base
  DNs: those vary per authenticated identity and remain server-side.

No configuration is needed on the SCIM plugin to enable this — it advertises
the `configurable` role automatically, and `core/configApi` picks it up.

## Known limitations (v1)

- No `/Me` endpoint (RFC 7644 §3.11).
- ETag / `If-Match` advertised but not enforced.
- No `POST /.search` at the server root; it is served per resource type
  (`/Users/.search`, `/Groups/.search`).
- A list walks its result set to count it, bounded by `--scim-max-scanned`
  (10000 by default). Past that bound it answers `400 tooMany`, as RFC 7644
  §3.12 allows; raise the bound or narrow the query with a filter.
