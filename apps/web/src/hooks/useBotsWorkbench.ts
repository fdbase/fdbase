import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_HARNESS_ENGINE, cancelBotThreadRun,
  createBot, createBotTeamTask, createBotThread, extractModelOverrideFromKey,
  getBotHarnessStatus, listBotBindings, listBotTeamTasks, listBotThreadMessages,
  listBotThreads, listBots, postBotThreadMessage, updateBot, updateBotHarnessBinding,
  upsertBotBinding,
  type BotBindingRole, type BotCapabilityBinding, type BotHarnessStatus,
  type BotSummary, type BotTeamTask, type BotThreadMessage,
  type BotThreadSummary, type LocalHarnessBinding, type RunBotTriggerResponse,
} from '../api/bots';
import { humanizeApiError } from '../api/client';
import { isDesktopRuntime } from '../api/desktopBridge';
import type { ReasoningEffort } from '../api/types';
import { useAppWorkspace } from '../state/app-store';
import {
  loadEnabledLocalHarnesses, subscribeLocalHarnessPrefsChanged, type EnabledLocalHarness,
} from '../views/chat-local-harness';
import { findSelectedModel, syncEffortWithModel } from '../views/chat/modelCatalog';
import {
  deriveBotHandle, extractMentions, findDirectThreadForBot,
  formatQuotedReply, type QuotedBotMessage,
} from './botsWorkbenchHelpers';
import {
  dequeueComposerMessage, enqueueComposerMessage, removeQueuedComposerMessage,
  type QueuedComposerMessage,
} from './streamCoalescer';
import { useBotsRealtime } from './useBotsRealtime';
import { useBotTriggers } from './useBotTriggers';
import { useGatewayModels } from './useGatewayModels';

export type ActiveWorkbenchTarget =
  | { readonly kind: 'thread'; readonly threadId: string }
  | { readonly kind: 'bot'; readonly botId: string }
  | null;
export type InspectorMode = 'closed' | 'bot' | 'triggers' | 'tasks';
export type OpenInspectorTab = 'bot' | 'triggers' | 'tasks';
export type DialogMode = 'closed' | 'create-bot' | 'create-room';
export type WorkbenchPhase = 'idle' | 'loading' | 'saving' | 'sending';
export interface CreateBotPayload {
  readonly displayName: string; readonly description?: string;
  readonly handle?: string; readonly modelHint?: string; readonly systemPrompt?: string;
  readonly localHarnessBinding?: LocalHarnessBinding | null;
}
export interface CreateRoomPayload {
  readonly title: string; readonly participantBotIds: readonly string[];
}
export interface CreateTeamTaskPayload {
  readonly fromBotId: string; readonly toBotId: string;
  readonly title: string; readonly instructions?: string;
}

function appendUniqueMessages(
  prev: readonly BotThreadMessage[],
  incoming: readonly BotThreadMessage[],
): readonly BotThreadMessage[] {
  const seen = new Set(prev.map((m) => m.id));
  const fresh = incoming.filter((m) => !seen.has(m.id));
  return fresh.length > 0 ? [...prev, ...fresh] : prev;
}

export function useBotsWorkbench() {
  const { activeSpaceId, spaces } = useAppWorkspace();
  const desktop = isDesktopRuntime();
  const activeSpaceName = useMemo(
    () => spaces.find((s) => s.id === activeSpaceId)?.name ?? '当前空间',
    [activeSpaceId, spaces],
  );

  const [bots, setBots] = useState<readonly BotSummary[]>([]);
  const [threads, setThreads] = useState<readonly BotThreadSummary[]>([]);
  const [messages, setMessages] = useState<readonly BotThreadMessage[]>([]);
  const [bindings, setBindings] = useState<readonly BotCapabilityBinding[]>([]);
  const [harnessStatus, setHarnessStatus] = useState<BotHarnessStatus | null>(null);
  const [teamTasks, setTeamTasks] = useState<readonly BotTeamTask[]>([]);
  const [localHarnesses, setLocalHarnesses] = useState<readonly EnabledLocalHarness[]>([]);
  const [activeTarget, setActiveTarget] = useState<ActiveWorkbenchTarget>(null);
  const [inspectedBotId, setInspectedBotId] = useState<string | null>(null);
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>('closed');
  const [dialogMode, setDialogMode] = useState<DialogMode>('closed');
  const [quotedMessage, setQuotedMessage] = useState<QuotedBotMessage | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [phase, setPhase] = useState<WorkbenchPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [selectedModelKey, setSelectedModelKey] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');
  const [queuedMessages, setQueuedMessages] = useState<readonly QueuedComposerMessage[]>([]);
  const sendAbortRef = useRef<AbortController | null>(null);
  const activeSendThreadIdRef = useRef<string | null>(null);
  const manualStopRef = useRef(false);
  const { models: gatewayModels, recentKeys: recentModelKeys, markRecentModel } = useGatewayModels();
  const activeModelEntry = useMemo(
    () => findSelectedModel(gatewayModels, selectedModelKey),
    [gatewayModels, selectedModelKey],
  );
  const effortSync = useMemo(
    () => syncEffortWithModel(reasoningEffort, activeModelEntry),
    [reasoningEffort, activeModelEntry],
  );

  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    const sync = () => {
      void loadEnabledLocalHarnesses().then(({ agents }) => { if (!cancelled) setLocalHarnesses(agents); }).catch(() => {});
    };
    sync();
    const unsub = subscribeLocalHarnessPrefsChanged(sync);
    return () => { cancelled = true; unsub(); };
  }, [desktop]);

  const botEngineOptions = useMemo(() => [
    { value: DEFAULT_HARNESS_ENGINE, label: '内置 ZeroClaw（默认）' },
    { value: 'react', label: '轻量 ReAct' },
    ...localHarnesses
      .filter((h) => h.id !== DEFAULT_HARNESS_ENGINE && h.id !== 'react')
      .map((h) => ({ value: h.id, label: h.isDefault ? `${h.label}（本机默认）` : `${h.label}（本机）` })),
  ], [localHarnesses]);

  const runMutation = useCallback(async <T,>(nextPhase: WorkbenchPhase, fn: () => Promise<T>): Promise<T | null> => {
    setPhase(nextPhase); setError(null);
    try { return await fn(); }
    catch (err) { setError(humanizeApiError(err)); return null; }
    finally { setPhase('idle'); }
  }, []);

  useEffect(() => {
    setQuotedMessage(null);
    if (!activeSpaceId) {
      setBots([]); setThreads([]); setTeamTasks([]); setActiveTarget(null); setInspectedBotId(null);
      return;
    }
    void runMutation('loading', async () => {
      const [botList, threadList, taskList] = await Promise.all([
        listBots(activeSpaceId), listBotThreads(activeSpaceId), listBotTeamTasks(activeSpaceId).catch(() => [] as BotTeamTask[]),
      ]);
      setBots(botList); setThreads(threadList); setTeamTasks(taskList);
      setInspectedBotId((prev) => (prev && botList.some((b) => b.id === prev) ? prev : (botList[0]?.id ?? null)));
      setActiveTarget((prev) => {
        if (prev?.kind === 'thread' && threadList.some((t) => t.id === prev.threadId)) return prev;
        if (prev?.kind === 'bot' && botList.some((b) => b.id === prev.botId)) return prev;
        if (threadList[0]) return { kind: 'thread', threadId: threadList[0].id };
        if (botList[0]) return { kind: 'bot', botId: botList[0].id };
        return null;
      });
    });
  }, [activeSpaceId, runMutation]);

  const activeThreadId = activeTarget?.kind === 'thread' ? activeTarget.threadId : null;

  const silentRefreshThread = useCallback((threadId: string) => {
    if (!activeSpaceId || threadId !== activeThreadId) return;
    void listBotThreadMessages(activeSpaceId, threadId).then(setMessages).catch(() => {});
  }, [activeSpaceId, activeThreadId]);

  const silentRefreshThreads = useCallback(() => {
    if (!activeSpaceId) return;
    void listBotThreads(activeSpaceId).then(setThreads).catch(() => {});
  }, [activeSpaceId]);

  const realtime = useBotsRealtime({
    spaceId: activeSpaceId, activeThreadId,
    onRefreshThread: silentRefreshThread, onRefreshThreads: silentRefreshThreads,
  });

  const bumpThreadPreview = useCallback((threadId: string, latest: BotThreadMessage | undefined) => {
    if (!latest) return;
    setThreads((prev) => prev.map((t) =>
      t.id === threadId ? { ...t, last_message_preview: latest.content.slice(0, 80), updated_at: latest.created_at } : t,
    ));
  }, []);

  const handleTriggerPostedMessages = useCallback((res: RunBotTriggerResponse) => {
    const targetThreadId = res.run.thread_id ?? res.trigger.thread_id;
    if (!targetThreadId || res.posted_messages.length === 0) return;
    if (targetThreadId === activeThreadId) {
      setMessages((prev) => appendUniqueMessages(prev, res.posted_messages));
    } else if (activeSpaceId) {
      void listBotThreads(activeSpaceId).then((list) => {
        setThreads(list);
        if (list.some((t) => t.id === targetThreadId)) setActiveTarget({ kind: 'thread', threadId: targetThreadId });
      }).catch(() => {});
    }
    bumpThreadPreview(targetThreadId, res.posted_messages[res.posted_messages.length - 1]);
  }, [activeSpaceId, activeThreadId, bumpThreadPreview]);

  const triggersState = useBotTriggers({ spaceId: activeSpaceId, onError: setError, onPostedMessages: handleTriggerPostedMessages });

  useEffect(() => {
    setQuotedMessage(null);
    if (!activeSpaceId || !activeThreadId) { setMessages([]); return; }
    let cancelled = false;
    void listBotThreadMessages(activeSpaceId, activeThreadId)
      .then((res) => { if (!cancelled) setMessages(res); })
      .catch((err) => { if (!cancelled) setError(humanizeApiError(err)); });
    return () => { cancelled = true; };
  }, [activeSpaceId, activeThreadId]);

  useEffect(() => {
    if (!activeSpaceId || !inspectedBotId) { setBindings([]); setHarnessStatus(null); return; }
    let cancelled = false;
    void listBotBindings(activeSpaceId, inspectedBotId)
      .then((res) => { if (!cancelled) setBindings(res); })
      .catch((err) => { if (!cancelled) setError(humanizeApiError(err)); });
    void getBotHarnessStatus(activeSpaceId, inspectedBotId)
      .then((res) => { if (!cancelled) setHarnessStatus(res); })
      .catch(() => { if (!cancelled) setHarnessStatus(null); });
    return () => { cancelled = true; };
  }, [activeSpaceId, inspectedBotId]);

  const activeThread = useMemo(() => (activeThreadId ? (threads.find((t) => t.id === activeThreadId) ?? null) : null), [threads, activeThreadId]);
  const activeBot = useMemo(() => {
    if (activeTarget?.kind === 'bot') return bots.find((b) => b.id === activeTarget.botId) ?? null;
    if (activeThread && activeThread.participant_bot_ids.length === 1) return bots.find((b) => b.id === activeThread.participant_bot_ids[0]) ?? null;
    return null;
  }, [activeTarget, activeThread, bots]);
  const inspectedBot = useMemo(() => bots.find((b) => b.id === inspectedBotId) ?? bots[0] ?? null, [bots, inspectedBotId]);

  const selectThread = useCallback((threadId: string) => {
    setActiveTarget({ kind: 'thread', threadId });
    const thread = threads.find((t) => t.id === threadId);
    const firstId = thread?.participant_bot_ids[0];
    realtime.clearTargetDots({ threadId, botId: thread?.participant_bot_ids.length === 1 ? firstId : null });
    if (firstId && bots.some((b) => b.id === firstId)) setInspectedBotId(firstId);
  }, [threads, bots, realtime]);

  const selectBot = useCallback((botId: string) => {
    setInspectedBotId(botId);
    const direct = findDirectThreadForBot(threads, botId);
    realtime.clearTargetDots({ botId, threadId: direct?.id ?? null });
    setActiveTarget(direct ? { kind: 'thread', threadId: direct.id } : { kind: 'bot', botId });
  }, [threads, realtime]);

  const handleApprovalResolved = useCallback(() => {
    realtime.clearTargetDots({ threadId: activeThreadId, botId: activeBot?.id ?? null, includePendingApproval: true });
    if (activeThreadId) silentRefreshThread(activeThreadId);
  }, [activeBot?.id, activeThreadId, realtime, silentRefreshThread]);

  const handleCreateBot = useCallback(async (payload: CreateBotPayload): Promise<boolean> => {
    if (!activeSpaceId || !payload.displayName.trim()) return false;
    const created = await runMutation('saving', () => createBot(activeSpaceId, {
      display_name: payload.displayName.trim(), handle: deriveBotHandle(payload.displayName, payload.handle),
      description: payload.description?.trim() || undefined, model_hint: payload.modelHint?.trim() || undefined,
      system_prompt: payload.systemPrompt?.trim() || undefined,
      local_harness_binding: payload.localHarnessBinding ?? undefined,
    }));
    if (!created) return false;
    setBots((prev) => [...prev, created]); setInspectedBotId(created.id);
    setActiveTarget({ kind: 'bot', botId: created.id }); setDialogMode('closed');
    return true;
  }, [activeSpaceId, runMutation]);

  const handleUpdateBot = useCallback(async (botId: string, patch: { readonly enabled?: boolean; readonly model_hint?: string }) => {
    if (!activeSpaceId) return;
    const updated = await runMutation('saving', () => updateBot(activeSpaceId, botId, patch));
    if (updated) setBots((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
  }, [activeSpaceId, runMutation]);

  const handleUpdateHarnessBinding = useCallback(async (botId: string, binding: LocalHarnessBinding | null): Promise<boolean> => {
    if (!activeSpaceId) return false;
    const status = await runMutation('saving', () => updateBotHarnessBinding(activeSpaceId, botId, { local_harness_binding: binding }));
    if (!status) return false;
    setHarnessStatus(status);
    setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, local_harness_binding: status.local_harness_binding ?? null } : b)));
    return true;
  }, [activeSpaceId, runMutation]);

  const handleUpsertBinding = useCallback(async (
    botId: string, pluginId: string,
    patch: { readonly enabled: boolean; readonly role: BotBindingRole; readonly require_hitl: boolean },
  ) => {
    if (!activeSpaceId) return;
    const updatedList = await runMutation('saving', () => upsertBotBinding(activeSpaceId, botId, { plugin_id: pluginId, ...patch }, bindings));
    if (updatedList) setBindings(updatedList);
  }, [activeSpaceId, bindings, runMutation]);

  const handleCreateRoom = useCallback(async (payload: CreateRoomPayload): Promise<boolean> => {
    if (!activeSpaceId || !payload.title.trim()) return false;
    const participantIds = payload.participantBotIds.length > 0 ? payload.participantBotIds : bots.filter((b) => b.enabled).map((b) => b.id);
    const created = await runMutation('saving', () => createBotThread(activeSpaceId, { title: payload.title.trim(), participant_bot_ids: participantIds }));
    if (!created) return false;
    setThreads((prev) => [created, ...prev]); setActiveTarget({ kind: 'thread', threadId: created.id }); setDialogMode('closed');
    return true;
  }, [activeSpaceId, bots, runMutation]);

  const startDirectChat = useCallback(async (botId: string): Promise<BotThreadSummary | null> => {
    if (!activeSpaceId) return null;
    const existing = findDirectThreadForBot(threads, botId);
    if (existing) { setActiveTarget({ kind: 'thread', threadId: existing.id }); return existing; }
    const bot = bots.find((b) => b.id === botId);
    if (!bot) return null;
    const created = await runMutation('saving', () => createBotThread(activeSpaceId, { title: `与 ${bot.display_name} 的直聊`, participant_bot_ids: [bot.id] }));
    if (!created) return null;
    setThreads((prev) => [created, ...prev]); setActiveTarget({ kind: 'thread', threadId: created.id });
    return created;
  }, [activeSpaceId, bots, threads, runMutation]);

  const handleSelectModelKey = useCallback((nextKey: string) => {
    setSelectedModelKey(nextKey);
    if (nextKey) markRecentModel(nextKey);
  }, [markRecentModel]);

  const handleQueueMessage = useCallback((rawContent: string) => setQueuedMessages((prev) => enqueueComposerMessage(prev, rawContent)), []);
  const handleRemoveQueued = useCallback((id: string) => setQueuedMessages((prev) => removeQueuedComposerMessage(prev, id)), []);
  const handleClearQueued = useCallback(() => setQueuedMessages([]), []);
  const handleStopSending = useCallback(() => {
    manualStopRef.current = true;
    sendAbortRef.current?.abort();
    const targetThreadId = activeSendThreadIdRef.current ?? activeThreadId;
    if (activeSpaceId && targetThreadId) void cancelBotThreadRun(activeSpaceId, targetThreadId).catch(() => {});
  }, [activeSpaceId, activeThreadId]);

  const handleSendMessage = useCallback(async (rawContent: string): Promise<boolean> => {
    const content = formatQuotedReply(quotedMessage, rawContent);
    if (!activeSpaceId || !content) return false;
    manualStopRef.current = false;
    const controller = new AbortController();
    sendAbortRef.current = controller;
    const modelOverride = extractModelOverrideFromKey(selectedModelKey);
    const result = await runMutation('sending', async () => {
      let targetThreadId = activeThreadId;
      let mentions = extractMentions(content);
      if (!targetThreadId && activeTarget?.kind === 'bot') {
        const bot = bots.find((b) => b.id === activeTarget.botId);
        if (!bot) return false;
        const created = await createBotThread(activeSpaceId, { title: `与 ${bot.display_name} 的直聊`, participant_bot_ids: [bot.id] });
        setThreads((prev) => [created, ...prev]); setActiveTarget({ kind: 'thread', threadId: created.id });
        targetThreadId = created.id;
        if (mentions.length === 0) mentions = [bot.handle];
      }
      if (!targetThreadId) return false;
      activeSendThreadIdRef.current = targetThreadId;
      try {
        const appended = await postBotThreadMessage(activeSpaceId, targetThreadId, {
          content, mentions, model: modelOverride,
          reasoning_effort: effortSync.visible ? effortSync.effectiveEffort : undefined,
        }, controller.signal);
        setMessages((prev) => appendUniqueMessages(prev, appended));
        setQuotedMessage(null);
        bumpThreadPreview(targetThreadId, appended[appended.length - 1]);
        return true;
      } catch (err) {
        if (manualStopRef.current) return false;
        throw err;
      }
    });
    if (sendAbortRef.current === controller) { sendAbortRef.current = null; activeSendThreadIdRef.current = null; }
    return Boolean(result);
  }, [
    activeSpaceId, activeTarget, activeThreadId, bots, bumpThreadPreview,
    effortSync.effectiveEffort, effortSync.visible, quotedMessage, runMutation, selectedModelKey,
  ]);

  useEffect(() => {
    const busy = phase === 'sending' || realtime.activeDrafts.length > 0;
    if (busy || manualStopRef.current || queuedMessages.length === 0) return;
    const { next, remaining } = dequeueComposerMessage(queuedMessages);
    if (!next) return;
    setQueuedMessages(remaining);
    void handleSendMessage(next.text);
  }, [handleSendMessage, phase, queuedMessages, realtime.activeDrafts.length]);

  const handleCreateTeamTask = useCallback(async (payload: CreateTeamTaskPayload): Promise<boolean> => {
    if (!activeSpaceId || !payload.fromBotId || !payload.toBotId || !payload.title.trim()) return false;
    const created = await runMutation('saving', () => createBotTeamTask(activeSpaceId, {
      from_bot_id: payload.fromBotId, to_bot_id: payload.toBotId,
      title: payload.title.trim(), instructions: payload.instructions?.trim() || undefined,
    }));
    if (!created) return false;
    setTeamTasks((prev) => [created, ...prev]);
    return true;
  }, [activeSpaceId, runMutation]);

  const toggleInspector = useCallback((mode: OpenInspectorTab) => {
    setInspectorMode((prev) => (prev === mode ? 'closed' : mode));
  }, []);

  return {
    activeSpaceId, activeSpaceName, desktop, bots, threads, messages, bindings, harnessStatus, teamTasks,
    botEngineOptions, activeTarget, activeThread, activeBot, inspectedBot, inspectedBotId,
    inspectorMode, dialogMode, quotedMessage, searchQuery, phase, error,
    streamingDrafts: realtime.activeDrafts, dotByBotId: realtime.dotByBotId, dotByThreadId: realtime.dotByThreadId,
    setError, setSearchQuery, setInspectedBotId, setInspectorMode, setDialogMode,
    setQuotedMessage, toggleInspector, selectThread, selectBot, startDirectChat,
    handleCreateBot, handleUpdateBot, handleUpdateHarnessBinding, handleUpsertBinding, handleCreateRoom,
    handleSendMessage, handleStopSending, handleCreateTeamTask, handleApprovalResolved,
    gatewayModels, recentModelKeys, selectedModelKey, handleSelectModelKey,
    reasoningEffort: effortSync.effectiveEffort, supportedEffortLevels: effortSync.supportedLevels,
    setReasoningEffort, activeContextWindow: activeModelEntry?.context_window ?? null,
    queuedMessages, handleQueueMessage, handleRemoveQueued, handleClearQueued,
    ...triggersState,
  };
}
