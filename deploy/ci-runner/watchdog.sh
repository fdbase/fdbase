#!/usr/bin/env bash
# FDBase Self-Hosted CI Runner Fleet Watchdog & Maintenance Script
# Portable (macOS OrbStack / Linux Docker), strictly secret-free (never prints .env).
#
# Usage:
#   ./watchdog.sh --check [--log-file /path/to/watchdog.log]
#   ./watchdog.sh --prune-dind [--log-file /path/to/watchdog.log]
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.orbstack/bin:${PATH}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.yml}"

EXPECTED_HEAVY="${EXPECTED_HEAVY:-3}"
EXPECTED_LIGHT="${EXPECTED_LIGHT:-3}"
EXPECTED_REVIEWER="${EXPECTED_REVIEWER:-4}"
MIN_DISK_FREE_GB="${MIN_DISK_FREE_GB:-15}"
HOST_PRUNE_THRESHOLD_GB="${HOST_PRUNE_THRESHOLD_GB:-25}"
GITHUB_REPO="${GITHUB_REPO:-fdbase/fdbase}"
DIND_SOCKET="unix:///run/user/1000/docker.sock"
MAX_LOG_LINES="${MAX_LOG_LINES:-2000}"
KEEP_LOG_LINES="${KEEP_LOG_LINES:-500}"

MODE=""
LOG_FILE=""

usage() {
  cat <<'EOF'
Usage: watchdog.sh (--check | --prune-dind) [--log-file <path>]

Modes:
  --check        Check OrbStack/Docker, DinD health, 3-pool container counts,
                 disk free space, and GitHub online runners (if gh is authenticated).
  --prune-dind   Safely prune DinD containers/images older than 24h (and unused
                 volumes when DinD has no active containers), plus prune host
                 Docker build cache when free disk space drops below 25 GiB.

Options:
  --log-file <path>  Append output to <path> and auto-truncate when >2000 lines.
  -h, --help         Show this help text.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check)
      MODE="check"
      shift
      ;;
    --prune-dind)
      MODE="prune-dind"
      shift
      ;;
    --log-file)
      [[ $# -ge 2 ]] || { echo "ERROR: --log-file requires a path" >&2; exit 2; }
      LOG_FILE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "${MODE}" ]]; then
  usage >&2
  exit 2
fi

truncate_log() {
  local file="$1"
  [[ -f "${file}" ]] || return 0
  local lines
  lines="$(wc -l < "${file}" | tr -d ' ')"
  if [[ "${lines}" -gt "${MAX_LOG_LINES}" ]]; then
    local tmp="${file}.tmp.$$"
    tail -n "${KEEP_LOG_LINES}" "${file}" > "${tmp}" && mv "${tmp}" "${file}"
  fi
}

if [[ -n "${LOG_FILE}" ]]; then
  mkdir -p "$(dirname "${LOG_FILE}")"
  truncate_log "${LOG_FILE}"
  exec >> "${LOG_FILE}" 2>&1
fi

ts() {
  date -u +"%Y-%m-%dT%H:%M:%SZ"
}

log_info() {
  echo "[$(ts)] [INFO] $*"
}

log_warn() {
  echo "[$(ts)] [WARN] $*" >&2
}

log_err() {
  echo "[$(ts)] [ERROR] $*" >&2
}

compose() {
  docker compose -f "${COMPOSE_FILE}" --project-directory "${SCRIPT_DIR}" "$@"
}

disk_stats() {
  # Portable POSIX df (-Pk outputs 1024-byte blocks on both macOS and Linux)
  df -Pk "${SCRIPT_DIR}" | awk 'NR==2 {
    avail_gb = int($4 / 1048576);
    used_pct = $5;
    gsub(/%/, "", used_pct);
    free_pct = 100 - used_pct;
    printf "%d %d\n", avail_gb, free_pct;
  }'
}

count_running_service() {
  local svc="$1"
  compose ps --status running --format "{{.Service}}" 2>/dev/null \
    | awk -v target="${svc}" '$0 == target { c++ } END { print c + 0 }'
}

run_check() {
  local failed=0
  log_info "Starting FDBase CI fleet health check (${SCRIPT_DIR})"

  # 1. OrbStack status (optional, macOS only)
  if command -v orb >/dev/null 2>&1; then
    local orb_state
    orb_state="$(orb status 2>/dev/null || echo "unknown")"
    log_info "OrbStack status: ${orb_state}"
    if [[ "${orb_state}" != "Running" ]]; then
      log_err "OrbStack is not Running (state=${orb_state})"
      failed=1
    fi
  fi

  # 2. Host Docker daemon
  if ! command -v docker >/dev/null 2>&1; then
    log_err "docker CLI not found in PATH"
    return 1
  fi
  if ! docker info >/dev/null 2>&1; then
    log_err "Host Docker daemon is unreachable"
    return 1
  fi
  log_info "Host Docker daemon: healthy"

  # 3. Running container counts across the 3-pool fleet + DinD sidecar
  local dind_count heavy_count light_count review_count
  dind_count="$(count_running_service docker)"
  heavy_count="$(count_running_service runner-heavy)"
  light_count="$(count_running_service runner-light)"
  review_count="$(count_running_service reviewer)"

  log_info "Containers running: docker=${dind_count}/1 runner-heavy=${heavy_count}/${EXPECTED_HEAVY} runner-light=${light_count}/${EXPECTED_LIGHT} reviewer=${review_count}/${EXPECTED_REVIEWER}"

  if [[ "${dind_count}" -lt 1 ]]; then
    log_err "DinD sidecar (docker) is not running"
    failed=1
  fi
  if [[ "${heavy_count}" -lt "${EXPECTED_HEAVY}" ]]; then
    log_err "runner-heavy count ${heavy_count} < expected ${EXPECTED_HEAVY}"
    failed=1
  fi
  if [[ "${light_count}" -lt "${EXPECTED_LIGHT}" ]]; then
    log_err "runner-light count ${light_count} < expected ${EXPECTED_LIGHT}"
    failed=1
  fi
  if [[ "${review_count}" -lt "${EXPECTED_REVIEWER}" ]]; then
    log_err "reviewer count ${review_count} < expected ${EXPECTED_REVIEWER}"
    failed=1
  fi

  # 4. Internal DinD daemon health
  if [[ "${dind_count}" -ge 1 ]]; then
    local dind_summary
    if dind_summary="$(compose exec -T -e "DOCKER_HOST=${DIND_SOCKET}" docker docker info --format 'server={{.ServerVersion}} active={{.ContainersRunning}} images={{.Images}}' 2>/dev/null)"; then
      log_info "DinD sidecar: healthy (${dind_summary})"
    else
      log_err "DinD sidecar daemon check failed"
      failed=1
    fi
  fi

  # 5. Disk free space (GiB & %)
  local avail_gb free_pct
  read -r avail_gb free_pct <<< "$(disk_stats)"
  log_info "Host disk free: ${avail_gb} GiB (${free_pct}% free, min=${MIN_DISK_FREE_GB} GiB)"
  if [[ "${avail_gb}" -lt "${MIN_DISK_FREE_GB}" ]]; then
    log_err "Low host disk space: ${avail_gb} GiB < ${MIN_DISK_FREE_GB} GiB"
    failed=1
  fi

  # 6. Optional GitHub online runner count (when gh CLI is installed & authenticated)
  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    local expected_total online_count
    expected_total=$((EXPECTED_HEAVY + EXPECTED_LIGHT + EXPECTED_REVIEWER))
    if online_count="$(gh api "repos/${GITHUB_REPO}/actions/runners" --jq '[.runners[] | select(.status == "online")] | length' 2>/dev/null)"; then
      log_info "GitHub online runners (${GITHUB_REPO}): ${online_count}/${expected_total}"
      if [[ "${online_count}" -lt "${expected_total}" ]]; then
        log_warn "GitHub online runner count (${online_count}) < expected (${expected_total})"
        failed=1
      fi
    else
      log_warn "Failed to query GitHub runners API for ${GITHUB_REPO}"
    fi
  else
    log_info "GitHub runner API check: skipped (gh CLI unavailable or unauthenticated)"
  fi

  if [[ "${failed}" -ne 0 ]]; then
    log_err "Health check FAILED"
    return 1
  fi
  log_info "Health check PASSED"
  return 0
}

run_prune_dind() {
  log_info "Starting DinD & host cache maintenance (${SCRIPT_DIR})"

  if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
    log_err "Host Docker daemon is unreachable; aborting prune"
    return 1
  fi

  local dind_count
  dind_count="$(count_running_service docker)"
  if [[ "${dind_count}" -lt 1 ]]; then
    log_err "DinD sidecar is not running; aborting DinD prune"
    return 1
  fi

  local active_containers
  active_containers="$(compose exec -T -e "DOCKER_HOST=${DIND_SOCKET}" docker docker ps -q 2>/dev/null | wc -l | tr -d ' ')"
  log_info "DinD active job containers: ${active_containers}"

  # Always safe: only removes stopped containers and unused images older than 24h.
  log_info "Pruning DinD stopped containers & unused images (>24h)..."
  compose exec -T -e "DOCKER_HOST=${DIND_SOCKET}" docker \
    docker system prune -af --filter "until=24h"

  # Reclaim unused DinD volumes only when no CI job containers are active.
  # (Docker 27 rejects combining --volumes with --filter until=24h in a single command.)
  if [[ "${active_containers}" -eq 0 ]]; then
    log_info "DinD is idle; pruning unused DinD volumes..."
    compose exec -T -e "DOCKER_HOST=${DIND_SOCKET}" docker \
      docker volume prune -af
  else
    log_info "DinD has ${active_containers} active container(s); deferring volume prune"
  fi

  # Prune host Docker build cache if free disk drops below threshold (default 25 GiB)
  local avail_gb free_pct
  read -r avail_gb free_pct <<< "$(disk_stats)"
  log_info "Host disk free after DinD prune: ${avail_gb} GiB (${free_pct}% free, host-prune threshold=${HOST_PRUNE_THRESHOLD_GB} GiB)"
  if [[ "${avail_gb}" -lt "${HOST_PRUNE_THRESHOLD_GB}" ]]; then
    log_warn "Disk free (${avail_gb} GiB) < ${HOST_PRUNE_THRESHOLD_GB} GiB; pruning host Docker build cache (>24h)"
    docker builder prune -af --filter "until=24h"
  fi

  log_info "DinD & host cache maintenance complete"
  return 0
}

case "${MODE}" in
  check)
    run_check
    ;;
  prune-dind)
    run_prune_dind
    ;;
esac
