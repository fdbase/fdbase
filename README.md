<div align="center">

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/fdbase-wordmark-en-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="brand/fdbase-wordmark-en-light.svg">
    <img alt="FDBase" src="brand/fdbase-wordmark-en-light.svg" height="60">
  </picture>
</a>

<h3>The Open-Source Enterprise Data &amp; Action Foundation for FDEs</h3>

<p>
  <strong>Open Enterprise Ontology (&times;&nbsp;Supabase Simplicity) &times; Ultra-Thin Zero-Trust Security Microkernel &times; Turnkey Fit-Out (<code>.fdbpkg</code>)</strong>
  <br />
  Declarative Ontology (<code>ObjectType</code> / <code>LinkType</code> / <code>Interface</code>) &middot; Kinetic <code>ActionType</code> + L1 HITL &middot; Enterprise Data Connectors &middot; OSP/PSP Dynamic Security &middot; Ontology-as-MCP &amp; Typed OSDK &middot; <code>fdbase eval</code>
  <br />
  FDBase Open Source License (Apache-2.0 with Commercial Conditions) &middot; Single-Tenant Self-Hosting Free &middot; Single Static Go Binary + Standard PostgreSQL 17 + S3 &middot; Runs in 512&nbsp;MB RAM.
</p>

<p>
  <a href="https://fdbase.com"><strong>Website</strong></a> &middot;
  <a href="https://learn.fdbase.com"><strong>FDE Courses</strong></a> &middot;
  <a href="https://github.com/fdbase"><strong>7-Repo Ecosystem</strong></a> &middot;
  <a href="docs/EXTENSION_STANDARD.md"><strong>Extension Standard</strong></a> &middot;
  <a href="docs/ARCHITECTURE.md"><strong>Architecture</strong></a> &middot;
  <a href="docs/FITOUT_STANDARD.md"><strong>Fit-Out Standard</strong></a> &middot;
  <a href="docs/PLUGIN_ARCHITECTURE.md"><strong>Plugin Constitution</strong></a> &middot;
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
  <img src="https://img.shields.io/badge/Ontology-fdbase.ontology%2Fv1-09090b?style=flat-square" alt="fdbase.ontology/v1">
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP-09090b?style=flat-square" alt="Streamable HTTP MCP">
  <a href="COMMERCIAL_LICENSE.md"><img src="https://img.shields.io/badge/Commercial%20License-White--Label%20%26%20Multi--Tenant-006fca?style=flat-square" alt="Commercial License"></a>
</p>

<br />

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp">
    <img alt="FDBase — Open Enterprise Ontology, Studio & Governed AI Action Foundation" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp" width="100%">
  </picture>
</a>

<p><em>FDBase automatically adapts to Light &amp; Dark themes — pictured above: Native AI Agents operating on enterprise tables, files, and governed approval workflows with live source citations.</em></p>

</div>

---

## What is FDBase?

**FDBase** is the **Supabase for Forward Deployed Engineering (FDE)** — an open-source, self-hosted **Enterprise Data & Action Foundation** that combines **Palantir Foundry's Enterprise Ontology & Kinetic Action model** with **Supabase's standard-PostgreSQL simplicity** and an **AI-Native Zero-Trust Security Microkernel**.

Enterprise AI rarely fails because of LLM quality — it fails because company data is fragmented across ERPs, SQL databases, contract PDFs, and spreadsheets with no unified permission model, no safe writeback boundary, and no way to deploy vertical solutions without forking the platform.

FDBase solves this on **1 static Go 1.26+ binary (512 MB RAM) + 1 standard PostgreSQL 17 + 1 standard S3 object store (default RustFS or local)** — with zero Neo4j, zero Spark/Kafka, and zero vendor lock-in:

- **One `ontology.yaml` drives 5 surfaces simultaneously**: Define `ObjectType`, `LinkType`, `Interface`, OSP/PSP security policies, and Kinetic `ActionType` once — FDBase automatically compiles REST Query APIs, **Ontology-as-MCP** tools for AI Agents, zero-dep **Typed OSDK (TS / Python / Go)**, **L1 Tone IR Workshop** operational views (`ontology://` & `action://`), and **`fdbase eval`** sandboxed regression suites.
- **Unbypassable L1 Zero-Trust Security Microkernel**: Auth/RBAC/OIDC (`Principal.Attrs` ABAC envelope), Space ACL, zero-exposure secret custody (`0600 .master.key` Vault), dual-UID process isolation (`10001` / `10002`), SSRF egress firewall (`netsec`), LLM Gateway (`RunToken` + `local_only` + budgets), persistent HITL Approval Gate (CLI exit code `10`), immutable Audit Ledger, and Ed25519 signed updates are locked in Layer 1 — no plugin or AI Agent can ever bypass them.
- **Zero-Fork Turnkey Fit-Out (`.fdbpkg`) + Sacred L5 Tenant Overlay**: FDE teams deliver vertical industry solutions (foreign trade, manufacturing, finance, legal) as Ed25519-signed `.fdbpkg` bundles without ever forking `fdbased`. Customer customizations live in the top RFC 7396 **L5 Tenant Overlay** and are never overwritten during upgrades or rollbacks.
- **Start Lean as a Pure Data Base, Expand Only When Needed**: Choose between **`base`** (pure data, ontology, connectors & Studio), **`fde`** (full FDE fit-out & automation foundation), or **`workspace`** (adds the optional batteries-included office suite).

---

## Six Core v0.9.0 Pillars (Open Enterprise Ontology & Data Foundation)

| Pillar | What You Get Out of the Box |
| :--- | :--- |
| **1. Declarative Enterprise Ontology (`fdbase.ontology/v1`)** | Unify **native PG17 tables** (`tables` with immutable `fld_*` keys & cell lineage), **unstructured VFS assets** (contract PDFs/drawings via `fdb://`), and **external ERP projections** under strongly typed `ObjectType`, `LinkType` (`1:1`/`1:N`/`M:N`), and polymorphic `Interface` schemas. |
| **2. Kinetic `ActionType` + L1 HITL Approvals** | End raw AI SQL writes forever. Every business mutation runs through `expr` precondition validations, dry-run staging diffs, conditional **L1 HITL approval gates** (`requireApprovalWhen`), atomic commits, external writeback outbox dispatch, CloudEvents, and immutable audit trails. |
| **3. Enterprise Data Connectors (`fdbase.connector/v1`)** | Palantir OSv2-style **incremental cursor materialized projection** into PG17 with mandatory `source_system` / `source_pk` / `synced_at` lineage (never brittle live FDW JOINs). Built-in Go drivers (`postgres`, `rest_api` with SSRF guard, `mock_erp`) plus `ext/wire` v2 sidecars (`connector.sync_batch` / `connector.writeback`) for SAP, Kingdee, Yonyou, or custom ERPs. |
| **4. Dynamic Security (OSP Row Filter & PSP Field Masking)** | Beyond Space ACL, enforce **Object Security Policies (OSP)** compiled into parameterized SQL predicates against `Principal.Attrs`, and **Property Security Policies (PSP)** that strip confidential fields (e.g., cost prices, credit limits) before REST serialization or LLM MCP tool responses. |
| **5. Ontology-as-MCP & Typed OSDK Codegen** | Active ontology namespaces auto-register typed query, traversal, and action tools into Streamable HTTP MCP (with Cordis LIFO teardown). Run `fdbase ontology codegen --lang ts\|python\|go` to generate zero-dependency strongly typed business SDKs. |
| **6. Sandboxed AI Regression Testing (`fdbase eval`)** | Before shipping an FDE solution to production, run `fdbase eval run` against an isolated ephemeral `testkernel` PG17 sandbox to verify agent retrieval accuracy, validation rejections, HITL trigger fidelity, and zero OSP/PSP leakage. |

---

## Three Progressive Profiles (`base` · `fde` · `workspace`)

FDBase cleanly separates the **Enterprise Data & Action Foundation** from optional end-user office apps. Existing `minimal` and `enterprise` profiles remain 100% backward-compatible aliases.

| Profile (`FDBASE_PROFILE`) | Target Persona | Included Capabilities |
| :--- | :--- | :--- |
| **`base`** *(Core Data Foundation)* | Enterprise Architects, Backend & AI Agent Engineers (Supabase Core + Studio mental model) | L1 Security Microkernel + L2 Protocol Substrate + **FDBase Studio** + Core Data Engines (`ontology`, `connectors`, `tables`, `vfs`, `collab`, `devstudio`) + Streamable HTTP MCP / OpenAPI 3.1 / CLI. Zero heavy office UI clutter. |
| **`fde`** *(Turnkey Delivery Base)* | Forward Deployed Engineering Teams (Lightweight Open-Source Palantir Foundry) | Everything in `base` + `workflows` + optional `refinery` (OCR) / `ragpgvector` / `gitkb` + **`.fdbpkg` Signed Fit-Out Engine** + `fdbase-node` edge bridge + **L1 Tone IR Workshop** declarative views. |
| **`workspace`** *(Optional Office Suite)* | Teams wanting a single batteries-included self-hosted workspace | Everything in `fde` + optional official office plugins (**Hub AI Chat**, **AI Meetings**, **Projects**, **Agent Rooms**, heavy Tables Kanban/Form views, and IM **Channels**). |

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

## Four-Layer Architecture

See the full **[Top-Level System Architecture (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md)**, **[Layer 4 Turnkey Fit-Out Standard (`docs/FITOUT_STANDARD.md`)](docs/FITOUT_STANDARD.md)**, and **[Decision Ledger (`docs/DECISIONS.md`)](docs/DECISIONS.md)** for complete invariants.

```mermaid
flowchart TB
    subgraph L4["Layer 4 · Optional Workspace Suite & Independent FDE Fit-Outs (.fdbpkg + L5 Tenant Overlay)"]
        direction LR
        Apps["Optional Workspace Suite (Profile: workspace)<br/>Hub Chat · AI Meetings · Projects · AgentRooms · IM Channels · Electron Shell"]
        FitOuts["Independent FDE Industry Fit-Outs (.fdbpkg)<br/>ontology.yaml · evals/*.yaml · Tone IR Workshop · SKILL.md · app_&lt;slug&gt; Sidecars"]
    end

    subgraph L3["Layer 3 · Core Data Engines & FDBase Studio (Profile: base / fde · Zero Cross-Module SQL)"]
        direction LR
        Engines["Core Enterprise Data & Action Engines<br/>modules/ontology (Query · OSP/PSP · ActionType · MCP) · modules/connectors (Projection · Writeback)<br/>tables · vfs (kb) · collab · workflows · Optional: refinery · ragpgvector · gitkb"]
        Studio["FDBase Studio Control Plane (React 19 · Tone UI v1.3 · &lt; 200 KB gzip)<br/>Ontology Explorer · Action Workbench · Connectors &amp; Outbox · HITL Queue · Audit · MCP Playground"]
    end

    subgraph L2["Layer 2 · Locked Protocol Substrate (1 Standard Protocol · Free Implementations)"]
        Proto["pkg/extsdk SSOT: fdb:// · ManifestV2 · fdbase.ontology/v1 · fdbase.connector/v1 · Tone IR (ontology:// &amp; action://)<br/>Cordis Container/Scope (LIFO) · ext/wire v2 (WS/UDS/Streamable HTTP) · ext/fitout &amp; ext/overlay · OpenAPI 3.1 · fdbase-conformance"]
    end

    subgraph L1["Layer 1 · Locked Solid Microkernel (Zero Replacement Freedom · Unbypassable)"]
        Core["Standard PostgreSQL 17 (Dual DSN · Zero Hard pgvector) · Standard S3 BlobStore (Default RustFS / local) + os.Root<br/>Auth/RBAC/OIDC (Principal.Attrs) · Space ACL · .master.key Vault · Dual-UID 10001/10002 · netsec SSRF Guard<br/>LLM Gateway (RunToken/local_only/Budget) · HITL Approvals · Immutable Audit · Ed25519 Signed Updates"]
    end

    L4 --> L3
    L3 --> L2
    L2 --> L1
```

---

## Screenshots

### FDBase Studio, Governance & Optional Workspace Suite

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
  <summary><strong>Preview Optional Workspace Suite &amp; Mobile PWA (<code>FDBASE_PROFILE=workspace</code>)</strong></summary>
  <br />
  <table>
    <tr>
      <td width="50%" valign="top">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-dark.webp">
          <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp">
          <img alt="Native AI Agents" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/hub-ai-light.webp" width="100%">
        </picture>
        <p align="center"><strong>AI Agents Hub (Optional Workspace)</strong></p>
      </td>
      <td width="50%" valign="top">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-dark.webp">
          <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-light.webp">
          <img alt="AI Meeting Center" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/meetings-sync-light.webp" width="100%">
        </picture>
        <p align="center"><strong>AI Meeting Center (Optional Workspace)</strong></p>
      </td>
    </tr>
    <tr>
      <td width="50%" valign="top">
        <img alt="Tables Kanban Board" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/tables-kanban-light.webp" width="100%">
        <p align="center"><strong>Kanban View (Optional Workspace)</strong></p>
      </td>
      <td width="50%" valign="top">
        <img alt="Project Spaces" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/projects-space-light.webp" width="100%">
        <p align="center"><strong>Project Spaces &amp; White-Box Memory</strong></p>
      </td>
    </tr>
  </table>
  <div align="center">
    <img alt="FDBase Mobile-First PWA" src="https://raw.githubusercontent.com/fdbase/site/main/public/screenshots/mobile-showcase-390.webp" width="320">
    <p><sub>Mobile-first PWA for clearing urgent HITL approvals and inspecting records on the move.</sub></p>
  </div>
</details>

---

## Quick Start

### Option 1: Docker Compose (Fastest — 1 Minute)

```bash
git clone https://github.com/fdbase/fdbase.git
cd fdbase
cp .env.example .env
# Optional: choose FDBASE_PROFILE=base | fde | workspace (defaults to full compatibility)
make docker-up
```

Open **`http://localhost:8080`**. On first launch, FDBase opens `/setup` with a **Zero-API-Key interactive sandbox** and one-click presets for global and domestic LLM providers. Interactive API docs are at `http://localhost:8080/docs` and `/openapi.json`.

### Option 2: Native Local Development

**Prerequisites:** Go `1.26+`, Node.js `22 LTS`, pnpm `12+`, Docker (standard PostgreSQL 17 only).

```bash
make env-up            # Start PG17 bound to 127.0.0.1:5435
pnpm --dir web install # Install frontend dependencies
make dev-server        # Start Go control plane (:8080, auto-runs migrations)
make dev-web           # Start Vite dev server (:5173 -> :8080)
```

### Option 3: Ontology CLI, OSDK Codegen & Streamable HTTP MCP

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

## Production Delivery Modes, Edge & Desktop

FDBase never locks you into Docker and **never embeds PostgreSQL inside Electron**. Every server deployment mode runs the exact same static Go binary (`CGO_ENABLED=0`) + standard PG17 + standard S3:

| Delivery Mode | Target Scenario | Entry Point |
| :--- | :--- | :--- |
| **Docker Compose & App Stores** | Single-node servers, NAS, 1Panel / CasaOS, optional `refinery`, `observability`, and 2-node `ha` profiles | [`deploy/compose/docker-compose.prod.yml`](deploy/compose/docker-compose.prod.yml) · [`1panel`](deploy/stores/1panel/) · [`casaos`](deploy/stores/casaos/) |
| **Linux `systemd` + Pigsty PG17** | Bare-metal / VM production with dual-UID isolation (`10001`/`10002`) & external HA PostgreSQL | [`deploy/systemd/install.sh`](deploy/systemd/install.sh) · [`fdbased.service`](deploy/systemd/fdbased.service) |
| **Kubernetes Helm Chart** | Stateless horizontal autoscaling (HPA), Ingress, and external HA PostgreSQL dual-DSN | [`deploy/helm/fdbase/`](deploy/helm/fdbase/) |
| **OEM Appliance (ISO / Cloud-init)** | Pre-installed Debian 12 / Ubuntu 24.04 air-gapped appliances with per-device `.master.key` & custom `brand.json` | [`deploy/oem/README.md`](deploy/oem/README.md) |
| **FDBase Node / Edge (Rust)** | Headless on-prem compute & local filesystem bridge (`fdbase-node`) + 4-protocol local Agent Harness | [`fdbase/desktop` (`edge/`)](https://github.com/fdbase/desktop/tree/main/edge) |
| **FDBase Desktop (Optional Shell)** | Thin anti-RCE Electron multi-server shell (`contextIsolation` + `sandbox` + OS keychain, zero embedded PG17) | [`fdbase/desktop`](https://github.com/fdbase/desktop) |
| **FDBase iOS (Pure Native)** | Pure-native iOS (Swift 6 + SwiftUI) client with Tone UI v1.3, 14-block / 9-chart L1 Tone IR & GRDB offline cache | [`fdbase/ios`](https://github.com/fdbase/ios) |
| **FDBase Android (Pure Native)** | Pure-native Android (Kotlin 2 + Jetpack Compose) client with Tone UI v1.3, 14-block / 9-chart L1 Tone IR & Room offline cache | [`fdbase/android`](https://github.com/fdbase/android) |

### Multi-Repository Open-Source Ecosystem (`github.com/fdbase`)

| Repository | Role & Highlights |
| :--- | :--- |
| **`fdbase/fdbase`** *(this repo)* | Core server, L1/L2 protocols, 19 built-in L3 modules, Web Studio, `server/pkg/extsdk@v0.8.0`, TS/Python Wire SDKs, mobile contract SSOT (`docs/contracts/mobile/`) & `fdbase-conformance` |
| [`fdbase/desktop`](https://github.com/fdbase/desktop) | Cross-platform Electron thin shell (`< 3,000 LOC`) + native Rust `edge/` daemon (zero embedded PG17/Docker) |
| [`fdbase/ios`](https://github.com/fdbase/ios) | Pure-native iOS (Swift 6 + SwiftUI) client with native 14-block / 9-chart L1 Tone IR |
| [`fdbase/android`](https://github.com/fdbase/android) | Pure-native Android (Kotlin 2 + Jetpack Compose) client with native 14-block / 9-chart L1 Tone IR |
| [`fdbase/plugins`](https://github.com/fdbase/plugins) | 10 Gold-certified cloud code plugins (`v0.8.0`): 7 IM channels (`channel-bundle`) + 3 KB connectors (Feishu / Notion / Confluence) |
| [`fdbase/templates`](https://github.com/fdbase/templates) | 3 Gold zero-code business templates (`v0.8.0`) + 3 pure-JSON OKLCH Tone UI v1.3 themes |
| [`fdbase/registry`](https://github.com/fdbase/registry) | 17/17 Ed25519-signed catalog publishing `https://fdbase.com/registry/index.json` (+ `.sig`), private mirror & air-gap support |
| [`fdbase/site`](https://github.com/fdbase/site) | Official website (`https://fdbase.com`) & Cloudflare R2 edge gateway (`fdbase.com/releases/*` & `fdbase.com/registry/*`) |

---

## Engineering Highlights & Conformance

| Metric / Component | Verified Standard | Source of Truth |
| :--- | :--- | :--- |
| **Static Go Binaries** | `fdbased` (362-LOC declarative thin shell), `fdbase` CLI, `fdbase-conformance`, `fdbase-updater` (plus official plugins in `fdbase/plugins`) | [`server/cmd/`](server/cmd/) · [`fdbase/plugins`](https://github.com/fdbase/plugins) |
| **L1–L4 Architectural Ratchets** | **9 Go AST unidirectional boundary rules** + **zero cross-module SQL / FK lint** enforced in CI | [`server/internal/arch_boundary_test.go`](server/internal/arch_boundary_test.go) |
| **Conformance Certification** | 5 static & live suites: `host`, `manifest`, `fitout` (Gold/Silver), `openapi`, and **`ontology`** | [`server/cmd/fdbase-conformance/`](server/cmd/fdbase-conformance/) |
| **Frontend Performance Budget** | React 19 + Tone UI v1.3 (`@base-ui/react` + Tailwind v4) · main bundle gzip `≤ 200 KB` + HCI v2.0 guardrails | [`web/`](web/) |
| **Zero-Trust Security** | Non-root UID `10001` (`fdbased`) + lowered UID `10002` (`fdbase-agent`), `cap_drop: [ALL]`, `0600 .master.key`, `netsec` SSRF guard | [`Dockerfile`](Dockerfile) · [`AGENTS.md`](AGENTS.md) |
| **Multi-Node HA & Offline Supply Chain** | PG17 `LISTEN/NOTIFY` control bus + dual-layer Ed25519 signed `.fdbpkg` & release updates | [`server/internal/platform/ha/`](server/internal/platform/ha/) · [`docs/FITOUT_STANDARD.md`](docs/FITOUT_STANDARD.md) |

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
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | **Top-Level System Architecture**: L1–L5 freedom boundaries, Open Enterprise Ontology & 4-layer capability map |
| [FITOUT_STANDARD.md](docs/FITOUT_STANDARD.md) | **Layer 4 Turnkey Fit-Out Standard**: deterministic `.fdbpkg` signing, Dry-Run Diff, L5 Tenant Overlay protection |
| [DECISIONS.md](docs/DECISIONS.md) | Append-only Architecture Decision Ledger & deep ADR index |
| [PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md) | Open protocol contracts (`fdb://`, `ManifestV2`, `ext/wire` v2, Tone IR, Cordis `Scope`) |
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
