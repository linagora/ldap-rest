# JWT Access Tokens

`core/auth/jwt` makes LDAP-Rest an OAuth 2.0 resource server: a client
presents an access token issued by an identity provider
(`Authorization: Bearer <JWT>`), typically obtained with the
`client_credentials` grant, and the plugin checks it against the provider's
published keys. No secret is shared with LDAP-Rest.

Unlike [OpenID Connect](oidc.md), which signs a person in through a browser
and keeps a session cookie, this plugin holds no session: every request
carries its token.

## Configuration

```bash
--plugin core/auth/jwt \
--jwt-issuer https://sso.example.com/realms/acme \
--jwt-audience ldap-rest \
--jwt-allowed-client backup-service \
--jwt-allowed-client sync-service
```

| Option                           | Default                            | Meaning                                                                                        |
| -------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| `--jwt-issuer`                   | (required, unless `--jwt-issuers`) | Expected `iss`; the discovery document is read under it                                        |
| `--jwt-jwks-uri`                 | from discovery                     | The provider's JWKS, when it publishes no discovery document                                   |
| `--jwt-secret`                   | none                               | Shared secret(s) verifying HS\* tokens; exclusive with a JWKS                                  |
| `--jwt-decryption-key`           | none                               | Private key (PEM or JWK) decrypting JWE tokens                                                 |
| `--jwt-decryption-key-file`      | none                               | Path to that key; exclusive with the inline option                                             |
| `--jwt-key-management-algorithm` | none                               | Accepted JWE `alg` values; a JWE is refused unless one is listed                               |
| `--jwt-content-encryption`       | none                               | Accepted JWE `enc` values                                                                      |
| `--jwt-encrypted-only`           | `false`                            | Refuse a plain JWS; a decryption key is required                                               |
| `--jwt-audience`                 | none                               | Accepted `aud` values; a token must name one of them                                           |
| `--jwt-algorithm`                | every asymmetric                   | Accepted algorithms (`RS*`, `PS*`, `ES*`, `EdDSA`, `Ed25519`, `ML-DSA-*`; `HS*` with a secret) |
| `--jwt-clock-tolerance`          | `30`                               | Seconds of clock skew allowed on `exp` and `nbf`                                               |
| `--jwt-identity-claim`           | `client_id`                        | Claim published as `req.user` and `req.userName`                                               |
| `--jwt-allowed-client`           | none: every client                 | Identities allowed in; another valid token is answered 403                                     |
| `--jwt-type`                     | none                               | Required `typ` header, such as `at+jwt` (RFC 9068); unset, not checked                         |

Each has an environment variable, see
[configuration](../../configuration.md#coreauthjwt).

## Several issuers

Clients whose tokens come from different identity providers can call the
same routes through one instance: `--jwt-issuers` lists the trusted issuers,
keyed by the exact `iss` their tokens carry.

```bash
DM_JWT_AUDIENCES=ldap-rest
DM_JWT_ISSUERS='{
  "https://sso-a.example.com/realms/acme": { "identity_prefix": "a:" },
  "https://sso-b.example.org/oauth2": {
    "jwks_uri": "https://sso-b.example.org/oauth2/jwks",
    "audience": ["directory"],
    "algorithm": ["ES256"],
    "allowed_client": ["sync-service"],
    "identity_prefix": "b:"
  }
}'
```

Each entry takes the fields below; one left out takes the value of the
option of the same name.

| Field                      | Default                          | Meaning                                                 |
| -------------------------- | -------------------------------- | ------------------------------------------------------- |
| `jwks_uri`                 | from discovery                   | This issuer's JWKS, when it publishes no discovery      |
| `secret`                   | none                             | Shared secret(s) for HS\* tokens, exclusive with a JWKS |
| `decryption_key`           | `--jwt-decryption-key`           | Private key or `oct` JWK decrypting JWE tokens          |
| `decryption_key_file`      | `--jwt-decryption-key-file`      | Path to that key, exclusive with `decryption_key`       |
| `key_management_algorithm` | `--jwt-key-management-algorithm` | Accepted JWE `alg` values for this issuer               |
| `content_encryption`       | `--jwt-content-encryption`       | Accepted JWE `enc` values for this issuer               |
| `encrypted_only`           | `--jwt-encrypted-only`           | Refuse a plain JWS from this issuer                     |
| `audience`                 | `--jwt-audience`                 | Accepted `aud` values for this issuer's tokens          |
| `algorithm`                | `--jwt-algorithm`                | Accepted algorithms for this issuer's tokens            |
| `identity_claim`           | `--jwt-identity-claim`           | Claim published as the caller                           |
| `allowed_client`           | `--jwt-allowed-client`           | Identities allowed in, before the prefix                |
| `type`                     | `--jwt-type`                     | Required `typ` header                                   |
| `identity_prefix`          | none                             | Text put before the identity, required, see below       |

The four decryption fields form a block: an entry that sets any of
`decryption_key`, `decryption_key_file`, `key_management_algorithm` or
`content_encryption` replaces the global decryption configuration as a
whole. It must then name a key and both algorithm lists; they do not fall
back field by field.

An unknown field, or a value of the wrong type, stops the server: a
misspelt `audiences` would otherwise drop the audience check.
`--jwt-issuers` replaces `--jwt-issuer`, `--jwt-jwks-uri` and
`--jwt-secret`, which cannot be set with it: one shared secret would let its
holder sign tokens for every issuer. Each issuer names its own `secret` when
it uses HS\*. `--jwt-clock-tolerance` applies to every issuer.

A token is judged by the keys of the issuer its `iss` names, and by those
only: a token naming an issuer that is not listed, or none, answers `401`
without anything being fetched, and a key of one issuer never vouches for a
token naming another. Each issuer has its own keys and its own retry delay,
so a provider that cannot be reached answers `503` for its own tokens while
the others keep working.

Two providers can hand out the same identity to different clients, so the
caller is published as the issuer's `identity_prefix` followed by the
token's identity, and authorization rules name that prefixed identity
(`b:sync-service`). With several issuers, each one needs a prefix, and no
prefix may start with another one: with `b:` for one issuer and none, or
`a:`, for another, a client of the latter named `b:admin` would be taken for
the former's `admin`. The server refuses to start on such prefixes.

Two issuers given the same `jwks_uri` trust the same keys: whoever holds
them can sign tokens for both.

Loading `core/auth/jwt` twice on the same routes does not do this: two
authenticators on one path must both accept a request
([authentication dispatch](../../../architecture/adr/0002-authentication-dispatch.md)).

## Shared-secret issuers

A provider that signs its access tokens with HS256, HS384 or HS512 shares a
secret with this server instead of publishing a JWKS:

```bash
--jwt-issuer https://sso.example.com \
--jwt-algorithm HS256 \
--jwt-secret "$(cat /run/secrets/access-token-secret)"
```

An issuer with a secret accepts only HS* algorithms, and an issuer with a
`jwks_uri` accepts only asymmetric ones: the two key sources never mix, and
the server refuses to start on a configuration that sets both. Listing an HS*
algorithm without a secret, or a secret without an HS\* algorithm, also stops
the server. The default algorithm list is asymmetric, so a secret needs
`--jwt-algorithm HS256` (or HS384/HS512) as well.

`--jwt-secret` may be repeated, or `DM_JWT_SECRETS` may hold a list: the
secrets are tried in order, so a rotation keeps the previous one valid until
its tokens expire. `DM_JWT_SECRETS` splits on newlines, and on `;` when the
value holds one, otherwise on `,`: a secret holding one of those characters
must be given with repeated `--jwt-secret`, or with the JSON form for
`--jwt-issuers`. Each secret is trimmed, then measured in UTF-8 bytes: at
least 32 bytes for HS256, 48 for HS384 and 64 for HS512, as RFC 7518
requires. A provider that base64-decodes its secret before using it needs
the decoded value here.

Whoever holds the secret can sign tokens for that issuer: prefer an
asymmetric key where the provider offers one, and never reuse the secret
elsewhere.

## Encrypted tokens (JWE)

A provider may encrypt the access token: the five-segment token is a JWE whose
plaintext is the signed JWT (RFC 7519 section 5.2). LDAP-Rest decrypts it with
a key of its own, then verifies the inner JWS with the issuer's keys.

```bash
--jwt-issuer https://sso.example.com \
--jwt-jwks-uri https://sso.example.com/jwks \
--jwt-decryption-key-file /run/secrets/access-token-key.pem \
--jwt-key-management-algorithm RSA-OAEP-256 \
--jwt-content-encryption A256GCM
```

The key is ldap-rest's own: with RSA-OAEP or ECDH-ES, it is a key pair whose
public half is registered at the provider, and the same key can be registered
at several providers. `--jwt-decryption-key` is the global key; an entry of
`--jwt-issuers` may name its own decryption block, for a provider that uses a
different key. The inline and `-file` forms are exclusive, and the file is
read once at startup and trimmed.

The key is an unencrypted PEM private key, a private JWK, or an `oct` JWK for
`dir` and the AES key-wrap algorithms. The two lists are required with a key
and refused without one. `--jwt-key-management-algorithm` takes `dir`,
`RSA-OAEP*`, `ECDH-ES*`, `A*KW` and `A*GCMKW`; `--jwt-content-encryption`
takes `A*GCM` and `A*CBC-HS*`. PBES2 is refused: it derives the key from a
password, which this server does not hold. The key size is checked at
startup: an `oct` key must fit `dir` with every listed `enc` and every
`A*KW`, and an RSA key must be at least 2048 bits.

The outer header is read before decryption: a `zip` (compressed) token is
refused, and `alg`/`enc` must be listed. The `kid` of the outer header
selects the key when the key names one; otherwise the configured keys that
accept the token's `alg`/`enc` are tried in turn. Decryption proves only that
the token was encrypted to this server, not who signed it: the inner JWS is
what names the issuer and authenticates it, with the keys of the issuer its
`iss` names. That issuer must accept encrypted tokens — have a decryption
key, global or its own — and accept the key that decrypted the token.

An issuer accepts both plain JWS and JWE by default. `--jwt-encrypted-only`
(or `encrypted_only` in its entry) refuses a plain JWS from that issuer, so
that confidentiality is enforced; it needs a decryption key.

RFC 7519 section 5.2 requires a `cty` of `JWT` on a nested JWT. This plugin
refuses a `cty` naming another type, but accepts a missing one for
interoperability.

Each five-segment token costs a private-key operation per candidate key
before anything else is checked. Name the key with `kid` where the provider
does, and keep the configured key set small.

A token no key decrypts is answered `401`; the provider's JWKS being
unavailable for the inner JWS still answers `503`.

## What is checked

- The format: a three-segment JWS, or a five-segment JWE whose plaintext is
  a JWS. The inner JWS is verified as below, with the keys of the issuer its
  `iss` names.
- The signature, with a key from the provider's JWKS, read from
  `--jwt-jwks-uri` or from the `jwks_uri` of
  `<issuer>/.well-known/openid-configuration`, whose `issuer` must be
  `--jwt-issuer` exactly, trailing slash included: write it as the provider
  names itself (Auth0 ends it with `/`, Keycloak does not), since tokens carry
  that value. Discovery runs once and follows no redirect: a
  provider moving its JWKS needs a restart. The set is cached for 10 minutes,
  and fetched again sooner when a token names a key it does not hold, at most
  every 30 seconds, so key rotation needs no restart.
- The algorithm: only those listed. `none` is refused at startup. An HMAC
  algorithm is accepted only when the issuer has a shared secret: a JWKS
  publishes public keys, which must never be read as an HMAC secret.
  `ML-DSA-44`, `ML-DSA-65` and `ML-DSA-87` are accepted when listed, on a
  Node.js whose Web Crypto implements them (24 and later).
- `iss`, `exp` (required), `nbf`, `aud` when `--jwt-audience` is set, and the
  `typ` header when `--jwt-type` is.
- The identity claim: a token without it is refused.

The issuer and the JWKS must be `http` or `https` URLs. Plain `http` to
another host is accepted with a warning: whoever can alter the keys on their
way can sign any identity.

Without `--jwt-audience`, any token the provider signs for any of its clients
is accepted, and the plugin says so at startup. Set it to the audience the
provider puts in the tokens meant for LDAP-Rest (Keycloak: an audience mapper
on the client scope; Microsoft Entra: the API application's client ID for
v2.0 tokens, its application ID URI for v1.0 ones), and never to
the client id of a console signing people in through
[OpenID Connect](oidc.md): its ID tokens carry that audience too, and would be
accepted here. A provider issuing RFC 9068 tokens lets `--jwt-type at+jwt`
refuse anything else; Keycloak and Entra send `typ: JWT` for both kinds.

The plugin checks no scope: any client the provider signs a token for, with
that audience, gets in. Where clients can register themselves, list the
expected ones in `--jwt-allowed-client`.

## Answers

| Case                                       | Status | `WWW-Authenticate`             |
| ------------------------------------------ | ------ | ------------------------------ |
| No bearer token                            | 401    | `Bearer`                       |
| Token refused (signature, claims, expired) | 401    | `Bearer error="invalid_token"` |
| Valid token, client not in the allow-list  | 403    |                                |
| Keys unavailable (provider down, bad JWKS) | 503    |                                |

A failed discovery or JWKS fetch is retried after 30 seconds, not on every
request. Meanwhile the keys last fetched still verify tokens, so an outage of
the provider stops new keys only; before any fetch has succeeded, requests
are answered 503.

## Identity

The value of `--jwt-identity-claim` is published as both `req.user` and
`req.userName`, so authorization plugins key their rules on the client.
RFC 9068 names the client `client_id`. `azp` (Keycloak, Microsoft Entra v2.0)
and `appid` (Entra v1.0) name it too, but also in the tokens a client obtains
for a person, and `sub` names the person there: keyed on them, a person
signing in through an allowed client passes as that client. Prefer a claim
only machine tokens carry, or a client that has no flow for people.

Scope it with `--auth-path-prefix` to serve machines on one branch of the API
and administrators signed in through OpenID Connect on another, see
[several populations](README.md#serving-several-populations-from-one-server).

## Dependencies

The plugin needs the optional dependency `jose`.
