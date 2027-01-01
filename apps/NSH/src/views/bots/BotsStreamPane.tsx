/**
 * BotsStreamPane — ZCode-grade centered conversation canvas for AI Colleagues (`core.bots`):
 * - Centered `max-w-[780px]` reading column with inverted `<List>`, `G2` concentric corners,
 *   and `createMessageEnterMotion` entrance motion
 * - Smart scroll-to-bottom + `createFloatingPillMotion` floating "回到底部" pill
 * - Real-time `bot_thinking_delta` (`ReasoningBlock` auto-expanded while streaming, auto-collapses on done)
 *   + `bot_reply_delta` streaming bubbles + `bot_tool_step` (`ToolGroupBlock` with read/search grouping)
 * - Rich Markdown segments (`CodeBlockCard` with copy + `ToolTraceCollapsible` + `MessageActionBar`)
 * - Width-locked inline HITL approval cards wired to `/api/v1/approvals/${id}/decide`
 * - Unified single-box `ZCodeComposer` (`rounded-[22px]`) with `ModelSelectorPopover`,
 *   Thought Level cycle button, Context Usage indicator, queued follow-up pills,
 *   keyboard-navigable `@mention` picker, quote-reply banner, and fixed `28×28` Send ↔ Stop slot
 */
import { cleanup, computed, createMotion, effect, type JSX, List, type ListRef, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  ApprovalItem,
  BotSummary,
  BotThreadMessage,
  BotThreadSummary,
  GatewayModelItem,
  ReasoningEffortLevel,
} from "../../lib/types";
import { ToneBadge, ToneButton, ToneEmpty, ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  createFloatingPillMotion,
  G2,
} from "../agent/motionPresets";
import { ReasoningBlock } from "../agent/ReasoningBlock";
import { ToolGroupBlock } from "../agent/ToolGroupBlock";
import { ZCodeComposer } from "../agent/ZCodeComposer";
import {
  collapseAdjacentSettledApprovals,
  createSeenMotionGate,
  formatApprovalPresentation,
  mapApprovalStatusToOutcome,
  type QueuedMessageItem,
  reduceStreamingExitState,
  type SeenMotionGate,
  STREAM_COLLAPSE_EXIT_MS,
  type StreamingExitState,
  toolTraceStepsToUnifiedSteps,
} from "../agent/zcodeChatModel";
import {
  formatShortTime,
  type BotStreamingReply,
} from "./botsData";
import {
  extractApprovalIdsFromContent,
  formatQuotedMessage,
  InlineApprovalCard,
  MessageActionBar,
  MessageRichBody,
  SettledApprovalGroupRow,
  type ToolTraceStep,
} from "./MessageRichBlocks";
import type { BotsDrawerMode, BotsDrawerTab } from "./BotsDrawer";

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
  contextWindow?: number;
  supportedEffortLevels?: ReasoningEffortLevel[];
  reasoningEffort?: ReasoningEffortLevel;
  queuedMessages?: QueuedMessageItem[];
  loading: boolean;
  loadError: string | null;
  messagesLoading: boolean;
  sending: boolean;
  drawerMode: BotsDrawerMode;
  onRetryLoad: () => void;
  onCreateBot: () => void;
  onOpenDrawer: (mode: BotsDrawerTab) => void;
  onSelectModel?: (model: GatewayModelItem) => void;
  onCycleEffort?: () => void;
  onEnqueueMessage?: (content: string) => void;
  onRemoveQueuedMessage?: (id: string) => void;
  onSendMessage: (content: string) => Promise<void>;
  onStopSending?: () => void;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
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

function FloatingScrollBottomPill(props: { onPress: () => void }): JSX.Element {
  const motion = createFloatingPillMotion();
  return (
    <View style={motion.style} class="absolute bottom-2 self-center">
      <Button
        testID="bots-scroll-bottom"
        style={AGENT_MOTION.press}
        onPress={props.onPress}
        class="h-7 px-3 rounded-full bg-panel border border-outline shadow-tone-s flex-row items-center gap-1 active:scale-[0.97]"
      >
        <ToneIcon name="chevron-down" size={12} class="tint-foreground" />
        <Text class="text-xs font-medium text-foreground">回到底部</Text>
      </Button>
    </View>
  );
}

function BotMessageRow(props: {
  message: BotThreadMessage;
  senderLabel: string;
  linkedApprovals: ApprovalItem[];
  motionGate: SeenMotionGate;
  isAtBottom: boolean;
  onQuote: (ref: QuotedMessageRef) => void;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => Promise<void>;
}): JSX.Element {
  const isUser = () => props.message.sender_type === "user";
  const isSystem = () => props.message.sender_type === "system";
  const motionDecision = props.motionGate.resolve({
    id: props.message.id,
    isUser: isUser(),
    isAtBottom: props.isAtBottom,
  });
  const motion = motionDecision.animate
    ? createMotion({
        enter: {
          keyframes: {
            opacity: [0, 1],
            translateY: motionDecision.translateY,
            scale: motionDecision.scale,
          },
          duration: motionDecision.durationMs,
          easing: motionDecision.easing,
        },
      })
    : { style: {} };

  return (
    <If
      when={isSystem()}
      else={
        <View
          testID={`bots-msg-${props.message.id}`}
          style={motion.style}
          class={`w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"}`}
        >
          <View class="flex-row items-center gap-2 px-1">
            <Text class="text-xs font-medium text-ink-secondary">{props.senderLabel}</Text>
            <If when={props.message.is_summary}>
              <ToneBadge label="汇总" tone="accent" />
            </If>
            <Text class="text-[11px] text-ink-tertiary tabular-nums">
              {formatShortTime(props.message.created_at)}
            </Text>
          </View>

          <View
            style={G2}
            class={`gap-2 ${
              isUser()
                ? "max-w-[85%] rounded-[16px] px-3.5 py-2.5 bg-chat-user"
                : "max-w-full w-full rounded-[14px] px-1 py-1.5 bg-chat-agent"
            }`}
          >
            <MessageRichBody
              content={props.message.content}
              isUser={isUser()}
              testIDPrefix={`bots-msg-${props.message.id}`}
            />

            <If when={props.linkedApprovals.length > 0}>
              <View class="gap-2 pt-1">
                <Each of={props.linkedApprovals} key={(a) => a.id}>
                  {(approval) => (
                    <InlineApprovalCard
                      approval={approval()}
                      onDecide={props.onDecideApproval}
                    />
                  )}
                </Each>
              </View>
            </If>
          </View>

          <MessageActionBar
            content={props.message.content}
            align={isUser() ? "end" : "start"}
            testIDPrefix={`bots-msg-${props.message.id}`}
            onQuote={() =>
              props.onQuote({
                id: props.message.id,
                threadId: props.message.thread_id,
                senderLabel: props.senderLabel,
                content: props.message.content,
              })
            }
          />
        </View>
      }
    >
      <View testID={`bots-msg-${props.message.id}`} class="w-full items-center py-1.5">
        <View class="rounded-full bg-tint-field px-3 py-1">
          <Text class="text-xs text-ink-secondary">{props.message.content}</Text>
        </View>
      </View>
    </If>
  );
}

function BotStreamingRow(props: {
  stream: BotStreamingReply;
  liveToolSteps: ToolTraceStep[];
  approvalsById: Map<string, ApprovalItem>;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => Promise<void>;
}): JSX.Element {
  const motion = createMotion({
    enter: {
      keyframes: { opacity: [0, 1], translateY: [10, 0], scale: [0.96, 1] },
      duration: 220,
      easing: [0.23, 1, 0.32, 1],
    },
  });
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
        <ToneBadge label="回复中" tone="warning" />
      </View>
      <View style={G2} class="max-w-full w-full rounded-[14px] px-1 py-1.5 bg-chat-agent gap-2">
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
              onDecideApproval={props.onDecideApproval}
              testIDPrefix={`bots-stream-${props.stream.bot_id}-live`}
            />
          </View>
        </If>

        <MessageRichBody
          content={props.stream.content}
          streaming={!props.stream.done}
          isUser={false}
          testIDPrefix={`bots-stream-${props.stream.bot_id}`}
        />
      </View>
    </View>
  );
}

export function BotsStreamPane(props: BotsStreamPaneProps): JSX.Element {
  const scrolledUpThreadId = signal<string | null>(null);
  const quotedMessage = signal<QuotedMessageRef | null>(null);
  const streamExit = signal<StreamingExitState>({ visible: false, exiting: false });
  const motionGate = createSeenMotionGate();
  let lastThreadId: string | null = null;
  let exitTimer: ReturnType<typeof setTimeout> | null = null;
  const scrolledUp = computed<boolean>(
    () => Boolean(props.activeThread?.id) && scrolledUpThreadId() === props.activeThread?.id,
  );
  const activeQuote = computed<QuotedMessageRef | null>(() => {
    const q = quotedMessage();
    return q && q.threadId === props.activeThread?.id ? q : null;
  });

  cleanup(() => {
    if (exitTimer !== null) clearTimeout(exitTimer);
  });

  effect(() => {
    const tid = props.activeThread?.id ?? null;
    if (tid !== lastThreadId) {
      lastThreadId = tid;
      motionGate.clear();
      motionGate.seed(props.messages.map((m) => m.id));
    }
  });

  let listRef: ListRef | null = null;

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

  const unlinkedPendingApprovals = computed<ApprovalItem[]>(() =>
    unlinkedApprovals().filter((a) => a.status === "pending"),
  );

  const collapsedUnlinkedSettled = computed(() =>
    collapseAdjacentSettledApprovals(
      unlinkedApprovals()
        .filter((a) => a.status !== "pending")
        .map((a) => {
          const pres = formatApprovalPresentation({ title: a.title, toolName: a.tool_name });
          return {
            id: a.id,
            title: pres.title,
            toolCode: pres.toolCode,
            outcome: mapApprovalStatusToOutcome(a.status),
          };
        }),
    ),
  );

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

  effect(() => {
    const active = hasLiveStreaming();
    const next = reduceStreamingExitState(streamExit(), { type: "stream_change", active });
    if (next.visible !== streamExit().visible || next.exiting !== streamExit().exiting) {
      streamExit.set(next);
    }
    if (exitTimer !== null) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    if (next.exiting) {
      exitTimer = setTimeout(() => {
        exitTimer = null;
        streamExit.set(reduceStreamingExitState(streamExit(), { type: "exit_done" }));
      }, STREAM_COLLAPSE_EXIT_MS);
    }
  });

  const handleSend = async (rawText: string) => {
    const quote = activeQuote();
    const payload = quote
      ? `${formatQuotedMessage(quote.senderLabel, quote.content)}${rawText}`
      : rawText;
    quotedMessage.set(null);
    scrolledUpThreadId.set(null);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.onSendMessage(payload);
  };

  return (
    <View testID="bots-canvas" class="flex-1 flex-col bg-background min-w-0">
      {/* Top 52px Header */}
      <View class="h-[52px] px-5 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <Text testID="bots-active-title" class="text-base font-semibold text-foreground truncate">
            {props.activeThread?.title ??
              (props.selectedBot ? props.selectedBot.name : "AI 同事协作工作台")}
          </Text>
          <If when={streamExit().visible}>
            <View class={streamExit().exiting ? "opacity-40" : ""}>
              <ToneBadge label="回复中" tone="warning" />
            </View>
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
                <View class="flex-1 min-h-0 w-full max-w-[780px] px-5">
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
                      const isAway = ev.offset.y > 12;
                      const nextId = isAway ? (props.activeThread?.id ?? null) : null;
                      if (nextId !== scrolledUpThreadId()) scrolledUpThreadId.set(nextId);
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
                          return (
                            <BotMessageRow
                              message={msg}
                              senderLabel={resolveSenderLabel(msg)}
                              linkedApprovals={linked}
                              motionGate={motionGate}
                              isAtBottom={!scrolledUp()}
                              onQuote={(ref) => quotedMessage.set(ref)}
                              onDecideApproval={props.onDecideApproval}
                            />
                          );
                        })()}
                      >
                        <BotStreamingRow
                          stream={(row() as { kind: "stream"; stream: BotStreamingReply }).stream}
                          liveToolSteps={props.liveToolSteps}
                          approvalsById={approvalsById()}
                          onDecideApproval={props.onDecideApproval}
                        />
                      </If>
                    )}
                  </List>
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

        {/* Floating Scroll-to-Bottom Pill */}
        <If when={scrolledUp()}>
          <FloatingScrollBottomPill
            onPress={() => {
              scrolledUpThreadId.set(null);
              listRef?.scrollToOffset({ offset: 0, animated: true });
            }}
          />
        </If>
      </View>

      {/* Live Tool Steps Strip (when steps arrive before/without a streaming text bubble) */}
      <If when={props.liveToolSteps.length > 0 && props.streamingReplies.length === 0}>
        <View class="items-center px-5 pb-2">
          <View testID="bots-live-tool-steps" class="w-full max-w-[780px]">
            <ToolGroupBlock
              steps={toolTraceStepsToUnifiedSteps(props.liveToolSteps)}
              approvalsById={approvalsById()}
              onDecideApproval={props.onDecideApproval}
              testIDPrefix="bots-live-tool-steps"
            />
          </View>
        </View>
      </If>

      {/* Thread-level Pending & Collapsed Settled HITL Approvals */}
      <If when={unlinkedPendingApprovals().length > 0 || collapsedUnlinkedSettled().length > 0}>
        <View class="items-center px-5 pb-2">
          <View class="w-full max-w-[780px] gap-2">
            <Each
              of={collapsedUnlinkedSettled()}
              key={(e) => (e.kind === "group" ? e.id : e.item.id)}
            >
              {(entry) => <SettledApprovalGroupRow entry={entry()} />}
            </Each>
            <Each of={unlinkedPendingApprovals()} key={(a) => a.id}>
              {(approval) => (
                <InlineApprovalCard
                  approval={approval()}
                  onDecide={props.onDecideApproval}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Unified ZCode Single-Box Native Composer */}
      <ZCodeComposer
        testIDPrefix="bots"
        draftKey={props.activeThread?.id ?? "bots-default"}
        modelTriggerTestID="bots-model-trigger"
        modelPickerTestID="bots-model-picker"
        stopBtnTestID="bots-stop-btn"
        placeholder={
          props.participantBots.length === 1
            ? `向 ${props.participantBots[0].name} 发消息…`
            : "输入消息，键入 @ 呼叫同事或 @all…"
        }
        accessibilityLabel="向 AI 同事发送消息"
        streaming={hasLiveStreaming()}
        hasOpenOverlay={props.drawerMode !== null}
        models={props.gatewayModels ?? []}
        selectedModelId={props.selectedModelId ?? null}
        recentModelIds={props.recentModelIds ?? []}
        selectedModelLabel={props.selectedModelLabel ?? "默认模型"}
        supportedEffortLevels={props.supportedEffortLevels ?? []}
        reasoningEffort={props.reasoningEffort ?? "medium"}
        contextWindow={props.contextWindow ?? 0}
        queuedMessages={props.queuedMessages ?? []}
        quotedMessage={activeQuote()}
        mentionOptions={mentionOptions()}
        quickMentions={quickMentions()}
        autoMentionTrigger={true}
        onSelectModel={(model) => props.onSelectModel?.(model)}
        onCycleEffort={() => props.onCycleEffort?.()}
        onClearQuote={() => quotedMessage.set(null)}
        onRemoveQueued={(id) => props.onRemoveQueuedMessage?.(id)}
        onSend={handleSend}
        onEnqueue={(text) => props.onEnqueueMessage?.(text)}
        onStop={props.onStopSending}
      />
    </View>
  );
}
