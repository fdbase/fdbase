/**
 * Server SSE event handler factory extracted from `agentStreamOps.ts` to keep every file modular.
 * Handles `message_started` UUID sync, delta coalescing, `tool_started`/`tool_completed`,
 * `approval_required` normalization, `compaction`, `cancelled`, `completed`, and `error`.
 */
import { type Accessor, batch, type Signal } from "nsh";
import { normalizeServerApproval } from "../../lib/chatApiHelpers";
import { t } from "../../lib/i18n";
import { pushNotification, pushToast, recordConversationActivity } from "../../lib/store";
import type {
  ChatMessage,
  ChatStreamEvent,
  ChatToolCall,
  ConversationItem,
  GatewayModelItem,
} from "../../lib/types";
import {
  type ConvIsolationRegistry,
  encodeServerCompactionMessage,
} from "./agentConvIsolation";
import type { TurnDiagnosticMetric } from "./SessionDiagnosticsPane";
import {
  classifyStreamError,
  createDeltaCoalescer,
  type DeltaCoalescer,
  type StreamRecoveryErrorInfo,
} from "./zcodeChatModel";

export interface ServerSseHandlerDeps {
  convId: string;
  initialAssistantId: string;
  initialUserId?: string;
  turnStartedAt: number;
  isActiveConv: (convId: string) => boolean;
  readConvMessages: (convId: string) => ChatMessage[];
  updateConvMessages: (convId: string, updater: (list: ChatMessage[]) => ChatMessage[]) => ChatMessage[];
  setConvStreamError: (convId: string, errInfo: StreamRecoveryErrorInfo | null, pauseQueue?: boolean) => void;
  flushAndDisposeCoalescer: (convId?: string) => void;
  deltaCoalescers: Map<string, DeltaCoalescer>;
  getStreamAwayFromBottom: () => boolean;
  streaming: Signal<boolean>;
  contextUsedTokens: Signal<number>;
  turnMetrics: Signal<TurnDiagnosticMetric[]>;
  activeConversation: Accessor<ConversationItem | null>;
  selectedModel: Accessor<GatewayModelItem | null>;
  selectedEngineLabel: Accessor<string>;
  convIsolation: ConvIsolationRegistry;
  markConvRunning: (convId: string, running: boolean) => void;
  rollbackSnapshot?: ChatMessage[];
  toastOnError?: boolean;
}

export function createServerSseHandler(deps: ServerSseHandlerDeps) {
  const { convId, turnStartedAt, isActiveConv, readConvMessages, updateConvMessages } = deps;
  let currentAssistantId = deps.initialAssistantId;
  let currentUserId = deps.initialUserId;
  let thinkingStartedAt: number | null = null;
  let receivedOutput = false;
  let receivedTerminal = false;

  deps.flushAndDisposeCoalescer(convId);
  const coalescer = createDeltaCoalescer(
    (chunk) => {
      if (!chunk.text && !chunk.thinking) return;
      receivedOutput = true;
      const elapsedMs =
        thinkingStartedAt !== null ? Math.max(100, Date.now() - thinkingStartedAt) : undefined;
      updateConvMessages(convId, (list) =>
        list.map((m) =>
          m.id === currentAssistantId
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
  coalescer.setAwayFromBottom(isActiveConv(convId) ? deps.getStreamAwayFromBottom() : false);
  deps.deltaCoalescers.set(convId, coalescer);

  const onEvent = (ev: ChatStreamEvent) => {
    if (ev.type === "message_started") {
      coalescer.flush();
      const nextAsstId = ev.message_id?.trim() || currentAssistantId;
      const nextUserId = ev.user_message_id?.trim();
      if (
        nextAsstId !== currentAssistantId ||
        (nextUserId && currentUserId && nextUserId !== currentUserId)
      ) {
        const prevAsst = currentAssistantId;
        const prevUser = currentUserId;
        currentAssistantId = nextAsstId;
        if (nextUserId) currentUserId = nextUserId;
        updateConvMessages(convId, (list) =>
          list.map((m) => {
            if (m.id === prevAsst) return { ...m, id: nextAsstId };
            if (nextUserId && prevUser && m.id === prevUser) return { ...m, id: nextUserId };
            return m;
          }),
        );
      }
    } else if (ev.type === "thinking_delta") {
      const chunk = ev.delta ?? ev.text ?? "";
      if (thinkingStartedAt === null) thinkingStartedAt = Date.now() - (ev.elapsed_ms ?? 0);
      coalescer.pushThinking(chunk);
      if (typeof ev.elapsed_ms === "number" && ev.elapsed_ms > 0) {
        coalescer.flush();
        updateConvMessages(convId, (list) =>
          list.map((m) =>
            m.id === currentAssistantId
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
      receivedOutput = true;
      const startedTool: ChatToolCall = ev.tool
        ? { ...ev.tool, started_at: ev.tool.started_at ?? Date.now() }
        : {
            id: ev.call_id ?? `tool-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: ev.tool_name || "tool",
            status: "running",
            args:
              typeof ev.arguments === "string" ||
              (ev.arguments !== null &&
                typeof ev.arguments === "object" &&
                !Array.isArray(ev.arguments))
                ? (ev.arguments as string | Record<string, unknown>)
                : ev.arguments !== undefined
                  ? JSON.stringify(ev.arguments)
                  : undefined,
            started_at: Date.now(),
          };
      updateConvMessages(convId, (list) =>
        list.map((m) =>
          m.id === currentAssistantId
            ? { ...m, tool_calls: [...(m.tool_calls ?? []), startedTool] }
            : m,
        ),
      );
    } else if (ev.type === "tool_completed") {
      coalescer.flush();
      updateConvMessages(convId, (list) =>
        list.map((m) => {
          if (m.id !== currentAssistantId) return m;
          const prevCalls = m.tool_calls ?? [];
          if (ev.tool) {
            const found = prevCalls.some((tc) => tc.id === ev.tool?.id);
            const nextCalls = found
              ? prevCalls.map((tc) =>
                  tc.id !== ev.tool?.id
                    ? tc
                    : {
                        ...tc,
                        ...ev.tool,
                        duration_ms:
                          ev.tool.duration_ms ??
                          (tc.started_at ? Math.max(1, Date.now() - tc.started_at) : tc.duration_ms),
                      },
                )
              : [...prevCalls, ev.tool];
            return { ...m, tool_calls: nextCalls };
          }
          const out = ev.output;
          if (!out) return m;
          const targetName = out.tool_name || "tool";
          let matchIdx = -1;
          for (let i = prevCalls.length - 1; i >= 0; i -= 1) {
            const c = prevCalls[i];
            if (c.status === "running" && (c.name === targetName || (ev.call_id && c.id === ev.call_id))) {
              matchIdx = i;
              break;
            }
          }
          const resolvedStatus: ChatToolCall["status"] = out.ok ? "completed" : "failed";
          const payloadMeta = out.result_json ?? out.data;
          const dataDuration =
            payloadMeta &&
            typeof payloadMeta === "object" &&
            typeof (payloadMeta as Record<string, unknown>).duration_ms === "number"
              ? ((payloadMeta as Record<string, unknown>).duration_ms as number)
              : undefined;
          if (matchIdx >= 0) {
            return {
              ...m,
              tool_calls: prevCalls.map((tc, idx) =>
                idx !== matchIdx
                  ? tc
                  : {
                      ...tc,
                      status: resolvedStatus,
                      summary: out.summary || tc.summary,
                      output: out.summary || tc.output,
                      error: !out.ok ? out.summary || tc.error : undefined,
                      duration_ms:
                        dataDuration ??
                        (tc.started_at ? Math.max(1, Date.now() - tc.started_at) : tc.duration_ms),
                    },
              ),
            };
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
                error: !out.ok ? out.summary : undefined,
                duration_ms: dataDuration,
              },
            ],
          };
        }),
      );
    } else if (ev.type === "approval_required") {
      coalescer.flush();
      receivedOutput = true;
      const normalized = normalizeServerApproval(
        ev.approval as unknown as Record<string, unknown>,
        convId,
      );
      updateConvMessages(convId, (list) =>
        list.map((m) => (m.id === currentAssistantId ? { ...m, approval: normalized } : m)),
      );
      pushNotification({
        title: normalized.title,
        body: normalized.tool_name,
        severity: "needs-you",
        category: "approvals",
        route: "agent",
        params: { conversationId: convId },
      });
    } else if (ev.type === "compaction") {
      coalescer.flush();
      const compactionMsg = encodeServerCompactionMessage(convId, {
        id: ev.id,
        anchor_message_id: ev.anchor_message_id,
        summary: ev.summary ?? "",
        compacted_count: ev.compacted_count,
        created_at: ev.created_at,
      });
      updateConvMessages(convId, (list) => {
        if (list.some((m) => m.id === compactionMsg.id)) return list;
        const idx = list.findIndex((m) => m.id === currentAssistantId);
        return idx >= 0
          ? [...list.slice(0, idx), compactionMsg, ...list.slice(idx)]
          : [...list, compactionMsg];
      });
    } else if (ev.type === "cancelled") {
      receivedTerminal = true;
      deps.flushAndDisposeCoalescer(convId);
      batch(() => {
        updateConvMessages(convId, (list) =>
          list.map((m) =>
            m.id === currentAssistantId
              ? {
                  ...m,
                  content: ev.partial_content ?? m.content,
                  thinking_done: m.thinking ? true : m.thinking_done,
                  streaming: false,
                  tool_calls: (m.tool_calls ?? []).map((tc) =>
                    tc.status === "running" ? { ...tc, status: "failed" as const } : tc,
                  ),
                }
              : m,
          ),
        );
        if (isActiveConv(convId)) deps.streaming.set(false);
      });
      deps.markConvRunning(convId, false);
    } else if (ev.type === "completed") {
      receivedTerminal = true;
      deps.flushAndDisposeCoalescer(convId);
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
      const finalId = ev.message?.id?.trim() || currentAssistantId;
      const prevId = currentAssistantId;
      currentAssistantId = finalId;

      batch(() => {
        const nextList = updateConvMessages(convId, (list) =>
          list.map((m) =>
            m.id === prevId
              ? {
                  ...m,
                  id: finalId,
                  content: ev.message?.content ?? m.content,
                  thinking: m.thinking || persistedThinking,
                  thinking_elapsed_ms: persistedThinkingMs ?? elapsedMs ?? m.thinking_elapsed_ms,
                  thinking_done: m.thinking || persistedThinking ? true : m.thinking_done,
                  metadata: metaJson ?? m.metadata,
                  streaming: false,
                }
              : m,
          ),
        );
        const completedMsg = nextList.find((m) => m.id === finalId);
        const metric: TurnDiagnosticMetric = {
          turnId: finalId,
          turnIndex: isActiveConv(convId)
            ? deps.turnMetrics().length
            : deps.convIsolation.get(convId).turnMetrics.length,
          model: deps.selectedEngineLabel(),
          promptTokens,
          completionTokens,
          cachedTokens,
          latencyMs: Math.max(1, Date.now() - turnStartedAt),
          toolCallCount: completedMsg?.tool_calls?.length ?? 0,
          createdAt: new Date().toISOString(),
        };
        if (isActiveConv(convId)) {
          if (typeof totalUsed === "number" && Number.isFinite(totalUsed) && totalUsed > 0) {
            deps.contextUsedTokens.set(totalUsed);
          }
          deps.turnMetrics.update((prev) => [...prev, metric]);
          deps.streaming.set(false);
        } else {
          deps.convIsolation.update(convId, (prev) => ({
            ...prev,
            contextUsedTokens:
              typeof totalUsed === "number" && Number.isFinite(totalUsed) && totalUsed > 0
                ? totalUsed
                : prev.contextUsedTokens,
            turnMetrics: [...prev.turnMetrics, metric],
          }));
        }
      });
      deps.markConvRunning(convId, false);
      recordConversationActivity({
        conversationId: convId,
        title: isActiveConv(convId) ? deps.activeConversation()?.title : undefined,
        severity: "unread",
      });
    } else if (ev.type === "error") {
      receivedTerminal = true;
      deps.flushAndDisposeCoalescer(convId);
      const curMsg = readConvMessages(convId).find((m) => m.id === currentAssistantId);
      const hasPartial =
        Boolean(curMsg?.content && curMsg.content.trim().length > 0) || receivedOutput;
      const errInfo = classifyStreamError({
        message: ev.message,
        code: ev.code,
        retryAfterSecs: ev.retry_after_secs,
        providerId: deps.selectedModel()?.provider_id,
        partialPreserved: hasPartial,
        messageId: currentAssistantId,
      });
      batch(() => {
        if (deps.rollbackSnapshot && !hasPartial) {
          updateConvMessages(convId, () => deps.rollbackSnapshot!);
        } else {
          updateConvMessages(convId, (list) =>
            list.map((m) =>
              m.id === currentAssistantId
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
        }
        deps.setConvStreamError(convId, errInfo, true);
        if (isActiveConv(convId)) deps.streaming.set(false);
      });
      deps.markConvRunning(convId, false);
      if (deps.toastOnError) {
        pushToast({
          title: t("agent.err.execFailed"),
          description: ev.message,
          severity: "danger",
        });
      }
    }
  };

  return {
    onEvent,
    getCurrentAssistantId: () => currentAssistantId,
    hasReceivedOutput: () => receivedOutput,
    hasReceivedTerminal: () => receivedTerminal,
  };
}
