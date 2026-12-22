<p align="left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/fdbase-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="brand/fdbase-wordmark-light.svg">
    <img alt="FDBase" src="brand/fdbase-wordmark-light.svg" height="52">
  </picture>
</p>

# FDBase

> **100% 免费开源的全球企业级私有 AI 工作台：空间网盘 × AI 多维表格 × 满血原生 AI 员工**
>
> **The 100% Apache-2.0 Open-Source AI Workspace: File Vault × AI Base × Full-Power Agent — Self-hosted in 512MB, Zero White-Label Paywall, GDPR & Global/Cross-Border Ready.**
>
> *Official site: **[fdbase.com](https://fdbase.com)** · Built by **陈大黄 (`realchendahuang`)*** — **100% Free Apache-2.0 Open Source & Free Dual-End Bilingual White-Label Standard** (Docker-Decoupled Microkernel Go Core × 4 Server Delivery Modes × 3-Tier Zero-Overhead HA + Mobile-First PWA + Lightweight Electron Desktop & Local Compute Node), powered by **Go 1.26+ (`fdbased` / `fdbase` / `fdbase-conformance` / `fdbase-channel-plugin`)**, **Full-Power Native Agent Harness (`pi` Tier 1 + ACP / Codex / `omp` Tier 2)**, **PostgreSQL 17 (`pgvector` / Pigsty-First Dual DSN HA)**, and **React 19 Tone UI (`en` + `zh-CN` i18n)**.

**FDBase** 致力于打造**国内外与跨境出海通吃的全球原生私有 AI 工作台 & Supabase-like 全栈 AI 开发基座**（官网：[fdbase.com](https://fdbase.com)）。它坚持 **100% 全免费 Apache-2.0 彻底开源、双端双语免费白标、微核分层（29 张微核表 + 8 大官方独立可选模块 26 表）、彻底解耦 Docker（不自造 Linux 内核，不在桌面端内嵌 PG17）**，以“开放标准与事实生态”为目标。

---

## V1 工程落地状态一览（M2.1 → M8）

FDBase V1 已完成从微核数据面、统一扩展平面、8 大官方独立模块、多机高可用信令、4 大生产交付形态到轻桌面端与官方生态插件的全链路工程落地：

| 维度 | V1 已落地实测指标与交付物 | 源码 / 产物真源 |
| :--- | :--- | :--- |
| **PG17 单库分层 Schema** | **29 张微核表 + 8 大官方独立模块 26 表 = 55 张标准业务表**（按月分区 `llm_usage_logs` / `audit_logs`；多态 `document_chunks` 0 改表扩展新数据源；Pooled + Direct 双 DSN 支持单机与 Pigsty HA） | [`server/internal/storage/migrations/`](server/internal/storage/migrations/) · [`server/internal/modules/`](server/internal/modules/) |
| **HTTP / OpenAPI 契约** | **OpenAPI 3.1.0 · 196 Paths / 253 Operations**（自动由 Go Huma + Chi 路由导出，含认证、网关、空间检索、14 类多维表、统一会话、0 内存 HITL、8 大模块与 HA 集群接口） | [`docs/openapi.json`](docs/openapi.json) · [`server/internal/server/router.go`](server/internal/server/router.go) |
| **4 个独立 Go 二进制** | `fdbased`（控制面守护进程）、`fdbase`（纯 HTTP 零 DB 静态 CLI，12 KB 自动落盘 + 退出码 `10` HITL）、`fdbase-conformance`（开放标准一致性认证 CLI，零 `internal/*` 与 DB 依赖）、`fdbase-channel-plugin`（Tier C 多通道 JSON-RPC 2.0 Sidecar 运行时） | [`server/cmd/`](server/cmd/) · [`plugins/cmd/fdbase-channel-plugin/`](plugins/cmd/fdbase-channel-plugin/) |
| **统一扩展平面与边界守卫** | **8 大官方独立模块**全部经 [`server/internal/ext/`](server/internal/ext/) 注册，由 [`server/internal/arch_boundary_test.go`](server/internal/arch_boundary_test.go) Go AST 守卫强制 7 条单向依赖红线；公开 [`server/pkg/extsdk/`](server/pkg/extsdk/) 零 `internal/*` 依赖 | [`server/internal/ext/`](server/internal/ext/) · [`server/internal/arch_boundary_test.go`](server/internal/arch_boundary_test.go) |
| **多机高可用（Multi-Node HA）** | PG17 `LISTEN/NOTIFY`（Direct DSN）低频控制信令总线（硬限 ≤8 KB 载荷并拦截高频 Token 流）+ HMAC 集群节点鉴权 + `owner_node` SSE 内网直连反代与防环机制，已完成 PG17 实库双节点联通实测 | [`server/internal/platform/ha/`](server/internal/platform/ha/) · [`deploy/compose/Caddyfile.ha`](deploy/compose/Caddyfile.ha) |
| **前端 Tone UI & 轻桌面端** | React 19 + `@base-ui/react` + Tailwind CSS v4 + `en`/`zh-CN` 双语 + 0 ms Zero-FOUC 白标直注；生产主包 **gzip ~103 KB**（CI 门禁 ≤ 200 KB、零 `@radix-ui`、零 `transition-all`）；`desktop/` 为 Electron 防 RCE 安全壳 + 可选本地算力节点（零内嵌 PG17） | [`web/`](web/) · [`desktop/`](desktop/) |
| **官方生态插件与 4 大交付形态** | **7 大官方 Tier C 通道插件**（Slack / Telegram / DingTalk / WeChat ClawBot / Discord / WhatsApp Cloud / Microsoft Teams）+ **2 套 Tier A 纯声明式 SQPKG 套件**（9 份清单均对齐 `fdbase-conformance manifest` Gold）；4 大生产交付形态全通过 `make verify-deploy` | [`plugins/`](plugins/) · [`deploy/`](deploy/) |

---

## 为什么选择 FDBase？（统一开放扩展标准 + 6 套子域契约）

不卖封闭白标授权，而是用 **100% 全免费 Apache-2.0 + `FDBase Extension Architecture v1.0`（1 份统一清单 `fdbase-extension.json` × 8 大正交扩展槽 × 4 档渐进运行态 × `fdb://` 全局资源 URI × CloudEvents 域事件总线）** 联合全生态共建企业私有 AI 工作站事实标准，旗下收敛 6 套子域契约：

1. **`brand.json` 双端双语全免费白标规范**：支持多语种 `locales` 映射、服务端 HTML 直注零闪烁（Zero-FOUC）换标 + 桌面端零驱动特权多 OEM 自助出包；
2. **`.fdbase/` 空间目录、白盒记忆与多设备采集规范**：透明宿主机文件树、人工采纳的白盒记忆（优先读取 `.fdbase/MEMORY.md`，向后兼容空间根目录 `MEMORY.md`）、精炼位置锚点，以及 **`FDBase Audio & Context Ingest`** 多设备开放音频与上下文采集协议；
3. **`fdbase` CLI / MCP 工具契约**：纯 HTTP 零 DB 静态 CLI（12 KB 自动落盘 + 退出码 `10` HITL，覆盖 `space`/`kb`/`table`/`approve`/`ext`/`cluster`/`node`/`workflow`/`app`/`sqpkg` 全域命令）+ Streamable HTTP MCP 契约；
4. **`FDBase Channel Plugin Protocol v1.0` 开放消息通道契约**：遵循 **「3 大核心内置 + 7 大官方独立插件 + 非官方全外置」** 三层架构——内核内置高频的 **飞书（`larkws`）、企业微信（`openws`/应用）、全球企业邮箱（IMAP/SMTP + Gmail/M365 XOAUTH2）**；其余 **7 大官方合规通道**（Slack、Telegram、钉钉、微信 ClawBot 1v1、Discord、WhatsApp Business Cloud、Microsoft Teams）与非官方/社区 IM 统一走 **v1.0 Reverse WebSocket / JSON-RPC Sidecar / HMAC Webhook** 独立进程插件，既保持微核轻量与 dogfooding 开放协议，又将非官方风控 100% 物理隔离；
5. **`Tone Blocks IR` & 全栈热插拔 `fdbase-extension.json` 契约**：三级全栈造物——L1 多维表声明式 `tone.blocks/v1` JSON 积木（直驱 Tone UI 改列不崩）+ L2 独立受限 PG Role（`ROLE fdbase_app_<slug>`）与微前端 + L3 开发容器与蓝绿部署/回滚；
6. **纯声明式 `SQPKG` 行业套件规范**：空间骨架、多维表关联 Schema、`Tone Blocks IR`、会议模板与 Skills 一键脱敏导入导出（禁含可执行二进制，并强制执行 `SKILL.md` 社工投毒静态安检）。

为破解纯 Apache-2.0 免费白标易被魔改分裂的难题，FDBase 配套开源自动化测试器 **`fdbase-conformance`** 与双认证标准（**`FDBase Compatible`** 宿主认证与 **`Works with FDBase`** 扩展四级质量分级）。

---

## 文档导航

- **[《开发调试、部署形态与发版运维指南》（DEV_AND_RELEASE.md）](docs/DEV_AND_RELEASE.md)** — 本机开发调试最佳实践、基础设施硬契约（端口/双 UID/双 DSN/目录）、本地与 CI 门禁以及多形态发版 SOP（配套强约束规则见 **[AGENTS.md](AGENTS.md)**）
- **[《OpenAPI 3.1.0 实时契约》（openapi.json）](docs/openapi.json)** — 由 `make openapi` 从 `fdbased` 自动导出的完整接口规范
- **[《品牌视觉与默认白标资产》（brand/BRAND_GUIDELINES.md）](brand/BRAND_GUIDELINES.md)** — 同心双弧品牌资产、认证徽章与默认双语 [`brand.json`](brand/brand.json) 模板
- **[《桌面安全壳与本地算力节点》（desktop/README.md）](desktop/README.md)** — 零硬编码多服连接壳、安全隔离与本地 Harness 协同指南
- **[《官方通道插件与行业套件》（plugins/README.md）](plugins/README.md)** — 7 大官方 Tier C 通道 Sidecar 插件与 2 套 Tier A 纯声明式 SQPKG 套件
- **[《OEM 软硬一体机交付套件》（deploy/oem/README.md）](deploy/oem/README.md)** — Debian 12 / Ubuntu 24.04 Cloud-init 预装与首次开机安全初始化指南

```text
+-----------------------------------------------------------------------------+
|  Web OS & Mobile-First PWA (零安装) │ FDBase Desktop (防RCE壳 + 本地算力节点)|
|  Tone UI (React 19 + en/zh-CN i18n) · 三栏工作台 + 移动 4 Tab 老板审批看板  |
|  核心脊椎: 脏表/PDF溯源 ⇄ 14类多币种表(bbox/锁汇率/套打) ⇄ 满血AI + HITL    |
+------------------------------------+----------------------------------------+
                                     | HTTP(S) / OpenAPI 3.1 (196 paths) / Leader Tab SSE
+------------------------------------v----------------------------------------+
|  L1 · Go 原生微核控制面 (fdbased · 6大驱动 · PG17 NOTIFY 多机 HA · AST 守卫) |
|  platform/ (db·crypto·drivers·ha·memory) → ext/ (registry·policy·bridge)   |
|  core/ (auth·brand·kb·gateway·tables·conversations·approvals·channels·ops) |
|  modules/ (8 大独立可选模块: collab·projects·agentrooms·workflows·          |
|            meetings·gitkb·cloudassets·devstudio — 0 跨模块直接 import)      |
+------------------+----------------------------------+-----------------------+
                   | Harness + 纯HTTP fdbase CLI / MCP | Built-in / Reverse-WS / Stdio
+------------------v------------------+    +----------v-----------------------+
|  L2 · 满血原生 Agent & 算力隔离     |    | 开放通道生态 & Tier A SQPKG      |
|  • Tier 1 主力: pi@1.10+ (/fork)    |    | • 3 核心内置: 飞书 / 企微 / 邮箱 |
|  • Tier 2 插槽: ACP/Codex/omp       |    | • 7 官方 Tier C 插件: Slack / TG |
|  • Runtime: 双UID process / 容器    |    |   钉钉 / 微信ClawBot / Discord / |
|    隔离 / remote-node (Electron)    |    |   WhatsApp Cloud / Teams         |
|  • 全局内存准入器 & compute_nodes   |    | • 2 套官方 SQPKG + Conformance   |
+------------------+------------------+    +----------------------------------+
                   |
+------------------v----------------------------------------------------------+
| PG17 (pgvector halfvec + 29微核/26模块表 = 55表 · 单机或外置 Pigsty HA)     |
| [4 交付形态: Compose·商店 / Linux systemd+Pigsty / K8s Helm / OEM ISO·IMG]  |
+-----------------------------------------------------------------------------+
```

---

## 仓库结构（V1 全栈落地结构）

```text
fdbase/ (github.com/realchendahuang/fdbase)
├── server/                             # Go 1.26+ 微核控制面、CLI、认证器与公开扩展 SDK
│   ├── cmd/
│   │   ├── fdbased/                     # 微核控制面守护进程（装配 platform + ext + core + 8 modules）
│   │   ├── fdbase/                      # 纯 HTTP 零 DB 静态 CLI（12 KB 自动落盘 + 退出码 10 HITL）
│   │   └── fdbase-conformance/        # FDBase 开放标准认证 CLI（host 12 项 + manifest Gold 校验）
│   ├── pkg/extsdk/                     # 公开零内部依赖 Go SDK（Manifest / fdb:// URI / CloudEvents / Card IR）
│   ├── internal/
│   │   ├── arch_boundary_test.go       # Go AST 架构边界硬门禁（7 条单向依赖红线）
│   │   ├── config/                     # FDBASE_* / STELLQORE_* 配置加载与 /data 初始化
│   │   ├── platform/                   # L0 基础设施：db（双 DSN）/ crypto / drivers / ha / memory
│   │   ├── ext/                        # 统一扩展引擎：manifest（含 SKILL.md 安检）/ registry / policy / bridge / isolation
│   │   ├── core/                       # 微核核心域（29 表）：auth / brand / kb / gateway / tables / conversations / approvals / channels / ops / samples
│   │   ├── modules/                    # 8 大官方独立可选模块（26 表，全部经 internal/ext 注册，严禁互导）
│   │   │   ├── collab/                 # mod-collab（反链 / 评论 / 首页小组件）
│   │   │   ├── projects/               # mod-projects（项目上下文包装配 + 记忆提案）
│   │   │   ├── agentrooms/             # mod-agent-rooms（多 AI 群聊编排 + 全渠道收件箱）
│   │   │   ├── workflows/              # mod-workflows（规则流 + 多国节假日 + 内核动作联动）
│   │   │   ├── meetings/               # mod-meetings（会议共写 + Audio Ingest）
│   │   │   ├── gitkb/                  # mod-git-kb（系统 git 只读裸镜像 + Issue 索引）
│   │   │   ├── cloudassets/            # mod-cloud-assets（Google Drive / 飞书云盘 / OneDrive / S3）
│   │   │   └── devstudio/              # mod-dev-studio（Apps / DevWorks / Skills / MCP / ERP / ComputeNodes / SQPKG）
│   │   ├── harness/                    # 满血原生 Agent (pi --mode rpc) 进程监督与流式事件缓冲
│   │   ├── spaces/                     # Space VFS 空间网盘（路径与符号链接逃逸防护）
│   │   ├── storage/migrations/         # PG17 + pgvector 微核自动迁移（0001–0004）
│   │   └── server/router.go            # Huma v2 + Chi 统一路由与 OpenAPI 3.1.0 导出
│   ├── go.mod
│   └── sqlc.yaml
├── web/                                # React 19 + Tone UI (@base-ui/react + Tailwind v4) 三端同源前端
│   ├── src/components/                 # 全栈业务视图（Hub / Spaces / Tables / Approvals / Projects / Workflows / Meetings / DevStudio / Dashboard / Settings / MobileCaptureSheet）
│   ├── src/lib/                        # en + zh-CN 双语 i18n、Zero-FOUC brand、Leader Tab SSE、Tone 运行时
│   └── src/styles/                     # Tone UI Tokens 与自托管字体
├── desktop/                            # FDBase Desktop — 防 RCE 轻量 Electron 安全壳 + 可选本地算力节点（零内嵌 PG17）
│   ├── src/                            # security.ts / servers.ts / compute-node.ts / preload.ts / tray.ts / main.ts + 单元测试
│   ├── electron-builder.yml            # macOS / Windows / Linux 跨平台打包配置
│   └── README.md
├── plugins/                            # FDBase 官方生态插件与行业套件（9 份 Gold 清单）
│   ├── cmd/fdbase-channel-plugin/       # 官方 Tier C 多通道 JSON-RPC 2.0 Sidecar 运行时
│   ├── channel-slack/                  # Slack 官方通道插件 (Block Kit)
│   ├── channel-telegram/               # Telegram 官方通道插件 (Inline Keyboard)
│   ├── channel-dingtalk/               # 钉钉官方通道插件 (ActionCard)
│   ├── channel-wechat-clawbot/         # 微信 ClawBot 官方 1v1 合规通道插件（三级降级 + PWA 签名直链）
│   ├── channel-discord/                # Discord 官方通道插件 (Embed + ActionRow Buttons)
│   ├── channel-whatsapp-cloud/         # WhatsApp Business Cloud 官方通道插件 (Interactive Reply Buttons)
│   ├── channel-teams/                  # Microsoft Teams 官方通道插件 (Adaptive Cards)
│   ├── packs/
│   │   ├── trade-quote-starter/        # Tier A 纯声明式外贸全链路报价与单证 SQPKG 套件
│   │   └── sales-crm-starter/          # Tier A 纯声明式 SMB 销售线索与商机漏斗 SQPKG 套件
│   └── README.md
├── deploy/                             # 4 大生产级服务端一键交付形态（全部受 make verify-deploy 校验）
│   ├── compose/                        # 生产 Docker Compose（含 refinery / observability / ha profiles + Caddyfile.ha + Prometheus + OTel）
│   ├── stores/                         # 国内外应用商店模板（1panel/ · casaos/）
│   ├── systemd/                        # Linux 裸机 systemd 单元 + install.sh（含 --dry-run）+ Pigsty PG17 双 DSN 模板
│   ├── helm/fdbase/                     # Kubernetes Helm Chart（Deployment / HPA / Ingress / PVC / ServiceAccount）
│   └── oem/                            # OEM 软硬一体机 cloud-init 与 first-boot.sh 预装套件
├── brand/                              # 同心双弧品牌资产与默认白标模板 brand.json
├── site/                               # FDBase 官网源码（https://fdbase.com · React 19 + Tone UI v1.3）
├── docs/                               # 运维发版指南 DEV_AND_RELEASE.md 与自动导出的 openapi.json
├── .github/workflows/ci.yml            # CI 全链路门禁（Go / AST / Web 200KB & Tone UI / Desktop 零 PG / Deploy）
├── Dockerfile                          # 多阶段多架构镜像（Go 控制面 + Node 22 / pi + Web OS）
├── docker-compose.yml                  # 本地开发与轻容器默认编排（pgvector:pg17 + fdbase）
└── Makefile                            # 开发、全量构建、AST 守卫、OpenAPI、一致性认证与部署校验入口
```

---

## 快速开始与一键验证（Quick Start & Verification）

### 1. 环境要求
- **Go** `1.26+`
- **Node.js** `22 LTS`（推荐 `>= 22.19`）+ **pnpm** `12+`
- **Docker**（拉起 PostgreSQL 17 + `pgvector` 或整套生产编排）
- **`pi` CLI**（`@earendil-works/pi-coding-agent@1.10+`，`Dockerfile` 内已自动安装）

### 2. 本地开发运行

```bash
# 1. 初始化环境变量并启动 PostgreSQL 17 + pgvector（默认映射本机 5435 端口，避免与 5432 冲突）
make env-up

# 2. 安装前端依赖
pnpm --dir web install

# 3. 启动 Go 控制面（默认 :8080，自动执行 29 微核表 + 8 大模块 26 表迁移）
make dev-server

# 4. 启动前端开发服务器（代理 /api 到 :8080）
make dev-web
```

启动后访问 `http://localhost:8080`（首次空库自动进入 `/setup`，内置**零 API Key 体验样板沙盒**与全球+国产模型厂商一键预设卡片）；交互式 API 文档位于 `http://localhost:8080/docs` 与 `http://localhost:8080/openapi.json`。

### 3. 全链路构建、合规检查与 FDBase 一致性验证

```bash
# 1. 静态检查 + 服务端单测 + Go AST 架构边界守卫 + 前端类型/Lint/格式门禁
make check

# 2. 构建前端生产包 + 4 个独立 Go 静态二进制（fdbased / fdbase / fdbase-conformance / fdbase-channel-plugin）
make build

# 3. 校验全部 4 大交付形态清单（Compose + Profiles / 商店模板 / Shell --dry-run / YAML / Helm Chart）
make verify-deploy

# 4. 校验全部 9 份官方插件与 SQPKG 清单（7 通道 + 2 SQPKG，目标 9/9 Works with FDBase Gold）
make conformance
# 或单独校验某份清单：
./server/bin/fdbase-conformance manifest plugins/channel-slack/fdbase-extension.json

# 5. 对运行中的 fdbased 实例执行 FDBase Compatible 宿主一致性认证（12 项校验 + 至少 8 个扩展模块）
./server/bin/fdbase-conformance host --url http://127.0.0.1:8080 --min-extensions 8

# 6. 运行官方通道 Sidecar 插件测试与轻桌面端单元测试
(cd plugins && go test -race -v ./...)
(cd desktop && pnpm install --prefer-offline && pnpm run typecheck && pnpm test)
```

### 4. 四种服务端一键交付形态 + 轻桌面端（彻底解耦 Docker）

FDBase 内核为原生静态 Go 二进制与 6 大解耦驱动，**不绑死 Docker、不重造 Linux 内核，也不在桌面端内嵌 PG17**，100% 同源产出 4 种生产服务端交付形态并配套轻桌面端：

1. **Docker Compose & 国内外一键商店（默认主推）**：
   - 本地/轻量单机：`cp .env.example .env && make docker-up`
   - 生产与扩展 Profile（`refinery` / `observability` / 双机 `ha` + `Caddyfile.ha`）：[`deploy/compose/docker-compose.prod.yml`](deploy/compose/docker-compose.prod.yml)
   - 应用商店官方模板：[`deploy/stores/1panel/`](deploy/stores/1panel/) · [`deploy/stores/casaos/`](deploy/stores/casaos/)
2. **Linux 宿主机原生套件（`systemd` + Pigsty PG17 HA 黄金搭档）**：
   - 一键脚本（支持 `--dry-run` 预演、双 UID `10001`/`10002` 与 `0600 .master.key` 隔离）：[`deploy/systemd/install.sh`](deploy/systemd/install.sh) · [`deploy/systemd/fdbased.service`](deploy/systemd/fdbased.service) · [`deploy/systemd/pigsty-pg17.env.example`](deploy/systemd/pigsty-pg17.env.example)
3. **云原生 Kubernetes（Helm Chart）**：
   - 无状态 `fdbased` 多副本部署、HPA 自动伸缩、Ingress 与外置 HA PG 双 DSN：[`deploy/helm/fdbase/`](deploy/helm/fdbase/)
4. **OEM 软硬一体机预装镜像（Debian 12 / Ubuntu 24.04 LTS）**：
   - Cloud-init 配置、首次开机每机唯一 `.master.key` 生成与 OEM `brand.json` 注入指南：[`deploy/oem/README.md`](deploy/oem/README.md) · [`deploy/oem/cloud-init/user-data.yaml`](deploy/oem/cloud-init/user-data.yaml) · [`deploy/oem/first-boot.sh`](deploy/oem/first-boot.sh)
5. **FDBase Desktop 轻桌面安全壳 + 可选本地算力节点**：
   - 零内嵌 PG17、严格 `contextIsolation` + `sandbox` 隔离、OS 钥匙串加密与本地 `ComputeNodeDaemon` 心跳租约：[`desktop/README.md`](desktop/README.md)

---

## 开源协议与商标声明

- 代码基于 **[Apache License 2.0](LICENSE)** 100% 永久免费开源并支持双端免费商业白标（第三方依赖许可证均在 [NOTICE](NOTICE) 完整声明，100% 符合免费白标合规边界）。
- **FDBase** 及相关徽标归属详见 [NOTICE](NOTICE)。
