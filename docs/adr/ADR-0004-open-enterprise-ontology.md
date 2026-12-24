# ADR-0004: 开源企业数据本体与行动基座（Open Enterprise Ontology × Supabase）架构立宪

- **状态**：`Accepted`
- **日期**：2026-12-24
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #19
- **影响范围**：`docs/` · `server/internal/core/auth/` · `server/pkg/extsdk/` · `server/internal/ext/wire/` · `server/cmd/fdbase-conformance/` · `server/internal/modules/{ontology,connectors}/` · `server/internal/ext/fitout/` · `web/src/`

---

## 1. 背景与要解决的问题

经过 L1–L3 三层自由度封版（[ADR-0002](ADR-0002-three-tier-freedom-and-tdd-sealing.md)）与 L4 行业中立精装房工程体系封版（[ADR-0003](ADR-0003-layer4-turnkey-fitout-standard.md)），FDBase 已经具备生产级安全微核、Cordis LIFO 插件母板、标准 PG17 + S3 双引擎、L1 Tone IR 声明式渲染以及 `.fdbpkg` 离线签名交付能力。

然而在面向企业现场 FDE（Forward Deployed Engineering）与 AI Agent 落地时，代码库暴露出两个亟待拍板的结构性问题：

1. **产品物种张力**：重型办公交互模块（会议音视频、聊天工作台、重型多维表看板、项目管理 UI 与桌面壳）已占据前端大部分代码量，对外稀释了 FDBase 真正不可替代的核心壁垒——**企业多模态数据基座 + AI 零信任行动治理 + 零 Fork 精装交付**。
2. **缺少串联现有 70% 能力的“金线”**：`tables`（强类型字段/乐观锁/单元格血缘/Staging Diff）、`kb`（VFS 文件）、`collab`（`fdb://` 图谱）、`core/approvals`（L0–L3 HITL 总闸）、`ext/wire` v2 与 `Tone IR` 彼此完备，但缺乏顶层统一的 **Enterprise Ontology（语义/动力/动态安全）** 与 **Enterprise Data Connectors（物化投影 + 受控写回）** 协议，导致 AI Agent 仍需拼装底层表/接口、企业存量 ERP 数据接入缺乏统一血缘与写回边界、FDE 无法通过一份声明同时驱动 REST / MCP / OSDK / Tone IR Workshop / 沙箱评测。

---

## 2. 决策结论

正式确立 FDBase 的战略物种定位与 L1/L2 协议宪法：

> **FDBase = Supabase 的标准 PostgreSQL 极简开发者哲学 × Palantir Foundry 的企业数据本体与行动模型 × AI-Native 零信任治理微核。**

### 2.1 四层能力归位与办公套件战略冻结
按「共性 → 个性」将全栈能力清晰归位，与既有 L1–L5 工程架构无缝对齐：

| 能力层 | 工程归属 | 核心职责与取舍 |
| :--- | :--- | :--- |
| **第一层：坚实基座（L1 Solid Core）** | `internal/core/*`、`internal/platform/*`、`internal/storage` | PG17 双 DSN、S3/`local` BlobStore + `os.Root`、Auth/RBAC/OIDC + **`Principal.Attrs` ABAC 属性信封**、Space ACL、Vault、双 UID（`10001`/`10002`）、`netsec`、LLM Gateway、HITL 审批、审计、Ed25519 更新 |
| **第二层：协议与运行时总线（L2 Locked Protocol）** | `pkg/extsdk`、`internal/ext/*`、`cmd/fdbase-conformance` | `fdb://`、`ManifestV2`、**`fdbase.ontology/v1`**、**`fdbase.connector/v1`**、**Tone IR `ontology://` & `action://` 绑定（Go↔TS 100% 对齐）**、**`ext/wire` v2（`connector.sync_batch` / `connector.writeback` / `action.execute`）**、`.fdbpkg` Fit-Out、RFC 7396 Overlay、**`fdbase-conformance ontology`** |
| **第三层：核心数据引擎与 Studio（L3 Core Data Engines）** | `internal/modules/{ontology,connectors,tables,kb,collab,workflows}` + `FDBase Studio` | 统一对象查询、OSP 行级谓词过滤、PSP 字段掩码、Kinetic `ActionType` + HITL、Ontology-as-MCP、企业数据源增量物化投影与写回 Outbox、FDBase Studio 控制面；`refinery` / `ragpgvector` / `gitkb` 保持可选数据增强插件 |
| **第四层：可选办公套件与行业精装（L4 Optional Apps & Fit-Outs）** | `meetings`、`agentrooms`、重型 `hub`/`tables`/`projects` UI、`channels`、`desktop/`、外部 `.fdbpkg` + L5 Tenant Overlay | **战略冻结重型办公 UI**（只修 Bug、不卷花哨交互），收敛为可选 `workspace` 套件；垂直行业方案一律通过独立仓 `.fdbpkg`（内嵌 `ontology.yaml` + `evals/*.yaml` + Tone IR 面板）交付，严禁污染主仓 |

### 2.2 三档渐进 Profile（100% 向后兼容）
- **`base`**：纯数据、本体、连接器与安全治理基座 + FDBase Studio（对标 Supabase Core + Studio，天然适合 Headless 嵌入与 Agent 后端）。
- **`fde`**：`base` + Workflows + 可选 Refinery/RAG + `.fdbpkg` 精装引擎 + `fdbase-node` 边缘接入 + Tone IR 声明式工作台（对标轻量开源 Palantir Foundry）。
- **`workspace`**：`fde` + 可选官方办公插件（Hub Chat、Meetings、重型多维表/项目视图、Channels）。
- 既有 `minimal` 与 `enterprise` Profile 作为兼容别名永久保留，确保升级零破坏。

### 2.3 L1 最小安全扩展：`Principal.Attrs`
在 L1 `internal/core/auth.Principal` 与 L2 `pkg/extsdk.Principal` 新增可选字段 `Attrs map[string]any`（`json:"attrs,omitempty"`）及只读/深拷贝辅助方法（`Attr`、`CloneAttrs`），承载租户/OIDC 映射的 ABAC 属性（如 `regions`、`department`、`clearance`），由认证边界安全向下游传递，作为 OSP/PSP 动态策略求值的唯一信任身份源。

### 2.4 L2 冻结协议 SSOT（`pkg/extsdk` + `ext/wire` v2 + `fdbase-conformance`）
1. **`fdbase.ontology/v1`（`server/pkg/extsdk/ontology.go`）**：
   - **Semantic（语义层）**：`InterfaceDef`、`ObjectTypeDef`（支持 `native_table`、`vfs_asset`、`external_projection` 三类数据源）、`PropertyDef`（含 `sensitivity` 与 `formula`）、`LinkTypeDef`（`one_to_one`/`one_to_many`/`many_to_one`/`many_to_many`，支持 `join` 与 `link_table`）。
   - **Kinetic（动力层）**：`ActionTypeDef`（强类型参数、`expr` 前置校验、动态 `hitl.requireApprovalWhen` 审批条件、`mutate_object` / `create_object` / `delete_object` / `create_link` / `delete_link` / `connector_writeback` / `emit_event` / `wire_function` 原子效果）。
   - **Dynamic（动态安全层）**：`ObjectPoliciesDef`（`rowFilter` OSP 受限安全表达式子集 + `propertyMasks` PSP 字段可见性规则），静态拒绝 SQL 注入符号、XSS 与任意函数调用。
   - **规范 URI**：`ontology://<namespace>/<object_type>` 与 `action://<namespace>/<action_type>`，严格 ASCII 标识符校验，禁止路径穿越与注入字符。
2. **`fdbase.connector/v1`（`server/pkg/extsdk/connector.go`）**：
   - 定义 `ConnectorManifest`、`ConnectorDriverKind`（内置 `postgres`/`mysql`/`sqlserver`/`rest_api`/`s3`/`webdav`/`local_fs`/`mock_erp` + 进程外 `wire_sidecar`）、`SyncCursor`、`SyncBatchRequest`/`SyncBatchResponse`、`ProjectedRecord`（强制携带 `source_system` / `source_table` / `source_pk` / `synced_at` 血缘）、`WritebackRequest`/`WritebackResponse`（支持 `approval_id` 强绑定与幂等键）以及 `ActionExecuteRequest`/`ActionExecuteResponse`。
3. **Tone IR 声明式绑定扩展（Go↔TS 100% 共享向量对齐）**：
   - 在 `pkg/extsdk/tone_ir.go`（同时覆盖 Map 与零分配流式解析器）及 `web/src/shell/tone-ir.ts` 支持 `binding.ontology_uri` / `binding.source`（`ontology://`）与 `action.action_uri` / `action.target`（`action://`）及嵌套 `props` 强校验，通过 `testdata_parity_vectors.json` 双端锁死。
4. **`ext/wire` v2 进程外原语扩展**：
   - 新增标准 RPC 方法：`connector.sync_batch`、`connector.writeback`、`action.execute`，在 `internal/ext/wire` 与 `pkg/extsdk/wireclient` 提供类型化收发契约与并发安全调度。
5. **静态合规验房器**：
   - `cmd/fdbase-conformance ontology <file|dir>`（仅依赖 Go stdlib、`pkg/extsdk`、`internal/config`），执行语法解析、`schemaVersion`、全量语义/动力/安全策略校验、凭据/路径泄漏扫描及 Gold/Silver 分级验房。

---

## 3. 备选方案与权衡

| 备选方案 | 优点 | 拒绝原因 |
| :--- | :--- | :--- |
| **A. 引入 Neo4j / TypeDB / RDF-OWL 作为本体图引擎** | 原生图遍历与学术推理能力强 | 引入第二套有状态数据库与跨库同步运维包袱，违背「单二进制 + 标准 PG17 + S3」第一性原理；10 万～5,000 万级企业核心对象由 PG17 索引 + 边表足以亚毫秒级承载。 |
| **B. 使用 PostgreSQL FDW 实时穿透查询外部 ERP/数据库作为主路径** | 理论零同步延迟 | 远端老旧 ERP 抖动或断网会直接拖垮 FDBase 查询与 AI Agent；跨源 JOIN 无法走本地索引且难以保留 `source_pk`/`synced_at` 血缘与断网容灾。因此确立 **物化投影（Materialized Projection）** 为官方主路径。 |
| **C. 让 AI Agent 直接生成并执行 SQL（纯 Text-to-SQL / Raw SQL Write）** | 实现门槛最低 | 难以可靠执行多条件业务校验、行/列动态掩码、L1 HITL 审批与外部系统事务写回，且存在 Prompt Injection 绕过权限与误删数据风险。 |
| **D. 把 Ontology 引擎放进 L1 `internal/core/`** | 访问内部表更直接 | 违背 `DECISIONS.md` #10 微核永久 5 原语铁律（`arch_boundary_test.go` 硬拒），导致底板膨胀耦合。协议落 L2 `pkg/extsdk`，实现落 L3 `internal/modules/{ontology,connectors}`。 |

---

## 4. 架构边界与不变量（红线）

1. **L1 微核零膨胀红线**：`server/internal/core/` 永久保持 5 个子包（`approvals`/`auth`/`brand`/`gateway`/`ops`），仅允许在 `auth.Principal` 增加向后兼容的 `Attrs` 属性信封；绝不向 `core` 引入 Ontology 或 Connector 业务逻辑。
2. **L2 协议零反向依赖红线**：`pkg/extsdk` 严禁 `import internal/*`；`cmd/fdbase-conformance` 严禁引入运行态 `internal/*` 或 `pgx`；`internal/ext/wire` 严禁引入 `internal/core/*` 或 `internal/modules/*`。
3. **L3 零跨模块直连与零跨表 SQL 红线**：`modules/ontology` 与 `modules/connectors` 之间严禁互相 `import` 或跨表 SQL，跨积木协作严格通过 `pkg/extsdk` 契约、`fdb://` URI、Cordis `Token[T]`、`CloudEvents` 与 `ToolRegistry` 完成。
4. **写回必经审批与审计红线**：任何 `connector_writeback` 写回均必须经由 Kinetic `ActionType` 管线与 L1 审计账本；高风险写回强制绑定 L1 `ApprovalID`，绝不允许插件或 AI 绕过总闸裸写外部业务系统。
5. **OSP/PSP 防注入与防泄漏红线**：动态策略表达式仅允许静态可验证的安全子集（禁止任意函数、SQL 注入符与脚本载荷）；PSP 字段掩码必须在数据序列化与返回 LLM 之前完成裁剪，防止 Prompt Injection 套取敏感字段。
6. **L5 客户软装与数据主权红线**：`.fdbpkg` 携带的 `ontology.yaml` 升级/回滚必须保留 L5 Tenant Overlay 扩展与审批阈值微调，严禁自动 `DROP TABLE`。

---

## 5. 分阶段落地与迁移路径

1. **Sub-A（L1/L2 立宪与协议 SSOT，Wave 1）**：落地本 ADR、`DECISIONS.md` #19、`ARCHITECTURE.md` 更新、`Principal.Attrs`、`pkg/extsdk/{ontology,connector}.go`、Tone IR `ontology://`/`action://` Go↔TS 对齐、`ext/wire` v2 新方法及 `fdbase-conformance ontology`。
2. **Sub-B（L3 `modules/ontology` 引擎，Wave 2）**：落地 Ontology Registry、三类数据源语义查询与 Link 遍历、OSP 参数化 SQL 过滤 & PSP 字段掩码、Kinetic `ActionType` + HITL 引擎、Ontology-as-MCP 自动注册与 `/api/v1/ontology/*` OpenAPI。
3. **Sub-C（L3 `modules/connectors` 引擎，Wave 2）**：落地 PG17 连接器与物化投影血缘存储、增量游标同步 Worker、内置 Go 驱动（`postgres`/`rest_api`/`mock_erp`）、`ext/wire` v2 Sidecar 与 HITL 写回 Outbox。
4. **Sub-D（L4 Fit-Out 本体集成 + OSDK Codegen + `fdbase eval`，Wave 3）**：扩展 `fitout.json` 打包 `ontology.yaml` 与 `evals/*.yaml`（Dry-Run Diff + L5 软装保护）、实现 `fdbase ontology validate|plan|apply|codegen --lang ts|python|go` 与基于 `testkernel` 的 `fdbase eval run`，交付外贸本体 Gold 样板包。
5. **Sub-E（FDBase Studio UI + Tone IR 本体绑定 + 三档 Profile，Wave 3）**：落地懒加载 Ontology & Connectors Studio、`L1ToneBlockView` 直绑 `ontology://`/`action://` 及 `base`/`fde`/`workspace` Profile 定义。
6. **Sub-F（对外叙事刷新 + 全栈 E2E + 生产发布，Wave 4）**：刷新 `README` 与官网 `site/` 定位，完成全栈验证与发布。

---

## 6. 风险、验收标准与回滚/推翻条件

- **主要风险与缓解**：
  - *OSP 策略表达式复杂度失控*：在 L2 层静态锁死安全子集语法（仅允许字段比较、集合成员 `in`、布尔逻辑与受限根前缀 `principal.*`/`object.*`），杜绝任意表达式注入；
  - *Go↔TS 校验逻辑漂移*：所有 `ontology://` / `action://` URI 与 Tone IR 绑定规则均写入 `server/pkg/extsdk/testdata_parity_vectors.json`，由 Go 与 Vitest/Node 双方单测同步门禁守卫；
  - *外部连接器凭据或内网 SSRF 风险*：凭据强制走 L1 Vault `x-secret`，REST 连接器强制经由 L1 `platform/netsec` 出网白名单校验。
- **验收标准（Sub-A）**：
  1. `make check`（含 `make check-docs`、`arch_boundary_test.go`、`sql_ownership_lint_test.go`、Go 单测、Web typecheck/lint）全绿；
  2. `pnpm --dir web test`（含 Go↔TS 共享校验向量测试）全绿；
  3. `make conformance` 与 `fdbase-conformance ontology` 正负向用例全绿；
  4. `(cd plugins && go vet ./... && go test -race -count=1 ./...)` 全绿。
- **回滚 / 推翻条件**：若未来需扩展图推理、多租户跨仓联邦本体或 `fdbase.ontology/v2` 语法，应以新增 `schemaVersion`（保持 `fdbase.ontology/v1` 向后兼容）及新 ADR 演进；单二进制 + 标准 PG17 + 审批不可绕过 + L5 软装保护红线永不退让。
