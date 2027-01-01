# Configuration

All LDAP-Rest configuration options.

## Table of Contents

- [Environment Variables](#environment-variables)
  - [Array Options](#array-options)
- [General Options](#general-options)
- [LDAP Connection](#ldap-connection)
- [Special Attributes](#special-attributes)
- [Plugin Options](#plugin-options)
  - [LDAP Plugins](#ldap-plugins)
    - [core/ldap/organizations](#coreldaporganizations)
    - [core/ldap/groups](#coreldapgroups)
    - [core/ldap/externalUsersInGroups](#coreldapexternalusersingroups)
    - [core/ldap/flatGeneric](#coreldapflatgeneric)
    - [core/ldap/bulkImport](#coreldapbulkimport)
    - [core/ldap/trash](#coreldaptrash)
    - [core/ldap/trashApi](#coreldaptrashapi)
    - [core/ldap/audit](#coreldapaudit)
    - [core/ldap/onChange](#coreldaponchange)
    - [core/ldap/departmentSync](#coreldapdepartmentsync)
  - [Authentication Plugins](#authentication-plugins)
    - [core/auth/token](#coreauthtoken)
    - [core/auth/totp](#coreauthtotp)
    - [core/auth/hmac](#coreauthhmac)
    - [core/auth/llng](#coreauthllng)
    - [core/auth/openidconnect](#coreauthopenidconnect)
    - [core/auth/jwt](#coreauthjwt)
    - [core/auth/fake](#coreauthfake)
    - [core/bcl](#corebcl)
  - [Authorization Plugins](#authorization-plugins)
    - [Common to every authorization plugin](#common-to-every-authorization-plugin)
    - [core/auth/authzPerBranch](#coreauthauthzperbranch)
    - [core/auth/authzScope](#coreauthauthzscope)
    - [core/auth/authzPerRoute](#coreauthauthzperroute)
    - [core/auth/authzLinid1](#coreauthauthzlinid1)
  - [Security Plugins](#security-plugins)
    - [core/auth/rateLimit](#coreauthratelimit)
    - [core/auth/crowdsec](#coreauthcrowdsec)
    - [core/auth/trustedProxy](#coreauthtrustedproxy)
  - [Twake Integration Plugins](#twake-integration-plugins)
    - [core/twake/james](#coretwakejames)
    - [core/twake/migrationProxy](#coretwakemigrationproxy)
    - [core/twake/calendar](#coretwakecalendar)
    - [core/twake/applicativeAccounts](#coretwakeapplicativeaccounts)
    - [core/twake/appAccountsConsistency](#coretwakeappaccountsconsistency)
  - [Utility Plugins](#utility-plugins)
    - [core/static](#corestatic)
    - [core/weblogs](#coreweblogs)
    - [core/metrics](#coremetrics)
    - [core/storage](#corestorage)
    - [core/configApi](#coreconfigapi)
- [Configuration File](#configuration-file)
- [LDAP Failover](#ldap-failover)
- [Log Levels (`--log-level`)](#log-levels---log-level)
- [Logger (`--logger`)](#logger---logger)

## Environment Variables

All CLI options can be set via environment variables with the `DM_` prefix.

### Array Options

Some options accept multiple values (e.g., `--plugin`, `--auth-token`, `--ldap-url`). These can be configured in several ways:

**Via CLI - repeat the option, or give it comma-separated values:**

```bash
ldap-rest --plugin core/auth/token --plugin core/ldap/flatGeneric,core/ldap/groups
```

Only options holding identifiers split on commas: `--plugin`, `--mail-domain`,
`--ldap-url`, the object class options (`--user-class`, `--group-class`,
`--ldap-organization-class`, `--external-branch-class`,
`--scim-user-object-class`, `--scim-group-object-class`,
`--twake-space-class`), the attribute
options (`--ldap-raw-hidden-attribute`, `--applicative-account-attribute`,
`--ldap-operational-attribute`, `--twake-tombstone-clear-attributes`),
`--twake-tombstone-reasons`, `--authz-for`, `--authz-dynamic-bypass`,
`--jwt-algorithm`, `--jwt-allowed-client` and `--trusted-proxy`. Any other
option takes each value whole, so a DN or a secret keeps its commas.

**Via CLI - use plural form with comma-separated values:**

```bash
ldap-rest --plugins core/auth/token,core/ldap/flatGeneric,core/ldap/groups
```

The plural form splits like the environment variable, see below. Give a
DN with the repeated singular option, or separate DNs with `;` in the plural
form:

```bash
ldap-rest --ldap-raw-base ou=users,dc=example,dc=com --ldap-raw-base ou=groups,dc=example,dc=com
```

**Via environment variable - use `;` or `,` as separator:**

```bash
# Semicolon separator (preferred for values containing commas)
export DM_PLUGINS="core/auth/token;core/ldap/flatGeneric;core/ldap/groups"

# Comma separator
export DM_PLUGINS="core/auth/token,core/ldap/flatGeneric,core/ldap/groups"
```

The split depends on what the option holds. The plural form splits the same
way:

- Options holding identifiers (the list above): a value containing `;` is
  split on `;` and spaces, any other on `,` and spaces. A value starting with
  `;` is split on `;` too. Nothing between JSON braces or brackets splits
  there, in any form, and a `;` inside them does not count, so a plugin
  instance keeps all of its overrides (`module:name:{json}`, see
  [several populations](plugins/auth/README.md#serving-several-populations-from-one-server)):

  ```bash
  --plugin 'core/scim:scimA:{"scim_prefix":"/scim/a/v2","scim_user_base":"ou=a,dc=example,dc=com"},core/scim:scimB:{"scim_prefix":"/scim/b/v2","scim_user_base":"ou=b,dc=example,dc=com"}'
  ```

  Overrides that are not a JSON object stop the server.

- Options holding DNs or DN expressions (`--ldap-raw-base`,
  `--james-mailing-list-branch`, `--twake-tombstone-dn`,
  `--twake-tombstone-group-bases`, `--twake-instance-dn`,
  `--authz-global-branches`, `--authz-global-write-branches`): split on
  `;` only,
  never on `,` nor spaces, as a DN holds both.
  `DM_LDAP_RAW_BASE="ou=My Unit,dc=example,dc=com"` is one DN; separate
  several DNs with `;`.
- `--auth-hmac` (`id:secret:name`) and `--auth-totp` (`secret:name[:digits]`):
  split on `;` if the value contains one, else on `,`, and on newlines (one
  entry per line), never on spaces, so a name keeps its spaces. A list
  separated by spaces is read as one entry: for HMAC the services after the
  first cannot authenticate, and for TOTP the entry is refused. Any entry that
  cannot work stops the server: an HMAC one with an empty id, secret or name or
  fewer than 3 fields, a TOTP one with an empty secret or name, too many
  fields, a secret that is not Base32 or digits that are not an integer from 6
  to 10.
- Any other option (tokens, paths, rules...): split on `;` if
  the value contains one, else on `,`, and on spaces. `DM_AUTH_TOKENS="t1 t2"`
  and `DM_AUTH_TOKENS="t1,t2"` are two tokens, and padded base64 secrets
  (`YWJj=,ZGVm=`) split on the comma.

Empty items are dropped, and each item is trimmed. A variable that is empty,
only holds whitespace or only holds separators (`;`, `${A:-};${B:-}`), such as
`${VAR:-}` in a compose file, counts as unset: the default applies, so an
environment variable cannot give an empty list to an option whose default is
not empty. The exception is `DM_LDAP_URL`, whose default `ldap://localhost` is
a guess: an empty value stops the server. The same
goes for an empty number or JSON value such as `DM_PORT=`. A number option
takes an integer only: `DM_PORT=abc`, `DM_PORT=1e3`, `--port 80abc` and
`--port --log-level debug` stop the server, and so does an empty number on the
command line, as an empty array value does.
The plural form of an option takes `;` before `,` too: `--auth-tokens 'a;b,c'`
is `a` and `b,c`.

Values given on the command line replace the default, and are added to those
of the environment variable. An empty value on the command line, such as an
unset variable expanding to nothing, stops the server: leave the option out
to keep the default.

An option or `DM_*` variable that no declared option reads is named in a
warning at startup. `--strict-options` refuses it instead. Kubernetes injects
`DM_*` variables for services whose name starts with `dm`; leave the flag off
where those names are in use.

## General Options

| CLI                  | Plural           | Env                   | Default          | Description                                                                                       |
| -------------------- | ---------------- | --------------------- | ---------------- | ------------------------------------------------------------------------------------------------- |
| `--port`             |                  | `DM_PORT`             | `8081`           | Listen port                                                                                       |
| `--shutdown-timeout` |                  | `DM_SHUTDOWN_TIMEOUT` | `20000`          | How long a stop may take, in ms, see [shutdown](operations.md#shutdown)                           |
| `--plugin`           | `--plugins`      | `DM_PLUGINS`          | `[]`             | Plugins to load                                                                                   |
| `--log-level`        |                  | `DM_LOG_LEVEL`        | `notice`         | Log level: error, warn, notice, info, debug                                                       |
| `--logger`           |                  | `DM_LOGGER`           | `console`        | `console` or `file`, see [Logger](#logger---logger)                                               |
| `--log-file`         |                  | `DM_LOG_FILE`         | `error.log`      | File `--logger file` writes to                                                                    |
| `--debug`            |                  | `DM_DEBUG`            | `false`          | Name the failure in the 5xx answers of the error middleware and `serverError`; not for production |
| `--strict-options`   |                  | `DM_STRICT_OPTIONS`   | `false`          | Refuse an option or `DM_*` variable no declared option reads                                      |
| `--api-prefix`       |                  | `DM_API_PREFIX`       | `/api`           | API URL prefix                                                                                    |
| `--mail-domain`      | `--mail-domains` | `DM_MAIL_DOMAIN`      | `[]`             | Mail domains                                                                                      |
| `--schemas-path`     |                  | `DM_SCHEMAS_PATH`     | `static/schemas` | Path to JSON schemas                                                                              |

A schema file named by an option may extend another one, shipped or not, and
hold only the differences:
[extending a schema](../client-development/schemas/README.md#extending-a-schema).

## LDAP Connection

| CLI                          | Plural           | Env                      | Default                            | Description                                 |
| ---------------------------- | ---------------- | ------------------------ | ---------------------------------- | ------------------------------------------- |
| `--ldap-url`                 | `--ldap-urls`    | `DM_LDAP_URL`            | `ldap://localhost`                 | LDAP server URL(s)                          |
| `--ldap-dn`                  |                  | `DM_LDAP_DN`             |                                    | Bind DN (required)                          |
| `--ldap-pwd`                 |                  | `DM_LDAP_PWD`            |                                    | Password (required)                         |
| `--ldap-base`                |                  | `DM_LDAP_BASE`           |                                    | Base DN for searches (required)             |
| `--ldap-user-main-attribute` |                  | `DM_LDAP_USER_ATTRIBUTE` | `uid`                              | User identifier attribute                   |
| `--ldap-cache-max`           |                  | `DM_LDAP_CACHE_MAX`      | `1000`                             | Max cache entries                           |
| `--ldap-cache-ttl`           |                  | `DM_LDAP_CACHE_TTL`      | `0`                                | Search cache TTL (seconds), `0` disables it |
| `--ldap-pool-size`           |                  | `DM_LDAP_POOL_SIZE`      | `5`                                | Connection pool size                        |
| `--ldap-connection-ttl`      |                  | `DM_LDAP_CONNECTION_TTL` | `60`                               | Connection TTL (seconds)                    |
| `--user-class`               | `--user-classes` | `DM_USER_CLASSES`        | `top,twakeAccount,twakeWhitePages` | Default user objectClasses                  |

### The search cache

`--ldap-cache-ttl` holds the answers of non-paginated, base-scope searches —
single-entry lookups by DN — for that many seconds. It is **off by default**:
until the branch storing a result was repaired, nothing was ever cached, so no
deployment has run with it on, and a cache that silently serves stale entries
is not something to switch on for everyone at once.

Writes made through this service (add, modify, rename, move, delete) drop what
they change, the moved subtree included, and what the directory's overlays
change with them: the `memberOf` of the members a group gains or loses, and
the entries naming an entry renamed or deleted. Writes made anywhere else do
not: another replica of this service, an LSC synchronisation, a hand-run
`ldapmodify`. Each process caches on its own, and only its own writes drop what
it cached. Turn the cache on when this service is the only writer, or when
serving an entry up to `--ldap-cache-ttl` seconds old is acceptable; leave it
at `0` otherwise.

## Special Attributes

| CLI                        | Env                         | Default                 | Description            |
| -------------------------- | --------------------------- | ----------------------- | ---------------------- |
| `--mail-attribute`         | `DM_MAIL_ATTRIBUTE`         | `mail`                  | Email attribute        |
| `--quota-attribute`        | `DM_QUOTA_ATTRIBUTE`        | `mailQuotaSize`         | Quota attribute        |
| `--delegation-attribute`   | `DM_DELEGATION_ATTRIBUTE`   | `twakeDelegatedUsers`   | Delegation attribute   |
| `--alias-attribute`        | `DM_ALIAS_ATTRIBUTE`        | `mailAlternateAddress`  | Email alias attribute  |
| `--forward-attribute`      | `DM_FORWARD_ATTRIBUTE`      | `mailForwardingAddress` | Forward attribute      |
| `--display-name-attribute` | `DM_DISPLAY_NAME_ATTRIBUTE` | `displayName`           | Display name attribute |

## Plugin Options

### LDAP Plugins

#### `core/ldap/organizations`

| CLI                                  | Plural                        | Env                                   | Default                                  | Description                |
| ------------------------------------ | ----------------------------- | ------------------------------------- | ---------------------------------------- | -------------------------- |
| `--ldap-top-organization`            |                               | `DM_LDAP_TOP_ORGANIZATION`            |                                          | Top organization DN        |
| `--ldap-organization-class`          | `--ldap-organization-classes` | `DM_LDAP_ORGANIZATION_CLASSES`        | `top,organizationalUnit,twakeDepartment` | Organization objectClasses |
| `--ldap-organization-link-attribute` |                               | `DM_LDAP_ORGANIZATION_LINK_ATTRIBUTE` | `twakeDepartmentLink`                    | Link attribute             |
| `--ldap-organization-path-attribute` |                               | `DM_LDAP_ORGANIZATION_PATH_ATTRIBUTE` | `twakeDepartmentPath`                    | Path attribute             |
| `--ldap-organization-path-separator` |                               | `DM_LDAP_ORGANIZATION_PATH_SEPARATOR` | `/`                                      | Path separator             |
| `--ldap-organization-max-subnodes`   |                               | `DM_LDAP_ORGANIZATION_MAX_SUBNODES`   | `50`                                     | Max subnodes returned      |

#### `core/ldap/groups`

| CLI                                 | Plural            | Env                             | Default                            | Description                 |
| ----------------------------------- | ----------------- | ------------------------------- | ---------------------------------- | --------------------------- |
| `--ldap-group-base`                 |                   | `DM_LDAP_GROUP_BASE`            |                                    | Groups base DN              |
| `--ldap-groups-main-attribute`      |                   | `DM_LDAP_GROUPS_MAIN_ATTRIBUTE` | `cn`                               | Group identifier attribute  |
| `--group-class`                     | `--group-classes` | `DM_GROUP_CLASSES`              | `top,groupOfNames`                 | Group objectClasses         |
| `--groups-allow-unexistent-members` |                   | `DM_ALLOW_UNEXISTENT_MEMBERS`   | `false`                            | Allow non-existent members  |
| `--group-default-attributes`        |                   | `DM_GROUP_DEFAULT_ATTRIBUTES`   | `{}`                               | Default attributes (JSON)   |
| `--group-dummy-user`                |                   | `DM_GROUP_DUMMY_USER`           | `cn=fakeuser`                      | Dummy user for empty groups |
| `--group-schema`                    |                   | `DM_GROUP_SCHEMA`               | `static/schemas/twake/groups.json` | Group JSON schema path      |

#### `core/ldap/ruleGroups`

| CLI                               | Env                                | Default | Description                                                        |
| --------------------------------- | ---------------------------------- | ------- | ------------------------------------------------------------------ |
| `--rule-group-attribute`          | `DM_RULE_GROUP_ATTRIBUTE`          |         | Group attribute holding the rule (required)                        |
| `--rule-group-accounts`           | `DM_RULE_GROUP_ACCOUNTS`           |         | `pluralName` of the flat entity rules select (required)            |
| `--rule-group-recompute-interval` | `DM_RULE_GROUP_RECOMPUTE_INTERVAL` | `86400` | Seconds between full recomputes of every rule group (`0` disables) |

See [rule groups](plugins/ldap/rule-groups.md).

**Requires:** `core/ldap/groups`, `core/ldap/flatGeneric`, `core/ldap/onChange`, `--ldap-top-organization`

#### `core/ldap/externalUsersInGroups`

| CLI                         | Plural                      | Env                          | Default                         | Description                 |
| --------------------------- | --------------------------- | ---------------------------- | ------------------------------- | --------------------------- |
| `--external-members-branch` |                             | `DM_EXTERNAL_MEMBERS_BRANCH` | `ou=contacts,dc=example,dc=com` | External contacts branch    |
| `--external-branch-class`   | `--external-branch-classes` | `DM_EXTERNAL_BRANCH_CLASSES` | `top,inetOrgPerson`             | External user objectClasses |

#### `core/ldap/flatGeneric`

| CLI                       | Plural                | Env                        | Default | Description                                                                                                                           |
| ------------------------- | --------------------- | -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `--ldap-flat-schema`      | `--ldap-flat-schemas` | `DM_LDAP_FLAT_SCHEMA`      | `[]`    | Entity schema path(s)                                                                                                                 |
| `--ldap-flat-auto-repair` |                       | `DM_LDAP_FLAT_AUTO_REPAIR` | `true`  | Add the auxiliary class a write needs to an entry lacking it — [details](plugins/ldap/flat-generic.md#entries-created-by-other-tools) |

#### `core/ldap/bulkImport`

| CLI                           | Env                            | Default    | Description              |
| ----------------------------- | ------------------------------ | ---------- | ------------------------ |
| `--bulk-import-schemas`       | `DM_BULK_IMPORT_SCHEMAS`       |            | Bulk import schemas path |
| `--bulk-import-max-file-size` | `DM_BULK_IMPORT_MAX_FILE_SIZE` | `10485760` | Max file size (bytes)    |
| `--bulk-import-batch-size`    | `DM_BULK_IMPORT_BATCH_SIZE`    | `100`      | Batch size               |

#### `core/ldap/trash`

| CLI                      | Env                       | Default | Description                                 |
| ------------------------ | ------------------------- | ------- | ------------------------------------------- |
| `--trash-base`           | `DM_TRASH_BASE`           |         | Trash container DN                          |
| `--trash-watched-bases`  | `DM_TRASH_WATCHED_BASES`  |         | `;`-separated DNs to watch                  |
| `--trash-add-metadata`   | `DM_TRASH_ADD_METADATA`   | `true`  | Add deletion metadata                       |
| `--trash-auto-create`    | `DM_TRASH_AUTO_CREATE`    | `true`  | Auto-create trash container                 |
| `--trash-retention-days` | `DM_TRASH_RETENTION_DAYS` | `30`    | Days before a trashed entry is purged       |
| `--trash-purge-interval` | `DM_TRASH_PURGE_INTERVAL` | `3600`  | Seconds between purge passes (`0` disables) |

#### `core/ldap/trashApi`

List, restore and purge trashed entries, see [trash](plugins/ldap/trash.md#listing-restoring-and-purging). No options of its own; it reads `--trash-base` and `--trash-retention-days` above, and uses `core/storage` when loaded to record what a restore needs.

#### `core/ldap/audit`

Record one entry per directory write for the console History view, see [audit](plugins/ldap/audit.md). Disabled by default; emits a winston stream, and backs a queryable History endpoint only when a PostgreSQL URL is configured.

| CLI                      | Env                       | Default         | Description                                                             |
| ------------------------ | ------------------------- | --------------- | ----------------------------------------------------------------------- |
| `--audit-enabled`        | `DM_AUDIT_ENABLED`        | `false`         | Record audit entries; the plugin does nothing while off                 |
| `--audit-postgres-url`   | `DM_AUDIT_POSTGRES_URL`   |                 | PostgreSQL URL for the queryable sink and History endpoint (needs `pg`) |
| `--audit-table`          | `DM_AUDIT_TABLE`          | `audit_history` | Table for the sink, as `schema.table` or `table`                        |
| `--audit-retention-days` | `DM_AUDIT_RETENTION_DAYS` | `365`           | Days a record is kept before the daily sweep prunes it                  |

#### `core/ldap/passwordPolicy`

Policy management, password status and lockouts, see [password policy](plugins/ldap/password-policy.md).

| CLI                             | Env                              | Default       | Description                                                                                 |
| ------------------------------- | -------------------------------- | ------------- | ------------------------------------------------------------------------------------------- |
| `--ppolicy-default-dn`          | `DM_PPOLICY_DEFAULT_DN`          |               | Default policy, [needed with several](plugins/ldap/password-policy.md#which-policy-applies) |
| `--ppolicy-base`                | `DM_PPOLICY_BASE`                | `--ldap-base` | Where policies are looked for and created                                                   |
| `--ppolicy-warn-days`           | `DM_PPOLICY_WARN_DAYS`           | `14`          | Days before expiration to flag as "expiring soon"                                           |
| `--ppolicy-validate-complexity` | `DM_PPOLICY_VALIDATE_COMPLEXITY` | `false`       | Enable `POST /password/validate`                                                            |
| `--ppolicy-min-length`          | `DM_PPOLICY_MIN_LENGTH`          | `12`          | Minimum length checked by `/password/validate`                                              |
| `--ppolicy-require-uppercase`   | `DM_PPOLICY_REQUIRE_UPPERCASE`   | `true`        | Require an uppercase letter                                                                 |
| `--ppolicy-require-lowercase`   | `DM_PPOLICY_REQUIRE_LOWERCASE`   | `true`        | Require a lowercase letter                                                                  |
| `--ppolicy-require-digit`       | `DM_PPOLICY_REQUIRE_DIGIT`       | `true`        | Require a digit                                                                             |
| `--ppolicy-require-special`     | `DM_PPOLICY_REQUIRE_SPECIAL`     | `true`        | Require a special character                                                                 |

#### `core/ldap/onChange`

Monitors LDAP modifications and triggers hooks for attribute changes. No configuration options - uses [Special Attributes](#special-attributes) settings.

**Hooks triggered:**

- `onLdapChange` - Any LDAP modification
- `onLdapMailChange` - Mail attribute changes
- `onLdapQuotaChange` - Quota attribute changes
- `onLdapAliasChange` - Alias attribute changes
- `onLdapForwardChange` - Forward attribute changes
- `onLdapDisplayNameChange` - Display name changes (`--display-name-attribute`, else cn, else givenName and sn)

#### `core/ldap/departmentSync`

Maintains consistency of department links when organizations are renamed/moved: it recomputes the path of the organization and of its sub-organizations (those already holding one), then updates the link and path of the entries linked to any of them. The attributes are those the loaded schemas declare through the `organizationPath` and `organizationLink` roles, then the configured `--ldap-organization-path-attribute` and `--ldap-organization-link-attribute`. With [core/ldap/enterpriseRules](plugins/ldap/enterprise-rules.md) loaded, every other reference to the organization and to the entries below it follows too, see [Move Organization](plugins/ldap/organizations.md#move-organization). Needed by the move route of [core/ldap/organizations](#coreldaporganizations), which waits for it and refuses every move without it. No configuration options of its own - uses [core/ldap/organizations](#coreldaporganizations) settings.

#### `core/ldap/raw`

Read-only low-level browsing (root DSE, schema, entries). See [raw plugin](plugins/ldap/raw.md).

| CLI                           | Plural                         | Env                             | Default       | Description                                                          |
| ----------------------------- | ------------------------------ | ------------------------------- | ------------- | -------------------------------------------------------------------- |
| `--ldap-raw-base`             | `--ldap-raw-bases`             | `DM_LDAP_RAW_BASE`              | `--ldap-base` | Subtrees exposed by the API                                          |
| `--ldap-raw-hidden-attribute` | `--ldap-raw-hidden-attributes` | `DM_LDAP_RAW_HIDDEN_ATTRIBUTES` | `[]`          | Extra attributes never returned                                      |
| `--ldap-raw-show-secrets`     |                                | `DM_LDAP_RAW_SHOW_SECRETS`      | `false`       | Serve credential attributes                                          |
| `--ldap-raw-max-results`      |                                | `DM_LDAP_RAW_MAX_RESULTS`       | `200`         | Max entries per search/listing                                       |
| `--ldap-raw-schema-cache-ttl` |                                | `DM_LDAP_RAW_SCHEMA_CACHE_TTL`  | `3600`        | Schema cache lifetime (seconds), shared with the object class repair |

### Authentication Plugins

#### Common to every authentication plugin

| CLI                     | Plural                   | Env                       | Default | Description                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | ------------------------ | ------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--auth-path-prefix`    | `--auth-path-prefixes`   | `DM_AUTH_PATH_PREFIX`     | `[]`    | Restrict this plugin to these path prefixes                                                                                                                                                                                                                                                                                       |
| `--auth-trusted-origin` | `--auth-trusted-origins` | `DM_AUTH_TRUSTED_ORIGINS` | `[]`    | Origins (`https://host[:port]`, nothing after) besides `--base-url` a browser may send changes from, for `core/auth/llng`, `core/auth/openidconnect`, `core/auth/saml` and the `trusted-proxy` bypass of `core/auth/authzDynamic` (see [Cookie sessions and other sites](plugins/auth/README.md#cookie-sessions-and-other-sites)) |

Empty means the plugin guards every path. Scoping several instances to different prefixes lets one server serve populations that authenticate differently — see [Serving several populations from one server](plugins/auth/README.md#serving-several-populations-from-one-server), including the routes it can leave unauthenticated.

#### `core/auth/token`

| CLI            | Plural          | Env              | Default | Description           |
| -------------- | --------------- | ---------------- | ------- | --------------------- |
| `--auth-token` | `--auth-tokens` | `DM_AUTH_TOKENS` | `[]`    | Authentication tokens |

#### `core/auth/fake`

| CLI                | Env                 | Default | Description                                    |
| ------------------ | ------------------- | ------- | ---------------------------------------------- |
| `--auth-fake-user` | `DM_AUTH_FAKE_USER` |         | Identity every request is served as (required) |

Development only, refused with `NODE_ENV=production` — see [Fake Authentication](plugins/auth/fake.md).

#### `core/auth/totp`

| CLI                  | Plural         | Env                   | Default | Description                      |
| -------------------- | -------------- | --------------------- | ------- | -------------------------------- |
| `--auth-totp`        | `--auth-totps` | `DM_AUTH_TOTP`        | `[]`    | TOTP config (secret:name:digits) |
| `--auth-totp-window` |                | `DM_AUTH_TOTP_WINDOW` | `1`     | Validation window                |
| `--auth-totp-step`   |                | `DM_AUTH_TOTP_STEP`   | `30`    | Time step (seconds)              |

#### `core/auth/hmac`

| CLI                  | Plural         | Env                   | Default  | Description                          |
| -------------------- | -------------- | --------------------- | -------- | ------------------------------------ |
| `--auth-hmac`        | `--auth-hmacs` | `DM_AUTH_HMAC`        | `[]`     | HMAC config (service-id:secret:name) |
| `--auth-hmac-window` |                | `DM_AUTH_HMAC_WINDOW` | `120000` | Time window (ms)                     |

#### `core/auth/llng`

| CLI                      | Env                       | Default                              | Description                                                                                        |
| ------------------------ | ------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `--llng-ini`             | `DM_LLNG_INI`             | `/etc/lemonldap-ng/lemonldap-ng.ini` | LemonLDAP::NG config path                                                                          |
| `--llng-username-header` | `DM_LLNG_USERNAME_HEADER` |                                      | Header LLNG exports with the login, published as `req.userName` (see [llng](plugins/auth/llng.md)) |

#### `core/auth/openidconnect`

| CLI                                                | Env                                         | Default               | Description                                                                                                                                                                                      |
| -------------------------------------------------- | ------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--oidc-server`                                    | `DM_OIDC_SERVER`                            |                       | OIDC server URL                                                                                                                                                                                  |
| `--oidc-client-id`                                 | `DM_OIDC_CLIENT_ID`                         |                       | OIDC Client ID                                                                                                                                                                                   |
| `--oidc-client-secret`                             | `DM_OIDC_CLIENT_SECRET`                     |                       | OIDC Client Secret; required unless `--oidc-client-auth-method private_key_jwt`                                                                                                                  |
| `--oidc-client-auth-method`                        | `DM_OIDC_CLIENT_AUTH_METHOD`                | `client_secret_basic` | How the client authenticates to the token endpoint: `client_secret_basic`, `client_secret_post`, `client_secret_jwt`, `private_key_jwt` (see [OIDC](plugins/auth/oidc.md#client-authentication)) |
| `--oidc-client-assertion-signing-key`              | `DM_OIDC_CLIENT_ASSERTION_SIGNING_KEY`      |                       | PEM PKCS#8 or JWK signing the `private_key_jwt` assertion                                                                                                                                        |
| `--oidc-client-assertion-signing-key-file`         | `DM_OIDC_CLIENT_ASSERTION_SIGNING_KEY_FILE` |                       | Path to that key; exclusive with the inline option                                                                                                                                               |
| `--oidc-client-assertion-signing-alg`              | `DM_OIDC_CLIENT_ASSERTION_SIGNING_ALG`      |                       | Signature algorithm: `RS*`, `PS*`, `ES*` or `Ed25519`; required with a PEM                                                                                                                       |
| `--oidc-session-secret` / `--oidc-session-secrets` | `DM_OIDC_SESSION_SECRET`                    |                       | Key of the session cookie; required, and must differ from the client secret. Several values rotate sessions (see [OIDC](plugins/auth/oidc.md#session-key))                                       |
| `--oidc-username-claim`                            | `DM_OIDC_USERNAME_CLAIM`                    | `sub`                 | Claim naming the caller, published as `req.userName` (see [OIDC](plugins/auth/oidc.md))                                                                                                          |
| `--oidc-logout-origins`                            | `DM_OIDC_LOGOUT_ORIGINS`                    | `[]`                  | Kept for existing deployments; prefer `--auth-trusted-origin`. Its origins are trusted too, by this plugin only (see [OIDC](plugins/auth/oidc.md#logout))                                        |
| `--base-url`                                       | `DM_BASE_URL`                               |                       | Public URL for callbacks                                                                                                                                                                         |

For key material, the inline option and its `-file` form are exclusive: the
file is read once at startup and its contents trimmed. `--oidc-client-assertion-signing-key`
follows this convention, and so do the JWT decryption key options below.

#### `core/auth/saml`

Needs `--base-url`, above, and `core/storage`. See [SAML](plugins/auth/saml.md).

| CLI                         | Env                          | Default                     | Description                                                  |
| --------------------------- | ---------------------------- | --------------------------- | ------------------------------------------------------------ |
| `--saml-idp-metadata-file`  | `DM_SAML_IDP_METADATA_FILE`  |                             | Metadata of the identity provider; required                  |
| `--saml-private-key-file`   | `DM_SAML_PRIVATE_KEY_FILE`   |                             | PEM key of this server; required                             |
| `--saml-certificate-file`   | `DM_SAML_CERTIFICATE_FILE`   |                             | PEM certificate of that key; required                        |
| `--saml-entity-id`          | `DM_SAML_ENTITY_ID`          | base URL + `/saml/metadata` | Entity ID of this server                                     |
| `--saml-name-id-format`     | `DM_SAML_NAME_ID_FORMAT`     |                             | NameID format to ask for                                     |
| `--saml-user-attribute`     | `DM_SAML_USER_ATTRIBUTE`     |                             | Attribute published as `req.user`, instead of the NameID     |
| `--saml-username-attribute` | `DM_SAML_USERNAME_ATTRIBUTE` |                             | Attribute published as `req.userName`, instead of `req.user` |
| `--saml-session-lifetime`   | `DM_SAML_SESSION_LIFETIME`   | `28800`                     | Longest session, in seconds                                  |

#### `core/auth/jwt`

| CLI                                                                  | Env                                | Default          | Description                                                                                      |
| -------------------------------------------------------------------- | ---------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------ |
| `--jwt-issuer`                                                       | `DM_JWT_ISSUER`                    |                  | Expected issuer, whose discovery document names the JWKS; required unless `--jwt-issuers` is set |
| `--jwt-jwks-uri`                                                     | `DM_JWT_JWKS_URI`                  |                  | JWKS URL, instead of discovery                                                                   |
| `--jwt-secret` / `--jwt-secrets`                                     | `DM_JWT_SECRETS`                   | `[]`             | Shared secret(s) verifying HS\* tokens; exclusive with a JWKS                                    |
| `--jwt-decryption-key`                                               | `DM_JWT_DECRYPTION_KEY`            |                  | Private key (PEM or JWK) decrypting JWE tokens                                                   |
| `--jwt-decryption-key-file`                                          | `DM_JWT_DECRYPTION_KEY_FILE`       |                  | Path to that key; exclusive with the inline option                                               |
| `--jwt-key-management-algorithm` / `--jwt-key-management-algorithms` | `DM_JWT_KEY_MANAGEMENT_ALGORITHMS` | `[]`             | Accepted JWE `alg` values                                                                        |
| `--jwt-content-encryption` / `--jwt-content-encryptions`             | `DM_JWT_CONTENT_ENCRYPTIONS`       | `[]`             | Accepted JWE `enc` values                                                                        |
| `--jwt-encrypted-only`                                               | `DM_JWT_ENCRYPTED_ONLY`            | `false`          | Refuse a plain JWS; a decryption key is required                                                 |
| `--jwt-audience` / `--jwt-audiences`                                 | `DM_JWT_AUDIENCES`                 | `[]`             | Accepted audiences; empty, any                                                                   |
| `--jwt-algorithm` / `--jwt-algorithms`                               | `DM_JWT_ALGORITHMS`                | every asymmetric | Accepted algorithms; `none` refused, `HS*` needs `--jwt-secret`                                  |
| `--jwt-clock-tolerance`                                              | `DM_JWT_CLOCK_TOLERANCE`           | `30`             | Seconds of clock skew allowed                                                                    |
| `--jwt-identity-claim`                                               | `DM_JWT_IDENTITY_CLAIM`            | `client_id`      | Claim published as `req.user` and `req.userName`                                                 |
| `--jwt-allowed-client` / `--jwt-allowed-clients`                     | `DM_JWT_ALLOWED_CLIENTS`           | `[]`             | Clients allowed in; empty, any (see [JWT](plugins/auth/jwt.md))                                  |
| `--jwt-type`                                                         | `DM_JWT_TYPE`                      |                  | Required `typ` header, such as `at+jwt`; empty, not checked                                      |
| `--jwt-issuers`                                                      | `DM_JWT_ISSUERS`                   | `{}`             | Several trusted issuers, as JSON (see [JWT](plugins/auth/jwt.md#several-issuers))                |

#### `core/bcl`

Back-Channel Logout: a logout performed at the provider ends the session here
on the next request. Needs `core/storage`, and refuses to start without it —
see [Back-Channel Logout](plugins/auth/back-channel-logout.md).

| CLI               | Env                | Default  | Description                 |
| ----------------- | ------------------ | -------- | --------------------------- |
| `--bcl-retention` | `DM_BCL_RETENTION` | `604800` | Seconds a tombstone is kept |

### Authorization Plugins

#### Common to every authorization plugin

| CLI                       | Env                        | Default    | Description                                                                                                                                                                                                                       |
| ------------------------- | -------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--authz-unresolved-user` | `DM_AUTHZ_UNRESOLVED_USER` | `deny`     | What an authenticated identity the plugin cannot resolve means: `deny` refuses the operation, `allow` lets it through with a warning                                                                                              |
| `--authz-identity`        | `DM_AUTHZ_IDENTITY`        | `req.user` | Which value rules are keyed on: `req.user`, this server's identifier for the caller, or `req.userName`, the caller under a name a person would use. See [what a rule is keyed on](plugins/auth/README.md#what-a-rule-is-keyed-on) |
| `--authz-for`             | `DM_AUTHZ_FOR`             |            | The authentication plugins, by instance name, whose requests the plugin judges; unset, every authenticated request. Meant for a plugin's own overrides: `{"authz_for":["oidc"]}`                                                  |
| `--authz-combine`         | `DM_AUTHZ_COMBINE`         | `false`    | Let two plugins judging the LDAP operations of the same requests start together, as an AND                                                                                                                                        |

`--authz-unresolved-user` is read by the plugins that resolve an identity
before judging it — `core/auth/authzPerBranch` and `core/auth/authzLinid1`.
`core/auth/authzPerRoute` matches the identity as it stands and
`core/auth/authzDynamic` judges a token, so neither resolves anything and
neither reads it. A value other than `deny` or `allow` is refused at startup.

An **anonymous** request is not this case: it carries no identity, and every
authorization plugin skips it as before. This is about a caller the
authenticator admitted whose identity the authorization model cannot place —
`authzLinid1` looking up a `uid` that does not exist, typically because the
authenticator publishes something else. `allow` is the behaviour every plugin
had before 0.8.3, and it is an open door where `authzLinid1` is loaded: see
[the note](upgrading.md#an-identity-that-does-not-resolve-is-refused).

`--authz-for` and `--authz-combine` say how plugins loaded together compose:
without them, two plugins judging the LDAP operations of the same requests
are refused at startup — see [several authorization
plugins](plugins/auth/README.md#several-authorization-plugins).

`--authz-for` takes one name per occurrence: repeat it
(`--authz-for oidc --authz-for authToken`), or give the environment variable
a list (`DM_AUTHZ_FOR="oidc authToken"`). A second word after the value —
`--authz-for oidc authToken` — is refused rather than dropped, as it is after
every option taking a list.

`--authz-identity` is a different question, and the paragraphs above are not
about it: `core/auth/authzPerRoute` and the SCIM base map read it as well,
since a route rule and the base a SCIM operation is served from are keyed on
whichever of the two names it selects. A value other than `req.user` or
`req.userName` is refused at startup.

#### `core/auth/authzPerBranch`

| CLI                                | Env                                 | Default                                          | Description                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------- | ----------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--authz-per-branch-config`        | `DM_AUTHZ_PER_BRANCH_CONFIG`        | `{default:{read:true,write:false,delete:false}}` | Authorization config (JSON)                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--authz-per-branch-cache-ttl`     | `DM_AUTHZ_PER_BRANCH_CACHE_TTL`     | `60`                                             | Cache TTL (seconds)                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--ldap-group-member-attribute`    | `DM_LDAP_GROUP_MEMBER_ATTRIBUTE`    | `member`                                         | Attribute a group lists its members in                                                                                                                                                                                                                                                                                                                                                                                              |
| `--authz-filter-attached-entries`  | `DM_AUTHZ_FILTER_ATTACHED_ENTRIES`  | `false`                                          | Judge an attached entry by the organization it hangs off, and filter listings accordingly. Honoured by `authzPerBranch`; always on under `authzLinid1`; does nothing under `authzDynamic`.                                                                                                                                                                                                                                          |
| `--authz-transit-branch`           | `DM_AUTHZ_TRANSIT_BRANCH`           |                                                  | Organization entries are handed over through when they are judged by attachment: every administrator sees and may claim what is there, and puts an entry there with write on the organization it leaves. An entry attached to no organization counts as in transit only while this is set; without it, such an entry is judged on its parent branch. See [authzLinid1](plugins/auth/authz-linid1.md#transit-handing-an-entry-over). |
| `--authz-transit-origin-attribute` | `DM_AUTHZ_TRANSIT_ORIGIN_ATTRIBUTE` |                                                  | Attribute an entry put in transit keeps the organization it leaves in, removed when it is claimed. Empty records nothing; it must exist in the directory's schema. See [authzLinid1](plugins/auth/authz-linid1.md#where-an-entry-comes-from).                                                                                                                                                                                       |
| `--authz-transit-target-attribute` | `DM_AUTHZ_TRANSIT_TARGET_ATTRIBUTE` |                                                  | Attribute an entry in transit keeps the organization it is handed over to in; only an administrator writing that organization claims it. Set with `--authz-transit-note-attribute` or not at all, and with a transit branch; it must exist in the directory's schema. See [authzLinid1](plugins/auth/authz-linid1.md#handing-an-entry-over-to-an-organization).                                                                     |
| `--authz-transit-note-attribute`   | `DM_AUTHZ_TRANSIT_NOTE_ATTRIBUTE`   |                                                  | Attribute an entry in transit keeps a note for its addressee in, at most 500 characters. Set with `--authz-transit-target-attribute` or not at all. See [authzLinid1](plugins/auth/authz-linid1.md#handing-an-entry-over-to-an-organization).                                                                                                                                                                                       |
| `--authz-transit-target-base`      | `DM_AUTHZ_TRANSIT_TARGET_BASES`     |                                                  | Where any caller who may put an entry in transit searches the organization they hand it over to, by name and path only (`GET /api/v1/authz/transit-targets`). Repeatable; off by default, since it shows those names to every local administrator. Needs `--authz-transit-target-attribute` and `core/auth/authzScope`. See [authzLinid1](plugins/auth/authz-linid1.md#finding-the-addressee).                                      |

#### `core/auth/authzScope`

| CLI                    | Env                     | Default | Description                                                                                                                                                    |
| ---------------------- | ----------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--authz-scope-source` | `DM_AUTHZ_SCOPE_SOURCE` |         | The plugin, by instance name, that describes a caller's scope when several judge them; unset, the first loaded. See [authz-scope](plugins/auth/authz-scope.md) |

#### `core/auth/authzPerRoute`

| CLI                 | Env                   | Default | Description                                                            |
| ------------------- | --------------------- | ------- | ---------------------------------------------------------------------- |
| `--authz-per-route` | `DM_AUTHZ_PER_ROUTES` | `[]`    | Per-user route ACL rules (see [docs](plugins/auth/authz-per-route.md)) |

#### `core/auth/authzLinid1`

| CLI                                                             | Env                              | Default                   | Description                                                                                                                                                                                                                          |
| --------------------------------------------------------------- | -------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--authz-local-admin-attribute`                                 | `DM_AUTHZ_LOCAL_ADMIN_ATTRIBUTE` | `twakeLocalAdminLink`     | Local admin attribute                                                                                                                                                                                                                |
| `--authz-linid1-cache-ttl`                                      | `DM_AUTHZ_LINID1_CACHE_TTL`      | `300`                     | Seconds a user's resolved permissions are cached; a write touching the admin attribute clears the cache at once                                                                                                                      |
| `--authz-global-branch` / `--authz-global-branches`             | `DM_AUTHZ_GLOBAL_BRANCHES`       |                           | Branches outside the tree only the administrators of `--authz-global-organization` read and write, [details](plugins/auth/authz-linid1.md#global-branches)                                                                           |
| `--authz-global-write-branch` / `--authz-global-write-branches` | `DM_AUTHZ_GLOBAL_WRITE_BRANCHES` |                           | Branches outside the tree every administrator reads and only the administrators of `--authz-global-organization` write and delete in, [details](plugins/auth/authz-linid1.md#global-branches)                                        |
| `--authz-global-organization`                                   | `DM_AUTHZ_GLOBAL_ORGANIZATION`   | `--ldap-top-organization` | The organization holding the global branches and global write branches                                                                                                                                                               |
| `--authz-group-admin-attribute`                                 | `DM_AUTHZ_GROUP_ADMIN_ATTRIBUTE` |                           | Attribute on a group naming the organizations whose administrators manage their own members; empty means the delegation is off, [details](plugins/auth/authz-linid1.md#delegated-group-membership)                                   |
| `--authz-helpdesk-attribute`                                    | `DM_AUTHZ_HELPDESK_ATTRIBUTE`    |                           | Attribute on an organization naming the accounts holding the helpdesk role (read, reset password, lock/unlock, set state to enabled or disabled); empty means off, [details](plugins/auth/authz-linid1.md#helpdesk-and-reader-roles) |
| `--authz-reader-attribute`                                      | `DM_AUTHZ_READER_ATTRIBUTE`      |                           | Attribute on an organization naming the accounts holding the reader role (read and export, no write); empty means off, [details](plugins/auth/authz-linid1.md#helpdesk-and-reader-roles)                                             |

### Security Plugins

#### `core/auth/rateLimit`

| CLI                      | Env                       | Default  | Description                    |
| ------------------------ | ------------------------- | -------- | ------------------------------ |
| `--rate-limit-window-ms` | `DM_RATE_LIMIT_WINDOW_MS` | `900000` | Time window (ms, 15 min)       |
| `--rate-limit-max`       | `DM_RATE_LIMIT_MAX`       | `100`    | Max failed attempts per window |

#### `core/auth/crowdsec`

| CLI                    | Env                     | Default                              | Description         |
| ---------------------- | ----------------------- | ------------------------------------ | ------------------- |
| `--crowdsec-url`       | `DM_CROWDSEC_URL`       | `http://localhost:8080/v1/decisions` | CrowdSec API URL    |
| `--crowdsec-api-key`   | `DM_CROWDSEC_API_KEY`   |                                      | CrowdSec API key    |
| `--crowdsec-cache-ttl` | `DM_CROWDSEC_CACHE_TTL` | `60`                                 | Cache TTL (seconds) |

#### `core/auth/trustedProxy`

| CLI                           | Plural              | Env                            | Default     | Description            |
| ----------------------------- | ------------------- | ------------------------------ | ----------- | ---------------------- |
| `--trusted-proxy`             | `--trusted-proxies` | `DM_TRUSTED_PROXIES`           | `[]`        | Trusted proxy IPs/CIDR |
| `--trusted-proxy-auth-header` |                     | `DM_TRUSTED_PROXY_AUTH_HEADER` | `Auth-User` | User header name       |

### Twake Integration Plugins

#### `core/twake/james`

| CLI                               | Plural                          | Env                                | Default                 | Description                                                                                                                              |
| --------------------------------- | ------------------------------- | ---------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `--james-webadmin-url`            |                                 | `DM_JAMES_WEBADMIN_URL`            | `http://localhost:8000` | James WebAdmin API URL                                                                                                                   |
| `--james-webadmin-token`          |                                 | `DM_JAMES_WEBADMIN_TOKEN`          |                         | James authentication token                                                                                                               |
| `--james-signature-template`      |                                 | `DM_JAMES_SIGNATURE_TEMPLATE`      |                         | Email signature template                                                                                                                 |
| `--james-concurrency`             |                                 | `DM_JAMES_CONCURRENCY`             | `10`                    | James API concurrency                                                                                                                    |
| `--james-init-delay`              |                                 | `DM_JAMES_INIT_DELAY`              | `1000`                  | Init delay (ms)                                                                                                                          |
| `--james-retry-attempts`          |                                 | `DM_JAMES_RETRY_ATTEMPTS`          | `5`                     | Attempts per user call                                                                                                                   |
| `--james-retry-delay`             |                                 | `DM_JAMES_RETRY_DELAY`             | `1000`                  | Base retry delay (ms)                                                                                                                    |
| `--james-mailing-list-branch`     | `--james-mailing-list-branches` | `DM_JAMES_MAILING_LIST_BRANCHES`   | `[]`                    | Branches refused to team mailboxes                                                                                                       |
| `--james-mailbox-type-attribute`  |                                 | `DM_JAMES_MAILBOX_TYPE_ATTRIBUTE`  | `twakeMailboxType`      | Mailbox type attribute                                                                                                                   |
| `--james-sync-forwards`           |                                 | `DM_JAMES_SYNC_FORWARDS`           | `false`                 | Copy LDAP forwards to Twake Mail — [details](plugins/integrations/james-mail.md#forwards)                                                |
| `--james-team-mailbox-any-domain` |                                 | `DM_JAMES_TEAM_MAILBOX_ANY_DOMAIN` | `false`                 | Let team mailboxes hold members of any domain — [details](plugins/integrations/james-mailboxes.md#members-belong-to-the-mailboxs-domain) |
| `--ldap-concurrency`              |                                 | `DM_LDAP_CONCURRENCY`              | `10`                    | LDAP operations concurrency                                                                                                              |

The wait before each retry grows with the attempt, so the total wait is `--james-retry-delay` × n(n−1)/2 for n attempts: 10 s with the defaults, 190 s with 20 attempts.

#### `core/twake/migrationProxy`

Keeps the migrated-users list of the Twake Mail migration proxy in step with the accounts, [details](plugins/integrations/mail-migration.md).

| CLI                                | Plural                       | Env                                 | Default | Description                                                      |
| ---------------------------------- | ---------------------------- | ----------------------------------- | ------- | ---------------------------------------------------------------- |
| `--migration-proxy-url`            |                              | `DM_MIGRATION_PROXY_URL`            |         | Webadmin URL of the proxy (required)                             |
| `--migration-proxy-token`          |                              | `DM_MIGRATION_PROXY_TOKEN`          |         | Bearer token                                                     |
| `--migration-proxy-branch`         | `--migration-proxy-branches` | `DM_MIGRATION_PROXY_BRANCHES`       | `[]`    | Branches whose entries are followed, `;`-separated (required)    |
| `--migration-proxy-concurrency`    |                              | `DM_MIGRATION_PROXY_CONCURRENCY`    | `10`    | Calls to the proxy at once                                       |
| `--migration-proxy-retry-attempts` |                              | `DM_MIGRATION_PROXY_RETRY_ATTEMPTS` | `5`     | Attempts in all of a call the proxy answers 500, 502, 503 or 504 |
| `--migration-proxy-retry-delay`    |                              | `DM_MIGRATION_PROXY_RETRY_DELAY`    | `1000`  | Base retry delay (ms), growing with the attempt                  |

#### `core/twake/calendar`

Formerly `core/twake/calendarResources`, still accepted as a deprecated alias.

| CLI                               | Env                                | Default                 | Description                   |
| --------------------------------- | ---------------------------------- | ----------------------- | ----------------------------- |
| `--calendar-webadmin-url`         | `DM_CALENDAR_WEBADMIN_URL`         | `http://localhost:8080` | Calendar API URL              |
| `--calendar-webadmin-token`       | `DM_CALENDAR_WEBADMIN_TOKEN`       |                         | Calendar authentication token |
| `--calendar-concurrency`          | `DM_CALENDAR_CONCURRENCY`          | `10`                    | API concurrency               |
| `--calendar-resource-base`        | `DM_CALENDAR_RESOURCE_BASE`        |                         | Resource base DN              |
| `--calendar-resource-objectclass` | `DM_CALENDAR_RESOURCE_OBJECTCLASS` |                         | Resource objectClass          |
| `--calendar-resource-creator`     | `DM_CALENDAR_RESOURCE_CREATOR`     | `admin@example.com`     | Resource creator              |
| `--calendar-resource-domain`      | `DM_CALENDAR_RESOURCE_DOMAIN`      |                         | Resource domain               |
| `--calendar-firstname-attribute`  | `DM_CALENDAR_FIRSTNAME_ATTRIBUTE`  | `givenName`             | Registered user first name    |
| `--calendar-lastname-attribute`   | `DM_CALENDAR_LASTNAME_ATTRIBUTE`   | `sn`                    | Registered user last name     |

#### `core/twake/applicativeAccounts`

| CLI                               | Plural                             | Env                                 | Default            | Description                                            |
| --------------------------------- | ---------------------------------- | ----------------------------------- | ------------------ | ------------------------------------------------------ |
| `--applicative-account-base`      |                                    | `DM_APPLICATIVE_ACCOUNT_BASE`       |                    | Applicative accounts base DN                           |
| `--max-app-accounts`              |                                    | `DM_MAX_APP_ACCOUNTS`               | `5`                | Max accounts per user                                  |
| `--app-accounts-user-attribute`   |                                    | `DM_APP_ACCOUNTS_USER_ATTRIBUTE`    | the mail attribute | Attribute the `:user` of the routes is matched against |
| `--applicative-account-attribute` | `--applicative-account-attributes` | `DM_APPLICATIVE_ACCOUNT_ATTRIBUTES` | _(see below)_      | Attributes copied from the user entry                  |
| `--ldap-operational-attribute`    | `--ldap-operational-attributes`    | `DM_LDAP_OPERATIONAL_ATTRIBUTES`    | _(see below)_      | Operational attributes to exclude                      |

Default copied attributes: `objectClass`, `cn`, `sn`, `givenName`, `displayName`, `description` — plus the configured mail attribute, always.

This is an **allowlist**: an attribute the user entry carries but that is not
named here is not copied into the applicative branch. That branch is only ever
read to bind with `uid` and `userPassword`, so anything else has no reason to
be duplicated there — and a new attribute added to the user schema later stays
out unless someone opts in.

Default operational attributes: `dn`, `controls`, `structuralObjectClass`, `entryUUID`, `entryDN`, `subschemaSubentry`, `modifyTimestamp`, `modifiersName`, `createTimestamp`, `creatorsName`, `userPassword`

Operational attributes are only used when an applicative entry is **recreated
from its own current state** (on a mail change): they are what the directory
generates and would refuse on an `add`. `userPassword` is in that list on
purpose — a mail change forces every client to be reconfigured anyway, so app
accounts are deliberately reissued without a password.

#### `core/twake/appAccountsConsistency`

Automatically creates/updates/deletes applicative account entries when users are created/modified/deleted. No configuration options - uses [core/twake/applicativeAccounts](#coretwakeapplicativeaccounts) settings.

**Requires:** `core/ldap/onChange`

#### `core/twake/lifecycleEvents`

| CLI                                      | Env                                       | Default                      | Description                                                                                                      |
| ---------------------------------------- | ----------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `--twake-lifecycle-role-attribute`       | `DM_TWAKE_LIFECYCLE_ROLE_ATTRIBUTE`       |                              | Role attribute                                                                                                   |
| `--twake-lifecycle-lock-attribute`       | `DM_TWAKE_LIFECYCLE_LOCK_ATTRIBUTE`       | `--scim-user-lock-attribute` | Lock attribute                                                                                                   |
| `--twake-lifecycle-lock-value`           | `DM_TWAKE_LIFECYCLE_LOCK_VALUE`           | see description              | Value marking an account locked: SCIM's with SCIM's attribute, required with another than `pwdAccountLockedTime` |
| `--twake-lifecycle-deleted-attribute`    | `DM_TWAKE_LIFECYCLE_DELETED_ATTRIBUTE`    |                              | Attribute marking a tombstone                                                                                    |
| `--twake-lifecycle-deleted-value`        | `DM_TWAKE_LIFECYCLE_DELETED_VALUE`        | `TRUE`                       | Value marking a tombstone                                                                                        |
| `--twake-lifecycle-deleted-at-attribute` | `DM_TWAKE_LIFECYCLE_DELETED_AT_ATTRIBUTE` |                              | Deletion date attribute                                                                                          |
| `--twake-lifecycle-disable-at-attribute` | `DM_TWAKE_LIFECYCLE_DISABLE_AT_ATTRIBUTE` |                              | Disable date attribute for the schedule; overrides the `accountDisableDate` schema role when set                 |
| `--twake-lifecycle-deleted-at-format`    | `DM_TWAKE_LIFECYCLE_DELETED_AT_FORMAT`    | `iso8601`                    | `iso8601` or `generalizedTime`                                                                                   |
| `--twake-lifecycle-rules`                | `DM_TWAKE_LIFECYCLE_RULES`                |                              | Rules: a JSON file, or the JSON itself                                                                           |
| `--twake-lifecycle-member-attribute`     | `DM_TWAKE_LIFECYCLE_MEMBER_ATTRIBUTE`     | `member`                     | Attribute holding a group's members                                                                              |

See [lifecycle events](plugins/integrations/lifecycle-events.md).

**Requires:** `core/ldap/onChange`, `core/rabbitmq`

#### `core/twake/lifecycleSchedule`

| CLI                                   | Env                                    | Default | Description                                                                                            |
| ------------------------------------- | -------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `--twake-lifecycle-schedule-enabled`  | `DM_TWAKE_LIFECYCLE_SCHEDULE_ENABLED`  | `false` | Run the scheduled task (off by default)                                                                |
| `--twake-lifecycle-schedule-interval` | `DM_TWAKE_LIFECYCLE_SCHEDULE_INTERVAL` | `3600`  | Seconds between runs (an hour by default)                                                              |
| `--twake-lifecycle-reminder-days`     | `DM_TWAKE_LIFECYCLE_REMINDER_DAYS`     |         | Days ahead of a disable or deletion date a reminder event is raised, e.g. `30,7`; needs `core/storage` |

The disable date attribute is `--twake-lifecycle-disable-at-attribute`, or the
`accountDisableDate` schema role; the deletion date attribute is the
`accountExpiry` schema role. An account's own reminder delays are in the
attribute carrying the optional `accountReminderDays` role.

See [scheduled lifecycle actions](plugins/twake/lifecycle-schedule.md).

#### `core/twake/instances`

| CLI                                              | Env                                               | Default                               | Description                                               |
| ------------------------------------------------ | ------------------------------------------------- | ------------------------------------- | --------------------------------------------------------- |
| `--twake-instance-dn`                            | `DM_TWAKE_INSTANCE_DN`                            | `[]`                                  | DN expressions of the accounts to equip                   |
| `--twake-instance-skip-attribute`                | `DM_TWAKE_INSTANCE_SKIP_ATTRIBUTE`                |                                       | Attribute marking an account with no instance             |
| `--twake-instance-skip-value`                    | `DM_TWAKE_INSTANCE_SKIP_VALUE`                    |                                       | Its value                                                 |
| `--twake-instance-provider`                      | `DM_TWAKE_INSTANCE_PROVIDER`                      | `cloudery`                            | `cloudery` or `cozy-stack`                                |
| `--twake-instance-id`                            | `DM_TWAKE_INSTANCE_ID`                            | `{uid}`                               | Instance id template                                      |
| `--twake-instance-slug-dashes`                   | `DM_TWAKE_INSTANCE_SLUG_DASHES`                   | `auto`                                | A Cloudery needs no dash, the default; see below          |
| `--twake-instance-slug-numbered`                 | `DM_TWAKE_INSTANCE_SLUG_NUMBERED`                 | `false`                               | Number a slug another account holds, see below            |
| `--twake-instance-fqdn-attribute`                | `DM_TWAKE_INSTANCE_FQDN_ATTRIBUTE`                | `twakeWorkspaceUrl`                   | Address attribute                                         |
| `--twake-instance-sent-attribute`                | `DM_TWAKE_INSTANCE_SENT_ATTRIBUTE`                | `twakeCreatedEventAt`                 | Date the creation event was sent                          |
| `--twake-instance-locale`                        | `DM_TWAKE_INSTANCE_LOCALE`                        | `en`, `fr` with cozy-stack            | Locale when the entry has none                            |
| `--twake-instance-timeout`                       | `DM_TWAKE_INSTANCE_TIMEOUT`                       | `30000`                               | Milliseconds a provider call may take                     |
| `--twake-instance-cloudery-url`                  | `DM_TWAKE_INSTANCE_CLOUDERY_URL`                  |                                       | Cloudery API                                              |
| `--twake-instance-cloudery-token`                | `DM_TWAKE_INSTANCE_CLOUDERY_TOKEN`                |                                       | Its token                                                 |
| `--twake-instance-cloudery-domain`               | `DM_TWAKE_INSTANCE_CLOUDERY_DOMAIN`               |                                       | Domain of the instances                                   |
| `--twake-instance-cloudery-offer`                | `DM_TWAKE_INSTANCE_CLOUDERY_OFFER`                | `b2b_twake_default`                   | Offer of an account's instance, or one per DN expression  |
| `--twake-instance-cloudery-organization-offer`   | `DM_TWAKE_INSTANCE_CLOUDERY_ORGANIZATION_OFFER`   |                                       | Offer of an organization's instance                       |
| `--twake-instance-cloudery-oidc`                 | `DM_TWAKE_INSTANCE_CLOUDERY_OIDC`                 | `slug`                                | OIDC id of a Cloudery instance: `slug` or `uid`           |
| `--twake-instance-cozy-url`                      | `DM_TWAKE_INSTANCE_COZY_URL`                      |                                       | cozy-stack admin API                                      |
| `--twake-instance-cozy-user`                     | `DM_TWAKE_INSTANCE_COZY_USER`                     | `admin`                               | Its user                                                  |
| `--twake-instance-cozy-passphrase`               | `DM_TWAKE_INSTANCE_COZY_PASSPHRASE`               |                                       | Its passphrase                                            |
| `--twake-instance-cozy-domain`                   | `DM_TWAKE_INSTANCE_COZY_DOMAIN`                   |                                       | Domain of the instances                                   |
| `--twake-instance-cozy-context`                  | `DM_TWAKE_INSTANCE_COZY_CONTEXT`                  | `default`                             | cozy-stack context                                        |
| `--twake-instance-cozy-apps`                     | `DM_TWAKE_INSTANCE_COZY_APPS`                     | `home,drive,settings,notes,dataproxy` | Apps installed on a new instance                          |
| `--twake-instance-cozy-org-id`                   | `DM_TWAKE_INSTANCE_COZY_ORG_ID`                   |                                       | Organization id when the DN gives none                    |
| `--twake-instance-cozy-org-domain`               | `DM_TWAKE_INSTANCE_COZY_ORG_DOMAIN`               |                                       | Organization domain when the DN gives none                |
| `--twake-instance-auth-exchange`                 | `DM_TWAKE_INSTANCE_AUTH_EXCHANGE`                 | `auth`                                | Exchange of account events                                |
| `--twake-instance-b2b-exchange`                  | `DM_TWAKE_INSTANCE_B2B_EXCHANGE`                  | `b2b`                                 | Exchange of organization events                           |
| `--twake-instance-user-created-key`              | `DM_TWAKE_INSTANCE_USER_CREATED_KEY`              | `user.created`                        | Routing key of an account's creation                      |
| `--twake-instance-organization-created-key`      | `DM_TWAKE_INSTANCE_ORGANIZATION_CREATED_KEY`      | `organization.created`                | Routing key of an organization's creation                 |
| `--twake-instance-workplace-created-key`         | `DM_TWAKE_INSTANCE_WORKPLACE_CREATED_KEY`         | `workplace.created`                   | Routing key the Cloudery announces on                     |
| `--twake-instance-queue`                         | `DM_TWAKE_INSTANCE_QUEUE`                         | `workplace.created.ldap-rest`         | Queue shared by the replicas                              |
| `--twake-instance-organization-base`             | `DM_TWAKE_INSTANCE_ORGANIZATION_BASE`             |                                       | Branch of the organization entries                        |
| `--twake-instance-organization-id-attribute`     | `DM_TWAKE_INSTANCE_ORGANIZATION_ID_ATTRIBUTE`     | `ou`                                  | Attribute holding an organization's id                    |
| `--twake-instance-organization-domain-attribute` | `DM_TWAKE_INSTANCE_ORGANIZATION_DOMAIN_ATTRIBUTE` | `twakeDomain`                         | Attribute holding an organization's domain                |
| `--twake-instance-organization-name-attribute`   | `DM_TWAKE_INSTANCE_ORGANIZATION_NAME_ATTRIBUTE`   | `description`                         | Attribute holding an organization's name                  |
| `--twake-instance-organization-fqdn-attribute`   | `DM_TWAKE_INSTANCE_ORGANIZATION_FQDN_ATTRIBUTE`   |                                       | Address attribute of an organization (empty: not written) |

A Cloudery deployment needs no dash in slugs, the default with `cloudery`:
the Cloudery takes `[a-z0-9]` only, so `--twake-instance-slug-dashes auto`
keeps no `-` with it, and a uid like `jean-claude.dusse` gets an instance.
With cozy-stack `auto` keeps the `-`; `false` drops it for a cozy-stack with
flat subdomains, which refuses a `-` in an instance's first label, and `true`
keeps it whatever the provider. A slug is cut to the 30 characters the
Cloudery takes, or to a DNS label's 63 with cozy-stack.

Changing the setting changes the slug, hence the address, of an account whose
slug holds a `-`. An address the other setting gives is still the account's:
it is asked about, as the slug's and its numbered forms are, when no other
entry holds it, and with cozy-stack the delete destroys the instance there.
An account that has no address yet gets the new slug.
`core/twake/clouderyProvision` reads the setting too.

`--twake-instance-slug-numbered` gives an account whose slug another account
holds `slug2`, or the first of `slug3` to `slug99` free or already its own,
rather than refuse it the instance. An address at such a slug is always asked
about, never taken as is, and only when no other entry holds it. It is
recognised whatever the setting says, so turning it off later strands no
numbered account: its address is still confirmed, and with cozy-stack its delete
destroys its numbered instance.

`--twake-instance-cloudery-oidc uid` gives a Cloudery instance the account's
`uid` as OIDC id, as cozy-stack instances have it, rather than its slug: the
`sub` an OpenID Provider gives naturally. The Cloudery then tells apart two
`uid`s that reduce to one slug too. A delivery that gives the slug as `sub`, a
LemonLDAP macro for instance, can give the `uid` instead. The default, `slug`,
is what the instances created so far carry: changing it on a deployment that
has instances makes their OIDC id no longer the one asked about, and they are
refused as someone else's.

See [instances](plugins/integrations/instances.md).

**Requires:** `core/rabbitmq`

#### `core/twake/accountServices`

Loaded by `core/twake/james`, `core/twake/calendar` and `core/twake/instances`.

| CLI                                | Env                                 | Default | Description                                |
| ---------------------------------- | ----------------------------------- | ------- | ------------------------------------------ |
| `--twake-account-services-timeout` | `DM_TWAKE_ACCOUNT_SERVICES_TIMEOUT` | `5000`  | Milliseconds each service's state may take |

See [account services](plugins/integrations/account-services.md).

#### `core/twake/tombstone`

Reads the `--twake-lifecycle-*` attributes above, and:

| CLI                                  | Env                                   | Default             | Description                               |
| ------------------------------------ | ------------------------------------- | ------------------- | ----------------------------------------- |
| `--twake-lifecycle-reason-attribute` | `DM_TWAKE_LIFECYCLE_REASON_ATTRIBUTE` |                     | Deletion reason attribute                 |
| `--twake-tombstone-dn`               | `DM_TWAKE_TOMBSTONE_DN`               | `[]`                | DN patterns of entries kept as tombstones |
| `--twake-tombstone-default-reason`   | `DM_TWAKE_TOMBSTONE_DEFAULT_REASON`   | `deleted`           | Reason when none is given                 |
| `--twake-tombstone-reason-header`    | `DM_TWAKE_TOMBSTONE_REASON_HEADER`    | `x-deletion-reason` | Request header carrying the reason        |
| `--twake-tombstone-reasons`          | `DM_TWAKE_TOMBSTONE_REASONS`          | `[]`                | Accepted reasons (empty: any)             |
| `--twake-tombstone-clear-attributes` | `DM_TWAKE_TOMBSTONE_CLEAR_ATTRIBUTES` | `[]`                | Attributes removed from a tombstone       |
| `--twake-tombstone-erase-min-age`    | `DM_TWAKE_TOMBSTONE_ERASE_MIN_AGE`    | `2592000`           | Seconds before a tombstone may be erased  |
| `--twake-tombstone-group-bases`      | `DM_TWAKE_TOMBSTONE_GROUP_BASES`      | `--ldap-group-base` | Where memberships are removed at erase    |

See [tombstone](plugins/integrations/tombstone.md).

#### `core/twake/groups`

Extends `core/ldap/groups`, whose options it reads too.

| CLI                                           | Env                                            | Default            | Description                                           |
| --------------------------------------------- | ---------------------------------------------- | ------------------ | ----------------------------------------------------- |
| `--twake-group-base`                          | `DM_TWAKE_GROUP_BASE`                          |                    | Group branch of an organization, holding `{org}` once |
| `--twake-group-user-base`                     | `DM_TWAKE_GROUP_USER_BASE`                     |                    | User branch of an organization, holding `{org}` once  |
| `--twake-group-organization-dn`               | `DM_TWAKE_GROUP_ORGANIZATION_DN`               |                    | Organization entry, with `{org}` (empty: not checked) |
| `--twake-group-organization-status-attribute` | `DM_TWAKE_GROUP_ORGANIZATION_STATUS_ATTRIBUTE` | `twakeOrgStatus`   | Organization status attribute                         |
| `--twake-group-organization-deleted-value`    | `DM_TWAKE_GROUP_ORGANIZATION_DELETED_VALUE`    | `deleted`          | Status of a deleted organization                      |
| `--twake-group-display-name-attribute`        | `DM_TWAKE_GROUP_DISPLAY_NAME_ATTRIBUTE`        | `twakeDisplayName` | Group display name attribute                          |
| `--twake-group-color-attribute`               | `DM_TWAKE_GROUP_COLOR_ATTRIBUTE`               | `twakeGroupColor`  | Group color attribute                                 |
| `--twake-group-created-at-attribute`          | `DM_TWAKE_GROUP_CREATED_AT_ATTRIBUTE`          | `twakeCreatedAt`   | Group creation date attribute                         |
| `--twake-group-max-page-limit`                | `DM_TWAKE_GROUP_MAX_PAGE_LIMIT`                | `1000`             | Largest page, and most users added at once            |
| `--twake-group-member-fields`                 | `DM_TWAKE_GROUP_MEMBER_FIELDS`                 | `{}`               | Member profile fields over the defaults, as JSON      |

See [groups](plugins/integrations/groups.md).

#### `core/twake/spaces`

Requires `core/twake/groups`, whose options it reads for users, groups and the
organization entry, and `core/ldap/onChange`; with `--rabbitmq-url`, it
requires `core/rabbitmq` and reads the organization domain from
`--twake-instance-organization-domain-attribute`.

| CLI                                    | Env                                     | Default                                | Description                                           |
| -------------------------------------- | --------------------------------------- | -------------------------------------- | ----------------------------------------------------- |
| `--twake-space-base`                   | `DM_TWAKE_SPACE_BASE`                   |                                        | Space branch of an organization, holding `{org}` once |
| `--twake-space-class`                  | `DM_TWAKE_SPACE_CLASS`                  | `top,twakeSpace`                       | Object classes of a space                             |
| `--twake-space-display-name-attribute` | `DM_TWAKE_SPACE_DISPLAY_NAME_ATTRIBUTE` | `twakeDisplayName`                     | Space name attribute                                  |
| `--twake-space-admin-attribute`        | `DM_TWAKE_SPACE_ADMIN_ATTRIBUTE`        | `twakeSpaceAdmin`                      | DNs holding the admin role                            |
| `--twake-space-editor-attribute`       | `DM_TWAKE_SPACE_EDITOR_ATTRIBUTE`       | `twakeSpaceEditor`                     | DNs holding the editor role                           |
| `--twake-space-viewer-attribute`       | `DM_TWAKE_SPACE_VIEWER_ATTRIBUTE`       | `twakeSpaceViewer`                     | DNs holding the viewer role                           |
| `--twake-space-user-role-attribute`    | `DM_TWAKE_SPACE_USER_ROLE_ATTRIBUTE`    |                                        | User attribute holding `<space id>:<role>`, if set    |
| `--twake-space-exchange`               | `DM_TWAKE_SPACE_EXCHANGE`               | `space`                                | Topic exchange of the space events                    |
| `--twake-space-sync-queue`             | `DM_TWAKE_SPACE_SYNC_QUEUE`             | `twake.space.sync.requested.ldap-rest` | Queue of the space sync requests                      |

See [spaces](plugins/integrations/spaces.md).

### Utility Plugins

#### `core/static`

| CLI                      | Env                       | Default                  | Description                                            |
| ------------------------ | ------------------------- | ------------------------ | ------------------------------------------------------ |
| `--static-path`          | `DM_STATIC_PATH`          | `static`                 | Static files directory                                 |
| `--static-name`          | `DM_STATIC_NAME`          | `static`                 | URL path prefix                                        |
| `--static-csp`           | `DM_STATIC_CSP`           | `frame-ancestors 'self'` | `Content-Security-Policy` of the files; `off` for none |
| `--static-frame-options` | `DM_STATIC_FRAME_OPTIONS` | `SAMEORIGIN`             | `X-Frame-Options` of the files; `off` for none         |

See [security headers](plugins/utilities/static.md#security-headers).

#### `core/weblogs`

Web access logging plugin. No configuration options - just add the plugin to enable access logs.

#### `core/metrics`

Prometheus metrics on a port of their own, see
[metrics](operations.md#metrics).

| CLI              | Env               | Default | Description                                                |
| ---------------- | ----------------- | ------- | ---------------------------------------------------------- |
| `--metrics-port` | `DM_METRICS_PORT` | `9464`  | Port `GET /metrics` is served on; keep it off the internet |

#### `core/storage`

Keyed storage with a deadline, for the plugins that need to keep something —
see [Storage](plugins/utilities/storage.md).

| CLI                           | Env                            | Default              | Description                                      |
| ----------------------------- | ------------------------------ | -------------------- | ------------------------------------------------ |
| `--storage-backend`           | `DM_STORAGE_BACKEND`           |                      | `ldap`, `file`, `postgres` or `valkey`; required |
| `--storage-sweep-interval`    | `DM_STORAGE_SWEEP_INTERVAL`    | `600`                | Seconds between two expiry passes                |
| `--storage-ldap-base`         | `DM_STORAGE_LDAP_BASE`         |                      | Branch the `ldap` backend writes to              |
| `--storage-ldap-object-class` | `DM_STORAGE_LDAP_OBJECT_CLASS` | `applicationProcess` | Object class of the entries it writes            |
| `--storage-file-directory`    | `DM_STORAGE_FILE_DIRECTORY`    |                      | Directory the `file` backend writes to           |
| `--storage-postgres-url`      | `DM_STORAGE_POSTGRES_URL`      |                      | Connection string of the `postgres` backend      |
| `--storage-postgres-table`    | `DM_STORAGE_POSTGRES_TABLE`    | `ldap_rest_storage`  | Table it writes to                               |
| `--storage-valkey-url`        | `DM_STORAGE_VALKEY_URL`        |                      | URL of the `valkey` backend                      |
| `--storage-valkey-prefix`     | `DM_STORAGE_VALKEY_PREFIX`     | `ldap-rest:`         | Prefix of the keys it writes                     |

#### `core/configApi`

Exposes API configuration at `/api/v1/config` for client applications. Returns available features, schemas, endpoints, and the server's `version` — read from the `package.json` that ships with it, so a client can tell an administrator the server is older than it supports. No configuration options.

## Configuration File

Use a `.env` file or shell script:

```bash
# ~/.ldap-rest-config
export DM_LDAP_URL="ldap://localhost:389"
export DM_LDAP_DN="cn=admin,dc=example,dc=com"
export DM_LDAP_PWD="password"
export DM_LDAP_BASE="dc=example,dc=com"
export DM_PLUGINS="core/auth/token,core/ldap/flatGeneric"
export DM_AUTH_TOKENS="secret-token"
export DM_LOG_LEVEL="notice"
```

```bash
# Load and start
source ~/.ldap-rest-config
ldap-rest
```

## LDAP Failover

For high availability, specify multiple servers:

```bash
DM_LDAP_URL="ldap://ldap1.example.com,ldap://ldap2.example.com,ldap://ldap3.example.com"
```

The system will:

1. Try each URL in order
2. Use the first successful connection
3. Automatically failover if connection fails
4. Log failover events

## Log Levels _(`--log-level`)_

| Level    | Description                                  |
| -------- | -------------------------------------------- |
| `error`  | Errors only                                  |
| `warn`   | Warnings and errors                          |
| `notice` | Web access logs (recommended for production) |
| `info`   | General information                          |
| `debug`  | Everything, including debug output           |

The `notice` level is ideal for production as it shows web access logs without flooding with general info messages.

Credential attributes (passwords and the like) are masked in the log lines that would otherwise carry a submitted entry, so raising the level to `debug` does not write them out.

## Logger _(`--logger`)_

| Logger    | Output                                                                                               |
| --------- | ---------------------------------------------------------------------------------------------------- |
| `console` | One JSON object per line on standard output (errors and warnings on standard error)                  |
| `file`    | Text lines appended to `--log-file` (`DM_LOG_FILE`), `error.log` in the working directory by default |

An empty value is `console`. Any other value, or `file` with an empty
`--log-file`, stops the server at startup.
