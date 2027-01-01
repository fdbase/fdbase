---
description: L3 运行态短快照；查看当前正式版本基线、主线推进焦点与本地常用校验命令时读取。
---

# FDBase 当前状态快照（`docs/STATUS.md` · L3）

> **维护说明**：本文件只记录当前正式基线与主线焦点（严格 `<= 80` 行）。动态进展只更新这里，绝不散抄进 `AGENTS.md` 或 `docs/DECISIONS.md`；已完成的历史阶段成果归入 [CHANGELOG.md](../CHANGELOG.md) 或 `docs/archive/`。

## 当前正式版本基线

- **最新正式版本**：`v1.0.0+`（6 合 1 纯 Rust Apache-2.0 Monorepo：`server/`、`plugins/`、`apps/{web,NSH,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`）
- **核心引擎**：单一纯 Rust `fdbase`（`fdbased`，Release 单二进制基线 `22.7 MiB` / `23,826,560 B` arm64，警戒红线 `<= 26 MiB`，零 SQLite / 零 `aws-lc-rs`）+ PostgreSQL 17（支持 `fdbase local` 免 Docker 便携运行与 `--features embed-web`）、15 个可开关 Core Plugins、去 SQLite 内置默认 Agent（`fdbase-agent-zeroclaw`）、`MemoryHub` 热冷分层记忆中枢、3 个零厂商纯 Rust 官方引擎与 OpenAPI 3.1（`docs/openapi.json`，219 路径）
- **文档治理**：全中文 L0–L4 五层上下文体系（总览见 [docs/README.md](README.md)，已定决策见 [docs/DECISIONS.md](DECISIONS.md)，完整路线见 [ROADMAP.md](../ROADMAP.md)）

## 已成型主干能力（ADR-0001 – ADR-0007）

1. **NSH 原生桌面与内置 ZeroClaw（[ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)、[ADR-0003](adr/0003-nsh-native-desktop-architecture.md)、[ADR-0007](adr/0007-builtin-zeroclaw-default-agent.md)）**：`apps/NSH/` 全面取代旧 Electron，进程内 `fdbase-nshm` 嵌入 `edge-core`/`edge-audio` 与便携 PG17；内置 `fdbase-agent-zeroclaw`（Phase 1 + Phase 2 `Z-01`–`Z-06` 全部落地，零 SQLite 门禁）统一接管云端沙箱与本机默认 Harness（`zeroclaw_local/` 接通 Space `MemoryHub`、空 `PATH` 自动置顶、直写后台 Shell 与 `agent-shim` 保活），并支持 `claude`/`codex`/`pi`/ACP/PTY 自由切换与 `inspectEffectiveRuntime` 透明诊断。
2. **ZCode 级桌面交互与全链路配置闭环（[ZCODE_DESKTOP_POLISH_TASKS.md](ZCODE_DESKTOP_POLISH_TASKS.md) `ZC-01`–`ZC-33`）**：
   - **对话流、动效与壳层**：WCAG AA 对比度校准与 GPUI 原生动效底座（`reduceMotion` 守卫、零闪屏 `ToneDialog`、方向感知 `<Popover>`、30Hz 节电与失焦停表）、Scroll-Aware 自适应合批（16–20ms/80ms）、统一 Markdown/代码块工具栏与安全送终端、分类工具专卡/Subagent 下钻、三合一 `HitlApprovalCard` + `AskUserQuestion` 5 分钟自动继续、单框 Steer/Queue/草稿历史/中文 `@` 与 `、` 别名/全窗 Dropzone/15KB 富粘贴、5 层 `EscapeDismissStack`、SSE 断线/429 行内恢复、Turn Checkpoint 冲突预检回滚、Git Stage/Discard/Commit 闭环与 `path:line` 高亮预览、页内 `⌘F` 与原生 OS 通知。
   - **供应商网关与多作用域配置**：PG17 Gateway 支持 `openai_responses`/Gemini 补全/`ttft_ms` 探针/流前 `Retry-After` 重试/单模型 Overlay/服务端零明文克隆；PG17 MCP 单工具裁剪与统计 + Dry-Run 三态导入；`SettingsView` 三层作用域隔离（当前实例含非管理员只读 / 本机 Edge 含策略锁 / 应用偏好）、按角色与 Bot 岗位模型分派、受信任代理/CA 与 Worktree 生命周期闸门/孤儿清理。
3. **双容器工作台与记忆中枢（[ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md)、[ADR-0004](adr/0004-composable-widget-canvas-and-home.md)、[ADR-0005](adr/0005-unified-knowledge-workspace-and-resource-plugins.md)、[ADR-0006](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md)）**：落地 `ManifestV2` 宪法、可编排 Bento 主页（8 Core Plugin 小组件 + 双向 Wire 同步）、Notion 级统一工作区全量打磨（[WORKSPACE_NOTION_POLISH_TASKS.md](WORKSPACE_NOTION_POLISH_TASKS.md) `W1`–`W30`）及 `MemoryHub` 热冷分层与本地 Harness 记忆隔离。

## 当前主线推进焦点（详单见 [ROADMAP.md §7](../ROADMAP.md)）

- **P0（收口验证）**：ZCode 桌面打磨 `ZC-01`–`ZC-33`（Wave 1–4 工程实现与回归单测已落地，待最终 `make -C apps/NSH fast` 终验与 `install-ui` 亮/暗真机目视冒烟）；知识工作区 `W1`–`W30` 与 Bento Home / 多维表仪表盘 `T1`–`T10` 已收口。
- **P1（核心护城河）**：`core.bots` 面板绑定本机 Harness 路由；NSH Meetings 离线录音纪要闭环与全局 Approvals / UI 槽位；外部认证浏览器按 MCP/插件解耦接入；1–2 个高频 IM 审批通道与 iOS `FeatureBots` 补齐（Android 战略暂缓）。
- **P2（对外开放准备）**：60 秒开箱引导完善；macOS 签名公证 + `fdbase-updater` 应用内自动更新；便携 PG17 加密备份与恢复；`ChatCanvas.tsx` 薄视图瘦身。

## 常用本地校验命令速查

| 命令 | 用途 |
| :--- | :--- |
| `make smart-fast` | 按当前 Diff 自动触发最小精准增量门禁（日常迭代默认） |
| `make lint-repo` | 运行 `tools/repo-lint.mjs` 全仓确定性规范与文档防腐烂门禁 |
| `make test-tools` | 运行 `tools/` 门禁与工程脚本单元测试 |
| `make test-desktop` | 运行 `apps/NSH/` 原生桌面端快速验证套件 |
| `make -C apps/NSH install` | 打包并安装最新 `/Applications/FDBase.app`（纯 UI 热更用 `install-ui`） |
| `make fast` | 合并前全量快速门禁（repo-lint + server + apps/web） |
