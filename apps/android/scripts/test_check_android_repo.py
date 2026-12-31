#!/usr/bin/env python3
"""Unit tests for scripts/check-android-repo.py & scripts/fast-check.sh gates."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_SCRIPT_PATH = SCRIPT_DIR / "check-android-repo.py"
FAST_CHECK_PATH = SCRIPT_DIR / "fast-check.sh"

SPEC = importlib.util.spec_from_file_location("check_android_repo", REPO_SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
MOD = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MOD
SPEC.loader.exec_module(MOD)


def _init_git_repo(root: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=str(root), check=True)
    subprocess.run(["git", "config", "user.email", "test@fdbase.invalid"], cwd=str(root), check=True)
    subprocess.run(["git", "config", "user.name", "FDBase Test"], cwd=str(root), check=True)


class TestCheckAndroidRepoSanitization(unittest.TestCase):
    def test_exempts_root_synced_license_files_from_stale_sibling_path_check(self) -> None:
        sibling_ref = "apps/" + "i" + "os/Sources/App.swift"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _init_git_repo(root)
            for name in ("LICENSE", "COMMERCIAL_LICENSE.md", "TRADEMARK.md", "NOTICE"):
                (root / name).write_text(f"License scope includes {sibling_ref}\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=str(root), check=True)

            errors: list[str] = []
            MOD.check_sanitization(root, errors)
            self.assertEqual(errors, [])

    def test_still_rejects_workstation_path_leak_in_license_files(self) -> None:
        leaked_home = "/" + "Users" + "/alice/workspace"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _init_git_repo(root)
            (root / "LICENSE").write_text(f"Built at {leaked_home}\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=str(root), check=True)

            errors: list[str] = []
            MOD.check_sanitization(root, errors)
            self.assertTrue(
                any("Local workstation home path leaked in LICENSE:1" in e for e in errors),
                f"Expected workstation path error, got: {errors}",
            )

    def test_rejects_stale_sibling_path_in_non_license_files(self) -> None:
        sibling_ref = "apps/" + "i" + "os/Sources/App.swift"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _init_git_repo(root)
            (root / "README.md").write_text(f"See {sibling_ref}\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=str(root), check=True)

            errors: list[str] = []
            MOD.check_sanitization(root, errors)
            self.assertTrue(
                any("Stale sibling-platform path reference detected in README.md:1" in e for e in errors),
                f"Expected stale sibling-platform path error, got: {errors}",
            )


class TestAndroidFastCheckGates(unittest.TestCase):
    def _create_monorepo_fixture(self, tmp: str, repo_check_exit: int = 0) -> Path:
        mono_root = Path(tmp)
        _init_git_repo(mono_root)
        app_root = mono_root / "apps" / "android"
        scripts_dir = app_root / "scripts"
        scripts_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(FAST_CHECK_PATH, scripts_dir / "fast-check.sh")

        (scripts_dir / "check-android-repo.py").write_text(
            f"import sys\nsys.exit({repo_check_exit})\n", encoding="utf-8"
        )
        (scripts_dir / "check-android-constitution.py").write_text("import sys\nsys.exit(0)\n", encoding="utf-8")
        (scripts_dir / "check-openapi-contract-parity.py").write_text("import sys\nsys.exit(0)\n", encoding="utf-8")
        for test_name in (
            "test_generate_tone_tokens.py",
            "test_check_android_repo.py",
            "test_check_android_constitution.py",
            "test_check_openapi_contract_parity.py",
        ):
            (scripts_dir / test_name).write_text("import unittest\n", encoding="utf-8")

        docs_dir = app_root / "docs"
        docs_dir.mkdir(parents=True, exist_ok=True)
        (docs_dir / "note.md").write_text("clean baseline\n", encoding="utf-8")

        subprocess.run(["git", "add", "."], cwd=str(mono_root), check=True)
        subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=str(mono_root), check=True)
        return app_root

    def test_fast_check_propagates_first_hygiene_subcheck_failure(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            app_root = self._create_monorepo_fixture(tmp, repo_check_exit=1)
            proc = subprocess.run(
                ["bash", "scripts/fast-check.sh"],
                cwd=str(app_root),
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc.returncode, 0, f"Expected non-zero exit, stdout={proc.stdout}")
            self.assertIn("FAIL [repo-hygiene]", proc.stderr)

    def test_fast_check_uses_relative_git_diff_in_monorepo_subdir(self) -> None:
        leaked_home = "/" + "Users" + "/dev/secret"
        with tempfile.TemporaryDirectory() as tmp:
            app_root = self._create_monorepo_fixture(tmp, repo_check_exit=0)
            (app_root / "docs" / "note.md").write_text(f"leaked: {leaked_home}\n", encoding="utf-8")
            proc = subprocess.run(
                ["bash", "scripts/fast-check.sh"],
                cwd=str(app_root),
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc.returncode, 0, f"Expected secret-scan failure, stdout={proc.stdout}")
            self.assertIn("Workstation path leaked in docs/note.md:1", proc.stderr)


if __name__ == "__main__":
    unittest.main()
