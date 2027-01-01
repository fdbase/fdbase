/**
 * BotsStreamPane — ZCode-grade centered conversation canvas for AI Colleagues (`core.bots`):
 * - Shared `ScrollToBottomPill` (`ZC-02`) + `ToneScrollFade` (`ZC-25`) + `ListRef.measureScrollPosition` (`ZC-17`)
 * - Live-Only entrance motion guard (`ZC-14`): zero entrance animation replay on history/scroll recycle
 * - Native `<TextView options={{ streaming }} />` + `CodeBlockCard` toolbar + `ToolGroupBlock` + `HitlApprovalCard` (`ZC-03`/`ZC-05`/`ZC-26`)
 * - Full-window native `onFileDragEnter`/`Leave`/`Drop` Dropzone (`ZC-07`)
 * - SSE reconnect banner + 429/Auth/Quota inline recovery banner + partial content preservation (`ZC-29`)
 * - Unified `ZCodeComposer` wired with `onStopSending` (`ZC-06`), `contextUsedTokens` + `onCompactContext` (`ZC-16`),
 *   `draftKey`, `@bot`+Space `workspaceRefsProvider`, attachments, edit-resend, and queue controls
 */
import { cleanup, computed, effect, type JSX, List, type ListRef, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type {
  ApprovalItem,
  BotSummary,
  BotThreadMessage,
  BotThreadSummary,
  GatewayModelItem,
  ReasoningEffortLevel,
} from "../../lib/types";
import {
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneScrollFade,
  ToneTooltip,
} from "../../ui";
import type { WorkspaceRefItem } from "../agent/chatWorkspaceRefs";
import {
  classifyFileDropEvent,
  type ComposerAttachment,
  createFileDragCounter,
  type FileDropEventLike,
  mergeAttachments,
} from "../agent/composerAttachments";
import { createMessageEnterMotion, G2 } from "../agent/motionPresets";
import { ReasoningBlock } from "../agent/ReasoningBlock";
import { ScrollToBottomPill } from "../agent/ScrollToBottomPill";
import { ToolGroupBlock } from "../agent/ToolGroupBlock";
import {
  type ComposerSendPayloadMeta,
  ZCodeComposer,
} from "../agent/ZCodeComposer";
import {
  type QueuedMessageItem,
  toolTraceStepsToUnifiedSteps,
} from "../agent/zcodeChatModel";
import {
  formatShortTime,
  type BotStreamingReply,
} from "./botsData";
import type { BotsDrawerMode, BotsDrawerTab } from "./BotsDrawer";
import {
  type BotsStreamErrorState,
  createThreadScrollCache,
} from "./botsHelpers";
import {
  BotsInlineRecoveryBanner,
  BotsPartialInterruptedBanner,
  BotsSseReconnectBanner,
} from "./BotsRecoveryBanner";
import {
  extractApprovalIdsFromContent,
  type FileLineLinkRef,
  formatQuotedMessage,
  InlineApprovalCard,
  MessageActionBar,
  MessageRichBody,
  type SaveCodeAsPagePayload,
  type ToolTraceStep,
} from "./MessageRichBlocks";

export interface BotsStreamPaneProps {
  activeThread: BotThreadSummary | null;
  selectedBot: BotSummary | null;
  bots: BotSummary[];
  participantBots: BotSummary[];
  messages: BotThreadMessage[];
  streamingReplies: BotStreamingReply[];
  liveToolSteps: ToolTraceStep[];
  threadApprovals: ApprovalItem[];
  gatewayModels?: GatewayModelItem[];
  selectedModelId?: string | null;
  recentModelIds?: string[];
  selectedModelLabel?: string;
  contextUsedTokens?: number;
  contextWindow?: number;
  contextCompacting?: boolean;
  supportedEffortLevels?: ReasoningEffortLevel[];
  reasoningEffort?: ReasoningEffortLevel;
  queuedMessages?: QueuedMessageItem[];
  queuePaused?: boolean;
  draftKey?: string;
  attachments?: ComposerAttachment[];
  workspaceRefsProvider?: (query: string) => Promise<WorkspaceRefItem[]> | WorkspaceRefItem[];
  isMessageLive?: (id: string) => boolean;
  onMessageSettled?: (id: string) => void;
  sseStatus?: "connected" | "reconnecting" | "offline";
  sseAttempt?: number;
  streamError?: BotsStreamErrorState | null;
  partialInterrupted?: boolean;
  rosterCollapsed?: boolean;
  loading: boolean;
  loadError: string | null;
  messagesLoading: boolean;
  sending: boolean;
  drawerMode: BotsDrawerMode;
  onExpandRoster?: () => void;
  onAwayFromBottomChange?: (away: boolean) => void;
  onRetryLoad: () => void;
  onCreateBot: () => void;
  onOpenDrawer: (mode: BotsDrawerTab) => void;
  onOpenProviderSettings?: () => void;
  onSelectModel?: (model: GatewayModelItem) => void;
  onSelectEffort?: (level: ReasoningEffortLevel) => void;
  onCycleEffort?: () => void;
  onCompactContext?: () => void;
  onEnqueueMessage?: (content: string) => void;
  onRemoveQueuedMessage?: (id: string) => void;
  onQueueReorder?: (from: number, to: number) => void;
  onQueueEdit?: (id: string, text: string) => void;
  onQueuePromote?: (id: string) => void;
  onQueueClearAll?: () => void;
  onToggleQueuePaused?: () => void;
  onAttachmentsChange?: (next: ComposerAttachment[]) => void;
  onSendMessage: (content: string, meta?: ComposerSendPayloadMeta) => Promise<void>;
  onEditResendMessage?: (messageId: string, nextContent: string) => Promise<void>;
  onRegenerateLastReply?: () => Promise<void>;
  onContinueInterrupted?: () => Promise<void>;
  onDismissInterrupted?: () => void;
  onRetryStreamError?: () => void;
  onSwitchFallbackModel?: () => void;
  onDismissStreamError?: () => void;
  onReconnectSse?: () => void;
  onStopSending?: () => void;
  onSaveCodeAsPage?: (payload: SaveCodeAsPagePayload) => void;
  onOpenFileLink?: (link: FileLineLinkRef) => void;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => Promise<void>;
}

interface QuotedMessageRef {
  id: string;
  threadId: string;
  senderLabel: string;
  content: string;
}

type StreamRowItem =
  | { kind: "message"; id: string; message: BotThreadMessage }
  | { kind: "stream"; id: string; stream: BotStreamingReply };

function BotMessageRow(props: {
  message: BotThreadMessage;
  senderLabel: string;
  linkedApprovals: ApprovalItem[];
  approvalsById: Map<string, ApprovalItem>;
  isLive: boolean;
  isLatestBotReply: boolean;
  onSettled?: () => void;
  onQuote: (ref: QuotedMessageRef) => void;
  onEditResend?: () => void;
  onRegenerate?: () => void;
  onSaveCodeAsPage?: (payload: SaveCodeAsPagePayload) => void;
  onOpenFileLink?: (link: FileLineLinkRef) => void;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => Promise<void>;
}): JSX.Element {
  const motion = createMessageEnterMotion(props.isLive);
  if (props.isLive && props.onSettled) {
    queueMicrotask(() => props.onSettled?.());
  }
  const isUser = () => props.message.sender_type === "user";
  const isSystem = () => props.message.sender_type === "system";

  return (
    <If
      when={isSystem()}
      else={
        <View
          testID={`bots-msg-${props.message.id}`}
          style={motion.style}
          class={`group w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"}`}
        >
          <View class="flex-row items-center gap-2 px-1">
            <Text class="text-xs font-medium text-ink-secondary">{props.senderLabel}</Text>
            <If when={props.message.is_summary}>
              <ToneBadge label="汇总" tone="accent" />
            </If>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {formatShortTime(props.message.created_at)}
            </Text>
          </View>

          <View
            style={G2}
            class={`gap-2 ${
              isUser()
                ? "max-w-[85%] rounded-2xl px-3.5 py-2.5 bg-chat-user"
                : "max-w-full w-full rounded-xl px-1 py-1.5 bg-chat-agent"
            }`}
          >
            <MessageRichBody
              content={props.message.content}
              isUser={isUser()}
              onSaveAsPage={props.onSaveCodeAsPage}
              onOpenFileLink={props.onOpenFileLink}
              testIDPrefix={`bots-msg-${props.message.id}`}
            />

            <If when={props.linkedApprovals.length > 0}>
              <View class="gap-2 pt-1">
                <Each of={props.linkedApprovals} key={(a) => a.id}>
                  {(approval) => (
                    <InlineApprovalCard
                      approval={approval()}
                      isLive={props.isLive}
                      onDecide={props.onDecideApproval}
                    />
                  )}
                </Each>
              </View>
            </If>
          </View>

          <MessageActionBar
            content={props.message.content}
            timestamp={formatShortTime(props.message.created_at)}
            align={isUser() ? "end" : "start"}
            hoverReveal={false}
            testIDPrefix={`bots-msg-${props.message.id}`}
            onQuote={() =>
              props.onQuote({
                id: props.message.id,
                threadId: props.message.thread_id,
                senderLabel: props.senderLabel,
                content: props.message.content,
              })
            }
            onEditResend={isUser() ? props.onEditResend : undefined}
            onRegenerate={!isUser() && props.isLatestBotReply ? props.onRegenerate : undefined}
          />
        </View>
      }
    >
      <View testID={`bots-msg-${props.message.id}`} class="w-full items-center py-2">
        <View class="flex-row items-center gap-2 w-full">
          <View class="flex-1 h-[1px] bg-border" />
          <View class="rounded-full bg-tint-field px-3 py-1 shrink-0">
            <Text class="text-xs text-ink-secondary">{props.message.content}</Text>
          </View>
          <View class="flex-1 h-[1px] bg-border" />
        </View>
      </View>
    </If>
  );
}

function BotStreamingRow(props: {
  stream: BotStreamingReply;
  liveToolSteps: ToolTraceStep[];
  approvalsById: Map<string, ApprovalItem>;
  isLive: boolean;
  onSaveCodeAsPage?: (payload: SaveCodeAsPagePayload) => void;
  onOpenFileLink?: (link: FileLineLinkRef) => void;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => Promise<void>;
}): JSX.Element {
  const motion = createMessageEnterMotion(props.isLive);
  const thinkingStreaming = () =>
    Boolean(props.stream.thinking) && !props.stream.thinking_done && !props.stream.done;

  return (
    <View
      testID={`bots-stream-${props.stream.bot_id}`}
      style={motion.style}
      class="w-full py-1.5 gap-1 items-start"
    >
      <View class="flex-row items-center gap-2 px-1">
        <Text class="text-xs font-medium text-ink-secondary">
          {`${props.stream.bot_name} (@${props.stream.bot_slug})`}
        </Text>
        <ToneBadge label={props.stream.done ? "已暂停" : "回复中"} tone={props.stream.done ? "neutral" : "warning"} />
      </View>
      <View style={G2} class="max-w-full w-full rounded-xl px-1 py-1.5 bg-chat-agent gap-2">
        <If when={Boolean(props.stream.thinking)}>
          <ReasoningBlock
            thinking={props.stream.thinking ?? ""}
            streaming={thinkingStreaming()}
            elapsedMs={props.stream.thinking_elapsed_ms}
            testIDPrefix={`bots-stream-${props.stream.bot_id}`}
          />
        </If>

        <If when={props.liveToolSteps.length > 0}>
          <View testID={`bots-stream-${props.stream.bot_id}-live-trace`} class="w-full">
            <ToolGroupBlock
              steps={toolTraceStepsToUnifiedSteps(props.liveToolSteps)}
              approvalsById={props.approvalsById}
              isLive={props.isLive}
              onDecideApproval={props.onDecideApproval}
              testIDPrefix={`bots-stream-${props.stream.bot_id}-live`}
            />
          </View>
        </If>

        <MessageRichBody
          content={props.stream.content}
          streaming={!props.stream.done}
          isUser={false}
          onSaveAsPage={props.onSaveCodeAsPage}
          onOpenFileLink={props.onOpenFileLink}
          testIDPrefix={`bots-stream-${props.stream.bot_id}`}
        />
      </View>
    </View>
  );
}

export function BotsStreamPane(props: BotsStreamPaneProps): JSX.Element {
  const scrolledUpThreadId = signal<string | null>(null);
  const unreadWhileAway = signal(0);
  const quotedMessage = signal<QuotedMessageRef | null>(null);
  const editingMessage = signal<{ id: string; text: string } | null>(null);
  const fileDragActive = signal(false);
  const isUserScrolling = signal(false);

  const dragCounter = createFileDragCounter();
  const scrollCache = createThreadScrollCache(20);
  let scrollSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastThreadId: string | null = props.activeThread?.id ?? null;
  let lastMessageCount = props.messages.length;
  let listRef: ListRef | null = null;

  cleanup(() => {
    if (scrollSettleTimer) {
      clearTimeout(scrollSettleTimer);
      scrollSettleTimer = null;
    }
  });

  const scrolledUp = computed<boolean>(
    () => Boolean(props.activeThread?.id) && scrolledUpThreadId() === props.activeThread?.id,
  );

  // Sync away-from-bottom state to parent's adaptive delta coalescer
  effect(() => {
    const away = scrolledUp();
    props.onAwayFromBottomChange?.(away);
    if (!away && unreadWhileAway() !== 0) {
      queueMicrotask(() => unreadWhileAway.set(0));
    }
  });

  // Track unread message count while scrolled up
  effect(() => {
    const count = props.messages.length;
    if (scrolledUp() && count > lastMessageCount) {
      const delta = count - lastMessageCount;
      queueMicrotask(() => unreadWhileAway.update((n) => n + delta));
    }
    lastMessageCount = count;
  });

  // Capture & restore per-thread scroll position via native `measureScrollPosition` (ZC-17)
  effect(() => {
    const nextTid = props.activeThread?.id ?? null;
    if (nextTid === lastThreadId) return;
    const prevTid = lastThreadId;
    lastThreadId = nextTid;

    if (prevTid && listRef && typeof listRef.measureScrollPosition === "function") {
      const wasAtBottom = scrolledUpThreadId() !== prevTid;
      void listRef
        .measureScrollPosition()
        .then((pos) => {
          if (pos) {
            scrollCache.set(prevTid, {
              index: pos.index,
              offset: pos.offset,
              atBottom: wasAtBottom,
            });
          }
        })
        .catch(() => undefined);
    }

    queueMicrotask(() => {
      editingMessage.set(null);
      unreadWhileAway.set(0);
      if (nextTid) {
        const saved = scrollCache.get(nextTid);
        if (saved && !saved.atBottom) {
          scrolledUpThreadId.set(nextTid);
          listRef?.scrollToIndex({ index: saved.index, animated: false });
        } else {
          scrolledUpThreadId.set(null);
        }
      } else {
        scrolledUpThreadId.set(null);
      }
    });
  });

  const activeQuote = computed<QuotedMessageRef | null>(() => {
    const q = quotedMessage();
    return q && q.threadId === props.activeThread?.id ? q : null;
  });

  const mentionOptions = computed(() => [
    { slug: "all", label: "@all 全体同事", subtitle: "@all", testID: "bots-mention-all" },
    ...props.bots
      .filter((b) => b.enabled)
      .map((b) => ({
        slug: b.slug,
        label: `@${b.slug} · ${b.name}`,
        subtitle: `@${b.slug}`,
        testID: `bots-mention-${b.slug}`,
      })),
  ]);

  const quickMentions = computed(() => [
    { slug: "all", label: "@all", testID: "bots-quick-all" },
    ...props.participantBots.slice(0, 3).map((b) => ({
      slug: b.slug,
      label: `@${b.slug}`,
      testID: `bots-quick-${b.slug}`,
    })),
  ]);

  const resolveSenderLabel = (msg: BotThreadMessage): string => {
    if (msg.sender_type === "user") return "我";
    if (msg.sender_type === "system") return "系统";
    if (msg.sender_bot_id) {
      const found = props.bots.find((b) => b.id === msg.sender_bot_id);
      if (found) return `${found.name} (@${found.slug})`;
    }
    return "AI 同事";
  };

  const latestBotMessageId = computed<string | null>(() => {
    for (let i = props.messages.length - 1; i >= 0; i -= 1) {
      if (props.messages[i].sender_type === "bot") return props.messages[i].id;
    }
    return null;
  });

  const messageLinkedApprovalIds = computed<Set<string>>(() => {
    const ids = new Set<string>();
    for (const msg of props.messages) {
      for (const id of extractApprovalIdsFromContent(msg.content)) {
        ids.add(id);
      }
    }
    return ids;
  });

  const approvalsById = computed<Map<string, ApprovalItem>>(() => {
    const map = new Map<string, ApprovalItem>();
    for (const item of props.threadApprovals) {
      map.set(item.id, item);
    }
    return map;
  });

  const unlinkedApprovals = computed<ApprovalItem[]>(() => {
    const linked = messageLinkedApprovalIds();
    return props.threadApprovals.filter((a) => !linked.has(a.id));
  });

  const invertedRows = computed<StreamRowItem[]>(() => {
    const rows: StreamRowItem[] = [
      ...props.messages.map(
        (m): StreamRowItem => ({ kind: "message", id: `m:${m.id}`, message: m }),
      ),
      ...props.streamingReplies.map(
        (s): StreamRowItem => ({
          kind: "stream",
          id: `s:${s.thread_id}:${s.bot_id}`,
          stream: s,
        }),
      ),
    ];
    return rows.reverse();
  });

  const hasLiveStreaming = computed<boolean>(
    () => props.sending || props.streamingReplies.some((s) => !s.done),
  );

  const handleSend = async (rawText: string, meta?: ComposerSendPayloadMeta) => {
    const quote = activeQuote();
    const payload = quote
      ? `${formatQuotedMessage(quote.senderLabel, quote.content)}${rawText}`
      : rawText;
    quotedMessage.set(null);
    scrolledUpThreadId.set(null);
    unreadWhileAway.set(0);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.onSendMessage(payload, meta);
  };

  const handleFileDrop = (ev: FileDropEventLike) => {
    fileDragActive.set(dragCounter.reset());
    const current = props.attachments ?? [];
    const classified = classifyFileDropEvent(ev, current.length);
    for (const warning of classified.warnings) {
      pushToast({ title: warning, severity: "neutral" });
    }
    if (classified.attachments.length > 0) {
      const merged = mergeAttachments(current, classified.attachments);
      props.onAttachmentsChange?.(merged.next);
    }
  };

  return (
    <View
      testID="bots-canvas"
      class="flex-1 flex-col bg-background min-w-[360px] relative"
      onFileDragEnter={() => fileDragActive.set(dragCounter.enter())}
      onFileDragLeave={() => fileDragActive.set(dragCounter.leave())}
      onFileDrop={(ev) => handleFileDrop(ev as unknown as FileDropEventLike)}
    >
      {/* Top 52px Header */}
      <View class="h-[52px] px-5 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <If when={Boolean(props.rosterCollapsed && props.onExpandRoster)}>
            <Button
              testID="bots-roster-expand-btn"
              accessibilityLabel="展开左侧名册"
              tooltip={<ToneTooltip label="展开左侧名册" placement="bottom" />}
              style={resolveMotionStyle(MOTION.press)}
              onPress={() => props.onExpandRoster?.()}
              class="h-7 w-7 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.96] shrink-0"
            >
              <ToneIcon name="panel-left" size={14} class="tint-ink-secondary" />
            </Button>
          </If>
          <Text testID="bots-active-title" class="text-base font-semibold text-foreground truncate">
            {props.activeThread?.title ??
              (props.selectedBot ? props.selectedBot.name : "AI 同事协作工作台")}
          </Text>
          <If when={hasLiveStreaming()}>
            <ToneBadge label="回复中" tone="warning" />
          </If>
          <If when={props.participantBots.length > 0}>
            <View class="flex-row items-center gap-1 overflow-hidden">
              <Each of={props.participantBots} key={(b) => b.id}>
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
            selected={props.drawerMode === "settings"}
            testID="bots-open-settings-btn"
            onPress={() => props.onOpenDrawer("settings")}
          />
          <ToneButton
            size="sm"
            variant="secondary"
            label="值班触发"
            selected={props.drawerMode === "triggers"}
            testID="bots-open-triggers-btn"
            onPress={() => props.onOpenDrawer("triggers")}
          />
          <ToneButton
            size="sm"
            variant="secondary"
            label="协作派活"
            selected={props.drawerMode === "tasks"}
            testID="bots-open-tasks-btn"
            onPress={() => props.onOpenDrawer("tasks")}
          />
        </View>
      </View>

      {/* ZC-29: SSE Reconnect Micro-Banner */}
      <BotsSseReconnectBanner
        status={props.sseStatus ?? "connected"}
        attempt={props.sseAttempt ?? 0}
        hasPartialContent={props.streamingReplies.some((s) => s.content.trim().length > 0)}
        onReconnectNow={() => props.onReconnectSse?.()}
      />

      {/* Centered Reading Column */}
      <View class="flex-1 min-h-0 items-center relative">
        <If
          when={Boolean(props.loadError)}
          else={
            <If
              when={Boolean(props.activeThread)}
              else={
                <ToneEmpty
                  title={props.loading ? "正在加载 AI 同事…" : "选择一个协作房间或 AI 同事"}
                  description="点击左侧 AI 同事一键发起 1:1 直聊，或创建多同事协作房间。"
                  actionLabel="+ 新建同事"
                  onAction={props.onCreateBot}
                />
              }
            >
              <If
                when={invertedRows().length > 0}
                else={
                  <View class="flex-1 w-full max-w-[780px] items-center justify-center px-5 gap-1.5">
                    <Text class="text-base font-medium text-foreground">
                      {props.messagesLoading
                        ? "加载消息中…"
                        : props.participantBots.length === 1
                          ? `与 ${props.participantBots[0].name} 的直聊已就绪`
                          : "协作房间已就绪"}
                    </Text>
                    <Text class="text-xs text-ink-secondary">
                      {props.participantBots.length === 1
                        ? "直接输入问题即可对话，无需手动 @。"
                        : "在下方输入 @同事名 或 @all 即可呼叫对应 AI 同事协同回复。"}
                    </Text>
                  </View>
                }
              >
                <View class="flex-1 min-h-0 w-full max-w-[780px] px-5 relative">
                  <List
                    ref={(node) => {
                      listRef = node;
                    }}
                    each={invertedRows()}
                    keyExtractor={(item) => item.id}
                    inverted={true}
                    scrollEventThrottle={32}
                    class="flex-1"
                    contentClass="py-4 gap-1"
                    testID="bots-message-list"
                    onScroll={(ev) => {
                      const isAway = ev.offset.y > 48;
                      const nextId = isAway ? (props.activeThread?.id ?? null) : null;
                      if (nextId !== scrolledUpThreadId()) scrolledUpThreadId.set(nextId);
                      if (!isUserScrolling()) isUserScrolling.set(true);
                      if (scrollSettleTimer) clearTimeout(scrollSettleTimer);
                      scrollSettleTimer = setTimeout(() => {
                        isUserScrolling.set(false);
                        scrollSettleTimer = null;
                      }, 140);
                    }}
                  >
                    {(row) => (
                      <If
                        when={row().kind === "stream"}
                        else={(() => {
                          const msg = (row() as { kind: "message"; message: BotThreadMessage })
                            .message;
                          const linkedIds = extractApprovalIdsFromContent(msg.content);
                          const linked = linkedIds
                            .map((id) => approvalsById().get(id))
                            .filter((a): a is ApprovalItem => Boolean(a));
                          const live =
                            !isUserScrolling() && Boolean(props.isMessageLive?.(msg.id));
                          return (
                            <BotMessageRow
                              message={msg}
                              senderLabel={resolveSenderLabel(msg)}
                              linkedApprovals={linked}
                              approvalsById={approvalsById()}
                              isLive={live}
                              isLatestBotReply={latestBotMessageId() === msg.id}
                              onSettled={() => props.onMessageSettled?.(msg.id)}
                              onQuote={(ref) => quotedMessage.set(ref)}
                              onEditResend={
                                props.onEditResendMessage
                                  ? () => editingMessage.set({ id: msg.id, text: msg.content })
                                  : undefined
                              }
                              onRegenerate={
                                props.onRegenerateLastReply
                                  ? () => void props.onRegenerateLastReply?.()
                                  : undefined
                              }
                              onSaveCodeAsPage={props.onSaveCodeAsPage}
                              onOpenFileLink={props.onOpenFileLink}
                              onDecideApproval={props.onDecideApproval}
                            />
                          );
                        })()}
                      >
                        <BotStreamingRow
                          stream={(row() as { kind: "stream"; stream: BotStreamingReply }).stream}
                          liveToolSteps={props.liveToolSteps}
                          approvalsById={approvalsById()}
                          isLive={!isUserScrolling()}
                          onSaveCodeAsPage={props.onSaveCodeAsPage}
                          onOpenFileLink={props.onOpenFileLink}
                          onDecideApproval={props.onDecideApproval}
                        />
                      </If>
                    )}
                  </List>
                  <ToneScrollFade showTop={true} showBottom={scrolledUp()} surface="background" />
                </View>
              </If>
            </If>
          }
        >
          <ToneEmpty
            title="加载 AI 同事工作台失败"
            description={props.loadError ?? ""}
            actionLabel="重试"
            onAction={props.onRetryLoad}
          />
        </If>

        {/* Shared Floating Scroll-to-Bottom Pill (ZC-02) */}
        <ScrollToBottomPill
          visible={scrolledUp()}
          streaming={hasLiveStreaming()}
          unreadCount={unreadWhileAway()}
          testID="bots-scroll-bottom"
          onPress={() => {
            scrolledUpThreadId.set(null);
            unreadWhileAway.set(0);
            listRef?.scrollToOffset({ offset: 0, animated: true });
          }}
        />
      </View>

      {/* Live Tool Steps Strip (when steps arrive before/without a streaming text bubble) */}
      <If when={props.liveToolSteps.length > 0 && props.streamingReplies.length === 0}>
        <View class="items-center px-5 pb-2">
          <View testID="bots-live-tool-steps" class="w-full max-w-[780px]">
            <ToolGroupBlock
              steps={toolTraceStepsToUnifiedSteps(props.liveToolSteps)}
              approvalsById={approvalsById()}
              isLive={!isUserScrolling()}
              onDecideApproval={props.onDecideApproval}
              testIDPrefix="bots-live-tool-steps"
            />
          </View>
        </View>
      </If>

      {/* Thread-level Pending Inline HITL Approvals (unified HitlApprovalCard) */}
      <If when={unlinkedApprovals().length > 0}>
        <View class="items-center px-5 pb-2">
          <View class="w-full max-w-[780px] gap-2">
            <Each of={unlinkedApprovals()} key={(a) => a.id}>
              {(approval) => (
                <InlineApprovalCard
                  approval={approval()}
                  isLive={!isUserScrolling()}
                  onDecide={props.onDecideApproval}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* ZC-29: Partial Interrupted Continuation Strip */}
      <BotsPartialInterruptedBanner
        visible={Boolean(props.partialInterrupted)}
        onContinue={() => void props.onContinueInterrupted?.()}
        onRegenerate={() => void props.onRegenerateLastReply?.()}
        onDismiss={() => props.onDismissInterrupted?.()}
      />

      {/* ZC-29: 429 / Auth / Quota Inline Actionable Recovery Banner */}
      <BotsInlineRecoveryBanner
        error={props.streamError ?? null}
        onRetry={props.onRetryStreamError}
        onSwitchModel={props.onSwitchFallbackModel}
        onOpenProviders={props.onOpenProviderSettings}
        onDismiss={() => props.onDismissStreamError?.()}
      />

      {/* Unified ZCode Single-Box Native Composer */}
      <ZCodeComposer
        testIDPrefix="bots"
        modelTriggerTestID="bots-model-trigger"
        modelPickerTestID="bots-model-picker"
        stopBtnTestID="bots-stop-btn"
        draftKey={props.draftKey}
        placeholder={
          props.participantBots.length === 1
            ? `向 ${props.participantBots[0].name} 发消息…`
            : "输入消息，键入 @ 呼叫同事或 @all…"
        }
        accessibilityLabel="向 AI 同事发送消息"
        streaming={hasLiveStreaming()}
        models={props.gatewayModels ?? []}
        selectedModelId={props.selectedModelId ?? null}
        recentModelIds={props.recentModelIds ?? []}
        selectedModelLabel={props.selectedModelLabel ?? "默认模型"}
        supportedEffortLevels={props.supportedEffortLevels ?? []}
        reasoningEffort={props.reasoningEffort ?? "medium"}
        contextUsedTokens={props.contextUsedTokens ?? 0}
        contextWindow={props.contextWindow ?? 0}
        contextCompacting={props.contextCompacting}
        queuedMessages={props.queuedMessages ?? []}
        queuePaused={props.queuePaused}
        quotedMessage={activeQuote()}
        editingMessage={editingMessage()}
        attachments={props.attachments ?? []}
        mentionOptions={mentionOptions()}
        quickMentions={quickMentions()}
        workspaceRefsProvider={props.workspaceRefsProvider}
        autoMentionTrigger={true}
        onSelectModel={(model) => props.onSelectModel?.(model)}
        onSelectEffort={(level) => props.onSelectEffort?.(level)}
        onCycleEffort={() => props.onCycleEffort?.()}
        onCompactContext={props.onCompactContext}
        onOpenProviderSettings={props.onOpenProviderSettings}
        onClearQuote={() => quotedMessage.set(null)}
        onCancelEditMessage={() => editingMessage.set(null)}
        onSubmitEditMessage={async (id, text) => {
          editingMessage.set(null);
          await props.onEditResendMessage?.(id, text);
        }}
        onAttachmentsChange={props.onAttachmentsChange}
        onRemoveAttachment={(id) =>
          props.onAttachmentsChange?.((props.attachments ?? []).filter((a) => a.id !== id))
        }
        onRemoveQueued={(id) => props.onRemoveQueuedMessage?.(id)}
        onQueueRemove={(id) => props.onRemoveQueuedMessage?.(id)}
        onQueueReorder={props.onQueueReorder}
        onQueueEdit={props.onQueueEdit}
        onQueuePromote={props.onQueuePromote}
        onQueueClearAll={props.onQueueClearAll}
        onToggleQueuePaused={props.onToggleQueuePaused}
        onSend={handleSend}
        onEnqueue={(text) => props.onEnqueueMessage?.(text)}
        onStop={props.onStopSending}
      />

      {/* ZC-07: Full-Window Solid Tone UI File Dropzone Overlay */}
      <If when={fileDragActive()}>
        <View
          testID="bots-file-dropzone"
          style={{ pointerEvents: "none" }}
          class="absolute inset-0 bg-background/95 items-center justify-center p-6 z-20"
        >
          <View class="w-full max-w-[440px] rounded-xl border border-outline bg-panel px-6 py-8 items-center gap-2 shadow-tone-m">
            <ToneIcon name="upload" size={22} class="tint-foreground" />
            <Text class="text-sm font-medium text-foreground">
              {t("agent.composer.dropFilesHint")}
            </Text>
            <Text class="text-xs text-ink-secondary">
              {t("agent.composer.attachLimitHint")}
            </Text>
          </View>
        </View>
      </If>
    </View>
  );
}
