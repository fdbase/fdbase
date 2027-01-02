---
description: ADR-0012 两字主导航收口与统一企业级「沟通」中枢（P0–P3）小切片实施手册；排期派工、执行 PG17 顺延迁移、实现联系人×话题双核、无文字标签视觉区隔、邮件去噪对话化或验收交付前必读。
---

# FDBase 统一「沟通」中枢小切片实施手册（`docs/COMMUNICATION_HUB_TASKS.md` · L2）

> **关联架构**：[ADR-0012 两字极简主导航与统一企业级「沟通」中枢](adr/0012-unified-communication-hub-and-two-char-nav.md) · [DECISIONS.md #28](DECISIONS.md) · [ADR-0002 插件宪法](adr/0002-unified-workspace-and-plugin-constitution.md) · [ADR-0008 父子插件模型](adr/0008-unified-agent-hub-and-parent-child-plugins.md)
> **工程与视觉规范**：[server/crates/AGENTS.md](../server/crates/AGENTS.md) · [plugins/AGENTS.md](../plugins/AGENTS.md) · [apps/NSH/AGENTS.md](../apps/NSH/AGENTS.md) · [apps/web/AGENTS.md](../apps/web/AGENTS.md) · [apps/ios/AGENTS.md](../apps/ios/AGENTS.md) · [visual-language.md](design/visual-language.md) · [notification-dots.md](design/notification-dots.md)

---

## 一、全局红线与切片总览矩阵（P0–P3）

所有切片必须严守以下工程与审美红线：
1. **视觉零文字标签红线**：列表与气泡严禁出现 `[AI]`、`[外部]`、`[微信]` 等直白文字 Tag；严格遵守 [visual-language.md](design/visual-language.md)（零渐变、零染色背景强调、Fill OR border never both、`dashed outline` 专用于仅内部可见的旁白/内部子话题、80/15/5 字重宪章与三态单圆点）。
2. **微核与开源边界红线**：严守 `no-cross-mod-dep`、PG17 单库（零 SQLite/Redis）、`rustls` + `ring`（零 `aws-lc-rs`）、零 Copyleft 传染依赖、生产 Rust 零 `.unwrap()`/`.expect()`；微信/飞书等闭源第三方同步器严禁硬编码入主仓内核，一律走 `ChannelAdapter` 插件/MCP 或私有 `fdbase-fitouts`。
3. **切片与兼容红线**：单切片有效改动 `<= 1,500` 行，在独立 Worktree（`make wt-add`）开发并经 `make wt-land` 串行合干；数据库迁移严格 Expand-only（实施时顺延取最新迁移号，避免与 `0049` 及日历待落迁移撞号）；保留全部旧 API、路由 key 与命令面板检索词兼容。

| 切片 | 目标摘要 | 依赖前置 | 预估工期 | 核心 `owned_paths` | 状态 |
| :---: | :--- | :---: | :---: | :--- | :---: |
| **P0** | 全端一级导航两字收口（`主页 / 沟通 / 插件 / 知识 / 记忆 / 日历 / 会议`）+ 命令面板/i18n/单测同步 | 无 | 0.5–1 天 | `apps/NSH/src/lib/i18n/locales/zh-CN.ts`、`apps/NSH/src/shell/{Sidebar.tsx,commandPaletteNav.ts,shell.test.tsx}`、`apps/web/src/shell/{NavPrimaryItems.tsx,SplitCard.tsx,CommandPalette.tsx}`、`apps/ios/Sources/FDBAppShell/` | 已完成（`5287885f`） |
| **P1a** | PG17 顺延迁移（`0051_unified_communication_hub.sql`：`comm_identities` / `comm_channel_bindings` / `conversation_participants` + `conversations`/`messages` 扩展）+ 同实例原生单聊/群聊/`#话题`/Thread/可见性 API | 无 | 3–4 天 | `server/migrations/0051_unified_communication_hub.sql`、`server/crates/fdbase-proto/src/dto/`、`server/crates/fdbase-mod-chat/`、`server/crates/fdbase-server/`、`docs/openapi.json` | 已完成（`a97d07e3`） |
| **P1b** | NSH / Web「沟通」二级菜单（消息 / 话题 / 联系人）+ 微信式列表与自由置顶 AI 联系人 + 无文字标签隐性视觉规范 + Thread 右侧抽屉 | P0 + P1a | 3–4 天 | `apps/NSH/src/views/agent/`、`apps/NSH/src/shell/Sidebar.tsx`、`apps/web/src/shell/SplitCard.tsx`、`apps/web/src/views/chat/`、`docs/design/visual-language.md` | 已完成（NSH `096200cc`+`98731044` / Web `a2200612`） |
| **P2** | 纯协议 `ChannelAdapter` 插件窄腰（`fdbase-comm-sync`）+ 邮件 RFC 5322/MIME 去噪对话化解析核 + Webhook 适配器参考样板 + 联系人多渠道身份合并 + 内外发送护栏（`dashed outline`） | P1a + P1b | 4–5 天 | `server/crates/fdbase-comm-sync/`、`server/crates/fdbase-mod-chat/`、`server/crates/fdbase-server/`、`plugins/templates/channel-webhook-adapter/`、NSH/Web 输入框与联系人名片 | 已完成（`595db65d` / `dd0bacd6`） |
| **P3** | 联系人 × AI 千人千面结合（`<warm_patch>`）+ 转发给 AI + 外部消息上发起仅内部讨论 Thread AI 拟稿 + 插件 Agent 自动入通讯录（`sync-agents`） | P1b + P2 | 3–4 天 | `server/crates/fdbase-mod-chat/`、`server/crates/fdbase-server/`（L1 协调器）、`docs/openapi.json`、`packages/api-client/src/generated/` | 已完成（`dd0bacd6`） |

---

## 二、共享数据契约：PG17 `005X_unified_communication_hub.sql` DDL 草案

> 实施时顺延分配连续迁移编号（当前最新已落盘为 `0049_connect_devices_and_identity.sql`），严格 Expand-only、幂等，零跨模块外键，兼容现有 `conversations` 与 `messages` 全量历史数据。

```sql
-- 005X_unified_communication_hub.sql
-- Unified Communication Hub (ADR-0012):
--   1. Unified identities (internal member / external contact / AI agent)
--   2. Multi-channel bindings mounted under each contact
--   3. Unified participant table for direct, group, and #topic spaces
--   4. Expand-only thread, protocol, visibility, and pin/fold fields on conversations & messages

CREATE TABLE IF NOT EXISTS comm_identities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('internal', 'external', 'agent')),
    display_name TEXT NOT NULL,
    avatar_url TEXT,
    bio TEXT NOT NULL DEFAULT '',
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    bot_id UUID,
    plugin_id TEXT,
    ai_profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_comm_identities_space_kind
    ON comm_identities (org_id, space_id, kind);
CREATE UNIQUE INDEX IF NOT EXISTS idx_comm_identities_space_user
    ON comm_identities (space_id, user_id)
    WHERE user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS comm_channel_bindings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    identity_id UUID NOT NULL REFERENCES comm_identities(id) ON DELETE CASCADE,
    protocol TEXT NOT NULL CHECK (protocol IN ('native', 'email', 'plugin_channel')),
    adapter_id TEXT NOT NULL DEFAULT 'native',
    external_handle TEXT NOT NULL,
    display_label TEXT NOT NULL DEFAULT '',
    is_primary BOOLEAN NOT NULL DEFAULT FALSE,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_comm_channel_bindings_unique_handle
    ON comm_channel_bindings (space_id, adapter_id, external_handle);
CREATE INDEX IF NOT EXISTS idx_comm_channel_bindings_identity
    ON comm_channel_bindings (identity_id);

ALTER TABLE conversations
    ADD COLUMN IF NOT EXISTS space_kind TEXT NOT NULL DEFAULT 'direct'
        CHECK (space_kind IN ('direct', 'group', 'topic')),
    ADD COLUMN IF NOT EXISTS topic_slug TEXT,
    ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS muted_folded BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_space_topic_slug
    ON conversations (space_id, topic_slug)
    WHERE space_kind = 'topic' AND topic_slug IS NOT NULL;

CREATE TABLE IF NOT EXISTS conversation_participants (
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    identity_id UUID NOT NULL REFERENCES comm_identities(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    member_role TEXT NOT NULL DEFAULT 'member'
        CHECK (member_role IN ('owner', 'admin', 'member', 'agent')),
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_read_at TIMESTAMPTZ,
    PRIMARY KEY (conversation_id, identity_id)
);

CREATE INDEX IF NOT EXISTS idx_conv_participants_identity
    ON conversation_participants (space_id, identity_id);

ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS sender_identity_id UUID REFERENCES comm_identities(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS thread_root_id UUID REFERENCES messages(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS protocol TEXT NOT NULL DEFAULT 'native',
    ADD COLUMN IF NOT EXISTS adapter_id TEXT NOT NULL DEFAULT 'native',
    ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public'
        CHECK (visibility IN ('public', 'internal_only')),
    ADD COLUMN IF NOT EXISTS external_message_id TEXT;

CREATE INDEX IF NOT EXISTS idx_messages_thread_root
    ON messages (conversation_id, thread_root_id, created_at ASC)
    WHERE thread_root_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_external_dedup
    ON messages (space_id, adapter_id, external_message_id)
    WHERE external_message_id IS NOT NULL;
```

---

## 三、分切片核心交付与 DoD 验收清单

### P0：全端一级导航两字对齐（独立快切，可最先合干）

- **改动点**：
  - NSH：`apps/NSH/src/lib/i18n/locales/zh-CN.ts`（`nav.agent: "沟通"`、`nav.plugins: "插件"`、`nav.workspace: "知识"`；保留搜索别名与命令面板兼容词）、`apps/NSH/src/shell/commandPaletteNav.ts`、更新 `shell.test.tsx` / `i18n.test.tsx` / `pluginsStore.test.tsx` 断言；
  - Web：`apps/web/src/shell/NavPrimaryItems.tsx`、`SplitCard.tsx`、`CommandPalette.tsx` 与对应测试对齐两字主导航；
  - iOS：`apps/ios/Sources/FDBAppShell/` 主 Tab/侧栏标签对齐两字，保留历史检索关键词。
- **DoD**：`make smart-fast` 全绿；NSH / Web / iOS 三端一级主导航均严格呈现两字 `主页 / 沟通 / 插件 / 知识 / 记忆 / 日历 / 会议`，原命令面板输入“对话 / 插件市场 / 知识库”仍可命中。

### P1a：统一沟通数据模型与企业内部原生通信内核

- **API 增量（遵循 `/api/v1/spaces/{space_id}/...` 与 OpenAPI 自动导出）**：
  - `GET/POST/PATCH /comm/identities`（查询/创建/合并联系人，挂载/解绑 `channel_bindings`，配置 `ai_profile_json`）；
  - `POST /conversations/{id}/participants` & `DELETE /conversations/{id}/participants/{identity_id}`（拉同事、外部联系人或 AI 助手入群/入 `#话题`）；
  - `PATCH /conversations/{id}` 扩展 `pinned`、`muted_folded`、`space_kind`、`topic_slug`；
  - `GET/POST /conversations/{id}/threads/{root_message_id}`（楼中楼子话题，显式校验 `visibility`: `public | internal_only`）；
  - 实时事件流支持同实例多用户原生消息推送与已读水位同步。
- **DoD**：`cargo test` 覆盖 1v1 原生聊天、群聊、`#话题`、Thread 可见性隔离（外部不可读 `internal_only`）与 `Ceiling` 权限压低；`make openapi` 无漂移。

### P1b：「沟通」二级结构、微信式交互与隐性视觉规范

- **界面交付**：
  - 在一级菜单「沟通」右侧落地二级导航（`消息 / 话题 / 联系人`），并协调主侧栏展开/收窄策略确保宽敞三栏；
  - 「消息」列表支持用户自由右键置顶/取消置顶（AI 默认开箱置顶但不锁死）、折叠低频会话与群聊九宫格头像；
  - 全量落实 **无文字标签隐性暗示**：圆角矩形（真人）vs 纯圆形微呼吸（AI）、极简 `#`（话题）、10–12px `--tertiary` 单色渠道符号、`1px dashed --outline` 内部旁白/内部子话题；
  - 右侧按需滑出 Thread 子话题抽屉与联系人全息名片（支持渠道绑定与身份合并）。
- **DoD**：零 `[AI]`/`[外部]`/`[微信]` 列表文字标签；通过 `tools/typography-lint.mjs`、`make lint-repo` 与 NSH/Web 行为回归测试；人工视觉走查 Light/Dark 双主题符合 `visual-language.md`。

### P2：可插拔 `ChannelAdapter` 窄腰与邮件去噪对话化内核

- **协议与解析交付**：
  - 定义零第三方厂商绑定的 `ChannelAdapter` 契约（入站标准化 `InboundMessage` 幂等落库、出站 `OutboundDispatch` 经 `netsec` 防 SSRF 与 `SecretStore` 凭据注入、强制绑定低信任 `source_ceiling`）；
  - 落地纯 Rust 邮件去噪解析器（剥离历史引用链/签名档/免责声明、提取轻标题与附件卡片、CC 自动聚多人会话、长 HTML 摘要化），补齐黄金测试样本；
  - 在 `plugins/` 提供最小声明式/Webhook 通道适配器参考样板，确保微信/飞书同步可由外部插件零侵入接入。
- **DoD**：真实多轮转发/带签名/带 CC/带附件邮件 100% 清洗为干净气泡流；`cargo tree -i aws-lc-rs` 为空；外部入站消息无法绕过 `Ceiling` 触发高权工具。

### P3：联系人 × AI 深度融合与 7 大模块闭环

- **能力交付**：
  - 联系人名片支持绑定专属 AI 上下文与 `MemoryHub` 偏好；支持「转发消息给 AI 联系人」、群/话题内 `@AI` 静默待命响应；
  - 在外部同步消息上发起「仅内部讨论 Thread」时支持拉同事 + `@AI` 拟稿并一键回填发送栏；
  - 「插件」启用新 Agent 时自动同步注册为 `kind = 'agent'` 联系人，停用时静默归档不删历史聊天；
  - 落地未读长消息一键摘要、输入框原地润色与右键消息一键沉淀至「知识 / 记忆 / 日历」。
- **DoD**：端到端测试验证“外部入站消息 → 内部 Thread `@AI` 查知识拟稿（`internal_only` 不外泄）→ 人工确认外发 → 沉淀至知识/日历”全链路闭环；`make fast` 全绿。
