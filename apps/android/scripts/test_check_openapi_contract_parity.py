#!/usr/bin/env python3
"""Unit tests for scripts/check-openapi-contract-parity.py (stdlib only)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent / "check-openapi-contract-parity.py"
SPEC = importlib.util.spec_from_file_location("check_openapi_contract_parity", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
MOD = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MOD
SPEC.loader.exec_module(MOD)


class CheckOpenApiContractParityTest(unittest.TestCase):
    def test_extract_kotlin_data_class_keys_handles_serial_name_and_transient(self) -> None:
        kotlin = """
        @Serializable
        data class SampleDto(
            val id: String,
            @SerialName("client_send_key")
            val clientSendKey: String,
            val tags: Map<String, List<String>> = emptyMap(),
            @Transient
            val localOnly: String? = null,
            // trailing comment with val ignored: String
            @EncodeDefault
            @SerialName("enroll_node")
            val enrollNode: Boolean = false,
        )
        """
        keys = MOD.extract_kotlin_data_class_keys(kotlin, "SampleDto")
        self.assertEqual(keys, {"id", "client_send_key", "tags", "enroll_node"})

    def test_detects_additional_properties_violation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            kt_rel = "core/network/Sample.kt"
            kt_file = root / kt_rel
            kt_file.parent.mkdir(parents=True, exist_ok=True)
            kt_file.write_text(
                """
                @Serializable
                data class BadClarifyDto(
                    val answers: Map<String, String>,
                    val stray_extra_field: String = "",
                )
                """,
                encoding="utf-8",
            )
            contract = MOD.SchemaContract(
                endpoint="/api/v1/agent/runs/{run_id}/clarify/{question_id}",
                method="POST",
                schema_name="ClarifyAgentRunInputBody",
                kotlin_file=kt_rel,
                kotlin_class="BadClarifyDto",
                allowed_keys=frozenset({"answers"}),
                required_keys=frozenset({"answers"}),
            )
            errors: list[str] = []
            MOD.check_kotlin_dtos(root, (contract,), None, errors)
            self.assertEqual(len(errors), 1)
            self.assertIn("stray_extra_field", errors[0])

    def test_detects_missing_required_field(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            kt_rel = "core/network/Sample.kt"
            kt_file = root / kt_rel
            kt_file.parent.mkdir(parents=True, exist_ok=True)
            kt_file.write_text(
                """
                @Serializable
                data class IncompleteSteerDto(
                    val content: String = "",
                )
                """,
                encoding="utf-8",
            )
            contract = MOD.SchemaContract(
                endpoint="/api/v1/agent/runs/{run_id}/steer",
                method="POST",
                schema_name="SteerAgentRunInputBody",
                kotlin_file=kt_rel,
                kotlin_class="IncompleteSteerDto",
                allowed_keys=frozenset({"client_send_key", "content", "mode", "promote_subagent_id"}),
                required_keys=frozenset({"client_send_key"}),
            )
            errors: list[str] = []
            MOD.check_kotlin_dtos(root, (contract,), None, errors)
            self.assertEqual(len(errors), 1)
            self.assertIn("client_send_key", errors[0])

    def test_detects_live_openapi_schema_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            kt_rel = "core/network/Sample.kt"
            kt_file = root / kt_rel
            kt_file.parent.mkdir(parents=True, exist_ok=True)
            kt_file.write_text(
                """
                @Serializable
                data class PreviewDto(
                    val code: String,
                )
                """,
                encoding="utf-8",
            )
            contract = MOD.SchemaContract(
                endpoint="/api/v1/auth/pair-codes/preview",
                method="POST",
                schema_name="PairCodePreviewInputBody",
                kotlin_file=kt_rel,
                kotlin_class="PreviewDto",
                allowed_keys=frozenset({"code"}),
                required_keys=frozenset({"code"}),
            )
            live_schemas = {
                "PairCodePreviewInputBody": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["code"],
                    "properties": {
                        "$schema": {"type": "string"},
                        "code": {"type": "string"},
                        "new_upstream_field": {"type": "string"},
                    },
                },
            }
            errors: list[str] = []
            MOD.check_kotlin_dtos(root, (contract,), live_schemas, errors)
            self.assertTrue(any("new_upstream_field" in e for e in errors))

    def test_memory_placeholder_dtos_match_openapi_wire_keys(self) -> None:
        repo_root = Path(__file__).resolve().parent.parent
        kt_path = (
            repo_root
            / "feature/memory/src/main/kotlin/com/fdbase/mobile/feature/memory/MemoryContracts.kt"
        )
        source = kt_path.read_text(encoding="utf-8")

        entry_keys = MOD.extract_kotlin_data_class_keys(source, "MemoryEntryDto")
        self.assertEqual(
            entry_keys,
            {
                "id",
                "tier",
                "topic_path",
                "summary_line",
                "content",
                "source_uri",
                "author_kind",
                "version_rev",
                "stale",
                "updated_at",
            },
        )
        list_keys = MOD.extract_kotlin_data_class_keys(source, "MemoryListResponseDto")
        self.assertEqual(list_keys, {"entries", "memory_rev", "has_more"})
        forget_keys = MOD.extract_kotlin_data_class_keys(source, "MemoryForgetResponseDto")
        self.assertEqual(forget_keys, {"forgotten", "entry_id", "provider_id"})

    def test_standalone_gate_passes_on_repository(self) -> None:
        rc = MOD.main([])
        self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()
