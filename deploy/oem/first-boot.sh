#!/usr/bin/env bash
# ==============================================================================
# FDBase OEM Hardware Appliance First-Boot Initializer
# ==============================================================================
# Runs once on initial hardware power-on (`fdbase-first-boot.service`):
#   1. Initializes `/var/lib/fdbase` via `fdbased --init-dirs` with Dual-UID ownership (10001/10002)
#   2. Generates a hardware-unique 32-byte hex `.master.key` with mode 0600
#      (NEVER pre-baked into the factory golden ISO/IMG!)
#   3. Injects OEM white-label `/var/lib/fdbase/brand.json` (Zero-FOUC bilingual)
#   4. Detects LAN IPv4 + mDNS hostname, prints one-time `/setup` URL & QR code,
#      and updates `/etc/issue.d/fdbase.issue` for HDMI/serial display
#   5. Marks `/var/lib/fdbase/.first-boot-done` so subsequent reboots skip setup
#
# Usage:
#   sudo /usr/local/sbin/fdbase-first-boot.sh
#   ./deploy/oem/first-boot.sh --dry-run
# ==============================================================================

set -euo pipefail

DRY_RUN=false
FDBASED_BIN="${FDBASED_BIN:-/usr/local/bin/fdbased}"
DATA_DIR="${FDBASE_DATA_DIR:-/var/lib/fdbase}"
PORT="${FDBASE_PORT:-8080}"
BRAND_SOURCE="${FDBASE_OEM_BRAND_SOURCE:-/etc/fdbase/oem-brand.json}"
APPLIANCE_FILE="${FDBASE_APPLIANCE_FILE:-/etc/fdbase/appliance.json}"
BRAND_NAME="${FDBASE_OEM_BRAND_NAME:-FDBase Appliance}"
BRAND_NAME_ZH="${FDBASE_OEM_BRAND_NAME_ZH:-FDBase 一体机}"
DEFAULT_LOCALE="${FDBASE_OEM_DEFAULT_LOCALE:-zh-CN}"
FDBASED_USER="fdbased"
AGENT_USER="fdbase-agent"
ISSUE_FILE="/etc/issue.d/fdbase.issue"

usage() {
  cat <<'EOF'
FDBase OEM Appliance First-Boot Initializer

Usage:
  first-boot.sh [options]

Options:
  --dry-run                  Simulate all first-boot actions without modifying disk
  --fdbased-bin <path>       Path to fdbased binary (default: /usr/local/bin/fdbased)
  --data-dir <dir>           Target FDBASE_DATA_DIR (default: /var/lib/fdbase)
  --port <port>              HTTP service port for onboarding URL (default: 8080)
  --brand-source <file>      Pre-staged OEM brand.json source file (default: /etc/fdbase/oem-brand.json)
  --appliance-file <file>    Appliance descriptor JSON path (default: /etc/fdbase/appliance.json)
  --brand-name <name>        Fallback English brand name (default: FDBase Appliance)
  --brand-name-zh <name>     Fallback Chinese brand name (default: FDBase 一体机)
  --default-locale <locale>  Fallback defaultLocale (default: zh-CN)
  -h, --help                 Show this help message
EOF
}

log() {
  printf '[fdbase-first-boot] %s\n' "$*"
}

die() {
  printf '[fdbase-first-boot] ERROR: %s\n' "$*" >&2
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
      --fdbased-bin)
        [[ $# -ge 2 ]] || die "--fdbased-bin requires a path"
        FDBASED_BIN="$2"
        shift 2
        ;;
      --data-dir)
        [[ $# -ge 2 ]] || die "--data-dir requires a directory"
        DATA_DIR="$2"
        shift 2
        ;;
      --port)
        [[ $# -ge 2 ]] || die "--port requires a port number"
        PORT="$2"
        shift 2
        ;;
      --brand-source)
        [[ $# -ge 2 ]] || die "--brand-source requires a file path"
        BRAND_SOURCE="$2"
        shift 2
        ;;
      --appliance-file)
        [[ $# -ge 2 ]] || die "--appliance-file requires a file path"
        APPLIANCE_FILE="$2"
        shift 2
        ;;
      --brand-name)
        [[ $# -ge 2 ]] || die "--brand-name requires a value"
        BRAND_NAME="$2"
        shift 2
        ;;
      --brand-name-zh)
        [[ $# -ge 2 ]] || die "--brand-name-zh requires a value"
        BRAND_NAME_ZH="$2"
        shift 2
        ;;
      --default-locale)
        [[ $# -ge 2 ]] || die "--default-locale requires a value"
        DEFAULT_LOCALE="$2"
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

detect_lan_ip() {
  local ip=""
  if command -v hostname >/dev/null 2>&1; then
    # Linux `hostname -I` returns non-loopback addresses; ignore failure on BSD/macOS.
    ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
  if [[ -z "$ip" ]] && command -v ip >/dev/null 2>&1; then
    ip="$(ip route get 1.1.1.1 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="src") {print $(i+1); exit}}' || true)"
  fi
  if [[ -z "$ip" ]] && command -v ifconfig >/dev/null 2>&1; then
    ip="$(ifconfig 2>/dev/null | awk '/inet / && $2 != "127.0.0.1" {print $2; exit}' || true)"
  fi
  if [[ -z "$ip" ]]; then
    ip="127.0.0.1"
  fi
  printf '%s' "$ip"
}

detect_mdns_host() {
  local h
  h="$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo fdbase-appliance)"
  printf '%s.local' "$h"
}

prepare_data_dir() {
  log "Initializing data directory hierarchy at ${DATA_DIR} via ${FDBASED_BIN} --init-dirs"
  if [[ "$DRY_RUN" == "false" && ! -x "$FDBASED_BIN" ]]; then
    if command -v fdbased >/dev/null 2>&1; then
      FDBASED_BIN="$(command -v fdbased)"
    else
      die "fdbased binary not found at ${FDBASED_BIN} (needed for --init-dirs)"
    fi
  fi

  run_cmd "$FDBASED_BIN" --init-dirs --data-dir "$DATA_DIR"
  run_cmd mkdir -p "${DATA_DIR}/cache/updates" "${DATA_DIR}/trusted-esm"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] chown -R %s:%s %s\n' "$FDBASED_USER" "$FDBASED_USER" "$DATA_DIR"
    printf '[dry-run] chown %s:%s %s/{spaces,sessions,runtime,runtime/sessions,runtime/supervisor,runtime/tokens,shared-cache,skills}\n' \
      "$FDBASED_USER" "$AGENT_USER" "$DATA_DIR"
    printf '[dry-run] chmod 0700 %s/{backups,blobs,meetings,agents,refinery,refinery/.cache,cache/assets,cache/blobs}\n' "$DATA_DIR"
    printf '[dry-run] chmod 0750 %s/{cache,cache/updates,git,runtime,runtime/tokens,runtime/git,runtime/pids,shared-cache,skills,brand,apps,trusted-esm}\n' "$DATA_DIR"
    printf '[dry-run] chmod 0770 %s/{spaces,sessions,runtime/sessions,runtime/supervisor}\n' "$DATA_DIR"
  elif id -u "$FDBASED_USER" >/dev/null 2>&1; then
    chown -R "${FDBASED_USER}:${FDBASED_USER}" "$DATA_DIR"
    if getent group "$AGENT_USER" >/dev/null 2>&1; then
      chown "${FDBASED_USER}:${AGENT_USER}" \
        "${DATA_DIR}/spaces" \
        "${DATA_DIR}/sessions" \
        "${DATA_DIR}/runtime" \
        "${DATA_DIR}/runtime/sessions" \
        "${DATA_DIR}/runtime/supervisor" \
        "${DATA_DIR}/runtime/tokens" \
        "${DATA_DIR}/shared-cache" \
        "${DATA_DIR}/skills"
    fi
    chmod 0700 \
      "${DATA_DIR}/backups" \
      "${DATA_DIR}/blobs" \
      "${DATA_DIR}/meetings" \
      "${DATA_DIR}/agents" \
      "${DATA_DIR}/refinery" \
      "${DATA_DIR}/refinery/.cache" \
      "${DATA_DIR}/cache/assets" \
      "${DATA_DIR}/cache/blobs"
    chmod 0750 \
      "${DATA_DIR}/cache" \
      "${DATA_DIR}/cache/updates" \
      "${DATA_DIR}/git" \
      "${DATA_DIR}/runtime" \
      "${DATA_DIR}/runtime/tokens" \
      "${DATA_DIR}/runtime/git" \
      "${DATA_DIR}/runtime/pids" \
      "${DATA_DIR}/shared-cache" \
      "${DATA_DIR}/skills" \
      "${DATA_DIR}/brand" \
      "${DATA_DIR}/apps" \
      "${DATA_DIR}/trusted-esm"
    chmod 0770 "${DATA_DIR}/spaces" "${DATA_DIR}/sessions" "${DATA_DIR}/runtime/sessions" "${DATA_DIR}/runtime/supervisor"
  fi
}

generate_master_key() {
  local key_file="${DATA_DIR}/.master.key"
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] generate unique 32-byte hex key -> %s (mode 0600, owner %s:%s)\n' \
      "$key_file" "$FDBASED_USER" "$FDBASED_USER"
    return 0
  fi

  if [[ -f "$key_file" ]]; then
    log "Existing ${key_file} found; enforcing mode 0600"
    chmod 0600 "$key_file"
    if id -u "$FDBASED_USER" >/dev/null 2>&1; then
      chown "${FDBASED_USER}:${FDBASED_USER}" "$key_file"
    fi
    return 0
  fi

  log "Generating unique per-device 32-byte .master.key (0600)"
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
  chmod 0600 "$key_file"
  if id -u "$FDBASED_USER" >/dev/null 2>&1; then
    chown "${FDBASED_USER}:${FDBASED_USER}" "$key_file"
  fi
}

inject_oem_brand() {
  local brand_target="${DATA_DIR}/brand.json"
  if [[ "$DRY_RUN" == "true" ]]; then
    if [[ -f "$BRAND_SOURCE" ]]; then
      printf '[dry-run] install OEM brand from %s -> %s (mode 0644)\n' "$BRAND_SOURCE" "$brand_target"
    else
      printf '[dry-run] write default OEM bilingual brand.json (%s / %s) -> %s (mode 0644)\n' \
        "$BRAND_NAME" "$BRAND_NAME_ZH" "$brand_target"
    fi
    return 0
  fi

  if [[ -f "$brand_target" ]]; then
    log "Existing ${brand_target} preserved"
    return 0
  fi

  if [[ -f "$BRAND_SOURCE" ]]; then
    log "Injecting OEM white-label brand from ${BRAND_SOURCE} -> ${brand_target}"
    cp "$BRAND_SOURCE" "$brand_target"
  else
    log "Writing default bilingual OEM brand.json -> ${brand_target}"
    cat > "$brand_target" <<EOF
{
  "schemaVersion": "1.0",
  "brandName": "${BRAND_NAME}",
  "brandNameZh": "${BRAND_NAME_ZH}",
  "defaultLocale": "${DEFAULT_LOCALE}",
  "tagline": "Private Enterprise AI Workspace Appliance (FDBase Compatible)",
  "locales": {
    "en": {
      "brandName": "${BRAND_NAME}",
      "tagline": "Private Enterprise AI Workspace Appliance (FDBase Compatible)"
    },
    "zh-CN": {
      "brandName": "${BRAND_NAME_ZH}",
      "tagline": "开箱即用的企业级私有 AI 工作台一体机（FDBase 开放标准）"
    }
  },
  "ecosystem": "FDBase",
  "designSystem": {
    "id": "TN-BRAND-111",
    "name": "Tone UI",
    "version": "12.0.0",
    "canvas": "sand",
    "accentPreset": "obsidian",
    "fontPreset": "misans",
    "density": "default"
  },
  "palette": {
    "mode": "monochrome-neutral",
    "canvasLight": "#f7f7f5",
    "canvasDark": "#111110",
    "surfaceLight": "#ffffff",
    "surfaceDark": "#191918",
    "borderLight": "#e6e6e1",
    "borderDark": "#252522",
    "accentColor": "#1a1a17",
    "accentColorDark": "#eeeeec",
    "inkMutedLight": "#504f4a",
    "inkMutedDark": "#b3b1a9"
  },
  "desktop": {
    "appId": "com.fdbase.desktop",
    "protocolScheme": "fdbase",
    "otaFeedUrl": "",
    "requireSignedProcessTap": true
  }
}
EOF
  fi

  chmod 0644 "$brand_target"
  if id -u "$FDBASED_USER" >/dev/null 2>&1; then
    chown "${FDBASED_USER}:${FDBASED_USER}" "$brand_target"
  fi
}

write_appliance_descriptor() {
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] write OEM appliance descriptor -> %s (mode 0644, preserving if present)\n' "$APPLIANCE_FILE"
    return 0
  fi

  if [[ -f "$APPLIANCE_FILE" ]]; then
    log "Existing ${APPLIANCE_FILE} preserved"
    return 0
  fi

  local appliance_dir arch host_name initialized_at
  appliance_dir="$(dirname "$APPLIANCE_FILE")"
  arch="$(uname -m 2>/dev/null || echo unknown)"
  host_name="$(hostname -s 2>/dev/null || echo fdbase-appliance)"
  initialized_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

  mkdir -p "$appliance_dir"
  log "Writing OEM appliance descriptor -> ${APPLIANCE_FILE}"
  cat > "$APPLIANCE_FILE" <<EOF
{
  "schemaVersion": "1.0",
  "deployMode": "oem",
  "applianceType": "hardware",
  "hostname": "${host_name}",
  "arch": "${arch}",
  "brandName": "${BRAND_NAME}",
  "brandNameZh": "${BRAND_NAME_ZH}",
  "releaseRoot": "/opt/fdbase",
  "updaterSocket": "/run/fdbase-updater/updater.sock",
  "avahiService": "/etc/avahi/services/fdbase.service",
  "initializedAt": "${initialized_at}"
}
EOF
  chmod 0644 "$APPLIANCE_FILE"
}

render_onboarding_banner() {
  local lan_ip mdns_host setup_url mdns_url
  lan_ip="$(detect_lan_ip)"
  mdns_host="$(detect_mdns_host)"
  setup_url="http://${lan_ip}:${PORT}/setup"
  mdns_url="http://${mdns_host}:${PORT}/setup"

  printf '\n'
  printf '====================================================================\n'
  printf '  %s (%s) — First-Boot Onboarding Ready\n' "$BRAND_NAME" "$BRAND_NAME_ZH"
  printf '====================================================================\n'
  printf '  One-time Setup URL (LAN IP) : %s\n' "$setup_url"
  printf '  One-time Setup URL (mDNS)   : %s\n' "$mdns_url"
  printf '  Desktop Auto-Discovery      : _fdbase._tcp.local (port %s)\n' "$PORT"
  printf '  Master Key Path             : %s/.master.key (mode 0600)\n' "$DATA_DIR"
  printf '====================================================================\n'

  if command -v qrencode >/dev/null 2>&1; then
    printf '\nScan QR code on LAN to open /setup:\n\n'
    qrencode -t ANSIUTF8 -m 2 "$setup_url" || true
    printf '\n'
  else
    printf '  [QR] Install `qrencode` in the OEM image to render an ANSI QR code.\n'
    printf '  [QR] Target URL: %s\n\n' "$setup_url"
  fi

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] write console login banner -> %s\n' "$ISSUE_FILE"
    printf '[dry-run] mark first-boot complete -> %s/.first-boot-done\n' "$DATA_DIR"
    return 0
  fi

  if [[ -d "$(dirname "$ISSUE_FILE")" ]]; then
    cat > "$ISSUE_FILE" <<EOF

${BRAND_NAME} (${BRAND_NAME_ZH}) — FDBase Appliance
  Web Setup : ${setup_url}
  mDNS URL  : ${mdns_url}

EOF
  fi

  date -u +"%Y-%m-%dT%H:%M:%SZ" > "${DATA_DIR}/.first-boot-done"
  chmod 0644 "${DATA_DIR}/.first-boot-done"
  if id -u "$FDBASED_USER" >/dev/null 2>&1; then
    chown "${FDBASED_USER}:${FDBASED_USER}" "${DATA_DIR}/.first-boot-done"
  fi
}

main() {
  parse_args "$@"
  if [[ "$DRY_RUN" == "false" && "$(id -u)" -ne 0 ]]; then
    die "first-boot.sh must run as root (or pass --dry-run to preview)"
  fi
  if [[ "$DRY_RUN" == "false" && -f "${DATA_DIR}/.first-boot-done" ]]; then
    log "First-boot already completed (${DATA_DIR}/.first-boot-done exists); exiting."
    exit 0
  fi

  prepare_data_dir
  generate_master_key
  inject_oem_brand
  write_appliance_descriptor
  render_onboarding_banner
  log "OEM first-boot initialization complete."
}

main "$@"
