/**
 * BotsStreamPane — ZCode-grade centered conversation canvas for AI Colleagues (`core.bots`):
 * - Centered `max-w-[780px]` reading column with inverted `<List>`, `G2` concentric corners,
 *   local-day date dividers, and `createMessageEnterMotion` entrance motion
 * - Unified historical & live streaming `<ReasoningBlock>` (`<think>` parsing) + `<ToolGroupBlock>`
 *   (full `args`/`output`/`error`/`durationMs`, per-bot `BotStreamingDraft.steps` isolation)
 * - Bot avatar micro-badges, summarizer emphasis cards, `@mention` capsules, and styled user quote blocks
 * - Clean-text copy (never leaks `<think>` or `tool_trace`), quote reply, and resend/regenerate actions
 * - First-token waiting row, auto-reset scroll on thread switch, unread counter on floating pill,
 *   and 2-second highlight borders for deep-linked messages & approvals
 * - Deduplicated HITL inline approval cards with single-line collapse on decision, inline error bar,
 *   and self-contained fallback card when `approvalsById` has not yet loaded
 * - 1:1 direct-chat `@all` suppression, empty-room starter prompt chips, `onStopSending`,
 *   per-thread `draftValue`/`onDraftChange`, and `onClearQueued` support
 */
import {
  cleanup,
  computed,
  effect,
  type JSX,
  List,
  type ListRef,
  signal,
  Text,
  View,
} from "nsh";
import { Button, TextView } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import type {
  ApprovalItem,
  BotSummary,
  BotThreadMessage,
  BotThreadSummary,
  GatewayModelItem,
  ReasoningEffortLevel,
} from "../../lib/types";
import { EngineIcon, ToneBadge, ToneButton, ToneEmpty, ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  createFloatingPillMotion,
  createMessageEnterMotion,
  G2,
} from "../agent/motionPresets";
import { ReasoningBlock } from "../agent/ReasoningBlock";
import { ToolGroupBlock } from "../agent/ToolGroupBlock";
import { ZCodeComposer } from "../agent/ZCodeComposer";
import {
  formatApprovalPresentation,
  formatToolDuration,
  type QueuedMessageItem,
  toolTraceStepsToUnifiedSteps,
  type UnifiedToolStep as ZCodeUnifiedToolStep,
} from "../agent/zcodeChatModel";
import {
  type BotHarnessStatus,
  type BotStreamingReply,
  type BotSummaryWithHarness,
  formatLocalHarnessBadge,
  formatShortTime,
  type LocalHarnessBadgeInfo,
  localHarnessEngineIconId,
} from "./botsData";
import { bt } from "./botsI18n";
import type { BotStreamingDraft } from "./botsRealtimeState";
import {
  extractUserQuoteBlocks,
  insertDateDividers,
  isBotSummaryMessage,
  parseBotMessageContent,
  type UnifiedToolStep as RichUnifiedToolStep,
} from "./botsRichHelpers";
import {
  CodeBlockCard,
  DiffPatchCollapsible,
  extractApprovalIdsFromContent,
  formatQuotedMessage,
  MessageActionBar,
  MessageRichBody,
  parseDiffPatchBlock,
  type ToolTraceStep,
} from "./MessageRichBlocks";
import type { BotsDrawerMode, BotsDrawerTab } from "./BotsDrawer";

export interface BotsStreamPaneProps {
  activeThread: BotThreadSummary | null;
  selectedBot: BotSummaryWithHarness | null;
  bots: BotSummaryWithHarness[];
  participantBots: BotSummaryWithHarness[];
  harnessStatusByBotId?: Record<string, BotHarnessStatus>;
  messages: BotThreadMessage[];
  streamingReplies: BotStreamingReply[];
  /** Optional per-bot isolated streaming drafts (Wave 1/3). Takes precedence over `streamingReplies` when provided. */
  streamingDrafts?: BotStreamingDraft[];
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
  draftValue?: string;
  highlightMessageId?: string | null;
  highlightApprovalId?: string | null;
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
  onClearQueued?: () => void;
  onDraftChange?: (val: string) => void;
  onResendMessage?: (msg: BotThreadMessage) => void;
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
  | { kind: "divider"; id: string; dateKey: string; label: string }
  | { kind: "message"; id: string; message: BotThreadMessage }
  | { kind: "stream"; id: string; draft: BotStreamingDraft }
  | { kind: "waiting"; id: string };

type InlineMentionPart =
  | { kind: "text"; value: string }
  | { kind: "mention"; value: string };

function serializeOptionalField(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") return val.trim() ? val : undefined;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function richStepsToZCodeSteps(
  steps: readonly RichUnifiedToolStep[],
): ZCodeUnifiedToolStep[] {
  return steps.map((s) => ({
    id: s.id,
    name: s.toolName,
    summary: s.summary,
    status: s.status,
    args: serializeOptionalField(s.args),
    output: serializeOptionalField(s.output),
    error: s.error ?? undefined,
    durationMs: s.durationMs ?? undefined,
    approvalId: s.approvalId ?? null,
  }));
}

function splitTextByMentions(text: string): InlineMentionPart[] {
  if (!text) return [];
  const parts: InlineMentionPart[] = [];
  const re = /(^|[^a-zA-Z0-9_-])(@[a-zA-Z0-9][a-zA-Z0-9_-]{0,47})/g;
  let lastIndex = 0;
  let match = re.exec(text);
  while (match !== null) {
    const prefix = match[1];
    const mention = match[2];
    const mentionStart = match.index + prefix.length;
    if (mentionStart > lastIndex) {
      parts.push({ kind: "text", value: text.slice(lastIndex, mentionStart) });
    }
    parts.push({ kind: "mention", value: mention });
    lastIndex = mentionStart + mention.length;
    match = re.exec(text);
  }
  if (lastIndex < text.length) {
    parts.push({ kind: "text", value: text.slice(lastIndex) });
  }
  return parts;
}

function buildFallbackApproval(
  step: { approvalId?: string | null; toolName?: string; name?: string; summary?: string; status?: string },
  threadId: string,
): ApprovalItem | null {
  const id = step.approvalId?.trim();
  if (!id) return null;
  const toolName = (step.toolName || step.name || "tool").trim();
  const summary = (step.summary || toolName).trim();
  return {
    id,
    conversation_id: threadId,
    title: summary,
    tool_name: toolName,
    payload_preview: summary,
    risk_level: "medium",
    status: step.status === "failed" ? "rejected" : "pending",
    created_at: new Date().toISOString(),
  };
}

function buildStarterPrompts(
  participantBots: readonly BotSummary[],
  isDirect: boolean,
): string[] {
  const primary = participantBots[0];
  if (isDirect && primary) {
    const desc = primary.description?.trim();
    return [
      "帮我梳理当前空间里最值得关注的 3 件事",
      desc
        ? `结合你的专长（${desc}），给我一个快速上手建议`
        : "介绍一下你目前能帮我处理哪些日常工作",
      "检查最近是否有待处理的事项或风险需要我确认",
    ];
  }
  const mentionPrefix = primary ? `@${primary.slug} ` : "@all ";
  return [
    "@all 请各位同事同步一下当前空间的最新进展与阻塞点",
    `${mentionPrefix}帮我起草一份本周协作推进清单`,
    "@all 汇总最近的知识库更新并给出下一步行动建议",
  ];
}

function BotAvatarBadge(props: {
  bot?: BotSummary | null;
  fallbackName?: string;
}): JSX.Element {
  const emoji = () => props.bot?.avatar_emoji?.trim() || "";
  const initial = () => {
    const name = props.bot?.name?.trim() || props.fallbackName?.trim() || "AI";
    return name.slice(0, 1).toUpperCase();
  };

  return (
    <View class="w-5 h-5 rounded-full bg-tint-strong border border-border items-center justify-center shrink-0">
      <If
        when={Boolean(emoji())}
        else={
          <Text class="text-[10px] font-semibold text-foreground">{initial()}</Text>
        }
      >
        <Text class="text-[11px]">{emoji()}</Text>
      </If>
    </View>
  );
}

function DateDividerRow(props: { dateKey: string; label: string }): JSX.Element {
  return (
    <View
      testID={`bots-date-${props.dateKey}`}
      class="w-full py-2 flex-row items-center gap-3"
    >
      <View class="flex-1 h-[1px] bg-border" />
      <Text class="text-[11px] font-medium text-ink-tertiary tabular-nums shrink-0">
        {props.label}
      </Text>
      <View class="flex-1 h-[1px] bg-border" />
    </View>
  );
}

function WaitingCollaboratorsRow(): JSX.Element {
  const motion = createMessageEnterMotion();
  return (
    <View
      testID="bots-waiting-indicator"
      style={motion.style}
      class="w-full py-1.5 items-start"
    >
      <View
        style={G2}
        class="px-3 py-1.5 rounded-full bg-tint-field border border-border flex-row items-center gap-2"
      >
        <View class="w-2 h-2 rounded-full bg-warning shrink-0" />
        <Text class="text-xs text-ink-secondary">同事正在协作处理中…</Text>
      </View>
    </View>
  );
}

function FloatingScrollBottomPill(props: {
  unreadCount: number;
  onPress: () => void;
}): JSX.Element {
  const motion = createFloatingPillMotion();
  const label = () =>
    props.unreadCount > 0
      ? `回到底部 · ${props.unreadCount} 条新消息`
      : "回到底部";

  return (
    <View style={motion.style} class="absolute bottom-2 self-center">
      <Button
        testID="bots-scroll-bottom"
        style={AGENT_MOTION.press}
        onPress={props.onPress}
        class="h-7 px-3 rounded-full bg-panel border border-outline shadow-tone-s flex-row items-center gap-1.5 active:scale-[0.97]"
      >
        <ToneIcon name="chevron-down" size={12} class="tint-foreground" />
        <Text class="text-xs font-medium text-foreground tabular-nums">
          {label()}
        </Text>
      </Button>
    </View>
  );
}

function BotInlineApprovalCard(props: {
  approval: ApprovalItem;
  highlighted?: boolean;
  onDecide: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => void | Promise<void>;
  testID?: string;
}): JSX.Element {
  const submitting = signal(false);
  const decisionError = signal<string | null>(null);
  const motion = createMessageEnterMotion();

  const submit = async (decision: "approved" | "rejected") => {
    submitting.set(true);
    decisionError.set(null);
    try {
      await Promise.resolve(props.onDecide(props.approval, decision));
    } catch (err) {
      decisionError.set(
        err instanceof Error ? err.message : "提交审批决定失败，请稍后重试",
      );
    } finally {
      submitting.set(false);
    }
  };

  const presentation = () =>
    formatApprovalPresentation({
      title: props.approval.title,
      toolName: props.approval.tool_name,
      payloadPreview: props.approval.payload_preview,
    });

  const isLocalNodeDispatch = () =>
    String(props.approval.tool_name ?? "").toLowerCase().includes("node_run_task");

  const isDecided = () =>
    props.approval.status === "approved" || props.approval.status === "rejected";

  return (
    <If
      when={isDecided()}
      else={
        <View
          testID={props.testID ?? `inline-approval-${props.approval.id}`}
          style={{ ...G2, ...motion.style }}
          class={`w-full rounded-[14px] bg-panel border p-3 gap-2 ${
            props.highlighted ? "border-ring" : "border-outline"
          }`}
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <View class="w-2 h-2 rounded-full bg-warning shrink-0" />
              <Text class="text-sm font-medium text-foreground truncate">
                {presentation().title}
              </Text>
              <If when={Boolean(presentation().toolCode)}>
                <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
                  {presentation().toolCode ?? ""}
                </Text>
              </If>
            </View>
            <View class="flex-row items-center gap-1.5 shrink-0">
              <If when={isLocalNodeDispatch()}>
                <View testID={`inline-approval-hitl-gate-${props.approval.id}`}>
                  <ToneBadge label="L1 HITL 本机门禁" tone="accent" />
                </View>
              </If>
              <ToneBadge label="待审批" tone="warning" />
            </View>
          </View>

          <If when={Boolean(presentation().payloadPreview)}>
            <View style={G2} class="rounded-[8px] bg-code-bg px-3 py-2">
              <Text class="text-xs font-mono text-foreground">
                {presentation().payloadPreview}
              </Text>
            </View>
          </If>

          <If when={Boolean(decisionError())}>
            <View
              testID={`approval-error-${props.approval.id}`}
              style={G2}
              class="rounded-[8px] bg-destructive/12 border border-destructive/30 px-2.5 py-1.5 flex-row items-center gap-1.5"
            >
              <View class="w-1.5 h-1.5 rounded-full bg-destructive shrink-0" />
              <Text class="text-xs text-destructive flex-1">
                {decisionError() ?? ""}
              </Text>
            </View>
          </If>

          <View class="flex-row items-center justify-end gap-2">
            <ToneButton
              variant="ghost"
              size="sm"
              label="驳回"
              disabled={submitting()}
              class="min-w-[60px]"
              testID={`approval-reject-${props.approval.id}`}
              onPress={() => void submit("rejected")}
            />
            <ToneButton
              variant="primary"
              size="sm"
              label="批准"
              busy={submitting()}
              class="min-w-[60px]"
              testID={`approval-approve-${props.approval.id}`}
              onPress={() => void submit("approved")}
            />
          </View>
        </View>
      }
    >
      {/* Compact single-line collapsed bar once approved or rejected */}
      <View
        testID={props.testID ?? `inline-approval-${props.approval.id}`}
        style={G2}
        class={`w-full rounded-[10px] bg-tint-field border px-3 py-1.5 flex-row items-center justify-between gap-2 ${
          props.highlighted ? "border-ring" : "border-border"
        }`}
      >
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToneIcon
            name={props.approval.status === "approved" ? "check" : "x"}
            size={12}
            class={
              props.approval.status === "approved"
                ? "tint-added shrink-0"
                : "tint-destructive shrink-0"
            }
          />
          <Text class="text-xs font-medium text-foreground truncate">
            {presentation().title}
          </Text>
          <If when={Boolean(presentation().toolCode)}>
            <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
              {presentation().toolCode ?? ""}
            </Text>
          </If>
        </View>
        <Text
          class={`text-[11px] font-medium shrink-0 ${
            props.approval.status === "approved"
              ? "text-added"
              : "text-destructive"
          }`}
        >
          {props.approval.status === "approved" ? "已批准" : "已拒绝"}
        </Text>
      </View>
    </If>
  );
}

function HistoricalToolTraceSection(props: {
  steps: ZCodeUnifiedToolStep[];
  messageId: string;
}): JSX.Element {
  const expanded = signal(false);

  const aggregateStatus = () => {
    if (props.steps.some((s) => s.status === "failed")) return "failed";
    if (props.steps.some((s) => s.status === "pending_approval")) return "pending_approval";
    if (props.steps.some((s) => s.status === "running")) return "running";
    return "completed";
  };

  const dotClass = () => {
    const st = aggregateStatus();
    if (st === "failed") return "bg-destructive";
    if (st === "running" || st === "pending_approval") return "bg-warning";
    return "bg-added";
  };

  const totalDuration = () => {
    const sum = props.steps.reduce((acc, s) => acc + (s.durationMs ?? 0), 0);
    return formatToolDuration(sum);
  };

  const headline = () => {
    const last = props.steps[props.steps.length - 1];
    if (!last) return "";
    return `已执行 ${props.steps.length} 步工具 · ${last.summary || last.name}`;
  };

  return (
    <If when={props.steps.length > 0}>
      <View testID={`bots-msg-${props.messageId}-trace-0`} class="w-full gap-1.5">
        <Button
          testID={`bots-msg-${props.messageId}-trace-0-toggle`}
          style={AGENT_MOTION.hover}
          onPress={() => expanded.update((v) => !v)}
          class="self-start max-w-full px-2.5 py-1 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
        >
          <View class={`w-1.5 h-1.5 rounded-full shrink-0 ${dotClass()}`} />
          <Text class="text-xs text-ink-secondary truncate">{headline()}</Text>
          <If when={Boolean(totalDuration())}>
            <Text class="text-[11px] text-ink-tertiary tabular-nums shrink-0">
              {totalDuration()}
            </Text>
          </If>
          <ToneIcon
            name={expanded() ? "chevron-down" : "chevron-right"}
            size={12}
            class="tint-ink-tertiary shrink-0"
          />
        </Button>

        <If when={expanded()}>
          <View testID={`bots-msg-${props.messageId}-trace-0-list`} class="w-full">
            <ToolGroupBlock
              steps={props.steps}
              testIDPrefix={`bots-msg-${props.messageId}-tools`}
            />
          </View>
        </If>
      </View>
    </If>
  );
}

function MentionHighlightText(props: { text: string }): JSX.Element {
  const parts = () => splitTextByMentions(props.text);
  const hasMentions = () => parts().some((p) => p.kind === "mention");

  return (
    <If
      when={hasMentions()}
      else={
        <Text
          style={{ fontWeight: typographyPrefs().uiFontWeight }}
          class="text-base text-foreground leading-relaxed"
        >
          {props.text}
        </Text>
      }
    >
      <View class="flex-row flex-wrap items-center gap-1">
        <Each of={parts()} key={(_, idx) => String(idx)}>
          {(part) => (
            <If
              when={part().kind === "mention"}
              else={
                <Text
                  style={{ fontWeight: typographyPrefs().uiFontWeight }}
                  class="text-base text-foreground leading-relaxed"
                >
                  {part().value}
                </Text>
              }
            >
              <View class="px-1.5 py-0.5 rounded-full bg-tint-strong border border-border">
                <Text class="text-xs font-medium text-foreground">
                  {part().value}
                </Text>
              </View>
            </If>
          )}
        </Each>
      </View>
    </If>
  );
}

function BotMessageRow(props: {
  message: BotThreadMessage;
  senderLabel: string;
  senderHarnessBadge?: LocalHarnessBadgeInfo | null;
  senderBot?: BotSummary | null;
  linkedApprovals: ApprovalItem[];
  highlighted?: boolean;
  highlightApprovalId?: string | null;
  sending: boolean;
  onQuote: (ref: QuotedMessageRef) => void;
  onResend?: (msg: BotThreadMessage) => void;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => Promise<void>;
}): JSX.Element {
  const motion = createMessageEnterMotion();
  const isUser = () => props.message.sender_type === "user";
  const isSystem = () => props.message.sender_type === "system";
  const isSummary = () => isBotSummaryMessage(props.message);

  const parsed = computed(() =>
    isUser() ? null : parseBotMessageContent(props.message.content),
  );
  const unifiedSteps = computed<ZCodeUnifiedToolStep[]>(() => {
    const p = parsed();
    return p ? richStepsToZCodeSteps(p.toolSteps) : [];
  });
  const userQuoteData = computed(() =>
    isUser() ? extractUserQuoteBlocks(props.message.content) : { quotes: [], body: "" },
  );

  const copyPayload = () => {
    if (isUser()) return props.message.content;
    const p = parsed();
    return p ? p.cleanText : props.message.content;
  };

  return (
    <If
      when={isSystem()}
      else={
        <View
          testID={`bots-msg-${props.message.id}`}
          style={motion.style}
          class={`w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"}`}
        >
          {/* Message Header: Avatar + Name + Summary Badge + Model + Time */}
          <View class="flex-row items-center gap-2 px-1">
            <If when={!isUser()}>
              <BotAvatarBadge
                bot={props.senderBot}
                fallbackName={props.senderLabel}
              />
            </If>
            <Text class="text-xs font-medium text-ink-secondary">
              {props.senderLabel}
            </Text>
            <If when={Boolean(props.senderHarnessBadge)}>
              <ToneBadge
                label={props.senderHarnessBadge?.shortLabel ?? ""}
                tone={props.senderHarnessBadge?.tone ?? "neutral"}
              />
            </If>
            <If when={isSummary()}>
              <View testID={`bots-msg-${props.message.id}-summary-badge`}>
                <ToneBadge label="团队总结" tone="accent" />
              </View>
            </If>
            <If when={!isUser() && Boolean(props.senderBot?.model)}>
              <Text class="text-[11px] font-mono text-ink-tertiary">
                {props.senderBot?.model ?? ""}
              </Text>
            </If>
            <Text class="text-[11px] text-ink-tertiary tabular-nums">
              {formatShortTime(props.message.created_at)}
            </Text>
          </View>

          {/* Message Bubble Container */}
          <View
            style={G2}
            class={`gap-2 ${
              isUser()
                ? `max-w-[85%] rounded-[16px] px-3.5 py-2.5 bg-chat-user ${
                    props.highlighted ? "border border-ring" : ""
                  }`
                : isSummary()
                  ? `max-w-full w-full rounded-[14px] px-3.5 py-2.5 bg-tint-group border ${
                      props.highlighted ? "border-ring" : "border-outline"
                    }`
                  : `max-w-full w-full rounded-[14px] px-1 py-1.5 bg-chat-agent ${
                      props.highlighted ? "border border-ring px-2.5 bg-tint-field" : ""
                    }`
            }`}
          >
            {/* User Message Content: styled quote blocks + @mention highlighting */}
            <If
              when={isUser()}
              else={
                <View class="gap-2 w-full">
                  {/* Historical ReasoningBlock (collapsed by default) */}
                  <If when={Boolean(parsed()?.thinking)}>
                    <ReasoningBlock
                      thinking={parsed()?.thinking ?? ""}
                      streaming={false}
                      testIDPrefix={`bots-msg-${props.message.id}`}
                    />
                  </If>

                  {/* Unified ToolGroupBlock (replaces legacy ToolTraceCollapsible) */}
                  <If when={unifiedSteps().length > 0}>
                    <HistoricalToolTraceSection
                      steps={unifiedSteps()}
                      messageId={props.message.id}
                    />
                  </If>

                  {/* Restrained @mention capsule strip for bot messages */}
                  <If when={Boolean(parsed() && parsed()!.mentions.length > 0)}>
                    <View class="flex-row flex-wrap items-center gap-1">
                      <Each of={parsed()?.mentions ?? []} key={(slug) => slug}>
                        {(slug) => (
                          <View class="px-1.5 py-0.5 rounded-full bg-tint-strong border border-border">
                            <Text class="text-[11px] font-medium text-foreground">
                              {`@${slug()}`}
                            </Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>

                  {/* Clean body segments (preserving original segment indices for code copy testIDs) */}
                  <Each of={parsed()?.segments ?? []} key={(_, idx) => String(idx)}>
                    {(seg, idx) => (
                      <If when={seg().kind !== "tool_trace"}>
                        <If
                          when={seg().kind === "code"}
                          else={
                            <TextView
                              markdown={
                                (seg() as { kind: "text"; content: string }).content
                              }
                              selectable={true}
                              codeBlockLanguageLabel={true}
                              styles={{
                                root: { fontWeight: typographyPrefs().uiFontWeight },
                                heading: {
                                  fontWeight: typographyPrefs().headingFontWeight,
                                },
                                code: {
                                  fontSize: typographyPrefs().codeFontSize,
                                  fontFamily: resolveMonoFontFamily(
                                    typographyPrefs().monoFamily,
                                  ),
                                },
                              }}
                              class="text-base text-foreground"
                            />
                          }
                        >
                          {(() => {
                            const codeSeg = seg() as {
                              kind: "code";
                              language: string;
                              code: string;
                            };
                            const lowerLang = codeSeg.language.trim().toLowerCase();
                            const diffParsed =
                              lowerLang === "diff_patch" ||
                              lowerLang === "node_run_task" ||
                              lowerLang === "diff" ||
                              lowerLang === "patch"
                                ? parseDiffPatchBlock(codeSeg.code, lowerLang)
                                : null;
                            if (diffParsed && diffParsed.patches.length > 0) {
                              return (
                                <DiffPatchCollapsible
                                  patches={diffParsed.patches}
                                  nodeSlug={diffParsed.nodeSlug}
                                  harness={diffParsed.harness}
                                  summary={diffParsed.summary}
                                  testID={`bots-msg-${props.message.id}-diff-${idx()}`}
                                />
                              );
                            }
                            return (
                              <CodeBlockCard
                                language={codeSeg.language}
                                code={codeSeg.code}
                                testIDPrefix={`bots-msg-${props.message.id}-code-${idx()}`}
                              />
                            );
                          })()}
                        </If>
                      </If>
                    )}
                  </Each>
                </View>
              }
            >
              <View class="gap-1.5">
                <If when={userQuoteData().quotes.length > 0}>
                  <View
                    testID={`bots-msg-${props.message.id}-quote-block`}
                    style={G2}
                    class="rounded-[10px] bg-tint-field border border-border px-2.5 py-1.5 flex-row gap-2"
                  >
                    <View class="w-[2px] rounded-full bg-outline self-stretch shrink-0" />
                    <View class="flex-1 gap-0.5">
                      <Each of={userQuoteData().quotes} key={(_, idx) => String(idx)}>
                        {(q) => (
                          <Text class="text-xs text-ink-secondary leading-relaxed">
                            {q()}
                          </Text>
                        )}
                      </Each>
                    </View>
                  </View>
                </If>
                <If when={Boolean(userQuoteData().body)}>
                  <MentionHighlightText text={userQuoteData().body} />
                </If>
              </View>
            </If>

            {/* Linked Inline HITL Approvals (deduplicated & single-line on decision) */}
            <If when={props.linkedApprovals.length > 0}>
              <View class="gap-2 pt-1">
                <Each of={props.linkedApprovals} key={(a) => a.id}>
                  {(approval) => (
                    <BotInlineApprovalCard
                      approval={approval()}
                      highlighted={props.highlightApprovalId === approval().id}
                      onDecide={props.onDecideApproval}
                    />
                  )}
                </Each>
              </View>
            </If>
          </View>

          {/* Message Action Bar: Clean Copy + Quote + Resend/Regenerate */}
          <View
            class={`flex-row items-center gap-1 ${
              isUser() ? "justify-end" : "justify-start"
            }`}
          >
            <MessageActionBar
              content={copyPayload()}
              align={isUser() ? "end" : "start"}
              testIDPrefix={`bots-msg-${props.message.id}`}
              onQuote={() =>
                props.onQuote({
                  id: props.message.id,
                  threadId: props.message.thread_id,
                  senderLabel: props.senderLabel,
                  content: copyPayload(),
                })
              }
            />
            <If when={Boolean(props.onResend)}>
              <Button
                testID={`bots-msg-${props.message.id}-resend`}
                disabled={props.sending}
                style={AGENT_MOTION.press}
                onPress={() => props.onResend?.(props.message)}
                class="px-2 py-0.5 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97]"
              >
                <Text class="text-[11px] text-ink-tertiary">
                  {isUser() ? "重发" : "重新生成"}
                </Text>
              </Button>
            </If>
          </View>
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
  draft: BotStreamingDraft;
  bot?: BotSummary | null;
  approvalsById: Map<string, ApprovalItem>;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => Promise<void>;
}): JSX.Element {
  const motion = createMessageEnterMotion();

  const parsedContent = computed(() => parseBotMessageContent(props.draft.content));

  const combinedThinking = computed<string>(() => {
    const parts = [props.draft.thinking, parsedContent().thinking]
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return parts.join("\n\n");
  });

  const thinkingStreaming = () =>
    (Boolean(props.draft.thinking) && !props.draft.thinking_done && !props.draft.done) ||
    (parsedContent().thinkingUnclosed && !props.draft.done);

  const visibleSteps = computed<ZCodeUnifiedToolStep[]>(() => {
    const own = toolTraceStepsToUnifiedSteps(props.draft.steps);
    const parsedSteps = richStepsToZCodeSteps(parsedContent().toolSteps);
    if (parsedSteps.length === 0) return own;
    const seen = new Set(own.map((s) => s.id));
    return [...own, ...parsedSteps.filter((s) => !seen.has(s.id))];
  });

  const bodyText = () =>
    parsedContent().thinking || parsedContent().toolSteps.length > 0
      ? parsedContent().cleanText
      : props.draft.content;

  return (
    <View
      testID={`bots-stream-${props.draft.bot_id}`}
      style={motion.style}
      class="w-full py-1.5 gap-1 items-start"
    >
      <View class="flex-row items-center gap-2 px-1">
        <BotAvatarBadge bot={props.bot} fallbackName={props.draft.bot_name} />
        <Text class="text-xs font-medium text-ink-secondary">
          {`${props.draft.bot_name} (@${props.draft.bot_slug})`}
        </Text>
        <ToneBadge label={bt("msg.streaming")} tone="warning" />
      </View>
      <View
        style={G2}
        class="max-w-full w-full rounded-[14px] px-1 py-1.5 bg-chat-agent gap-2"
      >
        <If when={Boolean(combinedThinking())}>
          <ReasoningBlock
            thinking={combinedThinking()}
            streaming={thinkingStreaming()}
            elapsedMs={props.draft.thinking_elapsed_ms}
            testIDPrefix={`bots-stream-${props.draft.bot_id}`}
          />
        </If>

        <If when={visibleSteps().length > 0}>
          <View
            testID={`bots-stream-${props.draft.bot_id}-live-trace`}
            class="w-full"
          >
            <ToolGroupBlock
              steps={visibleSteps()}
              approvalsById={props.approvalsById}
              onDecideApproval={props.onDecideApproval}
              testIDPrefix={`bots-stream-${props.draft.bot_id}-live`}
            />
          </View>
        </If>

        <MessageRichBody
          content={bodyText()}
          streaming={!props.draft.done}
          isUser={false}
          testIDPrefix={`bots-stream-${props.draft.bot_id}`}
        />
      </View>
    </View>
  );
}

export function BotsStreamPane(props: BotsStreamPaneProps): JSX.Element {
  const scrolledUpThreadId = signal<string | null>(null);
  const unreadCount = signal<number>(0);
  const quotedMessage = signal<QuotedMessageRef | null>(null);
  const activeHighlightMsgId = signal<string | null>(null);
  const activeHighlightApprovalId = signal<string | null>(null);

  const scrolledUp = computed<boolean>(
    () =>
      Boolean(props.activeThread?.id) &&
      scrolledUpThreadId() === props.activeThread?.id,
  );
  const activeQuote = computed<QuotedMessageRef | null>(() => {
    const q = quotedMessage();
    return q && q.threadId === props.activeThread?.id ? q : null;
  });

  const isDirectChat = computed<boolean>(
    () => (props.activeThread?.participant_bot_ids.length ?? 0) === 1,
  );

  let listRef: ListRef | null = null;
  let prevThreadId: string | null = null;
  let prevMessageCount = 0;
  let msgHighlightTimer: ReturnType<typeof setTimeout> | null = null;
  let approvalHighlightTimer: ReturnType<typeof setTimeout> | null = null;

  // Reset scroll position & unread count on thread switch; increment unread when scrolled up
  effect(() => {
    const tid = props.activeThread?.id ?? null;
    const msgCount = props.messages.length;

    if (tid !== prevThreadId) {
      prevThreadId = tid;
      prevMessageCount = msgCount;
      queueMicrotask(() => {
        scrolledUpThreadId.set(null);
        unreadCount.set(0);
        listRef?.scrollToOffset({ offset: 0, animated: false });
      });
      return;
    }

    if (msgCount > prevMessageCount) {
      const delta = msgCount - prevMessageCount;
      prevMessageCount = msgCount;
      if (tid && scrolledUpThreadId() === tid) {
        queueMicrotask(() => {
          unreadCount.update((n) => n + delta);
        });
      }
    } else {
      prevMessageCount = msgCount;
    }
  });

  // 2-second highlight border for deep-linked message
  effect(() => {
    const target = props.highlightMessageId ?? null;
    if (msgHighlightTimer !== null) {
      clearTimeout(msgHighlightTimer);
      msgHighlightTimer = null;
    }
    queueMicrotask(() => {
      activeHighlightMsgId.set(target);
    });
    if (target) {
      msgHighlightTimer = setTimeout(() => {
        activeHighlightMsgId.set(null);
        msgHighlightTimer = null;
      }, 2000);
    }
  });

  // 2-second highlight border for deep-linked approval card
  effect(() => {
    const target = props.highlightApprovalId ?? null;
    if (approvalHighlightTimer !== null) {
      clearTimeout(approvalHighlightTimer);
      approvalHighlightTimer = null;
    }
    queueMicrotask(() => {
      activeHighlightApprovalId.set(target);
    });
    if (target) {
      approvalHighlightTimer = setTimeout(() => {
        activeHighlightApprovalId.set(null);
        approvalHighlightTimer = null;
      }, 2000);
    }
  });

  cleanup(() => {
    if (msgHighlightTimer !== null) clearTimeout(msgHighlightTimer);
    if (approvalHighlightTimer !== null) clearTimeout(approvalHighlightTimer);
  });

  // Hide `@all` in 1:1 direct chat; keep `@all` in multi-bot rooms
  const mentionOptions = computed(() => {
    const botOptions = props.bots
      .filter((b) => b.enabled)
      .map((b) => ({
        slug: b.slug,
        label: `@${b.slug} · ${b.name}`,
        subtitle: `@${b.slug}`,
        testID: `bots-mention-${b.slug}`,
      }));
    if (isDirectChat()) {
      return botOptions;
    }
    return [
      {
        slug: "all",
        label: bt("msg.mentionAll"),
        subtitle: "@all",
        testID: "bots-mention-all",
      },
      ...botOptions,
    ];
  });

  const quickMentions = computed(() => {
    if (isDirectChat()) {
      return [];
    }
    return [
      { slug: "all", label: "@all", testID: "bots-quick-all" },
      ...props.participantBots.slice(0, 3).map((b) => ({
        slug: b.slug,
        label: `@${b.slug}`,
        testID: `bots-quick-${b.slug}`,
      })),
    ];
  });

  const botsById = computed<Map<string, BotSummary>>(() => {
    const map = new Map<string, BotSummary>();
    for (const bot of props.bots) {
      map.set(bot.id, bot);
    }
    return map;
  });

  const resolveSenderLabel = (msg: BotThreadMessage): string => {
    if (msg.sender_type === "user") return "我";
    if (msg.sender_type === "system") return "系统";
    if (msg.sender_bot_id) {
      const found = botsById().get(msg.sender_bot_id);
      if (found) return `${found.name} (@${found.slug})`;
    }
    return "AI 同事";
  };

  const resolveSenderHarnessBadge = (msg: BotThreadMessage): LocalHarnessBadgeInfo | null => {
    if (msg.sender_type !== "bot" || !msg.sender_bot_id) return null;
    const found = props.bots.find((b) => b.id === msg.sender_bot_id);
    if (!found) return null;
    return formatLocalHarnessBadge(
      found.local_harness_binding,
      props.harnessStatusByBotId?.[found.id],
    );
  };

  const primaryHarnessBadge = computed<LocalHarnessBadgeInfo | null>(() => {
    const candidates: BotSummaryWithHarness[] = [
      ...props.participantBots,
      ...(props.selectedBot ? [props.selectedBot] : []),
    ];
    const seen = new Set<string>();
    for (const bot of candidates) {
      if (seen.has(bot.id)) continue;
      seen.add(bot.id);
      const badge = formatLocalHarnessBadge(
        bot.local_harness_binding,
        props.harnessStatusByBotId?.[bot.id],
      );
      if (badge) return badge;
    }
    return null;
  });

  // Prefer per-bot isolated `streamingDrafts` when supplied; fall back to legacy `streamingReplies`
  const resolvedStreamingDrafts = computed<BotStreamingDraft[]>(() => {
    if (props.streamingDrafts !== undefined) {
      return props.streamingDrafts;
    }
    const replies = props.streamingReplies;
    if (replies.length === 0) return [];
    const multiBot = replies.length > 1;
    return replies.map((s): BotStreamingDraft => {
      const ownSteps = multiBot
        ? props.liveToolSteps.filter((st) => st.id.startsWith(`${s.bot_id}:`))
        : props.liveToolSteps;
      return {
        thread_id: s.thread_id,
        bot_id: s.bot_id,
        bot_name: s.bot_name,
        bot_slug: s.bot_slug,
        thinking: s.thinking ?? "",
        thinking_started_at: s.thinking_started_at,
        thinking_elapsed_ms: s.thinking_elapsed_ms,
        thinking_done: s.thinking_done,
        content: s.content,
        steps: ownSteps,
        done: s.done,
        updated_at: Date.now(),
      };
    });
  });

  // Collect all approval IDs already referenced in historical messages, streaming drafts, or live steps
  const allInlineApprovalIds = computed<Set<string>>(() => {
    const ids = new Set<string>();
    for (const msg of props.messages) {
      for (const id of extractApprovalIdsFromContent(msg.content)) {
        ids.add(id);
      }
      if (msg.sender_type !== "user") {
        const p = parseBotMessageContent(msg.content);
        for (const step of p.toolSteps) {
          if (step.approvalId) ids.add(step.approvalId);
        }
      }
    }
    for (const draft of resolvedStreamingDrafts()) {
      for (const step of draft.steps) {
        if (step.approvalId) ids.add(step.approvalId);
      }
      const p = parseBotMessageContent(draft.content);
      for (const step of p.toolSteps) {
        if (step.approvalId) ids.add(step.approvalId);
      }
    }
    for (const step of props.liveToolSteps) {
      if (step.approvalId) ids.add(step.approvalId);
    }
    return ids;
  });

  // Map of real approvals + self-contained fallback approvals for steps not yet returned by API
  const effectiveApprovalsById = computed<Map<string, ApprovalItem>>(() => {
    const map = new Map<string, ApprovalItem>();
    for (const item of props.threadApprovals) {
      map.set(item.id, item);
    }
    const tid = props.activeThread?.id ?? "";
    for (const msg of props.messages) {
      if (msg.sender_type === "user") continue;
      const p = parseBotMessageContent(msg.content);
      for (const step of p.toolSteps) {
        if (step.approvalId && !map.has(step.approvalId)) {
          const fb = buildFallbackApproval(step, tid);
          if (fb) map.set(fb.id, fb);
        }
      }
    }
    for (const draft of resolvedStreamingDrafts()) {
      for (const step of draft.steps) {
        if (step.approvalId && !map.has(step.approvalId)) {
          const fb = buildFallbackApproval(step, tid);
          if (fb) map.set(fb.id, fb);
        }
      }
    }
    for (const step of props.liveToolSteps) {
      if (step.approvalId && !map.has(step.approvalId)) {
        const fb = buildFallbackApproval(step, tid);
        if (fb) map.set(fb.id, fb);
      }
    }
    return map;
  });

  // Deduplicated bottom approval strip: excludes both historical and live/streaming approval IDs
  const unlinkedApprovals = computed<ApprovalItem[]>(() => {
    const linked = allInlineApprovalIds();
    return props.threadApprovals.filter((a) => !linked.has(a.id));
  });

  const activeStreamingCount = computed<number>(
    () => resolvedStreamingDrafts().filter((d) => !d.done).length,
  );

  const showFirstTokenWaiting = computed<boolean>(
    () => props.sending && resolvedStreamingDrafts().length === 0,
  );

  const invertedRows = computed<StreamRowItem[]>(() => {
    const timeline = insertDateDividers(props.messages, resolvedLocale());
    const rows: StreamRowItem[] = [
      ...timeline.map((item): StreamRowItem =>
        item.kind === "divider"
          ? {
              kind: "divider",
              id: item.id,
              dateKey: item.dateKey,
              label: item.label,
            }
          : { kind: "message", id: `m:${item.message.id}`, message: item.message },
      ),
      ...resolvedStreamingDrafts().map(
        (d): StreamRowItem => ({
          kind: "stream",
          id: `s:${d.thread_id}:${d.bot_id}`,
          draft: d,
        }),
      ),
    ];
    if (showFirstTokenWaiting()) {
      rows.push({ kind: "waiting", id: "waiting-indicator" });
    }
    return rows.reverse();
  });

  const hasLiveStreaming = computed<boolean>(
    () => props.sending || activeStreamingCount() > 0,
  );

  const starterPrompts = computed<string[]>(() =>
    buildStarterPrompts(props.participantBots, isDirectChat()),
  );

  const handleSend = async (rawText: string) => {
    const quote = activeQuote();
    const payload = quote
      ? `${formatQuotedMessage(quote.senderLabel, quote.content)}${rawText}`
      : rawText;
    quotedMessage.set(null);
    scrolledUpThreadId.set(null);
    unreadCount.set(0);
    props.onDraftChange?.("");
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.onSendMessage(payload);
  };

  const handleEnqueue = (text: string) => {
    props.onDraftChange?.("");
    props.onEnqueueMessage?.(text);
  };

  return (
    <View testID="bots-canvas" class="flex-1 flex-col bg-background min-w-0">
      {/* Top 52px Header */}
      <View class="h-[52px] px-5 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <Text
            testID="bots-active-title"
            class="text-base font-semibold text-foreground truncate"
          >
            {props.activeThread?.title ??
              (props.selectedBot ? props.selectedBot.name : "AI 同事协作工作台")}
          </Text>
          <If when={hasLiveStreaming()}>
            <ToneBadge label={bt("msg.streaming")} tone="warning" />
          </If>
          <If when={Boolean(primaryHarnessBadge())}>
            <Button
              testID="bots-header-harness-badge"
              style={AGENT_MOTION.press}
              onPress={() => props.onOpenDrawer("settings")}
              class="flex-row items-center gap-1.5 rounded-full border border-border bg-tint-field px-2 py-0.5 shrink-0 hover:bg-tint-strong active:scale-[0.98]"
            >
              <EngineIcon
                engineId={localHarnessEngineIconId(primaryHarnessBadge()!.harness)}
                size={12}
              />
              <ToneBadge
                label={primaryHarnessBadge()!.label}
                tone={primaryHarnessBadge()!.tone}
              />
            </Button>
          </If>
          <If when={Boolean(primaryHarnessBadge())}>
            <View
              testID="bots-header-hitl-hint"
              class="flex-row items-center gap-1 rounded-full bg-tint-field px-2 py-0.5 shrink-0"
            >
              <ToneIcon name="shield" size={11} class="tint-ink-tertiary" />
              <Text class="text-[11px] text-ink-tertiary">L1 HITL</Text>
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
                  <View class="flex-1 w-full max-w-[780px] items-center justify-center px-5 gap-3">
                    <View class="items-center gap-1.5">
                      <Text class="text-base font-medium text-foreground">
                        {props.messagesLoading
                          ? "加载消息中…"
                          : isDirectChat() && props.participantBots[0]
                            ? `与 ${props.participantBots[0].name} 的直聊已就绪`
                            : "协作房间已就绪"}
                      </Text>
                      <Text class="text-xs text-ink-secondary">
                        {isDirectChat()
                          ? "直接输入问题即可对话，无需手动 @。"
                          : "在下方输入 @同事名 或 @all 即可呼叫对应 AI 同事协同回复。"}
                      </Text>
                    </View>

                    {/* 3 Role-Aware Clickable Starter Prompt Chips */}
                    <If when={!props.messagesLoading && starterPrompts().length > 0}>
                      <View
                        testID="bots-starter-prompts"
                        class="w-full max-w-[540px] gap-1.5 pt-1"
                      >
                        <Each of={starterPrompts()} key={(p, idx) => `${idx}-${p}`}>
                          {(prompt, idx) => (
                            <Button
                              testID={`bots-starter-chip-${idx()}`}
                              style={{ ...G2, ...AGENT_MOTION.press }}
                              onPress={() => void handleSend(prompt())}
                              class="w-full rounded-[12px] bg-tint-field hover:bg-tint-strong border border-border px-3.5 py-2 flex-row items-center justify-between gap-2 active:scale-[0.99]"
                            >
                              <Text class="text-xs text-foreground truncate flex-1">
                                {prompt()}
                              </Text>
                              <ToneIcon
                                name="chevron-right"
                                size={12}
                                class="tint-ink-tertiary shrink-0"
                              />
                            </Button>
                          )}
                        </Each>
                      </View>
                    </If>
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
                      if (nextId !== scrolledUpThreadId()) {
                        scrolledUpThreadId.set(nextId);
                      }
                      if (!isAway && unreadCount() > 0) {
                        unreadCount.set(0);
                      }
                    }}
                  >
                    {(row) => (
                      <If
                        when={row().kind === "divider"}
                        else={
                          <If
                            when={row().kind === "waiting"}
                            else={
                              <If
                                when={row().kind === "stream"}
                                else={(() => {
                                  const msg = (
                                    row() as { kind: "message"; message: BotThreadMessage }
                                  ).message;
                                  const parsedSteps =
                                    msg.sender_type === "user"
                                      ? []
                                      : parseBotMessageContent(msg.content).toolSteps;
                                  const linkedIdSet = new Set<string>(
                                    extractApprovalIdsFromContent(msg.content),
                                  );
                                  for (const step of parsedSteps) {
                                    if (step.approvalId) linkedIdSet.add(step.approvalId);
                                  }
                                  const linked = Array.from(linkedIdSet)
                                    .map((id) => effectiveApprovalsById().get(id))
                                    .filter((a): a is ApprovalItem => Boolean(a));
                                  const senderBot = msg.sender_bot_id
                                    ? botsById().get(msg.sender_bot_id) ?? null
                                    : null;
                                  return (
                                    <BotMessageRow
                                      message={msg}
                                      senderLabel={resolveSenderLabel(msg)}
                                      senderHarnessBadge={resolveSenderHarnessBadge(msg)}
                                      senderBot={senderBot}
                                      linkedApprovals={linked}
                                      highlighted={activeHighlightMsgId() === msg.id}
                                      highlightApprovalId={activeHighlightApprovalId()}
                                      sending={props.sending}
                                      onQuote={(ref) => quotedMessage.set(ref)}
                                      onResend={props.onResendMessage}
                                      onDecideApproval={props.onDecideApproval}
                                    />
                                  );
                                })()}
                              >
                                {(() => {
                                  const draft = (
                                    row() as { kind: "stream"; draft: BotStreamingDraft }
                                  ).draft;
                                  return (
                                    <BotStreamingRow
                                      draft={draft}
                                      bot={botsById().get(draft.bot_id) ?? null}
                                      approvalsById={effectiveApprovalsById()}
                                      onDecideApproval={props.onDecideApproval}
                                    />
                                  );
                                })()}
                              </If>
                            }
                          >
                            <WaitingCollaboratorsRow />
                          </If>
                        }
                      >
                        <DateDividerRow
                          dateKey={
                            (row() as { kind: "divider"; dateKey: string; label: string })
                              .dateKey
                          }
                          label={
                            (row() as { kind: "divider"; dateKey: string; label: string })
                              .label
                          }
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

        {/* Floating Scroll-to-Bottom Pill with Unread Count */}
        <If when={scrolledUp()}>
          <FloatingScrollBottomPill
            unreadCount={unreadCount()}
            onPress={() => {
              scrolledUpThreadId.set(null);
              unreadCount.set(0);
              listRef?.scrollToOffset({ offset: 0, animated: true });
            }}
          />
        </If>
      </View>

      {/* Live Tool Steps Strip (when steps arrive before/without a streaming text bubble) */}
      <If
        when={
          props.liveToolSteps.length > 0 && resolvedStreamingDrafts().length === 0
        }
      >
        <View class="items-center px-5 pb-2">
          <View testID="bots-live-tool-steps" class="w-full max-w-[780px]">
            <ToolGroupBlock
              steps={toolTraceStepsToUnifiedSteps(props.liveToolSteps)}
              approvalsById={effectiveApprovalsById()}
              onDecideApproval={props.onDecideApproval}
              testIDPrefix="bots-live-tool-steps"
            />
          </View>
        </View>
      </If>

      {/* Thread-level Pending Inline HITL Approvals (deduplicated against history + live streams) */}
      <If when={unlinkedApprovals().length > 0}>
        <View class="items-center px-5 pb-2">
          <View class="w-full max-w-[780px] gap-2">
            <Each of={unlinkedApprovals()} key={(a) => a.id}>
              {(approval) => (
                <BotInlineApprovalCard
                  approval={approval()}
                  highlighted={activeHighlightApprovalId() === approval().id}
                  onDecide={props.onDecideApproval}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Optional Clear-Queue Action Strip when queued messages exist */}
      <If
        when={Boolean(
          props.onClearQueued &&
            props.queuedMessages &&
            props.queuedMessages.length > 0,
        )}
      >
        <View class="items-center px-5 pb-1">
          <View class="w-full max-w-[780px] flex-row items-center justify-between px-2">
            <Text class="text-[11px] text-ink-tertiary tabular-nums">
              {bt("msg.queued", { count: props.queuedMessages?.length ?? 0 })}
            </Text>
            <Button
              testID="bots-clear-queue-btn"
              style={AGENT_MOTION.press}
              onPress={() => props.onClearQueued?.()}
              class="px-2 py-0.5 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97]"
            >
              <Text class="text-[11px] font-medium text-ink-secondary">
                {bt("msg.clearQueue")}
              </Text>
            </Button>
          </View>
        </View>
      </If>

      {/* Unified ZCode Single-Box Native Composer */}
      <ZCodeComposer
        testIDPrefix="bots"
        modelTriggerTestID="bots-model-trigger"
        modelPickerTestID="bots-model-picker"
        stopBtnTestID="bots-stop-btn"
        initialText={props.draftValue ?? ""}
        placeholder={
          isDirectChat() && props.participantBots[0]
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
        onEnqueue={handleEnqueue}
        onStop={props.onStopSending}
      />
    </View>
  );
}
