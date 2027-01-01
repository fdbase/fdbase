#!/usr/bin/env python3
"""Deterministic OpenAPI route parity gate for FDBase iOS (`Sources/**`, stdlib only).

Scans every production Swift file in `Sources/` (stripping `//`, `///`, and `/* ... */`
comments cleanly) for both:
  1. `/api/v1/...` string literals and interpolated route templates (`\\(...)`, `<...>`, `{...}`)
  2. `["api", "v1", ...]` `pathSegments` array literals and segment constant concatenations

Verifies every extracted route against `contracts/upstream-openapi-paths.json`:
  - Rejects removed legacy routes (`banned_removed_prefixes`, e.g. `/api/v1/meetings/*`,
    `/api/v1/conversations*`) immediately.
  - Allows exact or `{param}`-normalized matches against `paths` and `raw_streaming_paths`.
  - Allows controlled plugin proxy prefixes listed in `allowed_plugin_proxy_prefixes`
    (e.g. `/api/v1/ext/routes/`, `/api/v1/ext/trusted-esm/`, `/api/v1/ext/vfs-stream/`).
  - Fails closed on any unknown or drifted `/api/v1/...` route in `Sources/`.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys
from typing import Any

SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
PARAM_TOKEN_RE = re.compile(r"\{[^/{}]+\}|<[^/<>]+>")

# Constant `[String]` declarations such as:
#   public static let vfsStreamSegments: [String] = ["api", "v1", "ext", "vfs-stream"]
#   public static let captureSessionsSegments: [String] = extensionRouteSegments + ["capture-sessions"]
STRING_CONST_DECL_RE = re.compile(
    r'\b(?:static\s+)?let\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*String)?\s*=\s*"([^"\n]+)"'
)
SEGMENT_ARRAY_DECL_RE = re.compile(
    r"\b(?:static\s+)?let\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*\[\s*String\s*\])?\s*=\s*"
    r"((?:[A-Za-z_][A-Za-z0-9_.]*\s*\+\s*)?\[[^\]\n]+\])"
)


def strip_comments_preserving_strings(source: str) -> tuple[str, list[tuple[int, str]]]:
    """Return `(comment_stripped_source, [(start_lineno, raw_string_literal_payload), ...])`.

    Handles nested `/* ... */` block comments, `//` line comments, multiline `\"\"\"...\"\"\"`,
    and Swift raw strings `#+\"...\"#+` without misaligning line numbers.
    """
    out: list[str] = []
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
                out.append("  ")
                i += 2
            elif ch == "*" and nxt == "/":
                block_depth -= 1
                out.append("  ")
                i += 2
            elif ch == "\n":
                out.append("\n")
                lineno += 1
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
                start_line = lineno
                lit_start = j + delim_len
                out.append(source[i:lit_start])
                i = lit_start
                payload_chars: list[str] = []

                while i < n:
                    if source[i] == "\\":
                        esc_end = i + 1
                        esc_hashes = 0
                        while esc_end < n and esc_hashes < hash_count and source[esc_end] == "#":
                            esc_hashes += 1
                            esc_end += 1
                        if esc_hashes == hash_count and esc_end < n:
                            if source[esc_end] == "(":
                                # Swift string interpolation `\(... )` — balance parentheses!
                                interp_start = i
                                k = esc_end + 1
                                depth = 1
                                while k < n and depth > 0:
                                    if source[k] == "\n":
                                        lineno += 1
                                    elif source[k] == "(":
                                        depth += 1
                                    elif source[k] == ")":
                                        depth -= 1
                                    k += 1
                                out.append(source[interp_start:k])
                                payload_chars.append("{param}")
                                i = k
                                continue
                            chunk = source[i : esc_end + 1]
                            if "\n" in chunk:
                                lineno += chunk.count("\n")
                            out.append(chunk)
                            payload_chars.append(chunk)
                            i = esc_end + 1
                            continue

                    if is_multiline:
                        if source[i : i + 3] == '"""' and source[i + 3 : i + 3 + hash_count] == "#" * hash_count:
                            end_delim = source[i : i + 3 + hash_count]
                            out.append(end_delim)
                            i += 3 + hash_count
                            break
                    else:
                        if source[i] == '"' and source[i + 1 : i + 1 + hash_count] == "#" * hash_count:
                            end_delim = source[i : i + 1 + hash_count]
                            out.append(end_delim)
                            i += 1 + hash_count
                            break

                    if source[i] == "\n":
                        lineno += 1
                    out.append(source[i])
                    payload_chars.append(source[i])
                    i += 1

                literals.append((start_line, "".join(payload_chars)))
                continue

        if ch == "\n":
            lineno += 1
        out.append(ch)
        i += 1

    return "".join(out), literals


def normalize_route_path(raw_path: str) -> str:
    """Normalize a `/api/v1/...` route path so parameter placeholders become `{param}`."""
    path = raw_path.split("?", 1)[0].split("#", 1)[0].strip()
    while len(path) > len("/api/v1/") and path.endswith("/"):
        # Keep trailing slash ONLY for bare prefix declarations like `/api/v1/ext/routes/`
        break
    segments = [seg for seg in path.split("/") if seg]
    normalized_segments: list[str] = []
    for seg in segments:
        cleaned = seg.rstrip(".,;:)'\"`]")
        if not cleaned:
            continue
        if PARAM_TOKEN_RE.fullmatch(cleaned) or "{" in cleaned or "<" in cleaned:
            normalized_segments.append("{param}")
        else:
            normalized_segments.append(cleaned)
    result = "/" + "/".join(normalized_segments)
    if path.endswith("/") and not result.endswith("/"):
        result += "/"
    return result


def extract_routes_from_string_literal(payload: str) -> list[str]:
    routes: list[str] = []
    for match in re.finditer(r"/?api/v1(?:/[A-Za-z0-9._~:{}-]+|/<[A-Za-z0-9_.-]+>)+/?", payload):
        candidate = match.group(0)
        if not candidate.startswith("/"):
            candidate = "/" + candidate
        routes.append(normalize_route_path(candidate))
    return routes


def split_top_level_commas(expr: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    depth = 0
    in_str = False
    i = 0
    while i < len(expr):
        ch = expr[i]
        if in_str:
            buf.append(ch)
            if ch == "\\" and i + 1 < len(expr):
                buf.append(expr[i + 1])
                i += 2
                continue
            if ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            buf.append(ch)
        elif ch in "([":
            depth += 1
            buf.append(ch)
        elif ch in ")]":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == "," and depth == 0:
            item = "".join(buf).strip()
            if item:
                parts.append(item)
            buf = []
        else:
            buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def parse_segment_array_elements(
    bracket_body: str,
    string_constants: dict[str, str],
) -> list[str]:
    elements = split_top_level_commas(bracket_body)
    segments: list[str] = []
    for elem in elements:
        m = re.fullmatch(r'"([^"]*)"', elem)
        if m:
            val = m.group(1).strip("/")
            if val:
                segments.extend([s for s in val.split("/") if s])
            continue
        short_name = elem.split(".")[-1].strip()
        if short_name in string_constants:
            resolved = string_constants[short_name].strip("/")
            if resolved:
                segments.extend([s for s in resolved.split("/") if s])
        else:
            segments.append("{param}")
    return segments


def collect_segment_constants(swift_files: list[Path]) -> tuple[dict[str, str], dict[str, list[str]]]:
    string_constants: dict[str, str] = {}
    raw_array_exprs: dict[str, str] = {}

    for path in swift_files:
        clean_code, _ = strip_comments_preserving_strings(path.read_text(encoding="utf-8"))
        for sm in STRING_CONST_DECL_RE.finditer(clean_code):
            name, value = sm.group(1), sm.group(2)
            if "/" not in value and " " not in value:
                string_constants[name] = value
        for am in SEGMENT_ARRAY_DECL_RE.finditer(clean_code):
            raw_array_exprs[am.group(1)] = am.group(2).strip()

    segment_constants: dict[str, list[str]] = {}
    for _ in range(4):
        for name, expr in raw_array_exprs.items():
            if name in segment_constants:
                continue
            if "+" in expr:
                lhs, rhs = [p.strip() for p in expr.split("+", 1)]
                base_name = lhs.split(".")[-1]
                if base_name in segment_constants and rhs.startswith("[") and rhs.endswith("]"):
                    tail = parse_segment_array_elements(rhs[1:-1], string_constants)
                    segment_constants[name] = segment_constants[base_name] + tail
            elif expr.startswith("[") and expr.endswith("]"):
                segs = parse_segment_array_elements(expr[1:-1], string_constants)
                if len(segs) >= 2 and segs[0] == "api" and segs[1] == "v1":
                    segment_constants[name] = segs

    return string_constants, segment_constants


def extract_routes_from_swift_source(
    source: str,
    string_constants: dict[str, str] | None = None,
    segment_constants: dict[str, list[str]] | None = None,
) -> list[tuple[int, str]]:
    str_consts = string_constants or {}
    seg_consts = segment_constants or {}
    clean_code, literals = strip_comments_preserving_strings(source)
    extracted: list[tuple[int, str]] = []

    # 1. String literals & interpolations containing `/api/v1...`
    for lineno, payload in literals:
        for route in extract_routes_from_string_literal(payload):
            extracted.append((lineno, route))

    # 2. Array literals `["api", "v1", ...]` (single-line & multi-line)
    array_start_re = re.compile(r'\[\s*"api"\s*,\s*"v1"')
    for m in array_start_re.finditer(clean_code):
        start_idx = m.start()
        lineno = clean_code.count("\n", 0, start_idx) + 1
        depth = 0
        end_idx = start_idx
        in_str = False
        while end_idx < len(clean_code):
            ch = clean_code[end_idx]
            if in_str:
                if ch == "\\" and end_idx + 1 < len(clean_code):
                    end_idx += 2
                    continue
                if ch == '"':
                    in_str = False
            else:
                if ch == '"':
                    in_str = True
                elif ch == "[":
                    depth += 1
                elif ch == "]":
                    depth -= 1
                    if depth == 0:
                        break
            end_idx += 1

        if end_idx < len(clean_code) and clean_code[end_idx] == "]":
            body = clean_code[start_idx + 1 : end_idx]
            segs = parse_segment_array_elements(body, str_consts)
            # Check for trailing `+ [...]` concatenation right after closing `]`
            after = clean_code[end_idx + 1 :].lstrip()
            if after.startswith("+"):
                rhs = after[1:].lstrip()
                if rhs.startswith("["):
                    close_rhs = rhs.find("]")
                    if close_rhs != -1:
                        segs.extend(parse_segment_array_elements(rhs[1:close_rhs], str_consts))
                else:
                    segs.append("{param}")

            if len(segs) >= 3 and segs[0] == "api" and segs[1] == "v1":
                route = normalize_route_path("/" + "/".join(segs))
                # Bare prefix helper constants `["api", "v1", "ext", "routes"]` represent `/api/v1/ext/routes/`
                if route in {"/api/v1/ext/routes", "/api/v1/ext/vfs-stream", "/api/v1/ext/trusted-esm"}:
                    route += "/"
                extracted.append((lineno, route))

    # 3. Usages of resolved segment constants `pathSegments: FDBMeetingsRoutes.captureSessionsSegments + [...]`
    if seg_consts:
        const_names = "|".join(re.escape(k) for k in sorted(seg_consts.keys(), key=len, reverse=True))
        usage_re = re.compile(
            rf"pathSegments\s*:\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)?({const_names})(?:\s*\+\s*\[([^\]\n]*)\])?"
        )
        for um in usage_re.finditer(clean_code):
            lineno = clean_code.count("\n", 0, um.start()) + 1
            base_segs = list(seg_consts[um.group(1)])
            if um.group(2) is not None:
                base_segs.extend(parse_segment_array_elements(um.group(2), str_consts))
            route = normalize_route_path("/" + "/".join(base_segs))
            extracted.append((lineno, route))

    return extracted


LIVE_BANNED_LEGACY_PREFIXES: tuple[str, ...] = (
    "/api/v1/ext/routes/",
    "/api/v1/ext/vfs-stream/",
    "/api/v1/ext/trusted-esm/",
    "/api/v1/agent/runs",
    "/api/v1/auth/events",
    "/api/v1/auth/desktop/exchange",
    "/api/v1/bots/share",
    "/api/v1/dashboard/overview",
    "/api/v1/extensions/ui-manifest",
    "/api/v1/approvals/count",
)


def resolve_live_openapi_spec(repo_root: Path) -> Path | None:
    """Locate live monorepo `docs/openapi.json` when `apps/ios` lives inside `fdbase`."""
    candidate = (repo_root.parent.parent / "docs" / "openapi.json").resolve()
    if candidate.is_file():
        return candidate
    return None


def load_openapi_contract(contract_path: Path) -> dict[str, Any]:
    data = json.loads(contract_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("OpenAPI contract root must be a JSON object")
    # Support raw OpenAPI 3.x document (`docs/openapi.json`) directly!
    if "openapi" in data and isinstance(data.get("paths"), dict):
        paths_map: dict[str, list[str]] = {}
        for path, ops in data["paths"].items():
            if not isinstance(ops, dict):
                continue
            methods = sorted(
                m.upper()
                for m in ops.keys()
                if m.lower() in {"get", "post", "put", "patch", "delete", "head", "options"}
            )
            paths_map[path] = methods
        if not paths_map:
            raise ValueError("OpenAPI document paths must be non-empty")
        return {
            "schema_version": "openapi-live",
            "upstream_repo": "fdbase/fdbase",
            "upstream_commit": "live-docs-openapi",
            "allowed_plugin_proxy_prefixes": [],
            "banned_removed_prefixes": list(LIVE_BANNED_LEGACY_PREFIXES),
            "raw_streaming_paths": {},
            "paths": paths_map,
        }
    if data.get("upstream_repo") != "fdbase/fdbase":
        raise ValueError(f"upstream_repo must be 'fdbase/fdbase' (got {data.get('upstream_repo')!r})")
    commit = data.get("upstream_commit")
    if not isinstance(commit, str) or not SHA40_RE.match(commit):
        raise ValueError(f"upstream_commit must be a 40-char lowercase SHA (got {commit!r})")
    paths = data.get("paths")
    if not isinstance(paths, dict) or not paths:
        raise ValueError("paths must be a non-empty mapping")
    return data


def build_allowed_route_index(contract: dict[str, Any]) -> tuple[set[str], tuple[str, ...], tuple[str, ...]]:
    normalized_allowed: set[str] = set()
    for path in contract.get("paths", {}).keys():
        normalized_allowed.add(normalize_route_path(path))
    for path in contract.get("raw_streaming_paths", {}).keys():
        normalized_allowed.add(normalize_route_path(path))

    allowed_prefixes = tuple(contract.get("allowed_plugin_proxy_prefixes", []))
    banned_prefixes = tuple(contract.get("banned_removed_prefixes", []))
    return normalized_allowed, allowed_prefixes, banned_prefixes


def _matches_openapi_template(candidate: str, allowed_templates_by_len: dict[int, list[tuple[str, ...]]]) -> bool:
    cand_segs = tuple(s for s in candidate.strip("/").split("/") if s)
    for tmpl_segs in allowed_templates_by_len.get(len(cand_segs), ()):
        if all(ts == cs or ts == "{param}" for ts, cs in zip(tmpl_segs, cand_segs)):
            return True
    return False


def is_route_permitted(
    normalized_route: str,
    normalized_allowed: set[str],
    allowed_prefixes: tuple[str, ...],
    banned_prefixes: tuple[str, ...],
    allowed_templates_by_len: dict[int, list[tuple[str, ...]]] | None = None,
) -> tuple[bool, str]:
    for banned in banned_prefixes:
        banned_base = banned.rstrip("/")
        if normalized_route == banned_base or normalized_route.startswith(banned_base + "/"):
            return False, f"uses removed legacy route prefix '{banned}' (must use /api/v1/ext/routes/<plugin>/*)"

    if normalized_route in normalized_allowed:
        return True, "canonical_openapi_match"

    if allowed_templates_by_len is None:
        allowed_templates_by_len = {}
        for tmpl in normalized_allowed:
            segs = tuple(s for s in tmpl.strip("/").split("/") if s)
            allowed_templates_by_len.setdefault(len(segs), []).append(segs)

    if _matches_openapi_template(normalized_route, allowed_templates_by_len):
        return True, "canonical_openapi_template_match"

    for prefix in allowed_prefixes:
        if normalized_route.startswith(prefix):
            return True, f"allowed_plugin_proxy_prefix({prefix})"

    return False, "not present in contracts/upstream-openapi-paths.json"


def verify_sources_against_contract(
    repo_root: Path,
    contract_path: Path | None = None,
) -> tuple[int, list[str]]:
    if contract_path is not None:
        resolved_contract = contract_path
    else:
        resolved_contract = resolve_live_openapi_spec(repo_root) or (
            repo_root / "contracts" / "upstream-openapi-paths.json"
        )
    if not resolved_contract.is_file():
        return 0, [f"Missing OpenAPI route contract: {resolved_contract}"]

    try:
        contract = load_openapi_contract(resolved_contract)
    except Exception as exc:
        return 0, [f"Invalid OpenAPI route contract ({resolved_contract.name}): {exc}"]

    normalized_allowed, allowed_prefixes, banned_prefixes = build_allowed_route_index(contract)
    sources_dir = repo_root / "Sources"
    if not sources_dir.is_dir():
        return 0, [f"Missing Sources/ directory under {repo_root}"]

    swift_files = sorted(sources_dir.rglob("*.swift"))
    for extra_dir_name in ("App", "Extensions"):
        extra_dir = repo_root / extra_dir_name
        if extra_dir.is_dir():
            swift_files.extend(sorted(extra_dir.rglob("*.swift")))
    str_consts, seg_consts = collect_segment_constants(swift_files)

    errors: list[str] = []
    checked_routes = 0

    for swift_path in swift_files:
        rel = swift_path.relative_to(repo_root).as_posix()
        source = swift_path.read_text(encoding="utf-8")
        for lineno, route in extract_routes_from_swift_source(source, str_consts, seg_consts):
            checked_routes += 1
            ok, reason = is_route_permitted(
                route,
                normalized_allowed=normalized_allowed,
                allowed_prefixes=allowed_prefixes,
                banned_prefixes=banned_prefixes,
            )
            if not ok:
                errors.append(f"{rel}:{lineno}: route '{route}' failed OpenAPI parity — {reason}")

    return checked_routes, errors


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify iOS /api/v1/* routes against upstream OpenAPI contract")
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Path to the standalone iOS repository root",
    )
    parser.add_argument(
        "--contract",
        type=Path,
        default=None,
        help="Optional override path to upstream-openapi-paths.json",
    )
    args = parser.parse_args()

    repo_root = args.repo_root.resolve()
    if args.contract:
        contract_path = args.contract.resolve()
    else:
        contract_path = resolve_live_openapi_spec(repo_root) or (
            repo_root / "contracts" / "upstream-openapi-paths.json"
        )
    checked_count, errors = verify_sources_against_contract(repo_root, contract_path)

    if errors:
        print("FAILED iOS OpenAPI route parity check:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    contract = load_openapi_contract(contract_path)
    commit_label = str(contract["upstream_commit"])
    if SHA40_RE.match(commit_label):
        commit_label = commit_label[:12]
    total_spec_paths = len(contract.get("paths", {})) + len(contract.get("raw_streaming_paths", {}))
    print(
        f"PASS: verified {checked_count} production /api/v1 route reference(s) against "
        f"{total_spec_paths} upstream routes (fdbase/fdbase@{commit_label} via {contract_path.name})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
