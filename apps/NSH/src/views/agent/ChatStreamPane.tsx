/**
 * ChatStreamPane — Unified ZCode-grade centered chat canvas (`core.chat`) combining:
 * - ZC-02/04/05/06/14/16/17/18/19/26/29/32/33: Runtime Inspector & Session Diagnostics header triggers,
 *   Stale Config Epoch banner, `⌘F` `ConversationFindBar`, `seen` asymmetric entrance motion gating
 *   (peer 220ms / self 360ms), 360ms streaming collapse-exit badge, TTFT 30Hz breath, scroll-aware
 *   delta coalescing, `ListRef.measureScrollPosition`, `ScrollToBottomPill`, `HitlApprovalCard`
 *   (with `••••` redaction + 64 KiB cap) + adjacent settled approval folding (`SettledApprovalGroupRow`),
 *   `AskUserQuestionCard`, `TurnFileSummaryCard`, `TimelineMarkerDivider`, `TurnNavigatorRail`,
 *   `StreamRecoveryBanner`, semantic `path:line` chips
 * - 100x Desktop Chat & ROADMAP §7: `ChatEmptyHero`, `CompactionDivider`, inline `MessageEditCard`,
 *   restrained `StreamStatusStrip` (1s elapsed timer), `fdb://` workspace asset preview, Export Markdown,
 *   `/` Slash commands, grouped `@mention` (Bots + Workspace), attachments picker + drag/drop/paste,
 *   per-thread `draftKey` sync, and empty-input `↑` quick edit
 * - Memory Evolution M6 (`a291125`): `MemoryInlineBookkeepingPill`, `MemoryInlineAttribution`,
 *   `MemoryInlineDreamApprovalCard`, one-click Save-as-Memory (`MemoryInlineDistillModal`)
 * - Zero duplicate steer input (single unified `ZCodeComposer` handles Steer / Queue / Edit / Modes).
 */
import {
  cleanup,
  computed,
  createMotion,
  effect,
  type JSX,
  keymap,
  linkedSignal,
  List,
  type ListRef,
  reduceMotion,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button, type TextViewRange } from "nsh/base";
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
import {
  activeRouteParams,
  activeSpaceId,
  currentUser,
  navigate,
  pushToast,
  windowActive,
  windowWidth,
} from "../../lib/store";
import type { ApprovalItem, ChatMessage } from "../../lib/types";
import { ToneBadge, ToneButton, ToneIcon, ToneTooltip } from "../../ui";
import {
  type FdbUriRef,
  formatQuotedMessage,
  MessageActionBar,
  MessageRichBody,
  SettledApprovalGroupRow,
} from "../bots/MessageRichBlocks";
import { formatChatMessageTime, parseDiffLineStatsByFile } from "./agentConvIsolation";
import {
  type AgentWorkbenchStore,
  type CompactionRecord,
  isCompactionMessage,
} from "./agentState";
import { AskUserQuestionCard } from "./AskUserQuestionCard";
import { ChatEmptyHero, type QuickPromptItem } from "./ChatEmptyHero";
import { extractFileLinksFromText } from "./chatFileLinks";
import {
  extractFdbResourceRefs,
  getChatSlashCommands,
} from "./chatWorkspaceRefs";
import { clearComposerDraft } from "./composerDraftStore";
import { CompactionDivider } from "./CompactionDivider";
import {
  createConversationFindIndex,
  reanchorFindCursor,
} from "./conversationFind";
import { ConversationFindBar } from "./ConversationFindBar";
import { HitlApprovalCard } from "./HitlApprovalCard";
import { MessageEditCard } from "./MessageEditCard";
import {
  AGENT_MOTION,
  animateAgentLayout,
  createTtftBreathSpec,
  G2,
  resolveMotionStyle,
} from "./motionPresets";
import { ReasoningBlock } from "./ReasoningBlock";
import { ScrollToBottomPill } from "./ScrollToBottomPill";
import type { ComposerSlashCommand } from "./SlashCommandPopover";
import { StreamRecoveryBanner } from "./StreamRecoveryBanner";
import { StreamStatusStrip } from "./StreamStatusStrip";
import { TimelineMarkerDivider } from "./TimelineMarkerDivider";
import { ToolGroupBlock } from "./ToolGroupBlock";
import { TurnFileSummaryCard } from "./TurnFileSummaryCard";
import { type TurnNavigatorEntry, TurnNavigatorRail } from "./TurnNavigatorRail";
import {
  type ComposerMentionOption,
  type ComposerQuoteRef,
  ZCodeComposer,
} from "./ZCodeComposer";
import {
  chatToolCallsToUnifiedSteps,
  collapseAdjacentSettledApprovals,
  createInitialStreamScrollFollowState,
  createSeenMotionGate,
  formatApprovalPayloadWithRedaction,
  formatApprovalPresentation,
  mapApprovalStatusToOutcome,
  reduceStreamingExitState,
  resolveStreamScrollFollowState,
  type SeenMotionGate,
  type SettledApprovalSummaryItem,
  STREAM_COLLAPSE_EXIT_MS,
  type StreamingExitState,
  type StreamScrollFollowState,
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
  if (!decision.animate || reduceMotion()) return {};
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

function StreamWaitingRow(): JSX.Element {
  const breath = createMotion();

  effect(() => {
    if (windowActive() && !reduceMotion()) {
      void breath.play(createTtftBreathSpec(1400));
    } else {
      breath.stop();
    }
  });

  return (
    <View
      testID="agent-ttft-waiting"
      class="min-h-[26px] flex-row items-center gap-2 py-0.5"
    >
      <View
        style={breath.style}
        class="w-4 h-4 rounded-full bg-tint-strong items-center justify-center shrink-0"
      >
        <View class="w-1.5 h-1.5 rounded-full bg-foreground" />
      </View>
      <Text class="text-sm text-ink-secondary">{t("agent.reasoning.thinking")}</Text>
    </View>
  );
}

const formatMessageTime = formatChatMessageTime;

function resolveCompactionMetadata(
  msg: ChatMessage,
  record: CompactionRecord | undefined,
): { compactedCount: number; summary: string; createdAt: string } {
  if (record) return { compactedCount: record.compactedCount, summary: record.summary, createdAt: record.createdAt };
  const meta = msg.metadata;
  const rawCount = Number(meta?.compactedCount ?? meta?.compacted_count ?? 0);
  const compactedCount = Number.isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0;
  const summary =
    typeof meta?.summary === "string"
      ? meta.summary
      : msg.content.replace(/<!--\s*fdb:compaction[\s\S]*?-->/g, "").trim();
  const createdAt =
    typeof meta?.createdAt === "string" ? meta.createdAt : typeof meta?.created_at === "string" ? meta.created_at : msg.created_at;
  return { compactedCount, summary, createdAt };
}

function MessageRow(props: {
  message: ChatMessage;
  motionGate: SeenMotionGate;
  isAtBottom: boolean;
  compactionRecord?: CompactionRecord;
  editing: boolean;
  isLive: boolean;
  isLastAssistant: boolean;
  busy: boolean;
  repoRoot: string;
  checkpointId?: string | null;
  changedFiles?: { path: string; added: number; deleted: number }[];
  searchMatches?: TextViewRange[];
  currentSearchMatch?: number | null;
  onQuote: (quote: ComposerQuoteRef) => void;
  onDistillMemory: (msg: ChatMessage) => void;
  onOpenFdbUri: (ref: FdbUriRef) => void;
  onStartEdit: (messageId: string) => void;
  onCancelEdit: () => void;
  onConfirmEdit: (messageId: string, nextContent: string) => void | Promise<void>;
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
}): JSX.Element {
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
  const fileLinks = computed(() =>
    isUser() ? [] : extractFileLinksFromText(props.message.content ?? ""),
  );
  const compactionMeta = () =>
    resolveCompactionMetadata(props.message, props.compactionRecord);

  return (
    <If
      when={isCompaction()}
      else={
        <View
          testID={`agent-msg-${props.message.id}`}
          style={rowMotionStyle}
          class={`group w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"}`}
        >
          <If
            when={isUser() && props.editing}
            else={
              <View
                style={G2}
                class={`gap-2 ${
                  isUser()
                    ? "max-w-[85%] rounded-lg px-3.5 py-2.5 bg-chat-user"
                    : "max-w-full w-full px-1 py-1.5 bg-chat-agent"
                }`}
              >
                <If when={waitingForFirstToken()}>
                  <StreamWaitingRow />
                </If>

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
                    steps={chatToolCallsToUnifiedSteps(splitTools().regular, props.isLive)}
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
                          class="px-2 py-0.5 rounded-sm bg-tint-field hover:bg-tint-strong flex-row items-center gap-1"
                        >
                          <ToneIcon name="file-text" size={11} class="tint-cobalt shrink-0" />
                          <Text class="text-xs font-mono text-cobalt">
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

          <If
            when={
              !props.editing &&
              !props.message.streaming &&
              Boolean(props.message.content.trim())
            }
          >
            <MessageActionBar
              content={props.message.content}
              timestamp={formatMessageTime(props.message.created_at)}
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

export function ChatStreamPane(props: ChatStreamPaneProps): JSX.Element {
  const scrollFollow = signal<StreamScrollFollowState>(createInitialStreamScrollFollowState());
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
  const findOpen = signal(false);
  const findQuery = signal("");
  const findCursor = signal(-1);
  const activeTurnNavId = signal<string | null>(null);
  const draftClearNonce = signal(0);

  const motionGate = createSeenMotionGate();
  let exitTimer: ReturnType<typeof setTimeout> | null = null;
  let listRef: ListRef | null = null;
  let findAnchor: { messageId: string; matchIdx: number } | null = null;
  let scrollMeasureTimer: ReturnType<typeof setTimeout> | null = null;
  let lastConvForScroll = "";
  const findIndex = createConversationFindIndex();
  let lastSeenMessageCount = 0;

  // Bind ⌘F in-chat find cleanly (cleaned up on unmount)
  const unbindFindKey = keymap.bind(
    "mod+f",
    () => {
      findOpen.set(true);
    },
    { when: "always" },
  );

  cleanup(() => {
    if (exitTimer !== null) clearTimeout(exitTimer);
    unbindFindKey();
    if (scrollMeasureTimer) {
      clearTimeout(scrollMeasureTimer);
      scrollMeasureTimer = null;
    }
    findIndex.clear();
  });

  const diffLineStatsByFile = computed(() => parseDiffLineStatsByFile(props.store.diffPatch()));

  const resolveChangedFilesForMessage = (msgId: string) => {
    const ckpt = props.store.turnCheckpoints()[msgId];
    if (!ckpt || ckpt.files.length === 0) return undefined;
    const statsByFile = diffLineStatsByFile();
    return ckpt.files.map((file) => {
      if (file.added > 0 || file.deleted > 0) return file;
      const parsed = statsByFile.get(file.path);
      if (!parsed) return file;
      return { path: file.path, added: parsed.added, deleted: parsed.deleted };
    });
  };

  // Track conversation switches: seed motion gate and restore scroll position
  effect(() => {
    const convId = props.store.activeConversationId();
    if (convId === lastConvForScroll) return;
    lastConvForScroll = convId;
    motionGate.clear();
    const msgs = props.store.messages();
    motionGate.seed(msgs.map((m) => m.id));
    lastSeenMessageCount = msgs.length;
    props.store.setStreamAwayFromBottom(false);
    queueMicrotask(() => {
      scrollFollow.set(createInitialStreamScrollFollowState());
    });

    const saved = props.store.getScrollPosition(convId);
    if (saved && !saved.atBottom && listRef) {
      queueMicrotask(() => {
        listRef?.scrollToIndex({
          index: saved.index,
          viewOffset: -saved.offset,
          animated: false,
        });
      });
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

  // Track unread count when new messages arrive while scrolled up
  effect(() => {
    const count = props.store.messages().length;
    if (count > lastSeenMessageCount) {
      const delta = count - lastSeenMessageCount;
      queueMicrotask(() => {
        scrollFollow.update((prev) =>
          resolveStreamScrollFollowState(prev, { type: "new_content", count: delta }),
        );
      });
    }
    lastSeenMessageCount = count;
  });

  // 1s streaming elapsed ticker with strict interval teardown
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

  const findSnapshot = computed(() => {
    if (!findOpen() || !findQuery().trim()) {
      return findIndex.query([], "");
    }
    return findIndex.query(props.store.messages(), findQuery());
  });

  const effectiveFindCursor = computed<number>(() => {
    const snap = findSnapshot();
    const nextIdx = reanchorFindCursor(snap.matches, findAnchor, findCursor());
    const active = nextIdx >= 0 ? snap.matches[nextIdx] : null;
    findAnchor = active ? { messageId: active.messageId, matchIdx: active.matchIdx } : null;
    return nextIdx;
  });

  const scrollToMessageId = (messageId: string) => {
    const inverted = props.store.invertedMessages();
    const idx = inverted.findIndex((m) => m.id === messageId);
    if (idx >= 0 && listRef) {
      activeTurnNavId.set(messageId);
      listRef.scrollToIndex({ index: idx, animated: true });
    }
  };

  const stepFindMatch = (delta: 1 | -1) => {
    const matches = findSnapshot().matches;
    if (matches.length === 0) return;
    const baseIdx = effectiveFindCursor();
    const nextIdx = (baseIdx + delta + matches.length) % matches.length;
    const hit = matches[nextIdx];
    findCursor.set(nextIdx);
    findAnchor = hit ? { messageId: hit.messageId, matchIdx: hit.matchIdx } : null;
    if (hit) scrollToMessageId(hit.messageId);
  };

  effect(() => {
    if (!findOpen() || !findQuery().trim()) return;
    const matches = findSnapshot().matches;
    const idx = effectiveFindCursor();
    const hit = idx >= 0 ? matches[idx] : matches[0];
    if (hit) {
      queueMicrotask(() => scrollToMessageId(hit.messageId));
    }
  });

  const turnNavEntries = computed<TurnNavigatorEntry[]>(() => {
    const entries: TurnNavigatorEntry[] = [];
    for (const msg of props.store.messages()) {
      if (msg.role !== "user" || isCompactionMessage(msg)) continue;
      const excerpt = msg.content.replace(/\s+/g, " ").trim().slice(0, 42);
      entries.push({
        messageId: msg.id,
        index: entries.length,
        excerpt: excerpt || t("common.newConversation"),
      });
    }
    return entries;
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

  const composerDraftKey = computed<string>(() => {
    const convId = props.store.activeConversationId() || "new";
    const nonce = draftClearNonce();
    return nonce > 0 ? `${convId}:clr:${nonce}` : convId;
  });

  const inlineApprovalIds = computed<Set<string>>(() => {
    const ids = new Set<string>();
    for (const m of props.store.messages()) {
      if (m.approval?.id) ids.add(m.approval.id);
      if (m.dream_batch_approval?.approval_id) ids.add(m.dream_batch_approval.approval_id);
    }
    return ids;
  });
  const pendingPermissionsOnly = computed(() =>
    props.store.pendingPermissions().filter((p) => p.status === "pending" || p.status === "submitting"),
  );
  const pendingServerApprovalsOnly = computed(() => {
    const activeConv = props.store.activeConversationId();
    const inlineIds = inlineApprovalIds();
    return props.store
      .serverApprovals()
      .filter(
        (a) =>
          a.status === "pending" &&
          (!a.conversation_id || !activeConv || a.conversation_id === activeConv) &&
          !inlineIds.has(a.id),
      );
  });
  const pendingQuestionsOnly = computed(() =>
    props.store.pendingQuestions().filter((q) => q.status === "pending"),
  );
  const totalPendingApprovals = computed(
    () => pendingPermissionsOnly().length + pendingServerApprovalsOnly().length,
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
    scrollFollow.set(createInitialStreamScrollFollowState());
    props.store.setStreamAwayFromBottom(false);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.store.sendPrompt(payload);
  };

  const handleConfirmEdit = async (messageId: string, nextContent: string) => {
    editingMessageId.set(null);
    scrollFollow.set(createInitialStreamScrollFollowState());
    props.store.setStreamAwayFromBottom(false);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.store.editMessageAndResend(messageId, nextContent);
  };

  const handleRegenerate = async (assistantMessageId: string) => {
    editingMessageId.set(null);
    scrollFollow.set(createInitialStreamScrollFollowState());
    props.store.setStreamAwayFromBottom(false);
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
          props.store.openDynamicTabs.update((tabs) =>
            tabs.includes("preview") ? tabs : [...tabs, "preview"],
          );
          props.store.inspectorTab.set("preview");
          props.store.inspectorOpen.set(true);
        }
        return;
      }
      case "clear": {
        const convId = props.store.activeConversationId() || "new";
        void clearComposerDraft(convId);
        props.store.setActiveDraft("");
        props.store.clearAttachments();
        draftClearNonce.update((n) => n + 1);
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
    runId?: string,
    totalProposalCount?: number,
  ) => {
    try {
      const updated = await apiClient.decideDreamBatchApproval(
        approvalId,
        decision,
        selectedProposalIds,
        { spaceId: activeSpaceId(), runId, totalProposalCount },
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
  const isWideForRail = () => windowWidth() >= 1120;

  return (
    <View class="flex-1 bg-background flex-col min-w-[360px]">
      {/* Single 52px Chat Header */}
      <View class="h-[52px] px-5 flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <Text testID="agent-chat-title" class="text-base font-semibold text-foreground truncate">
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
            testID="agent-open-runtime-btn"
            accessibilityLabel={t("settings.runtime.inspect")}
            tooltip={<ToneTooltip label={t("settings.runtime.title")} placement="bottom" />}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => void props.store.openRuntimeInspector()}
            class="h-7 px-2 rounded-sm hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
          >
            <ToneIcon name="cpu" size={13} class="tint-ink-secondary" />
            <Text class="text-xs text-ink-secondary">{t("settings.runtime.inspect")}</Text>
          </Button>
          <Button
            testID="agent-open-diag-btn"
            accessibilityLabel={t("settings.diag.title")}
            tooltip={<ToneTooltip label={t("settings.diag.title")} placement="bottom" />}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => props.store.openDiagnosticsInspector()}
            class="w-7 h-7 rounded-sm hover:bg-tint-field active:scale-[0.97] items-center justify-center"
          >
            <ToneIcon name="layers" size={13} class="tint-ink-secondary" />
          </Button>
          <Button
            testID="agent-export-markdown-btn"
            accessibilityLabel={t("agent.header.exportMarkdown")}
            tooltip={<ToneTooltip label={t("agent.header.exportMarkdown")} placement="bottom" />}
            style={resolveMotionStyle(AGENT_MOTION.press)}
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
            style={resolveMotionStyle(AGENT_MOTION.press)}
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

      {/* Stale Runtime Config Epoch Banner (ZC-32) */}
      <If when={props.store.staleConfigEpoch() !== null}>
        <View class="items-center px-5 pb-2 shrink-0">
          <View
            testID="agent-config-epoch-banner"
            style={G2}
            class="w-full max-w-[780px] rounded-md bg-warning/12 px-3 py-2 flex-row items-center justify-between gap-2 flex-wrap"
          >
            <Text class="text-xs text-foreground">
              {t("settings.runtime.configChangedBanner", {
                epoch: props.store.staleConfigEpoch() ?? 1,
              })}
            </Text>
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("settings.runtime.reconnectAction")}
              testID="agent-config-reconnect-btn"
              onPress={() => void props.store.reconnectForConfigEpoch()}
            />
          </View>
        </View>
      </If>

      {/* In-Chat ⌘F Find Bar (ZC-33) */}
      <View class="px-5 shrink-0">
        <ConversationFindBar
          open={findOpen()}
          query={findQuery()}
          currentIndex={effectiveFindCursor()}
          totalMatches={findSnapshot().matches.length}
          onQueryChange={(q) => findQuery.set(q)}
          onPrev={() => stepFindMatch(-1)}
          onNext={() => stepFindMatch(1)}
          onClose={() => {
            findOpen.set(false);
            findQuery.set("");
            findCursor.set(-1);
            findAnchor = null;
          }}
        />
      </View>

      {/* Centered Reading Column: Empty Hero OR Inverted Streaming List + Turn Navigator Rail */}
      <View class="flex-1 min-h-0 flex-row">
        <View class="flex-1 min-h-0 items-center relative overflow-hidden">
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
              <If when={Boolean(props.store.hasMoreMessages?.())}>
                <View class="items-center pt-1 pb-0.5 shrink-0">
                  <Button
                    testID="agent-load-older-messages"
                    disabled={Boolean(props.store.loadingOlderMessages?.())}
                    onPress={() => void props.store.loadOlderMessages?.()}
                    class="px-3 py-1 rounded-full bg-tint-field hover:bg-tint-strong"
                  >
                    <Text class="text-xs text-ink-secondary">
                      {props.store.loadingOlderMessages?.()
                        ? resolvedLocale() === "en"
                          ? "Loading…"
                          : "加载中…"
                        : resolvedLocale() === "en"
                          ? "Load earlier messages"
                          : "加载更早消息"}
                    </Text>
                  </Button>
                </View>
              </If>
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
                  const next = resolveStreamScrollFollowState(scrollFollow(), {
                    type: "scroll",
                    offsetY: ev.offset.y,
                  });
                  scrollFollow.set(next);
                  props.store.setStreamAwayFromBottom(!next.following);

                  // Persist exact scroll position via native `measureScrollPosition`
                  const convId = props.store.activeConversationId();
                  if (convId && listRef && typeof listRef.measureScrollPosition === "function") {
                    if (scrollMeasureTimer) clearTimeout(scrollMeasureTimer);
                    scrollMeasureTimer = setTimeout(() => {
                      scrollMeasureTimer = null;
                      void listRef
                        ?.measureScrollPosition()
                        .then((measured) => {
                          if (!measured) return;
                          props.store.saveScrollPosition(convId, {
                            index: measured.index,
                            offset: measured.offset,
                            atBottom: scrollFollow().following,
                          });
                        })
                        .catch(() => undefined);
                    }, 180);
                  }
                }}
              >
                {(item) => {
                  const isLive = () => Boolean(item().streaming);
                  const msgMarkers = () =>
                    props.store.timelineMarkers().filter((mk) => mk.afterMessageId === item().id);
                  const ckpt = () => props.store.turnCheckpoints()[item().id];
                  const msgMatches = () => findSnapshot().matchesByMessage.get(item().id);
                  const currentMatchInMsg = () => {
                    const idx = effectiveFindCursor();
                    if (idx < 0) return null;
                    const hit = findSnapshot().matches[idx];
                    return hit && hit.messageId === item().id ? hit.matchIdx : null;
                  };

                  return (
                    <View class="w-full">
                      <MessageRow
                        message={item()}
                        motionGate={motionGate}
                        isAtBottom={scrollFollow().following}
                        compactionRecord={compactionsById().get(item().id)}
                        editing={editingMessageId() === item().id}
                        isLive={isLive()}
                        isLastAssistant={lastAssistantMessageId() === item().id}
                        busy={props.store.streaming()}
                        repoRoot={props.store.repoRoot()}
                        checkpointId={ckpt()?.checkpointId}
                        changedFiles={resolveChangedFilesForMessage(item().id)}
                        searchMatches={msgMatches()}
                        currentSearchMatch={currentMatchInMsg()}
                        onQuote={(q) => quotedMessage.set(q)}
                        onDistillMemory={(msg) =>
                          distillSuggestion.set(
                            suggestMemoryFromMessage({
                              content: msg.content,
                              spaceId: activeSpaceId(),
                              conversationId:
                                msg.conversation_id || props.store.activeConversationId(),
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
                        onOpenFile={(relPath, line, endLine) =>
                          props.store.openFilePreview(relPath, line, endLine)
                        }
                        onOpenBackgroundTask={(taskId) => props.store.openBackgroundTask(taskId)}
                        onInspectSubagent={(step) => props.store.openSubagentInspector(step)}
                        onSendToTerminal={(code) => props.store.sendCodeToTerminal(code)}
                        onSaveAsPage={(code, lang) => void props.store.saveCodeAsPage(code, lang)}
                        onRolledBack={() => void props.store.loadDiff(null, null)}
                      />
                      <Each of={msgMarkers()} key={(mk) => mk.id}>
                        {(mk) => (
                          <TimelineMarkerDivider
                            kind={mk().kind}
                            label={mk().label}
                            timestamp={mk().timestamp}
                            testID={`timeline-marker-${mk().id}`}
                          />
                        )}
                      </Each>
                    </View>
                  );
                }}
              </List>
            </View>
          </If>

          {/* Shared ScrollToBottomPill (ZC-02) */}
          <ScrollToBottomPill
            visible={!scrollFollow().following && !findOpen()}
            streaming={props.store.streaming()}
            unreadCount={scrollFollow().unreadCount}
            onPress={() => {
              scrollFollow.set(
                resolveStreamScrollFollowState(scrollFollow(), { type: "jump_to_bottom" }),
              );
              props.store.setStreamAwayFromBottom(false);
              listRef?.scrollToOffset({ offset: 0, animated: true });
            }}
          />
        </View>

        <If when={isWideForRail()}>
          <TurnNavigatorRail
            turns={turnNavEntries()}
            activeMessageId={activeTurnNavId()}
            onSelectTurn={scrollToMessageId}
          />
        </If>
      </View>

      {/* SSE Disconnect & 429 / Auth / Quota Recovery Banner (ZC-29) */}
      <If
        when={
          props.store.sseConnectionState() !== "connected" ||
          Boolean(props.store.streamError())
        }
      >
        <View class="items-center px-5 pb-2 shrink-0">
          <View class="w-full max-w-[780px]">
            <StreamRecoveryBanner
              connectionState={props.store.sseConnectionState()}
              reconnectAttempt={props.store.sseReconnectAttempt()}
              error={props.store.streamError()}
              hasBackupModel={props.store.gatewayModels().length > 1}
              onRetryTurn={() => void props.store.retryLastTurn()}
              onContinuePartial={() => void props.store.continuePartialReply()}
              onSwitchModel={() => {
                props.store.switchToBackupModel();
              }}
              onOpenProviders={() => navigate("settings", { settingsSection: "ai" })}
              onDismiss={() => props.store.streamError.set(null)}
            />
          </View>
        </View>
      </If>

      {/* Pending & Settled Inline HITL Approvals, Dream Batch Approvals & AskUserQuestion Cards */}
      <If
        when={
          totalPendingApprovals() > 0 ||
          collapsedSettledApprovals().length > 0
        }
      >
        <View class="items-center px-5 pb-2 shrink-0">
          <View class="w-full max-w-[780px] gap-1.5">
            <If when={totalPendingApprovals() > 1}>
              <View class="flex-row items-center justify-between px-1">
                <Text class="text-xs font-medium text-ink-secondary tabular-nums">
                  {resolvedLocale() === "en"
                    ? `${totalPendingApprovals()} pending approvals`
                    : `${totalPendingApprovals()} 项待审批操作`}
                </Text>
              </View>
            </If>
            <Scroll
              class={
                totalPendingApprovals() > 1 || pendingQuestionsOnly().length > 0
                  ? "max-h-[188px]"
                  : ""
              }
              contentClass="gap-2"
            >
              <Each
                of={collapsedSettledApprovals()}
                key={(e) => (e.kind === "group" ? e.id : e.item.id)}
              >
                {(entry) => <SettledApprovalGroupRow entry={entry()} />}
              </Each>

              <Each of={pendingPermissionsOnly()} key={(p) => p.requestId}>
                {(perm, idx) => {
                  const pres = () =>
                    formatApprovalPresentation({
                      title: perm().title,
                      toolName: perm().toolName,
                      payloadPreview: perm().payloadPreview,
                    });
                  const redactedDetail = () =>
                    formatApprovalPayloadWithRedaction(perm().payloadPreview)?.text ??
                    pres().payloadPreview;
                  const cardStatus = (): "pending" | "approved" | "rejected" => {
                    if (perm().status === "deny") return "rejected";
                    if (perm().status === "approve_once" || perm().status === "allow_workspace") {
                      return "approved";
                    }
                    return "pending";
                  };
                  const settledLabel = () => {
                    if (perm().status === "approve_once") return t("agent.perm.approvedOnce");
                    if (perm().status === "allow_workspace") return t("agent.perm.allowedWorkspace");
                    if (perm().status === "deny") return t("agent.perm.denied");
                    return undefined;
                  };
                  return (
                    <HitlApprovalCard
                      approvalId={perm().requestId}
                      title={pres().title}
                      detail={redactedDetail()}
                      toolCode={pres().toolCode}
                      riskLevel={perm().riskLevel}
                      status={cardStatus()}
                      submitting={perm().status === "submitting"}
                      error={perm().error}
                      settledLabel={settledLabel()}
                      enableShortcuts={idx() === 0}
                      isLive={perm().isLive}
                      onDecision={(decision, note) => {
                        const mapped =
                          decision === "approve"
                            ? "approve_once"
                            : decision === "allow_workspace"
                              ? "allow_workspace"
                              : "deny";
                        void props.store.respondPermission(perm().requestId, mapped, note);
                      }}
                    />
                  );
                }}
              </Each>

              <Each of={pendingServerApprovalsOnly()} key={(a) => a.id}>
                {(approval, idx) => {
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
                          showAllowWorkspace={false}
                          enableShortcuts={pendingPermissionsOnly().length === 0 && idx() === 0}
                          isLive={true}
                          onDecision={(decision) => {
                            void props.store.decideServerApproval(
                              approval(),
                              decision === "reject" ? "rejected" : "approved",
                            );
                          }}
                        />
                      }
                    >
                      <MemoryInlineDreamApprovalCard
                        batch={dreamBatch()!}
                        onDecide={handleDreamBatchDecide}
                      />
                    </If>
                  );
                }}
              </Each>
            </Scroll>
          </View>
        </View>
      </If>

      {/* AskUserQuestion Cards in dedicated bounded scroll container */}
      <If when={pendingQuestionsOnly().length > 0}>
        <View class="items-center px-5 pb-2 shrink-0">
          <View class="w-full max-w-[780px]">
            <Scroll class="max-h-[260px]" contentClass="gap-2">
              <Each of={pendingQuestionsOnly()} key={(q) => q.requestId}>
                {(req) => (
                  <AskUserQuestionCard
                    request={req()}
                    isLive={true}
                    onSubmit={(reqId, answers) =>
                      void props.store.submitQuestionAnswer(reqId, answers)
                    }
                  />
                )}
              </Each>
            </Scroll>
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

      {/* Unified Single-Box ZCodeComposer (zero duplicate steer input per ZC-06) */}
      <ZCodeComposer
        testIDPrefix="agent"
        modelTriggerTestID="agent-engine-trigger"
        modelPickerTestID="agent-engine-picker"
        stopBtnTestID="agent-cancel-btn"
        placeholder={t("agent.composerPlaceholder")}
        accessibilityLabel={t("agent.composerA11y")}
        initialText={
          props.store.messages().length === 0 ? (activeRouteParams().initialPrompt ?? "") : ""
        }
        draftKey={composerDraftKey()}
        onDraftChange={(text) => {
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
        permissionMode={props.store.permissionMode()}
        onPermissionModeChange={(mode) => props.store.setPermissionMode(mode)}
        contextUsedTokens={props.store.contextUsedTokens()}
        contextWindow={props.store.selectedModel()?.context_window ?? 0}
        onCompactContext={() => void props.store.compactContext()}
        onClearConversation={() => void props.store.createNewThread()}
        onOpenProviderSettings={() => navigate("settings", { settingsSection: "ai" })}
        onOpenRuntimeInspector={() => void props.store.openRuntimeInspector()}
        queuedMessages={props.store.queuedMessages()}
        queuePaused={props.store.queuePaused()}
        onToggleQueuePaused={() => props.store.toggleQueuePaused()}
        onQueueReorder={(from, to) => props.store.reorderQueuedMessage(from, to)}
        onQueueRemove={(id) => props.store.removeQueuedMessage(id)}
        onQueueEdit={(id, text) => props.store.editQueuedMessage(id, text)}
        onQueuePromote={(id) => props.store.promoteQueuedMessage(id)}
        quotedMessage={quotedMessage()}
        editingMessage={
          props.store.editingMessage()
            ? {
                id: props.store.editingMessage()!.id,
                text: props.store.editingMessage()!.content,
              }
            : null
        }
        onCancelEditMessage={() => props.store.cancelEditMessage()}
        onSubmitEditMessage={(_id, text) => void props.store.submitEditedMessage(text)}
        attachments={props.store.attachments()}
        repoRoot={props.store.repoRoot()}
        mentionOptions={mentionOptions()}
        autoMentionTrigger={true}
        slashCommands={slashCommands()}
        onExecuteSlashCommand={(cmd, args) => void handleExecuteSlashCommand(cmd, args)}
        onPickAttachment={() => void props.store.pickAndAttachLocalFile()}
        onAddAttachmentPaths={(paths) => props.store.addAttachmentPaths(paths)}
        onAddAttachmentFiles={(files) => props.store.addAttachmentFiles(files)}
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
        onSteer={
          props.store.activeRunId()
            ? (text) => void props.store.steerActiveRun(text)
            : undefined
        }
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
