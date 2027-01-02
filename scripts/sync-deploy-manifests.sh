#!/usr/bin/env bash
# ==============================================================================
# FDBase Rust Deploy Manifest Synchronizer & Invariant Gate
# ==============================================================================
# Single source of truth: `server/Cargo.toml` (`[workspace.package]` version).
#
# Usage:
#   bash scripts/sync-deploy-manifests.sh --check  # Verify all 8 topologies & invariants (default)
#   bash scripts/sync-deploy-manifests.sh --sync   # Sync version anchors across all deploy manifests
# ==============================================================================

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="check"

usage() {
  cat <<'EOF'
FDBase Rust Deploy Manifest Synchronizer & Invariant Gate

Usage:
  sync-deploy-manifests.sh [--check | --sync]

Options:
  --check   Verify all 8 deployment topologies share consistent version/image tags,
            zero hardcoded weak passwords, non-root UID 10001, and Helm IMDS blocks (default)
  --sync    Update all deploy manifest version anchors from server/Cargo.toml
  -h, --help Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check)
      MODE="check"
      shift
      ;;
    --sync)
      MODE="sync"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

python3 - "$ROOT_DIR" "$MODE" <<'PY'
import os
import pathlib
import re
import stat
import sys

root = pathlib.Path(sys.argv[1])
mode = sys.argv[2]

# ------------------------------------------------------------------------------
# 0. Extract authoritative workspace version from server/Cargo.toml
# ------------------------------------------------------------------------------
cargo_toml = root / "server" / "Cargo.toml"
if not cargo_toml.is_file():
    sys.exit("ERROR: server/Cargo.toml not found")

cargo_text = cargo_toml.read_text(encoding="utf-8")
m_ver = re.search(
    r'(?ms)^\[workspace\.package\]\s.*?^\s*version\s*=\s*"([^"]+)"',
    cargo_text,
)
if not m_ver:
    sys.exit("ERROR: could not locate [workspace.package] version in server/Cargo.toml")

version = m_ver.group(1).strip()
if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", version):
    sys.exit(f"ERROR: invalid SemVer in server/Cargo.toml: {version!r}")

# ------------------------------------------------------------------------------
# 1. Version / image tag rules across all 8 topologies + installer & Homebrew
# ------------------------------------------------------------------------------
VERSION_RULES = [
    (
        "deploy/docker-compose.yml",
        r"(ghcr\.io/fdbase/fdbase\}:\$\{FDBASE_IMAGE_TAG:-)[^}]+(\})",
        rf"\g<1>{version}\g<2>",
        "prod docker-compose.yml default FDBASE_IMAGE_TAG",
    ),
    (
        "deploy/personal/docker-compose.yml",
        r"(ghcr\.io/fdbase/fdbase\}:\$\{FDBASE_IMAGE_TAG:-)[^}]+(\})",
        rf"\g<1>{version}\g<2>",
        "personal docker-compose.yml default FDBASE_IMAGE_TAG",
    ),
    (
        "deploy/workspace/docker-compose.yml",
        r"(ghcr\.io/fdbase/fdbase\}:\$\{FDBASE_IMAGE_TAG:-)[^}]+(\})",
        rf"\g<1>{version}\g<2>",
        "workspace docker-compose.yml default FDBASE_IMAGE_TAG",
    ),
    (
        "deploy/1panel/docker-compose.yml",
        r"(ghcr\.io/fdbase/fdbase\}:\$\{FDBASE_IMAGE_TAG:-)[^}]+(\})",
        rf"\g<1>{version}\g<2>",
        "1Panel docker-compose.yml default FDBASE_IMAGE_TAG",
    ),
    (
        "deploy/casaos/docker-compose.yml",
        r"(ghcr\.io/fdbase/fdbase\}:\$\{FDBASE_IMAGE_TAG:-)[^}]+(\})",
        rf"\g<1>{version}\g<2>",
        "CasaOS docker-compose.yml default FDBASE_IMAGE_TAG",
    ),
    (
        "deploy/systemd/fdbased.service",
        r"(?m)^(# FDBase Rust Release:\s*).+$",
        rf"\g<1>{version}",
        "systemd fdbased.service release version",
    ),
    (
        "deploy/systemd/fdbase-updater.socket",
        r"(?m)^(# FDBase Rust Release:\s*).+$",
        rf"\g<1>{version}",
        "systemd fdbase-updater.socket release version",
    ),
    (
        "deploy/systemd/fdbase-updater.service",
        r"(?m)^(# FDBase Rust Release:\s*).+$",
        rf"\g<1>{version}",
        "systemd fdbase-updater.service release version",
    ),
    (
        "deploy/helm/fdbase/Chart.yaml",
        r"(?m)^(version:\s*).+$",
        rf"\g<1>{version}",
        "Helm Chart.yaml version",
    ),
    (
        "deploy/helm/fdbase/Chart.yaml",
        r'(?m)^(appVersion:\s*")[^"]+(")$',
        rf"\g<1>{version}\g<2>",
        "Helm Chart.yaml appVersion",
    ),
    (
        "deploy/helm/fdbase/values.yaml",
        r'(?m)^(\s*tag:\s*")[^"]+(")$',
        rf"\g<1>{version}\g<2>",
        "Helm values.yaml image.tag",
    ),
    (
        "deploy/oem/cloud-init.yaml",
        r"(<txt-record>version=)[^<]+(</txt-record>)",
        rf"\g<1>{version}\g<2>",
        "OEM cloud-init Avahi mDNS version",
    ),
    (
        "deploy/oem/cloud-init.yaml",
        r'(?m)^(\s*FDBASE_VERSION=")[^"]+(")$',
        rf"\g<1>{version}\g<2>",
        "OEM cloud-init FDBASE_VERSION",
    ),
    (
        "deploy/install.sh",
        r'(?m)^(DEFAULT_VERSION=")[^"]+(")$',
        rf"\g<1>{version}\g<2>",
        "deploy/install.sh DEFAULT_VERSION",
    ),
    (
        "deploy/homebrew/fdbase.rb",
        r'(?m)^(\s*version\s+")[^"]+(")$',
        rf"\g<1>{version}\g<2>",
        "Homebrew formula version",
    ),
]

errors = []
updated = []

for rel_path, pattern, replacement, desc in VERSION_RULES:
    p = root / rel_path
    if not p.is_file():
        errors.append(f"Missing manifest file: {rel_path}")
        continue
    original = p.read_text(encoding="utf-8")
    new_text, count = re.subn(pattern, replacement, original)
    if count == 0:
        errors.append(f"Version anchor not found in {rel_path} ({desc})")
        continue
    if new_text != original:
        if mode == "sync":
            p.write_text(new_text, encoding="utf-8")
            updated.append(f"{rel_path} ({desc})")
        else:
            errors.append(
                f"Version drift in {rel_path} ({desc}); run `bash scripts/sync-deploy-manifests.sh --sync` to align with server/Cargo.toml={version}"
            )

if mode == "sync":
    if errors:
        for e in errors:
            print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    if updated:
        print(f"Synced version={version} across {len(updated)} anchor(s):")
        for u in updated:
            print(f"  - {u}")
    else:
        print(f"All deploy manifests already synced with version={version}.")
    sys.exit(0)

# ------------------------------------------------------------------------------
# 2. Required file inventory across all 8 topologies + packaging
# ------------------------------------------------------------------------------
required_files = [
    "deploy/Dockerfile",
    "deploy/docker-compose.dev.yml",
    "deploy/docker-compose.yml",
    "deploy/Caddyfile.ha",
    "deploy/personal/docker-compose.yml",
    "deploy/workspace/docker-compose.yml",
    "deploy/1panel/docker-compose.yml",
    "deploy/casaos/docker-compose.yml",
    "deploy/systemd/fdbased.service",
    "deploy/systemd/fdbase-updater.socket",
    "deploy/systemd/fdbase-updater.service",
    "deploy/helm/fdbase/Chart.yaml",
    "deploy/helm/fdbase/values.yaml",
    "deploy/helm/fdbase/templates/_helpers.tpl",
    "deploy/helm/fdbase/templates/deployment.yaml",
    "deploy/helm/fdbase/templates/networkpolicy.yaml",
    "deploy/oem/cloud-init.yaml",
    "deploy/install.sh",
    "deploy/homebrew/fdbase.rb",
    ".github/workflows/release.yml",
]

for rel in required_files:
    p = root / rel
    if not p.is_file() or p.stat().st_size == 0:
        errors.append(f"Missing or empty required deploy artifact: {rel}")

for exe_rel in ("deploy/install.sh", "scripts/sync-deploy-manifests.sh"):
    p = root / exe_rel
    if p.is_file() and not (p.stat().st_mode & stat.S_IXUSR):
        errors.append(f"Script must be executable (+x): {exe_rel}")

# ------------------------------------------------------------------------------
# 3. Zero hardcoded weak/default passwords across all production deploy files
#    (deploy/docker-compose.dev.yml is local dev-only and excluded)
# ------------------------------------------------------------------------------
prod_compose_files = [
    "deploy/docker-compose.yml",
    "deploy/personal/docker-compose.yml",
    "deploy/workspace/docker-compose.yml",
    "deploy/1panel/docker-compose.yml",
    "deploy/casaos/docker-compose.yml",
]

prod_security_scan_files = prod_compose_files + [
    "deploy/systemd/fdbased.service",
    "deploy/systemd/fdbase-updater.socket",
    "deploy/systemd/fdbase-updater.service",
    "deploy/helm/fdbase/Chart.yaml",
    "deploy/helm/fdbase/values.yaml",
    "deploy/helm/fdbase/templates/deployment.yaml",
    "deploy/helm/fdbase/templates/networkpolicy.yaml",
    "deploy/oem/cloud-init.yaml",
]

weak_password_patterns = [
    (r"(?i)change[-_]?me", "hardcoded 'change-me' placeholder password"),
    (r"\bfdbase_dev\b", "dev password 'fdbase_dev' leaked into production manifest"),
    (r"\$\{POSTGRES_PASSWORD:-", "default fallback on POSTGRES_PASSWORD (must fail-closed with :?)"),
    (r"\$\{RUSTFS_SECRET_KEY:-", "default fallback on RUSTFS_SECRET_KEY (must fail-closed with :?)"),
    (r"(?m)^\s*POSTGRES_PASSWORD\s*:\s*[^$\s#]", "hardcoded literal POSTGRES_PASSWORD"),
    (r"(?m)^\s*RUSTFS_SECRET_KEY\s*:\s*[^$\s#]", "hardcoded literal RUSTFS_SECRET_KEY"),
    (r"(?i)password123|admin123|root123|secret123", "weak hardcoded credential"),
]

for rel in prod_security_scan_files:
    p = root / rel
    if not p.is_file():
        continue
    txt = p.read_text(encoding="utf-8")
    for pat, label in weak_password_patterns:
        if re.search(pat, txt):
            errors.append(f"SECURITY VIOLATION in {rel}: {label}")

# ------------------------------------------------------------------------------
# 4. Production Docker Compose fail-closed secrets & non-root UID 10001
# ------------------------------------------------------------------------------
for rel in prod_compose_files:
    p = root / rel
    if not p.is_file():
        continue
    txt = p.read_text(encoding="utf-8")
    for token, desc in (
        ("${POSTGRES_PASSWORD:?", "fail-closed POSTGRES_PASSWORD (:?)"),
        ("${FDBASE_PUBLIC_URL:?", "fail-closed FDBASE_PUBLIC_URL (:?)"),
        ('user: "10001:10001"', "non-root container UID/GID 10001:10001"),
        ("no-new-privileges:true", "no-new-privileges:true hardening"),
        ("cap_drop:", "cap_drop directive"),
        ("- ALL", "cap_drop ALL"),
    ):
        if token not in txt:
            errors.append(f"Missing required invariant in {rel}: {desc} (`{token}`)")

# Dockerfile non-root UID 10001 check
dockerfile = root / "deploy/Dockerfile"
if dockerfile.is_file():
    df_txt = dockerfile.read_text(encoding="utf-8")
    if not re.search(r"(?m)^USER\s+10001:10001\s*$", df_txt):
        errors.append("deploy/Dockerfile must run as non-root `USER 10001:10001`")

# systemd non-root & hardening checks
systemd_srv = root / "deploy/systemd/fdbased.service"
if systemd_srv.is_file():
    txt = systemd_srv.read_text(encoding="utf-8")
    for token in ("User=fdbased", "Group=fdbased", "NoNewPrivileges=true", "ProtectSystem=strict"):
        if token not in txt:
            errors.append(f"deploy/systemd/fdbased.service missing required hardening `{token}`")

# OEM cloud-init UID 10001 check
oem_file = root / "deploy/oem/cloud-init.yaml"
if oem_file.is_file():
    txt = oem_file.read_text(encoding="utf-8")
    if 'uid: "10001"' not in txt or "openssl rand -hex" not in txt:
        errors.append("deploy/oem/cloud-init.yaml must pin UID 10001 and generate per-device random DB password")

# ------------------------------------------------------------------------------
# 5. Helm non-root UID 10001 & explicit cloud IMDS egress block
# ------------------------------------------------------------------------------
helm_deploy = root / "deploy/helm/fdbase/templates/deployment.yaml"
helm_values = root / "deploy/helm/fdbase/values.yaml"
helm_netpol = root / "deploy/helm/fdbase/templates/networkpolicy.yaml"

if helm_values.is_file():
    txt = helm_values.read_text(encoding="utf-8")
    for token in (
        "runAsNonRoot: true",
        "runAsUser: 10001",
        "runAsGroup: 10001",
        "allowPrivilegeEscalation: false",
        "169.254.169.254/32",
        "fe80::/10",
    ):
        if token not in txt:
            errors.append(f"deploy/helm/fdbase/values.yaml missing required security setting `{token}`")

if helm_deploy.is_file():
    txt = helm_deploy.read_text(encoding="utf-8")
    for token in (
        "runAsNonRoot: true",
        "default 10001",
        "allowPrivilegeEscalation: false",
        "- ALL",
        "secretKeyRef:",
    ):
        if token not in txt:
            errors.append(f"deploy/helm/fdbase/templates/deployment.yaml missing `{token}`")

if helm_netpol.is_file():
    txt = helm_netpol.read_text(encoding="utf-8")
    for token, desc in (
        ("kind: NetworkPolicy", "Kubernetes NetworkPolicy resource"),
        ("169.254.169.254/32", "IPv4 cloud IMDS egress block (169.254.169.254/32)"),
        ("fe80::/10", "IPv6 link-local / IMDS egress block (fe80::/10)"),
        ("fd00:ec2::254/128", "AWS IPv6 IMDS egress block (fd00:ec2::254/128)"),
    ):
        if token not in txt:
            errors.append(f"deploy/helm/fdbase/templates/networkpolicy.yaml missing {desc}")

# ------------------------------------------------------------------------------
# 6. Canonical update channel consistency (stable | beta only; no lts/canary/nightly)
# ------------------------------------------------------------------------------
valid_channels = {"stable", "beta"}
for rel in prod_compose_files:
    p = root / rel
    if not p.is_file():
        continue
    txt = p.read_text(encoding="utf-8")
    for m_ch in re.finditer(r"FDBASE_UPDATE_CHANNEL:\s*\$\{FDBASE_UPDATE_CHANNEL:-([^}]+)\}", txt):
        ch = m_ch.group(1).strip()
        if ch not in valid_channels:
            errors.append(f"{rel} has non-canonical default FDBASE_UPDATE_CHANNEL={ch!r} (expected stable or beta)")

if helm_values.is_file():
    txt = helm_values.read_text(encoding="utf-8")
    m_ch = re.search(r'(?m)^\s*updateChannel:\s*"([^"]+)"\s*$', txt)
    if m_ch and m_ch.group(1).strip() not in valid_channels:
        errors.append(f"deploy/helm/fdbase/values.yaml has non-canonical updateChannel={m_ch.group(1)!r}")

if oem_file.is_file():
    txt = oem_file.read_text(encoding="utf-8")
    m_ch = re.search(r"(?m)^\s*FDBASE_UPDATE_CHANNEL=([^\s#]+)\s*$", txt)
    if m_ch and m_ch.group(1).strip() not in valid_channels:
        errors.append(f"deploy/oem/cloud-init.yaml has non-canonical FDBASE_UPDATE_CHANNEL={m_ch.group(1)!r}")

release_wf = root / ".github/workflows/release.yml"
if release_wf.is_file():
    rw_txt = release_wf.read_text(encoding="utf-8")
    if re.search(r"(?m)^\s*-\s*lts\s*$", rw_txt):
        errors.append(".github/workflows/release.yml must not offer deprecated 'lts' channel option (expected stable/beta)")

# ------------------------------------------------------------------------------
# 7. Zero private release keys inside workspace
# ------------------------------------------------------------------------------
skip_dirs = {".git", "node_modules", "target", ".build", ".gradle", "data", "backups", ".gemini-task", ".gemini-swarm"}
for dirpath, dirnames, filenames in os.walk(root):
    if ".release-keys" in dirnames:
        rel_rk = (pathlib.Path(dirpath) / ".release-keys").relative_to(root).as_posix()
        errors.append(f"SECURITY BLOCK: private release key directory must not exist in workspace: {rel_rk}")
    dirnames[:] = sorted(d for d in dirnames if d not in skip_dirs and d != ".release-keys")
    for fname in filenames:
        if fname in {"release.secret", ".master.key"} or fname.endswith(".priv.pem"):
            rel = (pathlib.Path(dirpath) / fname).relative_to(root).as_posix()
            errors.append(f"SECURITY BLOCK: private key file must not exist in workspace: {rel}")

if errors:
    print(f"sync-deploy-manifests (--check) FAILED with {len(errors)} error(s):", file=sys.stderr)
    for err in errors:
        print(f"  - {err}", file=sys.stderr)
    sys.exit(1)

print(
    f"sync-deploy-manifests (--check): ok "
    f"(version={version}, topologies=8, compose_checked={len(prod_compose_files)}, imds_blocked=true, uid=10001)"
)
PY
