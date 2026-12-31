/**
 * BotsStreamPane — Codync-aligned centered conversation canvas for AI Colleagues (`core.bots`):
 * - Centered `max-w-[780px]` reading column with inverted `<List>`, `G2` concentric corners,
 *   and `createMessageEnterMotion` entrance motion
 * - Smart scroll-to-bottom + `createFloatingPillMotion` floating "回到底部" pill
 * - Real-time `bot_reply_delta` streaming bubbles + `bot_tool_step` sentence-level collapsible trace
 * - Rich Markdown segments (`CodeBlockCard` with copy + `ToolTraceCollapsible` + `MessageActionBar`)
 * - Width-locked inline HITL approval cards wired to `/api/v1/approvals/${id}/decide`
 * - Single-box `rounded-[22px]` Codync Composer with keyboard-navigable `@mention` picker,
 *   IME `onCompositionChange` guard, quote-reply banner, and fixed `28×28` Send ↔ Stop slot
 */
import { computed, effect, type JSX, keymap, List, type ListRef, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { typographyPrefs } from "../../lib/store";
import type {
  ApprovalItem,
  BotSummary,
  BotThreadMessage,
  BotThreadSummary,
} from "../../lib/types";
import { ToneBadge, ToneButton, ToneEmpty, ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  createFloatingPillMotion,
  createMessageEnterMotion,
  G2,
} from "../agent/motionPresets";
import {
  extractAtMentionQuery,
  filterBotsForMention,
  formatShortTime,
  insertAtMention,
  type BotStreamingReply,
} from "./botsData";
import {
  extractApprovalIdsFromContent,
  formatQuotedMessage,
  InlineApprovalCard,
  MessageActionBar,
  MessageRichBody,
  ToolTraceCollapsible,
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
  loading: boolean;
  loadError: string | null;
  messagesLoading: boolean;
  sending: boolean;
  drawerMode: BotsDrawerMode;
  onRetryLoad: () => void;
  onCreateBot: () => void;
  onOpenDrawer: (mode: BotsDrawerTab) => void;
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
  onQuote: (ref: QuotedMessageRef) => void;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => Promise<void>;
}): JSX.Element {
  const motion = createMessageEnterMotion();
  const isUser = () => props.message.sender_type === "user";
  const isSystem = () => props.message.sender_type === "system";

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
}): JSX.Element {
  const motion = createMessageEnterMotion();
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
        <MessageRichBody
          content={props.stream.content}
          streaming={!props.stream.done}
          isUser={false}
          liveToolSteps={props.liveToolSteps}
          testIDPrefix={`bots-stream-${props.stream.bot_id}`}
        />
      </View>
    </View>
  );
}

export function BotsStreamPane(props: BotsStreamPaneProps): JSX.Element {
  // Independent signals per NSH v0.12
  const composerText = signal("");
  const composerFocused = signal(false);
  const mentionPickerForced = signal(false);
  const mentionActiveIdx = signal(0);
  const scrolledUpThreadId = signal<string | null>(null);
  const quotedMessage = signal<QuotedMessageRef | null>(null);
  const scrolledUp = computed<boolean>(
    () => Boolean(props.activeThread?.id) && scrolledUpThreadId() === props.activeThread?.id,
  );
  const activeQuote = computed<QuotedMessageRef | null>(() => {
    const q = quotedMessage();
    return q && q.threadId === props.activeThread?.id ? q : null;
  });

  let composerComposing = false;
  let listRef: ListRef | null = null;

  const activeMentionQuery = computed<string | null>(() => extractAtMentionQuery(composerText()));
  const showMentionPicker = computed<boolean>(
    () => mentionPickerForced() || activeMentionQuery() !== null,
  );
  const mentionCandidates = computed<BotSummary[]>(() =>
    filterBotsForMention(props.bots, activeMentionQuery() ?? ""),
  );

  const mentionOptions = computed(() => [
    { slug: "all", label: "@all 全体同事", testID: "bots-mention-all" },
    ...mentionCandidates().map((b) => ({
      slug: b.slug,
      label: `@${b.slug} · ${b.name}`,
      testID: `bots-mention-${b.slug}`,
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

  // Build approval lookup so approvals embedded in a message's tool_trace render right under that message,
  // and remaining pending approvals render cleanly above the composer.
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

  const handleInsertMention = (slug: string) => {
    composerText.set(insertAtMention(composerText(), slug));
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
  };

  const handleSend = async () => {
    if (composerComposing) return;
    const raw = composerText().trim();
    if (!raw || props.sending) return;
    const quote = activeQuote();
    const payload = quote ? `${formatQuotedMessage(quote.senderLabel, quote.content)}${raw}` : raw;
    composerText.set("");
    quotedMessage.set(null);
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
    scrolledUpThreadId.set(null);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.onSendMessage(payload);
  };

  // Keyboard navigation (`↑`/`↓`/`Enter`/`Esc`) when `@mention` popover is open
  effect(() => {
    if (!showMentionPicker()) return;
    const unbinds = [
      keymap.bind(
        "down",
        () => {
          const len = mentionOptions().length;
          if (len > 0) mentionActiveIdx.update((i) => (i + 1) % len);
        },
        { when: "always" },
      ),
      keymap.bind(
        "up",
        () => {
          const len = mentionOptions().length;
          if (len > 0) mentionActiveIdx.update((i) => (i - 1 + len) % len);
        },
        { when: "always" },
      ),
      keymap.bind(
        "enter",
        () => {
          const opt = mentionOptions()[mentionActiveIdx()];
          if (opt) handleInsertMention(opt.slug);
        },
        { when: "always" },
      ),
      keymap.bind(
        "escape",
        () => {
          mentionPickerForced.set(false);
        },
        { when: "always" },
      ),
    ];
    return () => {
      for (const unbind of unbinds) unbind();
    };
  });

  return (
    <View testID="bots-canvas" class="flex-1 flex-col bg-background min-w-0">
      {/* Top 52px Header */}
      <View class="h-[52px] px-5 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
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
                      {props.messagesLoading ? "加载消息中…" : "房间已就绪"}
                    </Text>
                    <Text class="text-xs text-ink-secondary">
                      在下方输入 @slug 或 @all 即可唤醒对应 AI 同事协同回复。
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
                      const isAway = ev.offset.y > 48;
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
                              onQuote={(ref) => quotedMessage.set(ref)}
                              onDecideApproval={props.onDecideApproval}
                            />
                          );
                        })()}
                      >
                        <BotStreamingRow
                          stream={(row() as { kind: "stream"; stream: BotStreamingReply }).stream}
                          liveToolSteps={props.liveToolSteps}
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
          <View class="w-full max-w-[780px]">
            <ToolTraceCollapsible
              steps={props.liveToolSteps}
              testID="bots-live-tool-steps"
            />
          </View>
        </View>
      </If>

      {/* Thread-level Pending Inline HITL Approvals */}
      <If when={unlinkedApprovals().length > 0}>
        <View class="items-center px-5 pb-2">
          <View class="w-full max-w-[780px] gap-2">
            <Each of={unlinkedApprovals()} key={(a) => a.id}>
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

      {/* Floating @mention Picker */}
      <If when={showMentionPicker()}>
        <View class="items-center px-5 pb-1.5">
          <View
            testID="bots-mention-picker"
            style={AGENT_MOTION.popover}
            class="w-full max-w-[780px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
          >
            <Each of={mentionOptions()} key={(m) => m.slug}>
              {(opt, idx) => (
                <Button
                  testID={opt().testID}
                  style={AGENT_MOTION.hover}
                  selected={mentionActiveIdx() === idx()}
                  onPress={() => handleInsertMention(opt().slug)}
                  class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between ${
                    mentionActiveIdx() === idx()
                      ? "bg-tint-strong"
                      : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <Text class="text-sm font-medium text-foreground">{opt().label}</Text>
                  <Text class="text-xs text-ink-tertiary">@{opt().slug}</Text>
                </Button>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Unified Single-Box Floating Codync Composer (`rounded-[22px]`, zero nested borders) */}
      <View class="items-center px-5 pb-4 pt-1 shrink-0">
        <View
          style={AGENT_MOTION.hover}
          class={`w-full max-w-[780px] rounded-[22px] bg-composer border shadow-tone-s p-2.5 gap-2 ${
            composerFocused() ? "border-ring" : "border-border hover:border-outline"
          }`}
        >
          {/* Quote Reply Banner */}
          <If when={Boolean(activeQuote())}>
            <View
              testID="bots-quote-banner"
              style={G2}
              class="rounded-[12px] bg-tint-field px-3 py-1.5 flex-row items-center justify-between gap-2"
            >
              <Text class="text-xs text-ink-secondary truncate flex-1">
                {`引用 ${activeQuote()?.senderLabel ?? ""}：${(activeQuote()?.content ?? "").replace(/```tool_trace[\s\S]*?```/g, "").replace(/\s+/g, " ").trim()}`}
              </Text>
              <Button
                testID="bots-quote-clear"
                style={AGENT_MOTION.press}
                onPress={() => quotedMessage.set(null)}
                class="w-5 h-5 rounded-full items-center justify-center hover:bg-tint-strong"
              >
                <ToneIcon name="x" size={11} class="tint-ink-secondary" />
              </Button>
            </View>
          </If>

          <Input
            value={composerText()}
            placeholder="输入消息，键入 @ 呼叫同事或 @all…"
            multiline={true}
            autoCorrect={false}
            spellCheck={false}
            submitBehavior="submit"
            accessibilityLabel="向 AI 同事发送消息"
            testID="bots-composer-input"
            style={{ fontWeight: typographyPrefs().uiFontWeight }}
            class="w-full min-h-[40px] max-h-[160px] px-1.5 pt-0.5 text-base text-foreground placeholder:text-ink-tertiary bg-transparent"
            onFocus={() => composerFocused.set(true)}
            onBlur={() => composerFocused.set(false)}
            onCompositionChange={({ composing }) => {
              composerComposing = composing;
            }}
            onChange={({ value }) => composerText.set(value)}
            onSubmit={() => {
              if (!composerComposing) void handleSend();
            }}
          />

          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5 flex-1 min-w-0 overflow-hidden">
              <Button
                testID="bots-mention-trigger"
                accessibilityLabel="插入 @同事"
                selected={showMentionPicker()}
                style={AGENT_MOTION.press}
                onPress={() => {
                  mentionActiveIdx.set(0);
                  mentionPickerForced.update((v) => !v);
                }}
                class={`h-7 px-2.5 rounded-[12px] items-center justify-center active:scale-[0.98] ${
                  showMentionPicker() ? "bg-tint-strong" : "bg-tint-field hover:bg-tint-strong"
                }`}
              >
                <Text class="text-xs font-medium text-foreground">@</Text>
              </Button>

              <Button
                testID="bots-quick-all"
                style={AGENT_MOTION.press}
                onPress={() => handleInsertMention("all")}
                class="h-7 px-2.5 rounded-[12px] bg-transparent hover:bg-tint-field active:scale-[0.98] items-center justify-center"
              >
                <Text class="text-xs text-ink-secondary">@all</Text>
              </Button>

              <Each of={props.participantBots.slice(0, 3)} key={(b) => b.id}>
                {(bot) => (
                  <Button
                    testID={`bots-quick-${bot().slug}`}
                    style={AGENT_MOTION.press}
                    onPress={() => handleInsertMention(bot().slug)}
                    class="h-7 px-2.5 rounded-[12px] bg-transparent hover:bg-tint-field active:scale-[0.98] items-center justify-center"
                  >
                    <Text class="text-xs text-ink-secondary">@{bot().slug}</Text>
                  </Button>
                )}
              </Each>
            </View>

            {/* Fixed 28x28 circular Send <-> Stop slot */}
            <If
              when={props.sending}
              else={
                <Button
                  testID="bots-send-btn"
                  accessibilityLabel="发送"
                  disabled={composerText().trim().length === 0}
                  style={AGENT_MOTION.press}
                  onPress={() => void handleSend()}
                  class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.95] ${
                    composerText().trim().length > 0 ? "bg-primary" : "bg-tint-field"
                  }`}
                >
                  <Text
                    class={`text-xs font-semibold ${
                      composerText().trim().length > 0
                        ? "text-primary-foreground"
                        : "text-ink-tertiary"
                    }`}
                  >
                    ↑
                  </Text>
                </Button>
              }
            >
              <Button
                testID="bots-stop-btn"
                accessibilityLabel="停止"
                style={AGENT_MOTION.press}
                onPress={() => props.onStopSending?.()}
                class="w-7 h-7 rounded-full bg-primary items-center justify-center active:scale-[0.95]"
              >
                <View class="w-2.5 h-2.5 rounded-[2px] bg-primary-foreground" />
              </Button>
            </If>
          </View>
        </View>
      </View>
    </View>
  );
}
