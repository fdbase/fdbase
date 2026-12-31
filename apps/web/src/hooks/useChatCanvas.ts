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
import { humanizeApiError, listSkills, streamChatMessage } from '../api/client';
import {
  decideApproval,
  listKbDocuments,
  listMessages,
  listProviders,
  listTools,
  stopConversationStream,
} from '../api/endpoints';
import type {
  ApprovalId,
  ApprovalSummary,
  ChatStreamEvent,
  ConversationSummary,
  DocumentCitation,
  DocumentSummary,
  MessageId,
  MessageView,
  ProviderId,
  ProviderSummary,
  SkillSummary,
  ToolDescriptor,
  ToolRiskLevel,
} from '../api/types';
import { useAppState } from '../state/app-store';
import type { ToolTraceStep } from '../views/chat/ThinkingRow';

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

export interface SlashCommandOption {
  id: string;
  display: string;
  insertText: string;
  description: string;
  badge: string;
  riskLevel: ToolRiskLevel;
  isBuiltin?: boolean;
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

export function useChatCanvas(conversation: ConversationSummary | null) {
  const { user, approvals, refreshApprovals, refreshConversations } =
    useAppState();

  const [messages, setMessages] = useState<MessageView[]>([]);
  const [historyPhase, setHistoryPhase] = useState<ChatHistoryPhase>({
    kind: 'idle',
  });

  const [draft, setDraft] = useState('');
  const [replyTo, setReplyTo] = useState<QuoteTarget | null>(null);
  const [streamPhase, setStreamPhase] = useState<ChatStreamPhase>({
    kind: 'idle',
  });

  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState<ProviderId>('');
  const [selectedModel, setSelectedModel] = useState<string>('');

  // Knowledge base @ citations, Space SKILL.md capsules & Agent tools catalog
  const [spaceDocs, setSpaceDocs] = useState<DocumentSummary[]>([]);
  const [citedDocs, setCitedDocs] = useState<DocumentSummary[]>([]);
  const [spaceSkills, setSpaceSkills] = useState<SkillSummary[]>([]);
  const [activeSkill, setActiveSkill] = useState<SkillSummary | null>(null);
  const [availableTools, setAvailableTools] = useState<ToolDescriptor[]>([]);

  const [popover, setPopover] = useState<ComposerPopoverState>({
    kind: 'none',
  });

  const [streamedToolTraces, setStreamedToolTraces] = useState<
    Record<MessageId, LiveToolTraceStep[]>
  >({});

  const [streamedApprovals, setStreamedApprovals] = useState<
    Record<ApprovalId, ApprovalSummary>
  >({});
  const [decidingId, setDecidingId] = useState<ApprovalId | null>(null);
  const [decideErrors, setDecideErrors] = useState<Record<ApprovalId, string>>(
    {},
  );

  const [scrollAnchor, setScrollAnchor] = useState<'bottom' | 'detached'>(
    'bottom',
  );

  const streamContainerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isPinnedRef = useRef(true);
  const isComposingRef = useRef(false);
  const activeStreamAbortRef = useRef<AbortController | null>(null);
  const conversationIdRef = useRef<string | null>(conversation?.id ?? null);

  useEffect(() => {
    conversationIdRef.current = conversation?.id ?? null;
  }, [conversation?.id]);

  // Load enabled LLM providers & registered agent tools once.
  useEffect(() => {
    const controller = new AbortController();
    listProviders(controller.signal)
      .then((list) => {
        setProviders(list.filter((p) => p.enabled));
      })
      .catch(() => {
        // Non-blocking: model selector simply falls back to server default.
      });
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

  // Load KB documents & enabled Space skills for the current conversation's Space.
  useEffect(() => {
    if (!conversation?.space_id) {
      setSpaceDocs([]);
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

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = streamContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    isPinnedRef.current = true;
    setScrollAnchor('bottom');
  }, []);

  const handleStreamScroll = useCallback(() => {
    const el = streamContainerRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = distanceToBottom <= 48;
    isPinnedRef.current = pinned;
    setScrollAnchor(pinned ? 'bottom' : 'detached');
  }, []);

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
    async (convId: string, signal?: AbortSignal) => {
      setHistoryPhase({ kind: 'loading' });
      try {
        const list = await listMessages(convId, { limit: 100 }, signal);
        if (signal?.aborted) return;
        setMessages(list);
        setHistoryPhase({ kind: 'idle' });
        isPinnedRef.current = true;
        setScrollAnchor('bottom');
        requestAnimationFrame(() => scrollToBottom('auto'));
      } catch (err) {
        if (signal?.aborted) return;
        setHistoryPhase({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [scrollToBottom],
  );

  useEffect(() => {
    // Abort any in-flight stream when switching conversations.
    if (activeStreamAbortRef.current) {
      activeStreamAbortRef.current.abort();
      activeStreamAbortRef.current = null;
    }

    setStreamPhase({ kind: 'idle' });
    setReplyTo(null);
    setCitedDocs([]);
    setActiveSkill(null);
    setPopover({ kind: 'none' });
    setStreamedToolTraces({});
    setStreamedApprovals({});

    if (!conversation) {
      setMessages([]);
      setHistoryPhase({ kind: 'idle' });
      return;
    }

    const controller = new AbortController();
    void loadHistory(conversation.id, controller.signal);

    return () => {
      controller.abort();
    };
  }, [conversation, loadHistory]);

  // Keep pinned to bottom when messages update during streaming.
  useEffect(() => {
    if (isPinnedRef.current) {
      requestAnimationFrame(() => scrollToBottom('auto'));
    }
  }, [messages, streamedApprovals, streamedToolTraces, scrollToBottom]);

  // Cleanup active stream on unmount.
  useEffect(() => {
    return () => {
      activeStreamAbortRef.current?.abort();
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
      setDecidingId(id);
      setDecideErrors((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      try {
        const updated = await decideApproval(id, { decision });
        setStreamedApprovals((prev) => ({ ...prev, [updated.id]: updated }));
        await Promise.all([refreshApprovals(), refreshConversations()]);
      } catch (err) {
        setDecideErrors((prev) => ({
          ...prev,
          [id]: humanizeApiError(err),
        }));
      } finally {
        setDecidingId(null);
      }
    },
    [refreshApprovals, refreshConversations],
  );

  const handleStopStream = useCallback(async () => {
    if (!conversation) return;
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

  const handleSend = useCallback(async () => {
    if (!conversation || isStreaming) return;
    const trimmed = draft.trim();
    if (!trimmed) return;

    const targetConvId = conversation.id;
    const nowIso = new Date().toISOString();
    const optimisticUserId = `local-user-${Date.now()}`;
    const optimisticAssistantId = `local-assistant-${Date.now()}`;
    const currentReply = replyTo;
    const currentCitedDocs = citedDocs;
    const currentSkill = activeSkill;
    const sentContent = currentSkill
      ? `[Active Skill: /${currentSkill.slug} - ${currentSkill.name}]\n${currentSkill.content_md}\n\n${trimmed}`
      : trimmed;
    const referencedDocIds = currentCitedDocs.map((d) => d.id);
    const optimisticCitations: DocumentCitation[] = currentCitedDocs.map(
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
      content: trimmed,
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

    setDraft('');
    setReplyTo(null);
    setCitedDocs([]);
    setActiveSkill(null);
    setPopover({ kind: 'none' });
    setStreamPhase({ kind: 'streaming' });
    isPinnedRef.current = true;
    setMessages((prev) => [...prev, optimisticUser, optimisticAssistant]);

    const controller = new AbortController();
    activeStreamAbortRef.current = controller;

    let trackedAssistantId = optimisticAssistantId;

    const handleEvent = (ev: ChatStreamEvent) => {
      if (conversationIdRef.current !== targetConvId) return;

      switch (ev.type) {
        case 'message_started': {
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
          break;
        }
        case 'delta': {
          const targetId = trackedAssistantId;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === targetId
                ? { ...m, content: m.content + ev.text, status: 'streaming' }
                : m,
            ),
          );
          break;
        }
        case 'tool_started': {
          const targetId = trackedAssistantId;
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
          const targetId = trackedAssistantId;
          trackedAssistantId = ev.message.id;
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
          }
          break;
        }
        case 'cancelled': {
          const targetId = trackedAssistantId;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === targetId ? { ...m, status: 'cancelled' } : m,
            ),
          );
          break;
        }
        case 'error': {
          const targetId = trackedAssistantId;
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
      await streamChatMessage(
        targetConvId,
        {
          content: sentContent,
          reply_to_id: currentReply?.messageId ?? null,
          provider_id: selectedProviderId || null,
          model_override: selectedModel || null,
          referenced_doc_ids:
            referencedDocIds.length > 0 ? referencedDocIds : undefined,
        },
        handleEvent,
        controller.signal,
      );
      if (conversationIdRef.current === targetConvId) {
        void refreshConversations();
      }
    } catch (err) {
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
      if (activeStreamAbortRef.current === controller) {
        activeStreamAbortRef.current = null;
      }
      if (conversationIdRef.current === targetConvId) {
        setStreamPhase((prev) =>
          prev.kind === 'streaming' ? { kind: 'idle' } : prev,
        );
      }
    }
  }, [
    activeSkill,
    citedDocs,
    conversation,
    draft,
    isStreaming,
    refreshApprovals,
    refreshConversations,
    replyTo,
    selectedModel,
    selectedProviderId,
    user?.display_name,
    user?.id,
  ]);

  const slashOptions = useMemo<SlashCommandOption[]>(() => {
    const items: SlashCommandOption[] = [];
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
    filteredMentionDocs.length === 0 || popover.kind !== 'kb_mentions'
      ? 0
      : Math.min(popover.activeIdx, filteredMentionDocs.length - 1);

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

  const handleSelectMentionDoc = useCallback(
    (doc: DocumentSummary) => {
      setCitedDocs((prev) =>
        prev.some((existing) => existing.id === doc.id) ? prev : [...prev, doc],
      );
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
          if (filteredMentionDocs.length > 0) {
            setPopover((prev) =>
              prev.kind === 'kb_mentions'
                ? {
                    ...prev,
                    activeIdx:
                      (prev.activeIdx + 1) % filteredMentionDocs.length,
                  }
                : prev,
            );
          }
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (filteredMentionDocs.length > 0) {
            setPopover((prev) =>
              prev.kind === 'kb_mentions'
                ? {
                    ...prev,
                    activeIdx:
                      (prev.activeIdx - 1 + filteredMentionDocs.length) %
                      filteredMentionDocs.length,
                  }
                : prev,
            );
          }
          return;
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          const target = filteredMentionDocs[clampedMentionIdx];
          if (target) {
            e.preventDefault();
            handleSelectMentionDoc(target);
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
      filteredMentionDocs,
      filteredSlashOptions,
      handleSelectMentionDoc,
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
  }, []);

  const clearStreamError = useCallback(() => {
    setStreamPhase((prev) =>
      prev.kind === 'error' ? { kind: 'idle' } : prev,
    );
  }, []);

  const handleModelSelectChange = useCallback((raw: string) => {
    if (!raw) {
      setSelectedProviderId('');
      setSelectedModel('');
      return;
    }
    const sep = raw.indexOf('::');
    if (sep > 0) {
      setSelectedProviderId(raw.slice(0, sep));
      setSelectedModel(raw.slice(sep + 2));
    }
  }, []);

  const handleQuoteMessage = useCallback((target: QuoteTarget) => {
    setReplyTo(target);
    textareaRef.current?.focus();
  }, []);

  // Available model options from enabled providers
  const modelOptions = useMemo<ModelSelectOption[]>(() => {
    const items: ModelSelectOption[] = [];
    for (const provider of providers) {
      const models =
        provider.models.length > 0 ? provider.models : [provider.default_model];
      for (const model of models) {
        if (!model) continue;
        items.push({
          value: `${provider.id}::${model}`,
          providerId: provider.id,
          model,
          label: `${provider.name} · ${model}`,
        });
      }
    }
    return items;
  }, [providers]);

  const currentModelSelectValue =
    selectedProviderId && selectedModel
      ? `${selectedProviderId}::${selectedModel}`
      : '';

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
    citedDocs,
    removeCitedDoc,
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
    clampedMentionIdx,
    closePopover,
    setPopoverActiveIdx,
    toggleSlashPopover,
    toggleSkillPicker,
    toggleMentionPicker,
    handleSelectSkill,
    handleSelectSlashOption,
    handleSelectMentionDoc,
    handleComposerChange,
    handleComposerCompositionStart,
    handleComposerCompositionEnd,
    handleComposerKeyDown,
    streamedToolTraces,
    messageById,
    approvalById,
    unattachedApprovals,
    decidingId,
    decideErrors,
    handleDecideInline,
    handleStopStream,
    handleSend,
    showScrollBottom: scrollAnchor === 'detached',
    scrollToBottom,
    handleStreamScroll,
    modelOptions,
    currentModelSelectValue,
    handleModelSelectChange,
  };
}
