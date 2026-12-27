# Account Services

`core/twake/accountServices` tells, for one account, the state of each Twake
service the server publishes — its mailbox, its calendar, its Workplace
instance — and sets one up again. A console shows it on the account's card.

It need not be listed in `--plugin`: `core/twake/james`,
`core/twake/calendar` and `core/twake/instances` load it, and each brings its
own service. A server
with none of them answers an empty list and advertises nothing.

## API

### `GET /api/v1/users/:id/services`

The account is found by `uid` across the directory, as
`/api/v1/users/:user/quota-usage` finds it, the trash left out
([a trashed entry is no one](../ldap/trash.md#a-trashed-entry-is-no-one)). One status per service loaded
that the account is meant to have, in the order mail, calendar, workplace:

```json
[
  { "service": "mail", "state": "ready" },
  { "service": "calendar", "state": "missing" },
  {
    "service": "workplace",
    "state": "ready",
    "url": "https://alice.example.org"
  }
]
```

`state` is `ready`, `pending` (being set up), `missing` (not set up) or
`error`, with a `message` saying why when there is one. `url` is the address
of the account's instance, once it is ready.

Each service is checked on its own, all at once, within
`--twake-account-services-timeout` milliseconds (5000 by default). One that
fails or does not answer in time reads `error` with its message; the others
are still answered.

### `POST /api/v1/users/:id/services/:service/setup`

Does again what the account's creation does for `mail`, `calendar` or
`workplace`, then answers that service's status as the list does. A setup
that fails answers `error` with the reason, with a 200: the service failed,
not the call.

| Status | When                                                                |
| ------ | ------------------------------------------------------------------- |
| 400    | The account is not meant to have this service, or the name is wrong |
| 403    | The caller may read the account but not write it                    |
| 404    | No account the caller can read, or no integration for this service  |

### Rights

The list follows the read of the account: an account the caller cannot read
answers 404, as one that is not there. The setup follows its write: the
authorization plugins judge a write of the account before any service is
called, without making it. A role limited to a few attributes, as the
[helpdesk](../auth/authz-linid1.md#helpdesk-and-reader-roles), is refused.

### Advertising

`GET /api/v1/config` lists the feature once at least one integration is
loaded, and leaves it out otherwise:

```json
"accountServices": {
  "enabled": true,
  "services": ["mail", "calendar", "workplace"],
  "endpoints": {
    "list": "/api/v1/users/:id/services",
    "setup": "/api/v1/users/:id/services/:service/setup"
  }
}
```

## The states of each service

What a state means depends on what each service can tell. None is recorded
by this server: each is read, at each call, from the service or from the
directory. A provisioning that failed shows when what it should have left is
not there, or not as the directory says.

### `mail` — `core/twake/james`

For an entry with a mail address that is not a group.

| State     | Means                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------- |
| `ready`   | James knows the address, holds the quota of the entry, and each of its aliases                      |
| `pending` | James does not know the address yet                                                                 |
| `error`   | James knows the address but lacks its quota or an alias, or answered an error; `message` says which |

James reads its users from the directory, behind the write that created
them, so a new address reads `pending` for a while. One that stays `pending`
is outside the users James reads: setting it up again does not help. There
is no `missing`.

The setup gives James the quota, the aliases and the identity of the account
again. Unlike the creation, it does not wait `--james-init-delay`, leaves the
forwards of the address alone and keeps the signatures of its identity,
unless `--james-signature-template` writes them: by then they may be the
user's own.

### `calendar` — `core/twake/calendar`

For an entry with a mail address.

| State     | Means                                                   |
| --------- | ------------------------------------------------------- |
| `ready`   | Calendar has a registered user at this address          |
| `missing` | It has none                                             |
| `error`   | Calendar answered an error, or refused the registration |

Calendar registers its users itself, through its LDAP import for instance,
and the account's creation asks nothing of it: there is no `pending`.
The setup registers the user (`POST /registeredUsers`) with its address and
the values of `--calendar-firstname-attribute` and
`--calendar-lastname-attribute`, both of which Calendar requires. A user
registered already is left as it is.

### `workplace` — `core/twake/instances`

For an entry `--twake-instance-dn` gives an instance. The state is read from
the directory alone, where the plugin records its progress (see
[instances](instances.md)):

| State     | Means                                                                                   |
| --------- | --------------------------------------------------------------------------------------- |
| `ready`   | The address is written and `user.created` was sent; `url` is `https://` and the address |
| `pending` | The address is reserved: the instance is being built, or waits for its organization     |
| `missing` | No address: never asked for, or refused by the provider                                 |

A provider that refused the instance takes the reservation back, and the
account reads `missing`. A call to the provider that timed out keeps it, so
the account reads `pending` until the instance is built or set up again.
The setup is `POST /api/v1/twake/instances/ensure`: it finds the instance or
asks for it, and announces the account once it is built. An account that
reads `ready` already is left as it is: its instance is not provisioned
again.
