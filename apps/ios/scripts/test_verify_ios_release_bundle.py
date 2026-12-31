#!/usr/bin/env python3
"""Unit tests for scripts/verify-ios-release-bundle.py."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import plistlib
import tempfile
import unittest
import zipfile


def _load_verifier_module():
    script_path = Path(__file__).resolve().parent / "verify-ios-release-bundle.py"
    spec = importlib.util.spec_from_file_location("verify_ios_release_bundle", script_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


verifier = _load_verifier_module()


def _valid_info_plist() -> bytes:
    return plistlib.dumps(
        {
            "CFBundleIdentifier": "com.fdbase.mobile",
            "ITSAppUsesNonExemptEncryption": False,
            "BGTaskSchedulerPermittedIdentifiers": ["com.fdbase.mobile.refresh"],
            "CFBundleURLTypes": [{"CFBundleURLSchemes": ["fdb"]}],
            "NSAppTransportSecurity": {"NSAllowsLocalNetworking": True},
        }
    )


def _valid_privacy_plist() -> bytes:
    return plistlib.dumps(
        {
            "NSPrivacyTracking": False,
            "NSPrivacyAccessedAPITypes": [
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryUserDefaults",
                    "NSPrivacyAccessedAPITypeReasons": ["CA92.1"],
                },
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryFileTimestamp",
                    "NSPrivacyAccessedAPITypeReasons": ["C617.1"],
                },
                {
                    "NSPrivacyAccessedAPIType": "NSPrivacyAccessedAPICategoryDiskSpace",
                    "NSPrivacyAccessedAPITypeReasons": ["E174.1"],
                },
            ],
        }
    )


class VerifyIOSReleaseBundleTests(unittest.TestCase):
    def test_repo_source_manifests_pass(self) -> None:
        repo_root = Path(__file__).resolve().parent.parent
        errors: list[str] = []
        verifier.verify_source_manifests(repo_root, errors)
        self.assertEqual(errors, [])

    def test_valid_ipa_under_budget_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ipa = Path(tmp) / "FDBase.ipa"
            with zipfile.ZipFile(ipa, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                zf.writestr("Payload/FDBase.app/Info.plist", _valid_info_plist())
                zf.writestr("Payload/FDBase.app/PrivacyInfo.xcprivacy", _valid_privacy_plist())
                zf.writestr("Payload/FDBase.app/FDBase", b"binary-placeholder")

            errors: list[str] = []
            verifier.verify_ipa(ipa, verifier.DEFAULT_MAX_IPA_BYTES, errors)
            self.assertEqual(errors, [])

    def test_ipa_exceeding_size_budget_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ipa = Path(tmp) / "Oversized.ipa"
            with zipfile.ZipFile(ipa, "w", compression=zipfile.ZIP_STORED) as zf:
                zf.writestr("Payload/FDBase.app/Info.plist", _valid_info_plist())
                zf.writestr("Payload/FDBase.app/PrivacyInfo.xcprivacy", _valid_privacy_plist())
                zf.writestr("Payload/FDBase.app/FDBase", b"x" * 2048)

            errors: list[str] = []
            verifier.verify_ipa(ipa, max_ipa_bytes=1024, errors=errors)
            self.assertTrue(any("size budget exceeded" in err for err in errors))

    def test_ipa_missing_privacy_manifest_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ipa = Path(tmp) / "MissingPrivacy.ipa"
            with zipfile.ZipFile(ipa, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                zf.writestr("Payload/FDBase.app/Info.plist", _valid_info_plist())

            errors: list[str] = []
            verifier.verify_ipa(ipa, verifier.DEFAULT_MAX_IPA_BYTES, errors)
            self.assertTrue(any("PrivacyInfo.xcprivacy" in err for err in errors))

    def test_info_plist_missing_non_exempt_encryption_flag_fails(self) -> None:
        bad_info = plistlib.dumps(
            {
                "CFBundleIdentifier": "com.fdbase.mobile",
                "BGTaskSchedulerPermittedIdentifiers": ["com.fdbase.mobile.refresh"],
                "CFBundleURLTypes": [{"CFBundleURLSchemes": ["fdb"]}],
                "NSAppTransportSecurity": {"NSAllowsLocalNetworking": True},
            }
        )
        errors: list[str] = []
        verifier.validate_info_plist_bytes(bad_info, "Info.plist", errors)
        self.assertTrue(any("ITSAppUsesNonExemptEncryption" in err for err in errors))


if __name__ == "__main__":
    unittest.main()
