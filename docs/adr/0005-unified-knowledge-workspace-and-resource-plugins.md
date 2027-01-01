---
description: 设计或实现统一知识管理容器插件 core.workspace、知识树编排 workspace_nodes、fdb-embed 文表/媒体互嵌、知识子插件槽位 workspace_node/editor_embed，或收口 Pages/Tables/Files/Calendar/Projects 边界时必读。
---

# ADR-0005: 统一知识工作区抽象（`core.workspace`）与知识类型子插件架构

- **状态**：Accepted（演进细化 [ADR-0002](0002-unified-workspace-and-plugin-constitution.md) 并与 [ADR-0004](0004-composable-widget-canvas-and-home.md) 形成对称双容器架构；经 [DECISIONS.md #21](../DECISIONS.md) 进一步收敛：`core.kb` 已并入 `core.workspace` 统一暴露，`core.projects`/`core.refinery`/`core.gitkb`/`core.collab`/`core.ontology`/`core.connectors`/`core.channels`/`core.devstudio` 已删除）
- **日期**：2027-01-01
- **适用范围**：`server/`（`fdbase-core`、`fdbase-ext`、`fdbase-mod-kb`、`fdbase-mod-tables`、`fdbase-mod-meetings`、`fdbase-mod-calendar`、`fdbase-mod-projects`）、`apps/{NSH,web,ios,android}/`、`plugins/`
- **关联文档**：[docs/README.md](../README.md)、[DECISIONS.md](../DECISIONS.md)（决策 `#11`、`#16`、`#17`）、[WORKSPACE_NOTION_POLISH_TASKS.md](../WORKSPACE_NOTION_POLISH_TASKS.md)、[ADR-0002](0002-unified-workspace-and-plugin-constitution.md)、[ADR-0003](0003-nsh-native-desktop-architecture.md)、[ADR-0004](0004-composable-widget-canvas-and-home.md)、[docs/design/visual-language.md](../design/visual-language.md)

## 1. 核心定位与三层抽象（「借 Notion 组织规范，守 FDBase 开放底座」）

> **一句话定位**：对外 100% 统一采用 **Notion 的组织规范**（统一树形混排嵌套、Row-as-Page、多视图、`/` 斜杠唤起、万物互嵌），中间由 **`core.workspace`（知识管理宿主插件）** 统一抽象所有数据资源与编排心智，底层由**独立可开关的知识子插件**按各自最合适的方式存储、渲染与提炼。

```mermaid
flowchart TB
    subgraph UX["对外心智层（100% Notion 组织规范 · 零学习成本）"]
        MIND["统一树形混排嵌套 · Row-as-Page · 多视图切换 · / 斜杠唤起 · [[ 双链 · fdb-embed 万物互嵌"]
    end

    subgraph HOST["中间抽象层：core.workspace（知识管理宿主插件）"]
        TREE["workspace_nodes 极薄树骨架（零跨模块外键）"]
        SLOTS["workspace_node（树节点槽） · editor_embed（正文嵌入槽）"]
        CHROME["统一 + 新建聚合 · 面包屑 · 全局搜索/筛选 · 双链抽屉 · RBAC 锁态 · AI/主页投射"]
    end

    subgraph PLUGINS["底层知识子插件与开放底座（各自最优存储 / 渲染 / 提炼）"]
        KB["core.kb\nMarkdown + object_store"]
        TBL["core.tables\nPG17 强表 + 5 视图"]
        MTG["core.meetings\n会议录音与转写"]
        CAL["core.calendar\n真时间引擎 + ICS"]
        PRJ["core.projects\nLinear 研发工单（按需）"]
        MEDIA["未来媒体子插件\nPhotos · Videos · Audio · Whiteboard"]
    end

    UX <--> HOST
    HOST <--> KB & TBL & MTG & CAL & PRJ & MEDIA
```

### 与 `ADR-0004` 形成的双容器对称美学

| 宿主容器插件 | 角色定位 | 核心骨架表（PG17） | 受控扩展槽位 | 关闭容器后的退化行为 |
| :--- | :--- | :--- | :--- | :--- |
| **`core.home`**（[ADR-0004](0004-composable-widget-canvas-and-home.md)） | 总控台容器（主页 Bento 桌面） | `widget_canvases` | `home_widget` | 隐藏主页导航，静默回落至 `Agent`；底层业务数据零丢失 |
| **`core.workspace`**（本 ADR） | 知识组织容器（统一知识库树与互嵌） | `workspace_nodes` | `workspace_node`、`editor_embed` | 隐藏知识库导航与子能力入口，FDBase 退化为纯粹的 AI Agent 工作台；底层业务数据零丢失 |

两者均为按空间可开关的 Core Plugin，**L1 微核保持极薄不变**。

### 「借什么」vs「刻意不做」vs「超越 Notion 的差异化王牌」

| 维度 | 具体策略与架构护栏 |
| :--- | :--- |
| **坚定借鉴（Notion 组织规范）** | ① 统一工作区树（文档/多维表/文件/媒体混排嵌套，不再割裂为平行孤岛）<br>② 低摩擦写作流（点击 `+` 一键直建、`/` 斜杠命令、选区浮栏、`[[` 双链补全）<br>③ 多维表多视图（表格/看板/日历/画廊/仪表盘）与 Row-as-Page<br>④ 文表/媒体万物互嵌（文档内直接嵌活的多维表视图、文件双面卡、日程与媒体播放器） |
| **刻意不做（避坑红线）** | ① **不做私有碎片 Block JSON 存储**：死守标准 Markdown + YAML Frontmatter + PG17 强表 + `object_store`<br>② **不做花哨排版装修**：严守 [visual-language.md](../design/visual-language.md) Tone UI 90/9/1 克制视觉底线<br>③ **不自研重型在线 Office 编辑器**：存量解析生成走 `ext-office-refinery`，精修靠本机唤起或可选 WOPI<br>④ **不造封闭黑盒公式语言**：聚合与计算依托 PG17 白名单查询、标准 SQL/表达式与 AI/Refinery 管线 |
| **超越 Notion 的王牌** | ① **原生 AI + Refinery 知识管道闭环**：File 原件 → 双面卡结构化提炼 → HITL 审批写入多维表 → 沉淀汇总 Page & `MemoryHub` 溯源 → 投射 Home Bento 桌面<br>② **PG17 真数据库 + Obsidian 无损数据主权**：企业级强类型/行级 RBAC/审计与标准 `.md` + Git 双向同步兼得<br>③ **NSH 原生性能与本地算力融合**：基于 [ADR-0003](0003-nsh-native-desktop-architecture.md) 零 WebView 原生流畅度 + 本机 `fdbase-edge` 离线解析与多 Agent Harness |

## 2. 父子插件心智 vs 扁平槽位实现（防坑铁律）

用户在插件中心看到的是清晰的**「知识管理（`core.workspace`）」分组**及其下可独立开关的子能力模块；但**底层严禁造多级递归子插件框架**，在 `ManifestV2` 与 Rust 服务端代码上始终保持**扁平独立插件**，零破坏 `no-cross-mod-dep` 与 L3 SQL 所有权隔离：

1. **新增 2 个受控 UI 槽位**（在 `fdbase-ext` 的 `UiSlot` 枚举中与既有 6 槽及 `home_widget` 并列）：
   - `workspace_node`：向统一工作区树注册可新建、可排序、可渲染的节点类型与主画布路由；
   - `editor_embed`：向文档 `/` 斜杠菜单与 Markdown 正文注册 `fdb-embed` 渲染器。
2. **扁平依赖声明**：知识子插件仅通过 `depends_on: ["core.workspace"]` 与 `ui_slots: ["workspace_node", "editor_embed"]` 声明接入关系；服务端仍各自独立持有 PG17 表，互不依赖对方 Rust crate。
3. **优雅启停与降级规则**：
   - 关闭 `core.workspace` 时，前端级联收起知识库主入口及全部子能力入口，底层所有表、文档与文件数据**零删除、零损坏**；
   - 关闭某个子插件（如 `core.tables` 或未来 `ext.videos`）时，树中对应节点静默隐藏（保留骨架记录，重新启用后自动恢复），文档内既有 `fdb-embed` 块自动降级为统一的「插件未启用 / 普通文件卡」。

### `ManifestV2` 接入声明示例（内置插件与未来扩展同构）

```yaml
# 示例 A：内置多维表格子插件（Core Plugin）
id: core.tables
driver: builtin
depends_on: ["core.workspace"]
capabilities: [data, tools, ui]
ui_slots: [workspace_node, editor_embed, home_widget, table_view]
workspace_nodes:
  - kind: table
    title: { zh-CN: "多维表格", en: "Table" }
    icon: table
    uri_prefix: "fdb://<space>/table/"
    create_command: "tables.create"
    embed_slash_command: "/table"

# 示例 B：未来多模态视频子插件（Community / Official Extension）
id: ext.videos
driver: sidecar
depends_on: ["core.workspace"]
capabilities: [data, ui]
ui_slots: [workspace_node, editor_embed]
workspace_nodes:
  - kind: video
    title: { zh-CN: "视频", en: "Video" }
    icon: video
    uri_prefix: "fdb://<space>/file/"
    mime_types: ["video/mp4", "video/quicktime", "video/webm"]
    fallback_kind: file               # 停用后自动降级为 core.kb 普通 File 节点
    embed_slash_command: "/video"
```

## 3. 统一资源编排契约（`workspace_nodes` 与 `fdb-embed` 协议）

### 3.1 极薄树骨架表 `workspace_nodes`（PG17）

`core.workspace` 仅维护一张极薄的树骨架表，**只存门牌与树形编排关系，严禁建立跨模块 SQL 外键**：

| 字段 | 类型 / 约束 | 职责说明 |
| :--- | :--- | :--- |
| `id` | `UUID PK` | 树节点唯一标识 |
| `org_id`, `space_id` | `UUID NOT NULL` | 组织与空间隔离边界（配合复合索引） |
| `parent_id` | `UUID NULL` | 父节点 ID（支持任意类型节点混排嵌套，如 Page 下挂 Table / File / Video） |
| `position` | `TEXT / FLOAT8` | 同级排序位置（Fractional Indexing，支持低冲突拖拽重排） |
| `provider_plugin` | `TEXT NOT NULL` | 提供该节点渲染与数据的插件 ID（如 `core.kb`、`core.tables`、`ext.videos`） |
| `node_kind` | `TEXT NOT NULL` | 节点类型（`page`、`table`、`file`、`meeting`、`calendar`、`video` 等） |
| `target_uri` | `TEXT NOT NULL` | 全局统一资源门牌 `fdb://<space>/<kind>/<id>`（唯一逻辑外联锚点） |
| `title_cache`, `icon` | `TEXT` | 树侧边栏高速渲染缓存（由事件流异步同步，避免打开树时 N+1 查多表） |
| `is_pinned`, `archived_at` | `BOOL`, `TIMESTAMPTZ` | 置顶收藏与软删除/回收站时间戳 |
| `created_by`, `created_at`, `updated_at` | `UUID`, `TIMESTAMPTZ` | 创建者与审计时间戳 |

### 3.2 父插件 vs 子插件职责边界

| 归属 | 明确负责 | 明确不负责 |
| :--- | :--- | :--- |
| **父插件（`core.workspace`）** | 左侧统一工作区树、顶栏面包屑、全局筛选与 `⌘K` 搜索、双链/反链抽屉、统一 RBAC 权限锁态、统一分享与撤销删除、聚合 `+ 新建` 菜单、AI 对话引用与 Home Bento 投射入口 | 不存储正文/表格行/音视频二进制内容，不耦合任何具体编辑器或播放器实现 |
| **子插件（`core.kb` / `core.tables` / `ext.*` 等）** | 各自知识载体的数据表与 `object_store` 存储、主画布编辑器/表格/播放器渲染、`/` 嵌入卡片渲染、以及专属 Refinery/AI 提炼管道 | 不各自另建平行侧边栏树，不绕过 `workspace_nodes` 造第二套目录心智 |

### 3.3 `fdb-embed` 纯 Markdown 无损嵌入协议

文档正文死守标准 Markdown，通过标准围栏块 `fdb-embed` 与 `[[WikiLinks]]` 双链实现文表、文件、日程与多模态媒体万物互嵌：

````markdown
参考核心目标文档 [[2027 Q1 产品路线图]]，实时进度与会议片段如下：

```fdb-embed
uri: fdb://space_prod/table/tbl_01j8x9
view: kanban
filter: "status != done"
```

```fdb-embed
uri: fdb://space_prod/file/fil_01j9k2
mode: player
timestamp: "00:14:32"
```
````

- **宿主分发**：阅读/编辑 Page 时，宿主按 `uri` 与对应节点的 `provider_plugin` 路由至注册了 `editor_embed` 槽位的子插件渲染活卡片（支持内联编辑或播放）；
- **权限与停用降级**：后端 L1 RBAC 判定无权时渲染统一毛玻璃权限锁态卡；对应子插件未启用时降级为「未启用 / 普通 File 原件卡」；
- **零厂商锁定**：通过 `core.gitkb` 导出至 Obsidian 或 Git 仓库时，`fdb-embed` 围栏块与 `[[WikiLinks]]` 原样保留为人类可读的标准纯文本，零数据损失。

## 4. 现有 15 个 Core Plugins 与 3 个官方 Sidecar 全量归位矩阵

### ① 直接归入 `core.workspace` 的 5 个知识载体子插件

| 插件 ID | 定位与职责 | 默认开关 | 归位与收口说明 |
| :--- | :--- | :--- | :--- |
| **`core.kb`** | 文档（Pages）+ 基础文件（Files） | **默认开** | 承载 Markdown 正文、双链与 `object_store` 原件元数据，作为所有未知媒体类型的通用 File 兜底载体 |
| **`core.tables`** | 多维表格（PG17 强表 + 5 视图） | **默认开** | 提供表格/看板/日历/画廊/仪表盘视图、Row-as-Page、字段关联与聚合查询，**统一承接通用任务与轻量项目模板** |
| **`core.meetings`** | 会议录音与音频纪要 | **默认开** | 承接会议录音、离线转写、发言人切分与纪要沉淀，天然衔接未来通用音频/媒体子插件 |
| **`core.calendar`** | 真时间引擎与统一日程聚合 | **默认开（必留）** | 承担多维表无法替代的真时间能力：起止时段 `starts_at`/`ends_at`、时区、`rrule` 重复规则、与会人与 ICS `external_uid` 双向同步；同时经 `linked_uris_json` 与只读投影聚合多维表截止日及会议日程 |
| **`core.projects`** | 研发工单 / Issue 追踪（Linear 模式） | **默认关（`defaultEnabled: false`）** | **保留既有后端表与 API 零破坏**，重定位为专业研发 Issue 追踪器：通用任务/项目统一走 `core.tables` + 预设模板，消除「任务建在多维表还是项目里」的心智分裂；仅研发空间需要 `KEY-123` 自增工单号、强 6 态状态机与 Git/Agent Worktree 联动时按需开启 |

### ② 挂在 `core.workspace` 节点上的 6 个知识增强子插件（不单占主导航）

| 插件 ID | 运行载体 | 职责与挂载方式 |
| :--- | :--- | :--- |
| **`core.refinery`** | `builtin` | File / Page 双面卡片结构化提炼，融入节点上下文动作与双面卡切换 |
| **`core.gitkb`** | `builtin` | Git / Obsidian 双向无损投影同步（Page → `.md`、Table Row → `Markdown + YAML Frontmatter`） |
| **`core.collab`** | `builtin` | 行内批注与 `@mention` 评审抽屉（个人单机版可一键关闭） |
| **`core.ontology`** | `builtin` | L2 业务搭建层：跨表实体图谱建模与受控 Kinetic 写回（经 HITL 审批） |
| **`ext-office-refinery`** | `sidecar` | 纯 Rust 零外网解析存量 Office 与生成交付级 `.docx`/`.xlsx` |
| **`ext-matrix-extractor`** | `sidecar` | 批量单据/文件并发结构化抽取 → 经 HITL 写入 `core.tables` |

### ③ 未来多模态与专业知识扩展（验证抽象普适性）

| 规划子插件 | 核心能力形态 | 底座兼容与优雅降级保证 |
| :--- | :--- | :--- |
| **照片（`ext.photos`）** | EXIF 解析、时间轴/瀑布流相册、AI 识图打标 | 底层原件统一落 `object_store`（`fdb://<space>/file/<id>`），卸载插件后自动降级为 `core.kb` 普通 File 原件卡，零数据丢失 |
| **视频（`ext.videos`）** | 原生播放、字幕时间轴、文档内时间戳嵌入（`timestamp`） | 同上，且可直接复用 `fdb-embed` 协议嵌入任意 Page |
| **音乐与音频（`ext.audio`）** | 波形播放、歌单、录音转写与片段引用 | 与 `core.meetings` 共享底层音频流与转写管线 |
| **白板 / 脑图 / PDF 批注** | 自由画布（NSH 原生扩展 / Web 沙箱画布）与逐页溯源批注 | 作为 `workspace_node` 挂入统一树，可通过 `editor_embed` 嵌回文档 |

### ④ 明确留在 `core.workspace` 之外的 7 个插件（保持域隔离）

| 所属业务域 | 插件列表 | 域隔离理由 |
| :--- | :--- | :--- |
| **AI 执行域** | `core.chat`、`core.bots` | 属于 Agent 对话、多 Bot 协作与本地 Harness 指挥域，不与静态知识树混放 |
| **自动化与集成域** | `core.workflows`、`core.connectors`、`core.channels`、`ext-webhook-ingest` | 属于事件触发、外部连接器与消息通道编排域，通过工具/事件消费知识区数据而非归属其中 |
| **开发者域** | `core.devstudio` | 面向 L2/L3 搭建者与插件开发者的调试/Schema 控制台，归入插件与设置入口 |

### 收口后的 5 大主导航域

收口全部平行入口后，全端主导航收敛为极简 5 域（外加底部设置入口）：
**`Agent` · `主页` · `知识库` · `记忆` · `插件`**（+ 底部 `设置`）。

## 5. 分阶段落地路线与明确 Non-Goals

### Phase 1：合口立心智 + NSH 编辑器/多维表手感跃迁

1. **服务端（`server/`）**：
   - 新增 `workspace_nodes` PG17 迁移、树 CRUD/移动/批量排序 API 与事件流同步；
   - 在 `fdbase-ext` 注册 `UiSlot::WorkspaceNode`、`UiSlot::EditorEmbed` 与 `depends_on` 依赖校验；
   - 将 `core.projects` 调整为 `defaultEnabled: false`，并保留后端表与既有 API 兼容。
2. **原生桌面端（`apps/NSH/` 重点体验升级）**：
   - 侧边栏将原 `Pages` / `Tables` / `Files` 三入口合并为统一「知识库」入口与统一工作区树（支持混排嵌套、拖拽排序与聚合 `+ 新建`）；
   - 基于 NSH `RichEditor` 现成能力打磨低摩擦写作流：`/` 斜杠命令菜单、`bubbleMenu` 选区浮栏、`[[` 双链自动补全、点击 `+` 秒建即写（取消新建弹窗）、顶栏面包屑、大纲点击跳转与粘贴插图；
   - `TablesView` 落地单元格直接内联编辑、Saved Views 持久化切换、Relation 关联字段与底部基础聚合行（计数/求和/均值）。

### Phase 2：文表/媒体互嵌 + AI 管道闭环 + 多端同步

1. 落地 `fdb-embed` 宿主解析分发与首批嵌入渲染器（文档内嵌多维表活视图、文件双面卡、日程聚合视图）；
2. 打通完整差异化闭环：**File 原件 → `core.refinery` 双面卡提炼 → HITL 审批写入 `core.tables` → 沉淀汇总 Page & `MemoryHub` 溯源 → 投射 `core.home` Bento 桌面**；
3. 同步 `apps/web/`、`apps/ios/`、`apps/android/` 消费同一 `workspace_nodes` 与 `fdb-embed` 契约。

### Phase 3：全媒体个人第二大脑与社区生态

1. 开放首批官方多模态与专业知识扩展子插件（`ext.photos`、`ext.videos`、`ext.audio`、白板/PDF 批注）；
2. 开放 `workspace_node` 与 `editor_embed` 社区插件 SDK 文档与模板脚手架。

### 明确非目标（Non-Goals）

1. **不做私有 Block 数据库**：拒绝将 Markdown 拆碎为不可读的私有 Block JSON 树，永远保持标准 Markdown 与 Obsidian/Git 无损导出能力。
2. **不做多级递归子插件框架**：父子层级仅存在于用户心智与插件中心分组展示，底层严守扁平 `ManifestV2` + `depends_on` + 受控 UI 槽位。
3. **不做杂志化排版装饰**：拒绝花哨封面特效、彩色徽章堆砌与自定义 CSS 注入，坚持 Tone UI 90/9/1。
4. **不强删 `core.projects` 后端表**：通过 `defaultEnabled: false` 与定位收敛消除心智分裂，严守既有数据契约零破坏。
