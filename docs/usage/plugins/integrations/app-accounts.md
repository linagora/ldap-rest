# Twake Applicative Accounts API Plugin

RESTful API for managing applicative accounts (device/app-specific accounts) for users.

## Overview

The `twake/appAccountsApi` plugin provides API endpoints for creating, listing, and deleting applicative accounts. These are secondary accounts that allow users to have multiple passwords for different devices or applications, each identified by a unique uid (e.g., `username_c12345678`).

Applicative accounts are stored in a separate LDAP branch (e.g., `ou=applicative`) and share the same mail address as the principal user account.

## Why Applicative Accounts?

Instead of using a single primary password to access all services that authenticate via LDAP, the applicative accounts system provides separation of concerns:

### Primary Authentication

- The primary authentication system may not use passwords at all (e.g., smart cards, biometrics, SSO)
- Users authenticate once with their primary credentials (which may be strong 2FA/MFA)
- Primary account remains secure and is not exposed to application protocols

### Application-Specific Accounts

- Dedicated accounts for specific applications or devices
- Each device/app gets its own isolated password
- Essential for protocols that require password authentication: **IMAP**, **SMTP**, **CalDAV**, **CardDAV**, etc.
- Benefits:
  - **Security**: Compromise of one device doesn't expose the primary account
  - **Revocation**: Delete individual app accounts without affecting others
  - **Auditing**: Track which device/app is accessing which service
  - **Device identification**: Each account can be labeled (e.g., "My Phone", "My Laptop")

### Use Cases

1. **Email clients (IMAP/SMTP)**: Create an app account for each device accessing email
2. **Calendar sync (CalDAV)**: Separate credentials for calendar applications
3. **Contact sync (CardDAV)**: Dedicated account for contact synchronization
4. **Legacy applications**: Apps that require password auth but can't use modern auth methods
5. **API access**: Service accounts for automated tools that need LDAP authentication

## Prerequisites

1. **Authentication plugin** loaded (e.g., `core/auth/token`) - **Required**
2. **App accounts consistency plugin** `core/twake/appAccountsConsistency` - **Required**
   - Automatically creates principal accounts (uid=mail@domain.com)
   - Ensures automatic cleanup when users are deleted
   - Moves the principal account on a mail change, and drops the app accounts:
     every MUA has to be reconfigured against the new address anyway
3. **Applicative accounts base** configured in LDAP (e.g., `ou=applicative,dc=example,dc=com`)
4. **Read access on `userPassword`** in that branch, for the bind DN
   (`--ldap-dn`) - **Required for deletion**

   Revoking an app account means removing _its_ value from the principal
   account, which holds one `userPassword` per device. The server must read the
   stored values to know which one to remove
   ([how](#which-password-is-whose)). Without that access, `DELETE` returns
   `500` and keeps the account rather than reporting a revocation that did not
   happen. The bind DN also writes `labeledURI` on the app accounts.

   A typical OpenLDAP ACL, scoped to the applicative branch so that the users'
   primary passwords stay unreadable:

   ```
   olcAccess: to dn.subtree="ou=applicative,dc=example,dc=com" attrs=userPassword
     by dn.exact="cn=ldap-rest,ou=tech,dc=example,dc=com" read
     by * break
   ```

   It must precede any broader rule on `userPassword`; OpenLDAP stops at the
   first matching directive, and `by * break` lets other identities fall
   through to the following ones.

5. **Uniqueness constraints must not cover the applicative branch.** The
   principal account and its app accounts intentionally share the same `mail`,
   so a `slapo-unique` overlay on `mail` has to be scoped to the users branch
   (`olcUniqueURI: ldap:///ou=users,dc=example,dc=com?mail?sub?`) or every app
   account creation is rejected.

## Configuration

```bash
--plugin core/auth/token \
--plugin core/ldap/onChange \
--plugin twake/appAccountsConsistency \
--plugin twake/appAccountsApi \
--auth-token "secret-token" \
--applicative-account-base "ou=applicative,dc=example,dc=com" \
--max-app-accounts 5 \
--mail-attribute mail
```

**Environment Variables:**

```bash
DM_AUTH_TOKEN="secret-token"
DM_APPLICATIVE_ACCOUNT_BASE="ou=applicative,dc=example,dc=com"
DM_MAX_APP_ACCOUNTS=5
DM_MAIL_ATTRIBUTE="mail"
```

### Parameters

- `--applicative-account-base`: LDAP base DN for applicative accounts (required)
- `--max-app-accounts`: Maximum number of app accounts per user (default: 5)
- `--app-accounts-user-attribute`: attribute the `:user` of the routes is
  matched against (default: the mail attribute, unique directory-wide).
  `uid` is safe only where a uid is unique across the whole directory: a
  uid shared by users the caller can read is answered `409`, and one
  shared with a user it cannot read resolves to the one it can
- `--mail-attribute`: LDAP attribute for email (default: `mail`)
- `--api-prefix`: API endpoint prefix (default: `/api`)

## LDAP Structure

### Principal Account

Created automatically by `twake/appAccountsConsistency` plugin when a user with a mail attribute is added:

```
dn: uid=alice@example.com,ou=applicative,dc=example,dc=com
objectClass: inetOrgPerson
uid: alice@example.com
cn: Alice Smith
sn: Smith
mail: alice@example.com
userPassword: {SSHA}hash1...
userPassword: {SSHA}hash2...
userPassword: {SSHA}hash3...
```

The principal account stores multiple passwords (one for each applicative account).

### Applicative Accounts

Created via API:

```
dn: uid=alice_c12345678,ou=applicative,dc=example,dc=com
objectClass: inetOrgPerson
uid: alice_c12345678
cn: Alice Smith
sn: Smith
mail: alice@example.com
userPassword: {SSHA}hashA...
labeledURI: urn:ldap-rest:principal-password:sha256:5f2c...
description: My Phone
```

Each applicative account:

- Has a unique uid with format: `{username}_c{8-digits}`
- Shares the same mail as the user
- Has its own password
- Optional description field for device name

### Which password is whose

The app account and the principal account are given the same password, but a
directory that salts it (`olcPPolicyHashCleartext: TRUE`) stores a different
value in each: `hashA` above is none of `hash1`, `hash2` and `hash3`. At
creation, the server therefore reads the value the principal account got and
records its SHA-256 fingerprint in the `labeledURI` of the app account. The
revocation removes the value with that fingerprint, or, without one, the value
equal to the app account's own.

Leave that `labeledURI` value in place. No route of this API returns it.

Accounts created by releases up to 2.15.4 have no fingerprint. Such an account
is still revoked when only one password can be its own. Otherwise `DELETE`
answers [`409`](#delete-applicative-account).

A password stored again on the principal account under another salt no longer
matches the recorded fingerprint, though it still opens the account. When no
password matches, `DELETE` compares two counts: the passwords that match no app
account, and the user's other app accounts that match no password. With more
passwords than accounts, the answer is `409` too. Otherwise the account is taken
as already revoked, as after an interrupted `DELETE`. An account whose password
is already gone counts too, and can hide a password stored again.

The principal account is expected to hold the passwords of app accounts only.
One added there by other means cannot be told from the password of an account
without a fingerprint, and may be removed with it.

## API Endpoints

### List Applicative Accounts

```http
GET /api/v1/users/{username}/app-accounts
Authorization: Bearer {token}
```

**Response:**

```json
[
  {
    "uid": "alice_c12345678",
    "name": "My Phone",
    "createdAt": "2026-10-02T08:14:47.000Z"
  },
  {
    "uid": "alice_c87654321",
    "name": "My Laptop",
    "createdAt": "2026-11-14T17:03:12.000Z"
  }
]
```

`createdAt` is the LDAP `createTimestamp` of the account, absent when the
directory does not return it or returns a value that is not a date.

**Status Codes:**

- `200 OK` - Success
- `401 Unauthorized` - Missing or invalid token
- `404 Not Found` - User not found

### Create Applicative Account

```http
POST /api/v1/users/{username}/app-accounts
Authorization: Bearer {token}
Content-Type: application/json

{
  "name": "My Phone"
}
```

**Request Body:**

- `name` (optional): Description/device name

**Response:**

```json
{
  "uid": "alice_c12345678",
  "pwd": "AbC3@-2xYz!-9pQr@-St4v!-mN8#-pQ5$",
  "mail": "alice@example.com"
}
```

**Important**: The password is only returned once during creation. It cannot be retrieved later.

**Status Codes:**

- `200 OK` - Account created
- `400 Bad Request` - Max accounts limit reached or user has no mail
- `401 Unauthorized` - Missing or invalid token
- `404 Not Found` - User not found, or deleted, trashed, moved or given another
  mail while the account was being created; the account is rolled back
- `500 Internal Server Error` - The password could not be added to the principal
  account, or the app account was deleted meanwhile; the creation is rolled back
  and no password is returned
- `503 Service Unavailable` - Another creation or revocation for the same mail
  has not ended after 30 seconds; nothing was changed

### Delete Applicative Account

```http
DELETE /api/v1/users/{username}/app-accounts/{uid}
Authorization: Bearer {token}
```

**Query parameters:**

- `revokeUnidentified` (optional, default `false`): what to do when the
  account's password cannot be told from others on the principal account: the
  account does not record it, or no password matches what it records
  ([details](#which-password-is-whose)). By default nothing changes and the
  answer is `409`. With `true`, every password no app account can be matched with
  is removed, then this account. The other devices of the user set up with such a
  password then stop opening the principal account: revoke their app accounts and
  create new ones. Send it only after a `409`: it removes those passwords even
  where the plain call would have succeeded.

**Response:**

```json
{
  "uid": "alice_c12345678"
}
```

**Status Codes:**

- `200 OK` - Account deleted (or already deleted - idempotent)
- `401 Unauthorized` - Missing or invalid token
- `400 Bad Request` - `revokeUnidentified` is not a boolean
- `403 Forbidden` - UID does not belong to user, or is the principal account, or
  the caller may not make this change
- `409 Conflict` - The account's password cannot be told from others; nothing was
  changed, see `revokeUnidentified`
- `500 Internal Server Error` - The passwords could not be read, the principal
  account was not found though the user is there, or the account's password could
  not be removed from it; the app account is kept so the request stays replayable
- `503 Service Unavailable` - Another creation or revocation for the same mail
  has not ended after 30 seconds; nothing was changed

## Password Generation

Applicative account passwords are generated automatically with the following characteristics:

- **Format**: 6 blocks of 4 characters separated by `-`
- **Length**: 29 characters total
- **Example**: `AbC3@-2xYz!-9pQr@-St4v!-mN8#-pQ5$`
- **Character classes**: Each block contains:
  - 1 uppercase letter (A-Z, excluding I, L, O)
  - 1 lowercase letter (a-z, excluding i, l, o)
  - 1 digit (2-9)
  - 1 special character (@, !, #, $, %)

Passwords are passed to LDAP in cleartext. OpenLDAP's ppolicy overlay automatically hashes them using SSHA.

## Command-Line Utility

The `sync-app-accounts` utility maintains consistency between user and applicative account branches:

```bash
# Preview changes
sync-app-accounts --dry-run

# Execute synchronization
sync-app-accounts

# Quiet mode (for cron)
sync-app-accounts --quiet

# Show help
sync-app-accounts --help
```

**Operations performed:**

1. **Create missing principal accounts** - For users with mail but no `uid=mail` in applicative base
2. **Delete orphaned principal accounts** - `uid=mail` entries where no user has that mail
3. **Delete orphaned applicative accounts** - `*_cXXXXXXXX` entries where no user has their mail

As for the API, the owner of an entry is told by its mail, compared without
case with every mail of the users. The users are the entries with a mail under
`--ldap-base`, except those of the applicative branch and of the trash. Give the
command the configuration of the server, `DM_TRASH_BASE` included, and a bind DN
that reads the mail of every user: one it cannot see is taken for deleted.

**What is kept:** in doubt, an entry stays and is reported in a `Kept:` line:

- it has no mail;
- it is neither a principal account nor an app account;
- no user holds the uid of this principal account, but one holds another of its
  mails;
- it is an app account whose principal account stays, and may hold its password.
  [Revoke it](#delete-applicative-account) with its own mail, the first one if it
  has several, as the user of the route. With `--app-accounts-user-attribute`
  set to another attribute than the mail, the API refuses that: remove
  [its password](#which-password-is-whose) from the principal account by hand,
  then the entry.

Nothing is deleted, and the command exits with an error, when no user with a
mail is found, when the search of the users fails, or when the directory refers
to another server for a part of them.

The changes, the entries kept and the summary are printed on the standard output
whatever the log level; errors are logged. With `--quiet`, only the summary is
printed; the changes and the entries kept are logged at the `info` level.

**Recommended usage:**

Check the output of `--dry-run` before the first run.

```bash
# Add to cron (run nightly)
0 2 * * * /usr/local/bin/sync-app-accounts --quiet
```

## How It Works

### Account Creation Flow

1. Client requests new app account via `POST /api/v1/users/alice/app-accounts`
2. Plugin validates:
   - User exists in LDAP
   - User has mail attribute
   - Max accounts limit not reached
3. Plugin generates:
   - Unique account ID (`c12345678`)
   - Secure random password
4. Plugin creates applicative account in LDAP:
   - `uid=alice_c12345678,ou=applicative,dc=example,dc=com`
   - Copies the allowlisted attributes from the user (`--applicative-account-attribute`)
   - Sets generated password
5. Plugin adds password to principal account:
   - `uid=alice@example.com,ou=applicative,dc=example,dc=com`
   - Adds password as additional `userPassword` value
6. Plugin records on the app account which value the principal account got
7. Plugin checks that the app account and the user are still there, and rolls
   back otherwise
8. Returns credentials to client (only time password is visible)

### Account Deletion Flow

1. Client requests deletion via `DELETE /api/v1/users/alice/app-accounts/alice_c12345678`
2. Plugin validates:
   - The app account has the mail of the user
   - The UID is not the principal account's
3. Plugin retrieves account from LDAP
4. Plugin deletes password from principal account:
   - Removes specific `userPassword` value
5. Plugin deletes applicative account from LDAP
6. Returns success (idempotent - no error if already deleted)

Creations and revocations for the same mail run one after the other within a
server. Several servers sharing a directory do not wait for each other. Requests
for the same mail sent to them at the same moment may exceed
`--max-app-accounts`, roll a creation back, or refuse a revocation with `409` or
`500`: repeat the refused one.
Do not revoke an account from another server while its creation is still being
answered: its password could stay on the principal account.

### An account in the trash

With [`core/ldap/trash`](../ldap/trash.md), deleting an account moves it to
the trash. `twake/appAccountsConsistency` takes that move for the account's
deletion: its principal account and its app accounts are deleted, so no
device password opens the mailbox of a deleted account. They are deleted for
good: the trash never keeps an entry of the applicative branch, and a revoked
app account is not trashed either.

A restore creates the principal account again, as a creation does. The app
accounts do not come back: each device gets a new one.

Releases up to 2.13.0 left the applicative accounts of a trashed account in
place. The restore of such an account no longer counts them as holding its
mail, and its purge deletes them.

### Authentication Flow

Users can authenticate with:

- **Principal account**: `uid=alice@example.com` + any app account password
- **Applicative account**: `uid=alice_c12345678` + its specific password

This allows revoking a single device's access by deleting its applicative account without affecting other devices.

## Integration Example

### JavaScript/TypeScript

```typescript
import axios from 'axios';

const API_BASE = 'http://localhost:8081/api/v1';
const TOKEN = 'your-api-token';

// List accounts
const accounts = await axios.get(`${API_BASE}/users/alice/app-accounts`, {
  headers: { Authorization: `Bearer ${TOKEN}` },
});
console.log(accounts.data);
// [{ uid: "alice_c12345678", name: "My Phone" }]

// Create account
const newAccount = await axios.post(
  `${API_BASE}/users/alice/app-accounts`,
  { name: 'My Laptop' },
  { headers: { Authorization: `Bearer ${TOKEN}` } }
);
console.log(newAccount.data);
// { uid: "alice_c87654321", pwd: "...", mail: "alice@example.com" }

// Delete account
await axios.delete(`${API_BASE}/users/alice/app-accounts/alice_c87654321`, {
  headers: { Authorization: `Bearer ${TOKEN}` },
});
```

### curl

```bash
# List accounts
curl -H "Authorization: Bearer secret-token" \
  http://localhost:8081/api/v1/users/alice/app-accounts

# Create account
curl -X POST \
  -H "Authorization: Bearer secret-token" \
  -H "Content-Type: application/json" \
  -d '{"name":"My Phone"}' \
  http://localhost:8081/api/v1/users/alice/app-accounts

# Delete account
curl -X DELETE \
  -H "Authorization: Bearer secret-token" \
  http://localhost:8081/api/v1/users/alice/app-accounts/alice_c12345678
```

## Use Cases

### Mobile App Credentials

Users can create separate credentials for mobile devices:

```bash
# User creates account for phone
POST /api/v1/users/alice/app-accounts
{"name": "iPhone"}

# Returns: { uid: "alice_c11111111", pwd: "..." }

# User enters credentials in phone app
# Phone uses alice@example.com + generated password
```

If phone is lost:

```bash
# Revoke phone access
DELETE /api/v1/users/alice/app-accounts/alice_c11111111

# Other devices continue working
```

### Application-Specific Passwords

Users can create passwords for different applications:

```bash
POST /api/v1/users/alice/app-accounts {"name": "Email Client"}
POST /api/v1/users/alice/app-accounts {"name": "Calendar Sync"}
POST /api/v1/users/alice/app-accounts {"name": "Backup Tool"}
```

Each application gets its own password that can be revoked independently.

### Security Compliance

- Enforce maximum accounts per user
- Track which devices have access (via description)
- Revoke compromised credentials without resetting main password
- Audit trail via LDAP change logs

## Security Considerations

1. **Password Visibility**: Generated passwords are only returned once during creation. Store them securely on the client side.

2. **Token Protection**: API requires bearer token authentication. Keep tokens secure and rotate regularly.

3. **Account Limits**: Configure `max_app_accounts` based on your security policy to prevent abuse.

4. **Password Policy**: Ensure OpenLDAP ppolicy overlay is configured to enforce password hashing and quality requirements.

5. **Audit Logging**: Enable `weblogs` plugin to track account creation/deletion:

   ```bash
   --plugin core/weblogs
   ```

6. **HTTPS**: Always use HTTPS in production to protect passwords in transit.

## Troubleshooting

### "User not found" error

**Cause**: User doesn't exist in LDAP or username incorrect

**Solution**: Verify user exists:

```bash
ldapsearch -x -b "dc=example,dc=com" "(uid=alice)"
```

### "User has no mail attribute" error

**Cause**: User entry missing mail attribute

**Solution**: Add mail to user:

```bash
PUT /api/v1/ldap/users/alice
{"mail": "alice@example.com"}
```

### "Maximum number of accounts reached" error

**Cause**: User already has max_app_accounts applicative accounts

**Solution**: Delete unused accounts or increase limit:

```bash
DELETE /api/v1/users/alice/app-accounts/alice_c11111111
```

### Principal account not created

**Cause**: `twake/appAccountsConsistency` plugin not loaded

**Solution**: Load plugin before `appAccountsApi`:

```bash
--plugin twake/appAccountsConsistency \
--plugin twake/appAccountsApi
```

### "its principal account is not found" on a revocation

**Cause**: A user holds the mail, but the server does not find the principal
account: an ACL hides it from the bind DN, or it is really missing

**Solution**: Give the bind DN read access to the applicative branch, or run
[`sync-app-accounts`](#command-line-utility), which creates missing principal
accounts, then repeat the request. It also deletes the accounts it takes for
orphans: run it with `--dry-run` first and check that list

### Password rejected by LDAP

**Cause**: OpenLDAP ppolicy configuration issue

**Solution**: Check ppolicy configuration:

```bash
ldapsearch -x -LLL -b "cn=config" "(objectClass=olcPPolicyConfig)"
```

Ensure `olcPPolicyHashCleartext: TRUE` is set.

## Dependencies

This plugin requires:

1. **authToken plugin** (or another auth plugin) - For API authentication
2. **twake/appAccountsConsistency plugin** - For automatic principal account creation

Optional:

- **core/ldap/onChange plugin** - Already required by appAccountsConsistency

## Related Plugins

- **[twake/appAccountsConsistency](./appAccountsConsistency.md)** - Automatic principal account creation
- **[authentication](./authentication.md)** - API authentication
- **[onChange](./onChange.md)** - LDAP change detection

## See Also

- [REST API Reference](./api/REST_API.md)
- [Developer Guide](./DEVELOPER_GUIDE.md)
- [Plugin Dependencies](./PLUGIN_DEPENDENCIES.md)
