# SAML Authentication

Browser login through a SAML 2.0 identity provider: ldap-rest is the service
provider.

## Overview

`core/auth/saml` sends a browser without a session to the identity provider,
checks the signed response it posts back, and keeps the session in
[`core/storage`](../utilities/storage.md). The browser only holds a random
identifier.

If your identity provider also speaks OpenID Connect, prefer
[`core/auth/openidconnect`](oidc.md): it needs no native library.

## Prerequisites

- **The Lasso library.** [lasso.js](https://github.com/linagora/lasso.js) binds
  to it and is an optional dependency, left out of the installation where the
  library is missing. The Docker image has both. Elsewhere, install the
  library first, then ldap-rest:

  ```bash
  apt-get install liblasso3   # Debian, Ubuntu
  dnf install lasso           # Fedora, RHEL
  ```

- **`core/storage`**, loaded and configured. With several replicas, use a
  backend they share.
- **HTTPS.** Browsers send the cookies of a SAML login over HTTPS only
  (`localhost` excepted), so a `--base-url` on plain HTTP is refused at
  startup.

## Setup

1. Create the key and certificate of the service provider:

   ```bash
   openssl req -x509 -newkey rsa:3072 -nodes -days 3650 \
     -subj /CN=dm.example.com -keyout saml.key -out saml.crt
   ```

2. Save the metadata of the identity provider to a file. It must describe one
   provider; ldap-rest does not download it, nor follow its changes.

3. Start the server:

   ```bash
   ldap-rest \
     --plugin core/auth/saml \
     --base-url https://dm.example.com \
     --saml-idp-metadata-file /etc/ldap-rest/idp.xml \
     --saml-private-key-file /etc/ldap-rest/saml.key \
     --saml-certificate-file /etc/ldap-rest/saml.crt \
     --saml-username-attribute uid \
     --storage-backend file --storage-file-directory /var/lib/ldap-rest
   ```

4. Register `https://dm.example.com/saml/metadata` at the identity provider.
   If it does not read metadata, give it the entity ID, `/saml/acs`
   (HTTP-POST), `/saml/slo` (HTTP-Redirect or HTTP-POST) and the certificate,
   which serves for both signature and encryption.

The server refuses to start when a file is missing, the key is not the
certificate's, or Lasso refuses the metadata.

## Options

| CLI                         | Env                          | Default                     | Description                                             |
| --------------------------- | ---------------------------- | --------------------------- | ------------------------------------------------------- |
| `--base-url`                | `DM_BASE_URL`                |                             | Public URL of the server; required                      |
| `--saml-idp-metadata-file`  | `DM_SAML_IDP_METADATA_FILE`  |                             | Metadata of the identity provider; required             |
| `--saml-private-key-file`   | `DM_SAML_PRIVATE_KEY_FILE`   |                             | PEM key, unencrypted; required                          |
| `--saml-certificate-file`   | `DM_SAML_CERTIFICATE_FILE`   |                             | PEM certificate of that key; required                   |
| `--saml-entity-id`          | `DM_SAML_ENTITY_ID`          | base URL + `/saml/metadata` | Entity ID of this server                                |
| `--saml-name-id-format`     | `DM_SAML_NAME_ID_FORMAT`     |                             | NameID format to ask for; the provider's choice unset   |
| `--saml-user-attribute`     | `DM_SAML_USER_ATTRIBUTE`     |                             | Attribute published as `req.user`; the NameID unset     |
| `--saml-username-attribute` | `DM_SAML_USERNAME_ATTRIBUTE` |                             | Attribute published as `req.userName`; `req.user` unset |
| `--saml-session-lifetime`   | `DM_SAML_SESSION_LIFETIME`   | `28800`                     | Longest session, in seconds                             |

`--auth-path-prefix` and `--auth-trusted-origin` apply as to
[every plugin with a cookie](README.md#cookie-sessions-and-other-sites). A
server has one SAML identity provider: a second instance is refused.

## Identity

An attribute is found by its name, or else by its friendly name. The one naming
`req.user` must hold exactly one value, or the login is refused. Without
`--saml-username-attribute`'s attribute, `req.userName` falls back to `req.user`
and a warning says so.

A _transient_ NameID changes at each login, so no authorization rule could name
it: the login is refused unless `--saml-user-attribute` names an attribute.

### With `core/auth/authzLinid1`

[`core/auth/authzLinid1`](authz-linid1.md) looks the caller up in the directory
by [`uid`](authz-linid1.md#the-identity-has-to-be-a-uid). Have the identity
provider send it as an attribute, and name that attribute:

```bash
--plugin core/auth/saml \
--plugin core/auth/authzLinid1 \
--saml-user-attribute uid
```

The NameID then does not matter, even transient. This attribute decides who
administers what: users must not be able to change it at the provider.

A login whose response lacks the attribute is refused. A caller the directory
does not know logs in, and every operation then answers `403`.

## Routes

| Route                | Purpose                                                   |
| -------------------- | --------------------------------------------------------- |
| `GET /saml/metadata` | Metadata of the service provider, public                  |
| `GET /saml/login`    | Start a login, coming back to `/`                         |
| `POST /saml/acs`     | Response of the identity provider                         |
| `GET /saml/logout`   | End the session here, then at the identity provider       |
| `/saml/slo`          | Logout messages of the identity provider, `GET` or `POST` |

They belong to the plugin whatever `--auth-path-prefix` says. Any other request
without a session is sent to the identity provider when a browser opens a page,
and answered `401` otherwise. `GET /api/v1/config` gives the logout route under
`features.saml.endpoints.logout`.

## Sessions and logout

A session ends after `--saml-session-lifetime`, or at the `SessionNotOnOrAfter`
of the assertion if that is sooner. It is not extended by use. A new login of the
same browser ends the previous session. While the store
does not answer, every request with a session gets a `500`.

`/saml/logout` deletes the session from the store, so a copy of the cookie is
worth nothing, then sends the browser to the identity provider. It shows a page
rather than the application, which would log the user in again.

A logout started at the identity provider ends the session here when it goes
through the browser **and the browser sends the session cookie**. It does not
in two cases, and the provider is then told the logout failed:

- the provider is on another site (`idp.example.net` for `dm.example.com`) and
  uses an iframe or a `POST`;
- the provider calls the service provider directly (SOAP), which is not
  supported.

Shorten `--saml-session-lifetime` if that matters to you.

## Security

- Responses must be signed by the provider of the metadata file, be addressed
  to this server, and be valid now. Encrypted assertions and NameIDs are
  accepted.
- A response is only accepted from the browser that asked for it, as an answer
  to that very request (`InResponseTo`), within 10 minutes, and once. A login
  started at the identity provider (_unsolicited response_) is refused.
- While at the provider, the state of the login is in a cookie encrypted with a
  key derived from the private key: an anonymous visitor writes nothing to the
  store. Replicas must share the private key.
- The store holds a digest of the session identifier, not the identifier.
- Requests are signed with RSA-SHA256. Lasso still accepts a response signed
  with RSA-SHA1: configure the provider for SHA-256.
- A response is limited to 512 kB, about two thousand groups.
- Changing the private key ends the logins under way, not the sessions.

## Troubleshooting

The browser is only told `SAML login refused`; the log gives the reason.

| Log                                              | Cause                                                                                                       |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `no login of this browser awaits this response`  | More than 10 minutes at the provider, a login started there, or cookies blocked                             |
| `the NameID is transient`                        | Set `--saml-user-attribute`, or ask for another format with `--saml-name-id-format`                         |
| `no single value for the "…" attribute`          | The provider does not send the attribute to this server                                                     |
| `The assertion is intended for another audience` | The provider knows this server by another entity ID: register its metadata again, or set `--saml-entity-id` |
| `its SessionNotOnOrAfter is not a date`          | The provider sends an invalid assertion                                                                     |
| `The assertion is expired or not yet valid`      | The clocks differ                                                                                           |
| `lasso.js cannot be loaded` (startup)            | The Lasso library was missing when ldap-rest was installed: install it, then ldap-rest again                |
