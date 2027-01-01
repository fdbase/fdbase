#!/usr/bin/env python3
"""Deterministic OpenAPI 3.1 wire-contract parity gate for FDBase Android (stdlib only).

Validates that every Kotlin request DTO and wire payload in `core/network/` serializes
ONLY keys permitted by `fdbased`'s OpenAPI 3.1 (`additionalProperties: false`) schemas
and includes all required request fields, and that golden vector contracts match the
same schemas.

Runs 100% offline/standalone in CI against the embedded authoritative OpenAPI 3.1
baseline, and optionally diffs against a live `openapi.json` via `--openapi <path>`.
"""

from __future__ import annotations

import argparse
import json
from dataclasses import dataclass
from pathlib import Path
import re
import sys
from typing import Any


@dataclass(frozen=True)
class SchemaContract:
    endpoint: str
    method: str
    schema_name: str
    kotlin_file: str
    kotlin_class: str
    allowed_keys: frozenset[str]
    required_keys: frozenset[str]
    # Fields stripped at runtime before serialization (e.g., ApprovalDecision.copy(idempotencyKey = null))
    stripped_before_wire: frozenset[str] = frozenset()


# Authoritative OpenAPI 3.1 request-body contracts extracted from fdbase/fdbase docs/openapi.json.
# Every listed schema in fdbased uses Huma `additionalProperties: false`.
EMBEDDED_REQUEST_CONTRACTS: tuple[SchemaContract, ...] = (
    SchemaContract(
        endpoint="/api/v1/auth/login",
        method="POST",
        schema_name="LoginInputBody",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="LoginRequest",
        allowed_keys=frozenset({"username", "password", "client_type", "device_name", "issue_desktop_token"}),
        required_keys=frozenset({"username", "password"}),
    ),
    SchemaContract(
        endpoint="/api/v1/auth/desktop/exchange",
        method="POST",
        schema_name="DesktopExchangeInputBody",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="DesktopExchangeRequest",
        allowed_keys=frozenset({"code", "code_verifier", "device_name"}),
        required_keys=frozenset({"code", "code_verifier"}),
    ),
    SchemaContract(
        endpoint="/api/v1/auth/pair-codes/preview",
        method="POST",
        schema_name="PairCodePreviewInputBody",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="PairCodePreviewRequest",
        allowed_keys=frozenset({"code"}),
        required_keys=frozenset({"code"}),
    ),
    SchemaContract(
        endpoint="/api/v1/auth/pair-codes/redeem",
        method="POST",
        schema_name="PairCodeRedeemInputBody",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="PairCodeRedeemRequest",
        allowed_keys=frozenset({"code", "device_id", "device_name", "enroll_node", "capabilities"}),
        required_keys=frozenset({"code"}),
    ),
    SchemaContract(
        endpoint="/api/v1/agent/runs",
        method="POST",
        schema_name="CreateAgentRunInputBody",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="CreateAgentRunRequest",
        allowed_keys=frozenset({
            "agent_profile_id", "approval_mode", "billing_mode", "compute_node_id",
            "compute_node_slug", "conversation_id", "engine", "execution_locality",
            "locale", "mode", "model_alias", "parent_run_id", "prompt",
            "reasoning_effort", "space_id", "space_slug", "temperature",
            "thread_root_message_id", "timeout_seconds", "wait", "work_dir",
        }),
        required_keys=frozenset(),
    ),
    SchemaContract(
        endpoint="/api/v1/agent/runs/{run_id}/cancel",
        method="POST",
        schema_name="CancelAgentRunInputBody",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="CancelAgentRunRequest",
        allowed_keys=frozenset({"reason"}),
        required_keys=frozenset(),
    ),
    SchemaContract(
        endpoint="/api/v1/agent/runs/{run_id}/steer",
        method="POST",
        schema_name="SteerAgentRunInputBody",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="SteerAgentRunRequest",
        allowed_keys=frozenset({"client_send_key", "content", "mode", "promote_subagent_id"}),
        required_keys=frozenset({"client_send_key"}),
    ),
    SchemaContract(
        endpoint="/api/v1/agent/runs/{run_id}/clarify/{question_id}",
        method="POST",
        schema_name="ClarifyAgentRunInputBody",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/OkHttpFdbaseApiClient.kt",
        kotlin_class="ClarifyAgentRunWirePayload",
        allowed_keys=frozenset({"answers"}),
        required_keys=frozenset({"answers"}),
    ),
    SchemaContract(
        endpoint="/api/v1/approvals/{id}/decide",
        method="POST",
        schema_name="DecideApprovalInputBody",
        kotlin_file="core/model/src/main/kotlin/com/fdbase/mobile/core/model/WorkspaceModels.kt",
        kotlin_class="ApprovalDecision",
        allowed_keys=frozenset({"decision", "note", "reason", "self_confirm_ack"}),
        required_keys=frozenset({"decision"}),
        # OkHttpFdbaseApiClient.decideApproval strips idempotencyKey = null before encoding
        stripped_before_wire=frozenset({"idempotency_key"}),
    ),
    SchemaContract(
        endpoint="/api/v1/conversations",
        method="POST",
        schema_name="CreateConversationRequest",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="RustCreateConversationRequest",
        allowed_keys=frozenset({
            "agent_color", "agent_name", "model_override", "provider_id", "space_id", "title",
        }),
        required_keys=frozenset({"space_id"}),
    ),
    SchemaContract(
        endpoint="/api/v1/conversations/{id}/messages/stream",
        method="POST",
        schema_name="SendMessageRequest",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="StreamMessageRequest",
        allowed_keys=frozenset({
            "content", "model_override", "provider_id", "referenced_doc_ids", "reply_to_id",
        }),
        required_keys=frozenset({"content"}),
    ),
    SchemaContract(
        endpoint="/api/v1/approvals/{id}/decide",
        method="POST",
        schema_name="DecideApprovalRequest",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/OkHttpExpandedWorkspaceApiClient.kt",
        kotlin_class="KbDecideProposalRequestDto",
        allowed_keys=frozenset({"decision", "note"}),
        required_keys=frozenset({"decision"}),
    ),
    SchemaContract(
        endpoint="/api/v1/ontology/objects/query",
        method="POST",
        schema_name="QueryOntologyObjectsRequest",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="RustQueryOntologyObjectsRequest",
        allowed_keys=frozenset({"limit", "object_type_api_name", "object_type_id", "q", "space_id"}),
        required_keys=frozenset({"space_id"}),
    ),
    SchemaContract(
        endpoint="/api/v1/ontology/action-types/{id}/execute",
        method="POST",
        schema_name="ExecuteOntologyActionRequest",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="RustExecuteOntologyActionRequest",
        allowed_keys=frozenset({"note", "params_json", "target_object_id"}),
        required_keys=frozenset({"target_object_id", "params_json"}),
    ),
    SchemaContract(
        endpoint="/api/v1/ontology/spaces/{slug}/namespaces/{namespace}/actions/{actionType}/execute",
        method="POST",
        schema_name="ExecuteActionHTTPInputBody",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="ExecuteOntologyActionRequest",
        allowed_keys=frozenset({"dry_run", "parameters"}),
        required_keys=frozenset(),
    ),
    SchemaContract(
        endpoint="/api/v1/ontology/batch-query",
        method="POST",
        schema_name="BatchQueryHTTPInputBody",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="OntologyBatchQueryRequest",
        allowed_keys=frozenset({"queries", "space_slug"}),
        required_keys=frozenset({"queries"}),
    ),
    SchemaContract(
        endpoint="/api/v1/ontology/batch-query",
        method="POST",
        schema_name="BatchQueryHTTPItem",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/NetworkDtos.kt",
        kotlin_class="OntologyBatchQueryItem",
        allowed_keys=frozenset({
            "aggregates", "filters", "key", "limit", "namespace",
            "object_type", "offset", "sort", "space_slug", "where",
        }),
        required_keys=frozenset({"namespace", "object_type"}),
    ),
    SchemaContract(
        endpoint="/api/v1/spaces/{slug}/uploads/init",
        method="POST",
        schema_name="UploadInitInputBody",
        kotlin_file="core/network/src/main/kotlin/com/fdbase/mobile/core/network/VoiceCaptureDtos.kt",
        kotlin_class="VfsUploadInitRequest",
        allowed_keys=frozenset({"mime_type", "path", "size_bytes", "total_size"}),
        required_keys=frozenset({"path"}),
    ),
    SchemaContract(
        endpoint="/api/v1/spaces/{space_id}/memory/recall",
        method="POST",
        schema_name="MemoryRecallRequest",
        kotlin_file="feature/memory/src/main/kotlin/com/fdbase/mobile/feature/memory/MemoryContracts.kt",
        kotlin_class="MemoryRecallRequestDto",
        allowed_keys=frozenset({"query", "kind", "limit", "include_external_mcp"}),
        required_keys=frozenset({"query"}),
    ),
)

# Authoritative response schemas verified when --openapi is supplied.
EMBEDDED_RESPONSE_SCHEMAS: dict[str, frozenset[str]] = {
    "CapabilitiesOutputBody": frozenset({
        "server_version", "api_version", "min_desktop_version", "ws_protocol_version",
        "setup_required", "setup_token_required", "password_login_enabled", "oidc_enabled", "features",
    }),
    "PairCodePreview": frozenset({
        "org_name", "username", "display_name", "origin", "expires_at",
    }),
    "PairCodeRedeemOutputBody": frozenset({
        "user", "org", "session_id", "expires_at",
    }),
    "SessionInfo": frozenset({
        "id", "ip_addr", "user_agent", "created_at", "last_seen_at", "expires_at", "current",
    }),
    "SteerRunResponse": frozenset({
        "accepted", "run_id", "phase", "queue_depth",
    }),
    "ClarifyAnswerResponse": frozenset({
        "accepted", "run_id", "question_id",
    }),
    "DecideApprovalOutputBody": frozenset({
        "id", "status", "approval",
    }),
    "FileContent": frozenset({
        "rel_path", "name", "size_bytes", "mime_type", "content", "updated_at",
    }),
    "MemoryEntryView": frozenset({
        "id", "tier", "topic_path", "summary_line", "content", "source_uri",
        "author_kind", "version_rev", "updated_at",
    }),
    "MemoryForgetResponse": frozenset({
        "forgotten", "entry_id", "provider_id",
    }),
    "MemoryRecallResponse": frozenset({
        "hits", "active_driver", "external_fallback_notice",
    }),
}

DATA_CLASS_HEADER_RE = re.compile(
    r"(?:private\s+|internal\s+|public\s+)?data\s+class\s+([A-Za-z_][A-Za-z0-9_]*)\s*\("
)
SERIAL_NAME_RE = re.compile(r'@SerialName\(\s*"([^"]+)"\s*\)')
PROP_DECL_RE = re.compile(r"\b(?:val|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:")


def extract_kotlin_data_class_keys(source_text: str, class_name: str) -> set[str] | None:
    """Extract serialized JSON property keys for a Kotlin `@Serializable data class`."""
    for match in DATA_CLASS_HEADER_RE.finditer(source_text):
        if match.group(1) != class_name:
            continue
        start = match.end()
        depth = 1
        idx = start
        in_str = False
        while idx < len(source_text) and depth > 0:
            ch = source_text[idx]
            if ch == '"' and (idx == 0 or source_text[idx - 1] != "\\"):
                in_str = not in_str
            elif not in_str:
                if ch == "(":
                    depth += 1
                elif ch == ")":
                    depth -= 1
            idx += 1
        if depth != 0:
            return None
        params_block = source_text[start : idx - 1]
        return _parse_params_block(params_block)
    return None


def _parse_params_block(params_block: str) -> set[str]:
    """Split top-level constructor parameters and extract their serialized JSON names."""
    keys: set[str] = set()
    parts: list[str] = []
    buf: list[str] = []
    depth_paren = 0
    depth_angle = 0
    in_str = False
    for i, ch in enumerate(params_block):
        if ch == '"' and (i == 0 or params_block[i - 1] != "\\"):
            in_str = not in_str
        elif not in_str:
            if ch == "(":
                depth_paren += 1
            elif ch == ")":
                depth_paren = max(0, depth_paren - 1)
            elif ch == "<":
                depth_angle += 1
            elif ch == ">":
                depth_angle = max(0, depth_angle - 1)
            elif ch == "," and depth_paren == 0 and depth_angle == 0:
                parts.append("".join(buf))
                buf = []
                continue
        buf.append(ch)
    if buf:
        parts.append("".join(buf))

    for raw_param in parts:
        # Strip line comments inside parameter chunk
        cleaned_lines = [line.split("//", 1)[0] for line in raw_param.splitlines()]
        param = "\n".join(cleaned_lines).strip()
        if not param:
            continue
        if "@Transient" in param:
            continue
        prop_match = PROP_DECL_RE.search(param)
        if not prop_match:
            continue
        kotlin_name = prop_match.group(1)
        sn_match = SERIAL_NAME_RE.search(param)
        json_key = sn_match.group(1) if sn_match else kotlin_name
        keys.add(json_key)
    return keys


def load_openapi_schemas(openapi_path: Path) -> dict[str, dict[str, Any]]:
    spec = json.loads(openapi_path.read_text(encoding="utf-8"))
    if not isinstance(spec, dict):
        raise ValueError("OpenAPI root must be a JSON object")
    schemas = spec.get("components", {}).get("schemas", {})
    if not isinstance(schemas, dict):
        raise ValueError("OpenAPI components.schemas missing")
    return schemas


def check_kotlin_dtos(
    repo_root: Path,
    contracts: tuple[SchemaContract, ...],
    live_schemas: dict[str, dict[str, Any]] | None,
    errors: list[str],
) -> int:
    checked = 0
    file_cache: dict[str, str] = {}

    for contract in contracts:
        if contract.kotlin_file not in file_cache:
            kt_path = repo_root / contract.kotlin_file
            if not kt_path.is_file():
                errors.append(f"Missing Kotlin DTO file: {contract.kotlin_file}")
                continue
            file_cache[contract.kotlin_file] = kt_path.read_text(encoding="utf-8")

        keys = extract_kotlin_data_class_keys(file_cache[contract.kotlin_file], contract.kotlin_class)
        if keys is None:
            errors.append(
                f"Could not locate data class {contract.kotlin_class} in {contract.kotlin_file}"
            )
            continue

        wire_keys = keys - contract.stripped_before_wire
        allowed = contract.allowed_keys
        required = contract.required_keys

        # If a live OpenAPI 3.1 spec is supplied, enforce exact parity against it too!
        if live_schemas is not None:
            live_schema = live_schemas.get(contract.schema_name)
            if live_schema is None:
                errors.append(
                    f"OpenAPI schema {contract.schema_name!r} ({contract.method} {contract.endpoint}) "
                    "not found in provided --openapi spec"
                )
            else:
                live_props = {
                    k for k in live_schema.get("properties", {}).keys() if k != "$schema"
                }
                live_req = set(live_schema.get("required", []))
                if live_props != set(allowed):
                    extra_in_live = sorted(live_props - set(allowed))
                    missing_in_live = sorted(set(allowed) - live_props)
                    errors.append(
                        f"OpenAPI drift on {contract.schema_name}: "
                        f"added_upstream={extra_in_live}, removed_upstream={missing_in_live}"
                    )
                if live_req != set(required):
                    errors.append(
                        f"OpenAPI required-field drift on {contract.schema_name}: "
                        f"baseline={sorted(required)}, live={sorted(live_req)}"
                    )
                allowed = frozenset(live_props)
                required = frozenset(live_req)

        stray_keys = sorted(wire_keys - set(allowed))
        if stray_keys:
            errors.append(
                f"additionalProperties violation in {contract.kotlin_class} "
                f"({contract.method} {contract.endpoint} -> {contract.schema_name}): "
                f"unknown wire key(s) {stray_keys}"
            )

        missing_req = sorted(set(required) - wire_keys)
        if missing_req:
            errors.append(
                f"Missing required OpenAPI field(s) in {contract.kotlin_class} "
                f"({contract.schema_name}): {missing_req}"
            )

        checked += 1

    # Also verify embedded response schemas against live OpenAPI spec if provided
    if live_schemas is not None:
        for schema_name, expected_req in EMBEDDED_RESPONSE_SCHEMAS.items():
            live_schema = live_schemas.get(schema_name)
            if live_schema is None:
                errors.append(f"Response schema {schema_name!r} missing from provided --openapi spec")
                continue
            live_props = set(live_schema.get("properties", {}).keys()) - {"$schema"}
            missing_props = sorted(set(expected_req) - live_props)
            if missing_props:
                errors.append(
                    f"Response schema {schema_name!r} missing expected wire properties in --openapi: {missing_props}"
                )

    return checked


def check_golden_stream_vectors(
    repo_root: Path,
    errors: list[str],
) -> tuple[int, int]:
    golden_path = repo_root / "contracts" / "agent-stream-wire-golden.json"
    if not golden_path.is_file():
        errors.append("Missing contracts/agent-stream-wire-golden.json for golden wire-parity check")
        return 0, 0

    data = json.loads(golden_path.read_text(encoding="utf-8"))
    steer_allowed = {"client_send_key", "content", "mode", "promote_subagent_id"}
    clarify_allowed = {"answers"}

    steer_count = 0
    for vec in data.get("steer_vectors", []):
        vec_id = vec.get("id", "<unknown>")
        req = vec.get("request", {})
        stray = sorted(set(req.keys()) - steer_allowed)
        if stray:
            errors.append(f"Golden steer vector {vec_id} contains unknown OpenAPI keys: {stray}")
        if "client_send_key" not in req:
            errors.append(f"Golden steer vector {vec_id} missing required client_send_key")
        res = vec.get("response", {})
        for req_key in ("accepted", "run_id", "phase", "queue_depth"):
            if req_key not in res:
                errors.append(f"Golden steer vector {vec_id} response missing required key {req_key!r}")
        steer_count += 1

    clarify_count = 0
    for vec in data.get("clarify_vectors", []):
        vec_id = vec.get("id", "<unknown>")
        req = vec.get("answer_request", {})
        stray = sorted(set(req.keys()) - clarify_allowed)
        if stray:
            errors.append(f"Golden clarify vector {vec_id} contains unknown OpenAPI keys: {stray}")
        if "answers" not in req:
            errors.append(f"Golden clarify vector {vec_id} missing required 'answers'")
        res = vec.get("answer_response", {})
        for req_key in ("accepted", "run_id", "question_id"):
            if req_key not in res:
                errors.append(f"Golden clarify vector {vec_id} response missing required key {req_key!r}")
        clarify_count += 1

    return steer_count, clarify_count


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Deterministic OpenAPI 3.1 wire-contract parity gate for FDBase Android"
    )
    parser.add_argument(
        "--openapi",
        type=Path,
        default=None,
        help="Optional path to upstream fdbase docs/openapi.json for live schema drift checking",
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=None,
        help="Optional repository root override (defaults to parent of scripts/)",
    )
    args = parser.parse_args(argv)

    repo_root = (args.repo_root or Path(__file__).resolve().parent.parent).resolve()
    errors: list[str] = []

    live_schemas: dict[str, dict[str, Any]] | None = None
    if args.openapi is not None:
        openapi_path = args.openapi.expanduser().resolve()
        if not openapi_path.is_file():
            print(f"ERROR: --openapi file not found: {openapi_path}", file=sys.stderr)
            return 2
        try:
            live_schemas = load_openapi_schemas(openapi_path)
        except Exception as exc:
            print(f"ERROR: failed to parse --openapi file: {exc}", file=sys.stderr)
            return 2

    checked_dtos = check_kotlin_dtos(repo_root, EMBEDDED_REQUEST_CONTRACTS, live_schemas, errors)
    steer_n, clarify_n = check_golden_stream_vectors(repo_root, errors)

    if errors:
        print("FAILED OpenAPI 3.1 wire-contract parity gate:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    mode = "live OpenAPI 3.1 diff" if live_schemas is not None else "standalone embedded OpenAPI 3.1 baseline"
    print(
        f"PASS: OpenAPI 3.1 wire-contract parity verified ({checked_dtos} Kotlin request DTOs, "
        f"{steer_n} steer + {clarify_n} clarify golden vectors; mode={mode})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
