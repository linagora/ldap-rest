# OpenID Connect Authentication

OAuth 2.0 / OpenID Connect authentication for modern identity providers.

## Configuration

```bash
--plugin core/auth/openidconnect \
--oidc-server "https://auth.example.com" \
--oidc-client-id "ldap-rest-client" \
--oidc-client-secret "client-secret-here" \
--oidc-session-secret "a-session-key-of-32-characters-min" \
--base-url "https://api.example.com"
```

**Environment Variables:**

```bash
DM_OIDC_SERVER="https://auth.example.com"
DM_OIDC_CLIENT_ID="ldap-rest-client"
DM_OIDC_CLIENT_SECRET="client-secret-here"
DM_OIDC_SESSION_SECRET="a-session-key-of-32-characters-min"
DM_BASE_URL="https://api.example.com"
```

## Client authentication

`--oidc-client-auth-method` says how the relying party authenticates to the
provider's token endpoint:

| Method                | What is sent                                       | Requires                    |
| --------------------- | -------------------------------------------------- | --------------------------- |
| `client_secret_basic` | the client id and secret in `Authorization: Basic` | `--oidc-client-secret`      |
| `client_secret_post`  | the client id and secret in the form body          | `--oidc-client-secret`      |
| `client_secret_jwt`   | a JWT assertion signed with the client secret      | `--oidc-client-secret`      |
| `private_key_jwt`     | a JWT assertion signed with the client's key       | a signing key and algorithm |

`client_secret_basic` is the default. `client_secret_post` is the method to
use with a LemonLDAP::NG older than 2.23: `oauth4webapi` percent-encodes the
Basic credentials as RFC 6749 section 2.3.1 asks, and those versions do not
decode them, so a client id holding `-` reaches the token endpoint as
`ldap%2Drest` and the login fails. Every LLNG version decodes the form body.
On the provider side, the relying party must accept the method:
LemonLDAP::NG reads `oidcRPMetaDataOptionsAuthMethod`, which must be empty or
`client_secret_post`.

`client_secret_jwt` signs the assertion with HS256, the only algorithm
`oauth4webapi` implements for it. A secret shorter than the 32 bytes RFC 7518
requires for HS256 is reported at startup.

`private_key_jwt` signs with a private key, read once at startup:

```bash
--oidc-client-auth-method private_key_jwt \
--oidc-client-assertion-signing-key-file /run/secrets/oidc-client-key.pem \
--oidc-client-assertion-signing-alg RS256
```

The key is an unencrypted PEM (PKCS#8, PKCS#1 or SEC1) or a private JWK,
inline with `--oidc-client-assertion-signing-key` or in a file with
`--oidc-client-assertion-signing-key-file`. The two are exclusive: the file
is read once at startup and its contents trimmed.
`--oidc-client-assertion-signing-alg` takes `RS*`, `PS*`, `ES*` or
`Ed25519`; it is required with a PEM and optional when the JWK carries `alg`.
The key type and, for ECDSA, the curve must match the algorithm, and the
server refuses to start otherwise. `--oidc-client-secret` is not needed with
this method.

The assertion carries no `kid`, and `openid-client` sets its `aud` to the
issuer rather than the token endpoint URL. A provider that requires either
refuses the assertion; this plugin cannot add them without a library change.
An Ed25519 assertion names `Ed25519` in its `alg`, the RFC 9864 name: a
provider that only knows `EdDSA` refuses it.

The client assertion signing key and algorithm are refused with the other
methods: they would otherwise be silently ignored.

## Session key

`--oidc-session-secret` is the key of the `appSession` cookie, and the
plugin refuses to start without it. It must differ from
`--oidc-client-secret`: the cookie holds the whole session, so whoever
knows its key can forge an administrator's, offline and without going
through the provider. The client secret is known to the provider's
administrators and lives in the client registration, which is not the same
set of people as the directory's administrators.

Give the cookie a key of its own, at least 32 characters. `openssl rand -hex
32` gives one whose alphabet is safe for `DM_OIDC_SESSION_SECRET`, which
splits on `,` or `;` (and on newlines) into several keys. To rotate it,
repeat the option or give a comma- or newline-separated list to
`--oidc-session-secrets` or `DM_OIDC_SESSION_SECRET` (`;` when a key holds
a comma): the library encrypts with the first key and accepts the others, so
sessions opened before the rotation keep working until they expire.

## Prerequisites

1. **OpenID Provider**: [Lemonldap-NG](https://lemonldap-ng.org), Keycloak, Auth0, Okta, Azure AD, etc.
2. **Client Registration**: LDAP-Rest registered as OAuth2/OIDC client
3. **Optional Dependency**: The `express-openid-connect` npm package

## Installation

Install the optional dependency:

```bash
npm install express-openid-connect
```

## Scope

Like every other authentication plugin, this one registers with the server's
authentication dispatcher, so `auth_path_prefix` says which paths it guards:

```bash
--plugin 'core/auth/openidconnect:oidc:{"auth_path_prefix":"/api/admin"}'
```

Until 0.9.0 the option was accepted and ignored — the plugin mounted its own
middleware and guarded the whole server — and the layers it mounted kept
their registration order, so a route plugin loading before it was served
without a session and an authorization plugin loading after it judged rules
before `req.user` existed. See
[the note](../../upgrading.md#openid-connect-honours-auth_path_prefix).

Its own routes come with it: `/login`, `/logout`, `/callback` and
`/backchannel-logout` are claimed whatever the scope, so the provider can
always reach the callback and post a logout token, and a catch-all
authentication never answers them with a 401.

Two instances are supported — `auth()` builds a fresh router per instance —
but `--base-url` and the callback path are global, so both share one
redirect URI. Scope by prefix, not by provider, unless you also front them
with different base URLs.

## The identity it publishes

`req.user` is the OIDC `sub` — an opaque provider identifier, `auth0|…` or a
UUID — which is what authorization rules are keyed on by default, and what
nobody can write a rule for without looking it up per administrator.

`--oidc-username-claim` names the claim published as `req.userName`:

```bash
--oidc-username-claim preferred_username
```

Ask the provider for the scope that carries it (`profile`, or `email` for
`email`), then key the authorization plugins on it with
`--authz-identity req.userName`. A session missing the configured claim falls
back to the `sub`, with a warning naming the claim.

## What an unauthenticated request receives

The library's own answer: a browser is redirected to the provider, an API
client (`Accept: application/json`) receives 401. Every other authentication
plugin in this repository answers JSON 401 throughout — the difference is
kept because it is what makes a login work at all.

## Session lifetime

A session lasts no longer than its access token. Once the token has expired,
the next request renews it with the refresh token, when the provider gave
one; without a refresh token, or when the provider refuses the renewal, the
session ends and the request is answered as an unauthenticated one: the
browser goes back through the provider, which signs the caller in again
without asking anything while its own session lasts.

So that renewals do not cost a round trip through the provider, have it
issue refresh tokens to this client (LemonLDAP::NG: _Issue refresh tokens_
in the relying party's options). A token the provider gives no expiry keeps
the session for the cookie's own lifetime.

Nothing serialises the renewals: requests arriving together with the same
expired cookie each send the refresh token. A provider that rotates refresh
tokens refuses all but one, and the requests it refused end their session:
the caller signs in again, silently while the provider's session lasts.

## Logout

`/logout` ends the session at the provider as well (RP-Initiated Logout): the
browser is sent to the provider's `end_session_endpoint` with the id token as
`id_token_hint`, and the provider closes its own session — and, with
[Back-Channel Logout](back-channel-logout.md), tells the other applications.
No `post_logout_redirect_uri` is sent: the caller ends on the provider's own
logout page, and nothing has to be registered there.

A request a browser reports as coming from another site — `Sec-Fetch-Site`
other than `same-origin` or `none`, or an `Origin` or `Referer` naming another
origin — is refused (`403`) and leaves the session alone. `/logout` is a `GET`
a link reaches and asks for no token, so without that check any page could end
an administrator's session. The same check guards every request that changes
something ([Cookie sessions and other sites](README.md#cookie-sessions-and-other-sites)).
A console served from another origin than `--base-url` names that origin in
`--auth-trusted-origin` (`DM_AUTH_TRUSTED_ORIGINS`, comma-separated), the
option to use: it covers logouts and every change, and `core/auth/llng`
reads it too. `--oidc-logout-origins` (`DM_OIDC_LOGOUT_ORIGINS`) is a separate option kept
for existing deployments: this plugin trusts the origins of both lists, for
logouts and changes alike. A link from such a console is recognized by its
`Referer`: a page setting `Referrer-Policy: no-referrer`, or a link marked
`noreferrer`, sends neither `Referer` nor `Origin`, and its logout is refused.

Ending the cookie alone would not log anyone out: every guarded path goes
through the provider, which still holds its session and logs the caller back
in without asking anything.

A provider whose discovery document names no `end_session_endpoint` gets a
local logout — the cookie is dropped, the browser goes to `--base-url` — and
a warning saying the provider may log the caller back in.

The session itself ends here only with [`core/bcl`](back-channel-logout.md)
loaded. The cookie holds the whole session, so dropping it ends the
browser's copy: a copy kept elsewhere — a shared computer, a backup of the
browser profile, a stolen cookie — keeps working until its tokens expire.
With `core/bcl`, `/logout` records the session it ends, named by an id given
at login, and that copy is refused. Without it, the first `/logout` logs a
warning saying so.

`GET /v1/config` (with `core/configApi`) publishes the route, so a front-end
knows it can offer a sign-out control. The key is `openidconnect` whatever
the instance is named:

```json
"features": {
  "openidconnect": { "enabled": true, "endpoints": { "logout": "/logout" } }
}
```

## How It Works

1. Uses `express-openid-connect` for OAuth2/OIDC flow
2. Handles authorization code flow automatically
3. Extracts user identity from `sub` claim
4. Sets `req.user` to user's subject identifier
5. Provides `beforeAuth` and `afterAuth` hooks for customization

## Provider Configuration

### Keycloak

```bash
--oidc-server "https://keycloak.example.com/realms/master" \
--oidc-client-id "ldap-rest" \
--oidc-client-secret "abc123..." \
--base-url "https://api.example.com"
```

**Client Settings:**

- Access Type: `confidential`
- Valid Redirect URIs: `https://api.example.com/callback`
- Standard Flow Enabled: `ON`

### Auth0

```bash
--oidc-server "https://tenant.auth0.com" \
--oidc-client-id "your-client-id" \
--oidc-client-secret "your-client-secret" \
--base-url "https://api.example.com"
```

### Azure AD

```bash
--oidc-server "https://login.microsoftonline.com/{tenant-id}/v2.0" \
--oidc-client-id "application-id" \
--oidc-client-secret "client-secret" \
--base-url "https://api.example.com"
```

## Scopes

Default scopes requested:

- `openid` - Basic OpenID Connect
- `profile` - User profile information
- `email` - User email address

## Hooks

The OpenID Connect plugin supports custom hooks:

### beforeAuth Hook

Called before authentication processing:

```javascript
hooks: {
  beforeAuth: async ([req, res]) => {
    // Custom pre-authentication logic
    console.log('Authentication attempt from:', req.ip);
    return [req, res];
  };
}
```

### afterAuth Hook

Called after successful authentication:

```javascript
hooks: {
  afterAuth: async ([req, res]) => {
    // Access OIDC user data
    const user = req.oidc.user;
    console.log('User authenticated:', user.email);

    // Add custom user properties
    req.customData = {
      email: user.email,
      name: user.name,
    };

    return [req, res];
  };
}
```

## Use Cases

- **Modern Identity Providers**: Integration with cloud identity services
- **Social Login**: Google, Microsoft, GitHub authentication
- **Multi-Tenant Applications**: Different OIDC providers per tenant
- **Standards-Based**: Portable across OIDC-compliant providers

## Troubleshooting

**Problem:** express-openid-connect not found

**Solution:** Install optional dependency:

```bash
npm install express-openid-connect
```

**Problem:** Missing config parameter

**Solution:** Ensure all required parameters are set:

- `--oidc-server`
- `--oidc-client-id`
- `--oidc-client-secret`
- `--base-url`

**Problem:** Redirect loop

**Solutions:**

1. Set a long secret, shorts are refused by `openid-client`
2. Verify `--base-url` matches actual public URL
3. Check redirect URI in provider matches `{base-url}/callback`
4. Ensure HTTPS in production (many providers require it)

## See Also

- [Back-Channel Logout](back-channel-logout.md) — honouring a logout the
  provider performed elsewhere
- [OpenID Connect Specification](https://openid.net/connect/)
- [express-openid-connect](https://github.com/auth0/express-openid-connect)
