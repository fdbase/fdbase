import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type RefObject,
} from 'react';
import {
  getVoiceDictationStatus,
  grantFolderTrust,
  isDesktopRuntime,
  listTrustedFolders,
  subscribeEdgeEvents,
  type TrustedFolderEntry,
  type VoiceDictationStatus,
} from '../../api/desktopBridge';
import {
  autoTitleConversation,
  createApproval,
  createConversation,
  decideApproval,
  listConversationCompactions,
  updateConversation,
} from '../../api/endpoints';
import type {
  ApprovalId,
  CompactionRecord,
  ConversationId,
  ConversationSummary,
  DocumentCitation,
  DocumentId,
  MessageView,
  SpaceId,
  TableId,
} from '../../api/types';
import type {
  DeclarativeCardAction,
  DeclarativeCardSpec,
} from '../../plugins/types';
import type { NavSection } from '../../shell/NavRail';
import { useAppActions, useAppWorkspace } from '../../state/app-store';
import {
  applyLocalRunEventToTurn,
  cancelLocalHarnessRun,
  extractFallbackNotice,
  loadEnabledLocalHarnesses,
  pickLocalDirectory,
  respondLocalHarnessPermission,
  startLocalHarnessRun,
  subscribeLocalHarnessPrefsChanged,
  subscribeLocalHarnessRunEvents,
  type EnabledLocalHarness,
  type LocalRunPermissionItem,
  type LocalRunTurn,
  type RawLocalRunEvent,
} from '../chat-local-harness';
import {
  parseFdbResourceUri,
  type CompactionDividerEntry,
  type DiffDecisionStatus,
  type SplitPaneArtifact,
  type StarterPrompt,
} from './types';

const pendingStarterPrompts = new Map<ConversationId, string>();

const VALID_NAV_SECTIONS: ReadonlySet<NavSection> = new Set([
  'chat',
  'approvals',
  'bots',
  'kb',
  'tables',
  'calendar',
  'meetings',
  'workflows',
  'extensions',
  'settings',
]);

const DEFAULT_TITLES = new Set(['', '新对话', '未命名对话', 'New Conversation']);

export function deriveAutoTitle(rawText: string): string {
  const cleaned = rawText
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 26 ? `${cleaned.slice(0, 26)}…` : cleaned;
}

export interface UseChatSessionControllerOptions {
  readonly conversation: ConversationSummary | null;
  readonly draft: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly handleComposerChange: (e: ChangeEvent<HTMLTextAreaElement>) => void;
  readonly scrollToBottom: (behavior?: ScrollBehavior) => void;
  readonly onCreateConversation?: () => void;
  readonly onJumpToApprovals?: (approvalId?: ApprovalId) => void;
  readonly onOpenDocument?: (documentId: DocumentId) => void;
  readonly onOpenTable?: (tableId: TableId) => void;
  readonly onNavigateSection?: (section: NavSection) => void;
  readonly onNavigateFdbUri?: (sourceUri: string) => void;
}

/**
 * Pure state transition for applying a local harness run event to `localTurns`
 * without triggering side effects or nested `setState` calls inside updaters.
 */
export function applyLocalRunEventToTurns(
  prev: readonly LocalRunTurn[],
  runId: string,
  ev: RawLocalRunEvent,
): LocalRunTurn[] {
  let matched = false;
  const next = prev.map((turn) => {
    if (turn.runId !== runId) return turn;
    matched = true;
    return applyLocalRunEventToTurn(turn, ev);
  });
  return matched ? next : (prev as LocalRunTurn[]);
}

export function useChatSessionController({
  conversation,
  draft,
  textareaRef,
  handleComposerChange,
  scrollToBottom,
  onCreateConversation,
  onJumpToApprovals,
  onOpenDocument,
  onNavigateSection,
  onNavigateFdbUri,
}: UseChatSessionControllerOptions) {
  const { activeSpaceId, spaces } = useAppWorkspace();
  const { refreshConversations } = useAppActions();
  const desktop = isDesktopRuntime();

  const [startingStarterId, setStartingStarterId] = useState<string | null>(null);
  const [composerMenu, setComposerMenu] = useState<'none' | 'attach' | 'cwd'>('none');
  const [voiceStatus, setVoiceStatus] = useState<VoiceDictationStatus | null>(null);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);

  // Local Harness plugin state
  const [localHarnesses, setLocalHarnesses] = useState<readonly EnabledLocalHarness[]>([]);
  const [selectedEngine, setSelectedEngine] = useState<string>('builtin');
  const [trustedFolders, setTrustedFolders] = useState<readonly TrustedFolderEntry[]>([]);
  const [selectedCwd, setSelectedCwd] = useState<string>('');
  const [localTurns, setLocalTurns] = useState<readonly LocalRunTurn[]>([]);
  const [activeLocalRunId, setActiveLocalRunId] = useState<string | null>(null);
  const [localRunError, setLocalRunError] = useState<string | null>(null);
  const engineTouchedRef = useRef(false);
  const activeLocalRunIdRef = useRef<string | null>(null);

  // Right split-pane preview & DiffPatch decisions
  const [splitPaneArtifact, setSplitPaneArtifact] = useState<SplitPaneArtifact | null>(null);
  const [diffDecisions, setDiffDecisions] = useState<Record<string, DiffDecisionStatus>>({});

  // Context compaction dividers per conversation
  const [compactionsByConv, setCompactionsByConv] = useState<
    Record<ConversationId, readonly CompactionDividerEntry[]>
  >({});

  // Quick session search sidebar state
  const [sidebarMode, setSidebarMode] = useState<'closed' | 'open'>('closed');

  useEffect(() => {
    activeLocalRunIdRef.current = activeLocalRunId;
  }, [activeLocalRunId]);

  useEffect(() => {
    setSplitPaneArtifact(null);
    if (!conversation?.id) return;
    const convId = conversation.id;
    const controller = new AbortController();
    listConversationCompactions(convId, controller.signal)
      .then((records) => {
        if (controller.signal.aborted || records.length === 0) return;
        const serverEntries: CompactionDividerEntry[] = records.map((rec, idx) => ({
          id: `server-compact-${convId}-${rec.created_at}-${idx}`,
          afterMessageId: rec.anchor_message_id ?? null,
          createdAt: rec.created_at,
          compactedCount: rec.compacted_count,
          summary: rec.summary,
          source: 'server',
        }));
        setCompactionsByConv((prev) => {
          const localOnly = (prev[convId] ?? []).filter((e) => e.source === 'local');
          return { ...prev, [convId]: [...serverEntries, ...localOnly] };
        });
      })
      .catch(() => {
        // Non-blocking when compaction history is unavailable.
      });
    return () => controller.abort();
  }, [conversation?.id]);

  const appendServerCompaction = useCallback(
    (rec: CompactionRecord) => {
      if (!conversation?.id) return;
      const convId = conversation.id;
      const entry: CompactionDividerEntry = {
        id: `server-compact-${convId}-${rec.created_at}-${Date.now()}`,
        afterMessageId: rec.anchor_message_id ?? null,
        createdAt: rec.created_at,
        compactedCount: rec.compacted_count,
        summary: rec.summary,
        source: 'server',
      };
      setCompactionsByConv((prev) => ({
        ...prev,
        [convId]: [...(prev[convId] ?? []), entry],
      }));
    },
    [conversation?.id],
  );

  const refreshLocalHarnesses = useCallback(async () => {
    if (!desktop) return;
    try {
      const { agents, defaultEngineId } = await loadEnabledLocalHarnesses();
      setLocalHarnesses(agents);
      setSelectedEngine((prev) => {
        if (prev !== 'builtin' && !agents.some((a) => a.id === prev)) {
          return defaultEngineId ?? 'builtin';
        }
        if (!engineTouchedRef.current && defaultEngineId) {
          return defaultEngineId;
        }
        return prev;
      });
    } catch {
      // Non-blocking fallback to built-in assistant.
    }
  }, [desktop]);

  const refreshFolders = useCallback(async () => {
    if (!desktop) return;
    try {
      const folders = await listTrustedFolders();
      setTrustedFolders(folders);
      setSelectedCwd((prev) => prev || folders[0]?.path || '');
    } catch {
      // Non-blocking.
    }
  }, [desktop]);

  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    void getVoiceDictationStatus()
      .then((res) => {
        if (!cancelled) setVoiceStatus(res);
      })
      .catch(() => {});
    void refreshLocalHarnesses();
    void refreshFolders();
    const unsubPrefs = subscribeLocalHarnessPrefsChanged(() => {
      void refreshLocalHarnesses();
    });
    return () => {
      cancelled = true;
      unsubPrefs();
    };
  }, [desktop, refreshFolders, refreshLocalHarnesses]);

  useEffect(() => {
    if (!activeLocalRunId) return;
    const activeTurn = localTurns.find((turn) => turn.runId === activeLocalRunId);
    if (activeTurn && activeTurn.status !== 'streaming') {
      setActiveLocalRunId(null);
    }
  }, [activeLocalRunId, localTurns]);

  useEffect(() => {
    if (!desktop) return;
    const unsubRun = subscribeLocalHarnessRunEvents((ev) => {
      const runId = typeof ev.runId === 'string' ? ev.runId : '';
      if (!runId) return;
      setLocalTurns((prev) => applyLocalRunEventToTurns(prev, runId, ev));
    });

    const unsubEdge = subscribeEdgeEvents((ev) => {
      const notice = extractFallbackNotice(ev);
      if (!notice) return;
      const targetRunId = notice.runId ?? activeLocalRunIdRef.current;
      if (!targetRunId) return;
      setLocalTurns((prev) =>
        prev.map((turn) =>
          turn.runId === targetRunId ? { ...turn, fallbackNotice: notice.message } : turn,
        ),
      );
    });

    return () => {
      unsubRun();
      unsubEdge();
    };
  }, [desktop]);

  const isLocalEngineSelected = desktop && selectedEngine !== 'builtin';
  const activeHarness = useMemo(
    () => localHarnesses.find((h) => h.id === selectedEngine) ?? null,
    [localHarnesses, selectedEngine],
  );
  const conversationLocalTurns = useMemo(
    () => (conversation ? localTurns.filter((t) => t.conversationId === conversation.id) : []),
    [conversation, localTurns],
  );

  useEffect(() => {
    if (conversationLocalTurns.length > 0) {
      requestAnimationFrame(() => scrollToBottom('auto'));
    }
  }, [conversationLocalTurns, scrollToBottom]);

  const fillComposerDraft = useCallback(
    (text: string) => {
      handleComposerChange({
        target: { value: text, selectionStart: text.length },
      } as ChangeEvent<HTMLTextAreaElement>);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(text.length, text.length);
      });
    },
    [handleComposerChange, textareaRef],
  );

  useEffect(() => {
    if (!conversation) return;
    const queued = pendingStarterPrompts.get(conversation.id);
    if (!queued) return;
    pendingStarterPrompts.delete(conversation.id);
    fillComposerDraft(queued);
  }, [conversation, fillComposerDraft]);

  const handleLaunchStarter = useCallback(
    async (starter: StarterPrompt) => {
      if (startingStarterId) return;
      const targetSpaceId: SpaceId | null = activeSpaceId ?? spaces[0]?.id ?? null;
      if (!targetSpaceId) {
        onCreateConversation?.();
        return;
      }
      setStartingStarterId(starter.id);
      try {
        const created = await createConversation({
          space_id: targetSpaceId,
          title: starter.title,
        });
        pendingStarterPrompts.set(created.id, starter.prompt);
        await refreshConversations();
      } catch {
        onCreateConversation?.();
      } finally {
        setStartingStarterId(null);
      }
    },
    [activeSpaceId, onCreateConversation, refreshConversations, spaces, startingStarterId],
  );

  const maybeAutoTitleConversation = useCallback(
    (rawPrompt: string) => {
      if (!conversation) return;
      const currentTitle = (conversation.title || '').trim();
      if (!DEFAULT_TITLES.has(currentTitle)) return;
      void autoTitleConversation(conversation.id, { force: false })
        .then(() => refreshConversations())
        .catch(() => {
          const nextTitle = deriveAutoTitle(rawPrompt);
          if (!nextTitle) return;
          void updateConversation(conversation.id, { title: nextTitle })
            .then(() => refreshConversations())
            .catch(() => {});
        });
    },
    [conversation, refreshConversations],
  );

  const handleOpenFdbUri = useCallback(
    (uri: string, label?: string) => {
      const parsed = parseFdbResourceUri(uri);
      if (!parsed) return;
      if (parsed.kind === 'table') {
        setSplitPaneArtifact({
          kind: 'table',
          title: label || parsed.resourceId,
          uri: parsed.raw,
          spaceId: conversation?.space_id,
          tableId: parsed.resourceId as TableId,
        });
        return;
      }
      if (parsed.kind === 'document') {
        setSplitPaneArtifact({
          kind: 'document',
          title: label || parsed.resourceId,
          uri: parsed.raw,
          spaceId: conversation?.space_id,
          documentId: parsed.resourceId as DocumentId,
        });
        return;
      }
      if (onNavigateFdbUri) {
        onNavigateFdbUri(parsed.raw);
        return;
      }
      void navigator.clipboard?.writeText(parsed.raw).catch(() => {});
    },
    [conversation?.space_id, onNavigateFdbUri],
  );

  const handleOpenCitation = useCallback((citation: DocumentCitation) => {
    setSplitPaneArtifact({
      kind: 'document',
      title: citation.title,
      uri: `fdb://${citation.space_id}/kb/doc/${citation.document_id}`,
      spaceId: citation.space_id,
      documentId: citation.document_id,
      fallbackContent: citation.excerpt,
      highlightExcerpt: citation.excerpt,
    });
  }, []);

  const handleArtifactAction = useCallback(
    (action: DeclarativeCardAction, spec: DeclarativeCardSpec) => {
      if (action.intent === 'hitl_write' || action.id.startsWith('hitl:')) {
        onJumpToApprovals?.();
        return;
      }
      const payloadUri =
        typeof action.payload?.uri === 'string' ? action.payload.uri : undefined;
      const candidateUri = payloadUri ?? spec.sourceUri;
      if (candidateUri && candidateUri.startsWith('fdb://')) {
        handleOpenFdbUri(candidateUri, spec.title || action.label);
        return;
      }
      if (action.id.startsWith('nav:')) {
        const target = action.id.slice('nav:'.length) as NavSection;
        if (target === 'approvals') {
          onJumpToApprovals?.();
        } else if (VALID_NAV_SECTIONS.has(target)) {
          onNavigateSection?.(target);
        }
        return;
      }
      if (spec.title) {
        const summaryLines = [
          spec.subtitle ? `> ${spec.subtitle}` : '',
          ...(spec.metrics ?? []).map((m) => `- **${m.label}**：${m.value}`),
        ].filter(Boolean);
        setSplitPaneArtifact({
          kind: 'document',
          title: spec.title,
          fallbackContent: summaryLines.join('\n') || spec.title,
        });
      }
    },
    [handleOpenFdbUri, onJumpToApprovals, onNavigateSection],
  );

  const handleDecideDiff = useCallback(
    (diffId: string, decision: 'accepted' | 'rejected') => {
      setDiffDecisions((prev) => ({ ...prev, [diffId]: decision }));
      const activeDiff =
        splitPaneArtifact?.kind === 'diff' && splitPaneArtifact.id === diffId
          ? splitPaneArtifact
          : null;
      if (!conversation?.space_id) return;
      void createApproval({
        space_id: conversation.space_id,
        conversation_id: conversation.id,
        action_kind: 'chat.diff_patch',
        title: activeDiff ? `代码变更审批：${activeDiff.path}` : `代码变更审批：${diffId}`,
        summary: decision === 'accepted' ? '用户在分屏预览中接受代码变更' : '用户在分屏预览中拒绝代码变更',
        payload_json: {
          diff_id: diffId,
          path: activeDiff?.path ?? null,
          worktree_id: activeDiff?.worktreeId ?? null,
          decision,
        },
        risk_level: 'medium',
      })
        .then((approval) =>
          decideApproval(approval.id, {
            decision: decision === 'accepted' ? 'approve' : 'reject',
            note: decision === 'accepted' ? '接受分屏代码变更' : '拒绝分屏代码变更',
          }),
        )
        .catch(() => {
          // Keep local decision visible if approval audit endpoint is unavailable.
        });
    },
    [conversation?.id, conversation?.space_id, splitPaneArtifact],
  );

  const triggerLocalCompaction = useCallback(
    (messages: readonly MessageView[]) => {
      if (!conversation) return;
      const lastMsg = messages[messages.length - 1] ?? null;
      const userCount = messages.filter((m) => m.role === 'user').length;
      const assistantCount = messages.filter((m) => m.role === 'assistant').length;
      const recentTopics = messages
        .filter((m) => m.role === 'user' && m.content.trim().length > 0)
        .slice(-3)
        .map((m) => `• ${m.content.replace(/\s+/g, ' ').slice(0, 72)}`)
        .join('\n');
      const summary =
        messages.length === 0
          ? '当前会话暂无历史消息，已创建空白压缩锚点。'
          : `已压缩此前 ${messages.length} 条对话记录（用户 ${userCount} 条 / 助手 ${assistantCount} 条）。\n近期关键议题：\n${recentTopics || '• 对话上下文已归档'}`;

      const entry: CompactionDividerEntry = {
        id: `local-compact-${Date.now()}`,
        afterMessageId: lastMsg?.id ?? null,
        createdAt: new Date().toISOString(),
        compactedCount: messages.length,
        summary,
        source: 'local',
      };

      setCompactionsByConv((prev) => ({
        ...prev,
        [conversation.id]: [...(prev[conversation.id] ?? []), entry],
      }));
    },
    [conversation],
  );

  const clearLocalTurnsForConversation = useCallback(() => {
    if (!conversation) return;
    setLocalTurns((prev) => prev.filter((t) => t.conversationId !== conversation.id));
    setCompactionsByConv((prev) => {
      const next = { ...prev };
      delete next[conversation.id];
      return next;
    });
  }, [conversation]);

  const handlePickCwd = useCallback(async () => {
    setComposerMenu('none');
    const picked = await pickLocalDirectory();
    if (!picked) return;
    setSelectedCwd(picked);
    try {
      await grantFolderTrust({ path: picked, trustLevel: 'standard' });
      await refreshFolders();
    } catch {
      // Directory remains selected locally.
    }
  }, [refreshFolders]);

  const handleSendLocalRun = useCallback(async () => {
    if (!conversation || activeLocalRunId) return;
    const trimmed = draft.trim();
    if (!trimmed) return;

    const runId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const engineLabel = activeHarness?.label ?? selectedEngine;
    const targetCwd = selectedCwd.trim() || undefined;

    const newTurn: LocalRunTurn = {
      runId,
      conversationId: conversation.id,
      engineId: selectedEngine,
      engineLabel,
      cwd: targetCwd,
      prompt: trimmed,
      createdAt: new Date().toISOString(),
      status: 'streaming',
      content: '',
      thinking: '',
      toolSteps: [],
      diffPatches: [],
      permissions: [],
    };

    setLocalRunError(null);
    setActiveLocalRunId(runId);
    setLocalTurns((prev) => [...prev, newTurn]);
    maybeAutoTitleConversation(trimmed);
    handleComposerChange({
      target: { value: '', selectionStart: 0 },
    } as ChangeEvent<HTMLTextAreaElement>);
    requestAnimationFrame(() => scrollToBottom('smooth'));

    try {
      const started = await startLocalHarnessRun({
        runId,
        conversationId: conversation.id,
        engine: selectedEngine,
        prompt: trimmed,
        cwd: targetCwd,
        allowPersonalCliOptIn: true,
      });
      if (!started) {
        throw new Error('桌面本地引擎桥接暂不可用，请确认桌面端运行正常。');
      }
    } catch (err) {
      const message =
        err instanceof Error && err.message
          ? err.message
          : '启动本机引擎失败，请检查工作目录与引擎配置。';
      setActiveLocalRunId((prev) => (prev === runId ? null : prev));
      setLocalRunError(message);
      setLocalTurns((prev) =>
        prev.map((turn) =>
          turn.runId === runId ? { ...turn, status: 'failed', errorMessage: message } : turn,
        ),
      );
    }
  }, [
    activeHarness?.label,
    activeLocalRunId,
    conversation,
    draft,
    handleComposerChange,
    maybeAutoTitleConversation,
    scrollToBottom,
    selectedCwd,
    selectedEngine,
  ]);

  const handleStopLocalRun = useCallback(async () => {
    const runId = activeLocalRunId;
    if (!runId) return;
    setActiveLocalRunId(null);
    setLocalTurns((prev) =>
      prev.map((turn) =>
        turn.runId === runId && turn.status === 'streaming'
          ? { ...turn, status: 'cancelled' }
          : turn,
      ),
    );
    await cancelLocalHarnessRun(runId, 'user_cancelled');
  }, [activeLocalRunId]);

  const handleRespondLocalPermission = useCallback(
    async (
      runId: string,
      permission: LocalRunPermissionItem,
      decision: 'allow_once' | 'deny',
    ) => {
      setLocalTurns((prev) =>
        prev.map((turn) =>
          turn.runId === runId
            ? {
                ...turn,
                permissions: turn.permissions.map((p) =>
                  p.requestId === permission.requestId
                    ? { ...p, status: 'submitting', error: undefined }
                    : p,
                ),
              }
            : turn,
        ),
      );

      try {
        await respondLocalHarnessPermission({
          runId,
          requestId: permission.requestId,
          decision,
          nonce: permission.nonce,
        });
        const finalStatus = decision === 'deny' ? 'denied' : 'allowed';
        setLocalTurns((prev) =>
          prev.map((turn) =>
            turn.runId === runId
              ? {
                  ...turn,
                  permissions: turn.permissions.map((p) =>
                    p.requestId === permission.requestId
                      ? { ...p, status: finalStatus }
                      : p,
                  ),
                }
              : turn,
          ),
        );
      } catch (err) {
        const msg = err instanceof Error && err.message ? err.message : '提交确认失败';
        setLocalTurns((prev) =>
          prev.map((turn) =>
            turn.runId === runId
              ? {
                  ...turn,
                  permissions: turn.permissions.map((p) =>
                    p.requestId === permission.requestId
                      ? { ...p, status: 'pending', error: msg }
                      : p,
                  ),
                }
              : turn,
          ),
        );
      }
    },
    [],
  );

  const handleVoiceClick = useCallback(async () => {
    if (!desktop) {
      setVoiceNotice('离线语音听写仅在桌面客户端可用');
      return;
    }
    const latest = await getVoiceDictationStatus();
    setVoiceStatus(latest);
    if (!latest?.available) {
      setVoiceNotice('本机尚未启用离线语音听写，可在系统设置中开启');
    } else if (latest.active) {
      setVoiceNotice('正在听写…');
    } else {
      setVoiceNotice('听写已就绪');
    }
  }, [desktop]);

  const engineOptions = useMemo(
    () => [
      { value: 'builtin', label: '内置助手' },
      ...localHarnesses.map((h) => ({
        value: h.id,
        label: h.isDefault ? `${h.label}（默认）` : h.label,
      })),
    ],
    [localHarnesses],
  );

  const compactionDividers = useMemo(
    () => (conversation ? (compactionsByConv[conversation.id] ?? []) : []),
    [compactionsByConv, conversation],
  );

  return {
    desktop,
    startingStarterId,
    composerMenu,
    setComposerMenu,
    voiceStatus,
    voiceNotice,
    setVoiceNotice,
    handleVoiceClick,
    localHarnesses,
    selectedEngine,
    setSelectedEngine: (val: string) => {
      engineTouchedRef.current = true;
      setSelectedEngine(val);
      setLocalRunError(null);
    },
    engineOptions,
    isLocalEngineSelected,
    activeHarness,
    trustedFolders,
    selectedCwd,
    setSelectedCwd,
    handlePickCwd,
    conversationLocalTurns,
    activeLocalRunId,
    localRunError,
    setLocalRunError,
    handleSendLocalRun,
    handleStopLocalRun,
    handleRespondLocalPermission,
    fillComposerDraft,
    handleLaunchStarter,
    maybeAutoTitleConversation,
    splitPaneArtifact,
    setSplitPaneArtifact,
    diffDecisions,
    handleDecideDiff,
    handleOpenFdbUri,
    handleOpenCitation,
    handleArtifactAction,
    compactionDividers,
    appendServerCompaction,
    triggerLocalCompaction,
    clearLocalTurnsForConversation,
    sessionSearchOpen: sidebarMode === 'open',
    openSessionSearch: () => setSidebarMode('open'),
    closeSessionSearch: () => setSidebarMode('closed'),
    onOpenDocument,
  };
}
