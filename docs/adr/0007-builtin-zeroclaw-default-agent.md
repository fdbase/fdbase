---
description: 设计、收编或维护 FDBase 内置默认 Rust Agent（ZeroClaw 去 SQLite 精简内核）、云端与本地双运行环境边界、四插槽桥接或 core.chat/core.bots 引擎收口前必读。
---

# ADR-0007: Monorepo 收编精简 ZeroClaw 作为纯 Rust 默认内置 Agent 架构

- **状态**：Accepted（演进补全 [ADR-0001](0001-desktop-agent-harness-and-plugin-convergence.md) 服务端与本地默认执行内核，并与 [ADR-0002](0002-unified-workspace-and-plugin-constitution.md)、[ADR-0003](0003-nsh-native-desktop-architecture.md)、[ADR-0006](0006-memory-hub-tiered-architecture-and-harness-isolation.md) 协同落地）
- **日期**：2027-01-01
- **适用范围**：`server/`（`fdbase-agent-zeroclaw`、`fdbase-mod-chat`、`fdbase-mod-bots`、`fdbase-server`）、`apps/NSH/`（含 `edge-core`、`fdbase-node`）、`apps/{web,ios,android}/`、`tools/repo-lint.mjs`
- **关联文档**：[DECISIONS.md](../DECISIONS.md)（决策 `#1`、`#8`、`#9`、`#15`、`#18`、`#19`）、[ADR-0001](0001-desktop-agent-harness-and-plugin-convergence.md)、[ADR-0002](0002-unified-workspace-and-plugin-constitution.md)、[ADR-0003](0003-nsh-native-desktop-architecture.md)、[ADR-0006](0006-memory-hub-tiered-architecture-and-harness-isolation.md)

## 1. 背景与核心问题

FDBase 已通过 [ADR-0001](0001-desktop-agent-harness-and-plugin-convergence.md) 落地本地三层多 Harness 兼容漏斗（L1 `claude`/`codex`/`pi` + L2 32 个内置 ACP + L3 PTY），并在服务端实现了基础 ReAct 循环（`fdbase-mod-chat/src/react.rs`，`MAX_REACT_STEPS = 8`）与 `core.bots` 多 Bot 协作模块（`fdbase-mod-bots`）。但在真实产品体验与架构收口中，仍存在三项核心缺口：

1. **缺少开箱即用的纯 Rust 默认主力 Agent**：新用户部署 `fdbased` 或打开桌面端/Web/移动端后，若未手动安装并登录外部第三方 CLI（Claude Code / Codex 等），仅靠 8 步简易 ReAct 难以承载长对话上下文压缩、异形工具调用修复、死循环自愈、SOP 编排与复杂多步任务；而完全从零自研一套工业级 Agent 状态机研发与维护成本过高。
2. **`core.bots` 执行层尚未打通工具与记忆闭环**：`GatewayBotReplyExecutor` 目前仅执行单轮 LLM Gateway 补全（传入空工具 `&[]`），未接入多步工具循环、Bot×Plugin RBAC 动态工具过滤与 `MemoryHub`；同时后端 `ALLOWED_HARNESS_ENGINES`（含 `"react"`）与 NSH 前端默认引擎名（`"builtin"`）存在口径偏差。
3. **上游开源 Rust Agent 直接引入会触发单二进制与零 SQLite 红线**：经源码探针核查，`zeroclaw-labs/zeroclaw`（`v0.9.1`，`MIT OR Apache-2.0`，Rust 2024，全仓 `rustls/ring` 零 `aws-lc-rs`）具备清晰可嵌入的 Trait 边界与工业级执行内核，但其上游 `zeroclaw-kernel` 硬依赖 `rusqlite (bundled)`（会静态编入 C 版 `libsqlite3`）并附带大量无关外围子系统（IM 渠道、硬件、隧道、外部 SaaS 工具等）。

## 2. 核心架构决策

### 决策一：确立「云端进程内大管家 × 本机原生算力沙盒」双运行环境边界

不再将“服务器端 Agent”与“重型容器代码执行沙盒（Docker）”混为一谈，明确 FDBase 默认内置 Agent 的两层运行环境，**同一套精简 ZeroClaw 纯 Rust 内核在云端与本地双端复用，仅注入的 `Tool` 集合不同**：

| 运行环境 | 物理宿体 | 面向的“世界”与注入工具 | 核心职责与安全边界 |
| :--- | :--- | :--- | :--- |
| **云端默认模式（Workspace Sandbox）** | 直接运行在 **`fdbased` 进程内**（零 Docker 依赖、毫秒级启动） | 仅注入当前 `(org_id, space_id)` 授权的 FDBase 资产工具（`core.kb`、`core.tables`、`core.projects`、`core.meetings`、`core.calendar`、`core.gitkb`、`core.workflows`、`core.bots`、`canvas`、`MemoryHub`）、已启用外部 MCP 与进程内 Wasmtime 轻量工具 | 管好 FDBase 自身全套知识、数据、记忆、多 Bot 协作与 24×7 Cron/Webhook 自动化，撑起 Web/iOS/Android 全端开箱即用；**严禁注册任何宿主机 Shell / 文件系统写工具**，彻底守住多租户与 Vault 隔离 |
| **本地算力模式（Local Sandbox）** | 运行在 **用户本机 `apps/NSH`** 或 **自有开发机 `fdbase-node`** | 复用同一内核，额外挂载受 `cap-std` 目录能力句柄与 `FolderTrustStore` 约束的本地文件读写、Unified Diff、搜索与受控 Shell / Git Worktree 工具 | 承接本地代码改造、编译测试与系统工具链任务，让桌面端零外部 CLI 安装即可开箱写代码；高阶用户仍可随时无缝切换至 L1 `claude`/`codex`/`pi` 或 L2 ACP 外部 Harness |

> **关于独立 Docker / 容器沙盒的克制边界**：现阶段不将 Docker 设为 FDBase 服务端前置依赖。纯云端无桌面场景下的 Python 数据分析（Code Interpreter）、无头浏览器或云端代码编译测试，未来按需以**可选外部 Tool Provider / 伴生 `fdbase-sandbox` 容器**接入 `ToolRegistry`，零侵入内置 Agent 内核。

### 决策二：Monorepo 收编 + 去 SQLite 外科手术式裁剪（拒绝静态编入 `libsqlite3`）

不建立外部独立 Fork 仓，也不通过 Cargo 直接引入带 `rusqlite (bundled)` 的完整上游 `zeroclaw-kernel`。在 FDBase Monorepo 内新增独立工作区 crate **`server/crates/fdbase-agent-zeroclaw/`**，遵循 `MIT OR Apache-2.0` 合规保留上游 `LICENSE` 与 `NOTICE` 归属及修改记录，将 ZeroClaw 核心代码直接收编进仓内完成精简改装：

```mermaid
flowchart TB
    subgraph Callers["双端统一消费方"]
        CHAT["core.chat\n(Web / 桌面 / 移动默认对话)"]
        BOTS["core.bots\n(@mention / @all / Cron & Webhook Triggers)"]
        EDGE["apps/NSH & fdbase-node\n(本机默认 Coding 模式)"]
    end

    subgraph Builtin["server/crates/fdbase-agent-zeroclaw（Monorepo 收编 · 零 SQLite · 零 aws-lc-rs）"]
        CORE["src/upstream/（裁剪改装核心）\nApi Traits · Tool Call Parser · SOP Graph\nAgent Turn Loop · Compaction · Loop Detector · Thinking"]
        BRIDGE["src/bridge/（四插槽薄适配）\nModelProvider · ScopedTool · PgMemory · HitlObserver"]
    end

    subgraph Base["FDBase 现有底座（零双引擎）"]
        GW["CoreServices::gateway\n(多模型路由 + Vault 密钥)"]
        TOOLS["ToolRegistry\n云端: 25+ 空间工具/MCP/WASM\n本地: +cap-std 文件/Diff/Shell"]
        PG["PG17 SSOT\n(ChatRepo + MemoryHub + ADR-0006 缓存冻结)"]
        HITL["L1 HITL 审批流 & SSE / LocalHarnessEvent"]
    end

    CHAT & BOTS & EDGE --> BRIDGE --> CORE
    BRIDGE <--> GW & TOOLS & PG & HITL
```

#### 精确裁剪边界（留精华、砍臃肿）

| 动作 | 模块范围 | 工程约束 |
| :--- | :--- | :--- |
| **完整保留（核心资产）** | • `zeroclaw-api` 核心 Trait（`ModelProvider`、`Tool`、`Memory`、`Observer`、`Approval`、`TurnStop`）<br>• `zeroclaw-tool-call-parser`（多模型异形工具调用容错解析，仅 `regex + serde`）<br>• `zeroclaw-sop-graph`（纯内存 SOP 状态图引擎）<br>• `zeroclaw-kernel/src/agent/` 核心执行循环（多轮 Turn、流式消费防护、`history_trim` / `summary_compaction`、`loop_detector` / `safety_net`、Thinking 解析、并行工具调度、`approval_bridge`、成本与步数预算） | `src/upstream/` 保留独立 lints 隔离，避免上游习惯触发主仓 `unwrap_used` 误报；`src/bridge/` 严格遵守主仓零 `unwrap`/`expect` 与 `thiserror` 红线 |
| **彻底砍掉（0 SQLite / 0 冗余）** | • **`rusqlite` / `libsqlite3-sys` 全线清除**（删除 `task_store_sqlite*`、`plugin_state.rs`、`zeroclaw-memory` SQLite、`zeroclaw-security` SQLite）<br>• `zeroclaw-providers`（模型与鉴权全走 `CoreServices::gateway`）<br>• `zeroclaw-channels` / `gateway` / `tunnel` / `relay` / `hardware` / `i18n` / `service` 与全部外部 SaaS / 宿主机默认工具<br>• `prometheus` / `opentelemetry` / `dialoguer` / `console` / `sysinfo` 等无关重依赖 | 保持纯 Rust 离线可编译，二进制体积增量目标控制在 **~1–2 MiB** 量级 |

### 决策三：四插槽深度桥接与 `ADR-0006` 缓存冻结协同

`src/bridge/` 将裁剪后的 ZeroClaw 内核严丝合缝地接入 FDBase L1/L2 底座，绝不引入第二套配置、第二套记忆库或旁路审批：

1. **模型插槽（`FdbGatewayModelProvider`）**：直连 `CoreServices::gateway`（`ChatLlmBridge`），屏蔽上游本地配置文件与明文 Key，复用 FDBase 多 Provider 配置、Vault 加密与用量记账。
2. **工具插槽（`FdbScopedToolAdapter`）**：动态封装 `fdbase_ext::ToolRegistry`，严格执行 `(principal.org_id, space_id)` 与 Bot×Plugin RBAC 矩阵裁剪；服务端严禁暴露任何 OS/Shell 工具，桌面与 `fdbase-node` 侧按 `FolderTrustStore` 与 `cap-std` 能力句柄按需注入本地工具。
3. **记忆与上下文插槽（`FdbPgMemoryAdapter`）**：持久化与召回全走 PG17 `ChatRepo` 与 `MemoryHub`；**严格对齐 [ADR-0006](0006-memory-hub-tiered-architecture-and-harness-isolation.md) 的 Session 级 `PromptNonce` 冻结开场与 `<warm_patch>` 增量提示**，禁止 ZeroClaw 内部每轮改写 `<system>` 首部击穿 Prompt Cache。
4. **审批与流式事件插槽（`FdbHitlApprovalBridge` + `FdbStreamObserver`）**：命中 `ToolRiskLevel::WriteRequiresApproval` 时经审批桥挂起执行并走 L1 HITL 审批流恢复/拒绝；流式正文、思考流、工具轨迹、Compaction 提示与 Token Usage 统一映射为 `ChatStreamEvent`（SSE）与 `LocalHarnessEvent`（NSH/Edge）。

### 决策四：统一收口 `core.chat`、`core.bots` 与确定性门禁

1. **`core.chat` 默认引擎升级**：将内置 `zeroclaw` 设为默认服务端执行引擎，保留既有 8 步 `react` 作为轻量降级开关，保障平滑切换与零破坏。
2. **`core.bots` 完整执行闭环**：将 `server/crates/fdbase-server/src/bot_executor.rs` 从单轮补全升级为共享 `FdbZeroClawEngine`，使 Named Bots、`@mention`/`@all` 并发路由与 `bot_triggers`（Cron/Webhook）全面具备多步工具调用、RBAC 裁剪、记忆召回与 SOP 能力。
3. **引擎命名口径对齐**：统一 `core.bots` 后端 `ALLOWED_HARNESS_ENGINES` 与 NSH/Web 前端枚举（支持 `"zeroclaw"` 作为默认内置引擎，兼容映射历史 `"react"` / `"builtin"` 记录）。
4. **永久架构门禁**：在 `tools/repo-lint.mjs` 固化 **`no-sqlite-dep`** 规则，配合 `cargo tree -p fdbased` 持续校验全仓 **零 `rusqlite`/`libsqlite3-sys`、零 `aws-lc-rs`**。

## 3. 选型对比

| 方案 | 开箱能力 | 单二进制与零 SQLite 红线 | 维护与演进成本 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 A：Cargo 直接引入上游 `zeroclaw-kernel`** | 高 | 违背（硬依赖 `rusqlite (bundled)`，静态编入 C 版 SQLite 且依赖树臃肿） | 低 | **否决** |
| **方案 B：全量从零自研工业级 Agent Harness** | 中（周期长） | 符合 | 高（需重复攻克多模型 Tool Call 容错、Compaction、死循环自愈与 SOP） | **否决** |
| **方案 C：随包内置独立 Sidecar CLI（如 `goose` / `codex`）** | 高 | 偏重（额外大二进制、独立 Session 脑裂、难穿透 PG17/RBAC/HITL） | 中 | 仅作外部可选 Harness |
| **方案 D：Monorepo 收编精简 ZeroClaw 核心（去 SQLite）+ 四插槽桥接** | 高（立即获得成熟循环、压缩、容错、SOP） | **100% 符合（零 SQLite、零 `aws-lc-rs`、单二进制极小增量）** | 可控（上游核心稳定、归属仓内统一治理） | **采纳** |

## 4. 分阶段演进切片（每切片 ≤ 1,500 行逻辑改动，可独立验绿直推 `main`）

1. **Slice 1（收编裁剪与零 SQLite 门禁）**：建立 `server/crates/fdbase-agent-zeroclaw/`，合入精简版 ZeroClaw 核心（保留 `LICENSE`/`NOTICE`）并彻底移除 `rusqlite` 与无关子系统；在 `tools/repo-lint.mjs` 固化 `no-sqlite-dep` 门禁，实测 `cargo tree` 零 SQLite / 零 `aws-lc-rs` 及 Release 二进制体积增量。
2. **Slice 2（四插槽桥接与核心单测）**：实现 `FdbGatewayModelProvider`、`FdbScopedToolAdapter`、`FdbPgMemoryAdapter`（对齐 ADR-0006 缓存冻结）与 `FdbHitlApprovalBridge`，补齐多步工具、Compaction、取消与 HITL 挂起恢复单元测试。
3. **Slice 3（服务端 `core.chat` & `core.bots` 全面接管）**：接入 `fdbase-mod-chat` 默认引擎（保留 `react` 回退开关），升级 `bot_executor.rs` 接通多步工具与 Bot×Plugin RBAC，对齐前后端引擎名口径，跑通全量 `make fast` 与 `e2e_v0_8_bots` 回归。
4. **Slice 4（本地 `apps/NSH` & `fdbase-node` 复用）**：在 `edge-core` 接入同一 `fdbase-agent-zeroclaw` 内核并挂接 `cap-std` 文件/Diff/受控 Shell 工具，作为桌面端零外部 CLI 依赖的默认本地 Coding Agent，保持 L1/L2 外部 Harness 自由切换。

## 5. 上游增量同步与维护机制

为保证收编精简后仍可低成本持续吸收上游 `zeroclaw-labs/zeroclaw` 的有效修复（尤其是新模型异形 Tool Call 解析、上下文压缩与死循环自愈），仓内配套维护标准化同步手册：[server/crates/fdbase-agent-zeroclaw/UPSTREAM_SYNC.md](../../server/crates/fdbase-agent-zeroclaw/UPSTREAM_SYNC.md)，固化：

- 基线 Commit 追踪（同步记录于 `UPSTREAM_SYNC.md` 与 `NOTICE`）；
- `src/upstream/**` 与上游 8 组核心路径的精确映射表（用单条 `git log/diff` 过滤掉上游 30+ 无关 crate）；
- 五步同步 SOP、零 SQLite / 零 `aws-lc-rs` / ADR-0006 缓存冻结一票否决检查表与验收命令。

## 6. 明确非目标与护栏（Non-Goals）

1. **严禁引入任何 SQLite 编译或运行依赖**：`rusqlite`、`libsqlite3-sys` 与磁盘 `.db` 文件零容忍，PG17 始终为唯一持久化真源。
2. **严禁在 `fdbased` 进程内开放宿主机 OS/Shell 工具**：云端进程内引擎只操作 FDBase 空间资产、MCP 与 Wasmtime 沙箱，绝不越界接触宿主机文件系统或进程执行。
3. **严禁将 Docker 设为默认启动前置条件**：单二进制 `fdbased` 零容器开箱即用；重型云端代码执行/无头浏览器沙盒仅作为未来可选插件按需外挂。
4. **严禁引入非 OSI 兼容开源代码**：所有收编代码须为纯 `MIT` / `Apache-2.0` 等宽松协议，禁止引入带商业排他 Rider 或 Copyleft（GPL/AGPL）组件。
