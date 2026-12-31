# Changelog

All notable changes to `fdbase` are documented in this file.
Versioning follows Semantic Versioning (`SemVer 2.0.0`), with `Cargo.toml` (`[workspace.package]`) and `web/package.json` locked as the single source of truth via `tools/bump-version.mjs`.

## [1.0.0] — 2026-12-31

### Architecture & Platform
- Unified 6-in-1 pure-Rust monorepo consolidating `server/`, `plugins/`, `apps/{web,desktop,ios,android}/`, `site/`, `deploy/`, `docs/`, and `tools/`, with monochrome S1 brand identity and the unified FDBase Open Source License stack.
- Pure-Rust 4-layer microkernel (`fdbase-proto` -> `fdbase-platform` -> `fdbase-core` / `fdbase-ext` / `fdbase-updater` -> 15 toggleable Obsidian-style Core Plugins -> `fdbase-server`), with single PostgreSQL 17 SSOT and embedded `web/dist` asset support (`--features embed-web`).
- Strict L3 SQL ownership isolation (`sql-ownership-lint`), idempotent expand-and-contract migrations (`migrate-lint`), poison-safe locking (`LockExt::locked()`), and `<= 900` production line ratchet (`file-size-ratchet`).
- OpenAPI 3.1 contract SSOT (`docs/openapi.json`, 159 paths, 348 schemas) verified offline by `arch_boundary` and `fdbase-conformance openapi`.

### Security, Identity & Extensions
- Argon2id + HS256 JWT sessions, OIDC PKCE over SSRF-hardened `netsec`, SHA-256 scoped personal API tokens, single-use SHA-256 pairing codes & web tickets (120s TTL), and read-only `share_links`.
- Structured XML `PromptBuilder` with per-turn random `Nonce` boundaries and secret-redacting transactional memory (`fdbase-platform::memory`).
- Bidirectional MCP (3-failure 1h circuit breaker), Space `SKILL.md` scanner, Wire v2 JSON-RPC 2.0 external sidecar protocol (7 curated pure-Rust plugins in `fdbase/plugins`), and RFC 7396 `fitout` + `overlay` L5 customization preservation.
- Ed25519 signed updater (`fdbase-updater`) with detached `.sig` pre-parse verification, anti-rollback `seq`, pre-upgrade `0600` `pg_dump`, and atomic binary swap with `/healthz` rollback.

### Multi-Client & Production Deployment
- Multi-client handshake (`GET /api/v1/capabilities`, `GET /api/v1/shell/bootstrap`), monotonic `?since=<rev>` SSE event bus, POST-SSE streaming chat, and authenticated compute-node heartbeat + WebSocket bridge (`/api/v1/compute-nodes/{slug}/ws`).
- 7 golden mobile contract files under `docs/contracts/mobile/`, iOS native controls allowlist (`docs/design/native-controls-allowlist.md`), and zero-drift palette parity gate (`tools/palette-parity-test.mjs`).
- 8 production deployment topologies under `deploy/` (Docker Compose, HA + Caddy, Personal, Workspace + RustFS, 1Panel, CasaOS, systemd, Helm with IMDS NetworkPolicy, OEM cloud-init), Homebrew formula, and atomic `deploy/install.sh`.

## [0.9.0] — 2026-12-31
- Completed multi-client compatibility cutover (Desktop, iOS, Android), 8-mode production deployment manifests, `deploy/install.sh`, and `e2e_v0_9` verification lock.

## [0.8.0] — 2026-12-31
- Completed durable Workflows, Enterprise Ontology (OSP/PSP), Connectors/Channels/DevStudio, Fitout/Overlay RFC 7396, `fdbase-conformance`, 7 pure-Rust plugins, and 4 commercial Fit-Outs.

## [0.6.0] — 2026-12-31
- Completed Core Workbench Plugins: Calendar, Meetings, Projects, Collab, Refinery, Hybrid RAG (`pgvector` optional fallback), and GitKB bidirectional sync.

## [0.4.0] — 2026-12-31
- Completed zero-debt frontend/backend refactor (zero ESLint allowlists, thin `domain/repo/service`), `fdbase-cli` DR (`backup`/`restore`/`migrate`/`ops doctor`), and 15-minute mixed SSE soak verification.

## [0.3.0] — 2026-12-31
- Completed PG17 job queue (`SKIP LOCKED`), signed Webhooks, OIDC PKCE, Wire v2, bidirectional MCP, `SKILL.md` capsules, and Ed25519 updater.

## [0.2.0] — 2026-12-31
- Completed Core Plugin toggles, `ToolScopeCeiling`, monotonic `rev` event bus, nonce-fenced `PromptBuilder`, and multi-step ReAct with HITL persistence.

## [0.1.1] — 2026-12-31
- Completed engineering toolchain, ESLint ratchets, poison-safe locks, CORS/CSP middleware, and SSRF-hardened `netsec`.
