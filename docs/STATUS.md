---
description: L3 运行态短快照；查看当前正式版本基线、主线推进焦点与本地常用校验命令时读取。
---

# FDBase 当前状态快照（`docs/STATUS.md` · L3）

> **维护说明**：本文件只记录当前正式基线与主线焦点（严格 `<= 80` 行）。动态进展只更新这里，绝不散抄进 `AGENTS.md` 或 `docs/DECISIONS.md`；已完成的历史阶段成果归入 [CHANGELOG.md](../CHANGELOG.md) 或 `docs/archive/`。

## 当前正式版本基线

- **最新正式版本**：`v1.0.0+`（6 合 1 纯 Rust Apache-2.0 Monorepo：`server/`、`plugins/`、`apps/{web,NSH,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`）
- **核心引擎**：单一纯 Rust `fdbase`（`fdbased`，Release 单二进制基线 `22.7 MiB` / `23,826,560 B` arm64，警戒红线 `<= 26 MiB`，零 SQLite / 零 `aws-lc-rs`）+ PostgreSQL 17（支持 `fdbase local` 免 Docker 便携运行与 `--features embed-web`）、15 个可开关 Core Plugins、去 SQLite 内置默认 Agent（`fdbase-agent-zeroclaw`）、`MemoryHub` 热冷分层记忆中枢、3 个零厂商纯 Rust 官方引擎 + 2 个外部参考插件（`ext-auth-browser`、`ext-channel-im-bridge`）与 OpenAPI 3.1（`docs/openapi.json`）
- **文档治理**：全中文 L0–L4 五层上下文体系（总览见 [docs/README.md](README.md)，已定决策见 [docs/DECISIONS.md](DECISIONS.md)，完整路线见 [ROADMAP.md](../ROADMAP.md)）

## 已闭环主干基线（ADR-0001–ADR-0007 + ROADMAP §7 P0/P1/P2 + ZC-01–ZC-33）

1. **NSH 原生桌面与内置 ZeroClaw（[ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)、[ADR-0003](adr/0003-nsh-native-desktop-architecture.md)、[ADR-0007](adr/0007-builtin-zeroclaw-default-agent.md)）**：`apps/NSH/` 进程内零 IPC `fdbase-nshm` 嵌入 `edge-core`/`edge-audio` 与便携 PG17；内置 `fdbase-agent-zeroclaw`（`Z-01`–`Z-06` 全量落地，零 SQLite 门禁）统一接管云端沙箱与本机默认 Harness，保留 `claude`/`codex`/`pi`/ACP/PTY 自由切换；收口 `MeetingsView`（离线录音→听写→纪要→Page/Table/MemoryHub）、`ApprovalsView`、`ExtensionSlotHost`（6 大安全 UI 槽位）、60 秒开箱引导与本机模型 Vault 导入、macOS 签名公证/自动增量更新、PG17 + `blobs` 加密备份恢复与 11 项实机视觉打磨。
2. **ZCode 级桌面交互与全链路配置闭环（[ZCODE_DESKTOP_POLISH_TASKS.md](ZCODE_DESKTOP_POLISH_TASKS.md) `ZC-01`–`ZC-33`）**：
   - **对话流、动效与壳层**：WCAG AA 对比度校准与 GPUI 原生动效底座（`reduceMotion` 守卫、零闪屏 `ToneDialog`、30Hz 节电）、Scroll-Aware 自适应合批、统一 Markdown/代码块工具栏、分类工具专卡/Subagent 下钻、三合一 `HitlApprovalCard` + `AskUserQuestion`、单框 Steer/Queue/中文 `@` 与 `、` 别名/全窗拖拽与富粘贴、分层 Esc 退栈、SSE 断线/429 行内恢复、Turn Checkpoint 冲突预检回滚、Git Stage/Discard/Commit 闭环与页内 `⌘F`。
   - **供应商网关与多作用域配置**：PG17 Gateway 支持 `openai_responses`/Gemini 补全/`ttft_ms` 探针/流前 `Retry-After` 重试/单模型 Overlay/零明文克隆；PG17 MCP 单工具裁剪与统计 + Dry-Run 三态导入；`SettingsView` 三层作用域隔离、按角色与 Bot 岗位模型分派、受信任代理/CA 与 Worktree 生命周期闸门。
3. **双对话核心插件与第二层对话体验（`core.chat` & `core.bots` · P0-2 / P1-1 / P1-3）**：Web + NSH 双端对齐富附件输入、`@` 资源引用、`/` Slash 命令、右侧实时资产/Diff 分屏预览、编辑重发/重生成/压缩分割线与 `MemoryInline` 内联记忆引用/沉淀/Dream 批审；`core.bots` 打通 `node_run_task` RBAC+HITL 委托与本机 Harness 路由绑定；`ChatCanvas.tsx` 瘦身至 `<= 400` 行；iOS `FeatureBots`（6/6 测试全绿）补齐 macOS NSH + Web + iOS 三端闭环。
4. **双容器工作台、记忆演进与插件生态（ADR-0002 / ADR-0004 / ADR-0005 / ADR-0006 · P0-1 / P2-3）**：Bento Home（`T1`–`T10`）、Notion 级统一工作区（[WORKSPACE_NOTION_POLISH_TASKS.md](WORKSPACE_NOTION_POLISH_TASKS.md) `W1`–`W30`）与 `MemoryHub` 记忆演进（[MEMORY_EVOLUTION_PLAYBOOK.md](MEMORY_EVOLUTION_PLAYBOOK.md) `M1`–`M8` / `E1`–`E7`：`core.memory_dreamer`、策略模板、遗忘证明、跨空间偏好、本机导入与 Web/NSH 全量打磨 `memory-100x-polish`）全部落地；社区插件脚手架 `plugins/templates/starter-plugin` 与外部参考插件 `ext-auth-browser`、`ext-channel-im-bridge`（`plugins/examples/`）独立通过校验。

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
