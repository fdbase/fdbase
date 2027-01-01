/**
 * BotsView — Unified orchestrator for AI Colleagues & Collaborative Rooms (`core.bots`):
 * - Native `<ResizablePanelGroup>` split-pane with magnetic snap-collapse <148px & per-space
 *   persisted width (`ZC-17`) wrapping `BotsRosterSidebar` (strict 1:1 vs group separation,
 *   Three Dots discipline, filters, zero-colleague onboarding)
 * - Scroll-aware `createDeltaCoalescer` (16ms at bottom / 80ms away-from-bottom) (`ZC-02`) +
 *   per-bot isolated `BotStreamingDraftMap` & incremental `since_rev` message sync
 * - Real `AbortController` `onStopSending` stopping generation within <200ms while preserving
 *   interrupted partial text (`ZC-06`/`ZC-29`)
 * - Live-only entrance guard (`ZC-14`), context tokens + `/compact` (`ZC-16`), Space `@` refs (`ZC-07`),
 *   SSE reconnect & 429/Auth/Quota inline recovery (`ZC-29`), PG17 Providers/MCP/MemoryHub (`ZC-22`/`ZC-32`),
 *   deep-link `{ botId, threadId, drawerTab, approvalId, messageId }`, and `ConfirmDangerDialog`
 */
import { cleanup, computed, effect, type JSX, keymap, signal, View } from "nsh";
import {
  ResizablePanel,
  ResizablePanelGroup,
  type ResizeHandleContext,
} from "nsh/base";
import { apiClient } from "../lib/api";
import { t } from "../lib/i18n";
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
  subscribeBotEvent,
} from "../lib/store";
import type {
  ApprovalItem,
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
  GatewayModelItem,
  McpServerSummary,
  ProviderSummary,
  ReasoningEffortLevel,
  RouteParams,
  RunBotTriggerResponse,
  SettingsSection,
  UpdateBotRequest,
  WorkspaceNode,
} from "../lib/types";
import { animateLayout } from "../ui";
import type { WorkspaceRefItem } from "./agent/chatWorkspaceRefs";
import type { ComposerAttachment } from "./agent/composerAttachments";
import type { ComposerSendPayloadMeta } from "./agent/ZCodeComposer";
import {
  createDeltaCoalescer,
  cycleNextEffort,
  type DeltaCoalescer,
  getSupportedEffortLevels,
  resolveDefaultGatewayModel,
  syncEffortForModel,
} from "./agent/zcodeChatModel";
import { ConfirmDangerDialog, CreateBotDialog, CreateRoomDialog } from "./bots/BotsDialogs";
import { BotsDrawer, type BotsDrawerMode, type BotsDrawerTab } from "./bots/BotsDrawer";
import { BotsRosterSidebar, type BotsRosterFilter } from "./bots/BotsRosterSidebar";
import { BotsStreamPane } from "./bots/BotsStreamPane";
import {
  cancelBotThreadRun,
  createBotTeamTaskFull,
  createBotThreadFull,
  createBotTriggerFull,
  deleteBot,
  deleteBotThread,
  evaluateBotPluginAccess,
  listBotThreadMessagesSinceRev,
  listSpaceSkills,
  postBotThreadMessageClean,
  runBotTriggerWithContext,
  serializeComposerAttachmentsForBot,
  type CreateBotTeamTaskFullRequest,
  type CreateBotTriggerFullRequest,
  type SpaceSkillSummary,
  type UpdateBotFullRequest,
  type UpdateBotTeamTaskRequest,
  type UpdateBotTriggerFullRequest,
  updateBotFull,
  updateBotTeamTask,
  updateBotTriggerFull,
} from "./bots/botsApiExt";
import {
  type BotComputeNodeOption,
  type BotHarnessStatus,
  type BotRolePreset,
  type BotSummaryWithHarness,
  type CreateBotPayloadWithHarness,
  createBotWithHarness,
  fetchBotHarnessStatus,
  findDirectThreadForBot,
  type LocalHarnessBinding,
  mergeComputeNodeOptions,
  updateBotHarnessBinding,
} from "./bots/botsData";
import {
  BOTS_MAIN_MIN_WIDTH,
  BOTS_ROSTER_DEFAULT_WIDTH,
  BOTS_ROSTER_DRAG_MIN_WIDTH,
  BOTS_ROSTER_EXPLICIT_TRANSITION_MS,
  BOTS_ROSTER_MAX_WIDTH,
  type BotsStreamErrorState,
  buildCompactedThreadPrompt,
  classifyBotsError,
  createLiveMessageTracker,
  estimateBotThreadTokens,
  loadBotsLayout,
  resolveBotsRosterResize,
  saveBotsLayout,
} from "./bots/botsHelpers";
import {
  type AttentionClearReason,
  type BotStreamingDraft,
  type BotStreamingDraftMap,
  clearThreadQueuedMessages,
  createRequestGuard,
  dequeueThreadMessage,
  draftKey,
  enqueueThreadMessage,
  getMaxMessageRev,
  getThreadDraft,
  mergeIncrementalMessages,
  pruneStaleDrafts,
  reduceDraftReplyDelta,
  reduceDraftThinkingDelta,
  reduceDraftToolStep,
  removeCompletedDraftsForThread,
  removeDraftsForThread,
  removeThreadQueuedMessage,
  setThreadDraft,
  shouldClearBotAttentionDot,
  type ThreadQueuedMessage,
} from "./bots/botsRealtimeState";
import {
  extractApprovalIdsFromContent,
  type FileLineLinkRef,
  type SaveCodeAsPagePayload,
} from "./bots/MessageRichBlocks";

type BotsRouteParams = RouteParams & {
  drawerTab?: BotsDrawerTab;
  approvalId?: string;
  messageId?: string;
  openCreateBotSeq?: number | string;
};
type DangerConfirmState =
  | { kind: "bot"; bot: BotSummary }
  | { kind: "thread"; thread: BotThreadSummary }
  | null;
type PendingDeepLink = {
  botId?: string;
  threadId?: string;
  drawerTab?: BotsDrawerTab;
  approvalId?: string;
  messageId?: string;
};
interface CoalescerEntry {
  coalescer: DeltaCoalescer;
  thread_id: string;
  bot_id: string;
  bot_slug: string;
  bot_name: string;
  space_id: string;
  elapsed_ms?: number;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isAbortError = (err: unknown) => err instanceof Error && err.name === "AbortError";
const toLegacyReply = (d: BotStreamingDraft) => ({
  ...d,
  updated_at: new Date(d.updated_at).toISOString(),
});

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
  const spaceSkills = signal<SpaceSkillSummary[]>([]);
  const spaceNodes = signal<WorkspaceNode[]>([]);
  const providers = signal<ProviderSummary[]>([]);
  const providersLoaded = signal(false);
  const mcpServers = signal<McpServerSummary[]>([]);

  const streamingDrafts = signal<BotStreamingDraftMap>({});
  const draftByThreadId = signal<Record<string, string>>({});
  const queuedByThreadId = signal<Record<string, ThreadQueuedMessage[]>>({});
  const queuePaused = signal(false);
  const attachments = signal<ComposerAttachment[]>([]);
  const contextCompacting = signal(false);
  const highlightMessageId = signal<string | null>(null);
  const highlightApprovalId = signal<string | null>(null);

  const sseStatus = signal<"connected" | "reconnecting" | "offline">("connected");
  const sseAttempt = signal(0);
  const streamError = signal<BotsStreamErrorState | null>(null);
  const partialInterrupted = signal(false);
  const partialContent = signal<string | null>(null);

  const gatewayModels = signal<GatewayModelItem[]>([]);
  const selectedModelId = signal<string | null>(null);
  const explicitModelOverride = signal<string | null>(null);
  const recentModelIds = signal<string[]>([]);
  const reasoningEffort = signal<ReasoningEffortLevel>("medium");
  const harnessStatusLoading = signal(false);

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
  const rosterFilter = signal<BotsRosterFilter>("all");
  const rosterSearch = signal("");
  const createBotOpen = signal(false);
  const createBotPresetId = signal<BotRolePreset["id"] | null>(null);
  const createRoomOpen = signal(false);
  const dangerConfirm = signal<DangerConfirmState>(null);
  const dangerBusy = signal(false);

  const loadAllGuard = createRequestGuard();
  const messagesGuard = createRequestGuard();
  const bindingsGuard = createRequestGuard();
  const runsGuard = createRequestGuard();
  const coalescers = new Map<string, CoalescerEntry>();

  let awayFromBottom = false;
  let activeSendAbort: AbortController | null = null;
  let lastAttemptedSend: { text: string; meta?: ComposerSendPayloadMeta } | null = null;
  let incrementalSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSpaceId = activeSpaceId();
  let lastRefreshTick = dataRefreshTick();
  let lastNewItemSeq = newItemRequest().seq;
  let lastOpenCreateBotKey: string | null = null;
  let pendingDeepLink: PendingDeepLink | null = null;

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

  const activeThread = computed(
    () => threads().find((th) => th.id === activeThreadId()) ?? null,
  );
  const selectedBot = computed<BotSummaryWithHarness | null>(() => {
    const id = selectedBotId();
    if (id) {
      const exact = bots().find((b) => b.id === id);
      if (exact) return exact;
    }
    const firstId = activeThread()?.participant_bot_ids[0];
    return (firstId ? bots().find((b) => b.id === firstId) : undefined) ?? bots()[0] ?? null;
  });
  const participantBots = computed<BotSummaryWithHarness[]>(() => {
    const th = activeThread();
    if (!th) return [];
    const byId = new Map(bots().map((b) => [b.id, b]));
    return th.participant_bot_ids
      .map((id) => byId.get(id))
      .filter((b): b is BotSummaryWithHarness => Boolean(b));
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
  const activeDraftValue = computed(() =>
    activeThreadId() ? getThreadDraft(draftByThreadId(), activeThreadId()!) : "",
  );
  const activeQueuedMessages = computed(() =>
    activeThreadId() ? (queuedByThreadId()[activeThreadId()!] ?? []) : [],
  );
  const availableComputeNodes = computed<BotComputeNodeOption[]>(() => {
    const collected: BotComputeNodeOption[] = [];
    for (const status of Object.values(harnessStatusByBotId())) {
      if (Array.isArray(status.available_nodes)) {
        collected.push(...status.available_nodes);
      }
    }
    return mergeComputeNodeOptions(collected);
  });
  const selectedModel = computed(() =>
    selectedModelId() ? gatewayModels().find((m) => m.id === selectedModelId()) ?? null : null,
  );
  const supportedEffortLevels = computed<ReasoningEffortLevel[]>(() => {
    const m = selectedModel();
    return m
      ? getSupportedEffortLevels(m)
      : gatewayModels().length > 0
        ? []
        : ["off", "low", "medium", "high"];
  });
  const selectedModelLabel = computed(
    () => selectedModel()?.display_name || selectedModel()?.id || selectedBot()?.model || "默认模型",
  );
  const contextUsedTokens = computed<number>(() =>
    estimateBotThreadTokens(messages(), activeStreamingReplies()),
  );
  const activeThreadApprovals = computed<ApprovalItem[]>(() => {
    const tid = activeThreadId();
    if (!tid) return [];
    const ids = new Set<string>();
    for (const msg of messages()) {
      for (const id of extractApprovalIdsFromContent(msg.content)) ids.add(id);
    }
    for (const d of activeStreamingDrafts()) {
      for (const s of d.steps) if (s.approvalId) ids.add(s.approvalId);
    }
    return spaceApprovals().filter(
      (a) => ids.has(a.id) || (a.conversation_id === tid && a.status === "pending"),
    );
  });

  const toastErr = (title: string, err: unknown) =>
    pushToast({ title, description: errText(err), severity: "danger" });
  const withTid = (fn: (tid: string) => void) => {
    const tid = activeThreadId();
    if (tid) fn(tid);
  };
  const runAction = async (errTitle: string, fn: (spaceId: string) => Promise<void>) => {
    const s = activeSpaceId();
    if (!s) return;
    try {
      await fn(s);
    } catch (err) {
      toastErr(errTitle, err);
    }
  };
  const runTriggerMut = async <T,>(
    errTitle: string,
    fallback: T,
    fn: (spaceId: string) => Promise<T>,
  ): Promise<T> => {
    const s = activeSpaceId();
    if (!s) return fallback;
    triggerSaving.set(true);
    try {
      return await fn(s);
    } catch (err) {
      toastErr(errTitle, err);
      return fallback;
    } finally {
      triggerSaving.set(false);
    }
  };
  const clearDotIfAllowed = (
    botId: string | null | undefined,
    threadId: string | null | undefined,
    reason: AttentionClearReason,
  ) => {
    const dots = botAttentionDots();
    const cb = botId && shouldClearBotAttentionDot(dots[botId], reason) ? botId : null;
    const ct = threadId && shouldClearBotAttentionDot(dots[threadId], reason) ? threadId : null;
    if (cb || ct) clearBotAttentionDot(cb, ct);
  };
  const syncModelForBot = (bot: BotSummary | null, models = gatewayModels()) => {
    explicitModelOverride.set(null);
    if (models.length === 0) return;
    const resolved =
      (bot?.model ? models.find((m) => m.id === bot.model) : null) ??
      (selectedModelId() ? models.find((m) => m.id === selectedModelId()) : null) ??
      resolveDefaultGatewayModel(models);
    if (resolved) {
      selectedModelId.set(resolved.id);
      reasoningEffort.set(syncEffortForModel(resolved, reasoningEffort()));
    }
  };

  const setAwayFromBottom = (away: boolean) => {
    awayFromBottom = away;
    for (const entry of coalescers.values()) {
      entry.coalescer.setAwayFromBottom(away);
    }
  };

  const disposeCoalescers = (threadId?: string) => {
    for (const [k, e] of coalescers.entries()) {
      if (threadId && e.thread_id !== threadId) continue;
      e.coalescer.flush();
      e.coalescer.dispose();
      coalescers.delete(k);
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
      coalescer: createDeltaCoalescer(
        ({ text, thinking }) => {
          if (thinking) {
            streamingDrafts.update((prev) =>
              reduceDraftThinkingDelta(prev, {
                space_id: entry.space_id,
                room_id: entry.thread_id,
                thread_id: entry.thread_id,
                bot_id: entry.bot_id,
                bot_slug: entry.bot_slug,
                bot_name: entry.bot_name,
                delta: thinking,
                done: false,
                elapsed_ms: entry.elapsed_ms,
              }),
            );
          }
          if (text) {
            streamingDrafts.update((prev) =>
              reduceDraftReplyDelta(prev, {
                space_id: entry.space_id,
                thread_id: entry.thread_id,
                bot_id: entry.bot_id,
                bot_slug: entry.bot_slug,
                bot_name: entry.bot_name,
                delta: text,
                done: false,
              }),
            );
          }
        },
        { windowMs: 16, awayWindowMs: 80 },
      ),
    };
    entry.coalescer.setAwayFromBottom(awayFromBottom);
    coalescers.set(key, entry);
    return entry;
  };

  const loadApprovals = async () => {
    const s = activeSpaceId();
    if (s) {
      await apiClient
        .listApprovals(s)
        .then((r) => spaceApprovals.set(r.approvals ?? []))
        .catch(() => undefined);
    }
  };

  const loadMessages = async (
    threadId: string,
    opts?: { incremental?: boolean; silent?: boolean },
  ) => {
    const s = activeSpaceId();
    if (!s) return;
    const { seq, signal: abortSignal } = messagesGuard.next();
    const inc = Boolean(opts?.incremental && activeThreadId() === threadId);
    if (!opts?.silent) messagesLoading.set(true);
    try {
      const list = await listBotThreadMessagesSinceRev(
        s,
        threadId,
        inc ? getMaxMessageRev(messages()) : undefined,
        abortSignal,
      );
      if (!messagesGuard.isCurrent(seq)) return;
      const merged =
        inc && activeThreadId() === threadId
          ? mergeIncrementalMessages(messages(), list)
          : list;
      if (activeThreadId() === threadId) {
        if (!inc) {
          liveTracker.seedHistorical(merged.map((m) => m.id));
        } else {
          for (const m of list) liveTracker.markLive(m.id);
        }
        messages.set(merged);
        streamingDrafts.update((prev) => removeCompletedDraftsForThread(prev, threadId));
      }
      const last = merged[merged.length - 1];
      if (last) threadPreviews.update((prev) => ({ ...prev, [threadId]: last.content }));
    } catch (err) {
      if (!isAbortError(err) && messagesGuard.isCurrent(seq) && !opts?.silent) {
        toastErr("加载房间消息失败", err);
      }
    } finally {
      if (messagesGuard.isCurrent(seq)) messagesLoading.set(false);
    }
  };

  const scheduleIncrementalSync = (threadId: string) => {
    if (incrementalSyncTimer !== null) clearTimeout(incrementalSyncTimer);
    incrementalSyncTimer = setTimeout(() => {
      incrementalSyncTimer = null;
      if (activeThreadId() === threadId) {
        void loadMessages(threadId, { incremental: true, silent: true });
      }
    }, 120);
  };

  const loadBindings = async (botId: string) => {
    const s = activeSpaceId();
    if (!s) return;
    const { seq } = bindingsGuard.next();
    bindingsLoading.set(true);
    try {
      const list = await apiClient.listBotBindings(s, botId);
      if (bindingsGuard.isCurrent(seq) && selectedBot()?.id === botId) {
        activeBindings.set(list);
      }
    } catch {
      if (bindingsGuard.isCurrent(seq)) activeBindings.set([]);
    } finally {
      if (bindingsGuard.isCurrent(seq)) bindingsLoading.set(false);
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
        const nextBinding = status.local_harness_binding ?? null;
        const nextBindingKey = JSON.stringify(nextBinding);
        const existing = bots().find((b) => b.id === botId);
        if (existing && JSON.stringify(existing.local_harness_binding ?? null) !== nextBindingKey) {
          bots.update((list) =>
            list.map((b) =>
              b.id === botId ? { ...b, local_harness_binding: nextBinding } : b,
            ),
          );
        }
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
    const s = activeSpaceId();
    const bot = selectedBot();
    if (mode === "settings") {
      if (bot) {
        selectedBotId.set(bot.id);
        void loadBindings(bot.id);
        void loadBotHarnessStatus(bot.id);
      }
      if (s) void listSpaceSkills(s).then((l) => spaceSkills.set(l)).catch(() => undefined);
    } else if (mode === "triggers") {
      if (bot) {
        selectedBotId.set(bot.id);
        void loadBindings(bot.id);
      }
      if (s) {
        void apiClient
          .listBotTriggers(s)
          .then((l) => triggers.set(Array.isArray(l) ? l : []))
          .catch(() => undefined);
      }
    } else if (mode === "tasks" && s) {
      void apiClient
        .listBotTeamTasks(s)
        .then((l) => teamTasks.set(Array.isArray(l) ? l : []))
        .catch(() => undefined);
    }
  };

  const handleOpenSettings = (section: SettingsSection) => {
    drawerMode.set(null);
    navigate("settings", { settingsSection: section });
  };

  const handleSelectBotDirectChat = async (bot: BotSummary) => {
    selectedBotId.set(bot.id);
    syncModelForBot(bot);
    streamError.set(null);
    partialInterrupted.set(false);
    partialContent.set(null);
    const existing = findDirectThreadForBot(threads(), bot.id);
    clearDotIfAllowed(bot.id, existing?.id ?? null, "thread_opened");
    if (existing) {
      activeThreadId.set(existing.id);
      persistCurrentLayout(existing.id);
      await loadMessages(existing.id);
      return;
    }
    await runAction("发起直聊失败", async (s) => {
      const created = await createBotThreadFull(s, {
        title: `与 ${bot.name} 直聊`,
        participant_bot_ids: [bot.id],
      });
      threads.update((prev) => [created, ...prev]);
      activeThreadId.set(created.id);
      messages.set([]);
      persistCurrentLayout(created.id);
    });
  };

  const applyPendingDeepLink = async (): Promise<boolean> => {
    const target = pendingDeepLink;
    if (!target) return false;
    pendingDeepLink = null;
    if (target.approvalId) highlightApprovalId.set(target.approvalId);
    if (target.messageId) highlightMessageId.set(target.messageId);
    let landed = false;
    if (target.threadId && threads().some((th) => th.id === target.threadId)) {
      activeThreadId.set(target.threadId);
      clearDotIfAllowed(target.botId, target.threadId, "thread_opened");
      await loadMessages(target.threadId);
      landed = true;
    }
    if (target.botId) {
      const matched = bots().find((b) => b.id === target.botId);
      selectedBotId.set(target.botId);
      if (matched && !landed) {
        await handleSelectBotDirectChat(matched);
        landed = true;
      } else if (matched) {
        syncModelForBot(matched);
        clearDotIfAllowed(matched.id, null, "thread_opened");
      }
    }
    if (target.drawerTab) handleOpenDrawer(target.drawerTab);
    return landed;
  };

  const loadAll = async (opts?: { silent?: boolean }) => {
    const s = activeSpaceId();
    if (!s) return;
    const { seq, signal: abortSignal } = loadAllGuard.next();
    if (!opts?.silent) {
      loading.set(true);
      loadError.set(null);
    }

    if (loadedLayoutSpaceId !== s) {
      loadedLayoutSpaceId = s;
      const saved = loadBotsLayout(s);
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
        skillsList,
        providersRes,
        mcpList,
        wsNodesRes,
      ] = await Promise.all([
        apiClient.listBots(s),
        apiClient.listBotThreads(s),
        apiClient.listBotTeamTasks(s).catch(() => [] as BotTeamTask[]),
        apiClient.listBotTriggers(s).catch(() => [] as BotTriggerDto[]),
        apiClient.listApprovals(s).catch(() => ({ approvals: [] as ApprovalItem[] })),
        apiClient.listGatewayModels().catch(() => ({ models: [] as GatewayModelItem[] })),
        listSpaceSkills(s, abortSignal).catch(() => [] as SpaceSkillSummary[]),
        apiClient
          .listProviders()
          .then((list) => ({ ok: true as const, list }))
          .catch(() => ({ ok: false as const, list: [] as ProviderSummary[] })),
        apiClient.listMcpServers(s).catch(() => [] as McpServerSummary[]),
        apiClient.listWorkspaceNodes(s).catch(() => ({ nodes: [] as WorkspaceNode[] })),
      ]);
      if (!loadAllGuard.isCurrent(seq)) return;

      const nextThreads = Array.isArray(threadsList) ? threadsList : [];
      const nextModels = modelsRes.models ?? [];
      bots.set(botsRes.bots ?? []);
      threads.set(nextThreads);
      teamTasks.set(Array.isArray(tasksList) ? tasksList : []);
      triggers.set(Array.isArray(triggersList) ? triggersList : []);
      spaceApprovals.set(approvalsRes.approvals ?? []);
      gatewayModels.set(nextModels);
      spaceSkills.set(skillsList);
      providers.set(Array.isArray(providersRes.list) ? providersRes.list : []);
      providersLoaded.set(providersRes.ok);
      mcpServers.set(Array.isArray(mcpList) ? mcpList : []);
      spaceNodes.set(wsNodesRes.nodes ?? []);

      const consumed = await applyPendingDeepLink();
      if (!loadAllGuard.isCurrent(seq)) return;
      if (!consumed) {
        const cur = activeThreadId();
        const savedLayout = loadBotsLayout(s);
        const valid =
          cur && nextThreads.some((th) => th.id === cur)
            ? cur
            : savedLayout.lastThreadId &&
                nextThreads.some((th) => th.id === savedLayout.lastThreadId)
              ? savedLayout.lastThreadId
              : nextThreads[0]?.id ?? null;
        activeThreadId.set(valid);
        if (valid) await loadMessages(valid, { silent: opts?.silent });
        else messages.set([]);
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
      if (!isAbortError(err) && loadAllGuard.isCurrent(seq) && !opts?.silent) {
        loadError.set(
          err instanceof Error ? err.message : "无法加载 AI 同事工作台数据",
        );
      }
    } finally {
      if (loadAllGuard.isCurrent(seq)) loading.set(false);
    }
  };

  effect(() => {
    const s = activeSpaceId();
    const tick = dataRefreshTick();
    if (s !== lastSpaceId) {
      lastSpaceId = s;
      lastRefreshTick = tick;
      disposeCoalescers();
      streamingDrafts.set({});
      threadPreviews.set({});
      runsByTriggerId.set({});
      harnessStatusByBotId.set({});
      draftByThreadId.set({});
      queuedByThreadId.set({});
      highlightMessageId.set(null);
      highlightApprovalId.set(null);
      streamError.set(null);
      partialInterrupted.set(false);
      partialContent.set(null);
      activeThreadId.set(null);
      selectedBotId.set(null);
      queueMicrotask(() => void loadAll());
      return;
    }
    if (tick !== lastRefreshTick) {
      lastRefreshTick = tick;
      if (refreshThrottleTimer !== null) clearTimeout(refreshThrottleTimer);
      refreshThrottleTimer = setTimeout(() => {
        refreshThrottleTimer = null;
        void loadAll({ silent: true });
      }, 300);
      return;
    }
    queueMicrotask(() => void loadAll());
  });

  const staleGcInterval = setInterval(() => {
    const prev = streamingDrafts();
    const pruned = pruneStaleDrafts(prev, Date.now(), 30_000);
    if (pruned !== prev) {
      streamingDrafts.set(pruned);
      withTid((tid) => void loadMessages(tid, { incremental: true, silent: true }));
    }
  }, 10_000);

  const stopBotEvents = subscribeBotEvent((ev) => {
    const curSpace = activeSpaceId();
    if (ev.payload.space_id && curSpace && ev.payload.space_id !== curSpace) return;

    // ZC-29: SSE disconnect / reconnect transitions via bot_activity
    if (ev.type === "bot_activity") {
      if (ev.payload.action === "sse_reconnecting") {
        sseStatus.set("reconnecting");
        sseAttempt.update((n) => n + 1);
        return;
      }
      if (ev.payload.action === "sse_offline") {
        sseStatus.set("offline");
        return;
      }
    }

    if (sseStatus() !== "connected") {
      sseStatus.set("connected");
      sseAttempt.set(0);
    }

    if (ev.type === "bot_thinking_delta") {
      const tid = ev.payload.thread_id || ev.payload.room_id;
      if (!tid || !ev.payload.bot_id) return;
      if (ev.payload.done) {
        coalescers.get(draftKey(tid, ev.payload.bot_id))?.coalescer.flush();
        streamingDrafts.update((prev) =>
          reduceDraftThinkingDelta(prev, { ...ev.payload, delta: "", done: true }),
        );
      } else if (ev.payload.delta) {
        getOrCreateCoalescer({
          space_id: ev.payload.space_id || curSpace || "",
          thread_id: tid,
          bot_id: ev.payload.bot_id,
          bot_slug: ev.payload.bot_slug || "bot",
          bot_name: ev.payload.bot_name || ev.payload.bot_slug || "AI 同事",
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
        entry?.coalescer.flush();
        entry?.coalescer.dispose();
        coalescers.delete(key);
        streamingDrafts.update((prev) =>
          removeCompletedDraftsForThread(reduceDraftReplyDelta(prev, ev.payload), tid),
        );
        if (tid === activeThreadId()) {
          scheduleIncrementalSync(tid);
          drainNextQueuedMessage(tid);
        }
      } else if (ev.payload.delta) {
        getOrCreateCoalescer({
          space_id: ev.payload.space_id || curSpace || "",
          thread_id: tid,
          bot_id: ev.payload.bot_id,
          bot_slug: ev.payload.bot_slug || "bot",
          bot_name: ev.payload.bot_name || ev.payload.bot_slug || "AI 同事",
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
      if (tid && tid === activeThreadId()) {
        scheduleIncrementalSync(tid);
        clearDotIfAllowed(ev.payload.bot_id, tid, "thread_opened");
      }
      if (ev.payload.attention_dot === "pending_approval") void loadApprovals();
    }
  });

  effect(() => {
    const params = activeRouteParams() as BotsRouteParams;
    if (params.openCreateBot) {
      const key = String(params.openCreateBotSeq ?? "1");
      if (key !== lastOpenCreateBotKey) {
        lastOpenCreateBotKey = key;
        createBotPresetId.set(null);
        createBotOpen.set(true);
      }
    }
    if (
      params.botId ||
      params.threadId ||
      params.drawerTab ||
      params.approvalId ||
      params.messageId
    ) {
      pendingDeepLink = {
        botId: params.botId,
        threadId: params.threadId,
        drawerTab: params.drawerTab,
        approvalId: params.approvalId,
        messageId: params.messageId,
      };
      if (!loading() && (bots().length > 0 || threads().length > 0)) {
        queueMicrotask(() => void applyPendingDeepLink());
      }
    }
  });

  effect(() => {
    const req = newItemRequest();
    if (req.route === "bots" && req.seq !== lastNewItemSeq) {
      lastNewItemSeq = req.seq;
      createBotPresetId.set(null);
      createBotOpen.set(true);
    }
  });

  const unbindModJ = keymap.bind("mod+j", () => {
    if (drawerMode() !== null) drawerMode.set(null);
    else if (selectedBot() || activeThread()) handleOpenDrawer("settings");
  });
  const unbindEsc = keymap.bind("escape", () => {
    if (drawerMode() !== null) drawerMode.set(null);
  });

  cleanup(() => {
    stopBotEvents();
    unbindModJ();
    unbindEsc();
    clearInterval(staleGcInterval);
    if (incrementalSyncTimer !== null) clearTimeout(incrementalSyncTimer);
    if (refreshThrottleTimer !== null) clearTimeout(refreshThrottleTimer);
    activeSendAbort?.abort();
    activeSendAbort = null;
    disposeCoalescers();
    loadAllGuard.abort();
    messagesGuard.abort();
    bindingsGuard.abort();
    runsGuard.abort();
  });

  const handleSelectThread = (threadId: string) => {
    disposeCoalescers(activeThreadId() ?? undefined);
    activeThreadId.set(threadId);
    streamError.set(null);
    partialInterrupted.set(false);
    partialContent.set(null);
    const primaryBotId =
      threads().find((item) => item.id === threadId)?.participant_bot_ids[0] ?? null;
    if (primaryBotId) {
      selectedBotId.set(primaryBotId);
      syncModelForBot(bots().find((b) => b.id === primaryBotId) ?? null);
    }
    clearDotIfAllowed(primaryBotId, threadId, "thread_opened");
    persistCurrentLayout(threadId);
    void loadMessages(threadId);
  };
  const handleCreateBotWithBindings = async (
    payload: CreateBotPayloadWithHarness,
    bindingsPayload: BotPluginBindingInput[],
  ) => {
    const s = activeSpaceId();
    if (!s) return;
    const created = await createBotWithHarness(s, payload);
    bots.update((prev) => [created, ...prev]);
    selectedBotId.set(created.id);
    if (created.local_harness_binding) {
      void loadBotHarnessStatus(created.id);
    }
    if (bindingsPayload.length > 0) {
      await apiClient.setBotBindings(s, created.id, bindingsPayload).catch(() => undefined);
    }
    pushToast({ title: `已创建 AI 同事：${created.name}`, severity: "success" });
    await handleSelectBotDirectChat(created);
  };

  const handleCreateRoomFull = async (
    payload: CreateBotThreadRequest & { summarizer_bot_id?: string | null },
  ) => {
    const s = activeSpaceId();
    if (!s) return;
    const created = await createBotThreadFull(s, payload);
    threads.update((prev) => [created, ...prev]);
    activeThreadId.set(created.id);
    messages.set([]);
    persistCurrentLayout(created.id);
    pushToast({ title: `已创建协作房间：${created.title}`, severity: "success" });
  };

  const selectFallbackThread = (rest: BotThreadSummary[]) => {
    const nextTid = rest[0]?.id ?? null;
    activeThreadId.set(nextTid);
    persistCurrentLayout(nextTid);
    if (nextTid) void loadMessages(nextTid);
    else messages.set([]);
  };

  const handleConfirmDanger = async () => {
    const target = dangerConfirm();
    const s = activeSpaceId();
    if (!target || !s || dangerBusy()) return;
    dangerBusy.set(true);
    try {
      if (target.kind === "bot") {
        await deleteBot(s, target.bot.id);
        const nextBots = bots().filter((b) => b.id !== target.bot.id);
        bots.set(nextBots);
        triggers.update((prev) => prev.filter((tr) => tr.bot_id !== target.bot.id));
        if (selectedBotId() === target.bot.id) {
          selectedBotId.set(nextBots[0]?.id ?? null);
        }
        const direct = findDirectThreadForBot(threads(), target.bot.id);
        if (direct && activeThreadId() === direct.id) {
          const rest = threads().filter((th) => th.id !== direct.id);
          threads.set(rest);
          selectFallbackThread(rest);
        }
        drawerMode.set(null);
        pushToast({ title: `已删除同事：${target.bot.name}`, severity: "neutral" });
      } else {
        await deleteBotThread(s, target.thread.id);
        const rest = threads().filter((th) => th.id !== target.thread.id);
        threads.set(rest);
        streamingDrafts.update((prev) => removeDraftsForThread(prev, target.thread.id));
        queuedByThreadId.update((prev) => clearThreadQueuedMessages(prev, target.thread.id));
        if (activeThreadId() === target.thread.id) selectFallbackThread(rest);
        pushToast({ title: `已删除群聊：${target.thread.title}`, severity: "neutral" });
      }
      dangerConfirm.set(null);
    } catch (err) {
      toastErr(target.kind === "bot" ? "删除同事失败" : "删除群聊失败", err);
    } finally {
      dangerBusy.set(false);
    }
  };

  const handleSelectModel = (model: GatewayModelItem) => {
    selectedModelId.set(model.id);
    explicitModelOverride.set(model.id);
    recentModelIds.update((prev) =>
      [model.id, ...prev.filter((id) => id !== model.id)].slice(0, 5),
    );
    reasoningEffort.set(syncEffortForModel(model, reasoningEffort()));
    streamError.set(null);
    const th = activeThread();
    const bot = selectedBot();
    const s = activeSpaceId();
    if (s && bot && th && th.participant_bot_ids.length === 1) {
      void updateBotFull(s, bot.id, { model: model.id })
        .then((u) => {
          bots.update((l) => l.map((b) => (b.id === u.id ? u : b)));
          pushToast({
            title: `已将 ${u.name} 默认模型切换为 ${model.display_name || model.id}`,
            severity: "neutral",
          });
        })
        .catch(() => undefined);
    }
  };

  const drainNextQueuedMessage = (threadId?: string | null) => {
    const tid = threadId ?? activeThreadId();
    if (!tid || sending() || queuePaused()) return;
    const { item, queues } = dequeueThreadMessage(queuedByThreadId(), tid);
    if (!item) return;
    queuedByThreadId.set(queues);
    if (tid === activeThreadId()) {
      queueMicrotask(() => void handleSendMessage(item.text));
    }
  };

  const handleStopSending = () => {
    const tid = activeThreadId();
    const s = activeSpaceId();
    activeSendAbort?.abort();
    activeSendAbort = null;
    sending.set(false);
    if (!tid) return;

    disposeCoalescers(tid);
    const currentDrafts = Object.values(streamingDrafts()).filter(
      (d) => d.thread_id === tid,
    );
    const preserved = currentDrafts
      .map((d) => d.content.trim())
      .filter((c) => c.length > 0)
      .join("\n\n");
    streamingDrafts.update((prev) => removeDraftsForThread(prev, tid));

    if (preserved) {
      partialContent.set(preserved);
      partialInterrupted.set(true);
    } else if (currentDrafts.length > 0) {
      partialInterrupted.set(true);
    }
    pushToast({ title: "已停止生成", severity: "neutral" });
    if (s) void cancelBotThreadRun(s, tid).catch(() => ({ cancelled: false }));
  };

  const handleSendMessage = async (text: string, meta?: ComposerSendPayloadMeta) => {
    const rawAttachments =
      meta?.attachments && meta.attachments.length > 0 ? meta.attachments : attachments();
    const serializedAttachments = serializeComposerAttachmentsForBot(rawAttachments);
    const trimmed =
      text.trim() ||
      (serializedAttachments.length > 0
        ? serializedAttachments.map((a) => `[附件: ${a.name}]`).join(" ")
        : "");
    const s = activeSpaceId();
    if (!trimmed || !s || sending()) return;

    streamError.set(null);
    partialInterrupted.set(false);
    partialContent.set(null);
    lastAttemptedSend = { text: trimmed, meta };

    let targetTid = activeThreadId();
    if (!targetTid) {
      const bot = selectedBot();
      try {
        const created = await createBotThreadFull(s, {
          title: bot ? `与 ${bot.name} 直聊` : "协作房间",
          participant_bot_ids: bot ? [bot.id] : [],
        });
        threads.update((prev) => [created, ...prev]);
        activeThreadId.set(created.id);
        targetTid = created.id;
        persistCurrentLayout(created.id);
      } catch (err) {
        toastErr("无法创建默认会话", err);
        return;
      }
    }

    const optId = `opt-${Date.now()}`;
    liveTracker.markLive(optId);
    messages.update((prev) => [
      ...prev,
      {
        id: optId,
        org_id: "",
        thread_id: targetTid!,
        sender_type: "user",
        sender_user_id: "me",
        sender_bot_id: null,
        content: trimmed,
        mentioned_bot_slugs: [],
        is_summary: false,
        rev: getMaxMessageRev(prev) + 1,
        created_at: new Date().toISOString(),
      },
    ]);

    const controller = new AbortController();
    activeSendAbort = controller;
    sending.set(true);
    try {
      const modelOverride = explicitModelOverride()?.trim() || undefined;
      const res = await postBotThreadMessageClean(
        s,
        targetTid,
        {
          content: trimmed,
          reasoning_effort:
            supportedEffortLevels().length > 0 ? reasoningEffort() : undefined,
          ...(modelOverride ? { model: modelOverride } : {}),
          ...(serializedAttachments.length > 0 ? { attachments: serializedAttachments } : {}),
        },
        controller.signal,
      );
      if (activeSendAbort !== controller) return;
      const appended = [
        res.user_message,
        ...(res.dispatched_bot_replies ?? []),
        ...(res.summary_message ? [res.summary_message] : []),
      ];
      for (const m of appended) liveTracker.markLive(m.id);
      messages.update((prev) =>
        mergeIncrementalMessages(
          prev.filter((m) => m.id !== optId),
          appended,
        ),
      );
      streamingDrafts.update((prev) =>
        removeCompletedDraftsForThread(prev, targetTid!),
      );
      const latest = appended[appended.length - 1];
      if (latest) {
        threadPreviews.update((prev) => ({ ...prev, [targetTid!]: latest.content }));
      }
      attachments.set([]);
    } catch (err) {
      if (isAbortError(err)) return;
      messages.update((prev) => prev.filter((m) => m.id !== optId));
      draftByThreadId.update((prev) => setThreadDraft(prev, targetTid!, trimmed));
      streamError.set(classifyBotsError(err));
    } finally {
      if (activeSendAbort === controller) {
        activeSendAbort = null;
        sending.set(false);
        drainNextQueuedMessage(targetTid);
      }
    }
  };

  const handleCompactContext = async () => {
    if (contextCompacting() || sending() || messages().length === 0) return;
    contextCompacting.set(true);
    try {
      const summaryPrompt = buildCompactedThreadPrompt(messages());
      await handleSendMessage(summaryPrompt);
    } finally {
      contextCompacting.set(false);
    }
  };

  const handleRegenerateLastReply = async () => {
    if (sending()) return;
    const list = messages();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].sender_type === "user") {
        await handleSendMessage(list[i].content);
        return;
      }
    }
  };

  const handleSwitchFallbackModel = () => {
    const models = gatewayModels();
    if (models.length === 0) {
      handleOpenSettings("providers");
      return;
    }
    const curId = selectedModelId();
    const fallback = models.find((m) => m.id !== curId) ?? models[0];
    if (fallback) {
      handleSelectModel(fallback);
      pushToast({
        title: `已切换备用模型：${fallback.display_name || fallback.id}`,
        severity: "neutral",
      });
    }
  };

  const handleResendMessage = (msg: BotThreadMessage) => {
    if (sending()) return;
    if (msg.sender_type === "user") {
      void handleSendMessage(msg.content);
      return;
    }
    const list = messages();
    for (let i = list.findIndex((m) => m.id === msg.id) - 1; i >= 0; i -= 1) {
      if (list[i].sender_type === "user") {
        void handleSendMessage(list[i].content);
        return;
      }
    }
  };

  const handleSaveCodeAsPage = async (payload: SaveCodeAsPagePayload) => {
    const s = activeSpaceId();
    if (!s) return;
    const title = `${payload.language || "code"} 代码片段 ${new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    })}`;
    const markdown = `\`\`\`${payload.language || "text"}\n${payload.code}\n\`\`\``;
    try {
      const created = await apiClient.createKbNode(s, {
        title,
        kind: "page",
        content_markdown: markdown,
      });
      pushToast({
        title: t("agent.code.savedPageToast", { title: created.title || title }),
        severity: "success",
      });
    } catch (err) {
      toastErr("保存代码片段失败", err);
    }
  };

  const handleOpenFileLink = (link: FileLineLinkRef) => {
    const anchor = link.startLine
      ? `${link.path}:${link.startLine}${link.endLine ? `-${link.endLine}` : ""}`
      : link.path;
    navigate("agent", { anchor });
  };

  const workspaceRefsProvider = (query: string): WorkspaceRefItem[] => {
    const q = query.trim().toLowerCase();
    return spaceNodes()
      .filter(
        (n) =>
          !q ||
          n.title_cache.toLowerCase().includes(q) ||
          n.id.toLowerCase().includes(q),
      )
      .slice(0, 12)
      .map((n) => {
        const group: WorkspaceRefItem["group"] =
          n.node_kind === "table"
            ? "table"
            : n.node_kind === "file"
              ? "file"
              : "page";
        return {
          id: n.id,
          group,
          label: n.title_cache,
          uri: n.target_uri || `fdb://${group}/${n.id}`,
        };
      });
  };

  const handleDecideApproval = async (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => {
    try {
      const updated = await apiClient.decideApproval(approval.id, decision, note);
      spaceApprovals.update((l) =>
        l.map((a) =>
          a.id === approval.id ? { ...a, status: updated?.status ?? decision } : a,
        ),
      );
      clearApprovalNotification(approval.id);
      clearDotIfAllowed(
        selectedBot()?.id,
        approval.conversation_id ?? activeThreadId(),
        "approval_resolved",
      );
      pushToast({
        title: decision === "approved" ? "已批准操作" : "已驳回操作",
        description: approval.title,
        severity: decision === "approved" ? "success" : "neutral",
      });
    } catch (err) {
      toastErr("提交审批决定失败", err);
    }
  };
  const handleLoadTriggerRuns = async (triggerId: string) => {
    const s = activeSpaceId();
    if (!s) return;
    const { seq } = runsGuard.next();
    loadingRunsId.set(triggerId);
    try {
      const list = await apiClient.listBotTriggerRuns(s, triggerId, 20);
      if (runsGuard.isCurrent(seq)) {
        runsByTriggerId.update((prev) => ({
          ...prev,
          [triggerId]: Array.isArray(list) ? list : [],
        }));
      }
    } catch {
      if (runsGuard.isCurrent(seq)) {
        runsByTriggerId.update((prev) => ({ ...prev, [triggerId]: [] }));
      }
    } finally {
      if (runsGuard.isCurrent(seq) && loadingRunsId() === triggerId) {
        loadingRunsId.set(null);
      }
    }
  };

  const handleRunTrigger = async (
    triggerId: string,
    inputContext?: string,
  ): Promise<RunBotTriggerResponse | null> => {
    const s = activeSpaceId();
    if (!s) return null;
    runningTriggerId.set(triggerId);
    try {
      const res = await runBotTriggerWithContext(s, triggerId, {
        source: "manual",
        ...(inputContext ? { input_context: inputContext } : {}),
      });
      triggers.update((prev) =>
        prev.map((tr) => (tr.id === res.trigger.id ? res.trigger : tr)),
      );
      runsByTriggerId.update((prev) => ({
        ...prev,
        [triggerId]: [
          res.run,
          ...(prev[triggerId] ?? []).filter((r) => r.id !== res.run.id),
        ],
      }));
      const posted = res.posted_messages ?? [];
      if (posted.length > 0) {
        const latest = posted[posted.length - 1];
        for (const m of posted) liveTracker.markLive(m.id);
        threadPreviews.update((prev) => ({
          ...prev,
          [latest.thread_id]: latest.content,
        }));
        if (activeThreadId() === latest.thread_id) {
          messages.update((prev) => mergeIncrementalMessages(prev, posted));
        } else if (!activeThreadId()) {
          activeThreadId.set(latest.thread_id);
          messages.set(posted);
        }
      } else if (res.run.thread_id && activeThreadId() === res.run.thread_id) {
        await loadMessages(res.run.thread_id, { incremental: true, silent: true });
      }
      pushToast({
        title: `已试跑触发器：${res.trigger.name}`,
        description:
          posted.length > 0 ? "产出消息已同步至对话流" : res.run.summary,
        severity: res.run.status === "failed" ? "danger" : "success",
      });
      return res;
    } catch (err) {
      toastErr("试跑触发器失败", err);
      return null;
    } finally {
      if (runningTriggerId() === triggerId) runningTriggerId.set(null);
    }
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
          <BotsRosterSidebar
            bots={bots()}
            harnessStatusByBotId={harnessStatusByBotId()}
            threads={threads()}
            triggers={triggers()}
            activeThreadId={activeThreadId()}
            selectedBotId={selectedBot()?.id ?? null}
            threadPreviews={threadPreviews()}
            attentionDots={botAttentionDots()}
            streamingByKey={streamingRepliesByKey()}
            filter={rosterFilter()}
            onChangeFilter={(n) => rosterFilter.set(n)}
            searchQuery={rosterSearch()}
            onChangeSearch={(n) => rosterSearch.set(n)}
            onSelectThread={handleSelectThread}
            onSelectBot={(b) => void handleSelectBotDirectChat(b)}
            onOpenCreateBot={(p) => {
              createBotPresetId.set(p ?? null);
              createBotOpen.set(true);
            }}
            onOpenCreateRoom={() => createRoomOpen.set(true)}
            onRequestDeleteThread={(thread) =>
              dangerConfirm.set({ kind: "thread", thread })
            }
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
            harnessStatusByBotId={harnessStatusByBotId()}
            messages={messages()}
            streamingReplies={activeStreamingReplies()}
            streamingDrafts={activeStreamingDrafts()}
            liveToolSteps={[]}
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
            queuedMessages={activeQueuedMessages()}
            queuePaused={queuePaused()}
            draftKey={`bots:${activeSpaceId() || "default"}:${activeThreadId() ?? "default"}`}
            draftValue={activeDraftValue()}
            attachments={attachments()}
            workspaceRefsProvider={workspaceRefsProvider}
            isMessageLive={(id) => liveTracker.isLive(id)}
            onMessageSettled={(id) => liveTracker.settle(id)}
            sseStatus={sseStatus()}
            sseAttempt={sseAttempt()}
            streamError={streamError()}
            partialInterrupted={partialInterrupted()}
            partialContent={partialContent()}
            rosterCollapsed={rosterCollapsed()}
            highlightMessageId={highlightMessageId()}
            highlightApprovalId={highlightApprovalId()}
            loading={loading()}
            loadError={loadError()}
            messagesLoading={messagesLoading()}
            sending={sending()}
            drawerMode={drawerMode()}
            onExpandRoster={() => handleToggleRosterCollapsed(false)}
            onAwayFromBottomChange={setAwayFromBottom}
            onRetryLoad={() => void loadAll()}
            onCreateBot={() => {
              createBotPresetId.set(null);
              createBotOpen.set(true);
            }}
            onOpenDrawer={handleOpenDrawer}
            onOpenProviderSettings={() => handleOpenSettings("providers")}
            onSelectModel={handleSelectModel}
            onSelectEffort={(level) => reasoningEffort.set(level)}
            onCycleEffort={() => {
              const s = supportedEffortLevels();
              if (s.length > 0) {
                reasoningEffort.set(cycleNextEffort(s, reasoningEffort()));
              }
            }}
            onCompactContext={() => void handleCompactContext()}
            onEnqueueMessage={(t) =>
              withTid((tid) =>
                queuedByThreadId.update((p) => enqueueThreadMessage(p, tid, t)),
              )
            }
            onRemoveQueuedMessage={(id) =>
              withTid((tid) =>
                queuedByThreadId.update((p) => removeThreadQueuedMessage(p, tid, id)),
              )
            }
            onClearQueued={() =>
              withTid((tid) =>
                queuedByThreadId.update((p) => clearThreadQueuedMessages(p, tid)),
              )
            }
            onQueueReorder={(from, to) =>
              withTid((tid) =>
                queuedByThreadId.update((p) => {
                  const list = [...(p[tid] ?? [])];
                  if (from < 0 || to < 0 || from >= list.length || to >= list.length) {
                    return p;
                  }
                  const [moved] = list.splice(from, 1);
                  list.splice(to, 0, moved);
                  return { ...p, [tid]: list };
                }),
              )
            }
            onQueueEdit={(id, text) =>
              withTid((tid) =>
                queuedByThreadId.update((p) => ({
                  ...p,
                  [tid]: (p[tid] ?? []).map((item) =>
                    item.id === id ? { ...item, text } : item,
                  ),
                })),
              )
            }
            onQueuePromote={(id) =>
              withTid((tid) => {
                const list = queuedByThreadId()[tid] ?? [];
                const target = list.find((item) => item.id === id);
                if (!target) return;
                queuedByThreadId.update((p) => removeThreadQueuedMessage(p, tid, id));
                void handleSendMessage(target.text);
              })
            }
            onQueueClearAll={() =>
              withTid((tid) =>
                queuedByThreadId.update((p) => clearThreadQueuedMessages(p, tid)),
              )
            }
            onToggleQueuePaused={() => queuePaused.update((p) => !p)}
            onDraftChange={(v) =>
              withTid((tid) => draftByThreadId.update((p) => setThreadDraft(p, tid, v)))
            }
            onAttachmentsChange={(next) => attachments.set(next)}
            onResendMessage={handleResendMessage}
            onSendMessage={handleSendMessage}
            onEditResendMessage={async (_id, nextText) => {
              if (nextText.trim()) await handleSendMessage(nextText);
            }}
            onRegenerateLastReply={handleRegenerateLastReply}
            onContinueInterrupted={async () => {
              partialInterrupted.set(false);
              partialContent.set(null);
              await handleSendMessage("请从上面中断处继续完成回复。");
            }}
            onDismissInterrupted={() => {
              partialInterrupted.set(false);
              partialContent.set(null);
            }}
            onRetryStreamError={() => {
              if (lastAttemptedSend) {
                void handleSendMessage(
                  lastAttemptedSend.text,
                  lastAttemptedSend.meta,
                );
              }
            }}
            onSwitchFallbackModel={handleSwitchFallbackModel}
            onDismissStreamError={() => streamError.set(null)}
            onReconnectSse={() => {
              sseStatus.set("connected");
              sseAttempt.set(0);
              void loadAll({ silent: true });
            }}
            onStopSending={handleStopSending}
            onSaveCodeAsPage={(payload) => void handleSaveCodeAsPage(payload)}
            onOpenFileLink={handleOpenFileLink}
            onDecideApproval={handleDecideApproval}
          />
        </ResizablePanel>
      </ResizablePanelGroup>

      <BotsDrawer
        mode={drawerMode()}
        bots={bots()}
        selectedBot={selectedBot()}
        harnessStatus={selectedBot() ? (harnessStatusByBotId()[selectedBot()!.id] ?? null) : null}
        harnessStatusLoading={harnessStatusLoading()}
        availableComputeNodes={availableComputeNodes()}
        bindings={activeBindings()}
        bindingsLoading={bindingsLoading()}
        tasks={teamTasks()}
        triggers={triggers()}
        runsByTriggerId={runsByTriggerId()}
        loadingRunsId={loadingRunsId()}
        runningTriggerId={runningTriggerId()}
        triggerSaving={triggerSaving()}
        activeThreadId={activeThreadId()}
        threads={threads()}
        gatewayModels={gatewayModels()}
        providers={providers()}
        providersLoaded={providersLoaded()}
        mcpServers={mcpServers()}
        spaceSkills={spaceSkills()}
        onChangeMode={handleOpenDrawer}
        onSelectBot={(id) => {
          selectedBotId.set(id);
          void loadBindings(id);
          void loadBotHarnessStatus(id);
        }}
        onSaveBotAndBindings={(
          id: string,
          _p: UpdateBotRequest,
          payload: BotPluginBindingInput[],
        ) =>
          runAction("保存权限配置失败", async (s) =>
            activeBindings.set(await apiClient.setBotBindings(s, id, payload)),
          )
        }
        onSaveLocalHarness={handleSaveLocalHarness}
        onUpdateBotFull={(id: string, req: UpdateBotFullRequest) =>
          runAction("保存同事设定失败", async (s) => {
            const u = await updateBotFull(s, id, req);
            bots.update((l) => l.map((b) => (b.id === u.id ? { ...b, ...u } : b)));
            pushToast({ title: `已保存 ${u.name} 设定与权限`, severity: "success" });
          })
        }
        onRequestDeleteBot={(bot) => dangerConfirm.set({ kind: "bot", bot })}
        onEvaluateAccess={(id, pluginId, capability) =>
          activeSpaceId()
            ? evaluateBotPluginAccess(activeSpaceId(), id, {
                plugin_id: pluginId,
                capability,
              })
            : Promise.resolve({
                allowed: false,
                hitl_required: false,
                reason: "未选择空间",
              })
        }
        onCreateTeamTask={(toBotId, title, threadId) =>
          runAction("派发任务失败", async (s) => {
            const c = await createBotTeamTaskFull(s, {
              to_bot_id: toBotId,
              title,
              thread_id: threadId ?? null,
            });
            teamTasks.update((p) => [c, ...p]);
            pushToast({ title: "已派发协作任务", severity: "success" });
          })
        }
        onCreateTeamTaskFull={(req: CreateBotTeamTaskFullRequest) =>
          runAction("派发任务失败", async (s) => {
            const c = await createBotTeamTaskFull(s, req);
            teamTasks.update((p) => [c, ...p]);
            pushToast({ title: "已派发协作任务", severity: "success" });
          })
        }
        onUpdateTeamTask={(taskId: string, req: UpdateBotTeamTaskRequest) =>
          runAction("更新任务状态失败", async (s) => {
            const u = await updateBotTeamTask(s, taskId, req);
            teamTasks.update((p) => p.map((item) => (item.id === u.id ? u : item)));
            pushToast({ title: "已更新协作任务状态", severity: "neutral" });
          })
        }
        onCreateTrigger={(botId: string, req: CreateBotTriggerFullRequest) =>
          runTriggerMut("创建触发器失败", false, async (s) => {
            const c = await createBotTriggerFull(s, botId, req);
            triggers.update((p) => [c, ...p]);
            pushToast({ title: `已创建触发器：${c.name}`, severity: "success" });
            return true;
          })
        }
        onUpdateTrigger={(triggerId: string, req: UpdateBotTriggerFullRequest) =>
          runTriggerMut("更新触发器失败", undefined, async (s) => {
            const u = await updateBotTriggerFull(s, triggerId, req);
            triggers.update((p) => p.map((tr) => (tr.id === u.id ? u : tr)));
            pushToast({ title: `已更新触发器：${u.name}`, severity: "success" });
          })
        }
        onToggleTrigger={(triggerId: string, enabled: boolean) =>
          runTriggerMut("更新触发器失败", undefined, async (s) => {
            const u = await updateBotTriggerFull(s, triggerId, { enabled });
            triggers.update((p) => p.map((tr) => (tr.id === u.id ? u : tr)));
            pushToast({
              title: enabled
                ? `已启用触发器：${u.name}`
                : `已停用触发器：${u.name}`,
              severity: "neutral",
            });
          })
        }
        onDeleteTrigger={(triggerId: string) =>
          runTriggerMut("删除触发器失败", undefined, async (s) => {
            await apiClient.deleteBotTrigger(s, triggerId);
            triggers.update((p) => p.filter((tr) => tr.id !== triggerId));
            pushToast({ title: "已删除触发器", severity: "neutral" });
          })
        }
        onRunTrigger={(id) => handleRunTrigger(id)}
        onRunTriggerWithContext={async (id, ctx) => {
          await handleRunTrigger(id, ctx);
        }}
        onLoadTriggerRuns={handleLoadTriggerRuns}
        onJumpToThread={handleSelectThread}
        onJumpToMessage={(tid, mid) => {
          activeThreadId.set(tid);
          highlightMessageId.set(null);
          void loadMessages(tid).then(() => highlightMessageId.set(mid));
        }}
        onOpenSettings={handleOpenSettings}
        onClose={() => drawerMode.set(null)}
      />

      <CreateBotDialog
        open={createBotOpen()}
        availableComputeNodes={availableComputeNodes()}
        gatewayModels={gatewayModels()}
        initialPresetId={createBotPresetId()}
        onClose={() => createBotOpen.set(false)}
        onCreate={(req) => handleCreateBotWithBindings(req, [])}
        onCreateWithBindings={handleCreateBotWithBindings}
      />

      <CreateRoomDialog
        open={createRoomOpen()}
        bots={bots()}
        onClose={() => createRoomOpen.set(false)}
        onCreate={handleCreateRoomFull}
        onSubmitFull={handleCreateRoomFull}
      />

      <ConfirmDangerDialog
        open={dangerConfirm() !== null}
        title={
          dangerConfirm()?.kind === "bot"
            ? `删除同事「${(dangerConfirm() as { kind: "bot"; bot: BotSummary }).bot.name}」`
            : dangerConfirm()?.kind === "thread"
              ? `删除群聊「${(dangerConfirm() as { kind: "thread"; thread: BotThreadSummary }).thread.title}」`
              : ""
        }
        description={
          dangerConfirm()?.kind === "bot"
            ? "删除后该同事的所有值班触发器将停止运行，历史消息仍保留在房间中，此操作不可撤销。"
            : "删除后该协作群聊及消息记录将被移除，此操作不可撤销。"
        }
        confirmLabel={
          dangerConfirm()?.kind === "bot" ? "确认删除同事" : "确认删除群聊"
        }
        busy={dangerBusy()}
        onCancel={() => dangerConfirm.set(null)}
        onConfirm={handleConfirmDanger}
      />
    </View>
  );
}
