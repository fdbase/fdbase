<div align="center">

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/fdbase-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="brand/fdbase-wordmark-light.svg">
    <img alt="FDBase" src="brand/fdbase-wordmark-light.svg" height="60">
  </picture>
</a>

<h3>100% 免费开源的全球企业级私有 AI 工作台</h3>

<p>
  <strong>空间网盘 &times; AI 多维业务表 &times; 满血原生 AI 员工 &times; AI 会议中心 &times; 人机协同拍板与治理</strong>
  <br />
  100% Apache-2.0 彻底开源 · 双端双语零闪烁免费白标 · 彻底解耦 Docker 的静态 Go 单二进制 + PostgreSQL 17 · 512&nbsp;MB 内存即可运行
</p>

<p>
  <a href="https://fdbase.com"><strong>官方网站</strong></a> &middot;
  <a href="https://box.fdbase.com"><strong>在线工作台</strong></a> &middot;
  <a href="https://learn.fdbase.com"><strong>FDE 课程中心</strong></a> &middot;
  <a href="docs/DEV_AND_RELEASE.md"><strong>运维与开发文档</strong></a> &middot;
  <a href="docs/openapi.json"><strong>OpenAPI 3.1</strong></a> &middot;
  <a href="README.md"><strong>English</strong></a>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-006fca?style=flat-square" alt="Apache-2.0 协议"></a>
  <a href="https://github.com/realchendahuang/fdbase/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/realchendahuang/fdbase/ci.yml?branch=main&style=flat-square&label=CI" alt="CI 构建状态"></a>
  <a href="https://github.com/realchendahuang/fdbase/stargazers"><img src="https://img.shields.io/github/stars/realchendahuang/fdbase?style=flat-square&color=006fca" alt="GitHub Stars"></a>
  <a href="https://github.com/realchendahuang/fdbase/network/members"><img src="https://img.shields.io/github/forks/realchendahuang/fdbase?style=flat-square" alt="GitHub Forks"></a>
  <a href="https://github.com/realchendahuang/fdbase/issues"><img src="https://img.shields.io/github/issues/realchendahuang/fdbase?style=flat-square" alt="GitHub Issues"></a>
  <a href="https://github.com/realchendahuang/fdbase/commits/main"><img src="https://img.shields.io/github/last-commit/realchendahuang/fdbase?style=flat-square" alt="最近提交"></a>
</p>

<p>
  <img src="https://img.shields.io/badge/Go-1.26+-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.26+">
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black" alt="React 19">
  <img src="https://img.shields.io/badge/PostgreSQL-17%20%2B%20pgvector-4169E1?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL 17 + pgvector">
  <img src="https://img.shields.io/badge/OpenAPI-3.1%20(263%20paths)-6BA539?style=flat-square&logo=openapiinitiative&logoColor=white" alt="OpenAPI 3.1">
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP-09090b?style=flat-square" alt="Streamable HTTP MCP">
  <img src="https://img.shields.io/badge/White--Label-100%25%20Free-006fca?style=flat-square" alt="免费商业白标">
</p>

<br />

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/public/screenshots/hub-ai-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="site/public/screenshots/hub-ai-light.webp">
    <img alt="FDBase AI 员工工作台实机截图" src="site/public/screenshots/hub-ai-light.webp" width="100%">
  </picture>
</a>

<p><em>自动跟随系统深/浅色主题 — 上图为原生 AI 员工直连空间资料库、业务表与会议纪要，实时渲染数据表、Mermaid 流程图与来源溯源锚点。</em></p>

</div>

---

## 什么是 FDBase？

**FDBase** 致力于打造国内外与跨境出海通吃的**全球企业级私有 AI 工作台**与 **Supabase-like 全栈 AI 开发基座**。

企业无需再拼凑网盘、多维表、AI 聊天套壳、会议录音转写、审批流与自动化平台。FDBase 用一套**原生静态 Go 1.26+ 微核**与 **PostgreSQL 17（`pgvector`）**，将文件、数据、AI 员工与企业治理原生融为一体：

- **零企业版阉割 & 零白标付费墙**：100% Apache-2.0 彻底开源，内置服务端直注零闪烁（Zero-FOUC）双语 [`brand.json`](brand/brand.json) 免费商业白标，面向集成商、OEM 与私有化团队零门槛商用。
- **彻底解耦 Docker，极致轻量**：原生静态 Go 二进制（`CGO_ENABLED=0`）+ React 19 Tone UI（主包 gzip `< 100 KB`）+ PostgreSQL 17；4 种生产形态（Docker Compose、Linux `systemd` + Pigsty、Kubernetes Helm、OEM 一体机）100% 同源运行，桌面端严禁内嵌数据库。
- **满血原生 AI 员工 + 硬核安全护栏**：内建 `pi`（Tier 1）与 ACP/Codex/`omp`（Tier 2）Agent 引擎，配合双 UID 进程隔离（`10001` / `10002`）、0 内存持久化 HITL 审批门禁、纯 HTTP 零 DB `fdbase` CLI 与 Streamable HTTP MCP。

---

## 核心能力一览

| 核心模块 | 开箱即用能力 |
| :--- | :--- |
| **满血原生 AI 员工** | 直连授权空间资料库、业务表与会议记录；原生渲染 Markdown 表格、Mermaid 流程图、工具调用时间线、多 AI 群聊编排与可点击来源锚点。 |
| **AI 多维业务表** | 14 类强类型字段（多币种锁汇率、进度条、关联、公式等），支持 `⌘C`/`⌘V` 批量粘贴、表格 / 看板 / 收集表多视图、底栏实时汇总与文档抽表暂存 Diff 核验。 |
| **AI 会议中心** | 音字波形实时同步、跳过静音、说话人占比与一键改名、点击逐字稿听原声、以及 5 套结构化会议纪要模板。 |
| **待我拍板（HITL 审批）** | 高风险 AI 工具执行与自动流程变更自动落盘挂起，按风险等级排队展示变更前后 Diff、快捷键批量处理（`J`/`K`/`A`/`R`）与完整审计时间线。 |
| **可视化自动流程** | 串联领域事件（`CloudEvents`）、定时任务、入站 Webhook、条件分支、多国节假日规则、知识检索、AI 节点与保存前一键 Dry-Run 模拟。 |
| **项目空间与白盒记忆** | 透明宿主机 VFS（路径与符号链接逃逸防护）、按项目聚合资料/表/里程碑、人工采纳的白盒记忆（`.fdbase/MEMORY.md`）、Git 与主流云盘连接器。 |
| **开发与生态（CLI & MCP）** | 内置 Streamable HTTP MCP 服务端与在线 OpenAPI 3.1 调试台（`263 Paths` / `332 Operations`）、纯 HTTP 零 DB `fdbase` CLI、API 密钥、Webhooks 与声明式 `SQPKG` 行业套件。 |
| **老板看板与系统控制面** | 多厂商 LLM 网关路由（全球 + 国产一键预设）、多币种 Token 账本与本地算力分流监控、双 DSN PG17 `LISTEN/NOTIFY` 多机高可用、RBAC 权限与免费双语白标。 |

---

## 实机软件截图

### 核心工作台

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="site/public/screenshots/hub-ai-dark.webp">
        <source media="(prefers-color-scheme: light)" srcset="site/public/screenshots/hub-ai-light.webp">
        <img alt="AI 员工工作台" src="site/public/screenshots/hub-ai-light.webp" width="100%">
      </picture>
      <p align="center"><strong>AI 员工工作台（浅 / 深色自适应）</strong><br /><sub>直连空间文档与业务表，原生渲染表格、Mermaid 流程图与来源溯源。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="AI 多维业务表" src="site/public/screenshots/tables-grid-light.webp" width="100%">
      <p align="center"><strong>AI 多维业务表 · 表格视图</strong><br /><sub>14 类强类型字段、批量粘贴、底栏汇总与 AI 文档抽表 Diff 核验。</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="site/public/screenshots/meetings-sync-dark.webp">
        <source media="(prefers-color-scheme: light)" srcset="site/public/screenshots/meetings-sync-light.webp">
        <img alt="AI 会议中心" src="site/public/screenshots/meetings-sync-light.webp" width="100%">
      </picture>
      <p align="center"><strong>AI 会议中心（浅 / 深色自适应）</strong><br /><sub>音字波形同步、跳过静音、说话人统计与 5 套结构化纪要模板。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="待我拍板风险审批台" src="site/public/screenshots/approvals-workbench-light.webp" width="100%">
      <p align="center"><strong>待我拍板（HITL 高风险审批）</strong><br /><sub>按风险等级排队，直观对比变更前后 Diff 与完整执行载荷。</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img alt="可视化自动流程画布" src="site/public/screenshots/workflows-canvas-light.webp" width="100%">
      <p align="center"><strong>可视化自动流程画布</strong><br /><sub>领域事件触发、知识检索、条件分支、审批门禁与保存前 Dry-Run 模拟。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="业务表看板视图" src="site/public/screenshots/tables-kanban-light.webp" width="100%">
      <p align="center"><strong>业务表 · 看板视图</strong><br /><sub>与电子表格共享底层 Schema，按交付阶段分组并自动汇总金额。</sub></p>
    </td>
  </tr>
</table>

### 治理看板、开放生态与移动端 PWA

<table>
  <tr>
    <td width="50%" valign="top">
      <img alt="开发与生态 MCP 调试台" src="site/public/screenshots/devstudio-mcp-light.webp" width="100%">
      <p align="center"><strong>开发与生态 · MCP &amp; OpenAPI 调试台</strong><br /><sub>在线试跑 MCP 工具与 REST 接口，一键复制 cURL / TS / Python / Go / <code>mcp.json</code>。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="老板看板" src="site/public/screenshots/dashboard-exec-light.webp" width="100%">
      <p align="center"><strong>老板看板（Executive Cockpit）</strong><br /><sub>全员 Token 账本、缓存命中省钱、本地算力分流、审批耗时与异常雷达。</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img alt="项目空间" src="site/public/screenshots/projects-space-light.webp" width="100%">
      <p align="center"><strong>项目空间与白盒记忆</strong><br /><sub>按项目聚合文档、业务表、里程碑与人工采纳的白盒记忆提案。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img alt="系统设置与免费白标" src="site/public/screenshots/settings-control-plane-light.webp" width="100%">
      <p align="center"><strong>系统控制面与免费双语白标</strong><br /><sub>健康遥测、多模型网关路由、ASR 诊断、成员 RBAC 与零闪烁换标。</sub></p>
    </td>
  </tr>
</table>

<details>
  <summary><strong>展开查看移动端 Mobile-First PWA（390px 触屏实机界面）</strong></summary>
  <br />
  <div align="center">
    <img alt="FDBase 移动端 PWA" src="site/public/screenshots/mobile-showcase-390.webp" width="320">
    <p><sub>免安装应用商店，手机浏览器即开即用：外出回听会议原声、拍照/语音速记，并随时一键拍板高风险审批。</sub></p>
  </div>
</details>

---

## 快速开始（Quick Start）

### 方式一：Docker Compose 一键启动（推荐，1 分钟跑起来）

```bash
git clone https://github.com/realchendahuang/fdbase.git
cd fdbase
cp .env.example .env
make docker-up
```

启动后访问 **`http://localhost:8080`**。首次空库将自动进入 `/setup` 引导，内置**零 API Key 体验样板沙盒**与全球 / 国产主流大模型一键预设卡片；交互式 API 文档位于 `http://localhost:8080/docs` 与 `/openapi.json`。

### 方式二：源码本地开发（基础设施容器化 + 业务原生跑）

**环境要求**：Go `1.26+`、Node.js `22 LTS`、pnpm `12+`、Docker（仅用于拉起 PostgreSQL 17）。

```bash
# 1. 启动 PostgreSQL 17 + pgvector（固定映射本机 127.0.0.1:5435，避免与 5432 冲突）
make env-up

# 2. 安装前端依赖
pnpm --dir web install

# 3. 启动 Go 控制面（默认 :8080，自动执行微核与 8 大模块迁移）
make dev-server

# 4. 启动前端 Vite 开发服（:5173，自动代理 /api 与 /docs 到 :8080）
make dev-web
```

### 方式三：CLI 与 Streamable HTTP MCP 接入

```bash
# 纯 HTTP 零 DB 静态 CLI（超 12 KB 自动落盘，触发 HITL 审批返回退出码 10）
fdbase auth login --server https://box.fdbase.com
fdbase table query --space ops --table orders --limit 20

# 原生 Streamable HTTP MCP 端点（可直接接入 Claude Desktop / Cursor / Windsurf 等）
# https://box.fdbase.com/api/v1/mcp
```

---

## 4 大生产交付形态 + 轻桌面端

FDBase 坚持**彻底解耦 Docker** 且**严禁在桌面端内嵌 PostgreSQL**，同一份静态 Go 内核 100% 同源产出 4 种服务端交付形态并配套轻量桌面端：

| 交付形态 | 适用场景 | 入口配置 / 文档 |
| :--- | :--- | :--- |
| **Docker Compose & 应用商店** | 单机服务器、NAS、1Panel / CasaOS 一键装，支持 `refinery` / `observability` / 双机 `ha` Profiles | [`deploy/compose/docker-compose.prod.yml`](deploy/compose/docker-compose.prod.yml) · [`1panel`](deploy/stores/1panel/) · [`casaos`](deploy/stores/casaos/) |
| **Linux 裸机 `systemd` + Pigsty** | 脱离容器的 Linux 生产宿主机，双 UID 隔离（`10001`/`10002`）与外置 Pigsty PG17 高可用黄金搭档 | [`deploy/systemd/install.sh`](deploy/systemd/install.sh) · [`fdbased.service`](deploy/systemd/fdbased.service) |
| **Kubernetes Helm Chart** | 云原生多副本无状态部署、HPA 自动伸缩、Ingress 与外置双 DSN 高可用 PG | [`deploy/helm/fdbase/`](deploy/helm/fdbase/) |
| **OEM 软硬一体机（Cloud-init）** | Debian 12 / Ubuntu 24.04 预装镜像，首次开机生成每机唯一 `.master.key` 并注入 OEM `brand.json` | [`deploy/oem/README.md`](deploy/oem/README.md) |
| **FDBase Desktop（Electron）** | 防 RCE 轻桌面多服安全壳（`contextIsolation` + `sandbox` + OS 钥匙串）+ 可选本地算力节点 | [`desktop/README.md`](desktop/README.md) |

---

## 系统架构

```mermaid
flowchart TB
    subgraph Clients["多端工作面"]
        Web["Web OS & Mobile-First PWA<br/>(React 19 · Tone UI · en/zh-CN · 零闪烁白标)"]
        Desktop["FDBase Desktop<br/>(防 RCE Electron 安全壳 · 零内嵌 PG · 本地算力节点)"]
        CLIMCP["fdbase CLI & 外部 MCP 客户端<br/>(纯 HTTP · Streamable HTTP MCP · OpenAPI 3.1)"]
    end

    subgraph ControlPlane["L1 · Go 1.26+ 微核控制面 (fdbased)"]
        Core["微核核心域（29 张表）<br/>Auth · Brand · KB · 模型网关 · 多维表 · 会话 · HITL 审批 · 内置通道"]
        Ext["统一扩展平面（internal/ext + pkg/extsdk）<br/>fdbase-extension.json · fdb:// URI · CloudEvents · Go AST 边界守卫"]
        Modules["8 大官方独立可选模块（26 张表 · 零跨模块互导）<br/>collab · projects · agentrooms · workflows · meetings · gitkb · cloudassets · devstudio"]
        Core --- Ext --- Modules
    end

    subgraph Runtime["L2 · 满血 Agent 隔离与开放生态"]
        Agent["原生 Agent 引擎<br/>Tier 1: pi · Tier 2: ACP / Codex / omp<br/>双 UID 隔离 (10001 / 10002) & 本地算力节点"]
        Channels["开放消息通道 & SQPKG 生态<br/>3 核心内置: 飞书 / 企微 / 企业邮箱<br/>7 官方 Sidecar: Slack · TG · 钉钉 · 微信 ClawBot · Discord · WhatsApp · Teams"]
    end

    subgraph Data["L0 · 单库分层存储与多机高可用"]
        PG["PostgreSQL 17 + pgvector (halfvec)<br/>双 DSN (Pooled + Direct) · LISTEN/NOTIFY HA 总线 · 55+ 标准业务表"]
    end

    Clients -->|"HTTPS / OpenAPI 3.1 (263 paths) / Leader-Tab SSE"| ControlPlane
    ControlPlane -->|"Harness RPC / 纯 HTTP CLI"| Agent
    ControlPlane -->|"Reverse-WS / JSON-RPC 2.0 / HMAC Webhook"| Channels
    ControlPlane -->|"双 DSN"| PG
```

### 开放扩展标准与官方认证

为破解纯 Apache-2.0 免费白标易被魔改分裂的难题，FDBase 制定了 **`FDBase Extension Architecture v1.0`** 并配套开源自动化一致性测试器 **`fdbase-conformance`**：

- **3 大核心内置通道**：飞书（`larkws`）、企业微信（`openws`）、全球企业邮箱（IMAP/SMTP + Gmail/M365 XOAUTH2）。
- **7 大官方 Tier C 独立通道插件**：Slack、Telegram、钉钉、微信 ClawBot（1v1 合规）、Discord、WhatsApp Business Cloud、Microsoft Teams（[`plugins/`](plugins/README.md)），既保微核轻量又实现风控 100% 物理隔离。
- **2 套官方纯声明式 `SQPKG` 行业套件**：`trade-quote-starter`（外贸全链路报价与单证）、`sales-crm-starter`（SMB 销售线索与商机漏斗）——禁含可执行二进制，强制执行 `SKILL.md` 社工投毒静态安检。
- **双认证体系**：全部 9 份官方清单均通过 `fdbase-conformance manifest`（**9/9 Gold**），宿主部署可通过 `fdbase-conformance host` 执行 12 项一致性校验。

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

## 工程指标一览

| 维度 | 实测落地指标 | 真源路径 |
| :--- | :--- | :--- |
| **4 个独立静态 Go 二进制** | `fdbased`、`fdbase` CLI、`fdbase-conformance`、`fdbase-channel-plugin` | [`server/cmd/`](server/cmd/) · [`plugins/cmd/`](plugins/cmd/) |
| **HTTP / OpenAPI 契约** | OpenAPI `3.1.0` — **263 Paths / 332 Operations**（由 Huma v2 + Chi 自动导出） | [`docs/openapi.json`](docs/openapi.json) |
| **架构边界门禁** | Go AST 守卫强制 7 条单向依赖红线，8 大模块严禁跨模块直接 `import` | [`server/internal/arch_boundary_test.go`](server/internal/arch_boundary_test.go) |
| **前端体积与视觉规范** | React 19 + `@base-ui/react` + Tailwind CSS v4 · 主包 gzip **< 100 KB**（CI 红线 `≤ 200 KB`） | [`web/`](web/) |
| **双 UID 安全隔离** | 控制面非 root `10001`（独占 `0600 .master.key`）+ Agent 降权 `10002` + `cap_drop: [ALL]` | [`Dockerfile`](Dockerfile) · [`AGENTS.md`](AGENTS.md) |
| **零开销多机高可用** | PG17 `LISTEN/NOTIFY` 低频控制信令总线（`≤ 8 KB`）+ HMAC 节点鉴权 + `owner_node` SSE 反代 | [`server/internal/platform/ha/`](server/internal/platform/ha/) |

---

## 仓库结构与文档导航

<details>
  <summary><strong>展开查看完整仓库结构</strong></summary>

```text
fdbase/
├── server/                 # Go 1.26+ 微核控制面、CLI、一致性认证器与公开 extsdk
│   ├── cmd/                # fdbased / fdbase / fdbase-conformance
│   ├── pkg/extsdk/         # 零 internal 依赖公开 Go SDK（Manifest / fdb:// / CloudEvents / Card IR）
│   └── internal/           # platform/ · ext/ · core/ · modules/ (8 大模块) · harness/ · spaces/ · storage/
├── web/                    # React 19 + Tone UI (@base-ui/react + Tailwind v4) Web OS & PWA
├── desktop/                # 防 RCE 轻桌面多服安全壳 + 可选本地算力节点（零内嵌 PG17）
├── plugins/                # 7 大官方 Tier C 通道插件 + 2 套 Tier A 纯声明式 SQPKG 行业套件
├── deploy/                 # 生产 Compose / 1Panel & CasaOS / systemd+Pigsty / Helm / OEM Cloud-init
├── brand/                  # 官方同心双弧品牌资产、认证徽章与默认白标 brand.json 模板
├── site/                   # FDBase 官网源码（https://fdbase.com）
└── docs/                   # DEV_AND_RELEASE.md 运维指南与自动导出的 openapi.json
```

</details>

| 文档 | 内容说明 |
| :--- | :--- |
| [DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md) | 本机开发调试、端口/双 UID/双 DSN 硬契约、CI 门禁与多形态发版 SOP |
| [AGENTS.md](AGENTS.md) | 面向贡献者与 AI 编程助手的强制基础设施红线与工程纪律 |
| [docs/openapi.json](docs/openapi.json) | 由 `make openapi` 自动导出的完整 OpenAPI 3.1.0 接口契约 |
| [brand/BRAND_GUIDELINES.md](brand/BRAND_GUIDELINES.md) | 品牌几何真源、Tone UI 色彩字体规范、认证徽章与免费 `brand.json` 白标模板 |
| [desktop/README.md](desktop/README.md) | 轻量 Electron 安全壳隔离模型、多服连接与本地算力节点指南 |
| [plugins/README.md](plugins/README.md) | 7 大官方通道 Sidecar 插件与 2 套纯声明式 `SQPKG` 行业套件 |
| [deploy/oem/README.md](deploy/oem/README.md) | OEM 软硬一体机 Cloud-init 预装与首次开机安全初始化指南 |

---

## 本地校验与一致性认证

```bash
make check            # Go 静态检查与单测 + AST 边界守卫 + Web 类型/Lint/格式门禁
make build            # 构建前端生产包 + 4 个静态 Go 二进制
make verify-deploy    # 校验 Compose / 应用商店模板 / systemd (--dry-run) / Helm Chart
make conformance      # 校验全部 9 份官方插件与 SQPKG 清单（目标 9/9 Gold）

# 对运行中的 fdbased 执行 FDBase Compatible 宿主 12 项一致性认证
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

## 参与贡献

欢迎任何形式的社区贡献 —— 无论是提交 Bug 反馈、完善文档，还是基于 `FDBase Channel Plugin Protocol v1.0` 开发新的消息通道插件与垂直行业 `SQPKG` 套件：

1. 提交 PR 前请先阅读 [AGENTS.md](AGENTS.md) 与 [docs/DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md)。
2. 确保本地通过 `make check`（如涉及部署或插件清单，同步运行 `make verify-deploy` / `make conformance`）。
3. 前往 [Issues](https://github.com/realchendahuang/fdbase/issues) 发起讨论或直接提交 [Pull Request](https://github.com/realchendahuang/fdbase/pulls)。

---

## 开源协议与声明

- 本项目代码基于 **[Apache License 2.0](LICENSE)** 100% 永久免费开源，支持免费商业使用与双端免费商业白标。
- 第三方依赖许可证与商标归属详见 [NOTICE](NOTICE)。

<div align="center">
  <br />
  <p>由 <a href="https://github.com/realchendahuang"><strong>陈大黄 (realchendahuang)</strong></a> 用心打造。</p>
  <p>如果 FDBase 帮到了你或你的团队，欢迎顺手点一个 <strong>&#11088; Star</strong> 支持开源！</p>
</div>
