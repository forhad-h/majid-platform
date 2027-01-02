{{- define "emqx.labels" -}}
app.kubernetes.io/name: emqx
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/part-of: majid
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}
{{- define "emqx.selector" -}}
app.kubernetes.io/name: emqx
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}
{{- define "emqx.headless" -}}
{{ .Release.Name }}-headless
{{- end }}
