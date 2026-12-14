# REST API Guide

This guide covers the LDAP-Rest REST API for managing LDAP users, groups, and organizations. The API follows REST conventions and returns JSON responses.

## Table of Contents

- [Getting Started](#getting-started)
- [Authentication](#authentication)
- [Configuration API](#configuration-api)
- [Organizations API](#organizations-api)
- [Users API](#users-api)
- [Groups API](#groups-api)
- [Error Handling](#error-handling)

---

## Getting Started

### Base URL

All API endpoints are prefixed with `/api/v1` by default:

```
http://localhost:8081/api/v1
```

### Content Type

All requests and responses use JSON:

```
Content-Type: application/json
```

### Request Headers

Required headers for all requests:

```http
Accept: application/json
```

For authenticated endpoints, include the authentication token:

```http
Authorization: Bearer your-token-here
```

---

## Authentication

LDAP-Rest supports multiple authentication methods. Choose the one that fits your infrastructure.

### 1. No Authentication (Development Only)

For development and testing, you can run LDAP-Rest without authentication:

```bash
npx ldap-rest \
  --ldap-url ldap://localhost:389 \
  --ldap-dn cn=admin,dc=example,dc=com \
  --ldap-pwd admin \
  --ldap-base dc=example,dc=com
```

**Warning:** Never use this in production environments.

### 2. Token Bearer Authentication

Simple stateless authentication using bearer tokens.

**Configuration:**

```bash
--plugin core/auth/token \
--auth-token "secret-token-1" \
--auth-token "secret-token-2"
```

**Usage:**

```bash
curl -H "Authorization: Bearer secret-token-1" \
     -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/users
```

**Use Cases:**

- Development and testing
- Service-to-service communication
- CI/CD pipelines
- Simple deployments without SSO

### 3. OpenID Connect

OAuth 2.0 / OpenID Connect authentication for modern web applications.

**Configuration:**

```bash
--plugin core/auth/openidconnect \
--oidc-server https://auth.example.com \
--oidc-client-id ldap-rest \
--oidc-client-secret your-secret \
--oidc-session-secret a-session-key-of-32-characters-min
```

> **NB**: the `redirect_uri` is `https://ldap-rest-server/callback`

**Usage:**

After authentication you can access to the whole API:

```bash
curl -H "Authorization: Bearer oidc-access-token" \
     -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/users
```

### 4. LemonLDAP::NG _(Native)_

Integration with LemonLDAP::NG Web SSO solution if not using OpenID-Connect.

**Configuration:**

```bash
--plugin core/auth/llng \
--llng-ini /etc/lemonldap-ng/lemonldap-ng.ini
```

The plugin reads user information from the `Lm-Remote-User` header set by LemonLDAP::NG.

---

## Configuration API

The Configuration API exposes available features, endpoints, and schemas. Your application can discover capabilities at runtime.

### Get Configuration

Retrieve the complete API configuration including all available resources and their endpoints.

**Endpoint:** `GET /api/v1/config`

**Example Request:**

```bash
curl -H "Accept: application/json" \
     http://localhost:8081/api/v1/config
```

**Example Response:**

```json
{
  "apiPrefix": "/api",
  "ldapBase": "dc=example,dc=com",
  "version": "1.2.1",
  "features": {
    "flatResources": [
      {
        "name": "standardUser",
        "singularName": "user",
        "pluralName": "users",
        "mainAttribute": "uid",
        "objectClass": [
          "top",
          "inetOrgPerson",
          "organizationalPerson",
          "person"
        ],
        "base": "ou=users,dc=example,dc=com",
        "schema": {
          "strict": true,
          "attributes": {
            "uid": {
              "type": "string",
              "required": true,
              "role": "identifier"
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
              "required": false,
              "role": "primaryEmail"
            }
          }
        },
        "schemaUrl": "/static/schemas/standard/users.json",
        "endpoints": {
          "list": "/api/v1/ldap/users",
          "get": "/api/v1/ldap/users/:id",
          "create": "/api/v1/ldap/users",
          "update": "/api/v1/ldap/users/:id",
          "delete": "/api/v1/ldap/users/:id"
        }
      }
    ],
    "groups": {
      "enabled": true,
      "base": "ou=groups,dc=example,dc=com",
      "mainAttribute": "cn",
      "objectClass": ["top", "groupOfNames"],
      "dummyUser": "cn=fakeuser",
      "endpoints": {
        "list": "/api/v1/ldap/groups",
        "get": "/api/v1/ldap/groups/:id",
        "create": "/api/v1/ldap/groups",
        "update": "/api/v1/ldap/groups/:id",
        "delete": "/api/v1/ldap/groups/:id",
        "addMember": "/api/v1/ldap/groups/:id/members",
        "removeMember": "/api/v1/ldap/groups/:id/members/:memberId"
      }
    },
    "organizations": {
      "enabled": true,
      "topOrganization": "ou=organization,dc=example,dc=com",
      "organizationClass": ["top", "organizationalUnit"],
      "linkAttribute": "departmentNumber",
      "pathAttribute": "displayName",
      "pathSeparator": " / ",
      "maxSubnodes": 50,
      "endpoints": {
        "getTop": "/api/v1/ldap/organizations",
        "get": "/api/v1/ldap/organizations/:dn",
        "getSubnodes": "/api/v1/ldap/organizations/:dn/subnodes",
        "searchSubnodes": "/api/v1/ldap/organizations/:dn/subnodes/search",
        "search": "/api/v1/ldap/organizations/:dn/search"
      }
    }
  }
}
```

**Response Fields:**

- `apiPrefix`: API URL prefix (default: `/api`)
- `ldapBase`: LDAP base DN
- `version`: the server's version, as its `package.json` declares it. A client
  compares it with the range it supports and tells an administrator when the
  server is older. Optional: an installation that moved that file leaves it
  out, and a client must then work without it
- `features.ldapFlatGeneric.flatResources`: Array of flat LDAP resources (users, positions, etc.)
- `features.ldapGroups`: Group management configuration (if enabled)
- `features.ldapGroups.dummyUser`: the placeholder member of empty groups
  (`--group-dummy-user`), absent when none is configured. The groups routes
  hide it from `member`, but the audit records it: a client hides it there,
  comparing DNs, not strings
- `features.ldapOrganizations`: Organization tree configuration (if enabled)
- `features.externalUsersInGroups`: where to send an external group member
  (if enabled), [details](../../usage/plugins/ldap/external-users.md#config-api)
- `features.openidconnect.endpoints.logout`: the logout route, when OpenID Connect
  guards the server ([details](../../usage/plugins/auth/oidc.md#logout))

---

## Organizations API

Manage hierarchical organizational units (OUs) in your LDAP directory.

### Get Top Organization

Retrieve the top-level organization entry.

**Endpoint:** `GET /api/v1/ldap/organizations/top`

**Example Request:**

```bash
curl -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/organizations/top
```

**Example Response:**

```json
{
  "dn": "ou=organization,dc=example,dc=com",
  "objectClass": ["organizationalUnit", "top"],
  "ou": "organization",
  "description": "Root organization"
}
```

### Get Organization by DN

Retrieve a specific organization by its Distinguished Name.

**Endpoint:** `GET /api/v1/ldap/organizations/:dn`

**Parameters:**

- `:dn` - URL-encoded Distinguished Name

**Example Request:**

```bash
curl -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/organizations/ou%3Dit%2Cou%3Dorganization%2Cdc%3Dexample%2Cdc%3Dcom
```

**Example Response:**

```json
{
  "dn": "ou=it,ou=organization,dc=example,dc=com",
  "objectClass": ["organizationalUnit", "top"],
  "ou": "it",
  "description": "IT Department"
}
```

### Get Organization Subnodes

Retrieve all child organizational units and linked entities (users/groups) for an organization.

**Endpoint:** `GET /api/v1/ldap/organizations/:dn/subnodes?objectClass={class}`

**Parameters:**

- `:dn` - URL-encoded Distinguished Name
- `objectClass` (optional) - Filter results by LDAP objectClass (e.g., `twakeAccount`, `groupOfNames`, `organizationalUnit`)

**Response Limit:** Returns up to 50 linked entities by default (configurable via `--ldap-organization-max-subnodes`)

**Example Requests:**

```bash
# Get all subnodes (users, groups, and sub-OUs)
curl -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/organizations/ou%3Dit%2Cou%3Dorganization%2Cdc%3Dexample%2Cdc%3Dcom/subnodes

# Get only users
curl -H "Accept: application/json" \
     "http://localhost:8081/api/v1/ldap/organizations/ou%3Dit%2Cou%3Dorganization%2Cdc%3Dexample%2Cdc%3Dcom/subnodes?objectClass=twakeAccount"

# Get only groups
curl -H "Accept: application/json" \
     "http://localhost:8081/api/v1/ldap/organizations/ou%3Dit%2Cou%3Dorganization%2Cdc%3Dexample%2Cdc%3Dcom/subnodes?objectClass=groupOfNames"
```

**Example Response:**

```json
[
  {
    "dn": "ou=engineering,ou=it,ou=organization,dc=example,dc=com",
    "objectClass": ["organizationalUnit", "top"],
    "ou": "engineering",
    "description": "Engineering Team"
  },
  {
    "dn": "uid=john.doe,ou=users,dc=example,dc=com",
    "objectClass": ["inetOrgPerson", "top"],
    "uid": "john.doe",
    "cn": "John Doe",
    "departmentNumber": "ou=it,ou=organization,dc=example,dc=com"
  }
]
```

### Search Organization Subnodes

Search for subnodes matching a query string within an organization.

**Endpoint:** `GET /api/v1/ldap/organizations/:dn/subnodes/search?q=query`

**Parameters:**

- `:dn` - URL-encoded Distinguished Name
- `q` - Search query (required)

**Example Request:**

```bash
curl -H "Accept: application/json" \
     "http://localhost:8081/api/v1/ldap/organizations/ou%3Dit%2Cou%3Dorganization%2Cdc%3Dexample%2Cdc%3Dcom/subnodes/search?q=john"
```

**Example Response:**

```json
[
  {
    "dn": "uid=john.doe,ou=users,dc=example,dc=com",
    "objectClass": ["inetOrgPerson", "top"],
    "uid": "john.doe",
    "cn": "John Doe",
    "mail": "john.doe@example.com",
    "departmentNumber": "ou=it,ou=organization,dc=example,dc=com"
  }
]
```

### Search Organizations in a Subtree

Search the organizations under a node, at any depth, the node itself included.
Where the subnodes search only looks at the direct children and adds the linked
users and groups, this one answers organizations only, which makes it the call
behind a department autocomplete over a wide tree.

**Endpoint:** `GET /api/v1/ldap/organizations/:dn/search?q=query`

**Parameters:**

- `:dn` - URL-encoded Distinguished Name of the node to search under
- `q` - Search query (required), matched against `ou`, `description` and, when
  `--ldap-organization-path-attribute` is set, the path attribute, so
  `Government / lin` matches by path

**Limit:** at most `--ldap-organization-max-subnodes` (default 50)
organizations are returned. A partial answer ends with a `moreIndicator` entry
at `more-organizations-<dn>` (`_isMoreIndicator: "true"`, `_displayedCount`
holding the number of organizations kept), which a client must drop before
using the rest. It says which limit cut the answer:

- **the cap**: more organizations matched than it allows. The entry also
  carries `_totalCount`, and a narrower query is the way to the rest.
- **the directory**: it refused to list every match in one answer. There is no
  `_totalCount`, since nothing counted the rest, and ldap-rest logs a warning:
  the fix is the size limit of the account ldap-rest binds as (`olcLimits`, or
  `olcSizeLimit`).

**Example Request:**

```bash
curl -H "Accept: application/json" \
     "http://localhost:8081/api/v1/ldap/organizations/ou%3Dorganization%2Cdc%3Dexample%2Cdc%3Dcom/search?q=lin"
```

**Example Response:**

```json
[
  {
    "dn": "ou=linagora.com,ou=Government,ou=organization,dc=example,dc=com",
    "objectClass": ["organizationalUnit", "top"],
    "ou": "linagora.com"
  },
  {
    "dn": "more-organizations-ou=organization,dc=example,dc=com",
    "cn": ["... 73 more organizations, narrow the search"],
    "objectClass": ["moreIndicator"],
    "_isMoreIndicator": "true",
    "_totalCount": "123",
    "_displayedCount": "50"
  }
]
```

The `search` entry of the `endpoints` advertised by the config API tells a
client that the server has this route.

### Create Organization

Create a new organizational unit.

**Endpoint:** `POST /api/v1/ldap/organizations`

**Request Body:**

```json
{
  "ou": "marketing",
  "parentDn": "ou=organization,dc=example,dc=com",
  "description": "Marketing Department"
}
```

**Required Fields:**

- `ou` - Organizational unit name

**Optional Fields:**

- `parentDn` - Parent organization DN (defaults to top organization)
- Additional LDAP attributes as needed

**Example Request:**

```bash
curl -X POST \
     -H "Content-Type: application/json" \
     -H "Accept: application/json" \
     -d '{
       "ou": "marketing",
       "parentDn": "ou=organization,dc=example,dc=com",
       "description": "Marketing Department"
     }' \
     http://localhost:8081/api/v1/ldap/organizations
```

**Example Response:**

```json
{
  "success": true,
  "dn": "ou=marketing,ou=organization,dc=example,dc=com"
}
```

### Update Organization

Modify an existing organization using LDAP modify operations.

**Endpoint:** `PUT /api/v1/ldap/organizations/:dn`

**Parameters:**

- `:dn` - URL-encoded Distinguished Name

**Request Body Format:**

```json
{
  "replace": {
    "description": "Updated Marketing Department"
  },
  "add": {
    "telephoneNumber": "+1-555-0100"
  },
  "delete": ["postalCode"]
}
```

**Operations:**

- `replace` - Replace attribute values
- `add` - Add new attribute values
- `delete` - Remove attributes (array of attribute names) or specific values (object)

**Example Request:**

```bash
curl -X PUT \
     -H "Content-Type: application/json" \
     -H "Accept: application/json" \
     -d '{
       "replace": {
         "description": "Marketing and Communications"
       }
     }' \
     http://localhost:8081/api/v1/ldap/organizations/ou%3Dmarketing%2Cou%3Dorganization%2Cdc%3Dexample%2Cdc%3Dcom
```

**Example Response:**

```json
{
  "success": true
}
```

### Delete Organization

Delete an organizational unit. The organization must be empty (no linked users/groups).

**Endpoint:** `DELETE /api/v1/ldap/organizations/:dn`

**Parameters:**

- `:dn` - URL-encoded Distinguished Name

**Example Request:**

```bash
curl -X DELETE \
     -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/organizations/ou%3Dmarketing%2Cou%3Dorganization%2Cdc%3Dexample%2Cdc%3Dcom
```

**Example Response:**

```json
{
  "success": true
}
```

**Error Response (non-empty organization):**

```json
{
  "error": "Organization ou=marketing,ou=organization,dc=example,dc=com is not empty"
}
```

---

## Users API

Manage user entries in your LDAP directory. User endpoints are dynamically configured based on loaded schemas.

### List Users

Retrieve all users or filter by attributes.

**Endpoint:** `GET /api/v1/ldap/users`

**Query Parameters:**

- `match` - Filter value (partial match with wildcards)
- `attribute` - Attribute name to filter on
- `attributes` - Comma-separated list of attributes to return
- `limit` - Return at most this many users; `X-Result-Truncated: true` then
  says others were left out. Without it, a list longer than the directory's
  size limit is answered `422`
  ([details](../../usage/plugins/ldap/flat-generic.md#long-lists)). Only the
  flat entities' lists (users and the other schema-driven entities) take
  `limit` for now; the [groups list](#list-groups) does not.

**Example Request (all users):**

```bash
curl -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/users
```

**Example Request (filtered):**

```bash
curl -H "Accept: application/json" \
     "http://localhost:8081/api/v1/ldap/users?match=john&attribute=cn"
```

**Example Response:**

```json
[
  {
    "dn": "uid=john.doe,ou=users,dc=example,dc=com",
    "uid": "john.doe",
    "cn": "John Doe",
    "sn": "Doe",
    "givenName": "John",
    "mail": "john.doe@example.com",
    "telephoneNumber": "+1-555-0123"
  },
  {
    "dn": "uid=jane.smith,ou=users,dc=example,dc=com",
    "uid": "jane.smith",
    "cn": "Jane Smith",
    "sn": "Smith",
    "givenName": "Jane",
    "mail": "jane.smith@example.com"
  }
]
```

### Get User

Retrieve a specific user by UID or DN.

**Endpoint:** `GET /api/v1/ldap/users/:id`

**Parameters:**

- `:id` - User UID or URL-encoded DN

**Example Request (by UID):**

```bash
curl -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/users/john.doe
```

**Example Request (by DN):**

```bash
curl -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/users/uid%3Djohn.doe%2Cou%3Dusers%2Cdc%3Dexample%2Cdc%3Dcom
```

**Example Response:**

```json
{
  "dn": "uid=john.doe,ou=users,dc=example,dc=com",
  "objectClass": ["inetOrgPerson", "organizationalPerson", "person", "top"],
  "uid": "john.doe",
  "cn": "John Doe",
  "sn": "Doe",
  "givenName": "John",
  "mail": "john.doe@example.com",
  "telephoneNumber": "+1-555-0123",
  "departmentNumber": "ou=it,ou=organization,dc=example,dc=com"
}
```

### Create User

Add a new user to the LDAP directory.

**Endpoint:** `POST /api/v1/ldap/users`

**Request Body:**

```json
{
  "uid": "alice.johnson",
  "cn": "Alice Johnson",
  "sn": "Johnson",
  "givenName": "Alice",
  "mail": "alice.johnson@example.com",
  "telephoneNumber": "+1-555-0124",
  "userPassword": "{SSHA}hashedpassword"
}
```

**Required Fields:** Depends on your schema. Typically:

- `uid` - User identifier
- `cn` - Common name
- `sn` - Surname

**Example Request:**

```bash
curl -X POST \
     -H "Content-Type: application/json" \
     -H "Accept: application/json" \
     -d '{
       "uid": "alice.johnson",
       "cn": "Alice Johnson",
       "sn": "Johnson",
       "givenName": "Alice",
       "mail": "alice.johnson@example.com"
     }' \
     http://localhost:8081/api/v1/ldap/users
```

**Example Response:**

```json
{
  "success": true,
  "dn": "uid=alice.johnson,ou=users,dc=example,dc=com"
}
```

### Update User

Modify an existing user using LDAP modify operations.

**Endpoint:** `PUT /api/v1/ldap/users/:id`

**Parameters:**

- `:id` - User UID or URL-encoded DN

**Request Body Format:**

```json
{
  "replace": {
    "mail": "alice.j@example.com",
    "telephoneNumber": "+1-555-0199"
  },
  "add": {
    "mailAlternateAddress": ["alice.johnson@example.com"]
  },
  "delete": ["mobile"]
}
```

**Operations:**

- `replace` - Replace attribute values
- `add` - Add new attribute values (for multi-valued attributes)
- `delete` - Remove attributes (array) or specific values (object)

**Example Request:**

```bash
curl -X PUT \
     -H "Content-Type: application/json" \
     -H "Accept: application/json" \
     -d '{
       "replace": {
         "telephoneNumber": "+1-555-0200"
       }
     }' \
     http://localhost:8081/api/v1/ldap/users/alice.johnson
```

**Example Response:**

```json
{
  "success": true
}
```

### Delete User

Remove a user from the LDAP directory. The user is automatically removed from all groups.

**Endpoint:** `DELETE /api/v1/ldap/users/:id`

**Parameters:**

- `:id` - User UID or URL-encoded DN

**Example Request:**

```bash
curl -X DELETE \
     -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/users/alice.johnson
```

**Example Response:**

```json
{
  "success": true
}
```

---

## Groups API

Manage LDAP groups and their members.

### List Groups

Retrieve all groups or filter by name.

**Endpoint:** `GET /api/v1/ldap/groups`

**Query Parameters:**

- `match` - Filter groups by CN (supports LDAP filter format or simple string)
- `attributes` - Comma-separated list of attributes to return

This list does not take `limit` yet: `?limit=` is ignored, no
`X-Result-Truncated` header is sent, and a list longer than the directory's
size limit fails with `500` rather than the `422` of the
[users list](#list-users).

**Example Request (all groups):**

```bash
curl -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/groups
```

**Example Request (filtered):**

```bash
curl -H "Accept: application/json" \
     "http://localhost:8081/api/v1/ldap/groups?match=admin*"
```

**Example Response:**

```json
{
  "admins": {
    "dn": "cn=admins,ou=groups,dc=example,dc=com",
    "cn": "admins",
    "member": [
      "uid=john.doe,ou=users,dc=example,dc=com",
      "uid=jane.smith,ou=users,dc=example,dc=com"
    ]
  },
  "developers": {
    "dn": "cn=developers,ou=groups,dc=example,dc=com",
    "cn": "developers",
    "member": ["uid=alice.johnson,ou=users,dc=example,dc=com"]
  }
}
```

### Get Group

Retrieve a specific group by CN or DN.

**Endpoint:** `GET /api/v1/ldap/groups/:cn`

**Parameters:**

- `:cn` - Group CN or URL-encoded DN

**Example Request:**

```bash
curl -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/groups/admins
```

**Example Response:**

```json
{
  "dn": "cn=admins,ou=groups,dc=example,dc=com",
  "objectClass": ["groupOfNames", "top"],
  "cn": "admins",
  "description": "System Administrators",
  "member": [
    "uid=john.doe,ou=users,dc=example,dc=com",
    "uid=jane.smith,ou=users,dc=example,dc=com"
  ]
}
```

### Create Group

Add a new group to the LDAP directory.

**Endpoint:** `POST /api/v1/ldap/groups`

**Request Body:**

```json
{
  "cn": "developers",
  "description": "Development Team",
  "member": ["uid=alice.johnson,ou=users,dc=example,dc=com"]
}
```

**Required Fields:**

- `cn` - Group common name

**Optional Fields:**

- `member` - Array of member DNs
- `description` - Group description
- Additional LDAP attributes as needed

**Note:** Groups require at least one member. If no members are provided, a dummy member is automatically added.

**Example Request:**

```bash
curl -X POST \
     -H "Content-Type: application/json" \
     -H "Accept: application/json" \
     -d '{
       "cn": "developers",
       "description": "Development Team",
       "member": ["uid=alice.johnson,ou=users,dc=example,dc=com"]
     }' \
     http://localhost:8081/api/v1/ldap/groups
```

**Example Response:**

```json
{
  "success": true,
  "dn": "cn=developers,ou=groups,dc=example,dc=com"
}
```

### Update Group

Modify an existing group using LDAP modify operations.

**Endpoint:** `PUT /api/v1/ldap/groups/:cn`

**Parameters:**

- `:cn` - Group CN or URL-encoded DN

**Request Body Format:**

```json
{
  "replace": {
    "description": "Software Development Team"
  },
  "add": {
    "businessCategory": "Engineering"
  },
  "delete": ["seeAlso"]
}
```

**Important:** Do not use this endpoint to add/remove members. Use the dedicated member management endpoints instead.

**Example Request:**

```bash
curl -X PUT \
     -H "Content-Type: application/json" \
     -H "Accept: application/json" \
     -d '{
       "replace": {
         "description": "Software Development Team"
       }
     }' \
     http://localhost:8081/api/v1/ldap/groups/developers
```

**Example Response:**

```json
{
  "success": true
}
```

### Delete Group

Remove a group from the LDAP directory.

**Endpoint:** `DELETE /api/v1/ldap/groups/:cn`

**Parameters:**

- `:cn` - Group CN or URL-encoded DN

**Example Request:**

```bash
curl -X DELETE \
     -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/groups/developers
```

**Example Response:**

```json
{
  "success": true
}
```

### Add Group Member

Add one or more users to a group.

**Endpoint:** `POST /api/v1/ldap/groups/:cn/members`

**Parameters:**

- `:cn` - Group CN or URL-encoded DN

**Request Body:**

```json
{
  "member": "uid=bob.wilson,ou=users,dc=example,dc=com"
}
```

Or multiple members:

```json
{
  "member": [
    "uid=bob.wilson,ou=users,dc=example,dc=com",
    "uid=carol.white,ou=users,dc=example,dc=com"
  ]
}
```

**Example Request:**

```bash
curl -X POST \
     -H "Content-Type: application/json" \
     -H "Accept: application/json" \
     -d '{
       "member": "uid=bob.wilson,ou=users,dc=example,dc=com"
     }' \
     http://localhost:8081/api/v1/ldap/groups/developers/members
```

**Example Response:**

```json
{
  "success": true
}
```

A member that does not exist answers 400 naming it, and none of the members
is added (unless `--groups-allow-unexistent-members` is set). Group creation
checks its `member` list the same way:

```json
{
  "error": "Member uid=nobody,ou=users,dc=example,dc=com not found"
}
```

### Remove Group Member

Remove a user from a group.

**Endpoint:** `DELETE /api/v1/ldap/groups/:cn/members/:memberId`

**Parameters:**

- `:cn` - Group CN or URL-encoded DN
- `:memberId` - URL-encoded member DN

**Example Request:**

```bash
curl -X DELETE \
     -H "Accept: application/json" \
     http://localhost:8081/api/v1/ldap/groups/developers/members/uid%3Dbob.wilson%2Cou%3Dusers%2Cdc%3Dexample%2Cdc%3Dcom
```

**Example Response:**

```json
{
  "success": true
}
```

---

## Error Handling

### HTTP Status Codes

| Status Code | Description                            |
| ----------- | -------------------------------------- |
| 200         | Success                                |
| 201         | Created                                |
| 400         | Bad Request - Invalid input            |
| 401         | Unauthorized - Authentication required |
| 403         | Forbidden - Insufficient permissions   |
| 404         | Not Found - Resource doesn't exist     |
| 405         | Method Not Allowed - see below         |
| 409         | Conflict - Resource already exists     |
| 422         | Unprocessable - see below              |
| 500         | Internal Server Error                  |

### Error Response Format

All errors return a JSON object with an error message:

```json
{
  "error": "Description of the error"
}
```

The message is English, for a log or a developer. The refusals a client is
expected to explain to its users carry a `code` too, and what was refused,
for the client to say it in its own words and next to the field at fault.
`error` is always there; read the other fields only when `code` is:

| `code`             | Status | Refusal                                                                                     | Other fields                                       |
| ------------------ | ------ | ------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `unique`           | 409    | A value another entry already holds                                                         | `attribute`, `value`, `trashId` (below)            |
| `mailDomain`       | 409    | An address outside the mail domains its organization may use                                | `attribute`, `value`, `domains`                    |
| `forbidden`        | 403    | The caller may not act on this branch                                                       | none: the branch is not named                      |
| `readOnly`         | 400    | An attribute the schema declares read-only                                                  | `attribute`                                        |
| `generated`        | 400    | An attribute the server computes                                                            | `attribute`                                        |
| `invalidState`     | 400    | An account created in a state its schema does not declare                                   | `attribute`, `value` (when a single one)           |
| `invalidRule`      | 400    | A membership rule refused ([rule groups](../../usage/plugins/ldap/rule-groups.md#the-rule)) | `condition`, `field`, `value`, when there are      |
| `ruleMatchesNone`  | 400    | A rule selecting no account, for a group that cannot be empty                               | none                                               |
| `ruleGroupMembers` | 409    | A hand edit of a rule group's members                                                       | `attribute`                                        |
| `referenced`       | 409    | A delete of an entry another one still points to (`referentialIntegrity: restrict`)         | `attribute`: the pointer, not the entry holding it |
| `missingTarget`    | 409    | A restore from the trash of an entry whose `restrict` link names an entry gone meanwhile    | `attribute`, `value`                               |

`attribute` names the attribute as the schema declares it, whatever spelling
the request used.

A value held by an entry in the [trash](../../usage/plugins/ldap/trash.md#a-value-held-by-a-trashed-entry)
stays taken until that entry is purged. When the caller may restore or purge
that entry, the `unique` refusal says so and gives its `trashId`, the id the
trash API takes; any other caller is told only that the value is taken.

Any other refusal has no `code`, and only its message says what it is. The
bulk import reports the same fields on each refused row.

### Common Errors

#### 400 Bad Request

**Missing Required Fields:**

```json
{
  "error": "Attribute \"sn\" is required"
}
```

**Invalid Attribute Format:**

```json
{
  "error": "Invalid value for attribute \"uid\""
}
```

**Invalid LDAP Filter:**

```json
{
  "error": "Invalid match query"
}
```

**Refused by the directory schema** — an attribute the directory does not
define, a value of the wrong syntax, a missing mandatory attribute, a broken
constraint or naming rule. Nothing of the write is applied. These are the LDAP
result codes 17, 18, 19, 21, 34, 64, 67 and 69 on any write, 65 on a creation,
a rename or a move, and 20 (a value given twice) on a creation; a rename or a
move names both DNs:

```json
{
  "error": "The directory refused this write to uid=john.doe,ou=users,dc=example,dc=com: UndefinedTypeError: mailQuota: attribute type undefined Code: 0x11"
}
```

**RDN too long for the directory** — a creation, a rename or a move whose
new RDN the directory cannot store. back-mdb keys at most 245 bytes of RDN,
counted in UTF-8 as written, escaping included: a `uid` of 255 characters the
shipped schemas accept is past it, and so is a shorter value of accented
letters or of characters a DN escapes. The directory answers LDAP result code
80 without saying why; on an RDN over 200 bytes it is answered as the
request's fault, any other 80 stays a 500:

```json
{
  "error": "The uid RDN is too long for the directory (254 bytes; it keys at most about 245)"
}
```

**DN that cannot be parsed** — an organization read or a move target that is
not a DN (LDAP result code 34):

```json
{
  "error": "garbage is not a valid DN"
}
```

#### 401 Unauthorized

**Missing Authentication:**

```json
{
  "error": "Unauthorized"
}
```

**Invalid Token:**

```json
{
  "error": "Unauthorized"
}
```

#### 403 Forbidden

**Refused by authorization** — the caller may not read, write or delete in
this branch. The branch is not named, the caller may not know of it:

```json
{
  "error": "Permission denied on this branch",
  "code": "forbidden"
}
```

#### 404 Not Found

**User Not Found:**

```json
{
  "error": "User not found"
}
```

**Group Not Found:**

```json
{
  "error": "Group not found"
}
```

**Organization Not Found:**

```json
{
  "error": "Organization ou=marketing,ou=organization,dc=example,dc=com not found"
}
```

**Entry or value the directory does not hold** — a modify or a delete of an
entry that is not there, or the removal of a value the entry lacks (LDAP
result codes 32 and 16). Removing a group member that is not one names both:

```json
{
  "error": "uid=alice,ou=users,dc=example,dc=com is not a member of cn=backend-guild,ou=groups,dc=example,dc=com"
}
```

**Path no route serves** — any path under `--api-prefix` that no route
answers, with any method:

```json
{
  "error": "Not found"
}
```

#### 405 Method Not Allowed

A path a route serves, asked with a method it does not take. The `Allow`
header lists the methods it takes, `HEAD` with `GET`; an `OPTIONS` request
answers the same list with a `200`:

```http
HTTP/1.1 405 Method Not Allowed
Allow: GET, HEAD, POST
Content-Type: application/json

{ "error": "Method Not Allowed" }
```

Paths outside `--api-prefix` keep Express's own answer. The `405` covers the
routes registered on the server itself, which every route the shipped plugins
declare is: a plugin serving its paths through a mounted `express.Router()`
answers `404` to a method they do not take, and one serving them through its
own middleware answers what that middleware does.

#### 409 Conflict

**Duplicate Entry:**

```json
{
  "error": "Failed to add user uid=john.doe,ou=users,dc=example,dc=com: Entry Already Exists"
}
```

A rename or a move onto a DN already taken answers the same way, naming that
DN (LDAP result code 68).

**Value already used** — a value the schema says is unique
([`unique`](../../usage/plugins/ldap/enterprise-rules.md)), held by another
entry, which is not named:

```json
{
  "error": "user: \"alice@example.com\" is already used (mail must be unique)",
  "code": "unique",
  "attribute": "mail",
  "value": "alice@example.com"
}
```

**Mail domain not authorised** — an address outside the domains the entry's
organization, or one of its ancestors, links to:

```json
{
  "error": "The mail domain of \"x.user@other.org\" is not one of the authorised domains (example.com)",
  "code": "mailDomain",
  "attribute": "mail",
  "value": "x.user@other.org",
  "domains": ["example.com"]
}
```

**Entry that cannot hold a change** — a modify adding an attribute the
classes of the entry do not allow, or a value it already holds (LDAP result
codes 65 and 20 on a modify):

```json
{
  "error": "Entry uid=john.doe,ou=users,dc=example,dc=com cannot hold this change: TypeOrValueExistsError: modify/add: cn: value #0 already exists Code: 0x14"
}
```

#### 422 Unprocessable Entity

**List longer than the directory's size limit** (flat entities' lists, when
no `limit` was given —
[details](../../usage/plugins/ldap/flat-generic.md#long-lists)):

```json
{
  "error": "Too many entries to list at once: the directory's size limit was exceeded. Narrow the search, or pass `limit`."
}
```

#### 500 Internal Server Error

Every 5xx answers this body, whether the route threw or reported the failure
through the server's own helper. The failure is in the server's logs, not in
the response; the message names it only when the server runs with `--debug`:

```json
{
  "error": "Internal Server Error",
  "message": "An error occurred"
}
```

---

## Tips and Best Practices

### URL Encoding

Always URL-encode DNs when using them in URL paths:

```javascript
const dn = 'uid=john.doe,ou=users,dc=example,dc=com';
const encoded = encodeURIComponent(dn);
// Result: uid%3Djohn.doe%2Cou%3Dusers%2Cdc%3Dexample%2Cdc%3Dcom
```

A path parameter is percent-decoded once, as RFC 3986 spells it: an
identifier holding `%` is sent as `%25`, so `100%` is addressed as
`/api/v1/ldap/users/100%25`.

### LDAP Attributes are Arrays

LDAP attributes are always returned as arrays, even for single-valued attributes:

```json
{
  "uid": "john.doe", // Actually stored as ["john.doe"]
  "cn": "John Doe", // Actually stored as ["John Doe"]
  "mail": "john@example.com" // Actually stored as ["john@example.com"]
}
```

When sending data, you can use either format:

```json
{
  "uid": "john.doe",
  "cn": ["John Doe"],
  "mail": ["john@example.com", "jdoe@example.com"]
}
```

### Modify Operations

Use the correct operation type:

- **replace**: Change an existing value (creates if doesn't exist)
- **add**: Add values to multi-valued attributes (error if already exists)
- **delete**: Remove attributes or specific values

### Long Lists

The API has no pagination. A flat entity's list (users and the other
schema-driven entities) takes `limit` to bound its answer, and says with
`X-Result-Truncated: true` that entries were left out: narrow the search with
`match` and `attribute` to reach them. Without `limit`, a list longer than the
directory's size limit is answered `422`. See
[long lists](../../usage/plugins/ldap/flat-generic.md#long-lists); the groups
list does not take `limit` yet.

### Schema Validation

Always check the schema via `/api/v1/config` to understand:

- Required attributes
- Attribute types and formats
- Allowed values and patterns

### Testing

Use the Configuration API to discover available endpoints before making requests:

```bash
# 1. Get configuration
CONFIG=$(curl -s http://localhost:8081/api/v1/config)

# 2. Extract users endpoint
USERS_ENDPOINT=$(echo $CONFIG | jq -r '.features.ldapFlatGeneric.flatResources[0].endpoints.list')

# 3. Use endpoint
curl -s $USERS_ENDPOINT
```

---

## Next Steps

- **[API Reference](./REFERENCE.md)** - Complete reference with all HTTP status codes and formats
- **[Browser Libraries](../browser/LIBRARIES.md)** - Pre-built JavaScript clients
- **[Examples](../examples/EXAMPLES.md)** - Integration examples for React, Vue, and Vanilla JS
- **[Schemas](../schemas/SCHEMAS.md)** - Understanding and creating JSON schemas
