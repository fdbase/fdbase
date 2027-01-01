---
description: L3 运行态短快照；查看当前正式版本基线、主线推进焦点与本地常用校验命令时读取。
---

# FDBase 当前状态快照（`docs/STATUS.md` · L3）

> **维护说明**：本文件只记录当前正式基线与主线焦点（严格 `<= 80` 行）。动态进展只更新这里，绝不散抄进 `AGENTS.md` 或 `docs/DECISIONS.md`；已完成的历史阶段成果归入 [CHANGELOG.md](../CHANGELOG.md) 或 `docs/archive/`。

## 当前正式版本基线

- **最新正式版本**：`v1.0.0+`（6 合 1 纯 Rust Monorepo，核心遵循 FDBase Open Source License，SDK 与 `plugins/` 遵循纯 Apache-2.0：`server/`、`plugins/`、`apps/{web,NSH,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`）
- **核心引擎**：单一纯 Rust `fdbase`（`fdbased`，Release 单二进制基线 `22.7 MiB` arm64，警戒红线 `<= 26 MiB`，零 SQLite / 零 `aws-lc-rs`）+ PostgreSQL 17（支持 `fdbase local` 免 Docker 便携运行与 `--features embed-web`）、15 个可开关 Core Plugins、去 SQLite 内置默认 Agent（`fdbase-agent-zeroclaw`）、`MemoryHub` 热冷分层记忆中枢、3 个零厂商纯 Rust 官方引擎 + 2 个外部参考插件（`ext-auth-browser`、`ext-channel-im-bridge`）与 OpenAPI 3.1（`docs/openapi.json`）
- **文档治理**：全中文 L0–L4 五层上下文体系（总览见 [docs/README.md](README.md)，已定决策见 [docs/DECISIONS.md](DECISIONS.md)，完整路线见 [ROADMAP.md](../ROADMAP.md)）

## 已闭环主干基线（全轨道合入 `main`）

1. **NSH 原生桌面与内置 ZeroClaw（[ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)、[ADR-0003](adr/0003-nsh-native-desktop-architecture.md)、[ADR-0007](adr/0007-builtin-zeroclaw-default-agent.md)）**：`apps/NSH/` 进程内零 IPC `fdbase-nshm` 嵌入 `edge-core`/`edge-audio` 与便携 PG17；内置 `fdbase-agent-zeroclaw`（`Z-01`–`Z-06` 全量落地，零 SQLite 门禁）统一接管云端沙箱与本机默认 Harness，并保留 `claude`/`codex`/`pi`/ACP/PTY 自由切换与运行时诊断。
2. **统一知识工作区与 Bento Home（[ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md)、[ADR-0004](adr/0004-composable-widget-canvas-and-home.md)、[ADR-0005](adr/0005-unified-knowledge-workspace-and-resource-plugins.md) · `W1`–`W30` / `T1`–`T10`）**：落地 `ManifestV2` 宪法、可编排 Bento 主页（8 Core Plugin 小组件 + 双向 Wire 同步）与 Notion 级知识工作区全量打磨（[WORKSPACE_NOTION_POLISH_TASKS.md](WORKSPACE_NOTION_POLISH_TASKS.md) `W1`–`W30`）。
3. **Memory 100x 热冷分层记忆中枢（[ADR-0006](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md) · `M1`–`M8` / `E1`–`E7`）**：完成 `MemoryHub` 热冷分层、`core.memory_dreamer` 梦境演进、策略模板、遗忘证明、跨空间偏好、本地 Harness 记忆隔离与导入及 Web/NSH 内联引用/沉淀/Dream 批审闭环（[MEMORY_EVOLUTION_PLAYBOOK.md](MEMORY_EVOLUTION_PLAYBOOK.md)）。
4. **ZCode 级桌面打磨（[ZCODE_DESKTOP_POLISH_TASKS.md](ZCODE_DESKTOP_POLISH_TASKS.md) · `ZC-01`–`ZC-33`）**：WCAG AA 对比度与 GPUI 原生动效底座、Scroll-Aware 合批、统一 Markdown/代码块/工具专卡/Subagent 下钻、三合一 `HitlApprovalCard` + `AskUserQuestion`、Steer/Queue/草稿历史/中文 `@` 与 `、` 别名、分层 Esc 退栈、Turn Checkpoint 回滚、Git 闭环、PG17 Gateway（`openai_responses`/Gemini/`ttft_ms`/Overlay）与三层作用域 `SettingsView`。
5. **Codync 级端到端协同打磨（`C1`–`C18`）**：收敛三端核心路径——`Speech`/`voice_shortcut` 离线听写代际隔离、审批卡脱敏折叠与双击 Esc 停流、6 位 SAS 设备配对（Commit-then-Reveal）与登出吊销边界、iOS 零泄漏加密 APNs 4 档通知分级（`Needs you` 独占角标）、Share 扩展 `.mappedIfSafe` 有界上传与 Widget 切服清零防串台。
6. **ROADMAP §7 全量收口（P0 / P1 / P2）**：
   - **P0**：`core.chat` 第二层对话体验（富附件、`@` 资源引用、`/` 命令、右侧实时资产/Diff 分屏、编辑重发/重生成/压缩分割线、`ChatCanvas.tsx` 瘦身 `<= 400` 行）与知识/记忆闭环。
   - **P1**：`core.bots` 本机 Harness 路由绑定与 `node_run_task` RBAC+HITL 委托；NSH `MeetingsView`、`ApprovalsView`、`ExtensionSlotHost`（6 安全 UI 槽位）；iOS `FeatureBots`（群聊频道、`@mention`/`@all`、流式思考/工具折叠、模型与思考深度切换、内联审批）；外部参考插件 `ext-auth-browser` 与 `ext-channel-im-bridge`。
   - **P2**：60 秒三步开箱引导与本机模型配置 Vault 批量导入；macOS 签名公证 + `fdbase-updater` 应用内增量更新；PG17 + `blobs` 加密备份恢复与社区插件脚手架 `plugins/templates/starter-plugin`。

## 下一阶段关注重点

- **长稳体验与实机回归**：推进 macOS NSH + Web + iOS 三端联动实机联调、签名公证流水线演练、工作区真机视觉复核与记忆演进长期压测。

## 常用本地校验命令速查

| 命令 | 用途 |
| :--- | :--- |
| `make smart-fast` | 按当前 Diff 自动触发最小精准增量门禁（日常迭代默认） |
| `make lint-repo` | 运行 `tools/repo-lint.mjs` 全仓确定性规范与文档防腐烂门禁 |
| `make test-tools` | 运行 `tools/` 门禁与工程脚本单元测试 |
| `make test-desktop` | 运行 `apps/NSH/` 原生桌面端快速验证套件 |
| `make -C apps/NSH install` | 打包并安装最新 `/Applications/FDBase.app`（纯 UI 热更用 `install-ui`） |
| `make fast` | 合并前全量快速门禁（repo-lint + server + apps/web） |
