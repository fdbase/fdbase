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

## 4. 分阶段演进路线与优化任务清单

### Phase 1：基础闭环落地（已完成）

Phase 1 全部 4 个切片已落地并通过独立验收（`server/` 545 测试、`apps/NSH/` 271 测试、`tools/` 37 专项门禁测试、`apps/web` typecheck/lint/build 全绿，零 `sqlite`/零 `aws-lc-rs`）：

- [x] **Slice 1（收编裁剪与零 SQLite 门禁）**：建立 `server/crates/fdbase-agent-zeroclaw/` 精简内核（保留 `LICENSE`/`NOTICE`，仅复用 9 个纯 Rust 轻依赖），在 `tools/repo-lint.mjs` 固化 `no-sqlite-dep` 门禁。
- [x] **Slice 2（四插槽桥接与核心单测）**：落地 `FdbZeroClawEngine` 与模型/工具/记忆（ADR-0006 缓存冻结）/审批/事件流四插槽及 14 项核心单测。
- [x] **Slice 3（服务端 `core.chat` & `core.bots` 接管）**：`core.chat` 默认切换至 `ChatEngine::ZeroClaw`（保留 `FDBASE_CHAT_ENGINE=react` 回退），`core.bots` 接通多步工具、Bot×Plugin RBAC 与 HITL 挂起审批，前后端默认引擎口径对齐 `"zeroclaw"`。
- [x] **Slice 4（本机 `apps/NSH` & `fdbase-node` 复用）**：落地 `edge-core/src/harness/zeroclaw_local.rs`（6 个 `cap-std` 受控本地工具 + Unified Diff + HITL 审批），注册为零外部 CLI 依赖的内置引擎。

---

### Phase 2：深化优化任务清单与验收标准（已完成）

> Phase 2 全部 6 项任务（`Z-01`–`Z-06`）已落地并通过全量验收（`server/` 全工作区、`apps/NSH/` 全工作区 + `check-wire-parity.sh` + `nsh test`、`apps/web/` typecheck/lint/build、`make lint-repo` 0 违规、`cargo tree` 零 `sqlite`/零 `aws-lc-rs`；`fdbased` Release 单二进制实测基线：`23,826,560` bytes ≈ `22.7 MiB`，macOS arm64，体积警戒红线 `<= 26 MiB`）。

#### P0 · 体验闭环（已完成）

- [x] **任务 `Z-01`：Space `SKILL.md` 注入与 `core.bots` SOP 图编排闭环**
  - **改动范围**：`server/crates/fdbase-mod-chat/src/{zeroclaw.rs,zeroclaw_adapters.rs}`、`server/crates/fdbase-server/src/{zeroclaw_bridge.rs,bot_executor.rs}`、`server/crates/fdbase-mod-bots/`（若需为触发器补充可选 `sop_graph_json` 配置）。
  - **实施要点**：
    1. 将当前 Space 启用且匹配上下文的 `SKILL.md` 摘要装配至 `AgentRunConfig::skills_prompt`（当前为 `None`），严格按 ADR-0006 规则置于会话开场冻结区间或 `<warm_patch>`，不得每轮改写 `<system>` 首部。
    2. 为 `core.bots` 触发器（Cron / Webhook）与多步 Bot 开放可选 `SopGraph` 绑定，执行期间通过 `AgentEvent::SopStepChanged` 广播步骤流转并写入审计轨迹。
  - **验收标准**：
    1. 空间启用 `SKILL.md` 后，`core.chat` 与 `core.bots` 的 ZeroClaw 运行态可观测到技能指令生效，且连续 3 轮对话 `<system>` 首部字节 100% 一致（无 Prompt Cache 击穿）；
    2. 无效 `SopGraph`（存在环、孤立节点或越权工具名）在校验期返回明确 `400` 错误；合法 `SopGraph` 触发器按 DAG 顺序执行并在失败边正确回退；
    3. 补齐行为命名单测与集成测试，`cargo test -p fdbase-mod-chat -p fdbase-server` 与 `make lint-repo` 全绿。

- [x] **任务 `Z-02`：本机 `zeroclaw_local` 接通 Space `MemoryHub`（消除云端/本地失忆割裂）**
  - **改动范围**：`apps/NSH/edge/crates/edge-core/src/harness/zeroclaw_local.rs`（或拆分后的 `memory.rs`）、`apps/NSH/edge/crates/edge-core/tests/zeroclaw_local_harness.rs`。
  - **实施要点**：
    1. 替换 `zeroclaw_local` 中的 `NoopMemoryProvider`，当本地会话绑定了 FDBase 实例与 `space_id` 时，经受控 HTTP/TLS 客户端（`rustls/ring`）拉取 Space `MemoryHub` 热层开场记忆（`opening_memory`）与增量 `<warm_patch>`。
    2. 离线、未绑定 Space 或网络超时时平滑降级为 `NoopMemoryProvider`，严禁阻塞本地编码执行，且绝不把记忆明文写入本机磁盘 SQLite/未受控全局目录。
  - **验收标准**：
    1. 绑定 Space 时，本机 ZeroClaw 首轮冻结注入热层记忆，期间远端新增记忆仅以单行 `<warm_patch>` 增量提示，首部 `<system>` 字节不变；
    2. 服务端返回 `401`/`503` 或断网时，本地 ZeroClaw 正常完成对话与工具调用（降级有结构化 `tracing::warn`，零崩溃）；
    3. `cargo test -p edge-core --test zeroclaw_local_harness` 新增「有绑定/增量热补丁/离线降级」3 组回归测试全绿，且 `cargo tree` 零 `sqlite`/`aws-lc-rs`。

- [x] **任务 `Z-03`：桌面端与 Web 对话切换器“最后一公里”打磨**
  - **改动范围**：`apps/web/src/views/chat-local-harness.ts`、`apps/NSH/src/views/agent/`（引擎选择器、图标映射）、相关前端单测。
  - **实施要点**：
    1. 在 `chat-local-harness.ts` 的 `FLAGSHIP_IDS` 与 `FRIENDLY_NAMES` 中加入 `'zeroclaw'`（显示为「FDBase 内置」），在 NSH 复用既有 `apps/NSH/assets/icons/agents/fdbase.svg`。
    2. 在本地工作目录模式下，若用户未安装任何外部 CLI（Claude/Codex/Pi/ACP），自动将内置 `zeroclaw` 置顶并设为默认本地选项；严守 Tone UI 视觉纪律（零多余说明字与凑数徽章）。
  - **验收标准**：
    1. 模拟空 `PATH` 环境打开本地目录模式时，引擎切换器直接显示并默认选中内置 ZeroClaw（带 `fdbase.svg`）；安装 `claude`/`codex` 后可一键切换且记忆用户偏好；
    2. `pnpm --dir apps/web typecheck && lint && build`、`nsh check` 与对应单测全绿，无多余图标框或文案溢出。

#### P1 · 跨端协同与长会话质量（已完成）

- [x] **任务 `Z-04`：云端 ZeroClaw → 本机算力委托工具（`node_run_task`）**
  - **改动范围**：`server/crates/fdbase-server/src/tools/`（新增 `node_dispatch.rs` 并在 `mod.rs` 注册）、`server/crates/fdbase-server/src/zeroclaw_bridge.rs`、`apps/NSH/edge/crates/edge-core/`（节点侧任务接收与回传校验）。
  - **实施要点**：
    1. 新增受 Space RBAC 与 L1 HITL 保护的服务端工具 `node_run_task`（风险等级强制为 `WriteRequiresApproval`，严禁绕过审批），仅允许向当前用户/空间显式授权绑定的在线 `apps/NSH` / `fdbase-node` 派发本地代码或文件子任务（可选由节点端本地 ZeroClaw 或本机 Claude/Codex 执行）。
    2. 节点端执行受 `allowed_roots` + `cap-std` + `FolderTrustStore` 约束，完成后回传摘要、结构化 `DiffPatch` 与退出状态至原云端对话流；云端 `fdbased` 本身仍严格维持**零宿主机 Shell/FS 工具**。
  - **验收标准**：
    1. 无在线授权节点或目标节点不属于当前用户/空间时，返回明确错误且零跨租户穿透；
    2. 触发 `node_run_task` 必先生成 L1 HITL 审批卡片；拒绝后节点侧零执行；批准后节点执行并回传截断安全的输出与 Diff 摘要；
    3. 全程不触碰 `fdbased` 宿主机文件系统与 Shell，`zeroclaw_server_integration` 新增授权/拒绝/超时/跨租户拦截 E2E 测试全绿。

- [x] **任务 `Z-05`：长上下文压缩接入真实 LLM 摘要（`AgentModelProvider::summarize`）**
  - **改动范围**：`server/crates/fdbase-mod-chat/src/zeroclaw_adapters.rs`、`server/crates/fdbase-server/src/zeroclaw_bot_adapters.rs`、`apps/NSH/edge/crates/edge-core/src/harness/zeroclaw_local.rs`。
  - **实施要点**：
    1. 在云端 `GatewayModelProvider` 与本机 `EdgeHttpModelProvider` 中实现真实的 `AgentModelProvider::summarize()`（无工具、低温度、支持优先指定轻量/便宜摘要模型，超时或报错时平滑回退到现有确定性结构化裁剪）。
    2. 摘要结果通过 `history.rs` 注入为受控摘要块，严格保护首位冻结 `<system>` 与最近活跃轮次，防止工具调用对（assistant tool_call + tool result）被腰斩成孤儿消息。
  - **验收标准**：
    1. 构造超过 `CompactionConfig` 阈值的长对话，验证调用了 `summarize()`、正确发出 `AgentEvent::CompactionNotice { summarized: true }`、且首位 `<system>` 与末尾活跃工具对完整无损；
    2. 模拟摘要模型报错/超时时，自动回退为确定性裁剪并继续完成对话，零 500 报错；
    3. `cargo test -p fdbase-agent-zeroclaw -p fdbase-mod-chat -p fdbase-server` 全绿。

#### P2 · 工程健壮性与体积守护（已完成）

- [x] **任务 `Z-06`：拆分 `zeroclaw_local.rs` 并固化 Release 单二进制体积基线**
  - **改动范围**：`apps/NSH/edge/crates/edge-core/src/harness/zeroclaw_local.rs` → 拆分为 `zeroclaw_local/{mod,sandbox,tools,provider,adapter}.rs`；记录体积基线于 `docs/STATUS.md` 或 `tools/` 检查脚本。
  - **实施要点**：
    1. 按单一职责将当前 2,400+ 行的 `zeroclaw_local.rs` 拆分为 5 个聚焦子模块（每生产文件 `<= 600` 行），零行为改变、零新增 `unwrap`/`expect`。
    2. 执行 `cargo build --release -p fdbased` 实测内置 ZeroClaw 后的单二进制体积，记录官方基线与预警阈值（如增量红线），防止后续同步上游时无意引入膨胀。
  - **验收标准**：
    1. `zeroclaw_local/` 下全部 `.rs` 生产文件均 `<= 600` 行，`apps/NSH` 全量 `cargo fmt --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`（含 `zeroclaw_local_harness` 与 `check-wire-parity.sh`）全绿；
    2. 产出真实 `ls -lh server/target/release/fdbased` 体积证据并记录基线，同时 `cargo tree -p fdbased | grep -iE 'sqlite|aws-lc'` 保持 0 命中。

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
