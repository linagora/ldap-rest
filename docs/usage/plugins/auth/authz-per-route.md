# Route-Level Authorization (`authzPerRoute`)

Restricts access to specific HTTP routes based on the authenticated user's name
(`req.user`), which is set by an auth plugin such as `core/auth/token`.

This plugin complements `authzPerBranch` (LDAP-branch ACL) and `authzDynamic`
(LDAP-backed tokens): whereas those operate at the LDAP-branch level,
`authzPerRoute` works at the HTTP route level and needs no LDAP connection.

## Plugin loading order

`authzPerRoute` MUST run **after** the authentication plugin (so `req.user` is set)
AND **before** any API route plugin (so its Express middleware is registered before
the routes it protects).

When loaded via the CLI plugin loader, plugins not listed in
`src/plugins/priority.json` are loaded in parallel — this can race with API route
registration and result in an authorization bypass. To guarantee correct ordering,
`core/auth/authzPerRoute` is included in the priority list and loads sequentially
after the other auth plugins. If you build a custom loader, ensure equivalent
sequencing.

```bash
--plugin core/auth/token \
--plugin core/auth/authzPerRoute
```

## Configuration

### CLI

```bash
--authz-per-route "full-access:*" \
--authz-per-route "updt-only:POST:/api/v1/ldap/updt" \
--authz-per-route "updt-only:GET:/api/v1/ldap/updt/**"
```

### Environment Variable

```bash
DM_AUTHZ_PER_ROUTES="full-access:*,updt-only:POST:/api/v1/ldap/updt,updt-only:GET:/api/v1/ldap/updt/**"
```

Multiple values are comma-separated. Repeating `--authz-per-route` on the CLI
is equivalent.

## Rule Syntax

Each entry has one of two forms:

| Form                         | Meaning                                                     |
| ---------------------------- | ----------------------------------------------------------- |
| `<user>:*`                   | Full wildcard — allow any method on any path                |
| `<user>:<METHOD>:<pathGlob>` | Allow only the given HTTP method on paths matching the glob |

- `<user>` — the value of `req.user` as set by the auth plugin.
- `<METHOD>` — an HTTP verb (`GET`, `POST`, `PUT`, `DELETE`, `PATCH`, `HEAD`,
  `OPTIONS`) or `*` (any verb).
- `<pathGlob>` — a glob pattern (not a regex). Patterns are implicitly
  anchored start-to-end. Rules:
  - `*` matches any sequence of characters **except** `/` (one path segment).
  - `**` matches any sequence of characters **including** `/` (multiple segments).
  - All other characters are matched literally — regex special characters (`.`, `+`,
    `?`, etc.) have no special meaning.
  - **Allowed characters:** alphanumerics (`a-z`, `A-Z`, `0-9`), `/`, `_`, `-`,
    `.`, `+`, and `*`. Globs containing any other character (e.g. `;`, space,
    `?`) are rejected at startup with a warning and the rule is skipped.

A trailing `/` is ignored, in the request path as in the rule: the server
routes `/api/hello/` as `/api/hello`, so a rule on `/api/hello/**` opens
neither `/api/hello` nor `/api/hello/`. Under `--static-path`, the index of a
directory (`/static/`) needs a rule on the directory itself (`/static`).

A user may have multiple entries; access is granted if **any** rule matches
(logical OR).

### Examples

```bash
# admin token: full access
full-access:*

# read-only token: GET only on exactly /api/hello
reader:GET:/api/hello

# update token: POST on exact path, GET on that path and all sub-paths
updt:POST:/api/v1/ldap/updt
updt:GET:/api/v1/ldap/updt**

# any method on a path and all sub-paths
any-method:*:/api/v1/ldap/users**

# match one level deep only (not /api/v1/ldap/users/uid=bob/sub)
one-level:GET:/api/v1/ldap/users/*
```

### Glob pattern quick reference

| Pattern          | Matches                                               | Does NOT match                      |
| ---------------- | ----------------------------------------------------- | ----------------------------------- |
| `/api/hello`     | `/api/hello`                                          | `/api/hello/sub`                    |
| `/api/hello**`   | `/api/hello`, `/api/hello/sub`, `/api/hello/sub/deep` | `/api/hell`                         |
| `/api/hello/**`  | `/api/hello/sub`, `/api/hello/sub/deep`               | `/api/hello`                        |
| `/api/hello/*`   | `/api/hello/sub`                                      | `/api/hello`, `/api/hello/sub/deep` |
| `/api/hello.bak` | `/api/hello.bak`                                      | `/api/helloXbak` (`.` is literal)   |

## Behavior

| Situation                                             | Result                                                 |
| ----------------------------------------------------- | ------------------------------------------------------ |
| `req.user` is unset (no auth plugin ran)              | Pass through (`next()`) — let upstream auth return 401 |
| User authenticated but has no rules configured        | 403 Forbidden                                          |
| User has at least one matching rule                   | 200 / pass through                                     |
| User has rules but none match the current method+path | 403 Forbidden                                          |
| Authenticated by a plugin outside `authz_for`         | Pass through — another population, judged elsewhere    |

`authz_for` lists the authentication plugins, by instance name, whose
requests the rules are for; unset, they apply to every authenticated
request. See [several authorization
plugins](README.md#several-authorization-plugins).

## Full Example

```bash
DM_AUTH_TOKENS="tok-admin:admin,tok-ro:reader"
DM_AUTHZ_PER_ROUTES="admin:*,reader:GET:/api/v1/ldap/users**,reader:GET:/api/v1/ldap/groups**"

npx ldap-rest \
  --plugin core/auth/token \
  --plugin core/auth/authzPerRoute \
  --plugin core/ldap/users \
  --plugin core/ldap/groups \
  --ldap-url ldap://localhost:389 \
  ...
```

```bash
# admin: any request allowed
curl -H "Authorization: Bearer tok-admin" http://api/v1/ldap/users
curl -H "Authorization: Bearer tok-admin" -X DELETE http://api/v1/ldap/users/uid=bob,ou=users,dc=example,dc=org

# reader: GET allowed
curl -H "Authorization: Bearer tok-ro" http://api/v1/ldap/users   # 200

# reader: write denied
curl -H "Authorization: Bearer tok-ro" -X POST http://api/v1/ldap/users  # 403
```

## SCIM Bulk operations

A SCIM Bulk request (`POST /scim/v2/Bulk`) is one HTTP request that carries many
operations, each with its own method and path. The route check matches the
envelope once — `POST` on the bulk path — so without further care a caller
allowed to post bulk envelopes could carry operations it may not make directly,
for example a `DELETE /Users/<id>` while holding no delete rule.

`authzPerRoute` closes this: the SCIM plugin announces each inner operation and
`authzPerRoute` judges it against the caller's rules exactly as it would a direct
request. An operation the rules refuse answers `403` in that operation's slot of
the Bulk response; the others still run. A caller's rules therefore have to
cover each method and path it is to reach through Bulk, exactly as for direct
requests — an operation no rule matches is already refused:

```bash
# prov may create users and post bulk envelopes, but cannot delete a user —
# not directly, and not through a Bulk envelope either.
DM_AUTHZ_PER_ROUTES="prov:POST:/scim/v2/Users,prov:POST:/scim/v2/Bulk"
```

The paths are the full request paths, scim prefix included, the same ones a
direct SCIM request uses. If `authzPerRoute` is not loaded, Bulk operations are
not route-checked, just as direct requests are not.

## Difference vs. Other Authz Plugins

| Plugin           | Scope                          | Requires LDAP      |
| ---------------- | ------------------------------ | ------------------ |
| `authzPerRoute`  | HTTP method + path             | No                 |
| `authzPerBranch` | LDAP branch read/write/delete  | No (static config) |
| `authzDynamic`   | LDAP branch ACL stored in LDAP | Yes                |
