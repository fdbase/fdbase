# `fdbase-wireclient` (Python 3 SDK)

Official **zero-dependency** Python 3 client SDK for **FDBase `ext/wire` v2** out-of-process plugins over **Unix Domain Socket (`socket.AF_UNIX`)** and **Reverse WebSocket (`ws://` / `wss://`)**.

## Features

- Zero runtime dependencies (Python `>=3.10` standard library only)
- Built-in `UnixSocketTransport` (4-byte big-endian length-prefixed framing) and RFC 6455 `ReverseWebSocketTransport` (sends `X-FDBase-Plugin-Token`)
- Automatic `plugin.register` handshake & periodic `plugin.health` heartbeats
- Exponential-backoff reconnect (`reconnect=True`)
- Structured dispatch: `handle_http`, `handle_tool`, `handle_search`, `handle_resource`, `handle_command`, `handle_event`, `handle_health`, `handle_method`
- `rpc.cancel` propagation via `threading.Event`

## Quick Start

```python
import os
from fdbase_wireclient import WireClient, WireClientConfig, json_response

client = WireClient(
    WireClientConfig(
        slug="acme-py-plugin",
        version="1.0.0",
        transport="reverse_ws",
        endpoint=os.getenv("FDBASE_WIRE_WS_ENDPOINT", "ws://127.0.0.1:8080/api/v1/ext/wire/ws"),
        token=os.getenv("FDBASE_PLUGIN_TOKEN", ""),
        reconnect=True,
    )
)

client.handle_http(lambda req, _cancel: json_response(200, {"ok": True, "path": req["path"]}))
client.handle_tool(
    {"name": "py_summarize", "description": "Summarizes text", "risk_level": "L0", "read_only": True},
    lambda inv, _cancel: {"content": f"Summary: {inv.get('arguments')}"},
)

client.run()
```

## Running Tests

```bash
python3 -m unittest discover -s sdk/python/tests
```
