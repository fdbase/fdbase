#!/usr/bin/env python3
"""Verify FDBase iOS release compliance for source manifests and exported TestFlight IPAs.

Enforces docs/IOS_CONSTITUTION.md §5.3, §6.1 & §7.1:
  1. PrivacyInfo.xcprivacy is present and valid (NSPrivacyTracking = false,
     Required Reason APIs CA92.1 / C617.1 / E174.1 declared).
  2. Info.plist sets ITSAppUsesNonExemptEncryption = false, registers `fdb` URL scheme,
     declares BGTaskSchedulerPermittedIdentifiers (`com.fdbase.mobile.refresh`), and
     keeps strict ATS (NSAllowsLocalNetworking = true, NO NSAllowsArbitraryLoads).
  3. Exported .ipa archive exists, contains Payload/*.app/Info.plist and
     Payload/*.app/PrivacyInfo.xcprivacy, and is strictly below the 25 MB budget
     (< 26,214,400 bytes by default).
"""

from __future__ import annotations

import argparse
from pathlib import Path
import plistlib
import sys
import zipfile

DEFAULT_MAX_IPA_BYTES = 25 * 1024 * 1024  # 25 MiB hard budget (IOS_CONSTITUTION §6.1)
REQUIRED_BG_TASK_ID = "com.fdbase.mobile.refresh"
REQUIRED_PRIVACY_APIS = {
    "NSPrivacyAccessedAPICategoryUserDefaults": "CA92.1",
    "NSPrivacyAccessedAPICategoryFileTimestamp": "C617.1",
    "NSPrivacyAccessedAPICategoryDiskSpace": "E174.1",
}


def validate_info_plist_bytes(raw: bytes, label: str, errors: list[str]) -> None:
    try:
        info = plistlib.loads(raw)
    except Exception as exc:
        errors.append(f"{label}: invalid plist ({exc})")
        return

    if not isinstance(info, dict):
        errors.append(f"{label}: root must be a dictionary")
        return

    if info.get("ITSAppUsesNonExemptEncryption") is not False:
        errors.append(
            f"{label}: ITSAppUsesNonExemptEncryption must be explicitly boolean false "
            f"(got {info.get('ITSAppUsesNonExemptEncryption')!r})"
        )

    bg_ids = info.get("BGTaskSchedulerPermittedIdentifiers", [])
    if not isinstance(bg_ids, list) or REQUIRED_BG_TASK_ID not in bg_ids:
        errors.append(
            f"{label}: BGTaskSchedulerPermittedIdentifiers must include {REQUIRED_BG_TASK_ID!r}"
        )

    url_types = info.get("CFBundleURLTypes", [])
    schemes: set[str] = set()
    if isinstance(url_types, list):
        for entry in url_types:
            if isinstance(entry, dict):
                for scheme in entry.get("CFBundleURLSchemes", []):
                    if isinstance(scheme, str):
                        schemes.add(scheme)
    if "fdb" not in schemes:
        errors.append(f"{label}: CFBundleURLSchemes must include 'fdb'")

    ats = info.get("NSAppTransportSecurity", {})
    if not isinstance(ats, dict):
        errors.append(f"{label}: NSAppTransportSecurity dictionary missing")
    else:
        if ats.get("NSAllowsLocalNetworking") is not True:
            errors.append(f"{label}: NSAppTransportSecurity.NSAllowsLocalNetworking must be true")
        if "NSAllowsArbitraryLoads" in ats:
            errors.append(f"{label}: NSAllowsArbitraryLoads is strictly forbidden")


def validate_privacy_manifest_bytes(raw: bytes, label: str, errors: list[str]) -> None:
    try:
        privacy = plistlib.loads(raw)
    except Exception as exc:
        errors.append(f"{label}: invalid plist ({exc})")
        return

    if not isinstance(privacy, dict):
        errors.append(f"{label}: root must be a dictionary")
        return

    if privacy.get("NSPrivacyTracking") is not False:
        errors.append(f"{label}: NSPrivacyTracking must be boolean false")

    declared: dict[str, set[str]] = {}
    for entry in privacy.get("NSPrivacyAccessedAPITypes", []):
        if isinstance(entry, dict):
            api_type = entry.get("NSPrivacyAccessedAPIType")
            reasons = entry.get("NSPrivacyAccessedAPITypeReasons", [])
            if isinstance(api_type, str) and isinstance(reasons, list):
                declared[api_type] = {r for r in reasons if isinstance(r, str)}

    for category, reason in REQUIRED_PRIVACY_APIS.items():
        if reason not in declared.get(category, set()):
            errors.append(f"{label}: missing Required Reason API {category} ({reason})")


def verify_source_manifests(repo_root: Path, errors: list[str]) -> None:
    info_path = repo_root / "App" / "Resources" / "Info.plist"
    privacy_path = repo_root / "App" / "Resources" / "PrivacyInfo.xcprivacy"

    if not info_path.is_file():
        errors.append(f"Missing source Info.plist at {info_path}")
    else:
        validate_info_plist_bytes(info_path.read_bytes(), "App/Resources/Info.plist", errors)

    if not privacy_path.is_file():
        errors.append(f"Missing source PrivacyInfo.xcprivacy at {privacy_path}")
    else:
        validate_privacy_manifest_bytes(
            privacy_path.read_bytes(), "App/Resources/PrivacyInfo.xcprivacy", errors
        )

    if not errors:
        print(
            "PASS: source manifests compliant "
            "(PrivacyInfo.xcprivacy, ITSAppUsesNonExemptEncryption=false, BGTaskSchedulerPermittedIdentifiers)"
        )


def verify_app_bundle(app_dir: Path, errors: list[str]) -> None:
    if not app_dir.is_dir():
        errors.append(f"App bundle directory does not exist: {app_dir}")
        return

    info_path = app_dir / "Info.plist"
    privacy_path = app_dir / "PrivacyInfo.xcprivacy"

    if not info_path.is_file():
        errors.append(f"Missing Info.plist inside app bundle: {app_dir.name}")
    else:
        validate_info_plist_bytes(info_path.read_bytes(), f"{app_dir.name}/Info.plist", errors)

    if not privacy_path.is_file():
        errors.append(f"Missing PrivacyInfo.xcprivacy inside app bundle: {app_dir.name}")
    else:
        validate_privacy_manifest_bytes(
            privacy_path.read_bytes(), f"{app_dir.name}/PrivacyInfo.xcprivacy", errors
        )


def verify_ipa(ipa_path: Path, max_ipa_bytes: int, errors: list[str]) -> None:
    if not ipa_path.is_file():
        errors.append(f"IPA file not found: {ipa_path}")
        return

    size_bytes = ipa_path.stat().st_size
    size_mb = size_bytes / (1024 * 1024)
    limit_mb = max_ipa_bytes / (1024 * 1024)
    if size_bytes >= max_ipa_bytes:
        errors.append(
            f"IPA size budget exceeded: {size_bytes} bytes ({size_mb:.2f} MiB) "
            f">= limit {max_ipa_bytes} bytes ({limit_mb:.2f} MiB)"
        )
    elif size_bytes == 0:
        errors.append("IPA archive is empty (0 bytes)")

    try:
        with zipfile.ZipFile(ipa_path, "r") as zf:
            names = zf.namelist()
            app_prefixes = sorted({
                f"Payload/{parts[1]}/"
                for name in names
                for parts in [name.split("/")]
                if len(parts) >= 3 and parts[0] == "Payload" and parts[1].endswith(".app")
            })
            if not app_prefixes:
                errors.append("IPA archive missing Payload/*.app bundle")
                return

            app_prefix = app_prefixes[0]
            info_member = f"{app_prefix}Info.plist"
            privacy_member = f"{app_prefix}PrivacyInfo.xcprivacy"

            if info_member not in names:
                errors.append(f"IPA archive missing {info_member}")
            else:
                validate_info_plist_bytes(zf.read(info_member), info_member, errors)

            if privacy_member not in names:
                errors.append(f"IPA archive missing {privacy_member}")
            else:
                validate_privacy_manifest_bytes(zf.read(privacy_member), privacy_member, errors)
    except zipfile.BadZipFile as exc:
        errors.append(f"IPA archive is not a valid zip file: {exc}")
        return

    if not errors:
        print(
            f"PASS: IPA verified ({size_mb:.2f} MiB < {limit_mb:.2f} MiB budget, "
            "PrivacyInfo.xcprivacy + ITSAppUsesNonExemptEncryption=false)"
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify FDBase iOS release manifests and exported IPA compliance"
    )
    parser.add_argument(
        "--source-manifests",
        action="store_true",
        help="Validate App/Resources/Info.plist and App/Resources/PrivacyInfo.xcprivacy",
    )
    parser.add_argument(
        "--app-bundle",
        type=Path,
        help="Validate an archived .app bundle directory (e.g. inside .xcarchive/Products/Applications/)",
    )
    parser.add_argument(
        "--ipa",
        type=Path,
        help="Validate an exported .ipa archive (PrivacyInfo, ITSAppUsesNonExemptEncryption, < 25 MB)",
    )
    parser.add_argument(
        "--max-ipa-bytes",
        type=int,
        default=DEFAULT_MAX_IPA_BYTES,
        help=f"Strict upper bound on IPA byte size (default: {DEFAULT_MAX_IPA_BYTES})",
    )
    args = parser.parse_args(argv)

    if not args.source_manifests and args.app_bundle is None and args.ipa is None:
        args.source_manifests = True

    repo_root = Path(__file__).resolve().parent.parent
    errors: list[str] = []

    if args.source_manifests:
        verify_source_manifests(repo_root, errors)
    if args.app_bundle is not None:
        verify_app_bundle(args.app_bundle, errors)
    if args.ipa is not None:
        verify_ipa(args.ipa, args.max_ipa_bytes, errors)

    if errors:
        print("FAILED iOS release bundle compliance check:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
