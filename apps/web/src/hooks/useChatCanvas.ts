import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  editMessageAndResend,
  humanizeApiError,
  listSkills,
  regenerateMessage,
  streamChatMessage,
} from '../api/client';
import {
  listKbDocuments,
  listMessages,
  listTables,
  listTools,
  stopConversationStream,
} from '../api/endpoints';
import type {
  ChatStreamEvent,
  ConversationSummary,
  DocumentCitation,
  DocumentSummary,
  MessageId,
  MessageView,
  SkillSummary,
  TableSummary,
  TokenUsage,
  ToolDescriptor,
} from '../api/types';
import {
  useAppActions,
  useAppApprovals,
  useAppSession,
} from '../state/app-store';
import type { ChatAttachment, MentionResourceItem } from '../views/chat/types';
import { prepareChatAttachmentBatch } from '../views/chat/useChatAttachments';
import {
  extractCitations,
  extractPersistedThinking,
  extractPersistedToolSteps,
  extractUserMessageIdFromMetadata,
  findMatchingServerUserMessageId,
  HISTORY_PAGE_SIZE,
  settleRunningToolSteps,
  type MentionTrigger,
} from './chatCanvasHelpers';
import {
  applyApprovalRequiredToSteps,
  applyToolCompletedToSteps,
  remapRecordKey,
} from './chatStreamReducers';
import {
  createStreamDeltaCoalescer,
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
import { useChatApprovals } from './chat/useChatApprovals';
import { useChatModels } from './chat/useChatModels';
import { useChatPopovers } from './chat/useChatPopovers';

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
  const [spaceDocs, setSpaceDocs] = useState<DocumentSummary[]>([]);
  const [spaceTables, setSpaceTables] = useState<TableSummary[]>([]);
  const [citedDocs, setCitedDocs] = useState<DocumentSummary[]>([]);
  const [citedResources, setCitedResources] = useState<MentionResourceItem[]>([]);
  const [spaceSkills, setSpaceSkills] = useState<SkillSummary[]>([]);
  const [activeSkill, setActiveSkill] = useState<SkillSummary | null>(null);
  const [availableTools, setAvailableTools] = useState<ToolDescriptor[]>([]);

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

  // Load registered agent tools once.
  useEffect(() => {
    const controller = new AbortController();
    listTools(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) {
          setAvailableTools(list);
        }
      })
      .catch(() => {
        // Non-blocking: slash picker still shows /approve.
      });
    return () => controller.abort();
  }, []);

  // Load KB documents, Space tables & enabled Space skills for the current conversation's Space.
  useEffect(() => {
    if (!conversation?.space_id) {
      setSpaceDocs([]);
      setSpaceTables([]);
      setSpaceSkills([]);
      return;
    }
    const controller = new AbortController();
    listKbDocuments(conversation.space_id, undefined, controller.signal)
      .then((docs) => {
        if (!controller.signal.aborted) {
          setSpaceDocs(docs);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSpaceDocs([]);
        }
      });
    listTables(conversation.space_id, controller.signal)
      .then((tables) => {
        if (!controller.signal.aborted) {
          setSpaceTables(tables);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSpaceTables([]);
        }
      });
    listSkills(conversation.space_id, controller.signal)
      .then((skills) => {
        if (!controller.signal.aborted) {
          setSpaceSkills(skills.filter((s) => s.enabled));
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSpaceSkills([]);
        }
      });
    return () => controller.abort();
  }, [conversation?.space_id]);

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
    setCitedDocs([]);
    setCitedResources([]);
    setActiveSkill(null);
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
  }, [closePopover, conversationId, loadHistory, setStreamedApprovals]);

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

  const sendMessageText = useCallback(
    async (
      rawText: string,
      clearComposer: boolean,
      extra?: SendMessageExtras,
      streamMode: {
        readonly kind: 'send';
      } | {
        readonly kind: 'edit';
        readonly messageId: MessageId;
        readonly rollbackMessages?: readonly MessageView[];
      } | {
        readonly kind: 'regenerate';
        readonly messageId: MessageId;
        readonly rollbackMessages?: readonly MessageView[];
      } = { kind: 'send' },
    ) => {
      if (!conversation || sendingRef.current) return;
      const trimmed = rawText.trim();
      const extraContext = extra?.extraContext?.trim() ?? '';
      const hasAttachments = Boolean(extra?.attachments && extra.attachments.length > 0);
      if (streamMode.kind !== 'regenerate' && !trimmed && !extraContext && !hasAttachments) return;
      sendingRef.current = true;

      const displayPrompt = trimmed || '请分析已附加的文件内容。';
      const targetConvId = conversation.id;
      const nowIso = new Date().toISOString();
      const optimisticUserId = `local-user-${Date.now()}`;
      const optimisticAssistantId = `local-assistant-${Date.now()}`;
      const currentReply = extra?.replyTo !== undefined ? extra.replyTo : clearComposer ? replyTo : null;
      const currentCitedResources =
        extra?.citedResources !== undefined
          ? [...extra.citedResources]
          : clearComposer
            ? citedResources
            : [];
      const baseCitedDocs =
        extra?.citedDocs !== undefined
          ? [...extra.citedDocs]
          : clearComposer
            ? citedDocs
            : [];
      const currentCitedDocs = [
        ...baseCitedDocs,
        ...currentCitedResources
          .map((r) => r.doc)
          .filter((d): d is DocumentSummary => Boolean(d)),
      ];
      const uniqueCitedDocs = Array.from(
        new Map(currentCitedDocs.map((d) => [d.id, d])).values(),
      );
      const citedTables = currentCitedResources.filter(
        (r) => r.kind === 'table',
      );
      const tableContextBlock =
        citedTables.length > 0
          ? `[引用数据表]\n${citedTables.map((t) => `- ${t.title} (${t.uri})`).join('\n')}`
          : '';
      const currentSkill =
        extra?.activeSkill !== undefined
          ? extra.activeSkill
          : clearComposer
            ? activeSkill
            : null;
      const promptParts = [
        currentSkill
          ? `[Active Skill: /${currentSkill.slug} - ${currentSkill.name}]\n${currentSkill.content_md}`
          : '',
        tableContextBlock,
        extraContext,
        displayPrompt,
      ].filter(Boolean);
      const sentContent = promptParts.join('\n\n');
      const referencedDocIds = Array.from(
        new Set([
          ...uniqueCitedDocs.map((d) => d.id),
          ...(extra?.extraDocIds ?? []),
        ]),
      );
      const workspaceRefs = Array.from(
        new Set([
          ...currentCitedResources.map((r) => r.uri),
          ...(extra?.workspaceRefs ?? []),
        ]),
      );
      const attachmentsPayload = extra?.attachments
        ? [...extra.attachments]
        : [];
      const optimisticCitations: DocumentCitation[] = uniqueCitedDocs.map(
        (d) => ({
          document_id: d.id,
          title: d.title,
          space_id: d.space_id,
          excerpt: d.excerpt,
        }),
      );

      const optimisticUser: MessageView = {
        id: optimisticUserId,
        conversation_id: targetConvId,
        org_id: conversation.org_id,
        space_id: conversation.space_id,
        role: 'user',
        author_user_id: user?.id ?? null,
        author_name: user?.display_name ?? '我',
        content: displayPrompt,
        reply_to_id: currentReply?.messageId ?? null,
        approval_id: null,
        status: 'completed',
        metadata_json:
          optimisticCitations.length > 0
            ? { citations: optimisticCitations }
            : null,
        created_at: nowIso,
      };

      const optimisticAssistant: MessageView = {
        id: optimisticAssistantId,
        conversation_id: targetConvId,
        org_id: conversation.org_id,
        space_id: conversation.space_id,
        role: 'assistant',
        author_user_id: null,
        author_name: conversation.agent_name || 'FDBase Agent',
        content: '',
        reply_to_id: null,
        approval_id: null,
        status: 'streaming',
        metadata_json: null,
        created_at: nowIso,
      };

      if (clearComposer) {
        setDraft('');
        setReplyTo(null);
        setCitedDocs([]);
        setCitedResources([]);
        setActiveSkill(null);
        closePopover();
      }
      if (streamMode.kind === 'send') {
        optionsRef.current?.onMessageSent?.(displayPrompt);
      }
      manualStopRef.current = false;
      setStreamPhase({ kind: 'streaming' });
      pinToBottom();
      setMessages((prev) =>
        streamMode.kind === 'regenerate'
          ? [...prev, optimisticAssistant]
          : [...prev, optimisticUser, optimisticAssistant],
      );

      const controller = new AbortController();
      activeStreamAbortRef.current = controller;

      let trackedUserId: MessageId | null =
        streamMode.kind === 'regenerate' ? null : optimisticUserId;
      let trackedAssistantId = optimisticAssistantId;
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
          const settled = settleRunningToolSteps(
            prev[targetId],
            finalStatus,
            fallbackSummary,
          );
          if (!settled || settled === prev[targetId]) return prev;
          return { ...prev, [targetId]: settled };
        });
      };

      const coalescer = createStreamDeltaCoalescer((batch) => {
        if (conversationIdRef.current !== targetConvId) return;
        const targetId = trackedAssistantId;
        if (batch.thinking || batch.thinkingElapsedMs !== undefined) {
          if (thinkingStartedAt === null) {
            thinkingStartedAt = Date.now();
          }
          const fallbackElapsed = Math.max(0, Date.now() - thinkingStartedAt);
          setStreamedThinking((prev) => {
            const current = prev[targetId];
            return {
              ...prev,
              [targetId]: {
                content: `${current?.content ?? ''}${batch.thinking}`,
                isStreaming: !batch.text,
                elapsedMs: Math.max(
                  current?.elapsedMs ?? 0,
                  batch.thinkingElapsedMs ?? fallbackElapsed,
                ),
              },
            };
          });
        }
        if (batch.text) {
          hasAssistantOutput = true;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === targetId
                ? { ...m, content: m.content + batch.text, status: 'streaming' }
                : m,
            ),
          );
          if (thinkingStartedAt !== null) {
            setStreamedThinking((prev) => {
              const current = prev[targetId];
              if (!current || !current.isStreaming) return prev;
              return {
                ...prev,
                [targetId]: { ...current, isStreaming: false },
              };
            });
          }
        }
      });

      const finishThinkingFor = (targetId: MessageId) => {
        setStreamedThinking((prev) => {
          const current = prev[targetId];
          if (!current || !current.isStreaming) return prev;
          const elapsed =
            thinkingStartedAt !== null
              ? Math.max(current.elapsedMs, Date.now() - thinkingStartedAt)
              : current.elapsedMs;
          return {
            ...prev,
            [targetId]: { ...current, isStreaming: false, elapsedMs: elapsed },
          };
        });
      };

      const handleEvent = (ev: ChatStreamEvent) => {
        if (conversationIdRef.current !== targetConvId) return;

        switch (ev.type) {
          case 'message_started': {
            coalescer.flush();
            const prevAssistantId = trackedAssistantId;
            trackedAssistantId = ev.message_id;
            const prevUserId = trackedUserId;
            const nextUserId =
              ev.user_message_id && prevUserId ? ev.user_message_id : null;
            if (nextUserId) {
              trackedUserId = nextUserId;
            }
            setMessages((prev) =>
              prev.map((m) => {
                if (m.id === prevAssistantId) {
                  return { ...m, id: ev.message_id };
                }
                if (prevUserId && nextUserId && m.id === prevUserId) {
                  return { ...m, id: nextUserId };
                }
                return m;
              }),
            );
            setStreamedToolTraces((prev) =>
              remapRecordKey(prev, prevAssistantId, ev.message_id),
            );
            setStreamedThinking((prev) =>
              remapRecordKey(prev, prevAssistantId, ev.message_id),
            );
            break;
          }
          case 'delta': {
            if (ev.text) hasAssistantOutput = true;
            coalescer.pushText(ev.text);
            break;
          }
          case 'thinking_delta': {
            coalescer.pushThinking(ev.delta, ev.elapsed_ms);
            break;
          }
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
                tool_name: ev.tool_name,
                status: 'running',
                summary: '正在执行…',
                arguments: ev.arguments,
                startedAt,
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
              ...prev,
              [targetId]: applyToolCompletedToSteps(prev[targetId], ev.output),
            }));
            break;
          }
          case 'approval_required': {
            coalescer.flush();
            hasAssistantOutput = true;
            const targetId = trackedAssistantId;
            setStreamedApprovals((prev) => ({
              ...prev,
              [ev.approval.id]: ev.approval,
            }));
            setStreamedToolTraces((prev) => ({
              ...prev,
              [targetId]: applyApprovalRequiredToSteps(prev[targetId], ev.approval),
            }));
            setMessages((prev) =>
              prev.map((m) =>
                m.id === targetId ? { ...m, approval_id: ev.approval.id } : m,
              ),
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
            if (ev.usage) {
              setLastUsage(ev.usage);
            }
            const fallbackUserId =
              trackedUserId && trackedUserId.startsWith('local-user-')
                ? (extractUserMessageIdFromMetadata(ev.message.metadata_json) ??
                  (streamMode.kind === 'edit' ? streamMode.messageId : null))
                : null;
            const prevLocalUserId = trackedUserId;
            if (fallbackUserId) {
              trackedUserId = fallbackUserId;
            }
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
              setStreamedToolTraces((prev) =>
                remapRecordKey(prev, targetId, ev.message.id),
              );
              setStreamedThinking((prev) =>
                remapRecordKey(prev, targetId, ev.message.id, (val) => ({
                  ...val,
                  isStreaming: false,
                })),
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
                .catch(() => {});
            }
            break;
          }
          case 'done': {
            coalescer.flush();
            receivedDoneEvent = true;
            finishThinkingFor(trackedAssistantId);
            if (ev.usage) {
              setLastUsage(ev.usage);
            }
            break;
          }
          case 'cancelled': {
            coalescer.flush();
            receivedTerminalEvent = true;
            const targetId = trackedAssistantId;
            finishThinkingFor(targetId);
            settleToolsFor(targetId, 'failed', '已停止');
            setMessages((prev) =>
              prev.map((m) =>
                m.id === targetId ? { ...m, status: 'cancelled' } : m,
              ),
            );
            break;
          }
          case 'compaction': {
            optionsRef.current?.onCompactionRecord?.({
              summary: ev.summary,
              compacted_count: ev.compacted_count,
              created_at: ev.created_at,
              tokens_before: ev.tokens_before,
              tokens_after: ev.tokens_after,
              redaction_count: ev.redaction_count,
              anchor_message_id: ev.anchor_message_id,
            });
            break;
          }
          case 'error': {
            coalescer.flush();
            receivedTerminalEvent = true;
            const targetId = trackedAssistantId;
            finishThinkingFor(targetId);
            settleToolsFor(targetId, 'failed', '执行失败');
            setStreamPhase({
              kind: 'error',
              message: ev.message || '生成回复时发生错误。',
            });
            if (rollbackMessages && !hasAssistantOutput) {
              setMessages([...rollbackMessages]);
            } else {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === targetId ? { ...m, status: 'failed' } : m,
                ),
              );
            }
            break;
          }
        }
      };

      try {
        if (streamMode.kind === 'edit') {
          await editMessageAndResend(
            targetConvId,
            streamMode.messageId,
            {
              content: sentContent,
              provider_id: selectedProviderId || null,
              model_override: selectedModel || null,
              referenced_doc_ids:
                referencedDocIds.length > 0 ? referencedDocIds : undefined,
              attachments:
                attachmentsPayload.length > 0 ? attachmentsPayload : undefined,
              workspace_refs:
                workspaceRefs.length > 0 ? workspaceRefs : undefined,
              reasoning_effort: effortSync.visible
                ? effortSync.effectiveEffort
                : undefined,
            },
            handleEvent,
            controller.signal,
          );
        } else if (streamMode.kind === 'regenerate') {
          await regenerateMessage(
            targetConvId,
            streamMode.messageId,
            {
              provider_id: selectedProviderId || null,
              model_override: selectedModel || null,
              reasoning_effort: effortSync.visible
                ? effortSync.effectiveEffort
                : undefined,
            },
            handleEvent,
            controller.signal,
          );
        } else {
          await streamChatMessage(
            targetConvId,
            {
              content: sentContent,
              reply_to_id: currentReply?.messageId ?? null,
              provider_id: selectedProviderId || null,
              model_override: selectedModel || null,
              referenced_doc_ids:
                referencedDocIds.length > 0 ? referencedDocIds : undefined,
              attachments:
                attachmentsPayload.length > 0 ? attachmentsPayload : undefined,
              workspace_refs:
                workspaceRefs.length > 0 ? workspaceRefs : undefined,
              reasoning_effort: effortSync.visible
                ? effortSync.effectiveEffort
                : undefined,
            },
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
                prev.map((m) =>
                  m.id === targetId && m.status === 'streaming'
                    ? { ...m, status: 'completed' }
                    : m,
                ),
              );
            } else {
              const eofStatus = hasAssistantOutput ? 'cancelled' : 'failed';
              settleToolsFor(targetId, 'failed', '连接已中断');
              if (rollbackMessages && !hasAssistantOutput) {
                setMessages([...rollbackMessages]);
              } else {
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === targetId && m.status === 'streaming'
                      ? { ...m, status: eofStatus }
                      : m,
                  ),
                );
              }
              if (!hasAssistantOutput) {
                setStreamPhase({
                  kind: 'error',
                  message: '流式连接意外中断，未收到完整回复。',
                });
              }
            }
          }
          void refreshConversations();
        }
      } catch (err) {
        const sameConversation = conversationIdRef.current === targetConvId;
        if (sameConversation) {
          coalescer.flush();
        }
        coalescer.cancel();
        finishThinkingFor(trackedAssistantId);
        const aborted =
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError');
        if (sameConversation) {
          settleToolsFor(
            trackedAssistantId,
            'failed',
            aborted ? '已停止' : '执行失败',
          );
        }
        if (aborted) {
          if (sameConversation) {
            const targetId = trackedAssistantId;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === targetId && m.status === 'streaming'
                  ? { ...m, status: 'cancelled' }
                  : m,
              ),
            );
          }
        } else if (sameConversation) {
          const msg = humanizeApiError(err);
          setStreamPhase({ kind: 'error', message: msg });
          if (rollbackMessages && !hasAssistantOutput) {
            setMessages([...rollbackMessages]);
          } else {
            const targetId = trackedAssistantId;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === targetId && m.status === 'streaming'
                  ? { ...m, status: 'failed' }
                  : m,
              ),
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
          setStreamPhase((prev) =>
            prev.kind === 'streaming' ? { kind: 'idle' } : prev,
          );
        }
      }
    },
    [
      activeSkill, citedDocs, citedResources, closePopover, conversation,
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
      setDraft('');
      setReplyTo(null);
      setCitedDocs([]);
      setCitedResources([]);
      setActiveSkill(null);
      closePopover();
    },
    [activeSkill, citedDocs, citedResources, closePopover, draft, replyTo],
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
    setDraft('');
    setReplyTo(null);
    setCitedDocs([]);
    setCitedResources([]);
    setActiveSkill(null);
    closePopover();
    setStreamedToolTraces({});
    setStreamedThinking({});
    setStreamedApprovals({});
    setQueuedMessages([]);
    setLastUsage(null);
  }, [closePopover, setStreamedApprovals]);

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

  const removeCitedDoc = useCallback((docId: string) => {
    setCitedDocs((prev) => prev.filter((item) => item.id !== docId));
    setCitedResources((prev) => prev.filter((item) => item.id !== docId));
  }, []);

  const removeCitedResource = useCallback((resourceId: string) => {
    setCitedResources((prev) => prev.filter((item) => item.id !== resourceId));
    setCitedDocs((prev) => prev.filter((item) => item.id !== resourceId));
  }, []);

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
