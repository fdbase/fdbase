#!/usr/bin/env bash
# ==============================================================================
# FDBase Rust Installer — Atomic, SHA-256 Verified, Non-Disruptive Upgrade
# ==============================================================================
# Usage:
#   curl -fsSL https://releases.fdbase.com/install.sh | bash
#   ./deploy/install.sh [options]
#
# Options:
#   --base-url <url>   Release mirror base URL (default: https://releases.fdbase.com)
#   --version <ver>    Release SemVer to install (default: 0.1.0)
#   --bin-dir <dir>    Target binary directory (default: /usr/local/bin as root, else ~/.local/bin)
#   --no-service       Skip systemd / launchd reload after binary replacement
#   -h, --help         Show this help message
#
# Environment Overrides:
#   FDBASE_BASE_URL, FDBASE_VERSION, FDBASE_BIN_DIR, FDBASE_NO_SERVICE=1
# ==============================================================================

set -euo pipefail

DEFAULT_VERSION="1.0.0"
BASE_URL="${FDBASE_BASE_URL:-https://releases.fdbase.com}"
VERSION="${FDBASE_VERSION:-${DEFAULT_VERSION}}"
BIN_DIR="${FDBASE_BIN_DIR:-}"
NO_SERVICE="${FDBASE_NO_SERVICE:-0}"

say() {
  printf '==> %s\n' "$*"
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<EOF
FDBase Rust Installer

Usage:
  $0 [options]

Options:
  --base-url <url>   Release base URL (default: ${BASE_URL})
  --version <ver>    Release version without or with leading v (default: ${DEFAULT_VERSION})
  --bin-dir <dir>    Installation directory (default: /usr/local/bin as root, else ~/.local/bin)
  --no-service       Do not trigger systemd/launchd service reload
  -h, --help         Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url)
      [[ $# -ge 2 && -n "${2:-}" ]] || die "option '$1' requires a URL argument"
      BASE_URL="$2"
      shift 2
      ;;
    --base-url=*)
      BASE_URL="${1#*=}"
      [[ -n "$BASE_URL" ]] || die "option '--base-url' requires a non-empty URL"
      shift
      ;;
    --version)
      [[ $# -ge 2 && -n "${2:-}" ]] || die "option '$1' requires a version argument"
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      [[ -n "$VERSION" ]] || die "option '--version' requires a non-empty version"
      shift
      ;;
    --bin-dir)
      [[ $# -ge 2 && -n "${2:-}" ]] || die "option '$1' requires a directory argument"
      BIN_DIR="$2"
      shift 2
      ;;
    --bin-dir=*)
      BIN_DIR="${1#*=}"
      [[ -n "$BIN_DIR" ]] || die "option '--bin-dir' requires a non-empty directory"
      shift
      ;;
    --no-service)
      NO_SERVICE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

detect_os() {
  case "$(uname -s)" in
    Linux) printf 'linux' ;;
    Darwin) printf 'darwin' ;;
    *) die "unsupported operating system: $(uname -s) (expected Linux or Darwin)" ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) printf 'amd64' ;;
    aarch64|arm64) printf 'arm64' ;;
    *) die "unsupported CPU architecture: $(uname -m) (expected amd64 or arm64)" ;;
  esac
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  else
    die "neither sha256sum nor shasum is available to verify artifact integrity"
  fi
}

# Atomically replace $2 with $1 via same-directory cp + chmod + mv (POSIX rename(2)).
# Running binaries are never overwritten in place, preventing ETXTBSY and partial writes.
atomic_place() {
  local src="$1"
  local dst="$2"
  local dst_dir
  dst_dir="$(dirname "$dst")"
  mkdir -p "$dst_dir"
  local staged="${dst}.new.$$"
  rm -f "$staged"
  cp "$src" "$staged"
  chmod 0755 "$staged"
  mv -f "$staged" "$dst"
}

reload_service() {
  local os="$1"
  local installed_bin="$2"

  if [[ "$NO_SERVICE" == "1" ]]; then
    return 0
  fi

  if [[ "$os" == "linux" ]]; then
    if command -v systemctl >/dev/null 2>&1; then
      if [[ "$(id -u)" == "0" ]] && systemctl is-active --quiet fdbased.service 2>/dev/null; then
        systemctl reload-or-restart fdbased.service && say "Reloaded systemd service fdbased.service"
      elif systemctl --user is-active --quiet fdbased.service 2>/dev/null; then
        systemctl --user reload-or-restart fdbased.service && say "Reloaded user systemd service fdbased.service"
      fi
    fi
  elif [[ "$os" == "darwin" ]]; then
    if command -v launchctl >/dev/null 2>&1; then
      local user_plist="${HOME}/Library/LaunchAgents/com.fdbase.fdbased.plist"
      local sys_plist="/Library/LaunchDaemons/com.fdbase.fdbased.plist"
      if [[ -f "$user_plist" ]] && grep -qF "$installed_bin" "$user_plist" 2>/dev/null; then
        launchctl kickstart -k "gui/$(id -u)/com.fdbase.fdbased" >/dev/null 2>&1 && say "Reloaded launchd agent com.fdbase.fdbased" || true
      elif [[ "$(id -u)" == "0" && -f "$sys_plist" ]] && grep -qF "$installed_bin" "$sys_plist" 2>/dev/null; then
        launchctl kickstart -k "system/com.fdbase.fdbased" >/dev/null 2>&1 && say "Reloaded launchd daemon com.fdbase.fdbased" || true
      fi
    fi
  fi
}

command -v curl >/dev/null 2>&1 || die "curl is required"
command -v tar >/dev/null 2>&1 || die "tar is required"

OS="$(detect_os)"
ARCH="$(detect_arch)"
VER="${VERSION#v}"
if [[ ! "$VER" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  die "invalid SemVer version '${VERSION}'"
fi

if [[ -z "$BIN_DIR" ]]; then
  if [[ "$(id -u)" == "0" ]]; then
    BIN_DIR="/usr/local/bin"
  else
    BIN_DIR="${HOME}/.local/bin"
  fi
fi

BASE_URL="${BASE_URL%/}"
ASSET="fdbase-v${VER}-${OS}-${ARCH}.tar.gz"
ASSET_URL="${BASE_URL}/v${VER}/${ASSET}"
SHA_URL="${ASSET_URL}.sha256"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

say "Downloading ${ASSET} (${OS}/${ARCH})"
curl -fsSL -o "${TMP_DIR}/${ASSET}" "${ASSET_URL}" || die "failed to download ${ASSET_URL}"
curl -fsSL -o "${TMP_DIR}/${ASSET}.sha256" "${SHA_URL}" || die "failed to download checksum ${SHA_URL}"

EXPECTED_SHA="$(awk '{print tolower($1); exit}' "${TMP_DIR}/${ASSET}.sha256")"
if [[ ! "$EXPECTED_SHA" =~ ^[0-9a-f]{64}$ ]]; then
  die "invalid SHA-256 checksum file format from ${SHA_URL}"
fi

ACTUAL_SHA="$(compute_sha256 "${TMP_DIR}/${ASSET}")"
if [[ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]]; then
  die "SHA-256 checksum mismatch for ${ASSET} (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}); existing binaries left untouched"
fi
say "Verified SHA-256 (${ACTUAL_SHA})"

EXTRACT_DIR="${TMP_DIR}/extract"
mkdir -p "$EXTRACT_DIR"
tar -xzf "${TMP_DIR}/${ASSET}" -C "$EXTRACT_DIR"

find_binary() {
  local name="$1"
  if [[ -f "${EXTRACT_DIR}/${name}" ]]; then
    printf '%s' "${EXTRACT_DIR}/${name}"
  else
    find "$EXTRACT_DIR" -maxdepth 2 -type f -name "$name" | head -n 1
  fi
}

FDBASED_SRC="$(find_binary "fdbased")"
[[ -n "$FDBASED_SRC" && -f "$FDBASED_SRC" ]] || die "archive ${ASSET} does not contain 'fdbased' binary"

atomic_place "$FDBASED_SRC" "${BIN_DIR}/fdbased"

for extra in fdbase-cli fdbase-updater-bin; do
  extra_src="$(find_binary "$extra")"
  if [[ -n "$extra_src" && -f "$extra_src" ]]; then
    atomic_place "$extra_src" "${BIN_DIR}/${extra}"
  fi
done

INSTALLED_VERSION="$("${BIN_DIR}/fdbased" --version 2>/dev/null || "${BIN_DIR}/fdbased" version 2>/dev/null || printf 'unknown')"
say "Installed ${INSTALLED_VERSION} to ${BIN_DIR}/fdbased"

reload_service "$OS" "${BIN_DIR}/fdbased"

case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *) say "Add ${BIN_DIR} to your PATH: export PATH=\"${BIN_DIR}:\$PATH\"" ;;
esac
