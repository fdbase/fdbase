# FDBase Kubernetes Helm Chart

Official Helm v3 Chart for deploying **FDBase** (FDBase Reference Implementation) on Kubernetes with non-root Dual-UID hardening (`UID 10001`), PostgreSQL 17 Dual DSN (Pooled + Direct), sticky-cookie Ingress for multi-node SSE streaming, and zero-downtime rolling upgrades.

## Prerequisites

- Kubernetes 1.26+
- Helm 3.12+
- External PostgreSQL 17 + `pgvector` (>= 0.8) database (recommended: **Pigsty PG17 HA**, **CloudNativePG**, or managed PG17 with `vector` extension)
- For multi-replica HA (`ha.enabled=true`): a `ReadWriteMany` StorageClass (NFS / CephFS / EFS) or shared object/filesystem backend
- **Dual-UID PVC ownership note**: Pod-level `fsGroup: 10001` is intentionally omitted so control-plane GID `10001` never leaks into the unprivileged UID `10002` `agent-supervisor` sidecar. By default (`initDirs.fixOwnership: true`), the short-lived `init-dirs` initContainer runs with minimal capabilities (`drop: ALL`, `add: [CHOWN, FOWNER, DAC_OVERRIDE]`) to initialize standard `root:root 0755` CSI PVCs with exact `10001:10001` / `10001:10002` Dual-UID ownership before main containers start. On clusters enforcing Kubernetes Pod Security Standards `restricted`, set `initDirs.fixOwnership=false` and ensure PVCs are pre-owned/mounted writable by UID `10001`.
- **GitOps (ArgoCD / Flux) RustFS Secret**: ArgoCD and Flux render charts via `helm template` where Helm `lookup` is disabled. Always pre-create a Secret (e.g. via ExternalSecrets / SealedSecrets) and set `storage.rustfs.existingSecret=<secret-name>` together with `storage.rustfs.gitopsMode=true` to prevent `randAlphaNum` secret drift across syncs.

## Quick Start (Standalone)

1. Create a Kubernetes Secret with your PostgreSQL 17 Dual DSN and optional master key:

```bash
kubectl create namespace fdbase

kubectl -n fdbase create secret generic fdbase-db \
  --from-literal=FDBASE_DATABASE_URL="postgres://fdbase:STRONG_PASS@pgbouncer.db.svc:6432/fdbase?sslmode=require" \
  --from-literal=FDBASE_DATABASE_DIRECT_URL="postgres://fdbase:STRONG_PASS@pg-primary.db.svc:5432/fdbase?sslmode=require"

kubectl -n fdbase create secret generic fdbase-master-key \
  --from-literal=FDBASE_MASTER_KEY="$(openssl rand -hex 32)"
```

2. Install the chart:

```bash
helm upgrade --install fdbase ./deploy/helm/fdbase \
  --namespace fdbase \
  --set database.existingSecret=fdbase-db \
  --set masterKey.existingSecret=fdbase-master-key \
  --set config.publicUrl="https://fdbase.example.com" \
  --set ingress.enabled=true \
  --set ingress.hosts[0].host="fdbase.example.com"
```

## Multi-Node High Availability (HA)

Enable HA with 2+ replicas, shared `ReadWriteMany` storage, sticky-cookie Ingress, and a shared HMAC-SHA256 cluster secret:

```bash
kubectl -n fdbase create secret generic fdbase-ha \
  --from-literal=FDBASE_CLUSTER_SECRET="$(openssl rand -hex 32)"

helm upgrade --install fdbase ./deploy/helm/fdbase \
  --namespace fdbase \
  --set replicaCount=2 \
  --set ha.enabled=true \
  --set ha.existingSecret=fdbase-ha \
  --set persistence.accessModes[0]=ReadWriteMany \
  --set persistence.storageClass=nfs-client \
  --set database.existingSecret=fdbase-db \
  --set masterKey.existingSecret=fdbase-master-key \
  --set ingress.enabled=true \
  --set ingress.hosts[0].host="fdbase.example.com"
```

### How Multi-Node SSE & Control Plane HA Work

- **Low-frequency control signaling** (`auth_revoked`, `run_cancel`, `approval_decided`, `brand_reloaded`) travels over PostgreSQL 17 `LISTEN/NOTIFY` using `FDBASE_DATABASE_DIRECT_URL` (payload strictly capped <= 7500 B).
- **High-frequency LLM SSE streams** use the NGINX Ingress sticky cookie (`fdbase_node`) with `proxy-buffering: "off"` and `proxy-read-timeout: "3600"`, backed by `fdbased`'s internal `owner_node` reverse proxy fallback when a request lands on a peer pod.
- **Zero-downtime upgrades**: `readinessProbe` hits `/api/v1/readyz` (returns HTTP 503 during DB schema migrations) while `livenessProbe` hits `/api/v1/healthz`.

## Key Configuration Values

| Parameter | Description | Default |
| :--- | :--- | :--- |
| `replicaCount` | Number of `fdbased` pods | `1` |
| `image.repository` | Container image repository | `ghcr.io/fdbase/fdbase` |
| `image.tag` | Image tag (defaults to `Chart.appVersion`; append `-slim` for lightweight image without Node/`pi`) | `""` |
| `config.refineryUrl` | Optional external stateless refinery URL (e.g. Kreuzberg `http://kreuzberg:8000`) | `""` |
| `config.refineryEngine` | Refinery engine (`auto` \| `kreuzberg` \| `docling`) | `"auto"` |
| `refinery.existingSecret` | Existing Secret holding `FDBASE_REFINERY_API_KEY` | `""` |
| `database.existingSecret` | Existing Secret holding Pooled & Direct DSNs | `""` |
| `database.pooledUrl` | Inline Pooled DSN (dev/testing only) | `""` |
| `database.directUrl` | Inline Direct DSN (dev/testing only) | `""` |
| `ha.enabled` | Enable multi-node HA (`RollingUpdate` + peer URL + cluster secret) | `false` |
| `ingress.enabled` | Create Ingress with sticky-cookie SSE annotations | `false` |
| `persistence.accessModes` | PVC access modes (`ReadWriteOnce` or `ReadWriteMany` for HA) | `["ReadWriteOnce"]` |
| `persistence.size` | Persistent `/data` volume size | `50Gi` |
| `podSecurityContext.runAsUser` | Non-root control-plane UID (`fdbased`) | `10001` |
| `autoscaling.enabled` | Enable HorizontalPodAutoscaler (`autoscaling/v2`) | `false` |
| `upgradeHook.enabled` | Run `helm.sh/hook: pre-upgrade` Job (`fdbased --migrate-only` over Direct DSN) | `true` |
| `pdb.enabled` | Force PodDisruptionBudget creation (auto-enabled when `replicaCount > 1` or `ha.enabled`) | `false` |
| `lifecycle.preStopSleepSeconds` | Pre-stop drain delay (seconds) before SIGTERM | `5` |
| `config.profile` | Declarative module profile (`minimal` \| `base` \| `fde` \| `workspace` \| `enterprise`) | `"enterprise"` |
| `config.patchFile` | Optional YAML patch overlay path (`FDBASE_PATCH_FILE`) | `""` |
| `config.trustedProxies` | Trusted reverse-proxy CIDRs/IPs (`FDBASE_TRUSTED_PROXIES`) | `""` |
| `config.requireDualUid` | Enforce Dual-UID isolation (`FDBASE_REQUIRE_DUAL_UID`) | `true` |
| `initDirs.fixOwnership` | Run `init-dirs` with minimal `CHOWN`/`FOWNER`/`DAC_OVERRIDE` caps for standard `root:root 0755` CSI PVCs (set `false` for PSS `restricted`) | `true` |
| `config.offlineMode` | Hard air-gapped offline mode (`FDBASE_OFFLINE_MODE`, zero outbound update checks) | `false` |
| `config.updateChannel` | Release channel (`stable` \| `beta` \| `lts`) | `"stable"` |
| `config.externalDbBackup` | Acknowledge external PITR backup management (CNPG / Pigsty / RDS) | `false` |
| `storage.rustfs.existingSecret` | Existing Secret holding `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY` (required for ArgoCD/Flux GitOps) | `""` |
| `storage.rustfs.gitopsMode` | Fail-closed at render time if `storage.rustfs.existingSecret` is empty (prevents GitOps `randAlphaNum` drift) | `false` |
| `networkPolicy.enabled` | Enforce egress `NetworkPolicy` blocking cloud IMDS (`169.254.169.254/32`, `fd00:ec2::254/128`) | `true` |

## Validation

```bash
helm lint ./deploy/helm/fdbase
helm template fdbase ./deploy/helm/fdbase --set ha.enabled=true --set replicaCount=2 --set ingress.enabled=true
```
