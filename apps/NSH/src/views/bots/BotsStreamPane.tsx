/**
 * BotsStreamPane — ZCode-grade centered conversation canvas for AI Colleagues (`core.bots`):
 * - Centered `max-w-[780px]` reading column with inverted `<List>`, `G2` concentric corners,
 *   local-day date dividers, and live-only `seenMessageIds` anti-replay motion (`ZC-14`)
 * - Unified scroll-follow state (`resolveStreamScrollFollowState`) + shared `<ScrollToBottomPill />`
 *   & `<StreamWaitingRow />` (`ZC-02`) + `ListRef.measureScrollPosition()` 20-thread LRU restore (`ZC-17`)
 * - Native `onFileDragEnter` / `onFileDragLeave` / `onFileDrop` full-pane Dropzone + attachments (`ZC-07`)
 * - Multi-source `@` mentions (Bots + Space Pages/Tables/Files), `/` Slash commands + Skills,
 *   and `contextUsedTokens` ring (`ZC-07`, `ZC-16`)
 * - Unified `<TextView>` Markdown preset, upgraded `CodeBlockCard` (`onSaveAsPage`), native
 *   `<Collapsible reveal>` + `<ToolGroupBlock>` (`ZC-03`, `ZC-26`)
 * - Hover/Focus-reveal `MessageActionBar` with `HH:mm` `tabular-nums`, fixed-width copy,
 *   edit-and-resend, and regenerate (`ZC-18`)
 * - Out-of-band `<StreamRecoveryBanner />` + partial-content preservation (`ZC-29`, never pollutes `content`)
 * - Zero `text-[11px]`, zero emoji literals, 100% bilingual (`zh-CN` / `en`) via `bt(...)`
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
import { Button, Collapsible, TextView } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { pushToast, typographyPrefs } from "../../lib/store";
import type {
  ApprovalItem,
  BotSummary,
  BotThreadMessage,
  BotThreadSummary,
  GatewayModelItem,
  ReasoningEffortLevel,
} from "../../lib/types";
import {
  buildToneMarkdownClasses,
  buildToneMarkdownStyles,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneInput,
} from "../../ui";
import {
  AGENT_MOTION,
  COLLAPSIBLE_REVEAL_SPRING,
  createMessageEnterMotion,
  createSeenMessageIds,
  G2,
  resolveMotionStyle,
} from "../agent/motionPresets";
import { ReasoningBlock } from "../agent/ReasoningBlock";
import { ScrollToBottomPill, StreamWaitingRow } from "../agent/ScrollToBottomPill";
import {
  StreamRecoveryBanner,
  type StreamErrorInfo,
} from "../agent/StreamRecoveryBanner";
import { ToolGroupBlock } from "../agent/ToolGroupBlock";
import {
  type ComposerAttachmentItem,
  type ComposerMentionOption,
  type ComposerSlashCommand,
  ZCodeComposer,
} from "../agent/ZCodeComposer";
import {
  formatApprovalPresentation,
  formatToolDuration,
  type QueuedMessageItem,
  resolveStreamScrollFollowState,
  toolTraceStepsToUnifiedSteps,
  type UnifiedToolStep as ZCodeUnifiedToolStep,
} from "../agent/zcodeChatModel";
import { MAX_COMPOSER_ATTACHMENTS } from "../agent/composerAttachments";
import type { SpaceSkillSummary } from "./botsApiExt";
import { type BotStreamingReply, formatShortTime } from "./botsData";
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
  extractApprovalIdsFromContent,
  formatQuotedMessage,
  MessageActionBar,
  MessageRichBody,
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
  /** Optional per-bot isolated streaming drafts. Takes precedence over `streamingReplies`. */
  streamingDrafts?: BotStreamingDraft[];
  liveToolSteps: ToolTraceStep[];
  threadApprovals: ApprovalItem[];
  gatewayModels?: GatewayModelItem[];
  selectedModelId?: string | null;
  recentModelIds?: string[];
  selectedModelLabel?: string;
  contextUsedTokens?: number;
  contextWindow?: number;
  supportedEffortLevels?: ReasoningEffortLevel[];
  reasoningEffort?: ReasoningEffortLevel;
  queuedMessages?: QueuedMessageItem[];
  draftValue?: string;
  highlightMessageId?: string | null;
  highlightApprovalId?: string | null;
  workspaceMentions?: ComposerMentionOption[];
  slashCommands?: readonly ComposerSlashCommand[];
  spaceSkills?: readonly SpaceSkillSummary[];
  streamError?: StreamErrorInfo | null;
  fallbackModelLabel?: string | null;
  rosterCollapsed?: boolean;
  loading: boolean;
  loadError: string | null;
  messagesLoading: boolean;
  sending: boolean;
  drawerMode: BotsDrawerMode;
  onRetryLoad: () => void;
  onCreateBot: () => void;
  onOpenDrawer: (mode: BotsDrawerTab) => void;
  onExpandRoster?: () => void;
  onSelectModel?: (model: GatewayModelItem) => void;
  onCycleEffort?: () => void;
  onEnqueueMessage?: (content: string) => void;
  onRemoveQueuedMessage?: (id: string) => void;
  onClearQueued?: () => void;
  onDraftChange?: (val: string) => void;
  onResendMessage?: (msg: BotThreadMessage) => void;
  onSendMessage: (content: string) => Promise<void>;
  onStopSending?: () => void;
  onScrollFollowChange?: (followingBottom: boolean) => void;
  onExecuteSlashCommand?: (
    command: ComposerSlashCommand,
    args: string,
  ) => void | Promise<void>;
  onCompactContext?: () => void | Promise<void>;
  onSaveCodeAsPage?: (code: string, language: string) => void | Promise<void>;
  onRetryStreamError?: () => void;
  onContinuePartial?: () => void;
  onSwitchFallbackModel?: () => void;
  onOpenProviderSettings?: (providerId?: string | null) => void;
  onDismissStreamError?: () => void;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    reason?: string,
  ) => Promise<void>;
}

interface QuotedMessageRef {
  id: string;
  threadId: string;
  senderLabel: string;
  content: string;
}

interface SavedThreadScrollState {
  index: number;
  offset: number;
  atBottom: boolean;
}

type StreamRowItem =
  | { kind: "divider"; id: string; dateKey: string; label: string }
  | { kind: "message"; id: string; message: BotThreadMessage }
  | { kind: "stream"; id: string; draft: BotStreamingDraft }
  | { kind: "waiting"; id: string };

type InlineMentionPart =
  | { kind: "text"; value: string }
  | { kind: "mention"; value: string };

const MAX_SCROLL_HISTORY_THREADS = 20;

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
      bt("stream.starterDirect1"),
      desc
        ? bt("stream.starterDirect2WithDesc", { desc })
        : bt("stream.starterDirect2Default"),
      bt("stream.starterDirect3"),
    ];
  }
  const mentionPrefix = primary ? `@${primary.slug} ` : "@all ";
  return [
    bt("stream.starterRoom1"),
    bt("stream.starterRoom2", { prefix: mentionPrefix }),
    bt("stream.starterRoom3"),
  ];
}

function inferAttachmentKindFromName(
  name: string,
  mimeType?: string,
): ComposerAttachmentItem["kind"] {
  const mime = (mimeType ?? "").toLowerCase();
  const lower = name.toLowerCase();
  if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg|heic)$/.test(lower)) {
    return "image";
  }
  if (mime === "application/pdf" || lower.endsWith(".pdf")) {
    return "pdf";
  }
  if (/\.(ts|tsx|js|jsx|rs|py|go|json|md|yml|yaml|toml|sql|sh|css|html)$/.test(lower)) {
    return "code";
  }
  return "file";
}

function filenameFromUri(uri: string): string {
  const cleaned = uri.replace(/^file:\/\//i, "").replace(/\/+$/, "");
  const parts = cleaned.split("/").filter(Boolean);
  const tail = parts[parts.length - 1] ?? cleaned;
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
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
          <Text class="text-xs font-semibold text-foreground">{initial()}</Text>
        }
      >
        <Text class="text-xs">{emoji()}</Text>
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
      <Text class="text-xs font-medium text-ink-tertiary tabular-nums shrink-0">
        {props.label}
      </Text>
      <View class="flex-1 h-[1px] bg-border" />
    </View>
  );
}

function WaitingCollaboratorsRow(): JSX.Element {
  return (
    <View
      testID="bots-waiting-indicator"
      class="w-full py-1.5 items-start"
    >
      <StreamWaitingRow label={bt("stream.waiting")} />
    </View>
  );
}

function BotInlineApprovalCard(props: {
  approval: ApprovalItem;
  highlighted?: boolean;
  isLive?: boolean;
  onDecide: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    reason?: string,
  ) => void | Promise<void>;
  testID?: string;
}): JSX.Element {
  const submitting = signal(false);
  const decisionError = signal<string | null>(null);
  const reasonOpen = signal(false);
  const reasonInput = signal("");
  const motion = createMessageEnterMotion(Boolean(props.isLive));

  const submit = async (decision: "approved" | "rejected") => {
    submitting.set(true);
    decisionError.set(null);
    try {
      const note = decision === "rejected" ? reasonInput().trim() || undefined : undefined;
      await Promise.resolve(props.onDecide(props.approval, decision, note));
    } catch (err) {
      decisionError.set(
        err instanceof Error ? err.message : bt("stream.approvalErrFallback"),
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
                <Text class="text-xs font-mono text-ink-tertiary shrink-0">
                  {presentation().toolCode ?? ""}
                </Text>
              </If>
            </View>
            <ToneBadge label={bt("stream.approvalPending")} tone="warning" />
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

          <If when={reasonOpen()}>
            <ToneInput
              value={reasonInput()}
              placeholder={
                resolvedLocale() === "en"
                  ? "Optional rejection note…"
                  : "可选：填写驳回理由…"
              }
              testID={`approval-reason-${props.approval.id}`}
              onChange={(v) => reasonInput.set(v)}
              onSubmit={() => void submit("rejected")}
            />
          </If>

          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <Button
              testID={`approval-reason-toggle-${props.approval.id}`}
              style={resolveMotionStyle(AGENT_MOTION.hover)}
              onPress={() => reasonOpen.update((v) => !v)}
              class="px-2 py-1 rounded-sm hover:bg-tint-field flex-row items-center gap-1"
            >
              <ToneIcon name="pencil" size={12} class="tint-ink-tertiary" />
              <Text class="text-xs text-ink-secondary">
                {resolvedLocale() === "en" ? "Note" : "理由"}
              </Text>
            </Button>
            <View class="flex-row items-center justify-end gap-2">
              <ToneButton
                variant="ghost"
                size="sm"
                label={bt("stream.approvalReject")}
                disabled={submitting()}
                class="shrink-0 px-3"
                testID={`approval-reject-${props.approval.id}`}
                onPress={() => void submit("rejected")}
              />
              <ToneButton
                variant="primary"
                size="sm"
                label={bt("stream.approvalApprove")}
                busy={submitting()}
                class="shrink-0 px-3"
                testID={`approval-approve-${props.approval.id}`}
                onPress={() => void submit("approved")}
              />
            </View>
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
            <Text class="text-xs font-mono text-ink-tertiary shrink-0">
              {presentation().toolCode ?? ""}
            </Text>
          </If>
        </View>
        <Text
          class={`text-xs font-medium shrink-0 ${
            props.approval.status === "approved"
              ? "text-added"
              : "text-destructive"
          }`}
        >
          {props.approval.status === "approved"
            ? bt("stream.approvalApproved")
            : bt("stream.approvalRejected")}
        </Text>
      </View>
    </If>
  );
}

/** ZC-26: Native `<Collapsible reveal>` delegating historical tool traces to `<ToolGroupBlock>`. */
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
    return bt("stream.toolStepsSummary", {
      count: props.steps.length,
      last: last.summary || last.name,
    });
  };

  return (
    <If when={props.steps.length > 0}>
      <Collapsible
        testID={`bots-msg-${props.messageId}-trace-0`}
        open={expanded()}
        reveal={true}
        revealSpring={COLLAPSIBLE_REVEAL_SPRING}
        class="w-full gap-1.5"
        content={
          <View testID={`bots-msg-${props.messageId}-trace-0-list`} class="w-full">
            <ToolGroupBlock
              steps={props.steps}
              testIDPrefix={`bots-msg-${props.messageId}-tools`}
            />
          </View>
        }
      >
        <Button
          testID={`bots-msg-${props.messageId}-trace-0-toggle`}
          expanded={expanded()}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          onPress={() => expanded.update((v) => !v)}
          class="self-start max-w-full px-2.5 py-1 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
        >
          <View class={`w-1.5 h-1.5 rounded-full shrink-0 ${dotClass()}`} />
          <Text class="text-xs text-ink-secondary truncate">{headline()}</Text>
          <If when={Boolean(totalDuration())}>
            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
              {totalDuration()}
            </Text>
          </If>
          <ToneIcon
            name="chevron-right"
            size={12}
            style={resolveMotionStyle(AGENT_MOTION.chevron)}
            class={`tint-ink-tertiary shrink-0 ${expanded() ? "rotate-90" : ""}`}
          />
        </Button>
      </Collapsible>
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
          class="text-base text-foreground leading-[1.72]"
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
                  class="text-base text-foreground leading-[1.72]"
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
  senderBot?: BotSummary | null;
  linkedApprovals: ApprovalItem[];
  highlighted?: boolean;
  highlightApprovalId?: string | null;
  isLive?: boolean;
  isLastAssistant?: boolean;
  sending: boolean;
  onQuote: (ref: QuotedMessageRef) => void;
  onEdit?: (msg: BotThreadMessage) => void;
  onRegenerate?: (msg: BotThreadMessage) => void;
  onResend?: (msg: BotThreadMessage) => void;
  onSaveCodeAsPage?: (code: string, language: string) => void | Promise<void>;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    reason?: string,
  ) => Promise<void>;
}): JSX.Element {
  const motion = createMessageEnterMotion(Boolean(props.isLive));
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

  const formattedTime = () => formatShortTime(props.message.created_at);

  return (
    <If
      when={isSystem()}
      else={
        <View
          testID={`bots-msg-${props.message.id}`}
          style={motion.style}
          class={`group w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"}`}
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
            <If when={isSummary()}>
              <View testID={`bots-msg-${props.message.id}-summary-badge`}>
                <ToneBadge label={bt("msg.summaryBadge")} tone="accent" />
              </View>
            </If>
            <If when={!isUser() && Boolean(props.senderBot?.model)}>
              <Text class="text-xs font-mono text-ink-tertiary">
                {props.senderBot?.model ?? ""}
              </Text>
            </If>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {formattedTime()}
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

                  {/* Unified ToolGroupBlock inside native Collapsible reveal */}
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
                            <Text class="text-xs font-medium text-foreground">
                              {`@${slug()}`}
                            </Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>

                  {/* Clean body segments (unified Tone Markdown preset + upgraded CodeBlockCard) */}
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
                              options={{ streaming: false }}
                              selectable={true}
                              codeBlockLanguageLabel={false}
                              classes={buildToneMarkdownClasses()}
                              styles={buildToneMarkdownStyles(typographyPrefs())}
                            />
                          }
                        >
                          <CodeBlockCard
                            language={
                              (seg() as { kind: "code"; language: string; code: string })
                                .language
                            }
                            code={
                              (seg() as { kind: "code"; language: string; code: string })
                                .code
                            }
                            meta={
                              (seg() as { kind: "code"; meta?: string }).meta
                            }
                            streaming={false}
                            onSaveAsPage={props.onSaveCodeAsPage}
                            testIDPrefix={`bots-msg-${props.message.id}-code-${idx()}`}
                          />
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
                      isLive={props.isLive}
                      onDecide={props.onDecideApproval}
                    />
                  )}
                </Each>
              </View>
            </If>
          </View>

          {/* ZC-18 Hover/Focus-Reveal Message Action Bar: Timestamp + Fixed-Width Copy + Quote + Edit/Regenerate */}
          <MessageActionBar
            content={copyPayload()}
            timestamp={formattedTime()}
            hoverReveal={true}
            disabled={props.sending}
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
            onEdit={
              isUser() && props.onEdit
                ? () => props.onEdit?.(props.message)
                : undefined
            }
            onRegenerate={
              !isUser() && (props.onRegenerate || props.onResend)
                ? () => {
                    if (props.onRegenerate) props.onRegenerate(props.message);
                    else props.onResend?.(props.message);
                  }
                : undefined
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
  draft: BotStreamingDraft;
  bot?: BotSummary | null;
  approvalsById: Map<string, ApprovalItem>;
  isLive?: boolean;
  onSaveCodeAsPage?: (code: string, language: string) => void | Promise<void>;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    reason?: string,
  ) => Promise<void>;
}): JSX.Element {
  const motion = createMessageEnterMotion(Boolean(props.isLive));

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
        <ToneBadge
          label={props.draft.done ? bt("msg.stopped") : bt("msg.streaming")}
          tone={props.draft.done ? "neutral" : "warning"}
        />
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
          onSaveAsPage={props.onSaveCodeAsPage}
          testIDPrefix={`bots-stream-${props.draft.bot_id}`}
        />

        <If when={props.draft.done && Boolean(bodyText().trim())}>
          <View class="flex-row items-center justify-between gap-2 pt-0.5">
            <Text class="text-xs text-ink-tertiary">{bt("stream.partialPreserved")}</Text>
            <MessageActionBar
              content={bodyText()}
              align="start"
              testIDPrefix={`bots-stream-${props.draft.bot_id}-partial`}
            />
          </View>
        </If>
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

  // ZC-07: Full-pane native File Dropzone + composer attachments
  const fileDragActive = signal<boolean>(false);
  const attachments = signal<ComposerAttachmentItem[]>([]);
  let fileDragDepth = 0;

  // ZC-18: Inline edit-and-resend state (stashes original draft; Esc restores)
  const editingMessage = signal<{ id: string; stashedDraft: string } | null>(null);
  const editDraftOverride = signal<string | null>(null);

  // ZC-14: Live-only anti-replay registry + user scrolling detector
  const seenRegistry = createSeenMessageIds();
  const isUserScrolling = signal<boolean>(false);
  let scrollSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastUserScrollUpAtMs: number | null = null;

  // ZC-17: Per-thread scroll position LRU cache (up to 20 threads) via `ListRef.measureScrollPosition()`
  const scrollPosCache = new Map<string, SavedThreadScrollState>();
  let measurePending = false;

  const saveThreadScrollPos = (threadId: string, atBottom: boolean) => {
    if (!threadId || !listRef || measurePending) return;
    if (atBottom) {
      scrollPosCache.delete(threadId);
      scrollPosCache.set(threadId, { index: 0, offset: 0, atBottom: true });
      if (scrollPosCache.size > MAX_SCROLL_HISTORY_THREADS) {
        const oldest = scrollPosCache.keys().next().value;
        if (oldest) scrollPosCache.delete(oldest);
      }
      return;
    }
    if (typeof listRef.measureScrollPosition !== "function") return;
    measurePending = true;
    void listRef
      .measureScrollPosition()
      .then((pos) => {
        if (!pos) return;
        scrollPosCache.delete(threadId);
        scrollPosCache.set(threadId, {
          index: pos.index,
          offset: pos.offset,
          atBottom: false,
        });
        if (scrollPosCache.size > MAX_SCROLL_HISTORY_THREADS) {
          const oldest = scrollPosCache.keys().next().value;
          if (oldest) scrollPosCache.delete(oldest);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        measurePending = false;
      });
  };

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

  // Notify parent (ZC-02 Scroll-Aware coalescer) whenever follow-bottom state changes
  effect(() => {
    const away = scrolledUp();
    props.onScrollFollowChange?.(!away);
  });

  // Restore scroll position & seed seenMessageIds on thread switch; increment unread when scrolled up
  effect(() => {
    const tid = props.activeThread?.id ?? null;
    const msgs = props.messages;
    const msgCount = msgs.length;

    if (tid !== prevThreadId) {
      if (prevThreadId) {
        saveThreadScrollPos(prevThreadId, scrolledUpThreadId() !== prevThreadId);
      }
      prevThreadId = tid;
      prevMessageCount = msgCount;
      seenRegistry.clear();
      seenRegistry.seedHistory(msgs.map((m) => m.id));
      const saved = tid ? scrollPosCache.get(tid) : undefined;
      queueMicrotask(() => {
        editingMessage.set(null);
        editDraftOverride.set(null);
        unreadCount.set(0);
        if (saved && !saved.atBottom) {
          scrolledUpThreadId.set(tid);
          listRef?.scrollToIndex({
            index: saved.index,
            viewOffset: -saved.offset,
            animated: false,
          });
        } else {
          scrolledUpThreadId.set(null);
          listRef?.scrollToOffset({ offset: 0, animated: false });
        }
      });
      return;
    }

    if (msgCount > prevMessageCount) {
      const delta = msgCount - prevMessageCount;
      // If thread just loaded its initial batch (0 -> N), seed history without replaying animations
      if (prevMessageCount === 0 && msgCount > 1) {
        seenRegistry.seedHistory(msgs.map((m) => m.id));
      }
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
    if (scrollSettleTimer !== null) clearTimeout(scrollSettleTimer);
  });

  // ZC-07: Multi-source `@` mentions (Bots + Space Pages/Tables/Files)
  const mentionOptions = computed<ComposerMentionOption[]>(() => {
    const botOptions: ComposerMentionOption[] = props.bots
      .filter((b) => b.enabled)
      .map((b) => ({
        slug: b.slug,
        label: `@${b.slug} · ${b.name}`,
        subtitle: `@${b.slug}`,
        group: "bot",
        testID: `bots-mention-${b.slug}`,
      }));
    const botsSection: ComposerMentionOption[] = isDirectChat()
      ? botOptions
      : [
          {
            slug: "all",
            label: bt("msg.mentionAll"),
            subtitle: "@all",
            group: "bot",
            testID: "bots-mention-all",
          },
          ...botOptions,
        ];
    const workspaceSection = props.workspaceMentions ?? [];
    return [...botsSection, ...workspaceSection];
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
    if (msg.sender_type === "user") return bt("stream.senderUser");
    if (msg.sender_type === "system") return bt("stream.senderSystem");
    if (msg.sender_bot_id) {
      const found = botsById().get(msg.sender_bot_id);
      if (found) return `${found.name} (@${found.slug})`;
    }
    return bt("stream.senderBot");
  };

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

  const lastAssistantMsgId = computed<string | null>(() => {
    const list = props.messages;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].sender_type === "bot") return list[i].id;
    }
    return null;
  });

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

  const addAttachments = (incoming: ComposerAttachmentItem[]) => {
    if (incoming.length === 0) return;
    const current = attachments();
    const room = Math.max(0, MAX_COMPOSER_ATTACHMENTS - current.length);
    if (room === 0) {
      pushToast({ title: bt("stream.dropLimitReached"), severity: "warning" });
      return;
    }
    const accepted = incoming.slice(0, room);
    if (incoming.length > room) {
      pushToast({ title: bt("stream.dropLimitReached"), severity: "warning" });
    }
    attachments.set([...current, ...accepted]);
  };

  const handleFileDrop = (e: {
    uris: string[];
    mimeTypes: string[];
    files: { file: File | null; name: string; type: string; size: number; status: "read" | "tooLarge" }[];
    links: string[];
  }) => {
    fileDragDepth = 0;
    fileDragActive.set(false);
    const next: ComposerAttachmentItem[] = [];
    let hadTooLarge = false;
    const seen = new Set<string>();

    for (let i = 0; i < (e.files ?? []).length; i += 1) {
      const f = e.files[i];
      if (f.status === "tooLarge") {
        hadTooLarge = true;
        continue;
      }
      const key = `file:${f.name}:${f.size}`;
      if (seen.has(key)) continue;
      seen.add(key);
      next.push({
        id: `drop-f-${Date.now()}-${i}`,
        name: f.name,
        sizeBytes: f.size,
        kind: inferAttachmentKindFromName(f.name, f.type),
        uri: e.uris?.[i],
      });
    }

    for (let i = 0; i < (e.uris ?? []).length; i += 1) {
      const uri = e.uris[i];
      if (!uri) continue;
      const name = filenameFromUri(uri);
      if (next.some((item) => item.uri === uri || item.name === name)) continue;
      next.push({
        id: `drop-u-${Date.now()}-${i}`,
        name,
        kind: inferAttachmentKindFromName(name, e.mimeTypes?.[i]),
        uri,
      });
    }

    for (let i = 0; i < (e.links ?? []).length; i += 1) {
      const link = e.links[i];
      if (!link) continue;
      next.push({
        id: `drop-l-${Date.now()}-${i}`,
        name: link,
        kind: "file",
        uri: link,
      });
    }

    if (hadTooLarge) {
      pushToast({ title: bt("stream.dropTooLarge"), severity: "warning" });
    }
    if (next.length > 0) {
      addAttachments(next);
    }
  };

  const handleStartEditMessage = (msg: BotThreadMessage) => {
    const stashed = props.draftValue ?? "";
    editingMessage.set({ id: msg.id, stashedDraft: stashed });
    editDraftOverride.set(msg.content);
    props.onDraftChange?.(msg.content);
  };

  const handleCancelEditMessage = () => {
    const cur = editingMessage();
    if (!cur) return;
    editingMessage.set(null);
    editDraftOverride.set(null);
    props.onDraftChange?.(cur.stashedDraft);
  };

  const handleSend = async (rawText: string) => {
    const quote = activeQuote();
    const attached = attachments();
    const attachmentPrefix =
      attached.length > 0
        ? `${attached
            .map((a) => (a.uri ? `[${a.name}](${a.uri})` : `[${a.name}]`))
            .join(" ")}\n\n`
        : "";
    const composed = `${attachmentPrefix}${rawText}`.trim();
    if (!composed) return;
    const payload = quote
      ? `${formatQuotedMessage(quote.senderLabel, quote.content)}${composed}`
      : composed;
    quotedMessage.set(null);
    attachments.set([]);
    editingMessage.set(null);
    editDraftOverride.set(null);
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

  const composerDraftKey = computed<string | undefined>(() => {
    const tid = props.activeThread?.id;
    const edit = editingMessage();
    if (edit) return `bots-edit:${edit.id}`;
    return tid ? `bots:${tid}` : undefined;
  });

  const mappedSpaceSkills = computed(() =>
    (props.spaceSkills ?? []).map((sk) => ({
      id: sk.id,
      slug: sk.slug ?? sk.id,
      name: sk.name,
      description: sk.description ?? "",
      enabled: sk.enabled !== false,
    })),
  );

  return (
    <View
      testID="bots-canvas"
      class="relative flex-1 flex-col bg-background min-w-0"
      onFileDragEnter={() => {
        fileDragDepth += 1;
        fileDragActive.set(true);
      }}
      onFileDragLeave={() => {
        fileDragDepth = Math.max(0, fileDragDepth - 1);
        if (fileDragDepth === 0) fileDragActive.set(false);
      }}
      onFileDrop={(e) => handleFileDrop(e)}
    >
      {/* Top 52px Header */}
      <View class="h-[52px] px-5 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 min-w-0 flex-1">
          <If when={Boolean(props.rosterCollapsed && props.onExpandRoster)}>
            <Button
              testID="bots-roster-expand-btn"
              accessibilityLabel={bt("roster.expandA11y")}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => props.onExpandRoster?.()}
              class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] shrink-0 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ToneIcon name="panel-left" size={14} class="tint-foreground" />
            </Button>
          </If>
          <Text
            testID="bots-active-title"
            class="text-base font-semibold text-foreground truncate"
          >
            {props.activeThread?.title ??
              (props.selectedBot ? props.selectedBot.name : bt("stream.workbenchTitle"))}
          </Text>
          <If when={hasLiveStreaming()}>
            <ToneBadge label={bt("msg.streaming")} tone="warning" />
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
            label={bt("stream.btnSettings")}
            selected={props.drawerMode === "settings"}
            testID="bots-open-settings-btn"
            onPress={() => props.onOpenDrawer("settings")}
          />
          <ToneButton
            size="sm"
            variant="secondary"
            label={bt("stream.btnTriggers")}
            selected={props.drawerMode === "triggers"}
            testID="bots-open-triggers-btn"
            onPress={() => props.onOpenDrawer("triggers")}
          />
          <ToneButton
            size="sm"
            variant="secondary"
            label={bt("stream.btnTasks")}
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
                  title={props.loading ? bt("stream.loading") : bt("stream.selectPromptTitle")}
                  description={bt("stream.selectPromptDesc")}
                  actionLabel={bt("stream.newBotAction")}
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
                          ? bt("stream.loadingMessages")
                          : isDirectChat() && props.participantBots[0]
                            ? bt("stream.directReady", { name: props.participantBots[0].name })
                            : bt("stream.roomReady")}
                      </Text>
                      <Text class="text-xs text-ink-secondary">
                        {isDirectChat() ? bt("stream.directHint") : bt("stream.roomHint")}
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
                              style={{ ...G2, ...resolveMotionStyle(AGENT_MOTION.press) }}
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
                      isUserScrolling.set(true);
                      if (scrollSettleTimer !== null) clearTimeout(scrollSettleTimer);
                      scrollSettleTimer = setTimeout(() => {
                        isUserScrolling.set(false);
                        scrollSettleTimer = null;
                      }, 180);

                      const dist = Math.max(0, ev.offset.y);
                      if (dist > 48) {
                        lastUserScrollUpAtMs = Date.now();
                      }
                      const follow = resolveStreamScrollFollowState({
                        distanceFromBottomPx: dist,
                        lastUserScrollUpAtMs,
                      });
                      const tid = props.activeThread?.id ?? null;
                      const nextId = !follow.atBottom ? tid : null;
                      if (nextId !== scrolledUpThreadId()) {
                        scrolledUpThreadId.set(nextId);
                      }
                      if (follow.atBottom && unreadCount() > 0) {
                        unreadCount.set(0);
                      }
                      if (tid) {
                        saveThreadScrollPos(tid, follow.atBottom);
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
                                  const isLive = seenRegistry.consumeLive(
                                    msg.id,
                                    true,
                                    isUserScrolling(),
                                  );
                                  return (
                                    <BotMessageRow
                                      message={msg}
                                      senderLabel={resolveSenderLabel(msg)}
                                      senderBot={senderBot}
                                      linkedApprovals={linked}
                                      highlighted={activeHighlightMsgId() === msg.id}
                                      highlightApprovalId={activeHighlightApprovalId()}
                                      isLive={isLive}
                                      isLastAssistant={lastAssistantMsgId() === msg.id}
                                      sending={props.sending}
                                      onQuote={(ref) => quotedMessage.set(ref)}
                                      onEdit={handleStartEditMessage}
                                      onRegenerate={props.onResendMessage}
                                      onResend={props.onResendMessage}
                                      onSaveCodeAsPage={props.onSaveCodeAsPage}
                                      onDecideApproval={props.onDecideApproval}
                                    />
                                  );
                                })()}
                              >
                                {(() => {
                                  const draft = (
                                    row() as { kind: "stream"; draft: BotStreamingDraft }
                                  ).draft;
                                  const isLive = seenRegistry.consumeLive(
                                    `stream:${draft.thread_id}:${draft.bot_id}`,
                                    !draft.done,
                                    isUserScrolling(),
                                  );
                                  return (
                                    <BotStreamingRow
                                      draft={draft}
                                      bot={botsById().get(draft.bot_id) ?? null}
                                      approvalsById={effectiveApprovalsById()}
                                      isLive={isLive}
                                      onSaveCodeAsPage={props.onSaveCodeAsPage}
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
            title={bt("stream.loadFailed")}
            description={props.loadError ?? ""}
            actionLabel={bt("stream.retry")}
            onAction={props.onRetryLoad}
          />
        </If>

        {/* ZC-02 Shared Floating Scroll-to-Bottom Pill with Unread Count */}
        <ScrollToBottomPill
          visible={scrolledUp()}
          unreadCount={unreadCount()}
          isLive={true}
          testID="bots-scroll-bottom"
          class="absolute bottom-2"
          onPress={() => {
            scrolledUpThreadId.set(null);
            unreadCount.set(0);
            listRef?.scrollToOffset({ offset: 0, animated: true });
          }}
        />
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
                  isLive={seenRegistry.consumeLive(
                    `apr:${approval().id}`,
                    approval().status === "pending",
                    isUserScrolling(),
                  )}
                  onDecide={props.onDecideApproval}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* ZC-29 Structured Out-of-Band Stream Recovery Banner (never pollutes message.content) */}
      <If when={Boolean(props.streamError)}>
        <View class="items-center px-5 pb-2">
          <View class="w-full max-w-[780px]">
            <StreamRecoveryBanner
              error={props.streamError!}
              fallbackModelLabel={props.fallbackModelLabel}
              onRetry={props.onRetryStreamError}
              onContinuePartial={props.onContinuePartial}
              onSwitchFallbackModel={props.onSwitchFallbackModel}
              onOpenProviderSettings={props.onOpenProviderSettings}
              onDismiss={props.onDismissStreamError}
              testIDPrefix="bots-stream-recovery"
            />
          </View>
        </View>
      </If>

      {/* ZC-18 Active Edit-and-Resend Indicator Banner */}
      <If when={Boolean(editingMessage())}>
        <View class="items-center px-5 pb-1">
          <View
            testID="bots-editing-banner"
            style={G2}
            class="w-full max-w-[780px] rounded-[10px] bg-tint-group border border-border px-3 py-1.5 flex-row items-center justify-between gap-2"
          >
            <Text class="text-xs text-ink-secondary flex-1 truncate">
              {bt("stream.editingBanner")}
            </Text>
            <ToneButton
              size="sm"
              variant="ghost"
              label={bt("stream.editingCancel")}
              testID="bots-editing-cancel-btn"
              onPress={handleCancelEditMessage}
            />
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
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {bt("msg.queued", { count: props.queuedMessages?.length ?? 0 })}
            </Text>
            <Button
              testID="bots-clear-queue-btn"
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => props.onClearQueued?.()}
              class="px-2 py-0.5 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97]"
            >
              <Text class="text-xs font-medium text-ink-secondary">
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
        draftKey={composerDraftKey()}
        draftValue={editDraftOverride() ?? props.draftValue ?? ""}
        initialText={editDraftOverride() ?? props.draftValue ?? ""}
        onDraftChange={(val) => {
          if (editingMessage()) {
            editDraftOverride.set(val);
          }
          props.onDraftChange?.(val);
        }}
        placeholder={
          isDirectChat() && props.participantBots[0]
            ? bt("stream.composerDirectPlaceholder", {
                name: props.participantBots[0].name,
              })
            : bt("msg.composerPlaceholder")
        }
        accessibilityLabel={bt("stream.composerA11y")}
        streaming={hasLiveStreaming()}
        models={props.gatewayModels ?? []}
        selectedModelId={props.selectedModelId ?? null}
        recentModelIds={props.recentModelIds ?? []}
        selectedModelLabel={props.selectedModelLabel ?? bt("stream.defaultModel")}
        supportedEffortLevels={props.supportedEffortLevels ?? []}
        reasoningEffort={props.reasoningEffort ?? "medium"}
        contextUsedTokens={props.contextUsedTokens ?? 0}
        contextWindow={props.contextWindow ?? 0}
        onCompact={props.onCompactContext}
        queuedMessages={props.queuedMessages ?? []}
        quotedMessage={activeQuote()}
        attachments={attachments()}
        onAddAttachments={addAttachments}
        onRemoveAttachment={(id) =>
          attachments.update((list) => list.filter((item) => item.id !== id))
        }
        mentionOptions={mentionOptions()}
        quickMentions={quickMentions()}
        autoMentionTrigger={true}
        slashCommands={props.slashCommands}
        spaceSkills={mappedSpaceSkills()}
        onExecuteSlashCommand={props.onExecuteSlashCommand}
        onSelectModel={(model) => props.onSelectModel?.(model)}
        onCycleEffort={() => props.onCycleEffort?.()}
        onClearQuote={() => quotedMessage.set(null)}
        onRemoveQueued={(id) => props.onRemoveQueuedMessage?.(id)}
        onClearQueued={props.onClearQueued}
        onSend={handleSend}
        onEnqueue={handleEnqueue}
        onStop={props.onStopSending}
      />

      {/* ZC-07: Full-Pane Tone UI Solid-Surface Dashed Dropzone Overlay */}
      <If when={fileDragActive()}>
        <View
          testID="bots-file-dropzone"
          style={{ pointerEvents: "none" }}
          class="absolute inset-0 z-20 p-5 items-center justify-center bg-background/90"
        >
          <View
            style={G2}
            class="w-full h-full rounded-[16px] border-2 border-dashed border-outline bg-surface items-center justify-center gap-2 px-6"
          >
            <ToneIcon name="upload" size={24} class="tint-foreground" />
            <Text class="text-sm font-semibold text-foreground text-center">
              {bt("stream.dropTitle")}
            </Text>
            <Text class="text-xs text-ink-secondary text-center">
              {bt("stream.dropSubtitle")}
            </Text>
          </View>
        </View>
      </If>
    </View>
  );
}
