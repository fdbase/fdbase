/**
 * BotsView — High-cohesion orchestrator for AI Colleagues & Collaborative Rooms (`core.bots`).
 */
import { cleanup, computed, effect, type JSX, keymap, signal, View } from "nsh";
import { apiClient } from "../lib/api";
import {
  activeRouteParams, activeSpaceId, botAttentionDots, clearApprovalNotification,
  clearBotAttentionDot, dataRefreshTick, newItemRequest, pushToast, subscribeBotEvent,
} from "../lib/store";
import type {
  ApprovalItem, BotPluginBinding, BotPluginBindingInput, BotSummary, BotTeamTask,
  BotThreadMessage, BotThreadSummary, BotTriggerDto, BotTriggerRunDto,
  CreateBotThreadRequest, GatewayModelItem, ReasoningEffortLevel, RouteParams,
  RunBotTriggerResponse, UpdateBotRequest,
} from "../lib/types";
import {
  createDeltaCoalescer, cycleNextEffort, type DeltaCoalescer, getSupportedEffortLevels,
  resolveDefaultGatewayModel, syncEffortForModel,
} from "./agent/zcodeChatModel";
import { ConfirmDangerDialog, CreateBotDialog, CreateRoomDialog } from "./bots/BotsDialogs";
import { BotsDrawer, type BotsDrawerMode, type BotsDrawerTab } from "./bots/BotsDrawer";
import { BotsRosterSidebar, type BotsRosterFilter } from "./bots/BotsRosterSidebar";
import { BotsStreamPane } from "./bots/BotsStreamPane";
import {
  cancelBotThreadRun, createBotTeamTaskFull, createBotThreadFull, createBotTriggerFull,
  deleteBot, deleteBotThread, evaluateBotPluginAccess, listBotThreadMessagesSinceRev,
  listSpaceSkills, postBotThreadMessageClean, runBotTriggerWithContext,
  type CreateBotTeamTaskFullRequest, type CreateBotTriggerFullRequest, type SpaceSkillSummary,
  type UpdateBotFullRequest, type UpdateBotTeamTaskRequest, type UpdateBotTriggerFullRequest,
  updateBotFull, updateBotTeamTask, updateBotTriggerFull,
} from "./bots/botsApiExt";
import {
  type BotHarnessStatus,
  type BotRolePreset,
  type BotSummaryWithHarness,
  type CreateBotPayloadWithHarness,
  createBotWithHarness,
  fetchBotHarnessStatus,
  findDirectThreadForBot,
  type LocalHarnessBinding,
  updateBotHarnessBinding,
} from "./bots/botsData";
import {
  type AttentionClearReason, type BotStreamingDraft, type BotStreamingDraftMap,
  clearThreadQueuedMessages, createRequestGuard, dequeueThreadMessage, draftKey,
  enqueueThreadMessage, getMaxMessageRev, getThreadDraft, mergeIncrementalMessages,
  pruneStaleDrafts, reduceDraftReplyDelta, reduceDraftThinkingDelta, reduceDraftToolStep,
  removeCompletedDraftsForThread, removeDraftsForThread, removeThreadQueuedMessage,
  setThreadDraft, shouldClearBotAttentionDot, type ThreadQueuedMessage,
} from "./bots/botsRealtimeState";
import { extractApprovalIdsFromContent } from "./bots/MessageRichBlocks";

type BotsRouteParams = RouteParams & {
  drawerTab?: BotsDrawerTab; approvalId?: string; messageId?: string; openCreateBotSeq?: number | string;
};
type DangerConfirmState = { kind: "bot"; bot: BotSummary } | { kind: "thread"; thread: BotThreadSummary } | null;
type PendingDeepLink = { botId?: string; threadId?: string; drawerTab?: BotsDrawerTab; approvalId?: string; messageId?: string };
interface CoalescerEntry {
  coalescer: DeltaCoalescer; thread_id: string; bot_id: string;
  bot_slug: string; bot_name: string; space_id: string; elapsed_ms?: number;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isAbortError = (err: unknown) => err instanceof Error && err.name === "AbortError";
const toLegacyReply = (d: BotStreamingDraft) => ({ ...d, updated_at: new Date(d.updated_at).toISOString() });

export function BotsView(): JSX.Element {
  const bots = signal<BotSummaryWithHarness[]>([]), threads = signal<BotThreadSummary[]>([]), messages = signal<BotThreadMessage[]>([]);
  const threadPreviews = signal<Record<string, string>>({}), teamTasks = signal<BotTeamTask[]>([]), activeBindings = signal<BotPluginBinding[]>([]);
  const harnessStatusByBotId = signal<Record<string, BotHarnessStatus>>({});
  const triggers = signal<BotTriggerDto[]>([]), runsByTriggerId = signal<Record<string, BotTriggerRunDto[]>>({});
  const spaceApprovals = signal<ApprovalItem[]>([]), spaceSkills = signal<SpaceSkillSummary[]>([]);

  const streamingDrafts = signal<BotStreamingDraftMap>({}), draftByThreadId = signal<Record<string, string>>({});
  const queuedByThreadId = signal<Record<string, ThreadQueuedMessage[]>>({});
  const highlightMessageId = signal<string | null>(null), highlightApprovalId = signal<string | null>(null);

  const gatewayModels = signal<GatewayModelItem[]>([]), selectedModelId = signal<string | null>(null);
  const recentModelIds = signal<string[]>([]), reasoningEffort = signal<ReasoningEffortLevel>("medium");

  const loading = signal(false), loadError = signal<string | null>(null), messagesLoading = signal(false);
  const bindingsLoading = signal(false), harnessStatusLoading = signal(false);
  const loadingRunsId = signal<string | null>(null), runningTriggerId = signal<string | null>(null);
  const triggerSaving = signal(false), sending = signal(false);

  const activeThreadId = signal<string | null>(null), selectedBotId = signal<string | null>(null);
  const drawerMode = signal<BotsDrawerMode>(null), rosterFilter = signal<BotsRosterFilter>("all"), rosterSearch = signal("");
  const createBotOpen = signal(false), createBotPresetId = signal<BotRolePreset["id"] | null>(null), createRoomOpen = signal(false);
  const dangerConfirm = signal<DangerConfirmState>(null), dangerBusy = signal(false);

  const loadAllGuard = createRequestGuard(), messagesGuard = createRequestGuard();
  const bindingsGuard = createRequestGuard(), runsGuard = createRequestGuard();
  const coalescers = new Map<string, CoalescerEntry>();

  let incrementalSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSpaceId = activeSpaceId(), lastRefreshTick = dataRefreshTick(), lastNewItemSeq = newItemRequest().seq;
  let lastOpenCreateBotKey: string | null = null, pendingDeepLink: PendingDeepLink | null = null;

  const activeThread = computed(() => threads().find((th) => th.id === activeThreadId()) ?? null);
  const selectedBot = computed<BotSummaryWithHarness | null>(() => {
    const id = selectedBotId();
    if (id) { const exact = bots().find((b) => b.id === id); if (exact) return exact; }
    const firstId = activeThread()?.participant_bot_ids[0];
    return (firstId ? bots().find((b) => b.id === firstId) : undefined) ?? bots()[0] ?? null;
  });
  const participantBots = computed<BotSummaryWithHarness[]>(() => {
    const th = activeThread();
    if (!th) return [];
    const byId = new Map(bots().map((b) => [b.id, b]));
    return th.participant_bot_ids.map((id) => byId.get(id)).filter((b): b is BotSummaryWithHarness => Boolean(b));
  });
  const activeStreamingDrafts = computed<BotStreamingDraft[]>(() => {
    const tid = activeThreadId();
    return tid ? Object.values(streamingDrafts()).filter((d) => d.thread_id === tid) : [];
  });
  const streamingRepliesByKey = computed(() => {
    const out: Record<string, ReturnType<typeof toLegacyReply>> = {};
    for (const [k, d] of Object.entries(streamingDrafts())) out[k] = toLegacyReply(d);
    return out;
  });
  const activeStreamingReplies = computed(() => activeStreamingDrafts().map(toLegacyReply));
  const activeDraftValue = computed(() => (activeThreadId() ? getThreadDraft(draftByThreadId(), activeThreadId()!) : ""));
  const activeQueuedMessages = computed(() => (activeThreadId() ? (queuedByThreadId()[activeThreadId()!] ?? []) : []));
  const selectedModel = computed(() => (selectedModelId() ? gatewayModels().find((m) => m.id === selectedModelId()) ?? null : null));
  const supportedEffortLevels = computed<ReasoningEffortLevel[]>(() => {
    const m = selectedModel();
    return m ? getSupportedEffortLevels(m) : gatewayModels().length > 0 ? [] : ["off", "low", "medium", "high"];
  });
  const selectedModelLabel = computed(() => selectedModel()?.display_name || selectedModel()?.id || selectedBot()?.model || "默认模型");
  const activeThreadApprovals = computed<ApprovalItem[]>(() => {
    const tid = activeThreadId();
    if (!tid) return [];
    const ids = new Set<string>();
    for (const msg of messages()) for (const id of extractApprovalIdsFromContent(msg.content)) ids.add(id);
    for (const d of activeStreamingDrafts()) for (const s of d.steps) if (s.approvalId) ids.add(s.approvalId);
    return spaceApprovals().filter((a) => ids.has(a.id) || (a.conversation_id === tid && a.status === "pending"));
  });

  const toastErr = (title: string, err: unknown) => pushToast({ title, description: errText(err), severity: "danger" });
  const withTid = (fn: (tid: string) => void) => { const tid = activeThreadId(); if (tid) fn(tid); };
  const runAction = async (errTitle: string, fn: (spaceId: string) => Promise<void>) => {
    const s = activeSpaceId(); if (!s) return;
    try { await fn(s); } catch (err) { toastErr(errTitle, err); }
  };
  const runTriggerMut = async <T,>(errTitle: string, fallback: T, fn: (spaceId: string) => Promise<T>): Promise<T> => {
    const s = activeSpaceId(); if (!s) return fallback;
    triggerSaving.set(true);
    try { return await fn(s); } catch (err) { toastErr(errTitle, err); return fallback; } finally { triggerSaving.set(false); }
  };
  const clearDotIfAllowed = (botId: string | null | undefined, threadId: string | null | undefined, reason: AttentionClearReason) => {
    const dots = botAttentionDots();
    const cb = botId && shouldClearBotAttentionDot(dots[botId], reason) ? botId : null;
    const ct = threadId && shouldClearBotAttentionDot(dots[threadId], reason) ? threadId : null;
    if (cb || ct) clearBotAttentionDot(cb, ct);
  };
  const syncModelForBot = (bot: BotSummary | null, models = gatewayModels()) => {
    if (models.length === 0) return;
    const resolved = (bot?.model ? models.find((m) => m.id === bot.model) : null)
      ?? (selectedModelId() ? models.find((m) => m.id === selectedModelId()) : null)
      ?? resolveDefaultGatewayModel(models);
    if (resolved) { selectedModelId.set(resolved.id); reasoningEffort.set(syncEffortForModel(resolved, reasoningEffort())); }
  };
  const disposeCoalescers = (threadId?: string) => {
    for (const [k, e] of coalescers.entries()) {
      if (threadId && e.thread_id !== threadId) continue;
      e.coalescer.dispose(); coalescers.delete(k);
    }
  };
  const getOrCreateCoalescer = (meta: Omit<CoalescerEntry, "coalescer">): CoalescerEntry => {
    const key = draftKey(meta.thread_id, meta.bot_id);
    const existing = coalescers.get(key);
    if (existing) {
      existing.bot_slug = meta.bot_slug || existing.bot_slug;
      existing.bot_name = meta.bot_name || existing.bot_name;
      if (meta.elapsed_ms !== undefined) existing.elapsed_ms = meta.elapsed_ms;
      return existing;
    }
    const entry: CoalescerEntry = {
      ...meta,
      coalescer: createDeltaCoalescer(({ text, thinking }) => {
        if (thinking) streamingDrafts.update((prev) => reduceDraftThinkingDelta(prev, {
          space_id: entry.space_id, room_id: entry.thread_id, thread_id: entry.thread_id,
          bot_id: entry.bot_id, bot_slug: entry.bot_slug, bot_name: entry.bot_name,
          delta: thinking, done: false, elapsed_ms: entry.elapsed_ms,
        }));
        if (text) streamingDrafts.update((prev) => reduceDraftReplyDelta(prev, {
          space_id: entry.space_id, thread_id: entry.thread_id, bot_id: entry.bot_id,
          bot_slug: entry.bot_slug, bot_name: entry.bot_name, delta: text, done: false,
        }));
      }, 16),
    };
    coalescers.set(key, entry);
    return entry;
  };

  const loadApprovals = async () => {
    const s = activeSpaceId();
    if (s) await apiClient.listApprovals(s).then((r) => spaceApprovals.set(r.approvals ?? [])).catch(() => undefined);
  };
  const loadMessages = async (threadId: string, opts?: { incremental?: boolean; silent?: boolean }) => {
    const s = activeSpaceId(); if (!s) return;
    const { seq, signal: abortSignal } = messagesGuard.next();
    const inc = Boolean(opts?.incremental && activeThreadId() === threadId);
    if (!opts?.silent) messagesLoading.set(true);
    try {
      const list = await listBotThreadMessagesSinceRev(s, threadId, inc ? getMaxMessageRev(messages()) : undefined, abortSignal);
      if (!messagesGuard.isCurrent(seq)) return;
      const merged = inc && activeThreadId() === threadId ? mergeIncrementalMessages(messages(), list) : list;
      if (activeThreadId() === threadId) {
        messages.set(merged);
        streamingDrafts.update((prev) => removeCompletedDraftsForThread(prev, threadId));
      }
      const last = merged[merged.length - 1];
      if (last) threadPreviews.update((prev) => ({ ...prev, [threadId]: last.content }));
    } catch (err) {
      if (!isAbortError(err) && messagesGuard.isCurrent(seq) && !opts?.silent) toastErr("加载房间消息失败", err);
    } finally {
      if (messagesGuard.isCurrent(seq)) messagesLoading.set(false);
    }
  };
  const scheduleIncrementalSync = (threadId: string) => {
    if (incrementalSyncTimer !== null) clearTimeout(incrementalSyncTimer);
    incrementalSyncTimer = setTimeout(() => {
      incrementalSyncTimer = null;
      if (activeThreadId() === threadId) void loadMessages(threadId, { incremental: true, silent: true });
    }, 120);
  };
  const loadBindings = async (botId: string) => {
    const s = activeSpaceId(); if (!s) return;
    const { seq } = bindingsGuard.next();
    bindingsLoading.set(true);
    try {
      const list = await apiClient.listBotBindings(s, botId);
      if (bindingsGuard.isCurrent(seq) && selectedBot()?.id === botId) activeBindings.set(list);
    } catch { if (bindingsGuard.isCurrent(seq)) activeBindings.set([]); }
    finally { if (bindingsGuard.isCurrent(seq)) bindingsLoading.set(false); }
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
  const handleSaveLocalHarness = async (
    botId: string,
    localHarnessBinding: LocalHarnessBinding | null,
  ) => {
    const s = activeSpaceId();
    if (!s) return;
    const updatedHarness = await updateBotHarnessBinding(s, botId, localHarnessBinding).catch(
      () => null,
    );
    if (updatedHarness) {
      harnessStatusByBotId.update((prev) => ({ ...prev, [botId]: updatedHarness }));
    }
    bots.update((list) =>
      list.map((b) =>
        b.id === botId
          ? {
              ...b,
              local_harness_binding: updatedHarness
                ? (updatedHarness.local_harness_binding ?? null)
                : localHarnessBinding,
            }
          : b,
      ),
    );
  };
  const handleOpenDrawer = (mode: BotsDrawerTab) => {
    drawerMode.set(mode);
    const s = activeSpaceId(), bot = selectedBot();
    if (mode === "settings") {
      if (bot) { selectedBotId.set(bot.id); void loadBindings(bot.id); void loadBotHarnessStatus(bot.id); }
      if (s) void listSpaceSkills(s).then((l) => spaceSkills.set(l)).catch(() => undefined);
    } else if (mode === "triggers") {
      if (bot) selectedBotId.set(bot.id);
      if (s) void apiClient.listBotTriggers(s).then((l) => triggers.set(Array.isArray(l) ? l : [])).catch(() => undefined);
    } else if (mode === "tasks" && s) {
      void apiClient.listBotTeamTasks(s).then((l) => teamTasks.set(Array.isArray(l) ? l : [])).catch(() => undefined);
    }
  };
  const handleSelectBotDirectChat = async (bot: BotSummary) => {
    selectedBotId.set(bot.id); syncModelForBot(bot);
    const existing = findDirectThreadForBot(threads(), bot.id);
    clearDotIfAllowed(bot.id, existing?.id ?? null, "thread_opened");
    if (existing) { activeThreadId.set(existing.id); await loadMessages(existing.id); return; }
    await runAction("发起直聊失败", async (s) => {
      const created = await createBotThreadFull(s, { title: `与 ${bot.name} 直聊`, participant_bot_ids: [bot.id] });
      threads.update((prev) => [created, ...prev]);
      activeThreadId.set(created.id); messages.set([]);
    });
  };
  const applyPendingDeepLink = async (): Promise<boolean> => {
    const target = pendingDeepLink; if (!target) return false;
    pendingDeepLink = null;
    if (target.approvalId) highlightApprovalId.set(target.approvalId);
    if (target.messageId) highlightMessageId.set(target.messageId);
    let landed = false;
    if (target.threadId && threads().some((th) => th.id === target.threadId)) {
      activeThreadId.set(target.threadId); clearDotIfAllowed(target.botId, target.threadId, "thread_opened");
      await loadMessages(target.threadId); landed = true;
    }
    if (target.botId) {
      const matched = bots().find((b) => b.id === target.botId);
      selectedBotId.set(target.botId);
      if (matched && !landed) { await handleSelectBotDirectChat(matched); landed = true; }
      else if (matched) { syncModelForBot(matched); clearDotIfAllowed(matched.id, null, "thread_opened"); }
    }
    if (target.drawerTab) handleOpenDrawer(target.drawerTab);
    return landed;
  };
  const loadAll = async (opts?: { silent?: boolean }) => {
    const s = activeSpaceId(); if (!s) return;
    const { seq, signal: abortSignal } = loadAllGuard.next();
    if (!opts?.silent) { loading.set(true); loadError.set(null); }
    try {
      const [botsRes, threadsList, tasksList, triggersList, approvalsRes, modelsRes, skillsList] = await Promise.all([
        apiClient.listBots(s), apiClient.listBotThreads(s),
        apiClient.listBotTeamTasks(s).catch(() => [] as BotTeamTask[]),
        apiClient.listBotTriggers(s).catch(() => [] as BotTriggerDto[]),
        apiClient.listApprovals(s).catch(() => ({ approvals: [] as ApprovalItem[] })),
        apiClient.listGatewayModels().catch(() => ({ models: [] as GatewayModelItem[] })),
        listSpaceSkills(s, abortSignal).catch(() => [] as SpaceSkillSummary[]),
      ]);
      if (!loadAllGuard.isCurrent(seq)) return;
      const nextThreads = Array.isArray(threadsList) ? threadsList : [], nextModels = modelsRes.models ?? [];
      bots.set(botsRes.bots ?? []); threads.set(nextThreads);
      teamTasks.set(Array.isArray(tasksList) ? tasksList : []);
      triggers.set(Array.isArray(triggersList) ? triggersList : []);
      spaceApprovals.set(approvalsRes.approvals ?? []); gatewayModels.set(nextModels); spaceSkills.set(skillsList);

      const consumed = await applyPendingDeepLink();
      if (!loadAllGuard.isCurrent(seq)) return;
      if (!consumed) {
        const cur = activeThreadId();
        const valid = cur && nextThreads.some((th) => th.id === cur) ? cur : nextThreads[0]?.id ?? null;
        activeThreadId.set(valid);
        if (valid) await loadMessages(valid, { silent: opts?.silent }); else messages.set([]);
      }
      if (!loadAllGuard.isCurrent(seq)) return;
      const currentBot = selectedBot();
      if (currentBot) {
        selectedBotId.set(currentBot.id);
        void loadBotHarnessStatus(currentBot.id);
      }
      for (const b of bots()) {
        if (b.local_harness_binding && b.id !== currentBot?.id) {
          void loadBotHarnessStatus(b.id);
        }
      }
      syncModelForBot(currentBot, nextModels);
    } catch (err) {
      if (!isAbortError(err) && loadAllGuard.isCurrent(seq) && !opts?.silent) loadError.set(err instanceof Error ? err.message : "无法加载 AI 同事工作台数据");
    } finally { if (loadAllGuard.isCurrent(seq)) loading.set(false); }
  };

  effect(() => {
    const s = activeSpaceId(), tick = dataRefreshTick();
    if (s !== lastSpaceId) {
      lastSpaceId = s; lastRefreshTick = tick; disposeCoalescers();
      streamingDrafts.set({}); threadPreviews.set({}); runsByTriggerId.set({});
      harnessStatusByBotId.set({});
      draftByThreadId.set({}); queuedByThreadId.set({});
      highlightMessageId.set(null); highlightApprovalId.set(null);
      activeThreadId.set(null); selectedBotId.set(null);
      queueMicrotask(() => void loadAll()); return;
    }
    if (tick !== lastRefreshTick) {
      lastRefreshTick = tick;
      if (refreshThrottleTimer !== null) clearTimeout(refreshThrottleTimer);
      refreshThrottleTimer = setTimeout(() => { refreshThrottleTimer = null; void loadAll({ silent: true }); }, 300);
      return;
    }
    queueMicrotask(() => void loadAll());
  });

  const staleGcInterval = setInterval(() => {
    const prev = streamingDrafts(), pruned = pruneStaleDrafts(prev, Date.now(), 30_000);
    if (pruned !== prev) { streamingDrafts.set(pruned); withTid((tid) => void loadMessages(tid, { incremental: true, silent: true })); }
  }, 10_000);

  const stopBotEvents = subscribeBotEvent((ev) => {
    const curSpace = activeSpaceId();
    if (ev.payload.space_id && curSpace && ev.payload.space_id !== curSpace) return;
    if (ev.type === "bot_thinking_delta") {
      const tid = ev.payload.thread_id || ev.payload.room_id;
      if (!tid || !ev.payload.bot_id) return;
      if (ev.payload.done) {
        coalescers.get(draftKey(tid, ev.payload.bot_id))?.coalescer.flush();
        streamingDrafts.update((prev) => reduceDraftThinkingDelta(prev, { ...ev.payload, delta: "", done: true }));
      } else if (ev.payload.delta) {
        getOrCreateCoalescer({
          space_id: ev.payload.space_id || curSpace || "", thread_id: tid, bot_id: ev.payload.bot_id,
          bot_slug: ev.payload.bot_slug || "bot", bot_name: ev.payload.bot_name || ev.payload.bot_slug || "AI 同事",
          elapsed_ms: ev.payload.elapsed_ms,
        }).coalescer.pushThinking(ev.payload.delta);
      }
      return;
    }
    if (ev.type === "bot_reply_delta") {
      const tid = ev.payload.thread_id;
      if (!tid || !ev.payload.bot_id) return;
      const key = draftKey(tid, ev.payload.bot_id);
      if (ev.payload.done) {
        const entry = coalescers.get(key);
        entry?.coalescer.flush(); entry?.coalescer.dispose(); coalescers.delete(key);
        streamingDrafts.update((prev) => removeCompletedDraftsForThread(reduceDraftReplyDelta(prev, ev.payload), tid));
        if (tid === activeThreadId()) { scheduleIncrementalSync(tid); drainNextQueuedMessage(tid); }
      } else if (ev.payload.delta) {
        getOrCreateCoalescer({
          space_id: ev.payload.space_id || curSpace || "", thread_id: tid, bot_id: ev.payload.bot_id,
          bot_slug: ev.payload.bot_slug || "bot", bot_name: ev.payload.bot_name || ev.payload.bot_slug || "AI 同事",
        }).coalescer.pushText(ev.payload.delta);
      }
      return;
    }
    if (ev.type === "bot_tool_step") {
      streamingDrafts.update((prev) => reduceDraftToolStep(prev, ev.payload));
      if (ev.payload.approval_id) void loadApprovals();
      return;
    }
    if (ev.type === "bot_activity") {
      const tid = ev.payload.thread_id;
      if (tid && tid === activeThreadId()) { scheduleIncrementalSync(tid); clearDotIfAllowed(ev.payload.bot_id, tid, "thread_opened"); }
      if (ev.payload.attention_dot === "pending_approval") void loadApprovals();
    }
  });

  effect(() => {
    const params = activeRouteParams() as BotsRouteParams;
    if (params.openCreateBot) {
      const key = String(params.openCreateBotSeq ?? "1");
      if (key !== lastOpenCreateBotKey) { lastOpenCreateBotKey = key; createBotPresetId.set(null); createBotOpen.set(true); }
    }
    if (params.botId || params.threadId || params.drawerTab || params.approvalId || params.messageId) {
      pendingDeepLink = { botId: params.botId, threadId: params.threadId, drawerTab: params.drawerTab, approvalId: params.approvalId, messageId: params.messageId };
      if (!loading() && (bots().length > 0 || threads().length > 0)) queueMicrotask(() => void applyPendingDeepLink());
    }
  });
  effect(() => {
    const req = newItemRequest();
    if (req.route === "bots" && req.seq !== lastNewItemSeq) { lastNewItemSeq = req.seq; createBotPresetId.set(null); createBotOpen.set(true); }
  });

  const unbindModJ = keymap.bind("mod+j", () => {
    if (drawerMode() !== null) drawerMode.set(null);
    else if (selectedBot() || activeThread()) handleOpenDrawer("settings");
  });
  const unbindEsc = keymap.bind("escape", () => { if (drawerMode() !== null) drawerMode.set(null); });
  cleanup(() => {
    stopBotEvents(); unbindModJ(); unbindEsc(); clearInterval(staleGcInterval);
    if (incrementalSyncTimer !== null) clearTimeout(incrementalSyncTimer);
    if (refreshThrottleTimer !== null) clearTimeout(refreshThrottleTimer);
    disposeCoalescers(); loadAllGuard.abort(); messagesGuard.abort(); bindingsGuard.abort(); runsGuard.abort();
  });

  const handleSelectThread = (threadId: string) => {
    activeThreadId.set(threadId);
    const primaryBotId = threads().find((item) => item.id === threadId)?.participant_bot_ids[0] ?? null;
    if (primaryBotId) { selectedBotId.set(primaryBotId); syncModelForBot(bots().find((b) => b.id === primaryBotId) ?? null); }
    clearDotIfAllowed(primaryBotId, threadId, "thread_opened");
    void loadMessages(threadId);
  };
  const handleCreateBotWithBindings = async (payload: CreateBotPayloadWithHarness, bindingsPayload: BotPluginBindingInput[]) => {
    const s = activeSpaceId(); if (!s) return;
    const created = await createBotWithHarness(s, payload);
    bots.update((prev) => [created, ...prev]); selectedBotId.set(created.id);
    if (created.local_harness_binding) void loadBotHarnessStatus(created.id);
    if (bindingsPayload.length > 0) await apiClient.setBotBindings(s, created.id, bindingsPayload).catch(() => undefined);
    pushToast({ title: `已创建 AI 同事：${created.name}`, severity: "success" });
    await handleSelectBotDirectChat(created);
  };
  const handleCreateRoomFull = async (payload: CreateBotThreadRequest & { summarizer_bot_id?: string | null }) => {
    const s = activeSpaceId(); if (!s) return;
    const created = await createBotThreadFull(s, payload);
    threads.update((prev) => [created, ...prev]); activeThreadId.set(created.id); messages.set([]);
    pushToast({ title: `已创建协作房间：${created.title}`, severity: "success" });
  };
  const selectFallbackThread = (rest: BotThreadSummary[]) => {
    const nextTid = rest[0]?.id ?? null;
    activeThreadId.set(nextTid);
    if (nextTid) void loadMessages(nextTid); else messages.set([]);
  };
  const handleConfirmDanger = async () => {
    const target = dangerConfirm(), s = activeSpaceId();
    if (!target || !s || dangerBusy()) return;
    dangerBusy.set(true);
    try {
      if (target.kind === "bot") {
        await deleteBot(s, target.bot.id);
        const nextBots = bots().filter((b) => b.id !== target.bot.id);
        bots.set(nextBots); triggers.update((prev) => prev.filter((tr) => tr.bot_id !== target.bot.id));
        if (selectedBotId() === target.bot.id) selectedBotId.set(nextBots[0]?.id ?? null);
        const direct = findDirectThreadForBot(threads(), target.bot.id);
        if (direct && activeThreadId() === direct.id) { const rest = threads().filter((th) => th.id !== direct.id); threads.set(rest); selectFallbackThread(rest); }
        drawerMode.set(null); pushToast({ title: `已删除同事：${target.bot.name}`, severity: "neutral" });
      } else {
        await deleteBotThread(s, target.thread.id);
        const rest = threads().filter((th) => th.id !== target.thread.id);
        threads.set(rest); streamingDrafts.update((prev) => removeDraftsForThread(prev, target.thread.id));
        queuedByThreadId.update((prev) => clearThreadQueuedMessages(prev, target.thread.id));
        if (activeThreadId() === target.thread.id) selectFallbackThread(rest);
        pushToast({ title: `已删除群聊：${target.thread.title}`, severity: "neutral" });
      }
      dangerConfirm.set(null);
    } catch (err) { toastErr(target.kind === "bot" ? "删除同事失败" : "删除群聊失败", err); }
    finally { dangerBusy.set(false); }
  };

  const handleSelectModel = (model: GatewayModelItem) => {
    selectedModelId.set(model.id);
    recentModelIds.update((prev) => [model.id, ...prev.filter((id) => id !== model.id)].slice(0, 5));
    reasoningEffort.set(syncEffortForModel(model, reasoningEffort()));
    const th = activeThread(), bot = selectedBot(), s = activeSpaceId();
    if (s && bot && th && th.participant_bot_ids.length === 1) {
      void updateBotFull(s, bot.id, { model: model.id }).then((u) => {
        bots.update((l) => l.map((b) => (b.id === u.id ? u : b)));
        pushToast({ title: `已将 ${u.name} 默认模型切换为 ${model.display_name || model.id}`, severity: "neutral" });
      }).catch(() => undefined);
    }
  };
  const drainNextQueuedMessage = (threadId?: string | null) => {
    const tid = threadId ?? activeThreadId();
    if (!tid || sending()) return;
    const { item, queues } = dequeueThreadMessage(queuedByThreadId(), tid);
    if (!item) return;
    queuedByThreadId.set(queues);
    if (tid === activeThreadId()) queueMicrotask(() => void handleSendMessage(item.text));
  };
  const handleStopSending = () => {
    const tid = activeThreadId(), s = activeSpaceId();
    sending.set(false);
    if (!tid) return;
    disposeCoalescers(tid); streamingDrafts.update((prev) => removeDraftsForThread(prev, tid));
    if (s) void cancelBotThreadRun(s, tid).catch(() => ({ cancelled: false }));
  };
  const handleSendMessage = async (text: string) => {
    const trimmed = text.trim(), s = activeSpaceId();
    if (!trimmed || !s || sending()) return;
    let targetTid = activeThreadId();
    if (!targetTid) {
      const bot = selectedBot();
      try {
        const created = await createBotThreadFull(s, { title: bot ? `与 ${bot.name} 直聊` : "协作房间", participant_bot_ids: bot ? [bot.id] : [] });
        threads.update((prev) => [created, ...prev]); activeThreadId.set(created.id); targetTid = created.id;
      } catch (err) { toastErr("无法创建默认会话", err); return; }
    }
    const optId = `opt-${Date.now()}`;
    messages.update((prev) => [...prev, {
      id: optId, org_id: "", thread_id: targetTid!, sender_type: "user", sender_user_id: "me", sender_bot_id: null,
      content: trimmed, mentioned_bot_slugs: [], is_summary: false, rev: getMaxMessageRev(prev) + 1, created_at: new Date().toISOString(),
    }]);
    sending.set(true);
    try {
      const res = await postBotThreadMessageClean(s, targetTid, {
        content: trimmed, reasoning_effort: supportedEffortLevels().length > 0 ? reasoningEffort() : undefined,
      });
      const appended = [res.user_message, ...(res.dispatched_bot_replies ?? []), ...(res.summary_message ? [res.summary_message] : [])];
      messages.update((prev) => mergeIncrementalMessages(prev.filter((m) => m.id !== optId), appended));
      streamingDrafts.update((prev) => removeCompletedDraftsForThread(prev, targetTid!));
      const latest = appended[appended.length - 1];
      if (latest) threadPreviews.update((prev) => ({ ...prev, [targetTid!]: latest.content }));
    } catch (err) {
      messages.update((prev) => prev.filter((m) => m.id !== optId));
      draftByThreadId.update((prev) => setThreadDraft(prev, targetTid!, trimmed));
      toastErr("发送消息失败", err);
    } finally { sending.set(false); drainNextQueuedMessage(targetTid); }
  };
  const handleResendMessage = (msg: BotThreadMessage) => {
    if (sending()) return;
    if (msg.sender_type === "user") { void handleSendMessage(msg.content); return; }
    const list = messages();
    for (let i = list.findIndex((m) => m.id === msg.id) - 1; i >= 0; i -= 1) {
      if (list[i].sender_type === "user") { void handleSendMessage(list[i].content); return; }
    }
  };
  const handleDecideApproval = async (approval: ApprovalItem, decision: "approved" | "rejected") => {
    try {
      const updated = await apiClient.decideApproval(approval.id, decision);
      spaceApprovals.update((l) => l.map((a) => (a.id === approval.id ? { ...a, status: updated?.status ?? decision } : a)));
      clearApprovalNotification(approval.id);
      clearDotIfAllowed(selectedBot()?.id, approval.conversation_id ?? activeThreadId(), "approval_resolved");
      pushToast({ title: decision === "approved" ? "已批准操作" : "已驳回操作", description: approval.title, severity: decision === "approved" ? "success" : "neutral" });
    } catch (err) { toastErr("提交审批决定失败", err); }
  };

  const handleLoadTriggerRuns = async (triggerId: string) => {
    const s = activeSpaceId(); if (!s) return;
    const { seq } = runsGuard.next();
    loadingRunsId.set(triggerId);
    try {
      const list = await apiClient.listBotTriggerRuns(s, triggerId, 20);
      if (runsGuard.isCurrent(seq)) runsByTriggerId.update((prev) => ({ ...prev, [triggerId]: Array.isArray(list) ? list : [] }));
    } catch { if (runsGuard.isCurrent(seq)) runsByTriggerId.update((prev) => ({ ...prev, [triggerId]: [] })); }
    finally { if (runsGuard.isCurrent(seq) && loadingRunsId() === triggerId) loadingRunsId.set(null); }
  };
  const handleRunTrigger = async (triggerId: string, inputContext?: string): Promise<RunBotTriggerResponse | null> => {
    const s = activeSpaceId(); if (!s) return null;
    runningTriggerId.set(triggerId);
    try {
      const res = await runBotTriggerWithContext(s, triggerId, { source: "manual", ...(inputContext ? { input_context: inputContext } : {}) });
      triggers.update((prev) => prev.map((tr) => (tr.id === res.trigger.id ? res.trigger : tr)));
      runsByTriggerId.update((prev) => ({ ...prev, [triggerId]: [res.run, ...(prev[triggerId] ?? []).filter((r) => r.id !== res.run.id)] }));
      const posted = res.posted_messages ?? [];
      if (posted.length > 0) {
        const latest = posted[posted.length - 1];
        threadPreviews.update((prev) => ({ ...prev, [latest.thread_id]: latest.content }));
        if (activeThreadId() === latest.thread_id) messages.update((prev) => mergeIncrementalMessages(prev, posted));
        else if (!activeThreadId()) { activeThreadId.set(latest.thread_id); messages.set(posted); }
      } else if (res.run.thread_id && activeThreadId() === res.run.thread_id) {
        await loadMessages(res.run.thread_id, { incremental: true, silent: true });
      }
      pushToast({ title: `已试跑触发器：${res.trigger.name}`, description: posted.length > 0 ? "产出消息已同步至对话流" : res.run.summary, severity: res.run.status === "failed" ? "danger" : "success" });
      return res;
    } catch (err) { toastErr("试跑触发器失败", err); return null; }
    finally { if (runningTriggerId() === triggerId) runningTriggerId.set(null); }
  };

  return (
    <View testID="bots-view" class="flex-1 flex-row bg-background min-w-0">
      <BotsRosterSidebar
        bots={bots()} harnessStatusByBotId={harnessStatusByBotId()} threads={threads()} triggers={triggers()}
        activeThreadId={activeThreadId()} selectedBotId={selectedBot()?.id ?? null}
        threadPreviews={threadPreviews()} attentionDots={botAttentionDots()} streamingByKey={streamingRepliesByKey()}
        filter={rosterFilter()} onChangeFilter={(n) => rosterFilter.set(n)}
        searchQuery={rosterSearch()} onChangeSearch={(n) => rosterSearch.set(n)}
        onSelectThread={handleSelectThread} onSelectBot={(b) => void handleSelectBotDirectChat(b)}
        onOpenCreateBot={(p) => { createBotPresetId.set(p ?? null); createBotOpen.set(true); }}
        onOpenCreateRoom={() => createRoomOpen.set(true)}
        onRequestDeleteThread={(thread) => dangerConfirm.set({ kind: "thread", thread })}
      />
      <BotsStreamPane
        activeThread={activeThread()} selectedBot={selectedBot()} bots={bots()} participantBots={participantBots()}
        harnessStatusByBotId={harnessStatusByBotId()}
        messages={messages()} streamingReplies={activeStreamingReplies()} streamingDrafts={activeStreamingDrafts()}
        liveToolSteps={[]} threadApprovals={activeThreadApprovals()} gatewayModels={gatewayModels()}
        selectedModelId={selectedModelId()} recentModelIds={recentModelIds()} selectedModelLabel={selectedModelLabel()}
        contextWindow={selectedModel()?.context_window ?? 0} supportedEffortLevels={supportedEffortLevels()}
        reasoningEffort={reasoningEffort()} queuedMessages={activeQueuedMessages()} draftValue={activeDraftValue()}
        highlightMessageId={highlightMessageId()} highlightApprovalId={highlightApprovalId()}
        loading={loading()} loadError={loadError()} messagesLoading={messagesLoading()} sending={sending()}
        drawerMode={drawerMode()} onRetryLoad={() => void loadAll()}
        onCreateBot={() => { createBotPresetId.set(null); createBotOpen.set(true); }}
        onOpenDrawer={handleOpenDrawer} onSelectModel={handleSelectModel}
        onCycleEffort={() => { const s = supportedEffortLevels(); if (s.length > 0) reasoningEffort.set(cycleNextEffort(s, reasoningEffort())); }}
        onEnqueueMessage={(t) => withTid((tid) => queuedByThreadId.update((p) => enqueueThreadMessage(p, tid, t)))}
        onRemoveQueuedMessage={(id) => withTid((tid) => queuedByThreadId.update((p) => removeThreadQueuedMessage(p, tid, id)))}
        onClearQueued={() => withTid((tid) => queuedByThreadId.update((p) => clearThreadQueuedMessages(p, tid)))}
        onDraftChange={(v) => withTid((tid) => draftByThreadId.update((p) => setThreadDraft(p, tid, v)))}
        onResendMessage={handleResendMessage} onSendMessage={handleSendMessage}
        onStopSending={handleStopSending} onDecideApproval={handleDecideApproval}
      />
      <BotsDrawer
        mode={drawerMode()} bots={bots()} selectedBot={selectedBot()}
        harnessStatus={selectedBot() ? (harnessStatusByBotId()[selectedBot()!.id] ?? null) : null}
        harnessStatusLoading={harnessStatusLoading()}
        bindings={activeBindings()}
        bindingsLoading={bindingsLoading()} tasks={teamTasks()} triggers={triggers()}
        runsByTriggerId={runsByTriggerId()} loadingRunsId={loadingRunsId()} runningTriggerId={runningTriggerId()}
        triggerSaving={triggerSaving()} activeThreadId={activeThreadId()} threads={threads()}
        gatewayModels={gatewayModels()} spaceSkills={spaceSkills()}
        onChangeMode={handleOpenDrawer} onSelectBot={(id) => { selectedBotId.set(id); void loadBindings(id); void loadBotHarnessStatus(id); }}
        onSaveBotAndBindings={(id: string, _p: UpdateBotRequest, payload: BotPluginBindingInput[]) =>
          runAction("保存权限配置失败", async (s) => activeBindings.set(await apiClient.setBotBindings(s, id, payload)))}
        onSaveLocalHarness={handleSaveLocalHarness}
        onUpdateBotFull={(id: string, req: UpdateBotFullRequest) =>
          runAction("保存同事设定失败", async (s) => { const u = await updateBotFull(s, id, req); bots.update((l) => l.map((b) => (b.id === u.id ? { ...b, ...u } : b))); pushToast({ title: `已保存 ${u.name} 设定与权限`, severity: "success" }); })}
        onRequestDeleteBot={(bot) => dangerConfirm.set({ kind: "bot", bot })}
        onEvaluateAccess={(id, pluginId, capability) => activeSpaceId() ? evaluateBotPluginAccess(activeSpaceId(), id, { plugin_id: pluginId, capability }) : Promise.resolve({ allowed: false, hitl_required: false, reason: "未选择空间" })}
        onCreateTeamTask={(toBotId, title, threadId) =>
          runAction("派发任务失败", async (s) => { const c = await createBotTeamTaskFull(s, { to_bot_id: toBotId, title, thread_id: threadId ?? null }); teamTasks.update((p) => [c, ...p]); pushToast({ title: "已派发协作任务", severity: "success" }); })}
        onCreateTeamTaskFull={(req: CreateBotTeamTaskFullRequest) =>
          runAction("派发任务失败", async (s) => { const c = await createBotTeamTaskFull(s, req); teamTasks.update((p) => [c, ...p]); pushToast({ title: "已派发协作任务", severity: "success" }); })}
        onUpdateTeamTask={(taskId: string, req: UpdateBotTeamTaskRequest) =>
          runAction("更新任务状态失败", async (s) => { const u = await updateBotTeamTask(s, taskId, req); teamTasks.update((p) => p.map((t) => (t.id === u.id ? u : t))); pushToast({ title: "已更新协作任务状态", severity: "neutral" }); })}
        onCreateTrigger={(botId: string, req: CreateBotTriggerFullRequest) =>
          runTriggerMut("创建触发器失败", false, async (s) => { const c = await createBotTriggerFull(s, botId, req); triggers.update((p) => [c, ...p]); pushToast({ title: `已创建触发器：${c.name}`, severity: "success" }); return true; })}
        onUpdateTrigger={(triggerId: string, req: UpdateBotTriggerFullRequest) =>
          runTriggerMut("更新触发器失败", undefined, async (s) => { const u = await updateBotTriggerFull(s, triggerId, req); triggers.update((p) => p.map((tr) => (tr.id === u.id ? u : tr))); pushToast({ title: `已更新触发器：${u.name}`, severity: "success" }); })}
        onToggleTrigger={(triggerId: string, enabled: boolean) =>
          runTriggerMut("更新触发器失败", undefined, async (s) => { const u = await updateBotTriggerFull(s, triggerId, { enabled }); triggers.update((p) => p.map((tr) => (tr.id === u.id ? u : tr))); pushToast({ title: enabled ? `已启用触发器：${u.name}` : `已停用触发器：${u.name}`, severity: "neutral" }); })}
        onDeleteTrigger={(triggerId: string) =>
          runTriggerMut("删除触发器失败", undefined, async (s) => { await apiClient.deleteBotTrigger(s, triggerId); triggers.update((p) => p.filter((tr) => tr.id !== triggerId)); pushToast({ title: "已删除触发器", severity: "neutral" }); })}
        onRunTrigger={(id) => handleRunTrigger(id)}
        onRunTriggerWithContext={async (id, ctx) => { await handleRunTrigger(id, ctx); }}
        onLoadTriggerRuns={handleLoadTriggerRuns} onJumpToThread={handleSelectThread}
        onJumpToMessage={(tid, mid) => { activeThreadId.set(tid); highlightMessageId.set(null); void loadMessages(tid).then(() => highlightMessageId.set(mid)); }}
        onClose={() => drawerMode.set(null)}
      />
      <CreateBotDialog
        open={createBotOpen()} gatewayModels={gatewayModels()} initialPresetId={createBotPresetId()}
        onClose={() => createBotOpen.set(false)}
        onCreate={(req) => handleCreateBotWithBindings(req, [])} onCreateWithBindings={handleCreateBotWithBindings}
      />
      <CreateRoomDialog
        open={createRoomOpen()} bots={bots()} onClose={() => createRoomOpen.set(false)}
        onCreate={handleCreateRoomFull} onSubmitFull={handleCreateRoomFull}
      />
      <ConfirmDangerDialog
        open={dangerConfirm() !== null}
        title={dangerConfirm()?.kind === "bot" ? `删除同事「${(dangerConfirm() as { kind: "bot"; bot: BotSummary }).bot.name}」` : dangerConfirm()?.kind === "thread" ? `删除群聊「${(dangerConfirm() as { kind: "thread"; thread: BotThreadSummary }).thread.title}」` : ""}
        description={dangerConfirm()?.kind === "bot" ? "删除后该同事的所有值班触发器将停止运行，历史消息仍保留在房间中，此操作不可撤销。" : "删除后该协作群聊及消息记录将被移除，此操作不可撤销。"}
        confirmLabel={dangerConfirm()?.kind === "bot" ? "确认删除同事" : "确认删除群聊"}
        busy={dangerBusy()} onCancel={() => dangerConfirm.set(null)} onConfirm={handleConfirmDanger}
      />
    </View>
  );
}
