# Authorization Plugin: authzLinid1

`core/auth/authzLinid1` gives each organization of the directory its own
administrators. Who holds what is read from the organizations themselves, so
there is no list of rights to keep in a configuration file.

- An organization names its [local administrators](#roles), and optionally a
  helpdesk and readers. A role covers the organization and everything below it.
- An account or a group belongs to the organization
  [its link names](#which-organization-an-entry-belongs-to), wherever it is
  stored.
- An administrator of two organizations moves an entry from one to the other;
  between administrators, it passes [through transit](#transit-handing-an-entry-over),
  when a transit branch is configured.
- [Mail domains](#mail-domains), [reference data](#global-branches) and
  [groups shared between organizations](#delegated-group-membership) have
  rules of their own.

To grant rights from the configuration instead, by user or group and by
branch, see [authzPerBranch](authz-per-branch.md).

## Getting started

### Configuration

The plugin judges requests; an [authentication plugin](README.md) has to say
who makes them:

```bash
--plugin core/auth/token \
--plugin core/auth/authzLinid1 \
--auth-token "a-secret-token:hr-admin" \
--ldap-top-organization "ou=organization,dc=example,dc=com"
```

The name the authentication gives must be found in the directory: see
[the caller](#the-identity-has-to-be-a-uid). Every option is listed in
[the configuration](../../configuration.md).

### What the directory holds

| On             | Attribute                                     | Names                                                                      |
| -------------- | --------------------------------------------- | -------------------------------------------------------------------------- |
| Organization   | `twakeLocalAdminLink`                         | its local administrators (several)                                         |
| Organization   | the one `--authz-helpdesk-attribute` names    | its helpdesk (several, [roles](#helpdesk-and-reader-roles))                |
| Organization   | the one `--authz-reader-attribute` names      | its readers (several, [roles](#helpdesk-and-reader-roles))                 |
| Account, group | `twakeDepartmentLink`                         | the organization it belongs to (one)                                       |
| Group          | the one `--authz-group-admin-attribute` names | the organizations it [delegates to](#delegated-group-membership) (several) |

`--authz-local-admin-attribute` and `--ldap-organization-link-attribute`
change the two default names. The examples of this page use:

```ldif
dn: ou=HR,ou=organization,dc=example,dc=com
objectClass: organizationalUnit
objectClass: twakeDepartment
ou: HR
twakeLocalAdminLink: uid=hr-admin,ou=users,dc=example,dc=com

dn: uid=john,ou=users,dc=example,dc=com
objectClass: twakeAccount
objectClass: twakeWhitePages
uid: john
cn: John Doe
twakeDepartmentLink: ou=HR,ou=organization,dc=example,dc=com
```

`hr-admin` manages John, although the account is stored in `ou=users`: its
link names `ou=HR`. Creating an account is judged on the link it is given:
`hr-admin` creates one linked to `ou=HR`, and is answered `403` for one linked
to `ou=IT`. One created with no link is judged on where it is stored, so
refused in `ou=users`.

## Roles

| Role                | Reads the branch | Writes                                                                                                        |
| ------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------- |
| Local administrator | yes              | create, change, move, delete, but for [role holders](#naming-a-role-holder) and [mail domains](#mail-domains) |
| Helpdesk            | yes              | on accounts only: password, lock, enabled/disabled state                                                      |
| Reader              | yes              | nothing                                                                                                       |

### Permission Inheritance

A role applies to the entries of the organization naming its holder, and to
all the organizations below:

```
ou=organization,dc=example,dc=com
├── ou=HR [hr-admin named here: manages its entries, reads its card]
│   ├── ou=Payroll [hr-admin administers]
│   │   └── ou=Archives [hr-admin administers]
│   └── ou=Training [hr-admin administers]
└── ou=IT [hr-admin has no right]
```

The organization's own entry is the exception. Its administrators read it, but
changing, renaming or deleting it, or naming its administrators, asks for write
on the organization above: `hr-admin` creates and changes `ou=Payroll`, not
`ou=HR` itself.

The rights on an entry are the **union** of the grants of every organization
that contains it: a role naming an account on an organization applies to that
organization and all of its sub-organizations, and where several apply the
account keeps the sum of their permissions and the strongest role. A reader or
helpdesk link therefore only ever adds access; it never lowers what an
enclosing local administrator holds. An administrator of a branch keeps read,
write and delete on its whole subtree even when it is also named reader or
helpdesk of a sub-organization — that sub-organization reports the `admin`
role, `write: true`, in the scope. A reader or helpdesk of a parent that does
not administer it is not raised on a child: a reader of the parent stays a
reader of the child, and a helpdesk of the parent keeps exactly its narrow
helpdesk write (the password, lock and lifecycle state, nothing more) there.
The scope reports each branch with the strongest role held on it or on any
branch enclosing it, even when that role adds no permission flag: a helpdesk
of the parent who is only named reader of the child sees the child as
`helpdesk`, as the server treats it.

### Helpdesk and reader roles

Beside the local administrator, an organization may name two narrower roles,
scoped to the branch and its sub-organizations. Both are off by default: name
the attribute holding the account DNs to turn each on.

```bash
--authz-helpdesk-attribute twakeHelpdeskLink
--authz-reader-attribute twakeReaderLink
```

The attributes are the directory's to define: the names above are an example,
and the directory's schema must declare whatever attributes the options name,
on the organization object class, as `distinguishedName` links. The Twake
schema of an existing directory may not declare them; amend the directory schema
first (see
[`twake-role-links-schema-amendment.ldif`](../../../client-development/examples/ldif/twake-role-links-schema-amendment.ldif)).
Until an option names a defined attribute, its role grants nothing.

A **reader** reads and exports the branch and is refused every write with
`403`: no attribute change, no password reset, no state change, no create,
delete, rename or move. Taking an entry out of a branch, by moving it or by
changing its organization link, asks for the delete permission there, which
neither role holds: administering another organization does not let a reader
take this one's entries over.

A **helpdesk** reads the branch and may change, on an account attached to it,
only:

- the **password** (the `password` role, and the `passwordReset` flag that
  goes with a reset);
- the **lock** (`--twake-lifecycle-lock-attribute`, or the SCIM lock
  attribute): set it to lock, remove it to unlock — but not the
  **administrative lock** (the `000001010000Z` sentinel SCIM writes to
  deactivate an account). A helpdesk may only lift a lock set after failed
  sign-ins, which carries the real lockout time; it may neither remove nor
  overwrite the administrative lock, so it cannot reactivate an account
  deactivated out of band;
- the **lifecycle state** (the `accountStatus` role), and only to the
  `enabled` or `disabled` value its schema declares — never `noAccess`,
  `toDelete`, or any other.

Everything else is refused, fail-closed: any other attribute, a cleared
password or state, a create, delete, rename or move, and any write on an
account that is itself an administrator, helpdesk or reader of a branch the
helpdesk does not hold with write (taking it over would borrow its rights).

A full administrator of the branch keeps every right: the helpdesk refinement
only applies to a caller who holds the helpdesk role there and not write.
Both roles are scoped to their own organization; neither reaches another
tenant.

`GET /api/v1/authz/scope` reports each branch's `role` (`admin`, `helpdesk`
or `reader`) and its permissions, so a client offers only what the role
allows ([scope](authz-scope.md)). The roles are read from the organization,
so removing an account from the attribute revokes its rights, at once through
this server ([cache](#permission-caching)), and deleting the account removes it
from the attribute as from the local administrators.

### Naming a role holder

A role leaves the account it names to those who write every organization
naming it, so naming one asks for more than writing the organization:

- an account newly named in `--authz-local-admin-attribute`,
  `--authz-helpdesk-attribute` or `--authz-reader-attribute` must be one the
  caller may write: attached to an organization they write, and holding no
  role on another one. An account in transit or attached to no organization is
  claimed first; one that does not exist is refused in the same words;
- a caller holding write on the top organization names any account. The
  administrators of `--authz-global-organization` who do not hold it are judged
  as any other;
- a name the organization already holds can be kept, and removing one is
  judged as any other change.

For instance, `hr-admin` administers `ou=HR`, so its sub-organization
`ou=Payroll` too, and names its local administrators:

```
PUT /api/v1/ldap/organizations/ou=Payroll,ou=HR,ou=organization,dc=example,dc=com

{ "add": { "twakeLocalAdminLink": ["uid=<account>,ou=users,dc=example,dc=com"] } }
```

| Account named | Attached to  | Role held           | Answer                              |
| ------------- | ------------ | ------------------- | ----------------------------------- |
| `alice`       | `ou=HR`      | none                | `200`                               |
| `bob`         | `ou=IT`      | none                | `403`: `hr-admin` does not write IT |
| `carol`       | `ou=HR`      | helpdesk of `ou=IT` | `403`: a role on IT                 |
| `dave`        | `ou=Transit` | none                | `403` until claimed into `ou=HR`    |

An administrator of both `ou=HR` and `ou=IT`, or of the top organization, names
`bob` and `carol`. Once `bob` is named, changing that account asks for write on
`ou=Payroll` as well as on `ou=IT`.

Creating an organization is judged the same way, and so is restoring one from
the trash: when it names an account the caller may not write, or that no longer
exists, only an administrator of the whole tree sees and restores it.

## Which organization an entry belongs to

A change to an organization is judged on the organization above it
([inheritance](#permission-inheritance)). An account or a group is
judged by its link, and by its parent when it has none:

| Entry                                    | Judged on                                                 |
| ---------------------------------------- | --------------------------------------------------------- |
| `uid=john,ou=users,…`, linked to `ou=HR` | `ou=HR`: `hr-admin` manages it                            |
| `uid=john,ou=users,ou=HR,…`, no link     | the branch it sits in, `ou=HR`: `hr-admin` manages it     |
| `uid=john,ou=users,…`, no link           | `ou=users`, which no organization holds: nobody writes it |

With a transit branch configured, any administrator may also
[claim](#transit-handing-an-entry-over) an entry with no link into an
organization they manage, wherever it is stored. Until then, any other write on
it is judged as above.

### What an administrator reads

`authzLinid1` always judges an attached entry this way, as
`--authz-filter-attached-entries` does for `authzPerBranch`, whatever that
option says: judged by its parent instead, an account in a flat `ou=users`
belongs to nobody's branch, and no administrator could list or change one.

- Listings of accounts and groups drop the entries attached to an
  organization outside the caller's branches. A single read of one answers
  `404`.
- An organization is judged by the branch it sits in. The tree under the top
  organization carries every branch's name, description and local
  administrators, so a listing returns the caller's branches, and a direct
  read of another branch answers `404`. `organizations/top` still answers one
  of their branches, the first one when they hold several.
- Entries attached to nothing — a nomenclature value, a group or an account
  with no `twakeDepartmentLink` — are readable by every administrator:
  reference data. Writes to them are judged on their parent. The transit
  branch's own entry stays readable too: the console opens its card from the
  scope banner.
- A caller holding no role on any organization is refused every read (`403`)
  but the top organization's own entry, which `organizations/top` answers.

### An organization that names nothing

An entry names organizations: the one it is linked to, the one its
hand-over is addressed to. Once such a DN names no entry, what it governs is
judged on the top organization (`--ldap-top-organization`), so only an
administrator of the whole tree may act on it, or read it in a listing.

A move or a delete of an organization can leave such a DN behind: a rewrite
that failed (a `207`), an organization deleted while an entry in transit was
addressed to it, or one moved without `core/ldap/enterpriseRules`. Judged as
written, the former DN of a moved organization sits under its former parent,
whose administrators would gain what it governs. A directory that cannot be
read answers `503`.

## Transit: handing an entry over

An administrator can only move an entry between organizations they write, and
an account created by another tool often carries no `twakeDepartmentLink` at
all. The transit branch covers both cases: `--authz-transit-branch` names an
organization through which entries change hands.

```bash
--authz-transit-branch "ou=Transit,ou=organization,dc=example,dc=com"
```

An entry is **in transit** when it is attached to that organization, or —
while a transit branch is configured — to nothing at all. An entry carrying
no link is caught this way on purpose: it is how the entries other tools
insert without one are handed over. Nothing ties such an entry to an
organization: any administrator may claim it into one they manage, and the
first to claim it takes it.

Without `--authz-transit-branch`, an entry carrying no link is **not** in
transit: it is judged on its parent branch, like any other entry there, and
write on a destination organization alone does not claim it.

This covers accounts and groups. An **organization** of the tree carries no
link of its own, but it is never in transit: it is judged by the branch it
sits in, so its link, like any other of its attributes, is written only by
an administrator who writes that branch.

- Every administrator sees the entries in transit, but in a global branch
  (`--authz-global-branch`), which only its holders read.
- **Claiming** one (`POST /api/v1/ldap/users/:id/move` towards an
  organization) asks for write on that organization only. The write
  claiming it may carry other changes to the entry — its password, say —
  judged with it: the entry lands in the organization that write is
  allowed in.
- An account some organization names in
  `--authz-local-admin-attribute` is not created, claimed, moved, changed or
  deleted by an administrator who does not write **every** organization
  naming it, including when the DN is one the organization still names with
  no entry behind it. Taking such an account over would hand over the
  branches it administers, which is why it is judged on those branches
  rather than on the one it is attached to.
- **Putting** one in transit asks for write on the organization it leaves,
  and nothing on the transit branch: an administrator only lets go of what
  they manage. Handing an account over to an organization one does not manage
  is two steps: put it in transit, then its new administrator claims it.
- The [mail domain rule](../ldap/enterprise-rules.md#mail-domains) applies at
  the claim, not when the entry is put in transit: an address the receiving
  organization does not allow is refused (`409`), unless the claim sends a new
  one with the link, in the same `PUT`.
- Any other change to an entry in transit, not claiming it (attributes,
  password, status, deletion), is judged as before: on the transit branch
  for an entry attached to it, on its parent branch for one attached to
  nothing. Sending the transit link along changes nothing to it.
- Handing an entry over again, from transit to transit, asks for write on some
  organization: a reader or a helpdesk does not.

`GET /api/v1/authz/scope` returns the transit branch as `transit` (`null`
when there is none), so that a client can offer these moves. A group attached
to the transit branch follows the same rules through
`POST /api/v1/ldap/groups/:cn/move`; that endpoint does not move a group
attached to no organization.

### Where an entry comes from

Once in transit, an entry no longer says which organization it left, and the
administrator who would claim it cannot tell whether it is theirs. Name an
attribute to keep it in; `twakeTransitOrigin` below is an example, which
the directory's schema must define (see the rules after it):

```bash
--authz-transit-origin-attribute twakeTransitOrigin
```

Putting an entry in transit, by `move` or by any modify of its
`twakeDepartmentLink`, then sets that attribute to the DN of the organization
it leaves; claiming it removes the attribute. A move from transit to transit
keeps it, and an entry that was attached to no organization gets none. A
modify that sets or removes the attribute itself is left as it is. The name
is compared as LDAP does, whatever its case. Without a transit branch, the
option does nothing.

The attribute is the directory's to allow, and its rules apply to the whole
move: what it refuses, it refuses the move with.

- **A dedicated attribute.** The origin is written with a `replace`: every
  value the attribute held is overwritten. A business attribute such as
  `departmentNumber`, which may hold several real values, would lose them.
  The Twake schema has no attribute for this: add one to the directory's
  schema.
- **Optional.** Claiming the entry removes the attribute, so it must be
  among the `MAY` of its object classes, never a `MUST`. It must be allowed
  on every entry that can be handed over, accounts and groups alike.
- **Writable.** The directory's ACLs must let ldap-rest's bind write it.

Without the option, nothing is recorded.

### Handing an entry over to an organization

A hand-over to the transit branch is for anyone. To say whom it is for, name
the two attributes an entry in transit keeps its addressee and a note in:

```bash
--authz-transit-target-attribute twakeTransitTarget
--authz-transit-note-attribute twakeTransitNote
```

The directory's schema must define them and allow them on every entry that
can be handed over: see
[`twake-transit-address-schema-amendment.ldif`](../../../client-development/examples/ldif/twake-transit-address-schema-amendment.ldif).
The server refuses to start with one of the two options and not the other,
or with neither a transit branch, nor an attribute of their own (not the
link, the path, or the origin attribute). Without them, transit works as
above.

- **Handing over.** `POST /api/v1/ldap/users/:id/move` (or
  `/ldap/groups/:cn/move`) towards the transit branch may carry
  `transitTarget`, the DN of the organization the entry is for, and
  `transitNote`, at most 500 characters. Whoever may put the entry in
  transit may give both: the addressee can be any organization of the tree,
  on which the sender needs no right; the server checks only that it is one,
  and keeps it as the directory spells it. Either may be left out.
- **Claiming.** An entry addressed to an organization is claimed (moved out
  of transit, or given another addressee there) only by an administrator who
  writes that organization, or a branch above it. One with no addressee is
  claimed as above. With `core/ldap/enterpriseRules`, moving or renaming the
  addressee, or an organization above it, takes the addressee and the origin
  along, announcing no new hand-over. An addressee that no longer exists is
  judged on the top organization (see [an organization that names nothing](#an-organization-that-names-nothing)).
- **Clearing.** Any move out of transit removes both attributes, and so does
  a hand-over for those it does not give. Neither is written on an entry the
  write does not leave in transit.
- **Reading.** Every administrator still reads the entries in transit. Both
  attributes come back with the entry, and in the listing of the transit
  branch (`GET /api/v1/ldap/organizations/:dn/subnodes`).
- **Telling.** LDAP-Rest sends no mail. Once a hand-over addressed to an
  organization lands, it raises the `onTransitHandOver` hook, which
  [lifecycle events](../integrations/lifecycle-events.md#hand-overs) publish
  as `handedOver`; a consumer of that event tells the organization's
  administrators if it wants to.

`GET /api/v1/authz/scope` names the two attributes in `transitAddress`
(`null` without them), so that a client offers the addressee and the note:
those of whichever loaded authorization plugin keeps them, which are the ones
the moves write. The server refuses to start when two plugins keep them in
different attributes.

#### Finding the addressee

A sender needs no right on the addressee, but finds only the organizations
they read: the administrator of `ou=Sales` alone cannot search for
`ou=Engineering`. To let every sender find it, name where to look:

```bash
--authz-transit-target-base "ou=organization,dc=example,dc=com"   # repeatable
```

Any caller who may put an entry in transit (one writing a branch) may then
search the organizations under those bases by name or path through
[`GET /api/v1/authz/transit-targets?q=…`](authz-scope.md#addressees-of-a-hand-over),
which answers their DN, name and path and nothing else: no other attribute, no
attached entry, no listing. What the caller reads otherwise is unchanged, and
the transit branch is never answered.

It is off by default, and deliberately so: it shows every organization's name
under the bases to every local administrator. A single-company directory names
the top organization; a multi-tenant one (several ministries or customers in
one tree), where an administrator must not learn the other tenants'
organizations, names one base per tenant only if a hand-over across them is
meant, or leaves it off. The server refuses to start with a base outside
`--ldap-top-organization`, within the transit branch, or without
`--authz-transit-target-attribute` and `--authz-transit-note-attribute`, and
without [`core/auth/authzScope`](authz-scope.md), which serves the search. The
scope lists the bases in `transitAddress.targetBases`.

## Rules beyond one organization

### Mail domains

The mail domains an organization's entries may use are those it links in
`twakeDomainLink` and those every organization above it links
(`ldap/enterpriseRules`). Creating or changing an organization only asks for
write on its parent, so the link itself is held to more:

- a domain newly linked to an organization must already be linked by an
  organization above it, up to the top organization;
- a caller holding write on the top organization, or on
  `--authz-global-organization`, links any domain: they are the one giving
  each organization its own. The second matters where the top organization
  is a bare container nobody administers, the administrators of the whole
  directory holding an organization under it;
- a domain the organization already links can be kept, and removing one is
  judged as any other change.

So the administrator of `ou=Sales` can create `ou=Sales-EU` restricted to
Sales' domain, but cannot give it another customer's. The attribute is the
organization schema's `domainLink` role, or
`--enterprise-domain-link-attribute`; with neither, nothing is checked. The
rule belongs to the base of the authorization plugins, so `authzPerBranch`
applies it too, the top organization alone granting there.

`GET /authz/scope` answers `linksAnyDomain: true` to a caller linking any
domain, so that a form offers them every domain and the others only those
the organizations above inherit. Like the rest of the scope, it is the
answer of the plugin describing it (`source`, see `--authz-scope-source`):
where `authzPerBranch` judges the same caller too, it may still refuse the
link, granting it on the top organization only.

### Global branches

What is stored outside the organization tree is reference data: every
administrator reads it, and nobody writes it, since nobody administers its
parent. `--authz-global-branches` names branches held instead by the
administrators of one organization, `--authz-global-organization`, the top
organization by default, and of the organizations above it:

```bash
--authz-global-branches "ou=ppolicies,dc=example,dc=com" \
--authz-global-organization "ou=Headquarters,ou=organization,dc=example,dc=com"
```

They read, write and delete there; any other administrator is refused, even
a search started above the branch leaves its entries out. That is how only
the administrators of the whole directory manage the
[password policies](../ldap/password-policy.md#managing-policies). A global
branch is no branch of theirs in `GET /authz/scope`, so it adds nothing to
the organizations they are offered; `passwordPolicies` there says whether
they may list the policies.

`--authz-global-write-branches` names branches whose writes and deletes are
held the same way, while reading them stays as for the rest of the reference
data: every administrator reads there. Password policies are for the
administrators of the whole directory alone, and are a global branch; the
[mail domains](../integrations/james-mail.md#mail-domains) are read by every
administrator, whose forms offer them, and only added or deleted by those of
the whole directory, so they are a global write branch:

```bash
--authz-global-branches "ou=ppolicies,dc=example,dc=com" \
--authz-global-write-branches "ou=domains,ou=nomenclature,dc=example,dc=com"
```

There, the administrators of `--authz-global-organization` and above add,
change, rename and delete, at any depth, and `GET /authz/scope` offers them
to create the entity whose base it is; any other administrator reads, lists
and searches, and is refused every write with `403`. Taking an entry out of
the branch, by a move or a rename, asks for the delete permission there, as
out of any branch: a local administrator cannot move a
domain into their own organization and delete it from there. Several
branches are separated by `;`.

The administrators of `--authz-global-organization` also give the
organizations their domains: they link any domain, as those of the top
organization do ([Mail domains](#mail-domains)), so that the ones who create
a domain can hand it to an organization, the top organization being a bare
container or not.

`--authz-global-organization` must lie outside the global branches and the
global write branches: nobody would administer it otherwise. A global
branch and a global write branch may not be the same, nor lie one in the
other: the global branch would hide the write branch it holds from the
administrators meant to read it. In either case the server refuses to
start.

### Delegated group membership

A group may delegate membership management to the administrators of other
organizations, so that a group spanning several organizations can be
maintained by each of them without opening the others' members. Off by
default: name the attribute to turn it on.

```bash
--authz-group-admin-attribute twakeGroupAdminOrgLink
```

The attribute is multi-valued and holds organization DNs. The Twake group
schema declares it as `twakeGroupAdminOrgLink` (`groupAdminOrganizations`
role, `referentialIntegrity: remove`), and `twakeGroup` and
`twakeStaticGroup` must allow it (`MAY`).

Let `D` be the organizations a group delegates to, `L` the organization a
member is attached to (its link attribute), and `C` the caller. Then:

- `C` reads the group when they hold a role, whichever it is, on a branch lying
  in one of the `D`.
- `C` reads a member or owner of the group only when it is attached to an
  `L` inside some `D` and `C` writes `L`. A member attached to no
  organization (in transit) is neither read nor managed through the
  delegation. A `member` or `owner` attribute with no readable value is left
  out of the answer, as if the group had none. Both are recognized under any
  name of their types, through the directory schema; an attribute the schema
  does not tell apart from them is left out of the answer. If no usable schema
  was read since the start, that leaves only the attributes the server knows of
  itself (`cn`, `mail`, `uid`, `ou`…) and the link and delegation attributes.
- `C` adds or removes a `member` under the same rule. Nothing else on the
  group changes: not its description, delegation, name, position or
  existence. The delegation grants no creation, rename, move or delete of a
  group.
- The group's own administrators keep the whole group and every right they
  had. A group attached to no organization is already readable by every
  administrator; the delegation only adds the member write there. A member
  that is a group follows the same link rule.

Removing the last real member keeps the group plugin's rule: the placeholder
takes its place, or the request is refused with `409`.

A search whose filter tests `member`, `owner`, or a supertype they inherit
(`distinguishedName`), or an attribute the directory's schema does not tell
apart from them, does not return a delegated group: the directory judged
the full group, and answering from the filtered membership would tell the
caller whether a user of another organization belongs to it. The group stays
in the ordinary listing and can be read directly. If a console search misses
delegated groups, check that its filter names no attribute the directory's
schema lacks.

`GET /api/v1/authz/scope` lists the delegated groups under
`delegatedGroups`, so a client does not duplicate the rule
([scope](authz-scope.md#delegated-groups)).

The delegation is read from the group entry, so a change takes effect at
once; the plugin does not keep a second copy of it.

## The caller

### The identity has to be a `uid`

The plugin resolves `req.user` by searching
`(<ldap_user_main_attribute>=<identity>)` under `--ldap-base`, so it only
works behind an authenticator that publishes what the directory calls a user:

| Authenticator             | `req.user`                       | Resolves here                                                                                     |
| ------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------- |
| `core/auth/token`         | the name given in `--auth-token` | only if that name is a `uid`                                                                      |
| `core/auth/totp`          | the name given in `--auth-totp`  | only if that name is a `uid`                                                                      |
| `core/auth/hmac`          | the service name                 | usually not                                                                                       |
| `core/auth/llng`          | LLNG's `whatToTrace`             | when it traces the `uid`                                                                          |
| `core/auth/saml`          | the NameID                       | only if the NameID is a `uid`; otherwise name the attribute holding it in `--saml-user-attribute` |
| `core/auth/openidconnect` | the OIDC `sub`                   | not by default: see below                                                                         |

OpenID Connect publishes an opaque identifier. Name the claim holding the `uid`
in `--oidc-username-claim`, and set `--authz-identity req.userName` to key the
rules on it ([details](README.md#what-a-rule-is-keyed-on)).

An identity that does not resolve is **refused** (403), and the refusal is
logged with the plugin's name; `--authz-unresolved-user` sets it otherwise
([notes](../../upgrading.md#an-identity-that-does-not-resolve-is-refused)).
An identity naming **several** entries is refused (403) whatever that
option says, and a warning gives the number of entries. A lookup the
directory fails fails the request and is not cached.

Both answers are cached for the plugin's TTL (5 minutes by default), negatives
included, so a mismatch does not turn every request into a directory search.
The TTL cuts both ways: an identity added to the directory after being
refused waits it out, and an administrator whose **own entry is renamed or
moved** keeps resolving to the former DN — where no organization names them,
so their own operations are refused. A rename, a move to the trash or a
delete performed through this server drops what was resolved; a change made
directly in the directory waits out the TTL.

`GET /api/v1/authz/scope` resolves the identity outside that cache, so
during such a window it can describe a scope the hooks no longer grant.

### Account status

When the user schema declares an `accountStatus` attribute, a resolved caller
carrying any value but its `states.enabled` one is refused with `403`, like an
identity that does not resolve; one carrying no status is accepted. A disabled,
no-access or to-delete administrator therefore loses the API even when the
identity provider still lets them sign in, and cannot re-enable themselves
through the console. A write through this server that changes the status drops
the resolved identity at once; a change made directly in the directory waits
for `--authz-linid1-cache-ttl`.

### Permission Caching

What a caller may do is read from the directory once, then kept for
`--authz-linid1-cache-ttl` seconds (300 by default):

- a change of a role attribute, a delete or a rename through this server clears
  it at once, for every caller;
- a role removed directly in the directory, or through another instance, stays
  granted until the TTL ends: lower the TTL where that delay matters, or restart
  the server;
- a role given that way works at once on a branch where the caller held none:
  the directory is read again before a refusal. The caller's listings, and a
  branch where they already held a lesser role, wait for the TTL.

## Troubleshooting

### Problem: Access Denied

The answer is a `403` such as `User hr-admin does not have write permission for
branch ou=IT,ou=organization,dc=example,dc=com`.

1. Look for the organizations naming the account, by its whole DN:

   ```bash
   ldapsearch -x -b "ou=organization,dc=example,dc=com" \
     "(twakeLocalAdminLink=uid=hr-admin,ou=users,dc=example,dc=com)" dn
   ```

2. Compare them with the branch the message gives: it must be one of them, or
   below one.
3. If the account was a reader or a helpdesk there, and was made an
   administrator directly in the directory, wait for
   [the cache](#permission-caching).

`could not be resolved` in the message means that the caller's name matches no
account: see [the caller](#the-identity-has-to-be-a-uid).

### Problem: Cannot Manage User in Different Branch

The account is linked to no organization, or to another one. Read its
`twakeDepartmentLink`, then:

- with no link and a [transit branch](#transit-handing-an-entry-over)
  configured, let the administrator claim it;
- with no link and no transit branch, set the link directly in the directory,
  for nobody may write the account through LDAP-Rest:

  ```ldif
  dn: uid=john,ou=users,dc=example,dc=com
  changetype: modify
  add: twakeDepartmentLink
  twakeDepartmentLink: ou=HR,ou=organization,dc=example,dc=com
  ```

- linked to another organization, have an administrator of both move it, or that
  organization's administrator hand it over through transit.

## See Also

- [Authorization scope](authz-scope.md): what a client learns of the caller's
  rights
- [authzPerBranch](authz-per-branch.md): rights from the configuration
- [Authentication plugins](README.md)
- [Organizations](../ldap/organizations.md), [accounts](../ldap/flat-generic.md)
  and [groups](../ldap/groups.md)
