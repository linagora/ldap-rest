# Plugin Dependency Graph

This document describes the dependencies between LDAP-Rest plugins. There are three types of dependencies:

1. **Explicit Dependencies**: Defined in the `dependencies` property of a plugin class
2. **Service Dependencies**: A plugin reaches a typed interface another one provides, see [plugin services](services.md)
3. **Hook Dependencies**: Implicit dependencies through hooks (one plugin provides a hook, another consumes it)

## Dependency Types

### Explicit Dependencies

These are declared in the plugin's `dependencies` property and are required for the plugin to function.

```typescript
dependencies = {
  ldapGroups: 'core/ldap/ldapGroups',
  onLdapChange: 'core/ldap/onChange',
};
```

A dependency is loaded when the plugin registers, unless a plugin of that
name already is. A module requested again under the same name and without
overrides — a dependency also given to `--plugin`, or an entry listed twice —
is loaded once: the second request waits for the first. Only an entry with
overrides builds a second instance, and it needs a name of its own.

### Service Dependencies

A plugin provides a typed interface under a token, and a consumer reaches it
with `this.service(token)`. The token replaces the registry name as the way to
find another plugin's code; `dependencies` still decides what loads first. A
consumer whose provider is absent gets `null` and a single warning.

See [plugin services](services.md) for the token, the provided interface and
the registration rules.

### Hook Dependencies

**Hook Providers**: Plugins that implement hooks (via `hooks: Hooks = { ... }`)
**Hook Consumers**: Plugins that raise hooks (via `this.hookBus`)

## Complete Dependency Graph

### Authentication Plugins

#### `authToken` (core/auth/token)

- **Dependencies**: None
- **Provides Hooks**: None
- **Consumes Hooks**: None
- **Notes**: Standalone authentication plugin

#### `authLemonldapNg` (core/auth/llng)

- **Dependencies**: None
- **Provides Hooks**: None
- **Consumes Hooks**: None
- **Notes**: LemonLDAP::NG SSO integration

#### `openidconnect` (core/auth/openidconnect)

- **Dependencies**: None
- **Provides Hooks**: None
- **Consumes Hooks**: `beforeAuth`, `afterAuth`
- **Notes**: OAuth2/OIDC authentication

#### `saml` (core/auth/saml)

- **Dependencies**: `storage` (core/storage), which keeps the sessions
- **Provides Hooks**: None
- **Consumes Hooks**: `beforeAuth`, `afterAuth`
- **Notes**: SAML 2.0 service provider; needs the Lasso library

#### `crowdsec` (core/auth/crowdsec)

- **Dependencies**: None
- **Provides Hooks**: None
- **Consumes Hooks**: None
- **Notes**: IP blocking via CrowdSec (must be loaded before auth plugins)

#### `rateLimit` (core/auth/rateLimit)

- **Dependencies**: None
- **Provides Hooks**: None
- **Consumes Hooks**: None
- **Notes**: Rate limiting (must be loaded before auth plugins)

#### `authzPerBranch` (core/auth/authzPerBranch)

- **Dependencies**: None (requires any auth plugin to be loaded first)
- **Provides Hooks**: Authorization hooks via `AuthzBase`
- **Consumes Hooks**: None
- **Notes**: Branch-level authorization

#### `authzLinid1` (core/auth/authzLinid1)

- **Dependencies**: None (requires any auth plugin to be loaded first)
- **Provides Hooks**: Authorization hooks via `AuthzBase`
- **Consumes Hooks**: None
- **Notes**: LinID 1.x authorization integration

#### `bcl` (core/bcl)

- **Dependencies**: `core/storage` — **required**: a logout check with
  nowhere to record what died would leave every session outliving the logout
  that closed it, so the plugin refuses to start
- **Provides Hooks**: None
- **Consumes Hooks**: `oidclogouttoken`, `oidcsessionvalid`
- **Notes**: Back-Channel Logout. Records only the sessions a provider
  declared dead; needs `core/auth/openidconnect` to raise those hooks

### LDAP Core Plugins

#### `onLdapChange` (core/ldap/onChange)

- **Dependencies**: None
- **Provides Hooks**:
  - `ldapmodifyrequest` - Before LDAP modify
  - `ldapmodifydone` - After LDAP modify
- **Consumes Hooks**: (Fires these hooks for other plugins to consume)
  - `onLdapChange` - Any LDAP change
  - `onLdapMailChange` - Mail attribute changed
  - `onLdapQuotaChange` - Quota attribute changed
  - `onLdapForwardChange` - Forward attribute changed
  - `onLdapAliasChange` - Alias attribute changed
  - `onLdapDisplayNameChange` - Display name changed
- **Notes**: Core plugin for change detection and notification

#### `ldapFlatGeneric` (core/ldap/flatGeneric)

- **Dependencies**: None
- **Provides Hooks**: Dynamic hooks based on entity type (e.g., `ldap{Entity}add`, `ldap{Entity}modify`, etc.)
- **Consumes Hooks**: Entity-specific hooks
- **Notes**: Creates multiple plugin instances based on schemas

#### `ldapGroups` (core/ldap/groups)

- **Dependencies**: None
- **Provides Hooks**:
  - `ldapdeleterequest` - Before LDAP delete (checks group membership)
- **Consumes Hooks**:
  - `ldapgroupadd` - Before adding group
  - `ldapgroupadddone` - After adding group
  - `ldapgroupmodify` - Before modifying group
  - `ldapgroupmodifydone` - After modifying group
  - `ldapgrouprename` - Before renaming group
  - `ldapgrouprenamedone` - After renaming group
  - `ldapgroupdelete` - Before deleting group
  - `ldapgroupdeletedone` - After deleting group
  - `ldapgroupaddmember` - Before adding member
  - `ldapgroupdeletemember` - Before deleting member
  - `ldapgroupvalidatemembers` - Validate group members
  - `_ldapgrouplist` - Filter group list
  - `ldapgroupvalidatenew` - Validate new group
  - `ldapgroupvalidatechanges` - Validate group changes
- **Notes**: Central group management plugin

#### `ldapOrganizations` (core/ldap/organization)

- **Dependencies**: None; its move route needs `ldapDepartmentSync`
  (core/ldap/departmentSync), and refuses every move without it
- **Provides Hooks**:
  - `ldapaddrequest` - Validates organization link/path on add
  - `ldapmodifyrequest` - Validates organization link/path on modify
  - `ldapdeleterequest` - Prevents deleting non-empty organizations
  - `ldaprenamerequest` - Validates organization renames
- **Consumes Hooks**:
  - `getOrganisationTop` - Filter top organization
- **Notes**: Hierarchical organization management

#### `ldapDepartmentSync` (core/ldap/departmentSync)

- **Dependencies**: None; uses `ldapEnterpriseRules` (core/ldap/enterpriseRules)
  when loaded
- **Provides Hooks**:
  - `ldaprenamedone` - After organization rename/move, updates all resources
- **Consumes Hooks**: None
- **Notes**: Synchronizes department links when organizations are renamed;
  with `ldapEnterpriseRules`, also the other references, see
  [Move Organization](../usage/plugins/ldap/organizations.md#move-organization)

#### `externalUsersInGroups` (core/ldap/externalUsersInGroups)

- **Dependencies**:
  - `ldapGroups: 'core/ldap/ldapGroups'` ⚠️ **Required**
- **Provides Hooks**:
  - `ldapgroupvalidatemembers` - Auto-creates external users
- **Consumes Hooks**:
  - `externaluserentry` - Modify external user entry before creation
  - `externaluseradded` - After external user is created
- **Notes**: Auto-creates external contacts when added to groups

#### `trash` (core/ldap/trash)

- **Dependencies**: None
- **Provides Hooks**:
  - `ldapdeleterequest` - Intercepts deletes and moves to trash
- **Consumes Hooks**: None
- **Notes**: Soft delete system

#### `ldapBulkImport` (core/ldap/bulkImport)

- **Dependencies**: None
- **Provides Hooks**: None
- **Consumes Hooks**: None
- **Notes**: CSV-based bulk import (uses schema-driven configuration)

### Twake Integration Plugins

#### `james` (twake/james)

- **Dependencies**:
  - `onLdapChange: 'core/ldap/onChange'` ⚠️ **Required**
  - `ldapGroups: 'core/ldap/groups'` ⚠️ **Required**
  - `accountServices: 'core/twake/accountServices'` - serves its mail state
- **Provides Hooks**:
  - `ldapadddone` - After user added
  - `onLdapMailChange` - Syncs mailbox on mail change
  - `onLdapAliasChange` - Syncs aliases
  - `onLdapQuotaChange` - Syncs quota
  - `onLdapForwardChange` - Syncs forwarding
  - `onLdapChange` - General LDAP change handling
  - `onLdapDisplayNameChange` - Syncs display name
  - `onLdapEntryChange` - Follows team mailboxes
- **Consumes Hooks**: (Hooks provided by `onLdapChange`)
- **Notes**: Synchronizes LDAP users/groups with Apache James mail server

#### `migrationProxy` (twake/migrationProxy)

- **Dependencies**:
  - `onLdapChange: 'core/ldap/onChange'` ⚠️ **Required**
- **Provides Hooks**: None
- **Consumes Hooks**: `onLdapEntryChange` (provided by `onLdapChange`)
- **Notes**: Keeps the migrated-users list of the Twake Mail migration proxy, see [mail-migration](../usage/plugins/integrations/mail-migration.md)

#### `calendar` (twake/calendar)

- **Dependencies**:
  - `onLdapChange: 'core/ldap/onChange'` ⚠️ **Required**
  - `accountServices: 'core/twake/accountServices'` - serves its calendar state
- **Provides Hooks**:
  - `ldapcalendarResourceadddone` - After calendar resource added
  - `ldapcalendarResourcemodifydone` - After calendar resource modified
  - `ldapcalendarResourcedeletedone` - After calendar resource deleted
  - `onLdapChange` - Propagates user email / name changes
- **Consumes Hooks**: (Hooks provided by `onLdapChange`)
- **Notes**: Synchronizes calendar resources and registered users with Twake
  Calendar. Formerly `calendarResources`, still loadable under that name

#### `twakeInstances` (twake/instances)

- **Dependencies**:
  - `rabbitmq: 'core/rabbitmq'` ⚠️ **Required**
  - `accountServices: 'core/twake/accountServices'` - serves its workplace state
- **Provides Hooks**: None
- **Consumes Hooks**: None
- **Notes**: Gives each account its Workplace instance, see
  [instances](../usage/plugins/integrations/instances.md)

#### `accountServices` (twake/accountServices)

- **Dependencies**: None
- **Provides Services**: `AccountServicesRegistry`, where `james`, `calendar`
  and `twakeInstances` register the check and the setup of their service
- **Notes**: The state of an account's Twake services, see
  [account services](../usage/plugins/integrations/account-services.md)

#### `appAccountsConsistency` (twake/appAccountsConsistency)

- **Dependencies**:
  - `onLdapChange: 'core/ldap/onChange'` ⚠️ **Required**
- **Provides Hooks**:
  - `ldapadddone` - After user added, creates principal applicative account
  - `onLdapMailChange` - When mail changes, updates applicative accounts
- **Consumes Hooks**: (Hooks provided by `onLdapChange`)
- **Notes**: Automatically creates and maintains principal applicative accounts (uid=mail)

#### `appAccountsApi` (twake/appAccountsApi)

- **Dependencies**:
  - `authToken: 'core/auth/token'` ⚠️ **Required** (or another auth plugin)
  - `appAccountsConsistency: 'core/twake/appAccountsConsistency'` ⚠️ **Required**
- **Provides Hooks**: None
- **Consumes Hooks**: None
- **Notes**: RESTful API for managing applicative accounts (device/app-specific accounts). Depends on `appAccountsConsistency` for automatic cleanup and synchronization of app accounts.

### Utility Plugins

#### `static` (core/static)

- **Dependencies**: None
- **Provides Hooks**: None
- **Consumes Hooks**: None
- **Notes**: Serves static files and JSON schemas

#### `weblogs` (core/weblogs)

- **Dependencies**: None
- **Provides Hooks**: None
- **Consumes Hooks**: None
- **Notes**: HTTP request logging

#### `storage` (core/storage)

- **Dependencies**: None (the `ldap` backend uses the server's connection)
- **Provides Hooks**: None
- **Consumes Hooks**: None
- **Notes**: Keyed storage with a deadline. Only one instance may be loaded —
  a second one is refused rather than leaving registration order to decide
  which answers

#### `configApi` (core/configApi)

- **Dependencies**: None (reads configuration from other loaded plugins)
- **Provides Hooks**: None
- **Consumes Hooks**: None
- **Notes**: Exposes API configuration for frontend applications

### Demo Plugins

#### `hello` (demo/helloworld)

- **Dependencies**: None
- **Provides Hooks**: None
- **Consumes Hooks**: `hello` (demonstrates hook system)
- **Notes**: Example plugin for development/testing

## Dependency Chains

### Mail Server Integration Chain

```
james (twake/james)
  ├─→ requires: onLdapChange (core/ldap/onChange)
  │   └─→ provides: ldapmodifyrequest, ldapmodifydone
  │   └─→ fires: onLdapMailChange, onLdapQuotaChange, etc.
  └─→ requires: ldapGroups (core/ldap/groups)
      └─→ provides: ldapdeleterequest
      └─→ consumes: ldapgroup* hooks
```

### External Users Chain

```
externalUsersInGroups (core/ldap/externalUsersInGroups)
  └─→ requires: ldapGroups (core/ldap/ldapGroups)
      └─→ provides: ldapgroupvalidatemembers hook
      └─→ consumes: externaluserentry, externaluseradded hooks
```

### Organization Sync Chain

```
ldapOrganizations (core/ldap/organizations)
  └─→ its move route needs: departmentSync (core/ldap/departmentSync)
      └─→ provides: ldaprenamedone hook
      └─→ updates resources when organizations are renamed
```

### Delete Interception Chain

```
trash (core/ldap/trash)
  └─→ provides: ldapdeleterequest hook
      └─→ intercepts deletes, moves to trash instead

ldapGroups (core/ldap/groups)
  └─→ provides: ldapdeleterequest hook
      └─→ checks group membership before delete

ldapOrganizations (core/ldap/organization)
  └─→ provides: ldapdeleterequest hook
      └─→ prevents deleting non-empty organizations
```

**Note**: Multiple plugins can provide the same hook. Hooks are executed as chains, allowing multiple plugins to participate in the same operation.

## Visual Dependency Graph

### ASCII Dependency Graph

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                         AUTHENTICATION LAYER                                 │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  ┌──────────┐  ┌──────────┐  ┌──────────────┐  ┌─────────────┐             │
│  │crowdsec  │  │rateLimit │  │authToken     │  │authLLNG     │             │
│  │          │  │          │  │              │  │             │             │
│  └──────────┘  └──────────┘  └──────────────┘  └─────────────┘             │
│                                                                              │
│                ┌──────────────┐  ┌─────────────┐  ┌─────────────┐          │
│                │openidconnect │  │authzPerBranch│  │authzLinid1 │          │
│                │              │  │             │  │             │          │
│                └──────────────┘  └─────────────┘  └─────────────┘          │
│                                                                              │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                            LDAP CORE LAYER                                   │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  ┌────────────────┐         ┌──────────────┐         ┌───────────────┐     │
│  │  onChange      │         │   groups     │         │organizations  │     │
│  │  (change       │         │  (group      │         │  (org tree)   │     │
│  │  detection)    │         │  management) │         │               │     │
│  └────────────────┘         └──────────────┘         └───────────────┘     │
│         │                          │                          │             │
│         │                          │                          │             │
│         │                    ┌─────┴──────┐                  │             │
│         │                    │            │                  │             │
│         │         ┌──────────▼───────┐    │                  │             │
│         │         │externalUsers     │    │                  │             │
│         │         │InGroups          │    │                  │             │
│         │         │(auto-create)     │    │                  │             │
│         │         └──────────────────┘    │                  │             │
│         │                                 │                  │             │
│         │                          ┌──────▼──────────┐       │             │
│  ┌──────▼────────┐                │  flatGeneric    │◄──────┘             │
│  │departmentSync │◄───────────────│  (entity mgmt)  │                     │
│  │(org rename)   │  (optional)    │                 │                     │
│  └───────────────┘                └─────────────────┘                     │
│                                                                              │
│  ┌──────────┐  ┌──────────────┐                                            │
│  │  trash   │  │ bulkImport   │                                            │
│  │(soft del)│  │  (CSV import)│                                            │
│  └──────────┘  └──────────────┘                                            │
│                                                                              │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                       INTEGRATION LAYER                                      │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  ┌────────────────────────────┐      ┌──────────────────────────┐          │
│  │        james               │      │  calendar                │          │
│  │  (Apache James sync)       │      │  (Twake Calendar sync)   │          │
│  │                            │      │                          │          │
│  │  Requires:                 │      │                          │          │
│  │    • onChange ─────────────┼──┐   │                          │          │
│  │    • groups ───────────────┼──┘   │                          │          │
│  └────────────────────────────┘      └──────────────────────────┘          │
│                                                                              │
└─────────────────────────────────────────────────────────────────────────────┘
                                      │
                                      ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                         UTILITY LAYER                                        │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  ┌──────────┐  ┌──────────┐  ┌──────────────┐                              │
│  │  static  │  │ weblogs  │  │  configApi   │                              │
│  │(files)   │  │(logging) │  │(config API)  │                              │
│  └──────────┘  └──────────┘  └──────────────┘                              │
│                                                                              │
└─────────────────────────────────────────────────────────────────────────────┘


Legend:
  ──►  Explicit dependency (required)
  ◄──  Optional dependency
  │    Hook relationship
```

### Detailed Dependency Connections

```
┌──────────────────────────────────────────────────────────────┐
│ EXPLICIT DEPENDENCIES (Plugin A requires Plugin B)           │
└──────────────────────────────────────────────────────────────┘

james                 ──────►  onChange (core/ldap/onChange)
                      ──────►  groups (core/ldap/groups)

externalUsersInGroups ──────►  groups (core/ldap/groups)

organizations         ─ ─ ─►  departmentSync (for moves)


┌──────────────────────────────────────────────────────────────┐
│ HOOK DEPENDENCIES (Plugin A fires hooks, Plugin B consumes)  │
└──────────────────────────────────────────────────────────────┘

onChange ─┬─ fires ──► onLdapChange ────────► james
          ├─ fires ──► onLdapMailChange ────► james
          ├─ fires ──► onLdapQuotaChange ───► james
          ├─ fires ──► onLdapAliasChange ───► james
          ├─ fires ──► onLdapForwardChange ─► james
          └─ fires ──► onLdapDisplayNameChange ─► james

groups ───── fires ──► ldapgroupvalidatemembers ──► externalUsersInGroups

departmentSync ── fires ──► ldaprenamedone ──► flatGeneric instances


┌──────────────────────────────────────────────────────────────┐
│ HOOK PROVIDERS (Plugins that intercept LDAP operations)      │
└──────────────────────────────────────────────────────────────┘

LDAP Delete Request Chain (multiple plugins):
  trash           ──► ldapdeleterequest (moves to trash)
  groups          ──► ldapdeleterequest (checks members)
  organizations   ──► ldapdeleterequest (checks empty)

LDAP Modify Request Chain:
  onChange        ──► ldapmodifyrequest (detects changes)
  organizations   ──► ldapmodifyrequest (validates org links)

LDAP Add Request Chain:
  organizations   ──► ldapaddrequest (validates org links)

LDAP Rename Request Chain:
  organizations   ──► ldaprenamerequest (validates renames)
```

### Mermaid Diagram (for GitHub/viewers)

```mermaid
graph TB
    %% Authentication plugins
    authToken[authToken]
    authLLNG[authLemonldapNg]
    openidconnect[openidconnect]
    crowdsec[crowdsec]
    rateLimit[rateLimit]
    authzPerBranch[authzPerBranch]
    authzLinid1[authzLinid1]

    %% LDAP Core
    onChange[onLdapChange]
    flatGeneric[ldapFlatGeneric]
    groups[ldapGroups]
    organizations[ldapOrganizations]
    departmentSync[ldapDepartmentSync]
    externalUsers[externalUsersInGroups]
    trash[trash]
    bulkImport[ldapBulkImport]

    %% Twake Integration
    james[james]
    calendar[calendar]
    accountServices[accountServices]

    %% Utility
    static[static]
    weblogs[weblogs]
    configApi[configApi]

    %% Explicit dependencies
    james -->|requires| onChange
    james -->|requires| groups
    james -->|loads| accountServices
    calendar -->|loads| accountServices
    externalUsers -->|requires| groups
    organizations -.->|moves need| departmentSync

    %% Hook dependencies (major ones)
    onChange -.->|fires hooks| james
    groups -.->|validates members| externalUsers

    %% Styling
    classDef auth fill:#e1f5ff,stroke:#0288d1
    classDef ldap fill:#e8f5e9,stroke:#388e3c
    classDef twake fill:#fff3e0,stroke:#f57c00
    classDef util fill:#f3e5f5,stroke:#7b1fa2

    class authToken,authLLNG,openidconnect,crowdsec,rateLimit,authzPerBranch,authzLinid1 auth
    class onChange,flatGeneric,groups,organizations,departmentSync,externalUsers,trash,bulkImport ldap
    class james,calendar,accountServices twake
    class static,weblogs,configApi util
```

## Loading Order Recommendations

### 1. Security Plugins (must load first)

1. `crowdsec` - IP blocking
2. `rateLimit` - Rate limiting

### 2. Authentication Plugins

3. `authToken` OR `authLemonldapNg` OR `openidconnect`
4. `authzPerBranch` OR `authzLinid1` (optional, after auth)

### 3. LDAP Core Plugins

5. `onChange` - Required by `james`
6. `groups` - Required by `james` and `externalUsersInGroups`
7. `organizations` - Organization management
8. `departmentSync` - Needed by the `organizations` move route
9. `flatGeneric` - Entity management
10. `externalUsersInGroups` - After `groups`
11. `trash` - Soft delete (optional)
12. `bulkImport` - Bulk import (optional)

### 4. Integration Plugins

13. `james` - After `onChange` and `groups`
14. `calendar` - Twake Calendar sync (optional)

### 5. Utility Plugins (can load anytime)

- `static` - Static files
- `weblogs` - Logging
- `configApi` - Configuration API
- `storage` - Keyed storage. Written anywhere in the configuration, but
  loaded before the others: its consumers have to find it registered, so it
  is in the priority list

## Plugin Priority System

LDAP-Rest uses a priority system defined in
[`src/plugins/priority.json`](../../src/plugins/priority.json), which is the
list itself — copying it here is how this section came to name two plugins
the file does not and to omit four it does.

Plugins in that list are loaded one at a time, in its order, before every
other plugin is loaded in parallel. Two reasons put a plugin there: a
security plugin whose middleware must sit ahead of the routes it guards, and
a plugin others depend on, which has to be registered before the batch its
consumers land in — `core/storage` is there for the second reason.

The list matches on the **module**, so a named instance
(`core/auth/token:authAdmins:{…}`) keeps its rank, and every instance of a
priority module is loaded in that first pass, in configuration order. It
used to be matched on the whole `--plugin` string, which sent exactly the
configurations that carry per-instance options into the parallel batch —
`core/auth/trustedProxy` named that way registered after the routes it
guards.

## Hook Execution Order

Hooks are executed in the order plugins are loaded, with one exception: the
request hooks of authorization plugins (`ldapsearchrequest`, `ldapaddrequest`,
`ldapmodifyrequest`, `ldapdeleterequest`, `ldaprenamerequest`) run before any
other plugin's, in the order the authorization plugins loaded. The first hook
to throw answers the request, so a caller who may not make an operation is
refused before a plugin judges its content, or replaces it.
`ldapsearchfilter` keeps the load order. For chained hooks:

1. First plugin in chain can modify/validate data
2. Returns modified data to next plugin
3. Last plugin's return value is used

For notified hooks, see [hooks](hooks.md#the-bus):

- All hooks run one after the other, in load order
- A failing one is logged and the next still runs

**Example**: `ldapdeleterequest` chain

```
Request → authorization → trash (moves to trash) → groups (checks members) → organizations (checks empty) → LDAP
```

## Creating Plugins with Dependencies

### Explicit Dependencies

```typescript
export default class MyPlugin extends DmPlugin {
  name = 'myPlugin';

  dependencies = {
    ldapGroups: 'core/ldap/ldapGroups',
    onChange: 'core/ldap/onChange',
  };
}
```

### Consuming Hooks

```typescript
export default class MyPlugin extends DmPlugin {
  hooks: Hooks = {
    onLdapMailChange: async ([dn, oldMail, newMail]) => {
      // React to mail changes
      console.log(`Mail changed from ${oldMail} to ${newMail}`);
    },
  };
}
```

### Providing Hooks

A hook is declared in `src/hooks.ts` before anything raises it, and raised
through the bus of the kind it is, see [hooks](hooks.md#the-bus):

```typescript
export default class MyPlugin extends DmPlugin {
  async someMethod() {
    // Thread a value through the subscribers of a chained hook
    value = await this.hookBus.chain('ldapsearchopts', value);
    // Tell the subscribers of a notified one, without waiting for them
    this.hookBus.notify('ldapadddone', dn, entry, changeContext(req));
  }
}
```

## Dependency Validation

LDAP-Rest validates dependencies at startup:

1. Checks all `dependencies` properties
2. Ensures required plugins are loaded
3. Fails with error if dependencies missing
4. Logs warning for optional dependencies

## Best Practices

1. **Declare explicit dependencies**: Use `dependencies` property for hard requirements
2. **Document hook dependencies**: Comment which hooks your plugin consumes
3. **Use optional dependencies carefully**: Check if plugin is loaded before using
4. **Respect load order**: Security → Auth → LDAP → Integration → Utility
5. **Test plugin isolation**: Ensure plugin works when optional dependencies are missing
6. **Avoid circular dependencies**: Plugin A shouldn't require Plugin B if B requires A
7. **Use hooks for loose coupling**: Prefer hooks over direct plugin references

## See Also

- [Plugin Development Guide](DEVELOPER_GUIDE.md)
- [Hook System Documentation](../src/hooks/README.md)
- [Plugin Priority Configuration](../src/plugins/priority.json)
