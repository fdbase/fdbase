import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  createBot, createBotTeamTask, createBotThread, listBotBindings,
  listBotTeamTasks, listBotThreadMessages, listBotThreads, listBots,
  postBotThreadMessage, updateBot, upsertBotBinding,
  type BotBindingRole, type BotCapabilityBinding, type BotSummary,
  type BotTeamTask, type BotThreadMessage, type BotThreadSummary,
  type RunBotTriggerResponse,
} from '../api/bots';
import { humanizeApiError } from '../api/client';
import { isDesktopRuntime } from '../api/desktopBridge';
import { useAppState } from '../state/app-store';
import {
  loadEnabledLocalHarnesses, subscribeLocalHarnessPrefsChanged, type EnabledLocalHarness,
} from '../views/chat-local-harness';
import { deriveBotHandle, extractMentions, findDirectThreadForBot } from './botsWorkbenchHelpers';
import { useBotTriggers } from './useBotTriggers';

export type ActiveWorkbenchTarget =
  | { readonly kind: 'thread'; readonly threadId: string }
  | { readonly kind: 'bot'; readonly botId: string }
  | null;
export type InspectorMode = 'closed' | 'bot' | 'triggers' | 'tasks';
export type OpenInspectorTab = 'bot' | 'triggers' | 'tasks';
export type DialogMode = 'closed' | 'create-bot' | 'create-room';
export type WorkbenchPhase = 'idle' | 'loading' | 'saving' | 'sending';
export interface CreateBotPayload {
  readonly displayName: string;
  readonly description?: string;
  readonly handle?: string;
  readonly modelHint?: string;
  readonly systemPrompt?: string;
}
export interface CreateRoomPayload {
  readonly title: string;
  readonly participantBotIds: readonly string[];
}
export interface CreateTeamTaskPayload {
  readonly fromBotId: string;
  readonly toBotId: string;
  readonly title: string;
  readonly instructions?: string;
}

export function useBotsWorkbench() {
  const { activeSpaceId, spaces } = useAppState();
  const desktop = isDesktopRuntime();
  const activeSpaceName = useMemo(
    () => spaces.find((s) => s.id === activeSpaceId)?.name ?? '当前空间',
    [activeSpaceId, spaces],
  );

  const [bots, setBots] = useState<readonly BotSummary[]>([]);
  const [threads, setThreads] = useState<readonly BotThreadSummary[]>([]);
  const [messages, setMessages] = useState<readonly BotThreadMessage[]>([]);
  const [bindings, setBindings] = useState<readonly BotCapabilityBinding[]>([]);
  const [teamTasks, setTeamTasks] = useState<readonly BotTeamTask[]>([]);
  const [localHarnesses, setLocalHarnesses] = useState<readonly EnabledLocalHarness[]>([]);
  const [activeTarget, setActiveTarget] = useState<ActiveWorkbenchTarget>(null);
  const [inspectedBotId, setInspectedBotId] = useState<string | null>(null);
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>('closed');
  const [dialogMode, setDialogMode] = useState<DialogMode>('closed');
  const [searchQuery, setSearchQuery] = useState('');
  const [phase, setPhase] = useState<WorkbenchPhase>('idle');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    const sync = () => {
      void loadEnabledLocalHarnesses()
        .then(({ agents }) => { if (!cancelled) setLocalHarnesses(agents); })
        .catch(() => {});
    };
    sync();
    const unsub = subscribeLocalHarnessPrefsChanged(sync);
    return () => { cancelled = true; unsub(); };
  }, [desktop]);

  const botEngineOptions = useMemo(
    () => [
      { value: '', label: '默认内置模型' },
      ...localHarnesses.map((h) => ({
        value: h.id,
        label: h.isDefault ? `${h.label}（本机默认）` : `${h.label}（本机）`,
      })),
    ],
    [localHarnesses],
  );

  const runMutation = useCallback(
    async <T,>(nextPhase: WorkbenchPhase, fn: () => Promise<T>): Promise<T | null> => {
      setPhase(nextPhase);
      setError(null);
      try {
        return await fn();
      } catch (err) {
        setError(humanizeApiError(err));
        return null;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  useEffect(() => {
    if (!activeSpaceId) {
      setBots([]); setThreads([]); setTeamTasks([]);
      setActiveTarget(null); setInspectedBotId(null);
      return;
    }
    void runMutation('loading', async () => {
      const [botList, threadList, taskList] = await Promise.all([
        listBots(activeSpaceId),
        listBotThreads(activeSpaceId),
        listBotTeamTasks(activeSpaceId).catch(() => [] as BotTeamTask[]),
      ]);
      setBots(botList);
      setThreads(threadList);
      setTeamTasks(taskList);
      setInspectedBotId((prev) =>
        prev && botList.some((b) => b.id === prev) ? prev : (botList[0]?.id ?? null),
      );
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

  const handleTriggerPostedMessages = useCallback(
    (res: RunBotTriggerResponse) => {
      const targetThreadId = res.run.thread_id ?? res.trigger.thread_id;
      if (!targetThreadId || res.posted_messages.length === 0) return;
      const latest = res.posted_messages[res.posted_messages.length - 1];
      if (targetThreadId === activeThreadId) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          const fresh = res.posted_messages.filter((m) => !seen.has(m.id));
          return fresh.length > 0 ? [...prev, ...fresh] : prev;
        });
      } else if (activeSpaceId) {
        void listBotThreads(activeSpaceId)
          .then((list) => {
            setThreads(list);
            if (list.some((t) => t.id === targetThreadId)) {
              setActiveTarget({ kind: 'thread', threadId: targetThreadId });
            }
          })
          .catch(() => {});
      }
      if (latest) {
        setThreads((prev) =>
          prev.map((t) =>
            t.id === targetThreadId
              ? { ...t, last_message_preview: latest.content.slice(0, 80), updated_at: latest.created_at }
              : t,
          ),
        );
      }
    },
    [activeSpaceId, activeThreadId],
  );

  const triggersState = useBotTriggers({
    spaceId: activeSpaceId,
    onError: setError,
    onPostedMessages: handleTriggerPostedMessages,
  });

  useEffect(() => {
    if (!activeSpaceId || !activeThreadId) { setMessages([]); return; }
    let cancelled = false;
    void listBotThreadMessages(activeSpaceId, activeThreadId)
      .then((res) => { if (!cancelled) setMessages(res); })
      .catch((err) => { if (!cancelled) setError(humanizeApiError(err)); });
    return () => { cancelled = true; };
  }, [activeSpaceId, activeThreadId]);

  useEffect(() => {
    if (!activeSpaceId || !inspectedBotId) { setBindings([]); return; }
    let cancelled = false;
    void listBotBindings(activeSpaceId, inspectedBotId)
      .then((res) => { if (!cancelled) setBindings(res); })
      .catch((err) => { if (!cancelled) setError(humanizeApiError(err)); });
    return () => { cancelled = true; };
  }, [activeSpaceId, inspectedBotId]);

  const activeThread = useMemo(
    () => (activeThreadId ? (threads.find((t) => t.id === activeThreadId) ?? null) : null),
    [threads, activeThreadId],
  );

  const activeBot = useMemo(() => {
    if (activeTarget?.kind === 'bot') return bots.find((b) => b.id === activeTarget.botId) ?? null;
    if (activeThread && activeThread.participant_bot_ids.length === 1) {
      return bots.find((b) => b.id === activeThread.participant_bot_ids[0]) ?? null;
    }
    return null;
  }, [activeTarget, activeThread, bots]);

  const inspectedBot = useMemo(
    () => bots.find((b) => b.id === inspectedBotId) ?? bots[0] ?? null,
    [bots, inspectedBotId],
  );

  const selectThread = useCallback(
    (threadId: string) => {
      setActiveTarget({ kind: 'thread', threadId });
      const firstId = threads.find((t) => t.id === threadId)?.participant_bot_ids[0];
      if (firstId && bots.some((b) => b.id === firstId)) setInspectedBotId(firstId);
    },
    [threads, bots],
  );

  const selectBot = useCallback(
    (botId: string) => {
      setInspectedBotId(botId);
      const direct = findDirectThreadForBot(threads, botId);
      setActiveTarget(direct ? { kind: 'thread', threadId: direct.id } : { kind: 'bot', botId });
    },
    [threads],
  );

  const handleCreateBot = useCallback(
    async (payload: CreateBotPayload): Promise<boolean> => {
      if (!activeSpaceId || !payload.displayName.trim()) return false;
      const created = await runMutation('saving', () =>
        createBot(activeSpaceId, {
          display_name: payload.displayName.trim(),
          handle: deriveBotHandle(payload.displayName, payload.handle),
          description: payload.description?.trim() || undefined,
          model_hint: payload.modelHint?.trim() || undefined,
          system_prompt: payload.systemPrompt?.trim() || undefined,
        }),
      );
      if (!created) return false;
      setBots((prev) => [...prev, created]);
      setInspectedBotId(created.id);
      setActiveTarget({ kind: 'bot', botId: created.id });
      setDialogMode('closed');
      return true;
    },
    [activeSpaceId, runMutation],
  );

  const handleUpdateBot = useCallback(
    async (botId: string, patch: { readonly enabled?: boolean; readonly model_hint?: string }) => {
      if (!activeSpaceId) return;
      const updated = await runMutation('saving', () => updateBot(activeSpaceId, botId, patch));
      if (updated) setBots((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
    },
    [activeSpaceId, runMutation],
  );

  const handleUpsertBinding = useCallback(
    async (
      botId: string,
      pluginId: string,
      patch: { readonly enabled: boolean; readonly role: BotBindingRole; readonly require_hitl: boolean },
    ) => {
      if (!activeSpaceId) return;
      const updatedList = await runMutation('saving', () =>
        upsertBotBinding(activeSpaceId, botId, { plugin_id: pluginId, ...patch }, bindings),
      );
      if (updatedList) setBindings(updatedList);
    },
    [activeSpaceId, bindings, runMutation],
  );

  const handleCreateRoom = useCallback(
    async (payload: CreateRoomPayload): Promise<boolean> => {
      if (!activeSpaceId || !payload.title.trim()) return false;
      const participantIds =
        payload.participantBotIds.length > 0
          ? payload.participantBotIds
          : bots.filter((b) => b.enabled).map((b) => b.id);
      const created = await runMutation('saving', () =>
        createBotThread(activeSpaceId, { title: payload.title.trim(), participant_bot_ids: participantIds }),
      );
      if (!created) return false;
      setThreads((prev) => [created, ...prev]);
      setActiveTarget({ kind: 'thread', threadId: created.id });
      setDialogMode('closed');
      return true;
    },
    [activeSpaceId, bots, runMutation],
  );

  const startDirectChat = useCallback(
    async (botId: string): Promise<BotThreadSummary | null> => {
      if (!activeSpaceId) return null;
      const existing = findDirectThreadForBot(threads, botId);
      if (existing) { setActiveTarget({ kind: 'thread', threadId: existing.id }); return existing; }
      const bot = bots.find((b) => b.id === botId);
      if (!bot) return null;
      const created = await runMutation('saving', () =>
        createBotThread(activeSpaceId, { title: `与 ${bot.display_name} 的直聊`, participant_bot_ids: [bot.id] }),
      );
      if (!created) return null;
      setThreads((prev) => [created, ...prev]);
      setActiveTarget({ kind: 'thread', threadId: created.id });
      return created;
    },
    [activeSpaceId, bots, threads, runMutation],
  );

  const handleSendMessage = useCallback(
    async (rawContent: string): Promise<boolean> => {
      const content = rawContent.trim();
      if (!activeSpaceId || !content) return false;
      const result = await runMutation('sending', async () => {
        let targetThreadId = activeThreadId;
        let mentions = extractMentions(content);
        if (!targetThreadId && activeTarget?.kind === 'bot') {
          const bot = bots.find((b) => b.id === activeTarget.botId);
          if (!bot) return false;
          const created = await createBotThread(activeSpaceId, {
            title: `与 ${bot.display_name} 的直聊`, participant_bot_ids: [bot.id],
          });
          setThreads((prev) => [created, ...prev]);
          setActiveTarget({ kind: 'thread', threadId: created.id });
          targetThreadId = created.id;
          if (mentions.length === 0) mentions = [bot.handle];
        }
        if (!targetThreadId) return false;
        const appended = await postBotThreadMessage(activeSpaceId, targetThreadId, { content, mentions });
        setMessages((prev) => [...prev, ...appended]);
        const latest = appended[appended.length - 1];
        if (latest) {
          setThreads((prev) =>
            prev.map((t) =>
              t.id === targetThreadId
                ? { ...t, last_message_preview: latest.content.slice(0, 80), updated_at: latest.created_at }
                : t,
            ),
          );
        }
        return true;
      });
      return Boolean(result);
    },
    [activeSpaceId, activeTarget, activeThreadId, bots, runMutation],
  );

  const handleCreateTeamTask = useCallback(
    async (payload: CreateTeamTaskPayload): Promise<boolean> => {
      if (!activeSpaceId || !payload.fromBotId || !payload.toBotId || !payload.title.trim()) return false;
      const created = await runMutation('saving', () =>
        createBotTeamTask(activeSpaceId, {
          from_bot_id: payload.fromBotId,
          to_bot_id: payload.toBotId,
          title: payload.title.trim(),
          instructions: payload.instructions?.trim() || undefined,
        }),
      );
      if (!created) return false;
      setTeamTasks((prev) => [created, ...prev]);
      return true;
    },
    [activeSpaceId, runMutation],
  );

  const toggleInspector = useCallback((mode: OpenInspectorTab) => {
    setInspectorMode((prev) => (prev === mode ? 'closed' : mode));
  }, []);

  return {
    activeSpaceId, activeSpaceName, desktop, bots, threads, messages, bindings, teamTasks,
    botEngineOptions, activeTarget, activeThread, activeBot, inspectedBot, inspectedBotId,
    inspectorMode, dialogMode, searchQuery, phase, error,
    setError, setSearchQuery, setInspectedBotId, setInspectorMode, setDialogMode,
    toggleInspector, selectThread, selectBot, startDirectChat,
    handleCreateBot, handleUpdateBot, handleUpsertBinding, handleCreateRoom,
    handleSendMessage, handleCreateTeamTask,
    ...triggersState,
  };
}
