---
description: 全仓文档总览与 L0–L4 五层上下文地图；首次接手仓库、查找权威文档或新增/重构文档前先读本页。
---

# FDBase 文档体系与五层上下文地图（`docs/README.md`）

FDBase 采用 **L0–L4 五层上下文分层治理**，目标只有一个：**让人类开发者与 AI Agent 每次只读最少、最新、无矛盾的权威文档**，并用确定性门禁防止文档随迭代腐烂。

## 1. 五层上下文分层表（L0–L4）

| 层级 | 定位 | 典型文档 | 维护方 | 读取时机 | 上限与防腐烂机制 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L0 常驻入口** | 仓根与子域宪法、目录路由、工程红线 | [AGENTS.md](../AGENTS.md)、`server/crates/AGENTS.md`、`apps/*/AGENTS.md`、`*/CODEBASE_MAP.md` | 架构负责人 / 主控 | 每次会话必读根 `AGENTS.md`，改子域前读对应子域 `AGENTS.md` | 根 `AGENTS.md` `<= 80` 行，绝不写动态进度、日期或临时状态；改红线前须先追加 `docs/DECISIONS.md` |
| **L1 稳定契约与决策** | 长期不变的决策记录、架构路线、审阅标准、设计规范与接口契约 | [DECISIONS.md](DECISIONS.md)、[adr/0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md)、[adr/0002](adr/0002-unified-workspace-and-plugin-constitution.md)、[adr/0003](adr/0003-nsh-native-desktop-architecture.md)、[adr/0004](adr/0004-composable-widget-canvas-and-home.md)、[adr/0005](adr/0005-unified-knowledge-workspace-and-resource-plugins.md)、[adr/0006](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md)、[adr/0007](adr/0007-builtin-zeroclaw-default-agent.md)、[adr/0008](adr/0008-unified-agent-hub-and-parent-child-plugins.md)、[adr/0009](adr/0009-remote-connect-and-pluggable-transports.md)、[adr/0010](adr/0010-updater-host-base-and-event-driven-automation.md)、[adr/0011](adr/0011-multi-source-calendar-sync-and-open-standards.md)、[adr/0012](adr/0012-unified-communication-hub-and-two-char-nav.md)、[adr/0013](adr/0013-vscode-grade-plugin-platform-and-grill-extension.md)、[ROADMAP.md](../ROADMAP.md)、[REVIEW.md](../REVIEW.md)、[design/README.md](design/README.md)、`docs/openapi.json`、`docs/contracts/` | 架构与模块负责人 | 规划方案、架构评审、改接口/UI 规范或变更核心约束前按需读取 | `DECISIONS.md` 只追加且编号连续递增；`openapi.json` 由 `make openapi` 自动导出，禁止手改 |
| **L2 专题知识与复盘** | 事故根因复盘、回归测试方法论、专题打磨任务书与子模块说明 | [investigations/README.md](investigations/README.md)、[TEST_REGRESSION_PLAN.md](TEST_REGRESSION_PLAN.md)、[HOME_CANVAS_POLISH_TASKS.md](HOME_CANVAS_POLISH_TASKS.md)、[WORKSPACE_NOTION_POLISH_TASKS.md](WORKSPACE_NOTION_POLISH_TASKS.md)、[ZCODE_DESKTOP_POLISH_TASKS.md](ZCODE_DESKTOP_POLISH_TASKS.md)、[CALENDAR_MULTI_SOURCE_TASKS.md](CALENDAR_MULTI_SOURCE_TASKS.md)、[COMMUNICATION_HUB_TASKS.md](COMMUNICATION_HUB_TASKS.md)、[PLUGIN_PLATFORM_V3_TASKS.md](PLUGIN_PLATFORM_V3_TASKS.md)、[MEMORY_EVOLUTION_PLAYBOOK.md](MEMORY_EVOLUTION_PLAYBOOK.md)、各子模块 `README.md` | 对应模块维护者 | 排查同类故障、编写回归测试、执行专项打磨或深入了解某子域时按需读取 | 须带 YAML frontmatter `description:`；单篇 `<= 500` 行；按专题收敛，不堆流水账 |
| **L3 运行态短快照** | 当前发布基线、主线焦点与本地常用门禁速查 | [STATUS.md](STATUS.md) | 主控 / 发布负责人 | 确认「当前在哪个版本、主线正在推什么、该跑什么校验」时读取 | 严格 `<= 80` 行；所有动态状态只放此文件，绝不散抄进 L0/L1；阶段完成后迁入 [CHANGELOG.md](../CHANGELOG.md) |
| **L4 只读冷归档** | `v1.0.0` 之前已完成的历史切仓、同步与旧任务表 | [archive/README.md](archive/README.md) 及 `docs/archive/*.md` | 只读封存 | 仅在回溯历史决策或迁仓上下文时人工翻阅；日常默认不扫 | 豁免 `doc-budget` 保持原件只读；现行核心入口严禁回链（`no-archive-backlink`） |

## 2. 按场景速查表

| 我要干什么 | 优先读哪 1–2 份文档 |
| :--- | :--- |
| 刚打开仓库，确认全局红线与目录路由 | [AGENTS.md](../AGENTS.md) + [STATUS.md](STATUS.md) |
| 查某项技术/产品决策为什么这么定 | [DECISIONS.md](DECISIONS.md)（重大设计再看 [ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md) / [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) / [ADR-0003](adr/0003-nsh-native-desktop-architecture.md) / [ADR-0004](adr/0004-composable-widget-canvas-and-home.md) / [ADR-0005](adr/0005-unified-knowledge-workspace-and-resource-plugins.md) / [ADR-0006](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md) / [ADR-0007](adr/0007-builtin-zeroclaw-default-agent.md) / [ADR-0008](adr/0008-unified-agent-hub-and-parent-child-plugins.md) / [ADR-0009](adr/0009-remote-connect-and-pluggable-transports.md) / [ADR-0010](adr/0010-updater-host-base-and-event-driven-automation.md) / [ADR-0011](adr/0011-multi-source-calendar-sync-and-open-standards.md) / [ADR-0012](adr/0012-unified-communication-hub-and-two-char-nav.md) / [ADR-0013](adr/0013-vscode-grade-plugin-platform-and-grill-extension.md)） |
| 设计或实现 VSCode 级插件平台 v3（`fdbase-ext-schema` SSOT、双层依赖图、`contributes`/`when`、懒激活、Host APIs、全端 `ToneIR v2` 或 `fdbase.grill` 标杆融合插件） | [ADR-0013](adr/0013-vscode-grade-plugin-platform-and-grill-extension.md) + [PLUGIN_PLATFORM_V3_TASKS.md](PLUGIN_PLATFORM_V3_TASKS.md) + [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) + [ADR-0008](adr/0008-unified-agent-hub-and-parent-child-plugins.md) |
| 设计或实现两字主导航收口、统一企业级「沟通」中枢（联系人×话题双核）、AI 众生平等融合、无文字标签隐性区隔、邮件去噪对话化或全渠道 `ChannelAdapter` | [ADR-0012](adr/0012-unified-communication-hub-and-two-char-nav.md) + [COMMUNICATION_HUB_TASKS.md](COMMUNICATION_HUB_TASKS.md) + [ADR-0008](adr/0008-unified-agent-hub-and-parent-child-plugins.md) |
| 设计或实现多源日历聚合、ICS/CalDAV 开放标准同步、`fdbase-calendar-sync`、macOS EventKit 零 IPC 桥接、农历/节假日或日程↔会议↔多维表联动 | [ADR-0011](adr/0011-multi-source-calendar-sync-and-open-standards.md) + [CALENDAR_MULTI_SOURCE_TASKS.md](CALENDAR_MULTI_SOURCE_TASKS.md) + [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) |
| 设计或实现软件更新器、发布通道（`stable`/`beta`）、双轨签名清单、自定义内网更新源或事件驱动升级运维自动化 | [ADR-0010](adr/0010-updater-host-base-and-event-driven-automation.md) + [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) + [ADR-0003](adr/0003-nsh-native-desktop-architecture.md) |
| 设计或实现实例级远程连接中枢（`core.connect`）、可卸载官方云连接插件（`connect.cloud`）、Connect Hub 控制面 API、`fdbase relay`、`E2EE Channel v1` 或社区连接驱动插件 | [ADR-0009](adr/0009-remote-connect-and-pluggable-transports.md) + [connect-hub-api.md](contracts/connect-hub-api.md) + [ADR-0008](adr/0008-unified-agent-hub-and-parent-child-plugins.md) + [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) |
| 设计或实现微核两层父子插件模型、统一 AI 中枢（`core.agent`）收敛 Chat/Bots/Workflows、Super Agent 总管与极简前端交互 | [ADR-0008](adr/0008-unified-agent-hub-and-parent-child-plugins.md) + [ADR-0005](adr/0005-unified-knowledge-workspace-and-resource-plugins.md) + [ADR-0007](adr/0007-builtin-zeroclaw-default-agent.md) |
| 设计或实现内置默认 Rust Agent（ZeroClaw 去 SQLite 收编）、云端/本地运行环境边界或 `core.chat`/`core.bots` 引擎收口 | [ADR-0007](adr/0007-builtin-zeroclaw-default-agent.md) + [ADR-0001](adr/0001-desktop-agent-harness-and-plugin-convergence.md) + [ADR-0006](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md) |
| 设计工作区心智模型、插件自由度边界、记忆插件或 UI 槽位 | [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) + [ADR-0004](adr/0004-composable-widget-canvas-and-home.md) + [ADR-0005](adr/0005-unified-knowledge-workspace-and-resource-plugins.md) + [ADR-0006](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md) + [DECISIONS.md](DECISIONS.md) |
| 设计或实现 `MemoryHub` 热冷分层、缓存冻结开场、遗忘墓碑、P2 任务书或长期演进 | [ADR-0006](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md) + [MEMORY_EVOLUTION_PLAYBOOK.md](MEMORY_EVOLUTION_PLAYBOOK.md) + [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) |
| 设计或实现统一知识工作区（`core.workspace`）、`workspace_nodes`、`fdb-embed` 互嵌、排查知识库 UI 缺陷或推进 Notion 级打磨任务 | [ADR-0005](adr/0005-unified-knowledge-workspace-and-resource-plugins.md) + [WORKSPACE_NOTION_POLISH_TASKS.md](WORKSPACE_NOTION_POLISH_TASKS.md) + [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) |
| 设计或实现主页桌面（`core.home`）、可编排小组件画布或多维表仪表盘视图 | [ADR-0004](adr/0004-composable-widget-canvas-and-home.md) + [HOME_CANVAS_POLISH_TASKS.md](HOME_CANVAS_POLISH_TASKS.md) + [apps/NSH/AGENTS.md](../apps/NSH/AGENTS.md) |
| 规划下一阶段需求或确认多端边界 | [ROADMAP.md](../ROADMAP.md) + [STATUS.md](STATUS.md) |
| 改动 Rust 服务端、迁移或插件 | `server/crates/AGENTS.md` + `plugins/AGENTS.md` |
| 改动 Web 界面、样式或桌面视觉 | `apps/web/AGENTS.md` + [docs/design/README.md](design/README.md) |
| 设计或实现全局右侧多标签副屏（独立双面板、新标签页、父子插件 Tab 注册表、Diff/预览/终端侧栏） | [docs/design/side-pane.md](design/side-pane.md) + [ADR-0008](adr/0008-unified-agent-hub-and-parent-child-plugins.md) + [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) |
| 改动 NSH 原生桌面端、`fdbase-nshm`、`edge/` 或本地 Harness | [apps/NSH/AGENTS.md](../apps/NSH/AGENTS.md) + [ADR-0003](adr/0003-nsh-native-desktop-architecture.md) + [ZCODE_DESKTOP_POLISH_TASKS.md](ZCODE_DESKTOP_POLISH_TASKS.md) |
| 对标 ZCode 推进桌面端交互/动效/对话流/Composer 或供应商网关与 Harness 全链路配置打磨（`ZC-01`–`ZC-33`） | [ZCODE_DESKTOP_POLISH_TASKS.md](ZCODE_DESKTOP_POLISH_TASKS.md) + [zcode-frame-by-frame-study.md](investigations/zcode-frame-by-frame-study.md) |
| 改动 iOS / Android / 官网 | `apps/ios/AGENTS.md`、`apps/android/AGENTS.md`、`site/AGENTS.md` |
| 并行开多 Agent Worktree、沙箱隔离或调整阶段分轨 CI | [WORKFLOW_EVOLUTION.md](WORKFLOW_EVOLUTION.md) + [AGENTS.md](../AGENTS.md) |
| 做代码评审、自检或回归验证 | [REVIEW.md](../REVIEW.md) + [TEST_REGRESSION_PLAN.md](TEST_REGRESSION_PLAN.md) |
| 排查线上内存/长稳等专项事故 | [investigations/README.md](investigations/README.md) |

## 3. 文档防腐烂纪律（Lint before prose）

我们不靠口头提醒维持文档健康，而是将核心约束固化为确定性门禁（运行 `make lint-repo` 即可在 500ms 内完成全仓校验）：

1. **改红线先记账**：修改根 `AGENTS.md` 核心约束前，必须先在 [DECISIONS.md](DECISIONS.md) 末尾追加一条新记录，写明决定、原因与取代项。
2. **强制 Frontmatter 索引**：`docs/` 下所有现行 `.md` 文档（以及根 `AGENTS.md`、`ROADMAP.md`、`REVIEW.md`）第 1 行必须包含 YAML frontmatter `description:`，用一句简洁中文说明「何时该读这份文档」，方便人机快速检索。
3. **行数预算控制**：`doc-budget` 强制约束核心文档体量（`AGENTS.md <= 80`、`REVIEW.md <= 60`、`docs/STATUS.md <= 80`、`ROADMAP.md` 与一般 `docs/*.md <= 500`），避免文档膨胀成无人阅读的巨石。
4. **死链自动拦截**：`broken-md-link` 扫描全仓现行 Markdown 中的相对链接，目标文件或目录不存在时直接报错。
5. **冷热物理隔离**：`no-archive-backlink` 禁止现行核心入口文档反向链向 `docs/archive/`；历史阶段成果完成后及时迁入 [CHANGELOG.md](../CHANGELOG.md) 或冷归档区。
6. **决策表完整性校验**：`decisions-log-integrity` 验证 [DECISIONS.md](DECISIONS.md) 的 `#` 编号从 `1` 起严格连续递增，杜绝误删、跳号或倒序。
7. **公开开源仓脱敏底线**：严禁在任何文档中写入本机个人目录绝对路径、个人用户名、密钥、私钥或未公开商业客户信息。
