---
description: ADR-0004 可编排 Bento 主页与小组件画布的真机走查优化任务清单与验收标准（T1–T10）；执行主页打磨、修复毛刺或验收交付前必读。
---

# FDBase 主页与小组件画布精细打磨任务书（`docs/HOME_CANVAS_POLISH_TASKS.md` · L2）

> **关联架构**：[ADR-0004 可编排小组件画布协议与主页桌面](adr/0004-composable-widget-canvas-and-home.md) · **视觉规范**：[docs/design/visual-language.md](design/visual-language.md) · **桌面宪法**：[apps/NSH/AGENTS.md](../apps/NSH/AGENTS.md)
> **来源**：基于 `/Applications/FDBase.app`（`0718f5e`）真机实测截屏与源码逐项走查沉淀。每条任务均标注独立 `owned_paths` 与硬性验收标准，可直接按波次派发并行实现。

---

## 任务总览矩阵

| 任务 | 优先级 | 主题 | 涉及路径（`owned_paths`） | 状态 |
| :--- | :---: | :--- | :--- | :---: |
| **T1** | **P0** | 修复原生统计图表（`ChartPrimitive`）空白不绘柱子与轴/值标签缺失 | `apps/NSH/src/views/home/WidgetPrimitives.tsx`、`primitives/ChartPrimitive.tsx` | 已完成 |
| **T2** | **P0** | 重构小组件紧凑月历（`CalendarPrimitive` + `split` 日程宽卡）消除错位裁切 | `apps/NSH/src/views/home/primitives/CalendarPrimitive.tsx`、`server/.../plugin_resolvers.rs` | 已完成 |
| **T3** | **P0** | 修复窄卡分段控件（`TabsPrimitive`）中文折行与纵向空间挤压 | `apps/NSH/src/views/home/WidgetPrimitives.tsx`、`apps/NSH/src/ui/ToneSegmented.tsx` | 已完成 |
| **T4** | **P1** | 人话化定时任务 Cron、事件名与状态徽章（消灭原始英文/机器码） | `apps/NSH/src/views/home/formatters.ts`、`canvasWireAdapter.ts`、`i18n/**` | 已完成 |
| **T5** | **P1** | 升级列表可读性、项目进度卡信息密度、反色倒计时卡对比度与网格行高 | `apps/NSH/src/views/home/{WidgetPrimitives,WidgetCardShell,BentoGrid}.tsx`、`server/.../plugin_resolvers.rs` | 已完成 |
| **T6** | **P1** | 精修顶部问候区、全局 AI 输入框焦点感与桌面编排即时撤销反馈 | `apps/NSH/src/views/HomeView.tsx` | 已完成 |
| **T7** | **P1** | 卡片深链点击跳转与右上角 `+`/`↗` 微动作全量端到端验真（零死按钮） | `apps/NSH/src/views/home/{WidgetPrimitives,WidgetCardShell,BentoGrid}.tsx`、`HomeView.tsx` | 已完成 |
| **T8** | **P1** | 编辑态拖拽浮层层级、持久化防抖与组件库抽屉多维表配置器精修 | `apps/NSH/src/views/home/{BentoGrid,WidgetGallerySheet}.tsx` | 已完成 |
| **T9** | **P2** | SSE 局部节流刷新与亮/暗双模式全量 WCAG AA 对比度走查 | `apps/NSH/src/views/HomeView.tsx`、`apps/NSH/src/views/home/*` | 已完成 |
| **T10** | **P2** | Phase 2 承接：多维表格第 5 视图「仪表盘」复用同一画布引擎 | `apps/NSH/src/views/TablesView.tsx`、`apps/NSH/src/views/tables/TableDashboardView.tsx` | 已完成 |

---

## P0 — 渲染硬伤修复（第一波必清）

### T1：修复原生统计图表（`ChartPrimitive`）空白不绘柱子与轴/值标签缺失
- **现状毛刺**：真机主页中「Q1 交付台账 · 按阶段金额(万)」和「团队用量」两张 `bar` 图表区域完全一片白，既无柱子也无“暂无数据”文案。
- **根因定位**：`WidgetPrimitives.tsx` 中 `<Plot>` 未显式声明固定/弹性高度且未配置 `xScale={{ type: "band", padding: 0.35 }}`，导致 `gpui-base` 在线性轴上算出的柱宽/高度为 0；同时 `<Bar>` 缺少单色填充类（`fill-foreground`）与数值/分类标签。
- **改造要点**：
  1. 为 `<Plot>` 显式指定尺寸（如 `class="w-full h-[136px]"` 或在 `1x1` / `tabs` 内自适应 `h-[112px]`）；
  2. `bar` 图表强制配置 `xScale={{ type: "band", padding: 0.32 }}`，`x="x"`，`<Bar value="y" class="fill-foreground" cornerRadii={{ topLeft: 4, topRight: 4, bottomLeft: 0, bottomRight: 0 }} label={(d) => String(d.y)} labelClass="text-[10px] tabular-nums text-ink-secondary" />`；
  3. 同步核验 `line`（`stroke-foreground`）、`area`（`fill-foreground/15` + 顶线）、`donut`（单色灰阶色板 + 中心总量与图例）在浅/深模式下的可见性；
  4. X 轴底部清晰显示各分组短名（如「需求调研」「方案设计」「实施交付」「已验收」），过长自动截断不重叠。
- **验收标准**：
  - [ ] 「Q1 交付台账」真实绘出 4 根高度成比例的柱子（19 / 38 / 58 / 48），顶部有数字、底部有阶段中文标签；
  - [ ] 「团队用量」Tab 1「用量排行」真实绘出各模型柱状图；
  - [ ] `bar` / `line` / `area` / `donut` 四种图表在浅色与暗黑模式下均清晰可见、零空白；
  - [ ] `home.test.tsx` 新增断言：有数据点时渲染 Plot 图表且数据点数量与输入一致，空数据时渲染空态文案。

### T2：重构小组件紧凑月历（`CalendarPrimitive` + `split` 日程宽卡）消除错位与裁切
- **现状毛刺**：`2x1`「日程日历」右侧月历的星期表头与日期数字明显错位，最右列（周日）紧贴甚至被裁出卡片边界，底行日期贴死底框；顶层叠加「今天 · 01-01」胶囊和月份切换两层头，纵向拥挤；左栏 4 条长标题被截断且无具体时刻。
- **改造要点**：
  1. 在 `CalendarPrimitive` 中用纯 NSH `View`/`Text`/`Button` 实现 **7 列严格等宽（`flex-row` + 7 个 `flex-1 items-center justify-center`）紧凑月历**：单行头部（`2027年1月` + `< >` 按钮）+ 7 列周一至周日表头 + 紧凑 5–6 行日期格；
  2. 今日使用实心反色小圆（`w-5 h-5 rounded-full bg-foreground text-background`），选中日期用细描边圆，有日程日期下方挂 `3px` 单色小圆点，所有数字加 `tabular-nums`；
  3. `split` 宽卡左右比例调整为 `45% / 55%`；点击右侧月历任意日期时，联动高亮/筛选左栏该日日程；
  4. 服务端 `resolve_calendar_schedule` 左栏条目补充 `HH:mm` 时刻与「今天 / 明天」清晰分组（最多 4 条，优先展示今天与明天，避免长标题挤坏）。
- **验收标准**：
  - [ ] 右侧月历周一至周日 7 列垂直对齐误差为 0，最右列距离卡片右内边距 `>= 12px`，底行距离底边 `>= 8px`；
  - [ ] 2027-01-01 今日圆标清晰居中，有日程的 6 个日期下方可见事件圆点；
  - [ ] 点击月历中 1 月 2 日或 1 月 8 日，左栏日程列表联动响应；
  - [ ] `1x1`（纯月历）、`2x1`（左列表+右月历）、`2x2` 三档尺寸切换均无截断或溢出。

### T3：修复窄卡分段控件（`TabsPrimitive`）中文折行与空间挤压
- **现状毛刺**：`1x1`「团队用量」顶部的 `用量排行`、`概览统计` 被挤折成两行（「用量\n排行」「概览\n统计」），视觉碎裂并挤压下方图表区域。
- **改造要点**：
  1. 在 `ToneSegmented` 增加 `size?: "md" | "sm"`（或紧凑样式），小组件内 `TabsPrimitive` 默认使用 `size="sm"`（`h-7`、`px-2`、`text-xs`）；
  2. 每个选项文字强制单行不换行（`numberOfLines={1}` + `truncate`）并等宽分配。
- **验收标准**：
  - [ ] `1x1` 卡片（宽度 `240–280px`）中 2–3 个中文 Tab（每项 2–4 字）全部严格单行渲染，零折行；
  - [ ] 点击切换「用量排行」↔「概览统计」流畅无抖动，下方内容区高度 `>= 120px`。

---

## P1 — 视觉秩序、信息密度与交互闭环精修

### T4：人话化定时任务 Cron、事件名与状态徽章（消灭原始英文/机器码）
- **现状毛刺**：「定时任务」直接露出 `cron: 0 9 * * *`、`event: table.record.created`、`succeeded`、`idle`；「任务流」露出 `waiting_approval`、`succeeded`，违背 Tone UI「说人话」原则。
- **改造要点**：
  1. 在 `canvasWireAdapter.ts`（或独立格式化工具 `apps/NSH/src/views/home/formatters.ts`）新增 `humanizeSchedule(raw)`：将常见 Cron（如 `0 9 * * *` → `每天 09:00`、`0 17 * * 5` → `每周五 17:00`、`*/N * * * *` → `每 N 分钟`）与事件名（`table.record.created` → `记录新增时`、`kb.document.updated` → `文档更新时`）转为自然双语文案；
  2. 新增 `humanizeBadgeLabel(raw)`：将 `succeeded`/`completed`/`done`/`waiting_approval`/`running`/`in_progress`/`failed`/`idle`/`enabled`/`disabled` 统一走 i18n 映射为中文/英文自然标签（如「已成功」「待审批」「运行中」「待命」），匹配对应单色/语义徽章样式。
- **验收标准**：
  - [ ] 主页所有卡片肉眼巡检零裸露英文状态枚举与未翻译 `cron:`/`event:` 前缀；
  - [ ] `zh-CN` 与 `en` 切换实时生效，且 `i18n.test.tsx` 保持 100% 键名与占位符对齐；
  - [ ] 单元测试覆盖至少 6 种常见 Cron 表达式、4 种事件类型及全部状态枚举。

### T5：升级列表可读性、项目进度卡信息密度、反色倒计时卡对比度与网格行高
- **现状毛刺**：
  - 「记忆中枢」单行 `truncate` 截断成半句话，几乎无法阅读；
  - 「项目进度」`1x1` 中间仅有一条细线和 `5 / 8 · 62%`，下方大片空白；
  - 「发布倒计时」反色深卡右上角 `...` 图标对比度偏低，主数字偏小；
  - 单行网格高度偏扁，内容多的卡片紧贴下边框。
- **改造要点**：
  1. **网格行高**：将 `BentoGrid.tsx` 单行基准高度从 `220px` 提升至 `244px`（`2` 行高为 `244 * 2 + gap`），统一卡内 `p-4` 呼吸留白；
  2. **列表双行策略**：`ListPrimitive` 当条目无 `subtitle` 时，标题支持最多 2 行（`numberOfLines={2}`）并调优行间距（最多展示 3–4 条）；有 `subtitle` 时保持标题 1 行 + 副文 1 行；
  3. **项目进度卡丰满度**：`ProgressPrimitive` 顶部采用 `text-3xl font-semibold tabular-nums` 呈现总完成百分比 + 6px 圆角进度条，下方紧凑列出最多 3 个子项分项进度（项目名 + `3/5` 右对齐 `tabular-nums`，由服务端 `resolve_project_progress` 在 `segments` 中下发真实项目名与分子/分母）；
  4. **反色深卡对比度**：`WidgetCardShell` 在 `surface === "inverted"` 时，顶栏图标与文字强制使用高对比 `tint-background/85`（hover `tint-background`），`CountdownPrimitive` 主数字升至 `text-4xl font-semibold tabular-nums`，居中对齐更具呼吸感。
- **验收标准**：
  - [ ] 「记忆中枢」每条记忆完整可读前 2 行核心句意；
  - [ ] 「项目进度」`1x1` 清晰呈现 `63%` 大数字、进度条与 2 个活跃项目的完成比，无空洞大白块；
  - [ ] 「发布倒计时」深色反色卡在浅色与暗黑模式下顶栏按钮与主数字均满足 WCAG AA 对比度；
  - [ ] 全页 4 行卡片底边留白一致，无任何内容压线。

### T6：精修顶部问候区、全局 AI 输入框焦点感与桌面编排即时撤销反馈
- **现状毛刺**：顶部「凌晨好，本机用户」中的「本机用户」偏机器感；全局 AI 输入框与底色对比偏弱，发送按钮不明显，用户不易察觉它既能聊天也能指挥改桌面。
- **改造要点**：
  1. 问候语规则：当 `currentUser().name` 为默认本机占位名（`本机用户` / `Local Machine` / `我的本机`）时，去掉称呼，精简为主标题「空间名」+ 右侧/下方柔和日期副标（如 `2027年1月1日 · 星期五`）；已设置真实昵称时保留「早上好，XXX」；
  2. 全局 AI 输入框升级为实底轻浮层纸面（`bg-surface border border-border rounded-[16px] shadow-tone-s`），高度 `48px`，placeholder 明确提示「问 AI 任何问题，或说“把交付台账改成折线图”来编排桌面…」；右侧发送圆钮在有输入时切为高对比实心主色圆钮；
  3. 确认中文 IME 组合态（`onCompositionChange`）按回车绝不误提交；桌面编排指令生效后，Toast 携带「撤销」动作按钮并调用 `undoCanvas` 真实回滚。
- **验收标准**：
  - [ ] 顶部无「本机用户」生硬字样，AI 输入框视觉层级成为首屏唯一主焦点；
  - [ ] 中文拼音输入法未上屏时按 Enter 不触发提交；
  - [ ] 输入桌面编排指令（如“添加待审批卡片”或“把倒计时改为普通底色”）原地更新网格，点击 Toast「撤销」立即恢复原布局。

### T7：卡片深链点击跳转与右上角 `+`/`↗` 微动作全量端到端验真（零死按钮）
- **现状毛刺**：部分卡片项或右上角 `+`/`↗` 指向的模块（如 `calendar`/`meetings`/`workflows`）尚未有独立 NSH 视图，存在点击后跳转不精准或无反馈风险。
- **改造要点**：
  1. 逐项校验 `dispatchWidgetAction` 与 `store.navigate(route, params)`：
     - 文档 → 精确定位 `pages` 并打开目标 `pageId`；
     - 对话 → 精确定位 `agent` 并打开目标 `conversationId`；
     - 多维表/图表 → 精确定位 `tables` 并选中目标 `tableId`；
     - 定时任务/Bot 任务 → 跳转 `bots`；记忆 → 跳转 `memory`；
  2. 尚未建独立原生视图的插件路由（如 `calendar`/`meetings`/`workflows`/`projects`），点击时明确跳往对应工作区/插件详情页或弹出清晰 Toast 说明，**严禁静默无反应**，且未配置快捷新建动作的卡片不显示多余 `+` 按钮（遵循奥卡姆剃刀）。
- **验收标准**：
  - [ ] 13 张演示卡片的列表项与右上角所有可见图标按钮逐一点击均有预期导航或明确反馈，0 死按钮；
  - [ ] `canvasWireAdapter.test.ts` 与 `home.test.tsx` 补齐精确参数透传（`pageId`、`conversationId`、`tableId`）断言。

### T8：编辑态拖拽浮层层级、持久化防抖与组件库抽屉多维表配置器精修
- **现状毛刺**：需确保编辑态拖拽卡片时浮层不被后续网格项遮盖、释放后 `PUT /api/v1/canvases/{id}` 稳定落库；组件库抽屉添加多维表图表时需按字段类型做前端防呆过滤。
- **改造要点**：
  1. 编辑态被拖动卡片提升渲染层级并带轻浮起阴影（`shadow-tone-m`），目标槽位展示清晰虚线框，释放后触发 `LayoutAnimation <= 200ms` 并立即持久化最新布局（失败时自动回滚并提示）；
  2. `WidgetGallerySheet` 选择多维表组件时：聚合指标字段下拉仅展示 `field_type === "number"` 的列（另始终允许 `count`），分组字段下拉展示 `select`/`multi_select`/`date`/`text`/`boolean` 列，支持选图型（`bar`/`line`/`area`/`donut`）、尺寸与底面风格（普通/反色）。
- **验收标准**：
  - [ ] 编辑态拖拽换位、切换尺寸（如 `1x1` ↔ `2x1`）并点击「完成」后，完全退出并重启 `FDBase.app`，新布局 100% 持久保留；
  - [ ] 通过组件库抽屉新建一张按 `owner` 统计记录数的环形图或柱状图，加入桌面后立刻真实出图，无非法字段报错。

---

## P2 — 实时联动与下一阶段演进

### T9：SSE 局部节流刷新与亮/暗双模式全量对比度走查
- **改造要点**：
  1. 主页监听 `dataRefreshTick` 时采用 `300ms` 节流静默刷新已挂载卡片数据（**严禁把整页切回骨架屏造成闪白**）；
  2. 切至暗黑模式（Settings → 深色）与浅色模式逐卡走查：Plot 柱子/网格线/轴字、月历圆标、进度条、`locked` 权限蒙层、`unavailable` 停用态与空态对比度全部达标。
- **验收标准**：
  - [ ] 在多维表中修改一条记录金额后切回主页，柱状图数值无闪烁自动刷新；
  - [ ] 亮/暗双模式无低对比灰字或隐形图标，截图归档确认。

### T10（Phase 2 承接）：多维表格第 5 视图「仪表盘视图」复用同一画布引擎
- **改造要点**：在 `apps/NSH/src/views/TablesView.tsx` 视图切换栏（表格 / 看板 / 日历 / 画廊）旁新增第 5 视图「仪表盘」，读写 `widget_canvases(scope_type='table_view', table_id=...)`，直接复用 `BentoGrid`、`WidgetCardShell` 与 `WidgetPrimitives`；同步按需推进 `heatmap`、`stack`（智能叠放）与 `quick_input` 微表单原语。
- **验收标准**：
  - [ ] 任意多维表切到「仪表盘」视图可自由增删拖拽本表专属统计卡片并持久化，与主桌面画布互不串扰；
  - [ ] 表格数据变更后表内仪表盘实时联动更新。

---

## 全局交付与回归门禁清单（全部任务合并前必绿）

- [x] `make lint-repo`（全仓 0 违规，含 `file-size-ratchet`、`doc-budget`、`no-cross-mod-dep`）
- [x] `cargo fmt --manifest-path server/Cargo.toml --all -- --check`
- [x] `cargo clippy --manifest-path server/Cargo.toml -p fdbase-server --all-targets -- -D warnings`
- [x] `cargo test --manifest-path server/Cargo.toml -p fdbase-server`（全部单测 + `arch_boundary` + E2E 零失败）
- [x] `cd apps/NSH && nsh check && nsh test`（0 类型错误，全量 148 项测试通过，含 `home.test.tsx`、`canvasWireAdapter.test.ts`、`workspace.test.tsx`、`i18n.test.tsx` 全绿）
- [ ] 真机热更新 `/Applications/FDBase.app` 肉眼核验浅色 + 深色两套主题下的全部 P0/P1 项
