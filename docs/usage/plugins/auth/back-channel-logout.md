# Back-Channel Logout

Honouring a logout the provider performed elsewhere.

## Overview

When someone logs out at the OpenID Provider — or an administrator ends their
sessions — the provider sends a **logout token** to every application that
asked for one. Without it, an application keeps honouring its own cookie: the
session stays alive until it expires on its own, which is exactly what a
logout is supposed to prevent.

`core/bcl` records what such a token killed, and `core/auth/openidconnect`
asks, on every request, whether the session it holds is still alive.

**Nothing here stores a session.** A logout token only leaves a _tombstone_
saying that one `sid`, or every session of one `sub`, is dead. Sessions stay
in their cookie, and the storage holds only what died — which is what keeps
it small.

## The Server's Own `/logout`

A provider sends logout tokens to the other applications, not to the one
that asked it to log out. So `core/auth/openidconnect` records the session
its own `/logout` ends, as a logout token naming it would: by the id it gave
that session at login, kept in the cookie, which ends that one session and
leaves the person's others alone. The same person logging in again over a
live session keeps its id, so a copy taken before is ended with it.

A session from before that id existed is named by the provider's `sid`, when
it sent one. A provider that sends none (Dex) leaves such a session
unnamed: its copies keep working until its tokens expire, and the first
`/logout` of one logs a warning. That lasts until those sessions have
expired, a week at most.

Without `core/bcl`, `/logout` drops the browser's cookie and nothing else,
and a copy of it keeps working until its tokens expire.

A plugin subscribing to `oidclogouttoken` receives `{ iss, session }` from
`/logout`, with neither `sid` nor `sub`: `session` names one session of this
server, and is matched against the `session` that `oidcsessionvalid`
carries.

## Configuration

```bash
--plugin core/auth/openidconnect \
--plugin core/storage --storage-backend file --storage-file-directory /var/lib/ldap-rest/storage \
--plugin core/bcl --bcl-retention 604800
```

| Option            | Environment        | Default  | Description                 |
| ----------------- | ------------------ | -------- | --------------------------- |
| `--bcl-retention` | `DM_BCL_RETENTION` | `604800` | Seconds a tombstone is kept |

Where the marks live, and how often expired ones are reclaimed, belongs to
[`core/storage`](../utilities/storage.md) — `core/bcl` keeps only the policy.

At the provider, register the back-channel logout URI:

```
https://ldap-rest.example.com/backchannel-logout
```

## Retention

A tombstone has to outlive the session it kills, or a cookie older than the
mark would be honoured again. The default matches `express-openid-connect`'s
own seven-day session; shorten it only alongside the session lifetime.

A copy of a session `/logout` ended is refused, so no longer renewed: it
dies a day after its last use at the latest, the cookie's rolling lifetime.
While the store cannot answer, a session is refused rather than renewed: a
store outage logs out the OIDC sessions that depend on it until it recovers.
Keep the retention at the session lifetime.

Expiry is enforced when the mark is read, not only when the sweeper passes,
so a late sweeper never keeps out someone who has since logged in again.

## `core/bcl` Refuses to Start Without Storage

`core/storage` must be loaded and `--storage-backend` set, or the plugin
throws at startup.

That is deliberate. A logout check that quietly does nothing would leave
every session outliving the logout that closed it, and nothing would say so.
For a feature that can be skipped, a warning is the right answer; for this
one, a refusal to start is the honest failure.

The refusal answers for the configuration, not for the order it is written
in. `core/bcl` declares `core/storage` as a dependency, so a configuration
naming only `core/bcl` loads the store anyway; and `core/storage` is in the
priority list, so one that names both gets a single instance whichever comes
first.

## A Log-Out-Everywhere Weighs a Session's Age

A mark on the `sub` kills every session of that person. It must not kill the
sessions created _after_ it, or a login would never take while the mark stood;
and it must keep killing the ones created _before_ it, or a copy of an older
cookie — a stolen one included — would work again.

So the `sub` mark keeps the time the logout was issued (the logout token's
`iat`), and a session is weighed against it by the issued-at of its own id
token: one issued at or after the logout survives, one issued before it is
ended. A session that carries no issued-at to compare is ended, not let
through. The mark is left in place for the whole retention — a later login
does not clear it — so the logout keeps ending the sessions it was meant to.
Logout tokens may arrive in any order: the mark keeps the latest logout and the
latest deadline. A mark from before 2.9.0 (see below) holds no time, so a token
arriving on it, even a late one, re-dates it to now: the sessions made since
that logout are ended too.

A `sub` mark a release before 2.9.0 wrote holds the constant `1` instead of a
time. It is read as a logout at the later of its deadline minus
`--bcl-retention` and the server's start (an estimate in the future, from a
retention lowered since, is ignored), so the sessions that predate it are
ended and a login made since goes through. As the server's start is part of
that date, a restart re-dates the logout, so those people may have to log in
again (silently when their provider session is alive) until the legacy marks
expire, at most `--bcl-retention` after the upgrade: only older releases write
them.

With the LDAP storage backend, a record's `description` reads
`<deadline> bcl:<iss>|sub|<sub>` then, on the next line, its value; a legacy
mark has the value `1`, and can be removed by hand.

Two consequences follow from weighing the issued-at:

- A session stays live only while it holds an id token issued at or after the
  logout. A genuine sign-in mints a fresh id token, so the user returns at
  once; a session that is only replayed — the same cookie, no new
  authentication — keeps its old id token and stays ended until the mark
  expires. That is the point: reviving it on a bare login is the very hole this
  closes.
- The comparison is to the second. A logout token that carries no `iat` (Dex
  sends none) is timed at reception instead, and two events in the same second
  resolve in the session's favour: it survives, so a logout never ends a login
  of the same second. Providers that stamp `iat` on the logout token, or a
  sub-second clock, remove the ambiguity.

## Failures Are Not Swallowed

If the store cannot record a tombstone, the provider is answered `400` rather
than `204`. A provider retries a `400`; a `204` tells it a logout was honoured
that nothing kept.

## See Also

- [Storage](../utilities/storage.md) — where the marks live
- [OpenID Connect](oidc.md)
