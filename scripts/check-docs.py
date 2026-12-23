#!/usr/bin/env python3
"""FDBase repository documentation & governance guard (stdlib only).

Enforces five invariants across all Git-tracked (and newly added) documentation:
  1. L0 entrypoint discipline: AGENTS.md <= 100 lines / <= 8192 bytes; CLAUDE.md -> AGENTS.md;
     docs/README.md and docs/ARCHITECTURE.md present.
  2. DECISIONS.md integrity: sequential numbering 1..N with zero gaps/duplicates, and optional
     strict append-only verification against a Git base revision (--base).
  3. CODEOWNERS hygiene: every explicit path rule (/path/...) resolves to an existing repo path.
  4. Zero broken relative links across Markdown files (links & HTML href/src/srcset outside code blocks).
  5. Public-repo sanitization: zero developer workstation paths (/Users/<user>, C:\\Users\\<user>)
     and zero plaintext private keys / high-confidence API tokens.
"""

from __future__ import annotations

import argparse
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import unquote, urlsplit

MAX_AGENTS_LINES = 100
MAX_AGENTS_BYTES = 8192

FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
INLINE_CODE_RE = re.compile(r"`[^`\n]*`")
MD_LINK_RE = re.compile(r"!?\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^\s)\n]+))(?:\s+[\"'][^\"']*[\"'])?\s*\)")
HTML_ATTR_RE = re.compile(r"""\b(?:href|src|srcset)\s*=\s*["']([^"'\n]+)["']""", re.IGNORECASE)
DECISION_ROW_RE = re.compile(r"^\|\s*\*\*(\d+)\*\*\s*\|")

LOCAL_HOME_PATH_RE = re.compile(
    r"(?:/Users/[A-Za-z0-9._-]{2,}/|(?<![A-Za-z0-9_])C:\\Users\\[A-Za-z0-9._-]{2,}\\)"
)
PRIVATE_KEY_RE = re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----")
SECRET_TOKEN_RE = re.compile(
    r"\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|"
    r"AKIA[0-9A-Z]{16}|sk-(?!ant-xxx|proj-xxx|live-xxx|test-xxx)[A-Za-z0-9]{28,})\b"
)


def git_output(repo_root: Path, *args: str) -> bytes:
    return subprocess.check_output(
        ["git", "-C", str(repo_root), "-c", "core.quotePath=false", *args]
    )


def collect_markdown_files(repo_root: Path) -> list[Path]:
    tracked = git_output(repo_root, "ls-files", "-z", "*.md").decode("utf-8")
    untracked = git_output(
        repo_root, "ls-files", "--others", "--exclude-standard", "-z", "*.md"
    ).decode("utf-8")
    rels = sorted({p for p in (tracked + untracked).split("\0") if p})
    return [repo_root / rel for rel in rels if (repo_root / rel).is_file()]


def check_entrypoints(repo_root: Path, errors: list[str]) -> None:
    required = [
        repo_root / "AGENTS.md",
        repo_root / "CLAUDE.md",
        repo_root / "docs" / "README.md",
        repo_root / "docs" / "ARCHITECTURE.md",
        repo_root / "docs" / "DECISIONS.md",
    ]
    for p in required:
        if not p.is_file():
            errors.append(f"missing required governance document: {p.relative_to(repo_root)}")

    agents = repo_root / "AGENTS.md"
    if agents.is_file():
        raw = agents.read_bytes()
        lines = raw.decode("utf-8").splitlines()
        if len(lines) > MAX_AGENTS_LINES:
            errors.append(
                f"AGENTS.md exceeds line budget: {len(lines)} lines > {MAX_AGENTS_LINES}"
            )
        if len(raw) > MAX_AGENTS_BYTES:
            errors.append(
                f"AGENTS.md exceeds byte budget: {len(raw)} bytes > {MAX_AGENTS_BYTES}"
            )

    claude = repo_root / "CLAUDE.md"
    if claude.is_file():
        text = claude.read_text(encoding="utf-8")
        if "AGENTS.md" not in text:
            errors.append("CLAUDE.md must reference AGENTS.md as the single L0 entrypoint")


def check_decisions(repo_root: Path, base_rev: str | None, errors: list[str]) -> int:
    decisions_path = repo_root / "docs" / "DECISIONS.md"
    if not decisions_path.is_file():
        return 0
    content = decisions_path.read_text(encoding="utf-8")
    numbers = [
        int(m.group(1))
        for line in content.splitlines()
        for m in [DECISION_ROW_RE.match(line.strip())]
        if m
    ]
    if not numbers:
        errors.append("docs/DECISIONS.md contains no numbered decision rows")
        return 0

    expected = list(range(1, len(numbers) + 1))
    if numbers != expected:
        errors.append(
            f"docs/DECISIONS.md numbering must be strictly sequential 1..{len(numbers)}, got {numbers}"
        )

    if base_rev:
        try:
            old_bytes = git_output(repo_root, "show", f"{base_rev}:docs/DECISIONS.md")
            new_bytes = decisions_path.read_bytes()
            if not new_bytes.startswith(old_bytes):
                errors.append(
                    f"docs/DECISIONS.md violated append-only rule relative to {base_rev} (existing rows modified)"
                )
        except subprocess.CalledProcessError:
            pass

    return len(numbers)


def check_codeowners(repo_root: Path, errors: list[str]) -> int:
    co_path = repo_root / ".github" / "CODEOWNERS"
    if not co_path.is_file():
        errors.append("missing .github/CODEOWNERS")
        return 0
    checked = 0
    for lineno, raw in enumerate(co_path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        pattern = line.split()[0]
        if pattern == "*" or "*" in pattern or "?" in pattern:
            continue
        if pattern.startswith("/"):
            rel = pattern.lstrip("/").rstrip("/")
            if not (repo_root / rel).exists():
                errors.append(f".github/CODEOWNERS:{lineno} protected path does not exist: {pattern}")
            checked += 1
    return checked


def iter_non_code_lines(text: str):
    in_fence = False
    fence_marker = ""
    for lineno, line in enumerate(text.splitlines(), 1):
        m = FENCE_RE.match(line)
        if m:
            tok = m.group(1)
            if not in_fence:
                in_fence = True
                fence_marker = tok[0] * len(tok)
            elif tok[0] == fence_marker[0] and len(tok) >= len(fence_marker):
                in_fence = False
                fence_marker = ""
            continue
        if in_fence:
            continue
        yield lineno, INLINE_CODE_RE.sub("", line)


def check_markdown_files(repo_root: Path, md_files: list[Path], errors: list[str]) -> int:
    links_checked = 0
    for md_path in md_files:
        rel_doc = md_path.relative_to(repo_root)
        text = md_path.read_text(encoding="utf-8")

        for lineno, raw_line in enumerate(text.splitlines(), 1):
            if LOCAL_HOME_PATH_RE.search(raw_line):
                errors.append(f"{rel_doc}:{lineno} contains developer workstation path")
            if PRIVATE_KEY_RE.search(raw_line):
                errors.append(f"{rel_doc}:{lineno} contains private key header")
            if SECRET_TOKEN_RE.search(raw_line):
                errors.append(f"{rel_doc}:{lineno} contains suspected plaintext secret token")

        for lineno, clean_line in iter_non_code_lines(text):
            targets: list[str] = []
            for m in MD_LINK_RE.finditer(clean_line):
                target = (m.group(1) or m.group(2) or "").strip()
                if target:
                    targets.append(target)
            for m in HTML_ATTR_RE.finditer(clean_line):
                attr_val = m.group(1).strip()
                # srcset can be "path1 1x, path2 2x"
                first_part = attr_val.split(",")[0].strip().split()[0] if attr_val else ""
                if first_part:
                    targets.append(first_part)

            for raw_target in targets:
                parsed = urlsplit(raw_target)
                if parsed.scheme or parsed.netloc or not parsed.path:
                    continue
                if parsed.path.startswith("/"):
                    candidate = repo_root / unquote(parsed.path.lstrip("/"))
                else:
                    candidate = (md_path.parent / unquote(parsed.path)).resolve()
                if not candidate.exists():
                    errors.append(
                        f"{rel_doc}:{lineno} broken relative link -> {raw_target}"
                    )
                links_checked += 1
    return links_checked


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate FDBase docs & governance invariants.")
    parser.add_argument(
        "--base",
        default=None,
        help="Optional Git revision (e.g. HEAD or origin/main) to enforce DECISIONS.md append-only prefix.",
    )
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parent.parent
    errors: list[str] = []

    check_entrypoints(repo_root, errors)
    decision_count = check_decisions(repo_root, args.base, errors)
    codeowner_count = check_codeowners(repo_root, errors)
    md_files = collect_markdown_files(repo_root)
    link_count = check_markdown_files(repo_root, md_files, errors)

    if errors:
        print(f"DOCS_CHECK_FAIL ({len(errors)} violation(s)):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(
        f"DOCS_CHECK_PASS: {len(md_files)} markdown files, {link_count} relative links, "
        f"{decision_count} sequential decisions, {codeowner_count} CODEOWNERS paths verified."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
