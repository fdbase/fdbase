# FDBase Official Plugins (Pure-Rust Wire v2)

Official pure-Rust plugin SDK and curated sidecar plugins for [FDBase](https://github.com/fdbase), built on the canonical **Wire v2 JSON-RPC 2.0** WebSocket protocol and **Manifest v2 (`fdbase.ext/v2`)** schema.

> The legacy Go/TS/Python plugin monorepo is archived at Git tag `legacy-go-archive`.

## Workspace Architecture

```text
fdbase-plugins/
├── crates/
│   └── fdbase-plugin-sdk/    # Wire v2 JSON-RPC 2.0 SDK, Manifest v2 validator, fdbase-echo-sidecar
├── plugins/                  # Curated Stage VI pure-Rust sidecar plugins (7 planned)
└── registry/                 # Signed plugin registry entries, presets, and public key
```

### Curated 7-Plugin Roadmap (`plugins/`)
- **Channels**: `channel-feishu`, `channel-wecom`, `channel-email`
- **Connectors**: `conn-feishu`, `conn-github`
- **Extensions**: `ext-office-preview`, `ext-webhook-ingest`

## Wire v2 Protocol Highlights
- **Transport**: WebSocket at `GET /api/v1/ext/wire/ws` authenticated via `X-FDBase-Plugin-Token` (up to `16 MiB` frames).
- **Bidirectional JSON-RPC 2.0**: Preserves both numeric and string request `id` values verbatim.
- **Lifecycle & Safety**: `plugin.register` with `ManifestV2` validation, periodic `plugin.health` heartbeats, exponential-backoff reconnect with jitter, and per-request `CancellationToken` cancellation via `rpc.cancel`.
- **Capabilities**: `tool.invoke`, `http.invoke`, `channel.outbound`, `channel.inbound`, and `channel.card_action`.

## Quick Start

```bash
# Format, lint, and run unit + E2E WebSocket integration tests
make fast

# Build the reference echo sidecar binary
make build-sidecar

# Run the echo sidecar against a local FDBase host
FDBASE_WIRE_URL="ws://127.0.0.1:8080/api/v1/ext/wire/ws" \
FDBASE_PLUGIN_TOKEN="dev-token" \
cargo run --bin fdbase-echo-sidecar
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
