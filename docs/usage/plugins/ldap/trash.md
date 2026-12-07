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
- `DM_TRASH_METADATA_ATTRIBUTE`: Server-only attribute the metadata is written to instead of `description` (default: none, see [Metadata Format](#metadata-format))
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
3. **Remove old trash entry**: If an entry with the same RDN exists in trash, it's deleted first
4. **Capture the links**: Before the move, the entry's references are recorded for a later restore (see [Restoring the links](#listing-restoring-and-purging))
5. **Atomic move**: Uses LDAP `modifyDN` to move the entry to trash
6. **Add metadata**: Records the deletion timestamp and the original DN (see [Metadata Format](#metadata-format))
7. **Cancel native delete**: The original delete operation is cancelled

Entries are purged once past their retention; see [Retention](#listing-restoring-and-purging).

### DN Transformation

Original DN is transformed to trash DN by replacing the parent branch:

```
Before: uid=john,ou=users,dc=example,dc=com
After:  uid=john,ou=trash,dc=example,dc=com
```

## Listing, restoring and purging

`core/ldap/trashApi` serves the trash over REST. Load it next to
`core/ldap/trash`; it reads `--trash-base` and `--trash-retention-days`.

| Method & path                    | Effect                                     |
| -------------------------------- | ------------------------------------------ |
| `GET /api/v1/trash`              | List trashed entries the caller may manage |
| `POST /api/v1/trash/:id/restore` | Move an entry back to its organization     |
| `DELETE /api/v1/trash/:id`       | Purge an entry now                         |

`:id` is the trashed entry's RDN (e.g. `uid=john`). `GET /api/v1/trash`
accepts `?organization=<dn>` to keep only entries deleted from one
organization, and `?limit=<n>`. `POST …/restore` accepts
`{ "organization": "<dn>" }` to attach the entry to another organization when
its original one is gone.

**Scope.** An entry is listed, restored or purged only to a caller who could
write it in the organization it was deleted from, judged by the authorization
plugins on its original DN. A caller who may not manage it is answered as for
an entry that is not there.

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
set. It also keeps the entry's own `description`, which the trash metadata
overwrites. Restore puts them all back, skipping any already present, and
restores the description. Without `core/storage` loaded an entry is still
trashed and restored, but those cannot be recovered; `GET /api/v1/config`
reports this as `features.trash.membershipRestore`.

Where the entry came from and when are read back from the trash metadata in
its `description`, so the listing shows them (with the entry's display name,
kind and mail) with or without `core/storage`; only `deletedBy` needs it.

**Retention.** A trashed entry is purged `--trash-retention-days` days (30 by
default) after its deletion. A purge pass runs every `--trash-purge-interval`
seconds (`0` disables it, leaving only the explicit `DELETE`); it reads the
deletion time from the entry's metadata, so it needs `--trash-add-metadata`
on (the default).

**One slot per name.** The trash keeps one entry per RDN: deleting a second
`uid=jdoe` replaces the first one already in the trash, which can then no
longer be restored. Deletions of entries sharing an RDN are not all kept.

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

With `twake/james`, keep the mail domains out of the trash: a domain moved
there skips the check that it is still in use, see
[Trash](../integrations/james-mail.md#trash).

### Disable Metadata

```bash
ldap-rest \
  --plugin core/ldap/trash \
  --trash-base "ou=trash,dc=example,dc=com" \
  --trash-add-metadata false
```

Entries are moved to trash without adding deletion metadata.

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

When `trash-add-metadata` is enabled, the plugin records on each trashed entry
where it came from and when, in one line:

```
Deleted on 2025-10-15T10:30:45.123Z from uid=john,ou=users,dc=example,dc=com
```

The restore target, the listing, the retention purge and the audit's
`purged` record all read the original DN from that line.

**Where the line is written.** By default it is added to `description`, which
any client allowed to edit the entry may also write. Set
`--trash-metadata-attribute` to the name of an attribute every trashed entry
may hold, and the line is written there instead:

- the server alone writes it: an add or modify naming that attribute (by any
  of its names or its OID) through the REST API is refused with **403**;
- the trash replaces whatever value the entry carried in it before the move,
  and a restore removes it;
- reads take that attribute first, and fall back to `description` only for an
  entry that lacks it — one trashed before the option was set.

The attribute must be allowed by the schema on every class the trash may
receive (for instance through an auxiliary class added to those entries). On
an entry that cannot hold it, the trash logs a warning and writes the line to
`description` instead, so the entry stays restorable.

A direct LDAP client bypasses the REST API and is not constrained by this
guard; restrict it with the directory's ACLs.

**Planted lines.** Whichever attribute holds the origin, any `description`
value of the live entry that already reads as trash metadata is removed when
the entry is trashed, so a line planted before the deletion can never be taken
for the real origin.

## Recovering from Trash

To restore an entry from trash, manually move it back using LDAP tools:

```bash
# List entries in trash
ldapsearch -x -b "ou=trash,dc=example,dc=com" "(objectClass=*)"

# Restore user (move back)
ldapmodrdn -x -D "cn=admin,dc=example,dc=com" -W \
  "uid=john,ou=trash,dc=example,dc=com" \
  "uid=john" \
  -s "ou=users,dc=example,dc=com"
```

Or use a script:

```javascript
// Restore from trash
await dm.ldap.move(
  'uid=john,ou=trash,dc=example,dc=com',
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

This plugin uses the `ldapdeleterequest` hook to intercept delete operations before they occur.

## Limitations

- Only works with flat entries (RDN is preserved, parent DN is changed)
- Entries with the same RDN will overwrite previous trash entries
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
