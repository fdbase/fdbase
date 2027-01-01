---
description: 对标 zai-org/ZCode 六大核心域及百倍优化专项（GPUI 动效工艺、桌面原生微交互、零摩擦配置与 FDBase 反超设计）的逐帧工程参数与机理对照附录；承接 ZC-01–ZC-33 实现细节查证前必读。
---

# ZCode 逐帧学习技术对照附录（`docs/investigations/zcode-frame-by-frame-study.md` · L2）

> **关联任务书**：[ZCODE_DESKTOP_POLISH_TASKS.md](../ZCODE_DESKTOP_POLISH_TASKS.md)（`ZC-01`–`ZC-33`） · **视觉规范**：[visual-language.md](../design/visual-language.md) · **桌面宪法**：[apps/NSH/AGENTS.md](../../apps/NSH/AGENTS.md)
> **调研口径**：基于 `zai-org/ZCode` 与 FDBase 仓内源码纯只读逐帧核验，仅记录已实锤的数值、状态机、源码路径与架构取舍；零个人绝对路径、零外部缓存路径、零凭据。

---

## 1. 色彩对比度实测修复与视觉/排版参数表

### 1.1 FDBase `apps/NSH/theme.json` WCAG AA 实测缺口与校准方案

| 主题 | Token | 现状值 | 实测对比度（最差表面） | 合规性 | 建议校准值 | 校准后对比度（全表面） | ZCode 对标基准（`ZCode: packages/ui/src/styles.css`） |
| :--- | :--- | :--- | :--- | :---: | :--- | :--- | :--- |
| Light | `ink-tertiary` | `#888888` | `3.22:1`（`sidebar`）/`3.54:1`（`background`） | FAIL | `#666666` | `5.22–5.74:1` | `--color-remote-foreground-muted: #595959` |
| Dark | `ink-tertiary` | `#6E6E6E` | `3.12:1`（`popover`）/`3.55:1`（`background`） | FAIL | `#8E8E8E` | `4.86–5.52:1` | `--color-remote-foreground-muted: #b3b3b3` |
| Light | `cobalt` | `#0B7FFF` | `3.48:1`（`sidebar`）/`3.82:1`（`background`） | FAIL | `#0066DD` | `>= 5.0:1` | `--color-icon-blue`（全表面 `>= 4.5:1`） |
| Light | `added` | `#1E8A3E` | `4.01:1`（`sidebar`）/`4.41:1`（`background`） | FAIL | `#166B32` | `>= 5.8:1` | `--color-success-surface-foreground: #166b32` |
| Light | `destructive` | `#E03131` | `4.10:1`（`sidebar`）/`4.25:1`（`surface`） | FAIL | `#C92A2A` | `>= 5.1:1` | `--color-destructive-surface-foreground: #b42020` |

### 1.2 ZCode 表面层次与语义成对 Token 规律

| 层次维度 | Zai Light（`ZCode: packages/ui/src/styles.css`） | Zai Dark（`ZCode: packages/ui/src/styles.css`） | FDBase NSH 落地准则 |
| :--- | :--- | :--- | :--- |
| **结构层 Chrome** | `sidebar #f0f0f0` → `background #f8f8f8` → `header/panel #ffffff` | `sidebar/background #161616` → `header/panel #202020` → `card/popover #2b2b2b` | 浅色靠亮阶差、深色靠暗阶抬升；保持 `chat-agent: transparent` 无气泡助手正文 |
| **语义反馈双层** | `success #eaf7ee/#166b32`、`warning 12%/#914e00`、`destructive 10%/#b42020` | `success 16%/#87d9a4`、`warning 16%/#ffa159`、`destructive 16%/#ff8585` | 禁止组件内手写 ad-hoc alpha，surface 与前景成对绑定满足 `>=4.5:1` |
| **阴影与投影** | `--shadow-composer-soft: 0 1px 3px rgb(0 0 0 / 4%), 0 6px 18px rgb(0 0 0 / 4%)` | 暗色无强底边投影（`0 0 #0000`） | 收敛 `apps/NSH/nsh.json` `tone-s/m/l`（现状 `0.24/0.36/0.50` 过重）至 `0.06–0.08`/`0.14`/`0.22` |
| **圆角递减** | `2xl → xl → lg → md → sm` 按嵌套层数递减，禁裸 `rounded` / 任意像素 | 菜单壳 `rounded-lg` + 项 `rounded-md` + `gap-0.5` | 统一 `src/ui/Tone*.tsx` 至 `theme.json` 语义阶梯（`6/10/12/16/22`），满足 `R_in = max(6, R_out - pad)` |

### 1.3 Assistant Markdown 阅读字阶与字号缩放契约

| 元素 | ZCode 规范（`ZCode: docs/assistant-message-markdown-type-scale.md`） | FDBase `apps/NSH/src/ui/markdownPreset.ts` 落位 |
| :--- | :--- | :--- |
| **缩放基线** | 仅调 `--ui-font-size`（默认 `14px`），禁改 `html` 根字号；禁业务写 `text-[13px]` | 复用 `apps/NSH/src/lib/typography.ts` `BASE_TEXT_SCALE`；清除 `views/agent/`（21 处）与 `views/bots/`（15 处）硬编码 `text-[11px]` 回归 `text-xs`（`>=12px`） |
| **正文与标题** | `leading-[1.75]`、`h1:+4px`、`h2:+2px`、`h3..h6:base`（`h5 medium`/`h6 normal`）、**`strong: font-medium`** 防中文黑体发糊 | `paragraph: leading-[1.72]`、`heading1: text-xl`、`heading2: text-lg`、`heading3..4: text-base font-semibold`、`strong: font-medium` |
| **代码与引用** | 行内 `font-mono text-ui-sm` 胶囊；代码块推迟流式高亮防竞态；`blockquote` 左 2px 细线；有序列表 `list-inside` 防裁切 | 保留 `tool_trace` 围栏拆分，普通代码围栏交还 `<TextView options={{ streaming }}>` 原生 `syntax.*` 着色与 `codeBlockActions`；`Chat`/`Bots`/`FilesView` 三处共用同一 preset |
| **链接与 CJK** | 常态 `icon-blue no-underline`，悬停 `decoration-dotted underline-offset-4`；`.text-wrap-phrase` 防孤字断行 | `link: text-cobalt` + `textDecorationStyle: "dotted"`；数值统一 `tabular-nums` |

### 1.4 FDBase NSH 已有视觉基建（保留固化）与毛刺分布盘点

- **应保留固化的 NSH 原生优势**：`apps/NSH/src/ui/motion.ts` 原生 Apple `G2` 连续曲率与全仓 **0 处 `transition-all`**；`ToneSegmented` 基于 `nsh/base` `Tabs` 的 GPUI `spring_move`；`ToneDialog` / `CommandPalette` 临界阻尼 `spring(420, 34)`；`ToneInput` 内置中文 IME `onCompositionChange`；`LocaleTransitionEffect` 支持 `reduceMotion()` 与 WGSL GPU 过渡；`apps/NSH/theme.json` 已将 `chat-agent` 设为 `transparent`（无气泡直出助手正文）。
- **`text-[11px]` 违规分布实测**：全仓生产代码共 **64 处**（`views/agent/` **21 处**、`views/bots/` **15 处**，`src/ui/` 与 `src/shell/` 为 **0 处**）。`typography.ts` 的 `BASE_TEXT_SCALE` 仅缩放 `text-xs`–`text-3xl`，硬编码 `text-[11px]` 既跌破 `12px` 底线又拒绝随 `uiFontSize` 缩放（`ZC-14`）。
- **Fill-OR-Border 破戒点实测**：`ReasoningBlock.tsx`、`ToolGroupBlock.tsx`、`ModelSelectorPopover.tsx` 搜索框均同时叠加 `bg-tint-field border border-border`，需在 `ZC-04`/`ZC-15` 净化为单一填底或左 2px 语义竖条。

### 1.5 高频组件视觉与几何参数速查

| 组件 | 关键视觉与几何规范 | 对应任务 |
| :--- | :--- | :---: |
| **`ModelSelectorPopover`** | 外框 `rounded-lg (12px)` + 内边距 `p-1.5 (6px)` → 内部选项 `rounded-sm (6px)`（严格同心圆角）；搜索框纯 `bg-tint-field` 去描边 | `ZC-15` |
| **`ReasoningBlock`** | 收起态单行高度 `<= 32px` 实时显尾词；展开正文 `max-h-[220px]` 纯文本滚底；计时降频至 `250ms` 并停表 | `ZC-04` |
| **`ToolGroupBlock` / 专卡** | Execute 输出限高 `max-h-[110px]`（约 5 行）；失败态左 2px `bg-destructive` 竖条或 Error-first 置顶块，无冗余外框线 | `ZC-04` |
| **`ToneScrollFade`** | 顶/底 `18–24px` 绝对定位 `pointerEvents="none"` 线性渐变层，仅在对应方向存在溢出时 `120ms` 淡显（禁 `maskImage`） | `ZC-25` |

---

## 2. 流式帧合批算法与动效曲线参数对照表

### 2.1 流式剖析与零拷贝渐显核心参数（吸收算法，不抄 DOM 壳）

| 模块 | ZCode 源码位置 | 核心常量与数学公式 | FDBase NSH（GPUI）落地方案 |
| :--- | :--- | :--- | :--- |
| **SSE 帧分桶与平滑** | `ZCode: packages/stream-animate/src/server/frameForecast.ts` | `WINDOW_MS = 200`（12/24 帧滑窗）、`EMA_ALPHA = 0.32`、尖峰钳位 `max(1, p85*1.35, median*1.8)`、`TREND_DAMPING = 0.78` | 仅吸收突刺平滑与帧合并思想，不引入离线预测实验台。 |
| **跨帧浮现时钟** | `ZCode: packages/ui/src/components/ai-elements/message.tsx` | `REVEAL_FIRST_WINDOW_MS = 30`、`REVEAL_PAUSE_MS = 300`、`lag = clamp(max(6*perUnit, 1.5*gap), 80ms, 250ms)`、`REVEAL_MAX_INTERVAL_MS = 40`、`REVEAL_MAX_DELTA_CHARS = 600` | 将 `zcodeChatModel.ts` 悬空的 `createDeltaCoalescer` 升级为 **Scroll-Aware 自适应合批器（跟底 `16–24ms` / 离底 `80ms`）**，全量接入 `agentState.ts` 与 `BotsView.tsx`，完成/取消/切会话强制 `flush()+dispose()`。 |
| **增量护栏（防闪屏）** | `ZCode: docs/streaming-markdown-reveal.md` | 仅 `next.startsWith(prev)` 且增量 `<= 600` 为 live 追加；历史回填/切会话整段 `settled` 零动画 | 在 `motionPresets.ts` 为 `createMessageEnterMotion(enabled)` 增门控，结合会话级 `seenMessageIds` 覆全卡片防历史/滚动重播（`ZC-05`/`ZC-14`）。 |
| **后台暂停教训** | `ZCode: docs/performance/hidden-document-motion-pause.md` | **已于 2026-11-03 撤回**切后台全局 `animation: none`（回前台会触发动画重建破坏生命周期） | 组件级响应 `windowActive` 停表 + 全循环动效 `frameRate: 30`，不做全局 `animation: none` 覆写（`ZC-31`）。 |

### 2.2 微交互时长与曲线对照

| 交互场景 | ZCode 源码参数 | FDBase `apps/NSH/src/ui/motion.ts` 现状与补齐 |
| :--- | :--- | :--- |
| **按钮与基础态** | `button.tsx` 显式禁 `transition-all`（大窗 resize 拖垮主线程），仅用 `transition-colors` | 全仓保持 0 处 `transition-all`；`ToneButton` 移除 `opacity-70` 改锁宽 30Hz Spinner；`<ToneCopyButton />` 固定槽 `140ms` 微弹（`ZC-31`） |
| **浮层进出场** | Dialog/Popover/Menu `duration-100`、`fade-in-0 + zoom-in-95`；四向位移防穿帮 | `directionalPopupClasses(placement)`（`±4px`, `150ms [0.22,1,0.36,1]`）+ `onPosition` 翻转同步；`ToneDialog` 补 `initial` 零闪屏；`ToneTooltip` 延迟 `320ms`（`ZC-15`/`ZC-31`） |
| **折叠与面板展开** | 工作流四档 `120/160/200ms`；显式开关保留过渡 vs 拖拽零过渡 + 内部锁宽防折行 | 对话流折叠改用 GPUI 原生 `<Collapsible reveal revealSpring(420, 34)>` + `MOTION.chevron 150ms`（禁对话流调全局 `animateAgentLayout`）；侧栏/`ContextDock` 显式开关 `180ms` vs 拖拽 `0ms`（`ZC-04`/`ZC-17`） |
| **流式光标与指标** | `smooth-metric-value.tsx` EMA `alpha=0.35`、`MAX_SMOOTH_ANIMATION_MS=900ms`；`reduced-motion` 直落终态 | `<StreamWaitingRow />`（`1400ms frameRate:30`）→ 首字 `140ms` → `<StreamingCaret />`（`850ms frameRate:30`）；`animateLayout` 补 `reduceMotion()` 守卫；数值强约束 `tabular-nums`（`ZC-02`/`ZC-31`） |

### 2.3 ZCode 第四代流式浮现机制拆解（吸收时钟内核，不搬 DOM 壳）

ZCode 在撤回三代维护 `visibleText`（逐帧改文本长度导致高度不断变化并撞进 `ResizeObserver` / 虚拟列表测高）后，在 `ZCode: docs/streaming-markdown-reveal.md` 与 `ZCode: packages/ui/src/components/ai-elements/message.tsx` 确立了四条工程铁律：

1. **零第二份正文**：DOM 文本自第一帧完整落位，仅以 `opacity` 表达书写节奏，零 rAF、零 timer；NSH GPUI 无 HTML/rehype 管道，故直接吸收其「不造滞后文本副本 + Scroll-Aware 帧合批 + 原生 `<TextView options={{ streaming }}>` + 终态立刻 flush 落定」内核。
2. **光学曲线标定**：急起曲线 `cubic-bezier(0.16, 1, 0.3, 1)` 配 `180ms` 在首帧（30ms）即达 69% 不透明、仅 2 帧渐变，肉眼无感；`300ms + ease-out` 可在 30ms 帧率下保持 7 帧 `<90%` 不透明，在 60–300 单元/秒下观感恒定。
3. **跨帧封顶防积压**：`lag = clamp(max(6 * perUnit, 1.5 * gap), 80ms, 250ms)` 与 `interval = min(40ms, available / count)`，避免无封顶队列在快模型千字输出时产生数十秒尾延迟；停顿超 `300ms` 不拉低速率 EWMA。
4. **Block 级增量护栏**：仅 `next.startsWith(prev)` 且增量 `<= 600` 视作 live 流式增量；已提交块保留 16 个历史对照且旧尾巴容差 `<= 8` 非词字符，彻底根除切会话与历史回填闪烁。

---

## 3. NSH 原生闲置能力清单与桌面壳架构勘误

### 3.1 NSH v0.12 SDK 已就绪但当前闲置/欠用的 7 项核心壳层原生能力

核验 `apps/NSH/src/.nsh/types/nsh/{base,desktop,types}.d.ts` 确认以下原生能力可直接启用，严禁重复手写 JS 补丁（二轮新挖出的 7 项流式/动效/交互闲置原生 API 另见第 7.1 节）：

| NSH 原生能力 | SDK 能力事实 | FDBase 当前现状与缺陷 | 落地落位（任务） |
| :--- | :--- | :--- | :--- |
| **`ResizablePanelGroup` / `ResizablePanel`** | GPU 原生零 JS 往返 60fps 拖拽、双击复位、键盘调宽、`fixed`/`visible` | `AgentWorkbenchView`（264/440px）、`WorkspaceView`、`BotsView`（272px）全部写死栏宽 | 三大视图全面启用，持久化比例、磁吸折叠、主对话栏 `>=360px`（`ZC-17`） |
| **`<TitleBar>` 自动安全区** | 原生自动避让 macOS 红绿灯、全屏显隐动画与平台窗控 | `WorkbenchShell.tsx` 在 `zenMode` 下直接卸载 `TitleBarChrome`，导致窗口不可拖动且无退出入口 | 不搬 Electron `DesktopTopOverlay` / zoom 补偿；Zen 模式保 `h-7`（28px）透明 `<TitleBar>`（`ZC-17`） |
| **`CommandItem.shortcut` & `checked`** | 原生支持右侧键帽与激活勾选态 | `CommandPalette.tsx` 19 条命令全部未传，且 `filterable={true}` 误杀远端正文命中 | 切 `filterable={false}`，接入 `WORKBENCH_COMMANDS` 键帽、MRU 与 `>`/`#`/`@` 定域（`ZC-08`） |
| **`<Popover>` 锚定浮层** | 脱离文档流、`placement`/`onPosition` 与外部点击关闭 | `TitleBarChrome` 已用，但 `ZCodeComposer` 用普通 `<If>` 渲染模型与 `@` 面板致对话区猛跳 `~300px` | 迁移 `ModelSelectorPopover` 与 `@mention` 至方向感知原生 `<Popover placement="top">`（`ZC-15`/`ZC-31`） |
| **`<ContextMenu>` 原生右键菜单** | 已在 `WorkspaceContextMenu.tsx` 验证可用 | `ThreadSidebarPane` 无右键菜单，非选中行无法重命名/置顶/删除 | 接入会话行原生 `<ContextMenu>` + 非选中行 Hover 快捷操作（`ZC-08`） |
| **`<Window>` 生命周期回调** | 原生提供 `onBoundsChange`、`onFocusChange`、`onModeChange`、`progress` | `main.tsx` 均未接线，无法响应窄屏、失焦停表与未读同步 | 驱动非破坏性窄屏退让、焦点未读状态机、失焦停表与 Dock 进度（`ZC-17`/`ZC-31`/`ZC-33`） |
| **`<TextView>` 原生高亮 & `Input.onPaste`** | 原生 `syntax.*`、`codeBlockActions`；`PasteEvent` 含 `files`/`uris`/`tooLarge`/`html` | `MessageRichBlocks` 手工切代码块失高亮；`ZCodeComposer` 未接 `onPaste` | 代码块交还 `<TextView>`（`ZC-03`）；Composer 接入富粘贴分流（`ZC-07`） |

### 3.2 桌面壳与导航实测勘误与关键状态机

1. **窄屏二级退让阈值对照**：ZCode（`ZCode: packages/ui/src/app-shell/WorkspaceShellLayout.tsx`）采用对话区 `<480px` 折叠 Side Pane、`<360px` 折叠 Sidebar + `300ms` resize idle 防抖；FDBase 结合 `minSize` 下探至 `760×560`，在 `<960px` 派生 `effectiveSidebarMode = "rail"`、`<820px` 自动收缩次级栏，**绝不覆写**用户持久化的 `sidebarMode`。
2. **`Sidebar` 红点归属缺陷**：`apps/NSH/src/shell/Sidebar.tsx` 现将 `meeting_detected` 等全部 `notificationDot` 亮在 `agent` 上且未消费 `botAttentionDots()`；`ZC-08` 锁定按域隔离（`agent` 仅审批/对话、`bots` 聚合 `botAttentionDots`、`settings` 承接会议）。
3. **跨进程/冷启动深链代际守卫**：借鉴 `ZCode: packages/desktop/src/app-control-navigation/CONTRACT.md`，在 `store.ts` 引入单调 `navigationGeneration` 与 15s `pendingDeepLink` 队列；冷启动未就绪暂存，就绪前若用户主动切页则旧深链自动作废不抢焦点（`ZC-27`）。
4. **快捷键单一事实源**：借鉴 `ZCode: packages/shared/src/shortcutCommands.ts`，在 `apps/NSH/src/lib/shortcuts.ts` 建立 `WORKBENCH_COMMANDS` 唯一真源与单一 `EscapeDismissStack` 5 层仲裁栈，统一 `⌘[`/`⌘]` 历史后退前进、`⇧⌘[`/`⇧⌘]` 上下会话、`⇧⌘F` Inspector 宽屏，清零四处硬编码 `"⌘` 字面量（`ZC-08`）。

### 3.3 会话行富状态机与「离开补记 / 回焦 CAS 自动清未读」流程

- **侧栏会话行状态优先级**（`ZC-08`）：`needs_approval`（黄点） > `running`（`runningConversationIds` 动效图标，且运行中禁止直接删除） > `failed`（红点） > `unread`（实心点）；修复 `ThreadSidebarPane.tsx` 硬截原始 UTC `updated_at.slice(11, 16)` 缺陷为本地相对时间，补齐置顶/今日/更早分组、非选中行 Hover + `<ContextMenu>` 与 `⌘/⇧` 多选批量管理（`ZC-33`）。
- **焦点未读状态机**（借鉴 `ZCode: packages/ui/src/project-sidebar/useProjectUnreadSignals.ts`，`ZC-17`）：
  1. 前台聚焦查看的会话完成回复时不亮蓝点，仅记录 `completionMarker`；
  2. `<Window onFocusChange/onModeChange>` 检测到窗口失焦或最小化期间完成回复，自动标记 `unread` 并触发 OS 通知/Dock 角标（`ZC-33`）；
  3. 用户切回窗口且仍停留在同一激活会话时，自动清除普通 `unread` 与普通通知；**`needs-you` 审批项铁律永不自动清除**。

### 3.4 快捷键单一事实源目标表（`WORKBENCH_COMMANDS`）

| 命令 ID | 快捷键 | 作用域 | 行为与对应任务 |
| :--- | :--- | :--- | :--- |
| `command_palette.toggle` | `⌘K` | `global` | 打开统一 Command Center（支持 `>`/`#`/`@` 定域、`ZC-08`） |
| `nav.back` / `nav.forward` | `⌘[` / `⌘]` | `global` | 视图浏览历史后退 / 前进（与上下会话严格区分） |
| `thread.prev` / `thread.next` | `⇧⌘[` / `⇧⌘]` | `global` | 在 `AgentWorkbenchView` 切换上 / 下一会话（`ZC-08`） |
| `sidebar.cycle` / `inspector.toggle` | `⌘\` / `⌘J` | `global` | 3 态侧栏循环（`164/60/0px`）/ 右侧检视器开关（`180ms` 显式过渡） |
| `inspector.full_view` / `find.in_chat` | `⇧⌘F` / `⌘F` | `global` | Inspector 全宽展开（`ZC-17`）/ 长对话页内 `TextView.searchMatches` 检索（`ZC-33`） |
| `composer.model_picker` / `effort.cycle` | `⌘M` / `Ctrl+T` | `composer` | 打开模型选择器 / 循环切换推理强度档位（`ZC-15`） |
| `composer.mode_cycle` | `Ctrl+Shift+M` / `⇧Tab` | `composer` | 循环切换执行权限模式（`Ask`/`Guarded`/`Auto`，`ZC-06`/`ZC-12`） |
| `quick_capture.submit` / `mode` | `⌘Enter` / `⌘1..3` | `dialog` | 全局快捕窗口内直提与 `note`/`agent`/`task` 快速切模式（`ZC-08`） |
| `settings.search` | `⌘/` | `settings` | 聚焦设置页全局模糊搜索框并 2 秒高亮目标项（`ZC-27`） |

---

## 4. 对话流、工具渲染器与 HITL / 自动继续状态机对照

### 4.1 六大分类 Tool Call 渲染器与分组规则对照

| 工具类别 | ZCode 标杆行为（`ZCode: packages/ui/src/ToolCallBlocks/`） | FDBase NSH 落地规范（`ToolStepRenderers.tsx` / `ToolGroupBlock.tsx`） |
| :--- | :--- | :--- |
| **Read** | 单行不可展开，带文件/目录图标，点击 `ReadFileChip` 直达右侧预览 | 单行紧凑摘要 + `<FileTypeIcon>`，点击触发 `onInspectFile(path)` 在右侧 `ContextDock` 打开 |
| **Edit / Write** | 摘要行展示文件芯片 + 彩色 `+A -D`；单文件展开行内 Diff，多文件按文件拆子块 | 摘要行显示 `tabular-nums` `+A -D`，点击跳右侧 `DiffInspectorPane`；展开内嵌轻量 unified `<DiffView>` |
| **Search** | 按优先级提取 `parsed_cmd`/`search_query`/`pattern`/`url` 合成一句短语 | 单行语义短语，绝不平铺原始 JSON 参数 |
| **Execute / Bash** | 优先展示 `description` 或去除 `zsh -lc` 外壳命令；展开输出限 `5lh` 吸底，**上滚 8px 容差外冻结快照** | 展开内嵌 `max-h-[110px]` `<Scroll>` 视口，上滚冻结、滚回底部恢复跟随，无输出明确示「无输出」 |
| **MCP** | **Result-First**（结果置顶，`description`/`input` 收进次级折叠），剥离冗余前缀 | 结果文本/JSON 置顶，参数收进二级折叠「调用参数」，剥离 `mcp__server__` 冗余前缀 |
| **Subagent** | 严格单行摘要 + 身份头像 + 完成后左下角静态绿色勾；按 `parentToolCallId` 精确配对，`subagent_type` 三态防流式跳变；点击右侧只读下钻 | `SubagentSummaryRow` 永不内联展开子工具，点击打开只读 `SubagentInspectorPane`（`ZC-26`） |
| **连续折叠组与 Turn 收纳** | 聚合 `explore`/`run`/`change` + 连续 `reasoning`：运行中翻滚当前步（`maxPending=2`, 漂移 `>250ms` 跳帧），闭合切多维统计；外层收起为「已工作 Ns」 | `groupConsecutiveToolSteps` 覆盖 `explore/change/run`；外层 `TurnProcessCollapsible` 用原生 `<Collapsible revealSpring>`；废弃旧 `ToolTraceCollapsible`（`ZC-04`/`ZC-26`） |

### 4.2 滚动权、Checkpoint 回滚与后台 8 KiB 尾读合同

1. **纯函数滚底状态机**：`ZCode: packages/ui/src/v4/timelineScrollAnchor.ts` 确立 `following` 表达「用户滚动权」而非瞬时坐标（`BOTTOM_ANCHOR_EPSILON_PX = 48`、`1200ms` 滚动意图 TTL、`awayFromBottom` 同帧让位、排队入队不强制滚底）。FDBase 基于原生 `<List inverted>` 在 `zcodeChatModel.ts` 落地 `resolveStreamScrollFollowState` 与统一 `ScrollToBottomPill.tsx`（`ZC-02`），并联动离底 `80ms` 降频合批与 `ListRef.measureScrollPosition` 现场复原（`ZC-17`）。
2. **Checkpoint 回滚冲突预检**：借鉴 `ZCode: packages/ui/src/v4/ConversationFileRewindDialog.tsx`，`TurnFileSummaryCard` 回滚前将文件明确分为 `safeFiles`、`unsafeFiles`（`external_modified` / `checkpoint_missing`）与 `ignoredFiles`，严禁静默覆盖外部手改文件（`ZC-18`）。
3. **后台命令 8 KiB 有界尾读**：借鉴 `ZCode: docs/background-bash-output-details.md`，`BackgroundTaskOutputPane` 采用 1s 轮询（最多 1 在途请求，隐藏或 `!windowActive()` 即停）、服务端固定尾读最后 `8192 bytes`、上滚 8px 外冻结与回底立拉最新尾窗（`ZC-19`）。

### 4.3 `AskUserQuestion` 五分钟自动继续与 HITL 收敛状态机

```mermaid
stateDiagram-v2
    [*] --> HiddenGrace: 0..60s 静默等待（侧栏静态"等待确认"）
    HiddenGrace --> VisibleCountdown: 达到 60s（进度胶囊 100%→0%）
    VisibleCountdown --> FinalMinute: 达到 240s（卡片右上角 59s..1s）
    FinalMinute --> AutoResolved: 达到 300s 提交 {answers:{}}
    HiddenGrace --> Snoozed: 首次有效交互 / 关全局开关
    VisibleCountdown --> Snoozed: 首次有效交互 / 关全局开关
    FinalMinute --> Snoozed: 首次有效交互 / 关全局开关
    Snoozed --> Answered: 用户手动提交
```

- **不可越界规则**：仅普通 `AskUserQuestion` 参与自动继续；**权限审批（`HitlApprovalCard`）与计划审批（`ExitPlanMode`）永不自动继续**；首次有效交互立即幂等 `snoozed`，打开会话/滚动/程序化聚焦绝不误触发。
- **审批三合一收敛**：删除 `ChatStreamPane` 两套与 `MessageRichBlocks` 一套重复卡片，统一 `HitlApprovalCard.tsx`，补 `1/2/3` 快捷键、中文 IME 安全拒绝反馈框与 `isLive` 防滚动重播门控（`ZC-05`）。

### 4.4 FDBase 统一对话流三核复用边界与内存修正

FDBase 对话流同时承载三类运行内核，应坚持 **「数据适配层分叉、展示与交互基座 100% 统一」**：

| 运行内核 | 专有数据与控制源 | 共享基座与按需挂载边界 |
| :--- | :--- | :--- |
| **`core.chat`（服务端单人）** | PG17 SSOT + SSE 流 + `/api/v1/approvals/{id}/decide` | 共享 `zcodeChatModel.ts`、`ReasoningBlock`、`ToolGroupBlock`、`HitlApprovalCard`、`ScrollToBottomPill`、`StreamRecoveryBanner`、`ZCodeComposer` |
| **`core.bots`（服务端多 Bot 房间）** | 多 Bot 并发 `streamingReplies[]` + `@mention` 路由 + 定时触发（带预检） | 废弃旧 `ToolTraceCollapsible`，统一委托 `ToolGroupBlock`；保留右侧同事抽屉（支持 Bot 专属 `model` 与真实 PG17 MCP/`MemoryHub`） |
| **Local Edge Harness（本机 Rust）** | 零 IPC `fdbase-nshm` + `cap-std` + Worktree + 本地权限审批 | 按需挂载右侧动态 `ContextDock`（Diff Stage/Revert + 终端 + Worktree + `path:line` 代码/KB 预览 + `EffectiveRuntimePane` + 后台 8 KiB 尾读） |

> **对 ZCode 内存缺陷的主动修正**：ZCode 为跨虚拟滚动保留工具展开态维护了永不释放的全局 `Map<toolId, boolean>`；FDBase 应改为**绑定会话的有界 LRU Map（上限 200 条）并在切会话/卸载时清理**，根除长会话内存增长。

---

## 5. Composer 触发边界、附件状态机与 `model-option-map` 映射表

### 5.1 触发器、多源 `@` 注册表与双通道上下文协议

| 分组 ID | 实体类型 | FDBase 现有数据源 | 检索与排序策略 | Canonical URI |
| :--- | :--- | :--- | :--- | :--- |
| `local_file` | 本机受信任工作区文件 | `nativeBridge.gitStatus` + `workspaceListDir` | 仅 `repoRoot` 非空且在 `ChatStreamPane`/本地 Harness 启用；Git 变更文件排最前 | `file://<relPath>` |
| `workspace` (`page`) | Space 文档页 | `apiClient.listWorkspaceNodes` + `search` | 空 query 显最近/顶层；有 query 本地过滤 + 150ms 防抖叠加服务端全文搜索（`AbortController`） | `fdb://page/<id>` |
| `workspace` (`table`) | Space 多维表 | `apiClient.listTables` / `workspace/nodes` | 同上，副标题展表名/列数 | `fdb://table/<id>` |
| `workspace` (`file`) | Space 文件资产 | `apiClient.listKbTree` / `search(kind="file")` | 副标题展目录与扩展名 | `fdb://file/<id>` |
| `bot` | AI 同事 / `@all` | `apiClient.listBots(spaceId)` | 本地内存即时模糊匹配（0ms）；保留行内 `@slug ` 兼容现有多 Bot 路由 | `bot:<slug>` |

- **中文输入法与触发边界**：
  1. `@` 正则升级为 `/(^|[\s\p{Script=Han}\u3000-\u303f\uff00-\uffef])(@)([^\s@]*)$/u`，允许「请总结@周报」免空格触发；汉字前缀 + `DOMAIN_LIKE_QUERY_RE`（`\S\.\S`）屏蔽邮箱误触。
  2. 句首非 composing 中文顿号 `、` 自动归一为 `/` 唤起 `SlashCommandPopover`（`Commands` + `Skills` 双分组，跨组模糊最佳匹配默认高亮，`Tab`/`Enter` 选中）。
  3. **混合渲染取舍**：因 NSH 使用原生 `<Input multiline>`，不强引 Lexical DOM；Bot 保留行内 `@slug`，重实体（Page/Table/File/本地文件）选中后清除 `@query` 并落顶部 `ContextRefChips`，发送时同步走结构化 `context_refs` 与向下兼容降级块；点击发送前必调 `InputRef.commitComposition()` 防中文吞字。
- **全窗拖放与富粘贴分流**：外层容器接入原生 `onFileDragEnter/Leave/Drop`（单 owner 计数器、区分文件附件/本地目录/网页链接）；`Input.onPaste` 消费 `files`/`uris`/`tooLarge`（明确 Toast 报超限文件名与体积）及 `html`/`text`（表格粘贴优先纯文本）；沿用 `MAX_CHAT_ATTACHMENTS = 10`、`>=15KB` 转 `clipboard-text` 芯片与 `.ts` MIME 纠偏（`ZC-07`）。

### 5.2 `model-option-map` 流水线与 FDBase 轻量化落位

ZCode `ZCode: packages/model-option-map/src/` 通过 8 个零依赖文件将 `reasoningLevel` / `maxOutputTokens` 以受限 CEL 经 RFC 7396 Merge Patch + `pathsOverlap` 写路径冲突检测合入请求体。FDBase 按架构边界轻量化拆解为三层：

| 层级 | FDBase 落位模块 | 映射与不变量 |
| :--- | :--- | :--- |
| **Server Gateway（Rust）** | `server/crates/fdbase-core/src/gateway/{catalog,domain,client}.rs` | 静态基线 + `llm_providers.model_configs_json` 稀疏 Overlay + 受控 `extra_body` 递归 Merge Patch；保护 `stream`/`model`/`messages` 与安全 Header 不可覆写（`ZC-20`） |
| **Local Edge（Rust）** | `edge-core` 适配器与 `ipc.rs` | 补通 `nativeBridge.runStart` 透传 `reasoningEffort` 并翻译为各 CLI/ZeroClaw 参数（`ZC-15`） |
| **NSH Desktop UI** | `ModelSelectorPopover.tsx` / `agentState.ts` | 只消费只读 `GatewayModelItem` 投影；**严禁展示层假补空档位**，切回 `space:default` 回落默认模型不置 `null`，按 Space 持久化偏好并叶子自愈（`ZC-15`） |

### 5.3 Composer 双形态布局、编辑态隔离与暂停队列安全网

- **失败回滚与草稿保活**：`ZCodeComposer` 发送采用草稿快照回滚；阻塞审批期间隐藏而非卸载编辑器保活草稿；`composerDraftStore.ts` 按 `chat:<id>` / `bots:<id>` 250ms 节流持久化草稿与最近 30 条相邻去重历史（首行 `↑/↓` 召回 + `stashedDraft` 暂存，不误弹 `/` 或 `@`，`ZC-06`）。
- **就地编辑与暂停队列保护**（`ZC-18`/`ZC-25`）：点击编辑历史用户消息或排队项时进入独立 `edit scope`（不覆盖原草稿，`Esc` 无损还原）；停止生成或运行报错且队列非空时，自动将队列置为 `paused` 并呈现暂停横幅，此时直接发送新消息弹出 `ToneDialog` 选择「清空队列并发送」或「保留队列并发送」。
- **偏好持久化水位与剪贴板特例**：借鉴 `ZCode: packages/ui/src/lib/composerRecent.ts`，模型与权限模式联合存储但按叶子独立自愈（模型下线不连带丢失权限设置）；表格粘贴同时带位图与文本时优先粘贴纯文本而非截图。

---

## 6. Provider 五大协议、URL 拼装、探针与重试治理矩阵

### 6.1 五大 Wire 协议与 URL 拼装修复表

| 协议 (`ProviderKind`) | 端点后缀 | `resolve_endpoint_url` 拼装规则（根治非 `/v1` 必 404 与双拼 Bug） | 鉴权与关键补齐点 |
| :--- | :--- | :--- | :--- |
| `openai` | `/chat/completions` | 路径已有 `/v\d+[a-z0-9]*$`（如 `/api/paas/v4`、`/api/v3`）直拼后缀；空路径补 `/v1`；未带 `#` 却含完整尾动作路径做幂等去重；末尾 `#` 强制原址 | `Authorization: Bearer <key>`；前端智能粘贴自动剥尾路径可还原 + 实时预览 |
| `openai_responses`（新增） | `/responses` | 同上（空路径补 `/v1`） | 补齐请求体序列化与 SSE delta/tool_call/reasoning 解析 |
| `anthropic` | `/messages` | 路径含 `/v\d+` 直拼；以 `/anthropic` 结尾补 `/v1/messages`；空路径补 `/v1` | `x-api-key` + `anthropic-version`；解耦硬编码 `budget_tokens` |
| `gemini` | `/models/{model}:streamGenerateContent?alt=sse` | 路径含 `/v1beta`/`/v1` 直拼；空路径补 `/v1beta` | **废弃 URL `?key=`** 改 `x-goog-api-key` Header；补 `systemInstruction`/`tools`/`thinkingConfig`/`thoughtSignature`/`usageMetadata` |
| `ollama` | `/api/chat` · `/api/tags` | 保持仅桌面本机模式放行 loopback 白名单 | 支持 `/api/tags` 一键拉取与 Dry-Run 三态冲突导入 |

### 6.2 双模探针错误码、流前重试与安全边界

| 治理项 | 精确规范与边界 |
| :--- | :--- |
| **双模连通性探针** | `POST /api/v1/providers/{id}/test` 默认 `mode: "chat_probe"`（15s 超时），返回 `ttft_ms`/`latency_ms`/`upstream_request_id`/`tested_model`/`error_code`（`ok \| auth_failed \| model_not_found \| endpoint_not_found \| rate_limited \| quota_exhausted \| ssrf_blocked \| timeout \| tls_error \| upstream_error`）/`http_status`/`resolved_url`（剥 query）/`remediation`；支持 3 路并发批量测速与脱敏诊断一键复制（`ZC-09`/`ZC-10`）。 |
| **流前重试引擎** | 新建 `gateway/retry.rs`：可重试瞬态码（HTTP `408/429/500/502/503/504/529`、断连、瞬态限频业务码）vs 终止码（`400/401/402/403/404`、`insufficient_quota`）；`retry-after-ms`/`retry-after` 优先（上限 60s，尊重 `x-should-retry: false`）叠加正向抖动 `[0, min(20%, 5s)]`；受 `CancellationToken` 立即打断；**首帧后绝不重放**；识别首帧前 HTTP 200 SSE error frame（`ZC-21`）。 |
| **Overlay & 克隆安全护栏** | `extra_headers_json` 禁覆写 `host`/`content-length`/`transfer-encoding`/`authorization`/`x-api-key`/`x-goog-api-key`；`extra_body` 保护 `stream`/`model`/`messages`；`clone_secret_from_provider_id` 仅同 Org `OrgAdmin` 在 `MasterVault` 服务端密文重封生成独立 `secret_id`；全量经 `netsec` 阻断内网 SSRF（`ZC-09`/`ZC-20`）。 |

### 6.3 ZCode 5 级模型规则合成 vs. FDBase 轻量 Overlay 与 3 字段配通路径

- **规则合成对比**：ZCode `ZCode: packages/provider/src/config/model-config.ts` 按 5 级叠加（88+78+59+351+36 条规则），并区分 Smart 稀疏覆盖与 Manual 冻结叶子。FDBase 在 Rust `gateway/catalog.rs` 保持**静态规则基线 + PG17 `llm_providers.model_configs_json` 稀疏 JSON Overlay + 一键恢复默认**，兼顾类型安全与低维护成本。
- **反超 ZCode 的关键缺口**：ZCode 不支持一键拉取远端 `/models`；FDBase 在 `ZC-09`/`ZC-10` 补齐 `/models/fetch`（含草稿）、智能粘贴 URL 清洗、本地 Key 前缀嗅探、3 路并发 TTFT 测速、一键启停保密与服务端安全克隆，实现 30 秒开箱反超。
- **模型角色/Bot 分工与用量口径**（`ZC-22`）：基于 `system_settings` JSONB 零新表扩展 `model_roles`（`default_chat`/`fast_auxiliary`/`compaction`/`subagent`），并打通 `BotSummary.model` 岗位绑定；用量看板合并 PG17 `llm_usage_ledger`（`by_day`/`by_provider`）与 Edge 被动采集，严格执行「**缺失配额项即隐藏，绝不画空卡**」。

### 6.4 FDBase 供应商全栈现状审计速查

| 架构层 | 源码锚点 | 已具备强底座 | 核心短板（承接任务） |
| :--- | :--- | :--- | :--- |
| **PG17 & Vault** | `server/migrations/0003_ai_gateway_and_governance.sql`、`fdbase-platform/src/vault.rs` | `llm_providers`/`llm_usage_ledger` + `MasterVault` AES-256-GCM 信封加密，永不回传明文 Key | 缺 `extra_headers_json`/`model_configs_json`/`sort_order`、MCP `disabled_tools_json`/`tool_stats_json` 与用量 `error_code`（`ZC-09`/`ZC-13`/`ZC-20`/`ZC-21`） |
| **Gateway & Routes** | `fdbase-core/src/gateway/*`、`fdbase-server/src/routes/gateway.rs` | `netsec` SSRF 防护、`CancellationToken` 中断、OpenAPI 3.1 + RBAC | 非 `/v1` 拼装 Bug、缺 `openai_responses`、Gemini 残缺与 `?key=`、缺 `ttft_ms`/安全克隆、零重试（`ZC-09`/`ZC-21`） |
| **Local Edge** | `edge-core/src/{fallback,usage_limits,credentials}.rs` | `HybridCredentialStore`、`FallbackRouter`、`UsageLimitsCollector` 零调用被动采集 | 缺设置页编辑与清冷却入口、缺 `inspectEffectiveRuntime` 与本机 Dry-Run 发现（`ZC-22`/`ZC-28`/`ZC-32`） |
| **NSH Desktop** | `apps/NSH/src/views/SettingsView.tsx`、`lib/api.ts` | Tone UI 完整组件与 `ModelSelectorPopover` | 缺失三层作用域隔离、供应商与 MCP/Skills 设置面板及 API 封装（`ZC-10`/`ZC-13`/`ZC-15`/`ZC-30`） |
| **Web UI** | `apps/web/src/views/{SettingsView,SetupView}.tsx` | 基础列表与 30 天总卡 | 缺预设卡片、URL 预览、拉取 `/models`、显隐切换与 5 协议（`ZC-28`） |

---

## 7. 百倍优化专项：GPUI 动效工艺、桌面原生微交互与 FDBase 反超设计

### 7.1 NSH v0.12 高价值闲置原生 API 速查表（0 外部依赖直接解锁）

逐行核验 `apps/NSH/src/.nsh/types/nsh/{index,types,base,desktop}.d.ts` 后，以下 **10 项高价值原生能力**在引擎侧已就绪但全仓现网为 `0` 调用或严重欠用，应优先启用而非手写 JS 补丁：

| NSH 原生 API 与 SDK 锚点 | 引擎级物理/交互能力 | 现网实测 | 落地规范与承接任务 |
| :--- | :--- | :---: | :--- |
| **`<TextView options={{ streaming: true }}>`**（`base.d.ts:1528, 5810`） | 原生流式 Markdown Remend（自动闭合未完结 `**`/`` ` ``/表格头）+ 块级增量 Diff | 0 调用 | 流式传 `true`、终态立刻切 `false` 防重算，`0px` 高度跳变（`ZC-02`/`ZC-03`） |
| **`<Collapsible reveal revealSpring>`**（`base.d.ts:3299-3318`） | GPUI 原生 `MotionReveal` 高度裁剪弹簧、0 JS、关闭动画播完才卸载、自动尊重 `reduceMotion` | 0 调用 | 替代对话流 `<If>` 与全局 `animateAgentLayout`，统一 `spring(420, 34)`（`ZC-04`/`ZC-26`） |
| **`KeyframeTiming.frameRate: 30`**（`index.d.ts:1728, 2119`） | UI 线程原生限帧，ProMotion 120Hz 屏直削 75% 合成唤醒 | 0 调用 | 所有循环微动效（TTFT 呼吸/Caret/Spinner）统一设 `frameRate: 30`（`ZC-02`/`ZC-04`/`ZC-31`） |
| **`Scrollbar.setTheme({ motion })`**（`base.d.ts:2290-2312, 5304`） | 全仓统一滚动条显隐曲线与最小滑块长（0 JS） | 0 调用 | `main.tsx` 配置 `mode: "scrolling"`, `minThumbLength: 48`, `idle: 900`, `enter: 120`, `exit: 220`（`ZC-31`） |
| **`onFileDragEnter/Over/Leave/Drop`**（`types.d.ts:1084-1097`） | 任意 `<View>` 跨平台文件/目录/链接拖放与修饰键识别 | 0 调用 | 双端外层接入单 owner 全窗 Dropzone，配合 `PasteEvent.uris/tooLarge/html` 富粘贴分流（`ZC-07`） |
| **`ListRef.measureScrollPosition()`**（`types.d.ts:1849`） | 精确读取虚拟列表 `{ index, offset }` 供切回/重启无损 `scrollToIndex({ viewOffset: -offset })` | 0 调用 | 缓存最近 20 条会话阅读位，切 Space/重启精确复原不丢现场（`ZC-17`） |
| **`TextView.searchMatches` & `revealRange`**（`base.d.ts:5805-5832`） | 字形底层原生琥珀高亮、零布局重排与自动居中滚动 | 0 调用 | 双端 `⌘F` 页内查找 + 历史/尾轮分区缓存 + `(messageId, matchIdx)` 防漂移重锚（`ZC-33`） |
| **`InputRef.commitComposition` & `setSelection`**（`types.d.ts:1814-1823`） | 提交未落盘 IME 拼音缓冲 + 精确恢复光标/选区区间 | 欠用（0/1 处） | 点发送前先 `commitComposition()` 防中文吞字；关浮层 1 帧恢复 `lastSelectionRef`（`ZC-06`/`ZC-15`） |
| **`Notifications` & `Window.progress` & `Tray.set`**（`index.d.ts:360-380`, `desktop.d.ts:86-88`） | 原生 OS 通知、Dock/任务栏角标与进度条、动态菜单栏项及冷启动点击缓冲 | 0 调用 | 失焦发通知（按 `requestId` 去重）、`restore→focus` 精准跳卡高亮、托盘前 3 条审批直达（`ZC-33`） |
| **`<Popover onPosition>` & `MotionOptions.initial`**（`base.d.ts:5040-5060`, `index.d.ts:1778`） | 贴边翻转实时上报真实方向 + 动画第 0 帧初态零闪屏 | 漏配 | `directionalPopupClasses` 四向同步；`ToneDialog` 补 `initial` 消除 120Hz 首帧全亮闪屏（`ZC-31`） |

### 7.2 流式全生命周期 5 阶段微动效时序与防漂移/省电护栏表

| 生命周期阶段 | 触发条件与对象 | 精确物理/时长参数（严守 Tone UI `<=250ms` & `reduceMotion`） | 防漂移 / 省电护栏 |
| :--- | :--- | :--- | :--- |
| **1. TTFT 等待** | 发送完成且正文尚空（`<StreamWaitingRow />`） | 首行锁高 `min-h-[26px]` + 16px 固定槽；单色 `opacity: [0.42, 0.92, 0.42]`，`1400ms easeInOut`，`frameRate: 30` | 禁粉彩光晕/闪烁点；`reduceMotion()` 降级静态高对比文案 |
| **2. 首字接力** | live 首段非空 chunk 首次到达 | 一次性 `opacity: [0, 1]`，`140ms [0.22, 1, 0.36, 1]`；首行高差 `<=1px` | 历史消息与重连回填绝不播放首字淡入 |
| **3. 连续流式** | 持续接收 delta（`<TextView streaming>`） | 底部跟随合批 `16–24ms`；`<StreamingCaret />` 锁高 `h-3.5`，`850ms`，`frameRate: 30` | **Scroll-Aware 降频**：用户上滚离底自动切 `80ms` 合批保 120fps 滚轮，回底瞬间 `flush()` |
| **4. 工具进出** | 工具运行中 / 完成态 / 连续摘要轻滚 | 30Hz Spinner（`900ms`）+ `<Progress>`；live 完成 `150ms scale(0.82→1)` 切 `check`；`<Collapsible revealSpring(420, 34)>` | 摘要轻滚 `180ms` 限队列 `maxPending=2`，主线程漂移 `>250ms` 直跳末项；收起/失焦停思考计时表 |
| **5. 收尾与回收** | 流结束 / 虚拟列表上下滚动回收 | 切 `streaming: false` 移除 Caret（`0px` 跳变）；审批/工具/消息全卡片 `isLive` + `seenMessageIds` 门控 | 滚轮期（`isUserScrolling`）跳过非关键入场；失焦停非关键轮询/Toast 倒计时，**禁全局 `animation: none`** |

**空间与触感微动效物理参数表（`ZC-17`/`ZC-18`/`ZC-25`/`ZC-31` 统一基线）**：

| 控件/场景 | 物理与时长规范 | 硬性不变量 |
| :--- | :--- | :--- |
| **方向感知 `<Popover>`** | `top: +4px` / `bottom: -4px` / `right: -4px` / `left: +4px` + `scale-[0.98]→1`，`150ms [0.22, 1, 0.36, 1]` | `onPosition` 翻转同步方向；修复 `UserAccountPopover` 反向与 `TableFieldWidgets`/`WidgetCardShell` 漏类 |
| **侧栏 / `ContextDock`** | 拖拽分隔条 **`0ms`**；快捷键/按钮显式开关 **`180ms`**（`[0.22, 1, 0.36, 1]`）；Tab 滑块原生 `spring_move` | 开关过渡期锁内层 `min-w-[360px]` 防 Diff/Terminal 逐帧折行；删切 Tab 多余 `animateAgentLayout` |
| **`ToneDialog` / `ToastStack`** | Dialog `initial:{opacity:0,scale:0.97,translateY:6}` + `spring(420,34)` / 退场 `120ms`；Toast `duration:180, exitDuration:150, collapsedPeek:10` | `store.ts` toast tick 收紧 `150ms→100ms` 且 `!windowActive()` 暂停自动消失防漏看 Undo |
| **触感三件套** | `<ToneCopyButton />` `scale(0.78→1)` `140ms` 停留 `1500ms`；`Send↔Stop` `scale(0.85→1)` `120ms`；`ToneButton` busy 30Hz Spinner | 全按钮锁宽 `0px` 水平跳动，彻底清零违规 `opacity-70` 发灰；`animateLayout` 首行守卫 `if (reduceMotion()) return;` |

### 7.3 桌面原生微交互仲裁表（键盘流、焦点归还、异常恢复与大字号防爆版）

| 交互仲裁机制 | 严格规则与优先级 | 源码落位与验收红线（任务） |
| :--- | :--- | :--- |
| **`EscapeDismissStack` 5 层仲裁** | **P1** 模态层（`ToneDialog`/`CommandPalette`/快捕/通知/右键菜单） → **P2** 锚定浮层（模型/Slash/`@`/模式/用量/侧栏搜索重命名/页内 `⌘F`） → **P3** 编辑态/引用/激活选区 → **P4** 流式中断 → **P5** 退出 `zenMode` | `shortcuts.ts` 单一栈；每次 `Esc` 仅消费最内 1 层，绝不穿透退 Zen 或误停长流（`ZC-06`/`ZC-08`） |
| **焦点与选区归还 + 防吞字** | `InputRef` + `onSelectionChange` 存 `lastSelectionRef`，关浮层/弹窗/设置 1 帧归还 `focus()` + `setSelection(start, end)`；切/建会话三态自动聚焦（`focus-now\|defer\|skip`）；点发送前先 `commitComposition()` | 首行 `↑/↓` 翻最近 30 条相邻去重历史并暂存 `stashedDraft`（不误弹 `/` 或 `@`）；`Tab` 补全、`⇧Tab` 切权限（`ZC-06`/`ZC-15`） |
| **SSE 断线与半截正文保护** | 连续失败 `>=1` 次或断连 `>1.5s` 显单行重连条 + 手动 `reconnectNow()`，恢复拉齐 `?since=rev`；`ChatMessage` 独立 `streamError`/`interruptedPartial` 字段 | **严禁向 `message.content` 拼报错**；半截正文/思考/工具完整保留，提供「继续生成 / 重新生成」（`ZC-29`） |
| **429 / 鉴权 / 额度行内恢复** | 解析 `error_code`/`http_status`/`retry_after_sec`/`provider_id`/`trace_id`；`rate_limited` 显倒计时 + 切健康备用模型/立即重试；`auth_failed`/`quota_exhausted`/`model_not_found` 直达对应 `providerId` 设置 | 详情一律进 `ToneDialog`（带一键复制完整诊断）绝不内联撑高列表；操作组窄屏 `flex-wrap`/`basis-full`（`ZC-29`） |
| **代码块与 `path:line` 跳转** | `>40` 行非流式长块收起至 20 行 + 软折行/行号/送终端（**禁自动 `\r`**）/存 Page；`chatFileLinks.ts` 解析 `:line`/`#L30-L35` 阻断 `../` + `focusRequestId` 重复点击重滚高亮 `1.8s` | 左侧对话滚动位纹丝不动；有未提交 Diff 顶栏一键切 `DiffInspectorPane` `revealLine`（`ZC-03`/`ZC-19`） |
| **OS 通知、退出守卫与防爆版** | 失焦发通知（审批按 `requestId`、完成按 `conversationId` 3000ms 去重），`restore→focus` 跳卡高亮 `1.5s`；`quitRequest` 拦截 `activeRecording() \|\| activeRunCount() > 0`；清零残余硬编码中文 | 同步 `setBadge`/待审批 `requestAttention`/Harness `Window.progress`/托盘前 3 条审批；`{ en, 16px, 760px }` 布局回归矩阵零溢出（`ZC-14`/`ZC-17`/`ZC-25`/`ZC-33`） |

**429 / 鉴权 / 额度行内可操作恢复动作矩阵（`StreamRecoveryBanner.tsx` · `ZC-29`）**：

| 结构化错误码 | 触发场景与人话提示要点 | 行内主/次恢复动作（详情统一进 `ToneDialog` 零撑高） |
| :--- | :--- | :--- |
| **`rate_limited`** | HTTP 429 瞬态限流，若带 `retry_after_sec` 显示 `tabular-nums` 倒计时 | `[切换至健康备用模型并重试]`（主） · `[立即重试]` · `[查看详情/复制诊断]` |
| **`auth_failed`** | HTTP 401/403 API Key 无效或权限不足（携带 `provider_id`） | `[前往供应商设置检查密钥]`（自动定位该 `providerId`） · `[切换备用模型]` · `[查看详情]` |
| **`quota_exhausted`** | 余额/配额耗尽（与 `ZC-21` 终止码对齐，零无意义自动重试） | `[切换备用模型]` · `[前往供应商设置]` · `[查看详情/复制诊断]` |
| **`model_not_found`** | 所选模型已下线或未在当前实例配置可用 Provider | `[前往配置模型]`（直达 `settingsSection: "providers"`） · `[选择其他模型]` |
| **`interrupted_partial`** | 流式输出中途断网/服务端热重启（`message.content` 零污染） | `[继续生成]`（基于已有前缀续接/重连活跃 Run） · `[重新生成]` |

**双语硬编码清零与 `en / 16px / 760px` 防爆版实测台账（`ZC-14`/`ZC-25`）**：

- **残余硬编码中文实测点**：`BotsStreamPane.tsx`（`回到底部`/`汇总`）、`ChatStreamPane.tsx`（`我`/`AI 助手`）、`ZCodeComposer.tsx`（`引用 ...：`）、`zcodeChatModel.ts`（敏感写操作兜底文案）、`BotsDialogs`/`BotsDrawer`/`BotsTriggersSection.tsx`（`取消`/`暂无...`）——全量收口至 `locales/{zh-CN,en}.ts` 并增英文零 CJK 回归测试。
- **窄窗大字号护栏**：取消审批按钮过窄硬编码 `min-w-[84px]`（英文 `Allow workspace` 在 `16px` 下宽约 `136px`），改自适应内边距 + `shrink-0` + `flex-wrap justify-end`；`ZCodeComposer` 3 级断点折叠（`<620`/`<520`/`<440px`）叠加 `{ locale: "en", uiFontSize: 16, width: 760 }` 自动化防溢出校验。

**全窗拖放、`⌘F` 页内检索与侧栏多选工程契约（`ZC-07`/`ZC-33`）**：

| 场景 | 关键实现与防坑规则 |
| :--- | :--- |
| **全窗原生拖放 & 富粘贴** | 双端外层挂 `onFileDragEnter/Leave/Drop`（单 owner 计数器防子元素进出抖动），按类型分流：文件/截图入附件队列、目录在本地 Harness 下插 `file://<relPath>`（受信任校验）、`e.links` 插链接；`Input.onPaste` 消费 `files`/`uris`/`tooLarge`（弹 Toast 报超限文件名与体积）及 `html` 含 `<table>` 且 `text` 非空优先纯文本 |
| **页内 `⌘F`（`TextView.searchMatches`）** | `conversationFind.ts` 按「历史轮不可变引用缓存 + 尾轮增量重建」分区索引（未打开查找时 0 开销）；命中下标按 `(messageId, rowMatchIndex)` 重锚防流式追加跳变；跨消息先 `listRef.scrollToIndex` 再 `textViewRef.revealRange(activeRange)` 居中 |
| **侧栏 `⌘/⇧` 多选批量管理** | 利用 `PressEvent.modifiers.platform`（`⌘` 增减选）与 `shift`（按可见顺序区间连选）；底部单行批量栏支持置顶、合并导出 Markdown（`FileDialog.saveFile`）与批量删除（自动跳过 `runningConversationIds` 活跃会话 + 6s 单次 `toastUndo`，不可逆 `>=5` 走 `ToneDialog`） |

### 7.4 供应商/Harness 零摩擦魔术、三级热生效契约与 FDBase 5 大反超 ZCode 结合点

| 维度 | 工程规格与不变量 | 承接任务 |
| :--- | :--- | :---: |
| **智能粘贴与 Key 嗅探** | `providerInputSmartAssist.ts` 自动剥离 `/chat/completions`、`/responses`、`/messages`、`/api/chat` 等尾动作路径（带「还原原址」+ 服务端 `resolve_endpoint_url` 幂等防双拼）；本地零外发清洗 `Bearer`/换行并按 `sk-ant-`（Anthropic）/`AIza`（Gemini）/`sk-or-`/`gsk_`/`xai-` 轻提示协议错配（不强制改写） | `ZC-09`/`ZC-10` |
| **测速、启停、克隆与导入** | 探针拆分 `ttft_ms` + `upstream_request_id`；列表 3 路并发测速（卸载 `AbortController` 中止）+ 失败脱敏诊断一键复制；`ToneSwitch` 一键启停保留 Vault 与引用级联提示；`clone_secret_from_provider_id` 服务端 `MasterVault` 重封零明文；导入前统一 **Dry-Run 冲突预览 × 三态合并**（`跳过(默认)/合并/覆盖`） | `ZC-09`/`ZC-10`/`ZC-13`/`ZC-28` |
| **三级热生效契约（`configEffectScope.ts`）** | `immediate`（权限白名单、MCP 单工具开关、Fallback 冷却、外观）· `next_turn`（PG17 Provider/Overlay/角色分工、HTTP MCP、Skills、MemoryHub）· `reconnect_required`（代理/CA、Harness 自定义 Env、`OwnMemoryMode`、Stdio MCP → 广播 `runtime_config_changed(configEpoch)` 仅提示旧 epoch 活跃本地会话一键平滑重连） | `ZC-32` |
| **CLI SemVer 与 BYOK 诊断** | `discovery.rs` `parse_loose_semver` 输出 `ready\|outdated\|auth_missing\|not_installed` 与可复制 `remediation_command`（禁静默安装）；Claude `byok_only_compliance` 明确区分缺 `ANTHROPIC_API_KEY`（不复用 OAuth）+ 清缓存重探测 3s 回显 | `ZC-23` |
| **反超 1：多实例三层作用域** | `SettingsView` 正交隔离「当前实例（便携 PG17 vs 企业 `fdbased`，非 `OrgAdmin` 零 403 只读态）」「本机 Edge（透出 `allowLocalCli/Llm/ComputeNode` 策略锁）」「应用偏好」，切 `activeServerId` 即清未保存草稿防串台 | `ZC-30` |
| **反超 2：生效环境零黑盒** | 纯 Rust `harness.inspectEffectiveRuntime` 复用真实启动规划，运行前实时预览、运行中冻结快照呈现 4 分区：引擎路由、脱敏 `appliedEnv` + 被拦截 `blockedEnv`、MCP/Skills/`MemoryHub`/`OwnMemoryMode`、权限/OS 沙箱与可写白名单 | `ZC-32` |
| **反超 3：团队 `MemoryHub` 自动桥接** | 开启 `core.memory` 的 Space 默认为内置 ZeroClaw 与外部 CLI 自动桥接 `fdbase-memory` MCP，切 Space 自动同步；可视化 `own_memory.rs` 隔离级别与 `shared_risk` 风险提示且绝不改 `$HOME` | `ZC-11`/`ZC-23` |
| **反超 4：PG17 MCP 裁剪 + Bot 闭环** | PG17 `disabled_tools_json` 裁剪 LLM Schema 直降上下文 Token + 单工具耗时/失败统计（「仅保留只读」/「重置熔断」）；`BotsDrawer` 绑定 Bot 专属 `model` 与真实 MCP/`MemoryHub`，值班触发器上线前预检杜绝无 Provider 静默占位回复 | `ZC-13`/`ZC-22`/`ZC-32` |
| **反超 5：零密钥跨实例 10 秒复制** | `fdbase-config-template.v1.json` 导出脱敏结构（密钥置 `{"$secret_required":true}` 永不调 `get_secret_plaintext`），便携库调通 10 秒迁入企业服，配 Dry-Run 冲突预览与缺密钥置顶补填 | `ZC-28` |

**配置热生效三级契约与 `EffectiveRuntimeSnapshot` 4 分区结构（`ZC-32`）**：

| 热生效级别 | 覆盖配置项 | 生效与引导行为（`configEffectScope.ts`） |
| :--- | :--- | :--- |
| **`immediate`** | 权限白名单增删、MCP 单工具开关、Fallback 冷却清理、外观字号 | 立即生效，Toast 轻确认，绝不弹重连提示条 |
| **`next_turn`** | PG17 Provider URL/Key/Overlay/模型分工、HTTP MCP 增删、Skills、MemoryHub 开关 | 下一轮发送直接生效，无须中断或重启活跃会话 |
| **`reconnect_required`** | `network-proxy.json`（代理/No Proxy/CA）、Harness 自定义 Env、`OwnMemoryMode`、Stdio MCP 参数 | `edge-core` 广播 `runtime_config_changed(configEpoch)`，仅旧 epoch 活跃本地会话顶栏呈「配置已更新 · `[平滑重连]`（保留上下文）」 |

- **`EffectiveRuntimeSnapshot` 4 语义分区（纯 Rust 单一真源，严禁前端二次拼接猜测）**：
  1. **引擎与路由**：`engineId`、`binaryPath`、`version`、`billingMode`、`model`、`effort`、`activeServerName`；
  2. **脱敏 Env 审计**：`appliedEnv`（敏感键强制掩码 `••••1234` + 来源标 `base|proxy_store|memory_isolation|user_extra`）与显式 **`blockedEnv`**（被 `FORBIDDEN_HARNESS_ENV_KEYS` 拦截的键与原因，终结“配了不生效”黑盒）；
  3. **MCP 与记忆挂载**：PG17 + 本地 MCP 列表（可用/总工具数）、激活 Space Skills 数、`MemoryHub` 桥接目标（`spaceName` + `fdbase-memory`）、`OwnMemoryMode` 及 `shared_risk` 警告；
  4. **权限与沙箱边界**：`planMode`、`permissionMode`、`folderTrustLevel`、OS 沙箱内核（`seatbelt|landlock|job_object`）、可写目录白名单及受保护的 17 类敏感路径数。

**智能粘贴与 Key 前缀本地零外发嗅探速查（`providerInputSmartAssist.ts` · `ZC-10`）**：

| 输入类型 | 检测规则与自动动作 | 安全与可逆护栏 |
| :--- | :--- | :--- |
| **Base URL 尾动作路径** | 去首尾空白/反引号/引号、折叠重复协议前缀；未以 `#` 结尾时剥离 `/chat/completions`、`/responses`、`/messages`、`/models/{id}:streamGenerateContent`、`/api/chat`、`/api/tags` | 下方 1 行轻提示「已自动剥离 `...` · `[还原原址]`」；推断出更匹配 `inferredKind` 时附单次 `[切换协议]` 链接，绝不静默强改 |
| **API Key 前缀嗅探** | 本地内存清除误粘 `Bearer `、首尾引号与内部换行；启发式识别 `sk-ant-`（`anthropic`）、`AIza`（`gemini`）、`sk-or-`（OpenRouter）、`gsk_`（Groq）、`xai-`（xAI） | **100% 本地纯内存计算**，零网络外发、零日志打印；协议错配仅呈 inline 轻建议胶囊，用户手动确认切换 |

**Dry-Run 冲突三态合并与 PG17 MCP 单工具裁剪字段对照（`ZC-13`/`ZC-28`）**：

| 机制 | 碰撞/存储规范 | 运行期与 UX 行为 |
| :--- | :--- | :--- |
| **Dry-Run 冲突预览与三态合并** | Provider 按 `(kind, normalized_base_url)` 或 `name`（忽略大小写）对账；MCP 按 `name` 或 `(transport, endpoint_url/command)` 对账，分 `新增`/`一致`/`冲突` 三态 | 冲突项默认 **`跳过`**（绝不静默覆盖）；**`合并`** 仅增量追加新发现模型/更新非凭据参数并保留原 Overlay 与加密 Headers；**`覆盖`** 显式标红确认后替换并输出逐条汇总 |
| **PG17 MCP 单工具裁剪与统计** | 迁移 `0032_mcp_tool_controls.sql` 于 `mcp_servers` 扩列 `disabled_tools_json` 与 `tool_stats_json`；`McpDiscoveredTool` 扩 `enabled`/`call_count`/`error_count`/`avg_latency_ms`/`last_latency_ms`/`last_error` | 注入 LLM/Bot/Harness 前过滤 `disabled_tools` 直降上下文 Token，直调返 `Forbidden`；`invoke_tool` 计时写回统计；UI 仅 `call_count>0` 渲染 `tabular-nums` 指标，提供「仅保留只读工具」与「重置熔断」 |

---

## 8. 本地 Harness 运行时断链与桌面配置映射矩阵

### 8.1 `edge-core` 底层能力 vs. IPC / 前端断链台账

| 能力域 | 底层已就绪真源（纯 Rust） | 当前实测断链位置 | 收口落位（任务） |
| :--- | :--- | :--- | :--- |
| **运行参数与 `MemoryHub` 桥接** | `harness/types.rs`、`own_memory.rs` 与 5 类适配器支持 `env`/`mcp_servers`/`external_session_id`/`own_memory_mode`/`memory_hub_mcp` | `edge-core/src/ipc.rs:3029-3049` 硬编码置空；`agentState.ts:1117-1126` 仅传基础字段 | 全链路透传 + 默认自动桥接 Space `fdbase-memory`（`ZC-11`） |
| **ZeroClaw 置顶与沙箱信任** | `zeroclaw_local/`（`cap-std` + `SpaceMemoryHubProvider`）与 `folder_trust.rs`（`0600`） | `agentState.ts:227-231` 外部 CLI 压过 `zeroclaw`；`ipc.rs:4830` 漏 `"zeroclaw"`；`harness/mod.rs:125` 调 `ZeroClawLocalAdapter::start(ctx)`（内部固定传 `trust_store: None`） | 始终首位默认 + 注入 `FolderTrustStore` 落实 `ReadOnly`/`Standard` 守门（`ZC-11`） |
| **权限模式与白名单** | `RunRaceStateMachine` + `FORBIDDEN_PERMISSION_BYPASS_FLAGS` | 无 `plan`/`ask`/`guarded`/`auto` 正交模式；`allow_workspace` 仅单会话未落盘；拒绝缺 `reason` | 全链路权限模式 + 放松执行策略 + `<data_dir>/permission-rules.json`（`0600`）（`ZC-12`） |
| **PG17 MCP & Skills** | `fdbase-server/src/lib.rs:707-732` 提供 `/api/v1/mcp/servers*` 与 `/api/v1/skills*` | `api.ts` 与 `PluginsSettingsPane` 零接入；缺 `disabled_tools_json`/`tool_stats_json` | 表单 + Dry-Run JSON 导入、单工具裁剪与统计、安全扫描 UI（`ZC-13`） |
| **ACP、CLI 诊断与代理/CA** | `native.ts` 已暴露 `harnessUpsertAgent`/`Remove`；`discovery.rs` 具备探测与禁键表 | 前端零调用；缺 SemVer 下限/BYOK 提示/修复命令；缺受信任代理/CA 入口与生效环境预览 | `HarnessSettingsPane` + `network-proxy.json`（`0600`）+ `inspectEffectiveRuntime`（`ZC-23`/`ZC-32`） |
| **Fallback / Diagnostics** | `fallback.rs`、`usage_limits.rs`、`diagnostics.rs`（含 `offline_mode` 物理气隙） | `fdbase-nshm/src/lib.rs` 未桥接 `fallbackClearHealth` 与 Diagnostics 写接口，UI 全只读 | 补齐桥接与可编辑 Fallback 链、冷却重置、气隙开关及脱敏崩溃队列（`ZC-22`） |
| **Worktree & 后台保活** | `worktree.rs`、`pty.rs`、`agent_shim.rs`（2012 行） | 缺 `carryChanges`/`.worktreeinclude`/删除闸门；`sandbox_shell.rs` 内存 64 KiB；`ipc.rs` 未挂 `agent-shim` | `WorktreeRemovalGate` + 孤儿清理（`ZC-24`）；`0600`+`O_NOFOLLOW` 直写后台 Shell + `keepaliveViaShim`（`ZC-28`） |

### 8.2 执行权限模式矩阵（借鉴放松执行策略且不降级 OS 沙箱）

| 模式 | 只读工具 | 工作区内编辑 | Shell / 越界写 / 高危 MCP | OS 沙箱与 `.ssh`/`.env` 敏感黑名单 |
| :--- | :---: | :---: | :---: | :---: |
| **`Plan`（正交开关）** | 放行 | **拒绝**（同轮只读不误杀） | **拒绝**（同轮只读不误杀） | 强制开启（不可关闭） |
| **`Ask`（默认）** | 放行 | HITL 审批 | HITL 审批 | 强制开启 |
| **`Guarded`** | 放行 | 工作区内自动放行 | HITL 审批（支持白名单前缀） | 强制开启 |
| **`Auto`（需 `ToneDialog` 确认）** | 放行 | 自动放行 | 自动放行（仍禁绕过沙箱参数） | **强制开启（不可降级）** |

### 8.3 后台 Shell 直写文件、Worktree 删除闸门与 `agent-shim` 对齐参数表

| 可靠性机制 | ZCode 标杆参数（源码/设计文档） | FDBase 纯 Rust 落地规格（`edge-core`） |
| :--- | :--- | :--- |
| **后台 Bash 直写文件** | `ZCode: docs/bash-background-parity.md`：POSIX `O_WRONLY\|O_CREAT\|O_APPEND\|O_NOFOLLOW` `0600`；stdout/stderr 继承同 fd（256 MiB 输出 RSS 降 99.3%–99.8%）；默认 120s/最大 600s 超时转后台；5s 体积 watchdog（`>5 GiB` 杀树 exit 137）；`1500ms` SIGKILL 升级 | 升级 `zeroclaw_local/sandbox_shell.rs` 摆脱 64 KiB 内存收集，直写 `<edge_temp>/shell-out-<id>.log`（`0600` + `O_NOFOLLOW`），`process-wrap` 杀树 + 5 GiB watchdog + 有界尾窗进度事件（`ZC-28`） |
| **Worktree 删除闸门** | `ZCode: packages/services/src/git/managed-worktree/CONTRACT.md`：同步占锁 → 查关联任务/终端/dirty → 等在途操作 → 通知 CLI 释放目录 → 按源仓串行 `git worktree remove` | 在 `edge-core/src/worktree.rs` 落地 `WorktreeRemovalGate`（校验 `active_runs` + `PtyManager` 占用）、`carry_changes`、`.worktreeinclude`（禁 `..` 与敏感目录）及 `ok`/`prunable`/`orphan_leftover` 磁盘盘点（`ZC-24`） |
| **代理与环境净化** | `ZCode: packages/services/src/runtime-tools/agentProxyEnv.ts`：清洗宿主残留变量，仅从 `AppSettings` 注入 `HTTP_PROXY`/`NO_PROXY`/`CA`（下次启动生效） | 外部调用方 `runStart.env` 传代理/CA 仍 100% 由 `FORBIDDEN_HARNESS_ENV_KEYS` 拦截；仅 `edge-core` 读取受信任 `network-proxy.json`（`0600`）内部注入 `tls.rs` 与子进程，改配广播 `configEpoch` 引导平滑重连（`ZC-23`/`ZC-32`） |
| **重启断线保活** | 多泳道监督 + `generation` 换代重订 | 复接已实现的 `agent_shim.rs`（`setsid` + `ShimJournal` + UDS 重连 + `PendingHitlCard` 持久化），在 `ipc.rs` 开放 `keepaliveViaShim`（`ZC-28`） |

### 8.4 FDBase 既有强底座（迭代中必须守住，严禁退化）

1. **纯 Rust 5 类 Harness 适配器**：`ZeroClawLocalAdapter`、`ClaudeByokAdapter`（ADR-08 强制剥离 OAuth Token）、`CodexAppServerAdapter`、`PiRpcAdapter`、`AcpStdioAdapter`（32 内置 ACP + `acp-registry.json`）。
2. **OS 内核级进程隔离**：`harness/sandbox.rs`（macOS Seatbelt SBPL v1、Linux `bwrap` + Landlock LSM + `RLIMIT`、Windows `JobObject`）屏蔽 `~/.ssh`/`~/Library/Keychains`/`~/.aws`/`~/.gnupg`/`~/.kube`/`~/.docker` 等 17 类敏感目录，`process-wrap` 保障整树清理。
3. **进程级自有记忆隔离与断线重放**：`harness/own_memory.rs` 按引擎家族隔离原生记忆并桥接 `MemoryHub`；`spool.rs` + `sync_replayer.rs` 提供 `300ms / 8 KiB` `DeltaCoalescer` 与 `32 MiB` 断线重放 Spool。
4. **进程内零 IPC 桥接**：`apps/NSH/crates/fdbase-nshm/src/lib.rs` 直接进程内暴露 `Edge` 模块，避免独立本地 HTTP 端口与 Node 子进程开销。

---

## 9. 明确不照搬清单（架构边界备忘）

| 序号 | ZCode 特性与来源 | 拒绝原因 | FDBase 坚守边界 |
| :---: | :--- | :--- | :--- |
| **1** | CSS `mask-image` 渐隐（`scroll-fade-viewport.tsx`） | GPUI 明确不支持（`types.d.ts` 标注 Not drawn） | 使用绝对定位 `pointerEvents="none"` 线性渐变层 |
| **2** | DOM 逐字 `<span>` + `@starting-style`（`message.tsx`） | NSH `<TextView>` 无 HTML/rehype 管道，强拆破坏选字与性能 | 吸收 Scroll-Aware 帧合批与完成即落定 + `<TextView streaming>` + `<StreamingCaret />` |
| **3** | Highspeed 光晕/粒子、无限 Shimmer、拟人眨眼、3D 翻牌、透明毛玻璃 | 严重违反 Tone UI 90/9/1 克制用色、实底纸面与 `<=250ms` 动效铁律 | 实底纸面、单色微圆点、`tabular-nums` 与临界阻尼微反馈 |
| **4** | 全局强杀焦点环 `*:focus { outline: none !important }` | 破坏全键盘无障碍（Tone UI P1-11） | 保留 `focus-visible:outline-2 focus-visible:outline-ring` |
| **5** | Electron `DesktopTopOverlay` / 红绿灯 zoom 补偿 / 任意二叉树多聊分屏 | Electron 无边框窗口补丁；多域知识台认知过载 | 复用 NSH 原生 `<TitleBar>` + `ResizablePanelGroup` + 右侧 `ContextDock` |
| **6** | 智谱/Z.ai 账号 OAuth 套餐、购买弹窗、私有 `/api/monitor/*`、CDN 规则热更 | 严重商业耦合与离线/供应链风险 | 100% 厂商中立预设 + PG17 `llm_usage_ledger` + Edge 零侵入限流 |
| **7** | 本机 JSON 明文 `apiKey` 回传/拷贝、SQLite 双库（`tasks-index`） | 破坏团队/多端一致性与凭据安全底线 | 坚守 **PG17 单真源** + **AES-256-GCM Vault** 零明文（克隆重封、模板零密钥） |
| **8** | Electron `utilityProcess` / Node 扩展宿主 / `preinstalled-tools` / `packages/design-runtime` | 引入外部 Node 运行时或 Electron `<webview>`，与 GPUI 纯 Rust 架构无交集 | 坚守纯 Rust `edge-core` + `cap-std`/OS 沙箱 + `ManifestV2` 扁平插件 |
| **9** | 聊天侧栏内置重型 Office/PDF.js 渲染器 & 手机远控双轨投影 | 重复造轮子且与 PG17 同步架构冲突 | 复用原生 Workspace（Pages/Tables/Files）与 PG17 `?since=rev` 同步 |
| **10** | 切后台全局强置 `animation: none` | 已被 ZCode 自身证伪撤回（回前台破坏动画生命周期） | 依赖 macOS/GPUI 原生降频 + 组件级 `windowActive` 停表 + `frameRate: 30` |
