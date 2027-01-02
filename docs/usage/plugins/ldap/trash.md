# LDAP Trash Plugin

Plugin to intercept LDAP delete operations and move entries to a trash branch instead of permanently deleting them.

## Features

- **Soft Delete**: Moves entries to trash instead of permanent deletion
- **Configurable Branches**: Watch specific LDAP branches or all branches
- **Metadata Tracking**: Automatically adds deletion timestamp and original DN
- **Auto-create Trash**: Creates trash branch automatically if it doesn't exist
- **Atomic Move**: Uses LDAP modifyDN for safe, atomic operations
- **Overwrite Protection**: Automatically removes old trash entries when moving new ones

## Configuration

### Environment Variables

- `DM_TRASH_BASE`: LDAP base DN for trash (default: `ou=trash,dc=example,dc=com`)
- `DM_TRASH_WATCHED_BASES`: branches to watch, each a full DN, separated by `;` (default: all branches except trash)
- `DM_TRASH_ADD_METADATA`: Add metadata to trashed entries (default: `true`)
- `DM_TRASH_AUTO_CREATE`: Auto-create trash branch if missing (default: `true`)
- `DM_TRASH_RETENTION_DAYS`: Days a trashed entry is kept before it is purged (default: `30`)
- `DM_TRASH_PURGE_INTERVAL`: Seconds between purge passes, `0` to disable (default: `3600`)

### Command Line

```bash
--plugin core/ldap/trash \
--trash-base "ou=trash,dc=example,dc=com" \
--trash-watched-bases "ou=users,dc=example,dc=com;ou=groups,dc=example,dc=com" \
--trash-add-metadata true \
--trash-auto-create true
```

## How It Works

When a delete operation occurs:

1. **Check if DN is watched**: Plugin checks if the DN is in a configured watched branch
2. **Ensure trash exists**: Creates trash branch if needed (when `auto-create` is enabled)
3. **Remove old trash entry**: If the trash already holds an earlier deletion of the same DN, it's deleted first
4. **Capture the links**: Before the move, the entry's references are recorded for a later restore (see [Restoring the links](#listing-restoring-and-purging))
5. **Atomic move**: Uses LDAP `modifyDN` to move the entry to trash
6. **Add metadata**: Adds deletion timestamp and original DN as `description` attribute
7. **Cancel native delete**: The original delete operation is cancelled

Entries are purged once past their retention; see [Retention](#listing-restoring-and-purging).

A branch a plugin derives from other entries is never watched, whatever
`--trash-watched-bases` says: a delete there is final. Kept in the trash, such
a copy would still hold the values of its entry, and outlive its purge. The
applicative accounts of [app accounts](../integrations/app-accounts.md#an-account-in-the-trash)
are one.

### A trashed entry is no one

A trashed entry keeps its `uid` and address, which a live entry may take. So
a search whose base lies above the trash leaves the trash out, even when the
trash lies under `--ldap-base`. A search of the trash itself, its base inside
it, still sees it. So:

- the caller's identity, an account looked up by `uid` (the account services,
  `quota-usage`, the mail migration status), the principal of the
  applicative accounts, the lists, trees and SCIM answers are found among
  live entries only. A caller whose account was deleted resolves to no one,
  as after a plain delete;
- the scheduled lifecycle never disables or deletes a trashed entry (a
  delete there would purge it before its retention), the password-expiry
  notices skip it, and a rule group in the trash is not recomputed.

A trashed entry may come back, so the work that keeps the directory
consistent still sees the trashed entries under the branch it searches:

- links to a deleted entry are taken out of them too, and links to a renamed
  or moved one rewritten (`referentialIntegrity`, group memberships,
  organizations, the rules of rule groups). A rule group restored from the
  trash has its members computed again;
- they still hold their unique values, their Workplace or Cozy instance,
  their password policy and their mail domain, until they are purged;
- the raw LDAP API shows them, as any branch.

That work searches the branches it maintains. With the trash beside them
(`ou=trash` next to `ou=users` and `ou=groups`, the usual layout), a trashed
entry is outside them: its links are neither taken out nor rewritten while
it is in the trash. Uniqueness checks a mail across the whole base, which
holds the trash.

The restore catches up on the links that name an entry deleted, or renamed,
while it was in the trash, with
[`core/ldap/enterpriseRules`](enterprise-rules.md) loaded. It reads them from
the entry's schema:

- a `referentialIntegrity: remove` link, or a group member, is dropped, as
  the delete of its target would have done. A group keeps the members that
  were never entries of the directory (an external address, the placeholder
  member);
- a `referentialIntegrity: restrict` link refuses the restore with `409`,
  code `missingTarget`, naming the attribute and the value: the entry would
  come back naming nothing. Restore the target first, or give the link a
  value that exists.

These are the links the trashed entry itself holds. One to an entry renamed
meanwhile cannot be followed after the fact: it is dropped or refused as one
to a deleted entry. The links other entries held to the trashed one do follow
a rename: see [Restoring the links](#listing-restoring-and-purging).

A search reading one entry (`scope: base`) or the trash itself (its base in
the trash) always sees it. Code searching across the base asks for the trash
with `includeTrash: true` in the search options when it maintains entries
rather than looks one up.

### A value held by a trashed entry

A trashed entry keeps its unique values (mail, aliases, employee id) until it
is purged. Its mailbox stays in James meanwhile, so freeing the address
earlier would hand a new holder the mail of the previous one, and the
entry's restore would meet a clash.

Creating an entry with such a value is refused with `409`, code `unique`.
When the caller may restore or purge the trashed holder, the answer also
gives its `trashId`, and the message says that it is in the trash. A caller
who may not manage it learns only that the value is taken.
`GET /api/v1/trash?mail=<address>` finds the holder as well.

The administrator then chooses:

- **restore it** (`POST /api/v1/trash/:id/restore`) when the delete was a
  mistake: the entry comes back with its memberships;
- **purge it** (`DELETE /api/v1/trash/:id`) to free the value at once. The
  mail data stays in James: ldap-rest never erases it on its own. When the
  address goes to someone else, erase it through James WebAdmin
  (`POST /users/{mail}?action=deleteData`) before the purge. James refuses
  this for a user it no longer finds in the directory; whether it still
  finds a trashed one depends on the user base it is configured with.

### DN Transformation

The entry keeps its RDN and is filed under a container named after its
original parent: `ou=` and 32 hexadecimal digits, a digest of the normalized
parent DN. The container is created on the first delete from that parent.

```
Before: uid=john,ou=users,dc=example,dc=com
After:  uid=john,ou=4b0e…(32 digits),ou=trash,dc=example,dc=com
```

Two entries sharing an RDN in different branches (two organizations' `cn=team`)
land in different containers, so neither deletion destroys the other. Entries
filed directly under the trash base by earlier versions are still listed,
restored and purged.

### Organizations

An organization — an entry under `--ldap-top-organization` holding one of
`--ldap-organization-class` — is deleted, not trashed, even under a watched
base: its delete cannot be undone. The trash is meant to restore single entries,
not an organization tree. With [`core/ldap/organizations`](organizations.md) loaded,
the delete is refused while the organization still holds a live entry or a
sub-organization; the entries waiting in the trash do not count, and a restore
attaches them to another organization. Without that plugin the directory
itself refuses a non-leaf organization and the API answers `500`.

## Listing, restoring and purging

`core/ldap/trashApi` serves the trash over REST. Load it next to
`core/ldap/trash`; it reads `--trash-base` and `--trash-retention-days`.

| Method & path                    | Effect                                     |
| -------------------------------- | ------------------------------------------ |
| `GET /api/v1/trash`              | List trashed entries the caller may manage |
| `POST /api/v1/trash/:id/restore` | Move an entry back to its organization     |
| `DELETE /api/v1/trash/:id`       | Purge an entry now                         |

`:id` is the `id` the listing gives: the entry's DN within the trash, e.g.
`uid=john,ou=4b0e…` (`uid=john` for an entry filed flat). Anything else is
refused with a 400. `GET /api/v1/trash`
accepts `?organization=<dn>` to keep only entries deleted from one
organization, `?mail=<address>` to keep only entries holding that address as
their mail or one of their aliases, and `?limit=<n>`. `POST …/restore` accepts
`{ "organization": "<dn>" }` to attach the entry to another organization. It
is required when the organization the entry links is gone: without it, the
restore is refused with `409`.

**Scope.** An entry is listed, restored or purged only to a caller who could
write it in the organization it was deleted from, judged by the authorization
plugins on its original DN. The links a restore gives back count as if the
account still had them: those recorded at the deletion (see **Restoring the
links** below), and those the directory still holds to its original DN or to
its DN in the trash. So an account that administered an organization, or
belonged to a group whose rules write a branch, is managed only by a caller who
may write there too. The entries below a trashed one are judged the same way.
Its other links are not judged: a restore gives back the membership of a group
the caller does not administer. A caller who may not manage an entry is
answered as for an entry that is not there.

A role on an organization renamed or moved since is judged where the
organization is now, and given back there. One on an organization deleted since
is not given back, so it is not judged. A record without `entryUUID` (see
**Restoring the links**) does not tell a deleted organization from a renamed
one: when the organization is not found by its DN, the role is judged on that
DN all the same.

When these links cannot be read, recorded (with the storage plugin loaded) or
in the directory, a restore or a purge is refused with `503` and the listing
leaves the entry out. A record that stays unreadable blocks its entry, for the
top administrator too, until the retention purge removes both. To restore or
purge the entry before that, delete its record from the store by hand: the links
it held are then lost. Without the storage plugin none is recorded, and only
those the directory still holds are judged.

The entry judged is the one restored or purged. When another deletion took its
place in the trash meanwhile, the answer is `409` and nothing is written; list
the trash again. The directory checks it with the assertion control (RFC 4528)
where it supports it; otherwise the entry is read again right before the write.

**Refusing a clash.** The move back enforces no uniqueness, so a restore is
checked first. It is refused with `409` when another entry already holds the
original DN, or, with
[`core/ldap/enterpriseRules`](enterprise-rules.md) loaded, when a value the
schema declares unique — a mail address or one of its aliases, an employee
id — is already used by a live entry anywhere in the directory; the clash does
not name where the value is held. The same locks the normal write path takes
are held across the move, so two concurrent restores cannot take one value. A
restore whose uniqueness cannot be verified (the directory is unavailable) is
refused with `503` rather than risk a duplicate. Without that plugin loaded a
restore checks only the identifier, so an entry can be restored onto a value a
live entry already holds — a duplicated mail then breaks mail routing.

**Restoring the links.** A move to the trash frees the entry's DN, so the
group and organization plugins strip every reference to it. Before the move,
the trash records those references in the
[storage plugin](../../configuration.md#corestorage), keyed by the trash DN.
With `core/ldap/enterpriseRules` loaded it records every reference the schemas
know — the same set deletion strips, group memberships and ownerships,
delegations, administrator roles, managers — otherwise a narrower built-in
set. Restore puts them all back, skipping any already present and those a
plugin computes: the members of a
[rule group](rule-groups.md#members-kept-by-the-server) follow its rule, which
the restored entry joins as it now is.

A group or an organization renamed or moved meanwhile gets its link back under
its new DN: the trash records its `entryUUID`, and the link goes to the entry
that held it, whichever entry has its former DN. An equality index on
`entryUUID` keeps that lookup fast. A link whose holder was deleted, or is
itself in the trash, is lost. The answer then says which links are not back:

```json
{
  "restored": "uid=john,ou=users,dc=example,dc=com",
  "missingReferences": [
    { "attribute": "member", "dn": "cn=team,ou=groups,dc=example,dc=com" }
  ],
  "otherMissingReferences": 1
}
```

`missingReferences` names, by the DN recorded, those the caller may know of:
they may read the entry at that DN, or write there. `otherMissingReferences`
counts the others. Each is absent when it has nothing to say. The members of a
rule group are not reported, as its rule gives them; a rule group deleted
meanwhile is, like any other.

When the directory cannot be searched for these entries, the restore is
refused with `503` if the caller is to be judged on them. For a caller who
writes the whole tree, or without an authorization plugin reading rights from
links, the entry is restored and those links are reported as not back.

A record without `entryUUID`, written by version 2.16.0 or earlier or on a
directory that shows none, is followed by DN: a holder renamed since is lost,
and an entry created at that DN after the deletion, or in the same second, is
skipped. When either date cannot be read, the link is put back. An older entry renamed onto that DN
cannot be told from the one recorded, and receives the link.

Restore also takes the trash's line back out of `description`. Without
`core/storage` loaded an entry is still trashed and restored, but its links
cannot be recovered;
`GET /api/v1/config` reports this as `features.trash.membershipRestore`.

**Which deletes are trashed.** `GET /api/v1/config` also reports
`features.trash.base` (`--trash-base`) and `features.trash.watchedBases`
(`--trash-watched-bases`, as configured). A delete goes to the trash when the
entry is not under `base` and either `watchedBases` is empty or the entry is
under one of its bases, compared RDN by RDN and without regard to case,
and the entry is not an [organization](#organizations); any other delete is
final.

Where the entry came from and when are read back from the entry, so the
listing shows them (with the entry's display name, kind and mail) with or
without `core/storage`; only `deletedBy` needs it.

- **Origin:** the trash line in `description` (see
  [Metadata Format](#metadata-format)), believed only when the DN it names
  files to the container the entry sits in. Whoever may edit an entry's
  `description` can plant such a line before the delete; one naming another
  place is ignored, so it cannot redirect a restore. An entry filed directly
  under the trash base by an earlier version is held to its RDN only, and one
  whose lines name different origins is neither listed nor restored.
- **Deletion time:** the entry's `modifyTimestamp`, which the move into the
  trash sets and no client can write.

**Retention.** A trashed entry is purged `--trash-retention-days` days (30 by
default) after its deletion. A purge pass runs every `--trash-purge-interval`
seconds (`0` disables it, leaving only the explicit `DELETE`). The age is
counted from the entry's last write, so any write to an entry in the trash
restarts its retention; an entry without a readable `modifyTimestamp` is left
in place.

**One slot per DN.** The trash keeps the last deletion of each DN: deleting
`uid=jdoe,ou=users,…` again replaces the copy already in the trash, which can
then no longer be restored. Deletions of different DNs are all kept.

## Usage Examples

### Watch All Branches (Default)

```bash
ldap-rest \
  --plugin core/ldap/trash \
  --trash-base "ou=trash,dc=example,dc=com"
```

This watches all LDAP branches except the trash branch itself.

### Watch Specific Branches Only

```bash
ldap-rest \
  --plugin core/ldap/trash \
  --trash-base "ou=trash,dc=example,dc=com" \
  --trash-watched-bases "ou=users,dc=example,dc=com;ou=groups,dc=example,dc=com"
```

This only intercepts deletes from `ou=users` and `ou=groups`. Deletes from other branches proceed normally.

### Disable Metadata

```bash
ldap-rest \
  --plugin core/ldap/trash \
  --trash-base "ou=trash,dc=example,dc=com" \
  --trash-add-metadata false
```

Entries are moved to trash without adding deletion metadata. The trash API
then cannot tell where they came from: they are purged by retention but
neither listed nor restored.

### Manual Trash Branch

If you want to create the trash branch manually:

```bash
# Create trash branch manually
ldapadd -x -D "cn=admin,dc=example,dc=com" -W <<EOF
dn: ou=trash,dc=example,dc=com
objectClass: top
objectClass: organizationalUnit
ou: trash
description: LDAP Trash - Deleted entries are moved here
EOF

# Configure plugin to not auto-create
ldap-rest \
  --plugin core/ldap/trash \
  --trash-base "ou=trash,dc=example,dc=com" \
  --trash-auto-create false
```

## Metadata Format

When `trash-add-metadata` is enabled, the plugin adds a `description` attribute to trashed entries:

```
description: Deleted on 2025-10-15T10:30:45.123Z from uid=john,ou=users,dc=example,dc=com
```

It names where the entry existed; the date is for people reading the
directory. The trash itself reads the deletion time from `modifyTimestamp`
and believes the origin only when it matches where the entry was filed (see
[Listing, restoring and purging](#listing-restoring-and-purging)).

## Recovering from Trash

To restore an entry from trash, manually move it back using LDAP tools:

```bash
# List entries in trash
ldapsearch -x -b "ou=trash,dc=example,dc=com" "(objectClass=*)"

# Restore user (move back)
ldapmodrdn -x -D "cn=admin,dc=example,dc=com" -W \
  "uid=john,ou=<container>,ou=trash,dc=example,dc=com" \
  "uid=john" \
  -s "ou=users,dc=example,dc=com"
```

Or use a script:

```javascript
// Restore from trash
await dm.ldap.move(
  'uid=john,ou=<container>,ou=trash,dc=example,dc=com',
  'uid=john,ou=users,dc=example,dc=com'
);

// Clean up metadata (optional)
await dm.ldap.modify('uid=john,ou=users,dc=example,dc=com', {
  delete: { description: [] },
});
```

## Emptying Trash

To permanently delete entries from trash:

```bash
# Delete specific entry from trash
ldapdelete -x -D "cn=admin,dc=example,dc=com" -W \
  "uid=john,ou=trash,dc=example,dc=com"

# Empty entire trash (careful!)
ldapsearch -x -b "ou=trash,dc=example,dc=com" -LLL dn | \
  grep '^dn:' | cut -d' ' -f2 | \
  while read dn; do
    if [ "$dn" != "ou=trash,dc=example,dc=com" ]; then
      ldapdelete -x -D "cn=admin,dc=example,dc=com" -W "$dn"
    fi
  done
```

Note: Deleting from trash itself is NOT intercepted by the plugin (prevents infinite loops).

## LDAP Permissions

The plugin requires `modifyDN` permission to move entries. Ensure your LDAP bind DN has sufficient permissions:

```ldif
# Example ACL for OpenLDAP
olcAccess: to dn.subtree="dc=example,dc=com"
  by dn="cn=admin,dc=example,dc=com" write
  by * read
```

If you get permission errors, check your LDAP ACLs and ensure the bind DN can:

- Read entries from watched branches
- Move entries to trash branch (modifyDN)
- Modify entries in trash (to add metadata)

## Hooks

This plugin uses the `ldapdeleterequest` hook to intercept delete operations
before they occur. Once every plugin is loaded, it moves that hook after the
other plugins', so a delete another plugin refuses — a non-empty organization
or group, a mail domain in use — is refused, not trashed. Only
[tombstone](../integrations/tombstone.md), which never watches the same
branches, runs after it.

## Limitations

- Only works with flat entries (RDN is preserved, parent DN is changed)
- Deleting the same DN again overwrites its previous trash entry
- Tree structures (entries with children) must be deleted leaf-first
- Does not track history (only keeps the latest deleted version)
- An entry moved to the trash leaves the links declared
  `referentialIntegrity: "remove"`
  ([details](enterprise-rules.md#deletion-and-references)) and, with
  `core/ldap/groups`, its groups. `core/ldap/trashApi` records them before the
  move and a restore through it puts them back (see
  [Restoring the links](#listing-restoring-and-purging)); a manual restore
  (`ldapmodrdn`) does not, so a manually restored account has to be made a
  manager, an administrator or a delegate again. Attributes the directory's
  `refint` overlay follows (`member`, `owner`, `manager` in its stock
  configuration) move to the trashed DN on the way in and back on the way out,
  so a restore brings them back either way — and groups list the trashed DN as
  a member until the entry is restored or purged.

## Troubleshooting

### Trash not being created

1. Check `auto-create` is enabled (default)
2. Verify bind DN has permission to create `ou=trash`
3. Check logs for error messages

### Entries not moving to trash

1. Check if DN matches `watched-bases` configuration
2. Verify bind DN has `modifyDN` permission
3. Check that trash branch exists
4. Review logs for specific error messages

### Permission errors

```
Error: Trash plugin: Insufficient LDAP permissions to move uid=john,ou=users,dc=example,dc=com to trash
```

Solution: Grant `modifyDN` permission to the bind DN in LDAP ACLs.

### Overwrite warnings

If you see messages about removing old trash entries, this is normal behavior. The plugin ensures only one version of each entry exists in trash.

## Best Practices

1. **Regular cleanup**: Schedule periodic trash cleanup to prevent unlimited growth
2. **Backup first**: Always backup LDAP before emptying trash
3. **Monitor trash size**: Track the number of entries in trash
4. **Document recovery**: Document the recovery process for your team
5. **Test permissions**: Verify LDAP permissions before deploying to production
6. **Watch selectively**: Only watch branches that need trash protection

## Example Configuration

Full production setup:

```bash
ldap-rest \
  --plugin core/auth/token \
  --plugin core/ldap/trash \
  --plugin core/ldap/flatGeneric \
  --plugin core/ldap/groups \
  --ldap-url "ldap://localhost:389" \
  --ldap-dn "cn=admin,dc=example,dc=com" \
  --ldap-pwd "admin" \
  --ldap-base "dc=example,dc=com" \
  --trash-base "ou=trash,dc=example,dc=com" \
  --trash-watched-bases "ou=users,dc=example,dc=com;ou=groups,dc=example,dc=com" \
  --trash-add-metadata true \
  --auth-token "secret-token"
```

## License

[![Powered by LINAGORA](./linagora.png)](https://linagora.com)

License: [AGPL-3.0](../LICENSE), copyright 2025-present LINAGORA.
