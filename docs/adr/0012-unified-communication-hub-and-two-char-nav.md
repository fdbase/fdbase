---
description: 全端一级主导航两字收敛（主页/沟通/插件/知识/记忆/日历/会议）、统一沟通模块双核正交心智（联系人×话题）、AI 众生平等特殊联系人融合、无文字标签隐性视觉区隔规范与可插拔全渠道 ChannelAdapter 架构边界；改造导航文案、聊天/通讯录/话题模型或外部消息同步前必读。
---

# ADR-0012：两字极简主导航与统一企业级「沟通」中枢心智架构

- **状态**：Accepted (2027-01-02)
- **演进 / 细化**：[DECISIONS.md](../DECISIONS.md)（`#5`、`#12`、`#13`、`#21`、`#23`、`#28`）· [ADR-0002 插件宪法](0002-unified-workspace-and-plugin-constitution.md) · [ADR-0006 记忆分层](0006-memory-hub-tiered-architecture-and-harness-isolation.md) · [ADR-0008 统一 AI 中枢](0008-unified-agent-hub-and-parent-child-plugins.md) · [ADR-0011 开放标准同步边界](0011-multi-source-calendar-sync-and-open-standards.md)
- **实施手册**：[COMMUNICATION_HUB_TASKS.md](../COMMUNICATION_HUB_TASKS.md)（P0–P3 小切片派工、PG17 顺延迁移草案与三端 DoD 验收）
- **适用范围**：`server/crates/fdbase-proto/`、`server/crates/fdbase-core/`、`server/crates/fdbase-mod-chat/`、`server/crates/fdbase-mod-bots/`、`server/crates/fdbase-server/`、`server/migrations/`、`apps/NSH/`、`apps/web/`、`apps/ios/`、`plugins/`

---

## 1. 背景与核心问题

在 [ADR-0008](0008-unified-agent-hub-and-parent-child-plugins.md) 完成 `core.chat` / `core.bots` / `core.workflows` 向统一父插件收敛后，现行多端主导航与对话工作台仍存在四项产品与架构张力：

1. **主导航字数失衡且语义偏窄**：左侧 7 个一级入口中（`主页 / 对话 / 插件市场 / 知识库 / 记忆 / 日历 / 会议`），「插件市场」（4 字）与「知识库」（3 字）打破视觉节律；「对话」语义过窄，带有早期问答工具感，无法自然承载企业内部沟通与全渠道消息存档。
2. **割裂了“人与人”和“人与 AI”的真实企业协作**：FDBase 面向本地优先与企业级内部部署。团队在同实例下天然存在同事单聊、项目群聊、Slack 式按「话题」协作，以及将外部微信、飞书、邮件同步归档到自有底座供检索与 AI 消费的刚需——若强行将「AI 对话」与「人际/多渠道沟通」拆成两个平行模块，会再次制造入口割裂与上下文孤岛。
3. **AI 特权区带来心智例外**：强制把 AI 焊死为独立高权交互区，会让用户学习两套不同的列表规则；相反，若将 AI 视为「联系人」中的原生一员（类微信「小微 / 文件传输助手」），交互上众生平等、可自由置顶或取消置顶，能力上依然掌握全站跨模块调度权，用户心智反而彻底统一。
4. **多渠道 UI 易退化为“标签噪音”与“孤岛视图”**：将邮件与 IM 拆成不同视图、或在列表上贴满 `[AI]`、`[外部]`、`[微信]` 等直白文字 Tag，会直接破坏 [visual-language.md](../design/visual-language.md) 确立的克制静谧美学。

---

## 2. 顶层决策

### 2.1 全端一级主导航严格收敛为两字（7 大高内聚业务域）

全端（NSH / Web / iOS）简体中文一级导航统一锁定为 **7 个严格两字名词**，按高内聚业务域严守边界、互不杂糅：

| 路由 / 能力域 | 原文案 | 新文案（两字） | 领域定位 |
| :--- | :--- | :---: | :--- |
| `home` | 主页 | **主页** | 可编排 Bento 桌面与全局概览 |
| `agent` (`core.chat` / `core.agent`) | 对话 | **沟通** | 统一沟通中枢：AI 联系人、内部原生单聊/群聊/话题、全渠道消息归一与联系人名片 |
| `plugins` | 插件市场 | **插件** | Core/社区插件、主题包、通道适配器与 Agent 扩展管理 |
| `workspace` (`core.workspace`) | 知识库 | **知识** | 统一文档树、多维表与基础文件静态资产 |
| `memory` | 记忆 | **记忆** | 热冷分层动态认知、用户与联系人长期偏好 |
| `calendar` | 日历 | **日历** | 多源聚合日程、时间引擎与排期 |
| `meetings` | 会议 | **会议** | 录音转写、说话人识别与结构化纪要 |

> **兼容约定**：保留既有英文路由 key（`agent` / `workspace` / `plugins`）、插件 ID（`core.chat` / `core.agent` 别名）与命令面板历史检索词（仍可用“对话 / 插件市场 / 知识库”搜到），零破坏现有配置与深链。

### 2.2 「沟通」模块双核正交心智：联系人 × 话题

点击左侧一级主菜单 **「沟通」** 后，在其右侧呈现微信桌面端式三栏二级结构：**48px 微信式左侧细竖条（上：消息/联系人/话题；下：待处理/工作流）+ 272px 纯净 64px 双行列表 + 居中联系人全息名片**，以“人”和“事”两条正交主轴组织全部沟通信息：

```mermaid
flowchart LR
    M["一级菜单：沟通"] --> Sub["48px 微信式左侧细竖条（上：消息/联系人/话题；下：待处理/工作流）"]
    Sub --> Feed["消息（272px 纯净 64px 双行列表 · 统一活跃时间线）"]
    Sub --> Contact["联系人（按“人”组织 · 居中联系人全息名片）"]
    Sub --> Topic["话题（按“事”组织）"]

    Contact --> Native["内部同事（同实例原生通信）"]
    Contact --> External["外部联系人（挂载微信/飞书/邮件渠道）"]
    Contact --> Agent["AI 助手（特殊联系人 · 自由置顶/拉群/转发）"]

    Topic --> Channel["# 频道 / 项目专题"]
    Topic --> Thread["楼中楼子话题（Thread）"]

    Feed --> Timeline["全渠道归一 · 一来一回气泡流"]
```

1. **以“人”为轴 —「联系人」（核心资产）**：
   - 统一收敛 `内部同事`、`外部联系人` 与 `AI 助手` 三类身份（`Identity`）；
   - **渠道退居属性**：微信、飞书、邮件、企业原生不再作为割裂的一级页面或独立抽屉，而是挂载在联系人名下的通信通道（`ChannelBinding`），同一个人跨渠道的往来按时间顺序无缝汇入同一条对话流；
   - **联系人 × AI 结合**：支持为单个联系人或群聊关联专属 AI 上下文与 `MemoryHub` 记忆偏好（千人千面），外部消息支持在其上发起**仅内部可见的子话题（Thread）**，拉入同事与 `@AI` 查「知识」拟稿，定稿后再经对应外部渠道发出。
2. **以“事”为轴 —「话题」（Slack 心智补位）**：
   - 承接项目、部门、专项讨论（`#话题`），并支持针对任意消息（含外部同步邮件与微信记录）在右侧滑出 **楼中楼 Thread**，主对话流永远简洁不刷屏。
3. **统一时间线 — 邮件对话化（零分视图）**：
   - 拒绝把邮件孤立在传统收发件箱视图中。协议解析层自动剥离历史引用链、冗长签名档与免责声明，将邮件主题转化为气泡顶部极轻标题、附件转为文件卡片、长 HTML 折叠为摘要卡（点击侧滑读全文）、多人抄送（CC）自动映射为多人会话；系统账单与低频订阅邮件沿用微信心智自动收进「折叠的沟通」。

### 2.3 与 ADR-0008 的演进与共存关系

本 ADR **并非推翻 [ADR-0008](0008-unified-agent-hub-and-parent-child-plugins.md)**，而是在其微核父子插件底座之上完成前端心智与沟通领域模型升级：

- **完全保留**：两层父子插件模型（`parent_id` / `effective_enabled`）、Prompt Prefix Cache 冻结、Router-Worker 同构子对话、跨信任域 `Ceiling` 权限天花板、以及 [ADR-0008 §5](0008-unified-agent-hub-and-parent-child-plugins.md) 的「没事就安静 / 单圆点三态 / 答完坍缩 / 输入框单芯片 / 服务端算状态」。
- **演进升级**：
  1. 原「对话」主入口升维为 **「沟通」**，并补齐同实例企业内部原生单聊、群聊与 `#话题` 通信能力（与此前淘汰的“重型多 Bot 群聊模拟器”截然不同——这是面向真实同事协作与“人 + AI 共处一室”的生产级通信）；
  2. 原强制焊死的“置顶总管特权区”演进为 **“AI 即特殊联系人（默认开箱置顶、用户可自由取消置顶）”**：能力内核仍由 Super Agent / ZeroClaw 驱动并支持跨模块调用，交互上与其他联系人 100% 一致（可单聊、可拉群/入话题、可直接转发聊天记录给它处理）；
  3. 启用「插件」中的任意 Agent 扩展时，自动注册为通讯录中的一位新 AI 联系人，无需额外入口。

---

## 3. 众生平等的隐性视觉区隔规范（严格对齐 `visual-language.md`）

严格遵守 [visual-language.md](../design/visual-language.md) 五铁律（**One ink, three strengths · Fill OR border, never both · 严禁渐变 · 严禁彩色底色背景强调 · 严禁每行堆状态点**）与 [notification-dots.md](../design/notification-dots.md)，**彻底禁止在会话列表与气泡上贴 `[AI]`、`[外部]`、`[微信]` 等直白文字标签**，统一采用以下克制隐喻：

| 区分语义 | 隐性视觉语言（零文字 Tag） | 合规校验点 |
| :--- | :--- | :--- |
| **真人 vs AI 助手** | **头像几何形态**：真人采用圆角矩形头像（`radius-sm`）；AI 助手采用纯圆形几何头像（`9999px`），仅在思考/流式生成时以极轻单色呼吸态示意，静止时与普通头像完全一致，无“离线”灰态。 | 零渐变、零彩色光晕、零文字 `[AI]` 徽标 |
| **单聊 vs 群聊 vs 话题** | **图形语义**：单聊为单头像；群聊为九宫格拼图头像；话题为 `--field` 灰阶圆角底上的极简单色 `#` 符号。 | 遵守 90/9/1 灰阶，零高饱和马卡龙色块 |
| **消息来源渠道** | **极淡单色微标 + 原生留白**：企业同实例原生消息完全留白；外部同步消息仅在气泡元数据行（时间戳旁）展示 10–12px `--tertiary` 单色线框小图标（hover 展示来源提示）。 | 严禁彩色胶囊标签；信息密度 ≤ 3 层 |
| **内部讨论 / 旁白 vs 对外发送** | **复用官方 `dashed outline` 语义**：发送至外部渠道时，输入框保持标准实线 `1px --outline`，发送按钮内嵌对应渠道极简符号；切换至「仅内部可见（旁白/内部子话题）」时，输入框与内部旁白气泡采用 `visual-language.md` 钦定的 **`1px dashed --outline` 虚线描边**。 | 严禁暖黄/彩色染色底板，无声守住防误发红线 |
| **主菜单与二级栏宽度协调** | NSH 复用 [Sidebar.tsx](../../apps/NSH/src/shell/Sidebar.tsx) 既有 `176px`（expanded）/ `72px`（rail）自适应能力；宽屏下稳守三栏视觉呼吸感，窄屏自动收敛主栏为 rail 态，杜绝四栏挤压。 | 复用现有 `chromeInsets`，零新造杂乱断点 |

---

## 4. 开源主仓边界与可插拔全渠道架构（对齐 `DECISIONS #13` & `ADR-0011`）

严守 [ADR-0002](0002-unified-workspace-and-plugin-constitution.md) 与 [DECISIONS.md #13](../DECISIONS.md) 的开源主仓红线，将沟通能力清晰切分为 **开放内核** 与 **外部可插拔适配器**：

1. **官方开源主仓内核（`server/`，零第三方厂商绑定）**：
   - 统一身份与渠道绑定模型（`comm_identities`、`comm_channel_bindings`）；
   - 同实例企业内部原生单聊、群聊、`#话题`、楼中楼 `Thread`、可见性隔离（`public` vs `internal_only`）与实时 SSE/WS 广播；
   - 纯 Rust 无第三方依赖（或商业友好 MIT/Apache-2.0 依赖，严禁 GPL/AGPL/LGPL 与 SQLite/Redis/`aws-lc-rs`）的 **邮件去噪对话化解析器**（RFC 5322/MIME 清洗与线程归并）及标准开放协议 `ChannelAdapter` Trait（如标准 IMAP/SMTP 或通用入站/出站 Webhook 窄腰）；
   - 跨信任域 `Ceiling` 权限天花板：所有外部渠道入站消息强制携带低信任 `source_ceiling`，严禁外部消息借内部高权 AI 联系人静默提权，HITL 审批遵循单写者终态审计。
2. **第三方闭源 SaaS 渠道（微信 / 飞书 / 企微等，严禁硬编码入内核）**：
   - 统一通过 `ChannelAdapter` 窄腰协议、`fdbase-ext`（MCP / Sidecar / 外部插件）或私有商业仓 `fdbase-fitouts` 以可插拔插件形态接入；
   - 外部同步凭据统一托管于 `fdbase-platform` `SecretStore`（Vault），经 `netsec` 防 SSRF 守门，任何外部出站发送支持按渠道/联系人配置人审确认或授权档位。

---

## 5. 最小增量数据演进原则（PG17 SSOT）

坚持 Expand-only 零破坏演进，在现有 [0004_chat_core.sql](../../server/migrations/0004_chat_core.sql) 与 [0048_agent_hub_conversations.sql](../../server/migrations/0048_agent_hub_conversations.sql) 之上增量扩展（具体 DDL 草案见 [COMMUNICATION_HUB_TASKS.md §二](../COMMUNICATION_HUB_TASKS.md)）：

- 新增 `comm_identities`（`internal | external | agent`，可选关联 `user_id` / `bot_id` / `plugin_id` 与专属 `ai_profile_json`）与 `comm_channel_bindings`（`native | email | plugin_channel`，支持同一联系人挂载多通道句柄）；
- 新增 `conversation_participants`（统一承载 1v1、群聊与 `#话题` 的多成员关系，人、外部联系人与 AI 助手同构入表）；
- 扩展 `conversations`（新增 `space_kind`: `direct | group | topic`、`pinned`、`muted_folded`、`topic_slug`）与 `messages`（新增 `sender_identity_id`、`thread_root_id`、`protocol`、`visibility`: `public | internal_only`、`external_message_id` 幂等去重键）；
- 严守 `no-cross-mod-dep`：与 `core.workspace` / `core.calendar` / `core.meetings` / `MemoryHub` 的一键沉淀与跨模块引用，统一通过 L1 `fdbase-server` 协调器与规范 `fdb://` URI 完成。
