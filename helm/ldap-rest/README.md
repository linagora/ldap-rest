# ldap-rest Helm chart

Deploys [ldap-rest](https://github.com/linagora/ldap-rest), a REST/SCIM API
server that sits in front of an LDAP directory.

The chart is published as an OCI artifact on each release tag.

## Install

```bash
# Latest release
helm install ldap-rest oci://ghcr.io/linagora/charts/ldap-rest

# A specific version
helm install ldap-rest oci://ghcr.io/linagora/charts/ldap-rest --version 0.4.5

# With your own values
helm install ldap-rest oci://ghcr.io/linagora/charts/ldap-rest -f my-values.yaml
```

## Configuration

ldap-rest is configured entirely through `DM_*` environment variables. Pass
non-secret ones via `env` and sensitive ones via `secrets` (both are plain
Kubernetes env lists):

```yaml
image:
  # ghcr.io/linagora/ldap-rest (default) or docker.io/yadd/ldap-rest
  repository: ghcr.io/linagora/ldap-rest
  tag: '' # defaults to the chart appVersion

service:
  port: 8081 # keep in sync with DM_PORT if you override it

env:
  - name: DM_LDAP_URL
    value: 'ldap://openldap'
  - name: DM_LDAP_BASE
    value: 'dc=example,dc=com'
  - name: DM_LDAP_DN
    value: 'cn=admin,dc=example,dc=com'
  - name: DM_PLUGINS
    value: 'core/static,core/ldap/flatGeneric'

secrets:
  - name: DM_LDAP_PWD
    valueFrom:
      secretKeyRef:
        name: ldap-rest-secrets
        key: DM_LDAP_PWD
```

### Key values

| Key                                | Default                      | Description                                                 |
| ---------------------------------- | ---------------------------- | ----------------------------------------------------------- |
| `replicaCount`                     | `1`                          | Number of pods (stateless, scalable).                       |
| `image.repository`                 | `ghcr.io/linagora/ldap-rest` | Image repository.                                           |
| `image.tag`                        | `""`                         | Image tag; defaults to chart `appVersion`.                  |
| `service.type` / `service.port`    | `ClusterIP` / `8081`         | Service exposure. `port` is also the container port.        |
| `ingress.enabled`                  | `false`                      | Enable an Ingress.                                          |
| `env`                              | `[]`                         | Plain `DM_*` env vars (list of `{name, value}`).            |
| `secrets`                          | `[]`                         | Sensitive env vars (list, prefer `valueFrom.secretKeyRef`). |
| `externalFileConfig`               | `""`                         | Inline JS plugin mounted at `/app/external/cnb-plugin.js`.  |
| `resources`                        | see `values.yaml`            | CPU/memory requests and limits.                             |
| `livenessProbe` / `readinessProbe` | `/healthz`, `/readyz`        | HTTP probes on `http` (`{}` disables).                      |
| `lifecycle`                        | `{}`                         | Container lifecycle hooks, a `preStop` sleep for a rollout. |
| `metrics.enabled` / `metrics.port` | `false` / `9464`             | Expose the port of `core/metrics` (in `DM_PLUGINS`).        |
| `metrics.serviceMonitor.enabled`   | `false`                      | Render a ServiceMonitor where its CRD is installed.         |
| `instances`                        | `[]`                         | More servers in the pod, each on its own port (below).      |

See [`values.yaml`](./values.yaml) for the full list.

### Several servers in one pod

`instances` runs more servers in the same pod, each with its own
configuration and port — an SSO console and an API for machines, on the
same paths, say. The image runs one process per server, see
[several instances in one container](../../docs/usage/operations.md#several-instances-in-one-container).
Empty, the default, the chart renders as before.

The server `env` and `secrets` configure becomes the instance `main`, on
`service.port`. Each entry gets the same `env` and `secrets`, then its own
`env` on top:

```yaml
instances:
  - name: api # a lowercase letter, then letters and digits, 13 at most
    port: 8082 # container and Service port, named `api`
    metricsPort: 9465 # where it loads core/metrics; `m-api` with metrics.enabled
    env:
      - name: DM_PLUGINS
        value: core/auth/hmac,core/ldap/flatGeneric
      - name: DM_AUTH_HMAC
        valueFrom:
          secretKeyRef:
            name: ldap-rest-secrets
            key: DM_AUTH_HMAC

ingress:
  enabled: true
  hosts:
    - host: directory.example.com
      paths:
        - path: /
          pathType: Prefix # main, on `http`
    - host: api.example.com
      paths:
        - path: /
          pathType: Prefix
          port: api
```

- The Service and the container expose every instance's port; an Ingress
  path reaches one with `port: <name>`, and the ServiceMonitor scrapes each
  `metricsPort`.
- With instances, an `httpGet` liveness or readiness probe becomes the
  image's health check script, which asks `/healthz` (`/readyz`) of every
  server; its timings are kept. A probe of another kind is left as written.
- Each instance is a server of its own in memory: raise `resources`.
- An instance loading `core/metrics` without a `metricsPort` inherits
  `DM_METRICS_PORT`, the main server's: the second one to start cannot take
  it, and the pod stops. Give it its own `metricsPort`.
- Refused at render: a name that is not one, a name listed twice or taken
  in the pod (`main`, `http`, and `metrics` with `metrics.enabled`), a
  missing port, a port already taken in the pod, an `env` entry that is not
  a `DM_*` variable or sets `DM_PORT`, `DM_METRICS_PORT`, `DM_INSTANCES` or
  a `DM_INSTANCE_*`, and an Ingress path to a port that is neither `http`
  nor an instance.

> The ServiceMonitor is skipped, silently, when the cluster does not serve
> `monitoring.coreos.com/v1`; a `helm template` run needs
> `--api-versions monitoring.coreos.com/v1` to render it.

> `/healthz` and `/readyz` are served without authentication, and an Ingress
> routing `/` exposes them: keep the two paths to the cluster there. See
> [operations](../../docs/usage/operations.md).
