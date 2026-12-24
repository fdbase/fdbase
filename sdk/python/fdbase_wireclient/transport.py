"""Zero-dependency framed transports for FDBase ext/wire v2 (Unix Domain Socket & Reverse WS)."""

from __future__ import annotations

import base64
import hashlib
import os
import socket
import ssl
import struct
import threading
from abc import ABC, abstractmethod
from urllib.parse import urlparse

from .protocol import DEFAULT_MAX_FRAME_BYTES, HEADER_PLUGIN_TOKEN

_WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


class Transport(ABC):
    """Abstract full-duplex framed transport."""

    kind: str

    @abstractmethod
    def read_frame(self) -> bytes:
        """Block until the next JSON-RPC payload frame arrives, or raise EOFError/OSError."""

    @abstractmethod
    def write_frame(self, payload: bytes) -> None:
        """Send a single JSON-RPC payload frame."""

    @abstractmethod
    def close(self) -> None:
        """Close the underlying connection."""


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    chunks: list[bytes] = []
    remaining = n
    while remaining > 0:
        chunk = sock.recv(remaining)
        if not chunk:
            raise EOFError("socket closed")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks) if len(chunks) > 1 else chunks[0]


class UnixSocketTransport(Transport):
    """4-byte big-endian length-prefixed JSON-RPC 2.0 transport over AF_UNIX."""

    kind = "unix_socket"

    def __init__(self, sock: socket.socket, max_bytes: int = DEFAULT_MAX_FRAME_BYTES) -> None:
        self._sock = sock
        self._max_bytes = max_bytes
        self._write_lock = threading.Lock()
        self._closed = False

    @classmethod
    def connect(
        cls,
        socket_path: str,
        timeout: float = 10.0,
        max_bytes: int = DEFAULT_MAX_FRAME_BYTES,
    ) -> "UnixSocketTransport":
        if not socket_path or not socket_path.strip():
            raise ValueError("wireclient/uds: socket_path is required")
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        try:
            sock.connect(socket_path)
            sock.settimeout(None)
        except Exception:
            sock.close()
            raise
        return cls(sock, max_bytes=max_bytes)

    def read_frame(self) -> bytes:
        hdr = _recv_exact(self._sock, 4)
        (length,) = struct.unpack(">I", hdr)
        if length == 0 or length > self._max_bytes:
            raise ValueError(f"wireclient/uds: invalid frame length {length} (max {self._max_bytes})")
        return _recv_exact(self._sock, length)

    def write_frame(self, payload: bytes) -> None:
        if len(payload) > self._max_bytes:
            raise ValueError(f"wireclient/uds: frame exceeds max bytes ({len(payload)} > {self._max_bytes})")
        hdr = struct.pack(">I", len(payload))
        with self._write_lock:
            self._sock.sendall(hdr + payload)

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            try:
                self._sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                self._sock.close()
            except OSError:
                pass


class ReverseWebSocketTransport(Transport):
    """Zero-dependency RFC 6455 Reverse WebSocket transport over ws:// or wss://."""

    kind = "reverse_ws"

    def __init__(self, sock: socket.socket, initial_buf: bytes = b"", max_bytes: int = DEFAULT_MAX_FRAME_BYTES) -> None:
        self._sock = sock
        self._buf = bytearray(initial_buf)
        self._max_bytes = max_bytes
        self._write_lock = threading.Lock()
        self._closed = False

    @classmethod
    def connect(
        cls,
        endpoint: str,
        token: str = "",
        timeout: float = 10.0,
        max_bytes: int = DEFAULT_MAX_FRAME_BYTES,
    ) -> "ReverseWebSocketTransport":
        if not endpoint or not endpoint.strip():
            raise ValueError("wireclient/ws: endpoint URL is required")
        parsed = urlparse(endpoint)
        is_tls = parsed.scheme in ("wss", "https")
        host = parsed.hostname
        if not host:
            raise ValueError(f"wireclient/ws: invalid endpoint {endpoint!r}")
        port = parsed.port or (443 if is_tls else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        raw_sock = socket.create_connection((host, port), timeout=timeout)
        sock: socket.socket = raw_sock
        if is_tls:
            ctx = ssl.create_default_context()
            sock = ctx.wrap_socket(raw_sock, server_hostname=host)

        try:
            ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
            expected_accept = base64.b64encode(
                hashlib.sha1((ws_key + _WS_MAGIC_GUID).encode("ascii")).digest()
            ).decode("ascii")

            host_header = parsed.netloc or f"{host}:{port}"
            headers = [
                f"GET {path} HTTP/1.1",
                f"Host: {host_header}",
                "Upgrade: websocket",
                "Connection: Upgrade",
                f"Sec-WebSocket-Key: {ws_key}",
                "Sec-WebSocket-Version: 13",
            ]
            if token and token.strip():
                headers.append(f"{HEADER_PLUGIN_TOKEN}: {token.strip()}")
            sock.sendall(("\r\n".join(headers) + "\r\n\r\n").encode("utf-8"))

            resp = bytearray()
            while b"\r\n\r\n" not in resp:
                chunk = sock.recv(4096)
                if not chunk:
                    raise EOFError("wireclient/ws: EOF during upgrade handshake")
                resp.extend(chunk)
                if len(resp) > 16384:
                    raise ValueError("wireclient/ws: handshake headers too large")

            sep = resp.index(b"\r\n\r\n")
            head_str = resp[:sep].decode("utf-8", errors="replace")
            leftover = bytes(resp[sep + 4 :])
            lines = head_str.split("\r\n")
            if not lines or " 101 " not in lines[0]:
                raise ConnectionError(f"wireclient/ws: unexpected upgrade status: {lines[0] if lines else ''}")

            got_accept = ""
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    if k.strip().lower() == "sec-websocket-accept":
                        got_accept = v.strip()
                        break
            if got_accept != expected_accept:
                raise ConnectionError("wireclient/ws: invalid Sec-WebSocket-Accept header")

            sock.settimeout(None)
            return cls(sock, initial_buf=leftover, max_bytes=max_bytes)
        except Exception:
            sock.close()
            raise

    def _read_bytes(self, n: int) -> bytes:
        while len(self._buf) < n:
            chunk = self._sock.recv(max(4096, n - len(self._buf)))
            if not chunk:
                raise EOFError("wireclient/ws: connection closed")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def _write_ws_frame(self, opcode: int, payload: bytes) -> None:
        length = len(payload)
        mask = os.urandom(4)
        header = bytearray()
        header.append(0x80 | (opcode & 0x0F))
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack(">H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack(">Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        with self._write_lock:
            self._sock.sendall(bytes(header) + masked)

    def read_frame(self) -> bytes:
        fragments: list[bytes] | None = None
        frag_bytes = 0
        while True:
            b0, b1 = self._read_bytes(2)
            fin = (b0 & 0x80) != 0
            opcode = b0 & 0x0F
            masked = (b1 & 0x80) != 0
            length = b1 & 0x7F
            if length == 126:
                (length,) = struct.unpack(">H", self._read_bytes(2))
            elif length == 127:
                (length,) = struct.unpack(">Q", self._read_bytes(8))
            if length > self._max_bytes:
                raise ValueError(f"wireclient/ws: incoming frame exceeds max_bytes ({length} > {self._max_bytes})")

            mask_key = self._read_bytes(4) if masked else b""
            payload = self._read_bytes(length) if length > 0 else b""
            if masked:
                payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))

            # Control frames (Close/Ping/Pong) may be interleaved mid-fragmentation per RFC 6455 §5.4.
            if opcode == 0x8:  # Close
                raise EOFError("wireclient/ws: peer closed connection")
            if opcode == 0x9:  # Ping -> Pong
                self._write_ws_frame(0xA, payload)
                continue
            if opcode == 0xA:  # Pong
                continue

            if opcode in (0x1, 0x2):  # Text / Binary
                if fragments is not None:
                    raise ValueError("wireclient/ws: unexpected new data frame before continuation finished")
                if fin:
                    return payload
                fragments = [payload]
                frag_bytes = len(payload)
                continue

            if opcode == 0x0:  # Continuation
                if fragments is None:
                    raise ValueError("wireclient/ws: unexpected continuation frame without initial data frame")
                if frag_bytes + len(payload) > self._max_bytes:
                    raise ValueError(f"wireclient/ws: fragmented message exceeds max_bytes ({self._max_bytes})")
                fragments.append(payload)
                frag_bytes += len(payload)
                if fin:
                    return b"".join(fragments)

    def write_frame(self, payload: bytes) -> None:
        if len(payload) > self._max_bytes:
            raise ValueError(f"wireclient/ws: frame exceeds max bytes ({len(payload)} > {self._max_bytes})")
        self._write_ws_frame(0x1, payload)

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            try:
                self._write_ws_frame(0x8, b"")
            except OSError:
                pass
            try:
                self._sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                self._sock.close()
            except OSError:
                pass
