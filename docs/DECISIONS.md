---
description: L1 只追加架构与工程决策流水表；查询已定原则、追溯演进背景，或在修改根 AGENTS.md 红线前先读并追加记录。
---

# FDBase 决策流水表（`docs/DECISIONS.md` · L1）

> **铁律（只追加，不回改）**：
> 1. **只往后追加，绝不修改或删除旧条目**；编号从 `#1` 起严格连续递增（由 `tools/repo-lint.mjs` 的 `decisions-log-integrity` 门禁校验）。
> 2. **改变主意时新加一行并写明「取代 `#N`」**，保留完整决策演进脉络。
> 3. **轻量拍板记本表，重大架构/协议设计另配 `docs/adr/000N-*.md` 并互链**。
> 4. **修改根 `AGENTS.md` 红线前，须先在此追加决策**。

| # | 日期 | 决定 | 原因与影响（含关联文档/取代项） |
| :--- | :--- | :--- | :--- |
| #1 | 2026-12-31 | 单一核心引擎锁定纯 Rust `fdbased` + PostgreSQL 17 | 零 SQLite 双引擎、零前端 Wasm，不引入 Redis/MQ/ES；降低部署运维与状态一致性复杂度，迁移严守 Expand-and-Contract 与 `schema_meta` 防降级锁（关联 [ROADMAP.md](../ROADMAP.md)） |
| #2 | 2026-12-31 | 采用 Obsidian 分层插件模型 | 不可变 L1 微核（`fdbase-core`/`fdbase-server`/`fdbase-updater`/`fdbase-platform`）+ 可按空间开关的 15 个 Core Plugins + 隔离 Community Plugins（Wire v2 / Wasmtime v29 / MCP / `SKILL.md`）；严守 `no-cross-mod-dep` 与 L3 SQL 所有权隔离（关联 [ROADMAP.md](../ROADMAP.md)） |
| #3 | 2026-12-31 | 收拢为 6 合 1 纯 Rust Monorepo | 统一治理与发布 `server/`、`plugins/`、`apps/{web,desktop,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`，消除多仓契约漂移并于 `v1.0.0` 完成统一交付（关联 [CHANGELOG.md](../CHANGELOG.md)） |
| #4 | 2026-12-31 | 锁定多端物理能力边界 | 桌面端（`apps/desktop/`）= 全功能旗舰与本机算力中枢；移动端（`apps/ios/`、`apps/android/`）= 原生随身指挥台与采集端（无本地 Harness）；网页端（`apps/web/`）= 每实例自带的免安装远程入口，并与桌面端共享同一套 React 19 UI（关联 [ROADMAP.md](../ROADMAP.md)） |
| #5 | 2026-12-31 | 确立视觉与工程门禁铁律 | `docs/design/` 为视觉 SSOT（Tone UI 90/9/1 灰阶、Three Dots 通知纪律、中文 IME 防护）；路由注解自动导出 OpenAPI 3.1（`docs/openapi.json`）；坚持 Lint before prose，将重复问题固化进 `tools/repo-lint.mjs` 与 `make smart-fast` 增量门禁（关联 [AGENTS.md](../AGENTS.md)、[REVIEW.md](../REVIEW.md)） |
| #6 | 2026-12-31 | 采用 AI-Native Trunk-Based 主干快车道交付 | 单线任务本地校验全绿后直推 `main`，并发多线或长耗时改动才用 Worktree 隔离；远程 GitHub Actions 作为异步事后兜底网，兼顾迭代速度与发布安全（关联 [AGENTS.md](../AGENTS.md)） |
| #7 | 2026-12-31 | 桌面端一体化收口，告别 Launcher 两层皮 | `apps/desktop/` 演进为本地打包承载 `apps/web/` React 19 UI 的一体化工作台，通过 UDS/Named Pipe 直连本机 `fdbase-edge`，兼容免 Docker 便携 PG17 与远端实例；同步演进 `apps/desktop/AGENTS.md` 历史薄壳红线（关联 [ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)） |
| #8 | 2026-12-31 | 本地多 Coding Agent Harness 采用纯 Rust「三层兼容漏斗」 | L1 原生直连 `claude`/`codex`/`pi` + L2 纯 Rust `acp_stdio.rs` 与 ACP Registry 通吃长尾 + L3 Worktree 内置 PTY 终端兜底，统一归一化为 `LocalHarnessEvent`；不引入 Python/Node 外部网关，保留纯 Rust 单二进制优势（关联 [ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)） |
| #9 | 2026-12-31 | 锁定运行时可靠性原语与 `core.bots` 编排边界 | `agent-shim` 重启保活、Git Worktree Threads、跨 Agent Fallback 链与 SSH 远端 `fdbase-node` 落位 `fdbase-edge`/`fdbase-node`；Named Bots、群聊 `@mention`/`@all` 与 `team` MCP 落位可开关 Core Plugin `core.bots`（`fdbase-mod-bots`）并配合桌面 UI Extension Slots，不膨胀 L1 微核（关联 [ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)） |
| #10 | 2026-12-31 | 全仓文档体系升级为全中文 L0–L4 五层上下文治理 | 建立常驻入口（L0）、稳定契约与只追加决策表 `docs/DECISIONS.md`（L1）、专题知识与复盘（L2）、运行态短快照 `docs/STATUS.md`（L3）及只读冷归档 `docs/archive/`（L4），并在 `tools/repo-lint.mjs` 落地相对死链、归档回链隔离与决策编号连续性门禁（关联 [docs/README.md](README.md)、[docs/STATUS.md](STATUS.md)） |
| #11 | 2026-12-31 | 确立 Notion 统一工作区心智 × PG17 强表 × Obsidian 无损投影与三层渐进披露 | 每个 Space 仅保留一棵统一工作区树（Page / Table / File + Row-as-Page），拒绝割裂“文件柜”心智；Table 行经 `core.gitkb` 无损投影为 `Markdown + YAML Frontmatter`；按日常工作层 / 业务搭建层 / 基础设施层三层渐进披露，S3/OSS 等底层设施仅对系统管理员可见（关联 [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md)） |
| #12 | 2026-12-31 | 确立三大支柱统一全插件化宪法与「固定 vs 自由」窄腰边界 | 围绕企业基础数据 / Agent 交互 / 插件化记忆三大支柱，统一 1 套插件身份 × 5 大能力槽（`data`/`tools`/`agent`/`memory`/`ui`）× 5 种运行载体（`skill`/`mcp`/`harness`/`sidecar`/`wasm`/`builtin`）、G0–G3 四级自由度与 6 大前端 UI 槽位（声明式 UI + 隔离沙箱画布，严禁第三方 JS 直注宿主 React DOM）；演进补充 `#2` 与 `#9`（关联 [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md)） |
| #13 | 2026-12-31 | 收敛官方主仓插件边界，退出第三方 SaaS 通道长期维护 | 开源官方主仓仅维护零第三方厂商绑定的通用硬核引擎（`ext-office-refinery`、`ext-matrix-extractor`、`ext-webhook-ingest`）、`fdbase-plugin-sdk` 与内置核心底座；飞书、企微、邮件等第三方 SaaS 通道与连接器退出官方主仓长期维护清单，交由标准 MCP、`SKILL.md` 或用户/社区按需外部插件承接（关联 [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md)） |
| #14 | 2026-12-31 | 对外统一单一二进制命名 `fdbase`、引入 `fdbase local` 零配置单人本机模式与桌面端便携 PG17 打包 | 对外统一单一二进制命名 `fdbase`（保留 `fdbased` 兼容别名）、引入 `fdbase local` 零配置单人本机模式（强绑定 loopback + 编译期内嵌迁移 + 托管免安装便携 PG17）、允许桌面端打包裁剪后的便携 PG17 运行时与本机 `fdbase` Helper（演进补充 `#1` 与 `#7`） |
| #15 | 2026-12-31 | 以 Longbridge NSH 原生桌面端（`apps/NSH/`）全面取代旧版 Electron 壳（`apps/desktop/`） | 取代 `#4` 与 `#7` 中 Electron 壳层部分：桌面端迁至 `apps/NSH/`，通过进程内 `crates/fdbase-nshm` 原生模块零 IPC 直连 `edge-core`/`edge-audio`、叠加 `cap-std` 工作区能力句柄与本地便携 PG17 托管，保留 `fdbase-node` 与 Wire Parity，彻底移除 `apps/desktop/`，保持 `apps/web/`、`apps/ios/`、`apps/android/` 不变（关联 [ADR-0003](adr/0003-nsh-native-desktop-architecture.md)、[apps/NSH/AGENTS.md](../apps/NSH/AGENTS.md)） |
| #16 | 2027-01-01 | 确立底座级「可编排小组件画布协议」与主页桌面（`core.home`）+ 多维表仪表盘统一复用架构 | 演进补充 `#12` 与 `#15`：将 4 列离散 Bento 网格与零业务耦合的标准积木原语（G0/G1 声明式 JSON，零 WebView；高阶重组件在 NSH 走原生 `Extensions.activate`）确立为底座共享协议，同时驱动可开关主页桌面（`core.home`，顶部 AI 入口 + iOS 风格拖拽 + 组件库抽屉，支持空间默认模板与个人 Copy-on-Write 覆盖层）及 `core.tables` 第 5 视图「仪表盘视图」；在 `ManifestV2` 新增第 7 槽位 `UiSlot::HomeWidget`、新增 `POST /api/v1/tables/{id}/aggregate` 白名单聚合契约与 3 个内置 Agent 拼积木 Tools（关联 [ADR-0004](adr/0004-composable-widget-canvas-and-home.md)） |
| #17 | 2027-01-01 | 确立统一知识工作区宿主插件（`core.workspace`）与扁平槽位知识子插件架构，收口 5 大主导航域 | 演进细化 `#11` 并与 `#16`（`core.home`）形成双容器对称架构：对外 100% 沿用 Notion 组织规范（统一树混排、Row-as-Page、`/`、`[[`、`fdb-embed` 纯 Markdown 无损互嵌），底层死守标准 Markdown + PG17 + `object_store` 与扁平 `ManifestV2`（严禁多级递归子插件框架）；新增 `workspace_nodes` 极薄树骨架表与 `UiSlot::WorkspaceNode`/`UiSlot::EditorEmbed` 两槽位，`core.kb`/`core.tables`/`core.meetings`/`core.calendar`/`core.projects` 等通过 `depends_on: ["core.workspace"]` 接入；保留 `core.calendar` 真时间引擎默认开，将 `core.projects` 重定位为 Linear 模式研发工单并改为按需开启（`defaultEnabled: false`，保留后端表零破坏），全端主导航收口为 `Agent · 主页 · 知识库 · 记忆 · 插件`（关联 [ADR-0005](adr/0005-unified-knowledge-workspace-and-resource-plugins.md)） |
