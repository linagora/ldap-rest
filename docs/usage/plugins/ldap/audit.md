# Audit history (`core/ldap/audit`)

`core/ldap/audit` records one entry per directory write, for the console
"History" view: who changed what, when, and in which organization. It is
disabled by default; load it and set `--audit-enabled` to turn it on.

```
--plugin core/ldap/audit \
--audit-enabled
```

It reads `entryUUID` on the entries it audits, so load it alongside
`core/ldap/onChange`, which emits the change events it subscribes to.

## Two paths: emit and query

The plugin keeps the recording and the querying apart.

### Emit — always, through winston

While enabled, every write is emitted as one structured JSON line through a
dedicated `audit` logger, on **stdout** by default. This is the source of
truth: it does not depend on any database, and a failure to store a record
elsewhere never stops it or breaks the directory write being audited.

syslog, Loki, a file, Elasticsearch and the like are **winston transports**.
Route the stream the way your platform already collects stdout — a container
runtime shipping stdout to Loki, `journald` forwarding to syslog — so no
per-sink option is needed on the server. Each line is a single JSON object
carrying the fields of the [record model](#record-model).

### Query — only with PostgreSQL

When `--audit-postgres-url` is set, each record is **also** written to an
indexed PostgreSQL table, and the History endpoint is mounted to read it back.
PostgreSQL is the only queryable sink. The `pg` package is an optional
dependency: install it where you configure the URL (see
[upgrading](../../upgrading.md)). Without a URL, the plugin only emits the
winston stream, the endpoint is absent, and `/v1/config` does not advertise
History.

```
--plugin core/ldap/audit \
--audit-enabled \
--audit-postgres-url 'postgres://user:pass@db/audit' \
--audit-table audit_history \
--audit-retention-days 365
```

`--audit-table` is quoted like `storage/postgres`: `schema.table` or `table`.
The table is this plugin's own — distinct from the keyed `core/storage` store
— with columns for the fields the History endpoint filters and sorts on, and
indexes on `entry_uuid`, `time`, `actor`, `dn`, `operation` and the composite
`(org_key, id)` and `(org_to_key, id)` the scoped page reads on (the `*_key`
columns hold the normalized organization DNs the scope matches against). The
number of writes in flight is bounded, so a slow or down database cannot pile
them up; a write that cannot reach the table is counted and reported once per
interval, and dropped — the stream still has it.

## History endpoint

`GET ${api-prefix}/v1/audit` returns audit records, newest first.

- **Scope**: a record is shown when either end — its organization, or a
  move's far end — is one of the branches the caller reads or sits under one.
  The branches come from an authorization plugin that implements the History
  scope, currently `core/auth/authzLinid1` only; they are resolved once and
  pushed whole into the query, so the History never enumerates its
  organizations. The endpoint **fails closed**: with no such plugin loaded it
  refuses with **503** (`authzPerBranch` alone does not scope it); a caller the
  plugin cannot place is refused with **403**; a plugin that fails while
  scoping yields an empty page. See [Scope and the live
  search](#scope-and-the-live-search).
- **Time limit**: one read runs for at most 10 seconds, then fails, so a slow
  read cannot hold the connections the audit writes need.
- **Paging**: `limit` (default 100, max 1000) and an opaque `cursor`. When a
  response carries a `cursor`, pass it back to read the next page.
- **Filters**: `entryUuid`, `dn`, `actor`, `operation`
  (`created`/`changed`/`moved`/`deleted`/`restored`/`purged`), `type`
  (`account`/`group`/`organization`), and the `from`/`to` date range. An
  unparseable date or a non-numeric cursor is rejected with **400**.
  - `org=<dn>` matches a record by either end, its organization or where a
    move took it, whatever the DN's spelling; `orgSubtree=true` adds the
    organizations under it.
  - `entry=<dn>` follows an entry across renames and moves: the server reads
    the live entry, as the caller, and filters on its `entryUUID`. An entry
    the caller cannot read, or that is not there, is a **404**.
  - `value=<v>` keeps the records whose deltas add or remove `v`, compared
    case-insensitively: an account's DN gives the groups it joined or left.

## Record model

Each record carries: `time`, `actor`, `source`, `requestId`, `dn`,
`entryUUID`, the entry `type`, the `operation`, the organization at write time,
and the attribute deltas.

- **entryUUID** keys a card's history, so it survives a move or a rename where
  the DN changes.
- **Organization at write time** is read off the entry: its organization link
  attribute when it carries one, else the enclosing organization branch of its
  DN. A plain move records both ends (`org` before, `orgTo` after) when they
  differ; the scope resolves on the stored organization, because a deleted
  entry no longer has a place of its own.
- **type** (`account`, `group` or `organization`) is read from the entry's
  object class (an organization class; else a place under `--ldap-group-base`
  or a class that is exactly a standard group class or one of
  `--group-classes`; else an account), by the same rule the trash uses, so the
  two never disagree.
- **Operation** states what the write was, so a console needs no knowledge of
  where the trash is: `created` (no before), `changed`, `moved` (a plain
  modifyDN), `deleted` (a delete, including the move into the trash),
  `restored` (a move back out of the trash), or `purged` (the permanent
  removal of a trashed entry). A delete and a restore are keyed on the
  original DN and scoped by the entry's organization, not the trash branch. A
  purge stays on the **trash DN**: the trash metadata is user-writable, so the
  audit never reads it. Its organization is the link the trashed entry still
  carries, else none; `?entryUuid=` finds the whole life of an entry. A
  restore's follow-up
  writes — references reapplied on other entries — carry the restore's
  `requestId`, so a console can group them. A bare modifyDN (a trashing, a
  restore, an out-of-band move) carries no attribute change and so is not an
  `onLdapEntryChange`; it reaches the audit on its own `onLdapMove` hook.
- **Attribute deltas** are recorded as the values **added** and **removed**,
  never the whole before and after lists: adding one member to a large group
  stores one value, not the group. A delta beyond a bounded count is
  summarised — a sample plus `addedCount`/`removedCount` and `truncated` —
  rather than listed in full. A single value longer than 1024 characters is
  cut, and the delta carries `valueTruncated`.

### Redaction

A password-like or binary attribute is only ever recorded as having
**changed**, with no value — never its bytes. This covers the known credential
types (`userPassword`, the Samba, Kerberos and AD spellings…) and any
attribute that is binary by its schema syntax, by the `;binary` option, or by
name among the standard binary types (certificates, `jpegPhoto`…) — under any
of its names or its OID. Until the server has read the directory schema, every
value is recorded as changed only.

An attribute an entity schema marks
[`neverReturn`](flat-generic.md#attributes-a-client-never-receives) is
redacted too, in the stream and in the table. In a record stored before it was
marked, or by an older server, the History redacts it when it answers, and `value`
does not look in it; the table keeps the value until the retention removes the
record.

## Scope and the live search

The History must not show a record of an entry the caller cannot search live
through `authzLinid1`. It scopes by the organization a record carries; the
live filter judges an entry by its link, its place and the global branches.
Where they differ, the History is the narrower one:

- An **organization administrator** sees the records of the entries linked to,
  or placed in, an organization they administer. Live, they also read the
  link-less reference data — accounts in the users branch, entries outside
  the top organization, groups — and entries whose link is in transit; the
  History carries no organization for those, so it does not show them. A
  multi-valued link is placed by its first value, unless one of its values
  lies in a global branch (below).
- A **global** caller holds the directory base or the top organization and
  reads every `--authz-global-branches` branch. Only a global caller sees the
  records with no organization.
- A change with either end in an `--authz-global-branches` branch — by DN or
  by link, before or after — is recorded with no organization, so only a
  global caller sees it. So is a change whose link value is not a valid DN.
  One gap remains: such an entry whose link points outside the branch the
  global caller holds (the top organization or the base) is refused to that
  caller live, yet shown in the History.

## Retention

Records older than `--audit-retention-days` (365 by default) are pruned by a
sweep that runs at startup and then once a day. Retention
applies to the PostgreSQL table; the winston stream is retained by whatever
collects it.

## Actor attribution

A trash **restore** and **purge** act on the directory as the server, but the
record names the administrator who asked for them, so a `restored` and a
`purged` are attributed. Scheduled lifecycle actions have no actor by design —
the console labels them automatic.
