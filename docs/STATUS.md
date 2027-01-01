---
description: L3 运行态短快照；查看当前正式版本基线、主线推进焦点与本地常用校验命令时读取。
---

# FDBase 当前状态快照（`docs/STATUS.md` · L3）

> **维护说明**：本文件只记录当前正式基线与主线焦点（严格 `<= 80` 行）。动态进展只更新这里，绝不散抄进 `AGENTS.md` 或 `docs/DECISIONS.md`；已完成的历史阶段成果归入 [CHANGELOG.md](../CHANGELOG.md) 或 `docs/archive/`。

## 当前正式版本基线

- **最新正式版本**：`v1.0.0+`（6 合 1 纯 Rust Apache-2.0 Monorepo：`server/`、`plugins/`、`apps/{web,NSH,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`）
- **核心引擎**：单一纯 Rust `fdbase`（`fdbased`，Release 单二进制基线 `22.7 MiB` / `23,826,560 B` arm64，警戒红线 `<= 26 MiB`，零 SQLite / 零 `aws-lc-rs`）+ PostgreSQL 17（支持 `fdbase local` 免 Docker 便携运行与 `--features embed-web`）、15 个可开关 Core Plugins、去 SQLite 内置默认 Agent（`fdbase-agent-zeroclaw`）、`MemoryHub` 热冷分层记忆中枢、3 个零厂商纯 Rust 官方引擎与 OpenAPI 3.1（`docs/openapi.json`）
- **文档治理**：全中文 L0–L4 五层上下文体系（总览见 [docs/README.md](README.md)，已定决策见 [docs/DECISIONS.md](DECISIONS.md)，完整路线见 [ROADMAP.md](../ROADMAP.md)）

## 已成型主干能力（ADR-0001 – ADR-0007）

1. **NSH 原生桌面与内置 ZeroClaw（[ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)、[ADR-0003](adr/0003-nsh-native-desktop-architecture.md)、[ADR-0007](adr/0007-builtin-zeroclaw-default-agent.md)）**：`apps/NSH/` 全面取代旧 Electron，进程内 `fdbase-nshm` 嵌入 `edge-core`/`edge-audio` 与便携 PG17；内置 `fdbase-agent-zeroclaw`（Phase 1 + Phase 2 `Z-01`–`Z-06` 全部落地，零 SQLite 门禁）统一接管云端沙箱（含 `SKILL.md` 注入、`SopGraph` DAG、`node_run_task` RBAC+HITL 委托与真实 LLM `summarize()`）与本机默认 Harness（`zeroclaw_local/` 12 模块 `<= 600` 行、接通 Space `MemoryHub`、空 `PATH` 自动默认置顶），并保留 `claude`/`codex`/`pi`/ACP/PTY 自由切换。
2. **双对话核心插件与 ZCode 级对话体验（`core.chat` & `core.bots`）**：独立双入口共享对话底座；`core.bots` 支持群聊 `@mention`/`@all`、8 项能力矩阵、7×24 Cron/事件触发守护进程、ReAct 工具调用与内联 HITL 审批；Web + NSH 双端已落地流式思维链（`thinking_delta` / `reasoning_effort`）、`GET /api/v1/gateway/models` 能力目录、连续工具折叠组、单框 Composer 与分组模型选择器。
3. **双容器工作台与记忆中枢（[ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md)、[ADR-0004](adr/0004-composable-widget-canvas-and-home.md)、[ADR-0005](adr/0005-unified-knowledge-workspace-and-resource-plugins.md)、[ADR-0006](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md)）**：落地 `ManifestV2` 宪法、可编排 Bento 主页（8 Core Plugin 小组件 + 双向 Wire 同步）、Notion 级统一工作区全量打磨（[WORKSPACE_NOTION_POLISH_TASKS.md](WORKSPACE_NOTION_POLISH_TASKS.md) `W1`–`W30`：零 Emoji 单色线性图标与 `repo-lint` 双门禁、树拖拽/快捷键/回收站、块手柄拖拽/Callout/Toggle/LaTeX/Mermaid/版本历史、Excel 级多维表/公式/Rollup/AND-OR 筛选/Row-as-Page 三态/仪表盘、`fdb-embed` 活互嵌/选区 AI/HITL 知识流管道、Web 端对齐与全媒体子插件优雅降级）及 `MemoryHub` 热冷分层与本地 Harness 记忆隔离。

## 当前主线推进焦点（详单见 [ROADMAP.md §7](../ROADMAP.md)）

- **P0（立即收口）**：对话基座第二层打磨（文件与图片附件、`@` 工作区资源引用、右侧实时资产/Diff 分屏预览、编辑重发与压缩分割线）；（知识工作区 `W1`–`W30` 全量工程与无头验证已收口，待 `install-ui` 真机 5 项视觉复核；Bento Home & 多维表第 5 视图「仪表盘」`T1`–`T10` 已收口）。
- **P1（核心护城河）**：`core.bots` 面板绑定本机 Harness 路由；NSH Meetings 离线录音纪要闭环与全局 Approvals / UI 槽位；外部认证浏览器按 MCP/插件解耦接入；1–2 个高频 IM 审批通道与 iOS `FeatureBots` 补齐（Android 战略暂缓）。
- **P2（对外开放准备）**：60 秒开箱引导与本机常见 AI 工具模型配置一键导入；macOS 签名公证 + `fdbase-updater` 应用内自动更新；便携 PG17 加密备份与恢复；`ChatCanvas.tsx` 薄视图瘦身。

## 常用本地校验命令速查

| 命令 | 用途 |
| :--- | :--- |
| `make smart-fast` | 按当前 Diff 自动触发最小精准增量门禁（日常迭代默认） |
| `make lint-repo` | 运行 `tools/repo-lint.mjs` 全仓确定性规范与文档防腐烂门禁 |
| `make test-tools` | 运行 `tools/` 门禁与工程脚本单元测试 |
| `make test-desktop` | 运行 `apps/NSH/` 原生桌面端快速验证套件 |
| `make -C apps/NSH install` | 打包并安装最新 `/Applications/FDBase.app`（纯 UI 热更用 `install-ui`） |
| `make fast` | 合并前全量快速门禁（repo-lint + server + apps/web） |
