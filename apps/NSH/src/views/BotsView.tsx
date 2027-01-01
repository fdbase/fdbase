/**
 * BotsView — ZCode-aligned AI Colleagues & Collaborative Rooms Workbench (`core.bots`):
 * - Native `<ResizablePanelGroup>` split-pane (0ms drag, magnetic snap-collapse <148px,
 *   180ms explicit toggle, per-space persisted width & last thread) (`ZC-17`)
 * - Scroll-aware `createDeltaCoalescer` (16ms at bottom / 80ms away-from-bottom) (`ZC-02`)
 * - Real `AbortController` `onStopSending` stopping generation within <200ms (`ZC-06`)
 * - Live-only entrance guard (`ZC-14`), context tokens + `/compact` (`ZC-16`), Space `@` refs (`ZC-07`),
 *   SSE reconnect & 429/Auth/Quota inline recovery (`ZC-29`), and PG17 Providers/MCP/MemoryHub (`ZC-22`/`ZC-32`)
 */
import { cleanup, computed, effect, type JSX, signal, View } from "nsh";
import {
  ResizablePanel,
  ResizablePanelGroup,
  type ResizeHandleContext,
} from "nsh/base";
import { apiClient } from "../lib/api";
import {
  activeRouteParams,
  activeSpaceId,
  botAttentionDots,
  clearApprovalNotification,
  clearBotAttentionDot,
  dataRefreshTick,
  navigate,
  newItemRequest,
  pushToast,
} from "../lib/store";
import type {
  ApprovalItem,
  BotPluginBinding,
  BotSummary,
  BotTeamTask,
  BotThreadMessage,
  BotThreadSummary,
  BotTriggerDto,
  BotTriggerRunDto,
  GatewayModelItem,
  McpServerSummary,
  ProviderSummary,
  ReasoningEffortLevel,
  SettingsSection,
  WorkspaceNode,
} from "../lib/types";
import { animateLayout } from "../ui";
import type { ComposerAttachment } from "./agent/composerAttachments";
import {
  cycleNextEffort,
  getSupportedEffortLevels,
  type QueuedMessageItem,
  resolveDefaultGatewayModel,
  syncEffortForModel,
} from "./agent/zcodeChatModel";
import {
  clearCompletedStreamsForThread,
  findDirectThreadForBot,
  type BotStreamingReply,
} from "./bots/botsData";
import { CreateBotDialog, CreateRoomDialog } from "./bots/BotsDialogs";
import { BotsDrawer, type BotsDrawerMode, type BotsDrawerTab } from "./bots/BotsDrawer";
import {
  BOTS_MAIN_MIN_WIDTH,
  BOTS_ROSTER_DEFAULT_WIDTH,
  BOTS_ROSTER_DRAG_MIN_WIDTH,
  BOTS_ROSTER_EXPLICIT_TRANSITION_MS,
  BOTS_ROSTER_MAX_WIDTH,
  type BotsStreamErrorState,
  createLiveMessageTracker,
  estimateBotThreadTokens,
  loadBotsLayout,
  resolveBotsRosterResize,
  saveBotsLayout,
} from "./bots/botsHelpers";
import { createBotsManagementActions } from "./bots/botsManagementActions";
import { BotsRosterPane } from "./bots/BotsRosterPane";
import { createBotsStreamController } from "./bots/botsStreamController";
import { BotsStreamPane } from "./bots/BotsStreamPane";
import {
  extractApprovalIdsFromContent,
  type FileLineLinkRef,
  type ToolTraceStep,
} from "./bots/MessageRichBlocks";

export function BotsView(): JSX.Element {
  const bots = signal<BotSummary[]>([]);
  const threads = signal<BotThreadSummary[]>([]);
  const messages = signal<BotThreadMessage[]>([]);
  const threadPreviews = signal<Record<string, string>>({});
  const teamTasks = signal<BotTeamTask[]>([]);
  const activeBindings = signal<BotPluginBinding[]>([]);
  const triggers = signal<BotTriggerDto[]>([]);
  const runsByTriggerId = signal<Record<string, BotTriggerRunDto[]>>({});
  const spaceApprovals = signal<ApprovalItem[]>([]);
  const spaceNodes = signal<WorkspaceNode[]>([]);
  const providers = signal<ProviderSummary[]>([]);
  const providersLoaded = signal(false);
  const mcpServers = signal<McpServerSummary[]>([]);

  const streamingByKey = signal<Record<string, BotStreamingReply>>({});
  const liveToolStepsByThread = signal<Record<string, ToolTraceStep[]>>({});

  const gatewayModels = signal<GatewayModelItem[]>([]);
  const selectedModelId = signal<string | null>(null);
  const recentModelIds = signal<string[]>([]);
  const reasoningEffort = signal<ReasoningEffortLevel>("medium");
  const queuedMessages = signal<QueuedMessageItem[]>([]);
  const queuePaused = signal(false);
  const attachments = signal<ComposerAttachment[]>([]);
  const contextCompacting = signal(false);

  const sseStatus = signal<"connected" | "reconnecting" | "offline">("connected");
  const sseAttempt = signal(0);
  const streamError = signal<BotsStreamErrorState | null>(null);
  const partialInterrupted = signal(false);

  const initialLayout = loadBotsLayout(activeSpaceId() || "default");
  const rosterWidth = signal<number>(initialLayout.rosterWidth);
  const lastExpandedRosterWidth = signal<number>(initialLayout.lastExpandedWidth);
  const rosterCollapsed = signal<boolean>(initialLayout.rosterCollapsed);
  let loadedLayoutSpaceId: string | null = activeSpaceId() || "default";

  const liveTracker = createLiveMessageTracker();

  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const messagesLoading = signal(false);
  const bindingsLoading = signal(false);
  const loadingRunsId = signal<string | null>(null);
  const runningTriggerId = signal<string | null>(null);
  const triggerSaving = signal(false);
  const sending = signal(false);

  const activeThreadId = signal<string | null>(null);
  const selectedBotId = signal<string | null>(null);
  const drawerMode = signal<BotsDrawerMode>(null);
  const createBotOpen = signal(false);
  const createRoomOpen = signal(false);
  const rosterSearch = signal("");

  let lastNewItemSeq = newItemRequest().seq;

  const persistCurrentLayout = (threadIdOverride?: string | null) => {
    const spaceId = activeSpaceId() || "default";
    saveBotsLayout(spaceId, {
      rosterWidth: rosterWidth(),
      lastExpandedWidth: lastExpandedRosterWidth(),
      rosterCollapsed: rosterCollapsed(),
      lastThreadId: threadIdOverride !== undefined ? threadIdOverride : activeThreadId(),
    });
  };

  const handleRosterDragResize = (reportedSize: number) => {
    const next = resolveBotsRosterResize(reportedSize, lastExpandedRosterWidth());
    rosterCollapsed.set(next.collapsed);
    rosterWidth.set(next.width);
    lastExpandedRosterWidth.set(next.lastExpandedWidth);
    persistCurrentLayout();
  };

  const handleToggleRosterCollapsed = (collapse: boolean) => {
    animateLayout(BOTS_ROSTER_EXPLICIT_TRANSITION_MS);
    rosterCollapsed.set(collapse);
    if (!collapse) {
      rosterWidth.set(lastExpandedRosterWidth() || BOTS_ROSTER_DEFAULT_WIDTH);
    }
    persistCurrentLayout();
  };

  const activeThread = computed<BotThreadSummary | null>(
    () => threads().find((th) => th.id === activeThreadId()) ?? null,
  );

  const selectedBot = computed<BotSummary | null>(() => {
    const id = selectedBotId();
    if (id) {
      const exact = bots().find((b) => b.id === id);
      if (exact) return exact;
    }
    const thread = activeThread();
    if (thread && thread.participant_bot_ids.length > 0) {
      const participant = bots().find((b) => b.id === thread.participant_bot_ids[0]);
      if (participant) return participant;
    }
    return bots()[0] ?? null;
  });

  const filteredThreads = computed<BotThreadSummary[]>(() => {
    const q = rosterSearch().trim().toLowerCase();
    if (!q) return threads();
    return threads().filter((th) => th.title.toLowerCase().includes(q));
  });

  const filteredBots = computed<BotSummary[]>(() => {
    const q = rosterSearch().trim().toLowerCase();
    if (!q) return bots();
    return bots().filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        b.slug.toLowerCase().includes(q) ||
        b.description.toLowerCase().includes(q),
    );
  });

  const participantBots = computed<BotSummary[]>(() => {
    const th = activeThread();
    if (!th) return [];
    const byId = new Map(bots().map((b) => [b.id, b]));
    return th.participant_bot_ids
      .map((id) => byId.get(id))
      .filter((b): b is BotSummary => Boolean(b));
  });

  const activeStreamingReplies = computed<BotStreamingReply[]>(() => {
    const tid = activeThreadId();
    if (!tid) return [];
    return Object.values(streamingByKey()).filter((s) => s.thread_id === tid);
  });

  const activeLiveToolSteps = computed<ToolTraceStep[]>(() => {
    const tid = activeThreadId();
    if (!tid) return [];
    return liveToolStepsByThread()[tid] ?? [];
  });

  const selectedModel = computed<GatewayModelItem | null>(() => {
    const id = selectedModelId();
    if (!id) return null;
    return gatewayModels().find((m) => m.id === id) ?? null;
  });

  const supportedEffortLevels = computed<ReasoningEffortLevel[]>(() => {
    const model = selectedModel();
    if (!model) return gatewayModels().length > 0 ? [] : ["off", "low", "medium", "high"];
    return getSupportedEffortLevels(model);
  });

  const selectedModelLabel = computed<string>(() => {
    const model = selectedModel();
    if (model) return model.display_name || model.id;
    const bot = selectedBot();
    if (bot?.model) return bot.model;
    return "默认模型";
  });

  const contextUsedTokens = computed<number>(() =>
    estimateBotThreadTokens(messages(), activeStreamingReplies()),
  );

  const activeThreadApprovals = computed<ApprovalItem[]>(() => {
    const tid = activeThreadId();
    if (!tid) return [];
    const referencedIds = new Set<string>();
    for (const msg of messages()) {
      for (const id of extractApprovalIdsFromContent(msg.content)) {
        referencedIds.add(id);
      }
    }
    for (const step of activeLiveToolSteps()) {
      if (step.approvalId) referencedIds.add(step.approvalId);
    }
    return spaceApprovals().filter(
      (a) => referencedIds.has(a.id) || (a.conversation_id === tid && a.status === "pending"),
    );
  });

  const loadApprovals = async () => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    try {
      const res = await apiClient.listApprovals(spaceId);
      spaceApprovals.set(res.approvals ?? []);
    } catch {
      // ignore if approvals endpoint is unavailable
    }
  };

  const loadMessages = async (threadId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    messagesLoading.set(true);
    try {
      const list = await apiClient.listBotThreadMessages(spaceId, threadId);
      if (activeThreadId() === threadId) {
        liveTracker.seedHistorical(list.map((m) => m.id));
        messages.set(list);
        streamingByKey.update((prev) => clearCompletedStreamsForThread(prev, threadId));
      }
      const last = list[list.length - 1];
      if (last) {
        threadPreviews.update((prev) => ({ ...prev, [threadId]: last.content }));
      }
    } catch (err) {
      pushToast({
        title: "加载房间消息失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      messagesLoading.set(false);
    }
  };

  const loadBindings = async (botId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    bindingsLoading.set(true);
    try {
      const list = await apiClient.listBotBindings(spaceId, botId);
      if (selectedBot()?.id === botId) {
        activeBindings.set(list);
      }
    } catch {
      activeBindings.set([]);
    } finally {
      bindingsLoading.set(false);
    }
  };

  const loadAll = async () => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    loading.set(true);
    loadError.set(null);

    if (loadedLayoutSpaceId !== spaceId) {
      loadedLayoutSpaceId = spaceId;
      const saved = loadBotsLayout(spaceId);
      rosterWidth.set(saved.rosterWidth);
      lastExpandedRosterWidth.set(saved.lastExpandedWidth);
      rosterCollapsed.set(saved.rosterCollapsed);
    }

    try {
      const [
        botsRes,
        threadsList,
        tasksList,
        triggersList,
        approvalsRes,
        modelsRes,
        providersRes,
        mcpList,
        wsNodesRes,
      ] = await Promise.all([
        apiClient.listBots(spaceId),
        apiClient.listBotThreads(spaceId),
        apiClient.listBotTeamTasks(spaceId).catch(() => [] as BotTeamTask[]),
        apiClient.listBotTriggers(spaceId).catch(() => [] as BotTriggerDto[]),
        apiClient.listApprovals(spaceId).catch(() => ({ approvals: [] as ApprovalItem[] })),
        apiClient.listGatewayModels().catch(() => ({ models: [] as GatewayModelItem[] })),
        apiClient
          .listProviders()
          .then((list) => ({ ok: true as const, list }))
          .catch(() => ({ ok: false as const, list: [] as ProviderSummary[] })),
        apiClient.listMcpServers(spaceId).catch(() => [] as McpServerSummary[]),
        apiClient.listWorkspaceNodes(spaceId).catch(() => ({ nodes: [] as WorkspaceNode[] })),
      ]);

      const nextBots = botsRes.bots ?? [];
      const nextThreads = Array.isArray(threadsList) ? threadsList : [];
      const nextModels = modelsRes.models ?? [];
      bots.set(nextBots);
      threads.set(nextThreads);
      teamTasks.set(Array.isArray(tasksList) ? tasksList : []);
      triggers.set(Array.isArray(triggersList) ? triggersList : []);
      spaceApprovals.set(approvalsRes.approvals ?? []);
      gatewayModels.set(nextModels);
      providers.set(Array.isArray(providersRes.list) ? providersRes.list : []);
      providersLoaded.set(providersRes.ok);
      mcpServers.set(Array.isArray(mcpList) ? mcpList : []);
      spaceNodes.set(wsNodesRes.nodes ?? []);

      if (nextModels.length > 0) {
        const current = selectedModelId()
          ? nextModels.find((m) => m.id === selectedModelId())
          : null;
        const resolved = current ?? resolveDefaultGatewayModel(nextModels);
        if (resolved) {
          selectedModelId.set(resolved.id);
          reasoningEffort.set(syncEffortForModel(resolved, reasoningEffort()));
        }
      }

      const currentThreadId = activeThreadId();
      const savedLayout = loadBotsLayout(spaceId);
      const validCurrent =
        currentThreadId && nextThreads.some((th) => th.id === currentThreadId)
          ? currentThreadId
          : savedLayout.lastThreadId &&
              nextThreads.some((th) => th.id === savedLayout.lastThreadId)
            ? savedLayout.lastThreadId
            : nextThreads[0]?.id ?? null;
      activeThreadId.set(validCurrent);

      if (validCurrent) {
        await loadMessages(validCurrent);
      } else {
        messages.set([]);
      }

      const currentBot = selectedBot();
      if (currentBot) selectedBotId.set(currentBot.id);
    } catch (err) {
      loadError.set(err instanceof Error ? err.message : "无法加载 AI 同事工作台数据");
    } finally {
      loading.set(false);
    }
  };

  const handleSelectModel = (model: GatewayModelItem) => {
    selectedModelId.set(model.id);
    recentModelIds.update((prev) => [model.id, ...prev.filter((id) => id !== model.id)].slice(0, 5));
    reasoningEffort.set(syncEffortForModel(model, reasoningEffort()));
    streamError.set(null);
  };

  const handleCycleEffort = () => {
    const supported = supportedEffortLevels();
    if (supported.length > 0) reasoningEffort.set(cycleNextEffort(supported, reasoningEffort()));
  };

  const streamCtrl = createBotsStreamController({
    bots,
    threads,
    messages,
    threadPreviews,
    spaceNodes,
    streamingByKey,
    liveToolStepsByThread,
    gatewayModels,
    selectedModelId,
    reasoningEffort,
    queuedMessages,
    queuePaused,
    attachments,
    contextCompacting,
    sseStatus,
    sseAttempt,
    streamError,
    partialInterrupted,
    sending,
    activeThreadId,
    activeThread,
    selectedBot,
    supportedEffortLevels,
    liveTracker,
    loadMessages,
    loadApprovals,
    onSelectModel: handleSelectModel,
  });

  const mgmt = createBotsManagementActions({
    bots,
    threads,
    messages,
    threadPreviews,
    teamTasks,
    activeBindings,
    triggers,
    runsByTriggerId,
    activeThreadId,
    selectedBotId,
    loadingRunsId,
    runningTriggerId,
    triggerSaving,
    liveTracker,
    loadMessages,
    persistCurrentLayout,
  });

  cleanup(() => {
    streamCtrl.dispose();
  });

  effect(() => {
    void activeSpaceId();
    void dataRefreshTick();
    queueMicrotask(() => {
      void loadAll();
    });
  });

  effect(() => {
    const params = activeRouteParams();
    if (params.openCreateBot) queueMicrotask(() => createBotOpen.set(true));
    if (params.threadId && params.threadId !== activeThreadId()) {
      const targetTid = params.threadId;
      const targetBotId = params.botId;
      queueMicrotask(() => {
        streamCtrl.flushAndDisposeCoalescers(activeThreadId() ?? undefined);
        activeThreadId.set(targetTid);
        clearBotAttentionDot(targetBotId, targetTid);
        void loadMessages(targetTid);
      });
    }
    if (params.botId) {
      const targetBotId = params.botId;
      queueMicrotask(() => {
        selectedBotId.set(targetBotId);
        clearBotAttentionDot(targetBotId, null);
      });
    }
  });

  effect(() => {
    const req = newItemRequest();
    if (req.route === "bots" && req.seq !== lastNewItemSeq) {
      lastNewItemSeq = req.seq;
      queueMicrotask(() => createBotOpen.set(true));
    }
  });

  const handleSelectThread = (threadId: string) => {
    streamCtrl.flushAndDisposeCoalescers(activeThreadId() ?? undefined);
    activeThreadId.set(threadId);
    streamError.set(null);
    partialInterrupted.set(false);
    const th = threads().find((item) => item.id === threadId);
    const primaryBotId = th && th.participant_bot_ids.length > 0 ? th.participant_bot_ids[0] : null;
    if (primaryBotId) selectedBotId.set(primaryBotId);
    clearBotAttentionDot(primaryBotId, threadId);
    persistCurrentLayout(threadId);
    void loadMessages(threadId);
  };

  const handleSelectBotDirectChat = async (bot: BotSummary) => {
    selectedBotId.set(bot.id);
    const existing = findDirectThreadForBot(threads(), bot.id);
    clearBotAttentionDot(bot.id, existing?.id ?? null);
    if (existing) {
      streamCtrl.flushAndDisposeCoalescers(activeThreadId() ?? undefined);
      activeThreadId.set(existing.id);
      persistCurrentLayout(existing.id);
      await loadMessages(existing.id);
      return;
    }
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    try {
      const created = await apiClient.createBotThread(spaceId, {
        title: `与 ${bot.name} 直聊`,
        participant_bot_ids: [bot.id],
      });
      threads.update((prev) => [created, ...prev]);
      activeThreadId.set(created.id);
      messages.set([]);
      persistCurrentLayout(created.id);
    } catch (err) {
      pushToast({
        title: "发起直聊失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleOpenFileLink = (link: FileLineLinkRef) => {
    const anchor = link.startLine
      ? `${link.path}:${link.startLine}${link.endLine ? `-${link.endLine}` : ""}`
      : link.path;
    navigate("agent", { anchor });
  };

  const handleDecideApproval = async (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => {
    try {
      const updated = await apiClient.decideApproval(approval.id, decision, note);
      const nextStatus = updated?.status ?? decision;
      spaceApprovals.update((list) =>
        list.map((a) => (a.id === approval.id ? { ...a, status: nextStatus } : a)),
      );
      clearApprovalNotification(approval.id);
      pushToast({
        title: decision === "approved" ? "已批准操作" : "已驳回操作",
        description: approval.title,
        severity: decision === "approved" ? "success" : "neutral",
      });
    } catch (err) {
      pushToast({
        title: "提交审批决定失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleOpenDrawer = (mode: BotsDrawerTab) => {
    drawerMode.set(mode);
    const spaceId = activeSpaceId();
    if (mode === "settings" || mode === "triggers") {
      const bot = selectedBot();
      if (bot) {
        selectedBotId.set(bot.id);
        void loadBindings(bot.id);
      }
      if (mode === "triggers" && spaceId) {
        void apiClient
          .listBotTriggers(spaceId)
          .then((list) => triggers.set(Array.isArray(list) ? list : []))
          .catch(() => undefined);
      }
    } else if (mode === "tasks" && spaceId) {
      void apiClient
        .listBotTeamTasks(spaceId)
        .then((list) => teamTasks.set(Array.isArray(list) ? list : []))
        .catch(() => undefined);
    }
  };

  const handleOpenSettings = (section: SettingsSection) => {
    drawerMode.set(null);
    navigate("settings", { settingsSection: section });
  };

  return (
    <View testID="bots-view" class="flex-1 flex-row bg-background min-w-0">
      <ResizablePanelGroup
        axis="horizontal"
        class="flex-1 min-w-0 overflow-hidden"
        testID="bots-split-group"
        handleAccessibilityLabel="拖拽调整 AI 同事名册宽度（双击复位）"
        handleClass="w-[1px] bg-border group-hover:w-[2px] group-hover:bg-outline group-active:w-[2px] group-active:bg-ring group-focus-visible:w-[2px] group-focus-visible:bg-ring"
        handleThumbClass="h-6 w-[3px] rounded-full bg-ink-tertiary opacity-0 group-hover:opacity-60 group-active:opacity-100"
        renderHandle={(ctx: ResizeHandleContext) => (
          <View
            testID="bots-split-handle"
            class={`h-full ${
              ctx.state === "dragging" || ctx.state === "pressed"
                ? "w-[2px] bg-ring"
                : ctx.state === "hovered"
                  ? "w-[2px] bg-outline"
                  : "w-[1px] bg-border"
            }`}
          />
        )}
      >
        <ResizablePanel
          testID="bots-roster-panel"
          size={rosterWidth()}
          minSize={BOTS_ROSTER_DRAG_MIN_WIDTH}
          maxSize={BOTS_ROSTER_MAX_WIDTH}
          fixed={true}
          visible={!rosterCollapsed()}
          class="bg-surface flex-col overflow-hidden"
          onResize={({ size }) => handleRosterDragResize(size)}
        >
          <BotsRosterPane
            search={rosterSearch()}
            threads={filteredThreads()}
            bots={filteredBots()}
            triggers={triggers()}
            threadPreviews={threadPreviews()}
            attentionDots={botAttentionDots()}
            activeThreadId={activeThreadId()}
            selectedBotId={selectedBot()?.id ?? null}
            onSearchChange={(v) => rosterSearch.set(v)}
            onNewBot={() => createBotOpen.set(true)}
            onNewRoom={() => createRoomOpen.set(true)}
            onSelectThread={handleSelectThread}
            onSelectBotDirectChat={(bot) => void handleSelectBotDirectChat(bot)}
            onCollapseRoster={() => handleToggleRosterCollapsed(true)}
          />
        </ResizablePanel>

        <ResizablePanel
          testID="bots-main-panel"
          minSize={BOTS_MAIN_MIN_WIDTH}
          class="flex-1 flex-col min-w-0 overflow-hidden"
        >
          <BotsStreamPane
            activeThread={activeThread()}
            selectedBot={selectedBot()}
            bots={bots()}
            participantBots={participantBots()}
            messages={messages()}
            streamingReplies={activeStreamingReplies()}
            liveToolSteps={activeLiveToolSteps()}
            threadApprovals={activeThreadApprovals()}
            gatewayModels={gatewayModels()}
            selectedModelId={selectedModelId()}
            recentModelIds={recentModelIds()}
            selectedModelLabel={selectedModelLabel()}
            contextUsedTokens={contextUsedTokens()}
            contextWindow={selectedModel()?.context_window ?? 0}
            contextCompacting={contextCompacting()}
            supportedEffortLevels={supportedEffortLevels()}
            reasoningEffort={reasoningEffort()}
            queuedMessages={queuedMessages()}
            queuePaused={queuePaused()}
            draftKey={`bots:${activeSpaceId() || "default"}:${activeThreadId() ?? "default"}`}
            attachments={attachments()}
            workspaceRefsProvider={streamCtrl.workspaceRefsProvider}
            isMessageLive={(id) => liveTracker.isLive(id)}
            onMessageSettled={(id) => liveTracker.settle(id)}
            sseStatus={sseStatus()}
            sseAttempt={sseAttempt()}
            streamError={streamError()}
            partialInterrupted={partialInterrupted()}
            rosterCollapsed={rosterCollapsed()}
            loading={loading()}
            loadError={loadError()}
            messagesLoading={messagesLoading()}
            sending={sending()}
            drawerMode={drawerMode()}
            onExpandRoster={() => handleToggleRosterCollapsed(false)}
            onAwayFromBottomChange={streamCtrl.setAwayFromBottom}
            onRetryLoad={() => void loadAll()}
            onCreateBot={() => createBotOpen.set(true)}
            onOpenDrawer={handleOpenDrawer}
            onOpenProviderSettings={() => handleOpenSettings("providers")}
            onSelectModel={handleSelectModel}
            onSelectEffort={(level) => reasoningEffort.set(level)}
            onCycleEffort={handleCycleEffort}
            onCompactContext={() => void streamCtrl.handleCompactContext()}
            onEnqueueMessage={streamCtrl.handleEnqueueMessage}
            onRemoveQueuedMessage={streamCtrl.handleRemoveQueuedMessage}
            onQueueReorder={streamCtrl.handleQueueReorder}
            onQueueEdit={streamCtrl.handleQueueEdit}
            onQueuePromote={streamCtrl.handleQueuePromote}
            onQueueClearAll={() => queuedMessages.set([])}
            onToggleQueuePaused={() => queuePaused.update((p) => !p)}
            onAttachmentsChange={(next) => attachments.set(next)}
            onSendMessage={streamCtrl.handleSendMessage}
            onEditResendMessage={async (_id, nextText) => {
              if (nextText.trim()) await streamCtrl.handleSendMessage(nextText);
            }}
            onRegenerateLastReply={streamCtrl.handleRegenerateLastReply}
            onContinueInterrupted={async () => {
              partialInterrupted.set(false);
              await streamCtrl.handleSendMessage("请从上面中断处继续完成回复。");
            }}
            onDismissInterrupted={() => partialInterrupted.set(false)}
            onRetryStreamError={streamCtrl.handleRetryStreamError}
            onSwitchFallbackModel={streamCtrl.handleSwitchFallbackModel}
            onDismissStreamError={() => streamError.set(null)}
            onReconnectSse={() => {
              sseStatus.set("connected");
              sseAttempt.set(0);
              void loadAll();
            }}
            onStopSending={streamCtrl.handleStopSending}
            onSaveCodeAsPage={(payload) => void mgmt.handleSaveCodeAsPage(payload)}
            onOpenFileLink={handleOpenFileLink}
            onDecideApproval={handleDecideApproval}
          />
        </ResizablePanel>
      </ResizablePanelGroup>

      <BotsDrawer
        mode={drawerMode()}
        bots={bots()}
        selectedBot={selectedBot()}
        bindings={activeBindings()}
        bindingsLoading={bindingsLoading()}
        gatewayModels={gatewayModels()}
        providers={providers()}
        providersLoaded={providersLoaded()}
        mcpServers={mcpServers()}
        tasks={teamTasks()}
        triggers={triggers()}
        runsByTriggerId={runsByTriggerId()}
        loadingRunsId={loadingRunsId()}
        runningTriggerId={runningTriggerId()}
        triggerSaving={triggerSaving()}
        activeThreadId={activeThreadId()}
        onChangeMode={handleOpenDrawer}
        onSelectBot={(botId) => {
          selectedBotId.set(botId);
          void loadBindings(botId);
        }}
        onSaveBotAndBindings={mgmt.handleSaveBotAndBindings}
        onCreateTeamTask={mgmt.handleCreateTeamTask}
        onCreateTrigger={mgmt.handleCreateTrigger}
        onToggleTrigger={mgmt.handleToggleTrigger}
        onDeleteTrigger={mgmt.handleDeleteTrigger}
        onRunTrigger={mgmt.handleRunTrigger}
        onLoadTriggerRuns={mgmt.handleLoadTriggerRuns}
        onOpenSettings={handleOpenSettings}
        onClose={() => drawerMode.set(null)}
      />

      <CreateBotDialog
        open={createBotOpen()}
        gatewayModels={gatewayModels()}
        onClose={() => createBotOpen.set(false)}
        onCreate={mgmt.handleCreateBot}
      />

      <CreateRoomDialog
        open={createRoomOpen()}
        bots={bots()}
        onClose={() => createRoomOpen.set(false)}
        onCreate={mgmt.handleCreateRoom}
      />
    </View>
  );
}
