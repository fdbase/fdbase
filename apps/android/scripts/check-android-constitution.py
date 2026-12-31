#!/usr/bin/env python3
"""FDBase Android Engineering Constitution & HCI v2.0 Static Gate (stdlib only).

Enforces docs/ANDROID_CONSTITUTION.md & docs/TONE_UI_MOBILE_SPEC.md across
production Kotlin sources (`src/main/**/*.kt`):
  1. HCI v2.0 L0 Copy Hygiene (TONE-ANDROID-011):
     - Scans `feature/**/src/main/**/*.kt` string literals (single-line & triple-quoted)
       for forbidden L0 technical jargon (`localhost`, `127.0.0.1`, `SPKI`, `JWKS`,
       `PKCE`, `PG17`, `goroutines`, `Acme`, `Lorem ipsum`, `HTTP 4xx/5xx`).
     - Forbids 3+ segment middle-dot chains (`A · B · C`) in `feature/**/src/main/**/*.kt`
       UI strings (use `l2-diagnostic` comment opt-out only for collapsible L2 drawers).
  2. HCI v2.0 Zero Raw Error Passthrough (TONE-ANDROID-008):
     - Scans `feature/**/src/main/**/*.kt`, `app/src/main/**/*.kt`, `core/tone/src/main/**/*.kt`,
       and `core/toneir/src/main/**/*.kt` for `.localizedMessage`, `.stackTraceToString()`,
       and caught throwable `<param>.message` direct passthrough to UI.
  3. Tone UI & Production Safety Guardrails (TONE-ANDROID-001..006, 009, 012, 013, 014):
     - Zero hardcoded colors outside ToneTokens.kt, zero Material 3 bleed,
       zero `< 12.sp` font literals, zero `!!` in `src/main`, zero `GlobalScope`/`runBlocking`,
       zero raw `android.util.Log`/`println`, zero idle `rememberInfiniteTransition`
       outside ToneFeedback.kt, zero cross-feature imports,
       zero hardcoded non-zero Space/Radius `.dp` literals (`padding`, `PaddingValues`,
       `spacedBy`, `RoundedCornerShape`, `ToneSquircleShape`, etc.), and
       zero `softWrap = false` or `TextOverflow.Clip` anti-overflow violations in UI code.
"""

from __future__ import annotations

from pathlib import Path
import re
import sys

# TONE-ANDROID-001: Hardcoded colors outside ToneTokens.kt
HEX_COLOR_RE = re.compile(r"\bColor\s*\(\s*0x[0-9A-Fa-f]{6,8}")
NAMED_COLOR_RE = re.compile(
    r"\bColor\.(?:Red|Blue|Gray|DarkGray|LightGray|Black|White|Green|Yellow|Cyan|Magenta)\b"
)
PARSE_COLOR_RE = re.compile(r"\bparseColor\s*\(")

# TONE-ANDROID-002: Material 3 bleed
MATERIAL3_RE = re.compile(
    r"androidx\.compose\.material3|MaterialTheme\.colorScheme|dynamicLightColorScheme|dynamicDarkColorScheme"
)

# TONE-ANDROID-003: Font size < 12.sp
SP_LITERAL_RE = re.compile(r"(?<![A-Za-z0-9_.])(\d+(?:\.\d+)?)\.sp\b")

# TONE-ANDROID-005: Uncontrolled coroutines
UNCONTROLLED_COROUTINE_RE = re.compile(r"\b(?:GlobalScope|runBlocking)\b")

# TONE-ANDROID-006: Raw logging
RAW_LOG_RE = re.compile(r"^\s*import\s+android\.util\.Log\b|\bandroid\.util\.Log\b|\bLog\.[dviwe]\s*\(|\bprintln\s*\(")

# TONE-ANDROID-008: Raw Throwable.message / localizedMessage / stackTraceToString passthrough
LOCALIZED_MSG_RE = re.compile(r"\.localizedMessage\b")
STACK_TRACE_RE = re.compile(r"\.stackTraceToString\s*\(")
CATCH_PARAM_RE = re.compile(r"\bcatch\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*:")
ON_FAILURE_PARAM_RE = re.compile(r"\.onFailure\s*\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*->")
DIRECT_THROWABLE_MSG_RE = re.compile(r"\b(?:Throwable|Exception|RuntimeException|IOException)\b[^\n]*\.message\b")

# TONE-ANDROID-009: Idle infinite animation outside ToneFeedback.kt
INFINITE_TRANSITION_RE = re.compile(r"\brememberInfiniteTransition\s*\(")

# TONE-ANDROID-011: L0 technical jargon & 3-segment dot chains in feature UI strings
L0_JARGON_RE = re.compile(
    r"\b(?:localhost|127\.0\.0\.1|SPKI|JWKS|PKCE|PG17|goroutines|Acme|Lorem\s+ipsum)\b"
    r"|HTTP\s*[45][0-9xX]{2}"
)
THREE_SEGMENT_DOT_CHAIN_RE = re.compile(r"[^\n·]+·[^\n·]+·[^\n·]+")

# TONE-ANDROID-013: Hardcoded Space / Radius `.dp` literals (must use ToneTheme.spacing / ToneTheme.shapes)
SPACE_RADIUS_CALL_RE = re.compile(
    r"\b(PaddingValues|padding|spacedBy|RoundedCornerShape|AbsoluteRoundedCornerShape|CutCornerShape|ToneSquircleShape|cornerRadius)\s*\("
)
DP_LITERAL_RE = re.compile(r"(?<![A-Za-z0-9_.])(\d+(?:\.\d+)?)\.dp\b")

# TONE-ANDROID-014: Anti-overflow check (forbid softWrap = false and TextOverflow.Clip in UI)
SOFT_WRAP_FALSE_RE = re.compile(r"\bsoftWrap\s*=\s*false\b")
TEXT_OVERFLOW_CLIP_RE = re.compile(r"\bTextOverflow\.Clip\b")


def strip_kotlin_comments_and_strings(source: str) -> list[str]:
    """Return per-line Kotlin code with comments and string literals blanked out."""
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

        if ch == '"':
            if source[i : i + 3] == '"""':
                out.append('"""')
                i += 3
                while i < n:
                    if source[i : i + 3] == '"""':
                        out.append('"""')
                        i += 3
                        break
                    out.append("\n" if source[i] == "\n" else " ")
                    i += 1
                continue
            out.append('"')
            i += 1
            while i < n:
                if source[i] == "\\" and i + 1 < n:
                    out.append("  ")
                    i += 2
                    continue
                if source[i] == '"':
                    out.append('"')
                    i += 1
                    break
                out.append("\n" if source[i] == "\n" else " ")
                i += 1
            continue

        if ch == "'":
            out.append("'")
            i += 1
            while i < n:
                if source[i] == "\\" and i + 1 < n:
                    out.append("  ")
                    i += 2
                    continue
                if source[i] == "'":
                    out.append("'")
                    i += 1
                    break
                out.append("\n" if source[i] == "\n" else " ")
                i += 1
            continue

        out.append(ch)
        i += 1

    return "".join(out).splitlines()


def extract_kotlin_string_literals(source: str) -> list[tuple[int, str]]:
    """Extract `(start_lineno, content)` for every Kotlin string literal (single & triple-quoted)."""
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

        if ch == '"':
            start_line = lineno
            if source[i : i + 3] == '"""':
                i += 3
                buf: list[str] = []
                while i < n:
                    if source[i : i + 3] == '"""':
                        literals.append((start_line, "".join(buf)))
                        i += 3
                        break
                    if source[i] == "\n":
                        lineno += 1
                    buf.append(source[i])
                    i += 1
                continue
            i += 1
            buf = []
            while i < n:
                if source[i] == "\\" and i + 1 < n:
                    buf.append(source[i : i + 2])
                    i += 2
                    continue
                if source[i] == '"':
                    literals.append((start_line, "".join(buf)))
                    i += 1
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


PRODUCTION_SOURCE_SETS = ("/src/main/", "/src/foss/", "/src/play/")


def collect_main_kotlin_files(repo_root: Path) -> list[Path]:
    files: list[Path] = []
    for root_name in ("app", "core", "feature"):
        base = repo_root / root_name
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*.kt")):
            rel = path.relative_to(repo_root).as_posix()
            if "/build/" in rel or not any(src_set in rel for src_set in PRODUCTION_SOURCE_SETS):
                continue
            files.append(path)
    return files


def check_kotlin_sources(repo_root: Path, errors: list[str]) -> None:
    kt_files = collect_main_kotlin_files(repo_root)
    if not kt_files:
        errors.append("No production Kotlin files found under app/, core/, or feature/")
        return

    feature_count = 0
    for path in kt_files:
        rel = path.relative_to(repo_root).as_posix()
        raw_text = path.read_text(encoding="utf-8")
        raw_lines = raw_text.splitlines()
        code_lines = strip_kotlin_comments_and_strings(raw_text)

        is_feature = rel.startswith("feature/")
        is_ui_layer = (
            is_feature
            or rel.startswith("app/")
            or rel.startswith("core/tone/")
            or rel.startswith("core/toneir/")
        )
        is_tone_tokens = path.name == "ToneTokens.kt"
        is_tone_geometry_prim = path.name in {"ToneTokens.kt", "ToneSpacing.kt", "ToneShapes.kt"}
        is_tone_feedback = rel == "core/tone/src/main/kotlin/com/fdbase/mobile/core/tone/ToneFeedback.kt"

        own_feature: str | None = None
        if is_feature:
            feature_count += 1
            parts = path.relative_to(repo_root).parts
            if len(parts) >= 2:
                own_feature = parts[1]

        caught_throwables: set[str] = set()

        for lineno, (raw_line, code_line) in enumerate(zip(raw_lines, code_lines), 1):
            prev_raw = raw_lines[lineno - 2] if lineno >= 2 else ""
            is_l2_opt_out = "l2-diagnostic" in raw_line or "l2-diagnostic" in prev_raw

            # Cross-feature import isolation (TONE-ANDROID-012)
            if own_feature is not None:
                stripped = code_line.strip()
                if stripped.startswith("import com.fdbase.mobile.feature.") and not stripped.startswith(
                    f"import com.fdbase.mobile.feature.{own_feature}."
                ):
                    errors.append(
                        f"TONE-ANDROID-012 cross-feature import in {rel}:{lineno} -> {stripped}"
                    )

            # TONE-ANDROID-001: Hardcoded colors
            if not is_tone_tokens:
                if (
                    HEX_COLOR_RE.search(code_line)
                    or NAMED_COLOR_RE.search(code_line)
                    or PARSE_COLOR_RE.search(code_line)
                ):
                    errors.append(f"TONE-ANDROID-001 hardcoded color in {rel}:{lineno}")

            # TONE-ANDROID-002: Material 3 bleed
            if MATERIAL3_RE.search(code_line):
                errors.append(f"TONE-ANDROID-002 Material 3 bleed in {rel}:{lineno}")

            # TONE-ANDROID-003: < 12.sp
            for m in SP_LITERAL_RE.finditer(code_line):
                try:
                    if float(m.group(1)) < 12.0:
                        errors.append(
                            f"TONE-ANDROID-003 font size {m.group(0)} (< 12.sp) in {rel}:{lineno}"
                        )
                except ValueError:
                    pass

            # TONE-ANDROID-004: Non-null assertion operator
            if "!!" in code_line:
                errors.append(f"TONE-ANDROID-004 non-null assertion (!!) in {rel}:{lineno}")

            # TONE-ANDROID-005: GlobalScope / runBlocking
            if UNCONTROLLED_COROUTINE_RE.search(code_line):
                errors.append(f"TONE-ANDROID-005 uncontrolled coroutine in {rel}:{lineno}")

            # TONE-ANDROID-006: Raw logging
            if RAW_LOG_RE.search(code_line):
                errors.append(f"TONE-ANDROID-006 raw android.util.Log or println in {rel}:{lineno}")

            # TONE-ANDROID-009: Idle infinite animation
            if not is_tone_feedback and INFINITE_TRANSITION_RE.search(code_line):
                errors.append(
                    f"TONE-ANDROID-009 rememberInfiniteTransition outside ToneFeedback.kt in {rel}:{lineno}"
                )

            # TONE-ANDROID-008: Raw Throwable.message / localizedMessage / stackTraceToString in UI layer
            if is_ui_layer and not is_l2_opt_out:
                if LOCALIZED_MSG_RE.search(code_line):
                    errors.append(f"TONE-ANDROID-008 .localizedMessage exposure in {rel}:{lineno}")
                if STACK_TRACE_RE.search(code_line):
                    errors.append(f"TONE-ANDROID-008 .stackTraceToString() exposure in {rel}:{lineno}")
                if DIRECT_THROWABLE_MSG_RE.search(code_line):
                    errors.append(f"TONE-ANDROID-008 raw Throwable.message exposure in {rel}:{lineno}")
                for m in CATCH_PARAM_RE.finditer(code_line):
                    caught_throwables.add(m.group(1))
                for m in ON_FAILURE_PARAM_RE.finditer(code_line):
                    caught_throwables.add(m.group(1))
                for param in caught_throwables:
                    if re.search(rf"\b{re.escape(param)}\.message\b", code_line):
                        errors.append(
                            f"TONE-ANDROID-008 caught throwable '{param}.message' passthrough in {rel}:{lineno}"
                        )

            # TONE-ANDROID-014: Anti-overflow check (`softWrap = false` / `TextOverflow.Clip`)
            if is_ui_layer and "tone-overflow-ok" not in raw_line and "tone-overflow-ok" not in prev_raw:
                if SOFT_WRAP_FALSE_RE.search(code_line):
                    errors.append(
                        f"TONE-ANDROID-014 anti-overflow violation (softWrap = false) in {rel}:{lineno}"
                    )
                if TEXT_OVERFLOW_CLIP_RE.search(code_line):
                    errors.append(
                        f"TONE-ANDROID-014 anti-overflow violation (TextOverflow.Clip) in {rel}:{lineno}"
                    )

        # TONE-ANDROID-013: Hardcoded Space / Radius `.dp` literals (multi-line paren-balanced scan)
        if is_ui_layer and not is_tone_geometry_prim:
            stripped_source = "\n".join(code_lines)
            for call_match in SPACE_RADIUS_CALL_RE.finditer(stripped_source):
                call_name = call_match.group(1)
                start_idx = call_match.end()
                depth = 1
                idx = start_idx
                while idx < len(stripped_source) and depth > 0:
                    ch = stripped_source[idx]
                    if ch == "(":
                        depth += 1
                    elif ch == ")":
                        depth -= 1
                    idx += 1
                inner = stripped_source[start_idx : idx - 1]
                call_lineno = stripped_source[: call_match.start()].count("\n") + 1
                call_raw = raw_lines[call_lineno - 1] if 1 <= call_lineno <= len(raw_lines) else ""
                call_prev = raw_lines[call_lineno - 2] if call_lineno >= 2 and call_lineno - 2 < len(raw_lines) else ""
                if "tone-literal-ok" in call_raw or "tone-literal-ok" in call_prev:
                    continue
                for dp_match in DP_LITERAL_RE.finditer(inner):
                    try:
                        val = float(dp_match.group(1))
                    except ValueError:
                        continue
                    if val > 0.0:
                        dp_lineno = call_lineno + inner[: dp_match.start()].count("\n")
                        dp_raw = raw_lines[dp_lineno - 1] if 1 <= dp_lineno <= len(raw_lines) else ""
                        if "tone-literal-ok" in dp_raw:
                            continue
                        errors.append(
                            f"TONE-ANDROID-013 hardcoded Space/Radius literal {dp_match.group(0)} "
                            f"in {call_name}(...) at {rel}:{dp_lineno} (use ToneTheme.spacing / ToneTheme.shapes)"
                        )

        # TONE-ANDROID-011: HCI v2.0 L0 technical jargon & 3-segment dot-chain scan across feature/**/*.kt
        if is_feature:
            for lit_lineno, literal in extract_kotlin_string_literals(raw_text):
                raw_line = raw_lines[lit_lineno - 1] if 1 <= lit_lineno <= len(raw_lines) else ""
                prev_raw = raw_lines[lit_lineno - 2] if lit_lineno >= 2 and lit_lineno - 2 < len(raw_lines) else ""
                if "l2-diagnostic" in raw_line or "l2-diagnostic" in prev_raw:
                    continue
                if L0_JARGON_RE.search(literal):
                    errors.append(
                        f"TONE-ANDROID-011 L0 technical jargon in {rel}:{lit_lineno}: {literal!r}"
                    )
                if THREE_SEGMENT_DOT_CHAIN_RE.search(literal):
                    errors.append(
                        f"TONE-ANDROID-011 3-segment dot-chain in {rel}:{lit_lineno}: {literal!r}"
                    )

    print(
        f"PASS: scanned {len(kt_files)} Kotlin production file(s) ({feature_count} in feature/) "
        "for HCI v2.0 (L0 jargon, 3-segment dot chains, raw Throwable.message) & TONE-ANDROID-001..014"
    )


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    errors: list[str] = []

    check_kotlin_sources(repo_root, errors)

    if errors:
        print("\nFAILED Android constitution & HCI v2.0 checks:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print("\nALL Android constitution & HCI v2.0 static gates PASSED.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
