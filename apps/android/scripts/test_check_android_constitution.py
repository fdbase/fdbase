#!/usr/bin/env python3
"""Unit tests for scripts/check-android-constitution.py (TONE-ANDROID-013/014)."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import sys
import tempfile
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent / "check-android-constitution.py"
SPEC = importlib.util.spec_from_file_location("check_android_constitution", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
MOD = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MOD
SPEC.loader.exec_module(MOD)


class CheckAndroidConstitutionTest(unittest.TestCase):
    def _write_feature_kt(self, root: Path, code: str) -> None:
        target = root / "feature" / "sample" / "src" / "main" / "kotlin" / "SampleScreen.kt"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(code, encoding="utf-8")

    def test_catches_hardcoded_space_and_radius_dp_literals(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_feature_kt(
                root,
                """
                package com.fdbase.mobile.feature.sample
                fun Sample() {
                    Modifier.padding(12.dp)
                    Arrangement.spacedBy(8.dp)
                    RoundedCornerShape(10.dp)
                    Modifier.padding(
                        horizontal = 16.dp,
                    )
                }
                """,
            )
            errors: list[str] = []
            MOD.check_kotlin_sources(root, errors)
            rule13 = [e for e in errors if "TONE-ANDROID-013" in e]
            self.assertEqual(len(rule13), 4, f"Expected 4 TONE-ANDROID-013 violations, got {rule13}")

    def test_allows_tone_spacing_tokens_and_zero_dp(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_feature_kt(
                root,
                """
                package com.fdbase.mobile.feature.sample
                fun Sample() {
                    Modifier.padding(ToneTheme.spacing.space3)
                    Modifier.padding(0.dp)
                    Arrangement.spacedBy(spacing.space2)
                    val shape = ToneTheme.shapes.md
                }
                """,
            )
            errors: list[str] = []
            MOD.check_kotlin_sources(root, errors)
            self.assertEqual(errors, [])

    def test_catches_soft_wrap_false_and_text_overflow_clip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_feature_kt(
                root,
                """
                package com.fdbase.mobile.feature.sample
                fun Sample() {
                    BasicText(text = "Hello", softWrap = false, overflow = TextOverflow.Clip)
                }
                """,
            )
            errors: list[str] = []
            MOD.check_kotlin_sources(root, errors)
            rule14 = [e for e in errors if "TONE-ANDROID-014" in e]
            self.assertEqual(len(rule14), 2, f"Expected 2 TONE-ANDROID-014 violations, got {rule14}")

    def test_repository_passes_all_constitution_rules(self) -> None:
        rc = MOD.main()
        self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()
