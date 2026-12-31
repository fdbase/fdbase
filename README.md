<div align="center">

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./brand/fdbase-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./brand/fdbase-wordmark-light.svg">
    <img alt="FDBase" src="./brand/fdbase-wordmark-light.svg" height="56">
  </picture>
</a>

**Self-hosted, local-first AI knowledge & collaboration OS.**

<p>
  <strong>English</strong> &middot;
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://fdbase.com"><strong>Website</strong></a> &middot;
  <a href="https://box.fdbase.com"><strong>Live Demo</strong></a> &middot;
  <a href="https://learn.fdbase.com"><strong>Learn</strong></a> &middot;
  <a href="https://github.com/fdbase/fdbase/discussions"><strong>Discussions</strong></a> &middot;
  <a href="https://github.com/fdbase/fdbase/releases"><strong>Releases</strong></a>
</p>

<p>
  <a href="https://github.com/fdbase/fdbase/actions/workflows/ci.yml"><img src="https://github.com/fdbase/fdbase/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/fdbase/fdbase/releases"><img src="https://img.shields.io/github/v/release/fdbase/fdbase?label=release" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-FDBase%20OSL%20%2F%20Apache--2.0-111111" alt="License"></a>
  <a href="https://www.rust-lang.org"><img src="https://img.shields.io/badge/rust-edition%202024-111111" alt="Rust Edition 2024"></a>
</p>

<br />

<a href="https://box.fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://fdbase.com/screenshots/hub-ai-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="https://fdbase.com/screenshots/hub-ai-light.webp">
    <img alt="FDBase — Self-hosted, local-first AI knowledge & collaboration OS" src="https://fdbase.com/screenshots/hub-ai-light.webp" width="100%">
  </picture>
</a>

</div>

FDBase ships a single ~19 MiB static Rust binary (`fdbased`) with an embedded Web UI, **15 toggleable Core Plugins**, **20 built-in Agent Tools**, and **PostgreSQL 17** as its sole state store—zero Redis, message brokers, or external search clusters required.

---

## Highlights

- **Single Binary, Single Database**: One static Rust daemon (`fdbased --features embed-web`) serving the HTTP/SSE API and embedded React 19 UI against PostgreSQL 17 (with optional `pgvector` and automatic `tsvector` fallback).
- **Immutable Microkernel + Obsidian Plugin Model**:
  - **L1 Microkernel**: Auth (Argon2id, HS256 JWT, OIDC PKCE, Scoped PATs, Pairing Codes), RBAC, Spaces, AES-256-GCM Vault, SSRF-hardened `netsec`, LLM Gateway, HITL Approvals, Audit, Monotonic `?since=<rev>` SSE event bus, and Ed25519-signed atomic updater.
  - **15 Core Plugins** (toggleable per org/space with strict SQL table ownership isolation): `core.chat`, `core.kb`, `core.tables`, `core.calendar`, `core.meetings`, `core.projects`, `core.collab`, `core.refinery`, `core.rag`, `core.gitkb`, `core.workflows`, `core.ontology`, `core.connectors`, `core.channels`, `core.devstudio`.
  - **20 Built-in Agent Tools & Open Extensions**: Multi-step ReAct execution with `ToolScopeCeiling` and HITL approval gates for mutations, plus bidirectional MCP (client + `POST /api/v1/mcp` server), Wire v2 JSON-RPC 2.0 sidecars (`plugins/`), Wasmtime v36 sandboxes, and Space `SKILL.md` capsules.
- **OpenAPI 3.1 Multi-Client Core**: One authoritative contract (`docs/openapi.json` — 159 paths, 348 schemas) shared across Desktop, native SwiftUI iOS, native Jetpack Compose Android, and per-instance Web access.
- **Security by Construction**: Zero `unwrap`/`expect` in production Rust, poison-safe locks, nonce-fenced XML `PromptBuilder`, secret-redacting memory, non-root UID `10001` containers, fail-closed production secrets, and IMDS-blocking Helm `NetworkPolicy`.

---

## Product Positioning & Multi-Surface Division

FDBase runs **one unified Rust + PostgreSQL 17 engine** for both **Personal** and **Enterprise** modes, with each client surface focused on what its platform does best:

| Surface | Role | Capabilities & Scope |
| :--- | :--- | :--- |
| **Desktop** (`apps/desktop/`) | **Full-feature flagship & local compute hub** | Local-bundled Electron client (zero URL-wrapper feel); can spin up its own **Docker-free portable PostgreSQL 17 local instance** alongside connecting to **multiple remote instances** in one window; reuses local **Agent / CLI Harnesses**, heavy local compute, **offline speech-to-text**, system audio capture, and folder sync. |
| **Mobile** (`apps/ios/`, `apps/android/`) | **Pocket command & capture client** | Native SwiftUI & Jetpack Compose apps with **voice-to-text / audio recorder**, instant approvals, and multi-instance support—connects to **remote enterprise servers or your local desktop instance** (no local CLI harness needed). |
| **Web** (`apps/web/`, embedded in `fdbased`) | **Zero-install remote portal per instance** | Every running instance (cloud server or local desktop instance) ships a built-in browser portal sharing the same high-craft React 19 UI—covering full server workspace, admin, and public sharing within browser capabilities. |

---

## Monorepo Layout

FDBase is organized as a unified 6-in-1 monorepo:

```text
fdbase/
├── server/          # Pure-Rust 4-layer microkernel, 15 Core Plugins, PG17 migrations,
│                    # and binaries (fdbased, fdbase-cli, fdbase-updater-bin, fdbase-conformance)
├── plugins/         # Pure-Rust fdbase-plugin-sdk + 7 curated community plugins,
│                    # templates, themes, and TUF-Lite signed registry
├── apps/
│   ├── web/         # Embedded React 19 + @base-ui/react + pure CSS workspace UI
│   ├── desktop/     # Electron desktop shell + Rust edge-core local sidecar
│   ├── ios/         # Pure-native Swift 6 + SwiftUI iOS client
│   └── android/     # Pure-native Kotlin 2 + Jetpack Compose Android client
├── site/            # Product website and Cloudflare R2 release distribution worker
├── deploy/          # 8 production topologies (Docker Compose, HA+Caddy, Personal, Workspace,
│                    # 1Panel, CasaOS, systemd, Helm, OEM cloud-init), Homebrew, install.sh
├── docs/            # OpenAPI 3.1 SSOT, shared mobile contracts, Tone UI design specs
└── tools/           # Deterministic lints, diff-scoped test runner, eval harnesses, release tools
```

---

## Quick Start

### 1. Local Development

**Prerequisites**: Rust (edition 2024), Node.js 22+, `pnpm`, and Docker (for local PostgreSQL 17).

```bash
# Clone and enable local Git hooks (once per clone)
git clone https://github.com/fdbase/fdbase.git
cd fdbase
make hooks

# 1. Start local PostgreSQL 17 (127.0.0.1:5436)
make dev-db

# 2. Run the Rust API server (terminal 1)
make dev-server

# 3. Run the Vite frontend dev server (terminal 2)
make dev-web
```

### 2. Docker Compose (Production)

Production manifests fail closed—both `POSTGRES_PASSWORD` and `FDBASE_PUBLIC_URL` must be provided explicitly:

```bash
POSTGRES_PASSWORD="$(openssl rand -hex 32)" \
FDBASE_PUBLIC_URL="https://fdbase.example.com" \
docker compose -f deploy/docker-compose.yml up -d
```

For 2-node high availability behind Caddy, append `--profile ha`. Additional topologies live under `deploy/{personal,workspace,1panel,casaos,systemd,helm,oem}/`.

### 3. Bare-Metal Installer (`deploy/install.sh`)

Atomic, SHA-256 verified installation and non-disruptive upgrade:

```bash
curl -fsSL https://releases.fdbase.com/install.sh | bash
```

Or run directly from a local checkout:

```bash
./deploy/install.sh --version 1.0.0
```

---

## Verification & Build

```bash
# Diff-scoped fast gate during active development
make smart-fast

# Full core gate: repo-lint + server fmt/clippy/test + apps/web typecheck/lint/build
make fast

# Build production Web bundle and embed into release Rust binaries (fdbased, fdbase-cli, fdbase-updater-bin)
make build-all
```

Additional workspace verification targets:

```bash
make lint-repo      # Deterministic repository lint (tools/repo-lint.mjs)
make lint-arch      # SQL table ownership, expand-only migrations, file-size ratchet
make test-tools     # Node & Python unit tests for repository tooling
make test-plugins   # plugins/ Rust workspace fmt, clippy, and unit tests
make test-desktop   # apps/desktop/ fast verification suite
make test-ios       # apps/ios/ fast verification suite
make test-android   # apps/android/ fast verification suite
make test-site      # site/ fast verification suite
```

---

## Contributing & Governance

Read the repository guides before opening a pull request:

- [`AGENTS.md`](AGENTS.md) — Monorepo folder routing, Obsidian plugin architecture, engineering rules, and quality gates
- [`REVIEW.md`](REVIEW.md) — Code review constitution (`P1` / `P2` / `Nit`) and reverse-verification rubric
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — Local setup, coding standards, Conventional Commits, and OpenAPI sync workflow
- [`SECURITY.md`](SECURITY.md) — Security boundaries and private vulnerability disclosure policy
- [`ROADMAP.md`](ROADMAP.md) — Architectural SSOT and milestone history
- [`CHANGELOG.md`](CHANGELOG.md) — Release history

---

## License

FDBase uses a clean, developer-friendly layered license model owned by **Ningbo Xinghe Chuangzhi Technology Co., Ltd. (宁波星核创智科技有限公司)**:

- **Core & Clients (`server/`, `apps/{web,desktop,ios,android}/`)**: **FDBase Open Source License** ([`LICENSE`](LICENSE)) — Apache License 2.0 with only 2 anti-free-rider commercial guardrails (single-tenant & vertical ISV delivery permanently free; **zero front-end `Powered by` watermark**, only quiet attribution in About / `NOTICE`; commercial license required only for multi-tenant SaaS, general-purpose platform repackaging, mass hardware OEM pre-installation, or removing About/`NOTICE` attribution). See [`COMMERCIAL_LICENSE.md`](COMMERCIAL_LICENSE.md) and [`TRADEMARK.md`](TRADEMARK.md).
- **SDK, Contracts & Plugin Ecosystem (`server/crates/fdbase-proto/`, `plugins/`, `docs/openapi.json`, `.fdbpkg` spec)**: **Pure Apache License 2.0** (zero additional conditions, zero copyleft/contagion).
- **Website (`site/`)**: All Rights Reserved (see [`site/LICENSE`](site/LICENSE)).
- **Contributions**: Pull requests submitted to official repositories are covered by [`CLA.md`](CLA.md). See [`NOTICE`](NOTICE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for copyright and attribution details.
