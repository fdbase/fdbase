---
description: ADR-0013 VSCode 级规范化插件体系（Manifest v3、依赖图、contributes/when、Host APIs、全端统一 ToneIR v2）与 fdbase.grill 标杆融合插件（P0–P3b）小切片实施手册；排期派工、执行 PG17 顺延迁移或验收交付前必读。
---

# FDBase 插件平台 v3 与 Grill 标杆融合小切片实施手册（`docs/PLUGIN_PLATFORM_V3_TASKS.md` · L2）

> **关联架构**：[ADR-0013 VSCode 级规范化插件体系与动态问询标杆融合](adr/0013-vscode-grade-plugin-platform-and-grill-extension.md) · [DECISIONS.md #29](DECISIONS.md) · [ADR-0002 插件宪法](adr/0002-unified-workspace-and-plugin-constitution.md) · [ADR-0008 父子插件模型](adr/0008-unified-agent-hub-and-parent-child-plugins.md) · [ADR-0012 统一沟通与两字主导航](adr/0012-unified-communication-hub-and-two-char-nav.md)
> **工程与视觉规范**：[server/crates/AGENTS.md](../server/crates/AGENTS.md) · [plugins/AGENTS.md](../plugins/AGENTS.md) · [apps/NSH/AGENTS.md](../apps/NSH/AGENTS.md) · [apps/web/AGENTS.md](../apps/web/AGENTS.md) · [apps/ios/AGENTS.md](../apps/ios/AGENTS.md) · [visual-language.md](design/visual-language.md)

---

## 一、全局红线与切片总览矩阵（P0–P3b）

所有切片必须严守以下工程红线：
1. **单源与兼容红线**：`fdbase-ext-schema` 为清单类型唯一 SSOT（零双份手抄）；解析器无损兼容既有 `fdbase.ext/v2` 清单与全部核心插件/主题包/语言包。
2. **安全与单引擎红线**：PG17 唯一数据引擎（零 SQLite / Redis，`no-sqlite-dep`）；生产 Rust 零 `.unwrap()`/`.expect()`；所有插件写资产必经 L1 HITL；HTML 自由画布强制 `<iframe sandbox="allow-scripts">` 且严禁 `allow-same-origin`。
3. **切片与导航红线**：单切片有效改动 `<= 1,500` 行，在独立 Worktree（`make wt-add`）开发并经 `make wt-land` 串行合干；PG17 迁移严格 Expand-only 并顺延取最新迁移号（当前最新 `0051`）；外部插件不得新增一级主导航项。

| 切片 | 目标摘要 | 前置依赖 | 预估工期 | 核心 `owned_paths` | 状态 |
| :---: | :--- | :---: | :---: | :--- | :---: |
| **P0** | 清债合龙：抽离 `fdbase-ext-schema` 根治 Server/SDK 漂移 + 接通 `ext.*` 启停与 `package.rs`/`registry.rs` 真装卸/真热重载 + 统一三端槽位字典 | 无 | 3–4 天 | `server/crates/fdbase-ext-schema/`、`server/crates/fdbase-{ext,core,server}/`、`plugins/crates/fdbase-plugin-sdk/`、`tools/repo-lint.mjs`、`docs/openapi.json` | 待启动 |
| **P1a** | VSCode 编排核（Manifest v3）：`depends_on`/`optional_depends_on`/`extension_pack`/`engines` DAG 解析与连带启停保护 + `contributes` + `when` 条件求值器 + `activation_events` 懒激活 | P0 | 4–5 天 | `server/migrations/005X_plugin_platform_v3.sql`、`server/crates/fdbase-ext-schema/`、`server/crates/fdbase-{ext,core,server}/`、`apps/{NSH,web}/src/` 插件管理页 | 待启动 |
| **P1b** | 标准化 Host APIs：`host.llm`（复用 Gateway+Cache）、`host.storage`（`plugin_kv` + `AppSchema` 只读 SQL 沙箱）、`host.secrets`（Vault 注入）、`host.locks`（PG17 租约）与 SDK Wire 补齐 | P0 + P1a | 4–5 天 | `server/crates/fdbase-{ext,core,platform,server}/`、`plugins/crates/fdbase-plugin-sdk/` | 待启动 |
| **P2a** | 全端统一 G1 `ToneIR v2`（以 iOS `ToneIR` 为母本，补 `InquiryBlocks` 追问原语与 `emit`/HITL 闭环，取代 Web 扁平卡与 NSH 占位壳）+ 独立 `packages/ui-bridge` 支持真实 `.fdbpkg` G2 画布 | P1a | 5–6 天 | `packages/ui-bridge/`、`apps/web/src/plugins/`、`apps/NSH/src/ui/`、`apps/ios/Sources/ToneIR/`、`docs/design/` | 待启动 |
| **P2b** | 落地 `host.public_routes` 匿名公网代理桥（Space 归属映射、代理可信 IP 单向 SHA-256 滑窗限流、预检保护、受访者错误分级脱敏）+ 端到端安全压测 | P1a + P1b | 3–4 天 | `server/crates/fdbase-{ext,platform,server}/`、`server/crates/fdbase-server/tests/` | 待启动 |
| **P3a** | `fdbase.grill` 快速闭环版（`driver: mcp` + `contributes`/`when`）：接入现有外部 GrillForm 实例，在 NSH/Web/iOS 跑通「文档发起问询 → 外部 `/s/:slug` 匿名收集 → 回流 Page/Table/Memory」 | P1a + P2a | 2–3 天 | 外部插件仓 `fdbase-plugin-grill`（或 `plugins/examples/` 轻量清单样板）、`docs/` | 待启动 |
| **P3b** | `fdbase.grill` 原生标杆版（Manifest v3 完整压测）：基于 `host.llm` + `host.storage` + `host.locks` + `host.public_routes` + `ToneIR v2` 落地 6 大探询范式、分支树、Steering、只读 SQL 沙箱与自由画布 | P1b + P2a + P2b | 5–6 天 | 外部独立插件仓 `fdbase-plugin-grill` + FDBase 全链路回归验证套件 | 待启动 |

---

## 二、共享数据契约：PG17 `005X_plugin_platform_v3.sql` DDL 草案

> 实施时顺延分配连续迁移编号（当前最新已落盘为 `0051_unified_communication_hub.sql`），严格 Expand-only、幂等、零 SQLite/Redis，兼容现有 `plugin_states` 全量历史记录。

```sql
-- 005X_plugin_platform_v3.sql
-- VSCode-grade Plugin Platform (ADR-0013):
--   1. Installed external plugin registry & verified artifact metadata
--   2. Scoped plugin KV storage (PgIsolationMode::ModuleNamespace)
--   3. Vault secret bindings for Manifest vault_secrets declarations
--   4. Lightweight PG17 CAS lease locks (host.locks)
--   5. Public anonymous route bindings & hashed-IP sliding window rate limits (host.public_routes)

CREATE TABLE IF NOT EXISTS installed_extensions (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    version TEXT NOT NULL,
    manifest_schema_version TEXT NOT NULL DEFAULT 'fdbase.ext/v3',
    manifest_json JSONB NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('registry', 'package', 'local_dev', 'mcp')),
    package_sha256 TEXT,
    signature_key_id TEXT,
    install_path TEXT,
    installed_by UUID REFERENCES users(id) ON DELETE SET NULL,
    installed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS plugin_kv_entries (
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    entry_key TEXT NOT NULL,
    value_json JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, space_id, plugin_id, entry_key)
);

CREATE TABLE IF NOT EXISTS plugin_secret_bindings (
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID REFERENCES spaces(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    secret_key TEXT NOT NULL,
    vault_secret_id UUID NOT NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_plugin_secret_bindings_org_scope
    ON plugin_secret_bindings (org_id, plugin_id, secret_key)
    WHERE space_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_plugin_secret_bindings_space_scope
    ON plugin_secret_bindings (org_id, space_id, plugin_id, secret_key)
    WHERE space_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS plugin_locks (
    lock_key TEXT PRIMARY KEY,
    plugin_id TEXT NOT NULL,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    owner_token TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_plugin_locks_expires_at
    ON plugin_locks (expires_at);

CREATE TABLE IF NOT EXISTS plugin_public_route_bindings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    plugin_id TEXT NOT NULL,
    route_prefix TEXT NOT NULL,
    resource_slug TEXT NOT NULL,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    rate_limit_profile TEXT NOT NULL DEFAULT 'public_form',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (plugin_id, route_prefix, resource_slug)
);

CREATE TABLE IF NOT EXISTS plugin_public_rate_limits (
    bucket_key TEXT PRIMARY KEY,
    window_start TIMESTAMPTZ NOT NULL,
    hit_count INTEGER NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plugin_public_rate_limits_expires
    ON plugin_public_rate_limits (expires_at);
```

---

## 三、分切片核心交付要点与验收门禁（DoD）

### P0 · 底座清债与单源对齐
- **核心任务**：
  1. 新建 `server/crates/fdbase-ext-schema/`（纯 Rust 零重依赖），迁入 `ManifestV2`/`V3`、`UiSlot`、`PluginGrade`、`PluginDriver`、`PluginCapabilitySlot`、`PluginWidgetDecl` 及宪法校验器，由 `fdbase-ext` 与 `plugins/crates/fdbase-plugin-sdk` 共同引用。
  2. 扩展 `PluginService` 支持统一读写 `core.*` 与 `installed_extensions` 中 `ext.*` 的组织/空间状态；接入 `package.rs` + `registry.rs` 落地真实 `POST /api/v1/extensions/install`、`DELETE /api/v1/extensions/{id}` 与真实 `POST /api/v1/extensions/reload`（扫描规范 `fdbase-extension.json` 并触发 Wire `plugin.dev_reload` 与缓存刷新）。
  3. 同步 SDK `WireClient` 补齐 `widget.resolve` 与通用自定义 RPC handler；统一 Web/NSH/iOS 槽位枚举名与 OpenAPI 3.1（`make openapi`）。
- **DoD**：`make smart-fast` + `make test-plugins` 全绿；端到端实测安装→启用→调用→热重载→停用→卸载一个 `.fdbpkg` 示例插件；Server 与 SDK 契约漂移清零。

### P1a · VSCode 核心编排引擎（依赖图 + `contributes` + `when` + 懒激活）
- **核心任务**：
  1. 在 `fdbase-ext-schema` 与 `fdbase-ext` 落地 `ManifestV3`（无损兼容 `v2`）：新增 `optional_depends_on`、`extension_pack`、`engines.fdbase`、`activation_events` 与 `contributes` 块。
  2. 实现 `DependencyResolver`（拓扑排序、环检测、`engines` 校验、缺失前置依赖一键连带启用计划、停用被依赖模块时的下游影响清单与级联暂停）。
  3. 实现零脚本、确定性 `WhenEvaluator`（服务端 + TypeScript + Swift 黄金向量测试一致）与 `ActivationScheduler`（禁止非 `G3` 声明 `*`）。
  4. 更新 NSH 与 Web 插件详情页/商店：展示强依赖、软增强依赖、连带启用确认框与停用下游提示；配置项按 `contributes.configuration` JSON Schema 自动渲染。
- **DoD**：缺 `depends_on` 时安装/启用被拦并返回可执行连带计划；停用 `core.agent` 时精准枚举并级联暂停下游；`when` 黄金测试三端 100% 一致。

### P1b · 标准化 Host APIs（`host.llm` / `storage` / `secrets` / `locks` / `assets`）
- **核心任务**：
  1. `host.llm`：在 Wire v2 与内建 Host Facade 新增流式推理通道，支持模型槽位映射、原生 `thinking_delta` 透传、JSON 降级保护与 Space 账单/Cache 统计，严格不暴露 API Key。
  2. `host.storage`：落地 `plugin_kv_entries` 读写 API 及 `AppSchema` 受控只读 SQL 执行器（白名单单条 `SELECT`/`WITH` + CTE 作用域遮蔽 `space_id` + 行数/字节熔断，零 SQLite）。
  3. `host.secrets` & `host.locks`：接通 `plugin_secret_bindings` 到 `SecretStore` 与设置页录入；落地 PG17 CAS 租约加锁/心跳续期/释放接口。
- **DoD**：新增安全负向测试（跨 Space 查询拦截、写 SQL 拦截、密钥零回显、锁超时抢占）全绿。

### P2a · 全端统一 `ToneIR v2` + 真实 G2 `@fdbase/ui-bridge`
- **核心任务**：
  1. 制定 `docs/contracts/tone-ir-v2.json` 黄金契约（吸收 iOS `ToneIR` 14 原语，新增 `InquiryBlocks`：`ThinkingStreamBlock` / `QuestionCardBlock` / `VisualContextBlock` / `BranchNavigatorBlock`），在 NSH、Web、iOS 三端实现同源渲染与 `emit` / `requiresApproval`(HITL) 动作闭环。
  2. 抽离独立 `packages/ui-bridge`，支持 Web 端真实加载 `.fdbpkg` 的 `ui/` 资源与多版本 HTML Artifact（强制 `<iframe sandbox="allow-scripts">`、零外链 CSP、`postMessage` 主题同步）；NSH/iOS 提供优雅降级卡与安全预览出口。
- **DoD**：同一份 `InquiryBlocks` JSON 在 NSH / Web / iOS 三端原生渲染并完成选项提交、推荐标注显示与 HITL 回调；XSS/CSP 负向测试全绿。

### P2b · `host.public_routes` 匿名公网代理桥
- **核心任务**：
  1. 在 `fdbase-server` 落地 `/p/{plugin_slug}/{*rest}` 公开免登路由分发，校验 `plugin_public_route_bindings` 状态与 `ManifestV3` 白名单。
  2. 集成四层托管防护：可信代理链 IP 提取 + SHA-256 单向哈希落盘 `plugin_public_rate_limits` 滑窗限流、预检防空会话、Space 配额熔断、受访者端错误严格脱敏（绝不泄露内部状态码/模型商）。
- **DoD**：无登录 Cookie 可正常访问受控白名单路由，越界路径返回 404；限流、防伪造 `X-Forwarded-For` 与错误脱敏回归测试全绿。

### P3a & P3b · `fdbase.grill` 标杆融合插件（两步落地）
- **P3a（快速闭环）**：在外部独立仓建立 `fdbase-plugin-grill`，先以 `driver: mcp` + `ManifestV3`（`depends_on: ["core.agent"]`、`optional_depends_on: ["core.workspace", "core.tables", "core.connect"]`）桥接现有 GrillForm 边缘服务，跑通文档发起问询、进度卡查看与结果回写 Page/Table/Memory。
- **P3b（完整原生标杆）**：切换至 `host.llm` + `host.storage` + `host.locks` + `host.public_routes` + `ToneIR v2` 全原生运行，完整覆盖 6 大探询范式、跨会话 PII 脱敏、`diagnostic` 三重防剧透、分支树回溯、Analysis 7 工具 + Steering 与零外链自由画布；个人本机 NSH 保留可选边缘桥接配置项。
- **DoD**：验证“仅开 `core.agent`（1v1 拷问）”与“全开 `workspace/tables/connect`（树节点 + 互嵌 + 入表 + 公网匿名采集）”两种组合均零报错、优雅降级且全门禁全绿。
