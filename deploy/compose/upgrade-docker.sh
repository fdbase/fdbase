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
#      (standalone `fdbase`, or node-by-node rolling `fdbase-a` -> `fdbase-b` with `--ha`).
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

DEFAULT_VERSION="0.3.0"
if [[ -f "${REPO_ROOT}/VERSION" ]]; then
  DEFAULT_VERSION="$(tr -d '[:space:]' < "${REPO_ROOT}/VERSION")"
fi

MODE="upgrade"
TARGET_VERSION=""
ROLLBACK_VERSION=""
COMPOSE_FILE=""
ENV_FILE=""
HA_MODE=false
DRY_RUN=false
SKIP_BACKUP=false
IMAGE_REPO="${FDBASE_IMAGE_REPO:-ghcr.io/realchendahuang/fdbase}"
IMAGE_VARIANT=""
EXPECTED_DIGEST="${FDBASE_IMAGE_DIGEST:-}"
READYZ_URL="${FDBASE_READYZ_URL:-}"
WATCHDOG_TIMEOUT="${FDBASE_UPGRADE_TIMEOUT:-60}"
MIN_DISK_MB=500
STANDALONE_SERVICE="fdbase"
HA_SERVICES=("fdbase-a" "fdbase-b")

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
  --compose-file <path>  Docker Compose file (default: deploy/compose/docker-compose.prod.yml)
  --env-file <path>      Optional .env / .env.prod file to atomically update & back up
  --ha                   Rolling upgrade node-by-node for --profile ha (fdbase-a -> fdbase-b)
  --variant <full|slim>  Image variant suffix (auto-detected if omitted)
  --digest <sha256:...>  Verify pulled image matches expected OCI sha256 digest (fail-closed)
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
    if [[ "$DRY_RUN" == "true" ]]; then
      TARGET_VERSION="$DEFAULT_VERSION"
    else
      die "Missing --version <ver> (or --rollback <prev-ver>). Use --help for usage."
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
  fi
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

pull_and_verify_image() {
  log "Phase 3/6: Pulling target image ${TARGET_IMAGE}"
  run_cmd docker pull "$TARGET_IMAGE"

  if [[ -n "$EXPECTED_DIGEST" ]]; then
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] verify docker image inspect %s RepoDigests contains %s\n' "$TARGET_IMAGE" "$EXPECTED_DIGEST"
    else
      local repo_digests
      repo_digests="$(docker image inspect --format='{{json .RepoDigests}}' "$TARGET_IMAGE" 2>/dev/null || true)"
      if [[ "$repo_digests" != *"$EXPECTED_DIGEST"* ]]; then
        die "Digest verification FAILED (fail-closed): image ${TARGET_IMAGE} digests=${repo_digests}, expected=${EXPECTED_DIGEST}"
      fi
      log "Verified OCI image digest: ${EXPECTED_DIGEST}"
    fi
  else
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] record pulled RepoDigest for %s\n' "$TARGET_IMAGE"
    else
      local actual_digest
      actual_digest="$(docker image inspect --format='{{index .RepoDigests 0}}' "$TARGET_IMAGE" 2>/dev/null || echo "local")"
      log "Pulled image digest: ${actual_digest}"
    fi
  fi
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
    printf '[dry-run] FDBASE_VERSION=%s FDBASE_IMAGE=%s %s run --rm --no-deps --entrypoint /usr/local/bin/fdbased %s --migrate-only\n' \
      "$TARGET_TAG" "$TARGET_IMAGE" "${COMPOSE_CMD[*]}" "$probe_svc"
  else
    FDBASE_VERSION="$TARGET_TAG" FDBASE_IMAGE="$TARGET_IMAGE" \
      "${COMPOSE_CMD[@]}" run --rm --no-deps --entrypoint /usr/local/bin/fdbased "$probe_svc" --migrate-only \
      || die "Database migration (--migrate-only) failed! Live containers remain on ${PREV_IMAGE}. Backup: ${LAST_BACKUP_FILE}"
    log "Schema migrations completed cleanly."
  fi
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
    done
    poll_readyz_service "${HA_SERVICES[0]}" "$prev_semver" "" || warn "Rollback health check did not reach 200 on ${HA_SERVICES[0]}"
  else
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] FDBASE_VERSION=%s FDBASE_IMAGE=%s %s up -d --no-deps %s\n' \
        "$PREV_VERSION" "$PREV_IMAGE" "${COMPOSE_CMD[*]}" "$STANDALONE_SERVICE"
    else
      FDBASE_VERSION="$PREV_VERSION" FDBASE_IMAGE="$PREV_IMAGE" \
        "${COMPOSE_CMD[@]}" up -d --no-deps "$STANDALONE_SERVICE" || true
    fi
    poll_readyz_service "$STANDALONE_SERVICE" "$prev_semver" "" || warn "Rollback health check did not reach 200 on ${STANDALONE_SERVICE}"
  fi

  warn "Automatic rollback finished. If database schema was incompatible, restore PG17 backup:"
  warn "  Backup snapshot: ${LAST_BACKUP_FILE:-<none>}"
  warn "  Restore hint:    pg_restore --clean --if-exists --no-owner -d \"\$FDBASE_DATABASE_DIRECT_URL\" ${LAST_BACKUP_FILE:-/data/backups/<file>.dump}"
  exit 1
}

deploy_and_verify() {
  log "Phase 5/6: Applying ${MODE} to ${TARGET_IMAGE} and running ${WATCHDOG_TIMEOUT}s watchdog"
  atomic_update_env_file "$TARGET_TAG"

  if [[ "$HA_MODE" == "true" ]]; then
    log "HA rolling mode enabled: upgrading nodes sequentially (${HA_SERVICES[*]})"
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
  fi

  log "Phase 6/6: ${MODE} to ${TARGET_IMAGE} succeeded! Previous image ${PREV_IMAGE} retained locally for fast rollback."
}

main() {
  parse_args "$@"
  preflight_checks
  backup_database
  pull_and_verify_image
  run_migrations
  deploy_and_verify
}

main "$@"
