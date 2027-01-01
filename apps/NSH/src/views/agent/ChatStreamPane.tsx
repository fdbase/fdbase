/**
 * ChatStreamPane — ZCode-grade centered chat canvas (`core.chat`) with M6 inline memory loop:
 * - Single ultra-clean 52px header (Title + 360ms collapse-exit running badge + Export Markdown & Inspector toggles)
 * - Centered reading column (`max-w-[780px]`): `ChatEmptyHero` quick-start prompts when empty,
 *   inverted `<List>` with `seen` asymmetric entrance motion gating (peer 220ms / self 360ms),
 *   `CompactionDivider`, `ReasoningBlock`, `MemoryInlineBookkeepingPill`, `ToolGroupBlock`,
 *   `MessageRichBody` (`fdb://` workspace preview chips), `MemoryInlineAttribution`,
 *   `MemoryInlineDreamApprovalCard`, inline `MessageEditCard` (edit & resend),
 *   and `MessageActionBar` (copy / quote / save-as-memory / edit / regenerate)
 * - Two-state inline HITL approval cards (320px scroll cap, •••• redaction, 64 KiB cap,
 *   Agent's note bottom isolation, per-button spinner + 0.4 sibling dim, settled folding)
 * - Restrained `StreamStatusStrip` with 1s elapsed timer (strict cleanup, zero `effect` signal writes)
 * - Unified single-box `ZCodeComposer` (standalone steerText merged into queue bar, grouped `@mention`,
 *   `/` Slash commands, attachments strip, per-conversation `draftKey`, empty-input `↑` edit)
 */
import {
  cleanup,
  computed,
  createMotion,
  effect,
  type JSX,
  linkedSignal,
  List,
  type ListRef,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { MemoryInlineAttribution } from "../../components/chat/MemoryInlineAttribution";
import { MemoryInlineBookkeepingPill } from "../../components/chat/MemoryInlineBookkeepingPill";
import { MemoryInlineDistillModal } from "../../components/chat/MemoryInlineDistillModal";
import { MemoryInlineDreamApprovalCard } from "../../components/chat/MemoryInlineDreamApprovalCard";
import {
  type DistillMemorySuggestion,
  extractDreamBatchFromApproval,
  splitBookkeepingToolCalls,
  suggestMemoryFromMessage,
} from "../../components/chat/memoryInlineHelpers";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import { activeRouteParams, activeSpaceId, pushToast } from "../../lib/store";
import type { ApprovalItem, ChatMessage } from "../../lib/types";
import { ToneBadge, ToneButton, ToneIcon, ToneTooltip } from "../../ui";
import {
  type FdbUriRef,
  formatQuotedMessage,
  MessageActionBar,
  MessageRichBody,
  SettledApprovalGroupRow,
} from "../bots/MessageRichBlocks";
import {
  type AgentWorkbenchStore,
  type CompactionRecord,
  isCompactionMessage,
  type PendingPermissionRequest,
  type PermissionDecision,
} from "./agentState";
import { ChatEmptyHero, type QuickPromptItem } from "./ChatEmptyHero";
import {
  extractFdbResourceRefs,
  getChatSlashCommands,
} from "./chatWorkspaceRefs";
import { CompactionDivider } from "./CompactionDivider";
import { MessageEditCard } from "./MessageEditCard";
import {
  AGENT_MOTION,
  animateAgentLayout,
  createFloatingPillMotion,
  G2,
} from "./motionPresets";
import { ReasoningBlock } from "./ReasoningBlock";
import type { ComposerSlashCommand } from "./SlashCommandPopover";
import { StreamStatusStrip } from "./StreamStatusStrip";
import { ToolGroupBlock } from "./ToolGroupBlock";
import {
  type ComposerMentionOption,
  type ComposerQuoteRef,
  ZCodeComposer,
} from "./ZCodeComposer";
import {
  chatToolCallsToUnifiedSteps,
  collapseAdjacentSettledApprovals,
  createSeenMotionGate,
  formatApprovalPayloadWithRedaction,
  formatApprovalPresentation,
  formatSettledOutcomeLabel,
  mapApprovalStatusToOutcome,
  reduceStreamingExitState,
  type SeenMotionGate,
  type SettledApprovalSummaryItem,
  STREAM_COLLAPSE_EXIT_MS,
  type StreamingExitState,
} from "./zcodeChatModel";

export interface ChatStreamPaneProps {
  store: AgentWorkbenchStore;
  onRequestSearchFocus?: () => void;
}

function createGatedRowMotion(
  gate: SeenMotionGate,
  id: string,
  isUser: boolean,
  isAtBottom: boolean,
) {
  const decision = gate.resolve({ id, isUser, isAtBottom });
  if (!decision.animate) return {};
  return createMotion({
    enter: {
      keyframes: {
        opacity: [0, 1],
        translateY: decision.translateY,
        scale: decision.scale,
      },
      duration: decision.durationMs,
      easing: decision.easing,
    },
  }).style;
}

function PermissionApprovalCard(props: {
  item: PendingPermissionRequest;
  onDecide: (requestId: string, decision: PermissionDecision) => void;
}): JSX.Element {
  const activeDecision = signal<PermissionDecision | null>(null);
  const isPending = () => props.item.status === "pending";
  const isSubmitting = () => props.item.status === "submitting";

  const presentation = () =>
    formatApprovalPresentation({
      title: props.item.title,
      toolName: props.item.toolName,
      payloadPreview: props.item.payloadPreview,
    });

  const redactedPayload = () =>
    formatApprovalPayloadWithRedaction(props.item.payloadPreview);

  const handlePress = (decision: PermissionDecision) => {
    if (isSubmitting()) return;
    activeDecision.set(decision);
    props.onDecide(props.item.requestId, decision);
  };

  if (!isPending() && !isSubmitting()) {
    const outcome = mapApprovalStatusToOutcome(props.item.status);
    const statusLabel = formatSettledOutcomeLabel(outcome);
    return (
      <View
        testID={`hitl-card-${props.item.requestId}`}
        class="w-full py-1 px-1 flex-row items-center gap-2"
      >
        <Text class="text-xs text-ink-secondary truncate flex-1">{presentation().title}</Text>
        <If when={Boolean(presentation().toolCode)}>
          <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
            {presentation().toolCode ?? ""}
          </Text>
        </If>
        <If when={Boolean(statusLabel)}>
          <Text
            class={`text-[11px] shrink-0 ${
              outcome === "failed"
                ? "text-destructive"
                : outcome === "denied"
                  ? "text-foreground"
                  : "text-ink-tertiary"
            }`}
          >
            {statusLabel ?? ""}
          </Text>
        </If>
      </View>
    );
  }

  return (
    <View
      testID={`hitl-card-${props.item.requestId}`}
      style={G2}
      class="rounded-[14px] bg-panel border border-outline p-3.5 gap-2.5"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <View class="w-2 h-2 rounded-full bg-warning shrink-0" />
          <Text class="text-sm font-medium text-foreground truncate">{presentation().title}</Text>
          <If when={Boolean(presentation().toolCode)}>
            <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
              {presentation().toolCode ?? ""}
            </Text>
          </If>
        </View>
        <ToneBadge label={t("agent.approval.pending")} tone="warning" />
      </View>

      <If when={Boolean(redactedPayload())}>
        <View style={G2} class="rounded-[8px] bg-code-bg overflow-hidden">
          <Scroll class="max-h-[320px]" contentClass="px-3 py-2">
            <Text class="text-xs font-mono text-foreground">{redactedPayload()?.text ?? ""}</Text>
          </Scroll>
          <If when={(redactedPayload()?.text.length ?? 0) > 320 || Boolean(redactedPayload()?.truncated)}>
            <View class="px-3 py-1 bg-code-bg items-center">
              <Text class="text-[11px] text-ink-tertiary">滚动查看全部</Text>
            </View>
          </If>
        </View>
      </If>

      <If when={Boolean(props.item.error)}>
        <Text class="text-xs text-destructive">{props.item.error}</Text>
      </If>

      <If when={Boolean(presentation().payloadPreview) && presentation().payloadPreview !== props.item.payloadPreview}>
        <View class="pt-2 border-t border-border gap-0.5">
          <Text class="text-[11px] text-ink-tertiary">Agent&apos;s note</Text>
          <Text class="text-xs text-ink-secondary">{presentation().payloadPreview}</Text>
        </View>
      </If>

      <View class="flex-row items-center justify-end gap-2">
        <ToneButton
          variant="ghost"
          size="sm"
          label={t("agent.perm.deny")}
          busy={isSubmitting() && activeDecision() === "deny"}
          disabled={isSubmitting()}
          class={`min-w-[60px] ${isSubmitting() && activeDecision() !== "deny" ? "opacity-40" : ""}`}
          testID={`hitl-deny-${props.item.requestId}`}
          onPress={() => handlePress("deny")}
        />
        <ToneButton
          variant="secondary"
          size="sm"
          label={t("agent.perm.allowWorkspace")}
          busy={isSubmitting() && activeDecision() === "allow_workspace"}
          disabled={isSubmitting()}
          class={`min-w-[84px] ${isSubmitting() && activeDecision() !== "allow_workspace" ? "opacity-40" : ""}`}
          testID={`hitl-workspace-${props.item.requestId}`}
          onPress={() => handlePress("allow_workspace")}
        />
        <ToneButton
          variant="primary"
          size="sm"
          label={t("agent.perm.allowOnce")}
          busy={isSubmitting() && activeDecision() === "approve_once"}
          disabled={isSubmitting()}
          class={`min-w-[84px] ${isSubmitting() && activeDecision() !== "approve_once" ? "opacity-40" : ""}`}
          testID={`hitl-once-${props.item.requestId}`}
          onPress={() => handlePress("approve_once")}
        />
      </View>
    </View>
  );
}

function ServerApprovalInlineCard(props: {
  approval: ApprovalItem;
  onDecide: (approval: ApprovalItem, decision: "approved" | "rejected") => void;
  onDecideDreamBatch: (
    approvalId: string,
    decision: "approved" | "rejected",
    selectedProposalIds: string[],
  ) => void | Promise<void>;
}): JSX.Element {
  const dreamBatch = () => extractDreamBatchFromApproval(props.approval);
  const submittingDecision = signal<"approved" | "rejected" | null>(null);

  const submit = async (decision: "approved" | "rejected") => {
    if (submittingDecision() !== null) return;
    submittingDecision.set(decision);
    try {
      await Promise.resolve(props.onDecide(props.approval, decision));
    } finally {
      submittingDecision.set(null);
    }
  };

  const presentation = () =>
    formatApprovalPresentation({
      title: props.approval.title,
      toolName: props.approval.tool_name,
      payloadPreview: props.approval.payload_preview,
    });

  const redactedPayload = () =>
    formatApprovalPayloadWithRedaction(presentation().payloadPreview);

  if (props.approval.status !== "pending") {
    const outcome = mapApprovalStatusToOutcome(props.approval.status);
    const statusLabel = formatSettledOutcomeLabel(outcome);
    return (
      <View
        testID={`server-approval-${props.approval.id}`}
        class="w-full py-1 px-1 flex-row items-center gap-2"
      >
        <Text class="text-xs text-ink-secondary truncate flex-1">{presentation().title}</Text>
        <If when={Boolean(presentation().toolCode)}>
          <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
            {presentation().toolCode ?? ""}
          </Text>
        </If>
        <If when={Boolean(statusLabel)}>
          <Text
            class={`text-[11px] shrink-0 ${
              outcome === "failed"
                ? "text-destructive"
                : outcome === "denied"
                  ? "text-foreground"
                  : "text-ink-tertiary"
            }`}
          >
            {statusLabel ?? ""}
          </Text>
        </If>
      </View>
    );
  }

  const isSubmitting = () => submittingDecision() !== null;

  return (
    <If
      when={Boolean(dreamBatch())}
      else={
        <View
          testID={`server-approval-${props.approval.id}`}
          style={G2}
          class="rounded-[14px] bg-panel border border-outline p-3 gap-2"
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <View class="w-2 h-2 rounded-full shrink-0 bg-warning" />
              <Text class="text-sm font-medium text-foreground truncate">{presentation().title}</Text>
              <If when={Boolean(presentation().toolCode)}>
                <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
                  {presentation().toolCode ?? ""}
                </Text>
              </If>
            </View>
            <ToneBadge label={t("agent.approval.pending")} tone="warning" />
          </View>

          <If when={Boolean(redactedPayload())}>
            <View style={G2} class="rounded-[8px] bg-code-bg overflow-hidden">
              <Scroll class="max-h-[320px]" contentClass="px-3 py-2">
                <Text class="text-xs font-mono text-foreground">{redactedPayload()?.text ?? ""}</Text>
              </Scroll>
              <If when={(redactedPayload()?.text.length ?? 0) > 320 || Boolean(redactedPayload()?.truncated)}>
                <View class="px-3 py-1 bg-code-bg items-center">
                  <Text class="text-[11px] text-ink-tertiary">滚动查看全部</Text>
                </View>
              </If>
            </View>
          </If>

          <View class="flex-row items-center justify-end gap-2">
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("agent.perm.deny")}
              busy={submittingDecision() === "rejected"}
              disabled={isSubmitting()}
              class={`min-w-[60px] ${isSubmitting() && submittingDecision() !== "rejected" ? "opacity-40" : ""}`}
              onPress={() => void submit("rejected")}
            />
            <ToneButton
              variant="primary"
              size="sm"
              label={t("agent.approval.approve")}
              busy={submittingDecision() === "approved"}
              disabled={isSubmitting()}
              class={`min-w-[60px] ${isSubmitting() && submittingDecision() !== "approved" ? "opacity-40" : ""}`}
              onPress={() => void submit("approved")}
            />
          </View>
        </View>
      }
    >
      <MemoryInlineDreamApprovalCard
        batch={dreamBatch()!}
        onDecide={props.onDecideDreamBatch}
      />
    </If>
  );
}

function resolveCompactionMetadata(
  msg: ChatMessage,
  record: CompactionRecord | undefined,
): { compactedCount: number; summary: string; createdAt: string } {
  if (record) {
    return {
      compactedCount: record.compactedCount,
      summary: record.summary,
      createdAt: record.createdAt,
    };
  }
  const meta = msg.metadata;
  const rawCount = Number(meta?.compactedCount ?? meta?.compacted_count ?? 0);
  const compactedCount = Number.isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0;
  const summary =
    typeof meta?.summary === "string"
      ? meta.summary
      : msg.content.replace(/<!--\s*fdb:compaction[\s\S]*?-->/g, "").trim();
  const createdAt =
    typeof meta?.createdAt === "string"
      ? meta.createdAt
      : typeof meta?.created_at === "string"
        ? meta.created_at
        : msg.created_at;
  return { compactedCount, summary, createdAt };
}

function MessageRow(props: {
  message: ChatMessage;
  motionGate: SeenMotionGate;
  isAtBottom: boolean;
  compactionRecord?: CompactionRecord;
  editing: boolean;
  isLastAssistant: boolean;
  busy: boolean;
  onQuote: (quote: ComposerQuoteRef) => void;
  onDistillMemory: (msg: ChatMessage) => void;
  onOpenFdbUri: (ref: FdbUriRef) => void;
  onStartEdit: (messageId: string) => void;
  onCancelEdit: () => void;
  onConfirmEdit: (messageId: string, nextContent: string) => void | Promise<void>;
  onRegenerate: (assistantMessageId: string) => void;
  onServerApproval: (approval: ApprovalItem, decision: "approved" | "rejected") => void;
  onDreamBatchDecide: (
    approvalId: string,
    decision: "approved" | "rejected",
    selectedProposalIds: string[],
  ) => void | Promise<void>;
}): JSX.Element {
  const isUser = () => props.message.role === "user";
  const isCompaction = () => isCompactionMessage(props.message);
  const rowMotionStyle = createGatedRowMotion(
    props.motionGate,
    props.message.id,
    isUser(),
    props.isAtBottom,
  );
  const isEn = () => resolvedLocale() === "en";
  const senderLabel = () =>
    isUser()
      ? isEn()
        ? "Me"
        : "我"
      : props.message.bot_name || (isEn() ? "AI Assistant" : "AI 助手");
  const thinkingStreaming = () =>
    Boolean(props.message.streaming) && !props.message.thinking_done;
  const splitTools = () => splitBookkeepingToolCalls(props.message.tool_calls ?? []);
  const compactionMeta = () =>
    resolveCompactionMetadata(props.message, props.compactionRecord);

  return (
    <If
      when={isCompaction()}
      else={
        <View
          testID={`agent-msg-${props.message.id}`}
          style={rowMotionStyle}
          class={`w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"}`}
        >
          <If
            when={isUser() && props.editing}
            else={
              <View
                style={G2}
                class={`gap-2 ${
                  isUser()
                    ? "max-w-[85%] rounded-[16px] px-3.5 py-2.5 bg-chat-user"
                    : "max-w-full w-full px-1 py-1.5 bg-chat-agent"
                }`}
              >
                <If when={Boolean(props.message.thinking)}>
                  <ReasoningBlock
                    thinking={props.message.thinking ?? ""}
                    streaming={thinkingStreaming()}
                    elapsedMs={props.message.thinking_elapsed_ms}
                    testIDPrefix={`agent-msg-${props.message.id}`}
                  />
                </If>

                <If when={splitTools().bookkeeping.length > 0}>
                  <MemoryInlineBookkeepingPill
                    calls={splitTools().bookkeeping}
                    testIDPrefix={`agent-msg-${props.message.id}`}
                  />
                </If>

                <If when={splitTools().regular.length > 0}>
                  <ToolGroupBlock
                    steps={chatToolCallsToUnifiedSteps(splitTools().regular)}
                    testIDPrefix={`agent-msg-${props.message.id}`}
                  />
                </If>

                <MessageRichBody
                  content={props.message.content}
                  streaming={props.message.streaming}
                  isUser={isUser()}
                  onOpenFdbUri={props.onOpenFdbUri}
                  testIDPrefix={`agent-msg-${props.message.id}`}
                />

                <If
                  when={
                    !isUser() &&
                    Boolean(
                      props.message.memory_attributions &&
                        props.message.memory_attributions.length > 0,
                    )
                  }
                >
                  <MemoryInlineAttribution
                    items={props.message.memory_attributions ?? []}
                    testIDPrefix={`agent-msg-${props.message.id}`}
                  />
                </If>

                <If when={Boolean(props.message.dream_batch_approval)}>
                  <MemoryInlineDreamApprovalCard
                    batch={props.message.dream_batch_approval!}
                    onDecide={props.onDreamBatchDecide}
                  />
                </If>

                <If when={props.message.approval}>
                  {(approval) => (
                    <ServerApprovalInlineCard
                      approval={approval()}
                      onDecide={props.onServerApproval}
                      onDecideDreamBatch={props.onDreamBatchDecide}
                    />
                  )}
                </If>
              </View>
            }
          >
            <View class="w-full max-w-[85%]">
              <MessageEditCard
                initialContent={props.message.content}
                busy={props.busy}
                testIDPrefix={`agent-msg-${props.message.id}-edit-card`}
                onCancel={props.onCancelEdit}
                onConfirm={(next) => props.onConfirmEdit(props.message.id, next)}
              />
            </View>
          </If>

          <If
            when={
              !props.editing &&
              !props.message.streaming &&
              Boolean(props.message.content.trim())
            }
          >
            <MessageActionBar
              content={props.message.content}
              align={isUser() ? "end" : "start"}
              disabled={props.busy}
              testIDPrefix={`agent-msg-${props.message.id}`}
              onQuote={() =>
                props.onQuote({
                  id: props.message.id,
                  senderLabel: senderLabel(),
                  content: props.message.content,
                })
              }
              onSaveMemory={() => props.onDistillMemory(props.message)}
              onEdit={isUser() ? () => props.onStartEdit(props.message.id) : undefined}
              onRegenerate={
                !isUser() && props.isLastAssistant
                  ? () => props.onRegenerate(props.message.id)
                  : undefined
              }
            />
          </If>
        </View>
      }
    >
      <CompactionDivider
        compactedCount={compactionMeta().compactedCount}
        summary={compactionMeta().summary}
        createdAt={compactionMeta().createdAt}
        testIDPrefix={`agent-compaction-${props.message.id}`}
      />
    </If>
  );
}

function FloatingScrollBottomPill(props: { onPress: () => void }): JSX.Element {
  const motion = createFloatingPillMotion();
  return (
    <View style={motion.style} class="absolute bottom-2 self-center">
      <Button
        testID="agent-scroll-bottom"
        style={AGENT_MOTION.press}
        onPress={props.onPress}
        class="h-7 px-3 rounded-full bg-panel border border-outline shadow-tone-s flex-row items-center gap-1 active:scale-[0.97]"
      >
        <ToneIcon name="chevron-down" size={12} class="tint-foreground" />
        <Text class="text-xs font-medium text-foreground">{t("agent.scrollToBottom")}</Text>
      </Button>
    </View>
  );
}

export function ChatStreamPane(props: ChatStreamPaneProps): JSX.Element {
  // Independent per-field signals per NSH v0.12
  const scrolledUp = signal(false);
  const streamTick = signal(0);
  const streamExit = signal<StreamingExitState>({ visible: false, exiting: false });
  const distillSuggestion = signal<DistillMemorySuggestion | null>(null);
  const quotedMessage = linkedSignal<ComposerQuoteRef | null>(() => {
    void props.store.activeConversationId();
    return null;
  });
  const editingMessageId = linkedSignal<string | null>(() => {
    void props.store.activeConversationId();
    return null;
  });

  // Track user-typed drafts per conversation so external hydration/switches always re-sync composer
  const localTypedDrafts = new Map<string, string>();
  const motionGate = createSeenMotionGate();
  let lastConvId: string | null = null;
  let exitTimer: ReturnType<typeof setTimeout> | null = null;
  let listRef: ListRef | null = null;

  cleanup(() => {
    if (exitTimer !== null) clearTimeout(exitTimer);
  });

  // Seed seen message IDs when switching conversations so history never replays entrance motion.
  effect(() => {
    const convId = props.store.activeConversation()?.id ?? null;
    if (convId !== lastConvId) {
      lastConvId = convId;
      motionGate.clear();
      motionGate.seed(props.store.invertedMessages().map((m) => m.id));
    }
  });

  // 360ms streaming collapse exit state machine
  effect(() => {
    const active = props.store.streaming();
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

  // 1s streaming elapsed ticker with strict interval teardown (async callback only, 0 sync signal writes)
  effect(() => {
    if (!props.store.streaming()) return;
    const timer = setInterval(() => {
      streamTick.update((n) => n + 1);
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  });

  const streamElapsedSec = computed<number | undefined>(() => {
    if (!props.store.streaming()) return undefined;
    void streamTick();
    const startedAt = props.store.streamStartedAt();
    if (!startedAt || !Number.isFinite(startedAt)) return 0;
    return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  });

  const heroPrompts = computed<QuickPromptItem[]>(() => [
    {
      id: "summarize",
      label: t("agent.hero.promptSummarizeLabel"),
      prompt: t("agent.hero.promptSummarizePrompt"),
    },
    {
      id: "review-diff",
      label: t("agent.hero.promptReviewDiffLabel"),
      prompt: t("agent.hero.promptReviewDiffPrompt"),
    },
    {
      id: "memory",
      label: t("agent.hero.promptMemoryLabel"),
      prompt: t("agent.hero.promptMemoryPrompt"),
    },
    {
      id: "plan",
      label: t("agent.hero.promptPlanLabel"),
      prompt: t("agent.hero.promptPlanPrompt"),
    },
  ]);

  const compactionsById = computed<Map<string, CompactionRecord>>(() => {
    const map = new Map<string, CompactionRecord>();
    for (const rec of props.store.compactions()) {
      map.set(rec.id, rec);
    }
    return map;
  });

  const lastAssistantMessageId = computed<string | null>(() => {
    const list = props.store.messages();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (m.role === "assistant" && !m.streaming && !isCompactionMessage(m)) {
        return m.id;
      }
    }
    return null;
  });

  const mentionOptions = computed<ComposerMentionOption[]>(() => {
    const botItems: ComposerMentionOption[] = [
      {
        slug: "all",
        label: "@all",
        subtitle: t("agent.mentionAll"),
        group: "bot",
        testID: "mention-all-btn",
      },
      ...props.store.bots().map((b) => ({
        slug: b.slug,
        label: `@${b.slug}`,
        subtitle: b.name,
        group: "bot" as const,
        testID: `mention-bot-${b.slug}`,
      })),
    ];
    const workspaceItems: ComposerMentionOption[] = props.store.workspaceMentions().map((m) => ({
      slug: m.slug,
      label: m.label,
      subtitle: m.subtitle,
      group: "workspace" as const,
      resourceKind: m.resourceKind,
      insertText: m.insertText,
      testID: `mention-ws-${m.id}`,
    }));
    return [...botItems, ...workspaceItems];
  });

  const slashCommands = computed<ComposerSlashCommand[]>(() =>
    getChatSlashCommands(resolvedLocale()),
  );

  const effectiveDraftValue = computed<string>(() => {
    const storeDraft = props.store.activeDraft();
    if (storeDraft) return storeDraft;
    return props.store.messages().length === 0 ? (activeRouteParams().initialPrompt ?? "") : "";
  });

  const composerDraftKey = computed<string>(() => {
    const convId = props.store.activeConversationId() || "new";
    const draft = effectiveDraftValue();
    const typed = localTypedDrafts.get(convId);
    if (typed !== undefined && typed === draft) {
      return `${convId}:local`;
    }
    return `${convId}:sync:${draft}`;
  });

  const pendingPermissionsOnly = computed(() =>
    props.store.pendingPermissions().filter((p) => p.status === "pending" || p.status === "submitting"),
  );
  const pendingServerApprovalsOnly = computed(() =>
    props.store.serverApprovals().filter((a) => a.status === "pending"),
  );
  const collapsedSettledApprovals = computed(() => {
    const items: SettledApprovalSummaryItem[] = [
      ...props.store
        .pendingPermissions()
        .filter((p) => p.status !== "pending" && p.status !== "submitting")
        .map((p) => {
          const pres = formatApprovalPresentation({ title: p.title, toolName: p.toolName });
          return {
            id: p.requestId,
            title: pres.title,
            toolCode: pres.toolCode,
            outcome: mapApprovalStatusToOutcome(p.status),
          };
        }),
      ...props.store
        .serverApprovals()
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
    ];
    return collapseAdjacentSettledApprovals(items);
  });

  const handleSend = async (rawText: string) => {
    const quote = quotedMessage();
    const payload = quote
      ? `${formatQuotedMessage(quote.senderLabel, quote.content)}${rawText}`
      : rawText;
    quotedMessage.set(null);
    editingMessageId.set(null);
    scrolledUp.set(false);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.store.sendPrompt(payload);
  };

  const handleConfirmEdit = async (messageId: string, nextContent: string) => {
    editingMessageId.set(null);
    scrolledUp.set(false);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.store.editMessageAndResend(messageId, nextContent);
  };

  const handleRegenerate = async (assistantMessageId: string) => {
    editingMessageId.set(null);
    scrolledUp.set(false);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.store.regenerateLastReply(assistantMessageId);
  };

  const handleEditLastUserMessage = () => {
    if (props.store.streaming()) return;
    const list = props.store.messages();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const msg = list[i];
      if (msg.role === "user" && !isCompactionMessage(msg)) {
        editingMessageId.set(msg.id);
        return;
      }
    }
  };

  const handleExecuteSlashCommand = async (cmd: ComposerSlashCommand, args: string) => {
    const trimmedArgs = args.trim();
    switch (cmd.id) {
      case "new":
        await props.store.createNewThread(trimmedArgs || undefined);
        return;
      case "compact":
        await props.store.compactActiveConversation();
        return;
      case "summarize": {
        const prompt =
          trimmedArgs ||
          (resolvedLocale() === "en"
            ? "Summarize the key conclusions and action items from this conversation."
            : "请总结当前对话的核心结论与后续待办事项。");
        await handleSend(prompt);
        return;
      }
      case "search":
        props.onRequestSearchFocus?.();
        return;
      case "diff":
        animateAgentLayout(180);
        props.store.inspectorTab.set("diff");
        props.store.inspectorOpen.set(true);
        void props.store.loadDiff();
        return;
      case "terminal":
        animateAgentLayout(180);
        props.store.inspectorTab.set("terminal");
        props.store.inspectorOpen.set(true);
        return;
      case "preview": {
        const ref = trimmedArgs ? extractFdbResourceRefs(trimmedArgs)[0] : undefined;
        if (ref) {
          await props.store.openFdbAssetPreview(ref);
        } else {
          animateAgentLayout(180);
          props.store.inspectorTab.set("preview");
          props.store.inspectorOpen.set(true);
        }
        return;
      }
      case "clear": {
        const convId = props.store.activeConversationId() || "new";
        localTypedDrafts.delete(convId);
        props.store.setActiveDraft("");
        props.store.clearAttachments();
        return;
      }
      default:
        return;
    }
  };

  const handleDreamBatchDecide = async (
    approvalId: string,
    decision: "approved" | "rejected",
    selectedProposalIds: string[],
  ) => {
    try {
      const updated = await apiClient.decideDreamBatchApproval(
        approvalId,
        decision,
        selectedProposalIds,
      );
      props.store.messages.update((list) =>
        list.map((m) => {
          if (m.dream_batch_approval?.approval_id === approvalId) {
            return {
              ...m,
              dream_batch_approval: {
                ...m.dream_batch_approval,
                status: updated.status,
              },
            };
          }
          if (m.approval?.id === approvalId) {
            return { ...m, approval: updated };
          }
          return m;
        }),
      );
      props.store.serverApprovals.update((list) => list.filter((a) => a.id !== approvalId));
    } catch (err) {
      pushToast({
        title: t("agent.err.approvalFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };
  return (
    <View class="flex-1 bg-background flex-col min-w-0">
      {/* Single 52px Chat Header */}
      <View class="h-[52px] px-5 flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <Text class="text-base font-semibold text-foreground truncate">
            {props.store.activeConversation()?.title ?? t("common.newConversation")}
          </Text>
          <If when={streamExit().visible}>
            <View class={streamExit().exiting ? "opacity-40" : ""}>
              <ToneBadge label={t("agent.status.running")} tone="warning" />
            </View>
          </If>
        </View>

        <View class="flex-row items-center gap-1 shrink-0">
          <Button
            testID="agent-export-markdown-btn"
            accessibilityLabel={t("agent.header.exportMarkdown")}
            tooltip={<ToneTooltip label={t("agent.header.exportMarkdown")} placement="bottom" />}
            style={AGENT_MOTION.press}
            onPress={() => void props.store.exportActiveConversationMarkdown()}
            class="w-7 h-7 rounded-full items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.95] shrink-0"
          >
            <ToneIcon name="file-text" size={14} class="tint-ink-secondary" />
          </Button>
          <Button
            testID="agent-inspector-toggle-btn"
            accessibilityLabel={
              props.store.inspectorOpen()
                ? t("nav.closeInspectorA11y")
                : t("agent.header.openInspector")
            }
            selected={props.store.inspectorOpen()}
            tooltip={
              <ToneTooltip
                label={
                  props.store.inspectorOpen()
                    ? t("nav.closeInspector")
                    : t("agent.header.openInspector")
                }
                shortcut="⌘J"
                placement="bottom"
              />
            }
            style={AGENT_MOTION.press}
            onPress={() => {
              animateAgentLayout(180);
              props.store.inspectorOpen.update((v) => !v);
            }}
            class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.95] shrink-0 ${
              props.store.inspectorOpen() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <ToneIcon
              name={props.store.inspectorOpen() ? "panel-right" : "panel-right-open"}
              size={14}
              class={props.store.inspectorOpen() ? "tint-foreground" : "tint-ink-secondary"}
            />
          </Button>
        </View>
      </View>

      {/* Centered Reading Column: Empty Hero OR Inverted Streaming List */}
      <View class="flex-1 min-h-0 items-center relative">
        <If
          when={props.store.invertedMessages().length > 0}
          else={
            <ChatEmptyHero
              greeting={t("agent.emptyGreeting")}
              engineLabel={props.store.selectedEngineLabel()}
              workspaceHint={props.store.repoRoot() || undefined}
              prompts={heroPrompts()}
              testIDPrefix="agent-empty-hero"
              onSelectPrompt={(prompt) => void handleSend(prompt)}
            />
          }
        >
          <View class="flex-1 min-h-0 w-full max-w-[780px] px-5">
            <List
              ref={(node) => {
                listRef = node;
              }}
              each={props.store.invertedMessages()}
              keyExtractor={(item) => item.id}
              inverted={true}
              scrollEventThrottle={32}
              class="flex-1"
              contentClass="py-4 gap-1"
              testID="agent-chat-list"
              onScroll={(ev) => {
                const isAway = ev.offset.y > 12;
                if (isAway !== scrolledUp()) scrolledUp.set(isAway);
              }}
            >
              {(item) => (
                <MessageRow
                  message={item()}
                  motionGate={motionGate}
                  isAtBottom={!scrolledUp()}
                  compactionRecord={compactionsById().get(item().id)}
                  editing={editingMessageId() === item().id}
                  isLastAssistant={lastAssistantMessageId() === item().id}
                  busy={props.store.streaming()}
                  onQuote={(q) => quotedMessage.set(q)}
                  onDistillMemory={(msg) =>
                    distillSuggestion.set(
                      suggestMemoryFromMessage({
                        content: msg.content,
                        spaceId: activeSpaceId(),
                        conversationId: msg.conversation_id || props.store.activeConversationId(),
                        messageId: msg.id,
                      }),
                    )
                  }
                  onOpenFdbUri={(ref) => void props.store.openFdbAssetPreview(ref)}
                  onStartEdit={(id) => editingMessageId.set(id)}
                  onCancelEdit={() => editingMessageId.set(null)}
                  onConfirmEdit={(id, next) => void handleConfirmEdit(id, next)}
                  onRegenerate={(id) => void handleRegenerate(id)}
                  onServerApproval={(approval, decision) =>
                    void props.store.decideServerApproval(approval, decision)
                  }
                  onDreamBatchDecide={handleDreamBatchDecide}
                />
              )}
            </List>
          </View>
        </If>

        <If when={scrolledUp()}>
          <FloatingScrollBottomPill
            onPress={() => {
              scrolledUp.set(false);
              listRef?.scrollToOffset({ offset: 0, animated: true });
            }}
          />
        </If>
      </View>

      {/* Pending & Settled Inline HITL Approvals */}
      <If
        when={
          pendingPermissionsOnly().length > 0 ||
          pendingServerApprovalsOnly().length > 0 ||
          collapsedSettledApprovals().length > 0
        }
      >
        <View class="items-center px-5 pb-2">
          <View class="w-full max-w-[780px] gap-2">
            <Each of={collapsedSettledApprovals()} key={(e) => (e.kind === "group" ? e.id : e.item.id)}>
              {(entry) => (
                <SettledApprovalGroupRow entry={entry()} />
              )}
            </Each>
            <Each of={pendingPermissionsOnly()} key={(p) => p.requestId}>
              {(perm) => (
                <PermissionApprovalCard
                  item={perm()}
                  onDecide={(reqId, decision) =>
                    void props.store.respondPermission(reqId, decision)
                  }
                />
              )}
            </Each>
            <Each of={pendingServerApprovalsOnly()} key={(a) => a.id}>
              {(approval) => (
                <ServerApprovalInlineCard
                  approval={approval()}
                  onDecide={(item, decision) =>
                    void props.store.decideServerApproval(item, decision)
                  }
                  onDecideDreamBatch={handleDreamBatchDecide}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Restrained Streaming Stage Strip */}
      <If when={props.store.streaming()}>
        <View class="items-center px-5 pb-1.5">
          <View class="w-full max-w-[780px]">
            <StreamStatusStrip
              stage={props.store.streamStage()}
              elapsedSec={streamElapsedSec()}
              toolName={props.store.activeToolName() ?? undefined}
              queuedCount={props.store.queuedMessages().length}
              testIDPrefix="agent-stream-status"
              onOpenInspector={() => {
                animateAgentLayout(180);
                props.store.inspectorOpen.set(true);
              }}
            />
          </View>
        </View>
      </If>

      {/* Unified ZCode Single-Box Native Composer (steer merged into queue bar) */}
      <ZCodeComposer
        testIDPrefix="agent"
        modelTriggerTestID="agent-engine-trigger"
        modelPickerTestID="agent-engine-picker"
        stopBtnTestID="agent-cancel-btn"
        placeholder={t("agent.composerPlaceholder")}
        accessibilityLabel={t("agent.composerA11y")}
        initialText={activeRouteParams().initialPrompt ?? ""}
        draftKey={composerDraftKey()}
        draftValue={effectiveDraftValue()}
        onDraftChange={(text) => {
          const convId = props.store.activeConversationId() || "new";
          localTypedDrafts.set(convId, text);
          props.store.setActiveDraft(text);
        }}
        streaming={props.store.streaming()}
        models={props.store.gatewayModels()}
        selectedModelId={props.store.selectedModelId()}
        recentModelIds={props.store.recentModelIds()}
        selectedModelLabel={props.store.selectedEngineLabel()}
        selectedEngineId={props.store.selectedEngineId()}
        harnesses={props.store.availableHarnesses()}
        showSpaceDefault={true}
        supportedEffortLevels={props.store.supportedEffortLevels()}
        reasoningEffort={props.store.reasoningEffort()}
        contextUsedTokens={props.store.contextUsedTokens()}
        contextWindow={props.store.selectedModel()?.context_window ?? 0}
        queuedMessages={props.store.queuedMessages()}
        quotedMessage={quotedMessage()}
        attachments={props.store.attachments()}
        mentionOptions={mentionOptions()}
        autoMentionTrigger={true}
        slashCommands={slashCommands()}
        onExecuteSlashCommand={(cmd, args) => void handleExecuteSlashCommand(cmd, args)}
        onPickAttachment={() => void props.store.pickAndAttachLocalFile()}
        onRemoveAttachment={(id) => props.store.removeAttachment(id)}
        onEditLastUserMessage={handleEditLastUserMessage}
        voiceDictationActive={props.store.voiceDictationActive()}
        onToggleVoice={() => void props.store.toggleVoiceDictation()}
        onRegisterTextAppender={(appender) => props.store.onVoiceTranscript(appender)}
        onSelectModel={(model) => props.store.selectGatewayModel(model)}
        onSelectEngine={(engineId) => props.store.selectEngine(engineId)}
        onCycleEffort={() => props.store.cycleReasoningEffort()}
        onClearQuote={() => quotedMessage.set(null)}
        onRemoveQueued={(id) => props.store.removeQueuedMessage(id)}
        onSteerQueued={
          props.store.activeRunId()
            ? (item) => {
                props.store.removeQueuedMessage(item.id);
                void props.store.steerActiveRun(item.text);
              }
            : undefined
        }
        onSend={handleSend}
        onEnqueue={(text) => props.store.enqueueMessage(text)}
        onStop={() => void props.store.cancelActiveRun()}
      />

      {/* M6 One-Click Save-as-Memory Modal */}
      <MemoryInlineDistillModal
        open={Boolean(distillSuggestion())}
        spaceId={activeSpaceId()}
        suggestion={distillSuggestion()}
        onClose={() => distillSuggestion.set(null)}
      />
    </View>
  );
}
