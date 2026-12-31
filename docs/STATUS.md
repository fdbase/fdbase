---
description: L3 运行态短快照；查看当前正式版本基线、主线推进焦点与本地常用校验命令时读取。
---

# FDBase 当前状态快照（`docs/STATUS.md` · L3）

> **维护说明**：本文件只记录当前正式基线与主线焦点（严格 `<= 80` 行）。动态进展只更新这里，绝不散抄进 `AGENTS.md` 或 `docs/DECISIONS.md`；已完成的历史阶段成果归入 [CHANGELOG.md](../CHANGELOG.md) 或 `docs/archive/`。

## 当前正式版本基线

- **最新正式版本**：`v1.0.0`（2026-12-31，参见 [CHANGELOG.md](../CHANGELOG.md)）
- **仓库形态**：公开 Apache-2.0 6 合 1 纯 Rust Monorepo（`server/`、`plugins/`、`apps/{web,desktop,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`）
- **核心引擎**：单一纯 Rust `fdbased` + PostgreSQL 17（14 个可开关 Core Plugins + `MemoryHub` 插件化记忆窄腰 + 3 个零厂商纯 Rust 官方引擎 `ext-office-refinery` / `ext-matrix-extractor` / `ext-webhook-ingest` + OpenAPI 3.1 `docs/openapi.json` 共 161 paths / 358 schemas）
- **文档治理**：已升级为全中文 L0–L4 五层上下文体系（总览见 [docs/README.md](README.md)，已定决策见 [docs/DECISIONS.md](DECISIONS.md)）

## 当前主线焦点

按 [ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md) 与 [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) 双线推进：

1. **桌面端一体化收口（`ADR-0001`）**：持续推进 `apps/desktop/` 本地打包承载 `apps/web/` React 19 UI、UDS/Named Pipe IPC、三层 Harness 漏斗、`agent-shim` 与远端 `fdbase-node`。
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
