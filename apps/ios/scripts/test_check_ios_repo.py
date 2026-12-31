#!/usr/bin/env python3
"""Unit tests for Space/Radius magic-number & .fixedSize() anti-overflow checks in scripts/check-ios-repo.py."""

from __future__ import annotations

import importlib.util
from pathlib import Path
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


if __name__ == "__main__":
    unittest.main()
