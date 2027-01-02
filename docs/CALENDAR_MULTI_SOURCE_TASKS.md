---
description: ADR-0011 多源日历聚合与开放标准同步引擎（P0–P4）小切片实施手册；排期派工、执行 PG17 0050 迁移、实现 fdbase-calendar-sync、接入 EventKit 或验收交付前必读。
---

# FDBase 多源日历聚合小切片实施手册（`docs/CALENDAR_MULTI_SOURCE_TASKS.md` · L2）

> **关联架构**：[ADR-0011 多源日历聚合与开放标准同步架构](adr/0011-multi-source-calendar-sync-and-open-standards.md) · [DECISIONS.md #27](DECISIONS.md) · [ADR-0002 插件宪法](adr/0002-unified-workspace-and-plugin-constitution.md) · [ADR-0008 父子插件模型](adr/0008-unified-agent-hub-and-parent-child-plugins.md)
> **工程规范**：[server/crates/AGENTS.md](../server/crates/AGENTS.md) · [plugins/AGENTS.md](../plugins/AGENTS.md) · [apps/NSH/AGENTS.md](../apps/NSH/AGENTS.md) · [visual-language.md](design/visual-language.md)

---

## 一、全局红线与切片总览矩阵（P0–P4）

所有切片必须严守以下硬约束（违者门禁直接驳回）：
1. **许可证与依赖红线**：严禁引入 LGPL/GPL/AGPL/EUPL 依赖（禁用 `fast-dav-rs`、`pimsync`/`vstorage`、`keeper.sh`/`cal.com` 代码）；严禁 SQLite、Redis 与 `aws-lc-rs`（TLS 仅 `rustls` + `ring`）；`calcard-next`（MIT/Apache-2.0）必须锁精确版本并封装于薄适配层后，严禁引用 `stalwartlabs/stalwart`（AGPL）新代码。
2. **微核与边界红线**：严守 `no-cross-mod-dep`（`fdbase-mod-calendar` 不得直接依赖 `fdbase-mod-meetings`/`fdbase-mod-tables`）；开源主仓不硬编码 Google / Microsoft / 飞书 / 钉钉专有 SDK 或 OAuth App Secret；生产 Rust 零 `.unwrap()`/`.expect()`。
3. **切片与兼容红线**：单切片有效改动 `<= 1,500` 行；`0050` 迁移严格 Expand-only；老 API 契约与 `server/crates/fdbase-server/tests/e2e_v0_5_cal_meet.rs` 100% 保持绿灯。

| 切片 | 目标摘要 | 依赖前置 | 预估工期 | 核心 `owned_paths` | 状态 |
| :---: | :--- | :---: | :---: | :--- | :---: |
| **P0** | 解析核加固（`calcard-next` + `rust-rrule`）+ NSH `.ics` 选择器与 `meetings` 深链修复 + CI 门禁 | 无 | 2–3 天 | `server/crates/fdbase-mod-calendar/`、`apps/NSH/src/views/calendar/CalendarIcsDialog.tsx`、`apps/NSH/src/lib/resourceDeepLink.ts`、`tools/repo-lint.mjs` | 已完成 |
| **P1a** | PG17 `0050` 迁移 + 独立 crate `fdbase-calendar-sync`（Trait + `IcsUrlConnector` + PG17 Worker）+ 多选显隐/只读守卫 API | P0 | 2–3 天 | `server/migrations/0050_calendar_multi_source.sql`、`server/crates/fdbase-calendar-sync/`、`fdbase-proto/`、`fdbase-mod-calendar/`、`fdbase-server/` | 已完成 |
| **P1b** | NSH/Web 极简 UI 升级（左栏多选显隐、管理弹窗订阅/节假日 Preset、`tyme4rs` 农历与调休角标） | P1a | 2 天 | `apps/NSH/src/views/calendar/*`、`apps/web/src/views/calendar/*`、`apps/web/src/hooks/useCalendar*`、`plugins/`（声明式 Preset） | 已完成 |
| **P2** | 开放标准 CalDAV（`SafeTowerConnector` + `libdav` `ring` + `SecretStore`，覆盖 iCloud/Fastmail/Nextcloud/飞书/钉钉） | P1a | 4–6 天 | `server/crates/fdbase-platform/src/netsec.rs`、`server/crates/fdbase-calendar-sync/`、`fdbase-mod-calendar/`、前后端管理弹窗 | 已完成 |
| **P3** | macOS 原生 EventKit 零 IPC 同步（`objc2-event-kit 0.3.2` + `EKEventStoreChangedNotification` + 签名权限） | P1a | 3–4 天 | `apps/NSH/crates/fdbase-nshm/`、`apps/NSH/{nsh.json,Makefile,entitlements/macos-hardened.entitlements}`、`fdbase-server` 批推端点 | 已完成 |
| **P4** | 7 合 1 底座闭环（日程↔会议、多维表只读投影、调休感知排期、ZeroClaw 简报 Skill）+ 闭源 MCP 配方 | P1b + P2 | 4–5 天 | `server/crates/fdbase-server/`（L1 协调器）、`plugins/`（MCP/Skill 模板）、`apps/{NSH,web}` 侧栏与表视图配置 | 已完成 |

---

## 二、共享数据契约：PG17 `0050_calendar_multi_source.sql` DDL（实际落地）

> 严格 Expand-only、幂等、复用 `server/migrations/0002_spaces_and_vault.sql` 的 `secrets(id)`（`scope_type = 'space'`），零 Redis、零跨模块外键。

```sql
-- 0049_calendar_multi_source.sql
-- Multi-source calendar aggregation: source metadata, visibility, sync tokens,
-- RFC 5545 RECURRENCE-ID overrides, soft tombstones, and PG17-native sync jobs.
-- Pure standard PostgreSQL 17, expand-only and idempotent.

ALTER TABLE calendar_calendars
    ADD COLUMN IF NOT EXISTS source_kind TEXT NOT NULL DEFAULT 'native'
        CHECK (source_kind IN (
            'native', 'ics_subscription', 'caldav',
            'eventkit_local', 'mcp_external', 'table_projection'
        )),
    ADD COLUMN IF NOT EXISTS read_only BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS is_visible BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS sync_url TEXT,
    ADD COLUMN IF NOT EXISTS sync_fallback_urls_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS sync_secret_id UUID REFERENCES secrets(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS external_calendar_id TEXT,
    ADD COLUMN IF NOT EXISTS sync_status TEXT NOT NULL DEFAULT 'idle'
        CHECK (sync_status IN ('idle', 'syncing', 'ok', 'error', 'paused', 'reauth_required')),
    ADD COLUMN IF NOT EXISTS sync_token TEXT,
    ADD COLUMN IF NOT EXISTS sync_etag TEXT,
    ADD COLUMN IF NOT EXISTS sync_ctag TEXT,
    ADD COLUMN IF NOT EXISTS sync_interval_secs INTEGER NOT NULL DEFAULT 900
        CHECK (sync_interval_secs >= 60),
    ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_sync_error TEXT,
    ADD COLUMN IF NOT EXISTS consecutive_sync_failures INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_calendars_space_source_ext
    ON calendar_calendars (space_id, source_kind, external_calendar_id)
    WHERE external_calendar_id IS NOT NULL;

ALTER TABLE calendar_events
    ADD COLUMN IF NOT EXISTS recurrence_id TEXT,
    ADD COLUMN IF NOT EXISTS remote_etag TEXT,
    ADD COLUMN IF NOT EXISTS remote_href TEXT,
    ADD COLUMN IF NOT EXISTS sync_hash TEXT,
    ADD COLUMN IF NOT EXISTS sync_origin TEXT,
    ADD COLUMN IF NOT EXISTS source_deleted_at TIMESTAMPTZ;

-- Smoothly evolve (calendar_id, external_uid) to support RFC 5545 RECURRENCE-ID overrides
-- while keeping recurrence_id IS NULL idempotency 100% compatible with legacy ICS imports.
DROP INDEX IF EXISTS idx_calendar_events_cal_ext_uid;
CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_events_cal_ext_uid
    ON calendar_events (calendar_id, external_uid, COALESCE(recurrence_id, ''))
    WHERE external_uid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_calendar_events_cal_active_starts
    ON calendar_events (calendar_id, starts_at)
    WHERE source_deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_calendar_events_tombstone_gc
    ON calendar_events (source_deleted_at)
    WHERE source_deleted_at IS NOT NULL;

-- PG17-native sync queue + lease table (zero Redis; FOR UPDATE SKIP LOCKED + 5-15s debounce).
CREATE TABLE IF NOT EXISTS calendar_sync_jobs (
    calendar_id UUID PRIMARY KEY REFERENCES calendar_calendars(id) ON DELETE CASCADE,
    org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    trigger_kind TEXT NOT NULL DEFAULT 'poll'
        CHECK (trigger_kind IN ('poll', 'manual', 'webhook', 'eventkit', 'projection')),
    run_after TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease_owner TEXT,
    lease_expires_at TIMESTAMPTZ,
    attempt INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_calendar_sync_jobs_due
    ON calendar_sync_jobs (run_after ASC, lease_expires_at);

UPDATE schema_meta
SET current_schema_version = GREATEST(current_schema_version, 49),
    updated_at = now()
WHERE id = 1;
```

---

## 三、共享接口契约：Trait、DTO 与 HTTP API 增量清单

### 3.1 `server/crates/fdbase-calendar-sync/`（纯协议 / Sans-I/O 引擎）
- **依赖红线**：仅依赖 `fdbase-proto`、`fdbase-platform`（仅 `netsec`）、`chrono`/`chrono-tz`、`serde`/`thiserror`、`calcard-next`（隔离在 `ics_parser.rs`）、`libdav`（P2，配 `hyper-rustls` `default-features = false, features = ["ring", "http1", "http2", "tls12", "webpki-tokio"]`）；**严禁依赖 `sqlx` 或任何 `fdbase-mod-*`**。
- **核心 Trait 与类型**：
  - `ConnectorCaps`（`PULL_FULL | PULL_DELTA | WRITE_EVENTS | PUSH_WEBHOOK | FREE_BUSY`）
  - `SyncCursor`：`HttpConditional { etag, last_modified }` | `CalDav { sync_token, ctag }` | `OpaqueToken(String)`
  - `SyncError`：`TokenExpired` | `RateLimited(Duration)` | `AuthRevoked` | `Conflict { remote_etag }` | `Network(String)` | `Parse(String)` | `UnsupportedCapability`
  - `CalendarConnector`：`kind()`、`capabilities()`、`discover_calendars(ctx)`、`pull_changes(ctx, cursor) -> DeltaBatch`、默认返回 `UnsupportedCapability` 的 `upsert_event` / `delete_event`
  - `SyncStateStore`（由 `fdbase-mod-calendar` 实现 PG17 落盘）：加载上次快照、执行 Sans-I/O `SyncPlan`（单条坏日程隔离报错不中断整批）、提交 `sync_token`/`sync_etag`、90 天墓碑 GC。

### 3.2 `fdbase-proto/src/dto/calendar.rs`（全部 `#[serde(default)]` 零破坏）
- 新增枚举：`CalendarSourceKind`（`native | ics_subscription | caldav | eventkit_local | mcp_external | table_projection`）、`CalendarSyncStatus`（`idle | syncing | ok | error | paused | reauth_required`）。
- `CalendarSummary` 新增：`source_kind`、`read_only`、`is_visible`、`sync_status`、`sync_interval_secs`、`last_synced_at`、`last_sync_error`（绝不返回 `sync_secret_id` 或凭据明文；`sync_url` 按脱敏规则隐藏 query token）。
- `CalendarEventSummary` 新增：`recurrence_id: Option<String>`、`remote_etag: Option<String>`、`sync_origin: Option<String>`。
- `UpdateCalendarRequest` 新增：`is_visible: Option<bool>`、`sync_interval_secs: Option<i32>`。

### 3.3 HTTP API 增量（`server/crates/fdbase-server/src/routes/calendar*.rs` + `make openapi`）
- **现有读端点向后兼容演进**（`GET /api/v1/calendar/{events,freebusy,free-slots,density}`）：保留 `calendar_id: Option<CalendarId>`（显式传入时强制返回该日历，保障现有测试 100% 绿灯），新增可选 `calendar_ids: Option<String>`（逗号分隔多选 UUID）与 `include_hidden: Option<bool>`（默认 `false`，即未传 `calendar_id`/`calendar_ids` 时只聚合 `is_visible = TRUE` 日历）。
- **只读守卫**：`CalendarService::{create_event,update_event,delete_event}` 拦截 `read_only == true` 的目标/源日历返回 `AppError::Forbidden`；内部同步引擎走受控 `apply_sync_batch` 方法。
- **新增管理端点**（均受 `CORE_PLUGIN_CALENDAR` + Space `Editor` 门禁 + 审计记录）：
  - `POST /api/v1/calendar/subscriptions`：创建 ICS URL 订阅或节假日预设（落库前双过 `netsec` SSRF 校验，自动入队 `calendar_sync_jobs`）
  - `POST /api/v1/calendar/calendars/{id}/sync`：手工立即触发一次同步（防抖折叠）
  - `POST /api/v1/calendar/caldav/discover` & `POST /api/v1/calendar/caldav/connect`（P2）：RFC 6764 发现与绑定（凭据写入 `SecretStore`）
  - `POST /api/v1/calendar/external/push`（P3）：受控批量推送接口，供 NSH EventKit（`source_kind = 'eventkit_local'`）将本地增量 `DeltaBatch` 写入同一同步管线。

---

## 四、分阶段小切片实施明细（P0–P4）

### P0：解析核加固 & NSH 快捷补齐（2–3 天，≤800 行）
- **目标**：消除现网自研 ICS/RRULE 对接真实外部日历时的三处致命 Bug，补齐 NSH `.ics` 文件选择与 `meetings` 深链缺口，并锁死依赖合规门禁。
- **`owned_paths`**：
  - `server/Cargo.toml`、`server/crates/fdbase-mod-calendar/{Cargo.toml,src/ics.rs,src/rrule.rs,src/rrule_expand.rs,src/domain.rs}`
  - `apps/NSH/src/views/calendar/CalendarIcsDialog.tsx`、`apps/NSH/src/lib/resourceDeepLink.ts`
  - `tools/repo-lint.mjs`（新增 `no-aws-lc-rs-dep` 检查）
- **关键改造清单**：
  1. `ics.rs` 解析入口 `parse_ics_events` 切至精确锁版的 `calcard-next`（封装于薄模块 `ics_parser.rs`），修复：① 属性参数引号内冒号被 `split_once(':')` 截断；② 丢弃 `VTIMEZONE` 及拒收 Outlook/Exchange Windows TZID（如 `China Standard Time`）；③ 解析 `RECURRENCE-ID`、`SEQUENCE`、`LAST-MODIFIED`、`RDATE`；**保留**现网 `export_calendar_ics`（补输出 `RECURRENCE-ID` 与带 `RRULE` 的 `DTSTART;TZID=...`）。
  2. `rrule.rs` + `rrule_expand.rs` 展开核切换为 `rrule 0.14`（复用 `chrono`/`chrono-tz`），放开 `BYWEEKNO`/`BYYEARDAY`/`HOURLY`/`RDATE`/`COUNT > 500`，外层保留 `MAX_OCCURRENCES_PER_EVENT` 与步数熔断，未知参数（如 `RSCALE`）告警降级不回滚整份导入；**100% 保留** `detect_conflicts`、`compute_free_slots`、`density.rs`。
  3. `apps/NSH/src/views/calendar/CalendarIcsDialog.tsx` 新增「选择 `.ics` 文件」按钮，调用现成 `Picker.pickFiles({ multiple: false, filters: [{ name, extensions: ["ics"] }] })` 读取 `first.file` 文本并填入导入框（零 Rust 改动、无需走 `FolderTrustStore`）。
  4. `apps/NSH/src/lib/resourceDeepLink.ts` 补齐 `meetings` 路由分支（匹配 `res?.provider === "meetings" || res?.kind === "meeting"` → `route: "meetings"`），打通 `CalendarEventSidePane` 点击关联会议直达详情。
  5. `tools/repo-lint.mjs` 增加 `aws-lc-rs` 依赖拦截与禁止 LGPL/EUPL/AGPL 违禁 crate 规则。
- **必跑验证与 DoD**：
  - [ ] `cargo test -p fdbase-mod-calendar` 与 `cargo test -p fdbase-server --test e2e_v0_5_cal_meet` 全绿；
  - [ ] 新增回归单测覆盖：Outlook `TZID="(UTC+08:00) Beijing"`、`ATTENDEE;DIR="ldap://..."`、Windows TZID `China Standard Time`、`RECURRENCE-ID` 单实例修改/取消不覆写主日程、`COUNT=1000` 截断不报错；
  - [ ] `cargo tree --manifest-path server/Cargo.toml -i aws-lc-rs` 输出为空；
  - [ ] `make -C apps/NSH check-nsh && make -C apps/NSH test-nsh` 全绿（含 `CalendarIcsDialog` `Picker.pickFiles` 与 `resourceDeepLink` `meetings` 单测）。

### P1a：PG17 `0050` + `fdbase-calendar-sync` + ICS URL 订阅（2–3 天，≤1,400 行）
- **目标**：落地多源聚合底座、PG17 原生同步任务队列与 HTTP(S) ICS URL 订阅引擎。
- **`owned_paths`**：
  - `server/migrations/0050_calendar_multi_source.sql`
  - `server/crates/fdbase-calendar-sync/`（新建 crate，加入 `server/Cargo.toml` members）
  - `server/crates/fdbase-proto/src/dto/calendar.rs`
  - `server/crates/fdbase-mod-calendar/src/{repo.rs,repo_events.rs,service.rs,sync_store.rs}`
  - `server/crates/fdbase-server/src/{routes/calendar.rs,routes/calendar_sync.rs,calendar_sync_worker.rs,state.rs,lib.rs}` + `docs/openapi.json`（`make openapi`）
- **关键改造清单**：
  1. 落盘 `0050_calendar_multi_source.sql`；`repo_events.rs` 升级 `ON CONFLICT (calendar_id, external_uid, COALESCE(recurrence_id, '')) WHERE external_uid IS NOT NULL`；所有事件查询统一追加 `AND source_deleted_at IS NULL`。
  2. 新建 `fdbase-calendar-sync`：实现 `CalendarConnector`、`SyncPlan`（全集 diff + 单条故障隔离 + 消失项标 `source_deleted_at`）、`IcsUrlConnector`（复用 `fdbase-platform::netsec::build_safe_http_client`，支持 `If-None-Match`/`If-Modified-Since` `304` 零解析、多 CDN Fallback、`10 MiB` 流式体上限、最多 3 跳逐跳 SSRF 复验、失败 Stale-while-error 保留旧快照）。
  3. `fdbase-server` 托管 `calendar_sync_worker.rs`（接受 `CancellationToken` + `TaskTracker`）：按 `FOR UPDATE SKIP LOCKED` 领单、写租约 `lease_expires_at`、遇 `429 Retry-After` 做按账户隔离的 Full-Jitter 退避、连续失败累计 `consecutive_sync_failures` 并置 `sync_status = 'error'`。
  4. 升级查询路由支持 `calendar_ids` + `is_visible` 持久化 + `read_only` 写拦截；运行 `make openapi`。
- **必跑验证与 DoD**：
  - [ ] `make smart-fast` 与 `cargo test -p fdbase-calendar-sync -p fdbase-mod-calendar` 全绿；
  - [ ] 集成测试验证：`304 Not Modified` 零写入、断网/500 保留旧日程、主源超时自动切 Fallback CDN、`http://127.0.0.1` / `169.254.169.254` / 私网重定向 100% 拦截、只读日历 `POST/PATCH/DELETE event` 返回 `403`、`RECURRENCE-ID` 单实例覆写正确展开。

### P1b：极简多源 UI + 节假日预设 + `tyme4rs` 农历/调休角标（2 天，≤1,100 行）
- **目标**：在不破坏现有极简日历布局前提下，上线多选显隐、订阅管理与轻量本土农历/休班体验。
- **`owned_paths`**：
  - `apps/NSH/src/views/calendar/{useCalendarController.ts,CalendarTimeCompass.tsx,CalendarManagerDialog.tsx,CalendarMonthGrid.tsx,CalendarWeekView.tsx,CalendarDayView.tsx}`
  - `apps/web/src/hooks/useCalendar.ts`、`apps/web/src/views/CalendarView.tsx`、`apps/web/src/views/calendar/{CalendarManageModal.tsx,CalendarMonthGrid.tsx}`
  - `server/crates/fdbase-mod-calendar/`（按需提供轻接口或 NSH/Rust 复用 `tyme4rs`）与 `plugins/templates/`（声明式节假日 URL Preset JSON）
- **UI 极简铁律**：
  1. **顶栏零新增按钮**：`CalendarToolbar.tsx` 单行克制结构保持不动；所有「新增 ICS 订阅 / 节假日预设 / CalDAV / 本机日历」收进 `CalendarManagerDialog`（分区 Tab：`本地日历 | 订阅与同步 | 节假日与本机`）。
  2. **左栏静默升级多选显隐**：`CalendarTimeCompass.tsx` 底部日历列表改为轻点色点/行切换 `is_visible`（调用 `PATCH /api/v1/calendar/calendars/{id}` 持久化），保留「全部」与「仅看此日历」；正常同步态零徽章噪音，仅 `sync_status = 'error' | 'reauth_required'` 时展示极细琥珀色状态点与 hover 一键重试。
  3. **轻量农历与休/班角标**：引入 `tyme4rs`（MIT）实时计算农历/二十四节气，结合 `holiday-cn`（MIT）计算法定「休/班」角标，仅绘制在月/周/日格子日期角上（可在设置开关），**严禁把 365 天农历写成全天事件灌入 PG17**；内置声明式节假日预设（`holiday-cn` / `china-holiday-calender` 双 CDN Fallback + Apple iCloud 国际节假日只读 URL）。
- **必跑验证与 DoD**：
  - [ ] `make -C apps/NSH fast` 与 Web `typecheck/lint/test` 全绿；
  - [ ] 多选显隐刷新页面后状态持久化；只读订阅日程点击详情自动禁改/禁删；亮/暗双模式视觉走查满足 Tone UI 90/9/1 与零 Emoji 规则。

### P2：开放标准 CalDAV 同步（4–6 天，≤1,400 行）
- **目标**：以开放标准 CalDAV 一次打通 iCloud、Fastmail、Nextcloud 及**官方提供 CalDAV 入口的飞书/钉钉日历**。
- **`owned_paths`**：
  - `server/crates/fdbase-platform/src/netsec.rs`（抽 `SafeTowerConnector`）
  - `server/crates/fdbase-calendar-sync/src/caldav.rs`、`server/crates/fdbase-calendar-sync/Cargo.toml`
  - `server/crates/fdbase-mod-calendar/src/service.rs`、`server/crates/fdbase-server/src/routes/calendar_sync.rs`
  - `apps/{NSH,web}` `CalendarManagerDialog` / `CalendarManageModal`（CalDAV 连接表单：URL + 用户名 + 应用专用密码 + 一键发现日历列表）
- **关键改造清单**：
  1. `netsec.rs` 抽 `SafeTowerConnector`（基于 `hyper 1` + `hyper-rustls` `ring`，零 `aws-lc-rs`），对 RFC 6764 DNS SRV/TXT 发现出的主机与 `.well-known/caldav` 重定向逐跳复验公网 IP。
  2. `fdbase-calendar-sync` 集成 `libdav`（ISC）：实现 `discover_calendars`（RFC 6764）、增量拉取优先 RFC 6578 `sync-collection`（遇 `DAV:valid-sync-token` 失效清空游标回退全量），对不完全支持 RFC 6578 的服务端自动优雅降级为 `PROPFIND getctag` + 单项 `ETag` 比对。
  3. 凭据经 `fdbase-platform::vault::SecretStore` 加密落盘并绑定 `sync_secret_id`（严禁明文入库或入日志）。
  4. **分步开放写入**：先默认只读拉取验证稳定，再按日历显式开启可控双向写回（`PUT`/`DELETE` 强制带 `If-Match: remote_etag` 乐观锁 + `vdirsyncer` 三态冲突检测，双边改动默认标冲突绝不静默丢数据 + 90 天墓碑）。
- **必跑验证与 DoD**：
  - [ ] `cargo tree -i aws-lc-rs` 为空；`cargo test -p fdbase-calendar-sync` 覆盖 Mock CalDAV 的 RFC 6578 增量、`valid-sync-token` 过期回退、`getctag` 降级、412 冲突与删除墓碑；
  - [ ] 实测通过至少 2 类真实 CalDAV 服务（如 iCloud + 飞书 CalDAV / Nextcloud）；PG17 数据库巡检确认无明文密码。

### P3：macOS 原生 EventKit 零 IPC 同步（3–4 天，≤1,200 行）
- **目标**：在 NSH 桌面端零 IPC 聚合 macOS 系统日历（含用户已绑定的本机 iCloud / Exchange / Google 本地同步日历）。
- **`owned_paths`**：
  - `apps/NSH/Cargo.toml`、`apps/NSH/crates/fdbase-nshm/{Cargo.toml,src/lib.rs,src/eventkit.rs,src/events.rs}`
  - `apps/NSH/nsh.json`、`apps/NSH/entitlements/macos-hardened.entitlements`、`apps/NSH/Makefile`
  - `apps/NSH/src/lib/native.ts`、`apps/NSH/src/views/calendar/CalendarManagerDialog.tsx`
  - `server/crates/fdbase-server/src/routes/calendar_sync.rs`（`POST /api/v1/calendar/external/push`）
- **关键改造清单**：
  1. `apps/NSH/crates/fdbase-nshm/Cargo.toml` 在 `[target.'cfg(target_os = "macos")'.dependencies]` 引入 `objc2-event-kit = "0.3.2"`、`objc2 = "0.6"`、`block2`（与 `apps/NSH/Cargo.lock` 已有 `objc2-core-foundation 0.3.2` 零版本分裂）；在 `eventkit.rs` 写 250–400 行安全封装（暴露 `calendar_eventkit_status`、`calendar_eventkit_request_access`、`calendar_eventkit_list_calendars`、`calendar_eventkit_pull_window`，附完整 `///` 文档注释）。
  2. 监听 `EKEventStoreChangedNotification`，经现有 `events.rs` `spawn_event_pump` 发出 `calendar_external_changed` 事件，TSX 端防抖后拉取时间窗增量并批量推送至 `POST /api/v1/calendar/external/push`（`source_kind = 'eventkit_local'`、`read_only = true`）。
  3. 去重键强制使用 `calendarItemExternalIdentifier`（跨设备稳定），叠加 `RECURRENCE-ID` 映射防止跨端重复。
  4. **macOS 权限与签名必改 3 处**：① `apps/NSH/nsh.json` `macos.infoPlist` 补 `NSCalendarsFullAccessUsageDescription` 与 `NSCalendarsUsageDescription`；② `apps/NSH/entitlements/macos-hardened.entitlements` 补 `<key>com.apple.security.personal-information.calendars</key><true/>`；③ `apps/NSH/Makefile` `bundle-macos` 本地开发签名透传 `--entitlements entitlements/macos-hardened.entitlements`（与 `sign-and-notarize-macos.sh` 保持一致）。
- **必跑验证与 DoD**：
  - [ ] `make -C apps/NSH fast` 全绿且 `cargo clippy --workspace --all-targets -- -D warnings` 零警告；
  - [ ] `make -C apps/NSH bundle-macos` 后实机启动验证 macOS 14+ 日历授权弹窗不闪退，勾选系统日历后 3 秒内聚合进 FDBase，修改系统「日历.app」日程自动增量刷新且无重复条目。

### P4：7 合 1 底座闭环 + 第三方闭源 MCP 生态模板（4–5 天，≤1,200 行）
- **目标**：释放 7 合 1 底座复利（日程 ↔ 会议 ↔ 多维表 ↔ ZeroClaw），并按 ADR-0002 合规交付闭源 SaaS 接入配方。
- **`owned_paths`**：
  - `server/crates/fdbase-server/src/routes/`（L1 跨模块协调端点：从日程建会、多维表日历投影同步）
  - `server/crates/fdbase-mod-calendar/src/rrule.rs`（`compute_free_slots` 支持传入调休/节假日工作日覆盖表）
  - `apps/NSH/src/views/{sidepane-panes/CalendarEventSidePane.tsx,calendar/CalendarEventSheet.tsx,tables/TableCalendarView.tsx}` 及对应 Web 视图
  - `plugins/templates/` 或 `plugins/examples/`（纯声明式 `SKILL.md` 与 MCP 接入指南：Google / Outlook / 飞书 `lark-openapi-mcp` / 钉钉 `dingtalk-mcp`）
- **关键改造清单**：
  1. **日程 ↔ 会议双向闭环**：在 `CalendarEventSidePane` / `CalendarEventSheet` 提供「发起会议录音/纪要」按钮，创建 `meeting_records` 时自动写入 `calendar_event_id`、标题、参会人，并将 `fdb://<space_id>/meetings/meeting/<meeting_id>` 写回 `calendar_events.linked_uris`（经 `X-FDBASE-LINKED-URI` 无损导出）。
  2. **日程 ↔ 多维表只读投影（零跨模块耦合）**：在 `data_tables.views_json` 支持可选 `publish_to_calendar: { enabled, date_field_key, title_field_key, color }`，由 `fdbase-server` L1 协调器按需同步为 `source_kind = 'table_projection'` 只读日历（`external_uid = "table:<table_id>:<row_id>"`，`linked_uris = ["fdb://<space_id>/tables/table/<table_id>#row-<row_id>"]`）。
  3. **ZeroClaw 智能增强**：`compute_free_slots` 接入 `holiday-cn` 调休数据区分真实工作日与补班日；提供声明式会前 15 分钟自动简报 `SKILL.md`（聚合关联文档、历史会议纪要与多维表状态）。
  4. **闭源平台合规接入边界**：Google Calendar / Microsoft Outlook（无原生 CalDAV）及飞书/钉钉深度 API（会议室/Webhook）统一经 `fdbase-ext::McpService`（3 次熔断 + `SecretStore` Vault + L1 HITL）或社区外部插件接入；企业行业深定制落位于私有商业 Fit-Out 仓（`fdbase-fitouts`，Layer 4 Fit-Out Pack），绝不反向污染开源主仓。
  5. **二期可选扩展（本期仅留扩展点）**：跨日历 Auto-Block 隐私占位（`calendar_mirror_mappings` + 脱敏模板 + 三道防 Echo Loop 过滤器）待 P2 双向同步稳定后独立切片开启。
- **必跑验证与 DoD**：
  - [ ] `make smart-fast`、`make openapi`、`make test-plugins` 全绿；
  - [ ] E2E 实证：日程一键建会后点击 `linked_uris` 准确跳转会议详情；多维表开启 `publish_to_calendar` 后日期行出现在日历且点击回跳表行；通过 `McpService` 接入外部 Calendar MCP 完成只读查询与经 HITL 审批的日程创建。
