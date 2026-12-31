#!/usr/bin/env python3
"""Unit tests for tools/seed-worktree.py."""

from __future__ import annotations

import importlib.util
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parent / "seed-worktree.py"
SPEC = importlib.util.spec_from_file_location("seed_worktree", MODULE_PATH)
assert SPEC and SPEC.loader
seed_mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(seed_mod)


def _git(cwd: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(cwd), *args],
        capture_output=True,
        text=True,
        check=True,
        env=seed_mod.CLEAN_GIT_ENV,
    )
    return proc.stdout.strip()


class SeedWorktreeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="fdbase-seed-wt-"))
        self.main = self.tmp / "main"
        self.main.mkdir()
        _git(self.main, "init", "-q", "-b", "main")
        _git(self.main, "config", "user.name", "Test")
        _git(self.main, "config", "user.email", "test@example.com")
        (self.main / ".gitignore").write_text("target/\nweb/node_modules/\n", encoding="utf-8")
        (self.main / ".worktreeinclude").write_text(
            "# comment\ntarget\nweb/node_modules\nmissing_dir\n",
            encoding="utf-8",
        )
        (self.main / "web").mkdir()
        (self.main / "web" / "README.md").write_text("web\n", encoding="utf-8")
        _git(self.main, "add", ".")
        _git(self.main, "commit", "-q", "-m", "init")

        # Populate heavy ignored directories in main worktree.
        (self.main / "target" / "debug").mkdir(parents=True)
        (self.main / "target" / "debug" / "artifact.bin").write_text("bin-data", encoding="utf-8")
        (self.main / "web" / "node_modules" / "pkg").mkdir(parents=True)
        (self.main / "web" / "node_modules" / "pkg" / "index.js").write_text("module.exports = 1;\n", encoding="utf-8")

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _add_worktree(self, name: str) -> Path:
        wt = self.tmp / name
        _git(self.main, "worktree", "add", "-q", "--detach", str(wt))
        return wt

    def test_main_worktree_is_skipped(self) -> None:
        result = seed_mod.seed_worktree(self.main)
        self.assertEqual(result["cloned"], [])
        self.assertIn("main-worktree", result["skipped_existing"])
        self.assertEqual(result["warnings"], [])

    def test_secondary_worktree_clones_existing_and_skips_missing(self) -> None:
        wt = self._add_worktree("wt-clone")
        if sys.platform == "darwin":
            result = seed_mod.seed_worktree(wt)
            self.assertEqual(result["cloned"], ["target", "web/node_modules"])
            self.assertEqual(result["skipped_missing"], ["missing_dir"])
            self.assertEqual(
                (wt / "target" / "debug" / "artifact.bin").read_text(encoding="utf-8"),
                "bin-data",
            )
            self.assertEqual(
                (wt / "web" / "node_modules" / "pkg" / "index.js").read_text(encoding="utf-8"),
                "module.exports = 1;\n",
            )
        else:
            result = seed_mod.seed_worktree(wt)
            self.assertEqual(result["cloned"], [])
            self.assertTrue(result["warnings"])

    def test_existing_directory_in_secondary_worktree_is_not_overwritten(self) -> None:
        wt = self._add_worktree("wt-existing")
        (wt / "target").mkdir()
        marker = wt / "target" / "keep.txt"
        marker.write_text("do-not-overwrite", encoding="utf-8")

        def fake_clone(src: Path, dst: Path) -> tuple[bool, str]:
            shutil.copytree(src, dst)
            return True, "cloned"

        result = seed_mod.seed_worktree(wt, clone_fn=fake_clone)
        self.assertEqual(result["cloned"], ["web/node_modules"])
        self.assertEqual(result["skipped_existing"], ["target"])
        self.assertEqual(result["skipped_missing"], ["missing_dir"])
        self.assertEqual(marker.read_text(encoding="utf-8"), "do-not-overwrite")
        self.assertFalse((wt / "target" / "debug").exists())

    def test_clone_failure_degrades_safely_without_raising(self) -> None:
        wt = self._add_worktree("wt-fail")

        def failing_clone(_src: Path, _dst: Path) -> tuple[bool, str]:
            return False, "cross-device link"

        result = seed_mod.seed_worktree(wt, clone_fn=failing_clone)
        self.assertEqual(result["cloned"], [])
        self.assertEqual(len(result["warnings"]), 2)
        self.assertIn("target: cross-device link", result["warnings"])
        self.assertFalse((wt / "target").exists())

    def test_parallel_cloning_preserves_order_and_runs_concurrently(self) -> None:
        import time

        wt = self._add_worktree("wt-parallel")

        def slow_clone(src: Path, dst: Path) -> tuple[bool, str]:
            time.sleep(0.18)
            shutil.copytree(src, dst)
            return True, "cloned"

        t0 = time.monotonic()
        result = seed_mod.seed_worktree(wt, clone_fn=slow_clone)
        elapsed = time.monotonic() - t0
        self.assertEqual(result["cloned"], ["target", "web/node_modules"])
        self.assertLess(elapsed, 0.30, f"expected parallel cloning (<0.30s), took {elapsed:.3f}s")


if __name__ == "__main__":
    unittest.main()
