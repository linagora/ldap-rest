# 0007 — Trash and tombstone

## Context

Deleting an entry destroys the identifiers it held: a mail address, a login, a
DN. An administrator who deletes the wrong account cannot undo it, and a
deleted account's address can be taken by a new one immediately — which, for a
mail system, means the new account receives the old one's mail. The directory
has no undelete of its own.

## Decision

Two plugins answer a delete at the `ldapdeleterequest` hook, and a deployment
picks one per branch:

- **`core/ldap/trash`** moves the entry, by an atomic `modifyDN`, to a trash
  branch under `--trash-base`, in a container keyed by its original parent
  DN, overwriting an earlier deletion of the same DN there: keyed by the RDN
  alone, one organization's delete would destroy another's trashed entry.
  Unless `--trash-add-metadata=false`, it then replaces `description` with
  the deletion date and the original DN, a failure there being logged and
  not fatal. The native delete is cancelled. `--trash-watched-bases`
  selects the branches; an empty list watches every branch. A branch a
  plugin derives from other entries (`derivedBranches`, such as the
  applicative accounts) is never watched: a delete there is final.
- **`core/twake/tombstone`** keeps the entry in place: one modify sets the
  deleted attribute and the lock, the deletion date and the reason when their
  attributes are configured, and removes the attributes the deployment names.
  The identifier is reserved until an operator erases the tombstone, once the
  deletion is old enough or immediately when forced. Erasing removes the entry
  and its group memberships and announces nothing.

The tombstone moves itself last in the `ldapdeleterequest` and
`ldapaddrequest` chains (`hookBus.toLast`), so every plugin that may refuse
has judged. The trash, from its own `afterLoad`, moves its `ldapdeleterequest`
hook to the end too, then puts the tombstone's back after it: the
authorization judges, then the plugins that can refuse a delete
(`organizations`, `enterpriseRules`, `james`…), then the trash, then the
tombstone, whatever order the plugins loaded in. The tombstone is written by
the server, not as the caller: the caller's delete right is what was judged.

Organizations are deleted, not trashed: the trash restores single entries,
not an organization tree.

SCIM treats a tombstone as gone: its reads carry a not-deleted filter, so
reads answer 404 and lists omit it; a create with the same identity erases
the tombstone and creates a new entry. A non-SCIM delete of an existing
tombstone writes nothing and fires `twakedeletionreplay`, so lifecycle events
can replay a lost deletion. A SCIM DELETE never gets there: its existence
check hides the tombstone and answers 404.

A consumer such as Twake Quota orders a deletion against a creation by their
times, so a replay carries the date the tombstone holds, never the time of the
replay: dated by the replay, a lost deletion would read as newer than an
account created since. A tombstone written without a deletion-date attribute
holds no such date; a replay then leaves out every target that would carry
it, rather than date it wrongly. Requiring the attribute would close that gap
but break deployments started without it, so the tombstone only warns at
startup.

The server refuses to start when the tombstone is loaded beside the trash and
any watched branch overlaps a `--twake-tombstone-dn` pattern: the trash would
move the entry before the tombstone saw the delete, and no tombstone would be
written. An empty `--trash-watched-bases` watches every branch, so it overlaps
any pattern and refuses too.

## Consequences

- A delete is no longer a delete. Code that lists a branch sees what the
  trash or the tombstone left there, filtered by the plugin that owns the
  branch.
- Trash and tombstone cannot watch the same branch; the startup check names
  the overlap.
- A plugin a host registers once the server started comes after the trash
  and the tombstone in the delete chain: a refusal it makes comes after the
  entry moved.
- A tombstone cannot be restored: clearing its deleted attribute by hand is
  not a supported operation.
- A plugin keeping copies of an entry follows the trash itself, on
  `onLdapMove`: a move in is the entry's delete, a move out its creation.
  Kept in the trash, a copy would still hold the entry's values and outlive
  its purge; so a restore does not count a derived copy as holding a value.
- Trash moves the entry, so its DN changes and references to it are not
  rewritten by the move beyond what the directory's `refint` overlay does.
- Tombstones are erased by an explicit operator action, so a retention policy
  has to run it.

See [tombstone](../../usage/plugins/integrations/tombstone.md), the plugin
list in [plugins](../../usage/plugins/README.md), and
`src/plugins/ldap/trash.ts`, `src/plugins/twake/tombstone.ts`.
