---
description: L3 运行态短快照；查看当前正式版本基线、主线推进焦点与本地常用校验命令时读取。
---

# FDBase 当前状态快照（`docs/STATUS.md` · L3）

> **维护说明**：本文件只记录当前正式基线与主线焦点（严格 `<= 80` 行）。动态进展只更新这里，绝不散抄进 `AGENTS.md` 或 `docs/DECISIONS.md`；已完成的历史阶段成果归入 [CHANGELOG.md](../CHANGELOG.md) 或 `docs/archive/`。

## 当前正式版本基线

- **最新正式版本**：`v1.0.0`（2026-12-31，参见 [CHANGELOG.md](../CHANGELOG.md)）
- **仓库形态**：公开 Apache-2.0 6 合 1 纯 Rust Monorepo（`server/`、`plugins/`、`apps/{web,desktop,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`）
- **核心引擎**：单一纯 Rust `fdbased` + PostgreSQL 17（14 个可开关 Core Plugins，已移除硬编码 `core.rag` / `pgvector` 并转向插件化记忆架构 + 纯 Rust 精选外部插件 + OpenAPI 3.1 `docs/openapi.json` 共 159 paths / 348 schemas）
- **文档治理**：已升级为全中文 L0–L4 五层上下文体系（总览见 [docs/README.md](README.md)，已定决策见 [docs/DECISIONS.md](DECISIONS.md)）

## 当前主线焦点

按 [ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md) 与 [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) 双线推进：

1. **桌面端一体化收口（Self-Hosting MVP）**：在 `apps/desktop/` 本地打包承载 `apps/web/` React 19 UI，完成 UDS / Named Pipe 安全 IPC 收口。
2. **纯 Rust 三层 Harness 漏斗与保活**：升级 L1 原生 `claude` / `codex` 与 L2 `acp_stdio.rs` + ACP Registry 发现，落地 Git Worktree Threads 并发隔离、`agent-shim` 进程保活、PTY 兜底与 Folder Trust 边界。
3. **统一工作区与全插件化收口（`ADR-0002`）**：按统一工作区心智与全插件化宪法收敛官方主仓插件边界（退出第三方 SaaS 通道长期维护），聚焦打磨硬核数据引擎与 `MemoryHub` / 6 UI 槽位基础契约。

## 常用本地校验命令速查

| 命令 | 用途 |
| :--- | :--- |
| `make smart-fast` | 按当前 Diff 自动触发最小精准增量门禁（日常迭代默认） |
| `make lint-repo` | 运行 `tools/repo-lint.mjs` 全仓确定性规范与文档防腐烂门禁 |
| `make test-tools` | 运行 `tools/` 门禁与工程脚本单元测试 |
| `make test-desktop` | 运行 `apps/desktop/` 桌面端快速验证套件 |
| `make fast` | 合并前全量快速门禁（repo-lint + server + apps/web） |
