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
} from '../chat-local-harness';
import {
  appendDedupServerCompaction,
  applyLocalRunEventToTurns,
  buildLocalCompactionEntry,
  buildLocalRunPromptPayload,
  buildServerCompactionEntries,
  DEFAULT_TITLES,
  deriveAutoTitle,
  VALID_NAV_SECTIONS,
  type LocalRunContextExtras,
} from './chatSessionHelpers';
import {
  parseFdbResourceUri,
  type CompactionDividerEntry,
  type DiffDecisionStatus,
  type SplitPaneArtifact,
  type StarterPrompt,
} from './types';

export { applyLocalRunEventToTurns, deriveAutoTitle };

const pendingStarterPrompts = new Map<ConversationId, string>();

export interface UseChatSessionControllerOptions {
  readonly conversation: ConversationSummary | null;
  readonly draft: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly handleComposerChange: (e: ChangeEvent<HTMLTextAreaElement>) => void;
  readonly scrollToBottom: (behavior?: ScrollBehavior) => void;
  readonly scrollToBottomIfPinned: (behavior?: ScrollBehavior) => void;
  readonly onCreateConversation?: () => void;
  readonly onSelectConversation?: (id: ConversationId) => void;
  readonly onJumpToApprovals?: (approvalId?: ApprovalId) => void;
  readonly onOpenDocument?: (documentId: DocumentId) => void;
  readonly onOpenTable?: (tableId: TableId) => void;
  readonly onNavigateSection?: (section: NavSection) => void;
  readonly onNavigateFdbUri?: (sourceUri: string) => void;
}

export function useChatSessionController({
  conversation,
  draft,
  textareaRef,
  handleComposerChange,
  scrollToBottom,
  scrollToBottomIfPinned,
  onCreateConversation,
  onSelectConversation,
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
  const [activeLocalRunByConv, setActiveLocalRunByConv] = useState<
    Record<ConversationId, string>
  >({});
  const [localRunError, setLocalRunError] = useState<string | null>(null);
  const engineTouchedRef = useRef(false);
  const activeLocalRunByConvRef = useRef<Record<ConversationId, string>>({});
  const activeConvIdRef = useRef<ConversationId | null>(conversation?.id ?? null);

  // Right split-pane preview & DiffPatch decisions
  const [splitPaneArtifact, setSplitPaneArtifact] = useState<SplitPaneArtifact | null>(null);
  const [diffDecisions, setDiffDecisions] = useState<Record<string, DiffDecisionStatus>>({});
  const diffAuditByIdRef = useRef<Map<string, { approvalId?: ApprovalId; pending: boolean }>>(
    new Map(),
  );

  // Context compaction dividers per conversation
  const [compactionsByConv, setCompactionsByConv] = useState<
    Record<ConversationId, readonly CompactionDividerEntry[]>
  >({});

  // Quick session search sidebar state
  const [sidebarMode, setSidebarMode] = useState<'closed' | 'open'>('closed');

  const activeLocalRunId = conversation
    ? (activeLocalRunByConv[conversation.id] ?? null)
    : null;

  useEffect(() => {
    activeLocalRunByConvRef.current = activeLocalRunByConv;
  }, [activeLocalRunByConv]);

  useEffect(() => {
    activeConvIdRef.current = conversation?.id ?? null;
  }, [conversation?.id]);

  useEffect(() => {
    setSplitPaneArtifact(null);
    if (!conversation?.id) return;
    const convId = conversation.id;
    const controller = new AbortController();
    listConversationCompactions(convId, controller.signal)
      .then((records) => {
        if (controller.signal.aborted || records.length === 0) return;
        const serverEntries = buildServerCompactionEntries(convId, records);
        setCompactionsByConv((prev) => {
          const localOnly = (prev[convId] ?? []).filter((e) => e.source === 'local');
          return { ...prev, [convId]: [...serverEntries, ...localOnly] };
        });
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          console.warn('[useChatSessionController] Failed to load compaction history:', err);
        }
      });
    return () => controller.abort();
  }, [conversation?.id]);

  const appendServerCompaction = useCallback(
    (rec: CompactionRecord) => {
      if (!conversation?.id) return;
      const convId = conversation.id;
      setCompactionsByConv((prev) => {
        const nextList = appendDedupServerCompaction(prev[convId] ?? [], convId, rec);
        return nextList === prev[convId] ? prev : { ...prev, [convId]: nextList };
      });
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
    } catch (err) {
      console.warn('[useChatSessionController] Failed to load local harnesses:', err);
    }
  }, [desktop]);

  const refreshFolders = useCallback(async () => {
    if (!desktop) return;
    try {
      const folders = await listTrustedFolders();
      setTrustedFolders(folders);
      setSelectedCwd((prev) => prev || folders[0]?.path || '');
    } catch (err) {
      console.warn('[useChatSessionController] Failed to load trusted folders:', err);
    }
  }, [desktop]);

  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    void getVoiceDictationStatus()
      .then((res) => {
        if (!cancelled) setVoiceStatus(res);
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn('[useChatSessionController] Failed to query voice dictation status:', err);
        }
      });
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
    const entries = Object.entries(activeLocalRunByConv);
    if (entries.length === 0) return;
    let changed = false;
    const next = { ...activeLocalRunByConv };
    for (const [convId, runId] of entries) {
      const activeTurn = localTurns.find((turn) => turn.runId === runId);
      if (activeTurn && activeTurn.status !== 'streaming') {
        delete next[convId];
        changed = true;
      }
    }
    if (changed) {
      setActiveLocalRunByConv(next);
    }
  }, [activeLocalRunByConv, localTurns]);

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
      const currentConvId = activeConvIdRef.current;
      const fallbackRunId =
        (currentConvId ? activeLocalRunByConvRef.current[currentConvId] : null) ??
        Object.values(activeLocalRunByConvRef.current)[0] ??
        null;
      const targetRunId = notice.runId ?? fallbackRunId;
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
      requestAnimationFrame(() => scrollToBottomIfPinned('auto'));
    }
  }, [conversationLocalTurns, scrollToBottomIfPinned]);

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
        onSelectConversation?.(created.id);
      } catch (err) {
        console.warn('[useChatSessionController] Failed to create starter conversation:', err);
        onCreateConversation?.();
      } finally {
        setStartingStarterId(null);
      }
    },
    [
      activeSpaceId,
      onCreateConversation,
      onSelectConversation,
      refreshConversations,
      spaces,
      startingStarterId,
    ],
  );

  const maybeAutoTitleConversation = useCallback(
    (rawPrompt: string) => {
      if (!conversation) return;
      const currentTitle = (conversation.title || '').trim();
      if (!DEFAULT_TITLES.has(currentTitle)) return;
      void autoTitleConversation(conversation.id, { force: false })
        .then(() => refreshConversations())
        .catch((err) => {
          console.warn('[useChatSessionController] Auto-title failed, falling back to local title:', err);
          const nextTitle = deriveAutoTitle(rawPrompt);
          if (!nextTitle) return;
          void updateConversation(conversation.id, { title: nextTitle })
            .then(() => refreshConversations())
            .catch((updateErr) => {
              console.warn('[useChatSessionController] Failed to apply fallback conversation title:', updateErr);
            });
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
      void navigator.clipboard?.writeText(parsed.raw).catch((err) => {
        console.warn('[useChatSessionController] Failed to copy fdb URI:', err);
      });
    },
    [conversation?.space_id, onNavigateFdbUri],
  );

  const handleOpenCitation = useCallback((citation: DocumentCitation) => {
    setSplitPaneArtifact({
      kind: 'document',
      title: citation.title,
      uri: `fdb://${citation.space_id}/page/${citation.document_id}`,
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
      setDiffDecisions((prev) => (prev[diffId] === decision ? prev : { ...prev, [diffId]: decision }));
      if (!conversation?.space_id) return;
      const auditKey = `${conversation.id}:${diffId}`;
      const existingAudit = diffAuditByIdRef.current.get(auditKey);
      // Reuse existing audit record state and never create duplicate approvals when toggling.
      if (existingAudit && (existingAudit.pending || existingAudit.approvalId)) {
        return;
      }
      const activeDiff =
        splitPaneArtifact?.kind === 'diff' && splitPaneArtifact.id === diffId
          ? splitPaneArtifact
          : null;
      diffAuditByIdRef.current.set(auditKey, { pending: true });
      const actionLabel = decision === 'accepted' ? '接受' : '拒绝';
      void createApproval({
        space_id: conversation.space_id,
        conversation_id: conversation.id,
        action_kind: 'chat.diff_patch',
        title: activeDiff ? `代码变更审计记录：${activeDiff.path}` : `代码变更审计记录：${diffId}`,
        summary: `审计记录：用户在分屏预览中标记${actionLabel}代码变更`,
        payload_json: {
          diff_id: diffId,
          path: activeDiff?.path ?? null,
          worktree_id: activeDiff?.worktreeId ?? null,
          decision,
          audit_only: true,
        },
        risk_level: 'medium',
      })
        .then((approval) => {
          diffAuditByIdRef.current.set(auditKey, { approvalId: approval.id, pending: false });
          return decideApproval(approval.id, {
            decision: decision === 'accepted' ? 'approve' : 'reject',
            note: `审计记录：分屏代码变更标记为${actionLabel}`,
          });
        })
        .catch((err) => {
          diffAuditByIdRef.current.delete(auditKey);
          console.warn('[useChatSessionController] Failed to persist diff audit approval:', err);
        });
    },
    [conversation?.id, conversation?.space_id, splitPaneArtifact],
  );

  const triggerLocalCompaction = useCallback(
    (messages: readonly MessageView[]) => {
      if (!conversation) return;
      const entry = buildLocalCompactionEntry(messages);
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
    } catch (err) {
      console.warn('[useChatSessionController] Failed to grant folder trust:', err);
    }
  }, [refreshFolders]);

  const handleSendLocalRun = useCallback(async (extras?: LocalRunContextExtras) => {
    if (!conversation || activeLocalRunId) return;
    const payload = buildLocalRunPromptPayload(draft, extras);
    if (!payload) return;

    const runId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const engineLabel = activeHarness?.label ?? selectedEngine;
    const targetCwd = selectedCwd.trim() || undefined;

    const newTurn: LocalRunTurn = {
      runId,
      conversationId: conversation.id,
      engineId: selectedEngine,
      engineLabel,
      cwd: targetCwd,
      prompt: payload.displayPrompt,
      createdAt: new Date().toISOString(),
      status: 'streaming',
      content: '',
      thinking: '',
      toolSteps: [],
      diffPatches: [],
      permissions: [],
    };

    const convId = conversation.id;
    setLocalRunError(null);
    setActiveLocalRunByConv((prev) => ({ ...prev, [convId]: runId }));
    setLocalTurns((prev) => [...prev, newTurn]);
    maybeAutoTitleConversation(payload.displayPrompt);
    extras?.onClearContext?.();
    handleComposerChange({
      target: { value: '', selectionStart: 0 },
    } as ChangeEvent<HTMLTextAreaElement>);
    requestAnimationFrame(() => scrollToBottom('smooth'));

    try {
      const started = await startLocalHarnessRun({
        runId,
        conversationId: convId,
        engine: selectedEngine,
        prompt: payload.runPrompt,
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
      setActiveLocalRunByConv((prev) => {
        if (prev[convId] !== runId) return prev;
        const next = { ...prev };
        delete next[convId];
        return next;
      });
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
    const convId = conversation?.id;
    const runId = activeLocalRunId;
    if (!convId || !runId) return;
    setActiveLocalRunByConv((prev) => {
      if (prev[convId] !== runId) return prev;
      const next = { ...prev };
      delete next[convId];
      return next;
    });
    setLocalTurns((prev) =>
      prev.map((turn) =>
        turn.runId === runId && turn.status === 'streaming'
          ? { ...turn, status: 'cancelled' }
          : turn,
      ),
    );
    await cancelLocalHarnessRun(runId, 'user_cancelled');
  }, [activeLocalRunId, conversation?.id]);

  const handleRespondLocalPermission = useCallback(
    async (
      runId: string,
      permission: LocalRunPermissionItem,
      decision: 'allow_once' | 'deny',
    ) => {
    const updatePermission = (
      patch: Partial<LocalRunPermissionItem>,
    ) => {
      setLocalTurns((prev) =>
        prev.map((turn) =>
          turn.runId === runId
            ? {
                ...turn,
                permissions: turn.permissions.map((p) =>
                  p.requestId === permission.requestId ? { ...p, ...patch } : p,
                ),
              }
            : turn,
        ),
      );
    };
    updatePermission({ status: 'submitting', error: undefined });
    try {
      await respondLocalHarnessPermission({
        runId,
        requestId: permission.requestId,
        decision,
        nonce: permission.nonce,
      });
      updatePermission({ status: decision === 'deny' ? 'denied' : 'allowed' });
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : '提交确认失败';
      updatePermission({ status: 'pending', error: msg });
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
