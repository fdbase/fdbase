---
description: 设计或实现微核两层父子插件模型（parent_id/parent_plugin）、统一 AI 中枢（core.agent）收敛 Chat/Bots/Workflows、Space→Bot(1+N)→Sessions 架构或极简前端交互规范时必读。
---

# ADR-0008: 微核父子插件模型与统一 AI 中枢（`core.agent`）收敛架构

- **状态**：Accepted（演进细化 [ADR-0001](0001-desktop-agent-harness-and-plugin-convergence.md)、[ADR-0002](0002-unified-workspace-and-plugin-constitution.md)、[ADR-0005](0005-unified-knowledge-workspace-and-resource-plugins.md)、[ADR-0006](0006-memory-hub-tiered-architecture-and-harness-isolation.md)、[ADR-0007](0007-builtin-zeroclaw-default-agent.md)，与 [ADR-0005](0005-unified-knowledge-workspace-and-resource-plugins.md) 形成「一静一动」双父插件对称架构；关联 [DECISIONS.md #23](../DECISIONS.md)）
- **日期**：2027-01-02
- **适用范围**：`server/`（`fdbase-proto`、`fdbase-core`、`fdbase-ext`、`fdbase-mod-chat`、`fdbase-mod-bots`、`fdbase-mod-workflows`、`fdbase-agent-zeroclaw`、`fdbase-server`）、`apps/{web,NSH,ios}/`、`plugins/`
- **关联文档**：[docs/README.md](../README.md)、[DECISIONS.md](../DECISIONS.md)（决策 `#9`、`#12`、`#17`、`#18`、`#19`、`#21`、`#23`）、[ADR-0004](0004-composable-widget-canvas-and-home.md)、[ADR-0005](0005-unified-knowledge-workspace-and-resource-plugins.md)、[ADR-0006](0006-memory-hub-tiered-architecture-and-harness-isolation.md)、[ADR-0007](0007-builtin-zeroclaw-default-agent.md)、[docs/design/visual-language.md](../design/visual-language.md)

---

## 1. 背景、行业对标与核心判断

### 1.1 现行架构的根本痛点

在 [DECISIONS.md #21](../DECISIONS.md) 将 Core Plugins 精简至 7 项后，知识与数据侧已按 [ADR-0005](0005-unified-knowledge-workspace-and-resource-plugins.md) 形成以 `core.workspace` 为宿主的统一容器心智；但 **AI 交互与执行侧仍被割裂为三个平行插件**（`core.chat`、`core.bots`、`core.workflows`），带来三项结构性问题：

1. **用户心理模型分裂**：左侧栏同时并存「对话」与「多 Bot 协作」两个平行聊天入口，两边都能选模型、挂本机算力、弹审批卡，导致用户陷入“究竟该在哪边聊”的选择瘫痪；在对话中跑通的流程想固化成自动化，又必须跳去第三个独立页面「工作流」重配。
2. **多端双倍维护债**：Web、NSH 与 iOS 不得不同时维护两套聊天流、两套输入框、两套审批卡与两套 ZeroClaw / 本机节点适配，功能与手感必然漂移，单端 Bots 界面已出现过度膨胀倾向。
3. **微核缺少一等「父插件 → 子插件」注册契约**：[ADR-0005](0005-unified-knowledge-workspace-and-resource-plugins.md) 虽确立了 `core.workspace` 聚合 `core.tables` 等知识子插件的心智，但 `fdbase-core/src/plugins.rs` 仍为扁平列表，未能统一承载“父容器管骨架与主导航、子插件按需插拔”的平台级复用。

### 1.2 顶层架构定调：「一静一动」双父插件对称体系

综合对多 Agent 协作、本机算力托管、Super-Agent 注意力经济学与可互操作上下文范式的系统分析，确立 FDBase 的最终产品北极星：

> **以「Space 活体上下文」为唯一资产，以「微核两层父子插件模型」为骨架，构建「静（`core.workspace` 知识工作区）× 动（`core.agent` 统一 AI 中枢）」对称双父容器（外加 `core.home` Bento 聚合桌面）。**

```mermaid
flowchart TB
    subgraph KERNEL["L1 不可变微核（PG17 SSOT · RBAC · HITL · MemoryHub · 两层父子插件注册表）"]
        REG["PluginService (parent_id + effective_enabled) · ManifestV2 (parent_plugin)"]
    end

    subgraph STATIC["父插件一：core.workspace（静态/活体知识资产 · ADR-0005）"]
        WS_CORE["统一目录树 workspace_nodes · 全局搜索 · / 嵌入槽"]
        WS_SUB["子插件（按需开关）：Markdown 文档/知识库 · core.tables 多维表 · 基础文件 · 会议/日程节点 · MemoryHub 投影"]
        WS_CORE --- WS_SUB
    end

    subgraph DYNAMIC["父插件二：core.agent（统一 AI 思考与执行中枢 · 本 ADR）"]
        AG_CORE["唯一入口 · Space → Bot(1+N) → Sessions/Runs · 统一聊天流/审批/缓存/做梦"]
        AG_SUB["子插件（按需开关）：默认内置对话+总管 · core.agent.bots 专职岗位 · core.agent.workflows 自动化与工作流 · core.agent.harness 本机算力"]
        AG_CORE --- AG_SUB
    end

    KERNEL --> STATIC & DYNAMIC
    DYNAMIC <-->|"原生读写与事件联动（零割裂）"| STATIC
```

---

## 2. 微核层一等「父插件 → 子插件」两层模型

为避免系统再次长出平行入口，同时严格守住 `no-cross-mod-dep` 与 L3 SQL 所有权隔离（承袭 [ADR-0005 §2](0005-unified-knowledge-workspace-and-resource-plugins.md) 的防坑铁律），在微核层正式引入**受控的两层父子插件模型**：

### 2.1 四条微核铁律

1. **严格两层（深度 `<= 2`），禁止“孙插件”**：插件仅分「顶层父插件（`parent_id = None`）」与「子插件（`parent_id = Some(parent)`）」。加载与校验阶段强制拒绝 `parent_id` 指向另一个子插件，杜绝多级递归依赖地狱。
2. **级联生效、保留子态**：有效启用状态统一按 `effective_enabled = parent.enabled && self.enabled` 计算。关闭父插件时，其下所有子插件的路由、Agent 工具、后台触发器与 UI 槽位**立即级联静默**，但保留用户在 `plugin_states` 中的子插件原始开关状态；重新开启父插件时原样恢复，底层业务数据零丢失。
3. **父管主导航与核心骨架，子只插槽不另立山头**：只有顶层父插件可注册主导航入口与核心骨架表（如 `core.workspace` 管 `workspace_nodes`、`core.agent` 管 `sessions/runs/approvals`）；子插件仅通过父插件暴露的稳定 `UiSlot` 与后端钩子接入，禁止子插件自造平行聊天室或第二套目录树。
4. **内外同构，复用现有表结构**：
   - `plugin_states (org_id, space_id, plugin_id, enabled)` 无需破坏性变更；仅在 `CorePluginSpec`、`PluginSummary` DTO 与 OpenAPI 中新增 `parent_id: Option<String>` 与 `effective_enabled: bool`；
   - `fdbase-extension.json` v2（`fdbase-ext/src/manifest.rs`）新增可选字段 `parent_plugin: Option<String>`，使 FDE 与第三方扩展同样能以子插件形态原生“长”进 `core.agent` 或 `core.workspace`；
   - 前端「插件管理」页将扁平开关收敛为**父插件分组卡片 + 卡内折叠子插件列表**（父关则子置灰并展示继承提示）。

### 2.2 既有 Core Plugin ID 平滑映射与归属

为保证历史库、Space 覆盖配置与旧客户端平滑过渡（Expand-and-Contract），保留旧插件 ID 兼容别名并在迁移期完成语义收口：

| 父容器插件 | 旗下核心子插件 | 与既有 7 插件的映射关系 |
| :--- | :--- | :--- |
| **`core.agent`**（统一 AI 中枢，默认开） | 内置默认：对话（Sessions）+ Space 默认总管（Super Agent） | 吸收 `core.chat` 作为核心内置底座（兼容旧 ID `core.chat`） |
| ↳ `core.agent.bots` | 1+N 专职 Bot 岗位、权限天花板与专属目录预设 | 承接并瘦身原 `core.bots`（淘汰平行聊天壳） |
| ↳ `core.agent.workflows` | 自动化触发器（Cron / Webhook / 事件）与确定性工作流编排 | 吸收原 `core.workflows` 与原 `core.bots` 触发器（统一一套执行历史） |
| ↳ `core.agent.harness` | 本机算力节点挂载（Claude Code / Codex / ACP + Worktree） | 将原分散于 `core.chat`/`core.bots` 的本地 Harness 统一为全局执行器底座 |
| **`core.workspace`**（统一知识工作区，默认开） | 内置默认：目录树、Markdown 文档/知识库、基础文件、MemoryHub 投影 | 保持 [ADR-0005](0005-unified-knowledge-workspace-and-resource-plugins.md) 与 `#21` 现行形态 |
| ↳ `core.tables` | 多维表格（PG17 强表 + 多视图 + Row-as-Page） | 显式声明 `parent_id = Some("core.workspace")` |
| ↳ `core.meetings` | 会议录音、转写与结构化纪要 | 显式声明 `parent_id = Some("core.workspace")`（保留专属录音/时间视图槽） |
| ↳ `core.calendar` | 团队日程、周期规则与 ICS 同步 | 显式声明 `parent_id = Some("core.workspace")`（保留真时间引擎与日历视图槽） |

---

## 3. 统一 AI 中枢（`core.agent`）：`Space → Bot (1+N) → Sessions/Runs`

### 3.1 核心心智：资产归 Space，执行器可热替换

- **上下文资产属于 Space，而非单个 Bot 或单个模型**：文档、多维表、会议纪要、结构化决策与 `MemoryHub` 长期记忆统一沉淀于 Space（PG17 SSOT）。
- **执行引擎皆为可热替换的“手脚”**：云端内置 ZeroClaw（多模型路由）与本机算力节点（Claude Code / Codex / Pi / ACP）统一抽象为可切换的执行器。**在同一条 Session 中，用户可随时切换模型或从云端/本机引擎热切接棒**（如订阅额度用完时一键切至另一引擎继续），系统自动注入精炼前情交接摘要（Handoff Recap）与 Space 上下文锚点，无需重建会话或另建 Bot。

### 3.2 `1 + N` 渐进式 Bot 与「唯一对话 + 置顶总管」协调模型

我们在「只做 1 个总管」与「做多个 Bot」之间做出明确产品取舍——**默认给你单总管的极简，按需提供多岗位的硬隔离，坚决砍掉重型群聊泥潭**：

1. **默认态（开箱即用，零配置）**：
   - 每个 Space 默认仅存在 **1 个置顶「★ 总管（Super Agent）」**，这是一条永不关闭的连续主对话；
   - 用户的日常杂事可直接点击 `+ 新对话` 零门槛开聊（总管零打扰）；
   - 面对复杂、并行、跨插件或需动用本机算力的任务，用户直接丢给「★ 总管」：总管采用 **Router-Worker 双层解耦**，秒回确认并在后台**派生 1~N 条隔离的同构子对话（Worker Session）**去并发执行，主对话永不阻塞。
2. **透明可接管（订阅直通，绝不黑盒）**：
   - 总管派出的每一条子对话与普通对话 **100% 同构**（共用同一套消息流、审批卡、Diff 折卡与 Artifact 分屏）；
   - 平时子对话安静在后台运行，干完只把精炼结论汇总回「★ 总管」；
   - 用户随时可点进任意子对话查看过程并**直接打字插话**——消息直通该 Worker 继续执行，无需绕回总管二次转译；结案时自动将最新结论同步回总管账本。
3. **进阶态（开启 `core.agent.bots` 子插件后的 `1 + N` 专职岗位）**：
   - 当同一 Space 内需要**硬权限隔离**（如“只读知识库客服” vs “高权研发”）、**多台本机电脑物理映射**（MacBook 写前端、Linux 跑训练）或 **FDE 行业岗位交付**时，用户可按需 `+` 出专职 Bot，每个 Bot 管理自己的 Sessions；
   - **共享 Space 记忆底线**：专职 Bot 共享当前 Space 的 `MemoryHub` 与业务数据，自身只是一层轻量的「岗位指令 + 权限天花板 + 默认执行器/目录 + 触发器」，彻底避免多 Bot 记忆碎片化。
4. **明确不做（防复杂度反弹红线）**：
   - **不再保留第二套独立的 Bots 聊天界面**；
   - **不做重型多 Bot 群聊模拟器**（不投入研发精力维护群管理员、多人抢答、群 Goal 状态机与复杂回声链）；跨岗位协作统一采用**总管后台委托专职 Bot 跑隔离子 Session，并在当前对话呈现紧凑结果卡片**的模式；
   - **剥离重型画布出聊天流**：确定性 DAG 编排统一归属 `core.agent.workflows` 子插件，不侵入日常聊天工作台。

### 3.3 工作流与触发器同构收编（`core.agent.workflows`）

- **对话即自动化**：用户在对话中验证通过的操作套路，可通过自然语言一键固化为定时任务、事件监听（Watchdog）或确定性工作流，不再强制填写冗长配置表。
- **统一运行态与强制闭环**：每一次定时/事件触发或工作流执行，都以同构的后台 `Run / Session` 落盘并复用同一审批闸门与本机算力底座；每个后台任务必须显式收口为 **`Completed`（附精炼摘要）** 或 **`Blocked`（写明卡点并冒泡至「需要我处理」）**，绝不静默漂移。

---

## 4. 长上下文、Prompt Prefix Cache 与安全治理硬红线

长寿命总管与多 Worker 并发的真正门槛在底层可靠性与成本控制，本架构在现有 [ADR-0006](0006-memory-hub-tiered-architecture-and-harness-isolation.md) 与 [ADR-0007](0007-builtin-zeroclaw-default-agent.md) 基础上固化四条硬红线：

1. **Prompt Prefix Cache 保护铁律**：
   - 严禁将当前时间戳、在线节点列表、实时任务状态、或本轮动态变更写入 `<system>` 前缀；
   - 会话段内冻结 `<system>`、热层记忆快照与已挂载工具清单（长尾 MCP / 能力按 `catalog` 清单按需装卸），任何状态/记忆增量仅通过末尾 `<warm_patch>` 追加，历史消息严格 Append-Only。
2. **定期压缩（换段）+ 后台做梦（Dreaming）分工**：
   - **Router-Worker 天然保鲜**：将代码日志、工具大输出隔离在短寿命子对话中，使总管上下文保持极高信噪比与极慢增速；
   - **按窗口与闲时自动换段**：仅在逼近上下文窗口阈值或长时段闲置（缓存 TTL 已过期）时触发后台换段，保留最近用户原话、未结案任务锚点并重建干净前缀，前端聊天流无感连续；
   - **Space 级统一 Dreaming**：复用 `fdbase-mod-memory-dreamer` 在后台空闲期对总管与各子对话沉淀的决策、偏好与经验做去重、消矛盾、过期软归档与瞬态噪点拦截（如单次报错行号、PR 编号），沉淀回 Space 长期记忆。
3. **跨信任域 `Ceiling` 权限天花板**：
   - 严格区分 **Bot 自身审批档位（Mode）** 与 **消息来源天花板（Ceiling：`deny < read < ask < auto < allow`）**；
   - 任何来自外部 Webhook、低权限成员（如 Viewer）或低信任上游的触发消息，进入高权 Bot 或本机节点执行时，单轮强制压低至 `min(source_ceiling, bot_mode)`，且**被压低回合的审批卡自动剥离「永久允许」选项**，彻底封堵 Confused Deputy 提权路径。
4. **调度与审批可靠性**：
   - 后台多子任务支持 `batch_id` 原子汇聚（全员结案后单次唤醒总管汇总）、有向等待图判环、无实质进展硬信号自动暂停（前端提供一键「继续」）；
   - 审批采用单写者终态审计（`approved` / `rejected` / `cancelled` / `superseded`）；后续按需演进风险驱动的只读取证自动审批档位（低/中风险常规构建测试可自动放行，`critical` 硬拒绝）。

---

## 5. 前端极简交互 5 条宪法（全端薄渲染，守住注意力）

核心原则：**尽量少消耗人的注意力，尽量多交付价值；底层能力悄悄变强，前端界面越做越薄。**

```text
统一 AI 工作台左侧栏（唯一对话入口）：
┌──────────────────────────────────────────────┐
│ ★ 总管（Super Agent）                 [🟡 1] │  ← 置顶，永不关闭的 Space 大脑
│ ○ 需要我处理（审批 / 提问 / 阻塞）       [2] │  ← 全空间待拍板聚合（0 项时静默收起）
├──────────────────────────────────────────────┤
│ 后台进行中（有活才浮现，没事完全隐藏）          │
│   ◐ 修复登录鉴权 Bug · MacBook         [审批] │  ← 总管派出的子对话（点进直接插话）
├──────────────────────────────────────────────┤
│ 对话                             [+ 新建对话] │
│   • 帮我润色发布邮件                          │  ← 随手普通对话（默认落脚极简输入框）
│   • 昨晚 CI 报错自动排查（已完成）             │  ← 定时/工作流子对话，静默结案
└──────────────────────────────────────────────┘
```

1. **没事就安静**：聊天区默认仅展示「用户消息、最终答复、待拍板卡片、极简一行系统提示」。Thinking 默认折叠；工具步骤执行中仅显一行实时动作；后台子对话默认零红点、零推送；顶部任务胶囊仅在有在途/待审批任务时浮现，结案即消失。
2. **一颗圆点三态**：全侧栏统一采用单圆点优先级 **🟡（等你拍板）> 🔴（失败/阻塞）> ⚪（未读）**，取消密密麻麻的数字角标与彩色文字标签。
3. **答完即坍缩，信息不重复**：审批卡与选择卡处理完成后**原地坍缩为一行浅灰确认记录**；Diff 卡片默认折叠仅显文件名与增删行数；右侧详情抽屉默认关闭；同一事实不在一屏展示两遍。
4. **高频贴输入框，低频藏二级**：切云端模型 / 切本机电脑与目录 / 调思考强度 / 切审批档位全部收敛进**输入框右下角一颗紧凑执行器芯片**；`worktree_mode`、并发上限、云端回退全部给聪明默认值并折叠至二级「高级」；补充**双击 `Esc` 急停**、**停后空框按 `↑` 召回重发**与消息悬停 **`Rewind` 回滚**等零按钮自然交互。
5. **服务端算状态，多端做薄渲染**：圆点状态、一句话实时进度文案、卡片坍缩态与工作胶囊摘要统一由服务端下发，Web / NSH / iOS 共享一致契约，杜绝三端各自推导状态与界面漂移。

---

## 6. 分阶段平滑演进路线（不推倒重来）

| 阶段 | 目标与核心交付 | 验收与零破坏边界 |
| :--- | :--- | :--- |
| **Slice 1：微核父子插件契约** | `fdbase-core/src/plugins.rs` 与 `fdbase-proto` 新增 `parent_id` / `effective_enabled` 级联计算与深度 `<= 2` 校验；`fdbase-ext/src/manifest.rs` 新增 `parent_plugin`；`core.tables`/`core.meetings`/`core.calendar` 显式挂至 `core.workspace`；前端插件管理页升级为父子分组卡片。 | 既有 `plugin_states` 表零破坏迁移；旧插件 ID 全兼容；`make openapi` 与 `repo-lint` 全绿。 |
| **Slice 2：唯一 AI 入口合一与前端减法** | 在 Web 与 NSH 将 `core.chat` 与 `core.bots` 收敛至唯一统一 AI 工作台导航入口；落地单圆点三态、审批卡答完坍缩、Thinking 默认折叠、输入框统一执行器芯片与双击 `Esc` / `↑` 召回；下线平行 Bots 第二套聊天壳与 `SopGraphBuilder`（迁入 `core.agent.workflows`）。 | 全端零重复聊天 UI；NSH 与 Web 文件行数棘轮大幅下降；现有历史消息与 Bot 数据完整可读。 |
| **Slice 3：Super Agent 总管与同构子对话闭环** | 落地 Space 默认置顶总管（Router-Worker 派生同构子对话、订阅直通插话、批量汇聚单次汇报）；打通同 Session 内执行器热切换（自动前情交接摘要）；上线「需要我处理」聚合视图与 `Completed`/`Blocked` 强制闭环；补齐 Prefix Cache 冻结审计与闲时换段。 | 总管长对话前缀缓存稳定命中；子对话插话直通 Worker 不绕总管；重启对账不丢任务回报。 |
| **Slice 4：工作流同构融合与本机算力工业级化** | 统一 `core.agent.workflows` 触发器与总管自动任务运行态（支持对话内自然语言创建）；本机 Compute Node 落地 `.worktreeinclude` / `sharedFolders` 自动填充、Rust 原生 Claude `stream-json` / Codex `app-server v2` 协议与 `agent-shim` 断线续接；补齐跨信任域 `Ceiling` 传播与可选 Guardian 自动审批。 | 本地多并发 Worktree 零依赖重装；节点重连不断开在途 CLI；低权限/外部触发无法借高权 Bot 提权。 |
