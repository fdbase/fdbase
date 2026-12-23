#!/usr/bin/env bash
# ==============================================================================
# FDBase Native Linux (systemd + Pigsty PG17) Production Installer
# ==============================================================================
# Features:
#   - Architecture validation (amd64 / arm64)
#   - Dual-UID account creation: fdbased (10001) & fdbase-agent (10002)
#   - Static binary installation (/usr/local/bin/fdbased, fdbase, fdbase-conformance, fdbase-channel-plugin)
#   - Single-source-of-truth /var/lib/fdbase initialization via `fdbased --init-dirs` & 0600 .master.key
#   - Pigsty Pooled (PgBouncer :6432) + Direct (PG17 :5432) env template setup
#   - Full --dry-run mode for safe CI & operator preview
#
# Usage:
#   sudo ./deploy/systemd/install.sh
#   ./deploy/systemd/install.sh --dry-run
#   sudo ./deploy/systemd/install.sh --from-local ./server/bin --web-dist ./web/dist
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

DRY_RUN=false
VERSION="${FDBASE_VERSION:-0.3.0}"
RELEASE_BASE_URL="${FDBASE_RELEASE_BASE_URL:-https://github.com/realchendahuang/fdbase/releases/download}"
FROM_LOCAL=""
WEB_DIST_SRC=""
BIN_DIR="/usr/local/bin"
DATA_DIR="/var/lib/fdbase"
CONFIG_DIR="/etc/fdbase"
WEB_DIST_DIR="/usr/share/fdbase/web"
SYSTEMD_DIR="/etc/systemd/system"
FDBASED_USER="fdbased"
FDBASED_UID="10001"
FDBASED_GID="10001"
AGENT_USER="fdbase-agent"
AGENT_UID="10002"
AGENT_GID="10002"

usage() {
  cat <<'EOF'
FDBase Native Linux systemd Installer (Pigsty PG17 Ready)

Usage:
  install.sh [options]

Options:
  --dry-run                Print all actions without modifying the system
  --version <ver>          Release version to install (default: 0.3.0)
  --from-local <dir>       Install prebuilt fdbased & fdbase binaries from local directory
  --web-dist <dir>         Copy Web OS static dist directory into /usr/share/fdbase/web
  --bin-dir <dir>          Binary installation directory (default: /usr/local/bin)
  --data-dir <dir>         Data directory (default: /var/lib/fdbase)
  --config-dir <dir>       Config directory (default: /etc/fdbase)
  -h, --help               Show this help message
EOF
}

log() {
  printf '[fdbase-install] %s\n' "$*"
}

warn() {
  printf '[fdbase-install] WARN: %s\n' "$*" >&2
}

die() {
  printf '[fdbase-install] ERROR: %s\n' "$*" >&2
  exit 1
}

run_cmd() {
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)
        DRY_RUN=true
        shift
        ;;
      --version)
        [[ $# -ge 2 ]] || die "--version requires a value"
        VERSION="$2"
        shift 2
        ;;
      --from-local)
        [[ $# -ge 2 ]] || die "--from-local requires a directory"
        FROM_LOCAL="$2"
        shift 2
        ;;
      --web-dist)
        [[ $# -ge 2 ]] || die "--web-dist requires a directory"
        WEB_DIST_SRC="$2"
        shift 2
        ;;
      --bin-dir)
        [[ $# -ge 2 ]] || die "--bin-dir requires a directory"
        BIN_DIR="$2"
        shift 2
        ;;
      --data-dir)
        [[ $# -ge 2 ]] || die "--data-dir requires a directory"
        DATA_DIR="$2"
        shift 2
        ;;
      --config-dir)
        [[ $# -ge 2 ]] || die "--config-dir requires a directory"
        CONFIG_DIR="$2"
        shift 2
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
}

detect_platform() {
  local raw_os raw_arch
  raw_os="$(uname -s)"
  raw_arch="$(uname -m)"

  case "$raw_arch" in
    x86_64|amd64)
      ARCH="amd64"
      ;;
    aarch64|arm64)
      ARCH="arm64"
      ;;
    *)
      die "Unsupported CPU architecture: ${raw_arch} (supported: amd64, arm64)"
      ;;
  esac

  if [[ "$raw_os" != "Linux" ]]; then
    if [[ "$DRY_RUN" == "true" ]]; then
      warn "Non-Linux host detected (${raw_os}); continuing because --dry-run is enabled."
    else
      die "Native systemd installer requires Linux (detected: ${raw_os})."
    fi
  fi

  log "Detected platform: os=${raw_os} arch=${ARCH} version=${VERSION} dry_run=${DRY_RUN}"
}

require_root() {
  if [[ "$DRY_RUN" == "true" ]]; then
    return 0
  fi
  if [[ "$(id -u)" -ne 0 ]]; then
    die "This installer must be run as root (try: sudo $0)"
  fi
}

ensure_dual_uid_users() {
  log "Ensuring Dual-UID accounts: ${FDBASED_USER}(${FDBASED_UID}) and ${AGENT_USER}(${AGENT_UID})"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] groupadd --gid %s %s (if absent)\n' "$FDBASED_GID" "$FDBASED_USER"
    printf '[dry-run] useradd --system --uid %s --gid %s --home-dir %s --shell /usr/sbin/nologin --no-create-home %s (if absent)\n' \
      "$FDBASED_UID" "$FDBASED_GID" "$DATA_DIR" "$FDBASED_USER"
    printf '[dry-run] groupadd --gid %s %s (if absent)\n' "$AGENT_GID" "$AGENT_USER"
    printf '[dry-run] useradd --system --uid %s --gid %s --home-dir %s/runtime --shell /bin/bash --no-create-home %s (if absent)\n' \
      "$AGENT_UID" "$AGENT_GID" "$DATA_DIR" "$AGENT_USER"
    return 0
  fi

  if ! getent group "$FDBASED_USER" >/dev/null 2>&1; then
    groupadd --gid "$FDBASED_GID" "$FDBASED_USER"
  fi
  if ! id -u "$FDBASED_USER" >/dev/null 2>&1; then
    useradd --system \
      --uid "$FDBASED_UID" \
      --gid "$FDBASED_GID" \
      --home-dir "$DATA_DIR" \
      --shell /usr/sbin/nologin \
      --no-create-home \
      "$FDBASED_USER"
  fi

  if ! getent group "$AGENT_USER" >/dev/null 2>&1; then
    groupadd --gid "$AGENT_GID" "$AGENT_USER"
  fi
  if ! id -u "$AGENT_USER" >/dev/null 2>&1; then
    useradd --system \
      --uid "$AGENT_UID" \
      --gid "$AGENT_GID" \
      --home-dir "${DATA_DIR}/runtime" \
      --shell /bin/bash \
      --no-create-home \
      "$AGENT_USER"
  fi
}

install_binaries() {
  log "Installing FDBase binaries into ${BIN_DIR} (arch=${ARCH})"
  run_cmd mkdir -p "$BIN_DIR" "$WEB_DIST_DIR"

  if [[ -n "$FROM_LOCAL" ]]; then
    for bin in fdbased fdbase; do
      if [[ "$DRY_RUN" == "false" && ! -f "${FROM_LOCAL}/${bin}" ]]; then
        die "Missing local binary: ${FROM_LOCAL}/${bin}"
      fi
      run_cmd install -m 0755 "${FROM_LOCAL}/${bin}" "${BIN_DIR}/${bin}"
    done
    for opt_bin in fdbase-conformance fdbase-channel-plugin; do
      if [[ -f "${FROM_LOCAL}/${opt_bin}" ]]; then
        run_cmd install -m 0755 "${FROM_LOCAL}/${opt_bin}" "${BIN_DIR}/${opt_bin}"
      fi
    done
  else
    local tarball="fdbase_${VERSION}_linux_${ARCH}.tar.gz"
    local url="${RELEASE_BASE_URL}/v${VERSION}/${tarball}"
    local sums_url="${RELEASE_BASE_URL}/v${VERSION}/SHA256SUMS"
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] curl -fsSL %s -o /tmp/%s\n' "$url" "$tarball"
      printf '[dry-run] curl -fsSL %s -o /tmp/SHA256SUMS && verify sha256 of %s\n' "$sums_url" "$tarball"
      printf '[dry-run] tar -xzf /tmp/%s -C /tmp/fdbase-release && install -m 0755 fdbased fdbase fdbase-conformance fdbase-channel-plugin %s/\n' "$tarball" "$BIN_DIR"
      printf '[dry-run] sync bundled web/dist -> %s (if --web-dist not set)\n' "$WEB_DIST_DIR"
    else
      local tmpdir
      tmpdir="$(mktemp -d)"
      trap 'rm -rf "$tmpdir"' RETURN
      curl -fsSL "$url" -o "${tmpdir}/${tarball}"
      if command -v sha256sum >/dev/null 2>&1; then
        curl -fsSL "$sums_url" -o "${tmpdir}/SHA256SUMS"
        (cd "$tmpdir" && grep "  ${tarball}\$" SHA256SUMS | sha256sum -c -)
      else
        warn "sha256sum not found; skipping release archive checksum verification."
      fi
      tar -xzf "${tmpdir}/${tarball}" -C "$tmpdir"
      install -m 0755 "${tmpdir}/fdbased" "${BIN_DIR}/fdbased"
      install -m 0755 "${tmpdir}/fdbase" "${BIN_DIR}/fdbase"
      for opt_bin in fdbase-conformance fdbase-channel-plugin; do
        if [[ -f "${tmpdir}/${opt_bin}" ]]; then
          install -m 0755 "${tmpdir}/${opt_bin}" "${BIN_DIR}/${opt_bin}"
        fi
      done
      if [[ -z "$WEB_DIST_SRC" && -d "${tmpdir}/web/dist" ]]; then
        log "Installing bundled Web OS assets -> ${WEB_DIST_DIR}"
        cp -a "${tmpdir}/web/dist/." "${WEB_DIST_DIR}/"
        chown -R "${FDBASED_USER}:${FDBASED_USER}" "$WEB_DIST_DIR"
      fi
    fi
  fi

  if [[ -n "$WEB_DIST_SRC" ]]; then
    log "Installing Web OS assets from ${WEB_DIST_SRC} -> ${WEB_DIST_DIR}"
    run_cmd cp -a "${WEB_DIST_SRC}/." "${WEB_DIST_DIR}/"
    run_cmd chown -R "${FDBASED_USER}:${FDBASED_USER}" "$WEB_DIST_DIR"
  fi
}

prepare_directories_and_master_key() {
  log "Initializing ${DATA_DIR} hierarchy via fdbased --init-dirs and preparing ${CONFIG_DIR}"

  run_cmd mkdir -p "$CONFIG_DIR" "$WEB_DIST_DIR"
  run_cmd "${BIN_DIR}/fdbased" --init-dirs --data-dir "$DATA_DIR"

  run_cmd chown -R "${FDBASED_USER}:${FDBASED_USER}" "$DATA_DIR"
  run_cmd chown "${FDBASED_USER}:${AGENT_USER}" \
    "${DATA_DIR}/spaces" \
    "${DATA_DIR}/sessions" \
    "${DATA_DIR}/runtime" \
    "${DATA_DIR}/runtime/sessions" \
    "${DATA_DIR}/runtime/tokens" \
    "${DATA_DIR}/shared-cache" \
    "${DATA_DIR}/skills"
  run_cmd chmod 0750 "${DATA_DIR}/backups" "${DATA_DIR}/cache" "${DATA_DIR}/git" "${DATA_DIR}/runtime/tokens"
  run_cmd chmod 0775 "${DATA_DIR}/spaces" "${DATA_DIR}/sessions" "${DATA_DIR}/runtime/sessions"

  local key_file="${DATA_DIR}/.master.key"
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] if [ ! -f %s ]; generate 32-byte hex master key -> %s (chmod 0600, chown %s:%s)\n' \
      "$key_file" "$key_file" "$FDBASED_USER" "$FDBASED_USER"
  elif [[ ! -f "$key_file" ]]; then
    log "Generating unique 32-byte master key at ${key_file} (0600)"
    local old_umask
    old_umask="$(umask)"
    umask 0177
    if command -v openssl >/dev/null 2>&1; then
      openssl rand -hex 32 > "$key_file"
    else
      od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$key_file"
      printf '\n' >> "$key_file"
    fi
    umask "$old_umask"
    chown "${FDBASED_USER}:${FDBASED_USER}" "$key_file"
    chmod 0600 "$key_file"
  else
    log "Existing ${key_file} preserved; enforcing 0600 ownership (${FDBASED_USER}:${FDBASED_USER})"
    chown "${FDBASED_USER}:${FDBASED_USER}" "$key_file"
    chmod 0600 "$key_file"
  fi
}

install_config_and_unit() {
  local env_template="${SCRIPT_DIR}/pigsty-pg17.env.example"
  local env_target="${CONFIG_DIR}/fdbase.env"
  local unit_src="${SCRIPT_DIR}/fdbased.service"
  local unit_dst="${SYSTEMD_DIR}/fdbased.service"

  [[ -f "$unit_src" ]] || die "Missing systemd unit file: ${unit_src}"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] install -m 0600 -o %s -g %s %s %s (if absent)\n' \
      "$FDBASED_USER" "$FDBASED_USER" "$env_template" "$env_target"
    printf '[dry-run] install -m 0644 %s %s\n' "$unit_src" "$unit_dst"
    printf '[dry-run] systemctl daemon-reload && systemctl enable fdbased.service\n'
    return 0
  fi

  if [[ ! -f "$env_target" && -f "$env_template" ]]; then
    install -m 0600 -o "$FDBASED_USER" -g "$FDBASED_USER" "$env_template" "$env_target"
    log "Created ${env_target} from Pigsty PG17 template (edit DB DSNs before starting)."
  else
    log "Preserving existing ${env_target}"
  fi

  install -m 0644 "$unit_src" "$unit_dst"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload
    systemctl enable fdbased.service
    log "systemd unit installed & enabled. Start with: systemctl start fdbased"
  else
    warn "systemctl not found; installed unit to ${unit_dst} without reloading."
  fi
}

main() {
  parse_args "$@"
  detect_platform
  require_root
  ensure_dual_uid_users
  install_binaries
  prepare_directories_and_master_key
  install_config_and_unit
  log "Done. Next steps: edit ${CONFIG_DIR}/fdbase.env (Pigsty Pooled + Direct DSNs), then run 'systemctl start fdbased && fdbase doctor'."
}

main "$@"
