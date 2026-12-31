---
description: L3 运行态短快照；查看当前正式版本基线、主线推进焦点与本地常用校验命令时读取。
---

# FDBase 当前状态快照（`docs/STATUS.md` · L3）

> **维护说明**：本文件只记录当前正式基线与主线焦点（严格 `<= 80` 行）。动态进展只更新这里，绝不散抄进 `AGENTS.md` 或 `docs/DECISIONS.md`；已完成的历史阶段成果归入 [CHANGELOG.md](../CHANGELOG.md) 或 `docs/archive/`。

## 当前正式版本基线

- **最新正式版本**：`v1.0.0`（2026-12-31，参见 [CHANGELOG.md](../CHANGELOG.md)）
- **仓库形态**：公开 Apache-2.0 6 合 1 纯 Rust Monorepo（`server/`、`plugins/`、`apps/{web,desktop,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`）
- **核心引擎**：单一纯 Rust `fdbased` + PostgreSQL 17（15 个可开关 Core Plugins 含 `core.bots` + `MemoryHub` 插件化记忆窄腰 + 3 个零厂商纯 Rust 官方引擎 `ext-office-refinery` / `ext-matrix-extractor` / `ext-webhook-ingest` + OpenAPI 3.1 `docs/openapi.json`）
- **文档治理**：已升级为全中文 L0–L4 五层上下文体系（总览见 [docs/README.md](README.md)，已定决策见 [docs/DECISIONS.md](DECISIONS.md)）

## 当前主线焦点

[ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md) 与 [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) 双线核心工程能力均已落盘：

1. **桌面端多 Harness 与插件化融合（`ADR-0001` Phase 1–3 已落地）**：
   - **Phase 1 自举闭环**：`apps/desktop/` 内嵌打包 `apps/web/dist` 并通过加固 `fdb-app://workbench` 协议承载；升级 L1 `claude` / `codex`（`DiffPatch` / `Usage` / `thread/resume|fork|compact`）与 L2 Login Shell `PATH` 探测 + 纯 Rust 30+ ACP Registry；落地纯 Rust `worktree.rs`、`agent_shim.rs`（`setsid` + UDS 行号 ACK + HITL 保活）、`pty.rs`（Worktree 绑定 PTY）与 `folder_trust.rs`，并打通 `edge-core` IPC 与 Electron 类型安全桥接；
   - **Phase 2 多 Bot 协作与多机可靠性**：落地可开关 Core Plugin `core.bots`（`fdbase-mod-bots`、`0024_bots.sql`、群聊 `@mention` / `@all` 并发路由与末位汇总、内置 `team` MCP 工具）；落地跨 Agent/账号 `fallback.rs` 共享冷却与无损交棒、零推理调用 `usage_limits.rs`、`ssh_node.rs` 远端 `fdbase-node` 纳管与 `edge-audio` 离线语音听写派活闭环；
   - **Phase 3 插件矩阵与 UI 扩展槽位**：落地 Bot × Obsidian 插件声明式 RBAC 能力矩阵（`bot_plugin_bindings`），并在工作台打通 4 类受控 UI 扩展槽位（`NavRail` 动态显隐、右侧 `DesktopInspectorDrawer`、Chat `DiffPatchArtifactCard`、`⌘K` 快捷动作）与 `BotsMatrixView`。
2. **统一工作区与全插件化宪法（`ADR-0002` 四步已落地）**：
   - **Step 1**：主仓已清除 4 个第三方 SaaS 插件并在 `tools/repo-lint.mjs` 固化 `official-plugin-boundary` 门禁，`plugins/`、`server/` 测试与 `site/` 全量对齐；
   - **Step 2**：`core.tables` 落地 Row-as-Page（`body_markdown`）、多视图（表格/看板/日历/画廊）、Obsidian `Markdown + YAML Frontmatter` 双向无损投影，Web 落地 `SourcePreviewSheet` 双面卡片，硬化 `ext-office-refinery` 与 `ext-matrix-extractor`；
   - **Step 3**：落地 `MemoryHub` 窄腰（`0023_memory_hub.sql`、Space RBAC + `fdb://` 强制溯源 + 内置 PG17 / 外部 MCP 驱动 + `SKILL.md` 策略、3 个内置 Agent Tools）与右侧透明记忆抽屉；
   - **Step 4**：升级 `ManifestV2` 宪法校验（G0–G3 / 5 能力槽 / 5+1 载体 / 6 UI 槽位 / 零出站策略），落地 `GET /api/v1/extensions/catalog` 统一收编 Core/Sidecar/MCP/Skill/Harness，以及 Web G1 声明式 UI 渲染器与 G2 `@fdbase/ui-bridge` 隔离沙箱画布。

## 常用本地校验命令速查

| 命令 | 用途 |
| :--- | :--- |
| `make smart-fast` | 按当前 Diff 自动触发最小精准增量门禁（日常迭代默认） |
| `make lint-repo` | 运行 `tools/repo-lint.mjs` 全仓确定性规范与文档防腐烂门禁 |
| `make test-tools` | 运行 `tools/` 门禁与工程脚本单元测试 |
| `make test-desktop` | 运行 `apps/desktop/` 桌面端快速验证套件 |
| `make fast` | 合并前全量快速门禁（repo-lint + server + apps/web） |
