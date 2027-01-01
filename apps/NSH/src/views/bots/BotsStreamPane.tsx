/**
 * BotsStreamPane — ZCode-grade centered conversation canvas for AI Colleagues (`core.bots`):
 * - Centered `max-w-[780px]` reading column with inverted `<List>`, `G2` concentric corners,
 *   local-day date dividers, `ToneScrollFade` (`ZC-25`), `ScrollToBottomPill` (`ZC-02`),
 *   per-thread `ListRef.measureScrollPosition` scroll cache (`ZC-17`), and Live-Only entrance guard (`ZC-14`)
 * - Unified historical & live streaming `<ReasoningBlock>` (`<think>` + `bot_thinking_delta`) +
 *   `<ToolGroupBlock>` (full `args`/`output`/`error`/`durationMs`, per-bot `BotStreamingDraft.steps` isolation)
 * - Bot avatar micro-badges, summarizer emphasis cards, `@mention` capsules, styled user quote blocks,
 *   clean-text copy, quote reply, edit-resend, and regenerate/resend actions
 * - Native `<TextView options={{ streaming }} />` + upgraded `CodeBlockCard` toolbar + `file:line` + `fdb://` chips
 * - Deduplicated HITL inline approval cards with `1`/`3` shortcuts, optional reject note, inline error bar,
 *   compact single-line collapse on decision, and self-contained fallback card
 * - Full-window native `onFileDragEnter`/`Leave`/`Drop` Dropzone (`ZC-07`)
 * - SSE reconnect banner + 429/Auth/Quota inline recovery banner + interrupted partial preservation (`ZC-29`)
 * - 1:1 direct-chat `@all` suppression, empty-room starter prompt chips, `onStopSending` (`ZC-06`),
 *   `contextUsedTokens` + `onCompactContext` (`ZC-16`), `draftKey` / `draftValue`, and queue controls
 */
import {
  cleanup,
  computed,
  createMotion,
  effect,
  type JSX,
  keymap,
  List,
  type ListRef,
  signal,
  Text,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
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
  EngineIcon,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneInput,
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
import { AGENT_MOTION, createMessageEnterMotion, G2 } from "../agent/motionPresets";
import { ReasoningBlock } from "../agent/ReasoningBlock";
import { ScrollToBottomPill } from "../agent/ScrollToBottomPill";
import { ToolGroupBlock } from "../agent/ToolGroupBlock";
import {
  type ComposerSendPayloadMeta,
  ZCodeComposer,
} from "../agent/ZCodeComposer";
import {
  collapseAdjacentSettledApprovals,
  createSeenMotionGate,
  formatApprovalPresentation,
  formatToolDuration,
  mapApprovalStatusToOutcome,
  type QueuedMessageItem,
  reduceStreamingExitState,
  type SeenMotionGate,
  STREAM_COLLAPSE_EXIT_MS,
  type StreamingExitState,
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
  resolveBotAvatarIcon,
} from "./botsData";
import type { BotsDrawerMode, BotsDrawerTab } from "./BotsDrawer";
import {
  type BotsStreamErrorState,
  createThreadScrollCache,
} from "./botsHelpers";
import { bt } from "./botsI18n";
import type { BotStreamingDraft } from "./botsRealtimeState";
import {
  BotsInlineRecoveryBanner,
  BotsPartialInterruptedBanner,
  BotsSseReconnectBanner,
} from "./BotsRecoveryBanner";
import {
  extractUserQuoteBlocks,
  insertDateDividers,
  isBotSummaryMessage,
  parseBotMessageContent,
  stripHarnessStatusFences,
  type UnifiedToolStep as RichUnifiedToolStep,
} from "./botsRichHelpers";
import {
  extractApprovalIdsFromContent,
  type FdbUriRef,
  type FileLineLinkRef,
  formatQuotedMessage,
  MessageActionBar,
  MessageRichBody,
  type SaveCodeAsPagePayload,
  SettledApprovalGroupRow,
  type ToolTraceStep,
} from "./MessageRichBlocks";

export interface BotsStreamPaneProps {
  activeThread: BotThreadSummary | null;
  selectedBot: BotSummaryWithHarness | null;
  bots: BotSummaryWithHarness[];
  participantBots: BotSummaryWithHarness[];
  harnessStatusByBotId?: Record<string, BotHarnessStatus>;
  messages: BotThreadMessage[];
  streamingReplies: BotStreamingReply[];
  /** Optional per-bot isolated streaming drafts. Takes precedence over `streamingReplies` when provided. */
  streamingDrafts?: BotStreamingDraft[];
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
  draftValue?: string;
  attachments?: ComposerAttachment[];
  workspaceRefsProvider?: (query: string) => Promise<WorkspaceRefItem[]> | WorkspaceRefItem[];
  isMessageLive?: (id: string) => boolean;
  onMessageSettled?: (id: string) => void;
  sseStatus?: "connected" | "reconnecting" | "offline";
  sseAttempt?: number;
  streamError?: BotsStreamErrorState | null;
  partialInterrupted?: boolean;
  partialContent?: string | null;
  rosterCollapsed?: boolean;
  highlightMessageId?: string | null;
  highlightApprovalId?: string | null;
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
  onClearQueued?: () => void;
  onQueueReorder?: (from: number, to: number) => void;
  onQueueEdit?: (id: string, text: string) => void;
  onQueuePromote?: (id: string) => void;
  onQueueClearAll?: () => void;
  onToggleQueuePaused?: () => void;
  onDraftChange?: (val: string) => void;
  onAttachmentsChange?: (next: ComposerAttachment[]) => void;
  onResendMessage?: (msg: BotThreadMessage) => void;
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
  onOpenFdbUri?: (ref: FdbUriRef) => void;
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
  step: {
    approvalId?: string | null;
    toolName?: string;
    name?: string;
    summary?: string;
    status?: string;
  },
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
  const avatarIcon = () => resolveBotAvatarIcon(props.bot?.avatar_emoji);
  const initial = () => {
    const name = props.bot?.name?.trim() || props.fallbackName?.trim() || "AI";
    return name.slice(0, 1).toUpperCase();
  };

  return (
    <View class="w-5 h-5 rounded-full bg-tint-strong border border-border items-center justify-center shrink-0">
      <If
        when={Boolean(avatarIcon())}
        else={
          <Text class="text-xs font-semibold text-foreground">{initial()}</Text>
        }
      >
        <ToneIcon name={avatarIcon()!} size={12} class="tint-foreground" />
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
  const motion = createMessageEnterMotion(true);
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

function BotInlineApprovalCard(props: {
  approval: ApprovalItem;
  isLive?: boolean;
  highlighted?: boolean;
  onDecide: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => void | Promise<void>;
  testID?: string;
}): JSX.Element {
  const submitting = signal(false);
  const denyNoteOpen = signal(false);
  const denyNote = signal("");
  const decisionError = signal<string | null>(null);
  const motion = createMessageEnterMotion(Boolean(props.isLive));

  const isDecided = () =>
    props.approval.status === "approved" || props.approval.status === "rejected";

  const submit = async (decision: "approved" | "rejected", note?: string) => {
    if (isDecided() || submitting()) return;
    submitting.set(true);
    decisionError.set(null);
    try {
      const cleanNote = note?.trim() ? note.trim() : undefined;
      await Promise.resolve(props.onDecide(props.approval, decision, cleanNote));
      denyNoteOpen.set(false);
      denyNote.set("");
    } catch (err) {
      decisionError.set(
        err instanceof Error ? err.message : "提交审批决定失败，请稍后重试",
      );
    } finally {
      submitting.set(false);
    }
  };

  effect(() => {
    if (isDecided() || submitting()) return undefined;
    const unbind = keymap.bind(
      {
        "1": () => void submit("approved"),
        "3": () => void submit("rejected", denyNoteOpen() ? denyNote() : undefined),
      },
      { when: "notEditing" },
    );
    return () => {
      unbind();
    };
  });

  const presentation = () =>
    formatApprovalPresentation({
      title: props.approval.title,
      toolName: props.approval.tool_name,
      payloadPreview: props.approval.payload_preview,
    });

  const isLocalNodeDispatch = () => {
    const tool = String(props.approval.tool_name ?? "").toLowerCase();
    const actionKind = String(
      (props.approval as { action_kind?: string }).action_kind ?? "",
    ).toLowerCase();
    return tool.includes("node_run_task") || actionKind.includes("node_run_task");
  };
  return (
    <If
      when={isDecided()}
      else={
        <View
          testID={props.testID ?? `inline-approval-${props.approval.id}`}
          style={{ ...G2, ...motion.style }}
          class={`w-full rounded-lg bg-panel border p-3.5 gap-2.5 ${
            props.highlighted ? "border-ring" : "border-outline"
          }`}
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <View
                class={`w-2 h-2 rounded-full shrink-0 ${
                  props.approval.risk_level === "high" ? "bg-destructive" : "bg-warning"
                }`}
              />
              <Text class="text-sm font-medium text-foreground truncate">
                {presentation().title}
              </Text>
              <If when={Boolean(presentation().toolCode)}>
                <Text class="text-xs font-mono text-ink-tertiary shrink-0">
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
              <ToneBadge
                label="待审批"
                tone={props.approval.risk_level === "high" ? "danger" : "warning"}
              />
            </View>
          </View>

          <If when={Boolean(presentation().payloadPreview)}>
            <View style={G2} class="rounded-md bg-code-bg px-3 py-2">
              <Text class="text-xs font-mono text-foreground">
                {presentation().payloadPreview}
              </Text>
            </View>
          </If>

          <If when={Boolean(decisionError())}>
            <View
              testID={`approval-error-${props.approval.id}`}
              style={G2}
              class="rounded-md bg-destructive/12 border border-destructive/30 px-2.5 py-1.5 flex-row items-center gap-1.5"
            >
              <View class="w-1.5 h-1.5 rounded-full bg-destructive shrink-0" />
              <Text class="text-xs text-destructive flex-1">
                {decisionError() ?? ""}
              </Text>
            </View>
          </If>

          <If when={denyNoteOpen()}>
            <ToneInput
              value={denyNote()}
              autoFocus={true}
              placeholder={t("agent.perm.denyReasonPlaceholder")}
              accessibilityLabel={t("agent.perm.denyWithReason")}
              testID={`hitl-deny-note-${props.approval.id}`}
              onChange={(val) => denyNote.set(val)}
              onSubmit={() => void submit("rejected", denyNote())}
            />
          </If>

          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {t("agent.perm.shortcutHints")}
            </Text>
            <View class="flex-row items-center justify-end gap-2 flex-wrap ml-auto">
              <If
                when={!denyNoteOpen()}
                else={
                  <ToneButton
                    variant="danger"
                    size="sm"
                    label={t("agent.perm.denyWithReason")}
                    disabled={submitting()}
                    class="shrink-0"
                    testID={`approval-reject-${props.approval.id}`}
                    onPress={() => void submit("rejected", denyNote())}
                  />
                }
              >
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label="驳回"
                  disabled={submitting()}
                  class="min-w-[60px] shrink-0"
                  testID={`approval-reject-${props.approval.id}`}
                  onPress={() => void submit("rejected")}
                />
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={t("agent.perm.denyWithReason")}
                  disabled={submitting()}
                  class="shrink-0"
                  testID={`hitl-deny-reason-toggle-${props.approval.id}`}
                  onPress={() => denyNoteOpen.set(true)}
                />
              </If>
              <ToneButton
                variant="primary"
                size="sm"
                label="批准"
                busy={submitting()}
                class="min-w-[60px] shrink-0"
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
        class={`w-full rounded-md bg-tint-field border px-3 py-1.5 flex-row items-center justify-between gap-2 ${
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
          {props.approval.status === "approved" ? "已批准" : "已拒绝"}
        </Text>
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
  motionGate: SeenMotionGate;
  isAtBottom: boolean;
  approvalsById: Map<string, ApprovalItem>;
  isLive: boolean;
  isLatestBotReply: boolean;
  highlighted?: boolean;
  highlightApprovalId?: string | null;
  sending: boolean;
  onSettled?: () => void;
  onQuote: (ref: QuotedMessageRef) => void;
  onResend?: (msg: BotThreadMessage) => void;
  onEditResend?: () => void;
  onRegenerate?: () => void;
  onSaveCodeAsPage?: (payload: SaveCodeAsPagePayload) => void;
  onOpenFileLink?: (link: FileLineLinkRef) => void;
  onOpenFdbUri?: (ref: FdbUriRef) => void;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => Promise<void>;
}): JSX.Element {
  if (props.isLive && props.onSettled) {
    queueMicrotask(() => props.onSettled?.());
  }
  const isUser = () => props.message.sender_type === "user";
  const isSystem = () => props.message.sender_type === "system";
  const isSummary = () => isBotSummaryMessage(props.message);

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

  const renderPayload = () => {
    if (isUser()) return props.message.content;
    const p = parsed();
    return p ? p.cleanText : props.message.content;
  };

  const copyPayload = () => {
    const raw = renderPayload();
    return isUser() ? raw : stripHarnessStatusFences(raw);
  };

  const systemHasRichBlocks = () =>
    isSystem() &&
    (/```/.test(props.message.content) || props.message.content.includes("\n"));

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
              <Text class="text-xs font-mono text-ink-tertiary">
                {props.senderBot?.model ?? ""}
              </Text>
            </If>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {formatShortTime(props.message.created_at)}
            </Text>
          </View>

          {/* Message Bubble Container */}
          <View
            style={G2}
            class={`gap-2 ${
              isUser()
                ? `max-w-[85%] rounded-2xl px-3.5 py-2.5 bg-chat-user ${
                    props.highlighted ? "border border-ring" : ""
                  }`
                : isSummary()
                  ? `max-w-full w-full rounded-xl px-3.5 py-2.5 bg-tint-group border ${
                      props.highlighted ? "border-ring" : "border-outline"
                    }`
                  : `max-w-full w-full rounded-xl px-1 py-1.5 bg-chat-agent ${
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

                  {/* Unified ToolGroupBlock (ZC-05 / ZC-26) */}
                  <If when={unifiedSteps().length > 0}>
                    <ToolGroupBlock
                      steps={unifiedSteps()}
                      approvalsById={props.approvalsById}
                      isLive={props.isLive}
                      onDecideApproval={props.onDecideApproval}
                      testIDPrefix={`bots-msg-${props.message.id}-trace-0`}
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

                  {/* Clean body via MessageRichBody (upgraded CodeBlockCard + HarnessStatusBanner + DiffPatchCollapsible + file:line + fdb://) */}
                  <If when={Boolean(renderPayload().trim())}>
                    <MessageRichBody
                      content={renderPayload()}
                      isUser={false}
                      onSaveAsPage={props.onSaveCodeAsPage}
                      onOpenFileLink={props.onOpenFileLink}
                      onOpenFdbUri={props.onOpenFdbUri}
                      testIDPrefix={`bots-msg-${props.message.id}`}
                    />
                  </If>
                </View>
              }
            >
              <View class="gap-1.5">
                <If when={userQuoteData().quotes.length > 0}>
                  <View
                    testID={`bots-msg-${props.message.id}-quote-block`}
                    style={G2}
                    class="rounded-md bg-tint-field border border-border px-2.5 py-1.5 flex-row gap-2"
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
                      isLive={props.isLive}
                      highlighted={props.highlightApprovalId === approval().id}
                      onDecide={props.onDecideApproval}
                    />
                  )}
                </Each>
              </View>
            </If>
          </View>

          {/* Message Action Bar: Clean Copy + Quote + Edit/Regenerate + Resend */}
          <View
            class={`flex-row items-center gap-1 ${
              isUser() ? "justify-end" : "justify-start"
            }`}
          >
            <MessageActionBar
              content={copyPayload()}
              timestamp={formatShortTime(props.message.created_at)}
              align={isUser() ? "end" : "start"}
              hoverReveal={false}
              testIDPrefix={`bots-msg-${props.message.id}`}
              onQuote={() =>
                props.onQuote({
                  id: props.message.id,
                  threadId: props.message.thread_id,
                  senderLabel: props.senderLabel,
                  content: copyPayload(),
                })
              }
              onEditResend={isUser() ? props.onEditResend : undefined}
              onRegenerate={
                !isUser() && props.isLatestBotReply ? props.onRegenerate : undefined
              }
            />
            <If
              when={
                Boolean(props.onResend) &&
                (isUser() || !props.isLatestBotReply || !props.onRegenerate)
              }
            >
              <Button
                testID={`bots-msg-${props.message.id}-resend`}
                disabled={props.sending}
                style={resolveMotionStyle(AGENT_MOTION.press)}
                onPress={() => props.onResend?.(props.message)}
                class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] items-center justify-center"
              >
                <Text class="text-xs text-ink-tertiary">
                  {isUser() ? "重发" : "重新生成"}
                </Text>
              </Button>
            </If>
          </View>
        </View>
      }
    >
      <If
        when={systemHasRichBlocks()}
        else={
          <View testID={`bots-msg-${props.message.id}`} class="w-full items-center py-2">
            <View class="flex-row items-center gap-2 w-full">
              <View class="flex-1 h-[1px] bg-border" />
              <View class="rounded-full bg-tint-field px-3 py-1 shrink-0">
                <Text class="text-xs text-ink-secondary">{props.message.content}</Text>
              </View>
              <View class="flex-1 h-[1px] bg-border" />
            </View>
          </View>
        }
      >
        <View
          testID={`bots-msg-${props.message.id}`}
          style={G2}
          class="w-full my-1.5 rounded-xl border border-border bg-tint-group px-3.5 py-2.5 gap-1.5"
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5">
              <ToneIcon name="info" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs font-medium text-ink-secondary">系统执行回报</Text>
            </View>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {formatShortTime(props.message.created_at)}
            </Text>
          </View>
          <MessageRichBody
            content={props.message.content}
            isUser={false}
            onSaveAsPage={props.onSaveCodeAsPage}
            onOpenFileLink={props.onOpenFileLink}
            onOpenFdbUri={props.onOpenFdbUri}
            testIDPrefix={`bots-msg-${props.message.id}`}
          />
        </View>
      </If>
    </If>
  );
}

function BotStreamingRow(props: {
  draft: BotStreamingDraft;
  bot?: BotSummary | null;
  approvalsById: Map<string, ApprovalItem>;
  isLive: boolean;
  onSaveCodeAsPage?: (payload: SaveCodeAsPagePayload) => void;
  onOpenFileLink?: (link: FileLineLinkRef) => void;
  onOpenFdbUri?: (ref: FdbUriRef) => void;
  onDecideApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => Promise<void>;
}): JSX.Element {
  const motion = createMessageEnterMotion(props.isLive);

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
          label={props.draft.done ? "已暂停" : bt("msg.streaming")}
          tone={props.draft.done ? "neutral" : "warning"}
        />
      </View>
      <View
        style={G2}
        class="max-w-full w-full rounded-xl px-1 py-1.5 bg-chat-agent gap-2"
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
              isLive={props.isLive}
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
          onOpenFileLink={props.onOpenFileLink}
          onOpenFdbUri={props.onOpenFdbUri}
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
  const streamExit = signal<StreamingExitState>({ visible: false, exiting: false });
  const editingMessage = signal<{ id: string; text: string } | null>(null);
  const fileDragActive = signal(false);
  const isUserScrolling = signal(false);
  const activeHighlightMsgId = signal<string | null>(null);
  const activeHighlightApprovalId = signal<string | null>(null);
  const motionGate = createSeenMotionGate();
  let lastThreadId: string | null = null;
  let exitTimer: ReturnType<typeof setTimeout> | null = null;

  const dragCounter = createFileDragCounter();
  const scrollCache = createThreadScrollCache(20);
  let listRef: ListRef | null = null;
  let prevThreadId: string | null = props.activeThread?.id ?? null;
  let prevMessageCount = props.messages.length;
  let scrollSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let msgHighlightTimer: ReturnType<typeof setTimeout> | null = null;
  let approvalHighlightTimer: ReturnType<typeof setTimeout> | null = null;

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

  // Sync away-from-bottom state to parent's adaptive delta coalescer
  effect(() => {
    const away = scrolledUp();
    props.onAwayFromBottomChange?.(away);
    if (!away && unreadCount() !== 0) {
      queueMicrotask(() => unreadCount.set(0));
    }
  });

  // Capture & restore per-thread scroll position via native `measureScrollPosition` (ZC-17) + unread tracking
  effect(() => {
    const tid = props.activeThread?.id ?? null;
    const msgCount = props.messages.length;

    if (tid !== prevThreadId) {
      const oldTid = prevThreadId;
      prevThreadId = tid;
      prevMessageCount = msgCount;

      if (oldTid && listRef && typeof listRef.measureScrollPosition === "function") {
        const wasAtBottom = scrolledUpThreadId() !== oldTid;
        void listRef
          .measureScrollPosition()
          .then((pos) => {
            if (pos) {
              scrollCache.set(oldTid, {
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
        unreadCount.set(0);
        if (tid) {
          const saved = scrollCache.get(tid);
          if (saved && !saved.atBottom) {
            scrolledUpThreadId.set(tid);
            listRef?.scrollToIndex({ index: saved.index, animated: false });
          } else {
            scrolledUpThreadId.set(null);
            listRef?.scrollToOffset({ offset: 0, animated: false });
          }
        } else {
          scrolledUpThreadId.set(null);
        }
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
    if (scrollSettleTimer !== null) clearTimeout(scrollSettleTimer);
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

  const latestBotMessageId = computed<string | null>(() => {
    for (let i = props.messages.length - 1; i >= 0; i -= 1) {
      if (props.messages[i].sender_type === "bot") return props.messages[i].id;
    }
    return null;
  });

  const resolveSenderBot = (msg: BotThreadMessage): BotSummaryWithHarness | null =>
    msg.sender_bot_id ? botsById().get(msg.sender_bot_id) ?? null : null;

  const resolveLinkedApprovals = (msg: BotThreadMessage): ApprovalItem[] => {
    const parsedSteps =
      msg.sender_type === "user" ? [] : parseBotMessageContent(msg.content).toolSteps;
    const linkedIdSet = new Set<string>(extractApprovalIdsFromContent(msg.content));
    for (const step of parsedSteps) {
      if (step.approvalId) linkedIdSet.add(step.approvalId);
    }
    return Array.from(linkedIdSet)
      .map((id) => effectiveApprovalsById().get(id))
      .filter((a): a is ApprovalItem => Boolean(a));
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

  const handleSend = async (rawText: string, meta?: ComposerSendPayloadMeta) => {
    const quote = activeQuote();
    const payload = quote
      ? `${formatQuotedMessage(quote.senderLabel, quote.content)}${rawText}`
      : rawText;
    quotedMessage.set(null);
    scrolledUpThreadId.set(null);
    unreadCount.set(0);
    props.onDraftChange?.("");
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.onSendMessage(payload, meta);
  };

  const handleEnqueue = (text: string) => {
    props.onDraftChange?.("");
    props.onEnqueueMessage?.(text);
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
          <Text
            testID="bots-active-title"
            class="text-base font-semibold text-foreground truncate"
          >
            {props.activeThread?.title ??
              (props.selectedBot ? props.selectedBot.name : "AI 同事协作工作台")}
          </Text>
          <If when={streamExit().visible}>
            <View class={streamExit().exiting ? "opacity-40" : ""}>
              <ToneBadge label={bt("msg.streaming")} tone="warning" />
            </View>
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
              <ToneIcon name="shield" size={12} class="tint-ink-tertiary" />
              <Text class="text-xs text-ink-tertiary">L1 HITL</Text>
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

      {/* ZC-29: SSE Reconnect Micro-Banner */}
      <BotsSseReconnectBanner
        status={props.sseStatus ?? "connected"}
        attempt={props.sseAttempt ?? 0}
        hasPartialContent={
          resolvedStreamingDrafts().some((d) => d.content.trim().length > 0) ||
          Boolean(props.partialContent?.trim())
        }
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
                  actionLabel="+ 新建同事"
                  onAction={props.onCreateBot}
                />
              }
            >
              <If
                when={invertedRows().length > 0}
                else={
                  <View class="flex-1 w-full max-w-[780px] items-center justify-center px-5 gap-3">
                    <Text class="text-base font-medium text-foreground">
                      {props.messagesLoading
                        ? "加载消息中…"
                        : isDirectChat() && props.participantBots[0]
                          ? `与 ${props.participantBots[0].name} 开始对话`
                          : "开始协作"}
                    </Text>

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
                              class="w-full rounded-lg bg-tint-field hover:bg-tint-strong border border-border px-3.5 py-2 flex-row items-center justify-between gap-2 active:scale-[0.99]"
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
                      const isAway = ev.offset.y > 12;
                      const nextId = isAway ? (props.activeThread?.id ?? null) : null;
                      if (nextId !== scrolledUpThreadId()) {
                        scrolledUpThreadId.set(nextId);
                      }
                      if (!isAway && unreadCount() > 0) {
                        unreadCount.set(0);
                      }
                      if (!isUserScrolling()) isUserScrolling.set(true);
                      if (scrollSettleTimer !== null) clearTimeout(scrollSettleTimer);
                      scrollSettleTimer = setTimeout(() => {
                        isUserScrolling.set(false);
                        scrollSettleTimer = null;
                      }, 140);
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
                                else={
                                  <BotMessageRow
                                    message={
                                      (row() as { kind: "message"; message: BotThreadMessage })
                                        .message
                                    }
                                    senderLabel={resolveSenderLabel(
                                      (row() as { kind: "message"; message: BotThreadMessage })
                                        .message,
                                    )}
                                    senderHarnessBadge={resolveSenderHarnessBadge(
                                      (row() as { kind: "message"; message: BotThreadMessage })
                                        .message,
                                    )}
                                    senderBot={resolveSenderBot(
                                      (row() as { kind: "message"; message: BotThreadMessage })
                                        .message,
                                    )}
                                    linkedApprovals={resolveLinkedApprovals(
                                      (row() as { kind: "message"; message: BotThreadMessage })
                                        .message,
                                    )}
                                    motionGate={motionGate}
                                    isAtBottom={!scrolledUp()}
                                    approvalsById={effectiveApprovalsById()}
                                    isLive={
                                      !isUserScrolling() &&
                                      Boolean(
                                        props.isMessageLive?.(
                                          (row() as { kind: "message"; message: BotThreadMessage })
                                            .message.id,
                                        ),
                                      )
                                    }
                                    isLatestBotReply={
                                      latestBotMessageId() ===
                                      (row() as { kind: "message"; message: BotThreadMessage })
                                        .message.id
                                    }
                                    highlighted={
                                      activeHighlightMsgId() ===
                                      (row() as { kind: "message"; message: BotThreadMessage })
                                        .message.id
                                    }
                                    highlightApprovalId={activeHighlightApprovalId()}
                                    sending={props.sending}
                                    onSettled={() =>
                                      props.onMessageSettled?.(
                                        (row() as { kind: "message"; message: BotThreadMessage })
                                          .message.id,
                                      )
                                    }
                                    onQuote={(ref) => quotedMessage.set(ref)}
                                    onResend={props.onResendMessage}
                                    onEditResend={
                                      props.onEditResendMessage
                                        ? () => {
                                            const m = (
                                              row() as {
                                                kind: "message";
                                                message: BotThreadMessage;
                                              }
                                            ).message;
                                            editingMessage.set({
                                              id: m.id,
                                              text: m.content,
                                            });
                                          }
                                        : undefined
                                    }
                                    onRegenerate={
                                      props.onRegenerateLastReply
                                        ? () => void props.onRegenerateLastReply?.()
                                        : undefined
                                    }
                                    onSaveCodeAsPage={props.onSaveCodeAsPage}
                                    onOpenFileLink={props.onOpenFileLink}
                                    onOpenFdbUri={props.onOpenFdbUri}
                                    onDecideApproval={props.onDecideApproval}
                                  />
                                }
                              >
                                <BotStreamingRow
                                  draft={
                                    (row() as { kind: "stream"; draft: BotStreamingDraft }).draft
                                  }
                                  bot={
                                    botsById().get(
                                      (row() as { kind: "stream"; draft: BotStreamingDraft })
                                        .draft.bot_id,
                                    ) ?? null
                                  }
                                  approvalsById={effectiveApprovalsById()}
                                  isLive={!isUserScrolling()}
                                  onSaveCodeAsPage={props.onSaveCodeAsPage}
                                  onOpenFileLink={props.onOpenFileLink}
                                  onOpenFdbUri={props.onOpenFdbUri}
                                  onDecideApproval={props.onDecideApproval}
                                />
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
                  <ToneScrollFade
                    showTop={true}
                    showBottom={scrolledUp()}
                    surface="background"
                  />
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

        {/* Shared Floating Scroll-to-Bottom Pill with Unread Count (ZC-02) */}
        <ScrollToBottomPill
          visible={scrolledUp()}
          streaming={hasLiveStreaming()}
          unreadCount={unreadCount()}
          testID="bots-scroll-bottom"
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
              isLive={!isUserScrolling()}
              onDecideApproval={props.onDecideApproval}
              testIDPrefix="bots-live-tool-steps"
            />
          </View>
        </View>
      </If>

      {/* Thread-level Pending & Collapsed Settled HITL Approvals (deduplicated against history + live streams) */}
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
                <BotInlineApprovalCard
                  approval={approval()}
                  isLive={!isUserScrolling()}
                  highlighted={activeHighlightApprovalId() === approval().id}
                  onDecide={props.onDecideApproval}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* ZC-29: Preserved Partial Content Preview & Interrupted Continuation Strip */}
      <If when={Boolean(props.partialInterrupted && props.partialContent?.trim())}>
        <View class="w-full max-w-[780px] self-center px-5 pb-1.5">
          <View
            testID="bots-partial-content-preview"
            style={G2}
            class="rounded-lg bg-tint-group border border-border px-3 py-2 gap-1"
          >
            <Text class="text-xs font-medium text-ink-secondary">已保留中断前的部分回复</Text>
            <Text class="text-sm text-foreground leading-relaxed">
              {props.partialContent ?? ""}
            </Text>
          </View>
        </View>
      </If>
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
              class="px-2 py-0.5 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97]"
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
        draftKey={props.draftKey ?? props.activeThread?.id ?? "bots-default"}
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
        hasOpenOverlay={props.drawerMode !== null}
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
          props.onAttachmentsChange?.(
            (props.attachments ?? []).filter((a) => a.id !== id),
          )
        }
        onRemoveQueued={(id) => props.onRemoveQueuedMessage?.(id)}
        onQueueRemove={(id) => props.onRemoveQueuedMessage?.(id)}
        onQueueReorder={props.onQueueReorder}
        onQueueEdit={props.onQueueEdit}
        onQueuePromote={props.onQueuePromote}
        onQueueClearAll={props.onQueueClearAll ?? props.onClearQueued}
        onToggleQueuePaused={props.onToggleQueuePaused}
        onSend={handleSend}
        onEnqueue={handleEnqueue}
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
