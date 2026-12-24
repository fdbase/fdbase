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
from pathlib import Path

# Allow running directly via `python3 -m unittest discover -s sdk/python/tests` from repo root.
_SDK_ROOT = str(Path(__file__).resolve().parents[1])
if _SDK_ROOT not in sys.path:
    sys.path.insert(0, _SDK_ROOT)

from fdbase_wireclient import (  # noqa: E402
    CODE_CANCELED,
    CODE_METHOD_NOT_FOUND,
    HEADER_PLUGIN_TOKEN,
    JSONRPC_VERSION,
    METHOD_COMMAND_INVOKE,
    METHOD_EVENT_DELIVER,
    METHOD_HTTP_INVOKE,
    METHOD_PLUGIN_HEALTH,
    METHOD_PLUGIN_REGISTER,
    METHOD_RESOURCE_RESOLVE,
    METHOD_RPC_CANCEL,
    METHOD_SEARCH_QUERY,
    METHOD_TOOL_INVOKE,
    RPCError,
    WireClient,
    WireClientConfig,
    json_response,
)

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


if __name__ == "__main__":
    unittest.main()
