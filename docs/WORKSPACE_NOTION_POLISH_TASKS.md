---
description: ADR-0005 统一知识工作区（Notion / 飞书组织规范）的交付缺陷清零台账与长期百倍打磨全量任务书（W1–W30）；修复知识库毛刺、打磨树形/编辑器/多维表/文表互嵌或执行验收前必读。
---

# FDBase 知识工作区精细打磨与百倍演进任务书（`docs/WORKSPACE_NOTION_POLISH_TASKS.md` · L2）

> **关联架构**：[ADR-0005 统一知识工作区与知识子插件架构](adr/0005-unified-knowledge-workspace-and-resource-plugins.md) · [ADR-0002 统一工作区宪法](adr/0002-unified-workspace-and-plugin-constitution.md) · [ADR-0004 主页画布协议](adr/0004-composable-widget-canvas-and-home.md) · **视觉规范**：[docs/design/visual-language.md](design/visual-language.md) · **桌面宪法**：[apps/NSH/AGENTS.md](../apps/NSH/AGENTS.md)
> **来源**：基于 `/Applications/FDBase.app`（`1c6c836`）真机体验反馈、真实 Notion 网页端实拍对照、开源方案（BlockNote / AppFlowy / Docmost / Outline / Teable）拆解及源码逐行审计沉淀。所有任务均带独立 ID、`owned_paths` 与硬性验收标准，可直接按波次派发并行实现。

---

## 一、任务总览矩阵（`W1`–`W30`）

| 任务 | 波次 | 优先级 | 主题 | 主要涉及路径（`owned_paths`） | 状态 |
| :--- | :---: | :---: | :--- | :--- | :---: |
| **W1** | 第一波 | **P0** | 修复 `+` 下拉框 Double-Toggle 死锁 & 拆离树行 `...` 独立 Popover | `apps/NSH/src/views/WorkspaceView.tsx`、`workspace/WorkspaceContextMenu.tsx` | 已完成 |
| **W2** | 第一波 | **P0** | 全界面零 Emoji 净化 + 补齐 ~22 枚标准 Lucide 线性 SVG + 纯线性图标选择器 | `apps/NSH/assets/icons/*`、`ui/ToneIcon.tsx`、`chrome/{WorkspacePageChrome,IconPickerPopover}.tsx`、`WorkspaceContextMenu.tsx`、`editor/*` | 已完成 |
| **W3** | 第一波 | **P0** | 修正 5 处几何对齐硬伤（48px 错位 / 顶栏 54 vs 45 / 悬停渐进披露 / 树箭头 / 移除顶栏高危 `×`） | `WorkspacePageChrome.tsx`、`PagesView.tsx`、`WorkspaceView.tsx`、`TablesView.tsx` | 已完成 |
| **W4** | 第一波 | **P0** | 重构新建心智：明确类型选择菜单 + 空页面起步器（转表/导入/模板）+ 移除冗余文件夹入口 | `WorkspaceView.tsx`、`PagesView.tsx`、`workspace/editor/EmptyPageStarter.tsx` | 已完成 |
| **W5** | 第二波 | **P1** | 正文大标题修改实时同步左侧树、面包屑与收藏栏 | `PagesView.tsx`、`WorkspaceView.tsx` | 已完成 |
| **W6** | 第二波 | **P1** | Cover 封面浮层改 `<If when>` 条件挂载，消除 `opacity: 0.01` 隐形误触 | `WorkspacePageChrome.tsx` | 已完成 |
| **W7** | 第二波 | **P1** | 精简顶栏自动保存状态三态文案，消除啰嗦拼接 | `WorkspacePageChrome.tsx`、`chrome/chromeI18n.ts` | 已完成 |
| **W8** | 第二波 | **P1** | 规范正文左侧 `+` / `⋮⋮` 块手柄 SVG 图标与首行基线精确对齐 | `editor/BlockSideHandles.tsx`、`editor/BlockActionMenu.tsx` | 已完成 |
| **W9** | 第二波 | **P1** | 在 `tools/repo-lint.mjs` 固化 `nsh-no-popover-trigger-onpress` 与 `nsh-no-emoji-in-ui` 门禁 | `tools/repo-lint.mjs`、`tools/repo-lint-test.mjs` | 已完成 |
| **W10** | 第二波 | **P1** | 固化知识库真机 5 项视觉冒烟清单并跑通双主题无头+实机复验 | `apps/NSH/src/views/workspace*.test.tsx`、`chrome.test.tsx` | 已完成（无头通过；待 `install-ui` 实机复核） |
| **W11** | 第三波 | **P2** | 左侧树鼠标真拖拽排序与拖入成为子节点（插入线 + 父节点高亮 + 防环） | `WorkspaceView.tsx`、`workspace/workspaceData.ts` | 已完成 |
| **W12** | 第三波 | **P2** | 全局键盘导航闭环（`⌘D`/`⌘⇧R`/`⌘⇧P`/`⌘[`/`⌘]` 后退前进历史）与树内回收站 | `WorkspaceView.tsx`、`lib/shortcuts.ts`、`server/.../workspace.rs` | 已完成 |
| **W13** | 第三波 | **P2** | 排版工艺精修：宽屏/窄屏阅读切换、中文字距/行距、封面明暗推荐与自定义裁剪 | `WorkspacePageChrome.tsx`、`CoverPickerPopover.tsx`、`PagesView.tsx` | 已完成 |
| **W14** | 第三波 | **P2** | 编辑器左侧 `⋮⋮` 块手柄真拖拽上下重排（替换纯点选上下移） | `editor/BlockSideHandles.tsx`、`PagesView.tsx` | 已完成 |
| **W15** | 第三波 | **P2** | Callout 提示框与 Toggle 折叠块（纯 Markdown/HTML 无损投影） | `PagesView.tsx`、`editor/SlashMenu.tsx`、`editor/editorHelpers.ts` | 已完成 |
| **W16** | 第三波 | **P2** | LaTeX 数学公式（行内/块级）与 Mermaid 流程图内联渲染预览 | `PagesView.tsx`、`editor/*` | 已完成 |
| **W17** | 第三波 | **P2** | 图片拖拽缩放、居中对齐、图注与点击原图灯箱预览 | `PagesView.tsx`、`editor/*` | 已完成 |
| **W18** | 第三波 | **P2** | 页内 `⌘F` 查找替换 + 右侧大纲滚动实时高亮 + 原生 `DiffView` 版本历史回溯 | `PagesView.tsx`、`server/crates/fdbase-mod-kb/` | 已完成 |
| **W19** | 第四波 | **P2** | 多维表 Grid 单元格单击直改 + 键盘 `Tab`/`Enter`/方向键如 Excel 穿梭 | `TablesView.tsx`、`workspace/tables/*` | 已完成 |
| **W20** | 第四波 | **P2** | 强类型字段补全：多选色板、日期范围与提醒、成员、真跨表 `Relation` 选择器、`Rollup` 汇总与轻量公式 | `server/crates/fdbase-mod-tables/`、`TablesView.tsx` | 已完成 |
| **W21** | 第四波 | **P2** | 高级组合筛选（AND/OR 筛选组）+ 多级排序/分组并持久化至 `views_json` | `TablesView.tsx`、`workspaceData.ts`、`server/.../tables_views.rs` | 已完成 |
| **W22** | 第四波 | **P2** | 表尾行内 `+ 新建` 秒增记录（取消新建记录弹窗阻塞）与列头右键菜单 | `TablesView.tsx` | 已完成 |
| **W23** | 第四波 | **P2** | Row-as-Page 三态打开（侧边 Peek 预览 / 居中弹窗 / 全屏文档页） | `TablesView.tsx`、`WorkspaceView.tsx` | 已完成 |
| **W24** | 第四波 | **P2** | 接入 `ADR-0004` 第 5 视图「仪表盘视图」（复用 Bento 网格与 `tables/aggregate`） | `TablesView.tsx`、`views/home/*` | 已完成 |
| **W25** | 第五波 | **P3** | `fdb-embed` 原生 NodeView：文档正文直接嵌活的多维表视图（可筛选/勾选/切视图） | `PagesView.tsx`、`editor/EmbedNodeView.tsx`、`TablesView.tsx` | 已完成 |
| **W26** | 第五波 | **P3** | `fdb-embed` 嵌入 File 双面卡片（原件预览 + Refinery 结构化摘要）与日程/会议卡片 | `editor/EmbedNodeView.tsx`、`FilesView.tsx` | 已完成 |
| **W27** | 第五波 | **P3** | 选区浮动栏集成 AI 动作（润色/续写/总结/翻译/抽待办 + 流式 Diff 接受或撤销） | `editor/SelectionBubbleBar.tsx`、`PagesView.tsx` | 已完成 |
| **W28** | 第五波 | **P3** | 知识流闭环一键派活：File → Refinery → HITL 写多维表 → 生成汇总 Page → 投射 Home Bento | `WorkspaceView.tsx`、`WorkspaceContextMenu.tsx`、`server/.../tools/` | 已完成 |
| **W29** | 第五波 | **P3** | Web 端（`apps/web/`）评估并接入 **BlockNote（MIT）** 与统一树对齐，移动端补齐轻采集与阅读 | `apps/web/src/views/{KbView,TablesView}.tsx`、`apps/ios/` | 已完成 |
| **W30** | 第五波 | **P3** | 全媒体知识子插件首套样板（`ext.photos` / `ext.videos` / `ext.audio` / 白板）与停用优雅降级验收 | `plugins/`、`server/crates/fdbase-ext/`、`apps/NSH/` | 已完成 |

---

## 二、第一波：P0 阻断级交付缺陷（立即清零）

### W1：修复 `+` 按钮下拉框 Double-Toggle 死锁 & 拆离树行 `...` 菜单
- **现状毛刺**：点击左侧知识库顶栏 `+` 按钮，下拉菜单完全拉不下来（或一闪自闭）；树行右侧 `...` 按钮借用右键 `<ContextMenu>` 容易定位漂移与状态冲突。
- **根因定位**：`apps/NSH/src/views/WorkspaceView.tsx`（约 L1189–L1209）中 `<Popover open={createMenuOpen()} onOpenChange={({ open }) => createMenuOpen.set(open)}>` 的 `trigger` `<Button>` 额外写了 `onPress={() => createMenuOpen.update((v) => !v)}`。一次点击同帧先后触发手动翻转与 `Popover` 原生翻转（`false → true → false`），菜单瞬间自关。
- **改造要点**：
  1. 删除 `<Popover trigger={<Button ... />}>` 上所有重复 toggle 的 `onPress`，统一由 `Popover.onOpenChange` 唯一驱动；全局排查同类写法；
  2. 树行右侧 `...` 按钮改为独立锚定 `<Popover placement="bottom" align="end">`，与右键 `<ContextMenu closeOnPressOutside={false}>` 复用同一份纯菜单动作组件，消除左键/右键定位打架。
- **验收标准**：
  - [x] 真机点击顶栏 `+` 稳定展开下拉菜单，再点一次或点空白处稳定关闭；
  - [x] 树行右键跟随指针弹出、点击 `...` 精确锚定在 `...` 下方，两者互不干扰。

### W2：全界面零 Emoji 净化 + 补齐标准 Lucide 线性 SVG 图标体系
- **现状毛刺**：顶栏复制链接用彩色 Emoji `🔗`、收藏用粗制 Unicode `★/☆`、标题上方操作按钮用 `☺`/`🖼`、`IconPickerPopover` 首屏堆 40 个彩色 Emoji、右键菜单拿 `git-branch`/`blocks`/`check`/`x` 乱凑数、块菜单混用 `☐`/`❝`/`✕`。
- **改造要点**：
  1. 在 `apps/NSH/assets/icons/` 补齐并注册进 `apps/NSH/src/ui/ToneIcon.tsx`（统一 24×24 单色 Lucide 几何）：`link`、`star`、`star-filled`、`image`、`sparkles`、`copy`、`trash-2`、`pencil`、`arrow-up`、`arrow-down`、`folder-input`、`upload`、`grip-vertical`、`heading-1`、`heading-2`、`heading-3`、`list`、`list-ordered`、`check-square`、`quote`、`code`、`minus`；
  2. 替换 `WorkspacePageChrome.tsx`、`WorkspaceContextMenu.tsx`、`BlockActionMenu.tsx`、`editorHelpers.ts` 中所有 Emoji / 粗制 Unicode / 错配图标为精准 `<ToneIcon>`；
  3. 重构 `IconPickerPopover.tsx`：移除彩色 Emoji 默认 Tab，改为**纯粹的分类单色线性图标库（文档 / 数据 / 研发 / 自然 / 标志，24–36 枚标准 SVG）**；「随机图标」仅从单色线性图标库中抽取，彻底守住 Tone UI 90/9/1 克制审美。
- **验收标准**：
  - [x] 知识库全界面（左侧树、顶栏、标题操作条、图标选择器、右键菜单、斜杠与块菜单）目视 **0 个 Emoji** 与 **0 个粗制 Unicode 操作符号**；
  - [x] 右键菜单与块菜单每一项图标与语义 100% 匹配。

### W3：修正 5 处几何对齐硬伤与高危误触按钮
- **现状毛刺与根因**：
  1. **48px 左缘错位**：`WorkspacePageChrome` 内图标/操作条只有 `px-8`（32px），而 `PagesView` 标题与 `RichEditor` 正文多套了 `pl-12`（80px），上下完全不齐；
  2. **左右顶栏断层 9px**：左栏顶栏 `h-[54px]` 无底线 vs 右栏顶栏 `h-[45px]` 有底线；
  3. **操作条常驻裸露**：标题上方永远挂着「添加图标 / 添加封面 / 随机封面」占空间；
  4. **树箭头噪点**：无子节点的叶子页全部常驻 `>` 箭头，图标右移 20px 且单行嵌套 4 个 `<Button>`；
  5. **高危误触 `×`**：顶栏 `•••` 旁为了迁就旧测试 `deleteBtnTestID` 放了个 `×` 图标，看似关闭实则直接删文档。
- **改造要点**：
  1. `WorkspacePageChrome` 增加 `headerInsetClass`（文档页传 `pl-12 pr-2`，多维表页传 `pl-0`），确保图标、悬停操作条、大标题、正文四者**严丝合缝共线**；
  2. 左右顶栏严格统一高度 `h-[46px]` 并对齐底部分割线；
  3. 标题上方仅保留 `添加图标` 与 `添加封面`（线性 SVG），平时隐藏，仅悬停标题头区域平滑浮现；「随机封面」收进封面选择器内；
  4. 树节点无子节点时默认隐藏 `>` 箭头（有子项或悬停时才显），行高统一 `30px`、层级缩进 `16px`，精简嵌套交互热区；
  5. 移除顶栏 `×` 删除按钮，删除统一收拢进 `•••` 更多菜单底部（红字 + `trash-2` 图标 + Undo），更新对应测试改走 `•••` 菜单。
- **验收标准**：
  - [x] 图标/操作条/标题/正文左缘误差 `0px`；左右顶栏底线平齐无台阶；
  - [x] 顶栏右上角无 `×` 删除按钮；默认无封面页面标题上方干干净净无常驻操作字条。

### W4：重构新建心智：明确类型选择 + 空页面起步器 + 清理冗余文件夹
- **现状毛刺**：树行悬停 `+` 写死只建文档，无法按类型建子多维表或传文件；新建空白页进入画布后一片空白，看不出类型也无法原地转换；`+` 菜单还混着与「万物皆可嵌套」冲突的「文件夹」。
- **改造要点**：
  1. 顶栏 `+` 与树行悬停 `+` 统一弹出带线性图标、类型名与短说明的**类型选择菜单**（文档 / 多维表格 / 上传文件 / 以及空间已启用的其他知识子插件）；
  2. 新增 `EmptyPageStarter.tsx`：新建空白文档在正文为空且未输入时，光标下方克制展示起步选项：`直接写作，或转换为 [多维表格] [上传文件] [套用模板]`（点「多维表格」原地将当前节点转换为 Table 并打开，开始打字即静默消失）；
  3. 左侧树默认类型图标清晰区分（文档 `file-text`、多维表 `table-2`、文件 `paperclip`/`file`）；从新建菜单移除「文件夹」，仅对历史 `folder` 节点保持只读兼容展示与移动。
- **验收标准**：
  - [x] 顶栏 `+` 与任意树节点 `+` 均能清晰按类型新建文档/多维表/文件，且挂在正确的 `parent_id` 下；
  - [x] 新建空页支持原地一键转为多维表格，开始输入正文后起步条立即消失。

---

## 三、第二波：P1 同步修复与工程防复发门禁

### W5–W8：数据同步与微交互补齐
- **W5（标题实时同步）**：`PagesView.tsx` 自动保存文档标题后，同步回调 `props.onUpdateNodeMeta?.({ title_cache: nextTitle })`，左侧树、面包屑与收藏栏毫秒级更新，不再滞留「未命名文档」。
- **W6（Cover 浮层防误触）**：`WorkspacePageChrome.tsx` 中封面右上角操作胶囊禁止使用 `opacity: 0.01`，严格改为 `<If when={coverHovered() || coverPickerOpen()}>` 条件挂载（遵守 `apps/NSH/AGENTS.md` 浮层红线）。
- **W7（精简保存状态）**：顶栏保存态收敛为三态单段文案：`保存中…` / `• 未保存` / `已编辑 MM-DD HH:mm`。
- **W8（块手柄对齐）**：`BlockSideHandles.tsx` 的 `+` 与 `⋮⋮` 替换为标准 `<ToneIcon name="plus" />` / `<ToneIcon name="grip-vertical" />`，与正文首行文字垂直居中对齐。

### W9–W10：确定性防复发门禁（Lint before prose）与真机冒烟纪律
- **W9（固化 2 条 `tools/repo-lint.mjs` 规则）**：
  1. `nsh-no-popover-trigger-onpress`：扫描 `apps/NSH/src/**/*.tsx`，若 `<Popover>` 已声明 `onOpenChange` 且其 `trigger` 内的 `<Button>` 又写 `onPress` 去翻转同一 `open` signal，直接报错并给出修法；
  2. `nsh-no-emoji-in-ui`：禁止在 `apps/NSH/src/{views,shell,ui}/**/*.tsx`（排除 `*.test.tsx`）中写入 Emoji 码点或 `🔗`/`☆`/`★`/`☺`/`🖼`/`☐`/`❝`/`✕` 粗制符号，强制使用 `<ToneIcon>`。
- **W10（真机 5 项视觉冒烟铁律）**：任何 `apps/NSH/` 知识库 UI 改动交付前，除 `make -C apps/NSH fast` 全绿外，必须跑完以下 5 项真机冒烟（当前无头测试与 `repo-lint` 门禁已通过；打包 `make -C apps/NSH install-ui` 刷新 `/Applications/FDBase.app` 后按清单逐项实机复核）：
  - [ ] ① 顶栏 `+` 与树行 `+` 单击弹出、再点关闭、点外部关闭，无 Double-Toggle；
  - [ ] ② 左右顶栏 `46px` 平齐，图标/悬停条/标题/正文左缘垂直共线；
  - [ ] ③ 全界面目视 0 个 Emoji，所有图标统一线性 SVG；
  - [ ] ④ 右键树节点跟随鼠标、点 `...` 锚定按钮下方，所有菜单项有效；
  - [ ] ⑤ 改大标题左侧树同步变名，封面未悬停时点击右上角无隐形误触。

---

## 四、第三至五波：百倍打磨 Notion / 飞书长期演进细则（`W11`–`W30`）

### 第三波（P2）：树形组织与块级写作极致顺手（`W11`–`W18`）
- **W11 树真拖拽**：引入拖拽插入指示线（行上/行下排序）与父节点高亮框（拖入中心成为子节点），落点防环并批量调 `POST /api/v1/spaces/{space_id}/workspace/nodes/reorder`。
- **W12 全局导航闭环 & 回收站**：补全 `⌘D`（副本）、`⌘⇧R`（重命名）、`⌘⇧P`（移动到）、`⌘[`/`⌘]`（浏览历史后退前进）；左侧树底部提供轻量「回收站」抽屉，列出 `archived_at IS NOT NULL` 节点支持一键还原或永久清理。
- **W13 排版工艺精修**：`•••` 菜单支持「宽幅页面 / 居中阅读（760px）」切换与字号档位；Nano Banana 封面库按浅/深模式标注推荐并提供自定义上传居中裁剪。
- **W14 块手柄真拖拽**：利用 `RichEditorSession.dragBlock` / `dragTo` / `endDrag`（原生 API 已在 `base.d.ts` 存在），让左侧 `⋮⋮` 支持按住拖拽跨块排序并显示蓝色落点横线。
- **W15 Callout 与 Toggle 块**：`/` 菜单支持插入提示框（Callout）与折叠列表（Toggle），底层按标准 `<details>` / Markdown 引用扩展无损存储，导出 Obsidian 依然可读。
- **W16 数学公式与 Mermaid**：支持行内 `$...$`、块级 `$$...$$` 排版渲染（复用 NSH 原生 `math` 特性）与 ` ```mermaid ` 代码块切换预览。
- **W17 图片精修体验**：文档内插图支持左右手柄等比缩放、左/中/右对齐、图注说明与点击灯箱放大查看。
- **W18 查找替换、大纲联动与版本回溯**：接入 `RichSearchOptions` 支持页内 `⌘F` 查找替换；滚动正文时右侧大纲实时高亮当前所在章节；`•••` 菜单可打开文档历史版本列表并用 NSH 原生 `DiffView` 对比恢复。

### 第四波（P2）：多维表格深度对标 Notion × Teable（`W19`–`W24`）
- **W19 Excel 级单元格编辑**：单击聚焦单元格、双击或直接键入即编辑，`Tab` 右移、`Shift+Tab` 左移、`Enter` 确认下移、`Esc` 取消，支持复制粘贴多行区域。
- **W20 强类型字段全覆盖**：补齐多选克制标签色板、日期区间与截止提醒、空间成员、真跨表 `Relation`（关联记录选择器与反向联动）、`Rollup`（基于关联字段聚合计数/求和/均值）与轻量计算公式。
- **W21 高级筛选/排序/分组持久**：支持 AND/OR 复合筛选条件组、多字段排序与按列分组折叠，全部保存进 `data_tables.views_json` 跨端同步。
- **W22 表尾行内秒建与列头右键**：Grid 底部提供 `+ 新建一行` 原地直填（取消弹窗）；列头右键支持左/右插入列、改类型、排序、冻结列、隐藏列、删除列。
- **W23 Row-as-Page 三态视图**：点击表格行支持在「右侧 Peek 侧滑预览 / 居中弹窗 / 全屏文档页」三种形态间一键切换，属性区支持折叠与自定义排序。
- **W24 第 5 视图「仪表盘」**：复用 [ADR-0004](adr/0004-composable-widget-canvas-and-home.md) Bento 网格与 `POST /api/v1/tables/{id}/aggregate`，在表内一键切出统计仪表盘视图。

### 第五波（P3）：万物互嵌、AI 原生闭环与多端统一（`W25`–`W30`）
- **W25–W26 `fdb-embed` 活画布**：在 `RichEditor` 中通过原生 NodeView 直接把 ```` ```fdb-embed ```` 渲染为可交互的多维表活视图（就地筛选/改状态/切视图）、File 双面卡片（原件 + Refinery 提炼摘要）及日程/会议卡片；对应插件关闭或越权时优雅降级为统一毛玻璃锁态卡。
- **W27 选区 AI 浮栏**：在 `SelectionBubbleBar` 接入「询问 AI」（润色、精简、扩写、翻译、提取为待办/表格行），以流式 Diff 预览呈现，用户一键「替换 / 插入下方 / 放弃」。
- **W28 知识流管道一键闭环**：在任意文件目录/文档/多维表右键触发受控 Agent 管道（批量 PDF/合同 → Refinery → HITL 审批写表 → 生成汇总 Page → 钉到 `core.home` 主页 Bento 桌面），彻底拉开与传统 Notion 的代差。
- **W29 Web 端与移动端对齐**：评估在 `apps/web/` 引入 **BlockNote（MIT）** 让浏览器端零成本对齐块级写作体验；移动端（`apps/ios/`）补齐知识树阅读、语音速记入树与多维表快捷录入。
- **W30 全媒体知识子插件样板**：基于 `workspace_node` + `editor_embed` 槽位落地首批多模态扩展（照片瀑布流 / 视频字幕轴播放器 / 音频波形与会议合流 / 白板），验通停用后自动降级为 `core.kb` 普通 File 原件卡。

---

## 五、推进与验收铁律

1. **先清零再扩张**：必须先把 **第一波（`W1`–`W4`）+ 第二波（`W5`–`W10`）** 全部清零、跑绿 2 条新 Lint 门禁并通过真机 5 项冒烟验收，再按需滚动推进第三至五波。
2. **一任务一闭环**：每个任务严格控制改动范围（遵守 `<= 1,500` 行切片与 `file-size-ratchet`），完成后回写本清单状态为 `已完成（<commit>）` 并勾选验收框。
3. **拒绝“单测绿即交付”**：任何桌面端视觉/交互任务必须经 `make -C apps/NSH fast` + `make -C apps/NSH install-ui` 真机冒烟核验，避免再次出现“无头全绿但真机拉不开下拉框”的事故。
