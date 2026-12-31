---
description: Read when designing or changing the desktop app, local CLI harness adapters, multi-agent runtime, or desktop plugin extension slots.
---

# ADR-0001: 桌面端多 Harness 兼容与 Codync 对齐 × 插件化融合架构

- **状态**：Accepted（Electron 壳层部分已由 [ADR-0003](0003-nsh-native-desktop-architecture.md) 与 [DECISIONS.md](../DECISIONS.md) `#15` 演进取代，桌面端现位于 `apps/NSH/`；三层纯 Rust Harness、`agent-shim`、Worktree、Fallback、`core.bots` 与插件 UI 槽位设计持续有效）
- **日期**：2026-12-31
- **适用范围**：`apps/NSH/`（原 `apps/desktop/`）、`apps/web/`、`server/crates/`（`core.bots`）、`plugins/`
- **关联文档**：[ROADMAP.md](../../ROADMAP.md)、[AGENTS.md](../../AGENTS.md)、[ADR-0003](0003-nsh-native-desktop-architecture.md)

## 1. 背景与目标

FDBase 桌面端（`apps/desktop/`）的战略定位是**全功能旗舰客户端与本机算力中枢**。此前桌面端保留了历史 Launcher 两层皮形态，尚未形成可日常自举开发的统一工作台。本 ADR 的核心目标是推动 `apps/desktop/` 尽快进入 **Self-Hosting / Dogfooding（在自己的桌面端里日常开发 FDBase 与其他项目）** 状态。

架构演进上，我们系统吸收开源多 Coding Agent 桌面工作台（以 Apache-2.0 项目 `leepokai/Codync`、`BloopAI/vibe-kanban`、`botiverse/oar`、`agentclientprotocol/agent-client-protocol` 为主要设计参考）的成熟工程实践，并叠加 FDBase 独有的 **PostgreSQL 17 知识库/多维表底座** 与 **Obsidian 分层插件模型**，在不膨胀 L1 微核的前提下构建差异化护城河。

```mermaid
flowchart LR
    subgraph Desktop["apps/desktop/（一体化旗舰工作台）"]
        UI["内嵌 apps/web/ React 19 UI"]
        SLOTS["UI Extension Slots\nNavRail · Inspector · Artifact · ⌘K"]
    end

    subgraph Edge["fdbase-edge / fdbase-node（纯 Rust 本地与远端运行时）"]
        SHIM["agent-shim 保活层\nsetsid · UDS + 行号 ACK"]
        WT["Git Worktree Threads\n& Fallback 链"]
        L1H["L1 原生直连\nclaude · codex · pi"]
        L2H["L2 纯 Rust ACP\nacp_stdio.rs + Registry"]
        L3H["L3 兜底\nWorktree 内置 PTY"]
        EVT["LocalHarnessEvent 统一契约"]
    end

    subgraph Server["fdbased（L1 微核 + PG17 单真源）"]
        CORE["Auth · RBAC · HITL · Vault · Audit · ?since=rev"]
        BOTS["core.bots（fdbase-mod-bots）\nNamed Bots · 群聊 @mention · team MCP"]
        PLUG["Obsidian 插件矩阵\nCore · Wire v2 · Wasmtime v29 · MCP · SKILL.md"]
    end

    UI <-->|UDS / Named Pipe| Edge
    SLOTS --> UI
    L1H & L2H & L3H --> SHIM --> WT --> EVT
    UI <-->|HTTP / SSE ?since=rev| CORE
    EVT -->|事件桥接 & HITL| CORE
    BOTS & PLUG --> CORE
```

## 2. 核心决策

### 决策一：桌面端一体化收口（告别 Launcher 两层皮）

1. **一套前端跨 Web 与 Desktop 共享**：`apps/desktop/` 演进为本地打包承载 `apps/web/` React 19 UI 的一体化旗舰工作台，通过 UDS（Unix Domain Socket）/ Named Pipe 安全 IPC 直连本机 `fdbase-edge`，同时兼容连接远端 `fdbased` 实例与本机免 Docker 便携 PG17 实例。
2. **坚守 PG17 单真源**：全生态维持单一 PostgreSQL 17 引擎，绝不引入 SQLite 双库或前端 Wasm 数据库；`apps/desktop/` 历史独立仓时期遗留的薄壳 LOC 约束将在 Phase 1 同步对齐本仓总架构。

### 决策二：本地多 Coding Agent Harness「三层兼容漏斗」

行业实践表明：ACP（Agent Client Protocol）适合快速覆盖 30–40+ 原生支持 `--acp` 的长尾 Agent，但对高频主力 Claude Code / Codex 若依赖第三方外部 ACP 桥接层（往往包含数万行 Node 适配器），会带来强运行时依赖、能力阉割与上游故障等待；而对全部 CLI 逐一自研解析器则维护成本不可持续。

因此，我们依托并演进现有纯 Rust 目录 `apps/desktop/edge/crates/edge-core/src/harness/`，锁定 **混合三层兼容漏斗**，**绝不引入 Python/Node 外部网关强依赖**，完整保留纯 Rust 单二进制优势：

| 层级 | 覆盖对象 | 接入方式与能力边界 |
| :--- | :--- | :--- |
| **L1 头部主力原生直连** | `claude`、`codex`、`pi` | • `claude`：原生 `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`，同时支持本机订阅登录态与 BYOK，获取完整思考流、工具调用、Diff 与细粒度审批；<br>• `codex`：原生 `codex app-server` v2 JSON-RPC（`thread/start\|resume\|fork`、`turn/start\|steer\|interrupt`、`thread/compact/start` 与细粒度审批）；<br>• `pi`：保留现有原生 `pi_rpc`（`pi_rpc.rs`）适配器。 |
| **L2 生态长尾纯 Rust ACP** | 30–40+ 原生 `--acp` Agent | 扩展已有纯 Rust `acp_stdio.rs`（当前已内置 `agy`、`omp`、`opencode`、`goose`、`dsh`、`cline`、`gemini`、`qwen` 等），补齐 Login Shell `PATH` 探测与 ACP Registry 按需发现，零重复适配覆盖长尾生态。 |
| **L3 终极兜底 PTY 终端** | 无结构化协议或新晋 CLI | 提供与 Git Worktree 绑定的内置 PTY 终端槽位，确保任意本地工具 100% 可用、不卡脖子。 |

#### 统一内部事件契约与服务端兜底

所有本地适配器在 `fdbase-edge` 内部归一化为统一的 `LocalHarnessEvent`，上层 `fdbased`、前端 UI 与插件不耦合任何单一 CLI 协议；同时保留服务端 `fdbased` 内建 ReAct Agent（无本机 CLI 依赖，Web 与移动端全端可用）：

| `LocalHarnessEvent` 类别 | 核心语义与负载 | 上层消费方 |
| :--- | :--- | :--- |
| `TextDelta` / `ThinkingDelta` | 增量正文流、推理思考流与消息分段边界 | 聊天画布、流式归档、`?since=rev` 同步 |
| `ToolCall` / `ToolResult` | 工具名、参数摘要、执行状态与截断输出 | 时间线折叠卡片、审计日志 |
| `DiffPatch` | 文件路径、结构化 Hunk Diff 与 Worktree 引用 | Diff 审阅抽屉、Artifact 渲染器 |
| `ApprovalRequest` | 待确认命令/写操作、风险级别与回调令牌 | L1 HITL 审批流与琥珀色通知点 |
| `Usage` / `TerminalState` | Token/限额快照、退出码、正常完成或错误分类 | Usage Limits 监控与 Fallback 决策器 |

### 决策三：吸收 4 项关键运行时可靠性原语（落位 `fdbase-edge` / `fdbase-node`）

1. **`agent-shim` 进程保活（类 `containerd-shim`）**：以独立会话（Unix `setsid` / systemd user scope）握住 Agent 子进程 stdio，通过 Unix Socket + 单调行号 ACK 与宿主机通信。桌面端或 `fdbase-edge` 在升级、崩溃或自举开发重启时，运行中的 Agent 会话、缓冲输出与待审批 HITL 卡片均不断链、不丢状态。
2. **Git Worktree Threads 并发隔离**：单仓多条长任务自动创建、追踪并回收独立 `git worktree`，互不阻塞主对话；任务结束时统一回传变更摘要、结构化 Diff 与清理状态。
3. **跨 Agent / 跨登录配置 Fallback 链**：按故障语义分层路由，失败时携带当前轮上下文无缝交棒至下一顺位 Agent/账号，恢复后自动回切：

| 故障分类 | 典型信号 | 冷却与交棒策略 |
| :--- | :--- | :--- |
| **额度耗尽（Quota Exhausted）** | 订阅配额归零、周期限额重置时间戳 | 按机写入共享冷却窗，立即切换至 Fallback 链下一顺位，冷却结束后自动回切 |
| **瞬时过载（Transient 429 / 5xx）** | 速率限制、上游拥塞或短暂断连 | 短指数退避重试；超过阈值后携带本轮上下文临时交棒，不污染全局冷却窗 |
| **配置/鉴权错误（Auth / Missing CLI）** | 登录态失效、二进制缺失或权限拒绝 | 标记当前配置不可用并提示用户修复，跳过进入下一可用顺位 |

4. **Session 级进程树清理、无调用 Usage Limits 采集与 SSH 远端 `fdbase-node` 纳管**：会话终止时按进程组彻底回收衍生子进程树防止孤儿进程；以非侵入、零推理调用方式采集本机各家 Usage Limits；支持经 SSH 将远端开发机纳管为 `fdbase-node`，复用同一套桌面编排与审批体验。

### 决策四：编排与插件化护城河（不膨胀 L1 微核）

1. **新增可开关 Core Plugin `core.bots`（`fdbase-mod-bots`）**：严守 `no-cross-mod-dep` 铁律，承载 Named Bots、Persistent Chat & Threads、群聊 `@mention` / `@all` 并发回复与末位汇总、内置 `team` MCP（Bot 间协作派活）。直接复用 L1 的 Auth / RBAC / HITL 审批流 / Vault / Audit / `?since=rev` 增量同步，天然实现四端状态一致。
2. **Bot × Obsidian 插件能力矩阵**：单个 Bot 可按 RBAC 权限声明式绑定 Core Plugins（`core.kb`、`core.tables`、`core.projects`、`core.gitkb` 等）、Wire v2 Sidecar 插件、Wasmtime v29 工具、外部 MCP Server 与 Space `SKILL.md`。
3. **桌面端 UI Extension Slots**：在现有后端插件模型基础上规划 4 类受控前端扩展槽位，让核心与社区插件在不入侵主壳代码的前提下扩展桌面工作台：

| 扩展槽位 | 挂载位置 | 典型用途与安全边界 |
| :--- | :--- | :--- |
| **`NavRail` 入口** | 左侧 `64px` 导航栏 | 按空间启用状态动态显隐插件主视图入口，关闭即静默收起 |
| **右侧 Inspector 面板** | 工作区右侧抽屉 | 展示 Worktree Diff、Usage Limits、Bot 权限拓扑或数据精炼状态 |
| **聊天 Artifact 渲染器** | 对话消息流内联卡片 | 按 MIME/类型安全渲染结构化表格、代码 Diff、审批单与自定义预览 |
| **`⌘K` 快捷动作** | `CommandPalette` | 注册可检索的插件命令与快速派活模板，受当前空间 RBAC 约束 |

## 3. 选型对比

| 方案 | 覆盖广度 | 主力 Agent 体验 | 运行时与维护成本 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 A：纯 ACP + 外部 Node/Python 桥接** | 高（30–40+） | 中（Claude/Codex 依赖第三方桥接，特性滞后且易受上游故障拖累） | 高（引入 Node/Python 运行时强依赖，破坏单二进制体验） | 否决 |
| **方案 B：全量自研原生 CLI 解析器** | 低（逐家跟进缓慢） | 高 | 极高（长尾 CLI 协议变动维护不可持续） | 否决 |
| **方案 C：三层纯 Rust 漏斗（L1 原生 + L2 ACP + L3 PTY）** | 全覆盖（头部精做 + 长尾零适配 + PTY 兜底） | 最高（Claude/Codex/Pi 全能力直连 + 统一事件契约） | 可控（纯 Rust 单二进制，复用已有 `acp_stdio.rs` 与 `pi_rpc.rs`） | **采纳** |

## 4. 分阶段演进路线

### Phase 1：自举闭环优先（Self-Hosting MVP）
- `apps/desktop/` 内嵌打包 `apps/web/`，完成 UDS / Named Pipe IPC 收口并同步对齐历史薄壳 LOC 约束；
- 升级 L1 原生 `claude`（`stream-json` + `permission-prompt-tool stdio`）与 `codex`（`app-server` v2）适配器，补齐 L2 `acp_stdio.rs` 的 Login Shell `PATH` 探测与 ACP Registry 自动发现；
- 落地 Git Worktree Threads、`agent-shim` 基础进程保活、Worktree 内置 PTY 终端与 Folder Trust 边界；
- **阶段验收标准**：能在 FDBase 桌面端内稳定完成日常代码阅读、并发 Worktree 改造、HITL 审批与自举重启恢复。

### Phase 2：多 Bot 协作与多机体验
- 落地可开关 Core Plugin `core.bots`（`fdbase-mod-bots`），支持群聊 `@mention` / `@all` 并发回复、末位汇总与内置 `team` MCP；
- 补齐无调用 Usage Limits 监控、跨 Agent / 跨登录配置 Fallback 链、Session 级进程树清理与 SSH 远端 `fdbase-node` 纳管；
- 接入 `edge-audio` 离线语音听写，打通桌面端语音派活与会议采集闭环。

### Phase 3：插件化生态拉开代差
- 完善 Bot × Plugin 权限矩阵与声明式能力绑定；
- 开放桌面端 UI Extension Slots（`NavRail` / 右侧 Inspector / 聊天 Artifact 渲染器 / `⌘K` 动作）；
- 按需以**可选插件**形态评估重 OS 外设能力（如 Notch Island、Bot Browser、WebRTC Remote Screen）。

## 5. 明确非目标与护栏（Non-Goals）

1. **不引入 SQLite 双库**：所有持久化业务数据继续以 PG17 为唯一真源，拒绝跨引擎双写与同步复杂度。
2. **不引入 Python/Node 外部多 Agent 网关强依赖**：`fdbase-edge` 维持纯 Rust 单二进制交付，确保安装零环境摩擦。
3. **不将重 OS 外设硬编码进主内核**：WebRTC 远程控屏、内置浏览器、系统级悬浮岛等重平台特性严禁耦合 L1 或桌面主壳，仅允许未来作为可选插件按需加载。
4. **前期不自建第三方中继账号体系**：多机与移动互联优先走本机直连、Tailscale 或既有 `fdbased` 通道，不额外引入中心化中继运营负担。

## 6. 外部开源参考

以下项目均为 **Apache-2.0** 协议开源项目，仅用于架构设计对标与协议规范学习，严禁直接照搬源码：

- [`agentclientprotocol/agent-client-protocol`](https://github.com/agentclientprotocol/agent-client-protocol) — Agent Client Protocol（ACP）标准规范与注册发现机制参考
- [`leepokai/Codync`](https://github.com/leepokai/Codync) — 多 Coding Agent 桌面工作台交互、原生 Claude/Codex 适配、`agent-shim` 保活、`agent-fallback` 降级链与 Worktree 并发参考
- [`BloopAI/vibe-kanban`](https://github.com/BloopAI/vibe-kanban) — 纯 Rust 多 Executor（原生 + ACP 混合）架构与本地 Worktree 并行任务编排参考
- [`botiverse/oar`](https://github.com/botiverse/oar) — Open Agent Runtime（OAR）多 CLI Harness 统一编程接口、record stream 与 runtime quirks 参考
