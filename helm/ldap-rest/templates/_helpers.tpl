{{/*
Expand the name of the chart.
*/}}
{{- define "ldap-rest.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
If release name contains chart name it will be used as a full name.
*/}}
{{- define "ldap-rest.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "ldap-rest.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "ldap-rest.labels" -}}
helm.sh/chart: {{ include "ldap-rest.chart" . }}
{{ include "ldap-rest.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "ldap-rest.selectorLabels" -}}
app.kubernetes.io/name: {{ include "ldap-rest.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "ldap-rest.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "ldap-rest.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Container image reference (tag defaults to the chart appVersion)
*/}}
{{- define "ldap-rest.image" -}}
{{- $tag := .Values.image.tag | default .Chart.AppVersion -}}
{{- printf "%s:%s" .Values.image.repository $tag -}}
{{- end }}

{{/*
Refuse an `instances` list the launcher could not run, or that the chart
could not name: Kubernetes port names are 15 characters at most, and the
metrics port of an instance is named m-<name>.
*/}}
{{- define "ldap-rest.validateInstances" -}}
{{- $seen := dict "main" "the server `env` configures" "http" "the port of the main server" -}}
{{- if .Values.metrics.enabled -}}
{{- $_ := set $seen "metrics" "the port of the main server's metrics" -}}
{{- end -}}
{{- $ports := dict (toString (int .Values.service.port)) "service.port" -}}
{{- if .Values.metrics.enabled -}}
{{- $_ := set $ports (toString (int .Values.metrics.port)) "metrics.port" -}}
{{- end -}}
{{- range .Values.instances -}}
{{- if not (regexMatch "^[a-z][a-z0-9]{0,12}$" (toString .name)) -}}
{{- fail (printf "instances: %q is not an instance name: a lowercase letter, then lowercase letters and digits, 13 at most" (toString .name)) -}}
{{- end -}}
{{- if hasKey $seen .name -}}
{{- $taken := get $seen .name -}}
{{- fail (printf "instances: %q is already %s" .name (ternary "listed" $taken (eq $taken "listed"))) -}}
{{- end -}}
{{- $_ := set $seen .name "listed" -}}
{{- if not .port -}}
{{- fail (printf "instances: %s needs a port" .name) -}}
{{- end -}}
{{- $name := .name -}}
{{- range $key, $value := pick . "port" "metricsPort" -}}
{{- $port := toString (int $value) -}}
{{- if hasKey $ports $port -}}
{{- fail (printf "instances: %s.%s %s is already %s" $name $key $port (get $ports $port)) -}}
{{- end -}}
{{- $_ := set $ports $port (printf "%s.%s" $name $key) -}}
{{- end -}}
{{- range .env -}}
{{- if not (hasPrefix "DM_" (toString .name)) -}}
{{- fail (printf "instances: %s.env sets %q, which is not a DM_* variable" $name (toString .name)) -}}
{{- end -}}
{{- if has .name (list "DM_PORT" "DM_METRICS_PORT") -}}
{{- fail (printf "instances: %s.env sets %s: use port and metricsPort" $name .name) -}}
{{- end -}}
{{- if or (eq .name "DM_INSTANCES") (hasPrefix "DM_INSTANCE_" .name) -}}
{{- fail (printf "instances: %s.env sets %s: an instance cannot launch instances of its own" $name .name) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
The probe as configured or, with instances and an httpGet probe, the same
probe asking every server through the image's health check script.
Called with (list $ probe "--ready"?).
*/}}
{{- define "ldap-rest.probe" -}}
{{- $root := index . 0 -}}
{{- $probe := index . 1 -}}
{{- if and $root.Values.instances $probe.httpGet -}}
{{- $command := concat (list "node" "/app/node_modules/ldap-rest/bin/healthcheck.mjs") (slice . 2) -}}
{{- toYaml (merge (dict "exec" (dict "command" $command)) (omit $probe "httpGet")) -}}
{{- else -}}
{{- toYaml $probe -}}
{{- end -}}
{{- end }}

{{/*
The names DM_INSTANCES lists: main, the server `env` configures, then each
of `instances`
*/}}
{{- define "ldap-rest.instanceNames" -}}
{{- $names := list "main" -}}
{{- range .Values.instances -}}
{{- $names = append $names .name -}}
{{- end -}}
{{- join "," $names -}}
{{- end }}
