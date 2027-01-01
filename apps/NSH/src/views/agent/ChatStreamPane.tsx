/**
 * ChatStreamPane — ZCode-grade centered chat canvas (`core.chat`):
 * - Single ultra-clean 52px header (Title + 360ms collapse-exit running badge)
 * - Centered reading column (`max-w-[780px]`) with inverted `<List>`, `seen` asymmetric
 *   entrance motion gating (peer 220ms / self 360ms), smart auto-scroll + floating pill
 * - Two-state inline HITL approval cards (320px scroll cap, •••• redaction, 64 KiB cap,
 *   Agent's note bottom isolation, per-button spinner + 0.4 sibling dim, settled folding)
 * - Unified single-box `ZCodeComposer` (standalone steerText removed & merged into queue bar)
 */
import {
  cleanup,
  computed,
  createMotion,
  effect,
  type JSX,
  List,
  type ListRef,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { activeRouteParams } from "../../lib/store";
import type { ApprovalItem, ChatMessage } from "../../lib/types";
import { ToneBadge, ToneButton, ToneIcon } from "../../ui";
import {
  formatQuotedMessage,
  MessageActionBar,
  MessageRichBody,
  SettledApprovalGroupRow,
} from "../bots/MessageRichBlocks";
import {
  type AgentWorkbenchStore,
  type PendingPermissionRequest,
  type PermissionDecision,
} from "./agentState";
import { AGENT_MOTION, createFloatingPillMotion, G2 } from "./motionPresets";
import { ReasoningBlock } from "./ReasoningBlock";
import { ToolGroupBlock } from "./ToolGroupBlock";
import { type ComposerQuoteRef, ZCodeComposer } from "./ZCodeComposer";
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
}): JSX.Element {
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
  );
}

function MessageRow(props: {
  message: ChatMessage;
  motionGate: SeenMotionGate;
  isAtBottom: boolean;
  onQuote: (quote: ComposerQuoteRef) => void;
  onServerApproval: (approval: ApprovalItem, decision: "approved" | "rejected") => void;
}): JSX.Element {
  const isUser = () => props.message.role === "user";
  const rowMotionStyle = createGatedRowMotion(
    props.motionGate,
    props.message.id,
    isUser(),
    props.isAtBottom,
  );
  const senderLabel = () => (isUser() ? "我" : props.message.bot_name || "AI 助手");
  const thinkingStreaming = () =>
    Boolean(props.message.streaming) && !props.message.thinking_done;

  return (
    <View
      testID={`agent-msg-${props.message.id}`}
      style={rowMotionStyle}
      class={`w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"}`}
    >
      <View
        style={G2}
        class={`gap-2 ${isUser() ? "max-w-[85%] rounded-[16px] px-3.5 py-2.5 bg-chat-user" : "max-w-full w-full px-1 py-1.5 bg-chat-agent"}`}
      >
        <If when={Boolean(props.message.thinking)}>
          <ReasoningBlock
            thinking={props.message.thinking ?? ""}
            streaming={thinkingStreaming()}
            elapsedMs={props.message.thinking_elapsed_ms}
            testIDPrefix={`agent-msg-${props.message.id}`}
          />
        </If>

        <If when={Boolean(props.message.tool_calls && props.message.tool_calls.length > 0)}>
          <ToolGroupBlock
            steps={chatToolCallsToUnifiedSteps(props.message.tool_calls ?? [])}
            testIDPrefix={`agent-msg-${props.message.id}`}
          />
        </If>

        <MessageRichBody
          content={props.message.content}
          streaming={props.message.streaming}
          isUser={isUser()}
          testIDPrefix={`agent-msg-${props.message.id}`}
        />

        <If when={props.message.approval}>
          {(approval) => (
            <ServerApprovalInlineCard
              approval={approval()}
              onDecide={props.onServerApproval}
            />
          )}
        </If>
      </View>

      <If when={!props.message.streaming && Boolean(props.message.content.trim())}>
        <MessageActionBar
          content={props.message.content}
          align={isUser() ? "end" : "start"}
          testIDPrefix={`agent-msg-${props.message.id}`}
          onQuote={() =>
            props.onQuote({
              id: props.message.id,
              senderLabel: senderLabel(),
              content: props.message.content,
            })
          }
        />
      </If>
    </View>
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
  const scrolledUp = signal(false);
  const quotedMessage = signal<ComposerQuoteRef | null>(null);
  const streamExit = signal<StreamingExitState>({ visible: false, exiting: false });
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

  const mentionOptions = computed(() => [
    { slug: "all", label: "@all", subtitle: t("agent.mentionAll"), testID: "mention-all-btn" },
    ...props.store.bots().map((b) => ({
      slug: b.slug,
      label: `@${b.slug}`,
      subtitle: b.name,
      testID: `mention-bot-${b.slug}`,
    })),
  ]);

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
    scrolledUp.set(false);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.store.sendPrompt(payload);
  };

  return (
    <View class="flex-1 bg-background flex-col min-w-0">
      {/* Single 52px Chat Header */}
      <View class="h-[52px] px-5 flex-row items-center justify-between gap-3">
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
      </View>

      {/* Centered Reading Column: Empty State OR Inverted Streaming List */}
      <View class="flex-1 min-h-0 items-center relative">
        <If
          when={props.store.invertedMessages().length > 0}
          else={
            <View class="flex-1 w-full max-w-[780px] items-center justify-center px-5">
              <Text class="text-xl font-semibold text-foreground">{t("agent.emptyGreeting")}</Text>
            </View>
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
                  onQuote={(q) => quotedMessage.set(q)}
                  onServerApproval={(approval, decision) =>
                    void props.store.decideServerApproval(approval, decision)
                  }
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
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Unified ZCode Single-Box Native Composer (steer merged into queue bar) */}
      <ZCodeComposer
        testIDPrefix="agent"
        draftKey={props.store.activeConversation()?.id ?? "agent-default"}
        modelTriggerTestID="agent-engine-trigger"
        modelPickerTestID="agent-engine-picker"
        stopBtnTestID="agent-cancel-btn"
        placeholder={t("agent.composerPlaceholder")}
        accessibilityLabel={t("agent.composerA11y")}
        initialText={activeRouteParams().initialPrompt ?? ""}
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
        mentionOptions={mentionOptions()}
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
    </View>
  );
}
