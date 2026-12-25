# ADR-0012: 双栖开源办公引擎仓（`open-office-kit`）、双向转换器与 70/20/10 合规分流架构

- **状态**：`Accepted`
- **日期**：2026-12-25
- **决策索引**：[docs/DECISIONS.md](../DECISIONS.md) #34
- **演进关系**：重申 [ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md) §2.5 与 [ADR-0007](ADR-0007-living-enterprise-kb.md) §2.5 主仓零办公/协同引擎反目标永久不变；严格对齐 [DECISIONS.md](../DECISIONS.md) `#24`（一物一插件）、`#25`（分层开源许可与版权归属）、`#26`（Office 多插件生态与 L2 流式数据面）及 [ADR-0008](ADR-0008-pure-plugin-project-management.md)（`L2-01`–`L2-10` 通用重型应用插件底座）
- **影响范围**：`docs/` · `web/src/components/spaces/WikiEditorShell.tsx` · `github.com/fdbase/open-office-kit` · `github.com/fdbase/plugins`（`ext-office-tools`、`ext-doc`、`ext-sheet`、`ext-slides`、`ext-whiteboard`）

---

## 1. 背景与要解决的问题

完成 L1–L4 底座封版、活手册知识库（[ADR-0007](ADR-0007-living-enterprise-kb.md)）、纯外置项目管理（[ADR-0008](ADR-0008-pure-plugin-project-management.md)）与多维表 100x 升格（[ADR-0009](ADR-0009-100x-tables-official-plugin.md)）后，企业客户与开发者在文档创作、自由测算、演示汇报、协作白板及 Office/PDF 双向转换场景提出三类真实诉求，同时伴随四类极易失控的架构与法务风险：

1. **主仓宪法红线与富交互办公需求的张力**：[ADR-0005](ADR-0005-four-species-extensibility-and-repo-topology.md) 与 [ADR-0007](ADR-0007-living-enterprise-kb.md) 明文禁止向 `fdbase/fdbase` 主仓内置重型协同文档或 Office 渲染引擎；若为响应富交互文档/表格/演示/白板需求而把重型编辑器塞进主仓，将立刻破坏 0 行办公业务代码、0 新增 `public` 表与 Web 主包 `≤ 130 KiB gzip` 红线。
2. **现网主仓轻量 Wiki 编辑器存在可测性能瓶颈**：[WikiEditorShell.tsx](../../web/src/components/spaces/WikiEditorShell.tsx) 在 Visual 模式下每次击键经 `OnChangePlugin` 同步触发全量 `$convertToMarkdownString()`，同时每次 `value` 变更同步执行全量正则 `extractMarkdownHeadings()` 扫描 TOC，千行文档下造成可感知的 $O(N)$ 输入掉帧。
3. **AGPL/GPL 与 AI“读码重写”构成致命法务雷区**：市面上大量办公/转换组件（ONLYOFFICE、AppFlowy、SuperDoc、PPTist、PyMuPDF、UniOffice 等）采用 AGPLv3，HyperFormula v4+ 与 tldraw 生产版转为专有商业许可。在著作权法下，“接触源码 + 实质性相似”（含将 AGPL/GPL 源码喂给 AI 改写，如 2026 年 3 月 `chardet 7.0.0` 争议）仍构成衍生作品，在大客户尽调、SBOM 审计与融资并购中属于一票否决红线。
4. **盲目追求 100% 像素级微软三件套兼容会坠入无底洞**：强行用自研编辑器承担红头公文、电子签章与 20 年历史复杂宏财报的原样往返，不仅导致 5 条战线同时失控，还会破坏 [ADR-0007](ADR-0007-living-enterprise-kb.md) “白盒净源 + 原件 S3 CAS 只读归档”的 AI 原生治理底座。

---

## 2. 决策结论

确立 **「主仓反目标永久不变 + 纯 Apache-2.0 独立引擎仓与一物一插件双栖 + 100% 宽松许可与 Clean-Room 净室 + 70/20/10 场景分流」** 总体架构。

### 2.1 重申主仓零办公/协同引擎反目标永久不变与双栖仓库拓扑

1. **`fdbase/fdbase` 主仓反目标永久有效**：
   - 主仓继续保持 **0 行办公/协同引擎业务代码、0 张新增 `public` 业务表、Web 主包 `≤ 130 KiB gzip` 零增量、零新增 npm 依赖**；
   - 主仓内置的轻量 `Lexical ^0.54.0`（[WikiEditorShell.tsx](../../web/src/components/spaces/WikiEditorShell.tsx)）仅做**零新依赖纯性能优化**（防抖序列化与 TOC 扫描 + 切换模式/保存/失焦/卸载强同步 flush），继续专职 70% 日常纯 `.md` 活手册场景。
2. **独立纯 Apache-2.0 基础引擎仓（`github.com/fdbase/open-office-kit`）**：
   - 托管完全宿主无关、可被外部社区独立 `npm install` / `go get` 的纯 **Apache-2.0**（版权归宁波星核创智科技有限公司，对齐 `DECISIONS #25`）基础引擎与转换库 Monorepo：
     - `schemas/docir-v2` & `packages/ir`：Go + TS 共享的 `fdb.docir/v2` Schema 与自建 Golden Vectors；
     - `packages/suite-sdk`：`SuiteHostAdapter`、62 项 Tone UI `--tone-*` Token 桥接与统一锚点 Schema；
     - 四大纯宽松前端引擎包：`doc-runtime`（默认 Meta Lexical MIT，上层抽象 `EditorKernelAdapter` 保留 ProseMirror MIT 逃生舱）、`sheet`（Univer Core Apache-2.0）、`slides`（自研声明式 AI 卡片流）、`whiteboard`（Excalidraw MIT + XYFlow MIT 双模画布）；
     - `go/converter`（独立 Go Module）：纯 Go 高保真双向转换库（`excelize/v2` BSD-3、`pdfcpu` Apache-2.0、`dslipak/pdf` BSD-3 及纯 Go OOXML 母版引擎）。
3. **`github.com/fdbase/plugins` 按 `#24` 一物一插件挂载轻薄适配族（纯 Apache-2.0）**：
   - **`ext-office-tools`（就地升级）**：引入 `open-office-kit/go/converter`，升级为完整双向 `fdb.docir/v2 ↔ .docx/.xlsx/.pptx/.pdf/.md` 转换、企业母版套打、Typst 出版级 PDF/A 与确定性分诊探针 `office.inspect_fidelity`；
   - **独立拆包四件套（严禁聚合胖包撑破 `.fdbpkg ≤ 50 MiB` 红线）**：
     - **`ext-doc`**（富块文档与协同，独立 Schema `app_doc`）；
     - **`ext-sheet`**（自由测算表与 `ext-tables` 互转，独立 Schema `app_sheet`）；
     - **`ext-slides`**（AI 卡片流演示与企业母版 `.pptx` 导出）；
     - **`ext-whiteboard`**（Excalidraw 草图 + XYFlow 空间画布）；
   - 四款插件各自遵守 [EXTENSION_STANDARD.md](../EXTENSION_STANDARD.md)（`#24` 一物一插件），按需独立选装，逐包守住 **2 档分架构 `.fdbpkg ≤ 50 MiB`** 与双 UID `10002` 沙箱隔离；
   - **`ext-office-preview` & `ext-office-wopi`**：保持不变，继续承担 10% 像素级原样预览与 Collabora（MPL-2.0）WOPI 兜底。
4. **商业变现边界（对齐 `DECISIONS #25`）**：
   - 基础引擎仓与官方基础适配插件保持纯 **Apache-2.0** 零传染，最大化社区生态势能；
   - 公文/标书精密母版库、PDF/A 电子签章与盲水印、百人高可用协同集群、操作审计录像回放等企业级高阶能力以闭源商业 `.fdbpkg` 黑盒挂载，与主仓 `#25` 白标/多租户商业授权形成清晰护城河。

```mermaid
flowchart TB
    subgraph OSS["独立开源引擎仓: github.com/fdbase/open-office-kit (纯 Apache-2.0 · 宿主无关)"]
        IR["fdb.docir/v2 (Go+TS 共享 Schema & Golden Vectors)"]
        SDK["@fdbase/suite-sdk (SuiteHostAdapter · Tone Token Bridge · Anchor Schema)"]
        ENG["四大宽松引擎包 (100% MIT / Apache-2.0)<br/>doc-runtime(Lexical) · sheet(Univer Core) · slides(AI卡片流) · whiteboard(Excalidraw+XYFlow)"]
        CONV["go/converter (excelize BSD-3 · pdfcpu Apache-2.0 · 纯 Go OOXML 母版引擎)"]
    end

    subgraph PLUGINS["FDBase 官方一物一插件层: github.com/fdbase/plugins (纯 Apache-2.0 · 2档 .fdbpkg <=50MiB)"]
        P_TOOLS["ext-office-tools (就地升级)<br/>IR <-> docx/xlsx/pptx/pdf/md · inspect_fidelity"]
        P_DOC["ext-doc (app_doc) · .fdbdoc.md"]
        P_SHEET["ext-sheet (app_sheet) · .fdbsheet.json"]
        P_SLIDES["ext-slides · .fdbslides.json"]
        P_WB["ext-whiteboard · .excalidraw / .fdbboard.json"]
        P_FALLBACK["既有 10% 兜底 (不变)<br/>ext-office-preview (Gotenberg/LO) · ext-office-wopi (Collabora MPL-2.0)"]
    end

    subgraph SIDECARS["可选 3 档 OCI / 伴生边车 (进程/容器强隔离)"]
        S_TYPST["Typst CLI (Apache-2.0 · PDF/A + 共享 CJK 字体卷)"]
        S_PARSE["Kreuzberg/Xberg (MIT) · Docling (MIT) · Pandoc CLI (GPLv2+ 进程外黑盒)"]
    end

    subgraph HOST["FDBase 主仓底座: github.com/fdbase/fdbase (0行办公代码 · 0张public表 · 主包 <=130 KiB gz)"]
        L12["L1/L2 通用协议底座<br/>SandboxedSlotIframe · api_proxy (<=4MiB) · scoped-ticket / vfs-stream · mod-collab<br/>V1 唯一通用增量: collab_channel / request_collab_ticket"]
        KB["ADR-0007 活手册 (70% 场景)<br/>主仓轻量 Lexical(.md 纯性能优化) + ext-tables + S3 CAS 原件"]
        MOB["fdbase/mobile (零 WebView)<br/>纯原生 14+9 L1 Tone IR 摘要/阅读/评论"]
    end

    OSS --> PLUGINS
    PLUGINS <--> L12
    P_TOOLS -.-> SIDECARS
    L12 <--> KB
    L12 <--> MOB
```

### 2.2 100% 宽松许可白名单与 4 步 Clean-Room（净室实现）SOP

#### (1) 依赖许可分级与白名单铁律

| 合规等级 | 许可范围（SPDX） | 允许使用边界 | 代表组件 |
| :--- | :--- | :--- | :--- |
| **L1 绿灯直用（核心白名单）** | `MIT`、`Apache-2.0`、`BSD-2-Clause`、`BSD-3-Clause`、`ISC`、`0BSD` / `Unlicense` | 无条件允许引入为引擎仓与插件核心依赖、静态编译入 Go 二进制或打包进前端 Bundle | Lexical、ProseMirror、Yjs、Loro、Univer Core（严守 `@univerjs/*`，禁 Pro）、IronCalc/Formualizer、Excalidraw、XYFlow、Slidev/Marp、excelize、pdfcpu、dslipak/pdf、Typst CLI、Kreuzberg/Xberg、Docling（权重单核）、MarkItDown、docx-js、PptxGenJS |
| **L2 黄灯受控（弱传染）** | `MPL-2.0`、`LGPL-*` | `MPL-2.0` 仅限未修改依赖或独立容器服务；`LGPL` 禁静态链接进 Go 单二进制，仅限独立进程/容器 | Gotenberg (MIT) + LibreOffice/Collabora (MPL-2.0) 独立容器；BlockSuite (MPL-2.0) 仅借鉴公开架构思想 |
| **L3 橙灯物理隔离（强传染）** | `GPL-2.0/3.0`、`AGPL-3.0` | **三不铁律**：不入依赖树、不链接/同进程加载、不读源码改写；仅允许独立进程/容器通过标准协议（WOPI HTTP / CLI stdin-stdout）黑盒通信 | Pandoc CLI（GPLv2+，仅进程外子进程黑盒调用）；ONLYOFFICE（AGPLv3，仅用户自选独立容器经 WOPI 接入） |
| **L4 红灯禁入（非开源/商业墙）** | `BSL-1.1`、`SSPL-1.0`、专有商业许可 | **严禁进入开源核心依赖树与构建链** | HyperFormula（≤3.5 GPLv3 / 4.0+ 专有）、tldraw SDK License、Handsontable、Tiptap Pro、Univer Pro、`@blocknote/xl-*`（GPL-3.0/商业）、AppFlowy、SuperDoc、PPTist、PyMuPDF、UniOffice |

#### (2) AI 时代 4 步 Clean-Room（净室实现）SOP

为彻底杜绝“接触受限源码 + AI 翻译改写”导致的许可传染与版权归属争议，所有自研引擎与转换器模块强制执行 4 步双隔离闭环：

1. **Step 1 规格组（严禁接触受限源码）**：仅查阅国际标准（ECMA-376 OOXML、ISO 32000 PDF、CommonMark/GFM、W3C Selection/IME）、公开学术论文（CRDT/Fractional Indexing）与黑盒操作公开产品 UI，撰写独立《功能与协议规格书》并自建测试文档与黄金样本（严禁拷贝外部 `testdata/` 或克隆 AGPL/GPL 仓到工作区/上下文）。
2. **Step 2 净室实现组（干净上下文）**：在全新隔离仓库与干净 AI 会话中，仅以《规格书》+ L1 宽松白名单库官方文档为输入实现，并由人类主导核心架构设计、边界审查与重构，确保完整人类创造性智力投入。
3. **Step 3 血缘留痕**：在 `open-office-kit/docs/specs/` 明确记录引用的标准章节与论文索引；依赖变更注明 SPDX 标识，禁止引入来源不明的大段粘贴代码。
4. **Step 4 CI 零信任许可门禁与 SBOM**：在引擎仓与插件仓 CI 强制接入 `go-licenses` 与 `pnpm licenses` 白名单硬拦截（出现 `GPL*`/`AGPL*`/`BSL*`/`SSPL*`/`Commercial`/`UNKNOWN` 直接 Exit 1），每次发版随 `.fdbpkg` 与 OCI 镜像附带 CycloneDX SBOM；V1/商业发版前执行 SCA 源码指纹基线审计。

### 2.3 冻结 `fdb.docir/v2`、统一白盒持久化格式与 `fdb://` 锚点契约

#### (1) `fdb.docir/v2` 统一中间表示（取代 $N \times M$ 转换爆炸）

- 向下兼容现网 `refinery.CanonicalIR v1`（以 `schema: "fdb.docir/v2"` 区分）；
- 统一由五部分组成：**外层元数据信封**（来源 MIME、SHA-256、作者/语言/主题 Token）+ **三模态载荷**（`document` 块树 / `workbook` 工作簿与公式 / `deck` 语义卡片演示）+ **内容寻址 CAS 资产池**（图片/图表/嵌入资源哈希去重）+ **`passthrough` 无损透传袋**（保留无法直接编辑的 OOXML 扩展片段或样式元数据）+ **`fidelity_report` 保真度诊断报告**（由确定性探针 `office.inspect_fidelity` 生成，入站前即检出 VBA 宏、电子签章、复杂 SmartArt 与深层合并财报并给出分流建议）。

#### (2) 统一开放白盒持久化格式与 `fdb://` 锚点总线

| 模态 / 插件 | 持久化格式与扩展名 | 开放白盒与 AI/Git 友好设计 | 统一锚点 URI（100% 复用 `mod-collab`） |
| :--- | :--- | :--- | :--- |
| **富块文档 (`ext-doc`)** | **`.fdbdoc.md`**（Block-Anchored GFM + CommonMark Directives `:::columns` / `:::callout` / `:::toggle` / `:::embed` + 按需 `<!-- #blk_xxx -->`） | 运行态与 `app_doc` 为扁平 Block Map + Fractional Indexing（$O(1)$ 拖拽与稳定 `blk_id`）；冷落盘为 95% 纯 GFM Markdown，人类/Git 可读、AI 低 Token 读写与块级补丁；划词评论存 `mod-collab` 旁路表不污染正文。 | `fdb://<space>/vfs/file/<relPath>#block:<blk_id>` |
| **自由测算表 (`ext-sheet`)** | **`.fdbsheet.json`**（Univer `IWorkbookData` 开放信封） | 专注自由 A1 单元格财务建模、合并表头与 500+ 公式；与 `ext-tables` 强类型多维表通过「选区一键晋升多维表」+「`=FDB_TABLE()` 活引用」双向打通。 | `fdb://<space>/vfs/file/<relPath>#sheet:<name>!B2:D12` |
| **AI 演示 (`ext-slides`)** | **`.fdbslides.json`**（可与 Markdown `---` + Frontmatter 互转） | 摒弃易出废片的绝对坐标自由画布；基于 12–16 种语义版式原语 + Tone UI Token 自动零重叠排版，直绑 `fdb://` 图表/多维表，一键经企业母版导出 `.pptx`。 | `fdb://<space>/vfs/file/<relPath>#card:<cardId>` |
| **双模白板 (`ext-whiteboard`)** | **`.excalidraw`**（自由草图）+ **`.fdbboard.json`**（XYFlow 空间画布） | Excalidraw (MIT) 承接架构草图与 AI Mermaid 转可编辑图元；XYFlow (MIT) 承接 FDBase 文档/多维表/本体卡无限画布连线推演（零 MPL 绑定）。 | `fdb://<space>/vfs/file/<relPath>#frame:<frameId>` |

### 2.4 70 / 20 / 10 场景分流与主仓零侵入 L2 协议集成

| 占比 | 适用场景 | 承载组件 | 持久化与安全治理 |
| :---: | :--- | :--- | :--- |
| **70%** | 日常活手册、制度 SOP、结构化业务台账 | 主仓轻量 `Lexical`（纯性能优化后的 [WikiEditorShell.tsx](../../web/src/components/spaces/WikiEditorShell.tsx)）+ `ext-tables` 多维表（[ADR-0009](ADR-0009-100x-tables-official-plugin.md)） | 纯 `.md` 与 PG17 多维表双净源，全量受 [ADR-0007](ADR-0007-living-enterprise-kb.md) 提案审批与 S1–S5 物理安全铁闸保护 |
| **20%** | 进阶富块排版文档、自由测算表、AI 汇报演示、架构/推演白板、企业母版与出版级 PDF/A 出稿 | 外置 `ext-doc` / `ext-sheet` / `ext-slides` / `ext-whiteboard` + 升级版 `ext-office-tools`（纯 Go 母版注入 + Typst CLI 边车） | 白盒 `.fdbdoc.md` / `.fdb*.json` 经 `scoped-ticket` + `vfs-stream`（`If-Match` / `X-Expected-SHA256`）落盘，确定性投影回流 `ext-refinery` 与知识园丁 |
| **10%** | 像素级原样红头公文、电子签章件、复杂宏/透视财报 | 确定性探针 `office.inspect_fidelity` 自动分流至既有 `ext-office-preview`（Gotenberg/LO）或 `ext-office-wopi`（Collabora MPL-2.0） | 二进制原件永沉 S3 CAS 只读归档，不强洗入脏多维表，不强求自研编辑器 100% 像素复刻 |

**L2 集成与协同渐进演进**：
- **MVP（Mode A · 主仓 0 改动）**：100% 复用既有 [PLUGIN_ARCHITECTURE.md](../PLUGIN_ARCHITECTURE.md) 与 `DECISIONS #26`/`#29` 的 `space.previewTab`、`SandboxedSlotIframe`（`sandbox="allow-scripts allow-forms"`，零 `allow-same-origin`）、`MessageChannel` `api_proxy`（`≤ 4 MiB`）、`scoped-ticket`/`vfs-stream`/`preview-stream`、`get_theme_state`、`open_resource_drawer`、`mod-collab`、`event.publish`/`approval.create` 与移动端 L1 Tone IR 零 WebView 降级；协同采用快照读写 + 乐观锁 + 轻量在线 Presence + 块级三方合并。
- **V1（Mode B · 唯一 L2 通用增量）**：在不放宽 iframe `opaque origin` 沙箱的前提下，仅在主仓 L2 新增行业中立原语 **`collab_channel` / `request_collab_ticket`**，由宿主鉴权后透传实时协同二进制帧；`ext-doc` Go 插件端仅实现极简 **`y-protocols` 二进制帧透明中继**（不强绑 Node.js/Hocuspocus），客户端使用 `@lexical/yjs` + `y-indexeddb`，遵循「Hot CRDT / Cold Markdown」状态机在全员离线后物化回纯 `.fdbdoc.md` 释放热态。

---

## 3. 备选方案与权衡

| 决策维度 | 备选方案 | 拒绝原因 |
| :--- | :--- | :--- |
| **法务路径** | 克隆 ONLYOFFICE / AppFlowy / SuperDoc / PPTist 源码，由人工或 AI 换语言重写 | 构成著作权法衍生作品并触发 AGPLv3 网络传染，同时陷入纯 AI 代码无法主张著作权的双输悖论，尽调一票否决；L1 纯宽松白名单已足以构建一线引擎。 |
| **仓库拓扑** | 直接在 `fdbase/fdbase` 主仓或 `fdbase/plugins` 内全量托管重型前端编辑器 Monorepo | 进主仓直接违背 `ADR-0005`/`ADR-0007` 反目标与主包预算；全量塞进轻快的 Go `fdbase/plugins` 仓会污染 CI 并丧失独立开源社区 `npm`/`go get` 传播入口。 |
| **插件分包** | 将文档、表格、演示、白板打成一个大一统聚合插件 `ext-office-suite` | 违背 `DECISIONS #24` 一物一插件，且 Univer + Excalidraw + 字体极易撑破 2 档 `.fdbpkg ≤ 50 MiB` 红线，迫使仅需单能力的客户承担冗余体积与内存。 |
| **许可策略** | 独立引擎仓采用 AGPLv3 双许可或带商业限制条款的非 OSI 许可 | 基础引擎/转换 SDK 一旦带传染或非 OSI 限制，会被企业法务与开源社区拦截，扼杀生态传播；保持纯 Apache-2.0 并靠高阶商业 `.fdbpkg` + `#25` 主仓授权变现更稳健。 |
| **兼容策略** | 试图从零自研像素级微软三件套替代品 | 陷入 30 年 OOXML/VBA 历史黑洞并拖垮团队维护带宽；70/20/10 分流 + `office.inspect_fidelity` 前置分诊是最诚实、最高 ROI 的工程解法。 |

---

## 4. 架构边界与不变量（红线）

除延续 `DECISIONS #14`/`#26`/`#28`/`#29` 既有的主仓 0 办公代码、0 新增 `public` 表、`index-*.js ≤ 130 KiB gzip`、`sandbox` 零 `allow-same-origin`、UID `10002` 与 S1–S5 安全铁闸外，立项同时焊死以下 **6 大隐性工程深坑防线**：

1. **Univer `IWorkbookData` ↔ Go `excelize` 双向桥独立专项治理**：共享公式、富文本单元格、合并样式继承、1900/1904 日期体系与条件格式 AST 差异巨大，严禁当作胶水代码低估；须作为独立专项推进，MVP 严格覆盖高频 80% 特性，复杂条件格式/透视表明确降级提示或转 WOPI。
2. **Excalidraw 离线中文字体体量红线**：单份完整 CJK 字体 8–18 MiB 会拖垮 iframe 首屏与 `.fdbpkg ≤ 50 MiB` 预算；2 档轻包仅内嵌英文字体，中文默认优先回退客户端系统字体栈（`PingFang SC`/`Microsoft YaHei`/`Noto Sans CJK`），服务端统一 CJK 渲染字体走可选 3 档共享字体卷。
3. **2 档轻包严禁塞入 `go-pdfium/wazero`**：完整 PDFium WASM 常达 15–30 MiB 且峰值消耗 200–400 MB 内存；2 档 `ext-office-tools` 仅内置 `dslipak/pdf` + `pdfcpu`，复杂/扫描 PDF 高精解析统一交由可选 3 档 **Kreuzberg/Xberg** 或 **Docling** 独立容器。
4. **Typst 无内置 CJK 字体必须显式挂载并自检**：复用既有 `ext-office-wopi` 共享字体清单与挂载机制，容器/边车启动阶段执行中文字体可用性自检并给出清晰降级诊断。
5. **V1 协同 Go 端只做 `y-protocols` 二进制帧透明中继**：严禁在服务端直接拼接或改写嵌套 `@lexical/yjs` `Y.XmlElement` 树，防止破坏在线客户端状态机；AI 向热文档写入统一通过客户端 Leader 或块级 Proposal 注入。
6. **严防五线全开失焦**：串行聚焦高 ROI 切口，先跑通转换与单人轻套件真实企业闭环，再按需投入协同与自由表，为 V2 长尾维护（CJK IME、跨浏览器选区、OOXML 变体、权限回收）预留可持续工程带宽。

---

## 5. 分阶段落地与迁移路径

1. **Phase 0（立宪、合规基线与主仓零依赖性能修复）**：
   - 落地 `DECISIONS.md` #34 与本 ADR；
   - 建立 `open-office-kit` 仓库、4 步 Clean-Room SOP、`go-licenses` + `pnpm licenses` CI 硬拦截门禁，冻结 `fdb.docir/v2` Schema 与自建黄金样本集；
   - 完成主仓 [WikiEditorShell.tsx](../../web/src/components/spaces/WikiEditorShell.tsx) 零新依赖性能优化（防抖序列化与 TOC 扫描 + 模式切换/保存/失焦/卸载同步 flush + 回归单测）。
2. **Phase 1 / MVP（高 ROI 闭环，主仓 0 改动）**：
   - 就地升级 `ext-office-tools`（`excelize/v2` + `office.inspect_fidelity` + 纯 Go `.docx`/`.pptx` 企业母版注入 + Typst CLI 出版级 PDF/A）；
   - 交付单人/乐观锁轻套件 `ext-doc`、`ext-slides`、`ext-whiteboard` 与移动端 L1 Tone IR 降级。
3. **Phase 2 / V1（实时协同与自由测算表）**：
   - 主仓 L2 新增唯一通用原语 `collab_channel` / `request_collab_ticket`，落地 `ext-doc` Go `y-protocols` 透明中继、Hot/Cold 状态机与权限吊销快速踢断；
   - 交付 `ext-sheet`（Univer Core + `excelize` 专项桥 + `ext-tables` 双向打通）；
   - 补齐飞书 `/docx/v1/.../blocks`、Notion 全块树/ZIP 迁移与 Kreuzberg/Xberg、Docling 3 档边车；`open-office-kit` 携 CycloneDX SBOM 独立公开发布。
4. **Phase 3 / V2（生态演进与商业闭环）**：
   - 发布闭源高阶商业 `.fdbpkg`（公文/标书母版库、PDF/A 签章/盲水印、百人 HA 协同集群、操作审计录像），与 `#25` 商业授权形成完整变现闭环；持续跟踪 Loro（MIT）与 IronCalc/Formualizer 生态演进。

---

## 6. 风险、验收标准与回滚/推翻条件

- **主要风险**：
  1. 间接传递依赖混入 Copyleft 或商业包 → 由 CI `go-licenses` / `pnpm licenses` 白名单与 CycloneDX SBOM 硬阻断；
  2. Univer ↔ `excelize` 公式/样式映射边角缺陷 → 黄金样本回归矩阵与 90/10 降级提示兜底；
  3. CJK IME 与跨浏览器选区长尾兼容 → 纳入独立端到端回归清单与止损门禁。
- **阶段验收门禁**：
  - Phase 0：`make check-docs` 全绿、`WikiEditorShell` 零新增依赖且主包 `index-*.js` gzip 严格 `≤ 130 KiB`、`open-office-kit` 零 Copyleft/商业依赖 CI 门禁生效；
  - Phase 1 商业止损门禁：跑通真实企业客户「入站精洗 → 创作/AI 生成 → 企业母版体面出稿」全链路后再启动 Phase 2；
  - Phase 2 质量门禁：CJK IME 跨浏览器回归全绿、Univer ↔ `excelize` 黄金样本误差受控。
- **回滚 / 推翻条件**：
  - 因全部引擎与转换能力均驻留独立仓与可插拔 `.fdbpkg`，任一插件出现严重缺陷均可零影响停用或卸载，主仓 70% 活手册（`.md`）与既有 10% `ext-office-preview` / `ext-office-wopi` 兜底链条 100% 不受波及；若后续行业生态出现更优的纯 MIT/Apache-2.0 内核（如 ProseMirror / Loro / IronCalc），通过 `EditorKernelAdapter` 与 `fdb.docir/v2` 平滑替换，无需推翻本 ADR 的双栖与合规立宪。
