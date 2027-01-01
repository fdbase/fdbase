import { useCallback, useEffect, useRef, useState } from 'react';
import { rewindConversation } from '../api/agentHub';
import { stopConversationStream } from '../api/endpoints';
import type { ConversationSummary, MessageId, MessageView, TokenUsage } from '../api/types';
import { useAppActions, useAppApprovals, useAppSession } from '../state/app-store';
import {
  extractCitations, extractPersistedThinking, extractPersistedToolSteps,
  settleRunningToolSteps, type MentionTrigger,
} from './chatCanvasHelpers';
import type {
  ChatStreamPhase, LiveToolTraceStep, LocalSlashAction, MessageThinkingState,
  QuoteTarget, SendMessageExtras, UseChatCanvasOptions,
} from './chat/chatCanvasTypes';
import { runChatMessageStream, type ChatStreamMode } from './chat/chatStreamRunner';
import { useChatApprovals } from './chat/useChatApprovals';
import { useChatHistory } from './chat/useChatHistory';
import { useChatModels } from './chat/useChatModels';
import { useChatPopovers } from './chat/useChatPopovers';
import { useChatQueue } from './chat/useChatQueue';
import { useChatSpaceContext } from './chat/useChatSpaceContext';

export { extractCitations, extractPersistedThinking, extractPersistedToolSteps, type MentionTrigger };
export type {
  ChatHistoryPhase, ChatStreamPhase, ComposerPopoverState, LiveToolTraceStep, LocalSlashAction,
  MessageThinkingState, OlderHistoryPhase, QueuedChatPayload, QuoteTarget,
  SendMessageExtras, SlashCommandOption, UseChatCanvasOptions,
} from './chat/chatCanvasTypes';

/* ==========================================================================
   useChatCanvas Hook
   ========================================================================== */

export function useChatCanvas(
  conversation: ConversationSummary | null,
  options?: UseChatCanvasOptions,
) {
  const { user } = useAppSession();
  const { approvals } = useAppApprovals();
  const { refreshApprovals, refreshConversations, clearConversationPendingApproval } = useAppActions();

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [messages, setMessages] = useState<MessageView[]>([]);
  const [draft, setDraft] = useState('');
  const [replyTo, setReplyTo] = useState<QuoteTarget | null>(null);
  const [streamPhase, setStreamPhase] = useState<ChatStreamPhase>({ kind: 'idle' });
  const [lastUsage, setLastUsage] = useState<TokenUsage | null>(null);
  const [streamedToolTraces, setStreamedToolTraces] = useState<Record<MessageId, LiveToolTraceStep[]>>({});
  const [streamedThinking, setStreamedThinking] = useState<Record<MessageId, MessageThinkingState>>({});

  const {
    gatewayModels, recentModelKeys,
    selectedProviderId, selectedModel, currentModelSelectValue, handleModelSelectChange,
    effortSync, setReasoningEffort, usedTokens, contextWindow,
  } = useChatModels(conversation, lastUsage);

  // Knowledge base @ citations (Page / Table / File), Space SKILL.md capsules & Agent tools
  const {
    spaceDocs, spaceTables, spaceSkills, availableTools,
    citedDocs, setCitedDocs, citedResources, setCitedResources,
    activeSkill, setActiveSkill, removeCitedResource, resetSpaceSelection,
  } = useChatSpaceContext(conversation?.space_id);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const activeStreamAbortRef = useRef<AbortController | null>(null);
  const manualStopRef = useRef(false);
  const sendingRef = useRef(false);
  const conversationId = conversation?.id ?? null;
  const conversationIdRef = useRef<string | null>(conversationId);
  const loadHistoryRef = useRef<
    (convId: string, signal?: AbortSignal, silent?: boolean) => Promise<void>
  >(async () => {});
  const onLocalSlashCommandRef = useRef<((action: LocalSlashAction) => void) | undefined>(
    options?.onLocalSlashCommand,
  );
  onLocalSlashCommandRef.current = options?.onLocalSlashCommand;
  const onSubmitRef = useRef<() => void>(() => {});

  const {
    streamedApprovals, setStreamedApprovals, approvalById,
    unattachedApprovals, decidingId, decideErrors, handleDecideInline,
  } = useChatApprovals({
    conversation, conversationIdRef, messages, approvals, loadHistoryRef,
    refreshApprovals, refreshConversations, clearConversationPendingApproval,
  });

  const popovers = useChatPopovers({
    draft, setDraft, textareaRef, spaceDocs, spaceTables, spaceSkills, availableTools,
    setCitedDocs, citedResources, setCitedResources, setActiveSkill,
    onLocalSlashCommandRef, onSubmitRef,
  });
  const { closePopover } = popovers;

  const {
    historyPhase, olderHistoryPhase, streamContainerRef, showScrollBottom, handleStreamScroll,
    scrollToBottom, scrollToBottomIfPinned, pinToBottom, loadHistory, loadOlderHistory,
    messageById, resetHistory,
  } = useChatHistory({
    conversationId, conversationIdRef, messages, setMessages,
    streamedThinking, streamedToolTraces, streamedApprovals,
  });
  loadHistoryRef.current = loadHistory;

  useEffect(() => {
    conversationIdRef.current = conversationId;
  }, [conversationId]);

  // Cleanup active stream on unmount.
  useEffect(() => {
    return () => {
      activeStreamAbortRef.current?.abort();
    };
  }, []);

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
    } catch (err) {
      console.warn('[useChatCanvas] Failed to stop conversation stream on server:', err);
    }
  }, [conversation]);

  const isStreaming = streamPhase.kind === 'streaming';

  const clearComposerContext = useCallback(() => {
    setReplyTo(null);
    resetSpaceSelection();
    closePopover();
  }, [closePopover, resetSpaceSelection]);

  const clearComposerState = useCallback(() => {
    setDraft('');
    clearComposerContext();
  }, [clearComposerContext]);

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

  const {
    queuedMessages, handleQueueDraft, handleRemoveQueued, handleClearQueued, resetQueue,
  } = useChatQueue({
    conversation, draft, citedDocs, citedResources, activeSkill, replyTo,
    streamPhaseKind: streamPhase.kind, conversationIdRef, manualStopRef, sendingRef,
    clearComposerState, setStreamPhase, sendMessageText,
  });

  // Reset per-conversation live state strictly when conversationId changes (P1-W1 stream survival).
  useEffect(() => {
    if (activeStreamAbortRef.current) {
      activeStreamAbortRef.current.abort();
      activeStreamAbortRef.current = null;
    }
    sendingRef.current = false;

    resetHistory(!conversationId);
    setStreamPhase({ kind: 'idle' });
    setReplyTo(null);
    resetSpaceSelection();
    closePopover();
    setStreamedToolTraces({});
    setStreamedThinking({});
    setStreamedApprovals({});
    resetQueue();
    setLastUsage(null);

    if (!conversationId) return;

    const controller = new AbortController();
    void loadHistory(conversationId, controller.signal);
    return () => {
      controller.abort();
    };
  }, [
    closePopover, conversationId, loadHistory, resetHistory,
    resetQueue, resetSpaceSelection, setStreamedApprovals,
  ]);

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

  const rewindToMessage = useCallback(
    async (messageId: MessageId) => {
      if (!conversation || isStreaming) return;
      const idx = messages.findIndex((m) => m.id === messageId);
      if (idx < 0) return;
      const target = messages[idx];
      try {
        const res = await rewindConversation(
          conversation.space_id,
          conversation.id,
          { target_message_id: messageId, existing_draft: draft || null },
          target.content,
        );
        setMessages((prev) => prev.slice(0, idx));
        setDraft(res.restored_draft || target.content);
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          el.focus();
          const len = el.value.length;
          el.setSelectionRange(len, len);
        });
        void refreshConversations();
      } catch (err) {
        setStreamPhase({
          kind: 'error',
          message: err instanceof Error ? err.message : '回滚消息失败',
        });
      }
    },
    [conversation, draft, isStreaming, messages, refreshConversations],
  );

  const clearLocalView = useCallback(() => {
    if (activeStreamAbortRef.current) {
      activeStreamAbortRef.current.abort();
      activeStreamAbortRef.current = null;
    }
    sendingRef.current = false;
    setStreamPhase({ kind: 'idle' });
    resetHistory(false);
    clearComposerState();
    setStreamedToolTraces({});
    setStreamedThinking({});
    setStreamedApprovals({});
    resetQueue();
    setLastUsage(null);
  }, [clearComposerState, resetHistory, resetQueue, setStreamedApprovals]);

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
    spaceDocs, citedDocs, citedResources, removeCitedResource, clearComposerContext,
    spaceSkills, activeSkill, setActiveSkill,
    ...popovers,
    streamedToolTraces, streamedThinking, messageById, approvalById, unattachedApprovals,
    decidingId, decideErrors, handleDecideInline,
    handleStopStream, handleSend, editAndResendMessage, regenerateAssistantMessage,
    rewindToMessage, clearLocalView,
    queuedMessages, handleQueueDraft, handleRemoveQueued, handleClearQueued,
    showScrollBottom, scrollToBottom, scrollToBottomIfPinned, handleStreamScroll,
    gatewayModels, recentModelKeys, currentModelSelectValue, handleModelSelectChange,
    reasoningEffort: effortSync.effectiveEffort,
    supportedEffortLevels: effortSync.supportedLevels,
    setReasoningEffort, usedTokens, contextWindow,
  };
}
