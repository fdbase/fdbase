---
description: Read when planning cross-repository work across the 9 FDBase repos, mapping each repo to its separated T01-T56 task IDs and Obsidian Core vs Pure Rust Plugins boundaries.
---

# FDBase 全生态 9 仓协同任务与架构边界清单（对齐 `T01`–`T56`）

> **核心收拢决策**：① `workspace-{calendar,meetings,projects}` 收编进主库 `fdbase` 作为可一键开关的原生 Core Plugins（`core.calendar`、`core.meetings`、`core.projects`，彻底消灭 iframe 与 `host.db.*`）；② `fdbase-plugins` 砍掉 ~45 个冗余旧 Go 包，全面重构为**纯 Rust Cargo Workspace（`fdbase-plugin-sdk` + 7 个精选纯 Rust 精品插件）**，长尾海外 SaaS 统一走标准 MCP。

## 1. 全生态 9 仓总览与独立任务编号映射

| 仓库 | 本地路径 | 改造定位 | 关联任务编号（`[DEV] ⇄ [VERIFY]`） |
| :--- | :--- | :--- | :---: |
| **`fdbase`** | `github.com/fdbase/fdbase` | 纯 Rust 核心主仓（微核 + 全部可开关 Core Plugins 含 `calendar/meetings/projects` + Codync Web） | `T01`–`T42`, `T49`–`T50`, `T53`–`T56` |
| **`fdbase-plugins`** | `~/code/fdbase-plugins` | **彻底重构为纯 Rust Workspace**：删 ~45 个冗余 Go 包，建 `fdbase-plugin-sdk` + **7 个纯 Rust 精品插件** + 精选 Templates/Themes/Registry | `T17`–`T18` (SDK), `T43`–`T46` (7 插件) |
| **`fdbase-fitouts`** | `~/code/fdbase-fitouts` | 私有 4 套商业精装包（外贸/律所/家装/OEM）：依赖切换为「主库 Core Plugins + 7 个纯 Rust 插件」+ `showroom` 切新镜像（严守私有） | `T47`–`T48` |
| **`fdbase-desktop`** | `~/code/fdbase-desktop` | 桌面薄壳 + Rust `edge-core`：切接 30 路由 + `pagehide` 流回收 + `compute-nodes` WS | `T49`–`T50` |
| **`fdbase-ios`** | `~/code/fdbase-ios` | Swift 6 + SwiftUI：切接 53 路由（解禁 `/conversations*`）+ 宪法防溢出 | `T51`–`T52` |
| **`fdbase-android`** | `~/code/fdbase-android` | Kotlin + Compose：切接 52 路由 + 7 份契约锁 + 宪法防溢出（保留独立 Tone UI） | `T51`–`T52` |
| **`fdbase-site`** | `~/code/fdbase-site` | 官网 + R2 `releases-worker`：去 `"0.9.0"` 硬编码 + Build/Deploy 密钥隔离 + Rust/Obsidian 文档 | `T53`–`T55` |
| **`fdbase-dot-github`** | `~/code/fdbase-dot-github` | Org Reusable CI：`T01` 参考复用 `reusable-rust-ci.yml`；`T53`–`T54` 切 Rust `fdbase-conformance` 与 `profile/README.md` | `T01`, `T53`–`T54` |
| **`fdbase`（老 Go）** | `~/code/fdbase` | 全程只读真源参考；`T56` `v1.0.0` 终审签收并经用户确认后归档至私有 `fdbase-go-archive`（`fdbase-mail` 独立解耦不动） | `T55`–`T56` |

---

## 2. 插件库（`fdbase-plugins`）纯 Rust 精选重构清单

### 保留并全量用 Rust 重构的 7 大核心插件（+ `crates/fdbase-plugin-sdk` · `T17`–`T18`）
| 任务对 | 纯 Rust 插件 crate | 吞并/参考的旧 Go 包（`~/code/fdbase-plugins/`） | 核心职责 |
| :---: | :--- | :--- | :--- |
| **`T43` ⇄ `T44`** | `channel-feishu`<br>`channel-wecom`<br>`channel-email` | `channel-feishu`、`channel-wecom`、`channel-email` + `ext-mail-archive` | 飞书机器人/卡片 HITL；企微/客户群/卡片；纯 Rust IMAP/SMTP TLS 收发、线程归并与合规归档 |
| **`T45` ⇄ `T46`** | `ext-office-refinery`<br>`ext-conn-feishu`<br>`ext-matrix-extractor`<br>`ext-webhook-ingest` | `ext-office-{tools,preview,refinery-pro}` + `officekit`；`ext-conn-feishu-{docs,drive,bitable,project}`；`ext-matrix-extractor`；`ext-webhook-ingest` | 纯 Rust PDF/DOCX/XLSX/PPTX `docir` 解析生成；飞书文档/云盘/多维表增量同步；非结构化文档按 Schema 抽取入表；签名 Webhook 触发 Workflow |

### 明确清理与收编去向
- **收编进 `fdbase` 主库 Core Plugins（原生 Codync UI + 一键开关）**：`workspace-hub-chat` → `core.chat`、`workspace-calendar` → `core.calendar`（`T29`）、`workspace-meetings` → `core.meetings`（`T29`）、`workspace-projects` → `core.projects`（`T31`）、`plugin-tables-pro` 精华融进 `core.tables`、`ext-approval-flow` → L1 HITL + `core.workflows`（`T39`）。
- **直接删除（~45 个旧 Go 包 · `T17` 执行）**：海外长尾 SaaS（`github`/`notion`/`jira`/`linear`/`confluence`/`gdrive`/`m365`/`slack`/`discord`/`teams`/`whatsapp-cloud`/`dify-runtime`/`js-connectors`）统一改由标准 MCP（`T19`）接入；重复编辑器/Office 壳（`ext-{doc,sheet,slides,whiteboard,pm}`、`ext-office-{wopi,wps,yozo}`）与低频侧车全部清理。
- **声明式资产与私有精装包**：`templates/` 留 4–5 套代表样板、`themes/` 对齐 Codync 变量、`registry/` 重建 TUF-Lite 签名索引（`T45`–`T46`）；私有 `fdbase-fitouts` 4 套商业包依赖与 `showroom` 对齐新底座并跑通 `*-security-eval.yaml`（`T47`–`T48`）。

---

## 3. 三端客户端与生产分发门禁（`T49`–`T54`）

- **`T49` ⇄ `T50`（主库锁契约 + Desktop）**：主库先落地 `/api/v1/capabilities`（含 `min_client_version`）、`/api/v1/shell/bootstrap`、pair-codes、web-ticket、`compute-nodes` WS、`docs/contracts/mobile/` 与 `palette-parity-test.mjs`，随后 `fdbase-desktop` 跑绿 `make fast` + `check-client-routes-openapi.py` + `electron-smoke.mjs`。
- **`T51` ⇄ `T52`（iOS + Android 原生双仓）**：`fdbase-ios` 解除 `/conversations*` 旧禁令并跑绿 `swift test`（21 targets）；`fdbase-android` 刷新 7 契约锁并跑绿 `./gradlew check :app:verifyRoborazziFossDebug`。
- **`T53` ⇄ `T54`（8 态部署 + 官网 R2 + 组织 CI）**：跑绿 `sync-deploy-manifests.sh --check`、`deploy/install.sh` 裸机实测、`fdbase-site` `make fast-all` + `fdbase-updater-bin` 真连 R2 验签回滚，以及 `fdbase-dot-github` `org_hygiene.py`。
