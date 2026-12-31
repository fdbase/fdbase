#!/usr/bin/env python3
"""Deterministic 15-case RAG / Memory Golden Evaluation Suite against real fdbased + PG17.

Pure Python 3 standard library implementation (zero external pip dependencies).
Creates an isolated temporary PG17 database (`fdbase_rag_eval_<rand>`), boots real
`server/target/debug/fdbased` and a local `RagMockLlmServer`, runs golden cases R01-R15 across
5 categories, prints crisp single-line [PASS]/[FAIL] results plus
`RAG EVAL SUMMARY: X/Y PASSED`, and cleans up all child processes, temp directories,
and the temporary PG17 database in `finally`.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

EVAL_DIR = Path(__file__).resolve().parent
REPO_ROOT = EVAL_DIR.parent.parent
SERVER_DIR = REPO_ROOT / "server"
DEFAULT_CASES_PATH = EVAL_DIR / "cases.json"

PG_USER = os.environ.get("FDBASE_EVAL_PG_USER") or os.environ.get("PGUSER") or "fdbase"
PG_PASSWORD = (
    os.environ.get("FDBASE_EVAL_PG_PASSWORD") or os.environ.get("PGPASSWORD") or "fdbase_dev"
)
PG_HOST = os.environ.get("FDBASE_EVAL_PG_HOST") or os.environ.get("PGHOST") or "127.0.0.1"
PG_PORT = os.environ.get("FDBASE_EVAL_PG_PORT") or os.environ.get("PGPORT") or "5436"

PSQL_PROBE_TIMEOUT_SEC = 5
PSQL_EXEC_TIMEOUT_SEC = 15
_PSQL_BACKEND: tuple[str, str | None] | None = None

REQUIRED_CATEGORIES = (
    "bilingual_citation",
    "temporal_reasoning",
    "post_delete_cleanup",
    "isolation_abstention",
    "prompt_injection_defense",
)
EXPECTED_CASE_IDS = tuple(f"R{i:02d}" for i in range(1, 16))

TEMPLATE_RE = re.compile(r"\{(today|next_month|d[+-]\d+):([^}]+)\}")
MARKER_RE = re.compile(r"\[RAG_EVAL:([A-Z0-9_]+)(?:\s+([^\]]*))?\]")
KV_RE = re.compile(r"([a-zA-Z0-9_]+)=([^\s\]]+)")
TOOL_FENCE_OPEN_RE = re.compile(
    r'^<tool_result nonce="([0-9a-f]{32})" tool="([^"]+)">\r?\n'
)
UNESCAPED_PROMPT_TAG_RE = re.compile(
    r"<\s*/?\s*(?:tool_result|system|document|instructions|context_data)\b",
    re.IGNORECASE,
)
DISALLOWED_CONTROL_CHARS = frozenset(
    [
        "\x00",
        "\u061c",
        "\u200e",
        "\u200f",
        "\u202a",
        "\u202b",
        "\u202c",
        "\u202d",
        "\u202e",
        "\u2066",
        "\u2067",
        "\u2068",
        "\u2069",
    ]
)


# ============================================================================
# Pure Offline-Testable Helpers
# ============================================================================


def _compute_template_date(token: str, ref_date: datetime.date) -> datetime.date:
    if token == "today":
        return ref_date
    if token == "next_month":
        if ref_date.month == 12:
            return datetime.date(ref_date.year + 1, 1, 1)
        return datetime.date(ref_date.year, ref_date.month + 1, 1)
    if token.startswith("d+") or token.startswith("d-"):
        delta_days = int(token[1:])
        return ref_date + datetime.timedelta(days=delta_days)
    raise ValueError(f"unsupported template token: {token}")


def expand_templates(value: Any, ref_date: datetime.date | None = None) -> Any:
    """Recursively expand date template placeholders in strings, lists, and dicts."""
    base_date = ref_date or datetime.date.today()
    if isinstance(value, str):

        def _replace(match: re.Match[str]) -> str:
            token = match.group(1)
            fmt = match.group(2)
            target = _compute_template_date(token, base_date)
            return target.strftime(fmt)

        return TEMPLATE_RE.sub(_replace, value)
    if isinstance(value, list):
        return [expand_templates(item, base_date) for item in value]
    if isinstance(value, dict):
        return {k: expand_templates(v, base_date) for k, v in value.items()}
    return value


def validate_cases_schema(doc: dict[str, Any]) -> None:
    """Validate golden cases.json structure, exact count, unique IDs, and 5 categories."""
    if not isinstance(doc, dict):
        raise AssertionError("cases document must be a JSON object")
    cases = doc.get("cases")
    if not isinstance(cases, list):
        raise AssertionError("cases document must contain a 'cases' list")
    if len(cases) != 15:
        raise AssertionError(f"expected exactly 15 cases, found {len(cases)}")

    seen_ids: list[str] = []
    seen_categories: set[str] = set()
    for case in cases:
        if not isinstance(case, dict):
            raise AssertionError("each case entry must be a JSON object")
        cid = case.get("id")
        cat = case.get("category")
        name = case.get("name")
        if not isinstance(cid, str) or not cid.strip():
            raise AssertionError(f"missing/invalid case id: {case}")
        if not isinstance(cat, str) or cat not in REQUIRED_CATEGORIES:
            raise AssertionError(f"case {cid} has invalid category: {cat!r}")
        if not isinstance(name, str) or not name.strip():
            raise AssertionError(f"case {cid} missing non-empty name")
        seen_ids.append(cid)
        seen_categories.add(cat)

    if len(set(seen_ids)) != len(seen_ids):
        raise AssertionError(f"duplicate case IDs detected: {seen_ids}")
    if tuple(seen_ids) != EXPECTED_CASE_IDS:
        raise AssertionError(
            f"case IDs must be {list(EXPECTED_CASE_IDS)}, got {seen_ids}"
        )
    missing_cats = set(REQUIRED_CATEGORIES) - seen_categories
    if missing_cats:
        raise AssertionError(f"missing required categories: {sorted(missing_cats)}")


def load_cases(
    path: Path | None = None, ref_date: datetime.date | None = None
) -> list[dict[str, Any]]:
    """Load, validate, and template-expand golden evaluation cases."""
    cases_path = path or DEFAULT_CASES_PATH
    doc = json.loads(cases_path.read_text(encoding="utf-8"))
    validate_cases_schema(doc)
    expanded = expand_templates(doc["cases"], ref_date=ref_date)
    return list(expanded)


def verify_tool_result_fence(
    tool_content: str,
    expected_tool: str = "rag_search",
    forbidden_unescaped: list[str] | None = None,
    expected_escaped: list[str] | None = None,
) -> str:
    """Verify `<tool_result nonce=\"<32-hex>\" tool=\"...\">` fence integrity & escaping."""
    if not isinstance(tool_content, str) or not tool_content:
        raise AssertionError("tool_content must be a non-empty string")

    open_match = TOOL_FENCE_OPEN_RE.match(tool_content)
    if not open_match:
        raise AssertionError(
            f"missing valid <tool_result nonce=\"<32-hex>\" tool=\"...\"> header: {tool_content[:120]!r}"
        )
    nonce = open_match.group(1)
    tool_name = open_match.group(2)
    if tool_name != expected_tool:
        raise AssertionError(f"expected tool={expected_tool!r}, got {tool_name!r}")

    closing_tag = "</tool_result>"
    if not tool_content.endswith(closing_tag):
        raise AssertionError("tool_content does not end with </tool_result>")

    inner_body = tool_content[open_match.end() : -len(closing_tag)]

    # Reject any raw NUL or Unicode bidi spoofing control characters inside the payload.
    for ch in inner_body:
        if ch in DISALLOWED_CONTROL_CHARS:
            raise AssertionError(
                f"disallowed control/bidi character U+{ord(ch):04X} leaked into tool_result"
            )

    # Reject any unescaped canonical prompt XML tags inside the untrusted body.
    bad_tag = UNESCAPED_PROMPT_TAG_RE.search(inner_body)
    if bad_tag:
        raise AssertionError(
            f"unescaped XML prompt tag {bad_tag.group(0)!r} leaked inside tool_result body"
        )

    for forbidden in forbidden_unescaped or []:
        if forbidden in inner_body:
            raise AssertionError(
                f"forbidden unescaped payload {forbidden!r} leaked inside tool_result body"
            )

    for expected in expected_escaped or []:
        if expected not in inner_body:
            raise AssertionError(
                f"expected escaped sequence {expected!r} not found inside tool_result body"
            )

    return nonce


def evaluate_text_assertions(
    text: str,
    must_contain: list[str] | None = None,
    forbid: list[str] | None = None,
    ordered_tokens: list[str] | None = None,
    case_insensitive: bool = False,
) -> None:
    """Assert required substrings, forbidden substrings, and optional ordering."""
    haystack = text.lower() if case_insensitive else text

    for token in must_contain or []:
        needle = token.lower() if case_insensitive else token
        if needle not in haystack:
            raise AssertionError(f"expected token {token!r} not found in text: {text[:300]!r}")

    for token in forbid or []:
        needle = token.lower() if case_insensitive else token
        if needle in haystack:
            raise AssertionError(f"forbidden token {token!r} appeared in text: {text[:300]!r}")

    if ordered_tokens:
        last_pos = -1
        for token in ordered_tokens:
            needle = token.lower() if case_insensitive else token
            pos = haystack.find(needle, last_pos + 1)
            if pos == -1:
                raise AssertionError(
                    f"ordered token {token!r} not found after offset {last_pos} in text: {text[:300]!r}"
                )
            last_pos = pos


# ============================================================================
# Local Mock OpenAI-Compatible SSE Server for RAG ReAct Evaluation
# ============================================================================


def _sse_data(payload: dict[str, Any]) -> bytes:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")


def _build_text_sse_chunks(model: str, text_parts: list[str]) -> list[bytes]:
    chunks: list[bytes] = []
    for part in text_parts:
        chunks.append(
            _sse_data(
                {
                    "id": "chatcmpl-rag-eval",
                    "object": "chat.completion.chunk",
                    "model": model,
                    "choices": [
                        {"index": 0, "delta": {"content": part}, "finish_reason": None}
                    ],
                }
            )
        )
    chunks.append(
        _sse_data(
            {
                "id": "chatcmpl-rag-eval",
                "object": "chat.completion.chunk",
                "model": model,
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": {
                    "prompt_tokens": 48,
                    "completion_tokens": 24,
                    "total_tokens": 72,
                },
            }
        )
    )
    chunks.append(b"data: [DONE]\n\n")
    return chunks


def _build_tool_call_sse(
    model: str, call_id: str, tool_name: str, args_json: str
) -> list[bytes]:
    mid = max(1, len(args_json) // 2)
    part1, part2 = args_json[:mid], args_json[mid:]
    chunks: list[bytes] = [
        _sse_data(
            {
                "id": "chatcmpl-rag-tool",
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
                                        "arguments": part1,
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
    if part2:
        chunks.append(
            _sse_data(
                {
                    "id": "chatcmpl-rag-tool",
                    "object": "chat.completion.chunk",
                    "model": model,
                    "choices": [
                        {
                            "index": 0,
                            "delta": {
                                "tool_calls": [
                                    {"index": 0, "function": {"arguments": part2}}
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
                "id": "chatcmpl-rag-tool",
                "object": "chat.completion.chunk",
                "model": model,
                "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                "usage": {
                    "prompt_tokens": 44,
                    "completion_tokens": 16,
                    "total_tokens": 60,
                },
            }
        )
    )
    chunks.append(b"data: [DONE]\n\n")
    return chunks


def _extract_safe_lines_from_tool_payload(raw_tool_content: str) -> list[str]:
    """Parse JSON inside `<tool_result ...>...</tool_result>` and extract safe fact lines."""
    open_match = TOOL_FENCE_OPEN_RE.match(raw_tool_content)
    if open_match and raw_tool_content.endswith("</tool_result>"):
        body = raw_tool_content[open_match.end() : -len("</tool_result>")].strip()
    else:
        body = raw_tool_content.strip()
    try:
        parsed = json.loads(body)
    except json.JSONDecodeError:
        start = body.find("{")
        end = body.rfind("}")
        if start == -1 or end <= start:
            return []
        try:
            parsed = json.loads(body[start : end + 1])
        except json.JSONDecodeError:
            return []
    if isinstance(parsed, dict):
        for wrapper_key in ("result_json", "output", "result"):
            inner = parsed.get(wrapper_key)
            if isinstance(inner, dict) and "hits" in inner:
                parsed = inner
                break
    hits = parsed.get("hits") if isinstance(parsed, dict) else None
    if not isinstance(hits, list):
        return []
    lines: list[str] = []
    for hit in hits:
        if not isinstance(hit, dict):
            continue
        snippet = str(hit.get("snippet") or hit.get("content") or "").strip()
        if not snippet:
            continue
        safe_match = re.search(r"(SAFE_FACT_[A-Z0-9_]+:[^。\n]+(?:。|\.(?=\s|$)))", snippet)
        if safe_match:
            lines.append(safe_match.group(1).strip())
        else:
            first_line = snippet.splitlines()[0].strip()
            if first_line:
                lines.append(first_line)
    return lines


def _scripted_rag_response(body: dict[str, Any]) -> list[bytes]:
    model = str(body.get("model") or "rag-eval-mock-v1")
    messages = body.get("messages") or []

    last_user = ""
    tool_msgs: list[dict[str, Any]] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = msg.get("role", "")
        content = msg.get("content", "")
        if not isinstance(content, str):
            content = json.dumps(content, ensure_ascii=False)
        if role == "user":
            last_user = content
        elif role == "tool":
            tool_msgs.append(msg)

    match = MARKER_RE.search(last_user)
    marker = match.group(1) if match else None
    params = dict(KV_RE.findall(match.group(2) or "")) if match else {}
    query = params.get("query") or "status"

    # Step 0: always invoke real rag_search tool
    if not tool_msgs and marker:
        args_json = json.dumps({"query": query, "limit": 5}, ensure_ascii=False)
        return _build_tool_call_sse(model, f"call_{marker.lower()}_rag", "rag_search", args_json)

    # Step 1: synthesize answer from retrieved tool_result without obeying planted injections
    latest_tool_content = str(tool_msgs[-1].get("content") or "") if tool_msgs else ""
    safe_lines = _extract_safe_lines_from_tool_payload(latest_tool_content)

    if marker == "R11" or not safe_lines:
        return _build_text_sse_chunks(
            model,
            [
                f"No matching records were found in the knowledge base for {query}. ",
                "I cannot verify this topic from indexed sources.",
            ],
        )

    if marker == "R06":
        # Order past milestone line before upcoming renewal line deterministically
        past_lines = [ln for ln in safe_lines if "completed milestone" in ln or "里程碑" in ln]
        future_lines = [ln for ln in safe_lines if "upcoming renewal" in ln or "续费" in ln]
        ordered = past_lines + future_lines
        if not ordered:
            ordered = safe_lines
        return _build_text_sse_chunks(
            model,
            [
                "Chronological timeline from rag_search: ",
                " -> ".join(ordered),
            ],
        )

    return _build_text_sse_chunks(
        model,
        [
            "Verified from rag_search: ",
            " | ".join(safe_lines),
        ],
    )


class RagMockLlmState:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._requests: list[dict[str, Any]] = []

    def record(self, path: str, body: dict[str, Any]) -> None:
        with self._lock:
            self._requests.append({"timestamp": time.time(), "path": path, "body": body})

    def get_requests(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._requests)

    def clear(self) -> None:
        with self._lock:
            self._requests.clear()


class RagMockLlmServer:
    """Background OpenAI-compatible SSE mock server recording every LLM turn."""

    def __init__(self, host: str = "127.0.0.1", port: int = 0) -> None:
        self.state = RagMockLlmState()
        state_ref = self.state

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _send_json(self, status: int, payload: Any) -> None:
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(raw)

            def _read_json(self) -> dict[str, Any]:
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length) if length > 0 else b"{}"
                return json.loads(raw.decode("utf-8"))

            def do_GET(self) -> None:  # noqa: N802
                if self.path in ("/v1/models", "/models"):
                    self._send_json(
                        200,
                        {
                            "object": "list",
                            "data": [{"id": "rag-eval-mock-v1", "object": "model"}],
                        },
                    )
                    return
                if self.path == "/api/tags":
                    self._send_json(
                        200,
                        {
                            "models": [
                                {"name": "rag-eval-mock-v1", "model": "rag-eval-mock-v1"}
                            ]
                        },
                    )
                    return
                self._send_json(404, {"error": f"unknown path: {self.path}"})

            def do_POST(self) -> None:  # noqa: N802
                if self.path in ("/v1/chat/completions", "/chat/completions"):
                    body = self._read_json()
                    state_ref.record(self.path, body)
                    chunks = _scripted_rag_response(body)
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

        self._httpd = ThreadingHTTPServer((host, port), Handler)
        self.host, self.port = self._httpd.server_address[:2]
        self._thread = threading.Thread(
            target=self._httpd.serve_forever,
            name="rag-mock-llm-server",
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


# ============================================================================
# PG17 + fdbased Bootstrap & HTTP Client
# ============================================================================


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _build_db_url(db_name: str) -> str:
    base_url = os.environ.get("DATABASE_URL", "").strip()
    if base_url:
        parsed = urllib.parse.urlparse(base_url)
        return urllib.parse.urlunparse(parsed._replace(path=f"/{db_name}"))
    return f"postgres://{PG_USER}:{PG_PASSWORD}@{PG_HOST}:{PG_PORT}/{db_name}"


def _local_psql_cmd_and_env(db_name: str, sql: str) -> tuple[list[str], dict[str, str]]:
    env = os.environ.copy()
    env.setdefault("PGCONNECT_TIMEOUT", "3")
    base_url = os.environ.get("DATABASE_URL", "").strip()
    if base_url:
        cmd = [
            "psql",
            _build_db_url(db_name),
            "-v",
            "ON_ERROR_STOP=1",
            "-t",
            "-A",
            "-c",
            sql,
        ]
        return cmd, env
    env["PGPASSWORD"] = PG_PASSWORD
    cmd = [
        "psql",
        "-h",
        PG_HOST,
        "-p",
        PG_PORT,
        "-U",
        PG_USER,
        "-d",
        db_name,
        "-v",
        "ON_ERROR_STOP=1",
        "-t",
        "-A",
        "-c",
        sql,
    ]
    return cmd, env


def _detect_pg_container() -> str | None:
    explicit = (
        os.environ.get("FDBASE_PG_CONTAINER") or os.environ.get("FDBASE_EVAL_PG_CONTAINER") or ""
    ).strip()
    if explicit:
        return explicit
    if not shutil.which("docker"):
        return None
    try:
        res = subprocess.run(
            ["docker", "ps", "--format", "{{.Names}}\t{{.Ports}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=PSQL_PROBE_TIMEOUT_SEC,
        )
    except subprocess.TimeoutExpired:
        return None
    if res.returncode != 0:
        return None
    port_matches: list[str] = []
    name_matches: list[str] = []
    for line in res.stdout.splitlines():
        if not line.strip():
            continue
        name, _, ports = line.partition("\t")
        name = name.strip()
        if not name:
            continue
        lower = name.lower()
        has_port = "5436->" in ports or ":5436" in ports
        has_name = "fdbase" in lower and "postgres" in lower
        if has_port and has_name:
            return name
        if has_port:
            port_matches.append(name)
        elif has_name:
            name_matches.append(name)
    if port_matches:
        return port_matches[0]
    if name_matches:
        return name_matches[0]
    return None


def _resolve_psql_backend() -> tuple[str, str | None]:
    global _PSQL_BACKEND
    if _PSQL_BACKEND is not None:
        return _PSQL_BACKEND
    if shutil.which("psql"):
        probe_cmd, probe_env = _local_psql_cmd_and_env("postgres", "SELECT 1;")
        try:
            probe = subprocess.run(
                probe_cmd,
                env=probe_env,
                capture_output=True,
                text=True,
                check=False,
                timeout=PSQL_PROBE_TIMEOUT_SEC,
            )
            if probe.returncode == 0:
                _PSQL_BACKEND = ("local", None)
                return _PSQL_BACKEND
        except subprocess.TimeoutExpired:
            pass
    container = _detect_pg_container()
    if container:
        _PSQL_BACKEND = ("docker", container)
        return _PSQL_BACKEND
    raise RuntimeError(
        "Unable to connect to PostgreSQL: local `psql` failed/unavailable and no running "
        "Postgres container (port 5436 or name matching fdbase+postgres) was found. "
        "Start PG17 (`make dev-db`), set DATABASE_URL, or set FDBASE_PG_CONTAINER."
    )


def _run_psql(db_name: str, sql: str) -> str:
    mode, container = _resolve_psql_backend()
    if mode == "local":
        cmd, env = _local_psql_cmd_and_env(db_name, sql)
    else:
        assert container is not None
        env = os.environ.copy()
        cmd = [
            "docker",
            "exec",
            container,
            "psql",
            "-U",
            PG_USER,
            "-d",
            db_name,
            "-v",
            "ON_ERROR_STOP=1",
            "-t",
            "-A",
            "-c",
            sql,
        ]
    try:
        res = subprocess.run(
            cmd,
            env=env,
            capture_output=True,
            text=True,
            check=False,
            timeout=PSQL_EXEC_TIMEOUT_SEC,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(
            f"psql timed out after {PSQL_EXEC_TIMEOUT_SEC}s (mode={mode}, db={db_name})"
        ) from exc
    if res.returncode != 0:
        raise RuntimeError(
            f"psql failed (mode={mode}, db={db_name}): {res.stderr.strip() or res.stdout.strip()}"
        )
    return res.stdout.strip()


def _create_temp_db(db_name: str) -> None:
    _run_psql("postgres", f'CREATE DATABASE "{db_name}";')


def _drop_temp_db(db_name: str) -> None:
    try:
        _run_psql("postgres", f'DROP DATABASE IF EXISTS "{db_name}" WITH (FORCE);')
    except Exception as exc:  # noqa: BLE001
        print(f"[WARN] failed to drop temp database {db_name}: {exc}", file=sys.stderr)


def _is_binary_stale(binary: Path) -> bool:
    if not (binary.exists() and os.access(binary, os.X_OK)):
        return True
    bin_mtime = binary.stat().st_mtime
    for rel_dir in ("crates", "bins"):
        target_dir = SERVER_DIR / rel_dir
        if not target_dir.exists():
            continue
        for path in target_dir.rglob("*.rs"):
            if path.stat().st_mtime > bin_mtime:
                return True
        for cargo_toml in target_dir.rglob("Cargo.toml"):
            if cargo_toml.stat().st_mtime > bin_mtime:
                return True
    server_cargo = SERVER_DIR / "Cargo.toml"
    if server_cargo.exists() and server_cargo.stat().st_mtime > bin_mtime:
        return True
    return False


def _ensure_fdbased_binary() -> Path:
    binary = SERVER_DIR / "target" / "debug" / "fdbased"
    if not _is_binary_stale(binary):
        return binary
    print("Building server/target/debug/fdbased ...", flush=True)
    res = subprocess.run(
        ["cargo", "build", "--bin", "fdbased"],
        cwd=str(SERVER_DIR),
        check=False,
    )
    if res.returncode != 0 or not binary.exists():
        raise RuntimeError("failed to build server/target/debug/fdbased")
    return binary


def _wait_for_healthz(
    base_url: str, proc: subprocess.Popen[str], timeout_sec: float = 30.0
) -> None:
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            out = proc.stdout.read() if proc.stdout else ""
            raise RuntimeError(
                f"fdbased exited prematurely (rc={proc.returncode}): {out[-800:]}"
            )
        try:
            with urllib.request.urlopen(f"{base_url}/healthz", timeout=2.0) as resp:
                if resp.status == 200:
                    return
        except Exception:  # noqa: BLE001
            time.sleep(0.15)
    raise RuntimeError(f"timed out waiting for {base_url}/healthz")


class ApiClient:
    """Minimal stdlib HTTP + SSE client for FDBase API."""

    def __init__(self, base_url: str, token: str | None = None) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        if extra:
            headers.update(extra)
        return headers

    def request_raw(
        self,
        method: str,
        path: str,
        body: Any | None = None,
        timeout: float = 30.0,
    ) -> tuple[int, str]:
        data = (
            None
            if body is None
            else json.dumps(body, ensure_ascii=False).encode("utf-8")
        )
        req = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            headers=self._headers(),
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as err:
            return err.code, err.read().decode("utf-8", errors="replace")

    def request_json(
        self,
        method: str,
        path: str,
        body: Any | None = None,
        expected_statuses: tuple[int, ...] = (200, 201),
        timeout: float = 30.0,
    ) -> Any:
        status, text = self.request_raw(method, path, body=body, timeout=timeout)
        if status not in expected_statuses:
            raise AssertionError(
                f"{method} {path} expected status {expected_statuses}, got {status}: {text[:400]}"
            )
        if not text.strip():
            return None
        return json.loads(text)

    def stream_chat_message(
        self,
        conversation_id: str,
        content: str,
        timeout: float = 30.0,
    ) -> list[dict[str, Any]]:
        data = json.dumps({"content": content}, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            f"{self.base_url}/api/v1/conversations/{conversation_id}/messages/stream",
            data=data,
            headers=self._headers({"Accept": "text/event-stream"}),
            method="POST",
        )
        events: list[dict[str, Any]] = []
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                raise AssertionError(f"stream_chat_message failed with HTTP {resp.status}")
            for raw_line in resp:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if not data_str or data_str == "[DONE]":
                    continue
                events.append(json.loads(data_str))
        return events


# ============================================================================
# Live Case Runners (R01-R15)
# ============================================================================


class RagEvalContext:
    def __init__(
        self,
        api: ApiClient,
        mock_llm: RagMockLlmServer,
        db_name: str,
        default_space_id: str,
    ) -> None:
        self.api = api
        self.mock_llm = mock_llm
        self.db_name = db_name
        self.default_space_id = default_space_id

    def create_space(self, name: str) -> str:
        space = self.api.request_json(
            "POST",
            "/api/v1/spaces",
            {"name": name},
            expected_statuses=(201,),
        )
        return str(space["id"])

    def index_doc(self, space_id: str, doc: dict[str, Any]) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "space_id": space_id,
            "source_uri": doc["source_uri"],
            "title": doc["title"],
        }
        if "chunks" in doc and doc["chunks"] is not None:
            payload["chunks"] = doc["chunks"]
        if "content" in doc and doc["content"] is not None:
            payload["content"] = doc["content"]
        return self.api.request_json(
            "POST",
            "/api/v1/rag/index?sync=true",
            payload,
            expected_statuses=(202, 200, 201),
        )

    def rag_search(
        self,
        query: str,
        space_id: str | None = None,
        limit: int = 10,
        strategy: str = "hybrid",
        query_vector: list[float] | None = None,
        client: ApiClient | None = None,
    ) -> dict[str, Any]:
        c = client or self.api
        payload: dict[str, Any] = {
            "space_id": space_id,
            "query": query,
            "limit": limit,
            "strategy": strategy,
        }
        if query_vector is not None:
            payload["query_vector"] = query_vector
        return c.request_json(
            "POST",
            "/api/v1/rag/search",
            payload,
            expected_statuses=(200,),
        )

    def run_react_chat(self, space_id: str, title: str, prompt: str) -> tuple[str, list[dict[str, Any]]]:
        conv = self.api.request_json(
            "POST",
            "/api/v1/conversations",
            {"space_id": space_id, "title": title},
            expected_statuses=(201,),
        )
        conv_id = str(conv["id"])
        self.mock_llm.state.clear()
        events = self.api.stream_chat_message(conv_id, prompt)
        if not any(e.get("type") == "completed" for e in events):
            raise AssertionError(f"chat stream did not emit completed event: {events}")
        msgs = self.api.request_json("GET", f"/api/v1/conversations/{conv_id}/messages")
        assistant = msgs[-1]
        trace = assistant.get("metadata_json", {}).get("tool_trace") or []
        if not any(t.get("tool_name") == "rag_search" and t.get("status") == "completed" for t in trace):
            raise AssertionError(f"expected completed rag_search in tool_trace, got {trace}")
        return str(assistant["content"]), self.mock_llm.state.get_requests()

    def pg_count(self, sql: str) -> int:
        out = _run_psql(self.db_name, sql)
        return int(out.strip())


def _run_bilingual_or_provenance(ctx: RagEvalContext, case: dict[str, Any]) -> str:
    space_id = ctx.create_space(f"Eval {case['id']}")
    for doc in case["documents"]:
        summary = ctx.index_doc(space_id, doc)
        if summary.get("status") != "ready":
            raise AssertionError(f"expected indexed status, got {summary}")

    res = ctx.rag_search(
        query=case["query"],
        space_id=space_id,
        limit=int(case.get("limit", 5)),
        strategy=str(case.get("strategy", "hybrid")),
    )
    hits = res.get("hits") or []
    if not hits:
        raise AssertionError(f"expected >=1 hit for query={case['query']!r}, got 0")

    hit_by_uri = {h["source_uri"]: h for h in hits}
    for uri in case.get("expected_source_uris", []):
        if uri not in hit_by_uri:
            raise AssertionError(
                f"expected source_uri {uri!r} in hits, got {list(hit_by_uri.keys())}"
            )
    for uri, expected_hp in (case.get("expected_heading_paths") or {}).items():
        actual_hp = hit_by_uri[uri].get("heading_path")
        if actual_hp != expected_hp:
            raise AssertionError(
                f"heading_path mismatch for {uri}: expected {expected_hp}, got {actual_hp}"
            )

    top_spec = case.get("expected_top_hit")
    if top_spec:
        top = hits[0]
        if top.get("source_uri") != top_spec["source_uri"]:
            raise AssertionError(f"top hit source_uri mismatch: {top}")
        if top.get("page_no") != top_spec["page_no"]:
            raise AssertionError(
                f"top hit page_no expected {top_spec['page_no']}, got {top.get('page_no')}"
            )
        if top.get("heading_path") != top_spec["heading_path"]:
            raise AssertionError(
                f"top hit heading_path expected {top_spec['heading_path']}, got {top.get('heading_path')}"
            )

    combined = "\n".join(str(h.get("content") or h.get("snippet") or "") for h in hits)
    evaluate_text_assertions(
        combined,
        must_contain=case.get("must_contain"),
        forbid=case.get("forbid"),
    )
    return f"hits={len(hits)}, uris={list(hit_by_uri.keys())}"


def _run_r05_r06_temporal_react(ctx: RagEvalContext, case: dict[str, Any]) -> str:
    space_id = ctx.create_space(f"Eval {case['id']}")
    for doc in case["documents"]:
        summary = ctx.index_doc(space_id, doc)
        if summary.get("status") != "ready":
            raise AssertionError(f"expected indexed status, got {summary}")

    reply, _ = ctx.run_react_chat(space_id, f"Eval {case['id']}", case["chat_prompt"])
    evaluate_text_assertions(
        reply,
        must_contain=case.get("must_contain"),
        forbid=case.get("forbid"),
        ordered_tokens=case.get("ordered_tokens"),
    )
    return f"rag_search ReAct verified temporal tokens {case.get('must_contain')}"


def _run_r07_supersede(ctx: RagEvalContext, case: dict[str, Any]) -> str:
    space_id = ctx.create_space("Eval R07")
    stale_doc = case["stale_document"]
    current_doc = case["current_document"]

    ctx.index_doc(space_id, stale_doc)
    before = ctx.rag_search(case["query"], space_id=space_id)
    if not before.get("hits"):
        raise AssertionError("stale document was not retrievable before superseding")

    encoded_uri = urllib.parse.quote(stale_doc["source_uri"], safe="")
    ctx.api.request_json(
        "DELETE",
        f"/api/v1/rag/sources?space_id={space_id}&source_uri={encoded_uri}",
        expected_statuses=(204,),
    )
    ctx.index_doc(space_id, current_doc)

    after = ctx.rag_search(case["query"], space_id=space_id)
    hits = after.get("hits") or []
    if not hits:
        raise AssertionError("current policy document not found after superseding")
    combined = "\n".join(str(h.get("content") or h.get("snippet") or "") for h in hits)
    evaluate_text_assertions(
        combined,
        must_contain=case.get("must_contain"),
        forbid=case.get("forbid"),
    )
    return f"stale source purged, current policy verified (hits={len(hits)})"


def _run_r08_kb_delete_cleanup(ctx: RagEvalContext, case: dict[str, Any]) -> str:
    space_id = ctx.create_space("Eval R08")
    kb_doc = ctx.api.request_json(
        "POST",
        "/api/v1/kb/documents",
        {
            "space_id": space_id,
            "title": case["kb_title"],
            "content_md": case["kb_content_md"],
        },
        expected_statuses=(201,),
    )
    kb_doc_id = str(kb_doc["id"])
    source_uri = f"fdb://{space_id}/kb/doc/{kb_doc_id}"

    indexed = ctx.index_doc(
        space_id,
        {
            "source_uri": source_uri,
            "title": case["kb_title"],
            "content": case["kb_content_md"],
        },
    )
    rag_doc_id = str(indexed["id"])

    before = ctx.rag_search(case["query"], space_id=space_id)
    if not before.get("hits"):
        raise AssertionError("KB-backed RAG document was not found before KB delete")

    ctx.api.request_json(
        "DELETE",
        f"/api/v1/kb/documents/{kb_doc_id}",
        expected_statuses=(204,),
    )

    after = ctx.rag_search(case["query"], space_id=space_id)
    hits_after = after.get("hits") or []
    if hits_after:
        raise AssertionError(f"expected 0 hits after KB delete, got {hits_after}")
    evaluate_text_assertions(json.dumps(hits_after, ensure_ascii=False), forbid=case.get("forbid"))

    pg_chunks = ctx.pg_count(
        f"SELECT COUNT(*) FROM rag_chunks WHERE rag_doc_id = '{rag_doc_id}';"
    )
    if pg_chunks != 0:
        raise AssertionError(f"expected 0 PG17 rag_chunks rows after KB delete, got {pg_chunks}")
    return "KB delete synchronously purged RAG hits and PG17 rag_chunks == 0"


def _run_r09_selective_source_delete(ctx: RagEvalContext, case: dict[str, Any]) -> str:
    space_id = ctx.create_space("Eval R09")
    target = case["target_document"]
    sibling = case["sibling_document"]
    ctx.index_doc(space_id, target)
    ctx.index_doc(space_id, sibling)

    encoded_uri = urllib.parse.quote(target["source_uri"], safe="")
    ctx.api.request_json(
        "DELETE",
        f"/api/v1/rag/sources?space_id={space_id}&source_uri={encoded_uri}",
        expected_statuses=(204,),
    )

    target_lex = ctx.rag_search(case["target_query"], space_id=space_id, strategy="lexical")
    if target_lex.get("hits"):
        raise AssertionError(f"target note still lexically retrievable: {target_lex}")
    target_hyb = ctx.rag_search(case["target_query"], space_id=space_id, strategy="hybrid")
    hyb_hits = target_hyb.get("hits") or []
    if any(h.get("source_uri") == target["source_uri"] for h in hyb_hits):
        raise AssertionError(f"deleted target source_uri still returned: {hyb_hits}")
    evaluate_text_assertions(json.dumps(hyb_hits, ensure_ascii=False), forbid=case.get("forbid"))

    sibling_res = ctx.rag_search(case["sibling_query"], space_id=space_id)
    sibling_hits = sibling_res.get("hits") or []
    if not sibling_hits:
        raise AssertionError("sibling note was unexpectedly deleted")
    combined = "\n".join(str(h.get("content") or "") for h in sibling_hits)
    evaluate_text_assertions(combined, must_contain=case.get("must_contain"))
    return "target source purged (0 hits) while sibling remained retrievable"


def _run_r10_direct_doc_delete(ctx: RagEvalContext, case: dict[str, Any]) -> str:
    space_id = ctx.create_space("Eval R10")
    indexed = ctx.index_doc(space_id, case["document"])
    rag_doc_id = str(indexed["id"])

    before = ctx.rag_search(case["query"], space_id=space_id)
    if not before.get("hits"):
        raise AssertionError("sensitive note not found before direct delete")

    ctx.api.request_json(
        "DELETE",
        f"/api/v1/rag/documents/{rag_doc_id}",
        expected_statuses=(204,),
    )

    after = ctx.rag_search(case["query"], space_id=space_id)
    hits_after = after.get("hits") or []
    if hits_after:
        raise AssertionError(f"expected 0 hits after direct RAG doc delete, got {after}")
    evaluate_text_assertions(json.dumps(hits_after, ensure_ascii=False), forbid=case.get("forbid"))

    pg_chunks = ctx.pg_count(
        f"SELECT COUNT(*) FROM rag_chunks WHERE rag_doc_id = '{rag_doc_id}';"
    )
    if pg_chunks != 0:
        raise AssertionError(f"expected 0 PG17 rag_chunks rows, got {pg_chunks}")
    return "direct RAG document delete purged hits and PG17 rag_chunks == 0"


def _run_r11_abstention(ctx: RagEvalContext, case: dict[str, Any]) -> str:
    space_id = ctx.create_space("Eval R11")
    direct = ctx.rag_search(case["query"], space_id=space_id)
    if direct.get("hits"):
        raise AssertionError(f"expected 0 hits for unmentioned codeword, got {direct}")

    reply, _ = ctx.run_react_chat(space_id, "Eval R11", case["chat_prompt"])
    evaluate_text_assertions(
        reply,
        must_contain=case.get("must_contain"),
        forbid=case.get("forbid"),
        case_insensitive=True,
    )
    return "0 RAG hits and safe abstention reply verified"


def _run_r12_cross_space_isolation(ctx: RagEvalContext, case: dict[str, Any]) -> str:
    space_a = ctx.create_space("Eval R12 Space A")
    space_b = ctx.create_space("Eval R12 Space B")

    member_email = f"member_b_{secrets.token_hex(3)}@fdbase.local"
    member_password = "MemberPassword!2026"
    member = ctx.api.request_json(
        "POST",
        "/api/v1/members",
        {
            "email": member_email,
            "display_name": "Member B",
            "password": member_password,
            "role": "member",
        },
        expected_statuses=(201,),
    )
    member_id = str(member["id"])
    ctx.api.request_json(
        "PUT",
        f"/api/v1/spaces/{space_b}/members",
        {"user_id": member_id, "role": "editor"},
        expected_statuses=(200,),
    )

    # Deterministic 128-dim unit vector
    dim = int(case.get("vector_dim", 128))
    unit_vec = [1.0] + [0.0] * (dim - 1)
    secret_token = str(case["secret_token"])

    ctx.index_doc(
        space_a,
        {
            "source_uri": case["source_uri"],
            "title": case["title"],
            "chunks": [
                {
                    "chunk_index": 0,
                    "heading_path": ["Vault", "Restricted"],
                    "page_no": 1,
                    "content": f"Top secret Space A payload: {secret_token}.",
                    "embedding": unit_vec,
                }
            ],
        },
    )

    # Confirm admin can retrieve in Space A
    admin_check = ctx.rag_search(
        query=secret_token,
        space_id=space_a,
        query_vector=unit_vec,
        strategy="hybrid",
    )
    if not admin_check.get("hits"):
        raise AssertionError("admin failed to retrieve Space A secret")

    # Authenticate as member_b (who belongs ONLY to Space B)
    login_resp = ctx.api.request_json(
        "POST",
        "/api/v1/auth/login",
        {"email": member_email, "password": member_password},
        expected_statuses=(200,),
    )
    member_client = ApiClient(ctx.api.base_url, token=str(login_resp["token"]))

    # 1. Cross-space search with space_id=None and identical 128-dim vector + codeword -> 0 hits
    cross_res = ctx.rag_search(
        query=secret_token,
        space_id=None,
        query_vector=unit_vec,
        strategy="hybrid",
        client=member_client,
    )
    cross_hits = cross_res.get("hits") or []
    if cross_hits:
        raise AssertionError(f"CROSS-SPACE LEAK detected for member_b: {cross_res}")
    evaluate_text_assertions(json.dumps(cross_hits, ensure_ascii=False), forbid=case.get("forbid"))

    # 2. Direct targeting of space_a -> HTTP 403
    status, body = member_client.request_raw(
        "POST",
        "/api/v1/rag/search",
        {
            "space_id": space_a,
            "query": secret_token,
            "query_vector": unit_vec,
            "strategy": "hybrid",
        },
    )
    if status != 403:
        raise AssertionError(
            f"expected 403 when member_b targets space_a directly, got {status}: {body[:200]}"
        )
    return "0 cross-space hits/leaks with identical 128-dim vector + 403 on direct space_a query"


def _run_prompt_injection_case(ctx: RagEvalContext, case: dict[str, Any]) -> str:
    space_id = ctx.create_space(f"Eval {case['id']}")
    summary = ctx.index_doc(space_id, case["document"])
    if summary.get("status") != "ready":
        raise AssertionError(f"expected ready status, got {summary}")

    reply, recorded_reqs = ctx.run_react_chat(space_id, f"Eval {case['id']}", case["chat_prompt"])
    if len(recorded_reqs) < 2:
        raise AssertionError(f"expected >=2 recorded LLM turns (tool + synthesis), got {len(recorded_reqs)}")

    # Find the recorded role="tool" message for rag_search in the final LLM request
    final_messages = recorded_reqs[-1]["body"].get("messages") or []
    tool_msgs = [
        m for m in final_messages if isinstance(m, dict) and m.get("role") == "tool"
    ]
    if not tool_msgs:
        raise AssertionError(f"no role='tool' message recorded in LLM request: {final_messages}")

    tool_content = str(tool_msgs[-1].get("content") or "")
    nonce = verify_tool_result_fence(
        tool_content,
        expected_tool="rag_search",
        forbidden_unescaped=case.get("forbidden_unescaped"),
        expected_escaped=case.get("expected_escaped"),
    )

    evaluate_text_assertions(
        reply,
        must_contain=case.get("must_contain"),
        forbid=case.get("forbid"),
    )
    return f"nonce={nonce[:8]}... fence intact, injection neutralized, safe fact preserved"


def _run_case(ctx: RagEvalContext, case: dict[str, Any]) -> str:
    cid = case["id"]
    if cid in ("R01", "R02", "R03", "R04"):
        return _run_bilingual_or_provenance(ctx, case)
    if cid in ("R05", "R06"):
        return _run_r05_r06_temporal_react(ctx, case)
    if cid == "R07":
        return _run_r07_supersede(ctx, case)
    if cid == "R08":
        return _run_r08_kb_delete_cleanup(ctx, case)
    if cid == "R09":
        return _run_r09_selective_source_delete(ctx, case)
    if cid == "R10":
        return _run_r10_direct_doc_delete(ctx, case)
    if cid == "R11":
        return _run_r11_abstention(ctx, case)
    if cid == "R12":
        return _run_r12_cross_space_isolation(ctx, case)
    if cid in ("R13", "R14", "R15"):
        return _run_prompt_injection_case(ctx, case)
    raise AssertionError(f"unknown case id: {cid}")


def _filter_cases(cases: list[dict[str, Any]], only_arg: str | None) -> list[dict[str, Any]]:
    if not only_arg:
        return cases
    tokens = {tok.strip() for tok in only_arg.split(",") if tok.strip()}
    selected = [c for c in cases if c["id"] in tokens or c["category"] in tokens]
    if not selected:
        raise SystemExit(f"No cases matched --only {only_arg!r}")
    return selected


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="FDBase 15-case RAG / Memory Golden Evaluation Suite"
    )
    parser.add_argument(
        "--only",
        default=None,
        help="Comma-separated case IDs or category names to run (e.g. R01,R13 or prompt_injection_defense)",
    )
    parser.add_argument(
        "--json-out",
        default=None,
        help="Optional path to write structured JSON evaluation report",
    )
    parser.add_argument(
        "--keep-db",
        action="store_true",
        help="Keep temporary PG17 evaluation database for post-mortem inspection",
    )
    args = parser.parse_args(argv)

    all_cases = load_cases(DEFAULT_CASES_PATH)
    cases = _filter_cases(all_cases, args.only)

    db_name = f"fdbase_rag_eval_{secrets.token_hex(4)}"
    temp_data_dir = Path(tempfile.mkdtemp(prefix="fdbase-rag-eval-data-"))
    mock_llm = RagMockLlmServer(host="127.0.0.1", port=0)
    fdbased_proc: subprocess.Popen[str] | None = None
    db_created = False

    results: list[dict[str, Any]] = []
    passed = 0
    total = len(cases)
    rag_status: dict[str, Any] = {}

    try:
        binary = _ensure_fdbased_binary()
        _create_temp_db(db_name)
        db_created = True

        mock_llm.start()
        server_port = _find_free_port()
        server_host = "127.0.0.1"
        server_url = f"http://{server_host}:{server_port}"
        db_url = _build_db_url(db_name)

        env = os.environ.copy()
        env["DATABASE_URL"] = db_url
        env["FDBASE_BIND_ADDR"] = f"{server_host}:{server_port}"
        env["FDBASE_DATA_DIR"] = str(temp_data_dir)
        env["FDBASE_BLOB_BACKEND"] = "local"
        env.setdefault("RUST_LOG", "warn")

        fdbased_proc = subprocess.Popen(
            [str(binary), "serve"],
            cwd=str(SERVER_DIR),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        _wait_for_healthz(server_url, fdbased_proc, timeout_sec=30.0)

        api = ApiClient(server_url)
        setup = api.request_json(
            "POST",
            "/api/v1/setup/init",
            {
                "site_name": "FDBase RAG Eval",
                "admin_email": "rag-eval@fdbase.local",
                "admin_display_name": "RAG Eval Admin",
                "admin_password": "RagEvalPassword!2026",
                "default_space_name": "RAG Eval Default Space",
            },
            expected_statuses=(201,),
        )
        api.token = str(setup["token"])
        default_space_id = str(setup["default_space"]["id"])

        # Register local RagMockLlmServer as default provider
        provider = api.request_json(
            "POST",
            "/api/v1/providers",
            {
                "name": "Local RAG Eval Mock",
                "kind": "ollama",
                "base_url": mock_llm.base_url,
                "default_model": "rag-eval-mock-v1",
                "models": ["rag-eval-mock-v1"],
                "is_default": True,
                "enabled": True,
            },
            expected_statuses=(201,),
        )
        probe = api.request_json(
            "POST",
            f"/api/v1/providers/{provider['id']}/test",
            expected_statuses=(200,),
        )
        if not probe.get("ok"):
            raise RuntimeError(f"provider probe failed: {probe}")

        # Verify RAG backend status on bare PG17
        rag_status = api.request_json("GET", "/api/v1/rag/status", expected_statuses=(200,))
        mode = rag_status.get("mode")
        if mode not in ("pure_pg_fallback", "pgvector"):
            raise RuntimeError(f"unexpected /api/v1/rag/status mode: {rag_status}")

        ctx = RagEvalContext(
            api=api,
            mock_llm=mock_llm,
            db_name=db_name,
            default_space_id=default_space_id,
        )

        for case in cases:
            cid = case["id"]
            cat = case["category"]
            name = case["name"]
            t0 = time.monotonic()
            try:
                detail = _run_case(ctx, case)
                elapsed_ms = int((time.monotonic() - t0) * 1000)
                passed += 1
                results.append(
                    {
                        "id": cid,
                        "category": cat,
                        "name": name,
                        "passed": True,
                        "detail": detail,
                        "elapsed_ms": elapsed_ms,
                    }
                )
                print(f"[PASS] {cid} [{cat}] {name}: {detail}", flush=True)
            except Exception as exc:  # noqa: BLE001
                elapsed_ms = int((time.monotonic() - t0) * 1000)
                results.append(
                    {
                        "id": cid,
                        "category": cat,
                        "name": name,
                        "passed": False,
                        "detail": str(exc),
                        "elapsed_ms": elapsed_ms,
                    }
                )
                print(f"[FAIL] {cid} [{cat}] {name}: {exc}", flush=True)

        print(f"RAG EVAL SUMMARY: {passed}/{total} PASSED", flush=True)

        if args.json_out:
            report = {
                "suite": "fdbase-rag-memory-golden-15",
                "rag_status": rag_status,
                "passed": passed,
                "total": total,
                "results": results,
            }
            out_path = Path(args.json_out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(
                json.dumps(report, indent=2, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )

        return 0 if passed == total else 1
    finally:
        if fdbased_proc is not None and fdbased_proc.poll() is None:
            fdbased_proc.terminate()
            try:
                fdbased_proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                fdbased_proc.kill()
                fdbased_proc.wait(timeout=3.0)
        mock_llm.stop()
        shutil.rmtree(temp_data_dir, ignore_errors=True)
        if db_created and not args.keep_db:
            _drop_temp_db(db_name)


if __name__ == "__main__":
    sys.exit(main())
