#!/usr/bin/env python3
"""FDBase iOS Tooling Configuration Parity Gate (stdlib only).

Validates that XcodeGen (`project.yml`), SwiftFormat (`.swiftformat`), and
SwiftLint (`.swiftlint.yml`) stay strictly aligned with:
  1. `VERSION`, `Package.swift`, `App/Resources/Info.plist`, `App/Resources/PrivacyInfo.xcprivacy`,
     `App/Resources/Assets.xcassets`, and `FDBase.xcodeproj/project.pbxproj`.
  2. Swift 6.0 strict concurrency, warnings-as-errors, and Release LTO / Dead-Code Stripping flags.
  3. Generated token exclusions (`Sources/ToneUI/Generated`, `contracts/generated`) and
     FDBase iOS constitution redline rules in `.swiftformat` and `.swiftlint.yml`.
"""

from __future__ import annotations

import argparse
from pathlib import Path
import re
import sys
from typing import Any

REQUIRED_GENERATED_EXCLUDES = (
    "Sources/ToneUI/Generated",
    "contracts/generated",
)


class SimpleYAMLParseError(ValueError):
    """Raised when a YAML subset document cannot be parsed."""


def _strip_yaml_comment(line: str) -> str:
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and in_double:
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            continue
        if ch == "#" and not in_single and not in_double:
            if idx == 0 or line[idx - 1].isspace():
                return line[:idx].rstrip()
    return line.rstrip()


_YAML_DOUBLE_ESCAPES = {
    "\\": "\\",
    '"': '"',
    "/": "/",
    "0": "\0",
    "a": "\a",
    "b": "\b",
    "t": "\t",
    "n": "\n",
    "v": "\v",
    "f": "\f",
    "r": "\r",
    "e": "\x1b",
    " ": " ",
}


def _unescape_yaml_double_quoted(inner: str) -> str:
    """Decode standard YAML double-quoted escapes without mangling UTF-8 characters."""

    def _replace(match: re.Match[str]) -> str:
        esc = match.group(1)
        if esc in _YAML_DOUBLE_ESCAPES:
            return _YAML_DOUBLE_ESCAPES[esc]
        if esc.startswith("x") and len(esc) == 3:
            return chr(int(esc[1:], 16))
        if esc.startswith("u") and len(esc) == 5:
            return chr(int(esc[1:], 16))
        if esc.startswith("U") and len(esc) == 9:
            return chr(int(esc[1:], 16))
        return "\\" + esc

    return re.sub(r"\\(x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)", _replace, inner)


def _parse_yaml_scalar(raw: str) -> Any:
    val = raw.strip()
    if val == "":
        return ""
    if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
        if len(val) >= 2:
            inner = val[1:-1]
            if val[0] == '"':
                return _unescape_yaml_double_quoted(inner)
            return inner.replace("''", "'")
    if val.startswith("[") and val.endswith("]"):
        inner = val[1:-1].strip()
        if not inner:
            return []
        return [_parse_yaml_scalar(part) for part in inner.split(",")]
    if val == "true":
        return True
    if val == "false":
        return False
    if val in ("null", "~"):
        return None
    if re.fullmatch(r"-?\d+", val):
        return int(val)
    return val


def _split_yaml_key_value(content: str, lineno: int) -> tuple[str, str]:
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(content):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and in_double:
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            continue
        if ch == ":" and not in_single and not in_double:
            nxt = content[idx + 1] if idx + 1 < len(content) else ""
            if nxt == "" or nxt.isspace():
                raw_key = content[:idx].strip()
                key = str(_parse_yaml_scalar(raw_key))
                rest = content[idx + 1 :].strip()
                return key, rest
    raise SimpleYAMLParseError(f"Line {lineno}: expected 'key: value' mapping entry, got {content!r}")


def parse_simple_yaml(text: str) -> Any:
    """Parse standard block-style YAML (mappings, lists, lists of mappings, scalars) using stdlib only."""
    tokens: list[tuple[int, int, str]] = []
    for lineno, raw_line in enumerate(text.splitlines(), 1):
        if "\t" in raw_line:
            raise SimpleYAMLParseError(f"Line {lineno}: tab indentation is not allowed in YAML")
        cleaned = _strip_yaml_comment(raw_line)
        if not cleaned.strip():
            continue
        indent = len(cleaned) - len(cleaned.lstrip(" "))
        tokens.append((lineno, indent, cleaned[indent:]))

    if not tokens:
        return {}

    def parse_block(index: int, expected_indent: int) -> tuple[Any, int]:
        lineno, indent, content = tokens[index]
        if indent != expected_indent:
            raise SimpleYAMLParseError(
                f"Line {lineno}: unexpected indentation {indent} (expected {expected_indent})"
            )
        if content == "-" or content.startswith("- "):
            return parse_list(index, expected_indent)
        return parse_mapping(index, expected_indent)

    def parse_list(index: int, list_indent: int) -> tuple[list[Any], int]:
        items: list[Any] = []
        n = len(tokens)
        while index < n:
            lineno, indent, content = tokens[index]
            if indent < list_indent:
                break
            if indent != list_indent or not (content == "-" or content.startswith("- ")):
                break
            after_dash = content[1:].strip() if len(content) > 1 else ""
            index += 1
            if not after_dash:
                if index < n and tokens[index][1] > list_indent:
                    child, index = parse_block(index, tokens[index][1])
                    items.append(child)
                else:
                    items.append(None)
                continue

            # Check if `- key: value` starts an inline mapping item
            try:
                key, rest = _split_yaml_key_value(after_dash, lineno)
                is_mapping_item = True
            except SimpleYAMLParseError:
                is_mapping_item = False
                key, rest = "", ""

            if is_mapping_item:
                entry: dict[str, Any] = {}
                if rest == "":
                    if index < n and tokens[index][1] > list_indent:
                        entry[key], index = parse_block(index, tokens[index][1])
                    else:
                        entry[key] = None
                else:
                    entry[key] = _parse_yaml_scalar(rest)
                # Consume any continuation keys indented deeper than the dash
                if index < n and tokens[index][1] > list_indent:
                    cont_indent = tokens[index][1]
                    while index < n and tokens[index][1] == cont_indent:
                        c_lineno, _, c_content = tokens[index]
                        if c_content == "-" or c_content.startswith("- "):
                            break
                        c_key, c_rest = _split_yaml_key_value(c_content, c_lineno)
                        index += 1
                        if c_rest == "":
                            if index < n and tokens[index][1] > cont_indent:
                                entry[c_key], index = parse_block(index, tokens[index][1])
                            else:
                                entry[c_key] = None
                        else:
                            entry[c_key] = _parse_yaml_scalar(c_rest)
                items.append(entry)
            else:
                items.append(_parse_yaml_scalar(after_dash))
        return items, index

    def parse_mapping(index: int, map_indent: int) -> tuple[dict[str, Any], int]:
        mapping: dict[str, Any] = {}
        n = len(tokens)
        while index < n:
            lineno, indent, content = tokens[index]
            if indent < map_indent:
                break
            if indent > map_indent:
                raise SimpleYAMLParseError(
                    f"Line {lineno}: unexpected indentation {indent} inside mapping at {map_indent}"
                )
            if content == "-" or content.startswith("- "):
                break
            key, rest = _split_yaml_key_value(content, lineno)
            if key in mapping:
                raise SimpleYAMLParseError(f"Line {lineno}: duplicate YAML key {key!r}")
            index += 1
            if rest == "":
                if index < n and tokens[index][1] > map_indent:
                    mapping[key], index = parse_block(index, tokens[index][1])
                else:
                    mapping[key] = None
            else:
                mapping[key] = _parse_yaml_scalar(rest)
        return mapping, index

    result, next_index = parse_block(0, tokens[0][1])
    if next_index != len(tokens):
        bad_lineno = tokens[next_index][0]
        raise SimpleYAMLParseError(f"Line {bad_lineno}: trailing unparsed YAML content")
    return result


def _as_str(value: Any) -> str:
    if value is True:
        return "YES"
    if value is False:
        return "NO"
    return str(value)


def _extract_source_paths(sources: Any) -> set[str]:
    paths: set[str] = set()
    if not isinstance(sources, list):
        return paths
    for item in sources:
        if isinstance(item, str):
            paths.add(item)
        elif isinstance(item, dict) and isinstance(item.get("path"), str):
            paths.add(item["path"])
    return paths


def check_project_yml(repo_root: Path, errors: list[str]) -> None:
    proj_path = repo_root / "project.yml"
    if not proj_path.is_file():
        errors.append("Missing XcodeGen spec: project.yml")
        return

    try:
        spec = parse_simple_yaml(proj_path.read_text(encoding="utf-8"))
    except SimpleYAMLParseError as exc:
        errors.append(f"Invalid YAML in project.yml: {exc}")
        return

    if not isinstance(spec, dict):
        errors.append("project.yml root must be a YAML mapping")
        return

    if spec.get("name") != "FDBase":
        errors.append(f"project.yml name must be 'FDBase' (got {spec.get('name')!r})")

    # Read canonical VERSION
    version_path = repo_root / "VERSION"
    canonical_version: str | None = None
    if not version_path.is_file():
        errors.append("Missing VERSION file for project.yml parity check")
    else:
        canonical_version = version_path.read_text(encoding="utf-8").strip()

    # Verify local SwiftPM package "."
    packages = spec.get("packages")
    local_pkg_names: set[str] = set()
    if not isinstance(packages, dict) or not packages:
        errors.append("project.yml must declare local SwiftPM package pointing to '.'")
    else:
        for pkg_name, pkg_cfg in packages.items():
            if isinstance(pkg_cfg, dict) and pkg_cfg.get("path") == ".":
                local_pkg_names.add(pkg_name)
        if not local_pkg_names:
            errors.append("project.yml packages must include a local package with path: '.'")

    # Verify Package.swift exports FDBAppShell
    pkg_swift = repo_root / "Package.swift"
    if pkg_swift.is_file():
        pkg_text = pkg_swift.read_text(encoding="utf-8")
        if not re.search(r'\.library\s*\(\s*name\s*:\s*"FDBAppShell"', pkg_text):
            errors.append("Package.swift does not declare library product 'FDBAppShell'")

    # Verify project-level settings
    proj_settings = spec.get("settings")
    if not isinstance(proj_settings, dict):
        errors.append("project.yml missing top-level settings")
        proj_base: dict[str, Any] = {}
        proj_release: dict[str, Any] = {}
    else:
        proj_base = proj_settings.get("base") if isinstance(proj_settings.get("base"), dict) else {}
        proj_configs = proj_settings.get("configs") if isinstance(proj_settings.get("configs"), dict) else {}
        proj_release = proj_configs.get("Release") if isinstance(proj_configs.get("Release"), dict) else {}

    for key, expected in (
        ("IPHONEOS_DEPLOYMENT_TARGET", "18.0"),
        ("SWIFT_VERSION", "6.0"),
        ("SWIFT_STRICT_CONCURRENCY", "complete"),
        ("SWIFT_TREAT_WARNINGS_AS_ERRORS", "YES"),
    ):
        actual = _as_str(proj_base.get(key))
        if actual != expected:
            errors.append(f"project.yml settings.base.{key} must be {expected!r} (got {proj_base.get(key)!r})")

    for key, expected in (
        ("DEAD_CODE_STRIPPING", "YES"),
        ("LLVM_LTO", "YES_THIN"),
    ):
        actual = _as_str(proj_release.get(key))
        if actual != expected:
            errors.append(
                f"project.yml settings.configs.Release.{key} must be {expected!r} (got {proj_release.get(key)!r})"
            )

    # Verify targets
    targets = spec.get("targets")
    if not isinstance(targets, dict):
        errors.append("project.yml missing targets mapping")
        return

    app_target = targets.get("FDBase")
    if not isinstance(app_target, dict):
        errors.append("project.yml missing 'FDBase' app target")
    else:
        if app_target.get("type") != "application":
            errors.append(f"project.yml target FDBase type must be 'application' (got {app_target.get('type')!r})")
        if app_target.get("platform") != "iOS":
            errors.append(f"project.yml target FDBase platform must be 'iOS' (got {app_target.get('platform')!r})")
        if _as_str(app_target.get("deploymentTarget")) != "18.0":
            errors.append(
                f"project.yml target FDBase deploymentTarget must be '18.0' (got {app_target.get('deploymentTarget')!r})"
            )

        app_sources = _extract_source_paths(app_target.get("sources"))
        for required_src in (
            "App/FDBaseApp.swift",
            "App/Resources/PrivacyInfo.xcprivacy",
            "App/Resources/Assets.xcassets",
        ):
            if required_src not in app_sources:
                errors.append(f"project.yml target FDBase sources missing {required_src!r}")
        for src_rel in sorted(app_sources):
            if not (repo_root / src_rel).exists():
                errors.append(f"project.yml target FDBase source path does not exist: {src_rel}")

        deps = app_target.get("dependencies")
        has_app_shell_dep = False
        if isinstance(deps, list):
            for dep in deps:
                if (
                    isinstance(dep, dict)
                    and dep.get("package") in local_pkg_names
                    and dep.get("product") == "FDBAppShell"
                ):
                    has_app_shell_dep = True
        if not has_app_shell_dep:
            errors.append("project.yml target FDBase must depend on local SwiftPM product 'FDBAppShell'")

        app_settings = app_target.get("settings") if isinstance(app_target.get("settings"), dict) else {}
        app_base = app_settings.get("base") if isinstance(app_settings.get("base"), dict) else {}
        app_configs = app_settings.get("configs") if isinstance(app_settings.get("configs"), dict) else {}
        app_release = app_configs.get("Release") if isinstance(app_configs.get("Release"), dict) else {}

        expected_app_base = {
            "ASSETCATALOG_COMPILER_APPICON_NAME": "AppIcon",
            "INFOPLIST_FILE": "App/Resources/Info.plist",
            "PRODUCT_BUNDLE_IDENTIFIER": "com.fdbase.mobile",
            "SWIFT_VERSION": "6.0",
            "SWIFT_STRICT_CONCURRENCY": "complete",
            "SWIFT_TREAT_WARNINGS_AS_ERRORS": "YES",
            "IPHONEOS_DEPLOYMENT_TARGET": "18.0",
        }
        for key, expected in expected_app_base.items():
            if _as_str(app_base.get(key)) != expected:
                errors.append(
                    f"project.yml target FDBase settings.base.{key} must be {expected!r} (got {app_base.get(key)!r})"
                )

        info_plist_rel = app_base.get("INFOPLIST_FILE")
        if isinstance(info_plist_rel, str) and not (repo_root / info_plist_rel).is_file():
            errors.append(f"project.yml INFOPLIST_FILE does not exist on disk: {info_plist_rel}")

        if canonical_version is not None:
            app_mv = _as_str(app_base.get("MARKETING_VERSION"))
            if app_mv != canonical_version:
                errors.append(
                    f"project.yml target FDBase MARKETING_VERSION ({app_mv!r}) drifted from VERSION ({canonical_version!r})"
                )

        for key, expected in (("DEAD_CODE_STRIPPING", "YES"), ("LLVM_LTO", "YES_THIN")):
            if _as_str(app_release.get(key)) != expected:
                errors.append(
                    f"project.yml target FDBase settings.configs.Release.{key} must be {expected!r} "
                    f"(got {app_release.get(key)!r})"
                )

    ui_target = targets.get("FDBaseUITests")
    if not isinstance(ui_target, dict):
        errors.append("project.yml missing 'FDBaseUITests' UI test target")
    else:
        if ui_target.get("type") != "bundle.ui-testing":
            errors.append(
                f"project.yml target FDBaseUITests type must be 'bundle.ui-testing' (got {ui_target.get('type')!r})"
            )
        if ui_target.get("platform") != "iOS":
            errors.append(
                f"project.yml target FDBaseUITests platform must be 'iOS' (got {ui_target.get('platform')!r})"
            )
        ui_sources = _extract_source_paths(ui_target.get("sources"))
        if "UITests/FDBaseUITests.swift" not in ui_sources:
            errors.append("project.yml target FDBaseUITests sources missing 'UITests/FDBaseUITests.swift'")
        for src_rel in sorted(ui_sources):
            if not (repo_root / src_rel).exists():
                errors.append(f"project.yml target FDBaseUITests source path does not exist: {src_rel}")

        ui_deps = ui_target.get("dependencies")
        has_host_dep = isinstance(ui_deps, list) and any(
            isinstance(d, dict) and d.get("target") == "FDBase" for d in ui_deps
        )
        if not has_host_dep:
            errors.append("project.yml target FDBaseUITests must depend on target 'FDBase'")

        ui_settings = ui_target.get("settings") if isinstance(ui_target.get("settings"), dict) else {}
        ui_base = ui_settings.get("base") if isinstance(ui_settings.get("base"), dict) else {}
        for key, expected in (
            ("PRODUCT_BUNDLE_IDENTIFIER", "com.fdbase.mobile.uitests"),
            ("TEST_TARGET_NAME", "FDBase"),
            ("SWIFT_VERSION", "6.0"),
            ("SWIFT_STRICT_CONCURRENCY", "complete"),
            ("SWIFT_TREAT_WARNINGS_AS_ERRORS", "YES"),
        ):
            if _as_str(ui_base.get(key)) != expected:
                errors.append(
                    f"project.yml target FDBaseUITests settings.base.{key} must be {expected!r} "
                    f"(got {ui_base.get(key)!r})"
                )
        if canonical_version is not None:
            ui_mv = _as_str(ui_base.get("MARKETING_VERSION"))
            if ui_mv != canonical_version:
                errors.append(
                    f"project.yml target FDBaseUITests MARKETING_VERSION ({ui_mv!r}) drifted from VERSION ({canonical_version!r})"
                )

    # Verify scheme FDBase with FDBaseUITests
    schemes = spec.get("schemes")
    fdb_scheme = schemes.get("FDBase") if isinstance(schemes, dict) else None
    if not isinstance(fdb_scheme, dict):
        errors.append("project.yml missing scheme 'FDBase'")
    else:
        build_targets = (
            fdb_scheme.get("build", {}).get("targets")
            if isinstance(fdb_scheme.get("build"), dict)
            else None
        )
        if not isinstance(build_targets, dict) or "FDBase" not in build_targets:
            errors.append("project.yml scheme FDBase build.targets must include 'FDBase'")
        test_cfg = fdb_scheme.get("test") if isinstance(fdb_scheme.get("test"), dict) else {}
        test_targets = test_cfg.get("targets") if isinstance(test_cfg.get("targets"), list) else []
        if "FDBaseUITests" not in test_targets:
            errors.append("project.yml scheme FDBase test.targets must include 'FDBaseUITests'")

    # Cross-check parity against FDBase.xcodeproj/project.pbxproj when present
    pbx_path = repo_root / "FDBase.xcodeproj" / "project.pbxproj"
    if pbx_path.is_file():
        pbx_text = pbx_path.read_text(encoding="utf-8")
        for setting_name, expected_val in (
            ("ASSETCATALOG_COMPILER_APPICON_NAME", "AppIcon"),
            ("INFOPLIST_FILE", "App/Resources/Info.plist"),
            ("PRODUCT_BUNDLE_IDENTIFIER", "com.fdbase.mobile"),
            ("PRODUCT_BUNDLE_IDENTIFIER", "com.fdbase.mobile.uitests"),
            ("LLVM_LTO", "YES_THIN"),
            ("DEAD_CODE_STRIPPING", "YES"),
        ):
            if not re.search(rf"\b{re.escape(setting_name)}\s*=\s*{re.escape(expected_val)}\s*;", pbx_text):
                errors.append(
                    f"pbxproj parity mismatch: FDBase.xcodeproj/project.pbxproj missing {setting_name} = {expected_val};"
                )

    if not any("project.yml" in e or "pbxproj" in e for e in errors):
        print(
            f"PASS: project.yml parity verified (VERSION={canonical_version}, FDBAppShell, "
            "Swift 6.0 strict concurrency, warnings-as-errors, Release LTO/Dead-Strip, scheme FDBase)"
        )


def check_swiftformat(repo_root: Path, errors: list[str]) -> None:
    fmt_path = repo_root / ".swiftformat"
    if not fmt_path.is_file():
        errors.append("Missing .swiftformat configuration")
        return

    options: dict[str, list[str]] = {}
    for raw_line in fmt_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 1)
        flag = parts[0]
        value = parts[1].strip() if len(parts) > 1 else ""
        options.setdefault(flag, []).append(value)

    swift_versions = options.get("--swiftversion", [])
    if not swift_versions or swift_versions[-1] != "6.0":
        errors.append(f".swiftformat must set --swiftversion 6.0 (got {swift_versions!r})")

    indents = options.get("--indent", [])
    if not indents or indents[-1] != "4":
        errors.append(f".swiftformat must set --indent 4 (got {indents!r})")

    excludes: set[str] = set()
    for val in options.get("--exclude", []):
        for item in val.split(","):
            cleaned = item.strip().rstrip("/")
            if cleaned:
                excludes.add(cleaned)

    for required in REQUIRED_GENERATED_EXCLUDES:
        if required not in excludes:
            errors.append(f".swiftformat --exclude must include {required!r}")

    if not any(".swiftformat" in e for e in errors):
        print("PASS: .swiftformat verified (--swiftversion 6.0, --indent 4, generated token files excluded)")


FORBIDDEN_COMMENT_MATCH_KINDS = frozenset({"comment", "comment.mark", "comment.url", "doccomment", "doccomment.field"})


def _find_swift_comment_spans(text: str) -> list[tuple[int, int]]:
    """Locate (start, end) character spans of Swift //, ///, and nested /* */ comments, ignoring string literals."""
    spans: list[tuple[int, int]] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if text[i : i + 3] == '"""':
            i += 3
            while i < n and text[i : i + 3] != '"""':
                i += 2 if text[i] == "\\" else 1
            i += 3
            continue
        if ch == '"':
            i += 1
            while i < n and text[i] != '"' and text[i] != "\n":
                i += 2 if text[i] == "\\" else 1
            i += 1
            continue
        if text[i : i + 2] == "//":
            start = i
            nl = text.find("\n", i)
            end = n if nl == -1 else nl
            spans.append((start, end))
            i = end
            continue
        if text[i : i + 2] == "/*":
            start = i
            depth = 1
            i += 2
            while i < n and depth > 0:
                if text[i : i + 2] == "/*":
                    depth += 1
                    i += 2
                elif text[i : i + 2] == "*/":
                    depth -= 1
                    i += 2
                else:
                    i += 1
            spans.append((start, i))
            continue
        i += 1
    return spans


def _span_inside_comments(start: int, end: int, comment_spans: list[tuple[int, int]]) -> bool:
    for cs, ce in comment_spans:
        if cs <= start and end <= ce:
            return True
        if cs > end:
            break
    return False


def check_swiftlint(repo_root: Path, errors: list[str]) -> None:
    lint_path = repo_root / ".swiftlint.yml"
    if not lint_path.is_file():
        errors.append("Missing .swiftlint.yml configuration")
        return

    try:
        cfg = parse_simple_yaml(lint_path.read_text(encoding="utf-8"))
    except SimpleYAMLParseError as exc:
        errors.append(f"Invalid YAML in .swiftlint.yml: {exc}")
        return

    if not isinstance(cfg, dict):
        errors.append(".swiftlint.yml root must be a YAML mapping")
        return

    included = cfg.get("included")
    included_norm = {
        str(item).strip().rstrip("/") for item in included
    } if isinstance(included, list) else set()
    for forbidden_root in ("Tests", "UITests"):
        if forbidden_root in included_norm:
            errors.append(
                f".swiftlint.yml included must scope to production code (App, Sources) and not include {forbidden_root!r}"
            )
    for required_root in ("App", "Sources"):
        if required_root not in included_norm:
            errors.append(f".swiftlint.yml included must include {required_root!r}")

    excluded = cfg.get("excluded")
    excluded_norm = {
        str(item).strip().rstrip("/") for item in excluded
    } if isinstance(excluded, list) else set()
    for required in REQUIRED_GENERATED_EXCLUDES:
        if required not in excluded_norm:
            errors.append(f".swiftlint.yml excluded must include {required!r}")

    opt_in = set(cfg.get("opt_in_rules", [])) if isinstance(cfg.get("opt_in_rules"), list) else set()
    for required_opt_in in ("force_unwrapping", "fatal_error_message"):
        if required_opt_in not in opt_in:
            errors.append(f".swiftlint.yml opt_in_rules must include {required_opt_in!r}")

    for rule_name in ("force_cast", "force_try", "force_unwrapping", "fatal_error_message"):
        val = cfg.get(rule_name)
        is_error = (val == "error") or (isinstance(val, dict) and val.get("severity") == "error")
        if not is_error:
            errors.append(f".swiftlint.yml must enforce {rule_name}: error (got {val!r})")

    custom_rules = cfg.get("custom_rules")
    if not isinstance(custom_rules, dict) or not custom_rules:
        errors.append(".swiftlint.yml must define custom_rules enforcing FDBase iOS redlines")
        return

    compiled_error_rules: list[tuple[str, re.Pattern[str], dict[str, Any]]] = []
    for rule_id, rule_def in custom_rules.items():
        if not isinstance(rule_def, dict):
            errors.append(f".swiftlint.yml custom_rules.{rule_id} must be a mapping")
            continue
        pattern = rule_def.get("regex")
        if not isinstance(pattern, str) or not pattern:
            errors.append(f".swiftlint.yml custom_rules.{rule_id} missing regex")
            continue
        try:
            compiled = re.compile(pattern)
        except re.error as exc:
            errors.append(f".swiftlint.yml custom_rules.{rule_id} has invalid regex: {exc}")
            continue

        match_kinds = rule_def.get("match_kinds")
        if not isinstance(match_kinds, list) or not match_kinds:
            errors.append(
                f".swiftlint.yml custom_rules.{rule_id} must specify match_kinds excluding comments/doccomments"
            )
        else:
            overlap = sorted(FORBIDDEN_COMMENT_MATCH_KINDS.intersection(str(k) for k in match_kinds))
            if overlap:
                errors.append(
                    f".swiftlint.yml custom_rules.{rule_id} match_kinds must exclude comment kinds (found {overlap!r})"
                )

        if rule_def.get("severity") == "error":
            compiled_error_rules.append((rule_id, compiled, rule_def))

    required_samples = (
        ("Color.blue", "Text(\"x\").foregroundStyle(Color.blue)"),
        (".accentColor", "Text(\"x\").accentColor(.primary)"),
        ("UserDefaults token write", 'UserDefaults.standard.set(token, forKey: "auth_token")'),
        ("fatalError", 'fatalError("unexpected state")'),
        ("unaudited @unchecked Sendable", "final class Foo: @unchecked Sendable {}\n"),
    )
    for label, sample in required_samples:
        if not any(pat.search(sample) for _, pat, _ in compiled_error_rules):
            errors.append(
                f".swiftlint.yml custom_rules must include an error-severity rule blocking {label} (sample: {sample!r})"
            )

    # Verify safety-audit exemption on tone_ios_011_unsafe_concurrency
    rule_011 = next((pat for rid, pat, _ in compiled_error_rules if rid == "tone_ios_011_unsafe_concurrency"), None)
    if rule_011 is not None:
        audited_prev = "// safety-audit: protected by OSAllocatedUnfairLock\nfinal class Box: @unchecked Sendable {}\n"
        audited_same = "final class Box: @unchecked Sendable {} // safety-audit: immutable\n"
        if rule_011.search(audited_prev) or rule_011.search(audited_same):
            errors.append(
                ".swiftlint.yml custom_rules.tone_ios_011_unsafe_concurrency must exempt // safety-audit: sites"
            )

    # Scan production Swift files (App/ & Sources/) and assert 0 error custom-rule hits on clean HEAD
    swift_files: list[tuple[str, str, list[tuple[int, int]]]] = []
    for root_dir in ("App", "Sources"):
        base_dir = repo_root / root_dir
        if not base_dir.is_dir():
            continue
        for swift_path in sorted(base_dir.rglob("*.swift")):
            rel = swift_path.relative_to(repo_root).as_posix()
            if any(rel == ex or rel.startswith(ex + "/") for ex in excluded_norm):
                continue
            content = swift_path.read_text(encoding="utf-8")
            swift_files.append((rel, content, _find_swift_comment_spans(content)))

    for rule_id, compiled, rule_def in compiled_error_rules:
        capture_group = int(rule_def.get("capture_group", 0))
        inc_patterns = [re.compile(str(p)) for p in (rule_def.get("included") or [])]
        exc_patterns = [re.compile(str(p)) for p in (rule_def.get("excluded") or [])]
        match_kinds = {str(k) for k in (rule_def.get("match_kinds") or [])}
        excludes_comments = bool(match_kinds) and FORBIDDEN_COMMENT_MATCH_KINDS.isdisjoint(match_kinds)

        for rel, content, comment_spans in swift_files:
            if inc_patterns and not any(p.search(rel) for p in inc_patterns):
                continue
            if exc_patterns and any(p.search(rel) for p in exc_patterns):
                continue
            for match in compiled.finditer(content):
                ms, me = match.span(capture_group)
                if excludes_comments and _span_inside_comments(ms, me, comment_spans):
                    continue
                lineno = content.count("\n", 0, ms) + 1
                snippet = content[ms:me].strip()
                errors.append(
                    f".swiftlint.yml custom_rules.{rule_id} matched clean production code at {rel}:{lineno}: {snippet!r}"
                )

    if not any(".swiftlint.yml" in e for e in errors):
        print(
            f"PASS: .swiftlint.yml verified (production-only scope, generated excludes, "
            f"force_unwrap/try/cast/fatal_error_message, {len(compiled_error_rules)} error custom rules, "
            f"0 error hits across {len(swift_files)} production Swift files)"
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate XcodeGen, SwiftFormat & SwiftLint tooling parity.")
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Repository root directory (default: parent of scripts/)",
    )
    args = parser.parse_args(argv)
    repo_root = args.repo_root.resolve()

    errors: list[str] = []
    check_project_yml(repo_root, errors)
    check_swiftformat(repo_root, errors)
    check_swiftlint(repo_root, errors)

    if errors:
        print("\nFAILED iOS tooling config parity checks:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print("\nALL iOS tooling config parity checks PASSED.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
