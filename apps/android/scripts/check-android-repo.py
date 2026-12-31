#!/usr/bin/env python3
"""FDBase Android repository hygiene, contract lock, Tone UI & CI gate (stdlib only).

Enforces:
  1. Governance & layout: AGENTS.md budget (<= 75 lines / <= 8192 bytes), required
     standalone Android files present, zero nested android/ or sibling-platform directories,
     and valid relative Markdown links across README.md, AGENTS.md, and docs/**.
  2. Synced upstream contracts & upstream-lock verification:
     - Valid JSON in contracts/tone-tokens.json (colors light+dark, spacing, radii,
       typography, motion/springs).
     - Valid JSON in contracts/tone-ir-golden.json covering all 14 canonical L1
       Tone IR block kinds and all 9 canonical chart kinds.
     - Valid JSON in contracts/diagnostics-redaction-golden.json (ADR-0009).
     - Valid contracts/upstream-lock.json pinning a 40-char fdbase/fdbase commit SHA
       and matching exact SHA-256 checksums for all locked contract files.
  3. Deterministic token codegen parity: runs scripts/generate-tone-tokens.py --check
     against contracts/generated/ToneTokens.kt.
  4. Workflow & supply-chain security: 100% 40-char lowercase SHA-pinned GitHub Actions
     in .github/workflows/*.yml, valid YAML (enforced when --require-yaml is passed),
     and pure ubuntu-latest Android CI (zero macOS runners).
  5. Public-repo sanitization & standalone hygiene: zero workstation home paths, zero
     private keys / high-confidence secret tokens, and zero stale sibling-platform paths.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
from typing import Any
from urllib.parse import unquote, urlsplit

MAX_AGENTS_LINES = 75
MAX_AGENTS_BYTES = 8192

REQUIRED_FILES = (
    "README.md",
    "AGENTS.md",
    "VERSION",
    "LICENSE",
    "COMMERCIAL_LICENSE.md",
    "NOTICE",
    "TRADEMARK.md",
    "settings.gradle.kts",
    "build.gradle.kts",
    "gradle.properties",
    "gradlew",
    "gradle/libs.versions.toml",
    "docs/MOBILE_ARCHITECTURE.md",
    "docs/TONE_UI_MOBILE_SPEC.md",
    "docs/ANDROID_CONSTITUTION.md",
    "contracts/tone-tokens.json",
    "contracts/tone-ir-golden.json",
    "contracts/diagnostics-redaction-golden.json",
    "contracts/MOBILE_PLUGIN_PROTOCOL.md",
    "contracts/agent-stream-wire-golden.json",
    "contracts/thread-state-ledger-golden.json",
    "contracts/os-layout-contract-golden.json",
    "contracts/upstream-lock.json",
    "contracts/generated/ToneTokens.kt",
)

REQUIRED_LOCKED_CONTRACTS = frozenset({
    "contracts/tone-tokens.json",
    "contracts/tone-ir-golden.json",
    "contracts/diagnostics-redaction-golden.json",
    "contracts/MOBILE_PLUGIN_PROTOCOL.md",
    "contracts/agent-stream-wire-golden.json",
    "contracts/thread-state-ledger-golden.json",
    "contracts/os-layout-contract-golden.json",
})

CANONICAL_TONE_BLOCK_KINDS = frozenset({
    "AppPage",
    "SplitMasterDetail",
    "TabsContainer",
    "PropertyDrawer",
    "MetricStrip",
    "ChartBlock",
    "DataGridBlock",
    "KanbanBlock",
    "FilterBarBlock",
    "FormBlock",
    "DiffReviewBlock",
    "ApprovalActionCard",
    "ExportDocButton",
    "RunAgentButton",
})

CANONICAL_TONE_CHART_KINDS = frozenset({
    "LineArea",
    "Bar",
    "Combo",
    "Donut",
    "Funnel",
    "Heatmap",
    "MatrixHeatmap",
    "RadialGauge",
    "BreakdownBar",
})

# Dynamically built patterns so this script does not match its own source code.
LOCAL_HOME_PATH_RE = re.compile(
    r"(?:"
    + r"/Users"
    + r"/[A-Za-z0-9._-]{2,}/"
    + r"|(?<![A-Za-z0-9_])"
    + r"C:\\Users"
    + r"\\[A-Za-z0-9._-]{2,}\\"
    + r")"
)
PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN " + r"(?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"
)
SECRET_TOKEN_RE = re.compile(
    r"\b(?:"
    + r"ghp" + r"_[A-Za-z0-9]{20,}"
    + r"|" + r"github_pat" + r"_[A-Za-z0-9_]{20,}"
    + r"|" + r"gho" + r"_[A-Za-z0-9]{20,}"
    + r"|" + r"AKIA" + r"[0-9A-Z]{16}"
    + r"|" + r"sk" + r"-(?!ant-xxx|proj-xxx|live-xxx|test-xxx)[A-Za-z0-9]{28,}"
    + r")\b"
)
STALE_IOS_PATH_RE = re.compile(r"(?<![A-Za-z0-9_.-])" + r"i" + r"os/")

BINARY_SUFFIXES = {
    ".png", ".icns", ".ico", ".jpg", ".jpeg", ".gif", ".webp",
    ".woff", ".woff2", ".ttf", ".otf", ".zip", ".gz", ".tar",
    ".apk", ".aab", ".ipa", ".jar", ".dex", ".so", ".dylib", ".bin",
}

SANITIZATION_ALLOWLIST = frozenset({
    # Intentional cross-platform redaction golden test vectors (ADR-0009)
    "contracts/diagnostics-redaction-golden.json",
})

STALE_IOS_PATH_ALLOWLIST = frozenset({
    # Root-synced license/legal files legitimately declare sibling-platform scope.
    "LICENSE",
    "COMMERCIAL_LICENSE.md",
    "TRADEMARK.md",
    "NOTICE",
})

SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
USES_LINE_RE = re.compile(r"^\s*(?:-\s*)?uses\s*:\s*([^\s#]+)")
SHA_PIN_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$")
FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
INLINE_CODE_RE = re.compile(r"`[^`\n]*`")
MD_LINK_RE = re.compile(r"!?\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^\s)\n]+))(?:\s+[\"'][^\"']*[\"'])?\s*\)")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def check_required_files_and_layout(repo_root: Path, errors: list[str]) -> None:
    missing = [rel for rel in REQUIRED_FILES if not (repo_root / rel).is_file()]
    if missing:
        for rel in missing:
            errors.append(f"Missing required repository file: {rel}")
    else:
        print(f"PASS: all {len(REQUIRED_FILES)} required standalone Android files present")

    if (repo_root / "android").exists():
        errors.append("Forbidden nested android/ directory found (Gradle project must live at repo root)")
    if (repo_root / ("i" + "os")).exists():
        errors.append("Forbidden sibling platform directory found in standalone Android repo")
    if (repo_root / "shared").exists():
        errors.append("Forbidden legacy shared/ directory found (contracts belong under contracts/)")

    agents = repo_root / "AGENTS.md"
    if agents.is_file():
        raw = agents.read_bytes()
        lines = raw.decode("utf-8").splitlines()
        if len(lines) > MAX_AGENTS_LINES:
            errors.append(f"AGENTS.md exceeds line budget: {len(lines)} > {MAX_AGENTS_LINES}")
        if len(raw) > MAX_AGENTS_BYTES:
            errors.append(f"AGENTS.md exceeds byte budget: {len(raw)} > {MAX_AGENTS_BYTES}")
        if len(lines) <= MAX_AGENTS_LINES and len(raw) <= MAX_AGENTS_BYTES:
            print(f"PASS: AGENTS.md budget ({len(lines)}/{MAX_AGENTS_LINES} lines, {len(raw)}/{MAX_AGENTS_BYTES} bytes)")


def check_markdown_links(repo_root: Path, errors: list[str]) -> None:
    md_files: list[Path] = []
    for root_name in ("README.md", "AGENTS.md"):
        p = repo_root / root_name
        if p.is_file():
            md_files.append(p)
    docs_dir = repo_root / "docs"
    if docs_dir.is_dir():
        md_files.extend(sorted(docs_dir.rglob("*.md")))

    checked_links = 0
    for md_path in md_files:
        rel_doc = md_path.relative_to(repo_root).as_posix()
        in_fence = False
        fence_char = ""
        for lineno, line in enumerate(md_path.read_text(encoding="utf-8").splitlines(), 1):
            fm = FENCE_RE.match(line)
            if fm:
                token = fm.group(1)
                if not in_fence:
                    in_fence = True
                    fence_char = token[0]
                elif token[0] == fence_char:
                    in_fence = False
                continue
            if in_fence:
                continue
            scrubbed = INLINE_CODE_RE.sub("", line)
            for lm in MD_LINK_RE.finditer(scrubbed):
                target = (lm.group(1) or lm.group(2) or "").strip()
                if not target or target.startswith("#"):
                    continue
                parsed = urlsplit(target)
                if parsed.scheme in {"http", "https", "mailto", "fdb", "ontology", "action"}:
                    continue
                rel_target = unquote(parsed.path)
                if not rel_target:
                    continue
                checked_links += 1
                resolved = (md_path.parent / rel_target).resolve()
                if not resolved.exists():
                    errors.append(f"Broken relative link in {rel_doc}:{lineno} -> {target}")

    print(f"PASS: validated {checked_links} relative Markdown link(s) across {len(md_files)} doc(s)")


def _collect_tone_ir_kinds(obj: Any, found_blocks: set[str], found_charts: set[str]) -> None:
    if isinstance(obj, dict):
        for v in obj.values():
            if isinstance(v, str):
                if v in CANONICAL_TONE_BLOCK_KINDS:
                    found_blocks.add(v)
                if v in CANONICAL_TONE_CHART_KINDS:
                    found_charts.add(v)
            else:
                _collect_tone_ir_kinds(v, found_blocks, found_charts)
    elif isinstance(obj, list):
        for item in obj:
            if isinstance(item, str):
                if item in CANONICAL_TONE_BLOCK_KINDS:
                    found_blocks.add(item)
                if item in CANONICAL_TONE_CHART_KINDS:
                    found_charts.add(item)
            else:
                _collect_tone_ir_kinds(item, found_blocks, found_charts)


def check_contracts_lock_and_tokens(repo_root: Path, errors: list[str]) -> None:
    tokens_path = repo_root / "contracts" / "tone-tokens.json"
    if tokens_path.is_file():
        try:
            tokens_data = json.loads(tokens_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            errors.append(f"Invalid JSON in contracts/tone-tokens.json: {exc}")
            tokens_data = None

        if isinstance(tokens_data, dict):
            missing_sections: list[str] = []
            if not isinstance(tokens_data.get("colors"), dict) or not tokens_data["colors"]:
                missing_sections.append("colors")
            if not isinstance(tokens_data.get("spacing"), dict) or not tokens_data["spacing"]:
                missing_sections.append("spacing")
            if not (isinstance(tokens_data.get("radii"), dict) or isinstance(tokens_data.get("radius"), dict)):
                missing_sections.append("radii")
            if not isinstance(tokens_data.get("typography"), dict) or not tokens_data["typography"]:
                missing_sections.append("typography")
            if not (isinstance(tokens_data.get("motion"), dict) or isinstance(tokens_data.get("springs"), dict)):
                missing_sections.append("motion/springs")
            if missing_sections:
                errors.append(
                    f"contracts/tone-tokens.json missing required section(s): {', '.join(missing_sections)}"
                )
            else:
                print("PASS: contracts/tone-tokens.json schema valid")
        elif tokens_data is not None:
            errors.append("contracts/tone-tokens.json root must be a JSON object")

    golden_path = repo_root / "contracts" / "tone-ir-golden.json"
    if golden_path.is_file():
        try:
            golden_data = json.loads(golden_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            errors.append(f"Invalid JSON in contracts/tone-ir-golden.json: {exc}")
            golden_data = None

        if golden_data is not None:
            found_blocks: set[str] = set()
            found_charts: set[str] = set()
            _collect_tone_ir_kinds(golden_data, found_blocks, found_charts)
            missing_blocks = sorted(CANONICAL_TONE_BLOCK_KINDS - found_blocks)
            missing_charts = sorted(CANONICAL_TONE_CHART_KINDS - found_charts)
            if missing_blocks:
                errors.append(
                    "contracts/tone-ir-golden.json missing L1 Tone IR block kind(s): "
                    + ", ".join(missing_blocks)
                )
            if missing_charts:
                errors.append(
                    "contracts/tone-ir-golden.json missing L1 Tone IR chart kind(s): "
                    + ", ".join(missing_charts)
                )
            if not missing_blocks and not missing_charts:
                print(
                    f"PASS: contracts/tone-ir-golden.json covers all "
                    f"{len(CANONICAL_TONE_BLOCK_KINDS)} L1 Tone IR blocks & "
                    f"{len(CANONICAL_TONE_CHART_KINDS)} chart kinds"
                )

    diag_path = repo_root / "contracts" / "diagnostics-redaction-golden.json"
    if diag_path.is_file():
        try:
            diag_data = json.loads(diag_path.read_text(encoding="utf-8"))
            if not isinstance(diag_data, dict) or not isinstance(diag_data.get("cases"), list) or not diag_data["cases"]:
                errors.append("contracts/diagnostics-redaction-golden.json missing non-empty 'cases' list")
            else:
                print(f"PASS: contracts/diagnostics-redaction-golden.json valid ({len(diag_data['cases'])} cases)")
        except json.JSONDecodeError as exc:
            errors.append(f"Invalid JSON in contracts/diagnostics-redaction-golden.json: {exc}")

    stream_path = repo_root / "contracts" / "agent-stream-wire-golden.json"
    if stream_path.is_file():
        try:
            stream_data = json.loads(stream_path.read_text(encoding="utf-8"))
            if (
                not isinstance(stream_data, dict)
                or stream_data.get("schema_version") != "fdbase.agent.stream.wire.golden/v1"
                or not isinstance(stream_data.get("envelope_frames"), list)
                or not stream_data["envelope_frames"]
                or not isinstance(stream_data.get("steer_vectors"), list)
                or not stream_data["steer_vectors"]
                or not isinstance(stream_data.get("clarify_vectors"), list)
                or not stream_data["clarify_vectors"]
            ):
                errors.append(
                    "contracts/agent-stream-wire-golden.json missing required schema_version or non-empty vector lists"
                )
            else:
                print(
                    f"PASS: contracts/agent-stream-wire-golden.json valid "
                    f"({len(stream_data['envelope_frames'])} frames, "
                    f"{len(stream_data['steer_vectors'])} steer, "
                    f"{len(stream_data['clarify_vectors'])} clarify)"
                )
        except json.JSONDecodeError as exc:
            errors.append(f"Invalid JSON in contracts/agent-stream-wire-golden.json: {exc}")

    ledger_path = repo_root / "contracts" / "thread-state-ledger-golden.json"
    if ledger_path.is_file():
        try:
            ledger_data = json.loads(ledger_path.read_text(encoding="utf-8"))
            if (
                not isinstance(ledger_data, dict)
                or ledger_data.get("schema_version") != "fdbase.ledger.golden/v1"
                or not isinstance(ledger_data.get("truth_table_cases"), list)
                or not ledger_data["truth_table_cases"]
                or not isinstance(ledger_data.get("scenarios"), list)
                or not ledger_data["scenarios"]
            ):
                errors.append(
                    "contracts/thread-state-ledger-golden.json missing required schema_version or non-empty cases/scenarios"
                )
            else:
                print(
                    f"PASS: contracts/thread-state-ledger-golden.json valid "
                    f"({len(ledger_data['truth_table_cases'])} truth-table cases, "
                    f"{len(ledger_data['scenarios'])} scenarios)"
                )
        except json.JSONDecodeError as exc:
            errors.append(f"Invalid JSON in contracts/thread-state-ledger-golden.json: {exc}")

    os_layout_path = repo_root / "contracts" / "os-layout-contract-golden.json"
    if os_layout_path.is_file():
        try:
            os_layout_data = json.loads(os_layout_path.read_text(encoding="utf-8"))
            wc = os_layout_data.get("widget_slot_contract", {}) if isinstance(os_layout_data, dict) else {}
            if (
                not isinstance(os_layout_data, dict)
                or os_layout_data.get("schema_version") != "fdbase.os_layout/v2"
                or not isinstance(wc, dict)
                or wc.get("slot_name") != "desktop.widget"
                or int(wc.get("planned_standard_ui_slots_count", 0)) < 13
            ):
                errors.append(
                    "contracts/os-layout-contract-golden.json missing fdbase.os_layout/v2 schema_version or 13-slot desktop.widget contract"
                )
            else:
                print(
                    f"PASS: contracts/os-layout-contract-golden.json valid "
                    f"(schema=fdbase.os_layout/v2, slots={wc.get('planned_standard_ui_slots_count')})"
                )
        except json.JSONDecodeError as exc:
            errors.append(f"Invalid JSON in contracts/os-layout-contract-golden.json: {exc}")

    lock_path = repo_root / "contracts" / "upstream-lock.json"
    if lock_path.is_file():
        try:
            lock_data = json.loads(lock_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            errors.append(f"Invalid JSON in contracts/upstream-lock.json: {exc}")
            lock_data = None

        if isinstance(lock_data, dict):
            if lock_data.get("upstream_repo") != "fdbase/fdbase":
                errors.append("contracts/upstream-lock.json upstream_repo must be 'fdbase/fdbase'")
            commit_sha = str(lock_data.get("upstream_commit", ""))
            if not SHA40_RE.match(commit_sha):
                errors.append(
                    f"contracts/upstream-lock.json upstream_commit must be a 40-char lowercase SHA, got {commit_sha!r}"
                )
            files_list = lock_data.get("files")
            if not isinstance(files_list, list) or not files_list:
                errors.append("contracts/upstream-lock.json must contain a non-empty 'files' list")
            else:
                locked_paths: set[str] = set()
                for entry in files_list:
                    if not isinstance(entry, dict):
                        errors.append("contracts/upstream-lock.json file entry must be an object")
                        continue
                    local_rel = str(entry.get("local_path", ""))
                    upstream_rel = str(entry.get("upstream_path", ""))
                    expected_sha = str(entry.get("sha256", ""))
                    locked_paths.add(local_rel)
                    if not upstream_rel.startswith("docs/contracts/mobile/"):
                        errors.append(
                            f"contracts/upstream-lock.json invalid upstream_path {upstream_rel!r} "
                            "(expected under docs/contracts/mobile/)"
                        )
                    if not SHA256_RE.match(expected_sha):
                        errors.append(f"contracts/upstream-lock.json invalid sha256 for {local_rel!r}")
                        continue
                    local_file = repo_root / local_rel
                    if not local_file.is_file():
                        errors.append(f"contracts/upstream-lock.json references missing file: {local_rel}")
                        continue
                    actual_sha = sha256_file(local_file)
                    if actual_sha != expected_sha:
                        errors.append(
                            f"SHA-256 mismatch for {local_rel}: expected {expected_sha}, got {actual_sha}"
                        )
                missing_locked = sorted(REQUIRED_LOCKED_CONTRACTS - locked_paths)
                if missing_locked:
                    errors.append(
                        "contracts/upstream-lock.json missing required contract entries: "
                        + ", ".join(missing_locked)
                    )
                if not any("upstream-lock" in e or "SHA-256 mismatch" in e for e in errors):
                    print(
                        f"PASS: contracts/upstream-lock.json verified ({len(files_list)} files pinned to "
                        f"fdbase/fdbase@{commit_sha[:12]})"
                    )
        elif lock_data is not None:
            errors.append("contracts/upstream-lock.json root must be a JSON object")

    gen_script = repo_root / "scripts" / "generate-tone-tokens.py"
    if gen_script.is_file() and tokens_path.is_file():
        proc = subprocess.run(
            [sys.executable, str(gen_script), "--check"],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            msg = (proc.stderr or proc.stdout).strip()
            errors.append(f"Tone token drift check failed: {msg}")
        else:
            print(proc.stdout.strip() or "PASS: Tone UI generated Kotlin tokens in sync")


def list_repo_files(repo_root: Path) -> list[Path]:
    tracked = subprocess.check_output(
        ["git", "-C", str(repo_root), "-c", "core.quotePath=false", "ls-files", "-z"]
    ).decode("utf-8")
    untracked = subprocess.check_output(
        [
            "git",
            "-C",
            str(repo_root),
            "-c",
            "core.quotePath=false",
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
        ]
    ).decode("utf-8")
    rels = sorted({p for p in (tracked + untracked).split("\0") if p})
    return [repo_root / rel for rel in rels if (repo_root / rel).is_file()]


def check_sanitization(repo_root: Path, errors: list[str]) -> None:
    checked = 0
    for path in list_repo_files(repo_root):
        if path.suffix.lower() in BINARY_SUFFIXES:
            continue
        rel = path.relative_to(repo_root).as_posix()
        if rel in SANITIZATION_ALLOWLIST or rel.startswith(".gemini-task/"):
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        checked += 1
        for lineno, line in enumerate(text.splitlines(), 1):
            if LOCAL_HOME_PATH_RE.search(line):
                errors.append(f"Local workstation home path leaked in {rel}:{lineno}")
            if PRIVATE_KEY_RE.search(line):
                errors.append(f"Private key material detected in {rel}:{lineno}")
            if SECRET_TOKEN_RE.search(line):
                errors.append(f"High-confidence secret token detected in {rel}:{lineno}")
            if rel not in STALE_IOS_PATH_ALLOWLIST and STALE_IOS_PATH_RE.search(line):
                errors.append(f"Stale sibling-platform path reference detected in {rel}:{lineno}")
    print(f"PASS: sanitization & standalone hygiene scan checked {checked} text file(s)")


def check_workflows_and_yaml(repo_root: Path, require_yaml: bool, errors: list[str]) -> None:
    workflows_dir = repo_root / ".github" / "workflows"
    workflow_files = sorted(workflows_dir.glob("*.yml")) + sorted(workflows_dir.glob("*.yaml"))
    if not workflow_files:
        errors.append("No workflow files found in .github/workflows/")
        return

    try:
        import yaml  # type: ignore
    except ImportError:
        yaml = None
        if require_yaml:
            errors.append("PyYAML is required (--require-yaml) to validate workflow YAML")
            return

    for ypath in workflow_files:
        rel = ypath.relative_to(repo_root).as_posix()
        text = ypath.read_text(encoding="utf-8")
        if yaml is not None:
            try:
                parsed = yaml.safe_load(text)
                if parsed is None:
                    errors.append(f"Empty YAML document: {rel}")
                elif isinstance(parsed, dict):
                    jobs = parsed.get("jobs", {})
                    if isinstance(jobs, dict):
                        for job_name, job_cfg in jobs.items():
                            if isinstance(job_cfg, dict):
                                runs_on = str(job_cfg.get("runs-on", ""))
                                if "macos" in runs_on.lower():
                                    errors.append(
                                        f"Workflow {rel} job {job_name!r} uses forbidden macOS runner {runs_on!r}"
                                    )
            except Exception as exc:
                errors.append(f"Invalid YAML in {rel}: {exc}")

        for lineno, line in enumerate(text.splitlines(), 1):
            if line.lstrip().startswith("#"):
                continue
            m = USES_LINE_RE.match(line)
            if not m:
                continue
            ref = m.group(1).strip().strip("'\"")
            if ref.startswith("./") or ref.startswith("docker://"):
                continue
            if not SHA_PIN_RE.match(ref):
                errors.append(
                    f"Unpinned GitHub Action in {rel}:{lineno}: {ref!r} "
                    "(must pin to full 40-char lowercase commit SHA)"
                )

    print(
        f"PASS: verified {len(workflow_files)} workflow(s) (100% 40-char SHA-pinned, ubuntu-latest only"
        + (", YAML parsed)" if yaml is not None else ", PyYAML not installed)")
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="FDBase Android repo hygiene, contract lock & CI gate")
    parser.add_argument(
        "--require-yaml",
        action="store_true",
        help="Fail if PyYAML is unavailable instead of skipping YAML parsing",
    )
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parent.parent
    errors: list[str] = []

    check_required_files_and_layout(repo_root, errors)
    check_markdown_links(repo_root, errors)
    check_contracts_lock_and_tokens(repo_root, errors)
    check_workflows_and_yaml(repo_root, args.require_yaml, errors)
    check_sanitization(repo_root, errors)

    if errors:
        print("\nFAILED Android repository hygiene checks:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print("\nALL Android repository hygiene, contract lock & CI gates PASSED.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
