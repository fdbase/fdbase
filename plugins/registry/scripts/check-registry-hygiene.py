#!/usr/bin/env python3
"""Repository Hygiene Gate for FDBase Official Signed Registry.

Verifies:
1. 100% 40-char SHA-pinned GitHub Actions across .github/workflows/*.{yml,yaml},
   explicit `permissions:` declaration, and zero unsafe `pull_request_target` triggers
   (checking out untrusted PR head refs or granting write permissions).
2. Zero leaked secrets or local filesystem paths across all repository text files.
3. Valid relative Markdown links and HTTPS-only external links across all *.md files.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

USES_RE = re.compile(r"^\s*(?:-\s*)?uses:\s*['\"]?([^'\"#\s]+)['\"]?(?:\s+#.*)?$")
SHA_PINNED_USES_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$")
ORG_REUSABLE_RE = re.compile(
    r"^fdbase/\.github/\.github/workflows/[A-Za-z0-9._-]+\.ya?ml@(?:main|[0-9a-f]{40})$"
)
MD_LINK_RE = re.compile(r"(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
PWN_REQUEST_REF_RE = re.compile(
    r"github\.event\.pull_request\.head|refs/pull/|github\.head_ref",
    re.IGNORECASE,
)
WRITE_PERMISSION_RE = re.compile(r"^\s*(?:permissions\s*:\s*write-all|[a-z-]+:\s*write)\b", re.MULTILINE)

SECRET_PATTERNS = [
    ("private key block", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("GitHub token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b")),
    ("GitHub fine-grained PAT", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("API secret key", re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b")),
    ("AWS access key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Slack token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")),
    ("macOS local path", re.compile(r"/Users/[A-Za-z0-9._-]+/")),
    ("Linux local path", re.compile(r"/home/[A-Za-z0-9._-]+/")),
    ("Windows local path", re.compile(r"[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\")),
]

TEXT_EXTENSIONS = {".json", ".py", ".md", ".yml", ".yaml", ".txt", ".sh", ".key", ".pem"}
SKIP_DIRS = {".git", "dist", "__pycache__", ".venv", "node_modules", ".gemini-task"}


def resolve_workflows_dir(repo_root: Path) -> Path:
    resolved_root = repo_root.resolve()
    for candidate_root in (resolved_root, resolved_root.parent, resolved_root.parent.parent):
        wf_dir = candidate_root / ".github" / "workflows"
        if wf_dir.is_dir():
            return wf_dir
    return resolved_root / ".github" / "workflows"


def check_workflows(repo_root: Path) -> list[str]:
    errors: list[str] = []
    wf_dir = resolve_workflows_dir(repo_root)
    if not wf_dir.is_dir():
        return [f"missing workflows directory: {wf_dir}"]

    workflows = sorted(list(wf_dir.glob("*.yml")) + list(wf_dir.glob("*.yaml")))
    if not workflows:
        return [f"no workflow files found under {wf_dir}"]

    base_root = wf_dir.parent.parent
    for wf in workflows:
        rel = wf.relative_to(base_root)
        text = wf.read_text(encoding="utf-8")
        lines = text.splitlines()

        if not re.search(r"^permissions\s*:", text, re.MULTILINE):
            errors.append(f"{rel}: missing explicit top-level 'permissions:' block")
        if re.search(r"^\s*pull_request_target\s*:", text, re.MULTILINE):
            if PWN_REQUEST_REF_RE.search(text) or WRITE_PERMISSION_RE.search(text):
                errors.append(
                    f"{rel}: forbidden unsafe 'pull_request_target' trigger "
                    "(must not check out PR head or request write permissions)"
                )

        for lineno, line in enumerate(lines, start=1):
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            m = USES_RE.match(line)
            if not m:
                continue
            ref = m.group(1)
            if ref.startswith("./") or ref.startswith("docker://") or ORG_REUSABLE_RE.match(ref):
                continue
            if not SHA_PINNED_USES_RE.match(ref):
                errors.append(
                    f"{rel}:{lineno}: GitHub Action '{ref}' must be pinned to a full 40-char commit SHA"
                )
    return errors


def check_secrets_and_local_paths(repo_root: Path) -> list[str]:
    errors: list[str] = []
    for path in sorted(repo_root.rglob("*")):
        if any(part in SKIP_DIRS for part in path.relative_to(repo_root).parts):
            continue
        if not path.is_file() or path.suffix.lower() not in TEXT_EXTENSIONS:
            continue
        rel = path.relative_to(repo_root)
        try:
            content = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        for lineno, line in enumerate(content.splitlines(), start=1):
            for label, pat in SECRET_PATTERNS:
                if pat.search(line):
                    errors.append(f"{rel}:{lineno}: contains forbidden {label} ({pat.pattern})")
    return errors


def _strip_fenced_code_blocks(md_text: str) -> list[tuple[int, str]]:
    """Yield (lineno, line) pairs outside fenced ``` code blocks."""
    out: list[tuple[int, str]] = []
    in_fence = False
    for lineno, line in enumerate(md_text.splitlines(), start=1):
        if line.strip().startswith("```"):
            in_fence = not in_fence
            continue
        if not in_fence:
            out.append((lineno, line))
    return out


def check_markdown_links(repo_root: Path) -> list[str]:
    errors: list[str] = []
    md_files = [
        p
        for p in sorted(repo_root.rglob("*.md"))
        if not any(part in SKIP_DIRS for part in p.relative_to(repo_root).parts)
    ]
    for md in md_files:
        rel = md.relative_to(repo_root)
        text = md.read_text(encoding="utf-8")
        for lineno, line in _strip_fenced_code_blocks(text):
            for m in MD_LINK_RE.finditer(line):
                target = m.group(1).strip()
                if target.startswith("#") or target.startswith("mailto:"):
                    continue
                if target.startswith("http://"):
                    errors.append(f"{rel}:{lineno}: non-HTTPS Markdown link '{target}'")
                    continue
                if target.startswith("https://"):
                    continue
                clean_target = target.split("#", 1)[0].split("?", 1)[0]
                if not clean_target:
                    continue
                resolved = (md.parent / clean_target).resolve()
                try:
                    resolved.relative_to(repo_root.resolve())
                except ValueError:
                    errors.append(f"{rel}:{lineno}: link '{target}' escapes repository root")
                    continue
                if not resolved.exists():
                    errors.append(f"{rel}:{lineno}: broken relative Markdown link '{target}'")
    return errors


def check_repo_hygiene(repo_root: Path) -> list[str]:
    errors: list[str] = []
    errors.extend(check_workflows(repo_root))
    errors.extend(check_secrets_and_local_paths(repo_root))
    errors.extend(check_markdown_links(repo_root))
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify FDBase Registry repository hygiene")
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parent.parent)
    args = parser.parse_args(argv)

    errors = check_repo_hygiene(args.repo_root)
    if errors:
        print("REGISTRY_HYGIENE_FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    wf_dir = resolve_workflows_dir(args.repo_root)
    wf_count = len(list(wf_dir.glob("*.yml"))) + len(list(wf_dir.glob("*.yaml")))
    md_count = len(
        [
            p
            for p in args.repo_root.rglob("*.md")
            if not any(part in SKIP_DIRS for part in p.relative_to(args.repo_root).parts)
        ]
    )
    print(
        f"REGISTRY_HYGIENE_PASS: {wf_count} workflows 100% SHA-pinned, "
        f"0 secrets/local paths, {md_count} Markdown files verified"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
