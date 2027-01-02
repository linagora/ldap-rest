# LDAP Enterprise Rules Plugin

The business rules an enterprise directory needs on top of per-attribute
validation: uniqueness across a shared namespace, mail addresses confined to
the domains an organization owns, computed organization paths, normalised
quotas, and referential integrity on deletion.

Every rule is driven by the loaded entity schemas. The plugin contains no
attribute name, no domain and no nomenclature value, so the same code serves a
directory laid out differently without a change.

## Configuration

```bash
--plugin core/ldap/enterpriseRules
```

It reads the schemas already loaded by `core/ldap/flatGeneric`,
`core/ldap/groups` and `core/ldap/organizations`, so load it alongside them.
The organizations plugin only exposes its schema when one is given:

```bash
--organization-schema ./static/schemas/twake/organizations.json
```

| Option                               | Default             | Purpose                                                             |
| ------------------------------------ | ------------------- | ------------------------------------------------------------------- |
| `--enterprise-domain-name-attribute` | `associatedDomain`  | Fallback when no loaded schema declares a `domainName` role         |
| `--enterprise-domain-link-attribute` | _(from the schema)_ | Fallback when the organization schema declares no `domainLink` role |
| `--group-dummy-user`                 | `cn=fakeuser`       | Placeholder member that does not count towards `deleteGuard`        |

## Order of evaluation

Checks run **before** transformations, inside the same hook. A check therefore
always sees the payload as the client sent it: uniqueness and domain rules
validate the address that was submitted, never one the server has already
rewritten, and an identifier derived from that address cannot influence the
check that justified it.

## Rules

### Uniqueness

```json
{
  "employeeNumber": { "type": "string", "unique": true },
  "mail": {
    "type": "string",
    "role": "primaryEmail",
    "unique": {
      "attributes": ["mailAlternateAddress"],
      "branches": ["dc=example,dc=com"]
    }
  }
}
```

- `attributes` names the other attributes sharing the value namespace — a mail
  address must not already be someone's alias.
- `branches` widens the search beyond the entity's own branch, which is what
  makes an address unique across accounts _and_ distribution lists.
- `sentinel` exempts one value, for directories that use a placeholder on
  non-individual entries.
- `filter` narrows the search, e.g. `(objectClass=twakeAccount)`.

On an update, a value the entry already holds, as stored and spelled the
same, is not looked for again; only the values it does not hold yet are.
Re-sending an unchanged value conflicts neither with the entry itself nor
with the copies other plugins keep of it — the applicative accounts of
`appAccountsConsistency` carry the account's mail. A value held under
another attribute the constraint spans, an alias becoming the mail, is
skipped only when that attribute's own constraint looks for it everywhere
this one does; otherwise it is checked. A duplicate the directory already
holds, from before the rule or another tool, is therefore not reported on a
re-save. A value spelled differently is a new one, and looked for: changing
only the case of an account's mail is refused while an applicative copy
holds the old spelling, which the directory takes for the same address.

### Mail domains

```json
{
  "mail": {
    "mailDomainScope": "organization",
    "allowSubdomains": true
  }
}
```

`organization` walks up from the entry's `organizationLink`, collecting the
domains each ancestor declares through its `domainLink` role, up to the root of
the tree. `directory` accepts any domain declared anywhere. When nobody
declares a domain, no restriction applies; a domain entry whose name is `*`
authorises every domain.

When no domain is found but a link leads nowhere, every address is refused
(`409`) until it is repaired: the entry's organization no longer exists, or the
domains linked no longer exist or have no name. A write fails (`500`) when the
directory does not answer about the domains.

Changing an entry's organization checks the addresses it already holds against
the new one, except on the way into [transit](../auth/authz-linid1.md#transit-handing-an-entry-over):
the claim checks them, against the organization receiving the entry. A claim
may send a new address with the link, in one write.

[Moving an organization](organizations.md#move-organization) checks every entry
attached to it or below it the same way, those in the trash left out, and is
refused whole (`409`) before anything is renamed.

The host is taken after the **last** `@`, so a domain that merely ends with an
authorised one (`evil-example.org` against `example.org`) is refused.
`allowSubdomains` is what lets a distribution list live at
`all@lists.example.org` under an organization that owns `example.org`.

### Computed organization path

An entity declaring both an `organizationLink` and an `organizationPath` role
gets its path filled from the organization it points at, on creation and
whenever the link changes. Mark the path `generated` so a client cannot set it.

### Normalised sizes

```json
{
  "mailQuotaSize": {
    "type": "number",
    "normalize": "byteSize",
    "default": 1000000000,
    "hint": "A size such as xGB, xMB, xKB or a number of bytes"
  }
}
```

`5GB`, `500 MB`, `2KB` and `2048` all become a number of bytes, with decimal
multipliers (1 GB = 10⁹ bytes) as mail servers count them. The same conversion
applies to creations and to updates. A size above 2⁵³ − 1 bytes is refused
(400), since its number of bytes would be rounded. A schema `number` or
`integer` refuses a whole number beyond 2⁵³ on its own, whatever the type;
see [what a value must look like](../../../client-development/schemas/README.md#what-a-value-must-look-like).

### Server-owned defaults

On creation, an attribute that is `generated` or `normalize`d and carries a
`default` is filled when the client said nothing — which is how a new account
lands in its initial state:

```json
{
  "twakeAccountStatus": {
    "type": "pointer",
    "role": "accountStatus",
    "generated": true,
    "default": "cn=active,ou=twakeAccountStatus,ou=nomenclature,dc=example,dc=com"
  }
}
```

### Scheduled removal

An `accountExpiry` attribute must not carry a date already past. The comparison
is against the start of the current day, so scheduling something for today is
allowed.

The date is an LDAP generalized time, read as written: the year keeps its
four digits (`0029123123` is a date of year 29, not 1929), and a leap second
(`20991231235960Z`) is the instant that follows the day. The zone is `Z` or a
difference of hours and minutes from UTC (`+00`, `+02`, `-0530`, `+14:00`); a
value past 23 hours or 59 minutes is answered 400 as invalid.

### Deletion and references

```json
{
  "title": { "type": "pointer", "referentialIntegrity": "restrict" },
  "twakeLocalAdminLink": {
    "type": "array",
    "items": { "type": "pointer", "branch": ["ou=users,dc=example,dc=com"] },
    "referentialIntegrity": "remove"
  },
  "member": { "type": "array", "role": "members", "deleteGuard": "nonEmpty" }
}
```

`referentialIntegrity` is declared on the **referencing** attribute, and the
pointer's `branch` tells the plugin which deletions concern it:

- `restrict` refuses to delete an entry while another entry still points at
  it — a position somebody still holds, a nomenclature value still in use.
- `remove` takes the deleted entry's DN out of the attribute once the
  deletion has landed: an account leaves the organizations it administered,
  the mailboxes delegated to it, the groups it owned. It also applies to an
  attribute carrying the `owners` role, which is not a pointer. A move into
  the trash (`--trash-base`, see [trash](trash.md)) counts as a deletion,
  [what a restore brings back](trash.md#limitations).
  This runs with the server's rights, whoever deleted the entry, since a
  link left behind would hand its rights to the next entry created with the
  same DN; the writes are attributed to the deletion's author. Use it on
  optional attributes only. Each deletion searches every attribute marked
  `remove`: give them an equality index.
- `ignore`, the default except for the `members` role, leaves the reference
  dangling.

Whatever `referentialIntegrity` says, the flat `rename` route and an
organization's move ([details](organizations.md#move-organization)) point
every reference found this way at the new DN, with the server's rights too. Only
the retry of a rename writes with its caller's
([details](flat-generic.md#rename-entry)).

`deleteGuard: "nonEmpty"` refuses to delete a group that still has members.
The placeholder member some directories keep to satisfy `groupOfNames`
(`--group-dummy-user`) does not count.

Both default to off: a deployment turns them on where it wants them. The
shipped Twake schemas mark `remove` on the links to accounts: the managers
and local administrators of an organization, the delegates of a mailbox,
the owners of a group or a shared mailbox, the owner and manager of a
device.

An attribute carrying the `members` role defaults to `remove`: a deleted
account leaves the team mailboxes as it leaves the groups, which the groups
plugin takes care of under `--ldap-group-base`. The last member is replaced by
the placeholder (`--group-dummy-user`), to leave out when the members are next
set; without one, it stays, and an error is logged. In James, the account stays
a member of the mailbox: its address can no longer be read
([details](../integrations/james-mailboxes.md#following-the-group)).

## Errors

| Status | When                                                                          |
| ------ | ----------------------------------------------------------------------------- |
| `400`  | A size that is not a size, a date already past                                |
| `409`  | A duplicate value, a mail domain outside the authorised set, a guarded delete |

A duplicate value answers `code: "unique"` with the `attribute` and the
`value` refused, and a mail domain outside the authorised set answers
`code: "mailDomain"` with them and the authorised `domains`, each listed once:
a client explains them in its own words, under the field at fault. The
holder of a duplicate value is never named.
See [the error format](../../../client-development/api/rest-api.md#error-response-format).

## See also

- [flat-generic](flat-generic.md) — the schema format these markers extend
- [account-lifecycle](account-lifecycle.md) — status changes and password resets
- [organizations](organizations.md) — the tree the domain rule walks up
