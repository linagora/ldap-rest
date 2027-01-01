# Authorization Plugin: authzPerBranch

Branch-level authorization plugin that restricts LDAP access based on user and group permissions.

## Overview

The `authzPerBranch` plugin provides fine-grained access control by restricting which LDAP branches users can access. It supports:

- **Default permissions** - Applied when no specific rules match
- **User-based permissions** - Per-user branch access rules
- **Group-based permissions** - Permissions inherited from group memberships
- **Separate rights** - Read, write, and delete permissions
- **Sub-branch inheritance** - Permissions apply recursively to sub-branches
- **Group caching** - Configurable TTL for group membership resolution

## Configuration

```bash
--plugin core/auth/authzPerBranch \
--authz-per-branch-config '{
  "default": {
    "read": true,
    "write": false,
    "delete": false
  },
  "users": {
    "admin": {
      "ou=users,dc=example,dc=com": {
        "read": true,
        "write": true,
        "delete": true
      }
    }
  },
  "groups": {
    "cn=managers,ou=groups,dc=example,dc=com": {
      "ou=organization,dc=example,dc=com": {
        "read": true,
        "write": true,
        "delete": false
      }
    }
  }
}' \
--authz-per-branch-cache-ttl 60
```

**Environment Variables:**

```bash
DM_AUTHZ_PER_BRANCH_CONFIG='{"default":{"read":true,"write":false,"delete":false},...}'
DM_AUTHZ_PER_BRANCH_CACHE_TTL=60
```

## Configuration Structure

### Default Permissions

Applied when no user or group-specific rules match:

```json
{
  "default": {
    "read": true,
    "write": false,
    "delete": false
  }
}
```

### User Permissions

Branch-specific permissions for individual users:

```json
{
  "users": {
    "username": {
      "ou=branch,dc=example,dc=com": {
        "read": true,
        "write": true,
        "delete": false
      }
    }
  }
}
```

### Group Permissions

Permissions applied to all group members:

```json
{
  "groups": {
    "cn=groupname,ou=groups,dc=example,dc=com": {
      "ou=branch,dc=example,dc=com": {
        "read": true,
        "write": true,
        "delete": false
      }
    }
  }
}
```

## Permission Resolution

The rules holding the target, the user's own and those of every group they
belong to, are combined:

1. **Within one source** (the user's own rules, or one group's), the rule of
   the **most specific** branch holding the target applies, whatever order
   the rules are written in, broader rules of that source aside. Branches
   are compared as DNs, whatever their case and spacing.
2. **Between sources**, for each permission type (read/write/delete), the
   **most permissive** wins.
3. **Default permissions** apply to a permission none of these rules sets. They are a fallback, not a floor: `"default": {"read": true}` does
   not undo a rule refusing read.

Creating or writing an entry a rule names also asks for that rule's
permission, and
moving or deleting one holding such an entry asks for read and write, or
delete, at every rule below it: a caller granted `ou=organization` cannot
rename `ou=payroll` from under the rule refusing it, nor change or delete
the `ou=payroll` entry itself. This holds under
`--authz-filter-attached-entries` too, where `departmentSync` would relink
the accounts attached there. A write setting the organization link
(`--ldap-organization-link-attribute`) is judged on the organizations it
leaves and joins; anything else it carries still needs write where the
entry stands: its branch, or, judged by attachment, the organization it
leaves.

A rule's branch matches a DN however it is spelled, as OpenLDAP reads it:
case, spaces, escapes (`\2C` and `\,`, `\20` and a space, `\C3\A9` and
`é`), an attribute type by any of its names or its OID
(`organizationalUnitName=` and `2.5.4.11=` are `ou=`, learned from the
directory schema at startup), the spaces its matching rules ignore, and
the LDAPv2 forms (`;` between RDNs, a value in double quotes). A write is
judged on the entry as the directory names it, read as the server before
the write. A caller cannot step around a rule by spelling its branch
another way.

A move is judged on the mover's own rules. The rules of other users and
groups name the branch by its DN: once a caller allowed to move it has done
so, they no longer apply to it, and need rewriting for the new DN.

Writing an entry this configuration grants rules to — a group named in
`groups`, an account whose identity is a key of `users`, or a member of such a
group — is held, on top of its own branch, to every branch those rules write or
delete. Taking such a group or account over would hand its holder those
branches, so a caller who does not already write them all cannot create, modify,
move, rename or delete it, nor restore it from the trash or purge it. An entry
that grants no rules is judged on its branch alone.

A rule that only deletes counts too: its holder, who does not write the branch,
cannot modify their own account.

An account is recognized as a caller is: by every value of
`--ldap-user-main-attribute` it holds, whatever its RDN is, compared without
regard to case, and by the groups naming its DN. Giving an entry an identity
that is a key of `users` is held to the same branches. This costs at most one
read of the entry and one search of its groups per entry judged, none when no
rule writes or deletes. A directory that cannot be read refuses the write.

A `users` key that is not a value of `--ldap-user-main-attribute`, such as an
OpenID Connect `sub`, cannot be linked to an account, which is then judged on
its branch alone: key the rules on logins, with
[`--authz-identity req.userName`](oidc.md).

## How It Works

### LDAP Search Hook

Intercepts all LDAP search operations:

1. Checks if request has authenticated user (`req.user`)
2. Resolves user's permissions for the requested branch
3. Verifies user has `read` permission
4. Throws error if access denied

### LDAP Add Hook

Intercepts all LDAP add operations:

1. Checks if request has authenticated user
2. Resolves user's permissions for the target branch
3. Verifies user has `write` permission
4. Throws error if access denied

### LDAP Modify Hook

Intercepts all LDAP modify operations:

1. For regular modifications: checks `write` permission on the entry's branch
2. For **move operations** (changing organization link):
   - Verifies user has `delete` permission on source branch (a move
     removes the entry from it)
   - Verifies user has `write` permission on destination branch
   - Throws error if either permission is missing

### LDAP Delete Hook

Intercepts all LDAP delete operations:

1. Checks if request has authenticated user
2. Resolves user's permissions for the entry's branch
3. Verifies user has `delete` permission
4. Throws error if access denied

### LDAP Rename Hook

Intercepts all LDAP rename/modifyDN operations (for organization moves):

1. Extracts source and destination branches from DNs
2. Verifies user has `delete` permission on source branch (a move
   removes the entry from it)
3. Verifies user has `write` permission on destination branch
4. Throws error if either permission is missing

### Organization Top Hook

Modifies the organization tree API:

1. Returns only branches the user can read
2. Replaces default top organization with authorized branches
3. Enables UI to show only accessible parts of the tree

### Group Resolution

Groups are resolved dynamically:

1. Resolves the caller to its DN, searching
   `(<ldap_user_main_attribute>=<uid>)` under the LDAP base (`--ldap-base`)
2. Searches for all groups where that DN is a member
3. Matches each group found against the `groups` keys **as DNs**: case and
   the spaces around `,` and `=` do not matter, so
   `CN=Editors, OU=Groups,dc=example,dc=com` names the same group as
   `cn=editors,ou=groups,dc=example,dc=com`
4. Caches results (see [Group Caching](#group-caching)); concurrent
   requests for the same user share one lookup

A uid that names **more than one** entry gets **no group rule**, since its
groups cannot be told apart from its homonym's; a warning is logged, and the
uid's own `users` rule still applies. A lookup that fails answers `500` and
is not cached.

## Sub-branch Inheritance

Permissions apply recursively to all sub-branches:

```json
{
  "users": {
    "manager": {
      "ou=organization,dc=example,dc=com": {
        "read": true
      }
    }
  }
}
```

With this config, user `manager` can read:

- `ou=organization,dc=example,dc=com`
- `ou=dept1,ou=organization,dc=example,dc=com`
- `ou=team1,ou=dept1,ou=organization,dc=example,dc=com`
- ... all descendants

A rule on a sub-branch takes over below it. To keep `manager` out of one
department:

```json
{
  "users": {
    "manager": {
      "ou=organization,dc=example,dc=com": { "read": true },
      "ou=payroll,ou=organization,dc=example,dc=com": { "read": false }
    }
  }
}
```

A search granted on `ou=organization` then returns nothing from
`ou=payroll`: each entry it finds is kept only where the caller may read it.
A group the user belongs to may still grant the department, as the most
permissive source wins.

## Examples

### Example 1: Department-Based Access

Allow users to access only their department:

```json
{
  "default": {
    "read": false,
    "write": false,
    "delete": false
  },
  "users": {
    "hr_user": {
      "ou=HR,ou=organization,dc=example,dc=com": {
        "read": true,
        "write": true,
        "delete": false
      }
    },
    "it_user": {
      "ou=IT,ou=organization,dc=example,dc=com": {
        "read": true,
        "write": true,
        "delete": false
      }
    }
  }
}
```

### Example 2: Group-Based Access

Use groups for team permissions:

```json
{
  "default": {
    "read": true,
    "write": false,
    "delete": false
  },
  "groups": {
    "cn=editors,ou=groups,dc=example,dc=com": {
      "ou=content,dc=example,dc=com": {
        "read": true,
        "write": true,
        "delete": false
      }
    },
    "cn=admins,ou=groups,dc=example,dc=com": {
      "dc=example,dc=com": {
        "read": true,
        "write": true,
        "delete": true
      }
    }
  }
}
```

### Example 3: Read-Only by Default

Restrict write access to specific users:

```json
{
  "default": {
    "read": true,
    "write": false,
    "delete": false
  },
  "users": {
    "admin": {
      "dc=example,dc=com": {
        "read": true,
        "write": true,
        "delete": true
      }
    }
  }
}
```

### Example 4: Multiple Branches per User

Grant access to multiple branches:

```json
{
  "users": {
    "coordinator": {
      "ou=HR,ou=organization,dc=example,dc=com": {
        "read": true,
        "write": true,
        "delete": false
      },
      "ou=Finance,ou=organization,dc=example,dc=com": {
        "read": true,
        "write": false,
        "delete": false
      }
    }
  }
}
```

### Example 5: Move Operations Authorization

For move operations (groups or organizations), the user needs **both** `delete` permission on the source (a move removes the entry from it) and `write` permission on the destination:

```json
{
  "users": {
    "manager": {
      "ou=DeptA,ou=organization,dc=example,dc=com": {
        "read": true,
        "write": false,
        "delete": true
      },
      "ou=DeptB,ou=organization,dc=example,dc=com": {
        "read": true,
        "write": true,
        "delete": false
      }
    }
  }
}
```

With this configuration:

- ✅ User `manager` **CAN** move items from DeptA to DeptB (has delete on source, write on destination)
- ❌ User `manager` **CANNOT** move items from DeptB to DeptA (no write on destination DeptA)
- ❌ User `manager` **CANNOT** move items from DeptC to DeptB (no delete permission on source)

## API Integration

### Organization Tree API

The plugin automatically filters the organization tree API (`/api/v1/ldap/organizations/top`):

**Without authzPerBranch:**

```json
{
  "dn": "ou=organization,dc=example,dc=com",
  "ou": "organization"
}
```

**With authzPerBranch (user has access to specific branches):**

```json
[
  {
    "dn": "ou=HR,ou=organization,dc=example,dc=com",
    "ou": "HR"
  },
  {
    "dn": "ou=IT,ou=organization,dc=example,dc=com",
    "ou": "IT"
  }
]
```

## Performance

### Group Caching

Group memberships are cached to reduce LDAP queries:

- **Default TTL**: 60 seconds
- **Configurable**: `--authz-per-branch-cache-ttl`
- **Per-user cache**: Each user's groups cached separately
- **Automatic expiry**: Cache entries expire after TTL
- **Dropped on writes**: any add, delete, rename or move made through
  ldap-rest empties the cache, and so does a modify touching the group member
  attribute or `--ldap-user-main-attribute`. A change made directly in the
  directory waits for the TTL

Cache hit/miss logging:

```
[debug] Group cache hit for user: jdoe
[debug] Group cache miss for user: jsmith - querying LDAP
```

### Optimization Tips

1. **Increase cache TTL** for stable group memberships
2. **Use group permissions** instead of per-user rules
3. **Keep permission config small** - avoid hundreds of rules
4. **Structure LDAP efficiently** - shallow hierarchies perform better

## Security Considerations

### Permission Inheritance

- Sub-branch rules take over from parent branch rules, for what they set
- A rule may restrict a sub-branch as well as widen it, but another source
  (a group) granting more still wins
- Plan branch structure carefully

### Default Permissions

- **Secure by default**: Set `read: false` for sensitive directories
- **Open by default**: Set `read: true` for general access
- Choose based on your security posture

`--authz-per-branch-config` is never empty: unset, it is
`{"default":{"read":true,"write":false,"delete":false}}`, and it applies to
**every** authenticated identity, whatever authenticated it. Loaded beside a
token plugin, `authzDynamic` or an identity provider whose callers no rule
names, this plugin lets them read and refuses every write. Give it an
`authz_for` naming the authentication plugins it was written for — see
[several authorization plugins](README.md#several-authorization-plugins).

### Group-Based Security

- Group DNs must be fully qualified
- Group resolution uses LDAP search - ensure proper indexing

### Authentication Required

This plugin only handles **authorization**. Combine with an authentication plugin:

```bash
--plugin core/auth/token \
--plugin core/auth/authzPerBranch \
--auth-token "secret-token"
```

## Troubleshooting

### Problem: Access Denied

**Symptoms:**

```json
{
  "error": "User jdoe does not have read permission for branch ou=users,dc=example,dc=com"
}
```

**Solutions:**

1. Check user has permission for requested branch:

   ```json
   {
     "users": {
       "jdoe": {
         "ou=users,dc=example,dc=com": {
           "read": true
         }
       }
     }
   }
   ```

2. Verify user is authenticated (check `req.user`)

3. Check default permissions allow access

4. Verify group membership if using group permissions

### Problem: Move Operation Failed

**Symptoms:**

```json
{
  "error": "Internal Server Error",
  "message": "An error occurred"
}
```

With logs showing:

```
User jdoe does not have delete permission for source branch ou=DeptA,dc=example,dc=com
```

or

```
User jdoe does not have write permission for destination branch ou=DeptB,dc=example,dc=com
```

**Solutions:**

1. Verify user has **delete** permission on the source branch (a move
   removes the entry from it)
2. Verify user has **write** permission on the destination branch
3. Move operations require **both** permissions - read on the source is
   not sufficient

Example fix:

```json
{
  "users": {
    "jdoe": {
      "ou=DeptA,dc=example,dc=com": {
        "read": true,
        "write": false,
        "delete": true
      },
      "ou=DeptB,dc=example,dc=com": {
        "read": true,
        "write": true
      }
    }
  }
}
```

### Problem: No Branches Returned

**Symptoms:**
Organization tree API returns empty array or no data.

**Solutions:**

1. Check user has `read` permission for at least one branch
2. Verify DN syntax matches exactly (including spaces, case)
3. Check LDAP base configuration matches permission DNs

### Problem: Permissions Not Updating

**Symptoms:**
Changed permissions don't take effect immediately.

**Solutions:**

1. A membership changed directly in the directory waits for the
   [group cache](#group-caching) TTL
2. Restart server to clear all caches
3. Reduce `--authz-per-branch-cache-ttl` for testing

### Problem: Group Permissions Not Working

**Symptoms:**
User should inherit group permissions but doesn't.

**Solutions:**

1. Verify the user's DN is a member of the group:

   ```bash
   ldapsearch -x -b "dc=example,dc=com" \
     "(member=uid=jdoe,ou=users,dc=example,dc=com)"
   ```

2. Check the group DN in config names the group: it is compared as a DN
   (case and spaces are ignored), but every RDN must be there

3. Check the uid names a single entry:

   ```bash
   ldapsearch -x -b "dc=example,dc=com" "(uid=jdoe)" dn
   ```

4. Ensure group membership uses correct attribute (default: `member`)

5. Configure custom member attribute if needed:
   ```bash
   --ldap-group-member-attribute uniqueMember
   ```

## Integration Examples

### With Token Authentication

```bash
--plugin core/auth/token \
--plugin core/auth/authzPerBranch \
--auth-token "admin-token" \
--authz-per-branch-config '{
  "default": {"read": false, "write": false, "delete": false}
}'
```

### With OpenID Connect

```bash
--plugin core/auth/openidconnect \
--plugin core/auth/authzPerBranch \
--oidc-server "https://auth.example.com" \
--oidc-client-id "ldap-rest" \
--oidc-client-secret "secret" \
--oidc-session-secret "a-session-key-of-32-characters-min" \
--base-url "https://api.example.com" \
--authz-per-branch-config '{
  "users": {
    "user@example.com": {
      "ou=organization,dc=example,dc=com": {"read": true, "write": true}
    }
  }
}'
```

### With LemonLDAP::NG

```bash
--plugin core/auth/llng \
--plugin core/auth/authzPerBranch \
--llng-ini /etc/lemonldap-ng/lemonldap-ng.ini \
--authz-per-branch-config '{"default": {"read": true}}'
```

## See Also

- [Authentication Plugins](authentication.md) - Setup authentication
- [LDAP Organizations](ldapOrganizations.md) - Organization tree management
- [LDAP Groups](ldapGroups.md) - Group management
