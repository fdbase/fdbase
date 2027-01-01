import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import {
  editMessageAndResend, humanizeApiError, regenerateMessage, streamChatMessage,
} from '../../api/client';
import { listMessages } from '../../api/endpoints';
import type {
  ApprovalId, ApprovalSummary, ChatStreamEvent, CompactionRecord,
  MessageId, MessageView, TokenUsage,
} from '../../api/types';
import {
  extractUserMessageIdFromMetadata, findMatchingServerUserMessageId, settleRunningToolSteps,
} from '../chatCanvasHelpers';
import {
  applyApprovalRequiredToSteps, applyToolCompletedToSteps, remapRecordKey,
} from '../chatStreamReducers';
import { createStreamDeltaCoalescer } from '../streamCoalescer';
import type {
  ChatStreamPhase, LiveToolTraceStep, MessageThinkingState,
} from './chatCanvasTypes';
import { buildOptimisticTurnPayload, type BuildTurnPayloadParams } from './chatTurnPayload';

export type ChatStreamMode =
  | { readonly kind: 'send' }
  | { readonly kind: 'edit'; readonly messageId: MessageId; readonly rollbackMessages?: readonly MessageView[] }
  | { readonly kind: 'regenerate'; readonly messageId: MessageId; readonly rollbackMessages?: readonly MessageView[] };

export interface RunChatStreamParams extends BuildTurnPayloadParams {
  readonly streamMode: ChatStreamMode;
  readonly conversationIdRef: MutableRefObject<string | null>;
  readonly activeStreamAbortRef: MutableRefObject<AbortController | null>;
  readonly manualStopRef: MutableRefObject<boolean>;
  readonly sendingRef: MutableRefObject<boolean>;
  readonly clearComposerState: () => void;
  readonly pinToBottom: () => void;
  readonly setMessages: Dispatch<SetStateAction<MessageView[]>>;
  readonly setStreamPhase: Dispatch<SetStateAction<ChatStreamPhase>>;
  readonly setStreamedToolTraces: Dispatch<SetStateAction<Record<MessageId, LiveToolTraceStep[]>>>;
  readonly setStreamedThinking: Dispatch<SetStateAction<Record<MessageId, MessageThinkingState>>>;
  readonly setStreamedApprovals: Dispatch<SetStateAction<Record<ApprovalId, ApprovalSummary>>>;
  readonly setLastUsage: Dispatch<SetStateAction<TokenUsage | null>>;
  readonly refreshApprovals: () => Promise<void>;
  readonly refreshConversations: () => Promise<void>;
  readonly onMessageSent?: (text: string) => void;
  readonly onCompactionRecord?: (record: CompactionRecord) => void;
}

export async function runChatMessageStream(p: RunChatStreamParams): Promise<void> {
  const {
    conversation, rawText, clearComposer, extra, streamMode,
    conversationIdRef, activeStreamAbortRef, manualStopRef, sendingRef,
    clearComposerState, pinToBottom, setMessages, setStreamPhase,
    setStreamedToolTraces, setStreamedThinking, setStreamedApprovals, setLastUsage,
    refreshApprovals, refreshConversations, onMessageSent, onCompactionRecord,
  } = p;

  if (sendingRef.current) return;
  const trimmed = rawText.trim();
  const extraContext = extra?.extraContext?.trim() ?? '';
  const hasAttachments = Boolean(extra?.attachments && extra.attachments.length > 0);
  if (streamMode.kind !== 'regenerate' && !trimmed && !extraContext && !hasAttachments) return;
  sendingRef.current = true;

  const targetConvId = conversation.id;
  const turn = buildOptimisticTurnPayload(p);

  if (clearComposer) clearComposerState();
  if (streamMode.kind === 'send') onMessageSent?.(turn.displayPrompt);
  manualStopRef.current = false;
  setStreamPhase({ kind: 'streaming' });
  pinToBottom();
  setMessages((prev) =>
    streamMode.kind === 'regenerate'
      ? [...prev, turn.optimisticAssistant]
      : [...prev, turn.optimisticUser, turn.optimisticAssistant],
  );

  const controller = new AbortController();
  activeStreamAbortRef.current = controller;

  let trackedUserId: MessageId | null = streamMode.kind === 'regenerate' ? null : turn.optimisticUserId;
  let trackedAssistantId = turn.optimisticAssistantId;
  let thinkingStartedAt: number | null = null;
  let receivedTerminalEvent = false;
  let receivedDoneEvent = false;
  let hasAssistantOutput = false;
  const rollbackMessages =
    streamMode.kind === 'edit' || streamMode.kind === 'regenerate'
      ? streamMode.rollbackMessages
      : undefined;

  const settleToolsFor = (
    targetId: MessageId,
    finalStatus: 'completed' | 'failed',
    fallbackSummary?: string,
  ) => {
    setStreamedToolTraces((prev) => {
      const settled = settleRunningToolSteps(prev[targetId], finalStatus, fallbackSummary);
      if (!settled || settled === prev[targetId]) return prev;
      return { ...prev, [targetId]: settled };
    });
  };

  const finishThinkingFor = (targetId: MessageId) => {
    setStreamedThinking((prev) => {
      const current = prev[targetId];
      if (!current || !current.isStreaming) return prev;
      const elapsed =
        thinkingStartedAt !== null
          ? Math.max(current.elapsedMs, Date.now() - thinkingStartedAt)
          : current.elapsedMs;
      return { ...prev, [targetId]: { ...current, isStreaming: false, elapsedMs: elapsed } };
    });
  };

  const coalescer = createStreamDeltaCoalescer((batch) => {
    if (conversationIdRef.current !== targetConvId) return;
    const targetId = trackedAssistantId;
    if (batch.thinking || batch.thinkingElapsedMs !== undefined) {
      if (thinkingStartedAt === null) thinkingStartedAt = Date.now();
      const fallbackElapsed = Math.max(0, Date.now() - thinkingStartedAt);
      setStreamedThinking((prev) => {
        const current = prev[targetId];
        return {
          ...prev,
          [targetId]: {
            content: `${current?.content ?? ''}${batch.thinking}`,
            isStreaming: !batch.text,
            elapsedMs: Math.max(current?.elapsedMs ?? 0, batch.thinkingElapsedMs ?? fallbackElapsed),
          },
        };
      });
    }
    if (batch.text) {
      hasAssistantOutput = true;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === targetId ? { ...m, content: m.content + batch.text, status: 'streaming' } : m,
        ),
      );
      if (thinkingStartedAt !== null) {
        setStreamedThinking((prev) => {
          const current = prev[targetId];
          if (!current || !current.isStreaming) return prev;
          return { ...prev, [targetId]: { ...current, isStreaming: false } };
        });
      }
    }
  });

  const handleEvent = (ev: ChatStreamEvent) => {
    if (conversationIdRef.current !== targetConvId) return;
    switch (ev.type) {
      case 'message_started': {
        coalescer.flush();
        const prevAssistantId = trackedAssistantId;
        trackedAssistantId = ev.message_id;
        const prevUserId = trackedUserId;
        const nextUserId = ev.user_message_id && prevUserId ? ev.user_message_id : null;
        if (nextUserId) trackedUserId = nextUserId;
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id === prevAssistantId) return { ...m, id: ev.message_id };
            if (prevUserId && nextUserId && m.id === prevUserId) return { ...m, id: nextUserId };
            return m;
          }),
        );
        setStreamedToolTraces((prev) => remapRecordKey(prev, prevAssistantId, ev.message_id));
        setStreamedThinking((prev) => remapRecordKey(prev, prevAssistantId, ev.message_id));
        break;
      }
      case 'delta':
        if (ev.text) hasAssistantOutput = true;
        coalescer.pushText(ev.text);
        break;
      case 'thinking_delta':
        coalescer.pushThinking(ev.delta, ev.elapsed_ms);
        break;
      case 'tool_started': {
        coalescer.flush();
        hasAssistantOutput = true;
        const targetId = trackedAssistantId;
        finishThinkingFor(targetId);
        const startedAt = Date.now();
        setStreamedToolTraces((prev) => {
          const current = prev[targetId] ?? [];
          const nextItem: LiveToolTraceStep = {
            id: `${ev.tool_name}-${current.length}`,
            tool_name: ev.tool_name, status: 'running', summary: '正在执行…',
            arguments: ev.arguments, startedAt,
          };
          return { ...prev, [targetId]: [...current, nextItem] };
        });
        break;
      }
      case 'tool_completed': {
        coalescer.flush();
        hasAssistantOutput = true;
        const targetId = trackedAssistantId;
        setStreamedToolTraces((prev) => ({
          ...prev, [targetId]: applyToolCompletedToSteps(prev[targetId], ev.output),
        }));
        break;
      }
      case 'approval_required': {
        coalescer.flush();
        hasAssistantOutput = true;
        const targetId = trackedAssistantId;
        setStreamedApprovals((prev) => ({ ...prev, [ev.approval.id]: ev.approval }));
        setStreamedToolTraces((prev) => ({
          ...prev, [targetId]: applyApprovalRequiredToSteps(prev[targetId], ev.approval),
        }));
        setMessages((prev) =>
          prev.map((m) => (m.id === targetId ? { ...m, approval_id: ev.approval.id } : m)),
        );
        void refreshApprovals();
        break;
      }
      case 'completed': {
        coalescer.flush();
        receivedTerminalEvent = true;
        hasAssistantOutput = true;
        const targetId = trackedAssistantId;
        trackedAssistantId = ev.message.id;
        finishThinkingFor(targetId);
        settleToolsFor(targetId, 'completed');
        if (ev.usage) setLastUsage(ev.usage);
        const fallbackUserId =
          trackedUserId && trackedUserId.startsWith('local-user-')
            ? (extractUserMessageIdFromMetadata(ev.message.metadata_json) ??
              (streamMode.kind === 'edit' ? streamMode.messageId : null))
            : null;
        const prevLocalUserId = trackedUserId;
        if (fallbackUserId) trackedUserId = fallbackUserId;
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id === targetId) return ev.message;
            if (prevLocalUserId && fallbackUserId && m.id === prevLocalUserId) {
              return { ...m, id: fallbackUserId };
            }
            return m;
          }),
        );
        if (targetId !== ev.message.id) {
          setStreamedToolTraces((prev) => remapRecordKey(prev, targetId, ev.message.id));
          setStreamedThinking((prev) =>
            remapRecordKey(prev, targetId, ev.message.id, (val) => ({ ...val, isStreaming: false })),
          );
        }
        if (trackedUserId && trackedUserId.startsWith('local-user-')) {
          const unresolvedLocalId = trackedUserId;
          const assistantServerId = ev.message.id;
          void listMessages(targetConvId, { limit: 20 })
            .then((recent) => {
              if (conversationIdRef.current !== targetConvId) return;
              const realUserId = findMatchingServerUserMessageId(recent, assistantServerId);
              if (!realUserId) return;
              setMessages((prev) =>
                prev.map((m) => (m.id === unresolvedLocalId ? { ...m, id: realUserId } : m)),
              );
            })
            .catch((err) => {
              console.warn('[chatStreamRunner] Failed to reconcile server user message ID:', err);
            });
        }
        break;
      }
      case 'done':
        coalescer.flush();
        receivedDoneEvent = true;
        finishThinkingFor(trackedAssistantId);
        if (ev.usage) setLastUsage(ev.usage);
        break;
      case 'cancelled': {
        coalescer.flush();
        receivedTerminalEvent = true;
        const targetId = trackedAssistantId;
        finishThinkingFor(targetId);
        settleToolsFor(targetId, 'failed', '已停止');
        setMessages((prev) =>
          prev.map((m) => (m.id === targetId ? { ...m, status: 'cancelled' } : m)),
        );
        break;
      }
      case 'compaction':
        onCompactionRecord?.({
          summary: ev.summary, compacted_count: ev.compacted_count, created_at: ev.created_at,
          tokens_before: ev.tokens_before, tokens_after: ev.tokens_after,
          redaction_count: ev.redaction_count, anchor_message_id: ev.anchor_message_id,
        });
        break;
      case 'error': {
        coalescer.flush();
        receivedTerminalEvent = true;
        const targetId = trackedAssistantId;
        finishThinkingFor(targetId);
        settleToolsFor(targetId, 'failed', '执行失败');
        setStreamPhase({ kind: 'error', message: ev.message || '生成回复时发生错误。' });
        if (!hasAssistantOutput) extra?.onSendFailed?.();
        if (rollbackMessages && !hasAssistantOutput) {
          setMessages([...rollbackMessages]);
        } else {
          setMessages((prev) =>
            prev.map((m) => (m.id === targetId ? { ...m, status: 'failed' } : m)),
          );
        }
        break;
      }
    }
  };

  try {
    if (streamMode.kind === 'edit') {
      await editMessageAndResend(targetConvId, streamMode.messageId, turn.contentPayload, handleEvent, controller.signal);
    } else if (streamMode.kind === 'regenerate') {
      await regenerateMessage(targetConvId, streamMode.messageId, turn.baseModelFields, handleEvent, controller.signal);
    } else {
      await streamChatMessage(
        targetConvId,
        { ...turn.contentPayload, reply_to_id: turn.replyToId },
        handleEvent,
        controller.signal,
      );
    }
    coalescer.flush();
    finishThinkingFor(trackedAssistantId);
    if (conversationIdRef.current === targetConvId) {
      if (!receivedTerminalEvent) {
        const targetId = trackedAssistantId;
        if (receivedDoneEvent) {
          settleToolsFor(targetId, 'completed');
          setMessages((prev) =>
            prev.map((m) => (m.id === targetId && m.status === 'streaming' ? { ...m, status: 'completed' } : m)),
          );
        } else {
          const eofStatus = hasAssistantOutput ? 'cancelled' : 'failed';
          settleToolsFor(targetId, 'failed', '连接已中断');
          if (rollbackMessages && !hasAssistantOutput) {
            setMessages([...rollbackMessages]);
          } else {
            setMessages((prev) =>
              prev.map((m) => (m.id === targetId && m.status === 'streaming' ? { ...m, status: eofStatus } : m)),
            );
          }
          if (!hasAssistantOutput) {
            extra?.onSendFailed?.();
            setStreamPhase({ kind: 'error', message: '流式连接意外中断，未收到完整回复。' });
          }
        }
      }
      void refreshConversations();
    }
  } catch (err) {
    const sameConversation = conversationIdRef.current === targetConvId;
    if (sameConversation) coalescer.flush();
    coalescer.cancel();
    finishThinkingFor(trackedAssistantId);
    const aborted = controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError');
    if (sameConversation) {
      settleToolsFor(trackedAssistantId, 'failed', aborted ? '已停止' : '执行失败');
    }
    if (aborted) {
      if (sameConversation) {
        const targetId = trackedAssistantId;
        setMessages((prev) =>
          prev.map((m) => (m.id === targetId && m.status === 'streaming' ? { ...m, status: 'cancelled' } : m)),
        );
      }
    } else if (sameConversation) {
      if (!hasAssistantOutput) extra?.onSendFailed?.();
      setStreamPhase({ kind: 'error', message: humanizeApiError(err) });
      if (rollbackMessages && !hasAssistantOutput) {
        setMessages([...rollbackMessages]);
      } else {
        const targetId = trackedAssistantId;
        setMessages((prev) =>
          prev.map((m) => (m.id === targetId && m.status === 'streaming' ? { ...m, status: 'failed' } : m)),
        );
      }
    }
  } finally {
    coalescer.cancel();
    if (activeStreamAbortRef.current === controller) {
      activeStreamAbortRef.current = null;
      sendingRef.current = false;
    }
    if (conversationIdRef.current === targetConvId) {
      setStreamPhase((prev) => (prev.kind === 'streaming' ? { kind: 'idle' } : prev));
    }
  }
}
