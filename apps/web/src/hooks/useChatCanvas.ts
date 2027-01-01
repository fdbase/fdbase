import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { humanizeApiError } from '../api/client';
import { listMessages, stopConversationStream } from '../api/endpoints';
import type {
  ConversationSummary,
  MessageId,
  MessageView,
  TokenUsage,
} from '../api/types';
import {
  useAppActions,
  useAppApprovals,
  useAppSession,
} from '../state/app-store';
import type { ChatAttachment } from '../views/chat/types';
import { prepareChatAttachmentBatch } from '../views/chat/useChatAttachments';
import {
  extractCitations,
  extractPersistedThinking,
  extractPersistedToolSteps,
  HISTORY_PAGE_SIZE,
  settleRunningToolSteps,
  type MentionTrigger,
} from './chatCanvasHelpers';
import {
  dequeueComposerMessage,
  enqueueComposerMessage,
  removeQueuedComposerMessage,
  type QueuedComposerMessage,
} from './streamCoalescer';
import { useSmartScrollAnchor } from './useSmartScrollAnchor';
import type {
  ChatHistoryPhase,
  ChatStreamPhase,
  ComposerPopoverState,
  LiveToolTraceStep,
  LocalSlashAction,
  MessageThinkingState,
  ModelSelectOption,
  OlderHistoryPhase,
  QueuedChatPayload,
  QuoteTarget,
  SendMessageExtras,
  SlashCommandOption,
  UseChatCanvasOptions,
} from './chat/chatCanvasTypes';
import { runChatMessageStream, type ChatStreamMode } from './chat/chatStreamRunner';
import { useChatApprovals } from './chat/useChatApprovals';
import { useChatModels } from './chat/useChatModels';
import { useChatPopovers } from './chat/useChatPopovers';
import { useChatSpaceContext } from './chat/useChatSpaceContext';

export {
  extractCitations,
  extractPersistedThinking,
  extractPersistedToolSteps,
  type MentionTrigger,
};
export type {
  ChatHistoryPhase,
  ChatStreamPhase,
  ComposerPopoverState,
  LiveToolTraceStep,
  LocalSlashAction,
  MessageThinkingState,
  ModelSelectOption,
  OlderHistoryPhase,
  QueuedChatPayload,
  QuoteTarget,
  SendMessageExtras,
  SlashCommandOption,
  UseChatCanvasOptions,
};

/* ==========================================================================
   useChatCanvas Hook
   ========================================================================== */

export function useChatCanvas(
  conversation: ConversationSummary | null,
  options?: UseChatCanvasOptions,
) {
  const { user } = useAppSession();
  const { approvals } = useAppApprovals();
  const {
    refreshApprovals,
    refreshConversations,
    clearConversationPendingApproval,
  } = useAppActions();

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [messages, setMessages] = useState<MessageView[]>([]);
  const [historyPhase, setHistoryPhase] = useState<ChatHistoryPhase>({
    kind: 'idle',
  });
  const [olderHistoryPhase, setOlderHistoryPhase] = useState<OlderHistoryPhase>({
    kind: 'none',
  });
  const [historyPrependCount, setHistoryPrependCount] = useState(0);

  const [draft, setDraft] = useState('');
  const [replyTo, setReplyTo] = useState<QuoteTarget | null>(null);
  const [streamPhase, setStreamPhase] = useState<ChatStreamPhase>({
    kind: 'idle',
  });

  const [lastUsage, setLastUsage] = useState<TokenUsage | null>(null);
  const {
    gatewayModels,
    recentModelKeys,
    modelOptions,
    selectedProviderId,
    selectedModel,
    currentModelSelectValue,
    handleModelSelectChange,
    effortSync,
    setReasoningEffort,
    usedTokens,
    contextWindow,
  } = useChatModels(conversation, lastUsage);
  const [queuedMessages, setQueuedMessages] = useState<
    readonly QueuedComposerMessage<QueuedChatPayload>[]
  >([]);
  const [queueDrainTick, setQueueDrainTick] = useState(0);

  // Knowledge base @ citations (Page / Table / File), Space SKILL.md capsules & Agent tools
  const {
    spaceDocs, spaceTables, spaceSkills, availableTools,
    citedDocs, setCitedDocs, citedResources, setCitedResources,
    activeSkill, setActiveSkill, removeCitedDoc, removeCitedResource, resetSpaceSelection,
  } = useChatSpaceContext(conversation?.space_id);

  const [streamedToolTraces, setStreamedToolTraces] = useState<
    Record<MessageId, LiveToolTraceStep[]>
  >({});

  const [streamedThinking, setStreamedThinking] = useState<
    Record<MessageId, MessageThinkingState>
  >({});

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const activeStreamAbortRef = useRef<AbortController | null>(null);
  const manualStopRef = useRef(false);
  const sendingRef = useRef(false);
  const drainingQueueRef = useRef(false);
  const drainTokenRef = useRef(0);
  const conversationIdRef = useRef<string | null>(conversation?.id ?? null);
  const loadHistoryRef = useRef<
    (convId: string, signal?: AbortSignal, silent?: boolean) => Promise<void>
  >(async () => {});
  const onLocalSlashCommandRef = useRef<
    ((action: LocalSlashAction) => void) | undefined
  >(options?.onLocalSlashCommand);
  onLocalSlashCommandRef.current = options?.onLocalSlashCommand;
  const onSubmitRef = useRef<() => void>(() => {});

  const {
    streamedApprovals,
    setStreamedApprovals,
    approvalById,
    unattachedApprovals,
    decidingId,
    decideErrors,
    handleDecideInline,
  } = useChatApprovals({
    conversation,
    conversationIdRef,
    messages,
    approvals,
    loadHistoryRef,
    refreshApprovals,
    refreshConversations,
    clearConversationPendingApproval,
  });

  const popovers = useChatPopovers({
    draft,
    setDraft,
    textareaRef,
    spaceDocs,
    spaceTables,
    spaceSkills,
    availableTools,
    citedDocs,
    setCitedDocs,
    citedResources,
    setCitedResources,
    setActiveSkill,
    onLocalSlashCommandRef,
    onSubmitRef,
  });
  const { closePopover } = popovers;

  useEffect(() => {
    conversationIdRef.current = conversation?.id ?? null;
  }, [conversation?.id]);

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
    resetKey: conversation?.id ?? null,
    contentSignature: streamSignature,
    historyAnchorCount: historyPrependCount,
  });

  // Load messages when active conversation changes.
  const loadHistory = useCallback(
    async (convId: string, signal?: AbortSignal, silent = false) => {
      if (!silent) {
        setHistoryPhase({ kind: 'loading' });
      }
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
        if (!silent) {
          setHistoryPhase({ kind: 'error', message: humanizeApiError(err) });
        }
      }
    },
    [pinToBottom, scrollToBottom],
  );
  loadHistoryRef.current = loadHistory;

  const conversationId = conversation?.id ?? null;

  const loadOlderHistory = useCallback(async () => {
    if (!conversationId || olderHistoryPhase.kind === 'loading' || messages.length === 0) {
      return;
    }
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
  }, [captureHistoryAnchor, conversationId, messages, olderHistoryPhase.kind]);

  useEffect(() => {
    if (activeStreamAbortRef.current) {
      activeStreamAbortRef.current.abort();
      activeStreamAbortRef.current = null;
    }
    drainTokenRef.current += 1;
    drainingQueueRef.current = false;
    sendingRef.current = false;

    setMessages([]);
    setOlderHistoryPhase({ kind: 'none' });
    setStreamPhase({ kind: 'idle' });
    setReplyTo(null);
    resetSpaceSelection();
    closePopover();
    setStreamedToolTraces({});
    setStreamedThinking({});
    setStreamedApprovals({});
    setQueuedMessages([]);
    setLastUsage(null);

    if (!conversationId) {
      setHistoryPhase({ kind: 'idle' });
      return;
    }

    const controller = new AbortController();
    void loadHistory(conversationId, controller.signal);

    return () => {
      controller.abort();
    };
  }, [closePopover, conversationId, loadHistory, resetSpaceSelection, setStreamedApprovals]);

  // Cleanup active stream on unmount.
  useEffect(() => {
    return () => {
      activeStreamAbortRef.current?.abort();
    };
  }, []);

  // Build lookup map for quote-replies.
  const messageById = useMemo(() => {
    const map = new Map<MessageId, MessageView>();
    for (const msg of messages) {
      map.set(msg.id, msg);
    }
    return map;
  }, [messages]);

  const handleStopStream = useCallback(async () => {
    if (!conversation) return;
    manualStopRef.current = true;
    sendingRef.current = false;
    activeStreamAbortRef.current?.abort();
    activeStreamAbortRef.current = null;
    setStreamPhase({ kind: 'idle' });
    setMessages((prev) =>
      prev.map((m) =>
        m.status === 'streaming' ? { ...m, status: 'cancelled' } : m,
      ),
    );
    setStreamedToolTraces((prev) => {
      let changed = false;
      const next: Record<MessageId, LiveToolTraceStep[]> = {};
      for (const [msgId, steps] of Object.entries(prev)) {
        const settled = settleRunningToolSteps(steps, 'failed', '已停止');
        if (settled !== steps) changed = true;
        next[msgId] = settled ?? steps;
      }
      return changed ? next : prev;
    });
    try {
      await stopConversationStream(conversation.id);
    } catch {
      // Ignore stop endpoint errors if stream already finished.
    }
  }, [conversation]);

  const isStreaming = streamPhase.kind === 'streaming';

  const clearComposerState = useCallback(() => {
    setDraft('');
    setReplyTo(null);
    resetSpaceSelection();
    closePopover();
  }, [closePopover, resetSpaceSelection]);

  const sendMessageText = useCallback(
    async (
      rawText: string,
      clearComposer: boolean,
      extra?: SendMessageExtras,
      streamMode: ChatStreamMode = { kind: 'send' },
    ) => {
      if (!conversation) return;
      await runChatMessageStream({
        conversation, rawText, clearComposer, extra, streamMode,
        userId: user?.id ?? null,
        userDisplayName: user?.display_name ?? '我',
        replyTo, citedDocs, citedResources, activeSkill,
        selectedProviderId, selectedModel,
        reasoningEffort: effortSync.visible ? effortSync.effectiveEffort : undefined,
        conversationIdRef, activeStreamAbortRef, manualStopRef, sendingRef,
        clearComposerState, pinToBottom, setMessages, setStreamPhase,
        setStreamedToolTraces, setStreamedThinking, setStreamedApprovals, setLastUsage,
        refreshApprovals, refreshConversations,
        onMessageSent: optionsRef.current?.onMessageSent,
        onCompactionRecord: optionsRef.current?.onCompactionRecord,
      });
    },
    [
      activeSkill, citedDocs, citedResources, clearComposerState, conversation,
      effortSync.effectiveEffort, effortSync.visible, pinToBottom,
      refreshApprovals, refreshConversations, replyTo, selectedModel,
      selectedProviderId, setStreamedApprovals, user?.display_name, user?.id,
    ],
  );

  const handleQueueDraft = useCallback(
    (rawAttachments?: readonly ChatAttachment[]) => {
      const trimmed = draft.trim();
      const attCount = rawAttachments?.length ?? 0;
      if (!trimmed && attCount === 0) return;
      const payload: QueuedChatPayload = {
        rawText: trimmed,
        rawAttachments: attCount > 0 ? [...(rawAttachments ?? [])] : undefined,
        citedDocs: [...citedDocs],
        citedResources: [...citedResources],
        activeSkill,
        replyTo,
      };
      setQueuedMessages((prev) =>
        enqueueComposerMessage(prev, trimmed, { attachmentCount: attCount, payload }),
      );
      clearComposerState();
    },
    [activeSkill, citedDocs, citedResources, clearComposerState, draft, replyTo],
  );

  const handleRemoveQueued = useCallback((id: string) => {
    setQueuedMessages((prev) => removeQueuedComposerMessage(prev, id));
  }, []);

  const handleClearQueued = useCallback(() => {
    setQueuedMessages([]);
  }, []);

  const handleSend = useCallback(
    async (extra?: SendMessageExtras) => {
      if (!conversation) return;
      const trimmed = draft.trim();
      const hasExtra = Boolean(
        extra?.extraContext?.trim() ||
          (extra?.attachments && extra.attachments.length > 0),
      );
      if (!trimmed && !hasExtra) return;
      if (isStreaming) {
        if (trimmed) handleQueueDraft();
        return;
      }
      await sendMessageText(trimmed, true, extra, { kind: 'send' });
    },
    [conversation, draft, handleQueueDraft, isStreaming, sendMessageText],
  );
  onSubmitRef.current = () => {
    void handleSend();
  };

  const editAndResendMessage = useCallback(
    async (messageId: MessageId, nextContent: string) => {
      if (!conversation || isStreaming) return;
      const trimmed = nextContent.trim();
      if (!trimmed) return;
      const idx = messages.findIndex((m) => m.id === messageId);
      if (idx < 0) return;
      const rollbackMessages = [...messages];
      setMessages((prev) => prev.slice(0, idx));
      await sendMessageText(trimmed, false, undefined, {
        kind: 'edit',
        messageId,
        rollbackMessages,
      });
    },
    [conversation, isStreaming, messages, sendMessageText],
  );

  const regenerateAssistantMessage = useCallback(
    async (assistantMessageId: MessageId) => {
      if (!conversation || isStreaming) return;
      const idx = messages.findIndex((m) => m.id === assistantMessageId);
      if (idx < 0) return;
      const rollbackMessages = [...messages];
      setMessages((prev) => prev.slice(0, idx));
      await sendMessageText('', false, undefined, {
        kind: 'regenerate',
        messageId: assistantMessageId,
        rollbackMessages,
      });
    },
    [conversation, isStreaming, messages, sendMessageText],
  );

  const clearLocalView = useCallback(() => {
    if (activeStreamAbortRef.current) {
      activeStreamAbortRef.current.abort();
      activeStreamAbortRef.current = null;
    }
    drainTokenRef.current += 1;
    drainingQueueRef.current = false;
    sendingRef.current = false;
    setStreamPhase({ kind: 'idle' });
    setMessages([]);
    setOlderHistoryPhase({ kind: 'none' });
    clearComposerState();
    setStreamedToolTraces({});
    setStreamedThinking({});
    setStreamedApprovals({});
    setQueuedMessages([]);
    setLastUsage(null);
  }, [clearComposerState, setStreamedApprovals]);

  // Auto-drain next queued message sequentially when active stream completes cleanly.
  useEffect(() => {
    if (
      streamPhase.kind !== 'idle' ||
      manualStopRef.current ||
      !conversation ||
      drainingQueueRef.current ||
      sendingRef.current ||
      queuedMessages.length === 0
    ) {
      return;
    }
    const { next, remaining } = dequeueComposerMessage(queuedMessages);
    if (!next) return;
    const drainToken = drainTokenRef.current;
    drainingQueueRef.current = true;
    setQueuedMessages(remaining);
    const targetConvId = conversation.id;
    const spaceId = conversation.space_id;
    const queuedPayload = next.payload;
    void (async () => {
      try {
        let extra: SendMessageExtras | undefined = queuedPayload
          ? {
              citedDocs: queuedPayload.citedDocs,
              citedResources: queuedPayload.citedResources,
              activeSkill: queuedPayload.activeSkill,
              replyTo: queuedPayload.replyTo,
            }
          : undefined;
        if (queuedPayload?.rawAttachments && queuedPayload.rawAttachments.length > 0) {
          const prepared = await prepareChatAttachmentBatch(queuedPayload.rawAttachments, spaceId);
          if (drainTokenRef.current !== drainToken || conversationIdRef.current !== targetConvId) {
            return;
          }
          if (prepared.failedUploads.length > 0) {
            const reason = prepared.failedUploads
              .map((f) => `附件「${f.name}」上传失败：${f.reason}`)
              .join('；');
            setStreamPhase({ kind: 'error', message: reason });
            return;
          }
          extra = {
            ...extra,
            extraContext: prepared.contextBlock,
            extraDocIds: prepared.uploadedDocIds,
            attachments: prepared.attachments,
            workspaceRefs: prepared.workspaceRefs,
          };
        }
        if (drainTokenRef.current !== drainToken || conversationIdRef.current !== targetConvId) {
          return;
        }
        await sendMessageText(queuedPayload?.rawText ?? next.text, false, extra, { kind: 'send' });
      } finally {
        if (drainTokenRef.current === drainToken) {
          drainingQueueRef.current = false;
          setQueueDrainTick((t) => t + 1);
        }
      }
    })();
  }, [conversation, queueDrainTick, queuedMessages, sendMessageText, streamPhase.kind]);

  const clearStreamError = useCallback(() => {
    setStreamPhase((prev) =>
      prev.kind === 'error' ? { kind: 'idle' } : prev,
    );
  }, []);

  const reportStreamError = useCallback((message: string) => {
    setStreamPhase({ kind: 'error', message });
  }, []);

  const handleQuoteMessage = useCallback((target: QuoteTarget) => {
    setReplyTo(target);
    textareaRef.current?.focus();
  }, []);

  return {
    streamContainerRef, textareaRef, messages, loadHistory, loadOlderHistory,
    loadingMessages: historyPhase.kind === 'loading',
    loadError: historyPhase.kind === 'error' ? historyPhase.message : null,
    hasMoreHistory: olderHistoryPhase.kind === 'available' || olderHistoryPhase.kind === 'error',
    loadingOlderHistory: olderHistoryPhase.kind === 'loading',
    olderHistoryError: olderHistoryPhase.kind === 'error' ? olderHistoryPhase.message : null,
    draft, replyTo, setReplyTo, handleQuoteMessage, isStreaming,
    streamError: streamPhase.kind === 'error' ? streamPhase.message : null,
    clearStreamError, reportStreamError,
    spaceDocs, citedDocs, citedResources, removeCitedDoc, removeCitedResource,
    spaceSkills, activeSkill, setActiveSkill,
    ...popovers,
    streamedToolTraces, streamedThinking, messageById, approvalById, unattachedApprovals,
    decidingId, decideErrors, handleDecideInline,
    handleStopStream, handleSend, editAndResendMessage, regenerateAssistantMessage, clearLocalView,
    queuedMessages, handleQueueDraft, handleRemoveQueued, handleClearQueued,
    showScrollBottom, scrollToBottom, scrollToBottomIfPinned, handleStreamScroll,
    gatewayModels, recentModelKeys, modelOptions, currentModelSelectValue, handleModelSelectChange,
    reasoningEffort: effortSync.effectiveEffort,
    supportedEffortLevels: effortSync.supportedLevels,
    setReasoningEffort, usedTokens, contextWindow,
  };
}
