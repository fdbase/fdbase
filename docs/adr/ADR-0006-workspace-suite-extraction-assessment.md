# ADR-0006: 战略冻结办公套件与外部通道模块抽离独立扩展仓架构评估

- **状态**：`Accepted`（已拍板执行方案 B；待合入 `main` 时由 integrator 追加至 `docs/DECISIONS.md` `#27`，见 §7 标准条目）
- **日期**：2026-12-25
- **测绘基线**：`main` commit `a4d6c8a`（全部代码行数、路由数、表清单、耦合点与前端 Chunk 体积均由脚本实测，可 100% 复现核查）
- **关联立宪**：[ARCHITECTURE.md](../ARCHITECTURE.md) · [DECISIONS.md](../DECISIONS.md)（`#19`、`#21`、`#22`、`#24`）· [ADR-0004](ADR-0004-open-enterprise-ontology.md) · [ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md) · [EXTENSION_STANDARD.md](../EXTENSION_STANDARD.md)
- **影响范围**：`server/internal/modules/{conversations,meetings,calendar,projects,agentrooms,channels,cloudassets,kbconnectors}/` · `server/internal/api/*` · `server/internal/compose/*` · `server/internal/bootstrap/*` · `web/src/` · `github.com/fdbase/{plugins,workspace-suite}`

---

## 1. 背景与要解决的问题

随着 [ADR-0004](ADR-0004-open-enterprise-ontology.md)（`DECISIONS #19`）将 FDBase 战略收敛为「开源企业数据本体与行动基座（Open Enterprise Ontology × Supabase）」，以及 [ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md)（`DECISIONS #21`、`#22`、`#24`）落地「七仓拓扑 + 四物种正交定界 + Extension Standard v1」，`fdbase/desktop`、`fdbase/plugins`、`fdbase/templates`、`fdbase/registry`、`fdbase/site` 均已完成外仓拆分。

然而在主仓 `fdbase/fdbase`（基线 `a4d6c8a`）内，仍滞留着 **8 个战略冻结的办公套件与外部通道/连接器模块**：`conversations`、`meetings`、`calendar`、`projects`、`agentrooms`、`channels`、`cloudassets`、`kbconnectors`。它们带来三项实质性架构张力：

1. **主仓体量与默认 Profile 倒挂**：主仓后端 `server/` 全量生产代码 273,250 LOC 中，这 8 个模块（含对应 `api/*` 与专属 `compose/*` 胶水）占 **59,431 生产 LOC（21.8%）**、**120 条 HTTP 路由（112 条进入 OpenAPI，占全库 438 条的 25.6%）** 与 **25 张 PG 表**；前端 `web/src/` 213,361 生产 LOC 中，8 模块专属代码占 **34,821 生产 LOC（16.3%）**（含 `types/*.ts`、关联单测与双语词典后约 41k–45k LOC），打包产物占 **556.7 KiB raw / 161.0 KiB gzip**。且 `server/internal/config/config.go` 默认 `FDBASE_PROFILE` 仍为 `enterprise`，导致裸跑默认启动全量拉起办公套件。
2. **与 `fdbase/plugins` 职责重叠与架构不对称**：7 路外部 IM 通道与 3 路外部知识库连接器已迁入 `fdbase/plugins` 并达标 Extension Standard v1，但 `channels` 内仍残留 3 套进程内内置驱动（飞书/企微/Email，2,332 LOC），`cloudassets` 内仍硬编码 OAuth 云盘/S3/WebDAV 适配器（3,295 LOC），与 `ext-connectors` 及 `fdbase/plugins` 形成双重维护。
3. **`conversations` 内核/UI 混装构成拆仓最大卡点**：`conversations` 被 **33 个外部后端生产文件**直接 `import`——并非因为业务模块需要多人聊天室，而是因为 **Agent 执行内核与工具协议**（`ToolDef`、`ToolInvocation`、`ToolResult`、`RunnerRegistry`、`OnlineComputeNode`、`PiRPCRunner`、`ACPRunner`）全部定义在 `internal/modules/conversations` 内。若不先做内核/UI 精确切分，任何抽离方案都会误伤整个 AI 运行时与全部 13 个 `toolproviders`。

本 ADR 对上述 8 个模块执行**逐模块、逐文件实测测绘**，按 `DECISIONS #24` 与 `ext/wire` v2 给出精确物种归位，并提供 **3 套可供 Maintainer 一句话拍板的清晰选项（方案 A / B / C）** 及前置解锁条件清单。

---

## 2. 实测资产盘点表（`a4d6c8a` 逐模块量化）

### 2.1 全仓基线参照（`a4d6c8a` 实测）

- **后端 `server/` 全量**：生产 Go `506 文件 / 273,250 LOC` · 测试 Go `491 文件 / 196,851 LOC` · SQL 迁移 `39 文件 / 3,421 LOC` · `internal/modules/*` 共 `19` 个内置模块。
- **OpenAPI 契约（`docs/openapi.json`）**：`343` 路径 / `438` 操作（`28` 个 Tag）。
- **前端 `web/src/` 全量**：`522` 文件 · 生产 TS/TSX `213,361 LOC` · 测试 `29,913 LOC`；`web/dist/assets` 共 `461` 个 JS Chunk，总计 `7,836.5 KiB raw / 2,653.9 KiB gzip`（主入口 `index-*.js`：`184.0 KiB raw / 60.9 KiB gzip`）。

### 2.2 八模块核心量化总表

> **统计口径说明**：Go 生产/测试 LOC 按 `internal/modules/<mod>` + `internal/api/<mod>` 精确合并统计（括号内分别为 `modules` + `api`）；HTTP 路由区分 Huma JSON 路由与 `RegisterRaw` 原始/流式路由（`meetings` 的 5 条流式路由同时注册了 OpenAPI 文档，故 OpenAPI Tag 为 27）；Web 生产 LOC 统计该模块独占组件与 API/Lib 文件（不含混装在共享文件内的零散方法、独立 `types/*.ts` 与单测，详见表后附注）；Chunk 体积基于 `a4d6c8a` 同源构建产物实测（gzip level 9）。

| 模块 | Go 生产 LOC (`mod`+`api`) | Go 测试 LOC (`mod`+`api`) | SQL 迁移 (文件/LOC) | HTTP 路由 (Huma+Raw=总) | PG 表清单（共 25 张） | 外键目标 & Go SQL 直访核心表 | Web 生产 LOC (`comp`+`api/lib`) | Web 产物 Chunk (raw / gzip) | 外部 Go 生产 `import` 文件数 |
| :--- | ---: | ---: | :---: | :---: | :--- | :--- | ---: | :---: | ---: |
| **`conversations`** | **14,164**<br>(11,808+2,356) | **7,425**<br>(6,119+1,306) | 2 / 312 | **29**<br>(26+3) | **6**：`conversations`, `conversation_participants`, `agent_runs`, `conversation_messages`, `conversation_groups`, `conversation_thread_reads` | FK→`organizations`, `spaces`, `users`（+自表）；<br>SQL→`spaces`, `users` | **11,325**<br>(10,908+417) | **185.0 / 55.2 KiB**<br>(`HubView`, `HubInspectorPane`) | **33** |
| **`meetings`** | **9,893**<br>(7,706+2,187) | **3,999**<br>(3,152+847) | 3 / 192 | **27**<br>(22+5) | **3**：`meetings`, `meeting_rules`, `meeting_attachments` | FK→`organizations`, `spaces`, `users`（+自表）；<br>SQL→`spaces` | **7,795**<br>(7,281+514) | **120.0 / 35.6 KiB**<br>(`MeetingsView`, `LiveRecorder`, `Modals`, `meeting-utils`) | **11** |
| **`calendar`** | **6,246**<br>(5,316+930) | **1,060**<br>(732+328) | 1 / 181 | **14**<br>(13+1) | **5**：`calendars`, `calendar_events`, `event_occurrences`, `calendar_sync_outbox`, `calendar_reminder_dispatches` | FK→`organizations`, `spaces`, `users`（+自表）；<br>SQL→`spaces` | **5,331**<br>(3,505+1,826) | **80.4 / 21.4 KiB**<br>(`CalendarView`, `CalendarDialogs`, `calendar`) | **6** |
| **`projects`** | **5,448**<br>(4,425+1,023) | **3,776**<br>(3,042+734) | 1 / 105 | **18**<br>(18+0) | **4**：`projects`, `project_members`, `project_links`, `project_memory` | FK→`organizations`, `spaces`, `users`（+自表）；<br>SQL→`spaces`, `users` | **5,372**<br>(4,950+422) | **79.6 / 20.7 KiB**<br>(`ProjectsView`) | **13** |
| **`agentrooms`** | **4,779**<br>(4,209+570) | **2,195**<br>(1,843+352) | 2 / 71 | **8**<br>(8+0) | **1**：`agent_profiles` | FK→`organizations`, `spaces`, `users`；<br>SQL→`spaces` | **589**<br>(589+0¹) | **14.3 / 5.1 KiB**<br>(`AgentRoomWorkbench`) | **11** |
| **`channels`** | **5,918**<br>(5,640+278) | **3,603**<br>(3,272+331) | 1 / 26 | **9**<br>(5+4) | **1**：`im_channels` | FK→`organizations`；<br>SQL→无核心表直查 | **2,122**<br>(2,122+0²) | **35.7 / 9.6 KiB**<br>(`SettingsChannelsTab`) | **7** |
| **`cloudassets`** | **6,697**<br>(6,185+512) | **3,810**<br>(3,300+510) | 1 / 100 | **8**<br>(8+0) | **2**：`asset_stores`, `asset_store_sync_runs` | FK→`organizations`, `spaces`, `users`（+自表）；<br>SQL→`spaces` | **1,191**<br>(1,191+0³) | **24.0 / 6.8 KiB**<br>(`SpacesCloudTab`) | **4** |
| **`kbconnectors`** | **2,951**<br>(2,502+449) | **1,330**<br>(1,024+306) | 1 / 86 | **7**<br>(7+0) | **3**：`kb_connector_bindings`, `kb_connector_documents`, `kb_connector_sync_runs` | FK→`organizations`, `spaces`, `users`（+自表）；<br>SQL→**5 核心表**（`departments`, `space_grants`, `spaces`, `user_identities`, `users`） | **1,096**<br>(767+329) | **17.8 / 6.5 KiB**<br>(`SpacesConnectorsTab`) | **4** |
| **8 模块合计** | **56,096**<br>(47,791+8,305) | **27,198**<br>(22,484+4,714) | **12 / 1,073** | **120**<br>(107+13) | **25 张**（零跨积木 FK） | 仅触碰 L1 共享核心表（`sql_ownership_lint_test` 零豁免） | **34,821**<br>(31,313+3,508) | **556.7 / 161.0 KiB** | — |

**附注（关联胶水、共享文件与完整体量补充）**：
1. **后端专属 `compose/*` 胶水**：共 `12` 个生产文件 / **3,335 LOC**（`meetingswire/wire.go` 229、`providers/{agentrooms,calendar,conversations,meetings,projects}.go` 741、`toolproviders/{calendar,conversations,meetings,projects}.go` 1,315、`aiwiring/{rooms_runner,context_pack}.go` 1,050），计入后 8 模块后端总生产代码为 **59,431 LOC**（占 `server/` 全量 21.8%），含测试后超 **86,629 Go LOC**。
2. **前端共享文件与附属资产**：
   - ¹ `agentrooms` API 客户端混在 `web/src/api/hub.ts`（约 28 行）；² `channels` API 客户端混在 `web/src/api/settings.ts`（约 22 行）；³ `cloudassets` API 客户端混在 `web/src/lib/api-data.ts`（约 8 行）。
   - `calendar` 的 `web/src/lib/calendar-grid.ts`（771 LOC）同时被核心表格模块的 `TablesCalendarView.tsx` 与 `table-calendar-utils.ts` 复用，**不可随 `calendar` 直接删除**；仅 `ext-calendar-grid.ts`（800 LOC）为 `calendar` 独占。
   - 专属 TypeScript 类型定义 `web/src/types/{hub,meetings,calendar,projects}.ts` 共 **1,051 LOC**；关联单测（`web/src/__tests__/` 中 7 个文件）共 **4,436 LOC**；双语词典 `en.ts` / `zh-CN.ts` 中 `hub.*`（215 键）、`projects.*`（101 键）、`meetings.*`（80 键）及部分 `settings.*`/`vault.*` 键约占 ~1,000–1,500 LOC（总计前端可剥离体量约 **40k–45k LOC**）。
3. **Raw / Streaming 路由精确明细（共 13 条）**：
   - `conversations`（3）：`POST /_internal/cluster/run-cancel`（`ha.InternalRunCancelPath`）、`GET /api/v1/conversations/{id}/events`、`GET /api/v1/conversations/{id}/stream`；
   - `meetings`（5）：`POST /api/v1/spaces/{slug}/meetings/transcribe`、`GET|POST /api/v1/meetings/{id}/audio`、`POST /api/v1/meetings/{id}/attachments`、`GET /api/v1/meetings/{id}/export`；
   - `calendar`（1）：`GET /api/v1/calendar/calendars/{id}/export.ics`；
   - `channels`（4）：`GET /api/v1/ext/channels/{slug}/ws`、`GET /api/v1/channels/plugins/{slug}/ws`、`POST /api/v1/channels/plugins/{slug}/events`、`POST /api/v1/ext/channels/{slug}/events`。

### 2.3 四大精确耦合点清单（`a4d6c8a` 实测）

#### (1) `arch_boundary_test.go` — `l3APICrossModuleImportAllowlist`
全仓剩余 **12 条** shrink-only L3 API 跨模块豁免边中，**6 条（50%）直接由本次评估的 8 个模块产生**（参见 [arch_boundary_test.go](../../server/internal/arch_boundary_test.go#L424-L437)）：
1. `internal/api/agentrooms -> internal/modules/conversations`（双向强绑定）
2. `internal/api/conversations -> internal/modules/agentrooms`（双向强绑定）
3. `internal/api/meetings -> internal/modules/kb`（音频文件读取与上传直调 VFS）
4. `internal/api/meetings -> internal/modules/projects`（项目权限检查与关联）
5. `internal/api/meetings -> internal/modules/tables`（会议行动项推送多维表）
6. `internal/api/projects -> internal/modules/kb`（项目上下文检索与文件引用）

> 另：`sql_ownership_lint_test.go` 已保持 **0 条跨积木 SQL 豁免、0 条跨积木物理 FK**，8 模块全部 25 张表均已纳入 `knownDomainTables` SSOT（参见 [sql_ownership_lint_test.go](../../server/internal/sql_ownership_lint_test.go#L79-L208)）。

#### (2) `aiwiring.Deps` God Struct（[ai_wiring.go](../../server/internal/compose/aiwiring/ai_wiring.go#L33-L64)）
当前结构体共有 **26 个字段**（1 个 `mu sync.RWMutex` + **25 个导出字段**，含 2 个 Resolver 回调、1 个 `DataDir` 与 22 个内核/模块服务指针），其中 **6 个字段与 1 个绑定方法**直接硬绑目标模块：
- 硬绑 `conversations`（4 字段）：`ConvStore`、`ConvHub`、`PiRunner`、`RunnerRegistry`
- 硬绑 `projects` / `meetings`（2 字段）：`ProjectsSvc`、`MeetingsSvc`（经 `AttachModules(projectsSvc, meetingsSvc, workflowsSvc, devStudioSvc)` 注入）
- 关联胶水：`aiwiring/rooms_runner.go`（635 LOC，硬绑 `conversations` + `agentrooms`）、`aiwiring/context_pack.go`（415 LOC，硬绑 `conversations` + `projects`）、`toolproviders/resolve.go`（216 LOC，硬绑 `conversations` + `meetings` + `projects`）。

#### (3) `bootstrap/` 组合根与 `compose/` 运行时耦合点
虽然 [router.go](../../server/internal/bootstrap/router.go) 已通过 Cordis `Token[T]` 实现零 `internal/modules/*` 直接导入，但以下 6 处 `bootstrap/` 文件与 1 处 `workflowexec` 仍存在编译期强耦合：
- **编译期全量清单**：[profiles.go](../../server/internal/bootstrap/profiles.go)（`KnownBuiltinModuleMigrations` + `ResolveEnabledBuiltinModules`）、[migrate.go](../../server/internal/bootstrap/migrate.go)（`moduleMigrators`）、[plugins.go](../../server/internal/bootstrap/plugins.go)（`Cap*` Tokens + `DefaultModuleRegistrar` + `resolveToolSpaceSlug`）静态导入全部 8 个模块。
- **`daemon.go` 热路径硬编码**：[daemon.go](../../server/internal/bootstrap/daemon.go) 中 `channelsSvc` / `wsHub` 在 `BootDaemon` 中先于 Cordis 容器手工构建（L361–L383），并直接绑定 `subscribeChannelApprovalCards`（L382）与 `UpdateService.NoticeCallback -> channelsSvc.BroadcastSystemNoticeCard`（L440–L450）；`buildComputeNodeHub` 直接使用 `conversations.OnlineComputeNode`（L536）；`attachDesktopMirroredRunBridge` 直接依赖 `conversations.PGStore` / `Hub`（L594）；`aiDeps.AttachModules` 显式传入 `projectsSvc`、`meetingsSvc`（L411）。
- **`runtime_helpers.go`**：[runtime_helpers.go](../../server/internal/bootstrap/runtime_helpers.go) 中 `BuildPiRPCRunner`（L155）、`RegisterServerACPRunners`（L212）、`ChannelApprovalAdapter`（L494）、`ChannelInboundAdapter`（L543）强绑 `conversations` 与 `channels`。
- **跨 Slice 隐式钩子**：[slices_foundation.go](../../server/internal/bootstrap/slices_foundation.go) 中 `sliceConversations` 直调 `apiprojects.CheckProjectIDAccess`；[slices_vertical.go](../../server/internal/bootstrap/slices_vertical.go) 中 `sliceCollab` 直调 `apiprojects.CheckCollabURIProjectAccess` 与 `CapConversationsService`/`CapMeetingsService`/`CapProjectsService`；`sliceMeetings` 直调 `apiprojects.CheckProjectAccess`；**`sliceCloudAssets` 反向侵入 `kb.VFSService`**（L552 `vfsSvc.SetCloudAssetFetcher(svc)`）并直接向 `QueueRefinery` 投递 `kb.refine_file` Job。
- **`workflowexec/executor.go`（746 LOC）**：核心 `fde` 模块 `workflows` 的执行器直接 `import` 了 `conversations`（Agent 步骤创建 DM 会话执行）、`agentrooms`（`ExtractTargetNodeSlug` 与 AgentProfile 解析）和 `channels`（通知步骤广播卡片）。

#### (4) 前端 `builtin-plugins.ts` 与跨视图耦合点
- [builtin-plugins.ts](../../web/src/shell/builtin-plugins.ts)：静态注册了 4 个顶级壳插件（`builtin:hub`、`builtin:projects`、`builtin:meetings`、`builtin:calendar`）共 12 个 Slot，同时在 `builtin:spaces` 内嵌了 `spaces.kb-connectors` 右栏 Slot（L714–L724）及 `uriProviders: ["cloud", "cloudassets"]`（L690）。
- **4 处跨视图直接引用**：
  1. `web/src/components/SettingsView.tsx` 直接懒加载 `SettingsChannelsTab`；
  2. `web/src/components/spaces/SpacesRightCanvas.tsx` 直接懒加载 `SpacesCloudTab` 与 `SpacesConnectorsTab`；
  3. `web/src/components/MobileCaptureSheet.tsx`（L16）直接静态导入 `@/components/meetings/meeting-utils` 的 `formatMsToTimecode`（即使 `meetings` 被禁用也产生编译期依赖）；
  4. `web/src/components/tables/TablesCalendarView.tsx` 与 `table-calendar-utils.ts` 共享 `web/src/lib/calendar-grid.ts`（771 LOC）。
- **已具备的运行时门禁**：[profile-gating.ts](../../web/src/shell/profile-gating.ts) 已为 `base` / `fde` 实现运行时导航与槽位裁剪，但所有懒加载 Chunk 仍随主仓编译打包进入 `web/dist/assets`。

---

## 3. 按 DECISIONS #24 与 `ext/wire` v2 的分类定性

结合 [EXTENSION_STANDARD.md](../EXTENSION_STANDARD.md)（`DECISIONS #24`「一物一插件 + 拒绝 N 合 1 大杂烩」）与 `ext/wire` v2 总线能力，8 个模块**不能一刀切打包进同一个仓库**，必须精准切分为 **三类完全不同的架构物种**：

```mermaid
flowchart LR
    M["8 个冻结模块（56,096 Go Prod LOC）"] --> G1["类 1：外部连接器与通道网关"]
    M --> G2["类 2：垂直办公应用套件"]
    M --> G3["类 3：conversations 混合体（必须先切分）"]

    G1 --> CH["channels: 迁出 3 个内置驱动至 fdbase/plugins；保留薄网关"]
    G1 --> CA["cloudassets: 迁出 OAuth 云盘至 fdbase/plugins；S3/WebDAV 收口至 ext-connectors"]
    G1 --> KB["kbconnectors: 保留为 fde 宿主侧 ACL 镜像协调器（勿迁入办公套件）"]

    G2 --> WS["meetings + calendar + projects + agentrooms -> fdbase/workspace-suite"]

    G3 --> K["Agent Execution Kernel（~5.1k LOC）-> 留主仓底座"]
    G3 --> UI["多人频道/DM/未读/Hub UI（~9.1k Go + 11.3k Web）-> 迁入 fdbase/workspace-suite"]
```

### 3.1 类 1：外部连接器与通道插件（`channels`、`cloudassets`、`kbconnectors`）

| 模块 | 内部真实构成（实测） | 与 `fdbase/plugins` / `ext-connectors` 的关系 | 推荐最终归位 |
| :--- | :--- | :--- | :--- |
| **`channels`**<br>(5,918 Go LOC) | **两半混合**：<br>① **2,332 LOC 遗留进程内驱动**（`drivers_builtin.go` 1,082 + `transport_feishu.go` 355 + `transport_wecom.go` 355 + `transport_email_xoauth2.go` 540）；<br>② **3,586 LOC 通道网关控制面**（`im_channels` 凭据表、Reverse WS `/api/v1/ext/channels/{slug}/ws`、HMAC Webhook、审批卡/升级通知广播）。 | 7 路 IM 通道（钉钉/微信/Slack/Telegram/Discord/WhatsApp/Teams）已按 #24 单插件化迁入 `fdbase/plugins`；主仓残留的飞书/企微/Email 3 路内置驱动直接违背 `ARCHITECTURE.md` §2.3「全平权 `channel-*`」与 #24「一物一插件」。 | **分拆处理**：<br>1. 将飞书、企微、Email 3 个驱动迁出为 `fdbase/plugins/{channel-feishu,channel-wecom,channel-email}`（Tier C 独立二进制 `.fdbpkg`）；<br>2. 通道控制面瘦身为 ~1.5k–2k LOC 纯协议网关（长期将 Reverse WS 收口进 `ext/wire` v2，审批/通知广播改为订阅 `CloudEvents`），作为 `fde` 可选组件留在主仓或按 Build Tag 裁剪。 |
| **`cloudassets`**<br>(6,697 Go LOC) | **3,295 LOC 厂商硬编码适配器**（`adapter_oauth_cloud.go` 1,558 含 Google Drive / Feishu Drive / OneDrive / SharePoint；`adapter_s3.go` 1,112；`adapter_webdav.go` 625）+ **3,402 LOC 同步编排与 VFS 写回**。 | 与 `ADR-0004` 新建的 `modules/connectors`（`fdbase.connector/v1` 已声明 `s3`/`webdav`/`wire_sidecar` 驱动）高度重叠；且把 4 家网盘 OAuth 代码硬编在主二进制内违背 #24。 | **拆解消化（不迁入 `workspace-suite`）**：<br>1. Google Drive / Feishu Drive / OneDrive-SharePoint 按「一物一插件」迁入 `fdbase/plugins/connector-*`（走 `ext/wire` v2 + `fdbase.connector/v1`）；<br>2. 通用 S3/WebDAV 文件映射合并到 `modules/connectors` 复用 `CapCloudFileWriter`；待迁移完后整包退役 `modules/cloudassets`。 |
| **`kbconnectors`**<br>(2,951 Go LOC) | **0 行厂商业务代码**！纯粹是 `cap.kb.connector/v1` 的**宿主侧同步与 ACL 镜像协调器**（`service.go` 1,783 + `acl_mirror.go` 440 + `plugin.go` 279 + `api` 449），通过 `ext/wire` v2 调度已迁入 `fdbase/plugins` 的 3 款外部知识库插件（飞书文档/Notion/Confluence）。 | **与 `fdbase/plugins` 互补而非重叠**！`acl_mirror.go` 需直接查询 L1 核心身份表（`users`, `user_identities`, `departments`, `spaces`, `space_grants`）执行外部 ACL 权限交集计算。 | **严禁迁入 `workspace-suite`！**<br>应**留在主仓 `fde` Profile**（长期可与 `modules/connectors` 合并为统一的企业数据源与知识连接器控制面），严禁把它当作进程外办公套件剥离，否则将丧失 L1 身份表零延迟 ACL 交集能力。 |

### 3.2 类 2：垂直办公应用套件（`meetings`、`calendar`、`projects`、`agentrooms`）

这 4 个模块合计 **26,366 Go 生产 LOC + 11,030 Go 测试 LOC + 67 条 HTTP 路由 + 13 张专属 PG 表 + 19,087 Web 生产 LOC（294.3 KiB raw / 82.8 KiB gzip）**，均属于典型的垂直协同办公应用，完全不在 `base` / `fde` 数据本体基座边界内：

| 模块 | 抽离可行性评级 | 依赖特征与 `ext/wire` v2 适配要点 |
| :--- | :---: | :--- |
| **`calendar`** | 🟢 **最干净（首选样板）** | **0 条 L3 API Allowlist 边**，仅 6 个外部 Go 导入文件；5 张表完全自包含。唯一前端注意点：`web/src/lib/calendar-grid.ts`（771 LOC）须留在主仓共享供 `TablesCalendarView` 使用，仅迁出 `CalendarView`、`components/calendar/*` 与 `ext-calendar-grid.ts`。 |
| **`meetings`** | 🟡 **中等（需解 3 条 Allowlist）** | 3 张自包含表，但 `api/meetings` 直接依赖 `modules/{kb,projects,tables}`（3 条 Allowlist）且有 5 条流式音视频/导出路由；前端 `MobileCaptureSheet.tsx` 需解除对 `meeting-utils.ts` 的静态导入。迁出后通过主仓 OpenAPI（上传音频到 VFS、写入多维表）+ `ext/wire` v2 注册 Tool/Search/Resolver + L2 iframe/Tone IR 槽位挂载。 |
| **`projects`** | 🟡 **中等（需拆 `context_pack` 回调）** | 4 张自包含表，1 条出向 Allowlist（`api/projects -> modules/kb`），但存在**反向消费**：`conversations`/`collab`/`meetings` 在 `bootstrap` 阶段调用 `apiprojects.CheckProjectIDAccess` / `CheckCollabURIProjectAccess`，且 `aiwiring/context_pack.go`（415 LOC）拼装项目上下文包。抽离前须将项目权限校验收口为 `ext/contracts` 中的窄接口/Resolver 协议。 |
| **`agentrooms`** | 🔴 **依赖 `conversations` 切分** | 仅 1 张表（`agent_profiles`）和 589 LOC 前端，但与 `conversations` 存在**双向 Allowlist 死锁**（`api/agentrooms <-> modules/conversations`），且 `aiwiring/rooms_runner.go`（635 LOC）与 `workflowexec` 强依赖它。**必须与 `conversations` 办公聊天层一并抽离**，并将 `workflowexec` 的 AgentProfile 查询收口为可选 `contracts.AgentProfileProvisioner` 接口（已有原型于 `ext/contracts/synergy_bridges.go`）。 |

**扩展仓形态与 #24 合规说明**：若未来物理抽离至 `github.com/fdbase/workspace-suite`，为遵守 `DECISIONS #24`「拒绝 N 合 1 大杂烩」并兼顾套装体验，仓库采用**合集仓 + 独立子插件目录**（同 `fdbase/plugins` 模式）：
- 仓库内拆分独立目录：`calendar/`、`meetings/`、`projects/`、`hub-chat/`（含 `agentrooms` 编排能力），各自具备独立的 `fdbase-extension.json`、`icon.svg`、`README.md`、`README.zh-CN.md` 与 `app_<slug>` 独立二进制（2 档 Tier C `.fdbpkg`）或 OCI 镜像（3 档 Tier D），管理员可按需单个勾选安装，亦可一键安装官方 `workspace-suite` 推荐组合。

### 3.3 类 3：`conversations` 的外科手术级切分刀法（最核心架构决策）

实测表明，`conversations`（11,808 `modules` LOC + 2,356 `api` LOC = 14,164 Go 生产 LOC）被全仓 **33 个外部生产文件**导入，其中 **23 个文件（70%）根本不需要聊天室或 IM 会话**，仅消费其**Agent 执行引擎与工具契约类型**！

精确文件级切分边界如下：

| 切分半身 | 精确文件清单（实测 LOC） | 数据表归属 | 归位目标与理由 |
| :--- | :--- | :--- | :--- |
| **左刀：Agent Execution Kernel（留主仓底座）** | • `runner.go`（674）：`AgentRunner` / `RunnerRegistry` / `spacePolicyCtxKey`<br>• `runner_gateway.go`（1,633）：`GatewayRunner` + **`ToolDef` / `ToolInvocation` / `ToolResult` / `CitationRef` / `CallerIdentity` / `ToolExecutor`**（13 个 `toolproviders` 全量依赖）<br>• `pi_runner.go`（1,322）：`PiRPCRunner`（`RunToken` + 双 UID `10002` + `os.Root` 沙箱）<br>• `acp_runner.go`（959）：`ACPRunner`（BYOK ACP + HITL 挂起）<br>• `remote_runner.go`（241）：`RemoteNodeRunner`（对接 `clusterbridge` 与 `fdbase/desktop` `edge/`）<br>• `compaction.go`（253）：上下文压缩<br>• 从 `service.go` / `store.go` 剥离出的极薄 **Headless Agent Run API**（约 ~600–800 LOC：创建/取消/急停无头运行、读取 `agent_runs` 轨迹，支撑 `workflows` Agent 节点与 `Ontology` Action 执行）<br>**小计：约 5,082–5,800 Go 生产 LOC** | **`agent_runs`**（执行轨迹、RunToken 关联、Cost/Abort/KillSwitch 审计） | **永久留主仓**（迁入 `server/internal/ext/agentkit` 或 `internal/runtime/agent`；纯类型 `ToolDef`/`ToolInvocation`/`OnlineComputeNode` 沉入 `internal/ext/contracts`）。<br>**理由**：`workflows`、`mcp`、`clusterbridge`、`toolproviders`、`apifabric`（`CapRuntimeLister`）与 HA Kill-Switch 均为 L1/L2/FDE 核心基建，严禁反向依赖外部办公插件。 |
| **右刀：重型多人办公 Chat / Channels / DM / Hub UI（可抽离）** | • `store_channels.go`（686）+ `api/conversations/channels_routes.go`（913，12 条群组/成员/已读路由）<br>• `room_bridge.go`（545，`PGRoomBridge`）+ `project_bridge.go`（111）<br>• `hub.go`（624，多端 SSE 广播中心）+ `dsar_hook.go`（132）<br>• `store.go`（2,109）、`service.go`（1,523）、`types.go`（781）、`api/conversations/routes.go`（1,443）中的多人频道/DM/置顶/可见性交集（`DECISIONS #20`）逻辑<br>• 前端：`HubView.tsx` + `components/hub/*` + `api/hub.ts`（**11,325 Web 生产 LOC**，**185.0 KiB raw / 55.2 KiB gzip**）<br>**小计：约 8,300–9,000 Go 生产 LOC + 11,325 Web 生产 LOC** | **`conversations`**、**`conversation_participants`**、**`conversation_messages`**、**`conversation_groups`**、**`conversation_thread_reads`**（5 张表） | **可编译期裁剪或物理迁入 `fdbase/workspace-suite/hub-chat`**，通过主仓 Headless Agent Run API + SSE 网关驱动 AI 回复，彻底解除 `base`/`fde` 底座对办公 Chat UI 的绑架。 |

---

## 4. 三套可供 Maintainer 拍板的决策选项与利弊对比

### 方案对比总览

| 维度 | **方案 A（推荐 · 渐进解耦 + 编译期裁剪）** | **方案 B（彻底拆仓 · 极净微核）** | **方案 C（现状冻结 · 仅收口 Profile）** |
| :--- | :--- | :--- | :--- |
| **一句话策略** | **先拆连接器冗余壳进 `fdbase/plugins` + Go Build Tags (`-tags workspace`) & `VITE_FDBASE_PROFILE` 零拆仓编译期裁剪**；等 `ext/wire` v2 跑稳再物理迁出 4+1 办公套件。 | **立即新建 `github.com/fdbase/workspace-suite`**，将 4 个办公套件 + `conversations` Chat 层物理迁出为外部 Tier C/D `.fdbpkg`，同步将通道/云盘迁入 `fdbase/plugins`。 | **物理单仓完全不动**，仅将默认 `FDBASE_PROFILE` 从 `enterprise` 切换为 `fde`（或 `base`），靠既有 `profile-gating.ts` 与 CI 门禁锁死办公套件只修 Bug。 |
| **主仓源码瘦身** | 近期瘦身 **~9.0k Go LOC**（3 内置通道 + `cloudassets`）+ 精简构建产物（`-tags` 瘦身二进制 ~50k Go / 前端 ~32k Web）；远期等价方案 B。 | 一步到位主仓净瘦身 **~48k–54k Go 生产 LOC（含测试 ~75k）+ ~33k–42k Web LOC**（保留 `conversations` 内核 5.1k 与 `kbconnectors` 3.0k）。 | **0 LOC 源码瘦身**；仅运行态默认不启动。 |
| **对存量客户升级影响** | **零停机、零数据迁移风险**；同一仓库出两档制品（`fdbased-fde` 精简包 + `fdbased-full` 全量包），老客户无感。 | **中等风险**：需执行 PG 迁移所有权交接（绝不 `DROP TABLE`）、多进程部署编排变更与前端 L2 槽位重构。 | **最小变更**：仅老客户升级需显式配置 `FDBASE_PROFILE=enterprise` 保留办公入口。 |
| **工程投入周期** | **Phase 1（1–2 周）即可交付精简二进制与前端**；Phase 2 按节奏解耦 `aiwiring.Deps` / `conversations` 内核，无强行锁窗期。 | **4–6 周高强度改造**（需先完成全部前置解耦 + 补齐 `ext/wire` v2 文件流/SSE 代理 + 外部仓 CI/发布流水线 + 全链路 E2E）。 | **1–2 天**（改默认值 + 补冻结门禁测试）。 |
| **CI 速度与多 Agent 摩擦** | `fde` 精简编译/测试更快，无跨仓 PR 联调税；连接器回归 `fdbase/plugins` 独立发版。 | 长期主仓最极简、CI 极速；但短期跨两仓同步协议演进（尤其 `conversations` SSE & `meetings` 音频流）维护成本高。 | 83k Go 测试与 35k Web 源码持续拖累主仓编译、lint 与 AI 上下文噪音；3 路内置通道与 `cloudassets` 债务永久残留。 |
| **架构纯洁度（对齐 #19/#21/#24）** | **高**（两步达到 100% 纯净，且第一步即消除 #24 违规与产物膨胀）。 | **最高**（一步到位物理隔离，主仓 100% 纯数据本体基座）。 | **低**（仅隐藏 UI，核心二进制与代码仓仍呈「办公全家桶」形态）。 |

---

### 4.1 方案 A 详细设计（推荐渐进路径 · 最小风险）

1. **Step A1（连接器归位 `fdbase/plugins` — 消除 #24 不对称）**：
   - 将 `channels` 内 3 个进程内驱动（`transport_feishu.go`、`transport_wecom.go`、`transport_email_xoauth2.go`、`drivers_builtin.go`，2,332 LOC）按「一物一插件」迁入 `fdbase/plugins/{channel-feishu,channel-wecom,channel-email}`；主仓 `channels` 瘦身为纯 Reverse WS / Webhook 网关；
   - 将 `cloudassets` 的 OAuth 云盘驱动（Google Drive / Feishu Drive / OneDrive）迁入 `fdbase/plugins/connector-*`，通用 S3/WebDAV 文件映射并入 `modules/connectors`，退役 `modules/cloudassets`（净减 6,697 Go + 1,191 Web LOC）；
   - `kbconnectors`（2,951 Go LOC）明确定性为 `fde` 宿主侧 ACL 镜像协调器留在主仓，后续并入 `modules/connectors`。
2. **Step A2（编译期零拆仓裁剪 — Go Build Tags + Vite Profile）**：
   - 后端引入 Go Build Tag `workspace`（默认构建仅编入 `base`/`fde` 核心模块；`-tags workspace` 编入 `meetings`/`calendar`/`projects`/`agentrooms` 与 `conversations` Chat 层）：
     - 在 `server/internal/bootstrap/` 中将 `slices_vertical.go` / `profiles.go` / `migrate.go` 中的办公套件注册抽离到 `slices_workspace_enabled.go`（`//go:build workspace`）与 `slices_workspace_stub.go`（`//go:build !workspace`）；
     - 同步完成前置解耦（`conversations` 内核/UI 切分、`aiwiring.Deps` 瘦身、6 条 L3 API Allowlist 清零），使 `!workspace` 编译完全不链接任何办公套件代码！
   - 前端引入 `VITE_FDBASE_PROFILE=base|fde|workspace`：
     - 利用 Vite 静态死代码消除（`import.meta.env.VITE_FDBASE_PROFILE` 配合虚拟模块或条件插件注册表），在 `base`/`fde` 构建时彻底不产出 `HubView`、`MeetingsView`、`CalendarView`、`ProjectsView`、`AgentRoomWorkbench` 等 **~480 KiB raw / ~138 KiB gzip** 的办公套件 Chunk；
     - `Dockerfile` 产出标准轻量镜像 `fdbase:latest`（`fde` 无办公套件）与可选 `fdbase:workspace` 全量镜像。
3. **Step A3（条件触发物理拆仓）**：
   - 当 `ext/wire` v2 补齐**流式二进制上传/下载代理（音频/附件）与长连接 SSE 透传**，且 L2 前端支持**独立微前端/外部 ESM 或稳定 L2 iframe RPC 路由挂载**后，可直接把 `//go:build workspace` 目录整体 `git subtree split` 迁入 `github.com/fdbase/workspace-suite`——因为 Step A2 已用编译器强制验证了**零隐藏耦合**，届时物理拆仓几乎零返工。

---

### 4.2 方案 B 详细设计（彻底拆仓 · 极净微核）

若 Maintainer 拍板直接执行彻底物理拆仓，新建公开仓 **`github.com/fdbase/workspace-suite`**（遵循 `DECISIONS #24` 采用子目录独立插件：`hub-chat/`、`meetings/`、`calendar/`、`projects/`），同时按 Step A1 将通道/云盘迁入 `fdbase/plugins`（主仓保留 `conversations` Agent Execution Kernel ~5.1k LOC 与 `kbconnectors` ~3.0k LOC）：

#### 主仓净瘦身测算（精确可复现）
- **Go 生产 LOC 削减**：`meetings`(9,893) + `calendar`(6,246) + `projects`(5,448) + `agentrooms`(4,779) + `cloudassets`(6,697) + `channels` 3 驱动(2,332) + `conversations` Chat 层(~9,082) + 专属 `compose/*` 胶水(3,335) ≈ **47,812 Go 生产 LOC**（若连同 `channels` 网关整体边车化达 **~51,398 Go 生产 LOC**，含单测合计削减 **~74k–78k Go LOC**）。
- **Web LOC 削减**：专属组件与 API/Lib（扣除 `calendar-grid.ts` 771 LOC 与 `kbconnectors` 1,096 LOC）= **32,954 Web 生产 LOC**（含 `types/*.ts` 1,051 + 关联单测 4,140 + 双语词典 ~1,500，合计削减 **~39.6k–45k Web LOC**；JS 产物净减 **~539 KiB raw / ~154 KiB gzip**）。

#### 四阶段零停机迁移 SOP
1. **Stage 0（契约解耦与前置清偿，主仓内完成）**：
   - 完成第 5 章全部 6 项前置解锁条件（切分 `conversations` 内核/UI、拆解 `aiwiring.Deps`、清零 6 条 L3 API Allowlist、剥离 `MobileCaptureSheet`/`workflowexec`/`collab` 硬编码）；
   - 在 `ext/wire` v2 扩展**流式 HTTP 透传/反向代理原语**（支撑 `meetings` 音视频分片与 `conversations` SSE），并在 L2 `ui-manifest` 扩展全页导航路由托管契约。
2. **Stage 1（保历史建仓与黑盒构建）**：
   - 在 `github.com/fdbase/workspace-suite` 建立多子插件仓，严格仅依赖公开 `github.com/fdbase/fdbase/server/pkg/extsdk`、OpenAPI 3.1 与 `fdbase-conformance`，产出分架构 2 档 `.fdbpkg`（Go 静态二进制 + 内嵌前端静态包）与 3 档 OCI 镜像，并经 `fdbase/registry` Ed25519 签名上架。
3. **Stage 2（双轨灰度与存量零停机切换）**：
   - 主仓发布过渡版本（`v0.x`）：内置办公套件标记 `Deprecated`，支持通过 `FDBASE_PATCH_FILE` 逐模块禁用内置版本并无缝挂载同 Slug 外部 `workspace-suite` 插件；
   - Docker Compose / Helm 提供 `--profile workspace` 边车编排模板，实现 1 条命令切换。
4. **Stage 3（主仓物理移除与永久棘轮封版）**：
   - 发布下一个 Minor/Major 版本物理删除主仓内对应 `internal/modules/*`、`internal/api/*`、`web/src/components/*`；
   - 在 `arch_boundary_test.go` 新增禁止办公套件回流主仓的白名单棘轮，验证全量 `-race` 测试与 `fdbase-conformance` 全绿。

#### PG 存量表平滑接管方案（严守「绝不 `DROP TABLE`」铁律）
针对存量实例已落库的 **20 张办公套件表**（`conversations` 5 张聊天表 + `meetings` 3 + `calendar` 5 + `projects` 4 + `agent_profiles` 1 + `asset_stores` 2，注意 `agent_runs` 与 `kb_connector_*` 3 张留主仓，`im_channels` 1 张留通道网关）：
1. **绝不 `DROP TABLE`、绝不强制物理搬表**：升级到瘦身版主仓后，既有 `public` Schema 下的历史数据表原封不动保留；主仓 `storage/schema_guard.go` 将已迁出模块的 `module_schema_migrations` 记录标记为 `external_owned`，跳过内置兼容拦截而不删除历史行。
2. **双模式接管策略（存量 vs 全新安装）**：
   - **全新安装**：`workspace-suite` 边车插件严格遵循 [ADR-0003](ADR-0003-layer4-turnkey-fitout-standard.md) 规范，在独立 `app_workspace_*` PG Schema + 独立受限 PG Role 下初始化新表，零污染 `public` Schema；
   - **存量升级接管**：提供幂等 CLI 迁移工具 `fdbase migrate-adopt-external --plugin <slug>`，在单事务锁下将历史表通过 `ALTER TABLE public.<tbl> SET SCHEMA app_<slug>` 零拷贝转移归属（秒级元数据操作，不重写物理数据页；并移除指向 `public.{organizations,spaces,users}` 的物理 FK 改为逻辑 UUID + 索引，由主仓 Space 删除 `CloudEvents` 异步清理），随后把 `app_<slug>` Schema 授权给边车专属 PG Role。
   - **回滚保障**：若切流后发现兼容问题，仅需停止边车并将表 `SET SCHEMA public` 恢复原位即可秒级回退，全程零数据丢失。

#### 方案 B 风险矩阵

| 风险项 | 概率 | 影响 | 缓解措施 |
| :--- | :---: | :---: | :--- |
| **`meetings` 大音频流 / `conversations` SSE 经 Sidecar 转发延迟与断连** | 高 | 高 | 音频上传走 S3/LocalCAS 预签名直传（不经 JSON-RPC 内存缓冲）；SSE 采用反向代理透传而非 JSON-RPC 逐帧封装。 |
| **`public` 表转 Schema 时与存量未升级备份脚本/SQL 查询冲突** | 中 | 中 | `Core BackupManager` 全库 `pg_dump` 天然包含 `app_*` Schema；过渡期可创建只读兼容性 View 并在升级前执行 `--migrate-check` 预检。 |
| **前端体验割裂（L2 iframe 样式/暗黑模式/快捷键/路由同步失真）** | 高 | 中 | 统一透传 Tone UI CSS Token、主题信号与 `fdb://` 导航 RPC，或允许官方可信套件通过签名 ESM 微应用包挂载同源渲染。 |
| **双仓联调吞吐下降（`extsdk` 每次微调需发版再升外仓）** | 中 | 中 | 冻结 `extsdk` v1/v2 向后兼容契约；采用 `fdbase-conformance` 黑盒契约测试替代源码耦合。 |

---

### 4.3 方案 C 详细设计（现状冻结 · 仅收口 Profile）

- **改动极小**：仅将 `server/internal/config/config.go:345` 默认 `FDBASE_PROFILE` 从 `enterprise` 切换为 `fde`（保留 `FDBASE_PROFILE=enterprise` / `workspace` 环境变量兼容），同步在 `arch_boundary_test.go` / `component-budget.test.ts` 对 8 个模块加「只缩不增 LOC 冻结棘轮」。
- **局限与为何不推荐作为最终方案**：无法消除主仓 59k Go + 35k Web 的编译/测试/上下文负担，也无法修复 `channels`（3 内置驱动 vs 7 外置插件）与 `cloudassets`（硬编码网盘 vs `ext-connectors`）的架构分裂。仅适合作为极端人手紧缺下的短期权宜缓冲。

---

## 5. 前置解锁条件清单（方案 A / B 共同必修项）

**无论 Maintainer 最终拍板方案 A 还是方案 B**，以下 6 项精确耦合点均必须按顺序先行拆除（每项均可拆分为独立 PR，由 `arch_boundary_test.go` 棘轮逐项锁死）：

| 序号 | 前置解锁任务 | 当前精确耦合位置（`a4d6c8a` 实测） | 完成标准（机器可验证） |
| :---: | :--- | :--- | :--- |
| **P1** | **剥离 `conversations` 内核协议类型与 Agent Execution Kernel** | 33 个外部生产 Go 文件导入 `internal/modules/conversations`（含 13 个 `toolproviders/*.go`、`compose/tools.go`、`compose/mcp.go`、`clusterbridge/bridge.go`、`bootstrap/daemon.go` & `runtime_helpers.go`） | 将 `ToolDef`/`ToolInvocation`/`ToolResult`/`CitationRef`/`OnlineComputeNode` 迁入 `internal/ext/contracts`；将 `runner*.go`/`pi_runner.go`/`acp_runner.go`/`remote_runner.go`/`compaction.go`（~5,082 LOC）独立为底座 `internal/runtime/agent`；外部生产导入 `modules/conversations` 的文件数从 **33 降至 ≤ 4**（仅剩 `bootstrap` 注册与 `agentrooms`/`workflowexec` 适配）。 |
| **P2** | **拆解 `aiwiring.Deps` 26 字段 God Struct** | `server/internal/compose/aiwiring/ai_wiring.go:33-64`（26 字段含 `mu` / 25 导出字段，直接硬绑 `ConvStore`/`ConvHub`/`PiRunner`/`RunnerRegistry`/`ProjectsSvc`/`MeetingsSvc` 与 `AttachModules`） | 将可选模块服务指针从 `aiwiring.Deps` 彻底移除，改为运行时从 Cordis `Container` 动态按需 `Lookup`（`ToolRegistry`、`ResolverRegistry`、`ContextPackProvider` 扩展点），`aiwiring.Deps` 仅保留 L1/L2 核心依赖（≤ 10 字段），消除 `aiwiring -> modules/{projects,meetings,agentrooms}` 编译期依赖。 |
| **P3** | **清零 6 条涉及 8 模块的 L3 API Allowlist 边（✅ 已清零）** | `server/internal/arch_boundary_test.go:425`（全仓 12 条 L3 Allowlist 含 8 模块涉及的 6 条均已清零：`l3APICrossModuleImportAllowlist = map[string]bool{}`） | ✅ 已达成：全仓 `l3APICrossModuleImportAllowlist` 已永久归零（12 → 0），所有跨模块调用改走 `internal/ext/contracts` 与 `internal/compose/apibridge`。 |
| **P4** | **解除 `workflowexec`、`collab`、`daemon.go` 与 `kb.VFSService` 的 4 处反向钩子** | ① `compose/workflowexec/executor.go` 直引 `conversations`/`agentrooms`/`channels`；<br>② `slices_vertical.go:467-503` `sliceCollab` 直调 `apiprojects` 及 3 办公服务；<br>③ `daemon.go:361-450` 硬绑 `channelsSvc` 审批卡与升级通知；<br>④ `slices_vertical.go:552` `vfsSvc.SetCloudAssetFetcher(svc)` | ① `workflowexec` 改调 `internal/runtime/agent` 与 `contracts.ChannelCardPoster`/`AgentProfileProvisioner`；<br>② `sliceCollab` 改调 Cordis `ResolverRegistry` 通用标题与权限接口；<br>③ `UpdateService` 与审批卡改为发射 `CloudEvents`，由 `channels` 订阅解耦；<br>④ `cloudassets` 改为实现 `contracts.CloudAssetFetcher` Token 注入。 |
| **P5** | **切断前端 3 处跨视图静态/直连耦合** | ① `MobileCaptureSheet.tsx:16` 静态导入 `components/meetings/meeting-utils.ts`；<br>② `SettingsView.tsx` / `SpacesRightCanvas.tsx` 直接写死 `SettingsChannelsTab`/`SpacesCloudTab`/`SpacesConnectorsTab`；<br>③ 确认 `lib/calendar-grid.ts`（771 LOC）归位共享 `lib/` 供 `TablesCalendarView` 独立使用 | ① 将 `formatMsToTimecode` 下沉至 `web/src/lib/human-format.ts`；<br>② 将 Settings/Spaces 子标签页全部统一注册进 `ShellPluginRegistry` 槽位（`settings.tab` / `space.rightPanel`），零硬编码 `import`；<br>③ `web/src/api/{hub,settings}.ts` 与 `lib/api-data.ts` 按模块拆分出独立客户端文件。 |
| **P6** | **按 DECISIONS #24 迁出 3 路内置通道与 `cloudassets` OAuth 适配器** | `modules/channels/{drivers_builtin,transport_feishu,transport_wecom,transport_email_xoauth2}.go`（2,332 LOC）；`modules/cloudassets/adapter_*.go`（3,295 LOC） | 3 路 IM 通道与云盘 OAuth 驱动迁入 `fdbase/plugins/`，通过 `fdbase-conformance manifest` + `validate_manifests.py` 达标上架 `fdbase/registry`，主仓移除对应内置代码。 |

---

## 6. 建议拍板结论、验收标准与复现核查方法

### 6.1 架构师推荐建议
**推荐 Maintainer 拍板「方案 A（渐进解耦 + 编译期裁剪）」，并以 P1 → P6 为顺序在 Wave 4 分批执行**：
- **为什么先选 A 而非直接 B**：在 `ext/wire` v2 尚未补齐大文件流代理与微前端路由协议前强推方案 B，会在 `meetings` 音频流和 `conversations` SSE 代理上付出高昂返工成本；而方案 A 用 **1–2 周**即可先借 P6 消除 `channels`/`cloudassets` 对 `DECISIONS #24` 的违背，再借 Go Build Tags (`-tags workspace`) + `VITE_FDBASE_PROFILE` 立即交付极净的 `fde` 精简二进制与前端产物，同时用编译器把解耦边界 100% 焊死——**一旦未来决定切入方案 B，只需零返工 `git subtree split` 即可平滑迁出**。
- **Maintainer 一句话拍板模板**：
  - 选 A：「批准 ADR-0006 方案 A，默认 Profile 切 `fde`，按 P1–P6 推进编译期裁剪与通道/云盘迁入 `fdbase/plugins`」；
  - 选 B：「批准 ADR-0006 方案 B，完成 P1–P6 后直接新建 `fdbase/workspace-suite` 物理拆仓」；
  - 选 C：「批准 ADR-0006 方案 C，仅切默认 Profile 为 `fde` 并冻结办公套件」。

### 6.2 后续落地验收标准（拍板生效后适用）
1. **文档治理**：`make check-docs` 100% PASS；仅在 Maintainer 明确拍板后，将本 ADR 状态更新为 `Accepted` 并按 Append-Only 规则追加新条目至 [docs/DECISIONS.md](../DECISIONS.md)。
2. **前置解锁验收（P1–P6）**：`make check-arch`（含 `TestArchitectureBoundaryScan`、`TestL3APICrossModuleImportRatchet`、`TestModuleSQLTableOwnershipRatchet`）全绿，6 条目标 Allowlist 边清零，`aiwiring.Deps` 零办公模块指针，`pnpm --dir web check && pnpm --dir web test && pnpm --dir web build` 全绿。
3. **方案 A / B 制品验收**：精简 `fde` 构建（`go build` 不带 `-tags workspace` + `VITE_FDBASE_PROFILE=fde`）零链接任何办公套件代码且通过 `fdbase-conformance host --profile fde`；若执行方案 B，存量 PG 实例经 `migrate-adopt-external` 升级后零表丢失、零 `DROP TABLE` 且全链路 `-race` E2E 全绿。

### 6.3 实测数据复现核查命令（基于 `a4d6c8a`）

任意审阅者可在仓库根目录执行以下只读命令独立复验本文全部核心数据：

```bash
# 1. 复核 8 模块 Go 生产 / 测试 LOC（modules + api）
for m in conversations meetings calendar projects agentrooms channels cloudassets kbconnectors; do
  mp=$(find server/internal/modules/$m -name '*.go' ! -name '*_test.go' -exec cat {} + | wc -l)
  mt=$(find server/internal/modules/$m -name '*_test.go' -exec cat {} + | wc -l)
  ap=$(find server/internal/api/$m -name '*.go' ! -name '*_test.go' -exec cat {} + | wc -l)
  at=$(find server/internal/api/$m -name '*_test.go' -exec cat {} + | wc -l)
  printf "%-14s mod_prod=%6d api_prod=%5d sum_prod=%6d | sum_test=%5d\n" "$m" "$mp" "$ap" $((mp+ap)) $((mt+at))
done

# 2. 复核 L3 API Allowlist 12 条（6 条属 8 模块）与 aiwiring.Deps 26 字段
grep -n '"internal/api/' server/internal/arch_boundary_test.go
sed -n '33,64p' server/internal/compose/aiwiring/ai_wiring.go

# 3. 复核 docs/openapi.json 各 Tag 路由数与文档合规门禁
python3 -c 'import json,collections; d=json.load(open("docs/openapi.json")); c=collections.Counter(t for p in d["paths"].values() for m,o in p.items() if m in ("get","post","put","patch","delete") for t in o.get("tags",[])); print({k:c[k] for k in ["Conversations","Meetings","Calendar","Projects","AgentRooms","Channels","CloudAssets","KBConnectors"]})'
make check-docs
```

---

## 7. 拍板结论与待追加 `docs/DECISIONS.md` `#27` 标准条目

- **Maintainer 拍板决定（2026-12-25）**：**批准执行方案 B（彻底物理拆仓 · 极净微核）**——主仓收敛为开源企业数据本体与行动基座（保留 `conversations` Agent Execution Kernel 与 `kbconnectors` ACL 镜像协调器），办公套件 4 款插件（`workspace-calendar`、`workspace-meetings`、`workspace-projects`、`workspace-hub-chat`）迁出为独立扩展插件，通道/云盘冗余驱动按 `DECISIONS #24` 迁入 `fdbase/plugins`。
- **已清偿里程碑与方案 B 地基落地进展**：
  1. **P3 已全量清零**：全仓 12 条 L3 API 跨模块 Allowlist（含 8 模块涉及的 6 条）已全部归零（`l3APICrossModuleImportAllowlist = map[string]bool{}`，见 [arch_boundary_test.go](../../server/internal/arch_boundary_test.go#L421-L425)）。
  2. **PG 迁移守卫 `external_owned` 落地**：[schema_guard.go](../../server/internal/storage/schema_guard.go) 与 [migrate.go](../../server/internal/storage/migrate.go) 支持在 `module_schema_migrations` 中以 `ownership='external_owned'` 与 `external_owner_schema` 标记已外迁模块；主仓启动守卫自动跳过已外迁模块的内置版本冲突并跳过其内置迁移，**100% 保留历史业务表，绝不执行 `DROP TABLE`**。
  3. **零停机存量表接管引擎、管理 API 与 CLI 落地**：[adopt_external.go](../../server/internal/ext/overlay/adopt_external.go) 实现白名单受控、事务锁保护的 `AdoptExternalPluginTables` / `RollbackExternalPluginTables`（支持 `DryRun`、跨 Schema 物理 FK 软化与索引保留、零拷贝 `ALTER TABLE ... SET SCHEMA app_<slug>`、`role_app_<slug>` 最小权限隔离及秒级原路回退），经由 [adopt_external_routes.go](../../server/internal/api/ops/adopt_external_routes.go)（`POST /api/v1/ops/migrations/adopt-external`，要求 `owner`/`admin` + `RequireSessionCookie` + `audit_logs`）与纯 HTTP CLI `fdbase migrate-adopt-external --plugin <slug> [--dry-run] [--rollback]` 统一交付。

### 待合入 `main` 时追加至 `docs/DECISIONS.md` 的 `#27` 标准行

> 为避免并行分支与 `main` 外部 `#26` 条目产生 Append-Only 编号冲突，本分支暂不修改 [DECISIONS.md](../DECISIONS.md)；最终合入 `main` 时由 integrator 直接将下行追加至 `#26` 之后：

```markdown
| **27** | 2026-12-25 | `Accepted` | **批准 ADR-0006 方案 B（彻底物理拆仓 · 极净微核），建立零停机 PG `SET SCHEMA` 存量表接管地基与 `external_owned` 迁移守卫**：① 拍板将 4 款垂直办公应用套件（`workspace-calendar`、`workspace-meetings`、`workspace-projects`、`workspace-hub-chat` 含 `agentrooms`）物理迁出至独立扩展仓 `github.com/fdbase/workspace-suite`（按 #24 单插件目录组织），将 3 路遗留内置通道驱动与 `cloudassets` OAuth 云盘迁入 `fdbase/plugins`，主仓永久保留 `conversations` Agent Execution Kernel（`agent_runs`）与 `kbconnectors` ACL 镜像协调器；② 全仓 12 条 L3 API 跨模块 Allowlist（P3）已永久归零；③ 在 `storage/schema_guard.go` 与 `migrate.go` 新增 `module_schema_migrations.ownership='external_owned'` 守卫，主仓跳过已外迁模块版本冲突且绝不执行 `DROP TABLE`；④ 落地白名单受控的零停机 PG17 接管引擎（`overlay.AdoptExternalPluginTables` / `RollbackExternalPluginTables`）、审计保护管理端点 `POST /api/v1/ops/migrations/adopt-external` 与纯 HTTP CLI `fdbase migrate-adopt-external`，支持 `DryRun`、跨 Schema FK 软化保索引、秒级 `SET SCHEMA app_<slug>` 迁移、`role_app_<slug>` 最小权限隔离与秒级原路回退。 | 一步到位彻底消除主仓 ~59k Go / ~35k Web 办公全家桶体量与 #24 不对称债务，同时以事务级 `SET SCHEMA` 零拷贝接管与 `external_owned` 守卫彻底消除存量升级丢表风险并保留秒级回退能力。 | [ADR-0006](adr/ADR-0006-workspace-suite-extraction-assessment.md) |
```
