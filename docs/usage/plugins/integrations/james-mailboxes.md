# James Team Mailboxes

`twake/james` creates James/TMail team mailboxes from LDAP groups. Team mailboxes are shared mailboxes with IMAP access, as opposed to mailing lists which only distribute emails to members, and which `twake/james` leaves to Twake Mail: see [Mailing lists](#mailing-lists).

## Overview

Groups in LDAP can now have three different mailbox types:

- **group**: Simple group without mail functionality (default if no mail attribute)
- **mailingList**: Mailing list, read from LDAP by Twake Mail; nothing is created in James
- **teamMailbox**: Shared team mailbox (shared IMAP mailbox via James `/domains/{domain}/team-mailboxes/` API)

## Configuration

### LDAP Schema Amendment

First, apply the schema amendment to add the `twakeMailboxType` attribute:

```bash
ldapmodify -Y EXTERNAL -H ldapi:/// -f docs/examples/twake-mailbox-type-schema-amendment.ldif
```

This adds:

- New attribute type: `twakeMailboxType`
- Updates `twakeStaticGroup` and `twakeDynamicGroup` to include the new attribute

### Nomenclature Setup

Create the nomenclature entries in your LDAP directory:

```bash
# Replace {ldap_base} with your actual LDAP base (e.g., dc=example,dc=com)
sed 's/{ldap_base}/dc=example,dc=com/g' docs/examples/twake-mailbox-type-nomenclature.ldif > /tmp/nomenclature.ldif
ldapadd -x -D "cn=admin,dc=example,dc=com" -W -f /tmp/nomenclature.ldif
```

This creates three nomenclature entries:

- `cn=group,ou=twakeMailboxType,ou=nomenclature,{ldap_base}`
- `cn=mailingList,ou=twakeMailboxType,ou=nomenclature,{ldap_base}`
- `cn=teamMailbox,ou=twakeMailboxType,ou=nomenclature,{ldap_base}`

With [team mailboxes in a branch of their own](#team-mailboxes-in-a-branch-of-their-own),
leave the last one out.

### LDAP-Rest Configuration

Add to your ldap-rest configuration:

```bash
# Optional: branches holding mailing lists, where team mailboxes are refused
--james-mailing-list-branches "ou=lists,dc=example,dc=com"

# Optional: Custom mailbox type attribute (default: twakeMailboxType)
--james-mailbox-type-attribute "mailboxType"

# Optional: let team mailboxes hold members of any mail domain
--james-team-mailbox-any-domain
```

Or via environment variables:

```bash
DM_JAMES_MAILING_LIST_BRANCHES="ou=lists,dc=example,dc=com"
DM_JAMES_MAILBOX_TYPE_ATTRIBUTE="mailboxType"
DM_JAMES_TEAM_MAILBOX_ANY_DOMAIN=true
```

If `james-mailing-list-branches` is empty (default), team mailboxes can be created anywhere.

### Team mailboxes in a branch of their own

Twake Mail expands every group of its `mailingLists.baseDn` as a list: a team
mailbox kept there would deliver twice, to the shared mailbox and to each
member. The Twake schema `twake/teamMailboxes.json` keeps them apart, as a
flat entity of their own under `ou=teammailboxes,{ldap_base}`, outside the
group base as long as one is set:

```bash
DM_LDAP_FLAT_SCHEMA=…,/app/node_modules/ldap-rest/static/schemas/twake/teamMailboxes.json
DM_LDAP_GROUP_BASE="ou=lists,ou=groups,dc=example,dc=com"
DM_JAMES_MAILING_LIST_BRANCHES="ou=lists,ou=groups,dc=example,dc=com"
```

`--ldap-group-base` has to be set, to the lists branch: left empty, the group
base is `--ldap-base`, which holds `ou=teammailboxes`, and the groups routes
list and edit the team mailboxes with the groups schema.

- Create the branch first: nothing creates it, and a team mailbox added
  under a missing one answers `404`.

  ```ldif
  dn: ou=teammailboxes,dc=example,dc=com
  objectClass: organizationalUnit
  ou: teammailboxes
  ```

- Its entries are `twakeStaticGroup`s whose `twakeMailboxType` is fixed to
  `teamMailbox`, as a value. Leave `cn=teamMailbox` out of the nomenclature
  (see [Nomenclature Setup](#nomenclature-setup)): the groups form then offers
  only groups and mailing lists, and a team mailbox has one place to be
  created in.
- A team mailbox needs an address TMail accepts (letters, digits, `#`, `-`
  and `_` before the `@`) and a member.
- `--james-mailing-list-branches` on the lists branch refuses a team mailbox
  created there by another way.

To keep them elsewhere, copy the schema and change its `base`, outside
`--ldap-group-base`: the groups routes list and edit every group under it,
with the groups schema, where the mailbox type can be changed.

## Mailing lists

`twake/james` creates nothing in James for a mailing list: a group with a
`mail` whose `twakeMailboxType` is `mailingList`, or is not set. Twake Mail
reads the list from LDAP when a mail reaches it, with its `LDAPMailingList`
mailet: a member change applies at once, and the list type held in
`businessCategory` (open, members only, owners only…) decides who may write
to it.

The list type is the `cn` of the entry `businessCategory` points to, in the
`twakeListType` nomenclature. Twake Mail knows five values, so name the
nomenclature's entries after them:

| Value                  | Who may send to the list                                                              |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `openList`             | anyone                                                                                |
| `internalList`         | senders of a domain the mail server hosts                                             |
| `memberRestrictedList` | the list's members (`member`)                                                         |
| `ownerRestrictedList`  | the list's owners (`owner`)                                                           |
| `domainRestrictedList` | senders of the list address's own domain (or its base domain, for a `lists.` address) |

A missing or unknown value means `openList`: a misspelled entry silently opens
the list to anyone. The shipped
[`twakeListType.json`](../../../../static/schemas/twake/nomenclature/twakeListType.json)
carries a label for each of the five, in English, French and Mongolian.

James address groups (`/address/groups`) are not used: they cannot restrict
senders, so anyone, external senders included, could write through one to a
members-only list.

## Usage

### Creating a Team Mailbox

Where Twake Mail reads mailing lists from the groups branch, create team
mailboxes [in a branch of their own](#team-mailboxes-in-a-branch-of-their-own)
instead: the example below, a team mailbox among the groups, only suits a
deployment whose groups branch holds no mailing list.

```javascript
await dm.ldap.add('cn=sales-team,ou=groups,dc=example,dc=com', {
  objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
  cn: 'sales-team',
  mail: 'sales@example.com',
  twakeMailboxType:
    'cn=teamMailbox,ou=twakeMailboxType,ou=nomenclature,dc=example,dc=com',
  member: [
    'uid=alice,ou=users,dc=example,dc=com',
    'uid=bob,ou=users,dc=example,dc=com',
  ],
  twakeDepartmentLink: 'ou=groups,dc=example,dc=com',
  twakeDepartmentPath: 'Sales',
});
```

This will:

1. Create the team mailbox via `PUT /domains/example.com/team-mailboxes/sales`
2. Add each member via `PUT /domains/example.com/team-mailboxes/sales/members/{member-email}`

### Creating a Mailing List

```javascript
await dm.ldap.add('cn=announce,ou=lists,dc=example,dc=com', {
  objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
  cn: 'announce',
  mail: 'announce@example.com',
  twakeMailboxType:
    'cn=mailingList,ou=twakeMailboxType,ou=nomenclature,dc=example,dc=com',
  member: [
    'uid=alice,ou=users,dc=example,dc=com',
    'uid=bob,ou=users,dc=example,dc=com',
  ],
  twakeDepartmentLink: 'ou=lists,dc=example,dc=com',
  twakeDepartmentPath: 'Lists',
});
```

Nothing is sent to James: Twake Mail reads the list from LDAP.

### Creating a Simple Group (no mailbox)

```javascript
await dm.ldap.add('cn=developers,ou=groups,dc=example,dc=com', {
  objectClass: ['top', 'groupOfNames', 'twakeStaticGroup'],
  cn: 'developers',
  twakeMailboxType:
    'cn=group,ou=twakeMailboxType,ou=nomenclature,dc=example,dc=com',
  member: ['uid=alice,ou=users,dc=example,dc=com'],
  twakeDepartmentLink: 'ou=groups,dc=example,dc=com',
  twakeDepartmentPath: 'Engineering',
});
```

This creates a simple group without any James integration (no mail attribute, no mailbox).

## Following the group

`twake/james` compares a team mailbox group before and after each write made
through LDAP-Rest, whatever made it: the groups API, its `/members` routes,
or any other write to the entry.

- A member added or removed is added to or removed from the mailbox.
- A group created as a team mailbox, or that becomes one, gets the mailbox
  created with all its members.
- A group that stops being one (another type, no `mail`, moved into a mailing
  list branch, or deleted) leaves its mailbox in James with no member. The
  mailbox is never deleted: it may hold mail.
- A new `mail` empties the mailbox of the old address and creates the one of
  the new address.

The address of the mailbox and of its members is read from `--mail-attribute`
(`mail` by default), and the members under any spelling of `member`, an
option such as `member;lang-en` included.

The writes to one group reach James one after the other. A deleted
user leaves the group, and stays a member of the mailbox in James: once its
entry is gone, its address cannot be read.

## API Endpoints Used

### Team Mailboxes

- **Create**: `PUT /domains/{domain}/team-mailboxes/{name}`
- **Add member**: `PUT /domains/{domain}/team-mailboxes/{name}/members/{memberEmail}`
- **Delete member**: `DELETE /domains/{domain}/team-mailboxes/{name}/members/{memberEmail}`

TMail names a team mailbox by the local part of its address, `{name}@{domain}`,
and accepts only letters, digits, `#`, `-` and `_` in it, up to 255 characters.
A group whose address has any other character, such as a dot, gets no team
mailbox: the plugin logs an error once, when the group comes to have such an
address, and does not call TMail. The name is lower-cased, so a change of case
of the address keeps the same team mailbox.

## Validation Rules

### Branch Restrictions

When `--james-mailing-list-branches` is configured, a team mailbox is not
created in James when the group is within one of these branches. It can be
created anywhere else in the LDAP tree.

**Example Configuration:**

```bash
--james-mailing-list-branches "ou=lists,dc=example,dc=com"
```

**Allowed:**

- `cn=sales-team,ou=teams,dc=example,dc=com` with `twakeMailboxType=teamMailbox` ✅
- `cn=sales-team,ou=groups,dc=example,dc=com` with `twakeMailboxType=teamMailbox` ✅

**Rejected:**

- `cn=sales-team,ou=lists,dc=example,dc=com` with `twakeMailboxType=teamMailbox` ❌ (reserved for lists)

**Validation Points:** every write to the group. A team mailbox in these
branches gets no member either.

**Error Handling:**

- Validation failures are logged as errors
- Group is created in LDAP but the team mailbox is NOT created in James
- No exception thrown (silent failure with error log)

### Members belong to the mailbox's domain

A team mailbox belongs to one mail domain, and so do its members: the members
of `sales@example.com` have their address at `example.com`. Twake Mail does
not check it — its WebAdmin adds any address to a team mailbox — so the
directory does, on every write:

- adding a member whose `mail` is at another domain is refused;
- so is creating a team mailbox holding one, turning a group holding one into
  a team mailbox, or changing the address of a team mailbox to a domain its
  members are not at.

The refusal is a `409`. It names the addresses of the members the write
brings, not those the mailbox already holds, which the caller may not be
allowed to read. A member without an address is not pushed to Twake Mail,
and is accepted. Mailing lists are not
concerned: they hold members of any domain, external ones included.

`--james-team-mailbox-any-domain` (`DM_JAMES_TEAM_MAILBOX_ANY_DOMAIN=true`)
lifts the rule, for a deployment that wants cross-domain team mailboxes.
`/api/v1/config` publishes it as `features.james.teamMailboxAnyDomain`, so a
client offers only the members the server accepts.

### Mailbox Type Defaults

3. **Mailbox Type**:
   - If `twakeMailboxType` is not set and the group has a `mail` attribute, it is a mailing list
   - If `twakeMailboxType` is not set and the group has no `mail` attribute, it's a simple group (no James integration)

## Mailbox Type Transitions

You can transition groups between different mailbox types by modifying the `twakeMailboxType` attribute. The system automatically handles the cleanup of the old type and setup of the new type.

These transitions keep the group where it is. With
[team mailboxes in a branch of their own](#team-mailboxes-in-a-branch-of-their-own),
a mailing list does not become a team mailbox: create the team mailbox, then
delete the list.

### Supported Transitions

#### mailingList → teamMailbox

```javascript
await dm.ldap.modify('cn=sales,ou=groups,dc=example,dc=com', {
  replace: {
    twakeMailboxType:
      'cn=teamMailbox,ou=twakeMailboxType,ou=nomenclature,dc=example,dc=com',
  },
});
```

**What happens:**

1. Creates the team mailbox (`PUT /domains/{domain}/team-mailboxes/{name}`)
2. Adds all current members to the team mailbox

#### teamMailbox → mailingList

```javascript
await dm.ldap.modify('cn=sales,ou=groups,dc=example,dc=com', {
  replace: {
    twakeMailboxType:
      'cn=mailingList,ou=twakeMailboxType,ou=nomenclature,dc=example,dc=com',
  },
});
```

**What happens:**

1. Removes all members from the team mailbox (`DELETE /domains/{domain}/team-mailboxes/{name}/members/{member}`)
2. **Preserves the team mailbox** (does NOT delete it - can be recovered later)

#### group → mailingList or teamMailbox

```javascript
// Add mail attribute and mailbox type
await dm.ldap.modify('cn=developers,ou=groups,dc=example,dc=com', {
  add: {
    mail: 'developers@example.com',
  },
  replace: {
    twakeMailboxType:
      'cn=teamMailbox,ou=twakeMailboxType,ou=nomenclature,dc=example,dc=com',
  },
});
```

**What happens:**

1. No cleanup needed (was a simple group)
2. For a team mailbox: creates it and adds all current members; nothing is sent to James for a mailing list

#### mailingList or teamMailbox → group

```javascript
await dm.ldap.modify('cn=sales,ou=groups,dc=example,dc=com', {
  replace: {
    twakeMailboxType:
      'cn=group,ou=twakeMailboxType,ou=nomenclature,dc=example,dc=com',
  },
});
```

**What happens:**

1. If team mailbox: removes all members (preserves mailbox)
2. Group becomes a simple group without mail functionality

### Deleting Groups with Team Mailboxes

When you delete a group that has `twakeMailboxType=teamMailbox`:

```javascript
await dm.ldap.delete('cn=sales,ou=groups,dc=example,dc=com');
```

**What happens:**

1. Removes all members from the team mailbox
2. **Preserves the team mailbox** (does NOT delete it)
3. The mailbox can be recovered later if needed

**Rationale:** Team mailboxes may contain important emails and should not be automatically deleted. Administrators can manually delete them through James WebAdmin if needed.

## Testing

Tests require the LDAP schema amendment to be applied first:

```bash
# Apply schema amendment to your test LDAP server
ldapmodify -Y EXTERNAL -H ldapi:/// -f docs/examples/twake-mailbox-type-schema-amendment.ldif

# Load nomenclature
sed 's/{ldap_base}/dc=example,dc=com/g' docs/examples/twake-mailbox-type-nomenclature.ldif | \
  ldapadd -x -D "cn=admin,dc=example,dc=com" -W

# Run the group tests
npm run test:one test/plugins/twake/jamesGroups.test.ts
```

### Test Coverage

**jamesGroups.test.ts** drives the groups API and records every call made to
James:

- Mailing lists, typed or not: no address group, from creation to deletion
- A group without mail: no call
- Team mailboxes: creation, the `/members` routes, a `replace` of the
  members, deletion, type changes, a new address, a mailing list branch

## References

- [TMail Team Mailboxes Documentation](https://github.com/linagora/tmail-backend/blob/master/docs/modules/ROOT/pages/tmail-backend/webadmin.adoc#team-mailboxes)
- [GitHub Issue #5](https://github.com/linagora/ldap-rest/issues/5)
