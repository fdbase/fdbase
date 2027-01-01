/**
 * ChatStreamPane — Upgraded centered chat canvas (`core.chat`) (`ZC-02`, `04`, `05`, `06`, `07`,
 * `14`, `15`, `16`, `17`, `18`, `19`, `25`, `26`, `29`, `32`, `33`):
 * - Unified single-box `ZCodeComposer` (duplicate `agent-steer-input` removed; wires `onSteer`,
 *   `planMode`/`permissionMode`, `spaceSkills`, `ContextUsagePopover`, `ComposerQueuePanel`,
 *   `local_file` `@mention` with Git-changed priority, `onAddAttachments`, `onCompact`)
 * - Scroll-Aware follow reconciler (`resolveStreamScrollFollowState`), `ScrollToBottomPill`,
 *   `ListRef.measureScrollPosition()` per-conversation restore, `seenMessageIds` live-only anti-replay
 * - TTFT height-locked `StreamWaitingRow`, `TimelineMarkerDivider`, `TurnFileSummaryCard`,
 *   `StreamRecoveryBanner`, unified `HitlApprovalCard`, `AskUserQuestionCard`, wide-screen
 *   `TurnNavigatorRail`, and `⌘F` `ConversationFindBar` (`TextView searchMatches/currentSearchMatch`)
 * - Native `onFileDragEnter/Leave/Drop` counter-based full-pane Dropzone (files/dirs/links)
 * - Subtle `configEpoch` reconnect micro-banner linking to `EffectiveRuntimePane`
 * - Zero Emoji, minimum `text-xs` (>=12px), zero hardcoded Chinese, fill-only surfaces.
 */
import {
  cleanup,
  computed,
  effect,
  type JSX,
  linkedSignal,
  List,
  type ListRef,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { Button, TextView } from "nsh/base";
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
import { workbenchCommandEvent } from "../../lib/shortcuts";
import {
  activeRouteParams,
  activeSpaceId,
  navigate,
  pushToast,
  typographyPrefs,
} from "../../lib/store";
import type {
  ApprovalItem,
  ChatMessage,
  SkillSummary,
} from "../../lib/types";
import {
  buildToneMarkdownClasses,
  buildToneMarkdownStyles,
  FileTypeIcon,
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneTooltip,
} from "../../ui";
import {
  type FdbUriRef,
  formatQuotedMessage,
  MessageActionBar,
  MessageRichBody,
} from "../bots/MessageRichBlocks";
import {
  type AgentAttachmentItem,
  type AgentWorkbenchStore,
  type CompactionRecord,
  isCompactionMessage,
  type PermissionDecision,
} from "./agentState";
import {
  AskUserQuestionCard,
  type AskUserQuestionAnswers,
  type AskUserQuestionItem,
} from "./AskUserQuestionCard";
import { ChatEmptyHero, type QuickPromptItem } from "./ChatEmptyHero";
import {
  extractChatFileLinks,
  formatChatFileLinkLabel,
  type ParsedChatFileLink,
} from "./chatFileLinks";
import {
  buildLocalFileMentionCandidates,
  extractFdbResourceRefs,
  getChatSlashCommands,
} from "./chatWorkspaceRefs";
import {
  type ComposerAttachmentItem,
  inferAttachmentKind,
  MAX_COMPOSER_ATTACHMENTS,
  normalizeAttachmentMimeType,
  parseFileUriToNameAndPath,
} from "./composerAttachments";
import {
  promoteQueuedMessage,
  type QueuePauseReason,
  reorderQueuedMessage,
  updateQueuedMessageText,
} from "./ComposerQueuePanel";
import {
  type ConversationFindAnchor,
  type ConversationFindSnapshot,
  createConversationFindEngine,
  type TextMatchRange,
} from "./conversationFind";
import { ConversationFindBar } from "./ConversationFindBar";
import {
  fromHarnessPermission,
  fromServerApproval,
  HitlApprovalCard,
  type HitlDecision,
} from "./HitlApprovalCard";
import { MessageEditCard } from "./MessageEditCard";
import type { ExecutionPermissionMode } from "./ModeSwitchPopover";
import {
  animateAgentLayout,
  createMessageEnterMotion,
  createSeenMessageIds,
} from "./motionPresets";
import { ReasoningBlock } from "./ReasoningBlock";
import { ScrollToBottomPill, StreamWaitingRow } from "./ScrollToBottomPill";
import type { ComposerSlashCommand } from "./SlashCommandPopover";
import {
  StreamRecoveryBanner,
  type StreamErrorInfo,
} from "./StreamRecoveryBanner";
import { StreamStatusStrip } from "./StreamStatusStrip";
import {
  type TimelineMarkerData,
  TimelineMarkerDivider,
  type TimelineMarkerKind,
} from "./TimelineMarkerDivider";
import { ToolGroupBlock } from "./ToolGroupBlock";
import {
  classifyRewindPreflight,
  type RewindPreflightResult,
  type TurnChangedFile,
  TurnFileSummaryCard,
} from "./TurnFileSummaryCard";
import {
  type TurnNavigatorItem,
  TurnNavigatorRail,
} from "./TurnNavigatorRail";
import {
  type ComposerMentionOption,
  type ComposerQuoteRef,
  ZCodeComposer,
} from "./ZCodeComposer";
import {
  chatToolCallsToUnifiedSteps,
  resolveStreamScrollFollowState,
  type UnifiedToolStep,
} from "./zcodeChatModel";

export interface PendingAskUserQuestion {
  requestId: string;
  conversationId?: string;
  questions: AskUserQuestionItem[];
  status?: "pending" | "submitted" | "auto_continued";
}

export interface ChatStreamPaneProps {
  store: AgentWorkbenchStore;
  onRequestSearchFocus?: () => void;
  onInspectFile?: (path: string, line?: number, endLine?: number) => void;
  onOpenDiffInspector?: (path?: string, line?: number) => void;
  onInspectSubagent?: (step: UnifiedToolStep) => void;
  onInsertToTerminal?: (command: string) => void;
  onSaveAsPage?: (code: string, language: string) => void | Promise<void>;
  onOpenEffectiveRuntime?: () => void;
  onOpenDiagnostics?: () => void;
}

type ExtendedChatStore = AgentWorkbenchStore & {
  setStreamFollowingBottom?: (following: boolean) => void;
  planMode?: () => boolean;
  setPlanMode?: (enabled: boolean) => void;
  permissionMode?: () => ExecutionPermissionMode;
  setPermissionMode?: (mode: ExecutionPermissionMode) => void;
  spaceSkills?: () => readonly Pick<SkillSummary, "id" | "slug" | "name" | "description" | "enabled">[];
  pendingQuestions?: () => readonly PendingAskUserQuestion[];
  respondAskUserQuestion?: (
    requestId: string,
    answers: AskUserQuestionAnswers,
    autoContinued?: boolean,
  ) => Promise<void>;
  streamError?: () => StreamErrorInfo | null;
  clearStreamError?: () => void;
  continueInterruptedStream?: () => Promise<void>;
  switchToFallbackModel?: () => void;
  fallbackModelLabel?: () => string | null;
  reconnectRequired?: () => boolean;
  reconnectActiveSession?: () => Promise<void>;
  queuePaused?: () => boolean;
  queuePauseReason?: () => QueuePauseReason | null;
  queuePromptClearConfirm?: () => boolean;
  moveQueuedUp?: (id: string) => void;
  moveQueuedDown?: (id: string) => void;
  promoteQueued?: (id: string) => void;
  steerQueued?: (id: string) => Promise<void>;
  editQueued?: (id: string, nextText: string) => void;
  pauseQueue?: () => void;
  resumeQueue?: () => void;
  clearQueued?: () => void;
  dismissQueueClearConfirm?: () => void;
  addAttachments?: (items: ComposerAttachmentItem[]) => void;
  retryAttachment?: (id: string) => Promise<void>;
  saveScrollPosition?: (convId: string, pos: { index: number; offset: number; atBottom: boolean }) => void;
  getScrollPosition?: (convId: string) => { index: number; offset: number; atBottom: boolean } | null;
  preflightTurnRewind?: (checkpointId: string) => Promise<RewindPreflightResult>;
  confirmTurnRewind?: (
    checkpointId: string,
    opts: { includeUnsafe: boolean; safePaths: string[]; unsafePaths: string[] },
  ) => Promise<void>;
  respondPermissionWithReason?: (
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ) => Promise<void>;
  decideServerApprovalWithReason?: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    reason?: string,
  ) => Promise<void>;
  contextInputTokens?: () => number;
  contextOutputTokens?: () => number;
  contextCacheReadTokens?: () => number;
  contextCacheHitRatePct?: () => number | null;
  compacting?: () => boolean;
};

interface SavedScrollSnapshot {
  index: number;
  offset: number;
  atBottom: boolean;
}

const MAX_SAVED_SCROLL_ENTRIES = 20;
const localScrollCache = new Map<string, SavedScrollSnapshot>();

function saveLocalScroll(convId: string, pos: SavedScrollSnapshot): void {
  if (!convId) return;
  localScrollCache.delete(convId);
  localScrollCache.set(convId, pos);
  if (localScrollCache.size > MAX_SAVED_SCROLL_ENTRIES) {
    const oldest = localScrollCache.keys().next().value;
    if (oldest) localScrollCache.delete(oldest);
  }
}

function formatMessageHHmm(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

function extractTimelineMarker(
  msg: ChatMessage,
  compactionRecord: CompactionRecord | undefined,
): TimelineMarkerData | null {
  if (isCompactionMessage(msg)) {
    const meta = msg.metadata;
    const rawCount = Number(
      compactionRecord?.compactedCount ?? meta?.compactedCount ?? meta?.compacted_count ?? 0,
    );
    const compactedCount = Number.isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0;
    const detail =
      compactionRecord?.summary ??
      (typeof meta?.summary === "string"
        ? meta.summary
        : msg.content.replace(/<!--\s*fdb:compaction[\s\S]*?-->/g, "").trim());
    const createdAt =
      compactionRecord?.createdAt ??
      (typeof meta?.createdAt === "string" ? meta.createdAt : msg.created_at);
    return {
      id: msg.id,
      kind: "compaction",
      compactedCount,
      detail: detail || null,
      createdAt,
    };
  }

  const rawMarker = msg.metadata?.marker as Partial<TimelineMarkerData> | undefined;
  const markerKind = (rawMarker?.kind ?? msg.metadata?.markerKind) as TimelineMarkerKind | undefined;
  if (
    markerKind === "compaction" ||
    markerKind === "model_change" ||
    markerKind === "worktree_created" ||
    markerKind === "worktree_merged" ||
    markerKind === "system"
  ) {
    return {
      id: rawMarker?.id ?? msg.id,
      kind: markerKind,
      label: rawMarker?.label ?? (msg.content.trim() || undefined),
      detail: rawMarker?.detail ?? null,
      compactedCount: rawMarker?.compactedCount,
      fromModel: rawMarker?.fromModel ?? null,
      toModel: rawMarker?.toModel ?? null,
      branch: rawMarker?.branch ?? null,
      worktreePath: rawMarker?.worktreePath ?? null,
      createdAt: rawMarker?.createdAt ?? msg.created_at,
    };
  }
  return null;
}

function extractTurnFileSummary(
  msg: ChatMessage,
): { files: TurnChangedFile[]; checkpointId: string | null } | null {
  const meta = msg.metadata;
  if (!meta) return null;
  const raw = (meta.changedFiles ?? meta.turnFiles ?? meta.fileSummary) as unknown;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const files: TurnChangedFile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<TurnChangedFile>;
    if (typeof obj.path !== "string" || !obj.path.trim()) continue;
    files.push({
      path: obj.path,
      status: obj.status ?? "modified",
      addedLines: typeof obj.addedLines === "number" ? obj.addedLines : 0,
      deletedLines: typeof obj.deletedLines === "number" ? obj.deletedLines : 0,
      baselineHash: obj.baselineHash ?? null,
      expectedHash: obj.expectedHash ?? null,
      currentHash: obj.currentHash ?? null,
      ignored: Boolean(obj.ignored),
    });
  }
  if (files.length === 0) return null;
  const checkpointId =
    typeof meta.checkpointId === "string" && meta.checkpointId.trim()
      ? meta.checkpointId.trim()
      : null;
  return { files, checkpointId };
}

function extractMessageStreamError(msg: ChatMessage): StreamErrorInfo | null {
  const meta = msg.metadata;
  const direct = (msg as ChatMessage & { streamError?: StreamErrorInfo | null }).streamError;
  if (direct && typeof direct === "object" && "code" in direct) return direct;
  const fromMeta = meta?.streamError as StreamErrorInfo | undefined;
  if (fromMeta && typeof fromMeta === "object" && "code" in fromMeta) return fromMeta;
  return null;
}

function MessageRow(props: {
  message: ChatMessage;
  compactionRecord?: CompactionRecord;
  isLive: boolean;
  editing: boolean;
  isLastAssistant: boolean;
  busy: boolean;
  findMatches?: TextMatchRange[];
  activeFindMatchIndex?: number | null;
  fallbackModelLabel?: string | null;
  onQuote: (quote: ComposerQuoteRef) => void;
  onDistillMemory: (msg: ChatMessage) => void;
  onOpenFdbUri: (ref: FdbUriRef) => void;
  onInspectFile?: (path: string, line?: number, endLine?: number) => void;
  onOpenDiffInspector?: (path?: string, line?: number) => void;
  onInspectSubagent?: (step: UnifiedToolStep) => void;
  onInsertToTerminal?: (command: string) => void;
  onSaveAsPage?: (code: string, language: string) => void | Promise<void>;
  onStartEdit: (messageId: string) => void;
  onCancelEdit: () => void;
  onConfirmEdit: (messageId: string, nextContent: string) => void | Promise<void>;
  onRegenerate: (assistantMessageId: string) => void;
  onContinuePartial?: () => void;
  onSwitchFallbackModel?: () => void;
  onPreflightRewind?: (checkpointId: string) => Promise<RewindPreflightResult>;
  onConfirmRewind?: (
    checkpointId: string,
    opts: { includeUnsafe: boolean; safePaths: string[]; unsafePaths: string[] },
  ) => void | Promise<void>;
  onServerApproval: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    reason?: string,
  ) => void;
  onDreamBatchDecide: (
    approvalId: string,
    decision: "approved" | "rejected",
    selectedProposalIds: string[],
  ) => void | Promise<void>;
}): JSX.Element {
  const isUser = () => props.message.role === "user";
  const marker = () => extractTimelineMarker(props.message, props.compactionRecord);
  const motion = createMessageEnterMotion(props.isLive);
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
  const fileLinks = computed<ParsedChatFileLink[]>(() =>
    isUser() ? [] : extractChatFileLinks(props.message.content),
  );
  const turnFileSummary = () => extractTurnFileSummary(props.message);
  const msgStreamError = () => extractMessageStreamError(props.message);
  const isTtftWaiting = () =>
    !isUser() &&
    Boolean(props.message.streaming) &&
    !props.message.content.trim() &&
    !props.message.thinking?.trim() &&
    splitTools().regular.length === 0;
  const hasFindHighlights = () => Boolean(props.findMatches && props.findMatches.length > 0);
  const msgTimestamp = () => formatMessageHHmm(props.message.created_at);

  return (
    <If
      when={Boolean(marker())}
      else={
        <View
          testID={`agent-msg-${props.message.id}`}
          style={motion.style}
          class={`group w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"}`}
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
                    isLive={props.isLive}
                    onInspectFile={props.onInspectFile}
                    onOpenDiffInspector={props.onOpenDiffInspector}
                    onInspectSubagent={props.onInspectSubagent}
                    testIDPrefix={`agent-msg-${props.message.id}`}
                  />
                </If>

                {/* TTFT Height-Locked Waiting Row OR Rich Body / Find-Highlighted TextView */}
                <If
                  when={isTtftWaiting()}
                  else={
                    <If
                      when={hasFindHighlights() && !isUser()}
                      else={
                        <MessageRichBody
                          content={props.message.content}
                          streaming={props.message.streaming}
                          isUser={isUser()}
                          onOpenFdbUri={props.onOpenFdbUri}
                          onInsertToTerminal={props.onInsertToTerminal}
                          onSaveAsPage={props.onSaveAsPage}
                          testIDPrefix={`agent-msg-${props.message.id}`}
                        />
                      }
                    >
                      <TextView
                        markdown={props.message.content}
                        selectable={true}
                        searchMatches={props.findMatches}
                        currentSearchMatch={props.activeFindMatchIndex ?? null}
                        classes={buildToneMarkdownClasses()}
                        styles={buildToneMarkdownStyles(typographyPrefs())}
                      />
                    </If>
                  }
                >
                  <StreamWaitingRow testID={`agent-msg-${props.message.id}-waiting`} />
                </If>

                {/* Clickable Workspace `path:line` / `#L30-L35` Reference Chips (ZC-19) */}
                <If when={fileLinks().length > 0 && Boolean(props.onInspectFile)}>
                  <View
                    testID={`agent-msg-${props.message.id}-file-links`}
                    class="flex-row flex-wrap items-center gap-1.5 pt-0.5"
                  >
                    <Each of={fileLinks()} key={(link) => link.raw}>
                      {(link) => (
                        <Button
                          testID={`agent-file-link-${link().path}`}
                          accessibilityLabel={formatChatFileLinkLabel(link())}
                          style={{ ...G2, ...resolveMotionStyle(MOTION.press) }}
                          onPress={() =>
                            props.onInspectFile?.(
                              link().path,
                              link().startLine,
                              link().endLine,
                            )
                          }
                          class="px-2 py-0.5 rounded-[8px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5"
                        >
                          <FileTypeIcon name={link().path} size={13} />
                          <Text class="text-xs font-mono text-foreground">
                            {formatChatFileLinkLabel(link())}
                          </Text>
                        </Button>
                      )}
                    </Each>
                  </View>
                </If>

                {/* Turn-level File Change Summary & Conflict-Safe Checkpoint Rewind (ZC-18) */}
                <If when={Boolean(turnFileSummary())}>
                  <TurnFileSummaryCard
                    turnId={props.message.id}
                    files={turnFileSummary()!.files}
                    checkpointId={turnFileSummary()!.checkpointId}
                    onInspectFile={(p) => props.onInspectFile?.(p)}
                    onOpenDiff={(p) => props.onOpenDiffInspector?.(p)}
                    onPreflightRewind={
                      props.onPreflightRewind
                        ? props.onPreflightRewind
                        : () => classifyRewindPreflight(turnFileSummary()!.files)
                    }
                    onConfirmRewind={props.onConfirmRewind}
                    testIDPrefix={`agent-turn-files-${props.message.id}`}
                  />
                </If>

                {/* Out-of-band Structured Stream Recovery Banner (ZC-29) */}
                <If when={Boolean(msgStreamError())}>
                  <StreamRecoveryBanner
                    error={msgStreamError()!}
                    fallbackModelLabel={props.fallbackModelLabel}
                    onRetry={() => props.onRegenerate(props.message.id)}
                    onContinuePartial={props.onContinuePartial}
                    onSwitchFallbackModel={props.onSwitchFallbackModel}
                    onOpenProviderSettings={() =>
                      navigate("settings", { settingsSection: "ai" })
                    }
                    testIDPrefix={`agent-msg-recovery-${props.message.id}`}
                  />
                </If>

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
                  {(approval) => {
                    const dreamBatch = () => extractDreamBatchFromApproval(approval());
                    return (
                      <If
                        when={Boolean(dreamBatch())}
                        else={
                          <HitlApprovalCard
                            item={fromServerApproval(approval())}
                            isLive={props.isLive}
                            testIDPrefix={`server-approval-${approval().id}`}
                            onDecide={(decision: HitlDecision, reason?: string) => {
                              const mapped = decision === "deny" ? "rejected" : "approved";
                              props.onServerApproval(approval(), mapped, reason);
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
              timestamp={msgTimestamp()}
              hoverReveal={true}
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
      <TimelineMarkerDivider
        marker={marker()!}
        testIDPrefix={
          marker()!.kind === "compaction"
            ? `agent-compaction-${props.message.id}`
            : `agent-marker-${props.message.id}`
        }
      />
    </If>
  );
}

export function ChatStreamPane(props: ChatStreamPaneProps): JSX.Element {
  const extStore = () => props.store as ExtendedChatStore;
  const isEn = () => resolvedLocale() === "en";

  const scrolledUp = signal(false);
  const unreadSinceScrollUp = signal(0);
  const streamTick = signal(0);
  const paneWidth = signal(840);
  const distillSuggestion = signal<DistillMemorySuggestion | null>(null);

  // Local fallback signals for orthogonal mode & queue pause if `agentState` hasn't exposed them yet
  const localPlanMode = signal(false);
  const localPermissionMode = signal<ExecutionPermissionMode>("ask");
  const localQueuePaused = signal(false);
  const localQueuePauseReason = signal<QueuePauseReason | null>(null);
  const localQueuePromptClear = signal(false);

  // Full-pane native file dropzone state (single owner counter)
  const dropDepth = signal(0);
  const dropHover = computed(() => dropDepth() > 0);

  // In-page `⌘F` Conversation Find state (`ZC-33`)
  const findOpen = signal(false);
  const findQuery = signal("");
  const findAnchor = signal<ConversationFindAnchor | null>(null);
  const findEngine = createConversationFindEngine();
  let lastCmdSeq = untracked(() => workbenchCommandEvent()?.seq ?? 0);

  const quotedMessage = linkedSignal<ComposerQuoteRef | null>(() => {
    void props.store.activeConversationId();
    return null;
  });
  const editingMessageId = linkedSignal<string | null>(() => {
    void props.store.activeConversationId();
    return null;
  });

  // Live-only anti-replay registry per conversation (`ZC-14`)
  let seenRegistry = createSeenMessageIds();
  let seenForConvId = "";
  let prevScrollOffset = 0;
  let lastUserScrollTs = 0;
  let prevMessageCount = 0;

  const localTypedDrafts = new Map<string, string>();
  let listRef: ListRef | null = null;
  let composerTextAppender: ((snippet: string) => void) | null = null;

  // Save/restore scroll position & reset `seenMessageIds` on conversation switch (`ZC-14` & `ZC-17`)
  let activeTrackedConvId = "";
  effect(() => {
    const convId = props.store.activeConversationId();
    const prevConv = activeTrackedConvId;
    if (prevConv && prevConv !== convId && listRef) {
      const capturedPrev = prevConv;
      const wasAtBottom = !untracked(() => scrolledUp());
      void listRef
        .measureScrollPosition()
        .then((pos) => {
          if (!pos) return;
          const snapshot = { index: pos.index, offset: pos.offset, atBottom: wasAtBottom };
          saveLocalScroll(capturedPrev, snapshot);
          extStore().saveScrollPosition?.(capturedPrev, snapshot);
        })
        .catch(() => undefined);
    }

    if (convId !== activeTrackedConvId) {
      activeTrackedConvId = convId;
      seenForConvId = convId;
      const initialIds = untracked(() => props.store.messages().map((m) => m.id));
      seenRegistry = createSeenMessageIds(initialIds);
      prevMessageCount = initialIds.length;
      unreadSinceScrollUp.set(0);
      findEngine.clearCache();

      const restored = extStore().getScrollPosition?.(convId) ?? localScrollCache.get(convId) ?? null;
      if (restored && !restored.atBottom && listRef) {
        scrolledUp.set(true);
        extStore().setStreamFollowingBottom?.(false);
        const ref = listRef;
        setTimeout(() => {
          try {
            ref.scrollToIndex({ index: restored.index, viewOffset: -restored.offset, animated: false });
          } catch {
            // Ignore if list length changed before restore frame.
          }
        }, 32);
      } else {
        scrolledUp.set(false);
        extStore().setStreamFollowingBottom?.(true);
      }
    }
  });

  // Track unread count when scrolled away during streaming
  effect(() => {
    const list = props.store.messages();
    if (seenForConvId === props.store.activeConversationId()) {
      if (list.length > prevMessageCount && scrolledUp()) {
        unreadSinceScrollUp.update((n) => n + (list.length - prevMessageCount));
      }
      prevMessageCount = list.length;
    }
  });

  // Listen to `⌘F` (`findInPage`) command
  effect(() => {
    const ev = workbenchCommandEvent();
    if (!ev || ev.seq <= lastCmdSeq) return;
    lastCmdSeq = ev.seq;
    if (ev.id === "findInPage") {
      findOpen.set(true);
    }
  });

  // 1s streaming elapsed ticker
  effect(() => {
    if (!props.store.streaming()) return;
    const timer = setInterval(() => {
      streamTick.update((n) => n + 1);
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  });

  cleanup(() => {
    findEngine.clearCache();
  });

  const streamElapsedSec = computed<number | undefined>(() => {
    if (!props.store.streaming()) return undefined;
    void streamTick();
    const startedAt = props.store.streamStartedAt();
    if (!startedAt || !Number.isFinite(startedAt)) return 0;
    return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  });

  const findSnapshot = computed<ConversationFindSnapshot>(() => {
    if (!findOpen() || !findQuery().trim()) {
      return {
        query: "",
        matches: [],
        matchesByMessageId: new Map(),
        totalMatches: 0,
        activeGlobalIndex: -1,
        activeMatch: null,
        historyCacheHits: 0,
        historyCacheMisses: 0,
      };
    }
    return findEngine.search(props.store.messages(), findQuery(), findAnchor());
  });

  const scrollToMessageId = (messageId: string) => {
    const inv = props.store.invertedMessages();
    const idx = inv.findIndex((m) => m.id === messageId);
    if (idx >= 0 && listRef) {
      try {
        listRef.scrollToIndex({ index: idx, viewPosition: 0.5, animated: true });
      } catch {
        // Ignore if index is out of bounds during rapid list update.
      }
    }
  };

  const handleFindStep = (dir: "next" | "prev") => {
    const snap = findSnapshot();
    if (snap.totalMatches <= 0) return;
    const nextSnap = dir === "next" ? findEngine.next(snap) : findEngine.prev(snap);
    if (nextSnap.activeMatch) {
      findAnchor.set({
        messageId: nextSnap.activeMatch.messageId,
        matchIndexInMessage: nextSnap.activeMatch.matchIndexInMessage,
      });
      scrollToMessageId(nextSnap.activeMatch.messageId);
    }
  };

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

  // Turn Navigator items (`>= 3` user turns on wide screens, `ZC-26`)
  const turnNavigatorItems = computed<TurnNavigatorItem[]>(() => {
    const turns: TurnNavigatorItem[] = [];
    const list = props.store.messages();
    for (let i = 0; i < list.length; i += 1) {
      const m = list[i];
      if (m.role !== "user" || isCompactionMessage(m)) continue;
      turns.push({
        id: m.id,
        index: turns.length,
        promptPreview: m.content,
        timestamp: formatMessageHHmm(m.created_at),
      });
    }
    return turns;
  });

  // Multi-source `@mention` options: Bots + Workspace + Local Files (Git-changed prioritized, `ZC-07`)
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
      group: m.group,
      resourceKind: m.resourceKind,
      insertText: m.insertText,
      gitChanged: m.gitChanged,
      path: m.path,
      testID: `mention-ws-${m.id}`,
    }));

    const hasLocalInStore = workspaceItems.some((item) => item.group === "local_file");
    const localFiles: ComposerMentionOption[] = hasLocalInStore
      ? []
      : (props.store.localFileMentions().length > 0
          ? props.store.localFileMentions()
          : buildLocalFileMentionCandidates(
              props.store.diffFiles().map((f) => ({
                path: f.path,
                gitChanged: true,
                status: f.status,
              })),
              resolvedLocale(),
            )
        ).map((c) => ({
          slug: c.slug,
          label: c.label,
          subtitle: c.subtitle,
          group: "local_file" as const,
          resourceKind: "file" as const,
          insertText: c.insertText,
          gitChanged: c.gitChanged,
          path: c.path,
          testID: `mention-local-${c.path ?? c.slug}`,
        }));

    return [...botItems, ...workspaceItems, ...localFiles];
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

  const handleSend = async (rawText: string) => {
    const quote = quotedMessage();
    const payload = quote
      ? `${formatQuotedMessage(quote.senderLabel, quote.content)}${rawText}`
      : rawText;
    quotedMessage.set(null);
    editingMessageId.set(null);
    scrolledUp.set(false);
    unreadSinceScrollUp.set(0);
    extStore().setStreamFollowingBottom?.(true);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.store.sendPrompt(payload);
  };

  const handleConfirmEdit = async (messageId: string, nextContent: string) => {
    editingMessageId.set(null);
    scrolledUp.set(false);
    unreadSinceScrollUp.set(0);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.store.editMessageAndResend(messageId, nextContent);
  };

  const handleRegenerate = async (assistantMessageId: string) => {
    editingMessageId.set(null);
    scrolledUp.set(false);
    unreadSinceScrollUp.set(0);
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
    if (cmd.group === "skill" || cmd.id.startsWith("skill:")) {
      const slug = cmd.skillSlug || cmd.command.replace(/^\/+/, "");
      await props.store.runSlashSkill(slug, trimmedArgs);
      return;
    }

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
          (isEn()
            ? "Summarize the key conclusions and action items from this conversation."
            : "请总结当前对话的核心结论与后续待办事项。");
        await handleSend(prompt);
        return;
      }
      case "search":
        props.onRequestSearchFocus?.();
        return;
      case "diff":
        props.onOpenDiffInspector
          ? props.onOpenDiffInspector()
          : (() => {
              animateAgentLayout(180);
              props.store.inspectorTab.set("diff");
              props.store.inspectorOpen.set(true);
              void props.store.loadDiff();
            })();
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

  const handleAddComposerAttachments = (items: ComposerAttachmentItem[]) => {
    if (extStore().addAttachments) {
      extStore().addAttachments?.(items);
      return;
    }
    const mapped: AgentAttachmentItem[] = items.map((item) => ({
      id: item.id,
      name: item.name,
      sizeBytes: item.sizeBytes,
      kind: item.kind === "text" ? "file" : item.kind,
      uploading: item.uploading,
      uri: item.uri,
      localPath: item.localPath,
    }));
    props.store.attachments.update((prev) =>
      [...prev, ...mapped].slice(0, MAX_COMPOSER_ATTACHMENTS),
    );
  };

  /** ZC-07: Full-pane native file/directory/link drop handler. */
  const handleFileDrop = (ev: {
    uris: string[];
    mimeTypes: string[];
    links: string[];
  }) => {
    dropDepth.set(0);
    const root = props.store.repoRoot().trim().replace(/\/+$/, "");
    const addedAttachments: ComposerAttachmentItem[] = [];
    const appendedTokens: string[] = [];

    for (let i = 0; i < (ev.uris ?? []).length; i += 1) {
      const uri = ev.uris[i];
      if (!uri) continue;
      const { name, localPath } = parseFileUriToNameAndPath(uri);
      const isDirLike = !name.includes(".") && !ev.mimeTypes?.[i];
      if (isDirLike) {
        const rel =
          root && localPath.startsWith(`${root}/`)
            ? localPath.slice(root.length + 1)
            : localPath;
        appendedTokens.push(`file://${rel}`);
      } else {
        const mime = normalizeAttachmentMimeType(name, ev.mimeTypes?.[i]);
        addedAttachments.push({
          id: `drop-${Date.now()}-${i}`,
          name,
          mimeType: mime,
          kind: inferAttachmentKind(name, mime),
          status: "ready",
          uploading: false,
          uri,
          localPath,
          source: "drop",
        });
      }
    }

    for (const link of ev.links ?? []) {
      if (link.trim()) appendedTokens.push(link.trim());
    }

    if (addedAttachments.length > 0) {
      handleAddComposerAttachments(addedAttachments);
    }
    if (appendedTokens.length > 0) {
      const snippet = appendedTokens.join(" ");
      if (composerTextAppender) {
        composerTextAppender(snippet);
      } else {
        const cur = props.store.activeDraft();
        props.store.setActiveDraft(cur.trim() ? `${cur.trimEnd()} ${snippet}` : snippet);
      }
    }
  };

  const handleStopStream = () => {
    void props.store.cancelActiveRun();
    if (props.store.queuedMessages().length > 0 && !extStore().pauseQueue) {
      localQueuePaused.set(true);
      localQueuePauseReason.set("stopped");
      localQueuePromptClear.set(true);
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

  const effectivePlanMode = () =>
    extStore().planMode ? extStore().planMode!() : localPlanMode();
  const effectivePermissionMode = (): ExecutionPermissionMode =>
    extStore().permissionMode ? extStore().permissionMode!() : localPermissionMode();
  const effectiveQueuePaused = () =>
    extStore().queuePaused ? extStore().queuePaused!() : localQueuePaused();
  const effectiveQueuePauseReason = () =>
    extStore().queuePauseReason ? extStore().queuePauseReason!() : localQueuePauseReason();
  const effectiveQueuePromptClear = () =>
    extStore().queuePromptClearConfirm
      ? extStore().queuePromptClearConfirm!()
      : localQueuePromptClear();

  const pendingQuestions = () => extStore().pendingQuestions?.() ?? [];
  const activeStreamError = () => extStore().streamError?.() ?? null;

  return (
    <View
      testID="agent-chat-pane"
      onLayout={({ bounds }) => {
        if (bounds.size.width > 0 && Math.abs(bounds.size.width - paneWidth()) >= 4) {
          paneWidth.set(bounds.size.width);
        }
      }}
      onFileDragEnter={() => dropDepth.update((d) => d + 1)}
      onFileDragLeave={() => dropDepth.update((d) => Math.max(0, d - 1))}
      onFileDrop={handleFileDrop}
      class="flex-1 bg-background flex-col min-w-0 relative"
    >
      {/* Single 52px Chat Header */}
      <View class="h-[52px] px-5 flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <Text class="text-base font-semibold text-foreground truncate">
            {props.store.activeConversation()?.title ?? t("common.newConversation")}
          </Text>
          <If when={props.store.streaming()}>
            <ToneBadge label={t("agent.status.running")} tone="warning" />
          </If>
        </View>

        <View class="flex-row items-center gap-1 shrink-0">
          <If when={Boolean(props.onOpenEffectiveRuntime)}>
            <Button
              testID="agent-runtime-inspector-btn"
              accessibilityLabel={isEn() ? "Effective runtime" : "生效运行环境"}
              tooltip={
                <ToneTooltip
                  label={isEn() ? "Effective runtime" : "生效运行环境"}
                  placement="bottom"
                />
              }
              style={resolveMotionStyle(MOTION.press)}
              onPress={() => props.onOpenEffectiveRuntime?.()}
              class="w-7 h-7 rounded-full items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.95] shrink-0"
            >
              <ToneIcon name="sliders-horizontal" size={14} class="tint-ink-secondary" />
            </Button>
          </If>
          <Button
            testID="agent-export-markdown-btn"
            accessibilityLabel={t("agent.header.exportMarkdown")}
            tooltip={<ToneTooltip label={t("agent.header.exportMarkdown")} placement="bottom" />}
            style={resolveMotionStyle(MOTION.press)}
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
            style={resolveMotionStyle(MOTION.press)}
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

      {/* Subtle Stale `configEpoch` Reconnect Micro-Banner (ZC-32) */}
      <If when={Boolean(extStore().reconnectRequired?.())}>
        <View
          testID="agent-config-reconnect-banner"
          class="px-5 pb-2 shrink-0 items-center"
        >
          <View
            style={G2}
            class="w-full max-w-[780px] rounded-[10px] bg-surface border border-outline px-3 py-1.5 flex-row flex-wrap items-center justify-between gap-2"
          >
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <ToneIcon name="refresh-cw" size={13} class="tint-attention shrink-0" />
              <Text class="text-xs text-foreground truncate">
                {isEn()
                  ? "Runtime configuration updated. Reconnect to apply changes."
                  : "运行环境配置已更新，平滑重连后立即生效。"}
              </Text>
            </View>
            <View class="flex-row items-center gap-1.5 shrink-0">
              <If when={Boolean(props.onOpenEffectiveRuntime)}>
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={isEn() ? "Inspect" : "查看环境"}
                  testID="agent-config-inspect-btn"
                  onPress={() => props.onOpenEffectiveRuntime?.()}
                />
              </If>
              <ToneButton
                variant="secondary"
                size="sm"
                label={isEn() ? "Reconnect" : "平滑重连"}
                testID="agent-config-reconnect-btn"
                onPress={() => void props.store.reconnectLocalRuntime()}
              />
            </View>
          </View>
        </View>
      </If>

      {/* In-Page `⌘F` Conversation Find Bar (ZC-33) */}
      <If when={findOpen()}>
        <View class="px-5 pb-2 items-end shrink-0">
          <ConversationFindBar
            open={findOpen()}
            query={findQuery()}
            totalMatches={findSnapshot().totalMatches}
            activeMatchIndex={findSnapshot().activeGlobalIndex}
            testIDPrefix="agent-find-bar"
            onQueryChange={(q) => {
              findQuery.set(q);
              findAnchor.set(null);
            }}
            onNext={() => handleFindStep("next")}
            onPrev={() => handleFindStep("prev")}
            onClose={() => {
              findOpen.set(false);
              findQuery.set("");
              findAnchor.set(null);
            }}
          />
        </View>
      </If>

      {/* Main Reading Area (+ Optional Wide-Screen TurnNavigatorRail) */}
      <View class="flex-1 min-h-0 flex-row relative">
        <View class="flex-1 min-h-0 min-w-0 items-center relative">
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
                  const now = Date.now();
                  const isScrollingUp = ev.offset.y > prevScrollOffset + 1;
                  if (isScrollingUp) lastUserScrollTs = now;
                  prevScrollOffset = ev.offset.y;

                  const followState = resolveStreamScrollFollowState({
                    distanceFromBottomPx: ev.offset.y,
                    lastUserScrollUpAtMs: lastUserScrollTs || null,
                    nowMs: now,
                  });
                  const isAway = followState.showScrollToBottomPill;
                  if (isAway !== scrolledUp()) {
                    scrolledUp.set(isAway);
                    extStore().setStreamFollowingBottom?.(followState.shouldAutoFollow);
                  }
                  if (!isAway && unreadSinceScrollUp() > 0) {
                    unreadSinceScrollUp.set(0);
                  }
                }}
              >
                {(item) => {
                  const isScrollingNow = Date.now() - lastUserScrollTs < 180;
                  const isLive = seenRegistry.consumeLive(item().id, true, isScrollingNow);
                  const msgMatches = () => findSnapshot().matchesByMessageId.get(item().id);
                  const activeFindIdx = () => {
                    const active = findSnapshot().activeMatch;
                    return active && active.messageId === item().id
                      ? active.matchIndexInMessage
                      : null;
                  };
                  return (
                    <MessageRow
                      message={item()}
                      compactionRecord={compactionsById().get(item().id)}
                      isLive={isLive}
                      editing={editingMessageId() === item().id}
                      isLastAssistant={lastAssistantMessageId() === item().id}
                      busy={props.store.streaming()}
                      findMatches={msgMatches()}
                      activeFindMatchIndex={activeFindIdx()}
                      fallbackModelLabel={extStore().fallbackModelLabel?.() ?? null}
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
                      onInspectFile={props.onInspectFile}
                      onOpenDiffInspector={props.onOpenDiffInspector}
                      onInspectSubagent={props.onInspectSubagent}
                      onInsertToTerminal={props.onInsertToTerminal}
                      onSaveAsPage={props.onSaveAsPage}
                      onStartEdit={(id) => editingMessageId.set(id)}
                      onCancelEdit={() => editingMessageId.set(null)}
                      onConfirmEdit={(id, next) => void handleConfirmEdit(id, next)}
                      onRegenerate={(id) => void handleRegenerate(id)}
                      onContinuePartial={() => void props.store.continuePartialResponse()}
                      onSwitchFallbackModel={() => void props.store.switchToFallbackModel()}
                      onPreflightRewind={(cpId) => props.store.preflightTurnRewind(cpId)}
                      onConfirmRewind={(cpId, opts) => props.store.confirmTurnRewind(cpId, opts)}
                      onServerApproval={(approval, decision, reason) => {
                        void props.store.decideServerApproval(approval, decision, reason);
                      }}
                      onDreamBatchDecide={handleDreamBatchDecide}
                    />
                  );
                }}
              </List>
            </View>
          </If>

          {/* Unified Floating Scroll-to-Bottom Pill (ZC-02) */}
          <ScrollToBottomPill
            visible={scrolledUp()}
            unreadCount={unreadSinceScrollUp()}
            testID="agent-scroll-bottom"
            class="absolute bottom-2"
            onPress={() => {
              scrolledUp.set(false);
              unreadSinceScrollUp.set(0);
              extStore().setStreamFollowingBottom?.(true);
              listRef?.scrollToOffset({ offset: 0, animated: true });
            }}
          />
        </View>

        {/* Wide-Screen Compact Turn Navigator Rail (>= 900px pane & >= 3 turns, ZC-26) */}
        <If when={paneWidth() >= 900 && turnNavigatorItems().length >= 3}>
          <TurnNavigatorRail
            turns={turnNavigatorItems()}
            onSelectTurn={(turnId) => scrollToMessageId(turnId)}
            testIDPrefix="agent-turn-rail"
          />
        </If>
      </View>

      {/* Out-of-Band Stream Recovery Banner (ZC-29) */}
      <If when={Boolean(activeStreamError())}>
        <View class="items-center px-5 pb-2 shrink-0">
          <View class="w-full max-w-[780px]">
            <StreamRecoveryBanner
              error={activeStreamError()!}
              fallbackModelLabel={extStore().fallbackModelLabel?.() ?? null}
              onRetry={() => {
                const lastId = lastAssistantMessageId();
                if (lastId) void handleRegenerate(lastId);
              }}
              onContinuePartial={() => void props.store.continuePartialResponse()}
              onSwitchFallbackModel={() => void props.store.switchToFallbackModel()}
              onOpenProviderSettings={() => navigate("settings", { settingsSection: "ai" })}
              onDismiss={() => props.store.dismissStreamError()}
              testIDPrefix="agent-stream-recovery"
            />
          </View>
        </View>
      </If>

      {/* Pending AskUserQuestion Multi-Question Cards (ZC-05 & ZC-26) */}
      <If when={pendingQuestions().length > 0}>
        <View class="items-center px-5 pb-2 shrink-0">
          <View class="w-full max-w-[780px] gap-2">
            <Each of={pendingQuestions()} key={(q) => q.requestId}>
              {(q) => (
                <AskUserQuestionCard
                  conversationId={q().conversationId ?? props.store.activeConversationId()}
                  requestId={q().requestId}
                  questions={q().questions}
                  status={q().status}
                  isLive={true}
                  onSubmit={(answers) =>
                    props.store.submitAskUserAnswers(q().requestId, answers, false)
                  }
                  onAutoContinue={(answers) =>
                    props.store.submitAskUserAnswers(q().requestId, answers, true)
                  }
                  testIDPrefix={`agent-ask-user-${q().requestId}`}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Unified Pending Inline HITL Approvals (ZC-05: replaces both legacy duplicate cards) */}
      <If
        when={
          props.store.pendingPermissions().length > 0 ||
          props.store.serverApprovals().length > 0
        }
      >
        <View class="items-center px-5 pb-2 shrink-0">
          <View class="w-full max-w-[780px] gap-2">
            <Each of={props.store.pendingPermissions()} key={(p) => p.requestId}>
              {(perm) => (
                <HitlApprovalCard
                  item={fromHarnessPermission(perm())}
                  isLive={true}
                  testIDPrefix={`hitl-card-${perm().requestId}`}
                  onDecide={(decision: HitlDecision, reason?: string) =>
                    props.store.respondPermission(perm().requestId, decision, reason)
                  }
                />
              )}
            </Each>
            <Each of={props.store.serverApprovals()} key={(a) => a.id}>
              {(approval) => {
                const dreamBatch = () => extractDreamBatchFromApproval(approval());
                return (
                  <If
                    when={Boolean(dreamBatch())}
                    else={
                      <HitlApprovalCard
                        item={fromServerApproval(approval())}
                        isLive={true}
                        testIDPrefix={`server-approval-${approval().id}`}
                        onDecide={(decision: HitlDecision, reason?: string) => {
                          const mapped = decision === "deny" ? "rejected" : "approved";
                          return props.store.decideServerApproval(approval(), mapped, reason);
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
          </View>
        </View>
      </If>

      {/* Restrained Streaming Stage Strip */}
      <If when={props.store.streaming()}>
        <View class="items-center px-5 pb-1.5 shrink-0">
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

      {/* Unified ZCode Single-Box Native Composer (duplicate agent-steer-input removed) */}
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
        pinnedModelIds={props.store.pinnedModelIds()}
        onTogglePinModel={(id) => props.store.togglePinModel(id)}
        selectedModelLabel={props.store.selectedEngineLabel()}
        selectedEngineId={props.store.selectedEngineId()}
        spaceId={activeSpaceId()}
        harnesses={props.store.availableHarnesses()}
        usageLimits={props.store.usageLimits()}
        showSpaceDefault={true}
        supportedEffortLevels={props.store.supportedEffortLevels()}
        reasoningEffort={props.store.reasoningEffort()}
        onSelectEffort={(level) => props.store.setReasoningEffort(level)}
        planMode={effectivePlanMode()}
        permissionMode={effectivePermissionMode()}
        onChangePlanMode={(enabled) => {
          if (extStore().setPlanMode) extStore().setPlanMode?.(enabled);
          else localPlanMode.set(enabled);
        }}
        onChangePermissionMode={(mode) => {
          if (extStore().setPermissionMode) extStore().setPermissionMode?.(mode);
          else localPermissionMode.set(mode);
        }}
        contextUsedTokens={props.store.contextUsedTokens()}
        contextWindow={props.store.selectedModel()?.context_window ?? 0}
        contextInputTokens={extStore().contextInputTokens?.()}
        contextOutputTokens={extStore().contextOutputTokens?.()}
        contextCacheReadTokens={extStore().contextCacheReadTokens?.()}
        contextCacheHitRatePct={extStore().contextCacheHitRatePct?.() ?? null}
        compacting={Boolean(extStore().compacting?.())}
        onCompact={() => void props.store.compactActiveConversation()}
        queuedMessages={props.store.queuedMessages()}
        queuePaused={effectiveQueuePaused()}
        queuePauseReason={effectiveQueuePauseReason()}
        queuePromptClearConfirm={effectiveQueuePromptClear()}
        onMoveQueuedUp={(id) => {
          if (extStore().moveQueuedUp) extStore().moveQueuedUp?.(id);
          else props.store.queuedMessages.update((q) => reorderQueuedMessage(q, id, "up"));
        }}
        onMoveQueuedDown={(id) => {
          if (extStore().moveQueuedDown) extStore().moveQueuedDown?.(id);
          else props.store.queuedMessages.update((q) => reorderQueuedMessage(q, id, "down"));
        }}
        onPromoteQueued={(id) => {
          if (extStore().promoteQueued) extStore().promoteQueued?.(id);
          else props.store.queuedMessages.update((q) => promoteQueuedMessage(q, id));
        }}
        onSteerQueued={(id) => {
          if (extStore().steerQueued) {
            void extStore().steerQueued?.(id);
            return;
          }
          const found = props.store.queuedMessages().find((q) => q.id === id);
          if (found) {
            props.store.removeQueuedMessage(id);
            void props.store.steerActiveRun(found.text);
          }
        }}
        onEditQueued={(id, nextText) => {
          if (extStore().editQueued) extStore().editQueued?.(id, nextText);
          else props.store.queuedMessages.update((q) => updateQueuedMessageText(q, id, nextText));
        }}
        onPauseQueue={() => {
          if (extStore().pauseQueue) extStore().pauseQueue?.();
          else {
            localQueuePaused.set(true);
            localQueuePauseReason.set("manual");
          }
        }}
        onResumeQueue={() => {
          if (extStore().resumeQueue) extStore().resumeQueue?.();
          else {
            localQueuePaused.set(false);
            localQueuePauseReason.set(null);
          }
        }}
        onClearQueued={() => {
          if (extStore().clearQueued) extStore().clearQueued?.();
          else {
            props.store.queuedMessages.set([]);
            localQueuePaused.set(false);
            localQueuePauseReason.set(null);
          }
        }}
        onDismissQueueClearConfirm={() => {
          if (extStore().dismissQueueClearConfirm) extStore().dismissQueueClearConfirm?.();
          else localQueuePromptClear.set(false);
        }}
        quotedMessage={quotedMessage()}
        attachments={props.store.attachments()}
        onAddAttachments={handleAddComposerAttachments}
        onRetryAttachment={
          extStore().retryAttachment ? (id) => void extStore().retryAttachment?.(id) : undefined
        }
        mentionOptions={mentionOptions()}
        autoMentionTrigger={true}
        slashCommands={slashCommands()}
        spaceSkills={extStore().spaceSkills?.()}
        onExecuteSlashCommand={(cmd, args) => void handleExecuteSlashCommand(cmd, args)}
        onPickAttachment={() => void props.store.pickAndAttachLocalFile()}
        onRemoveAttachment={(id) => props.store.removeAttachment(id)}
        onEditLastUserMessage={handleEditLastUserMessage}
        voiceDictationActive={props.store.voiceDictationActive()}
        onToggleVoice={() => void props.store.toggleVoiceDictation()}
        onRegisterTextAppender={(appender) => {
          composerTextAppender = appender;
          const unsubVoice = props.store.onVoiceTranscript(appender);
          return () => {
            if (composerTextAppender === appender) composerTextAppender = null;
            unsubVoice();
          };
        }}
        onSelectModel={(model) => props.store.selectGatewayModel(model)}
        onSelectEngine={(engineId) => props.store.selectEngine(engineId)}
        onCycleEffort={() => props.store.cycleReasoningEffort()}
        onClearQuote={() => quotedMessage.set(null)}
        onRemoveQueued={(id) => props.store.removeQueuedMessage(id)}
        onSend={handleSend}
        onSteer={(text) => props.store.steerActiveRun(text)}
        onEnqueue={(text) => props.store.enqueueMessage(text)}
        onStop={handleStopStream}
      />

      {/* Full-Pane Native File / Folder / Link Dropzone Overlay (ZC-07, Tone UI solid dashed paper) */}
      <If when={dropHover()}>
        <View
          testID="agent-chat-dropzone"
          style={{ pointerEvents: "none" }}
          class="absolute inset-3 rounded-[20px] bg-panel/95 border-2 border-dashed border-outline items-center justify-center gap-2"
        >
          <View
            style={G2}
            class="w-11 h-11 rounded-full bg-tint-field items-center justify-center"
          >
            <ToneIcon name="upload" size={20} class="tint-foreground" />
          </View>
          <Text class="text-sm font-medium text-foreground">
            {isEn() ? "Drop files, folders, or links here" : "松手添加文件、目录或链接"}
          </Text>
          <Text class="text-xs text-ink-tertiary">
            {isEn()
              ? "Files attach automatically; folders insert file:// references"
              : "文件自动转为附件，目录与链接插入引用"}
          </Text>
        </View>
      </If>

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
