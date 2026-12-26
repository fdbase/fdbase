<div align="center">

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/fdbase-wordmark-en-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="brand/fdbase-wordmark-en-light.svg">
    <img alt="FDBase" src="brand/fdbase-wordmark-en-light.svg" height="60">
  </picture>
</a>

<h3>The Open-Source Modular Self-Hosted AI-Native Base for Personal &amp; Enterprise</h3>

<p>
  <strong>1 Immutable Microkernel (512&nbsp;MB Go + PG17 + S3) &times; Personal &amp; Enterprise Dual Modes (Zero-Migration In-Place Upgrade) &times; Declarative Presets &amp; Hot-Swappable Plugins</strong>
  <br />
  4 Official Presets (<code>personal-ai-starter</code> &middot; <code>personal-workspace</code> &middot; <code>enterprise-collab-suite</code> &middot; <code>enterprise-ontology-fde</code>) &middot; Open Enterprise Ontology &middot; Kinetic <code>ActionType</code> + L1 HITL &middot; Signed <code>.fdbpkg</code> Fit-Out
  <br />
  FDBase Open Source License (Apache-2.0 with Commercial Conditions) &middot; Personal &amp; Single-Tenant Self-Hosting Free &middot; Uninstalling Never Runs <code>DROP TABLE</code>.
</p>

<p>
  <a href="https://fdbase.com"><strong>Website</strong></a> &middot;
  <a href="https://learn.fdbase.com"><strong>FDE Courses</strong></a> &middot;
  <a href="https://github.com/fdbase"><strong>Multi-Repo Ecosystem</strong></a> &middot;
  <a href="docs/adr/ADR-0014-dual-mode-modular-ai-base.md"><strong>ADR-0014 Dual-Mode Base</strong></a> &middot;
  <a href="docs/ARCHITECTURE.md"><strong>Architecture</strong></a> &middot;
  <a href="docs/FITOUT_STANDARD.md"><strong>Fit-Out Standard</strong></a> &middot;
  <a href="docs/PLUGIN_ARCHITECTURE.md"><strong>Plugin Constitution</strong></a> &middot;
  <a href="docs/EXTENSION_STANDARD.md"><strong>Extension Standard</strong></a> &middot;
  <a href="plugins/README.md"><strong>Plugins</strong></a> &middot;
  <a href="docs/README.md"><strong>Docs</strong></a> &middot;
  <a href="docs/openapi.json"><strong>OpenAPI 3.1</strong></a> &middot;
  <a href="README.zh-CN.md"><strong>简体中文</strong></a>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-FDBase%20Open%20Source-006fca?style=flat-square" alt="FDBase Open Source License"></a>
  <a href="https://github.com/fdbase/fdbase/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/fdbase/fdbase/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status"></a>
  <a href="https://github.com/fdbase/fdbase/stargazers"><img src="https://img.shields.io/github/stars/fdbase/fdbase?style=flat-square&color=006fca" alt="GitHub Stars"></a>
  <a href="https://github.com/fdbase/fdbase/network/members"><img src="https://img.shields.io/github/forks/fdbase/fdbase?style=flat-square" alt="GitHub Forks"></a>
  <a href="https://github.com/fdbase/fdbase/issues"><img src="https://img.shields.io/github/issues/fdbase/fdbase?style=flat-square" alt="GitHub Issues"></a>
  <a href="https://github.com/fdbase/fdbase/commits/main"><img src="https://img.shields.io/github/last-commit/fdbase/fdbase?style=flat-square" alt="Last Commit"></a>
</p>

<p>
  <img src="https://img.shields.io/badge/Go-1.26+-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.26+">
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black" alt="React 19">
  <img src="https://img.shields.io/badge/PostgreSQL-17-4169E1?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL 17">
  <img src="https://img.shields.io/badge/Dual--Mode-Personal%20%7C%20Enterprise-09090b?style=flat-square" alt="Personal and Enterprise Dual Modes">
  <img src="https://img.shields.io/badge/Ontology-fdbase.ontology%2Fv1-09090b?style=flat-square" alt="fdbase.ontology/v1">
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP-09090b?style=flat-square" alt="Streamable HTTP MCP">
  <a href="COMMERCIAL_LICENSE.md"><img src="https://img.shields.io/badge/Commercial%20License-White--Label%20%26%20Multi--Tenant-006fca?style=flat-square" alt="Commercial License"></a>
</p>

<br />

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp">
    <img alt="FDBase — Modular Self-Hosted AI-Native Base for Personal & Enterprise" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp" width="100%">
  </picture>
</a>

<p><em>FDBase automatically adapts to Light &amp; Dark themes — start lean as a personal AI knowledge &amp; data hub or assemble full enterprise collaboration, Open Enterprise Ontology, and governed HITL workflows on the exact same kernel.</em></p>

</div>

---

## What is FDBase?

**FDBase** is an open-source, self-hosted **Modular AI-Native Digital Base** built for both **individuals** and **enterprises** ([ADR-0014](docs/adr/ADR-0014-dual-mode-modular-ai-base.md)). Instead of shipping a rigid monolith or forcing separate editions for personal vs. team use, FDBase locks **1 ultra-thin, unbypassable security microkernel** onto **1 static Go 1.26+ binary (512 MB RAM) + 1 standard PostgreSQL 17 + 1 standard S3 object store (or zero-overhead `local` POSIX storage)** — with zero Neo4j, zero Spark/Kafka, and zero vendor lock-in:

- **One Binary, Dual Modes Out of the Box (Zero-Migration In-Place Upgrade)**: Pick **Personal Mode (`opc`)** on day one for a quiet, distraction-free solo workspace with single-owner confirmed self-approval and zero enterprise clutter, or **Enterprise Mode (`enterprise`)** for multi-member RBAC/OIDC, Space ACL, mandatory dual-person HITL sign-off, and full governance. Upgrade a personal workspace to Enterprise **in place with zero downtime and zero data migration**.
- **4 Declarative Presets & Free Hot-Swapping (Never `DROP TABLE`)**: Assemble your workspace in one click from 4 official presets (`personal-ai-starter`, `personal-workspace`, `enterprise-collab-suite`, `enterprise-ontology-fde`), then hot-toggle any of the **12 built-in core L3 modules** or install/remove external plugins (`fdbase/workspace-suite` 4 office sidecars, `fdbase/plugins`, `fdbase/templates`) at runtime without restarts. Disabling a module or uninstalling a plugin **never executes `DROP TABLE` or `DROP SCHEMA`** — re-enabling restores your data intact.
- **Unbypassable L1 Zero-Trust Security Microkernel + Dedicated `fdbase-plugin-supervisor`**: Auth/RBAC/OIDC (`Principal.Attrs`), Space ACL, `0600 .master.key` Vault, dual-UID isolation (`10001` control plane / `10002` isolated `fdbase-agent-supervisor` & dedicated `fdbase-plugin-supervisor`), `netsec` SSRF egress firewall, LLM Gateway (`RunToken` + `local_only` + budgets), persistent HITL Approval Gate (CLI exit code `10`), immutable Audit Ledger, and Ed25519 signed updates stay permanently locked in Layer 1.
- **Enterprise Flagship Pillars — Open Enterprise Ontology, Kinetic Actions & Turnkey `.fdbpkg` Fit-Out**: When you scale from personal productivity to mission-critical enterprise AI, FDBase unlocks **Palantir Foundry-grade Enterprise Ontology**, **Kinetic `ActionType` + L1 HITL writeback**, **Enterprise Data Connectors**, **OSP/PSP dynamic security**, **Ontology-as-MCP & Typed OSDK**, **`fdbase eval`**, and **zero-fork Ed25519-signed `.fdbpkg` industry fit-outs** protected by an immutable **L5 Tenant Overlay**.

---

## Dual-Mode Assembly & 4 Official Presets (`ADR-0014`)

FDBase keeps the 4 extension species strictly orthogonal ([ADR-0005](docs/adr/ADR-0005-four-species-extensibility-and-repo-topology.md)): **Code Plugins**, **Business Templates**, **Themes**, and **Headless APIs**. Presets in `fdbase/registry` are pure signed declarative manifests applied in Kahn topological order — and every module or plugin stays independently toggleable afterward.

| Preset ID | Mode | Target Scenario | Pre-Assembled Modules, Plugins & Templates |
| :--- | :--- | :--- | :--- |
| **`personal-ai-starter`** | `opc` *(Personal)* | Solo creators, researchers & engineers wanting a quiet AI vault | Built-in: `kb`, `tables`, `dev-studio` · Zero enterprise office clutter · Theme: `tone-light` |
| **`personal-workspace`** | `opc` *(Personal)* | Power solo builders & indie developers | Built-in: `kb`, `tables`, `workflows`, `dev-studio`, `git-kb` · Plugin: `ext-office-tools` |
| **`enterprise-collab-suite`** | `enterprise` | Teams wanting a full self-hosted AI collaboration workspace | Built-in: `kb`, `tables`, `collab`, `workflows`, `channels`, `dev-studio` · 4 External `workspace-suite` sidecars (`workspace-hub-chat`, `workspace-calendar`, `workspace-meetings`, `workspace-projects`) + `ext-approval-flow`, `ext-pm` · Template: `project-delivery-starter` |
| **`enterprise-ontology-fde`** | `enterprise` | Enterprise architects & Forward Deployed Engineering (FDE) delivery teams | Built-in: `ontology`, `connectors`, `workflows`, `kb`, `tables`, `collab`, `dev-studio`, `git-kb`, `kb-connectors` · Plugin: `ext-erp-sync` · Template: `ontology-trade-starter` |

> **Runtime Portability**: Export and restore your instance's `mode`, `active_preset_id`, and built-in module states anytime via `GET/POST /api/v1/extensions/builtin/snapshot` (supports `dry_run: true`, enforces `core_locked` invariants, and never drops tables). Legacy `FDBASE_PROFILE` (`base` / `fde` / `workspace` / `minimal` / `enterprise`) remains 100% backward-compatible.

---

## Enterprise Flagship Pillars (Open Enterprise Ontology & FDE Delivery)

| Pillar | What You Get Out of the Box |
| :--- | :--- |
| **1. Declarative Enterprise Ontology (`fdbase.ontology/v1`)** | Unify **native PG17 tables** (`tables` with immutable `fld_*` keys & cell lineage), **unstructured VFS assets** (contract PDFs/drawings via `fdb://`), and **external ERP projections** under strongly typed `ObjectType`, `LinkType` (`1:1`/`1:N`/`M:N`), and polymorphic `Interface` schemas. |
| **2. Kinetic `ActionType` + L1 HITL Approvals** | End raw AI SQL writes forever. Every business mutation runs through `expr` precondition validations, dry-run staging diffs, conditional **L1 HITL approval gates** (`requireApprovalWhen`), atomic commits, external writeback outbox dispatch, CloudEvents, and immutable audit trails. |
| **3. Enterprise Data Connectors (`fdbase.connector/v1`)** | Incremental cursor materialized projection into PG17 with mandatory `source_system` / `source_pk` / `synced_at` lineage (never brittle live FDW JOINs). Built-in Go drivers (`postgres`, `rest_api` with SSRF guard, `mock_erp`) plus `ext/wire` v2 sidecars (`connector.sync_batch` / `connector.writeback`) for SAP, Kingdee, Yonyou, or custom ERPs. |
| **4. Dynamic Security (OSP Row Filter & PSP Field Masking)** | Beyond Space ACL, enforce **Object Security Policies (OSP)** compiled into parameterized SQL predicates against `Principal.Attrs`, and **Property Security Policies (PSP)** that strip confidential fields (e.g., cost prices, credit limits) before REST serialization or LLM MCP tool responses. |
| **5. Ontology-as-MCP, Typed OSDK & `fdbase eval`** | Active ontology namespaces auto-register typed query, traversal, and action tools into Streamable HTTP MCP (with Cordis LIFO teardown). Run `fdbase ontology codegen --lang ts\|python\|go` for zero-dep business SDKs and `fdbase eval run` against an isolated ephemeral PG17 sandbox before shipping. |
| **6. Zero-Fork `.fdbpkg` Fit-Out & L5 Tenant Overlay** | FDE teams deliver vertical industry solutions (foreign trade, manufacturing, finance, legal) as Ed25519-signed `.fdbpkg` bundles without ever forking `fdbased`. Customer customizations stay protected in the top RFC 7396 **L5 Tenant Overlay** across upgrades and rollbacks. |

---

## One `ontology.yaml`, Five Surfaces

```yaml
schemaVersion: fdbase.ontology/v1
namespace: foreign_trade

objectTypes:
  - id: customer
    displayName: { en: Customer, zh-CN: 客户 }
    backing:
      kind: external_projection
      connector: erp_mysql_prod
      sourceTable: crm_customers
      syncMode: incremental_cursor
      cursorColumn: updated_at
    primaryKey: fld_cust_id
    properties:
      - { key: fld_cust_id, type: text, required: true, indexed: true }
      - { key: fld_company_name, type: text, required: true }
      - { key: fld_credit_limit, type: currency, sensitivity: restricted }

  - id: order
    displayName: { en: Sales Order, zh-CN: 外贸订单 }
    backing: { kind: native_table, tableSlug: ft_orders }
    primaryKey: fld_order_no
    properties:
      - { key: fld_order_no, type: text, required: true, indexed: true }
      - { key: fld_region, type: single_select, indexed: true }
      - { key: fld_discount_pct, type: percent }
      - { key: fld_cost_price, type: currency, sensitivity: confidential }
    policies:
      rowFilter: "principal.role == 'admin' || object.fld_region in principal.attrs.regions"
      propertyMasks:
        - property: fld_cost_price
          allowWhen: "principal.role in ['admin', 'finance_director']"

actionTypes:
  - id: request_special_discount
    riskLevel: L2
    parameters:
      - { name: order_id, type: object_ref, objectType: order, required: true }
      - { name: new_discount_pct, type: percent, required: true }
    validations:
      - expr: "params.new_discount_pct >= 0 && params.new_discount_pct <= 0.35"
        message: "Discount cannot exceed 35%"
    hitl:
      requireApprovalWhen: "params.new_discount_pct > 0.10"
      approverRoles: ["sales_director", "admin"]
    effects:
      - kind: mutate_object
        target: order_id
        patch: { fld_discount_pct: "{{params.new_discount_pct}}" }
      - kind: connector_writeback
        connector: erp_mysql_prod
        operation: update_order_discount
```

```bash
# 1. Static conformance validation (schema + OSP/PSP safety + secret hygiene)
fdbase-conformance ontology ontology.yaml

# 2. Generate zero-dependency strongly typed OSDK (TypeScript / Python / Go)
fdbase ontology codegen ontology.yaml --lang ts --out ./generated/sdk

# 3. Run deterministic AI accuracy, HITL & OSP/PSP security regression suite
fdbase eval run evals/trade-eval.yaml --ontology ontology.yaml
```

---

## Four-Layer Modular Architecture

See the full **[Top-Level System Architecture (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md)**, **[ADR-0014 Dual-Mode Modular Base (`docs/adr/ADR-0014-dual-mode-modular-ai-base.md`)](docs/adr/ADR-0014-dual-mode-modular-ai-base.md)**, **[Layer 4 Turnkey Fit-Out Standard (`docs/FITOUT_STANDARD.md`)](docs/FITOUT_STANDARD.md)**, and **[Decision Ledger (`docs/DECISIONS.md`)](docs/DECISIONS.md)** for complete invariants.

```mermaid
flowchart TB
    subgraph L4["Layer 4 · Declarative Presets, External Workspace Suite & FDE Fit-Outs (.fdbpkg + L5 Tenant Overlay)"]
        direction LR
        Workspace["External Workspace Suite (fdbase/workspace-suite · 4 Sidecars)<br/>Hub Chat · Calendar · AI Meetings · Projects · IM Channels · Desktop / Native iOS &amp; Android"]
        FitOuts["Declarative Presets &amp; FDE Industry Fit-Outs (.fdbpkg)<br/>4 Official Presets · ontology.yaml · evals/*.yaml · L1 Tone IR Workshop · app_&lt;slug&gt; Sidecars"]
    end

    subgraph L3["Layer 3 · 12 Built-in Core L3 Modules &amp; Single Lazy-Loaded Web Studio (Runtime Hot-Toggle · Zero DROP TABLE)"]
        direction LR
        Engines["12 Core Built-in L3 Modules (instance_plugin_states)<br/>kb · tables · ontology · connectors · collab · dev-studio<br/>workflows · git-kb · kb-connectors · channels · ext-refinery · rag-pgvector"]
        Studio["FDBase Web Studio &amp; Shell (React 19 · Tone UI v1.3 · &lt; 200 KB gzip · 12 Active UI Slots)<br/>Personal Quiet Shell &harr; Enterprise Studio · Unified Extensions &amp; Presets Center · Ontology &amp; MCP"]
    end

    subgraph L2["Layer 2 · Locked Protocol Substrate &amp; Dual-Supervisor Runtime (1 Standard Protocol · Free Implementations)"]
        Proto["pkg/extsdk SSOT: fdb:// · ManifestV2 · fdbase.ontology/v1 · fdbase.connector/v1 · 14-Block Tone IR<br/>Cordis Container/Scope (LIFO) · ext/wire v2 (WS/UDS/HTTP) · fdbase-plugin-supervisor (UID 10002) · fdbase-conformance"]
    end

    subgraph L1["Layer 1 · Locked Solid Microkernel (Zero Replacement Freedom · Unbypassable)"]
        Core["Standard PostgreSQL 17 (Dual DSN · Zero Hard pgvector) · Standard S3 BlobStore (RustFS or local) + os.Root<br/>Auth/RBAC/OIDC (Personal opc &harr; Enterprise) · Space ACL · .master.key Vault · Dual-UID 10001/10002 · netsec SSRF Guard<br/>LLM Gateway (RunToken/local_only/Budget) · HITL Approvals · Immutable Audit · Ed25519 Signed Updates"]
    end

    L4 --> L3
    L3 --> L2
    L2 --> L1
```

---

## Screenshots

### FDBase Studio, Governance & Modular Data Engines

<table>
  <tr>
    <td width="50%" valign="top">
      <img alt="DevStudio MCP and OpenAPI Playground" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/devstudio-mcp-light.webp" width="100%">
      <p align="center"><strong>FDBase Studio — MCP &amp; OpenAPI Playground</strong><br /><sub>Test live Ontology MCP tools &amp; REST endpoints with copyable OSDK, cURL, and <code>mcp.json</code>.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="Human-in-the-Loop Approvals Workbench" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/approvals-workbench-light.webp" width="100%">
      <p align="center"><strong>Human-in-the-Loop Approvals Gate</strong><br /><sub>Risk-ranked Kinetic Action sign-off queue with staging diffs and immutable audit trails.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img alt="AI Multi-Dimensional Tables Grid" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/tables-grid-light.webp" width="100%">
      <p align="center"><strong>Structured Data Engine — Grid View</strong><br /><sub>Strongly typed <code>fld_*</code> fields, cell lineage, optimistic locking, and staging diff verification.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="Visual Workflow Canvas" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/workflows-canvas-light.webp" width="100%">
      <p align="center"><strong>Visual Workflow Automation</strong><br /><sub>Chain CloudEvents, Ontology actions, conditional branches, HITL gates, and dry-run checks.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img alt="Executive Cockpit Dashboard" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/dashboard-exec-light.webp" width="100%">
      <p align="center"><strong>Executive Governance Cockpit</strong><br /><sub>Track LLM token spend, local offload, approval turnaround, and automation throughput.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="System Control Plane and Brand Settings" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/settings-control-plane-light.webp" width="100%">
      <p align="center"><strong>Control Plane &amp; Brand Customization</strong><br /><sub>Health telemetry, LLM gateway routing, OIDC/RBAC, and zero-FOUC <code>brand.json</code> theming.</sub></p>
    </td>
  </tr>
</table>

<details>
  <summary><strong>Preview External Workspace Suite Plugins (<code>fdbase/workspace-suite</code>) &amp; Mobile PWA</strong></summary>
  <br />
  <table>
    <tr>
      <td width="50%" valign="top">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-dark.webp">
          <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp">
          <img alt="Native AI Agents" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp" width="100%">
        </picture>
        <p align="center"><strong>AI Agents Hub (<code>workspace-hub-chat</code>)</strong></p>
      </td>
      <td width="50%" valign="top">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-dark.webp">
          <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-light.webp">
          <img alt="AI Meeting Center" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-light.webp" width="100%">
        </picture>
        <p align="center"><strong>AI Meeting Center (<code>workspace-meetings</code>)</strong></p>
      </td>
    </tr>
    <tr>
      <td width="50%" valign="top">
        <img alt="Tables Kanban Board" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/tables-kanban-light.webp" width="100%">
        <p align="center"><strong>Tables Kanban View</strong></p>
      </td>
      <td width="50%" valign="top">
        <img alt="Project Spaces" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/projects-space-light.webp" width="100%">
        <p align="center"><strong>Project Spaces (<code>workspace-projects</code>)</strong></p>
      </td>
    </tr>
  </table>
  <div align="center">
    <img alt="FDBase Mobile-First PWA" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/mobile-showcase-390.webp" width="320">
    <p><sub>Mobile-first PWA with dynamic plugin bottom dock for clearing HITL approvals and inspecting records on the move.</sub></p>
  </div>
</details>

---

## Quick Start

### Option 1: Personal 1-Minute Local Start (Mac / Windows / NAS / 2C4G — Zero RustFS)

```bash
# Fastest: single-command CLI (auto-generates 0600 .env secrets & boots personal stack)
fdbase local up
fdbase local status
fdbase local down      # Stops containers cleanly without removing data volumes

# Or directly with Docker / OrbStack / Podman using the lightweight personal compose:
POSTGRES_PASSWORD="$(openssl rand -hex 32)" \
  docker compose -f deploy/compose/docker-compose.personal.yml up -d
```

Open **`http://127.0.0.1:8080`**. On first launch, `/setup` lets you choose **Personal** or **Enterprise** mode, pick one of the **4 official presets**, and test immediately in the **Zero-API-Key interactive sandbox**.

### Option 2: Full Stack & Enterprise Compose (with RustFS S3, `fdbase-plugin-supervisor` & Optional `workspace-suite`)

```bash
git clone https://github.com/fdbase/fdbase.git
cd fdbase
cp .env.example .env
make docker-up
# Optional: attach the 4 external workspace-suite office sidecars (hub-chat, calendar, meetings, projects):
# docker compose --profile workspace up -d
```

Interactive API docs are at `http://localhost:8080/docs` and `/openapi.json`.

### Option 3: Native Local Development

**Prerequisites:** Go `1.26+`, Node.js `22 LTS`, pnpm `12+`, Docker (standard PostgreSQL 17 only).

```bash
make env-up            # Start PG17 bound to 127.0.0.1:5435
pnpm --dir web install # Install frontend dependencies
make dev-server        # Start Go control plane (:8080, auto-runs migrations)
make dev-web           # Start Vite dev server (:5173 -> :8080)
```

### Option 4: Ontology CLI, OSDK Codegen & Streamable HTTP MCP

```bash
# Pure-HTTP, zero-DB static CLI (auto-spills payloads >12 KB, exit code 10 on HITL pause)
fdbase auth login --server https://fdbase.example.com
fdbase ontology validate ontology.yaml
fdbase ontology apply ontology.yaml --space trade
fdbase ontology codegen ontology.yaml --lang ts --out ./sdk
fdbase eval run evals/trade-eval.yaml --ontology ontology.yaml

# Native Streamable HTTP MCP Endpoint (works with Claude Desktop, Cursor, Windsurf, Codex)
# https://fdbase.example.com/api/v1/mcp
```

---

## Deployment Matrix, Edge & Multi-Platform Clients

FDBase never locks you into Docker and **never embeds PostgreSQL inside Electron**. Every server deployment mode runs the exact same static Go binary (`CGO_ENABLED=0`) + standard PG17 + standard S3 (`local` or RustFS/S3):

| Delivery Mode | Target Scenario | Entry Point |
| :--- | :--- | :--- |
| **Personal Lightweight Compose & CLI** | Mac, Windows, NAS, 2C4G VPS (`postgres:17` + `fdbase` + `local` storage, zero RustFS) | [`deploy/compose/docker-compose.personal.yml`](deploy/compose/docker-compose.personal.yml) · `fdbase local up` |
| **Enterprise Compose & App Stores** | Single-node servers, 1Panel / CasaOS, dedicated `fdbase-plugin-supervisor`, `--profile workspace`, `channels`, `refinery`, `observability`, `ha` | [`deploy/compose/docker-compose.prod.yml`](deploy/compose/docker-compose.prod.yml) · [`1panel`](deploy/stores/1panel/) · [`casaos`](deploy/stores/casaos/) |
| **Linux `systemd` + Pigsty PG17** | Bare-metal / VM production with dual-UID isolation (`10001`/`10002`), `fdbase-plugin-supervisor.service` & external HA PostgreSQL | [`deploy/systemd/install.sh`](deploy/systemd/install.sh) · [`fdbased.service`](deploy/systemd/fdbased.service) |
| **Kubernetes Helm Chart** | Stateless horizontal autoscaling (HPA), immutable containers, Ingress, and external HA PostgreSQL dual-DSN | [`deploy/helm/fdbase/`](deploy/helm/fdbase/) |
| **OEM Appliance (ISO / Cloud-init)** | Pre-installed Debian 12 / Ubuntu 24.04 air-gapped appliances with per-device `.master.key` & custom `brand.json` | [`deploy/oem/README.md`](deploy/oem/README.md) |
| **FDBase Node / Edge (Rust)** | Headless on-prem compute & local filesystem bridge (`fdbase-node`) + 4-protocol local Agent Harness | [`fdbase/desktop` (`edge/`)](https://github.com/fdbase/desktop/tree/main/edge) |
| **FDBase Desktop (Optional Shell)** | Thin anti-RCE Electron multi-server shell (`< 3,000 LOC`, 3-entry personal onboarding, zero embedded PG17) | [`fdbase/desktop`](https://github.com/fdbase/desktop) |
| **FDBase iOS & Android (Pure Native)** | Pure-native Swift 6 (SwiftUI) & Kotlin 2 (Jetpack Compose) clients with Tone UI v1.3, 14-block / 9-chart L1 Tone IR & dynamic external plugin tabs | [`fdbase/ios`](https://github.com/fdbase/ios) · [`fdbase/android`](https://github.com/fdbase/android) |

### Multi-Repository Open-Source Ecosystem (`github.com/fdbase`)

| Repository | Role & Highlights |
| :--- | :--- |
| **`fdbase/fdbase`** *(this repo)* | Core server, L1/L2 protocols, 12 built-in core L3 modules, single lazy-loaded Web Studio (12 active UI slots), `fdbase-plugin-supervisor`, `server/pkg/extsdk`, TS/Python Wire SDKs, mobile contract SSOT (`docs/contracts/mobile/`) & `fdbase-conformance` |
| [`fdbase/workspace-suite`](https://github.com/fdbase/workspace-suite) | 4 external office collaboration sidecars (`workspace-hub-chat`, `workspace-calendar`, `workspace-meetings`, `workspace-projects`) with `ext/wire` v2, `app_<slug>` schemas & mobile L1 fallbacks |
| [`fdbase/desktop`](https://github.com/fdbase/desktop) | Cross-platform Electron thin shell (`< 3,000 LOC`, personal local bootstrap + mDNS) + native Rust `edge/` daemon |
| [`fdbase/ios`](https://github.com/fdbase/ios) | Pure-native iOS (Swift 6 + SwiftUI) client with native 14-block / 9-chart L1 Tone IR & GRDB offline cache |
| [`fdbase/android`](https://github.com/fdbase/android) | Pure-native Android (Kotlin 2 + Jetpack Compose) client with native 14-block / 9-chart L1 Tone IR & Room offline cache |
| [`fdbase/plugins`](https://github.com/fdbase/plugins) | Official cloud code plugins: 7 IM channels (`channel-bundle`), 3 KB connectors (Feishu / Notion / Confluence), office tools, ERP sync & PM plugins |
| [`fdbase/templates`](https://github.com/fdbase/templates) | Gold zero-code business templates & pure-JSON OKLCH Tone UI v1.3 themes |
| [`fdbase/registry`](https://github.com/fdbase/registry) | Ed25519-signed catalog & 4 declarative `presets/` publishing `https://fdbase.com/registry/index.json` (+ `.sig`), private mirror & air-gap support |
| [`fdbase/site`](https://github.com/fdbase/site) | Official website (`https://fdbase.com`) & Cloudflare R2 edge gateway (`fdbase.com/releases/*` & `fdbase.com/registry/*`) |

---

## Engineering Highlights & Conformance

| Metric / Component | Verified Standard | Source of Truth |
| :--- | :--- | :--- |
| **Static Go Binaries** | `fdbased` (thin declarative shell + `--agent-supervisor` / plugin supervisor), `fdbase` CLI (`local up\|status\|down`), `fdbase-conformance`, `fdbase-updater` | [`server/cmd/`](server/cmd/) · [`fdbase/plugins`](https://github.com/fdbase/plugins) |
| **L1–L4 Architectural Ratchets** | **9 Go AST unidirectional boundary rules** + **zero cross-module SQL / FK lint** enforced in CI | [`server/internal/arch_boundary_test.go`](server/internal/arch_boundary_test.go) |
| **Conformance Certification** | 5 static & live suites: `host`, `manifest`, `fitout` (Gold/Silver), `openapi`, and **`ontology`** | [`server/cmd/fdbase-conformance/`](server/cmd/fdbase-conformance/) |
| **Frontend Performance Budget** | React 19 + Tone UI v1.3 (`@base-ui/react` + Tailwind v4) · single lazy-loaded bundle with main entry gzip `≤ 200 KB` + 12/12 active UI slots + HCI v2.0 guardrails | [`web/`](web/) |
| **Zero-Trust Dual-Supervisor Security** | Non-root UID `10001` (`fdbased`, sole owner of `0600 .master.key`) + UID `10002` (`fdbase-agent-supervisor` internal-only & `fdbase-plugin-supervisor` `role_app_<slug>` + `netsec`), `cap_drop: [ALL]` | [`Dockerfile`](Dockerfile) · [`AGENTS.md`](AGENTS.md) |
| **Multi-Node HA & Offline Supply Chain** | PG17 `LISTEN/NOTIFY` control bus + dual-layer Ed25519 signed `.fdbpkg`, presets & release updates | [`server/internal/platform/ha/`](server/internal/platform/ha/) · [`docs/FITOUT_STANDARD.md`](docs/FITOUT_STANDARD.md) |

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

## Documentation & Verification

| Guide | Description |
| :--- | :--- |
| [ADR-0014](docs/adr/ADR-0014-dual-mode-modular-ai-base.md) | **Dual-Mode Modular AI-Native Base**: Personal/Enterprise modes, 4 presets, `fdbase-plugin-supervisor` & runtime hot-toggle |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | **Top-Level System Architecture**: L1–L5 freedom boundaries, Open Enterprise Ontology & 4-layer capability map |
| [FITOUT_STANDARD.md](docs/FITOUT_STANDARD.md) | **Layer 4 Turnkey Fit-Out Standard**: deterministic `.fdbpkg` signing, Dry-Run Diff, L5 Tenant Overlay protection |
| [DECISIONS.md](docs/DECISIONS.md) | Append-only Architecture Decision Ledger & deep ADR index |
| [PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md) | Open protocol contracts (`fdb://`, `ManifestV2`, `ext/wire` v2, 12 UI slots, Tone IR, Cordis `Scope`) |
| [plugins/README.md](plugins/README.md) | Official plugins, Tier-C sidecars, and Gold-certified declarative Fit-Out starter packs |
| [DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md) | Local dev workflow, CI gates, and 4-mode release SOP |
| [UPDATE_AND_RELEASE_ARCHITECTURE.md](docs/UPDATE_AND_RELEASE_ARCHITECTURE.md) | Dual-layer Ed25519 signed updates, `fdbase-updater`, and offline upgrades |
| [AGENTS.md](AGENTS.md) | Hard architectural invariants and AI-Native engineering constitution |
| [docs/openapi.json](docs/openapi.json) | Auto-generated OpenAPI 3.1.0 specification (`make openapi`) |

```bash
make check            # Docs guard + Go vet/tests + 9 AST boundary rules + SQL lint + Web checks
make build            # Production Web bundle + all static Go binaries
make conformance      # Certify plugin manifests, fitout bundles & ontology schemas
make verify-deploy    # Validate Compose, app store templates, systemd (--dry-run) & Helm Chart
```

---

## Star History

<a href="https://www.star-history.com/#fdbase/fdbase&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=fdbase/fdbase&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=fdbase/fdbase&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=fdbase/fdbase&type=Date" width="100%" />
  </picture>
</a>

---

## Contributing & License

- Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [AGENTS.md](AGENTS.md), and [docs/DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md), then run `make check` before opening a [Pull Request](https://github.com/fdbase/fdbase/pulls) or [Issue](https://github.com/fdbase/fdbase/issues).
- Licensed under the **[FDBase Open Source License](LICENSE)** (Apache License 2.0 with Additional Conditions) by **Ningbo Xinghe Chuangzhi Technology Co., Ltd. (宁波星核创智科技有限公司)**: free for personal use, single-organization internal deployment, and single-client consulting/delivery (with official FDBase branding preserved). Removing/modifying official UI branding (white-labeling), multi-tenant SaaS/cloud hosting, or OEM/competitive repackaging requires a [Commercial License](COMMERCIAL_LICENSE.md).
- Official ecosystem SDKs ([`server/pkg/extsdk`](server/pkg/extsdk/LICENSE), [`sdk/ts`](sdk/ts/LICENSE), [`sdk/python`](sdk/python/LICENSE)) remain pure **Apache-2.0** so external plugins and templates can be licensed freely. Trademarks are governed by [TRADEMARK.md](TRADEMARK.md); third-party attributions are listed in [NOTICE](NOTICE).

<div align="center">
  <br />
  <p>Built with care by <a href="https://github.com/realchendahuang"><strong>陈大黄 (realchendahuang)</strong></a>.</p>
  <p>If FDBase helps your team, consider giving the repo a <strong>&#11088;</strong> on GitHub!</p>
</div>
