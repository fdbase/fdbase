---
description: 设计或实现可编排小组件画布协议、标准积木原语、主页桌面（core.home）、多维表格仪表盘视图、插件 home_widgets 声明与 Agent 拼积木工具时必读。
---

# ADR-0004: 可编排小组件画布协议、插件小组件与主页桌面（`core.home`）架构

- **状态**：Accepted（演进补充 [ADR-0002](0002-unified-workspace-and-plugin-constitution.md) 前端 UI 槽位与 [ADR-0003](0003-nsh-native-desktop-architecture.md) 原生桌面工作台）
- **日期**：2027-01-01
- **适用范围**：`server/`（`fdbase-ext`、`fdbase-mod-tables`、`fdbase-mod-home` / Agent Tools）、`apps/NSH/`、`apps/web/`、`apps/ios/`、`apps/android/`、`plugins/`
- **关联文档**：[docs/DECISIONS.md](../DECISIONS.md)（决策 `#16`）、[主页打磨任务与验收清单](../HOME_CANVAS_POLISH_TASKS.md)（`T1–T10`）、[ADR-0002](0002-unified-workspace-and-plugin-constitution.md)（统一工作区与插件宪法）、[ADR-0003](0003-nsh-native-desktop-architecture.md)（Longbridge NSH 原生桌面架构）、[docs/design/visual-language.md](../design/visual-language.md)

---

## 1. 核心定位：这是不是「主页」的功能范畴？

**先划清职责边界：底层的「积木画布协议」不属于主页独有，而是底座级共享基础设施；「主页 / 我的桌面（`core.home`）」只是它的第一宿主。**

采用严格的**两层分离（关注点分离）**：

```mermaid
flowchart TB
    subgraph Proto["底层：可编排小组件画布协议（底座共享，100% 业务无关）"]
        GRID["4 列离散 Bento 网格引擎\n1×1 · 2×1 · 1×2 · 2×2 · 4×1"]
        PRIM["标准积木原语（声明式 JSON）\n数值 · 图表 · 日历 · 列表 · 输入 · 组合容器"]
        BIND["统一数据与命令绑定\ncore.tables 聚合 · 对象查询 · 插件 Widget 数据源"]
    end

    subgraph Hosts["上层：消费同一协议的宿主场景"]
        HOME["宿主 A：主页桌面（core.home）\n跨插件/跨表总控台 · 全局 AI 输入框 · 组件库抽屉 · 多桌面页"]
        TBL["宿主 B：多维表格第 5 视图（core.tables）\n单表专属仪表盘视图（Dashboard View）"]
        EXT["宿主 C：其他受控槽位（按需复用）\nChat Artifact 卡片 · 右侧 Inspector 摘要"]
    end

    Proto --> HOME & TBL & EXT
```

### 明确的功能范畴切分

| 层级 | 归属 | 负责什么 | **不负责什么** |
| :--- | :--- | :--- | :--- |
| **画布与积木协议** | 底座共享层（Schema + 原生渲染器 + Agent 编排 Tools） | 网格排版、拖拽重排、标准积木渲染、数据源查询绑定、权限锁态、版本回滚 | 不写死任何行业/业务概念，不限定只能出现在主页 |
| **主页（`core.home`）** | 可开关 Core Plugin（Obsidian 式） | ① 顶部全局 AI 输入框（问答 + 编排桌面）<br>② 多场景桌面页切换（Space 默认模板 + 个人覆盖层）<br>③ 跨插件「添加组件」抽屉（Widget Gallery）与编辑布局态<br>④ 空白空间起步态与 Fit-Out 行业模板承载 | **不拥有任何业务数据**；关闭 `core.home` 或删除任意小组件绝不删除底层文档/表/对话数据；启动可按用户偏好选择落到 `home` 或 `agent` |
| **多维表格（`core.tables`）** | 既有 Core Plugin 扩展 | ① 暴露通用聚合查询 API，让任意表零代码投射到主页<br>② 复用同一套网格与积木提供第 5 视图「仪表盘视图」 | 不另起一套独立的图表配置协议或大屏引擎 |

---

## 2. 渲染双轨边界（零 WebView，全端原生）

演进补充 [ADR-0002](0002-unified-workspace-and-plugin-constitution.md)（桌面端已由 Electron 迁至 [ADR-0003](0003-nsh-native-desktop-architecture.md) 的 Longbridge NSH，**桌面与移动端全链路零 WebView**）：

- **主轨（95% 小组件 · G0/G1 声明式积木 JSON）**：
  - **插件定义**：数据来源 + 各尺寸（`1×1`/`2×1`/`2×2` 等）对应的标准积木组合 + 受控外观选配。
  - **宿主渲染**：Desktop（NSH）、Web（React）、iOS（SwiftUI）、Android（Compose）各自用原生 Tone UI 组件渲染。
  - **核心优势**：写一次四端通吃、Agent 可直接读写/二次拼装、天然明暗适配、视觉绝不分裂成拼盘。
- **高阶轨（5% 专属重组件 · 原生扩展）**：
  - 仅当确有标准积木无法表达的强交互形态（如实时音频波形、带连线甘特图、关系图谱）时启用。
  - Desktop 走 NSH 原生 `Extensions.activate(api)` 免重启热加载（签名校验 + 试运行回滚）；Web 走 `@fdbase/ui-bridge` 隔离画布。
  - **硬约束**：外框卡片、顶栏动作、网格尺寸与主题 Token 仍由宿主强制接管。

---

## 3. Canvas & Widget Schema 规范

### 3.1 网格与存储模型（PG17 单真源）

- **网格基准**：桌面宽屏固定 **4 列离散 Bento 网格**；支持 5 档标准尺寸：`1x1`、`2x1`、`1x2`、`2x2`、`4x1`。
- **响应式降级**：宽屏（`>= 1100px`）4 列 → 中屏 2 列（`4x1` 自动折为 `2x1`）→ 窄屏/移动端 1 列，同一份 JSON 自动重排。
- **持久化表**：新增 `widget_canvases`（PG17）：
  - 作用域区分：`scope_type`（`home` | `table_view`）、`org_id`、`space_id`、`owner_user_id`（`NULL` 表示空间/模板默认页，非空表示个人覆盖层）、`table_id`（仅 `table_view` 时有值）、`slug` / `title`（支持多桌面页切换）。
  - **多人空间继承规则**：成员首次打开空间主页时读取空间默认基线（`owner_user_id IS NULL`）；成员一旦调整布局或通过 Agent 编排，即自动写时复制（Copy-on-Write）派生个人覆盖层（`owner_user_id = current_user`），互不干扰且可一键「恢复空间默认」；空间管理员可显式发布更新空间默认模板。
  - **默认入口与导航顺序**：启用 `core.home` 时，首次启动默认落到 `home`（同时记忆用户上次停留页），关闭 `core.home` 则静默回落至 `agent`。
  - 乐观锁与可回滚：`revision` 单调递增 + `previous_layout_json`（最近快照，支持 Agent 或用户操作后一键撤销）。

### 3.2 Layout JSON 顶层结构

```json
{
  "schema_version": 1,
  "columns": 4,
  "widgets": [
    {
      "id": "w_01j...",
      "provider": "table.query",
      "widget_type": "table.aggregate",
      "size": "2x1",
      "pos": { "col": 0, "row": 0 },
      "title": "近 7 天汇总",
      "appearance": {
        "surface": "default",
        "accent": "neutral",
        "density": "comfortable"
      },
      "config": {
        "table_id": "tbl_xxx",
        "metric": { "op": "sum", "field": "amount" },
        "group_by": { "field": "created_at", "bucket": "day" }
      },
      "spec": {
        "primitive": "chart",
        "kind": "line",
        "x_key": "bucket",
        "y_key": "value"
      }
    }
  ]
}
```

### 3.3 受控外观 Token（严守 Tone UI 90/9/1）

插件或用户**只能选择以下受控枚举**，禁止注入任意色值、渐变、阴影或自定义 CSS：
- `surface`: `"default"`（标准实底纸面）| `"inverted"`（克制反色深卡，适合倒计时/关键 KPI）
- `accent`: `"neutral"`（默认 90% 灰阶）| `"brand"`（主色点缀）| `"warning"`（警示语义）
- `density`: `"comfortable"` | `"compact"`

### 3.4 统一卡片外壳（Widget Chrome）与权限态

每张卡片外框由宿主统一渲染（Apple G² 圆角 + 1px hairline 边框）：
- **顶栏**：左为单色线性图标（**严禁彩色圆角方底块**）+ 标题；右为最多 3 个静默动作：`+`（可选快速新建）、`↗`（可选进入完整页）、`...`（切换尺寸 / 配置 / 移除）。
- **权限锁态**：当后端 L1 RBAC 判定当前成员无权查看对应表或插件数据时，数据接口返回 `{ "status": "locked", "reason": "..." }`，宿主自动渲染统一毛玻璃占位 + 权限说明，不报错、不泄漏数据。
- **插件停用态**：插件在空间中被禁用时，其挂载在画布上的小组件静默隐藏（保留布局记录，重新启用后自动恢复）。

---

## 4. 标准积木原语清单（100% 业务无关）

所有积木只认**纯数据形态与通用交互**，不承载任何业务词汇，并直接映射 NSH 原生组件（`nsh/base` 与 `nsh/base/plot`）：

| 分类 | 原语 `primitive` | 输入数据形态（抽象） | NSH 原生支撑 | 规划期数 |
| :--- | :--- | :--- | :--- | :--- |
| **数值度量** | `stat` | `{ value, unit?, delta?, sparkline?[] }` | `Text(tabular-nums)` + `Line` | **MVP** |
| | `stat_grid` | `{ items: StatItem[] }`（2–4 格） | Grid + `Text` | **MVP** |
| | `countdown` | `{ target_at, mode: "down"\|"up", label }` | `Text` + 定时刷新 | **MVP** |
| | `progress` | `{ value, target, segments?[] }` | `Arc` / Bar View | **MVP** |
| **可视化图表** | `chart` | `{ kind: "bar"\|"line"\|"area"\|"donut", points: {x,y,series?}[] }` | `nsh/base/plot`（`Bar`/`Line`/`Area`/`Pie`） | **MVP** |
| | `heatmap` | `{ cells: { x, y, value }[] }` | `nsh/base/plot`（`Cell`） | Phase 2 |
| | `advanced_chart` | `{ kind: "treemap"\|"sankey"\|"radar", data }` | `nsh/base/plot`（`Treemap`/`Sankey`/`RadialLine`） | Phase 2 |
| **时间与空间** | `calendar` | `{ month?, markers: { date, tone?, href? }[], selected_items?[] }` | `nsh/base`（`Calendar`） | **MVP** |
| | `timeline` | `{ nodes: { time, title, status?, href? }[] }` | `View` + `Text` | Phase 2 |
| **集合与微交互** | `list` | `{ items: { title, subtitle?, meta?, badge?, href }[], empty? }` | `Button` + `Text` | **MVP** |
| | `checklist` | `{ items: { id, label, checked }[], allow_add, on_toggle_cmd }` | `Checkbox` + `Input` | **MVP** |
| | `mini_table` | `{ columns: string[], rows: Record<string, string>[] }` | 轻量行视图 / `DataTable` | Phase 2 |
| | `gallery` | `{ items: { thumb_url, title, href }[] }` | `Image` Grid | Phase 2 |
| **输入与触发** | `actions` | `{ buttons: { label, icon?, command, args? }[] }` | `ToneButton` | **MVP** |
| | `quick_input` | `{ placeholder, fields?, submit_command }` | `ToneInput`（含 IME 防护） | Phase 2 |
| **内容与容器** | `markdown` | `{ content, updated_at? }` | 轻量 Markdown 渲染 | **MVP** |
| | `split` | `{ ratio?: "1:1"\|"1:2", left: Spec, right: Spec }`（用于 `2x1`/`2x2`） | `flex-row` 容器 | **MVP** |
| | `tabs` | `{ tabs: { id, label, spec: Spec }[] }` | `ToneSegmented` + `<If>` | **MVP** |
| | `stack` | `{ slides: Spec[] }`（仿 iOS 智能叠放） | `nsh/base`（`Carousel`） | Phase 2 |

> 注：参考常见的「左日程列表 + 右月历」宽卡，只需用 `split(list, calendar)` 组合即可，无需为单一业务硬编码专用组件。

---

## 5. 多维表格（`core.tables`）聚合查询契约

为让任意多维表零代码成为标准积木数据源，在 `fdbase-mod-tables` 新增只读聚合端点：

### `POST /api/v1/tables/{table_id}/aggregate`

- **权限**：复核 `space` 与 `table` 读权限（L1 RBAC）；越权返回 `403`（由画布统一转渲染为 `locked` 状态）。
- **请求体**：

```json
{
  "filters": [
    { "field": "status", "op": "eq", "value": "active" },
    { "field": "updated_at", "op": "gte", "value": "2027-01-01" }
  ],
  "group_by": {
    "field": "stage",
    "time_bucket": null
  },
  "metrics": [
    { "alias": "count", "op": "count" },
    { "alias": "total_amount", "op": "sum", "field": "amount" }
  ],
  "sort": { "by": "total_amount", "dir": "desc" },
  "limit": 20
}
```

- **安全与字段校验硬规则**：
  1. `field` 必须命中当前表 `table_fields` 元数据白名单，严禁拼装任意 SQL 标识符。
  2. `sum`/`avg`/`min`/`max` 仅允许用于 `FieldType::Number`；`time_bucket`（`day`/`week`/`month`）仅允许用于 `FieldType::Date` 或系统时间戳 `created_at`/`updated_at`；`group_by` 允许 `Select`/`MultiSelect`/`Boolean`/`Text`/`Date`。
  3. 单次聚合强制上限（`limit <= 100`、查询超时保护），防止大表扫爆连接池。
- **实时联动**：画布订阅既有 `/api/v1/events/stream?since=<rev>`；当监听到的 `table_id` 发生记录增删改时，仅节流刷新绑定了该表的积木，不重刷整页。
- **表内第 5 视图**：`TablesView` 在现有「表格 / 看板 / 日历 / 画廊」旁新增「仪表盘」视图，读写 `widget_canvases(scope_type='table_view', table_id=...)`，复用完全相同的渲染器与编辑器。

---

## 6. 插件 `home_widgets` 声明契约（ManifestV2 演进）

1. **新增第 7 个受控 UI 槽位**：在 `server/crates/fdbase-ext/src/manifest_constitution.rs` 的 `UiSlot` 枚举新增 `HomeWidget`（`"home_widget"`），与既有 6 槽并列。
2. **Manifest 声明示例**（Core Plugins 与外部插件通用）：

```yaml
ui_slots: [home_widget]
widgets:
  - id: recent_conversations
    title: { zh-CN: "最近对话", en: "Recent Chats" }
    description: { zh-CN: "查看并快速继续近期 AI 对话", en: "Resume recent AI threads" }
    render_mode: declarative          # declarative (G0/G1) | native_extension (NSH Extensions)
    supported_sizes: ["1x1", "2x1", "2x2"]
    default_size: "1x1"
    quick_actions:
      create_command: "agent.new_thread"
      open_route: "agent"
    config_schema:
      limit: { type: integer, default: 5, min: 3, max: 12 }
    data_endpoint: "widget.recent_conversations"
```

3. **统一批拉接口**：客户端打开主页时调用 `POST /api/v1/canvases/{canvas_id}/resolve`，服务端并发路由各小组件的数据源（内置表查询、Core Plugin 查询、Sidecar Wire v2 只读调用），按单卡隔离错误返回 `{ widget_id, status: "ok" | "locked" | "unavailable" | "error", spec_payload }`——**单张卡失败绝不拖垮整张画布**。

---

## 7. 内置 Agent 拼积木 Tools 与安全护栏

新增 3 个受控内置 Agent Tools，供顶部 AI 输入框或对话工作台编排任意画布（主页或表内仪表盘）：

| Tool 名称 | 权限等级 | 职责 |
| :--- | :--- | :--- |
| `canvas.list_sources` | `read_only` | 列出当前空间已启用的插件小组件清单（含支持尺寸与配置 Schema）及所有 `core.tables` 表与字段结构 |
| `canvas.get_layout` | `read_only` | 读取指定画布（默认当前空间主页）的现有 `Layout JSON` 与 `revision` |
| `canvas.apply_layout` | `write`（可逆 + 自动版本快照） | 提交新增/修改/重排后的 `Layout JSON`；服务端强制执行 JSON Schema、尺寸边界与数据源白名单校验，自动写入 `previous_layout_json` 并返回撤销令牌 |

**交互防呆**：Agent 修改主页属于可逆 UI 编排（不删业务数据），按 Tone UI「容错可逆」原则直接应用并在 Toast 提供**「撤销」按钮**（一键恢复 `previous_layout_json`）；若涉及创建新表或写入表记录，则仍走既有 HITL 审批门禁。

---

## 8. NSH 原生桌面网格交互与 Tone UI 规范

1. **主页（`HomeView`）首屏结构**：
   - **顶区**：轻量空间/问候行 + **全局 AI 输入框**（回车按意图分流：常规提问/派活带着内容切入 `Agent` 或就地执行；桌面编排指令直接触发 Agent 拼积木；强制挂载中文 IME `onCompositionChange` 防误提交）。
   - **控制条**：左侧多桌面页切换（单页时不显多余 Tab，渐进披露），右侧仅 2 个克制按钮：**编辑布局**、**+ 添加组件**。
   - **主区**：4 列 Bento 小组件网格（空空间首次打开展示极简起步引导：「让 AI 帮我搭桌面」/「套用默认工作台」/「手动添加组件」）。
2. **iOS 风格拖拽重排（编辑态）**：
   - **日常态**：禁用拖拽，确保卡片内点击、勾选、切换 Tab 零误触。
   - **编辑态**（点击「编辑布局」或长按卡片 400ms 进入）：
     - 使用 NSH 原生 `PanResponder` 捕获拖拽，`LayoutAnimation`（`<= 200ms`，尊重系统 Reduce Motion）驱动周边卡片磁吸避让与补位；
     - 被拖卡片微浮起（`shadow-tone-m`）+ 目标位置显示虚线落点槽，**不做持续高频抖动动画**；
     - 卡片右上角露出快捷尺寸切换（仅展示该组件 `supported_sizes` 允许的档位）与移除按钮；键盘无障碍支持方向键调序。
3. **「+ 添加组件」抽屉（Widget Gallery）**：
   - 右侧 `ToneSheet` 滑出，按「通用积木 / 多维表格 / 各已启用插件」分组；
   - 点击条目即可预览其 `1×1` / `2×1` / `2×2` 形态并一键加入网格。

---

## 9. 分期落地路线与非目标

### 分期实施计划

- **Phase 1（MVP 闭环）**：
  1. `server/`：PG17 迁移 `widget_canvases` + Canvas CRUD/Resolve API + `POST /api/v1/tables/{id}/aggregate` + `UiSlot::HomeWidget` + 3 个 Agent 拼积木 Tools。
  2. `apps/NSH/`：重构 `HomeView` 为「顶部 AI 输入框 + 4 列拖拽 Bento 网格 + 首批 10 个 MVP 原语 + Widget Gallery 抽屉」，并内置首批 Core Plugin 小组件（最近文档、最近对话、多维表统计/列表、倒计时、快捷备忘清单、本地 Agent/待审批状态）。
- **Phase 2（生态与多端扩展）**：
  1. `core.tables` 接入同一网格引擎，上线第 5 视图「仪表盘视图」。
  2. 补齐 `heatmap`、`treemap`/`sankey`/`radar`、`quick_input`、`stack`（智能叠放）与外部插件热注册。
  3. 同步落地 `apps/web/`、`apps/ios/`、`apps/android/` 同一协议的原生渲染器，并在 Fit-Out 行业模板中支持预置默认桌面。

### 明确非目标（Non-Goals）

1. **不做自由像素坐标拖拽或重型 BI 设计器**：坚持 4 列离散网格与 5 档尺寸，避免响应式崩坏与排版垃圾。
2. **不允许插件直接注入任意 CSS/HTML/JS 到主页 DOM**：一切第三方外观收敛在受控 Token 与原生双轨内。
3. **不把业务数据存进画布 JSON**：画布只存轻量视图配置与静态便签，业务真源始终留在 PG17 对应表与模块中。
