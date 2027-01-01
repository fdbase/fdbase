/**
 * botsStreamController — Extracted SSE coalescer, AbortController stop (`ZC-06`),
 * message send/compact/regenerate, queue controls, and workspace refs provider for `BotsView`.
 */
import type { Signal } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import {
  activeSpaceId,
  clearBotAttentionDot,
  navigate,
  pushToast,
  subscribeBotEvent,
} from "../../lib/store";
import type {
  BotSummary,
  BotThreadMessage,
  BotThreadSummary,
  GatewayModelItem,
  ReasoningEffortLevel,
  WorkspaceNode,
} from "../../lib/types";
import type { WorkspaceRefItem } from "../agent/chatWorkspaceRefs";
import type { ComposerAttachment } from "../agent/composerAttachments";
import type { ComposerSendPayloadMeta } from "../agent/ZCodeComposer";
import {
  createDeltaCoalescer,
  type DeltaCoalescer,
  dequeueFollowUp,
  enqueueFollowUp,
  type QueuedMessageItem,
  removeQueuedFollowUp,
} from "../agent/zcodeChatModel";
import {
  type BotStreamingReply,
  clearCompletedStreamsForThread,
  reduceBotReplyDelta,
  reduceBotThinkingDelta,
  reduceBotToolStep,
} from "./botsData";
import {
  type BotsStreamErrorState,
  buildCompactedThreadPrompt,
  classifyBotsError,
  type LiveMessageTracker,
} from "./botsHelpers";
import type { ToolTraceStep } from "./MessageRichBlocks";

export interface BotsStreamControllerDeps {
  bots: Signal<BotSummary[]>;
  threads: Signal<BotThreadSummary[]>;
  messages: Signal<BotThreadMessage[]>;
  threadPreviews: Signal<Record<string, string>>;
  spaceNodes: Signal<WorkspaceNode[]>;
  streamingByKey: Signal<Record<string, BotStreamingReply>>;
  liveToolStepsByThread: Signal<Record<string, ToolTraceStep[]>>;
  gatewayModels: Signal<GatewayModelItem[]>;
  selectedModelId: Signal<string | null>;
  reasoningEffort: Signal<ReasoningEffortLevel>;
  queuedMessages: Signal<QueuedMessageItem[]>;
  queuePaused: Signal<boolean>;
  attachments: Signal<ComposerAttachment[]>;
  contextCompacting: Signal<boolean>;
  sseStatus: Signal<"connected" | "reconnecting" | "offline">;
  sseAttempt: Signal<number>;
  streamError: Signal<BotsStreamErrorState | null>;
  partialInterrupted: Signal<boolean>;
  sending: Signal<boolean>;
  activeThreadId: Signal<string | null>;
  activeThread: () => BotThreadSummary | null;
  selectedBot: () => BotSummary | null;
  supportedEffortLevels: () => ReasoningEffortLevel[];
  liveTracker: LiveMessageTracker;
  loadMessages: (threadId: string) => Promise<void>;
  loadApprovals: () => Promise<void>;
  onSelectModel: (model: GatewayModelItem) => void;
}

export function createBotsStreamController(deps: BotsStreamControllerDeps) {
  let activeSendAbort: AbortController | null = null;
  let activeSendEpoch = 0;
  let awayFromBottom = false;
  let lastAttemptedSend: { text: string; meta?: ComposerSendPayloadMeta } | null = null;

  const coalescers = new Map<
    string,
    {
      coalescer: DeltaCoalescer;
      meta: {
        space_id: string;
        thread_id: string;
        bot_id: string;
        bot_slug: string;
        bot_name: string;
      };
    }
  >();

  const flushAndDisposeCoalescers = (threadId?: string) => {
    for (const [key, entry] of coalescers.entries()) {
      if (threadId && entry.meta.thread_id !== threadId) continue;
      entry.coalescer.flush();
      entry.coalescer.dispose();
      coalescers.delete(key);
    }
  };

  const setAwayFromBottom = (away: boolean) => {
    awayFromBottom = away;
    for (const entry of coalescers.values()) {
      entry.coalescer.setAwayFromBottom(away);
    }
  };

  const getOrCreateCoalescer = (meta: {
    space_id: string;
    thread_id: string;
    bot_id: string;
    bot_slug: string;
    bot_name: string;
  }): DeltaCoalescer => {
    const key = `${meta.thread_id}:${meta.bot_id}`;
    const existing = coalescers.get(key);
    if (existing) {
      existing.meta = meta;
      return existing.coalescer;
    }
    const coalescer = createDeltaCoalescer(
      (chunk) => {
        if (chunk.thinking) {
          deps.streamingByKey.update((prev) =>
            reduceBotThinkingDelta(prev, {
              space_id: meta.space_id,
              room_id: meta.thread_id,
              thread_id: meta.thread_id,
              bot_id: meta.bot_id,
              bot_slug: meta.bot_slug,
              bot_name: meta.bot_name,
              delta: chunk.thinking,
              done: false,
            }),
          );
        }
        if (chunk.text) {
          deps.streamingByKey.update((prev) =>
            reduceBotReplyDelta(prev, {
              space_id: meta.space_id,
              thread_id: meta.thread_id,
              bot_id: meta.bot_id,
              bot_slug: meta.bot_slug,
              bot_name: meta.bot_name,
              delta: chunk.text,
              done: false,
            }),
          );
        }
      },
      { windowMs: 16, awayWindowMs: 80 },
    );
    coalescer.setAwayFromBottom(awayFromBottom);
    coalescers.set(key, { coalescer, meta });
    return coalescer;
  };

  const handleEnqueueMessage = (text: string) => {
    const clean = text.trim();
    if (clean) deps.queuedMessages.update((prev) => enqueueFollowUp(prev, clean));
  };

  const handleRemoveQueuedMessage = (id: string) => {
    deps.queuedMessages.update((prev) => removeQueuedFollowUp(prev, id));
  };

  const handleQueueReorder = (from: number, to: number) => {
    deps.queuedMessages.update((prev) => {
      if (from < 0 || to < 0 || from >= prev.length || to >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(from, 1);
      copy.splice(to, 0, moved);
      return copy;
    });
  };

  const handleQueueEdit = (id: string, text: string) => {
    const clean = text.trim();
    if (!clean) return;
    deps.queuedMessages.update((prev) =>
      prev.map((item) => (item.id === id ? { ...item, text: clean } : item)),
    );
  };

  const handleQueuePromote = (id: string) => {
    deps.queuedMessages.update((prev) => {
      const idx = prev.findIndex((item) => item.id === id);
      if (idx <= 0) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(idx, 1);
      return [moved, ...copy];
    });
  };

  const drainNextQueuedMessage = () => {
    if (deps.sending() || deps.queuePaused()) return;
    const { next, rest } = dequeueFollowUp(deps.queuedMessages());
    if (!next) return;
    deps.queuedMessages.set(rest);
    queueMicrotask(() => {
      void handleSendMessage(next.text);
    });
  };

  /** ZC-06 P0 Fix: Real AbortController + stream stop handler (<200ms response). */
  const handleStopSending = () => {
    const tid = deps.activeThreadId();
    activeSendEpoch += 1;
    if (activeSendAbort) {
      activeSendAbort.abort();
      activeSendAbort = null;
    }
    flushAndDisposeCoalescers(tid ?? undefined);

    let hadPartial = false;
    if (tid) {
      deps.streamingByKey.update((prev) => {
        const next: Record<string, BotStreamingReply> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (v.thread_id === tid && !v.done) {
            if (v.content.trim().length > 0 || (v.thinking ?? "").trim().length > 0) {
              hadPartial = true;
            }
            next[k] = { ...v, done: true, thinking_done: true };
          } else {
            next[k] = v;
          }
        }
        return next;
      });
    }

    deps.sending.set(false);
    if (hadPartial) deps.partialInterrupted.set(true);
    if (deps.queuedMessages().length > 0) deps.queuePaused.set(true);
    pushToast({ title: "已停止生成", severity: "neutral" });
  };

  const handleSendMessage = async (text: string, meta?: ComposerSendPayloadMeta) => {
    const spaceId = activeSpaceId();
    const attachList = meta?.attachments ?? deps.attachments();
    const refList = meta?.contextRefs ?? [];
    const parts: string[] = [];
    if (refList.length > 0) {
      parts.push(refList.map((r) => `[引用: ${r.label}](${r.uri})`).join(" "));
    }
    if (attachList.length > 0) {
      parts.push(
        attachList
          .map((a) =>
            a.kind === "clipboard-text" && a.textContent
              ? `\n\`\`\`text\n${a.textContent}\n\`\`\``
              : `[附件: ${a.name}]`,
          )
          .join("\n"),
      );
    }
    if (text.trim()) parts.push(text.trim());
    const finalContent = parts.join("\n\n").trim();

    if (!finalContent || !spaceId || deps.sending()) return;

    let targetThreadId = deps.activeThreadId();
    if (!targetThreadId) {
      const defaultBot = deps.selectedBot();
      try {
        const created = await apiClient.createBotThread(spaceId, {
          title: defaultBot ? `与 ${defaultBot.name} 直聊` : "协作房间",
          participant_bot_ids: defaultBot ? [defaultBot.id] : [],
        });
        deps.threads.update((prev) => [created, ...prev]);
        deps.activeThreadId.set(created.id);
        targetThreadId = created.id;
      } catch (err) {
        deps.streamError.set(classifyBotsError(err));
        return;
      }
    }

    lastAttemptedSend = { text, meta };
    deps.streamError.set(null);
    deps.partialInterrupted.set(false);
    deps.sending.set(true);

    const controller = new AbortController();
    activeSendAbort = controller;
    activeSendEpoch += 1;
    const myEpoch = activeSendEpoch;

    const abortPromise = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      controller.signal.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });

    try {
      const supported = deps.supportedEffortLevels();
      const res = await Promise.race([
        apiClient.postBotThreadMessage(spaceId, targetThreadId, finalContent, {
          reasoning_effort: supported.length > 0 ? deps.reasoningEffort() : undefined,
          model: deps.selectedModelId() || undefined,
        }),
        abortPromise,
      ]);

      if (myEpoch !== activeSendEpoch || controller.signal.aborted) return;

      const appended: BotThreadMessage[] = [
        res.user_message,
        ...(res.dispatched_bot_replies ?? []),
        ...(res.summary_message ? [res.summary_message] : []),
      ];
      for (const m of appended) deps.liveTracker.markLive(m.id);
      deps.messages.update((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const fresh = appended.filter((m) => !seen.has(m.id));
        return [...prev, ...fresh];
      });
      deps.streamingByKey.update((prev) => clearCompletedStreamsForThread(prev, targetThreadId!));
      deps.attachments.set([]);
      const latest = appended[appended.length - 1];
      if (latest) {
        deps.threadPreviews.update((prev) => ({ ...prev, [targetThreadId!]: latest.content }));
      }
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        return;
      }
      const classified = classifyBotsError(err);
      deps.streamError.set(classified);
      if (deps.queuedMessages().length > 0) deps.queuePaused.set(true);
      pushToast({ title: classified.title, description: classified.detail, severity: "danger" });
    } finally {
      if (myEpoch === activeSendEpoch) {
        activeSendAbort = null;
        deps.sending.set(false);
        drainNextQueuedMessage();
      }
    }
  };

  const handleCompactContext = async () => {
    const tid = deps.activeThreadId();
    if (!tid || deps.contextCompacting() || deps.messages().length === 0) return;
    deps.contextCompacting.set(true);
    try {
      const compactMarker: BotThreadMessage = {
        id: `compact-${Date.now()}`,
        org_id: deps.activeThread()?.org_id ?? "",
        thread_id: tid,
        sender_type: "system",
        sender_user_id: null,
        sender_bot_id: null,
        content: t("agent.context.compactedDivider"),
        mentioned_bot_slugs: [],
        is_summary: true,
        rev: (deps.messages()[deps.messages().length - 1]?.rev ?? 0) + 1,
        created_at: new Date().toISOString(),
      };
      deps.liveTracker.markLive(compactMarker.id);
      const compactPrompt = buildCompactedThreadPrompt(deps.messages());
      deps.messages.update((prev) => [...prev.slice(-4), compactMarker]);
      pushToast({
        title: t("agent.context.compactedDivider"),
        description: compactPrompt.slice(0, 60),
        severity: "success",
      });
    } finally {
      deps.contextCompacting.set(false);
    }
  };

  const handleRegenerateLastReply = async () => {
    const lastUser = [...deps.messages()].reverse().find((m) => m.sender_type === "user");
    const prompt = lastUser?.content || lastAttemptedSend?.text;
    if (!prompt) return;
    if (deps.sending()) handleStopSending();
    deps.partialInterrupted.set(false);
    await handleSendMessage(prompt);
  };

  const handleRetryStreamError = () => {
    if (lastAttemptedSend) {
      void handleSendMessage(lastAttemptedSend.text, lastAttemptedSend.meta);
    }
  };

  const handleSwitchFallbackModel = () => {
    const list = deps.gatewayModels();
    if (list.length <= 1) {
      navigate("settings", { settingsSection: "providers" });
      return;
    }
    const idx = list.findIndex((m) => m.id === deps.selectedModelId());
    const next = list[(idx + 1) % list.length];
    deps.onSelectModel(next);
    pushToast({ title: `已切换至备用模型：${next.display_name || next.id}`, severity: "neutral" });
  };

  const workspaceRefsProvider = (query: string): WorkspaceRefItem[] => {
    const q = query.trim().toLowerCase();
    const botItems: WorkspaceRefItem[] = [
      {
        id: "bot:all",
        group: "bot",
        label: "全体同事",
        subtitle: "@all",
        uri: "bot:all",
        slug: "all",
        testID: "bots-ref-all",
      },
      ...deps
        .bots()
        .filter((b) => b.enabled)
        .map((b): WorkspaceRefItem => ({
          id: `bot:${b.id}`,
          group: "bot",
          label: b.name,
          subtitle: `@${b.slug}`,
          uri: `bot:${b.slug}`,
          slug: b.slug,
          testID: `bots-ref-${b.slug}`,
        })),
    ];

    const nodeItems: WorkspaceRefItem[] = deps
      .spaceNodes()
      .filter(
        (n) =>
          n.node_kind === "page" || n.node_kind === "table" || n.node_kind === "file",
      )
      .map((n): WorkspaceRefItem => {
        const group =
          n.node_kind === "table" ? "table" : n.node_kind === "file" ? "file" : "page";
        return {
          id: `${group}:${n.id}`,
          group,
          label: n.title_cache || n.id,
          subtitle: n.node_kind,
          uri: n.target_uri || `fdb://${group}/${n.id}`,
        };
      });

    const combined = [...botItems, ...nodeItems];
    if (!q) return combined.slice(0, 12);
    return combined
      .filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          (item.subtitle ?? "").toLowerCase().includes(q) ||
          (item.slug ?? "").toLowerCase().includes(q),
      )
      .slice(0, 12);
  };

  const stopBotEvents = subscribeBotEvent((ev) => {
    const currentSpace = activeSpaceId();
    if (ev.payload.space_id && currentSpace && ev.payload.space_id !== currentSpace) return;

    if (ev.type === "bot_thinking_delta") {
      const threadId = ev.payload.thread_id || ev.payload.room_id;
      if (ev.payload.done || !ev.payload.delta) {
        flushAndDisposeCoalescers(threadId);
        deps.streamingByKey.update((prev) => reduceBotThinkingDelta(prev, ev.payload));
      } else {
        getOrCreateCoalescer({
          space_id: ev.payload.space_id,
          thread_id: threadId,
          bot_id: ev.payload.bot_id,
          bot_slug: ev.payload.bot_slug || "bot",
          bot_name: ev.payload.bot_name || ev.payload.bot_slug || "AI 同事",
        }).pushThinking(ev.payload.delta);
      }
      return;
    }

    if (ev.type === "bot_reply_delta") {
      if (deps.sseStatus() !== "connected") {
        deps.sseStatus.set("connected");
        deps.sseAttempt.set(0);
      }
      if (ev.payload.done) {
        flushAndDisposeCoalescers(ev.payload.thread_id);
        deps.streamingByKey.update((prev) => reduceBotReplyDelta(prev, ev.payload));
        if (ev.payload.thread_id === deps.activeThreadId()) {
          void deps.loadMessages(ev.payload.thread_id);
          drainNextQueuedMessage();
        }
      } else if (ev.payload.delta) {
        getOrCreateCoalescer({
          space_id: ev.payload.space_id,
          thread_id: ev.payload.thread_id,
          bot_id: ev.payload.bot_id,
          bot_slug: ev.payload.bot_slug || "bot",
          bot_name: ev.payload.bot_name || ev.payload.bot_slug || "AI 同事",
        }).pushText(ev.payload.delta);
      }
      return;
    }

    if (ev.type === "bot_tool_step") {
      deps.liveToolStepsByThread.update((prev) => reduceBotToolStep(prev, ev.payload));
      if (ev.payload.approval_id) void deps.loadApprovals();
      return;
    }

    if (ev.type === "bot_activity") {
      if (ev.payload.action === "sse_reconnecting" || ev.payload.action === "sse_disconnected") {
        deps.sseStatus.set(ev.payload.action === "sse_disconnected" ? "offline" : "reconnecting");
        deps.sseAttempt.update((n) => n + 1);
        return;
      }
      if (ev.payload.action === "sse_connected") {
        deps.sseStatus.set("connected");
        deps.sseAttempt.set(0);
        return;
      }
      const targetThreadId = ev.payload.thread_id;
      if (targetThreadId && targetThreadId === deps.activeThreadId()) {
        void deps.loadMessages(targetThreadId);
        clearBotAttentionDot(ev.payload.bot_id, targetThreadId);
      }
      if (ev.payload.attention_dot === "pending_approval") void deps.loadApprovals();
    }
  });

  const dispose = () => {
    stopBotEvents();
    flushAndDisposeCoalescers();
    activeSendAbort?.abort();
    activeSendAbort = null;
  };

  return {
    flushAndDisposeCoalescers,
    setAwayFromBottom,
    handleEnqueueMessage,
    handleRemoveQueuedMessage,
    handleQueueReorder,
    handleQueueEdit,
    handleQueuePromote,
    handleStopSending,
    handleSendMessage,
    handleCompactContext,
    handleRegenerateLastReply,
    handleRetryStreamError,
    handleSwitchFallbackModel,
    workspaceRefsProvider,
    dispose,
  };
}
