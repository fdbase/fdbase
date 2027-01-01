---
description: L3 运行态短快照；查看当前正式版本基线、主线推进焦点与本地常用校验命令时读取。
---

# FDBase 当前状态快照（`docs/STATUS.md` · L3）

> **维护说明**：本文件只记录当前正式基线与主线焦点（严格 `<= 80` 行）。动态进展只更新这里，绝不散抄进 `AGENTS.md` 或 `docs/DECISIONS.md`；已完成的历史阶段成果归入 [CHANGELOG.md](../CHANGELOG.md) 或 `docs/archive/`。

## 当前正式版本基线

- **最新正式版本**：`v1.0.0+`（6 合 1 纯 Rust Apache-2.0 Monorepo：`server/`、`plugins/`、`apps/{web,NSH,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`）
- **核心引擎**：单一纯 Rust `fdbase`（`fdbased`，Release 单二进制基线 `22.7 MiB` / `23,826,560 B` arm64，警戒红线 `<= 26 MiB`，零 SQLite / 零 `aws-lc-rs`）+ PostgreSQL 17（支持 `fdbase local` 免 Docker 便携运行与 `--features embed-web`）、15 个可开关 Core Plugins、去 SQLite 内置默认 Agent（`fdbase-agent-zeroclaw`）、`MemoryHub` 热冷分层记忆中枢、3 个零厂商纯 Rust 官方引擎 + 2 个外部参考插件（`ext-auth-browser`、`ext-channel-im-bridge`）与 OpenAPI 3.1（`docs/openapi.json`）
- **文档治理**：全中文 L0–L4 五层上下文体系（总览见 [docs/README.md](README.md)，已定决策见 [docs/DECISIONS.md](DECISIONS.md)，完整路线见 [ROADMAP.md](../ROADMAP.md)）

## 已闭环主干基线（ADR-0001–ADR-0007 + ROADMAP §7 P0/P1/P2 全量完成）

1. **NSH 原生桌面与内置 ZeroClaw（ADR-0001 / ADR-0003 / ADR-0007）**：`apps/NSH/` 进程内零 IPC `fdbase-nshm` 嵌入 `edge-core`/`edge-audio` 与便携 PG17；内置 `fdbase-agent-zeroclaw`（`Z-01`–`Z-06` 全量落地，零 SQLite 门禁）统一接管云端沙箱与本机默认 Harness；已收口 `MeetingsView`（离线录音→听写→纪要→Page/Table/MemoryHub）、`ApprovalsView`（独立 HITL 审批中心）、`ExtensionSlotHost`（6 大声明式安全 UI 槽位接入导航壳）、60 秒开箱引导与本机模型配置 Vault 一键导入、macOS 签名公证/自动增量更新及 PG17 + `blobs` 加密备份/恢复/远端同步。
2. **双对话核心插件与第二层对话体验（`core.chat` & `core.bots` · P0-2 / P1-1 / P1-3）**：Web + NSH 双端对齐富附件输入、`@` Space 资源引用、`/` Slash 命令、右侧实时资产/Diff 分屏预览、编辑重发/重生成/压缩分割线；`core.bots` 打通 `node_run_task` RBAC+HITL 委托与本机 Harness 路由绑定；`apps/web/src/views/ChatCanvas.tsx` 瘦身至 312 行（`<= 400` 行红线）；iOS `FeatureBots`（6/6 测试全绿）补齐 macOS NSH + Web + iOS 三端主力闭环。
3. **双容器工作台、记忆中枢与插件生态（ADR-0002 / ADR-0004 / ADR-0005 / ADR-0006 · P0-1 / P2-3）**：Bento Home（T1–T10）、Notion 级统一工作区（`workspace_nodes`、Row-as-Page、Saved Views、Obsidian 投影）与 `MemoryHub` 热冷分层全部就绪；社区插件脚手架 `plugins/templates/starter-plugin` + `scaffold-plugin.sh` 与外部参考插件 `ext-auth-browser`、`ext-channel-im-bridge`（`plugins/examples/`）独立落地并通过校验。

## 下一阶段关注重点

- **长稳体验与实机回归**：持续推进 macOS NSH + Web + iOS 三端联动实机联调、签名公证流水线演练与 [MEMORY_EVOLUTION_PLAYBOOK.md](MEMORY_EVOLUTION_PLAYBOOK.md) M1–M8 记忆演进。

## 常用本地校验命令速查

| 命令 | 用途 |
| :--- | :--- |
| `make smart-fast` | 按当前 Diff 自动触发最小精准增量门禁（日常迭代默认） |
| `make lint-repo` | 运行 `tools/repo-lint.mjs` 全仓确定性规范与文档防腐烂门禁 |
| `make test-tools` | 运行 `tools/` 门禁与工程脚本单元测试 |
| `make test-desktop` | 运行 `apps/NSH/` 原生桌面端快速验证套件 |
| `make -C apps/NSH install` | 打包并安装最新 `/Applications/FDBase.app`（纯 UI 热更用 `install-ui`） |
| `make fast` | 合并前全量快速门禁（repo-lint + server + apps/web） |
