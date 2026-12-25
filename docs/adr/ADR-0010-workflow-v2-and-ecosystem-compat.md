# ADR-0010: 确立 Workflow v2 原生 Go DAG 内核、三层沙盒与 Dify / Activepieces / n8n 生态兼容架构

- **状态**：`Accepted`
- **日期**：2026-12-25
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #32
- **演进关系**：遵循 [ADR-0002](ADR-0002-three-tier-freedom-and-tdd-sealing.md)、[ADR-0004](ADR-0004-open-enterprise-ontology.md) 与 [ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md) 确立的三层自由度定界、本体基座与七仓对称拓扑（L1 微核零膨胀、外部生态运行时全部落位 `fdbase/plugins` 独立开源仓）
- **影响范围**：`server/internal/modules/workflows/` · `server/internal/compose/workflowexec/` · `server/internal/api/workflows/` · `server/internal/ext/wire/` · `server/pkg/extsdk/` · `web/src/components/workflows/` · `deploy/` · `fdbase/plugins`

---

## 1. 背景与要解决的问题

随着 FDBase 完成 L1–L4 基座封版与企业数据本体（Ontology）立宪，现网 `mod-workflows` 仍停留在**线性 `[]WorkflowStep` 顺序状态机**，在面对真实企业自动化编排与外部 AI / SaaS 生态复用时，暴露出四类结构性瓶颈：

1. **编排表达力不足**：缺乏原生并行 Fork / Join 栅栏、多分支路由（IF/ELSE、Switch、AI 意图分类）、数组映射（`Iteration`）与条件循环（`Loop`）、并行多路 HITL 审批会签、节点级错误处理分支（`error_branch`）及单节点调试（Pin Data / Partial Execution）。
2. **现网遗留协议与执行错配**：源码审计发现 5 处现网缺口需随 v2 根治——`http_webhook` 输出键（`response_body` vs `body`）与 4 KiB 截断错配、表达式/条件引擎缺失 `starts_with`/`ends_with`/`not_exists`、`agent_prompt` 历史字段兼容不一致、`table_upsert` 的 `match_field` 幂等列未实装、前端列表读取 `latest_run` 字段错配；同时外部 MCP Server 按 `OrgID` 动态解析于 `compose.CompositeToolRegistry`，未直接暴露给工作流节点。
3. **长尾连接器生态饥渴与法务陷阱并存**：企业落地急需复用外部成熟工具与 SaaS 连接器，但逐行源码与许可证审计揭示了两条容易误踩的法律红线：
   - `langgenius/dify` 主仓采用 **Modified Apache-2.0（非 OSI）**，禁止未经授权的多租户部署、禁止去除 Logo，并明文声明其产品交互设计受外观专利保护；
   - `n8n` 官方四大包（`n8n-workflow`、`n8n-core`、`n8n-nodes-base`、`@n8n/n8n-nodes-langchain`）全部为 **SUL v1.0（非开源）** 且 `.ee.` 文件受专有协议约束，严禁商业分发或提取衍生品；此外全量扫描 434 个 `nodes-base` 节点实证：纯静态 Declarative 节点不足 1%（21 个 Declarative 节点中 20 个内嵌 JS 回调），所谓“把 n8n Declarative 节点静态转译到 Go”属于工程死胡同。
4. **单二进制轻量化与多租户安全隔离底线不可妥协**：引入 Python/Node 主引擎会摧毁 FDBase「单个静态 Go 二进制（`CGO_ENABLED=0`）+ 标准 PG17 + 0-RAM 挂起 + 双 UID 隔离」的核心优势；在 Go 进程内裸跑无内存上限的脚本引擎（如 `goja`）更会导致单个租户脚本击穿整个 `fdbased` 容器触发 OOM-Kill。

另一方面，一线源码核查同时发现了**法律完全干净、工程投入产出比极高**的生态切入点：
- `langgenius/graphon`（图引擎）、`langgenius/dify-plugin-daemon`（Go 1.26）与 `langgenius/dify-official-plugins`（275 插件）均为**纯 OSI 标准 Apache-2.0 / MIT**；逐文件扫描 158 个官方 Tool 插件（945 个子工具）实证，69.0%（109/158）零宿主反调，其余仅需 `session.storage`（32）、`session.model`（13）、`session.file`（4）三个反调桩即可 100% 覆盖；
- **Activepieces**（`@activepieces/pieces-framework` 与 700+ `@activepieces/piece-*`）为 **100% 纯 MIT 许可**，契约精简收敛，天然适合作为现代化 SaaS 连接器主力。

---

## 2. 决策结论

确立 **「自研 Go + PG17 真并发 DAG 内核 + 三层递进沙盒 + `ext/wire` v2 统一插件总线 + 三层生态金字塔」** 总体架构（路线 A）。

```mermaid
flowchart TB
    subgraph L0["Web OS 前端 (Tone UI v1.3 + Lazy @xyflow/react)"]
        UI_Canvas["Workflow v2 DAG 画布 / Pin Data / 实时 Trace"]
        UI_Import["Dify YAML / n8n JSON 单向导入诊断向导"]
    end

    subgraph L1["fdbased 主控单二进制 (Go 1.26, CGO_ENABLED=0, UID 10001)"]
        API["internal/api/workflows (Huma OpenAPI 3.1)"]
        Engine["internal/modules/workflows (DAG Scheduler + 三态边 + 0-RAM Waits + expr/wazero-QuickJS)"]
        Glue["internal/compose/workflowexec (CompositeToolRegistry + core/gateway + Ontology/KB/Approvals)"]
        Vault["Vault AES-GCM + netsec SSRF Proxy + PG17"]
        Wire["internal/ext/wire v2 Hub (UDS / Reverse WS / Streamable HTTP)"]
    end

    subgraph L2["Tier C/D 隔离生态运行时 (独立仓库 fdbase/plugins Apache-2.0, UID 10002)"]
        DifyRT["ext-dify-runtime (Tier D glibc-slim Go+uv/Py3.12) — 158 Tool(945) · 17 Trigger · 17 Datasource"]
        JSRT["ext-js-connectors (Tier D Node 22/Bun) — Activepieces 700+ MIT · n8n 社区 MIT 干净室垫片"]
    end

    subgraph L3["开放协议零风险互通"]
        ExtMCP["外部 MCP Servers (Streamable HTTP)"]
        ExtKB["Dify External Knowledge (/retrieval 双向兼容)"]
    end

    UI_Canvas & UI_Import --> API --> Engine --> Glue
    Engine <--> Vault
    Glue <--> Wire
    Glue <--> ExtMCP
    Glue <--> ExtKB
    Wire <-->|"tool.invoke / event.emit / trigger.* / host.*"| DifyRT
    Wire <-->|"tool.invoke / event.emit / trigger.* / AttachmentRef"| JSRT
    DifyRT -.->|"强制出站流量穿透 netsec"| Vault
    JSRT -.->|"强制出站流量穿透 netsec"| Vault
```

### 2.1 原生 Go + PG17 真并发 DAG 核心引擎

1. **统一图模型与 v1 100% 无损兼容**：
   - 确立 `WorkflowGraph`（`nodes[]`、`edges[]`、`variables[]`、`settings`、`viewport`）为 v2 前后端单一真源，节点划分为 5 类执行角色：`root`、`executable`、`branch`、`container`、`response`；每节点支持 `credentials` 槽位引用、`retry`、`on_error`（`stop` / `continue` / `error_branch` / `default_value`）、`join_mode`（`all` / `any` / `n_of_m`）与调试用 `pin_data`。
   - 提供纯函数 `CompileLinearStepsToDAG`，确定性无损编译存量 v1 `steps[]` 与 5 种 `condition.on_false` 语义（`stop`/`skip_next`/`jump`/`fail`/`continue`），确保 6 个内置模板与 `fdbase/templates` 存量 `fitout.json` / `.sqpkg` 零改动回归；同步根治前述 5 处现网 Bug。
2. **单 Goroutine Actor Dispatcher + 三态边 + 隔离帧**：
   - 每个 `Run` 启动单个 `Dispatcher` goroutine 独占状态图与前沿队列（零共享内存锁竞争）+ 有界 `WorkerPool`（默认 `max_concurrency = 5`），短重试（`<5s`）走非阻塞 `time.AfterFunc` 投递，长等待（`≥5s`）走 PG 0-RAM 落盘。
   - 引入三态边（`UNKNOWN` / `TAKEN` / `SKIPPED`）与 `propagateSkip` 传播机制，彻底消除条件分支汇聚死锁；支持 `Iteration`（COW 隔离变量帧、1..10 并发、3 种错误策略）与 `Loop`（硬上限 `max_iterations` 默认 50 / 最大 500 + 全局 `ExecutionLimits` 步数上限防死循环）。
3. **多并发 0-RAM 挂起与 HA 两阶段单飞唤醒**：
   - 统一承接 4 类持久化挂起：`approval`、`timer`、`webhook`（一次性签名 `{{run.resume_url}}`）、`subworkflow`（强继承 `OrgID`/`SpaceID` 与主体权限，`MaxDepth = 3` 硬限制）。
   - 并行分支命中挂起时仅写入 `workflow_run_waits`，待在途 Worker 排空后批量落盘 `frontier_json` 与三态边快照并释放全部 goroutine（内存归零）；常规节点执行仅追加各自独立的 `workflow_node_runs` 行，避免争用 `workflow_runs` 写锁。
   - 多副本 HA 并发唤醒严格采用两阶段防竞态协议：**阶段一**原子更新单条 `workflow_run_waits`（`status='resumed'`, `resume_result_json`）→ **阶段二**对 `workflow_runs` 执行 CAS 抢占单飞租约（`lease_owner` + `lease_expires_at`），抢占成功者批量排空全部 `consumed_at IS NULL` 等待项，未抢占到租约的副本发送 `PG NOTIFY workflow_run_wake` 后退出；运行中 Dispatcher 在准备退出挂起前必再执行一次排空校验，杜绝双写与丢唤醒。
4. **Pin Data、Partial Execution、类型化变量与大输出防膨胀**：
   - 调试模式下存在 `pin_data` 的节点直接跳过外部副作用输出固定结果；`Partial Execution` 反向裁剪 `__trigger__` 到目标节点最小子图，复用上游缓存仅重跑脏边界子图。
   - 建立强类型值模型（标量 + `file` `AttachmentRef` + 自动脱敏 `secret` 句柄 + 强类型数组），`{{steps.<id>.*}}` 与 `{{nodes.<id>.*}}` 指向同一只读视图零拷贝兼容 v1；单节点 `output_json` 超过 **64 KiB** 自动转存 L1 `BlobStore`（RustFS / LocalCAS）并记录 `output_blob_uri`，防止 PG17 WAL 膨胀。

### 2.2 PG17 零破坏只追加数据演进

在 `server/internal/modules/workflows/migrations/0003_mod_workflows_dag_v2.sql` 严格采用**只追加、全量 UUID 对齐、零跨积木物理 FK** 策略：
- **扩展存量表**：
  - `workflows` 追加 `schema_version`（1/2）、`graph_json`、`published_as_tool`、`tool_schema_json`（保留现有 `steps` 与 `trigger_type CHECK IN ('manual','schedule','event','webhook')`，所有外部生态 Trigger 统一复用 `trigger_type = 'event'` 绑定 `ext.<slug>.*`）；
  - `workflow_runs` 追加 `engine_version`、`graph_snapshot_json`、`frontier_json`、`lease_owner`、`lease_expires_at`，扩展 `status` 约束支持 `waiting` 与 `partial_succeeded`；
  - `workflow_node_runs` 追加 `node_id`、`iteration_index`、`parent_node_run_id`（UUID 自引用）、`branch_handle`、`output_blob_uri` 及复合索引。
- **新增 3 张领域表**（必须双处登记于 `sql_ownership_lint_test.go` 的 `knownDomainTables` 与 `forbiddenCoreL3Tables`，外键仅指向 `organizations`/`spaces`/`workflows`/`workflow_runs`）：
  - `workflow_run_waits`：多并发 0-RAM 挂起与 `consumed_at IS NULL` 排空表；
  - `workflow_credentials`：Space/Org 级 Vault 加密凭据表（`RowAAD("workflow_credentials", id, "secret_enc")` + `allowed_domains` 域名白名单 + `oauth_meta_json`）；
  - `workflow_plugin_kv`：供 Dify `session.storage` 与 Activepieces/n8n Polling 游标使用的持久化字节 KV 表。

### 2.3 三层递进式表达式与脚本沙盒

**明确否决将纯 Go JS 引擎 `goja` 暴露给多租户 Code 节点**：`goja` 运行于主进程 Go 堆内且无硬内存上限，单行恶意或误写脚本（如 `'a'.repeat(1e9)`）即可令整个 `fdbased` 容器 OOM-Kill（Exit 137）。改采三层递进方案，100% 守住 `CGO_ENABLED=0`：

| 层级 | 引擎选型 | 许可 & CGO | 适用场景 | 隔离与性能保障 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1（高频默认）** | `github.com/expr-lang/expr`（主仓 `go.mod` 已引入） | MIT · `CGO_ENABLED=0` | `IF/ELSE`、`Switch`、`Loop` 退出条件、`{{ expr }}` 模板求值、轻量集合变换 | 非图灵完备天然防死循环；字节码缓存亚微秒求值；复用 AST 深度/节点数上限；零新增依赖 |
| **Tier 2（内置安全 JS）** | `wazero` + QuickJS-NG Wasm（如 `github.com/fastschema/qjs`） | Apache-2.0 + MIT · `CGO_ENABLED=0` | 用户编写任意 ES2023 JS Code 节点 + n8n 导入流复杂 JS 表达式兜底 | **Wasm 线性内存硬上限**（默认 32 MiB、栈 1 MiB、超时 3s），OOM 仅触发单次 Wasm Trap，主进程零影响；零网络/FS/Env；编译 Module 全局缓存，二进制增量 ~3–4 MB |
| **Tier 3（可选 Python）** | 降权 Python 子进程沙盒（复用 `ext-dify-runtime` 或 UID `10002` Worker） | 自研 Apache-2.0 · 零 CGO | 导入 Dify Python Code 节点、复杂数据清洗 | UID `10002` + `RLIMIT_AS`/`RLIMIT_CPU`/`RLIMIT_NPROC` + 只读目录 + 禁网/走 `netsec`；无 Python 环境时优雅提示仅启用 Expr/JS |

### 2.4 三层生态兼容金字塔与 `ext/wire` v2 最小增补

通过 `UnifiedNodeCatalog`（`GET /api/v1/spaces/{slug}/workflows/node-catalog`）与 `compose.CompositeToolRegistry` 将五类积木统一投影至画布、Agent 对话与 Built-in MCP Server（一处接入，三处复用），并在 `server/pkg/extsdk` 的 `ToolSpec` / `ToolDefinition` 增量追加可选字段 `Ecosystem`、`CredentialSchema`、`DynamicOptions`：

1. **L1 零运行时主干（内置于 `fdbased`）**：原生节点 + Ontology Semantic/Kinetic 工具（天然继承 OSP/PSP 与 Space ACL）+ Built-in/External MCP + Declarative OpenAPI 3.x 直转 Go HTTP + **Dify External Knowledge `/retrieval` 双向兼容** + `Workflow-as-MCP-Tool`（支持 MCP `2025-06-18` `outputSchema`/`structuredContent`）。
2. **L2 第一优先插件宿主 —— `ext-dify-runtime`（`fdbase/plugins/ext-dify-runtime`，纯 Apache-2.0，独立子 `go.mod`）**：
   - 以 **Tier D OCI 容器镜像（`python:3.12-slim` glibc 底座，严禁 Alpine musl）** 为主交付，`.fdbpkg` 仅作声明式清单指向多架构镜像（本地支持 Tier C UDS）；内置共享 wheelhouse 挂载卷支持气隙离线 `uv sync --offline --find-links /var/cache/fdbase-wheels`。
   - 复用 `dify-plugin-daemon`（纯 Apache-2.0）`.difypkg` 防炸弹解压/RSA 验签与 Manifest 实体，去除 Gin/GORM/PG/Redis 实现 **0 DB / 0 Redis** 轻量化运行时（~1,500–2,000 LOC Go），内置 **LRU 进程池**（默认 `MAX_WARM_PLUGINS=8`、空闲 10m `SIGTERM` 回收）消除常驻 Python OOM；首批 100% 兼容官方 158 Tool 插件（945 工具），延伸兼容 17 Trigger 与 17 Datasource；主流 LLM 坚持走原生 Go `core/gateway`。
3. **L3 第二优先 SaaS 宿主 —— `ext-js-connectors`（`fdbase/plugins/ext-js-connectors`，纯 Apache-2.0 仓源码 + MIT 依赖归属）**：
   - 一宿双引擎 Tier D Node 22/Bun OCI 镜像（UID `10002`）：
     - **Activepieces MIT Adapter（主力）**：直接承载 700+ 纯 MIT `@activepieces/piece-*`（映射 `PieceAuth`、`Property.*`、`action.run`、`trigger`）；
     - **n8n Community Clean-Room Shim（按需）**：仅面向用户按需安装的 MIT/Apache-2.0 第三方社区 `n8n-nodes-*` 包，经全依赖树 SPDX 门禁与 `Module._resolveFilename` 干净室模块劫持运行，兼容新旧两代 HTTP API（`httpRequest*` + `request*`）、`RoutingNode`、Binary 附件与 Trigger；**明确不做**官方 SUL `n8n-nodes-base` 及 `@n8n/n8n-nodes-langchain` `supplyData()` 进程内闭包节点。
   - **单向导入与开放协议互通**：提供 Dify YAML v0.7.0（75%–85% 还原）与 n8n Workflow JSON（50%–65% 骨架还原）单向导入与绑定诊断向导；已有重度独立 n8n 实例的企业通过标准 MCP（Streamable HTTP）与 HMAC Webhook 双向互通。
4. **`ext/wire` v2 最小协议增补（复用现有 >90% 能力）**：
   - 同步在 `server/internal/ext/wire/protocol.go` 的 `SupportedMethods` / `IsSupportedMethod` 白名单注册、`wire/hub.go` 实现路由并补齐 `fdbase-conformance` 协议矢量：
     - **Plugin → Host**：`event.emit`（强校验 `ManifestV2.Events.Emits` 与 `ext.<slug>.*` 前缀）、`host.kv.{get,set,delete}`（配额限 16 MiB）、`host.file.{upload_inline,presign_upload,commit}`（`≤4 MiB` 内联，`>4 MiB` 两段式带外流式直传严守 `16 MiB` 帧上限）、`host.llm.invoke`（穿透 `core/gateway` 与 `Depth` 防循环）、`host.credential.refresh`（由 L1 `singleflight` 刷新并加密回写 Vault，Sidecar 永不接触 `client_secret`/`refresh_token`）；
     - **Host → Plugin**：`trigger.{enable,disable,poll}`（Polling 统一由 L1 PG `SKIP LOCKED` 15s HA 调度器定时触发，Sidecar 禁自建定时器）、`tool.options`（5s 超时级联动态下拉）。

### 2.5 前端可视化编排器设计（Tone UI v1.3 + `@xyflow/react`）

- **双层懒加载零主包增量**：`WorkflowsView` 已懒加载，其内部再对 `WorkflowDagFlowCanvas` 使用 `React.lazy`，并在 `web/vite.config.ts` 的 `manualChunks` 仅显式归入 `/@xyflow/` 与 `/zustand/` 至独立 `workflow-canvas` chunk（严禁粗暴捕获全部 `/d3-/` 以免与既有 `mermaid` 互相拉取），确保 `dist/assets/index-*.js` 主包增量 **0 字节**，稳守 `≤130 KiB` 单测与 `≤200 KiB` CI 红线。
- **SSR 零崩溃与组件拆分**：画布外壳采用 `isMounted` 客户端挂载保护（SSR 渲染语义化 Tone 纸面骨架），冻结 `WorkflowsView.tsx` 增量，全部新编排 UI 拆入 `web/src/components/workflows/dag/`（单文件 `≤550 LOC`）。
- **Tone UI v1.3 与 HCI v2.0 合规**：全量使用 `tone-tokens.css` 已声明实色纸面令牌（零 `#hex`、零 `transition-all`、零 `backdrop-blur`、零 `@radix-ui`），落实 P0-01 无框节点图标、全字号 `≥12px`、纯图标按钮 100% `aria-label`、全部表单与回车接入 P1-11 CJK IME `e.nativeEvent.isComposing` 守卫；L0 默认画布零技术点串与原始报错（全走 `formatHumanError()`），技术指标与 Raw JSON 折叠至 L2 `ToneL2Disclosure`。

---

## 3. 备选方案与权衡

| 备选方案 | 优点 | 拒绝原因 |
| :--- | :--- | :--- |
| **B. 纯自研 Go + 仅靠 MCP / OpenAPI** | 架构极简、零外部插件运行时 | 缺失动态级联表单、Webhook/Polling 触发器生态与多租户 OAuth2 托管，后续人肉维护数百个 SaaS 连接器成本失控。 |
| **C. 整体嵌入或打包 Dify / n8n 引擎内核** | 短期复用现成执行器 | **法律硬阻断**（Dify 禁多租户/外观专利；n8n SUL 禁商业分发）；且 n8n 主循环为单线程串行无真并发，捆绑 Python/Node/Redis 会摧毁单二进制轻量化与 Ontology/Space ACL 深度融合。 |
| **D. 静态转译 n8n Declarative 节点元数据到 Go** | 理想状态下无需 JS 边车 | 源码实测 434 个 `nodes-base` 节点中纯静态 JSON 不足 1%（21 个 Declarative 中 20 个内嵌 JS 回调），且抽取官方节点元数据构成 SUL 侵权衍生品。 |
| **E. 内置 Code 节点使用纯 Go `goja` 引擎** | 零 Wasm 体积增量、集成简单 | `goja` 运行在主进程 Go 堆内且无硬内存上限，单条恶意分配脚本即可瞬间触发 `fdbased` 容器 OOM-Kill，击穿多租户可用性底线。 |

---

## 4. 安全隔离、法律合规红线与门禁约束

### 4.1 开源许可与五条法务施工铁律

| 组件 / 生态 | 核查许可协议 | 合规判定与红线 |
| :--- | :--- | :--- |
| `fdbase/fdbase` 主仓 | FDBase Open Source License（`DECISIONS.md` #25） | 仅承载 Go DAG 内核、`ext/wire` v2 与前端画布 |
| `server/pkg/extsdk` & `fdbase/plugins` | 纯 **Apache-2.0** | 全部生态 Sidecar 源码必须落位 `fdbase/plugins` |
| `langgenius/dify` 主仓 | Modified Apache-2.0（非 OSI）+ 外观专利 | **严禁拷贝任何前后端源码或复刻交互外观**；仅干净室解析 YAML DSL 与 `/retrieval` HTTP 契约 |
| `langgenius/graphon` & `dify-plugin-daemon` & `dify-official-plugins` | 纯 **Apache-2.0 / MIT** | **绿灯**：可在 `ext-dify-runtime` 独立子 `go.mod` 合法复用并商用，须严守 Apache-2.0 归属与修改声明 |
| `n8n` 官方四大包（含 `n8n-workflow`） | **SUL v1.0** + `LICENSE_EE.md` | **绝对红线**：严禁嵌入、打包、转译或 `npm install` 分发任何官方包 |
| `Activepieces` 社区包 & 第三方 `n8n-nodes-*` | 纯 **MIT** / 社区自选协议 | **绿灯 / 条件绿灯**：Activepieces 为主力；第三方 `n8n-nodes-*` 按需安装且必过全依赖树 SPDX 白名单与干净室劫持 |

**五条不可逾越的法务施工铁律**：
1. **代码与外观零污染**：不复制 Dify 主仓 / n8n 官方仓任何代码与注释；画布 100% 基于 FDBase 自有 Tone UI v1.3 视觉体系。
2. **全依赖树 SPDX 自动熔断门禁**：`ext-js-connectors` 与 `ext-dify-runtime` 安装器递归扫描直接与传递依赖，仅放行 `MIT`/`Apache-2.0`/`BSD-2-Clause`/`BSD-3-Clause`/`ISC`，检出 `LicenseRef-n8n-*`、SUL、BSL、SSPL、AGPL 或未知许可一律硬拒绝。
3. **干净室模块劫持与 CI 断路断言**：`ext-js-connectors` 启动挂载 `Module._resolveFilename` 将 `n8n-workflow` 重定向至干净室 `@fdbase/n8n-compat-shim`；CI 断言镜像与 `package.json`/`pnpm-lock.yaml` 零 `n8n-workflow`/`n8n-nodes-base`/SUL 依赖。
4. **Apache-2.0 / MIT 归属与改动声明**：构建脚本自动随镜像与 `.fdbpkg` 打包 `THIRD_PARTY_NOTICES.md`；凡源自 `dify-plugin-daemon` 的修改文件须按 Apache-2.0 第 4(b) 条在文件顶部标注显著改动声明。
5. **商标边界清晰**：文档与 UI 严禁暗示 Dify/n8n 官方背书，统一表述为「支持运行 `.difypkg` 格式插件包」「支持按需安装 MIT 许可的社区节点包」。

### 4.2 多租户安全隔离不变量

1. **双 UID 与容器强加固**：所有生态 Sidecar 强制运行于 UID `10002`（`cap_drop: [ALL]`、`no-new-privileges:true`、`read_only: true`、`pids_limit: 256`、`mem_limit`），物理阻断读取 UID `10001` 的 `.master.key` 或直连 PG17。
2. **出站强制 SSRF 防护**：Sidecar 容器网络启用 `internal: true` 阻断旁路直连，强制将 HTTP/HTTPS 出站代理指向 FDBase `netsec`（DNS Rebinding、云元数据 `169.254.169.254` 与内网段全封禁）。
3. **凭据零暴露与防偷渡**：`graph_json` 与表达式上下文仅含凭据引用 ID；运行时由 L1 校验 `OrgID`/`SpaceID` 与 `allowed_domains` 域名白名单后解密；OAuth2 由 L1 预检续期或经 `host.credential.refresh` 刷新，**Sidecar 永不接触 `client_secret` 与 `refresh_token`**。
4. **HA 唯一调度与最小权限**：Polling Trigger 禁止 Sidecar 自建定时器，统一由 L1 PG `SKIP LOCKED` 15s HA 调度器驱动；插件未在清单声明 `permission.model.llm` 或 `storage` 时反调一律硬拒绝。

### 4.3 全仓自动化门禁约束

- **后端边界与体积**：`arch_boundary_test.go`（零跨模块 import、`internal/core` 零膨胀、`pkg/extsdk` 零 `internal/*`）、`sql_ownership_lint_test.go`（`0003` 新增 3 表双处登记、零跨积木 FK）、`file_size_ratchet_test.go`（DAG 引擎按职责拆为 7 文件，均远低于 1,500 LOC 上限）。
- **前端预算与规范**：Web 主包 gzip 守住单测 `≤130 KiB` / CI `≤200 KiB`、`l3-views-shell-context-ssr.test.ts`、`component-budget.test.ts`、`tone-ui-compliance.test.ts`、`l3-bricks-tone-11-principles.test.ts`、`hci-guardrails.test.ts`、`i18n-parity.test.ts`。
- **契约、部署与文档**：`make openapi`（同步 `docs/openapi.json`）、`make conformance`（含 `ext/wire` v2 协议矢量）、`make verify-deploy`（四态部署同步可选 `--profile ext-dify` / `--profile ext-js`）、`make check-docs`（含 `--base HEAD` 只追加校验）。

---

## 5. 分阶段落地与迁移路径（Phase 1 → Phase 3）

核心研发预计 10–13 人周（不含法务复核与生产灰度），分三期独立闭环交付：

1. **Phase 1（4–5 周）—— Workflow v2 DAG 内核 + 可视化画布 + 零运行时底座**：
   - **后端**：`0003_mod_workflows_dag_v2.sql` + 双处表登记；`dag_{types,compat,validator,scheduler,expr,sandbox_qjs,waits}.go`（三态边并发引擎、`expr` + `wazero/QuickJS-NG`、多并发 0-RAM Waits、Pin Data、Partial Execution、v1 无损编译）；`compose/workflowexec` 注入 `CompositeToolRegistry`、直调 `core/gateway` LLM 节点、升级 `http_request` + Vault 凭据 + 64 KiB Blob 落盘并修复 5 处现网 Bug；扩展 `api/workflows`（`graph`/`schema_version`、`/spaces/{slug}/workflows/node-catalog`、`/{id}/partial-run`、`/spaces/{slug}/workflow-credentials` CRUD）并同步 `make openapi`。
   - **前端**：引入 `@xyflow/react` 并配置独立 `workflow-canvas` chunk；落地 `web/src/components/workflows/dag/` 全套编排组件与 `workflow-dag.css`；修复 `WorkflowsView.tsx` `latest_run` 错配并支持 v1 一键无损升级 v2 画布。
2. **Phase 2（3–4 周）—— Dify 插件生态全兼容 + `ext/wire` v2 增补 + 双向快赢互通**：
   - **主仓**：`pkg/extsdk` 增量元数据字段；`ext/wire` 注册并实现 `event.emit`、`trigger.{enable,disable,poll}`、`tool.options`、`host.{kv,file,llm,credential.refresh}` 及 conformance 矢量；`import_dify.go`（Dify YAML v0.7.0 导入器）；Dify External Knowledge `/retrieval` 双向支持；四态部署新增 `--profile ext-dify`。
   - **生态仓（`fdbase/plugins/ext-dify-runtime`）**：纯 Apache-2.0 独立子 `go.mod`，Tier D `python:3.12-slim` OCI 镜像 + `uv` 气隙 wheelhouse + LRU 空闲休眠 + NDJSON 桥接 + 3 反调与 OAuth2 刷新桩 + `THIRD_PARTY_NOTICES.md`。
3. **Phase 3（3–4 周）—— Activepieces MIT 700+ 连接器 & n8n 社区干净室垫片 + Workflow-as-MCP + 精装包闭环**：
   - **生态仓（`fdbase/plugins/ext-js-connectors`）**：Tier D Node 22/Bun OCI 镜像，集成 Activepieces MIT Adapter 与带全依赖树 SPDX 门禁/干净室模块劫持的 n8n 社区垫片（Tier 1/2 `IExecuteFunctions` + `RoutingNode` + Binary + Trigger）及 CI 合规断言。
   - **主仓**：`Workflow-as-MCP-Tool`（`2025-06-18` `outputSchema`/`structuredContent`）、n8n Workflow JSON 导入器、Declarative OpenAPI 3.x 连接器、`.fdbpkg` v2 资产与生态依赖引导、4 个展示 v2 能力的官方内置模板。

---

## 6. 风险、验收标准与回滚 / 推翻条件

- **主要风险与缓解**：
  - *并行会签多副本同时唤醒引发状态覆写*：通过 `workflow_run_waits` 状态更新与 `workflow_runs` CAS 单飞租约两阶段分离 + 退出前 `consumed_at IS NULL` 排空循环彻底消除竞态；
  - *第三方社区 JS 包混入 SUL 或违规出网*：安装期全依赖树 SPDX 白名单硬阻断 + 运行期 `internal` 网络与 `netsec` 代理强制收口；
  - *前端引入 `@xyflow/react` 触发主包膨胀或 SSR 失败*：双层 `React.lazy` + 精确 `manualChunks` + `isMounted` 客户端挂载，由 CI 主包字节阈值与 SSR 回归测试双重锁死；
  - *企业气隙环境无法在线拉取 Python 依赖*：强制 `python:3.12-slim` glibc 底座并预置共享 wheelhouse 离线同步路径。
- **阶段验收标准**：
  1. **文档立宪（当前）**：`make check-docs` 与 `python3 scripts/check-docs.py --base HEAD` 100% 绿灯，零死链、零工作站路径、只追加不变量完整；
  2. **Phase 1**：并发 Fork/Join、IF/ELSE、Switch、Iteration、Loop、多并发 0-RAM 审批挂起、Error Branch、Wait Timer、Wasm JS Code（通过 `'a'.repeat(1e9)` OOM 拦截测试）与 6 个内置模板回归全绿；`make check` 与 `make openapi` 全绿；
  3. **Phase 2**：零改造安装运行 ≥10 个官方 `.difypkg`（覆盖无反调、`storage`/`model`/`file`/OAuth2）、1 个 Trigger 与 1 个 Datasource 插件；SSRF 与 `.master.key` 攻击测试 100% 阻断；气隙 wheelhouse 与 Dify YAML 导入（还原率 ≥75%）验收通过；
  4. **Phase 3**：零改造运行 ≥10 个 Activepieces MIT Piece 与 ≥5 个 MIT 社区 `n8n-nodes-*` 包且 SUL 包被 SPDX 门禁拦截；Workflow-as-MCP 返回合法 `structuredContent`；`make verify-deploy` 与全量 `fdbase-conformance` 全绿。
- **回滚 / 推翻条件**：
  - 数据库迁移严格只追加，不删改 v1 `steps` 与 `current_step_index`，`schema_version=1` 工作流随时可无损回退线性执行路径；
  - 生态 Sidecar 为可选 Profile，停用或卸载 `ext-dify-runtime` / `ext-js-connectors` 不影响 `fdbased` 核心单二进制与 L1 零运行时工作流正常运转；
  - 法务合规红线（禁拷贝 Dify 主仓/外观、禁分发 n8n SUL 包、禁 `goja` 无内存限执行、双 UID + `netsec` 隔离）属于永久宪法不变量，原则上不退让。
