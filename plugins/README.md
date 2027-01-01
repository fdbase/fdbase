# FDBase Official Plugins SDK & Assets (Pure-Rust Wire v2)

Official pure-Rust plugin SDK, community scaffolding, generic declarative templates/themes, MCP reference example, and signed registry foundation for [FDBase](https://github.com/fdbase), built on the canonical **Wire v2 JSON-RPC 2.0** WebSocket protocol and **Manifest v2 (`fdbase.ext/v2`)** schema.

> The legacy Go/TS/Python plugin monorepo is archived at Git tag `legacy-go-archive`.

## Workspace Architecture

```text
plugins/
├── crates/
│   └── fdbase-plugin-sdk/    # Wire v2 JSON-RPC 2.0 SDK, Manifest v2 validator, fdbase-echo-sidecar
├── examples/
│   └── ext-auth-browser/     # Pure-Rust MCP stdio authenticated browser bridge reference
├── templates/                # Generic declarative workspace templates & starter-plugin template
├── scripts/                  # Community plugin scaffolder (scaffold-plugin.sh)
├── themes/                   # Official declarative Tone UI themes
└── registry/                 # Signed plugin registry index, presets, verification scripts & public key
```

### Official Monorepo Boundary (ADR-0002)
Per [ADR-0002](../docs/adr/0002-unified-workspace-and-plugin-constitution.md) (§6), the official monorepo maintains only `fdbase-plugin-sdk`, community plugin scaffolding (`templates/starter-plugin` + `scripts/scaffold-plugin.sh`), generic declarative templates/themes aligned to the 7 retained Core Plugins (`core.chat`, `core.bots`, `core.workspace`, `core.tables`, `core.meetings`, `core.workflows`, `core.calendar`), a lightweight MCP reference (`examples/ext-auth-browser`), and the signed registry foundation.

Heavy parsers, vertical extractors, and third-party SaaS channels/connectors live outside the official monorepo and integrate via standard **MCP** servers, declarative **`SKILL.md`** playbooks, or user/community-maintained external plugins.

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

# Run registry verification tests & hygiene check
python3 -m unittest discover -s registry/scripts -v
python3 registry/scripts/check-registry-hygiene.py

# Run the echo sidecar against a local FDBase host
FDBASE_WIRE_URL="ws://127.0.0.1:8080/api/v1/ext/wire/ws" \
FDBASE_PLUGIN_TOKEN="dev-token" \
cargo run --bin fdbase-echo-sidecar
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
