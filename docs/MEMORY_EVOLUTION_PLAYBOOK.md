---
description: ADR-0006 P0/P1 合入后的记忆中枢 P2 任务书（M1–M8）、中长期演进方向（E1–E7）与架构红线核对清单；排期、派发或持续优化 MemoryHub 时必读。
---

# FDBase 记忆中枢演进作战手册（`docs/MEMORY_EVOLUTION_PLAYBOOK.md` · L2）

> **关联架构**：[ADR-0006 记忆中枢分层架构](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md) · [ADR-0002 工作区与插件宪法](adr/0002-unified-workspace-and-plugin-constitution.md) · [ADR-0005 统一知识工作区](adr/0005-unified-knowledge-workspace-and-resource-plugins.md) · [ADR-0007 内置 ZeroClaw](adr/0007-builtin-zeroclaw-default-agent.md) · [总路线图](../ROADMAP.md)
> **定位**：承接 ADR-0006 P0/P1 已合入主干后的全部剩余落地项（P2 排期任务 M1–M8）与中长期系统性优化思路（E1–E7）。所有任务均标注 `owned_paths`、可并发波次与机验标准，可直接按 `gswarm` 派发。

## 0. 已完成基线（ADR-0006 P0 & P1 已合入 `main`）

- **P0（`a400b93`）、P1（`d371e06`）与 P2 全量演进（M1–M8 & E1–E7）已完整落地**，底座止血、核心治理与多端闭环已全部验绿：
  - **纯逻辑决策内核（零 I/O）**：`fdbase-platform::memory` 已落地 `secrets`（敏感值精确脱敏与校验和检测）、`check`（隐藏字符/提示词 URL/注入短语校验）、`fingerprint`（归一化指纹）、`opening`（CJK 友好热层预算与冷层目录渲染）与 `compaction`。
  - **PG17 单库真源升级（`0029` 迁移）**：`memory_entries` 补齐 `tier`（`hot_index`/`cold_note`）、`topic_path`、`summary_line`、`content_fingerprint`、`author_kind`、`token_estimate`、`version_rev` 等字段与 `pg_trgm` 降级兼容索引；落地 `memory_entry_versions`（30 天版本快照）与 `memory_tombstones`（指纹 + `source_uri` 双向墓碑防复活）。
  - **并发安全与缓存冻结**：`PATCH .../memory/{entry_id}` 支持 `expected_rev` 乐观锁 CAS（冲突返回 `409` 及最新实体）与版本回滚；`PromptNonce` 升级为 Session 级冻结，正式启用 `PromptBuilder::add_memory()` 开场冻结 + `<warm_patch kind="memory">` 增量变更提示。
  - **检索、桥接与双端分层 UI**：`MemoryHub` 已接入 `SearchHub` 全局搜索；NSH `edge-core` 已落地 `own_memory.rs` 宿主记忆隔离与 `MemoryHub` MCP 桥接；Web `MemoryInspectorDrawer` 与 NSH `MemoryView` 已支持热冷分层展示与 `fdb://` 深链。

---

## 第一部分：近期可排期落地任务书（ADR-0006 P2：M1–M8）

### 任务总览矩阵

| 编号 | 优先级 | 主题 | 预计 `owned_paths` | 可并发波次 | 依赖 |
| :--- | :---: | :--- | :--- | :---: | :--- |
| **M1** | **P0** | `SKILL.md` G0 YAML Frontmatter 策略真执行引擎 | `server/crates/fdbase-platform/src/memory/policy.rs`、`server/crates/fdbase-ext/src/memory.rs`、`plugins/skills/memory-*` | Wave 1 | 无 |
| **M2** | **P0** | 可选后台整理插件 `core.memory_dreamer` | `server/migrations/0030_memory_dream.sql`、`server/crates/fdbase-mod-memory-dreamer/**`、`server/crates/fdbase-server/src/app.rs` | Wave 2 | M1 |
| **M3** | **P0** | 按 Space 两档写入治理与个人偏好 `opt-in` 闭环 | `server/crates/fdbase-ext/src/memory.rs`、`server/crates/fdbase-server/src/routes/memory.rs`、`server/crates/fdbase-core/src/approvals.rs` | Wave 2 | M1、M2 |
| **M4** | **P1** | `core.gitkb` + `core.workspace` Obsidian 无损投影 | `server/crates/fdbase-mod-gitkb/src/memory_projection.rs`、`server/crates/fdbase-mod-workspace/src/**` | Wave 1 | 无 |
| **M5** | **P1** | 本机 `zeroclaw_local` 接通 `MemoryHub`（联动 `Z-02`） | `apps/NSH/edge/crates/edge-core/src/harness/zeroclaw_local.rs`、`apps/NSH/src/views/MemoryView.tsx` | Wave 1 | 无 |
| **M6** | **P1** | Web `ChatCanvas`（Slot ④）与 NSH `ChatStreamPane` 对话内联闭环 | `apps/web/src/components/chat/MemoryInline*.tsx`、`apps/NSH/src/components/chat/MemoryInline*.tsx` | Wave 3 | M2、M3 |
| **M7** | **P2** | 外部工具一键迁移导入向导 | `apps/NSH/edge/crates/edge-core/src/memory_import.rs`、`apps/NSH/src/views/MemoryImportModal.tsx` | Wave 2 | M1 |
| **M8** | **P2** | 移动端聚焦 iOS 轻量记忆核验页（Android 架构占位同步） | `apps/ios/Features/FeatureMemory/**`、`apps/android/**/memory/**` | Wave 3 | M3 |

---

### M1：`SKILL.md` G0 YAML Frontmatter 策略真执行引擎
- **目标**：终结 `strategy_skill_slug` 仅作提示词文本拼接的现状，让 Space 绑定的 `SKILL.md` 成为可机读、可校验、可执行的记忆治理策略真源。
- **核心设计点**：
  1. 在 `fdbase-platform::memory::policy` 解析 `SKILL.md` YAML Frontmatter：`hot_token_cap`、`auto_dream`、`write_mode`（`add_only_auto` / `hitl_batch` / `strict_hitl`）、`retention_days`、`redact_mode`（`strict` / `balanced`）、`allowed_kinds`；非法值或缺失字段确定性回落安全默认值并记录告警。
  2. `MemoryHub` 在 `ingest` / `update_entry` / `build_opening` 路径强制读取生效策略（热层软上限告警、允许类型过滤、脱敏级别），严禁绕过。
  3. 随仓内置 2 套官方 G0 策略模板：`memory-default-personal`（个人私有低摩擦 `add_only_auto`，`hot_token_cap: 1200`）与 `memory-enterprise-strict`（团队共享强合规 `hitl_batch`、严格脱敏、强制 `fdb://` 溯源）。
- **可机验验收标准**：
  - [x] 纯 Rust 单测覆盖 6 项字段合法/越界/畸形 YAML 解析与默认值回落，0 `unwrap()`；
  - [x] 切换 Space 绑定策略模板后，API 写入被禁 `kind` 返回 `422`，超 `hot_token_cap` 返回软警告头但不阻断；
  - [x] `make lint-repo` 与 `cargo test -p fdbase-platform -p fdbase-ext` 全绿。

### M2：可选后台整理插件 `core.memory_dreamer`
- **目标**：以零跨模块依赖的可开关 Core Plugin 形态落地后台记忆整理，将零散对话安全提炼为高密度热冷记忆，且杜绝幻觉污染与误删。
- **核心设计点**：
  1. **PG17 迁移（`0030_memory_dream.sql`）**：新增 `memory_dream_runs`（轮次状态、触发原因、模型用量、变更统计、熔断原因、`undo_applied_at`）与 `memory_dream_proposals`（提案动作 `add`/`update`/`move_cold`/`retire`、逐字原话证据 `verbatim_quote`、目标 `entry_id`、审批状态）。
  2. **防污染证据清洗**：送入模型前确定性剥离大段粘贴块、围栏代码块、引用回复行与转发邮件头，仅保留用户/助手原创语义片段。
  3. **无工具廉价模型 + 确定性审计闸门**：调用无工具权限的廉价模型产出结构化 JSON 提案；落库前强制经 4 道确定性审计——① 逐字原话校验（`verbatim_quote` 必须在清洗后原文存在且排除「好的/收到/OK」等裸确认词）；② 双向墓碑过滤（命中 `memory_tombstones` 自动丢弃）；③ `author_kind = 'user'` 保护（禁止自动删改或合并，仅热层近满时允许原字迁冷层）；④ 变更熔断（单轮变更 `<= 10` 条，删除/改写净减少超过 Space 总条数 `1/4` 时整轮熔断作废并记审计）。
- **可机验验收标准**：
  - [x] 迁移（`0031_memory_dream_and_evolution.sql`）通过 `make lint-repo` 与 `no-cross-mod-dep` 检查；
  - [x] 集成测试验证：含代码块/转发邮件的样本被清洗、裸确认词提案被拒、命中墓碑不复活、删除超 `1/4` 触发整轮熔断且写入 0 条变更；
  - [x] 插件在 Space 关闭时定时扫描与路由均静默跳过，0 额外 LLM 调用。

### M3：按 Space 两档写入治理与个人偏好 `opt-in` 闭环
- **目标**：跑通 ADR-0006 决策二的两档写入治理与跨 Space 偏好安全边界，兼顾个人零打扰体验与企业合规审计。
- **核心设计点**：
  1. **个人私有 Space**：默认 `add_only_auto` 静默沉淀通过审计的新增提案，并在 `memory_dream_runs` 记录完整快照，开放 `POST /api/v1/spaces/{space_id}/memory/dream-runs/{run_id}/undo` 整轮一键撤销。
  2. **团队共享 Space**：默认将单轮全部提案汇总为 **1 张 L1 批量 HITL 提案卡**（接入 `fdbase-core::approvals`），支持 Editor/Admin 逐条勾选或全选合入；强制 `fdb://` 或显式 `source_uri` 溯源与不可篡改审计。
  3. **用户级跨 Space 偏好 `opt-in`**：新增用户级只读开关（默认关闭），仅允许注入 `kind = 'preference'` 且经显式标记的工作习惯/称呼/输出风格，**写前与注入前双重硬拦截**任何含业务实体、项目代号或客户事实的条目。
- **可机验验收标准**：
  - [x] E2E 测试覆盖个人 Space 自动沉淀 + `undo` 精确回滚、团队 Space 生成单张批量审批卡并按勾选部分合入；
  - [x] `opt-in` 默认关闭时跨 Space 召回 0 泄漏；开启后非 `preference` 或含项目/客户引用条目绝不跨 Space 注入；
  - [x] `make openapi` 导出契约与 OpenAPI 校验全绿。

### M4：`core.gitkb` + `core.workspace` Obsidian 无损投影
- **目标**：让 Space 活跃记忆可被 Obsidian 与 Git 无损浏览、双向检索与版本归档，同时严守 PG17 单真源铁律。
- **核心设计点**：
  1. 在 `core.gitkb` 与 `core.workspace` 新增只读/受控投影器，将活跃记忆实时投影为 `memory/MEMORY.md`（热层 `hot_index`）与 `memory/topics/<topic_path>.md`（冷层 `cold_note`）。
  2. 每份投影文件头部附标准化 YAML Frontmatter（`id`、`tier`、`topic_path`、`version_rev`、`updated_at`、`author_kind`），文末附 `fdb://` 来源脚注。
  3. 严守插件开关隔离：当 `core.gitkb` 或 `core.workspace` 在当前 Space 关闭时，投影节点自动静默隐藏，不产生幽灵目录；任何外部编辑写回必须经 `MemoryHub` CAS 校验与审计。
- **可机验验收标准**：
  - [x] 导出目录可被 Obsidian 直接识别 Frontmatter 与双链结构，往返解析核心元数据 0 丢失；
  - [x] 关闭投影插件后工作区树中 `memory/` 节点立即不可见；
  - [x] 单测覆盖非法 `topic_path`（如 `../` 路径穿越）拦截与并发写回 `409` 冲突处理。

### M5：本机 `zeroclaw_local` 接通 `MemoryHub`（联动 ADR-0007 `Z-02`）
- **目标**：消除云端对话与本机默认 Rust Agent 之间的记忆割裂，并在 NSH 补齐完整记忆治理配置界面。
- **核心设计点**：
  1. `zeroclaw_local.rs` 会话启动时通过 Space `MemoryHub` 拉取热层冻结开场并注入系统提示，后续轮次订阅 `<warm_patch kind="memory">` 增量提示；断网或未连接实例时自动平滑降级为 `NoopMemoryProvider`，不阻断本机编码任务。
  2. NSH `MemoryView.tsx` 补齐 3 项管理能力：Memory Driver 切换（内置 PG17 / 外部 MCP）、Space 绑定 `SKILL.md` 策略选择与只读预览、Dream 运行日志与一键 `undo` 入口。
- **可机验验收标准**：
  - [x] 在线模式下，云端新增热层记忆后本机 `zeroclaw_local` 下一轮收到 `<warm_patch>` 且能召回新条目；
  - [x] 断网模式下 `zeroclaw_local` 自动降级 `NoopMemoryProvider`，0 报错崩溃；
  - [x] `cd apps/NSH && make fast`（`nsh check` + `nsh test` + Rust tests + `wire-parity`）全绿。

### M6：Web `ChatCanvas`（Slot ④）与 NSH `ChatStreamPane` 对话内联闭环
- **目标**：把记忆交互从抽屉/二级页前置到高频对话流中，做到「看得见依据、点一下沉淀、一站式审批」。
- **核心设计点**：
  1. **命中记忆溯源胶囊**：在 AI 回复元信息栏紧凑呈现本轮参考记忆数胶囊，点击展开引用的 `entry_id`、摘要与 `fdb://` 来源跳转。
  2. **一键「沉淀为记忆」**：消息悬浮操作栏新增入口，点击后自动预填内容、建议 `tier`/`topic_path` 与当前消息 `fdb://` 来源，用户确认后经 `MemoryHub` 入库。
  3. **Dreaming 批量 HITL 审批卡与 `bookkeeping` 折叠**：在对话流 Slot ④ 内联渲染 M3 批量提案卡（支持全选/单选/拒收）；后台记账型记忆工具调用（`bookkeeping`）默认静默折叠为单行微提示，不打断阅读流。
- **可机验验收标准**：
  - [x] Web 与 NSH 双端视觉严守 Tone UI 90/9/1 灰阶与无冗余边框纪律，中文 IME `isComposing` 零误触；
  - [x] `ChatCanvas.tsx` 严守文件行数棘轮（拆分独立子组件 `MemoryInline*.tsx` + `MemoryChatSlotBridge.tsx`，不新增主文件膨胀）；
  - [x] Vitest（5/5）与 `nsh test` 覆盖溯源展开、一键沉淀预填、批量勾选审批与折叠态渲染。

### M7：外部工具一键迁移导入向导
- **目标**：降低存量开发者迁移门槛，30 秒将本机已有 AI 工具记忆安全导入 FDBase Space，同时守住脱敏与防注入红线。
- **核心设计点**：
  1. 在 `edge-core/src/memory_import.rs` 实现只读扫描器，发现 `~/.claude/projects/*/memory/*.md` 及选定工作目录内的 `CLAUDE.md`、`AGENTS.md`（仅读不改原文件）。
  2. NSH 弹出迁移向导，按来源与 `topic_path` 分组预览条目，导入前强制预跑 `secrets::redact_secrets` 与 `check::validate_entry`，高亮展示将被脱敏或拦截的风险行。
  3. 用户确认后调用批量写入接口，自动跳过指纹重复或命中墓碑的条目，并输出导入统计报告。
- **可机验验收标准**：
  - [x] 含模拟 API Key 与注入短语的测试文件在预览阶段即被准确标红脱敏/拦截，原宿主机文件字节哈希 0 改动；
  - [x] 重复导入同一目录触发指纹幂等去重，0 重复条目；
  - [x] 单测与 `nsh test` 覆盖空目录、超大文件截断提示与取消导入场景。

### M8：移动端聚焦 iOS 轻量记忆核验页（Android 架构占位同步）
- **目标**：配合路线图「主力收口 iOS、战略暂缓 Android」策略，让用户在手机上随时核验与遗忘敏感记忆。
- **核心设计点**：
  1. `apps/ios/Features/FeatureMemory/` 落地轻量 L1 只读列表（按 `hot_index` / `cold_note` 分组）、关键词实时召回、单条 `fdb://` 溯源详情查看与滑动快捷遗忘（带确认弹窗，直连 `DELETE` 生成双向墓碑）。
  2. `apps/android/` 同步更新契约模型与路由占位，保持 Tone Tokens 与 OpenAPI Schema 一致，暂不投入重交互开发。
- **可机验验收标准**：
  - [x] iOS 侧实现零本地持久化敏感副本，遗忘操作后立即与 Web/NSH 经 `?since=rev` 同步消失（`swift test --filter FeatureMemoryTests` 6/6 通过）；
  - [x] SwiftUI 视图与 Android 契约占位严格遵循薄视图与无状态直连契约，`make test-ios`、`make test-android`、`make lint-repo` 0 违规。

---

## 第二部分：中长期持续优化思路（演进方向 E1–E7）

### E1 · Prompt Cache 经济学与空闲 Rebase
- **厂商缓存 TTL 感知**：跟踪各 LLM Provider 的 Prompt Cache 有效期（如 5 分钟 / 1 小时），在会话进入空闲且距离缓存过期前约 5 分钟时，**趁热缓存窗口**触发轻量后台 Dream → 重渲染 `<memory>` → 压缩 Rebase，以极低读缓存成本完成上下文换血。
- **`LoopGuard` 24h 防抖熔断与 `<handoff>` Rollover**：当同一长会话 24 小时内连续压缩次数超阈值或单次压缩 Token 收益比低于下限时，`LoopGuard` 自动熔断，改为生成用户可编辑的结构化 `<handoff>` 交接摘要，引导无损开新会话并轮换 `PromptNonce`。
- **缓存命中率观测**：在 Gateway 遥测中按 Space/会话记录 `cache_read_tokens / prompt_tokens`，对导致缓存击穿的异常插件或动态提示词自动告警。

### E2 · 多源被动采集与源失效标脏
- **`core.meetings` 会议纪要自动抽取**：串联 `edge-audio` 离线录音与会议纪要管线，纪要定稿后由 `core.memory_dreamer` 异步抽取决策、约定与客户背景作为候选记忆（遵循 Space 两档治理，带 `fdb://meetings/...` 精确溯源）。
- **源变更/删除联动 `stale` 标脏**：订阅 `core.kb` 文档修订与 `core.tables` 关键行变更/删除事件，对 `source_uri` 指向已改动或已删除源对象的关联记忆自动打上 `stale` 标记，在 UI 与下次 Dream 时提示人工复核或更新，防止过时结论继续误导 Agent。

### E3 · 记忆生命周期与健康度自愈
- **零缓存扰动访问统计**：召回命中时采用内存缓冲 + 异步批量刷库更新 `access_count` 与 `last_accessed_at`，**绝不递增 `memory_rev`**，避免触发无谓的 `<warm_patch>` 或缓存失效。
- **热度自动分层与时态复审**：
  - 热层 Token 水位达到 `hot_token_cap` 的 **90%** 时，自动挑选低频/长文本条目建议 `moveOut` 迁入冷层主题；
  - 针对含明确 `expires_at` 或时间状语（「下周三发布」「本月内」）的记忆，执行每日轻量时态复审，将过期未来事件改写为历史事实或标为待归档；
  - 定时执行 30 天 `prune` 滚动清理，按策略回收过期版本快照与已过保护期的无效临时条目（墓碑表保留指纹摘要以持续防复活）。

### E4 · 检索召回质量与评测基准体系
- **FDBase 自有 50+ 中英混合回归评测集**：覆盖 1–2 字中文短词、中英混排术语、同义改写、时间范围筛选与负样本拒答，固化为可重复跑分的离线评测任务，每次改召回算法必须跑赢基线。
- **补齐原始对话检索 `search_history(from, where)`**：当记忆摘要不足以支撑细节回答时，允许 Agent 按时间窗与主题回查原始会话片段，并与 `fdb://` 溯源联动，避免为了防丢细节而把记忆写得过于臃肿。
- **插件化语义/混合检索**：坚持内核零向量库，面向重度知识库场景通过 `memory` 插件槽按需挂载 `pgvector` Sidecar 或外部 MCP 混合检索（BM25 + 向量 RRF 融合），实现小团队零门槛、大团队可拔高。

### E5 · 安全红线与红队持续加固
- **脱敏规则库演进**：`secrets.rs` 规则集持续对标 `gitleaks` 最新特征，结合香农熵阈值微调与脱敏误报率监控，减少对正常代码哈希/UUID 的误伤，同时补强跨多次编辑拼装密钥的检测。
- **间接提示注入红队自动化回归**：维护包含零宽字符、伪造 XML 闭合标签、Markdown 图片外带 URL 与多轮诱导改写记忆的红队用例集，纳入 CI 定期回归测试。
- **企业「被遗忘权」审计导出**：支持按主体/关键词一键彻底遗忘并生成带时间范围、清除条数、墓碑指纹计数与签名校验和的合规审计证明报告（JSON/PDF）。

### E6 · 多 Bot 协同与角色记忆分层
- **公共事实 vs. 角色作业分层**：在 Space 公共事实记忆（全体成员与 Bot 共享）之外，为 Named Bots 引入独立的「角色作业记忆」（仅存该 Bot 的值班偏好、巡检基线与近期处理经验），避免多个 Bot 把临时运维状态写脏 Space 公共记忆。
- **Bot×Plugin RBAC 防反向污染**：结合 `core.bots` 权限矩阵严格区分群聊触发、定时 Cron 触发与人工私聊触发的记忆写入权限；低信任外部群聊与无人值守定时任务默认仅开放只读召回或强制落入 HITL 提案队列。

### E7 · 北极星指标与可观测性
- 定义 **5 项北极星指标** 持续度量记忆系统真实价值，拒绝「只看存了多少条」的虚荣指标：
  1. **召回命中率**（评测集 Top-5 命中率与真实对话二次追问率）；
  2. **写前误拒率**（`secrets`/`check` 误拦合法业务文本的比例）；
  3. **热层 Token 水位**（各 Space `hot_index` 占 `hot_token_cap` 分布与超限截断频次）；
  4. **Prompt Cache 命中率**（多轮对话 `cache_read_tokens` 占比，验证冻结开场与 `<warm_patch>` 实效）；
  5. **Dream 提案采纳率**（团队审批勾选率与个人 Space `undo` 撤销率）。
- **可解释性闭环**：每条依赖记忆生成的 AI 回复在可折叠面板中清晰回答「**本次参考了哪几条记忆**」，让用户一眼识别并秒级纠偏错误记忆。

---

## 第三部分：推进前必过 5 条红线核对清单

所有 P2 任务（M1–M8）与长期演进（E1–E7）在方案评审与合入前，必须逐条通过以下 5 条宪法核对（对应 [ADR-0002](adr/0002-unified-workspace-and-plugin-constitution.md) 与 [ADR-0006](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md)）：

- [x] **红线 1 · PG17 唯一单真源**：严禁以本地 Markdown 文件替代 PG17 真源，严禁引入 SQLite 或外部双主数据库；Obsidian/Git 仅作无损投影，写回必走 `MemoryHub` CAS。
- [x] **红线 2 · 内核零向量与零跨模块互引**：严禁在 `fdbase-core`/`fdbase-ext` 内核写死 Embedding 模型或向量库（必须走 `memory` 插件槽）；`core.memory_dreamer` 等新插件严禁直接依赖其他 `fdbase-mod-*`（`no-cross-mod-dep`）。
- [x] **红线 3 · 团队合规与双向防复活不可绕过**：团队共享 Space 严禁绕过批量 HITL 审批、`fdb://` 溯源与不可篡改审计；任何自动整理必须尊重 `author_kind = 'user'` 保护、双向墓碑与 `1/4` 删除熔断。
- [x] **红线 4 · 租户/空间严格隔离**：默认以 `(org_id, space_id)` 硬隔离；个人跨 Space 偏好严格 `opt-in` 且仅限工作习惯/风格，严禁穿透业务或客户事实。
- [x] **红线 5 · 零污染宿主机与零击穿缓存**：本机 Harness 隔离与迁移导入严禁修改用户全局 CLI 配置或项目仓库文件；非必要元信息更新（如访问计数）严禁递增 `memory_rev` 破坏 Session 级 Prompt Cache 冻结。
