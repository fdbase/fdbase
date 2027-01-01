/**
 * botsManagementActions — Extracted drawer/dialog mutation handlers for `BotsView`
 * (Bot/Room creation, RBAC+MCP+MemoryHub bindings save, Team Tasks, Autonomous Duty Triggers,
 * and Code-to-Space-Page persistence) so `BotsView.tsx` stays concise (`<= 900` lines).
 */
import type { Signal } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { activeSpaceId, pushToast } from "../../lib/store";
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
} from "../../lib/types";
import type { LiveMessageTracker } from "./botsHelpers";
import type { SaveCodeAsPagePayload } from "./MessageRichBlocks";

export interface BotsManagementDeps {
  bots: Signal<BotSummary[]>;
  threads: Signal<BotThreadSummary[]>;
  messages: Signal<BotThreadMessage[]>;
  threadPreviews: Signal<Record<string, string>>;
  teamTasks: Signal<BotTeamTask[]>;
  activeBindings: Signal<BotPluginBinding[]>;
  triggers: Signal<BotTriggerDto[]>;
  runsByTriggerId: Signal<Record<string, BotTriggerRunDto[]>>;
  activeThreadId: Signal<string | null>;
  selectedBotId: Signal<string | null>;
  loadingRunsId: Signal<string | null>;
  runningTriggerId: Signal<string | null>;
  triggerSaving: Signal<boolean>;
  liveTracker: LiveMessageTracker;
  loadMessages: (threadId: string) => Promise<void>;
  persistCurrentLayout: (threadIdOverride?: string | null) => void;
}

export function createBotsManagementActions(deps: BotsManagementDeps) {
  const handleCreateBot = async (payload: CreateBotRequest) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    const created = await apiClient.createBot(spaceId, payload);
    deps.bots.update((prev) => [created, ...prev]);
    deps.selectedBotId.set(created.id);
    pushToast({ title: `已创建 AI 同事：${created.name}`, severity: "success" });
  };

  const handleCreateRoom = async (payload: CreateBotThreadRequest) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    const created = await apiClient.createBotThread(spaceId, payload);
    deps.threads.update((prev) => [created, ...prev]);
    deps.activeThreadId.set(created.id);
    deps.messages.set([]);
    deps.persistCurrentLayout(created.id);
    pushToast({ title: `已创建协作房间：${created.title}`, severity: "success" });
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
      deps.bots.update((list) => list.map((b) => (b.id === updatedBot.id ? updatedBot : b)));
      deps.activeBindings.set(updatedBindings);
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
      deps.teamTasks.update((prev) => [created, ...prev]);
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
    deps.triggerSaving.set(true);
    try {
      const created = await apiClient.createBotTrigger(spaceId, botId, req);
      deps.triggers.update((prev) => [created, ...prev]);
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
      deps.triggerSaving.set(false);
    }
  };

  const handleToggleTrigger = async (triggerId: string, enabled: boolean) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    deps.triggerSaving.set(true);
    try {
      const updated = await apiClient.updateBotTrigger(spaceId, triggerId, { enabled });
      deps.triggers.update((prev) => prev.map((tr) => (tr.id === updated.id ? updated : tr)));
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
      deps.triggerSaving.set(false);
    }
  };

  const handleDeleteTrigger = async (triggerId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    deps.triggerSaving.set(true);
    try {
      await apiClient.deleteBotTrigger(spaceId, triggerId);
      deps.triggers.update((prev) => prev.filter((tr) => tr.id !== triggerId));
      pushToast({ title: "已删除触发器", severity: "neutral" });
    } catch (err) {
      pushToast({
        title: "删除触发器失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      deps.triggerSaving.set(false);
    }
  };

  const handleLoadTriggerRuns = async (triggerId: string) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    deps.loadingRunsId.set(triggerId);
    try {
      const list = await apiClient.listBotTriggerRuns(spaceId, triggerId, 20);
      deps.runsByTriggerId.update((prev) => ({
        ...prev,
        [triggerId]: Array.isArray(list) ? list : [],
      }));
    } catch {
      deps.runsByTriggerId.update((prev) => ({ ...prev, [triggerId]: [] }));
    } finally {
      if (deps.loadingRunsId() === triggerId) deps.loadingRunsId.set(null);
    }
  };

  const handleRunTrigger = async (triggerId: string): Promise<RunBotTriggerResponse | null> => {
    const spaceId = activeSpaceId();
    if (!spaceId) return null;
    deps.runningTriggerId.set(triggerId);
    try {
      const res = await apiClient.runBotTrigger(spaceId, triggerId, { source: "manual" });
      deps.triggers.update((prev) =>
        prev.map((tr) => (tr.id === res.trigger.id ? res.trigger : tr)),
      );
      deps.runsByTriggerId.update((prev) => {
        const existing = prev[triggerId] ?? [];
        const deduped = existing.filter((r) => r.id !== res.run.id);
        return { ...prev, [triggerId]: [res.run, ...deduped] };
      });

      const posted = res.posted_messages ?? [];
      if (posted.length > 0) {
        for (const m of posted) deps.liveTracker.markLive(m.id);
        const latest = posted[posted.length - 1];
        const targetThreadId = latest.thread_id;
        deps.threadPreviews.update((prev) => ({ ...prev, [targetThreadId]: latest.content }));
        if (deps.activeThreadId() === targetThreadId) {
          deps.messages.update((prev) => {
            const seen = new Set(prev.map((m) => m.id));
            const fresh = posted.filter((m) => !seen.has(m.id));
            return fresh.length > 0 ? [...prev, ...fresh] : prev;
          });
        } else if (!deps.activeThreadId()) {
          deps.activeThreadId.set(targetThreadId);
          deps.messages.set(posted);
        }
      } else if (res.run.thread_id && deps.activeThreadId() === res.run.thread_id) {
        await deps.loadMessages(res.run.thread_id);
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
      if (deps.runningTriggerId() === triggerId) deps.runningTriggerId.set(null);
    }
  };

  const handleSaveCodeAsPage = async (payload: SaveCodeAsPagePayload) => {
    const spaceId = activeSpaceId();
    if (!spaceId) return;
    const title = `${payload.language || "code"} 代码片段 ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    const markdown = `\`\`\`${payload.language || "text"}\n${payload.code}\n\`\`\``;
    try {
      const created = await apiClient.createKbNode(spaceId, {
        title,
        kind: "page",
        content_markdown: markdown,
      });
      pushToast({
        title: t("agent.code.savedPageToast", { title: created.title || title }),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: "保存代码片段失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  return {
    handleCreateBot,
    handleCreateRoom,
    handleSaveBotAndBindings,
    handleCreateTeamTask,
    handleCreateTrigger,
    handleToggleTrigger,
    handleDeleteTrigger,
    handleLoadTriggerRuns,
    handleRunTrigger,
    handleSaveCodeAsPage,
  };
}
