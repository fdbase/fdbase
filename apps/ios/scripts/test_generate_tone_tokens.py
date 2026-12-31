#!/usr/bin/env python3
"""Unit tests for deterministic Swift Tone UI v1.3 token codegen (scripts/generate-tone-tokens.py)."""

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
    "neutralScale": {
        "0": {"hex": "#ffffff", "srgb": [1.0, 1.0, 1.0, 1.0], "displayP3": [1.0, 1.0, 1.0, 1.0]},
        "950": {"hex": "#0a0a0b", "srgb": [0.0392, 0.0392, 0.0431, 1.0], "displayP3": [0.0392, 0.0392, 0.0428, 1.0]},
    },
    "colors": {
        "surfaces": {
            "bg": {
                "light": {
                    "raw": "#ffffff",
                    "hex": "#ffffff",
                    "srgb": [1.0, 1.0, 1.0, 1.0],
                    "displayP3": [1.0, 1.0, 1.0, 1.0],
                },
                "dark": {
                    "raw": "#0a0a0b",
                    "hex": "#0a0a0b",
                    "srgb": [0.0392, 0.0392, 0.0431, 1.0],
                    "displayP3": [0.0392, 0.0392, 0.0428, 1.0],
                },
            },
            "bgMuted": {
                "light": {
                    "raw": "rgba(9, 9, 11, 0.045)",
                    "hex": "#09090b",
                    "srgb": [0.0353, 0.0353, 0.0431, 0.045],
                    "displayP3": [0.0353, 0.0353, 0.0425, 0.045],
                },
                "dark": {
                    "raw": "rgba(255, 255, 255, 0.075)",
                    "hex": "#ffffff",
                    "srgb": [1.0, 1.0, 1.0, 0.075],
                    "displayP3": [1.0, 1.0, 1.0, 0.075],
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
            "light": {"raw": "rgba(255, 255, 255, 0.66)", "srgb": [1.0, 1.0, 1.0, 0.66]},
            "dark": {"raw": "rgba(18, 18, 20, 0.68)", "srgb": [0.0706, 0.0706, 0.0784, 0.68]},
        },
        "border": {
            "light": {"raw": "rgba(9, 9, 11, 0.14)", "srgb": [0.0353, 0.0353, 0.0431, 0.14]},
            "dark": {"raw": "rgba(255, 255, 255, 0.22)", "srgb": [1.0, 1.0, 1.0, 0.22]},
        },
        "blurPtDp": 16,
        "saturatePct": {"light": 145, "dark": 135},
    },
    "spacing": {
        "scalePtDp": {"0.5": 2, "4": 16},
        "semanticPtDp": {"cardPadding": 20},
    },
    "radii": {
        "cornerSmoothing": 0.65,
        "scalePtDp": {"sm": 6, "md": 10, "pill": 9999},
    },
    "touchTargets": {
        "iosMinPt": 44,
        "iconSizesPtDp": {"md": 16},
    },
    "typography": {
        "scale": {
            "caption": {"sizeSpPt": 12, "lineHeightSpPt": 15.6, "weight": 500, "trackingEm": 0.0},
            "2xl": {"sizeSpPt": 25, "lineHeightSpPt": 30.5, "weight": 600, "trackingEm": -0.018},
        }
    },
    "elevation": {
        "levels": {
            "card": {"lightShadowAlpha": 0.035, "darkShadowAlpha": 0.32, "blurPtDp": 3, "offsetYPtDp": 1},
            "modal": {"lightShadowAlpha": 0.13, "darkShadowAlpha": 0.64, "blurPtDp": 44, "offsetYPtDp": 20},
        },
        "zIndex": {"base": 0, "toast": 70},
    },
    "motion": {
        "contract": {"uiMaxMs": 250, "pageTravelPtDp": 14, "zeroIdleNoise": True},
        "durationsMs": {"instant": 75, "surface": 220},
        "pressScale": {"button": 0.98, "icon": 0.95, "card": 0.99},
        "springs": {
            "snappy": {
                "stiffness": 520,
                "damping": 38,
                "mass": 0.9,
                "dampingRatio": 0.8783,
                "response": 0.2614,
                "bounce": 0.1217,
                "roundedSettleMs": 240,
                "swiftui": {"response": 0.261, "dampingFraction": 0.878},
            }
        }
    },
}

SAMPLE_TOKENS_GROUPED = {
    "version": "1.3.0",
    "brand": "TN-BRAND-111",
    "neutralScale": {
        "0": {"hex": "#ffffff", "srgb": [1.0, 1.0, 1.0, 1.0], "displayP3": [1.0, 1.0, 1.0, 1.0]},
        "950": {"hex": "#0a0a0b", "srgb": [0.0392, 0.0392, 0.0431, 1.0], "displayP3": [0.0392, 0.0392, 0.0428, 1.0]},
    },
    "colors": {
        "light": {
            "bg-canvas": "#F8F7F4",
            "accent": {"hex": "#1F5EFF", "p3": "color(display-p3 0.17 0.36 0.96)"},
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
        sw1 = GEN.generate_swift(SAMPLE_TOKENS_CATEGORIZED)
        sw2 = GEN.generate_swift(SAMPLE_TOKENS_CATEGORIZED)

        self.assertEqual(sw1, sw2)
        self.assertIn("Source: contracts/tone-tokens.json", sw1)
        self.assertIn("public enum ToneTokens: Sendable", sw1)
        self.assertIn("public static let bg = ToneAdaptiveColor(", sw1)
        self.assertIn("public static let glassMediaBg = ToneAdaptiveColor(", sw1)
        self.assertIn("p3Red: 0.0392, p3Green: 0.0392, p3Blue: 0.0428", sw1)
        self.assertIn("public static let space0_5: CGFloat = 2.0", sw1)
        self.assertIn("public static let cardPadding: CGFloat = 20.0", sw1)
        self.assertIn("public static let pill: CGFloat = 9999.0", sw1)
        self.assertIn("public static let iosMinPt: CGFloat = 44.0", sw1)
        self.assertIn("public static let iconMd: CGFloat = 16.0", sw1)
        self.assertIn("public static let size2xl = ToneTypeScaleSpec(", sw1)
        self.assertIn("response: 0.261, dampingFraction: 0.878", sw1)
        self.assertIn(".spring(response: response, dampingFraction: dampingFraction)", sw1)
        self.assertIn("traits.displayGamut == .P3", sw1)
        self.assertIn("traits.accessibilityContrast == .high", sw1)
        self.assertIn("public enum NeutralScale: Sendable", sw1)
        self.assertIn("public static let n0 = ToneColorValue(", sw1)
        self.assertIn("public static let n950 = ToneColorValue(", sw1)
        self.assertIn("public enum Elevation: Sendable", sw1)
        self.assertIn("public static let card = ToneElevationSpec(", sw1)
        self.assertIn("public static let toast: Double = 70.0", sw1)
        self.assertIn("public enum DurationsMs: Sendable", sw1)
        self.assertIn("public static let instant: Int = 75", sw1)
        self.assertIn("public enum PressScale: Sendable", sw1)
        self.assertIn("public static let button: CGFloat = 0.98", sw1)
        self.assertIn("public enum MediaGlass: Sendable", sw1)
        self.assertIn("public static let blurRadius: CGFloat = 16.0", sw1)

    def test_grouped_light_dark_schema_supported(self) -> None:
        sw = GEN.generate_swift(SAMPLE_TOKENS_GROUPED)
        self.assertIn("public static let bgCanvas = ToneAdaptiveColor(", sw)
        self.assertIn("p3Red: 0.17, p3Green: 0.36, p3Blue: 0.96", sw)

    def test_cli_generate_and_check_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            inp = root / "tone-tokens.json"
            sw_out = root / "ToneTokens.swift"
            sw_target = root / "TargetToneTokens.swift"
            inp.write_text(json.dumps(SAMPLE_TOKENS_CATEGORIZED), encoding="utf-8")

            rc_gen = GEN.main([
                "--input", str(inp),
                "--out", str(sw_out),
                "--target-out", str(sw_target),
            ])
            self.assertEqual(rc_gen, 0)
            self.assertTrue(sw_out.is_file())
            self.assertTrue(sw_target.is_file())
            self.assertEqual(sw_out.read_bytes(), sw_target.read_bytes())

            rc_check_ok = GEN.main([
                "--input", str(inp),
                "--out", str(sw_out),
                "--target-out", str(sw_target),
                "--check",
            ])
            self.assertEqual(rc_check_ok, 0)

            sw_target.write_text(sw_target.read_text(encoding="utf-8") + "\n// drift\n", encoding="utf-8")
            rc_check_fail = GEN.main([
                "--input", str(inp),
                "--out", str(sw_out),
                "--target-out", str(sw_target),
                "--check",
            ])
            self.assertNotEqual(rc_check_fail, 0)

    def test_missing_dark_token_raises(self) -> None:
        bad = {
            "neutralScale": {
        "0": {"hex": "#ffffff", "srgb": [1.0, 1.0, 1.0, 1.0], "displayP3": [1.0, 1.0, 1.0, 1.0]},
        "950": {"hex": "#0a0a0b", "srgb": [0.0392, 0.0392, 0.0431, 1.0], "displayP3": [0.0392, 0.0392, 0.0428, 1.0]},
    },
    "colors": {"light": {"accent": "#1F5EFF"}, "dark": {}},
            "spacing": {"md": 16},
            "radii": {"md": 12},
            "typography": {"body": {"size": 14}},
            "springs": {"snappy": {"stiffness": 400, "damping": 30}},
        }
        with self.assertRaises(ValueError):
            GEN.generate_swift(bad)

    def test_repo_ssot_in_sync_if_present(self) -> None:
        if GEN.DEFAULT_INPUT.is_file():
            rc = GEN.main(["--check"])
            self.assertEqual(rc, 0, "Repository generated ToneTokens.swift drifted from contracts/tone-tokens.json")


if __name__ == "__main__":
    unittest.main()
