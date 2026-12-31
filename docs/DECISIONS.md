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
| #7 | 2026-12-31 | 桌面端一体化收口，告别 Launcher 两层皮 | `apps/desktop/` 演进为本地打包承载 `apps/web/` React 19 UI 的一体化工作台，通过 UDS/Named Pipe 直连本机 `fdbase-edge`，兼容免 Docker 便携 PG17 与远端实例；同步演进 `apps/desktop/AGENTS.md` 历史薄壳红线（关联 [ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)、[apps/desktop/AGENTS.md](../apps/desktop/AGENTS.md)） |
| #8 | 2026-12-31 | 本地多 Coding Agent Harness 采用纯 Rust「三层兼容漏斗」 | L1 原生直连 `claude`/`codex`/`pi` + L2 纯 Rust `acp_stdio.rs` 与 ACP Registry 通吃长尾 + L3 Worktree 内置 PTY 终端兜底，统一归一化为 `LocalHarnessEvent`；不引入 Python/Node 外部网关，保留纯 Rust 单二进制优势（关联 [ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)） |
| #9 | 2026-12-31 | 锁定运行时可靠性原语与 `core.bots` 编排边界 | `agent-shim` 重启保活、Git Worktree Threads、跨 Agent Fallback 链与 SSH 远端 `fdbase-node` 落位 `fdbase-edge`/`fdbase-node`；Named Bots、群聊 `@mention`/`@all` 与 `team` MCP 落位可开关 Core Plugin `core.bots`（`fdbase-mod-bots`）并配合桌面 UI Extension Slots，不膨胀 L1 微核（关联 [ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)） |
| #10 | 2026-12-31 | 全仓文档体系升级为全中文 L0–L4 五层上下文治理 | 建立常驻入口（L0）、稳定契约与只追加决策表 `docs/DECISIONS.md`（L1）、专题知识与复盘（L2）、运行态短快照 `docs/STATUS.md`（L3）及只读冷归档 `docs/archive/`（L4），并在 `tools/repo-lint.mjs` 落地相对死链、归档回链隔离与决策编号连续性门禁（关联 [docs/README.md](README.md)、[docs/STATUS.md](STATUS.md)） |
