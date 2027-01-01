#!/usr/bin/env python3
"""FDBase iOS Engineering Constitution, DAG & TONE-IOS-001..012 + TONE-MOBILE-006..011 Static Gate (stdlib only).

Enforces docs/IOS_CONSTITUTION.md & docs/TONE_UI_MOBILE_SPEC.md:
  1. Byte-for-byte parity between contracts/generated/ToneTokens.swift and
     Sources/ToneUI/Generated/ToneTokens.swift.
  2. Strict compile-time & source-level DAG in Package.swift and Swift imports
     (FDBCore zero SwiftUI/UIKit; ToneUI zero FDBCore/infra; Feature* zero cross-feature
     or infra imports; UITests zero internal module imports; every target declares Swift 6).
  3. All TONE-IOS-001..012 & TONE-MOBILE-006/009/010/011 guardrails across Sources/**,
     App/**, and UITests/** (including multi-line expressions and multiline `\"\"\"` string literals).
  4. Apple PrivacyInfo.xcprivacy (Required Reason APIs CA92.1 / C617.1 / E174.1,
     collected data types UserID / AudioData / CrashData / PerformanceData,
     NSPrivacyTracking = false) and Info.plist (CFBundleURLSchemes = [fdb],
     UIBackgroundModes = [audio], FaceID/Camera/LocalNetwork/Mic usage descriptions,
     ITSAppUsesNonExemptEncryption = false, UILaunchScreen, strict ATS).
"""

from __future__ import annotations

from pathlib import Path
import plistlib
import re
import sys

FEATURE_TARGETS = frozenset({
    "FeatureOnboarding",
    "FeatureHub",
    "FeatureChat",
    "FeatureApprovals",
    "FeatureSpaces",
    "FeatureKB",
    "FeatureTables",
    "FeatureCalendar",
    "FeatureOntology",
    "FeatureBots",
    "FeatureMemory",
    "FeatureSettings",
})

UI_LAYER_TARGETS = FEATURE_TARGETS | frozenset({
    "ToneUI",
    "ToneIR",
    "FDBAppShell",
})

ALL_LOCAL_TARGETS = frozenset({
    "FDBCore",
    "ToneUI",
    "ToneIR",
    "FDBSecurity",
    "FDBNetworking",
    "FDBPersistence",
    "FDBDiagnostics",
    "FDBVoiceCapture",
    "FDBSystemIntegrations",
    "FDBAppShell",
}) | FEATURE_TARGETS

ALLOWED_LOCAL_DEPS: dict[str, frozenset[str]] = {
    "FDBCore": frozenset(),
    "ToneUI": frozenset(),
    "ToneIR": frozenset({"ToneUI", "FDBCore"}),
    "FDBSecurity": frozenset({"FDBCore"}),
    "FDBNetworking": frozenset({"FDBCore", "FDBSecurity"}),
    "FDBPersistence": frozenset({"FDBCore"}),
    "FDBDiagnostics": frozenset({"FDBCore"}),
    "FDBVoiceCapture": frozenset({"FDBCore"}),
    "FDBSystemIntegrations": frozenset({"FDBCore"}),
    "FeatureOnboarding": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FeatureHub": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FeatureChat": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FeatureApprovals": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FeatureSpaces": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FeatureKB": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FeatureTables": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FeatureCalendar": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FeatureOntology": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FeatureBots": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FeatureMemory": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FeatureSettings": frozenset({"FDBCore", "ToneUI", "ToneIR"}),
    "FDBAppShell": ALL_LOCAL_TARGETS - {"FDBAppShell"},
}

IMPORT_RE = re.compile(
    r"^\s*(?:@\w+\s+)*import\s+(?:(?:struct|class|enum|protocol|func|var|let|typealias)\s+)?([A-Za-z_][A-Za-z0-9_]*)"
)

# TONE-IOS-001: Hardcoded color literals outside Generated/ToneTokens.swift (single-line & multi-line)
HARDCODED_COLOR_RE = re.compile(
    r"\bColor\s*\(\s*(?:red:|hue:|white:|\.sRGB|\.displayP3|#)"
    r"|\b(?:UIColor|NSColor)\s*\(\s*(?:red:|white:|displayP3Red:|hue:)"
    r"|\b0x[0-9A-Fa-f]{6}\b"
)

# TONE-IOS-002: System default blue / naked accent color (single-line & multi-line)
SYSTEM_BLUE_RE = re.compile(
    r"\bColor\.blue\b"
    r"|\b(?:UIColor|NSColor)\.systemBlue\b"
    r"|\.(?:tint|foregroundStyle|background|overlay|stroke|fill)\s*\(\s*\.blue\s*\)"
    r"|\bColor\.accentColor\b"
    r"|\.accentColor\s*\("
)

# TONE-IOS-003: Liquid Glass / Material abuse outside ToneChrome.swift
GLASS_ABUSE_RE = re.compile(
    r"\.glassEffect\s*\(|\.(?:ultraThinMaterial|thinMaterial|regularMaterial|thickMaterial)\b|\bUIVisualEffectView\b"
)

# TONE-IOS-004: Infinite idle animation & deprecated non-continuous cornerRadius
REPEAT_FOREVER_RE = re.compile(r"\.repeatForever\s*\(")
LEGACY_CORNER_RADIUS_RE = re.compile(r"\.cornerRadius\s*\(")

# TONE-IOS-005: Font size < 12pt (single-line & multi-line)
SMALL_FONT_RE = re.compile(
    r"\.system\s*\(\s*size:\s*(?:[0-9]|1[01])(?:\.\d+)?\b"
    r"|\bFont\.custom\s*\([^)]*,\s*size:\s*(?:[0-9]|1[01])(?:\.\d+)?\b"
    r"|\.font\s*\(\s*\.caption2\s*\)"
)

# TONE-IOS-006: Production force unwrap / force try / force cast / fatalError
FORCE_UNWRAP_RE = re.compile(r"(?:[A-Za-z0-9_)\]])!(?!=)")
FORCE_CRASH_API_RE = re.compile(r"\btry!|\bas!|\bfatalError\s*\(")

# TONE-IOS-007: Console prints
CONSOLE_PRINT_RE = re.compile(r"(?<![.\w])(?:print|debugPrint|NSLog)\s*\(")

# TONE-IOS-008: UserDefaults storing credentials/secrets (ignores Apple SDK `forKey:` argument label)
USER_DEFAULTS_SECRET_RE = re.compile(
    r"UserDefaults[\s\S]{0,160}?(?:token|secret|password|cookie|session|credential|(?<!for)key|pin)",
    re.IGNORECASE,
)

# TONE-IOS-009: Raw system error leakage in Features / ToneUI
RAW_ERROR_LEAK_RE = re.compile(r"\.localizedDescription\b|String\s*\(\s*describing:\s*(?:err|error)\b")

# TONE-IOS-011: Un-audited concurrency escape hatches
UNSAFE_CONCURRENCY_RE = re.compile(r"@unchecked\s+Sendable\b|nonisolated\s*\(\s*unsafe\s*\)|\bTask\.detached\b")

# TONE-IOS-012: L0 technical jargon & 3-segment dot chains in Feature UI strings
L0_JARGON_RE = re.compile(
    r"\b(?:localhost|127\.0\.0\.1|SPKI|JWKS|PKCE|PG17|goroutines|Acme|Lorem\s+ipsum)\b"
    r"|HTTP\s*[45][0-9xX]{2}"
)
THREE_SEGMENT_DOT_CHAIN_RE = re.compile(r"[^\n·]+·[^\n·]+·[^\n·]+")

# TONE-IOS-013: Bare URLSession.shared bypasses TLS SPKI Pinning
BARE_URL_SESSION_SHARED_RE = re.compile(r"\bURLSession\.shared\b")

# TONE-MOBILE-006: Undersized interactive touch target (< 44x44pt) directly attached to `.onTapGesture`
UNDERSIZED_TAP_TARGET_RE = re.compile(
    r"\.frame\s*\(\s*(?:width|maxWidth)\s*:\s*(?:[123]?\d|4[0-3])(?:\.\d+)?\s*,\s*(?:height|maxHeight)\s*:\s*(?:[123]?\d|4[0-3])(?:\.\d+)?\s*\)\s*\.onTapGesture\b"
)

# TONE-MOBILE-009: AI-cliche 3pt/4pt colored left accent bars & direct nested ToneCard-in-ToneCard
LEFT_ACCENT_STRIPE_RE = re.compile(
    r"\.overlay\s*\(\s*alignment\s*:\s*\.leading\s*\)\s*\{[\s\S]{0,120}?Rectangle\s*\(\s*\)[\s\S]{0,80}?\.frame\s*\(\s*width\s*:\s*[234](?:\.0)?\s*\)"
)
DIRECT_NESTED_TONECARD_RE = re.compile(
    r"\bToneCard(?:\s*\([^)]*\))?\s*\{\s*(?:(?:VStack|HStack)(?:\s*\([^)]*\))?\s*\{\s*)?ToneCard\b"
)

# TONE-MOBILE-010: Timer/clock formatting in UI without monospaced digits
CLOCK_FORMAT_RE = re.compile(r"%02d:%02d")

# TONE-MOBILE-011: Icon-only raw SwiftUI Button missing `.accessibilityLabel`
ICON_ONLY_BUTTON_RE = re.compile(
    r"\bButton(?:\s*\([^)]*\))?\s*\{[^{}]*\}\s*label\s*:\s*\{\s*Image\s*\(\s*systemName:[^}]+\}\s*(?!\s*\.(?:buttonStyle\([^)]*\)\s*\.)?accessibilityLabel\b)"
)


def strip_comments_and_strings(source: str) -> list[str]:
    '''Return per-line Swift code with comments and string literals (standard, multiline,
    and Swift raw strings `#+"..."#+` / `#+"""..."""#+`) blanked out so regex rules avoid
    false positives or quote misalignment.'''
    out: list[str] = []
    i = 0
    n = len(source)
    block_depth = 0

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""

        if block_depth > 0:
            if ch == "/" and nxt == "*":
                block_depth += 1
                out.append("  ")
                i += 2
            elif ch == "*" and nxt == "/":
                block_depth -= 1
                out.append("  ")
                i += 2
            elif ch == "\n":
                out.append("\n")
                i += 1
            else:
                out.append(" ")
                i += 1
            continue

        if ch == "/" and nxt == "/":
            while i < n and source[i] != "\n":
                out.append(" ")
                i += 1
            continue

        if ch == "/" and nxt == "*":
            block_depth = 1
            out.append("  ")
            i += 2
            continue

        if ch == "#" or ch == '"':
            hash_count = 0
            j = i
            while j < n and source[j] == "#":
                hash_count += 1
                j += 1
            if j < n and source[j] == '"':
                is_multiline = source[j : j + 3] == '"""'
                delim_len = 3 if is_multiline else 1
                out.append(" " * hash_count + '"')
                i = j + delim_len
                while i < n:
                    if source[i] == "\\":
                        esc_end = i + 1
                        esc_hashes = 0
                        while esc_end < n and esc_hashes < hash_count and source[esc_end] == "#":
                            esc_hashes += 1
                            esc_end += 1
                        if esc_hashes == hash_count and esc_end < n:
                            out.append(" " * (esc_end - i + 1))
                            i = esc_end + 1
                            continue
                    if is_multiline:
                        if source[i : i + 3] == '"""' and source[i + 3 : i + 3 + hash_count] == "#" * hash_count:
                            out.append('"' + " " * hash_count)
                            i += 3 + hash_count
                            break
                    else:
                        if source[i] == '"' and source[i + 1 : i + 1 + hash_count] == "#" * hash_count:
                            out.append('"' + " " * hash_count)
                            i += 1 + hash_count
                            break
                    out.append("\n" if source[i] == "\n" else " ")
                    i += 1
                continue

        out.append(ch)
        i += 1

    return "".join(out).splitlines()


def extract_all_string_literals(source: str) -> list[tuple[int, str]]:
    '''Extract `(start_lineno, payload)` for every Swift string literal in `source`,
    supporting single-line `"..."`, multiline `"""..."""`, and raw `#+"..."#+` / `#+"""..."""#+`.'''
    literals: list[tuple[int, str]] = []
    i = 0
    n = len(source)
    lineno = 1
    block_depth = 0

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""

        if block_depth > 0:
            if ch == "/" and nxt == "*":
                block_depth += 1
                i += 2
            elif ch == "*" and nxt == "/":
                block_depth -= 1
                i += 2
            else:
                if ch == "\n":
                    lineno += 1
                i += 1
            continue

        if ch == "/" and nxt == "/":
            while i < n and source[i] != "\n":
                i += 1
            continue

        if ch == "/" and nxt == "*":
            block_depth = 1
            i += 2
            continue

        if ch == "#" or ch == '"':
            hash_count = 0
            j = i
            while j < n and source[j] == "#":
                hash_count += 1
                j += 1
            if j < n and source[j] == '"':
                is_multiline = source[j : j + 3] == '"""'
                delim_len = 3 if is_multiline else 1
                start_line = lineno
                i = j + delim_len
                buf: list[str] = []
                while i < n:
                    if source[i] == "\\":
                        esc_end = i + 1
                        esc_hashes = 0
                        while esc_end < n and esc_hashes < hash_count and source[esc_end] == "#":
                            esc_hashes += 1
                            esc_end += 1
                        if esc_hashes == hash_count and esc_end < n:
                            chunk = source[i : esc_end + 1]
                            lineno += chunk.count("\n")
                            buf.append(chunk)
                            i = esc_end + 1
                            continue
                    if is_multiline:
                        if source[i : i + 3] == '"""' and source[i + 3 : i + 3 + hash_count] == "#" * hash_count:
                            literals.append((start_line, "".join(buf)))
                            i += 3 + hash_count
                            break
                    else:
                        if source[i] == '"' and source[i + 1 : i + 1 + hash_count] == "#" * hash_count:
                            literals.append((start_line, "".join(buf)))
                            i += 1 + hash_count
                            break
                    if source[i] == "\n":
                        lineno += 1
                    buf.append(source[i])
                    i += 1
                continue

        if ch == "\n":
            lineno += 1
        i += 1

    return literals


def check_tone_tokens_parity(repo_root: Path, errors: list[str]) -> None:
    ssot = repo_root / "contracts" / "generated" / "ToneTokens.swift"
    target = repo_root / "Sources" / "ToneUI" / "Generated" / "ToneTokens.swift"
    if not ssot.is_file():
        errors.append("Missing SSOT generated token file: contracts/generated/ToneTokens.swift")
        return
    if not target.is_file():
        errors.append("Missing ToneUI generated token file: Sources/ToneUI/Generated/ToneTokens.swift")
        return
    if ssot.read_bytes() != target.read_bytes():
        errors.append(
            "TONE-IOS-001/drift: Sources/ToneUI/Generated/ToneTokens.swift differs from "
            "contracts/generated/ToneTokens.swift"
        )
    else:
        print("PASS: ToneTokens.swift byte-for-byte parity verified")


def check_package_manifest_dag(repo_root: Path, errors: list[str]) -> None:
    pkg_path = repo_root / "Package.swift"
    if not pkg_path.is_file():
        errors.append("Missing Package.swift")
        return

    text = pkg_path.read_text(encoding="utf-8")
    first_line = text.splitlines()[0].strip() if text.splitlines() else ""
    if not re.match(r"^//\s*swift-tools-version:\s*6\.\d+", first_line):
        errors.append(f"Package.swift must declare swift-tools-version: 6.0+ (got: {first_line!r})")

    if ".swiftLanguageMode(.v6)" not in text:
        errors.append("Package.swift must enable .swiftLanguageMode(.v6) on targets")

    found_targets: dict[str, set[str]] = {}
    for match in re.finditer(r"\.(target|testTarget)\s*\(", text):
        kind = match.group(1)
        start = match.end()
        depth = 1
        idx = start
        while idx < len(text) and depth > 0:
            if text[idx] == "(":
                depth += 1
            elif text[idx] == ")":
                depth -= 1
            idx += 1
        body = text[start : idx - 1]
        name_m = re.search(r'name\s*:\s*"([^"]+)"', body)
        if not name_m:
            continue
        tname = name_m.group(1)
        if "swiftSettings" not in body:
            errors.append(f"Package.swift target '{tname}' missing swiftSettings (.swiftLanguageMode(.v6))")
        if kind == "testTarget":
            continue

        deps: set[str] = set()
        deps_m = re.search(r"dependencies\s*:\s*\[([^\]]*)\]", body, re.DOTALL)
        if deps_m:
            deps.update(re.findall(r'"([^"]+)"', deps_m.group(1)))
        found_targets[tname] = deps

    missing_targets = sorted(ALL_LOCAL_TARGETS - set(found_targets.keys()))
    if missing_targets:
        errors.append("Package.swift missing required DAG target(s): " + ", ".join(missing_targets))

    for tname, declared_deps in sorted(found_targets.items()):
        allowed = ALLOWED_LOCAL_DEPS.get(tname)
        if allowed is None:
            continue
        local_deps = declared_deps & ALL_LOCAL_TARGETS
        disallowed = sorted(local_deps - allowed)
        if disallowed:
            errors.append(
                f"TONE-IOS-010 DAG violation in Package.swift: target '{tname}' "
                f"must not depend on {', '.join(disallowed)}"
            )

    if not any("Package.swift" in e for e in errors):
        print(f"PASS: Package.swift Swift 6 & DAG verified ({len(found_targets)} library targets)")


def _line_number_at_offset(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def check_swift_sources(repo_root: Path, errors: list[str]) -> None:
    scan_roots = [repo_root / "Sources", repo_root / "App", repo_root / "Extensions", repo_root / "UITests"]
    swift_files: list[Path] = []
    for root in scan_roots:
        if root.is_dir():
            swift_files.extend(sorted(root.rglob("*.swift")))

    for path in swift_files:
        rel = path.relative_to(repo_root).as_posix()
        raw_text = path.read_text(encoding="utf-8")
        raw_lines = raw_text.splitlines()
        code_lines = strip_comments_and_strings(raw_text)
        code_blob = "\n".join(code_lines)

        is_uitest = rel.startswith("UITests/")
        is_generated_tokens = rel == "Sources/ToneUI/Generated/ToneTokens.swift"
        is_tone_chrome = rel == "Sources/ToneUI/Surface/ToneChrome.swift"
        is_human_error = rel == "Sources/FDBCore/Errors/HumanError.swift"
        is_skeleton = path.name.startswith("ToneSkeleton")

        target_name: str | None = None
        rel_parts = path.relative_to(repo_root).parts
        if len(rel_parts) >= 2 and rel_parts[0] == "Sources":
            target_name = rel_parts[1]

        # 1. Import & DAG checks
        for lineno, code_line in enumerate(code_lines, 1):
            m = IMPORT_RE.match(code_line)
            if not m:
                continue
            imported = m.group(1)
            if is_uitest:
                if imported in ALL_LOCAL_TARGETS:
                    errors.append(f"DAG violation: {rel}:{lineno} UITests must interact via XCUIApplication, not import '{imported}'")
            elif target_name == "FDBCore":
                if imported in {"SwiftUI", "UIKit"}:
                    errors.append(f"DAG violation: {rel}:{lineno} FDBCore must not import {imported}")
                if imported in ALL_LOCAL_TARGETS and imported != "FDBCore":
                    errors.append(f"DAG violation: {rel}:{lineno} FDBCore must not import {imported}")
            elif target_name == "ToneUI":
                if imported in ALL_LOCAL_TARGETS and imported != "ToneUI":
                    errors.append(f"DAG violation: {rel}:{lineno} ToneUI must not import {imported}")
            elif target_name in ALLOWED_LOCAL_DEPS:
                allowed = ALLOWED_LOCAL_DEPS[target_name] | {target_name}
                if imported in ALL_LOCAL_TARGETS and imported not in allowed:
                    errors.append(
                        f"TONE-IOS-010 DAG violation: {rel}:{lineno} target '{target_name}' "
                        f"must not import '{imported}'"
                    )

        # 2. Whole-file multi-line expression checks (catches split-line Color/Font/Blue/UserDefaults/Mobile rules)
        if not is_generated_tokens:
            for m in HARDCODED_COLOR_RE.finditer(code_blob):
                ln = _line_number_at_offset(code_blob, m.start())
                errors.append(f"TONE-IOS-001 hardcoded color in {rel}:{ln}")

        for m in SYSTEM_BLUE_RE.finditer(code_blob):
            ln = _line_number_at_offset(code_blob, m.start())
            errors.append(f"TONE-IOS-002 system blue/accentColor in {rel}:{ln}")

        if not is_tone_chrome:
            for m in GLASS_ABUSE_RE.finditer(code_blob):
                ln = _line_number_at_offset(code_blob, m.start())
                errors.append(f"TONE-IOS-003 glass/material abuse outside ToneChrome.swift in {rel}:{ln}")

        for m in SMALL_FONT_RE.finditer(code_blob):
            ln = _line_number_at_offset(code_blob, m.start())
            errors.append(f"TONE-IOS-005 font size < 12pt in {rel}:{ln}")

        if not is_uitest:
            for m in USER_DEFAULTS_SECRET_RE.finditer(raw_text):
                ln = _line_number_at_offset(raw_text, m.start())
                errors.append(f"TONE-IOS-008 UserDefaults secret storage in {rel}:{ln}")

            for m in BARE_URL_SESSION_SHARED_RE.finditer(code_blob):
                ln = _line_number_at_offset(code_blob, m.start())
                errors.append(f"TONE-IOS-013 bare URLSession.shared bypasses TLS SPKI Pinning in {rel}:{ln}")

        is_ui_target = (target_name in UI_LAYER_TARGETS) or rel.startswith("App/") or rel.startswith("Extensions/")

        if is_ui_target and not is_generated_tokens:
            for m in UNDERSIZED_TAP_TARGET_RE.finditer(code_blob):
                ln = _line_number_at_offset(code_blob, m.start())
                errors.append(f"TONE-MOBILE-006 undersized <44pt tap target in {rel}:{ln}")

            for m in LEFT_ACCENT_STRIPE_RE.finditer(code_blob):
                ln = _line_number_at_offset(code_blob, m.start())
                errors.append(f"TONE-MOBILE-009 3pt/4pt left accent stripe in {rel}:{ln}")

            for m in DIRECT_NESTED_TONECARD_RE.finditer(code_blob):
                ln = _line_number_at_offset(code_blob, m.start())
                errors.append(f"TONE-MOBILE-009 direct nested ToneCard inside ToneCard in {rel}:{ln}")

            if ": View" in code_blob and CLOCK_FORMAT_RE.search(raw_text) and "monospacedDigit" not in raw_text:
                errors.append(f"TONE-MOBILE-010 timer/clock formatting missing monospacedDigit in {rel}")

            for m in ICON_ONLY_BUTTON_RE.finditer(code_blob):
                tail = code_blob[m.end() : m.end() + 220]
                if ".accessibilityLabel" not in tail:
                    ln = _line_number_at_offset(code_blob, m.start())
                    errors.append(f"TONE-MOBILE-011 icon-only Button missing .accessibilityLabel in {rel}:{ln}")

        # 3. Line-level production safety & concurrency checks
        for lineno, (raw_line, code_line) in enumerate(zip(raw_lines, code_lines), 1):
            prev_raw = raw_lines[lineno - 2] if lineno >= 2 else ""

            if REPEAT_FOREVER_RE.search(code_line) and not (is_skeleton and "reduceMotion" in raw_text):
                errors.append(f"TONE-IOS-004 repeatForever idle animation in {rel}:{lineno}")

            if LEGACY_CORNER_RADIUS_RE.search(code_line):
                errors.append(f"TONE-IOS-004 deprecated .cornerRadius( in {rel}:{lineno} (use .clipShape(.rect(..., style: .continuous)))")

            if CONSOLE_PRINT_RE.search(code_line):
                errors.append(f"TONE-IOS-007 console print/NSLog in {rel}:{lineno}")

            if is_uitest:
                continue

            if FORCE_CRASH_API_RE.search(code_line) or FORCE_UNWRAP_RE.search(code_line):
                errors.append(f"TONE-IOS-006 force unwrap/try!/as!/fatalError in {rel}:{lineno}")

            if is_ui_target and not is_human_error:
                if RAW_ERROR_LEAK_RE.search(code_line):
                    errors.append(f"TONE-IOS-009 raw error leakage in {rel}:{lineno}")

            if UNSAFE_CONCURRENCY_RE.search(code_line):
                has_audit = "safety-audit:" in raw_line or "safety-audit:" in prev_raw
                if not has_audit:
                    errors.append(f"TONE-IOS-011 un-audited concurrency escape hatch in {rel}:{lineno}")

        # 4. Multi-line & single-line string literal L0 jargon / 3-segment dot chain scan
        if is_ui_target and not is_generated_tokens and not is_uitest:
            for lit_lineno, literal in extract_all_string_literals(raw_text):
                raw_line = raw_lines[lit_lineno - 1] if 1 <= lit_lineno <= len(raw_lines) else ""
                prev_raw = raw_lines[lit_lineno - 2] if lit_lineno >= 2 and lit_lineno - 2 < len(raw_lines) else ""
                if "l2-diagnostic" in raw_line or "l2-diagnostic" in prev_raw:
                    continue
                if L0_JARGON_RE.search(literal) or THREE_SEGMENT_DOT_CHAIN_RE.search(literal):
                    errors.append(f"TONE-IOS-012 L0 jargon or 3-segment dot chain in {rel}:{lit_lineno}: {literal!r}")

    print(
        f"PASS: scanned {len(swift_files)} Swift file(s) across Sources/, App/, Extensions/, and UITests/ "
        "for DAG, TONE-IOS-001..013 & TONE-MOBILE-006..011"
    )


def check_release_hardening(repo_root: Path, errors: list[str]) -> None:
    fixture_path = repo_root / "Sources" / "FDBAppShell" / "HermeticUITestFixture.swift"
    if fixture_path.is_file():
        lines = [line.strip() for line in fixture_path.read_text(encoding="utf-8").splitlines() if line.strip()]
        if not lines or lines[0] != "#if DEBUG" or lines[-1] != "#endif":
            errors.append(
                "Release hardening: Sources/FDBAppShell/HermeticUITestFixture.swift must be wrapped in `#if DEBUG` ... `#endif`"
            )
    app_entry = repo_root / "App" / "FDBaseApp.swift"
    if app_entry.is_file():
        text = app_entry.read_text(encoding="utf-8")
        debug_depth = 0
        for lineno, line in enumerate(text.splitlines(), 1):
            stripped = line.strip()
            if stripped.startswith("#if ") and "DEBUG" in stripped:
                debug_depth += 1
            elif stripped.startswith("#else") or stripped.startswith("#elseif"):
                if debug_depth > 0:
                    debug_depth -= 1
            elif stripped.startswith("#endif"):
                if debug_depth > 0:
                    debug_depth -= 1
            elif ("isHermeticUITestLaunch" in stripped or "sharedHermeticUITest" in stripped) and debug_depth == 0:
                errors.append(
                    f"Release hardening: App/FDBaseApp.swift:{lineno} references hermetic UI test flag outside `#if DEBUG`"
                )
    if not any("Release hardening:" in e for e in errors):
        print("PASS: Release hardening verified (HermeticUITestFixture & --uitest-hermetic strictly #if DEBUG)")


def check_app_manifests(repo_root: Path, errors: list[str]) -> None:
    info_path = repo_root / "App" / "Resources" / "Info.plist"
    if not info_path.is_file():
        errors.append("Missing App/Resources/Info.plist")
    else:
        try:
            with info_path.open("rb") as fp:
                info = plistlib.load(fp)
        except Exception as exc:
            errors.append(f"Invalid Info.plist: {exc}")
            info = {}

        url_types = info.get("CFBundleURLTypes", [])
        schemes: set[str] = set()
        if isinstance(url_types, list):
            for entry in url_types:
                if isinstance(entry, dict):
                    for scheme in entry.get("CFBundleURLSchemes", []):
                        if isinstance(scheme, str):
                            schemes.add(scheme)
        if "fdb" not in schemes:
            errors.append("Info.plist must register CFBundleURLSchemes containing 'fdb'")

        ats = info.get("NSAppTransportSecurity", {})
        if not isinstance(ats, dict):
            errors.append("Info.plist must declare NSAppTransportSecurity dictionary")
        else:
            if ats.get("NSAllowsLocalNetworking") is not True:
                errors.append("Info.plist NSAppTransportSecurity.NSAllowsLocalNetworking must be true")
            if "NSAllowsArbitraryLoads" in ats:
                errors.append("Info.plist MUST NOT declare NSAllowsArbitraryLoads")

        bg_modes = info.get("UIBackgroundModes", [])
        if not isinstance(bg_modes, list) or "audio" not in bg_modes:
            errors.append("Info.plist UIBackgroundModes must contain 'audio' for anti-interruption VoiceCapture")

        if info.get("ITSAppUsesNonExemptEncryption") is not False:
            errors.append("Info.plist must declare ITSAppUsesNonExemptEncryption = false")

        for usage_key in (
            "NSMicrophoneUsageDescription",
            "NSFaceIDUsageDescription",
            "NSCameraUsageDescription",
            "NSLocalNetworkUsageDescription",
            "NSSpeechRecognitionUsageDescription",
        ):
            val = info.get(usage_key)
            if not isinstance(val, str) or not val.strip():
                errors.append(f"Info.plist missing non-empty {usage_key}")

        launch_screen = info.get("UILaunchScreen")
        if not isinstance(launch_screen, dict) or not launch_screen.get("UIColorName"):
            errors.append("Info.plist UILaunchScreen must configure UIColorName (Zero-FOUC LaunchBackground)")

    privacy_path = repo_root / "App" / "Resources" / "PrivacyInfo.xcprivacy"
    if not privacy_path.is_file():
        errors.append("Missing App/Resources/PrivacyInfo.xcprivacy")
    else:
        try:
            with privacy_path.open("rb") as fp:
                privacy = plistlib.load(fp)
        except Exception as exc:
            errors.append(f"Invalid PrivacyInfo.xcprivacy: {exc}")
            privacy = {}

        if privacy.get("NSPrivacyTracking") is not False:
            errors.append("PrivacyInfo.xcprivacy must set NSPrivacyTracking = false")

        required_apis = {
            "NSPrivacyAccessedAPICategoryUserDefaults": "CA92.1",
            "NSPrivacyAccessedAPICategoryFileTimestamp": "C617.1",
            "NSPrivacyAccessedAPICategoryDiskSpace": "E174.1",
        }
        declared: dict[str, set[str]] = {}
        for item in privacy.get("NSPrivacyAccessedAPITypes", []):
            if isinstance(item, dict):
                api_type = item.get("NSPrivacyAccessedAPIType")
                reasons = item.get("NSPrivacyAccessedAPITypeReasons", [])
                if isinstance(api_type, str) and isinstance(reasons, list):
                    declared[api_type] = {r for r in reasons if isinstance(r, str)}
        for category, reason in required_apis.items():
            if reason not in declared.get(category, set()):
                errors.append(
                    f"PrivacyInfo.xcprivacy missing Required Reason API {category} ({reason})"
                )

        required_data_types = {
            "NSPrivacyCollectedDataTypeUserID",
            "NSPrivacyCollectedDataTypeAudioData",
            "NSPrivacyCollectedDataTypeCrashData",
            "NSPrivacyCollectedDataTypePerformanceData",
        }
        declared_data_types: set[str] = set()
        for entry in privacy.get("NSPrivacyCollectedDataTypes", []):
            if isinstance(entry, dict):
                dtype = entry.get("NSPrivacyCollectedDataType")
                if isinstance(dtype, str):
                    declared_data_types.add(dtype)
        missing_dtypes = sorted(required_data_types - declared_data_types)
        if missing_dtypes:
            errors.append(
                "PrivacyInfo.xcprivacy missing collected data type declaration(s): "
                + ", ".join(missing_dtypes)
            )

    if not any("Info.plist" in e or "PrivacyInfo.xcprivacy" in e for e in errors):
        print("PASS: Info.plist (fdb://, background audio, usage keys, LaunchBackground, strict ATS) and PrivacyInfo.xcprivacy verified")


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    errors: list[str] = []

    check_tone_tokens_parity(repo_root, errors)
    check_package_manifest_dag(repo_root, errors)
    check_swift_sources(repo_root, errors)
    check_release_hardening(repo_root, errors)
    check_app_manifests(repo_root, errors)

    if errors:
        print("\nFAILED iOS constitution checks:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print("\nALL iOS constitution, DAG, token parity & manifest gates PASSED.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
