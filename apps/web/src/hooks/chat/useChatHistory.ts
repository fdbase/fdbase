import {
  useCallback,
  useMemo,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { humanizeApiError } from '../../api/client';
import { listMessages } from '../../api/endpoints';
import type { ApprovalId, ApprovalSummary, MessageId, MessageView } from '../../api/types';
import { HISTORY_PAGE_SIZE } from '../chatCanvasHelpers';
import { useSmartScrollAnchor } from '../useSmartScrollAnchor';
import type {
  ChatHistoryPhase,
  LiveToolTraceStep,
  MessageThinkingState,
  OlderHistoryPhase,
} from './chatCanvasTypes';

export interface UseChatHistoryParams {
  readonly conversationId: string | null;
  readonly conversationIdRef: MutableRefObject<string | null>;
  readonly messages: MessageView[];
  readonly setMessages: Dispatch<SetStateAction<MessageView[]>>;
  readonly streamedThinking: Record<MessageId, MessageThinkingState>;
  readonly streamedToolTraces: Record<MessageId, LiveToolTraceStep[]>;
  readonly streamedApprovals: Record<ApprovalId, ApprovalSummary>;
}

export function useChatHistory({
  conversationId,
  conversationIdRef,
  messages,
  setMessages,
  streamedThinking,
  streamedToolTraces,
  streamedApprovals,
}: UseChatHistoryParams) {
  const [historyPhase, setHistoryPhase] = useState<ChatHistoryPhase>({ kind: 'idle' });
  const [olderHistoryPhase, setOlderHistoryPhase] = useState<OlderHistoryPhase>({ kind: 'none' });
  const [historyPrependCount, setHistoryPrependCount] = useState(0);

  const streamSignature = useMemo(() => {
    const last = messages[messages.length - 1];
    const thinkLen = last ? (streamedThinking[last.id]?.content.length ?? 0) : 0;
    const toolLen = last ? (streamedToolTraces[last.id]?.length ?? 0) : 0;
    return `${messages.length}:${last?.content.length ?? 0}:${thinkLen}:${toolLen}:${Object.keys(streamedApprovals).length}`;
  }, [messages, streamedApprovals, streamedThinking, streamedToolTraces]);

  const {
    containerRef: streamContainerRef,
    showScrollBottom,
    handleScroll: handleStreamScroll,
    scrollToBottom,
    scrollToBottomIfPinned,
    pinToBottom,
    captureHistoryAnchor,
  } = useSmartScrollAnchor({
    resetKey: conversationId,
    contentSignature: streamSignature,
    historyAnchorCount: historyPrependCount,
  });

  // Load messages when active conversation changes.
  const loadHistory = useCallback(
    async (convId: string, signal?: AbortSignal, silent = false) => {
      if (!silent) setHistoryPhase({ kind: 'loading' });
      try {
        const list = await listMessages(convId, { limit: HISTORY_PAGE_SIZE }, signal);
        if (signal?.aborted || conversationIdRef.current !== convId) return;
        setMessages(list);
        setHistoryPhase({ kind: 'idle' });
        setOlderHistoryPhase(
          list.length >= HISTORY_PAGE_SIZE ? { kind: 'available' } : { kind: 'none' },
        );
        pinToBottom();
        requestAnimationFrame(() => scrollToBottom('auto'));
      } catch (err) {
        if (signal?.aborted) return;
        if (!silent) setHistoryPhase({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [conversationIdRef, pinToBottom, scrollToBottom, setMessages],
  );

  const loadOlderHistory = useCallback(async () => {
    if (!conversationId || olderHistoryPhase.kind === 'loading' || messages.length === 0) return;
    const oldest = messages[0];
    if (!oldest || oldest.id.startsWith('local-') || !oldest.created_at) return;
    captureHistoryAnchor();
    setOlderHistoryPhase({ kind: 'loading' });
    try {
      const older = await listMessages(conversationId, {
        limit: HISTORY_PAGE_SIZE,
        before: oldest.created_at,
      });
      if (conversationIdRef.current !== conversationId) return;
      if (older.length > 0) {
        setMessages((prev) => {
          const existingIds = new Set(prev.map((m) => m.id));
          const uniqueOlder = older.filter((m) => !existingIds.has(m.id));
          return uniqueOlder.length > 0 ? [...uniqueOlder, ...prev] : prev;
        });
        setHistoryPrependCount((c) => c + 1);
      }
      setOlderHistoryPhase(
        older.length >= HISTORY_PAGE_SIZE ? { kind: 'available' } : { kind: 'none' },
      );
    } catch (err) {
      if (conversationIdRef.current !== conversationId) return;
      setOlderHistoryPhase({ kind: 'error', message: humanizeApiError(err) });
    }
  }, [captureHistoryAnchor, conversationId, conversationIdRef, messages, olderHistoryPhase.kind, setMessages]);

  // Build lookup map for quote-replies.
  const messageById = useMemo(() => {
    const map = new Map<MessageId, MessageView>();
    for (const msg of messages) map.set(msg.id, msg);
    return map;
  }, [messages]);

  const resetHistory = useCallback((resetPhase = false) => {
    setMessages([]);
    setOlderHistoryPhase({ kind: 'none' });
    if (resetPhase) setHistoryPhase({ kind: 'idle' });
  }, [setMessages]);

  return {
    historyPhase, olderHistoryPhase,
    streamContainerRef, showScrollBottom, handleStreamScroll,
    scrollToBottom, scrollToBottomIfPinned, pinToBottom,
    loadHistory, loadOlderHistory, messageById, resetHistory,
  };
}
