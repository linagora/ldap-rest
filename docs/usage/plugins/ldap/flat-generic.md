# LDAP Flat Generic Plugin

Generic plugin to manage flat LDAP entities using JSON schema files. Automatically creates API endpoints based on schema metadata.

## Overview

The `ldapFlatGeneric` plugin provides a schema-driven approach to managing LDAP flat entities (users, positions, or any custom entity type). Instead of writing custom plugins, you define entity schemas in JSON files, and the plugin automatically generates:

- REST API endpoints (GET, POST, PUT, DELETE)
- Schema validation
- LDAP CRUD operations
- Search functionality
- Hooks for customization

## Configuration

```bash
--plugin core/ldap/flatGeneric \
--ldap-flat-schema ./static/schemas/twake/users.json \
--ldap-flat-schema ./static/schemas/twake/positions.json
```

**Environment Variable:**

```bash
DM_LDAP_FLAT_SCHEMA="./static/schemas/twake/users.json,./static/schemas/twake/positions.json"
```

## Schema Format

Each schema file must include an `entity` metadata section and attribute definitions.

### Basic Schema Structure

```json
{
  "entity": {
    "name": "twakeUser",
    "mainAttribute": "uid",
    "objectClass": ["top", "twakeAccount", "twakeWhitePages"],
    "singularName": "user",
    "pluralName": "users",
    "base": "ou=users,{ldap_base}",
    "defaultAttributes": {}
  },
  "strict": true,
  "attributes": {
    "objectClass": {
      "type": "array",
      "items": { "type": "string" },
      "default": ["top", "twakeAccount"],
      "required": true,
      "fixed": true
    },
    "uid": {
      "type": "string",
      "test": "^[a-zA-Z0-9._-]{1,255}$",
      "required": true
    },
    "cn": {
      "type": "string",
      "required": true
    },
    "mail": {
      "type": "string",
      "test": "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$",
      "required": false
    }
  }
}
```

### Entity Metadata

- **name**: Internal name used for hooks (e.g., `ldap{name}add`)
- **mainAttribute**: DN attribute (e.g., `uid`, `cn`)
- **objectClass**: the classes of every entry created, whatever `objectClass`
  the request carried; the schema's `objectClass` attribute only describes
  them
- **singularName**: Used in API paths and messages (e.g., "user")
- **pluralName**: Used in API paths (e.g., "users")
- **base**: LDAP base DN, supports config placeholders like `{ldap_base}`
- **defaultAttributes**: Default values for optional attributes

### Attribute Types

#### String

```json
{
  "cn": {
    "type": "string",
    "test": "^[a-zA-Z ]+$",
    "required": true
  }
}
```

#### Array

```json
{
  "objectClass": {
    "type": "array",
    "items": { "type": "string" },
    "default": ["top", "person"],
    "required": true
  }
}
```

#### Pointer (DN Reference)

```json
{
  "manager": {
    "type": "pointer",
    "branch": ["ou=users,dc=example,dc=com"],
    "required": false
  }
}
```

Pointer validation ensures the DN exists and is within allowed branches.
The DN is looked for as the server, whoever writes: a caller may point at
an entry it cannot read, and learns from the answer whether one is there,
never what it holds.

#### Fixed Attributes

```json
{
  "objectClass": {
    "type": "array",
    "fixed": true,
    "default": ["top", "person"]
  }
}
```

Fixed attributes:

- Auto-provisioned with default value on creation; `objectClass` takes the
  classes of the entity metadata instead
- Cannot be modified after creation
- Cannot be deleted

### Naming things, in the reader's language

`label` is what a client shows instead of the attribute name, `group` the form
section it shows the attribute in, and `entity.label` / `entity.singularLabel`
are what it calls the collection and one of its entries. Each, and `hint`
below, may be a plain string, or a map keyed by language tag:

```json
{
  "entity": {
    "name": "twakeUser",
    "singularName": "user",
    "pluralName": "users",
    "label": { "en": "Users", "fr": "Utilisateurs" },
    "singularLabel": { "en": "user", "fr": "utilisateur" }
  },
  "attributes": {
    "twakeDepartmentLink": {
      "type": "pointer",
      "role": "organizationLink",
      "label": { "en": "Department", "fr": "Organisation" }
    },
    "mailQuotaSize": {
      "type": "string",
      "group": { "en": "Mailbox Settings", "fr": "Paramètres de messagerie" },
      "label": { "en": "Mailbox size", "fr": "Taille de boîte" }
    }
  }
}
```

These words name _your_ entities and attributes, so their translations belong
in your schemas rather than in a catalogue shipped with the product — which is
also why an interface can be fully translated without the product learning what
you call a department. A client picks the exact tag, then its language, then
English, then whatever the map does hold; with no label at all it falls back to
the attribute name made readable.

A nomenclature names its values too. `entity.valueLabels` maps the main
attribute value of an entry to what a client shows for it, so a group whose
type is `cn=teamMailbox,…` reads _Shared mailbox_ — or _Boîte partagée_ —
wherever a pointer lands on it:

```json
{
  "entity": {
    "name": "twakeMailboxType",
    "mainAttribute": "cn",
    "valueLabels": {
      "group": { "en": "Group", "fr": "Groupe" },
      "teamMailbox": { "en": "Shared mailbox", "fr": "Boîte partagée" }
    }
  }
}
```

A value the map does not hold is shown as it is stored: a directory with a
value of its own keeps working, and names it by adding it to its schema.

### Explaining a pattern: `hint`

A `test` tells the server what to refuse. A `hint` tells the person what to
type, before they get it wrong:

```json
{
  "telephoneNumber": {
    "type": "string",
    "test": "^\\(\\+99\\)\\s\\d{3}\\s\\d{4}$",
    "hint": {
      "en": "A phone number such as (+99) 999 9999",
      "fr": "Un numéro de téléphone, par ex. (+99) 999 9999"
    }
  }
}
```

The hint travels with the schema, so a client shows it under the field and the
server repeats it when it rejects a value — the pattern and its explanation
cannot drift apart, and neither is hardcoded in the interface. A translated
hint is picked like a label; the server's messages are in English, so it
quotes the English text.

### Explaining an attribute: `help`

A label names an attribute; it does not always say what it is. `help` does,
for a client to show on demand — a tooltip next to the label — rather than
under every field:

```json
{
  "employeeNumber": {
    "type": "string",
    "label": { "en": "Employee ID", "fr": "Matricule" },
    "help": {
      "en": "The person's registration number, as the personnel records hold it.",
      "fr": "Le matricule de la personne, tel que le tient la gestion du personnel."
    }
  }
}
```

It is picked like a label. The server never shows it.

### Attributes a client may not send

| Marker      | Meaning                                                                                                                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `generated` | The server computes the value. A request that carries it is refused with a 400, except a creation naming one of the `states` of the account status ([details](account-lifecycle.md#creating-an-account-in-a-given-state)). |
| `readOnly`  | The value is derived elsewhere — `memberOf` is driven from the group side.                                                                                                                                                 |

Both restrict the **request body** only: the core and its plugins still write
these attributes.

The read of one entry (`GET /api/v1/ldap/{resource}/{id}`) asks the directory
for every attribute the schema declares besides the usual ones, so an
operational attribute such as `memberOf` is returned when the directory
computes it — with OpenLDAP, when the `memberof` overlay is configured for the
group class and member attribute in use (`groupOfNames` and `member` for the
Twake schemas). Lists return the usual attributes only.

### Attributes a client never receives

`neverReturn` strips an attribute from every API answer while leaving it
writable. It is what makes "a manager may reset a password without being able
to read it" a projection rather than an authorization engine:

```json
{
  "userPassword": { "type": "string", "role": "password", "neverReturn": true },
  "pwdReset": {
    "type": "boolean",
    "role": "passwordReset",
    "neverReturn": true
  }
}
```

Attributes holding credentials (`userPassword`, `pwdHistory`,
`sambaNTPassword`…) are treated so whatever the schema says.

An attribute is hidden under every name the directory schema gives its type,
OID included, so any of them may be marked. While that schema cannot be read,
a list asked for named `attributes` is refused with 503; the other answers are
served, hiding the names known so far, and a warning is logged.

Nor can a list search them: `match` with an `attribute` naming one is refused
with 400, whether by its name, an alias or a type it derives from. The
directory schema gives those names; while it cannot be read, a search naming
attributes is refused with 503. The group list applies the same rule to its
raw filters, and leaves out what the schema of any loaded entity marks
`neverReturn`.

### Deriving the identifier

When the RDN is not something a person chooses, `generatedFrom` says where it
comes from. The client then posts without it:

```json
{
  "uid": {
    "type": "string",
    "role": "identifier",
    "generated": true,
    "generatedFrom": {
      "attribute": "mail",
      "extract": "^([^@]+)@",
      "lowercase": true,
      "onCollision": "suffix"
    }
  }
}
```

`onCollision` decides what happens when the value is taken — two directories'
worth of `jean.dupont@a.example` and `jean.dupont@b.example` map to the same
local part. `suffix` appends `-2`, `-3`, …; `error` (the default) refuses the
creation with a 409.

### Semantic roles

`role` says what an attribute _means_, so core code and plugins can find it
without knowing its name. `roleAttribute(schema, 'accountStatus')` returns
`twakeAccountStatus` in a Twake directory and whatever another deployment
chose in its own. The roles the core looks for:

| Role                                   | Meaning                                                                                                          |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `identifier`, `displayName`            | RDN value, human-readable name                                                                                   |
| `primaryEmail`, `emailAliases`         | Mail addresses of the entry                                                                                      |
| `emailQuota`                           | Mailbox size limit, in bytes                                                                                     |
| `organizationLink`, `organizationPath` | Organization the entry belongs to                                                                                |
| `members`, `owners`                    | Members of a group, and who may write to it                                                                      |
| `accountStatus`, `accountExpiry`       | Lifecycle state and scheduled removal                                                                            |
| `accountDisableDate`                   | Scheduled disable                                                                                                |
| `accountReminderDays`                  | Days ahead of those dates to remind, see [scheduled lifecycle actions](../twake/lifecycle-schedule.md#reminders) |
| `password`, `passwordReset`            | Credential and "change it at next login" flag                                                                    |
| `domainLink`, `domainName`             | Mail domains an organization may use                                                                             |

An attribute may carry several roles (`"role": ["identifier", "displayName"]`),
and a deployment is free to add its own for its plugins.

Clients look for more: `givenName` and `surname` name the parts of a person's
name, which a form composes the `displayName` from. The shipped user schemas
mark `givenName` and `sn` with them.

### Which attributes a search covers: `searchable`

`GET /{pluralName}?match=…&attribute=…` takes one attribute name or several
separated by commas, and an entry matching any of them is returned. Which ones
a client should offer is a property of the deployment rather than of the code:
a substring filter on an attribute the directory has not indexed scans the
branch.

`"searchable": true` says so. A schema that marks even one attribute has
declared its list, and that list is what a client searches; a schema that
marks none leaves the client to guess — everything returnable, single-valued
and not a DN, which suits a small branch and scans a large one. The shipped
schemas mark the attributes an operator looks people up by:

```json
"sn": { "type": "string", "searchable": true, "label": { … } }
```

Align it with your indexes. In OpenLDAP that means `index sn,cn,mail sub` for
the attributes you mark.

The remaining markers — `unique`, `normalize`, `states`,
`referentialIntegrity`, `deleteGuard`, `mailDomainScope` — are read by
[enterprise-rules](enterprise-rules.md) and
[account-lifecycle](account-lifecycle.md).

## Generated APIs

For each schema, the plugin generates REST API endpoints:

### List Entries

```bash
GET /api/v1/ldap/{pluralName}?ids={ids}&match={value}&attribute={attrs}&attributes={attrs}&limit={n}
```

**Example:**

```bash
curl 'http://localhost:8081/api/v1/ldap/users?match=smith&attribute=uid&attributes=uid,cn,mail&limit=50'
```

**Response:**

```json
{
  "jsmith": {
    "dn": "uid=jsmith,ou=users,dc=example,dc=com",
    "uid": "jsmith",
    "cn": "John Smith",
    "mail": "jsmith@example.com"
  }
}
```

#### Reading several entries by identifier

`ids` reads, in one request, the entries whose main attribute is exactly one
of the comma-separated identifiers, for a client holding a list of them (a
group's members, say) and wanting their display attributes:

```bash
curl 'http://localhost:8081/api/v1/ldap/users?ids=alice,bob,carol&attributes=uid,displayName'
```

Each identifier is matched exactly, filter metacharacters included; an
identifier holding a comma cannot be named this way. Blanks and repeats are
dropped, and at most 200 identifiers are read at once (`400` beyond). An
identifier no entry holds, or one an authorization plugin keeps from the
caller, is absent from the answer, as from any listing. An empty `ids` reads
nothing and answers `{}`. `ids` combines with `match` and `attribute` (an
entry must satisfy both), `attributes` and `limit`.

#### Long lists

A directory lists at most a set number of entries per search for the account
LDAP-Rest binds as (OpenLDAP: `olcSizeLimit`, default 500, or `olcLimits`;
`size.prtotal` bounds paged searches). OpenLDAP refuses a longer list as a
whole rather than cutting it short:

- **Without `limit`**, the answer is every match or `422`:

  ```json
  {
    "error": "Too many entries to list at once: the directory's size limit was exceeded. Narrow the search, or pass `limit`."
  }
  ```

- **With `limit`** (a positive integer, `400` otherwise), at most `limit`
  entries come back, with the header `X-Result-Truncated: true` when others
  were left out. When the directory refuses the list, LDAP-Rest asks again
  for `limit + 1` entries and answers what it gets, at most `limit` —
  possibly fewer, if the account's own limit is lower — always with the
  header: the directory does not say whether that answer was cut, so a
  shorter one is not taken for complete. A request with `limit` is never
  answered `422`.

The header is absent from a complete answer. LDAP-Rest sets no CORS headers:
a browser client on another origin sees `X-Result-Truncated` only if the
proxy answering for it lists the header in `Access-Control-Expose-Headers`.

A small `limit` costs a page of the directory's answer. A `limit` larger than
the directory's own limit costs a walk up to that limit, then the second
search: memory stays bounded by the directory, not by `limit`.

The groups list (`GET /api/v1/ldap/groups`) answers `limit`, `ids`,
`X-Result-Truncated` and the `422` the same way.

### Get Entry

```bash
GET /api/v1/ldap/{pluralName}/{id}
```

**Example:**

```bash
curl http://localhost:8081/api/v1/ldap/users/jsmith
```

### Create Entry

```bash
POST /api/v1/ldap/{pluralName}
Content-Type: application/json

{
  "uid": "newuser",
  "cn": "New User",
  "sn": "User",
  "mail": "newuser@example.com"
}
```

The identifier may also be the whole DN of the entry, in the entity's
branch: `"uid": "uid=Smith\\,John,ou=users,dc=example,dc=com"` creates the
entry `Smith,John`, whose DN spells the name with its escapes. The DN must
use the escapes RFC 4514 defines; an escape it does not define (`\q`) is
refused with a `400`. Send the bare value to have the server escape it.

The name written is the value the RDN gives under the folding the directory
applies (Unicode NFKC, and its insignificant spaces): `uid=\ zoë` and
`uid=zoë` name one entry, written `uid=zoë`, and a name sent decomposed is
stored composed.

### Modify Entry

```bash
PUT /api/v1/ldap/{pluralName}/{id}
Content-Type: application/json

{
  "replace": {
    "cn": "Updated Name"
  },
  "add": {
    "telephoneNumber": "+1234567890"
  },
  "delete": ["description"]
}
```

#### Entries created by other tools

An entry written by another tool may lack an object class the schema
declares, and the directory then refuses an attribute that class carries: a
bare `inetOrgPerson` in the users branch cannot take `twakeDepartmentLink`,
which `twakeWhitePages` brings. When a modify through LDAP-Rest (this route,
`/move`, a state change…) writes such an attribute and the directory refuses
it, the write is sent again with the **auxiliary** class declared for the
branch that allows it, provided the entry holds, or receives, that class's
mandatory attributes. Only what the write needs is added, and a write the
directory would accept is never changed: several entities may share a
branch (`users`, `posixAccounts` and `sshPublicKeys` all live in `ou=users`)
without every entry being given all their classes.

A missing **structural** class, such as `twakeAccount`, cannot be added to an
existing entry: the write answers `409`, and the reason is logged once per
entry. The same applies to groups under `--ldap-group-base` (when it is set)
with `--group-class`, and to the organization tree with
`--ldap-organization-class`, and to the accounts the Twake instance and
Cloudery provisioning plugins write, with `--user-class`. Nothing is added
when the change names `objectClass` itself.

The repair reads the directory schema, kept for
`--ldap-raw-schema-cache-ttl`, and the entry's classes only for a write the
directory refuses: a write it takes costs nothing more. That refused write
shows in the directory's logs (`err=65`) before the one adding the class.
`DM_LDAP_FLAT_AUTO_REPAIR=false` turns the repair off.

### Rename Entry

```bash
POST /api/v1/ldap/{pluralName}/{id}/rename
{ "newId": "bob" }
```

Changes the entry's `mainAttribute` value, and so its DN, then points the
references other entries hold to the old DN at the new one: group members and
owners, and every pointer a loaded schema declares towards this branch. This
needs [core/ldap/enterpriseRules](enterprise-rules.md); without it the entry
is renamed and nothing else changes. `newId` is a value, not a DN; it is held
to the schema's rule and refused (`409`) when already taken, or when a loaded
schema names the entry's DN ([below](#renaming-a-dn-a-schema-names)).

The references are written with the server's rights, whoever renames: groups of
other organizations and the links giving the entry a role follow it. The writes
are attributed to the rename's author. Where people sign in by this identifier
with an external provider, whoever holds the new one gets these memberships.

- `200 { "success": true, "dn": "uid=bob,…", "referencesUpdated": 3 }` once
  every reference is rewritten.
- `207` with `"success": false` and `referencesFailed`
  (`[{ "attribute": "member", "count": 2 }]`) when some could not be. The
  rename is not rolled back.
- Sending the same request again finishes the rewrite: an entry already
  carrying the new identifier only has its references rewritten. That retry
  writes with its caller's rights, as nothing tells that this entry is the one
  renamed: what they may not write stays in `referencesFailed`, and an
  administrator of the whole directory has to send it.
- Changing only the case of the identifier (`boss` into `Boss`) renames the
  entry and rewrites no reference: DNs are compared without case.

A group is renamed the same way
([details](groups.md#rename-group)).

#### Renaming a DN a schema names

An entry whose DN a loaded schema names in `states` or as a `default` (an account
state, say) is not renamed (`409`).

- A default, or a state other than `enabled`: make the schema name the new
  DN, restart, rename.
- The `enabled` state: accounts still carrying the old DN after a restart are
  refused by [core/auth/authzLinid1](../auth/authz-linid1.md). Either change the
  schema, the entry and the accounts directly in the directory with the server
  stopped, or send the rename through an instance running the new schema without
  that plugin, closed to clients.

A rename left half done (`207`) before this refusal gets the `409` too; the
reverse rename, back to the name the schema knows, is allowed and repairs it
(sent by an administrator whose account was not rewritten, or through an instance
without `authzLinid1`).

### Delete Entry

```bash
DELETE /api/v1/ldap/{pluralName}/{id}
```

## Schema Examples

### Example 1: Simple Users

```json
{
  "entity": {
    "name": "standardUser",
    "mainAttribute": "uid",
    "objectClass": ["top", "inetOrgPerson"],
    "singularName": "user",
    "pluralName": "users",
    "base": "ou=users,{ldap_base}"
  },
  "strict": true,
  "attributes": {
    "objectClass": {
      "type": "array",
      "items": { "type": "string" },
      "default": ["top", "inetOrgPerson"],
      "required": true,
      "fixed": true
    },
    "uid": {
      "type": "string",
      "test": "^[a-z][a-z0-9_-]{2,32}$",
      "required": true
    },
    "cn": {
      "type": "string",
      "required": true
    },
    "sn": {
      "type": "string",
      "required": true
    },
    "mail": {
      "type": "string",
      "test": "^[^@]+@[^@]+\\.[^@]+$",
      "required": false
    }
  }
}
```

### Example 2: Positions/Roles

```json
{
  "entity": {
    "name": "twakePosition",
    "mainAttribute": "cn",
    "objectClass": ["top", "twakePosition"],
    "singularName": "position",
    "pluralName": "positions",
    "base": "ou=positions,{ldap_base}"
  },
  "strict": true,
  "attributes": {
    "objectClass": {
      "type": "array",
      "default": ["top", "twakePosition"],
      "required": true,
      "fixed": true
    },
    "cn": {
      "type": "string",
      "test": "^[a-zA-Z0-9 &/,.-]+$",
      "required": true
    },
    "description": {
      "type": "string",
      "required": false
    }
  }
}
```

### Example 3: With Pointers

```json
{
  "entity": {
    "name": "employee",
    "mainAttribute": "uid",
    "objectClass": ["top", "inetOrgPerson", "employee"],
    "singularName": "employee",
    "pluralName": "employees",
    "base": "ou=employees,{ldap_base}"
  },
  "attributes": {
    "uid": {
      "type": "string",
      "required": true
    },
    "cn": {
      "type": "string",
      "required": true
    },
    "sn": {
      "type": "string",
      "required": true
    },
    "manager": {
      "type": "pointer",
      "branch": ["ou=employees,{ldap_base}"],
      "required": false
    },
    "departmentNumber": {
      "type": "pointer",
      "branch": ["ou=departments,{ldap_base}"],
      "required": true
    }
  }
}
```

## Hooks

The plugin generates hooks for each entity type:

- `ldap{Name}add` - Before adding entry
- `ldap{Name}adddone` - After adding entry
- `ldap{Name}modify` - Before modifying entry
- `ldap{Name}modifydone` - After modifying entry
- `ldap{Name}delete` - Before deleting entry
- `ldap{Name}deletedone` - After deleting entry

**Example:** For an entity named `twakeUser`, hooks are:

- `ldaptwakeUseradd`
- `ldaptwakeUseradddone`
- etc.

## Validation

### Schema Validation

All operations are validated against the schema:

- **Required attributes**: Must be present
- **Type checking**: String, array, etc.
- **Pattern matching**: Regex validation via `test` property
- **Pointer validation**: DN must exist and be in allowed branch
- **Fixed attributes**: Cannot be modified or deleted

### Strict Mode

When `"strict": true`, only attributes defined in the schema are allowed. Additional attributes are rejected.

When `"strict": false`, additional attributes are permitted.

## Configuration Placeholders

Schema bases can use configuration placeholders:

```json
{
  "entity": {
    "base": "ou=users,{ldap_base}"
  }
}
```

Placeholders are replaced with config values:

- `{ldap_base}` → `--ldap-base` value
- `{ldap_top_organization}` → `--ldap-top-organization` value
- Any config key in lowercase with underscores

## Multiple Schemas

Load multiple schemas to manage different entity types:

```bash
--ldap-flat-schema ./schemas/users.json \
--ldap-flat-schema ./schemas/positions.json \
--ldap-flat-schema ./schemas/contractors.json
```

Each schema creates separate API endpoints under its `pluralName`.

## Integration with Other Plugins

### With onChange

```bash
--plugin core/ldap/onChange \
--plugin core/ldap/flatGeneric \
--ldap-flat-schema ./schemas/users.json \
--mail-attribute mail
```

Generates `onLdapMailChange` hooks when mail attribute changes.

### With James (Twake Mail)

```bash
--plugin core/ldap/onChange \
--plugin core/ldap/flatGeneric \
--plugin twake/james \
--ldap-flat-schema ./schemas/twake/users.json \
--mail-attribute mail \
--james-webadmin-url http://localhost:8000
```

Automatically syncs mail changes to James mail server.

## Comparison with ldapFlat (Deprecated)

| Feature            | ldapFlat                | ldapFlatGeneric              |
| ------------------ | ----------------------- | ---------------------------- |
| **Configuration**  | Hardcoded plugin        | JSON schema files            |
| **Flexibility**    | Limited to users/groups | Any entity type              |
| **Validation**     | Basic                   | Full schema validation       |
| **Maintenance**    | Manual code changes     | Update JSON files            |
| **Multiple Types** | Separate plugins        | One plugin, multiple schemas |

**Migration:** Replace `ldapFlat` plugins with `ldapFlatGeneric` and schema files.

## See Also

- [ldapFlat.md](ldapFlat.md) - Legacy flat LDAP plugin
- [ldapGroups.md](ldapGroups.md) - Group management
- [ldapOrganizations.md](ldapOrganizations.md) - Organization tree
