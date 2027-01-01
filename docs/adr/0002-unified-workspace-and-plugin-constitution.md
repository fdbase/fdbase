---
description: L1 统一工作区心智与全插件化宪法；设计工作区节点模型、插件能力槽与自由度分级、记忆插件、UI 扩展槽位或裁决主仓插件边界前必读。
---

# ADR-0002: 统一工作区心智与全插件化宪法

- **状态**：Accepted（§6 官方主仓边界经 [DECISIONS.md #21](../DECISIONS.md) 进一步收紧：精简至 7 个 Core Plugins，主仓 `plugins/` 移除 `ext-office-refinery`/`ext-matrix-extractor`/`ext-webhook-ingest` 重型边车，仅保留 `fdbase-plugin-sdk`、通用模板/主题、脚手架与轻量示例）
- **日期**：2026-12-31
- **适用范围**：`server/crates/`、`plugins/`、`apps/{web,desktop,ios,android}/`
- **关联文档**：[DECISIONS.md](../DECISIONS.md)、[ADR-0001](0001-desktop-agent-harness-and-plugin-convergence.md)、[ROADMAP.md](../../ROADMAP.md)、[AGENTS.md](../../AGENTS.md)

## 1. 第一性原理：不变 vs 变化、固定 vs 自由、稳定 vs 扩展（窄腰架构）

平台级产品走向臃肿与维护失控，根源在于把「易变的业务形态」写死在内核，同时把「必须守牢的安全与数据底线」放任给外围自由发挥。FDBase 采用**窄腰（Hourglass）架构**，以一条铁律切分底座与插件的权责边界：

> **核心铁律**：**底座管「守门、寻址、落盘、兜底」，插件管「理解、展现、记忆、行动」。**

| 维度 | 绝对固定（L0/L1 宪法，严禁旁路） | 无限自由（L2/L3 插件，按需演进与替换） |
| :--- | :--- | :--- |
| **安全与治理** | Auth / RBAC / Space 隔离 / Vault 密钥 / HITL 人工写审批 / 不可篡改审计 | 业务级权限模板、行业合规检查剧本、自定义审批视图 |
| **数据与寻址** | PG17 单库真源 + `object_store`（本地/S3）+ `fdb://<space>/<kind>/<id>` 门牌 + `?since=rev` 增量同步 | 文件解析与生成算法、结构化抽取管线、外部存储与外部系统桥接驱动 |
| **窄腰契约** | Wire v2 / MCP / OpenAPI 3.1 / `ManifestV2` / `MemoryProvider` / `@fdbase/ui-bridge` | 具体工具实现、Skill 剧本、多维表自定义视图与交互画布 |
| **智能与记忆** | `MemoryHub` 权限隔离、溯源门牌与用户可查可删权；内建 ReAct 兜底 | Agent 执行器选型（Pi Agent / Claude Code / Codex / ACP）、记忆落点与召回/遗忘策略 |
| **交互骨架** | Chat + 统一工作区树 + 6 大受控 UI 槽位 + Tone UI 视觉底线 | 各槽位内声明式卡片、沙箱自由画布、领域模板与主题 |

```mermaid
flowchart TB
    subgraph L23["L2 / L3 无限自由层（三大支柱 × 统一插件生态）"]
        P_DATA["支柱① 企业基础数据\nRefinery · Matrix · Table Views · Storage Drivers"]
        P_AGENT["支柱② Agent 交互\nReAct · Claude Code · Codex · Pi · ACP · Tools · SKILL.md"]
        P_MEM["支柱③ 插件化记忆\nMemory SKILL.md · Space Table/Page · 外部 MCP 记忆库"]
    end

    subgraph WAIST["L1 窄腰契约（绝对固定）"]
        CONTRACT["Wire v2 · MCP · OpenAPI 3.1 · ManifestV2 · MemoryHub · @fdbase/ui-bridge"]
        GUARD["Auth · RBAC · Space 隔离 · Vault · HITL 写审批 · 不可篡改审计"]
        STORE["PG17 单库真源 · object_store · fdb:// 门牌 · ?since=rev 增量同步"]
    end

    subgraph SHELL["主干交互骨架（外表极简）"]
        UI["Chat（对话与审批） + 统一工作区树（Page / Table / File） + 6 UI 槽位"]
    end

    P_DATA & P_AGENT & P_MEM <--> CONTRACT
    CONTRACT <--> GUARD <--> STORE
    CONTRACT <--> UI
```

### 架构选型权衡

| 方案 | 体验一致性与安全性 | 生态扩展自由度 | 长期维护成本 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 A：全功能写死内核** | 高 | 低（每加新场景或记忆算法都要改内核） | 极高（内核膨胀、难以升级） | 否决 |
| **方案 B：全开放微前端 / 直注 DOM** | 低（样式碎裂、凭据与写操作难以收口） | 高 | 高（宿主升级即破坏第三方插件） | 否决 |
| **方案 C：窄腰宪法 + 声明式/沙箱两档自由度** | 高（L1 统一守门与 Tone UI 底线） | 高（5 能力槽 × 5 载体覆盖全栈扩展） | 可控（主仓只守窄腰与通用硬核引擎） | **采纳** |

## 2. 统一用户心智模型：Notion 心智 × PG17 强表 × Obsidian 无损投影

FDBase **不单设割裂的“文件柜”或平行孤岛模块**。每个 Space 内只有**一棵统一工作区树**，全部业务与知识资产收口为 3 种一等公民节点：

| 一等公民节点 | 底层承载与结构 | 交互心智与视图能力 | Obsidian 无损投影（`core.gitkb` / 导出） |
| :--- | :--- | :--- | :--- |
| **Page（文档页）** | 纯净 Markdown 正文，自带子节点嵌套充当目录；拒绝 Notion 式私有碎片 Block | 极简长文写作、双链引用、嵌套层级组织，天然可读、可 diff、可版本化 | 直接投影为标准 `.md` 文件与同名子目录 |
| **Table（多维数据表）** | PG17 强类型字段、关联关系与行级权限 | **Row-as-Page（行即页面）** + 多视图切换（表格 / 看板 / 日历 / 画廊），以「Table + 多视图 + 零代码模板」统一承载项目管理、日程、会议纪要、CRM、业务台账 | 每行自动无损投影为 `Markdown + YAML Frontmatter`（强类型字段入 Frontmatter，行详情入 Markdown 正文） |
| **File（原生文件）** | `object_store`（本地/S3）存储原件 + PG17 元数据与索引 | 直接融入统一树或挂在 Page / 行附件内；通过**双面卡片**（原件视图 + Refinery 提炼结构化视图）变成可检索、可计算对象 | 原件按树结构导出，附带同源结构化 Markdown 提炼视图 |

这一模型兼得三方优势：**普通人**获得所见即所得的极简直觉，**企业**获得 PG17 强表、行级权限与审计治理，**重度知识工作者与本地优先用户**则通过 Obsidian 无损投影牢牢握住标准文件与 Git 数据主权。

## 3. 三层渐进披露与企业复杂场景兼容（外表极简，内部变形金刚）

个人与企业共用一套底座的核心难点，在于避免“为满足 10% 企业管理员而把 90% 普通用户的界面做成复杂控制台”。FDBase 通过**三层渐进披露**实现「外表极简，内部变形金刚」：

| 披露层级 | 面向角色 | 默认可见内容 | 收敛纪律 |
| :--- | :--- | :--- | :--- |
| **L1 日常工作层** | 普通成员 | Chat（对话 / 审批）+ 统一工作区树（Page / Table / File） | 插件能力隐形融入右键/上下文动作与 `⌘K`，严禁向主导航栏堆砌零散图标 |
| **L2 业务搭建层** | 空间管理员 / 搭建者 | 字段/公式/关联定义、多视图配置、Workflow 编排、行级权限视图、业务模板 | 按需展开进入配置态，不干扰 L1 日常阅读与对话 |
| **L3 基础设施层** | 系统管理员（仅系统设置） | S3 / OSS / MinIO 对象存储驱动与预签名直传、存量 S3 桶只读挂载、SSO、MCP/Webhook 凭据、插件沙箱配额与审计日志 | 存量 S3 桶在普通用户树中仅呈现为普通目录与 File 节点，**绝不向普通用户披露 S3 概念** |

### 复杂 Office 与多媒体兼容策略

| 业务场景 | 标准处理路径 | 架构护栏 |
| :--- | :--- | :--- |
| **存量解析与交付级生成** | 纯 Rust 零出站 `ext-office-refinery`（解析与交付级 `.docx` / `.xlsx` 生成） | 不依赖外部闭源云服务，保留结构与溯源坐标 |
| **桌面端原件精修** | 桌面端原生唤起本机 Word / Excel / WPS 编辑，保存后自动回传新版本 | 复用成熟本机编辑器，版本与审计收归 `object_store` |
| **企业网页端原件精修** | 可选 WOPI / OnlyOffice 插件按需挂载至 File 渲染/编辑器槽 | **绝不自研重型在线 Office 编辑器** |
| **超大原始报表** | 保留 File 原件与索引摘要，按需抽样或脚本分析 | 不强行全量灌入 PG17 强表，防止 Schema 与存储膨胀 |
| **录音 / 视频 / 图片** | File 节点 + Table 画廊视图 + 离线 STT 插件协同承接 | 统一归入 `fdb://` 门牌与双面卡片（原件 + 转写/摘要） |

## 4. 三大支柱 × 统一插件模型（1 套身份 × 5 大能力槽 × 5 种运行载体）

围绕项目三大支柱——**① 企业基础数据、② Agent 交互、③ 插件化记忆**——一切能力扩展（包括 Pi Agent、Claude Code、Codex、MCP Server、`SKILL.md`、记忆后端与硬核计算引擎）全部统一纳入「插件（Extension）」身份模型，共享统一插件中心、按 Org / Space 启停、权限审阅、Vault 凭据注入与审计记录。

### 5 大能力槽（Capabilities）

| 能力槽 | 核心职责 | 典型形态与治理边界 |
| :--- | :--- | :--- |
| **`data`** | 文件解析/生成、矩阵抽取、自定义视图、存储驱动 | `ext-office-refinery`、`ext-matrix-extractor`、只读 S3 挂载驱动等 |
| **`tools`** | 原子工具与外部能力调用 | 内部工具、双向 MCP 工具；任何写操作强制经过 L1 HITL 审批 |
| **`agent`** | 可插拔 Agent 执行器 | 内建 ReAct、Claude Code、Pi Agent、Codex、ACP，与 [ADR-0001](0001-desktop-agent-harness-and-plugin-convergence.md) 三层漏斗无缝衔接 |
| **`memory`** | **插件化记忆**（策略与落点解耦） | 通过 `SKILL.md` 定制提炼/遗忘策略，通过内置驱动或 **MCP 插件**自由决定记忆落到 FDBase Space Table/Page 或外部记忆库 |
| **`ui`** | 受控前端扩展槽 | 仅允许经声明式 UI JSON 或隔离沙箱画布挂载至 6 大固定 UI 槽位 |

### `MemoryHub` 窄腰契约（插件化记忆底线）

记忆机制演进极快，因此 FDBase 移除硬编码向量检索模块，将记忆彻底插件化，但底座通过 `MemoryHub` 窄腰（`ingest / recall / forget`）死守三条不可妥协的红线：

1. **Space RBAC 强隔离**：任何 `recall` 请求必须携带调用者身份与 Space 权限上下文，跨空间记忆零泄漏。
2. **`fdb://` 强制溯源**：每条召回记忆必须可回溯至源 `fdb://<space>/<kind>/<id>` 或外部来源标识，拒绝“黑盒幻觉记忆”。
3. **用户透明可查可删权**：无论记忆落盘在 Space Table/Page 还是外部 MCP 记忆库，用户均可随时查看、纠偏与执行 `forget` 遗忘。

### 5 种运行载体（Runtime Drivers）

1. **`skill`**：纯 `SKILL.md` 声明式指令与工作流剧本，零可执行代码，最低运维成本。
2. **`mcp`**：标准 MCP Server（stdio / Streamable HTTP），承接外部工具、数据源与外部记忆库。
3. **`harness`**：本地或远端 CLI / RPC Agent 执行器（`claude` / `codex` / `pi` / ACP），归一化输出至统一事件契约。
4. **`sidecar` / `wasm`**：Wire v2 独立进程或 Wasmtime 沙箱，承接零出站重计算引擎，受 CPU/内存与网络隔离约束。
5. **`builtin`**：随 `fdbased` 内置编译、按空间可开关的 Core Plugins（严守 `no-cross-mod-dep` 与 L3 SQL 所有权隔离）。

### `ManifestV2` 统一身份声明示意

无论底层采用哪种运行载体，插件均通过同一套 `ManifestV2` 向底座声明身份、能力槽、自由度分级与所需权限，由 L1 统一完成安装审阅、Space 级启停与审计关联：

```yaml
id: ext.matrix-extractor
grade: G1                         # G0 | G1 | G2 | G3
driver: sidecar                   # skill | mcp | harness | sidecar | wasm | builtin
capabilities: [data, ui]
ui_slots: [context_action, chat_artifact, inspector]
permissions:
  read: ["fdb://<space>/file/*"]
  write_via_hitl: ["fdb://<space>/table/*"]
  network: none                   # 零出站计算硬约束
```

## 5. 前端 6 大 UI 槽位与 4 级自由度/稳定性标准（G0–G3）

### 6 个固定 UI 槽位

| 槽位 | 挂载位置 | 边界与显隐规则 |
| :--- | :--- | :--- |
| **① 上下文动作 / `⌘K` 命令** | 节点菜单、选中工具条、`CommandPalette` | 受当前 Space RBAC 过滤，无感融入日常工作流 |
| **② File 渲染 / 编辑器槽** | File 节点主画布 | 按 MIME 类型接管预览、双面卡片或 WOPI 精修 |
| **③ Table 自定义视图槽** | Table 视图切换栏 | 在表格/看板/日历/画廊之外注册领域专属视图 |
| **④ Chat Artifact 交互卡片槽** | 对话消息流内联区域 | 渲染结构化摘要、Diff、审批单与局部交互 |
| **⑤ 右侧 Inspector 抽屉槽** | 工作区右侧抽屉 | 展示溯源校对、记忆命中、Worktree 状态或插件详情 |
| **⑥ 受控独立页面 / 设置页槽** | 导航次级入口 / 插件设置页 | 仅重型插件可申请，关闭插件即静默消失，不留死入口 |

### 两档前端自由度（严禁第三方 JS 直接注入宿主 React DOM）

- **声明式 UI JSON**：零前端代码，由宿主以 Tone UI 组件原生渲染，天然一致适配 Web / Desktop / iOS / Android 四端，适合绝大多数工具与业务卡片。
- **隔离沙箱画布**：`.fdbpkg` 内置 `ui/` 静态资源包；Web / Desktop 运行于严格 CSP + `sandbox="allow-scripts"` 的 `iframe`，移动端运行于安全 `WebView`，通过 `@fdbase/ui-bridge` 的 `postMessage` JSON-RPC 通信：
  - **允许注入**：当前 Tone UI 主题变量、只读 `fdb://` 节点上下文、经权限过滤的查询接口与受控导航意图；
  - **严格禁止**：访问宿主 React DOM / `localStorage` / 登录 Cookie / Vault 原始密钥；**所有写操作必经宿主 L1 RBAC 校验与 HITL 审批**。

### G0–G3 四级自由度与稳定性分级矩阵

| 级别 | 定位 | 典型载体与示例 | 审核与可见性边界 |
| :--- | :--- | :--- | :--- |
| **G0 零代码声明** | 最高稳定、零运行风险 | 业务模板、主题、`SKILL.md`、MCP 配方 | 空间级即开即用，免代码审计 |
| **G1 沙箱算力 + 声明式 UI** | 零出站计算 + 原生多端体验 | `ext-office-refinery`、`ext-matrix-extractor`、`ext-webhook-ingest`、记忆策略插件 | 仅声明式 UI + 受限沙箱算力，四端自动适配 |
| **G2 沙箱自由画布** | 高表现力交互、DOM 物理隔离 | 自定义 Table 视图、PDF 逐格溯源校对台、白板、记忆图谱 | 必须走 `iframe`/`WebView` + `@fdbase/ui-bridge` |
| **G3 基础设施驱动** | 高权限底层能力 | S3 / OSS 存储驱动、本地 CLI Harness、企业 WOPI | **仅系统管理员可见**，受组织级策略与审计硬控 |

## 6. 官方主仓插件边界与 4 步落地路线

### 官方主仓红线（拒绝维护地狱）

第三方 SaaS 平台接口变动频繁、鉴权碎片化且高度定制，若由开源主仓兜底维护，会迅速吞噬核心研发精力。因此确立官方主仓边界：

- **保留维护（零第三方厂商绑定、长期复利的通用硬核引擎）**：`ext-office-refinery`、`ext-matrix-extractor`、`ext-webhook-ingest` + `fdbase-plugin-sdk` + 内置核心底座 + 通用模板/主题。
- **退出官方主仓长期维护**：所有高度绑定第三方 SaaS 的通道与连接器（如飞书、企业微信、邮件等），不再纳入官方主仓长期维护清单，交由标准 MCP、`SKILL.md` 或用户/社区按需自建的外部插件承接。

### 明确非目标与护栏（Non-Goals）

1. **不单设平行“文件柜”模块**：一切文件归入 Space 统一树或 Page / 行附件，不制造第二套目录心智。
2. **不自研重型在线 Office 编辑器**：解析生成靠 `ext-office-refinery`，复杂精修靠本机唤起或可选 WOPI 插件。
3. **不允许第三方插件脚本直接侵入宿主 DOM**：UI 自由度严格限定在声明式 JSON 与 `@fdbase/ui-bridge` 沙箱画布两档。
4. **不将单一记忆算法写死在内核**：向量库、图谱、纯 Markdown 记忆均作为 `MemoryHub` 下的可替换插件存在。

### 4 步推进路线

1. **Step 1：宪法落盘与主仓第三方插件瘦身**——完成本 ADR 与 L0/L1/L3 文档对齐，后续按边界清理主仓内第三方 SaaS 通道插件，释放维护带宽。
2. **Step 2：数据层硬核三角打磨**——集中打磨 `ext-office-refinery`、`ext-matrix-extractor` 与 `core.tables`（Row-as-Page + 多视图 + 双面卡片 + Obsidian 无损投影）。
3. **Step 3：`MemoryHub` 窄腰与透明插件化记忆**——落地 `ingest / recall / forget` 窄腰契约，支持 `SKILL.md` 策略、Space Table/Page 落点与外部 MCP 记忆库自由接入，补齐溯源与用户可查可删界面。
4. **Step 4：`ManifestV2` 统一驱动、UI 槽位与 `agent` Harness 收编**——落地 6 大 UI 槽位与 `@fdbase/ui-bridge` 沙箱协议，将 [ADR-0001](0001-desktop-agent-harness-and-plugin-convergence.md) 中的 `agent` Harness 收编进统一插件身份体系，并跑通真实业务插件组装验证。
