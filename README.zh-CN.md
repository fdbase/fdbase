<div align="center">

<a href="https://fdbase.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/fdbase-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="brand/fdbase-wordmark-light.svg">
    <img alt="FDBase" src="brand/fdbase-wordmark-light.svg" height="60">
  </picture>
</a>

<h3>100% 免费开源的开放协议企业级 AI 基座与私有工作台</h3>

<p>
  <strong>开放协议 &times; 极薄不可变安全微核 &times; 万物皆插件</strong>
  <br />
  空间网盘 · AI 多维业务表 · 满血原生 AI 员工 · AI 会议中心 · 人机协同审批 — 官方套件与第三方基于同一开放协议平权共建
  <br />
  100% Apache-2.0 彻底开源 · 双端双语零闪烁免费白标 · 彻底解耦 Docker 的静态 Go 单二进制 + 标准 PostgreSQL 17 · 512&nbsp;MB 内存即可运行
</p>

<p>
  <a href="https://fdbase.com"><strong>官方网站</strong></a> &middot;
  <a href="https://box.fdbase.com"><strong>在线工作台</strong></a> &middot;
  <a href="https://learn.fdbase.com"><strong>FDE 课程中心</strong></a> &middot;
  <a href="docs/ARCHITECTURE.md"><strong>顶层系统架构</strong></a> &middot;
  <a href="docs/PLUGIN_ARCHITECTURE.md"><strong>插件化宪法</strong></a> &middot;
  <a href="plugins/README.md"><strong>官方插件</strong></a> &middot;
  <a href="docs/README.md"><strong>文档目录</strong></a> &middot;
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
  <img src="https://img.shields.io/badge/PostgreSQL-17-4169E1?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL 17">
  <img src="https://img.shields.io/badge/OpenAPI-3.1%20(280%20paths)-6BA539?style=flat-square&logo=openapiinitiative&logoColor=white" alt="OpenAPI 3.1">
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

**FDBase** 致力于打造国内外与跨境出海通吃的**全球企业级私有 AI 工作台**与 **Supabase-like 开放协议 AI 开发基座**。

企业无需再拼凑互不联通的网盘、多维表、AI 聊天套壳、会议转写、审批流与自动化平台。FDBase 以**「开放协议 × 极薄不可变安全微核 × 万物皆插件」**为核心架构（详见 [《FDBase 开放基座与插件化架构宪法》](docs/PLUGIN_ARCHITECTURE.md)），用一套**原生静态 Go 1.26+ 安全微核**与**标准 PostgreSQL 17**，把企业数据主权、AI 员工执行与业务可扩展性统一在一起：

- **借鉴 DeepSeek Harness (`dsh`) / Cordis 时空可组合性，万物皆插件**：所有业务形态（文件空间、Git 仓库、多维业务表、AI 会议、对话、项目协作、自动流程、消息通道与行业套件）均定位为**无特权第一方插件**，与第三方插件共享同一开放协议（`fdbase.ext/v1`、`fdb://` URI、CloudEvents 与 UI 槽位），支持声明式依赖图（`provides`/`requires`）、`Scope` 自动卸载回滚与 `Profile`/`Bundle` 按需裁剪装配。
- **坚守企业多租户安全微核红线，绝不交权**：与单机开发者 Harness 不同，FDBase 将身份认证 / RBAC / Space 隔离、零暴露主密钥托管（`0600 .master.key`）、双 UID 进程隔离（`10001` / `10002`）、LLM 网关与账本、0 内存持久化 HITL 审批门禁（CLI 退出码 10）固化在极薄安全微核中，任何插件均不可覆写或绕过。
- **「原生存储 + 原生 Agent Tool」，告别“一切皆切片进向量库”**：文件、代码仓、多维表、会议逐字稿、对话轨迹、项目记忆与协作图谱各自按最自然的数据结构原生存储、原生精确检索、由原生 Agent Tool 直接消费；**切片向量 RAG（`document_chunks` / `pgvector`）与文档精炼（Refinery/OCR）降级为可选下游事件订阅插件**——不装也能在纯标准 PG17 上 100% 正常运行。
- **零企业版阉割 & 彻底解耦 Docker**：100% Apache-2.0 永久开源，内置服务端直注零闪烁（Zero-FOUC）双语 [`brand.json`](brand/brand.json) 免费商业白标；静态 Go 二进制（`CGO_ENABLED=0`）+ React 19 Tone UI（主包 gzip 约 `101 KB`，CI 红线 `≤ 200 KB`）+ Rust `edge/` 端侧边车，4 种服务端形态 100% 同源运行，桌面端严禁内嵌 PostgreSQL。

---

## 核心能力一览

以下能力已作为官方旗舰工作台套件交付，并正按 [架构宪法](docs/PLUGIN_ARCHITECTURE.md) 收口为同一开放协议下的无特权第一方插件族：

| 核心能力 | 开箱即用体验 |
| :--- | :--- |
| **满血原生 AI 员工** | 直连授权空间资料库、业务表与会议记录；原生渲染 Markdown 表格、Mermaid 流程图、工具调用时间线、多 AI 群聊编排与可点击 `fdb://` 来源锚点。 |
| **AI 多维业务表** | 14 类强类型字段（多币种锁汇率、进度条、关联、公式等），支持 `⌘C`/`⌘V` 批量粘贴、表格 / 看板 / 收集表多视图、底栏实时汇总与文档抽表暂存 Diff 核验。 |
| **AI 会议中心** | 音字波形实时同步、跳过静音、说话人占比与一键改名、点击逐字稿听原声、以及 5 套结构化会议纪要模板。 |
| **待我拍板（HITL 审批）** | 高风险 AI 工具执行与自动流程变更自动落盘挂起，按风险等级排队展示变更前后 Diff、快捷键批量处理（`J`/`K`/`A`/`R`）与完整审计时间线。 |
| **可视化自动流程** | 串联领域事件（`CloudEvents`）、定时任务、入站 Webhook、条件分支、多国节假日规则、知识检索、AI 节点与保存前一键 Dry-Run 模拟。 |
| **项目空间与白盒记忆** | 透明宿主机 VFS（路径与符号链接逃逸防护）、按项目聚合资料/表/里程碑、人工采纳的白盒记忆（`.fdbase/MEMORY.md`）、Git 与主流云盘连接器。 |
| **开发与生态（CLI & MCP）** | 内置 Streamable HTTP MCP 服务端与在线 OpenAPI 3.1 调试台（`280 Paths` / `347 Operations`）、纯 HTTP 零 DB `fdbase` CLI、API 密钥、Webhooks 与声明式 `SQPKG` 行业套件。 |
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
# 1. 启动 PostgreSQL 17（当前 v0.3.0 默认镜像含 pgvector，正按架构宪法解耦为可选插件；固定映射本机 127.0.0.1:5435）
make env-up

# 2. 安装前端依赖
pnpm --dir web install

# 3. 启动 Go 控制面（默认 :8080，自动执行数据库迁移）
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

## 4 大生产交付形态 + 轻桌面端与边缘节点

FDBase 坚持**彻底解耦 Docker** 且**严禁在桌面端内嵌 PostgreSQL**，同一份静态 Go 内核 100% 同源产出 4 种服务端交付形态，并配套超薄安全桌面壳与 Rust 边缘算力节点：

| 交付形态 | 适用场景 | 入口配置 / 文档 |
| :--- | :--- | :--- |
| **Docker Compose & 应用商店** | 单机服务器、NAS、1Panel / CasaOS 一键装，支持可选 `refinery` / `observability` / 双机 `ha` Profiles | [`deploy/compose/docker-compose.prod.yml`](deploy/compose/docker-compose.prod.yml) · [`1panel`](deploy/stores/1panel/) · [`casaos`](deploy/stores/casaos/) |
| **Linux 裸机 `systemd` + Pigsty** | 脱离容器的 Linux 生产宿主机，双 UID 隔离（`10001`/`10002`）与外置 Pigsty PG17 高可用黄金搭档 | [`deploy/systemd/install.sh`](deploy/systemd/install.sh) · [`fdbased.service`](deploy/systemd/fdbased.service) |
| **Kubernetes Helm Chart** | 云原生多副本无状态部署、HPA 自动伸缩、Ingress 与外置双 DSN 高可用 PG | [`deploy/helm/fdbase/`](deploy/helm/fdbase/) |
| **OEM 软硬一体机（Cloud-init）** | Debian 12 / Ubuntu 24.04 预装镜像，首次开机生成每机唯一 `.master.key` 并注入 OEM `brand.json` | [`deploy/oem/README.md`](deploy/oem/README.md) |
| **FDBase Desktop（Electron）** | 超薄防 RCE 多服渲染壳（`contextIsolation` + `sandbox` + OS 钥匙串，零内嵌 PG17）+ 配套 Rust `fdbase-edge` 边车 | [`desktop/README.md`](desktop/README.md) |
| **FDBase Edge / Node（Rust）** | 4 协议本地 Agent Harness（`pi_rpc` / `codex_app_server` / `claude_byok` / `acp_stdio`）、双轨录音与无头独立算力节点 `fdbase-node` | [`edge/Cargo.toml`](edge/Cargo.toml) |

---

## 系统架构：开放协议 × 极薄安全微核 × 万物皆插件

完整的架构第一性原理、安全微核边界、Cordis/DSH 落地对照与分波次重构路线见 **[《FDBase 开放基座与插件化架构宪法》](docs/PLUGIN_ARCHITECTURE.md)**。

```mermaid
flowchart TB
    subgraph Surfaces["L3 · 统一开放消费面（多端同协议）"]
        Web["Web OS & Mobile-First PWA<br/>(React 19 · Tone UI · UI Shell 槽位协议 · 零闪烁白标)"]
        DesktopEdge["FDBase Desktop + Rust Edge<br/>(防 RCE Electron 安全壳 · fdbase-edge / fdbase-node · 4 协议本地 Harness)"]
        CLIMCP["fdbase CLI & 外部 MCP 客户端<br/>(纯 HTTP · Streamable HTTP MCP · OpenAPI 3.1)"]
    end

    subgraph Plugins["L2 · 5 大可变插件族（官方第一方插件与第三方同协议平权）"]
        Knowledge["1. 资产与知识形态插件（原生存储 + 原生 Tool）<br/>vfs · git · tables · meetings · chat · projects · collab"]
        OptIndex["2. 可选下游精炼与索引插件（异步订阅 CloudEvents · 零内核强依赖）<br/>ext-refinery (PDF/OCR) · ext-rag-pgvector (切片向量语义搜索)"]
        Ecosystem["3-5. Harness / 通道 / 编排与应用插件<br/>Agent Harness · 飞书/企微/邮箱 + 7 官方 Sidecar · Workflows · SQPKG · L1/L2 Apps"]
        Knowledge -.->|"单向异步事件<br/>(resource.upserted)"| OptIndex
    end

    subgraph Kernel["L1 · 极薄不可变安全微核（5 大不变原语 · 插件绝不可覆写或绕过）"]
        CorePrimitives["1. 信任与隔离（Auth/RBAC/Space ACL · 0600 .master.key · Brand · 双 UID 10001/10002）<br/>2. 统一寻址 fdb://&lt;space&gt;/&lt;provider&gt;/&lt;kind&gt;/&lt;id&gt; &nbsp;|&nbsp; 3. Cordis 式插件容器（provides/requires + Scope 回滚）<br/>4. 不可变领域事件总线（CloudEvents v1.0） &nbsp;|&nbsp; 5. LLM 网关 + Tool/MCP 调度 + 0 内存 HITL 审批"]
    end

    subgraph Data["L0 · 标准数据底座（零 pgvector 硬依赖）"]
        PG["标准 PostgreSQL 17（双 DSN · LISTEN/NOTIFY 多机 HA）<br/>pgvector 仅在启用可选 RAG 插件时按需加载 · 4 级 PG 隔离"]
    end

    Surfaces -->|"HTTPS / OpenAPI 3.1 / Leader-Tab SSE"| Kernel
    Plugins <-->|"开放协议 fdbase.ext/v1 · 4 级运行态 (declarative / in_process / sidecar / container)"| Kernel
    Kernel -->|"双 DSN"| PG
```

### 多态知识哲学：「原生存储 + 原生 Tool」× 可选下游切片 RAG

FDBase 反对把所有业务对象强行塞进统一 `document_chunks` 切片表的传统套壳做法。每类知识资产都按最自然的数据结构原生存储，并向 AI 员工暴露最精确的原生 Tool：

| 知识资产形态 | 原生存储形态 | 原生检索与 Agent Tool |
| :--- | :--- | :--- |
| **文件空间（VFS）** | 宿主机透明目录树 + 版本与元数据 | 文件名 / `ripgrep` / `read` / `ls` / `grep` / `glob` / `edit` |
| **Git 代码仓库** | Git Bare / Worktree 镜像 | `git_log` / `blame` / `diff` / `rg` / `read` |
| **AI 多维业务表** | PG17 强类型表 / JSONB / 视图 | `table_schema` / `query` / `agg` / `mutate` |
| **AI 会议中心** | 音频对象 + 结构化时间戳逐字稿与发言人 | `transcript_query` / `seek` / 原声定位 |
| **对话轨迹** | Append-Only 会话事件账本 | `session_search` / `replay` |
| **项目空间与白盒记忆** | 项目实体 + 人工审定的 `.fdbase/MEMORY.md` | `project_pack` / `memory_propose` |
| **协作图谱** | `fdb://` 双向反链与锚点评论表 | `backlinks_graph` / `comment_thread` |

- **切片向量 RAG 与文档精炼均为可选下游订阅插件**：`ext-refinery`（PDF/扫描件/Office 版面解析与 OCR）与 `ext-rag-pgvector`（切片 + Embedding + `pgvector` 语义检索）通过单向订阅标准领域变更事件异步工作。**卸载或未安装时，微核仅需标准 PostgreSQL 17，上述全部原生检索与原生 Tool 100% 照常工作。**

> [!NOTE]
> **现状（`v0.3.0` 现网）与宪法演进边界（诚实声明）**
> - **当前 `v0.3.0` 现网实况**：默认容器镜像与启动预检仍包含 PG17 `pgvector` 与内置 `document_chunks` 切片检索链路；`tables`、`kb` Refinery 与 3 个内置通道（飞书 / 企微 / 邮箱）当前仍位于 `internal/core/`，8 个官方模块位于 `internal/modules/` 并由 `cmd/fdbased` 静态装配，前端路由与视图仍为静态装配；与此同时，`fdb://` URI、CloudEvents、8 条 Go AST 依赖守卫、7 个进程外通道 Sidecar、2 套 `SQPKG`、`fdbase-conformance`、Electron 轻安全壳与 Rust `edge/` 均已在 `v0.3.0` 完整交付运行。
> - **分波次演进路线（Wave 0 → Wave 3）**：团队正严格按 [`docs/PLUGIN_ARCHITECTURE.md`](docs/PLUGIN_ARCHITECTURE.md) 推进减法重构——剥离微核对 `pgvector` 与 `document_chunks` 的硬依赖、引入 Cordis 式 `provides/requires` 依赖图与 `Scope` 自动回滚、将官方套件全部收口为无特权第一方插件，并将前端演进为 `ui-manifest` 驱动的动态槽位壳层。

### 开放扩展标准与官方认证

为破解纯 Apache-2.0 免费白标易被魔改分裂的难题，FDBase 制定了开放插件协议（**`fdbase.ext/v1`** 及 4 级运行态：`declarative` / `in_process` / `sidecar` / `container`）并配套开源自动化一致性测试器 **`fdbase-conformance`**：

- **7 大官方 Tier C 独立通道插件**（[`plugins/README.md`](plugins/README.md)）：Slack、Telegram、钉钉、微信 ClawBot（1v1 合规）、Discord、WhatsApp Business Cloud、Microsoft Teams——基于 Reverse WebSocket JSON-RPC 2.0 零内部依赖运行，是进程外插件的标杆实现。
- **3 大当前内置通道**：飞书（`larkws`）、企业微信（`openws`）、全球企业邮箱（IMAP/SMTP + Gmail/M365 XOAUTH2），将按宪法演进路线统一收口为同协议第一方插件。
- **2 套官方纯声明式 `SQPKG` 行业套件**：`trade-quote-starter`（外贸全链路报价与单证）、`sales-crm-starter`（SMB 销售线索与商机漏斗）——禁含可执行二进制，强制执行 `SKILL.md` 社工投毒静态安检。
- **双认证体系**：全部 9 份官方清单均通过 `fdbase-conformance manifest`（**9/9 Gold**），宿主部署可通过 `fdbase-conformance host` 执行一致性校验。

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

| 维度 | 实测落地指标（`v0.3.0`） | 真源路径 |
| :--- | :--- | :--- |
| **5 个独立静态 Go 二进制** | `fdbased`、`fdbase` CLI、`fdbase-conformance`、`fdbase-updater`、`fdbase-channel-plugin` | [`server/cmd/`](server/cmd/) · [`plugins/cmd/`](plugins/cmd/) |
| **Rust 端侧与边缘工作区** | `edge-core`、`edge-audio`、`fdbase-edge`（桌面边车）、`fdbase-node`（无头算力节点） | [`edge/Cargo.toml`](edge/Cargo.toml) |
| **HTTP / OpenAPI 契约** | OpenAPI `3.1.0` — **280 Paths / 347 Operations**（由 Huma v2 + Chi 自动导出） | [`docs/openapi.json`](docs/openapi.json) |
| **架构边界门禁** | Go AST 守卫强制 **8 条**单向依赖红线，业务模块严禁跨模块直接 `import` | [`server/internal/arch_boundary_test.go`](server/internal/arch_boundary_test.go) |
| **前端体积与视觉规范** | React 19 + `@base-ui/react` + Tailwind CSS v4 · 主包 gzip 约 **101 KB**（CI 红线 `≤ 200 KB`） | [`web/`](web/) |
| **双 UID 安全隔离** | 控制面非 root `10001`（独占 `0600 .master.key`）+ Agent 降权 `10002` + `cap_drop: [ALL]` | [`Dockerfile`](Dockerfile) · [`AGENTS.md`](AGENTS.md) |
| **零开销多机高可用** | PG17 `LISTEN/NOTIFY` 低频控制信令总线（`≤ 8 KB`）+ HMAC 节点鉴权 + `owner_node` SSE 反代 | [`server/internal/platform/ha/`](server/internal/platform/ha/) |

---

## 仓库结构与文档导航

<details>
  <summary><strong>展开查看完整仓库结构</strong></summary>

```text
fdbase/
├── server/                 # Go 1.26+ 安全微核、CLI、更新器、一致性认证器与公开 extsdk
│   ├── cmd/                # fdbased / fdbase / fdbase-conformance / fdbase-updater
│   ├── pkg/extsdk/         # 零 internal 依赖公开 Go SDK（Manifest / fdb:// / CloudEvents / Card IR）
│   └── internal/           # platform/ · ext/ · core/ · modules/ · compose/ · api/ · server/ · storage/
├── web/                    # React 19 + Tone UI (@base-ui/react + Tailwind v4) Web OS & PWA
├── desktop/                # 超薄防 RCE Electron 多服安全壳（零内嵌 PG17）
├── edge/                   # Rust 端侧边车与边缘算力工作区（edge-core / edge-audio / fdbase-edge / fdbase-node）
├── plugins/                # 7 大官方 Tier C 通道插件 + 2 套 Tier A 纯声明式 SQPKG 行业套件
├── deploy/                 # 生产 Compose / 1Panel & CasaOS / systemd+Pigsty / Helm / OEM Cloud-init
├── brand/                  # 官方同心双弧品牌资产、认证徽章与默认白标 brand.json 模板
├── site/                   # FDBase 官网源码（https://fdbase.com）
└── docs/                   # PLUGIN_ARCHITECTURE.md · DEV_AND_RELEASE.md · UPDATE_AND_RELEASE_ARCHITECTURE.md · openapi.json
```

</details>

| 文档 | 内容说明 |
| :--- | :--- |
| [PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md) | **开放基座与插件化架构宪法**：安全微核 vs 插件边界、Cordis/DSH 落地对照、原生知识存储哲学与 Wave 0–3 演进路线 |
| [plugins/README.md](plugins/README.md) | 官方插件与行业套件总览：4 级运行态、7 大 Tier C 通道 Sidecar 插件与 2 套纯声明式 `SQPKG` 套件 |
| [DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md) | 本机开发调试、端口/双 UID/双 DSN 硬契约、CI 门禁与多形态发版 SOP |
| [UPDATE_AND_RELEASE_ARCHITECTURE.md](docs/UPDATE_AND_RELEASE_ARCHITECTURE.md) | 双层 Ed25519 签名发行控制面、按需提权 `fdbase-updater` 与离线 `.fdbpkg` 更新架构 |
| [AGENTS.md](AGENTS.md) | 面向贡献者与 AI 编程助手的强制基础设施红线、架构宪法守则与工程纪律 |
| [docs/openapi.json](docs/openapi.json) | 由 `make openapi` 自动导出的完整 OpenAPI 3.1.0 接口契约 |
| [brand/BRAND_GUIDELINES.md](brand/BRAND_GUIDELINES.md) | 品牌几何真源、Tone UI 色彩字体规范、认证徽章与免费 `brand.json` 白标模板 |
| [desktop/README.md](desktop/README.md) | 轻量 Electron 安全壳隔离模型、多服连接与端侧运行指南 |
| [deploy/oem/README.md](deploy/oem/README.md) | OEM 软硬一体机 Cloud-init 预装与首次开机安全初始化指南 |

---

## 本地校验与一致性认证

```bash
make check            # Go 静态检查与单测 + 8 条 AST 边界守卫 + Web 类型/Lint/格式门禁
make build            # 构建前端生产包 + 5 个静态 Go 二进制
make verify-deploy    # 校验 Compose / 应用商店模板 / systemd (--dry-run) / Helm Chart
make conformance      # 校验全部 9 份官方插件与 SQPKG 清单（目标 9/9 Gold）

# 对运行中的 fdbased 执行 FDBase Compatible 宿主一致性认证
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

欢迎任何形式的社区贡献 —— 无论是提交 Bug 反馈、完善文档，还是基于开放插件协议（`fdbase.ext/v1` / `FDBase Channel Plugin Protocol v1.0`）开发新的能力插件、消息通道插件与垂直行业 `SQPKG` 套件：

1. 提交 PR 前请先阅读 [docs/PLUGIN_ARCHITECTURE.md](docs/PLUGIN_ARCHITECTURE.md)、[AGENTS.md](AGENTS.md) 与 [docs/DEV_AND_RELEASE.md](docs/DEV_AND_RELEASE.md)。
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
