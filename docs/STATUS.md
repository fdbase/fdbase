---
description: L3 运行态短快照；查看当前正式版本基线、主线推进焦点与本地常用校验命令时读取。
---

# FDBase 当前状态快照（`docs/STATUS.md` · L3）

> **维护说明**：本文件只记录当前正式基线与主线焦点（严格 `<= 80` 行）。动态进展只更新这里，绝不散抄进 `AGENTS.md` 或 `docs/DECISIONS.md`；已完成的历史阶段成果归入 [CHANGELOG.md](../CHANGELOG.md) 或 `docs/archive/`。

## 当前正式版本基线

- **最新正式版本**：`v1.0.0`（2026-12-31，参见 [CHANGELOG.md](../CHANGELOG.md)）
- **仓库形态**：公开 Apache-2.0 6 合 1 纯 Rust Monorepo（`server/`、`plugins/`、`apps/{web,NSH,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`）
- **核心引擎**：单一纯 Rust `fdbased` + PostgreSQL 17（15 个可开关 Core Plugins 含 `core.bots` + `MemoryHub` 插件化记忆窄腰 + 3 个零厂商纯 Rust 官方引擎 `ext-office-refinery` / `ext-matrix-extractor` / `ext-webhook-ingest` + OpenAPI 3.1 `docs/openapi.json`）
- **文档治理**：已升级为全中文 L0–L4 五层上下文体系（总览见 [docs/README.md](README.md)，已定决策见 [docs/DECISIONS.md](DECISIONS.md)）

## 当前主线焦点

[ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)、[ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) 与 [ADR-0003](adr/0003-nsh-native-desktop-architecture.md) 核心工程能力持续推进：

1. **Longbridge NSH 原生桌面端与多 Harness 融合（`ADR-0003` & `ADR-0001`）**：
   - **原生重构（`apps/NSH/`）**：以 Longbridge NSH 原生桌面端全面取代旧版 Electron `apps/desktop/`，通过进程内 `crates/fdbase-nshm` 零 IPC 嵌入 `edge-core`/`edge-audio`、叠加 `cap-std` 工作区能力句柄与本地便携 PG17 托管，保留 `fdbase-node` 与 240+ `edge` 测试及 Wire Parity；
   - **Phase 1–3 核心能力**：保留并原生化 L1 `claude`/`codex`/`pi` + L2 30+ ACP Registry + L3 PTY、`worktree.rs`、`agent_shim.rs`、`folder_trust.rs`、`fallback.rs`、`usage_limits.rs`、`ssh_node.rs`、`edge-audio` 离线听写与 PIPL 录音合规、`core.bots` 多 Bot 协作与 6 大 UI 扩展槽位；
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
| `make test-desktop` | 运行 `apps/NSH/` 原生桌面端快速验证套件 |
| `make fast` | 合并前全量快速门禁（repo-lint + server + apps/web） |
