<div align="center">

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/fdbase-wordmark-en-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="brand/fdbase-wordmark-en-light.svg">
    <img alt="FDBase" src="brand/fdbase-wordmark-en-light.svg" height="60">
  </picture>
</a>

<h3>The 100% Open-Source Open-Protocol Enterprise AI Foundation &amp; Self-Hosted Workspace</h3>

<p>
  <strong>Open Protocol &times; Ultra-Thin Immutable Security Microkernel &times; Everything as a Plugin</strong>
  <br />
  File Vault &middot; AI Multi-Dimensional Base &middot; Full-Power Native AI Agents &middot; AI Meetings &middot; HITL Governance &mdash; official suites built on the same unprivileged protocol as third-party plugins
  <br />
  100% Apache-2.0 licensed, free bilingual white-labeling, Docker-decoupled single Go binary + standard PostgreSQL 17, runs in 512&nbsp;MB RAM.
</p>

<p>
  <a href="https://fdbase.com"><strong>Website</strong></a> &middot;
  <a href="https://box.fdbase.com"><strong>Live Workspace</strong></a> &middot;
  <a href="https://learn.fdbase.com"><strong>FDE Courses</strong></a> &middot;
  <a href="docs/ARCHITECTURE.md"><strong>Architecture</strong></a> &middot;
  <a href="docs/PLUGIN_ARCHITECTURE.md"><strong>Plugin Constitution</strong></a> &middot;
  <a href="plugins/README.md"><strong>Plugins</strong></a> &middot;
  <a href="docs/README.md"><strong>Docs</strong></a> &middot;
  <a href="docs/openapi.json"><strong>OpenAPI 3.1</strong></a> &middot;
  <a href="README.zh-CN.md"><strong>简体中文</strong></a>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-006fca?style=flat-square" alt="Apache-2.0 License"></a>
  <a href="https://github.com/realchendahuang/fdbase/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/realchendahuang/fdbase/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status"></a>
  <a href="https://github.com/realchendahuang/fdbase/stargazers"><img src="https://img.shields.io/github/stars/realchendahuang/fdbase?style=flat-square&color=006fca" alt="GitHub Stars"></a>
  <a href="https://github.com/realchendahuang/fdbase/network/members"><img src="https://img.shields.io/github/forks/realchendahuang/fdbase?style=flat-square" alt="GitHub Forks"></a>
  <a href="https://github.com/realchendahuang/fdbase/issues"><img src="https://img.shields.io/github/issues/realchendahuang/fdbase?style=flat-square" alt="GitHub Issues"></a>
  <a href="https://github.com/realchendahuang/fdbase/commits/main"><img src="https://img.shields.io/github/last-commit/realchendahuang/fdbase?style=flat-square" alt="Last Commit"></a>
</p>

<p>
  <img src="https://img.shields.io/badge/Go-1.26+-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.26+">
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black" alt="React 19">
  <img src="https://img.shields.io/badge/PostgreSQL-17-4169E1?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL 17">
  <img src="https://img.shields.io/badge/OpenAPI-3.1%20(280%20paths)-6BA539?style=flat-square&logo=openapiinitiative&logoColor=white" alt="OpenAPI 3.1">
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP-09090b?style=flat-square" alt="Streamable HTTP MCP">
  <img src="https://img.shields.io/badge/White--Label-100%25%20Free-006fca?style=flat-square" alt="100% Free White-Label">
</p>

<br />

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/public/screenshots/hub-ai-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="site/public/screenshots/hub-ai-light.webp">
    <img alt="FDBase AI Workspace — Native AI Agents with Live Tables, Mermaid Diagrams & Source Citations" src="site/public/screenshots/hub-ai-light.webp" width="100%">
  </picture>
</a>

<p><em>FDBase automatically adapts to Light &amp; Dark themes — pictured above: Native AI Agents querying space files, business tables, and meeting notes with inline Mermaid diagrams and source citations.</em></p>

</div>

---

## What is FDBase?

**FDBase** is an open-source, self-hosted enterprise AI workspace and Supabase-like open-protocol AI foundation built for teams that want full ownership of their data, models, and workflows.

Instead of stitching together a separate cloud drive, Airtable/Feishu Base clone, AI chat wrapper, meeting recorder, approval queue, and workflow runner, FDBase is architected around **Open Protocol × Ultra-Thin Immutable Security Microkernel × Everything as a Plugin** (see the [Open Foundation & Plugin Architecture Constitution](docs/PLUGIN_ARCHITECTURE.md)), unifying enterprise data sovereignty, AI agent execution, and extensibility on a **single Go 1.26+ security microkernel** and **standard PostgreSQL 17**:

- **Inspired by DeepSeek Harness (`dsh`) / Cordis spatiotemporal composability — everything as a plugin**: All business capabilities (file vault, Git repos, multi-dimensional tables, AI meetings, conversations, projects, workflows, channels, and vertical packs) are designed as **unprivileged first-party plugins** on the exact same open protocol (`fdbase.ext/v1`, `fdb://` URIs, CloudEvents, and UI slots) as third-party plugins — supporting declarative dependency graphs (`provides`/`requires`), `Scope`-managed automatic teardown/unwind, and declarative `Profile`/`Bundle` composition.
- **Unbypassable enterprise multi-tenant security microkernel**: Unlike single-user developer harnesses, FDBase locks Auth/RBAC/Space ACL, zero-exposure secret custody (`0600 .master.key`), dual-UID process isolation (`10001` / `10002`), the LLM gateway & usage ledger, and zero-memory persistent HITL approval gates (CLI exit code `10`) inside an ultra-thin immutable kernel that no plugin can override or bypass.
- **"Native Storage + Native Agent Tools" — moving beyond "chunk everything into a vector DB"**: Files, Git repos, strongly typed tables, timestamped transcripts, session ledgers, project memories, and collaboration graphs each stay in their native structure and expose precise native Agent Tools. **Chunked vector RAG (`document_chunks` / `pgvector`) and Document Refinery (OCR/layout) are optional downstream event-subscribing plugins** — the kernel runs 100% cleanly on standard PostgreSQL 17 without them.
- **Zero enterprise paywall & Docker-decoupled by design**: 100% Apache-2.0 with built-in zero-FOUC bilingual [`brand.json`](brand/brand.json) white-labeling, static Go binaries (`CGO_ENABLED=0`), lightweight React 19 UI (main bundle gzip `~101 KB`, CI gate `≤ 200 KB`), and Rust `edge/` sidecars. Deploy identically via Docker Compose, Linux `systemd` + Pigsty, Kubernetes Helm, or OEM Cloud-init appliances, with zero embedded PostgreSQL in Desktop.

---

## Key Capabilities

The capabilities below ship out of the box as the official flagship workspace suite and are being converged into unprivileged first-party plugin families under the [Architecture Constitution](docs/PLUGIN_ARCHITECTURE.md):

| Pillar | What You Get Out of the Box |
| :--- | :--- |
| **Native AI Agents** | Direct access to authorized spaces, tables, and meetings; renders rich Markdown tables, Mermaid diagrams, tool timelines, multi-agent rooms, and clickable `fdb://` source anchors. |
| **AI Multi-Dimensional Base** | 14 strongly typed field types (multi-currency, progress, lookups, relations, formulas), `⌘C`/`⌘V` batch paste, Grid + Kanban + Form views, live footer rollups, and PDF/spreadsheet extraction with staging diff review. |
| **AI Meeting Center** | Audio-transcript waveform sync, silence skipping, speaker diarization & renaming, timestamped citations, and 5 structured summary templates. |
| **Human-in-the-Loop Approvals** | High-risk agent actions and workflow mutations pause persistently on disk, ranked by risk level with structured before/after diffs, keyboard triage (`J`/`K`/`A`/`R`), and audit timelines. |
| **Visual Workflows** | Event-driven automation canvas combining domain events (`CloudEvents`), schedules, webhooks, conditional branching, multi-country holiday calendars, AI nodes, and dry-run simulation. |
| **Spaces & White-Box Memory** | Transparent host VFS with symlink-escape protection, project context packs, human-curated `.fdbase/MEMORY.md` proposals, and Git/Cloud Drive connectors. |
| **DevStudio, CLI & MCP** | Built-in Streamable HTTP MCP server & interactive OpenAPI 3.1 playground (`280 paths` / `347 operations`), pure-HTTP zero-DB `fdbase` CLI, API keys, webhooks, and declarative `SQPKG` industry packs. |
| **Control Plane & Governance** | Multi-provider LLM gateway (global + domestic presets), executive token/ROI cockpit, dual-DSN PG17 `LISTEN/NOTIFY` multi-node HA, RBAC, and zero-FOUC white-labeling. |

---

## Screenshots

### Core Workspace

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="site/public/screenshots/hub-ai-dark.webp">
        <source media="(prefers-color-scheme: light)" srcset="site/public/screenshots/hub-ai-light.webp">
        <img alt="Native AI Agents" src="site/public/screenshots/hub-ai-light.webp" width="100%">
      </picture>
      <p align="center"><strong>AI Agents Workspace (Light &amp; Dark)</strong><br /><sub>Queries files, tables, and meetings with live Mermaid charts &amp; source anchors.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="AI Multi-Dimensional Tables Grid" src="site/public/screenshots/tables-grid-light.webp" width="100%">
      <p align="center"><strong>AI Business Tables — Grid View</strong><br /><sub>14 typed fields, batch paste, live rollups, and AI document extraction staging.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="site/public/screenshots/meetings-sync-dark.webp">
        <source media="(prefers-color-scheme: light)" srcset="site/public/screenshots/meetings-sync-light.webp">
        <img alt="AI Meeting Center" src="site/public/screenshots/meetings-sync-light.webp" width="100%">
      </picture>
      <p align="center"><strong>AI Meeting Center (Light &amp; Dark)</strong><br /><sub>Waveform-synced transcripts, speaker stats, silence skip, and 5 summary templates.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="Human-in-the-Loop Approvals Workbench" src="site/public/screenshots/approvals-workbench-light.webp" width="100%">
      <p align="center"><strong>Human-in-the-Loop Approvals</strong><br /><sub>Risk-ranked sign-off queue with before/after diffs and payload inspection.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img alt="Visual Workflow Canvas" src="site/public/screenshots/workflows-canvas-light.webp" width="100%">
      <p align="center"><strong>Visual Workflow Automation</strong><br /><sub>Chain domain events, KB search, branching, HITL gates, and one-click dry-run.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="Tables Kanban Board" src="site/public/screenshots/tables-kanban-light.webp" width="100%">
      <p align="center"><strong>Multi-View Kanban Board</strong><br /><sub>Shared underlying schema with per-stage counts and monetary rollups.</sub></p>
    </td>
  </tr>
</table>

### Governance, Developer Ecosystem & Mobile PWA

<table>
  <tr>
    <td width="50%" valign="top">
      <img alt="DevStudio MCP and OpenAPI Playground" src="site/public/screenshots/devstudio-mcp-light.webp" width="100%">
      <p align="center"><strong>DevStudio — MCP &amp; OpenAPI Playground</strong><br /><sub>Test live MCP tools &amp; REST endpoints with copyable cURL, TS, Python, Go, and <code>mcp.json</code>.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="Executive Cockpit Dashboard" src="site/public/screenshots/dashboard-exec-light.webp" width="100%">
      <p align="center"><strong>Executive Cockpit</strong><br /><sub>Track token spend, cache savings, local-model offload, and approval turnaround.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img alt="Project Spaces and White-Box Memory" src="site/public/screenshots/projects-space-light.webp" width="100%">
      <p align="center"><strong>Project Spaces</strong><br /><sub>Bundles files, tables, milestones, and human-approved white-box memory per project.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="System Control Plane and White-Label Settings" src="site/public/screenshots/settings-control-plane-light.webp" width="100%">
      <p align="center"><strong>Control Plane &amp; Free White-Label</strong><br /><sub>Health telemetry, LLM gateway routing, ASR checks, RBAC, and brand customization.</sub></p>
    </td>
  </tr>
</table>

<details>
  <summary><strong>Preview Mobile-First PWA (390px Touch Interface)</strong></summary>
  <br />
  <div align="center">
    <img alt="FDBase Mobile-First PWA" src="site/public/screenshots/mobile-showcase-390.webp" width="320">
    <p><sub>Review synced meeting audio, capture photos/voice notes, and clear urgent HITL approvals from your phone — zero app-store install required.</sub></p>
  </div>
</details>

---

## Quick Start

### Option 1: Docker Compose (Fastest — 1 Minute)

```bash
git clone https://github.com/realchendahuang/fdbase.git
cd fdbase
cp .env.example .env
make docker-up
```

Open **`http://localhost:8080`**. On first launch, FDBase opens `/setup` with a **Zero-API-Key interactive sandbox** and one-click presets for global and domestic LLM providers.
Interactive API docs are available at `http://localhost:8080/docs` and `/openapi.json`.

### Option 2: Native Local Development

**Prerequisites:** Go `1.26+`, Node.js `22 LTS`, pnpm `12+`, Docker (PostgreSQL 17 only).

```bash
# 1. Start PostgreSQL 17 (v0.3.0 default image includes pgvector while decoupling to an optional plugin; bound to 127.0.0.1:5435)
make env-up

# 2. Install frontend dependencies
pnpm --dir web install

# 3. Start the Go control plane (:8080, auto-runs migrations)
make dev-server

# 4. Start the Vite dev server (:5173, proxies /api and /docs to :8080)
make dev-web
```

### Option 3: Connect via CLI or Streamable HTTP MCP

```bash
# Pure-HTTP, zero-DB static CLI (auto-spills payloads >12 KB, exit code 10 on HITL pause)
fdbase auth login --server https://box.fdbase.com
fdbase table query --space ops --table orders --limit 20

# Native Streamable HTTP MCP Endpoint (works with Claude Desktop, Cursor, Windsurf, etc.)
# https://box.fdbase.com/api/v1/mcp
```

---

## Production Delivery Modes, Desktop & Edge

FDBase never locks you into Docker and **never embeds PostgreSQL inside Electron**. Every server deployment mode runs the exact same static Go core, paired with a hardened Electron shell and Rust edge daemons:

| Delivery Mode | Target Scenario | Entry Point |
| :--- | :--- | :--- |
| **Docker Compose & App Stores** | Single-node servers, NAS, homelabs, 1Panel / CasaOS, optional `refinery`, `observability`, and 2-node `ha` profiles | [`deploy/compose/docker-compose.prod.yml`](deploy/compose/docker-compose.prod.yml) · [`1panel`](deploy/stores/1panel/) · [`casaos`](deploy/stores/casaos/) |
| **Linux `systemd` + Pigsty PG17** | Bare-metal / VM production with dual-UID isolation (`10001`/`10002`) & external HA PostgreSQL | [`deploy/systemd/install.sh`](deploy/systemd/install.sh) · [`fdbased.service`](deploy/systemd/fdbased.service) |
| **Kubernetes Helm Chart** | Stateless horizontal autoscaling (HPA), Ingress, and external HA PostgreSQL dual-DSN | [`deploy/helm/fdbase/`](deploy/helm/fdbase/) |
| **OEM Appliance (ISO / Cloud-init)** | Hardware vendors shipping pre-installed Debian 12 / Ubuntu 24.04 appliances with per-device `.master.key` & custom `brand.json` | [`deploy/oem/README.md`](deploy/oem/README.md) |
| **FDBase Desktop (Electron)** | Ultra-thin anti-RCE multi-server shell (`contextIsolation` + `sandbox` + OS keychain, zero embedded PG17) paired with Rust `fdbase-edge` | [`desktop/README.md`](desktop/README.md) |
| **FDBase Edge / Node (Rust)** | 4-protocol local Agent Harness (`pi_rpc` / `codex_app_server` / `claude_byok` / `acp_stdio`), dual-track audio & headless compute node `fdbase-node` | [`edge/Cargo.toml`](edge/Cargo.toml) |

---

## Architecture: Open Protocol × Ultra-Thin Security Microkernel × Everything as a Plugin

See the full **[Open Foundation & Plugin Architecture Constitution (`docs/PLUGIN_ARCHITECTURE.md`)](docs/PLUGIN_ARCHITECTURE.md)** for architectural first principles, security microkernel boundaries, Cordis/DSH adaptation details, and the Wave 0–3 roadmap.

```mermaid
flowchart TB
    subgraph Surfaces["L3 · Unified Open Consumption Surfaces"]
        Web["Web OS & Mobile-First PWA<br/>(React 19 · Tone UI · UI Shell Slot Protocol · Zero-FOUC Brand)"]
        DesktopEdge["FDBase Desktop + Rust Edge<br/>(Hardened Electron Shell · fdbase-edge / fdbase-node · 4-Protocol Local Harness)"]
        CLIMCP["fdbase CLI & External MCP Clients<br/>(Pure HTTP · Streamable HTTP MCP · OpenAPI 3.1)"]
    end

    subgraph Plugins["L2 · 5 Pluggable Plugin Families (First-Party & Third-Party on Equal Protocol)"]
        Knowledge["1. Knowledge & Asset Plugins (Native Storage + Native Tools)<br/>vfs · git · tables · meetings · chat · projects · collab"]
        OptIndex["2. Optional Downstream Refinery & Indexing Plugins (Async CloudEvents · Zero Kernel Lock-In)<br/>ext-refinery (PDF/OCR) · ext-rag-pgvector (Chunked Vector Semantic Search)"]
        Ecosystem["3-5. Harness / Channel / Workflow & App Plugins<br/>Agent Harness · Feishu/WeCom/Email + 7 Official Sidecars · Workflows · SQPKG · L1/L2 Apps"]
        Knowledge -.->|"One-way async events<br/>(resource.upserted)"| OptIndex
    end

    subgraph Kernel["L1 · Ultra-Thin Immutable Security Microkernel (5 Primitives · Never Bypassable)"]
        CorePrimitives["1. Trust & Isolation (Auth/RBAC/Space ACL · 0600 .master.key · Brand · Dual-UID 10001/10002)<br/>2. Unified Addressing fdb://&lt;space&gt;/&lt;provider&gt;/&lt;kind&gt;/&lt;id&gt; &nbsp;|&nbsp; 3. Cordis-Style Plugin Container (provides/requires + Scope Unwind)<br/>4. Immutable Domain Event Bus (CloudEvents v1.0) &nbsp;|&nbsp; 5. LLM Gateway + Tool/MCP Dispatch + Zero-Memory HITL Approvals"]
    end

    subgraph Data["L0 · Standard Data Plane (Zero Hard pgvector Dependency)"]
        PG["Standard PostgreSQL 17 (Dual DSN · LISTEN/NOTIFY HA Bus)<br/>pgvector loaded only when optional RAG plugin is enabled · 4-Tier PG Isolation"]
    end

    Surfaces -->|"HTTPS / OpenAPI 3.1 / Leader-Tab SSE"| Kernel
    Plugins <-->|"Open Protocol fdbase.ext/v1 · 4 Runtime Tiers (declarative / in_process / sidecar / container)"| Kernel
    Kernel -->|"Dual DSN"| PG
```

### Polymorphic Knowledge: "Native Storage + Native Tools" vs Optional Chunked RAG

FDBase rejects forcing every business object into a monolithic `document_chunks` vector table. Each knowledge asset stays in its natural storage format and exposes precise native Agent Tools:

| Knowledge Asset | Native Storage | Native Retrieval & Agent Tools |
| :--- | :--- | :--- |
| **File Vault (VFS)** | Transparent host directory tree + versions & metadata | Filename / `ripgrep` / `read` / `ls` / `grep` / `glob` / `edit` |
| **Git Repositories** | Git Bare / Worktree mirrors | `git_log` / `blame` / `diff` / `rg` / `read` |
| **AI Multi-Dimensional Tables** | Strongly typed PG17 tables / JSONB / views | `table_schema` / `query` / `agg` / `mutate` |
| **AI Meeting Center** | Audio objects + timestamped speaker transcripts | `transcript_query` / `seek` / audio playback anchor |
| **Conversation Trajectories** | Append-only session event ledger | `session_search` / `replay` |
| **Projects & White-Box Memory** | Project entities + human-curated `.fdbase/MEMORY.md` | `project_pack` / `memory_propose` |
| **Collaboration Graph** | `fdb://` backlinks & anchored comment threads | `backlinks_graph` / `comment_thread` |

- **Chunked Vector RAG & Document Refinery are optional downstream event-subscribing plugins**: `ext-refinery` (PDF/scan/Office OCR & layout extraction) and `ext-rag-pgvector` (chunking + embeddings + `pgvector` semantic search) subscribe asynchronously to standard domain change events. **When uninstalled or disabled, the microkernel requires only standard PostgreSQL 17, and all native retrieval and tools work 100%.**

> [!NOTE]
> **Current `v0.3.0` Shipping Baseline vs Target Architecture Constitution (Honest Status)**
> - **Current `v0.3.0` reality**: The default Docker image and startup preflight still include PostgreSQL 17 `pgvector` and the built-in `document_chunks` pipeline; `tables`, `kb` Refinery, and 3 built-in channels (Feishu / WeCom / Email) currently reside in `internal/core/`, 8 official modules reside in `internal/modules/` wired statically in `cmd/fdbased`, and `web/` still renders built-in views statically. Meanwhile, `fdb://` URIs, CloudEvents, 8 Go AST dependency rules, 7 out-of-process channel sidecars, 2 `SQPKG` packs, `fdbase-conformance`, the hardened Electron shell, and Rust `edge/` are all live and verified in `v0.3.0`.
> - **Wave 0 → Wave 3 evolution**: Following [`docs/PLUGIN_ARCHITECTURE.md`](docs/PLUGIN_ARCHITECTURE.md), we are decoupling `pgvector` and `document_chunks` out of the microkernel, introducing Cordis-style `provides/requires` dependency graphs and `Scope` auto-unwind, converging all official suites onto the unprivileged first-party plugin registry, and migrating `web/` to `ui-manifest`-driven dynamic UI slots.

### Open Extension Standard & Conformance

FDBase prevents open-source white-label fragmentation through its open extension protocol (**`fdbase.ext/v1`** across 4 runtime tiers: `declarative` / `in_process` / `sidecar` / `container`) and an automated conformance CLI (`fdbase-conformance`):

- **7 Official Tier-C Sidecar Channel Plugins** ([`plugins/README.md`](plugins/README.md)): Slack, Telegram, DingTalk, WeChat ClawBot (1v1 compliant), Discord, WhatsApp Business Cloud, and Microsoft Teams — zero-internal-dep Reverse WebSocket JSON-RPC 2.0 reference implementations for out-of-process plugins.
- **3 Currently Built-in Channels**: Feishu/Lark (`larkws`), WeCom (`openws`), and Enterprise Email (IMAP/SMTP + Gmail/M365 XOAUTH2), scheduled under the constitution to converge onto the same first-party channel plugin protocol.
- **2 Official Declarative `SQPKG` Industry Packs**: `trade-quote-starter` and `sales-crm-starter` — zero executable binaries, with static `SKILL.md` prompt-injection scanning.
- **Automated Certification**: Every official plugin and pack passes `fdbase-conformance manifest` (**9/9 Gold**), and host deployments can be verified via `fdbase-conformance host`.

<p align="center">
  <a href="brand/BRAND_GUIDELINES.md">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="brand/badge-fdbase-compatible-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="brand/badge-fdbase-compatible-light.svg">
      <img alt="FDBase Compatible" src="brand/badge-fdbase-compatible-light.svg" height="36">
    </picture>
  </a>
  &nbsp;&nbsp;
  <a href="plugins/README.md">
    <img alt="Works with FDBase — Gold" src="brand/badge-works-with-fdbase-gold.svg" height="36">
  </a>
</p>

---

## Engineering Highlights

| Metric / Component | Verified State (`v0.3.0`) | Source of Truth |
| :--- | :--- | :--- |
| **Go Binaries (5 Static Artifacts)** | `fdbased`, `fdbase` CLI, `fdbase-conformance`, `fdbase-updater`, `fdbase-channel-plugin` | [`server/cmd/`](server/cmd/) · [`plugins/cmd/`](plugins/cmd/) |
| **Rust Edge & Compute Workspace** | `edge-core`, `edge-audio`, `fdbase-edge` (desktop sidecar), `fdbase-node` (headless compute node) | [`edge/Cargo.toml`](edge/Cargo.toml) |
| **HTTP & OpenAPI Contract** | OpenAPI `3.1.0` — **280 paths / 347 operations** (auto-exported from Huma v2 + Chi) | [`docs/openapi.json`](docs/openapi.json) |
| **Architectural Boundaries** | **8 Go AST unidirectional dependency rules** enforced in CI (zero cross-module imports) | [`server/internal/arch_boundary_test.go`](server/internal/arch_boundary_test.go) |
| **Frontend Performance Budget** | React 19 + `@base-ui/react` + Tailwind CSS v4 · main bundle gzip **~101 KB** (CI gate `≤ 200 KB`) | [`web/`](web/) |
| **Security & Isolation** | Non-root UID `10001` (`fdbased`) + lowered UID `10002` (`fdbase-agent`), `cap_drop: [ALL]`, `0600 .master.key` | [`Dockerfile`](Dockerfile) · [`AGENTS.md`](AGENTS.md) |
| **Multi-Node HA** | PG17 `LISTEN/NOTIFY` low-frequency control bus (`≤ 8 KB`) + HMAC node auth + owner-node SSE proxying | [`server/internal/platform/ha/`](server/internal/platform/ha/) |

---

## Repository Structure & Documentation

<details>
  <summary><strong>Expand Full Repository Map</strong></summary>

```text
fdbase/
├── server/                 # Go 1.26+ security microkernel, CLI, updater, conformance tool & public extsdk
│   ├── cmd/                # fdbased, fdbase, fdbase-conformance, fdbase-updater
│   ├── pkg/extsdk/         # Zero-internal-dep Go SDK (Manifest, fdb://, CloudEvents, Card IR)
│   └── internal/           # platform/, ext/, core/, modules/, compose/, api/, server/, storage/
├── web/                    # React 19 + Tone UI (@base-ui/react + Tailwind v4) Web OS & PWA
├── desktop/                # Ultra-thin hardened Electron multi-server shell (zero embedded PG17)
├── edge/                   # Rust edge sidecar & compute workspace (edge-core, edge-audio, fdbase-edge, fdbase-node)
├── plugins/                # 7 official Tier-C channel sidecars + 2 Tier-A declarative SQPKG packs
├── deploy/                 # Production Compose, 1Panel/CasaOS stores, systemd+Pigsty, Helm, OEM Cloud-init
├── brand/                  # Official SVG wordmarks, icons, certification badges & brand.json template
├── site/                   # Official landing site source (https://fdbase.com)
└── docs/                   # PLUGIN_ARCHITECTURE.md, DEV_AND_RELEASE.md, UPDATE_AND_RELEASE_ARCHITECTURE.md & openapi.json
```

</details>

| Guide | Description |
| :--- | :--- |
| [PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md) | **Open Foundation & Plugin Architecture Constitution**: microkernel vs plugins, Cordis/DSH adaptation, native knowledge philosophy & Wave 0–3 roadmap |
| [plugins/README.md](plugins/README.md) | Official plugins & starter packs: 4 runtime tiers, 7 Tier-C channel sidecars & 2 declarative `SQPKG` industry packs |
| [DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md) | Local dev workflow, ports/UIDs/DSNs, CI gates, and multi-mode release SOP |
| [UPDATE_AND_RELEASE_ARCHITECTURE.md](docs/UPDATE_AND_RELEASE_ARCHITECTURE.md) | Dual-layer Ed25519 signed release control plane, on-demand `fdbase-updater`, and offline `.fdbpkg` upgrades |
| [AGENTS.md](AGENTS.md) | Hard architectural invariants, constitution rules, and engineering guardrails for contributors & AI assistants |
| [docs/openapi.json](docs/openapi.json) | Auto-generated OpenAPI 3.1.0 specification (`make openapi`) |
| [brand/BRAND_GUIDELINES.md](brand/BRAND_GUIDELINES.md) | Brand geometry, Tone UI tokens, certification badges & free `brand.json` white-labeling |
| [desktop/README.md](desktop/README.md) | Electron shell security model, multi-server launcher & edge runtime guide |
| [deploy/oem/README.md](deploy/oem/README.md) | OEM hardware appliance Cloud-init & first-boot security guide |

---

## Verification & Testing

```bash
make check            # Go vet/tests + 8 AST boundary rules + Web typecheck/lint/format
make build            # Production Web bundle + all 5 static Go binaries
make verify-deploy    # Validate Compose, app store templates, systemd (--dry-run) & Helm Chart
make conformance      # Validate all 9 official plugin & SQPKG manifests (9/9 Gold)

# Run host conformance against a running instance
./server/bin/fdbase-conformance host --url http://127.0.0.1:8080 --min-extensions 8
```

---

## Star History

<a href="https://www.star-history.com/#realchendahuang/fdbase&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=realchendahuang/fdbase&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=realchendahuang/fdbase&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=realchendahuang/fdbase&type=Date" width="100%" />
  </picture>
</a>

---

## Contributing & Community

Contributions of all kinds are welcome — from bug reports and documentation fixes to new capability plugins, channel plugins (`fdbase.ext/v1` / `FDBase Channel Plugin Protocol v1.0`), and industry `SQPKG` packs.

1. Read [docs/PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md), [AGENTS.md](AGENTS.md), and [docs/DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md) before opening a PR.
2. Run `make check` (plus `make verify-deploy` or `make conformance` when touching deployment or plugin manifests).
3. Open an [Issue](https://github.com/realchendahuang/fdbase/issues) or [Pull Request](https://github.com/realchendahuang/fdbase/pulls).

---

## License & Notice

- FDBase is 100% open-source under the **[Apache License 2.0](LICENSE)**, including free commercial use and free dual-end white-labeling.
- Third-party dependency notices and trademark attributions are listed in [NOTICE](NOTICE).

<div align="center">
  <br />
  <p>Built with care by <a href="https://github.com/realchendahuang"><strong>陈大黄 (realchendahuang)</strong></a>.</p>
  <p>If FDBase helps your team, consider giving the repo a <strong>&#11088;</strong> on GitHub!</p>
</div>
