#!/usr/bin/env python3
"""Unit tests for deterministic Kotlin Tone UI v1.3 token codegen (scripts/generate-tone-tokens.py)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent / "generate-tone-tokens.py"
SPEC = importlib.util.spec_from_file_location("generate_tone_tokens", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
GEN = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GEN)


SAMPLE_TOKENS_CATEGORIZED = {
    "meta": {"systemId": "TN-BRAND-111", "toneVersion": "1.3.0"},
    "colors": {
        "surfaces": {
            "bg": {
                "light": {
                    "raw": "#ffffff",
                    "hex": "#ffffff",
                    "argbHex": "#ffffffff",
                    "srgb": [1.0, 1.0, 1.0, 1.0],
                },
                "dark": {
                    "raw": "#0a0a0b",
                    "hex": "#0a0a0b",
                    "argbHex": "#ff0a0a0b",
                    "srgb": [0.0392, 0.0392, 0.0431, 1.0],
                },
            },
            "bgMuted": {
                "light": {
                    "raw": "rgba(9, 9, 11, 0.045)",
                    "hex": "#09090b",
                    "argbHex": "#0b09090b",
                    "srgb": [0.0353, 0.0353, 0.0431, 0.045],
                },
                "dark": {
                    "raw": "rgba(255, 255, 255, 0.075)",
                    "hex": "#ffffff",
                    "argbHex": "#13ffffff",
                    "srgb": [1.0, 1.0, 1.0, 0.075],
                },
            },
        },
        "brandAndActions": {
            "accent": {
                "light": {"hex": "#1F5EFF"},
                "dark": {"hex": "#5B8CFF"},
            },
        },
    },
    "mediaGlass": {
        "bg": {
            "light": {"raw": "rgba(255, 255, 255, 0.66)", "argbHex": "#a8ffffff", "srgb": [1.0, 1.0, 1.0, 0.66]},
            "dark": {"raw": "rgba(18, 18, 20, 0.68)", "argbHex": "#ad121214", "srgb": [0.0706, 0.0706, 0.0784, 0.68]},
        },
        "border": {
            "light": {"raw": "rgba(9, 9, 11, 0.14)", "argbHex": "#2409090b", "srgb": [0.0353, 0.0353, 0.0431, 0.14]},
            "dark": {"raw": "rgba(255, 255, 255, 0.22)", "argbHex": "#38ffffff", "srgb": [1.0, 1.0, 1.0, 0.22]},
        },
    },
    "spacing": {
        "scalePtDp": {"0.5": 2, "4": 16},
        "semanticPtDp": {"cardPadding": 20},
    },
    "radii": {
        "cornerShape": "superellipse(1.82)",
        "cornerSmoothing": 0.65,
        "scalePtDp": {"sm": 6, "md": 10, "pill": 9999},
    },
    "elevation": {
        "levels": {
            "card": {
                "lightShadowAlpha": 0.035,
                "darkShadowAlpha": 0.32,
                "blurPtDp": 3,
                "offsetYPtDp": 1,
                "androidElevationDp": 1,
            },
            "sm": {
                "lightShadowAlpha": 0.06,
                "darkShadowAlpha": 0.42,
                "blurPtDp": 10,
                "offsetYPtDp": 4,
                "androidElevationDp": 2,
            },
        }
    },
    "touchTargets": {
        "androidMinDp": 48,
        "iconSizesPtDp": {"md": 16},
    },
    "typography": {
        "scale": {
            "caption": {"sizeSpPt": 12, "lineHeightSpPt": 15.6, "weight": 500, "trackingEm": 0.0},
            "2xl": {"sizeSpPt": 25, "lineHeightSpPt": 30.5, "weight": 600, "trackingEm": -0.018},
        }
    },
    "motion": {
        "durationsMs": {
            "instant": 75,
            "sheet": 300,
        },
        "pressScale": {
            "button": 0.98,
            "icon": 0.95,
            "card": 0.99,
        },
        "springs": {
            "snappy": {
                "stiffness": 520,
                "damping": 38,
                "mass": 0.9,
                "dampingRatio": 0.8783,
                "settleMs": 231,
                "roundedSettleMs": 240,
                "compose": {"dampingRatio": 0.878, "stiffness": 577.8},
            }
        },
    },
}

SAMPLE_TOKENS_GROUPED = {
    "version": "1.3.0",
    "brand": "TN-BRAND-111",
    "colors": {
        "light": {
            "bg-canvas": "#F8F7F4",
            "accent": {"hex": "#1F5EFF"},
        },
        "dark": {
            "bg-canvas": "#121316",
            "accent": {"hex": "#5B8CFF"},
        },
    },
    "spacing": {"sm": 8, "md": 16},
    "radii": {"md": 12, "pill": 9999},
    "typography": {"body": {"size": 14, "lineHeight": 20, "weight": 400}},
    "springs": {"snappy": {"stiffness": 400, "damping": 30, "durationMs": 200}},
}


class TestGenerateToneTokens(unittest.TestCase):
    def test_deterministic_categorized_schema_codegen(self) -> None:
        kt1 = GEN.generate_kotlin(SAMPLE_TOKENS_CATEGORIZED)
        kt2 = GEN.generate_kotlin(SAMPLE_TOKENS_CATEGORIZED)

        self.assertEqual(kt1, kt2)
        self.assertIn("package com.fdbase.mobile.core.tone.tokens", kt1)
        self.assertIn("Source: contracts/tone-tokens.json", kt1)
        self.assertIn("bg = Color(0xFFFFFFFFL)", kt1)
        self.assertIn("bg = Color(0xFF0A0A0BL)", kt1)
        self.assertIn("bgMuted = Color(0x0B09090BL)", kt1)
        self.assertIn("glassMediaBg = Color(0xA8FFFFFFL)", kt1)
        self.assertIn("val space0_5: Dp = 2.dp", kt1)
        self.assertIn("val cardPadding: Dp = 20.dp", kt1)
        self.assertIn("val pill: Dp = 9999.dp", kt1)
        self.assertIn("val size2xl: ToneTypeScaleSpec", kt1)
        self.assertIn("stiffness = 577.8f", kt1)
        self.assertIn("settleMs = 231", kt1)
        self.assertIn("const val SUPERELLIPSE_EXPONENT: Float = 1.82f", kt1)
        self.assertIn("object Elevation {", kt1)
        self.assertIn("val card: ToneElevationLevel = ToneElevationLevel(lightShadowAlpha = 0.035f, darkShadowAlpha = 0.32f, blur = 3.dp, offsetY = 1.dp, androidElevation = 1.dp)", kt1)
        self.assertIn("object Durations {", kt1)
        self.assertIn("const val sheet: Int = 300", kt1)
        self.assertIn("object PressScale {", kt1)
        self.assertIn("const val button: Float = 0.98f", kt1)
        self.assertIn("val iconMd: Dp = 16.dp", kt1)

    def test_exact_settle_ms_preferred_over_rounded_and_fallback_when_absent(self) -> None:
        kt = GEN.generate_kotlin(SAMPLE_TOKENS_CATEGORIZED)
        self.assertIn("settleMs = 231", kt)
        self.assertNotIn("settleMs = 240", kt)

        fallback_fixture = json.loads(json.dumps(SAMPLE_TOKENS_CATEGORIZED))
        del fallback_fixture["motion"]["springs"]["snappy"]["settleMs"]
        kt_fallback = GEN.generate_kotlin(fallback_fixture)
        self.assertIn("settleMs = 240", kt_fallback)

    def test_superellipse_exponent_defaults_when_corner_shape_absent(self) -> None:
        kt = GEN.generate_kotlin(SAMPLE_TOKENS_GROUPED)
        self.assertIn("const val SUPERELLIPSE_EXPONENT: Float = 1.75f", kt)

    def test_grouped_light_dark_schema_supported(self) -> None:
        kt = GEN.generate_kotlin(SAMPLE_TOKENS_GROUPED)
        self.assertIn("bgCanvas = Color(0xFFF8F7F4L)", kt)
        self.assertIn("accent = Color(0xFF5B8CFFL)", kt)

    def test_cli_generate_and_check_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            inp = root / "tone-tokens.json"
            kt_out = root / "ToneTokens.kt"
            inp.write_text(json.dumps(SAMPLE_TOKENS_CATEGORIZED), encoding="utf-8")

            rc_gen = GEN.main([
                "--input", str(inp),
                "--out", str(kt_out),
            ])
            self.assertEqual(rc_gen, 0)
            self.assertTrue(kt_out.is_file())

            rc_check_ok = GEN.main([
                "--input", str(inp),
                "--out", str(kt_out),
                "--check",
            ])
            self.assertEqual(rc_check_ok, 0)

            kt_out.write_text(kt_out.read_text(encoding="utf-8") + "\n// drift\n", encoding="utf-8")
            rc_check_fail = GEN.main([
                "--input", str(inp),
                "--out", str(kt_out),
                "--check",
            ])
            self.assertNotEqual(rc_check_fail, 0)

    def test_missing_dark_token_raises(self) -> None:
        bad = {
            "colors": {"light": {"accent": "#1F5EFF"}, "dark": {}},
            "spacing": {"md": 16},
            "radii": {"md": 12},
            "typography": {"body": {"size": 14}},
            "springs": {"snappy": {"stiffness": 400, "damping": 30}},
        }
        with self.assertRaises(ValueError):
            GEN.generate_kotlin(bad)

    def test_repo_ssot_in_sync_if_present(self) -> None:
        if GEN.DEFAULT_INPUT.is_file():
            rc = GEN.main(["--check"])
            self.assertEqual(rc, 0, "Repository generated ToneTokens.kt drifted from contracts/tone-tokens.json")


if __name__ == "__main__":
    unittest.main()
