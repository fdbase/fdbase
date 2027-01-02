#!/usr/bin/env python3
"""FDBase Registry Index Validator, Deterministic Builder & Ed25519 Signer.

Zero external Python dependencies (uses stdlib + `openssl` CLI for Ed25519).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import ipaddress
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

ENTRY_SCHEMA_VERSION = "fdbase.registry.entry/v1"
PRESET_SCHEMA_VERSION = "fdbase.registry.preset/v1"
INDEX_SCHEMA_VERSION = "fdbase.registry.index/v1"
POINTER_SCHEMA_VERSION = "fdbase.registry.pointer/v1"
DEFAULT_EXPIRES_DAYS = 30

ALLOWED_PRESET_MODES = {"opc", "enterprise"}
# Canonical 7 retained Core Plugins in fdbase:
# core.chat, core.bots, core.workspace, core.tables, core.meetings, core.workflows, core.calendar
KNOWN_BUILTIN_MODULES = {
    "chat",
    "bots",
    "workspace",
    "tables",
    "meetings",
    "workflows",
    "calendar",
}
RETIRED_BUILTIN_MODULE_REPLACEMENTS = {
    "kb": "core.workspace",
    "collab": "(retired in core plugin pruning)",
    "refinery": "(retired in core plugin pruning)",
    "ext-refinery": "(retired in core plugin pruning)",
    "ontology": "(retired in core plugin pruning)",
    "projects": "(retired in core plugin pruning)",
    "ext-projects": "(retired in core plugin pruning)",
    "git-kb": "core.workspace",
    "gitkb": "core.workspace",
    "connectors": "external MCP / SKILL.md",
    "kb-connectors": "external MCP / SKILL.md",
    "channels": "external MCP / SKILL.md",
    "dev-studio": "(retired in core plugin pruning)",
    "devstudio": "(retired in core plugin pruning)",
    "memory-dreamer": "(retired in core plugin pruning)",
    "conversations": "chat",
    "ext-conversations": "chat",
    "hub": "chat",
    "hub-chat": "chat",
    "agent-rooms": "bots",
    "agentrooms": "bots",
    "ext-agentrooms": "bots",
    "mod-calendar": "calendar",
    "ext-calendar": "calendar",
    "ext-meetings": "meetings",
    "cloud-assets": "external MCP / SKILL.md",
    "cloudassets": "external MCP / SKILL.md",
    "ext-cloudassets": "external MCP / SKILL.md",
    "samples": "(retired in fdbase #263/#264)",
    "ext-samples": "(retired in fdbase #263/#264)",
}
ALLOWED_MOBILE_RENDER_TIERS = {"l1_block", "l2_iframe", "l1_block+l2_iframe", "headless"}
ALLOWED_MOBILE_FALLBACKS = {"summary_card", "link", "hidden"}
ALLOWED_TONE_IR_SCHEMAS = {"tone.blocks/v1"}
FORBIDDEN_PRESET_ASSET_KEYS = (
    "artifacts",
    "oci",
    "binaries",
    "scripts",
    "js",
    "wasm",
    "files",
    "archive",
    "fdbpkg",
    "sql",
)

SPECIES_DIRS = {
    "plugin": "plugins",
    "template": "templates",
    "theme": "themes",
    "locale": "locales",
}

ALLOWED_TIERS = {
    "plugin": {"tier1.5", "tier2", "tier3"},
    "template": {"tier1"},
    "theme": {"tier1"},
    "locale": {"tier1"},
}

ALLOWED_CERTIFICATIONS = {"gold", "silver", "community"}
ALLOWED_PLATFORMS = {"web", "desktop", "mobile"}
ALLOWED_STATUSES = {"published", "upcoming"}
ALLOWED_PLUGIN_CATEGORIES = {"channel", "connector", "parser", "office", "tool", "asr", "audio_bridge", "app", "runtime"}
ALLOWED_TEMPLATE_KINDS = {"workspace", "device_card"}
ALLOWED_THEME_SCOPES = {"brand", "user", "both"}
REQUIRED_TIER2_ARCHES = ("linux-amd64", "linux-arm64", "darwin-arm64")

MAX_TIER1_BYTES = 16 * 1024 * 1024  # 16 MiB
MAX_DEVICE_CARD_BYTES = 16 * 1024  # 16 KiB (ADR-0011 device_card Tier 1 cap)
MAX_TIER2_BYTES = 50 * 1024 * 1024  # 50 MiB

TRUSTED_HTTPS_ORIGIN_RULES = (
    ("github.com", "/fdbase/"),
    ("fdbase.com", "/"),
)
TRUSTED_OCI_PREFIX = "ghcr.io/fdbase/"

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$")
ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{2,126}[a-z0-9]$")
SEMVER_RE = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$"
)
SEMVER_RANGE_TOKEN_RE = re.compile(
    r"^(?:>=|<=|>|<|=|\^|~)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$"
)
CAPABILITY_RE = re.compile(r"^[a-z0-9][a-z0-9._:/-]{1,126}[a-z0-9]$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
OCI_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
KEY_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$")
TRUSTED_OCI_IMAGE_RE = re.compile(
    r"^ghcr\.io/fdbase/[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9][A-Za-z0-9._-]*$"
)
GENERIC_OCI_IMAGE_RE = re.compile(
    r"^[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?/[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9][A-Za-z0-9._-]*$"
)
DOMAIN_RE = re.compile(r"^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$")
FORBIDDEN_EGRESS_HOSTS = frozenset(
    {
        "localhost",
        "metadata.google.internal",
        "metadata.goog",
        "instance-data",
        "home.arpa",
    }
)


def _is_valid_dns_tld(tld: str) -> bool:
    if len(tld) < 2:
        return False
    if tld.isascii() and tld.isalpha():
        return True
    return tld.startswith("xn--") and len(tld) > 4


def _validate_egress_domain(value: Any, field: str, errors: list[str]) -> None:
    if not isinstance(value, str) or not DOMAIN_RE.match(value):
        errors.append(f"{field}: invalid hostname/wildcard '{value}'")
        return
    lower = value.strip().lower().rstrip(".")
    host = lower[2:] if lower.startswith("*.") else lower
    if lower.startswith("*.") and "." not in host:
        errors.append(f"{field}: overly broad wildcard domain '{value}'")
        return
    if len(host) > 253:
        errors.append(f"{field}: hostname exceeds 253 characters '{value}'")
        return
    try:
        ipaddress.ip_address(host)
        errors.append(f"{field}: raw IP literal '{value}' is forbidden")
        return
    except ValueError:
        pass
    labels = host.split(".")
    if any(len(lbl) > 63 for lbl in labels):
        errors.append(f"{field}: hostname label exceeds 63 characters '{value}'")
        return
    if not _is_valid_dns_tld(labels[-1]):
        errors.append(
            f"{field}: invalid TLD or non-standard IP literal '{value}' is forbidden"
        )
        return
    if (
        host in FORBIDDEN_EGRESS_HOSTS
        or host.endswith(".localhost")
        or host.endswith(".local")
        or host.endswith(".internal")
        or host.endswith(".home.arpa")
    ):
        errors.append(f"{field}: forbidden local/cloud-metadata egress domain '{value}'")

FORBIDDEN_SECRET_PATTERNS = [
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"),
    re.compile(r"/Users/[A-Za-z0-9._-]+/"),
    re.compile(r"/home/[A-Za-z0-9._-]+/"),
    re.compile(r"[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\"),
]

FORBIDDEN_CODE_PATTERNS = [
    re.compile(r"<\s*script\b", re.IGNORECASE),
    re.compile(r"<\s*iframe\b", re.IGNORECASE),
    re.compile(r"<\s*(?:object|embed)\b", re.IGNORECASE),
    re.compile(r"\b(?:javascript|vbscript)\s*:", re.IGNORECASE),
    re.compile(r"\bdata\s*:\s*text/html\b", re.IGNORECASE),
    re.compile(r"\bon(?:click|error|load|mouseover|focus|blur|submit|input)\s*=", re.IGNORECASE),
]

# RFC 8410 ASN.1 DER prefixes for raw 32-byte Ed25519 keys.
ED25519_PKCS8_PREFIX = bytes.fromhex("302e020100300506032b657004220420")
ED25519_SPKI_PREFIX = bytes.fromhex("302a300506032b6570032100")


class ValidationError(Exception):
    """Raised when one or more registry entries fail validation."""

    def __init__(self, errors: list[str]) -> None:
        self.errors = errors
        super().__init__("\n".join(errors))


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Return 3xx responses directly so HEAD checks can validate 302 targets."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _check_https_url(
    value: Any,
    field: str,
    errors: list[str],
    *,
    strict_origins: bool = True,
) -> None:
    if not isinstance(value, str) or not value:
        errors.append(f"{field}: must be an https:// URL")
        return
    if any(ch.isspace() or ord(ch) < 32 for ch in value):
        errors.append(f"{field}: URL must not contain whitespace or control characters")
        return
    if "\\" in value or "%2e" in value.lower() or "%2f" in value.lower():
        errors.append(f"{field}: URL contains forbidden backslash or encoded path traversal")
        return

    parsed = urllib.parse.urlparse(value)
    if parsed.scheme != "https":
        errors.append(f"{field}: must be an https:// URL")
        return
    if not parsed.hostname or "." not in parsed.hostname:
        errors.append(f"{field}: URL must have a valid HTTPS hostname")
        return
    if parsed.username is not None or parsed.password is not None:
        errors.append(f"{field}: URL must not embed credentials/userinfo")
        return
    if parsed.query or parsed.fragment:
        errors.append(f"{field}: URL must not contain query string or fragment")
        return
    if ".." in parsed.path.split("/"):
        errors.append(f"{field}: URL path must not contain '..' traversal segments")
        return

    if strict_origins:
        if parsed.port is not None:
            errors.append(f"{field}: trusted origin URL must not specify a custom port")
            return
        host = parsed.hostname.lower()
        path = parsed.path
        matched = False
        for allowed_host, allowed_prefix in TRUSTED_HTTPS_ORIGIN_RULES:
            if host != allowed_host:
                continue
            if allowed_prefix == "/":
                if path == "" or path.startswith("/"):
                    matched = True
                    break
            elif path.startswith(allowed_prefix) and len(path) > len(allowed_prefix):
                matched = True
                break
        if not matched:
            errors.append(
                f"{field}: URL '{value}' is not pinned to a trusted origin "
                "(https://github.com/fdbase/... or https://fdbase.com/...)"
            )


def _check_size_bytes(
    value: Any,
    field: str,
    status: Any,
    max_bytes: int,
    errors: list[str],
) -> None:
    if status == "published":
        if not _is_strict_int(value) or value <= 0 or value > max_bytes:
            errors.append(f"{field}: published asset requires integer sizeBytes in 1..{max_bytes}")
    elif value is not None:
        if not _is_strict_int(value) or value <= 0 or value > max_bytes:
            errors.append(f"{field}: sizeBytes must be null (upcoming) or integer in 1..{max_bytes}")


def _check_sha256(value: Any, field: str, status: Any, errors: list[str]) -> None:
    if status == "published":
        if not isinstance(value, str) or not SHA256_RE.match(value):
            errors.append(f"{field}: published asset requires 64-hex sha256")
    elif value is not None and (not isinstance(value, str) or not SHA256_RE.match(value)):
        errors.append(f"{field}: must be null (upcoming) or 64-hex sha256")


def _check_bilingual(value: Any, field: str, errors: list[str]) -> None:
    if not isinstance(value, dict):
        errors.append(f"{field}: must be an object with 'en' and 'zh-CN' strings")
        return
    for lang in ("en", "zh-CN"):
        v = value.get(lang)
        if not isinstance(v, str) or not v.strip():
            errors.append(f"{field}.{lang}: must be a non-empty string")


def _scan_strings(obj: Any, path: str, check_code: bool, errors: list[str]) -> None:
    if isinstance(obj, str):
        for pat in FORBIDDEN_SECRET_PATTERNS:
            if pat.search(obj):
                errors.append(f"{path}: contains forbidden secret or local path pattern ({pat.pattern})")
        if check_code:
            for pat in FORBIDDEN_CODE_PATTERNS:
                if pat.search(obj):
                    errors.append(f"{path}: contains forbidden executable/script pattern ({pat.pattern})")
    elif isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(k, str):
                _scan_strings(k, f"{path}.<key:{k}>", check_code, errors)
            _scan_strings(v, f"{path}.{k}", check_code, errors)
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            _scan_strings(item, f"{path}[{idx}]", check_code, errors)


def _validate_tier1_artifact(
    artifact: Any,
    field: str,
    status: Any,
    errors: list[str],
    *,
    strict_origins: bool = True,
    cap_bytes: int = MAX_TIER1_BYTES,
    cap_label: str = "",
) -> None:
    if not isinstance(artifact, dict):
        errors.append(f"{field}: must be an object")
        return
    _check_https_url(artifact.get("url"), f"{field}.url", errors, strict_origins=strict_origins)
    _check_sha256(artifact.get("sha256"), f"{field}.sha256", status, errors)
    _check_size_bytes(artifact.get("sizeBytes"), f"{field}.sizeBytes", status, cap_bytes, errors)
    if "maxSizeBytes" in artifact and artifact["maxSizeBytes"] is not None:
        max_bytes = artifact["maxSizeBytes"]
        if not _is_strict_int(max_bytes) or max_bytes <= 0 or max_bytes > cap_bytes:
            suffix = f" ({cap_label})" if cap_label else ""
            errors.append(f"{field}.maxSizeBytes: must be integer in 1..{cap_bytes}{suffix}")
        elif _is_strict_int(artifact.get("sizeBytes")) and artifact["sizeBytes"] > max_bytes:
            errors.append(
                f"{field}.sizeBytes: {artifact['sizeBytes']} exceeds declared maxSizeBytes {max_bytes}"
            )


def _validate_semver_range(value: Any, field: str, errors: list[str]) -> None:
    if not isinstance(value, str) or not value.strip():
        errors.append(f"{field}: must be a non-empty SemVer range string")
        return
    tokens = value.strip().split()
    if not tokens or not all(SEMVER_RANGE_TOKEN_RE.match(tok) for tok in tokens):
        errors.append(f"{field}: invalid SemVer range '{value}'")


def _validate_capabilities(value: Any, field: str, errors: list[str]) -> None:
    if not isinstance(value, list) or not value:
        errors.append(f"{field}: must be a non-empty list of capability identifiers")
        return
    seen: set[str] = set()
    for idx, cap in enumerate(value):
        if not isinstance(cap, str) or not CAPABILITY_RE.match(cap):
            errors.append(f"{field}[{idx}]: invalid capability identifier '{cap}'")
            continue
        if cap in seen:
            errors.append(f"{field}[{idx}]: duplicate capability '{cap}'")
            continue
        seen.add(cap)


def _validate_tone_ir_endpoint(value: Any, slug: str, field: str, errors: list[str]) -> None:
    if not isinstance(value, str) or not value:
        errors.append(f"{field}: must be a non-empty relative path under '/api/v1/ext/routes/{slug}/'")
        return
    if any(ch.isspace() or ord(ch) < 32 for ch in value):
        errors.append(f"{field}: must not contain whitespace or control characters")
        return
    lower = value.lower()
    if "\\" in value or "//" in value or "?" in value or "#" in value or "%2e" in lower or "%2f" in lower:
        errors.append(f"{field}: forbidden URL/traversal/query syntax in '{value}'")
        return
    expected_prefix = f"/api/v1/ext/routes/{slug}/"
    if not value.startswith(expected_prefix) or len(value) <= len(expected_prefix):
        errors.append(f"{field}: must be a same-plugin relative path starting with '{expected_prefix}'")
        return
    segments = value[len(expected_prefix) :].split("/")
    if any(seg in ("", ".", "..") for seg in segments):
        errors.append(f"{field}: path segments must not be empty or contain '.'/'..' in '{value}'")


def _validate_mobile_support(value: Any, slug: Any, field: str, errors: list[str]) -> None:
    if not isinstance(value, dict):
        errors.append(f"{field}: must be an object")
        return
    render_tier = value.get("renderTier")
    if render_tier not in ALLOWED_MOBILE_RENDER_TIERS:
        errors.append(f"{field}.renderTier: must be one of {sorted(ALLOWED_MOBILE_RENDER_TIERS)}")
    fallback = value.get("mobileFallback")
    if fallback not in ALLOWED_MOBILE_FALLBACKS:
        errors.append(f"{field}.mobileFallback: must be one of {sorted(ALLOWED_MOBILE_FALLBACKS)}")
    tone_schema = value.get("toneIrSchema")
    if tone_schema is not None and tone_schema not in ALLOWED_TONE_IR_SCHEMAS:
        errors.append(f"{field}.toneIrSchema: must be one of {sorted(ALLOWED_TONE_IR_SCHEMAS)}")
    endpoints = value.get("toneIrEndpoints")
    if endpoints is not None:
        if not isinstance(endpoints, list) or not endpoints:
            errors.append(f"{field}.toneIrEndpoints: must be a non-empty list of same-plugin relative paths")
        else:
            seen: set[str] = set()
            slug_str = slug if isinstance(slug, str) else ""
            for idx, ep in enumerate(endpoints):
                _validate_tone_ir_endpoint(ep, slug_str, f"{field}.toneIrEndpoints[{idx}]", errors)
                if isinstance(ep, str):
                    if ep in seen:
                        errors.append(f"{field}.toneIrEndpoints[{idx}]: duplicate endpoint '{ep}'")
                    seen.add(ep)


def _validate_oci(
    oci: Any,
    field: str,
    status: Any,
    errors: list[str],
    *,
    strict_origins: bool = True,
) -> None:
    if not isinstance(oci, dict):
        errors.append(f"{field}: must be an object")
        return
    image = oci.get("image")
    if not isinstance(image, str) or not image.strip() or any(ch.isspace() for ch in image) or ".." in image:
        errors.append(f"{field}.image: must be a valid container image reference")
    elif strict_origins:
        if not TRUSTED_OCI_IMAGE_RE.match(image):
            errors.append(
                f"{field}.image: '{image}' must be pinned to trusted OCI origin '{TRUSTED_OCI_PREFIX}<name>:<tag>'"
            )
    elif not GENERIC_OCI_IMAGE_RE.match(image):
        errors.append(f"{field}.image: '{image}' must be a tagged registry container reference")

    digest = oci.get("digest")
    if status == "published":
        if not isinstance(digest, str) or not OCI_DIGEST_RE.match(digest):
            errors.append(f"{field}.digest: published OCI artifact requires pinned 'sha256:<64-hex>' digest")
    elif digest is not None and (not isinstance(digest, str) or not OCI_DIGEST_RE.match(digest)):
        errors.append(f"{field}.digest: must be null (upcoming) or 'sha256:<64-hex>'")


def validate_entry(
    entry: dict[str, Any],
    expected_species: str,
    expected_slug: str,
    rel_path: str,
    *,
    strict_origins: bool = True,
) -> list[str]:
    errors: list[str] = []
    prefix = f"{rel_path}"

    if not isinstance(entry, dict):
        return [f"{prefix}: top-level JSON must be an object"]

    if entry.get("schemaVersion") != ENTRY_SCHEMA_VERSION:
        errors.append(f"{prefix}: schemaVersion must be '{ENTRY_SCHEMA_VERSION}'")

    species = entry.get("species")
    if species != expected_species:
        errors.append(f"{prefix}: species '{species}' does not match directory '{expected_species}'")

    slug = entry.get("slug")
    if not isinstance(slug, str) or not SLUG_RE.match(slug):
        errors.append(f"{prefix}: slug '{slug}' must match {SLUG_RE.pattern}")
    elif slug != expected_slug:
        errors.append(f"{prefix}: slug '{slug}' must match filename '{expected_slug}.json'")

    entry_id = entry.get("id")
    if not isinstance(entry_id, str) or not ID_RE.match(entry_id):
        errors.append(f"{prefix}: id '{entry_id}' must be a valid reverse-domain/dot identifier")

    version = entry.get("version")
    if not isinstance(version, str) or not SEMVER_RE.match(version):
        errors.append(f"{prefix}: version '{version}' must be valid SemVer")

    min_host = entry.get("minHostVersion")
    if not isinstance(min_host, str) or not SEMVER_RE.match(min_host):
        errors.append(f"{prefix}: minHostVersion '{min_host}' must be valid SemVer")

    tier = entry.get("tier")
    allowed_tiers = ALLOWED_TIERS.get(expected_species, set())
    if tier not in allowed_tiers:
        errors.append(
            f"{prefix}: tier '{tier}' invalid for species '{expected_species}' (allowed: {sorted(allowed_tiers)})"
        )

    status = entry.get("status")
    if status not in ALLOWED_STATUSES:
        errors.append(f"{prefix}: status '{status}' must be one of {sorted(ALLOWED_STATUSES)}")

    cert = entry.get("certification")
    if cert not in ALLOWED_CERTIFICATIONS:
        errors.append(f"{prefix}: certification '{cert}' must be one of {sorted(ALLOWED_CERTIFICATIONS)}")

    lic = entry.get("license")
    if not isinstance(lic, str) or not lic.strip():
        errors.append(f"{prefix}: license must be a non-empty SPDX identifier")

    if "yanked" in entry and not isinstance(entry["yanked"], bool):
        errors.append(f"{prefix}.yanked: must be a boolean")
    if "revokedReason" in entry and entry["revokedReason"] is not None:
        if not isinstance(entry["revokedReason"], str) or not entry["revokedReason"].strip():
            errors.append(f"{prefix}.revokedReason: must be a non-empty string")

    _check_bilingual(entry.get("name"), f"{prefix}.name", errors)
    _check_bilingual(entry.get("description"), f"{prefix}.description", errors)
    _check_https_url(entry.get("repository"), f"{prefix}.repository", errors, strict_origins=strict_origins)

    platforms = entry.get("platforms")
    if not isinstance(platforms, list) or not platforms or not all(p in ALLOWED_PLATFORMS for p in platforms):
        errors.append(f"{prefix}.platforms: must be a non-empty subset of {sorted(ALLOWED_PLATFORMS)}")
    elif len(set(platforms)) != len(platforms):
        errors.append(f"{prefix}.platforms: must not contain duplicates")

    artifacts = entry.get("artifacts")
    if not isinstance(artifacts, dict):
        errors.append(f"{prefix}.artifacts: must be an object")
        artifacts = {}

    if expected_species == "plugin":
        cat = entry.get("category")
        if cat not in ALLOWED_PLUGIN_CATEGORIES:
            errors.append(f"{prefix}.category: must be one of {sorted(ALLOWED_PLUGIN_CATEGORIES)}")

        if "extsdkRange" in entry and entry["extsdkRange"] is not None:
            _validate_semver_range(entry["extsdkRange"], f"{prefix}.extsdkRange", errors)
        if "capabilities" in entry and entry["capabilities"] is not None:
            _validate_capabilities(entry["capabilities"], f"{prefix}.capabilities", errors)
        if "mobileSupport" in entry and entry["mobileSupport"] is not None:
            _validate_mobile_support(entry["mobileSupport"], slug, f"{prefix}.mobileSupport", errors)

        egress = entry.get("egressDomains", [])
        if not isinstance(egress, list):
            errors.append(f"{prefix}.egressDomains: must be a list of domain patterns")
        else:
            for d in egress:
                _validate_egress_domain(d, f"{prefix}.egressDomains", errors)

        if tier == "tier1.5":
            for forbidden_key in ("oci", "binaries"):
                if forbidden_key in artifacts or forbidden_key in entry:
                    errors.append(f"{prefix}: tier1.5 trusted_esm plugin must not declare '{forbidden_key}'")
            if isinstance(egress, list) and egress:
                errors.append(f"{prefix}.egressDomains: tier1.5 trusted_esm plugin must declare empty egressDomains")
            render_mode = entry.get("renderMode")
            if render_mode is not None and render_mode != "trusted_esm":
                errors.append(f"{prefix}.renderMode: tier1.5 plugin renderMode must be 'trusted_esm'")
            host_sdk_range = entry.get("hostSdkRange")
            if host_sdk_range is not None and (not isinstance(host_sdk_range, str) or not host_sdk_range.strip()):
                errors.append(f"{prefix}.hostSdkRange: must be a non-empty SemVer range string")
            fdbpkg = artifacts.get("fdbpkg")
            if not isinstance(fdbpkg, dict):
                errors.append(f"{prefix}.artifacts.fdbpkg: tier1.5 plugin must declare single cross-platform fdbpkg")
            else:
                _validate_tier1_artifact(
                    fdbpkg,
                    f"{prefix}.artifacts.fdbpkg",
                    status,
                    errors,
                    strict_origins=strict_origins,
                    cap_bytes=MAX_TIER1_BYTES,
                    cap_label="tier1.5",
                )
        elif tier == "tier2":
            fdbpkg = artifacts.get("fdbpkg")
            if not isinstance(fdbpkg, dict):
                errors.append(f"{prefix}.artifacts.fdbpkg: tier2 plugins must declare per-arch fdbpkg map")
            else:
                for arch in REQUIRED_TIER2_ARCHES:
                    asset = fdbpkg.get(arch)
                    if not isinstance(asset, dict):
                        errors.append(f"{prefix}.artifacts.fdbpkg.{arch}: required for tier2 plugins")
                        continue
                    _check_https_url(
                        asset.get("url"),
                        f"{prefix}.artifacts.fdbpkg.{arch}.url",
                        errors,
                        strict_origins=strict_origins,
                    )
                    _check_sha256(asset.get("sha256"), f"{prefix}.artifacts.fdbpkg.{arch}.sha256", status, errors)
                    _check_size_bytes(
                        asset.get("sizeBytes"),
                        f"{prefix}.artifacts.fdbpkg.{arch}.sizeBytes",
                        status,
                        MAX_TIER2_BYTES,
                        errors,
                    )
            oci = artifacts.get("oci")
            if oci is not None:
                _validate_oci(oci, f"{prefix}.artifacts.oci", status, errors, strict_origins=strict_origins)
        elif tier == "tier3":
            oci = artifacts.get("oci")
            if not isinstance(oci, dict):
                errors.append(f"{prefix}.artifacts.oci: tier3 plugins must declare an OCI container artifact")
            else:
                _validate_oci(oci, f"{prefix}.artifacts.oci", status, errors, strict_origins=strict_origins)
            if "manifestUrl" in artifacts and artifacts["manifestUrl"] is not None:
                _check_https_url(
                    artifacts["manifestUrl"],
                    f"{prefix}.artifacts.manifestUrl",
                    errors,
                    strict_origins=strict_origins,
                )

    elif expected_species == "template":
        for forbidden_key in ("oci", "binaries", "scripts", "js", "wasm"):
            if forbidden_key in artifacts or forbidden_key in entry:
                errors.append(f"{prefix}: zero-code template must not declare '{forbidden_key}'")
        template_kind = entry.get("templateKind")
        if template_kind is not None and template_kind not in ALLOWED_TEMPLATE_KINDS:
            errors.append(f"{prefix}.templateKind: must be one of {sorted(ALLOWED_TEMPLATE_KINDS)}")
        req_plugins = entry.get("requiresPlugins")
        if not isinstance(req_plugins, list) or not all(isinstance(p, str) and SLUG_RE.match(p) for p in req_plugins):
            errors.append(f"{prefix}.requiresPlugins: must be a list of valid plugin slugs")
        fdbpkg = artifacts.get("fdbpkg")
        if not isinstance(fdbpkg, dict):
            errors.append(f"{prefix}.artifacts.fdbpkg: tier1 template must declare single cross-platform fdbpkg")
        else:
            is_device_card = template_kind == "device_card"
            _validate_tier1_artifact(
                fdbpkg,
                f"{prefix}.artifacts.fdbpkg",
                status,
                errors,
                strict_origins=strict_origins,
                cap_bytes=MAX_DEVICE_CARD_BYTES if is_device_card else MAX_TIER1_BYTES,
                cap_label="device_card" if is_device_card else "",
            )

    elif expected_species == "theme":
        for forbidden_key in ("oci", "binaries", "scripts", "js", "wasm"):
            if forbidden_key in artifacts or forbidden_key in entry:
                errors.append(f"{prefix}: zero-code theme must not declare '{forbidden_key}'")
        if entry.get("scope") not in ALLOWED_THEME_SCOPES:
            errors.append(f"{prefix}.scope: must be one of {sorted(ALLOWED_THEME_SCOPES)}")
        fdbpkg = artifacts.get("fdbpkg")
        theme_json = artifacts.get("themeJson")
        if fdbpkg is None and theme_json is None:
            errors.append(
                f"{prefix}.artifacts: tier1 theme must declare 'fdbpkg' (recommended) and/or 'themeJson' artifact"
            )
        if fdbpkg is not None:
            _validate_tier1_artifact(
                fdbpkg,
                f"{prefix}.artifacts.fdbpkg",
                status,
                errors,
                strict_origins=strict_origins,
            )
        if theme_json is not None:
            _validate_tier1_artifact(
                theme_json,
                f"{prefix}.artifacts.themeJson",
                status,
                errors,
                strict_origins=strict_origins,
            )

    elif expected_species == "locale":
        for forbidden_key in ("oci", "binaries", "scripts", "js", "wasm"):
            if forbidden_key in artifacts or forbidden_key in entry:
                errors.append(f"{prefix}: zero-code locale must not declare '{forbidden_key}'")
        locale_code = entry.get("locale")
        if not isinstance(locale_code, str) or not locale_code.strip():
            errors.append(f"{prefix}.locale: must be a non-empty locale code string")
        bcp47 = entry.get("bcp47")
        if not isinstance(bcp47, str) or not bcp47.strip():
            errors.append(f"{prefix}.bcp47: must be a non-empty BCP 47 tag string")
        fdbpkg = artifacts.get("fdbpkg")
        locale_json = artifacts.get("localeJson")
        if fdbpkg is None and locale_json is None:
            errors.append(
                f"{prefix}.artifacts: tier1 locale must declare 'localeJson' (recommended) and/or 'fdbpkg' artifact"
            )
        if fdbpkg is not None:
            _validate_tier1_artifact(
                fdbpkg,
                f"{prefix}.artifacts.fdbpkg",
                status,
                errors,
                strict_origins=strict_origins,
            )
        if locale_json is not None:
            _validate_tier1_artifact(
                locale_json,
                f"{prefix}.artifacts.localeJson",
                status,
                errors,
                strict_origins=strict_origins,
            )

    # Scan ALL species metadata for secrets, local paths, and XSS/script injection.
    _scan_strings(entry, prefix, check_code=True, errors=errors)
    return errors


def load_and_validate_entries(
    entries_root: Path,
    *,
    strict_origins: bool = True,
) -> dict[str, list[dict[str, Any]]]:
    errors: list[str] = []
    seen_slugs: dict[str, str] = {}
    seen_ids: dict[str, str] = {}
    grouped: dict[str, list[dict[str, Any]]] = {
        "plugins": [],
        "templates": [],
        "themes": [],
        "locales": [],
    }

    for species, dirname in SPECIES_DIRS.items():
        subdir = entries_root / dirname
        if not subdir.is_dir():
            if species == "locale":
                continue
            errors.append(f"missing required entries directory: {subdir}")
            continue
        files = sorted(subdir.glob("*.json"))
        for fpath in files:
            rel = str(fpath.relative_to(entries_root.parent))
            try:
                raw = json.loads(fpath.read_text(encoding="utf-8"))
            except Exception as exc:
                errors.append(f"{rel}: invalid JSON: {exc}")
                continue
            entry_errors = validate_entry(raw, species, fpath.stem, rel, strict_origins=strict_origins)
            errors.extend(entry_errors)
            slug = raw.get("slug")
            if isinstance(slug, str):
                if slug in seen_slugs:
                    errors.append(f"{rel}: duplicate slug '{slug}' (already defined in {seen_slugs[slug]})")
                else:
                    seen_slugs[slug] = rel
            entry_id = raw.get("id")
            if isinstance(entry_id, str):
                if entry_id in seen_ids:
                    errors.append(f"{rel}: duplicate id '{entry_id}' (already defined in {seen_ids[entry_id]})")
                else:
                    seen_ids[entry_id] = rel
            grouped[dirname].append(raw)

    known_plugin_slugs = {e["slug"] for e in grouped["plugins"] if isinstance(e.get("slug"), str)}
    for tmpl in grouped["templates"]:
        for dep in tmpl.get("requiresPlugins", []):
            if dep not in known_plugin_slugs:
                errors.append(
                    f"entries/templates/{tmpl.get('slug')}.json: requiresPlugins references unknown plugin slug '{dep}'"
                )

    if errors:
        raise ValidationError(errors)

    for key in grouped:
        grouped[key].sort(key=lambda item: item["slug"])
    return grouped


def _validate_slug_list(
    value: Any,
    field: str,
    errors: list[str],
    *,
    allow_short_slug: bool = False,
) -> list[str]:
    if not isinstance(value, list):
        errors.append(f"{field}: must be a list of slug strings")
        return []
    seen: set[str] = set()
    out: list[str] = []
    short_re = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$")
    pat = short_re if allow_short_slug else SLUG_RE
    for idx, item in enumerate(value):
        if not isinstance(item, str) or not pat.match(item):
            errors.append(f"{field}[{idx}]: invalid slug '{item}'")
            continue
        if item in seen:
            errors.append(f"{field}[{idx}]: duplicate slug '{item}'")
            continue
        seen.add(item)
        out.append(item)
    return out


def validate_preset(
    preset: Any,
    expected_id: str,
    rel_path: str,
    *,
    known_plugin_slugs: set[str] | None = None,
    known_template_slugs: set[str] | None = None,
    known_theme_slugs: set[str] | None = None,
) -> list[str]:
    """Validate a declarative ADR-0014 Preset manifest (pure pointer layer, zero embedded code/assets)."""
    errors: list[str] = []
    prefix = rel_path

    if not isinstance(preset, dict):
        return [f"{prefix}: top-level JSON must be an object"]

    if preset.get("schemaVersion") != PRESET_SCHEMA_VERSION:
        errors.append(f"{prefix}: schemaVersion must be '{PRESET_SCHEMA_VERSION}'")

    for forbidden_key in FORBIDDEN_PRESET_ASSET_KEYS:
        if forbidden_key in preset:
            errors.append(
                f"{prefix}: declarative preset must remain a pure pointer manifest and must not embed '{forbidden_key}'"
            )

    preset_id = preset.get("id")
    if not isinstance(preset_id, str) or not SLUG_RE.match(preset_id):
        errors.append(f"{prefix}: id '{preset_id}' must match {SLUG_RE.pattern}")
    elif preset_id != expected_id:
        errors.append(f"{prefix}: id '{preset_id}' must match filename '{expected_id}.json'")

    version = preset.get("version")
    if not isinstance(version, str) or not SEMVER_RE.match(version):
        errors.append(f"{prefix}: version '{version}' must be valid SemVer")

    mode = preset.get("mode")
    if mode not in ALLOWED_PRESET_MODES:
        errors.append(f"{prefix}: mode '{mode}' must be one of {sorted(ALLOWED_PRESET_MODES)}")

    _check_bilingual(preset.get("name"), f"{prefix}.name", errors)
    _check_bilingual(preset.get("description"), f"{prefix}.description", errors)

    builtin_modules = preset.get("builtin_modules")
    if not isinstance(builtin_modules, dict):
        errors.append(f"{prefix}.builtin_modules: must be an object with 'enable' and 'disable' lists")
    else:
        enabled = _validate_slug_list(
            builtin_modules.get("enable"),
            f"{prefix}.builtin_modules.enable",
            errors,
            allow_short_slug=True,
        )
        disabled = _validate_slug_list(
            builtin_modules.get("disable"),
            f"{prefix}.builtin_modules.disable",
            errors,
            allow_short_slug=True,
        )
        overlap = sorted(set(enabled) & set(disabled))
        if overlap:
            errors.append(f"{prefix}.builtin_modules: modules cannot appear in both enable and disable: {overlap}")
        for direction, mod_list in (("enable", enabled), ("disable", disabled)):
            for mod_slug in mod_list:
                if mod_slug in RETIRED_BUILTIN_MODULE_REPLACEMENTS:
                    errors.append(
                        f"{prefix}.builtin_modules.{direction}: retired built-in module slug '{mod_slug}' "
                        f"must not be referenced (replaced by {RETIRED_BUILTIN_MODULE_REPLACEMENTS[mod_slug]})"
                    )
                elif mod_slug not in KNOWN_BUILTIN_MODULES:
                    errors.append(
                        f"{prefix}.builtin_modules.{direction}: unknown built-in module slug '{mod_slug}' "
                        f"(allowed: {sorted(KNOWN_BUILTIN_MODULES)})"
                    )

    # Declarative presets may reference any registered plugin slug (both 'published' and 'upcoming')
    # without fabricating artifact checksums; hosts skip 'upcoming' plugins during apply until published.
    plugins = _validate_slug_list(preset.get("plugins"), f"{prefix}.plugins", errors)
    if known_plugin_slugs is not None:
        for slug in plugins:
            if slug not in known_plugin_slugs:
                errors.append(f"{prefix}.plugins: references unknown plugin slug '{slug}'")

    templates = _validate_slug_list(preset.get("templates"), f"{prefix}.templates", errors)
    if known_template_slugs is not None:
        for slug in templates:
            if slug not in known_template_slugs:
                errors.append(f"{prefix}.templates: references unknown template slug '{slug}'")

    theme = preset.get("theme")
    if theme is not None and theme != "":
        if not isinstance(theme, str) or not SLUG_RE.match(theme):
            errors.append(f"{prefix}.theme: invalid theme slug '{theme}'")
        elif known_theme_slugs is not None and theme not in known_theme_slugs:
            errors.append(f"{prefix}.theme: references unknown theme slug '{theme}'")

    _scan_strings(preset, prefix, check_code=True, errors=errors)
    return errors


def load_and_validate_presets(
    presets_root: Path,
    *,
    known_plugin_slugs: set[str],
    known_template_slugs: set[str],
    known_theme_slugs: set[str],
) -> list[dict[str, Any]]:
    if not presets_root.exists():
        return []
    if not presets_root.is_dir():
        raise ValidationError([f"presets path is not a directory: {presets_root}"])

    errors: list[str] = []
    seen_ids: dict[str, str] = {}
    presets: list[dict[str, Any]] = []

    for fpath in sorted(presets_root.glob("*.json")):
        rel = str(fpath.relative_to(presets_root.parent))
        try:
            raw = json.loads(fpath.read_text(encoding="utf-8"))
        except Exception as exc:
            errors.append(f"{rel}: invalid JSON: {exc}")
            continue
        preset_errors = validate_preset(
            raw,
            fpath.stem,
            rel,
            known_plugin_slugs=known_plugin_slugs,
            known_template_slugs=known_template_slugs,
            known_theme_slugs=known_theme_slugs,
        )
        errors.extend(preset_errors)
        pid = raw.get("id") if isinstance(raw, dict) else None
        if isinstance(pid, str):
            if pid in seen_ids:
                errors.append(f"{rel}: duplicate preset id '{pid}' (already defined in {seen_ids[pid]})")
            else:
                seen_ids[pid] = rel
        if isinstance(raw, dict):
            presets.append(raw)

    if errors:
        raise ValidationError(errors)

    presets.sort(key=lambda item: item["id"])
    return presets


def validate_source_consistency(
    plugins: list[dict[str, Any]],
    source_roots: list[Path],
    *,
    strict_versions: bool = False,
) -> list[str]:
    """Cross-check registry plugin entries against on-disk source repo fdbase-extension.json manifests."""
    errors: list[str] = []
    reg_by_slug = {str(p.get("slug", "")): p for p in plugins if isinstance(p, dict) and p.get("slug")}
    tier_map = {
        "sidecar": "tier2",
        "container": "tier3",
        "declarative": "tier1.5",
    }

    discovered_slugs: set[str] = set()
    for root in source_roots:
        if not root.is_dir():
            errors.append(f"source-consistency: source repo root does not exist: {root}")
            continue
        for mpath in sorted(root.glob("*/fdbase-extension.json")):
            try:
                manifest = json.loads(mpath.read_text(encoding="utf-8"))
            except Exception as exc:
                errors.append(f"source-consistency: failed to parse {mpath}: {exc}")
                continue
            slug = str(manifest.get("slug", "")).strip()
            if not slug:
                continue
            discovered_slugs.add(slug)
            entry = reg_by_slug.get(slug)
            if entry is None:
                errors.append(f"source-consistency: source plugin '{slug}' missing from entries/plugins/{slug}.json")
                continue

            src_id = str(manifest.get("id", "")).strip()
            reg_id = str(entry.get("id", "")).strip()
            if src_id and reg_id != src_id:
                errors.append(
                    f"source-consistency: plugin '{slug}' id mismatch (registry={reg_id!r} vs source={src_id!r})"
                )

            src_lic = str(manifest.get("license", "")).strip()
            if src_lic and entry.get("license") != src_lic:
                errors.append(
                    f"source-consistency: plugin '{slug}' license mismatch "
                    f"(registry={entry.get('license')!r} vs source={src_lic!r})"
                )

            src_rt_tier = str((manifest.get("runtime") or {}).get("tier", "")).strip()
            expected_reg_tier = tier_map.get(src_rt_tier)
            if expected_reg_tier and entry.get("tier") != expected_reg_tier:
                errors.append(
                    f"source-consistency: plugin '{slug}' tier mismatch "
                    f"(registry={entry.get('tier')!r} vs expected {expected_reg_tier!r} for runtime.tier={src_rt_tier!r})"
                )

            src_egress = sorted(set((manifest.get("permissions") or {}).get("egressDomains") or []))
            reg_egress = sorted(set(entry.get("egressDomains") or []))
            if src_egress != reg_egress:
                errors.append(
                    f"source-consistency: plugin '{slug}' egressDomains drift "
                    f"(registry={reg_egress} vs source={src_egress})"
                )

            if strict_versions:
                src_ver = str(manifest.get("version", "")).strip()
                reg_ver = str(entry.get("version", "")).strip()
                if src_ver and reg_ver != src_ver:
                    errors.append(
                        f"source-consistency: plugin '{slug}' version drift "
                        f"(registry={reg_ver!r} vs source={src_ver!r})"
                    )
    return errors


def collect_published_download_urls(doc: dict[str, Any]) -> list[tuple[str, str]]:
    """Return sorted list of (label, url) pairs for all published artifact download URLs."""
    urls: list[tuple[str, str]] = []
    for section in ("plugins", "templates", "themes", "locales"):
        for entry in doc.get(section, []):
            if entry.get("status") != "published":
                continue
            slug = str(entry.get("slug", "unknown"))
            artifacts = entry.get("artifacts", {})
            if not isinstance(artifacts, dict):
                continue
            fdbpkg = artifacts.get("fdbpkg")
            if isinstance(fdbpkg, dict):
                if isinstance(fdbpkg.get("url"), str):
                    urls.append((f"{section}/{slug}:fdbpkg", fdbpkg["url"]))
                else:
                    for arch in sorted(fdbpkg.keys()):
                        asset = fdbpkg[arch]
                        if isinstance(asset, dict) and isinstance(asset.get("url"), str):
                            urls.append((f"{section}/{slug}:fdbpkg.{arch}", asset["url"]))
            theme_json = artifacts.get("themeJson")
            if isinstance(theme_json, dict) and isinstance(theme_json.get("url"), str):
                urls.append((f"{section}/{slug}:themeJson", theme_json["url"]))
            locale_json = artifacts.get("localeJson")
            if isinstance(locale_json, dict) and isinstance(locale_json.get("url"), str):
                urls.append((f"{section}/{slug}:localeJson", locale_json["url"]))
            manifest_url = artifacts.get("manifestUrl")
            if isinstance(manifest_url, str):
                urls.append((f"{section}/{slug}:manifestUrl", manifest_url))
    return urls


def verify_live_urls(
    doc: dict[str, Any],
    *,
    timeout: float = 15.0,
    retries: int = 2,
    opener: urllib.request.OpenerDirector | None = None,
) -> list[str]:
    """Perform HTTP HEAD checks verifying published artifact download URLs return 200 or 302."""
    targets = collect_published_download_urls(doc)
    if opener is None:
        opener = urllib.request.build_opener(_NoRedirectHandler())

    errors: list[str] = []
    for label, url in targets:
        last_err: str | None = None
        for attempt in range(retries + 1):
            req = urllib.request.Request(
                url,
                method="HEAD",
                headers={"User-Agent": "fdbase-registry-verifier/1.0"},
            )
            status_code: int | None = None
            location = ""
            try:
                with opener.open(req, timeout=timeout) as resp:
                    status_code = getattr(resp, "status", None) or resp.getcode()
                    location = resp.headers.get("Location", "")
            except urllib.error.HTTPError as exc:
                status_code = exc.code
                location = exc.headers.get("Location", "") if exc.headers else ""
                exc.close()
            except Exception as exc:
                last_err = f"{label}: HEAD {url} network error: {exc}"
                if attempt < retries:
                    time.sleep(0.5 * (attempt + 1))
                    continue
                break

            if status_code == 200:
                last_err = None
                break
            if status_code == 302:
                if location and not location.startswith("https://"):
                    last_err = f"{label}: HEAD {url} returned 302 to non-HTTPS Location '{location}'"
                else:
                    last_err = None
                break
            if status_code is not None and status_code >= 500 and attempt < retries:
                last_err = f"{label}: HEAD {url} returned transient HTTP {status_code}"
                time.sleep(0.5 * (attempt + 1))
                continue
            last_err = f"{label}: HEAD {url} returned HTTP {status_code} (expected 200 or 302)"
            break

        if last_err:
            errors.append(last_err)
    return errors


def _detect_git_revision(repo_root: Path) -> str:
    env_sha = os.environ.get("GITHUB_SHA", "").strip()
    if env_sha:
        return env_sha[:12]
    try:
        out = subprocess.check_output(
            ["git", "-C", str(repo_root), "rev-parse", "--short=12", "HEAD"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        if out:
            return out
    except Exception:
        pass
    return "uncommitted"


def _detect_deterministic_timestamp(repo_root: Path) -> str:
    override = os.environ.get("REGISTRY_GENERATED_AT", "").strip()
    if override:
        return override
    try:
        out = subprocess.check_output(
            ["git", "-C", str(repo_root), "log", "-1", "--format=%cI"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        if out:
            return out.replace("+00:00", "Z")
    except Exception:
        pass
    return "1970-01-01T00:00:00Z"


def _parse_iso8601_utc(value: str, field: str) -> datetime:
    if not isinstance(value, str) or not value.strip():
        raise ValidationError([f"{field}: must be a non-empty ISO-8601 timestamp string"])
    raw = value.strip()
    normalized = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    try:
        dt = datetime.fromisoformat(normalized)
    except ValueError as exc:
        raise ValidationError([f"{field}: invalid ISO-8601 timestamp '{value}': {exc}"]) from exc
    if dt.tzinfo is None:
        raise ValidationError([f"{field}: timestamp '{value}' must include timezone (UTC 'Z' or offset)"])
    return dt.astimezone(timezone.utc)


def _compute_expires_at(
    generated_at: str,
    *,
    expires_days: int = DEFAULT_EXPIRES_DAYS,
    explicit_expires_at: str | None = None,
) -> str:
    gen_dt = _parse_iso8601_utc(generated_at, "generatedAt")
    env_override = os.environ.get("REGISTRY_EXPIRES_AT", "").strip()
    chosen_explicit = explicit_expires_at.strip() if isinstance(explicit_expires_at, str) and explicit_expires_at.strip() else env_override
    if chosen_explicit:
        exp_dt = _parse_iso8601_utc(chosen_explicit, "expiresAt")
        if exp_dt <= gen_dt:
            raise ValidationError(
                [f"expiresAt: '{chosen_explicit}' must be strictly after generatedAt '{generated_at}'"]
            )
        return exp_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    if not _is_strict_int(expires_days) or expires_days <= 0:
        raise ValidationError([f"expiresDays: must be a positive integer, got {expires_days!r}"])
    return (gen_dt + timedelta(days=expires_days)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _extract_entry_sha256s(entry: dict[str, Any]) -> list[str]:
    digests: list[str] = []
    artifacts = entry.get("artifacts")
    if not isinstance(artifacts, dict):
        return digests
    fdbpkg = artifacts.get("fdbpkg")
    if isinstance(fdbpkg, dict):
        if isinstance(fdbpkg.get("sha256"), str) and SHA256_RE.match(fdbpkg["sha256"]):
            digests.append(fdbpkg["sha256"])
        else:
            for arch in sorted(fdbpkg.keys()):
                asset = fdbpkg[arch]
                if isinstance(asset, dict) and isinstance(asset.get("sha256"), str) and SHA256_RE.match(asset["sha256"]):
                    digests.append(asset["sha256"])
    theme_json = artifacts.get("themeJson")
    if isinstance(theme_json, dict) and isinstance(theme_json.get("sha256"), str) and SHA256_RE.match(theme_json["sha256"]):
        digests.append(theme_json["sha256"])
    locale_json = artifacts.get("localeJson")
    if isinstance(locale_json, dict) and isinstance(locale_json.get("sha256"), str) and SHA256_RE.match(locale_json["sha256"]):
        digests.append(locale_json["sha256"])
    oci = artifacts.get("oci")
    if isinstance(oci, dict) and isinstance(oci.get("digest"), str) and OCI_DIGEST_RE.match(oci["digest"]):
        digests.append(oci["digest"].split(":", 1)[1])
    return sorted(set(digests))


def _normalize_revoked_key_ids(revoked_key_ids: list[str] | None) -> list[str]:
    if revoked_key_ids is None:
        return []
    if not isinstance(revoked_key_ids, list):
        raise ValidationError(["revokedKeyIds: must be a list of key ID strings"])
    errors: list[str] = []
    cleaned: set[str] = set()
    for idx, kid in enumerate(revoked_key_ids):
        if not isinstance(kid, str) or not KEY_ID_RE.match(kid.strip()):
            errors.append(f"revokedKeyIds[{idx}]: invalid key ID '{kid}'")
            continue
        cleaned.add(kid.strip())
    if errors:
        raise ValidationError(errors)
    return sorted(cleaned)


def _normalize_yanked_packages(yanked_packages: dict[str, str] | None) -> dict[str, str]:
    if yanked_packages is None:
        return {}
    if not isinstance(yanked_packages, dict):
        raise ValidationError(["yankedPackages: must be an object mapping 64-hex sha256 to reason string"])
    errors: list[str] = []
    out: dict[str, str] = {}
    for sha, reason in yanked_packages.items():
        if not isinstance(sha, str) or not SHA256_RE.match(sha):
            errors.append(f"yankedPackages: key '{sha}' must be a lowercase 64-hex sha256")
            continue
        if not isinstance(reason, str) or not reason.strip():
            errors.append(f"yankedPackages[{sha}]: reason must be a non-empty string")
            continue
        out[sha] = reason.strip()
    if errors:
        raise ValidationError(errors)
    return dict(sorted(out.items()))


def _load_prev_seq_doc(repo_root: Path, prev_index_path: Path | None) -> tuple[dict[str, Any] | None, int]:
    """Load previous index/pointer document and return (doc, prev_seq). Fail-closed when prev_index_path is explicit."""
    if prev_index_path is not None:
        if not prev_index_path.is_file():
            raise ValidationError([f"prevIndex ({prev_index_path}): file does not exist"])
        candidate = prev_index_path
    else:
        candidate = repo_root / "dist" / "index.json"
        if not candidate.is_file():
            return None, 0

    try:
        prev_doc = json.loads(candidate.read_text(encoding="utf-8"))
    except Exception as exc:
        if prev_index_path is not None:
            raise ValidationError([f"prevIndex ({candidate}): invalid JSON: {exc}"]) from exc
        return None, 0

    if not isinstance(prev_doc, dict):
        if prev_index_path is not None:
            raise ValidationError([f"prevIndex ({candidate}): top-level JSON must be an object"])
        return None, 0

    if "seq" not in prev_doc:
        return prev_doc, 0

    raw_prev_seq = prev_doc.get("seq")
    if not _is_strict_int(raw_prev_seq) or raw_prev_seq < 1:
        if prev_index_path is not None:
            raise ValidationError([f"prevIndex ({candidate}): invalid seq {raw_prev_seq!r} (must be integer >= 1)"])
        return prev_doc, 0
    return prev_doc, raw_prev_seq


def _resolve_seq(
    repo_root: Path,
    content_sha256: str,
    *,
    generated_at: str = "",
    expires_at: str = "",
    source_revision: str = "",
    explicit_seq: int | None = None,
    prev_index_path: Path | None = None,
    bump_seq: bool = False,
) -> int:
    prev_doc, prev_seq = _load_prev_seq_doc(repo_root, prev_index_path)

    if explicit_seq is not None:
        if not _is_strict_int(explicit_seq) or explicit_seq < 1:
            raise ValidationError([f"seq: must be a positive integer >= 1, got {explicit_seq!r}"])
        if prev_index_path is not None and prev_seq >= 1 and explicit_seq <= prev_seq:
            raise ValidationError(
                [f"seq: explicit seq {explicit_seq} must be strictly greater than previous seq {prev_seq}"]
            )
        return explicit_seq

    env_seq = os.environ.get("REGISTRY_INDEX_SEQ", "").strip()
    if env_seq:
        try:
            parsed = int(env_seq)
        except ValueError as exc:
            raise ValidationError([f"REGISTRY_INDEX_SEQ: must be a positive integer, got '{env_seq}'"]) from exc
        if parsed < 1:
            raise ValidationError([f"REGISTRY_INDEX_SEQ: must be >= 1, got {parsed}"])
        if prev_index_path is not None and prev_seq >= 1 and parsed <= prev_seq:
            raise ValidationError(
                [f"REGISTRY_INDEX_SEQ: {parsed} must be strictly greater than previous seq {prev_seq}"]
            )
        return parsed

    if prev_doc is not None:
        if bump_seq:
            return prev_seq + 1
        prev_sha = prev_doc.get("contentSha256")
        if prev_sha != content_sha256 or prev_seq < 1:
            return prev_seq + 1
        # Any change to signed payload metadata (generatedAt / expiresAt / sourceRevision)
        # produces distinct signed bytes and MUST strictly increment seq.
        prev_gen = prev_doc.get("generatedAt")
        if isinstance(prev_gen, str) and generated_at and prev_gen != generated_at:
            return prev_seq + 1
        prev_exp = prev_doc.get("expiresAt")
        if isinstance(prev_exp, str) and expires_at and prev_exp != expires_at:
            return prev_seq + 1
        prev_rev = prev_doc.get("sourceRevision")
        if isinstance(prev_rev, str) and source_revision and prev_rev != source_revision:
            return prev_seq + 1
        return prev_seq
    return 1


def compute_snapshot_sha256(payload: bytes) -> str:
    """Compute the immutable snapshot address digest directly over serialized dist/index.json bytes."""
    return hashlib.sha256(payload).hexdigest()


def validate_index_document(doc: dict[str, Any]) -> list[str]:
    """Validate top-level TUF-Lite freeze-protection & revocation fields on an index document."""
    errors: list[str] = []
    if not isinstance(doc, dict):
        return ["index: top-level JSON must be an object"]

    seq = doc.get("seq")
    if not _is_strict_int(seq) or seq < 1:
        errors.append(f"index.seq: must be a monotonically increasing integer >= 1, got {seq!r}")

    gen_dt: datetime | None = None
    try:
        gen_dt = _parse_iso8601_utc(doc.get("generatedAt", ""), "index.generatedAt")
    except ValidationError as exc:
        errors.extend(exc.errors)

    expires_raw = doc.get("expiresAt")
    if not isinstance(expires_raw, str) or not expires_raw.endswith("Z"):
        errors.append(f"index.expiresAt: must be a UTC ISO-8601 string ending with 'Z', got {expires_raw!r}")
    else:
        try:
            exp_dt = _parse_iso8601_utc(expires_raw, "index.expiresAt")
            if gen_dt is not None and exp_dt <= gen_dt:
                errors.append("index.expiresAt: must be strictly after index.generatedAt")
        except ValidationError as exc:
            errors.extend(exc.errors)

    revoked_keys = doc.get("revokedKeyIds")
    if not isinstance(revoked_keys, list):
        errors.append("index.revokedKeyIds: must be a list of key ID strings")
    else:
        seen_kids: set[str] = set()
        for idx, kid in enumerate(revoked_keys):
            if not isinstance(kid, str) or not KEY_ID_RE.match(kid):
                errors.append(f"index.revokedKeyIds[{idx}]: invalid key ID '{kid}'")
            elif kid in seen_kids:
                errors.append(f"index.revokedKeyIds[{idx}]: duplicate key ID '{kid}'")
            else:
                seen_kids.add(kid)

    yanked = doc.get("yankedPackages")
    if not isinstance(yanked, dict):
        errors.append("index.yankedPackages: must be an object mapping 64-hex sha256 to reason string")
    else:
        for sha, reason in yanked.items():
            if not isinstance(sha, str) or not SHA256_RE.match(sha):
                errors.append(f"index.yankedPackages: key '{sha}' must be a lowercase 64-hex sha256")
            if not isinstance(reason, str) or not reason.strip():
                errors.append(f"index.yankedPackages[{sha}]: reason must be a non-empty string")

    if "snapshotUrl" in doc and doc["snapshotUrl"] is not None:
        errors.append(
            "index.snapshotUrl: self-referential snapshotUrl must live only in latest.json pointer, not index.json"
        )

    return errors


def validate_pointer_document(pointer: dict[str, Any], index_bytes: bytes | None = None) -> list[str]:
    """Validate atomic TUF-Lite pointer manifest and optional byte bijection against index.json."""
    errors: list[str] = []
    if not isinstance(pointer, dict):
        return ["pointer: top-level JSON must be an object"]
    if pointer.get("schemaVersion") != POINTER_SCHEMA_VERSION:
        errors.append(f"pointer.schemaVersion: must be '{POINTER_SCHEMA_VERSION}'")
    seq = pointer.get("seq")
    if not _is_strict_int(seq) or seq < 1:
        errors.append(f"pointer.seq: must be a positive integer >= 1, got {seq!r}")
    content_sha = pointer.get("contentSha256")
    if not isinstance(content_sha, str) or not SHA256_RE.match(content_sha):
        errors.append("pointer.contentSha256: must be a lowercase 64-hex sha256")
    snapshot_sha = pointer.get("snapshotSha256")
    if not isinstance(snapshot_sha, str) or not SHA256_RE.match(snapshot_sha):
        errors.append("pointer.snapshotSha256: must be a lowercase 64-hex sha256")
    snap_url = pointer.get("snapshotUrl")
    _check_https_url(snap_url, "pointer.snapshotUrl", errors, strict_origins=False)
    if isinstance(snap_url, str) and isinstance(snapshot_sha, str) and SHA256_RE.match(snapshot_sha):
        expected_suffix = f"/snapshots/{snapshot_sha}/index.json"
        if not snap_url.endswith(expected_suffix):
            errors.append(f"pointer.snapshotUrl: must end with '{expected_suffix}'")
    sig_url = pointer.get("snapshotSignatureUrl")
    if isinstance(snap_url, str) and sig_url != f"{snap_url}.sig":
        errors.append("pointer.snapshotSignatureUrl: must equal '<snapshotUrl>.sig'")
    sig = pointer.get("signature")
    if not isinstance(sig, str) or not sig.strip():
        errors.append("pointer.signature: must be a non-empty base64 Ed25519 signature")
    if index_bytes is not None and isinstance(snapshot_sha, str):
        actual_sha = compute_snapshot_sha256(index_bytes)
        if actual_sha != snapshot_sha:
            errors.append(
                f"pointer.snapshotSha256: mismatch (pointer={snapshot_sha} vs index_bytes={actual_sha})"
            )
    return errors


def build_pointer_document(
    doc: dict[str, Any],
    signature_b64: str,
    *,
    payload: bytes | None = None,
) -> dict[str, Any]:
    """Build atomic TUF-Lite pointer manifest referencing the byte-addressed immutable snapshot + inline Ed25519 signature."""
    if not isinstance(signature_b64, str) or not signature_b64.strip():
        raise ValidationError(["pointer: signature_b64 must be a non-empty base64 Ed25519 signature"])
    index_bytes = payload if payload is not None else serialize_index(doc)
    snapshot_sha256 = compute_snapshot_sha256(index_bytes)
    registry_url = str(doc.get("registry") or "https://fdbase.com/registry/index.json").strip()
    registry_base = registry_url.rsplit("/", 1)[0]
    snapshot_url = f"{registry_base}/snapshots/{snapshot_sha256}/index.json"
    pointer = {
        "schemaVersion": POINTER_SCHEMA_VERSION,
        "seq": doc["seq"],
        "generatedAt": doc["generatedAt"],
        "expiresAt": doc["expiresAt"],
        "contentSha256": doc["contentSha256"],
        "snapshotSha256": snapshot_sha256,
        "snapshotUrl": snapshot_url,
        "snapshotSignatureUrl": f"{snapshot_url}.sig",
        "signature": signature_b64.strip(),
        "revokedKeyIds": doc["revokedKeyIds"],
        "yankedPackages": doc["yankedPackages"],
    }
    pointer_errors = validate_pointer_document(pointer, index_bytes)
    if pointer_errors:
        raise ValidationError(pointer_errors)
    return pointer


def build_index_document(
    repo_root: Path,
    *,
    strict_origins: bool = True,
    seq: int | None = None,
    prev_index_path: Path | None = None,
    bump_seq: bool = False,
    expires_days: int = DEFAULT_EXPIRES_DAYS,
    expires_at: str | None = None,
    revoked_key_ids: list[str] | None = None,
    yanked_packages: dict[str, str] | None = None,
) -> dict[str, Any]:
    entries_root = repo_root / "entries"
    grouped = load_and_validate_entries(entries_root, strict_origins=strict_origins)
    presets = load_and_validate_presets(
        repo_root / "presets",
        known_plugin_slugs={e["slug"] for e in grouped["plugins"]},
        known_template_slugs={e["slug"] for e in grouped["templates"]},
        known_theme_slugs={e["slug"] for e in grouped["themes"]},
    )
    all_entries = grouped["plugins"] + grouped["templates"] + grouped["themes"] + grouped["locales"]

    normalized_revoked = _normalize_revoked_key_ids(revoked_key_ids)
    merged_yanked = _normalize_yanked_packages(yanked_packages)
    for entry in all_entries:
        if entry.get("yanked") is True:
            reason = str(entry.get("revokedReason") or "yanked").strip() or "yanked"
            for digest in _extract_entry_sha256s(entry):
                merged_yanked.setdefault(digest, reason)
    merged_yanked = dict(sorted(merged_yanked.items()))

    canonical_payload: dict[str, Any] = {
        "plugins": grouped["plugins"],
        "templates": grouped["templates"],
        "themes": grouped["themes"],
    }
    if grouped["locales"]:
        canonical_payload["locales"] = grouped["locales"]
    if presets:
        canonical_payload["presets"] = presets
    if normalized_revoked:
        canonical_payload["revokedKeyIds"] = normalized_revoked
    if merged_yanked:
        canonical_payload["yankedPackages"] = merged_yanked
    canonical_entries = json.dumps(
        canonical_payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")
    content_sha256 = hashlib.sha256(canonical_entries).hexdigest()

    published_count = sum(1 for e in all_entries if e.get("status") == "published")
    source_revision = _detect_git_revision(repo_root)
    generated_at = _detect_deterministic_timestamp(repo_root)
    computed_expires_at = _compute_expires_at(
        generated_at,
        expires_days=expires_days,
        explicit_expires_at=expires_at,
    )
    resolved_seq = _resolve_seq(
        repo_root,
        content_sha256,
        generated_at=generated_at,
        expires_at=computed_expires_at,
        source_revision=source_revision,
        explicit_seq=seq,
        prev_index_path=prev_index_path,
        bump_seq=bump_seq,
    )
    registry_url = "https://fdbase.com/registry/index.json"

    doc = {
        "schemaVersion": INDEX_SCHEMA_VERSION,
        "registry": registry_url,
        "repository": "https://github.com/fdbase/plugins",
        "sourceRevision": source_revision,
        "seq": resolved_seq,
        "generatedAt": generated_at,
        "expiresAt": computed_expires_at,
        "contentSha256": content_sha256,
        "revokedKeyIds": normalized_revoked,
        "yankedPackages": merged_yanked,
        "counts": {
            "plugins": len(grouped["plugins"]),
            "templates": len(grouped["templates"]),
            "themes": len(grouped["themes"]),
            "locales": len(grouped["locales"]),
            "presets": len(presets),
            "published": published_count,
            "total": len(all_entries),
        },
        "plugins": grouped["plugins"],
        "templates": grouped["templates"],
        "themes": grouped["themes"],
        "locales": grouped["locales"],
        "presets": presets,
    }
    index_errors = validate_index_document(doc)
    if index_errors:
        raise ValidationError(index_errors)
    return doc


def serialize_index(doc: dict[str, Any]) -> bytes:
    return (json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode("utf-8")


def _normalize_ed25519_key_to_pem(raw_key: str, *, is_private: bool) -> bytes:
    cleaned = raw_key.strip()
    if "-----BEGIN " in cleaned:
        return (cleaned + "\n").encode("utf-8")
    key_bytes: bytes
    if re.fullmatch(r"[0-9a-fA-F]{64}", cleaned):
        key_bytes = bytes.fromhex(cleaned)
    elif re.fullmatch(r"[0-9a-fA-F]{128}", cleaned) and is_private:
        key_bytes = bytes.fromhex(cleaned)[:32]
    else:
        key_bytes = base64.b64decode(cleaned)
    if len(key_bytes) == 64 and is_private:
        key_bytes = key_bytes[:32]
    if len(key_bytes) != 32:
        raise ValueError(f"Expected PEM or 32-byte raw Ed25519 key, got {len(key_bytes)} bytes")
    der = (ED25519_PKCS8_PREFIX if is_private else ED25519_SPKI_PREFIX) + key_bytes
    label = "PRIVATE KEY" if is_private else "PUBLIC KEY"
    b64 = base64.encodebytes(der).decode("ascii").strip()
    return f"-----BEGIN {label}-----\n{b64}\n-----END {label}-----\n".encode("ascii")


def derive_public_key_pem_ed25519(private_key_material: str) -> str:
    """Derive canonical RFC 8410 SPKI PEM public key from Ed25519 private key material."""
    pem = _normalize_ed25519_key_to_pem(private_key_material, is_private=True)
    with tempfile.TemporaryDirectory() as td:
        key_path = Path(td) / "priv.pem"
        key_path.write_bytes(pem)
        os.chmod(key_path, 0o600)
        res = subprocess.run(
            ["openssl", "pkey", "-in", str(key_path), "-pubout"],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        pub_pem = res.stdout.decode("ascii").strip() + "\n"
        if not pub_pem.startswith("-----BEGIN PUBLIC KEY-----\n"):
            raise RuntimeError("openssl failed to emit canonical SPKI PUBLIC KEY PEM")
        return pub_pem


def normalize_public_key_pem_ed25519(public_key_material: str) -> str:
    """Validate and normalize Ed25519 public key material (PEM, hex, or base64) to SPKI PEM."""
    pem = _normalize_ed25519_key_to_pem(public_key_material, is_private=False)
    with tempfile.TemporaryDirectory() as td:
        key_path = Path(td) / "pub.pem"
        key_path.write_bytes(pem)
        res = subprocess.run(
            ["openssl", "pkey", "-pubin", "-in", str(key_path), "-pubout"],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        pub_pem = res.stdout.decode("ascii").strip() + "\n"
        if not pub_pem.startswith("-----BEGIN PUBLIC KEY-----\n"):
            raise RuntimeError("openssl failed to emit canonical SPKI PUBLIC KEY PEM")
        return pub_pem


def sign_bytes_ed25519(payload: bytes, private_key_material: str) -> str:
    pem = _normalize_ed25519_key_to_pem(private_key_material, is_private=True)
    with tempfile.TemporaryDirectory() as td:
        key_path = Path(td) / "priv.pem"
        msg_path = Path(td) / "payload.bin"
        sig_path = Path(td) / "payload.sig"
        key_path.write_bytes(pem)
        os.chmod(key_path, 0o600)
        msg_path.write_bytes(payload)
        subprocess.run(
            [
                "openssl",
                "pkeyutl",
                "-sign",
                "-inkey",
                str(key_path),
                "-rawin",
                "-in",
                str(msg_path),
                "-out",
                str(sig_path),
            ],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        sig_bytes = sig_path.read_bytes()
        if len(sig_bytes) != 64:
            raise RuntimeError(f"unexpected Ed25519 signature length: {len(sig_bytes)}")
        return base64.b64encode(sig_bytes).decode("ascii")


def verify_bytes_ed25519(payload: bytes, signature_b64: str, public_key_material: str) -> bool:
    pem = _normalize_ed25519_key_to_pem(public_key_material, is_private=False)
    try:
        sig_bytes = base64.b64decode(signature_b64.strip(), validate=True)
    except Exception:
        return False
    if len(sig_bytes) != 64:
        return False
    with tempfile.TemporaryDirectory() as td:
        key_path = Path(td) / "pub.pem"
        msg_path = Path(td) / "payload.bin"
        sig_path = Path(td) / "payload.sig"
        key_path.write_bytes(pem)
        msg_path.write_bytes(payload)
        sig_path.write_bytes(sig_bytes)
        res = subprocess.run(
            [
                "openssl",
                "pkeyutl",
                "-verify",
                "-pubin",
                "-inkey",
                str(key_path),
                "-rawin",
                "-in",
                str(msg_path),
                "-sigfile",
                str(sig_path),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        return res.returncode == 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate and build FDBase signed registry index.json")
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument(
        "--check",
        action="store_true",
        help="Validate all entries and verify deterministic serialization",
    )
    parser.add_argument(
        "--verify-live-urls",
        action="store_true",
        help="Perform HTTP HEAD checks confirming published artifact download URLs return 200 or 302",
    )
    parser.add_argument(
        "--source-repos",
        type=str,
        default="",
        help="Optional comma-separated paths to source plugin repos (e.g. fdbase-plugins) for source-to-registry consistency checks",
    )
    parser.add_argument(
        "--strict-source-versions",
        action="store_true",
        help="When combined with --source-repos, also fail if registry entry version differs from source manifest version",
    )
    parser.add_argument(
        "--allow-custom-origins",
        action="store_true",
        help="Allow non-official HTTPS/OCI origins (intended only for self-hosted enterprise mirror forks)",
    )
    parser.add_argument("--seq", type=int, default=None, help="Explicit monotonically increasing TUF-Lite index seq (>= 1)")
    parser.add_argument(
        "--prev-index",
        type=Path,
        default=None,
        help="Optional previous index.json path used to compute monotonic seq (defaults to dist/index.json if present)",
    )
    parser.add_argument(
        "--bump-seq",
        action="store_true",
        help="Force incrementing seq from previous index even when contentSha256 is unchanged (e.g. expiresAt renewal)",
    )
    parser.add_argument(
        "--expires-days",
        type=int,
        default=DEFAULT_EXPIRES_DAYS,
        help=f"Days after generatedAt until expiresAt (default: {DEFAULT_EXPIRES_DAYS})",
    )
    parser.add_argument("--expires-at", type=str, default=None, help="Explicit UTC ISO-8601 expiresAt timestamp")
    parser.add_argument(
        "--revoked-key-ids",
        type=str,
        default="",
        help="Optional comma-separated list of revoked signing key IDs",
    )
    parser.add_argument(
        "--yanked-packages",
        type=Path,
        default=None,
        help="Optional JSON file mapping yanked 64-hex package sha256 to revocation reason",
    )
    parser.add_argument("--out", type=Path, help="Write deterministic index.json to this path")
    parser.add_argument(
        "--sign-out",
        type=Path,
        help="Write base64 Ed25519 signature to this path (uses --private-key or REGISTRY_SIGNING_PRIVATE_KEY)",
    )
    parser.add_argument(
        "--pointer-out",
        type=Path,
        help="Write atomic TUF-Lite pointer JSON (with snapshotUrl + inline Ed25519 signature) to this path",
    )
    parser.add_argument(
        "--public-key-out",
        type=Path,
        help=(
            "Write canonical SPKI PEM Ed25519 public key to this path "
            "(derived from --private-key/REGISTRY_SIGNING_PRIVATE_KEY, or normalized from --public-key/REGISTRY_SIGNING_PUBLIC_KEY)"
        ),
    )
    parser.add_argument("--private-key", type=Path, help="Path to Ed25519 private key PEM/raw file")
    parser.add_argument("--verify", type=Path, help="Verify an existing index.json payload file")
    parser.add_argument("--signature", type=Path, help="Path to base64 Ed25519 signature file for --verify")
    parser.add_argument("--public-key", type=Path, help="Path to Ed25519 public key PEM/raw file for --verify or --public-key-out")
    args = parser.parse_args(argv)

    if args.verify:
        if not args.signature or not args.public_key:
            print("ERROR: --verify requires --signature and --public-key", file=sys.stderr)
            return 2
        ok = verify_bytes_ed25519(
            args.verify.read_bytes(),
            args.signature.read_text(encoding="utf-8"),
            args.public_key.read_text(encoding="utf-8"),
        )
        if not ok:
            print("SIGNATURE VERIFICATION FAILED", file=sys.stderr)
            return 1
        print(f"REGISTRY_SIG_OK: verified {args.verify}")
        return 0

    strict_origins = not args.allow_custom_origins
    revoked_list = [k.strip() for k in args.revoked_key_ids.split(",") if k.strip()] if args.revoked_key_ids else []
    yanked_map: dict[str, str] | None = None
    if args.yanked_packages is not None:
        try:
            loaded_yanked = json.loads(args.yanked_packages.read_text(encoding="utf-8"))
        except Exception as exc:
            print(f"ERROR: failed to read --yanked-packages file {args.yanked_packages}: {exc}", file=sys.stderr)
            return 2
        yanked_map = loaded_yanked

    # Whenever generating a new signed payload (--sign-out / --pointer-out), strictly
    # increment seq over any previous index so re-signed payloads never reuse an old seq.
    effective_bump_seq = bool(args.bump_seq or args.sign_out or args.pointer_out)

    build_kwargs: dict[str, Any] = {
        "strict_origins": strict_origins,
        "seq": args.seq,
        "prev_index_path": args.prev_index,
        "bump_seq": effective_bump_seq,
        "expires_days": args.expires_days,
        "expires_at": args.expires_at,
        "revoked_key_ids": revoked_list,
        "yanked_packages": yanked_map,
    }

    try:
        doc = build_index_document(args.repo_root, **build_kwargs)
    except ValidationError as exc:
        print("REGISTRY_VALIDATION_FAILED:", file=sys.stderr)
        for err in exc.errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    payload = serialize_index(doc)
    snapshot_sha256 = compute_snapshot_sha256(payload)

    if args.check:
        payload2 = serialize_index(build_index_document(args.repo_root, **build_kwargs))
        if payload != payload2:
            print("ERROR: non-deterministic index serialization detected", file=sys.stderr)
            return 1
        c = doc["counts"]
        print(
            f"REGISTRY_CHECK_PASS: {c['total']} entries "
            f"({c['plugins']} plugins, {c['templates']} templates, {c['themes']} themes, "
            f"{c.get('locales', 0)} locales, {c.get('presets', 0)} presets; "
            f"{c['published']}/{c['total']} published), "
            f"seq={doc['seq']}, expiresAt={doc['expiresAt']}, "
            f"sha256={doc['contentSha256'][:16]}, snapshotSha256={snapshot_sha256[:16]}"
        )

    if args.source_repos.strip():
        roots = [Path(p.strip()) for p in args.source_repos.split(",") if p.strip()]
        consistency_errors = validate_source_consistency(
            doc.get("plugins", []),
            roots,
            strict_versions=args.strict_source_versions,
        )
        if consistency_errors:
            print("REGISTRY_SOURCE_CONSISTENCY_FAILED:", file=sys.stderr)
            for err in consistency_errors:
                print(f"  - {err}", file=sys.stderr)
            return 1
        print(f"REGISTRY_SOURCE_CONSISTENCY_PASS: verified against {len(roots)} source repo(s)")

    if args.verify_live_urls:
        url_errors = verify_live_urls(doc)
        if url_errors:
            print("REGISTRY_LIVE_URL_CHECK_FAILED:", file=sys.stderr)
            for err in url_errors:
                print(f"  - {err}", file=sys.stderr)
            return 1
        checked = len(collect_published_download_urls(doc))
        print(f"REGISTRY_LIVE_URLS_PASS: verified {checked} published artifact download URLs (HTTP 200/302)")

    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_bytes(payload)
        print(f"WROTE_INDEX: {args.out} ({len(payload)} bytes)")

    private_key_material = ""
    if args.sign_out or args.pointer_out or args.public_key_out:
        if args.private_key:
            private_key_material = args.private_key.read_text(encoding="utf-8")
        else:
            private_key_material = os.environ.get("REGISTRY_SIGNING_PRIVATE_KEY", "")

    sig_b64: str | None = None
    if args.sign_out or args.pointer_out:
        if not private_key_material.strip():
            print(
                "ERROR: --sign-out/--pointer-out requested but neither --private-key nor REGISTRY_SIGNING_PRIVATE_KEY is set",
                file=sys.stderr,
            )
            return 2
        sig_b64 = sign_bytes_ed25519(payload, private_key_material)

    if args.sign_out and sig_b64 is not None:
        args.sign_out.parent.mkdir(parents=True, exist_ok=True)
        args.sign_out.write_text(sig_b64 + "\n", encoding="utf-8")
        print(f"WROTE_SIGNATURE: {args.sign_out}")

    if args.pointer_out and sig_b64 is not None:
        pointer_doc = build_pointer_document(doc, sig_b64, payload=payload)
        pointer_payload = serialize_index(pointer_doc)
        args.pointer_out.parent.mkdir(parents=True, exist_ok=True)
        args.pointer_out.write_bytes(pointer_payload)
        print(f"WROTE_POINTER: {args.pointer_out} ({len(pointer_payload)} bytes)")

    if args.public_key_out:
        expected_pub_material = ""
        if args.public_key:
            expected_pub_material = args.public_key.read_text(encoding="utf-8")
        else:
            expected_pub_material = os.environ.get("REGISTRY_SIGNING_PUBLIC_KEY", "")

        if private_key_material.strip():
            pub_pem = derive_public_key_pem_ed25519(private_key_material)
            if expected_pub_material.strip():
                expected_pem = normalize_public_key_pem_ed25519(expected_pub_material)
                if pub_pem != expected_pem:
                    print(
                        "ERROR: derived Ed25519 public key does not match --public-key / REGISTRY_SIGNING_PUBLIC_KEY",
                        file=sys.stderr,
                    )
                    return 1
        elif expected_pub_material.strip():
            pub_pem = normalize_public_key_pem_ed25519(expected_pub_material)
        else:
            print(
                "ERROR: --public-key-out requested but neither --private-key/REGISTRY_SIGNING_PRIVATE_KEY "
                "nor --public-key/REGISTRY_SIGNING_PUBLIC_KEY is set",
                file=sys.stderr,
            )
            return 2

        if sig_b64 is not None and not verify_bytes_ed25519(payload, sig_b64, pub_pem):
            print("ERROR: self-verification failed for newly emitted signature and public key", file=sys.stderr)
            return 1

        args.public_key_out.parent.mkdir(parents=True, exist_ok=True)
        args.public_key_out.write_text(pub_pem, encoding="utf-8")
        print(f"WROTE_PUBLIC_KEY: {args.public_key_out}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
