# FDBase 顶层系统架构总纲（三层自由度定界与积木化基座宪法）

> **文档定位**：本文件是 `fdbase` 的**全局架构第一入口（Top-Level Architectural Master Blueprint）**，用一页篇幅讲清整个系统的物种定位、自由与稳固的精确边界、全栈所有组件的归位抽屉、物理代码依赖法则，以及自底向上逐层封版的 TDD 工程方法论。
> **配套阅读**：历史拍板总账见 [DECISIONS.md](DECISIONS.md)（特别是 `#1`、`#8`、`#10`、`#11`、`#14`、`#15`、`#19`、`#21` 及 [ADR-0002](adr/ADR-0002-three-tier-freedom-and-tdd-sealing.md)、[ADR-0003](adr/ADR-0003-layer4-turnkey-fitout-standard.md)、[ADR-0004](adr/ADR-0004-open-enterprise-ontology.md)、[ADR-0005](adr/ADR-0005-four-species-extensibility-and-repo-topology.md)）；Layer 4 行业中立精装房工程体系标准见 [FITOUT_STANDARD.md](FITOUT_STANDARD.md)；插件协议与知识库减法下钻细节见 [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md)；前端交互准则见 [FRONTEND_DESIGN_PRINCIPLES.md](FRONTEND_DESIGN_PRINCIPLES.md)；实时施工任务单运行 `make board` 查看 GitHub Issues。

---

## 第 1 章：物种定位与架构第一性原理

### 1.1 FDBase 是什么？

FDBase 是面向 **FDE（Forward Deployed Engineering，前线交付工程）与企业私有化场景** 的开源企业数据本体与行动基座：

> **FDBase = Supabase 的「标准 PostgreSQL 17 极简数据哲学」 × Palantir Foundry 的「企业数据本体（Semantic/Kinetic/Dynamic）与 FDE 精装交付模型」 × AI-Native 「零信任安全治理微核」。**

用建筑工程作最直白的对位：
- **地基与承重墙（微核与标准水电插座）**：由 FDBase 核心死死夯牢。哪怕一块业务积木都不装，地基自身就能安全通水通电（多租户鉴权、空间隔离、密钥保险箱、大模型网关、高危人工审批、不可篡改审计、签名安全升级）。
- **基础毛坯 / 行业精装 / 客户软装（同构标准积木）**：在代码机制上**不搞三套异构系统**——无论是官方自带的基础功能（文件、多维表、对话）、外部 FDE 施工队在独立仓库开发的行业套件（外贸、金融、律所、制造、ERP 连接器），还是终端客户入住后自助调整的配置与微应用，**底层全都是插在同一套标准卡扣上的无特权积木（Plugins & Overlay Bundles）**。
  - **毛坯房** = 稳固底板 + 官方默认勾选的一组通用工作台积木；
  - **行业精装房** = 外部施工队**零修改、零重编译 `fdbased` 核心二进制**，在独立仓库按国家水电标准交付的行业积木包（`.fdbpkg` / Sidecar）；
  - **客户软装** = 客户入住后在顶层租户差量层（Tenant Overlay / `ForkScope`）自由增删的小积木，底层毛坯与中层精装升级时**永不覆盖客户软装**。

### 1.2 为什么必须严格控制“自由度预算”？

如果一个系统追求“数据库也能换、存储 SDK 也能换、权限核也能换、UI 框架也能换”，它的测试组合复杂度会按 $2^N$ 指数爆炸，最终死在兼容性泥潭里；反之，如果全部焊死成大单体，每接一个行业客户就要 Fork 一份源码砸墙改水电，做 10 个客户就会裂变成 10 个无法升级的烂尾分支。

因此，FDBase 采用**“外松内紧”的窄腰沙漏架构**，将全系统严格划分为**三层自由度边界**：
1. **🔴 第一层：锁死稳固层（0% 替换自由，100% 专制与 TDD 焊死）** —— 动了就会地动山摇的地基与安全承重墙；
2. **🟡 第二层：锁死协议层（代码只维护 1 套标准协议，100% 放开背后供应商与实现语言）** —— 四两拨千斤的极窄标准腰身；
3. **🟢 第三层：完全自由积木层（100% 可插拔、可裁剪、可外部独立仓并行开发）** —— 在安全围栏内无限生长的乐高生态。

---

## 第 2 章：三层自由度定界模型与全系统归位总表

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 🟢 第三层：完全自由积木层（100% Pluggable & Composable Bricks）               │
│  · 装配图纸与叠层 : Base Profile(毛坯) ← Fit-Out Bundle(精装) ← Tenant Patch │
│  · 通用工作台积木 : ext-vfs · ext-tables · ext-conversations · ext-projects  │
│                     ext-collab · ext-workflows · ext-devstudio               │
│  · 可选增强积木   : ext-gitkb · ext-meetings · ext-cloudassets · ext-refinery│
│                     ext-rag-pgvector(唯一含 pgvector) · 全平权 channel-*     │
│  · 外部行业生态   : 独立仓行业包(.fdbpkg) · Go/Py/TS 进程外积木 · Creator微应用│
│  ★ 铁律：每块积木垂直自包含(DB+逻辑+API+Tool+UI)；积木间【零互引、零跨表SQL】│
├──────────────────────────────────────────────────────────────────────────────┤
│ 🟡 第二层：锁死协议层（Protocol-Locked, Implementation-Free · 极窄标准插座） │
│  · 基础设施协议   : 标准 S3 API(默认送 RustFS，可换 OSS/COS/AWS/Ceph/local)  │
│                     网关标准推理协议(可换任意 LLM) · 标准 OIDC(可接任意 SSO) │
│  · 积木卡扣协议   : fdb:// 统一门牌 · ManifestV2(provides/requires) ·        │
│                     Resolver/Search/Tool(MCP合一)/CloudEvents/DeleteHook     │
│                     ext/wire v2(跨语言 JSON-RPC 总线) · Harness & Node 协议  │
│  · 界面与验房协议 : ui-manifest 12 槽位 + L1 Tone IR / L2 iframe + brand白标 │
│                     OpenAPI 3.1(天然支持 Headless 无头换壳) · conformance验房│
├──────────────────────────────────────────────────────────────────────────────┤
│ 🔴 第一层：锁死稳固层（The Locked Solid Core · 承重墙 · 100% TDD 焊死）      │
│  · 数据与物理基石 : 标准 PostgreSQL 17(双DSN，零pgvector强依赖) · os.Root沙箱│
│  · 安全与隔离总闸 : Auth/RBAC · Space ACL · .master.key Vault · 双UID 10001/2│
│                     netsec 防 SSRF & 出网白名单总闸                          │
│  · AI治理与运维核 : LLM Gateway(RunToken/预算/local_only) · HITL 审批总闸 ·  │
│                     不可篡改审计账本 · 双层 Ed25519 签名更新控制面            │
│  · 积木母板与主壳 : Cordis Container/Scope(LIFO回收)/Token · 动态前缀路由 ·  │
│                     官方 Tone UI 安全主壳核 · Electron 防RCE薄壳(零内嵌DB)   │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 2.1 🔴 第一层：锁死稳固层（承重墙清单 —— 严禁插件覆写或绕过）

这一层**绝不允许认识任何上层具体业务积木**；哪怕第三层是空的（0 块业务积木），第一层也能独立编译、独立启动、独立完成多租户安全治理。

| 子域 | 锁死的具体组件与代码归属 | 为什么必须专制锁死 |
| :--- | :--- | :--- |
| **数据与本地物理基石** | • **标准 PostgreSQL 17**（`platform/db` 双 DSN，`storage/preflight.go`、`schema_guard.go`；利用原生事务、`JSONB`、`tsvector`、`LISTEN/NOTIFY`、`SKIP LOCKED`）<br>• **安全目录根**：Go `os.Root` 防穿越沙箱与本地 LRU 热缓存目录 | 锁死 PG17 才能用「1 个 Go 二进制 + 1 个 PG + 1 个 S3」替代传统的微服务+MySQL+Redis+MQ+ES 重型全家桶；不做多数据库兼容，彻底杜绝抽象降级。 |
| **多租户信任与隔离总闸** | • **身份与空间围栏**：`core/auth`（Org/User/RBAC/Session/PAT/吊销广播 + `Principal.Attrs` ABAC 属性信封）+ 核心 `spaces` / `space_grants`<br>• **密钥保险箱**：`platform/crypto`（`.master.key` `0600` 信封加密、`x-secret` 代托管代注入）<br>• **进程与网络围栏**：双 UID（`10001`/`10002`）、`cap_drop: [ALL]`、`platform/netsec` 防 SSRF 与 `egressDomains` 拦截 | 守住多租户私有部署底线：任何积木拿不到明文主密钥与第三方凭据，跨不出被授权的 Space，为上层行/列动态策略提供不可伪造身份源，也无法探测宿主机内网。 |
| **AI 治理、审批与审计核** | • **模型网关核**：`core/gateway`（短期 `RunToken`、`local_only` 隐私红线、Token 计量与预算熔断）<br>• **HITL 审批总闸**：`core/approvals`（`L0–L3` 高危动作挂起裁决、CLI 退出码 `10`）<br>• **审计与升级核**：`core/ops`（不可篡改 `audit_logs`、备份恢复、GDPR）+ `platform/updater`（双层 Ed25519 验签） | 确保所有大模型消耗可记账熔断、所有高危写操作/外发动作强制经过人工确认总闸、所有系统升级防供应链投毒与防回滚写坏库。 |
| **Cordis 积木母板运行时** | • **容器引擎**：`ext/runtime` + `ext/registry`（`Container`、三级 `Scope` 与 **LIFO 逆序副作用自动回收**、泛型 `Token[T]` DI、Kahn DAG 拓扑排序、无锁 `DynamicRouter`） | 提供稳定可靠的插拔母板：积木停用或外部边车崩溃时，其挂载的路由、工具、事件监听与定时任务 100% 自动清零，绝不留僵尸状态。 |
| **客户端安全主壳** | • **Web 安全壳核**：`web/src/shell` 主框架、登录/Setup/安全页、HITL 审批确认窗、Tone UI v1.3 原语、`lib/human-error.ts`<br>• **桌面安全壳**（独立仓 [`fdbase/desktop`](https://github.com/fdbase/desktop)）：`desktop/src`（`<3k LOC` 防 RCE Electron 薄壳 + 本地 Edge 监督器，**零内嵌 PG**）<br>• **纯原生移动壳**（独立双仓 [`fdbase/ios`](https://github.com/fdbase/ios) 与 [`fdbase/android`](https://github.com/fdbase/android)）：iOS（Swift 6 + SwiftUI）与 Android（Kotlin 2 + Compose）分别独立发版，通过 `contracts/upstream-lock.json` 锁定本仓 [`docs/contracts/mobile/`](contracts/mobile/README.md) 共享 Tone UI v1.3 与 L1 Tone IR 契约 | 防止恶意或劣质插件伪造审批弹窗、劫持登录态或把企业工作台劣化成拼凑界面；保证全系统交互一致性与首帧零闪烁。 |

### 2.2 🟡 第二层：锁死协议层（标准插座清单 —— 维护 1 套协议，通吃万千实现）

| 协议插座类别 | 我们锁死的唯一协议契约（代码只写 1 套） | 客户与生态获得的 100% 替换自由 |
| :--- | :--- | :--- |
| **对象存储协议** | `platform/drivers.BlobStore`：**标准 S3 API**（基于 `aws-sdk-go-v2` + SSRF 防护）+ `LocalCAS` 本地盘兜底；**零厂商私有 SDK** | 默认编排自带 **RustFS**（Apache-2.0）开箱即用；客户不想用 RustFS 时，改环境变量即可无缝切换 **阿里云 OSS / 腾讯云 COS / AWS S3 / R2 / Ceph / MinIO** 或退回 `local` 本地盘。 |
| **模型与身份协议** | LLM Gateway 统一推理/Embedding 契约；Auth 标准 **OIDC / OAuth2** 契约 | 背后可随时切换 DeepSeek / OpenAI / Claude / Gemini / 本地 vLLM / Ollama；登录零代码对接飞书 / 企微 / 钉钉 / Okta / Keycloak。 |
| **积木标准卡扣协议** | `pkg/extsdk` SSOT：**`fdb://<space>/<provider>/<kind>/<id>[#<anchor>]` 统一门牌** + `ManifestV2`（`provides`/`requires`）+ 6 大一等契约（`ResourceResolver` / `SearchProvider` / `ToolProvider`[MCP 合一] / `CloudEvents v1.0` / `ApprovalHook` / `SpaceDeleteHook`）+ **`fdbase.ontology/v1`（Semantic/Kinetic/Dynamic 本体协议 + `ontology://`/`action://` URI）** + **`fdbase.connector/v1`（物化投影血缘与审批写回协议）** + **12 标准 `ui-manifest` 槽位 & 14 种 Tone IR 积木**（Go↔TS 共享校验向量 100% 对齐） | 官方内置积木与外部施工队积木使用完全相同的卡扣；一份 `ontology.yaml` 同时驱动 REST、Ontology-as-MCP、强类型 OSDK、Tone IR 作战台与沙箱评测；新行业对象只要实现 `fdb://` 解析器，自动获得 `@` 引用、`⌘K` 全局搜索、反链与权限保护。 |
| **跨语言进程外总线** | `ext/wire` v2：基于 **Reverse WebSocket（`/api/v1/ext/wire/ws`）** / **Unix Domain Socket（UDS）** / **全双工 Streamable HTTP（`/api/v1/ext/wire/stream`，SSE 下行 + `POST` `X-FDBase-Wire-Session` 上行）** 的 **JSON-RPC 2.0 通用插件总线**与心跳断连契约（内置 `connector.sync_batch` / `connector.writeback` / `action.execute` 原语） | 彻底解放开发语言：内置积木用 Go，外部行业连接器/ERP 写回器/Function-Backed Action 可用 **Python / TypeScript / Rust / Go** 独立仓库开发，插上即用，拔掉自动 LIFO 回滚。 |
| **Harness 与算力节点协议** | Agent 执行器监督契约（`RunToken` + Append-Only `SessionEvent` 轨迹流）+ 远端/端侧算力节点接入协议 | 自由挂载 `pi_rpc`、`codex_app_server`、`claude_byok`、`acp_stdio` 以及跨平台 Rust `edge/` 本地硬件与音频算力节点。 |
| **UI 扩展与无头消费协议** | • 壳内协议：`GET /api/v1/extensions/ui-manifest` **12 标准槽位**（`pkg/extsdk` SSOT）+ `brand.json` 白标 + **14 种 L1 Tone IR 声明式积木**（`tone.blocks/v1` + 9 种 SVG 图表 + `ontology://`/`action://` 直绑，Go↔TS 共享校验向量验证）+ **L2 Sandboxed iframe RPC**<br>• 壳外协议：**OpenAPI 3.1**（[openapi.json](openapi.json)）+ SSE + MCP + `cmd/fdbase` 纯 HTTP CLI | • 90% 定制需求在官方壳内通过白标 + 槽位裁剪 + L1 声明式积木（开源版 Workshop）零前端编译完成；<br>• 10% 想彻底换自家 ERP/App 前端壳的重度客户，直接把 FDBase 当 **Headless 无头内核**调标准 OpenAPI（官方绝不维护第二套 UI 壳）。 |
| **强制自动验房协议** | `cmd/fdbase-conformance`（仅依赖协议契约层的独立静态二进制），内置 5 条标准验房子命令：**`host --profile core`（及 `flagship`）**、**`manifest`**、**`fitout`**、**`openapi`**、**`ontology`** | 对裸底板（Core Profile）、插件清单（Manifest）、外部行业精装包（Fit-out）、无头契约（OpenAPI）与企业本体定义（`ontology.yaml`）执行机器强制验房，不过检不准交付上线。 |

### 2.3 🟢 第三层：完全自由积木层（乐高积木库与三层叠合装配）

所有第三层积木地位 100% 平权，按「共性 → 个性」分为核心数据引擎、可选增强与可选办公套件，并映射至 **`base` / `fde` / `workspace` 三档渐进 Profile**（100% 向后兼容 `minimal` / `enterprise` 别名，详见 [ADR-0004](adr/ADR-0004-open-enterprise-ontology.md)）：

1. **核心企业数据与行动引擎族（`Profile: base` · FDBase Studio 默认数据基座）**：
   - `ext-ontology`（`modules/ontology`：Semantic 对象/接口/强类型关系、OSP 行级谓词过滤与 PSP 字段掩码、Kinetic `ActionType` + HITL、Ontology-as-MCP）、`ext-connectors`（`modules/connectors`：外部数据源增量物化投影与血缘 + 审批门控写回 Outbox）、`ext-vfs`（纯文件空间、目录树与版本）、`ext-tables`（强类型结构化数据引擎）、`ext-collab`（`fdb://` 反链与强类型边表）、`ext-devstudio`（Skill / MCP / 沙箱门户）。
2. **FDE 精装与可选数据增强积木族（`Profile: fde` · 轻量开源 Foundry 交付底座）**：
   - `ext-workflows`（事件驱动自动化编排）、`ext-refinery`（PDF/Office OCR 版面解析，与 `ext-vfs` 彻底解耦）、`ext-rag-pgvector`（**全系统唯一接触 `pgvector` 与 `document_chunks` 的可选索引积木**，不装时纯标准 PG17 100% 运行）、`ext-gitkb`（Git 镜像与代码检索）、`ext-cloudassets`（云对象存储映射），以及 `.fdbpkg` 精装与 Tone IR 声明式工作台。
3. **可选官方办公套件与全渠道连接积木族（`Profile: workspace` · 战略冻结，可彻底拔除）**：
   - 官方可选办公套件：`ext-conversations`（重型 Hub Chat UI）、`ext-meetings`（录音/纪要）、`ext-projects`（里程碑管理 UI）、`ext-agentrooms`（多 Agent 编排室）、重型多维表看板/表单视图及 `desktop/` 薄壳（战略冻结，只修 Bug、不绑死基座）；
   - 全渠道连接积木（无内置特权）：Slack、Telegram、钉钉、微信 ClawBot、Discord、WhatsApp Cloud、Teams，以及同协议化的飞书、企微、邮件驱动。
4. **FDE 行业精装包与客户软装叠层（`Base ← Fit-Out Bundle ← Tenant Overlay`）**：
   - **行业精装包（外部独立仓库 `.fdbpkg`）**：FDE 施工队在不碰 `fdbase` 主仓源码的前提下，通过 Tier A 声明式套件（`ontology.yaml` + 固定 `fld_*` 多维表 + `evals/*.yaml` + Skill + Workflow + L1 Tone IR 视图）或 Tier C/D 进程外积木（强制限定在 `app_<slug>` 独立 PG Schema + 独立受限 PG Role 下）交付行业解决方案。
   - **客户软装层（Tenant Patch & 治理版 Creator Mode）**：客户入住后的开关裁剪、本体扩展字段、审批阈值微调以及 Agent 生成（经第一层 HITL 审批签发）的微应用，全部只以差量记录在顶层租户 Overlay（`ForkScope`）中。**底层毛坯热升级、中层精装包升版时，顶层客户软装自动叠合、永不被覆盖冲毁。**

### 2.4 可定制「四物种正交定界」与 `github.com/fdbase` 多仓演进拓扑（[ADR-0005](adr/ADR-0005-four-species-extensibility-and-repo-topology.md)）

为彻底杜绝“代码扩展 vs 业务数据蓝图 vs 视觉皮肤”的概念混同，全系统按**是否含可执行代码**与**安全生命周期**将所有定制能力严格切分为四个正交物种：

| 定制物种 | 是否含可执行代码 | 定制内容 | 生命周期与权限边界 |
| :--- | :---: | :--- | :--- |
| **1. 插件（Plugin）** | **是（纯代码扩展）** | 给系统新增原子能力：L3 内置积木与外部进程/容器（IM 通道、Office WOPI 预览、腾讯文档/ERP 连接器、高阶解析器） | 管理员管控安装/启停/升级/卸载；强制 Ed25519 验签、双 UID (`10002`) 或容器沙箱隔离与 Cordis LIFO 回收 |
| **2. 业务模板（Template）** | **否（零代码蓝图）** | 多维表 Schema（`fld_*`）、Workflow 拖拽流、`SKILL.md`、Prompt、Tone IR 看板（绝不含真实业务行数据） | 人人可一键导入（克隆为 Space 普通可编辑资产）与一键导出分享；需要代码插件时仅声明 `requiresPlugins` 引用，**物理不混装** |
| **3. 主题 / 白标（Theme / Brand）** | **否（纯外观配置）** | Tone UI `--tone-*` CSS Token、明暗色板、字体/圆角/密度、经 XSS 净化的 Logo/壁纸与品牌文案 | 纯 JSON 实时切换与导入导出，**严禁任意可执行 JS 注入**；分「企业白标（管理员）」与「个人皮肤（用户偏好）」 |
| **4. 无头换壳（Headless Client）** | **外部独立项目** | 彻底替换整个前端交互与界面形态 | 外部项目直接消费 L2 OpenAPI 3.1 + SSE + MCP 自行维护 |

对应地，在 `github.com/fdbase` 组织下采用 **「1 服务端底座 + 3 端侧客户端 + 生态资产仓 + 官网/网关仓」** 多仓独立演进拓扑（`ADR-0005` + `DECISIONS.md #22/#27/#34`）：
- **[`fdbase/fdbase`](https://github.com/fdbase/fdbase)（瘦身主仓）**：纯 Go 控制面 + Web OS + L2 协议与独立零依赖 SDK（`server/pkg/extsdk` / `sdk/ts` / `sdk/python`）+ 移动端共享契约真源（[`docs/contracts/mobile/`](contracts/mobile/README.md)）+ 19 块内置 L3 模块 + L4 控制面 + `fdbase-conformance` + 仅留 3 个最小协议回归基准；
- **[`fdbase/desktop`](https://github.com/fdbase/desktop)、[`fdbase/ios`](https://github.com/fdbase/ios) 与 [`fdbase/android`](https://github.com/fdbase/android)（端侧客户端独立仓）**：`desktop/` + `edge/` 合体迁入 `fdbase/desktop`（单仓跨平台覆盖 Mac/Win/Linux，承载离线推理、双轨录音、大目录同步、本机 RPA 等重型原生基建并独立发版）；纯原生移动端按平台解耦为 [`fdbase/ios`](https://github.com/fdbase/ios)（Swift 6 + SwiftUI）与 [`fdbase/android`](https://github.com/fdbase/android)（Kotlin 2 + Compose）两仓独立发版（经 `contracts/upstream-lock.json` 锚定本仓 `docs/contracts/mobile/` 契约真源）；云端插件 100% 全端通用（优先走 L1 Tone IR 声明式渲染，重型 L2 iframe 通过 `platforms` 按端降级）；
- **[`fdbase/plugins`](https://github.com/fdbase/plugins)（官方云端代码插件仓）**：7 路 IM 通道、3 款外部知识库连接器及后续 Office WOPI 预览等，子目录独立 Tag 发版（产出 2 档分架构轻量二进制 `.fdbpkg` 或 3 档 OCI 镜像）；
- **[`fdbase/templates`](https://github.com/fdbase/templates)（官方零代码模板与主题库）**：官方行业模板（外贸报价、销售 CRM、本体外贸等）与纯 JSON OKLCH 主题皮肤（私有/商业定制精装另开 `fdbase/fitout-<industry>` 私有仓）；
- **[`fdbase/registry`](https://github.com/fdbase/registry)（轻量签名源清单仓）**：零代码索引清单，CI 自动验房后产出带 Ed25519 签名的 `https://fdbase.com/registry/index.json`（+ `.sig`），对接统一管理员插件中心并支持企业内网私有源与气隙离线模式；
- **[`fdbase/site`](https://github.com/fdbase/site)（官网与 Cloudflare R2 边缘分发网关仓）**：托管 `https://fdbase.com` 品牌站（`fdbase-site`）与 `releases-worker/`（`fdbase-releases-worker`），经 Service Binding 承接 `fdbase.com/releases/*` 与 `fdbase.com/registry/*` 零遥测边缘分发。

---

## 第 3 章：物理代码分层、流量包络与跨积木通信铁律

### 3.1 下水平打地基，上垂直切积木（告别散弹式修改）

- **下半身（第一层 + 第二层）采用严格水平单向依赖**：
  `pkg/extsdk & config`（零内部依赖） ← `internal/platform`（纯技术驱动） ← `internal/ext/{runtime,manifest,registry,wire}`（纯插拔母板） ← `internal/core & storage & ext/bridge & server`（安全微核与鉴权网关壳）。由 [arch_boundary_test.go](../server/internal/arch_boundary_test.go) Go AST 静态门禁焊死。
- **上半身（第三层积木）严禁横切大饼，必须采用「垂直自包含切片（Vertical Slice）」**：
  每块积木必须在自身边界内完整收拢 **`[专属表迁移 + 领域 Service + HTTP 路由处理器 + Agent Tool + Search/Resolver + SpaceDeleteHook + 前端懒加载 Slot]`**，对外只交出唯一标准入口 `NewPlugin()`（或通过 `ext/wire` 连入）。最顶层 `cmd/fdbased` 与 `web/src/App.tsx` 只保留极薄的声明式勾选引导壳，严禁编写业务逻辑。

### 3.2 编译依赖方向 vs 运行时流量包络

- **编译依赖上**：安全微核（`core`/`server`）向下依赖容器母板（`ext/runtime`），保持容器引擎纯粹零业务耦合。
- **运行时请求流量上**：**第一层安全微核必须像城墙一样严密包裹第二层容器入口**。任何外部 HTTP 请求、MCP 调用、Wire 消息与 Agent Tool 执行，第一跳必须强制穿过第一层的鉴权中间件、Space ACL 门禁、审计记账与 HITL 审批拦截器，签发不可伪造的 `Principal + SpaceScope` 后，才交由容器分发至第三层积木。

### 3.3 第三层积木间的“零粘连 + 三条阳光通道”

积木 A 与积木 B 之间**严禁直接 Go `import`、严禁跨积木数据库外键（`REFERENCES`）、严禁跨积木直接读写对方私有表**（由 [sql_ownership_lint_test.go](../server/internal/sql_ownership_lint_test.go) 静态守卫）。跨积木业务联动**只允许走第二层的 3 条标准阳光通道**：
1. **跨积木资源引用与读取** → 存储规范 `fdb://` URI，运行时调容器 `ResolverRegistry.Resolve(ctx, uri)` 或 `SearchRegistry`（天然受 Space 权限保护）；
2. **异步状态通知与下游精炼/索引** → 上游单向发布标准 `CloudEvents`（`resource.upserted` / `resource.deleted`），下游按需订阅，缺席零报错；
3. **跨积木受控动作调用** → 调用容器 `ToolRegistry.Invoke`（天然经过 RBAC 与 HITL 审批总闸）或注入在 `pkg/extsdk` 中立定义的极薄能力 `Token[T]`。

---

## 第 4 章：刻在墙上的 5 条反目标（Anti-Goals —— 明确不做什么）

1. **坚决不拆分布式微服务，不引入图数据库或大数据巨兽**：始终坚守「单个 `CGO_ENABLED=0` 静态 Go 二进制 + 标准 PG17 + 标准 S3 对象存储」，四态（Docker Compose / `systemd`+Pigsty / K8s Helm / OEM）同源交付，支持无状态多副本 HA，绝不强塞 Redis / Kafka / Elasticsearch / Spark / Neo4j 运维包袱；外部数据源主路径采用本地 PG17 物化投影 + 受控写回，绝不以脆弱的实时 FDW 跨网 JOIN 绑架核心可用性。
2. **坚决不做多数据库兼容，也不在现阶段强推内置模块的跨 Schema 物理搬表**：锁死标准 PostgreSQL 17；官方内置积木依托 `sql_ownership_lint_test` 静态门禁实现零跨表穿透，物理独立 Schema（`app_<slug>` + 独立 PG Role）聚焦于外部精装包与 Creator Mode 应用。
3. **坚决不在官方仓维护第二套对象存储协议或第二套前端 UI 框架**：存储代码只维护标准 S3（+ `local`）；前端官方只维护一套 Tone UI v1.3 安全主壳（重度换壳需求一律走标准 OpenAPI 无头模式由外部自行维护）。
4. **坚决不在主二进制内引入动态 `.so` 加载，也绝不在卸载积木时自动 `DROP TABLE`**：杜绝 C/Go 动态库内存崩溃风险；积木停用仅按 LIFO 回收运行时挂载，客户已落库的业务数据主权神圣不可侵犯。
5. **坚决不自研重型协同办公套件，也不开放任意 JS 皮肤脚本注入**：文档解析（`ext-refinery`）与多维表 `.xlsx`/`.csv` 流转归基座本职；Office 三件套网页原样预览/编辑一律走可选 3 档 WOPI 插件 + L2 Sandboxed iframe，绝不自研飞书/腾讯文档式块级协同云文档或私有富文本格式；换肤与白标严格限定为纯声明式 CSS Token / Brand JSON。

---

## 第 5 章：自底向上逐层封版 TDD 方法论与当前归位靶心

在既有代码基线上，我们**绝不推倒重写**，而是执行 **「自底向上逐层契约封版 TDD（Bottom-Up Layer Sealing）」**——打牢一层、用自动化测试焊死一层，再往上走：

1. **第一步：TDD 焊死「第一层 + 第二层 · 裸底板」（`TestBareKernel` 标尺，已封版）**
   - 协议与驱动层（`pkg/extsdk` SSOT / `platform` / `ext/runtime` / `ext/wire` v2 含 `/api/v1/ext/wire/stream`、Reverse WS 与 UDS）：纯函数 Fuzz 测试、Go↔TS 共享校验向量（12 槽位 + 14 Tone IR 积木）、驱动契约套件（同一套测试同时验 `LocalCAS` 与 S3）、容器并发 `-race` 与断连 LIFO 零残留测试。
   - 安全微核裸核验收（**`TestBareKernel`**）：**一块第三层业务积木都不挂载**，单独启动底板，100% 跑通初始化、登录/OIDC、Space 创建与越权 403 拦截、LLM 网关 `RunToken` 代理与预算/隐私拦截、HITL 审批挂起放行、不可篡改审计落盘及 `fdbase-conformance` 四子命令（`host --profile core`、`manifest`、`fitout`、`openapi`）认证。
2. **第二步：单积木隔离沙箱 TDD 与 Layer 3 全量封版（`server/internal/testkernel` `NewTestKernel(t)`，已封版）**
   - `server/internal/testkernel` 提供仅含第一、二层底板的轻量测试宿主 **`NewTestKernel(t)`**（独立临时 PG17 库、仅核心迁移、零 Layer 3 表与零 `pgvector`、真实 Auth/RBAC/Space ACL/Vault/Gateway/Approvals/Cordis Container/`httptest.Server`）；开发或验证任意第三层积木时，**测试中只挂载当前这一块积木**，实现亚秒级 TDD 反馈并即时暴露任何隐式跨模块依赖。

### 附：三层自由度架构归位封版交付清单（全部已交付，由自动化棘轮守卫）

对照本总纲，三层架构全部归位与封版任务现已 **100% 交付收口**（详见 [DECISIONS.md](DECISIONS.md) `#10`–`#14`）：
1. ✅ **底板去业务感知（已交付）**：`internal/api/httpx` 已清除对业务模块包的直接引用，Space 删除守卫与清理钩子统一经 Cordis `Scope` 托管的 `SpaceInUseGuard` / `SpaceDeleteHook` 注册与 LIFO 回收。
2. ✅ **算力节点归位底板（已交付）**：`compute_nodes`（桌面/边缘算力节点管理与配对吊销）已从 `modules/devstudio` 沉回底板 `internal/platform/compute`。
3. ✅ **文件与精炼彻底分家（#7，已交付）**：`modules/kb` 已拆分为纯粹的 `ext-vfs`（基础文件空间）与独立的 `internal/modules/refinery`（可选 `ext-refinery` 插件，零 `pgvector` 硬依赖）。
4. ✅ **清零积木间跨表粘连（#8A，已交付）**：`agentrooms` 经 `db.ConversationRoomBridge` 协议解耦、`meetings` 跨模块物理外键已软化为 `fdb://` URI 逻辑引用、`projects` 聚合收敛至标准契约；`sql_ownership_lint_test.go` 保持零跨模块 SQL / 零跨积木 FK 豁免。
5. ✅ **启动壳瘦身、前端细粒度切片与三层 Fit-Out 叠合（#8B / #9，已交付）**：`server/cmd/fdbased` 已瘦身为 **362 LOC 声明式 CLI 薄壳**（组合根迁至 `internal/bootstrap`，无 `pgx` 编排迁至 `internal/compose/*`，由 `TestFdbasedDeclarativeShellLOCBudget` 递归 `< 2,500 LOC` 棘轮与 `arch_boundary_test.go` 禁止逆向 `import internal/bootstrap` 守卫）；前端落地 `ShellProvider` 细粒度切片 Hooks 与视图拆分；`internal/ext/overlay` 实现 RFC 7396 `Base ← Fit-Out Bundle ← Tenant Overlay` 三层叠合，`app_<slug>` 独立 PG Schema/Role 隔离与外部精装样板插件 `plugins/ext-fitout-acme` 通过 Gold 级验房认证。

### 演进至 Layer 4：行业中立精装房工程体系（Turnkey Fit-Out Platform）

在 L1（锁死稳固层）、L2（锁死协议层）、L3（自由积木层）全部封版之上，FDBase 向上延伸出 **Layer 4 精装房工程体系** 与 **Layer 5 客户软装层**（完整五层模型与规范见 [FITOUT_STANDARD.md](FITOUT_STANDARD.md) 与 [ADR-0003](adr/ADR-0003-layer4-turnkey-fitout-standard.md)）：
- **确定性 `.fdbpkg` 签名交付**：将多块 L3 积木、声明式业务资产（Spaces/Tables/Views/Workflows/Prompts/Brand）、`SKILL.md`、Tone IR、版本化 Overlay 及可选 Tier C Sidecar（隔离于 `app_<slug>` Schema）封装为经 Ed25519 签名、受 7 条归档安全红线保护的标准交付包。
- **全生命周期控制面与 L5 软装保护**：覆盖 `init → conformance Gold → pack → verify` 与 `import → plan (Dry-Run Diff) → install → upgrade → rollback → uninstall` 完整状态机，强制任何精装升级与一键回滚**永不覆盖 L5 客户软装（Tenant Overlay）**且**绝不 `DROP TABLE`**。
- **外部独立仓零 Fork 交付**：平台本身（`v0.6.0`）保持 100% 行业中立，所有垂直行业精装包（包括封版后的首个外贸行业精装样板间）均在独立 Git 仓库针对官方不可变 `fdbased` 二进制黑盒交付。
