/**
 * ChatStreamPane — Unified ZCode-grade centered chat canvas (`core.chat`) composing:
 * - `ChatStreamHeader` (52px header, stale config-epoch banner, `⌘F` ConversationFindBar)
 * - `ChatMessageRow` (inverted virtualized List with `TextViewRef.revealRange` & search-jump highlight)
 * - `ChatApprovalTray` (pending/settled HITL approvals, M6 dream batch, AskUserQuestion)
 * - Unified `ZCodeComposer` (single-box Steer / Queue / Edit / Modes / unified `/compact`)
 */
import {
  cleanup, computed, effect, type JSX, keymap, linkedSignal,
  List, type ListRef, signal, Text, View,
} from "nsh";
import { Button, type TextViewRef } from "nsh/base";
import { MemoryInlineDistillModal } from "../../components/chat/MemoryInlineDistillModal";
import {
  type DistillMemorySuggestion, suggestMemoryFromMessage,
} from "../../components/chat/memoryInlineHelpers";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  activeRouteParams, activeSpaceId, navigate, pushToast, windowWidth,
} from "../../lib/store";
import { formatQuotedMessage } from "../bots/MessageRichBlocks";
import { parseDiffLineStatsByFile } from "./agentConvIsolation";
import {
  type AgentWorkbenchStore,
  type CompactionRecord,
  isCompactionMessage,
} from "./agentState";
import { ChatApprovalTray } from "./ChatApprovalTray";
import { ChatEmptyHero, type QuickPromptItem } from "./ChatEmptyHero";
import { ChatMessageRow } from "./ChatMessageRow";
import { ChatStreamHeader } from "./ChatStreamHeader";
import { extractFdbResourceRefs, getChatSlashCommands } from "./chatWorkspaceRefs";
import { clearComposerDraft } from "./composerDraftStore";
import {
  type ConversationFindMatch,
  createConversationFindIndex,
  reanchorFindCursor,
} from "./conversationFind";
import { animateAgentLayout } from "./motionPresets";
import { ScrollToBottomPill } from "./ScrollToBottomPill";
import type { ComposerSlashCommand } from "./SlashCommandPopover";
import { StreamRecoveryBanner } from "./StreamRecoveryBanner";
import { StreamStatusStrip } from "./StreamStatusStrip";
import { TimelineMarkerDivider } from "./TimelineMarkerDivider";
import { type TurnNavigatorEntry, TurnNavigatorRail } from "./TurnNavigatorRail";
import {
  type ComposerMentionOption,
  type ComposerQuoteRef,
  ZCodeComposer,
} from "./ZCodeComposer";
import {
  collapseAdjacentSettledApprovals, createBoundedExpandStateStore,
  createInitialStreamScrollFollowState, createSeenMotionGate,
  formatApprovalPresentation, mapApprovalStatusToOutcome,
  reduceStreamingExitState, resolveStreamScrollFollowState,
  type SettledApprovalSummaryItem, STREAM_COLLAPSE_EXIT_MS,
  type StreamingExitState, type StreamScrollFollowState,
} from "./zcodeChatModel";

export interface ChatStreamPaneProps {
  store: AgentWorkbenchStore;
  onRequestSearchFocus?: () => void;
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
  const highlightedMessageId = signal<string | null>(null);
  const draftClearNonce = signal(0);

  const motionGate = createSeenMotionGate();
  const toolExpandStore = createBoundedExpandStateStore();
  const textViewRefs = new Map<string, TextViewRef>();
  let exitTimer: ReturnType<typeof setTimeout> | null = null;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let revealTimer: ReturnType<typeof setTimeout> | null = null;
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
    if (highlightTimer !== null) clearTimeout(highlightTimer);
    if (revealTimer !== null) clearTimeout(revealTimer);
    unbindFindKey();
    if (scrollMeasureTimer) {
      clearTimeout(scrollMeasureTimer);
      scrollMeasureTimer = null;
    }
    textViewRefs.clear();
    toolExpandStore.clear();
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
    toolExpandStore.clear();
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

  const revealFindHit = (hit: ConversationFindMatch) => {
    scrollToMessageId(hit.messageId);
    const range = { start: hit.start, end: hit.end };
    const invokeReveal = () => {
      const ref = textViewRefs.get(hit.messageId);
      if (ref && typeof ref.revealRange === "function") {
        ref.revealRange(range);
      }
    };
    queueMicrotask(invokeReveal);
    if (revealTimer !== null) clearTimeout(revealTimer);
    revealTimer = setTimeout(() => {
      revealTimer = null;
      invokeReveal();
    }, 80);
  };

  const stepFindMatch = (delta: 1 | -1) => {
    const matches = findSnapshot().matches;
    if (matches.length === 0) return;
    const baseIdx = effectiveFindCursor();
    const nextIdx = (baseIdx + delta + matches.length) % matches.length;
    const hit = matches[nextIdx];
    findCursor.set(nextIdx);
    findAnchor = hit ? { messageId: hit.messageId, matchIdx: hit.matchIdx } : null;
    if (hit) revealFindHit(hit);
  };

  effect(() => {
    if (!findOpen() || !findQuery().trim()) return;
    const matches = findSnapshot().matches;
    const idx = effectiveFindCursor();
    const hit = idx >= 0 ? matches[idx] : matches[0];
    if (hit) {
      queueMicrotask(() => revealFindHit(hit));
    }
  });

  // Honor message jump requests from ThreadSearchHitList: scroll + 1.8s visual highlight
  effect(() => {
    const req = props.store.pendingJumpMessage();
    if (!req) return;
    if (props.store.activeConversationId() !== req.conversationId) return;
    const msgs = props.store.messages();
    if (!msgs.some((m) => m.id === req.messageId)) return;
    props.store.clearPendingJumpMessage();
    highlightedMessageId.set(req.messageId);
    if (highlightTimer !== null) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      if (highlightedMessageId() === req.messageId) highlightedMessageId.set(null);
    }, 1800);
    queueMicrotask(() => scrollToMessageId(req.messageId));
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
    { id: "summarize", label: t("agent.hero.promptSummarizeLabel"), prompt: t("agent.hero.promptSummarizePrompt") },
    { id: "review-diff", label: t("agent.hero.promptReviewDiffLabel"), prompt: t("agent.hero.promptReviewDiffPrompt") },
    { id: "memory", label: t("agent.hero.promptMemoryLabel"), prompt: t("agent.hero.promptMemoryPrompt") },
    { id: "plan", label: t("agent.hero.promptPlanLabel"), prompt: t("agent.hero.promptPlanPrompt") },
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
    props.store.hub.clearRecalledAfterStop();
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
      <ChatStreamHeader
        title={props.store.activeConversation()?.title ?? t("common.newConversation")}
        spaceKind={(props.store.activeConversation() as { space_kind?: "direct" | "group" | "topic" } | null)?.space_kind}
        participantCount={props.store.comm.activeParticipantCount()}
        streamExit={streamExit()}
        inspectorOpen={props.store.inspectorOpen()}
        staleConfigEpoch={props.store.staleConfigEpoch()}
        findOpen={findOpen()}
        findQuery={findQuery()}
        findCurrentIndex={effectiveFindCursor()}
        findTotalMatches={findSnapshot().matches.length}
        onOpenParticipants={() => {
          const cid = props.store.activeConversationId();
          if (cid) void props.store.comm.openParticipants(cid);
        }}
        onOpenFind={() => findOpen.set(true)}
        onOpenRuntime={() => void props.store.openRuntimeInspector()}
        onOpenDiagnostics={() => props.store.openDiagnosticsInspector()}
        onExportMarkdown={() => void props.store.exportActiveConversationMarkdown()}
        onToggleInspector={() => {
          animateAgentLayout(180);
          props.store.inspectorOpen.update((v) => !v);
        }}
        onReconnectConfigEpoch={() => void props.store.reconnectForConfigEpoch()}
        onFindQueryChange={(q) => findQuery.set(q)}
        onFindPrev={() => stepFindMatch(-1)}
        onFindNext={() => stepFindMatch(1)}
        onFindClose={() => {
          findOpen.set(false);
          findQuery.set("");
          findCursor.set(-1);
          findAnchor = null;
        }}
      />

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
                    class="px-3 py-1.5 rounded-full bg-tint-field hover:bg-tint-strong"
                  >
                    <Text class="text-base text-ink-secondary">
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
                      <ChatMessageRow
                        message={item()}
                        motionGate={motionGate}
                        isAtBottom={scrollFollow().following}
                        compactionRecord={compactionsById().get(item().id)}
                        editing={editingMessageId() === item().id}
                        highlighted={highlightedMessageId() === item().id}
                        isLive={isLive()}
                        isLastAssistant={lastAssistantMessageId() === item().id}
                        busy={props.store.streaming()}
                        repoRoot={props.store.repoRoot()}
                        checkpointId={ckpt()?.checkpointId}
                        changedFiles={resolveChangedFilesForMessage(item().id)}
                        searchMatches={msgMatches()}
                        currentSearchMatch={currentMatchInMsg()}
                        expandStore={toolExpandStore}
                        onTextViewRef={(ref) => {
                          const id = item().id;
                          if (ref) textViewRefs.set(id, ref);
                          else textViewRefs.delete(id);
                        }}
                        onQuote={(q) => quotedMessage.set(q)}
                        onQuoteFollowUp={(ref) => props.store.addSelectionReference(ref)}
                        onOpenThread={(msg) => void props.store.comm.openThread(msg)}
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
                        onRewind={(id) => void props.store.hub.rewindToMessage(id)}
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
                        onRolledBack={() => void props.store.loadDiff(null, null, null)}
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

      <ChatApprovalTray
        pendingPermissions={pendingPermissionsOnly()}
        pendingServerApprovals={pendingServerApprovalsOnly()}
        collapsedSettledApprovals={collapsedSettledApprovals()}
        pendingQuestions={pendingQuestionsOnly()}
        onRespondPermission={(reqId, decision, note) =>
          void props.store.respondPermission(reqId, decision, note)
        }
        onDecideServerApproval={(approval, decision) =>
          void props.store.decideServerApproval(approval, decision)
        }
        onDreamBatchDecide={handleDreamBatchDecide}
        onSubmitQuestionAnswer={(reqId, answers) =>
          void props.store.submitQuestionAnswer(reqId, answers)
        }
      />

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

      {/* Unified Single-Box ZCodeComposer */}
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
        contextCompacting={props.store.compacting()}
        onCompactContext={() => void props.store.compactActiveConversation()}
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
        selectionReferences={props.store.selectionReferences()}
        onRemoveSelectionReference={(id) => props.store.removeSelectionReference(id)}
        onClearSelectionReferences={() => props.store.clearSelectionReferences()}
        onRestoreSelectionReferences={(refs) => {
          for (const r of refs) props.store.addSelectionReference(r);
        }}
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
        onRecallAfterStop={() => props.store.hub.consumeRecalledAfterStop()}
        prefillRequest={props.store.hub.composerPrefillRequest()}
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
