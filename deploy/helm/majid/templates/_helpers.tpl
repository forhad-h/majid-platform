{{- define "majid.labels" -}}
app.kubernetes.io/part-of: majid
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{- define "majid.image" -}}
{{ .Values.image.repository }}:{{ .Values.image.tag }}
{{- end -}}

{{- define "majid.secretName" -}}
{{ .Values.secrets.existingSecret | default (printf "%s-secrets" .Release.Name) }}
{{- end -}}

{{/* Data-store addresses: in-cluster when infra.enabled, else `external`. */}}
{{- define "majid.kafkaBrokers" -}}
{{ if .Values.infra.enabled }}{{ .Release.Name }}-redpanda:9092{{ else }}{{ required "external.kafkaBrokers is required without infra" .Values.external.kafkaBrokers }}{{ end }}
{{- end -}}

{{/* Environment shared by every service container. */}}
{{- define "majid.env" -}}
- name: KAFKA_BROKERS
  value: {{ include "majid.kafkaBrokers" . | quote }}
- name: SCHEMA_REGISTRY_URL
  value: {{ ternary (printf "http://%s-redpanda:8081" .Release.Name) .Values.external.schemaRegistryUrl .Values.infra.enabled | quote }}
- name: REDIS_URL
  value: {{ ternary (printf "redis://%s-redis:6379" .Release.Name) .Values.external.redisUrl .Values.infra.enabled | quote }}
- name: CLICKHOUSE_URL
  value: {{ ternary (printf "http://%s-clickhouse:8123" .Release.Name) .Values.external.clickhouseUrl .Values.infra.enabled | quote }}
- name: MQTT_URL
  value: {{ ternary (printf "mqtt://%s-emqx:1883" .Release.Name) .Values.external.mqttUrl (and .Values.infra.enabled .Values.infra.emqx.enabled) | quote }}
{{- if and .Values.infra.enabled .Values.infra.emqx.enabled .Values.infra.emqx.adminApi (not .Values.secrets.vault.enabled) }}
{{- /* The bridge disconnects revoked devices through the in-cluster broker's REST API. */}}
- name: MQTT_ADMIN_URL
  value: {{ printf "http://%s-emqx:18083" .Release.Name | quote }}
- name: MQTT_ADMIN_KEY
  valueFrom:
    secretKeyRef:
      name: {{ include "majid.secretName" . }}
      key: MQTT_ADMIN_KEY
- name: MQTT_ADMIN_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ include "majid.secretName" . }}
      key: MQTT_ADMIN_SECRET
{{- end }}
{{- if .Values.external.storeCaCert }}
- name: NODE_EXTRA_CA_CERTS
  value: /etc/majid/store-ca/ca.crt
{{- end }}
{{- if .Values.secrets.vault.enabled }}
- name: MAJID_SECRETS_FILE
  value: /vault/secrets/env
{{- end }}
{{- with .Values.region.name }}
- name: MAJID_REGION
  value: {{ . | quote }}
- name: MAJID_REGIONS
  value: {{ join "," $.Values.region.all | quote }}
{{- end }}
{{- with .Values.region.schemaRegistries }}
{{- if not $.Values.region.name }}{{ fail "region.schemaRegistries needs region.name" }}{{ end }}
- name: SCHEMA_REGISTRIES
  value: {{ $list := list }}{{ range . }}{{ $list = append $list (printf "%s=%s" .region .url) }}{{ end }}{{ join "," $list | quote }}
{{- end }}
{{- with .Values.otel.endpoint }}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: {{ . | quote }}
{{- end }}
{{- range $k, $v := .Values.config }}
- name: {{ $k }}
  value: {{ $v | quote }}
{{- end }}
{{- if not .Values.secrets.vault.enabled }}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ include "majid.secretName" . }}
      key: DATABASE_URL
- name: CLICKHOUSE_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ include "majid.secretName" . }}
      key: CLICKHOUSE_PASSWORD
{{- end }}
{{- end -}}

{{/*
How a container runs a TypeScript entry point. With Vault, the agent's env file is
sourced first; otherwise the image's entrypoint (node --import tsx) runs it.
*/}}
{{- define "majid.run" -}}
{{- if .root.Values.secrets.vault.enabled }}
command: ["sh", "-c"]
args: [". /vault/secrets/env && exec node --import tsx {{ .script }}"]
{{- else }}
args: [{{ .script | quote }}]
{{- end }}
{{- end -}}

{{- define "majid.podAnnotations" -}}
{{- if .Values.secrets.vault.enabled }}
vault.hashicorp.com/agent-inject: "true"
vault.hashicorp.com/agent-init-first: "true"
# The init container's leases (a database user) carry over to the sidecar, which
# would otherwise fetch a new user at once and so restart every service it starts.
vault.hashicorp.com/agent-cache-enable: "true"
vault.hashicorp.com/role: {{ .Values.secrets.vault.role | quote }}
vault.hashicorp.com/agent-inject-secret-env: {{ .Values.secrets.vault.path | quote }}
vault.hashicorp.com/agent-inject-template-env: |
  {{- with .Values.secrets.vault.database }}{{ if .role }}
  {{`{{ with secret "`}}{{ .mount }}/creds/{{ .role }}{{`" -}}`}}
  export DATABASE_URL="postgres://{{`{{ .Data.username }}:{{ .Data.password }}`}}@{{ required "secrets.vault.database.address" .address }}"
  {{`{{ end -}}`}}
  {{- end }}{{ end }}
  {{`{{- with secret "`}}{{ .Values.secrets.vault.path }}{{`" -}}`}}
  {{- if not .Values.secrets.vault.database.role }}
  export DATABASE_URL="{{`{{ .Data.data.DATABASE_URL }}`}}"
  {{- end }}
  export CLICKHOUSE_PASSWORD="{{`{{ .Data.data.CLICKHOUSE_PASSWORD }}`}}"
  {{`{{- if .Data.data.MQTT_SERVICE_USERS }}`}}
  export MQTT_SERVICE_USERS="{{`{{ .Data.data.MQTT_SERVICE_USERS }}`}}"
  export MQTT_PASSWORD="{{`{{ .Data.data.MQTT_BRIDGE_PASSWORD }}`}}"
  {{`{{- end }}`}}
  {{`{{- if .Data.data.MQTT_ADMIN_SECRET }}`}}
  export MQTT_ADMIN_KEY="{{`{{ .Data.data.MQTT_ADMIN_KEY }}`}}"
  export MQTT_ADMIN_SECRET="{{`{{ .Data.data.MQTT_ADMIN_SECRET }}`}}"
  {{`{{- end }}`}}
  {{`{{- end }}`}}
{{- range $k, $v := .Values.secrets.vault.annotations }}
{{ $k }}: {{ $v | quote }}
{{- end }}
{{- end }}
{{- end -}}

{{/* The external stores' CA (external.storeCaCert), mounted where NODE_EXTRA_CA_CERTS points. */}}
{{- define "majid.storeCaMount" -}}
{{- if .Values.external.storeCaCert }}
volumeMounts:
  - name: store-ca
    mountPath: /etc/majid/store-ca
    readOnly: true
{{- end }}
{{- end -}}

{{- define "majid.storeCaVolume" -}}
{{- if .Values.external.storeCaCert }}
volumes:
  - name: store-ca
    configMap:
      name: {{ .Release.Name }}-store-ca
{{- end }}
{{- end -}}
