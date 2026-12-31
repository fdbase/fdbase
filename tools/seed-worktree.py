#!/usr/bin/env python3
"""Seed a secondary git worktree with APFS copy-on-write clones of heavy build/dependency directories.

Reads `.worktreeinclude` from the repository root and clones each existing directory
(e.g. `target`, `web/node_modules`) from the main worktree into the current worktree
using `cp -c -R` on macOS (APFS zero-copy CoW).

Properties:
- Main worktree is skipped automatically.
- Idempotent: existing target directories or symlinks are never overwritten.
- Safe degradation: on non-macOS, non-APFS, or cross-volume filesystems, cloning is skipped
  with a single-line warning instead of performing a slow full copy or failing checkout.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import os
import shutil
import subprocess
import sys
from pathlib import Path

CLEAN_GIT_ENV = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}


def _run_git(cwd: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(cwd), *args],
        capture_output=True,
        text=True,
        check=True,
        env=CLEAN_GIT_ENV,
    )
    return proc.stdout.strip()


def parse_worktreeinclude(include_path: Path) -> list[str]:
    """Parse `.worktreeinclude` into normalized relative directory paths."""
    if not include_path.is_file():
        return []
    entries: list[str] = []
    seen: set[str] = set()
    for raw_line in include_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or line.startswith("!"):
            continue
        rel = line.strip("/")
        if not rel or rel in seen:
            continue
        seen.add(rel)
        entries.append(rel)
    return entries


def detect_worktree_roots(cwd: Path) -> tuple[Path, Path, bool]:
    """Return (current_root, main_root, is_main_worktree)."""
    top = Path(_run_git(cwd, "rev-parse", "--show-toplevel")).resolve()
    git_dir_raw = _run_git(top, "rev-parse", "--git-dir")
    common_dir_raw = _run_git(top, "rev-parse", "--git-common-dir")

    git_dir = (top / git_dir_raw).resolve()
    common_dir = (top / common_dir_raw).resolve()
    is_main = git_dir == common_dir
    main_root = common_dir.parent.resolve() if common_dir.name == ".git" else top
    return top, main_root, is_main


def _has_symlink_ancestor(root: Path, rel_path: str) -> bool:
    current = root
    for part in Path(rel_path).parts:
        current = current / part
        if current.is_symlink():
            return True
    return False


def clone_cow(src: Path, dst: Path, platform: str | None = None) -> tuple[bool, str]:
    """Clone `src` to `dst` using macOS APFS CoW (`cp -c -R`).

    Returns `(ok, reason)` where `ok=False` signals safe skip/degradation.
    """
    active_platform = platform if platform is not None else sys.platform
    if active_platform != "darwin":
        return False, f"unsupported platform ({active_platform})"

    dst.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        ["cp", "-c", "-R", str(src), str(dst)],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode == 0:
        return True, "cloned"

    # Clean up any partial clone left behind on failure (e.g. non-APFS or cross-volume).
    if dst.exists() or dst.is_symlink():
        if dst.is_dir() and not dst.is_symlink():
            shutil.rmtree(dst, ignore_errors=True)
        else:
            try:
                dst.unlink()
            except OSError:
                pass
    err_detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip().splitlines()
    reason = err_detail[-1] if err_detail else f"exit {proc.returncode}"
    return False, reason


def seed_worktree(
    target_dir: Path | None = None,
    *,
    include_file: Path | None = None,
    clone_fn=clone_cow,
) -> dict[str, list[str]]:
    """Seed a worktree and return summary dict with cloned/skipped/warnings lists."""
    cwd = (target_dir or Path.cwd()).resolve()
    result: dict[str, list[str]] = {
        "cloned": [],
        "skipped_existing": [],
        "skipped_missing": [],
        "warnings": [],
    }

    try:
        current_root, main_root, is_main = detect_worktree_roots(cwd)
    except (subprocess.CalledProcessError, OSError) as exc:
        result["warnings"].append(f"not a git worktree: {exc}")
        return result

    if is_main or current_root == main_root:
        result["skipped_existing"].append("main-worktree")
        return result

    cfg_path = include_file or (main_root / ".worktreeinclude")
    if not cfg_path.is_file():
        cfg_path = current_root / ".worktreeinclude"
    entries = parse_worktreeinclude(cfg_path)

    to_clone: list[tuple[str, Path, Path]] = []
    for rel in entries:
        src = main_root / rel
        dst = current_root / rel

        if dst.exists() or dst.is_symlink() or _has_symlink_ancestor(current_root, rel):
            result["skipped_existing"].append(rel)
            continue
        if not src.exists():
            result["skipped_missing"].append(rel)
            continue

        to_clone.append((rel, src, dst))

    if len(to_clone) == 1:
        rel, src, dst = to_clone[0]
        ok, reason = clone_fn(src, dst)
        if ok:
            result["cloned"].append(rel)
        else:
            result["warnings"].append(f"{rel}: {reason}")
    elif len(to_clone) > 1:
        max_workers = min(len(to_clone), max(2, os.cpu_count() or 4))
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = [(rel, pool.submit(clone_fn, src, dst)) for rel, src, dst in to_clone]
            for rel, fut in futures:
                ok, reason = fut.result()
                if ok:
                    result["cloned"].append(rel)
                else:
                    result["warnings"].append(f"{rel}: {reason}")

    return result


def format_summary(result: dict[str, list[str]]) -> str:
    parts: list[str] = []
    if result["cloned"]:
        parts.append(f"cloned={','.join(result['cloned'])}")
    if result["skipped_existing"]:
        parts.append(f"skipped={','.join(result['skipped_existing'])}")
    if result["skipped_missing"]:
        parts.append(f"missing={','.join(result['skipped_missing'])}")
    if result["warnings"]:
        parts.append(f"warn={'; '.join(result['warnings'])}")
    if not parts:
        return "seed-worktree: nothing to seed"
    return f"seed-worktree: {' '.join(parts)}"


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    target = Path(args[0]) if args else Path.cwd()
    result = seed_worktree(target)
    print(format_summary(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
