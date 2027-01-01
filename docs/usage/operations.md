# Operations

## Health and readiness

Two routes answer outside the API prefix, without authentication, and are
never cached:

| Route          | Answers                                                       |
| -------------- | ------------------------------------------------------------- |
| `GET /healthz` | `200 {"status":"ok"}` as long as the process serves           |
| `GET /readyz`  | `200` when the server can serve, `503` when it cannot (below) |

`/readyz` answers a JSON body:

| `status`      | Code | Meaning                                                                                                |
| ------------- | ---- | ------------------------------------------------------------------------------------------------------ |
| `starting`    | 503  | The plugins are still loading (a host serving before `ready`; the shipped binary opens the port after) |
| `stopping`    | 503  | The server was told to stop and finishes what is in flight; a new connection is refused                |
| `unavailable` | 503  | The directory does not answer a read of its root DSE in 2 s (`ldap: failed`)                           |
| `ok`          | 200  | Everything answers                                                                                     |
| `degraded`    | 200  | The directory answers, a plugin reports a resource of its own down                                     |

```json
{ "status": "degraded", "ldap": "ok", "plugins": { "rabbitmq": "degraded" } }
```

`plugins` lists the plugins that report their health; `failed` means the
report threw or did not answer in time. Only the directory takes a replica
out of rotation: a broken outbound service is visible in the body, and the
server keeps serving what does not need it.

The directory and the plugins are asked at once, so the answer takes 2 s at
most. The probe reads the root DSE, which any bound account may: a wrong
`--ldap-base` is not what it reports. The directory is probed on a connection of its own, bound as the
server, outside the connection pool and the search cache. One answer serves
5 seconds whatever the number of probes; the probes arriving meanwhile
share it.

Both routes are served before the authentication and the rate limiting,
and `/readyz` names the loaded plugins that report: on an ingress exposing
the server to the internet, keep the two paths to the cluster.

The Helm chart probes both routes over HTTP (`livenessProbe` and
`readinessProbe` in `values.yaml`). The published image also declares a
`HEALTHCHECK` calling `GET /healthz` from inside the container, on `DM_PORT`:
`docker ps` reports the container unhealthy when it stops answering, and a
`--restart` policy restarts it as it would after a crash, while an
orchestrator with probes of its own ignores the declaration. A port given
any other way (`--port` in a configuration file, a plugin) leaves the check
on 8081.

The image runs as its unprivileged `node` user: with `docker run`, a
`DM_PORT` below 1024 stops the server at startup, where the default 8081
changes nothing.

The image is built in three stages: a builder produces the package, a second
stage installs it with its production dependencies, and the runtime stage, a
Debian without npm, gets the result and the `node` binary. Debian rather than
Alpine because Alpine has no package of Lasso, the SAML library, which the
runtime stage installs. The commands of the package (`ldap-rest`,
`sync-james`, `sync-app-accounts`, `cleanup-external-users`) are in the `PATH`
of the image, to be run without `npx`.

The runtime stage upgrades the Debian packages of its base image, so a security
fix published after the base image was built still reaches the image: two builds
from the same digest may differ in those packages. The release builds never
take that stage from the build cache, whose key would not change with the
packages and would keep the first upgrade forever.

The base images are pinned by digest, so the image built is the one reviewed
even if a tag moves. The pins live in the `FROM` lines of the committed
`Dockerfile`, the only part of it `scripts/buildDockerfile.ts` does not
write: the generator reads them back, refusing one that carries no digest, two
node images that differ, or a runtime of another Debian release than the
`node` binary's. When a tag
([`node:26-trixie-slim`](https://hub.docker.com/_/node/tags?name=26-trixie-slim),
[`debian:trixie-slim`](https://hub.docker.com/_/debian/tags?name=trixie-slim))
moves to a new digest, an edit of the `FROM` lines alone brings it; the Node.js
releases come that way only. Dependabot ignores the node image.

### What the shipped plugins report

| Plugin           | `degraded` when                                                                                                                                                                                             |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`        | the backend refuses a `SELECT 1` or a `PING`, or the `file` backend's directory is not a directory this user may write in; the `ldap` backend has no answer of its own, the directory check above covers it |
| `rabbitmq`       | a broker is configured and no connection to it stands: until the first publish or subscription opens one, and while the client reconnects                                                                   |
| `james`          | James answers its `GET /healthcheck` with 503, one of its own checks unhealthy, or not within 1.5 s; a James whose checks are only degraded answers 200, so `ok` here                                       |
| `migrationProxy` | the migration proxy answers its `GET /healthcheck` with an error, or not within 1.5 s                                                                                                                       |

A check that leaves the probe to time out reads as `failed`.

### For plugin authors

A plugin reports its own resources with an optional `health()` method
returning `ok` or `degraded`, called at most once every 5 seconds; it must
answer within 2 s and never throw for an ordinary outage. The probe stops
waiting at 2 s but cancels nothing: a plugin bounds its own call, as
`james` does with its 1.5 s.

## Request id

Every response the API sends carries an `X-Request-Id` header: an
identifier the server generates for the request, the same one its writes
hand to the plugins and its log lines carry. An `X-Request-Id` the client sends is not taken: a
caller could otherwise make the writes of two requests look like one.

A proxy or an ingress generating an identifier of its own does not pass
it on either: log the answer's `X-Request-Id` there to match its lines with
the server's.

Every line logged while a request is served carries `requestId`, the lines
of the hooks it ran included, as a field of the JSON console output and as
`[<id>]` after the level in the log file. The line of `core/weblogs` carries
it too. A line without one was written outside any request: at startup, by
a scheduled task, by a message consumer, by a connection the server keeps.
Work shared between requests, a schema load or a readiness answer, logs
under the request that started it.

A line a hook writes carries `plugin`, the plugin that registered the hook,
and `op`, the hook's name, the `Hook error` line of a hook that threw
included: in the JSON console output as fields, in the log file as
`[<plugin> <op>]` after the request id. A line naming another `plugin`
itself keeps it, with no `op` from the hook, and reads `[<plugin>]` in the
file wherever it is written. These are the labels of
`ldap_rest_hook_failures_total`.

A line carrying an `error`, the reason of a failure, has it as a field of
the JSON console output and in parentheses after the message in the log
file; the file keeps no field other than these.

## Metrics

`core/metrics` serves Prometheus metrics on `GET /metrics`, on
`--metrics-port` (9464): a port of its own, outside the authentication,
the rate limiting and the request id, to keep to the cluster or the host.

```bash
--plugin core/metrics --metrics-port 9464
```

| Metric                                        | Type      | Labels                      | Meaning                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------- | --------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ldap_rest_http_request_duration_seconds`     | histogram | `method`, `route`, `status` | Time to answer, by route template (`/api/v1/users/:id`; `none` unmatched or answered by a middleware, `core/static` included)                                                                                                                                                                                   |
| `ldap_rest_ldap_operation_duration_seconds`   | histogram | `operation`, `result`       | Time the directory takes: `bind`, `search`, `add`, `modify`, `rename`, `delete`; `ok`, the LDAP result code of a refusal (`32`: no such entry), `error` when it did not answer                                                                                                                                  |
| `ldap_rest_ldap_pool_wait_seconds`            | histogram |                             | Time to get a pooled connection, opening one included                                                                                                                                                                                                                                                           |
| `ldap_rest_ldap_pool_connections`             | gauge     | `state`                     | Pooled connections, `busy` or `idle`                                                                                                                                                                                                                                                                            |
| `ldap_rest_ldap_pool_waiting`                 | gauge     |                             | Operations waiting for a connection, the pool being full                                                                                                                                                                                                                                                        |
| `ldap_rest_ldap_pool_opening`                 | gauge     |                             | Connections being opened, within `--ldap-pool-size`                                                                                                                                                                                                                                                             |
| `ldap_rest_ldap_pool_max`                     | gauge     |                             | `--ldap-pool-size`                                                                                                                                                                                                                                                                                              |
| `ldap_rest_ldap_search_cache_total`           | counter   | `result`                    | Cacheable searches, `hit` or `miss`; nothing when the cache is off                                                                                                                                                                                                                                              |
| `ldap_rest_hook_failures_total`               | counter   | `hook`, `plugin`            | Notification hooks (`*done`, `onLdap*`) that threw, which the server logs and goes on                                                                                                                                                                                                                           |
| `ldap_rest_outbound_request_duration_seconds` | histogram | `target`, `status`          | Time a service the server calls takes to answer: the calling plugin (`james`, `migrationProxy`, `calendar` or its old name `calendarResources`, `drive`, `cozyProvision`, `clouderyProvision`, `crowdsec`) or the instance provider (`cloudery`, `cozy-stack`); the HTTP status, `error` when it did not answer |
| `ldap_rest_unhandled_rejections_total`        | counter   |                             | Promise rejections nothing handled; counted by the binary, a host skipping `exitOnCrash()` leaves it at zero                                                                                                                                                                                                    |
| `process_*`, `nodejs_*`                       |           |                             | The process: CPU, memory, event loop lag, handles, GC                                                                                                                                                                                                                                                           |

A burst of requests that has to open connections no longer opens one per
request: a connection being opened takes its place in the pool, and the
requests over `--ldap-pool-size` wait for a free one.

A search the caller pages is timed page by page, what the caller does
between two pages left out; the readiness ping is not timed. The route
label is the template a route was declared with, never the URL: a label
per URL would grow without bound; under a router a plugin mounted, the
mount reads `*`. An outbound call is timed from the moment it is sent,
after the plugin's own queue, to the answer's headers, each attempt of a
retried call on its own; a plugin's health check that asks its service,
James's does, is a call like another. A plugin calling a service through
`this.fetch` has its calls counted under its name; the OpenID Connect
client's calls to its provider are made by its library, and not timed.

The instruments and the `process_*` and `nodejs_*` metrics come from
`@prometheus-io/client`, the successor of `prom-client`.

The port listens on every interface. What to alert on: `/readyz` for a
replica out of rotation, `result="error"` in
`ldap_rest_ldap_operation_duration_seconds` (the directory not answering;
a refusal is a result code), a
`ldap_rest_ldap_pool_waiting` that stays above zero (raise
`--ldap-pool-size`), `ldap_rest_hook_failures_total` rising (a
synchronization that fails only in the log otherwise), `status="error"`
or the 5xx share in `ldap_rest_outbound_request_duration_seconds` by
`target` (a service the server depends on failing), the 5xx share of the
requests.

The Helm chart exposes the port on the Service with `metrics.enabled`, and
renders a `ServiceMonitor` for the Prometheus operator with
`metrics.serviceMonitor.enabled`; `core/metrics` still has to be in
`DM_PLUGINS`.

## Shutdown

On `SIGTERM` or `SIGINT`, the binary stops in order:

1. the listening socket closes: a new connection is refused, and
   `/readyz` answers 503 `stopping` on the connections still open;
2. idle keep-alive connections close at once; the others close with the
   response they carry, sent with `Connection: close`, or are cut when the
   drain is spent: `--shutdown-timeout` (20 s) less the 5 s kept for the
   steps below, 1 s at least;
3. the change notifications of the writes already answered finish, within
   what remains of the drain, 1 s at least; one that outlives it is logged
   and cut;
4. every plugin's `close()` runs, at once: the broker connection, the
   storage backend;
5. the directory connections are closed;
6. the signal ends the process, with its usual code (143 on `SIGTERM`).

The whole takes `--shutdown-timeout` at most: a `close()` that does not
settle in what remains of the budget is logged and left behind, by
`shutdown()` itself, so a host gets the same bound, and the directory
connections are closed anyway. A request cut in step 2 keeps running
server-side: a write it lands after step 3 starts its notifications against
closing plugins. The drain and the closes get 1 s each at
least, so a budget under 2 s is exceeded. Kubernetes takes the pod out
of its endpoints as it sends the signal, and the proxies follow a moment
later: a request routed meanwhile is refused. A `preStop` hook sleeping a
few seconds, before the signal, closes that window; the chart's `lifecycle`
value takes one. The sleep and `--shutdown-timeout` together must stay
under `terminationGracePeriodSeconds`, 30 s by default, which the chart
leaves to Kubernetes: 5 s and 20 s fit.

A host assembling the server in its own process calls `shutdown()` itself,
`shutdownOnSignals()` when it wants the same behaviour on a signal, and
`exitOnCrash()` for the policy below; without the latter, Node's own action
on an uncaught exception applies.

An exception nothing caught leaves the process in a state nobody knows: it
is logged, the shutdown above runs, and the process exits with 1, within
`--shutdown-timeout` whatever hangs, for its supervisor to start it again.
A promise rejection nothing handled is logged and counted, and the process
keeps serving.

### For plugin authors

A plugin holding a connection, a timer or a queue implements `close()`,
called once after the server stopped serving; it must settle, a failure is
logged and does not hold the others. A plugin whose `init()` failed gets it
right after the failure instead, see [plugin development](../plugin-development/README.md#core-properties).

## Several instances in one container

Some deployments need the same directory served twice, configured
differently: a web interface behind an SSO session and an API for machines
carrying a JWT, on the same paths. When the populations can use different
paths, one server is enough, see
[serving several populations](plugins/auth/README.md#serving-several-populations-from-one-server).
When they cannot, two containers of the image do it; the launcher does it in
one.

`DM_INSTANCES` names the instances, and the binary then runs one server per
name, each in its own process. Every instance gets the container's
environment, then its own `DM_INSTANCE_<NAME>_<VARIABLE>` as
`DM_<VARIABLE>`, which replaces the common value, an empty one included:

```yaml
environment:
  DM_INSTANCES: ui,api
  # Common to both
  DM_LDAP_URL: ldap://ldap
  DM_LDAP_BASE: dc=example,dc=com
  DM_LDAP_DN: cn=admin,dc=example,dc=com
  DM_LDAP_PWD: secret
  # ui: SSO session, on 8081
  DM_INSTANCE_UI_PORT: '8081'
  DM_INSTANCE_UI_PLUGINS: core/auth/openidconnect,core/static,core/ldap/flatGeneric
  # api: JWT, on 8082, metrics on 9465
  DM_INSTANCE_API_PORT: '8082'
  DM_INSTANCE_API_METRICS_PORT: '9465'
  DM_INSTANCE_API_PLUGINS: core/auth/jwt,core/ldap/flatGeneric,core/metrics
```

A name takes letters and digits only, and is matched whatever its case:
`DM_INSTANCE_<NAME>_<VARIABLE>` ends the name at the first underscore. The
instances do not see `DM_INSTANCES` nor any `DM_INSTANCE_*` variable, so
`--strict-options` holds in each; they see `LDAP_REST_INSTANCE`, set to
their name. An empty `DM_INSTANCES` runs a single server, as if unset;
`DM_INSTANCE_*` variables left beside it are then options nothing reads,
reported at startup, refused with `--strict-options`.

A misspelt variable, `DM_INSTANCE_UI_PLUGNS`, is not the launcher's to
refuse, as it cannot know every plugin's options: the instance gets
`DM_PLUGNS`, and reports it at startup as any unknown option, refused with
`--strict-options`.

A common variable may be read by one instance only, `DM_AUTH_TOKENS` by the
one loading `core/auth/token`: it is no instance's to report alone. Each
tells the launcher the common variables it does not read, and the launcher
reports, once every instance has, those none of them reads. A common
variable misspelt as `DM_AUTH_TOKNS`, for instance:

```
ldap-rest launcher: Unknown configuration: environment variable DM_AUTH_TOKNS — no instance reads it
```

When one instance runs with `--strict-options`, the launcher then stops
every instance and exits with 1.

Before starting anything, the launcher refuses, and exits with 1:

- command-line arguments, which would apply to every instance and override
  its settings: the instances are configured by the environment only;
- a name that is not letters and digits, or one listed twice;
- a `DM_INSTANCE_*` variable naming an instance not listed, no variable,
  or `DM_INSTANCES` again, and two spellings of one setting
  (`DM_INSTANCE_ui_PORT` and `DM_INSTANCE_UI_PORT`);
- two instances on one `DM_PORT`, the default 8081 included, or a
  `DM_PORT` that is not a port number.

Other ports are each instance's own to open: two instances loading
`core/metrics` on the same `DM_METRICS_PORT` start, and the second one
refuses to, which stops the container as below.

The instances run together or not at all:

- `SIGTERM`, `SIGINT` and `SIGHUP` (relayed as `SIGTERM`) reach every
  instance from the launcher only, and each stops as
  [a single server does](#shutdown); the launcher then ends by the signal
  it got, as a single server does. An instance still running its own
  `--shutdown-timeout` plus 5 s later is killed. A second signal kills them
  all at once, unless it is the same signal within 1 s of the first: that is
  one Ctrl-C delivered twice, by the terminal and by `npx`, which forwards
  it.
- An instance that exits on its own, or never starts, stops the others, and
  the launcher exits with its code (1 when it was 0), for the container's
  supervisor to start it again.
- An instance whose launcher is gone, however it ended, `SIGKILL` included,
  stops as on `SIGTERM` rather than keep its port, while it starts as well.

The image's health check asks `/healthz` of every instance, and fails when
one does not answer. Their logs go to the container's output as they are,
interleaved.

Two things are each instance's own, and therefore twice there:

- memory, about a server's worth per instance;
- whatever a plugin does in the background: a queue consumed, a periodic
  sweep, an interval. Load those plugins in one instance only. The changes
  an instance makes are announced by that instance, so the plugins
  propagating them (James, calendar, the broker's events) belong in each
  instance that writes.

The Helm chart does the same with its `instances` value: one Deployment, a
port per instance on the container and the Service, and probes asking every
server, see its [README](../../helm/ldap-rest/README.md#several-servers-in-one-pod).
