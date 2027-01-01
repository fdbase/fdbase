import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type KeyboardEvent,
} from 'react';
import {
  editMessageAndResend,
  humanizeApiError,
  listSkills,
  regenerateMessage,
  streamChatMessage,
} from '../api/client';
import {
  decideApproval,
  listKbDocuments,
  listMessages,
  listTables,
  listTools,
  stopConversationStream,
} from '../api/endpoints';
import type {
  ApprovalId,
  ApprovalSummary,
  ChatAttachmentInput,
  ChatStreamEvent,
  CompactionRecord,
  ConversationSummary,
  DocumentCitation,
  DocumentSummary,
  MessageId,
  MessageView,
  ProviderId,
  ReasoningEffort,
  SkillSummary,
  TableSummary,
  TokenUsage,
  ToolDescriptor,
  ToolRiskLevel,
} from '../api/types';
import {
  useAppActions,
  useAppApprovals,
  useAppSession,
} from '../state/app-store';
import type { ToolTraceStep } from '../views/chat/ThinkingRow';
import type { ChatAttachment, MentionResourceItem } from '../views/chat/types';
import {
  buildCanonicalWorkspaceRef,
  prepareChatAttachmentBatch,
} from '../views/chat/useChatAttachments';
import {
  decodeModelKey,
  encodeModelKey,
  findSelectedModel,
  syncEffortWithModel,
} from '../views/chat/modelCatalog';
import {
  buildSlashCommandOptions,
  buildSpaceMentionResources,
  detectMentionTrigger,
  detectSlashFilter,
  extractCitations,
  extractPersistedThinking,
  extractPersistedToolSteps,
  extractUserMessageIdFromMetadata,
  findMatchingServerUserMessageId,
  HISTORY_PAGE_SIZE,
  MAX_MENTION_RESULTS,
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
import { useGatewayModels } from './useGatewayModels';
import { useSmartScrollAnchor } from './useSmartScrollAnchor';

export {
  extractCitations,
  extractPersistedThinking,
  extractPersistedToolSteps,
  type MentionTrigger,
};

/* ==========================================================================
   Discriminated Union State Types & Shared Interfaces
   ========================================================================== */

export interface QuoteTarget {
  messageId: MessageId;
  author: string;
  excerpt: string;
}

export interface LiveToolTraceStep extends ToolTraceStep {
  startedAt?: number;
}

export interface MessageThinkingState {
  readonly content: string;
  readonly isStreaming: boolean;
  readonly elapsedMs: number;
}

export type LocalSlashAction = 'new' | 'compact' | 'clear' | 'search';

export interface SendMessageExtras {
  readonly extraContext?: string;
  readonly extraDocIds?: readonly string[];
  readonly attachments?: readonly ChatAttachmentInput[];
  readonly workspaceRefs?: readonly string[];
  readonly citedDocs?: readonly DocumentSummary[];
  readonly citedResources?: readonly MentionResourceItem[];
  readonly activeSkill?: SkillSummary | null;
  readonly replyTo?: QuoteTarget | null;
}

export interface QueuedChatPayload {
  readonly rawText: string;
  readonly rawAttachments?: readonly ChatAttachment[];
  readonly citedDocs: readonly DocumentSummary[];
  readonly citedResources: readonly MentionResourceItem[];
  readonly activeSkill: SkillSummary | null;
  readonly replyTo: QuoteTarget | null;
}

export type OlderHistoryPhase =
  | { readonly kind: 'none' }
  | { readonly kind: 'available' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string };

export interface UseChatCanvasOptions {
  readonly onLocalSlashCommand?: (action: LocalSlashAction) => void;
  readonly onMessageSent?: (text: string) => void;
  readonly onCompactionRecord?: (record: CompactionRecord) => void;
}

export interface SlashCommandOption {
  id: string;
  display: string;
  insertText: string;
  description: string;
  badge: string;
  riskLevel: ToolRiskLevel;
  isBuiltin?: boolean;
  localAction?: LocalSlashAction;
  skill?: SkillSummary;
}

export type ChatHistoryPhase =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'error'; message: string };

export type ChatStreamPhase =
  | { kind: 'idle' }
  | { kind: 'streaming' }
  | { kind: 'error'; message: string };

export type ComposerPopoverState =
  | { kind: 'none' }
  | { kind: 'slash'; activeIdx: number }
  | { kind: 'skills'; activeIdx: number }
  | {
      kind: 'kb_mentions';
      query: string;
      trigger: MentionTrigger | null;
      activeIdx: number;
    };

export interface ModelSelectOption {
  value: string;
  providerId: ProviderId;
  model: string;
  label: string;
}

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

  const {
    models: gatewayModels,
    recentKeys: recentModelKeys,
    markRecentModel,
  } = useGatewayModels();
  const [selectedProviderId, setSelectedProviderId] = useState<ProviderId>('');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');
  const [lastUsage, setLastUsage] = useState<TokenUsage | null>(null);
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

  const [popover, setPopover] = useState<ComposerPopoverState>({
    kind: 'none',
  });

  const [streamedToolTraces, setStreamedToolTraces] = useState<
    Record<MessageId, LiveToolTraceStep[]>
  >({});

  const [streamedThinking, setStreamedThinking] = useState<
    Record<MessageId, MessageThinkingState>
  >({});

  const [streamedApprovals, setStreamedApprovals] = useState<
    Record<ApprovalId, ApprovalSummary>
  >({});
  const [decidingId, setDecidingId] = useState<ApprovalId | null>(null);
  const [decideErrors, setDecideErrors] = useState<Record<ApprovalId, string>>(
    {},
  );

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);
  const activeStreamAbortRef = useRef<AbortController | null>(null);
  const approvalResyncTimerRef = useRef<number | null>(null);
  const manualStopRef = useRef(false);
  const sendingRef = useRef(false);
  const drainingQueueRef = useRef(false);
  const drainTokenRef = useRef(0);
  const conversationIdRef = useRef<string | null>(conversation?.id ?? null);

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

  // Sync provider/model override defaults when switching conversation.
  useEffect(() => {
    setSelectedProviderId(conversation?.provider_id ?? '');
    setSelectedModel(conversation?.model_override ?? '');
  }, [
    conversation?.id,
    conversation?.provider_id,
    conversation?.model_override,
  ]);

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
    setPopover({ kind: 'none' });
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
  }, [conversationId, loadHistory]);

  // Cleanup active stream & follow-up timers on unmount or conversation switch.
  useEffect(() => {
    return () => {
      if (approvalResyncTimerRef.current !== null) {
        window.clearTimeout(approvalResyncTimerRef.current);
        approvalResyncTimerRef.current = null;
      }
    };
  }, [conversation?.id]);

  useEffect(() => {
    return () => {
      activeStreamAbortRef.current?.abort();
      if (approvalResyncTimerRef.current !== null) {
        window.clearTimeout(approvalResyncTimerRef.current);
        approvalResyncTimerRef.current = null;
      }
    };
  }, []);

  // Build lookup maps for quote-replies and approvals.
  const messageById = useMemo(() => {
    const map = new Map<MessageId, MessageView>();
    for (const msg of messages) {
      map.set(msg.id, msg);
    }
    return map;
  }, [messages]);

  const approvalById = useMemo(() => {
    const map = new Map<ApprovalId, ApprovalSummary>();
    for (const item of Object.values(streamedApprovals)) {
      map.set(item.id, item);
    }
    for (const item of approvals) {
      map.set(item.id, item);
    }
    return map;
  }, [approvals, streamedApprovals]);

  // Extra pending approvals for this conversation not directly attached to a rendered message.
  const unattachedApprovals = useMemo(() => {
    if (!conversation) return [];
    const attachedIds = new Set(
      messages
        .map((m) => m.approval_id)
        .filter((id): id is string => Boolean(id)),
    );
    const merged = Array.from(approvalById.values());
    return merged.filter(
      (item) =>
        item.conversation_id === conversation.id &&
        item.status === 'pending' &&
        !attachedIds.has(item.id),
    );
  }, [approvalById, conversation, messages]);

  const handleDecideInline = useCallback(
    async (id: ApprovalId, decision: 'approve' | 'reject') => {
      const targetConvId = conversation?.id ?? null;
      setDecidingId(id);
      setDecideErrors((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      try {
        const updated = await decideApproval(id, { decision });
        setStreamedApprovals((prev) => ({ ...prev, [updated.id]: updated }));
        const resolvedConvId = updated.conversation_id ?? targetConvId;
        if (resolvedConvId) {
          clearConversationPendingApproval(resolvedConvId);
        }
        const refreshTasks: Promise<unknown>[] = [
          refreshApprovals(),
          refreshConversations(),
        ];
        if (targetConvId) {
          refreshTasks.push(loadHistory(targetConvId, undefined, true));
        }
        await Promise.all(refreshTasks);
        if (targetConvId && decision === 'approve') {
          if (approvalResyncTimerRef.current !== null) {
            window.clearTimeout(approvalResyncTimerRef.current);
          }
          approvalResyncTimerRef.current = window.setTimeout(() => {
            approvalResyncTimerRef.current = null;
            if (conversationIdRef.current !== targetConvId) return;
            void Promise.all([
              loadHistory(targetConvId, undefined, true),
              refreshConversations(),
            ]);
          }, 1500);
        }
      } catch (err) {
        setDecideErrors((prev) => ({
          ...prev,
          [id]: humanizeApiError(err),
        }));
      } finally {
        setDecidingId(null);
      }
    },
    [
      clearConversationPendingApproval,
      conversation?.id,
      loadHistory,
      refreshApprovals,
      refreshConversations,
    ],
  );

  const currentModelSelectValue = encodeModelKey(
    selectedProviderId,
    selectedModel,
  );

  const activeModelEntry = useMemo(
    () => findSelectedModel(gatewayModels, currentModelSelectValue),
    [gatewayModels, currentModelSelectValue],
  );

  const effortSync = useMemo(
    () => syncEffortWithModel(reasoningEffort, activeModelEntry),
    [reasoningEffort, activeModelEntry],
  );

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
        setPopover({ kind: 'none' });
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
      activeSkill, citedDocs, citedResources, conversation,
      effortSync.effectiveEffort, effortSync.visible, pinToBottom,
      refreshApprovals, refreshConversations, replyTo, selectedModel,
      selectedProviderId, user?.display_name, user?.id,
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
      setPopover({ kind: 'none' });
    },
    [activeSkill, citedDocs, citedResources, draft, replyTo],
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
    setPopover({ kind: 'none' });
    setStreamedToolTraces({});
    setStreamedThinking({});
    setStreamedApprovals({});
    setQueuedMessages([]);
    setLastUsage(null);
  }, []);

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

  const slashOptions = useMemo<SlashCommandOption[]>(
    () => buildSlashCommandOptions(spaceSkills, availableTools),
    [availableTools, spaceSkills],
  );

  const slashFilter = useMemo(() => detectSlashFilter(draft), [draft]);
  const slashOpen = popover.kind === 'slash' && slashFilter !== null;
  const skillPickerOpen = popover.kind === 'skills';
  const mentionOpen = popover.kind === 'kb_mentions';

  const filteredSlashOptions = useMemo(() => {
    if (slashFilter === null) return [];
    if (!slashFilter) return slashOptions;
    return slashOptions.filter(
      (opt) =>
        opt.display.toLowerCase().includes(slashFilter) ||
        opt.insertText.toLowerCase().includes(slashFilter) ||
        opt.description.toLowerCase().includes(slashFilter),
    );
  }, [slashFilter, slashOptions]);

  const clampedSlashIdx =
    filteredSlashOptions.length === 0 || popover.kind !== 'slash'
      ? 0
      : Math.min(popover.activeIdx, filteredSlashOptions.length - 1);

  const clampedSkillIdx =
    spaceSkills.length === 0 || popover.kind !== 'skills'
      ? 0
      : Math.min(popover.activeIdx, spaceSkills.length - 1);

  const mentionQuery = popover.kind === 'kb_mentions' ? popover.query : '';

  const spaceResources = useMemo<MentionResourceItem[]>(
    () => buildSpaceMentionResources(spaceDocs, spaceTables),
    [spaceDocs, spaceTables],
  );

  const filteredMentionResources = useMemo(() => {
    const citedSet = new Set(citedResources.map((r) => `${r.kind}:${r.id}`));
    const q = mentionQuery.trim().toLowerCase();
    return spaceResources
      .filter((item) => {
        if (citedSet.has(`${item.kind}:${item.id}`)) return false;
        if (!q) return true;
        return (
          item.title.toLowerCase().includes(q) ||
          item.subtitle.toLowerCase().includes(q) ||
          item.kind.includes(q)
        );
      })
      .slice(0, MAX_MENTION_RESULTS);
  }, [citedResources, mentionQuery, spaceResources]);

  const filteredMentionDocs = useMemo(() => {
    const citedSet = new Set(citedDocs.map((d) => d.id));
    const q = mentionQuery.trim().toLowerCase();
    return spaceDocs.filter((doc) => {
      if (citedSet.has(doc.id)) return false;
      if (!q) return true;
      return (
        doc.title.toLowerCase().includes(q) ||
        doc.excerpt.toLowerCase().includes(q)
      );
    });
  }, [citedDocs, mentionQuery, spaceDocs]);

  const clampedMentionIdx =
    filteredMentionResources.length === 0 || popover.kind !== 'kb_mentions'
      ? 0
      : Math.min(popover.activeIdx, filteredMentionResources.length - 1);

  const handleSelectSkill = useCallback(
    (skill: SkillSummary, clearSlash: boolean) => {
      setActiveSkill(skill);
      setPopover({ kind: 'none' });
      if (clearSlash) {
        setDraft('');
      }
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [],
  );

  const handleSelectSlashOption = useCallback(
    (opt: SlashCommandOption) => {
      if (opt.skill) {
        handleSelectSkill(opt.skill, true);
        return;
      }
      if (opt.localAction) {
        setDraft('');
        setPopover({ kind: 'none' });
        optionsRef.current?.onLocalSlashCommand?.(opt.localAction);
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      setDraft(opt.insertText);
      setPopover({ kind: 'none' });
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        const emptyStrIdx = opt.insertText.indexOf('""');
        if (emptyStrIdx >= 0) {
          el.setSelectionRange(emptyStrIdx + 1, emptyStrIdx + 1);
        } else {
          const len = opt.insertText.length;
          el.setSelectionRange(len, len);
        }
      });
    },
    [handleSelectSkill],
  );

  const handleSelectMentionResource = useCallback(
    (item: MentionResourceItem) => {
      setCitedResources((prev) =>
        prev.some((existing) => existing.kind === item.kind && existing.id === item.id)
          ? prev
          : [...prev, item],
      );
      if (item.doc) {
        const doc = item.doc;
        setCitedDocs((prev) =>
          prev.some((existing) => existing.id === doc.id) ? prev : [...prev, doc],
        );
      }
      const trigger = popover.kind === 'kb_mentions' ? popover.trigger : null;
      if (trigger) {
        const nextDraft =
          draft.slice(0, trigger.start) + draft.slice(trigger.end);
        setDraft(nextDraft);
        const targetCaret = trigger.start;
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(targetCaret, targetCaret);
          }
        });
      } else {
        requestAnimationFrame(() => textareaRef.current?.focus());
      }
      setPopover({ kind: 'none' });
    },
    [draft, popover],
  );

  const handleSelectMentionDoc = useCallback(
    (doc: DocumentSummary) => {
      const refKind = doc.kind === 'file' ? 'file' : 'page';
      handleSelectMentionResource({
        id: doc.id,
        kind: refKind,
        title: doc.title,
        subtitle: doc.excerpt || (refKind === 'file' ? '空间文件' : '知识库页面'),
        spaceId: doc.space_id,
        uri: buildCanonicalWorkspaceRef(doc.space_id, doc.id, refKind),
        doc,
      });
    },
    [handleSelectMentionResource],
  );

  const syncPopoverFromText = useCallback((value: string, caret: number) => {
    setPopover((prev) => {
      const trigger = detectMentionTrigger(value, caret);
      if (trigger) {
        return {
          kind: 'kb_mentions',
          query: trigger.query,
          trigger,
          activeIdx: 0,
        };
      }
      if (prev.kind === 'skills') {
        return prev;
      }
      if (detectSlashFilter(value) !== null) {
        return { kind: 'slash', activeIdx: 0 };
      }
      if (prev.kind === 'kb_mentions' && prev.trigger) {
        return { kind: 'none' };
      }
      if (prev.kind === 'slash') {
        return { kind: 'none' };
      }
      return prev;
    });
  }, []);

  const handleComposerChange = useCallback(
    (e: ChangeEvent<HTMLTextAreaElement>) => {
      const val = e.target.value;
      setDraft(val);
      if (!isComposingRef.current) {
        syncPopoverFromText(val, e.target.selectionStart ?? val.length);
      }
    },
    [syncPopoverFromText],
  );

  const handleComposerCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const handleComposerCompositionEnd = useCallback(
    (e: CompositionEvent<HTMLTextAreaElement>) => {
      isComposingRef.current = false;
      const val = e.currentTarget.value;
      syncPopoverFromText(val, e.currentTarget.selectionStart ?? val.length);
    },
    [syncPopoverFromText],
  );

  const handleComposerKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        isComposingRef.current ||
        e.nativeEvent.isComposing ||
        e.keyCode === 229
      ) {
        return;
      }

      if (skillPickerOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (spaceSkills.length > 0) {
            setPopover((prev) =>
              prev.kind === 'skills'
                ? {
                    ...prev,
                    activeIdx: (prev.activeIdx + 1) % spaceSkills.length,
                  }
                : prev,
            );
          }
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (spaceSkills.length > 0) {
            setPopover((prev) =>
              prev.kind === 'skills'
                ? {
                    ...prev,
                    activeIdx:
                      (prev.activeIdx - 1 + spaceSkills.length) %
                      spaceSkills.length,
                  }
                : prev,
            );
          }
          return;
        }
        if ((e.key === 'Enter' && !e.shiftKey && !e.altKey) || e.key === 'Tab') {
          const target = spaceSkills[clampedSkillIdx];
          if (target) {
            e.preventDefault();
            handleSelectSkill(target, draft.trim() === '/');
            return;
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setPopover({ kind: 'none' });
          return;
        }
      }

      if (mentionOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (filteredMentionResources.length > 0) {
            setPopover((prev) =>
              prev.kind === 'kb_mentions'
                ? {
                    ...prev,
                    activeIdx:
                      (prev.activeIdx + 1) % filteredMentionResources.length,
                  }
                : prev,
            );
          }
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (filteredMentionResources.length > 0) {
            setPopover((prev) =>
              prev.kind === 'kb_mentions'
                ? {
                    ...prev,
                    activeIdx:
                      (prev.activeIdx - 1 + filteredMentionResources.length) %
                      filteredMentionResources.length,
                  }
                : prev,
            );
          }
          return;
        }
        if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
          const target = filteredMentionResources[clampedMentionIdx];
          if (target) {
            e.preventDefault();
            handleSelectMentionResource(target);
            return;
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setPopover({ kind: 'none' });
          return;
        }
      }

      if (slashOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (filteredSlashOptions.length > 0) {
            setPopover((prev) =>
              prev.kind === 'slash'
                ? {
                    ...prev,
                    activeIdx:
                      (prev.activeIdx + 1) % filteredSlashOptions.length,
                  }
                : prev,
            );
          }
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (filteredSlashOptions.length > 0) {
            setPopover((prev) =>
              prev.kind === 'slash'
                ? {
                    ...prev,
                    activeIdx:
                      (prev.activeIdx - 1 + filteredSlashOptions.length) %
                      filteredSlashOptions.length,
                  }
                : prev,
            );
          }
          return;
        }
        if ((e.key === 'Enter' && !e.shiftKey && !e.altKey) || e.key === 'Tab') {
          const target = filteredSlashOptions[clampedSlashIdx];
          if (target) {
            e.preventDefault();
            handleSelectSlashOption(target);
            return;
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setPopover({ kind: 'none' });
          return;
        }
      }

      if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleSend();
      }
    },
    [
      clampedMentionIdx,
      clampedSkillIdx,
      clampedSlashIdx,
      draft,
      filteredMentionResources,
      filteredSlashOptions,
      handleSelectMentionResource,
      handleSelectSkill,
      handleSelectSlashOption,
      handleSend,
      mentionOpen,
      skillPickerOpen,
      slashOpen,
      spaceSkills,
    ],
  );

  const closePopover = useCallback(() => {
    setPopover({ kind: 'none' });
  }, []);

  const setPopoverActiveIdx = useCallback((idx: number) => {
    setPopover((prev) => (prev.kind === 'none' ? prev : { ...prev, activeIdx: idx }));
  }, []);

  const toggleSlashPopover = useCallback(() => {
    if (slashOpen) {
      setPopover({ kind: 'none' });
      return;
    }
    setPopover({ kind: 'slash', activeIdx: 0 });
    if (!draft.startsWith('/')) {
      setDraft('/');
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [draft, slashOpen]);

  const toggleSkillPicker = useCallback(() => {
    setPopover((prev) =>
      prev.kind === 'skills' ? { kind: 'none' } : { kind: 'skills', activeIdx: 0 },
    );
  }, []);

  const toggleMentionPicker = useCallback(() => {
    setPopover((prev) =>
      prev.kind === 'kb_mentions'
        ? { kind: 'none' }
        : { kind: 'kb_mentions', query: '', trigger: null, activeIdx: 0 },
    );
  }, []);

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

  const handleModelSelectChange = useCallback(
    (raw: string) => {
      const decoded = decodeModelKey(raw);
      if (!decoded) {
        setSelectedProviderId('');
        setSelectedModel('');
        return;
      }
      setSelectedProviderId(decoded.providerId);
      setSelectedModel(decoded.modelId);
      markRecentModel(raw);
    },
    [markRecentModel],
  );

  const handleQuoteMessage = useCallback((target: QuoteTarget) => {
    setReplyTo(target);
    textareaRef.current?.focus();
  }, []);

  const modelOptions = useMemo<ModelSelectOption[]>(() => {
    return gatewayModels.map((entry) => ({
      value: encodeModelKey(entry.provider_id, entry.id),
      providerId: entry.provider_id,
      model: entry.id,
      label: `${entry.provider_name} · ${entry.display_name}`,
    }));
  }, [gatewayModels]);

  const usedTokens =
    lastUsage
      ? (lastUsage.total_tokens ??
          lastUsage.prompt_tokens + lastUsage.completion_tokens)
      : null;
  const contextWindow =
    lastUsage?.context_window ?? activeModelEntry?.context_window ?? null;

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
    spaceDocs, spaceResources, citedDocs, citedResources, removeCitedDoc, removeCitedResource,
    spaceSkills, activeSkill, setActiveSkill,
    slashOpen, skillPickerOpen, mentionOpen,
    filteredSlashOptions, clampedSlashIdx, clampedSkillIdx,
    filteredMentionDocs, filteredMentionResources, clampedMentionIdx,
    closePopover, setPopoverActiveIdx, toggleSlashPopover, toggleSkillPicker, toggleMentionPicker,
    handleSelectSkill, handleSelectSlashOption, handleSelectMentionDoc, handleSelectMentionResource,
    handleComposerChange, handleComposerCompositionStart, handleComposerCompositionEnd, handleComposerKeyDown,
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
