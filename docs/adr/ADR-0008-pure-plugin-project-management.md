# ADR-0008: 确立 100% 纯外置官方项目管理插件（`ext-pm`）、外部 PM 生态矩阵与 L2 通用重型应用插件底座

- **状态**：`Accepted`
- **日期**：2026-12-25
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #29
- **演进关系**：承接并细化 [ADR-0004](ADR-0004-open-enterprise-ontology.md)（`DECISIONS #19` 开源企业数据本体基座）、[ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md)（`DECISIONS #21` 四物种正交定界与多仓拓扑）、[ADR-0006](ADR-0006-workspace-suite-extraction-assessment.md)（`DECISIONS #27` `workspace-suite` 物理拆仓与零停机 `SET SCHEMA app_<slug>` 存量表接管），以及 `DECISIONS #20`（公开 `#频道` 零泄密默认）、`#24`（一物一插件扩展规范）、`#25`（分层开源与商业边界）、`#26`（Office 外部化先例），并明确澄清 `mod-projects` 的永久职责边界
- **影响范围**：`docs/` · `server/internal/core/auth/` · `server/pkg/extsdk/` · `server/internal/ext/{supervisor,overlay,wire}/` · `server/internal/modules/{ontology,connectors,projects}/` · `server/internal/compose/` · `web/src/shell/` · `github.com/fdbase/plugins` · `github.com/fdbase/templates` · `github.com/fdbase/registry`

---

## 1. 背景与要解决的问题

FDBase 在 `v0.7.x` 阶段已经完成 L1 零信任安全与审批微核、L2 协议总线（`extsdk v2`、`ext/wire` v2、`fdbase.ontology/v1`、`fdbase.connector/v1`）、L3 企业数据本体/连接器/白盒项目记忆（`mod-projects`）及七仓对称生态拓扑的封版。在规划 FDBase 项目管理（Project Management, PM）能力与外部 Jira / Linear / GitHub / 飞书项目生态打通时，面临四个必须立宪解决的结构性问题：

1. **避免重走“重办公塞回主仓”的耦合老路**：
   - `DECISIONS #19` 已确立 FDBase 聚焦开源企业数据本体与行动基座，冻结重型办公 UI，`DECISIONS #27`（[ADR-0006](ADR-0006-workspace-suite-extraction-assessment.md)）进一步拍板将 4 款既有办公套件（含 `workspace-projects`）物理拆仓外迁并建立 `SET SCHEMA app_<slug>` 存量接管地基，主仓仅留极净微核与 Agent Execution Kernel。若将任务状态机、DAG 依赖、迭代、里程碑、甘特图与排期 UI 直接塞回 `fdbase/fdbase` 主仓，不仅会直接击穿 `internal/bootstrap/` LOC 棘轮与 Web 主包 `≤ 200 KB gzip` 预算，还会直接逆转 `#27` 的主仓瘦身成果、破坏 `minimal`/`base`/`fde` 用户的零 PM 负担体验。
2. **打通“重型应用类纯外置插件”所需的最后几块通用 L2 底座拼图**：
   - 经现网源码核验，L2 底座已完成 70%–90% 封版（`.fdbpkg` 防炸弹解包与 Ed25519 验签、`ext/wire` v2 三传输、`app_<slug>` Schema 隔离函数 [schema_isolation.go](../../server/internal/ext/overlay/schema_isolation.go)、L2 Sandboxed iframe 与 `MessageChannel` [iframe-security.ts](../../web/src/shell/iframe-security.ts)），但要完整承载“带独立 PG17 Schema + 独立交互 UI + 深度接入 Ontology/AI/HITL”的重型应用类外置插件，主仓仍缺 10 项行业中立的通用拼图（`L2-01`–`L2-10`），尤其是 2 档 `.fdbpkg` 二进制进程监督器、代码插件 `app_<slug>` 自动注入、`opaque origin` iframe 下的安全 `api_proxy`、外置插件直连本体的 `BackingKindWireProvider` 以及公开 `#频道` 下的 `Principal` 降权守卫。
3. **统一自研 PM 与外部存量 PM 平台的语义与共存路径**：
   - 既有企业团队往往已在 Jira / Linear / GitHub Projects / 飞书项目中积累大量研发工单，无法一刀切替换；同时内网私有化与业务项目制团队又需要零外部 SaaS 账单的原生自研 PM。两者若各自为政，AI Agent、看板、审批与白盒项目记忆将再次割裂。
4. **守住零信任安全红线与商业开源分层护城河**：
   - 公开 `#频道` 内管理员 `@Agent` 查询本体存在通过 OSP/PSP 旁路泄露私密项目成本与任务的风险；外部连接器写回需要兼顾评论同步体验与 fail-closed HITL 审批底线；社区版 PM 与高阶集团组合治理之间需要严格对齐 `DECISIONS #25` 的分层开源许可边界。

---

## 2. 决策结论

确立 FDBase 项目管理的唯一终审架构：

> **以「100% 纯外置官方插件 `fdbase/plugins/ext-pm` + 外部 PM 双向连接器矩阵 `fdbase/plugins/ext-conn-*` + 主仓零 PM 硬编码的 L2 通用重型应用底座（`L2-01`–`L2-10`）」落地 FDBase 项目管理；与 `#27`（`ADR-0006`）`workspace-suite` 物理拆仓形成完美闭环，以 `ext-pm` 作为 0 号 Dogfooding 标杆一次性打穿 L2 重型应用底座，让 `workspace-suite` 及未来所有 CRM / ERP / 工单 / 财务 / 第三方商业外置插件直接坐享其成。**

### 2.1 100% 纯外置官方 PM 插件架构（`fdbase/plugins/ext-pm`）

1. **主仓绝对零侵入**：
   - `fdbase/fdbase` 保持 **0 行 PM 业务代码、0 张主库 `public` PM 业务表、0 字节 Web 主包增量**；
   - `mod-projects` 永久锁死专职项目认知与白盒记忆层（简报、私有交集权限、证据源、`stale` 保鲜与 `ContextPack`），不承载任务排期逻辑，其 Section 7（`tasks`）通过通用 `QueryInterface`（`L2-07`）动态拉取并静默兼容未安装 PM 插件的场景。
2. **独立插件包与双形态分发**：
   - 驻留 `github.com/fdbase/plugins/ext-pm`（纯 Apache-2.0，仅依赖正式 SemVer 的 `github.com/fdbase/fdbase/server/pkg/extsdk` 与 `pgx/v5`，零 `internal/*` 导入、零本地 `replace`）；
   - 单静态 Go 二进制（`CGO_ENABLED=0 -trimpath -buildvcs=false`）通过 `//go:embed` 内嵌轻量独立前端资产（**`≤ 35 KB gz`**，零重型甘特/DnD 库，严格遵守 [FRONTEND_DESIGN_PRINCIPLES.md](../FRONTEND_DESIGN_PRINCIPLES.md) v2.0 与 Tone UI v1.3）；
   - **2 档零 Docker 一键分发**：分架构 `.fdbpkg`（`linux-amd64`/`linux-arm64`/`darwin-arm64`，单包严格 **`≤ 50 MiB`**），经信任公钥 Ed25519 验签后由 `PluginProcessSupervisor` 以 UID `10002`（`no-new-privileges`）拉起托管；
   - **3 档容器分发**：可选 `ghcr.io/fdbase/ext-pm`（`scratch` + CA 证书，`USER 10002:10002`，带 Provenance + SBOM）。
3. **内核级独立 PG17 Schema 隔离（`app_pm` 10 张表）**：
   - 清单声明 `"storage": { "pgIsolation": "app_schema", "schemaName": "app_pm", "migrationsDir": "./migrations" }`；
   - 宿主控制面调用 `ProvisionAppSchemaCredentials` 创建独立 Schema `app_pm` 与最小权限角色 `role_app_pm`（`CONNECTION LIMIT 20`、`search_path = app_pm`、`REVOKE ALL ON SCHEMA public`、RFC 7677 `SCRAM-SHA-256` 校验子零明文 DDL），仅经内存环境变量 `FDBASE_PLUGIN_DATABASE_URL` 注入；
   - `app_pm` 承载 10 张标准 PG17 关系表（`pm_boards`、`pm_board_members`、`pm_sequences`、`pm_cycles`、`pm_milestones`、`pm_work_items`、`pm_dependencies`、`pm_intake_items`、`pm_comments`、`pm_activity_logs`），**零跨 Schema 物理外键**（`org_id`/`space_id`/`owner_id`/`assignee_id`/`author_id` 均为权威逻辑 UUID，100% 源自宿主 `ext/wire` v2 注入的已鉴权 `extsdk.Principal`）；
   - 停用/卸载仅执行 `RevokeAppSchemaLogin`（`NOLOGIN` + 踢断连接），**永久保留 `app_pm` 数据绝不 `DROP TABLE`**。
4. **规范寻址与双轨 HITL 审批**：
   - 资源 URI：`fdb://<space>/ext:ext-pm/{board|item|cycle|milestone|intake}/<id>`；Ontology URI：`fdb://<space>/ontology/<object_type>/ext-pm:<id>`；
   - 经 `modules/ontology` `ActionType` 执行的动作（含全部外部写回、P0 优先级变更、跨迭代调期）统一走 `kind = "ontology.action"`；经 `/api/v1/ext/routes/ext-pm/*` 发起的高危管理操作经 `L2-05` `approval.create` 提单至 L1 `core/approvals`（`ext.pm:milestone_reschedule` / `cycle_scope_change` / `batch_mutate` / `item_delete`）。

### 2.2 外部 PM 双向连接器矩阵与统一本体多态平面

1. **一物一插件外部连接器矩阵（`fdbase/plugins`，纯 Apache-2.0，声明 `cap.data.connector/v1`）**：
   - **M2（Phase 1）**：`ext-conn-github`（GitHub Issues & Projects v2）、`ext-conn-linear`（Linear）、`ext-conn-jira`（Jira Cloud / Data Center / JSM）、`ext-conn-feishu-project`（飞书项目 Meego）；
   - **M3+（Phase 2）**：`ext-conn-tapd`（腾讯 TAPD）、`ext-conn-zentao`（禅道）；
   - 全部提供 2 档分架构 `.fdbpkg ≤ 50 MiB`（UID `10002`）与 3 档 OCI 镜像，全部凭据强制标 `x-secret: true` 归口 L1 Vault，严格声明精确 `egressDomains`。
2. **统一 `pm` 命名空间开放本体（`fdbase.ontology/v1`）**：
   - 通过 4 个小写 `snake_case` 多态 `Interface`（`work_item`、`trackable`、`milestone`、`project_container`）统一收敛 `ext-pm` 原生对象（`kind: wire_provider`）、VFS 文档资产（`kind: vfs_asset`）与外部连接器物化投影（`kind: external_projection`：`ext_jira_issue`/`ext_linear_issue`/`ext_github_issue`/`ext_feishu_work_item`）；
   - **物化投影 + 双引擎 CDC + 三档冲突裁决 + 四重防回环**：Webhook CDC（`≤ 1 MiB` + `±300s` + `delivery_id` 去重）叠加 PG17 增量游标轮询，强制落盘 5 血缘字段（`source_system`/`source_pk`/`synced_at`/`source_checksum`/`source_etag`）；写回强绑 `if_match_etag` 乐观锁、3-Way 低冲突字段合并与高风险冲突人工三栏裁决，并通过 Origin Tag + 10 分钟 `echo_cache`、写后前推投影、校验和短路与 `> 3 次/60s` 自动熔断杜绝同步乒乓。
3. **四态无缝共存与平滑演进**：
   - 支持 **纯自研官方插件（`ext-pm` SSOT）** → **外部只读聚合与 AI 洞察（`writeback=false`）** → **研发/业务双向联邦同步** → **5 阶段零停机迁主源（外部投影原子提升入 `app_pm.*` 并保留血缘与旧号重定向）**，UI / AI / OSDK 消费层零改动。

### 2.3 主仓 L2 通用重型应用底座清单（`L2-01`–`L2-10`，零 PM 硬编码）

主仓 `fdbase/fdbase` 一次性补齐以下 10 项行业中立的通用 L2/L3 能力增量，严格禁绝任何 PM 领域硬编码：

| 编号 | 主仓落位 | 通用底座能力（零 PM 硬编码） | 阶段 |
| :--- | :--- | :--- | :---: |
| **`L2-01`** | `internal/ext/supervisor/`、`internal/api/extensions/` | 2 档轻量二进制 `.fdbpkg` 进程监督器 `PluginProcessSupervisor`：流式 `multipart` 上传、信任公钥 Ed25519 验签解包、自动签发/轮换 `ext:manage:<slug>` Wire Token、UID `10002`（`no-new-privileges`）托管/看门狗/停用即杀（触发 Cordis LIFO 回收）与企业纯容器模式开关 | **M0** |
| **`L2-02`** | `internal/ext/supervisor/`、`internal/api/extensions/`、`internal/ext/overlay/` | 将现有 `overlay.ProvisionAppSchemaCredentials` / `RevokeAppSchemaLogin` 接入 Tier C/D 代码插件安装/启停生命周期：自动为声明 `storage.pgIsolation="app_schema"` 的插件建 Schema/Role 并仅内存注入 `FDBASE_PLUGIN_DATABASE_URL`，停用仅 `NOLOGIN` 零删表 | **M0** |
| **`L2-03`** | `internal/ext/wire/lifecycle.go`、`internal/server/router.go`、`web/src/shell/iframe-security.ts` | `http.invoke` 支持非 JSON 文本/二进制透明载荷（严格 MIME 白名单）+ 公共只读静态资源路由 `/apps/<slug>/*` + 联邦 OpenAPI 3.1 聚合；前端 `MessageChannel` 新增 `api_proxy`（硬锁 `/api/v1/ext/routes/<boundSlug>/*`）、`get_theme_state`、`open_resource_drawer`，彻底消灭 `opaque origin` Cookie 盲区且零放宽 iframe sandbox | **M0** |
| **`L2-04`** | `pkg/extsdk/ontology.go`、`internal/ext/wire/ontology_rpc.go`、`internal/modules/ontology/`、`internal/compose/ontologywire/` | 新增第 4 种通用数据源 **`BackingKindWireProvider`**（`kind: "wire_provider"`）+ Wire v2 `ontology.{query,get,mutate}` 原语 + `CapWireObjectBackend` 通用适配器：外置插件按原生 B-Tree 索引下推查询，宿主 `modules/ontology` 二次执行内存态 OSP/PSP 纵深防御并闭环 Kinetic `ActionType` | **M0** |
| **`L2-05`** | `internal/ext/wire/{hub,protocol,lifecycle}.go` | 新增 3 组插件↔宿主受控原语：`event.publish`（强校验 `manifest.events.emits` 白名单与 `≤ 7,500 B`）、`approval.create` + 定向回推 `approval.decided`（直通 L1 `core/approvals` 且仅回推自建 `approval_id`）、`space.lifecycle`（空间销毁定向通知），严守 `IsReservedEventPattern` 不放开 `core.*`/`approval.*` 订阅 | **M0** |
| **`L2-06`** | `internal/core/auth/`、`pkg/extsdk/`、`internal/compose/`、`internal/compose/aiwiring/`、`internal/modules/ontology/` | 公开 `#频道`（`visibility='space'`，`DECISIONS #20`）派生 `Principal` 降权守卫：`Role` 强制降为 `channel_public`（绝不保留 `admin`/`owner`），`UserID` 收敛为 `space:<spaceID>`，清空全部私有 `Attrs`（`department`/`clearance` 等），仅保留当前空间只读公开可见集合 | **M0** |
| **`L2-07`** | `internal/modules/ontology/{query,mcp}.go`、`internal/modules/projects/`、`osdkgen/` | 运行态多态 `QueryInterface` 扇出（逐源独立 OSP/PSP 过滤）、`ontology_query_interface_*` MCP 工具与 OSDK Interface 生成；`mod-projects` ContextPack Section 7 通过通用 `QueryInterface` 动态联动关联工作项 | **M1** |
| **`L2-08`** | `pkg/extsdk/connector.go`、`internal/ext/wire/`、`internal/modules/connectors/` | `connector.sync_batch` / `connector.writeback` 单次内存态 Vault 凭据信封透传与全路径 `scrubSecrets` 脱敏 | **M2** |
| **`L2-09`** | `internal/api/connectors/`、`internal/modules/connectors/`、`internal/ext/wire/` | `POST /api/v1/webhooks/connectors/{token}`（`≤ 1 MiB` + `±300s` 防重放）+ `connector.ingest_webhook` + `source_etag` 与 `connector_writeback_echo_cache` 回环熔断 | **M2** |
| **`L2-10`** | `internal/modules/connectors/writeback.go`、`internal/modules/ontology/action.go` | `policy:auto_l1` 低风险自动写回凭证（仅限空间管理员显式开启且强制捆绑第 4 节四道硬护栏） | **M2** |

### 2.4 全端呈现架构与移动端零 WebView 策略

- **Web 主壳**：主仓 `web/dist` 保持 **0 字节 PM 增量**（守住 `≤ 200 KB gz` 红线）；`ext-pm` 前端（`≤ 35 KB gz`）以只读 `/apps/ext-pm/*` 在同源 `SandboxedSlotIframe`（`sandbox="allow-scripts allow-forms"`）挂载，全部业务请求走 `MessageChannel` `api_proxy`。
- **Desktop（`fdbase/desktop`）**：`WebContentsView` 零代码改造承载完整工作台，仅做轻量原生增强（`quick-capture` 速记入草稿箱 + `fdbase-edge` 离线录音抽任务）。
- **Mobile（`fdbase/mobile`，纯原生零 WebView）**：以 Bearer Token 直调 `/api/v1/ext/routes/ext-pm/*` + 联邦 OpenAPI 3.1 + 现成 14 种 L1 Tone IR 积木与 9 种图表；甘特图槽位采用双层降级——`platforms: ["web", "desktop"]` + `mobile_fallback: summary_card`，同时提供一等原生 L1 Tone IR 视图 `pm.milestones.timeline` 并纳入四端 Golden 回归。

### 2.5 商业开源许可边界（严格对齐 `DECISIONS #25`）

版权与商标归属主体：**宁波星核创智科技有限公司（Ningbo Xinghe Chuangzhi Technology Co., Ltd.）**。详见 [LICENSE](../../LICENSE)、[COMMERCIAL_LICENSE.md](../../COMMERCIAL_LICENSE.md) 与 [TRADEMARK.md](../../TRADEMARK.md)。

| 资产分层 | 具体内容 | 仓库落位 | 许可协议 |
| :--- | :--- | :--- | :--- |
| **开放协议与 SDK** | `fdbase.ontology/v1`（含 `wire_provider`）、`fdbase.connector/v1`、`ext/wire` v2、`pm` 开放本体规范、`extsdk`/`sdk/*` | `fdbase/fdbase` (`pkg/extsdk`, `sdk/*`) | **纯 Apache-2.0** |
| **官方外置插件、连接器、模板与签名源** | 官方核心 PM 插件 `ext-pm`、外部连接器 `ext-conn-{github,linear,jira,feishu-project,tapd,zentao}`、敏捷/交付零代码模板（`requiresPlugins: ["ext-pm"]`）、签名源 | `fdbase/plugins`、`fdbase/templates`、`fdbase/registry` | **纯 Apache-2.0** |
| **核心底座、L2 通用应用底座与三端壳** | L1 微核、L2 `L2-01`–`L2-10` 底座、L3 本体与连接器引擎、Web / Desktop / Mobile 主壳（含 `Powered by FDBase` 标识） | `fdbase/fdbase`、`fdbase/desktop`、`fdbase/mobile` | **FDBase Open Source License**（单企业私有化永久免费；禁未经授权去标白标、多租户 SaaS 托管与竞品/OEM 转售） |
| **闭源商业高级插件与深垂精装（`.fdbpkg`）** | 商业白标/多租户/OEM 授权；跨法人集团项目组合资源调度、财务工时成本核算、多级 PMO 预算审批流；SAP PS / Primavera P6 / 用友金蝶 / 涉密 PLM 连接器；EPC / IPD / CRO 行业精装 `.fdbpkg` | 商业私有仓（零 Fork 主仓，标准 `.fdbpkg` 黑盒挂载） | **商业授权（Commercial）** |

---

## 3. 备选方案与权衡

| 备选方案 | 优点 | 拒绝原因 |
| :--- | :--- | :--- |
| **A. 在主仓 `fdbase/fdbase` 内新增内置模块 `internal/modules/pm` + Web 主包视图** | 进程内直调 PG17 与内部服务，初期接线少 | 直接违背 `DECISIONS #19`/`#21`/`#26` 宪法红线：污染主仓代码与 `public` Schema、挤占 `internal/bootstrap/` LOC 棘轮与 Web `≤ 200 KB gz` 主包预算、拖累核心发版节奏，且错过用 0 号标杆打通 L2 重型应用外置插件底座的战略复利。 |
| **B. 用 `mod-tables` 多维表硬模拟项目管理（不做专门 PM 引擎）** | 无需新表或新插件 | 无法可靠支撑事务级发号器（`FDB-142`）、PG17 递归 DAG 阻塞环检测、状态机跃迁守卫、LexoRank 拖拽排序、RFC 5545 `.ics` 订阅与复杂联邦冲突裁决，易沦为低可用拼装模板。 |
| **C. 只做外部 Jira/Linear 连接器，不做官方自研 `ext-pm`** | 研发体量更小 | 无法覆盖内网私有化、政企信创、业务项目制与零外部 SaaS 账单团队，也无法形成“会议/知识/记忆/审批 → 原生任务闭环”的完整差异化体验。 |
| **D. 放宽同源 L2 iframe 的 `sandbox` 添加 `allow-same-origin` 以携带 Cookie** | 插件前端可直接 `fetch` | **严重安全倒退**：同源 `allow-scripts allow-same-origin` 等价于彻底穿透沙箱（iframe 可访问宿主 DOM、`localStorage` 并移除自身 sandbox），违背零信任隔离底线；采用 `MessageChannel` `api_proxy` 既彻底解决 `opaque origin` 鉴权盲区又保持零沙箱降级。 |

---

## 4. 架构边界与不变量（红线）

1. **主仓零 PM 硬编码与棘轮守恒红线**：`fdbase/fdbase` 严禁引入任何 PM 业务代码、PM 主库 `public` 表或 Web 主包增量；`internal/core/` 永久锁定 5 原语（`approvals`/`auth`/`brand`/`gateway`/`ops`），`internal/bootstrap/` 行数棘轮、`arch_boundary_test.go`（9 条 AST 红线）与 `sql_ownership_lint_test.go` 零退化。
2. **L2 iframe `api_proxy` 零沙箱放宽红线（`L2-03`）**：同源插件 iframe 永久锁死 `sandbox="allow-scripts allow-forms"`（零 `allow-same-origin`）；宿主侧 `api_proxy` 强制规范化路径并硬锁前缀 `/api/v1/ext/routes/<boundSlug>/*`（严禁穿越 `..` 或访问 `/api/v1/admin/*` 与其他插件），代理响应剥离 `Set-Cookie`/`CSP`/`ACAO`，iframe 导航或重载立即永久吊销 `MessagePort`。
3. **双 UID `10002` + `app_<slug>` 物理数据库隔离红线（`L2-01` & `L2-02`）**：2 档 `.fdbpkg`（`≤ 50 MiB`）必须经受信任 Ed25519 公钥验签后在 UID `10002`（`cap_drop: [ALL]`、`no-new-privileges:true`）下托管，对 `.master.key` 零访问权；`role_app_<slug>` 经 `SCRAM-SHA-256` 校验子登录且 `REVOKE ALL ON SCHEMA public`，读取 `public.users`/`audit_logs` 必须 100% 触发 PG 权限拒绝；停用卸载仅 `NOLOGIN` 绝不 `DROP TABLE`。
4. **公开 `#频道` 派生 `Principal` 降权守卫红线（`L2-06` / `DECISIONS #20`）**：在 `visibility='space'` 公开频道内发起 `@Agent` 工具或本体查询时，执行 `Principal` 强制降权为 `Role = "channel_public"`（绝不保留 `admin`/`owner`）、`UserID = "space:<spaceID>"`、清空全部私有 `Attrs`（`department`/`clearance` 等）并收窄至当前空间只读公开可见集；管理员在公开频道查询含 OSP/PSP 策略的对象时，私有行必须返回 `0` 条且受控敏感列 100% 剔除或掩码为 `null`，同时空间公开对象仍正常可读。
5. **`policy:auto_l1` 低风险自动写回四道硬护栏红线（`L2-10`）**：仅空间管理员显式开启且必须同时满足——① 仅允许只追加的 `add_comment`（硬拒 `update_issue`/`transition_issue`/`delete_*`/`batch_*`）；② 禁止公开 `#频道` 与无人值守定时任务触发；③ 正文强制 `scrubSecrets` 脱敏、`≤ 8 KiB` 且按 `(space_id, user_id, connector_id)` 限流 `≤ 10 req/min`；④ 仍经 L1 `core/approvals` 生成持久化记录（`decided_by='policy:auto_l1'`）并写入不可篡改 `audit_logs`。高风险 L2/L3 写回 100% 保持人工 HITL 审批。
6. **凭据零落盘、双层防 SSRF 与防回环熔断红线（`L2-08` & `L2-09`）**：外部密钥强制 `x-secret: true` 归口 L1 Vault 仅经单次内存态信封透传并全路径脱敏；控制面 `netsec` + Sidecar `safeDialContext` 双重防 SSRF（私有化内网 Jira DC/禅道仅限精确主机白名单 + 强制 TLS，严禁全局关闭 SSRF）；双向同步须过回环注入与 `> 3 次/60s` 自动熔断回归测试。

---

## 5. 分阶段落地与迁移路径（M0 → M3）

1. **M0（立宪与 L2 重型应用底座封版）**：合入 `DECISIONS #29` 与本 ADR（`ADR-0008`）；主仓分波次落地 `L2-01`–`L2-06`（公开频道降权守卫、2 档进程监督器、`app_<slug>` 自动注入、`api_proxy` & `/apps/<slug>/*`、`BackingKindWireProvider`、`event.publish`/`approval.create`/`space.lifecycle`）；冻结 `pm.ontology.yaml`（通过 `fdbase-conformance ontology` Gold）并发布新版 `pkg/extsdk` SemVer。
2. **M1（官方纯外置 `ext-pm` MVP）**：主仓落地 `L2-07`（运行态多态 `QueryInterface` + `mod-projects` Section 7 通用联动）；在 `fdbase/plugins/ext-pm` 交付 `app_pm` 10 表后端、DAG 环检测、HITL、`.ics`、`wire_provider`、MCP Tools 与内嵌前端（My Work / List / Board / Cycles & Milestones，`≤ 35 KB gz`），打包 2 档 `.fdbpkg ≤ 50 MiB` 与 3 档 OCI 镜像，交付 Mobile L1 Tone IR 原生视图与 `fdbase/templates` 首个零代码 PM 模板。
3. **M2（外部双向生态 4 强与联邦看板）**：主仓落地 `L2-08`–`L2-10`；在 `fdbase/plugins` 交付 `ext-conn-github`、`ext-conn-linear`、`ext-conn-jira`、`ext-conn-feishu-project`，打通 Webhook CDC、受控 HITL 写回、四重防回环与三栏冲突裁决队列。
4. **M3（AI 闭环、零痛迁移与生态上架）**：落地会议/聊天/Desktop `quick-capture` 抽任务入草稿箱、AI 延期风险诊断与调期 Diff HITL 闭环、轻量 SVG 甘特与 Mobile 里程碑时间轴双层降级、5 阶段外部投影一键迁入 `app_pm` 主源工具，完成 `fdbase/registry` Ed25519 签名上架与四态部署验收。

---

## 6. 风险、验收标准与回滚/推翻条件

### 6.1 主要风险与缓解措施
- **2 档宿主机二进制托管引入子进程风险**：强制信任公钥 Ed25519 验签、单包单架构、UID `10002` + `no-new-privileges` + `cap_drop: [ALL]`、零 `.master.key` 接触，并提供企业纯容器模式开关允许管理员彻底禁用本地二进制托管。
- **外置插件下推本体查询存在漏过滤风险**：采用双保险纵深防御——外置插件在自身 `app_<slug>` Schema 下推 B-Tree 索引过滤以保性能，宿主 `modules/ontology` 对返回记录**强制二次执行内存态 OSP `rowFilter` 与确定性 PSP 掩码**以保安全。
- **外部连接器双向同步引发风暴或脏写**：通过 `if_match_etag` 乐观锁强拦截、四重防回环熔断（`> 3 次/60s` 自动暂停并落审计）以及 `policy:auto_l1` 四道硬护栏将影响面锁死在单对象可控范围内。

### 6.2 机器可验证验收标准
1. **M0 立宪与底座门禁**：`python3 scripts/check-docs.py --base origin/main` 全绿；`make check`（9 条 AST + SQL 归属 + `bootstrap` 棘轮）零退化；`fdbase-conformance ontology` 达 `Gold (0 Fail, 0 Warn)`；三大负向安全单测全绿（`role_app_<slug>` 读 `public.users` 被 PG 拒、`api_proxy` 越权访问 `/api/v1/admin/*` 被拒、公开 `#频道` 管理员查询含 OSP/PSP 对象私有行返回 `0` 条且敏感列掩码/剔除）。
2. **M1 `ext-pm` 交付门禁**：主仓 `git diff` 零 PM 业务代码且 `web/dist` 主包增量 `0 B`（守死 `≤ 200 KB gz`）；`fdbase/plugins/ext-pm` 零 `replace`、`CGO_ENABLED=0 go test -race`、`fdbase-conformance manifest` `Gold`；2 档 `.fdbpkg ≤ 50 MiB` 离线验签后以 UID `10002` 拉起并通过 `api_proxy` 完成 CRUD、停用后进程 0 残留且 `app_pm` 数据完整保留；前端产物 `≤ 35 KB gz` 且 `tone.mjs audit` 零违规。
3. **M2–M3 生态与全链路门禁**：4 强连接器全部达 `Gold` 并通过伪造 Webhook `401`、缺 `approval_id` 拒写、`netsec` 拦 `169.254.169.254`、回环注入自动熔断与 `policy:auto_l1` 四道护栏回归；四端 `tone-ir-golden.json` 与 `make verify-deploy` 全绿。

### 6.3 回滚与推翻条件
- **不可退让的宪法不变量**：主仓零 PM 业务硬编码、L1 微核 5 原语、L2 iframe 零 `allow-same-origin`、公开 `#频道` 零泄密默认（`DECISIONS #20`）、`app_<slug>` 独立 Schema 隔离与卸载不删表、以及高风险外部写回必经 L1 HITL 审批均属长期红线，原则上不退让。
- **可独立演进或回滚项**：
  - 任一单个外置插件（`ext-pm` 或任一 `ext-conn-*`）可随时停用或回滚至上一版本 `.fdbpkg`/OCI `@sha256` 镜像，宿主仅回收进程与 `role_app_<slug>` 登录权、保留既有业务表与 L5 Tenant Overlay，对主仓与其他模块零破坏；
  - 若某企业客户策略禁止本地 2 档二进制进程托管，可直接切至纯容器模式开关并通过 3 档 OCI 镜像同源运行；
  - 若某外部连接器触发高频冲突或上游 API 变更，管理员可一键将 `writeback` 降级为只读模式（`mode = mirror_ro`）而不中断只读投影与 AI 洞察；
  - 仅在未来明确推翻 [ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md) 四物种架构且由 Maintainer 另立新 ADR 取代本决策时，方可变更纯外置插件定位。
