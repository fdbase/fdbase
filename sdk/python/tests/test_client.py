"""Unit & loopback integration tests for the zero-dependency Python ext/wire v2 SDK."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# Allow running directly via `python3 -m unittest discover -s sdk/python/tests` from repo root.
_SDK_ROOT = str(Path(__file__).resolve().parents[1])
if _SDK_ROOT not in sys.path:
    sys.path.insert(0, _SDK_ROOT)

from fdbase_wireclient import (  # noqa: E402
    CODE_CANCELED,
    CODE_INVALID_PARAMS,
    CODE_METHOD_NOT_FOUND,
    HEADER_PLUGIN_TOKEN,
    HEADER_WIRE_SESSION,
    JSONRPC_VERSION,
    METHOD_ACTION_EXECUTE,
    METHOD_COMMAND_INVOKE,
    METHOD_CONNECTOR_SYNC_BATCH,
    METHOD_CONNECTOR_WRITEBACK,
    METHOD_EVENT_DELIVER,
    METHOD_HTTP_INVOKE,
    METHOD_PLUGIN_HEALTH,
    METHOD_PLUGIN_REGISTER,
    METHOD_RESOURCE_RESOLVE,
    METHOD_RPC_CANCEL,
    METHOD_SEARCH_QUERY,
    METHOD_TOOL_INVOKE,
    WIRE_PROTOCOL_VERSION,
    AttachmentRef,
    FrameResponse,
    RPCError,
    WireClient,
    WireClientConfig,
    get_frame_attachments,
    json_response,
)
from fdbase_wireclient.transport import _xor_mask  # noqa: E402

_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def _uds_send(conn: socket.socket, frame: dict) -> None:
    body = json.dumps(frame, separators=(",", ":")).encode("utf-8")
    conn.sendall(struct.pack(">I", len(body)) + body)


def _uds_recv(conn: socket.socket) -> dict:
    hdr = b""
    while len(hdr) < 4:
        chunk = conn.recv(4 - len(hdr))
        if not chunk:
            raise EOFError()
        hdr += chunk
    (length,) = struct.unpack(">I", hdr)
    data = b""
    while len(data) < length:
        chunk = conn.recv(length - len(data))
        if not chunk:
            raise EOFError()
        data += chunk
    return json.loads(data.decode("utf-8"))


def _ws_server_send_text(conn: socket.socket, payload: str) -> None:
    raw = payload.encode("utf-8")
    if len(raw) < 126:
        hdr = bytes([0x81, len(raw)])
    else:
        hdr = bytes([0x81, 126]) + struct.pack(">H", len(raw))
    conn.sendall(hdr + raw)


def _ws_server_recv_text(conn: socket.socket) -> str:
    def exact(n: int) -> bytes:
        buf = b""
        while len(buf) < n:
            chunk = conn.recv(n - len(buf))
            if not chunk:
                raise EOFError()
            buf += chunk
        return buf

    b0, b1 = exact(2)
    opcode = b0 & 0x0F
    masked = (b1 & 0x80) != 0
    length = b1 & 0x7F
    if length == 126:
        (length,) = struct.unpack(">H", exact(2))
    elif length == 127:
        (length,) = struct.unpack(">Q", exact(8))
    mask = exact(4) if masked else b""
    payload = exact(length)
    if masked:
        payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
    if opcode == 0x8:
        raise EOFError()
    return payload.decode("utf-8")


class WireClientTests(unittest.TestCase):
    def test_uds_full_lifecycle(self) -> None:
        tmp_dir = tempfile.mkdtemp(prefix="fdb-py-uds-")
        sock_path = os.path.join(tmp_dir, "wire.sock")

        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(sock_path)
        srv.listen(4)

        registered: dict = {}
        heartbeats = 0
        responses: dict[int, dict] = {}
        resp_cond = threading.Condition()
        host_conn_holder: list[socket.socket] = []

        def host_loop() -> None:
            nonlocal heartbeats
            try:
                conn, _ = srv.accept()
                host_conn_holder.append(conn)
                while True:
                    f = _uds_recv(conn)
                    if not f.get("method") and f.get("id"):
                        with resp_cond:
                            responses[f["id"]] = f
                            resp_cond.notify_all()
                        continue
                    if f.get("method") == METHOD_PLUGIN_REGISTER:
                        registered.update(f.get("params") or {})
                        _uds_send(
                            conn,
                            {
                                "jsonrpc": JSONRPC_VERSION,
                                "id": f["id"],
                                "result": {"accepted": True, "plugin_slug": "py-demo", "protocol_version": "fdbase.wire/v2"},
                            },
                        )
                    elif f.get("method") == METHOD_PLUGIN_HEALTH:
                        heartbeats += 1
                        _uds_send(conn, {"jsonrpc": JSONRPC_VERSION, "id": f["id"], "result": {"ok": True}})
            except (EOFError, OSError):
                pass

        host_thread = threading.Thread(target=host_loop, daemon=True)
        host_thread.start()

        delivered_events: list[str] = []
        client = WireClient(
            WireClientConfig(
                slug="py-demo",
                version="1.0.0",
                transport="unix_socket",
                socket_path=sock_path,
                heartbeat_interval=0.04,
            )
        )
        client.handle_http(lambda req, _c: json_response(200, {"path": req["path"]}))

        def echo_tool(inv: dict, cancel: threading.Event) -> dict:
            args = inv.get("arguments") or {}
            delay_ms = args.get("delay_ms", 0)
            if delay_ms > 0:
                if cancel.wait(delay_ms / 1000.0):
                    raise RPCError(CODE_CANCELED, "aborted")
            return {"content": f"py:{args.get('msg', '')}"}

        client.handle_tool({"name": "py_echo", "risk_level": "L0"}, echo_tool)
        client.handle_search(
            "ext:py-demo",
            lambda _p, q, _c: {"hits": [{"uri": "fdb://eng/ext:py-demo/doc/1", "title": q.get("query", "")}], "total_hint": 1},
        )
        client.handle_resource(
            ["ext:py-demo"],
            lambda _p, uri, _c: {"uri": uri, "title": "Python Doc"},
        )
        client.handle_command("ping", lambda req, _c: {"ok": True, "output": "pong:" + ",".join(req.get("args") or [])})
        client.handle_event(lambda evt, _c: delivered_events.append(evt["type"]) if evt else None)

        stop_ev = threading.Event()
        client_thread = threading.Thread(target=client.run, args=(stop_ev,), daemon=True)
        client_thread.start()

        self.assertTrue(client.wait_ready(timeout=3.0))
        self.assertEqual(registered.get("plugin_slug"), "py-demo")
        conn = host_conn_holder[0]

        def host_call(req_id: int, method: str, params: dict) -> dict:
            _uds_send(conn, {"jsonrpc": JSONRPC_VERSION, "id": req_id, "method": method, "params": params})
            deadline = time.monotonic() + 3.0
            with resp_cond:
                while req_id not in responses:
                    rem = deadline - time.monotonic()
                    if rem <= 0:
                        self.fail(f"timed out waiting for {method}")
                    resp_cond.wait(rem)
                return responses.pop(req_id)

        r_http = host_call(10, METHOD_HTTP_INVOKE, {"method": "GET", "path": "/health"})
        self.assertEqual(r_http["result"]["status_code"], 200)

        r_tool = host_call(11, METHOD_TOOL_INVOKE, {"tool_name": "py_echo", "arguments": {"msg": "ok"}})
        self.assertEqual(r_tool["result"]["content"], "py:ok")

        r_search = host_call(12, METHOD_SEARCH_QUERY, {"query": {"query": "hello"}})
        self.assertEqual(r_search["result"]["hits"][0]["title"], "hello")

        r_res = host_call(13, METHOD_RESOURCE_RESOLVE, {"uri": "fdb://eng/ext:py-demo/doc/1"})
        self.assertEqual(r_res["result"]["title"], "Python Doc")

        r_cmd = host_call(14, METHOD_COMMAND_INVOKE, {"command": "ping", "args": ["x", "y"]})
        self.assertEqual(r_cmd["result"]["output"], "pong:x,y")

        r_evt = host_call(15, METHOD_EVENT_DELIVER, {"event": {"id": "e1", "type": "resource.upserted", "source": "test"}})
        self.assertTrue(r_evt["result"]["ok"])
        self.assertEqual(delivered_events, ["resource.upserted"])

        # rpc.cancel aborts slow tool
        _uds_send(
            conn,
            {
                "jsonrpc": JSONRPC_VERSION,
                "id": 16,
                "method": METHOD_TOOL_INVOKE,
                "params": {"tool_name": "py_echo", "arguments": {"msg": "slow", "delay_ms": 4000}},
            },
        )
        time.sleep(0.03)
        _uds_send(conn, {"jsonrpc": JSONRPC_VERSION, "method": METHOD_RPC_CANCEL, "params": {"id": 16, "reason": "cancel"}})
        with resp_cond:
            deadline = time.monotonic() + 3.0
            while 16 not in responses:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    self.fail("slow tool did not abort on rpc.cancel")
                resp_cond.wait(rem)
            r_cancel = responses.pop(16)
        self.assertEqual(r_cancel["error"]["code"], CODE_CANCELED)

        # Wait for at least one periodic heartbeat
        hb_deadline = time.monotonic() + 2.0
        while heartbeats == 0 and time.monotonic() < hb_deadline:
            time.sleep(0.02)
        self.assertGreaterEqual(heartbeats, 1)

        stop_ev.set()
        client.close()
        client_thread.join(timeout=3.0)
        srv.close()
        for c in host_conn_holder:
            c.close()
        try:
            os.unlink(sock_path)
            os.rmdir(tmp_dir)
        except OSError:
            pass

    def test_reverse_ws_token_and_reconnect(self) -> None:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", 0))
        port = srv.getsockname()[1]
        srv.listen(4)

        conn_count = 0
        saw_tokens: list[str] = []
        stop_srv = threading.Event()

        def ws_server() -> None:
            nonlocal conn_count
            srv.settimeout(0.1)
            while not stop_srv.is_set():
                try:
                    conn, _ = srv.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                try:
                    raw_req = b""
                    while b"\r\n\r\n" not in raw_req:
                        chunk = conn.recv(4096)
                        if not chunk:
                            break
                        raw_req += chunk
                    headers = {}
                    for line in raw_req.decode("utf-8", errors="replace").split("\r\n")[1:]:
                        if ":" in line:
                            k, v = line.split(":", 1)
                            headers[k.strip().lower()] = v.strip()
                    saw_tokens.append(headers.get(HEADER_PLUGIN_TOKEN.lower(), ""))
                    key = headers.get("sec-websocket-key", "")
                    accept = base64.b64encode(hashlib.sha1((key + _WS_GUID).encode("ascii")).digest()).decode("ascii")
                    conn.sendall(
                        (
                            "HTTP/1.1 101 Switching Protocols\r\n"
                            "Upgrade: websocket\r\n"
                            "Connection: Upgrade\r\n"
                            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
                        ).encode("ascii")
                    )
                    conn_count += 1
                    seq = conn_count
                    txt = _ws_server_recv_text(conn)
                    f = json.loads(txt)
                    if f.get("method") == METHOD_PLUGIN_REGISTER:
                        _ws_server_send_text(
                            conn,
                            json.dumps(
                                {
                                    "jsonrpc": JSONRPC_VERSION,
                                    "id": f["id"],
                                    "result": {"accepted": True, "plugin_slug": "py-ws", "protocol_version": "fdbase.wire/v2"},
                                }
                            ),
                        )
                    if seq == 1:
                        time.sleep(0.02)
                        conn.close()
                    else:
                        while not stop_srv.is_set():
                            time.sleep(0.02)
                        conn.close()
                except (EOFError, OSError):
                    conn.close()

        t_srv = threading.Thread(target=ws_server, daemon=True)
        t_srv.start()

        client = WireClient(
            WireClientConfig(
                slug="py-ws",
                transport="reverse_ws",
                endpoint=f"ws://127.0.0.1:{port}/api/v1/ext/wire/ws",
                token="py-secret-tok",
                heartbeat_interval=0,
                reconnect=True,
                reconnect_initial_delay=0.02,
                reconnect_max_delay=0.05,
            )
        )
        stop_ev = threading.Event()
        t_cli = threading.Thread(target=client.run, args=(stop_ev,), daemon=True)
        t_cli.start()

        deadline = time.monotonic() + 3.0
        while conn_count < 2 and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertGreaterEqual(conn_count, 2)
        self.assertTrue(all(tok == "py-secret-tok" for tok in saw_tokens))

        # Direct dispatch unknown method check.
        with self.assertRaises(RPCError) as ctx:
            client.dispatch("no.such.method", {})
        self.assertEqual(ctx.exception.code, CODE_METHOD_NOT_FOUND)

        stop_ev.set()
        client.close()
        stop_srv.set()
        t_cli.join(timeout=3.0)
        srv.close()

    def test_reverse_ws_fragmented_frames_with_interleaved_ping(self) -> None:
        def send_raw_ws(conn: socket.socket, fin: bool, opcode: int, payload: bytes) -> None:
            b0 = (0x80 if fin else 0x00) | (opcode & 0x0F)
            if len(payload) < 126:
                hdr = bytes([b0, len(payload)])
            else:
                hdr = bytes([b0, 126]) + struct.pack(">H", len(payload))
            conn.sendall(hdr + payload)

        def recv_ws_any(conn: socket.socket) -> tuple[int, bytes]:
            def exact(n: int) -> bytes:
                buf = b""
                while len(buf) < n:
                    chunk = conn.recv(n - len(buf))
                    if not chunk:
                        raise EOFError()
                    buf += chunk
                return buf

            b0, b1 = exact(2)
            opcode = b0 & 0x0F
            masked = (b1 & 0x80) != 0
            length = b1 & 0x7F
            if length == 126:
                (length,) = struct.unpack(">H", exact(2))
            elif length == 127:
                (length,) = struct.unpack(">Q", exact(8))
            mask = exact(4) if masked else b""
            payload = exact(length)
            if masked:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
            return opcode, payload

        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", 0))
        port = srv.getsockname()[1]
        srv.listen(2)

        pong_seen = False
        frag_reply: dict = {}
        reply_ev = threading.Event()
        stop_srv = threading.Event()

        def ws_server() -> None:
            nonlocal pong_seen
            conn, _ = srv.accept()
            try:
                raw_req = b""
                while b"\r\n\r\n" not in raw_req:
                    raw_req += conn.recv(4096)
                key = ""
                for line in raw_req.decode("utf-8", errors="replace").split("\r\n")[1:]:
                    if line.lower().startswith("sec-websocket-key:"):
                        key = line.split(":", 1)[1].strip()
                accept = base64.b64encode(hashlib.sha1((key + _WS_GUID).encode("ascii")).digest()).decode("ascii")
                conn.sendall(
                    (
                        "HTTP/1.1 101 Switching Protocols\r\n"
                        "Upgrade: websocket\r\n"
                        "Connection: Upgrade\r\n"
                        f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
                    ).encode("ascii")
                )
                op, data = recv_ws_any(conn)
                self.assertEqual(op, 0x1)
                reg = json.loads(data.decode("utf-8"))
                _ws_server_send_text(
                    conn,
                    json.dumps(
                        {
                            "jsonrpc": JSONRPC_VERSION,
                            "id": reg["id"],
                            "result": {"accepted": True, "plugin_slug": "py-frag", "protocol_version": "fdbase.wire/v2"},
                        }
                    ),
                )
                # Send fragmented tool.invoke across 3 fragments with an interleaved Ping frame.
                big_msg = "P" * 500
                raw_call = json.dumps(
                    {
                        "jsonrpc": JSONRPC_VERSION,
                        "id": 91,
                        "method": METHOD_TOOL_INVOKE,
                        "params": {"tool_name": "py_frag", "arguments": {"msg": big_msg}},
                    },
                    separators=(",", ":"),
                ).encode("utf-8")
                send_raw_ws(conn, False, 0x1, raw_call[:100])
                send_raw_ws(conn, True, 0x9, b"hb")
                send_raw_ws(conn, False, 0x0, raw_call[100:300])
                send_raw_ws(conn, True, 0x0, raw_call[300:])

                while not stop_srv.is_set():
                    op, payload = recv_ws_any(conn)
                    if op == 0xA:
                        pong_seen = True
                    elif op == 0x1:
                        frame = json.loads(payload.decode("utf-8"))
                        if frame.get("id") == 91:
                            frag_reply.update(frame)
                            reply_ev.set()
                            break
                    elif op == 0x8:
                        break
            except (EOFError, OSError):
                pass
            finally:
                conn.close()

        t_srv = threading.Thread(target=ws_server, daemon=True)
        t_srv.start()

        client = WireClient(
            WireClientConfig(
                slug="py-frag",
                transport="reverse_ws",
                endpoint=f"ws://127.0.0.1:{port}/ws",
                heartbeat_interval=0,
            )
        )
        client.handle_tool(
            {"name": "py_frag", "risk_level": "L0"},
            lambda inv, _c: {"content": f"len:{len((inv.get('arguments') or {}).get('msg', ''))}"},
        )
        stop_ev = threading.Event()
        t_cli = threading.Thread(target=client.run, args=(stop_ev,), daemon=True)
        t_cli.start()

        self.assertTrue(reply_ev.wait(timeout=3.0), "timed out waiting for fragmented WS reply")
        self.assertNotIn("error", frag_reply)
        self.assertEqual(frag_reply["result"]["content"], "len:500")
        self.assertTrue(pong_seen, "expected Pong reply to interleaved Ping")

        stop_ev.set()
        stop_srv.set()
        client.close()
        t_cli.join(timeout=3.0)
        srv.close()

    def test_streamable_http_ontology_rpcs_attrs_and_attachments(self) -> None:
        session_id = "sess-py-e2e-01"
        want_token = "py-stream-secret"
        sse_queue: list[str] = []
        sse_cond = threading.Condition()
        sse_closed = threading.Event()
        saw_delete = threading.Event()
        registered: dict = {}
        outbound_atts: list[dict] = []
        responses: dict[int, dict] = {}
        resp_cond = threading.Condition()

        def push_sse(block: str) -> None:
            with sse_cond:
                sse_queue.append(block)
                sse_cond.notify_all()

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                pass

            def do_GET(self) -> None:  # noqa: N802
                if self.path != "/api/v1/ext/wire/stream":
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if self.headers.get(HEADER_PLUGIN_TOKEN) != want_token:
                    self.send_response(401)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header(HEADER_WIRE_SESSION, session_id)
                self.end_headers()
                try:
                    self.wfile.write(b": comment line\n\nevent: ping\ndata: {}\n\n")
                    self.wfile.flush()
                    while not sse_closed.is_set():
                        with sse_cond:
                            while not sse_queue and not sse_closed.is_set():
                                sse_cond.wait(timeout=0.05)
                            pending_blocks = list(sse_queue)
                            sse_queue.clear()
                        for blk in pending_blocks:
                            self.wfile.write(blk.encode("utf-8"))
                            self.wfile.flush()
                except OSError:
                    pass

            def do_POST(self) -> None:  # noqa: N802
                if self.headers.get(HEADER_PLUGIN_TOKEN) != want_token or self.headers.get(HEADER_WIRE_SESSION) != session_id:
                    self.send_response(403)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                frame = json.loads(body.decode("utf-8"))
                resp_body = b'{"ok":true}'
                self.send_response(202)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp_body)))
                self.end_headers()
                self.wfile.write(resp_body)

                if not frame.get("method") and frame.get("id"):
                    with resp_cond:
                        responses[frame["id"]] = frame
                        resp_cond.notify_all()
                    return
                if frame.get("method") == METHOD_PLUGIN_REGISTER:
                    registered.update(frame.get("params") or {})
                    ack = json.dumps(
                        {
                            "jsonrpc": JSONRPC_VERSION,
                            "id": frame["id"],
                            "result": {"accepted": True, "plugin_slug": "py-erp", "protocol_version": WIRE_PROTOCOL_VERSION},
                        },
                        separators=(",", ":"),
                    )
                    push_sse(f"event: frame\ndata: {ack}\n\n")
                elif frame.get("method") == "host.blob_echo":
                    outbound_atts.extend(frame.get("attachments") or [])
                    ack = json.dumps(
                        {
                            "jsonrpc": JSONRPC_VERSION,
                            "id": frame["id"],
                            "result": {"ok": True},
                            "attachments": [{"uri": "fdb://erp/vfs/file/reply.bin", "size_bytes": 7}],
                        },
                        separators=(",", ":"),
                    )
                    push_sse(f"event: frame\ndata: {ack}\n\n")

            def do_DELETE(self) -> None:  # noqa: N802
                if self.headers.get(HEADER_WIRE_SESSION) == session_id:
                    saw_delete.set()
                    sse_closed.set()
                    with sse_cond:
                        sse_cond.notify_all()
                self.send_response(204)
                self.send_header("Content-Length", "0")
                self.end_headers()

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t_srv = threading.Thread(target=srv.serve_forever, daemon=True)
        t_srv.start()

        client = WireClient(
            WireClientConfig(
                slug="py-erp",
                version="1.2.0",
                transport="streamable_http",
                endpoint=f"http://127.0.0.1:{port}/api/v1/ext/wire/stream",
                token=want_token,
                heartbeat_interval=0,
            )
        )
        client.handle_connector_sync_batch(
            lambda principal, req, _c: FrameResponse(
                result={
                    "records": [
                        {
                            "source_pk": "ORD-1",
                            "data": {
                                "region": (principal.get("attrs") or {}).get("region"),
                                "table": req["source_table"],
                                "att_count": len(get_frame_attachments()),
                            },
                            "lineage": {"source_system": "py-erp", "source_pk": "ORD-1", "synced_at": "2026-01-01T00:00:00Z"},
                        }
                    ],
                    "has_more": False,
                },
                attachments=[AttachmentRef(uri="fdb://erp/vfs/file/batch.parquet", mime_type="application/octet-stream", size_bytes=256)],
            )
        )
        client.handle_connector_writeback(
            lambda principal, req, _c: {
                "request_id": req["request_id"],
                "status": "succeeded",
                "external_ref": f"PY-{req['operation']}-{(principal.get('attrs') or {}).get('dept', '')}",
            }
        )
        client.handle_action_execute(
            lambda req, _c: {
                "execution_id": req["execution_id"],
                "status": "succeeded",
                "output": {
                    "actor": req["principal"]["user_id"],
                    "clearance": (req["principal"].get("attrs") or {}).get("clearance"),
                    "action": req["action_type"],
                },
            }
        )

        stop_ev = threading.Event()
        t_cli = threading.Thread(target=client.run, args=(stop_ev,), daemon=True)
        t_cli.start()

        def wait_resp(req_id: int) -> dict:
            deadline = time.monotonic() + 3.0
            with resp_cond:
                while req_id not in responses:
                    rem = deadline - time.monotonic()
                    if rem <= 0:
                        self.fail(f"timed out waiting for id={req_id}")
                    resp_cond.wait(rem)
                return responses.pop(req_id)

        try:
            self.assertTrue(client.wait_ready(timeout=3.0))
            caps = registered.get("capabilities") or []
            self.assertIn(METHOD_CONNECTOR_SYNC_BATCH, caps)
            self.assertIn(METHOD_CONNECTOR_WRITEBACK, caps)
            self.assertIn(METHOD_ACTION_EXECUTE, caps)

            # 1. connector.sync_batch with Principal.attrs + inbound & outbound Frame.attachments + multi-line SSE data
            sync_json = json.dumps(
                {
                    "jsonrpc": JSONRPC_VERSION,
                    "id": 201,
                    "method": METHOD_CONNECTOR_SYNC_BATCH,
                    "params": {
                        "principal": {"user_id": "u1", "role": "member", "attrs": {"region": "EMEA"}},
                        "request": {"connector_id": "c1", "space_slug": "erp", "source_table": "orders", "sync_mode": "full_refresh"},
                    },
                    "attachments": [{"uri": "fdb://erp/vfs/file/in.csv", "mime_type": "text/csv", "size_bytes": 32}],
                },
                separators=(",", ":"),
            )
            split_at = sync_json.index(",") + 1
            push_sse(f"event: frame\ndata: {sync_json[:split_at]}\ndata: {sync_json[split_at:]}\n\n")
            r_sync = wait_resp(201)
            self.assertNotIn("error", r_sync)
            self.assertEqual(r_sync["result"]["records"][0]["data"]["region"], "EMEA")
            self.assertEqual(r_sync["result"]["records"][0]["data"]["att_count"], 1)
            self.assertEqual(r_sync["attachments"][0]["uri"], "fdb://erp/vfs/file/batch.parquet")

            # 2. connector.writeback with Principal.attrs
            wb_json = json.dumps(
                {
                    "jsonrpc": JSONRPC_VERSION,
                    "id": 202,
                    "method": METHOD_CONNECTOR_WRITEBACK,
                    "params": {
                        "principal": {"user_id": "u1", "attrs": {"dept": "ops"}},
                        "request": {"request_id": "wb-1", "connector_id": "c1", "space_slug": "erp", "operation": "ship"},
                    },
                },
                separators=(",", ":"),
            )
            push_sse(f"event: frame\ndata: {wb_json}\n\n")
            r_wb = wait_resp(202)
            self.assertEqual(r_wb["result"]["external_ref"], "PY-ship-ops")

            # 3. action.execute with Principal.attrs
            act_json = json.dumps(
                {
                    "jsonrpc": JSONRPC_VERSION,
                    "id": 203,
                    "method": METHOD_ACTION_EXECUTE,
                    "params": {
                        "request": {
                            "execution_id": "ex-1",
                            "namespace": "erp",
                            "action_type": "close_po",
                            "space_slug": "erp",
                            "principal": {"user_id": "u7", "role": "owner", "attrs": {"clearance": "L3"}},
                        }
                    },
                },
                separators=(",", ":"),
            )
            push_sse(f"event: frame\ndata: {act_json}\n\n")
            r_act = wait_resp(203)
            self.assertEqual(r_act["result"]["output"], {"actor": "u7", "clearance": "L3", "action": "close_po"})

            # 4. Invalid params on action.execute (missing principal.user_id)
            bad_json = json.dumps(
                {
                    "jsonrpc": JSONRPC_VERSION,
                    "id": 204,
                    "method": METHOD_ACTION_EXECUTE,
                    "params": {"request": {"execution_id": "ex-2", "namespace": "erp", "action_type": "close_po", "space_slug": "erp", "principal": {}}},
                },
                separators=(",", ":"),
            )
            push_sse(f"event: frame\ndata: {bad_json}\n\n")
            r_bad = wait_resp(204)
            self.assertEqual(r_bad["error"]["code"], CODE_INVALID_PARAMS)

            # 5. Outbound call_with_attachments roundtrip
            out_res, resp_atts = client.call_with_attachments(
                "host.blob_echo",
                {"hello": "world"},
                attachments=[AttachmentRef(uri="fdb://erp/vfs/file/req.bin", size_bytes=10)],
            )
            self.assertEqual(out_res, {"ok": True})
            self.assertEqual(outbound_atts[0]["uri"], "fdb://erp/vfs/file/req.bin")
            self.assertEqual(resp_atts[0]["uri"], "fdb://erp/vfs/file/reply.bin")

            # 6. Close issues DELETE to clean up host session
            stop_ev.set()
            client.close()
            self.assertTrue(saw_delete.wait(timeout=2.0), "expected DELETE session cleanup on close")
        finally:
            stop_ev.set()
            sse_closed.set()
            with sse_cond:
                sse_cond.notify_all()
            client.close()
            t_cli.join(timeout=3.0)
            srv.shutdown()
            srv.server_close()

    def test_vectorized_xor_mask_and_protocol_parity(self) -> None:
        mask = b"\x37\xfa\x21\x3d"
        for size in (0, 1, 2, 3, 4, 5, 17, 65535, 65536, 65537, 150003):
            raw = os.urandom(size)
            masked = _xor_mask(raw, mask)
            self.assertEqual(len(masked), size)
            # Double-application must be an exact involution.
            self.assertEqual(_xor_mask(masked, mask), raw)
            # Small sizes compared byte-for-byte against reference formula.
            if size <= 1024:
                expected = bytes(b ^ mask[i & 3] for i, b in enumerate(raw))
                self.assertEqual(masked, expected)

        # Protocol parity constants matching Go server/pkg/extsdk/wireclient/protocol.go
        self.assertEqual(JSONRPC_VERSION, "2.0")
        self.assertEqual(WIRE_PROTOCOL_VERSION, "fdbase.wire/v2")
        self.assertEqual(HEADER_PLUGIN_TOKEN, "X-FDBase-Plugin-Token")
        self.assertEqual(HEADER_WIRE_SESSION, "X-FDBase-Wire-Session")
        self.assertEqual(METHOD_CONNECTOR_SYNC_BATCH, "connector.sync_batch")
        self.assertEqual(METHOD_CONNECTOR_WRITEBACK, "connector.writeback")
        self.assertEqual(METHOD_ACTION_EXECUTE, "action.execute")
        self.assertEqual(CODE_CANCELED, -32800)


if __name__ == "__main__":
    unittest.main()
