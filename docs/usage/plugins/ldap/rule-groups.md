# Rule groups

`core/ldap/ruleGroups` lets a group of `core/ldap/groups` take its members
from a **rule** instead of a hand-kept list: "Department is Sales,
sub-organizations included, and state is Active". The server keeps the
group's `member` values up to date, so mailing lists and every other reader of
the directory keep reading plain members.

The plugin is off unless loaded. Loaded, it needs its options; a missing one
stops the server at startup.

## Setup

1. Add the attribute holding the rule to the directory schema. For Twake, the
   amendment is
   [`twake-membership-rule-schema-amendment.ldif`](../../../client-development/examples/ldif/twake-membership-rule-schema-amendment.ldif):
   `twakeMembershipRule`, allowed on `twakeStaticGroup` and `twakeGroup`. The
   group's object classes must allow it.
2. Load the plugin and name the attribute and the accounts:

```sh
--plugin core/ldap/ruleGroups \
--rule-group-attribute twakeMembershipRule \
--rule-group-accounts users
```

| Option                            | Env                                | Default | Meaning                                                                   |
| --------------------------------- | ---------------------------------- | ------- | ------------------------------------------------------------------------- |
| `--rule-group-attribute`          | `DM_RULE_GROUP_ATTRIBUTE`          |         | Group attribute holding the rule. Required                                |
| `--rule-group-accounts`           | `DM_RULE_GROUP_ACCOUNTS`           |         | `pluralName` of the `--ldap-flat-schema` entity rules select. Required    |
| `--rule-group-recompute-interval` | `DM_RULE_GROUP_RECOMPUTE_INTERVAL` | `86400` | Seconds between two full recomputes; `0` turns the periodic recompute off |

It also needs `--ldap-top-organization`, and loads `core/ldap/groups`,
`core/ldap/flatGeneric` and `core/ldap/onChange`. The server refuses to start
when the accounts entity is not loaded.

The plugin declares the attribute in the group schema, with the
`membershipRule` role, so the group routes accept it and a client finds it by
its role.

## The rule

The attribute holds one JSON document:

```json
{
  "match": "all",
  "conditions": [
    {
      "field": "organization",
      "value": "ou=Sales,ou=organization,dc=example,dc=com",
      "subOrganizations": true
    },
    { "field": "state", "value": "enabled" }
  ],
  "include": ["uid=carol,ou=users,dc=example,dc=com"],
  "exclude": ["uid=bob,ou=users,dc=example,dc=com"]
}
```

- `match`: `all` (every condition holds) or `any` (one does).
- `conditions`: 1 to 20, each a `field` and a `value`. A field reads the
  account attribute carrying its schema role; a field whose role the account
  schema does not declare is refused.

  | `field`         | Role               | `value`                                                                                                  |
  | --------------- | ------------------ | -------------------------------------------------------------------------------------------------------- |
  | `organization`  | `organizationLink` | DN of an organization under `--ldap-top-organization`; `subOrganizations: true` takes those below it too |
  | `position`      | `position`         | DN the attribute points to                                                                               |
  | `personalTitle` | `personalTitle`    | DN the attribute points to                                                                               |
  | `state`         | `accountStatus`    | A named state of the attribute (`enabled`, `disabled`…)                                                  |
  | `mailDomain`    | `primaryEmail`     | Domain of the address, exactly (`example.com` does not take `sub.example.com`)                           |

- `include`: accounts that are members whatever the conditions say.
- `exclude`: accounts that are never members, included or not.

Up to 500 accounts in each list, 64 KiB in all. Nothing else is accepted: an
unknown key, a field, a state or a domain the server does not know, a DN that
is not one, an organization outside the tree, a named organization, position
or title that does not exist, or an included account the caller cannot read
are refused with `400`. The rule is stored as the server rewrote it, in one
spelling.

A refusal carries a `code` besides its English `error`, for a client to say
it in its own words without reading the sentence:

| Status | `code`             | When                                                                                                 | Also                                                                                                                       |
| ------ | ------------------ | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 400    | `invalidRule`      | The rule is refused                                                                                  | `condition` (counted from 1), `field` (a condition's field, or `include` / `exclude`) and `value` at fault, when there are |
| 400    | `ruleMatchesNone`  | The rule selects no account, and a group cannot be empty without `--group-dummy-user`                |                                                                                                                            |
| 409    | `ruleGroupMembers` | The members of a rule group are edited by hand, or sent with its rule ([below](#hand-edits-refused)) | `attribute`: `member`                                                                                                      |

SCIM answers these refusals in its own error format, with their status but
no `code`, as it does for `unique`; the Twake groups API answers its own codes
(`INVALID_INPUT`, `REFUSED`).

## Saving a rule

A rule is saved as any other attribute of the group, on creation
(`POST /api/v1/ldap/groups`) or by `PUT /api/v1/ldap/groups/:cn`. The members
are computed in the same write: the group answers with them at once.

Removing the attribute turns the group back into an ordinary one; it keeps its
members as they are.

### Who may save a rule

The write of the group is judged as any other. The rule is judged on top of
it, by the loaded authorization plugin:

- A rule **confined to organizations** — `all` with an `organization`
  condition, or `any` of `organization` conditions only — is saved only by a
  caller who writes **every** organization it names.
- Any other rule — no organization, or `any` mixing an organization with
  another condition — reaches accounts anywhere, and is saved only by a caller
  who writes `--ldap-top-organization`: the global administrator.

Each is asked of the authorization plugins as the creation of an account
linked to that organization (see
[ADR 0009](../../../architecture/adr/0009-rule-groups.md)).

## Members kept by the server

- **On every write of an account** — creation, modification, rename, move,
  delete, trash and restore — the rule groups are read and each one the
  account enters or leaves gets that one member added or removed. A write that
  changes none of the attributes a rule reads costs nothing; only the groups
  whose verdict changed are written. A trash restore does not give back the
  rule groups the account was in: their rules decide, on the account as it
  now is.
- **Periodically**, every `--rule-group-recompute-interval` seconds, every
  rule group is recomputed from the directory, catching what the hooks missed:
  a write made by another tool, a server down. The run is unreferenced and
  never overlaps itself.
- **An organization, position or account renamed or moved**: a rule naming it,
  or an entry below it, is rewritten to the new DN and its group recomputed.
  Each rule is read again just before it is rewritten, so two moves at once
  (an organization and one below it) each keep the other's rewrite.
  The answer of an account's rename does not count its rule groups in
  `referencesUpdated` nor `referencesFailed`; a group whose stored rule is
  invalid is left as it is, with a warning in the log.
- **Renamed through its route** (`/rename` of a flat entity or a group): the
  rewrites of the references are not followed one by one. Once they are all
  made, the rules and their groups follow, before the rename answers, and a
  group keeps its members meanwhile. After a `207`, an account left on the
  old name is out of these groups; the retry that rewrites it brings it back.
  A server stopped before the end leaves the rules on the old name, which no
  retry repairs: save these rules again.
- **An organization moved** with `core/ldap/departmentSync` loaded: the
  account writes of the move are not followed one by one. Once every link
  names the subtree as it now is, the rules are rewritten and each rule group
  naming an organization of the subtree, or one above where it was or where
  it is, is recomputed once, before the move answers. A group keeps its
  members meanwhile, and sending the move again after a `207` repairs them.

A rule group is a **delegation**. Whoever saves the rule accepts every
account it selects, now and later, including accounts created afterwards in
branches they do not administer. The members are written with the server's
rights, not the author's, and each member's DN becomes readable to everyone
who reads the group; the account itself stays as readable as before. A rule
naming no organization is saved only by the global administrator for this
reason.

When no account matches, the group keeps the `--group-dummy-user`
placeholder. Without one, saving a rule that matches nobody is refused, and a
recompute that would empty a group fails and is logged.

A group holding a rule that is no longer valid — its state renamed in the
schema, say — is left as it is and logged at each pass.

## Hand edits refused

Members of a rule group cannot be added or removed by hand: whatever the
route (`/groups/:cn/members`, SCIM, a raw write), the write is refused with
`409` and `code: ruleGroupMembers`, as is a creation sending both a rule and
members. The
server's own writes, and a deleted account leaving its groups, go through.

## Preview

`POST /api/v1/ldap/groups/rule-preview` with `{ "rule": …, "limit": 20 }`
answers the accounts the rule selects, as the caller sees the directory:
those the caller may not read are neither listed nor counted. Nothing is
saved.

```json
{
  "count": 2,
  "entries": [
    {
      "dn": "uid=alice,ou=users,dc=example,dc=com",
      "id": "alice",
      "displayName": "Alice Moreau",
      "mail": "alice@example.com"
    }
  ]
}
```

`entries` holds the first `limit` (1 to 100, 20 by default) by identifier.
An invalid rule answers `400`, with `code: invalidRule`.

## Configuration API

`GET /api/v1/config` advertises the feature under `features.ruleGroups`: the
attribute, the accounts entity, the recompute interval, the `fields` usable
(with their attribute, and the state names), the limits and the preview
endpoint.

## Cost

A rule group is one search of the accounts per full recompute, narrowed by
the rule's own filter; sub-organizations are listed first. A write of an
account reads the list of rule groups (a presence search on the rule
attribute, worth indexing) only when it changes an attribute rules read.

## Left out

- Conditions on group membership (nested groups) and free-form expressions or
  LDAP filters.
- Rule groups outside the `core/ldap/groups` base, such as the organization
  groups of `twake/groups`.
- Other account attributes than the five fields above.
- Conditions on several entities: a rule selects the accounts of one entity.
