"""Official Python 3 client for FDBase ext/wire v2 out-of-process plugins."""

from __future__ import annotations

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable

from .protocol import (
    CODE_CANCELED,
    CODE_INTERNAL_ERROR,
    CODE_INVALID_PARAMS,
    CODE_INVALID_REQUEST,
    CODE_METHOD_NOT_FOUND,
    CODE_PARSE_ERROR,
    DEFAULT_MAX_FRAME_BYTES,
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
    METHOD_TOOL_CALL,
    METHOD_TOOL_INVOKE,
    METHOD_TOOL_LIST,
    AttachmentRef,
    FrameResponse,
    RPCError,
)
from .transport import (
    ReverseWebSocketTransport,
    StreamableHTTPTransport,
    Transport,
    UnixSocketTransport,
)

_thread_local = threading.local()


def get_frame_attachments() -> list[dict[str, Any]]:
    """Return any Frame.attachments delivered on the currently executing RPC handler thread."""
    atts = getattr(_thread_local, "attachments", None)
    if not atts:
        return []
    return list(atts)


def _normalize_attachments(attachments: list[dict[str, Any] | AttachmentRef] | None) -> list[dict[str, Any]]:
    if not attachments:
        return []
    out: list[dict[str, Any]] = []
    for item in attachments:
        if isinstance(item, AttachmentRef):
            out.append(item.to_dict())
        elif isinstance(item, dict):
            out.append(item)
    return out


@dataclass
class WireClientConfig:
    slug: str
    version: str = "0.1.0"
    transport: str = ""  # "unix_socket" | "reverse_ws" | "streamable_http"
    endpoint: str = ""
    socket_path: str = ""
    token: str = ""
    manifest: dict[str, Any] | None = None
    capabilities: list[str] = field(default_factory=list)
    search_provider: str = ""
    resource_providers: list[str] = field(default_factory=list)
    metadata: dict[str, str] = field(default_factory=dict)
    heartbeat_interval: float = 15.0  # <= 0 disables heartbeats
    handshake_timeout: float = 5.0
    max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES
    max_workers: int = 16
    reconnect: bool = False
    reconnect_initial_delay: float = 0.2
    reconnect_max_delay: float = 10.0
    transport_factory: Callable[[], Transport] | None = None
    on_ready: Callable[[dict[str, Any]], None] | None = None
    on_disconnect: Callable[[Exception | None], None] | None = None


class _PendingSlot:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: Any = None
        self.attachments: list[dict[str, Any]] = []
        self.error: Exception | None = None


class WireClient:
    """Thread-safe, zero-dependency FDBase ext/wire v2 plugin client."""

    def __init__(self, config: WireClientConfig) -> None:
        self.cfg = config
        if not self.cfg.transport:
            self.cfg.transport = "unix_socket" if self.cfg.socket_path.strip() else "reverse_ws"

        self._lock = threading.RLock()
        self._http_handler: Callable[..., dict[str, Any]] | None = None
        self._tool_specs: list[dict[str, Any]] = []
        self._tool_handlers: dict[str, Callable[..., dict[str, Any]]] = {}
        self._search_handler: Callable[..., dict[str, Any]] | None = None
        self._search_provider = self.cfg.search_provider
        self._resource_handler: Callable[..., dict[str, Any]] | None = None
        self._resource_providers = list(self.cfg.resource_providers)
        self._command_handlers: dict[str, Callable[..., dict[str, Any]]] = {}
        self._default_command_handler: Callable[..., dict[str, Any]] | None = None
        self._event_handler: Callable[..., Any] | None = None
        self._health_handler: Callable[..., dict[str, Any]] | None = None
        self._connector_sync_batch_handler: Callable[..., Any] | None = None
        self._connector_writeback_handler: Callable[..., Any] | None = None
        self._action_execute_handler: Callable[..., Any] | None = None
        self._raw_handlers: dict[str, Callable[..., Any]] = {}

        self._transport: Transport | None = None
        self._next_id = 0
        self._pending: dict[int, _PendingSlot] = {}
        self._in_flight: dict[int, threading.Event] = {}
        self._ready_event = threading.Event()
        self._stop_event = threading.Event()

    def handle_http(self, fn: Callable[..., dict[str, Any]]) -> "WireClient":
        with self._lock:
            self._http_handler = fn
        return self

    def handle_tool(self, spec: dict[str, Any], fn: Callable[..., dict[str, Any]]) -> "WireClient":
        name = str(spec.get("name", "")).strip()
        if not name:
            return self
        normalized = dict(spec)
        normalized["name"] = name
        normalized.setdefault("plugin_slug", self.cfg.slug)
        with self._lock:
            if name not in self._tool_handlers:
                self._tool_specs.append(normalized)
            else:
                self._tool_specs = [normalized if s["name"] == name else s for s in self._tool_specs]
            self._tool_handlers[name] = fn
        return self

    def handle_search(self, provider: str, fn: Callable[..., dict[str, Any]]) -> "WireClient":
        with self._lock:
            if provider.strip():
                self._search_provider = provider.strip()
            self._search_handler = fn
        return self

    def handle_resource(self, providers: list[str], fn: Callable[..., dict[str, Any]]) -> "WireClient":
        with self._lock:
            if providers:
                self._resource_providers = list(providers)
            self._resource_handler = fn
        return self

    def handle_command(self, name: str, fn: Callable[..., dict[str, Any]]) -> "WireClient":
        key = name.strip()
        with self._lock:
            if not key:
                self._default_command_handler = fn
            else:
                self._command_handlers[key] = fn
        return self

    def handle_event(self, fn: Callable[..., Any]) -> "WireClient":
        with self._lock:
            self._event_handler = fn
        return self

    def handle_health(self, fn: Callable[..., dict[str, Any]]) -> "WireClient":
        with self._lock:
            self._health_handler = fn
        return self

    def handle_connector_sync_batch(self, fn: Callable[..., Any]) -> "WireClient":
        """Register handler(principal, request, cancel_event) for `connector.sync_batch`."""
        with self._lock:
            self._connector_sync_batch_handler = fn
        return self

    def handle_connector_writeback(self, fn: Callable[..., Any]) -> "WireClient":
        """Register handler(principal, request, cancel_event) for `connector.writeback`."""
        with self._lock:
            self._connector_writeback_handler = fn
        return self

    def handle_action_execute(self, fn: Callable[..., Any]) -> "WireClient":
        """Register handler(request, cancel_event) for `action.execute`."""
        with self._lock:
            self._action_execute_handler = fn
        return self

    def handle_method(self, method: str, fn: Callable[..., Any]) -> "WireClient":
        key = method.strip()
        if key:
            with self._lock:
                self._raw_handlers[key] = fn
        return self

    def tools(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._tool_specs)

    def wait_ready(self, timeout: float | None = None) -> bool:
        return self._ready_event.wait(timeout=timeout)

    def close(self) -> None:
        self._stop_event.set()
        self._teardown_session()

    def call(
        self,
        method: str,
        params: Any = None,
        timeout: float = 5.0,
        attachments: list[dict[str, Any] | AttachmentRef] | None = None,
    ) -> Any:
        result, _ = self.call_with_attachments(method, params=params, attachments=attachments, timeout=timeout)
        return result

    def call_with_attachments(
        self,
        method: str,
        params: Any = None,
        attachments: list[dict[str, Any] | AttachmentRef] | None = None,
        timeout: float = 5.0,
    ) -> tuple[Any, list[dict[str, Any]]]:
        with self._lock:
            tr = self._transport
            if tr is None:
                raise ConnectionError("wireclient: not connected")
            self._next_id += 1
            req_id = self._next_id
            slot = _PendingSlot()
            self._pending[req_id] = slot

        frame: dict[str, Any] = {"jsonrpc": JSONRPC_VERSION, "id": req_id, "method": method}
        if params is not None:
            frame["params"] = params
        norm_atts = _normalize_attachments(attachments)
        if norm_atts:
            frame["attachments"] = norm_atts

        try:
            tr.write_frame(json.dumps(frame, separators=(",", ":")).encode("utf-8"))
        except Exception:
            with self._lock:
                self._pending.pop(req_id, None)
            raise

        if not slot.event.wait(timeout=timeout):
            with self._lock:
                self._pending.pop(req_id, None)
            raise TimeoutError(f"wireclient: rpc {method} timed out")
        if slot.error is not None:
            raise slot.error
        return slot.result, slot.attachments

    def notify(
        self,
        method: str,
        params: Any = None,
        attachments: list[dict[str, Any] | AttachmentRef] | None = None,
    ) -> None:
        with self._lock:
            tr = self._transport
        if tr is None:
            raise ConnectionError("wireclient: not connected")
        frame: dict[str, Any] = {"jsonrpc": JSONRPC_VERSION, "method": method}
        if params is not None:
            frame["params"] = params
        norm_atts = _normalize_attachments(attachments)
        if norm_atts:
            frame["attachments"] = norm_atts
        tr.write_frame(json.dumps(frame, separators=(",", ":")).encode("utf-8"))

    def dispatch(
        self,
        method: str,
        params: Any,
        cancel_event: threading.Event | None = None,
        attachments: list[dict[str, Any]] | None = None,
    ) -> Any:
        cancel = cancel_event or threading.Event()
        prev_atts = getattr(_thread_local, "attachments", None)
        _thread_local.attachments = list(attachments) if attachments else []
        try:
            return self._dispatch_inner(method, params, cancel)
        finally:
            _thread_local.attachments = prev_atts

    def _dispatch_inner(self, method: str, params: Any, cancel: threading.Event) -> Any:
        if method == METHOD_PLUGIN_HEALTH:
            return self._current_health()
        if method == METHOD_TOOL_LIST:
            return self.tools()
        if method in (METHOD_TOOL_INVOKE, METHOD_TOOL_CALL):
            if not isinstance(params, dict) or not isinstance(params.get("tool_name"), str):
                raise RPCError(CODE_INVALID_PARAMS, "tool_name is required")
            with self._lock:
                fn = self._tool_handlers.get(params["tool_name"])
            if fn is None:
                raise RPCError(CODE_METHOD_NOT_FOUND, f'unknown tool "{params["tool_name"]}"')
            return fn(params, cancel)
        if method == METHOD_HTTP_INVOKE:
            with self._lock:
                fn = self._http_handler
            if fn is None:
                raise RPCError(CODE_METHOD_NOT_FOUND, f'no handler registered for "{method}"')
            if not isinstance(params, dict) or not isinstance(params.get("method"), str) or not isinstance(params.get("path"), str):
                raise RPCError(CODE_INVALID_PARAMS, "invalid http.invoke params")
            return fn(params, cancel)
        if method == METHOD_SEARCH_QUERY:
            with self._lock:
                fn = self._search_handler
            if fn is None:
                raise RPCError(CODE_METHOD_NOT_FOUND, f'no handler registered for "{method}"')
            if not isinstance(params, dict) or not isinstance(params.get("query"), dict):
                raise RPCError(CODE_INVALID_PARAMS, "invalid search.query params")
            return fn(params.get("principal") or {}, params["query"], cancel)
        if method == METHOD_RESOURCE_RESOLVE:
            with self._lock:
                fn = self._resource_handler
            if fn is None:
                raise RPCError(CODE_METHOD_NOT_FOUND, f'no handler registered for "{method}"')
            if not isinstance(params, dict) or not isinstance(params.get("uri"), str):
                raise RPCError(CODE_INVALID_PARAMS, "invalid resource.resolve params")
            return fn(params.get("principal") or {}, params["uri"], cancel)
        if method == METHOD_COMMAND_INVOKE:
            if not isinstance(params, dict) or not isinstance(params.get("command"), str):
                raise RPCError(CODE_INVALID_PARAMS, "invalid command.invoke params")
            cmd = params["command"].strip()
            with self._lock:
                fn = self._command_handlers.get(cmd) or self._default_command_handler
            if fn is None:
                raise RPCError(CODE_METHOD_NOT_FOUND, f'unknown command "{cmd}"')
            return fn(params, cancel)
        if method == METHOD_EVENT_DELIVER:
            with self._lock:
                fn = self._event_handler
            if fn is None:
                raise RPCError(CODE_METHOD_NOT_FOUND, f'no handler registered for "{method}"')
            if not isinstance(params, dict):
                raise RPCError(CODE_INVALID_PARAMS, "invalid event.deliver params")
            fn(params.get("event"), cancel)
            return {"ok": True}
        if method == METHOD_CONNECTOR_SYNC_BATCH:
            with self._lock:
                fn = self._connector_sync_batch_handler
            if fn is None:
                raise RPCError(CODE_METHOD_NOT_FOUND, f'no handler registered for "{method}"')
            req = params.get("request") if isinstance(params, dict) else None
            if (
                not isinstance(req, dict)
                or not isinstance(req.get("connector_id"), str)
                or not req["connector_id"].strip()
                or not isinstance(req.get("space_slug"), str)
                or not req["space_slug"].strip()
                or not isinstance(req.get("source_table"), str)
                or not req["source_table"].strip()
                or not isinstance(req.get("sync_mode"), str)
                or not req["sync_mode"].strip()
            ):
                raise RPCError(CODE_INVALID_PARAMS, "invalid connector.sync_batch params")
            return fn(params.get("principal") or {}, req, cancel)
        if method == METHOD_CONNECTOR_WRITEBACK:
            with self._lock:
                fn = self._connector_writeback_handler
            if fn is None:
                raise RPCError(CODE_METHOD_NOT_FOUND, f'no handler registered for "{method}"')
            req = params.get("request") if isinstance(params, dict) else None
            if (
                not isinstance(req, dict)
                or not isinstance(req.get("request_id"), str)
                or not req["request_id"].strip()
                or not isinstance(req.get("connector_id"), str)
                or not req["connector_id"].strip()
                or not isinstance(req.get("space_slug"), str)
                or not req["space_slug"].strip()
                or not isinstance(req.get("operation"), str)
                or not req["operation"].strip()
            ):
                raise RPCError(CODE_INVALID_PARAMS, "invalid connector.writeback params")
            return fn(params.get("principal") or {}, req, cancel)
        if method == METHOD_ACTION_EXECUTE:
            with self._lock:
                fn = self._action_execute_handler
            if fn is None:
                raise RPCError(CODE_METHOD_NOT_FOUND, f'no handler registered for "{method}"')
            req = params.get("request") if isinstance(params, dict) else None
            principal = req.get("principal") if isinstance(req, dict) else None
            if (
                not isinstance(req, dict)
                or not isinstance(req.get("execution_id"), str)
                or not req["execution_id"].strip()
                or not isinstance(req.get("namespace"), str)
                or not req["namespace"].strip()
                or not isinstance(req.get("action_type"), str)
                or not req["action_type"].strip()
                or not isinstance(req.get("space_slug"), str)
                or not req["space_slug"].strip()
                or not isinstance(principal, dict)
                or not isinstance(principal.get("user_id"), str)
                or not principal["user_id"].strip()
            ):
                raise RPCError(CODE_INVALID_PARAMS, "invalid action.execute params")
            return fn(req, cancel)

        with self._lock:
            raw_fn = self._raw_handlers.get(method)
        if raw_fn is None:
            raise RPCError(CODE_METHOD_NOT_FOUND, f'unsupported method "{method}"')
        return raw_fn(params, cancel)

    def run(self, stop_event: threading.Event | None = None) -> None:
        self._stop_event.clear()
        ext_stop = stop_event or threading.Event()
        if not self.cfg.reconnect:
            self._run_once(ext_stop)
            return

        delay = self.cfg.reconnect_initial_delay
        max_delay = max(delay, self.cfg.reconnect_max_delay)
        while not self._stop_event.is_set() and not ext_stop.is_set():
            started = time.monotonic()
            disc_err: Exception | None = None
            try:
                self._run_once(ext_stop)
            except Exception as exc:
                disc_err = exc
            if self._stop_event.is_set() or ext_stop.is_set():
                return
            if self.cfg.on_disconnect:
                self.cfg.on_disconnect(disc_err)
            if time.monotonic() - started >= max_delay:
                delay = self.cfg.reconnect_initial_delay
            if self._stop_event.wait(delay) or ext_stop.is_set():
                return
            delay = min(delay * 2, max_delay)

    def _dial(self) -> Transport:
        if self.cfg.transport_factory is not None:
            return self.cfg.transport_factory()
        if self.cfg.transport == "unix_socket":
            return UnixSocketTransport.connect(
                self.cfg.socket_path,
                timeout=self.cfg.handshake_timeout,
                max_bytes=self.cfg.max_frame_bytes,
            )
        if self.cfg.transport == "reverse_ws":
            return ReverseWebSocketTransport.connect(
                self.cfg.endpoint,
                token=self.cfg.token,
                timeout=self.cfg.handshake_timeout,
                max_bytes=self.cfg.max_frame_bytes,
            )
        if self.cfg.transport == "streamable_http":
            return StreamableHTTPTransport.connect(
                self.cfg.endpoint,
                token=self.cfg.token,
                timeout=self.cfg.handshake_timeout,
                max_bytes=self.cfg.max_frame_bytes,
            )
        raise ValueError(f"wireclient: unsupported transport {self.cfg.transport!r}")

    def _run_once(self, ext_stop: threading.Event) -> None:
        tr = self._dial()
        sess_stop = threading.Event()
        with self._lock:
            self._transport = tr

        pool = ThreadPoolExecutor(max_workers=max(1, self.cfg.max_workers))
        reader_err: list[Exception | None] = [None]

        def reader_loop() -> None:
            try:
                while not sess_stop.is_set() and not self._stop_event.is_set() and not ext_stop.is_set():
                    raw = tr.read_frame()
                    self._handle_raw_frame(tr, raw, pool)
            except Exception as exc:
                reader_err[0] = exc
            finally:
                sess_stop.set()
                self._teardown_session()

        def stop_watcher() -> None:
            while not sess_stop.is_set():
                if self._stop_event.is_set() or ext_stop.is_set():
                    sess_stop.set()
                    tr.close()
                    return
                sess_stop.wait(0.02)

        reader_thread = threading.Thread(target=reader_loop, name="wireclient-reader", daemon=True)
        watcher_thread = threading.Thread(target=stop_watcher, name="wireclient-watcher", daemon=True)
        reader_thread.start()
        watcher_thread.start()

        hb_thread: threading.Thread | None = None
        try:
            reg_res = self.call(
                METHOD_PLUGIN_REGISTER,
                self._build_register_params(tr.kind),
                timeout=self.cfg.handshake_timeout,
            )
            self._ready_event.set()
            if self.cfg.on_ready and isinstance(reg_res, dict):
                self.cfg.on_ready(reg_res)

            if self.cfg.heartbeat_interval > 0:
                def hb_loop() -> None:
                    while not sess_stop.wait(self.cfg.heartbeat_interval):
                        if self._stop_event.is_set() or ext_stop.is_set():
                            return
                        try:
                            st = self._current_health()
                            self.call(
                                METHOD_PLUGIN_HEALTH,
                                {
                                    "plugin_slug": self.cfg.slug,
                                    "healthy": st.get("healthy", True),
                                    "state": st.get("state", "ready"),
                                    "message": st.get("message", ""),
                                    "details": st.get("details"),
                                },
                                timeout=self.cfg.handshake_timeout,
                            )
                        except Exception:
                            sess_stop.set()
                            tr.close()
                            return

                hb_thread = threading.Thread(target=hb_loop, name="wireclient-hb", daemon=True)
                hb_thread.start()

            reader_thread.join()
        finally:
            sess_stop.set()
            self._teardown_session()
            watcher_thread.join(timeout=1.0)
            if hb_thread is not None:
                hb_thread.join(timeout=1.0)
            pool.shutdown(wait=True)

        if not self._stop_event.is_set() and not ext_stop.is_set() and reader_err[0] is not None:
            if not isinstance(reader_err[0], EOFError):
                raise reader_err[0]

    def _build_register_params(self, transport_kind: str) -> dict[str, Any]:
        with self._lock:
            caps = list(self.cfg.capabilities)
            if not caps:
                cap_set = {METHOD_PLUGIN_HEALTH, METHOD_RPC_CANCEL}
                if self._tool_specs:
                    cap_set.update({METHOD_TOOL_LIST, METHOD_TOOL_INVOKE})
                if self._http_handler:
                    cap_set.add(METHOD_HTTP_INVOKE)
                if self._search_handler:
                    cap_set.add(METHOD_SEARCH_QUERY)
                if self._resource_handler:
                    cap_set.add(METHOD_RESOURCE_RESOLVE)
                if self._event_handler:
                    cap_set.add(METHOD_EVENT_DELIVER)
                if self._command_handlers or self._default_command_handler:
                    cap_set.add(METHOD_COMMAND_INVOKE)
                if self._connector_sync_batch_handler:
                    cap_set.add(METHOD_CONNECTOR_SYNC_BATCH)
                if self._connector_writeback_handler:
                    cap_set.add(METHOD_CONNECTOR_WRITEBACK)
                if self._action_execute_handler:
                    cap_set.add(METHOD_ACTION_EXECUTE)
                caps = sorted(cap_set)

            params: dict[str, Any] = {
                "plugin_slug": self.cfg.slug,
                "version": self.cfg.version,
                "transport": self.cfg.transport or transport_kind,
                "capabilities": caps,
            }
            if self._tool_specs:
                params["tools"] = list(self._tool_specs)
            if self._search_provider:
                params["search_provider"] = self._search_provider
            if self._resource_providers:
                params["resource_providers"] = list(self._resource_providers)
            if self.cfg.manifest:
                params["manifest"] = self.cfg.manifest
            if self.cfg.metadata:
                params["metadata"] = dict(self.cfg.metadata)
            return params

    def _current_health(self) -> dict[str, Any]:
        with self._lock:
            fn = self._health_handler
        now_iso = datetime.now(timezone.utc).isoformat()
        if fn is not None:
            st = dict(fn())
            st.setdefault("checked_at", now_iso)
            return st
        return {
            "healthy": True,
            "state": "ready",
            "message": f"{self.cfg.slug} ready",
            "checked_at": now_iso,
        }

    def _send_json(self, tr: Transport, frame: dict[str, Any]) -> None:
        try:
            tr.write_frame(json.dumps(frame, separators=(",", ":")).encode("utf-8"))
        except Exception:
            pass

    def _handle_raw_frame(self, tr: Transport, raw: bytes, pool: ThreadPoolExecutor) -> None:
        try:
            frame = json.loads(raw.decode("utf-8"))
            if not isinstance(frame, dict):
                raise ValueError("frame must be a JSON object")
        except Exception:
            self._send_json(
                tr,
                {
                    "jsonrpc": JSONRPC_VERSION,
                    "error": {"code": CODE_PARSE_ERROR, "message": "invalid json"},
                },
            )
            return

        if frame.get("jsonrpc") != JSONRPC_VERSION:
            if frame.get("id") and frame.get("method"):
                self._send_json(
                    tr,
                    {
                        "jsonrpc": JSONRPC_VERSION,
                        "id": frame["id"],
                        "error": {
                            "code": CODE_INVALID_REQUEST,
                            "message": f'invalid jsonrpc version "{frame.get("jsonrpc")}"',
                        },
                    },
                )
            return

        method = frame.get("method")
        req_id = frame.get("id")

        if not method and req_id:
            with self._lock:
                slot = self._pending.pop(req_id, None)
            if slot is not None:
                if frame.get("error"):
                    err = frame["error"]
                    slot.error = RPCError(err.get("code", CODE_INTERNAL_ERROR), err.get("message", "rpc error"), err.get("data"))
                else:
                    slot.result = frame.get("result")
                    raw_atts = frame.get("attachments")
                    if isinstance(raw_atts, list):
                        slot.attachments = raw_atts
                slot.event.set()
            return

        if not method:
            return

        if method == METHOD_RPC_CANCEL:
            params = frame.get("params")
            if isinstance(params, dict) and params.get("id"):
                with self._lock:
                    cancel_ev = self._in_flight.get(params["id"])
                if cancel_ev is not None:
                    cancel_ev.set()
            return

        cancel_ev = threading.Event()
        if req_id:
            with self._lock:
                if req_id in self._in_flight:
                    self._send_json(
                        tr,
                        {
                            "jsonrpc": JSONRPC_VERSION,
                            "id": req_id,
                            "error": {
                                "code": CODE_INVALID_REQUEST,
                                "message": f"duplicate in-flight request id {req_id}",
                            },
                        },
                    )
                    return
                self._in_flight[req_id] = cancel_ev

        incoming_attachments = frame.get("attachments") if isinstance(frame.get("attachments"), list) else None

        def worker() -> None:
            try:
                raw_result = self.dispatch(method, frame.get("params"), cancel_ev, attachments=incoming_attachments)
                if req_id:
                    if isinstance(raw_result, FrameResponse):
                        resp_frame: dict[str, Any] = {
                            "jsonrpc": JSONRPC_VERSION,
                            "id": req_id,
                            "result": raw_result.result,
                        }
                        atts = raw_result.normalized_attachments()
                        if atts:
                            resp_frame["attachments"] = atts
                        self._send_json(tr, resp_frame)
                    else:
                        self._send_json(tr, {"jsonrpc": JSONRPC_VERSION, "id": req_id, "result": raw_result})
            except RPCError as rpc_err:
                if req_id:
                    self._send_json(tr, {"jsonrpc": JSONRPC_VERSION, "id": req_id, "error": rpc_err.to_dict()})
            except Exception as exc:
                if req_id:
                    code = CODE_CANCELED if cancel_ev.is_set() else CODE_INTERNAL_ERROR
                    self._send_json(tr, {"jsonrpc": JSONRPC_VERSION, "id": req_id, "error": {"code": code, "message": str(exc)}})
            finally:
                if req_id:
                    with self._lock:
                        self._in_flight.pop(req_id, None)

        pool.submit(worker)

    def _teardown_session(self) -> None:
        with self._lock:
            tr = self._transport
            self._transport = None
            in_flight = list(self._in_flight.values())
            self._in_flight.clear()
            pending = list(self._pending.values())
            self._pending.clear()
        for ev in in_flight:
            ev.set()
        for slot in pending:
            slot.error = EOFError("wireclient: session closed")
            slot.event.set()
        if tr is not None:
            tr.close()
