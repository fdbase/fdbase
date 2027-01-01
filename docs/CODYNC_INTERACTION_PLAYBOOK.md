---
description: 开源项目 Codync 全维度交互手感、视觉微动效、异步运行时心智、移动端随身指挥与工程质量门禁的深度浓缩手册；设计 FDBase 对话、多 Bot、语音、桌面 Chrome、运行期容错或质量门禁方案前必读。
---

# Codync 交互手感、运行时心智与工程门禁参考手册（`docs/CODYNC_INTERACTION_PLAYBOOK.md` · L2）

> **关联架构**：[ADR-0001 桌面 Harness 收敛](adr/0001-desktop-agent-harness-and-plugin-convergence.md) · [ADR-0002 统一工作区宪法](adr/0002-unified-workspace-and-plugin-constitution.md) · [ADR-0003 NSH 原生桌面](adr/0003-nsh-native-desktop-architecture.md) · [ADR-0006 记忆中枢分层](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md) · [ADR-0007 内置 ZeroClaw](adr/0007-builtin-zeroclaw-default-agent.md)
> **配套文档**：[docs/design/visual-language.md](design/visual-language.md) · [MEMORY_EVOLUTION_PLAYBOOK.md](MEMORY_EVOLUTION_PLAYBOOK.md) · [CODYNC_UX_POLISH_TASKS.md](CODYNC_UX_POLISH_TASKS.md)
> **核心哲学**：**「凡是会靠人或 Agent 记性出错的像素、手感、兼容或安全边界，一律编译进确定性状态机、共享黄金夹具或 500ms 静态门禁。」** 本手册基于对 `leepokai/Codync` 9 个工程域的源码级剖析，沉淀精确参数阈值、血泪避坑与面向 FDBase 的落位边界。

---

## 一、战略决策对照表：直接采纳 / 架构转译 / 明确不采纳

所有取舍严守 FDBase 6 条架构红线：
1. 单一纯 Rust `fdbased`（Release 单二进制基线 `22.7 MiB`，警戒红线 `<= 26 MiB`）；
2. PostgreSQL 17 唯一数据真源（严格零 SQLite / 零 `aws-lc-rs`）；
3. 桌面优先 NSH 原生、Web 端 React、移动端聚焦 iOS（Android 战略暂缓）；
4. 内置 `fdbase-agent-zeroclaw` 默认主力，兼容 L1（`claude`/`codex`/`pi`）/ L2（ACP）/ L3（PTY）；
5. 企业向下兼容个人（Space RBAC + L1 HITL 审批硬守门，云端零宿主机 Shell）；
6. 严格遵守 Tone UI 11 原则（90/9/1 克制用色、实底纸面为主、轻磨砂仅压媒体）。

| 能力域 | 直接采纳（吸收参数与纪律） | 架构转译（适配 PG17 / NSH / ZeroClaw） | 明确不采纳（违背红线或重负） |
| :--- | :--- | :--- | :--- |
| **1. 聊天流与滚动** | 非对称入场（对方 `240ms` / 自己 `400ms`）+ `seen` 门控；Working `420ms` 折叠退场；单所有权滚动（`<8px` 贴底、上滑 `>1px` 让权）；展开行顶边保护；短聊 `.quiet` 零高占位 | Web 端 `ResizeObserver` 同帧追底；NSH 复用原生 `inverted` `<List>` + `isUserDragging` 让权；`OWN_TURN_REST = 1s` 防自主回合闪烁 | 不把主聊改成“非流式、必须调 `send_message` 才吐字”；保留 FDBase ZCode 级实时流式与思维链展开体验 |
| **2. 审批、Rewind 与模式切换** | 待审批全量摊开（`64 KiB`、`••••` 脱敏、`320pt` 限高 `WholeBox`、`Agent's note` 隔离）；已决无填充单行+相邻合并；`request_decision` 独立于自动审批；双击 `Esc`（`500ms`）；Stop 后 `↑` 召回；`runningMode` vs `modeWaits` 绝不虚报 | PG17 单事务 `rewound_at` 逻辑回退 + `<= 12 KiB` 跨引擎摘要；仅 FDBase 托管 Worktree 允许目录回滚（永不碰用户主仓）；内置 ZeroClaw 支持运行中实时切模式，外部 CLI 走 `modeWaits` + 原地续跑 | 绝不用「自动批准」代答异步决策卡；绝不自动重置用户主项目目录 |
| **3. 视觉系统与桌面 Chrome** | `Fill OR Border, Never Both`；Sheet 内 Token 自动升阶；Smoothstep 10 阶滚动羽化；`Text-that-Fits` 三级退让 + `cut-text.ts` 全局截断 Tooltip；`fromEnd` 贴锚菜单 + `borrowFocus`；三色圆点（琥珀 > 珊瑚 > 墨色，零数字） | NSH 用原生 `Display.cutouts` + `Window(kind="panel", pointerEvents="box-none")` 零轮询实现 Notch Island；NSH `Tray` 用 `onMenuOpen` + SF Symbols + Settings 隐藏开关 | 严禁照搬 Electron JXA `osascript` 刘海探测与 60Hz 鼠标轮询；严禁在普通卡片/列表滥用磨砂玻璃（守 Tone UI P0-04） |
| **4. 异步 Threads、Worktree 与 Plan** | 主聊永不阻塞 + Work Capsule；四态 `Phase` + 5m Watchdog；Worktree `sideBySide` + `.worktreeinclude` + `sharedFolders` 写 `info/exclude` + 六态 `Left` 防误删 + `git merge-tree` 零锁提示；Plan 硬只读 + 版本化 + 人类唯一确认开关 | Event Box 与 `chat_plans` 全部落 PG17；云端 Bot 用 Space 统一工作区代替宿主机 Own Folder，本机仅做 `FolderTrustStore` 授权 `projects[]` 绑定；逻辑 Fork 复用 ADR-0006 冻结 `<system>` | 绝不引入 SQLite KV/表；不复刻 Thread-to-Thread 递归侧会话；不放开 Agent 绕过 L1 HITL 静默执行写操作 |
| **5. 多 Bot 群聊、协作与记忆** | 前 N-1 盲写并行 + 末位收口（不重复发言）；`asked.rs` 四条防锚定引导词；防「谢谢」唤醒全群；Bot `@` 永不递归；Quote Reply（500B / `replyPart` 4,000B）与记忆物理隔离；50+ 关键词硬断言评测集；群聊 `add-only` 与 `remember_person` | 升级 `fdbase-mod-bots` 现有 `JoinSet`；`team_delegate_task` 升级非阻塞入队 + `hops > 0` 用量刹车 + PG17 原子 `continue_chain`；NSH 隔离 Claude/Qwen 跨会话通信 | 不设固定 Lead 角色、不让 Bot 自评要不要发言（成本 ×2.9–4.5、准确率 64%）；不在聊天流刷记忆写入噪音卡 |
| **6. 移动端语音、推送与系统入口** | Apple `SpeechAnalyzer`（免 Speech 权限、按需下载）；`PauseDetector` + `SpeechScript`；原地 `DictationBar` + `DictatedText` 并发手打；APNs 零明文 + 本地 Keychain 解密 `sealed` + `INSendMessageIntent` 头像；Live Activity 远端只传枚举 + 15m `staleDate` + 禁 `.timer.fixedSize()`；Share Extension 扩展直发 + `.mappedIfSafe` | 聚焦 **iOS + macOS NSH**；macOS 新建薄 `speech-macos` Helper 替代外部 ASR CLI，与 `edge-audio` 双轨会议录音解耦；iOS 点亮已有 `FDBLiveActivityController` 并补全 `Widgets`/`NotificationService`/`Share` 扩展 | **Android 战略暂缓**；不引入 CallKit；不强绑灵动岛自定义计时器字体帧动画 hack；P0/P1 不急于做 WebRTC 全双工语音通话 |
| **7. 运行时、Fallback、Cache 与权限** | 5 级 Login Shell PATH 水合（`0700` 写盘防挂死）；Claude 启动文件化；断网 3s TCP 前置（不切链不记冷却）；账号/模型双冷却 + 10m 防震荡；零调用 Handover Ledger；零调用读 Claude/Codex/agy 订阅窗口；5 层 `CacheTtl` + 「先压后建」Rebase；Mode × Ceiling × OS Sandbox；Stored Actions CAS | 云端冷却、Stored Actions 状态机、消息 `trust_level` 污点、Cache 观测全部落 PG17；本机 Edge 沿用 `0600` 原子 JSON；`agent-shim` 接入默认本地 CLI 执行路径；Usage Brakes 默认全关 | 坚决不开启 Keep-Warm Ping（8 次 ping = 1 次压缩）；不引入第三方 `claude-agent-acp`/`codex-acp` 重包装；不强迫不可读 CLI 跑假 Turn |
| **8. 自治任务、浏览器与导入** | Host 单真源 Cron/IANA/DST/中文摘要；`(pass)` 静默与连续空跑折叠；`acted_in_turn` 区分 1/5/15m 自动重试 vs 人工重试；`setup_wait` 挂起；覆写式 `<=2K token` `progress_note`；`.mcp.json` 目录包装器（env 不上命令行）与 10s `stdin` 优雅退出；净室解包（5,000 文件/500MB） | 浏览器按 [ROADMAP.md §7](../ROADMAP.md) P1-2 **MCP/插件解耦接入**，固化 20 工具语义 `@eN` 契约、禁无鉴权 loopback 端口、复用 L1 HITL 承载 `ask_user`；导出技能升级为 60 秒开箱导入引擎 | **绝不内嵌 `boa_engine` JS 子进程**（坚守纯 Rust `SopGraph` + `core.workflows` PG17 DAG）；**绝不捆绑 380MB Chrome for Testing**（守 `fdbased <= 26 MiB`） |
| **9. 跨端同步、配对与工程门禁** | 持久 `rev` + 首帧 `hello` + 先订后追 + 后台无闪白 `refetchAll` + `dropGrace 5s`；1.5s 直连竞速；6 位 SAS（Commit-then-Reveal）；休眠墙上时钟跳跃 `Pulse`；Token `--fix` + `text-fit`；黄金 Fixtures；Stand-in 假 CLI + `REFUSE_REAL_AGENTS`；`fixed-sleep`；`pr-prove` + 变频 `burn-in`；`cut_off` 更新判定 | `EventBus` 增加 `boot_id` 首帧并修复 Web/NSH `resync_required` 游标死循环；iOS 配对补 `/pair-codes/preview` + `_fdbase._tcp` 广播；`Z-04` 补后台 Job + 10m 幂等；`sse-shape.json` 绑定 `min_client_version` | 不自建中心化 Cloudflare DO 中继集群与强制云账号；不在核内塞 WebRTC/Remote Screen；不自研云电脑虚拟机关机计费 |

---

## 二、聊天流、顺滑滚动、审批卡与 Composer 手感参数

### 2.1 聊天交互精确阈值速查表

| 机制 | 关键参数 / 阈值 | 手感原理与门控要点 |
| :--- | :--- | :--- |
| **对方消息到达** | `240ms cubic-bezier(.23,1,.32,1)`，`translateY(12px) scale(0.94)` | 仅贴底时触发；`seen` 集合防切会话/历史翻页重播 |
| **自己发送消息** | `400ms cubic-bezier(.33,1,.68,1)`，`height: 0` 展开推升 | 无论是否滚在历史区必触发；乐观与回包复用 `user-<nonce>` ID |
| **Working 保活退场** | 保留上一帧数据 `420ms`，`grid-template-rows: 1fr -> 0fr` | 消除结束瞬塌；退场未完新回合到来直接反向打断不闪烁 |
| **自主回合防抖** | `OWN_TURN_REST = 1s`；静默阈值 `YIELD 3s / QUIET 15s / MAX 10m` | 防止后台连续多步循环导致状态徽章与 Stop 按钮疯狂闪跳 |
| **单所有权滚动** | 贴底容差 `< 8px`；上滑 `> 1px` 立即让权；iOS 弹簧 `response = 18` | Web 用 `ResizeObserver` 同帧追底；iOS `scrollsToTop = false` |
| **审批卡限高与上限** | `WholeBox <= 320pt` 内部滚动；单段上限 `64 KiB`；敏感键 `••••` | 确认按钮永不被大 Diff 顶出视口；`Agent's note` 放底部防注入 |
| **Rewind 摘要与急停** | Recap `<= min(window/10, 4,000 tokens / 12 KiB)`；双击 `Esc = 500ms` | 剔除旧摘要防幽灵复活；双击 `Esc` 过滤 `repeat`/`isComposing`/`defaultPrevented` |
| **Artifact 预览** | HTML 上限 `5 MiB`；局部追问框最大 `480px`；外链手势后 `1s` 放行 | `notify: false` 静默热重载；两段式 `Esc`（先折输入框再关预览） |

### 2.2 顺滑滚动、展开行保护与历史翻页锚定
1. **Single Owner 绝对让权**：同一时刻只允许一个所有者移动列表（读者手势 / 跳底弹簧 / 被动追底）。
   - **Web/Desktop**：同步双写 `followingRef` 与 React state 避免 Store 更新抢在 state 提交前把跟随态重置；`onScroll` 只要 `scrollTop < lastScrollTop - 1` 立刻解除跟随；用 `ResizeObserver` 同时监听内容容器与滚动容器，在浏览器绘制前同帧追底（消灭 `useEffect + rAF` 的 1 帧抖动）。
   - **iOS**：`isTracking || isDragging || isDecelerating` 时无条件让权；点击跳底走 `CADisplayLink` 临界阻尼弹簧（目标收缩防过冲）；`updateViewport`（键盘弹出）期间设 `updatingViewport` 标记，严禁同步触发 `layoutSubviews` 重入防长聊卡死。
2. **展开行顶边保护（Toggled Row Anchor）**：停在底部点开带 `data-toggles-row` 的长工具组/长 Diff 时记录 `toggledRow`，追底只跟到该行顶边贴齐视口顶栏为止，超出即自动解除跟随，保证视线始终停留在展开块标题处；通过 `row.getAnimations({ subtree: true })` 追踪过渡结束才释放锚点。
3. **历史分页锚定与短聊零跳动**：
   - 顶部插入更早历史前在 `useLayoutEffect` 记录首条可见行 DOM 引用与 `offsetTop`，插入后同步补偿 `scrollTop += moved`，视觉纹丝不动；
   - 内容未撑满一屏时，「加载更早」控件保持 `.quiet`（`height: 0; padding: 0; visibility: hidden`），仅在溢出或失败重试时占高，彻底消灭打开短聊顶部转圈跳动 30px 的毛刺；隐藏页（`clientHeight == 0`）禁止触发翻页。
4. **防撑跳与按需 BiDi**：图片入库时服务端预解析真实 `width/height` 供客户端预占位；Desktop 在 Markdown 块放 `dir="auto"`、行内代码强 `dir="ltr"`，iOS 仅检测到 RTL 字符时才挂包装层避免拖慢普通 LTR 滚动。

### 2.3 审批卡双态治理（待审全透明 vs 已决单行折叠）
- **待审批态（所见即所批、防伪造）**：
  1. 完整摊开命令、每个文件的 Patch Diff 与结构化参数，单段上限 `64 KiB`（超限明示省略行数/字符数）；
  2. 宿主侧自动将 `token`/`secret`/`password`/`api_key`/`authorization`/`cookie` 等键的值脱敏为 `••••`；
  3. 统一 `320pt` 限高容器（`WholeBox`）内部滚动，底部固定静默提示「滚动查看全部」（对 VoiceOver 隐藏该提示，直接朗读全文）；
  4. `Agent's note` 物理隔离在卡片最底部，防止 Prompt Injection 伪造卡片标题欺骗用户点批准；
  5. 选项固定序：`allow_once (1) -> allow_conversation (2) -> allow_always (3) -> reject_once (4) -> reject_always (5)`，点击后当前编号原地变 `12px Spinner`、其余降为 `opacity: 0.4` 禁用防连点。
- **已答复态（`SettledRequest`）与相邻合并**：
  1. 审批落定后立刻退化为无背景填充单行，告别「表单坟墓」；
  2. **「允许一次且成功」省略尾部状态词**，仅在异常或特殊作用域时亮出 `Failed`（红）、`Denied`（主色）、`Always allowed / Cancelled / Expired`（弱色）；
  3. 布局优先截断中间描述，**永不截断尾部状态与展开箭头**；
  4. 中间无间隔的连续已决审批自动合并为 `已执行 N 条命令` / `已调用 N 个工具`（按 `failed > denied > always > cancelled > expired` 汇总异常），点击展开单条详情、一键复制命令与查看工具返回值。

### 2.4 异步决策卡、Rewind、Stop 后 `↑` 召回与模式切换
- **异步决策卡（`request_decision`）**：
  - 异步返回不阻塞当前 Turn；问题超 4 行用隐藏克隆实测 `fullHeight > shownHeight + 1` 才显示 Expand；
  - 支持点击编号（推荐项加粗 + 弱标 `Suggested`）、底部自填行或直接在 Composer 打字/输 1-based 编号（`/` 命令除外）；
  - 若当前 Turn 仍在跑且不支持中途转向，明确展示「将在本轮结束后读取」+ 一键 **Send now**；**安全红线**：权限「自动批准」绝不可代答决策卡。
- **Rewind（时光倒流）与 Stop 后 `↑` 召回**：
  - 收到 Rewind 先取消运行中 Turn 与后台压缩（`rewinding` 排空），连点两次后者 `superseded` 前者；
  - 单事务将目标起条目打标 `rewound` tombstone 并**豁免属于更早 Turn 的异步步骤**，同时通知悬挂子线程审批/决策卡作废；
  - 跨 Agent 统一丢弃旧 Session，下轮注入上限 `min(next_window/10, 4,000 tokens / 12 KiB)` 的截断前 Recap（剔除旧摘要防幽灵复活），原消息自动回填草稿（保留已有草稿在后）；
  - 仅托管 Worktree / Bot Own Folder 且有回合前 Git 快照时提供可选目录回滚（先打 `Before rewind` 备份），**永不碰用户主项目目录**；
  - 刚手动 Stop（最新为 `cancelled` 且无排队消息），空输入框按 `↑` 一键撤回该轮用户消息（含附件/引用）并清掉半截回复，自然结束或有新消息后立即失效。
- **运行中模式切换**：
  - 严格分离 `runningMode`（当前实际生效）与目标 `mode`，外部引擎不可热切或 10s 超时则设 `modeWaits`，芯片亮时钟图标 + 面板提示「下一轮生效」+ **立即停止并应用**；
  - 点击「立即停止并应用」静默取消不输出「已停止」气泡，原地注入衔接提示续跑；中途切回旧模式补发 `keep_mode`；已弹出待审卡绝不代答。

### 2.5 Composer 输入手感与 HTML Artifact 防遮挡预览
- **Composer 四大防呆细节**：
  1. 切换会话/线程/Artifact 按复合 Key 强制 Remount 清残留 IME 与选区，外部 Store 独立持久化各目标草稿；
  2. `composerEnter()` 同时守卫 `isComposing || keyCode === 229`、`shift/alt` 换行与 `event.repeat` 防长按连发；自定义技能胶囊配 200 步 `EditHistory` 撤销栈（连续非空白合并）；
  3. 剪贴板仅满足 `hasImage && !hasPlainText` 才转为图片附件（防 Excel/网页复制表格被粘成截图），探测用 `changeCount`/`hasImages` 避免触发 iOS 粘贴权限弹窗；
  4. 占位符随运行/排队/群聊/引用态动态切换；听写中点发送先等尾字收敛再提交。
- **HTML Artifact 预览器与 `artifact-page.js`**：
  1. 自包含 HTML 上限 `5 MiB`（`.partial` 原子 rename + SHA-256），聊天流内嵌不可交互缩略预览卡并始终指向最新版，支持 `notify: false` 静默热重载；
  2. 独立 Origin 沙箱 iframe，外链仅在用户真实手势后 `1s` 内放行 `https/http/mailto`；右下角悬浮球展开为局部追问输入框（最大 `480px`、独立草稿、自动带 `replyTo`），`Esc` 呈两段式（先折输入框再关预览）；
  3. 注入脚本重写 `vh/dvh/lvh/svh` 为 `calc(N * var(--vh))`（跳过引号与 `url(...)` 防破坏 Data URI）并动态偏移贴顶/贴底 `fixed`/`sticky` 元素，重算前先关 `transition` 并恢复原始内联样式防重排抖动。

---

## 三、视觉秩序、微动效曲线与跨端桌面 Chrome 纪律

### 3.1 阶梯填色、`Fill OR Border` 与 Sheet Token 自动升阶
- **Fill OR Border, Never Both**：底面、侧栏、输入块（`--group` ~5% / `--field` ~5.3–7.8% / `--field-strong` ~11–15%）仅靠明度阶梯分层，**严禁在静态填色控件上再叠 `1px` 边框**产生廉价双线；仅浮层（Sheet/Dialog/Menu/Composer）用 `::after` 伪元素（`inset: 0; border-radius: inherit; pointer-events: none`）画 1px `--outline`，不占盒模型尺寸。
- **Sheet 内 Token 自动升阶**：弹窗作用域将 `--background` 重映射为 `--sheet`、`--surface`/`--bubble-agent` 映射为 `--group`、`--bubble-user` 映射为 `--field`，使任意页面组件放入弹窗自动升一阶且无双边框；暗色 `--sheet` 须显著亮于 `--background`（如 `#2C2C2C–#363636` vs `#161616–#181818`）。
- 虚线边框专用于「超并发席位 / 尚未发生条目」；同心圆角严格满足 `R_inner = R_outer - padding`（外框 `22px`、内边距 `6px` → 项 `16px`），图标底块 `size * 0.28`。

### 3.2 Smoothstep 10 阶滚动羽化与玻璃分级降级
- **Scroll-Edge Feathering**：滚入浮动 Header/Composer 下方的内容弃用硬分割线，统一由 `PageFrame` / `ToneScrollEdge` 渲染 `48px` **10 阶 Smoothstep mask**（前 `20%–38px` 实底保标题零透底，两端导数为 0 消除线性渐变马赫带）+ `blur(6px)`；Web 用 CSS `animation-timeline: scroll()`（`animation-range: 0 24px`）确保仅溢出时渐显，配套 `scroll-padding-block: var(--edge-size)` 防键盘焦点藏进模糊区，`prefers-reduced-transparency: reduce` 去模糊退回纯色渐隐；嵌套容器须归零 `--edge-gap`/`--edge-end`。
- **Glass over a Page 与 Light Glass 降级**：
  - 浮层压在外部不可控颜色内容页（Artifact/Web）时拉高浓度（桌面 92% / iOS 80%）+ `HeaderWash`（顶 90% → 标题下 75% → 24pt 归零）+ `tertiary` 提权为 `secondary` + 防按钮间隙点穿（`TouchStop`），并在白/黑底 × 明/暗四象限硬测对比度（标题 `>= 4.5:1`、按钮 `>= 3:1`）；
  - 移动端监测低电量 / `< 4GB` 内存 / 连续 6s 慢帧（`> 25ms`）无开关自动降级为 `96%–100%` 实底；常驻动效锁帧 `<= 30fps`，离屏与 Reduce Motion 立即停帧。

### 3.3 `Text-that-Fits` 四原语与全局截断 Tooltip
- **按主体决策**：App 自身固定文案（按钮/Tab/标题/错误/状态）**永不截断**，必须折行撑高；仅外部实体名/路径/预览允许单行省略号截断且须有完整阅读出口。
- **四类 CSS 原语（全面弃用 `white-space: nowrap`）**：
  1. `.truncate`：`-webkit-line-clamp: 1; white-space: normal; word-break: break-all; flex-shrink: 1e6; min-width: calc-size(max-content, min(size, 2.5em))`（**严禁在其自身加垂直 padding**，否则下一行被裁文字露头）；
  2. `.truncate-first`：次要信息设 `flex-shrink: 1e12`，可用宽 `< 3em` 时 `clip-path` 整段隐去，杜绝「A…」碎字；
  3. `.truncate-whole`：固定高顶栏短词用 `height: 1lh; flex-wrap: wrap; overflow: hidden` 实现整词显示或整词退场；
  4. `.grow-words`（`< 12em` 整行折下右对齐）；弹窗设 `width: fit-content; min-width: 340px; max-width: 440px` 且对非按钮子项加 `contain: inline-size`（长按钮可撑宽弹窗免换行，长正文绝不撑宽）。
- **全局截断自动 Tooltip（`cut-text.ts`）**：窗口级 `pointerover/pointerout` 自动探测 `.truncate`/`.line-clamp`（`scrollHeight - clientHeight > fontSize / 2`）及 `<input>` 溢出（**严格跳过 `type="password"`**），动态写入原生 `title`，离开时核对当前 `title` 仍等于自写值才还原。

### 3.4 8 档同源 Motion、浮层手感、三色圆点与原生 Chrome

| 语义 Token | 时长与曲线 | 核心用途与避坑要点 |
| :--- | :--- | :--- |
| `--press` | `50ms cubic-bezier(0.25, 0.1, 0.25, 1)` | 按压缩放 `scale(0.98)` 即时触觉 |
| `--hover` / `--fade` | `120ms cubic-bezier(0.25, 0.1, 0.25, 1)` | 悬停填色、淡入淡出、**浮层利落退场** |
| `--morph` | `200ms cubic-bezier(0.22, 1, 0.36, 1)` | 图标变形、Segmented 滑块 |
| `arrival` | `240ms cubic-bezier(0.23, 1, 0.32, 1)` | 对方/Agent 新消息轻弹（零过冲） |
| `--layout` | `300ms` 临界阻尼弹簧（`bounce: 0`） | 面板展开、手风琴、**浮层入场**（不对称于 120ms 退场） |
| `--send` | `400ms cubic-bezier(0.33, 1, 0.68, 1)` | 自己发出消息推升旧列表 |
| `SLIDE_MS` | `420ms` 同 `--spring` | 列表排序 FLIP（检测 `grid-template-rows` 折叠中则跳过） |
| `flash` | `700ms cubic-bezier(0.23, 1, 0.32, 1)` | 队列回填输入框的一次性描边闪光 |

- **桌面浮层五项防出戏细节**：
  1. `[data-ending-style]` 立刻 `pointer-events: none` 防后台退场透明层吞点击；
  2. `AnchoredMenu` 向上展开时 `fromEnd` 将搜索框贴底并初始滚到底部贴近鼠标；
  3. `borrowFocus` 在右键行内编辑框时捕获拦截 `blur/focusout` 防误提交（归还焦点前先查 `activeElement` 是否已主动移走）；
  4. `closeMenuOnly` 点击外部只关菜单不顺手关父 Sheet/Dialog；
  5. 终端标 `data-captures-keys` 隔离 `Esc`，浮层开启计数挂 `.overlay-open` 暂停标题栏窗口拖拽。
### 3.5 三色通知圆点、菜单栏图标与纯 NSH 原生 Notch Island

| 通知 / Chrome 要素 | 精确规格与色值 | 避坑与纪律 |
| :--- | :--- | :--- |
| **`Needs you` 圆点（最高优）** | 琥珀 `#F0A030`，桌面 `8px` / 移动列表 `10pt` / Tab `8pt` | 打开查看绝不清除，仅显式审批/回答后由服务端清除 |
| **`Failed` 圆点（次优）** | 珊瑚 `#C4503E`（亮）/ `#E07A66`（暗），WCAG `>= 4.5:1` | 刻意偏暖区别于正红 `--danger`；已看降为 `45%` 透明，折叠分组不回退展示死点 |
| **`Unread` 圆点（基础）** | 墨色 `#1A1C1F`（亮）/ `#DFDFDF`（暗），零数字红丸 | 严格仅可见会话发 `markRead`，工作中不挂白点 |
| **菜单栏图标（Tray）** | 原生系统菜单 + SF Symbols + `onMenuOpen` 懒构建 | 待审/用量直出顶层；**隐藏开关仅放 Settings**（禁放托盘菜单），配 `Application.on("reopen")` 拉起主窗 |
| **Notch Island（NSH）** | `Display.cutouts` + `Window(kind="panel", pointerEvents="box-none")` | OS 级穿透零 60Hz 轮询；固定展开盒防 Tab 切跳；`⌥Y`/`⌥N` 不抢焦点审批；息屏立即停动画 |

---

## 四、持久 Bot、异步 Threads、Plan 只读线程与多 Bot 群聊铁律

### 4.1 `Chat ≠ Session`、异步工作箱与四态 `Phase`

```text
用户 ──▶ 主聊（Coordinator：随时可聊、绝不阻塞）
            │ add_task / update_task / steer_task
            ▼
定时触发 ──▶ Event Box（PG17 持久化队列 + 纯函数席位调度器）
            │
 /plan ───▶ Worker Threads / Plan 只读线程（逻辑 Fork 复用冻结 <system>）
            └── 审批/选择卡带弱标签穿透回主聊 · 完工自动投递简报
```

- **时间线永续、Session 易耗**：底层 LLM Session 休眠、换模型、Fallback 或 Rollover 对用户无感，仅用户主动 `/new` 画分割线；Composer 上方用 1 行 **Work Capsule** 汇聚全局感知（`待审批 · 1` 或 `运行中 · <标题> · <耗时>`），完工自动投递简报（服务重启扫描未送达自动补发）。
- **四态 `Phase` 与 5 分钟 Watchdog 巡检表**：

| 阶段 / 巡检信号 | 责任归属（`Next`）与席位策略 | 阈值与处理策略 |
| :--- | :--- | :--- |
| `Turn` | `Next::Thread`（占席位） | 正常推理与工具执行；Watchdog 查 **looping（6 次同工具同输出）**、**failing（5 次连败）**、**quiet（60m 零新条目，扣休眠时长）** |
| `Background` | `Next::Thread`（占席位） | Turn 结束但有后台构建/CI 子进程运行，绝不误判完工或卡死，待子进程收尾唤醒写 Report |
| `Awaiting(...)` | 等外方 `seat: false` 让出席位；等用户保席位 | 审批卡悬置 **2 小时**提醒一次；用户给已结束线程发消息可突破席位上限 `reopened` 唤醒 |
| `Settling` | `Next::Host`（催交简报） | 无活可干也没等谁时给 **15 分钟**死线（`SETTLE_DEADLINE_MS`），超时判 `NoReport` 失败 |

- **用户主权与 7 天归档**：用户手动 Stop 的任务（`stopped_by = user`）Bot 无权重启；用户改过的标题（`title_by = user`）Bot 无权覆盖；超过 7 天已结束任务迁入分页冷归档，保持活跃 Work Capsule 轻量零膨胀。

### 4.2 自动 Worktree 与 Plan 只读规划线程
- **自动 Worktree 策略与六态清理**：
  - 默认 `sideBySide`（同仓第 2 并发自动分 Worktree），另支持 `always` / `off`；语义分支校验两段单斜杠 `<= 64` 字符，撞名自动 `-2..20` 回退；
  - `cap-std` 安全复制 `.worktreeinclude`（拒敏感凭据与符号链接穿越），`sharedFolders` 软链自动写 `info/exclude` 防 `git add -A` 误提交；
  - 清理走六态机 `InUse -> Settling -> Removing -> Kept | Removed | Gone`：仅 `git status` 全干净且已合并入 `HEAD` 且未 lock 才先摘软链 → 原子 `rename` 到 `.trash/` 后台无超时删除 → `worktree prune` + `branch -d`（绝不 `-D`），有产出的一律 `Kept`；
  - 同仓多 Worktree 每 5 分钟在内存跑 `git merge-tree`（忽略 Lockfile 与 `linguist-generated`），仅真代码冲突时单向提醒后启动线程。
- **Plan 只读规划线程**：`/plan <topic>` 秒开、不排队、不占工作席位；云端物理裁剪所有写工具，本机 `zeroclaw_local` 移除写工具、外部 CLI 强制 OS 内核只读沙箱（无法锁死直接置灰**拒绝假只读**）；`save_plan` 写入版本化表（单版 `<= 64 KiB`）；未转执行前保持 `planOpen` 置顶不归档；Agent 仅能调 `propose_start_work`（2–6 个无环子任务）弹人类确认卡，任何后续对话或新 `save_plan` 立即作废旧卡；确认后新建干净执行线程只喂定稿方案文本，并建立双向引用。

### 4.3 多 Bot 群聊防锚定调度、Quote Reply 与记忆实证

| 用户输入形态 | 唤醒对象 | 执行与收口规则 | 实测收益（80 组双引擎对照） |
| :--- | :--- | :--- | :--- |
| **未 `@` 任何人** | 仅 1 个：待审批卡者 > 末位发言者 > 首位 | `(pass)` 顺延下一位；全员 pass 发单行静默提示 | 避免全群乱答；优先接续待决策 Bot |
| **`@A @B @C`** | A、B、C | **A、B 盲写并行**（互不可见），**最后 `@` 的 C 融合汇总** | 信息不对称锚定错误率 **85% → 5%** |
| **`@all` / `@all @B`** | 全员 | 附 `@B` 则 B 收口，否则按默认路由选末位 | 耗时 **-26% ~ -33%**；Claude Token **-27%** |
| **Quote Reply Ann + `@Ben`** | Ann、Ben | 被回复者自动前置，Ann 先并行、Ben 末位收口 | 显式键入优先于隐式回复，秩序唯一 |

- **固化防锚定引导词（`asked.rs`）**：首轮并行者必须①先报独有事实、②给一条反对自己观点的理由、③缺失信息指明问谁不猜、④声明「这是观点不是干活，严禁改文件」；末位直接给结论 + 一行未决项，非必要绝不反问；单 Bot 设超时熔断防卡死汇总。
- **防死循环与防串台铁律**：
  1. 单 Bot 引导词要求**终结「谢谢/寒暄」绝不 `(pass)`**，防止顺延把全群逐一唤醒；
  2. Bot 回复正文中的 `@name` **永不触发唤醒**，Bot 间协作只走结构化非阻塞工具（入队即返 `queued` 天然无死锁，受 `hops > 0` 用量刹车 + PG17 原子 `continue_chain` 保护防双击）；
  3. Quote Reply 整条截断 `500B`、划选 `reply_part` 截断 `4,000B`（不要求为 Markdown 源码子串防误拒），以宿主 `<replying_to>` 注入并与 `content` 物理分列，**Dreaming 绝不把被引用内容提取为用户记忆**；
  4. NSH 启动本地 Claude Code 注入 `crossSessionInbound: "refuse"` + deny `ListAgents`（**绝不 deny `SendMessage`** 防破坏 Subagent），Qwen Code 走独立系统配置且 fail-closed。
- **记忆工程实证**：52 题回归评测（51/52 通过）证实**确定性关键词硬断言**远优于 LLM-as-a-Judge（假阳性达 63%）；群聊 Dreaming 强制 **`add-only`**，并提供 `remember_person` 开关控制个人偏好写入；不在聊天流刷记忆写入噪音卡。

### 4.4 Bot 工作目录边界：Own Folder 启示与 FDBase 落位
- **Codync 的经验**：曾将 Bot 直接绑定用户项目目录导致跨项目污染与建 Bot 门槛过高，最终迁移为「每 Bot 住在自带静默 Git 版本快照的 Own Folder（每 Turn 前后自动 `git add -A`，排 `>50MB` 与 `index.lock`）+ 外挂 `projects[]` 列表按需开放只读/编辑」。
- **FDBase 架构转译**：
  1. **云端零宿主机目录**：云端 Bot 天然活在 **Space 统一工作区（`workspace_nodes`：Page/Table/File + `MemoryHub`）** 内，原生具备多租户 RBAC、版本历史与审计，严禁在 `fdbased` 宿主机给 Bot 建本地文件夹；
  2. **本机仅做受控 `projects[]` 绑定**：仅在 `apps/NSH` / `fdbase-node` 为绑定本地 Harness 的 Bot 配置 `bound_node_slug` + 经 `FolderTrustStore` 授权的 `projects[]` 列表与 `worktree_mode`，防止未授权路径越权或隐式读入陌生仓库规则。

---

## 五、移动端随身指挥台：端侧语音、私密推送、灵动岛与 Share Extension

### 5.1 端侧语音实测精度与 5 大音频避坑

| 语料（Apple Silicon macOS 实测错误率，越低越好） | 旧 `SFSpeechRecognizer` | `DictationTranscriber` | `SpeechTranscriber`（首选） |
| :--- | :---: | :---: | :---: |
| 英文朗读（LibriSpeech） | 7.6% | 7.1% | **2.5%** |
| 中文自然对话（ASCEND） | – | 10.9% | **3.2%** |
| 中英混杂对话（ASCEND） | 23.9% | 23.2% | **16.3%–16.9%** |
| 标点完整率 | 10%–55% | 10%–55% | **近乎 100%** |

- **Apple `SpeechAnalyzer` 红利（iOS/macOS 26+）**：全本地运行且**仅需麦克风权限**（免 `NSSpeechRecognitionUsageDescription` 弹窗），经 `AssetInventory` 按需下载系统共享模型（零 IPA 体积增量），旧系统弱链接回退 `SFSpeechRecognizer`。
- **5 个必避音频/识别血泪坑**：
  1. 停止下载**必须调 `AssetInventory.release(reservedLocale:)`**（仅 cancel Task 停不住下载），预留新语种前须先 release 旧语种（约 5 槽上限）；
  2. 默认首选语言必须遍历 `Locale.preferredLanguages`（绝不用 `Locale.current`），且仅传入 `supportedLocales` 明确支持的 locale（否则直接终止进程）；
  3. `MicTap` 须从 `inputNode.inputFormat(forBus: 0).sampleRate` 取硬件真实采样率，>2 声道显式设 `channelMap = [0]`；**未运行的 `AVAudioEngine` 严禁访问 `inputNode`**；
  4. 开启语音处理或切 AirPods 必发 `AVAudioEngineConfigurationChange` 并停 engine，恢复时必须**重新 `connect(player, to: mainMixerNode)` 并重装 Tap**，否则播放器永不回调导致永久卡死；
  5. `PauseDetector` 用 16kHz 音频相对底噪（`+0.12` / 40% 峰谷差）+ 文本增量双轨断句且时钟严格走样本时长；`SpeechScript` 修正中英空格、`3:00 -> 3点` 与繁简按词转换（错字率 16/万→5/万）。
### 5.2 原地听写条（`DictationBar`）、云端分片 STT 与 macOS 双击 `⌘`
- **单行原地替换、零跳动**：从模型下载（`Getting ready… 42%`，250ms 轮询进度）→ 实时收音（`X` + `VoiceWave` 每 0.1s 一柱向左推移 + `Stop` + 原生 `Send`）→ 云端转写（`Transcribing…`）全程复用同一行高度，绝不弹独立录音 Modal 遮挡对话上下文；开启 Reduce Motion 变为静止点阵明暗呼吸。
- **`DictatedText` 并发编辑与 `generation` 防串台**：把输入框拆为 `head`（听写前草稿）+ `words`（本次听写）+ `tail`（听写期间手打内容），每次识别仅更新中间 `words` 段，点 `X` 精准撤销 `words` 不伤草稿；每次 start/stop/discard 递增 `generation`，所有异步回调核对代际防切会话串台。
- **云端备选分片规范**：按 **20s 分片（尾片 `< 0.5s` 并入前片，总长 `< 0.5s` 视误触丢弃防 Whisper 幻觉）× 3 路并发**，单片 55s 超时（客户端等 60s），429/503 按 `Retry-After` 重试最多 2 次。
- **macOS 免权限双击 `⌘`**：监听 `NSEventMaskFlagsChanged` + `CGEventSourceSecondsSinceLastEventType`（上次按键/鼠标点击距今秒数），**零辅助功能与输入监控权限弹窗**；单按 `< 0.3s`、期间无其他键/点击、间隔 `< 0.4s` 唤醒听写（`⌘C/V/Click` 零误触），说完单击 `⌘` 停止提交。

### 5.3 私密推送、Live Activity、小组件与 Share Extension
- **端到端密封推送与 5 类“只显示 Done”排障清单**：
  - APNs 只传通用兜底句 + 路由字段 + 设备公钥加密 `sealed`；iOS `NotificationServiceExtension` 读 Shared Keychain（`AfterFirstUnlockThisDeviceOnly`）**零网络本地解密**（标题 `<= 80` 字、正文 `<= 400` 字）并转 `INSendMessageIntent` 显示 Bot/群头像（转换后须显式恢复 `.passive` 静默等级防被吞）；
  - 根治锁屏回退兜底文案须逐项核查：① 历史废弃多设备身份并存；② 随机 ticket 未原子替换；③ App 与扩展签名后实际 `KeychainAccessGroups` 前缀不一致；④ 设备重启首次解锁前访问密钥；⑤ 扩展 Principal Class 命名不匹配；
  - 支持 4 档分级（`off` / `needed` / `important` / `all`）与物理 Token 去重（410 清理）；App 角标默认关，开启**仅计 `Needs you`**。
- **Live Activity 隐私与稳定性铁律**：
  1. APNs 远端更新**严禁携带自由文本**（仅 `{status, startedAt}`），前台长连才写步骤文案；
  2. 用 4 段真实阶段胶囊表达进度（排队 → 工作中 → 待处理 → 完成/失败），绝不编造假百分比；
  3. 统一 **15 分钟 `staleDate`** 诚实变灰「更新延迟」；终态滞留 **60 秒**自动收起；
  4. **血泪禁令**：绝不可给 `Text(startedAt, style: .timer)` 加 `.fixedSize()`（会导致整张锁屏卡片黑屏）；显式设 `.background` + `.activityBackgroundTint` 防浅底浅字；录音走 `LiveActivityIntent` 原地静默执行，高危审批始终拉进 App 核验。
- **小组件与 Share Extension**：
  - WidgetKit（`BotsWidget` + 2×2 可编排 `TeamWidget` + iOS 18 `UrgentBotControl`）切服/登出 1s 内清空 App Group 快照防串台；额度组件 Timeline 踩点对齐 `nextReset + 1s`；
  - Share Extension **扩展内直发**（禁私有 `openURL` 防拒审），置顶 `Recent` 最近 3 目标默认选中首项，用 `.mappedIfSafe` 内存映射读取 `<= 100MB` 文件严守 ~120MB OOM 红线（缩略图 `<= 120px`、HEIC 转 JPEG），附 `pasted` 记忆隔离标记与 `clientNonce` 幂等键。

### 5.4 随身语音通话（Voice Call · P2 储备架构参考）
- **非侵入悬浮胶囊**：通话条悬浮在对话顶部，下方聊天流仍可读可滚动可点审批卡；「已连接」以收到 setup 响应且麦克风出首帧为准（15s 超时）。
- **三引擎热切与断线降级**：统一抽象 `OnDevice`（零费用） / `CloudSpeech`（宿主机代理，Key 不出宿主） / `Realtime`（短期 token）；通话中改设置不断线合并同一记录，云端连败 3 次或额度耗尽平滑降级至端侧。
- **接线员模式与聊天流洁癖**：语音层作为接线员调用 `send_to_bot`/`answer_approval`/`stop_bot`，附带用户原话 `from: voice` 防语音改写污染记忆；长任务进度每 `15s` 播报一次变更、静默 `45s` 补播；通话期间问答带 `callId` 隐藏，挂断后折叠为单条带摘要标题的语音记录。
- **合规与平台红线**：明确放弃 CallKit（规避审核摩擦与系统通话冲突），走 `UIBackgroundModes: audio` + `LiveActivityIntent` 原地静音/挂断；提交 App Review（Guideline 2.5.4）必须附带可同时看见锁屏操作与听见扬声器声音的真机外录视频。

---

## 六、Agent 运行时、Fallback、额度感知、CacheTtl 与三层权限引擎

### 6.1 5 级 PATH 水合、运行期 Fallback 故障矩阵与 `agent-shim`
- **5 级顺序 PATH 水合**：`PATH_FIRST` → **Login Shell `PATH`**（严格高于 GUI 默认 `/usr/bin`）→ 当前进程 `PATH` → 扩充 `well_known_dirs`（Homebrew/mise/fnm/pnpm/cargo/bun + `~/.nvm/versions/node/*` **数字版本号降序**）→ 内置目录，并回写子进程 `PATH`。Unix 探测走 `SHELL -ilc "printf '%s' \"$PATH\" > '<0700_tmp>/out'"` + 8s 超时强杀（免疫 `.zshrc` 后台进程卡死 stdout 管道）；Claude 长参数统一落盘 `0700`/`0600` **固定会话路径**（避 Windows `claude.cmd` 换行/8191 字符限制且保 Prompt Cache 前缀）。
- **Fallback 故障语义与多粒度冷却阶梯表**：

| 故障分类 | 断网前置 | 冷却维度与时长 | 特殊处理要点 |
| :--- | :---: | :--- | :--- |
| `UsageLimit`（先于 429 判定） | 否 | 账号级或 `(account, model)` 级至精确 `resets_at` | 同账号先降模型保 Session；流式 `⚠` 限额提示缓冲拦截 |
| `RateLimited` / `Overloaded` | 是（3s TCP） | 阶梯 `1 -> 5 -> 25 -> 60m`；10m 复发翻倍（顶 7d） | 断网原地等待零记冷却，联网后清断网前 30m 误记冷却并从链顶重发 |
| `OutOfCredits` / `SignedOut` | `SignedOut` 是 | `OutOfCredits` 6h；重新登录立即 `kv_take` 提前唤醒 | 背景一次性任务仅允许账号级原因记全局冷却 |
| `NotStarting` / `ModelMissing` | `NotStarting` 是 | `NotStarting` 5m；配置/模式缺失零冷却仅跳过 | 全链限额耗尽且开 `autoResend` 时按最早重置时间自动重发 |

- **零调用 Handover Ledger & `agent-shim`**：
  - 规则提取已改文件（`<= 10`）、命令（`<= 6`，失败优先、合并 `(×N)`）、运行服务（`<= 6`）+ 目标窗口 `min(window/10, 20K tokens)`（**CJK 按 3B/token**）；仅新引擎建好 Session 后插入 `A → B` 分割线，主引擎恢复亮 `Recovered` 绿点 + **Switch back**；
  - `agent-shim` 运行独立版本副本并先跑 `--version` 预热 macOS Gatekeeper；落盘后每 300ms 回 `Ack`，用 `(socket, line_no, kind)` 防重放重复；`.pids` 记 `(pid, start_time, boot_id)` 精准清孤儿树（`NESTED_GRACE 5s / DEADLINE 7s < EXIT_GRACE 10s`）；用 `#[derive(Handoff)]` 编译期强约束每个字段标注 `durable`/`derived`/`live`。

### 6.2 零调用订阅窗口、5 层 `CacheTtl` 与「先压后建」Rebase
- **零调用额度采集与默认全关刹车**：绝不起推理 Turn，失败留旧窗口静默标 `Out of date`。
  - Claude 走 `claude -p /usage --output-format stream-json --no-session-persistence --strict-mcp-config --mcp-config '{"mcpServers":{}}' --settings '{"env":{<清空6路由变量>}}'`（保留 `HTTPS_PROXY`）+ 对话流 `rate_limit_info.unifiedWindows`；
  - Codex 走 `account/rateLimits/read`（20s 超时，丢弃过期窗口）；Antigravity 走 `agy usage --json`（`BROWSER=true`）；坚决不探测需真实 Turn 的 CLI；
  - 所有 **Usage Brakes 默认全关**、零隐藏常量、开关 + 步进阈值 + 一句话说明、触发必显式可见且附 Continue：

| 刹车类型 | 建议默认阈值（初始开关均为关） | 作用范围与恢复机制 |
| :--- | :---: | :--- |
| `slowNearLimit` | `75%` 窗口用量 | 并发 Worktree 自动降为单线程 |
| `pauseNearLimit` | `90%` 窗口用量 | 暂停 `hops > 0` 无人工 Bot 链式协作，发 Continue 卡片 |
| `backgroundNearLimit` | `75%` 窗口用量 | 延后后台 Dreaming、例行巡检与 Watchdog |
| `conversationRounds` / `groupRounds` | `8` 轮 / `3` 轮 | 防止多 Bot 互拉失控烧币，超限停下等人工确认 |
| `routineQueue` / `waitingTasks` / `createdBots` | `16` / `20` / `20` | 防止 Webhook 洪峰或递归建子 Bot 无限繁衍 |
- **5 层 `CacheTtl` 活体感知引擎**：

| 优先级 | 来源 | 判定规则与工程要点 |
| :---: | :--- | :--- |
| **1** | `Reported` | API 实报（如 Anthropic `ephemeral_5m` / `ephemeral_1h` 写入分桶、`isUsingOverage`） |
| **2** | `Setting` | 显式环境或 Provider 配置覆盖 |
| **3** | `Observed` | 停顿后首调：`before >= 50K` 且未命中 `<= 1/4` 判 `Kept`；同前缀且 `read == 0` 判 `Gone` |
| **4** | `Stated` | 编译进二进制的 `prompt_caches.json` 静态事实库 |
| **5** | `Unknown` | 未知，绝不猜测为冷缓存 |

- **「先压后建」Rebase 经济学**：盈亏平衡公式 `size * read + 8K * output + 50K * write <= size * write`（下限 100K）。热缓存期非撤权变更（7 类 `<warm_patch>`：memory/skills/profile/instructions/connectors/nodes/settings）一律尾注；压缩或长 TTL 过期前 5m 空闲 Rebase 必须**① 保持旧前缀趁热压缩（0.05× 读价，附 `keep_list` 跳 XML 块）→ ② 停机 → ③ 加载新前缀/新工具重启 → ④ 折叠旧 patch**；坚决不开 Keep-Warm Ping（8 次 ping = 1 次压缩）。

### 6.3 Mode × Ceiling × OS Sandbox 三层正交与 Stored Actions
- **三层正交解耦**：
  1. **Agent Mode**：跨 Agent Fallback 经 `Modes::stand_in` 选 `<= wanted` 最宽松模式（`UNKNOWN` 永不替身，无匹配宁拒跑不提权）；
  2. **调用方 Ceiling × 污点传播**：任意回合 `Effective = min(caller, accessLimit, message.level, agentMode)`，受限回合仅开放只读白名单、剥离审批卡 `allow_always`、禁低信任消息混批或插队进宽松 Turn、`level` 随消息落盘防重启丢失；
  3. **OS Sandbox + 窄 Token**：只读/低信任回合强制 OS 沙盒（平台不支持则 `Auto` 降 `Ask`），沙盒内 MCP 持会话绑定窄 Token 封死横向越权。
- **Stored Actions 跨重启原子状态机**：`pending -> approved -> executing -> done|failed`（或 `denied|expired`）全程单条 SQL CAS；配随机 UUID 幂等 `call_id` + 只读 `await` 端点（断连重连绝不重跑权限 Gate）、`base_revision` 乐观锁防陈旧覆盖与 `270s` 超时对齐（小于上游 300s MCP 超时）；重启重放审批卡**必须先于自动放行逻辑回绑**，杜绝重启变自动批准。

---

## 七、自治任务、外部浏览器契约、无感同步与工程门禁

### 7.1 Routines 自治可靠性与 Workflows 安全护栏
- **Routines 五大工业细节**：
  1. **Host 单真源编译日程**：客户端只交轻量 DTO（`hourly`/`daily`/`weekdays`/`weekly`/`custom` + IANA 时区），后端统一解析、计算下次运行与生成中文自然语言摘要；显式配置 DST `FixedTimeRule::NoWildcard`（春跳缺口后补跑一次、秋回固定时刻只跑一次、步进两轮都跑）；编辑复合/间隔触发器保留 *Keep existing triggers*，绝不把 `interval` 静默篡改为墙钟 `cron`；
  2. **`(pass)` 静默完成与连续折叠**：回复为空、纯 `(pass)` 或句尾 `(pass)`（排除 `- lint (pass)` 清单行）静默完成不发未读点；连续无正文空跑折叠为单行 `值班巡检 · <名> (N 次无异常)`；关闭展示后自动向前补页防白屏错觉；
  3. **基于副作用的分级重试（`acted_in_turn`）**：未调非只读工具失败走 `1 -> 5 -> 15m` 静默重试；已行动/超时/3 次耗尽停转人工重试卡片，杜绝重复发消息或重复写库；
  4. **登录失效自动挂起（`setup_wait`）**：未登录/鉴权失败在短重试中成功率仅约 `0.1%`，直接取消后续排队触发、只提醒 1 次并改为 24h 探活，恢复或手动运行即自动解冻；
  5. **跨轮覆写式 `progress_note`**：硬限 `2,000 token` 超限拒写不截断（防切掉末尾待办），裹 nonce 标签注在用户侧不击穿 `<system>` 缓存，写入经敏感模式过滤。
- **Workflows 安全护栏（取思想、不嵌 JS 引擎）**：
  - FDBase 坚守纯 Rust PG17 `core.workflows` Kahn DAG 与 `SopGraph`（绝不引入 `boa_engine` JS 子进程破坏 `<= 26 MiB` 红线），但直接吸收其五道安全护栏：① 触发器/Webhook 入参强制 `PromptNonce` 围栏防注入；② Bot 自建自动化强制过 HITL 审批卡且运行时二次校验禁止跨 Bot 越权；③ 外部修改受控定义文件自动冻结触发直到人工核验摘要；④ 复杂结构化输出本地 `jsonschema` 校验与最多 4 次纠偏；⑤ 移动端（iOS）克制为「只读查看 + 审批」，不做强行画图。

### 7.2 项目级设置桥接、外部浏览器 MCP 契约与安全净室导入
- **项目级设置与三处真机血泪修补**：
  1. **`.mcp.json` 绝不裸软链**：Worktree 或独立目录会话中相对路径会全挂，改走项目目录包装器在真实项目目录拉起，且服务 `env` 经环境变量传入（严禁拼命令行防 `ps` 泄密）；
  2. **Claude `hooks` 工作目录改写**：Claude Code 固定把 `CLAUDE_PROJECT_DIR` 设为启动目录导致项目安全 Hook 静音失效，必须包裹命令切回真实项目目录执行，并在用户改写 `.claude/settings.local.json` 后仅增量同步 `hooks` 段；
  3. **Codex 信任链 + 10s OAuth 优雅退出 + 代理透传**：仅镜像用户在原配置中已信任的项目；停止外部 CLI 先关 `stdin` 给 **10s 宽限期**保 OAuth Refresh Token 落盘；透传系统 HTTP/HTTPS 代理自动向 `no_proxy` 注入 loopback 并剔除 SOCKS 防搞崩 Python `urllib`。
- **外部认证浏览器 MCP 契约（解耦接入、不捆绑 380MB 内核）**：
  - **工具分级（20 语义 `@eN` 工具）**：10 只读（`navigate`/`history`/`snapshot`/`read`/`scroll`/`wait`/`screenshot`/`tabs`/`downloads` 列表/`ask_user`）vs 10 读写（`click`/`fill`/`select`/`type_text`/`evaluate`/`upload`/`downloads` 落盘/`dialog`/`close` 等），Plan 只读会话自动裁剪写工具；
  - **安全准入与人工接管**：严禁无鉴权 `127.0.0.1` 调试端口、严禁 `file://`、严禁 `--no-sandbox`；复用 L1 HITL 承接 `ask_user` 接管；交还控制权（或 5 分钟无人看管超时回收）前自动清空所有密码框（含 Open Shadow Root 与切为明文显示但带 `password/passwd/pwd` 特征的输入框）并重置 Tab 历史，清空失败直接关页拒绝归还。
- **净室导入与 60 秒开箱迁入**：
  - 探测与导入接口锁死 `LOCAL_ONLY`（拒非 loopback）；解包前先扫全清单（限 `<= 5,000` 条目 / `<= 500 MiB`），硬拦截 `..` 路径穿越、符号链接、`.env*`、`*private*key*`、嵌套压缩包、`.git`/`node_modules`；单 Bot 失败局部回滚，不导出聊天记录与 Vault 凭据；配合标准 `export-skill.md` 低摩擦迁入外部工具配置。

### 7.3 断线无损同步、路由竞速、6 位 SAS 与权限隔离原则
- **断线无损同步**：持久单调 `rev` + `boot_id` 首帧 `hello(boot_id, current_rev, catchUp)` + 先订后追；`boot_id` 变更或 `hostRev < rev` 无条件归零重拉，后台 `refetchAll` 原子替换零闪白；`windowFloors` 防止旧消息改写插出历史空洞；掉线设 `dropGrace = 5s` 防抖（鉴权失效 `0ms` 透出）。
- **直连竞速与休眠唤醒**：多候选路由（Tailscale / 过滤容器网桥后的 LAN / 公网）**1.5s 并行握手竞速**，App 回前台与切网自动重跑；每 5s 检测墙上时钟跳跃（`Pulse`），笔记本休眠唤醒 10s 内清僵尸长连摆脱 60s 等待。
- **远程 6 位 SAS（Commit-then-Reveal）与登出分离**：新设备生成随机 `nD` 先提交 `SHA-256` 承诺 → 主机锁定随机 `nH` → 设备揭露 `nD` → 双方独立算 6 位校验码人工核对（抗云端中间人，单次碰撞率 `10^-6`）；「日常登出（保设备密钥免重配）」与「彻底注销（吊销密钥）」严格分离。
- **若未来插件化桌面 GUI 操控的三条隔离铁律**：macOS 录屏与辅助功能权限仅归独立签名 Helper 进程持有（Unix Socket `LOCAL_PEERTOKEN` 验签，主进程零权限防子 Shell 继承提权）；单机互斥电脑锁遇审批/人类接管自动释放；预览流默认点击开启且 5 分钟无操作自动暂停。
- **跨电脑远程算力委托与休眠唤醒交互启示（赋能 FDBase `Z-04`）**：
  1. **固定工具清单保缓存**：`remote_*` 工具签名恒定不变，运行时按目标机本地授权矩阵（`files`/`shell`/`screen` + 沙盒 + 目录白名单）校验，节点上下线变化仅经 `<warm_patch kind="compute_nodes">` 增量通告；
  2. **幂等与异步 Job 化**：变更类 RPC 保留 `10 分钟` `call_id` 幂等结果缓存；长命令超时自动转后台 Job（断线不杀、重连续读日志与 Diff，撤权时 3s Kill Switch 级联强杀）；云端发起方访问本机强制二次确认；
  3. **无感按需唤醒体验**：不设生硬的独立 Wake 按钮，发消息/打开会话自动触发唤醒并在全端统一展示柔和的「正在唤醒…」状态（超时 5 分钟才降级离线）；空闲窗口支持软更新搭便车零打断用户。

### 7.4 500ms 静态门禁、多端共享黄金 Fixtures、Stand-in 与无痛更新

| 黄金 Fixture | 覆盖边界 | 消费端与防漂移门禁 |
| :--- | :--- | :--- |
| **`ui-story.json`** | 固定时间戳与随机种子的完整故事流 | Web/NSH/iOS 视觉回归单真源，落后于 Demo 源码测试直接失败 |
| **`long-words.json`** | 42 字段中英超长无断行词与超长嵌套路径 | 全端 `text-fit` 几何测字注入，专杀撑爆卡片与挤扁图标 |
| **`bare-links.json`** | 21 条裸链（含 `localhost`/括号/标点/XSS 拒识） | Web/NSH/iOS Markdown 单测共用，保链接解析与安全 100% 一致 |
| **`artifact-pages.json`** | 25 种 `100vh`/`fixed`/`adoptedStyleSheets` 极端页 | 专测预览器注入脚本与宿主浮层绝不遮挡底栏 `#last` |

- **源码级视觉与反 Flaky 门禁**：
  1. 无编译 Token Lint（支持 `--fix` 补 import）+ 跨端 Spacing/Radius 刻度一致 + `text-fit` 静态/几何双轨（覆盖 `688/768px` 窄窗与最大字号）；
  2. 禁空 `catch`、禁无理由 `disable`（Rust 推 `#[expect(..., reason = "...")]`）、源码级禁 `fixed-sleep`（`waitForTimeout`/`setTimeout`）、禁 `locator.screenshot()`/`clip`（强制全屏内存裁剪 `shoot()` 防重排挂死）；
  3. 同机 `base vs HEAD` 零容忍像素对比（固定时钟、禁非滚动动画、关亚像素、连续 2 帧静止），基准图缓存在本地不提交入 Git。
- **Stand-in 假 CLI 与 CI 反回归铁律**：
  1. 本地 Harness E2E 通过 `PATH_FIRST` 注入同名假 CLI 脚本 + `REFUSE_REAL_AGENTS` 日志标红，绝不触碰开发者本机真实登录态；
  2. `fix:` PR 自动跑 **`pr-prove` 回退反向证伪**（HEAD 必绿、回退非测试改动至 base 至少 1 用例必红），根除假回归测试；
  3. E2E 变更自动跑 **变频 CPU 节流（`1/1.5/2/2.5/4×`）10 连 `burn-in`**，连跑 1 次失败即阻断合入。
- **无痛更新、兼容地板与克制公告**：
  1. 更新前查精确 `cut_off` 可中断性（放行有 Shim 保活的普通 Turn，仅阻拦无 Shim/录音/迁移）；桌面更新加单飞锁 + 2 分钟防重开标记 + 失败拉回旧进程；
  2. Wire 快照绑定 `min_client_version` 地板（删改字段未升地板拒绝刷新）；旧端兼容代码集中收口至单一 `old-host` 文件便于过地板后整删；
  3. 跨端 What's New 单文件仅留最新 1 条且媒体 `< 300 KiB`（首次安装不弹窗、仅进主界面弹出）；匿名遥测严守零用户内容/路径/错误原文红线，Debug 禁发且 CI 强制 `env=dev` 隔离；
  4. **评分与 GitHub Star 邀请节流**：纯行为触发（绝不在启动/登录/切前台弹，仅在第 5 次有效 prompt 到达后 `1s` 触发）、`120` 天冷却、滚动 `365` 天最多 2 次、每版本最多 1 次、不做情感预筛选（合规），并为 E2E 提供禁用参数（如 `-reviewInvitationOff`）配合 lint 门禁防止原生弹窗遮挡自动化点击。

---

## 八、高频工程避坑 Top 12 速查表

| # | 隐蔽暗坑 | 确定性防线 |
| :---: | :--- | :--- |
| **1** | 会话中途把动态记忆拼进 `<system>`，100% 击穿 Prompt Cache | `<system>` 仅放 Session 冻结热层，动态召回/增量放用户侧或 `<warm_patch>` |
| **2** | 流式输出时 `useEffect` 无条件滚底，强抢用户滚动条 | 单一所有权滚动 + 上滑 `> 1px` 让权 + `ResizeObserver` 同帧追底 |
| **3** | 决策卡复用自动审批通道，导致「自动批准」误选第 1 项 | `request_decision` 独立于权限审批，自动批准绝不代答 |
| **4** | `resync_required` 时用 `Math.max(lastRev, rev)`，重启 `rev=0` 死循环 | 收到 `resync_required` 无条件重置游标为 `ev.current_rev` + 校验 `boot_id` |
| **5** | GUI 启动进程 `PATH` 排在 Login Shell 前，`/usr/bin` 压住 Homebrew/nvm | Login Shell `PATH` 优先并用 `0700` 临时文件代替 stdout 管道防 `.zshrc` 挂死 |
| **6** | Live Activity 给 `Text(since, style: .timer)` 加 `.fixedSize()` | 严禁对 `.timer` 加 `.fixedSize()`（会导致整张锁屏卡片黑屏） |
| **7** | iOS 切换 AirPods / 开语音处理触发 `AVAudioEngineConfigurationChange` 死锁 | 恢复 engine 时必须重新 `connect(player, to: mainMixerNode)` 并重装 Tap |
| **8** | 仅 cancel Swift `Task` 停止 `SpeechAnalyzer` 模型下载 | 必须调用 `AssetInventory.release(reservedLocale:)`，且切语种前先释放旧槽位 |
| **9** | 群聊首位 Bot 对「谢谢」回复 `(pass)` 导致全群被顺延唤醒 | 引导词要求首位终结寒暄绝不 `(pass)`；Bot 正文 `@name` 永不触发二次唤醒 |
| **10** | 隔离 Claude Code 跨会话通信时一并 deny `SendMessage` | 仅设 `crossSessionInbound: "refuse"` + deny `ListAgents`，**保留 `SendMessage`** |
| **11** | 直接 `SIGKILL` 杀 Claude CLI 导致 OAuth Refresh Token 丢失 | 停止外部 CLI 先关闭 `stdin` 并给 `10s` 宽限期，子进程树设 `5s/7s < 10s` |
| **12** | E2E 测试用 `locator.screenshot()` 或真 CLI 导致 CI 挂死/误触账号 | 禁用 `locator.screenshot()`/`fixed-sleep`；本地 Harness 走 Stand-in + `REFUSE_REAL_AGENTS` |
