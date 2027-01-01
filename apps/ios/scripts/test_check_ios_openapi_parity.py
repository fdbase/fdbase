#!/usr/bin/env python3
"""Unit tests for scripts/check-ios-openapi-parity.py (stdlib unittest)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest


def _load_parity_module():
    script_path = Path(__file__).resolve().parent / "check-ios-openapi-parity.py"
    spec = importlib.util.spec_from_file_location("check_ios_openapi_parity", script_path)
    if spec is None or spec.loader is None:
        raise RuntimeError("Unable to load check-ios-openapi-parity.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


parity = _load_parity_module()


class TestCheckIOSOpenAPIParity(unittest.TestCase):
    def _write_synthetic_repo(self, root: Path, swift_source: str) -> Path:
        contracts_dir = root / "contracts"
        sources_dir = root / "Sources" / "SampleModule"
        contracts_dir.mkdir(parents=True, exist_ok=True)
        sources_dir.mkdir(parents=True, exist_ok=True)

        contract = {
            "schema_version": "fdbase.ios.openapi.paths/v1",
            "upstream_repo": "fdbase/fdbase",
            "upstream_commit": "43db6b4c8482e7a6ecb923fb9ced7c398d4d79d7",
            "allowed_plugin_proxy_prefixes": [
                "/api/v1/ext/routes/",
                "/api/v1/ext/trusted-esm/",
                "/api/v1/ext/vfs-stream/",
            ],
            "banned_removed_prefixes": [
                "/api/v1/meetings/",
                "/api/v1/conversations",
            ],
            "raw_streaming_paths": {
                "/api/v1/spaces/{slug}/download": ["GET"],
            },
            "paths": {
                "/api/v1/health": ["GET"],
                "/api/v1/auth/oidc/{slug}/login": ["GET"],
                "/api/v1/spaces/{slug}/tree": ["GET"],
                "/api/v1/approvals/{id}/decide": ["POST"],
                "/api/v1/ontology/spaces/{slug}/namespaces/{namespace}/actions/{actionType}/execute": ["POST"],
            },
        }
        contract_path = contracts_dir / "upstream-openapi-paths.json"
        contract_path.write_text(json.dumps(contract, indent=2), encoding="utf-8")
        (sources_dir / "Client.swift").write_text(swift_source, encoding="utf-8")
        return contract_path

    def test_accepts_canonical_routes_interpolated_params_and_plugin_proxies(self) -> None:
        swift_code = '''
        // Doc comments mentioning /api/v1/meetings/capture-sessions must be ignored.
        /* Block comment mentioning "/api/v1/ghost/comment" */
        struct SampleClient {
            func run(origin: String, provider: String, safeSlug: String, approvalID: String) {
                let loginURL = "\\(origin)/api/v1/auth/oidc/\\(provider)/login?redirect_uri=fdb://auth/callback"
                let dl = "/api/v1/spaces/\\(safeSlug)/download?path=report.pdf"
                let proxy = "/api/v1/ext/routes/workspace-hub-chat/conversations/c1/messages"
                let vfs = "/api/v1/ext/vfs-stream/\\(approvalID)"
                let p1 = ["api", "v1", "health"]
                let p2 = ["api", "v1", "spaces", safeSlug, "tree"]
                let p3 = [
                    "api", "v1", "ontology", "spaces", safeSlug,
                    "namespaces", "crm", "actions", "sync", "execute",
                ]
                _ = (loginURL, dl, proxy, vfs, p1, p2, p3)
            }
        }
        '''
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_synthetic_repo(root, swift_code)
            checked, errors = parity.verify_sources_against_contract(root)
            self.assertEqual(errors, [])
            self.assertEqual(checked, 7)

    def test_rejects_deleted_meetings_and_conversations_routes(self) -> None:
        swift_code = '''
        struct LegacyClient {
            let a = "/api/v1/meetings/capture-sessions"
            let b = ["api", "v1", "meetings", sessionID, "finalize"]
            let c = ["api", "v1", "conversations", convID, "messages"]
        }
        '''
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_synthetic_repo(root, swift_code)
            checked, errors = parity.verify_sources_against_contract(root)
            self.assertEqual(checked, 3)
            self.assertEqual(len(errors), 3)
            self.assertTrue(all("removed legacy route prefix" in err for err in errors))

    def test_rejects_unregistered_hallucinated_routes(self) -> None:
        swift_code = '''
        struct DriftedClient {
            let bad1 = "/api/v1/spaces/eng/nonexistent-endpoint"
            let bad2 = ["api", "v1", "approvals", approvalID, "force-bypass"]
        }
        '''
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_synthetic_repo(root, swift_code)
            checked, errors = parity.verify_sources_against_contract(root)
            self.assertEqual(checked, 2)
            self.assertEqual(len(errors), 2)
            self.assertIn("/api/v1/spaces/eng/nonexistent-endpoint", errors[0])
            self.assertIn("/api/v1/approvals/{param}/force-bypass", errors[1])

    def test_live_repository_sources_pass_100_percent(self) -> None:
        repo_root = Path(__file__).resolve().parent.parent
        checked, errors = parity.verify_sources_against_contract(repo_root)
        self.assertEqual(errors, [], f"Live repository OpenAPI parity errors: {errors}")
        self.assertGreaterEqual(checked, 35)

    def test_live_contract_permits_fdbase_rust_native_rest_and_sse_routes(self) -> None:
        repo_root = Path(__file__).resolve().parent.parent
        contract = parity.load_openapi_contract(repo_root / "contracts" / "upstream-openapi-paths.json")
        allowed, prefixes, banned = parity.build_allowed_route_index(contract)
        for route in (
            "/api/v1/conversations",
            "/api/v1/conversations/{param}/messages",
            "/api/v1/conversations/{param}/messages/stream",
            "/api/v1/conversations/{param}/stop",
            "/api/v1/events/stream",
            "/api/v1/kb/documents",
            "/api/v1/kb/documents/{param}/download",
            "/api/v1/kb/folders",
            "/api/v1/kb/search",
            "/api/v1/capabilities",
            "/api/v1/shell/bootstrap",
            "/api/v1/plugins",
            "/api/v1/auth/oidc/{param}/start",
            "/api/v1/auth/oidc/{param}/callback",
            "/api/v1/meetings",
            "/api/v1/meetings/{param}/audio",
            "/api/v1/ext/plugins/{param}/http",
            "/api/v1/spaces/{param}/bots/threads",
            "/api/v1/spaces/{param}/bots/threads/{param}/messages",
        ):
            ok, reason = parity.is_route_permitted(route, allowed, prefixes, banned)
            self.assertTrue(ok, f"Expected live fdbase route {route} to be permitted (got: {reason})")

        for dead_route in (
            "/api/v1/ext/routes/workspace-hub-chat/conversations",
            "/api/v1/agent/runs/r-1/events",
            "/api/v1/auth/events",
            "/api/v1/auth/desktop/exchange",
            "/api/v1/bots/share",
        ):
            ok, _ = parity.is_route_permitted(dead_route, allowed, prefixes, banned)
            self.assertFalse(ok, f"Expected deleted legacy route {dead_route} to be rejected")

    def test_scans_extensions_and_catches_relative_dead_routes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write_synthetic_repo(root, "struct Empty {}")
            ext_dir = root / "Extensions" / "Share"
            ext_dir.mkdir(parents=True, exist_ok=True)
            (ext_dir / "ShareViewController.swift").write_text(
                'let dead = url.appendingPathComponent("api/v1/bots/share")\n',
                encoding="utf-8",
            )
            checked, errors = parity.verify_sources_against_contract(root)
            self.assertEqual(checked, 1)
            self.assertEqual(len(errors), 1)
            self.assertIn("Extensions/Share/ShareViewController.swift", errors[0])
            self.assertIn("/api/v1/bots/share", errors[0])


if __name__ == "__main__":
    unittest.main()
