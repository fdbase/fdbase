/**
 * ChatMessageRow — Single chat transcript row renderer extracted from `ChatStreamPane.tsx` (`<= 400L`).
 * Renders user/assistant bubbles, TTFT waiting breath, ReasoningBlock, ToolGroupBlock,
 * MessageRichBody (with `onTextViewRef` for `⌘F` `revealRange`), semantic `path:line` chips,
 * TurnFileSummaryCard, M6 memory widgets, inline MessageEditCard, and CompactionDivider.
 */
import { computed, createMotion, effect, type JSX, reduceMotion, Text, View } from "nsh";
import { Button, type TextViewRange, type TextViewRef } from "nsh/base";
import { MemoryInlineAttribution } from "../../components/chat/MemoryInlineAttribution";
import { MemoryInlineBookkeepingPill } from "../../components/chat/MemoryInlineBookkeepingPill";
import { MemoryInlineDreamApprovalCard } from "../../components/chat/MemoryInlineDreamApprovalCard";
import {
  extractDreamBatchFromApproval,
  splitBookkeepingToolCalls,
} from "../../components/chat/memoryInlineHelpers";
import type { CommChatMessage } from "../../lib/api/commApi";
import { resolvedLocale, t } from "../../lib/i18n";
import { currentUser, windowActive } from "../../lib/store";
import type { ApprovalItem, ChatMessage } from "../../lib/types";
import { ToneIcon } from "../../ui";
import {
  type FdbUriRef,
  MessageActionBar,
  MessageRichBody,
} from "../bots/MessageRichBlocks";
import { formatChatMessageTime } from "./agentConvIsolation";
import { type CompactionRecord, isCompactionMessage } from "./agentState";
import type { SelectionReferenceItem } from "./agentTypes";
import { extractFileLinksFromText } from "./chatFileLinks";
import { CommChannelGlyph, isInternalOnlyVisibility } from "./CommAvatar";
import { CompactionDivider } from "./CompactionDivider";
import { HitlApprovalCard } from "./HitlApprovalCard";
import { MessageEditCard } from "./MessageEditCard";
import {
  AGENT_MOTION,
  createTtftBreathSpec,
  G2,
  resolveMotionStyle,
} from "./motionPresets";
import { ToolGroupBlock } from "./ToolGroupBlock";
import { TurnFileSummaryCard } from "./TurnFileSummaryCard";
import type { ComposerQuoteRef } from "./ZCodeComposer";
import {
  type BoundedExpandStateStore,
  chatToolCallsToUnifiedSteps,
  createSelectionReferenceItem,
  formatApprovalPayloadWithRedaction,
  formatApprovalPresentation,
  readTextViewSelectedText,
  type SeenMotionGate,
} from "./zcodeChatModel";

function createGatedRowMotion(gate: SeenMotionGate, id: string, isUser: boolean, isAtBottom: boolean) {
  const d = gate.resolve({ id, isUser, isAtBottom });
  if (!d.animate || reduceMotion()) return {};
  return createMotion({
    enter: {
      keyframes: { opacity: [0, 1], translateY: d.translateY, scale: d.scale },
      duration: d.durationMs,
      easing: d.easing,
    },
  }).style;
}

function StreamWaitingRow(): JSX.Element {
  const breath = createMotion();
  effect(() => {
    if (windowActive() && !reduceMotion()) void breath.play(createTtftBreathSpec(1400));
    else breath.stop();
  });
  return (
    <View testID="agent-ttft-waiting" class="min-h-[26px] flex-row items-center gap-2 py-0.5">
      <View style={breath.style} class="w-4 h-4 rounded-full bg-tint-strong items-center justify-center shrink-0">
        <View class="w-1.5 h-1.5 rounded-full bg-foreground" />
      </View>
      <Text class="text-sm text-ink-secondary">{t("agent.reasoning.thinking")}</Text>
    </View>
  );
}

function resolveCompactionMetadata(msg: ChatMessage, record: CompactionRecord | undefined) {
  if (record) return { compactedCount: record.compactedCount, summary: record.summary, createdAt: record.createdAt };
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

export interface ChatMessageRowProps {
  message: ChatMessage;
  motionGate: SeenMotionGate;
  isAtBottom: boolean;
  compactionRecord?: CompactionRecord;
  editing: boolean;
  highlighted?: boolean;
  isLive: boolean;
  isLastAssistant: boolean;
  busy: boolean;
  repoRoot: string;
  checkpointId?: string | null;
  changedFiles?: { path: string; added: number; deleted: number }[];
  searchMatches?: TextViewRange[];
  currentSearchMatch?: number | null;
  expandStore?: BoundedExpandStateStore;
  onTextViewRef?: (ref: TextViewRef | null) => void;
  getSelectedText?: (messageId: string) => string | null | undefined;
  onQuote: (quote: ComposerQuoteRef) => void;
  onQuoteFollowUp?: (ref: SelectionReferenceItem) => void;
  onOpenThread?: (msg: ChatMessage) => void;
  onDistillMemory: (msg: ChatMessage) => void;
  onOpenFdbUri: (ref: FdbUriRef) => void;
  onStartEdit: (messageId: string) => void;
  onCancelEdit: () => void;
  onConfirmEdit: (messageId: string, nextContent: string) => void | Promise<void>;
  onRewind?: (messageId: string) => void | Promise<void>;
  onEditResend?: (msg: ChatMessage) => void;
  onRegenerate?: (msgId: string) => void;
  onServerApproval: (approval: ApprovalItem, decision: "approved" | "rejected") => void;
  onDreamBatchDecide: (
    approvalId: string,
    decision: "approved" | "rejected",
    selectedProposalIds: string[],
    runId?: string,
    totalProposalCount?: number,
  ) => void | Promise<void>;
  onOpenFile: (relPath: string, line?: number | null, endLine?: number | null) => void;
  onOpenBackgroundTask: (taskId: string) => void;
  onInspectSubagent: (step: ReturnType<typeof chatToolCallsToUnifiedSteps>[number]) => void;
  onSendToTerminal: (code: string) => void;
  onSaveAsPage: (code: string, language?: string) => void;
  onRolledBack: () => void;
}

export function ChatMessageRow(props: ChatMessageRowProps): JSX.Element {
  let localTextViewRef: TextViewRef | null = null;
  const isUser = () => props.message.role === "user";
  const isCompaction = () => isCompactionMessage(props.message);
  const rowMotionStyle = createGatedRowMotion(
    props.motionGate,
    props.message.id,
    isUser(),
    props.isAtBottom,
  );
  const senderLabel = () =>
    isUser()
      ? currentUser().name || t("common.localMachine")
      : props.message.bot_name || t("agent.spaceModel");
  const thinkingStreaming = () =>
    Boolean(props.message.streaming) && !props.message.thinking_done;
  const waitingForFirstToken = () =>
    Boolean(props.message.streaming) &&
    !props.message.content &&
    !props.message.thinking &&
    (props.message.tool_calls?.length ?? 0) === 0;
  const splitTools = () => splitBookkeepingToolCalls(props.message.tool_calls ?? []);
  const hasProcessWork = () =>
    Boolean(props.message.thinking) || splitTools().regular.length > 0;
  const fileLinks = computed(() =>
    isUser() ? [] : extractFileLinksFromText(props.message.content ?? ""),
  );
  const compactionMeta = () =>
    resolveCompactionMetadata(props.message, props.compactionRecord);

  const handleQuoteFollowUp = () => {
    const selected =
      props.getSelectedText?.(props.message.id) ?? readTextViewSelectedText(localTextViewRef);
    const refItem = createSelectionReferenceItem({
      messageId: props.message.id,
      senderLabel: senderLabel(),
      content: props.message.content,
      selectedText: selected,
    });
    if (refItem) props.onQuoteFollowUp?.(refItem);
  };

  return (
    <If
      when={isCompaction()}
      else={
        <View
          testID={`agent-msg-${props.message.id}`}
          style={rowMotionStyle}
          class={`group w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"} ${
            props.highlighted ? "rounded-lg bg-warning/12 px-1.5" : ""
          }`}
        >
          <If
            when={isUser() && props.editing}
            else={
              <View
                testID={`agent-msg-bubble-${props.message.id}`}
                style={G2}
                class={`gap-2 ${
                  isInternalOnlyVisibility((props.message as CommChatMessage).visibility)
                    ? "max-w-[85%] rounded-lg px-3.5 py-2.5 bg-transparent border border-dashed border-outline"
                    : isUser()
                      ? "max-w-[85%] rounded-lg px-3.5 py-2.5 bg-chat-user"
                      : "max-w-full w-full px-1 py-1.5 bg-chat-agent"
                }`}
              >
                <If when={waitingForFirstToken()}>
                  <StreamWaitingRow />
                </If>

                <If when={splitTools().bookkeeping.length > 0}>
                  <MemoryInlineBookkeepingPill
                    calls={splitTools().bookkeeping}
                    testIDPrefix={`agent-msg-${props.message.id}`}
                  />
                </If>

                <If when={hasProcessWork()}>
                  <ToolGroupBlock
                    steps={chatToolCallsToUnifiedSteps(splitTools().regular, props.isLive)}
                    reasoning={
                      props.message.thinking
                        ? {
                            thinking: props.message.thinking,
                            streaming: thinkingStreaming(),
                            elapsedMs: props.message.thinking_elapsed_ms,
                          }
                        : null
                    }
                    hasFinalProse={Boolean(props.message.content.trim())}
                    expandStore={props.expandStore}
                    isLive={props.isLive}
                    onOpenFile={(relPath, line) => props.onOpenFile(relPath, line)}
                    onOpenBackgroundTask={props.onOpenBackgroundTask}
                    onInspectSubagent={props.onInspectSubagent}
                    testIDPrefix={`agent-msg-${props.message.id}`}
                  />
                </If>

                <If when={!waitingForFirstToken()}>
                  <MessageRichBody
                    content={props.message.content}
                    streaming={props.message.streaming}
                    isUser={isUser()}
                    searchMatches={props.searchMatches}
                    currentSearchMatch={props.currentSearchMatch}
                    onTextViewRef={(ref) => {
                      localTextViewRef = ref;
                      props.onTextViewRef?.(ref);
                    }}
                    onOpenFdbUri={props.onOpenFdbUri}
                    onSendToTerminal={props.onSendToTerminal}
                    onSaveAsPage={(payload) => props.onSaveAsPage(payload.code, payload.language)}
                    onOpenFileLink={(link) =>
                      props.onOpenFile(link.path, link.startLine ?? null, link.endLine ?? null)
                    }
                    testIDPrefix={`agent-msg-${props.message.id}`}
                  />
                </If>

                {/* Semantic path:line clickable chips for quick right-dock preview (ZC-19) */}
                <If when={!props.message.streaming && fileLinks().length > 0}>
                  <View class="flex-row flex-wrap items-center gap-1.5 pt-0.5">
                    <Each of={fileLinks()} key={(link) => `${link.relPath}:${link.line ?? 0}`}>
                      {(link) => (
                        <Button
                          testID={`msg-file-link-${link().relPath}`}
                          style={resolveMotionStyle(AGENT_MOTION.hover)}
                          onPress={() =>
                            props.onOpenFile(link().relPath, link().line, link().endLine)
                          }
                          class="px-2 py-1 rounded-sm bg-tint-field hover:bg-tint-strong flex-row items-center gap-1"
                        >
                          <ToneIcon name="file-text" size={11} class="tint-cobalt shrink-0" />
                          <Text class="text-sm font-mono text-cobalt">
                            {link().line
                              ? t("agent.diff.openFileAtLine", {
                                  path: link().relPath,
                                  line: link().line!,
                                })
                              : link().relPath}
                          </Text>
                        </Button>
                      )}
                    </Each>
                  </View>
                </If>

                {/* Per-turn file summary & safe Checkpoint rollback (ZC-18) */}
                <If when={!props.message.streaming && (props.changedFiles?.length ?? 0) > 0}>
                  <TurnFileSummaryCard
                    turnId={props.message.id}
                    repoRoot={props.repoRoot}
                    checkpointId={props.checkpointId}
                    files={props.changedFiles ?? []}
                    onOpenFile={(relPath) => props.onOpenFile(relPath, null)}
                    onRolledBack={props.onRolledBack}
                  />
                </If>

                {/* M6 Inline Memory Attribution */}
                <If when={!isUser() && Boolean(props.message.memory_attributions?.length)}>
                  <MemoryInlineAttribution
                    items={props.message.memory_attributions ?? []}
                    testIDPrefix={`agent-msg-${props.message.id}`}
                  />
                </If>

                {/* M6 Inline Dream Batch Approval Card */}
                <If when={Boolean(props.message.dream_batch_approval)}>
                  <MemoryInlineDreamApprovalCard
                    batch={props.message.dream_batch_approval!}
                    onDecide={props.onDreamBatchDecide}
                  />
                </If>

                <If when={props.message.approval}>
                  {(approval) => {
                    const dreamBatch = () => extractDreamBatchFromApproval(approval());
                    const pres = () =>
                      formatApprovalPresentation({
                        title: approval().title,
                        toolName: approval().tool_name,
                        payloadPreview: approval().payload_preview,
                      });
                    const redactedDetail = () =>
                      formatApprovalPayloadWithRedaction(pres().payloadPreview)?.text ??
                      pres().payloadPreview;
                    return (
                      <If
                        when={Boolean(dreamBatch())}
                        else={
                          <HitlApprovalCard
                            approvalId={approval().id}
                            testID={`server-approval-${approval().id}`}
                            title={pres().title}
                            detail={redactedDetail()}
                            toolCode={pres().toolCode}
                            riskLevel={approval().risk_level ?? "medium"}
                            status={approval().status}
                            isLive={props.isLive}
                            showAllowWorkspace={false}
                            allowAlwaysStripped={Boolean(approval().allow_always_stripped)}
                            enableShortcuts={false}
                            onDecision={(decision) => {
                              props.onServerApproval(
                                approval(),
                                decision === "reject" ? "rejected" : "approved",
                              );
                            }}
                          />
                        }
                      >
                        <MemoryInlineDreamApprovalCard
                          batch={dreamBatch()!}
                          onDecide={props.onDreamBatchDecide}
                        />
                      </If>
                    );
                  }}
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

          <If when={!props.editing && !props.message.streaming && Boolean(props.message.content.trim())}>
            <View class={`flex-row flex-wrap items-center gap-1 ${isUser() ? "justify-end" : "justify-start"}`}>
              <CommChannelGlyph
                protocol={(props.message as CommChatMessage).protocol}
                adapterId={(props.message as CommChatMessage).adapter_id}
                testID={`agent-msg-channel-${props.message.id}`}
              />
              <MessageActionBar
                content={props.message.content}
                timestamp={formatChatMessageTime(props.message.created_at)}
                hoverReveal={true}
                disabled={props.busy}
                align={isUser() ? "end" : "start"}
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
                  !isUser() && props.isLastAssistant && props.onRegenerate
                    ? () => props.onRegenerate?.(props.message.id)
                    : undefined
                }
              />
              <If when={Boolean(props.onOpenThread)}>
                <Button
                  testID={`agent-msg-${props.message.id}-thread`}
                  accessibilityLabel={t("comm.thread.open")}
                  disabled={props.busy}
                  style={resolveMotionStyle(AGENT_MOTION.press)}
                  onPress={() => props.onOpenThread?.(props.message)}
                  class="min-h-7 px-2 py-0.5 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                >
                  <ToneIcon name="message-square" size={12} class="tint-ink-secondary shrink-0" />
                  <Text class="text-sm text-ink-secondary">{t("comm.thread.open")}</Text>
                </Button>
              </If>
              <If when={isUser() && Boolean(props.onRewind)}>
                <Button
                  testID={`agent-msg-${props.message.id}-rewind`}
                  accessibilityLabel={resolvedLocale() === "en" ? "Rewind here" : "回滚到此"}
                  disabled={props.busy}
                  style={resolveMotionStyle(AGENT_MOTION.press)}
                  onPress={() => void props.onRewind?.(props.message.id)}
                  class="min-h-7 px-2 py-0.5 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                >
                  <ToneIcon name="rotate-ccw" size={12} class="tint-ink-secondary shrink-0" />
                  <Text class="text-sm text-ink-secondary">
                    {resolvedLocale() === "en" ? "Rewind" : "回滚到此"}
                  </Text>
                </Button>
              </If>
              <If when={!isUser() && Boolean(props.onQuoteFollowUp)}>
                <Button
                  testID={`agent-msg-${props.message.id}-quote-followup`}
                  accessibilityLabel={t("agent.quote.followUp")}
                  disabled={props.busy}
                  style={resolveMotionStyle(AGENT_MOTION.press)}
                  onPress={handleQuoteFollowUp}
                  class="min-h-7 px-2 py-0.5 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                >
                  <ToneIcon name="quote" size={12} class="tint-ink-secondary shrink-0" />
                  <Text class="text-sm text-ink-secondary">{t("agent.quote.followUp")}</Text>
                </Button>
              </If>
            </View>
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
