"""FDBase ext/wire v2 JSON-RPC 2.0 protocol constants and helpers."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

JSONRPC_VERSION = "2.0"
WIRE_PROTOCOL_VERSION = "fdbase.wire/v2"
HEADER_PLUGIN_TOKEN = "X-FDBase-Plugin-Token"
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
METHOD_RPC_CANCEL = "rpc.cancel"

CODE_PARSE_ERROR = -32700
CODE_INVALID_REQUEST = -32600
CODE_METHOD_NOT_FOUND = -32601
CODE_INVALID_PARAMS = -32602
CODE_INTERNAL_ERROR = -32603
CODE_CANCELED = -32800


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
