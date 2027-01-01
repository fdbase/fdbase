---
description: 对标 zai-org/ZCode 的 FDBase 桌面端（NSH GPUI）交互设计、动效工艺、对话流/Composer、供应商网关与本地 Harness 全链路配置打磨任务书（ZC-01–ZC-33）；执行桌面体验升级、Provider/Harness 配置闭环或验收交付前必读。
---

# FDBase × ZCode 桌面端交互与全链路配置打磨任务书（`docs/ZCODE_DESKTOP_POLISH_TASKS.md` · L2）

> **关联架构**：[ADR-0001 桌面与插件收敛](adr/0001-desktop-agent-harness-and-plugin-convergence.md) · [ADR-0002 工作区宪法](adr/0002-unified-workspace-and-plugin-constitution.md) · [ADR-0003 NSH 原生桌面](adr/0003-nsh-native-desktop-architecture.md) · [ADR-0007 内置 ZeroClaw](adr/0007-builtin-zeroclaw-default-agent.md) · **视觉规范**：[docs/design/visual-language.md](design/visual-language.md) · **桌面宪法**：[apps/NSH/AGENTS.md](../apps/NSH/AGENTS.md) · **逐帧技术附录**：[zcode-frame-by-frame-study.md](investigations/zcode-frame-by-frame-study.md)

## 摘要与编排说明

本次对 `zai-org/ZCode` 的一手逐帧调研与二轮「百倍优化」深挖完整覆盖 **「交互与设计（GPUI 动效工艺/桌面壳/键盘流/对话流/Composer/异常恢复）」** 与 **「供应商与配置（Provider Gateway/多实例作用域/本地 Harness/MCP/Skills/可观测透明）」** 两大主轴，并基于 FDBase 现网源码（`apps/NSH/`、`server/crates/`、`apps/web/`）与 NSH v0.12 原生 SDK 能力完成逐行实测核验。所有跨专题重叠项与二轮增补（原生 `<TextView streaming>`/`<Collapsible revealSpring>`/`onFileDrop`/`measureScrollPosition`/`searchMatches`、SSE 断线与 429 行内恢复、`SettingsView` 三层作用域、`inspectEffectiveRuntime` 与三级热生效契约）均已去重收敛，形成 **33 条边界清晰（`ZC-01`–`ZC-33`）、按 4 个波次（Wave 1–4）与 P0–P2 分级** 的并行派发任务书。

---

## 一、任务总览矩阵（`ZC-01`–`ZC-33`）

> 注：路径中标 `*` 为待新建文件，其余均为仓内现存真实路径。

| 编号 | 所属主轴 | 波次 | 优先级 | 主题 | 主要涉及路径（`owned_paths`） | 状态 |
| :--- | :--- | :---: | :---: | :--- | :--- | :---: |
| **ZC-01** | 交互与设计 | Wave 1 | **P0** | WCAG AA 主题对比度校准与明暗克制轻阴影体系 | `apps/NSH/theme.json`、`apps/NSH/nsh.json`、`apps/NSH/src/lib/typography.test.tsx` | 已完成 |
| **ZC-02** | 交互与设计 | Wave 1 | **P0** | 流式自适应帧合批（含离底 80ms 降频）、TTFT 锁高首字接力、原生流式 Diff 与统一滚底浮标 | `apps/NSH/src/views/agent/{zcodeChatModel.ts,ScrollToBottomPill.tsx*,agentState.ts,ChatStreamPane.tsx}`、`apps/NSH/src/views/BotsView.tsx`、`apps/NSH/src/views/bots/{BotsStreamPane,MessageRichBlocks}.tsx` | 已完成 |
| **ZC-03** | 交互与设计 | Wave 1 | **P0** | 统一 Markdown 字阶、原生 `<TextView streaming>` 高亮与代码块工具栏（折行/行号/折叠/送终端/存 Page） | `apps/NSH/src/ui/{markdownPreset.ts*,ToneCopyButton.tsx*,index.ts}`、`apps/NSH/src/views/bots/MessageRichBlocks.tsx`、`apps/NSH/src/views/{FilesView,AgentWorkbenchView}.tsx`、`apps/NSH/src/views/agent/TerminalPane.tsx` | 已完成 |
| **ZC-04** | 交互与设计 | Wave 1 | **P0** | `ReasoningBlock` 限高、分类工具专卡、`<Collapsible revealSpring>` 零 JS 折叠与 30Hz/防漂移微动效 | `apps/NSH/src/views/agent/{ReasoningBlock.tsx,ToolStepRenderers.tsx*,ToolGroupBlock.tsx,ChatStreamPane.tsx,zcodeChatModel.ts}`、`apps/NSH/src/views/bots/BotsStreamPane.tsx` | 已完成 |
| **ZC-05** | 交互与设计 | Wave 1 | **P0** | HITL 审批卡片三合一收敛（`1/2/3` 快审 + 拒绝理由 + `isLive` 防重播）与 `AskUserQuestion` 多题表单 | `apps/NSH/src/views/agent/{HitlApprovalCard.tsx*,AskUserQuestionCard.tsx*,ChatStreamPane.tsx,agentState.ts}`、`apps/NSH/src/views/bots/{MessageRichBlocks,BotsStreamPane}.tsx` | 已完成 |
| **ZC-06** | 交互与设计 | Wave 1 | **P0** | 修复 Bots 停止失效、单框 Steer/Queue、焦点/选区归还、首行 `↑/↓` 历史召回、`commitComposition` 与草稿持久化 | `apps/NSH/src/views/agent/{ZCodeComposer.tsx,composerDraftStore.ts*,ChatStreamPane.tsx}`、`apps/NSH/src/views/bots/BotsStreamPane.tsx`、`apps/NSH/src/views/BotsView.tsx` | 已完成 |
| **ZC-07** | 交互与设计 | Wave 1 | **P0** | 多源 `@` 中文免空格引用、原生 `onFileDragEnter/Drop` 全窗 Dropzone 与富粘贴分流/15KB 附件链路 | `apps/NSH/src/views/agent/{chatWorkspaceRefs.ts,composerAttachments.ts*,ZCodeComposer.tsx,ChatStreamPane.tsx,agentState.ts}`、`apps/NSH/src/views/bots/BotsStreamPane.tsx`、`apps/NSH/src/views/BotsView.tsx` | 已完成 |
| **ZC-08** | 交互与设计 | Wave 1 | **P0** | 桌面壳层核心闭环：快捷键真源、单一 `EscapeDismissStack` 分层仲裁、Command Center、会话富状态与红点/快捕修复 | `apps/NSH/src/lib/{shortcuts,store,types}.ts`、`apps/NSH/src/main.tsx`、`apps/NSH/src/shell/{Sidebar,TitleBarChrome,NotificationPopover,QuickCaptureWindow,CommandPalette}.tsx`、`apps/NSH/src/views/agent/{ThreadSidebarPane.tsx,agentState.ts}` | 已完成 |
| **ZC-09** | 供应商与配置 | Wave 1 | **P0** | Server Gateway 协议升级（`openai_responses`/非 `/v1` 防双拼/Gemini 补全/`ttft_ms` 探针/安全克隆与 `/models/fetch`） | `server/crates/fdbase-proto/src/{lib,dto/gateway}.rs`、`server/crates/fdbase-core/src/gateway/{domain,client,service}.rs`、`server/crates/fdbase-server/src/{routes/gateway,lib}.rs`、`server/migrations/0031_gateway_provider_extensions.sql*` | 已完成 |
| **ZC-10** | 供应商与配置 | Wave 1 | **P0** | NSH「模型与供应商」面板（3 字段配通、智能粘贴/Key 嗅探、3 路测速与脱敏诊断、启停保密与安全克隆） | `apps/NSH/src/lib/{types,api}.ts`、`apps/NSH/src/lib/i18n/locales/{zh-CN,en}.ts`、`apps/NSH/src/views/SettingsView.tsx`、`apps/NSH/src/views/settings/{ProvidersSettingsPane.tsx*,providerPresets.ts*,providerInputSmartAssist.ts*,providersSettings.test.tsx*}` | 已完成 |
| **ZC-11** | 供应商与配置 | Wave 1 | **P0** | 本地 Harness 参数链贯通、默认 Space `MemoryHub` 自动桥接、ZeroClaw 置顶与 `FolderTrustStore` 注入 | `apps/NSH/edge/crates/edge-core/src/{ipc.rs,harness/mod.rs,harness/own_memory.rs,harness/zeroclaw_local/adapter.rs}`、`apps/NSH/crates/fdbase-nshm/src/lib.rs`、`apps/NSH/src/lib/{types,native}.ts`、`apps/NSH/src/views/agent/agentState.ts` | 已完成 |
| **ZC-12** | 供应商与配置 | Wave 1 | **P0** | 执行权限模式（`Plan`/`Ask`/`Guarded`/`Auto`）、Composer 模式切换与工作区白名单持久化 | `apps/NSH/edge/crates/edge-core/src/{harness/types.rs,harness/zeroclaw_local/adapter.rs,folder_trust.rs,ipc.rs}`、`apps/NSH/crates/fdbase-nshm/src/lib.rs`、`apps/NSH/src/views/agent/{ModeSwitchPopover.tsx*,ZCodeComposer.tsx,ChatStreamPane.tsx}`、`apps/NSH/src/views/settings/TrustSettingsPane.tsx` | 已完成 |
| **ZC-13** | 供应商与配置 | Wave 1 | **P0** | PG17 MCP（Dry-Run 冲突三态合并、`disabled_tools_json` Schema 裁剪与单工具统计）与 Skills 桌面配置页 | `server/migrations/0032_mcp_tool_controls.sql*`、`server/crates/fdbase-proto/src/dto/mcp.rs`、`server/crates/fdbase-ext/src/mcp.rs`、`apps/NSH/src/lib/{api,types}.ts`、`apps/NSH/src/views/settings/{PluginsSettingsPane.tsx,McpSettingsPane.tsx*,SkillsSettingsPane.tsx*,pluginsStore.test.tsx}` | 已完成 |
| **ZC-14** | 交互与设计 | Wave 2 | **P1** | 全卡片 Live-Only 防重播护栏、清零 `text-[11px]` 与残余硬编码中文回归 | `apps/NSH/src/views/agent/{motionPresets.ts,ChatStreamPane.tsx,ToolGroupBlock.tsx,ZCodeComposer.tsx,ModelSelectorPopover.tsx,zcodeChatModel.ts}`、`apps/NSH/src/views/bots/{BotsStreamPane,MessageRichBlocks,BotsDialogs,BotsDrawer,BotsTriggersSection}.tsx` | 已完成 |
| **ZC-15** | 交互与设计 | Wave 2 | **P1** | `ModelSelectorPopover` 方向感知原生 `<Popover>`、键盘/IME/焦点归还、Effort 滑杆、偏好持久化与「管理模型」入口 | `apps/NSH/src/views/agent/{ModelSelectorPopover.tsx,ZCodeComposer.tsx,agentState.ts,zcodeChatModel.ts}`、`apps/NSH/src/views/BotsView.tsx` | 已完成 |
| **ZC-16** | 交互与设计 | Wave 2 | **P1** | `/` Slash 与 `、` 别名接线、上下文用量环形浮层、手动 `/compact` 与系统时间线分割线 | `apps/NSH/src/views/agent/{SlashCommandPopover.tsx,ContextUsagePopover.tsx*,TimelineMarkerDivider.tsx*,ZCodeComposer.tsx,ChatStreamPane.tsx,chatWorkspaceRefs.ts,agentState.ts}`、`apps/NSH/src/views/bots/BotsStreamPane.tsx`、`apps/NSH/src/views/BotsView.tsx` | 已完成 |
| **ZC-17** | 交互与设计 | Wave 2 | **P1** | 原生 `ResizablePanelGroup`（磁吸折叠 + 开关 180ms/拖拽 0ms）、`measureScrollPosition` 现场复原、Zen 拖拽条、窄窗退让与活跃 Run 退出守卫 | `apps/NSH/src/{main.tsx,lib/store.ts}`、`apps/NSH/src/shell/{WorkbenchShell,TitleBarChrome,Sidebar}.tsx`、`apps/NSH/src/views/{AgentWorkbenchView,WorkspaceView,BotsView}.tsx`、`apps/NSH/src/views/agent/{ThreadSidebarPane.tsx,ChatStreamPane.tsx,agentState.ts}`、`apps/NSH/src/views/bots/BotsStreamPane.tsx` | 已完成 |
| **ZC-18** | 交互与设计 | Wave 2 | **P1** | 消息操作栏升级（Hover 降噪/固定宽复制/编辑重发/重生成）与 Turn 级文件变更摘要及 Checkpoint 安全回滚 | `apps/NSH/src/views/bots/MessageRichBlocks.tsx`、`apps/NSH/src/views/agent/{TurnFileSummaryCard.tsx*,ChatStreamPane.tsx,ZCodeComposer.tsx,agentState.ts}`、`apps/NSH/src/lib/api.ts`、`server/crates/fdbase-server/src/routes/chat.rs`、`apps/NSH/crates/fdbase-nshm/src/git_ops.rs` | 已完成 |
| **ZC-19** | 交互与设计 | Wave 2 | **P1** | 右侧检视器升级：`DiffInspectorPane` Stage/Revert 闭环与动态 `ContextDock`（`path:line` 预览定位高亮 + 后台尾读） | `apps/NSH/crates/fdbase-nshm/src/{git_ops,lib}.rs`、`apps/NSH/src/lib/native.ts`、`apps/NSH/src/views/AgentWorkbenchView.tsx`、`apps/NSH/src/views/agent/{DiffInspectorPane.tsx,AssetPreviewPane.tsx,BackgroundTaskOutputPane.tsx*,chatFileLinks.ts*,agentState.ts}` | 已完成 |
| **ZC-20** | 供应商与配置 | Wave 3 | **P1** | 单模型稀疏能力覆写（Overlay）与 Provider 自定义 Headers / `extra_body` 安全注入 | `server/migrations/0031_gateway_provider_extensions.sql*`、`server/crates/fdbase-proto/src/dto/gateway.rs`、`server/crates/fdbase-core/src/gateway/{catalog,domain,client,repo,service}.rs`、`apps/NSH/src/views/settings/{ModelOverrideDialog.tsx*,ProvidersSettingsPane.tsx*}` | 已完成 |
| **ZC-21** | 供应商与配置 | Wave 3 | **P1** | Server Gateway 流前瞬态/业务码重试引擎（`Retry-After` 正向抖动 + SSE 错误帧识别） | `server/crates/fdbase-core/src/gateway/{retry.rs*,client.rs,domain.rs}` | 已完成 |
| **ZC-22** | 供应商与配置 | Wave 3 | **P1** | 按角色与 Bot 岗位分派模型、Bot 真实 PG17 MCP/`MemoryHub` 绑定与统一用量/Fallback/Diagnostics 控制面 | `server/crates/fdbase-proto/src/dto/{settings,gateway,bots}.rs`、`server/crates/fdbase-core/src/{settings.rs,gateway/repo.rs,gateway/service.rs}`、`server/crates/fdbase-server/src/bot_executor.rs`、`apps/NSH/crates/fdbase-nshm/src/lib.rs`、`apps/NSH/src/views/settings/{ProvidersSettingsPane.tsx*,ProviderUsageSubpane.tsx*,FallbackChainSubpane.tsx*,AppearanceAndDiagnosticsPane.tsx}`、`apps/NSH/src/views/bots/{BotsDialogs,BotsDrawer}.tsx`、`apps/NSH/src/views/agent/WorktreeAndLimitsPane.tsx` | 已完成 |
| **ZC-23** | 供应商与配置 | Wave 3 | **P1** | 本地 Harness 管理诊断（SemVer 下限/BYOK 区分/修复命令/自有记忆风险卡片/自定义 ACP）与代理/CA 安全注入 | `apps/NSH/edge/crates/edge-core/src/{tls,discovery,ipc,harness/own_memory}.rs`、`apps/NSH/crates/fdbase-nshm/src/lib.rs`、`apps/NSH/src/views/SettingsView.tsx`、`apps/NSH/src/views/settings/{HarnessSettingsPane.tsx*,PluginDetailView.tsx,ServersSettingsPane.tsx}` | 已完成 |
| **ZC-24** | 供应商与配置 | Wave 3 | **P1** | Worktree 生命周期加固（`carryChanges` / `.worktreeinclude` / 删除闸门 / 孤儿清理与磁盘统计） | `apps/NSH/edge/crates/edge-core/src/{worktree,ipc}.rs`、`apps/NSH/crates/fdbase-nshm/src/lib.rs`、`apps/NSH/src/lib/native.ts`、`apps/NSH/src/views/agent/WorktreeAndLimitsPane.tsx` | 已完成 |
| **ZC-25** | 交互与设计 | Wave 4 | **P2** | Tone UI 同心圆角/滚边、消息队列操控、Send↔Stop 切换、工具栏窄屏折叠与 `en/16px/760px` 防爆版回归 | `apps/NSH/src/ui/{motion.ts,ToneScrollFade.tsx*,ToneCard.tsx,ToneDialog.tsx,ToneToastHost.tsx,ToneTooltip.tsx,ToneInput.tsx,ToneSegmented.tsx}`、`apps/NSH/src/views/agent/{ComposerQueuePanel.tsx*,ZCodeComposer.tsx,zcodeChatModel.ts,agentState.ts,ChatStreamPane.tsx}`、`apps/NSH/src/views/bots/BotsStreamPane.tsx` | 已完成 |
| **ZC-26** | 交互与设计 | Wave 4 | **P2** | Subagent 单行摘要与只读下钻、`AskUserQuestion` 5 分钟自动继续、问题目录侧轨与 Bots `tool_trace` 收口 | `apps/NSH/src/views/agent/{ToolStepRenderers.tsx*,SubagentInspectorPane.tsx*,AskUserQuestionCard.tsx*,TurnNavigatorRail.tsx*,ThreadSidebarPane.tsx,ChatStreamPane.tsx,zcodeChatModel.ts}`、`apps/NSH/src/views/bots/MessageRichBlocks.tsx` | 已完成 |
| **ZC-27** | 交互与设计 | Wave 4 | **P2** | 启动阶段可视化/异步报错修复、首用 Checklist、代际安全冷启动深链与设置页全局模糊搜索 | `apps/NSH/src/shell/ServerOnboardingView.tsx`、`apps/NSH/src/views/{HomeView,SettingsView,AgentWorkbenchView}.tsx`、`apps/NSH/src/views/settings/settingsSearchIndex.ts*`、`apps/NSH/src/views/agent/SessionDiagnosticsPane.tsx*`、`apps/NSH/src/lib/store.ts`、`apps/NSH/src/main.tsx` | 已完成 |
| **ZC-28** | 供应商与配置 | Wave 4 | **P2** | ZeroClaw 直写后台 Shell + `agent-shim` 保活、Dry-Run 导入/零密钥跨实例模板与 Web 设置页对齐 | `apps/NSH/edge/crates/edge-core/src/{harness/zeroclaw_local/sandbox_shell.rs,harness/zeroclaw_local/tools.rs,agent_shim.rs,discovery.rs,ipc.rs}`、`apps/NSH/src/views/settings/ProvidersSettingsPane.tsx*`、`apps/web/src/views/{SettingsView,SetupView}.tsx`、`apps/web/src/hooks/useSettings.ts`、`apps/NSH/src/ui/ToneInput.tsx` | 已完成 |
| **ZC-29** | 交互与设计 | Wave 1 | **P0** | SSE 断线重连微提示条、半截正文保护续接与 429/鉴权/额度行内可操作恢复条 | `apps/NSH/src/lib/{api,store,types}.ts`、`apps/NSH/src/shell/TitleBarChrome.tsx`、`apps/NSH/src/views/agent/{StreamRecoveryBanner.tsx*,ChatStreamPane.tsx,agentState.ts}`、`apps/NSH/src/views/bots/BotsStreamPane.tsx`、`apps/NSH/src/views/BotsView.tsx` | 已完成 |
| **ZC-30** | 供应商与配置 | Wave 1 | **P0** | `SettingsView` 三层作用域隔离（「当前实例（含非 OrgAdmin 只读态）」/「本机 Edge（透出策略锁）」/「应用偏好」）防多实例串台 | `apps/NSH/src/lib/store.ts`、`apps/NSH/src/views/SettingsView.tsx`、`apps/NSH/src/views/settings/{InstanceScopeHeader.tsx*,ProvidersSettingsPane.tsx*,McpSettingsPane.tsx*,HarnessSettingsPane.tsx*,ComputeSettingsPane.tsx}` | 已完成 |
| **ZC-31** | 交互与设计 | Wave 2 | **P1** | NSH 原生 GPUI 动效底座（`animateLayout` `reduceMotion` 守卫、`ToneDialog` 零闪屏、方向感知 `<Popover>`、30Hz 循环、失焦停表、`ToneButton` 去发灰与 `Scrollbar.setTheme`） | `apps/NSH/src/main.tsx`、`apps/NSH/src/lib/store.ts`、`apps/NSH/src/ui/{motion.ts,ToneButton.tsx,ToneDialog.tsx,ToneTooltip.tsx,ToneSwitch.tsx,ToneToastHost.tsx,ToneCopyButton.tsx*,index.ts}`、`apps/NSH/src/shell/UserAccountPopover.tsx`、`apps/NSH/src/views/tables/TableFieldWidgets.tsx`、`apps/NSH/src/views/home/WidgetCardShell.tsx` | 已完成 |
| **ZC-32** | 供应商与配置 | Wave 3 | **P1** | `harness.inspectEffectiveRuntime` 运行前/中「生效环境摘要」、三级热生效契约与 Bot 值班触发器上线预检 | `apps/NSH/edge/crates/edge-core/src/ipc.rs`、`apps/NSH/crates/fdbase-nshm/src/lib.rs`、`apps/NSH/src/lib/{native.ts,configEffectScope.ts*}`、`apps/NSH/src/views/agent/{EffectiveRuntimePane.tsx*,ChatStreamPane.tsx,agentState.ts}`、`apps/NSH/src/views/bots/BotsTriggersSection.tsx` | 已完成 |
| **ZC-33** | 交互与设计 | Wave 4 | **P2** | 原生 OS 通知 `requestId` 去重/Dock 进度/托盘直达审批，以及长对话页内 `⌘F`（`TextView.searchMatches`）与侧栏 `⌘/⇧` 多选批量管理 | `apps/NSH/src/main.tsx`、`apps/NSH/src/lib/{desktopNotifications.ts*,store.ts}`、`apps/NSH/src/views/agent/{conversationFind.ts*,ConversationFindBar.tsx*,ChatStreamPane.tsx,ThreadSidebarPane.tsx,agentState.ts}`、`apps/NSH/src/views/bots/{BotsStreamPane,MessageRichBlocks}.tsx` | 已完成 |

---

## 二、Wave 1 — P0 阻断与核心体验硬伤（`ZC-01`–`ZC-13`、`ZC-29`–`ZC-30`）

### ZC-01：WCAG AA 主题对比度校准与明暗克制轻阴影体系
- **现状毛刺**：`apps/NSH/theme.json` 中 Light `ink-tertiary (#888888)`（3.22–3.54:1）、Dark `ink-tertiary (#6E6E6E)`（3.12–3.70:1）、Light `cobalt (#0B7FFF)`、`added (#1E8A3E)` 及 `destructive (#E03131)` 在 `surface`/`sidebar` 不达 WCAG AA；`nsh.json` `tone-s/m/l` 阴影透明度（`0.24/0.36/0.50`）过重。
- **ZCode 对标依据**：`ZCode: packages/ui/src/styles.css`（辅助字 `#595959`/`#b3b3b3` 与语义前景全表面 `>=4.5:1`，浅色柔投影 `4%–8%` alpha）。
- **改造要点**：
  1. 校准 `theme.json`：Light `ink-tertiary #666666`、`cobalt #0066DD`、`added #166B32`、`destructive #C92A2A`；Dark `ink-tertiary #8E8E8E`。
  2. 收敛 `nsh.json` `shadow.tone-s/m/l` 至 `0.06–0.08` / `0.14` / `0.22`。
  3. 在 `typography.test.tsx` 固化全表面 × 7 语义前景 WCAG AA 断言。
- **验收标准**：
  - [ ] Light/Dark × `{background,surface,sidebar,card,popover}` × 7 前景语义色单测 100% `>=4.5:1`；
  - [ ] `make -C apps/NSH fast` 全绿，浅色 `ZCodeComposer` 与浮层边缘干净无脏影。

### ZC-02：流式自适应帧合批（含离底 80ms 降频）、TTFT 锁高首字接力、原生流式 Diff 与统一滚底浮标
- **现状毛刺**：`zcodeChatModel.ts` `createDeltaCoalescer` 生产零调用且写死 16ms；`MessageRichBlocks.tsx` 未传 `<TextView options={{ streaming }}>` 且 TTFT 等待态为静止 `…`；双端重复 `FloatingScrollBottomPill` 且无滚动权对账。
- **ZCode 对标依据**：`ZCode: packages/ui/src/components/ai-elements/{message,chat-loading}.tsx`、`ZCode: packages/ui/src/v4/timelineScrollAnchor.ts`（`BOTTOM_ANCHOR_EPSILON_PX = 48`）。
- **改造要点**：
  1. 升级 `createDeltaCoalescer` 为 Scroll-Aware 自适应合批器（跟底 `16–24ms`、用户上滚离底降频至 `80ms` 让出滚轮预算、回底立即 `flush()`），全量接入 `agentState.ts`/`BotsView.tsx`，终止/切会话前 `flush()+dispose()`。
  2. `MessageRichBlocks.tsx` 透传 `<TextView options={{ streaming: Boolean(props.streaming) }}>` 消除未闭合 `**`/表格闪烁；TTFT 等待态升级为锁定首行高（`min-h-[26px]` + 16px 单色槽）的 30Hz 低频呼吸（`1400ms`），首字到达播一次性 `140ms` 渐显，配 `h-3.5` `<StreamingCaret />`（`850ms`，收尾 0px 跳变）。
  3. 新增 `resolveStreamScrollFollowState` 与共享 `ScrollToBottomPill.tsx`，双端删除重复定义。
- **验收标准**：
  - [ ] 100 次 1ms 连续 delta 仅写 `<=4` 次 signal、离底切 `80ms` 合批、回底零丢字；TTFT 与首字行高差 `<=1px`；
  - [ ] 上滚 `>48px` 收到 50 chunk 不夺滚动权；`reduceMotion()` 降级为静态高对比指示。

### ZC-03：统一 Markdown 字阶、原生 `<TextView streaming>` 高亮与代码块工具栏（折行/行号/折叠/送终端/存 Page）
- **现状毛刺**：`MessageRichBlocks.tsx` `<TextView>` 缺 `classes` 且手切代码块失 `syntax.*` 高亮，复制按钮无固定宽会跳宽；长代码块撑爆流且缺折行/行号/送终端/存文档；`FilesView.tsx` 另写分裂 `classes`。
- **ZCode 对标依据**：`ZCode: docs/assistant-message-markdown-type-scale.md`、`ZCode: packages/ui/src/components/ai-elements/code-block.tsx`。
- **改造要点**：
  1. 新建 `apps/NSH/src/ui/markdownPreset.ts` 导出统一 `buildToneMarkdownClasses/Styles`（`leading-[1.72]`、`strong: font-medium`、虚线链接），由 `MessageRichBlocks` 与 `FilesView` 共用。
  2. 保留 `tool_trace` 围栏拆分，普通代码围栏交还原生 `<TextView options={{ streaming }}>` 与 `codeBlockActions`/`renderCodeBlock`：集成固定宽防跳宽复制（复用 `ToneCopyButton.tsx` 规范）、软折行切换、不可选 `tabular-nums` 行号，以及 `>40` 行非流式长块默认收起至 20 行 +「展开全部 N 行」。
  3. Shell 代码块在 `AgentWorkbenchView` 提供「插入终端」（自动展 `terminal` Tab 调 `TerminalPane` `ptyWrite` 写入且**严禁自动追加 `\r` 执行**）；任意长代码块提供「存为文档」一键新建 Space Page 并弹「前往查看」Toast。
- **验收标准**：
  - [ ] 三视图共享 `markdownPreset`，普通代码块具原生高亮与零跳宽复制；`>40` 行代码默认折叠且流式态不中途折叠；
  - [ ] 「插入终端」零自动回车，`tool_trace` 与 `extractApprovalIdsFromContent` 回归全绿。

### ZC-04：`ReasoningBlock` 限高、分类工具专卡、`<Collapsible revealSpring>` 零 JS 折叠与 30Hz/防漂移微动效
- **现状毛刺**：`ReasoningBlock` 默认全展开、`100ms` 定时器空跑；`ToolGroupBlock` 仅静态圆点与裸 JSON 且与 `ReasoningBlock` 同犯 `bg-tint-field border`；用 `<If>` 硬切或全局 `animateAgentLayout(160)` 易在流式列表误补间邻行。
- **ZCode 对标依据**：`ZCode: packages/ui/src/components/ai-elements/reasoning.tsx`、`ZCode: packages/ui/src/ToolCallBlocks/{ToolCallProgressIndicator,QueuedSummaryContent}.tsx`。
- **改造要点**：
  1. `ReasoningBlock` 默认收起 `<=32px` 单行尾摘要（`resolveReasoningLiveTailExcerpt`）、展开限高 `max-h-[220px]`、计时降频至 `250ms` 并在收起/失焦时停表（展开/回焦无损补算）。
  2. 新增 `ToolStepRenderers.tsx` 实现 Read/Edit（`+A -D` + unified Diff）/Execute（5 行吸底上滚冻结）/MCP（结果优先+参数折叠）专卡，运行态改 30Hz 单色旋转 `refresh-cw` + 原生 `<Progress>` 细条，live 完成态 `150ms` 微缩放切 `check`/`alert-circle`（历史零重播）；分组覆盖 `explore/change/run`，连续摘要采用有界轻滚（`180ms`、`maxPending=2`、主线程漂移 `>250ms` 直跳末项），外层增完成态 Turn 级「已工作 Ns」收纳。
  3. 迁移至 NSH 原生 `<Collapsible reveal revealSpring={{ stiffness: 420, damping: 34 }}>`（0 JS、关闭保活、原生遵循 `reduceMotion`）+ `MOTION.chevron`（`150ms`），**严禁**流式列表内调全局 `animateAgentLayout`；去除 `bg-tint-field border` 叠框。
- **验收标准**：
  - [ ] 200 行思考默认 `<=32px` 显尾词；4 类专卡、快模型 10 连续工具防漂移轻滚与历史零重播单测全绿；
  - [ ] 展开/收起并发流式无错位残影，`ReasoningBlock`/`ToolGroupBlock` 零 `bg-tint-field border` 叠框。

### ZC-05：HITL 审批卡片三合一收敛（`1/2/3` 快审 + 拒绝理由 + `isLive` 防重播）与 `AskUserQuestion` 多题表单
- **现状毛刺**：`ChatStreamPane` 两套与 `MessageRichBlocks` 一套审批卡片重复，无拒绝理由与 `1/2/3` 快捷键，倒置虚拟 `<List>` 无 `isLive` 门控致滚动回收重播入场；缺 `AskUserQuestion` 多题卡。
- **ZCode 对标依据**：`ZCode: packages/ui/src/{PermissionDialog,ElicitationDialog}.tsx`、`ZCode: packages/ui/src/v4/V4InteractionDialogs.tsx`。
- **改造要点**：
  1. 新建 `HitlApprovalCard.tsx` 统一本地 Harness 与服务端审批（删除三处重复卡片），内嵌命令/文件语义预览、IME 保护拒绝理由框、`1/2/3`/`Esc` 快捷键与锁宽防连点，入场动效受 `isLive` 门控防倒置列表重播。
  2. 新建 `AskUserQuestionCard.tsx` 支持多题分页、单选自动推进/多选勾选、自定义回答（IME 保护）、初始不预选、按 `conversationId:requestId` 缓存草稿及 `isLive` 门控。
- **验收标准**：
  - [ ] 双端审批收敛至 `HitlApprovalCard`，拒绝理由真实透传 `decideApproval`/`runRespondPermission`；
  - [ ] 倒置列表快速上下滚审批/提问卡重播次数为 `0`；多题草稿与 IME 单测全绿。

### ZC-06：修复 Bots 停止失效、单框 Steer/Queue、焦点/选区归还、首行 `↑/↓` 历史召回、`commitComposition` 与草稿持久化
- **现状毛刺**：`BotsView` 漏传 `onStopSending` 且缺 `AbortController`；`ChatStreamPane` 叠第二套 `agent-steer-input`；`ZCodeComposer` `<Input>` 未绑 `InputRef`/`onSelectionChange` 致关浮层丢焦点选区、点发送前未调 `commitComposition()` 致中文吞字；缺历史召回与草稿持久化。
- **ZCode 对标依据**：`ZCode: packages/ui/src/v4/composer/{composerAutoFocus,escapeStop,composerDraftStore}.ts`、`ZCode: packages/ui/src/lib/promptHistory.ts`。
- **改造要点**：
  1. 为 `BotsView` 补齐 `AbortController` 与 `onStopSending`；移除 `agent-steer-input` 收敛单 Composer（`Enter` 入队 / `⌘+Enter` `onSteer`），接入 `ZC-08` `EscapeDismissStack` 与发送失败快照回滚。
  2. 绑定 `InputRef` 与 `onSelectionChange` 记录 `lastSelectionRef`，浮层/弹窗/设置关闭后 1 帧归还焦点与选区，切/建会话执行三态自动聚焦（`focus-now|defer|skip`）；点发送前必调 `inputRef?.commitComposition()` 防中文吞字。
  3. 新建 `composerDraftStore.ts` 持久化每会话草稿（250ms 节流）与最近 30 条相邻去重历史，空框或首行无选区 `↑/↓` 翻阅并暂存 `stashedDraft`（不误弹 `/` 或 `@`）；支持 `⇧Tab` 切权限、`Tab` 补全。
- **验收标准**：
  - [ ] Bots 点停止 200ms 内中止；光标第 5 位开关模型面板后精确回到 `(5,5)`；中文拼音态点发送零吞字；
  - [ ] 首行 `↑` 翻历史、`↓` 还原草稿；重启不串草稿、失败自动回滚。

### ZC-07：多源 `@` 中文免空格引用、原生 `onFileDragEnter/Drop` 全窗 Dropzone 与富粘贴分流/15KB 附件链路
- **现状毛刺**：`ChatStreamPane` 漏传 `autoMentionTrigger`；`@` 正则不支持中文直连且缺 `local_file`；全仓 0 调用 `onFileDragEnter/Drop` 致 Finder 拖入无反应；双端附件未接线、缺 `PasteEvent.uris/tooLarge` 提示、表格误粘截图与 15KB 转芯片。
- **ZCode 对标依据**：`ZCode: packages/ui/src/lib/{promptInputTriggers,chatAttachments}.ts`、`ZCode: packages/ui/src/v4/composer/conversationDropTarget.ts`。
- **改造要点**：
  1. 升级 `@` 正则支持汉字紧邻 `@` 屏蔽邮箱并补 `Tab` 补全；扩展 `chatWorkspaceRefs.ts` 新增 `local_file` 分组（Git 变更优先），双端接入 Space 候选并将非 Bot 实体落顶部 `ContextRefChips`。
  2. 在 `ChatStreamPane`/`BotsStreamPane` 外层接入原生 `onFileDragEnter/Leave/Drop`（单 owner 计数器、Tone UI 实底细虚线全窗 Dropzone，分流文件附件/本地目录 `file://<relPath>`/`e.links` 链接）。
  3. 新建 `composerAttachments.ts` 承接上限 10 个、`.ts` MIME 纠偏、`PasteEvent` 全消费（`files`/`uris`/`tooLarge` 明示超限、`html` 含 `<table>` 且 `text` 非空优先纯文本）、`>=15KB` 转 `clipboard-text` 芯片与单芯片重试；允许空正文带就绪附件发送，上传中/失败锁发送键。
- **验收标准**：
  - [ ] 双端「请总结@周报」触发多源面板、邮箱不误触；
  - [ ] 全窗拖入文件/目录/链接与 Excel 表格粘贴分流、超限 Toast、`>=15KB` 转芯片单测全绿。

### ZC-08：桌面壳层核心闭环：快捷键真源、单一 `EscapeDismissStack` 分层仲裁、Command Center、会话富状态与红点/快捕修复
- **现状毛刺**：快捷键 4 处硬编码缺 `⇧⌘[`/`⇧⌘]`；三处独立监听 `escape` 致 Zen 模式下关浮层穿透退 Zen/误停生成；`CommandPalette` 误杀正文命中；`ThreadSidebarPane` 缺运行灯/置顶/右键菜单且截原始 UTC；`Sidebar` 红点全亮 `agent`；快捕 `Esc` 丢草稿。
- **ZCode 对标依据**：`ZCode: packages/shared/src/shortcutCommands.ts`、`ZCode: packages/ui/src/v4/composer/escapeStop.ts`、`ZCode: packages/ui/src/command-center/CommandCenterDialog.tsx`。
- **改造要点**：
  1. 在 `shortcuts.ts` 建立 `WORKBENCH_COMMANDS` 唯一真源（增 `⇧⌘[`/`⇧⌘]`/`⇧⌘F`，清零 `shell/` 硬编码 `"⌘`）及单一 **`EscapeDismissStack` 5 层仲裁**（P1 模态层 → P2 锚定浮层/搜索/重命名/页内查找 → P3 编辑态/引用/选区 → P4 流式中断 → P5 退 `zenMode`，每次只消费最内一层）与主区 `Tab`/`⇧Tab` 穿梭。
  2. `CommandPalette` 切 `filterable={false}` 补键帽/checked、MRU、`>`/`#`/`@` 定域与 Space/Server 切换。
  3. `ThreadSidebarPane` 补 `runningConversationIds`、置顶/筛选/本地相对时间/分组、Hover + `<ContextMenu>` 与运行中禁删；`Sidebar` 按域隔离红点，顶栏加通知铃铛；`QuickCaptureWindow` 保草稿、绑 `⌘Enter`/`⌘1..3`。
- **验收标准**：
  - [ ] Zen + 流式 + 开模型选择器时第 1 次 `Esc` 仅关浮层、第 2 次停流、第 3 次退 Zen；`shell/` 零硬编码 `"⌘`；
  - [ ] `⌘K` 远端正文命中不被误杀；红点域隔离与快捕保草稿单测全绿。

### ZC-09：Server Gateway 协议升级（`openai_responses`/非 `/v1` 防双拼/Gemini 补全/`ttft_ms` 探针/安全克隆与 `/models/fetch`）
- **现状毛刺**：`gateway/client.rs` 对非 `/v1` URL 盲插 `/v1` 必 404 且未幂等防双拼动作尾路径；缺 `openai_responses`；Gemini 用 `?key=` 且缺 `system`/`tools`/`thinkingConfig`/`usageMetadata`；`probe_provider` 无 `ttft_ms`/`upstream_request_id`/结构化错误码；缺服务端零明文克隆。
- **ZCode 对标依据**：`ZCode: packages/provider/src/config/provider-data-schema.ts`、`ZCode: apps/zcode-cli/docs/design/v2/model/google-gemini-protocols.md`。
- **改造要点**：
  1. 新增 `ProviderKind::OpenaiResponses`（含幂等迁移 `0031_gateway_provider_extensions.sql`）与 SSE 解析，允许更新 `kind`；`resolve_endpoint_url` 支持非 `/v1` 版本段直拼、末尾 `#` 强制原址与未带 `#` 尾动作路径幂等防双拼。
  2. 修复 Gemini 改 `x-goog-api-key` 补齐全部能力；`CreateProviderRequest` 支持 `clone_secret_from_provider_id`（同 Org `OrgAdmin` 在 `MasterVault` 服务端密文重封独立 `secret_id`，零明文经前端）。
  3. 升级 `/providers/{id}/test` 默认流式推理探针返回 `ttft_ms`/`latency_ms`/`upstream_request_id`/`tested_model`/`error_code`/`http_status`/`resolved_url`（剥 query）/`remediation`；新增走 `netsec` SSRF 校验的 `/models/fetch` 与草稿 `fetch-models`。
- **验收标准**：
  - [ ] `cargo test -p fdbase-core gateway::` 覆盖 URL 拼装与防双拼、`OpenaiResponses`/Gemini（零 Query Key）、`ttft_ms <= latency_ms` 与 `upstream_request_id`；
  - [ ] 覆盖全部探针错误码、SSRF 阻断（`169.254.169.254` 必拒）与跨 Org 克隆拒绝（404/403）全绿。

### ZC-10：NSH「模型与供应商」面板（3 字段配通、智能粘贴/Key 嗅探、3 路测速与脱敏诊断、启停保密与安全克隆）
- **现状毛刺**：`SettingsView` 与 `api.ts` 缺失供应商管理分区与接口，配中转站常踩整条端点粘贴 404、填错协议、难批量测速对比、停用丢配置或排障泄 Key。
- **ZCode 对标依据**：`ZCode: packages/ui/src/settings/model-provider-section/{SectionLayout,ProviderTemplatePicker,ProviderDraftSave,ProviderFormControls}.tsx`。
- **改造要点**：
  1. `SettingsView` 挂载 `providers` 分区，`api.ts` 补齐 Provider CRUD/Clone/Test/FetchModels/Usage 强类型封装并联动刷新模型目录。
  2. 新建 `ProvidersSettingsPane.tsx`、`providerPresets.ts`（12–15 个中立预设）、`providerInputSmartAssist.ts` 与 `providersSettings.test.tsx`：3 字段首屏（Base URL 实时拼装预览 + 智能粘贴自动剥离 `/chat/completions` 等尾动作路径并带「还原原址」与协议建议；API Key 本地零外发清洗 `Bearer`/换行并按 `sk-ant-`/`AIza` 前缀提示协议错配、编辑留空保 Vault；一键拉取 `/models` 勾选），高阶默认折叠。
  3. 列表顶栏增 3 路并发「批量测速」展示 `tabular-nums` `TTFT ms`（切页 `AbortController` 立即中止）；失败探针卡片提供「复制脱敏诊断」（擦除 Key/`Authorization`）；详情头配 `ToneSwitch` 一键启停（保留 Vault 与覆写）+ 引用级联提示 + More 菜单「复制供应商」（走 `ZC-09` 服务端密文重封）。
- **验收标准**：
  - [ ] `providersSettings.test.tsx` 覆盖 6 组智能粘贴与还原、3 路并发测速与卸载中止、脱敏诊断零 Key 泄漏、启停保留配置、安全克隆与 IME 守卫；
  - [ ] 符合 Tone UI 零套娃边框、单屏单一主 CTA、明暗主题 WCAG AA。

### ZC-11：本地 Harness 参数链贯通、默认 Space `MemoryHub` 自动桥接、ZeroClaw 置顶与 `FolderTrustStore` 注入
- **现状毛刺**：`edge-core/src/ipc.rs` 将 `env`/`mcp_servers`/`external_session_id`/`own_memory_mode`/`memory_hub_mcp` 硬编码置空；已写好的 `harness/own_memory.rs` 未接线致本地 CLI 无法共享 Space `MemoryHub`；外部 CLI 压过内置 `zeroclaw`；`ZeroClawLocalAdapter` 传 `trust_store: None`。
- **ZCode 对标依据**：`ZCode: packages/services/src/runtime-tools/runtimeCommandEnv.ts`、FDBase [ADR-0007](adr/0007-builtin-zeroclaw-default-agent.md)。
- **改造要点**：
  1. 在 `ipc.rs`/`fdbase-nshm`/`native.ts`/`agentState.ts` 贯通 `env`（经 `apply_sanitized_extra_env` 净化）、`mcpServers`、`externalSessionId`、`ownMemoryMode`、`memoryHubMcp`。
  2. 当前 Space 开启 `core.memory` 且未关闭时，`runStart` 默认自动桥接 `fdbase-memory` MCP（Token 走 `edge-core` 内存注入不落盘），切换 Space 自动同步新 `spaceId`。
  3. 排序始终内置 `zeroclaw` 置顶并补入 `l1Engines`；将 `state.folder_trust` 注入 `ZeroClawLocalAdapter` 落实 `ReadOnly`/`Standard` 守门。
- **验收标准**：
  - [ ] `cargo test -p edge-core` 验证完整参数与 `FdbaseManaged` 隔离（Claude 注入 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` + `fdbase-memory` 且绝不改 `$HOME`）、`ReadOnly` 拒写；
  - [ ] 前端验证切 Space 同步 `memoryHubMcp.spaceId` 与 `zeroclaw` 置顶。

### ZC-12：执行权限模式（`Plan`/`Ask`/`Guarded`/`Auto`）、Composer 模式切换与工作区白名单持久化
- **现状毛刺**：前后端缺正交执行权限模式；`allow_workspace` 仅单会话未落盘；`TrustSettingsPane` 不能原地改等级；`ZeroClawLocalAdapter` 无 `Plan` 禁写态。
- **ZCode 对标依据**：`ZCode: docs/agent-tool-relaxed-execution-policy.md`、`ZCode: packages/ui/src/v4/composer/V4ComposerModeControls.tsx`。
- **改造要点**：
  1. 在 `edge-core` 与 `ZeroClawLocalAdapter` 落地正交 `plan_mode` 与 `permission_mode`（`ask`/`guarded`/`auto`）及放松执行策略（单工具被拒不误杀同轮只读工具）。
  2. 持久化工作区白名单至 `<data_dir>/permission-rules.json`（`0600` 原子写，Bash 前缀与 MCP 工具粒度）并接入拒绝 `reason`。
  3. 在 `ZCodeComposer` 新建 `ModeSwitchPopover.tsx`（`Ctrl+Shift+M` / `⇧Tab` 切换，`auto` 经 `ToneDialog` 确认），`TrustSettingsPane` 支持原地改等级与撤销白名单（带 Undo Toast）。
- **验收标准**：
  - [ ] `plan` 模式下写工具与 Shell 均被拒且同轮只读工具正常返回；`auto` 切换必经 `ToneDialog` 确认；
  - [ ] 规则文件权限 `0600`，`TrustSettingsPane` 支持原地改等级与单条规则撤销（带 Undo Toast）。

### ZC-13：PG17 MCP（Dry-Run 冲突三态合并、`disabled_tools_json` Schema 裁剪与单工具统计）与 Skills 桌面配置页
- **现状毛刺**：PG17 已有 `/api/v1/mcp/servers*` 与 `/api/v1/skills*`，桌面端空白；`mcp_servers` 缺 `disabled_tools_json`/`tool_stats_json` 无法按单工具裁剪 LLM Schema 省 Token 或观测慢/失败工具，JSON 导入缺冲突预览。
- **ZCode 对标依据**：`ZCode: packages/ui/src/settings/{McpSettingsSection,McpServerForm,McpFailurePresentation,SkillsSection}.tsx`。
- **改造要点**：
  1. 迁移 `0032_mcp_tool_controls.sql` 与 `fdbase-proto/src/dto/mcp.rs`、`fdbase-ext/src/mcp.rs` 新增 `disabled_tools_json`/`tool_stats_json`、`UpdateMcpServerRequest.disabled_tools` 与单工具统计（`call_count`/`error_count`/`avg_latency_ms`/`last_latency_ms`/`last_error`）；注入 LLM/Bot/Harness 时自动过滤禁用工具（直调返 `Forbidden`），`invoke_tool` 计时更新统计。
  2. `api.ts` 补齐 MCP/Skills 封装，新建 `McpSettingsPane.tsx`（Stdio/HTTP/SSE 表单 + `{"mcpServers":...}` 导入前 **Dry-Run 冲突预览与三态合并** `跳过(默认)/合并/覆盖`、健康灯、单工具 `ToneSwitch` + `call_count>0` 才显 `tabular-nums` 耗时/失败数、「仅保留只读工具」与「重置熔断」）及 `SkillsSettingsPane.tsx`（`SKILL.md` + `/api/v1/skills/scan` 诊断），挂入 `PluginsSettingsPane`。
- **验收标准**：
  - [ ] `cargo test -p fdbase-ext mcp::` 验证单工具禁用裁剪 Schema、拒直调与统计累加；
  - [ ] JSON 导入默认 `skip` 不静默覆盖，零调用不显多余 `0ms` 噪音，`pluginsStore.test.tsx` 全绿。

### ZC-29：SSE 断线重连微提示条、半截正文保护续接与 429/鉴权/额度行内可操作恢复条
- **现状毛刺**：`api.ts` `subscribeSystemEvents` `catch {}` 静默吞断网无状态暴露；`streamChat` 非 2xx 丢弃响应体结构化错误码；`agentState.ts` 出错将报错拼进 `message.content` 污染半截正文，且无 429/401/额度耗尽行内恢复条。
- **ZCode 对标依据**：`ZCode: packages/ui/src/ChatErrorBanner.tsx`、`ZCode: packages/ui/src/v4/SessionSubscriptionErrorPanel.tsx`。
- **改造要点**：
  1. `api.ts` `subscribeSystemEvents` 增 `onStateChange("connected"|"reconnecting"|"offline", attempt)` 与 `reconnectNow()`，`store.ts` 暴露 `connectionState`；连续失败 `>=1` 次或断连 `>1.5s` 后在 `TitleBarChrome`/对话顶栏显单行重连条，恢复拉齐 `?since=rev`。
  2. `ChatMessage` 增结构化非正文 `streamError`/`interruptedPartial`，**严禁再向 `message.content` 拼报错**；中途断线完整保留半截 `content`/`thinking`/`tool_calls`，提供「继续生成 / 重新生成」。
  3. `streamChat` 解析非 2xx 与 SSE `error` 帧的 `error_code`/`http_status`/`retry_after_sec`/`provider_id`/`trace_id`/`raw_detail`；新建 `StreamRecoveryBanner.tsx`（长详情一律进 `ToneDialog` 带一键复制完整诊断，绝不内联撑高；`rate_limited` 显 `tabular-nums` 倒计时 + 切健康备用模型/立即重试；`auth_failed`/`quota_exhausted`/`model_not_found` 直达对应 `providerId` 设置或切备用模型；窄屏 `flex-wrap`/`basis-full`）。
- **验收标准**：
  - [ ] 断线重连条防瞬时抖动、恢复自动消失；半截正文完整保留且复制零报错污染；
  - [ ] 单测覆盖 429（带 `Retry-After`）、401、配额耗尽、无模型四类错误码文案与恢复路由。

### ZC-30：`SettingsView` 三层作用域隔离（「当前实例（含非 OrgAdmin 只读态）」/「本机 Edge（透出策略锁）」/「应用偏好」）防多实例串台
- **现状毛刺**：`SettingsView.tsx` 混排实例 PG17 设置与本机 Edge 设置，切换便携库与企业服易串台误提交；普通企业成员点 Provider 增删改撞 403；`ServerProfile` 的 `allowLocalCli`/`allowLocalLlm`/`allowComputeNode` 策略锁未透出。
- **ZCode 对标依据**：FDBase 多实例（便携 PG17 × 企业 `fdbased` × 本机 Edge）独有反超架构；规避 `ZCode: ExternalAgentImportDialog.tsx` 跨 host 写错坑。
- **改造要点**：
  1. 重构 `SettingsView.tsx` 导航为正交三层：**当前实例**（动态带实例名，`providers`/`plugins`/`servers`）、**本机 Edge**（跨实例 `0600`，`harness`/`trust`/`compute`/`diagnostics`）、**应用偏好**（`appearance`/`audio`）。
  2. 新建共享 `InstanceScopeHeader.tsx` 挂载于 `ProvidersSettingsPane.tsx` 与 `McpSettingsPane.tsx` 顶部（便携 PG17/企业服 origin + `管理员可写`/`成员只读` + 快捷切服），监听 `activeServerId()` 切换即刻作废未保存草稿并重拉数据防串台。
  3. 非 `owner`/`admin` 自动切只读态（保留浏览与测速、隐藏写 CTA 零 403 并引导个人引擎）；`allowLocalCli/Llm/ComputeNode: false` 时在 `HarnessSettingsPane.tsx`/`ComputeSettingsPane.tsx` 顶部显式呈策略锁说明，绝不静默灰按钮。
- **验收标准**：
  - [ ] 三层导航清晰分离；切 `activeServerId` 自动刷新且未保存草稿清零不跨服提交；
  - [ ] 模拟 `role: "member"` 零写按钮、零 403，企业策略锁清晰可见。

---

## 三、Wave 2 & Wave 3 — P1 质感跃升与配置闭环（`ZC-14`–`ZC-24`、`ZC-31`–`ZC-32`）

### ZC-14：全卡片 Live-Only 防重播护栏、清零 `text-[11px]` 与残余硬编码中文回归
- **现状毛刺**：`<List inverted>` 回收重建时消息/审批/工具卡重播淡入；`views/agent/`（21 处）与 `views/bots/`（15 处）泛滥 `text-[11px]`；实测 `BotsStreamPane`/`ChatStreamPane`/`ZCodeComposer`/`zcodeChatModel`/`Bots*` 残留硬编码中文。
- **ZCode 对标依据**：`ZCode: docs/streaming-markdown-reveal.md`、`ZCode: DESIGN.md`。
- **改造要点**：
  1. `motionPresets.ts` `createMessageEnterMotion(enabled)` 增布尔门控，双端维护会话级 `seenMessageIds` 覆盖消息、`HitlApprovalCard`、`AskUserQuestionCard` 与 `ToolGroupBlock` 完成态，快速滚轮期（`scrollEventThrottle={32}` 检得 `isUserScrolling`）跳过非关键入场动画。
  2. 生产代码 `views/agent/` 与 `views/bots/` 所有 `text-[11px]` 统一回归可缩放 `text-xs`（防回退校验）。
  3. 清零 `views/agent/`、`views/bots/`、`shell/` 残余硬编码中文（`BotsStreamPane`/`ChatStreamPane`/`ZCodeComposer`/`zcodeChatModel`/`Bots*`），收口至 `locales/{zh-CN,en}.ts`。
- **验收标准**：
  - [ ] 100 条长对话上下快滚重播入场次数为 `0`；`views/agent` 与 `views/bots` 生产 `text-[(9|10|11)px]` 归零；
  - [ ] 英文模式核心视图渲染零 CJK 字符泄漏；切换 `uiFontSize: 16` 时辅助元信息同步缩放无截断。

### ZC-15：`ModelSelectorPopover` 方向感知原生 `<Popover>`、键盘/IME/焦点归还、Effort 滑杆、偏好持久化与「管理模型」入口
- **现状毛刺**：`ZCodeComposer` 用 `<If>` 渲染模型与 `@` 浮层致对话区猛跳 `~300px`；搜索框干扰中文拼音、缺键盘流与 `⌘M`/`Ctrl+T`、叠 `bg-tint-field border`；偏好未持久化且切回 `space:default` 丢失 Effort、`runStart` 漏传 `reasoningEffort`；关面板不归还焦点选区。
- **ZCode 对标依据**：`ZCode: packages/ui/src/{ModelConfigSelect,chat-input-toolbar/ComposerModelMenu}.tsx`、`ZCode: packages/ui/src/lib/composerRecent.ts`。
- **改造要点**：
  1. 迁移至原生 `<Popover placement="top">` + `ZC-31` `directionalPopupClasses`/`onPosition` 翻转同步（0px 跳动、外部点击关闭），去搜索框描边。
  2. 拆分 `rawQuery`/`filterQuery` 护中文 IME，补 `↑/↓/Enter`、`⌘M`/`Ctrl+T`、Effort 步进条、收藏 Pin、`usageLimits` 提示与底部「管理模型供应商」直达 `providers`，关闭精确归还 `ZCodeComposer` 焦点与原选区。
  3. 修复 `selectEngine("space:default")` 回落默认模型、`runStart` 透传 `reasoningEffort`，按 Space 持久化并叶子自愈。
- **验收标准**：
  - [ ] 开关浮层消息区位移 `0px`、贴边翻转同步方向；中文搜索零吞字，`⌘M`→`↓`→`Enter` 精确归还光标；
  - [ ] 重启恢复模型/Effort，空态直达供应商设置。

### ZC-16：`/` Slash 与 `、` 别名接线、上下文用量环形浮层、手动 `/compact` 与系统时间线分割线
- **现状毛刺**：`SlashCommandPopover` 与 `chatWorkspaceRefs.ts` 命令表双端零接线；缺句首 `、` 归一 `/` 与 Skills 分组；上下文用量缺环形浮层且 `BotsStreamPane` 漏传 `contextUsedTokens`；缺手动 `/compact` 与里程碑分割线。
- **ZCode 对标依据**：`ZCode: packages/ui/src/SlashCommandPlugin.tsx`、`ZCode: packages/ui/src/chat-input-toolbar/contextUsage.tsx`。
- **改造要点**：
  1. 双端接线 8 条 Slash 命令与 Space Skills 分组（方向感知 `<Popover placement="top">`），句首非 composing `、` 归一 `/`、跨组最佳高亮与 `Tab` 补全。
  2. 新建 `ContextUsagePopover.tsx`（圆环进度、75%/90% 告警、`>=78%` 缓存命中率、一键 `/compact`），并补齐 Bots `contextUsedTokens`。
  3. 扩展消息 `marker` 新建 `TimelineMarkerDivider.tsx` 统一承载压缩、切模型与 Worktree 创建里程碑。
- **验收标准**：
  - [ ] 空框 `/` 或 `、` 唤起面板且正文路径不误触；双端实时显用量环并可一键触发 `/compact`；
  - [ ] 切模型仅在真正发送新回合时落地 1 条 `model_change` 分割线。

### ZC-17：原生 `ResizablePanelGroup`（磁吸折叠 + 开关 180ms/拖拽 0ms）、`measureScrollPosition` 现场复原、Zen 拖拽条、窄窗退让与活跃 Run 退出守卫
- **现状毛刺**：三视图栏宽写死且无拖拽磁吸折叠；切 Tab 误调全局 `animateAgentLayout`；切 Space/重启丢上次会话、面板宽与滚动位；Zen 卸载 `TitleBarChrome` 失拖拽条；`minSize 960×620` 过大；`quitRequest` 不检查运行中 Agent Run。
- **ZCode 对标依据**：`ZCode: docs/performance/sidebar-toggle-rendering.md`、`ZCode: packages/ui/src/app-shell/WorkspaceShellLayout.tsx`、`ZCode: packages/ui/src/v4/usePaneSessionPersistence.ts`。
- **改造要点**：
  1. 三视图启用 `<ResizablePanelGroup>`（主栏 `>=360px`、双击复位、拖窄超临界区磁吸折叠并记 `lastExpandedWidth`）；隔离**拖拽 0ms** vs **显式开关 `180ms`**（受 `reduceMotion()` 门控），开关 `ContextDock` 内层锁 `min-w-[360px]` 防折行，删切 Tab 多余 `animateAgentLayout` 改原生 `<Tabs indicatorClass>`。
  2. 按 `space:<spaceId>` 持久化 `lastConversationId`/`lastBotThreadId`/`inspectorOpen`/`inspectorTab`/分栏宽，双端接入原生 `ListRef.measureScrollPosition()` 缓存最近 20 会话 `{ index, offset, atBottom }` 无损复原滚动位。
  3. Zen 保 `h-7`（28px）透明 `<TitleBar>` + Hover 退出；`minSize` 降至 `760×560` + 非破坏性窄屏退让（`<960px` rail、`<820px` 收侧栏）；接入 `onFocusChange`/`onModeChange` 焦点未读状态机（永不自清 `needs-you`）；`quitRequest` 检查 `activeRecording() || activeRunCount() > 0` 弹 `ToneDialog` 守卫。
- **验收标准**：
  - [ ] 拖拽 60fps 零滞后、显式开关 `180ms` 无折行抖动、磁吸折叠记展开宽；切 Space/重启精准复原会话与滚动位；
  - [ ] 活跃 Run 误按 `⌘Q` 必拦截询问；失焦补未读且 `needs-you` 永不自清。

### ZC-18：消息操作栏升级（Hover 降噪/固定宽复制/编辑重发/重生成）与 Turn 级文件变更摘要及 Checkpoint 安全回滚
- **现状毛刺**：`MessageActionBar` 常驻占空缺时间戳且复制抖宽；缺编辑重发与重生成；Agent 单轮改多文件后缺汇总锚点与冲突预检回滚。
- **ZCode 对标依据**：`ZCode: packages/ui/src/v4/{ConversationRowView,ConversationFileSummaryPanel,ConversationFileRewindDialog}.tsx`、`ZCode: packages/ui/src/composer-edit-mode/CONTRACT.md`。
- **改造要点**：
  1. `MessageActionBar` 改 Hover/Focus 显现，补 `tabular-nums` `HH:mm` 与统一固定宽 `<ToneCopyButton />`（整轮复制、`Copy→Check` `140ms` 0px 跳宽）。
  2. 支持用户消息进 Composer 独立编辑态（保原草稿、`Esc` 还原）与助手末条重生成，`routes/chat.rs` 补历史截断/重生成接口。
  3. 本地 Harness 记录每轮前置快照，新建 `TurnFileSummaryCard.tsx`（折叠 `+A -D`）与哈希冲突预检弹窗。
- **验收标准**：
  - [ ] 点击复制按钮宽度变化 `0px`；编辑重发不丢原草稿、重生成干净中断旧流；
  - [ ] 外部手改文件在回滚预检中被标为冲突，绝不静默覆盖。

### ZC-19：右侧检视器升级：`DiffInspectorPane` Stage/Revert 闭环与动态 `ContextDock`（`path:line` 预览定位高亮 + 后台尾读）
- **现状毛刺**：`DiffInspectorPane` 仅只读，`git_ops.rs` 缺 Stage/Discard/Commit；右侧写死 3 静态 Tab，消息内 `path:line`/`#L30-L35` 无响应，`AssetPreviewPane` 无行号高亮；后台尾读失焦仍轮询。
- **ZCode 对标依据**：`ZCode: packages/ui/src/lib/{markdownFileLink,codeViewer}.ts`、`ZCode: packages/ui/src/{GitPane,PreviewPane}.tsx`、`ZCode: docs/background-bash-output-details.md`。
- **改造要点**：
  1. `git_ops.rs` 补 `gitStage`/`gitUnstage`/`gitDiscard`/`gitCommit`（防 `../` 穿越），`DiffInspectorPane` 增来源切换、单文件/全量操作（Discard 走 `ToneDialog`）与大 Diff 保护。
  2. 升级为「3 固定 + 动态可关闭 Tab」；新建纯函数 `chatFileLinks.ts` 解析 `:line`/`:line:col`/`:start-end`/`#Lstart-Lend`（阻断 `../` 越界），点击在 `ContextDock` 打开 `AssetPreviewPane`（行号 + `focusRequestId` 滚中 + `1.8s` 轻高亮，重复点击仍重滚，有未提交 Diff 可一键切 `DiffInspectorPane` `revealLine`）。
  3. 新建 `BackgroundTaskOutputPane.tsx` 实现 8 KiB 只读尾读 + 上滚冻结 + 切走或 `!windowActive()` 立即停轮询。
- **验收标准**：
  - [ ] Git 临时仓与 `../` 拒绝单测全绿；`path:line`/`#L30-L35` 直达右侧高亮且重复点击仍定位、左侧对话流滚动位不动；
  - [ ] 后台尾读隐藏/失焦后轮询为 `0`。

### ZC-20：单模型稀疏能力覆写（Overlay）与 Provider 自定义 Headers / `extra_body` 安全注入
- **现状毛刺**：`gateway/catalog.rs` 静态规则不可覆写，缺自定义 Headers/`extra_body`；Anthropic `thinking.budget_tokens` 写死。
- **ZCode 对标依据**：`ZCode: packages/provider/src/config/manual-model-config.ts`、`ZCode: packages/ui/src/settings/model-provider-section/{ProviderModelMetadataDialog,ModelEditorAdvanced}.tsx`。
- **改造要点**：
  1. 迁移 `0031_gateway_provider_extensions.sql` 扩列 `extra_headers_json`/`model_configs_json`/`sort_order`；`build_model_catalog()` 落地静态基线 + 稀疏 Overlay + 一键恢复默认。
  2. `gateway/client.rs` 注入自定义 Headers 严禁覆写 `host`/`authorization`/`x-api-key`/`x-goog-api-key`，`extra_body` 递归 Merge Patch 并保护 `stream`/`model`/`messages`。
  3. 新建 `ModelOverrideDialog.tsx` 并挂载于 `ProvidersSettingsPane.tsx`（基础 3 项 + 高阶折叠区收纳多模态/Effort/受限 JSON `extra_body`，校验失败自动展开聚焦）。
- **验收标准**：
  - [ ] `catalog.rs`/`client.rs` 单测验证稀疏覆写、禁用隐藏但设置可见、安全头拦截与受控 Merge Patch；
  - [ ] NSH 单测覆盖覆写高亮、恢复默认与非法 JSON 自动展开报错。

### ZC-21：Server Gateway 流前瞬态/业务码重试引擎（`Retry-After` 正向抖动 + SSE 错误帧识别）
- **现状毛刺**：`gateway/client.rs` 遇 429/502/503/529 直接失败，零重试、无 `Retry-After` 与首帧前 SSE 错误帧识别。
- **ZCode 对标依据**：`ZCode: docs/bigmodel-business-error-retry.md`。
- **改造要点**：
  1. 新建 `gateway/retry.rs` 区分可重试瞬态码（`408/429/500/502/503/504/529`/断连/瞬态限频）与终止码（`400–404`/`insufficient_quota`）。
  2. 优先解析 `retry-after-ms`/`retry-after`（上限 60s，尊重 `x-should-retry: false|0`）叠加正向抖动 `[0, min(20%, 5s)]`，受 `CancellationToken` 立即打断。
  3. 严守首帧 delta/tool_call 发出后绝不重放，识别首帧前 HTTP 200 SSE error frame；用量账本记 `error_code` 与 `attempts`。
- **验收标准**：
  - [ ] Mock TCP 集成测试全绿：429 `Retry-After` 重试成功、配额 429 零重试；
  - [ ] 首帧后断连绝不重放、取消令牌 50ms 内中断退避。

### ZC-22：按角色与 Bot 岗位分派模型、Bot 真实 PG17 MCP/`MemoryHub` 绑定与统一用量/Fallback/Diagnostics 控制面
- **现状毛刺**：`SystemSettingsView` 缺模型分工；后端 `BotSummary.model` 与 `bot_executor` 已支持按 Bot 选模型与 `core.memory`/MCP 绑定，但 `BotsDialogs`/`BotsDrawer` 未暴露 `model` 且能力矩阵写死；`GET /api/v1/usage` 缺按日/按 Provider 聚合；Edge Fallback/Diagnostics UI 仅只读。
- **ZCode 对标依据**：`ZCode: packages/ui/src/settings/UsageStatsSection.tsx`、`ZCode: packages/provider/src/effective-model-selection.ts`。
- **改造要点**：
  1. `system_settings` JSONB 增 `model_roles`（`default_chat`/`fast_auxiliary`/`compaction`/`subagent`）及回退解析；扩展 `GET /api/v1/usage` 返回 `by_day`/`by_provider`。
  2. `BotsDrawer`/`BotsDialogs` 暴露 Bot 专属 `model` 选择（默认跟随全局角色策略，写回 `UpdateBotRequest.model`），能力矩阵动态挂载 Space 真实 PG17 MCP Server（健康灯+工具数+HITL 开关）并置顶「Space `MemoryHub` 只读记忆召回」直连 `core.memory`。
  3. `fdbase-nshm` 补 `fallbackClearHealth`、`diagnosticsPreferencesPatch`（气隙 `offline_mode`）、脱敏崩溃提交/忽略与 `install_id` 重置；在 `ProvidersSettingsPane.tsx` 挂载新建 `FallbackChainSubpane.tsx` 与 `ProviderUsageSubpane.tsx`，补全 `AppearanceAndDiagnosticsPane` 控制项。
- **验收标准**：
  - [ ] 角色/Bot 指向被删模型优雅回退、`bot_executor` 真实使用 Bot 绑定 `model`；`offline_mode` 零出站；
  - [ ] Fallback 可重排清冷却，缺失配额隐藏不画空卡。

### ZC-23：本地 Harness 管理诊断（SemVer 下限/BYOK 区分/修复命令/自有记忆风险卡片/自定义 ACP）与代理/CA 安全注入
- **现状毛刺**：`harnessUpsertAgent`/`Remove` 前端零调用；`discovery.rs` 缺 CLI SemVer 下限与修复命令，未区分未装/过旧/Claude BYOK 缺 `ANTHROPIC_API_KEY`；未可视化 `own_memory.rs` 隔离级别与 `shared_risk`；缺受信任代理/CA 入口。
- **ZCode 对标依据**：`ZCode: packages/services/src/runtime-tools/{runtimeToolResolver,agentProxyEnv}.ts`。
- **改造要点**：
  1. 扩展 `discovery.rs`：`LocalCliAgentSpec` 增 `min_supported_version`/`install_cmd`/`upgrade_cmd`/`byok_env_hint`，`parse_loose_semver` 输出 `health_status`（`ready|outdated|auth_missing|not_installed`）、`diagnostic_summary`（Claude `byok_only_compliance` 明确提示需配 `ANTHROPIC_API_KEY` 不复用 OAuth）与可复制 `remediation_command`（**禁静默执行安装**）。
  2. 新建 `HarnessSettingsPane.tsx`：展示引擎健康/版本/一键复制修复命令/清缓存重探测（3s 回显）、自定义 ACP CRUD（`acp-registry.json` `0600`）、消费 `describe_harness_own_memory` 渲染记忆模式选择器（`FdbaseManaged`/`HarnessOwn`/`BothWarned`）与 `shared_risk: true` 不改 `$HOME`/双源冲突风险提示。
  3. 落地 `<data_dir>/network-proxy.json`（`0600`），仅由 `edge-core` 内部向 `tls.rs` 与子进程注入（外部 `runStart.env` 传代理仍 100% 拦截）；`ServersSettingsPane` 增折叠代理/CA 卡片。
- **验收标准**：
  - [ ] `cargo test -p edge-core discovery::` 覆盖 SemVer 提取、`outdated`、Claude BYOK 区分与清缓存重测；
  - [ ] UI 零隐式安装、`shared_risk` 警示可见、外部 `HTTP_PROXY` 仍被拒而受信任代理生效。

### ZC-24：Worktree 生命周期加固（`carryChanges` / `.worktreeinclude` / 删除闸门 / 孤儿清理与磁盘统计）
- **现状毛刺**：`edge-core/src/worktree.rs` 缺带入未提交改动、`.worktreeinclude` 拷贝、删除前活跃 Run/PTY 占用检查、孤儿分类与磁盘统计。
- **ZCode 对标依据**：`ZCode: packages/services/src/git/managed-worktree/CONTRACT.md`、`ZCode: packages/ui/src/managed-worktrees/WorktreesSettingsSection.tsx`。
- **改造要点**：
  1. 在 `worktree.rs` 实现 `carry_changes` 与 `.worktreeinclude` 规则拷贝（拦截 `..` 路径穿越与敏感目录黑名单）。
  2. 实现 `WorktreeRemovalGate`：删除前校验是否存在活跃 `active_runs` 或 `PtyManager` 占用，返回结构化占用详情。
  3. 补齐 `ok`/`prunable`/`orphan_leftover` 扫描与 `disk_bytes` 统计，在 `WorktreeAndLimitsPane` 展示占用与一键清理孤儿。
- **验收标准**：
  - [ ] `cargo test -p edge-core worktree::` 覆盖 `carry_changes`、活跃 PTY 拦截、路径穿越拦截与孤儿清理全绿；
  - [ ] UI 展示磁盘占用统计，支持带入未提交改动勾选与一键清理孤儿目录。

### ZC-31：NSH 原生 GPUI 动效底座（`animateLayout` `reduceMotion` 守卫、`ToneDialog` 零闪屏、方向感知 `<Popover>`、30Hz 循环、失焦停表、`ToneButton` 去发灰与 `Scrollbar.setTheme`）
- **现状毛刺**：`ui/motion.ts` `animateLayout()` 漏检 `reduceMotion()`；`ToneDialog` 漏 `initial` 致 120Hz 首帧闪屏；`UserAccountPopover` 方向写反、`TableFieldWidgets`/`WidgetCardShell` 漏传入退场类；`ToneButton` `busy` 用 `opacity-70` 发灰；`Scrollbar.setTheme` 与 `frameRate: 30` 全仓 0 调用；失焦 Toast 超时消失。
- **ZCode 对标依据**：`ZCode: packages/ui/src/components/ui/{popover,tooltip}.tsx`、`ZCode: docs/performance/hidden-document-motion-pause.md`（禁全局 `animation: none`）。
- **改造要点**：
  1. `motion.ts` 为 `animateLayout()` 补 `if (reduceMotion()) return;` 守卫，导出 `resolveMotionStyle`、`directionalPopupClasses(placement)`（四向 `±4px + scale-[0.98]`, `150ms [0.22,1,0.36,1]`）与 `frameRate: 30` 循环原语（`createRestrainedSpinMotion`/`createRestrainedBreathMotion`）。
  2. 修复 `ToneDialog` `initial: { opacity: 0, scale: 0.97, translateY: 6 }` + `120ms` 退场微缩；为 `ToneToastHost` 传 `ToastMotion(180/150)` 并收紧 `store.ts` tick 至 `100ms`（`!windowActive()` 暂停倒计时防漏 Undo）；`ToneButton` 移除 `opacity-70` 改锁宽 30Hz Spinner；新建固定宽 `<ToneCopyButton />`（`ToneCopyButton.tsx`，`Copy→Check` `140ms` 零跳宽）；修 `UserAccountPopover`/`TableFieldWidgets`/`WidgetCardShell`/`ToneTooltip`/`ToneSwitch` 方向位移与 `reduceMotion` 归零。
  3. `main.tsx` 接入 `Scrollbar.setTheme({ mode: "scrolling", minThumbLength: 48, motion: { idle: 900, enter: 120, exit: 220 } })` 与 `windowActive` 焦点状态源（组件级按需停表，严禁全局 `animation: none`）。
- **验收标准**：
  - [ ] `reduceMotion()===true` 时 `animateLayout` 0 次调 `LayoutAnimation` 且循环动效 0 启动；`ToneDialog` 第 0 帧 `opacity: 0`；
  - [ ] `ToneButton` busy 与 `ToneCopyButton` 宽度变化 `0px`、零 `opacity-70`；失焦 Toast 不超时消失。

### ZC-32：`harness.inspectEffectiveRuntime` 运行前/中「生效环境摘要」、三级热生效契约与 Bot 值班触发器上线预检
- **现状毛刺**：本地 Harness 运行前的真实 Env、被 `FORBIDDEN_HARNESS_ENV_KEYS` 拦截的键、MCP/记忆与沙箱边界处于黑盒；改代理/Env 后不知长驻子进程需重连；无 Provider 时 Bot 定时触发器静默退回占位回复。
- **ZCode 对标依据**：`ZCode: packages/session-control/src/CONTRACT.md`、`ZCode: packages/services/src/runtime-tools/agentProxyEnv.ts`。
- **改造要点**：
  1. `edge-core/src/ipc.rs` + `fdbase-nshm/src/lib.rs` 新增复用真实启动规划函数的 `harness.inspectEffectiveRuntime(req)` 返回 `EffectiveRuntimeSnapshot`（引擎/路由、脱敏 `appliedEnv` + 显式 `blockedEnv`、MCP/Skills/`MemoryHub`/`OwnMemoryMode`、权限/OS 沙箱/可写白名单），`runStart` 同步发冻结快照事件；对话顶栏/Composer 胶囊点开右侧 `ContextDock` 新建 `EffectiveRuntimePane.tsx` 展示。
  2. 新建 `apps/NSH/src/lib/configEffectScope.ts` 定义三级热生效契约（`immediate`/`next_turn`/`reconnect_required`）；`edge-core` 改需重连类配置广播 `runtime_config_changed(configEpoch)`，仅旧 epoch 活跃本地会话顶栏呈「配置已更新 · 平滑重连」条（经 `externalSessionId` 续接）。
  3. `BotsTriggersSection.tsx` 开启/新建触发器前执行预检（启用 Provider、Bot 绑定模型有效性、绑定 MCP 熔断态），不就绪展示克制告警条直达设置页。
- **验收标准**：
  - [ ] `cargo test -p edge-core` 验证 `inspectEffectiveRuntime` 与真实 spawn Env 键集 100% 一致、敏感键全打码、`LD_PRELOAD`/`HTTP_PROXY` 显于 `blockedEnv`；
  - [ ] 改代理仅旧 epoch 会话显重连条；无 Provider 时值班面板精准告警直达修复。

---

## 四、Wave 4 — P2 进阶打磨与生态完善（`ZC-25`–`ZC-28`、`ZC-33`）

### ZC-25：Tone UI 同心圆角/滚边、消息队列操控、Send↔Stop 切换、工具栏窄屏折叠与 `en/16px/760px` 防爆版回归
- **现状毛刺**：`Tone*.tsx` 散落任意像素圆角且列表硬裁切；队列无调序/插队/编辑/暂停；`Send↔Stop` 硬切且审批按钮写死 `min-w-[84px]`、胶囊 `max-w-[140px]` 在 `en / 16px / 760px` 下易溢出。
- **ZCode 对标依据**：`ZCode: DESIGN.md`、`ZCode: packages/ui/src/v4/ConversationQueuePanel.tsx`、`ZCode: packages/ui/src/prompt-editor/useComposerToolbarFit.ts`。
- **改造要点**：
  1. 统一 `Tone*.tsx` 圆角至语义阶梯，新建 `ToneScrollFade.tsx` 用 `pointerEvents="none"` + `linear-gradient` 实现 GPUI 滚边（禁 `maskImage`）；`ZCodeComposer` 28×28 圆槽内增 `Send↔Stop` `120ms` 形态切换。
  2. 新建 `ComposerQueuePanel.tsx`（上下调序/插队/就地编辑/停止报错自动暂停与 `ToneDialog` 清空或保留确认）。
  3. 补齐工具栏 3 级窄屏断点折叠（`<620`/`<520`/`<440px`），取消过窄 `min-w` 改自适应内边距 + `shrink-0` + 操作组 `flex-wrap justify-end`。
- **验收标准**：
  - [ ] `Tone*.tsx` 零任意像素圆角；队列全操控与暂停保护全绿；
  - [ ] `{ locale: "en", uiFontSize: 16, width: 760 }` 回归矩阵验证 `ZCodeComposer`/`HitlApprovalCard`/`ThreadSidebarPane` 零溢出零裁剪。

### ZC-26：Subagent 单行摘要与只读下钻、`AskUserQuestion` 5 分钟自动继续、问题目录侧轨与 Bots `tool_trace` 收口
- **现状毛刺**：子代理工具易污染父流；澄清问答无人值守挂起；长对话缺目录跳转；`BotsStreamPane` 历史 `tool_trace` 仍走旧 `ToolTraceCollapsible`。
- **ZCode 对标依据**：`ZCode: docs/{agent-tool-call-renderer,ask-user-question-auto-resolution}.md`、`ZCode: packages/ui/src/v4/ConversationTurnNavigator.tsx`。
- **改造要点**：
  1. `zcodeChatModel.ts` 实现 `parentToolCallId` 精确配对与 `subagent_type` 三态解析，在 `ToolStepRenderers.tsx` 新增 `SubagentSummaryRow` 并挂载右侧只读 `SubagentInspectorPane.tsx`。
  2. 为 `AskUserQuestionCard.tsx` 补齐 5 分钟自动继续（`0..60s` 静默 → `60..300s` 胶囊 → 末分钟秒数 → 首次有效交互 `snoozed`，审批与计划永不参与）。
  3. 新增宽屏 `TurnNavigatorRail.tsx`；`MessageRichBlocks` 历史 `tool_trace` 统一委托 `ToolGroupBlock`（用 `<Collapsible reveal>`）废弃旧 `ToolTraceCollapsible`。
- **验收标准**：
  - [ ] 子代理工具不泄漏父流；fake clock 单测覆盖自动继续全阶段与首次交互暂停；
  - [ ] 全仓消除 `ToolTraceCollapsible` 分叉，宽屏 `>=3` 轮显目录轨并平滑跳转。

### ZC-27：启动阶段可视化/异步报错修复、首用 Checklist、代际安全冷启动深链与设置页全局模糊搜索
- **现状毛刺**：`ServerOnboardingView` `booting` 仅静态文本且 `errorMsg` 不响应异步 `bootError`；冷启动深链易丢失或抢焦点；设置页缺模糊搜索与会话诊断抽屉。
- **ZCode 对标依据**：`ZCode: packages/desktop/src/app-control-navigation/CONTRACT.md`、`ZCode: packages/ui/src/settings-search/CONTRACT.md`。
- **改造要点**：
  1. `ServerOnboardingView` 展示 `localServerStatus().phase` 并用 `effect` 同步 `bootError`；`HomeView` 对新用户渲染可跳过 3 步轻 Checklist。
  2. `store.ts` 落地 `navigationGeneration` 与 15s `pendingDeepLink` 队列，冷启动就绪前手动切页自动作废旧深链。
  3. `SettingsView` 顶增 `⌘/` 模糊搜索与新建 `settingsSearchIndex.ts`（命中高亮 2s）；Inspector 挂载新建 `SessionDiagnosticsPane.tsx`（逐轮 Token/缓存命中率/延迟）。
- **验收标准**：
  - [ ] OIDC 异步失败实时刷新；冷启动深链精准跳转且期间手动切页自动作废；
  - [ ] 中英文搜「代理」「气隙」「MCP」精准跳转并高亮目标项 2 秒。

### ZC-28：ZeroClaw 直写后台 Shell + `agent-shim` 保活、Dry-Run 导入/零密钥跨实例模板与 Web 设置页对齐
- **现状毛刺**：`sandbox_shell.rs` 内存收集 64 KiB 易 OOM；`agent_shim.rs` 未挂 `handle_start_local_run`；缺本机 Ollama/环境发现与跨实例模板；Web 设置页缺预设/URL 预览/拉取模型。
- **ZCode 对标依据**：`ZCode: docs/bash-background-parity.md`、`ZCode: packages/ui/src/settings/ExternalAgentImportDialog.tsx`。
- **改造要点**：
  1. 升级 `sandbox_shell.rs` 直写 `0600`+`O_NOFOLLOW` 文件流、前台超时转后台及 5 GiB watchdog；`ipc.rs` 开放 `keepaliveViaShim` 挂载 `agent_shim.rs`。
  2. `discovery.rs` 增显式触发 Ollama/LM Studio/脱敏环境扫描导入，复用 `ZC-13` **Dry-Run 冲突预览与三态合并**（`跳过/合并/覆盖`）；`ProvidersSettingsPane.tsx` 增「导出/导入零密钥脱敏模板（`fdbase-config-template.v1.json`，密钥置 `{"$secret_required":true}` 永不解密 Vault）」与多可写实例「10 秒跨实例复制」。
  3. 同步对齐 `apps/web/src/views/{SettingsView,SetupView}.tsx` 并为 `ToneInput` 补 `revealToggle`。
- **验收标准**：
  - [ ] 64 MiB 输出零 RSS 膨胀、`agent-shim` 无损重放；导出模板零真实密钥/UUID 且零调 `get_secret_plaintext`；
  - [ ] 冲突导入默认 `skip`，`merge` 保既有 Overlay；Web `vitest` 覆盖预设/URL 预览/拉取与 5 协议。

### ZC-33：原生 OS 通知 `requestId` 去重/Dock 进度/托盘直达审批，以及长对话页内 `⌘F`（`TextView.searchMatches`）与侧栏 `⌘/⇧` 多选批量管理
- **现状毛刺**：全仓 0 调用 NSH `Notifications`/`setBadge`/`requestAttention`/`Window.progress`，失焦待审批无系统提醒且托盘静态；对话流不支持 `⌘F` 页内检索（闲置原生 `TextView.searchMatches`）；侧栏清理多条会话只能逐条删。
- **ZCode 对标依据**：`ZCode: packages/desktop/src/main/{desktopNotifications,unreadBadge}.ts`、`ZCode: packages/ui/src/v4/{conversationFindIndex,useConversationTimelineFind}.ts`。
- **改造要点**：
  1. 新建 `apps/NSH/src/lib/desktopNotifications.ts` 接入 NSH `Notifications`（失焦/最小化发送，审批按 `requestId`、完成/失败按 `conversationId` 3000ms 去重，双语文案，`on("press")` 按 `restore()→focus()→代际安全深链` 精准跳卡并 `1.5s` 高亮）；同步 `setBadge`、待审批 `requestAttention`、后台 Harness `Window.progress` 与 `Tray.set` 动态前 3 条待审批直达。
  2. 新建 `conversationFind.ts`（历史/尾轮分区缓存 + `(messageId, matchIdx)` 防漂移重锚）与 `ConversationFindBar.tsx`（IME 保护、`tabular-nums` 计数、`Esc` 进仲裁栈），双端 `⌘F` 透传 `<TextView searchMatches/currentSearchMatch>` + `listRef.scrollToIndex` + `revealRange` 居中高亮。
  3. `ThreadSidebarPane` 支持 `⌘`-单选、`⇧`-区间连选与批量管理开关，底部浮单行批量栏（置顶/合并导出 Markdown/批量删除自动跳过 `runningConversationIds` + 单次 6s Undo，不可逆 `>=5` 走 `ToneDialog`）。
- **验收标准**：
  - [ ] 同任务连续两条审批按 `requestId` 不误去重，点通知唤窗并高亮目标卡；200 条消息流式追加 50 次 delta 历史索引缓存命中 100%；
  - [ ] `⌘/⇧` 多选、运行态免删保护与单次 Undo 单测全绿。

---

## 五、架构红线与取舍速查表

| 维度 | ZCode 做法（明确不照搬） | FDBase 必须坚守的架构红线与正确替代 |
| :--- | :--- | :--- |
| **GPUI 渲染边界** | CSS `mask-image`、DOM 逐字 `<span>` + `@starting-style`、手写虚拟测高、全局切后台 `animation: none` | NSH GPUI 禁 `maskImage`；坚持原生 `<List inverted>` + 自适应帧合批 + `<TextView streaming>` + `<Collapsible revealSpring>` + `30Hz` 节电与组件级失焦停表。 |
| **Tone UI 11 原则** | Highspeed 光晕粒子、无限 Shimmer、拟人眨眼/弹跳、3D 翻牌、透明毛玻璃、`*:focus { outline: none }`、`opacity-70` 发灰 | 坚守 90/9/1 实底纸面、动效 `<=250ms`、禁光晕/闪烁/发灰、保留 `focus-visible`、`tabular-nums`、Fill-OR-Border 与全链路 `reduceMotion()`。 |
| **桌面壳与多窗格** | Electron `DesktopTopOverlay`、任意二叉树多聊分屏、跨 host 混排配置 | 坚守 3 态 `Sidebar` + 原生 `<TitleBar>` + `ResizablePanelGroup`（拖拽 0ms/开关 180ms/磁吸）+ `ContextDock` + `SettingsView` 三层作用域隔离。 |
| **PG17 单真源 & Vault** | 本机 JSON 明文 `apiKey` 回传/迁移、SQLite 双库、远端 CDN 规则热更 | 坚守 **PG17 唯一真源**（含 `disabled_tools_json`/Usage）+ **AES-256-GCM MasterVault** 零明文（克隆服务端重封、模板零密钥），全量走 `netsec` SSRF 校验。 |
| **零厂商商业绑定** | 智谱/Z.ai OAuth 套餐、购买弹窗、私有 `/api/monitor/*` | 100% 厂商中立预设；用量基于自身 PG17 `llm_usage_ledger` + Edge 零侵入被动限流；绝不引入私有商业 OAuth 与静默包管理器安装。 |
| **纯 Rust 沙箱与插件** | Electron `utilityProcess`/Node 扩展宿主、前端完整 CEL 解释器 | 坚守纯 Rust `edge-core` + `fdbase-nshm` 零 IPC、`cap-std`/OS 沙箱、内置 `ZeroClaw` 置顶、Space `MemoryHub` 自动桥接、`inspectEffectiveRuntime` 单一真源。 |

---

## 六、推进波次、并行防撞矩阵与全局回归门禁

### 6.1 并行派发防撞分组（`owned_paths` 零冲突参考）

| 波次 | 可直接并发执行的路径无冲突赛道 | 共享热点文件（需顺次合并或 Worktree 隔离） |
| :--- | :--- | :--- |
| **Wave 1（P0）** | • 赛道 A：`ZC-01`（主题/阴影）<br>• 赛道 B：`ZC-03`（Markdown/代码块工具栏）<br>• 赛道 C：`ZC-09`（Gateway 协议/探针/克隆）<br>• 赛道 D：`ZC-30` → `ZC-10`（三层作用域→供应商页）<br>• 赛道 E：`ZC-13`（PG17 MCP 单工具裁剪 & Skills）<br>• 赛道 F：`ZC-08`（Shell/快捷键/`EscapeDismissStack`） | • `ZCodeComposer`/`ChatStreamPane`/`agentState`：`ZC-02` → `ZC-04` → `ZC-05` → `ZC-06` → `ZC-07` → `ZC-29`<br>• `edge-core/src/ipc.rs` & `zeroclaw_local/adapter.rs`：`ZC-11` → `ZC-12` |
| **Wave 2（P1 交互）** | • 赛道 A：`ZC-31`（NSH GPUI 动效底座，建议先合供其余消费）<br>• 赛道 B：`ZC-14`（全卡片 Live-Only/字号/双语清零）<br>• 赛道 C：`ZC-17`（原生分栏/磁吸/滚动位复原/退出守卫）<br>• 赛道 D：`ZC-19`（Diff 闭环 & `path:line` 预览/尾读） | • `ZCodeComposer`/`agentState`：`ZC-15`（方向感知 ModelPicker）→ `ZC-16`（Slash/用量）→ `ZC-18`（编辑重发/Checkpoint） |
| **Wave 3（P1 配置）** | • 赛道 A：`ZC-20`（单模型 Overlay & Headers）<br>• 赛道 B：`ZC-21`（Gateway 流前重试引擎）<br>• 赛道 C：`ZC-23`（Harness SemVer/BYOK/记忆隔离/代理）<br>• 赛道 D：`ZC-24`（Worktree 生命周期闸门） | • `ProvidersSettingsPane`/`fdbase-nshm`/`ipc.rs`：`ZC-20`/`ZC-22`/`ZC-23`/`ZC-24`/`ZC-32`（生效环境摘要/热生效契约/Bot 预检）按子面板解耦后在入口薄接线 |
| **Wave 4（P2 生态）** | • 赛道 A：`ZC-25`（圆角/滚边/队列/防爆版）<br>• 赛道 B：`ZC-26`（Subagent/5min 倒计时/目录轨）<br>• 赛道 C：`ZC-27`（启动/深链/设置搜索）<br>• 赛道 D：`ZC-28`（后台 Shell/`agent-shim`/跨实例模板/Web）<br>• 赛道 E：`ZC-33`（OS 通知/Dock/托盘 + `⌘F` + 侧栏多选） | • 五条赛道基本正交，仅 `ChatStreamPane`/`ThreadSidebarPane`/`main.tsx` 少量接线点需合码复核 |

### 6.2 合并前必绿门禁（每条任务闭环自检）

- [ ] `make lint-repo`（全仓 0 违规，含 `doc-budget`、`broken-md-link`、`nsh-no-emoji-in-ui`、`no-sqlite-dep`、`file-size-ratchet`）
- [ ] `cargo fmt --manifest-path server/Cargo.toml --all -- --check && cargo test --manifest-path server/Cargo.toml -p fdbase-core -p fdbase-ext -p fdbase-server`（Gateway/MCP/Chat/Bots 改动项）
- [ ] `cargo test --manifest-path apps/NSH/edge/Cargo.toml`（Edge/Harness/Worktree/Runtime Inspector 改动项）
- [ ] `make -C apps/NSH fast`（`nsh check && nsh test` 全绿，覆盖全部验收标准与 `{ en, 16px, 760px }` 回归）
- [ ] `make -C apps/NSH install-ui` 真机亮/暗双主题目视冒烟（校验对比度、零闪屏、零布局跳动、中文 IME 与不可逆确认弹窗）
- [ ] 完成后回写本清单总览矩阵状态为 `已完成（<commit>）` 并勾选对应验收标准
