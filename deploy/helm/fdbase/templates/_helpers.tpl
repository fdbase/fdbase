{{/*
Expand the name of the chart.
*/}}
{{- define "fdbase.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "fdbase.fullname" -}}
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
{{- define "fdbase.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "fdbase.labels" -}}
helm.sh/chart: {{ include "fdbase.chart" . }}
{{ include "fdbase.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "fdbase.selectorLabels" -}}
app.kubernetes.io/name: {{ include "fdbase.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "fdbase.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "fdbase.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Resolve PVC name
*/}}
{{- define "fdbase.pvcName" -}}
{{- if .Values.persistence.existingClaim }}
{{- .Values.persistence.existingClaim }}
{{- else }}
{{- printf "%s-data" (include "fdbase.fullname" .) }}
{{- end }}
{{- end }}

{{/*
Resolve RustFS Secret name
*/}}
{{- define "fdbase.rustfsSecretName" -}}
{{- if .Values.storage.rustfs.existingSecret }}
{{- .Values.storage.rustfs.existingSecret }}
{{- else }}
{{- printf "%s-rustfs-secret" (include "fdbase.fullname" .) }}
{{- end }}
{{- end }}

{{/*
Return "true" when running in HA / multi-replica topology (ha.enabled, replicaCount > 1, or autoscaling.enabled)
*/}}
{{- define "fdbase.isMultiReplica" -}}
{{- if or .Values.ha.enabled (gt (int (.Values.replicaCount | default 1)) 1) .Values.autoscaling.enabled -}}
true
{{- end -}}
{{- end }}

{{/*
Resolve Master Key Secret name (explicit existingSecret or shared HA auto-secret)
*/}}
{{- define "fdbase.masterKeySecretName" -}}
{{- if .Values.masterKey.existingSecret }}
{{- .Values.masterKey.existingSecret }}
{{- else if (include "fdbase.isMultiReplica" .) }}
{{- printf "%s-master-key" (include "fdbase.fullname" .) }}
{{- end }}
{{- end }}

{{/*
Resolve Workspace Suite Bootstrap Secret name
*/}}
{{- define "fdbase.workspaceSuiteSecretName" -}}
{{- if and .Values.workspaceSuite .Values.workspaceSuite.existingSecret }}
{{- .Values.workspaceSuite.existingSecret }}
{{- else }}
{{- printf "%s-workspace-bootstrap" (include "fdbase.fullname" .) }}
{{- end }}
{{- end }}
