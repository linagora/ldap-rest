# Authorization Plugin: authzLinid1

LDAP-based authorization plugin that grants permissions based on the `twakeLocalAdminLink` attribute in organizational units.

## Overview

The `authzLinid1` plugin provides dynamic, LDAP-driven access control by reading permissions directly from LDAP organizational units. It supports:

- **LDAP-based permissions** - No configuration files needed, permissions stored in LDAP
- **Organization-centric** - Users listed in `twakeLocalAdminLink` manage the organization
- **Full CRUD rights** - Local admins get read, write, and delete permissions
- **Sub-branch inheritance** - Permissions apply recursively to sub-branches
- **Cross-branch access** - Users/groups can be managed if their `twakeDepartmentLink` points to an authorized organization
- **Delegated group membership** - A group can let other organizations' administrators manage their own members ([details](#delegated-group-membership))
- **Permission caching** - Configurable TTL reduces LDAP queries (default: 5 minutes)

## How It Works

### twakeLocalAdminLink Attribute

Organizations in LDAP can have a `twakeLocalAdminLink` attribute listing user DNs who manage that organization:

```ldif
dn: ou=HR,ou=organization,dc=example,dc=com
objectClass: organizationalUnit
ou: HR
twakeLocalAdminLink: uid=hr-admin,ou=users,dc=example,dc=com
twakeLocalAdminLink: uid=hr-manager,ou=users,dc=example,dc=com
```

Users listed in `twakeLocalAdminLink` automatically get full permissions (read, write, delete) for:

- The organization itself (`ou=HR,ou=organization,dc=example,dc=com`)
- All sub-organizations (`ou=Payroll,ou=HR,ou=organization,dc=example,dc=com`)
- All users/groups with `twakeDepartmentLink` pointing to this organization

### Cross-Branch Access

Users and groups can exist in different LDAP branches but belong to specific organizations via `twakeDepartmentLink`:

```ldif
# User in global users branch
dn: uid=john,ou=users,dc=example,dc=com
objectClass: twakeAccount
uid: john
cn: John Doe
twakeDepartmentLink: ou=HR,ou=organization,dc=example,dc=com
```

The HR admin (listed in `ou=HR`'s `twakeLocalAdminLink`) can manage John even though he's in `ou=users` because his `twakeDepartmentLink` points to the HR organization.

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
  of their branches: see [getOrganisationTop Hook](#getorganisationtop-hook).
- Entries attached to nothing — a nomenclature value, a group or an account
  with no `twakeDepartmentLink` — are readable by every administrator:
  reference data. Writes to them are judged on their parent. The transit
  branch's own entry stays readable too: the console opens its card from the
  scope banner.
- A caller named in no `twakeLocalAdminLink` is refused every read (`403`)
  but the top organization's own entry, which `organizations/top` answers.

### Transit: handing an entry over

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
- Any other change to an entry in transit, not claiming it (attributes,
  password, status, deletion), is judged as before: on the transit branch
  for an entry attached to it, on its parent branch for one attached to
  nothing.

`GET /api/v1/authz/scope` returns the transit branch as `transit` (`null`
when there is none), so that a client can offer these moves. A group attached
to the transit branch follows the same rules through
`POST /api/v1/ldap/groups/:cn/move`; that endpoint does not move a group
attached to no organization.

#### Where an entry comes from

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

#### Handing an entry over to an organization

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

##### Finding the addressee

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
member is attached to (its link attribute), and `C` the caller's written
branches. Then:

- `C` reads the group when a branch of `C` lies in one of the `D`.
- `C` reads a member or owner of the group only when it is attached to an
  `L` inside some `D` and `C` writes `L`. A member attached to no
  organization (in transit) is neither read nor managed through the
  delegation. A `member` or `owner` attribute with no readable value is left
  out of the answer, as if the group had none.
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
(`distinguishedName`) does not return a delegated group: the directory judged
the full group, and answering from the filtered membership would tell the
caller whether a user of another organization belongs to it. The group stays
in the ordinary listing and can be read directly.

`GET /api/v1/authz/scope` lists the delegated groups under
`delegatedGroups`, so a client does not duplicate the rule
([scope](authz-scope.md#delegated-groups)).

The delegation is read from the group entry, so a change takes effect at
once; the plugin does not keep a second copy of it.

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
on the organization object class, as `distinguishedName` links. The stock
Twake organization schema does not declare them; amend the directory schema
first (see
[`twake-role-links-schema-amendment.ldif`](../../../client-development/examples/ldif/twake-role-links-schema-amendment.ldif)).
Until both options name a defined attribute, the links store nothing and grant
nothing.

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
See [inheritance](#permission-inheritance).

`GET /api/v1/authz/scope` reports each branch's `role` (`admin`, `helpdesk`
or `reader`) and its permissions, so a client offers only what the role
allows ([scope](authz-scope.md)). The roles are read from the organization,
so removing an account from the attribute revokes its rights at the next
token, and deleting the account removes it from the attribute as from the
local administrators.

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

## Configuration

No configuration file needed - permissions are read from LDAP. Simply load the plugin:

```bash
--plugin core/auth/authzLinid1
```

**Optional Cache Configuration:**

The plugin caches permissions for 5 minutes by default:

```bash
--authz-linid1-cache-ttl 60
```

A write through this server that touches the admin attribute clears the
cache at once, so a revocation does not wait for the TTL. A change made
directly in the directory waits for it. With several instances, a write
clears the cache of the instance that served it; another instance's cache
waits for the TTL, like a change made directly in the directory.

### The identity has to be a `uid`

The plugin resolves `req.user` by searching
`(<ldap_user_main_attribute>=<identity>)` under `--ldap-base`, so it only
works behind an authenticator that publishes what the directory calls a user:

| Authenticator             | `req.user`                       | Resolves here                          |
| ------------------------- | -------------------------------- | -------------------------------------- |
| `core/auth/token`         | the name given in `--auth-token` | only if that name is a `uid`           |
| `core/auth/totp`          | the name given in `--auth-totp`  | only if that name is a `uid`           |
| `core/auth/hmac`          | the service name                 | usually not                            |
| `core/auth/llng`          | LLNG's `whatToTrace`             | when it traces the `uid`               |
| `core/auth/openidconnect` | the OIDC `sub`                   | **no** — an opaque provider identifier |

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

When the user schema declares an `accountStatus` attribute, the resolved
caller must carry its `states.enabled` value; any other value is refused with
`403`, like an identity that does not resolve. A disabled, no-access or
to-delete administrator therefore loses the API even when the identity
provider still lets them sign in, and cannot re-enable themselves through the
console. A write through this server that changes the status drops the
resolved identity at once; a change made directly in the directory waits for
`--authz-linid1-cache-ttl`.

## Permission Resolution

For each LDAP operation, the plugin:

1. **Resolves user DN** - Converts username to LDAP DN
2. **Searches for permissions** - Finds all organizations where user is in `twakeLocalAdminLink`
3. **Caches results** - Stores permissions for the configured TTL (5 minutes by default)
4. **Checks branch access** - Verifies if requested branch matches authorized organizations
5. **Checks link attributes** - For entries with `twakeDepartmentLink`, checks if link points to authorized org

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

### Permission Inheritance

Permissions apply to the organization and all descendants:

```
ou=organization,dc=example,dc=com
├── ou=Main Unit [admin1 has twakeLocalAdminLink here]
│   ├── ou=Sub Unit 1 [admin1 can access]
│   │   └── ou=Department1 [admin1 can access]
│   └── ou=Sub Unit 2 [admin1 can access]
└── ou=Private [admin1 cannot access]
```

### Cross-Branch Examples

**Scenario 1: User in authorized branch**

```
Organization: ou=HR,ou=organization,dc=example,dc=com
              twakeLocalAdminLink: uid=admin,ou=users,dc=example,dc=com

User: uid=john,ou=users,ou=HR,ou=organization,dc=example,dc=com

Result: admin can manage john (user is in HR branch)
```

**Scenario 2: User with department link**

```
Organization: ou=HR,ou=organization,dc=example,dc=com
              twakeLocalAdminLink: uid=admin,ou=users,dc=example,dc=com

User: uid=john,ou=users,dc=example,dc=com
      twakeDepartmentLink: ou=HR,ou=organization,dc=example,dc=com

Result: admin can manage john (twakeDepartmentLink points to HR)
```

**Scenario 3: User without link in wrong branch**

```
Organization: ou=HR,ou=organization,dc=example,dc=com
              twakeLocalAdminLink: uid=admin,ou=users,dc=example,dc=com

User: uid=john,ou=users,dc=example,dc=com
      (no twakeDepartmentLink)

Result: admin cannot manage john (not in HR branch, no link)
```

## Hooks

### ldapaddrequest Hook

Intercepts all LDAP add operations:

1. Checks if request has authenticated user
2. Resolves user's DN from username
3. Determines which branch to check:
   - If entry has `twakeDepartmentLink`, use that organization
   - Otherwise, use parent DN of the entry being added
4. Verifies user has write permission for that branch
5. Throws error if access denied

**Special allowances:**

- Unauthenticated requests pass through (for internal operations)

### ldapsearchrequest Hook

Intercepts all LDAP search operations:

1. Checks if request has authenticated user
2. Resolves user's DN from username
3. Allows base scope searches on top organization (for navigation)
4. Allows searches for `twakeLocalAdminLink` (for permission refresh)
5. Refuses a caller who administers no branch; lets the others search, and
   drops from the answer the entries attached outside their branches
   (`ldapsearchfilter`)

**Special allowances:**

- Base scope on `ldap_top_organization` (e.g., for getOrganisationTop API)
- Filters containing `twakeLocalAdminLink` (permission refresh queries)

### getOrganisationTop Hook

Modifies the organization tree API:

1. Returns organizations where user is local admin
2. Replaces default top organization with authorized branches
3. Enables UI to show only manageable organizations

**Behavior:**

- If user manages multiple orgs, returns the first one
- If user manages one org, returns that org
- If user manages no orgs, returns default top organization

## API Integration

### Organization Tree API

The plugin automatically filters the organization tree API:

**Global admin (manages top organization):**

```
GET /api/v1/ldap/organizations/top
Authorization: Bearer <token>

Response:
{
  "dn": "ou=organization,dc=example,dc=com",
  "ou": "organization"
}
```

**Local admin (manages specific organization):**

```
GET /api/v1/ldap/organizations/top
Authorization: Bearer <token>

Response:
{
  "dn": "ou=HR,ou=organization,dc=example,dc=com",
  "ou": "HR"
}
```

### Add User Example

**Success - User with department link to authorized org:**

```
POST /api/v1/users
Authorization: Bearer <hr-admin-token>

{
  "uid": "newuser",
  "cn": "New User",
  "twakeDepartmentLink": ["ou=HR,ou=organization,dc=example,dc=com"]
}

Response: 201 Created
```

**Failure - User with link to unauthorized org:**

```
POST /api/v1/users
Authorization: Bearer <hr-admin-token>

{
  "uid": "newuser",
  "cn": "New User",
  "twakeDepartmentLink": ["ou=IT,ou=organization,dc=example,dc=com"]
}

Response: 403 Forbidden
{
  "error": "User hr-admin does not have write permission for branch ou=IT,ou=organization,dc=example,dc=com"
}
```

## Performance

### Permission Caching

Permissions are cached to reduce LDAP queries:

- **Cache TTL**: 5 minutes by default (`--authz-linid1-cache-ttl`)
- **Per-user cache**: Each user's permissions cached separately
- **Automatic refresh**: Cache expires after TTL
- **On-demand refresh**: New permissions fetched on cache miss

**Cache structure:**

```javascript
{
  "uid=admin,ou=users,dc=example,dc=com": {
    branches: Map([
      ["ou=HR,ou=organization,dc=example,dc=com", {read: true, write: true, delete: true}],
      ["ou=Finance,ou=organization,dc=example,dc=com", {read: true, write: true, delete: true}]
    ]),
    timestamp: 1696512000000
  }
}
```

### LDAP Query Optimization

The plugin minimizes LDAP queries:

1. **User DN resolution** - Cached implicitly by permission cache
2. **Permission search** - Single query for all organizations with user in `twakeLocalAdminLink`
3. **No recursive searches** - Uses DN suffix matching for sub-branch checks

**Typical query pattern:**

```
User makes request → Check cache → (if expired) Search LDAP once → Cache for 5 min
```

## LDAP Schema Requirements

### Required Attributes

**Organizations:**

- `twakeLocalAdminLink` (multi-valued) - DNs of local administrators

**Users/Groups:**

- `twakeDepartmentLink` (single-valued) - DN of parent organization

**Groups, when `--authz-group-admin-attribute` is set:**

- `twakeGroupAdminOrgLink` (multi-valued) - DNs of the organizations whose
  administrators manage their own members
  ([delegated group membership](#delegated-group-membership)). The directory's
  `twakeGroup` and `twakeStaticGroup` object classes must allow it.

**Organizations, when `--authz-helpdesk-attribute` or
`--authz-reader-attribute` is set:**

- `twakeHelpdeskLink` / `twakeReaderLink` (multi-valued) - DNs of the accounts
  holding the helpdesk and reader roles on the organization
  ([helpdesk and reader roles](#helpdesk-and-reader-roles)). The directory's
  `twakeDepartment` object class must allow the attribute named, and the Twake
  organization schema declares both (`helpdesk` and `readers` roles,
  `referentialIntegrity: remove`).

### Example Schema

```ldif
# Organization with local admins
dn: ou=HR,ou=organization,dc=example,dc=com
objectClass: organizationalUnit
objectClass: twakeOrganization
ou: HR
twakeLocalAdminLink: uid=hr-admin,ou=users,dc=example,dc=com
twakeLocalAdminLink: uid=hr-manager,ou=users,dc=example,dc=com

# User with department link
dn: uid=employee1,ou=users,dc=example,dc=com
objectClass: inetOrgPerson
objectClass: twakeAccount
uid: employee1
cn: Employee One
twakeDepartmentLink: ou=HR,ou=organization,dc=example,dc=com

# Group with department link
dn: cn=hr-staff,ou=groups,dc=example,dc=com
objectClass: groupOfNames
objectClass: twakeGroup
cn: hr-staff
twakeDepartmentLink: ou=HR,ou=organization,dc=example,dc=com
member: uid=employee1,ou=users,dc=example,dc=com
```

## Security Considerations

### LDAP-Driven Security

- **Centralized control** - All permissions in LDAP, no config files to sync
- **Audit trail** - LDAP modifications can be logged/audited
- **Consistency** - Single source of truth for permissions
- **Real-time updates** - A write through this server takes effect at once; a change made directly in the directory waits for the cache TTL

### Permission Model

- **Local admins get full access** - Read, write, and delete
- **No granular permissions** - Cannot grant read-only local admin
- **Inheritance always applies** - Cannot restrict sub-branches
- **Cross-branch by design** - Department links intentionally allow cross-branch access

### Authentication Required

This plugin only handles **authorization**. Combine with an authentication plugin:

```bash
--plugin core/auth/token \
--plugin core/auth/authzLinid1 \
--auth-token "secret-token"
```

### Cache Security

- **Cache delays permission revocation** - Up to the TTL after removing user from `twakeLocalAdminLink` directly in the directory; a write through this server clears it at once
- **Cache per user** - A write touching the admin attribute clears every cached entry, since the hook does not resolve which users it affects
- **No cache persistence** - Cache cleared on server restart

## Troubleshooting

### Problem: Access Denied

**Symptoms:**

```json
{
  "error": "User jdoe does not have write permission for branch ou=HR,ou=organization,dc=example,dc=com"
}
```

**Solutions:**

1. Verify user is in organization's `twakeLocalAdminLink`:

   ```bash
   ldapsearch -x -b "ou=organization,dc=example,dc=com" "(twakeLocalAdminLink=uid=jdoe,*)"
   ```

2. Check user DN matches exactly (spaces, case, order)

3. Wait up to the cache TTL after adding the user directly in the directory

4. Check user is authenticated (verify `req.user` is set)

### Problem: Cannot Manage User in Different Branch

**Symptoms:**
User exists in `ou=users,dc=example,dc=com` but local admin cannot manage them.

**Solutions:**

1. Add `twakeDepartmentLink` to user:

   ```ldif
   dn: uid=user,ou=users,dc=example,dc=com
   changetype: modify
   add: twakeDepartmentLink
   twakeDepartmentLink: ou=HR,ou=organization,dc=example,dc=com
   ```

2. Or let the local admin claim it: an account with no `twakeDepartmentLink`
   is in transit, see [Transit](#transit-handing-an-entry-over).

3. Or move user to organization branch:
   ```
   From: uid=user,ou=users,dc=example,dc=com
   To:   uid=user,ou=users,ou=HR,ou=organization,dc=example,dc=com
   ```

### Problem: Permissions Not Updating

**Symptoms:**
Added user to `twakeLocalAdminLink` but they still get access denied.

**Solutions:**

1. Wait up to the cache TTL, or empty the cache with a write through this server
2. Restart server to clear all caches immediately
3. Verify LDAP modification succeeded:
   ```bash
   ldapsearch -x -b "ou=HR,ou=organization,dc=example,dc=com" "(objectClass=*)" twakeLocalAdminLink
   ```

### Problem: User Not Found

**Symptoms:**

```
User jdoe not found in LDAP
```

**Solutions:**

1. Verify user exists in LDAP:

   ```bash
   ldapsearch -x -b "dc=example,dc=com" "(uid=jdoe)"
   ```

2. Check `ldap_user_main_attribute` configuration (default: `uid`)

3. Verify authentication plugin sets `req.user` correctly

## Integration Examples

### With Token Authentication

```bash
--plugin core/auth/token \
--plugin core/auth/authzLinid1 \
--auth-token "admin-token" \
--ldap-top-organization "ou=organization,dc=example,dc=com"
```

### With OpenID Connect

```bash
--plugin core/auth/openidconnect \
--plugin core/auth/authzLinid1 \
--oidc-server "https://auth.example.com" \
--oidc-client-id "ldap-rest" \
--oidc-client-secret "secret" \
--oidc-session-secret "a-session-key-of-32-characters-min" \
--base-url "https://api.example.com" \
--ldap-top-organization "ou=organization,dc=example,dc=com"
```

### With LemonLDAP::NG

```bash
--plugin core/auth/llng \
--plugin core/auth/authzLinid1 \
--llng-ini /etc/lemonldap-ng/lemonldap-ng.ini \
--ldap-top-organization "ou=organization,dc=example,dc=com"
```

## Comparison with authzPerBranch

| Feature           | authzLinid1                        | authzPerBranch                   |
| ----------------- | ---------------------------------- | -------------------------------- |
| Configuration     | LDAP-based                         | Config file/env                  |
| Permission source | `twakeLocalAdminLink` attribute    | JSON configuration               |
| Granularity       | Organization-level                 | Per-branch, per-user/group       |
| Read-only access  | No (always full access)            | Yes (separate read/write/delete) |
| Cross-branch      | Yes (via `twakeDepartmentLink`)    | Yes (if configured)              |
| Dynamic updates   | Yes (via LDAP)                     | No (requires restart)            |
| Cache             | 5 min (`--authz-linid1-cache-ttl`) | `--authz-per-branch-cache-ttl`   |
| Use case          | Organization-based delegated admin | Fine-grained access control      |

**When to use authzLinid1:**

- Organizations manage themselves
- LDAP is source of truth
- Full admin access is acceptable
- Department-based delegation

**When to use authzPerBranch:**

- Need read-only access
- Complex permission matrix
- Config-driven permissions
- Different rights per branch

## See Also

- [authzPerBranch Plugin](authzPerBranch.md) - Configuration-based authorization
- [Authentication Plugins](authentication.md) - Setup authentication
- [LDAP Organizations](ldapOrganizations.md) - Organization tree management
- [LDAP Users](ldapFlatGeneric.md) - User management
- [LDAP Groups](ldapGroups.md) - Group management
