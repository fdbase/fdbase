---
description: 多源日历聚合「开放标准内核（ICS/CalDAV/EventKit）× Clean-Room Sans-I/O 同步引擎（fdbase-calendar-sync）× 外部闭源平台（MCP/Fit-Out）」架构边界、许可证与依赖红线、PG17 0049 最小增量 Schema、安全护栏、7 合 1 联动与极简 UI 约束；设计或改造日历同步、订阅、桌面 EventKit 或第三方日历接入前必读。
---

# ADR-0011：多源日历聚合「开放标准内核 × 可插拔同步引擎」架构边界

- **状态**：Accepted (2027-01-02)
- **演进 / 扩展**：[DECISIONS.md](../DECISIONS.md)（`#13`、`#21`、`#27`）· [ADR-0002 插件宪法](0002-unified-workspace-and-plugin-constitution.md) · [ADR-0003 NSH 原生桌面端](0003-nsh-native-desktop-architecture.md) · [ADR-0008 统一 AI 中枢](0008-unified-agent-hub-and-parent-child-plugins.md)
- **实施手册**：[CALENDAR_MULTI_SOURCE_TASKS.md](../CALENDAR_MULTI_SOURCE_TASKS.md)（P0–P4 小切片派工、DDL 草案与 DoD 验收）
- **适用范围**：`server/crates/fdbase-calendar-sync/`（新建）、`server/crates/fdbase-mod-calendar/`、`server/crates/fdbase-platform/src/netsec.rs`、`server/crates/fdbase-proto/src/dto/calendar.rs`、`server/crates/fdbase-server/`、`server/migrations/0049_calendar_multi_source.sql`、`apps/NSH/crates/fdbase-nshm/`、`apps/NSH/src/views/calendar/`、`apps/web/src/views/calendar/`、`plugins/`

---

## 1. 背景、现网缺陷与核心张力

`core.calendar` 已作为 `core.workspace` 的子插件（[ADR-0008](0008-unified-agent-hub-and-parent-child-plugins.md)）具备 Space RBAC、PG17 FTS 搜索、忙闲/冲突检测、空闲时段推荐、时间密度热力图与 8 个内置 Agent 工具，但要真正承载用户的日常时间管理，单靠“站内手工建日程 + 文本粘贴 `.ics`”远远不够。用户日程天然分散在系统日历（macOS / iCloud）、开放 CalDAV 服务（Fastmail / Nextcloud / 飞书 CalDAV / 钉钉 CalDAV）、公共节假日/项目订阅 URL、以及 Google Calendar / Microsoft Outlook 等第三方闭源平台。

在引入多源聚合前，核查现网 `server/crates/fdbase-mod-calendar/` 源码暴露出 **4 项对接真实外部源必然触发的阻塞缺陷**：

1. **ICS 属性引号冒号截断**：[ics.rs](../../server/crates/fdbase-mod-calendar/src/ics.rs)（`parse_ics_events`）以 `line.split_once(':')` 拆属性头与值，遇到 Outlook/Google 常见的 `DTSTART;TZID="(UTC+08:00) Beijing":...` 或 `ATTENDEE;DIR="ldap://...":mailto:...` 会从引号内错误截断。
2. **丢弃 `VTIMEZONE` 且拒收 Windows TZID**：[ics.rs](../../server/crates/fdbase-mod-calendar/src/ics.rs) 直接跳过整个 `VTIMEZONE` 组件，且 [domain.rs](../../server/crates/fdbase-mod-calendar/src/domain.rs) 不识别 `"China Standard Time"` 等 Windows TZID，导致事务导入对 Outlook/Exchange 真实 ICS 整包返回 `400 BadRequest`。
3. **缺失 `RECURRENCE-ID` 毁坏周期主日程**：现网完全忽略 `RECURRENCE-ID`，外部单次修改或取消实例与主日程共享 `UID`，按 `(calendar_id, external_uid)` 执行 `ON CONFLICT` upsert（[repo_events.rs](../../server/crates/fdbase-mod-calendar/src/repo_events.rs)）会**直接覆盖破坏整条周期主日程**。
4. **自研 `RRULE` 子集过窄且缺少多源同步模型**：[rrule.rs](../../server/crates/fdbase-mod-calendar/src/rrule.rs) 与 [rrule_expand.rs](../../server/crates/fdbase-mod-calendar/src/rrule_expand.rs) 仅支持有限频率且 `MAX_COUNT = 500`，遇到外部订阅中的 `BYWEEKNO`/`BYYEARDAY`/`HOURLY`/`RDATE`/`COUNT>500` 或 `RSCALE` 会回滚整份订阅事务；同时 [0012_calendar.sql](../../server/migrations/0012_calendar.sql) 与 [0042_calendar_hardening.sql](../../server/migrations/0042_calendar_hardening.sql) 尚未承载同步游标、只读守卫、多选可见性及远端删除墓碑。

架构决策的核心张力在于：**既要「有成熟轮子绝不重复造轮子」，又要严守商业友好许可证（零 GPL/AGPL/LGPL/EUPL 传染）、零 SQLite、零 Redis、零 `aws-lc-rs`、严守 `no-cross-mod-dep` 以及「官方开源主仓不硬编码闭源第三方 SaaS」（`DECISIONS #13`）五条红线**。

---

## 2. 许可证、依赖与工程红线（不可违背）

1. **商业友好许可证红线（严禁 Copyleft 传染进入内核）**：
   - **明确禁止代码复用或直接依赖**：`fast-dav-rs`（LGPL-3.0，Rust 静态链接触发重链接义务）、`pimsync` / `vstorage`（EUPL-1.2 传染且绑定 SQLite）、`ridafkih/keeper.sh`（AGPL-3.0）、`calcom/cal.com`（AGPL-3.0 核心）。上述项目仅可作 **Clean-Room 架构与算法设计参考**。
   - **`calcard-next` 强隔离约束**：原 `stalwartlabs/calcard` 已归档并入 AGPL-3.0/SELv3 主仓，其独立延续 fork `EvanCarroll/calcard-next` 为 MIT OR Apache-2.0。**严禁从 `stalwartlabs/stalwart` 主仓拷贝或依赖任何新代码**；引入 `calcard-next` 必须在内部 `IcsParser` 薄适配层之后完全隔离，锁精确版本，不向 `fdbase-proto` 或跨 crate 公共 API 泄露其类型，确保随时可零痛切换至 `hoodie/icalendar`（MIT OR Apache-2.0）+ Windows TZID 映射表。
2. **存储与运行底座红线**：
   - **零 SQLite、零 Redis**：同步状态机、游标、墓碑与任务租约队列全部落在现有 **PG17** 底座（`calendar_sync_jobs` + `FOR UPDATE SKIP LOCKED` + `pg_advisory_xact_lock`）。
   - **TLS 仅限 `rustls` + `ring`，严禁 `aws-lc-rs`**：接入 `libdav` 时，外层 `hyper-rustls` 必须配置 `default-features = false, features = ["ring", "http1", "http2", "tls12", "webpki-tokio"]`；若启用 RFC 6764 DNS SRV 发现（`hickory-resolver`），同样禁止默认 feature 拉入 `aws-lc-rs`。CI 必须以 `cargo tree -i aws-lc-rs` 结果为空作为门禁。
3. **代码质量与模块隔离红线**：
   - 严守 `clippy::unwrap_used = "deny"` / `expect_used = "deny"` 与 `no-cross-mod-dep`（L3 `fdbase-mod-*` 之间严禁互引，跨模块联结仅经 L1 `fdbase-server` 协调器或 `linked_uris`）。
   - 开源主仓 `server/` 与 `plugins/` 严禁硬编码 Google / Microsoft / 飞书 / 钉钉专有 SDK 或 OAuth App Secret。

---

## 3. 核心决策：「直接复用成熟轮子」vs「Clean-Room Rust 重构」

### 3.1 直接复用的成熟开源轮子与现有资产

| 领域 | 选用 Crate / 资产 | 许可证 | 选型理由与接入约束 |
| :--- | :--- | :--- | :--- |
| **ICS / VTIMEZONE 解析** | `calcard-next`（薄隔离层，备选 `hoodie/icalendar`） | MIT / Apache-2.0 | 一次性根治引号冒号截断、`VTIMEZONE`/Windows TZID 拒收与 `RECURRENCE-ID` 丢失；隔离层后锁版本 |
| **RRULE 展开核** | `fmeringdal/rust-rrule`（`0.14.x`） | MIT / Apache-2.0 | 原生基于 `chrono` + `chrono-tz` 与现网零转换摩擦，补齐 `BYWEEKNO`/`BYYEARDAY`/`HOURLY`/`RDATE`/`EXDATE`；保留 FDBase 外层防 DoS 步数截断与未知扩展参数告警降级 |
| **CalDAV 协议栈** | `libdav`（`0.11`–`0.12`，pimutils） | **ISC** | 纯 Sans-I/O + `hyper 1`/`tower`，完整覆盖 RFC 6764 服务发现与 RFC 6578 `sync-collection`；配 `hyper-rustls`（`ring`）零 `aws-lc-rs` |
| **macOS EventKit 绑定** | `objc2-event-kit 0.3.2` + `objc2 0.6` + `block2` | MIT / Apache-2.0 / Zlib | 与 `apps/NSH/Cargo.lock` 既有 `objc2-core-foundation 0.3.2` 零版本分裂；放 `cfg(target_os = "macos")` 下写 250–400 行薄封装，零 IPC |
| **农历 / 二十四节气** | `6tail/tyme4rs`（`1.5.x`） | **MIT** | 纯 Rust 本地算法实时计算角标，取代庞大全天农历 ICS 订阅（零网络、零 PG 垃圾事件膨胀） |
| **公共节假日预设源** | `NateScarlet/holiday-cn` + `lanceliao/china-holiday-calender` + Apple iCloud 公共节假日 URL | MIT / 公开只读 URL | **仅存声明式 URL Preset 与多 CDN Fallback**（不搬运内容进仓）；`holiday-cn` 同时作为中国法定调休/补班工作日判定真源 |
| **保留现有自研实现** | [ics.rs](../../server/crates/fdbase-mod-calendar/src/ics.rs) 导出路径、[domain.rs](../../server/crates/fdbase-mod-calendar/src/domain.rs)、[rrule.rs](../../server/crates/fdbase-mod-calendar/src/rrule.rs) 排期算法、[density.rs](../../server/crates/fdbase-mod-calendar/src/density.rs)、[service.rs](../../server/crates/fdbase-mod-calendar/src/service.rs) RBAC | 仓内自研 | 导出路径仅补 `RECURRENCE-ID` 与带 `RRULE` 的 `DTSTART;TZID=...`；冲突检测、空闲时段、热力图与 PG17 FTS 100% 复用 |

> **关键路线红利**：**飞书（`POST /open-apis/calendar/v4/settings/generate_caldav_conf`）与钉钉（App 内「日历设置 → 同步 → 获取 CalDAV 账号」）均官方原生提供 CalDAV 入口**。开源内核做实开放标准 CalDAV，即可零厂商硬编码覆盖 **iCloud / Fastmail / Nextcloud / 飞书 / 钉钉** 基础同步。

### 3.2 Clean-Room 用 Rust 重构的独立同步引擎：`server/crates/fdbase-calendar-sync`

新建纯协议 / Sans-I/O 领域支持库 **`server/crates/fdbase-calendar-sync`**（Apache-2.0/MIT，仅依赖 `fdbase-proto`、`fdbase-platform::netsec` 及上述商业友好日历 crate，**不依赖 `sqlx` 或任何 `fdbase-mod-*`**），由 `fdbase-mod-calendar` 实现其 `SyncStateStore` trait 落盘 PG17，后台调度 Worker 由 `fdbase-server` 托管：

| 子模块 | Clean-Room 参考来源（禁复用代码） | Rust 重构核心职责 |
| :--- | :--- | :--- |
| `connector` | `cal.com` `Calendar` 契约 + `vstorage` `Storage` | 主 `CalendarConnector` Trait、`ConnectorCaps` 位标志、`SyncCursor` 枚举、`CanonicalEvent`、`DeltaBatch`、语义化 `SyncError` |
| `state_machine` | `pimsync`/`vstorage` Plan-then-Execute + `vdirsyncer` 三态表 | 纯 Sans-I/O `SyncPlan` 计算、单条坏日程故障隔离（不阻断整批）、三态冲突判定与 Tombstone 生命周期 |
| `adapters` | RFC 5545 / 4791 / 6578 / 6764 | 内核开放标准实现：`IcsUrlConnector`（HTTP 条件拉取 + 多 CDN Fallback + Stale-while-error）与 `CalDavConnector`（封装 `libdav` + `sync-collection` → `getctag`/ETag 优雅降级） |
| `guard` | Nylas/Cronofy 韧性实践 + `fdbase-platform` | 复用 [netsec.rs](../../server/crates/fdbase-platform/src/netsec.rs) 抽出 `SafeTowerConnector`；OAuth2 刷新单飞 + `pg_advisory_xact_lock`；按 `(provider, account)` 隔离的 `429 Retry-After` Full-Jitter 退避 |
| `mirror`（二期可选） | `keeper.sh` Auto-Block 模板与防回声 | 跨日历隐私脱敏占位与三道防 Echo Loop 过滤器（作为独立可选模块，**P0–P3 不启用、不建表**） |

---

## 4. 统一 Rust 同步引擎与 PG17 最小增量架构

### 4.1 架构分层与数据流向

```mermaid
flowchart TB
    subgraph CLIENTS["客户端与本机桥接"]
        UI["NSH / Web 日历视图\n单行顶栏 + 左栏多选 + 极轻农历/休班角标"]
        EK["NSH fdbase-nshm (macOS)\nobjc2-event-kit · 零 IPC\nEKEventStoreChangedNotification"]
    end

    subgraph KERNEL["开源主仓内核（开放标准 · 零闭源硬编码）"]
        API["fdbase-server 路由 + L1 协调器\nCalendar API · EventKit 批推窄腰 · Table 投影 · Meetings 深链"]
        MOD["fdbase-mod-calendar\nSpace RBAC · SyncStateStore(PG17) · 排期/热力图/FTS"]
        ENG["fdbase-calendar-sync (Sans-I/O)\nCalendarConnector · SyncPlan 状态机\nIcsUrlConnector · CalDavConnector(libdav+ring)"]
        PLAT["fdbase-platform\nnetsec (SSRF/SafeTower) · SecretStore Vault (AES-256-GCM)"]
        PG["PG17 SSOT\ncalendar_calendars · calendar_events\ncalendar_sync_jobs (SKIP LOCKED) · secrets"]
        API --> MOD --> ENG
        ENG --> PLAT
        MOD --> PG
        API --> PG
    end

    subgraph OPEN_EXT["开放标准外部源（直连内核）"]
        ICS["HTTPS ICS URL 订阅\nholiday-cn / iCloud 节假日 / 任意 WebCal"]
        DAV["标准 CalDAV 服务\niCloud / Fastmail / Nextcloud / 飞书 CalDAV / 钉钉 CalDAV"]
    end

    subgraph CLOSED_EXT["闭源第三方平台（零侵入主仓）"]
        MCP["fdbase-ext::McpService + 外部插件 / fdbase-fitouts\nGoogle Calendar · Microsoft Graph · 飞书/钉钉深度 API\nVault 凭据注入 + L1 HITL 写审批"]
    end

    UI --> API
    EK -->|"受控批推 DeltaBatch"| API
    ENG -->|"netsec SSRF 守门"| ICS & DAV
    API <-->|"ZeroClaw Agent Hub / MCP"| MCP
```

### 4.2 `CalendarConnector` 核心 Trait 契约

避免“胖接口强迫只读订阅源写空实现”，采用 **主 Trait + `ConnectorCaps` 能力位标志**：

```rust
bitflags! {
    pub struct ConnectorCaps: u32 {
        const PULL_FULL     = 1 << 0;
        const PULL_DELTA    = 1 << 1;
        const WRITE_EVENTS  = 1 << 2;
        const PUSH_WEBHOOK  = 1 << 3;
        const FREE_BUSY     = 1 << 4;
    }
}

pub enum SyncCursor {
    HttpConditional { etag: Option<String>, last_modified: Option<String> },
    CalDav { sync_token: Option<String>, ctag: Option<String> },
    OpaqueToken(String), // 供外部 Connector 承接 Google syncToken / Graph deltaLink / 飞书 token
}

#[async_trait]
pub trait CalendarConnector: Send + Sync {
    fn kind(&self) -> &'static str;
    fn capabilities(&self) -> ConnectorCaps;
    async fn discover_calendars(&self, ctx: &ConnectorCtx) -> Result<Vec<RemoteCalendar>, SyncError>;
    async fn pull_changes(&self, ctx: &ConnectorCtx, cursor: Option<&SyncCursor>) -> Result<DeltaBatch, SyncError>;
    async fn upsert_event(&self, _ctx: &ConnectorCtx, _ev: &CanonicalEvent) -> Result<RemoteWriteReceipt, SyncError> {
        Err(SyncError::UnsupportedCapability)
    }
    async fn delete_event(&self, _ctx: &ConnectorCtx, _href_or_id: &str, _etag: Option<&str>) -> Result<(), SyncError> {
        Err(SyncError::UnsupportedCapability)
    }
}
```

### 4.3 PG17 Schema 最小增量演进（`0049_calendar_multi_source.sql`，Expand-only 零破坏）

严格兼容现网 [0012_calendar.sql](../../server/migrations/0012_calendar.sql)、[0042_calendar_hardening.sql](../../server/migrations/0042_calendar_hardening.sql) 与 `e2e_v0_5_cal_meet` 契约（完整可执行 DDL 见 [CALENDAR_MULTI_SOURCE_TASKS.md](../CALENDAR_MULTI_SOURCE_TASKS.md)）：

1. **`calendar_calendars` 增量列（全带安全默认值）**：
   - 来源与权限：`source_kind TEXT NOT NULL DEFAULT 'native' CHECK (source_kind IN ('native','ics_subscription','caldav','eventkit_local','mcp_external','table_projection'))`、`read_only BOOLEAN NOT NULL DEFAULT FALSE`、`is_visible BOOLEAN NOT NULL DEFAULT TRUE`。
   - 绑定与加密凭据：`sync_url TEXT`、`sync_fallback_urls_json JSONB NOT NULL DEFAULT '[]'::jsonb`、`sync_secret_id UUID REFERENCES secrets(id) ON DELETE SET NULL`（复用 [0002_spaces_and_vault.sql](../../server/migrations/0002_spaces_and_vault.sql) 既有 `secrets` 表，`scope_type = 'space'`，零明文）、`external_calendar_id TEXT`。
   - 同步状态与游标：`sync_status TEXT NOT NULL DEFAULT 'idle' CHECK (sync_status IN ('idle','syncing','ok','error','paused','reauth_required'))`、`sync_token TEXT`、`sync_etag TEXT`、`sync_ctag TEXT`、`sync_interval_secs INTEGER NOT NULL DEFAULT 900 CHECK (sync_interval_secs >= 60)`、`last_synced_at TIMESTAMPTZ`、`last_sync_error TEXT`、`consecutive_sync_failures INTEGER NOT NULL DEFAULT 0`。
   - 防重复绑定局部唯一索引：`(space_id, source_kind, external_calendar_id) WHERE external_calendar_id IS NOT NULL`。
2. **`calendar_events` 增量列与唯一索引平滑演进**：
   - 增量列：`recurrence_id TEXT`（RFC 5545 `RECURRENCE-ID`）、`remote_etag TEXT`、`remote_href TEXT`、`sync_hash TEXT`、`sync_origin TEXT`、`source_deleted_at TIMESTAMPTZ`（远端删除软墓碑，常规查询均附加 `AND source_deleted_at IS NULL`）。
   - 复合唯一索引替换：重建 `idx_calendar_events_cal_ext_uid` 为 `(calendar_id, external_uid, COALESCE(recurrence_id, '')) WHERE external_uid IS NOT NULL`，对既有 `recurrence_id IS NULL` 的历史导入 100% 保持原幂等语义，同时合法承载同 `UID` 的单实例覆写与单实例取消；同步更新 [repo_events.rs](../../server/crates/fdbase-mod-calendar/src/repo_events.rs) 的 `ON CONFLICT` 表达式。
3. **新增极简 PG17 任务租约表 `calendar_sync_jobs`（替代 Redis）**：
   - `(calendar_id UUID PRIMARY KEY REFERENCES calendar_calendars(id) ON DELETE CASCADE, trigger_kind TEXT NOT NULL, run_after TIMESTAMPTZ NOT NULL, lease_owner TEXT, lease_expires_at TIMESTAMPTZ, attempt INTEGER NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`。
   - Worker 通过 `FOR UPDATE SKIP LOCKED` 安全领单；Webhook/手动触发通过 upsert `run_after` 实现 5–15 秒防抖折叠。
4. **DTO 与 API 100% 向后兼容**：
   - [dto/calendar.rs](../../server/crates/fdbase-proto/src/dto/calendar.rs) 所有新增字段标 `#[serde(default)]`；
   - [routes/calendar.rs](../../server/crates/fdbase-server/src/routes/calendar.rs) 保留单 `calendar_id` 参数（显式传入时强制返回该日历以保历史测试全绿），新增可选 `calendar_ids`（逗号分隔多选）与 `include_hidden`；
   - [service.rs](../../server/crates/fdbase-mod-calendar/src/service.rs) 对 `read_only == true` 的日历拒绝用户手工增删改，同步引擎走受控内部写路径。

### 4.4 同步状态机、冲突/防回环与生产安全护栏

- **全量 + 增量统一状态机（`Full → Incremental → TokenExpired → Reset`）**：
  - **ICS URL**：发送 `If-None-Match` / `If-Modified-Since`，`304 Not Modified` 零解析零落库；`200 OK` 按 `(external_uid, recurrence_id)` + `sync_hash` 全集 diff，消失项标 `source_deleted_at`；远端故障时强制 **Stale-while-error**（保留旧快照不清空）。
  - **CalDAV**：优先 RFC 6578 `sync-collection`；遇 `403/409` 且 `DAV:valid-sync-token` 失效清空游标回退全量；遇 iCloud 等存在兼容差异的服务端自动降级为 `PROPFIND getctag` + 单项 `ETag` 比对，避免全量重下 ICS 正文。
  - **Webhook Push + 轮询兜底（外部 Connector 接入时）**：Webhook 仅作脏通知唤醒铃（绝不直接按载荷改库），200ms 内验签 upsert `calendar_sync_jobs` 做 5–15s 防抖折叠，辅以 30–60 分钟低频对账轮询与订阅提前 24h 自动续期。
- **去重、三态冲突与删除墓碑**：
  - 统一去重复合键 `(calendar_id, external_uid, COALESCE(recurrence_id, ''))`；macOS EventKit 强制取 `calendarItemExternalIdentifier`（跨 iCloud 设备稳定），不取仅本机有效的 `eventIdentifier`。
  - 写回 CalDAV 强制带 `If-Match: remote_etag` 乐观锁；双边并发修改默认标记冲突（绝不静默丢数据），支持按日历配置 `remote_wins` / `local_wins`。
  - 远端删除写入 `source_deleted_at` 软墓碑保留 90 天后 GC，防止离线端或延迟队列复活已删日程。
- **防回声死循环（Echo Loop）三道防线**（双向同步与二期 Auto-Block 启用）：
  1. **元数据打标**：写回时注入 `X-FDBASE-SYNC-ORIGIN`（或平台私密扩展属性），拉回命中自有来源且内容无人工修改则忽略；
  2. **镜像映射表反查**（二期 Auto-Block）：命中目标占位 `target_event_id` 且规范化哈希未变直接丢弃；
  3. **规范化内容哈希 + 冷却窗口**：针对剥离自定义扩展属性的上游，基于 `SHA256(start|end|summary|location|status)` 在写回冷却窗内抑制反向回写。
- **安全与韧性护栏**：
  - **SSRF & DNS Rebinding**：URL 保存与建连双过 [netsec.rs](../../server/crates/fdbase-platform/src/netsec.rs)（拦截 loopback / RFC 1918 / link-local `169.254/16` / `100.100.100.200` / NAT64 / IPv6 ULA），禁用代理、禁用自动重定向（手工逐跳复验 IP，上限 3 跳）、限制响应体上限（10 MB）与超时；启用 RFC 6764 DNS SRV 发现后对 SRV 目标二次过 `netsec`。
  - **凭据与 OAuth 单飞刷新**：凭据全进 [vault.rs](../../server/crates/fdbase-platform/src/vault.rs) `SecretStore` 零明文；针对 Microsoft Entra ID / Google 的 Refresh Token Rotation，执行**进程内 Singleflight + 跨节点 `pg_advisory_xact_lock` + 乐观锁条件写**（提前 5 分钟预刷，上游未返新 `refresh_token` 绝不覆写为空，遇 `invalid_grant` 立即熔断置 `reauth_required`）。
  - **限流退避**：解析 `429`/`503` 的 `Retry-After`，无头时用 Full-Jitter 指数退避，按 `(provider, account)` 隔离退避窗口防止单账户拖垮全局 Worker。

---

## 5. 内核开放标准 vs 第三方闭源平台边界（ADR-0002 / ADR-0008）

| 载体与目录 | 归属能力 | 边界理由 |
| :--- | :--- | :--- |
| **开源主仓 `server/`**（`core.calendar` + `fdbase-calendar-sync`） | `.ics` 导入导出、HTTP(S) ICS URL 订阅、标准 CalDAV（天然覆盖 iCloud / Fastmail / Nextcloud / 飞书 CalDAV / 钉钉 CalDAV）、`CalendarConnector` Trait 与受控外部批推窄腰 | 100% 开放标准、零厂商锁定、自托管开箱即用 |
| **原生桌面端 `apps/NSH/crates/fdbase-nshm/`** | macOS `objc2-event-kit`（`cfg(macos)`）零 IPC 读取 + `EKEventStoreChangedNotification` 泵入 [events.rs](../../apps/NSH/crates/fdbase-nshm/src/events.rs) `EdgeEvent` + [CalendarIcsDialog.tsx](../../apps/NSH/src/views/calendar/CalendarIcsDialog.tsx) 接入 `Picker.pickFiles` | 复用本机系统授权与已登录的 Apple/Exchange 账号；须补 [nsh.json](../../apps/NSH/nsh.json) `NSCalendarsFullAccessUsageDescription`、[macos-hardened.entitlements](../../apps/NSH/entitlements/macos-hardened.entitlements) `com.apple.security.personal-information.calendars` 及 [Makefile](../../apps/NSH/Makefile) 开发签名透传 |
| **开源主仓 `plugins/`** | 声明式公共节假日 ICS URL Preset（`holiday-cn` / Apple iCloud 节假日）、MCP 接入指南 `SKILL.md` 与 Wire v2 轻脚手架 | 零代码 G0 资产，不背第三方 SaaS 维护债 |
| **外部 MCP / 社区插件 / `fdbase-fitouts`** | Google Calendar / Microsoft Outlook（无原生 CalDAV）及飞书/钉钉深度能力（会议室预订、参会人忙闲、Webhook 实时推送） | 个人优先经 [mcp.rs](../../server/crates/fdbase-ext/src/mcp.rs) `McpService` 接入标准 MCP（如 `lark-openapi-mcp` / `google-calendar-mcp` / `outlook-graph-mcp`，Token 走 Vault、写操作经 L1 HITL）；企业交付归私有 `fdbase-fitouts` Layer 4 |

---

## 6. 7 合 1 底座高价值闭环与 UI 极简交互规范

### 6.1 7 合 1 底座闭环（严守 `no-cross-mod-dep`）

1. **`core.calendar` ↔ `core.meetings`**：[0041_meetings_v2.sql](../../server/migrations/0041_meetings_v2.sql) 已具备 `meeting_records.calendar_event_id`，且 `calendar_events.linked_uris` 已支持 `X-FDBASE-LINKED-URI` 导出。仅需两处最小改造：① 修复 [resourceDeepLink.ts](../../apps/NSH/src/lib/resourceDeepLink.ts) 遗漏的 `meetings` 路由分支，立即打通日程侧栏直达会议纪要；② 在 L1 / 前端提供「从任意来源日程一键发起会议录音/纪要」并自动回填 `calendar_event_id` 与 `linked_uris`。
2. **`core.calendar` ↔ `core.tables`**：不让 `fdbase-mod-calendar` 引用 `fdbase-mod-tables`。在 `data_tables.views_json` 扩展声明式 `publish_to_calendar: { enabled, date_field_key, title_field_key, color }`，由 `fdbase-server` L1 协调器将表格日期行以 `source_kind = 'table_projection'`（`external_uid = "table:<table_id>:<row_id>"`）只读投影进日历并附 `linked_uris` 直达多维表行。
3. **`core.calendar` ↔ `ZeroClaw`（Agent Hub）**：现有 8 个内置日历工具透明覆盖全部聚合来源，叠加外部 MCP 工具后解锁三大高频闭环——**调休感知的真·空闲时段推荐**（`compute_free_slots` 结合 `holiday-cn` 调休数据）、**会前自动简报**（联动关联文档/历史会议纪要/多维表进度）、**会后行动项回写**（纪要待办落多维表并经 HITL 创建跟进日程）。

### 6.2 UI 极简交互约束（守护刚精简的日历布局）

对照刚完成极简收口的 [CalendarToolbar.tsx](../../apps/NSH/src/views/calendar/CalendarToolbar.tsx) 与 [CalendarTimeCompass.tsx](../../apps/NSH/src/views/calendar/CalendarTimeCompass.tsx)，定下 **4 条不可突破的 UI 约束**：

1. **顶栏零新增按钮**：维持现有单行克制顶栏与 `···` 溢出菜单；「添加 ICS 订阅 / 连接 CalDAV / 同步 macOS 本机日历 / 节假日预设」全部收纳进现有 [CalendarManagerDialog.tsx](../../apps/NSH/src/views/calendar/CalendarManagerDialog.tsx) 的清晰分区 Tab。
2. **左栏静默升级多选显隐**：在 `CalendarTimeCompass` 底部「我的日历」列表中将单选升级为轻点彩色圆点/行切换 `is_visible`（后端持久化），保留「全部 / 仅看此日历」快捷操作；正常态零多余角标噪音，仅同步失败时展示极细琥珀色状态点与 hover 重试入口。
3. **农历与节假日极轻渲染**：用本地 `tyme4rs` 计算农历/节气、用 `holiday-cn` 标注「休/班」，仅以极细角标绘于月/周/日格子日期角上（可开关），**严禁往日历网格堆砌 365 天全天事件横条**。
4. **NSH 与 Web 本地 `.ics` 导入拉齐**：在 NSH [CalendarIcsDialog.tsx](../../apps/NSH/src/views/calendar/CalendarIcsDialog.tsx) 增加「选择 `.ics` 文件」按钮调用现有 `Picker.pickFiles`，与 Web [CalendarIcsModal.tsx](../../apps/web/src/views/calendar/CalendarIcsModal.tsx) 体验一致。

---

## 7. 明确的非目标（Non-Goals）

1. **不在开源主仓维护闭源厂商 SDK**：不把 Google / Microsoft Graph / 飞书 / 钉钉专有 REST 客户端或 OAuth Client Secret 写死进 `server/` 或 `plugins/`。
2. **不把 FDBase 变成独立 CalDAV 服务器**：本阶段聚焦「作为强大客户端聚合多源日历」，不自建完整 RFC 4791 CalDAV Server 托管端。
3. **一期不引入跨日历 Auto-Block 镜像表与 EventKit 双向写回**：Auto-Block（`calendar_mirror_mappings`）归为二期可选特性；EventKit 一期严格只读单向同步，规避误改用户系统 iCloud/Exchange 日历风险。
4. **不引入任何外部队列或嵌入式存储**：不引 Redis、不引 SQLite、不引任何 GPL/AGPL/LGPL/EUPL 依赖。

---

## 8. 分阶段小切片实施路线图摘要

详细派工清单、完整 PG17 `0049` DDL 草案与逐片验收命令见 **[CALENDAR_MULTI_SOURCE_TASKS.md](../CALENDAR_MULTI_SOURCE_TASKS.md)**（每片控制在 ≤1,500 行内，独立验绿合干）：

| 阶段 | 切片核心交付 | 预估工作量 | 关键验收门禁 |
| :--- | :--- | :--- | :--- |
| **P0** | 解析核升级（`calcard-next` 隔离层 + `rust-rrule 0.14`）+ NSH `Picker.pickFiles` + `resourceDeepLink` 补 `meetings` 分支 + CI 门禁 | 2–3 天 | 现网单测与 `e2e_v0_5_cal_meet` 全绿；Outlook Windows TZID / 引号冒号 / `RECURRENCE-ID` 回归全过；`cargo tree -i aws-lc-rs` 为空 |
| **P1** | `0049_calendar_multi_source.sql` + 新建 `fdbase-calendar-sync`（`IcsUrlConnector` + PG17 Worker + `netsec`）+ 多选显隐 API + `tyme4rs` 轻量农历/节假日角标与极简管理弹窗 | 4–5 天 | 支持订阅 `holiday-cn`/Apple 节假日/任意 HTTPS ICS；304 零解析、断网 Stale-while-error、私网 SSRF 100% 拦截；老 API 契约全绿 |
| **P2** | `netsec` 抽 `SafeTowerConnector` + `libdav`（`ring`）实现 `CalDavConnector`（RFC 6764/6578 + `getctag` 降级）+ `SecretStore` 凭据绑定 + 先只读后可控双向写回 | 4–6 天 | 实测通过至少 2 类真实 CalDAV 服务（如 iCloud + 飞书/Nextcloud）全量/增量/单实例覆写/删除墓碑；零明文密码；冲突不静默丢数据 |
| **P3** | NSH `fdbase-nshm` 接入 `objc2-event-kit 0.3.2` + `EKEventStoreChangedNotification` 推送 + macOS `Info.plist`/entitlements/签名补齐 + 只读批量同步入库 | 3–4 天 | macOS 14+ 授权不闪退；系统日历秒级聚合且变更自动刷新；`calendarItemExternalIdentifier` 跨端零重复 |
| **P4** | 日程↔会议一键联动 + 多维表日期视图 L1 只读投影 + `compute_free_slots` 调休感知 + `plugins/` 第三方 MCP 接入模板 | 4–5 天 | 7 合 1 双向深链实测闭环；经 `McpService` 零内核代码改动接入 Google/Lark MCP（写操作过 L1 HITL） |
