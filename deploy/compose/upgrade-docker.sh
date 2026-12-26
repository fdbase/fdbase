#!/usr/bin/env bash
# ==============================================================================
# FDBase Host-Side Docker Compose Atomic Upgrade & Automatic Rollback Script
# ==============================================================================
# Security Model (AGENTS.md §1):
#   - Runs STRICTLY on the Docker host — ZERO /var/run/docker.sock inside containers!
#   - Preserves container immutability, non-root Dual-UID (10001/10002),
#     cap_drop: [ALL], and no-new-privileges:true.
#
# Workflow:
#   1. Preflight checks: disk >= 500MB, compose config validation, ephemeral
#      `fdbased --migrate-check` against Direct DSN.
#   2. Mandatory real PostgreSQL 17 `pg_dump` snapshot into `/data/backups`
#      with SHA-256 verification (unless `--skip-backup` or `FDBASE_EXTERNAL_DB_BACKUP=true`).
#   3. Pull target image & verify OCI digest (if `--digest` / `FDBASE_IMAGE_DIGEST` set).
#   4. Execute `fdbased --migrate-only` in an ephemeral container with the new image
#      before touching live serving containers.
#   5. Atomically update env file & run `docker compose up -d --no-deps`
#      (standalone `fdbase` + `fdbase-agent-supervisor`, or node-by-node rolling
#      `fdbase-a` + `fdbase-a-supervisor` -> `fdbase-b` + `fdbase-b-supervisor` with `--ha`).
#   6. 60s `/api/v1/readyz` watchdog verifying HTTP 200, `version == target`,
#      `migrating != true`, and `X-FDBase-Boot-Id` rotation.
#   7. On any failure after cutover: automatically revert to previous image tag &
#      env file, restore `/api/v1/readyz`, and print full diagnostic logs.
#
# Usage:
#   ./deploy/compose/upgrade-docker.sh --version 0.4.0
#   ./deploy/compose/upgrade-docker.sh --version 0.4.0 --ha --compose-file deploy/compose/docker-compose.prod.yml
#   ./deploy/compose/upgrade-docker.sh --rollback 0.3.0
#   ./deploy/compose/upgrade-docker.sh --dry-run
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

DEFAULT_VERSION="0.10.0"
if [[ -f "${REPO_ROOT}/VERSION" ]]; then
  DEFAULT_VERSION="$(tr -d '[:space:]' < "${REPO_ROOT}/VERSION")"
fi

MODE="upgrade"
TARGET_VERSION=""
ROLLBACK_VERSION=""
COMPOSE_FILE=""
ENV_FILE=""
HA_MODE=false
WITH_WORKSPACE=false
RESTORE_BACKUP_FILE=""
DRY_RUN=false
SKIP_BACKUP=false
IMAGE_REPO="${FDBASE_IMAGE_REPO:-ghcr.io/fdbase/fdbase}"
IMAGE_VARIANT=""
EXPECTED_DIGEST="${FDBASE_IMAGE_DIGEST:-}"
MANIFEST_FILE="${FDBASE_MANIFEST_FILE:-}"
MANIFEST_SIG_FILE="${FDBASE_MANIFEST_SIG_FILE:-}"
MANIFEST_URL="${FDBASE_MANIFEST_URL:-https://fdbase.com/releases/manifest.json}"
MANIFEST_FALLBACK_URL="${FDBASE_MANIFEST_FALLBACK_URL:-https://github.com/fdbase/fdbase/releases/download/release-manifest/manifest.json}"
ROOT_KEY_OVERRIDE="${FDBASE_ROOT_KEY:-}"
VERIFY_MANIFEST_ONLY=false
READYZ_URL="${FDBASE_READYZ_URL:-}"
WATCHDOG_TIMEOUT="${FDBASE_UPGRADE_TIMEOUT:-60}"
MIN_DISK_MB=500
STANDALONE_SERVICE="fdbase"
HA_SERVICES=("fdbase-a" "fdbase-b")
WORKSPACE_SIDECAR_SERVICES=("workspace-calendar" "workspace-meetings" "workspace-projects" "workspace-hub-chat")

PREV_VERSION=""
PREV_IMAGE=""
ENV_BACKUP_FILE=""
LAST_BACKUP_FILE=""

usage() {
  cat <<'EOF'
FDBase Host-Side Docker Compose Atomic Upgrade & Rollback

Usage:
  upgrade-docker.sh [options]

Options:
  --version <ver>        Target version tag to upgrade to (e.g. 0.4.0 or 0.4.0-slim)
  --rollback <prev-ver>  Roll back to a specific previous version tag (skips --migrate-only)
  --restore <dump-path>  Stop serving containers, restore PG17 backup, run --reconcile-app-schemas & restart
  --compose-file <path>  Docker Compose file (default: deploy/compose/docker-compose.prod.yml)
  --env-file <path>      Optional .env / .env.prod file to atomically update & back up
  --ha                   Rolling upgrade node-by-node for --profile ha (fdbase-a -> fdbase-b)
  --with-workspace       Explicitly enable --profile workspace and recreate all 4 workspace-* sidecars
  --variant <full|slim>  Image variant suffix (auto-detected if omitted)
  --digest <sha256:...>  Pin expected OCI sha256 digest (cross-checked against signed manifest)
  --manifest <path>      Local signed manifest.json path (for air-gapped / deterministic verification)
  --sig <path>           Local detached manifest.json.sig path (defaults to <manifest>.sig)
  --manifest-url <url>   Signed manifest.json URL (default: https://fdbase.com/releases/manifest.json)
  --root-key <id=hex>    Override pinned Ed25519 root public key (defaults to compiled-in FDBase roots)
  --readyz-url <url>     Override /api/v1/readyz URL for standalone watchdog probe
  --timeout <seconds>    Watchdog timeout in seconds (default: 60)
  --skip-backup          Explicitly skip pre-upgrade pg_dump (NOT recommended; prints warning)
  --dry-run              Preview all preflight, backup, migration, upgrade, and watchdog steps
  -h, --help             Show this help message
EOF
}

log() {
  printf '[fdbase-upgrade] %s\n' "$*"
}

warn() {
  printf '[fdbase-upgrade] WARN: %s\n' "$*" >&2
}

die() {
  printf '[fdbase-upgrade] ERROR: %s\n' "$*" >&2
  exit 1
}

run_cmd() {
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

strip_version_tag() {
  local raw="$1"
  raw="${raw#v}"
  raw="${raw%-slim}"
  printf '%s' "$raw"
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version)
        [[ $# -ge 2 ]] || die "--version requires a value"
        MODE="upgrade"
        TARGET_VERSION="$2"
        shift 2
        ;;
      --rollback)
        [[ $# -ge 2 ]] || die "--rollback requires a previous version"
        MODE="rollback"
        ROLLBACK_VERSION="$2"
        TARGET_VERSION="$2"
        shift 2
        ;;
      --restore)
        [[ $# -ge 2 ]] || die "--restore requires a backup file path (inside /data/backups/... or host path)"
        MODE="restore"
        RESTORE_BACKUP_FILE="$2"
        shift 2
        ;;
      --compose-file)
        [[ $# -ge 2 ]] || die "--compose-file requires a path"
        COMPOSE_FILE="$2"
        shift 2
        ;;
      --env-file)
        [[ $# -ge 2 ]] || die "--env-file requires a path"
        ENV_FILE="$2"
        shift 2
        ;;
      --ha)
        HA_MODE=true
        shift
        ;;
      --with-workspace)
        WITH_WORKSPACE=true
        shift
        ;;
      --variant)
        [[ $# -ge 2 ]] || die "--variant requires full or slim"
        [[ "$2" == "full" || "$2" == "slim" ]] || die "--variant must be 'full' or 'slim'"
        IMAGE_VARIANT="$2"
        shift 2
        ;;
      --digest)
        [[ $# -ge 2 ]] || die "--digest requires a sha256:... value"
        EXPECTED_DIGEST="$2"
        shift 2
        ;;
      --manifest)
        [[ $# -ge 2 ]] || die "--manifest requires a file path"
        MANIFEST_FILE="$2"
        shift 2
        ;;
      --sig)
        [[ $# -ge 2 ]] || die "--sig requires a file path"
        MANIFEST_SIG_FILE="$2"
        shift 2
        ;;
      --manifest-url)
        [[ $# -ge 2 ]] || die "--manifest-url requires a URL"
        MANIFEST_URL="$2"
        shift 2
        ;;
      --root-key)
        [[ $# -ge 2 ]] || die "--root-key requires <id=hex>"
        ROOT_KEY_OVERRIDE="$2"
        shift 2
        ;;
      --verify-manifest-only)
        VERIFY_MANIFEST_ONLY=true
        shift
        ;;
      --readyz-url)
        [[ $# -ge 2 ]] || die "--readyz-url requires a URL"
        READYZ_URL="$2"
        shift 2
        ;;
      --timeout)
        [[ $# -ge 2 ]] || die "--timeout requires a positive integer"
        WATCHDOG_TIMEOUT="$2"
        shift 2
        ;;
      --skip-backup)
        SKIP_BACKUP=true
        shift
        ;;
      --dry-run)
        DRY_RUN=true
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown option: $1 (use --help for usage)"
        ;;
    esac
  done

  if [[ -z "$COMPOSE_FILE" ]]; then
    if [[ -f "${SCRIPT_DIR}/docker-compose.prod.yml" ]]; then
      COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.prod.yml"
    elif [[ -f "./docker-compose.prod.yml" ]]; then
      COMPOSE_FILE="./docker-compose.prod.yml"
    elif [[ -f "./docker-compose.yml" ]]; then
      COMPOSE_FILE="./docker-compose.yml"
    else
      die "Cannot locate docker-compose file; pass --compose-file <path>"
    fi
  fi
  [[ -f "$COMPOSE_FILE" ]] || die "Compose file not found: ${COMPOSE_FILE}"

  if [[ -z "$ENV_FILE" ]]; then
    local compose_dir
    compose_dir="$(cd "$(dirname "$COMPOSE_FILE")" && pwd)"
    if [[ -f "${compose_dir}/.env.prod" ]]; then
      ENV_FILE="${compose_dir}/.env.prod"
    elif [[ -f "./.env.prod" ]]; then
      ENV_FILE="./.env.prod"
    elif [[ -f "./.env" ]]; then
      ENV_FILE="./.env"
    fi
  elif [[ ! -f "$ENV_FILE" && "$DRY_RUN" == "false" ]]; then
    die "Env file not found: ${ENV_FILE}"
  fi

  if [[ -z "$TARGET_VERSION" ]]; then
    if [[ "$DRY_RUN" == "true" || "$MODE" == "restore" ]]; then
      TARGET_VERSION="$DEFAULT_VERSION"
    else
      die "Missing --version <ver> (or --rollback <prev-ver> / --restore <dump>). Use --help for usage."
    fi
  fi

  TARGET_VERSION="${TARGET_VERSION#v}"
  if [[ "$IMAGE_VARIANT" == "slim" && "$TARGET_VERSION" != *-slim ]]; then
    TARGET_TAG="${TARGET_VERSION}-slim"
  else
    TARGET_TAG="${TARGET_VERSION}"
  fi
  TARGET_SEMVER="$(strip_version_tag "$TARGET_TAG")"
  TARGET_IMAGE="${IMAGE_REPO}:${TARGET_TAG}"
}

build_compose_base_cmd() {
  COMPOSE_CMD=(docker compose -f "$COMPOSE_FILE")
  if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
    COMPOSE_CMD+=(--env-file "$ENV_FILE")
  fi
  if [[ "$HA_MODE" == "true" ]]; then
    COMPOSE_CMD+=(--profile ha)
  elif grep -qE 'profiles:\s*\[.*"standalone".*\]' "$COMPOSE_FILE" 2>/dev/null; then
    COMPOSE_CMD+=(--profile standalone)
  fi
  if [[ "$WITH_WORKSPACE" == "true" ]]; then
    COMPOSE_CMD+=(--profile workspace)
  fi
}

supervisor_service_for() {
  case "$1" in
    fdbase) printf 'fdbase-agent-supervisor' ;;
    fdbase-a) printf 'fdbase-a-supervisor' ;;
    fdbase-b) printf 'fdbase-b-supervisor' ;;
    *) printf '' ;;
  esac
}

plugin_supervisor_service_for() {
  case "$1" in
    fdbase) printf 'fdbase-plugin-supervisor' ;;
    fdbase-a) printf 'fdbase-a-plugin-supervisor' ;;
    fdbase-b) printf 'fdbase-b-plugin-supervisor' ;;
    *) printf '' ;;
  esac
}

compose_has_service() {
  local svc="$1"
  [[ -n "$svc" ]] && grep -qE "^[[:space:]]+${svc}:" "$COMPOSE_FILE" 2>/dev/null
}

recreate_supervisor_for() {
  local svc="$1"
  local ver="$2"
  local img="$3"
  local sup_svc plug_svc
  sup_svc="$(supervisor_service_for "$svc")"
  if compose_has_service "$sup_svc"; then
    log "Recreating paired agent supervisor ${sup_svc} -> ${img} (isolated agent network)"
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] FDBASE_VERSION=%s FDBASE_IMAGE=%s %s up -d --no-deps --force-recreate %s\n' \
        "$ver" "$img" "${COMPOSE_CMD[*]}" "$sup_svc"
    else
      FDBASE_VERSION="$ver" FDBASE_IMAGE="$img" \
        "${COMPOSE_CMD[@]}" up -d --no-deps --force-recreate "$sup_svc"
    fi
  fi

  plug_svc="$(plugin_supervisor_service_for "$svc")"
  if compose_has_service "$plug_svc"; then
    log "Recreating paired Tier-2 plugin supervisor ${plug_svc} -> ${img} (fdbase-internal network)"
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] FDBASE_VERSION=%s FDBASE_IMAGE=%s %s up -d --no-deps --force-recreate %s\n' \
        "$ver" "$img" "${COMPOSE_CMD[*]}" "$plug_svc"
    else
      FDBASE_VERSION="$ver" FDBASE_IMAGE="$img" \
        "${COMPOSE_CMD[@]}" up -d --no-deps --force-recreate "$plug_svc"
    fi
  fi
}

poll_supervisor_for() {
  local svc="$1"
  local sup_svc plug_svc
  sup_svc="$(supervisor_service_for "$svc")"
  if compose_has_service "$sup_svc"; then
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] watchdog: verify paired agent supervisor %s socket is active (timeout=%ss)\n' \
        "$sup_svc" "$WATCHDOG_TIMEOUT"
    else
      log "Watchdog verifying paired agent supervisor ${sup_svc} (timeout=${WATCHDOG_TIMEOUT}s)..."
      local deadline=$(( $(date +%s) + WATCHDOG_TIMEOUT ))
      local ok=false
      while (( $(date +%s) <= deadline )); do
        if "${COMPOSE_CMD[@]}" exec -T "$sup_svc" sh -c 'test -S "${FDBASE_AGENT_SUPERVISOR_SOCKET:-/run/fdbase-agent/agent-supervisor.sock}" || test -S /data/runtime/supervisor/agent-supervisor.sock' >/dev/null 2>&1; then
          log "Supervisor watchdog PASSED for ${sup_svc}"
          ok=true
          break
        fi
        sleep 2
      done
      if [[ "$ok" != "true" ]]; then
        warn "Supervisor watchdog TIMEOUT (${WATCHDOG_TIMEOUT}s) for ${sup_svc}"
        return 1
      fi
    fi
  fi

  plug_svc="$(plugin_supervisor_service_for "$svc")"
  if compose_has_service "$plug_svc"; then
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] watchdog: verify paired plugin supervisor %s socket is active (timeout=%ss)\n' \
        "$plug_svc" "$WATCHDOG_TIMEOUT"
    else
      log "Watchdog verifying paired plugin supervisor ${plug_svc} (timeout=${WATCHDOG_TIMEOUT}s)..."
      local p_deadline=$(( $(date +%s) + WATCHDOG_TIMEOUT ))
      local p_ok=false
      while (( $(date +%s) <= p_deadline )); do
        if "${COMPOSE_CMD[@]}" exec -T "$plug_svc" sh -c 'test -S "${FDBASE_PLUGIN_SUPERVISOR_SOCKET:-/run/fdbase-plugin/plugin-supervisor.sock}" || test -S /data/runtime/supervisor/plugin-supervisor.sock' >/dev/null 2>&1; then
          log "Plugin supervisor watchdog PASSED for ${plug_svc}"
          p_ok=true
          break
        fi
        sleep 2
      done
      if [[ "$p_ok" != "true" ]]; then
        warn "Plugin supervisor watchdog TIMEOUT (${WATCHDOG_TIMEOUT}s) for ${plug_svc}"
        return 1
      fi
    fi
  fi
  return 0
}

recreate_active_workspace_sidecars() {
  local active_ws=()
  local ws_svc
  for ws_svc in "${WORKSPACE_SIDECAR_SERVICES[@]}"; do
    compose_has_service "$ws_svc" || continue
    if [[ "$WITH_WORKSPACE" == "true" ]]; then
      active_ws+=("$ws_svc")
    elif [[ "$DRY_RUN" == "false" ]]; then
      local cid
      cid="$(docker compose -f "$COMPOSE_FILE" ${ENV_FILE:+--env-file "$ENV_FILE"} --profile workspace ps -q "$ws_svc" 2>/dev/null | head -n 1 || true)"
      if [[ -n "$cid" ]]; then
        active_ws+=("$ws_svc")
      fi
    fi
  done

  if [[ ${#active_ws[@]} -eq 0 ]]; then
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] check active workspace-* sidecars (%s) and recreate if enabled\n' "${WORKSPACE_SIDECAR_SERVICES[*]}"
    fi
    return 0
  fi

  log "Recreating enabled workspace-suite sidecars (${active_ws[*]}) to re-bind ext/wire v2 sessions..."
  local ws_cmd=("${COMPOSE_CMD[@]}")
  if [[ "$WITH_WORKSPACE" != "true" ]]; then
    ws_cmd+=(--profile workspace)
  fi
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] %s up -d --no-deps --force-recreate %s\n' "${ws_cmd[*]}" "${active_ws[*]}"
    return 0
  fi
  "${ws_cmd[@]}" up -d --no-deps --force-recreate "${active_ws[@]}"
}

read_env_var() {
  local key="$1"
  local fallback="${2:-}"
  if [[ -n "${!key:-}" ]]; then
    printf '%s' "${!key}"
    return 0
  fi
  if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
    local val
    val="$(awk -F= -v k="$key" '$0 ~ "^[[:space:]]*" k "=" {sub(/^[^=]*=/, ""); gsub(/^[[:space:]"\x27]+|[[:space:]"\x27]+$/, ""); print; exit}' "$ENV_FILE")"
    if [[ -n "$val" ]]; then
      printf '%s' "$val"
      return 0
    fi
  fi
  printf '%s' "$fallback"
}

check_disk_space() {
  local check_path
  check_path="$(cd "$(dirname "$COMPOSE_FILE")" && pwd)"
  local avail_mb
  avail_mb="$(df -Pm "$check_path" | awk 'NR==2 {print $4}')"
  if [[ -z "$avail_mb" || ! "$avail_mb" =~ ^[0-9]+$ ]]; then
    warn "Unable to determine free disk space at ${check_path}"
    return 0
  fi
  log "Disk space check (${check_path}): ${avail_mb} MB available (minimum required: ${MIN_DISK_MB} MB)"
  if (( avail_mb < MIN_DISK_MB )); then
    if [[ "$DRY_RUN" == "true" ]]; then
      warn "[dry-run] Available disk ${avail_mb} MB < ${MIN_DISK_MB} MB threshold"
    else
      die "Insufficient disk space (${avail_mb} MB < ${MIN_DISK_MB} MB) — aborting to protect PostgreSQL WAL & backups."
    fi
  fi
}

preflight_checks() {
  log "Phase 1/6: Preflight checks (mode=${MODE}, target=${TARGET_IMAGE}, ha=${HA_MODE}, dry_run=${DRY_RUN})"

  if [[ "$DRY_RUN" == "false" ]]; then
    command -v docker >/dev/null 2>&1 || die "docker CLI is required on the host"
    command -v curl >/dev/null 2>&1 || die "curl is required on the host"
  fi

  check_disk_space
  build_compose_base_cmd

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] %s config -q\n' "${COMPOSE_CMD[*]}"
  else
    "${COMPOSE_CMD[@]}" config -q || die "docker compose config validation failed for ${COMPOSE_FILE}"
  fi

  # Detect currently running service image/version for automatic rollback safety.
  local probe_svc="$STANDALONE_SERVICE"
  if [[ "$HA_MODE" == "true" ]]; then
    probe_svc="${HA_SERVICES[0]}"
  fi

  PREV_VERSION="$(read_env_var FDBASE_VERSION "$DEFAULT_VERSION")"
  PREV_IMAGE="${IMAGE_REPO}:${PREV_VERSION}"
  if [[ "$DRY_RUN" == "false" ]]; then
    local cid running_img
    cid="$("${COMPOSE_CMD[@]}" ps -q "$probe_svc" 2>/dev/null | head -n 1 || true)"
    if [[ -n "$cid" ]]; then
      running_img="$(docker inspect --format='{{.Config.Image}}' "$cid" 2>/dev/null || true)"
      if [[ -n "$running_img" ]]; then
        PREV_IMAGE="$running_img"
        if [[ "$running_img" == *:* ]]; then
          PREV_VERSION="${running_img##*:}"
        fi
      fi
    fi
  fi
  log "Recorded previous state for rollback: version=${PREV_VERSION} image=${PREV_IMAGE}"

  # Read-only DB migration preflight inside an ephemeral container (zero host PG client required).
  if [[ "$MODE" == "upgrade" ]]; then
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] %s run --rm --no-deps --entrypoint /usr/local/bin/fdbased %s --migrate-check\n' \
        "${COMPOSE_CMD[*]}" "$probe_svc"
    else
      log "Running read-only schema preflight (fdbased --migrate-check)..."
      "${COMPOSE_CMD[@]}" run --rm --no-deps --entrypoint /usr/local/bin/fdbased "$probe_svc" --migrate-check \
        || die "Pre-upgrade --migrate-check failed! Fix database prerequisites before upgrading."
    fi
  fi
}

backup_database() {
  local external_backup
  external_backup="$(read_env_var FDBASE_EXTERNAL_DB_BACKUP "false")"
  local ts
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  local dump_name="pre-${MODE}-v${TARGET_SEMVER}-${ts}.dump"
  local dump_path="/data/backups/${dump_name}"
  LAST_BACKUP_FILE="$dump_path"

  if [[ "$SKIP_BACKUP" == "true" ]]; then
    warn "======================================================================"
    warn "  --skip-backup SPECIFIED: SKIPPING PRE-UPGRADE PG17 pg_dump!"
    warn "  Ensure you have a verified external backup before continuing."
    warn "======================================================================"
    return 0
  fi

  local external_backup_lc
  external_backup_lc="$(printf '%s' "$external_backup" | tr '[:upper:]' '[:lower:]')"
  if [[ "$external_backup_lc" == "true" || "$external_backup_lc" == "1" ]]; then
    log "Phase 2/6: FDBASE_EXTERNAL_DB_BACKUP=true — external PITR backup management acknowledged (skipping local pg_dump)."
    return 0
  fi

  log "Phase 2/6: Taking verified PG17 pg_dump snapshot -> ${dump_path}"
  local probe_svc="$STANDALONE_SERVICE"
  if [[ "$HA_MODE" == "true" ]]; then
    probe_svc="${HA_SERVICES[0]}"
  fi

  local dump_script
  dump_script="set -eu; \
    DSN=\"\${FDBASE_DATABASE_DIRECT_URL:-\${FDBASE_DATABASE_URL:-}}\"; \
    test -n \"\$DSN\"; \
    mkdir -p /data/backups; \
    pg_dump --format=custom --no-owner --no-privileges --file=\"${dump_path}\" \"\$DSN\"; \
    test -s \"${dump_path}\"; \
    sha256sum \"${dump_path}\" > \"${dump_path}.sha256\"; \
    chmod 0640 \"${dump_path}\" \"${dump_path}.sha256\""

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] %s run --rm --no-deps --entrypoint /bin/sh %s -c "<pg_dump --format=custom -> %s + sha256sum>"\n' \
      "${COMPOSE_CMD[*]}" "$probe_svc" "$dump_path"
  else
    "${COMPOSE_CMD[@]}" run --rm --no-deps --entrypoint /bin/sh "$probe_svc" -c "$dump_script" \
      || die "Real PG17 pg_dump failed! Upgrade aborted with live containers untouched."
    log "PG17 backup verified at ${dump_path} (+ .sha256)"
  fi
}

# Fail-closed two-tier Ed25519 verification of manifest.json + manifest.json.sig against
# pinned FDBase Root keys, returning the signed OCI image digest for (target_semver, variant).
verify_manifest_and_extract_digest() {
  local manifest_path="$1"
  local sig_path="$2"
  local target_ver="$3"
  local variant="$4"

  [[ -f "$manifest_path" ]] || die "Signed manifest file missing: ${manifest_path}"
  [[ -f "$sig_path" ]] || die "Manifest Ed25519 signature missing (fail-closed): ${sig_path}"

  local default_roots="fdbase-root-2026-primary=3f3ca1221b09df4f3fff51bc1aeee9de6e1c2ba4ac955f0571778e15fc43adc4,fdbase-root-2026-backup=7c7875767cc310245dfc9188404cdbae62d8e2594bc021626d27c51a4f2d9812"
  local roots_spec="${ROOT_KEY_OVERRIDE:-$default_roots}"

  if command -v node >/dev/null 2>&1; then
    node - "$manifest_path" "$sig_path" "$roots_spec" "$target_ver" "$variant" <<'NODE'
const crypto = require("node:crypto");
const fs = require("node:fs");
const [mPath, sPath, rootsSpec, targetVer, variant] = process.argv.slice(2);
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const decodeKeyOrSig = (raw, len) => {
  const s = String(raw || "").trim();
  if (/^[0-9a-fA-F]+$/.test(s) && s.length === len * 2) return Buffer.from(s, "hex");
  const b = Buffer.from(s, "base64");
  if (b.length === len) return b;
  throw new Error(`expected ${len}-byte hex or base64`);
};
const fmtRFC3339 = (raw) => {
  const d = new Date(String(raw || ""));
  if (Number.isNaN(d.getTime())) throw new Error(`invalid timestamp: ${raw}`);
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
};
const roots = new Map();
for (const entry of rootsSpec.split(",")) {
  const t = entry.trim();
  if (!t) continue;
  const eq = t.indexOf("=");
  if (eq <= 0) throw new Error(`invalid root key spec: ${t}`);
  roots.set(t.slice(0, eq).trim(), decodeKeyOrSig(t.slice(eq + 1), 32));
}
const mBytes = fs.readFileSync(mPath);
const env = JSON.parse(fs.readFileSync(sPath, "utf8"));
if (!env || typeof env !== "object" || !env.key_cert) throw new Error("missing key_cert");
if (!env.key_id || env.key_id !== env.key_cert.key_id) throw new Error("key_id mismatch");
const rootId = String(env.key_cert.root_key_id || "").trim();
const rootRaw = roots.get(rootId);
if (!rootRaw) throw new Error(`untrusted root_key_id: ${rootId}`);
const relPubRaw = decodeKeyOrSig(env.key_cert.public_key, 32);
const rootSigRaw = decodeKeyOrSig(env.key_cert.root_signature, 64);
const certPayload = Buffer.from(JSON.stringify({
  domain: "fdbase-release-key-cert-v1",
  key_id: String(env.key_cert.key_id).trim(),
  public_key: relPubRaw.toString("hex"),
  not_before: fmtRFC3339(env.key_cert.not_before),
  not_after: fmtRFC3339(env.key_cert.not_after),
  root_key_id: rootId,
}), "utf8");
const rootPub = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, rootRaw]), format: "der", type: "spki" });
if (!crypto.verify(null, certPayload, rootPub, rootSigRaw)) throw new Error("key_cert root_signature verification failed");
const now = Date.now();
const nb = Date.parse(env.key_cert.not_before);
const na = Date.parse(env.key_cert.not_after);
if (Number.isNaN(nb) || Number.isNaN(na) || na < nb || now < nb || now > na) throw new Error("key_cert expired or not yet valid");
const relPub = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, relPubRaw]), format: "der", type: "spki" });
if (!crypto.verify(null, mBytes, relPub, decodeKeyOrSig(env.signature, 64))) throw new Error("manifest Ed25519 signature verification failed");
const manifest = JSON.parse(mBytes.toString("utf8"));
if (manifest.schema_version !== 1) throw new Error(`unsupported schema_version: ${manifest.schema_version}`);
if (manifest.signing_key_id && manifest.signing_key_id !== env.key_id) throw new Error("signing_key_id mismatch");
if (Array.isArray(manifest.revoked_key_ids) && (manifest.revoked_key_ids.includes(env.key_id) || manifest.revoked_key_ids.includes(rootId))) {
  throw new Error("signing key is revoked");
}
const exp = Date.parse(manifest.expires_at);
if (Number.isNaN(exp) || exp <= now) throw new Error(`manifest expired at ${manifest.expires_at}`);
const rel = manifest.releases && manifest.releases[targetVer];
if (!rel) throw new Error(`release ${targetVer} not found in verified manifest`);
if (rel.yanked) throw new Error(`release ${targetVer} is yanked: ${rel.yank_reason || "yanked"}`);
const dockerArt = rel.artifacts && rel.artifacts.docker && rel.artifacts.docker[variant];
const digest = dockerArt && String(dockerArt.digest || "").trim();
if (!digest || !digest.startsWith("sha256:")) throw new Error(`verified manifest missing sha256 docker digest for ${targetVer} (${variant})`);
process.stdout.write(digest);
NODE
    return $?
  fi

  if command -v python3 >/dev/null 2>&1 && command -v openssl >/dev/null 2>&1; then
    python3 - "$manifest_path" "$sig_path" "$roots_spec" "$target_ver" "$variant" <<'PY'
import base64, datetime, json, os, subprocess, sys, tempfile
m_path, s_path, roots_spec, target_ver, variant = sys.argv[1:6]
SPKI_PREFIX = bytes.fromhex("302a300506032b6570032100")

def decode_key_or_sig(raw, expected):
    s = str(raw or "").strip()
    if len(s) == expected * 2:
        try:
            return bytes.fromhex(s)
        except ValueError:
            pass
    b = base64.b64decode(s)
    if len(b) != expected:
        raise ValueError(f"expected {expected} bytes")
    return b

def parse_utc(raw):
    return datetime.datetime.fromisoformat(str(raw).replace("Z", "+00:00")).astimezone(datetime.timezone.utc)

def fmt_rfc3339(raw):
    return parse_utc(raw).strftime("%Y-%m-%dT%H:%M:%SZ")

def verify_ed25519(pub_raw, msg_bytes, sig_bytes):
    with tempfile.TemporaryDirectory() as td:
        pub_p, msg_p, sig_p = os.path.join(td, "p.der"), os.path.join(td, "m.bin"), os.path.join(td, "s.bin")
        open(pub_p, "wb").write(SPKI_PREFIX + pub_raw)
        open(msg_p, "wb").write(msg_bytes)
        open(sig_p, "wb").write(sig_bytes)
        r = subprocess.run(
            ["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-keyform", "DER", "-inkey", pub_p, "-sigfile", sig_p, "-in", msg_p],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE
        )
        if r.returncode != 0:
            raise SystemExit(f"openssl ed25519 verify failed: {r.stderr.decode(errors='replace')}")

roots = {}
for item in roots_spec.split(","):
    item = item.strip()
    if not item:
        continue
    rid, rkey = item.split("=", 1)
    roots[rid.strip()] = decode_key_or_sig(rkey, 32)

m_bytes = open(m_path, "rb").read()
env = json.loads(open(s_path, "r", encoding="utf-8").read())
cert = env.get("key_cert")
if not cert or env.get("key_id") != cert.get("key_id"):
    raise SystemExit("missing key_cert or key_id mismatch")
root_id = str(cert.get("root_key_id", "")).strip()
if root_id not in roots:
    raise SystemExit(f"untrusted root_key_id: {root_id}")
rel_pub = decode_key_or_sig(cert["public_key"], 32)
cert_payload = json.dumps({
    "domain": "fdbase-release-key-cert-v1",
    "key_id": str(cert["key_id"]).strip(),
    "public_key": rel_pub.hex(),
    "not_before": fmt_rfc3339(cert["not_before"]),
    "not_after": fmt_rfc3339(cert["not_after"]),
    "root_key_id": root_id,
}, separators=(",", ":")).encode("utf-8")
verify_ed25519(roots[root_id], cert_payload, decode_key_or_sig(cert["root_signature"], 64))
now = datetime.datetime.now(datetime.timezone.utc)
nb, na = parse_utc(cert["not_before"]), parse_utc(cert["not_after"])
if na < nb or now < nb or now > na:
    raise SystemExit("key_cert expired or not yet valid")
verify_ed25519(rel_pub, m_bytes, decode_key_or_sig(env["signature"], 64))
manifest = json.loads(m_bytes.decode("utf-8"))
if manifest.get("schema_version") != 1:
    raise SystemExit("unsupported schema_version")
if manifest.get("signing_key_id") and manifest["signing_key_id"] != env["key_id"]:
    raise SystemExit("signing_key_id mismatch")
revoked = set(manifest.get("revoked_key_ids") or [])
if env["key_id"] in revoked or root_id in revoked:
    raise SystemExit("signing key revoked")
if parse_utc(manifest["expires_at"]) <= now:
    raise SystemExit("manifest expired")
rel = (manifest.get("releases") or {}).get(target_ver)
if not rel:
    raise SystemExit(f"release {target_ver} not found in verified manifest")
if rel.get("yanked"):
    raise SystemExit(f"release {target_ver} is yanked")
digest = str(((rel.get("artifacts") or {}).get("docker") or {}).get(variant, {}).get("digest") or "").strip()
if not digest.startswith("sha256:"):
    raise SystemExit(f"verified manifest missing sha256 docker digest for {target_ver} ({variant})")
sys.stdout.write(digest)
PY
    return $?
  fi

  die "Ed25519 manifest verification requires 'node' or 'python3'+'openssl' (fail-closed)"
}

resolve_verified_digest() {
  local eff_variant="full"
  if [[ "$IMAGE_VARIANT" == "slim" || "$TARGET_TAG" == *-slim ]]; then
    eff_variant="slim"
  fi

  local m_file="$MANIFEST_FILE"
  local s_file="$MANIFEST_SIG_FILE"
  local tmpdir=""
  if [[ -n "$m_file" ]]; then
    [[ -n "$s_file" ]] || s_file="${m_file}.sig"
  else
    tmpdir="$(mktemp -d)"
    trap 'rm -rf "$tmpdir"' RETURN
    m_file="${tmpdir}/manifest.json"
    s_file="${tmpdir}/manifest.json.sig"
    local fetched=false
    for url in "$MANIFEST_URL" "$MANIFEST_FALLBACK_URL"; do
      [[ -n "$url" ]] || continue
      if curl -fsSL --max-time 15 "$url" -o "$m_file" && curl -fsSL --max-time 15 "${url}.sig" -o "$s_file"; then
        fetched=true
        break
      fi
    done
    if [[ "$fetched" != "true" ]]; then
      die "Failed to fetch signed release manifest + .sig from ${MANIFEST_URL} (fail-closed)"
    fi
  fi

  local signed_digest
  signed_digest="$(verify_manifest_and_extract_digest "$m_file" "$s_file" "$TARGET_SEMVER" "$eff_variant")" \
    || die "Ed25519 manifest signature verification FAILED for v${TARGET_SEMVER} (${eff_variant})"

  if [[ -n "$EXPECTED_DIGEST" && "$EXPECTED_DIGEST" != "$signed_digest" ]]; then
    die "Digest mismatch: --digest (${EXPECTED_DIGEST}) != Ed25519-signed manifest digest (${signed_digest})"
  fi
  EXPECTED_DIGEST="$signed_digest"
  log "Verified Ed25519 manifest & pinned OCI digest for v${TARGET_SEMVER} (${eff_variant}): ${EXPECTED_DIGEST}"
}

pull_and_verify_image() {
  log "Phase 3/6: Verifying Ed25519 release manifest & pulling target image ${TARGET_IMAGE}"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] fetch & verify Ed25519 Root->KeyCert->Release signature on manifest.json + manifest.json.sig\n'
    printf '[dry-run] extract signed OCI sha256 digest for %s and fail-closed verify RepoDigests\n' "$TARGET_IMAGE"
    run_cmd docker pull "$TARGET_IMAGE"
    return 0
  fi

  resolve_verified_digest
  [[ -n "$EXPECTED_DIGEST" ]] || die "Fail-closed: expected OCI digest could not be verified from signed manifest"

  run_cmd docker pull "$TARGET_IMAGE"
  local repo_digests
  repo_digests="$(docker image inspect --format='{{json .RepoDigests}}' "$TARGET_IMAGE" 2>/dev/null || true)"
  if [[ "$repo_digests" != *"$EXPECTED_DIGEST"* ]]; then
    die "Digest verification FAILED (fail-closed): image ${TARGET_IMAGE} digests=${repo_digests}, expected=${EXPECTED_DIGEST}"
  fi
  log "Verified OCI image digest: ${EXPECTED_DIGEST}"
}

run_migrations() {
  if [[ "$MODE" == "rollback" ]]; then
    log "Phase 4/6: Rollback mode — skipping forward --migrate-only (Expand-and-Contract startup guard will verify schema compatibility)."
    return 0
  fi

  log "Phase 4/6: Running schema migrations (fdbased --migrate-only) with ${TARGET_IMAGE}"
  local probe_svc="$STANDALONE_SERVICE"
  if [[ "$HA_MODE" == "true" ]]; then
    probe_svc="${HA_SERVICES[0]}"
  fi

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] FDBASE_VERSION=%s FDBASE_IMAGE=%s %s run --rm --no-deps --entrypoint /usr/local/bin/fdbased %s --migrate-only (plus --reconcile-app-schemas if supported)\n' \
      "$TARGET_TAG" "$TARGET_IMAGE" "${COMPOSE_CMD[*]}" "$probe_svc"
  else
    FDBASE_VERSION="$TARGET_TAG" FDBASE_IMAGE="$TARGET_IMAGE" \
      "${COMPOSE_CMD[@]}" run --rm --no-deps --entrypoint /bin/sh "$probe_svc" -ec \
      '/usr/local/bin/fdbased --migrate-only; if /usr/local/bin/fdbased --help 2>&1 | grep -q -- "--reconcile-app-schemas"; then /usr/local/bin/fdbased --reconcile-app-schemas; fi' \
      || die "Database migration (--migrate-only / --reconcile-app-schemas) failed! Live containers remain on ${PREV_IMAGE}. Backup: ${LAST_BACKUP_FILE}"
    log "Schema migrations & external app-schema grant reconciliation completed cleanly."
  fi
}

restore_database() {
  local dump_path="$RESTORE_BACKUP_FILE"
  [[ -n "$dump_path" ]] || die "--restore requires a backup path (e.g. /data/backups/pre-upgrade-v0.10.0.dump)"
  build_compose_base_cmd

  local probe_svc="$STANDALONE_SERVICE"
  if [[ "$HA_MODE" == "true" ]]; then
    probe_svc="${HA_SERVICES[0]}"
  fi

  log "Restoring PostgreSQL 17 backup ${dump_path} and reconciling external app-schema grants (--reconcile-app-schemas)..."
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] stop active fdbase control-plane & supervisor services\n'
    printf '[dry-run] %s run --rm --no-deps --entrypoint /bin/sh %s -ec "pg_restore --clean --if-exists --no-owner --no-privileges -d \"\$FDBASE_DATABASE_DIRECT_URL\" %s && /usr/local/bin/fdbased --reconcile-app-schemas"\n' \
      "${COMPOSE_CMD[*]}" "$probe_svc" "$dump_path"
    printf '[dry-run] restart control-plane, paired agent/plugin supervisors, and active workspace-* sidecars\n'
    return 0
  fi

  if [[ "$HA_MODE" == "true" ]]; then
    "${COMPOSE_CMD[@]}" stop "${HA_SERVICES[@]}" fdbase-a-supervisor fdbase-a-plugin-supervisor fdbase-b-supervisor fdbase-b-plugin-supervisor || true
  else
    "${COMPOSE_CMD[@]}" stop "$STANDALONE_SERVICE" fdbase-agent-supervisor fdbase-plugin-supervisor || true
  fi

  "${COMPOSE_CMD[@]}" run --rm --no-deps --entrypoint /bin/sh "$probe_svc" -ec "
    set -eu
    DSN=\"\${FDBASE_DATABASE_DIRECT_URL:-\${FDBASE_DATABASE_URL:-}}\"
    test -n \"\$DSN\"
    test -f '${dump_path}'
    if [ -f '${dump_path}.sha256' ]; then
      sha256sum -c '${dump_path}.sha256'
    fi
    case '${dump_path}' in
      *.sql) psql -v ON_ERROR_STOP=1 \"\$DSN\" -f '${dump_path}' ;;
      *) pg_restore --clean --if-exists --no-owner --no-privileges -d \"\$DSN\" '${dump_path}' ;;
    esac
    if /usr/local/bin/fdbased --help 2>&1 | grep -q -- '--reconcile-app-schemas'; then
      /usr/local/bin/fdbased --reconcile-app-schemas
    fi
  " || die "Database restore or --reconcile-app-schemas failed for ${dump_path}"

  if [[ "$HA_MODE" == "true" ]]; then
    for svc in "${HA_SERVICES[@]}"; do
      "${COMPOSE_CMD[@]}" up -d --no-deps "$svc"
      recreate_supervisor_for "$svc" "$PREV_VERSION" "$PREV_IMAGE"
      poll_supervisor_for "$svc"
    done
  else
    "${COMPOSE_CMD[@]}" up -d --no-deps "$STANDALONE_SERVICE"
    recreate_supervisor_for "$STANDALONE_SERVICE" "$PREV_VERSION" "$PREV_IMAGE"
    poll_supervisor_for "$STANDALONE_SERVICE"
  fi
  recreate_active_workspace_sidecars
  log "Restore and external app-schema grant reconciliation completed cleanly."
}

atomic_update_env_file() {
  local new_ver="$1"
  [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]] || return 0

  if [[ -z "$ENV_BACKUP_FILE" ]]; then
    ENV_BACKUP_FILE="${ENV_FILE}.bak.$(date -u +%Y%m%dT%H%M%SZ)"
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] cp -p %s %s\n' "$ENV_FILE" "$ENV_BACKUP_FILE"
    else
      cp -p "$ENV_FILE" "$ENV_BACKUP_FILE"
      log "Backed up env file -> ${ENV_BACKUP_FILE}"
    fi
  fi

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] atomically set FDBASE_VERSION=%s in %s (tmp + mv)\n' "$new_ver" "$ENV_FILE"
    return 0
  fi

  local tmp_env="${ENV_FILE}.tmp.$$"
  if grep -qE '^[[:space:]]*FDBASE_VERSION=' "$ENV_FILE"; then
    awk -v v="$new_ver" '
      /^[[:space:]]*FDBASE_VERSION=/ { print "FDBASE_VERSION=" v; next }
      { print }
    ' "$ENV_FILE" > "$tmp_env"
  else
    cat "$ENV_FILE" > "$tmp_env"
    printf '\nFDBASE_VERSION=%s\n' "$new_ver" >> "$tmp_env"
  fi
  chmod --reference="$ENV_FILE" "$tmp_env" 2>/dev/null || chmod 0600 "$tmp_env"
  mv -f "$tmp_env" "$ENV_FILE"
}

restore_env_file() {
  if [[ -n "$ENV_BACKUP_FILE" && -f "$ENV_BACKUP_FILE" && -n "$ENV_FILE" ]]; then
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] mv -f %s %s\n' "$ENV_BACKUP_FILE" "$ENV_FILE"
    else
      mv -f "$ENV_BACKUP_FILE" "$ENV_FILE"
      log "Restored original env file ${ENV_FILE}"
    fi
  fi
}

poll_readyz_service() {
  local svc="$1"
  local expected_ver="$2"
  local prev_boot_id="${3:-}"
  local deadline=$(( $(date +%s) + WATCHDOG_TIMEOUT ))

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] watchdog: poll %s /api/v1/readyz up to %ss for HTTP 200 & version==%s\n' \
      "$svc" "$WATCHDOG_TIMEOUT" "$expected_ver"
    return 0
  fi

  log "Watchdog polling ${svc} /api/v1/readyz (timeout=${WATCHDOG_TIMEOUT}s, expected version=${expected_ver})..."
  local last_err="no response yet"
  while (( $(date +%s) <= deadline )); do
    local raw_resp=""
    if [[ "$HA_MODE" == "false" && -n "$READYZ_URL" ]]; then
      raw_resp="$(curl -sS -i --max-time 4 "$READYZ_URL" 2>&1 || true)"
    else
      raw_resp="$("${COMPOSE_CMD[@]}" exec -T "$svc" curl -sS -i --max-time 4 http://127.0.0.1:8080/api/v1/readyz 2>&1 || true)"
    fi

    if [[ "$raw_resp" == *"HTTP/"*" 200 "* ]]; then
      local boot_id body
      boot_id="$(printf '%s\n' "$raw_resp" | awk 'BEGIN{IGNORECASE=1} /^x-fdbase-boot-id:/ {gsub(/\r/, ""); print $2; exit}')"
      body="$(printf '%s\n' "$raw_resp" | awk 'BEGIN{body=0} /^\r?$/{body=1; next} body{print}')"

      if [[ "$body" == *'"migrating":true'* || "$body" == *'"migrating": true'* ]]; then
        last_err="service still migrating"
      elif [[ -n "$prev_boot_id" && -n "$boot_id" && "$boot_id" == "$prev_boot_id" ]]; then
        last_err="boot_id unchanged (${boot_id}); waiting for new process"
      elif [[ "$body" == *"\"version\":\"${expected_ver}\""* || "$body" == *"\"version\": \"${expected_ver}\""* || "$body" == *"\"version\":\"v${expected_ver}\""* || "$body" == *"\"version\": \"v${expected_ver}\""* ]]; then
        log "Watchdog PASSED for ${svc}: HTTP 200, version=${expected_ver}${boot_id:+, boot_id=${boot_id}}"
        return 0
      else
        # Fallback: verify via /api/v1/health or /api/v1/system/info if readyz omits version field
        local ver_body
        ver_body="$("${COMPOSE_CMD[@]}" exec -T "$svc" curl -sS --max-time 4 http://127.0.0.1:8080/api/v1/health 2>/dev/null || true)"
        if [[ "$ver_body" == *"\"${expected_ver}\""* || "$ver_body" == *"\"v${expected_ver}\""* ]]; then
          log "Watchdog PASSED for ${svc}: readyz=200 & health version=${expected_ver}${boot_id:+, boot_id=${boot_id}}"
          return 0
        fi
        last_err="readyz 200 OK but version != ${expected_ver} (body=${body})"
      fi
    else
      last_err="readyz non-200 or unreachable"
    fi
    sleep 2
  done

  warn "Watchdog TIMEOUT (${WATCHDOG_TIMEOUT}s) for ${svc}: ${last_err}"
  return 1
}

capture_boot_id() {
  local svc="$1"
  if [[ "$DRY_RUN" == "true" ]]; then
    return 0
  fi
  "${COMPOSE_CMD[@]}" exec -T "$svc" curl -sS -I --max-time 3 http://127.0.0.1:8080/api/v1/readyz 2>/dev/null \
    | awk 'BEGIN{IGNORECASE=1} /^x-fdbase-boot-id:/ {gsub(/\r/, ""); print $2; exit}' || true
}

auto_rollback() {
  local failed_svc="$1"
  warn "======================================================================"
  warn "  UPGRADE FAILED ON ${failed_svc} — INITIATING AUTOMATIC ROLLBACK!"
  warn "  Reverting to previous image: ${PREV_IMAGE} (version=${PREV_VERSION})"
  warn "======================================================================"

  if [[ "$DRY_RUN" == "false" ]]; then
    warn "--- Recent logs from failed service (${failed_svc}) ---"
    "${COMPOSE_CMD[@]}" logs --tail=60 "$failed_svc" >&2 || true
    local failed_sup failed_plug_sup
    failed_sup="$(supervisor_service_for "$failed_svc")"
    if compose_has_service "$failed_sup"; then
      warn "--- Recent logs from paired agent supervisor (${failed_sup}) ---"
      "${COMPOSE_CMD[@]}" logs --tail=30 "$failed_sup" >&2 || true
    fi
    failed_plug_sup="$(plugin_supervisor_service_for "$failed_svc")"
    if compose_has_service "$failed_plug_sup"; then
      warn "--- Recent logs from paired plugin supervisor (${failed_plug_sup}) ---"
      "${COMPOSE_CMD[@]}" logs --tail=30 "$failed_plug_sup" >&2 || true
    fi
  fi

  restore_env_file

  local prev_semver
  prev_semver="$(strip_version_tag "$PREV_VERSION")"

  if [[ "$HA_MODE" == "true" ]]; then
    for svc in "${HA_SERVICES[@]}"; do
      if [[ "$DRY_RUN" == "true" ]]; then
        printf '[dry-run] FDBASE_VERSION=%s FDBASE_IMAGE=%s %s up -d --no-deps %s\n' \
          "$PREV_VERSION" "$PREV_IMAGE" "${COMPOSE_CMD[*]}" "$svc"
      else
        FDBASE_VERSION="$PREV_VERSION" FDBASE_IMAGE="$PREV_IMAGE" \
          "${COMPOSE_CMD[@]}" up -d --no-deps "$svc" || true
      fi
      recreate_supervisor_for "$svc" "$PREV_VERSION" "$PREV_IMAGE" || true
    done
    poll_readyz_service "${HA_SERVICES[0]}" "$prev_semver" "" || warn "Rollback health check did not reach 200 on ${HA_SERVICES[0]}"
    poll_supervisor_for "${HA_SERVICES[0]}" || warn "Rollback supervisor check failed on ${HA_SERVICES[0]}"
  else
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] FDBASE_VERSION=%s FDBASE_IMAGE=%s %s up -d --no-deps %s\n' \
        "$PREV_VERSION" "$PREV_IMAGE" "${COMPOSE_CMD[*]}" "$STANDALONE_SERVICE"
    else
      FDBASE_VERSION="$PREV_VERSION" FDBASE_IMAGE="$PREV_IMAGE" \
        "${COMPOSE_CMD[@]}" up -d --no-deps "$STANDALONE_SERVICE" || true
    fi
    recreate_supervisor_for "$STANDALONE_SERVICE" "$PREV_VERSION" "$PREV_IMAGE" || true
    poll_readyz_service "$STANDALONE_SERVICE" "$prev_semver" "" || warn "Rollback health check did not reach 200 on ${STANDALONE_SERVICE}"
    poll_supervisor_for "$STANDALONE_SERVICE" || warn "Rollback supervisor check failed on ${STANDALONE_SERVICE}"
  fi

  recreate_active_workspace_sidecars || true

  warn "Automatic rollback finished. If database schema was incompatible, restore PG17 backup & reconcile external app schemas:"
  warn "  Backup snapshot: ${LAST_BACKUP_FILE:-<none>}"
  warn "  Restore command: ./deploy/compose/upgrade-docker.sh --restore ${LAST_BACKUP_FILE:-/data/backups/<file>.dump}"
  warn "  Manual fallback: pg_restore --clean --if-exists --no-owner --no-privileges -d \"\$FDBASE_DATABASE_DIRECT_URL\" ${LAST_BACKUP_FILE:-/data/backups/<file>.dump} && fdbased --reconcile-app-schemas"
  exit 1
}

deploy_and_verify() {
  log "Phase 5/6: Applying ${MODE} to ${TARGET_IMAGE} and running ${WATCHDOG_TIMEOUT}s watchdog"
  atomic_update_env_file "$TARGET_TAG"

  if [[ "$HA_MODE" == "true" ]]; then
    log "HA rolling mode enabled: upgrading nodes sequentially (${HA_SERVICES[*]}) with paired supervisors"
    for svc in "${HA_SERVICES[@]}"; do
      local prev_boot
      prev_boot="$(capture_boot_id "$svc")"
      log "Rolling node: ${svc} -> ${TARGET_IMAGE}"
      if [[ "$DRY_RUN" == "true" ]]; then
        printf '[dry-run] FDBASE_VERSION=%s FDBASE_IMAGE=%s %s up -d --no-deps %s\n' \
          "$TARGET_TAG" "$TARGET_IMAGE" "${COMPOSE_CMD[*]}" "$svc"
      else
        if ! FDBASE_VERSION="$TARGET_TAG" FDBASE_IMAGE="$TARGET_IMAGE" \
          "${COMPOSE_CMD[@]}" up -d --no-deps "$svc"; then
          auto_rollback "$svc"
        fi
      fi
      if ! poll_readyz_service "$svc" "$TARGET_SEMVER" "$prev_boot"; then
        auto_rollback "$svc"
      fi
      if ! recreate_supervisor_for "$svc" "$TARGET_TAG" "$TARGET_IMAGE"; then
        auto_rollback "$svc"
      fi
      if ! poll_supervisor_for "$svc"; then
        auto_rollback "$svc"
      fi
    done
  else
    local prev_boot
    prev_boot="$(capture_boot_id "$STANDALONE_SERVICE")"
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] FDBASE_VERSION=%s FDBASE_IMAGE=%s %s up -d --no-deps %s\n' \
        "$TARGET_TAG" "$TARGET_IMAGE" "${COMPOSE_CMD[*]}" "$STANDALONE_SERVICE"
    else
      if ! FDBASE_VERSION="$TARGET_TAG" FDBASE_IMAGE="$TARGET_IMAGE" \
        "${COMPOSE_CMD[@]}" up -d --no-deps "$STANDALONE_SERVICE"; then
        auto_rollback "$STANDALONE_SERVICE"
      fi
    fi
    if ! poll_readyz_service "$STANDALONE_SERVICE" "$TARGET_SEMVER" "$prev_boot"; then
      auto_rollback "$STANDALONE_SERVICE"
    fi
    if ! recreate_supervisor_for "$STANDALONE_SERVICE" "$TARGET_TAG" "$TARGET_IMAGE"; then
      auto_rollback "$STANDALONE_SERVICE"
    fi
    if ! poll_supervisor_for "$STANDALONE_SERVICE"; then
      auto_rollback "$STANDALONE_SERVICE"
    fi
  fi

  recreate_active_workspace_sidecars
  log "Phase 6/6: ${MODE} to ${TARGET_IMAGE} succeeded! Previous image ${PREV_IMAGE} retained locally for fast rollback."
}

main() {
  parse_args "$@"
  if [[ "$VERIFY_MANIFEST_ONLY" == "true" ]]; then
    resolve_verified_digest
    return 0
  fi
  if [[ "$MODE" == "restore" ]]; then
    preflight_checks
    restore_database
    return 0
  fi
  preflight_checks
  backup_database
  pull_and_verify_image
  run_migrations
  deploy_and_verify
}

main "$@"
