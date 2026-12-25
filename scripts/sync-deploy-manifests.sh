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

# 2b. Expand stale ghcr.io/realchendahuang ban scan across server/ and web/ (os.walk pruning heavy dirs)
import os
skip_dirs = {".git", "node_modules", "dist", "bin", ".venv", "__pycache__"}
for directory in ("server", "web"):
    d = root / directory
    if not d.is_dir():
        continue
    for dirpath, dirnames, filenames in os.walk(d):
        dirnames[:] = sorted(dn for dn in dirnames if dn not in skip_dirs)
        for fname in sorted(filenames):
            f = pathlib.Path(dirpath) / fname
            if f.suffix.lower() in {".png", ".jpg", ".jpeg", ".gif", ".ico", ".woff", ".woff2", ".ttf", ".gz", ".zip"}:
                continue
            txt = f.read_text(encoding="utf-8", errors="replace")
            if re.search(r"ghcr\.io/realchendahuang\b", txt):
                errors.append(
                    f"Forbidden stale ghcr.io/realchendahuang namespace found in {f.relative_to(root).as_posix()}"
                )

# 2c. Workspace private release-key safety guard (*.priv.pem / .release-keys must NEVER reside in workspace)
ws_skip_dirs = {".git", "node_modules"}
for dirpath, dirnames, filenames in os.walk(root):
    if ".release-keys" in dirnames:
        rel_rk = (pathlib.Path(dirpath) / ".release-keys").relative_to(root).as_posix()
        errors.append(
            f"SECURITY BLOCK: private release key material found in workspace ({rel_rk}); "
            "move *.priv.pem / .release-keys outside the repository immediately"
        )
    dirnames[:] = sorted(dn for dn in dirnames if dn not in ws_skip_dirs and dn != ".release-keys")
    for fname in sorted(filenames):
        if fname == ".release-keys" or fname.endswith(".priv.pem"):
            rel_kp = (pathlib.Path(dirpath) / fname).relative_to(root).as_posix()
            errors.append(
                f"SECURITY BLOCK: private release key material found in workspace ({rel_kp}); "
                "move *.priv.pem / .release-keys outside the repository immediately"
            )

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
    "FDBASE_REQUIRE_DUAL_UID",
    "FDBASE_PROFILE",
    "FDBASE_PATCH_FILE",
    "FDBASE_TRUSTED_PROXIES",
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
    if re.search(r"network_mode:\s*[\"']?service:fdbase", txt):
        errors.append(
            f"{rel} must NOT attach agent-supervisor via network_mode: service:fdbase (use isolated fdbase-agent network)"
        )
    doc = None
    try:
        import yaml
        doc = yaml.safe_load(txt) or {}
    except ImportError:
        import json, shutil, subprocess
        if shutil.which("ruby"):
            res = subprocess.run(
                ["ruby", "-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true))"],
                input=txt,
                text=True,
                capture_output=True,
                check=False,
            )
            if res.returncode == 0 and res.stdout.strip():
                doc = json.loads(res.stdout)
    if isinstance(doc, dict):
        services = doc.get("services") or {}
        top_nets = doc.get("networks") or {}
        for svc_name, svc_cfg in services.items():
            if not isinstance(svc_cfg, dict) or not svc_name.endswith("-supervisor"):
                continue
            if svc_cfg.get("network_mode"):
                errors.append(f"{rel}: {svc_name} must not set network_mode")
            if svc_cfg.get("read_only") is not True:
                errors.append(f"{rel}: {svc_name} must set read_only: true")
            if not svc_cfg.get("pids_limit"):
                errors.append(f"{rel}: {svc_name} must set pids_limit")
            if str(svc_cfg.get("user") or "").strip() != "10002:10002":
                errors.append(f"{rel}: {svc_name} must run as user '10002:10002', found {svc_cfg.get('user')!r}")
            cap_drop = svc_cfg.get("cap_drop") or []
            if "ALL" not in cap_drop:
                errors.append(f"{rel}: {svc_name} must set cap_drop: [ALL]")
            sec_opt = svc_cfg.get("security_opt") or []
            if "no-new-privileges:true" not in sec_opt:
                errors.append(f"{rel}: {svc_name} must set security_opt: [no-new-privileges:true]")
            env_cfg = svc_cfg.get("environment") or {}
            env_keys = list(env_cfg.keys()) if isinstance(env_cfg, dict) else [str(x).split("=", 1)[0] for x in env_cfg]
            for forbidden_env in ("FDBASE_MASTER_KEY", "FDBASE_MASTER_KEY_PREV", "FDBASE_DATABASE_URL", "FDBASE_DATABASE_DIRECT_URL", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "MINIMAX_API_KEY"):
                if forbidden_env in env_keys:
                    errors.append(f"{rel}: {svc_name} must NOT receive control-plane secret env {forbidden_env!r}")
            nets = svc_cfg.get("networks") or []
            if isinstance(nets, dict):
                nets = list(nets.keys())
            if svc_name == "fdbase-plugin-supervisor":
                # Tier 2 .fdbpkg plugin supervisor joins ONLY fdbase-internal (for scoped role_app_<slug>
                # PG17 access & fdbase:8080 ext/wire v2 / netsec), never fdbase-edge or fdbase-agent*.
                if nets != ["fdbase-internal"]:
                    errors.append(
                        f"{rel}: {svc_name} must ONLY join ['fdbase-internal'], found {nets!r}"
                    )
                if rel == "deploy/compose/docker-compose.prod.yml":
                    net_def = top_nets.get("fdbase-internal") if isinstance(top_nets, dict) else None
                    if not isinstance(net_def, dict) or net_def.get("internal") is not True:
                        errors.append(f"{rel}: fdbase-internal network must set internal: true")
            else:
                if not nets:
                    errors.append(f"{rel}: {svc_name} must join an isolated fdbase-agent network")
                for n in nets:
                    if not str(n).startswith("fdbase-agent"):
                        errors.append(
                            f"{rel}: {svc_name} must ONLY join fdbase-agent* isolated network(s), found {n!r}"
                        )
                    net_def = top_nets.get(n) if isinstance(top_nets, dict) else None
                    if not isinstance(net_def, dict) or net_def.get("internal") is not True:
                        errors.append(
                            f"{rel}: isolated agent network {n!r} must set internal: true"
                        )
    else:
        for tok in ("read_only: true", "pids_limit:", "fdbase-agent"):
            if tok not in txt:
                errors.append(f"{rel} missing agent-supervisor isolation token {tok!r}")

# 4. Refinery sidecar (Kreuzberg MIT) & dedicated plugin supervisor in root & prod compose
for rel in ("docker-compose.yml", "deploy/compose/docker-compose.prod.yml"):
    txt = (root / rel).read_text(encoding="utf-8")
    if "ghcr.io/kreuzberg-dev/kreuzberg" not in txt:
        errors.append(f"Refinery profile in {rel} must default to ghcr.io/kreuzberg-dev/kreuzberg")
    for tok in ("fdbase-plugin-supervisor:", "FDBASE_PLUGIN_SUPERVISOR_SOCKET"):
        if tok not in txt:
            errors.append(f"{rel} missing required Tier 2 plugin supervisor token {tok!r}")

# 5. Dockerfile dual-target, Dual-UID & --init-dirs checks
dockerfile = (root / "Dockerfile").read_text(encoding="utf-8")
stages = re.findall(r"(?im)^FROM\s+.+\s+AS\s+([A-Za-z0-9._-]+)\s*$", dockerfile)
if "runtime-slim" not in stages or "runtime-full" not in stages:
    errors.append(f"Dockerfile must define both runtime-slim and runtime-full stages (found: {stages})")
elif stages[-1] != "runtime-full":
    errors.append(f"Dockerfile final (default) stage must be runtime-full (found: {stages[-1]})")
if "web-builder-slim" not in stages:
    errors.append(f"Dockerfile must define web-builder-slim stage for slim VITE_FDBASE_PROFILE=fde builds (found: {stages})")
for tok in (
    "ARG VITE_FDBASE_PROFILE=fde",
    "COPY --from=web-builder-slim /app/web/dist /app/web/dist",
    "debian:bookworm-slim AS runtime-slim",
    "node:22-bookworm-slim AS runtime-full",
    "/usr/local/bin/fdbased --init-dirs",
    "FDBASED_UID=10001",
    "FDBASE_AGENT_UID=10002",
    "usermod -aG fdbase-agent fdbased",
    "/data/runtime/supervisor",
    "/data/runtime/plugins",
    "github.com/fdbase/fdbase/server/internal/config.Version=",
    "FDBASE_PROFILE=enterprise",
    "FDBASE_PATCH_FILE=",
    "FDBASE_TRUSTED_PROXIES=",
    "FDBASE_REQUIRE_DUAL_UID=true",
):
    if tok not in dockerfile:
        errors.append(f"Dockerfile missing required contract token: {tok!r}")
if re.search(r"\bgosu\b", dockerfile):
    errors.append("Dockerfile must NOT install unused `gosu` package")

# 5b. Four-mode core env parity across .env.example, prod env, systemd, OEM, and Helm ConfigMap
four_mode_env_targets = [
    ".env.example",
    "deploy/compose/.env.prod.example",
    "deploy/systemd/pigsty-pg17.env.example",
    "deploy/oem/cloud-init/user-data.yaml",
    "deploy/helm/fdbase/templates/configmap.yaml",
]
for rel in four_mode_env_targets:
    txt = (root / rel).read_text(encoding="utf-8")
    for env_key in ("FDBASE_PROFILE", "FDBASE_PATCH_FILE", "FDBASE_TRUSTED_PROXIES", "FDBASE_REQUIRE_DUAL_UID"):
        if env_key not in txt:
            errors.append(f"{rel} missing required four-mode core env var {env_key!r}")

# 6. release.yml <-> deploy/systemd/install.sh tarball naming contract parity
release_yml = root / ".github/workflows/release.yml"
if not release_yml.is_file():
    errors.append("Missing .github/workflows/release.yml")
else:
    rtxt = release_yml.read_text(encoding="utf-8")
    itxt = (root / "deploy/systemd/install.sh").read_text(encoding="utf-8")
    for tok in ("fdbase_${VERSION}_linux_${ARCH}.tar.gz", "SHA256SUMS", "fdbase-conformance", "web/dist", "install.sh"):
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

# 9b. Production Compose & App Store manifests must not hardcode weak default secrets
prod_compose_txt = (root / "deploy/compose/docker-compose.prod.yml").read_text(encoding="utf-8")
if re.search(r"change_me_[A-Za-z0-9_]*", prod_compose_txt):
    errors.append("deploy/compose/docker-compose.prod.yml must NOT contain any weak change_me_* default secrets (use ${VAR:?must be set})")
for required_fail_closed in ("POSTGRES_PASSWORD:?", "RUSTFS_SECRET_KEY:?", "FDBASE_CLUSTER_SECRET:?"):
    if required_fail_closed not in prod_compose_txt:
        errors.append(f"deploy/compose/docker-compose.prod.yml missing fail-closed secret guard {required_fail_closed!r}")

for rel, weak_secret in (
    ("deploy/stores/1panel/docker-compose.yml", "fdbase_rustfs_change_me"),
    ("deploy/stores/casaos/docker-compose.yml", "fdbase_casaos_rustfs_change_me"),
):
    txt = (root / rel).read_text(encoding="utf-8")
    if weak_secret in txt:
        errors.append(f"{rel} must NOT hardcode weak RustFS secret {weak_secret!r}")

# 9d. Helm RustFS template must disable ServiceAccount token automount and support GitOps mode
helm_rustfs = (root / "deploy/helm/fdbase/templates/rustfs.yaml").read_text(encoding="utf-8")
for tok in ("automountServiceAccountToken: false", "gitopsMode"):
    if tok not in helm_rustfs:
        errors.append(f"deploy/helm/fdbase/templates/rustfs.yaml missing required token {tok!r}")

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

plugin_supervisor_unit = root / "deploy/systemd/fdbase-plugin-supervisor.service"
if not plugin_supervisor_unit.is_file():
    errors.append("Missing deploy/systemd/fdbase-plugin-supervisor.service")
else:
    putxt = plugin_supervisor_unit.read_text(encoding="utf-8")
    for tok in ("User=fdbase-agent", "Group=fdbase-agent", "--agent-supervisor", "RuntimeDirectoryPreserve=yes", "/var/lib/fdbase/runtime/plugins"):
        if tok not in putxt:
            errors.append(f"deploy/systemd/fdbase-plugin-supervisor.service missing required token: {tok!r}")
    if re.search(r"(?m)^\s*EnvironmentFile\s*=", putxt):
        errors.append("deploy/systemd/fdbase-plugin-supervisor.service must NOT load EnvironmentFile (zero-secret rule)")

fdbased_unit = (root / "deploy/systemd/fdbased.service").read_text(encoding="utf-8")
for tok in ("FDBASE_AGENT_SUPERVISOR_SOCKET", "FDBASE_PLUGIN_SUPERVISOR_SOCKET"):
    if tok not in fdbased_unit:
        errors.append(f"deploy/systemd/fdbased.service missing required token: {tok!r}")

helm_cm = (root / "deploy/helm/fdbase/templates/configmap.yaml").read_text(encoding="utf-8")
if "FDBASE_AGENT_SUPERVISOR_SOCKET" not in helm_cm:
    errors.append("deploy/helm/fdbase/templates/configmap.yaml missing required token: 'FDBASE_AGENT_SUPERVISOR_SOCKET'")

helm_deploy = (root / "deploy/helm/fdbase/templates/deployment.yaml").read_text(encoding="utf-8")
if "agent-supervisor" not in helm_deploy:
    errors.append("deploy/helm/fdbase/templates/deployment.yaml missing required token: 'agent-supervisor'")

# 11. Workspace Suite 4-sidecar production compose symmetry & security invariants
ws_compose = root / "deploy/compose/docker-compose.workspace.yml"
if not ws_compose.is_file():
    errors.append("Missing deploy/compose/docker-compose.workspace.yml")
else:
    wstxt = ws_compose.read_text(encoding="utf-8")
    ws_doc = None
    try:
        import yaml
        ws_doc = yaml.safe_load(wstxt) or {}
    except ImportError:
        import json, shutil, subprocess
        if shutil.which("ruby"):
            res = subprocess.run(
                ["ruby", "-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true))"],
                input=wstxt,
                text=True,
                capture_output=True,
                check=False,
            )
            if res.returncode == 0 and res.stdout.strip():
                ws_doc = json.loads(res.stdout)
    expected_ws_services = {
        "workspace-calendar": ("WORKSPACE_CALENDAR_PLUGIN_TOKEN", "WORKSPACE_CALENDAR_APP_SCHEMA_DSN", "ext:manage:workspace-calendar", "role_app_workspace_calendar"),
        "workspace-meetings": ("WORKSPACE_MEETINGS_PLUGIN_TOKEN", "WORKSPACE_MEETINGS_APP_SCHEMA_DSN", "ext:manage:workspace-meetings", "role_app_workspace_meetings"),
        "workspace-projects": ("WORKSPACE_PROJECTS_PLUGIN_TOKEN", "WORKSPACE_PROJECTS_APP_SCHEMA_DSN", "ext:manage:workspace-projects", "role_app_workspace_projects"),
        "workspace-hub-chat": ("WORKSPACE_HUB_CHAT_PLUGIN_TOKEN", "WORKSPACE_HUB_CHAT_APP_SCHEMA_DSN", "ext:manage:workspace-hub-chat", "role_app_workspace_hub_chat"),
    }
    if isinstance(ws_doc, dict):
        ws_services = ws_doc.get("services") or {}
        for svc_name, (tok_var, dsn_var, scope_hint, role_hint) in expected_ws_services.items():
            svc = ws_services.get(svc_name)
            if not isinstance(svc, dict):
                errors.append(f"deploy/compose/docker-compose.workspace.yml missing required sidecar service {svc_name!r}")
                continue
            if str(svc.get("user") or "").strip() != "10002:10002":
                errors.append(f"deploy/compose/docker-compose.workspace.yml: {svc_name} must run as user '10002:10002'")
            if svc.get("read_only") is not True:
                errors.append(f"deploy/compose/docker-compose.workspace.yml: {svc_name} must set read_only: true")
            if "ALL" not in (svc.get("cap_drop") or []):
                errors.append(f"deploy/compose/docker-compose.workspace.yml: {svc_name} must set cap_drop: [ALL]")
            if "no-new-privileges:true" not in (svc.get("security_opt") or []):
                errors.append(f"deploy/compose/docker-compose.workspace.yml: {svc_name} must set security_opt: [no-new-privileges:true]")
            if not isinstance(svc.get("healthcheck"), dict):
                errors.append(f"deploy/compose/docker-compose.workspace.yml: {svc_name} must define a healthcheck")
            env_map = svc.get("environment") or {}
            if not isinstance(env_map, dict):
                errors.append(f"deploy/compose/docker-compose.workspace.yml: {svc_name} environment must be a mapping")
                continue
            if env_map.get("FDBASE_PLUGIN_SLUG") != svc_name:
                errors.append(f"deploy/compose/docker-compose.workspace.yml: {svc_name} must pin FDBASE_PLUGIN_SLUG={svc_name!r}")
            tok_expr = str(env_map.get("FDBASE_PLUGIN_TOKEN") or "")
            dsn_expr = str(env_map.get("FDBASE_APP_SCHEMA_DSN") or "")
            if f"{tok_var}:?" not in tok_expr or scope_hint not in tok_expr:
                errors.append(f"deploy/compose/docker-compose.workspace.yml: {svc_name} must fail-closed on single-slug {tok_var} ({scope_hint})")
            if f"{dsn_var}:?" not in dsn_expr or role_hint not in dsn_expr:
                errors.append(f"deploy/compose/docker-compose.workspace.yml: {svc_name} must fail-closed on least-privilege {dsn_var} ({role_hint})")
    else:
        for svc_name, (tok_var, dsn_var, scope_hint, role_hint) in expected_ws_services.items():
            for tok in (svc_name, tok_var, dsn_var, scope_hint, role_hint):
                if tok not in wstxt:
                    errors.append(f"deploy/compose/docker-compose.workspace.yml missing token {tok!r}")
    import shutil as _shutil, subprocess as _subprocess
    if _shutil.which("docker"):
        clean_env = {k: v for k, v in os.environ.items() if not k.startswith("WORKSPACE_")}
        fail_closed = _subprocess.run(
            ["docker", "compose", "-f", str(ws_compose), "config", "-q"],
            env=clean_env,
            capture_output=True,
            text=True,
            check=False,
        )
        if fail_closed.returncode == 0:
            errors.append("deploy/compose/docker-compose.workspace.yml must fail-closed when required per-slug tokens/DSNs are unset")
        valid_env = dict(clean_env)
        valid_env.update({
            "WORKSPACE_CALENDAR_PLUGIN_TOKEN": "ci-cal-tok",
            "WORKSPACE_MEETINGS_PLUGIN_TOKEN": "ci-mtg-tok",
            "WORKSPACE_PROJECTS_PLUGIN_TOKEN": "ci-prj-tok",
            "WORKSPACE_HUB_CHAT_PLUGIN_TOKEN": "ci-hub-tok",
            "WORKSPACE_CALENDAR_APP_SCHEMA_DSN": "postgres://role_app_workspace_calendar:ci@postgres:5432/fdbase",
            "WORKSPACE_MEETINGS_APP_SCHEMA_DSN": "postgres://role_app_workspace_meetings:ci@postgres:5432/fdbase",
            "WORKSPACE_PROJECTS_APP_SCHEMA_DSN": "postgres://role_app_workspace_projects:ci@postgres:5432/fdbase",
            "WORKSPACE_HUB_CHAT_APP_SCHEMA_DSN": "postgres://role_app_workspace_hub_chat:ci@postgres:5432/fdbase",
        })
        ok_cfg = _subprocess.run(
            ["docker", "compose", "-f", str(ws_compose), "config", "-q"],
            env=valid_env,
            capture_output=True,
            text=True,
            check=False,
        )
        if ok_cfg.returncode != 0:
            errors.append(f"deploy/compose/docker-compose.workspace.yml failed `docker compose config -q`: {ok_cfg.stderr.strip()}")

if errors:
    print(f"DEPLOY MANIFEST VERIFICATION FAILED ({len(errors)} issue(s)):", file=sys.stderr)
    for err in errors:
        print(f"  - {err}", file=sys.stderr)
    sys.exit(1)

print(f"Deploy manifest sync & invariant checks PASSED (VERSION={version}).")
PY
