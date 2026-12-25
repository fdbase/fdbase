# ADR-0016: FDBase 百倍第一性原理性能优化立宪（对标 Palantir · 512 MB 单二进制 + PG17 + S3）

- **状态**：`Accepted`
- **日期**：2026-12-25
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #39
- **关联议题**：Issue #181
- **演进关系**：在不推翻 [ADR-0001](ADR-0001-blobstore-and-rustfs-default.md)（`BlobStore` 与热缓存）、[ADR-0002](ADR-0002-three-tier-freedom-and-tdd-sealing.md)（三层自由度定界）、[ADR-0003](ADR-0003-layer4-turnkey-fitout-standard.md)（L4 精装与 L5 软装保护）与 [ADR-0004](ADR-0004-open-enterprise-ontology.md)（开源企业数据本体与行动基座）宪法边界的前提下，确立 FDBase 执行引擎与运行时性能宪法
- **影响范围**：`server/internal/core/*` · `server/internal/platform/{db,memory,ha}/` · `server/internal/ext/{contracts,wire,overlay}/` · `server/internal/modules/{ontology,connectors,tables,kb,workflows}/` · `server/internal/storage/migrations/` · `web/src/shell/` · `docs/`

---

## 1. 背景与实测第一性原理诊断

FDBase 的顶层宪法架构（L1 不可变微核 × L2 窄协议腰 × L3 零跨表 SQL 积木 × L4/L5 精装与软装）已经通过自动化静态棘轮全面封版，架构形态健康；然而面向企业级数据本体查询、高吞吐连接器同步、多租户零信任审批与 512 MB 紧凑容器部署实测发现，当前**执行引擎**本质上仍是一个：

> **无缓存的、逐行解释执行的、JSONB 麻袋扫描器，外包串行 I/O 与全局排他锁。**

这导致单机 Go + PostgreSQL 17 的物理算力与 IOPS 极限有 **95%–99.5%** 被白白浪费。所谓「百倍优化」并非依赖单一技巧或堆砌重型分布式组件，而是剥离以下 **5 层正交浪费** 后的乘数叠加：

1. **解释器重复编译**：每次/每行重复执行词法解析、语法树构造与 `expr.Compile`（造成 **100x–226x** CPU 浪费）。
2. **索引盲区与全表扫描**：`TraverseLinks` 整表拉取进 Go 堆内存、聚合放弃 SQL 下推并反复 `OFFSET`、OSP 表达式击穿 GIN/B-Tree 索引（造成 **30x–200x** PG 浪费与 50k 静默截断）。
3. **串行写放大与无变更覆写**：同步链路三次 JSON 编解码、每 500 行重连 TCP/TLS、`::text` 游标击穿源库索引、无 `IS DISTINCT FROM` 刷爆 WAL（造成 **15x–50x** 吞吐与 **16x–31x** WAL 浪费）。
4. **全局排他锁与多 RTT 控制面**：`audit_logs` 单 Org 事务锁在长事务下呈负扩展；Gateway 单次预检 6–9 次 RTT 并执行 3 次全表 `SUM(llm_usage_logs)`（造成 **10x–40x** 并发与延迟浪费）。
5. **碎步交互与 OOM 悬崖**：Agent 需 3–5 轮串行 MCP 往返；VFS 使用 `io.ReadAll` 全量读入堆内存；`AssetCache.Put` 在全局锁下做 O(N) `ReadDir(-1)`；双连接池默认 `20×2=40` PG 连接且无 `GOMEMLIMIT` 硬围栏（造成 **5x–100x** 体验与内存密度浪费）。

### 1.1 实测性能总账（Go 1.27.3 + PostgreSQL 17.12 基线 vs 物理目标）

以下基线数据均来自本仓源码审计与 Apple M5 Pro（Go 1.27.3 + 实时 PostgreSQL 17.12）微基准实测，并经独立红队逐条校正剔除注水，锚定「单静态 Go 二进制（≤ 512 MB RAM）+ 1 个标准 PG17 + 1 个标准 S3」物理边界：

| 维度 | 当前实测基线（Go 1.27.3 + PG17.12） | 优化后物理目标（512 MB + PG17 + S3） | 核验后真实加速比 | 关键证据源码 |
| :--- | :--- | :--- | :--- | :--- |
| **1. Ontology 计算引擎（公式 / Action / OSP / Schema）** | 公式 1k 行：**18.88 ms / 18.78 MB**；Action 单次：**203.4 µs / 224 KB**；OSP 1k 行：**2.26 ms / 3.75 MB**；Schema 反序列化：**141.8 µs + 1 PG RTT** | AOT 编译缓存 + `sync.Pool` VM + 主体折叠 0-alloc OSP：**0.175 ms**（公式）、**0.90 µs**（Action）、**14.9 µs / 0 B**（OSP） | **107.8x** 公式 CPU（**261x** 省内存）；**226.2x** Action CPU（**560x** 省内存）；**152.1x** OSP 内存复核 | [query.go](../../server/internal/modules/ontology/query.go) · [action.go](../../server/internal/modules/ontology/action.go) · [policy.go](../../server/internal/modules/ontology/policy.go) |
| **2. 多跳图遍历与聚合分析（Traverse / Agg / Filter）** | 2 跳 `TraverseLinks`（每表 5k 行、1 起点）：**28.04 ms CPU + 61.8 MB + 30 PG RTT**（50k 行即触发 512 MB OOM）；任何聚合放弃 SQL 下推，250 次 `OFFSET` 扫 **625 万行**并隐式截断 50k；20k–100k 筛选排序 **7.5–250 ms** SeqScan | Tier 1 类型安全索引对齐 SQL + `ext/contracts` 半连接/CTE + `ontology_links` `INCLUDE` 覆盖索引 + SQL `AggregateRows`（**0.2–2.0 ms**，**< 50 KB** 堆） | **50x–200x** 多跳遍历与聚合延迟；**30x–150x** 选择性过滤排序；**> 1,000x** 遍历堆内存削减（消除 50k 截断） | [query.go](../../server/internal/modules/ontology/query.go) · [policy.go](../../server/internal/modules/ontology/policy.go) · [service.go](../../server/internal/modules/connectors/service.go) |
| **3. 数据同步摄入与写回 Outbox（Sync / Writeback）** | 5k 行三次 JSON 编解码：**36.15 ms / 18.64 MB**；每 500 行重连 TCP/TLS；`::text` 游标击穿源库索引（20k 行 **11.46 ms/批**）；无条件 UPSERT：**118–136 ms / 8.25–12 MB WAL / 7.12 MB 全局 GIN**；写回 10s 轮询（p50 **5,000 ms**） | `RawJSON` 透传（**1.02 ms/5k**）+ 强类型游标（**0.52 ms**）+ 持久连接 + 流水线 `UNNEST` + `IS DISTINCT FROM`（**34.0 ms / 0.27 MB WAL**）+ `NOTIFY` 写回（**< 10 ms**） | **35.3x** 编解码 CPU（**61.1x** 省内存）；**15x–50x** 端到端增量同步（200k+ 源库 **100x+**）；**16x–31x** WAL 缩减 / **8.7x** 索引瘦身；**~500x** 写回延迟下降 | [sync.go](../../server/internal/modules/connectors/sync.go) · [driver_postgres.go](../../server/internal/modules/connectors/driver_postgres.go) · [writeback.go](../../server/internal/modules/connectors/writeback.go) |
| **4. L1 零信任微核（Audit / Gateway / Auth / Overlay）** | Audit 16 并发：**1,268 TPS**（负扩展，50 ms 长事务下仅 ~20 TPS）；Gateway 预检：**6–9 RTT + 3 次全表 `SUM(llm_usage_logs)`**；10-attr Auth 命中深拷贝：**553 ns / 800 B**；Overlay 每次 **2 RTT + 3 次合并** | 16 分片同步审计链（`v1`/`v2` 兼容 + 事务末尾写）；Gateway 缓存 + 同步 `llm_budget_rollups` 主键更新（~0.2 ms）；只读冻结 `Principal` + 16 分片 SIEVE；Overlay 不可变缓存 | **10x–16x** 同步审计 TPS（长 `approvals` 事务再叠 **5x–20x**）；**10x–40x** Gateway 控制面预检与 DB 容量；**5x–10x** Auth（0 B）；**~100x** Overlay 读取 | [0007_audit_immutability_and_hitl.sql](../../server/internal/storage/migrations/0007_audit_immutability_and_hitl.sql) · [proxy.go](../../server/internal/core/gateway/proxy.go) · [cache.go](../../server/internal/core/auth/cache.go) |
| **5. L2 Wire RPC、L3 MCP / Workflows 与前端 Tone IR** | Wire UDS 64 KB：**599 µs / 297 KB**（4 次重复 `json.Valid`）；MCP 3–5 轮串行 + 双重 JSON；Workflows 4–5 RTT/步 + O(S²) 重写 `context_json`；Tone IR 多次 HTTP + `limit: 20` 截断 KPI Bug + 每帧击穿 `useMemo` | 零拷贝 JSON-RPC 2.0 Wire v2；`RegisterBatch` + `RawMessage` + 复合图 MCP 工具；CTE + `\|\|` 增量 Workflow（+ 可选 `depends_on` DAG）；`batch-query` + `useSyncExternalStore` + 虚拟滚动 | **8x–12x** Wire v2（零破坏协议）；**5x–10x** Agent 端到端延迟；**3x–5x** 线性 Workflow（**5x–15x** 可选 DAG）；**2x–5x** 首屏水合 / **10x–30x** 交互帧率 + **修复 KPI 失真 Bug** | [mcp.go](../../server/internal/modules/ontology/mcp.go) · [engine.go](../../server/internal/modules/workflows/engine.go) · [tone-ir-ontology.ts](../../web/src/shell/tone-ir-ontology.ts) |
| **6. 512 MB 内存密度与 KB VFS / S3 I/O** | 无 `GOMEMLIMIT`；双连接池默认 `20×2=40` PG 连接；VFS `io.ReadAll` 全量读 S3 到堆；本地写 3 次磁盘 / 2 次 `fsync`；`AssetCache.Put` 全局锁下 O(N) `ReadDir(-1)`（3k 文件 **4.9 ms**） | `GOMEMLIMIT=400MiB` + `pooled=12 / direct=4` + cgroup 对齐 `admission.go` + `PresignGet`(≤60s+ACL)/`GetRange` + 统一 CAS 惰性 POSIX 硬链 + O(1) LRU（**0.12 ms**） | **39.8x–100x** `AssetCache.Put`；**3x** 磁盘写入削减；稳态 RSS **< 155 MB**（消除全部 3 处 OOM 悬崖） | [manager.go](../../server/internal/platform/db/manager.go) · [admission.go](../../server/internal/platform/memory/admission.go) · [asset_cache.go](../../server/internal/modules/kb/asset_cache.go) · [vfs_service.go](../../server/internal/modules/kb/vfs_service.go) |

---

## 2. 决策结论

正式确立 FDBase **五大 Palantir 对标第一性原理性能支柱** 与 **512 MB RAM 显式内存硬预算**，在零新增外部硬件/基础设施、零牺牲零信任安全与 L1–L5 架构边界的前提下，分阶段完成单机 Go + PG17 + S3 物理潜能的全面释放。

### 2.1 支柱 1：AOT 预编译 Ontology 元数据与主体折叠策略虚拟机

对标 Palantir Foundry **OSv2 Ontology Metadata Service**（变更时一次性编译为不可变快照推送至服务节点，杜绝请求时逐行解释）：

1. **不可变 `CompiledOntology` LRU 缓存**：
   - 按 `(spaceID, namespace)` 缓存不可变快照，本地提交同步失效，跨副本复用 `platform/ha` PG `LISTEN/NOTIFY` 失效广播（与现有 `tables/schema_cache.go` 机制保持一致）。
   - 写入/加载时一次性预编译为：O(1) 属性与关联查找表、预解析 OSP/PSP AST（静态标注 `principalOnly` 子树）、预编译 `expr` `*vm.Program` / 快速 AST（复用 `tables/formula_fast.go` 并配 `sync.Pool` VM）。
   - 同步缓存 `(spaceID, slug) -> tableID` 与 `spaceSlug -> (spaceID, orgID)` 映射，消除每请求多余的元数据 RTT 与 JSON 反序列化。
2. **主体折叠（Principal-Folded）0-Alloc 策略求值**：
   - 每次请求入口将 OSP/PSP AST 中 `principal.*` 子树预先常量折叠、将 `in` 列表转为哈希集合，产出 0 分配求值闭包（1k 行从 **2.26 ms / 3.75 MB** 降至 **14.9 µs / 0 B**，**152.1x** 提速）。
   - 即使在 SQL 下推之外继续保留逐行纵深防御内存复核，开销也几乎归零。
3. **零拷贝行所有权管线与 Action 单次求值**：
   - 为 `BackingRecord.Properties` 引入所有权标记并开启 `OmitCellSources: true`，将每行 4 次 map 浅拷贝压缩至 1 次。
   - Action 的 Patch 表达式仅求值一次并复用于 `projected`、`stagingDiff` 与 `commit` 阶段（实现 **226.2x** CPU 提速与 **560x** 内存削减）。

### 2.2 支柱 2：OSv2 混合存储——Tier 1 索引对齐 SQL 与 `ext/contracts` 下推为主 + Tier 2 `ont_serving.*` ADR 门禁

对标 Palantir Foundry **OSv2 + Phonograph Funneling**，确立「Tier 1 为默认生产主架构、Tier 2 为独立 ADR 门禁级可选跃升」的双层存储路线：

1. **Tier 1（默认生产主架构：零数据冗余、零跨模块 SQL，Phase 1 交付 30x–200x）**：
   - **类型安全索引对齐 SQL 编译器**：
     - 仅对**正向（非否定）**且经过严格写入规范化的 `string` / `boolean` / `enum` / `uuid` 属性下推 `data @> '{"k":"v"}'::jsonb`（命中 `idx_tr_data_gin`）；
     - 对所有**否定谓词（`!=`、`NOT`）**以及数值、日期、混合类型属性，统一生成 `fdbase_jsonb_num(data -> 'k')` / `fdbase_jsonb_text(data -> 'k')` / `fdbase_jsonb_iso_utc(data -> 'k')`，命中 `tables`/`connectors` 的动态局部 B-Tree 索引，100% 保持与内存 `policyValuesEqual` 一致的类型转换语义；
     - 在 `UpsertSchema` 时自动 `CONCURRENTLY` 补齐 OSP `ReferencedProps`、`LinkType.Join` 键与 `PrimaryKey` 的局部表达式 B-Tree 索引。
   - **L2 `ext/contracts` 下推 SPI（严守 `arch_boundary_test.go` Rule 9b）**：
     - 在 `internal/ext/contracts` 新增 `QueryByKeys`、`AggregateRows`、`TraverseJoinChain` 契约，SQL 仍 100% 封闭在各数据表所属模块内执行；
     - `AggregateRows` 将 `COUNT/SUM/AVG/MIN/MAX/GROUP BY` 原生下推至 PG17（1 RTT，彻底消灭 250 RTT `OFFSET` 扫描悬崖与 50k 静默截断）；
     - `TraverseLinks` 将 `FromIDs` 下推至第 0 跳、空前沿立即短路、为 `ontology_links` 补齐 `INCLUDE` 覆盖索引走 Index-Only Scan，逐跳走 `WHERE key = ANY($1)` 半连接或同模块 `WITH hop0..hopN` 单 SQL CTE（**50x–200x** 延迟优化，**> 1,000x** 堆内存削减）。
   - **游标分页与单 RTT 计数**：消除 `ConnectorsAdapter` 中的 `OFFSET` 分页循环，全面切换为 `(source_pk > $cursor)` 键集游标与 `SkipTotal` / `COUNT(*) OVER()`。
2. **Tier 2（Phase 2 独立 ADR 门禁下的可选 OSv2 强类型投影）**：
   - 仅当实测超过 **10 万行跨异构源（ERP + Native Table + VFS）多跳图连接或 OLAP 聚合** 且 Tier 1 触及物理上限时，经由独立 ADR 审批方可启用 `ont_serving.*`（由 `modules/ontology` 独占的 PG17 原生强类型列物理投影表 + `ontology_edit_funnel` 同步写回屏障）。
   - **强制同步水位安全闸门**：任何涉及 OSP 策略引用的列必须携带同步水位 / RYOW（Read-Your-Own-Writes）屏障；一旦检测到 `serving_watermark < source_watermark`，必须自动回退至规范主表查询，彻底消除异步最终一致性下的权限滞后泄密窗口。

### 2.3 支柱 3：Foundry 零解码 `UNNEST`+`IS DISTINCT FROM` 流式同步与 `NOTIFY` 写回

对标 Palantir Foundry **Incremental Pipelines** 与实时写回 Worker：

1. **`RawJSON` 透传 + 持久 `SyncSession`**：
   - 扩展 `ProjectedRecord` 支持 `RawJSON json.RawMessage`，直接对原始字节流计算 SHA-256 校验和，消灭 `Unmarshal → Marshal → Marshal` 三重编解码（**35.3x** CPU / **61.1x** 内存优化）。
   - 同一轮同步复用持久连接池化 PG 连接或 HTTP/2 Keep-Alive `SafeHTTPClient`，以流式检查点替代当前 50k 行硬上限。
2. **上游强类型键集游标**：
   - 同步会话初始化时查询一次源表列 OID，生成 `(t.cursor_col, t.pk_col) > ($1, $2)` 原生类型条件，彻底终结 `::text` 强转击穿源库 B-Tree 索引（20k 行 **22.1x**、200k+ 行 **200x+**）。
3. **双缓冲流水线 + `UNNEST` + `IS DISTINCT FROM`（默认写入协议）**：
   - 并发预取下一批的同时，以 **2,000–5,000 行/事务** 执行 `UNNEST` + `WHERE source_checksum IS DISTINCT FROM EXCLUDED.source_checksum OR deleted_at IS DISTINCT FROM EXCLUDED.deleted_at` 幂等写入（实测 **34.0 ms / 0.27 MB WAL**，WAL 锐减 **16x–31x**，零 `pg_class` 目录膨胀且 100% 兼容 PgBouncer Pooled-DSN）。
   - 仅在 **> 10 万行冷启动全量回灌** 场景下经 Direct-DSN 启用 `COPY`（**25.7 ms**）。
   - 将 `last_synced_at` 水印从逐行投影表迁移回 `connector_sources`/`connector_sync_runs` 以解锁 PG17 **HOT Update**，开启 `fillfactor=85` + `COMPRESSION lz4`，移除全局无过滤 `idx_connector_projections_payload_gin`（索引瘦身 **8.7x**）；同步在 `tables` 落地 `UNNEST` 批量写与 `table_sequences` 批量取号。
4. **事件驱动聚合写回 Outbox**：
   - 写回任务入队即发 PG `NOTIFY fdbase_writeback`，将写回 p50 延迟从 **5,000 ms** 降至 **< 10 ms（~500x）**；保留低频兜底轮询保底不丢任务。
   - 按 `connector_id` 分组批处理（每连接器仅查 1 次配置、解 1 次 Vault 密钥、复用 1 个连接）并支持 4–8 路并发，执行结果单条 `UNNEST` 批量回写。

### 2.4 支柱 4：Apollo 16 分片同步审计链、同步 `llm_budget_rollups`、零破坏 JSON-RPC Wire v2 与流式 CAS VFS

对标 Palantir **Apollo** 高密度多租户控制面（严守零新增 `internal/core/*` 子包、零削弱安全边界）：

1. **向后兼容的 16 分片同步审计链 + 事务末尾落账**：
   - 为 `audit_logs` 与 `audit_log_chain_heads` 增加 `chain_shard SMALLINT NOT NULL DEFAULT 0`，主键升级为 `(org_id, chain_shard)`；历史 `shard=0` 保留 `v1|...` 校验兼容，新写入按确定性哈希落入 16 分片并采用 `v2|<shard>|...` 哈希格式，每 5 秒写入 `audit_merkle_epochs` 完成跨分片根锚定，同步升级 `VerifyAuditChain` 与 `sql_ownership_lint_test.go`。
   - 将 `core/approvals` 中的 `insertAuditLog` 移至 `COMMIT` 前最后一条语句，`ExpirePending` 改为单条 `UNNEST`。同步 16 分片触发器直接交付 **10x–16x** 纯写并发，叠加长事务锁持有期从 50 ms 压至 < 0.5 ms 后，高并发审批写吞吐再叠 **5x–20x**。
2. **L1 快照缓存与多副本强一致预算 Rollup**：
   - **Gateway**：路由/策略与内存态解密凭据走有界 L1 缓存，凭据轮换/吊销强制通过 `ha.ControlBus`（PG `LISTEN/NOTIFY`）跨副本秒级失效并配 60s 短 TTL；引入 **`llm_budget_rollups`** 替代每次预检 3 次全表 `SUM(llm_usage_logs)`——对硬上限租户或预算消耗超 80% 强制执行**同步原子主键 `UPDATE`（~0.2 ms）**，保住多副本 Fail-Closed 零超支；仅明细 `llm_usage_logs` 走 100 ms `UNNEST` 批量落盘（同步登记 `sql_ownership_lint_test.go`）。
   - **Auth & Overlay**：缓存中的 `Principal` 冻结为只读不可变对象 + 16 分片 SIEVE 淘汰（消灭 553 ns 深拷贝与全局写锁升级，**5x–10x / 0 B**）；`ext/overlay` 增加 EventBus 失效 L1 缓存（**~100x**）。
3. **零破坏 L2 JSON-RPC 2.0 Wire v2 优化**：
   - 严格遵守 [DECISIONS.md](../DECISIONS.md) #11/#19 的单协议腰铁律，保持既有 JSON-RPC 2.0 线缆格式 100% 兼容，直接在帧解析链路消除 **4 次重复 `json.Valid`**、启用 `sync.Pool` 缓冲 + `net.Buffers`（`writev`）+ 连接级取消监听，无痛获得 **8x–12x** 吞吐提速与 ~90% 堆分配削减。
4. **流式零拷贝 CAS VFS + O(1) `AssetCache`**：
   - 以 Space ACL 校验 + **≤ 60s TTL 的 `PresignGet`** 或流式 `BlobStore.GetRange` 彻底替换全量 `io.ReadAll`。
   - 统一 `AssetCache` 与 `LocalCASBlobStore`，消除 3 次磁盘写入与 2 次 `fsync`，并在进入 UID `10002` Agent 沙盒前通过**惰性只读硬链 / 按需水合**完整保留 [DECISIONS.md](../DECISIONS.md) #8 确立的 POSIX 工具体验。
   - `AssetCache` 淘汰从全局锁下 O(N) `ReadDir(-1)` 升级为内存 `container/list` + `map` O(1) LRU（**39.8x–100x**）；折叠 `ListTreeChildrenForCaller` 7 次 SQL 查询为 1 次。

### 2.5 支柱 5：AIP 复合图与零拷贝推演沙箱 + Workshop 响应式批处理

对标 Palantir **AIP Logic / Batched ObjectSets**、**Foundry Scenarios** 与 **Workshop Reactive Store**：

1. **AIP 复合图 MCP 工具与零拷贝 Scenario 推演**：
   - 提供 `ontology_graph_query`（单次 MCP/API 完成过滤 + 多跳遍历 + SQL 聚合）与 `ontology_scenario_simulate`（纯内存只读 `ScenarioOverlay` 串联多步 Action 推演，< 1 ms、0 DB IOPS、一键打包送审 L1 HITL），将 Agent 3–5 轮串行调用压缩至 **1–2 轮（5x–10x 端到端提速）**。
   - 新增 `ToolRegistry.RegisterBatch` 消除 O(N² log N) 启动风暴；MCP `StructuredContent` 透传 `json.RawMessage`（**2.9x CPU / 3.6x RAM / 2x 省 Token**）。
2. **向后兼容的 Workflows CTE 合并与可选 DAG**：
   - 保持既有线性步骤执行语义不变，通过单 CTE 持久化 + PG `context_json = context_json || $2::jsonb` 增量追加 + `UNNEST` 定时抢占，让现有 Workflow 无感提速 **3x–5x**；新增显式 `depends_on` / `parallel_group` 字段解锁 **5x–15x** 并发 DAG Wave。
3. **Workshop 响应式批查询与 Tone IR 渲染修复**：
   - 新增 `POST /api/v1/ontology/batch-query` 单 RTT 并发拉取整页对象集与 SQL 下推 KPI（提速 **2x–5x** 水合并彻底修复当前前端 `limit: 20` 截断导致 KPI 算错的 Bug）。
   - `L1ToneBlockView` 改为 `useSyncExternalStore` 按块订阅 + 稳定引用 + `ToneDataGridBlock` 虚拟滚动 + 单遍 `validateToneIRProps`（交互帧率 **10x–30x**，严格维持前端 gzip ≤ 200 KB）。

### 2.6 512 MB RAM 容器显式内存预算

针对 512 MB RAM 生产紧凑容器，确立硬围栏与分项预算，目标**稳态 RSS 120–155 MB**，留足 **> 250 MB** 突发与内核页缓存余量，彻底消除全部 3 处 OOM 悬崖：

- **运行时硬围栏**：进程启动时执行 `debug.SetMemoryLimit(400 << 20)`（即 `GOMEMLIMIT=400MiB`，容器内按 `min(400MiB, 0.8 × cgroup_limit)` 推导）。
- **双连接池收敛**：改造 [manager.go](../../server/internal/platform/db/manager.go) 默认 `MinMaxConns=20`（对 `pooled` 与 `direct` 各开 20 个连接 = 40 个 PG 后端）为 **`pooled=12, direct=4`**（合计 16 个连接）。
- **准入水位对齐**：改造 [admission.go](../../server/internal/platform/memory/admission.go) 按 `cgroup_limit - 160 MB` 动态计算重任务准入水位，避免大查询/同步叠加击穿容器限额。

| 内存预算分项 | 显式上限配额 | 关键构成与管控手段 |
| :--- | :---: | :--- |
| **Go 运行时 + 静态二进制 + 16 PG 连接池** | **45 MB** | 静态二进制常驻段 + `pooled=12 / direct=4` 连接缓冲 |
| **有界 L1 不可变缓存池（总上限）** | **40 MB** | `CompiledOntology` 16 MB + Auth 16-shard SIEVE 12 MB + Gateway/Overlay/Space 8 MB + `AssetCache` 元数据 4 MB |
| **`sync.Pool` 流式与 VM 复用缓冲** | **20 MB** | 表达式 VM、JSON-RPC Wire v2 读写缓冲、流式分片缓冲 |
| **活跃请求 + 双缓冲同步工作集** | **30–50 MB** | 2k–5k 行 `RawJSON` 双缓冲批处理 + 流式请求上下文（受 `admission.go` 限流） |
| **峰值总 RSS（目标）** | **≤ 155 MB** | 相对 512 MB cgroup 上限保留 **> 250 MB** 安全缓冲 + `GOMEMLIMIT=400MiB` 软护栏 |

---

## 3. 被否决的备选方案与红队 9 项纠偏记录

在方案定稿前，经由一轮独立代码红队审校（核验 15+ 处核心源码及 `arch_boundary_test.go` / `sql_ownership_lint_test.go` 边界棘轮），明确否决了以下 **9 项** 容易在生产引发安全泄密、数据不一致或架构倒退的备选设计：

| # | 被否决的备选方案 | 红队识别的致命陷阱 / 拒绝原因 | 采纳的最终方案 |
| :--- | :--- | :--- | :--- |
| **1** | 对所有 OSP 谓词（含 `!=`、`NOT` 与数值/混合字段）统一使用 `data @>` 下推 GIN | JSONB `@>` 对类型严格匹配且否定形式与内存弱类型比较语义不一致，会引发**否定谓词类型假阳性**，静默放行或误杀行级权限数据。 | 仅正向且写入规范化的 `string`/`boolean`/`enum`/`uuid` 走 `@>`；所有 `!=`/`NOT` 及数值/日期/混合字段统一生成 `fdbase_jsonb_*` 命中局部 B-Tree，100% 对齐 `policyValuesEqual`。 |
| **2** | 异步延迟计算审计链哈希（先写普通日志，后台异步串链） | 牺牲事务内防篡改封账保证：进程崩溃或恶意篡改可在异步追平窗口期注入伪造记录；同时若不兼容旧哈希格式将破坏历史链校验。 | **16 分片同步审计链**（`chain_shard` `v1`/`v2` 双兼容 + 事务末尾写 + 每 5 秒 `audit_merkle_epochs` 根锚定），同步更新 `VerifyAuditChain`，诚实标定 **10x–16x** 纯写并发（+ 长事务 **5x–20x**）。 |
| **3** | 增量同步默认采用高频 `CREATE TEMP TABLE` + `COPY` + `INSERT ... SELECT` | 高频建删临时表会引发 PG17 `pg_class`/`pg_attribute` 系统目录膨胀与 autovacuum 抖动，且临时表与 PgBouncer 事务池（Pooled-DSN）根本冲突。 | 默认采用 **`UNNEST` + `IS DISTINCT FROM`**（34.0 ms / 0.27 MB WAL，100% 兼容 Pooled-DSN）；仅 > 10 万行冷启动全量回灌经 Direct-DSN 使用 `COPY`。 |
| **4** | 引入破坏性自定义二进制 Wire 协议替代 JSON-RPC 2.0 | 直接违背 [DECISIONS.md](../DECISIONS.md) #11/#19 的 L2 单协议腰铁律，迫使所有外部多语言插件 SDK 重写编解码并造成协议分裂。 | 维持 JSON-RPC 2.0 线缆格式不变，在现有帧层砍掉 **4 次重复 `json.Valid`** + `sync.Pool` + `writev`，零破坏交付 **8x–12x** 提速。 |
| **5** | 自动探测并并行执行存量线性 Workflow 步骤 | 存量无 `depends_on` 声明的线性流程可能依赖隐式顺序副作用或串联 `approval_gate` 审批闸门，自动重排会导致数据竞态或绕过人工审批。 | 存量线性流程严格保序，通过单 CTE + `\|\|` 增量追加 + `UNNEST` 抢占无感提速 **3x–5x**；仅对显式声明 `depends_on`/`parallel_group` 的流程开启并发 DAG Wave。 |
| **6** | 将异步物化的 `ont_serving.*` 强类型投影表直接作为默认查询主路径 | 异步同步存在最终一致性窗口，当 OSP 策略依赖的业务列刚发生权限变更而投影尚未追平时，会导致**权限滞后泄密**；且过早引入双写与数据冗余。 | 锁定零冗余 **Tier 1 索引对齐 SQL + `ext/contracts` 下推** 为默认主架构；**Tier 2（`ont_serving.*`）**退居 Phase 2 独立 ADR 门禁，强制同步水位/RYOW 回退闸门。 |
| **7** | Gateway 预算扣减纯异步批结算 + 长 TTL 本地凭据缓存 | 多副本部署下纯异步结算会在突发并发时击穿硬预算上限；长 TTL 缓存会导致已吊销密钥继续放行，破坏零信任 Fail-Closed 底线。 | 硬上限租户或消耗超 80% 强制**同步原子主键 `UPDATE llm_budget_rollups`**（~0.2 ms），仅明细日志异步 `UNNEST`；凭据缓存绑定 `ha.ControlBus` 秒级失效 + 60s 短 TTL。 |
| **8** | 统一 CAS 后彻底放弃本地 POSIX 文件路径，或下发长 TTL / 无校验 S3 预签名 URL | 废除本地 POSIX 路径将破坏 [DECISIONS.md](../DECISIONS.md) #8 确立的 Agent POSIX 工具体验；无 ACL 或长 TTL 预签名链接存在越权泄漏与传播风险。 | 统一 `AssetCache` 与 `LocalCASBlobStore` 配合**进入 UID `10002` 沙盒前惰性只读硬链/水合**；`PresignGet` 强制 Space ACL 鉴权 + **≤ 60s TTL**。 |
| **9** | 保留双池 `20×2=40` 连接默认值，或直接按未经校正的理论倍率立项 | 40 个 PG 后端连接在 512 MB 容器下挤占显著内存与 PG 侧连接配额；前端已有 `Promise.all` 并行加载、Gateway 外部 LLM RTT 占主导，夸大倍率会误导验收标准。 | 压降连接池至 **`pooled=12 / direct=4`** 并校准全表真实口径（Gateway 明确为“控制面预检/DB 容量” **10x–40x**，前端水合校准为 **2x–5x**）。 |

---

## 4. 架构边界与不变量（红线）

以下红线由仓库静态门禁与自动化回归永久锁死，任何性能优化不得以突破这些边界为代价：

1. **零新增外部有状态基础设施红线**：始终坚守「单静态 Go 二进制（≤ 512 MB RAM）+ 1 个标准 PG17 + 1 个标准 S3（RustFS/`local`）」，绝不引入 Spark、Kafka、Neo4j、Elasticsearch 或独立缓存集群（如强制 Redis）。
2. **L1 微核永久 5 原语红线**：`server/internal/core/` 永久锁定为 `approvals` / `auth` / `brand` / `gateway` / `ops` 5 个子包（由 `TestCoreSubpackageAllowlist` 守卫）；性能优化仅在既有原语与 `internal/platform/*` 内演进，绝不向微核塞入业务域逻辑。
3. **L2 单协议腰与零反向依赖红线**：`ext/wire` v2 严守 JSON-RPC 2.0 语义兼容；新增下推查询契约（`QueryByKeys`、`AggregateRows`、`TraverseJoinChain`）统一收口于 `internal/ext/contracts`，严禁 L2 包反向依赖 `internal/modules/*`。
4. **L3 零跨模块直连 SQL 红线**：所有跨模块数据查询/聚合/遍历严格经由 `ext/contracts` SPI 路由至数据归属模块执行；任何新增表（如 `audit_merkle_epochs`、`llm_budget_rollups`）必须在 `sql_ownership_lint_test.go` 登记唯一归属模块，维持零豁免。
5. **零信任安全不可降级红线**：
   - OSP/PSP 必须维持 Fail-Closed 与写前/返回前强制裁剪，禁止任何 SQL 注入向量或弱类型假阳性；
   - 审计链必须维持事务内同步哈希封账与 `v1`/`v2` 向后兼容校验；
   - HITL 审批、Vault 密钥隔离与双 UID（`10001`/`10002`）沙盒边界不可绕过；
   - `PresignGet` 强制 Space ACL 鉴权且 TTL ≤ 60s。
6. **L5 客户软装与前端轻量化红线**：所有 Schema/索引自动补齐、Workflow 升级与 Tone IR 渲染重构均不得覆写 L5 Tenant Overlay 或触发自动 `DROP TABLE`；前端主包严格维持 gzip ≤ 200 KB。

---

## 5. 分阶段落地路线与验收标准

### 5.1 Phase 0：止血与 AOT CPU 速赢（1–2 周）

- **核心交付**：
  1. **512 MB 内存与 I/O 止血**：`GOMEMLIMIT=400MiB` + 双连接池 `pooled=12 / direct=4` + `admission.go` cgroup 对齐 + VFS `GetRange`/`PresignGet`（≤ 60s + Space ACL）+ O(1) 内存 LRU `AssetCache`。
  2. **Ontology AOT 与 MCP 速赢**：`CompiledOntology` LRU 缓存（含 `platform/ha` 失效）+ fast-AST/`sync.Pool` VM + 主体折叠 0-alloc OSP/PSP + Action 单次求值 + `ToolRegistry.RegisterBatch` + MCP `RawMessage` 透传。
  3. **连接器同步与写回止血**：`UNNEST` + `IS DISTINCT FROM` + `RawJSON` 透传 + 强类型键集游标 + PG `NOTIFY fdbase_writeback` + `ontology_links` `INCLUDE` 覆盖索引 + `ConnectorsAdapter` 游标分页。
  4. **微核与前端零风险提速**：只读冻结 `Principal` + 16 分片 SIEVE + `ext/overlay` EventBus 缓存 + Tone IR `useMemo` 稳定引用与虚拟滚动修复。
- **阶段验收标准**：
  - Ontology 微基准达成：公式 1k 行 ≤ 0.5 ms（≥ 35x，目标 107x）、Action 单次 ≤ 5 µs（≥ 40x，目标 226x）、OSP 1k 行 0 B 分配 ≤ 30 µs；
  - 增量同步无变更批次 WAL 缩减 ≥ 15x，`RawJSON` 编解码提速 ≥ 25x，写回触发 p50 延迟 < 50 ms（目标 < 10 ms）；
  - 512 MB 容器压测下 VFS 大文件读取与 50k 行遍历零 OOM，稳态 RSS < 200 MB（目标 ≤ 155 MB）；
  - `make check`（含 `make check-docs`、`arch_boundary_test.go`、`sql_ownership_lint_test.go`、`go test -race` 与 Web 检查）100% 绿灯。

### 5.2 Phase 1：主引擎重构与 Tier 1 全闭环（3–5 周）

- **核心交付**：
  1. **Tier 1 类型安全 SQL 与跨模块 SPI**：索引对齐 SQL 编译器（`@>` 仅正向规范化列 + `fdbase_jsonb_*` 覆盖否定与数值/日期）+ `ext/contracts` `QueryByKeys`/`AggregateRows`/`TraverseJoinChain` + `UpsertSchema` 自动 `CONCURRENTLY` 局部 B-Tree + `tables` `UNNEST` 批写与序列批量取号。
  2. **16 分片同步审计链**：`chain_shard` 迁移（`v1`/`v2` 兼容）+ `audit_merkle_epochs` 每 5 秒根锚定 + `VerifyAuditChain` 升级 + `core/approvals` 事务末尾落账与 `UNNEST` 过期清理。
  3. **Gateway 强一致控制面**：路由/凭据 L1 缓存（`ha.ControlBus` 秒级失效 + 60s TTL）+ 同步 `llm_budget_rollups` 主键更新 + 100 ms `UNNEST` 明细批量落盘。
  4. **Foundry 流式同步与并发写回**：持久 `SyncSession` + 双缓冲 `UNNEST` 流水线 + HOT Update `connector_projections`（移除全局无过滤 GIN）+ 按 `connector_id` 分组 4–8 路并发写回。
  5. **Wire v2、Workflows、Workshop 与统一 CAS**：零拷贝 JSON-RPC Wire v2 + CTE/`\|\|` Workflows（及可选 `depends_on` DAG）+ `POST /api/v1/ontology/batch-query` 修复 `limit: 20` KPI Bug + `useSyncExternalStore` 按块订阅 + 统一 CAS 与惰性 POSIX 硬链。
- **阶段验收标准**：
  - 2 跳 `TraverseLinks` 与 SQL `AggregateRows` 延迟 ≤ 5 ms、堆分配 < 256 KB（相对基线 50x–200x），彻底消除 50k 静默截断；
  - 16 并发审计写吞吐 ≥ 10x 基线，长事务审批压测无死锁且 `VerifyAuditChain` 对混合 `v1`/`v2` 历史与新分片 100% 校验通过；
  - 多副本 Gateway 预算硬上限压测零超支，凭据吊销经 `ha.ControlBus` 在 1 秒内全副本生效；
  - 前端 `limit: 20` KPI 回归用例全绿，主包 gzip ≤ 200 KB；
  - 全仓 `arch_boundary_test.go`、`sql_ownership_lint_test.go`、OpenAPI 一致性与 `fdbase-conformance` 100% 绿灯。

### 5.3 Phase 2：AIP 推演沙箱与门禁级 Tier 2 OSv2 跃升（4–6 周）

- **核心交付**：
  1. **AIP 复合图与 Scenario 推演**：`ontology_graph_query` 与纯内存零拷贝 `ScenarioOverlay`（多步 What-If 推演 < 1 ms、0 DB IOPS、单次送审 L1 HITL）。
  2. **高写表与冷热治理**：高写表可选异步 `search_tsv` FTS 更新与 S3 冷热对象生命周期 GC。
  3. **独立 ADR 门禁下的 Tier 2 `ont_serving.*`**：仅在实测跨异构源 > 10 万行多跳图/OLAP 触及 Tier 1 物理上限时，另立 ADR 审批启用强类型物理投影表 + `ontology_edit_funnel` + 同步 OSP 水位回退屏障。
- **阶段验收标准**：
  - 典型多步 Agent 调研+行动任务端到端 MCP 轮次从 3–5 轮降至 1–2 轮，`ontology_scenario_simulate` 纯内存推演 p99 < 5 ms 且产生 0 条数据库写操作；
  - 若触发 Tier 2 启用，必须具备独立 ADR、同步水位滞后自动回退测试与千万级对象 PG17 压测报告。

---

## 6. 风险、监控与回滚/推翻条件

- **主要风险与缓解**：
  - *缓存一致性漂移*：所有跨副本 L1 缓存（`CompiledOntology`、Gateway 路由/凭据、Overlay）统一接入 `platform/ha` `LISTEN/NOTIFY` 控制总线并强制有限 TTL 兜底，单副本内提交同步失效。
  - *PG17 自动建索引锁表或磁盘膨胀*：Schema 自动补齐局部 B-Tree 强制使用 `CREATE INDEX CONCURRENTLY` 且仅针对 OSP `ReferencedProps` / `LinkType.Join` / `PrimaryKey` 精准建索引，严禁对全量 JSONB 键盲目铺索引。
  - *性能回退腐化*：将核心微基准（Ontology 公式/Action/OSP、`RawJSON` 编解码、Wire v2 帧解析、`AssetCache` LRU）固化在 `server/` 基准测试套件中，作为重大变更的回归基线。
- **回滚与推翻条件**：
  - Phase 0 / Phase 1 各项优化均保持对既有 API、L2 JSON-RPC 2.0 协议、历史 `v1` 审计链与 L5 Tenant Overlay 的 100% 向后兼容；缓存、批处理并发度与连接池配额均支持通过环境变量/配置安全降级回退。
  - 仅当未来业务规模实测突破单机 PG17 物理承载上限（如 > 5,000 万高频活跃对象跨源图分析），且 Tier 1 + Tier 2 均已验证触顶时，方可通过新 ADR 评估引入外部专用分析引擎；零信任微核 5 原语、HITL 审批不可绕过与 L5 软装主权红线永不退让。
