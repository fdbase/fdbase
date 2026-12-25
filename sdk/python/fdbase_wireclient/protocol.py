"""FDBase ext/wire v2 JSON-RPC 2.0 protocol constants and helpers."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

JSONRPC_VERSION = "2.0"
WIRE_PROTOCOL_VERSION = "fdbase.wire/v2"
HEADER_PLUGIN_TOKEN = "X-FDBase-Plugin-Token"
HEADER_WIRE_SESSION = "X-FDBase-Wire-Session"
DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024

METHOD_PLUGIN_REGISTER = "plugin.register"
METHOD_PLUGIN_HEALTH = "plugin.health"
METHOD_TOOL_LIST = "tool.list"
METHOD_TOOL_INVOKE = "tool.invoke"
METHOD_TOOL_CALL = "tool.call"
METHOD_RESOURCE_RESOLVE = "resource.resolve"
METHOD_SEARCH_QUERY = "search.query"
METHOD_EVENT_DELIVER = "event.deliver"
METHOD_HTTP_INVOKE = "http.invoke"
METHOD_COMMAND_INVOKE = "command.invoke"
METHOD_CONNECTOR_SYNC_BATCH = "connector.sync_batch"
METHOD_CONNECTOR_WRITEBACK = "connector.writeback"
METHOD_ACTION_EXECUTE = "action.execute"
METHOD_RPC_CANCEL = "rpc.cancel"

CODE_PARSE_ERROR = -32700
CODE_INVALID_REQUEST = -32600
CODE_METHOD_NOT_FOUND = -32601
CODE_INVALID_PARAMS = -32602
CODE_INTERNAL_ERROR = -32603
CODE_CANCELED = -32800


@dataclass
class AttachmentRef:
    """Out-of-band attachment descriptor carried in Frame.attachments."""

    uri: str = ""
    stream_url: str = ""
    uds_path: str = ""
    mime_type: str = ""
    size_bytes: int = 0
    sha256: str = ""
    expires_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {}
        if self.uri:
            out["uri"] = self.uri
        if self.stream_url:
            out["stream_url"] = self.stream_url
        if self.uds_path:
            out["uds_path"] = self.uds_path
        if self.mime_type:
            out["mime_type"] = self.mime_type
        if self.size_bytes:
            out["size_bytes"] = self.size_bytes
        if self.sha256:
            out["sha256"] = self.sha256
        if self.expires_at:
            out["expires_at"] = self.expires_at
        return out

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "AttachmentRef":
        return cls(
            uri=str(raw.get("uri", "")),
            stream_url=str(raw.get("stream_url", "")),
            uds_path=str(raw.get("uds_path", "")),
            mime_type=str(raw.get("mime_type", "")),
            size_bytes=int(raw.get("size_bytes", 0) or 0),
            sha256=str(raw.get("sha256", "")),
            expires_at=str(raw.get("expires_at", "")),
        )


@dataclass
class FrameResponse:
    """Optional wrapper returned by RPC handlers to attach Frame.attachments to the JSON-RPC response."""

    result: Any
    attachments: list[dict[str, Any] | AttachmentRef] | None = None

    def normalized_attachments(self) -> list[dict[str, Any]]:
        if not self.attachments:
            return []
        out: list[dict[str, Any]] = []
        for item in self.attachments:
            if isinstance(item, AttachmentRef):
                out.append(item.to_dict())
            elif isinstance(item, dict):
                out.append(item)
        return out


@dataclass
class RPCError(Exception):
    """Structured JSON-RPC 2.0 error."""

    code: int
    message: str
    data: Any = None

    def __str__(self) -> str:
        return f"wire rpc error {self.code}: {self.message}"

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.data is not None:
            out["data"] = self.data
        return out


def json_response(status_code: int, payload: Any) -> dict[str, Any]:
    """Build an http.invoke result with application/json Content-Type."""
    return {
        "status_code": status_code,
        "headers": {"Content-Type": "application/json"},
        "body": payload,
    }
