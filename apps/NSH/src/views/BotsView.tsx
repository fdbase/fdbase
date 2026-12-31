/**
 * BotsView — Codync-aligned AI Colleagues & Collaborative Rooms Workbench (`core.bots`).
 * - Left Roster (272px): search + `+ 新建同事` / `+ 新建房间`, Rooms/Threads list, Named Bots list
 * - Center Conversation-First Canvas: thread header + participant `@slug`s + message stream + `@mention` composer
 * - Right ToneSheet Drawer (collapsed by default): Settings & 8-capability RBAC matrix / Team Tasks delegation
 * - 30-second ToneDialog Modals: Create Bot (3 presets) & Create Room
 */
import { computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../lib/api";
import {
  activeRouteParams,
  activeSpaceId,
  dataRefreshTick,
  newItemRequest,
  pushToast,
} from "../lib/store";
import type {
  BotPluginBinding,
  BotPluginBindingInput,
  BotSummary,
  BotTeamTask,
  BotThreadMessage,
  BotThreadSummary,
  BotTriggerDto,
  BotTriggerRunDto,
  CreateBotRequest,
  CreateBotThreadRequest,
  CreateBotTriggerRequest,
  RunBotTriggerResponse,
  UpdateBotRequest,
} from "../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneInput,
} from "../ui";
import { CreateBotDialog, CreateRoomDialog } from "./bots/BotsDialogs";
import { BotsDrawer, type BotsDrawerMode, type BotsDrawerTab } from "./bots/BotsDrawer";
import {
  extractAtMentionQuery,
  filterBotsForMention,
  findDirectThreadForBot,
  formatShortTime,
  hasActiveDutyTrigger,
  insertAtMention,
} from "./bots/botsData";

export function BotsView(): JSX.Element {
  const bots = signal<BotSummary[]>([]);
  const threads = signal<BotThreadSummary[]>([]);
  const messages = signal<BotThreadMessage[]>([]);
  const threadPreviews = signal<Record<string, string>>({});
  const teamTasks = signal<BotTeamTask[]>([]);
  const activeBindings = signal<BotPluginBinding[]>([]);
  const triggers = signal<BotTriggerDto[]>([]);
  const runsByTriggerId = signal<Record<string, BotTriggerRunDto[]>>({});

  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const messagesLoading = signal(false);
  const bindingsLoading = signal(false);
  const loadingRunsId = signal<string | null>(null);
  const runningTriggerId = signal<string | null>(null);
  const triggerSaving = signal(false);
  const sending = signal(false);

  const activeThreadId = signal<string | null>(null);
  const selectedBotId = signal<string | null>(null);
  const drawerMode = signal<BotsDrawerMode>(null);
  const createBotOpen = signal(false);
  const createRoomOpen = signal(false);

  // Independent signals per controlled input (NSH v0.12 invariant)
  const rosterSearch = signal("");
  const composerText = signal("");
  const mentionPickerForced = signal(false);

  let lastNewItemSeq = newItemRequest().seq;

  const activeThread = computed<BotThreadSummary | null>(
    () => threads().find((th) => th.id === activeThreadId()) ?? null,
  );

  const selectedBot = computed<BotSummary | null>(() => {
    const id = selectedBotId();
    if (id) {
      const exact = bots().find((b) => b.id === id);
      if (exact) return exact;
    }
    const thread = activeThread();
    if (thread && thread.participant_bot_ids.length > 0) {
      const participant = bots().find((b) => b.id === thread.participant_bot_ids[0]);
      if (participant) return participant;
    }
    return bots()[0] ?? null;
  });

  const filteredThreads = computed<BotThreadSummary[]>(() => {
    const q = rosterSearch().trim().toLowerCase();
    if (!q) return threads();
    return threads().filter((th) => th.title.toLowerCase().includes(q));
  });

  const filteredBots = computed<BotSummary[]>(() => {
    const q = rosterSearch().trim().toLowerCase();
    if (!q) return bots();
    return bots().filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        b.slug.toLowerCase().includes(q) ||
        b.description.toLowerCase().includes(q),
    );
  });

  const activeMentionQuery = computed<string | null>(() => extractAtMentionQuery(composerText()));
  const showMentionPicker = computed<boolean>(
    () => mentionPickerForced() || activeMentionQuery() !== null,
  );
  const mentionCandidates = computed<BotSummary[]>(() =>
    filterBotsForMention(bots(), activeMentionQuery() ?? ""),
  );

  const participantBots = computed<BotSummary[]>(() => {
    const th = activeThread();
    if (!th) return [];
    const byId = new Map(bots().map((b) => [b.id, b]));
    return th.participant_bot_ids
      .map((id) => byId.get(id))
      .filter((b): b is BotSummary => Boolean(b));
  });

  const loadMessages = async (threadId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    messagesLoading.set(true);
    try {
      const list = await apiClient.listBotThreadMessages(spaceId, threadId);
      if (activeThreadId() === threadId) {
        messages.set(list);
      }
      const last = list[list.length - 1];
      if (last) {
        threadPreviews.update((prev) => ({ ...prev, [threadId]: last.content }));
      }
    } catch (err) {
      pushToast({
        title: "加载房间消息失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      messagesLoading.set(false);
    }
  };

  const loadBindings = async (botId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    bindingsLoading.set(true);
    try {
      const list = await apiClient.listBotBindings(spaceId, botId);
      if (selectedBot()?.id === botId) {
        activeBindings.set(list);
      }
    } catch {
      activeBindings.set([]);
    } finally {
      bindingsLoading.set(false);
    }
  };

  const loadAll = async () => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    loading.set(true);
    loadError.set(null);
    try {
      const [botsRes, threadsList, tasksList, triggersList] = await Promise.all([
        apiClient.listBots(spaceId),
        apiClient.listBotThreads(spaceId),
        apiClient.listBotTeamTasks(spaceId).catch(() => [] as BotTeamTask[]),
        apiClient.listBotTriggers(spaceId).catch(() => [] as BotTriggerDto[]),
      ]);
      const nextBots = botsRes.bots ?? [];
      const nextThreads = Array.isArray(threadsList) ? threadsList : [];
      bots.set(nextBots);
      threads.set(nextThreads);
      teamTasks.set(Array.isArray(tasksList) ? tasksList : []);
      triggers.set(Array.isArray(triggersList) ? triggersList : []);

      const currentThreadId = activeThreadId();
      const validCurrent =
        currentThreadId && nextThreads.some((th) => th.id === currentThreadId)
          ? currentThreadId
          : nextThreads[0]?.id ?? null;
      activeThreadId.set(validCurrent);

      if (validCurrent) {
        await loadMessages(validCurrent);
      } else {
        messages.set([]);
      }

      const currentBot = selectedBot();
      if (currentBot) {
        selectedBotId.set(currentBot.id);
      }
    } catch (err) {
      loadError.set(err instanceof Error ? err.message : "无法加载 AI 同事工作台数据");
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    void activeSpaceId();
    void dataRefreshTick();
    queueMicrotask(() => {
      void loadAll();
    });
  });

  // Honor RouteParams from ⌘K ("新建 AI 同事" or deep-linking to a thread/bot)
  effect(() => {
    const params = activeRouteParams();
    if (params.openCreateBot) {
      createBotOpen.set(true);
    }
    if (params.threadId && params.threadId !== activeThreadId()) {
      activeThreadId.set(params.threadId);
      queueMicrotask(() => {
        void loadMessages(params.threadId!);
      });
    }
    if (params.botId) {
      selectedBotId.set(params.botId);
    }
  });

  // Honor contextual ⌘N (`newItemRequest`) when on Bots route
  effect(() => {
    const req = newItemRequest();
    if (req.route === "bots" && req.seq !== lastNewItemSeq) {
      lastNewItemSeq = req.seq;
      createBotOpen.set(true);
    }
  });

  const handleSelectThread = (threadId: string) => {
    activeThreadId.set(threadId);
    const th = threads().find((item) => item.id === threadId);
    if (th && th.participant_bot_ids.length > 0) {
      selectedBotId.set(th.participant_bot_ids[0]);
    }
    void loadMessages(threadId);
  };

  const handleSelectBotDirectChat = async (bot: BotSummary) => {
    selectedBotId.set(bot.id);
    const existing = findDirectThreadForBot(threads(), bot.id);
    if (existing) {
      activeThreadId.set(existing.id);
      await loadMessages(existing.id);
      return;
    }
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    try {
      const created = await apiClient.createBotThread(spaceId, {
        title: `与 ${bot.name} 直聊`,
        participant_bot_ids: [bot.id],
      });
      threads.update((prev) => [created, ...prev]);
      activeThreadId.set(created.id);
      messages.set([]);
    } catch (err) {
      pushToast({
        title: "发起直聊失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleCreateBot = async (payload: CreateBotRequest) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    const created = await apiClient.createBot(spaceId, payload);
    bots.update((prev) => [created, ...prev]);
    selectedBotId.set(created.id);
    pushToast({ title: `已创建 AI 同事：${created.name}`, severity: "success" });
  };

  const handleCreateRoom = async (payload: CreateBotThreadRequest) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    const created = await apiClient.createBotThread(spaceId, payload);
    threads.update((prev) => [created, ...prev]);
    activeThreadId.set(created.id);
    messages.set([]);
    pushToast({ title: `已创建协作房间：${created.title}`, severity: "success" });
  };

  const handleSendMessage = async () => {
    const text = composerText().trim();
    const spaceId = activeSpaceId();
    if (!text || !spaceId || sending()) return;

    let targetThreadId = activeThreadId();
    if (!targetThreadId) {
      const defaultBot = selectedBot();
      try {
        const created = await apiClient.createBotThread(spaceId, {
          title: defaultBot ? `与 ${defaultBot.name} 直聊` : "协作房间",
          participant_bot_ids: defaultBot ? [defaultBot.id] : [],
        });
        threads.update((prev) => [created, ...prev]);
        activeThreadId.set(created.id);
        targetThreadId = created.id;
      } catch (err) {
        pushToast({
          title: "无法创建默认会话",
          description: err instanceof Error ? err.message : String(err),
          severity: "danger",
        });
        return;
      }
    }

    sending.set(true);
    mentionPickerForced.set(false);
    try {
      const res = await apiClient.postBotThreadMessage(spaceId, targetThreadId, text);
      composerText.set("");
      const appended: BotThreadMessage[] = [
        res.user_message,
        ...(res.dispatched_bot_replies ?? []),
        ...(res.summary_message ? [res.summary_message] : []),
      ];
      messages.update((prev) => [...prev, ...appended]);
      const latest = appended[appended.length - 1];
      if (latest) {
        threadPreviews.update((prev) => ({ ...prev, [targetThreadId!]: latest.content }));
      }
    } catch (err) {
      pushToast({
        title: "发送消息失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      sending.set(false);
    }
  };

  const handleInsertMention = (slug: string) => {
    composerText.set(insertAtMention(composerText(), slug));
    mentionPickerForced.set(false);
  };

  const handleOpenDrawer = (mode: BotsDrawerTab) => {
    drawerMode.set(mode);
    const spaceId = activeSpaceId();
    if (mode === "settings") {
      const bot = selectedBot();
      if (bot) {
        selectedBotId.set(bot.id);
        void loadBindings(bot.id);
      }
    } else if (mode === "triggers") {
      const bot = selectedBot();
      if (bot) {
        selectedBotId.set(bot.id);
      }
      if (spaceId) {
        void apiClient
          .listBotTriggers(spaceId)
          .then((list) => triggers.set(Array.isArray(list) ? list : []))
          .catch(() => undefined);
      }
    } else if (mode === "tasks") {
      if (spaceId) {
        void apiClient
          .listBotTeamTasks(spaceId)
          .then((list) => teamTasks.set(Array.isArray(list) ? list : []))
          .catch(() => undefined);
      }
    }
  };

  const handleSelectDrawerBot = (botId: string) => {
    selectedBotId.set(botId);
    void loadBindings(botId);
  };

  const handleSaveBotAndBindings = async (
    botId: string,
    patch: UpdateBotRequest,
    bindingsPayload: BotPluginBindingInput[],
  ) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    try {
      const [updatedBot, updatedBindings] = await Promise.all([
        apiClient.updateBot(spaceId, botId, patch),
        apiClient.setBotBindings(spaceId, botId, bindingsPayload),
      ]);
      bots.update((list) => list.map((b) => (b.id === updatedBot.id ? updatedBot : b)));
      activeBindings.set(updatedBindings);
      pushToast({ title: `已保存 ${updatedBot.name} 设定与权限`, severity: "success" });
    } catch (err) {
      pushToast({
        title: "保存权限配置失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleCreateTeamTask = async (
    toBotId: string,
    title: string,
    threadId?: string | null,
  ) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    try {
      const created = await apiClient.createBotTeamTask(spaceId, {
        to_bot_id: toBotId,
        title,
        thread_id: threadId ?? null,
      });
      teamTasks.update((prev) => [created, ...prev]);
      pushToast({ title: "已派发协作任务", severity: "success" });
    } catch (err) {
      pushToast({
        title: "派发任务失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleCreateTrigger = async (
    botId: string,
    req: CreateBotTriggerRequest,
  ): Promise<boolean> => {
    const spaceId = activeSpaceId();
    if (!spaceId) return false;
    triggerSaving.set(true);
    try {
      const created = await apiClient.createBotTrigger(spaceId, botId, req);
      triggers.update((prev) => [created, ...prev]);
      pushToast({ title: `已创建触发器：${created.name}`, severity: "success" });
      return true;
    } catch (err) {
      pushToast({
        title: "创建触发器失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
      return false;
    } finally {
      triggerSaving.set(false);
    }
  };

  const handleToggleTrigger = async (triggerId: string, enabled: boolean) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    triggerSaving.set(true);
    try {
      const updated = await apiClient.updateBotTrigger(spaceId, triggerId, { enabled });
      triggers.update((prev) => prev.map((tr) => (tr.id === updated.id ? updated : tr)));
      pushToast({
        title: enabled ? `已启用触发器：${updated.name}` : `已停用触发器：${updated.name}`,
        severity: "neutral",
      });
    } catch (err) {
      pushToast({
        title: "更新触发器失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      triggerSaving.set(false);
    }
  };

  const handleDeleteTrigger = async (triggerId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    triggerSaving.set(true);
    try {
      await apiClient.deleteBotTrigger(spaceId, triggerId);
      triggers.update((prev) => prev.filter((tr) => tr.id !== triggerId));
      pushToast({ title: "已删除触发器", severity: "neutral" });
    } catch (err) {
      pushToast({
        title: "删除触发器失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      triggerSaving.set(false);
    }
  };

  const handleLoadTriggerRuns = async (triggerId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    loadingRunsId.set(triggerId);
    try {
      const list = await apiClient.listBotTriggerRuns(spaceId, triggerId, 20);
      runsByTriggerId.update((prev) => ({
        ...prev,
        [triggerId]: Array.isArray(list) ? list : [],
      }));
    } catch {
      runsByTriggerId.update((prev) => ({ ...prev, [triggerId]: [] }));
    } finally {
      if (loadingRunsId() === triggerId) {
        loadingRunsId.set(null);
      }
    }
  };

  const handleRunTrigger = async (triggerId: string): Promise<RunBotTriggerResponse | null> => {
    const spaceId = activeSpaceId();
    if (!spaceId) return null;
    runningTriggerId.set(triggerId);
    try {
      const res = await apiClient.runBotTrigger(spaceId, triggerId, { source: "manual" });
      triggers.update((prev) =>
        prev.map((tr) => (tr.id === res.trigger.id ? res.trigger : tr)),
      );
      runsByTriggerId.update((prev) => {
        const existing = prev[triggerId] ?? [];
        const deduped = existing.filter((r) => r.id !== res.run.id);
        return { ...prev, [triggerId]: [res.run, ...deduped] };
      });

      const posted = res.posted_messages ?? [];
      if (posted.length > 0) {
        const latest = posted[posted.length - 1];
        const targetThreadId = latest.thread_id;
        threadPreviews.update((prev) => ({ ...prev, [targetThreadId]: latest.content }));
        if (activeThreadId() === targetThreadId) {
          messages.update((prev) => {
            const seen = new Set(prev.map((m) => m.id));
            const fresh = posted.filter((m) => !seen.has(m.id));
            return fresh.length > 0 ? [...prev, ...fresh] : prev;
          });
        } else if (!activeThreadId()) {
          activeThreadId.set(targetThreadId);
          messages.set(posted);
        }
      } else if (res.run.thread_id && activeThreadId() === res.run.thread_id) {
        await loadMessages(res.run.thread_id);
      }

      pushToast({
        title: `已试跑触发器：${res.trigger.name}`,
        description: posted.length > 0 ? "产出消息已同步至对话流" : res.run.summary,
        severity: res.run.status === "failed" ? "danger" : "success",
      });
      return res;
    } catch (err) {
      pushToast({
        title: "试跑触发器失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
      return null;
    } finally {
      if (runningTriggerId() === triggerId) {
        runningTriggerId.set(null);
      }
    }
  };

  const resolveSenderLabel = (msg: BotThreadMessage): string => {
    if (msg.sender_type === "user") return "我";
    if (msg.sender_type === "system") return "系统";
    if (msg.sender_bot_id) {
      const found = bots().find((b) => b.id === msg.sender_bot_id);
      if (found) return `${found.name} (@${found.slug})`;
    }
    return "AI 同事";
  };

  return (
    <View testID="bots-view" class="flex-1 flex-row bg-background min-w-0">
      {/* Left Roster Pane: Search + Actions + Collaborative Rooms + AI Colleagues */}
      <View
        testID="bots-roster-pane"
        class="w-[272px] border-r border-border bg-surface flex-col shrink-0"
      >
        <View class="p-3 gap-2 border-b border-border">
          <ToneInput
            value={rosterSearch()}
            placeholder="搜索同事或房间…"
            testID="bots-roster-search"
            prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
            onChange={(v) => rosterSearch.set(v)}
          />
          <View class="flex-row items-center gap-1.5">
            <ToneButton
              variant="primary"
              size="sm"
              label="+ 新建同事"
              testID="bots-new-bot-btn"
              class="flex-1"
              onPress={() => createBotOpen.set(true)}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label="+ 新建房间"
              testID="bots-new-room-btn"
              class="flex-1"
              onPress={() => createRoomOpen.set(true)}
            />
          </View>
        </View>

        <Scroll class="flex-1" contentClass="p-2.5 gap-4">
          {/* Upper Section: Collaborative Rooms / Threads */}
          <View class="gap-1">
            <View class="flex-row items-center justify-between px-1.5 py-0.5">
              <Text class="text-xs font-medium text-ink-tertiary">协作房间</Text>
              <Text class="text-[11px] text-ink-tertiary tabular-nums">
                {String(filteredThreads().length)}
              </Text>
            </View>
            <If
              when={filteredThreads().length > 0}
              else={
                <View class="px-2 py-2.5">
                  <Text class="text-xs text-ink-tertiary">暂无协作房间</Text>
                </View>
              }
            >
              <View class="gap-1">
                <Each of={filteredThreads()} key={(th) => th.id}>
                  {(th) => {
                    const isSelected = () => activeThreadId() === th().id;
                    const preview = () =>
                      threadPreviews()[th().id] ??
                      `${th().participant_bot_ids.length} 位同事参与`;
                    return (
                      <Button
                        selected={isSelected()}
                        testID={`bots-thread-${th().id}`}
                        style={MOTION.press}
                        onPress={() => handleSelectThread(th().id)}
                        class={`w-full rounded-[10px] px-2.5 py-2 gap-0.5 items-start ${
                          isSelected()
                            ? "bg-tint-strong"
                            : "bg-transparent hover:bg-tint-field"
                        }`}
                      >
                        <View class="w-full flex-row items-center justify-between gap-2">
                          <Text
                            class={`text-sm truncate flex-1 ${
                              isSelected()
                                ? "font-medium text-foreground"
                                : "text-foreground"
                            }`}
                          >
                            {th().title}
                          </Text>
                          <Text class="text-[11px] text-ink-tertiary tabular-nums shrink-0">
                            {formatShortTime(th().updated_at)}
                          </Text>
                        </View>
                        <Text class="text-xs text-ink-secondary truncate w-full">
                          {preview()}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </If>
          </View>

          {/* Lower Section: AI Colleagues (Bots) */}
          <View class="gap-1">
            <View class="flex-row items-center justify-between px-1.5 py-0.5">
              <Text class="text-xs font-medium text-ink-tertiary">AI 同事</Text>
              <Text class="text-[11px] text-ink-tertiary tabular-nums">
                {String(filteredBots().length)}
              </Text>
            </View>
            <If
              when={filteredBots().length > 0}
              else={
                <View class="px-2 py-2.5">
                  <Text class="text-xs text-ink-tertiary">暂无 AI 同事，点击上方快速创建</Text>
                </View>
              }
            >
              <View class="gap-1">
                <Each of={filteredBots()} key={(b) => b.id}>
                  {(bot) => {
                    const isFocused = () => selectedBot()?.id === bot().id;
                    const isOnDuty = () => hasActiveDutyTrigger(triggers(), bot().id);
                    return (
                      <Button
                        selected={isFocused()}
                        testID={`bots-bot-${bot().id}`}
                        style={MOTION.press}
                        onPress={() => void handleSelectBotDirectChat(bot())}
                        class={`w-full rounded-[10px] px-2.5 py-2 gap-1 items-start ${
                          isFocused()
                            ? "bg-tint-group"
                            : "bg-transparent hover:bg-tint-field"
                        }`}
                      >
                        <View class="w-full flex-row items-center justify-between gap-2">
                          <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                            <View
                              class={`h-2 w-2 rounded-full shrink-0 ${
                                bot().enabled ? "bg-added" : "bg-ink-tertiary"
                              }`}
                            />
                            <Text class="text-sm font-medium text-foreground truncate">
                              {bot().name}
                            </Text>
                          </View>
                          <ToneBadge label={bot().harness_engine} tone="neutral" />
                        </View>
                        <View class="w-full flex-row items-center justify-between gap-2">
                          <Text class="text-xs text-ink-tertiary truncate flex-1">
                            {`@${bot().slug}`}
                          </Text>
                          <If when={isOnDuty()}>
                            <Text
                              testID={`bots-duty-${bot().id}`}
                              class="text-[11px] font-medium text-added shrink-0"
                            >
                              值班中
                            </Text>
                          </If>
                        </View>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </If>
          </View>
        </Scroll>
      </View>

      {/* Center Conversation-First Canvas */}
      <View testID="bots-canvas" class="flex-1 flex-col bg-background min-w-0">
        {/* Top Header */}
        <View class="h-[52px] px-4 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <Text testID="bots-active-title" class="text-base font-semibold text-foreground truncate">
              {activeThread()?.title ?? (selectedBot() ? selectedBot()!.name : "AI 同事协作工作台")}
            </Text>
            <If when={participantBots().length > 0}>
              <View class="flex-row items-center gap-1 overflow-hidden">
                <Each of={participantBots()} key={(b) => b.id}>
                  {(bot) => <ToneBadge label={`@${bot().slug}`} tone="neutral" />}
                </Each>
              </View>
            </If>
          </View>

          <View class="flex-row items-center gap-1.5 shrink-0">
            <ToneButton
              size="sm"
              variant="secondary"
              label="同事设定与权限"
              selected={drawerMode() === "settings"}
              testID="bots-open-settings-btn"
              onPress={() => handleOpenDrawer("settings")}
            />
            <ToneButton
              size="sm"
              variant="secondary"
              label="值班触发"
              selected={drawerMode() === "triggers"}
              testID="bots-open-triggers-btn"
              onPress={() => handleOpenDrawer("triggers")}
            />
            <ToneButton
              size="sm"
              variant="secondary"
              label="协作派活"
              selected={drawerMode() === "tasks"}
              testID="bots-open-tasks-btn"
              onPress={() => handleOpenDrawer("tasks")}
            />
          </View>
        </View>

        {/* Error / Loading / Message Stream */}
        <If
          when={Boolean(loadError())}
          else={
            <If
              when={Boolean(activeThread())}
              else={
                <ToneEmpty
                  title={loading() ? "正在加载 AI 同事…" : "选择一个协作房间或 AI 同事"}
                  description="点击左侧 AI 同事一键发起 1:1 直聊，或创建多同事协作房间。"
                  actionLabel="+ 新建同事"
                  onAction={() => createBotOpen.set(true)}
                />
              }
            >
              <Scroll
                testID="bots-message-list"
                class="flex-1"
                contentClass="px-6 py-5 gap-3 max-w-[820px] w-full self-center"
              >
                <If
                  when={messages().length > 0}
                  else={
                    <View class="py-12 items-center gap-1.5">
                      <Text class="text-sm font-medium text-foreground">
                        {messagesLoading() ? "加载消息中…" : "房间已就绪"}
                      </Text>
                      <Text class="text-xs text-ink-secondary">
                        在下方输入 @slug 或 @all 即可唤醒对应 AI 同事协同回复。
                      </Text>
                    </View>
                  }
                >
                  <Each of={messages()} key={(m) => m.id}>
                    {(msg) => {
                      const isUser = () => msg().sender_type === "user";
                      const isSystem = () => msg().sender_type === "system";
                      return (
                        <If
                          when={isSystem()}
                          else={
                            <View
                              testID={`bots-msg-${msg().id}`}
                              class={`w-full gap-1 ${isUser() ? "items-end" : "items-start"}`}
                            >
                              <View class="flex-row items-center gap-2 px-1">
                                <Text class="text-xs font-medium text-ink-secondary">
                                  {resolveSenderLabel(msg())}
                                </Text>
                                <If when={msg().is_summary}>
                                  <ToneBadge label="汇总" tone="accent" />
                                </If>
                                <Text class="text-[11px] text-ink-tertiary tabular-nums">
                                  {formatShortTime(msg().created_at)}
                                </Text>
                              </View>
                              <View
                                style={G2}
                                class={`rounded-[14px] px-3.5 py-2.5 max-w-[85%] ${
                                  isUser()
                                    ? "bg-tint-strong border border-outline"
                                    : "bg-surface border border-border"
                                }`}
                              >
                                <Text class="text-sm text-foreground leading-relaxed">
                                  {msg().content}
                                </Text>
                              </View>
                            </View>
                          }
                        >
                          <View testID={`bots-msg-${msg().id}`} class="w-full items-center py-1">
                            <View class="rounded-full bg-tint-field px-3 py-1">
                              <Text class="text-xs text-ink-secondary">{msg().content}</Text>
                            </View>
                          </View>
                        </If>
                      );
                    }}
                  </Each>
                </If>
              </Scroll>
            </If>
          }
        >
          <ToneEmpty
            title="加载 AI 同事工作台失败"
            description={loadError() ?? ""}
            actionLabel="重试"
            onAction={() => void loadAll()}
          />
        </If>

        {/* Bottom Composer with @mention completion & IME guard */}
        <View class="px-6 pb-4 pt-2 border-t border-border bg-background shrink-0">
          <View class="max-w-[820px] w-full self-center gap-2">
            <If when={showMentionPicker()}>
              <View
                testID="bots-mention-picker"
                style={G2}
                class="rounded-[12px] border border-outline bg-panel shadow-tone-m p-2 gap-1"
              >
                <Text class="px-2 py-0.5 text-[11px] font-medium text-ink-tertiary">
                  选择要 @ 的同事
                </Text>
                <View class="flex-row flex-wrap gap-1.5">
                  <ToneButton
                    size="sm"
                    variant="secondary"
                    label="@all 全体同事"
                    testID="bots-mention-all"
                    onPress={() => handleInsertMention("all")}
                  />
                  <Each of={mentionCandidates()} key={(b) => b.id}>
                    {(bot) => (
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        label={`@${bot().slug} · ${bot().name}`}
                        testID={`bots-mention-${bot().slug}`}
                        onPress={() => handleInsertMention(bot().slug)}
                      />
                    )}
                  </Each>
                </View>
              </View>
            </If>

            <View class="flex-row items-center gap-2">
              <ToneButton
                size="sm"
                variant="ghost"
                label="@"
                accessibilityLabel="插入 @同事"
                testID="bots-mention-trigger"
                onPress={() => mentionPickerForced.update((v) => !v)}
              />
              <View class="flex-1">
                <ToneInput
                  value={composerText()}
                  placeholder="输入消息，键入 @ 呼叫同事或 @all…"
                  testID="bots-composer-input"
                  onChange={(v) => composerText.set(v)}
                  onSubmit={() => void handleSendMessage()}
                />
              </View>
              <ToneButton
                variant="primary"
                label="发送"
                busy={sending()}
                disabled={composerText().trim().length === 0}
                testID="bots-send-btn"
                onPress={() => void handleSendMessage()}
              />
            </View>
          </View>
        </View>
      </View>

      {/* Right ToneSheet Drawer (conditionally mounted inside BotsDrawer) */}
      <BotsDrawer
        mode={drawerMode()}
        bots={bots()}
        selectedBot={selectedBot()}
        bindings={activeBindings()}
        bindingsLoading={bindingsLoading()}
        tasks={teamTasks()}
        triggers={triggers()}
        runsByTriggerId={runsByTriggerId()}
        loadingRunsId={loadingRunsId()}
        runningTriggerId={runningTriggerId()}
        triggerSaving={triggerSaving()}
        activeThreadId={activeThreadId()}
        onChangeMode={handleOpenDrawer}
        onSelectBot={handleSelectDrawerBot}
        onSaveBotAndBindings={handleSaveBotAndBindings}
        onCreateTeamTask={handleCreateTeamTask}
        onCreateTrigger={handleCreateTrigger}
        onToggleTrigger={handleToggleTrigger}
        onDeleteTrigger={handleDeleteTrigger}
        onRunTrigger={handleRunTrigger}
        onLoadTriggerRuns={handleLoadTriggerRuns}
        onClose={() => drawerMode.set(null)}
      />

      {/* 30-second Minimal Dialogs (conditionally mounted via <If>) */}
      <CreateBotDialog
        open={createBotOpen()}
        onClose={() => createBotOpen.set(false)}
        onCreate={handleCreateBot}
      />

      <CreateRoomDialog
        open={createRoomOpen()}
        bots={bots()}
        onClose={() => createRoomOpen.set(false)}
        onCreate={handleCreateRoom}
      />
    </View>
  );
}
