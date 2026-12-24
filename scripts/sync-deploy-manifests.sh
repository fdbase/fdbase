#!/usr/bin/env bash
# ==============================================================================
# FDBase Deploy Manifest Synchronizer & Invariant Gate
# ==============================================================================
# Single source of truth: root `VERSION` file + AGENTS.md hard invariants.
#
# Usage:
#   bash scripts/sync-deploy-manifests.sh --sync   # Sync VERSION across all deploy manifests
#   bash scripts/sync-deploy-manifests.sh --check  # Verify zero drift & hard invariants (CI gate)
# ==============================================================================

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="check"

usage() {
  cat <<'EOF'
FDBase Deploy Manifest Synchronizer & Invariant Gate

Usage:
  sync-deploy-manifests.sh [--check | --sync]

Options:
  --check   Verify all deploy manifests match root VERSION and obey all hard invariants (default)
  --sync    Update all deploy manifest version anchors from root VERSION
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
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
mode = sys.argv[2]

version_file = root / "VERSION"
if not version_file.is_file():
    sys.exit("ERROR: root VERSION file not found")

version = version_file.read_text(encoding="utf-8").strip()
if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", version):
    sys.exit(f"ERROR: invalid SemVer in VERSION: {version!r}")

# Authoritative version sync rules across all 4 delivery modes + app stores.
VERSION_RULES = [
    (
        "deploy/compose/docker-compose.prod.yml",
        r"(ghcr\.io/fdbase/fdbase:\$\{FDBASE_VERSION:-)[^}]+(\})",
        rf"\g<1>{version}\g<2>",
        "prod compose default FDBASE_VERSION",
    ),
    (
        "deploy/compose/.env.prod.example",
        r"(?m)^(FDBASE_VERSION=).+$",
        rf"\g<1>{version}",
        ".env.prod.example FDBASE_VERSION",
    ),
    (
        "deploy/stores/1panel/docker-compose.yml",
        r"(ghcr\.io/fdbase/fdbase:\$\{FDBASE_VERSION:-)[^}]+(\})",
        rf"\g<1>{version}\g<2>",
        "1Panel compose default FDBASE_VERSION",
    ),
    (
        "deploy/stores/casaos/docker-compose.yml",
        r"(ghcr\.io/fdbase/fdbase:)(?:\$\{FDBASE_VERSION:-[^}]+\}|[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)",
        rf"\g<1>${{FDBASE_VERSION:-{version}}}",
        "CasaOS compose FDBASE_VERSION",
    ),
    (
        "deploy/systemd/install.sh",
        r'(?m)^(VERSION="\$\{FDBASE_VERSION:-)[^}]+(\}")$',
        rf"\g<1>{version}\g<2>",
        "systemd install.sh VERSION default",
    ),
    (
        "deploy/systemd/install.sh",
        r"(--version <ver>\s+Release version to install \(default: )[^)]+(\))",
        rf"\g<1>{version}\g<2>",
        "systemd install.sh --help default version",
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
        "deploy/oem/cloud-init/user-data.yaml",
        r"(<txt-record>version=)[^<]+(</txt-record>)",
        rf"\g<1>{version}\g<2>",
        "OEM Avahi mDNS version txt-record",
    ),
    (
        "desktop/package.json",
        r'("name":\s*"@fdbase/desktop",\s*\n\s*"version":\s*")[^"]+(")',
        rf"\g<1>{version}\g<2>",
        "Desktop package.json version",
    ),
    (
        "edge/Cargo.toml",
        r'(\[workspace\.package\]\s*\nversion\s*=\s*")[^"]+(")',
        rf"\g<1>{version}\g<2>",
        "Rust edge workspace.package version",
    ),
    (
        "web/package.json",
        r'("name":\s*"@fdbase/web",\s*\n\s*"version":\s*")[^"]+(")',
        rf"\g<1>{version}\g<2>",
        "Web package.json version",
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
                f"Version drift in {rel_path} ({desc}); run `make sync-deploy` to align with VERSION={version}"
            )

if mode == "sync":
    if errors:
        for e in errors:
            print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    if updated:
        print(f"Synced VERSION={version} to {len(updated)} anchor(s):")
        for u in updated:
            print(f"  - {u}")
    else:
        print(f"All deploy manifests already synced with VERSION={version}.")
    sys.exit(0)

# ------------------------------------------------------------------------------
# --check mode: enforce 4-mode linkage, Dual-UID security, and zero dead config
# ------------------------------------------------------------------------------

# 1. Dead/ghost files must not exist
dead_files = [
    "deploy/compose/otel-collector.yaml",
]
for rel in dead_files:
    if (root / rel).exists():
        errors.append(f"Dead config file still exists: {rel}")

# 2. Scan deploy & CI files for forbidden dead/ghost/legacy tokens
scan_files = [
    root / "Dockerfile",
    root / "Makefile",
    root / "docker-compose.yml",
    root / ".env.example",
    root / "scripts" / "build-release-manifest.mjs",
]
for directory in ("deploy", ".github/workflows"):
    d = root / directory
    if d.is_dir():
        for f in sorted(d.rglob("*")):
            if f.is_file():
                scan_files.append(f)

forbidden_patterns = [
    (r"\bOTEL_EXPORTER_OTLP_ENDPOINT\b", "dead OTel env var"),
    (r"\botel-collector\b", "dead otel-collector sidecar"),
    (r"ghcr\.io/realchendahuang\b", "stale ghcr.io/realchendahuang namespace (migrate to ghcr.io/fdbase)"),
    (r"ghcr\.io/fdbase/fdbase-refinery", "non-existent ghost refinery image"),
    (r"\bFDBOX_[A-Z0-9_]+\b", "legacy FDBOX_* env prefix"),
    (r"\bSTELLQORE_[A-Z0-9_]+\b", "legacy STELLQORE_* env prefix"),
    (r"(?m)^(?:\s*(?:-\s+name:\s*)?DATABASE_URL(?:\s*[:=]|\s*$))", "redundant DATABASE_URL alias (use FDBASE_DATABASE_URL)"),
]

for f in scan_files:
    rel = f.relative_to(root).as_posix()
    txt = f.read_text(encoding="utf-8", errors="replace")
    for pat, label in forbidden_patterns:
        if re.search(pat, txt):
            errors.append(f"Forbidden {label} found in {rel}")

# 3. Compose / 1Panel / CasaOS shared security & configuration invariants
compose_targets = [
    "docker-compose.yml",
    "deploy/compose/docker-compose.prod.yml",
    "deploy/stores/1panel/docker-compose.yml",
    "deploy/stores/casaos/docker-compose.yml",
]
required_compose_tokens = [
    "no-new-privileges:true",
    "cap_drop:",
    "- ALL",
    "FDBASE_AGENT_UID",
    "FDBASE_AGENT_GID",
    "FDBASE_AGENT_SUPERVISOR_SOCKET",
    "--agent-supervisor",
    "10002",
    "/api/v1/healthz",
    "FDBASE_DATABASE_URL",
    "FDBASE_DATABASE_DIRECT_URL",
    "FDBASE_STORAGE_BACKEND",
    "FDBASE_S3_ENDPOINT",
    "FDBASE_REFINERY_URL",
    "FDBASE_REFINERY_ENGINE",
    "FDBASE_REFINERY_API_KEY",
]
for rel in compose_targets:
    txt = (root / rel).read_text(encoding="utf-8")
    for tok in required_compose_tokens:
        if tok not in txt:
            errors.append(f"Missing required token {tok!r} in {rel}")

# 4. Refinery sidecar must use Kreuzberg (MIT) in root & prod compose
for rel in ("docker-compose.yml", "deploy/compose/docker-compose.prod.yml"):
    txt = (root / rel).read_text(encoding="utf-8")
    if "ghcr.io/kreuzberg-dev/kreuzberg" not in txt:
        errors.append(f"Refinery profile in {rel} must default to ghcr.io/kreuzberg-dev/kreuzberg")

# 5. .dockerignore must NOT exclude plugins/
dockerignore = (root / ".dockerignore").read_text(encoding="utf-8")
for line in dockerignore.splitlines():
    stripped = line.strip()
    if stripped in ("plugins", "plugins/", "/plugins", "/plugins/"):
        errors.append(".dockerignore must not exclude plugins/ (blocks fdbase-channel-plugin build)")

# 6. Dockerfile dual-target, plugin bundle, Dual-UID & --init-dirs checks
dockerfile = (root / "Dockerfile").read_text(encoding="utf-8")
stages = re.findall(r"(?im)^FROM\s+.+\s+AS\s+([A-Za-z0-9._-]+)\s*$", dockerfile)
if "runtime-slim" not in stages or "runtime-full" not in stages:
    errors.append(f"Dockerfile must define both runtime-slim and runtime-full stages (found: {stages})")
elif stages[-1] != "runtime-full":
    errors.append(f"Dockerfile final (default) stage must be runtime-full (found: {stages[-1]})")
for tok in (
    "debian:bookworm-slim AS runtime-slim",
    "node:22-bookworm-slim AS runtime-full",
    "/usr/local/bin/fdbase-channel-plugin",
    "/usr/local/bin/fdbased --init-dirs",
    "FDBASED_UID=10001",
    "FDBASE_AGENT_UID=10002",
    "usermod -aG fdbase-agent fdbased",
    "/data/runtime/supervisor",
    "github.com/realchendahuang/fdbase/server/internal/config.Version=",
):
    if tok not in dockerfile:
        errors.append(f"Dockerfile missing required contract token: {tok!r}")

# 7. release.yml <-> deploy/systemd/install.sh tarball naming contract parity
release_yml = root / ".github/workflows/release.yml"
if not release_yml.is_file():
    errors.append("Missing .github/workflows/release.yml")
else:
    rtxt = release_yml.read_text(encoding="utf-8")
    itxt = (root / "deploy/systemd/install.sh").read_text(encoding="utf-8")
    for tok in ("fdbase_${VERSION}_linux_${ARCH}.tar.gz", "SHA256SUMS", "fdbase-channel-plugin", "web/dist", "-X main.Version=${VERSION}"):
        if tok not in rtxt:
            errors.append(f".github/workflows/release.yml missing release artifact contract token: {tok!r}")
    if "fdbase_${VERSION}_linux_${ARCH}.tar.gz" not in itxt:
        errors.append("deploy/systemd/install.sh tarball pattern does not match release.yml")

# 8. systemd/install.sh and oem/first-boot.sh must use `fdbased --init-dirs`
for rel in ("deploy/systemd/install.sh", "deploy/oem/first-boot.sh"):
    txt = (root / rel).read_text(encoding="utf-8")
    if "--init-dirs" not in txt:
        errors.append(f"{rel} must use `fdbased --init-dirs` instead of hand-copied mkdir lists")

# 9. Helm values Dual-UID & readiness/liveness invariants
helm_values = (root / "deploy/helm/fdbase/values.yaml").read_text(encoding="utf-8")
for tok in ("runAsUser: 10001", "agentUid: 10002", "/api/v1/healthz", "/api/v1/readyz", "refineryEngine:"):
    if tok not in helm_values:
        errors.append(f"deploy/helm/fdbase/values.yaml missing required token: {tok!r}")
if re.search(r"(?m)^\s*fsGroup:\s*10001\b", helm_values):
    errors.append("deploy/helm/fdbase/values.yaml must NOT set pod-level fsGroup: 10001 (leaks control-plane GID 10001 to UID 10002 agent-supervisor)")
if "change_me_strong_rustfs_secret" in helm_values:
    errors.append("deploy/helm/fdbase/values.yaml must NOT contain hardcoded plaintext RustFS secret")

# 9b. App Store manifests must not hardcode weak RustFS default secrets
for rel, weak_secret in (
    ("deploy/stores/1panel/docker-compose.yml", "fdbase_rustfs_change_me"),
    ("deploy/stores/casaos/docker-compose.yml", "fdbase_casaos_rustfs_change_me"),
):
    txt = (root / rel).read_text(encoding="utf-8")
    if weak_secret in txt:
        errors.append(f"{rel} must NOT hardcode weak RustFS secret {weak_secret!r}")

# 9c. Helm NetworkPolicy template must exist and block cloud IMDS egress
helm_netpol = root / "deploy/helm/fdbase/templates/networkpolicy.yaml"
if not helm_netpol.is_file():
    errors.append("Missing deploy/helm/fdbase/templates/networkpolicy.yaml (IMDS egress block)")
else:
    nptxt = helm_netpol.read_text(encoding="utf-8")
    for tok in ("169.254.169.254/32", "fd00:ec2::254/128"):
        if tok not in nptxt:
            errors.append(f"deploy/helm/fdbase/templates/networkpolicy.yaml missing IMDS deny CIDR {tok!r}")

# 10. Dual-UID agent-supervisor sidecar / systemd unit parity checks
supervisor_unit = root / "deploy/systemd/fdbase-agent-supervisor.service"
if not supervisor_unit.is_file():
    errors.append("Missing deploy/systemd/fdbase-agent-supervisor.service")
else:
    sutxt = supervisor_unit.read_text(encoding="utf-8")
    for tok in ("User=fdbase-agent", "Group=fdbase-agent", "--agent-supervisor", "RuntimeDirectoryPreserve=yes"):
        if tok not in sutxt:
            errors.append(f"deploy/systemd/fdbase-agent-supervisor.service missing required token: {tok!r}")
    if re.search(r"(?m)^\s*EnvironmentFile\s*=", sutxt):
        errors.append("deploy/systemd/fdbase-agent-supervisor.service must NOT load EnvironmentFile (zero-secret rule)")

fdbased_unit = (root / "deploy/systemd/fdbased.service").read_text(encoding="utf-8")
if "FDBASE_AGENT_SUPERVISOR_SOCKET" not in fdbased_unit:
    errors.append("deploy/systemd/fdbased.service missing required token: 'FDBASE_AGENT_SUPERVISOR_SOCKET'")

helm_cm = (root / "deploy/helm/fdbase/templates/configmap.yaml").read_text(encoding="utf-8")
if "FDBASE_AGENT_SUPERVISOR_SOCKET" not in helm_cm:
    errors.append("deploy/helm/fdbase/templates/configmap.yaml missing required token: 'FDBASE_AGENT_SUPERVISOR_SOCKET'")

helm_deploy = (root / "deploy/helm/fdbase/templates/deployment.yaml").read_text(encoding="utf-8")
if "agent-supervisor" not in helm_deploy:
    errors.append("deploy/helm/fdbase/templates/deployment.yaml missing required token: 'agent-supervisor'")

if errors:
    print(f"DEPLOY MANIFEST VERIFICATION FAILED ({len(errors)} issue(s)):", file=sys.stderr)
    for err in errors:
        print(f"  - {err}", file=sys.stderr)
    sys.exit(1)

print(f"Deploy manifest sync & invariant checks PASSED (VERSION={version}).")
PY
