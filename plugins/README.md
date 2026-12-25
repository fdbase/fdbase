# FDBase Protocol Conformance Baselines & External Ecosystem Pointers

> **Architectural Constitution**: See [docs/PLUGIN_ARCHITECTURE.md](../docs/PLUGIN_ARCHITECTURE.md) and [ADR-0005](../docs/adr/ADR-0005-four-species-extensibility-and-repo-topology.md) for the authoritative FDBase Open Microkernel, Four-Species Extensibility, and Multi-Repo Topology Constitution.

Per ADR-0005 and `DECISIONS.md #22/#27/#34`, the FDBase open-source ecosystem is organized as a symmetric multi-repository matrix under `github.com/fdbase`:
- **Official Code Plugins (7 IM Channels + 3 KB Connectors)** → [`github.com/fdbase/plugins`](https://github.com/fdbase/plugins)
- **Official Zero-Code Templates & Tone UI Themes** → [`github.com/fdbase/templates`](https://github.com/fdbase/templates)
- **Signed Registry Index** → [`github.com/fdbase/registry`](https://github.com/fdbase/registry)
- **Electron Thin Desktop + Rust Edge Daemon** → [`github.com/fdbase/desktop`](https://github.com/fdbase/desktop)
- **Pure-Native iOS Client (Swift 6 + SwiftUI)** → [`github.com/fdbase/ios`](https://github.com/fdbase/ios)
- **Pure-Native Android Client (Kotlin 2 + Jetpack Compose)** → [`github.com/fdbase/android`](https://github.com/fdbase/android)
- **Official Website (`fdbase.com`) & R2 Edge Gateway** → [`github.com/fdbase/site`](https://github.com/fdbase/site)

This `plugins/` directory retains **ONLY the 3 minimal in-repo protocol conformance regression baselines** (`ext-reference`, `ext-fitout-acme`, and `packs/fitout-starter-acme`), all certified **Works with FDBase (Gold)** by `fdbase-conformance manifest`.

---

## 1. Zero-Privilege Parity & 4 Progressive Runtime Tiers

Under [docs/PLUGIN_ARCHITECTURE.md](../docs/PLUGIN_ARCHITECTURE.md), FDBase enforces **zero-privilege parity between first-party and third-party plugins**: official capabilities and external extensions share the same open contract (`fdbase.ext`), `fdb://` addressing, permission intersection engine, CloudEvents bus, and UI Shell slot model—with no privileged bypass around the immutable security microkernel (Auth/RBAC, Space ACL, `.master.key` Vault, Dual-UID isolation, HITL Approvals, Audit Ledger).

> **Verified Baseline**: The 3 conformance baselines in this directory (`ext-reference`, `ext-fitout-acme`, `packs/fitout-starter-acme`) and the 10 Gold-certified official out-of-process plugins in [`github.com/fdbase/plugins`](https://github.com/fdbase/plugins) run cleanly on `fdbase.ext/v1` / `ext/wire` v2 with zero `internal/*` or DB coupling. All 19 first-party L3 modules in `server/internal/modules/` are registered onto the unified `extRegistry` and Cordis-style `Scope` lifecycle.

| Runtime Tier | Transport | Primary Use Cases | Boundary & Isolation Rules |
| :--- | :--- | :--- | :--- |
| **Tier A `declarative`** | `none` | Industry Starter Packs / Bundles (`packs/*`), Skills, Table schemas, Tone Blocks IR views | Zero binaries/scripts; immutable `fld_*` keys; passes `SKILL.md` static scanner & `fdbase-conformance manifest`. |
| **Tier B `in_process`** | `builtin` | Low-latency first-party capabilities compiled into single-binary `fdbased` | Permissive OSS licenses only (`Apache-2.0/MIT/BSD/ISC/MPL-2.0`); zero cross-plugin imports or cross-table SQL; toggleable via `Scope` & Profile/Patch. |
| **Tier C `sidecar`** | `reverse_ws` / `unix_socket` / `http_webhook` / `streamable_http` | Multi-language runtimes, heavy optional sidecars (e.g. Refinery), IM channel adapters (`channel-*`), unofficial/high-risk bridges | Out-of-process boundary; token auth + heartbeat/eviction; microkernel auto-unwinds registered hooks on disconnect. |
| **Tier D `container`** | `container` / `reverse_ws` / `streamable_http` | Untrusted third-party code, copyleft/proprietary extensions, tenant L2/L3 full apps | Container UID/cgroup/`cap_drop: [ALL]`, egress domain allowlist, dedicated PG `app_<slug>` schema + PG Role or `separate_db`. |

---

## 2. Official Channel Plugins (7/7 Tier C Sidecar — Reference Benchmark)

The 7 channel plugins below serve as the **reference benchmark** for FDBase's out-of-process plugin ecosystem:
- **Independent Go module** in [`github.com/fdbase/plugins`](https://github.com/fdbase/plugins) depending only on `github.com/coder/websocket` and `github.com/fdbase/fdbase/server/pkg/extsdk` (zero `internal/*`, zero database driver, `CGO_ENABLED=0` static binary; OCI image `ghcr.io/fdbase/channel-plugin`).
- **NAT-friendly Reverse WebSocket JSON-RPC 2.0** (`GET /api/v1/ext/channels/{slug}/ws`) with dual-header auth (`X-FDBase-Plugin-Token` / `Authorization: Bearer`), exponential backoff (stopping on terminal `4401`/`4403`), 25s keepalive, 90s stale eviction, and Mode B HMAC Webhook (`X-FDBase-Signature: sha256=<hex>` + `X-FDBase-Timestamp`).
- **Strict Card & Callback Contract**: `AbstractCardIR` 3-tier graceful degradation with hard `<= 32B` callback tokens.

| Plugin | Driver | Card Tier & Dialect | Callback Token Limit | Source Repo |
| :--- | :--- | :--- | :---: | :--- |
| [`channel-slack`](https://github.com/fdbase/plugins/blob/main/channel-slack/fdbase-extension.json) | `slack` | Tier 1 Native (`slack_block_kit`) | `<= 32B` | [`fdbase/plugins`](https://github.com/fdbase/plugins) (`Apache-2.0`) |
| [`channel-telegram`](https://github.com/fdbase/plugins/blob/main/channel-telegram/fdbase-extension.json) | `telegram` | Tier 2 Inline (`telegram_inline_keyboard`) | `<= 32B` | [`fdbase/plugins`](https://github.com/fdbase/plugins) (`Apache-2.0`) |
| [`channel-dingtalk`](https://github.com/fdbase/plugins/blob/main/channel-dingtalk/fdbase-extension.json) | `dingtalk` | Tier 1 Native (`dingtalk_action_card`) | `<= 32B` | [`fdbase/plugins`](https://github.com/fdbase/plugins) (`Apache-2.0`) |
| [`channel-wechat-clawbot`](https://github.com/fdbase/plugins/blob/main/channel-wechat-clawbot/fdbase-extension.json) | `wechat_clawbot` | Tier 3 Degraded (`wechat_clawbot_1v1`: `/批准`/`/驳回` + HMAC PWA link) | `<= 32B` | [`fdbase/plugins`](https://github.com/fdbase/plugins) (Official 1v1 Only) |
| [`channel-discord`](https://github.com/fdbase/plugins/blob/main/channel-discord/fdbase-extension.json) | `discord` | Tier 1 Native (`discord_embed_components`: Embed + ActionRow Buttons) | `<= 32B` | [`fdbase/plugins`](https://github.com/fdbase/plugins) (`Apache-2.0`) |
| [`channel-whatsapp-cloud`](https://github.com/fdbase/plugins/blob/main/channel-whatsapp-cloud/fdbase-extension.json) | `whatsapp_cloud` | Tier 2 Inline (`whatsapp_interactive_buttons`: Interactive Reply Buttons) | `<= 32B` | [`fdbase/plugins`](https://github.com/fdbase/plugins) (Official Meta Graph API) |
| [`channel-teams`](https://github.com/fdbase/plugins/blob/main/channel-teams/fdbase-extension.json) | `teams` | Tier 1 Native (`teams_adaptive_card_1_5`: Bot Framework + Adaptive Card 1.5) | `<= 32B` | [`fdbase/plugins`](https://github.com/fdbase/plugins) (`Apache-2.0`) |

### Out-of-Process Reverse WebSocket Runtime (`fdbase/plugins`)

Current v1.0 JSON-RPC 2.0 methods over `GET /api/v1/ext/channels/{slug}/ws`:
- Plugin → Control Plane: `channel.register`, `channel.inbound`, `channel.ping`
- Control Plane → Plugin: `channel.outbound`, `channel.health`

Run via Docker Compose optional profile (`docker compose --profile channels up -d`) or build directly from [`github.com/fdbase/plugins`](https://github.com/fdbase/plugins):

```bash
# In github.com/fdbase/plugins checkout:
go run ./cmd/fdbase-channel-plugin \
  --server-url http://127.0.0.1:8080 \
  --token "$FDBASE_PLUGIN_TOKEN" \
  --adapter slack \
  --webhook-listen 127.0.0.1:8095

# Validate the 3 in-repo protocol conformance baselines in fdbase/fdbase:
cd plugins && CGO_ENABLED=0 go vet ./... && go test -race -count=1 ./...
```

---

## 3. Baseline & Official Declarative Industry Starter Packs (Tier A Declarative)

- In-repo L4 conformance baseline: [`packs/fitout-starter-acme`](packs/fitout-starter-acme/fdbase-extension.json)
- Official starter templates (migrated to [`github.com/fdbase/templates`](https://github.com/fdbase/templates)):
  - [`trade-quote-starter`](https://github.com/fdbase/templates/tree/main/templates/trade-quote-starter) — 外贸全链路报价与单证套件 (Trade Quote & Export Docs Starter)
  - [`sales-crm-starter`](https://github.com/fdbase/templates/tree/main/templates/sales-crm-starter) — SMB 销售线索与商机漏斗套件 (SMB Sales Leads & Pipeline CRM Starter)
  - [`ontology-trade-starter`](https://github.com/fdbase/templates/tree/main/templates/ontology-trade-starter) — 外贸本体驱动全链路套件 (Ontology Trade Starter)

These starter templates are 100% pure-declarative (zero binaries/scripts), use immutable `fld_*` field keys across all multi-dimensional table schemas and `tone.blocks/v1` Tone Blocks IR definitions, and pass static `SKILL.md` security scanning. Under the new constitution, declarative Packs serve as the canonical **Bundle** format.

---

## 4. Roadmap: Universal Plugin Protocol Evolution (`fdbase.ext/v1` → `v2`)

Building on the `channel-*` Reverse WebSocket benchmark, the open plugin protocol is evolving along four tracks (detailed in [docs/PLUGIN_ARCHITECTURE.md](../docs/PLUGIN_ARCHITECTURE.md) §5 & §7):

1. **Universal Out-of-Process Plugin Bus (Wave 3)**: Generalize the Reverse WS JSON-RPC 2.0 transport beyond `channel.*` to support `plugin.register`, `plugin.health`, `tool.invoke`, `resource.resolve`, `search.query`, and `event.deliver` (while staying backward-compatible with `channel.*`), enabling `source`, `operator`, `tool`, and `search` plugins to run cleanly as Tier C/D processes.
2. **Spatiotemporal Composability (Wave 1)**: Extend manifests with `provides` / `requires` / `optionalRequires` dependency graphs and host-managed `Scope` LIFO teardown so plugins mount/unmount cleanly with zero leaked routes, listeners, or tools.
3. **Decoupling Chunked RAG from the Open Protocol (Wave 1–2)**: Remove `SourceChunk` / `document_chunks` coupling from the `source` slot; knowledge plugins expose native resources/tools and emit CloudEvents, while optional downstream plugins (`ext-refinery-*`, `ext-rag-pgvector`) subscribe asynchronously.
4. **Declarative UI Slots (Wave 2)**: Allow first-party and third-party plugins to contribute navigation entries, Space panels/badges/preview tabs, `fdb://` drawers, tool renderers, and command palette actions via `GET /api/v1/extensions/ui-manifest`.
