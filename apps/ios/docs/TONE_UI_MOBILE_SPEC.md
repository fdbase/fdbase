# Tone UI v1.3 (`TN-BRAND-111`) 原生移动端设计规范（Android Compose & iOS SwiftUI）

> **真源锁定**：本规范严格派生自 **Tone UI v1.3**（`systemId: TN-BRAND-111`，SSOT Hash `9fe8c8befb601248`，通过 `tone.mjs` 官方 CLI 导出）及 FDBase《前端与人机交互宪法 v2.0》。
> **配套机器真源**：[tone-tokens.json](../contracts/tone-tokens.json)（Swift Codegen 输入，锁自 `fdbase/fdbase:docs/contracts/mobile/`）· [tone-ir-golden.json](../contracts/tone-ir-golden.json)（14 积木 + 9 图表校验向量）。
> **核心信条**：**简约不简单，克制不放肆（Simple, not simplistic; restrained, not loud）**；第一眼永远说人话，工程复杂性精准收纳于 L2 折叠层。

---

## 1. 十一项设计原则在原生移动端的落地细则（P0-01..P0-07 & P1-08..P1-11）

### 1.1 P0 视觉秩序与信息架构公理（拥有一票否决权）

| 编号 | 原则 | Android (Jetpack Compose) & iOS (SwiftUI) 强制执行细则 |
| :--- | :--- | :--- |
| **P0-01** | **奥卡姆剃刀** (Occam's Razor) | 删去不影响理解与操作的全部元素：禁止标题前加方框底色图标、禁止装饰性「核心/推荐」胶囊、禁止单条列表显示 `(1)` 废话计数、禁止常驻「已连接/在线」绿点自夸条。 |
| **P0-02** | **关注点分离** (Separation of Concerns) | 一屏只聚焦一件事：AI 指挥中心、审批收件箱、空间文件、本体作战台、设置中心各自独立导航栈；禁止在日常工作流顶部塞入营销横幅或跨领域杂糅卡片。 |
| **P0-03** | **渐进披露** (Essential First) | 严格执行 **L0 / L1 / L2 三层披露**：L0 入口卡片 ≤ 2 行、非开发者表单首屏 ≤ 4 项、零 `slug`/`UUID`/`fdb://`/`OIDC`/`SPKI`/`ms` 黑话；外观/语言/时区默认跟随系统静默生效；诊断日志、SPKI 指纹、原始错误全部收入可折叠 `ToneL2Disclosure`。 |
| **P0-04** | **层次分明与诚实表面** (Space Over Chrome & Solid-First) | **留白 > 卡片**，严禁卡片套卡片。卡片、列表、表单、底部 TabBar、弹窗、Sheet 与选中胶囊**必须使用实心不透明纸面**；毛砂玻璃（`mediaGlass` / `.ultraThinMaterial` / `RenderEffect.createBlurEffect`）**仅允许直接压在照片、地图或视频画布上的小控件与浮标**。深色模式严格遵循单调递升（`#0a0a0b` → `#121213` → `#171719` → `#1d1d20` → `#222225`）+ 顶部 `1px` `rgba(255,255,255,0.06)` 高光线，零泛灰眩光。 |
| **P0-05** | **单一焦点与 90/9/1** (Single Focus) | 单一视口只立 **1 个 Primary CTA**；全屏色彩严格恪守 **90% 纯净中性底色 / 9% 单色墨阶与细边框 / ≤ 1% 功能强调色**。内联告警统一用中性纸面底色（`bgSubtle`）+ `1dp/pt` 语义细边框（`dangerBorder`/`warningBorder`），**禁止大块粉红/浅黄柔底、禁止左侧 `3dp` 粗彩条、禁止紫色 AI 发光外晕与静息呼吸灯**。 |
| **P0-06** | **直觉优先** (Intuition First) | 图标能一眼看懂就不附废话说明；图标统一 `1.5pt/dp` 线宽（iOS SF Symbols `medium/regular` 匹配光学线宽，Android Material Symbols Rounded `weight=400` 或矢量 1.5dp 描边），且所有纯图标按钮**强制提供无障碍语义**（SwiftUI `.accessibilityLabel(...)` / Compose `contentDescription = ...`）。 |
| **P0-07** | **清晰可辨与精准文案** (Clear Copy) | 按钮一律 **`<动词> <对象>`**（如「批准折扣」「导出发票」「切换空间」），禁用模糊「确定/提交/OK」；禁用 `Acme`、`Lorem ipsum`、占位假词；标题已清晰时禁止凑字数副标题与全大写英文眉标（如 `01 · OVERVIEW`）；**禁止 3 段及以上点号串烧**（如 `http://127.0.0.1:18080 · 0.3.0 · 9ms`）。 |

### 1.2 P1 交互契约与无障碍底线

| 编号 | 原则 | 原生移动端强制执行细则 |
| :--- | :--- | :--- |
| **P1-08** | **习惯一致** (Conventions) | 严格区分「**删除**（永久不可逆，走危险确认）」与「**移出**（可逆脱离关联）」；尊重平台手势习惯（iOS 右滑返回 + 下拉关闭 Sheet；Android Predictive Back + BottomSheet 拖动手柄 `36×4dp`）；支持外接键盘 `⌘K` 全局检索与 `Esc` 关闭浮层。 |
| **P1-09** | **即时反馈与克制物理** (Instant Feedback & Calm Motion) | 常规 UI 过渡 **≤ 250ms**（入场 `180ms`，退场更利落 `120ms`，位移 `14pt/dp`），所有弹簧动效必须**随时可打断**；实时数字、金额、倒计时与表格数值强制 **`tabular-nums`**（SwiftUI `.monospacedDigit()` / Compose `fontFeatureSettings = "tnum"`）；Tab 与分段切换锁定高度与宽度（**0 布局偏移**），列表/Tab 容器顶对齐；**零静息噪音（Zero Idle Noise）**——严禁静息态 `infinite` 呼吸/脉冲动画；100% 响应系统减少动态效果（iOS `accessibilityReduceMotion` / Android `ANIMATOR_DURATION_SCALE == 0`）。 |
| **P1-10** | **容错可逆** (Forgiveness & Safe Recovery) | 常规可逆动作（归档、标为已读、移出收藏）**直接执行 + 底部 Toast 附一键「撤销」**，不弹打扰式确认框；不可逆/高风险动作（永久删除、L2/L3 审批拒绝、撤销全部会话）先展示明确后果或 Diff 再确认；空态与错态必须通过 `HumanErrorPresenter` 平静说明原因并提供直接恢复按钮，**零 `err.message` 直透**。 |
| **P1-11** | **人人可用** (Accessible by Default) | 明暗双模严格满足 **WCAG 2.1 AA（正文 ≥ 4.5:1，大字与控件边框 ≥ 3.0:1）**；字号硬底线 **≥ `12sp/pt`**（正文 `15sp/pt`，表单输入框 **≥ `16sp/pt`**）；字重严格限定 **400 / 500 / 600** 三阶，禁止对灰字再叠 `alpha(0.6)` 造成发灰失真；触控热区硬底线 **iOS ≥ `44×44pt` / Android ≥ `48×48dp`**；完整支持 Dynamic Type / 系统字体缩放；外接键盘与无障碍焦点清晰可见；中文/CJK 输入法选词期间（`markedTextRange != nil` / `TextFieldValue.composition != null`）按回车**绝不误提交**。 |

---

## 2. 全量 Token 映射表（Light / Dark · OKLCH → Display P3 → sRGB）

> 所有色值均经 `tone.mjs` 导出并由确定性 D65 色域矩阵换算，与 [tone-tokens.json](../contracts/tone-tokens.json) 保持 4 位小数完全一致。iOS 端由 `scripts/generate-tone-tokens.py` 全量生成 `ToneTokens.swift`（覆盖 `NeutralScale`、`Colors`、`MediaGlass`、`Spacing`、`Radii`、`TouchTargets`、`Typography`、`Elevation`/`ZIndex` 与 `Motion`/`Contract`/`DurationsMs`/`PressScale`，并在运行时自适应 `Display P3` 广色域与 `High Contrast` 辅助对比度）。

### 2.1 表面（Surfaces）与单调深色海拔

| 语义 Token (`--tone-*`) | Light sRGB | Light OKLCH | Dark sRGB | Dark Display P3 `[r,g,b]` | Dark OKLCH | 用途 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `bg` / `canvasBase` | `#ffffff` | `oklch(1.0000 0.0000 0.00)` | `#0a0a0b` | `[0.0392, 0.0392, 0.0428]` | `oklch(0.1452 0.0021 286.13)` | 页面主画布（Level 0） |
| `bgRecessed` | `#f4f4f5` | `oklch(0.9674 0.0013 286.38)` | `#0f0f10` | `[0.0588, 0.0588, 0.0624]` | `oklch(0.1689 0.0021 286.18)` | 内凹槽、搜索槽 |
| `bgSubtle` / `bgSidebar` | `#fafafa` | `oklch(0.9851 0.0000 0.00)` | `#121213` | `[0.0706, 0.0706, 0.0742]` | `oklch(0.1826 0.0020 286.20)` | 侧栏、内联提示底面、分区底（Level 1） |
| `bgInput` | `#ffffff` | `oklch(1.0000 0.0000 0.00)` | `#121213` | `[0.0706, 0.0706, 0.0742]` | `oklch(0.1826 0.0020 286.20)` | 文本输入框实心底 |
| `bgSurface` / `bgCard` | `#ffffff` | `oklch(1.0000 0.0000 0.00)` | `#171719` | `[0.0902, 0.0902, 0.0974]` | `oklch(0.2055 0.0039 286.05)` | 实心卡片、列表容器（Level 2） |
| `bgPopover` | `#ffffff` | `oklch(1.0000 0.0000 0.00)` | `#1d1d20` | `[0.1137, 0.1137, 0.1245]` | `oklch(0.2320 0.0057 285.95)` | 菜单、浮层、Sheet（Level 3） |
| `bgElevated` / `bgStage` | `#ffffff` / `#f4f4f5` | `oklch(1.0000 0.0000 0.00)` | `#222225` | `[0.1333, 0.1333, 0.1441]` | `oklch(0.2532 0.0056 285.99)` | 最高层审批卡 / 对话框（Level 4） |
| `scrim` | `rgba(9,9,11,0.24)` | `oklch(0.1408 0.0044 285.82)` | `rgba(0,0,0,0.58)` | `[0.0, 0.0, 0.0]` (`a=0.58`) | `oklch(0.0000 0.0000 0.00)` | 模态遮罩层 |

### 2.2 墨阶（Ink）、主动作与边框

| 语义 Token | Light sRGB | Light OKLCH | Dark sRGB | Dark OKLCH | 用途与极性契约 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `ink` | `#09090b` | `oklch(0.1408 0.0044 285.82)` | `#fafafa` | `oklch(0.9851 0.0000 0.00)` | 主文字、数值、标题 |
| `inkSecondary` | `#323236` | `oklch(0.3187 0.0070 285.99)` | `#d4d4d8` | `oklch(0.8711 0.0055 286.29)` | 正文次级说明、表头 |
| `inkMuted` | `#505056` | `oklch(0.4334 0.0098 285.98)` | `#b4b4ba` | `oklch(0.7717 0.0084 286.20)` | 辅助元信息（已达 AA，严禁再叠 opacity） |
| `inkFaint` | `#64646b` | `oklch(0.5056 0.0110 286.00)` | `#94949b` | `oklch(0.6688 0.0102 286.12)` | 时间戳、占位提示 |
| `primary` / `accent` | `#09090b` | `oklch(0.1408 0.0044 285.82)` | `#fafafa` | `oklch(0.9851 0.0000 0.00)` | 唯一 Primary CTA 背景（极性翻转） |
| `inkOnPrimary` / `inkOnAccent` | `#ffffff` | `oklch(1.0000 0.0000 0.00)` | `#0a0a0b` | `oklch(0.1452 0.0021 286.13)` | 仅配翻转主按钮；**严禁配彩色语义底** |
| `border` | `#e8e8eb` | `oklch(0.9319 0.0040 286.32)` | `#262629` | `oklch(0.2698 0.0055 286.03)` | 标准 `1dp/pt` 容器描边与分割线 |
| `borderSubtle` | `rgba(9,9,11,0.055)` | `oklch(0.1408 0.0044 285.82)` | `rgba(255,255,255,0.06)` | `oklch(1.0000 0.0000 0.00)` | 极轻分割线与暗色顶部高光线 |
| `borderControl` | `#8c8c91` | `oklch(0.6417 0.0074 286.19)` | `#6d6d73` | `oklch(0.5368 0.0093 286.08)` | 复选框/输入框满足 WCAG 1.4.11 ≥ 3:1 |
| `borderStrong` | `#d4d4d8` | `oklch(0.8711 0.0055 286.29)` | `#3f3f44` | `oklch(0.3695 0.0085 285.98)` | 强调边框、按钮描边 |

### 2.3 五组功能语义色（Semantic Status — 占比 ≤ 1%）

> **极性铁律**：彩色实心按钮上的文字必须使用非翻转 `inkOnSuccess`/`inkOnDanger`/`inkOnInfo`/`inkOnAi`（`#ffffff`）及 `inkOnWarning`（`#09090b`），**严禁复用 `inkOnPrimary`**。

| 状态组 | Light `base` / `ink` / `border` (sRGB) | Light `base` P3 `[r,g,b]` | Dark `base` / `ink` / `border` (sRGB) | Dark `base` P3 `[r,g,b]` |
| :--- | :--- | :--- | :--- | :--- |
| **Success** | `#1a7e64` / `#156f57` / `#cde8db` | `[0.2362, 0.4868, 0.3978]` | `#237f66` / `#1fd8a4` / `rgba(41,163,131,0.34)` | `[0.2516, 0.4909, 0.4053]` |
| **Warning** | `#b87700` / `#8a4f00` / `#eedfa4` | `[0.6850, 0.4780, 0.1582]` | `#ffc53d` / `#ffca16` / `rgba(255,197,61,0.32)` | `[0.9647, 0.7815, 0.3492]` |
| **Danger** | `#ce2d32` / `#bf2328` / `#f4d1d2` | `[0.7434, 0.2371, 0.2251]` | `#cb3c41` / `#ff9592` / `rgba(229,72,77,0.34)` | `[0.7348, 0.2795, 0.2753]` |
| **Info** | `#2563a8` / `#1d5796` / `#d7e4f2` | `[0.2132, 0.3830, 0.6389]` | `#1273c4` / `#70b8ff` / `rgba(0,144,255,0.34)` | `[0.2073, 0.4442, 0.7452]` |
| **AI** | `#5b5bd6` / `#524ec2` / `#dcdef9` | `[0.3569, 0.3569, 0.8104]` | `#6262d5` / `#b1a9ff` / `rgba(91,91,214,0.34)` | `[0.3843, 0.3843, 0.8076]` |

### 2.4 G² 连续圆角、间距、热区与排版字阶

1. **G² 连续超椭圆圆角（`superellipse(1.75)` · `--tone-corner-smoothing: 0.65`）**：
   - 圆角阶梯：`sm = 6`, `md = 10`, `lg = 16`, `xl = 22`, `pill = 9999`（胶囊采用 `superellipse(1.06)` / 完整半圆胶囊）；同心圆角公式 `innerRadius = max(parentRadius - parentPadding, 2)`。
   - **iOS SwiftUI**：**必须**使用 `.clipShape(.rect(cornerRadius: ToneTokens.Radii.lg, style: .continuous))` 与 `RoundedRectangle(cornerRadius:, style: .continuous)`（严禁 `.circular` 割裂圆角）。
   - **Android Compose**：在基础组件库中封装 `ToneSquircleShape(radius: Dp, smoothing: Float = 0.65f)`（基于分段三次贝塞尔近似 G² 曲率连续超椭圆，与 `superellipse(1.75)` 视觉一致），小半径（`≤ 6.dp`）允许退化为 `RoundedCornerShape`。
2. **间距与移动壳层尺寸（单位 `pt` / `dp`）**：
   - 间距阶：`2 / 4 / 6 / 8 / 12 / 16 / 20 / 24 / 32 / 40 / 48 / 64`；常用语义：`inlineGap = 6`、`fieldGap = 12`、`cardPadding = 20`、`sectionGap = 24`。
   - 移动壳层：`mobileHeaderHeight = 52`、`mobileTabBarHeight = 56`、`sheetHandle = 36×4`；最小可点热区 **iOS `44×44pt` / Android `48×48dp`**。
3. **排版字阶（硬底线 `≥ 12sp/pt`，字重限定 `400 / 500 / 600`）**：
   - `xs`: `12` (`LH 15.6`, `500`) · `sm`: `13` (`LH 16.9`, `500`) · `caption`: `14` (`LH 20.3`, `400`) · **`base`: `15` (`LH 22.5`, `400`)** · `lg`: `17` (`LH 25.5`, `500`) · `xl`: `19` (`LH 24.7`, `600`) · `xlPlus`: `21` (`LH 26.9`, `600`) · `2xl`: `25` (`LH 30.5`, `600`) · `3xl`: `31` (`LH 35.6`, `600`)。
   - 移动端表单输入字段字号 **≥ `16sp/pt`**；所有指标、表格数字、时间戳强制启用 `tabular-nums`。

### 2.5 单源物理弹簧预设（Spring Motion Presets · `tone.mjs spring`）

> 严禁在两端凭感觉手写弹簧参数；所有过渡须在 `≤ 250ms` 常规交互预算内（大面板 Sheet ≤ `300ms`），且全部响应 Reduced Motion 退化为瞬时或轻淡入淡出。

| 预设名 | 物理参数 (`k / c / m`) | `ζ` / 超调 / 落定 | iOS SwiftUI | Android Jetpack Compose | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`snappy`** | `520 / 38 / 0.9` | `0.878` / `0.31%` / `231ms` | `.spring(response: 0.261, dampingFraction: 0.878)` | `spring(dampingRatio = 0.878f, stiffness = 577.8f)` | 开关、分段指示器、Chip 切换、常规按钮 |
| **`pressRelease`** | `720 / 36 / 0.7` | `0.802` / `1.48%` / `225ms` | `.spring(response: 0.196, dampingFraction: 0.802)` | `spring(dampingRatio = 0.802f, stiffness = 1028.6f)` | 按压回弹（`pressScale`: 按钮 `0.98` / 图标 `0.95` / 卡片 `0.99`） |
| **`fluid`** | `420 / 34 / 0.85` | `0.900` / `0.15%` / `260ms` | `.spring(response: 0.283, dampingFraction: 0.900)` | `spring(dampingRatio = 0.900f, stiffness = 494.1f)` | 折叠区展开、导航抽屉、Toast 进出 |
| **`tactile`** | `500 / 30 / 0.8` | `0.750` / `2.84%` / `288ms` | `.spring(response: 0.251, dampingFraction: 0.750)` | `spring(dampingRatio = 0.750f, stiffness = 625.0f)` | 审批通过微确认、拖拽吸附（克制少用） |
| **`gentle`** | `320 / 34 / 1.0` | `0.950` / `0.01%` / `362ms` | `.spring(response: 0.351, dampingFraction: 0.950)` | `spring(dampingRatio = 0.950f, stiffness = 320.0f)` | 仅限大型 Bottom Sheet 全高展开 |

---

## 3. L1 Tone IR（14 种积木 + 9 种图表）原生渲染矩阵

所有 `render_tier: "l1_block"` 槽位（`schema_version: "tone.blocks/v1"`）在移动端先经过与 `server/pkg/extsdk/tone_ir.go` 同构的安全校验器（`depth ≤ 16`, `count ≤ 200`, `size ≤ 512 KiB`, 白名单积木/图表, 不可变 `fld_*`, 规范 `ontology://` & `action://`, 零 XSS），随后由纯原生 SwiftUI / Compose 渲染器映射为以下组件：

### 3.1 14 种标准 L1 积木原生映射

| # | L1 Tone IR Block | 核心绑定字段 | Android (Jetpack Compose) 原生映射 | iOS (SwiftUI) 原生映射 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `AppPage` | `title`, `description`, `children[]` | `LazyColumn` 垂直容器 + `TonePageHeader`（外边距 `16.dp`，节间距 `24.dp`） | `ScrollView` + `LazyVStack(spacing: 24)` + 原生 NavigationTitle |
| 2 | `SplitMasterDetail` | `children[0..1]` | 手机竖屏自动折叠为**主视图 → 推入详情页 / BottomSheet**；平板大屏（`≥ 768dp`）走 `7:5` 双栏 `Row` | 手机走 `NavigationStack` 推入或 `.sheet`；iPad 走 `NavigationSplitView` / `7:5` 双栏 |
| 3 | `TabsContainer` | `children[]`, `props.defaultActiveTab` | 无底槽 `floating` 分段切换条（锁定宽/高防偏移）+ 顶对齐内容面板 | 定制无底槽分段导航条 + 顶对齐内容区（切换零高度抖动） |
| 4 | `PropertyDrawer` | `binding.ontology_uri`, `items[]` | 实心 `bgElevated` 键值属性卡（PSP 掩码字段统一渲染 `••••`）；长列表收拢入 `ModalBottomSheet` | 实心 `bgElevated` 键值描述列表（`LabeledContent` 风格）或 `.sheet` 详情抽屉 |
| 5 | `MetricStrip` | `items[]` / `binding.metrics`（`sum/avg/count/min/max`） | 横向可滚/双列网格 KPI 实心卡；数值 `tabular-nums` + 语义变化趋势 | `LazyVGrid` 2 列实心 KPI 卡片；`.monospacedDigit()` 等宽数字 |
| 6 | `ChartBlock` | `chart.chart_type`（9 种）, `x/y_field_key`, `data[]` | 专属 `ToneChartCanvas`（Compose `Canvas` 矢量绘制 + 触摸十字线与读屏摘要） | **Swift Charts** 原生渲染 + 自定义 `Canvas`（矩阵热力/漏斗/仪表盘） |
| 7 | `DataGridBlock` | `binding.ontology_uri`, `columns[]`, `rows[]` | 手机竖屏默认**紧凑记录卡列表 + 顶部搜索排序条**，一键切换横向滚动冻结首列表格 | 手机竖屏默认**结构化列表行 + 搜索排序**，支持切至横向滚动表视图 |
| 8 | `KanbanBlock` | `binding.group_by_field_key`, `columns[]` | `HorizontalPager` 泳道分页（顶部泳道指示胶囊，单页单列聚焦，严禁小屏硬挤 3 列） | 水平分页 `TabView` / `ScrollView(.horizontal)` 配合 `.scrollTargetBehavior(.paging)` |
| 9 | `FilterBarBlock` | `binding.filter_fields[]`, `items[]` | 横向可滚筛选 Chip 栏（高度 `≥ 48dp` 触控热区）+ 点击弹 BottomSheet 选值 | 横向 `ScrollView` 筛选胶囊（`≥ 44pt` 热区）+ `.popover` / `.sheet` 筛选器 |
| 10 | `FormBlock` | `binding.form_fields[]`（`text/number/select/textarea/checkbox/date`） | 原生表单字段组（字号 `≥ 16sp`、IME 保护、字段级校验人话提示、单一主提交按钮） | 原生 `TextField`/`Picker`/`Toggle`/`DatePicker`（`≥ 16pt`、IME 保护、字段级校验） |
| 11 | `DiffReviewBlock` | `action.context_fields[]`, `items[{before, after}]` | `bgElevated` 变更行列表：`before` 删除线次墨 + `→` + `after` 主墨（禁止大块红绿底） | 同结构变更行列表，支持 VoiceOver 朗读「由 X 变更为 Y」 |
| 12 | `ApprovalActionCard` | `riskLevel`, `scope[]`, `parameters[]`, `action.action_uri` | 高层级 `bgElevated` 审批卡 + 可选备注输入 + **单一主操作「批准」+ 危险描边「拒绝」**；执行返回 `pending_approval` 时展示跳转到 `fdb://<space>/approvals/approval/<id>` 的按钮 | 同构原生审批卡；点击批准/拒绝触发触觉反馈（`UINotificationFeedbackGenerator`），调用 `POST .../actions/{type}/execute` 或 `POST /api/v1/approvals/{id}/decide` |
| 13 | `ExportDocButton` | `action.format`, `action.paper_size` (`A4`/`Letter`) | 实心/次级操作按钮 + 导出进度状态行 → 完成后调 Android `ShareSheet` / 系统文件预览 | 操作按钮 + 进度反馈 → 完成后调 `UIActivityViewController` / `QuickLook` 预览 |
| 14 | `RunAgentButton` | `action.action_uri`, `action.context_fields[]` | 单一主动作触发 `action://` 或 Agent 运行，按钮内嵌锁宽加载态 + 状态/审批跳转反馈区 | 同构触发按钮（锁宽零抖动）+ `running / dry_run / pending_approval / succeeded / error` 状态反馈 |

### 3.2 9 种标准图表（Tone UI L3 Charts）原生映射与色板规则

统一使用 `tone-tokens.json` 的 `colors.charts` 色板（`chart1..chart8`、`chartSeq1..5`、`chartDivNeg/Mid/Pos`），空数据时统一展示虚线中性空态卡（「暂无可展示的图表数据」）。iOS 端对高密度时序数据通过 `ToneChartLTTB` 执行单遍 `O(N)` LTTB 降采样，并保留 Apple Audio Graph 无障碍语义：

| # | `chart_type` | Android Compose 实现 | iOS SwiftUI 实现 | 移动端交互约定 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `LineArea` | Compose `Canvas` 折线 + `0.14` 面积填充 | Swift Charts 向量化 `LinePlot`/`AreaPlot`（iOS 18）+ `ToneChartLTTB` 降采样 | 触摸拖动十字准星吸附最近数据点并显示等宽数值浮标 |
| 2 | `Bar` | Compose `Canvas` 圆角柱状图（`rx=4dp`） | Swift Charts `BarMark`（圆角 `4pt`） | 超 6 项支持水平滑动或自动转为水平条形 |
| 3 | `Combo` | 双轴 `Bar` + 叠加折线 `Canvas` | Swift Charts `BarMark` + `LineMark` | 左轴主量、右轴比率，图例顶置清晰区分 |
| 4 | `Donut` | `Canvas` `drawArc`（中心总计 + 下方列表图例） | Swift Charts `SectorMark(innerRadius: .ratio(0.62))` | 中心 `tabular-nums` 总计，下方列出各项与百分比 |
| 5 | `Funnel` | 对称梯形分段 `Canvas` + 阶段转化率标注 | 自定义 `Shape` 漏斗路径 + 右侧等宽数值 | 竖向排列，适配手机窄屏 |
| 6 | `Heatmap` | 日历/时间序列色阶格（`chartSeq1..5`） | `LazyHGrid` 色阶格（`chartSeq1..5`） | 支持横向滚动与点击单格查看当日值 |
| 7 | `MatrixHeatmap` | 二维行列矩阵 `Canvas`（`chartSeq1..5`） | 二维 `Grid` / `Canvas` 矩阵热力图 | 首列/首行粘性固定，支持双指不失真缩放或横向滚动 |
| 8 | `RadialGauge` | `270°` 或半圆弧进度仪（`Canvas`） | `Circle().trim` / `Gauge` 弧形仪表 | 中心大字 `tabular-nums` 百分比 + 目标阈值线 |
| 9 | `BreakdownBar` | 水平堆叠占比条（`rounded pill`）+ 下方图例 | 水平 `GeometryReader` 分段堆叠条 + 图例 | 单条高度 `10dp/pt`，段间 `2dp/pt` 间隙防粘连 |

---

## 4. `ui-manifest` 移动端 `platforms` 降级规则

服务端 `GET /api/v1/extensions/ui-manifest` 覆盖 **12 个标准槽位**（`nav.workspace`、`nav.operations`、`view.route`、`space.rightPanel`、`space.previewTab`、`space.fileBadge`、`space.fileAction`、`resource.drawer`、`hub.toolRenderer`、`hub.contextProvider`、`command.provider`、`settings.opsSection`）。移动端消费规则如下：

1. **L1 声明式积木（`render_tier == "l1_block"`）与动态拉取（`tone_ir_endpoint`）**：只要通过本地 Tone IR 安全校验且未在 `meta.platforms` 中显式排除 `"mobile"`，100% 原生渲染（零 WebView 开销），并由 `DynamicToneIRSlotController` 支持实时拉取 `tone_ir_endpoint` 与 `ToneIRActionDispatcher` 动作回写。
2. **`trusted_esm` 与 L2/L3 外部 iframe（`render_tier == "trusted_esm" | "l2_iframe" | "l3_iframe"`）**：
   - 在未声明 `meta.platforms` 或不含 `"mobile"` 时，按 `meta.mobile_fallback.mode`（`MobileFallbackMode`，见 `Sources/FDBCore/Models/UIManifestModels.swift` 与 `Sources/ToneIR/Manifest/SlotDegrader.swift`）执行确定性降级：
     - `"tone_ir_compact"`（`MobileFallbackMode.toneIRCompact` 枚举值，并非独立槽位载荷字段）：将非 L1 / `trusted_esm` 槽位路由至声明的 `tone_ir_endpoint`、内嵌 `meta.tone_ir` 或默认路径 `/api/v1/ext/routes/<slug>/mobile/summary` 进行原生 Tone IR 渲染；
     - `"hide"`（默认对 `settings.opsSection` 等纯运维重面板）：在导航与入口列表中直接隐藏；
     - `"summary_card"`（如 Office WOPI 复杂表格编辑）：展示原生 Tone 摘要卡片，说明原因并提供受 `allowed_entry_origins` 校验的「在浏览器中打开」按钮（iOS 经隔离 `SFSafariViewController` 打开，绝不在 App 内加载未授权页面）。
   - 严禁加载任意非标准槽位名或未通过 `ValidateUIEntryURL`（拒绝 `http:`、`javascript:`、`data:`、`..` 路径穿越）的 `entry_url`。

---

## 5. 企业白标（`BrandPalette`）与个人皮肤 JSON 运行时换肤协议

严格遵循 `ADR-0005 §2.1` 第三物种（**纯外观声明式 JSON，零可执行脚本**）：

1. **双层优先级叠合**：
   `Tone UI v1.3 Base Tokens` ← **企业白标（`GET /api/v1/brand` -> `BrandConfig.palette`，管理员管控）** ← **个人皮肤覆盖（用户本地偏好：`light | dark | system` + 合规预设色板，严禁覆盖企业法定品牌名与安全红线）**。
2. **完整支持 `BrandPalette` 10 个合法色槽**（与 `web/src/lib/brand.ts` 一一对齐）：
   - `canvasLight` / `canvasDark` → 覆写 `bg`、`canvasBase`
   - `surfaceLight` / `surfaceDark` → 覆写 `bgSurface`、`bgCard`
   - `borderLight` / `borderDark` → 覆写 `border`
   - `accentColor` / `accentColorDark` → 覆写 `accent`、`accentSolid`、`primary`（并自动计算 WCAG AA `≥ 4.5:1` 对比度，动态选择 `inkOnPrimary` 为 `#ffffff` 或 `#09090b`！）
   - `inkMutedLight` / `inkMutedDark` → 覆写 `inkMuted`
3. **运行时安全校验、Zero-FOUC 启动与 120Hz 流式排版**：
   - 解析 `brand.json` / 个人皮肤 JSON 时，所有颜色字段必须通过与 `server/internal/core/brand/inject.go` 同构的白名单正则（`^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$` 或 `^(oklch|rgb|rgba|hsl|hsla)\([0-9a-zA-Z.,%\s/+-]{1,64}\)$`），非法值静默回退至默认 Tone Token；
   - 对比度熔断：若白标 `accentColor` 与底色对比度 `< 3.0:1`（大控件）或正文文字与画布对比度 `< 4.5:1`，自动调暗/调亮至达标或回退默认墨色，防止客户误配导致界面不可读；
   - **Zero-FOUC 冷启动**：iOS 通过 `Assets.xcassets` 内确定性 Tone UI v1.3 `AppIcon`（Light/Dark/Tinted）与 `LaunchBackground` 色板，配合按 `serverId` 同步读取的 `BrandConfig` / `ColorModePreference`，首帧即渲染对应明暗 `bg`，杜绝暗色模式冷启动白屏闪屏；
   - **120Hz 流式 Markdown 排版**：AI 对话流经独立 `StreamingTurnBuffer`（`8.33ms` 帧合并）驱动 `O(1)/token` `StreamingMarkdownAccumulator` 与 `ToneMarkdownParser` / `ToneMarkdownView`（已闭合块永久冻结，原生渲染标题、引用块、无序/有序列表、分隔线、可复制围栏代码块、横向滚动 GFM 管道表格、内联媒体与段落），保证 ProMotion 120Hz 下零历史气泡重排。

---

## 6. 机器可执行静态机审规则集（`TONE-MOBILE-001` .. `TONE-MOBILE-012`）

以下 12 条规则在 `fdbase/ios` CI 中通过 `scripts/check-ios-constitution.py` 与 `scripts/check-ios-repo.py` 强制执行（任何 `ERROR` 级别直接阻断合码）：

| 规则 ID | 级别 | 检查目标 | 违规判定条件（双端静态扫描） |
| :--- | :---: | :--- | :--- |
| **`TONE-MOBILE-001`** | `ERROR` | 禁止硬编码色值 | 业务 UI 代码出现字面量 `Color(0x...)`、`Color(red:...)`、`UIColor(...)`、`#RRGGBB`（仅 `ToneTokens.kt` / `ToneTokens.swift` Codegen 文件豁免） |
| **`TONE-MOBILE-002`** | `ERROR` | 最小字号硬底线 `≥ 12sp/pt` | Compose `.sp` 值 `< 12` 或 SwiftUI `.font(.system(size: < 12))` / `.caption2` 小于 12pt 的字号硬编码 |
| **`TONE-MOBILE-003`** | `ERROR` | 禁止原始错误直透 UI | Toast / Snackbar / Alert / Banner / Text 状态绑定中直接引用 `err.message`、`e.localizedMessage`、`error.localizedDescription` 或 `"HTTP $code"`（仅 `*.l2.*` / `ToneL2Disclosure` 诊断模块豁免） |
| **`TONE-MOBILE-004`** | `ERROR` | 禁止静息无限动画 | 非显式加载/录音进行态视图中出现 `rememberInfiniteTransition`、`RepeatMode.Restart/Reverse` 或 `.repeatForever(...)` |
| **`TONE-MOBILE-005`** | `ERROR` | 禁止非媒体滥用毛玻璃 | 非 `MediaOverlay` / `PhotoViewer` / `VideoOverlay` 组件中调用 `.ultraThinMaterial`/`.thinMaterial`/`.glassEffect()` 或 Android `Modifier.blur()` / `RenderEffect.createBlurEffect` |
| **`TONE-MOBILE-006`** | `ERROR` | 最小触控热区守卫 | 可点击按钮/IconButton/Row 显式限定尺寸 `< 48.dp`（Android）或 `.frame(minWidth/minHeight < 44)`（iOS） |
| **`TONE-MOBILE-007`** | `ERROR` | 禁止多段机器点号串烧与 L0 禁词 | L0 字符串资源（非 `*.l2.*` / `*.dev.*`）包含 `localhost`、`127.0.0.1`、`SPKI`、`JWKS`、`PKCE`、`PG17`、`Sidecar`、`Acme`、`Lorem` 或 3 段以上 `·` 拼接 |
| **`TONE-MOBILE-008`** | `ERROR` | 强制 G² 连续圆角 | iOS UI 代码出现 `.cornerRadius(`（已废弃且非连续圆角）或 `style: .circular`（圆形头像 `Circle()` 除外） |
| **`TONE-MOBILE-009`** | `ERROR` | 禁止卡片套卡片与粗左彩条 | `ToneCard` 内部直接嵌套 `ToneCard`；内联提示卡出现 `3.dp`/`4.dp` 彩色左竖条修饰 |
| **`TONE-MOBILE-010`** | `WARN` | 数值等宽数字 | KPI、金额、表格数值与倒计时 `Text` 缺少 `.monospacedDigit()`（iOS）或 `fontFeatureSettings = "tnum"`（Android） |
| **`TONE-MOBILE-011`** | `ERROR` | 纯图标无障碍语义 | 无文本 `IconButton` / `Button` 缺少非空 `contentDescription`（Android）或 `.accessibilityLabel(...)`（iOS） |
| **`TONE-MOBILE-012`** | `ERROR` | Tone Tokens 漂移与生成锁 | `ToneTokens.swift` 与 `contracts/tone-tokens.json` 经 Codegen 校验产生 diff 时直接失败 |
