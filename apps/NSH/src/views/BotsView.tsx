/**
 * BotsView — Codync-aligned AI Colleagues & Collaborative Rooms Workbench (`core.bots`).
 * - Left Roster (272px): search + `+ 新建同事` / `+ 新建房间`, Rooms/Threads list, Named Bots list
 *   with Three Dots attention indicators (`unread` / `pending_approval` / `failed`)
 * - Center Conversation-First Canvas: `BotsStreamPane` (centered `max-w-[780px]`, SSE streaming,
 *   collapsible tool trace, code copy cards, quote reply, inline HITL approvals)
 * - Right ToneSheet Drawer (collapsed by default): Settings & 8-capability RBAC matrix / Triggers / Team Tasks
 * - 30-second ToneDialog Modals: Create Bot (3 presets) & Create Room
 */
import { cleanup, computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../lib/api";
import {
  activeRouteParams,
  activeSpaceId,
  botAttentionDots,
  clearApprovalNotification,
  clearBotAttentionDot,
  dataRefreshTick,
  newItemRequest,
  pushToast,
  subscribeBotEvent,
} from "../lib/store";
import type {
  ApprovalItem,
  BotAttentionDot,
  BotPluginBinding,
  BotPluginBindingInput,
  BotSummary,
  BotTeamTask,
  BotThreadMessage,
  BotThreadSummary,
  BotTriggerDto,
  BotTriggerRunDto,
  CreateBotRequest,
  CreateBotThreadRequest,
  CreateBotTriggerRequest,
  GatewayModelItem,
  ReasoningEffortLevel,
  RunBotTriggerResponse,
  UpdateBotRequest,
} from "../lib/types";
import { MOTION, ToneBadge, ToneButton, ToneIcon, ToneInput } from "../ui";
import {
  cycleNextEffort,
  dequeueFollowUp,
  enqueueFollowUp,
  getSupportedEffortLevels,
  removeQueuedFollowUp,
  resolveDefaultGatewayModel,
  syncEffortForModel,
  type QueuedMessageItem,
} from "./agent/zcodeChatModel";
import { CreateBotDialog, CreateRoomDialog } from "./bots/BotsDialogs";
import { BotsDrawer, type BotsDrawerMode, type BotsDrawerTab } from "./bots/BotsDrawer";
import { BotsStreamPane } from "./bots/BotsStreamPane";
import {
  type BotHarnessStatus,
  type BotStreamingReply,
  type BotSummaryWithHarness,
  clearCompletedStreamsForThread,
  type CreateBotPayloadWithHarness,
  createBotWithHarness,
  fetchBotHarnessStatus,
  findDirectThreadForBot,
  formatLocalHarnessBadge,
  formatShortTime,
  hasActiveDutyTrigger,
  type LocalHarnessBinding,
  reduceBotReplyDelta,
  reduceBotThinkingDelta,
  reduceBotToolStep,
  updateBotHarnessBinding,
} from "./bots/botsData";
import { extractApprovalIdsFromContent, type ToolTraceStep } from "./bots/MessageRichBlocks";

function attentionDotClass(dot: BotAttentionDot | undefined, fallbackEnabled: boolean): string {
  if (dot === "failed") return "bg-destructive";
  if (dot === "pending_approval") return "bg-warning";
  if (dot === "unread") return "bg-foreground";
  return fallbackEnabled ? "bg-added" : "bg-ink-tertiary";
}

function formatThreadPreviewText(raw: string): string {
  const cleaned = raw
    .replace(/```tool_trace[\s\S]*?```/g, "")
    .replace(/```[a-zA-Z0-9_+-]*\n?/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || raw.trim();
}

export function BotsView(): JSX.Element {
  const bots = signal<BotSummaryWithHarness[]>([]);
  const threads = signal<BotThreadSummary[]>([]);
  const messages = signal<BotThreadMessage[]>([]);
  const threadPreviews = signal<Record<string, string>>({});
  const teamTasks = signal<BotTeamTask[]>([]);
  const activeBindings = signal<BotPluginBinding[]>([]);
  const harnessStatusByBotId = signal<Record<string, BotHarnessStatus>>({});
  const triggers = signal<BotTriggerDto[]>([]);
  const runsByTriggerId = signal<Record<string, BotTriggerRunDto[]>>({});
  const spaceApprovals = signal<ApprovalItem[]>([]);

  // Live SSE streaming state per thread
  const streamingByKey = signal<Record<string, BotStreamingReply>>({});
  const liveToolStepsByThread = signal<Record<string, ToolTraceStep[]>>({});

  // ZCode model selector, reasoning effort, and follow-up queue state
  const gatewayModels = signal<GatewayModelItem[]>([]);
  const selectedModelId = signal<string | null>(null);
  const recentModelIds = signal<string[]>([]);
  const reasoningEffort = signal<ReasoningEffortLevel>("medium");
  const queuedMessages = signal<QueuedMessageItem[]>([]);

  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const messagesLoading = signal(false);
  const bindingsLoading = signal(false);
  const harnessStatusLoading = signal(false);
  const loadingRunsId = signal<string | null>(null);
  const runningTriggerId = signal<string | null>(null);
  const triggerSaving = signal(false);
  const sending = signal(false);

  const activeThreadId = signal<string | null>(null);
  const selectedBotId = signal<string | null>(null);
  const drawerMode = signal<BotsDrawerMode>(null);
  const createBotOpen = signal(false);
  const createRoomOpen = signal(false);

  // Independent signal for roster search (NSH v0.12 invariant)
  const rosterSearch = signal("");

  let lastNewItemSeq = newItemRequest().seq;

  const activeThread = computed<BotThreadSummary | null>(
    () => threads().find((th) => th.id === activeThreadId()) ?? null,
  );

  const selectedBot = computed<BotSummaryWithHarness | null>(() => {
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

  const filteredBots = computed<BotSummaryWithHarness[]>(() => {
    const q = rosterSearch().trim().toLowerCase();
    if (!q) return bots();
    return bots().filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        b.slug.toLowerCase().includes(q) ||
        b.description.toLowerCase().includes(q),
    );
  });

  const participantBots = computed<BotSummaryWithHarness[]>(() => {
    const th = activeThread();
    if (!th) return [];
    const byId = new Map(bots().map((b) => [b.id, b]));
    return th.participant_bot_ids
      .map((id) => byId.get(id))
      .filter((b): b is BotSummaryWithHarness => Boolean(b));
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
      // ignore if approvals endpoint is unavailable or unstubbed
    }
  };

  const loadMessages = async (threadId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    messagesLoading.set(true);
    try {
      const list = await apiClient.listBotThreadMessages(spaceId, threadId);
      if (activeThreadId() === threadId) {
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

  const loadBotHarnessStatus = async (botId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId || !botId) return;
    harnessStatusLoading.set(true);
    try {
      const status = await fetchBotHarnessStatus(spaceId, botId);
      harnessStatusByBotId.update((prev) => ({ ...prev, [botId]: status }));
      if (status.local_harness_binding !== undefined) {
        bots.update((list) =>
          list.map((b) =>
            b.id === botId
              ? { ...b, local_harness_binding: status.local_harness_binding ?? null }
              : b,
          ),
        );
      }
    } catch {
      // ignore when harness endpoint is unavailable or unstubbed
    } finally {
      harnessStatusLoading.set(false);
    }
  };

  const loadAll = async () => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    loading.set(true);
    loadError.set(null);
    try {
      const [botsRes, threadsList, tasksList, triggersList, approvalsRes, modelsRes] =
        await Promise.all([
          apiClient.listBots(spaceId),
          apiClient.listBotThreads(spaceId),
          apiClient.listBotTeamTasks(spaceId).catch(() => [] as BotTeamTask[]),
          apiClient.listBotTriggers(spaceId).catch(() => [] as BotTriggerDto[]),
          apiClient.listApprovals(spaceId).catch(() => ({ approvals: [] as ApprovalItem[] })),
          apiClient.listGatewayModels().catch(() => ({ models: [] as GatewayModelItem[] })),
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
      const validCurrent =
        currentThreadId && nextThreads.some((th) => th.id === currentThreadId)
          ? currentThreadId
          : nextThreads[0]?.id ?? null;
      activeThreadId.set(validCurrent);

      if (validCurrent) {
        await loadMessages(validCurrent);
      } else {
        messages.set([]);
      }

      const currentBot = selectedBot();
      if (currentBot) {
        selectedBotId.set(currentBot.id);
        void loadBotHarnessStatus(currentBot.id);
      }
      for (const b of nextBots as BotSummaryWithHarness[]) {
        if (b.local_harness_binding && b.id !== currentBot?.id) {
          void loadBotHarnessStatus(b.id);
        }
      }
    } catch (err) {
      loadError.set(err instanceof Error ? err.message : "无法加载 AI 同事工作台数据");
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    void activeSpaceId();
    void dataRefreshTick();
    queueMicrotask(() => {
      void loadAll();
    });
  });

  // Subscribe to real-time SSE bot events (`bot_reply_delta`, `bot_tool_step`, `bot_activity`)
  const stopBotEvents = subscribeBotEvent((ev) => {
    const currentSpace = activeSpaceId();
    if (ev.payload.space_id && currentSpace && ev.payload.space_id !== currentSpace) {
      return;
    }

    if (ev.type === "bot_thinking_delta") {
      streamingByKey.update((prev) => reduceBotThinkingDelta(prev, ev.payload));
      return;
    }

    if (ev.type === "bot_reply_delta") {
      streamingByKey.update((prev) => reduceBotReplyDelta(prev, ev.payload));
      if (ev.payload.done && ev.payload.thread_id === activeThreadId()) {
        void loadMessages(ev.payload.thread_id);
        drainNextQueuedMessage();
      }
      return;
    }

    if (ev.type === "bot_tool_step") {
      liveToolStepsByThread.update((prev) => reduceBotToolStep(prev, ev.payload));
      if (ev.payload.approval_id) {
        void loadApprovals();
      }
      return;
    }

    if (ev.type === "bot_activity") {
      const targetThreadId = ev.payload.thread_id;
      if (targetThreadId && targetThreadId === activeThreadId()) {
        void loadMessages(targetThreadId);
        clearBotAttentionDot(ev.payload.bot_id, targetThreadId);
      }
      if (ev.payload.attention_dot === "pending_approval") {
        void loadApprovals();
      }
    }
  });
  cleanup(() => {
    stopBotEvents();
  });

  // Honor RouteParams from ⌘K ("新建 AI 同事" or deep-linking to a thread/bot)
  effect(() => {
    const params = activeRouteParams();
    if (params.openCreateBot) {
      createBotOpen.set(true);
    }
    if (params.threadId && params.threadId !== activeThreadId()) {
      activeThreadId.set(params.threadId);
      clearBotAttentionDot(params.botId, params.threadId);
      queueMicrotask(() => {
        void loadMessages(params.threadId!);
      });
    }
    if (params.botId) {
      selectedBotId.set(params.botId);
      clearBotAttentionDot(params.botId, null);
    }
  });

  // Honor contextual ⌘N (`newItemRequest`) when on Bots route
  effect(() => {
    const req = newItemRequest();
    if (req.route === "bots" && req.seq !== lastNewItemSeq) {
      lastNewItemSeq = req.seq;
      createBotOpen.set(true);
    }
  });

  const handleSelectThread = (threadId: string) => {
    activeThreadId.set(threadId);
    const th = threads().find((item) => item.id === threadId);
    const primaryBotId = th && th.participant_bot_ids.length > 0 ? th.participant_bot_ids[0] : null;
    if (primaryBotId) {
      selectedBotId.set(primaryBotId);
    }
    clearBotAttentionDot(primaryBotId, threadId);
    void loadMessages(threadId);
  };

  const handleSelectBotDirectChat = async (bot: BotSummary) => {
    selectedBotId.set(bot.id);
    const existing = findDirectThreadForBot(threads(), bot.id);
    clearBotAttentionDot(bot.id, existing?.id ?? null);
    if (existing) {
      activeThreadId.set(existing.id);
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
    } catch (err) {
      pushToast({
        title: "发起直聊失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleCreateBot = async (payload: CreateBotPayloadWithHarness) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    const created = await createBotWithHarness(spaceId, payload);
    bots.update((prev) => [created, ...prev]);
    selectedBotId.set(created.id);
    if (created.local_harness_binding) {
      void loadBotHarnessStatus(created.id);
    }
    pushToast({ title: `已创建 AI 同事：${created.name}`, severity: "success" });
  };

  const handleCreateRoom = async (payload: CreateBotThreadRequest) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    const created = await apiClient.createBotThread(spaceId, payload);
    threads.update((prev) => [created, ...prev]);
    activeThreadId.set(created.id);
    messages.set([]);
    pushToast({ title: `已创建协作房间：${created.title}`, severity: "success" });
  };

  const handleSelectModel = (model: GatewayModelItem) => {
    selectedModelId.set(model.id);
    recentModelIds.update((prev) => [model.id, ...prev.filter((id) => id !== model.id)].slice(0, 5));
    reasoningEffort.set(syncEffortForModel(model, reasoningEffort()));
  };

  const handleCycleEffort = () => {
    const supported = supportedEffortLevels();
    if (supported.length === 0) return;
    reasoningEffort.set(cycleNextEffort(supported, reasoningEffort()));
  };

  const handleEnqueueMessage = (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    queuedMessages.update((prev) => enqueueFollowUp(prev, clean));
  };

  const handleRemoveQueuedMessage = (id: string) => {
    queuedMessages.update((prev) => removeQueuedFollowUp(prev, id));
  };

  const drainNextQueuedMessage = () => {
    if (sending()) return;
    const { next, rest } = dequeueFollowUp(queuedMessages());
    if (!next) return;
    queuedMessages.set(rest);
    queueMicrotask(() => {
      void handleSendMessage(next.text);
    });
  };

  const handleSendMessage = async (text: string) => {
    const trimmed = text.trim();
    const spaceId = activeSpaceId();
    if (!trimmed || !spaceId || sending()) return;

    let targetThreadId = activeThreadId();
    if (!targetThreadId) {
      const defaultBot = selectedBot();
      try {
        const created = await apiClient.createBotThread(spaceId, {
          title: defaultBot ? `与 ${defaultBot.name} 直聊` : "协作房间",
          participant_bot_ids: defaultBot ? [defaultBot.id] : [],
        });
        threads.update((prev) => [created, ...prev]);
        activeThreadId.set(created.id);
        targetThreadId = created.id;
      } catch (err) {
        pushToast({
          title: "无法创建默认会话",
          description: err instanceof Error ? err.message : String(err),
          severity: "danger",
        });
        return;
      }
    }

    sending.set(true);
    try {
      const supported = supportedEffortLevels();
      const res = await apiClient.postBotThreadMessage(spaceId, targetThreadId, trimmed, {
        reasoning_effort: supported.length > 0 ? reasoningEffort() : undefined,
        model: selectedModelId() || undefined,
      });
      const appended: BotThreadMessage[] = [
        res.user_message,
        ...(res.dispatched_bot_replies ?? []),
        ...(res.summary_message ? [res.summary_message] : []),
      ];
      messages.update((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const fresh = appended.filter((m) => !seen.has(m.id));
        return [...prev, ...fresh];
      });
      streamingByKey.update((prev) => clearCompletedStreamsForThread(prev, targetThreadId!));
      const latest = appended[appended.length - 1];
      if (latest) {
        threadPreviews.update((prev) => ({ ...prev, [targetThreadId!]: latest.content }));
      }
    } catch (err) {
      pushToast({
        title: "发送消息失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      sending.set(false);
      drainNextQueuedMessage();
    }
  };

  const handleDecideApproval = async (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => {
    try {
      const updated = await apiClient.decideApproval(approval.id, decision);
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
    if (mode === "settings") {
      const bot = selectedBot();
      if (bot) {
        selectedBotId.set(bot.id);
        void loadBindings(bot.id);
        void loadBotHarnessStatus(bot.id);
      }
    } else if (mode === "triggers") {
      const bot = selectedBot();
      if (bot) {
        selectedBotId.set(bot.id);
      }
      if (spaceId) {
        void apiClient
          .listBotTriggers(spaceId)
          .then((list) => triggers.set(Array.isArray(list) ? list : []))
          .catch(() => undefined);
      }
    } else if (mode === "tasks") {
      if (spaceId) {
        void apiClient
          .listBotTeamTasks(spaceId)
          .then((list) => teamTasks.set(Array.isArray(list) ? list : []))
          .catch(() => undefined);
      }
    }
  };

  const handleSelectDrawerBot = (botId: string) => {
    selectedBotId.set(botId);
    void loadBindings(botId);
    void loadBotHarnessStatus(botId);
  };

  const handleSaveBotAndBindings = async (
    botId: string,
    patch: UpdateBotRequest,
    bindingsPayload: BotPluginBindingInput[],
    localHarnessBinding: LocalHarnessBinding | null,
  ) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    try {
      const [updatedBot, updatedBindings, updatedHarness] = await Promise.all([
        apiClient.updateBot(spaceId, botId, patch),
        apiClient.setBotBindings(spaceId, botId, bindingsPayload),
        updateBotHarnessBinding(spaceId, botId, localHarnessBinding).catch(() => null),
      ]);
      if (updatedHarness) {
        harnessStatusByBotId.update((prev) => ({ ...prev, [botId]: updatedHarness }));
      }
      const mergedBot: BotSummaryWithHarness = {
        ...updatedBot,
        local_harness_binding: updatedHarness
          ? (updatedHarness.local_harness_binding ?? null)
          : localHarnessBinding,
      };
      bots.update((list) => list.map((b) => (b.id === mergedBot.id ? mergedBot : b)));
      activeBindings.set(updatedBindings);
      pushToast({ title: `已保存 ${updatedBot.name} 设定与权限`, severity: "success" });
    } catch (err) {
      pushToast({
        title: "保存权限配置失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleCreateTeamTask = async (
    toBotId: string,
    title: string,
    threadId?: string | null,
  ) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    try {
      const created = await apiClient.createBotTeamTask(spaceId, {
        to_bot_id: toBotId,
        title,
        thread_id: threadId ?? null,
      });
      teamTasks.update((prev) => [created, ...prev]);
      pushToast({ title: "已派发协作任务", severity: "success" });
    } catch (err) {
      pushToast({
        title: "派发任务失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleCreateTrigger = async (
    botId: string,
    req: CreateBotTriggerRequest,
  ): Promise<boolean> => {
    const spaceId = activeSpaceId();
    if (!spaceId) return false;
    triggerSaving.set(true);
    try {
      const created = await apiClient.createBotTrigger(spaceId, botId, req);
      triggers.update((prev) => [created, ...prev]);
      pushToast({ title: `已创建触发器：${created.name}`, severity: "success" });
      return true;
    } catch (err) {
      pushToast({
        title: "创建触发器失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
      return false;
    } finally {
      triggerSaving.set(false);
    }
  };

  const handleToggleTrigger = async (triggerId: string, enabled: boolean) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    triggerSaving.set(true);
    try {
      const updated = await apiClient.updateBotTrigger(spaceId, triggerId, { enabled });
      triggers.update((prev) => prev.map((tr) => (tr.id === updated.id ? updated : tr)));
      pushToast({
        title: enabled ? `已启用触发器：${updated.name}` : `已停用触发器：${updated.name}`,
        severity: "neutral",
      });
    } catch (err) {
      pushToast({
        title: "更新触发器失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      triggerSaving.set(false);
    }
  };

  const handleDeleteTrigger = async (triggerId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    triggerSaving.set(true);
    try {
      await apiClient.deleteBotTrigger(spaceId, triggerId);
      triggers.update((prev) => prev.filter((tr) => tr.id !== triggerId));
      pushToast({ title: "已删除触发器", severity: "neutral" });
    } catch (err) {
      pushToast({
        title: "删除触发器失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      triggerSaving.set(false);
    }
  };

  const handleLoadTriggerRuns = async (triggerId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    loadingRunsId.set(triggerId);
    try {
      const list = await apiClient.listBotTriggerRuns(spaceId, triggerId, 20);
      runsByTriggerId.update((prev) => ({
        ...prev,
        [triggerId]: Array.isArray(list) ? list : [],
      }));
    } catch {
      runsByTriggerId.update((prev) => ({ ...prev, [triggerId]: [] }));
    } finally {
      if (loadingRunsId() === triggerId) {
        loadingRunsId.set(null);
      }
    }
  };

  const handleRunTrigger = async (triggerId: string): Promise<RunBotTriggerResponse | null> => {
    const spaceId = activeSpaceId();
    if (!spaceId) return null;
    runningTriggerId.set(triggerId);
    try {
      const res = await apiClient.runBotTrigger(spaceId, triggerId, { source: "manual" });
      triggers.update((prev) =>
        prev.map((tr) => (tr.id === res.trigger.id ? res.trigger : tr)),
      );
      runsByTriggerId.update((prev) => {
        const existing = prev[triggerId] ?? [];
        const deduped = existing.filter((r) => r.id !== res.run.id);
        return { ...prev, [triggerId]: [res.run, ...deduped] };
      });

      const posted = res.posted_messages ?? [];
      if (posted.length > 0) {
        const latest = posted[posted.length - 1];
        const targetThreadId = latest.thread_id;
        threadPreviews.update((prev) => ({ ...prev, [targetThreadId]: latest.content }));
        if (activeThreadId() === targetThreadId) {
          messages.update((prev) => {
            const seen = new Set(prev.map((m) => m.id));
            const fresh = posted.filter((m) => !seen.has(m.id));
            return fresh.length > 0 ? [...prev, ...fresh] : prev;
          });
        } else if (!activeThreadId()) {
          activeThreadId.set(targetThreadId);
          messages.set(posted);
        }
      } else if (res.run.thread_id && activeThreadId() === res.run.thread_id) {
        await loadMessages(res.run.thread_id);
      }

      pushToast({
        title: `已试跑触发器：${res.trigger.name}`,
        description: posted.length > 0 ? "产出消息已同步至对话流" : res.run.summary,
        severity: res.run.status === "failed" ? "danger" : "success",
      });
      return res;
    } catch (err) {
      pushToast({
        title: "试跑触发器失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
      return null;
    } finally {
      if (runningTriggerId() === triggerId) {
        runningTriggerId.set(null);
      }
    }
  };

  return (
    <View testID="bots-view" class="flex-1 flex-row bg-background min-w-0">
      {/* Left Roster Pane: Search + Actions + Collaborative Rooms + AI Colleagues */}
      <View
        testID="bots-roster-pane"
        class="w-[272px] border-r border-border bg-surface flex-col shrink-0"
      >
        <View class="p-3 gap-2 border-b border-border">
          <ToneInput
            value={rosterSearch()}
            placeholder="搜索同事或房间…"
            testID="bots-roster-search"
            prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
            onChange={(v) => rosterSearch.set(v)}
          />
          <View class="flex-row items-center gap-1.5">
            <ToneButton
              variant="primary"
              size="sm"
              label="+ 新建同事"
              testID="bots-new-bot-btn"
              class="flex-1"
              onPress={() => createBotOpen.set(true)}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label="+ 新建房间"
              testID="bots-new-room-btn"
              class="flex-1"
              onPress={() => createRoomOpen.set(true)}
            />
          </View>
        </View>

        <Scroll class="flex-1" contentClass="p-2.5 gap-4">
          {/* Upper Section: Collaborative Rooms / Threads */}
          <View class="gap-1">
            <View class="flex-row items-center justify-between px-1.5 py-0.5">
              <Text class="text-xs font-medium text-ink-tertiary">协作房间</Text>
              <Text class="text-[11px] text-ink-tertiary tabular-nums">
                {String(filteredThreads().length)}
              </Text>
            </View>
            <If
              when={filteredThreads().length > 0}
              else={
                <View class="px-2 py-2.5">
                  <Text class="text-xs text-ink-tertiary">暂无协作房间</Text>
                </View>
              }
            >
              <View class="gap-1">
                <Each of={filteredThreads()} key={(th) => th.id}>
                  {(th) => {
                    const isSelected = () => activeThreadId() === th().id;
                    const threadDot = () => botAttentionDots()[th().id];
                    const preview = () =>
                      threadPreviews()[th().id]
                        ? formatThreadPreviewText(threadPreviews()[th().id])
                        : `${th().participant_bot_ids.length} 位同事参与`;
                    return (
                      <Button
                        selected={isSelected()}
                        testID={`bots-thread-${th().id}`}
                        style={MOTION.press}
                        onPress={() => handleSelectThread(th().id)}
                        class={`w-full rounded-[10px] px-2.5 py-2 gap-0.5 items-start ${
                          isSelected()
                            ? "bg-tint-strong"
                            : "bg-transparent hover:bg-tint-field"
                        }`}
                      >
                        <View class="w-full flex-row items-center justify-between gap-2">
                          <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                            <If when={Boolean(threadDot() && threadDot() !== "none")}>
                              <View
                                testID={`bots-thread-dot-${th().id}`}
                                class={`h-2 w-2 rounded-full shrink-0 ${attentionDotClass(threadDot(), true)}`}
                              />
                            </If>
                            <Text
                              class={`text-sm truncate flex-1 ${
                                isSelected()
                                  ? "font-medium text-foreground"
                                  : "text-foreground"
                              }`}
                            >
                              {th().title}
                            </Text>
                          </View>
                          <Text class="text-[11px] text-ink-tertiary tabular-nums shrink-0">
                            {formatShortTime(th().updated_at)}
                          </Text>
                        </View>
                        <Text class="text-xs text-ink-secondary truncate w-full">
                          {preview()}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </If>
          </View>

          {/* Lower Section: AI Colleagues (Bots) */}
          <View class="gap-1">
            <View class="flex-row items-center justify-between px-1.5 py-0.5">
              <Text class="text-xs font-medium text-ink-tertiary">AI 同事</Text>
              <Text class="text-[11px] text-ink-tertiary tabular-nums">
                {String(filteredBots().length)}
              </Text>
            </View>
            <If
              when={filteredBots().length > 0}
              else={
                <View class="px-2 py-2.5">
                  <Text class="text-xs text-ink-tertiary">暂无 AI 同事，点击上方快速创建</Text>
                </View>
              }
            >
              <View class="gap-1">
                <Each of={filteredBots()} key={(b) => b.id}>
                  {(bot) => {
                    const isFocused = () => selectedBot()?.id === bot().id;
                    const isOnDuty = () => hasActiveDutyTrigger(triggers(), bot().id);
                    const dot = () => botAttentionDots()[bot().id];
                    const harnessBadge = () =>
                      formatLocalHarnessBadge(
                        bot().local_harness_binding,
                        harnessStatusByBotId()[bot().id],
                      );
                    return (
                      <Button
                        selected={isFocused()}
                        testID={`bots-bot-${bot().id}`}
                        style={MOTION.press}
                        onPress={() => void handleSelectBotDirectChat(bot())}
                        class={`w-full rounded-[10px] px-2.5 py-2 gap-1 items-start ${
                          isFocused()
                            ? "bg-tint-group"
                            : "bg-transparent hover:bg-tint-field"
                        }`}
                      >
                        <View class="w-full flex-row items-center justify-between gap-2">
                          <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                            <View
                              testID={`bots-dot-${bot().id}`}
                              class={`h-2 w-2 rounded-full shrink-0 ${attentionDotClass(dot(), bot().enabled)}`}
                            />
                            <Text class="text-sm font-medium text-foreground truncate">
                              {bot().name}
                            </Text>
                          </View>
                          <ToneBadge label={bot().harness_engine} tone="neutral" />
                        </View>
                        <View class="w-full flex-row items-center justify-between gap-2">
                          <Text class="text-xs text-ink-tertiary truncate flex-1">
                            {`@${bot().slug}`}
                          </Text>
                          <View class="flex-row items-center gap-1.5 shrink-0">
                            <If when={Boolean(harnessBadge())}>
                              <View testID={`bots-roster-harness-${bot().id}`} class="shrink-0">
                                <ToneBadge
                                  label={harnessBadge()!.shortLabel}
                                  tone={harnessBadge()!.tone}
                                />
                              </View>
                            </If>
                            <If when={isOnDuty()}>
                              <Text
                                testID={`bots-duty-${bot().id}`}
                                class="text-[11px] font-medium text-added shrink-0"
                              >
                                值班中
                              </Text>
                            </If>
                          </View>
                        </View>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </If>
          </View>
        </Scroll>
      </View>

      {/* Center Conversation-First Canvas */}
      <BotsStreamPane
        activeThread={activeThread()}
        selectedBot={selectedBot()}
        bots={bots()}
        participantBots={participantBots()}
        harnessStatusByBotId={harnessStatusByBotId()}
        messages={messages()}
        streamingReplies={activeStreamingReplies()}
        liveToolSteps={activeLiveToolSteps()}
        threadApprovals={activeThreadApprovals()}
        gatewayModels={gatewayModels()}
        selectedModelId={selectedModelId()}
        recentModelIds={recentModelIds()}
        selectedModelLabel={selectedModelLabel()}
        contextWindow={selectedModel()?.context_window ?? 0}
        supportedEffortLevels={supportedEffortLevels()}
        reasoningEffort={reasoningEffort()}
        queuedMessages={queuedMessages()}
        loading={loading()}
        loadError={loadError()}
        messagesLoading={messagesLoading()}
        sending={sending()}
        drawerMode={drawerMode()}
        onRetryLoad={() => void loadAll()}
        onCreateBot={() => createBotOpen.set(true)}
        onOpenDrawer={handleOpenDrawer}
        onSelectModel={handleSelectModel}
        onCycleEffort={handleCycleEffort}
        onEnqueueMessage={handleEnqueueMessage}
        onRemoveQueuedMessage={handleRemoveQueuedMessage}
        onSendMessage={handleSendMessage}
        onDecideApproval={handleDecideApproval}
      />

      {/* Right ToneSheet Drawer (conditionally mounted inside BotsDrawer) */}
      <BotsDrawer
        mode={drawerMode()}
        bots={bots()}
        selectedBot={selectedBot()}
        harnessStatus={selectedBot() ? (harnessStatusByBotId()[selectedBot()!.id] ?? null) : null}
        harnessStatusLoading={harnessStatusLoading()}
        bindings={activeBindings()}
        bindingsLoading={bindingsLoading()}
        tasks={teamTasks()}
        triggers={triggers()}
        runsByTriggerId={runsByTriggerId()}
        loadingRunsId={loadingRunsId()}
        runningTriggerId={runningTriggerId()}
        triggerSaving={triggerSaving()}
        activeThreadId={activeThreadId()}
        onChangeMode={handleOpenDrawer}
        onSelectBot={handleSelectDrawerBot}
        onSaveBotAndBindings={handleSaveBotAndBindings}
        onCreateTeamTask={handleCreateTeamTask}
        onCreateTrigger={handleCreateTrigger}
        onToggleTrigger={handleToggleTrigger}
        onDeleteTrigger={handleDeleteTrigger}
        onRunTrigger={handleRunTrigger}
        onLoadTriggerRuns={handleLoadTriggerRuns}
        onClose={() => drawerMode.set(null)}
      />

      {/* 30-second Minimal Dialogs (conditionally mounted via <If>) */}
      <CreateBotDialog
        open={createBotOpen()}
        onClose={() => createBotOpen.set(false)}
        onCreate={handleCreateBot}
      />

      <CreateRoomDialog
        open={createRoomOpen()}
        bots={bots()}
        onClose={() => createRoomOpen.set(false)}
        onCreate={handleCreateRoom}
      />
    </View>
  );
}
