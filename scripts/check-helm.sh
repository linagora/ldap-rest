#!/bin/sh
# What `helm lint` does not see, as it renders the default values only: the
# chart with `instances`, and every list it must refuse at render.
#
# Usage: sh scripts/check-helm.sh (helm on the PATH)

set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
chart="$root/helm/ldap-rest"
values="$root/test/fixtures/helm/instances-values.yaml"
out=$(mktemp)
trap 'rm -f "$out"' EXIT
failed=0

helm template t "$chart" -f "$values" \
  --api-versions monitoring.coreos.com/v1 >"$out"
for expected in \
  'value: "main,api"' \
  'name: DM_INSTANCE_API_PORT' \
  'name: DM_INSTANCE_API_AUTH_HMAC' \
  'containerPort: 8082' \
  'targetPort: m-api' \
  '- port: m-api' \
  'healthcheck.mjs' \
  '--ready'; do
  if ! grep -qF -- "$expected" "$out"; then
    echo "instances: rendered without $expected"
    failed=1
  fi
done

# Each case: the --set arguments, then the message the render must fail with
refuses() {
  message=$1
  shift
  if helm template t "$chart" "$@" >"$out" 2>&1; then
    echo "not refused: $*"
    failed=1
  elif ! grep -qF -- "$message" "$out"; then
    echo "refused, but not with \"$message\": $*"
    sed 's/^/  /' "$out"
    failed=1
  fi
}

api='instances[0].name=api'
refuses 'is not an instance name' --set 'instances[0].name=My_api' --set 'instances[0].port=8082'
refuses 'is already the server' --set 'instances[0].name=main' --set 'instances[0].port=8082'
refuses 'is already the port of the main server' --set 'instances[0].name=http' --set 'instances[0].port=8082'
refuses "is already the port of the main server's metrics" --set metrics.enabled=true --set 'instances[0].name=metrics' --set 'instances[0].port=8082'
refuses 'is already listed' --set "$api" --set 'instances[0].port=8082' --set 'instances[1].name=api' --set 'instances[1].port=8083'
refuses 'needs a port' --set "$api"
refuses 'is already service.port' --set "$api" --set 'instances[0].port=8081'
refuses 'is already metrics.port' --set metrics.enabled=true --set "$api" --set 'instances[0].port=8082' --set 'instances[0].metricsPort=9464'
refuses 'which is not a DM_* variable' --set "$api" --set 'instances[0].port=8082' --set 'instances[0].env[0].name=NODE_ENV' --set 'instances[0].env[0].value=x'
refuses 'use port and metricsPort' --set "$api" --set 'instances[0].port=8082' --set 'instances[0].env[0].name=DM_PORT' --set 'instances[0].env[0].value=1'
refuses 'cannot launch instances' --set "$api" --set 'instances[0].port=8082' --set 'instances[0].env[0].name=DM_INSTANCES' --set 'instances[0].env[0].value=a'
refuses 'cannot launch instances' --set "$api" --set 'instances[0].port=8082' --set 'instances[0].env[0].name=DM_INSTANCE_FOO_BAR' --set 'instances[0].env[0].value=x'
refuses 'neither http nor an instance' --set ingress.enabled=true --set 'ingress.hosts[0].host=a' --set 'ingress.hosts[0].paths[0].path=/' --set 'ingress.hosts[0].paths[0].pathType=Prefix' --set 'ingress.hosts[0].paths[0].port=nope'

if [ "$failed" -ne 0 ]; then exit 1; fi
echo "helm: the chart renders instances and refuses what it must"
