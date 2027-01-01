/**
 * Streaming SSE (`streamChat` / `regenerateChatMessage`), scroll-aware delta coalescing,
 * edit/resend, retry/continue, local harness `runStart`/`runSteer`/`runCancel`, and
 * HITL / AskUserQuestion response controller extracted from `agentState.ts`.
 */
import { type Accessor, batch, type Signal } from "nsh";
import { apiClient, ApiError } from "../../lib/api";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  activeServerId,
  activeSpaceId,
  pushNotification,
  pushToast,
  recordConversationActivity,
  registerActiveLocalRun,
  unregisterActiveLocalRun,
} from "../../lib/store";
import type {
  ApprovalItem,
  ChatMessage,
  ChatStreamEvent,
  ChatToolCall,
  ConversationItem,
  ExecutionPermissionMode,
  GatewayModelItem,
  MemoryHubMcpBridgeConfig,
  ReasoningEffortLevel,
} from "../../lib/types";
import { extractMentions } from "./agentEdgeReducer";
import type {
  PendingPermissionRequest,
  PermissionDecision,
  TimelineMarkerItem,
  TurnCheckpointEntry,
} from "./agentTypes";
import type { AskUserQuestionRequest } from "./AskUserQuestionCard";
import type { TurnDiagnosticMetric } from "./SessionDiagnosticsPane";
import {
  classifyStreamError,
  createDeltaCoalescer,
  type DeltaCoalescer,
  type StreamRecoveryErrorInfo,
} from "./zcodeChatModel";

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
  createNewThread: (title?: string) => Promise<ConversationItem | null>;
  selectGatewayModel: (model: GatewayModelItem) => void;
  markConvRunning: (convId: string, running: boolean) => void;
  persistLocalMessages: (convId: string, list: ChatMessage[]) => void;
  buildMemoryHubBridge: () => MemoryHubMcpBridgeConfig | null;
  drainNextQueuedMessage: () => void;
  consumePendingModelChangeLabel: () => string | null;
  setActiveRunConversationId: (convId: string | null) => void;
  getActiveRunConversationId: () => string | null;
}

export function createAgentStreamOps(ctx: AgentStreamOpsContext) {
  let streamAbort: AbortController | null = null;
  let activeDeltaCoalescer: DeltaCoalescer | null = null;
  let streamAwayFromBottom = false;
  let lastUserPrompt = "";

  const flushAndDisposeCoalescer = () => {
    if (activeDeltaCoalescer) {
      activeDeltaCoalescer.flush();
      activeDeltaCoalescer.dispose();
      activeDeltaCoalescer = null;
    }
  };

  const setStreamAwayFromBottom = (away: boolean) => {
    streamAwayFromBottom = Boolean(away);
    activeDeltaCoalescer?.setAwayFromBottom(streamAwayFromBottom);
  };

  const handleServerStreamEvents = (convId: string, assistantId: string, turnStartedAt: number) => {
    let thinkingStartedAt: number | null = null;
    flushAndDisposeCoalescer();
    const coalescer = createDeltaCoalescer(
      (chunk) => {
        if (!chunk.text && !chunk.thinking) return;
        const elapsedMs =
          thinkingStartedAt !== null ? Math.max(100, Date.now() - thinkingStartedAt) : undefined;
        ctx.messages.update((list) =>
          list.map((m) =>
            m.id === assistantId
              ? {
                  ...m,
                  content: chunk.text ? `${m.content}${chunk.text}` : m.content,
                  thinking: chunk.thinking ? `${m.thinking ?? ""}${chunk.thinking}` : m.thinking,
                  thinking_elapsed_ms: elapsedMs ?? m.thinking_elapsed_ms,
                  thinking_done:
                    chunk.text && (m.thinking || chunk.thinking) ? true : m.thinking_done,
                }
              : m,
          ),
        );
      },
      { windowMs: 16, awayWindowMs: 80 },
    );
    coalescer.setAwayFromBottom(streamAwayFromBottom);
    activeDeltaCoalescer = coalescer;

    return (ev: ChatStreamEvent) => {
      if (ev.type === "thinking_delta") {
        const chunk = ev.delta ?? ev.text ?? "";
        if (thinkingStartedAt === null) thinkingStartedAt = Date.now() - (ev.elapsed_ms ?? 0);
        coalescer.pushThinking(chunk);
        if (typeof ev.elapsed_ms === "number" && ev.elapsed_ms > 0) {
          coalescer.flush();
          ctx.messages.update((list) =>
            list.map((m) =>
              m.id === assistantId
                ? { ...m, thinking_elapsed_ms: ev.elapsed_ms, thinking_done: false }
                : m,
            ),
          );
        }
      } else if (ev.type === "delta") {
        if (ev.thinking && thinkingStartedAt === null) thinkingStartedAt = Date.now();
        if (ev.thinking) coalescer.pushThinking(ev.thinking);
        if (ev.text) coalescer.pushText(ev.text);
      } else if (ev.type === "tool_started") {
        coalescer.flush();
        const startedTool: ChatToolCall = ev.tool
          ? {
              ...ev.tool,
              started_at: ev.tool.started_at ?? Date.now(),
            }
          : {
              id: ev.call_id ?? `tool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: ev.tool_name || "tool",
              status: "running",
              args:
                typeof ev.arguments === "string" ||
                (ev.arguments !== null && typeof ev.arguments === "object" && !Array.isArray(ev.arguments))
                  ? (ev.arguments as string | Record<string, unknown>)
                  : ev.arguments !== undefined
                    ? JSON.stringify(ev.arguments)
                    : undefined,
              started_at: Date.now(),
            };
        ctx.messages.update((list) =>
          list.map((m) =>
            m.id === assistantId ? { ...m, tool_calls: [...(m.tool_calls ?? []), startedTool] } : m,
          ),
        );
      } else if (ev.type === "tool_completed") {
        coalescer.flush();
        ctx.messages.update((list) =>
          list.map((m) => {
            if (m.id !== assistantId) return m;
            const prevCalls = m.tool_calls ?? [];
            if (ev.tool) {
              const found = prevCalls.some((tc) => tc.id === ev.tool?.id);
              const nextCalls = found
                ? prevCalls.map((tc) => {
                    if (tc.id !== ev.tool?.id) return tc;
                    const durationMs =
                      ev.tool.duration_ms ??
                      (tc.started_at ? Math.max(1, Date.now() - tc.started_at) : tc.duration_ms);
                    return { ...tc, ...ev.tool, duration_ms: durationMs };
                  })
                : [...prevCalls, ev.tool];
              return { ...m, tool_calls: nextCalls };
            }
            const out = ev.output;
            if (!out) return m;
            const targetName = out.tool_name || "tool";
            const matchIdx = (() => {
              for (let i = prevCalls.length - 1; i >= 0; i -= 1) {
                const candidate = prevCalls[i];
                if (
                  candidate.status === "running" &&
                  (candidate.name === targetName || (ev.call_id && candidate.id === ev.call_id))
                ) {
                  return i;
                }
              }
              return -1;
            })();
            const resolvedStatus: ChatToolCall["status"] = out.ok ? "completed" : "failed";
            const payloadMeta = out.result_json ?? out.data;
            const dataDuration =
              payloadMeta &&
              typeof payloadMeta === "object" &&
              typeof (payloadMeta as Record<string, unknown>).duration_ms === "number"
                ? ((payloadMeta as Record<string, unknown>).duration_ms as number)
                : undefined;
            if (matchIdx >= 0) {
              const nextCalls = prevCalls.map((tc, idx) => {
                if (idx !== matchIdx) return tc;
                const durationMs =
                  dataDuration ??
                  (tc.started_at ? Math.max(1, Date.now() - tc.started_at) : tc.duration_ms);
                return {
                  ...tc,
                  status: resolvedStatus,
                  summary: out.summary || tc.summary,
                  output: out.summary || tc.output,
                  duration_ms: durationMs,
                };
              });
              return { ...m, tool_calls: nextCalls };
            }
            return {
              ...m,
              tool_calls: [
                ...prevCalls,
                {
                  id: ev.call_id ?? `tool-${Date.now()}-${prevCalls.length}`,
                  name: targetName,
                  status: resolvedStatus,
                  summary: out.summary,
                  output: out.summary,
                  duration_ms: dataDuration,
                },
              ],
            };
          }),
        );
      } else if (ev.type === "approval_required") {
        coalescer.flush();
        ctx.messages.update((list) =>
          list.map((m) => (m.id === assistantId ? { ...m, approval: ev.approval } : m)),
        );
        pushNotification({
          title: ev.approval.title,
          body: ev.approval.tool_name,
          severity: "needs-you",
          category: "approvals",
          route: "agent",
          params: { conversationId: convId },
        });
      } else if (ev.type === "completed") {
        flushAndDisposeCoalescer();
        const elapsedMs =
          thinkingStartedAt !== null ? Math.max(100, Date.now() - thinkingStartedAt) : undefined;
        const metaJson =
          ev.message?.metadata_json && typeof ev.message.metadata_json === "object"
            ? ev.message.metadata_json
            : undefined;
        const persistedThinking =
          typeof metaJson?.thinking === "string" && metaJson.thinking.trim().length > 0
            ? metaJson.thinking
            : undefined;
        const persistedThinkingMs =
          typeof metaJson?.thinking_elapsed_ms === "number" &&
          Number.isFinite(metaJson.thinking_elapsed_ms)
            ? metaJson.thinking_elapsed_ms
            : undefined;
        const promptTokens = ev.usage?.prompt_tokens ?? ev.usage?.input_tokens ?? 0;
        const completionTokens = ev.usage?.completion_tokens ?? ev.usage?.output_tokens ?? 0;
        const totalUsed = ev.usage?.total_tokens ?? (promptTokens + completionTokens || undefined);
        const cachedTokens = typeof ev.usage?.cached_tokens === "number" ? ev.usage.cached_tokens : 0;
        batch(() => {
          ctx.messages.update((list) =>
            list.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    content: ev.message?.content ?? m.content,
                    thinking: m.thinking || persistedThinking,
                    thinking_elapsed_ms:
                      persistedThinkingMs ?? elapsedMs ?? m.thinking_elapsed_ms,
                    thinking_done:
                      m.thinking || persistedThinking ? true : m.thinking_done,
                    streaming: false,
                  }
                : m,
            ),
          );
          if (typeof totalUsed === "number" && Number.isFinite(totalUsed) && totalUsed > 0) {
            ctx.contextUsedTokens.set(totalUsed);
          }
          const completedMsg = ctx.messages().find((m) => m.id === assistantId);
          ctx.turnMetrics.update((prev) => [
            ...prev,
            {
              turnId: assistantId,
              turnIndex: prev.length,
              model: ctx.selectedEngineLabel(),
              promptTokens,
              completionTokens,
              cachedTokens,
              latencyMs: Math.max(1, Date.now() - turnStartedAt),
              toolCallCount: completedMsg?.tool_calls?.length ?? 0,
              createdAt: new Date().toISOString(),
            },
          ]);
          ctx.streaming.set(false);
        });
        ctx.markConvRunning(convId, false);
        recordConversationActivity({
          conversationId: convId,
          title: ctx.activeConversation()?.title,
          severity: "unread",
        });
      } else if (ev.type === "error") {
        flushAndDisposeCoalescer();
        const curMsg = ctx.messages().find((m) => m.id === assistantId);
        const hasPartial = Boolean(curMsg?.content && curMsg.content.trim().length > 0);
        const errInfo = classifyStreamError({
          message: ev.message,
          code: ev.code,
          retryAfterSecs: ev.retry_after_secs,
          providerId: ctx.selectedModel()?.provider_id,
          partialPreserved: hasPartial,
          messageId: assistantId,
        });
        batch(() => {
          ctx.messages.update((list) =>
            list.map((m) =>
              m.id === assistantId
                ? { ...m, thinking_done: m.thinking ? true : m.thinking_done, streaming: false }
                : m,
            ),
          );
          ctx.streamError.set(errInfo);
          ctx.streaming.set(false);
          ctx.queuePaused.set(true);
        });
        ctx.markConvRunning(convId, false);
      }
    };
  };

  const sendPrompt = async (promptText: string) => {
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
      created_at: nowIso,
    };
    const assistantId = `asst-${Date.now() + 1}`;
    const engine = ctx.selectedEngineId();
    const isLocalHarness = engine.startsWith("harness:");
    const agentId = isLocalHarness ? engine.slice("harness:".length) : engine;
    const placeholderAssistant: ChatMessage = {
      id: assistantId,
      conversation_id: convId,
      role: "assistant",
      bot_name: ctx.selectedEngineLabel(),
      content: "",
      streaming: true,
      tool_calls: [],
      created_at: nowIso,
    };

    batch(() => {
      ctx.messages.update((list) => [...list, userMsg, placeholderAssistant]);
      ctx.streaming.set(true);
    });
    ctx.markConvRunning(convId, true);

    if (isLocalHarness) {
      ctx.setActiveRunConversationId(convId);
      ctx.persistLocalMessages(convId, ctx.messages());
      const root = ctx.repoRoot().trim();
      if (root) {
        void nativeBridge
          .gitCheckpointCreate(root, { label: `turn-${assistantId}` })
          .then((ckpt) => {
            if (ckpt?.checkpointId) {
              ctx.turnCheckpoints.update((prev) => ({
                ...prev,
                [assistantId]: {
                  checkpointId: ckpt.checkpointId,
                  files: (ckpt.files ?? []).map((f) => ({ path: f.path, added: 0, deleted: 0 })),
                },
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
        const settled = ctx.messages().map((m) => (m.id === assistantId ? { ...m, streaming: false } : m));
        batch(() => {
          ctx.messages.set(settled);
          ctx.streamError.set(errInfo);
          ctx.streaming.set(false);
          ctx.activeRunId.set(null);
        });
        ctx.markConvRunning(convId, false);
        ctx.setActiveRunConversationId(null);
        ctx.persistLocalMessages(convId, settled);
        pushToast({ title: t("agent.err.engineStartToast"), description: msg, severity: "danger" });
      }
      return;
    }

    streamAbort?.abort();
    streamAbort = new AbortController();
    const onStreamEvent = handleServerStreamEvents(convId, assistantId, turnStartedAt);
    try {
      const supportedEfforts = ctx.supportedEffortLevels();
      const activeModel = ctx.selectedModel();
      await apiClient.streamChat(
        convId,
        {
          content: trimmed,
          bot_id: engine === "space:default" ? null : agentId,
          mentions,
          provider_id: activeModel?.provider_id ?? undefined,
          model_override: activeModel?.id ?? ctx.selectedModelId() ?? undefined,
          reasoning_effort: supportedEfforts.length > 0 ? ctx.reasoningEffort() : undefined,
        },
        onStreamEvent,
        streamAbort.signal,
      );
      flushAndDisposeCoalescer();
      ctx.streaming.set(false);
      ctx.markConvRunning(convId, false);
      ctx.drainNextQueuedMessage();
    } catch (err) {
      flushAndDisposeCoalescer();
      if (streamAbort?.signal.aborted) {
        ctx.streaming.set(false);
        ctx.markConvRunning(convId, false);
        return;
      }
      const curMsg = ctx.messages().find((m) => m.id === assistantId);
      const hasPartial = Boolean(curMsg?.content && curMsg.content.trim().length > 0);
      const apiErr = err instanceof ApiError ? err : null;
      const errInfo = classifyStreamError({
        message: err instanceof Error ? err.message : String(err),
        code: apiErr?.code,
        status: apiErr?.status,
        data: apiErr?.data,
        providerId: ctx.selectedModel()?.provider_id,
        partialPreserved: hasPartial,
        messageId: assistantId,
      });
      batch(() => {
        ctx.messages.update((list) =>
          list.map((m) =>
            m.id === assistantId
              ? { ...m, thinking_done: m.thinking ? true : m.thinking_done, streaming: false }
              : m,
          ),
        );
        ctx.streamError.set(errInfo);
        ctx.streaming.set(false);
        ctx.queuePaused.set(true);
      });
      ctx.markConvRunning(convId, false);
    }
  };

  const cancelActiveRun = async () => {
    const runId = ctx.activeRunId();
    flushAndDisposeCoalescer();
    streamAbort?.abort();
    streamAbort = null;
    try {
      if (runId) {
        await nativeBridge.runCancel(runId, "user_cancelled");
      } else if (ctx.activeConversationId()) {
        await apiClient.stopConversation(ctx.activeConversationId()).catch(() => undefined);
      }
    } finally {
      if (runId) unregisterActiveLocalRun(runId);
      const finishedConv = ctx.getActiveRunConversationId() ?? ctx.activeConversationId();
      ctx.setActiveRunConversationId(null);
      const settled = ctx.messages().map((m) => (m.streaming ? { ...m, streaming: false } : m));
      batch(() => {
        ctx.streaming.set(false);
        ctx.activeRunId.set(null);
        ctx.messages.set(settled);
      });
      if (finishedConv) {
        ctx.markConvRunning(finishedConv, false);
        if (finishedConv === ctx.activeConversationId()) {
          ctx.persistLocalMessages(finishedConv, settled);
        }
      }
    }
  };

  const regenerateMessage = async (messageId?: string, editedContent?: string) => {
    const convId = ctx.activeConversationId();
    if (!convId) return;
    if (ctx.streaming()) await cancelActiveRun();
    ctx.streamError.set(null);

    const list = ctx.messages();
    const targetIdx = messageId ? list.findIndex((m) => m.id === messageId) : list.length - 1;
    const prefix = targetIdx >= 0 ? list.slice(0, targetIdx) : list;
    const assistantId = `regen-${Date.now()}`;
    const turnStartedAt = Date.now();
    const placeholder: ChatMessage = {
      id: assistantId,
      conversation_id: convId,
      role: "assistant",
      bot_name: ctx.selectedEngineLabel(),
      content: "",
      streaming: true,
      tool_calls: [],
      created_at: new Date().toISOString(),
    };
    const nextPrefix = editedContent
      ? [
          ...prefix,
          {
            id: messageId ?? `user-${Date.now()}`,
            conversation_id: convId,
            role: "user" as const,
            content: editedContent,
            created_at: new Date().toISOString(),
          },
        ]
      : prefix;

    batch(() => {
      ctx.messages.set([...nextPrefix, placeholder]);
      ctx.streaming.set(true);
      ctx.editingMessage.set(null);
    });
    ctx.markConvRunning(convId, true);

    streamAbort?.abort();
    streamAbort = new AbortController();
    const onStreamEvent = handleServerStreamEvents(convId, assistantId, turnStartedAt);
    try {
      const supportedEfforts = ctx.supportedEffortLevels();
      const activeModel = ctx.selectedModel();
      await apiClient.regenerateChatMessage(
        convId,
        {
          message_id: messageId ?? null,
          content: editedContent ?? null,
          provider_id: activeModel?.provider_id ?? null,
          model_override: activeModel?.id ?? ctx.selectedModelId() ?? null,
          reasoning_effort: supportedEfforts.length > 0 ? ctx.reasoningEffort() : null,
        },
        onStreamEvent,
        streamAbort.signal,
      );
      flushAndDisposeCoalescer();
      ctx.streaming.set(false);
      ctx.markConvRunning(convId, false);
    } catch (err) {
      flushAndDisposeCoalescer();
      const apiErr = err instanceof ApiError ? err : null;
      batch(() => {
        ctx.messages.update((items) =>
          items.map((m) => (m.id === assistantId ? { ...m, streaming: false } : m)),
        );
        ctx.streamError.set(
          classifyStreamError({
            message: err instanceof Error ? err.message : String(err),
            code: apiErr?.code,
            status: apiErr?.status,
            data: apiErr?.data,
            providerId: ctx.selectedModel()?.provider_id,
            partialPreserved: false,
            messageId: assistantId,
          }),
        );
        ctx.streaming.set(false);
      });
      ctx.markConvRunning(convId, false);
    }
  };

  const startEditMessage = (msg: ChatMessage) => ctx.editingMessage.set(msg);
  const cancelEditMessage = () => ctx.editingMessage.set(null);
  const submitEditedMessage = async (newContent: string) => {
    const clean = newContent.trim();
    const target = ctx.editingMessage();
    if (!clean || !target) return;
    if (ctx.selectedEngineId().startsWith("harness:")) {
      ctx.editingMessage.set(null);
      await sendPrompt(clean);
      return;
    }
    await regenerateMessage(target.id, clean);
  };

  const retryLastTurn = async () => {
    const lastAssistant = [...ctx.messages()].reverse().find((m) => m.role === "assistant");
    if (lastAssistant && !ctx.selectedEngineId().startsWith("harness:")) {
      await regenerateMessage(lastAssistant.id);
      return;
    }
    if (lastUserPrompt) await sendPrompt(lastUserPrompt);
  };

  const continuePartialReply = async () => {
    ctx.streamError.set(null);
    await sendPrompt("Continue from where you stopped.");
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
      if (convId === ctx.activeConversationId()) {
        const nextList = [...ctx.messages(), steerMsg];
        ctx.messages.set(nextList);
        ctx.persistLocalMessages(convId, nextList);
      } else if (convId) {
        ctx.persistLocalMessages(convId, [...(ctx.localTranscripts.get(convId) ?? []), steerMsg]);
      }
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

  const decideServerApproval = async (approval: ApprovalItem, decision: "approved" | "rejected") => {
    try {
      const updated = await apiClient.decideApproval(approval.id, decision);
      batch(() => {
        ctx.messages.update((list) =>
          list.map((m) => (m.approval?.id === approval.id ? { ...m, approval: updated } : m)),
        );
        ctx.serverApprovals.update((list) => list.filter((a) => a.id !== approval.id));
      });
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
    streamAbort?.abort();
    streamAbort = null;
  };

  return {
    flushAndDisposeCoalescer,
    setStreamAwayFromBottom,
    sendPrompt,
    cancelActiveRun,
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
