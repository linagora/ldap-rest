# Storage Plugin

Keyed storage for whoever needs to keep something with a deadline.

## Overview

`core/storage` gives other plugins a key, a value and an instant past which
the value stops being returned. It knows nothing about why a record exists:
Back-Channel Logout tombstones were the first use, a refresh-token lock and a
shared counter are the ones in sight.

One plugin, one backend, named by `--storage-backend`. Consumers ask this one
for its store and work through a single interface; where the records actually
live is a deployment decision, not theirs.

Having exactly one is the point. The alternative — each consumer loading the
backend it likes — puts the same record in two places, and makes whichever
plugin was registered first decide what happens when one of them is unwell.
Loading a second instance is refused rather than left to registration order,
which is invisible in a configuration.

## Configuration

```bash
--plugin core/storage --storage-backend ldap \
  --storage-ldap-base ou=Records,dc=example,dc=com
```

| Option                        | Environment                    | Default              | Description                                                                     |
| ----------------------------- | ------------------------------ | -------------------- | ------------------------------------------------------------------------------- |
| `--storage-backend`           | `DM_STORAGE_BACKEND`           | _(none)_             | `ldap`, `file`, `postgres` or `valkey`. Empty means the plugin refuses to start |
| `--storage-sweep-interval`    | `DM_STORAGE_SWEEP_INTERVAL`    | `600`                | Seconds between two passes dropping expired records; `0` never drops them       |
| `--storage-ldap-base`         | `DM_STORAGE_LDAP_BASE`         | _(none)_             | Branch the `ldap` backend writes to                                             |
| `--storage-ldap-object-class` | `DM_STORAGE_LDAP_OBJECT_CLASS` | `applicationProcess` | Object class of the entries it writes                                           |
| `--storage-file-directory`    | `DM_STORAGE_FILE_DIRECTORY`    | _(none)_             | Directory the `file` backend writes to                                          |
| `--storage-postgres-url`      | `DM_STORAGE_POSTGRES_URL`      | _(none)_             | Connection string of the `postgres` backend                                     |
| `--storage-postgres-table`    | `DM_STORAGE_POSTGRES_TABLE`    | `ldap_rest_storage`  | Table it writes to, `schema.table` accepted                                     |
| `--storage-valkey-url`        | `DM_STORAGE_VALKEY_URL`        | _(none)_             | URL of the `valkey` backend (`redis://…` or `rediss://…`)                       |
| `--storage-valkey-prefix`     | `DM_STORAGE_VALKEY_PREFIX`     | `ldap-rest:`         | Prefix of the keys it writes                                                    |

`core/storage` is in the priority list, so it is registered before the
plugins that consume it whatever order they are written in. A consumer that
declares it as a dependency — `core/bcl` does — also loads it on its own when
the configuration does not name it.

## Backends

### `ldap`

One entry per record under `--storage-ldap-base`. The branch holds records
and nothing else, so it belongs outside the branches the directory serves —
the plugin does not create it, and will not write into a branch that is not
there.

Suited to a deployment that already replicates its directory and wants the
records to follow, and to one where no other store is available. Several
instances must write to the same provider: two providers taking writes at once
(multi-provider replication) cannot order two updates of one record.

A write names the value it replaces, so none is lost between instances. A
delete cannot: the instance removing an entry first replaces its `description`
by a mark, `0 doomed <time> <id>`, and the others wait for the entry to go
before they write a new one. A mark older than a minute is one whose instance
died, and is written over. So a new record can be lost in one case only: the
directory applies a delete more than a minute after the mark. An instance sends
none past 30 seconds, by its own clock: keep the clocks of the instances within
30 seconds of each other. An entry found without a `description` is given
`0 empty`, which counts as no record.

### `file`

One file per record under `--storage-file-directory`. A write goes to a
temporary file and is renamed into place, so a reader never sees half a
record; the directory and its files are created `0700` and `0600`.

The directory is the plugin's own: nothing else should be writing there, and
the sweeper removes what it finds expired. It is local to one process, so it
suits a single instance, not a cluster sharing one verdict.

### `postgres`

One row per record in `--storage-postgres-table`, with the consumer's
namespace and key kept verbatim beside the value and an `expires_at` column,
so a `SELECT` tells what a record is about. Needs the optional `pg` package.

The table is created at the first connection when it is not there. A role
that may not create tables works once it exists:

```sql
CREATE TABLE ldap_rest_storage (
  namespace text NOT NULL,
  key text NOT NULL,
  value text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (namespace, key)
);
CREATE INDEX ldap_rest_storage_expires_at ON ldap_rest_storage (expires_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON ldap_rest_storage TO ldap_rest;
```

Several instances can share the table and sweep it at once. PostgreSQL
refuses a NUL in `text`, so a key holding one cannot be kept: the write
fails.

### `valkey`

One key per record, `--storage-valkey-prefix` followed by the namespace and
the key, expiring with the record: nothing is left to sweep. Works with Redis
too. Needs the optional `iovalkey` package. A Back-Channel Logout mark is
written by a script: a user restricted by ACL needs the `EVAL` command.

**The instance must not evict.** An instance configured as a cache
(`allkeys-lru`, `volatile-lru` and the like) drops keys under memory pressure,
and every key this backend writes has a TTL: a Back-Channel Logout mark
evicted early reopens the session it closed. Use an instance with
`maxmemory-policy noeviction`, which answers a full memory with a failed
write — reported to the identity provider — rather than a silent loss.

A connection lost while running is retried in the background; meanwhile, reads
and writes fail at once with a warning instead of waiting. A read that could
not be answered is raised, not mistaken for an absent record, so a security
check — a Back-Channel Logout mark — fails closed.

At startup, before the plugins using the store are loaded, `postgres` and
`valkey` connect, waiting at most their 10 s connection timeout, and `file`
creates its directory. An address that does not answer or a directory that
cannot be created is reported there; the server starts anyway, and every
operation, the sweep included, tries again. A package that is not installed
stops the server, as no retry can bring it.

## Readiness

`GET /readyz` lists the plugin as `degraded` when the backend does not
answer; the `ldap` backend keeps its records in the directory the probe
checks on its own, see
[operations](../../operations.md#what-the-shipped-plugins-report).

## Expiry

Two rules the backends do not get to reinterpret:

- **Expiry is enforced on read.** A record past its deadline is answered as
  absent whatever the sweeper has done, so a sweeper running late is a
  storage cost, never a wrong answer. Expiry is judged by this server's clock,
  the sweep and the Valkey TTL included, so a database clock running ahead
  cannot drop a record early.
- **The deadline belongs to the consumer.** How long a record lives is the
  policy of whoever wrote it. The store is told an instant and respects it.

Keys are namespaced per consumer, so two of them cannot collide in one branch,
directory, table or instance.

## For Plugin Authors

```ts
const storage = this.requirePlugin<Storage>('storage');
await storage.store.set('myplugin', key, value, Date.now() + 3600_000);
const kept = await storage.store.get('myplugin', key); // null once expired
await storage.store.delete('myplugin', key);
```

`set` overwrites whatever is there. When the new record depends on the kept
one, `update` computes it and writes it with no write of another instance lost
in between; its function may run several times. It rejects when other writes
keep getting in first, after 2.5 seconds of pauses at most:

```ts
const candidate = Math.floor(Date.now() / 1000);
await storage.store.update('myplugin', key, kept => ({
  value: String(Math.max(Number(kept?.value ?? 0), candidate)),
  deadline: Date.now() + 3600_000,
}));
```

`requirePlugin` warns and answers `null` when storage is absent, which is
right for a feature that can be skipped. A plugin making a **security**
decision must not read "no storage" as "nothing to check": it refuses to load
instead, as [Back-Channel Logout](../auth/back-channel-logout.md) does.

## See Also

- [Back-Channel Logout](../auth/back-channel-logout.md) — the first consumer
- [OpenID Connect](../auth/oidc.md)
