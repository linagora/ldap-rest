# Tombstone

`core/twake/tombstone` turns the delete of an account into a tombstone. The
entry stays, so its identifiers cannot be taken by a new account, but it is
flagged as deleted, dated, locked, carries the reason, and loses the
attributes the deployment names.

A tombstone is erased later, from an operator's decision: once the deletion
is old enough, or right away when forced.

## Behaviour

- A delete of an entry whose DN matches `--twake-tombstone-dn` — under any
  spelling the directory folds, so spaces, case and escapes do not matter —
  writes, in one modify: the deleted attribute, the deletion date (now, to
  the millisecond), the reason, the lock, and removes
  `--twake-tombstone-clear-attributes`. Other
  entries are deleted as usual. A multi-valued RDN may not match: an
  expression anchored on `uid=` misses a DN written `cn=…+uid=…`, and that
  delete removes the entry for good.
- A delete of an existing tombstone writes nothing and answers as a delete.
  It fires the `twakedeletionreplay` hook with the tombstone, so
  [lifecycle events](lifecycle-events.md) publishes the deletion again, with
  the date of the first one. This is the way to replay a `deleted` event that
  was lost, for instance while the broker was down. A tombstone written
  without `--twake-lifecycle-deleted-at-attribute` holds no date: a target
  publishing the deletion's time is then not replayed.
- The tombstone is written by the server, not as the caller: the caller's
  delete right is what was judged, and a write right is not required on top.
  So the `deleted` event of that write has no `$context.actor`,
  `$context.requestId` or `$context.source`. A replay has them.
- The tombstone keeps its group memberships until it is erased.
- SCIM treats a tombstone as gone: reads answer 404, lists leave it out, and
  a create with the same identity erases the tombstone and creates a new
  entry. If the directory then refuses the new entry, the tombstone and its
  memberships are put back once the response is sent.
- Erasing removes the entry, then its group memberships. It publishes
  nothing.
- A tombstone cannot be restored, and only a delete makes one. A caller's
  modify is refused with a 403 when it sets the deleted attribute to its
  deleted value, or when it writes or removes the deleted attribute, the
  deletion date or the reason of a tombstone. On a live account these
  attributes stay writable with other values, and the lock stays writable
  everywhere, unless it shares the deleted attribute: locking an account is
  not deleting it.
- A caller's rename is refused with a 403 when the entry holds the deleted
  value and either its DN or the new one matches `--twake-tombstone-dn`. A
  tombstone renamed out of the patterns could be revived by a plain modify,
  and an entry given the deleted value outside them would become a tombstone
  once renamed in.

The tombstone is written after every other plugin has judged the delete, so
a delete that an authorization plugin refuses writes nothing.

`core/ldap/trash` moves a deleted entry before this plugin sees the delete,
so no tombstone would be written in a branch it watches. The server refuses
to start when one of the `;`-separated `--trash-watched-bases` covers or sits under
a `--twake-tombstone-dn` pattern, and an empty list watches every branch.

## Reason

The reason is, in order:

- the one given to `tombstone(dn, reason, req)` by another plugin;
- the `--twake-tombstone-reason-header` request header;
- `--twake-tombstone-default-reason`.

When `--twake-tombstone-reasons` is set, any other reason is refused with a 400. Otherwise a reason is letters, digits, `_`, `.` or `-`.

## Erase

```http
POST /api/v1/twake/tombstones/erase
Content-Type: application/json

{ "dn": "uid=jdoe,ou=users,dc=example,dc=com", "force": false }
```

- `200`: erased.
- `404`: no tombstone at this DN.
- `409`: `force` is not true, and either the deletion is younger than
  `--twake-tombstone-erase-min-age` or its date cannot be read as
  [lifecycle events](lifecycle-events.md) reads it.

Other plugins call `erase(dn, { force, req })`.

## Configuration

The tombstone attributes are the lifecycle ones, shared with
[lifecycle events](lifecycle-events.md):

```bash
--plugin core/twake/tombstone \
--twake-lifecycle-lock-attribute pwdAccountLockedTime \
--twake-lifecycle-lock-value 000001010000Z \
--twake-lifecycle-deleted-attribute employeeType \
--twake-lifecycle-deleted-value deleted \
--twake-lifecycle-deleted-at-attribute roomNumber \
--twake-lifecycle-deleted-at-format iso8601 \
--twake-lifecycle-reason-attribute businessCategory \
--twake-tombstone-dn '^uid=[^,]+,ou=users,dc=example,dc=com$' \
--twake-tombstone-dn '^uid=[^,]+,ou=[^,]+,ou=organizations,dc=example,dc=com$' \
--twake-tombstone-reasons deleted,user_request \
--twake-tombstone-clear-attributes mobile,telephoneNumber \
--twake-tombstone-erase-min-age 2592000 \
--twake-tombstone-group-bases ou=groups,dc=example,dc=com
```

- `--twake-lifecycle-deleted-attribute`: required.
- `--twake-lifecycle-deleted-at-attribute`: where the deletion date is
  written, in `--twake-lifecycle-deleted-at-format`. Empty, the default, means
  tombstones are not dated, and the server warns at startup: an erase always
  needs `force`, and a deletion cannot be replayed with its time.
- `--twake-lifecycle-lock-attribute`, `--twake-lifecycle-lock-value`: the
  lock written on a tombstone, read as
  [lifecycle events](lifecycle-events.md) reads it. A lock attribute other
  than `pwdAccountLockedTime` needs its value (`TRUE` for `nsAccountLock` on
  389-ds), or the server does not start: `000001010000Z` means nothing there.
  `pwdAccountLockedTime` locks only under a password policy that sets
  `pwdLockout` to `TRUE`: otherwise the tombstone still signs in, and the
  server logs a warning ([details](scim.md#deactivating-an-account-active)).
- `--twake-lifecycle-reason-attribute`: empty means the reason is not
  recorded.
- `--twake-tombstone-dn`: regular expressions, matched case-insensitively. A
  DN holds commas, so in `DM_TWAKE_TOMBSTONE_DN` end each one with `;`.
- `--twake-tombstone-default-reason`: default `deleted`.
- `--twake-tombstone-reason-header`: default `x-deletion-reason`.
- `--twake-tombstone-erase-min-age`: seconds, default 30 days.
- `--twake-tombstone-group-bases`: where memberships are looked for at erase,
  by `member`. Defaults to `--ldap-group-base`, then `--ldap-base`. In the
  environment variable, end each base with `;`.
