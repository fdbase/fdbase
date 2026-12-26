#!/usr/bin/env bash
# ==============================================================================
# FDBase Native Linux (systemd + Pigsty PG17) A/B Atomic Installer & Lifecycle Tool
# ==============================================================================
# Features:
#   - Architecture validation (amd64 / arm64)
#   - Dual-UID account creation: fdbased (10001) & fdbase-agent (10002)
#   - Immutable A/B versioned layout under /opt/fdbase/releases/<ver>/ covering
#     core binaries (fdbased, fdbase, fdbase-conformance, optional fdbase-updater)
#     plus bundled web/dist, switched via atomic `rename(2)` (`ln -sfn` + `mv -Tf`)
#     on /opt/fdbase/current and /opt/fdbase/previous
#   - Compatibility symlinks in /usr/local/bin/* & /usr/share/fdbase/web
#   - Single-source-of-truth /var/lib/fdbase initialization via `fdbased --init-dirs`,
#     strict 0750 fdbased:fdbased isolation on cache/updates, & 0600 .master.key
#   - Subcommands: install (default), upgrade, rollback, restore <backup>
#   - Pre-upgrade disk check (>=500MB), real PG17 `pg_dump`, `--migrate-only`
#     dropped to UID 10001, Avahi mDNS TXT refresh, & 60s `/api/v1/readyz` watchdog
#     with automatic rollback to `previous` on failure
#   - Full --dry-run mode for safe CI & operator preview
#
# Usage:
#   sudo ./deploy/systemd/install.sh
#   ./deploy/systemd/install.sh --dry-run
#   sudo ./deploy/systemd/install.sh upgrade --version 0.4.0
#   sudo ./deploy/systemd/install.sh rollback
#   sudo ./deploy/systemd/install.sh restore /var/lib/fdbase/backups/pre-upgrade-v0.4.0.dump
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ACTION="install"
DRY_RUN=false
SKIP_BACKUP=false
ENABLE_UPDATER=false
VERSION="${FDBASE_VERSION:-0.10.0}"
RELEASE_BASE_URL="${FDBASE_RELEASE_BASE_URL:-https://github.com/fdbase/fdbase/releases/download}"
ROOT_KEY_OVERRIDE="${FDBASE_ROOT_KEY:-}"
VERIFY_FILE=""
VERIFY_SIG=""
FROM_LOCAL=""
WEB_DIST_SRC=""
SEED_PLUGINS_SRC=""
RESTORE_FILE=""
RELEASE_ROOT="/opt/fdbase"
BIN_DIR="/usr/local/bin"
DATA_DIR="/var/lib/fdbase"
CONFIG_DIR="/etc/fdbase"
WEB_DIST_DIR="/usr/share/fdbase/web"
SYSTEMD_DIR="/etc/systemd/system"
AVAHI_SERVICE_FILE="/etc/avahi/services/fdbase.service"
FDBASED_USER="fdbased"
FDBASED_UID="10001"
FDBASED_GID="10001"
AGENT_USER="fdbase-agent"
AGENT_UID="10002"
AGENT_GID="10002"
WATCHDOG_TIMEOUT="${FDBASE_UPGRADE_TIMEOUT:-60}"
MIN_DISK_MB=500
RETAIN_RELEASES=3

usage() {
  cat <<'EOF'
FDBase Native Linux systemd Installer & A/B Atomic Lifecycle Manager (Pigsty PG17 Ready)

Usage:
  install.sh [install|upgrade|rollback|restore <backup>] [options]

Subcommands:
  install                  Fresh or idempotent A/B install (default when omitted)
  upgrade                  Atomic A/B upgrade with pg_dump, --migrate-only & readyz watchdog
  rollback                 Atomically switch /opt/fdbase/current back to /opt/fdbase/previous
  restore <backup-file>    Stop fdbased, restore PostgreSQL backup (preserving .master.key), restart

Options:
  --dry-run                Print all actions without modifying the system
  --version <ver>          Release version to install (default: 0.10.0)
  --from-local <dir>       Install prebuilt binaries from local directory
  --web-dist <dir>         Copy Web OS static dist directory into release web/dist
  --seed-plugins-dir <dir> Pre-stage workspace-*.fdbpkg seed bundles into <release-root>/seed-plugins
  --release-root <dir>     A/B versioned release root (default: /opt/fdbase)
  --bin-dir <dir>          Compatibility symlink bin directory (default: /usr/local/bin)
  --data-dir <dir>         Data directory (default: /var/lib/fdbase)
  --config-dir <dir>       Config directory (default: /etc/fdbase)
  --timeout <seconds>      Watchdog /api/v1/readyz timeout in seconds (default: 60)
  --root-key <id=hex>      Override pinned Ed25519 root public key (defaults to compiled-in FDBase roots)
  --skip-backup            Skip pre-upgrade pg_dump snapshot (upgrade only; NOT recommended)
  --enable-updater         Enable socket-activated fdbase-updater.socket for Web 1-Click upgrades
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
  if [[ $# -gt 0 ]]; then
    case "$1" in
      install|upgrade|rollback|restore)
        ACTION="$1"
        shift
        if [[ "$ACTION" == "restore" && $# -gt 0 && "$1" != -* ]]; then
          RESTORE_FILE="$1"
          shift
        fi
        ;;
    esac
  fi

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dry-run)
        DRY_RUN=true
        shift
        ;;
      --skip-backup)
        SKIP_BACKUP=true
        shift
        ;;
      --enable-updater)
        ENABLE_UPDATER=true
        shift
        ;;
      --version)
        [[ $# -ge 2 ]] || die "--version requires a value"
        VERSION="${2#v}"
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
      --seed-plugins-dir)
        [[ $# -ge 2 ]] || die "--seed-plugins-dir requires a directory"
        SEED_PLUGINS_SRC="$2"
        shift 2
        ;;
      --release-root)
        [[ $# -ge 2 ]] || die "--release-root requires a directory"
        RELEASE_ROOT="$2"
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
      --timeout)
        [[ $# -ge 2 ]] || die "--timeout requires a positive integer"
        WATCHDOG_TIMEOUT="$2"
        shift 2
        ;;
      --root-key)
        [[ $# -ge 2 ]] || die "--root-key requires <id=hex>"
        ROOT_KEY_OVERRIDE="$2"
        shift 2
        ;;
      --verify-sig)
        [[ $# -ge 3 ]] || die "--verify-sig requires <payload-file> <sig-file>"
        ACTION="verify-sig"
        VERIFY_FILE="$2"
        VERIFY_SIG="$3"
        shift 3
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        if [[ "$ACTION" == "restore" && -z "$RESTORE_FILE" && "$1" != -* ]]; then
          RESTORE_FILE="$1"
          shift
        else
          die "Unknown option: $1 (use --help for usage)"
        fi
        ;;
    esac
  done

  if [[ "$ACTION" == "restore" && -z "$RESTORE_FILE" ]]; then
    if [[ "$DRY_RUN" == "true" ]]; then
      RESTORE_FILE="${DATA_DIR}/backups/example.dump"
    else
      die "restore requires a <backup-file> path"
    fi
  fi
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

  log "Detected platform: action=${ACTION} os=${raw_os} arch=${ARCH} version=${VERSION} dry_run=${DRY_RUN}"
}

require_root() {
  if [[ "$DRY_RUN" == "true" ]]; then
    return 0
  fi
  if [[ "$(id -u)" -ne 0 ]]; then
    die "This installer must be run as root (try: sudo $0)"
  fi
}

check_disk_space() {
  local target_dir="$1"
  local check_path="$target_dir"
  while [[ ! -d "$check_path" && "$check_path" != "/" ]]; do
    check_path="$(dirname "$check_path")"
  done
  local avail_mb
  avail_mb="$(df -Pm "$check_path" | awk 'NR==2 {print $4}')"
  if [[ -z "$avail_mb" || ! "$avail_mb" =~ ^[0-9]+$ ]]; then
    warn "Unable to determine free disk space for ${check_path}"
    return 0
  fi
  log "Disk space check (${check_path}): ${avail_mb} MB available (minimum required: ${MIN_DISK_MB} MB)"
  if (( avail_mb < MIN_DISK_MB )); then
    if [[ "$DRY_RUN" == "true" ]]; then
      warn "[dry-run] Available disk ${avail_mb} MB < ${MIN_DISK_MB} MB"
    else
      die "Insufficient disk space (${avail_mb} MB < ${MIN_DISK_MB} MB) on ${check_path}"
    fi
  fi
}

read_env_file_var() {
  local key="$1"
  local fallback="${2:-}"
  local env_file="${CONFIG_DIR}/fdbase.env"
  if [[ -n "${!key:-}" ]]; then
    printf '%s' "${!key}"
    return 0
  fi
  if [[ -f "$env_file" ]]; then
    local val
    val="$(awk -F= -v k="$key" '$0 ~ "^[[:space:]]*" k "=" {sub(/^[^=]*=/, ""); gsub(/^[[:space:]"\x27]+|[[:space:]"\x27]+$/, ""); print; exit}' "$env_file")"
    if [[ -n "$val" ]]; then
      printf '%s' "$val"
      return 0
    fi
  fi
  printf '%s' "$fallback"
}

run_as_fdbased() {
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] run as %s: %s\n' "$FDBASED_USER" "$*"
    return 0
  fi
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$FDBASED_USER" -- "$@"
  else
    su -s /bin/sh "$FDBASED_USER" -c "$(printf '%q ' "$@")"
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
    printf '[dry-run] usermod -aG %s %s\n' "$AGENT_USER" "$FDBASED_USER"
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
  usermod -aG "$AGENT_USER" "$FDBASED_USER"
}

# Atomically replace a symlink via temp symlink + `mv -Tf` (single kernel rename(2) on Linux).
atomic_symlink() {
  local target="$1"
  local link_path="$2"
  local link_dir tmp_link
  link_dir="$(dirname "$link_path")"
  tmp_link="${link_dir}/.$(basename "$link_path").tmp.$$"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] ln -sfn %s %s && mv -Tf %s %s (atomic rename(2))\n' \
      "$target" "$tmp_link" "$tmp_link" "$link_path"
    return 0
  fi

  mkdir -p "$link_dir"
  ln -sfn "$target" "$tmp_link"
  if mv -Tf "$tmp_link" "$link_path" 2>/dev/null; then
    return 0
  fi
  # Fallback for non-GNU mv (e.g. BSD/BusyBox)
  rm -f "$tmp_link"
  ln -sfn "$target" "$link_path"
}

# Fail-closed two-tier Ed25519 verification (Root -> ReleaseKeyCert -> Detached Signature).
# Pinned root keys MUST match server/internal/platform/updater/verify.go DefaultRootKeys().
verify_ed25519_detached_file() {
  local payload_file="$1"
  local sig_file="$2"
  [[ -f "$payload_file" ]] || die "Signed payload file missing: ${payload_file}"
  [[ -f "$sig_file" ]] || die "Ed25519 signature file missing (fail-closed): ${sig_file}"

  local default_roots="fdbase-root-2026-primary=3f3ca1221b09df4f3fff51bc1aeee9de6e1c2ba4ac955f0571778e15fc43adc4,fdbase-root-2026-backup=7c7875767cc310245dfc9188404cdbae62d8e2594bc021626d27c51a4f2d9812"
  local roots_spec="${ROOT_KEY_OVERRIDE:-$default_roots}"

  if command -v node >/dev/null 2>&1; then
    node - "$payload_file" "$sig_file" "$roots_spec" <<'NODE' || die "Ed25519 signature verification FAILED for ${payload_file}"
const crypto = require("node:crypto");
const fs = require("node:fs");
const [payloadPath, sigPath, rootsSpec] = process.argv.slice(2);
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
const payload = fs.readFileSync(payloadPath);
const env = JSON.parse(fs.readFileSync(sigPath, "utf8"));
if (!env || typeof env !== "object" || !env.key_cert) throw new Error("missing key_cert");
if (!env.key_id || env.key_id !== env.key_cert.key_id) throw new Error("key_id mismatch");
const rootRaw = roots.get(String(env.key_cert.root_key_id || "").trim());
if (!rootRaw) throw new Error(`untrusted root_key_id: ${env.key_cert.root_key_id}`);
const relPubRaw = decodeKeyOrSig(env.key_cert.public_key, 32);
const rootSigRaw = decodeKeyOrSig(env.key_cert.root_signature, 64);
const certPayload = Buffer.from(JSON.stringify({
  domain: "fdbase-release-key-cert-v1",
  key_id: String(env.key_cert.key_id).trim(),
  public_key: relPubRaw.toString("hex"),
  not_before: fmtRFC3339(env.key_cert.not_before),
  not_after: fmtRFC3339(env.key_cert.not_after),
  root_key_id: String(env.key_cert.root_key_id).trim(),
}), "utf8");
const rootPub = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, rootRaw]), format: "der", type: "spki" });
if (!crypto.verify(null, certPayload, rootPub, rootSigRaw)) throw new Error("root_signature verification failed");
const nb = Date.parse(env.key_cert.not_before);
const na = Date.parse(env.key_cert.not_after);
const now = Date.now();
if (Number.isNaN(nb) || Number.isNaN(na) || na < nb || now < nb || now > na) throw new Error("key_cert expired or not yet valid");
if (env.payload_sha256) {
  const actual = crypto.createHash("sha256").update(payload).digest("hex");
  if (actual !== env.payload_sha256) throw new Error("payload_sha256 mismatch");
}
const relPub = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, relPubRaw]), format: "der", type: "spki" });
const sigRaw = decodeKeyOrSig(env.signature, 64);
if (!crypto.verify(null, payload, relPub, sigRaw)) throw new Error("ed25519 signature verification failed");
NODE
    return 0
  fi

  if command -v python3 >/dev/null 2>&1 && command -v openssl >/dev/null 2>&1; then
    python3 - "$payload_file" "$sig_file" "$roots_spec" <<'PY' || die "Ed25519 signature verification FAILED for ${payload_file}"
import base64, datetime, hashlib, json, os, subprocess, sys, tempfile
payload_path, sig_path, roots_spec = sys.argv[1:4]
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
    dt = datetime.datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    return dt.astimezone(datetime.timezone.utc)

def fmt_rfc3339(raw):
    return parse_utc(raw).strftime("%Y-%m-%dT%H:%M:%SZ")

def verify_ed25519(pub_raw, msg_bytes, sig_bytes):
    with tempfile.TemporaryDirectory() as td:
        pub_p = os.path.join(td, "pub.der")
        msg_p = os.path.join(td, "msg.bin")
        sig_p = os.path.join(td, "sig.bin")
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

payload = open(payload_path, "rb").read()
env = json.loads(open(sig_path, "r", encoding="utf-8").read())
cert = env.get("key_cert")
if not cert or env.get("key_id") != cert.get("key_id"):
    raise SystemExit("missing key_cert or key_id mismatch")
root_id = str(cert.get("root_key_id", "")).strip()
if root_id not in roots:
    raise SystemExit(f"untrusted root_key_id: {root_id}")
rel_pub = decode_key_or_sig(cert["public_key"], 32)
root_sig = decode_key_or_sig(cert["root_signature"], 64)
cert_payload = json.dumps({
    "domain": "fdbase-release-key-cert-v1",
    "key_id": str(cert["key_id"]).strip(),
    "public_key": rel_pub.hex(),
    "not_before": fmt_rfc3339(cert["not_before"]),
    "not_after": fmt_rfc3339(cert["not_after"]),
    "root_key_id": root_id,
}, separators=(",", ":")).encode("utf-8")
verify_ed25519(roots[root_id], cert_payload, root_sig)
now = datetime.datetime.now(datetime.timezone.utc)
nb, na = parse_utc(cert["not_before"]), parse_utc(cert["not_after"])
if na < nb or now < nb or now > na:
    raise SystemExit("key_cert expired or not yet valid")
if env.get("payload_sha256") and hashlib.sha256(payload).hexdigest() != env["payload_sha256"]:
    raise SystemExit("payload_sha256 mismatch")
verify_ed25519(rel_pub, payload, decode_key_or_sig(env["signature"], 64))
PY
    return 0
  fi

  die "Ed25519 signature verification requires 'node' or 'python3'+'openssl' (fail-closed)"
}

stage_release() {
  local ver="$1"
  local release_dir="${RELEASE_ROOT}/releases/${ver}"
  local rel_bin="${release_dir}/bin"
  local rel_web="${release_dir}/web/dist"
  local seed_dir="${RELEASE_ROOT}/seed-plugins"

  log "Staging FDBase release v${ver} into immutable A/B slot ${release_dir} (arch=${ARCH})"
  run_cmd mkdir -p "$rel_bin" "$rel_web" "$seed_dir" "$BIN_DIR" "$(dirname "$WEB_DIST_DIR")"

  if [[ -n "$FROM_LOCAL" ]]; then
    for bin in fdbased fdbase; do
      if [[ "$DRY_RUN" == "false" && ! -f "${FROM_LOCAL}/${bin}" ]]; then
        die "Missing local binary: ${FROM_LOCAL}/${bin}"
      fi
      run_cmd install -m 0755 "${FROM_LOCAL}/${bin}" "${rel_bin}/${bin}"
    done
    for opt_bin in fdbase-conformance fdbase-updater; do
      if [[ -f "${FROM_LOCAL}/${opt_bin}" ]]; then
        run_cmd install -m 0755 "${FROM_LOCAL}/${opt_bin}" "${rel_bin}/${opt_bin}"
      fi
    done
  else
    local tarball="fdbase_${VERSION}_linux_${ARCH}.tar.gz"
    local url="${RELEASE_BASE_URL}/v${ver}/${tarball}"
    local sums_url="${RELEASE_BASE_URL}/v${ver}/SHA256SUMS"
    local sums_sig_url="${RELEASE_BASE_URL}/v${ver}/SHA256SUMS.sig"
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] curl -fsSL %s -o /tmp/%s\n' "$url" "$tarball"
      printf '[dry-run] curl -fsSL %s -o /tmp/SHA256SUMS && curl -fsSL %s -o /tmp/SHA256SUMS.sig\n' "$sums_url" "$sums_sig_url"
      printf '[dry-run] verify Ed25519 Root->KeyCert->Release signature on SHA256SUMS.sig, then verify sha256 of %s\n' "$tarball"
      printf '[dry-run] tar -xzf /tmp/%s -C /tmp/fdbase-release && install -m 0755 fdbased fdbase fdbase-conformance %s/\n' "$tarball" "$rel_bin"
      printf '[dry-run] install -m 0755 install.sh %s/install.sh (plus systemd unit templates -> %s/systemd/)\n' "$release_dir" "$release_dir"
      printf '[dry-run] sync bundled web/dist -> %s (if --web-dist not set)\n' "$rel_web"
    else
      local tmpdir
      tmpdir="$(mktemp -d "${RELEASE_ROOT}/.stage.XXXXXX")"
      trap 'rm -rf "$tmpdir"' RETURN
      curl -fsSL "$url" -o "${tmpdir}/${tarball}"
      if command -v sha256sum >/dev/null 2>&1; then
        curl -fsSL "$sums_url" -o "${tmpdir}/SHA256SUMS"
        curl -fsSL "$sums_sig_url" -o "${tmpdir}/SHA256SUMS.sig" \
          || die "Failed to download Ed25519 signature ${sums_sig_url} (fail-closed)"
        verify_ed25519_detached_file "${tmpdir}/SHA256SUMS" "${tmpdir}/SHA256SUMS.sig"
        (cd "$tmpdir" && grep "  ${tarball}\$" SHA256SUMS | sha256sum -c -) \
          || die "SHA256SUMS verification failed for ${tarball}"
      else
        die "sha256sum is required to verify release archive integrity (fail-closed)"
      fi
      tar -xzf "${tmpdir}/${tarball}" -C "$tmpdir"
      for req_bin in fdbased fdbase; do
        if [[ -f "${tmpdir}/bin/${req_bin}" ]]; then
          install -m 0755 "${tmpdir}/bin/${req_bin}" "${rel_bin}/${req_bin}"
        elif [[ -f "${tmpdir}/${req_bin}" ]]; then
          install -m 0755 "${tmpdir}/${req_bin}" "${rel_bin}/${req_bin}"
        else
          die "Release archive ${tarball} missing required binary ${req_bin}"
        fi
      done
      for opt_bin in fdbase-conformance fdbase-updater; do
        if [[ -f "${tmpdir}/bin/${opt_bin}" ]]; then
          install -m 0755 "${tmpdir}/bin/${opt_bin}" "${rel_bin}/${opt_bin}"
        elif [[ -f "${tmpdir}/${opt_bin}" ]]; then
          install -m 0755 "${tmpdir}/${opt_bin}" "${rel_bin}/${opt_bin}"
        fi
      done
      if [[ -f "${tmpdir}/install.sh" ]]; then
        install -m 0755 "${tmpdir}/install.sh" "${release_dir}/install.sh"
      fi
      if [[ -f "${tmpdir}/workspace-suite.lock.json" ]]; then
        install -m 0644 "${tmpdir}/workspace-suite.lock.json" "${release_dir}/workspace-suite.lock.json"
        install -m 0644 "${tmpdir}/workspace-suite.lock.json" "${seed_dir}/workspace-suite.lock.json"
      fi
      if [[ -d "${tmpdir}/seed-plugins" ]]; then
        for pkg in "${tmpdir}/seed-plugins"/*.fdbpkg; do
          [[ -f "$pkg" ]] || continue
          install -m 0644 "$pkg" "${seed_dir}/$(basename "$pkg")"
        done
      fi
      if [[ -d "${tmpdir}/systemd" ]]; then
        mkdir -p "${release_dir}/systemd"
        cp -a "${tmpdir}/systemd/." "${release_dir}/systemd/"
      fi
      if [[ -z "$WEB_DIST_SRC" && -d "${tmpdir}/web/dist" ]]; then
        log "Installing bundled Web OS assets -> ${rel_web}"
        rm -rf "$rel_web"
        mkdir -p "$rel_web"
        cp -a "${tmpdir}/web/dist/." "${rel_web}/"
      fi
    fi
  fi

  if [[ -n "$WEB_DIST_SRC" ]]; then
    log "Installing Web OS assets from ${WEB_DIST_SRC} -> ${rel_web}"
    run_cmd rm -rf "$rel_web"
    run_cmd mkdir -p "$rel_web"
    run_cmd cp -a "${WEB_DIST_SRC}/." "${rel_web}/"
  fi

  # Guarantee /opt/fdbase/releases/<ver>/install.sh (and systemd templates) are always staged
  # so /opt/fdbase/current/install.sh upgrade works reliably across fresh, local, and upgrade paths.
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] ensure %s/install.sh is staged (mode 0755)\n' "$release_dir"
  else
    if [[ ! -x "${release_dir}/install.sh" && -f "${BASH_SOURCE[0]}" ]]; then
      install -m 0755 "${BASH_SOURCE[0]}" "${release_dir}/install.sh"
    fi
    if [[ ! -d "${release_dir}/systemd" ]]; then
      for cand_dir in "${SCRIPT_DIR}/systemd" "${SCRIPT_DIR}"; do
        if [[ -f "${cand_dir}/fdbased.service" && -f "${cand_dir}/fdbase-agent-supervisor.service" ]]; then
          mkdir -p "${release_dir}/systemd"
          for asset in \
            fdbased.service \
            fdbase-agent-supervisor.service \
            fdbase-plugin-supervisor.service \
            fdbase-dify-runtime.service \
            fdbase-js-connectors.service \
            fdbase-updater.service \
            fdbase-updater.socket \
            pigsty-pg17.env.example; do
            if [[ -f "${cand_dir}/${asset}" ]]; then
              install -m 0644 "${cand_dir}/${asset}" "${release_dir}/systemd/${asset}"
            fi
          done
          break
        fi
      done
    fi
    if [[ ! -f "${release_dir}/workspace-suite.lock.json" && -f "${SCRIPT_DIR}/../workspace-suite.lock.json" ]]; then
      install -m 0644 "${SCRIPT_DIR}/../workspace-suite.lock.json" "${release_dir}/workspace-suite.lock.json"
      install -m 0644 "${SCRIPT_DIR}/../workspace-suite.lock.json" "${seed_dir}/workspace-suite.lock.json"
    fi
  fi

  local seed_src_dir="$SEED_PLUGINS_SRC"
  if [[ -z "$seed_src_dir" && -n "$FROM_LOCAL" && -d "${FROM_LOCAL}/seed-plugins" ]]; then
    seed_src_dir="${FROM_LOCAL}/seed-plugins"
  fi
  if [[ -n "$seed_src_dir" ]]; then
    if [[ "$DRY_RUN" == "true" ]]; then
      printf '[dry-run] stage workspace-*.fdbpkg seed bundles from %s -> %s (mode 0644)\n' "$seed_src_dir" "$seed_dir"
    elif [[ -d "$seed_src_dir" ]]; then
      for pkg in "$seed_src_dir"/*.fdbpkg; do
        [[ -f "$pkg" ]] || continue
        install -m 0644 "$pkg" "${seed_dir}/$(basename "$pkg")"
      done
      if [[ -f "${seed_src_dir}/workspace-suite.lock.json" ]]; then
        install -m 0644 "${seed_src_dir}/workspace-suite.lock.json" "${seed_dir}/workspace-suite.lock.json"
      fi
    else
      die "--seed-plugins-dir directory not found: ${seed_src_dir}"
    fi
  fi

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] chown -R root:root %s %s && chmod 0755 %s && chown -R %s:%s %s\n' "$release_dir" "$seed_dir" "$seed_dir" "$FDBASED_USER" "$FDBASED_USER" "$rel_web"
  else
    chown -R root:root "$release_dir" "$seed_dir"
    chmod 0755 "$seed_dir"
    if id -u "$FDBASED_USER" >/dev/null 2>&1; then
      chown -R "${FDBASED_USER}:${FDBASED_USER}" "$rel_web"
    fi
  fi
}

activate_release_symlinks() {
  local target_release_dir="$1"
  local current_link="${RELEASE_ROOT}/current"
  local previous_link="${RELEASE_ROOT}/previous"

  if [[ "$DRY_RUN" == "false" && -L "$current_link" ]]; then
    local existing_target
    existing_target="$(readlink -f "$current_link" 2>/dev/null || readlink "$current_link")"
    if [[ -n "$existing_target" && "$existing_target" != "$target_release_dir" ]]; then
      atomic_symlink "$existing_target" "$previous_link"
    fi
  elif [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] if [ -L %s ]; save previous target -> %s\n' "$current_link" "$previous_link"
  fi

  atomic_symlink "$target_release_dir" "$current_link"

  # Maintain stable compatibility symlinks in /usr/local/bin/* & /usr/share/fdbase/web
  for bin in fdbased fdbase fdbase-conformance fdbase-updater; do
    if [[ "$DRY_RUN" == "true" ]]; then
      if [[ "$bin" == "fdbased" || "$bin" == "fdbase" || "$bin" == "fdbase-conformance" ]]; then
        atomic_symlink "${current_link}/bin/${bin}" "${BIN_DIR}/${bin}"
      fi
    elif [[ -x "${target_release_dir}/bin/${bin}" ]]; then
      atomic_symlink "${current_link}/bin/${bin}" "${BIN_DIR}/${bin}"
    fi
  done

  # Migrate legacy non-symlink /usr/share/fdbase/web directory cleanly if present
  if [[ "$DRY_RUN" == "false" && -d "$WEB_DIST_DIR" && ! -L "$WEB_DIST_DIR" ]]; then
    rm -rf "$WEB_DIST_DIR"
  fi
  atomic_symlink "${current_link}/web/dist" "$WEB_DIST_DIR"
}

prune_old_releases() {
  local releases_dir="${RELEASE_ROOT}/releases"
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] prune releases in %s older than last %s (preserving current & previous)\n' "$releases_dir" "$RETAIN_RELEASES"
    return 0
  fi
  [[ -d "$releases_dir" ]] || return 0
  local cur_real prev_real
  cur_real="$(readlink -f "${RELEASE_ROOT}/current" 2>/dev/null || true)"
  prev_real="$(readlink -f "${RELEASE_ROOT}/previous" 2>/dev/null || true)"

  local count=0
  local entry
  while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    local full="${releases_dir}/${entry}"
    local real
    real="$(readlink -f "$full" 2>/dev/null || printf '%s' "$full")"
    count=$((count + 1))
    if (( count > RETAIN_RELEASES )) && [[ "$real" != "$cur_real" && "$real" != "$prev_real" ]]; then
      log "Pruning old release slot: ${full}"
      rm -rf "$full"
    fi
  done < <(ls -1t "$releases_dir" 2>/dev/null || true)
}

refresh_avahi_txt() {
  local ver="$1"
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] if [ -f %s ]; update <txt-record>version=%s</txt-record> and reload avahi-daemon\n' \
      "$AVAHI_SERVICE_FILE" "$ver"
    return 0
  fi
  [[ -f "$AVAHI_SERVICE_FILE" ]] || return 0

  log "Refreshing Avahi mDNS TXT version -> ${ver} in ${AVAHI_SERVICE_FILE}"
  local tmp_avahi="${AVAHI_SERVICE_FILE}.tmp.$$"
  sed "s|<txt-record>version=[^<]*</txt-record>|<txt-record>version=${ver}</txt-record>|g" \
    "$AVAHI_SERVICE_FILE" > "$tmp_avahi"
  chmod 0644 "$tmp_avahi"
  mv -f "$tmp_avahi" "$AVAHI_SERVICE_FILE"

  if command -v avahi-daemon >/dev/null 2>&1; then
    avahi-daemon --reload >/dev/null 2>&1 || true
  elif command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet avahi-daemon 2>/dev/null; then
    systemctl reload avahi-daemon >/dev/null 2>&1 || true
  fi
}

prepare_directories_and_master_key() {
  log "Initializing ${DATA_DIR} hierarchy via fdbased --init-dirs and preparing ${CONFIG_DIR}"

  run_cmd mkdir -p "$CONFIG_DIR" "$(dirname "$WEB_DIST_DIR")"
  run_cmd "${BIN_DIR}/fdbased" --init-dirs --data-dir "$DATA_DIR"
  run_cmd mkdir -p "${DATA_DIR}/cache/updates" "${DATA_DIR}/trusted-esm" "${DATA_DIR}/runtime/plugins"

  run_cmd chown -R "${FDBASED_USER}:${FDBASED_USER}" "$DATA_DIR"
  run_cmd chown "${FDBASED_USER}:${AGENT_USER}" \
    "${DATA_DIR}/spaces" \
    "${DATA_DIR}/sessions" \
    "${DATA_DIR}/runtime" \
    "${DATA_DIR}/runtime/sessions" \
    "${DATA_DIR}/runtime/supervisor" \
    "${DATA_DIR}/runtime/plugins" \
    "${DATA_DIR}/runtime/tokens" \
    "${DATA_DIR}/shared-cache" \
    "${DATA_DIR}/skills"
  # Strictly isolate control-plane dirs (0700 fdbased:fdbased) & group-scoped dirs (0750/0770, zero world bits)
  run_cmd chmod 0700 \
    "${DATA_DIR}/backups" \
    "${DATA_DIR}/blobs" \
    "${DATA_DIR}/agents" \
    "${DATA_DIR}/refinery" \
    "${DATA_DIR}/refinery/.cache" \
    "${DATA_DIR}/cache/assets" \
    "${DATA_DIR}/cache/blobs"
  run_cmd chmod 0750 \
    "${DATA_DIR}/cache" \
    "${DATA_DIR}/cache/updates" \
    "${DATA_DIR}/git" \
    "${DATA_DIR}/runtime" \
    "${DATA_DIR}/runtime/plugins" \
    "${DATA_DIR}/runtime/tokens" \
    "${DATA_DIR}/runtime/git" \
    "${DATA_DIR}/runtime/pids" \
    "${DATA_DIR}/shared-cache" \
    "${DATA_DIR}/skills" \
    "${DATA_DIR}/brand" \
    "${DATA_DIR}/apps" \
    "${DATA_DIR}/trusted-esm"
  run_cmd chmod 0770 "${DATA_DIR}/spaces" "${DATA_DIR}/sessions" "${DATA_DIR}/runtime/sessions" "${DATA_DIR}/runtime/supervisor"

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

install_config_and_units() {
  local unit_dir=""
  for cand_dir in "${RELEASE_ROOT}/releases/${VERSION}/systemd" "${SCRIPT_DIR}/systemd" "${SCRIPT_DIR}"; do
    if [[ -f "${cand_dir}/fdbased.service" && -f "${cand_dir}/fdbase-agent-supervisor.service" ]]; then
      unit_dir="$cand_dir"
      break
    fi
  done

  if [[ -z "$unit_dir" ]]; then
    if [[ "$ACTION" == "upgrade" && -f "${SYSTEMD_DIR}/fdbased.service" && -f "${SYSTEMD_DIR}/fdbase-agent-supervisor.service" ]]; then
      warn "No bundled systemd unit templates found; preserving existing units in ${SYSTEMD_DIR}."
      return 0
    fi
    die "Missing systemd unit files (fdbased.service / fdbase-agent-supervisor.service) in ${RELEASE_ROOT}/releases/${VERSION}/systemd or ${SCRIPT_DIR}"
  fi

  local env_template="${unit_dir}/pigsty-pg17.env.example"
  local env_target="${CONFIG_DIR}/fdbase.env"
  local unit_src="${unit_dir}/fdbased.service"
  local unit_dst="${SYSTEMD_DIR}/fdbased.service"
  local supervisor_unit_src="${unit_dir}/fdbase-agent-supervisor.service"
  local supervisor_unit_dst="${SYSTEMD_DIR}/fdbase-agent-supervisor.service"
  local plugin_supervisor_unit_src="${unit_dir}/fdbase-plugin-supervisor.service"
  local plugin_supervisor_unit_dst="${SYSTEMD_DIR}/fdbase-plugin-supervisor.service"
  local updater_sock_src="${unit_dir}/fdbase-updater.socket"
  local updater_svc_src="${unit_dir}/fdbase-updater.service"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] install -m 0600 -o %s -g %s %s %s (if absent)\n' \
      "$FDBASED_USER" "$FDBASED_USER" "$env_template" "$env_target"
    printf '[dry-run] install -m 0644 %s %s\n' "$supervisor_unit_src" "$supervisor_unit_dst"
    if [[ -f "$plugin_supervisor_unit_src" ]]; then
      printf '[dry-run] install -m 0644 %s %s\n' "$plugin_supervisor_unit_src" "$plugin_supervisor_unit_dst"
    fi
    printf '[dry-run] install -m 0644 %s %s\n' "$unit_src" "$unit_dst"
    if [[ -f "$updater_sock_src" && -f "$updater_svc_src" ]]; then
      printf '[dry-run] install -m 0644 %s %s %s/\n' "$updater_sock_src" "$updater_svc_src" "$SYSTEMD_DIR"
    fi
    printf '[dry-run] systemctl daemon-reload && systemctl enable fdbase-agent-supervisor.service fdbase-plugin-supervisor.service fdbased.service\n'
    if [[ "$ENABLE_UPDATER" == "true" ]]; then
      printf '[dry-run] systemctl enable --now fdbase-updater.socket\n'
    fi
    return 0
  fi

  if [[ ! -f "$env_target" && -f "$env_template" ]]; then
    install -m 0600 -o "$FDBASED_USER" -g "$FDBASED_USER" "$env_template" "$env_target"
    log "Created ${env_target} from Pigsty PG17 template (edit DB DSNs before starting)."
  else
    log "Preserving existing ${env_target}"
  fi

  install -m 0644 "$supervisor_unit_src" "$supervisor_unit_dst"
  if [[ -f "$plugin_supervisor_unit_src" ]]; then
    install -m 0644 "$plugin_supervisor_unit_src" "$plugin_supervisor_unit_dst"
  fi
  for opt_sidecar_unit in fdbase-dify-runtime.service fdbase-js-connectors.service; do
    if [[ -f "${unit_dir}/${opt_sidecar_unit}" ]]; then
      install -m 0644 "${unit_dir}/${opt_sidecar_unit}" "${SYSTEMD_DIR}/${opt_sidecar_unit}"
    fi
  done
  install -m 0644 "$unit_src" "$unit_dst"
  if [[ -f "$updater_sock_src" && -f "$updater_svc_src" ]]; then
    install -m 0644 "$updater_sock_src" "${SYSTEMD_DIR}/fdbase-updater.socket"
    install -m 0644 "$updater_svc_src" "${SYSTEMD_DIR}/fdbase-updater.service"
  fi

  if command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload
    if [[ -f "$plugin_supervisor_unit_dst" ]]; then
      systemctl enable fdbase-agent-supervisor.service fdbase-plugin-supervisor.service fdbased.service
    else
      systemctl enable fdbase-agent-supervisor.service fdbased.service
    fi
    if [[ "$ENABLE_UPDATER" == "true" && -f "${SYSTEMD_DIR}/fdbase-updater.socket" ]]; then
      systemctl enable --now fdbase-updater.socket
      log "Enabled socket-activated fdbase-updater.socket (zero-idle footprint)."
    fi
    log "systemd units installed & enabled. Start with: systemctl start fdbase-agent-supervisor fdbase-plugin-supervisor fdbased"
  else
    warn "systemctl not found; installed units to ${SYSTEMD_DIR} without reloading."
  fi
}

take_pre_upgrade_pg_dump() {
  local target_ver="$1"
  local external_backup
  external_backup="$(read_env_file_var FDBASE_EXTERNAL_DB_BACKUP "false")"
  local external_backup_lc
  external_backup_lc="$(printf '%s' "$external_backup" | tr '[:upper:]' '[:lower:]')"

  if [[ "$SKIP_BACKUP" == "true" ]]; then
    warn "--skip-backup specified: skipping pre-upgrade PG17 pg_dump (NOT recommended)."
    return 0
  fi
  if [[ "$external_backup_lc" == "true" || "$external_backup_lc" == "1" ]]; then
    log "FDBASE_EXTERNAL_DB_BACKUP=true — external PITR backup (Pigsty/pgBackRest) acknowledged."
    return 0
  fi

  local ts dump_file
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  dump_file="${DATA_DIR}/backups/pre-upgrade-v${target_ver}-${ts}.dump"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] pg_dump --format=custom --no-owner --no-privileges -> %s (+ .sha256, 0640 %s:%s)\n' \
      "$dump_file" "$FDBASED_USER" "$FDBASED_USER"
    return 0
  fi

  command -v pg_dump >/dev/null 2>&1 || die "pg_dump not found on PATH; install postgresql-client-17 or set FDBASE_EXTERNAL_DB_BACKUP=true"
  local dsn
  dsn="$(read_env_file_var FDBASE_DATABASE_DIRECT_URL "")"
  if [[ -z "$dsn" ]]; then
    dsn="$(read_env_file_var FDBASE_DATABASE_URL "")"
  fi
  [[ -n "$dsn" ]] || die "No FDBASE_DATABASE_DIRECT_URL or FDBASE_DATABASE_URL found in ${CONFIG_DIR}/fdbase.env"

  mkdir -p "${DATA_DIR}/backups"
  log "Taking verified PG17 pg_dump snapshot -> ${dump_file}"
  local pgpass_file="" safe_dsn="$dsn" pg_user="" pg_pass=""
  if [[ "$dsn" == postgres://* || "$dsn" == postgresql://* ]]; then
    local scheme="${dsn%%://*}"
    local rest="${dsn#*://}"
    if [[ "$rest" == *@* ]]; then
      local userinfo="${rest%%@*}"
      local hostpart="${rest#*@}"
      safe_dsn="${scheme}://${hostpart}"
      if [[ "$userinfo" == *:* ]]; then
        pg_user="${userinfo%%:*}"
        pg_pass="${userinfo#*:}"
      else
        pg_user="$userinfo"
      fi
    fi
  fi
  local rc=0
  if [[ -n "$pg_pass" ]]; then
    local old_umask
    old_umask="$(umask)"
    umask 0177
    pgpass_file="$(mktemp "${DATA_DIR}/backups/.pgpass-XXXXXX")"
    local esc_pass="${pg_pass//\\/\\\\}"
    esc_pass="${esc_pass//:/\\:}"
    printf '*:*:*:*:%s\n' "$esc_pass" > "$pgpass_file"
    chmod 0600 "$pgpass_file"
    umask "$old_umask"
    PGPASSFILE="$pgpass_file" PGDATABASE="$safe_dsn" PGUSER="$pg_user" \
      pg_dump --format=custom --no-owner --no-privileges --file="$dump_file" || rc=$?
    rm -f "$pgpass_file"
  else
    PGDATABASE="$safe_dsn" PGUSER="$pg_user" \
      pg_dump --format=custom --no-owner --no-privileges --file="$dump_file" || rc=$?
  fi
  [[ "$rc" -eq 0 ]] || die "pg_dump failed! Upgrade aborted with active release untouched."
  [[ -s "$dump_file" ]] || die "pg_dump produced an empty file (${dump_file})"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$dump_file" > "${dump_file}.sha256"
    chown "${FDBASED_USER}:${FDBASED_USER}" "${dump_file}.sha256"
    chmod 0640 "${dump_file}.sha256"
  fi
  chown "${FDBASED_USER}:${FDBASED_USER}" "$dump_file"
  chmod 0640 "$dump_file"
  log "PG17 snapshot verified: ${dump_file}"
}

run_release_migrations() {
  local bin_path="$1"
  local env_file="${CONFIG_DIR}/fdbase.env"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] load %s and run as %s: %s --migrate-only (and --reconcile-app-schemas if supported)\n' "$env_file" "$FDBASED_USER" "$bin_path"
    return 0
  fi

  log "Running schema migrations as ${FDBASED_USER}: ${bin_path} --migrate-only"
  if [[ -f "$env_file" ]]; then
    run_as_fdbased /bin/sh -ec "set -a; . '${env_file}'; set +a; '${bin_path}' --migrate-only; if '${bin_path}' --help 2>&1 | grep -q -- '--reconcile-app-schemas'; then '${bin_path}' --reconcile-app-schemas; fi"
  else
    run_as_fdbased "$bin_path" --migrate-only
    if "$bin_path" --help 2>&1 | grep -q -- '--reconcile-app-schemas'; then
      run_as_fdbased "$bin_path" --reconcile-app-schemas
    fi
  fi
}

run_reconcile_app_schemas() {
  local bin_path="$1"
  local env_file="${CONFIG_DIR}/fdbase.env"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] load %s and run as %s: %s --reconcile-app-schemas\n' "$env_file" "$FDBASED_USER" "$bin_path"
    return 0
  fi
  if [[ ! -x "$bin_path" ]]; then
    warn "Cannot run --reconcile-app-schemas: ${bin_path} not executable"
    return 0
  fi
  if ! "$bin_path" --help 2>&1 | grep -q -- '--reconcile-app-schemas'; then
    warn "${bin_path} does not yet support --reconcile-app-schemas; skipping post-restore app-schema grant reconciliation."
    return 0
  fi
  log "Reconciling isolated external plugin Role/Schema grants (--reconcile-app-schemas) as ${FDBASED_USER}..."
  if [[ -f "$env_file" ]]; then
    run_as_fdbased /bin/sh -ec "set -a; . '${env_file}'; set +a; exec '${bin_path}' --reconcile-app-schemas"
  else
    run_as_fdbased "$bin_path" --reconcile-app-schemas
  fi
}

poll_readyz_watchdog() {
  local expected_ver="$1"
  local port
  port="$(read_env_file_var FDBASE_PORT "8080")"
  local readyz_url="http://127.0.0.1:${port}/api/v1/readyz"
  local health_url="http://127.0.0.1:${port}/api/v1/health"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] watchdog: poll %s up to %ss for HTTP 200 & version==%s\n' \
      "$readyz_url" "$WATCHDOG_TIMEOUT" "$expected_ver"
    return 0
  fi

  log "Watchdog polling ${readyz_url} (timeout=${WATCHDOG_TIMEOUT}s, expected version=${expected_ver})..."
  local deadline=$(( $(date +%s) + WATCHDOG_TIMEOUT ))
  local last_err="no response"
  while (( $(date +%s) <= deadline )); do
    local raw_resp
    raw_resp="$(curl -sS -i --max-time 4 "$readyz_url" 2>&1 || true)"
    if [[ "$raw_resp" == *"HTTP/"*" 200 "* ]]; then
      local body
      body="$(printf '%s\n' "$raw_resp" | awk 'BEGIN{body=0} /^\r?$/{body=1; next} body{print}')"
      if [[ "$body" == *'"migrating":true'* || "$body" == *'"migrating": true'* ]]; then
        last_err="still migrating"
      elif [[ "$body" == *"\"version\":\"${expected_ver}\""* || "$body" == *"\"version\": \"${expected_ver}\""* || "$body" == *"\"version\":\"v${expected_ver}\""* || "$body" == *"\"version\": \"v${expected_ver}\""* ]]; then
        log "Watchdog PASSED: /api/v1/readyz HTTP 200 (version=${expected_ver})"
        return 0
      else
        local health_body
        health_body="$(curl -sS --max-time 4 "$health_url" 2>/dev/null || true)"
        if [[ "$health_body" == *"\"${expected_ver}\""* || "$health_body" == *"\"v${expected_ver}\""* ]]; then
          log "Watchdog PASSED: readyz=200 & health version=${expected_ver}"
          return 0
        fi
        last_err="readyz 200 OK but version != ${expected_ver}"
      fi
    else
      last_err="readyz non-200 or unreachable"
    fi
    sleep 2
  done

  warn "Watchdog TIMEOUT (${WATCHDOG_TIMEOUT}s): ${last_err}"
  return 1
}

do_install() {
  check_disk_space "$RELEASE_ROOT"
  ensure_dual_uid_users
  stage_release "$VERSION"
  activate_release_symlinks "${RELEASE_ROOT}/releases/${VERSION}"
  prepare_directories_and_master_key
  install_config_and_units
  refresh_avahi_txt "$VERSION"
  log "Done. Next steps: edit ${CONFIG_DIR}/fdbase.env (Pigsty Pooled + Direct DSNs), then run 'systemctl start fdbased && fdbase doctor'."
}

do_upgrade() {
  local target_dir="${RELEASE_ROOT}/releases/${VERSION}"
  local current_link="${RELEASE_ROOT}/current"
  local prev_dir="" prev_ver=""

  check_disk_space "$RELEASE_ROOT"
  check_disk_space "$DATA_DIR"

  if [[ "$DRY_RUN" == "false" && -L "$current_link" ]]; then
    prev_dir="$(readlink -f "$current_link" 2>/dev/null || true)"
    prev_ver="$(basename "$prev_dir")"
    log "Current active release: ${prev_ver:-unknown} (${prev_dir:-none})"
  fi

  take_pre_upgrade_pg_dump "$VERSION"
  stage_release "$VERSION"
  run_release_migrations "${target_dir}/bin/fdbased"
  activate_release_symlinks "$target_dir"
  prepare_directories_and_master_key
  install_config_and_units
  refresh_avahi_txt "$VERSION"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] systemctl restart fdbase-agent-supervisor.service fdbase-plugin-supervisor.service fdbased.service\n'
  elif command -v systemctl >/dev/null 2>&1; then
    if [[ -f "${SYSTEMD_DIR}/fdbase-plugin-supervisor.service" ]]; then
      systemctl restart fdbase-agent-supervisor.service fdbase-plugin-supervisor.service fdbased.service
    else
      systemctl restart fdbase-agent-supervisor.service fdbased.service
    fi
  fi

  if ! poll_readyz_watchdog "$VERSION"; then
    warn "Upgrade watchdog failed for v${VERSION} — initiating automatic A/B rollback!"
    if [[ "$DRY_RUN" == "false" && -n "$prev_dir" && -d "$prev_dir" ]]; then
      activate_release_symlinks "$prev_dir"
      refresh_avahi_txt "$prev_ver"
      if command -v systemctl >/dev/null 2>&1; then
        if [[ -f "${SYSTEMD_DIR}/fdbase-plugin-supervisor.service" ]]; then
          systemctl restart fdbase-agent-supervisor.service fdbase-plugin-supervisor.service fdbased.service || true
        else
          systemctl restart fdbase-agent-supervisor.service fdbased.service || true
        fi
        journalctl -u fdbased.service -n 50 --no-pager >&2 || true
      fi
      poll_readyz_watchdog "$prev_ver" || warn "Rolled-back release v${prev_ver} did not pass readyz; inspect journalctl -u fdbased"
    fi
    die "Upgrade to v${VERSION} failed and was rolled back to ${prev_ver:-previous}."
  fi

  prune_old_releases
  log "Atomic A/B upgrade to v${VERSION} completed successfully!"
}

do_rollback() {
  local previous_link="${RELEASE_ROOT}/previous"
  local current_link="${RELEASE_ROOT}/current"

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] resolve %s -> atomic swap %s -> previous target\n' "$previous_link" "$current_link"
    printf '[dry-run] refresh Avahi TXT & systemctl restart fdbase-agent-supervisor.service fdbase-plugin-supervisor.service fdbased.service\n'
    printf '[dry-run] poll /api/v1/readyz watchdog (timeout=%ss)\n' "$WATCHDOG_TIMEOUT"
    return 0
  fi

  [[ -L "$previous_link" ]] || die "No previous release symlink found at ${previous_link}; cannot roll back."
  local target_dir target_ver
  target_dir="$(readlink -f "$previous_link")"
  [[ -d "$target_dir" && -x "${target_dir}/bin/fdbased" ]] || die "Previous release directory is invalid: ${target_dir}"
  target_ver="$(basename "$target_dir")"

  log "Rolling back /opt/fdbase/current -> ${target_dir} (v${target_ver})"
  activate_release_symlinks "$target_dir"
  refresh_avahi_txt "$target_ver"

  if command -v systemctl >/dev/null 2>&1; then
    if [[ -f "${SYSTEMD_DIR}/fdbase-plugin-supervisor.service" ]]; then
      systemctl restart fdbase-agent-supervisor.service fdbase-plugin-supervisor.service fdbased.service
    else
      systemctl restart fdbase-agent-supervisor.service fdbased.service
    fi
  fi

  poll_readyz_watchdog "$target_ver" || die "Rollback to v${target_ver} failed readyz check; inspect 'journalctl -u fdbased -n 80'."
  log "Rollback to v${target_ver} succeeded!"
}

do_restore() {
  local backup="$RESTORE_FILE"
  log "Host escape-hatch restore requested from backup: ${backup}"

  if [[ "$DRY_RUN" == "false" && ! -f "$backup" ]]; then
    die "Backup file not found: ${backup}"
  fi

  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[dry-run] verify %s.sha256 (if present)\n' "$backup"
    printf '[dry-run] systemctl stop fdbased.service\n'
    printf '[dry-run] pg_restore --clean --if-exists --no-owner --no-privileges -d "$FDBASE_DATABASE_DIRECT_URL" %s (preserving %s/.master.key & %s/fdbase.env)\n' \
      "$backup" "$DATA_DIR" "$CONFIG_DIR"
    printf '[dry-run] %s/fdbased --reconcile-app-schemas (re-apply role_app_<slug> & app_<slug> privileges stripped by --no-owner --no-privileges)\n' "$BIN_DIR"
    printf '[dry-run] systemctl start fdbased.service && poll /api/v1/readyz\n'
    return 0
  fi

  if [[ -f "${backup}.sha256" ]] && command -v sha256sum >/dev/null 2>&1; then
    log "Verifying backup checksum ${backup}.sha256..."
    sha256sum -c "${backup}.sha256" || die "Backup checksum verification FAILED for ${backup}"
  fi

  local dsn
  dsn="$(read_env_file_var FDBASE_DATABASE_DIRECT_URL "")"
  if [[ -z "$dsn" ]]; then
    dsn="$(read_env_file_var FDBASE_DATABASE_URL "")"
  fi
  [[ -n "$dsn" ]] || die "No FDBASE_DATABASE_DIRECT_URL or FDBASE_DATABASE_URL found in ${CONFIG_DIR}/fdbase.env"

  if command -v systemctl >/dev/null 2>&1; then
    log "Stopping fdbased.service prior to database restore..."
    systemctl stop fdbased.service
  fi

  case "$backup" in
    *.sql)
      command -v psql >/dev/null 2>&1 || die "psql is required to restore .sql backups"
      psql -v ON_ERROR_STOP=1 "$dsn" -f "$backup"
      ;;
    *)
      command -v pg_restore >/dev/null 2>&1 || die "pg_restore is required to restore PostgreSQL custom backups"
      pg_restore --clean --if-exists --no-owner --no-privileges -d "$dsn" "$backup"
      ;;
  esac

  log "Database restore completed (preserved ${DATA_DIR}/.master.key & ${CONFIG_DIR}/fdbase.env)."
  run_reconcile_app_schemas "${BIN_DIR}/fdbased"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl start fdbased.service
  fi

  local cur_ver="$VERSION"
  if [[ -L "${RELEASE_ROOT}/current" ]]; then
    cur_ver="$(basename "$(readlink -f "${RELEASE_ROOT}/current")")"
  fi
  poll_readyz_watchdog "$cur_ver" || die "fdbased did not become ready after restore; inspect 'journalctl -u fdbased -n 80'."
  log "Restore & service recovery completed successfully!"
}

main() {
  parse_args "$@"
  if [[ "$ACTION" == "verify-sig" ]]; then
    verify_ed25519_detached_file "$VERIFY_FILE" "$VERIFY_SIG"
    log "Ed25519 signature verified: ${VERIFY_FILE}"
    return 0
  fi
  detect_platform
  require_root
  case "$ACTION" in
    install)  do_install ;;
    upgrade)  do_upgrade ;;
    rollback) do_rollback ;;
    restore)  do_restore ;;
    *)        die "Unsupported action: ${ACTION}" ;;
  esac
}

main "$@"
