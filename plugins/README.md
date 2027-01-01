# FDBase Official Plugins (Pure-Rust Wire v2)

Official pure-Rust plugin SDK, zero-vendor hard-core sidecar engines, generic declarative templates/themes, and signed registry for [FDBase](https://github.com/fdbase), built on the canonical **Wire v2 JSON-RPC 2.0** WebSocket protocol and **Manifest v2 (`fdbase.ext/v2`)** schema.

> The legacy Go/TS/Python plugin monorepo is archived at Git tag `legacy-go-archive`.

## Workspace Architecture

```text
plugins/
├── crates/
│   └── fdbase-plugin-sdk/    # Wire v2 JSON-RPC 2.0 SDK, Manifest v2 validator, fdbase-echo-sidecar
├── plugins/                  # Official zero-vendor hard-core pure-Rust sidecar engines (ADR-0002: strictly 3)
│   ├── ext-office-refinery/  # Zero-egress Office (DOCX/XLSX/PPTX/PDF) DocIR refinery
│   ├── ext-matrix-extractor/ # Concurrent contract/invoice structured matrix extractor
│   └── ext-webhook-ingest/   # Authenticated signed webhook ingest & workflow trigger
├── examples/                 # External reference plugins (kept outside plugins/ per ADR-0002)
│   ├── ext-auth-browser/     # Pure-Rust MCP stdio authenticated browser bridge reference
│   └── ext-channel-im-bridge/# Pure-Rust Wire v2 IM approval channel bridge reference
├── templates/                # Generic declarative workspace templates & starter-plugin template
├── scripts/                  # Community plugin scaffolder (scaffold-plugin.sh)
├── themes/                   # Official declarative Tone UI themes
└── registry/                 # Signed plugin registry index, presets, verification scripts & public key
```

### Official Monorepo Boundary (ADR-0002)
Per [ADR-0002](../docs/adr/0002-unified-workspace-and-plugin-constitution.md) (§6), the official monorepo focuses strictly on zero-vendor, long-lived core engines (`ext-office-refinery`, `ext-matrix-extractor`, `ext-webhook-ingest`), `fdbase-plugin-sdk`, generic templates/themes, and the registry.

Third-party SaaS channels and connectors (such as Feishu, WeCom, Email, etc.) live outside the official monorepo and integrate via standard **MCP** servers, declarative **`SKILL.md`** playbooks, or user/community-maintained external plugins.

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

# Run registry verification tests
python3 -m unittest discover -s registry/scripts

# Run the echo sidecar against a local FDBase host
FDBASE_WIRE_URL="ws://127.0.0.1:8080/api/v1/ext/wire/ws" \
FDBASE_PLUGIN_TOKEN="dev-token" \
cargo run --bin fdbase-echo-sidecar
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
