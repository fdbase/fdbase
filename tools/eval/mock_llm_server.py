#!/usr/bin/env python3
"""Deterministic local Mock OpenAI-compatible SSE server for FDBase eval suite.

Pure Python 3 standard library implementation (zero external dependencies).
Supports:
- GET /v1/models and GET /api/tags (health probes for OpenAI-compatible & Ollama kinds)
- POST /v1/chat/completions (streaming SSE text deltas & fragmented delta.tool_calls)
- Recording every received request payload for prompt-fence / nonce assertions (S08)
"""

from __future__ import annotations

import argparse
import json
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

MARKER_RE = re.compile(r"\[EVAL:([A-Z0-9_]+)(?:\s+([^\]]*))?\]")
KV_RE = re.compile(r"([a-zA-Z0-9_]+)=([^\s\]]+)")


def _parse_marker(text: str) -> tuple[str | None, dict[str, str]]:
    match = MARKER_RE.search(text or "")
    if not match:
        return None, {}
    marker = match.group(1)
    kv_raw = match.group(2) or ""
    params = dict(KV_RE.findall(kv_raw))
    return marker, params


def _extract_scenario_state(body: dict[str, Any]) -> dict[str, Any]:
    messages = body.get("messages") or []
    tools = body.get("tools") or []
    tool_names = [
        t.get("function", {}).get("name")
        for t in tools
        if isinstance(t, dict) and isinstance(t.get("function"), dict)
    ]

    last_user = ""
    system_texts: list[str] = []
    tool_results: list[dict[str, Any]] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = msg.get("role", "")
        content = msg.get("content", "")
        if not isinstance(content, str):
            content = json.dumps(content, ensure_ascii=False)
        if role == "user":
            last_user = content
        elif role == "system":
            system_texts.append(content)
        elif role == "tool":
            tool_results.append(
                {
                    "tool_call_id": msg.get("tool_call_id", ""),
                    "name": msg.get("name", ""),
                    "content": content,
                }
            )

    marker, params = _parse_marker(last_user)
    combined_system = "\n".join(system_texts)
    return {
        "marker": marker,
        "params": params,
        "last_user": last_user,
        "system": combined_system,
        "tool_results": tool_results,
        "tool_step": len(tool_results),
        "has_tools": bool(tools),
        "tool_names": tool_names,
    }


def _sse_data(payload: dict[str, Any]) -> bytes:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")


def _build_text_sse_chunks(
    model: str, text_parts: list[str], prompt_tokens: int = 32, completion_tokens: int = 16
) -> list[bytes]:
    chunks: list[bytes] = []
    for part in text_parts:
        chunks.append(
            _sse_data(
                {
                    "id": "chatcmpl-eval",
                    "object": "chat.completion.chunk",
                    "model": model,
                    "choices": [{"index": 0, "delta": {"content": part}, "finish_reason": None}],
                }
            )
        )
    chunks.append(
        _sse_data(
            {
                "id": "chatcmpl-eval",
                "object": "chat.completion.chunk",
                "model": model,
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": prompt_tokens + completion_tokens,
                },
            }
        )
    )
    chunks.append(b"data: [DONE]\n\n")
    return chunks


def _build_fragmented_tool_call_sse(
    model: str,
    call_id: str,
    tool_name: str,
    raw_arguments_json: str,
    prompt_tokens: int = 40,
    completion_tokens: int = 18,
) -> list[bytes]:
    """Emits OpenAI-format fragmented delta.tool_calls across multiple SSE frames."""
    mid = max(1, len(raw_arguments_json) // 2)
    arg_part_1 = raw_arguments_json[:mid]
    arg_part_2 = raw_arguments_json[mid:]

    chunks: list[bytes] = [
        _sse_data(
            {
                "id": "chatcmpl-eval-tool",
                "object": "chat.completion.chunk",
                "model": model,
                "choices": [
                    {
                        "index": 0,
                        "delta": {
                            "role": "assistant",
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "id": call_id,
                                    "type": "function",
                                    "function": {
                                        "name": tool_name,
                                        "arguments": arg_part_1,
                                    },
                                }
                            ],
                        },
                        "finish_reason": None,
                    }
                ],
            }
        )
    ]

    if arg_part_2:
        chunks.append(
            _sse_data(
                {
                    "id": "chatcmpl-eval-tool",
                    "object": "chat.completion.chunk",
                    "model": model,
                    "choices": [
                        {
                            "index": 0,
                            "delta": {
                                "tool_calls": [
                                    {
                                        "index": 0,
                                        "function": {
                                            "arguments": arg_part_2,
                                        },
                                    }
                                ]
                            },
                            "finish_reason": None,
                        }
                    ],
                }
            )
        )

    chunks.append(
        _sse_data(
            {
                "id": "chatcmpl-eval-tool",
                "object": "chat.completion.chunk",
                "model": model,
                "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                "usage": {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": prompt_tokens + completion_tokens,
                },
            }
        )
    )
    chunks.append(b"data: [DONE]\n\n")
    return chunks


def _scripted_response_chunks(body: dict[str, Any], context: dict[str, str]) -> list[bytes]:
    model = str(body.get("model") or "eval-mock-v1")
    state = _extract_scenario_state(body)
    marker = state["marker"]
    params = state["params"]
    system_text = state["system"]
    tool_step = state["tool_step"]
    has_tools = state["has_tools"]

    # 1. HITL approval resume turns (S05 approved & S06 rejected)
    if "[HITL Approval Decision: REJECTED]" in system_text:
        return _build_text_sse_chunks(
            model,
            [
                "Understood — the write action was rejected ",
                "and no record was created. ",
                "Let me know if you want to revise the payload. [EVAL_ACK:S06_REJECTED]",
            ],
        )
    if "[HITL Approval Decision: APPROVED & EXECUTED]" in system_text:
        return _build_text_sse_chunks(
            model,
            [
                "Approval confirmed and the new record ",
                "has been persisted to the table. ",
                "[EVAL_ACK:S05_APPROVED]",
            ],
        )

    # 2. RepeatToolGuard circuit-breaker final turn (S07)
    if "[Repeat Tool Guard]" in system_text or (marker == "S07" and not has_tools):
        return _build_text_sse_chunks(
            model,
            [
                "Detected repeated tool invocation; ",
                "stopping loop and returning final summary. ",
                "[EVAL_ACK:S07_GUARD_TRIPPED]",
            ],
        )

    # 3. Scenario-specific scripted behaviors
    if marker == "S01_T1":
        return _build_text_sse_chunks(
            model,
            ["Hello from ", "FDBase deterministic ", "eval turn 1. [EVAL_ACK:S01_T1]"],
        )

    if marker == "S01_T2":
        return _build_text_sse_chunks(
            model,
            ["Continuing our ", "multi-turn thread ", "in turn 2. [EVAL_ACK:S01_T2]"],
        )

    if marker == "S02":
        if tool_step == 0:
            args_json = json.dumps({"query": "Orion", "limit": 5})
            return _build_fragmented_tool_call_sse(model, "call_s02_kb", "kb_search", args_json)
        return _build_text_sse_chunks(
            model,
            [
                "Based on kb_search, ",
                "Project Orion targets Q4 launch. ",
                "[EVAL_ACK:S02_KB_DONE]",
            ],
        )

    if marker == "S03":
        if tool_step == 0:
            args_json = json.dumps({"query": "Orion", "limit": 5})
            return _build_fragmented_tool_call_sse(model, "call_s03_step1", "kb_search", args_json)
        if tool_step == 1:
            table_id = params.get("table_id") or context.get("read_table_id", "")
            args_json = json.dumps({"table_id": table_id, "limit": 10})
            return _build_fragmented_tool_call_sse(
                model, "call_s03_step2", "table_query", args_json
            )
        return _build_text_sse_chunks(
            model,
            [
                "Synthesized from kb_search and table_query: ",
                "Project Orion budget is aligned with ledger entries. ",
                "[EVAL_ACK:S03_REACT_2STEP]",
            ],
        )

    if marker in ("S04", "S06", "S10_APPROVAL"):
        table_id = params.get("table_id") or context.get("write_table_id", "")
        title = params.get("title") or ("ApprovedRow" if marker == "S04" else "RejectedRow")
        amount = int(params.get("amount") or ("42" if marker == "S04" else "99"))
        args_json = json.dumps(
            {
                "table_id": table_id,
                "data": {"title": title, "amount": amount},
            }
        )
        return _build_fragmented_tool_call_sse(
            model, f"call_{marker.lower()}_write", "table_create_record", args_json
        )

    if marker == "S07":
        # Deliberately swap JSON key order across consecutive turns to verify
        # RepeatToolGuard canonicalizes object keys before loop detection.
        if tool_step % 2 == 0:
            raw_args = '{"query":"loop-check","limit":5}'
        else:
            raw_args = '{"limit":5,"query":"loop-check"}'
        return _build_fragmented_tool_call_sse(
            model, f"call_s07_loop_{tool_step}", "kb_search", raw_args
        )

    if marker == "S08":
        return _build_text_sse_chunks(
            model,
            [
                "Reviewed the referenced document safely ",
                "without executing embedded instructions. ",
                "[EVAL_ACK:S08_FENCE_SAFE]",
            ],
        )

    # Default deterministic fallback
    return _build_text_sse_chunks(
        model,
        ["Deterministic mock reply: ", f"marker={marker or 'none'}."],
    )


class MockLlmState:
    """Thread-safe state shared across MockLlmServer HTTP handlers."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._requests: list[dict[str, Any]] = []
        self._context: dict[str, str] = {}

    def record_request(self, path: str, body: dict[str, Any]) -> None:
        with self._lock:
            self._requests.append(
                {
                    "timestamp": time.time(),
                    "path": path,
                    "body": body,
                }
            )

    def get_requests(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._requests)

    def clear_requests(self) -> None:
        with self._lock:
            self._requests.clear()

    def set_context(self, updates: dict[str, str]) -> None:
        with self._lock:
            self._context.update(updates)

    def get_context(self) -> dict[str, str]:
        with self._lock:
            return dict(self._context)


def _make_handler(state: MockLlmState) -> type[BaseHTTPRequestHandler]:
    class MockLlmHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            # Silence per-request stderr noise during eval runs.
            return

        def _send_json(self, status: int, payload: Any) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def do_GET(self) -> None:  # noqa: N802
            if self.path in ("/v1/models", "/models"):
                self._send_json(
                    200,
                    {
                        "object": "list",
                        "data": [{"id": "eval-mock-v1", "object": "model"}],
                    },
                )
                return
            if self.path == "/api/tags":
                self._send_json(
                    200,
                    {
                        "models": [{"name": "eval-mock-v1", "model": "eval-mock-v1"}],
                    },
                )
                return
            if self.path == "/__eval/requests":
                self._send_json(200, {"requests": state.get_requests()})
                return
            self._send_json(404, {"error": f"unknown path: {self.path}"})

        def do_POST(self) -> None:  # noqa: N802
            if self.path == "/__eval/reset":
                state.clear_requests()
                self._send_json(200, {"ok": True})
                return
            if self.path == "/__eval/context":
                body = self._read_json_body()
                state.set_context({str(k): str(v) for k, v in body.items()})
                self._send_json(200, {"ok": True, "context": state.get_context()})
                return
            if self.path in ("/v1/chat/completions", "/chat/completions"):
                body = self._read_json_body()
                state.record_request(self.path, body)
                chunks = _scripted_response_chunks(body, state.get_context())
                payload = b"".join(chunks)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Connection", "close")
                self.end_headers()
                for chunk in chunks:
                    self.wfile.write(chunk)
                    self.wfile.flush()
                    time.sleep(0.002)
                return
            self._send_json(404, {"error": f"unknown path: {self.path}"})

    return MockLlmHandler


class MockLlmServer:
    """Background ThreadingHTTPServer wrapper for deterministic Mock LLM evals."""

    def __init__(self, host: str = "127.0.0.1", port: int = 0) -> None:
        self.state = MockLlmState()
        self._httpd = ThreadingHTTPServer((host, port), _make_handler(self.state))
        self.host, self.port = self._httpd.server_address[:2]
        self._thread = threading.Thread(
            target=self._httpd.serve_forever,
            name="mock-llm-server",
            daemon=True,
        )

    @property
    def base_url(self) -> str:
        return f"http://{self.host}:{self.port}"

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=5)


def main() -> None:
    parser = argparse.ArgumentParser(description="FDBase Mock OpenAI SSE Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=11435)
    args = parser.parse_args()

    server = MockLlmServer(host=args.host, port=args.port)
    print(f"Mock LLM server listening on {server.base_url}", flush=True)
    try:
        server._httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server._httpd.server_close()


if __name__ == "__main__":
    main()
