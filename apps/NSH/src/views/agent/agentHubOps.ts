/**
 * agentHubOps — ADR-0008 unified AI Hub reactive state & operations:
 * - Pinned Space Super Agent (`GET /agent/supervisor`) + isomorphic worker sub-conversations
 * - Unified "Needs You" aggregator (`GET /agent/needs-you`) with graceful local fallback
 * - Mid-session executor hot-switch (`POST /switch-executor`) with Handoff Recap marker
 * - Message Rewind (`POST /rewind`) + `↑` after Stop interrupted-prompt recall
 * - Sub-mode routing (`chat` | `needs_you` | `bots` | `workflows`)
 */
import { type Accessor, batch, computed, type Signal, signal } from "nsh";
import {
  getAgentNeedsYou,
  getSpaceSupervisor,
  rewindConversation,
  switchConversationExecutor,
} from "../../lib/agentHubApi";
import {
  type AgentHubSubMode,
  type ExecutorTargetDto,
  mergeSingleDotStates,
  type NeedsYouResponse,
  resolveSingleDotState,
  type SingleDotState,
  type SpaceSupervisorResponse,
  type SwitchExecutorRequest,
  type WorkerConversationSummary,
} from "../../lib/agentHubTypes";
import { resolvedLocale } from "../../lib/i18n";
import { activeSpaceId, pushToast } from "../../lib/store";
import type {
  ApprovalItem,
  BotItem,
  ChatMessage,
  ConversationItem,
  ExecutionPermissionMode,
  GatewayModelItem,
  ReasoningEffortLevel,
} from "../../lib/types";
import type { PendingPermissionRequest, TimelineMarkerItem } from "./agentTypes";

export interface AgentHubOpsContext {
  conversations: Signal<ConversationItem[]>;
  activeConversationId: Signal<string>;
  messages: Signal<ChatMessage[]>;
  bots: Signal<BotItem[]>;
  selectedEngineId: Signal<string>;
  selectedModelId: Signal<string | null>;
  reasoningEffort: Signal<ReasoningEffortLevel>;
  permissionMode: Signal<ExecutionPermissionMode>;
  serverApprovals: Signal<ApprovalItem[]>;
  pendingPermissions: Signal<PendingPermissionRequest[]>;
  timelineMarkers: Signal<TimelineMarkerItem[]>;
  activeDraft: Signal<string>;
  streaming: Signal<boolean>;
  runningConversationIds: Signal<string[]>;
  selectedModel: Accessor<GatewayModelItem | null>;
  selectConversation: (id: string) => Promise<void>;
  createNewThread: (title?: string) => Promise<ConversationItem | null>;
  persistLocalMessages: (convId: string, list: ChatMessage[]) => void;
  setActiveDraft: (text: string) => void;
}

export interface AgentHubOps {
  hubSubMode: Signal<AgentHubSubMode>;
  supervisor: Signal<SpaceSupervisorResponse | null>;
  needsYou: Signal<NeedsYouResponse | null>;
  loadingHub: Signal<boolean>;
  recalledAfterStopText: Signal<string | null>;
  composerPrefillRequest: Signal<{ seq: number; text: string } | null>;
  supervisorConversationId: Accessor<string | null>;
  supervisorDot: Accessor<SingleDotState>;
  activeWorkers: Accessor<WorkerConversationSummary[]>;
  needsYouCount: Accessor<number>;
  needsYouDot: Accessor<SingleDotState>;
  regularConversations: Accessor<ConversationItem[]>;
  loadHubOverview(): Promise<void>;
  loadNeedsYou(): Promise<void>;
  openSupervisor(): Promise<void>;
  openWorkerConversation(convId: string): Promise<void>;
  openNeedsYou(): Promise<void>;
  setHubSubMode(mode: AgentHubSubMode): void;
  recordStoppedPrompt(promptText?: string | null): void;
  consumeRecalledAfterStop(): string | null;
  clearRecalledAfterStop(): void;
  switchExecutorMidSession(req: SwitchExecutorRequest): Promise<boolean>;
  rewindToMessage(messageId: string): Promise<string | null>;
  startConversationWithBot(bot: BotItem): Promise<void>;
}

function mapApprovalModeToWire(mode: ExecutionPermissionMode): string {
  if (mode === "plan") return "read_only";
  if (mode === "auto") return "auto";
  return "ask";
}

export function createAgentHubOps(ctx: AgentHubOpsContext): AgentHubOps {
  const hubSubMode = signal<AgentHubSubMode>("chat");
  const supervisor = signal<SpaceSupervisorResponse | null>(null);
  const needsYou = signal<NeedsYouResponse | null>(null);
  const loadingHub = signal(false);
  const recalledAfterStopText = signal<string | null>(null);
  const composerPrefillRequest = signal<{ seq: number; text: string } | null>(null);
  let prefillSeq = 0;

  const isEn = () => resolvedLocale() === "en";

  const pushComposerPrefill = (text: string) => {
    prefillSeq += 1;
    ctx.setActiveDraft(text);
    composerPrefillRequest.set({ seq: prefillSeq, text });
  };

  const supervisorConversationId = computed<string | null>(() => {
    const sup = supervisor();
    if (sup?.conversation?.id) return sup.conversation.id;
    const fromList = ctx.conversations().find((c) => c.conversation_kind === "supervisor");
    return fromList?.id ?? null;
  });

  const activeWorkers = computed<WorkerConversationSummary[]>(() => {
    const supWorkers = supervisor()?.workers ?? [];
    const byId = new Map<string, WorkerConversationSummary>();
    for (const w of supWorkers) {
      if (w.status === "running" || w.status === "blocked") {
        byId.set(w.conversation.id, w);
      }
    }
    const runningSet = new Set(ctx.runningConversationIds());
    for (const c of ctx.conversations()) {
      if (c.conversation_kind !== "worker") continue;
      if (byId.has(c.id)) continue;
      const st = c.worker_status ?? (runningSet.has(c.id) ? "running" : "");
      if (st === "running" || st === "blocked") {
        byId.set(c.id, {
          conversation: c,
          parent_conversation_id: c.parent_conversation_id ?? "",
          status: st,
          bot_id: c.bot_id,
          dot_priority: resolveSingleDotState({
            attention_dot: c.attention_dot,
            needs_approval: c.needs_approval,
            blocked: st === "blocked",
            failed: c.failed,
            unread: c.unread,
          }),
        });
      }
    }
    return Array.from(byId.values());
  });

  const needsYouCount = computed<number>(() => {
    const remote = needsYou();
    if (remote) {
      const explicit =
        remote.pending_approvals.length +
        remote.blocked_workers.length +
        remote.waiting_workflows.length;
      return Math.max(remote.total_count, explicit);
    }
    const localPendingPerms = ctx
      .pendingPermissions()
      .filter((p) => p.status === "pending" || p.status === "submitting").length;
    const localServerPending = ctx.serverApprovals().filter((a) => a.status === "pending").length;
    const blockedCount = activeWorkers().filter((w) => w.status === "blocked").length;
    return localPendingPerms + localServerPending + blockedCount;
  });

  const needsYouDot = computed<SingleDotState>(() => {
    const remote = needsYou();
    if (remote) {
      return resolveSingleDotState({
        dot_priority: remote.dot_priority,
        needsYouCount: needsYouCount(),
      });
    }
    return needsYouCount() > 0 ? "needs_you" : null;
  });

  const supervisorDot = computed<SingleDotState>(() => {
    const sup = supervisor();
    const workerDots = activeWorkers().map((w) =>
      resolveSingleDotState({
        dot_priority: w.dot_priority,
        attention_dot: w.conversation.attention_dot,
        needs_approval: w.conversation.needs_approval,
        blocked: w.status === "blocked",
        failed: w.conversation.failed,
        unread: w.conversation.unread,
      }),
    );
    const selfDot = sup
      ? resolveSingleDotState({
          dot_priority: sup.dot_priority,
          attention_dot: sup.conversation.attention_dot,
          needs_approval: sup.conversation.needs_approval,
          failed: sup.conversation.failed,
          unread: sup.conversation.unread,
          needsYouCount: sup.work_capsule?.pending_approvals ?? 0,
        })
      : null;
    return mergeSingleDotStates([selfDot, ...workerDots]);
  });

  const regularConversations = computed<ConversationItem[]>(() => {
    const supId = supervisorConversationId();
    const activeWorkerIds = new Set(activeWorkers().map((w) => w.conversation.id));
    return ctx.conversations().filter((c) => {
      if (supId && c.id === supId) return false;
      if (c.conversation_kind === "supervisor") return false;
      if (activeWorkerIds.has(c.id)) return false;
      return true;
    });
  });

  const loadNeedsYou = async () => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    const res = await getAgentNeedsYou(spaceId);
    if (res) needsYou.set(res);
  };

  const loadHubOverview = async () => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    loadingHub.set(true);
    try {
      const [supRes, needsRes] = await Promise.all([
        getSpaceSupervisor(spaceId),
        getAgentNeedsYou(spaceId),
      ]);
      if (supRes) {
        supervisor.set(supRes);
        // Ensure supervisor conversation is known in the conversation cache
        ctx.conversations.update((list) =>
          list.some((c) => c.id === supRes.conversation.id)
            ? list.map((c) => (c.id === supRes.conversation.id ? { ...c, ...supRes.conversation } : c))
            : [supRes.conversation, ...list],
        );
      }
      if (needsRes) needsYou.set(needsRes);
    } finally {
      loadingHub.set(false);
    }
  };

  const openSupervisor = async () => {
    hubSubMode.set("chat");
    let supId = supervisorConversationId();
    if (!supId) {
      const supRes = await getSpaceSupervisor(activeSpaceId());
      if (supRes) {
        supervisor.set(supRes);
        supId = supRes.conversation.id;
      }
    }
    if (supId) {
      await ctx.selectConversation(supId);
      return;
    }
    // Graceful offline fallback: create or focus a dedicated local supervisor thread
    const created = await ctx.createNewThread(isEn() ? "Super Agent" : "总管");
    if (created) {
      const marked: ConversationItem = { ...created, conversation_kind: "supervisor" };
      ctx.conversations.update((list) =>
        list.map((c) => (c.id === created.id ? marked : c)),
      );
      supervisor.set({
        space_id: activeSpaceId(),
        conversation: marked,
        active_worker_count: 0,
        blocked_worker_count: 0,
        workers: [],
        dot_priority: null,
      });
    }
  };

  const openWorkerConversation = async (convId: string) => {
    hubSubMode.set("chat");
    await ctx.selectConversation(convId);
  };

  const openNeedsYou = async () => {
    hubSubMode.set("needs_you");
    await loadNeedsYou();
  };

  const setHubSubMode = (mode: AgentHubSubMode) => {
    hubSubMode.set(mode);
    if (mode === "needs_you") {
      void loadNeedsYou();
    }
  };

  const recordStoppedPrompt = (promptText?: string | null) => {
    const clean = (promptText ?? "").trim();
    if (clean) {
      recalledAfterStopText.set(clean);
      return;
    }
    const lastUser = [...ctx.messages()].reverse().find((m) => m.role === "user");
    if (lastUser?.content?.trim()) {
      recalledAfterStopText.set(lastUser.content.trim());
    }
  };

  const consumeRecalledAfterStop = (): string | null => {
    const pending = recalledAfterStopText();
    if (!pending) return null;
    recalledAfterStopText.set(null);
    return pending;
  };

  const clearRecalledAfterStop = () => {
    if (recalledAfterStopText() !== null) recalledAfterStopText.set(null);
  };

  const switchExecutorMidSession = async (req: SwitchExecutorRequest): Promise<boolean> => {
    const convId = ctx.activeConversationId();
    const spaceId = activeSpaceId();
    const payload: SwitchExecutorRequest = {
      engine: req.engine,
      provider_id: req.provider_id ?? ctx.selectedModel()?.provider_id ?? null,
      model: req.model ?? ctx.selectedModelId() ?? null,
      compute_node_id: req.compute_node_id ?? null,
      project_root: req.project_root ?? null,
      reasoning_effort: req.reasoning_effort ?? ctx.reasoningEffort(),
      approval_mode: req.approval_mode ?? mapApprovalModeToWire(ctx.permissionMode()),
      reason: req.reason ?? "user_switch",
    };

    const res = convId ? await switchConversationExecutor(spaceId, convId, payload) : null;
    const summaryLabel =
      res?.active_executor?.model ||
      res?.active_executor?.engine ||
      payload.model ||
      payload.engine ||
      (isEn() ? "Executor" : "执行器");

    if (convId && ctx.messages().length > 0) {
      const prevLast = ctx.messages()[ctx.messages().length - 1];
      const recapHint = res?.handoff_recap?.summary_markdown
        ? isEn()
          ? `Switched to ${summaryLabel} · Handoff synced`
          : `已热切至 ${summaryLabel} · 前情摘要已同步`
        : isEn()
          ? `Switched executor to ${summaryLabel}`
          : `已切换执行器至 ${summaryLabel}`;
      ctx.timelineMarkers.update((prev) => [
        ...prev,
        {
          id: `exec-switch-${Date.now()}`,
          afterMessageId: prevLast?.id ?? null,
          kind: "model_change",
          label: recapHint,
          timestamp: new Date().toISOString().slice(11, 16),
        },
      ]);
    }
    if (res?.conversation) {
      ctx.conversations.update((list) =>
        list.map((c) => (c.id === res.conversation.id ? { ...c, ...res.conversation } : c)),
      );
    }
    return Boolean(res);
  };

  const rewindToMessage = async (messageId: string): Promise<string | null> => {
    const convId = ctx.activeConversationId();
    const list = ctx.messages();
    const targetIdx = list.findIndex((m) => m.id === messageId);
    if (targetIdx < 0) return null;
    const targetMsg = list[targetIdx];
    const fallbackText = targetMsg.content;

    const res = convId
      ? await rewindConversation(activeSpaceId(), convId, {
          target_message_id: messageId,
          existing_draft: ctx.activeDraft() || null,
        })
      : null;

    const recalled = res?.restored_draft || res?.recalled_content || fallbackText;
    const kept = list.slice(0, targetIdx);
    batch(() => {
      ctx.messages.set(kept);
      if (convId) ctx.persistLocalMessages(convId, kept);
    });
    pushComposerPrefill(recalled);
    pushToast({
      title: isEn() ? "Rewound conversation to selected message" : "已回滚到该消息并填回输入框",
      severity: "neutral",
    });
    return recalled;
  };

  const startConversationWithBot = async (bot: BotItem) => {
    hubSubMode.set("chat");
    ctx.selectedEngineId.set(bot.id);
    await ctx.createNewThread(bot.name);
  };

  return {
    hubSubMode,
    supervisor,
    needsYou,
    loadingHub,
    recalledAfterStopText,
    composerPrefillRequest,
    supervisorConversationId,
    supervisorDot,
    activeWorkers,
    needsYouCount,
    needsYouDot,
    regularConversations,
    loadHubOverview,
    loadNeedsYou,
    openSupervisor,
    openWorkerConversation,
    openNeedsYou,
    setHubSubMode,
    recordStoppedPrompt,
    consumeRecalledAfterStop,
    clearRecalledAfterStop,
    switchExecutorMidSession,
    rewindToMessage,
    startConversationWithBot,
  };
}
