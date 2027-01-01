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
import type { MentionResourceItem } from '../views/chat/types';
import {
  decodeModelKey,
  encodeModelKey,
  findSelectedModel,
  syncEffortWithModel,
} from '../views/chat/modelCatalog';
import {
  createStreamDeltaCoalescer,
  dequeueComposerMessage,
  enqueueComposerMessage,
  removeQueuedComposerMessage,
  type QueuedComposerMessage,
} from './streamCoalescer';
import { useGatewayModels } from './useGatewayModels';
import { useSmartScrollAnchor } from './useSmartScrollAnchor';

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
}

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

export interface MentionTrigger {
  start: number;
  end: number;
  query: string;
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
   Pure Helpers
   ========================================================================== */

export function extractCitations(metadata: unknown): DocumentCitation[] {
  if (typeof metadata !== 'object' || metadata === null) return [];
  const record = metadata as Record<string, unknown>;
  if (!Array.isArray(record.citations)) return [];
  const result: DocumentCitation[] = [];
  for (const item of record.citations) {
    if (typeof item !== 'object' || item === null) continue;
    const c = item as Record<string, unknown>;
    if (typeof c.document_id === 'string' && typeof c.title === 'string') {
      result.push({
        document_id: c.document_id,
        title: c.title,
        space_id: typeof c.space_id === 'string' ? c.space_id : '',
        excerpt: typeof c.excerpt === 'string' ? c.excerpt : '',
      });
    }
  }
  return result;
}

function normalizeTraceStatus(
  raw: Record<string, unknown>,
): ToolTraceStep['status'] {
  if (
    raw.status === 'running' ||
    raw.status === 'completed' ||
    raw.status === 'failed' ||
    raw.status === 'pending_approval'
  ) {
    return raw.status;
  }
  if (raw.status === 'ok') return 'completed';
  if (typeof raw.ok === 'boolean') {
    return raw.ok ? 'completed' : 'failed';
  }
  return 'completed';
}

export function extractPersistedToolSteps(metadata: unknown): ToolTraceStep[] {
  if (typeof metadata !== 'object' || metadata === null) return [];
  const record = metadata as Record<string, unknown>;
  const rawList = Array.isArray(record.tool_trace)
    ? record.tool_trace
    : Array.isArray(record.tool_calls)
      ? record.tool_calls
      : [];
  const steps: ToolTraceStep[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (typeof item !== 'object' || item === null) continue;
    const t = item as Record<string, unknown>;
    if (typeof t.tool_name !== 'string' || !t.tool_name.trim()) continue;
    steps.push({
      id: typeof t.id === 'string' ? t.id : `${t.tool_name}-${i}`,
      tool_name: t.tool_name,
      status: normalizeTraceStatus(t),
      arguments: t.arguments,
      summary: typeof t.summary === 'string' ? t.summary : undefined,
      duration_ms:
        typeof t.duration_ms === 'number' && Number.isFinite(t.duration_ms)
          ? t.duration_ms
          : undefined,
      output: t.output !== undefined ? t.output : t.result_json,
    });
  }
  return steps;
}

export function extractPersistedThinking(
  metadata: unknown,
): { readonly content: string; readonly elapsedMs?: number } | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const record = metadata as Record<string, unknown>;
  const raw =
    typeof record.thinking === 'string'
      ? record.thinking
      : typeof record.reasoning === 'string'
        ? record.reasoning
        : typeof record.reasoning_content === 'string'
          ? record.reasoning_content
          : '';
  if (!raw.trim()) return null;
  const elapsed =
    typeof record.thinking_elapsed_ms === 'number' &&
    Number.isFinite(record.thinking_elapsed_ms)
      ? record.thinking_elapsed_ms
      : typeof record.reasoning_elapsed_ms === 'number' &&
          Number.isFinite(record.reasoning_elapsed_ms)
        ? record.reasoning_elapsed_ms
        : undefined;
  return { content: raw, elapsedMs: elapsed };
}

function buildToolArgsTemplate(schema: unknown): string {
  if (typeof schema !== 'object' || schema === null) return '{}';
  const obj = schema as Record<string, unknown>;
  const props = obj.properties;
  if (typeof props !== 'object' || props === null) return '{}';
  const propEntries = Object.entries(props as Record<string, unknown>);
  if (propEntries.length === 0) return '{}';
  const required = Array.isArray(obj.required)
    ? obj.required.filter((k): k is string => typeof k === 'string')
    : [];
  const keysToInclude = required.length > 0 ? required : [propEntries[0][0]];
  const sample: Record<string, unknown> = {};
  for (const key of keysToInclude) {
    const propDef = (props as Record<string, unknown>)[key];
    const propType =
      typeof propDef === 'object' && propDef !== null
        ? (propDef as Record<string, unknown>).type
        : undefined;
    if (propType === 'number' || propType === 'integer') {
      sample[key] = 0;
    } else if (propType === 'boolean') {
      sample[key] = false;
    } else if (propType === 'array') {
      sample[key] = [];
    } else if (propType === 'object') {
      sample[key] = {};
    } else {
      sample[key] = '';
    }
  }
  return JSON.stringify(sample);
}

function detectSlashFilter(text: string): string | null {
  if (!text.startsWith('/') || text.includes('\n')) return null;
  if (text.startsWith('/approve ')) return null;
  if (/^\/tool\s+\S+\s+[{[]/.test(text)) return null;
  return text.slice(1).trim().toLowerCase();
}

function detectMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const before = text.slice(0, caret);
  const match = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (!match) return null;
  const query = match[1] ?? '';
  const atIndex = caret - query.length - 1;
  if (atIndex < 0) return null;
  return { start: atIndex, end: caret, query };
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
  const [queuedMessages, setQueuedMessages] = useState<readonly QueuedComposerMessage[]>([]);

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
    pinToBottom,
  } = useSmartScrollAnchor({
    resetKey: conversation?.id ?? null,
    contentSignature: streamSignature,
  });

  // Auto-resize textarea height cleanly.
  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, 24), 180);
    el.style.height = `${nextHeight}px`;
  }, []);

  useEffect(() => {
    resizeTextarea();
  }, [draft, resizeTextarea]);

  // Load messages when active conversation changes.
  const loadHistory = useCallback(
    async (convId: string, signal?: AbortSignal, silent = false) => {
      if (!silent) {
        setHistoryPhase({ kind: 'loading' });
      }
      try {
        const list = await listMessages(convId, { limit: 100 }, signal);
        if (signal?.aborted || conversationIdRef.current !== convId) return;
        setMessages(list);
        setHistoryPhase({ kind: 'idle' });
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

  useEffect(() => {
    // Abort any in-flight stream when switching conversations.
    if (activeStreamAbortRef.current) {
      activeStreamAbortRef.current.abort();
      activeStreamAbortRef.current = null;
    }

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
      setMessages([]);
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
    activeStreamAbortRef.current?.abort();
    activeStreamAbortRef.current = null;
    setStreamPhase({ kind: 'idle' });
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
      } | {
        readonly kind: 'regenerate';
        readonly messageId: MessageId;
      } = { kind: 'send' },
    ) => {
      if (!conversation) return;
      const trimmed = rawText.trim();
      const extraContext = extra?.extraContext?.trim() ?? '';
      const hasAttachments = Boolean(extra?.attachments && extra.attachments.length > 0);
      if (streamMode.kind !== 'regenerate' && !trimmed && !extraContext && !hasAttachments) return;

      const displayPrompt = trimmed || '请分析已附加的文件内容。';
      const targetConvId = conversation.id;
      const nowIso = new Date().toISOString();
      const optimisticUserId = `local-user-${Date.now()}`;
      const optimisticAssistantId = `local-assistant-${Date.now()}`;
      const currentReply = clearComposer ? replyTo : null;
      const currentCitedResources = clearComposer ? citedResources : [];
      const currentCitedDocs = clearComposer
        ? [
            ...citedDocs,
            ...currentCitedResources
              .map((r) => r.doc)
              .filter((d): d is DocumentSummary => Boolean(d)),
          ]
        : [];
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
      const currentSkill = clearComposer ? activeSkill : null;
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

      let trackedAssistantId = optimisticAssistantId;
      let thinkingStartedAt: number | null = null;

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
            const prevId = trackedAssistantId;
            trackedAssistantId = ev.message_id;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === prevId ? { ...m, id: ev.message_id } : m,
              ),
            );
            setStreamedToolTraces((prev) => {
              if (!prev[prevId]) return prev;
              const next = { ...prev, [ev.message_id]: prev[prevId] };
              delete next[prevId];
              return next;
            });
            setStreamedThinking((prev) => {
              if (!prev[prevId]) return prev;
              const next = { ...prev, [ev.message_id]: prev[prevId] };
              delete next[prevId];
              return next;
            });
            break;
          }
          case 'delta': {
            coalescer.pushText(ev.text);
            break;
          }
          case 'thinking_delta': {
            coalescer.pushThinking(ev.delta, ev.elapsed_ms);
            break;
          }
          case 'tool_started': {
            coalescer.flush();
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
            const targetId = trackedAssistantId;
            const out = ev.output;
            const finishedAt = Date.now();
            setStreamedToolTraces((prev) => {
              const current = [...(prev[targetId] ?? [])];
              let idx = -1;
              for (let i = current.length - 1; i >= 0; i -= 1) {
                if (
                  current[i].tool_name === out.tool_name &&
                  (current[i].status === 'running' ||
                    current[i].status === 'pending_approval')
                ) {
                  idx = i;
                  break;
                }
              }
              if (idx >= 0) {
                const startedAt = current[idx].startedAt;
                current[idx] = {
                  ...current[idx],
                  status: out.ok ? 'completed' : 'failed',
                  summary: out.summary,
                  output: out.result_json,
                  duration_ms:
                    typeof startedAt === 'number'
                      ? Math.max(0, finishedAt - startedAt)
                      : current[idx].duration_ms,
                };
              } else {
                current.push({
                  id: `${out.tool_name}-${current.length}`,
                  tool_name: out.tool_name,
                  status: out.ok ? 'completed' : 'failed',
                  summary: out.summary,
                  output: out.result_json,
                });
              }
              return { ...prev, [targetId]: current };
            });
            break;
          }
          case 'approval_required': {
            coalescer.flush();
            const targetId = trackedAssistantId;
            setStreamedApprovals((prev) => ({
              ...prev,
              [ev.approval.id]: ev.approval,
            }));
            setStreamedToolTraces((prev) => {
              const current = [...(prev[targetId] ?? [])];
              let updated = false;
              for (let i = current.length - 1; i >= 0; i -= 1) {
                if (current[i].status === 'running') {
                  current[i] = {
                    ...current[i],
                    status: 'pending_approval',
                    summary: ev.approval.title || current[i].summary,
                  };
                  updated = true;
                  break;
                }
              }
              if (!updated && ev.approval.action_kind) {
                current.push({
                  id: `approval-${ev.approval.id}`,
                  tool_name: ev.approval.action_kind,
                  status: 'pending_approval',
                  summary: ev.approval.title,
                  arguments: ev.approval.payload_json,
                });
              }
              return { ...prev, [targetId]: current };
            });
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
            const targetId = trackedAssistantId;
            trackedAssistantId = ev.message.id;
            finishThinkingFor(targetId);
            if (ev.usage) {
              setLastUsage(ev.usage);
            }
            setMessages((prev) =>
              prev.map((m) => (m.id === targetId ? ev.message : m)),
            );
            if (targetId !== ev.message.id) {
              setStreamedToolTraces((prev) => {
                if (!prev[targetId]) return prev;
                const next = { ...prev, [ev.message.id]: prev[targetId] };
                delete next[targetId];
                return next;
              });
              setStreamedThinking((prev) => {
                if (!prev[targetId]) return prev;
                const next = {
                  ...prev,
                  [ev.message.id]: { ...prev[targetId], isStreaming: false },
                };
                delete next[targetId];
                return next;
              });
            }
            break;
          }
          case 'done': {
            coalescer.flush();
            finishThinkingFor(trackedAssistantId);
            if (ev.usage) {
              setLastUsage(ev.usage);
            }
            break;
          }
          case 'cancelled': {
            coalescer.flush();
            const targetId = trackedAssistantId;
            finishThinkingFor(targetId);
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
            const targetId = trackedAssistantId;
            finishThinkingFor(targetId);
            setStreamPhase({
              kind: 'error',
              message: ev.message || '生成回复时发生错误。',
            });
            setMessages((prev) =>
              prev.map((m) =>
                m.id === targetId ? { ...m, status: 'failed' } : m,
              ),
            );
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
          void refreshConversations();
        }
      } catch (err) {
        coalescer.cancel();
        finishThinkingFor(trackedAssistantId);
        const aborted =
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError');
        if (aborted) {
          const targetId = trackedAssistantId;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === targetId && m.status === 'streaming'
                ? { ...m, status: 'cancelled' }
                : m,
            ),
          );
        } else if (conversationIdRef.current === targetConvId) {
          const msg = humanizeApiError(err);
          setStreamPhase({ kind: 'error', message: msg });
          const targetId = trackedAssistantId;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === targetId && m.status === 'streaming'
                ? { ...m, status: 'failed' }
                : m,
            ),
          );
        }
      } finally {
        coalescer.cancel();
        if (activeStreamAbortRef.current === controller) {
          activeStreamAbortRef.current = null;
        }
        if (conversationIdRef.current === targetConvId) {
          setStreamPhase((prev) =>
            prev.kind === 'streaming' ? { kind: 'idle' } : prev,
          );
        }
      }
    },
    [
      activeSkill,
      citedDocs,
      citedResources,
      conversation,
      effortSync.effectiveEffort,
      effortSync.visible,
      pinToBottom,
      refreshApprovals,
      refreshConversations,
      replyTo,
      selectedModel,
      selectedProviderId,
      user?.display_name,
      user?.id,
    ],
  );

  const handleQueueDraft = useCallback(() => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setQueuedMessages((prev) => enqueueComposerMessage(prev, trimmed));
    setDraft('');
    setPopover({ kind: 'none' });
  }, [draft]);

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
      if (idx >= 0) {
        setMessages((prev) => prev.slice(0, idx));
      }
      await sendMessageText(trimmed, false, undefined, {
        kind: 'edit',
        messageId,
      });
    },
    [conversation, isStreaming, messages, sendMessageText],
  );

  const regenerateAssistantMessage = useCallback(
    async (assistantMessageId: MessageId) => {
      if (!conversation || isStreaming) return;
      const idx = messages.findIndex((m) => m.id === assistantMessageId);
      if (idx < 0) return;
      setMessages((prev) => prev.slice(0, idx));
      await sendMessageText('', false, undefined, {
        kind: 'regenerate',
        messageId: assistantMessageId,
      });
    },
    [conversation, isStreaming, messages, sendMessageText],
  );

  const clearLocalView = useCallback(() => {
    if (activeStreamAbortRef.current) {
      activeStreamAbortRef.current.abort();
      activeStreamAbortRef.current = null;
    }
    setStreamPhase({ kind: 'idle' });
    setMessages([]);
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

  // Auto-drain next queued message when active stream completes cleanly.
  useEffect(() => {
    if (streamPhase.kind !== 'idle' || manualStopRef.current) return;
    if (queuedMessages.length === 0) return;
    const { next, remaining } = dequeueComposerMessage(queuedMessages);
    if (!next) return;
    setQueuedMessages(remaining);
    void sendMessageText(next.text, false);
  }, [queuedMessages, sendMessageText, streamPhase.kind]);

  const slashOptions = useMemo<SlashCommandOption[]>(() => {
    const items: SlashCommandOption[] = [
      {
        id: 'builtin-summarize',
        display: '/summarize',
        insertText: '请帮我总结当前对话的核心结论、关键决策与后续待办事项。',
        description: '提炼当前对话摘要、决策与行动清单',
        badge: '命令',
        riskLevel: 'read_only',
        isBuiltin: true,
      },
      {
        id: 'builtin-compact',
        display: '/compact',
        insertText: '',
        description: '压缩长对话上下文，生成可展开回看的摘要分割线',
        badge: '上下文',
        riskLevel: 'read_only',
        isBuiltin: true,
        localAction: 'compact',
      },
      {
        id: 'builtin-new',
        display: '/new',
        insertText: '',
        description: '在当前空间新建一段空白对话',
        badge: '会话',
        riskLevel: 'read_only',
        isBuiltin: true,
        localAction: 'new',
      },
      {
        id: 'builtin-clear',
        display: '/clear',
        insertText: '',
        description: '清空当前视图消息与草稿上下文',
        badge: '会话',
        riskLevel: 'read_only',
        isBuiltin: true,
        localAction: 'clear',
      },
      {
        id: 'builtin-search',
        display: '/search',
        insertText: '',
        description: '打开会话侧边栏并按关键词全文检索历史对话',
        badge: '检索',
        riskLevel: 'read_only',
        isBuiltin: true,
        localAction: 'search',
      },
    ];
    for (const skill of spaceSkills) {
      items.push({
        id: `skill-${skill.id}`,
        display: `/${skill.slug} · ${skill.name}`,
        insertText: '',
        description: skill.description || '空间技能胶囊',
        badge: '技能',
        riskLevel: 'read_only',
        skill,
      });
    }
    items.push({
      id: 'builtin-approve',
      display: '/approve <说明>',
      insertText: '/approve ',
      description: '触发人工审批流，在对话中生成待确认审批卡片',
      badge: '需审批',
      riskLevel: 'write_requires_approval',
      isBuiltin: true,
    });
    for (const tool of availableTools) {
      const argsTemplate = buildToolArgsTemplate(tool.parameters_schema);
      items.push({
        id: `tool-${tool.name}`,
        display: `/tool ${tool.name}`,
        insertText: `/tool ${tool.name} ${argsTemplate}`,
        description: tool.description,
        badge: tool.risk_level === 'read_only' ? '只读' : '需审批',
        riskLevel: tool.risk_level,
      });
    }
    return items;
  }, [availableTools, spaceSkills]);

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

  const spaceResources = useMemo<MentionResourceItem[]>(() => {
    const items: MentionResourceItem[] = [];
    const fileExtRe = /\.(pdf|docx?|xlsx?|pptx?|csv|png|jpe?g|webp|zip|tsx?|jsx?|go|py|json|ya?ml)$/i;
    for (const doc of spaceDocs) {
      const isFile = fileExtRe.test(doc.title.trim());
      items.push({
        id: doc.id,
        kind: isFile ? 'file' : 'page',
        title: doc.title,
        subtitle: doc.excerpt || (isFile ? '空间文件' : '知识库页面'),
        spaceId: doc.space_id,
        uri: `fdb://${doc.space_id}/kb/doc/${doc.id}`,
        doc,
      });
    }
    for (const table of spaceTables) {
      items.push({
        id: table.id,
        kind: 'table',
        title: table.name,
        subtitle: table.description || '多维数据表',
        spaceId: table.space_id,
        uri: `fdb://${table.space_id}/table/${table.id}`,
        table,
      });
    }
    return items;
  }, [spaceDocs, spaceTables]);

  const filteredMentionResources = useMemo(() => {
    const citedSet = new Set(citedResources.map((r) => `${r.kind}:${r.id}`));
    const q = mentionQuery.trim().toLowerCase();
    return spaceResources.filter((item) => {
      if (citedSet.has(`${item.kind}:${item.id}`)) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.subtitle.toLowerCase().includes(q) ||
        item.kind.includes(q)
      );
    });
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
      handleSelectMentionResource({
        id: doc.id,
        kind: 'page',
        title: doc.title,
        subtitle: doc.excerpt || '知识库页面',
        spaceId: doc.space_id,
        uri: `fdb://${doc.space_id}/kb/doc/${doc.id}`,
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
        if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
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
        if (e.key === 'Enter' && !e.shiftKey) {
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
        if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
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

      if (e.key === 'Enter' && !e.shiftKey) {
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
    streamContainerRef,
    textareaRef,
    messages,
    loadingMessages: historyPhase.kind === 'loading',
    loadError: historyPhase.kind === 'error' ? historyPhase.message : null,
    loadHistory,
    draft,
    replyTo,
    setReplyTo,
    handleQuoteMessage,
    isStreaming,
    streamError: streamPhase.kind === 'error' ? streamPhase.message : null,
    clearStreamError,
    spaceDocs,
    spaceResources,
    citedDocs,
    citedResources,
    removeCitedDoc,
    removeCitedResource,
    spaceSkills,
    activeSkill,
    setActiveSkill,
    slashOpen,
    skillPickerOpen,
    mentionOpen,
    filteredSlashOptions,
    clampedSlashIdx,
    clampedSkillIdx,
    filteredMentionDocs,
    filteredMentionResources,
    clampedMentionIdx,
    closePopover,
    setPopoverActiveIdx,
    toggleSlashPopover,
    toggleSkillPicker,
    toggleMentionPicker,
    handleSelectSkill,
    handleSelectSlashOption,
    handleSelectMentionDoc,
    handleSelectMentionResource,
    handleComposerChange,
    handleComposerCompositionStart,
    handleComposerCompositionEnd,
    handleComposerKeyDown,
    streamedToolTraces,
    streamedThinking,
    messageById,
    approvalById,
    unattachedApprovals,
    decidingId,
    decideErrors,
    handleDecideInline,
    handleStopStream,
    handleSend,
    editAndResendMessage,
    regenerateAssistantMessage,
    clearLocalView,
    queuedMessages,
    handleQueueDraft,
    handleRemoveQueued,
    handleClearQueued,
    showScrollBottom,
    scrollToBottom,
    handleStreamScroll,
    gatewayModels,
    recentModelKeys,
    modelOptions,
    currentModelSelectValue,
    handleModelSelectChange,
    reasoningEffort: effortSync.effectiveEffort,
    supportedEffortLevels: effortSync.supportedLevels,
    setReasoningEffort,
    usedTokens,
    contextWindow,
  };
}
