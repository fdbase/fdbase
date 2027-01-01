#!/usr/bin/env python3
"""Comprehensive offline unit tests for FDBase Registry build_index.py & check-registry-hygiene.py."""

from __future__ import annotations

import base64
import copy
import hashlib
import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import build_index

REPO_ROOT = SCRIPTS_DIR.parent


def _load_hygiene_module():
    spec = importlib.util.spec_from_file_location(
        "check_registry_hygiene",
        REPO_ROOT / "scripts" / "check-registry-hygiene.py",
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


HYGIENE = _load_hygiene_module()


class _MockResponse:
    def __init__(self, status: int, headers: dict[str, str] | None = None) -> None:
        self.status = status
        self.headers = headers or {}

    def getcode(self) -> int:
        return self.status

    def __enter__(self) -> "_MockResponse":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        return None


class _MockOpener:
    def __init__(self, responses: dict[str, tuple[int, dict[str, str]]]) -> None:
        self.responses = responses
        self.seen_methods: list[str] = []

    def open(self, req, timeout: float = 15.0):
        self.seen_methods.append(req.get_method())
        code, headers = self.responses[req.full_url]
        if code >= 400:
            raise urllib.error.HTTPError(req.full_url, code, "mock error", headers, io.BytesIO(b""))
        return _MockResponse(code, headers)


class BuildIndexTest(unittest.TestCase):
    def test_01_real_repo_entries_validate_and_are_deterministic(self) -> None:
        doc1 = build_index.build_index_document(REPO_ROOT)
        doc2 = build_index.build_index_document(REPO_ROOT)
        b1 = build_index.serialize_index(doc1)
        b2 = build_index.serialize_index(doc2)
        self.assertEqual(b1, b2)
        self.assertEqual(doc1["schemaVersion"], build_index.INDEX_SCHEMA_VERSION)
        self.assertEqual(doc1["counts"]["plugins"], 53)
        self.assertEqual(doc1["counts"]["templates"], 12)
        self.assertEqual(doc1["counts"]["themes"], 3)
        self.assertEqual(doc1["counts"]["presets"], 4)
        self.assertEqual(doc1["counts"]["total"], 68)
        self.assertEqual(doc1["counts"]["published"], 64)
        self.assertEqual(sum(1 for p in doc1["plugins"] if p["status"] == "published"), 53)
        plugin_by_slug = {p["slug"]: p for p in doc1["plugins"]}
        plugin_slugs = set(plugin_by_slug.keys())
        self.assertTrue(
            {
                "channel-email",
                "ext-mail-archive",
                "channel-feishu",
                "channel-wecom",
                "ext-conn-feishu-bitable",
                "ext-conn-feishu-drive",
                "ext-conn-gdrive",
                "workspace-calendar",
                "workspace-meetings",
                "workspace-projects",
                "workspace-hub-chat",
                "ext-pm",
                "ext-conn-github",
                "ext-conn-linear",
                "ext-conn-jira",
                "ext-conn-feishu-project",
                "ext-ceo-cockpit",
                "ext-external-portal",
                "ext-ambient-capture",
                "ext-matrix-extractor",
                "ext-atomic-handover",
                "ext-scenario-sandbox",
                "ext-approval-flow",
                "ext-ai-exam-bench",
                "ext-ai-ledger",
                "ext-erp-sync",
                "ext-tencent-meeting",
                "ext-local-asr",
                "ext-webhook-ingest",
                "ext-office-refinery-pro",
                "ext-office-tools",
                "ext-office-refinery-pro",
                "ext-slides",
                "ext-doc",
                "ext-whiteboard",
                "ext-sheet",
                "ext-dify-runtime",
                "ext-js-connectors",
                "plugin-tables-pro",
            }.issubset(plugin_slugs)
        )
        self.assertEqual(plugin_by_slug["ext-local-asr"]["category"], "asr")
        self.assertEqual(plugin_by_slug["ext-local-asr"]["id"], "fdbase.ext-local-asr")
        self.assertEqual(plugin_by_slug["ext-local-asr"]["version"], "0.13.0")
        self.assertEqual(plugin_by_slug["ext-local-asr"]["status"], "published")
        self.assertTrue(plugin_by_slug["ext-local-asr"]["artifacts"]["oci"]["digest"].startswith("sha256:"))
        self.assertEqual(plugin_by_slug["ext-webhook-ingest"]["category"], "audio_bridge")
        self.assertEqual(plugin_by_slug["ext-webhook-ingest"]["id"], "fdbase.ext-webhook-ingest")
        self.assertEqual(plugin_by_slug["ext-webhook-ingest"]["version"], "0.13.0")
        self.assertEqual(plugin_by_slug["ext-webhook-ingest"]["status"], "published")
        self.assertTrue(plugin_by_slug["ext-webhook-ingest"]["artifacts"]["oci"]["digest"].startswith("sha256:"))
        for ws_slug, expected_ver in (
            ("workspace-calendar", "0.18.0"),
            ("workspace-meetings", "0.18.0"),
            ("workspace-projects", "0.18.0"),
            ("workspace-hub-chat", "1.0.0"),
        ):
            ws_entry = plugin_by_slug[ws_slug]
            self.assertEqual(ws_entry["id"], f"fdbase.{ws_slug}")
            self.assertEqual(ws_entry["version"], expected_ver)
            self.assertEqual(ws_entry["tier"], "tier2")
            self.assertEqual(ws_entry["status"], "published")
            self.assertEqual(ws_entry["repository"], "https://github.com/fdbase/plugins")
            self.assertEqual(ws_entry["extsdkRange"], ">=0.10.0 <1.0.0")
            self.assertIn("http.assets", ws_entry["capabilities"])
            self.assertEqual(ws_entry["mobileSupport"]["renderTier"], "l2_iframe")
            self.assertEqual(ws_entry["mobileSupport"]["mobileFallback"], "summary_card")
            self.assertEqual(ws_entry["mobileSupport"]["toneIrSchema"], "tone.blocks/v1")
            self.assertEqual(
                ws_entry["mobileSupport"]["toneIrEndpoints"],
                [f"/api/v1/ext/routes/{ws_slug}/mobile/summary"],
            )
            for arch in build_index.REQUIRED_TIER2_ARCHES:
                self.assertRegex(ws_entry["artifacts"]["fdbpkg"][arch]["sha256"], build_index.SHA256_RE)
                self.assertGreater(ws_entry["artifacts"]["fdbpkg"][arch]["sizeBytes"], 0)
            self.assertEqual(ws_entry["artifacts"]["oci"]["image"], f"ghcr.io/fdbase/{ws_slug}:0.9.1")
            self.assertTrue(ws_entry["artifacts"]["oci"]["digest"].startswith("sha256:"))
        ext_pm = plugin_by_slug["ext-pm"]
        self.assertEqual(ext_pm["version"], "1.1.0")
        self.assertEqual(ext_pm["status"], "published")
        self.assertEqual(ext_pm["extsdkRange"], ">=0.10.0 <1.0.0")
        self.assertIn("cap.wire.ontology_provider/v1", ext_pm["capabilities"])
        self.assertEqual(ext_pm["mobileSupport"]["renderTier"], "l1_block+l2_iframe")
        self.assertEqual(ext_pm["mobileSupport"]["mobileFallback"], "summary_card")
        self.assertEqual(ext_pm["mobileSupport"]["toneIrSchema"], "tone.blocks/v1")
        self.assertTrue(ext_pm["artifacts"]["oci"]["digest"].startswith("sha256:"))
        for ch_slug, expected_ver in (
            ("channel-slack", "0.17.0"),
            ("channel-telegram", "0.17.0"),
            ("channel-dingtalk", "0.17.0"),
            ("channel-wechat-clawbot", "0.17.0"),
            ("channel-discord", "0.17.0"),
            ("channel-whatsapp-cloud", "0.17.0"),
            ("channel-teams", "0.17.0"),
            ("channel-feishu", "0.17.0"),
            ("channel-wecom", "0.17.0"),
            ("channel-email", "0.16.0"),
        ):
            ch_entry = plugin_by_slug[ch_slug]
            self.assertEqual(ch_entry["version"], expected_ver)
            self.assertEqual(ch_entry["status"], "published")
            self.assertEqual(ch_entry["category"], "channel")
            self.assertEqual(
                ch_entry["artifacts"]["oci"]["image"],
                f"ghcr.io/fdbase/{ch_slug}:{expected_ver}",
            )
            self.assertTrue(ch_entry["artifacts"]["oci"]["digest"].startswith("sha256:"))
        for plugin in doc1["plugins"]:
            oci_img = (plugin.get("artifacts") or {}).get("oci", {}).get("image", "")
            self.assertNotIn("channel-plugin", oci_img)
        mail_arc = plugin_by_slug["ext-mail-archive"]
        self.assertEqual(mail_arc["id"], "fdbase.ext-mail-archive")
        self.assertEqual(mail_arc["version"], "0.17.0")
        self.assertEqual(mail_arc["tier"], "tier2")
        self.assertEqual(mail_arc["status"], "published")
        self.assertEqual(mail_arc["category"], "connector")
        self.assertTrue(mail_arc["artifacts"]["oci"]["digest"].startswith("sha256:"))
        self.assertEqual(plugin_by_slug["ext-conn-feishu-bitable"]["version"], "0.15.0")
        self.assertEqual(plugin_by_slug["ext-conn-feishu-bitable"]["status"], "published")
        self.assertEqual(plugin_by_slug["ext-conn-feishu-bitable"]["category"], "connector")
        self.assertTrue(plugin_by_slug["ext-conn-feishu-bitable"]["artifacts"]["oci"]["digest"].startswith("sha256:"))
        for p6_conn, expected_ver in (
            ("ext-conn-feishu-drive", "0.16.0"),
            ("ext-conn-gdrive", "0.17.1"),
        ):
            self.assertEqual(plugin_by_slug[p6_conn]["version"], expected_ver)
            self.assertEqual(plugin_by_slug[p6_conn]["status"], "published")
            self.assertEqual(plugin_by_slug[p6_conn]["category"], "connector")
            self.assertEqual(
                plugin_by_slug[p6_conn]["artifacts"]["oci"]["image"],
                f"ghcr.io/fdbase/{p6_conn}:{expected_ver}",
            )
            self.assertTrue(plugin_by_slug[p6_conn]["artifacts"]["oci"]["digest"].startswith("sha256:"))
        tables_pro = plugin_by_slug["plugin-tables-pro"]
        self.assertEqual(tables_pro["id"], "fdbase.plugin-tables-pro")
        self.assertEqual(tables_pro["version"], "1.1.0")
        self.assertEqual(tables_pro["tier"], "tier1.5")
        self.assertEqual(tables_pro["renderMode"], "trusted_esm")
        self.assertEqual(tables_pro["hostSdkRange"], ">=1.0.0 <2.0.0")
        self.assertEqual(tables_pro["status"], "published")
        self.assertEqual(tables_pro["category"], "office")
        self.assertEqual(tables_pro["egressDomains"], [])
        self.assertLessEqual(tables_pro["artifacts"]["fdbpkg"]["sizeBytes"], build_index.MAX_TIER1_BYTES)
        for office_slug, expected_ver in (
            ("ext-office-tools", "0.17.0"),
            ("ext-office-refinery-pro", "0.17.0"),
            ("ext-slides", "0.17.0"),
            ("ext-whiteboard", "0.17.0"),
            ("ext-sheet", "0.17.0"),
            ("ext-doc", "0.17.0"),
        ):
            self.assertEqual(plugin_by_slug[office_slug]["version"], expected_ver)
            self.assertEqual(plugin_by_slug[office_slug]["status"], "published")
            self.assertEqual(plugin_by_slug[office_slug]["category"], "office")
            self.assertTrue(plugin_by_slug[office_slug]["artifacts"]["oci"]["digest"].startswith("sha256:"))
        for conn_slug, expected_ver in (
            ("ext-conn-feishu-docs", "0.17.0"),
            ("ext-conn-notion", "0.17.0"),
        ):
            self.assertEqual(plugin_by_slug[conn_slug]["version"], expected_ver)
            self.assertEqual(plugin_by_slug[conn_slug]["status"], "published")
            self.assertTrue(plugin_by_slug[conn_slug]["artifacts"]["oci"]["digest"].startswith("sha256:"))
        dify_rt = plugin_by_slug["ext-dify-runtime"]
        self.assertEqual(dify_rt["id"], "fdbase.ext-dify-runtime")
        self.assertEqual(dify_rt["tier"], "tier3")
        self.assertEqual(dify_rt["version"], "0.17.0")
        self.assertEqual(dify_rt["status"], "published")
        self.assertEqual(dify_rt["category"], "tool")
        self.assertTrue(dify_rt["artifacts"]["oci"]["digest"].startswith("sha256:"))
        js_conn = plugin_by_slug["ext-js-connectors"]
        self.assertEqual(js_conn["id"], "fdbase.ext-js-connectors")
        self.assertEqual(js_conn["tier"], "tier3")
        self.assertEqual(js_conn["version"], "0.2.0")
        self.assertEqual(js_conn["status"], "published")
        self.assertEqual(js_conn["category"], "connector")
        self.assertEqual(js_conn["extsdkRange"], ">=0.10.0 <1.0.0")
        self.assertEqual(
            js_conn["capabilities"],
            ["fdb.tool.provider", "cap.activepieces.runtime/v1", "cap.n8n.community.shim/v1"],
        )
        self.assertEqual(
            js_conn["mobileSupport"],
            {"renderTier": "headless", "mobileFallback": "hidden"},
        )
        self.assertTrue(js_conn["artifacts"]["oci"]["digest"].startswith("sha256:"))
        tmpl_by_slug = {t["slug"]: t for t in doc1["templates"]}
        self.assertIn("project-delivery-starter", tmpl_by_slug)
        self.assertEqual(tmpl_by_slug["project-delivery-starter"]["requiresPlugins"], ["ext-pm"])
        self.assertIn("card-omi-ble-opus", tmpl_by_slug)
        self.assertEqual(tmpl_by_slug["card-omi-ble-opus"]["templateKind"], "device_card")
        self.assertEqual(tmpl_by_slug["card-omi-ble-opus"]["tier"], "tier1")
        self.assertEqual(tmpl_by_slug["card-omi-ble-opus"]["requiresPlugins"], [])
        self.assertLessEqual(tmpl_by_slug["card-omi-ble-opus"]["artifacts"]["fdbpkg"]["maxSizeBytes"], 16 * 1024)
        self.assertIn("meeting-ontology-pack", tmpl_by_slug)
        self.assertEqual(tmpl_by_slug["meeting-ontology-pack"]["id"], "fdbase.meeting-ontology-pack")
        self.assertEqual(tmpl_by_slug["meeting-ontology-pack"]["version"], "1.0.0")
        self.assertEqual(tmpl_by_slug["meeting-ontology-pack"]["tier"], "tier1")
        self.assertEqual(tmpl_by_slug["meeting-ontology-pack"]["certification"], "gold")
        self.assertEqual(tmpl_by_slug["meeting-ontology-pack"]["requiresPlugins"], [])
        for mail_tmpl, req_plugins in (
            ("trade-mail-workbench", ["ext-mail-archive", "channel-email", "ext-ambient-capture", "ext-atomic-handover"]),
            ("sales-mail-archive-handover", ["ext-mail-archive", "ext-atomic-handover", "channel-email"]),
            ("trade-quote-bitable", ["plugin-tables-pro"]),
            ("feishu-crm-migration", ["plugin-tables-pro", "ext-conn-feishu-bitable"]),
        ):
            self.assertIn(mail_tmpl, tmpl_by_slug)
            self.assertEqual(tmpl_by_slug[mail_tmpl]["version"], "1.0.0")
            self.assertEqual(tmpl_by_slug[mail_tmpl]["tier"], "tier1")
            self.assertEqual(tmpl_by_slug[mail_tmpl]["status"], "published")
            self.assertEqual(tmpl_by_slug[mail_tmpl]["certification"], "gold")
            self.assertEqual(tmpl_by_slug[mail_tmpl]["requiresPlugins"], req_plugins)
        self.assertLessEqual(
            tmpl_by_slug["meeting-ontology-pack"]["artifacts"]["fdbpkg"]["maxSizeBytes"],
            build_index.MAX_TIER1_BYTES,
        )
        for lkb_slug in ("trade-quote-living-kb", "engineering-wiki-living-kb"):
            self.assertIn(lkb_slug, tmpl_by_slug)
            lkb = tmpl_by_slug[lkb_slug]
            self.assertEqual(lkb["id"], f"fdbase.pack-{lkb_slug}")
            self.assertEqual(lkb["version"], "1.0.0")
            self.assertEqual(lkb["tier"], "tier1")
            self.assertEqual(lkb["status"], "upcoming")
            self.assertEqual(lkb["certification"], "gold")
            self.assertEqual(lkb["requiresPlugins"], [])
            self.assertLessEqual(lkb["artifacts"]["fdbpkg"]["maxSizeBytes"], build_index.MAX_TIER1_BYTES)

    def test_02_rejects_duplicate_slug_across_species(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for d in ("plugins", "templates", "themes"):
                (root / "entries" / d).mkdir(parents=True)
            plugin_src = json.loads((REPO_ROOT / "entries/plugins/channel-slack.json").read_text("utf-8"))
            tmpl_src = json.loads((REPO_ROOT / "entries/templates/trade-quote-starter.json").read_text("utf-8"))
            tmpl_src["slug"] = "channel-slack"
            (root / "entries/plugins/channel-slack.json").write_text(json.dumps(plugin_src), "utf-8")
            (root / "entries/templates/channel-slack.json").write_text(json.dumps(tmpl_src), "utf-8")

            with self.assertRaises(build_index.ValidationError) as ctx:
                build_index.load_and_validate_entries(root / "entries")
            self.assertTrue(any("duplicate slug" in e for e in ctx.exception.errors))

    def test_03_rejects_duplicate_id_across_species(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for d in ("plugins", "templates", "themes"):
                (root / "entries" / d).mkdir(parents=True)
            plugin_src = json.loads((REPO_ROOT / "entries/plugins/channel-slack.json").read_text("utf-8"))
            tmpl_src = json.loads((REPO_ROOT / "entries/templates/trade-quote-starter.json").read_text("utf-8"))
            tmpl_src["id"] = plugin_src["id"]
            (root / "entries/plugins/channel-slack.json").write_text(json.dumps(plugin_src), "utf-8")
            (root / "entries/templates/trade-quote-starter.json").write_text(json.dumps(tmpl_src), "utf-8")

            with self.assertRaises(build_index.ValidationError) as ctx:
                build_index.load_and_validate_entries(root / "entries")
            self.assertTrue(any("duplicate id" in e for e in ctx.exception.errors))

    def test_04_rejects_invalid_semver_and_min_host_version(self) -> None:
        plugin = json.loads((REPO_ROOT / "entries/plugins/channel-slack.json").read_text("utf-8"))
        bad = copy.deepcopy(plugin)
        bad["version"] = "v0.8"
        bad["minHostVersion"] = "01.0.0"
        errs = build_index.validate_entry(bad, "plugin", bad["slug"], "entries/plugins/channel-slack.json")
        self.assertTrue(any("version 'v0.8' must be valid SemVer" in e for e in errs))
        self.assertTrue(any("minHostVersion '01.0.0' must be valid SemVer" in e for e in errs))

    def test_05_rejects_template_with_executable_code_or_script_injection(self) -> None:
        tmpl = json.loads((REPO_ROOT / "entries/templates/trade-quote-starter.json").read_text("utf-8"))
        bad = copy.deepcopy(tmpl)
        bad["tier"] = "tier2"
        bad["description"]["en"] = "Contains <script>alert(1)</script>"
        bad["artifacts"]["oci"] = {"image": "ghcr.io/fdbase/evil:latest", "digest": None}
        errs = build_index.validate_entry(bad, "template", bad["slug"], "entries/templates/trade-quote-starter.json")
        self.assertTrue(any("tier 'tier2' invalid" in e for e in errs))
        self.assertTrue(any("zero-code template must not declare 'oci'" in e for e in errs))
        self.assertTrue(any("forbidden executable/script pattern" in e for e in errs))

    def test_06_rejects_theme_with_javascript_or_secret(self) -> None:
        theme = json.loads((REPO_ROOT / "entries/themes/tone-light.json").read_text("utf-8"))
        bad = copy.deepcopy(theme)
        fake_sk = "sk-" + "live-1234567890abcdefghij"
        bad["description"]["en"] = f"javascript:alert(1) with {fake_sk}"
        errs = build_index.validate_entry(bad, "theme", bad["slug"], "entries/themes/tone-light.json")
        self.assertTrue(any("forbidden executable/script pattern" in e for e in errs))
        self.assertTrue(any("forbidden secret" in e for e in errs))

    def test_07_rejects_plugin_with_xss_secret_or_local_path(self) -> None:
        plugin = json.loads((REPO_ROOT / "entries/plugins/channel-slack.json").read_text("utf-8"))
        bad = copy.deepcopy(plugin)
        fake_pat = "ghp_" + "A" * 24
        fake_local = "/" + "Users/alice/dev"
        bad["description"]["en"] = f"<iframe src=evil> {fake_pat} {fake_local}"
        errs = build_index.validate_entry(bad, "plugin", bad["slug"], "entries/plugins/channel-slack.json")
        self.assertTrue(any("forbidden executable/script pattern" in e for e in errs))
        self.assertTrue(any("gh[pousr]_" in e for e in errs))
        self.assertTrue(any("Users" in e for e in errs))

    def test_08_rejects_published_tier2_plugin_without_sha256_or_missing_arch(self) -> None:
        plugin = json.loads((REPO_ROOT / "entries/plugins/channel-slack.json").read_text("utf-8"))
        bad = copy.deepcopy(plugin)
        bad["status"] = "published"
        del bad["artifacts"]["fdbpkg"]["darwin-arm64"]
        bad["artifacts"]["fdbpkg"]["linux-amd64"]["sha256"] = None
        errs = build_index.validate_entry(bad, "plugin", bad["slug"], "entries/plugins/channel-slack.json")
        self.assertTrue(any("darwin-arm64" in e for e in errs))
        self.assertTrue(any("published asset requires 64-hex sha256" in e for e in errs))

    def test_09_rejects_published_tier2_plugin_missing_bool_or_oversized_size_bytes(self) -> None:
        plugin = json.loads((REPO_ROOT / "entries/plugins/channel-slack.json").read_text("utf-8"))
        bad = copy.deepcopy(plugin)
        bad["status"] = "published"
        bad["artifacts"]["fdbpkg"]["linux-amd64"]["sizeBytes"] = build_index.MAX_TIER2_BYTES + 1
        bad["artifacts"]["fdbpkg"]["linux-arm64"]["sizeBytes"] = True
        del bad["artifacts"]["fdbpkg"]["darwin-arm64"]["sizeBytes"]
        errs = build_index.validate_entry(bad, "plugin", bad["slug"], "entries/plugins/channel-slack.json")
        self.assertTrue(any("linux-amd64.sizeBytes" in e for e in errs))
        self.assertTrue(any("linux-arm64.sizeBytes" in e for e in errs))
        self.assertTrue(any("darwin-arm64.sizeBytes" in e for e in errs))

    def test_10_rejects_published_tier1_template_missing_sha256_or_oversized(self) -> None:
        tmpl = json.loads((REPO_ROOT / "entries/templates/trade-quote-starter.json").read_text("utf-8"))
        bad = copy.deepcopy(tmpl)
        bad["status"] = "published"
        bad["artifacts"]["fdbpkg"]["sha256"] = "not-a-sha"
        bad["artifacts"]["fdbpkg"]["sizeBytes"] = build_index.MAX_TIER1_BYTES + 1
        errs = build_index.validate_entry(bad, "template", bad["slug"], "entries/templates/trade-quote-starter.json")
        self.assertTrue(any("published asset requires 64-hex sha256" in e for e in errs))
        self.assertTrue(any("sizeBytes" in e for e in errs))

    def test_11_rejects_published_tier1_theme_missing_artifact_sha256_or_size(self) -> None:
        theme = json.loads((REPO_ROOT / "entries/themes/tone-light.json").read_text("utf-8"))
        bad_empty = copy.deepcopy(theme)
        bad_empty["artifacts"] = {}
        errs_empty = build_index.validate_entry(bad_empty, "theme", bad_empty["slug"], "entries/themes/tone-light.json")
        self.assertTrue(any("must declare 'fdbpkg'" in e for e in errs_empty))

        bad_pub = copy.deepcopy(theme)
        bad_pub["status"] = "published"
        bad_pub["artifacts"] = {
            "fdbpkg": {
                "url": "https://github.com/fdbase/templates/releases/download/v0.8.0/tone-light-0.8.0.fdbpkg",
                "sha256": None,
                "sizeBytes": 0,
            }
        }
        errs_pub = build_index.validate_entry(bad_pub, "theme", bad_pub["slug"], "entries/themes/tone-light.json")
        self.assertTrue(any("published asset requires 64-hex sha256" in e for e in errs_pub))
        self.assertTrue(any("sizeBytes" in e for e in errs_pub))

    def test_12_rejects_http_untrusted_origins_traversal_and_untrusted_oci(self) -> None:
        plugin = json.loads((REPO_ROOT / "entries/plugins/channel-slack.json").read_text("utf-8"))
        cases = [
            ("http://github.com/fdbase/plugins", "must be an https:// URL"),
            ("https://evil.example/fdbase/plugins", "not pinned to a trusted origin"),
            ("https://github.com/otherorg/plugins", "not pinned to a trusted origin"),
            ("https://github.com/fdbase/../otherorg/plugins", "traversal"),
            ("https://user:pass@github.com/fdbase/plugins", "credentials/userinfo"),
            ("https://github.com:8443/fdbase/plugins", "custom port"),
        ]
        for bad_url, expected_substr in cases:
            bad = copy.deepcopy(plugin)
            bad["repository"] = bad_url
            errs = build_index.validate_entry(bad, "plugin", bad["slug"], "entries/plugins/channel-slack.json")
            self.assertTrue(
                any(expected_substr in e for e in errs),
                f"expected '{expected_substr}' for {bad_url}, got {errs}",
            )

        feishu = json.loads((REPO_ROOT / "entries/plugins/channel-feishu.json").read_text("utf-8"))
        bad_oci = copy.deepcopy(feishu)
        bad_oci["artifacts"]["oci"]["image"] = "docker.io/evil/channel-feishu:0.14.0"
        errs_oci = build_index.validate_entry(bad_oci, "plugin", bad_oci["slug"], "entries/plugins/channel-feishu.json")
        self.assertTrue(any("trusted OCI origin" in e for e in errs_oci))

    def test_13_allow_custom_origins_permits_private_https_mirror_only(self) -> None:
        plugin = json.loads((REPO_ROOT / "entries/plugins/channel-feishu.json").read_text("utf-8"))
        mirror = copy.deepcopy(plugin)
        mirror["repository"] = "https://git.corp.example/fdbase/plugins"
        for arch in build_index.REQUIRED_TIER2_ARCHES:
            mirror["artifacts"]["fdbpkg"][arch]["url"] = (
                f"https://artifacts.corp.example/fdbase/channel-feishu-0.14.0-{arch}.fdbpkg"
            )
        mirror["artifacts"]["oci"]["image"] = "registry.corp.example/fdbase/channel-feishu:0.14.0"

        errs_strict = build_index.validate_entry(
            mirror, "plugin", mirror["slug"], "entries/plugins/channel-feishu.json", strict_origins=True
        )
        self.assertTrue(errs_strict)

        errs_custom = build_index.validate_entry(
            mirror, "plugin", mirror["slug"], "entries/plugins/channel-feishu.json", strict_origins=False
        )
        self.assertEqual(errs_custom, [])

        # Custom origin mode MUST still forbid plaintext http://
        mirror["repository"] = "http://git.corp.example/fdbase/plugins"
        errs_http = build_index.validate_entry(
            mirror, "plugin", mirror["slug"], "entries/plugins/channel-feishu.json", strict_origins=False
        )
        self.assertTrue(any("must be an https:// URL" in e for e in errs_http))

    def test_14_rejects_unknown_requires_plugins_reference(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for d in ("plugins", "templates", "themes"):
                (root / "entries" / d).mkdir(parents=True)
            tmpl = json.loads((REPO_ROOT / "entries/templates/trade-quote-starter.json").read_text("utf-8"))
            tmpl["requiresPlugins"] = ["nonexistent-plugin"]
            (root / "entries/templates/trade-quote-starter.json").write_text(json.dumps(tmpl), "utf-8")

            with self.assertRaises(build_index.ValidationError) as ctx:
                build_index.load_and_validate_entries(root / "entries")
            self.assertTrue(any("unknown plugin slug 'nonexistent-plugin'" in e for e in ctx.exception.errors))

    def test_15_ed25519_sign_verify_and_tamper_detection_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            priv_path = Path(td) / "ephemeral-priv.pem"
            pub_path = Path(td) / "ephemeral-pub.pem"
            other_priv = Path(td) / "other-priv.pem"
            other_pub = Path(td) / "other-pub.pem"
            out_index = Path(td) / "index.json"
            out_sig = Path(td) / "index.json.sig"

            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(priv_path)], check=True)
            subprocess.run(["openssl", "pkey", "-in", str(priv_path), "-pubout", "-out", str(pub_path)], check=True)
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(other_priv)], check=True)
            subprocess.run(["openssl", "pkey", "-in", str(other_priv), "-pubout", "-out", str(other_pub)], check=True)

            rc = build_index.main(
                [
                    "--repo-root",
                    str(REPO_ROOT),
                    "--check",
                    "--out",
                    str(out_index),
                    "--sign-out",
                    str(out_sig),
                    "--private-key",
                    str(priv_path),
                ]
            )
            self.assertEqual(rc, 0)
            self.assertTrue(out_index.is_file())
            self.assertTrue(out_sig.is_file())

            # Valid signature passes
            rc_ok = build_index.main(
                [
                    "--verify",
                    str(out_index),
                    "--signature",
                    str(out_sig),
                    "--public-key",
                    str(pub_path),
                ]
            )
            self.assertEqual(rc_ok, 0)

            # Wrong public key MUST fail
            self.assertFalse(
                build_index.verify_bytes_ed25519(
                    out_index.read_bytes(),
                    out_sig.read_text("utf-8"),
                    other_pub.read_text("utf-8"),
                )
            )

            # Tampered signature MUST fail
            sig_raw = bytearray(base64.b64decode(out_sig.read_text("utf-8").strip()))
            sig_raw[0] ^= 0xFF
            self.assertFalse(
                build_index.verify_bytes_ed25519(
                    out_index.read_bytes(),
                    base64.b64encode(bytes(sig_raw)).decode("ascii"),
                    pub_path.read_text("utf-8"),
                )
            )

            # Tampered payload MUST fail
            tampered = out_index.read_bytes().replace(b"channel-slack", b"channel-evil!")
            self.assertFalse(
                build_index.verify_bytes_ed25519(
                    tampered,
                    out_sig.read_text("utf-8"),
                    pub_path.read_text("utf-8"),
                )
            )

    def test_16_ed25519_supports_raw_hex_and_base64_keys(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            priv_der = Path(td) / "priv.der"
            pub_der = Path(td) / "pub.der"
            priv_pem = Path(td) / "priv.pem"
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(priv_pem)], check=True)
            subprocess.run(
                ["openssl", "pkey", "-in", str(priv_pem), "-outform", "DER", "-out", str(priv_der)],
                check=True,
            )
            subprocess.run(
                ["openssl", "pkey", "-in", str(priv_pem), "-pubout", "-outform", "DER", "-out", str(pub_der)],
                check=True,
            )
            raw_priv = priv_der.read_bytes()[-32:]
            raw_pub = pub_der.read_bytes()[-32:]
            payload = b'{"hello":"fdbase"}\n'

            sig = build_index.sign_bytes_ed25519(payload, raw_priv.hex())
            self.assertTrue(build_index.verify_bytes_ed25519(payload, sig, base64.b64encode(raw_pub).decode("ascii")))
            # Also verify 64-byte Go/NaCl seed||pub private key input
            sig64 = build_index.sign_bytes_ed25519(payload, base64.b64encode(raw_priv + raw_pub).decode("ascii"))
            self.assertEqual(sig, sig64)

    def test_17_verify_live_urls_offline_mock(self) -> None:
        doc = {
            "plugins": [
                {
                    "slug": "p1",
                    "status": "published",
                    "artifacts": {
                        "fdbpkg": {
                            "linux-amd64": {"url": "https://github.com/fdbase/plugins/releases/download/v0.8.0/a.fdbpkg"},
                        }
                    },
                }
            ],
            "templates": [
                {
                    "slug": "t1",
                    "status": "published",
                    "artifacts": {
                        "fdbpkg": {"url": "https://fdbase.com/registry/t1.fdbpkg"},
                    },
                }
            ],
            "themes": [
                {
                    "slug": "th1",
                    "status": "upcoming",
                    "artifacts": {
                        "fdbpkg": {"url": "https://github.com/fdbase/templates/releases/download/v0.8.0/th1.fdbpkg"},
                    },
                }
            ],
        }
        good_opener = _MockOpener(
            {
                "https://github.com/fdbase/plugins/releases/download/v0.8.0/a.fdbpkg": (
                    302,
                    {"Location": "https://release-assets.githubusercontent.com/signed"},
                ),
                "https://fdbase.com/registry/t1.fdbpkg": (200, {}),
            }
        )
        errs = build_index.verify_live_urls(doc, opener=good_opener, retries=0)
        self.assertEqual(errs, [])
        self.assertEqual(good_opener.seen_methods, ["HEAD", "HEAD"])

        bad_opener = _MockOpener(
            {
                "https://github.com/fdbase/plugins/releases/download/v0.8.0/a.fdbpkg": (
                    302,
                    {"Location": "http://insecure.example/a.fdbpkg"},
                ),
                "https://fdbase.com/registry/t1.fdbpkg": (404, {}),
            }
        )
        bad_errs = build_index.verify_live_urls(doc, opener=bad_opener, retries=0)
        self.assertEqual(len(bad_errs), 2)
        self.assertTrue(any("non-HTTPS Location" in e for e in bad_errs))
        self.assertTrue(any("HTTP 404" in e for e in bad_errs))

    def test_18_hygiene_checker_passes_repo_and_rejects_violations(self) -> None:
        self.assertEqual(HYGIENE.check_repo_hygiene(REPO_ROOT), [])

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / ".github/workflows").mkdir(parents=True)
            (root / ".github/workflows/bad.yml").write_text(
                "name: Bad\non: [push]\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n",
                encoding="utf-8",
            )
            fake_key = "ghp_" + "B" * 24
            (root / "README.md").write_text(
                f"Broken [link](missing.md) and [http](http://example.com) and {fake_key}\n",
                encoding="utf-8",
            )
            errs = HYGIENE.check_repo_hygiene(root)
            self.assertTrue(any("40-char commit SHA" in e for e in errs))
            self.assertTrue(any("permissions:" in e for e in errs))
            self.assertTrue(any("broken relative Markdown link" in e for e in errs))
            self.assertTrue(any("non-HTTPS Markdown link" in e for e in errs))
            self.assertTrue(any("GitHub token" in e for e in errs))

    def test_19_public_key_out_mismatch_rejection_and_hygiene_key_guard(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            priv_path = root / "priv.pem"
            pub_path = root / "pub.pem"
            other_priv = root / "other-priv.pem"
            other_pub = root / "other-pub.pem"
            out_index = root / "index.json"
            out_sig = root / "index.json.sig"
            out_pub = root / "public.key"

            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(priv_path)], check=True)
            subprocess.run(["openssl", "pkey", "-in", str(priv_path), "-pubout", "-out", str(pub_path)], check=True)
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(other_priv)], check=True)
            subprocess.run(["openssl", "pkey", "-in", str(other_priv), "-pubout", "-out", str(other_pub)], check=True)

            # 1. Derive & emit public.key alongside index.json + index.json.sig
            rc = build_index.main(
                [
                    "--repo-root",
                    str(REPO_ROOT),
                    "--check",
                    "--out",
                    str(out_index),
                    "--sign-out",
                    str(out_sig),
                    "--public-key-out",
                    str(out_pub),
                    "--private-key",
                    str(priv_path),
                    "--public-key",
                    str(pub_path),
                ]
            )
            self.assertEqual(rc, 0)
            self.assertEqual(out_pub.read_text("utf-8"), pub_path.read_text("utf-8"))
            self.assertEqual(
                build_index.main(
                    [
                        "--verify",
                        str(out_index),
                        "--signature",
                        str(out_sig),
                        "--public-key",
                        str(out_pub),
                    ]
                ),
                0,
            )

            # 2. Mismatched private/public keypair MUST fail closed
            rc_mismatch = build_index.main(
                [
                    "--repo-root",
                    str(REPO_ROOT),
                    "--out",
                    str(out_index),
                    "--sign-out",
                    str(out_sig),
                    "--public-key-out",
                    str(root / "mismatch.key"),
                    "--private-key",
                    str(priv_path),
                    "--public-key",
                    str(other_pub),
                ]
            )
            self.assertEqual(rc_mismatch, 1)
            self.assertFalse((root / "mismatch.key").exists())

            # 3. Normalize raw base64 public key into canonical SPKI PEM without private key
            pub_der = root / "pub.der"
            subprocess.run(
                ["openssl", "pkey", "-in", str(priv_path), "-pubout", "-outform", "DER", "-out", str(pub_der)],
                check=True,
            )
            raw_pub_b64 = root / "raw-pub.txt"
            raw_pub_b64.write_text(base64.b64encode(pub_der.read_bytes()[-32:]).decode("ascii"), "utf-8")
            norm_pub = root / "normalized.key"
            rc_norm = build_index.main(
                [
                    "--repo-root",
                    str(REPO_ROOT),
                    "--public-key",
                    str(raw_pub_b64),
                    "--public-key-out",
                    str(norm_pub),
                ]
            )
            self.assertEqual(rc_norm, 0)
            self.assertEqual(norm_pub.read_text("utf-8"), pub_path.read_text("utf-8"))

            # 4. Hygiene checker allows public.key (BEGIN PUBLIC KEY) and rejects committed private .pem/.key
            hygiene_repo = root / "hygiene-repo"
            (hygiene_repo / ".github/workflows").mkdir(parents=True)
            (hygiene_repo / ".github/workflows/ok.yml").write_text(
                "name: OK\non: [push]\npermissions:\n  contents: read\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
                encoding="utf-8",
            )
            (hygiene_repo / "public.key").write_text(pub_path.read_text("utf-8"), encoding="utf-8")
            self.assertEqual(HYGIENE.check_repo_hygiene(hygiene_repo), [])

            (hygiene_repo / "leaked.pem").write_text(priv_path.read_text("utf-8"), encoding="utf-8")
            leak_errs = HYGIENE.check_repo_hygiene(hygiene_repo)
            self.assertTrue(any("private key block" in e for e in leak_errs))

    def test_20_adr0005_four_species_lock_voice_categories_and_device_card_cap(self) -> None:
        # ADR-0005 four-species boundary MUST remain immutable
        self.assertEqual(
            build_index.SPECIES_DIRS,
            {"plugin": "plugins", "template": "templates", "theme": "themes"},
        )
        self.assertIn("asr", build_index.ALLOWED_PLUGIN_CATEGORIES)
        self.assertIn("audio_bridge", build_index.ALLOWED_PLUGIN_CATEGORIES)
        self.assertEqual(build_index.MAX_DEVICE_CARD_BYTES, 16 * 1024)

        plugin = json.loads((REPO_ROOT / "entries/plugins/ext-local-asr.json").read_text("utf-8"))
        bad_cat = copy.deepcopy(plugin)
        bad_cat["category"] = "firmware"
        errs_cat = build_index.validate_entry(bad_cat, "plugin", bad_cat["slug"], "entries/plugins/ext-local-asr.json")
        self.assertTrue(any("category" in e for e in errs_cat))

        card = json.loads((REPO_ROOT / "entries/templates/card-omi-ble-opus.json").read_text("utf-8"))
        self.assertEqual(
            build_index.validate_entry(card, "template", card["slug"], "entries/templates/card-omi-ble-opus.json"),
            [],
        )

        bad_card_size = copy.deepcopy(card)
        bad_card_size["artifacts"]["fdbpkg"]["maxSizeBytes"] = 16 * 1024 + 1
        errs_size = build_index.validate_entry(
            bad_card_size, "template", bad_card_size["slug"], "entries/templates/card-omi-ble-opus.json"
        )
        self.assertTrue(any("device_card" in e and "16384" in e for e in errs_size))

        bad_card_kind = copy.deepcopy(card)
        bad_card_kind["templateKind"] = "firmware_blob"
        errs_kind = build_index.validate_entry(
            bad_card_kind, "template", bad_card_kind["slug"], "entries/templates/card-omi-ble-opus.json"
        )
        self.assertTrue(any("templateKind" in e for e in errs_kind))

        bad_card_code = copy.deepcopy(card)
        bad_card_code["artifacts"]["binaries"] = {"linux-amd64": "https://github.com/fdbase/templates/bad"}
        errs_code = build_index.validate_entry(
            bad_card_code, "template", bad_card_code["slug"], "entries/templates/card-omi-ble-opus.json"
        )
        self.assertTrue(any("zero-code template must not declare 'binaries'" in e for e in errs_code))

    def test_21_declarative_presets_validate_cross_refs_and_enforce_zero_code_boundary(self) -> None:
        doc = build_index.build_index_document(REPO_ROOT)
        presets = doc.get("presets", [])
        self.assertEqual(len(presets), 4)
        by_id = {p["id"]: p for p in presets}
        self.assertEqual(
            set(by_id.keys()),
            {
                "personal-ai-starter",
                "personal-workspace",
                "enterprise-collab-suite",
                "enterprise-ontology-fde",
            },
        )
        self.assertEqual(by_id["personal-ai-starter"]["mode"], "opc")
        self.assertEqual(by_id["personal-workspace"]["mode"], "opc")
        self.assertEqual(by_id["enterprise-collab-suite"]["mode"], "enterprise")
        self.assertEqual(by_id["enterprise-ontology-fde"]["mode"], "enterprise")

        # Verify every official preset uses strictly post-Stage-3A/3B built-in module slugs.
        for preset in presets:
            bm = preset["builtin_modules"]
            for slug in bm["enable"] + bm["disable"]:
                self.assertIn(slug, build_index.KNOWN_BUILTIN_MODULES)
                self.assertNotIn(slug, build_index.RETIRED_BUILTIN_MODULE_REPLACEMENTS)

        self.assertEqual(
            by_id["personal-ai-starter"]["builtin_modules"],
            {"enable": ["kb", "tables", "dev-studio"], "disable": ["collab", "channels"]},
        )
        self.assertEqual(
            by_id["personal-workspace"]["builtin_modules"],
            {"enable": ["kb", "tables", "workflows", "dev-studio", "git-kb"], "disable": ["channels", "collab"]},
        )
        self.assertEqual(
            by_id["enterprise-collab-suite"]["builtin_modules"],
            {"enable": ["kb", "tables", "collab", "workflows", "channels", "dev-studio"], "disable": []},
        )
        self.assertEqual(
            by_id["enterprise-collab-suite"]["plugins"],
            [
                "workspace-hub-chat",
                "workspace-calendar",
                "workspace-meetings",
                "workspace-projects",
                "ext-approval-flow",
                "ext-pm",
            ],
        )
        self.assertEqual(
            by_id["enterprise-ontology-fde"]["builtin_modules"],
            {
                "enable": [
                    "ontology",
                    "connectors",
                    "workflows",
                    "kb",
                    "tables",
                    "collab",
                    "dev-studio",
                    "git-kb",
                    "kb-connectors",
                ],
                "disable": ["channels"],
            },
        )

        known_plugins = {p["slug"] for p in doc["plugins"]}
        known_templates = {t["slug"] for t in doc["templates"]}
        known_themes = {th["slug"] for th in doc["themes"]}

        # Rejects retired Stage 3A/3B built-in slugs and unknown built-in slugs in presets.
        bad_retired = copy.deepcopy(by_id["personal-ai-starter"])
        bad_retired["builtin_modules"]["enable"] = ["kb", "conversations", "mod-calendar", "unknown-mod"]
        bad_retired["builtin_modules"]["disable"] = ["projects", "meetings", "agent-rooms"]
        retired_errs = build_index.validate_preset(
            bad_retired,
            bad_retired["id"],
            f"presets/{bad_retired['id']}.json",
            known_plugin_slugs=known_plugins,
            known_template_slugs=known_templates,
            known_theme_slugs=known_themes,
        )
        for retired_slug in ("conversations", "mod-calendar", "projects", "meetings", "agent-rooms"):
            self.assertTrue(
                any(retired_slug in e and "retired post-Stage-3A/3B" in e for e in retired_errs),
                f"expected retired error for {retired_slug}, got {retired_errs}",
            )
        self.assertTrue(any("unknown built-in module slug 'unknown-mod'" in e for e in retired_errs))

        # Rejects unknown plugin/template/theme references, invalid mode, builtin overlap, and embedded assets/scripts.
        bad = copy.deepcopy(by_id["enterprise-collab-suite"])
        bad["mode"] = "hybrid"
        bad["builtin_modules"]["disable"] = ["kb"]
        bad["plugins"] = ["nonexistent-plugin"]
        bad["templates"] = ["nonexistent-template"]
        bad["theme"] = "nonexistent-theme"
        bad["binaries"] = {"linux-amd64": "https://github.com/fdbase/bad"}
        bad["description"]["en"] = "<script>alert(1)</script>"
        errs = build_index.validate_preset(
            bad,
            bad["id"],
            f"presets/{bad['id']}.json",
            known_plugin_slugs=known_plugins,
            known_template_slugs=known_templates,
            known_theme_slugs=known_themes,
        )
        self.assertTrue(any("mode 'hybrid'" in e for e in errs))
        self.assertTrue(any("both enable and disable" in e for e in errs))
        self.assertTrue(any("unknown plugin slug 'nonexistent-plugin'" in e for e in errs))
        self.assertTrue(any("unknown template slug 'nonexistent-template'" in e for e in errs))
        self.assertTrue(any("unknown theme slug 'nonexistent-theme'" in e for e in errs))
        self.assertTrue(any("must not embed 'binaries'" in e for e in errs))
        self.assertTrue(any("forbidden executable/script pattern" in e for e in errs))

        # Verify Ed25519 signature detects preset tampering inside index.json.
        with tempfile.TemporaryDirectory() as td:
            priv_path = Path(td) / "priv.pem"
            pub_path = Path(td) / "pub.pem"
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(priv_path)], check=True)
            subprocess.run(["openssl", "pkey", "-in", str(priv_path), "-pubout", "-out", str(pub_path)], check=True)
            payload = build_index.serialize_index(doc)
            sig = build_index.sign_bytes_ed25519(payload, priv_path.read_text("utf-8"))
            self.assertTrue(build_index.verify_bytes_ed25519(payload, sig, pub_path.read_text("utf-8")))
            tampered = payload.replace(b"personal-ai-starter", b"personal-ai-evil!!!")
            self.assertFalse(build_index.verify_bytes_ed25519(tampered, sig, pub_path.read_text("utf-8")))

    def test_22_tier3_plugin_requires_pinned_oci_digest_when_published(self) -> None:
        dify_rt = json.loads((REPO_ROOT / "entries/plugins/ext-dify-runtime.json").read_text("utf-8"))
        self.assertEqual(
            build_index.validate_entry(dify_rt, "plugin", dify_rt["slug"], "entries/plugins/ext-dify-runtime.json"),
            [],
        )

        bad_missing_digest = copy.deepcopy(dify_rt)
        bad_missing_digest["artifacts"]["oci"]["digest"] = None
        errs_digest = build_index.validate_entry(
            bad_missing_digest, "plugin", bad_missing_digest["slug"], "entries/plugins/ext-dify-runtime.json"
        )
        self.assertTrue(any("published OCI artifact requires pinned" in e for e in errs_digest))

        bad_missing_oci = copy.deepcopy(dify_rt)
        bad_missing_oci["artifacts"] = {}
        errs_oci = build_index.validate_entry(
            bad_missing_oci, "plugin", bad_missing_oci["slug"], "entries/plugins/ext-dify-runtime.json"
        )
        self.assertTrue(any("tier3 plugins must declare an OCI container artifact" in e for e in errs_oci))

        js_conn = json.loads((REPO_ROOT / "entries/plugins/ext-js-connectors.json").read_text("utf-8"))
        self.assertEqual(
            build_index.validate_entry(js_conn, "plugin", js_conn["slug"], "entries/plugins/ext-js-connectors.json"),
            [],
        )
        bad_js_pub = copy.deepcopy(js_conn)
        bad_js_pub["artifacts"]["oci"]["digest"] = None
        errs_js_pub = build_index.validate_entry(
            bad_js_pub, "plugin", bad_js_pub["slug"], "entries/plugins/ext-js-connectors.json"
        )
        self.assertTrue(any("published OCI artifact requires pinned" in e for e in errs_js_pub))

    def test_23_tier15_trusted_esm_plugin_validation(self) -> None:
        tables_pro = json.loads((REPO_ROOT / "entries/plugins/plugin-tables-pro.json").read_text("utf-8"))
        self.assertEqual(
            build_index.validate_entry(tables_pro, "plugin", tables_pro["slug"], "entries/plugins/plugin-tables-pro.json"),
            [],
        )

        bad_egress = copy.deepcopy(tables_pro)
        bad_egress["egressDomains"] = ["example.com"]
        bad_egress["renderMode"] = "iframe"
        bad_egress["artifacts"]["oci"] = {"image": "ghcr.io/fdbase/plugin-tables-pro:1.0.0", "digest": None}
        errs = build_index.validate_entry(
            bad_egress, "plugin", bad_egress["slug"], "entries/plugins/plugin-tables-pro.json"
        )
        self.assertTrue(any("must not declare 'oci'" in e for e in errs))
        self.assertTrue(any("must declare empty egressDomains" in e for e in errs))
        self.assertTrue(any("renderMode must be 'trusted_esm'" in e for e in errs))

        bad_oversized = copy.deepcopy(tables_pro)
        bad_oversized["artifacts"]["fdbpkg"]["sizeBytes"] = build_index.MAX_TIER1_BYTES + 1
        bad_oversized["artifacts"]["fdbpkg"]["sha256"] = None
        errs_size = build_index.validate_entry(
            bad_oversized, "plugin", bad_oversized["slug"], "entries/plugins/plugin-tables-pro.json"
        )
        self.assertTrue(any("sizeBytes" in e for e in errs_size))
        self.assertTrue(any("published asset requires 64-hex sha256" in e for e in errs_size))

    def test_24_plugin_mobile_support_capabilities_and_extsdk_range_validation(self) -> None:
        ws = json.loads((REPO_ROOT / "entries/plugins/workspace-calendar.json").read_text("utf-8"))
        self.assertEqual(
            build_index.validate_entry(ws, "plugin", ws["slug"], "entries/plugins/workspace-calendar.json"),
            [],
        )

        bad = copy.deepcopy(ws)
        bad["extsdkRange"] = "not-a-semver-range"
        bad["capabilities"] = ["fdb.tool.provider", "fdb.tool.provider", "INVALID CAP!"]
        bad["mobileSupport"] = {
            "renderTier": "webview",
            "mobileFallback": "iframe_popup",
            "toneIrSchema": "tone.blocks/v99",
            "toneIrEndpoints": [
                "https://evil.example/api/v1/ext/routes/workspace-calendar/mobile/summary",
                "/api/v1/ext/routes/other-plugin/mobile/summary",
                "/api/v1/ext/routes/workspace-calendar/../other/mobile/summary",
                "//evil.example/summary",
            ],
        }
        errs = build_index.validate_entry(bad, "plugin", bad["slug"], "entries/plugins/workspace-calendar.json")
        self.assertTrue(any("extsdkRange: invalid SemVer range" in e for e in errs))
        self.assertTrue(any("duplicate capability" in e for e in errs))
        self.assertTrue(any("invalid capability identifier" in e for e in errs))
        self.assertTrue(any("mobileSupport.renderTier" in e for e in errs))
        self.assertTrue(any("mobileSupport.mobileFallback" in e for e in errs))
        self.assertTrue(any("mobileSupport.toneIrSchema" in e for e in errs))
        self.assertTrue(any("toneIrEndpoints[0]" in e for e in errs))
        self.assertTrue(any("toneIrEndpoints[1]" in e and "same-plugin relative path" in e for e in errs))
        self.assertTrue(any("toneIrEndpoints[2]" in e and "'.'/'..'" in e for e in errs))
        self.assertTrue(any("toneIrEndpoints[3]" in e for e in errs))

    def test_25_blocks_metadata_and_localhost_egress_and_allows_app_runtime_categories(self) -> None:
        base = json.loads((REPO_ROOT / "entries/plugins/ext-office-refinery-pro.json").read_text("utf-8"))
        self.assertEqual(
            build_index.validate_entry(base, "plugin", base["slug"], "entries/plugins/ext-office-refinery-pro.json"),
            [],
        )

        # 'app' and 'runtime' categories must be accepted.
        for cat in ("app", "runtime"):
            ok_cat = copy.deepcopy(base)
            ok_cat["category"] = cat
            self.assertEqual(
                build_index.validate_entry(ok_cat, "plugin", ok_cat["slug"], "entries/plugins/ext-office-refinery-pro.json"),
                [],
            )

        # Forbidden SSRF/local/metadata/non-standard IP literal egress domains must be rejected.
        for bad_dom in (
            "metadata.google.internal",
            "metadata.goog",
            "foo.localhost",
            "*.localhost",
            "svc.local",
            "db.internal",
            "home.arpa",
            "printer.home.arpa",
            "169.254.169.254",
            "1.1.1.1",
            "0177.0.0.1",
            "0x7f.0.0.1",
            "127.1",
            "169.254.43518",
            "0x7f.0x0.0x0.0x1",
            "127.0x1",
            "2130706433",
            "*.com",
        ):
            bad = copy.deepcopy(base)
            bad["egressDomains"] = [bad_dom]
            errs = build_index.validate_entry(bad, "plugin", bad["slug"], "entries/plugins/ext-office-refinery-pro.json")
            self.assertTrue(errs, f"expected egress domain {bad_dom!r} to be rejected")

        # Valid FQDNs, scoped subdomain wildcards, and punycode TLDs must be accepted.
        for good_dom in ("api.example.com", "*.atlassian.net", "example.xn--fiqs8s"):
            good = copy.deepcopy(base)
            good["egressDomains"] = [good_dom]
            errs = build_index.validate_entry(good, "plugin", good["slug"], "entries/plugins/ext-office-refinery-pro.json")
            self.assertEqual(errs, [], f"expected egress domain {good_dom!r} to be accepted")

    def test_26_source_to_registry_consistency_detects_missing_id_and_egress_drift(self) -> None:
        doc = build_index.build_index_document(REPO_ROOT)
        refinery = next(p for p in doc["plugins"] if p["slug"] == "ext-office-refinery-pro")
        with tempfile.TemporaryDirectory() as td:
            src_repo = Path(td) / "plugins"
            # 1. Matching plugin passes cleanly.
            p_ok = src_repo / "ext-office-refinery-pro"
            p_ok.mkdir(parents=True)
            (p_ok / "fdbase-extension.json").write_text(
                json.dumps(
                    {
                        "slug": "ext-office-refinery-pro",
                        "id": "fdbase.ext-office-refinery-pro",
                        "version": refinery["version"],
                        "license": "Apache-2.0",
                        "runtime": {"tier": "sidecar"},
                        "permissions": {"egressDomains": []},
                    }
                ),
                encoding="utf-8",
            )
            self.assertEqual(
                build_index.validate_source_consistency(doc["plugins"], [src_repo], strict_versions=True),
                [],
            )

            # 2. Missing plugin, id mismatch, and egress drift are caught.
            p_drift = src_repo / "ext-pm"
            p_drift.mkdir(parents=True)
            (p_drift / "fdbase-extension.json").write_text(
                json.dumps(
                    {
                        "slug": "ext-pm",
                        "id": "ext-pm",
                        "version": "1.0.0",
                        "license": "Apache-2.0",
                        "runtime": {"tier": "sidecar"},
                        "permissions": {"egressDomains": ["api.example.com"]},
                    }
                ),
                encoding="utf-8",
            )
            p_missing = src_repo / "ext-brand-new"
            p_missing.mkdir(parents=True)
            (p_missing / "fdbase-extension.json").write_text(
                json.dumps(
                    {
                        "slug": "ext-brand-new",
                        "id": "fdbase.ext-brand-new",
                        "version": "0.1.0",
                        "license": "Apache-2.0",
                        "runtime": {"tier": "sidecar"},
                        "permissions": {"egressDomains": []},
                    }
                ),
                encoding="utf-8",
            )
            errs = build_index.validate_source_consistency(doc["plugins"], [src_repo])
            joined = "\n".join(errs)
            self.assertIn("source plugin 'ext-brand-new' missing", joined)
            self.assertIn("plugin 'ext-pm' id mismatch", joined)
            self.assertIn("plugin 'ext-pm' egressDomains drift", joined)

    def test_27_tuf_lite_fields_defaults_monotonic_seq_and_expires_at(self) -> None:
        doc = build_index.build_index_document(REPO_ROOT)
        self.assertIsInstance(doc["seq"], int)
        self.assertGreaterEqual(doc["seq"], 1)
        self.assertRegex(doc["expiresAt"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
        gen_dt = build_index._parse_iso8601_utc(doc["generatedAt"], "generatedAt")
        exp_dt = build_index._parse_iso8601_utc(doc["expiresAt"], "expiresAt")
        self.assertEqual((exp_dt - gen_dt).days, build_index.DEFAULT_EXPIRES_DAYS)
        self.assertEqual(doc["revokedKeyIds"], [])
        self.assertEqual(doc["yankedPackages"], {})
        # Self-referential snapshotUrl MUST NOT appear in index.json (only in latest.json pointer).
        self.assertNotIn("snapshotUrl", doc)
        self.assertEqual(build_index.validate_index_document(doc), [])

        with tempfile.TemporaryDirectory() as td:
            prev_path = Path(td) / "prev-index.json"
            # 1. Changed contentSha256 increments seq monotonically from previous index.
            prev_path.write_text(
                json.dumps({"seq": 7, "contentSha256": "0" * 64}),
                encoding="utf-8",
            )
            doc_inc = build_index.build_index_document(REPO_ROOT, prev_index_path=prev_path)
            self.assertEqual(doc_inc["seq"], 8)

            # 2. Identical contentSha256 + identical timestamps preserves seq unless bump_seq=True.
            prev_path.write_text(
                json.dumps(
                    {
                        "seq": 8,
                        "contentSha256": doc["contentSha256"],
                        "generatedAt": doc["generatedAt"],
                        "expiresAt": doc["expiresAt"],
                        "sourceRevision": doc["sourceRevision"],
                    }
                ),
                encoding="utf-8",
            )
            doc_same = build_index.build_index_document(REPO_ROOT, prev_index_path=prev_path)
            self.assertEqual(doc_same["seq"], 8)

            doc_bumped = build_index.build_index_document(REPO_ROOT, prev_index_path=prev_path, bump_seq=True)
            self.assertEqual(doc_bumped["seq"], 9)

            # 3. Explicit seq override strictly greater than prev_seq wins.
            doc_explicit = build_index.build_index_document(REPO_ROOT, seq=42, prev_index_path=prev_path)
            self.assertEqual(doc_explicit["seq"], 42)

        # 4. Invalid TUF-Lite metadata (including self-referential snapshotUrl in index.json) must be rejected.
        bad = copy.deepcopy(doc)
        bad["seq"] = 0
        bad["expiresAt"] = "2020-01-01T00:00:00+08:00"
        bad["revokedKeyIds"] = ["bad key id!"]
        bad["yankedPackages"] = {"not-a-sha": ""}
        reg_base = doc["registry"].rsplit("/", 1)[0]
        bad["snapshotUrl"] = f"{reg_base}/snapshots/{doc['contentSha256']}/index.json"
        errs = build_index.validate_index_document(bad)
        self.assertTrue(any("index.seq" in e for e in errs))
        self.assertTrue(any("index.expiresAt" in e for e in errs))
        self.assertTrue(any("index.revokedKeyIds" in e for e in errs))
        self.assertTrue(any("index.yankedPackages" in e for e in errs))
        self.assertTrue(any("index.snapshotUrl" in e for e in errs))

    def test_28_tuf_lite_entry_yanked_revocation_and_atomic_pointer_roundtrip(self) -> None:
        plugin = json.loads((REPO_ROOT / "entries/plugins/channel-slack.json").read_text("utf-8"))

        # Entry-level optional yanked / revokedReason validation.
        ok_yanked = copy.deepcopy(plugin)
        ok_yanked["yanked"] = True
        ok_yanked["revokedReason"] = "CVE-2026-9999: critical parser bug"
        self.assertEqual(
            build_index.validate_entry(ok_yanked, "plugin", ok_yanked["slug"], "entries/plugins/channel-slack.json"),
            [],
        )

        bad_yanked = copy.deepcopy(plugin)
        bad_yanked["yanked"] = "yes"
        bad_yanked["revokedReason"] = "   "
        errs = build_index.validate_entry(bad_yanked, "plugin", bad_yanked["slug"], "entries/plugins/channel-slack.json")
        self.assertTrue(any(".yanked: must be a boolean" in e for e in errs))
        self.assertTrue(any(".revokedReason: must be a non-empty string" in e for e in errs))

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for d in ("plugins", "templates", "themes"):
                (root / "entries" / d).mkdir(parents=True)
            (root / "entries/plugins/channel-slack.json").write_text(json.dumps(ok_yanked), encoding="utf-8")

            extra_sha = "a" * 64
            doc = build_index.build_index_document(
                root,
                revoked_key_ids=["key-2025-compromised"],
                yanked_packages={extra_sha: "manual security yank"},
            )
            self.assertEqual(doc["revokedKeyIds"], ["key-2025-compromised"])
            self.assertIn(extra_sha, doc["yankedPackages"])
            self.assertEqual(doc["yankedPackages"][extra_sha], "manual security yank")
            # All published artifact digests of the yanked plugin must be auto-aggregated into yankedPackages.
            for arch in build_index.REQUIRED_TIER2_ARCHES:
                arch_sha = ok_yanked["artifacts"]["fdbpkg"][arch]["sha256"]
                self.assertEqual(doc["yankedPackages"][arch_sha], "CVE-2026-9999: critical parser bug")

            # Verify --pointer-out writes atomic pointer with byte-addressed snapshotSha256 + verifiable inline signature.
            priv_path = root / "priv.pem"
            pub_path = root / "pub.pem"
            out_index = root / "dist/index.json"
            out_sig = root / "dist/index.json.sig"
            out_pointer = root / "dist/latest.json"
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(priv_path)], check=True)
            subprocess.run(["openssl", "pkey", "-in", str(priv_path), "-pubout", "-out", str(pub_path)], check=True)

            rc = build_index.main(
                [
                    "--repo-root",
                    str(root),
                    "--check",
                    "--seq",
                    "12",
                    "--revoked-key-ids",
                    "key-2025-compromised",
                    "--out",
                    str(out_index),
                    "--sign-out",
                    str(out_sig),
                    "--pointer-out",
                    str(out_pointer),
                    "--private-key",
                    str(priv_path),
                ]
            )
            self.assertEqual(rc, 0)
            index_bytes = out_index.read_bytes()
            expected_snap_sha = hashlib.sha256(index_bytes).hexdigest()
            pointer = json.loads(out_pointer.read_text(encoding="utf-8"))
            self.assertEqual(pointer["schemaVersion"], build_index.POINTER_SCHEMA_VERSION)
            self.assertEqual(pointer["seq"], 12)
            self.assertEqual(pointer["revokedKeyIds"], ["key-2025-compromised"])
            self.assertEqual(pointer["snapshotSha256"], expected_snap_sha)
            self.assertNotEqual(pointer["snapshotSha256"], pointer["contentSha256"])
            self.assertTrue(pointer["snapshotUrl"].endswith(f"/snapshots/{expected_snap_sha}/index.json"))
            self.assertEqual(pointer["snapshotSignatureUrl"], f"{pointer['snapshotUrl']}.sig")
            self.assertEqual(build_index.validate_pointer_document(pointer, index_bytes), [])
            self.assertTrue(
                build_index.verify_bytes_ed25519(
                    index_bytes,
                    pointer["signature"],
                    pub_path.read_text(encoding="utf-8"),
                )
            )

    def test_29_snapshot_sha256_byte_bijection_prevents_immutable_url_overwrite(self) -> None:
        """Re-signing unchanged entries (e.g. expiresAt renewal or seq bump) MUST produce a new snapshotSha256/snapshotUrl."""
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            priv_path = root / "priv.pem"
            pub_path = root / "pub.pem"
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(priv_path)], check=True)
            subprocess.run(["openssl", "pkey", "-in", str(priv_path), "-pubout", "-out", str(pub_path)], check=True)
            pub_pem = pub_path.read_text(encoding="utf-8")

            idx1 = root / "v1/index.json"
            sig1 = root / "v1/index.json.sig"
            ptr1_path = root / "v1/latest.json"
            rc1 = build_index.main(
                [
                    "--repo-root",
                    str(REPO_ROOT),
                    "--seq",
                    "5",
                    "--expires-days",
                    "30",
                    "--out",
                    str(idx1),
                    "--sign-out",
                    str(sig1),
                    "--pointer-out",
                    str(ptr1_path),
                    "--private-key",
                    str(priv_path),
                ]
            )
            self.assertEqual(rc1, 0)
            bytes1 = idx1.read_bytes()
            ptr1 = json.loads(ptr1_path.read_text(encoding="utf-8"))

            # Re-sign identical entries with renewed expiresAt (+60d) referencing ptr1 as --prev-index.
            idx2 = root / "v2/index.json"
            sig2 = root / "v2/index.json.sig"
            ptr2_path = root / "v2/latest.json"
            rc2 = build_index.main(
                [
                    "--repo-root",
                    str(REPO_ROOT),
                    "--prev-index",
                    str(ptr1_path),
                    "--expires-days",
                    "60",
                    "--out",
                    str(idx2),
                    "--sign-out",
                    str(sig2),
                    "--pointer-out",
                    str(ptr2_path),
                    "--private-key",
                    str(priv_path),
                ]
            )
            self.assertEqual(rc2, 0)
            bytes2 = idx2.read_bytes()
            ptr2 = json.loads(ptr2_path.read_text(encoding="utf-8"))

            # Entries contentSha256 is identical, but signed payload bytes, seq, snapshotSha256, and snapshotUrl MUST differ.
            self.assertEqual(ptr1["contentSha256"], ptr2["contentSha256"])
            self.assertEqual(ptr2["seq"], 6)
            self.assertNotEqual(bytes1, bytes2)
            self.assertEqual(ptr1["snapshotSha256"], hashlib.sha256(bytes1).hexdigest())
            self.assertEqual(ptr2["snapshotSha256"], hashlib.sha256(bytes2).hexdigest())
            self.assertNotEqual(ptr1["snapshotSha256"], ptr2["snapshotSha256"])
            self.assertNotEqual(ptr1["snapshotUrl"], ptr2["snapshotUrl"])

            # Each pointer's inline signature verifies ONLY its own byte-addressed snapshot.
            self.assertTrue(build_index.verify_bytes_ed25519(bytes1, ptr1["signature"], pub_pem))
            self.assertTrue(build_index.verify_bytes_ed25519(bytes2, ptr2["signature"], pub_pem))
            self.assertFalse(build_index.verify_bytes_ed25519(bytes1, ptr2["signature"], pub_pem))
            self.assertFalse(build_index.verify_bytes_ed25519(bytes2, ptr1["signature"], pub_pem))

            # Negative checks: validate_pointer_document rejects byte mismatch or forged snapshotUrl.
            self.assertTrue(any("snapshotSha256: mismatch" in e for e in build_index.validate_pointer_document(ptr2, bytes1)))
            forged_ptr = copy.deepcopy(ptr2)
            forged_ptr["snapshotUrl"] = ptr1["snapshotUrl"]
            self.assertTrue(any("pointer.snapshotUrl" in e for e in build_index.validate_pointer_document(forged_ptr, bytes2)))

    def test_30_strict_monotonic_seq_and_fail_closed_prev_index(self) -> None:
        """Verify strict monotonic seq (+1) on any re-sign or metadata change and fail-closed prev-index errors."""
        doc = build_index.build_index_document(REPO_ROOT)
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            priv_path = root / "priv.pem"
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(priv_path)], check=True)

            # 1. Same contentSha256 but changed expiresAt/generatedAt/sourceRevision strictly bumps seq (+1).
            prev_meta_changed = root / "prev-meta.json"
            prev_meta_changed.write_text(
                json.dumps(
                    {
                        "seq": 10,
                        "contentSha256": doc["contentSha256"],
                        "generatedAt": "2026-01-01T00:00:00Z",
                        "expiresAt": "2026-01-31T00:00:00Z",
                        "sourceRevision": "deadbeef0000",
                    }
                ),
                encoding="utf-8",
            )
            doc_next = build_index.build_index_document(REPO_ROOT, prev_index_path=prev_meta_changed)
            self.assertEqual(doc_next["seq"], 11)

            # 2. Re-signing identical content & identical timestamps via CLI (--sign-out / --pointer-out) MUST strictly bump seq (+1).
            prev_exact = root / "prev-exact.json"
            prev_exact.write_text(
                json.dumps(
                    {
                        "seq": 15,
                        "contentSha256": doc["contentSha256"],
                        "generatedAt": doc["generatedAt"],
                        "expiresAt": doc["expiresAt"],
                        "sourceRevision": doc["sourceRevision"],
                    }
                ),
                encoding="utf-8",
            )
            out_index = root / "resigned/index.json"
            out_sig = root / "resigned/index.json.sig"
            out_ptr = root / "resigned/latest.json"
            rc = build_index.main(
                [
                    "--repo-root",
                    str(REPO_ROOT),
                    "--prev-index",
                    str(prev_exact),
                    "--out",
                    str(out_index),
                    "--sign-out",
                    str(out_sig),
                    "--pointer-out",
                    str(out_ptr),
                    "--private-key",
                    str(priv_path),
                ]
            )
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(out_index.read_text(encoding="utf-8"))["seq"], 16)
            self.assertEqual(json.loads(out_ptr.read_text(encoding="utf-8"))["seq"], 16)

            # 3. Explicit --seq <= prev_seq MUST fail closed (anti-rollback).
            with self.assertRaises(build_index.ValidationError) as ctx_rollback:
                build_index.build_index_document(REPO_ROOT, seq=15, prev_index_path=prev_exact)
            self.assertTrue(any("strictly greater than previous seq 15" in e for e in ctx_rollback.exception.errors))

            # 4. Missing, corrupted, non-object, or invalid-seq prev_index_path MUST fail closed.
            missing_path = root / "does-not-exist.json"
            with self.assertRaises(build_index.ValidationError) as ctx_missing:
                build_index.build_index_document(REPO_ROOT, prev_index_path=missing_path)
            self.assertTrue(any("file does not exist" in e for e in ctx_missing.exception.errors))

            bad_json = root / "bad.json"
            bad_json.write_text("{not valid json", encoding="utf-8")
            with self.assertRaises(build_index.ValidationError) as ctx_bad_json:
                build_index.build_index_document(REPO_ROOT, prev_index_path=bad_json)
            self.assertTrue(any("invalid JSON" in e for e in ctx_bad_json.exception.errors))

            bad_seq = root / "bad-seq.json"
            bad_seq.write_text(json.dumps({"seq": 0, "contentSha256": doc["contentSha256"]}), encoding="utf-8")
            with self.assertRaises(build_index.ValidationError) as ctx_bad_seq:
                build_index.build_index_document(REPO_ROOT, prev_index_path=bad_seq)
            self.assertTrue(any("invalid seq" in e for e in ctx_bad_seq.exception.errors))

            # 5. Pre-TUF-Lite legacy index (valid JSON object without 'seq') cleanly bootstraps seq=1.
            legacy_prev = root / "legacy.json"
            legacy_prev.write_text(json.dumps({"contentSha256": doc["contentSha256"]}), encoding="utf-8")
            doc_boot = build_index.build_index_document(REPO_ROOT, prev_index_path=legacy_prev)
            self.assertEqual(doc_boot["seq"], 1)


if __name__ == "__main__":
    unittest.main()
