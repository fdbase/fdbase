# FDBase 开放基座与插件化架构宪法

> **文档定位**：本文件是 `fdbase` 插件开放协议、Cordis 容器机制与知识库减法革命的**领域专题架构宪法**。**全系统顶层「三层自由度定界模型（锁死稳固 · 锁死协议 · 自由积木）」、组件归位总表与自底向上 TDD 封版路线，请优先阅读全局总纲 [docs/ARCHITECTURE.md](ARCHITECTURE.md) 与 [ADR-0002](adr/ADR-0002-three-tier-freedom-and-tdd-sealing.md)；代码插件（Plugin）与零代码业务模板（Template）、主题白标（Theme/Brand）及无头换壳（Headless）的四物种正交定界、三档打包规范与 `github.com/fdbase` 多仓拓扑见 [ADR-0005](adr/ADR-0005-four-species-extensibility-and-repo-topology.md) 与 [DECISIONS.md](DECISIONS.md) `#21`。**
>
> **状态声明（演进对齐）**：下文中标注“现网实况（v0.3.0）”的章节保留了重构前的对照基线；目前 **Layer 1 稳固安全微核与 Layer 2 开放协议层已全面 TDD 封版收口**（详见 [docs/DECISIONS.md](DECISIONS.md) `#8`、`#10`、`#11`、`#13`）：标准 PG17 优先、微核 5 原语锁定、Cordis `Token[T]`/`Scope`、中立 `BlobStore`/RustFS、`pkg/extsdk` 统一 SSOT（12 标准 `ui-manifest` 槽位 + 14 种 Tone IR 积木与 Go↔TS 共享校验向量）、`ext/wire` v2 全双工 Streamable HTTP（`/api/v1/ext/wire/stream`）与 Reverse WS / UDS、`fdbase-conformance` 四子命令（`host --profile core`、`manifest`、`fitout`、`openapi`），以及面向第三层积木独立开发的 `server/internal/testkernel`（`NewTestKernel(t)`）单积木 TDD 宿主均已就绪；**Layer 3 业务积木与精装生态亦已全面 TDD 封版收口**（详见 [docs/DECISIONS.md](DECISIONS.md) `#14`：`ext-vfs`/`ext-refinery` 彻底分家、零跨积木 SQL/FK 棘轮、`cmd/fdbased` 362 LOC 声明式薄壳 + `internal/bootstrap`、`internal/ext/overlay` RFC 7396 三层叠合与 `app_<slug>` 隔离）。
> 配套工程与发版规则见 [AGENTS.md](../AGENTS.md)、[docs/README.md](README.md)、[docs/DEV_AND_RELEASE.md](DEV_AND_RELEASE.md) 与 [plugins/README.md](../plugins/README.md)。

---

## 第 1 章：架构第一性原理（为什么重划边界）

企业 AI 操作系统在演进过程中最容易陷入两类陷阱：要么做成高度耦合的“全家桶单体”，每增加一种知识形态、外部通道或索引引擎都要穿透核心库与前端壳层；要么做成毫无边界约束的“自由脚本宿主”，在多租户私有部署场景下击穿权限隔离、凭据安全与合规审计底线。

重划边界的第一性原理，是严格回答一个问题：**什么是真正不变的，什么是真正变的？**

### 1.1 不变量 vs 变量

| 维度 | 真正不变的（固化进极薄微核与开放协议） | 真正变的（全部下沉为可插拔插件） |
| :--- | :--- | :--- |
| **安全与治理** | 租户/用户/RBAC、Space 隔离、主密钥托管（`.master.key` `0600`）、双 UID 降权执行（`10001`/`10002`）、HITL 高风险审批门禁、不可篡改审计与 Token 计量账本 | 审批触发的业务场景、具体行业权限包、各类第三方应用的私有数据与业务流 |
| **寻址与交互协议** | 统一资源 URI（`fdb://<space>/<provider>/<kind>/<id>[#<anchor>]`）、CloudEvents v1.0 事件信封、Tool/MCP 调度协议、UI Shell 槽位协议 | 具体的资源类型（文件、Git 仓库、多维表、会议、项目、工单、CRM 线索等）及其展示视图 |
| **存储与检索** | 标准 PostgreSQL 17 关系与事务底座（`pgcrypto`）、防路径逃逸的宿主机目录根（`os.Root`） | 切片向量索引（`document_chunks` / `pgvector`）、OCR/文档解析边车（Kreuzberg / Docling）、图谱或外部搜索引擎 |
| **模型与执行** | 模型网关（凭据零暴露代理、短期 `RunToken`、`local_only` 隐私红线）、Agent Harness 隔离监督与算力节点接入 | 具体 Agent Harness 实现（`pi` / `codex` / `claude` / `acp`）、多 Agent 编排室（`agentrooms`）、工作流引擎（`workflows`） |
| **通道与交付** | 通用反向 WebSocket / Webhook 通道桥接、卡片 3 级优雅降级 IR 与 `<=32B` 回调令牌契约、Zero-FOUC 白标直注 | 飞书、企微、邮件、Slack、Telegram、钉钉、Discord、WhatsApp、Teams 等具体渠道驱动；外贸/CRM 等行业样板套件 |

### 1.2 四条架构公理

1. **高内聚、低耦合（High Cohesion, Low Coupling）**：每个插件围绕自身的原生数据模型与领域边界自治；严禁跨插件代码直接依赖（Go import），也严禁跨插件或核心层直接 SQL 穿透对方私有表。
2. **开放可定制（Open & Declarative Composition）**：同一份静态编译的 `fdbased` 二进制（`CGO_ENABLED=0`），通过声明式 `Profile` + `Bundle` + `Patch` 即可在「最小安全基座（仅 Auth + Space + Agent）↔ 官方旗舰企业工作台 ↔ OEM 垂直行业一体机」之间自由伸缩，无需分叉源码，也不引入动态 `.so` 插件崩溃风险。
3. **官方吃自己狗粮（Zero-Privilege First-Party Plugins）**：所有官方第一方功能模块（文件空间、Git 仓库、多维表、会议、对话工作区、项目记忆、协作图谱、工作流、IM 通道、可选 RAG/Refinery）均为**无特权第一方插件**，与第三方插件使用同一套 `extsdk` 协议、注册表、权限交集、事件总线与前端 UI 槽位。
4. **默认零重依赖（Standard PG17 First）**：纯微核仅依赖标准 PostgreSQL 17 与静态文件目录，不强制要求 `pgvector`、Embedding 服务或 OCR 边车；所有增强型索引与精炼管线均为可选的下游事件订阅插件。

---

## 第 2 章：借鉴 DeepSeek Harness (`dsh`) / Cordis《时空可组合性》的落地改造

DeepSeek Harness（`@deepseek-ai/dsh`）及其底层 Cordis 范式（*A Programming Paradigm for Spatiotemporal Composability*）为插件化系统提供了极高工程价值的设计原语。FDBase 按 Go 静态单二进制 + React 19 + PostgreSQL 17 多租户的现实约束，**精准吸收 4 条精髓，同时划死 1 条企业多租户安全红线**。

### 2.1 精准吸收的 4 条精髓

| Cordis / `dsh` 原语 | FDBase 工程化落地设计（Go + React + PG17） | 解决的现网痛点 |
| :--- | :--- | :--- |
| **1. 无特权业务模块与统一 `Context`**<br>将副作用（Effect）与环境能力依赖（Coeffect）统一收敛到 `Context` 中介。 | 后端 `internal/ext/runtime` 引入 `PluginContext`；前端引入 `ShellPluginContext`。插件不得直接索取全局 `*pgxpool.Pool`、`chi.Router` 或全局 Store，只能通过分配的上下文申请受限能力（作用域 DB 连接、路由前缀、事件发布/订阅、凭据代注入）。 | 消除第一方模块特权直连 DB 与绕过微核安全切面。 |
| **2. 空间可组合（`provides / requires` 依赖图）**<br>组件声明提供的能力令牌与依赖关系，宿主按拓扑序响应上下线。 | `extsdk.Manifest` 扩展 `provides[]`、`requires[]`、`optionalRequires[]`（含版本约束）。`ext/registry` 内置 DAG 拓扑排序器：启动时按依赖序激活，缺失强依赖阻断启动，依赖方随提供者停用联级排空；可选依赖（如 `capability:refinery`）缺失时静默降级。 | 彻底拆空 `cmd/fdbased/` 与 `compose/` 中的模块硬编码顺序与隐式 late-binding。 |
| **3. 时间可组合（`Scope` 生命周期与 LIFO 自动回滚）**<br>支持 `MainScope`/`ForkScope` 层级作用域，副作用登记为可逆操作，卸载时 LIFO 自动 `dispose`。 | 引入三级作用域：`HostScope` → `Tenant/SpaceScope` → `SessionScope`。插件通过 `scope.OnEvent`、`scope.RegisterRoute`、`scope.RegisterTool`、`scope.RegisterResolver`、`scope.RegisterSearch`、`scope.Defer` 注册资源；停用、热重载或 Sidecar 断连时按 LIFO 原子回收全部副作用。**数据主权红线：PG Schema DDL 永不随卸载自动 `DROP TABLE`**，仅回收运行时挂载。 | 修复当前 `registry.Unregister` 仅删 map key 导致的僵尸路由、悬空事件监听与工具残留。 |
| **4. 声明式分层装配（`Profile` → `Bundle` → `Patch`）+ Event-Sourced 轨迹 + 治理版 Creator Mode** | ① **Profile/Bundle/Patch**：部署 Profile（`minimal`/`workspace`/`enterprise`）+ SQPKG 升格为 Bundle + 租户/文件级 `Patch`（`fdbase.patch.yaml` / PG 配置表），零重编译裁剪功能集。<br>② **Append-Only 轨迹**：对齐 `conversation_runs` + CloudEvents，强制模型可见上下文、工具入出参与审批拒绝全量落盘，UI 轨迹面板作为纯消费槽位挂载。<br>③ **治理版 Creator Mode**：复用现有 L1 Tone IR Block + L2 Sandboxed iframe + `SKILL.md` 静态扫描，允许 Agent 在租户沙箱内生成声明式视图/微应用/工作流，**经 HITL 审批门禁签发后热挂到目标 Space 的 `ForkScope`**，可一键卸载回滚，绝不向 `fdbased` 注入未受控原生代码。 | 解决白标/OEM 裁剪难、7,000 行 `HubView.tsx` 膨胀、以及企业安全前提下的自举扩展需求。 |

### 2.2 企业多租户必须守住的 1 条绝对红线：极薄不可变安全微核

Cordis / `dsh` 面向单机开发者自举环境，允许插件近乎接管一切；而 FDBase 是**企业多租户私有部署基座**。以下 7 项安全防线属于**不可变安全微核（Immutable Security Microkernel）**，**绝不开放给任何插件覆写、拦截或绕过**：

1. **身份、租户与空间隔离（Auth / RBAC / Space ACL）**：所有 HTTP/MCP/RPC 请求、VFS 访问、`fdb://` 解析与 Tool 调用必须先经微核鉴权并注入不可伪造的 `Principal + SpaceScope`；插件无权自签 JWT 或跨 Space 查询数据。
2. **主密钥与凭据托管（`.master.key` `0600` / Credential Vault / OS Keychain）**：主密钥与外部 API 凭据仅归微核（及端侧 Rust `HybridCredentialStore`）；插件仅通过 `x-secret: true` 声明密钥字段，由微核代加密存储与代注入，严禁明文下发至前端或无关插件。
3. **双 UID 进程隔离与沙箱围栏**：控制面 `fdbased`（UID/GID `10001`）与 Agent 子进程 `fdbase-agent`（UID/GID `10002`）强制隔离，容器保留 `no-new-privileges:true` 与 `cap_drop: [ALL]`；Agent 进程不可读 `.master.key` 且不可逃逸 `allowed_roots`。
4. **HITL 高风险审批门禁（`approvals` + CLI 退出码 `10`）**：风险分级（`L0`–`L3`）与高风险挂起审批属于微核安全切面；任何插件注册的高风险写操作或外发动作必须经过微核策略裁决，插件无权声明“免审批绕过”。
5. **不可篡改审计日志与 Token 计量账本**：登录、权限变更、审批决策、Tool 执行与 LLM 网关消耗由微核在拦截层统一记账，插件不可伪造、篡改或删除审计记录。
6. **文件、网络与端侧安全边界**：VFS 路径穿越与符号链接逃逸防护（`os.Root`）、出站 SSRF 与 `egressDomains` 白名单、桌面端（独立仓 [`fdbase/desktop`](https://github.com/fdbase/desktop)）`SECURE_WEB_PREFERENCES` 与 `security.ts` 协议校验均由底座硬守，不可被插件放松。
7. **数据主权与存储隔离**：插件不得跨模块读写他模块私有表（由 Go AST + SQL 表归属静态门禁双守），且卸载/停用时绝不自动销毁业务表数据。

---

## 第 3 章：不可变基座（Kernel）vs 可变插件族（Plugins）精确划线

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  L3 · 统一开放消费面（Web UI Shell / Electron Desktop / Rust Edge / CLI / MCP）│
│  · 统一寻址: fdb://<space>/<provider>/<kind>/<resource-id>[#<anchor>]        │
│  · 统一发现: GET /api/v1/extensions/ui-manifest + Capabilities               │
│  · 统一交互: 联邦 SearchProvider 扇出 / 动态 Tool 汇聚 / 3 级 UI 面板渲染       │
└─────────────────────────────────────┬────────────────────────────────────────┘
                                      │ 开放协议层 (server/pkg/extsdk: v1 -> v2)
                                      │ Manifest(provides/requires) · Scope · URI
                                      │ CloudEvents · ResourceResolver · Search/Tool/UI
┌─────────────────────────────────────┴────────────────────────────────────────┐
│  L2 · 无特权插件族（第一方内嵌同协议 Tier B + 进程外 Sidecar/Container Tier C/D）│
│  [1] 资产与知识形态 : ext-vfs · ext-git · ext-cloudassets · ext-tables        │
│                     ext-meetings · ext-conversations · ext-projects · ext-collab│
│  [2] Agent Harness  : pi_rpc · codex_app_server · claude_byok · acp_stdio    │
│                     ext-agentrooms（多 Agent 编排室）                          │
│  [3] 交互通道       : channel-slack/telegram/dingtalk/wechat-clawbot/         │
│                     discord/whatsapp-cloud/teams + 同协议收口的飞书/企微/邮件   │
│  [4] 编排与垂直应用 : ext-workflows · ext-devstudio · Tier A 声明式行业 Bundle │
└─────────────────────────────────────┬────────────────────────────────────────┘
                                      │ 单向发布 CloudEvents (resource.upserted/deleted)
                                      ▼ （完全异步、零反向依赖、可选安装）
┌──────────────────────────────────────────────────────────────────────────────┐
│  L2-Opt · 可选精炼与索引插件族（默认可不装，零 pgvector 硬依赖）                 │
│  · ext-refinery-kreuzberg / docling : 订阅二进制文档变更 → OCR/版面 Markdown  │
│  · ext-rag-pgvector                 : 订阅 TextProjection → 切片 + halfvec   │
│    → 按需向微核注册 SemanticSearchProvider / semantic_search Tool / UI Slots  │
└──────────────────────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────────────────────┐
│  L0/L1 · 极薄不可变安全微核（Kernel）                                          │
│  1. 信任与隔离边界 : Auth/RBAC · Space ACL · Credential Vault · Audit · Brand │
│  2. 统一寻址原语   : fdb:// 解析/防穿越/通配符授权引擎                         │
│  3. 插件运行时容器 : ext/registry (DAG 拓扑) · Scope (LIFO 回收) · 权限交集     │
│  4. 领域事件底座   : CloudEvents 总线 · 通用命名空间 Job Queue · Append 轨迹   │
│  5. 模型与执行安全 : LLM Gateway · Tool/MCP 路由 · HITL Approvals ·           │
│                     Dual-UID Harness Supervisor & Compute Node Hub           │
│  + 基础设施基线    : Standard PostgreSQL 17 (无 pgvector 强依赖) + 双 DSN      │
│                     + 宿主机隔离目录根 (os.Root) + 前端 UI Shell 协议骨架       │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 极薄微核的 5 大不变原语与基础设施基线

1. **信任与隔离边界**：
   - `auth`（租户、用户、RBAC、Session、PAT、OIDC、吊销广播）、Space 元数据与成员授权（`spaces` / `space_grants`）、`.master.key`（`0600`）与 `x-secret` 凭据加密库、双 UID 隔离策略、`ops` 极薄运维原语（不可篡改审计、备份、GDPR、`/metrics`、安全更新）及 `brand`（Zero-FOUC 白标直注）。
   - **剥离项**：`ops/dashboard.go` 中直查业务表的看板逻辑改为事件/指标聚合接口；`auth` 取消对 `devstudio` 的反向依赖与 `user_identities.provider` 硬枚举。
2. **统一寻址原语（`fdb://`）**：
   - `server/pkg/extsdk/uri.go` 定义规范 `fdb://<space>/<provider>/<kind>/<resource-id>[#<anchor>]`，提供零业务耦合的解析、路径防穿越、防编码绕过与防 ReDoS 通配符匹配。
   - 微核仅负责按 `provider` 将 URI 分派给已注册的 `ResourceResolver`，自身不硬编码任何业务 `kind` 或路由映射。
3. **Cordis 式插件容器与 Scope 生命周期**：
   - `internal/ext/registry` 与 `internal/ext/runtime` 负责 Manifest 校验、`provides/requires` 拓扑调度、层级 `Scope` 资源托管与 LIFO 回收、`SKILL.md` 静态安全扫描、以及插件自声明 scope namespace 的三方权限交集引擎。
4. **不可变领域事件总线与通用异步底座**：
   - CloudEvents v1.0 领域事件发布/订阅（支持跨节点 HA `LISTEN/NOTIFY` 信令）、通用插件命名空间异步队列（移除 `QueueRefinery`/`QueueTableRecalc`/`QueueWorkflowAsync` 等硬编码业务常量）、Append-Only 执行轨迹账本。
5. **模型网关 + Tool/MCP 调度 + HITL 审批 + Harness 监督**：
   - `gateway`：LLM 凭据零暴露代理、短期 `RunToken`、`local_only` 隐私策略执行、Token 用量与预算账本（厂商 Catalog 预设可逐步数据化）。
   - `approvals`：0-memory HITL 审批原语与审计落盘，`Kind` 从 5 种硬枚举开放为 `<plugin>:<kind>` 命名空间 + 可插拔决策回调。
   - **统一 Tool/MCP 路由与 Harness 监督**：融合 `CompositeToolRegistry` 与 MCP 入口，所有内置与外置 Tool 走单一路由；Agent Harness 执行器接口（`RunnerRegistry`/`AgentRunner`）、双 UID 子进程监督及远端算力节点接入（`compute_nodes` 从 `devstudio` 归位至安全/Harness 内核）。
- **标准 PostgreSQL 17 基线**：纯微核仅要求标准 PostgreSQL 17（`pgcrypto`）与双 DSN（`FDBASE_DATABASE_URL` Pooled + `FDBASE_DATABASE_DIRECT_URL` Direct），配合 `os.Root` 宿主机安全文件根。**`pgvector` 不属于微核基线**。
- **前端 UI Shell 协议**：认证门禁、主壳层骨架、HITL 审批视图、Leader-Tab SSE、Desktop Bridge、`fdb://` 路由分派器与 `ShellPluginRegistry`（详见第 6 章）。

### 3.2 5 大可变插件族（全部遵循无特权开放协议）

| 插件族 | 包含成员（官方第一方 & 第三方扩展） | 运行态建议 | 核心边界 |
| :--- | :--- | :--- | :--- |
| **1. 资产与知识形态插件** | `ext-vfs`（文件空间与版本）、`ext-git`（Git 仓库镜像）、`ext-cloudassets`（云盘/对象存储同步）、`ext-tables`（多维业务表）、`ext-meetings`（音频与逐字稿）、`ext-conversations`（富会话产品形态）、`ext-projects`（项目实体与 `.fdbase/MEMORY.md`）、`ext-collab`（反链与锚点评论） | 优先 Tier B（同协议内嵌）或 Tier C（外部知识源） | 各自管理原生存储、提供 `ResourceResolver` / `SearchProvider` / 原生 Tool，向外发布标准领域变更事件；**严禁直写 `document_chunks` 或他家私有表**。 |
| **2. 可选精炼与索引插件** | `ext-refinery-kreuzberg`、`ext-refinery-docling`、`ext-rag-pgvector`、第三方全文/知识图谱索引器 | Tier B（`ext-rag-pgvector`） / Tier C-D（Refinery 边车） | 单向订阅上游领域事件与 `TextProjection`；独占维护自身切片表与 `pgvector` 扩展；卸载时微核与其他插件零感知、零报错。 |
| **3. Agent Harness 插件** | 本地/远端 Harness 适配器（`pi_rpc`、`codex_app_server`、`claude_byok`、`acp_stdio`）、多 Agent 编排室（`ext-agentrooms`） | Tier B / Tier C / Rust Edge Sidecar | 遵守微核双 UID、`RunToken`、HITL 审批与轨迹落盘协议；禁止绕过网关直读凭据。 |
| **4. 交互通道插件** | 7 个现有官方 Tier C 通道（Slack / Telegram / 钉钉 / 微信 ClawBot / Discord / WhatsApp Cloud / Teams）+ 按同协议收口的飞书 / 企微 / 邮件驱动 | Tier C Sidecar（推荐）或同协议 Tier B | 统一走 Channel 协议（`AbstractCardIR` 3 级降级、`<=32B` 回调令牌、无硬编码通道枚举）。 |
| **5. 编排与垂直应用插件** | `ext-workflows`（工作流编排）、`ext-devstudio`（应用开发与 L2/L3 沙箱托管）、纯声明式行业套件 Bundle（`packs/trade-quote-starter`、`packs/sales-crm-starter`，取代 `core/samples`）、第三方行业微应用 | Tier A（声明式 Bundle）/ Tier B / Tier D（容器隔离） | L2/L3 第三方应用强制使用 `app_<slug>` 独立 Schema + 独立 PG Role 与出网白名单。 |

---

## 第 4 章：知识库与检索的减法革命（核心专章）

> **核心断语**：切片向量索引表（`document_chunks`）、`pgvector` 扩展与文档精炼管线（Refinery）**绝不应焊死在微核 Schema 和开放插件协议中**。每种知识资产必须按自身最自然的数据结构原生存储、原生检索、由原生 Agent Tool 直接消费；向量 RAG 与文档 OCR 精炼必须降级为**可选的下游事件订阅插件**。

### 4.1 为什么必须做这场减法？

1. **强行“万物皆切片”破坏结构精度**：将强类型多维表格、Git 提交历史、带毫秒时间戳和发言人的会议逐字稿、双向反链图谱统统拍扁塞进 `document_chunks`，会丢失字段类型、实时数值聚合、精确时间锚点与代码树上下文，造成“查表格算不准、查代码缺上下文、查会议丢说话人”。
2. **跨边界耦合失控（v0.3.0 现网实证）**：因为把 `document_chunks` 放在了核心基础表（`0001_init.sql:338-367`）且把 `SourceChunk` 写进了开放协议（`server/pkg/extsdk/contracts.go:58-78`），现网已蔓延出 **8 处跨边界直连**：5 个业务模块（`gitkb`、`meetings`、`agentrooms`、`projects`、`workflows`）+ `core/kb` + `core/tables/ai_extract.go` + `storage/spaces_ext.go` 直接 SQL 读写 `document_chunks`；`spaces`（2 个策略/预算字段）与 `space_files`（11 个精炼/切片追踪字段）核心表合共被塞入 13 个精炼相关字段；前端 `SpacesFilePreview`/`SpacesTree`/`SpacesSearchBar`/`SettingsOpsTab` 处处写死 `refinery_status`、`chunks` 标签页与 `chunk_id` 去重。
3. **无谓抬高私有部署门槛**：强制 `CREATE EXTENSION vector` 与 `preflight.go` 启动硬阻断，使大量仅有标准 PostgreSQL 17（如企业既有 RDS/Pigsty 集群）的环境无法开箱运行微核，即便用户根本不需要向量检索。
4. **顺应 Agent 原生检索范式**：现代 Coding/Enterprise Agent 面对确定性工作空间，优先使用原生精确工具（`ls`/`glob`/`grep`/`read`、SQL 聚合、Git log/diff、时间戳 seek、反链图遍历）获取零幻觉的一手事实；语义向量检索只适用于跨海量非结构化文档的模糊召回，应是**按需挂载的增强能力**，而非一切知识必经的单一漏斗。

### 4.2 七类知识资产：原生存储 × 原生检索 × 原生 Agent Tool 对照表

| # | 知识资产与所属插件 | 原生存储形态（真源） | 原生精确检索方式（无 `pgvector` 100% 可用） | 原生 Agent Tool 消费方式 |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **文件空间 (`ext-vfs`)** | 宿主机透明目录树（`os.Root` 隔离）+ 文件元数据/版本表 | 路径/文件名匹配、Glob、宿主机 ripgrep 全文检索、标签与元数据过滤 | `vfs_ls`、`vfs_glob`、`vfs_grep`、`vfs_read`、`vfs_edit` |
| 2 | **代码仓库 (`ext-git`)** | Git Bare / Worktree 镜像 + 仓库元数据表 | `git ls-files`、`git grep`/rg、`git log`/`diff`/`blame` | `git_status`、`git_log`、`git_diff`、`git_blame`、`git_read` |
| 3 | **多维业务表 (`ext-tables`)** | PG17 强类型业务表 / JSONB 字段定义 / 视图配置 | 精确 SQL 过滤、排序、分组聚合、视图条件查询、PG 全文 FTS | `table_schema`、`table_query`、`table_aggregate`、`table_mutate`（受 HITL 门控） |
| 4 | **会议中心 (`ext-meetings`)** | 音频对象存储 + 结构化发言人/毫秒时间戳逐字稿表 | 按时间范围、发言人、议题关键词的 PG FTS 与精确时间锚点定位 | `meeting_list`、`transcript_query`、`transcript_seek`、`speaker_summary` |
| 5 | **对话轨迹 (`ext-conversations`)** | Append-Only `SessionEvent` 不可变事件账本 | 按会话、角色、工具名、时间窗及全文 FTS 检索与轨迹回放 | `session_search`、`session_replay`、`artifact_read` |
| 6 | **项目与白盒记忆 (`ext-projects`)** | 项目实体/资源挂载关系表 + 白盒 `.fdbase/MEMORY.md` | 显式挂载清单聚合、白盒 Markdown 章节读取与版本化上下文包组装 | `project_pack`、`memory_read`、`memory_propose`（受审批或审核约束） |
| 7 | **协作图谱 (`ext-collab`)** | `fdb://` 双向反链表 + 锚点评论线程表 | 按规范 `fdb://` URI 精确查询入链/出链图谱与锚点评论线程 | `backlinks_graph`、`comment_thread`、`comment_post` |

### 4.3 `ext-refinery` 与 `ext-rag-pgvector` 的可选下游订阅模式

```text
[上游 7 类知识插件]
   │ 1. 各自完成原生写入与原生索引（同步、强一致）
   │ 2. 发布标准 CloudEvents: resource.upserted / resource.deleted（携带 fdb:// URI 与 rev）
   │ 3. 可选暴露只读 TextProjection 接口（返回文本投影，而非预切块）
   ▼ （完全异步、单向订阅、上游零感知）
┌──────────────────────────────────────────────────────────────────────┐
│  [可选插件 A] ext-refinery-kreuzberg / ext-refinery-docling           │
│  · 订阅二进制资产事件（PDF / 扫描件 / Office）                         │
│  · 调用外部解析引擎产出 OCR / 版面 Markdown 副产物（独立归属，不污染 VFS 表）│
│  · 通过 ui-manifest 注册: space.previewTab("parsed") / ops.refineryCard│
└──────────────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────────────┐
│  [可选插件 B] ext-rag-pgvector（显式声明依赖 pgvector 扩展）            │
│  · 订阅资源变更事件 → 拉取 TextProjection 或 Refinery 副产物           │
│  · 自行切块 + 调用网关 Embedding → 写入插件私有的 rag_chunks(halfvec)  │
│  · 通过 Scope 注册:                                                  │
│    - 联邦搜索 SemanticSearchProvider（与原生检索结果并行扇出归并）       │
│    - Agent Tool: semantic_search                                     │
│    - UI Slots: space.fileBadge / space.previewTab("chunks") / reindex│
└──────────────────────────────────────────────────────────────────────┘
```

**不装这两个插件时的完整保障**：
- 数据库只需标准 PostgreSQL 17（无需安装 `pgvector` 扩展，无需配置 Embedding 模型，无需启动 Kreuzberg/Docling 容器）；
- 全部 7 类知识资产的增删改查、联邦精确搜索（文件名/ripgrep/SQL/PG FTS/时间戳/反链）与原生 Agent Tool **100% 正常运行**；
- 前端按 `ui-manifest` 渲染，**零切片状态徽章、零 `parsed`/`chunks` 标签页、零重索引菜单、零 Refinery 运维卡片**。

---

## 第 5 章：开放插件协议与运行态边界（`fdbase.ext/v1` → `v2` 演进）

### 5.1 不可变协议基石（已在 `v1` 验证的优秀资产）

以下位于 `server/pkg/extsdk/` 与 `server/internal/ext/manifest/` 的协议设计干净、零业务耦合，继续作为全系统基石：
- **规范 URI 协议**（`server/pkg/extsdk/uri.go`）：`fdb://<space>/<provider>/<kind>/<resource-id>[#<anchor>]`，内建防目录穿越、防 URL 编码绕过与防 ReDoS 通配符匹配。
- **CloudEvents v1.0 信封**（`server/pkg/extsdk/events.go`）：标准 `DomainEvent` 与模式订阅 `MatchEventPattern`。
- **安全与合规卫生**：`x-secret: true` 密钥字段自动提取与脱敏（`internal/ext/manifest/validator.go`）、`SKILL.md` 静态防社工/防注入扫描（`skill_scanner.go`）、`AbstractCardIR` 3 级优雅降级与 `<=32B` 回调令牌硬限制、以及 `in_process` 仅允许宽松开源许可证（`Apache-2.0 / MIT / BSD / ISC / MPL-2.0`）。

### 5.2 4 级运行态与“同协议内嵌 + 进程外平权”边界

当前 `v0.3.0` 的核心割裂在于：**Tier B 内置模块走特权直连 DB + 硬编码装配，Tier C 通道插件走 `extsdk` + Reverse WS**。新宪法确立**“同协议平权”**原则：无论运行在哪一级，都必须通过同一套 `extsdk` 契约、`extRegistry`、`Scope` 与权限交集引擎接入。

| 运行态 Tier | 传输方式 | 适用场景 | 强约束与隔离要求 |
| :--- | :--- | :--- | :--- |
| **Tier A `declarative`** | `none` | 行业套件 Bundle（`plugins/packs/*`）、Prompt/Skill 包、多维表模板、L1 Tone Block 视图 | 零二进制/零脚本；强制通过 `fdbase-conformance manifest` 与 `SKILL.md` 静态安全扫描；使用不可变 `fld_*` 键。 |
| **Tier B `in_process`** | `builtin` | 低延迟、强事务或单二进制极简交付（Linux `systemd`/OEM/Slim 镜像）所需的官方第一方插件（如 `ext-vfs`/`ext-tables`/`ext-projects`/`ext-collab`/`ext-rag-pgvector`） | 仅限宽松开源协议；**零跨插件 Go import、零跨表 SQL**；经 `Scope` 托管生命周期，支持按 Profile/Patch 开关启停甚至完全不装配。 |
| **Tier C `sidecar`** | `reverse_ws`（`/api/v1/ext/wire/ws`） / `unix_socket`（UDS） / `streamable_http`（`/api/v1/ext/wire/stream`） / `http_webhook` | 非 Go 运行时或重依赖组件（Kreuzberg/Docling、Python/Node AI 工具、ASR/OCR）、IM 通道插件（如 `plugins/channel-*`）、高风险或非官方协议扩展 | 独立进程边界（无需公网入站端口的 Reverse WS、UDS 与全双工 Streamable HTTP `/api/v1/ext/wire/stream` 平权并行）；强制 Token 鉴权、心跳与陈旧驱逐；断连时微核自动 LIFO `Unwind` 其注册副作用。 |
| **Tier D `container`** | `container` / `reverse_ws` / `streamable_http` | 第三方不受信任代码、非宽松许可证（GPL/AGPL/闭源）插件、租户自研 L2/L3 完整应用 | 容器级 cgroup/UID/`cap_drop: [ALL]` 隔离 + 出网 `egressDomains` 白名单 + 独立 PG Schema/Role 或独立数据库。 |

### 5.3 PostgreSQL 4 级存储隔离（`PGIsolationMode`）

| 隔离级别 | 适用对象 | 宪法约束（对比 v0.3.0 现网） |
| :--- | :--- | :--- |
| `none` | 无状态插件（纯通道适配器、纯算子、纯声明式 UI Pack） | 不分配数据库访问能力，状态仅通过微核受权 API 存取。 |
| `module_namespace` | 官方 Tier B 第一方插件 | **v0.3.0 现状**：虽声明 `module_namespace` 并记录 `module_schema_migrations`，但表全建在共享 `public` Schema 且跨表穿透。<br>**宪法目标**：每插件独占专属 Schema（如 `mod_<slug>`）或严格表前缀 + **静态 SQL 表归属 Lint 门禁**，严禁跨插件 FK 与跨表直查。 |
| `app_schema` | 第三方 L2/L3 应用与需强隔离插件 | **已有标杆**：`devstudio/isolation.go` 的 `BuildAppProvisionPlan` 与 `ext/overlay` 已统一独立 `app_<slug>` Schema + 独立 PG Role `role_app_<slug>`，作为全平台标准。 |
| `separate_db` | 政企超高隔离或独立引擎插件（如重型向量库/外部分析库） | 独立数据库实例或独立 Database，凭据托管于微核 Credential Vault。 |

### 5.4 `fdbase.ext/v1` → `v2` 演进关键清单

1. **Manifest 空间依赖与 UI 贡献**：
   - 新增 `provides: []CapabilitySpec`、`requires: []DependencySpec`、`optionalRequires: []DependencySpec`（含语义版本区间）；
   - 完善 `contributes.ui` 与 `permissions.declaredScopes`，支持插件自声明权限命名空间（微核 `group_perm.go` 去除硬编码 `kb:*`/`table:*`/`conv:*`，退化为纯三方交集计算引擎）。
2. **解耦 `SourceChunk` 与去业务化事件**：
   - 废弃 `extsdk.SourceDocument.Chunks []SourceChunk` 对 `document_chunks` 的强绑定（`server/pkg/extsdk/contracts.go:58-78`），改为输出原生资源快照（`ResourceSnapshot`）与可选只读文本投影（`TextProjection`）；
   - 清理 `server/pkg/extsdk/events.go:15-26` 中硬编码的 `kb.*` / `base.*` 业务事件常量，改为统一的 `<plugin>.<entity>.<action>` 命名规范（微核仅保留 `core.*` / `resource.*` / `approval.*` 级原语事件）。
3. **补齐 Registry 与升格一等协议槽位**：
   - 在现有 8 个静态槽位（`storage / source / operator / channel / harness / tool / ui / app`）基础上，补齐 `ext/registry` 缺失的 `Storages()` / `Operators()` / `Harnesses()` 查询入口；
   - 将 **`ResourceResolver`**（按 `fdb://` provider 解析资源元数据、预览与路由提示）、**`SearchProvider`**（联邦检索扇出单元）、**`ToolProvider`**（Agent + MCP 统一工具注册）、**`ApprovalHook`**（自定义审批执行回调）、**`ContextProvider`**（对话上下文组装）与 **`UISlot`** 升格为通过 `Scope` 注册的一等协议契约。
4. **泛化通用进程外插件总线（Layer 2 已封版）**：
   - **v0.3.0 基线**：`server/internal/ext/bridge/reverse_ws.go` 与已迁至 [`fdbase/plugins`](https://github.com/fdbase/plugins) 的 `cmd/fdbase-channel-plugin` 早期仅定义了 5 个通道专用 JSON-RPC 2.0 方法（`channel.*`）。
   - **已封版 `ext/wire` v2 契约**：保持 `channel.*` 向后兼容，向上泛化为通用进程外插件 JSON-RPC 2.0 总线（`plugin.register`、`plugin.health`、`tool.invoke`、`resource.resolve`、`search.query`、`event.deliver`），并同时提供三种平权全双工传输：**Reverse WebSocket**（`/api/v1/ext/wire/ws`）、**Unix Domain Socket（UDS）** 与 **全双工 Streamable HTTP**（`/api/v1/ext/wire/stream`，长连接 SSE 下行 + 携带 `X-FDBase-Wire-Session` 的认证 `POST` 上行）；同时以 `server/pkg/extsdk` 作为全栈唯一真源（SSOT）锁定 **12 标准 `ui-manifest` 槽位**与 **14 种 L1 Tone IR 积木类型**（配合 `server/pkg/extsdk/testdata_parity_vectors.json` 与 `web/src/__tests__/seal36-go-ts-parity.test.ts` 的 Go↔TS 共享校验向量确保双端零漂移）。

---

## 第 6 章：前端 UI Shell 与端侧统一协议

基于全仓前端与端侧审计，当前 `web/src/` 存在“有插件目录展示，无运行时插件槽位”的结构性缺口（`api.getCapabilities()` 与 `api.listExtensions()` 在前端零调用，10 个顶级视图、15 种 `fdb://` 资源、Refinery/切片状态与工具渲染全部静态硬编码）。

### 6.1 不可变前端 UI Shell 核 vs `ui-manifest` 驱动槽位

**保留在微核前端的不可变 UI Shell**：
- **身份与租户门禁**：`SetupView`、`LoginView`、`ForcePasswordChangeView`、`AccountSecurityView`、成员与空间权限、Zero-FOUC 白标（`window.__FDBASE_BRAND__`）、i18n 与 Tone UI 主题/Token 底座。
- **核心控制面宿主**：`AppShell`（导航框架、移动端底栏、`ErrorBoundary`、Leader-Tab SSE 总线 `sse-leader.ts`、Desktop Bridge `desktop-bridge.ts`）、`ApprovalsView`（HITL 不可被插件绕过）、核心 Settings 骨架（模型网关/审计/运维/版本）与 DevStudio 插件管理/密钥管理。
- **统一地址与交互骨架**：`fdb://` 通用解析与分派器、`SafeMarkdown` + `FdbUriPill`、`CommandPalette` 宿主骨架、`HubView` 对话线程核心壳层（流式消息、审批卡、SSE 状态机）。

**`GET /api/v1/extensions/ui-manifest` 驱动的 12 个标准槽位（`pkg/extsdk` SSOT，Go↔TS 共享校验向量锁定）**：
前端启动时拉取整合了 `capabilities`、`allowed_entry_origins` 与已启用插件贡献的 `ui-manifest`，初始化 `ShellPluginRegistry`。官方第一方模块与第三方插件使用同一套 12 槽位契约挂载：

| 标准槽位（共 12 个，SSOT 锁定） | 职责 | 消除的现网硬编码 |
| :--- | :--- | :--- |
| `nav.workspace` / `nav.operations` / `view.route` | 注册侧边栏与移动端入口（`id`/`label`/`icon`/`order`/`requiredRole`/`badgeSource`）及动态路由视图（支持内置组件、L1 Tone IR 与 L2 Sandboxed iframe） | 取代 `App.tsx` 死枚举视图分支与 `navigation.ts` 静态 `switch` |
| `space.rightPanel` / `space.previewTab` | 向 Space 空间注入右侧工作面板（如 `gitkb`、`cloudassets`）与预览标签页（如 `parsed`/`chunks`） | 取代 `SpacesView.tsx` 静态面板枚举与对 Refinery/切片预览页的强假设 |
| `space.fileBadge` / `space.fileAction` | 向文件树与操作菜单按需注入徽章与动作（如索引状态徽章、`reindex` 菜单） | 仅当 `ext-rag-pgvector`/`ext-refinery` 启用时才渲染相关元素 |
| `resource.drawer` | 全局通用 `fdb://` 资源抽屉与反链/评论面板 | 统一托管 `CollabDrawer`，消除多视图重复挂载 |
| `hub.toolRenderer` / `hub.contextProvider` | 工具卡片渲染器（按 `tool_name` 或 `ui_hint`）与 `@` 上下文检索源 | 取代 `ToolCallTimeline.tsx` 正则猜测与 `HubView.tsx` 硬写上下文源，守住 Web 主包 gzip ≤ 200 KB（当前控制在 ≤ 57 KB） |
| `command.provider` / `settings.opsSection` | 命令面板（`⌘K`）动态搜索桶/快捷动作；运维页扩展卡片 | 取代 `CommandPalette.tsx` 死枚举桶与 `SettingsOpsTab.tsx` 固定 Refinery 卡片 |

### 6.2 三层前端面板渲染协议（复用现有资产）

1. **Tier 0（内置同协议组件）**：官方第一方模块以标准 `SlotPlugin` 接口在构建时注册，运行时严格受 `ui-manifest` 的启停与权限控制，支持按需懒加载。
2. **Tier 1（声明式 Tone IR 积木，`tone.blocks/v1`）**：由 `server/pkg/extsdk` 统一 SSOT 锁定 **14 种标准 Tone IR 积木类型**（`AppPage`、`SplitMasterDetail`、`TabsContainer`、`PropertyDrawer`、`MetricStrip`、`ChartBlock`、`DataGridBlock`、`KanbanBlock`、`FilterBarBlock`、`FormBlock`、`DiffReviewBlock`、`ApprovalActionCard`、`ExportDocButton`、`RunAgentButton`）与 **9 种 SVG 图表类型**（`LineArea`、`Bar`、`Combo`、`Donut`、`Funnel`、`Heatmap`、`MatrixHeatmap`、`RadialGauge`、`BreakdownBar`），前端经 `web/src/shell/tone-ir.ts`（与 Go 共享校验向量 100% 对齐，强制不可变 `fld_*` 键与零 XSS）校验后由懒加载的 `web/src/shell/L1ToneBlockView.tsx` 安全渲染（零 JS 注入、自动继承 Tone UI v1.3 语义 Token 与暗黑/白标主题，对主包零字节增量）。
3. **Tier 2（Sandboxed iframe + 白名单 `postMessage` RPC）**：经 `allowed_entry_origins` 与路径防穿越校验后，在严格 `sandbox="allow-scripts"` 容器中渲染，仅经白名单 RPC 桥暴露 `fdb://` 跳转、主题变量与受权只读接口，严禁触碰主窗口 Cookie/Token。

### 6.3 全链路端侧对齐（Web / Desktop / Edge / Server）

- **独立仓端侧标杆（[`fdbase/desktop`](https://github.com/fdbase/desktop)，ADR-0005 迁出）**：
  - Electron 轻桌面端（`@fdbase/desktop`）保持 `<3k LOC` 防 RCE 轻量安全壳（`main.ts`、`security.ts`、`edge-supervisor.ts`、`oidc-loopback.ts`、`preload-{shell,remote,quick-capture}.ts`），**零内嵌数据库**；其中 `parseFDBDeepLink` 仅校验通用 4 段式 `fdb://<space>/<provider>/<kind>/<id>` 而不硬编码业务模块，是全端协议对齐的参考实现。
  - Rust Edge Workspace（`edge/`，位于 `fdbase/desktop`，含 `edge-core`、`edge-audio`、`fdbase-edge`、`fdbase-node` 4 个 Crate）承载本地硬件探测、`HybridCredentialStore`、TLS 固定、Watch Folder、双轨音频与 **4 协议本地 Harness 适配器**（`pi_rpc`、`codex_app_server`、`claude_byok`、`acp_stdio`）。
- **端云统一目标**：在 Wave 2 清除 `web/src/lib/navigation.ts` 对业务 provider/kind 的静态硬映射后，Web / Desktop / Edge / Server 四端将实现真正的同协议寻址、同协议能力发现与统一 Harness 执行语义。

---

## 第 7 章：现网源码（v0.3.0）违宪点盘点与分波次演进路线（Wave 0 → Wave 3）

### 7.1 历史实况（v0.3.0）违宪点精确盘点（✅ 已全部清偿归档）

> **归档说明（Layer 3 已全面封版）**：下表记录的 v0.3.0 历史债务（`core/kb`、`core/tables`、`core/channels`、`core/samples`、`core/conversations` 移出微核，跨模块 `document_chunks`/物理 FK 清零，`cmd/fdbased` 瘦身至 362 LOC 声明式薄壳，`ui-manifest` 与 `ShellPluginRegistry` 落地）**现已 100% 清偿并由自动化棘轮守卫**（见 [DECISIONS.md](DECISIONS.md) `#10`–`#14`），仅保留作历史演进对照：

| 层面 | 违宪点与精确源码路径 | 重构目标 |
| :--- | :--- | :--- |
| **数据库与平台底座** | • `server/internal/storage/migrations/0001_init.sql:11,206,211-212,281-293,338-367,375,517,541-572,701,747-900`：强制 `CREATE EXTENSION vector`、建 `document_chunks`、在 `spaces`（L211-212 含 `refinery_policy`/`daily_refinery_budget_cents`）与 `space_files`（L281-293 含 11 个精炼/切片追踪字段）合共塞入 13 个精炼相关字段及 `audio_ingest_cfg`、硬编码 `share_links`/`channels.driver`/`approvals.kind` 枚举、把 `tables` 8 表放进核心迁移。<br>• `server/internal/storage/preflight.go:86-88,309-325`：`pgvector` 缺失直接启动 Fail。<br>• `server/internal/storage/spaces_ext.go:411,501`：存储层直查 `table_records` 与 `document_chunks`。<br>• `server/internal/platform/db/sqlkit.go:12,69-171`：平台 DB 层硬写 `document_chunks` HNSW 索引。<br>• `server/internal/platform/jobs/{queue,worker}.go`：硬写 4 条业务队列常量。 | 剥离微核对 `pgvector`/`document_chunks` 的强依赖；降级 `preflight` 向量检查为可选能力探测；核心表去业务字段与硬枚举；Job Queue 改为插件命名空间注册。 |
| **微核 `core/` 越界与膨胀** | • `core/samples`（3 文件）：外贸/CRM 样板与 `plugins/packs/*` 重复。<br>• `core/tables`（8 文件）：典型可变业务形态，且 `ai_extract.go:564` 直查 `document_chunks`。<br>• `core/channels`（7 文件）：把飞书/企微/邮件 3 驱动焊进 core。<br>• `core/kb`（12 文件）：VFS 与 Refinery/Embedder/Search 混居，`vfs_service.go:918,1242` 与 `tree.go:820,973,1243` 直改 `document_chunks`。<br>• `core/conversations`（10 文件）：Harness 运行时与富会话产品模型混居。<br>• `core/ops/dashboard.go:583,601,743,987`：直接 SQL 查业务表 `meetings`/`workflow_runs`（绕过 Go AST 守卫）。 | 移出 `core/samples`（收口到 Tier A Pack）；将 `tables`/`channels` 降级为第一方插件；`core/kb` 拆为“极薄 VFS 内核 + 可选 `ext-refinery`/`ext-rag-pgvector`”；`core/conversations` 拆为“Harness 执行原语 + `ext-conversations`”；`core/ops/dashboard` 改为事件/指标聚合。 |
| **业务模块跨边界穿透** | • **5 模块直写/直读 `document_chunks`**：`gitkb`（`indexer.go:852,891,916`、`service.go:716,740,777,1085,1219`）、`meetings`（`ingest.go:1016,1030`、`service.go:1165`、`service_v2.go:128`）、`agentrooms`（`inbox_import.go:134`）、`projects`（`context_pack.go:506`）、`workflows`（`engine.go:1538`）。<br>• **跨表直写与强 FK**：`cloudassets/service.go` 约 25 处直接 SQL 读写 `space_files`/`space_file_versions`（并通过 `cmd/fdbased/main.go:921-939` 注入的 `OnFileSynced` 回调间接入队 `QueueRefinery`）；`meetings` 迁移 SQL 直接 `REFERENCES space_files` 和 `tables`；`agentrooms` 直写会话表；`projects` 直读 `space_files`/`conversations`/`approval_requests`。<br>• **核心能力错放**：`compute_nodes` 放在 `modules/devstudio`，导致 `auth` 吊销与 Desktop 配对被迫依赖 `devstudio`。 | 清理全部对 `document_chunks` 的直接 SQL，改为原生存储 + 原生 Tool + 领域事件发布；清理跨模块 SQL/FK；将 `compute_nodes` 归位安全/Harness 内核。 |
| **扩展协议与运行时缺口** | • `pkg/extsdk/contracts.go:58-78`：`SourceDocument`/`SourceChunk` 强绑 `document_chunks`。<br>• `pkg/extsdk/events.go:15-26`：硬写 `kb.*`/`base.*` 业务事件常量。<br>• `ext/bridge/compute_node_hub.go:19`：反向 import `core/conversations`。<br>• `ext/bridge/group_perm.go` 硬写业务 scope；`reverse_ws.go:266-323` 与 `card_degrade.go:40-44,364-521` 硬写 7 通道与飞书/企微渲染。<br>• `ext/registry/registry.go`：缺 `provides/requires` DAG、`Scope` LIFO 回收与 `Storages/Operators/Harnesses` 查询入口。 | 升级 `extsdk` v2 契约与 `ext/runtime`（DAG + Scope）；切断 `ext -> core(业务)` 反向依赖；通用化权限交集与进程外插件总线。 |
| **粘合层硬编码与实锤 Bug** | • **最大反差**：8 个内置模块实现了 `Manifest()` 却**从未注册进 `extRegistry`**，在 `cmd/fdbased/main.go:782-975` 逐个硬编码启停。<br>• `compose/search_resolve.go`（1,566 LOC）持有 11 个具体服务、硬编码 12 种搜索与 10 分支 URI `switch`。<br>• `compose/toolproviders/` 与 `compose/mcp.go` 双套割裂硬编码。<br>• `cmd/fdbased/{router_wiring,ai_wiring,migrate,schedulers}.go` 显式枚举全模块。<br>• `api/extensions/routes.go:780-1563` 硬拷贝 9 份插件清单；**实锤 Bug**：`routes.go:303` scaffold 默认生成旧路径 `/api/v1/channels/plugins/<slug>/ws`，与 `fdbase-conformance/manifest.go:584-585`（`/api/v1/ext/channels/{slug}/ws`）冲突。 | 全部第一方插件统一注册进 `extRegistry`；`compose` 退化为协议调度器（消费 `ResourceResolver`/`SearchProvider`/`ToolProvider`）；修复 `routes.go:303` scaffold 路径 Bug。 |
| **前端与 Conformance** | • `web/src/api.ts:286,2424`：`getCapabilities`/`listExtensions` 零调用。<br>• `App.tsx`、`navigation.ts`、`SpacesView.tsx`、`SpacesFilePreview.tsx`、`SpacesSearchBar.tsx`、`SettingsOpsTab.tsx`、`CommandPalette.tsx`、`HubView.tsx`、`ToolCallTimeline.tsx` 全面静态硬编码与 Refinery 强假设。<br>• `cmd/fdbase-conformance/host.go:26-34` 把 `/api/v1/spaces`、`/api/v1/conversations` 及 `--min-extensions 8` 写死为宿主必选项。 | 落地 `ui-manifest` + `ShellPluginRegistry`；拆分为 Core Microkernel Profile 与 Flagship Distribution Profile 认证套件。 |

### 7.2 分波次演进路线（Wave 0 → Wave 3）

| 波次 | 阶段目标 | 核心交付物与验收标准 |
| :--- | :--- | :--- |
| **Wave 0（当前）**<br>立宪与止血 | 确立全仓架构宪法、同步工程与部署文档、建立防新增违宪的协作红线。 | • 落地 `docs/PLUGIN_ARCHITECTURE.md`，同步修订 `AGENTS.md`、`docs/DEV_AND_RELEASE.md`、`plugins/README.md`。<br>• 立即生效三条开发止血红线：严禁向 `core/` 新增业务形态、严禁非索引插件新增 `document_chunks` 直接 SQL、严禁向 `pkg/extsdk` 引入切片耦合。<br>• 排期修复 `api/extensions/routes.go:303` scaffold 旧 WS 路径 Bug。 |
| **Wave 1（P0）**<br>底座解耦与协议升维 | 解除标准 PG17 上的 `pgvector` 硬锁；补齐 Cordis 式依赖图与 Scope 生命周期；让第一方插件真正进入统一注册表。 | • `preflight.go` 降级 `pgvector` 为可选探测；核心迁移剥离强制 `CREATE EXTENSION vector` 与 `document_chunks` 硬依赖。<br>• `compute_nodes` 从 `devstudio` 归位安全/Harness 内核，切断 `ext/bridge -> core/conversations` 反向依赖。<br>• `pkg/extsdk` + `ext/runtime` 落地 `provides/requires` DAG、`Scope` LIFO 回收、废弃 `SourceChunk` 绑定、升格 `ResourceResolver`/`SearchProvider`/`ToolProvider`。<br>• 8 个内置模块全部注册进 `extRegistry`，Conformance `host` 拆分 Core vs Flagship 双 Profile。 |
| **Wave 2（P1）**<br>微核瘦身与 UI Shell | 落地无特权第一方插件、彻底完成知识库减法革命、前端上线 `ui-manifest` 槽位体系。 | • 拆分 `core/kb`（VFS 留核，抽离可选 `ext-refinery` 与 `ext-rag-pgvector`）；迁出 `core/samples`、`core/tables`、`core/channels`；拆分 `core/conversations` 与 `core/ops/dashboard`。<br>• 5 大业务模块彻底清除 `document_chunks` 直连 SQL，改由原生 Tool + CloudEvents 运作；拆空 `compose/search_resolve.go` 与 `cmd/fdbased/` 模块硬枚举。<br>• 上线 `GET /api/v1/extensions/ui-manifest` 与前端 `ShellPluginRegistry`，剥离 Refinery 强假设并瘦身 `HubView.tsx`。 |
| **Wave 3（P2）**<br>通用总线与生态闭环 | 进程外全槽位平权、声明式 Profile/Bundle/Patch 交付与治理版 Creator Mode。 | • Reverse WS JSON-RPC 2.0 泛化为通用进程外插件总线（`plugin.*`/`tool.invoke`/`resource.resolve`/`search.query`/`event.deliver` + 兼容 `channel.*`）。<br>• 落地 `minimal`/`workspace`/`enterprise` 声明式 Profile 与租户 `Patch` 装配。<br>• 落地经 HITL 审批门控的治理版 Creator Mode（L1 Tone Block + L2 Sandboxed iframe 热挂至隔离 `ForkScope`）。 |

### 7.3 架构门禁演进（把宪法焊进 CI）

光靠文档约定无法阻止架构腐化，宪法必须配合三道自动化门禁逐步卡死：

1. **Go AST 依赖守卫升级（`server/internal/arch_boundary_test.go`）**：
   - 在现有 8 条规则（Rule 1–8）基础上，随 Wave 1–2 补齐三项盲区：(a) 禁止 `internal/ext/*` 反向依赖任何业务域 `core/*`；(b) 禁止 `internal/compose/*` 与 `internal/api/*` 跨插件静态硬编码 import；(c) 约束微核内部子包间的单向依赖白名单。
2. **新增静态 SQL 表归属 Lint（填补纯 Go AST 盲区）**：
   - 扫描 Go 源码 SQL 语句与 `migrations/*.sql`：强制校验表归属映射，**拦截非索引插件读写 `document_chunks`**、**拦截微核 `core/*` 直查插件私有表**（如 `meetings`/`workflow_runs`）、**拦截插件间跨表直查与跨边界外键**。
3. **分层 Conformance 认证（`fdbase-conformance` 四子命令）与单积木隔离 TDD 宿主（`testkernel`）**：
   - **`host`（`--profile core` / `--profile flagship`）**：`core` 模式仅校验 `healthz`/`readyz`/`metrics`/`openapi`/`brand`(Zero-FOUC)/`setup`/`auth`/`extensions` 与 `/api/v1/ext/wire/{ws,stream}` 等底板不变量，允许零业务插件、无 `pgvector` 的纯微核通过认证；`flagship` 模式在此之上校验官方旗舰插件集；
   - **`manifest`**：静态 Gold 规范校验插件清单（含 `x-secret` 脱敏、`SKILL.md` 扫描、12 标准槽位与权限声明）；
   - **`fitout`**：对外部行业精装包（`.fdbpkg` / Bundle）执行全量安全与协议验房（含不可变 `fld_*` 键、14 种 Tone IR 校验、零硬编码凭据与 `SKILL.md` 静态扫描）；
   - **`openapi`**：校验运行时/契约 `docs/openapi.json` 的路径、安全方案（`bearerAuth`/`cookieAuth`）与头号无头接口完整性；
   - **单积木 TDD 宿主（`server/internal/testkernel`）**：已提供可复用的 `NewTestKernel(t)`，按需拉起隔离临时 PG17 库（仅含 Layer 1 核心迁移，零 Layer 3 业务表、零 `pgvector`）、真实 Auth/RBAC/Space ACL、Vault、Gateway、Approvals、Cordis Container 与 `httptest.Server`，供所有 Layer 3 业务积木开展亚秒级单插件隔离 TDD。
