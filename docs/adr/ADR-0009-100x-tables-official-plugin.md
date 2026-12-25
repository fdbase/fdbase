# ADR-0009: 多维表格升格为 Open Enterprise Ontology 官方旗舰可视化工作台插件（100x 架构重构）

- **状态**：`Accepted`
- **日期**：2026-12-25
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #30
- **演进关系**：局部修订 [ADR-0004](ADR-0004-open-enterprise-ontology.md) §2.1 中对 `tables` 的战略冻结定性；严格对齐 [ADR-0002](ADR-0002-three-tier-freedom-and-tdd-sealing.md)、[ADR-0003](ADR-0003-layer4-turnkey-fitout-standard.md)、[ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md) 四物种正交定界与 [DECISIONS.md #25](../DECISIONS.md) 分层开源许可红线
- **影响范围**：`docs/` · `server/pkg/extsdk/` · `server/internal/ext/{contracts,wire,manifest}/` · `server/internal/modules/tables/` · `server/internal/compose/ontologywire/` · `server/internal/server/` · `web/` · `fdbase/plugins/` · `fdbase/templates/`

---

## 1. 背景与要解决的问题

在完成 L1–L4 底座封版与 Open Enterprise Ontology 协议立宪（[ADR-0004](ADR-0004-open-enterprise-ontology.md)）后，面对外贸、CRM、进销存与企业运营等一线业务场景，现网多维表格暴露出五类结构性天花板：

1. **存储与查询瓶颈**：全库业务表共用未分区单巨表 `table_records`，挂载双全局 GIN（含对中文 100% 失效的 `'simple'` 分词器），存在 `currency`/`date`/`datetime` 表达式索引不命中与 `relcache` 偏索引规划风暴；`table_sequences` 存在单行锁竞争；`RecalculateTable` 与 `CommitImport` 在大表下存在内存 OOM 与硬截断风险。
2. **同步写路径计算与断链**：新增公式与反向级联同步阻塞写事务且跨表仅跳 1 跳（A→B→C 断链）、跳过自关联表，缺乏基于 PG17 的持久化依赖图与异步防雪崩队列。
3. **前端渲染与功能缺口**：传统分页 DOM 表格在大表滚动与编辑下帧率劣化；看板/日历存在 500 行截断或区间未下推问题；`gallery`/`gantt`/`dashboard`、匿名公开表单与 `user`/`attachment`/`ai` 字段不完整；缺乏实时协同机制。
4. **Tables × Ontology 两张皮与安全旁路**：`/api/v1/tables/*` 尚未统一执行 Ontology 的行级 OSP 与列级 PSP 动态安全策略；`approval_lock_fields` 尚未接入 L1 `core/approvals` 总闸；事件载荷缺少 `before_diff`/`changed_fields` 与删除事件。
5. **战略定性与插件形态二元撕裂**：[ADR-0004](ADR-0004-open-enterprise-ontology.md) §2.1 将重型 `tables` UI 归入战略冻结；同时前端插件在“焊死主仓（污染首包）”与“Tier 2 Sandboxed iframe（弹窗裁切、快捷键冲突、主题割裂）”之间缺少面向官方旗舰插件的安全中间态。

---

## 2. 决策结论

正式确立 FDBase 多维表格的 100x 目标范式：

> **开源 Palantir Object Explorer × 飞书极简操作体验 × 标准 PG17 零锁定真库 —— Open Enterprise Ontology 的官方旗舰人机共驾操作面。**

### 2.1 精准修订 `ADR-0004` §2.1（维持其余重型办公 UI 冻结不变）

- **维持冻结**：`meetings`、`agentrooms`、旧式 `hub`/`projects` 重型办公 UI 与 `desktop/` 增量办公交互仍按 [ADR-0004](ADR-0004-open-enterprise-ontology.md) §2.1 维持战略冻结并归属可选 `workspace` 套件。
- **正式升格**：将多维表格从“冻结的 L4 重型办公 UI”升格为 **Open Enterprise Ontology 的官方旗舰可视化工作台插件**：
  - `base` Profile：仅启用核心数据引擎 API（`mod-tables`）与 FDBase Studio 轻量数据检查器，保持零重型前端负担；
  - `fde` / `workspace` Profile：默认装配官方旗舰多维表工作台插件（`@fdbase/plugin-tables-pro`），支持管理员按需启停并脱离主仓独立迭代。

### 2.2 双层混合 PG17 存储引擎（零 Redis）

通过 `modules/tables` 内部统一驱动抽象 `RecordStorageDriver` 屏蔽底层差异：

1. **Tier-1 默认主力层（< 20 万行常规表）**：
   - `table_records` 升级为 **64 路 HASH 分区表**（`PARTITION BY HASH (table_id)`，复合主键 `(table_id, id)` 与唯一键 `(table_id, auto_number)`），将单分区偏索引规模与 Autovacuum 范围降低 64 倍；
   - 软化 `table_record_revisions` 与 `table_record_links` 对 `table_records(id)` 的行级物理外键（保留表级级联），确保 Tier-1→Tier-2 热迁移与双层统一账本零级联误删；
   - 剥离单元格 AI 溯源 `cell_sources` 至 64 路 HASH 分区稀疏侧表 `table_cell_provenance`，降低主行 TOAST 膨胀；
   - 拆除失效的全局中文全文 GIN，改由热点文本列局部 `pg_trgm` GIN + 可选 `ext-rag-pgvector` 承担；
   - 抽出单一真源 `CompileFieldSQLExpr` 根治 `currency`/`date`/`datetime` 表达式索引 Bug；引入单子分区无锁 Auto-Index Advisor（针对具体物理子分区执行 `CREATE/DROP INDEX CONCURRENTLY`）；
   - 改为内存号段预分配器（基于 `table_sequences.last_value` 批取 1,000 号段）消灭单行锁；全排序采用复合元组 Keyset 游标分页；提供默认关闭、管理员 Opt-in 的剥敏只读 SQL View（`mod_tables_views` Schema）。
2. **Tier-2 超大表物理表逃生舱（≥ 20 万行自动建议 / 手动开启，稳扛 200 万–1,000 万可编辑热行）**：
   - 在独占 Schema `mod_tables_data` 下创建强类型物理表，直接使用不可变 `fld_<hex>` 作为列名（改显示名 0 DDL），映射原生 PG17 强类型（`TEXT`/`NUMERIC`/`TIMESTAMPTZ`/`BOOLEAN`/`TEXT[]`/`JSONB`）+ `_extra JSONB` 溢出槽；
   - 改列类型采用 `ADD COLUMN` + 后台分批回填 + 元数据指针切换，严禁阻塞读写的 `ALTER COLUMN TYPE`；支持 Tier-1 → Tier-2 在线双写热晋升。
3. **流式重算与高速批导入**：`RecalculateTable` 改为基于游标的流式分批（`< 32 MB` 堆内存、每轮单次 UPDATE）；`CommitImport` 打破 5,000 行上限，采用批量 `ANY($N)` 去重与 `pgx.CopyFrom` 临时 staging 合并写回。

### 2.3 双轨公式引擎与纯 PG17 异步 DAG 防雪崩

- **轨 A（安全 SQL 下推）**：同行确定性标量公式经静态白名单编译器编译为参数化 PG17 SQL 表达式（Tier-1 局部表达式索引 / Tier-2 `GENERATED ALWAYS AS (...) STORED`），实现百万行公式列毫秒级排序筛选。
- **轨 B（Go `expr-lang` 沙箱 + 持久化 DAG）**：保留并增强现有公式沙箱（禁用默认 builtin、AST ≤ 200、64KB 防放大、unboxed `float64` Fast-Path、历史锁汇 `FX()`），新增持久化依赖图 `table_field_deps`（写时 Kahn 拓扑环路检测、合法自关联受 `max_depth = 10` 保护）与 PG17 `FOR UPDATE SKIP LOCKED` 异步队列 `table_calc_jobs`（有界 300ms/2s 防饥饿写合并、> 5,000 脏行自动折叠 `full_table_scan`、多跳接力与故障隔离）。

### 2.4 60fps 前端渲染、7 大视图、3 大缺失字段与零 Redis 实时协同

- **主视口选型**：采用 **`VisActor VTable`（MIT）+ `@visactor/vtable-gantt`（MIT）** 承载百万行 60fps Canvas 表格与甘特图，编辑态挂载 FDBase 原生 `@base-ui/react` Tone UI v1.3 DOM 浮层编辑器（完整保留中文 IME 50ms 竞态保护、`cell_sources` BBox 溯源与 Batch Undo），通过运行时 `--tone-*` Token 桥接器 100% 遵守 Tone UI 合规与主壳首包 `≤ 200 KB gzip` 红线。
- **7 大视图与 3 大字段**：完整覆盖表格（分组/冻结/汇总）、看板（`@dnd-kit` 泳道独立分页）、日历（`Schedule-X` MIT 核心包 + 日期区间 SQL 下推，禁 `@sx-premium/*`）、画册（修复 `gallery` 误跳表单 Bug）、甘特、匿名公开表单（`table_public_forms` + 独立零 Cookie 匿名入口与限流防泄）、BI 仪表盘（默认 L1 Tone IR + 懒加载 `react-grid-layout`/`Apache ECharts` + 独立无 Cookie 计算沙箱 `DuckDB-Wasm`，绝不放宽主壳 CSP）；补齐 `user`、`attachment`（绑定 VFS/BlobStore）与 `ai`（经 L1 `core/gateway` `RunToken` 计量 + `cell_sources` + `Staging Diff`）三类字段。
- **零 Redis 实时协同**：基于 PG17 `LISTEN/NOTIFY`（严格 `< 4 KB` 轻量信封，> 20 行发 `batch_invalidation`）+ Go 内存 Room Hub + 前端复用 `sse-leader.ts` / 轻量 WS，实现字段级无冲突并发 Patch、乐观锁单元格冲突合并提示与零 DB 写入的在线光标 Presence；局部长富文本 CRDT（`Yjs`/`Loro`）与超大规模 WAL 读扩散（`ElectricSQL`）保留为可选演进逃生舱。

### 2.5 四端一致零信任安全（L2 策略下沉 + L2 治理契约 + HITL 总闸）

为彻底消灭 `/api/v1/tables/*` 安全旁路并 100% 严守 `arch_boundary_test.go` 与 `sql_ownership_lint_test.go`：

1. **L2 纯函数策略库（`server/pkg/extsdk/policy/`）**：将无 DB、无 `internal/*` 依赖的 OSP/PSP 静态编译器下沉至 L2 纯 Go 包（仅依赖 Go stdlib + `github.com/fdbase/fdbase/server/pkg/extsdk`），提供双 SQL 方言（`DialectJSONB` 与 `DialectPhysical`）的安全白名单参数化编译 `CompileOSP` 及确定性字段掩码求值 `EvaluatePSP`。
2. **L2 极薄治理契约（`server/internal/ext/contracts/table_governance.go`）**：严格遵守 Rule 9b（零 `internal/core` / `internal/modules` 依赖），定义 `TableGovernancePolicy` 与 `TableGovernanceProvider` 接口，经由 `compose/ontologywire` 通过 Cordis `Token[T]` 注入给 `modules/tables`。
3. **四端统一执行与 HITL 总闸**：Web UI、`/api/v1/tables/*` REST API、MCP Tool 与 Ontology OSDK 进入 `modules/tables` 后统一编译并下推 OSP 行过滤、序列化前执行 PSP 掩码；所有写路径前置校验 `approval_lock_fields` 与绑定 `ActionType.hitl`，命中即生成持久化 `Staging Diff` 挂起 L1 `core/approvals`，批复后原子提交并经 L2 `extsdk.WritebackEnqueuer` 委派 `modules/connectors` 写回外部系统。
4. **向后兼容事件契约**：保留 `extsdk.EventBaseFieldSchemaChanged` 驱动隐式 `ObjectType` 投影；向后兼容扩展 `base.record.upserted` 载荷（增加 `before_diff`/`after_diff`/`changed_fields`/`actor_type`）并新增 `base.record.deleted`。

### 2.6 五位一体官方插件架构、Tier 1.5 官方签名 ESM 与 `connector.discover_schema`

严格对齐 [ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md) 四物种正交定界：

1. **数据引擎内核 `mod-tables`**（物种 1 · Tier B 内置一等代码插件，驻留 `fdbase/fdbase`）：随单静态二进制交付，经 Cordis `Scope` 启停与 LIFO 回收，卸载永不 `DROP TABLE`。
2. **旗舰工作台前端 `@fdbase/plugin-tables-pro`**（物种 1 · **新增 Tier 1.5 官方 Ed25519 签名受信任 ESM 插件**，驻留 `fdbase/plugins/plugin-tables-pro`）：
   - 仅允许经主仓内置官方 Ed25519 根公钥验签的第一方插件声明 `ui.renderMode: "trusted_esm"`；第三方社区插件仍强制锁定 Tier 1 Tone IR 与 Tier 2 `sandbox="allow-scripts"` iframe；
   - 经 `os.Root` 解包至 `<DATA_DIR>/trusted-esm/<plugin-id>/<sha256>/`，同源只读下发、服务端 Nonce 注入 `importmap`、稳定 SDK Façade 导出与 `hostSdkRange` 版本校验，主壳 0 字节增量且 0 CSP 放宽；手机端通过 `platforms` / `mobile_fallback` 自动降级 L1 Tone IR。
3. **表内 4 大标准插件扩展槽**：`table.fieldRenderer`、`table.view`、`table.recordSidebar` / `table.dashboardWidget`、`table.dataSource`。
4. **飞书多维表格连接器 `ext-conn-feishu-bitable`**（物种 1 · Tier C 2 档分架构静态二进制 `.fdbpkg`，驻留 `fdbase/plugins/`，纯 Apache-2.0）：在 L2 `server/pkg/extsdk/connector.go` 与 `server/internal/ext/wire/` 补齐 **`connector.discover_schema`** 协议契约（`DiscoverSchemaRequest`/`DiscoverSchemaResponse`/`TableSchemaDescriptor`/`FieldSchemaDescriptor`，支持选项配色、关联元信息、只读列标记），支撑「影子只读投影 → HITL 审批受控写回 → 一键零拷贝转原生表」三步零停机接管。
5. **零代码行业模板**（物种 2 · Tier A 纯声明式 `.fdbpkg`，驻留 `fdbase/templates/`，纯 Apache-2.0）：仅含 `fld_*` Schema/公式/视图/Workflow/`SKILL.md` 与 `requiresPlugins` 声明，零代码、零业务数据，严守 L5 软装永不覆盖铁律。

### 2.7 洁净室实现与零传染许可红线

本架构重构参考了开源多维表与微内核生态（如 NocoBase、Grist、Baserow、Teable 等）的公开架构思想，但**全部服务端与前端核心逻辑均采用 clean-room 原创实现**；所有新增第三方代码依赖统一执行最严 **Apache-2.0 零传染准入红线**（仅准入 MIT / Apache-2.0 / BSD-3-Clause / ISC），**绝对禁止引入、静态链接或复制任何 AGPL / GPL / SUL / Non-Commercial（如 `Teable apps/`、`APITable`、`AppFlowy`、`NocoDB`、`dhtmlxGantt`、`Handsontable`、`@sx-premium/*` 等）代码或依赖**。

---

## 3. 备选方案与权衡

| 决策维度 | 备选方案 | 拒绝原因 |
| :--- | :--- | :--- |
| **战略定位** | 严守 `ADR-0004` 原文继续冻结多维表前端，仅保留 L1 Tone IR 极简只读表 | 无法满足一线业务团队 60fps 录入、多视图流转与飞书多维表平滑替代诉求，丧失 Ontology 最强可视化入口。 |
| **存储引擎** | 一刀切全量建物理表 / 仅修补单表 JSONB | 全量物理表在数千张草稿小表场景引发 PG 系统目录与 VACUUM 膨胀；纯 JSONB 在 200 万–1,000 万行高密度聚合/JOIN 下存在物理天花板。双层混合存储兼得灵活性与极限容量。 |
| **前端 Grid** | `AG Grid` / `Handsontable` / `Glide Data Grid` | `AG Grid` 分组/透视/导出锁商业 EE；`Handsontable` 为 Non-Commercial 违背许可红线；`Glide Data Grid` 缺失分组/树形/甘特且维护放缓。`VisActor VTable` + `VTable-Gantt` 纯 MIT 开箱即用。 |
| **实时协同** | 引入 Redis + ShareDB 或全表浏览器 CRDT | 引入外部有状态组件违背“单 Go 二进制 + 标准 PG17 + S3”第一性原理；百万行整表入浏览器 CRDT 会导致内存 OOM。 |
| **官方重插件** | 永久焊死主仓或强制塞入 Sandboxed iframe | 焊死主仓会拖慢发版并威胁首包预算；iframe 存在弹窗裁切、快捷键抢占与无法联动 BBox 溯源侧栏的体验硬伤。Tier 1.5 官方 Ed25519 验签 ESM 兼顾零割裂与安全微核。 |

---

## 4. 架构边界与不变量（红线）

1. **L1 微核零膨胀**：`server/internal/core/` 永久锁定 5 个不可变原语（`approvals`/`auth`/`brand`/`gateway`/`ops`），严禁将多维表逻辑回流微核。
2. **L2 纯净边界（Rule 1 & Rule 9b）**：`server/pkg/extsdk/policy` 仅依赖 Go stdlib 与同模块 `pkg/extsdk`，严禁导入 `internal/*` 或任何第三方库；`server/internal/ext/contracts/table_governance.go` 严禁导入 `internal/core/*`、`internal/modules/*` 或 HTTP 框架。
3. **L3 零跨模块 import 与零跨表 SQL**：`modules/tables` 严禁直接导入 `modules/ontology`、`modules/connectors` 或查询 `connector_*`/`ontology_*` 表；所有治理与外部写回均经由 L2 契约与 `compose/ontologywire` 注入。
4. **双 Schema 归属与零豁免棘轮**：新增静态表全部归属 `modules/tables` 并登记 `sql_ownership_lint_test.go`；`mod_tables_data` 与 `mod_tables_views` 由 `modules/tables` 独占操作。
5. **CSP 与信任边界不可退让**：主壳严禁放宽 `'wasm-unsafe-eval'` 或 `worker-src blob:`（`DuckDB-Wasm` 隔离于独立无 Cookie 计算沙箱）；Tier 1.5 `trusted_esm` 仅向内置官方 Ed25519 根公钥验签开放，第三方插件永不放开。
6. **许可证零传染红线**：严禁引入 AGPL/GPL/SUL/Non-Commercial 依赖或复制其源码；`server/pkg/extsdk` 及生态仓保持纯 Apache-2.0。

---

## 5. 分阶段落地与迁移路径

1. **Phase 0（P0 止血修复、宪法修订与 L2 协议定基）**：落地 `DECISIONS.md` #26 与本 ADR、下沉 `server/pkg/extsdk/policy` 双 Dialect 策略库、补齐 `connector.discover_schema` 契约与 `internal/ext/contracts/table_governance.go`，同步修复现网 P0 索引/视图/安全适配缺陷。
2. **Phase 1（PG17 双层存储换核与异步 DAG 重算引擎）**：落地 64 路分区 `table_records`、稀疏 `table_cell_provenance`、号段预分配、单子分区无锁 Auto-Index、Tier-2 `mod_tables_data` 逃生舱、轨 A SQL 下推与轨 B PG17 `SKIP LOCKED` 异步 DAG 队列。
3. **Phase 2（前端 60fps Canvas 换屏、7 大视图、3 大字段与实时协同）**：路由异步拆包落地 VTable / VTable-Gantt / Tone UI 浮层编辑器、补齐 7 视图与 `user`/`attachment`/`ai` 字段、上线 PG17 `LISTEN/NOTIFY` 单元格级协同与 Presence。
4. **Phase 3（表即本体合流、四端零信任安全与 HITL 闭环）**：经 `compose/ontologywire` 注入 `TableGovernanceProvider` 闭环四端 OSP/PSP，激活 `approval_lock_fields` 接入 L1 `core/approvals`，实现隐式 `ObjectType` 投影、表内 `button` 行动列与兼容事件升级。
5. **Phase 4（Tier 1.5 官方插件化生态与 `ext-conn-feishu-bitable` 正式发版）**：落地 Tier 1.5 官方签名 ESM 加载器与四态目录注册，抽离 `@fdbase/plugin-tables-pro` 与表内 4 大扩展槽，发布 `ext-conn-feishu-bitable` 与配套零代码行业模板。

---

## 6. 风险、验收标准与回滚/推翻条件

- **主要风险与缓解**：
  - *OSP 策略 SQL 编译注入风险*：通过 `pkg/extsdk/policy` 静态白名单标识符校验、全参数化 `$N` 绑定、AST 节点/深度硬上限与正负向注入单测门禁彻底封堵；
  - *Tier-1/Tier-2 双存储语义漂移*：由同一套契约与集成回归测试双跑校验，热迁移前强制校验行数与 checksum 并软化行级 FK 杜绝级联误删；
  - *重型前端污染主壳首包或违背 Tone UI*：由 Vite 拆包门禁（`index-*.js ≤ 200 KB gzip`）、`tone.mjs audit`、`tone-ui-compliance.test.ts` 与 `hci-guardrails.test.ts` 自动化守卫。
- **验收标准（Phase 0 基准）**：
  1. `make check-docs`（含 `DECISIONS.md` 顺序与 Append-Only 校验、全仓零断链与零本地路径）全绿；
  2. `server/pkg/extsdk`（含 `policy` 与 `connector.discover_schema`）通过 `go vet ./... && go test -race -count=1 ./...`；
  3. `server/internal/ext/...`（含 `contracts/table_governance.go` 与 `wire`）及 `TestArchitectureBoundary` 全绿。
- **回滚 / 推翻条件**：各阶段均具备独立可回退边界（Tier-2 物理表按表 Opt-in、Tier 1.5 插件卸载自动回退内置轻视图、飞书同步表可随时停用或零拷贝转原生表）；未来若需引入多租户联邦查询或分布式存储引擎，应通过新增 ADR 与 `DECISIONS.md` 条目演进，单二进制基座、零跨模块边界、审批不可绕过与 Apache-2.0 零传染许可红线永不退让。
