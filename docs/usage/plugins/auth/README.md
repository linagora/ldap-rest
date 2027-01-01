# Authentication Plugins

LDAP-Rest provides multiple authentication plugins to secure API access. These plugins can be used individually or combined depending on your infrastructure requirements.

## Available Authentication Methods

| Method                    | Plugin                    | Description                                      |
| ------------------------- | ------------------------- | ------------------------------------------------ |
| [Token](token.md)         | `core/auth/token`         | Simple bearer token authentication               |
| [TOTP](totp.md)           | `core/auth/totp`          | Time-based One-Time Password authentication      |
| [HMAC](hmac.md)           | `core/auth/hmac`          | HMAC-SHA256 request signing for backend services |
| [LemonLDAP::NG](llng.md)  | `core/auth/llng`          | Integration with LemonLDAP::NG SSO               |
| [OpenID Connect](oidc.md) | `core/auth/openidconnect` | OAuth 2.0 / OpenID Connect authentication        |
| [SAML](saml.md)           | `core/auth/saml`          | SAML 2.0 authentication                          |
| [JWT](jwt.md)             | `core/auth/jwt`           | Access tokens from an OAuth 2.0 provider         |
| [Fake](fake.md)           | `core/auth/fake`          | Development only: a fixed identity, no login     |

## What a rule is keyed on

Authorization rules name a caller, and each authenticator has its own idea
of what a caller is called. Every one of them publishes the caller twice:

| Authenticator             | `req.user`                             | `req.userName`                           |
| ------------------------- | -------------------------------------- | ---------------------------------------- |
| `core/auth/token`         | the name given in `--auth-token`       | the same                                 |
| `core/auth/totp`          | the name given in `--auth-totp`        | the same                                 |
| `core/auth/hmac`          | the service name from `--auth-hmac`    | the same                                 |
| `core/auth/llng`          | LLNG's `whatToTrace`                   | `--llng-username-header`, or the same    |
| `core/auth/openidconnect` | the OIDC `sub`                         | `--oidc-username-claim` (default: `sub`) |
| `core/auth/saml`          | `--saml-user-attribute`, or the NameID | `--saml-username-attribute`, or the same |
| `core/auth/jwt`           | `--jwt-identity-claim`                 | the same                                 |
| `core/auth/authzDynamic`  | the token's tenant                     | the same                                 |
| `core/auth/fake`          | `--auth-fake-user`                     | the same                                 |

`req.user` is this server's identifier for the caller; `req.userName` is the
caller under a name a person would use. `--authz-identity` says which one is
keyed on by `core/auth/authzPerBranch`, `core/auth/authzLinid1`,
`core/auth/authzPerRoute` and the SCIM base map — every plugin that names a
caller in its configuration:

```bash
--authz-identity req.user        # the default: every existing rule is unchanged
--authz-identity req.userName    # rules written on logins
```

The second is what makes a rule portable. Under OpenID Connect the `sub` is
opaque — `auth0|…`, a UUID — so rules keyed on it have to be looked up per
administrator and rewritten when the provider changes; keyed on
`preferred_username` they read as the logins they are.

A value other than these two is refused at startup. When the option asks for
`req.userName` and the authenticator published none, permissions are read for
`req.user` and a warning says so once — a rule that silently stops matching
is worse than one that refuses.

At startup each authenticator logs what it will publish, and each
authorization plugin whose configured identities none of them can produce
says so: token, TOTP and HMAC names are in the configuration, and an
identity provider's claims are not, in which case the line says it cannot be
checked before a login rather than staying silent.

## Several authorization plugins

Every plugin that judges LDAP operations — `core/auth/authzPerBranch`,
`core/auth/authzLinid1`, `core/auth/authzDynamic` — registers the same hooks,
and all of them run: loaded together, they compose as an **AND**, and the
first refusal wins. The per-caller read filter (`ldapsearchfilter`) is one of
the hooks they register: two plugins there compose as an intersection, which
is the same AND. That is sound when it is meant. When it is not, it is a
refusal nobody can explain: `authzPerBranch` beside `authzDynamic` judges a
machine token by a branch configuration written for administrators, finds
no entry for the tenant, and refuses a write the token's own ACLs grant.

The authorization plugins' request hooks (`ldapsearchrequest`,
`ldapaddrequest`, `ldapmodifyrequest`, `ldapdeleterequest`,
`ldaprenamerequest`) run before any other plugin's, whatever order the
plugins loaded in: a caller who may not make an operation gets the 403, not
another plugin's 409, and the operation is not replaced (by
`core/ldap/trash`, for instance) before it is judged. `ldapsearchfilter`
keeps the load order.

The AND needs no second plugin to bite. `--authz-per-branch-config` has a
default — read everywhere, write nowhere — so a lone `authzPerBranch` judges
**every** authenticated identity, whatever authenticated it: a token that no
rule names reads, and every write it attempts is refused.

### Whose requests a plugin judges

The dispatcher records which authentication plugins vouched for a request,
by instance name, in `req.authenticators`. An authorization plugin given
`authz_for` judges the requests of those plugins and skips the others:

```bash
--plugin core/auth/authzDynamic
--plugin 'core/auth/openidconnect:oidc:{"auth_path_prefix":"/api/admin"}'
--plugin 'core/auth/authzPerBranch:authzPerBranch:{"authz_for":["oidc"]}'
```

Here the tokens are held to their own ACLs, and the administrators signed in
through OpenID Connect to the branch configuration: no request is judged by
both. Unset, `authz_for` means every authenticated request — what every
plugin did before the option existed. It is read by `authzPerBranch`,
`authzLinid1` and `authzPerRoute`; `authzDynamic` judges the requests
carrying its own tokens, and no others, whatever the option says — an
`authz_for` of its own there is said at startup rather than ignored in
silence.

Two cases stay apart:

- a request **another** population's authenticator vouched for is skipped —
  it is not this model's business;
- a request of **this** population whose identity does not resolve is
  refused — a configuration error, not an absence of one
  (`--authz-unresolved-user`).

A request carrying an identity that no authenticator vouched for is judged:
"not mine" is never inferred from an absence. A plugin that only stepped
aside — `authzDynamic` letting a request through on
`--authz-dynamic-bypass` — did not vouch for it and is not recorded.

### What is refused at startup

- An authorization plugin with no authentication plugin is refused: no
  request carries an identity, so every authorization plugin would step
  aside and everything would pass while authorization looks on.
  `authzDynamic`, which authenticates the requests it judges, needs nothing
  else. With neither kind of plugin, the server serves every request with
  every right, on purpose (local development, a trusted network); with
  authentication alone, every authenticated caller has every right (a
  single administration token, say). The log says which, once. This is
  checked over the plugins the configuration loads (`--plugin`); a host
  registering plugins itself answers for what they enforce.
- Two plugins judging LDAP operations for the same authenticator's requests
  — two branch-level plugins with no `authz_for`, or a branch-level plugin
  judging `authzDynamic`'s tokens — are refused, with both names, unless
  `--authz-combine` says the AND is meant. `authzPerRoute` registers no LDAP
  hook and is never part of it: route plus branch, and route plus token, are
  deliberate ANDs on identities each side can name.
- An `authz_for` naming no loaded authentication plugin is refused: the
  plugin would judge nobody, which reads as a working configuration. A
  server-wide `--authz-for` that no loaded plugin reads — only
  `authzDynamic` there — is said: it scopes nothing.
- Two plugins whose populations only meet through two authenticators on the
  same path prefix — a request presenting both credentials is judged by
  both — are said, not refused: asking for two credentials is a decision
  already.

A host that assembles the server itself — `registerPlugin` after `ready`,
rather than `--plugin` — gets the same checks of the composition, as each
plugin arrives (not the one asking for an authentication plugin, above): the
refusal comes out of `registerPlugin`, before any of the plugin's routes or
hooks exist. An arriving plugin is judged against what is already there, so
the authentication plugins an `authz_for` or `--authz-scope-source` names
are registered before the plugin naming them.

### What the log says

At startup, one line per plugin names the hooks it takes part in and whose
requests it judges — `every authenticated request (authToken, oidc)` when
`authz_for` is unset, so a model judging an authenticator nobody wrote it
for is visible before a request arrives. When a hook refuses, the log line
names the plugin that refused; the 403 body does not, as it never discloses
the model.

With two plugins combined on purpose, `--authz-filter-attached-entries` only
broadens a listing while both honour it — both do, being built on the same
base class, but nothing obliges a third implementation to.

## Authorization Plugins

| Method                                          | Plugin                     | Description                  |
| ----------------------------------------------- | -------------------------- | ---------------------------- |
| [Authorization Per Branch](authz-per-branch.md) | `core/auth/authzPerBranch` | Branch-level access control  |
| [Authorization Per Route](authz-per-route.md)   | `core/auth/authzPerRoute`  | HTTP route-level ACL         |
| [Authorization LinID 1.x](authz-linid1.md)      | `core/auth/authzLinid1`    | LinID 1.x integration        |
| [Authorization Scope](authz-scope.md)           | `core/auth/authzScope`     | What the current user may do |

## Security Plugins

| Method                            | Plugin                   | Description                                           |
| --------------------------------- | ------------------------ | ----------------------------------------------------- |
| [Trusted Proxy](trusted-proxy.md) | `core/auth/trustedProxy` | Validate X-Forwarded-For headers from reverse proxies |
| [Rate Limiting](rate-limit.md)    | `core/auth/rateLimit`    | Prevent brute force attacks                           |
| [CrowdSec](crowdsec.md)           | `core/auth/crowdsec`     | IP reputation and blocking                            |

## Choosing an Authentication Method

| Feature                | Token         | TOTP                      | HMAC                   | LemonLDAP::NG         | OpenID Connect                   | SAML                        | JWT                       |
| ---------------------- | ------------- | ------------------------- | ---------------------- | --------------------- | -------------------------------- | --------------------------- | ------------------------- |
| **Setup Complexity**   | Simple        | Simple                    | Medium                 | Medium                | Medium                           | Medium                      | Simple                    |
| **User Management**    | None          | Manual                    | Manual (service-based) | External (LLNG)       | External (Provider)              | External (Provider)         | External (Provider)       |
| **SSO Support**        | No            | No                        | No                     | Yes                   | Yes                              | Yes                         | N/A (machines)            |
| **MFA Support**        | No            | Yes (TOTP itself)         | N/A                    | Yes (via LLNG)        | Yes (via Provider)               | Yes (via Provider)          | N/A                       |
| **Session Management** | Stateless     | Stateless                 | Stateless              | LLNG Sessions         | OIDC Sessions                    | Stored (`core/storage`)     | Stateless                 |
| **Code Expiration**    | Never         | 30-60 seconds             | Per-request            | Session-based         | Session-based                    | Session-based               | Token lifetime (`exp`)    |
| **Request Integrity**  | No            | No                        | Yes (body + path hash) | No                    | No                               | No                          | No                        |
| **Replay Protection**  | No            | Yes (single-use code)     | Yes (timestamp)        | Session-based         | Session-based                    | Yes (single-use response)   | Until `exp`               |
| **Best For**           | APIs, Scripts | MFA, one request per step | Backend Services       | Enterprises with LLNG | Cloud/SaaS, Enterprises with SSO | Enterprises with a SAML IdP | Machine clients of an IdP |
| **Dependencies**       | None          | None                      | None                   | lemonldap-ng-handler  | express-openid-connect           | lasso.js, `core/storage`    | jose                      |

## Serving several populations from one server

Populations rarely authenticate the same way: machines carry a token, administrators arrive with an SSO session. `--auth-path-prefix` restricts an authentication plugin to one or more path prefixes, so a single server can host both without either credential being valid on the other's branch of the API.

Any plugin can be loaded more than once under a distinct name with its own configuration (`module:name:{json}`), which is what makes this work:

```bash
ldap-rest \
  --plugin 'core/auth/token:auth-machines:{"auth_path_prefix":"/api/m","auth_token":"…:robot"}' \
  --plugin 'core/ldap/raw:raw-machines:{"api_prefix":"/api/m"}' \
  --plugin 'core/auth/openidconnect:auth-admins:{"auth_path_prefix":"/api/admin"}' \
  --plugin 'core/ldap/raw:raw-admins:{"api_prefix":"/api/admin"}'
```

A token presented on `/api/admin` is refused, and a session presented on `/api/m` is refused too: each authentication plugin only sees the branch it was mounted on. Prefixes match on segment boundaries and ignore letter case, as the routes do, so `/api/m` guards `/api/m` and `/api/M/entry` but never `/api/machines`.

A prefix must be a string starting with `/`. Anything else — a number left in the JSON, an empty entry, a prefix without its leading slash — refuses to start rather than being skipped: a dropped entry shrinks what the plugin guards, which is the failure that leaves a branch open while the configuration still reads as if it were covered. `/` is not a prefix but the whole server, so a list containing it makes the plugin a catch-all: `["/", "/api/admin"]` guards everything, not only `/api/admin`.

### One branch apart, a token on everything else

Leaving a plugin unscoped makes it the **catch-all**: it guards everything no scoped plugin claims. There is no list of "everything else" to write, and none to keep up to date when a route is added:

```bash
ldap-rest \
  --plugin 'core/auth/openidconnect:auth-admins:{"auth_path_prefix":"/api/admin"}' \
  --plugin core/auth/token \
  --auth-token "…:robot"
```

`/api/admin` requires the SSO session, everything else requires the token.

### How the choice is made

Authentication is not a middleware each plugin mounts for itself. The server mounts **one dispatcher**, positioned after the guards (`protect`: rate limiting, proxy trust, CrowdSec) and access logging, and before the first plugin able to register a route. Authentication plugins register with it instead of adding a layer.

Two properties follow, and both are load-bearing:

- **Order of declaration does not matter.** A plugin that registers after the API it guards still guards it, because the dispatcher — not the plugin — owns the layer. With per-plugin middlewares that was untrue and silent: a guard mounted after its routes never ran for them.
- **The most specific claim wins.** `/api/admin` is handled by the plugin scoped to it, `/api` by the plugin scoped to `/api`, and anything unclaimed by an unscoped plugin. Only the winner runs, so two plugins covering the same request never compose as an AND that no credential can satisfy.

Several plugins sharing the same winning prefix all run, in registration order: requiring two credentials on one branch is a legitimate ask, and an accident there fails closed rather than open.

### The gap to watch

A route registered **outside every prefix is served without authentication**. That is the price of scoping, and it is silent — the server starts, the API answers. To make it visible, the routes no plugin guards are listed at startup:

```
Authentication is restricted to /api/m, /api/admin, so these routes are
served without authentication: /api/v1/config, /api/v1/ldap/users
```

Read that line on every configuration change. Either scope the missing routes to a prefix as well, add an unscoped plugin as the catch-all, or keep them public deliberately. Nothing is reported when no authentication is configured (the server is open on purpose) or when a catch-all covers what the scoped plugins do not.

Note the converse: with a catch-all there is no public branch at all. Making one API reachable without credentials means scoping every authentication plugin and leaving that branch out — the warning will then name it, which is correct but reads as an oversight rather than a decision.

Note that a prefix scopes **authentication**, not authorization: once past it, a caller reaches everything the branch exposes. Restrict what each population may do with [authz-per-route](authz-per-route.md) or [authz-per-branch](authz-per-branch.md).

## Cookie sessions and other sites

`core/auth/openidconnect`, `core/auth/saml` and `core/auth/llng` authenticate with a cookie,
which the browser sends with every request to the server, whichever page
asks for it. A page of another site — a sibling subdomain included — could
then make a signed-in administrator's browser submit a form that changes the
directory.

These plugins therefore refuse (`403`) a request other than `GET`, `HEAD`
or `OPTIONS` that the browser reports as coming from elsewhere. A
`Sec-Fetch-Site` of `same-origin` or `none` is enough to be served.
Otherwise the `Origin` and the `Referer` the browser sent must both name a
trusted origin — a link sends only a `Referer` — and a request with neither
is refused when it carries a `Sec-Fetch-Site`. The trusted origins are
`--base-url`'s and those listed in `--auth-trusted-origin`
(`DM_AUTH_TRUSTED_ORIGINS`, comma-separated), each written as an origin —
`https://console.example.com`, with no path: anything else stops the server
at startup, as does a `--base-url` that is not a URL. A console served by
ldap-rest itself needs nothing; a console served from another origin must be
listed. A client sending none of these headers — a script, a server — is not
a browser acting for another page, and is served as before.

The check belongs to the plugin that authenticates the request: a path
guarded by a token, HMAC, TOTP or JWT plugin is not affected. The
[`trusted-proxy` bypass](authz-dynamic.md#trusted-proxy-and-other-sites) of
`core/auth/authzDynamic` applies it too, since a reverse proxy usually
identifies a browser by a cookie or HTTP Basic. OpenID Connect
applies the same check to `/logout`, which is a `GET`
([details](oidc.md#logout)), and also trusts the origins of
`--oidc-logout-origins`; the `/callback` and `/backchannel-logout` routes it
serves, which the provider posts to, are exempt. So does SAML for
`/saml/logout`, with `/saml/acs` and `/saml/slo` exempt.

A third-party authentication plugin whose credential is a cookie gets the
same check from `AuthBase`: see
[authentication plugins](../../../plugin-development/README.md#authentication-plugins).

With LemonLDAP::NG, `--base-url` is optional. Browsers that do not send
`Sec-Fetch-Site` (before Safari 16.4 or Firefox 90, and current ones for a
page reached over plain `http://`, other than `localhost`) identify a console
served by ldap-rest by its `Origin` alone: set `--base-url`, or list the
console's origin, for them.

## Combining with Authorization

All authentication plugins set `req.user` to the authenticated identity. You can use hooks to implement custom authorization:

```javascript
hooks: {
  afterAuth: async ([req, res]) => {
    // Check if user can access this endpoint
    if (req.path.startsWith('/api/v1/ldap/users') && !isAdmin(req.user)) {
      throw new Error('Forbidden: Admin access required');
    }
    return [req, res];
  };
}
```

## See Also

- [LemonLDAP::NG Documentation](https://lemonldap-ng.org/documentation)
- [OpenID Connect Specification](https://openid.net/connect/)
- [express-openid-connect](https://github.com/auth0/express-openid-connect)
