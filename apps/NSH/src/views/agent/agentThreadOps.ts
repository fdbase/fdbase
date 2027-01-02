/**
 * Thread CRUD, Pinning, Batch Delete/Export, Scroll Position Persistence,
 * Model/Engine/Effort/Permission Selection, Queue Manipulation & Context Compaction
 * controller extracted from `agentState.ts`.
 */
import { type Accessor, batch, type Signal } from "nsh";
import { apiClient } from "../../lib/api";
import { listCommConversations, listCommMessages, patchConversationComm } from "../../lib/api/commApi";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  activeRouteParams,
  activeSpaceId,
  pushToast,
  setActiveConversationForUnread,
  toastUndo,
} from "../../lib/store";
import type {
  ApprovalItem,
  BotItem,
  ChatMessage,
  ConversationItem,
  ExecutionPermissionMode,
  GatewayModelItem,
  HarnessAgentInfo,
  ReasoningEffortLevel,
} from "../../lib/types";
import {
  clearPersistedTranscript,
  MAX_CACHED_SCROLL_POSITIONS,
  mergeConversationMessages,
  readPersistedTranscript,
  readPinnedThreadIds,
  readPreferredEngine,
  readSavedScrollPositions,
  resolveDefaultEngineSelection,
  writePinnedThreadIds,
  writePreferredEngine,
  writeSavedScrollPositions,
} from "./agentEdgeReducer";
import type { SavedScrollPosition, TimelineMarkerItem } from "./agentTypes";
import { animateAgentLayout } from "./motionPresets";
import {
  cycleNextEffort,
  enqueueFollowUp,
  type QueuedMessageItem,
  removeQueuedFollowUp,
  resolveDefaultGatewayModel,
  type StreamRecoveryErrorInfo,
  syncEffortForModel,
} from "./zcodeChatModel";

export interface AgentThreadOpsContext {
  conversations: Signal<ConversationItem[]>;
  activeConversationId: Signal<string>;
  pinnedConversationIds: Signal<string[]>;
  runningConversationIds: Signal<string[]>;
  bots: Signal<BotItem[]>;
  harnesses: Signal<HarnessAgentInfo[]>;
  selectedEngineId: Signal<string>;
  preferredEngineId: Signal<string | null>;
  gatewayModels: Signal<GatewayModelItem[]>;
  selectedModelId: Signal<string | null>;
  recentModelIds: Signal<string[]>;
  reasoningEffort: Signal<ReasoningEffortLevel>;
  permissionMode: Signal<ExecutionPermissionMode>;
  queuedMessages: Signal<QueuedMessageItem[]>;
  queuePaused: Signal<boolean>;
  contextUsedTokens: Signal<number>;
  messages: Signal<ChatMessage[]>;
  timelineMarkers: Signal<TimelineMarkerItem[]>;
  serverApprovals: Signal<ApprovalItem[]>;
  editingMessage: Signal<ChatMessage | null>;
  streamError: Signal<StreamRecoveryErrorInfo | null>;
  repoRoot: Signal<string>;
  terminalCwd: Signal<string>;
  threadError: Signal<string | null>;
  loadingThreads: Signal<boolean>;
  loadingOlderMessages?: Signal<boolean>;
  hasMoreMessages?: Signal<boolean>;
  supportedEffortLevels: Accessor<ReasoningEffortLevel[]>;
  localTranscripts: Map<string, ChatMessage[]>;
  flushAndDisposeCoalescer: () => void;
  drainNextQueuedMessage: () => void;
  onModelSwitched: (label: string) => void;
  onSelectConversation?: (id: string) => Promise<void>;
}

const MESSAGES_PAGE_LIMIT = 50;

export function createAgentThreadOps(ctx: AgentThreadOpsContext) {
  let engineTouched = false;
  const pendingDeleteTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; commit: () => void }
  >();
  const scrollPositions = new Map<string, SavedScrollPosition>();
  const callSelectConversation = (id: string) =>
    ctx.onSelectConversation ? ctx.onSelectConversation(id) : selectConversation(id);

  const saveScrollPosition = (convId: string, pos: SavedScrollPosition) => {
    if (!convId) return;
    scrollPositions.delete(convId);
    scrollPositions.set(convId, pos);
    while (scrollPositions.size > MAX_CACHED_SCROLL_POSITIONS) {
      const oldest = scrollPositions.keys().next().value;
      if (oldest === undefined) break;
      scrollPositions.delete(oldest);
    }
    writeSavedScrollPositions(scrollPositions);
  };

  const getScrollPosition = (convId: string): SavedScrollPosition | null => {
    if (!convId) return null;
    return scrollPositions.get(convId) ?? null;
  };

  const selectGatewayModel = (model: GatewayModelItem) => {
    engineTouched = true;
    writePreferredEngine("space:default");
    if (ctx.messages().length > 0 && ctx.selectedModelId() && ctx.selectedModelId() !== model.id) {
      ctx.onModelSwitched(model.display_name || model.id);
    }
    batch(() => {
      ctx.preferredEngineId.set("space:default");
      ctx.selectedEngineId.set("space:default");
      ctx.selectedModelId.set(model.id);
      ctx.recentModelIds.update((prev) =>
        [model.id, ...prev.filter((id) => id !== model.id)].slice(0, 5),
      );
      ctx.reasoningEffort.set(syncEffortForModel(model, ctx.reasoningEffort()));
    });
  };

  // ZC-11 / ZC-15: Switching back to `space:default` preserves selectedModelId
  const selectEngine = (engineId: string) => {
    engineTouched = true;
    writePreferredEngine(engineId);
    batch(() => {
      ctx.preferredEngineId.set(engineId);
      ctx.selectedEngineId.set(engineId);
      if (engineId === "space:default") {
        const cur = ctx.selectedModelId();
        const catalog = ctx.gatewayModels();
        if (!cur || !catalog.some((m) => m.id === cur)) {
          const fallback = resolveDefaultGatewayModel(catalog);
          if (fallback) {
            ctx.selectedModelId.set(fallback.id);
            ctx.reasoningEffort.set(syncEffortForModel(fallback, ctx.reasoningEffort()));
          }
        }
      }
    });
  };

  const cycleReasoningEffort = () => {
    const supported = ctx.supportedEffortLevels();
    if (supported.length === 0) return;
    ctx.reasoningEffort.set(cycleNextEffort(supported, ctx.reasoningEffort()));
  };

  const setPermissionMode = (mode: ExecutionPermissionMode) => {
    ctx.permissionMode.set(mode);
  };

  const enqueueMessage = (promptText: string) => {
    const trimmed = promptText.trim();
    if (!trimmed) return;
    ctx.queuedMessages.update((prev) => enqueueFollowUp(prev, trimmed));
  };

  const removeQueuedMessage = (id: string) => {
    ctx.queuedMessages.update((prev) => removeQueuedFollowUp(prev, id));
  };

  const reorderQueuedMessage = (fromIndex: number, toIndex: number) => {
    ctx.queuedMessages.update((prev) => {
      if (fromIndex < 0 || fromIndex >= prev.length || toIndex < 0 || toIndex >= prev.length) {
        return prev;
      }
      const copy = [...prev];
      const [moved] = copy.splice(fromIndex, 1);
      copy.splice(toIndex, 0, moved);
      return copy;
    });
  };

  const editQueuedMessage = (id: string, text: string) => {
    const clean = text.trim();
    if (!clean) return;
    ctx.queuedMessages.update((prev) =>
      prev.map((item) => (item.id === id ? { ...item, text: clean } : item)),
    );
  };

  const promoteQueuedMessage = (id: string) => {
    ctx.queuedMessages.update((prev) => {
      const idx = prev.findIndex((item) => item.id === id);
      if (idx <= 0) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      return [item, ...copy];
    });
  };

  const toggleQueuePaused = () => {
    ctx.queuePaused.update((v) => !v);
    if (!ctx.queuePaused()) {
      ctx.drainNextQueuedMessage();
    }
  };

  const selectConversation = async (id: string) => {
    ctx.flushAndDisposeCoalescer();
    ctx.activeConversationId.set(id);
    setActiveConversationForUnread(id || null);
    ctx.streamError.set(null);
    ctx.editingMessage.set(null);
    ctx.conversations.update((list) =>
      list.map((c) => (c.id === id ? { ...c, unread: false } : c)),
    );
    if (!id) {
      ctx.messages.set([]);
      return;
    }
    const cachedLocal = ctx.localTranscripts.get(id);
    const [serverRes, persistedLocal] = await Promise.all([
      listCommMessages(id).catch(() => ({ messages: [] as ChatMessage[] })),
      cachedLocal !== undefined ? Promise.resolve(cachedLocal) : readPersistedTranscript(id),
    ]);
    if (cachedLocal === undefined && persistedLocal.length > 0) {
      ctx.localTranscripts.set(id, persistedLocal);
    }
    if (ctx.activeConversationId() !== id) return;
    ctx.hasMoreMessages?.set(serverRes.messages.length >= MESSAGES_PAGE_LIMIT);
    ctx.messages.set(mergeConversationMessages(serverRes.messages, persistedLocal));
  };

  const loadOlderMessages = async (): Promise<boolean> => {
    const convId = ctx.activeConversationId();
    if (!convId || ctx.loadingOlderMessages?.() || ctx.hasMoreMessages?.() === false) return false;
    const current = ctx.messages();
    const oldest = current.find((m) => Boolean(m.created_at));
    if (!oldest?.created_at) return false;
    ctx.loadingOlderMessages?.set(true);
    try {
      const res = await apiClient.listMessages(convId, {
        limit: MESSAGES_PAGE_LIMIT,
        before: oldest.created_at,
      });
      if (ctx.activeConversationId() !== convId) return false;
      const fetched = res.messages ?? [];
      ctx.hasMoreMessages?.set(fetched.length >= MESSAGES_PAGE_LIMIT);
      if (fetched.length === 0) return false;
      const merged = mergeConversationMessages(fetched, ctx.messages());
      ctx.localTranscripts.set(convId, merged);
      ctx.messages.set(merged);
      return true;
    } catch {
      return false;
    } finally {
      ctx.loadingOlderMessages?.set(false);
    }
  };

  const switchAdjacentConversation = async (direction: "prev" | "next") => {
    const list = ctx.conversations();
    if (list.length <= 1) return;
    const curIdx = list.findIndex((c) => c.id === ctx.activeConversationId());
    if (curIdx < 0) {
      await callSelectConversation(list[0].id);
      return;
    }
    const nextIdx =
      direction === "prev"
        ? (curIdx - 1 + list.length) % list.length
        : (curIdx + 1) % list.length;
    await callSelectConversation(list[nextIdx].id);
  };

  const loadThreads = async () => {
    ctx.loadingThreads.set(true);
    try {
      const spaceId = activeSpaceId();
      const [
        convRes,
        botRes,
        harnessList,
        approvalsRes,
        trustedFolders,
        savedPreferred,
        savedPinned,
        savedScrolls,
      ] = await Promise.all([
        listCommConversations(spaceId).catch(() => ({ conversations: [] as ConversationItem[] })),
        apiClient.listBots(spaceId).catch(() => ({ bots: [] as BotItem[] })),
        nativeBridge.harnessRegistry().catch(() => [] as HarnessAgentInfo[]),
        apiClient.listApprovals(spaceId).catch(() => ({ approvals: [] as ApprovalItem[] })),
        nativeBridge.trustList().catch(() => []),
        readPreferredEngine(),
        readPinnedThreadIds(),
        readSavedScrollPositions(),
      ]);

      for (const [k, v] of Object.entries(savedScrolls)) {
        if (!scrollPositions.has(k)) scrollPositions.set(k, v);
      }

      const nextRepoRoot = ctx.repoRoot() || trustedFolders[0]?.path || "";
      const effectivePreferred = ctx.preferredEngineId() ?? savedPreferred;
      const nextEngine = resolveDefaultEngineSelection({
        harnesses: harnessList,
        hasLocalWorkspace: Boolean(nextRepoRoot.trim()),
        preferredEngineId: effectivePreferred,
        currentEngineId: ctx.selectedEngineId(),
        userTouched: engineTouched,
      });

      const mergedPins = Array.from(new Set([...savedPinned, ...convRes.conversations.filter((c) => Boolean((c as { pinned?: boolean }).pinned)).map((c) => c.id)]));
      batch(() => {
        ctx.conversations.set(convRes.conversations);
        ctx.pinnedConversationIds.set(mergedPins);
        ctx.bots.set(botRes.bots);
        ctx.harnesses.set(harnessList);
        ctx.serverApprovals.set(approvalsRes.approvals.filter((a) => a.status === "pending"));
        if (!ctx.repoRoot() && trustedFolders.length > 0) {
          ctx.repoRoot.set(trustedFolders[0].path);
          if (!ctx.terminalCwd()) ctx.terminalCwd.set(trustedFolders[0].path);
        }
        if (effectivePreferred !== ctx.preferredEngineId()) {
          ctx.preferredEngineId.set(effectivePreferred);
        }
        if (nextEngine !== ctx.selectedEngineId()) {
          ctx.selectedEngineId.set(nextEngine);
        }
      });

      const paramId = activeRouteParams().conversationId;
      const targetId =
        paramId && convRes.conversations.some((c) => c.id === paramId)
          ? paramId
          : convRes.conversations.some((c) => c.id === ctx.activeConversationId())
            ? ctx.activeConversationId()
            : convRes.conversations[0]?.id ?? "";

      if (targetId && targetId !== ctx.activeConversationId()) {
        await callSelectConversation(targetId);
      } else if (targetId && ctx.messages().length === 0) {
        await callSelectConversation(targetId);
      }
    } finally {
      ctx.loadingThreads.set(false);
    }
  };

  const createNewThread = async (title?: string): Promise<ConversationItem | null> => {
    const label = title?.trim() || t("common.newConversation");
    ctx.threadError.set(null);
    try {
      const created = await apiClient.createConversation(activeSpaceId(), { title: label });
      animateAgentLayout(160);
      batch(() => {
        ctx.conversations.update((list) => [created, ...list]);
        ctx.activeConversationId.set(created.id);
        ctx.messages.set([]);
        ctx.streamError.set(null);
      });
      setActiveConversationForUnread(created.id);
      return created;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.threadError.set(msg);
      pushToast({
        title: t("agent.err.createThreadFailed"),
        description: msg,
        severity: "danger",
      });
      return null;
    }
  };

  const renameThread = async (id: string, title: string) => {
    const clean = title.trim();
    if (!clean) return;
    const prev = ctx.conversations();
    ctx.conversations.update((list) =>
      list.map((c) => (c.id === id ? { ...c, title: clean } : c)),
    );
    try {
      const updated = await apiClient.updateConversation(id, { title: clean });
      ctx.conversations.update((list) =>
        list.map((c) => (c.id === id ? { ...c, ...updated } : c)),
      );
    } catch (err) {
      ctx.conversations.set(prev);
      pushToast({
        title: t("agent.err.execFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const togglePinThread = (id: string) => {
    const nextPinned = !ctx.pinnedConversationIds().includes(id);
    ctx.pinnedConversationIds.update((prev) => {
      const next = nextPinned ? [id, ...prev.filter((x) => x !== id)] : prev.filter((x) => x !== id);
      writePinnedThreadIds(next);
      return next;
    });
    ctx.conversations.update((list) => list.map((c) => (c.id === id ? { ...c, pinned: nextPinned } : c)));
    void patchConversationComm(id, { pinned: nextPinned }).catch(() => undefined);
  };

  const deleteThread = (id: string) => {
    if (ctx.runningConversationIds().includes(id)) {
      pushToast({ title: t("agent.status.running"), severity: "warning" });
      return;
    }
    const target = ctx.conversations().find((c) => c.id === id);
    if (!target) return;
    const prevList = ctx.conversations();
    const prevActive = ctx.activeConversationId();
    const prevMessages = ctx.messages();
    const remaining = prevList.filter((c) => c.id !== id);

    animateAgentLayout(160);
    batch(() => {
      ctx.conversations.set(remaining);
      if (prevActive === id) {
        ctx.activeConversationId.set(remaining[0]?.id ?? "");
        ctx.messages.set([]);
      }
    });

    const existing = pendingDeleteTimers.get(id);
    if (existing) clearTimeout(existing.timer);

    const commitDelete = () => {
      pendingDeleteTimers.delete(id);
      ctx.localTranscripts.delete(id);
      clearPersistedTranscript(id);
      void apiClient.deleteConversation(id).catch(() => undefined);
    };
    const timer = setTimeout(commitDelete, 5500);
    pendingDeleteTimers.set(id, { timer, commit: commitDelete });

    toastUndo(t("pages.deletedToast", { title: target.title }), () => {
      const pending = pendingDeleteTimers.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        pendingDeleteTimers.delete(id);
      }
      animateAgentLayout(160);
      batch(() => {
        ctx.conversations.set(prevList);
        ctx.activeConversationId.set(prevActive);
        ctx.messages.set(prevMessages);
      });
    });

    if (ctx.activeConversationId() && ctx.activeConversationId() !== prevActive) {
      void callSelectConversation(ctx.activeConversationId());
    }
  };

  const batchDeleteThreads = (ids: string[]): { deleted: number; skippedRunning: number } => {
    const runningSet = new Set(ctx.runningConversationIds());
    const deletableIds = ids.filter((id) => !runningSet.has(id));
    const skippedRunning = ids.length - deletableIds.length;
    if (deletableIds.length === 0) return { deleted: 0, skippedRunning };

    const deleteSet = new Set(deletableIds);
    const prevList = ctx.conversations();
    const prevActive = ctx.activeConversationId();
    const prevMessages = ctx.messages();
    const remaining = prevList.filter((c) => !deleteSet.has(c.id));

    animateAgentLayout(160);
    batch(() => {
      ctx.conversations.set(remaining);
      if (deleteSet.has(prevActive)) {
        ctx.activeConversationId.set(remaining[0]?.id ?? "");
        ctx.messages.set([]);
      }
    });

    const batchKey = `batch-${Date.now()}`;
    const commitBatch = () => {
      pendingDeleteTimers.delete(batchKey);
      for (const id of deletableIds) {
        ctx.localTranscripts.delete(id);
        clearPersistedTranscript(id);
        void apiClient.deleteConversation(id).catch(() => undefined);
      }
    };
    const timer = setTimeout(commitBatch, 6000);
    pendingDeleteTimers.set(batchKey, { timer, commit: commitBatch });

    toastUndo(t("agent.threads.selectedCount", { count: deletableIds.length }), () => {
      const pending = pendingDeleteTimers.get(batchKey);
      if (pending) {
        clearTimeout(pending.timer);
        pendingDeleteTimers.delete(batchKey);
      }
      animateAgentLayout(160);
      batch(() => {
        ctx.conversations.set(prevList);
        ctx.activeConversationId.set(prevActive);
        ctx.messages.set(prevMessages);
      });
    });

    if (ctx.activeConversationId() && ctx.activeConversationId() !== prevActive) {
      void callSelectConversation(ctx.activeConversationId());
    }

    return { deleted: deletableIds.length, skippedRunning };
  };

  const exportThreadsMarkdown = async (ids: string[]): Promise<string> => {
    const set = new Set(ids);
    const selected = ctx.conversations().filter((c) => set.has(c.id));
    if (selected.length === 0) return "";
    const sections = await Promise.all(
      selected.map(async (conv) => {
        let msgs: ChatMessage[];
        if (conv.id === ctx.activeConversationId()) {
          msgs = ctx.messages();
        } else {
          const cached = ctx.localTranscripts.get(conv.id);
          if (cached && cached.length > 0) {
            msgs = cached;
          } else {
            const [serverRes, persistedLocal] = await Promise.all([
              apiClient.listMessages(conv.id).catch(() => ({ messages: [] as ChatMessage[] })),
              readPersistedTranscript(conv.id).catch(() => [] as ChatMessage[]),
            ]);
            msgs = mergeConversationMessages(serverRes.messages, persistedLocal);
            if (msgs.length > 0) {
              ctx.localTranscripts.set(conv.id, msgs);
            }
          }
        }
        const body = msgs
          .map((m) => `### ${m.role === "user" ? "User" : m.bot_name || "Assistant"}\n\n${m.content}`)
          .join("\n\n");
        return `# ${conv.title}\n\n${body}`;
      }),
    );
    return sections.join("\n\n---\n\n");
  };

  const flushPendingDeletes = () => {
    const entries = Array.from(pendingDeleteTimers.values());
    pendingDeleteTimers.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.commit();
    }
  };

  const dispose = () => {
    flushPendingDeletes();
  };

  return {
    saveScrollPosition,
    getScrollPosition,
    selectGatewayModel,
    selectEngine,
    cycleReasoningEffort,
    setPermissionMode,
    enqueueMessage,
    removeQueuedMessage,
    reorderQueuedMessage,
    editQueuedMessage,
    promoteQueuedMessage,
    toggleQueuePaused,
    selectConversation,
    loadOlderMessages,
    flushPendingDeletes,
    switchAdjacentConversation,
    loadThreads,
    createNewThread,
    renameThread,
    togglePinThread,
    deleteThread,
    batchDeleteThreads,
    exportThreadsMarkdown,
    dispose,
  };
}
