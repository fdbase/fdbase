---
description: VSCode 级规范化插件体系（Manifest v3、双层依赖图、contributes、when 条件引擎、按需懒激活、标准化 Host APIs、三端统一 ToneIR v2）与动态结构化问询标杆插件（fdbase.grill）架构蓝图；改造插件底座、SDK、三端 UI 槽位或新增复合型扩展前必读。
---

# ADR-0013: VSCode 级规范化插件体系（Manifest v3）与动态问询标杆融合架构

- **状态**：Proposed（待实施；演进升级 [ADR-0002](0002-unified-workspace-and-plugin-constitution.md)、[ADR-0004](0004-composable-widget-canvas-and-home.md)、[ADR-0005](0005-unified-knowledge-workspace-and-resource-plugins.md)、[ADR-0008](0008-unified-agent-hub-and-parent-child-plugins.md) 与 [ADR-0012](0012-unified-communication-hub-and-two-char-nav.md)；关联 [DECISIONS.md #29](../DECISIONS.md)）
- **日期**：2027-01-02
- **实施手册**：[PLUGIN_PLATFORM_V3_TASKS.md](../PLUGIN_PLATFORM_V3_TASKS.md)（P0–P3b 小切片派工、PG17 顺延迁移草案与全端 DoD 验收）
- **适用范围**：`server/crates/fdbase-{ext,core,proto,platform,server}/`、`plugins/crates/fdbase-plugin-sdk/`、`packages/`、`apps/{NSH,web,ios}/`、`docs/`
- **关联文档**：[docs/README.md](../README.md)、[DECISIONS.md](../DECISIONS.md)（`#12`、`#13`、`#16`、`#17`、`#21`、`#23`、`#28`、`#29`）、[ADR-0002](0002-unified-workspace-and-plugin-constitution.md)、[ADR-0005](0005-unified-knowledge-workspace-and-resource-plugins.md)、[ADR-0008](0008-unified-agent-hub-and-parent-child-plugins.md)、[ADR-0009](0009-remote-connect-and-pluggable-transports.md)、[ADR-0012](0012-unified-communication-hub-and-two-char-nav.md)

---

## 1. 背景与现网插件系统实码痛点

FDBase 在 `ADR-0002`–`ADR-0008` 已确立清晰的窄腰架构、G0–G3 自由度分级与两层父子模型，但在引入真实跨领域复合插件（如动态结构化问询插件 `fdbase.grill`）前，对全栈实码进行系统体检暴露出 **5 项结构性断层**：

1. **行政父子与能力依赖混淆、运行时零执行**：`ManifestV2` 虽已声明 `depends_on`，但全仓仅做静态语法检查，安装/启停链路零校验；`PluginService::update_plugin_state` 仅识别 8 个内置 `CORE_PLUGINS`，传入任何 `ext.*` 直接返回 `404`。
2. **地下管网建好未合龙**：`package.rs`（`.fdbpkg` 抗路径穿越与 Ed25519 验签解包）、`registry.rs`（TUF-Lite 防回滚仓库）、`wasm_host.rs`（Wasmtime 沙箱）与 `PgIsolationMode` 均已具备独立实现，但在 `fdbase-server` 中处于零接线状态；`POST /api/v1/extensions/reload` 仅做静态扫盘统计，并非真实热重载。
3. **Server 与 SDK 契约漂移**：`plugins/crates/fdbase-plugin-sdk/src/manifest.rs` 与 `server/crates/fdbase-ext/src/manifest.rs` 为手工双份维护，已出现字段缺失（`widgets`/`depends_on`/`parent_plugin`）、枚举变体缺失（`ConnectTransport`、`HomeWidget`/`WorkspaceNode`/`EditorEmbed`）、默认分级推断不一致及 Wire RPC 双边不对称（`plugin.dev_reload` vs `widget.resolve`）。
4. **三端槽位与声明式 UI 严重“三分裂”**：后端定义 9 个 `UiSlot`；Web 仅声明 6 个且 G1 为只读扁平卡片、G2 仅跑硬编码 Demo `srcDoc`；NSH 使用另一套 6 个旧槽位名并仅本地拼装占位卡（`emit` 空操作、`requiresApproval` 未接 HITL）；而 iOS 端已跑通成熟的原生 `ToneIR`（14 种交互块 + 9 种图表 + 双向动作回传），三端完全未收口。
5. **复合插件缺少标准化宿主服务面（Host APIs）**：缺少 `host.llm`（复用宿主网关与 Prompt Prefix Cache）、`host.storage`（PG17 隔离存储与受控只读查询）、`host.secrets`（`vault_secrets` 注入）、`host.locks`（分布式租约）与 `host.public_routes`（匿名免登公网路由 + 托管限流），导致复杂插件被迫重复造轮子。

---

## 2. 顶层架构：对标 VSCode 的五大支柱体系

借鉴 VSCode Extension Host 经大规模生态验证的五根支柱，与 FDBase 既有「PG17 单库 + 窄腰安全 + 两字七域主导航」深度融合，形成 **Manifest v3 规范化插件平台**：

```mermaid
flowchart TB
    subgraph DIST["1. 分发与依赖图层（复用 package.rs + registry.rs）"]
        MKT["TUF-Lite Signed Registry / .fdbpkg / Local Dev"]
        DEP["Dependency & Pack Graph Resolver\n(parent_plugin · depends_on · optional_depends_on · extension_pack · engines)"]
    end

    subgraph CTRL["2. 静态编排内核（零代码启动 · 三端一致渲染骨架）"]
        SSOT["fdbase-ext-schema 单源 SSOT (ManifestV3)\ncontributes: commands · menus · views · workspace_nodes · editor_embeds · chat_participants · lm_tools · config · public_routes"]
        WHEN["When Clause 上下文求值引擎\n(plugin.<id>.enabled · view · node.kind · user.role · client.platform · host.public_url)"]
        ACT["Activation Events 懒激活调度器\n(onCommand · onView · onNodeKind · onChatParticipant · onPublicRoute · onEvent)"]
    end

    subgraph HOST["3. 隔离运行载体 × 标准化 Host APIs（对标 vscode.*）"]
        DRV["Drivers: skill | mcp | wasm | sidecar(Wire v2) | builtin"]
        API["Host Services Facade\nhost.llm · host.storage · host.secrets · host.locks · host.public_routes · host.assets"]
    end

    subgraph UI["4. 三端统一 UI 渲染契约（终结三分裂）"]
        G1["G1 全端统一 ToneIR v2\n(以 iOS 14原语为母本 + 增 InquiryBlocks 追问原语 → NSH / Web / iOS 同源渲染)"]
        G2["G2 隔离自由画布\n(独立 @fdbase/ui-bridge + iframe sandbox='allow-scripts' + .fdbpkg ui/ 加载)"]
    end

    MKT --> DEP --> SSOT
    SSOT --> WHEN --> UI
    SSOT --> ACT --> DRV <--> API
    API <--> UI
```

### 2.1 支柱一：清晰划界「父子隶属」vs「VSCode 式能力依赖」

彻底分离**行政收纳**与**能力依赖**两个正交维度，解决跨领域插件归属纠结：

| 字段 | 语义与适用范围 | 校验与运行期行为 |
| :--- | :--- | :--- |
| **`parent_plugin`** | **两层行政隶属（沿用 ADR-0008）**：仅用于强绑定在父容器骨架内的核心子模块（如 `core.tables` 归 `core.workspace`，`core.agent.workflows` 归 `core.agent`） | 商店分组折叠展示；严格深度 `<= 2`；父关则子级联静默并保留子原始开关 |
| **`depends_on`** | **强前置依赖（对标 VSCode `extensionDependencies`）**：独立插件运行不可或缺的前置模块（如 `fdbase.grill` 强依赖 `core.agent`） | DAG 环检与存在性校验；安装/启用时缺前置则阻断并提供**一键连带启用**；停用被依赖模块时弹窗预警并级联暂停下游 |
| **`optional_depends_on`** | **可选软增强依赖**：存在即解锁额外联动能力，不存在则静默优雅降级（如 `fdbase.grill` 软依赖 `core.workspace`/`core.tables`/`core.connect`） | 不阻塞安装与启停；驱动 `when` 引擎动态显隐关联菜单、树节点与工具 |
| **`extension_pack`** | **场景组合套装（对标 VSCode `extensionPack`）**：零代码打包多个独立插件用于行业/场景一键装机 | 安装套装批量拉起成员插件；卸载套装不强制破坏已独立使用的成员 |
| **`engines.fdbase`** | **宿主机 SemVer 兼容范围**（如 `">=1.2.0 <2.0.0"`） | 安装与升级前静态拦截不兼容版本 |

### 2.2 支柱二：统一 `contributes` 贡献点与 `when` 上下文条件引擎

将散落的顶层扩展声明收拢至标准 `contributes` 块（完全向后兼容 `fdbase.ext/v2` 字段并自动归一化），并引入零脚本、纯布尔求值的 **`when` 上下文引擎**（支持 `&&`、`||`、`!`、`==`、`!=`、`in`，禁止任意代码执行）：

- **标准贡献点**：
  - `commands`：声明命令 ID、多语标题、图标、权限角色，自动注入全端 `⌘K` 面板；
  - `menus`：按挂载点（`workspace/node/context`、`editor/slash`、`chat/composer`、`table/toolbar`）绑定命令与 `when` 表达式；
  - `workspace_nodes` / `editor_embeds`：向 `core.workspace` 注册树节点与 `fdb-embed` 卡片；
  - `chat_participants`：向「沟通（`core.agent`）」注册 `@participant` 与 `/slash` 交互专家；
  - `lm_tools`：向 Agent 工具箱注册带读写级别与 HITL 标记的原子工具；
  - `views` / `home_widgets` / `standalone_pages`：声明 Inspector、主页 Bento 小组件与按需独立视图；
  - `configuration`：JSON Schema 声明设置项，由三端宿主自动渲染统一设置面板；
  - `public_routes`：声明受控免登公网路由前缀与默认限流档位。
- **统一上下文键**：`plugin.<id>.enabled`、`view`、`node.kind`、`user.role`、`space.trust`、`client.platform`（`nsh`/`web`/`ios`）、`host.public_url_configured`。
- **主导航零污染保证**：独立插件通过 `contributes` + `when` 无感融入既有业务域，**严禁新增一级主导航项**，坚守 [ADR-0012](0012-unified-communication-hub-and-two-char-nav.md) 两字七域克制骨架。

### 2.3 支柱三：按需懒激活（`activation_events`）、单源 SSOT 与真生命周期

1. **按需懒激活**：支持显式及由 `contributes` 自动推断的激活事件（`onCommand:`、`onView:`、`onNodeKind:`、`onChatParticipant:`、`onPublicRoute:`、`onEvent:`）；除 `G3` 基础设施驱动外，**禁止声明 `*` 启动即激活**，避免 Sidecar/Wasm 空耗内存。
2. **彻底消除 Server/SDK 漂移**：新建纯数据结构与校验 crate **`server/crates/fdbase-ext-schema`**（纯 Rust 零重依赖、纯 Apache-2.0），由 `fdbase-ext` 与 `plugins/crates/fdbase-plugin-sdk` 共同依赖，并在 `tools/repo-lint.mjs` 增加契约防漂移校验。
3. **打通真实装卸与热重载闭环**：
   - 将 `package.rs` 与 `registry.rs` 正式接入 `fdbase-server`，提供 `/api/v1/extensions/{install,uninstall,reload}` 与统一 `PATCH /api/v1/plugins/{id}`（同时管理 `core.*` 与 `ext.*`，纳入依赖图与 `parent_plugin` 联合求值）；
   - 将 `POST /api/v1/extensions/reload` 升级为真正的规范清单（`fdbase-extension.json`）扫描 + Sidecar `plugin.dev_reload` 握手 + Tool/Contribution 缓存原子刷新；
   - 补齐 SDK 侧 `widget.resolve` 与通用自定义 RPC 分发能力，消除 Wire v2 双边不对称。

### 2.4 支柱四：标准化 Host APIs（对标 `vscode.*`）

向 Wire v2 / Wasm / Builtin 插件通过统一授权门面暴露 **6 组宿主服务**，令复合插件无需自建账号、数据库或模型路由：

| Host API | 核心职责 | 安全与治理红线 |
| :--- | :--- | :--- |
| **`host.llm`** | 按能力槽位（如 `low_latency` / `reasoning`）提供流式推理、原生 `thinking_delta` 透传、JSON 约束与缓存计量 | 复用宿主 PG17 Gateway；**插件永不接触用户 API Key**；用量计入 Space 账本与限额 |
| **`host.storage`** | 正式落地 `PgIsolationMode`：轻插件用 `plugin_kv`（按 `org/space/plugin` 隔离）；重插件用独立 `ext_<slug>` Schema + **作用域 CTE 遮蔽只读 SQL 执行器** | 严守 PG17 单库（零 SQLite）；单语句白名单只读校验、强制 `space_id` 遮蔽与行数/字节熔断 |
| **`host.secrets`** | 落地 `vault_secrets` 声明：宿主设置页加密录入 `SecretStore`，运行时按权限按需注入 | 密钥永不回显前端；所有读取入不可篡改审计日志 |
| **`host.locks`** | 提供基于 PG17 的带 TTL 与心跳续期的 CAS 分布式互斥锁（零 Redis） | 防止长流式生成与分析任务并发写冲突 |
| **`host.public_routes`** | 托管免登公网路径代理（如 `/p/<slug>/...`），通过资源标识映射归属 `space_id` | 四层宿主托管防线：代理可信 IP 单向 SHA-256 哈希滑窗限流、爬虫预检防空会话、Space 配额熔断、受访者端错误严格脱敏 |
| **`host.assets`** | 统一访问 `core.workspace` Page、`core.tables` 行、`MemoryHub` 条目与「沟通」消息卡片 | 读受 Space RBAC 过滤；**一切写操作必经 L1 HITL 人工审批** |

### 2.5 支柱五：全端统一 `ToneIR v2`（G1）× 真实 `.fdbpkg` G2 自由画布

1. **终结三端分裂，以 iOS `ToneIR` 为母本全端统一**：
   - 将 iOS 已落地的 `ToneIR`（14 种交互块 + 9 种图表 + 双向动作回传）升格为 **NSH / Web / iOS 三端唯一 G1 声明式协议**，废弃 Web 扁平卡片与 NSH 6 槽位占位壳；
   - 在 `ToneIR v2` 中新增通用 **AI 交互追问原语（`InquiryBlocks`）**：`ThinkingStreamBlock`（透明思考流）、`QuestionCardBlock`（单选/多选/量表/排序/简答 + 推荐标注 + 权衡说明 + 自由补充与附件）、`VisualContextBlock`（表格/代码上下文块）、`BranchNavigatorBlock`（分支切换）；
   - NSH / Web / iOS 全量接通 `action.emit`（回调插件）与 `requiresApproval`（直连 L1 HITL 审批）。
2. **补齐真实 G2 隔离自由画布**：
   - 抽离独立 `packages/ui-bridge`（`@fdbase/ui-bridge`），支持从 `.fdbpkg` `ui/` 资源包或插件多版本 HTML Artifact 安全渲染；
   - 强制 `<iframe sandbox="allow-scripts">`（**绝不附加 `allow-same-origin`**）+ 零外链 CSP + `postMessage` 无刷新主题同步；零 WebView 的 NSH / iOS 端自动按 `ToneIR` Markdown 视图降级并提供独立安全预览出口。

---

## 3. 标杆融合设计：`fdbase.grill`（动态结构化问询插件）

以 **GrillForm 的产品内核（动态追问 + 透明思考 + 结构化交互卡 + 六大探询范式 + 自主分析画布）** 作为 Manifest v3 的**首个标杆复合插件 `fdbase.grill`**，完整验证并倒逼底座闭环。

### 3.1 身份边界与渐进增强矩阵

- **插件身份**：`id: "fdbase.grill"`、`parent_plugin: null`（**独立一等插件，绝不破坏 `DECISIONS #21` 将其硬塞为第 8 个 Core Plugin**，保持独立仓库或官方外置扩展形态分发）。
- **依赖声明**：
  - `depends_on: ["core.agent"]`（强前置：提供 AI 引擎与沟通承载）；
  - `optional_depends_on: ["core.workspace", "core.tables", "core.connect"]`（软增强：按需联动知识树、多维表与公网通道）。
- **按依赖渐进增强体验**：
  - **仅开 `core.agent`**：在「沟通」通过 `/grill` 或工具条发起 **1v1 深度拷问（Solo Grill）**，由 `ToneIR v2` `InquiryBlocks` 在会话流内原生渲染透明思考流与动态提问卡；
  - **叠加 `core.workspace`**：在知识库树 `+ 新建` 与文档右键菜单自动激活「动态问询（`inquiry`）」节点与 `/inquiry` `fdb-embed` 互嵌卡片，支持读取已有 Page/会议纪要作为背景输入，并将分析结论经 HITL 写回子 Page 与 `MemoryHub`；
  - **叠加 `core.tables`**：解锁「结构化问答结果一键入表」；
  - **对外匿名收集（`/s/:slug`）**：云端/自托管 FDBase 实例直接走 `host.public_routes`；个人单机 NSH 无公网 IP 时，支持通过插件配置可选桥接外部轻量边缘采集端（如独立 GrillForm Workers）或未来 `fdbase-relay` 匿名转发，不强迫个人桌面暴露公网端口。

### 3.2 底座吸收与核心红线保留

- **被底座 100% 吸收（零重复造轮子）**：用户/OAuth 认证、系统配置、LLM 用量计量与路由、公网滑窗限流（原 GrillForm 5 张支撑表全部消融进 FDBase L1 底座）。
- **插件独有领域状态（PG17 `ext_grill` Schema）**：仅维护 `surveys`、`sessions`、`turns`（含 `parent_turn_id` / `branch_group_id` / `is_active` / `is_canonical` 分支树）及复用/挂接分析会话与多版本 Artifact。
- **不可妥协的 AI-Native 红线**：
  1. 不限题数、不设 `X/Y` 进度条与倒计时，一句话/关联文档零配置开局；
  2. 完整保留 **6 大探询范式**（`isolated` / `relay` / `mosaic` / `adversarial` / `distillation` / `diagnostic`）、跨会话 PII 硬脱敏线索注入（仅追加最新 `user` 消息以保 Prompt Prefix Cache）与 `diagnostic` 三重防剧透洗牌；
  3. 完整保留受访者免登纯匿名、Analysis Agent 7 个只读/交付工具、运行中途原子抢占 Steering 与零外链沙箱自由画布。

---

## 4. 明确非目标与架构红线（Non-Goals）

1. **绝不把 `fdbase.grill` 塞进主仓核心模块**：坚守 [DECISIONS.md #21](../DECISIONS.md) 的 7 Core Plugins 极简底座边界，主仓只演进通用插件平台能力，`fdbase.grill` 以标准独立外部插件交付。
2. **绝不破坏「两字七域」一级主导航**：所有外部插件一律经 `contributes` + `when` 注入既有容器与槽位，禁止私自膨胀主导航栏。
3. **绝不引入 SQLite / Redis / 第三方 JS 直注宿主 DOM**：所有插件存储、锁与限流均落 PG17；UI 严格锁定在 `ToneIR v2` 与隔离 `sandbox="allow-scripts"` 两档自由度。
4. **绝不跳过兼容期破坏既有 `ManifestV2` 插件**：服务端解析器对 `fdbase.ext/v2` 与 `fdbase.ext/v3` 执行无损向上兼容归一化，确保既有插件、主题包、语言包与 `core.connect` 零回归。
