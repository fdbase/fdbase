---
description: 对标 Codync 9 维深度调研与 FDBase 源码实测沉淀的可执行 UX、运行时与工程质量任务书（C1–C18，含 P0/P1/P2 与 Wave 1–Wave 4 并行派发路线图）；执行专项修复、派发 gswarm 或验收前必读。
---

# FDBase 对标 Codync 交互手感与运行时打磨任务书（`docs/CODYNC_UX_POLISH_TASKS.md` · L2）

> **关联架构**：[CODYNC_INTERACTION_PLAYBOOK.md](CODYNC_INTERACTION_PLAYBOOK.md) · [ROADMAP.md §7](../ROADMAP.md) · [ADR-0006 记忆中枢](adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md) · [ADR-0007 内置 ZeroClaw](adr/0007-builtin-zeroclaw-default-agent.md) · **视觉规范**：[docs/design/visual-language.md](design/visual-language.md)
> **来源**：基于 `leepokai/Codync` 9 份源码级专题剖析与 FDBase `v1.0.0+` 现网源码逐行审计沉淀。全量任务严守 **纯 Rust 单二进制（`fdbased <= 26 MiB`）+ PG17 单真源（零 SQLite）+ NSH/Web/iOS（Android 暂缓）+ Tone UI 11 原则**；每条任务标注独立 `owned_paths` 与可机验验收标准，同 Wave 零文件冲突可直接 `gswarm` 并行派发。

---

## 一、任务总览矩阵（`C1`–`C18`）

| 编号 | 优先级 | 波次 | 主题 | 主要 `owned_paths`（完整列表见各节） | 前置依赖 | 状态 |
| :--- | :---: | :---: | :--- | :--- | :---: | :---: |
| **C1** | **P0** | Wave 1 | 根治 SSE 断线三隐患（`boot_id` 首帧 `hello` + 修 `resync_required` 死循环 + `dropGrace 5s`） | `server/.../events.rs`、`apps/web/src/api/client.ts`、`apps/NSH/src/lib/{api,store}.ts`、`apps/ios/.../URLSessionSSEClient.swift` | 无 | 已完成 |
| **C2** | **P0** | Wave 1 | 修复 Bot 记忆召回击穿 `<system>` Prompt Cache + 升级群聊「盲写并行 + 末位收口」 | `server/crates/fdbase-mod-bots/src/{domain,service}.rs`、`server/crates/fdbase-server/src/bot_executor.rs` | 无 | 已完成 |
| **C3** | **P0** | Wave 1 | 清理跨端视觉漂移（珊瑚红点/Fill-OR-Border/iOS 零数字角标）+ Smoothstep 10 阶羽化 | `apps/NSH/{theme.json,src/shell/TitleBarChrome.tsx,src/ui/*}`、`apps/web/src/{primitives,styles}/*`、`apps/ios/.../ToneChrome.swift` | 无 | 已完成 |
| **C4** | **P0** | Wave 1 | 修复 Web 流式抢滚 + 展开行顶边保护 + 审批卡脱敏限高折叠 + 单框 Composer/双击 `Esc` | `apps/web/src/{hooks/useSmartScrollAnchor.ts,views/ChatCanvas.tsx,views/chat/*}`、`apps/NSH/src/views/{agent,bots}/*` | 无 | 已完成 |
| **C5** | **P0** | Wave 1 | 修复 `edge-core` PATH 倒置/挂死 + 本地运行期 Turn Fallback（断网探测 + 规则 Ledger + Claude 文件化） | `apps/NSH/edge/crates/edge-core/src/{discovery,fallback,ipc}.rs`、`harness/claude_byok.rs`、`WorktreeAndLimitsPane.tsx` | 无 | 已完成 |
| **C6** | **P0** | Wave 1 | 修复 NSH & iOS 语音听写断口（原生 `SpeechAnalyzer` + `ToneDictationBar`）并点亮 iOS `FDBaseWidgets` 灵动岛 | `apps/NSH/native/speech-macos/**`、`fdbase-nshm/src/speech.rs`、`apps/NSH/src/ui/ToneDictationBar.tsx`、`agentState.ts`、`QuickCaptureWindow.tsx`、`apps/ios/{project.yml,Extensions/Widgets/**,Sources/*}` | 无 | 已完成 |
| **C7** | **P0** | Wave 1 | 补齐配对 `/pair-codes/preview` 404 断口与二维码弹窗 + 触发器 IANA 时区/`(pass)` 折叠/分级重试 | `server/migrations/0031_*`、`routes/{compat,bot_triggers}.rs`、`bot_trigger_scheduler.rs`、`trigger_*.rs`、`apps/{web,NSH}/.../bots/*`、`OnboardingViewModel.swift` | 无 | 已完成 |
| **C8** | **P1** | Wave 2 | `edge-core` Worktree 自动化 + `agent-shim` 接线 + 项目级设置桥接与跨会话隔离 | `apps/NSH/edge/crates/edge-core/src/{worktree,agent_shim}.rs`、`harness/{mod,project_settings,session_messaging}.rs` | C5 | 已完成 |
| **C9** | **P1** | Wave 2 | Plan 只读线程（`/plan` + 版本方案 + HITL 转执行）+ 异步 Event Box/Work Capsule + Bot 绑本机 Harness | `server/migrations/0032_*`、`fdbase-mod-chat/src/*`、`harness/zeroclaw_local/**`、`apps/NSH/src/views/bots/{BotsDialogs,BotsDrawer}.tsx`、`botsData.ts` | C2, C8 | 已完成 |
| **C10** | **P1** | Wave 2 | 跨 Agent Mode 偏序 × 调用方 Ceiling 污点传播 + PG17 `approvals` Stored Actions 原子状态机 | `server/migrations/0033_*`、`fdbase-core/src/approvals.rs`、`routes/approvals.rs`、`dto/approvals.rs`、`harness/modes.rs` | C5 | 已完成 |
| **C11** | **P1** | Wave 2 | 云端 PG17 Gateway Fallback 链 + 五层 Live `CacheTtl` /「先压后建」Rebase + 零调用订阅窗口直读 | `server/migrations/0034_*`、`fdbase-core/src/gateway/**`、`fdbase-platform/src/memory/*`、`edge-core/src/usage_limits.rs` | C2, C5 | 已完成 |
| **C12** | **P1** | Wave 3 | PG17 事务 Rewind + 异步决策卡 + 运行中模式切换 + Quote Reply 记忆隔离 + `team_delegate_task` 异步闭环 | `server/migrations/0035_*`、`fdbase-server/src/tools/bots.rs`、`apps/web/.../ZCodeModelSelector.tsx`、`apps/NSH/.../{ModelSelectorPopover,MessageEditCard}.tsx` | C2, C4 | 已完成 |
| **C13** | **P1** | Wave 2 | 桌面微交互精修（`Text-that-Fits` + 全局 Tooltip + `fromEnd`/`borrowFocus` + 动态托盘图标与隐藏开关） | `apps/web/src/{styles/theme.css,primitives/*,lib/*}`、`apps/NSH/src/{main.tsx,views/settings/AppearanceAndDiagnosticsPane.tsx,views/agent/TerminalPane.tsx}` | C3 | 已完成 |
| **C14** | **P1** | Wave 3 | 外部认证浏览器 MCP 安全契约 + `Z-04` 休眠 `Pulse`/后台 Job + mDNS 广播与 iOS 1.5s 路由竞速 | `docs/contracts/browser-mcp-contract.md`、`edge-core/src/{browser_guard,compute_node,task_executor}.rs`、`tools/node_dispatch.rs`、`apps/ios/.../{PairCodeURIValidator,RouteRacer}.swift` | C1, C7 | 已完成 |
| **C15** | **P2** | Wave 3 | iOS 随身指挥台闭环（`FeatureBots` + 加密 `NotificationService` + Share + WidgetKit/Control）+ macOS 双击 `⌘` | `apps/ios/Sources/FeatureBots/**`、`Extensions/{NotificationService,Share}/**`、`APNsPushPayload.swift`、`fdbase-nshm/src/voice_shortcut.rs` | C6, C7 | 已完成 |
| **C16** | **P2** | Wave 4 | 纯 NSH 原生 Notch Island（`Display.cutouts` + `box-none`）+ HTML Artifact 预览与防遮挡 + `ToneThinkingOrb`/Light Glass | `apps/NSH/src/shell/{NotchIslandWindow.tsx,notchIslandState.ts}`、`apps/NSH/src/ui/ToneThinkingOrb.tsx`、`apps/web/src/components/ArtifactViewerDrawer.tsx`、`apps/ios/.../ToneThinkingOrb.swift` | C3, C4, C13 | 已完成 |
| **C17** | **P2** | Wave 4 | 60 秒开箱引导（本机 AI 配置只读探测入 Vault + 值班模板）+ 净室 Bot `.zip` 导入导出 + 远程 6 位 SAS 授权 | `edge-core/src/provider_import.rs`、`fdbase-mod-bots/src/archive.rs`、`routes/setup.rs`、`apps/web/src/views/SetupView.tsx` | C7, C10 | 已完成 |
| **C18** | **P2** | Wave 3 | 工程质量与发布护城河（`text-fit`/`fixed-sleep`/`ios-design-lint` + 共享 Fixtures + Stand-in 假 CLI + `pr-prove`/`cut_off`） | `tools/*.mjs`、`docs/contracts/fixtures/**`、`apps/NSH/edge/tests/fixtures/bin/**`、`fdbase-updater/src/service.rs`、`docs/contracts/sse-shape.json` | C1, C5 | 已完成 |

---

## 二、P0 — 实测真 Bug、现网断口与视觉漂移清零（Wave 1 · 7 路零冲突并行）

### C1：根治 SSE 断线重连三隐患（`boot_id` 首帧 + 游标回退修复 + `dropGrace 5s`）
- **对标启发与现状根因**：
  1. `server/crates/fdbase-core/src/events.rs` 为纯内存 `EventBus`（`ring_capacity = 512`，重启 `current_rev` 归零、无 `boot_id`），客户端停在旧 `rev=200` 时若重启后产生 250 条事件，重连会静默丢失 `1..200`；
  2. `apps/web/src/api/client.ts` 与 `apps/NSH/src/lib/api.ts` 仅在 `rev > lastRev` 时更新游标，服务端重启 `current_rev=0` 下发 `resync_required` 时游标无法回退归零，触发无限重连死循环；
  3. 网络 2–3s 瞬断即闪离线 Banner，缺 `dropGrace` 防抖与后台无闪白 `refetchAll`。
- **具体改造要点**：
  1. `EventBus` 启动生成 `boot_id: Uuid`，SSE 建立连接首帧下发 `SystemEvent::Hello { boot_id, current_rev, oldest_available_rev, catch_up_count }`；
  2. `routes/events.rs` 支持 `?since=&boot_id=`，一旦 `boot_id` 不匹配立即下发 `ResyncRequired`；
  3. 修复 Web/NSH 收到 `resync_required` 时**无条件将本地游标重置为 `ev.current_rev`**（而非 `Math.max`），全量重刷期间保留旧画面至新数据就绪再原子替换；
  4. Web/NSH/iOS 统一引入 `dropGrace = 5000ms` / `initialGrace = 1000ms` 防抖，`401`/撤权 `0ms` 立即透出。
- **独立 `owned_paths`**：
  - `server/crates/fdbase-proto/src/dto/events.rs`、`server/crates/fdbase-core/src/events.rs`、`server/crates/fdbase-server/src/routes/events.rs`
  - `apps/web/src/api/client.ts`、`apps/NSH/src/lib/{api,store}.ts`、`apps/ios/Sources/FDBNetworking/URLSessionSSEClient.swift`
- **硬性验收标准**：
  - [ ] 集成测试模拟 `boot_id` 变更（旧 `rev=50`、重启后发 80 条），重连必发 `ResyncRequired` 且二次重连零 `ResyncRequired`；
  - [ ] Web/NSH 单测断言服务端 `current_rev=0` 时游标由 `200` 归零为 `0`，不再循环触发 `onResync`；
  - [ ] 模拟 3s 网络瞬断 UI 零离线闪烁、401 鉴权失效 0ms 立即提示；`make openapi && make smart-fast` 全绿。

### C2：修复 Bot 动态记忆召回击穿 `<system>` Prompt Cache + 升级群聊「盲写并行 + 末位收口」
- **对标启发与现状根因**：
  1. `server/crates/fdbase-server/src/bot_executor.rs` 每轮按 `user_prompt` 动态调 `recall_space_memories` 并直接拼入 `<system>`，使 `PromptNonce` 缓存冻结 100% 失效；
  2. `server/crates/fdbase-mod-bots/src/{domain,service}.rs` 虽有 `JoinSet`，但 `summarizer_bot` 也参与首轮并发（同一 Bot 发两次）、默认按 `slug` 字母序选汇总者、无 `@` 直接沉默、缺防锚定引导词与超时熔断。
- **具体改造要点**：
  1. `<system>` 仅注入 Session 冻结热层开场；按 `user_prompt` 动态召回改以 nonce 围栏 `<recalled_memory>` 附加在本轮 `user` 消息前，保持 `sanitize_untrusted_data` 与 `fdb://` 溯源；
  2. 群聊命中 `2+` Bot 拆分为 `parallel_bots`（前 N-1）+ `summarizer_bot`（默认用户最后 `@` 者；`@all @B` 取 B），末位融合自身观点一次收口；
  3. 无 `@` 按「待审批卡 > 末位发言 > 首位」路由并支持 `(pass)` 顺延；注入 `asked.rs` 四条引导词（独有事实/反方理由/缺啥不猜/禁改文件）与寒暄终结规则防「谢谢」唤醒全群；
  4. Bot 回复正文 `@slug` 永不二次触发；`JoinSet` 单 Bot 设可配超时（默认 90s），超时标失败不阻塞末位汇总。
- **独立 `owned_paths`**：
  - `server/crates/fdbase-mod-bots/src/{domain,service}.rs`、`server/crates/fdbase-server/src/bot_executor.rs`
- **硬性验收标准**：
  - [ ] 单测断言同一 `(org, space, thread, bot)` 两轮不同 `user_prompt` 生成的 `system_prompt` 字节完全相等；
  - [ ] 3 Bot 群聊产生 3 条消息（2 并行 + 1 融合汇总）而非 4 条，单 Bot 模拟超时不阻塞末位汇总；
  - [ ] Bot 回复中出现 `@other` 不触发二次扇出；`cargo test -p fdbase-mod-bots -p fdbase-server` 全绿。

### C3：清理跨端视觉漂移 + 落地 Smoothstep 10 阶滚动边缘羽化
- **对标启发与现状根因**：
  1. `apps/NSH/theme.json` `dot-failed` 退化为正红且暗色 `sheet`（`#1E1E1E`）与 `background`（`#161616`）阶差不足；
  2. `TitleBarChrome.tsx`、`ToneButton.tsx` 选中态、Web `.tone-select` 均违反 `Fill OR Border, Never Both`；
  3. `apps/ios/Sources/ToneUI/Surface/ToneChrome.swift` `ToneTabBar` 仍在绘制 `99+` 红色数字胶囊；Web/NSH 缺 Smoothstep 滚动羽化。
- **具体改造要点**：
  1. `apps/NSH/theme.json` 将 `dot-failed` 修正为珊瑚红（Light `#C4503E` / Dark `#E07A66`），暗色 `sheet` 升至 `#2A2A2A`–`#303030`；
  2. 移除 `TitleBarChrome`、`ToneButton` 及 Web `.tone-select` 冗余边框；Web 全部 `[data-ending-style]` 补 `pointer-events: none` 与 `var(--fade)` 不对称退场；
  3. iOS `ToneTabBar` 将 `badgeCount` 改为语义单圆点（`needsYou > failed > unread`，8pt 实心，零数字）；
  4. Web `controls.css`/`page-frame.css`/`PageFrame.tsx` 落地 10 阶 Smoothstep `.scroll-edge`/`.scroll-edges`（`animation-timeline: scroll()` + `scroll-padding-block` + `prefers-reduced-transparency` 回退）；NSH 新建 `ToneScrollEdge.tsx` 接入对话流与侧栏。
- **独立 `owned_paths`**：
  - `apps/NSH/theme.json`、`apps/NSH/src/shell/TitleBarChrome.tsx`、`apps/NSH/src/ui/{ToneButton,ToneScrollEdge}.tsx`
  - `apps/web/src/primitives/{primitives.css,PageFrame.tsx}`、`apps/web/src/styles/{controls,page-frame}.css`、`apps/ios/Sources/ToneUI/Surface/ToneChrome.swift`
- **硬性验收标准**：
  - [ ] `dot-failed` 双模式非文本对比度 `>= 4.5:1`；静态非浮层组件零 `bg + border` 混用；iOS `ToneTabBar` 零数字角标；
  - [ ] 列表未溢出时不显遮罩、滚动 24px 内平滑显现且无马赫带，`prefers-reduced-transparency` 自动去模糊；
  - [ ] `node --test tools/palette-parity-test.mjs`、`make test-desktop`、Web lint/build 全绿。

### C4：修复 Web 流式抢滚 + 展开行顶边保护 + 审批卡脱敏限高折叠 + 单框 Composer/双击 `Esc`
- **对标启发与现状根因**：
  1. `apps/web/src/views/ChatCanvas.tsx` 对 `conversationLocalTurns` 无条件 `scrollToBottom('auto')`，在流式输出时强抢用户滚动条；
  2. NSH `MessageRow` 无 `seen` 动效门控且 `ChatStreamPane.tsx` 挂了独立 `steerText` 输入框割裂单框；
  3. 双端审批卡缺敏感键 `••••` 脱敏、`320px` 限高容器、`Agent's note` 隔离与已决审批相邻合并。
- **具体改造要点**：
  1. 移除 Web 无条件强拉底，统一走 `useSmartScrollAnchor`（`12px` 阈值 + `ResizeObserver` 同帧追底 + 顶部历史 `offsetTop` 补偿 + 短聊 `.is-quiet` + 展开长块顶边保护）；
  2. NSH 补 `seen` 非对称动效门控（对方 `220ms` / 自己 `360ms`）与 `360ms` 流式折叠退场；
  3. 待审批卡完整摊开命令/Diff（`64 KiB` 上限、敏感键 `••••` 脱敏、`320px` 限高内部滚动、`Agent's note` 底部隔离、提交态仅当前按钮转 Spinner 防连点）；已决审批迁入时间线呈无填充单行（`allow_once` 省略常态词）并合并连续 2+ 条；
  4. 移除 NSH 独立 `steerText` 框并入 `ZCodeComposer` 排队条（「立即插队」按钮 + 动态占位符）并预留标准听写条插槽 `dictationSlot`（供 `C6` 无冲突挂载）；按目标 Key 隔离草稿；补 `event.repeat` 防连发、智能粘贴分流（纯图 vs 表格文本）与 `500ms` 双击 `Esc` 作用域栈急停。
- **独立 `owned_paths`**：
  - `apps/web/src/hooks/useSmartScrollAnchor.ts`、`apps/web/src/views/ChatCanvas.tsx`、`apps/web/src/views/chat/{ZCodeComposer.tsx,approvalCopy.ts}`
  - `apps/NSH/src/views/agent/{ChatStreamPane,ZCodeComposer}.tsx`、`apps/NSH/src/views/agent/zcodeChatModel.ts`、`apps/NSH/src/views/bots/{BotsStreamPane,MessageRichBlocks}.tsx`
- **硬性验收标准**：
  - [ ] 流式期间上滑 `>20px` 后 30s 零强拉底；底部展开超 1 屏 `ToolGroupBlock` 标题不飞出顶边；短聊打开位移 `0px`；
  - [ ] 500 行 Diff 审批卡总高 `<= 480px`、含 `api_key` 显示 `••••`、连续 4 次审批折为 1 行；
  - [ ] 弹窗打开时连按 `Esc` 不误停生成，关弹窗后 `500ms` 双击 `Esc` 立即停止；`make smart-fast && make test-desktop` 全绿。

### C5：修复 `edge-core` PATH 倒置/防挂死 + 本地运行期 Turn Fallback 闭环
- **对标启发与现状根因**：
  1. `discovery.rs` 进程 `PATH` 排在 Login Shell 前导致 macOS GUI `/usr/bin` 压住 Homebrew/nvm，且用 `-l -c` stdout 管道 1.5s 超时易挂死、漏 `.zshrc`/`nvm` 数字序/Windows；`claude_byok.rs` 命令行内联配置易触发 `claude.cmd` 换行崩溃；
  2. `ipc.rs` 仅拦 `start_harness_session` 启动失败，运行期流式 `Error` 完全不触发 `FallbackRouter`，缺断网前置与规则 Handover Ledger。
- **具体改造要点**：
  1. `discovery.rs` 重排为 `FDBASE_PATH_FIRST -> Login Shell -> 进程 PATH -> 扩充 well_known_dirs（含 nvm 数字降序/pnpm/mise/fnm）` 并回写子进程 `PATH`；Unix 改 `shell -ilc` 写 `0700` 临时文件（8s 超时），Windows 读注册表；
  2. `claude_byok.rs` 将 `--settings`/`--mcp-config`/长提示词落盘 `0700`/`0600` 固定会话路径并自动清理孤儿目录；
  3. `pump_local_run_events` 拦截运行期 `Error`/限额文本走 `FallbackRouter`，补齐 3s TCP 断网前置（离线零冷却记账、5s 恢复从链顶重发）、`(profile, model)` 双粒度冷却、10m 复发防震荡翻倍与零调用 Handover Ledger（`min(window/10, 20K)`、CJK 3B/token），内置 `zeroclaw` 作兜底 Profile；
  4. 仅新引擎就绪后插入 `A → B` 分割线，主引擎恢复亮 `Recovered` 绿点 + **Switch back**。
- **独立 `owned_paths`**：
  - `apps/NSH/edge/crates/edge-core/src/{discovery,fallback,ipc}.rs`、`apps/NSH/edge/crates/edge-core/src/harness/claude_byok.rs`、`apps/NSH/src/views/agent/WorktreeAndLimitsPane.tsx`
- **硬性验收标准**：
  - [ ] 单测验证 Login Shell 路径严格排在 `/usr/bin` 前、`v22.1.0 > v9.11.2`、`.zshrc` `sleep 30 &` 200ms 内完成不挂死；
  - [ ] 集成测试验证运行期返回 Claude 5h 限额自动切备并带已改文件/命令账本、断网零冷却且恢复重发、10m 内复发冷却翻倍；
  - [ ] `cargo test -p edge-core` 与 `nsh check && nsh test` 全绿。

### C6：修复 NSH & iOS 语音听写断口并点亮 iOS `FDBaseWidgets` 灵动岛
- **对标启发与现状根因**：
  1. NSH `agentState.ts#toggleVoiceDictation` 依赖外部 ASR CLI 且误调 `edge-audio` 会议录音（返回体无 `transcript`），处于不可用断口；
  2. iOS `OnDeviceSpeechTranscriber` 硬编码旧 `SFSpeechRecognizer(zh-CN)` 且 Chat Composer 零听写入口；
  3. iOS `FDBLiveActivityController` 已写逻辑但 `project.yml` 缺 Widget Extension Target 与 `NSSupportsLiveActivities`，真机无法渲染。
- **具体改造要点**：
  1. 新建 `apps/NSH/native/speech-macos/`（macOS 26+ `SpeechAnalyzer` + `AssetInventory` 按需下载与 `release(reservedLocale:)` + `Locale.preferredLanguages` 首选 + `PauseDetector` + `SpeechScript`，旧系统回退 `SFSpeechRecognizer`），`fdbase-nshm/src/speech.rs` 托管 JSONL 流；
  2. 新建独立 NSH 听写组件 `apps/NSH/src/ui/ToneDictationBar.tsx`（含 `DictatedText` 并发手打、`X` 撤销、`generation` 防串台）并直接接入 `QuickCaptureWindow.tsx` 与 `agentState.ts`，彻底与 `edge-audio` 会议录音解耦（不直接修改 `C4` 拥有的 `ZCodeComposer.tsx`，待 `C4` 合入后经其预留 `dictationSlot` 一行挂载）；
  3. iOS `FDBVoiceCapture` 升级 `SpeechAnalyzerTranscriber` + `SpeechScript` + `DictatedText` + 路由热切 `inputFormat(forBus: 0)` 硬件采样率防崩，在 `FeatureChat` 接入 `ToneDictationBar`；
  4. `apps/ios/project.yml` 新增 `FDBaseWidgets` 扩展与 `NSSupportsLiveActivities = true`，实现录音与审批 Live Activity UI（15m `staleDate`、60s 终态、**严禁 `.timer.fixedSize()`**、`LiveActivityIntent` 原地停止录音，锁屏零明文泄漏）。
- **独立 `owned_paths`**：
  - `apps/NSH/native/speech-macos/**`、`apps/NSH/crates/fdbase-nshm/src/speech.rs`、`apps/NSH/src/ui/ToneDictationBar.tsx`、`apps/NSH/src/views/agent/agentState.ts`、`apps/NSH/src/shell/QuickCaptureWindow.tsx`
  - `apps/ios/project.yml`、`apps/ios/App/Resources/Info.plist`、`apps/ios/Extensions/Widgets/**`、`apps/ios/Sources/FDBVoiceCapture/**`、`apps/ios/Sources/FDBSystemIntegrations/FDBLiveActivityController.swift`、`apps/ios/Sources/FeatureChat/ChatRootView.swift`
- **硬性验收标准**：
  - [ ] 未装外部 ASR CLI 的 Mac 实测点击麦克风 1.5s 内中英流式上屏，听写期间手打不覆盖、不在会议 spool 留垃圾 `.wav`；
  - [ ] iOS 归档成功嵌入 `FDBaseWidgets.appex` 且总 IPA `< 25 MB`，离线 `ImageRenderer` 覆盖深/浅 × 4 态；
  - [ ] 模拟 AirPods 路由热切与来电打断零崩溃；锁屏零字幕/审批标题明文泄露，`.timer` 无 `.fixedSize()`。

### C7：补齐配对 `/pair-codes/preview` 404 断口 + `core.bots` 触发器时区/`(pass)`/分级重试
- **对标启发与现状根因**：
  1. iOS `OnboardingViewModel` 先调非消费 `POST /api/v1/auth/pair-codes/preview`，但服务端 `routes/compat.rs` 未实现导致 404，桌面/Web 亦缺配对二维码弹窗；
  2. `bot_triggers` 仅支持 UTC 裸 Cron、无 `(pass)` 静默折叠、无防重副作用分级重试与跨轮 `progress_note`。
- **具体改造要点**：
  1. 服务端补齐只读非消费 `POST /api/v1/auth/pair-codes/preview`（返回脱敏组织/实例名、TTL 与 6 位校验指纹）；NSH/Web 设置页增配对二维码与 120s 倒计时短码弹窗；
  2. `server/migrations/0031_bot_triggers_reliability.sql` 为 `bot_triggers` 增 `time_zone`、`quiet_pass_enabled`、`progress_note`、`setup_wait_reason`、`retry_attempt`、`retry_not_before`，`bot_trigger_runs` 增 `acted`；
  3. `trigger_domain.rs` 接入 `chrono-tz`（含 DST）与单真源中文日程摘要；支持 `(pass)` 静默（排除 `- lint (pass)`）与连续空跑折叠单行；
  4. 未行动 `1/5/15m` 自动重试、已行动停转人工重试、鉴权失败进 `setup_wait`；`progress_note` 全量覆写限 `<= 2,000 token` 包裹 nonce 标签注在用户侧不击穿缓存。
- **独立 `owned_paths`**：
  - `server/migrations/0031_bot_triggers_reliability.sql`、`server/crates/fdbase-server/src/routes/{compat,bot_triggers}.rs`、`server/crates/fdbase-server/src/bot_trigger_scheduler.rs`、`server/crates/fdbase-mod-bots/src/trigger_*.rs`
  - `apps/web/src/views/bots/{BotTriggerCreateForm,BotTriggersPanel,BotThreadStream}.tsx`、`apps/NSH/src/views/bots/BotsTriggersSection.tsx`、`apps/ios/Sources/FeatureOnboarding/OnboardingViewModel.swift`
- **硬性验收标准**：
  - [ ] E2E 验证 `preview` 连调 2 次返回 200 不消费、`redeem` 第 1 次 200 第 2 次 401；
  - [ ] 触发器单测覆盖 DST 与 8 类中文摘要、`(pass)` 3 连折叠 1 行、`acted=false` 自动 1m 重试 vs `acted=true` 禁止自动重跑、`progress_note` 超限返回 400；
  - [ ] `make openapi && make smart-fast` 全绿。

---

## 三、P1 — 核心差异化交互与运行时护城河（Wave 2–Wave 3）

### C8：`edge-core` Worktree 自动化 + `agent-shim` 接线 + 项目级设置桥接与跨会话隔离
- **对标启发与现状根因**：
  1. `worktree.rs` 仍需手工输 `thread_id` 与手动清理，缺 `sideBySide` 自动分配、`.worktreeinclude` 复制与防误删清理；
  2. `agent_shim.rs`（2012 行）未接入默认 Harness 路径导致 NSH 升级直杀运行中 CLI，且停进程缺 `10s stdin` 优雅退出；
  3. Worktree 内 `.mcp.json` 与 Claude `hooks` 路径错位，且未封堵 Claude/Qwen 跨会话通信旁路。
- **具体改造要点**：
  1. `worktree.rs` 升级默认 `sideBySide` + 语义命名（碰撞 `-2..20`）+ `.worktreeinclude` 安全复制 + `sharedFolders` 写 `info/exclude`；
  2. 清理机引入六态 `Left` 防误删（原子 `rename` 到 `.trash/` 后台无超时删）+ 5m `git merge-tree` 零锁冲突单向提醒；
  3. `harness/mod.rs` 默认经 `agent_shim` 启动外部 CLI（预热 `--version` + `.pids/boot_id` 防孤儿 + 停 CLI 先关 `stdin` 10s 保 OAuth + 透传系统代理含 loopback `no_proxy` 且剔除 SOCKS）；
  4. 新增 `project_settings.rs`（`.mcp.json` 目录包装器 env 不上命令行、Claude `hooks` 改写、尊重 Codex 原生信任）与 `session_messaging.rs`（Claude `crossSessionInbound: "refuse"` + deny `ListAgents` 保留 `SendMessage`；Qwen fail-closed，零修改宿主机全局文件）。
- **独立 `owned_paths`**：
  - `apps/NSH/edge/crates/edge-core/src/{worktree,agent_shim}.rs`、`apps/NSH/edge/crates/edge-core/src/harness/{mod,project_settings,session_messaging}.rs`
- **硬性验收标准**：
  - [ ] 同仓并发 2 任务自动隔离 Worktree，有改动保持 `Kept`、干净已合并自动清理，`git merge-tree` 冲突单测命中真实源码并忽略 Lockfile；
  - [ ] IPC Host 中途重启重连 Shim 零丢行、无重复且原审批卡保持 `pending`；
  - [ ] 宿主机 `~/.claude`/`~/.qwen` 字节哈希 0 变化，`cargo test -p edge-core` 全绿。

### C9：Plan 只读规划线程 + 异步后台工作箱（Event Box / Work Capsule）+ Bot 绑本机 Harness
- **对标启发与现状根因**：
  1. 当前长耗时任务直接阻塞主聊，`bot_team_tasks` 为静态记录表，缺非阻塞队列调度、Work Capsule 与完工回传简报；
  2. 缺少「先只读调研定稿 → 人类确认一键转执行」的 Plan 闭环与 `ROADMAP.md` P1-1 的 Bot 绑定本机 Harness 路由。
- **具体改造要点**：
  1. 迁移 `0032_plans_and_work_threads.sql` 建 `chat_plans` 表并扩展 `bot_team_tasks`（`phase`/`after_task_id`/`worktree_branch`/`stopped_by`/`report_delivered_at`）与 `bots`（`bound_node_slug`/`local_projects_json`/`worktree_mode`/`max_concurrent_tasks`）；
  2. `/plan <topic>` 秒开只读子线程：云端裁剪写工具，本机 `zeroclaw_local` 物理移除写工具（外部 CLI 走 Seatbelt 只读，不可锁死置灰拒绝假只读）；
  3. `save_plan` 版本化、`propose_start_work` 弹 L1 HITL 卡（后续消息或新版本自动作废旧卡），确认后仅带定稿文本派生 1–N 个执行任务；
  4. Composer 上方增 1 行 Work Capsule，任务完工自动投递简报（重启补发）+ 5m Watchdog；Bot 配置支持绑定本机节点、Harness 与 `FolderTrustStore` 授权 `projects[]`。
- **独立 `owned_paths`**：
  - `server/migrations/0032_plans_and_work_threads.sql`、`server/crates/fdbase-mod-chat/src/{domain,repo,service,zeroclaw_adapters}.rs`
  - `apps/NSH/edge/crates/edge-core/src/harness/zeroclaw_local/**`、`apps/NSH/src/views/bots/{BotsDialogs,BotsDrawer}.tsx`、`apps/NSH/src/views/bots/botsData.ts`
- **硬性验收标准**：
  - [ ] Plan 线程尝试调用任意写工具被确定性拒绝；`save_plan` v3 自动作废 v2 提案卡；
  - [ ] 派发 30s 后台任务后主聊 1s 内可继续问新问题、完工主动发简报；绑定未授权目录被节点 Fail-Closed 拦截；
  - [ ] `make openapi && make smart-fast && make test-desktop` 全绿。

### C10：跨 Agent Mode 偏序 × 调用方 Ceiling 污点传播 + PG17 `approvals` Stored Actions 状态机
- **对标启发与现状根因**：
  1. 跨 Agent Fallback 缺 Mode 偏序映射，可能发生只读/手动审批意外提权为全放行；
  2. 低信任 Webhook/IM/外部 MCP/跨 Bot 输入触发高权限 Bot 时，无法自动收紧回合权限与剥离 `allow_always`；
  3. PG17 `approvals` 缺 `executing/done/failed/expired` 后半段生命周期与幂等 `call_id`。
- **具体改造要点**：
  1. `edge-core/src/harness/modes.rs` 实现 `Modes::stand_in` 偏序映射（`UNKNOWN` 永不充当替身，无可用替身返回 `MODE_MISSING` 交下一棒）；
  2. PG17 消息增 `trust_level`/`held_ceiling`，实时计算 `min(caller, message, bot)`；`<= Ask` 时收紧工具白名单、审批卡设 `disable_allow_always = true`、跨 Bot 透传污点且禁低信任消息混批/插队；
  3. 迁移 `0033_approvals_stored_actions.sql` 扩展 `approvals`（`call_id UNIQUE`、`base_revision`、`result_json`、`execution_started_at`、`completed_at`），对齐本地工具 `270s` 超时（小于上游 300s MCP 超时）；
  4. 落地全链路 CAS + 只读 `GET /api/v1/approvals/by-call/{call_id}/await` + `expires_at` 回收器 + 重启扫描续跑（重放审批卡**优先于自动放行逻辑回绑**）。
- **独立 `owned_paths`**：
  - `server/migrations/0033_approvals_stored_actions.sql`、`server/crates/fdbase-core/src/approvals.rs`、`server/crates/fdbase-server/src/routes/approvals.rs`、`server/crates/fdbase-proto/src/dto/approvals.rs`
  - `apps/NSH/edge/crates/edge-core/src/harness/modes.rs`
- **硬性验收标准**：
  - [ ] `Modes::stand_in` 全矩阵单测通过；Webhook 触发自动批准 Bot 必弹卡且隐藏「永久允许」；
  - [ ] 同 `call_id` 并发提交仅建 1 行、双击批准 1 胜 1 返 `409`、模拟重启零双执行且重启重放卡不被自动放行；
  - [ ] `cargo test -p fdbase-core -p fdbase-server -p edge-core` 全绿。

### C11：云端 PG17 Gateway Fallback 链 + 五层 Live `CacheTtl` Rebase + 零调用订阅窗口
- **对标启发与现状根因**：
  1. 云端 Gateway / `core.bots` 零共享冷却 Fallback，多 Bot 易反复撞死同一 429 Provider；
  2. 缺 `CacheTtl` 观测、Anthropic `5m/1h` 分桶解析与「先压后建」Rebase，热期改配置易击穿缓存；
  3. 本地 `usage_limits.rs` 仅算 token 流水，拿不到 Claude/Codex/agy 真实订阅剩余窗口与精确重置时间。
- **具体改造要点**：
  1. 迁移 `0034_gateway_fallback_and_cache_ttl.sql` 建 `gateway_provider_cooldowns`（组织级共享，1/5/25/60m 阶梯 + 10m 防震荡）与 Bot/Space `fallback_chain_json`，在 `GatewayService` 首字节前无感切备并推 `ModelFallbackNotice`；
  2. `gateway/client.rs` 解析 `ephemeral_5m`/`ephemeral_1h`；`fdbase-platform/src/memory/cache_ttl.rs` 落地 5 层 `CacheTtl`（`Reported > Setting > Observed > Stated > Unknown`）+ `prompt_caches.json` + 盈亏平衡公式；
  3. 热期变更走全品类 `<warm_patch>`，压缩/空闲 Rebase 严守「先旧前缀 `summarize()`（附 `keep_list`）→ 再升 `compaction_epoch` 装新前缀」；
  4. `edge-core/src/usage_limits.rs` 新增零推理采集：Claude `/usage`（`--settings` 清 6 路由变量留代理 + `--strict-mcp-config` + 对话 `rate_limit_info`）、Codex `account/rateLimits/read`、`agy usage --json`（`BROWSER=true`），失败留旧值标 `Out of date`。
- **独立 `owned_paths`**：
  - `server/migrations/0034_gateway_fallback_and_cache_ttl.sql`、`server/crates/fdbase-core/src/gateway/**`、`server/crates/fdbase-platform/src/memory/{cache_ttl.rs,prompt_caches.json,opening.rs,compaction.rs}`
  - `apps/NSH/edge/crates/edge-core/src/usage_limits.rs`
- **硬性验收标准**：
  - [ ] 主 Provider 429 时云端自动切备且并发第 2 请求跳过主源；`cargo tree -p fdbased` 零 SQLite；
  - [ ] 热期增 MCP/节点时 `<system>` 与 `tools` 字节不变，Rebase 时 `summarize()` 严格先于新前缀装配；
  - [ ] Mock 单测验证 Claude `/usage` 清 6 路由变量但保留 `HTTPS_PROXY`，失败不清空旧窗口。

### C12：PG17 事务 Rewind + 异步决策卡 + 运行中模式切换 + Quote Reply + `team_delegate_task` 闭环
- **对标启发与现状根因**：
  1. 对话缺事务级时空回溯（Rewind）、Stop 后 `↑` 召回、独立于审批的澄清决策卡与外部 CLI 运行中模式等待提示；
  2. 群聊缺 Quote Reply 与记忆物理隔离，`team_delegate_task` 只插库不唤醒执行且缺防失控刹车。
- **具体改造要点**：
  1. 迁移 `0035_rewind_quotes_team_brake.sql` 补 `messages.rewound_at`、`bot_thread_messages.{reply_to_message_id,reply_quote_json}`、`bot_team_tasks.{hop_depth,paused_reason}`、`bots.{max_conversation_rounds,pause_near_usage_pct}`；
  2. 落地 `POST /api/v1/conversations/{id}/rewind`（单事务打标豁免早轮 + `<= 12 KiB` 摘要续接 + 可选 Worktree 回滚 + 原文回填草稿）与 Stop 后 `↑` 召回；
  3. 落地独立 `chat.request_decision` 决策卡（自动审批绝不代答）；模型选择器拆分 `runningMode` vs `modeWaits`（时钟图标 +「立即停止并应用」）；
  4. Quote Reply（500B / `reply_part` 4,000B，Dreaming 物理隔离）隐式前置 `@`；`team_delegate_task` 非阻塞入队唤醒目标 Bot 回调，配默认关闭的 Usage Brake + PG17 原子 `continue_chain`。
- **独立 `owned_paths`**：
  - `server/migrations/0035_rewind_quotes_team_brake.sql`、`server/crates/fdbase-server/src/tools/bots.rs`
  - `apps/web/src/views/chat/ZCodeModelSelector.tsx`、`apps/NSH/src/views/agent/{ModelSelectorPopover,MessageEditCard}.tsx`
- **硬性验收标准**：
  - [ ] Rewind 跨端隐藏回退消息且新回复无旧记忆、非 Worktree 目录 0 改动；自动审批下决策卡仍保持等待态；
  - [ ] 回复 Bot A 并 `@B` 调度为 `parallel=[A], summarizer=B`；并发双击 Continue 仅 1 次成功另 1 次 `409`；
  - [ ] `make openapi && make smart-fast` 全绿。

### C13：桌面微交互精修（`Text-that-Fits` + 全局 Tooltip + `fromEnd`/`borrowFocus` + 动态托盘）
- **对标启发与现状根因**：
  1. Web `.tone-text--truncate` 仍用 `white-space: nowrap`、缺全局截断 Tooltip、右键行内编辑易失焦提交、向上菜单搜索框距鼠标远；
  2. NSH 托盘仅静态 6 项菜单，缺待审/录音动态状态与 Settings 隐藏开关。
- **具体改造要点**：
  1. Web 改用 `-webkit-line-clamp: 1` + `flex-shrink: 1e6`、`.truncate-first`/`.truncate-whole`/`.grow-words` 与 `ModalDialog` `contain: inline-size`；
  2. 新增 `cut-text.ts` 全局截断自动 `title`（严格跳过 `type="password"`）；
  3. Web `Menu.tsx` 补 `fromEnd` 搜索框贴锚与 `closeMenuOnly` 单层关闭；新增 `borrow-focus.ts` 保护行内编辑右键不失焦；Web/NSH `TerminalPane.tsx` 隔离 `Esc` 防误关外层抽屉；
  4. NSH `main.tsx` 升级 `Tray`：`pendingApprovalsCount > 0` / 录音中动态状态与 `onMenuOpen` 懒构建 + 原生 SF Symbols，待审与用量直出顶层；Settings（仅 macOS）增「显示菜单栏图标」开关 + `Application.on("reopen")` 拉起主窗。
- **独立 `owned_paths`**：
  - `apps/web/src/styles/theme.css`、`apps/web/src/primitives/{Text,Menu,Dialog}.tsx`、`apps/web/src/lib/{cut-text,borrow-focus}.ts`
  - `apps/NSH/src/main.tsx`、`apps/NSH/src/views/settings/AppearanceAndDiagnosticsPane.tsx`、`apps/NSH/src/views/agent/TerminalPane.tsx`
- **硬性验收标准**：
  - [ ] `node tools/text-fit.mjs --self-hosted --stress` 零溢出；悬停超长路径自动出 Tooltip 且密码框零泄露；
  - [ ] 行内编辑右键按 `Esc` 不丢焦点、菜单外点击不穿透关父 Sheet；
  - [ ] 隐藏托盘后 `reopen` 稳定拉起主窗，`make smart-fast && make test-desktop` 全绿。

### C14：外部认证浏览器 MCP 安全契约 + `Z-04` 休眠 `Pulse`/后台 Job + mDNS 与 1.5s 路由竞速
- **对标启发与现状根因**：
  1. `ROADMAP.md` P1-2 外部浏览器缺标准 MCP 安全契约、`browser_guard` 与 `ask_user` 接管流；
  2. `Z-04` `compute_node.rs` 合盖唤醒需等 60s 超时且同步 RPC 易断；mDNS `_fdbase._tcp` 有听无喊、iOS 缺多路由竞速。
- **具体改造要点**：
  1. 固化 `docs/contracts/browser-mcp-contract.md`（20 语义 `@eN` 工具、10 只读分级、交还清密码框规范），在 `edge-core/src/browser_guard.rs` 拦截 `file://`/无鉴权 loopback/`--no-sandbox` 并复用 L1 HITL 承接 `ask_user`；
  2. `compute_node.rs` 增 5s 墙上时钟跳跃 `Pulse`（唤醒 10s 内重建 WS）；
  3. `task_executor.rs` + `node_dispatch.rs` 增 10m `task_id` 幂等、超 60s 自动转后台 Job（`node.job_status`/`cancel`、撤权 3s 级联强杀）与 `<warm_patch kind="compute_nodes">` 通告；
  4. NSH 开启「允许局域网手机直连」时广播 `_fdbase._tcp`；iOS 新增 `RouteRacer.swift` 对 Tailscale/LAN/公网并行 **1.5s 竞速**，切网自动重跑。
- **独立 `owned_paths`**：
  - `docs/contracts/browser-mcp-contract.md`、`apps/NSH/edge/crates/edge-core/src/{browser_guard,compute_node,task_executor}.rs`、`server/crates/fdbase-server/src/tools/node_dispatch.rs`
  - `apps/ios/Sources/FDBSecurity/PairCodeURIValidator.swift`、`apps/ios/Sources/FDBNetworking/RouteRacer.swift`
- **硬性验收标准**：
  - [ ] `fdbased` Release 体积保持 `<= 26 MiB`；`browser_guard` 100% 拦截 `file://` 与只读态写工具；
  - [ ] 模拟时钟跳 8h 在 10s 内触发重连；WS 闪断重连后后台 Job 仍可取回 `DiffPatch`；
  - [ ] 同 Wi-Fi 下 iOS 2s 内发现 NSH 且直连黑洞 `1.5s ± 100ms` 自动切公网。

---

## 四、P2 — 原生高级体验、开箱迁入与工程质量闭环（Wave 3–Wave 4）

### C15：iOS 随身指挥台闭环 + macOS 免权限双击 `⌘` 速记（对接 `ROADMAP.md` P1-2/P1-3）
- **对标启发与现状根因**：
  1. iOS 尚未建 `FeatureBots`，且缺端到端加密 `NotificationServiceExtension`、Share Extension 与桌面/锁屏/控制中心小组件；
  2. NSH 缺免辅助功能权限的全局语音速记触发器。
- **具体改造要点**：
  1. iOS 新建 `FeatureBots`（复用 `FeatureChat` 120Hz 基座 + `ToneDictationBar`）与 4 档通知分级；
  2. 新增 `FDBaseNotificationService`（Shared Keychain 零网络解密 `sealed` + `INSendMessageIntent` 头像 + 保留 `.passive` + 角标仅计 `Needs you`）与 `BotTaskLiveActivity`（远端 APNs 枚举更新）；
  3. 新增 `FDBaseShare`（扩展内直发禁私有 `openURL` + `.mappedIfSafe` 严守 `<80MB` 峰值 + `Recent` 3 目标 + `pasted`/`clientNonce`）与桌面/锁屏小组件 + iOS 18 `UrgentBotControl`（切服 1s 清快照）；
  4. macOS `fdbase-nshm/src/voice_shortcut.rs` 实现零辅助功能权限双击 `⌘` 唤醒 `QuickCaptureWindow` 听写。
- **独立 `owned_paths`**：
  - `apps/ios/Sources/FeatureBots/**`、`apps/ios/Extensions/{NotificationService,Share}/**`、`apps/ios/Sources/FDBCore/Notifications/APNsPushPayload.swift`
  - `apps/NSH/crates/fdbase-nshm/src/voice_shortcut.rs`
- **硬性验收标准**：
  - [ ] 断网下 `NotificationService` 仍本地解密展示摘要与头像，未加密明文载荷仍 fail-closed 拒收；
  - [ ] 分享 80MB PDF 扩展峰值内存 `< 80MB`；切服 1s 内清空小组件快照防串台；
  - [ ] 无辅助功能权限 Mac 双击右 `⌘` 呼出听写，连续 50 次 `⌘C/V` 零误触。

### C16：纯 NSH 原生 Notch Island + HTML Artifact 预览防遮挡 + `ToneThinkingOrb`/Light Glass
- **对标启发与现状根因**：
  1. NSH 原生 `Display.cutouts` + `pointerEvents="box-none"` 尚未用于无打断刘海审批/录音态；
  2. 对话缺自包含 HTML Artifact 预览与防遮挡注入脚本；全端缺统一 30fps 加载态与移动端低电量玻璃降级。
- **具体改造要点**：
  1. NSH 挂实验开关落地 `NotchIslandWindow.tsx`（直接读 `Display.cutouts` + `Window(kind="panel", level="aboveDock", workspaces="all", transparent=true, focusable=false, pointerEvents="box-none")` 零轮询，固定展开盒尺寸防抖，`⌥Y`/`⌥N` 跨全屏不抢焦点审批）；
  2. Web/NSH 落地 `<= 5 MiB` 沙箱 HTML Artifact 预览器（`notify: false` 热重载、两段式 `Esc`、悬浮球局部追问、`artifactPageInset` 重写 `--vh` 与「一键沉淀到工作区」）；
  3. 全端落地 30fps `ToneThinkingOrb`（离屏/Reduce Motion 停帧）与 iOS `ToneGlassMediaModifier` 低电量/低内存 Light Glass 自动降级。
- **独立 `owned_paths`**：
  - `apps/NSH/src/shell/NotchIslandWindow.tsx`、`apps/NSH/src/shell/notchIslandState.ts`、`apps/NSH/src/ui/ToneThinkingOrb.tsx`
  - `apps/web/src/components/ArtifactViewerDrawer.tsx`、`apps/ios/Sources/ToneUI/Components/ToneThinkingOrb.swift`
- **硬性验收标准**：
  - [ ] 灵动岛外区域 100% 事件透传、后台空闲 CPU `< 0.2%`，全屏 IDE 下 `⌥Y`/`⌥N` 不抢焦点；
  - [ ] 含 `100vh + fixed bottom: 0` 的测试 HTML 在展开悬浮输入框时底栏按钮仍可滚动点击；
  - [ ] iOS 低电量模式自动退化为实底且白/黑双底图文字对比度 `>= 4.5:1`。

### C17：60 秒开箱引导 + 安全净室 Bot `.zip` 导入导出 + 远程 6 位 SAS 授权（对接 `ROADMAP.md` P2-1）
- **对标启发与现状根因**：
  1. `SetupView.tsx` 仍需手工填 Provider Key，缺本机 AI 工具配置只读探测与即用值班 Bot 模板；
  2. 缺乏从外部工具安全迁入 Bot 的净室解包引擎及跨网新设备远程 6 位 SAS 授权。
- **具体改造要点**：
  1. `edge-core/src/provider_import.rs`（`LOCAL_ONLY`）只读探测本机 Ollama/LM Studio 与用户显式授权的 AI 工具配置，脱敏预览一键写 AES-256-GCM Vault + 即时测通 + 预置 2 个即用值班 Bot 模板；
  2. `fdbase-mod-bots/src/archive.rs` 建净室解包器（限 5,000 文件/500MB，硬拦 `..`/符号链接/`.env*`/`*key*`/嵌套 zip，单 Bot 失败局部回滚）+ 通用导出技能模板；
  3. 落地远程 Commit-then-Reveal 6 位 SAS 设备授权，分离「日常登出（保设备密钥免重配）」与「彻底注销（吊销密钥）」。
- **独立 `owned_paths`**：
  - `apps/NSH/edge/crates/edge-core/src/provider_import.rs`、`server/crates/fdbase-mod-bots/src/archive.rs`
  - `server/crates/fdbase-server/src/routes/setup.rs`、`apps/web/src/views/SetupView.tsx`
- **硬性验收标准**：
  - [ ] 全新空环境 3 步 `< 60s` 完成开箱，全链路日志 0 明文 Key，非 loopback 调用探测接口返 `403`；
  - [ ] 6 类恶意压缩包（Zip Slip/符号链接/501MB/`.env`/`*key*`/嵌套 zip）100% 拦截；
  - [ ] SAS 篡改公钥或未 reveal 批准返 `409`，撤权 1s 内断开设备 SSE。

### C18：工程质量与发布护城河（Token/`text-fit` 门禁 + 共享 Fixtures + Stand-in 假 CLI + `pr-prove`/`cut_off`）
- **对标启发与现状根因**：
  1. Web 缺 `text-fit` 静态规则、`disable-reason`、空 `catch`、`fixed-sleep` 与截屏防重排限制，iOS 缺无编译 Token `--fix` 与 `.fixedSize()` 检查；
  2. NSH 本地 Harness（`claude`/`codex`/`pi`）自动化测试缺 Stand-in 假 CLI 与 `FDBASE_REFUSE_REAL_AGENTS` 护栏，极易误调本机真实账号；
  3. `TEST_REGRESSION_PLAN` 的 `pr-prove`、变频 CPU `burn-in`、同机双版本像素对比与 `fdbase-updater` 升级前 `cut_off` 均未自动化落地。
- **具体改造要点**：
  1. 补齐 Stylelint `fdbase/text-fit`、ESLint `disable-reason`/空 `catch`/`fixed-sleep`/禁 `locator.screenshot`、`palette-parity-test` 扩 Spacing/Radius、`tools/ios-design-lint.mjs`（支持 `--fix` + 禁 `.fixedSize()`）；
  2. 建立 `docs/contracts/fixtures/{long-words,bare-links,artifact-pages,ui-story}.json`，升级 `tools/text-fit.mjs` 覆盖 `688/768px` 窄窗全字段长词压力，并落地同机双版本零容忍像素对比工具 `tools/ui-screenshots/`（基准图不入 Git）；
  3. 为 `apps/NSH/edge` 建 `claude`/`codex`/`pi` Stand-in 假 CLI + `FDBASE_REFUSE_REAL_AGENTS` 日志标红门禁；
  4. 落地 `tools/pr-prove.mjs`、`tools/ci-burn-in.mjs`（变频 CPU 节流 `1/1.5/2/2.5/4×` 10 连跑）、`sse-shape.json` 绑定 `min_client_version`、`fdbase-updater` 升级前 `cut_off` 等待与跨端 `< 300 KiB` What's New 校验。
- **独立 `owned_paths`**：
  - `tools/{repo-lint,text-fit,palette-parity-test,ios-design-lint,pr-prove,ci-burn-in}.mjs`、`tools/ui-screenshots/**`、`docs/contracts/fixtures/**`
  - `apps/NSH/edge/tests/fixtures/bin/**`、`server/crates/fdbase-updater/src/service.rs`、`docs/contracts/sse-shape.json`
- **硬性验收标准**：
  - [ ] 刻意指向真实 CLI 的负向测试被 `FDBASE_REFUSE_REAL_AGENTS` 拦截标红；伪 `fix:` 测试被 `pr-prove` 判 `Not proven`；
  - [ ] 无视觉改动跑 `tools/ui-screenshots` 严格输出 `0 changed`；删除 `sse-shape.json` 字段而不升 `min_client_version` 拒绝刷新快照；
  - [ ] `fdbase-updater` 在录音/无 shim 运行中等待不强杀；`make lint-repo && make test-tools && pnpm --dir apps/web lint` 全绿。

---

## 五、Wave 1–Wave 4 并行 `gswarm` 派发路线图与 `ROADMAP.md` 衔接

```mermaid
flowchart LR
    W1["Wave 1 (P0 · 7 路零冲突并行): C1 C2 C3 C4 C5 C6 C7"]
    W2A["Wave 2a (P1 · 4 路并行): C8 C10 C11 C13"]
    W2B["Wave 2b (P1): C9"]
    W3["Wave 3 (P1/P2 · 4 路并行): C12 C14 C15 C18"]
    W4["Wave 4 (P2 · 2 路并行): C16 C17"]
    W1 --> W2A
    W2A --> W2B
    W1 --> W3
    W2B --> W4
    W3 --> W4
```

| 波次 | 并行任务集（同波次 `owned_paths` 零冲突，可直接 `gswarm` 派发） | 迁移顺序与合并守卫 | 与 [ROADMAP.md §7](../ROADMAP.md) 衔接 |
| :--- | :--- | :--- | :--- |
| **Wave 1（P0 止血，7 路并行）** | `C1` · `C2` · `C3` · `C4` · `C5` · `C6` · `C7` | `C7` 占 `0031`；每项合入前过 `make smart-fast` + `make test-desktop` | 收口 **P0-2 对话基座第二层打磨**，清零 NSH/iOS 语音、灵动岛、配对、SSE 与缓存击穿现网断口 |
| **Wave 2（P1 底座，4+1 路）** | 第一拍并行：`C8` · `C10` · `C11` · `C13`；`C8` 落盘后接 `C9` | 迁移按合入顺延 `0032`（`C9`）/`0033`（`C10`）/`0034`（`C11`）；核验零 SQLite | 承接 **P1-1 云端 Bot ↔ 本机算力双向打通** 与 **ADR-0006 缓存冻结** 收官 |
| **Wave 3（P1/P2 闭环，4 路并行）** | `C12` · `C14` · `C15` · `C18` | `C12` 占 `0035`；`C14` 守 `fdbased <= 26 MiB`；`C15` 守 iOS IPA `< 25 MB` | 收口 **P1-2 外部浏览器解耦 & NSH 高频工作流**、**P1-3 iOS `FeatureBots`** 与 `TEST_REGRESSION_PLAN` 自动化 |
| **Wave 4（P2 差异化，2 路并行）** | `C16` · `C17` | `C16` 过浅/深双主题与全屏焦点穿透实测；`C17` 过空环境 `< 60s` 实测 | 承接 **P2-1 60 秒开箱引导** 与 **P2-2 正式分发/自动更新** |

---

## 六、派发守则与全局交付回归门禁（每波次合并前必绿）

### 6.1 并行 `gswarm` 派发与切片硬守则
1. **严格隔离文件域**：同一 Wave 内各 Worker 仅可修改本任务声明的 `owned_paths`；公共迁移目录 `server/migrations/` 按合入 `main` 顺序递增编号（`0031`–`0035`），避免编号碰撞。
2. **切片与单文件上限**：单次合入有效代码 diff 控制在 `<= 1,500` 行，新增生产 Rust/TS 文件严守 `<= 600` 行红线（不触碰 `file-size-ratchet`）。
3. **契约与红线自检**：凡改动 `server/crates/fdbase-server/src/routes/**` 必跑 `make openapi` 同步 `docs/openapi.json`；任何任务严禁引入 `rusqlite`/`libsqlite3-sys`/`sqlx-sqlite` 或触碰 `fdbased <= 26 MiB` 体积红线。
4. **模型与波次门禁**：使用 `gswarm` 派发时每个节点显式声明允许模型并隔离 Worktree；每波次全部任务合入 `main` 后执行一次全量 `make fast` 再启动下一波次。

### 6.2 全局验收门禁清单
- [ ] `make lint-repo && make test-tools`（全仓 0 违规，含 `doc-budget`、`no-sqlite-dep`、`no-cross-mod-dep`、`file-size-ratchet`）
- [ ] `make smart-fast`（或波次收尾全量 `make fast`，同步校验 `docs/openapi.json` 零漂移）
- [ ] `make test-desktop`（NSH `nsh check && nsh test` + `cargo test -p edge-core` 全绿）
- [ ] 凡涉及桌面/移动端界面改动的任务（`C3`/`C4`/`C6`/`C13`/`C15`/`C16`），必须完成浅/深双主题真机走查并回写总览表状态为 `已完成（<commit>）`
