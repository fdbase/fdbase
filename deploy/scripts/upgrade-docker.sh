#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# FDBase Docker Compose Rolling Upgrade Script
# Usage: ./deploy/scripts/upgrade-docker.sh [--compose-file <path>] <target-image-tag>
#
# Performs:
#   1. Captures current running `fdbased` image tag for automatic rollback.
#   2. Creates & verifies a non-empty compressed `pg_dump` backup in `./backups/`.
#   3. Pulls and starts the target `fdbased` container.
#   4. Polls `http://127.0.0.1:${FDBASE_PORT:-8080}/healthz` cleanly.
#   5. Automatically rolls back to the previous image tag on failure and prints
#      clear manual rollback & database restore instructions.
# ==============================================================================

COMPOSE_FILE="${COMPOSE_FILE:-deploy/docker-compose.yml}"
COMPOSE_PROFILE="${COMPOSE_PROFILE:-}"
APP_SERVICE="${APP_SERVICE:-fdbased}"
DB_SERVICE="${DB_SERVICE:-postgres}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
HEALTH_TIMEOUT_SEC="${HEALTH_TIMEOUT_SEC:-30}"
TARGET_TAG=""

log() {
  printf '[%s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*"
}

err() {
  printf '[%s] ERROR: %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*" >&2
}

usage() {
  cat >&2 <<EOF
Usage: $0 [options] <target-image-tag>

Options:
  -f, --compose-file <path>   Docker Compose file (default: ${COMPOSE_FILE}, env: COMPOSE_FILE)
  -p, --profile <name>        Docker Compose profile (env: COMPOSE_PROFILE; defaults to 'standalone' on profiled deploy/docker-compose.yml)
  -t, --timeout <seconds>     Healthz poll timeout in seconds (default: ${HEALTH_TIMEOUT_SEC})
  -b, --backup-dir <dir>      Backup output directory (default: ${BACKUP_DIR})
  -h, --help                  Show this help message

Example:
  $0 v0.1.1
  $0 --compose-file deploy/docker-compose.yml --profile standalone v0.1.1
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -f|--compose-file)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        err "Option '$1' requires a file path argument."
        usage
        exit 2
      fi
      COMPOSE_FILE="$2"
      shift 2
      ;;
    --compose-file=*)
      COMPOSE_FILE="${1#*=}"
      shift
      ;;
    -p|--profile)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        err "Option '$1' requires a profile name argument."
        usage
        exit 2
      fi
      COMPOSE_PROFILE="$2"
      shift 2
      ;;
    --profile=*)
      COMPOSE_PROFILE="${1#*=}"
      shift
      ;;
    -t|--timeout)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        err "Option '$1' requires a numeric timeout argument."
        usage
        exit 2
      fi
      HEALTH_TIMEOUT_SEC="$2"
      shift 2
      ;;
    --timeout=*)
      HEALTH_TIMEOUT_SEC="${1#*=}"
      shift
      ;;
    -b|--backup-dir)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        err "Option '$1' requires a directory argument."
        usage
        exit 2
      fi
      BACKUP_DIR="$2"
      shift 2
      ;;
    --backup-dir=*)
      BACKUP_DIR="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      break
      ;;
    -*)
      err "Unknown option: $1"
      usage
      exit 2
      ;;
    *)
      if [[ -z "$TARGET_TAG" ]]; then
        TARGET_TAG="$1"
      else
        err "Unexpected extra argument: $1"
        usage
        exit 2
      fi
      shift
      ;;
  esac
done

if [[ -z "$TARGET_TAG" && $# -ge 1 ]]; then
  TARGET_TAG="$1"
fi

if [[ -z "$TARGET_TAG" ]]; then
  err "Missing required target image tag."
  usage
  exit 2
fi

if [[ ! -f "$COMPOSE_FILE" ]]; then
  err "Compose file not found: $COMPOSE_FILE"
  exit 1
fi

# Load local .env if present (strictly preserving already-exported env vars).
load_dotenv_without_override() {
  local env_file="$1"
  local line="" key="" val=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" =~ ^export[[:space:]]+(.+)$ ]]; then
      line="${BASH_REMATCH[1]}"
    fi
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      # Strip matching surrounding single or double quotes.
      if [[ "$val" =~ ^\"(.*)\"$ ]]; then
        val="${BASH_REMATCH[1]}"
      elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
        val="${BASH_REMATCH[1]}"
      fi
      if [[ -z "${!key+x}" ]]; then
        export "${key}=${val}"
      fi
    fi
  done < "$env_file"
}

if [[ -f ".env" ]]; then
  load_dotenv_without_override ".env"
fi

# Auto-select the matching Compose profile when upgrading a profiled topology
# (e.g. deploy/docker-compose.yml), while leaving unprofiled files untouched.
if [[ -z "$COMPOSE_PROFILE" ]]; then
  if [[ "$APP_SERVICE" == "fdbased" ]] && grep -qE '^[[:space:]]*profiles:[[:space:]]*\["standalone"\]' "$COMPOSE_FILE"; then
    COMPOSE_PROFILE="standalone"
  elif [[ "$APP_SERVICE" == "fdbased-a" || "$APP_SERVICE" == "fdbased-b" ]] && grep -qE '^[[:space:]]*profiles:[[:space:]]*\["ha"\]' "$COMPOSE_FILE"; then
    COMPOSE_PROFILE="ha"
  fi
fi

COMPOSE_PROFILE_DISPLAY=""
if [[ -n "$COMPOSE_PROFILE" ]]; then
  COMPOSE_PROFILE_DISPLAY=" --profile ${COMPOSE_PROFILE}"
fi

FDBASE_PORT="${FDBASE_PORT:-8080}"
POSTGRES_USER="${POSTGRES_USER:-fdbase}"
POSTGRES_DB="${POSTGRES_DB:-fdbase}"
HEALTH_URL="http://127.0.0.1:${FDBASE_PORT}/healthz"

compose() {
  if [[ -n "$COMPOSE_PROFILE" ]]; then
    docker compose -f "$COMPOSE_FILE" --profile "$COMPOSE_PROFILE" "$@"
  else
    docker compose -f "$COMPOSE_FILE" "$@"
  fi
}

wait_for_health() {
  local timeout="$1"
  local elapsed=0
  local http_code=""

  log "Polling ${HEALTH_URL} (timeout: ${timeout}s)..."
  while (( elapsed < timeout )); do
    http_code="$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' "$HEALTH_URL" 2>/dev/null || true)"
    if [[ "$http_code" == "200" ]]; then
      log "Health check passed (HTTP 200) after ${elapsed}s."
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done

  err "Health check did not return HTTP 200 within ${timeout}s (last status: ${http_code:-unreachable})."
  return 1
}

print_manual_rollback_steps() {
  err "Manual rollback instructions:"
  if [[ -n "$PREVIOUS_TAG" ]]; then
    err "  1. Restore previous container image:"
    err "     FDBASE_IMAGE_REPO=${PREVIOUS_REPO} FDBASE_IMAGE_TAG=${PREVIOUS_TAG} docker compose -f ${COMPOSE_FILE}${COMPOSE_PROFILE_DISPLAY} up -d --no-deps ${APP_SERVICE}"
  else
    err "  1. Stop the failed container:"
    err "     docker compose -f ${COMPOSE_FILE}${COMPOSE_PROFILE_DISPLAY} stop ${APP_SERVICE}"
  fi
  err "  2. (If database restore is required) Restore pre-upgrade snapshot:"
  err "     gzip -dc ${BACKUP_FILE} | docker compose -f ${COMPOSE_FILE}${COMPOSE_PROFILE_DISPLAY} exec -T ${DB_SERVICE} psql -U ${POSTGRES_USER} -d ${POSTGRES_DB}"
  err "  3. Verify service health:"
  err "     ./deploy/scripts/smoke-deploy.sh http://127.0.0.1:${FDBASE_PORT}"
}

rollback() {
  local reason="$1"
  err "Upgrade to tag '${TARGET_TAG}' failed: ${reason}"
  err "Recent '${APP_SERVICE}' logs:"
  compose logs --tail=50 "$APP_SERVICE" >&2 || true

  if [[ -n "$PREVIOUS_TAG" ]]; then
    err "Rolling back '${APP_SERVICE}' to previous tag '${PREVIOUS_TAG}' (image: ${PREVIOUS_IMAGE})..."
    if FDBASE_IMAGE_REPO="$PREVIOUS_REPO" FDBASE_IMAGE_TAG="$PREVIOUS_TAG" compose up -d --no-deps "$APP_SERVICE"; then
      if wait_for_health "$HEALTH_TIMEOUT_SEC"; then
        err "Automatic rollback to '${PREVIOUS_IMAGE}' succeeded and /healthz is healthy."
      else
        err "Rollback container started, but /healthz did not become healthy within ${HEALTH_TIMEOUT_SEC}s."
      fi
    else
      err "Failed to restart previous image '${PREVIOUS_IMAGE}' during automatic rollback."
    fi
  else
    err "No previous running '${APP_SERVICE}' container was detected; skipping automatic rollback."
  fi

  err "Pre-upgrade database backup is preserved at: ${BACKUP_FILE}"
  print_manual_rollback_steps
  exit 1
}

# 1. Record current running image & tag for rollback
PREVIOUS_IMAGE=""
PREVIOUS_REPO="${FDBASE_IMAGE_REPO:-ghcr.io/fdbase/fdbase}"
PREVIOUS_TAG=""

CURRENT_CONTAINER_ID="$(compose ps -q "$APP_SERVICE" 2>/dev/null || true)"
if [[ -n "$CURRENT_CONTAINER_ID" ]]; then
  PREVIOUS_IMAGE="$(docker inspect --format='{{.Config.Image}}' "$CURRENT_CONTAINER_ID" 2>/dev/null || true)"
  if [[ "$PREVIOUS_IMAGE" == *:* ]]; then
    PREVIOUS_REPO="${PREVIOUS_IMAGE%:*}"
    PREVIOUS_TAG="${PREVIOUS_IMAGE##*:}"
  elif [[ -n "$PREVIOUS_IMAGE" ]]; then
    PREVIOUS_REPO="$PREVIOUS_IMAGE"
    PREVIOUS_TAG="latest"
  fi
  log "Current running image: ${PREVIOUS_IMAGE} (rollback tag: ${PREVIOUS_TAG})"
else
  log "No currently running '${APP_SERVICE}' container detected; proceeding with fresh start."
fi

# 2. Pre-upgrade logical database backup via pg_dump
mkdir -p "$BACKUP_DIR"
TIMESTAMP="$(date -u +'%Y%m%d-%H%M%S')"
BACKUP_FILE="${BACKUP_DIR}/fdbase-${TIMESTAMP}.sql.gz"

log "Creating PostgreSQL backup at ${BACKUP_FILE}..."
if ! compose exec -T "$DB_SERVICE" pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" | gzip -9 > "$BACKUP_FILE"; then
  rm -f "$BACKUP_FILE"
  err "pg_dump failed; aborting upgrade before modifying '${APP_SERVICE}'."
  exit 1
fi

if [[ ! -s "$BACKUP_FILE" ]] || ! gzip -t "$BACKUP_FILE" 2>/dev/null; then
  rm -f "$BACKUP_FILE"
  err "Backup archive is empty or corrupted; aborting upgrade."
  exit 1
fi

UNCOMPRESSED_SAMPLE="$(gzip -dc "$BACKUP_FILE" | head -c 1 | wc -c | tr -d ' ')"
if [[ "$UNCOMPRESSED_SAMPLE" -eq 0 ]]; then
  rm -f "$BACKUP_FILE"
  err "pg_dump produced empty SQL output; aborting upgrade."
  exit 1
fi
log "Database backup verified ($(wc -c < "$BACKUP_FILE" | tr -d ' ') bytes compressed)."

# 3. Pull and start target image
log "Pulling '${APP_SERVICE}' with tag '${TARGET_TAG}'..."
if ! FDBASE_IMAGE_TAG="$TARGET_TAG" compose pull "$APP_SERVICE"; then
  err "Failed to pull image tag '${TARGET_TAG}'; existing container left untouched."
  err "Database backup preserved at: ${BACKUP_FILE}"
  exit 1
fi

log "Starting '${APP_SERVICE}' with tag '${TARGET_TAG}'..."
if ! FDBASE_IMAGE_TAG="$TARGET_TAG" compose up -d --no-deps "$APP_SERVICE"; then
  rollback "docker compose up failed"
fi

# 4. Poll /healthz; rollback automatically on failure
if ! wait_for_health "$HEALTH_TIMEOUT_SEC"; then
  rollback "health check timed out after ${HEALTH_TIMEOUT_SEC}s on ${HEALTH_URL}"
fi

log "Upgrade to tag '${TARGET_TAG}' completed successfully."
log "Backup retained at: ${BACKUP_FILE}"
if [[ -n "$PREVIOUS_TAG" ]]; then
  log "Manual rollback command if needed: FDBASE_IMAGE_REPO=${PREVIOUS_REPO} FDBASE_IMAGE_TAG=${PREVIOUS_TAG} docker compose -f ${COMPOSE_FILE}${COMPOSE_PROFILE_DISPLAY} up -d --no-deps ${APP_SERVICE}"
fi
