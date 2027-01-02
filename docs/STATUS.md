---
description: L3 运行态短快照；查看当前正式版本基线、主线推进焦点与本地常用校验命令时读取。
---

# FDBase 当前状态快照（`docs/STATUS.md` · L3）

> **维护说明**：本文件只记录当前正式基线与主线焦点（严格 `<= 80` 行）。动态进展只更新这里，绝不散抄进 `AGENTS.md` 或 `docs/DECISIONS.md`；已完成的历史阶段成果归入 [CHANGELOG.md](../CHANGELOG.md) 或 `docs/archive/`。

## 当前正式版本基线

- **最新正式版本**：`v1.0.0+`（纯 Rust Monorepo，核心遵循 FDBase Open Source License，SDK 与 `plugins/` 遵循纯 Apache-2.0：`server/`、`plugins/`、`packages/`、`apps/{web,NSH,ios}/`、`site/`、`deploy/`、`docs/`、`tools/`；战略暂缓的 `apps/android/` 已按 [DECISIONS.md #22](DECISIONS.md) 归档至 `archive/android-v1-baseline`）
- **核心引擎**：单一纯 Rust `fdbase`（`fdbased`，零 SQLite / 零 `aws-lc-rs`）+ PostgreSQL 17（支持 `fdbase local` 免 Docker 便携运行与 `--features embed-web`）、**7 个精简可开关 Core Plugins**（`core.chat`、`core.bots`、`core.workspace`、`core.tables`、`core.meetings`、`core.workflows`、`core.calendar`）、内置平台能力（Local Harness / Compute Node、去 SQLite 默认 Agent `fdbase-agent-zeroclaw`、`MemoryHub` 热冷分层记忆中枢）、精简 `plugins/` 底座（`fdbase-plugin-sdk`、通用模板/主题、脚手架与轻量示例）与 OpenAPI 3.1（`docs/openapi.json`）
- **文档治理**：全中文 L0–L4 五层上下文体系（总览见 [docs/README.md](README.md)，已定决策见 [docs/DECISIONS.md](DECISIONS.md)，完整路线见 [ROADMAP.md](../ROADMAP.md)）

## 已闭环主干基线（全轨道合入 `main`）

1. **核心插件激进精简（[DECISIONS.md #21](DECISIONS.md)）**：从 17 个 Core Plugins 收敛至精准 **7 个**（`core.chat`、`core.bots`、`core.workspace`、`core.tables`、`core.meetings`、`core.workflows`、`core.calendar`）；彻底删除 8 个非核心模块（`collab`/`refinery`/`ontology`/`projects`/`gitkb`/`connectors`/`channels`/`devstudio`）；将 `core.kb` 并入 `core.workspace`（统一拥有目录树 + Markdown 页面 + 基础文件）、将 `core.memory_dreamer` 收归 `MemoryHub` 内置整理设置；同步清理 `plugins/` 下重型外部边车与 53 条历史第三方注册表条目。
2. **NSH 原生桌面与内置 ZeroClaw（[ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)、[ADR-0003](adr/0003-nsh-native-desktop-architecture.md)、[ADR-0007](adr/0007-builtin-zeroclaw-default-agent.md)）**：`apps/NSH/` 进程内零 IPC `fdbase-nshm` 嵌入 `edge-core`/`edge-audio` 与便携 PG17；内置 `fdbase-agent-zeroclaw`（`Z-01`–`Z-06` 全量落地，零 SQLite 门禁）统一接管云端沙箱与本机默认 Harness，并保留 `claude`/`codex`/`pi`/ACP/PTY 自由切换与运行时诊断。
3. **统一知识工作区与 Bento Home（[ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md)、[ADR-0004](adr/0004-composable-widget-canvas-and-home.md)、[ADR-0005](adr/0005-unified-knowledge-workspace-and-resource-plugins.md) · `W1`–`W30` / `T1`–`T10`）**：落地 `ManifestV2` 宪法、可编排 Bento 主页与 Notion 级统一知识工作区（`core.workspace` 统一承载目录树、Markdown 文档与基础文件，详见 [WORKSPACE_NOTION_POLISH_TASKS.md](WORKSPACE_NOTION_POLISH_TASKS.md)）。
4. **Memory 100x 热冷分层记忆中枢（[ADR-0006](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md) · `M1`–`M8` / `E1`–`E7`）**：完成 `MemoryHub` 热冷分层、内置后台整理开关（原 Dreamer 能力收归设置项）、策略模板、遗忘证明、跨空间偏好、本地 Harness 记忆隔离与导入及 Web/NSH 内联引用/沉淀/批审闭环（[MEMORY_EVOLUTION_PLAYBOOK.md](MEMORY_EVOLUTION_PLAYBOOK.md)）。
5. **ZCode 级桌面与 Codync 级多端打磨（`ZC-01`–`ZC-33` / `C1`–`C18`）**：WCAG AA 与 GPUI 动效底座、Scroll-Aware 合批、三合一 `HitlApprovalCard`、Steer/Queue/草稿历史/分层 Esc、Turn Checkpoint、PG17 Gateway 与三层作用域 `SettingsView`；离线听写代际隔离、6 位 SAS 配对与 iOS 零泄漏加密 APNs 4 档通知分级。
6. **ROADMAP §7 全量收口（P0 / P1 / P2）**：`core.chat` 第二层对话体验与 `core.bots` 本机 Harness 委托（`node_run_task` RBAC+HITL）、NSH `MeetingsView`/`ApprovalsView`/`ExtensionSlotHost`、iOS `FeatureBots`、60 秒三步开箱引导、macOS 签名公证 + 增量更新、PG17 + `blobs` 加密备份恢复与社区插件脚手架 `plugins/templates/starter-plugin`。

## 下一阶段关注重点

- **长稳体验与实机回归**：推进 macOS NSH + Web + iOS 三端联动实机联调、签名公证流水线演练、工作区真机视觉复核与记忆演进长期压测。
- **插件平台 v3 与标杆扩展规划（[ADR-0013](adr/0013-vscode-grade-plugin-platform-and-grill-extension.md) / [PLUGIN_PLATFORM_V3_TASKS.md](PLUGIN_PLATFORM_V3_TASKS.md)）**：已落盘 VSCode 级规范化插件体系（双层依赖图、`contributes`/`when`、懒激活、Host APIs、全端统一 `ToneIR v2`）与独立动态问询插件 `fdbase.grill` 融合蓝图，待按 P0–P3b 分切片推进。

## 常用本地校验命令速查

| 命令 | 用途 |
| :--- | :--- |
| `make smart-fast` | 按当前 Diff 自动触发最小精准增量门禁（日常迭代默认） |
| `make lint-repo` | 运行 `tools/repo-lint.mjs` 全仓确定性规范与文档防腐烂门禁 |
| `make test-tools` | 运行 `tools/` 门禁与工程脚本单元测试 |
| `make test-desktop` | 运行 `apps/NSH/` 原生桌面端快速验证套件 |
| `make -C apps/NSH install` | 打包并安装最新 `/Applications/FDBase.app`（纯 UI 热更用 `install-ui`） |
| `make fast` | 合并前全量快速门禁（repo-lint + server + apps/web） |
