# Authorization Scope Plugin

Tells a client what the signed-in administrator may actually do, before it
offers them a button that will fail.

In a local-administration model the scope _is_ the interface: a manager
administers a few branches of the tree and nothing else, and an application
that cannot name those branches leaves them guessing. This endpoint answers
both halves — which branches, and which entities can be created — by asking
whichever authorization plugin is in force.

## Configuration

```bash
--plugin core/auth/authzScope
```

It answers through a loaded plugin that carries the `authz` role _and_ can
say who may do what where — one implementing `resolveUser`,
`getAuthorizedBranches` and `getUserPermissions`. Both
[authz-linid1](authz-linid1.md) and [authz-per-branch](authz-per-branch.md)
do, and this endpoint works with either without knowing which.

| CLI                    | Env                     | Default | Description                                                   |
| ---------------------- | ----------------------- | ------- | ------------------------------------------------------------- |
| `--authz-scope-source` | `DM_AUTHZ_SCOPE_SOURCE` |         | The plugin, by instance name, that describes a caller's scope |

### Which plugin answers

The caller is resolved under the name the hooks key on — `req.user`, or
`req.userName` with `--authz-identity req.userName` — so the scope described
is the one enforced.

Only a plugin that judges the caller answers for them: one scoped with
`authz_for` to other authentication plugins is not this caller's model, and
is passed over (see [several authorization
plugins](README.md#several-authorization-plugins)).

When more than one judges the caller — two branch-level plugins combined with
`--authz-combine` — the hooks apply both and this endpoint can describe only
one. `--authz-scope-source` names it. Without it, the first loaded answers,
and for plugins outside the priority list that is import order, which nobody
chose: the server says so at startup, and the answer lists every plugin
judging the caller under `sources`, the one it comes from under `source`. A
name that is not a loaded plugin able to describe a scope is refused at
startup.

### When nothing can describe the scope

[authz-per-route](authz-per-route.md) gates URLs and
[authz-dynamic](authz-dynamic.md) reads a token: both carry the `authz` role,
neither resolves a user or a branch. When they judge the caller and no
branch-level plugin does, no model can say what the caller may do, and the
answer says that rather than guessing:

```json
{
  "user": "alice",
  "unrestricted": false,
  "described": false,
  "source": null,
  "sources": ["authzPerRoute"],
  "branches": [],
  "entities": []
}
```

This endpoint used to answer `unrestricted: true` with `create: true` on
every entity there — an authorization judgement handed to a client that acts
on it, while the route or the token refused. A client that reads an entity
missing from `entities` as not creatable offers nothing.

## Endpoint

```
GET /api/v1/authz/scope
```

```json
{
  "user": "uid=alice,ou=users,dc=example,dc=com",
  "unrestricted": false,
  "described": true,
  "source": "authzLinid1",
  "sources": ["authzLinid1"],
  "branches": [
    {
      "dn": "ou=Sales,ou=organization,dc=example,dc=com",
      "name": "Sales",
      "path": "Acme / Sales",
      "read": true,
      "write": true,
      "delete": true
    }
  ],
  "delegatedGroups": [
    {
      "dn": "cn=all-staff,ou=groups,dc=example,dc=com",
      "manageMembers": true
    }
  ],
  "entities": [
    { "name": "users", "base": "ou=users,dc=example,dc=com", "create": true },
    { "name": "groups", "base": "ou=groups,dc=example,dc=com", "create": true },
    {
      "name": "organizations",
      "base": "ou=organization,dc=example,dc=com",
      "create": false
    }
  ]
}
```

### Delegated groups

`delegatedGroups` lists the groups the caller reads, and whose members of
their own organizations they may add or remove, through
[`--authz-group-admin-attribute`](authz-linid1.md#delegated-group-membership).
It is absent when that option is off or the caller has none. A client that
does not know the field keeps working.

`name` and `path` come from the branch entry itself, so an interface can show
the scope in the directory's own words rather than as a raw DN.

`create` answers "may I add one of these?", on the rule the add hook enforces.
An entry that can carry the organization link (its schema declares the
configured link attribute) is scoped by the organization it is attached to, so
the answer is yes as soon as the caller may write in a branch they administer.
One that cannot — a position, a nomenclature row — is checked against the
branch it lands in, so the answer is whether the caller may write there.
Organizations are the other exception, since they live in the tree itself and
need write permission on the node they hang from — the top of the tree, which
is where a new organization goes when the client names no parent. A local administrator of one branch therefore reads
`create: false` for organizations, and creates sub-organizations under their own
node by naming it as `parentDn`.

With no authorization plugin judging the caller the server grants
everything, and the answer says so:

```json
{
  "user": "alice",
  "unrestricted": true,
  "described": true,
  "source": null,
  "sources": [],
  "branches": [],
  "entities": [
    { "name": "users", "base": "ou=users,dc=example,dc=com", "create": true }
  ]
}
```

### Addressees of a hand-over

```
GET /api/v1/authz/transit-targets?q=eng
```

```json
{
  "organizations": [
    {
      "dn": "ou=Engineering,ou=organization,dc=example,dc=com",
      "name": "Engineering",
      "path": "Acme / Engineering"
    }
  ],
  "truncated": false
}
```

A hand-over to transit may name any organization as its addressee
(`transitTarget`), but a local administrator only finds the organizations
they read. With
[`--authz-transit-target-base`](authz-linid1.md#finding-the-addressee) set,
this route searches the organizations under those bases whose name or path
contains `q`, for any caller who may put an entry in transit (one holding
write on a branch), and answers their DN, name and path only. The transit
branch is left out. At most `ldap_organization_max_subnodes` (50)
organizations come back, sorted by path; `truncated: true` says more matched.

Without a base the route answers `404`, and a caller who may hand nothing over
gets `403`. The scope's `transitAddress.targetBases` lists the bases (empty
when off), so a client knows whether to offer this search and where it looks.

### Who holds a role on the organizations

```
GET /api/v1/authz/delegations?base=<dn>     # every organization of a subtree naming a role holder
GET /api/v1/authz/delegations?entry=<dn>    # the organizations from an entry's own up to the top
GET /api/v1/authz/delegations?account=<dn>  # the organizations naming an account
```

```json
{
  "organizations": [
    {
      "dn": "ou=France,ou=Sales,ou=organization,dc=example,dc=com",
      "name": "France",
      "path": "Sales / France",
      "admins": ["uid=alice,ou=users,dc=example,dc=com"],
      "helpdesk": [],
      "readers": ["uid=carol,ou=users,dc=example,dc=com"]
    }
  ],
  "groups": [
    {
      "dn": "cn=all-staff,ou=groups,dc=example,dc=com",
      "organizations": ["ou=Sales,ou=organization,dc=example,dc=com"]
    }
  ],
  "truncated": false
}
```

"Who administers what", in one request instead of one per organization. With
[authz-linid1](authz-linid1.md#helpdesk-and-reader-roles), it lists the
organizations naming an administrator, a helpdesk or a reader
(`--authz-local-admin-attribute`, `--authz-helpdesk-attribute`,
`--authz-reader-attribute`), and the groups delegating the management of
their members ([`--authz-group-admin-attribute`](authz-linid1.md#delegated-group-membership)).

Everything is read **as the caller**, through their own read filter: the
answer holds nothing they could not read one organization or group at a time.
Anyone holding a branch may call it (administrators, helpdesk, readers); a
caller holding none gets `403`.

Give at most one of:

| Parameter | Organizations                                                                    | Groups                                                    |
| --------- | -------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `base`    | those of the subtree naming a role holder (the top organization when none given) | delegating to an organization of the subtree, or above it |
| `entry`   | from the entry's own (itself, or its organization link) up to the top            | delegating to an organization of that chain               |
| `account` | those naming the account                                                         | delegating to one of them, or to an organization above it |

- `base` filters: a subtree the caller does not read, or that does not exist,
  answers empty lists alike, so the answer does not tell which DNs exist.
- The role lists give the attribute values as stored (DNs). A client reads
  the accounts' names itself, with
  [`ids=`](../ldap/flat-generic.md#reading-several-entries-by-identifier).
- An organization lists every holder of its roles, whatever the mode.
- With `entry`, organizations come in chain order, the entry's own first:
  - `effective` gives each holder once, in the strongest role held along the
    chain, as the scope rules it;
  - `enclosing: true` says the chain goes on above what the caller reads,
    without naming those organizations.
- Otherwise organizations come sorted by path, and groups by DN.
- At most `limit` organizations and `limit` groups are answered (default 100,
  at most 1000). `truncated` says more matched, or that the directory's size
  limit ended the read.

The route answers `404` when no loaded authorization plugin names role holders
(only `authzLinid1` does), or when the entry is not found or not read by the
caller; `400` for more than one mode or a
malformed DN.

## Errors

| Status | When                                                                                        |
| ------ | ------------------------------------------------------------------------------------------- |
| `401`  | No authenticated user while any authorization plugin is loaded, or a user it cannot resolve |

An anonymous caller is refused as soon as anything authorizes: every
authorization plugin skips a request without an identity, so nothing would
judge them and the answer would be `unrestricted: true` — more than an
identified caller of the same server is told. A server loading no
authorization plugin at all answers `unrestricted` to anyone, anonymous
included, which is what it does.

An identity that names **several** entries — the same `uid` in two branches of
a directory without the `unique` overlay, which `authzLinid1` refuses with
`AmbiguousIdentityError` — is answered `403`, not `401`: the caller cannot be
told apart from the homonym, so no scope can be described for them.

## See also

- [authz-linid1](authz-linid1.md) — the local-administrator model this serves
- [authz-per-branch](authz-per-branch.md) — static per-branch permissions
