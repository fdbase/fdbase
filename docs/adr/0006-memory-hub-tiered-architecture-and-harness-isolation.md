---
description: 设计或实现 MemoryHub 热冷分层、Prompt Cache 冻结开场、遗忘墓碑、本地 Harness 自带记忆隔离、SKILL.md 策略执行或后台整理插件前必读。
---

# ADR-0006: `MemoryHub` 热冷分层架构、缓存冻结经济学与本地 Harness 记忆隔离

- **状态**：Accepted（演进细化 [ADR-0002](0002-unified-workspace-and-plugin-constitution.md) Step 3，并与 [ADR-0001](0001-desktop-agent-harness-and-plugin-convergence.md)、[ADR-0003](0003-nsh-native-desktop-architecture.md)、[ADR-0005](0005-unified-knowledge-workspace-and-resource-plugins.md) 协同落地；经 [DECISIONS.md #21](../DECISIONS.md) 收敛：`core.memory_dreamer` 收归 `MemoryHub` 内置整理设置，`core.gitkb` 已移除）
- **日期**：2027-01-01
- **适用范围**：`server/`（`fdbase-platform`、`fdbase-core`、`fdbase-ext`、`fdbase-mod-chat`、`fdbase-mod-gitkb`、`fdbase-server`）、`apps/NSH/`（含 `edge-core`）、`apps/{web,ios,android}/`、`plugins/`
- **关联文档**：[DECISIONS.md](../DECISIONS.md)（决策 `#12`、`#15`、`#17`、`#18`）、[ADR-0001](0001-desktop-agent-harness-and-plugin-convergence.md)、[ADR-0002](0002-unified-workspace-and-plugin-constitution.md)、[ADR-0003](0003-nsh-native-desktop-architecture.md)、[ADR-0005](0005-unified-knowledge-workspace-and-resource-plugins.md)、[docs/design/visual-language.md](../design/visual-language.md)

## 1. 背景与核心问题

FDBase 已落地 `MemoryHub` 基础窄腰（`0023_memory_hub.sql`、7 个 OpenAPI 端点、3 个 ReAct 工具、Web `MemoryInspectorDrawer` 与 NSH `MemoryView`），但在真实生产与多端自举验证中暴露出五类结构性瓶颈：

1. **安全与资产断连**：`fdbase-platform::memory::{secrets, compaction, tokens}` 纯逻辑模块尚未接入生产路径，`MemoryHub::ingest` / `update_entry` 明文落盘未脱敏；`agent_memories` 与 `memory_entries` 存在双表分裂；`fdbase-mod-chat` 仍硬截最近 `HISTORY_CONTEXT_LIMIT = 50` 条。
2. **Prompt Cache 每轮击穿与召回失效**：`CoreChatBridge::stream_turn_with_tools` 每轮随机生成 `PromptNonce` 并将动态上下文拼入 `<system>`，导致多轮 Prompt Cache 100% 失效；`PromptBuilder::add_memory()` 生产 0 调用，全靠模型自觉调 `memory_recall`；PG17 `to_tsvector('simple', content)` 对无空格中文退化为整串 `ILIKE`。
3. **外部驱动与遗忘闭环缺口**：`active_driver == mcp` 时 `ingest` 仍硬写 PG17，`forget_entry` 对外部独有条目误报 `404`，外部缺 ID 命中每次随机 `Uuid::new_v4()` 无法稳定引用；删除记忆无墓碑防复活、无版本快照与并发 CAS 保护。
4. **本地 Harness 与 Bots 隐形双记忆风险**：`apps/NSH/edge/crates/edge-core/src/harness/` 启动 Claude Code / Codex / ACP 时未关闭其自带记忆，存在跨空间泄漏与遗忘穿透；`GatewayBotReplyExecutor` 传空工具 `&[]` 未接入 `MemoryHub`。
5. **策略脚本与投影未闭环**：`strategy_skill_slug` 仅作提示词文本拼接而无结构化执行引擎；ADR-0002 规划的 Space Page / Obsidian 无损投影尚未落地。

## 2. 总体架构与四项核心拍板决策

严守 [ADR-0002](0002-unified-workspace-and-plugin-constitution.md)「**底座管守门、寻址、落盘、兜底；插件管理解、展现、记忆、行动**」窄腰宪法与 PG17 单库真源铁律，确立以下四项架构决策：

```mermaid
flowchart TB
    subgraph Clients["四端交互与本机算力（Tone UI · 6 UI 槽位）"]
        UI["apps/web + apps/NSH + apps/ios + apps/android\n热层文档式速览 · CAS 冲突 · 版本回滚 · 批量 HITL 提案卡"]
        EDGE["apps/NSH/edge-core\nown_memory.rs 隔离宿主记忆 · MemoryHub MCP 桥接"]
    end

    subgraph Waist["L1 / Ext 窄腰底座（严禁旁路）"]
        HUB["fdbase-ext::MemoryHub (MemoryProvider)\nSpace RBAC · fdb:// 溯源 · CAS · 不可篡改审计 · MCP 闭环"]
        PURE["fdbase-platform::memory（纯决策内核，零 I/O）\nsecrets 脱敏 · check 防注入 · tokens · opening 冻结 · compaction · dream 审计"]
        PROMPT["fdbase-core::PromptBuilder\nSession 级冻结 PromptNonce · add_memory() · warm_patch"]
    end

    subgraph Plugins["L2 / L3 可插拔记忆槽（capabilities: [memory]）"]
        SKILL["G0 SKILL.md 策略引擎\n预算 · 遗忘周期 · HITL 模式"]
        DREAM["core.memory_dreamer（可选）\n证据剥离 · 原话审计 · 1/4 熔断"]
        EXT["外部 MCP / pgvector Sidecar\n按需替换检索与存储后端"]
        PROJ["core.gitkb + core.workspace\nmemory/MEMORY.md + topics/*.md 投影"]
    end

    subgraph Store["PG17 单库真源（零 SQLite 双库）"]
        PG["memory_entries (hot_index / cold_note)\nmemory_entry_versions · memory_tombstones\nmemory_provider_bindings · memory_dream_runs"]
    end

    UI & EDGE <--> HUB
    HUB <--> PURE & PROMPT
    HUB <--> SKILL & DREAM & EXT & PROJ
    HUB <--> PG
```

### 决策一：存储与形态（PG17 热冷双层真源 + Obsidian 无损投影）

1. **PG17 `memory_entries` 唯一单库真源**：拒绝磁盘活文件做真源或引入 SQLite 双库，避免多租户事务分裂与并发同步脑裂。
2. **热冷双层分层模型**：
   - **热层索引（`tier = 'hot_index'`）**：短规则、核心决策与指向冷层的指针摘要，每会话开场冻结加载；
   - **冷层主题（`tier = 'cold_note'`）**：按 `topic_path`（如 `decisions/auth`、`reference/infra`）组织的长篇细节，总数量无上限，开场仅注入紧凑目录索引，按需召回。
3. **无损文档投影与文档式阅读体验**：通过 `core.gitkb` 与 [ADR-0005](0005-unified-knowledge-workspace-and-resource-plugins.md) 的 `core.workspace` 将 Space 活跃记忆无损投影为 `memory/MEMORY.md`（热层）与 `memory/topics/<topic_path>.md`（冷层，含 YAML Frontmatter），兼容 Obsidian 与 Git 版本管理；Web / NSH UI 为热层提供文档式快速阅读与原位编辑体验，写回统一走 `MemoryHub` CAS 校验与审计。

### 决策二：写入治理（按 Space 分两档 + 个人跨 Space 偏好 `opt-in`）

严格平衡「个人低摩擦体验」与「企业多租户合规审计」，并守住确定性防线（拒绝按关键词误杀，坚持按值精确脱敏与隐藏字符/提示词 URL/注入短语校验）：

| 作用域类型 | 默认写入与整理治理 | 不可妥协护栏 |
| :--- | :--- | :--- |
| **个人私有 Space** | 默认无打扰 **`add-only` 自动沉淀**，降低个人日常交互摩擦 | ① `author_kind = 'user'` 手写条目禁止后台自动删改或合并（仅热层近满时可原字迁冷层）；<br>② 单轮自动变更 `<= 10` 条，删除/改写净减少超过总条数 **1/4** 时整轮熔断作废；<br>③ 保留 30 天版本快照（`memory_entry_versions`）一键回滚；<br>④ 双向遗忘墓碑（`memory_tombstones`）同时封禁内容指纹与 `source_uri`，防止复活 |
| **团队共享 Space** | 默认 **批量 HITL 提案卡**（一次后台整理汇总为单张卡片，由 Editor/Admin 勾选合入） | ① 强制 `fdb://` 或显式外部 `source_uri` 溯源；<br>② 全量写入/修改/遗忘进入不可篡改审计日志；<br>③ 仅 Space Admin 可在绑定 `SKILL.md` 中显式放开低风险 `add_only_auto` |
| **个人跨 Space 偏好层** | **默认不跨 Space 穿透**，仅提供用户级 **`opt-in` 只读开关** | 严格限定仅承载工作习惯、称呼与输出风格，**严禁承载任何业务、项目或客户事实**，杜绝跨租户信息泄漏 |

Agent 显式调用的 `memory_ingest` 与 `memory_forget` 工具在所有 Space 中继续维持 `WriteRequiresApproval`（受 Space 级策略约束），确保高风险写删始终可控。

### 决策三：检索与缓存经济学（内核零向量 + Session 冻结开场）

1. **`builtin.space` 内核零向量库**：严守 ADR-0002 Non-Goal #4，不在内核写死任何 Embedding 模型或向量库，检索依赖四层确定性组合：
   - **热层免检索开场注入**：采用 CJK 友好估算（兼容中文，避免字符上限惩罚中文用户），默认推荐上限 `hot_token_cap = 1,200` tokens；写时超软上限仅返回警告不阻断，开场加载硬上限为 **`2 × hot_token_cap`**，超限时停止加载并在末尾显式输出未加载条数与 `memory_recall` 引导，**绝不静默丢弃**；
   - **冷层紧凑目录索引**：在 `index_token_cap = 800` tokens 预算内，按「当前上下文焦点 `topic_path` 优先 → `updated_at` 倒序」输出摘要清单；
   - **PG17 原生中文友好召回**：融合 `pg_trgm`（受限托管 PG 无扩展权限时自动平滑降级）+ 多词 AND `ILIKE`（覆盖 1–2 字中文短词）+ `simple` FTS + `tags_json ?|` + 原始对话记录回查；同时将 `MemoryHub` 接入 `SearchHub` 全局搜索；
   - **向量与图谱插件化**：重度语义检索、多实体图谱或企业知识库连接统一作为 `memory` 能力槽的可选插件（MCP Server 或 `pgvector` Sidecar）按 Space 挂载。
2. **Session 级 Prompt Cache 冻结与增量热补丁**：
   - 将 `PromptNonce` 从 per-turn 重生升级为 **Conversation/Session 级冻结**（仅在新建会话或显式 Compaction Rebase 时轮换），动态工具结果与临时引用移出 `<system>` 首部；
   - 正式启用 `PromptBuilder::add_memory()`，会话首轮冻结渲染 `<memory>` 开场并记录 `(opening_memory_rev, announced_memory_rev)` 双游标；
   - 会话期间外部发生记忆变更时**绝不重写系统提示词**，仅在下条消息前注入单行 nonce 围栏的 `<warm_patch kind="memory">` 变更清单（只传主题/ID，不重推全文），本会话自身写入静默推进游标；
   - 接入 `fdbase-platform::memory::compaction::plan_compaction`，后续叠加缓存 TTL 感知的空闲 Rebase 与防抖熔断（24h 压缩次数/收益比上限触发 Rollover 交接）。

### 决策四：本地 Harness 记忆隔离与统一桥接

在 `apps/NSH/edge/crates/edge-core/src/harness/` 新增 **`own_memory.rs`**，统一治理本机 L1 原生与 L2 ACP Agent 的自带记忆，杜绝「隐形双记忆」与企业空间数据穿透：

| Harness 类别 | 默认隔离动作（仅作用于子进程，零污染宿主机） | UI 提示与逃生舱 |
| :--- | :--- | :--- |
| **Claude Code**（`claude_byok.rs` / ACP） | 注入 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`，会话 `--settings` 设 `autoMemoryEnabled: false, autoDreamEnabled: false`；企业托管工作区按需收紧 `settingSources: ["project"]` | 支持按单项目/会话逃生舱切回宿主记忆；若与 FDBase 记忆同时开启，强制弹出冲突与遗忘不同步确认 |
| **Copilot CLI / CodeBuddy / WorkBuddy** | 追加 `--excluded-tools=store_memory,vote_memory`；注入 `CODEBUDDY_DISABLE_AUTO_MEMORY=1` | 同上 |
| **Qwen Code** | 仅在 FDBase 托管工作目录写 `.qwen/settings.json` 关闭托管自动记忆与自动整理，**绝不修改用户项目仓库内文件** | 同上 |
| **Gemini CLI / 无法按会话关闭的引擎** | 不篡改用户全局目录（如 `~/.gemini/GEMINI.md`） | NSH UI 显式标注只读 **`Shared`** 跨会话共享风险标签 |

同时，在本地 Harness 启动时通过 `format_acp_mcp_servers` 自动桥接当前 Space 的 `MemoryHub` MCP 端点（只读 `memory_recall` + HITL `memory_ingest`/`memory_forget`），实现云端 ReAct、Named Bots 与本地 CLI 共享同一套 Space 记忆与权限边界。

## 3. 分阶段演进计划（P0 / P1 / P2）

### P0：底座止血与现有资产接线（1 周 · 零新表）

1. **安全与资产接线**：在 `fdbase-ext/src/memory.rs` 的 `ingest`/`update_entry` 强制接入 `fdbase-platform::memory::secrets::redact_secrets` 与 `tokens::estimate_tokens`；收拢废弃孤岛表 `agent_memories`（`fdbase-platform/src/memory/store.rs`），统一收口至 `memory_entries`；将 `compaction::plan_compaction` 接入 `fdbase-mod-chat/src/service.rs` 替换 50 条硬截断。
2. **修复缓存击穿与 MCP 契约 Bug**：将 `CoreChatBridge`（`fdbase-server/src/state.rs`）的 `PromptNonce` 改为 Session 级冻结并补齐 `stream_reply` 策略一致性；修复 `active_driver == mcp` 时 `ingest` 转发外部 MCP、`forget_entry` 不因 PG17 缺行误报 `404`，以及 `parse_external_mcp_hits` 使用 `Uuid::new_v5` 生成稳定 ID。
3. **Bots 与前端对齐**：`GatewayBotReplyExecutor`（`fdbase-server/src/bot_executor.rs`）注入 `Arc<MemoryHub>` 开放只读召回；`apps/web/src/components/MemoryInspectorDrawer.tsx` 对齐 NSH `MemoryView` 的 `fdb://` 深链跳转；统一 `apps/NSH/src/views/MemoryView.tsx` 中 `episode` 分类命名。

### P1：核心架构升级（2–3 周 · 热冷分层 + 冻结开场 + 墓碑 + Harness 隔离）

1. **PG17 迁移（`server/migrations/0028_memory_tiers_tombstones_and_versions.sql`，按合入时序顺延）**：
   - `memory_entries` 新增 `tier`、`topic_path`、`summary_line`、`content_fingerprint`、`author_kind`、`token_estimate`、`redaction_count`、`version_rev`、`supersedes_id`、`access_count`、`last_accessed_at`、`expires_at` 及 `pg_trgm` GIN 索引（容错降级）；
   - 新建 `memory_entry_versions`（30 天版本快照）与 `memory_tombstones`（指纹 + `source_uri` 双向封禁）；
   - `memory_provider_bindings` 新增 `memory_rev`、`hot_token_cap`、`index_token_cap`；新增用户级跨 Space 偏好 `opt-in` 配置项。
2. **纯逻辑决策内核与 API 升级**：
   - `fdbase-platform/src/memory/` 新增 `check.rs`（隐藏字符/提示词 URL/注入短语）、`fingerprint.rs`、`opening.rs`，增强 `secrets.rs`（个人敏感值校验和 + 跨编辑拼装检测）；
   - `fdbase-core` / `fdbase-server` 正式启用 `PromptBuilder::add_memory()` 冻结开场 + `<warm_patch kind="memory">` 增量通知，接入 `SearchHub`；
   - `PATCH .../memory/{entry_id}` 支持 `expected_rev` CAS（冲突返回 `409` 及最新实体），新增 `GET .../versions` 与 `POST .../restore`。
3. **NSH 本地 Harness 隔离**：落地 `apps/NSH/edge/crates/edge-core/src/harness/own_memory.rs` 与 `MemoryHub` MCP 桥接，并在 `MemoryView.tsx` 补齐热冷双栏、CAS 冲突解决与 Harness 共享风险提示。

### P2：插件化生态、无损投影与四端闭环（3–4 周）

1. **`SKILL.md` G0 策略真执行**：解析绑定 `SKILL.md` 的 YAML Frontmatter（`hot_token_cap`、`auto_dream`、`write_mode`、`retention_days`、`redact_mode`、`allowed_kinds`），驱动 `MemoryHub` 与后台整理行为，内置官方默认与严格合规策略模板。
2. **可选后台整理插件 `core.memory_dreamer`（`0029_memory_dream_and_projection.sql`，按合入时序顺延）**：
   - 按 Space 可开关、零跨模块依赖；运行前剥离粘贴块/代码块/引用行/转发邮件，通过无工具廉价模型提议变更；
   - 经确定性审计（逐字原话引用排除裸确认词、墓碑过滤、`author_kind = 'user'` 保护、单轮 ≤10 变更与删除超 1/4 熔断）后，写入 `memory_dream_runs`；个人 Space 按 `add-only` 静默沉淀，团队 Space 生成批量 HITL 提案卡（支持整轮一键 `undo`）。
3. **Obsidian 无损投影与四端 UX 闭环**：
   - 经 `core.gitkb` + `core.workspace` 输出 `memory/MEMORY.md` 与 `memory/topics/*.md`（含 YAML Frontmatter）至 Obsidian / Git；
   - Web `ChatCanvas`（Slot ④）补齐记忆命中溯源胶囊、一键沉淀与批量提案审批卡；NSH `MemoryView` 补齐 Driver/`SKILL.md` 配置、版本历史与 Dream 日志；`apps/ios/` 与 `apps/android/` 落地轻量只读核验、搜索与快捷遗忘页。

## 4. 明确非目标（Non-Goals）与核心风险缓解

### 明确非目标（绝不做什么）

1. **绝不以磁盘 Markdown 替代 PG17 真源，绝不引入 SQLite 双库**：文件形态仅作 `core.gitkb` 无损投影，拒绝跨引擎双写。
2. **绝不将向量库、Embedding 模型或单一图谱算法写死在内核**：均通过 `memory` 能力槽按需插拔。
3. **绝不在团队共享 Space 绕过 HITL 审批、溯源红线与审计日志**：杜绝无来源黑盒记忆污染全团队上下文。
4. **绝不默认跨 Space 穿透个人或业务记忆**：严格以 `(org_id, space_id)` 为默认隔离边界。
5. **绝不篡改用户全局本机 CLI 配置文件（如 `~/.claude/settings.json`）或用户项目仓库内文件**：Harness 隔离严格限定于 FDBase 子进程环境与自管工作目录。

### 核心风险缓解矩阵

| 风险点 | 触发场景 | 缓解与兜底机制 |
| :--- | :--- | :--- |
| **Session 级 `PromptNonce` 安全性** | 同一会话内多轮外部工具输出尝试探测或伪造围栏标签 | 128-bit 加密随机 nonce 不可预测；每轮外部数据仍经 `sanitize_untrusted_data` 转义闭合标签并中和 nonce 泄露；每次 Compaction/Rebase 自动轮换 |
| **受限托管 PG17 无权安装 `pg_trgm`** | 外部只读授权 PG 禁用 `CREATE EXTENSION` | 迁移脚本与运行时探测自动降级为「多词 AND `ILIKE` + `simple` FTS + `tags_json ?|`」，不阻断启动（便携 PG17 默认原生支持） |
| **热层膨胀挤占上下文** | 高频写入导致 `hot_index` 超过 1,200 tokens | 写时软警告 + 开场 `2×cap` 硬截断显式提示 `memory_recall` + P2 达 90% 自动建议迁入冷层主题 |
| **后台 Dreaming 成本失控或误删** | 高活跃群聊触发频繁整理或模型产生幻觉删除 | Space 级静默窗 + 批量上限 + 廉价无工具模型 + Usage Brake + 原话逐字审计 + `user` 行保护 + 1/4 删除整轮熔断 + 默认团队批量 HITL 审批 |
| **双记忆并存引发遗忘穿透** | 用户通过逃生舱同时开启宿主自带记忆与 FDBase 记忆 | UI 强制弹出风险确认并持久展示双开提示；默认单边开启，禁止静默双写 |
