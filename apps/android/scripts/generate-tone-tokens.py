#!/usr/bin/env python3
"""Deterministic Tone UI v1.3 token generator for pure-native Android (stdlib only).

Reads contracts/tone-tokens.json and deterministically generates:
  - contracts/generated/ToneTokens.kt   (Jetpack Compose Color / Dp / TextUnit / Spring)

Supports --check to fail on drift in CI without modifying files.
"""

from __future__ import annotations

import argparse
import difflib
import json
import math
from pathlib import Path
import re
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_INPUT = REPO_ROOT / "contracts" / "tone-tokens.json"
DEFAULT_OUT = REPO_ROOT / "contracts" / "generated" / "ToneTokens.kt"

HEX_RE = re.compile(r"^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
RGBA_FUNC_RE = re.compile(
    r"^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$",
    re.IGNORECASE,
)

KOTLIN_KEYWORDS = {
    "as", "break", "class", "continue", "do", "else", "false", "for", "fun",
    "if", "in", "interface", "is", "null", "object", "package", "return",
    "super", "this", "throw", "true", "try", "typealias", "typeof", "val",
    "var", "when", "while",
}


def to_camel_case(raw: str, numeric_prefix: str = "t") -> str:
    cleaned = re.sub(r"^--tone-", "", raw.strip())
    if re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", cleaned):
        return f"{numeric_prefix}{cleaned.replace('.', '_')}"
    parts = [p for p in re.split(r"[^A-Za-z0-9]+", cleaned) if p]
    if not parts:
        raise ValueError(f"Cannot convert token name to camelCase: {raw!r}")
    out = parts[0][0].lower() + parts[0][1:]
    for part in parts[1:]:
        out += part[0].upper() + part[1:]
    if out[0].isdigit():
        out = f"{numeric_prefix}{out}"
    return out


def safe_kotlin_ident(name: str) -> str:
    return f"`{name}`" if name in KOTLIN_KEYWORDS else name


def clamp01(value: float) -> float:
    return max(0.0, min(1.0, float(value)))


def parse_alpha(raw: str | float | int | None) -> float:
    if raw is None:
        return 1.0
    if isinstance(raw, (int, float)):
        return clamp01(float(raw))
    s = str(raw).strip()
    if s.endswith("%"):
        return clamp01(float(s[:-1]) / 100.0)
    return clamp01(float(s))


def parse_color_string(value: str) -> tuple[float, float, float, float]:
    s = value.strip()
    m_hex = HEX_RE.match(s)
    if m_hex:
        h = m_hex.group(1)
        r = int(h[0:2], 16) / 255.0
        g = int(h[2:4], 16) / 255.0
        b = int(h[4:6], 16) / 255.0
        a = int(h[6:8], 16) / 255.0 if len(h) == 8 else 1.0
        return (r, g, b, a)
    m_rgba = RGBA_FUNC_RE.match(s)
    if m_rgba:
        r = clamp01(float(m_rgba.group(1)) / 255.0)
        g = clamp01(float(m_rgba.group(2)) / 255.0)
        b = clamp01(float(m_rgba.group(3)) / 255.0)
        a = parse_alpha(m_rgba.group(4))
        return (r, g, b, a)
    raise ValueError(f"Unsupported sRGB color format: {value!r}")


def parse_color_entry(entry: Any) -> dict[str, Any]:
    """Normalize a single color token into sRGB RGBA floats and ARGB hex."""
    argb_override: str | None = None

    if isinstance(entry, str):
        r, g, b, a = parse_color_string(entry)
    elif isinstance(entry, dict):
        if "srgb" in entry and isinstance(entry["srgb"], (list, tuple)) and len(entry["srgb"]) >= 3:
            arr = entry["srgb"]
            r, g, b = (clamp01(float(arr[0])), clamp01(float(arr[1])), clamp01(float(arr[2])))
            a = clamp01(float(arr[3])) if len(arr) >= 4 else parse_alpha(entry.get("alpha", 1.0))
        elif "srgb" in entry and isinstance(entry["srgb"], dict):
            sd = entry["srgb"]
            r, g, b = clamp01(float(sd["r"])), clamp01(float(sd["g"])), clamp01(float(sd["b"]))
            a = parse_alpha(sd.get("a", sd.get("alpha", entry.get("alpha", 1.0))))
        else:
            srgb_str = (
                entry.get("raw")
                or entry.get("hex")
                or (entry.get("srgb") if isinstance(entry.get("srgb"), str) else None)
                or entry.get("value")
                or entry.get("fallback")
            )
            if not isinstance(srgb_str, str):
                raise ValueError(f"Color entry missing srgb/hex string: {entry!r}")
            r, g, b, a = parse_color_string(srgb_str)
            if "alpha" in entry:
                a = parse_alpha(entry["alpha"])

        raw_argb = entry.get("argbHex")
        if isinstance(raw_argb, str) and re.fullmatch(r"#?[0-9a-fA-F]{8}", raw_argb.strip()):
            argb_override = "0x" + raw_argb.strip().lstrip("#").upper()
    else:
        raise ValueError(f"Unsupported color entry type: {type(entry).__name__}")

    ri, gi, bi, ai = (
        int(round(r * 255)),
        int(round(g * 255)),
        int(round(b * 255)),
        int(round(a * 255)),
    )
    argb_hex = argb_override or f"0x{ai:02X}{ri:02X}{gi:02X}{bi:02X}"
    css_hex = f"#{ri:02X}{gi:02X}{bi:02X}" if ai == 255 else f"#{ri:02X}{gi:02X}{bi:02X}{ai:02X}"
    return {
        "r": round(r, 6),
        "g": round(g, 6),
        "b": round(b, 6),
        "a": round(a, 6),
        "argb_hex": argb_hex,
        "hex": css_hex,
    }


def extract_colors(data: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Extract all Light + Dark semantic colors from grouped, categorized, or flat schemas."""
    colors_raw = data.get("colors")
    if not isinstance(colors_raw, dict) or not colors_raw:
        raise ValueError("tone-tokens.json must contain a non-empty 'colors' object")

    light_map: dict[str, dict[str, Any]] = {}
    dark_map: dict[str, dict[str, Any]] = {}

    def register_pair(raw_key: str, light_val: Any, dark_val: Any) -> None:
        key = to_camel_case(raw_key)
        if key in light_map:
            raise ValueError(f"Duplicate color token identifier after normalization: {key!r}")
        light_map[key] = parse_color_entry(light_val)
        dark_map[key] = parse_color_entry(dark_val)

    # Pattern A: colors.{light, dark}.<token>
    if (
        isinstance(colors_raw.get("light"), dict)
        and isinstance(colors_raw.get("dark"), dict)
        and set(colors_raw.keys()).issubset({"light", "dark", "semantic", "meta", "notes", "description"})
    ):
        light_src = colors_raw["light"]
        dark_src = colors_raw["dark"]
        for raw_key in sorted(light_src.keys()):
            if raw_key not in dark_src:
                raise ValueError(f"Color token {raw_key!r} missing from colors.dark")
            register_pair(raw_key, light_src[raw_key], dark_src[raw_key])
        extra_dark = set(dark_src.keys()) - set(light_src.keys())
        if extra_dark:
            raise ValueError(f"Color token(s) missing from colors.light: {sorted(extra_dark)}")
    else:
        for raw_key in sorted(colors_raw.keys()):
            val = colors_raw[raw_key]
            if not isinstance(val, dict):
                continue
            # Pattern B: flat colors.<token>.{light, dark}
            if "light" in val and "dark" in val:
                register_pair(raw_key, val["light"], val["dark"])
                continue
            # Pattern C: categorized colors.<group>.<token>.{light, dark}
            found_nested = False
            for sub_key in sorted(val.keys()):
                sub_val = val[sub_key]
                if isinstance(sub_val, dict) and "light" in sub_val and "dark" in sub_val:
                    register_pair(sub_key, sub_val["light"], sub_val["dark"])
                    found_nested = True
            if not found_nested:
                raise ValueError(
                    f"Color entry {raw_key!r} must define light/dark pairs or contain nested color tokens"
                )

    # Also include media-only glass tokens (mediaGlass.bg / mediaGlass.border) if present.
    media_glass = data.get("mediaGlass")
    if isinstance(media_glass, dict):
        for part in ("bg", "border"):
            mg_entry = media_glass.get(part)
            if isinstance(mg_entry, dict) and "light" in mg_entry and "dark" in mg_entry:
                register_pair(f"glassMedia{part.capitalize()}", mg_entry["light"], mg_entry["dark"])

    if not light_map:
        raise ValueError("No color tokens extracted from tone-tokens.json")
    return light_map, dark_map


def parse_numeric(value: Any) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    if isinstance(value, dict):
        for k in ("value", "px", "dp", "pt", "sp", "ms"):
            if k in value and isinstance(value[k], (int, float)):
                return float(value[k])
    if isinstance(value, str):
        m = re.match(r"^\s*(-?[0-9]+(?:\.[0-9]+)?)\s*(?:px|dp|pt|sp|em|rem|ms)?\s*$", value)
        if m:
            return float(m.group(1))
    raise ValueError(f"Expected numeric token value, got: {value!r}")


def extract_spacing(data: dict[str, Any]) -> dict[str, float]:
    section = data.get("spacing")
    if not isinstance(section, dict) or not section:
        raise ValueError("tone-tokens.json missing non-empty 'spacing' section")

    out: dict[str, float] = {}
    if isinstance(section.get("scalePtDp"), dict):
        for k in sorted(
            section["scalePtDp"].keys(),
            key=lambda x: (float(x) if re.fullmatch(r"[0-9.]+", x) else 9999.0, x),
        ):
            out[to_camel_case(k, numeric_prefix="space")] = parse_numeric(section["scalePtDp"][k])
    if isinstance(section.get("semanticPtDp"), dict):
        for k in sorted(section["semanticPtDp"].keys()):
            out[to_camel_case(k, numeric_prefix="space")] = parse_numeric(section["semanticPtDp"][k])

    if not out:
        for k in sorted(section.keys()):
            try:
                out[to_camel_case(k, numeric_prefix="space")] = parse_numeric(section[k])
            except ValueError:
                continue

    if not out:
        raise ValueError("No numeric tokens extracted from 'spacing'")
    return out


def parse_superellipse_exponent(raw: Any, default: float = 1.75) -> float:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return float(raw)
    if isinstance(raw, str):
        m = re.search(r"superellipse\(\s*([0-9]+(?:\.[0-9]+)?)\s*\)", raw.strip(), re.IGNORECASE)
        if m:
            return float(m.group(1))
    return default


def extract_superellipse_exponent(data: dict[str, Any]) -> float:
    section = data.get("radii", data.get("radius"))
    if isinstance(section, dict):
        return parse_superellipse_exponent(section.get("cornerShape"), default=1.75)
    return 1.75


def extract_radii(data: dict[str, Any]) -> tuple[dict[str, float], float]:
    section = data.get("radii", data.get("radius"))
    if not isinstance(section, dict) or not section:
        raise ValueError("tone-tokens.json missing non-empty 'radii' section")

    smoothing = (
        float(section.get("cornerSmoothing", 0.65))
        if isinstance(section.get("cornerSmoothing"), (int, float))
        else 0.65
    )
    src = section["scalePtDp"] if isinstance(section.get("scalePtDp"), dict) else section
    out: dict[str, float] = {}
    for k in sorted(src.keys()):
        if k in {
            "description",
            "notes",
            "unit",
            "cornerShape",
            "pillCornerShape",
            "cornerSmoothing",
            "concentricRule",
            "nativeMapping",
        }:
            continue
        try:
            out[to_camel_case(k, numeric_prefix="r")] = parse_numeric(src[k])
        except ValueError:
            continue
    if not out:
        raise ValueError("No numeric tokens extracted from 'radii'")
    return out, smoothing


def extract_typography(data: dict[str, Any]) -> dict[str, dict[str, Any]]:
    raw_typo = data.get("typography")
    if not isinstance(raw_typo, dict) or not raw_typo:
        raise ValueError("tone-tokens.json must contain a non-empty 'typography' object")

    scale_src = raw_typo.get("scale") if isinstance(raw_typo.get("scale"), dict) else raw_typo
    out: dict[str, dict[str, Any]] = {}
    for raw_key in sorted(scale_src.keys()):
        entry = scale_src[raw_key]
        if not isinstance(entry, dict):
            continue
        size_raw = entry.get("sizeSpPt", entry.get("size", entry.get("fontSize", entry.get("font_size"))))
        if size_raw is None:
            continue
        size = parse_numeric(size_raw)
        lh_raw = entry.get(
            "lineHeightSpPt",
            entry.get("lineHeight", entry.get("line_height", entry.get("lineHeightMultiplier"))),
        )
        if lh_raw is not None:
            lh_num = parse_numeric(lh_raw)
            line_height = round(size * lh_num, 2) if lh_num <= 3.0 else lh_num
        else:
            line_height = round(size * 1.4, 2)
        weight_raw = entry.get("weight", entry.get("fontWeight", entry.get("font_weight", 400)))
        weight = int(round(parse_numeric(weight_raw)))
        tracking_raw = entry.get(
            "trackingEm",
            entry.get("letterSpacingEm", entry.get("letter_spacing_em", entry.get("tracking", 0.0))),
        )
        tracking = parse_numeric(tracking_raw) if tracking_raw is not None else 0.0
        out[to_camel_case(raw_key, numeric_prefix="size")] = {
            "size": size,
            "line_height": line_height,
            "weight": weight,
            "tracking_em": tracking,
        }
    if not out:
        raise ValueError("No typography scale entries found in tone-tokens.json")
    return out


def extract_springs(data: dict[str, Any]) -> dict[str, dict[str, float | int]]:
    raw_motion = data.get("motion", data.get("springs"))
    if not isinstance(raw_motion, dict) or not raw_motion:
        raise ValueError("tone-tokens.json must contain a non-empty 'motion' or 'springs' object")

    springs_src = raw_motion.get("springs") if isinstance(raw_motion.get("springs"), dict) else raw_motion
    out: dict[str, dict[str, float | int]] = {}
    for raw_key in sorted(springs_src.keys()):
        entry = springs_src[raw_key]
        if not isinstance(entry, dict):
            continue
        stiffness = parse_numeric(entry.get("stiffness", 380.0))
        damping = parse_numeric(entry.get("damping", 30.0))
        mass = parse_numeric(entry.get("mass", 1.0))

        compose_cfg = entry.get("compose") if isinstance(entry.get("compose"), dict) else {}

        damping_ratio_raw = compose_cfg.get(
            "dampingRatio", entry.get("dampingRatio", entry.get("damping_ratio"))
        )
        if damping_ratio_raw is not None:
            damping_ratio = parse_numeric(damping_ratio_raw)
        else:
            damping_ratio = damping / (2.0 * math.sqrt(stiffness * mass))

        compose_stiffness = parse_numeric(compose_cfg.get("stiffness", stiffness / mass))
        duration_ms_raw = entry.get(
            "settleMs",
            entry.get("roundedSettleMs", entry.get("durationMs", entry.get("duration_ms", 220))),
        )
        duration_ms = int(round(parse_numeric(duration_ms_raw)))

        out[to_camel_case(raw_key)] = {
            "stiffness": round(stiffness, 3),
            "compose_stiffness": round(compose_stiffness, 3),
            "damping": round(damping, 3),
            "mass": round(mass, 3),
            "damping_ratio": round(damping_ratio, 4),
            "duration_ms": duration_ms,
        }
    if not out:
        raise ValueError("No spring presets found in tone-tokens.json")
    return out


def extract_elevation(data: dict[str, Any]) -> dict[str, dict[str, float]]:
    section = data.get("elevation")
    if not isinstance(section, dict):
        return {}
    levels = section.get("levels")
    if not isinstance(levels, dict):
        return {}
    out: dict[str, dict[str, float]] = {}
    for raw_key in sorted(levels.keys()):
        entry = levels[raw_key]
        if not isinstance(entry, dict):
            continue
        out[to_camel_case(raw_key)] = {
            "light_shadow_alpha": clamp01(parse_numeric(entry.get("lightShadowAlpha", 0.04))),
            "dark_shadow_alpha": clamp01(parse_numeric(entry.get("darkShadowAlpha", 0.32))),
            "blur": parse_numeric(entry.get("blurPtDp", entry.get("blur", 0.0))),
            "offset_y": parse_numeric(entry.get("offsetYPtDp", entry.get("offsetY", 0.0))),
            "android_elevation": parse_numeric(entry.get("androidElevationDp", entry.get("elevation", 0.0))),
        }
    return out


def extract_motion_durations(data: dict[str, Any]) -> dict[str, int]:
    motion = data.get("motion")
    if not isinstance(motion, dict):
        return {}
    raw_durations = motion.get("durationsMs", motion.get("durations_ms"))
    if not isinstance(raw_durations, dict):
        return {}
    out: dict[str, int] = {}
    for raw_key in sorted(raw_durations.keys()):
        try:
            out[to_camel_case(raw_key)] = int(round(parse_numeric(raw_durations[raw_key])))
        except ValueError:
            continue
    return out


def extract_press_scale(data: dict[str, Any]) -> dict[str, float]:
    motion = data.get("motion")
    if not isinstance(motion, dict):
        return {}
    raw_press = motion.get("pressScale", motion.get("press_scale"))
    if not isinstance(raw_press, dict):
        return {}
    out: dict[str, float] = {}
    for raw_key in sorted(raw_press.keys()):
        try:
            out[to_camel_case(raw_key)] = round(parse_numeric(raw_press[raw_key]), 4)
        except ValueError:
            continue
    return out


def extract_touch_targets(data: dict[str, Any]) -> dict[str, float]:
    extracted: dict[str, float] = {}
    for key in ("touchTargets", "touch_targets", "a11y"):
        section = data.get(key)
        if not isinstance(section, dict):
            continue
        for k in sorted(section.keys()):
            val = section[k]
            if k == "iconSizesPtDp" and isinstance(val, dict):
                for ik in sorted(val.keys()):
                    extracted[to_camel_case(f"icon_{ik}")] = parse_numeric(val[ik])
                continue
            try:
                extracted[to_camel_case(k)] = parse_numeric(val)
            except ValueError:
                continue
        if extracted:
            return extracted
    return {"androidMinDp": 48.0}


def extract_meta(data: dict[str, Any]) -> tuple[str, str]:
    meta = data.get("meta") if isinstance(data.get("meta"), dict) else {}
    version = str(
        meta.get("toneVersion")
        or data.get("version")
        or data.get("specVersion")
        or "1.3.0"
    )
    brand = str(
        meta.get("systemId")
        or data.get("brand")
        or data.get("brandCode")
        or "TN-BRAND-111"
    )
    return version, brand


def fmt_num(value: float) -> str:
    if abs(value - round(value)) < 1e-6:
        return str(int(round(value)))
    return f"{value:.4f}".rstrip("0").rstrip(".")


def fmt_float(value: float) -> str:
    s = f"{value:.6f}".rstrip("0").rstrip(".")
    return f"{s}.0" if "." not in s else s


def generate_kotlin(data: dict[str, Any]) -> str:
    spec_version, brand_code = extract_meta(data)
    light_colors, dark_colors = extract_colors(data)
    spacing = extract_spacing(data)
    radii, corner_smoothing = extract_radii(data)
    superellipse_exponent = extract_superellipse_exponent(data)
    typography = extract_typography(data)
    springs = extract_springs(data)
    motion_durations = extract_motion_durations(data)
    press_scale = extract_press_scale(data)
    elevation_levels = extract_elevation(data)
    touch_targets = extract_touch_targets(data)

    color_keys = sorted(light_colors.keys())

    lines: list[str] = [
        "// GENERATED FILE — DO NOT HAND-EDIT.",
        f"// Source: contracts/tone-tokens.json (Tone UI v{spec_version} / {brand_code})",
        "// Regenerate with: python3 scripts/generate-tone-tokens.py",
        "",
        "package com.fdbase.mobile.core.tone.tokens",
        "",
        "import androidx.compose.animation.core.SpringSpec",
        "import androidx.compose.animation.core.spring",
        "import androidx.compose.runtime.Immutable",
        "import androidx.compose.ui.graphics.Color",
        "import androidx.compose.ui.unit.Dp",
        "import androidx.compose.ui.unit.TextUnit",
        "import androidx.compose.ui.unit.dp",
        "import androidx.compose.ui.unit.sp",
        "",
        "@Immutable",
        "data class ToneColorPalette(",
    ]
    for idx, key in enumerate(color_keys):
        comma = "," if idx < len(color_keys) - 1 else ""
        lines.append(f"    val {safe_kotlin_ident(key)}: Color{comma}")
    lines.extend([
        ")",
        "",
        "@Immutable",
        "data class ToneTypeScaleSpec(",
        "    val fontSize: TextUnit,",
        "    val lineHeight: TextUnit,",
        "    val fontWeight: Int,",
        "    val letterSpacingEm: Float,",
        ")",
        "",
        "@Immutable",
        "data class ToneSpringPreset(",
        "    val dampingRatio: Float,",
        "    val stiffness: Float,",
        "    val settleMs: Int,",
        ") {",
        "    fun <T> toComposeSpring(): SpringSpec<T> = spring(",
        "        dampingRatio = dampingRatio,",
        "        stiffness = stiffness,",
        "    )",
        "}",
        "",
        "@Immutable",
        "data class ToneElevationLevel(",
        "    val lightShadowAlpha: Float,",
        "    val darkShadowAlpha: Float,",
        "    val blur: Dp,",
        "    val offsetY: Dp,",
        "    val androidElevation: Dp,",
        ")",
        "",
        "object ToneTokens {",
        f'    const val SPEC_VERSION: String = "{spec_version}"',
        f'    const val BRAND_CODE: String = "{brand_code}"',
        f"    const val SUPERELLIPSE_EXPONENT: Float = {fmt_float(superellipse_exponent)}f",
        f"    const val CORNER_SMOOTHING: Float = {fmt_float(corner_smoothing)}f",
        "",
        "    val LightColors: ToneColorPalette = ToneColorPalette(",
    ])
    for idx, key in enumerate(color_keys):
        c = light_colors[key]
        comma = "," if idx < len(color_keys) - 1 else ""
        lines.append(f"        {safe_kotlin_ident(key)} = Color({c['argb_hex']}L){comma}")
    lines.extend([
        "    )",
        "",
        "    val DarkColors: ToneColorPalette = ToneColorPalette(",
    ])
    for idx, key in enumerate(color_keys):
        c = dark_colors[key]
        comma = "," if idx < len(color_keys) - 1 else ""
        lines.append(f"        {safe_kotlin_ident(key)} = Color({c['argb_hex']}L){comma}")
    lines.extend([
        "    )",
        "",
        "    object Spacing {",
    ])
    for key, val in spacing.items():
        lines.append(f"        val {safe_kotlin_ident(key)}: Dp = {fmt_num(val)}.dp")
    lines.extend([
        "    }",
        "",
        "    object Radii {",
    ])
    for key, val in radii.items():
        lines.append(f"        val {safe_kotlin_ident(key)}: Dp = {fmt_num(val)}.dp")
    lines.extend([
        "    }",
        "",
        "    object TouchTargets {",
    ])
    for key, val in touch_targets.items():
        lines.append(f"        val {safe_kotlin_ident(key)}: Dp = {fmt_num(val)}.dp")
    lines.extend([
        "    }",
        "",
        "    object Typography {",
    ])
    for key, spec in typography.items():
        lines.append(
            f"        val {safe_kotlin_ident(key)}: ToneTypeScaleSpec = ToneTypeScaleSpec("
            f"fontSize = {fmt_num(spec['size'])}.sp, "
            f"lineHeight = {fmt_num(spec['line_height'])}.sp, "
            f"fontWeight = {spec['weight']}, "
            f"letterSpacingEm = {fmt_float(spec['tracking_em'])}f)"
        )
    lines.extend([
        "    }",
        "",
        "    object Elevation {",
    ])
    for key, elev in elevation_levels.items():
        lines.append(
            f"        val {safe_kotlin_ident(key)}: ToneElevationLevel = ToneElevationLevel("
            f"lightShadowAlpha = {fmt_float(elev['light_shadow_alpha'])}f, "
            f"darkShadowAlpha = {fmt_float(elev['dark_shadow_alpha'])}f, "
            f"blur = {fmt_num(elev['blur'])}.dp, "
            f"offsetY = {fmt_num(elev['offset_y'])}.dp, "
            f"androidElevation = {fmt_num(elev['android_elevation'])}.dp)"
        )
    lines.extend([
        "    }",
        "",
        "    object Motion {",
    ])
    for key, sp in springs.items():
        lines.append(
            f"        val {safe_kotlin_ident(key)}: ToneSpringPreset = ToneSpringPreset("
            f"dampingRatio = {fmt_float(float(sp['damping_ratio']))}f, "
            f"stiffness = {fmt_float(float(sp['compose_stiffness']))}f, "
            f"settleMs = {int(sp['duration_ms'])})"
        )
    if motion_durations:
        lines.append("")
        lines.append("        object Durations {")
        for key, ms in motion_durations.items():
            lines.append(f"            const val {safe_kotlin_ident(key)}: Int = {ms}")
        lines.append("        }")
    if press_scale:
        lines.append("")
        lines.append("        object PressScale {")
        for key, scale in press_scale.items():
            lines.append(f"            const val {safe_kotlin_ident(key)}: Float = {fmt_float(scale)}f")
        lines.append("        }")
    lines.extend([
        "    }",
        "}",
        "",
    ])
    return "\n".join(lines)


def write_or_check(path: Path, expected: str, check_only: bool) -> bool:
    if check_only:
        if not path.is_file():
            print(f"ERROR: Missing generated token file: {path}", file=sys.stderr)
            return False
        actual = path.read_text(encoding="utf-8")
        if actual != expected:
            diff = "".join(
                difflib.unified_diff(
                    actual.splitlines(keepends=True),
                    expected.splitlines(keepends=True),
                    fromfile=str(path),
                    tofile=f"{path} (expected)",
                    n=2,
                )
            )
            print(f"ERROR: Token drift detected in {path}:\n{diff[:2000]}", file=sys.stderr)
            return False
        return True

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(expected, encoding="utf-8")
    return True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate deterministic Kotlin Jetpack Compose Tone UI v1.3 token file"
    )
    parser.add_argument("--input", type=Path, default=DEFAULT_INPUT)
    parser.add_argument("--out", "--android-out", dest="out", type=Path, default=DEFAULT_OUT)
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify generated ToneTokens.kt matches contracts/tone-tokens.json without modifying disk",
    )
    args = parser.parse_args(argv)

    if not args.input.is_file():
        print(f"ERROR: Token SSOT not found: {args.input}", file=sys.stderr)
        return 1

    data = json.loads(args.input.read_text(encoding="utf-8"))
    kotlin_src = generate_kotlin(data)

    if not write_or_check(args.out, kotlin_src, args.check):
        if args.check:
            print(
                "Run 'python3 scripts/generate-tone-tokens.py' to regenerate contracts/generated/ToneTokens.kt.",
                file=sys.stderr,
            )
        return 1

    action = "verified (in sync)" if args.check else "generated"
    print(f"PASS: Tone UI Kotlin tokens {action} -> {args.out.name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
