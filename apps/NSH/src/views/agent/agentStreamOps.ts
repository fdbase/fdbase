/**
 * Streaming SSE (`streamChat` / `editMessageAndResend` / `regenerateMessage`),
 * per-conversation stream isolation, local harness `runStart`/`runSteer`/`runCancel`,
 * and HITL / AskUserQuestion controller.
 */
import { type Accessor, batch, type Signal } from "nsh";
import { apiClient, ApiError } from "../../lib/api";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  activeServerId, activeSpaceId, pushToast,
  registerActiveLocalRun, unregisterActiveLocalRun,
} from "../../lib/store";
import type {
  ApprovalItem, ChatAttachmentInput, ChatMessage, ChatMessageAttachment,
  ChatStreamEvent, ConversationItem, ExecutionPermissionMode, GatewayModelItem,
  MemoryHubMcpBridgeConfig, ReasoningEffortLevel,
} from "../../lib/types";
import type { ConvIsolationRegistry } from "./agentConvIsolation";
import { extractMentions } from "./agentEdgeReducer";
import { createServerSseHandler } from "./agentServerSse";
import type {
  PendingPermissionRequest,
  PermissionDecision,
  TimelineMarkerItem,
  TurnCheckpointEntry,
} from "./agentTypes";
import type { AskUserQuestionRequest } from "./AskUserQuestionCard";
import { prepareMessagesForRegenerate, truncateMessagesForEdit } from "./edgeEventReducer";
import type { TurnDiagnosticMetric } from "./SessionDiagnosticsPane";
import {
  classifyStreamError,
  type DeltaCoalescer,
  type StreamRecoveryErrorInfo,
} from "./zcodeChatModel";

export interface SendPromptOptions {
  attachments?: ChatAttachmentInput[];
  workspaceRefs?: string[];
  displayAttachments?: ChatMessageAttachment[];
  onSendFailure?: () => void;
}

export interface AgentStreamOpsContext {
  activeConversationId: Signal<string>;
  selectedEngineId: Signal<string>;
  gatewayModels: Signal<GatewayModelItem[]>;
  selectedModelId: Signal<string | null>;
  reasoningEffort: Signal<ReasoningEffortLevel>;
  permissionMode: Signal<ExecutionPermissionMode>;
  memoryHubEnabled: Signal<boolean>;
  queuePaused: Signal<boolean>;
  contextUsedTokens: Signal<number>;
  messages: Signal<ChatMessage[]>;
  timelineMarkers: Signal<TimelineMarkerItem[]>;
  turnCheckpoints: Signal<Record<string, TurnCheckpointEntry>>;
  turnMetrics: Signal<TurnDiagnosticMetric[]>;
  pendingPermissions: Signal<PendingPermissionRequest[]>;
  pendingQuestions: Signal<AskUserQuestionRequest[]>;
  serverApprovals: Signal<ApprovalItem[]>;
  editingMessage: Signal<ChatMessage | null>;
  streamError: Signal<StreamRecoveryErrorInfo | null>;
  streaming: Signal<boolean>;
  activeRunId: Signal<string | null>;
  repoRoot: Signal<string>;
  activeWorktreeThreadId: Signal<string | null>;
  activeConversation: Accessor<ConversationItem | null>;
  selectedModel: Accessor<GatewayModelItem | null>;
  supportedEffortLevels: Accessor<ReasoningEffortLevel[]>;
  selectedEngineLabel: Accessor<string>;
  localTranscripts: Map<string, ChatMessage[]>;
  convIsolation: ConvIsolationRegistry;
  createNewThread: (title?: string) => Promise<ConversationItem | null>;
  selectGatewayModel: (model: GatewayModelItem) => void;
  markConvRunning: (convId: string, running: boolean) => void;
  persistLocalMessages: (convId: string, list: ChatMessage[]) => void;
  reloadConversationMessages: (convId: string) => Promise<void>;
  buildMemoryHubBridge: () => MemoryHubMcpBridgeConfig | null;
  drainNextQueuedMessage: () => void;
  consumePendingModelChangeLabel: () => string | null;
  setActiveRunConversationId: (convId: string | null) => void;
  getActiveRunConversationId: () => string | null;
}

export function createAgentStreamOps(ctx: AgentStreamOpsContext) {
  const streamAborts = new Map<string, AbortController>();
  const deltaCoalescers = new Map<string, DeltaCoalescer>();
  let streamAwayFromBottom = false;
  let lastUserPrompt = "";

  const flushAndDisposeCoalescer = (convId?: string) => {
    if (convId) {
      const c = deltaCoalescers.get(convId);
      if (c) {
        c.flush();
        c.dispose();
        deltaCoalescers.delete(convId);
      }
      return;
    }
    for (const c of deltaCoalescers.values()) {
      c.flush();
      c.dispose();
    }
    deltaCoalescers.clear();
  };

  const setStreamAwayFromBottom = (away: boolean) => {
    streamAwayFromBottom = Boolean(away);
    deltaCoalescers.get(ctx.activeConversationId())?.setAwayFromBottom(streamAwayFromBottom);
  };

  const isActiveConv = (convId: string) => ctx.activeConversationId() === convId;
  const readConvMessages = (convId: string): ChatMessage[] =>
    isActiveConv(convId) ? ctx.messages() : (ctx.localTranscripts.get(convId) ?? []);
  const updateConvMessages = (
    convId: string,
    updater: (list: ChatMessage[]) => ChatMessage[],
  ): ChatMessage[] => {
    const next = updater(readConvMessages(convId));
    ctx.localTranscripts.set(convId, next);
    if (isActiveConv(convId)) ctx.messages.set(next);
    return next;
  };
  const setConvStreamError = (
    convId: string,
    errInfo: StreamRecoveryErrorInfo | null,
    pauseQueue = false,
  ) => {
    if (isActiveConv(convId)) {
      ctx.streamError.set(errInfo);
      if (pauseQueue) ctx.queuePaused.set(true);
    } else {
      ctx.convIsolation.update(convId, (prev) => ({
        ...prev,
        streamError: errInfo,
        queuePaused: pauseQueue ? true : prev.queuePaused,
      }));
    }
  };

  const buildModelParams = () => {
    const supportedEfforts = ctx.supportedEffortLevels();
    const activeModel = ctx.selectedModel();
    return {
      provider_id: activeModel?.provider_id ?? undefined,
      model_override: activeModel?.id ?? ctx.selectedModelId() ?? undefined,
      reasoning_effort: supportedEfforts.length > 0 ? ctx.reasoningEffort() : undefined,
    };
  };

  const makePlaceholder = (id: string, convId: string, createdAt = new Date().toISOString()): ChatMessage => ({
    id,
    conversation_id: convId,
    role: "assistant",
    bot_name: ctx.selectedEngineLabel(),
    content: "",
    streaming: true,
    tool_calls: [],
    created_at: createdAt,
  });

  const runServerSseTurn = async (params: {
    convId: string;
    assistantId: string;
    userId?: string;
    turnStartedAt: number;
    rollbackSnapshot?: ChatMessage[];
    pauseQueueOnError?: boolean;
    toastOnError?: boolean;
    drainQueueOnFinish?: boolean;
    onSendFailure?: () => void;
    execute: (onEvent: (ev: ChatStreamEvent) => void, signal: AbortSignal) => Promise<void>;
  }) => {
    const { convId } = params;
    streamAborts.get(convId)?.abort();
    const abort = new AbortController();
    streamAborts.set(convId, abort);
    const handler = createServerSseHandler({
      convId,
      initialAssistantId: params.assistantId,
      initialUserId: params.userId,
      turnStartedAt: params.turnStartedAt,
      isActiveConv,
      readConvMessages,
      updateConvMessages,
      setConvStreamError,
      flushAndDisposeCoalescer,
      deltaCoalescers,
      getStreamAwayFromBottom: () => streamAwayFromBottom,
      streaming: ctx.streaming,
      contextUsedTokens: ctx.contextUsedTokens,
      turnMetrics: ctx.turnMetrics,
      activeConversation: ctx.activeConversation,
      selectedModel: ctx.selectedModel,
      selectedEngineLabel: ctx.selectedEngineLabel,
      convIsolation: ctx.convIsolation,
      markConvRunning: ctx.markConvRunning,
      rollbackSnapshot: params.rollbackSnapshot,
      toastOnError: params.toastOnError,
    });
    const settleAssistantMessage = (curId: string) => {
      updateConvMessages(convId, (list) =>
        list.map((m) =>
          m.id === curId
            ? {
                ...m,
                thinking_done: m.thinking ? true : m.thinking_done,
                streaming: false,
                tool_calls: (m.tool_calls ?? []).map((tc) =>
                  tc.status === "running" ? { ...tc, status: "failed" as const } : tc,
                ),
              }
            : m,
        ),
      );
    };
    let receivedError = false;
    const dispatchEvent = (ev: ChatStreamEvent) => {
      if (ev.type === "error") receivedError = true;
      handler.onEvent(ev);
    };
    try {
      await params.execute(dispatchEvent, abort.signal);
      flushAndDisposeCoalescer(convId);
      const curId = handler.getCurrentAssistantId();
      const curMsg = readConvMessages(convId).find((m) => m.id === curId);
      const hasPartial = Boolean(curMsg?.content?.trim()) || handler.hasReceivedOutput();
      if (!handler.hasReceivedTerminal()) {
        if (params.rollbackSnapshot && !hasPartial) updateConvMessages(convId, () => params.rollbackSnapshot!);
        else settleAssistantMessage(curId);
        if (!hasPartial && !abort.signal.aborted) params.onSendFailure?.();
      } else if (receivedError && !hasPartial) {
        params.onSendFailure?.();
      }
      if (isActiveConv(convId)) ctx.streaming.set(false);
      ctx.markConvRunning(convId, false);
      if (params.drainQueueOnFinish && isActiveConv(convId)) ctx.drainNextQueuedMessage();
    } catch (err) {
      flushAndDisposeCoalescer(convId);
      if (abort.signal.aborted) {
        if (isActiveConv(convId)) ctx.streaming.set(false);
        ctx.markConvRunning(convId, false);
        return;
      }
      const curId = handler.getCurrentAssistantId();
      const curMsg = readConvMessages(convId).find((m) => m.id === curId);
      const hasPartial = Boolean(curMsg?.content && curMsg.content.trim().length > 0) || handler.hasReceivedOutput();
      const apiErr = err instanceof ApiError ? err : null;
      const errMsg = err instanceof Error ? err.message : String(err);
      const errInfo = classifyStreamError({
        message: errMsg,
        code: apiErr?.code,
        status: apiErr?.status,
        data: apiErr?.data,
        providerId: ctx.selectedModel()?.provider_id,
        partialPreserved: hasPartial,
        messageId: curId,
      });
      batch(() => {
        if (params.rollbackSnapshot && !hasPartial) {
          updateConvMessages(convId, () => params.rollbackSnapshot!);
        } else {
          settleAssistantMessage(curId);
        }
        setConvStreamError(convId, errInfo, Boolean(params.pauseQueueOnError));
        if (isActiveConv(convId)) ctx.streaming.set(false);
      });
      if (!hasPartial) params.onSendFailure?.();
      ctx.markConvRunning(convId, false);
      if (params.toastOnError) {
        pushToast({ title: t("agent.err.execFailed"), description: errMsg, severity: "danger" });
      }
    } finally {
      if (streamAborts.get(convId) === abort) streamAborts.delete(convId);
    }
  };

  const sendPrompt = async (promptText: string, opts?: SendPromptOptions) => {
    const trimmed = promptText.trim();
    if (!trimmed) return;
    lastUserPrompt = trimmed;
    ctx.streamError.set(null);

    let convId = ctx.activeConversationId();
    if (!convId) {
      const created = await ctx.createNewThread(trimmed.slice(0, 28));
      if (!created) return;
      convId = created.id;
    }

    const markerLabel = ctx.consumePendingModelChangeLabel();
    if (markerLabel) {
      const prevLast = ctx.messages()[ctx.messages().length - 1];
      ctx.timelineMarkers.update((prev) => [
        ...prev,
        {
          id: `marker-${Date.now()}`,
          afterMessageId: prevLast?.id ?? null,
          kind: "model_change",
          label: markerLabel,
          timestamp: new Date().toISOString().slice(11, 16),
        },
      ]);
    }

    const mentions = extractMentions(trimmed);
    const nowIso = new Date().toISOString();
    const turnStartedAt = Date.now();
    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      conversation_id: convId,
      role: "user",
      content: trimmed,
      attachments: opts?.displayAttachments?.length ? opts.displayAttachments : undefined,
      workspace_refs: opts?.workspaceRefs?.length ? opts.workspaceRefs : undefined,
      created_at: nowIso,
    };
    const assistantId = `asst-${Date.now() + 1}`;
    const engine = ctx.selectedEngineId();
    const isLocalHarness = engine.startsWith("harness:");
    const agentId = isLocalHarness ? engine.slice("harness:".length) : engine;

    batch(() => {
      updateConvMessages(convId, (list) => [...list, userMsg, makePlaceholder(assistantId, convId, nowIso)]);
      if (isActiveConv(convId)) ctx.streaming.set(true);
    });
    ctx.markConvRunning(convId, true);

    if (isLocalHarness) {
      ctx.setActiveRunConversationId(convId);
      ctx.persistLocalMessages(convId, readConvMessages(convId));
      const root = ctx.repoRoot().trim();
      if (root) {
        void nativeBridge
          .gitCheckpointCreate(root, { label: `turn-${assistantId}` })
          .then((ckpt) => {
            if (!ckpt?.checkpointId) return;
            const entry: TurnCheckpointEntry = {
              checkpointId: ckpt.checkpointId,
              files: (ckpt.files ?? []).map((f) => ({ path: f.path, added: 0, deleted: 0 })),
            };
            if (isActiveConv(convId)) {
              ctx.turnCheckpoints.update((prev) => ({ ...prev, [assistantId]: entry }));
            } else {
              ctx.convIsolation.update(convId, (prev) => ({
                ...prev,
                turnCheckpoints: { ...prev.turnCheckpoints, [assistantId]: entry },
              }));
            }
          })
          .catch(() => undefined);
      }

      try {
        const mode = ctx.permissionMode();
        const res = await nativeBridge.runStart({
          agentId,
          prompt: trimmed,
          cwd: root || ".",
          threadId: ctx.activeWorktreeThreadId() ?? convId,
          conversationId: convId,
          serverId: activeServerId() || undefined,
          model: ctx.selectedModelId() || undefined,
          reasoningEffort: ctx.reasoningEffort(),
          permissionMode: mode,
          planMode: mode === "plan",
          spaceId: activeSpaceId() || undefined,
          memoryHubEnabled: ctx.memoryHubEnabled(),
          memoryHubMcp: ctx.buildMemoryHubBridge(),
        });
        ctx.activeRunId.set(res.runId);
        registerActiveLocalRun(res.runId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const errInfo = classifyStreamError({ message: msg, partialPreserved: false, messageId: assistantId });
        const settled = updateConvMessages(convId, (list) =>
          list.map((m) => (m.id === assistantId ? { ...m, streaming: false } : m)),
        );
        batch(() => {
          setConvStreamError(convId, errInfo, false);
          if (isActiveConv(convId)) ctx.streaming.set(false);
          ctx.activeRunId.set(null);
        });
        ctx.markConvRunning(convId, false);
        ctx.setActiveRunConversationId(null);
        ctx.persistLocalMessages(convId, settled);
        opts?.onSendFailure?.();
        pushToast({ title: t("agent.err.engineStartToast"), description: msg, severity: "danger" });
      }
      return;
    }

    await runServerSseTurn({
      convId, assistantId, userId: userMsg.id, turnStartedAt,
      pauseQueueOnError: true, drainQueueOnFinish: true, onSendFailure: opts?.onSendFailure,
      execute: (onEvent, signal) =>
        apiClient.streamChat(
          convId,
          {
            content: trimmed,
            bot_id: engine === "space:default" ? null : agentId,
            mentions,
            ...buildModelParams(),
            ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
            ...(opts?.workspaceRefs?.length ? { workspace_refs: opts.workspaceRefs } : {}),
          },
          onEvent,
          signal,
        ),
    });
  };

  const cancelActiveRun = async (targetConvId?: string) => {
    const convId = targetConvId ?? ctx.activeConversationId();
    const runId = ctx.activeRunId();
    flushAndDisposeCoalescer(convId);
    const abort = convId ? streamAborts.get(convId) : undefined;
    if (abort) {
      abort.abort();
      streamAborts.delete(convId);
    }
    try {
      if (runId && (!targetConvId || ctx.getActiveRunConversationId() === targetConvId)) {
        await nativeBridge.runCancel(runId, "user_cancelled");
      } else if (convId) {
        await apiClient.stopConversation(convId).catch(() => undefined);
      }
    } finally {
      if (runId && (!targetConvId || ctx.getActiveRunConversationId() === targetConvId)) {
        unregisterActiveLocalRun(runId);
        ctx.activeRunId.set(null);
        ctx.setActiveRunConversationId(null);
      }
      const settled = convId
        ? updateConvMessages(convId, (list) => list.map((m) => (m.streaming ? { ...m, streaming: false } : m)))
        : ctx.messages().map((m) => (m.streaming ? { ...m, streaming: false } : m));
      if (!convId || isActiveConv(convId)) ctx.streaming.set(false);
      if (convId) {
        ctx.markConvRunning(convId, false);
        ctx.persistLocalMessages(convId, settled);
      }
    }
  };

  const editMessageAndResend = async (
    messageId: string,
    nextContent: string,
    opts?: { attachments?: ChatAttachmentInput[]; workspaceRefs?: string[] },
  ) => {
    const convId = ctx.activeConversationId();
    if (!convId) return;
    const snapshot = [...ctx.messages()];
    const res = truncateMessagesForEdit(snapshot, messageId, nextContent);
    if (!res.found || !res.editedMessage) return;
    if (ctx.streaming()) await cancelActiveRun(convId);
    if (ctx.selectedEngineId().startsWith("harness:")) {
      ctx.messages.set(res.prefixMessages);
      ctx.persistLocalMessages(convId, res.prefixMessages);
      await sendPrompt(res.editedMessage.content);
      return;
    }
    ctx.streamError.set(null);
    const assistantId = `edit-asst-${Date.now()}`;
    batch(() => {
      updateConvMessages(convId, () => [...res.prefixMessages, res.editedMessage!, makePlaceholder(assistantId, convId)]);
      ctx.streaming.set(true);
      ctx.editingMessage.set(null);
    });
    ctx.markConvRunning(convId, true);
    await runServerSseTurn({
      convId,
      assistantId,
      userId: messageId,
      turnStartedAt: Date.now(),
      rollbackSnapshot: snapshot,
      toastOnError: true,
      execute: (onEvent, signal) =>
        apiClient.editMessageAndResend(
          convId,
          messageId,
          {
            content: res.editedMessage!.content,
            ...buildModelParams(),
            ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
            ...(opts?.workspaceRefs?.length ? { workspace_refs: opts.workspaceRefs } : {}),
          },
          onEvent,
          signal,
        ),
    });
  };

  const regenerateLastReply = async (assistantMessageId?: string) => {
    const convId = ctx.activeConversationId();
    if (!convId) return;
    const snapshot = [...ctx.messages()];
    const res = prepareMessagesForRegenerate(snapshot, assistantMessageId);
    if (!res.ok || !res.prompt || !res.targetAssistantMessage) return;
    if (ctx.streaming()) await cancelActiveRun(convId);
    if (ctx.selectedEngineId().startsWith("harness:")) {
      ctx.messages.set(res.prefixMessages);
      ctx.persistLocalMessages(convId, res.prefixMessages);
      await sendPrompt(res.prompt);
      return;
    }
    ctx.streamError.set(null);
    const targetAssistantId = res.targetAssistantMessage.id;
    const assistantId = `regen-${Date.now()}`;
    batch(() => {
      updateConvMessages(convId, () => [...res.messages, makePlaceholder(assistantId, convId)]);
      ctx.streaming.set(true);
      ctx.editingMessage.set(null);
    });
    ctx.markConvRunning(convId, true);
    await runServerSseTurn({
      convId,
      assistantId,
      turnStartedAt: Date.now(),
      rollbackSnapshot: snapshot,
      toastOnError: true,
      execute: (onEvent, signal) =>
        apiClient.regenerateMessage(convId, targetAssistantId, buildModelParams(), onEvent, signal),
    });
  };

  const regenerateMessage = async (messageId?: string, editedContent?: string) => {
    if (messageId && editedContent && editedContent.trim()) {
      await editMessageAndResend(messageId, editedContent);
    } else {
      await regenerateLastReply(messageId);
    }
  };

  const startEditMessage = (msg: ChatMessage) => ctx.editingMessage.set(msg);
  const cancelEditMessage = () => ctx.editingMessage.set(null);
  const submitEditedMessage = async (newContent: string) => {
    const clean = newContent.trim();
    const target = ctx.editingMessage();
    if (!clean || !target) return;
    await editMessageAndResend(target.id, clean);
  };

  const retryLastTurn = async () => {
    const lastAssistant = [...ctx.messages()].reverse().find((m) => m.role === "assistant");
    if (lastAssistant && !ctx.selectedEngineId().startsWith("harness:")) {
      await regenerateLastReply(lastAssistant.id);
      return;
    }
    if (lastUserPrompt) await sendPrompt(lastUserPrompt);
  };

  const continuePartialReply = async () => {
    ctx.streamError.set(null);
    await sendPrompt(t("agent.stream.continuePrompt"));
  };

  const switchToBackupModel = (): boolean => {
    const alt = ctx.gatewayModels().find((m) => m.id !== ctx.selectedModelId());
    if (!alt) return false;
    ctx.selectGatewayModel(alt);
    ctx.streamError.set(null);
    return true;
  };

  const steerActiveRun = async (promptText: string) => {
    const trimmed = promptText.trim();
    const runId = ctx.activeRunId();
    if (!trimmed || !runId) return;
    try {
      await nativeBridge.runSteer(runId, trimmed, "append");
      const convId = ctx.getActiveRunConversationId() ?? ctx.activeConversationId();
      const steerMsg: ChatMessage = {
        id: `steer-${Date.now()}`,
        conversation_id: convId,
        role: "user",
        content: trimmed,
        created_at: new Date().toISOString(),
      };
      const nextList = updateConvMessages(convId, (list) => [...list, steerMsg]);
      if (convId) ctx.persistLocalMessages(convId, nextList);
    } catch (err) {
      pushToast({
        title: t("agent.err.steerFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const respondPermission = async (
    requestId: string,
    decision: PermissionDecision,
    note?: string,
  ) => {
    const target = ctx.pendingPermissions().find((p) => p.requestId === requestId);
    if (!target) return;
    ctx.pendingPermissions.update((list) =>
      list.map((p) => (p.requestId === requestId ? { ...p, status: "submitting", error: null } : p)),
    );
    try {
      await nativeBridge.runRespondPermission({
        runId: target.runId,
        requestId,
        decision,
        note: note ?? null,
        reason: decision === "deny" ? (note ?? null) : null,
      });
      ctx.pendingPermissions.update((list) =>
        list.map((p) => (p.requestId === requestId ? { ...p, status: decision } : p)),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.pendingPermissions.update((list) =>
        list.map((p) => (p.requestId === requestId ? { ...p, status: "pending", error: msg } : p)),
      );
    }
  };

  const decideServerApproval = async (
    approval: ApprovalItem,
    decision: "approve" | "reject" | "approved" | "rejected",
  ) => {
    const convId = approval.conversation_id || ctx.activeConversationId();
    try {
      const updated = await apiClient.decideApproval(approval.id, decision);
      batch(() => {
        if (convId) {
          updateConvMessages(convId, (list) =>
            list.map((m) => (m.approval?.id === approval.id ? { ...m, approval: updated } : m)),
          );
        } else {
          ctx.messages.update((list) =>
            list.map((m) => (m.approval?.id === approval.id ? { ...m, approval: updated } : m)),
          );
        }
        ctx.serverApprovals.update((list) => list.filter((a) => a.id !== approval.id));
      });
      if (convId) await ctx.reloadConversationMessages(convId);
    } catch (err) {
      pushToast({
        title: t("agent.err.approvalFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const submitQuestionAnswer = async (requestId: string, answers: Record<string, string[]>) => {
    ctx.pendingQuestions.update((list) =>
      list.map((q) => (q.requestId === requestId ? { ...q, status: "answered" } : q)),
    );
    const summaryLines = Object.entries(answers)
      .map(([k, vals]) => `${k}: ${vals.join(", ")}`)
      .join("\n");
    const runId = ctx.activeRunId();
    if (runId && summaryLines) {
      await nativeBridge.runSteer(runId, summaryLines, "append").catch(() => undefined);
    }
  };

  const dispose = () => {
    flushAndDisposeCoalescer();
    for (const abort of streamAborts.values()) abort.abort();
    streamAborts.clear();
  };

  return {
    flushAndDisposeCoalescer,
    setStreamAwayFromBottom,
    sendPrompt,
    cancelActiveRun,
    editMessageAndResend,
    regenerateLastReply,
    regenerateMessage,
    startEditMessage,
    cancelEditMessage,
    submitEditedMessage,
    retryLastTurn,
    continuePartialReply,
    switchToBackupModel,
    steerActiveRun,
    respondPermission,
    decideServerApproval,
    submitQuestionAnswer,
    dispose,
  };
}
