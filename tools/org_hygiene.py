#!/usr/bin/env python3
"""FDBase Organization Local & CI Hygiene Gate.

Canonical rule definitions mirrored in `.github/workflows/reusable-hygiene.yml`
and `.github/workflows/reusable-fitout-ci.yml` (enforced by `tests/test_workflows.py`).

Run locally in any FDBase repository before pushing:
    python3 tools/org_hygiene.py
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys


# BEGIN_HYGIENE_PATTERNS
# Build patterns dynamically so hygiene scripts/workflows never self-trigger.
LOCAL_PATH_RE = re.compile(
    r"(?:"
    + r"/Users" + r"/[A-Za-z0-9._-]{2,}/"
    + r"|(?<![A-Za-z0-9_])"
    + r"C:\\Users" + r"\\[A-Za-z0-9._-]{2,}\\"
    + r")"
)
PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN " + r"(?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----"
)
SECRET_TOKEN_RE = re.compile(
    r"\b(?:"
    + r"gh[pousr]" + r"_[A-Za-z0-9]{20,}"
    + r"|" + r"github_pat" + r"_[A-Za-z0-9_]{20,}"
    + r"|" + r"AKIA" + r"(?!IOSFODNN7EXAMPLE)[0-9A-Z]{16}"
    + r"|" + r"AIza" + r"[0-9A-Za-z_-]{35}"
    + r"|" + r"xox[baprs]" + r"-[A-Za-z0-9-]{10,}"
    + r"|" + r"npm" + r"_[A-Za-z0-9]{30,}"
    + r"|" + r"pypi" + r"-AgEI[A-Za-z0-9_-]{30,}"
    + r"|" + r"sk" + r"_live_(?!xxx|placeholder|example|dummy|fake)[A-Za-z0-9]{20,}"
    + r"|" + r"sk" + r"-(?:ant-api\d+-|proj-|svcacct-)(?!xxx|placeholder|example|dummy|fake)[A-Za-z0-9_-]{20,}"
    + r"|" + r"sk" + r"-(?!ant-|proj-|svcacct-|live-|test-|placeholder|example|dummy|fake)[A-Za-z0-9]{28,}"
    + r")\b"
)
SHA_PIN_RE = re.compile(
    r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$"
)
ORG_REUSABLE_RE = re.compile(
    r"^fdbase/\.github/\.github/workflows/[A-Za-z0-9._-]+\.ya?ml@(?:main|[0-9a-f]{40})$"
)
UNTRUSTED_EXPR_RE = re.compile(
    r"\$\{\{\s*(?:"
    + r"github\.head_ref"
    + r"|github\.event\.(?:"
    + r"issue\.(?:title|body)"
    + r"|pull_request\.(?:title|body|head\.ref|head\.label)"
    + r"|comment\.body"
    + r"|review\.body"
    + r"|review_comment\.body"
    + r"|discussion\.(?:title|body)"
    + r"|head_commit\.(?:message|author\.(?:name|email))"
    + r"|commits\[[^\]]+\]\.(?:message|author\.(?:name|email))"
    + r")"
    + r")\s*\}\}"
)
PWN_REQUEST_REF_RE = re.compile(
    r"(?:"
    + r"github\.event\.pull_request\.head"
    + r"|github\.head_ref"
    + r")"
)
ALLOWED_ENV_SUFFIXES = (".example", ".sample", ".template", ".dist", ".ci")
BINARY_SUFFIXES = {
    ".png", ".icns", ".ico", ".jpg", ".jpeg", ".gif", ".webp", ".avif",
    ".woff", ".woff2", ".ttf", ".otf", ".zip", ".gz", ".tar", ".tgz",
    ".dmg", ".exe", ".dll", ".so", ".dylib", ".wasm", ".bin", ".pdf",
    ".xlsx", ".docx", ".pptx", ".fdbpkg",
    ".jar", ".keystore", ".jks", ".p12", ".mobileprovision",
}
# END_HYGIENE_PATTERNS


def is_helm_template(rel_path: Path, content: str, root: Path) -> bool:
    if "/templates/" not in f"/{rel_path.as_posix()}" or "{{" not in content:
        return False
    for parent in rel_path.parents:
        full_parent = root / parent
        if (full_parent / "Chart.yaml").is_file() or (full_parent / "Chart.yml").is_file():
            return True
    return False


def run_hygiene(
    repo_root: Path,
    *,
    check_yaml: bool = True,
    check_json: bool = True,
    check_sha_pins: bool = True,
    check_secrets: bool = True,
    check_local_paths: bool = True,
    forbid_self_hosted: bool = True,
    check_workflow_security: bool = True,
    yaml_ignore_regex: str = "",
    path_ignore_regex: str = "",
) -> dict[str, object]:
    yaml_ignore_re = re.compile(yaml_ignore_regex) if yaml_ignore_regex else None
    path_ignore_re = re.compile(path_ignore_regex) if path_ignore_regex else None

    tracked = [
        p
        for p in subprocess.check_output(
            ["git", "-C", str(repo_root), "ls-files", "-z"]
        )
        .decode("utf-8")
        .split("\0")
        if p
    ]

    need_yaml = check_yaml or check_sha_pins or forbid_self_hosted or check_workflow_security
    yaml_mod = None
    if need_yaml:
        import yaml as yaml_mod  # type: ignore

    errors: list[str] = []
    scanned_text = 0
    json_checked = 0
    yaml_checked = 0
    uses_checked = 0

    for rel in tracked:
        rel_path = Path(rel)
        path = repo_root / rel_path
        if not path.is_file():
            continue

        base = path.name
        if check_secrets and (base == ".env" or base.startswith(".env.")):
            if not base.endswith(ALLOWED_ENV_SUFFIXES):
                errors.append(f"secret-file: tracked env file is forbidden: {rel}")

        if path_ignore_re and path_ignore_re.search(rel):
            continue

        suffix = path.suffix.lower()
        if suffix in BINARY_SUFFIXES:
            continue

        raw = path.read_bytes()
        if b"\x00" in raw[:8192]:
            continue

        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            continue

        scanned_text += 1

        if check_local_paths or check_secrets:
            for lineno, line in enumerate(text.splitlines(), start=1):
                if check_local_paths and LOCAL_PATH_RE.search(line):
                    errors.append(f"local-path: {rel}:{lineno} contains a workstation home path")
                if check_secrets and PRIVATE_KEY_RE.search(line):
                    errors.append(f"private-key: {rel}:{lineno} contains a private key header")
                if check_secrets and SECRET_TOKEN_RE.search(line):
                    errors.append(f"secret-token: {rel}:{lineno} matches a high-confidence token pattern")

        if check_json and suffix == ".json":
            lower_base = base.lower()
            if not lower_base.startswith("tsconfig") and "/.vscode/" not in f"/{rel}":
                try:
                    json.loads(text)
                    json_checked += 1
                except Exception as exc:
                    errors.append(f"json-syntax: {rel}: {exc}")

        if check_yaml and suffix in (".yml", ".yaml"):
            if yaml_ignore_re and yaml_ignore_re.search(rel):
                continue
            if is_helm_template(rel_path, text, repo_root):
                continue
            try:
                list(yaml_mod.safe_load_all(text))
                yaml_checked += 1
            except Exception as exc:
                errors.append(f"yaml-syntax: {rel}: {exc}")

        is_workflow = rel.startswith(".github/workflows/") and suffix in (".yml", ".yaml")
        is_composite_action = (
            rel.startswith(".github/actions/")
            and base in ("action.yml", "action.yaml")
        )
        if (is_workflow or is_composite_action) and (
            check_sha_pins or forbid_self_hosted or check_workflow_security
        ):
            try:
                doc = yaml_mod.safe_load(text) or {}
            except Exception:
                continue
            if not isinstance(doc, dict):
                continue

            if is_composite_action:
                runs = doc.get("runs") or {}
                if isinstance(runs, dict):
                    for idx, step in enumerate(runs.get("steps") or [], start=1):
                        if not isinstance(step, dict):
                            continue
                        if check_sha_pins and isinstance(step.get("uses"), str):
                            ref = step["uses"].strip()
                            uses_checked += 1
                            if not (ref.startswith("./") or ORG_REUSABLE_RE.match(ref) or SHA_PIN_RE.match(ref)):
                                errors.append(
                                    f"unpinned-action: {rel} composite step {idx} uses '{ref}' (must pin to 40-char commit SHA)"
                                )
                        if check_workflow_security and isinstance(step.get("run"), str):
                            if UNTRUSTED_EXPR_RE.search(step["run"]):
                                errors.append(
                                    f"script-injection: {rel} composite step {idx} interpolates untrusted GitHub context directly in run:"
                                )
                continue

            if check_workflow_security and doc.get("permissions") == "write-all":
                errors.append(f"workflow-perms: {rel} uses overly broad 'permissions: write-all'")

            trigger = doc.get("on") if "on" in doc else doc.get(True)
            has_pr_target = (
                trigger == "pull_request_target"
                or (isinstance(trigger, list) and "pull_request_target" in trigger)
                or (isinstance(trigger, dict) and "pull_request_target" in trigger)
            )

            jobs = doc.get("jobs") or {}
            if not isinstance(jobs, dict):
                continue

            for job_id, job in jobs.items():
                if not isinstance(job, dict):
                    continue

                if check_workflow_security:
                    if job.get("permissions") == "write-all":
                        errors.append(f"workflow-perms: {rel} job '{job_id}' uses overly broad 'permissions: write-all'")
                    if "uses" not in job and "timeout-minutes" not in job:
                        errors.append(f"workflow-timeout: {rel} job '{job_id}' missing timeout-minutes (DECISIONS #23)")

                if forbid_self_hosted and "runs-on" in job:
                    runs_on = job["runs-on"]
                    labels = runs_on if isinstance(runs_on, list) else [runs_on]
                    for label in labels:
                        if isinstance(label, str) and re.search(r"self-hosted|mac-mini", label, re.IGNORECASE):
                            errors.append(
                                f"forbidden-runner: {rel} job '{job_id}' uses '{label}' (cloud runners only per DECISIONS #23)"
                            )

                if check_sha_pins:
                    refs: list[tuple[str, str]] = []
                    if isinstance(job.get("uses"), str):
                        refs.append((f"job '{job_id}'", job["uses"].strip()))
                    for idx, step in enumerate(job.get("steps") or [], start=1):
                        if isinstance(step, dict) and isinstance(step.get("uses"), str):
                            refs.append((f"job '{job_id}' step {idx}", step["uses"].strip()))
                    for loc, ref in refs:
                        uses_checked += 1
                        if ref.startswith("./") or ORG_REUSABLE_RE.match(ref) or SHA_PIN_RE.match(ref):
                            continue
                        errors.append(
                            f"unpinned-action: {rel} {loc} uses '{ref}' (must pin to 40-char commit SHA)"
                        )

                if check_workflow_security:
                    for idx, step in enumerate(job.get("steps") or [], start=1):
                        if not isinstance(step, dict):
                            continue
                        if isinstance(step.get("run"), str):
                            if UNTRUSTED_EXPR_RE.search(step["run"]):
                                errors.append(
                                    f"script-injection: {rel} job '{job_id}' step {idx} interpolates untrusted GitHub context directly in run:"
                                )
                        if has_pr_target:
                            uses_val = step.get("uses")
                            with_val = step.get("with")
                            if (
                                isinstance(uses_val, str)
                                and uses_val.strip().startswith("actions/checkout@")
                                and isinstance(with_val, dict)
                                and isinstance(with_val.get("ref"), str)
                                and PWN_REQUEST_REF_RE.search(with_val["ref"])
                            ):
                                errors.append(
                                    f"pwn-request: {rel} job '{job_id}' step {idx} checks out untrusted PR head under pull_request_target"
                                )

    return {
        "passed": len(errors) == 0,
        "errors": errors,
        "stats": {
            "text_files": scanned_text,
            "json_files": json_checked,
            "yaml_files": yaml_checked,
            "action_refs": uses_checked,
        },
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run FDBase organization hygiene & workflow security gate locally.")
    parser.add_argument("repo", nargs="?", default=".", help="Path to git repository (default: .)")
    parser.add_argument("--no-yaml", action="store_true", help="Skip YAML syntax validation")
    parser.add_argument("--no-json", action="store_true", help="Skip JSON syntax validation")
    parser.add_argument("--no-sha-pins", action="store_true", help="Skip 40-char Action SHA pinning check")
    parser.add_argument("--no-secrets", action="store_true", help="Skip secrets, private keys, and .env checks")
    parser.add_argument("--no-local-paths", action="store_true", help="Skip workstation path checks")
    parser.add_argument("--allow-self-hosted", action="store_true", help="Skip self-hosted runner prohibition")
    parser.add_argument("--no-workflow-security", action="store_true", help="Skip workflow security checks (script injection, write-all, timeout-minutes)")
    parser.add_argument("--yaml-ignore", default=os.environ.get("YAML_IGNORE_REGEX", ""), help="Regex for YAML paths to skip")
    parser.add_argument("--path-ignore", default=os.environ.get("PATH_IGNORE_REGEX", ""), help="Regex for file paths to skip")
    parser.add_argument("--json", action="store_true", help="Output structured JSON report")
    args = parser.parse_args(argv)

    result = run_hygiene(
        Path(args.repo).resolve(),
        check_yaml=not args.no_yaml,
        check_json=not args.no_json,
        check_sha_pins=not args.no_sha_pins,
        check_secrets=not args.no_secrets,
        check_local_paths=not args.no_local_paths,
        forbid_self_hosted=not args.allow_self_hosted,
        check_workflow_security=not args.no_workflow_security,
        yaml_ignore_regex=args.yaml_ignore.strip(),
        path_ignore_regex=args.path_ignore.strip(),
    )

    if args.json:
        print(json.dumps(result, indent=2))
        return 0 if result["passed"] else 1

    if not result["passed"]:
        print("FAIL: organization hygiene gate failed:", file=sys.stderr)
        for err in result["errors"]:  # type: ignore[union-attr]
            print(f"  - {err}", file=sys.stderr)
        return 1

    stats = result["stats"]  # type: ignore[assignment]
    print(
        f"PASS: hygiene gate succeeded "
        f"(text_files={stats['text_files']}, json_files={stats['json_files']}, "
        f"yaml_files={stats['yaml_files']}, action_refs={stats['action_refs']})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
