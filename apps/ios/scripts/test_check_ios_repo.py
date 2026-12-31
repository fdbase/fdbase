#!/usr/bin/env python3
"""Unit tests for Space/Radius magic-number & .fixedSize() anti-overflow checks in scripts/check-ios-repo.py."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


def _load_repo_module():
    script_path = Path(__file__).resolve().parent / "check-ios-repo.py"
    spec = importlib.util.spec_from_file_location("check_ios_repo", script_path)
    if spec is None or spec.loader is None:
        raise RuntimeError("Unable to load check-ios-repo.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


repo_check = _load_repo_module()


class TestCheckIOSRepoUIGuards(unittest.TestCase):
    def _run_guard_on_snippet(self, swift_source: str, rel_path: str = "Sources/FeatureChat/SampleView.swift") -> list[str]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / rel_path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(swift_source, encoding="utf-8")
            errors: list[str] = []
            repo_check.check_ui_spacing_radius_and_overflow(root, errors)
            return errors

    def test_allows_tone_tokens_zero_spacing_and_vertical_fixed_size(self) -> None:
        swift_code = '''
        import SwiftUI
        struct CleanView: View {
            var body: some View {
                VStack(spacing: 0) {
                    Text("Hello")
                        .padding(.horizontal, ToneTokens.Spacing.space4)
                        .padding(ToneTokens.Spacing.space2)
                        .fixedSize(horizontal: false, vertical: true)
                    RoundedRectangle(cornerRadius: ToneTokens.Radii.md, style: .continuous)
                    ScrollView(.horizontal) {
                        Text("code")
                            // horizontal-scroll-overflow-ok: horizontal code block
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    // Comment mentioning .padding(12), spacing: 8, cornerRadius: 6, .fixedSize()
                }
            }
        }
        '''
        errors = self._run_guard_on_snippet(swift_code)
        self.assertEqual(errors, [])

    def test_rejects_space_radius_magic_numbers_and_unsafe_fixed_size(self) -> None:
        swift_code = '''
        import SwiftUI
        struct BadView: View {
            var body: some View {
                VStack(spacing: 12) {
                    Text("Overflow")
                        .padding(16)
                        .padding(.top, 8.0)
                        .fixedSize()
                    Text("HorizontalLock")
                        .fixedSize(horizontal: true, vertical: false)
                    RoundedRectangle(cornerRadius: 6.0, style: .continuous)
                }
            }
        }
        '''
        errors = self._run_guard_on_snippet(swift_code)
        self.assertEqual(len(errors), 6, f"Expected 6 violations, got: {errors}")
        joined = "\n".join(errors)
        self.assertIn("spacing: 12", joined)
        self.assertIn(".padding(16)", joined)
        self.assertIn(".padding(8.0)", joined)
        self.assertIn("bare `.fixedSize()`", joined)
        self.assertIn(".fixedSize(horizontal: true", joined)
        self.assertIn("cornerRadius: 6.0", joined)


class TestIOSFastCheckGates(unittest.TestCase):
    def _create_monorepo_fixture(self, tmp: str, repo_check_exit: int = 0) -> Path:
        mono_root = Path(tmp)
        subprocess.run(["git", "init", "-q"], cwd=str(mono_root), check=True)
        subprocess.run(["git", "config", "user.email", "test@fdbase.invalid"], cwd=str(mono_root), check=True)
        subprocess.run(["git", "config", "user.name", "FDBase Test"], cwd=str(mono_root), check=True)

        app_root = mono_root / "apps" / "ios"
        scripts_dir = app_root / "scripts"
        scripts_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(Path(__file__).resolve().parent / "fast-check.sh", scripts_dir / "fast-check.sh")

        (scripts_dir / "check-ios-repo.py").write_text(
            f"import sys\nsys.exit({repo_check_exit})\n", encoding="utf-8"
        )
        (scripts_dir / "check-ios-tooling-config.py").write_text("import sys\nsys.exit(0)\n", encoding="utf-8")
        (scripts_dir / "verify-ios-release-bundle.py").write_text("import sys\nsys.exit(0)\n", encoding="utf-8")
        for test_name in (
            "test_generate_tone_tokens.py",
            "test_check_ios_repo.py",
            "test_check_ios_openapi_parity.py",
            "test_check_ios_tooling_config.py",
            "test_verify_ios_release_bundle.py",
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
