# authzDynamic — LDAP-backed tokens + per-branch authorization

The `authzDynamic` plugin combines **bearer-token authentication** and
**per-branch authorization** in a single plugin, sourced entirely from a
dedicated LDAP branch. Adding, rotating, or revoking a token — or changing its
ACL — is a matter of writing to LDAP: no process restart, no config file.

This is the recommended building block for multi-tenant deployments where
each SCIM client (or REST API consumer) is scoped to its own subtree.

## How it works

1. The plugin loads all entries under `--authz-dynamic-base` and caches them.
2. On every incoming request, it reads `Authorization: Bearer <token>` and
   verifies the token against the `userPassword` hash of each cached entry
   (timing-safe comparison).
3. On a match, the plugin sets `req.user` to the tenant name and records the
   token's ACL in an `AsyncLocalStorage` context.
4. Downstream LDAP operations (via `ldapActions.search / add / modify / delete / rename`) trigger authz hooks that read the active token from the async context and throw if the requested DN is outside the allowed branches.
5. The cache refreshes on a TTL (default 60 s) or on demand via a protected
   reload endpoint.

## Configuration

```bash
node lib/bin/index.js \
  --ldap-url ldap://ldap.internal \
  --ldap-base dc=example,dc=com \
  --ldap-dn cn=admin,dc=example,dc=com --ldap-pwd '***' \
  \
  --plugin core/auth/authzDynamic \
  --authz-dynamic-base ou=authz-tokens,dc=example,dc=com \
  --authz-dynamic-cache-ttl 60 \
  --authz-dynamic-reload-endpoint
```

### CLI / environment

| Argument                           | Environment                         | Default        | Purpose                                                                                      |
| ---------------------------------- | ----------------------------------- | -------------- | -------------------------------------------------------------------------------------------- |
| `--authz-dynamic-base`             | `DM_AUTHZ_DYNAMIC_BASE`             | — (required)   | LDAP branch that contains the token entries                                                  |
| `--authz-dynamic-cache-ttl`        | `DM_AUTHZ_DYNAMIC_CACHE_TTL`        | `60`           | Cache refresh interval in seconds                                                            |
| `--authz-dynamic-token-attribute`  | `DM_AUTHZ_DYNAMIC_TOKEN_ATTRIBUTE`  | `userPassword` | Attribute holding the hashed bearer token                                                    |
| `--authz-dynamic-config-attribute` | `DM_AUTHZ_DYNAMIC_CONFIG_ATTRIBUTE` | `description`  | Attribute holding the JSON ACL document                                                      |
| `--authz-dynamic-tenant-attribute` | `DM_AUTHZ_DYNAMIC_TENANT_ATTRIBUTE` | `cn`           | Attribute from which `req.user` is read                                                      |
| `--authz-dynamic-reload-endpoint`  | `DM_AUTHZ_DYNAMIC_RELOAD_ENDPOINT`  | `false`        | Register `POST /api/v1/authz-dynamic/reload` for manual cache refresh                        |
| `--authz-dynamic-bypass`           | `DM_AUTHZ_DYNAMIC_BYPASS`           | _(empty)_      | Who may reach the directory without one of these tokens (see below)                          |
| `--authz-dynamic-token-admin`      | `DM_AUTHZ_DYNAMIC_TOKEN_ADMINS`     | _(empty)_      | Identities allowed to issue and revoke tokens (see [Token API](#token-api))                  |
| `--authz-dynamic-tenant-branch`    | `DM_AUTHZ_DYNAMIC_TENANT_BRANCHES`  | _(empty)_      | Branches an issued token is scoped to, `{tenant}` replaced; `;`-separated in the plural form |

### Loading this plugin beside another authenticator

The dispatcher runs every authentication plugin claiming a request's path,
so a request can arrive here already identified by another one. Until 0.9.0
this plugin stepped aside whenever that happened, and the token ACLs were
then applied to nothing: with `core/auth/token` loaded beside it, a static
token reached the whole directory as an unscoped administrator — or was
refused for lacking a dynamic token, depending on which plugin had been
registered first.

The ACLs now apply to whatever token the request carries, whoever else
identified it, and anything allowed past them without a token is named:

| `--authz-dynamic-bypass` | Effect                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| _(empty, the default)_   | Nobody. A request must carry one of these tokens                                                    |
| `any-authenticated`      | Anything another plugin authenticated — the behaviour before 0.9.0                                  |
| `trusted-proxy`          | A request from a trusted proxy **that named a caller** (`req.trustedProxy` and `req.proxyAuthUser`) |
| any other value          | The identity another authenticator publishes in `req.user`, e.g. a name from `--auth-token`         |

Values combine: `--authz-dynamic-bypass trusted-proxy --authz-dynamic-bypass ops-admin`.

`trusted-proxy` requires the proxy to have named someone. `trustedProxy`
marks the _address_ it trusts and fills `proxyAuthUser` only when the
request carried the authentication header it expects, so accepting the mark
alone would hand the whole directory to every host of the `--trusted-proxy`
range — `10.0.0.0/8` being all of it.

A bypassed request carries **no** token, so no ACL is enforced on it — that
is what a bypass is. Each one is logged at `info` with the reason that let it
through, and a configuration loading this plugin beside another
authenticator says so once at startup.

The answer no longer depends on registration order: when the bypass names an
identity another plugin has not published yet, the verdict waits until every
authenticator has run.

### `trusted-proxy` and other sites

A reverse proxy usually names a browser's user from an SSO cookie or HTTP
Basic, which the browser sends whichever page asks. So the proxy's word does
not count for a request other than `GET`, `HEAD` or `OPTIONS` that the browser
reports as coming from another origin than `--base-url`'s or those of
`--auth-trusted-origin`, as for the
[cookie plugins](README.md#cookie-sessions-and-other-sites). Such a request
can still pass on a token's ACLs or on another bypass entry; otherwise it is
refused (`403`) and a warning is logged, though it still reaches an
authenticator registered later that answers its own route.

A console served from another origin than ldap-rest must be listed in
`--auth-trusted-origin`. Browsers that do not send `Sec-Fetch-Site` (before
Safari 16.4 or Firefox 90), and current ones for a page reached over plain
`http://` (other than `localhost`), need `--base-url`, or that list, even for a
console served by ldap-rest. A script or a server sends none of these headers
and is served as before. With this bypass, a `--base-url` that is not a URL, or
a `--auth-trusted-origin` that is not an origin, stops the server at startup.
The origins are read at startup: a changed value needs a restart.

## Token entry shape

Each token is a plain LDAP entry under `--authz-dynamic-base`. Minimal
requirements: `cn` (token identifier), `userPassword` (the hashed secret),
and a JSON ACL document in `description` (by default — override via
`--authz-dynamic-config-attribute`).

```ldif
dn: cn=acme,ou=authz-tokens,dc=example,dc=com
objectClass: top
objectClass: inetOrgPerson
cn: acme
sn: acme
userPassword: {SSHA}eFt2wP4ykczHzV9pzE3CH3k1t9M=
description: {
 "tenant": "acme",
 "bases": [
  { "dn": "ou=users,ou=acme,dc=example,dc=com",  "read": true, "write": true, "delete": true },
  { "dn": "ou=groups,ou=acme,dc=example,dc=com", "read": true, "write": true, "delete": true }
 ]
}
```

### ACL JSON

```json
{
  "tenant": "acme",
  "bases": [
    { "dn": "<branch DN>", "read": true, "write": true, "delete": true }
  ]
}
```

- **Sub-branch matching**: a permission on `ou=acme,dc=example,dc=com`
  automatically covers `ou=users,ou=acme,…` and any sub-branch. Branches and
  target DNs are compared RDN by RDN, so case, spacing, escapes, `;`
  separators and attribute-type spellings (`ou`, `2.5.4.11`, `OID.2.5.4.11`)
  do not matter; an escaped comma is part of a value, never a separator.
- Only the JSON boolean `true` grants a permission. An absent flag, or one
  written as anything else (a string such as `"false"` or `"true"`, a
  number), is `false`; a non-boolean flag is logged as a warning.
- `tenant` is optional; if omitted, `req.user` falls back to the value of the
  configured `tenantAttribute` (default `cn`).

### Supported userPassword schemes

Handled by a constant-time verifier (`authzDynamicHash.ts`):

| Scheme                                | Notes                                                |
| ------------------------------------- | ---------------------------------------------------- |
| `{SSHA}`                              | salted SHA-1 — OpenLDAP default, recommended minimum |
| `{SHA}`                               | unsalted SHA-1 — legacy                              |
| `{SSHA256}` / `{SHA256}`              | salted / unsalted SHA-256                            |
| `{SSHA512}` / `{SHA512}`              | salted / unsalted SHA-512                            |
| `{SMD5}` / `{MD5}`                    | salted / unsalted MD5 — legacy, avoid                |
| `{CLEARTEXT}` / `{PLAIN}` / no prefix | cleartext — test environments only                   |

To generate an `{SSHA}` hash with OpenLDAP tools: `slappasswd -h '{SSHA}'`.
To generate programmatically, `ssha(token)` is also exported from
`authzDynamicHash.ts` for scripts.

## Token API

With `--authz-dynamic-token-admin` set, the plugin serves an API to issue,
list and revoke tokens, so a token is managed without writing LDAP by hand:

| Route                                      | Effect                                                    |
| ------------------------------------------ | --------------------------------------------------------- |
| `POST /api/v1/authz-dynamic/tokens`        | Issue a token for `{"tenant", "name"?}`; returns it once  |
| `GET /api/v1/authz-dynamic/tokens?tenant=` | List tokens: `id`, `tenant`, `name`, `createdAt`, no hash |
| `DELETE /api/v1/authz-dynamic/tokens/:id`  | Revoke: delete the entry and reload the cache             |

- **Scope**: the caller names a tenant, never a DN. The token gets read,
  write and delete on each `--authz-dynamic-tenant-branch`, `{tenant}`
  replaced, and the call is refused with `404` when one of those branches does
  not exist. A tenant is one RDN value: letters, digits, `.`, `_`, `-`.
- **Callers**: only the identities in `--authz-dynamic-token-admin`, as
  another authenticator publishes them: for `--auth-hmac "id:secret:name"`,
  the `name`, not the `id`. A request carrying one of this plugin's tokens is
  refused, so a tenant cannot issue itself another token.
- **Storage**: a random 256-bit secret, stored as `{SSHA512}` in an
  `organizationalRole` + `simpleSecurityObject` entry, `cn` being the id. The
  API needs the default `--authz-dynamic-token-attribute` and
  `--authz-dynamic-config-attribute`, the only ones these classes hold.
- **Listing** shows every token entry with a `cn`, hand-made ones included,
  each under the tenant its requests act as; `?tenant=` matches it exactly.
  `:id` is that `cn`, whatever its characters, URL-encoded: two entries
  sharing a `cn` are listed twice and revoked together. An entry without a
  `cn` is used but neither listed nor revocable here.
- **Issuance** reloads the cache. If that reload fails, the token is returned
  all the same, and this instance accepts it from its next reload.
- **Revocation** takes effect at once on the instance that serves the
  `DELETE`. Other replicas keep accepting the token until their next reload,
  within `--authz-dynamic-cache-ttl`.

Keep the tenants' own paths and this API apart: scope this plugin with
`auth_path_prefix` to the paths tenants call (a SCIM prefix), and leave the
token API to the administrators' authenticator. Loaded unscoped instead, the
token admins must also be in `--authz-dynamic-bypass`. The server refuses to
start when a token admin cannot reach the API: absent from that bypass, with
this plugin alone on its path, or with no authenticator there. It refuses two
instances with `--authz-dynamic-token-admin` too: the first registered would
answer every call. These checks need every plugin loaded: a server assembled
with `registerPlugin` answers for its own composition.

```bash
--plugin 'core/auth/authzDynamic:tenants:{"auth_path_prefix":"/scim/v2/clients"}' \
--authz-dynamic-base ou=apiTokens,dc=example,dc=com \
--authz-dynamic-token-admin dashboard \
--authz-dynamic-tenant-branches 'ou=users,ou={tenant},ou=b2b,dc=example,dc=com;ou=groups,ou={tenant},ou=b2b,dc=example,dc=com'
```

## Usage with SCIM

This is the combination the plugin was designed for:

```bash
node lib/bin/index.js \
  --ldap-base dc=example,dc=com \
  --ldap-dn cn=admin,dc=example,dc=com --ldap-pwd '***' \
  \
  --plugin core/auth/authzDynamic \
  --authz-dynamic-base ou=authz-tokens,dc=example,dc=com \
  \
  --plugin core/scim \
  --scim-user-base-template  'ou=users,ou={user},dc=example,dc=com' \
  --scim-group-base-template 'ou=groups,ou={user},dc=example,dc=com'
```

Each token's `tenant` field populates `req.user`, which the SCIM plugin uses
to resolve its LDAP bases via the `{user}` template. Combined with the token's
ACL, the client is cryptographically constrained to its own SCIM subtree.

## Operational notes

- **Cache**: read entries are kept in memory. A failed reload (LDAP hiccup)
  keeps the previous snapshot in use — no request is ever served with an
  empty cache unless the very first load fails.
- **Reload endpoint**: when `--authz-dynamic-reload-endpoint` is set, any
  **already-authenticated** token can call `POST /api/v1/authz-dynamic/reload`
  to force an immediate refresh. Useful after provisioning a new token.
- **Deletion**: deleting a token entry from LDAP invalidates it within
  `--authz-dynamic-cache-ttl` seconds (or immediately if a reload is
  triggered). Rotate compromised secrets this way.
- **Audit**: every unauthorized attempt is logged at `warn` with a masked
  token (first 8 chars + `...`). Every authorization failure is logged at
  `error` via the DM error middleware.
- **configApi**: when `core/configApi` is loaded, the plugin publishes a
  compact status under `features.authzDynamic` (token count, base DN, cache
  TTL, reload endpoint URL) — never hashes or per-token DNs.

## Security considerations

- **Secret storage**: always hash `userPassword` (`{SSHA}` or better). The
  plugin refuses unknown scheme prefixes, but accepts cleartext — do not
  deploy cleartext secrets in production.
- **Timing**: comparisons run through `crypto.timingSafeEqual` or a buffer
  wrapper, preventing timing oracles on the secret.
- **Composition**: loading another authenticator on the same paths means a
  request can arrive already identified. It is still checked against the
  token it carries; what may pass without one is `--authz-dynamic-bypass`,
  and nothing else.
- **Scope escape**: the authz hooks check every LDAP operation's DN against
  the token's ACL. The active token is carried via `AsyncLocalStorage`, so it
  applies even to plugins that do not thread `req` down to `ldapActions`.
- **Top organization**: `organizations/top` answers a token that may not read
  the top organization with the first of its `bases`, in the order the token
  spells them, that is an organization of the tree it may read, and `403` when
  there is none.
- **Binding credentials**: the DM bind user still has admin access — the
  plugin's isolation is logical (path prefix check), not LDAP-layer ACL. For
  a second layer of defence, configure OpenLDAP ACLs to match.

## Example: listing a tenant's configuration

With `core/configApi` loaded:

```bash
curl -H 'Authorization: Bearer <token>' http://localhost:8081/api/v1/config
```

The response contains (trimmed):

```json
{
  "features": {
    "authzDynamic": {
      "enabled": true,
      "base": "ou=authz-tokens,dc=example,dc=com",
      "cacheTtlSeconds": 60,
      "tokenCount": 17,
      "tokenAttribute": "userPassword",
      "configAttribute": "description",
      "tenantAttribute": "cn",
      "reloadEndpoint": "/api/v1/authz-dynamic/reload"
    }
  }
}
```
