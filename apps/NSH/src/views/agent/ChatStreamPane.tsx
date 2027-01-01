/**
 * ChatStreamPane — ZCode-grade centered chat canvas (`core.chat`) (ZC-02/04/05/06/14/16/17/18/19/26/29/32/33):
 * - Single 52px header with Title, running badge, Runtime Inspector & Session Diagnostics quick triggers
 * - Centered reading column (`max-w-[780px]`) with inverted `<List>`, Live-Only entrance guard
 *   (`seenMessageIds`), TTFT locked-height 30Hz breath -> 140ms first-token reveal, scroll-aware
 *   delta coalescing (`16ms` bottom / `80ms` scrolled up), and `ListRef.measureScrollPosition` memory
 * - Shared `ScrollToBottomPill`, `HitlApprovalCard`, `AskUserQuestionCard`, `TurnFileSummaryCard`,
 *   `TimelineMarkerDivider`, `TurnNavigatorRail`, `StreamRecoveryBanner`, and `⌘F` `ConversationFindBar`
 * - Zero duplicate steer input (single unified `ZCodeComposer` handles Steer / Queue / Edit / Modes)
 * - Zero `text-[11px]`, zero `transition-all`, zero hardcoded Chinese.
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
  reduceMotion,
  signal,
  Text,
  View,
} from "nsh";
import { Button, type TextViewRange } from "nsh/base";
import { t } from "../../lib/i18n";
import { activeRouteParams, currentUser, navigate, windowActive, windowWidth } from "../../lib/store";
import type { ApprovalItem, ChatMessage } from "../../lib/types";
import { ToneBadge, ToneButton, ToneIcon, ToneTooltip } from "../../ui";
import {
  formatQuotedMessage,
  MessageActionBar,
  MessageRichBody,
} from "../bots/MessageRichBlocks";
import type { AgentWorkbenchStore } from "./agentState";
import { AskUserQuestionCard } from "./AskUserQuestionCard";
import { extractFileLinksFromText } from "./chatFileLinks";
import {
  createConversationFindIndex,
  reanchorFindCursor,
} from "./conversationFind";
import { ConversationFindBar } from "./ConversationFindBar";
import { HitlApprovalCard } from "./HitlApprovalCard";
import {
  AGENT_MOTION,
  createMessageEnterMotion,
  createTtftBreathSpec,
  G2,
  resolveMotionStyle,
} from "./motionPresets";
import { ReasoningBlock } from "./ReasoningBlock";
import { ScrollToBottomPill } from "./ScrollToBottomPill";
import { StreamRecoveryBanner } from "./StreamRecoveryBanner";
import { TimelineMarkerDivider } from "./TimelineMarkerDivider";
import { ToolGroupBlock } from "./ToolGroupBlock";
import { TurnFileSummaryCard } from "./TurnFileSummaryCard";
import { type TurnNavigatorEntry, TurnNavigatorRail } from "./TurnNavigatorRail";
import { type ComposerQuoteRef, ZCodeComposer } from "./ZCodeComposer";
import {
  chatToolCallsToUnifiedSteps,
  createInitialStreamScrollFollowState,
  formatApprovalPresentation,
  resolveStreamScrollFollowState,
  type StreamScrollFollowState,
} from "./zcodeChatModel";

export interface ChatStreamPaneProps {
  store: AgentWorkbenchStore;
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

function formatMessageTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16) || "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function MessageRow(props: {
  message: ChatMessage;
  isLive: boolean;
  isLastAssistant: boolean;
  repoRoot: string;
  checkpointId?: string | null;
  changedFiles?: { path: string; added: number; deleted: number }[];
  searchMatches?: TextViewRange[];
  currentSearchMatch?: number | null;
  onQuote: (quote: ComposerQuoteRef) => void;
  onEditResend?: (msg: ChatMessage) => void;
  onRegenerate?: (msgId: string) => void;
  onServerApproval: (approval: ApprovalItem, decision: "approved" | "rejected") => void;
  onOpenFile: (relPath: string, line?: number | null, endLine?: number | null) => void;
  onOpenBackgroundTask: (taskId: string) => void;
  onInspectSubagent: (step: ReturnType<typeof chatToolCallsToUnifiedSteps>[number]) => void;
  onSendToTerminal: (code: string) => void;
  onSaveAsPage: (code: string, language?: string) => void;
  onRolledBack: () => void;
}): JSX.Element {
  const isUser = () => props.message.role === "user";
  const motion = createMessageEnterMotion(props.isLive);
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
  const fileLinks = computed(() =>
    isUser() ? [] : extractFileLinksFromText(props.message.content ?? ""),
  );

  return (
    <View
      testID={`agent-msg-${props.message.id}`}
      style={motion.style}
      class={`group w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"}`}
    >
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

        <If when={Boolean(props.message.tool_calls && props.message.tool_calls.length > 0)}>
          <ToolGroupBlock
            steps={chatToolCallsToUnifiedSteps(props.message.tool_calls ?? [], props.isLive)}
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
            onSendToTerminal={props.onSendToTerminal}
            onSaveAsPage={(payload) => props.onSaveAsPage(payload.code, payload.language)}
            onOpenFileLink={(link) => props.onOpenFile(link.path, link.startLine ?? null, link.endLine ?? null)}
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
                  onPress={() => props.onOpenFile(link().relPath, link().line, link().endLine)}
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

        <If when={props.message.approval}>
          {(approval) => {
            const pres = formatApprovalPresentation({
              title: approval().title,
              toolName: approval().tool_name,
              payloadPreview: approval().payload_preview,
            });
            return (
              <HitlApprovalCard
                approvalId={approval().id}
                testID={`server-approval-${approval().id}`}
                title={pres.title}
                detail={pres.payloadPreview}
                toolCode={pres.toolCode}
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
            );
          }}
        </If>
      </View>

      <If when={!props.message.streaming && Boolean(props.message.content.trim())}>
        <MessageActionBar
          content={props.message.content}
          timestamp={formatMessageTime(props.message.created_at)}
          hoverReveal={true}
          align={isUser() ? "end" : "start"}
          testIDPrefix={`agent-msg-${props.message.id}`}
          onQuote={() =>
            props.onQuote({
              id: props.message.id,
              senderLabel: senderLabel(),
              content: props.message.content,
            })
          }
          onEditResend={
            isUser() && props.onEditResend ? () => props.onEditResend?.(props.message) : undefined
          }
          onRegenerate={
            !isUser() && props.isLastAssistant && props.onRegenerate
              ? () => props.onRegenerate?.(props.message.id)
              : undefined
          }
        />
      </If>
    </View>
  );
}

export function ChatStreamPane(props: ChatStreamPaneProps): JSX.Element {
  const scrollFollow = signal<StreamScrollFollowState>(createInitialStreamScrollFollowState());
  const quotedMessage = signal<ComposerQuoteRef | null>(null);
  const findOpen = signal(false);
  const findQuery = signal("");
  const findCursor = signal(-1);
  const activeTurnNavId = signal<string | null>(null);

  let listRef: ListRef | null = null;
  let findAnchor: { messageId: string; matchIdx: number } | null = null;
  let scrollMeasureTimer: ReturnType<typeof setTimeout> | null = null;
  let lastConvForScroll = "";
  const findIndex = createConversationFindIndex();
  const seenMessageIds = new Set<string>();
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
    unbindFindKey();
    if (scrollMeasureTimer) {
      clearTimeout(scrollMeasureTimer);
      scrollMeasureTimer = null;
    }
    findIndex.clear();
  });

  // Track conversation switches: save & restore scroll position via native `measureScrollPosition`
  effect(() => {
    const convId = props.store.activeConversationId();
    if (convId === lastConvForScroll) return;
    lastConvForScroll = convId;
    seenMessageIds.clear();
    for (const m of props.store.messages()) {
      seenMessageIds.add(m.id);
    }
    lastSeenMessageCount = props.store.messages().length;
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

  const turnNavEntries = computed<TurnNavigatorEntry[]>(() => {
    const entries: TurnNavigatorEntry[] = [];
    for (const msg of props.store.messages()) {
      if (msg.role !== "user") continue;
      const excerpt = msg.content.replace(/\s+/g, " ").trim().slice(0, 42);
      entries.push({
        messageId: msg.id,
        index: entries.length,
        excerpt: excerpt || t("common.newConversation"),
      });
    }
    return entries;
  });

  const lastAssistantId = computed<string | null>(() => {
    const list = props.store.messages();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].role === "assistant") return list[i].id;
    }
    return null;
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

  const handleSend = async (rawText: string) => {
    const quote = quotedMessage();
    const payload = quote
      ? `${formatQuotedMessage(quote.senderLabel, quote.content)}${rawText}`
      : rawText;
    quotedMessage.set(null);
    scrollFollow.set(createInitialStreamScrollFollowState());
    props.store.setStreamAwayFromBottom(false);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.store.sendPrompt(payload);
  };

  const isWideForRail = () => windowWidth() >= 1120;

  return (
    <View class="flex-1 bg-background flex-col min-w-[360px]">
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
          }}
        />
      </View>

      {/* Centered Reading Column + Optional Turn Navigator Rail */}
      <View class="flex-1 min-h-0 flex-row">
        <View class="flex-1 min-h-0 items-center relative">
          <If
            when={props.store.invertedMessages().length > 0}
            else={
              <View class="flex-1 w-full max-w-[780px] items-center justify-center px-5">
                <Text class="text-xl font-semibold text-foreground">
                  {t("agent.emptyGreeting")}
                </Text>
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
                  const msgId = item().id;
                  const isLive = Boolean(item().streaming) && !seenMessageIds.has(msgId);
                  seenMessageIds.add(msgId);
                  const msgMarkers = () =>
                    props.store.timelineMarkers().filter((mk) => mk.afterMessageId === msgId);
                  const ckpt = () => props.store.turnCheckpoints()[msgId];
                  const msgMatches = () => findSnapshot().matchesByMessage.get(msgId);
                  const currentMatchInMsg = () => {
                    const idx = effectiveFindCursor();
                    if (idx < 0) return null;
                    const hit = findSnapshot().matches[idx];
                    return hit && hit.messageId === msgId ? hit.matchIdx : null;
                  };

                  return (
                    <View class="w-full">
                      <MessageRow
                        message={item()}
                        isLive={isLive}
                        isLastAssistant={lastAssistantId() === msgId}
                        repoRoot={props.store.repoRoot()}
                        checkpointId={ckpt()?.checkpointId}
                        changedFiles={ckpt()?.files}
                        searchMatches={msgMatches()}
                        currentSearchMatch={currentMatchInMsg()}
                        onQuote={(q) => quotedMessage.set(q)}
                        onEditResend={(msg) => props.store.startEditMessage(msg)}
                        onRegenerate={(id) => void props.store.regenerateMessage(id)}
                        onServerApproval={(approval, decision) =>
                          void props.store.decideServerApproval(approval, decision)
                        }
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
            visible={!scrollFollow().following}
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
              onOpenProviders={() => navigate("settings", { settingsSection: "providers" })}
              onDismiss={() => props.store.streamError.set(null)}
            />
          </View>
        </View>
      </If>

      {/* Pending Inline HITL Approvals & AskUserQuestion Cards (ZC-05 / ZC-26) */}
      <If
        when={
          props.store.pendingPermissions().length > 0 ||
          props.store.serverApprovals().length > 0 ||
          props.store.pendingQuestions().length > 0
        }
      >
        <View class="items-center px-5 pb-2 shrink-0">
          <View class="w-full max-w-[780px] gap-2">
            <Each of={props.store.pendingPermissions()} key={(p) => p.requestId}>
              {(perm) => {
                const pres = () =>
                  formatApprovalPresentation({
                    title: perm().title,
                    toolName: perm().toolName,
                    payloadPreview: perm().payloadPreview,
                  });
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
                    detail={pres().payloadPreview}
                    toolCode={pres().toolCode}
                    riskLevel={perm().riskLevel}
                    status={cardStatus()}
                    submitting={perm().status === "submitting"}
                    error={perm().error}
                    settledLabel={settledLabel()}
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

            <Each of={props.store.serverApprovals()} key={(a) => a.id}>
              {(approval) => {
                const pres = () =>
                  formatApprovalPresentation({
                    title: approval().title,
                    toolName: approval().tool_name,
                    payloadPreview: approval().payload_preview,
                  });
                return (
                  <HitlApprovalCard
                    approvalId={approval().id}
                    testID={`server-approval-${approval().id}`}
                    title={pres().title}
                    detail={pres().payloadPreview}
                    toolCode={pres().toolCode}
                    riskLevel={approval().risk_level ?? "medium"}
                    status={approval().status}
                    showAllowWorkspace={false}
                    enableShortcuts={false}
                    isLive={true}
                    onDecision={(decision) => {
                      void props.store.decideServerApproval(
                        approval(),
                        decision === "reject" ? "rejected" : "approved",
                      );
                    }}
                  />
                );
              }}
            </Each>

            <Each of={props.store.pendingQuestions()} key={(q) => q.requestId}>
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
        initialText={activeRouteParams().initialPrompt ?? ""}
        draftKey={props.store.activeConversationId() || "agent:draft"}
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
        onOpenProviderSettings={() => navigate("settings", { settingsSection: "providers" })}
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
        repoRoot={props.store.repoRoot()}
        mentionOptions={mentionOptions()}
        autoMentionTrigger={true}
        voiceDictationActive={props.store.voiceDictationActive()}
        onToggleVoice={() => void props.store.toggleVoiceDictation()}
        onRegisterTextAppender={(appender) => props.store.onVoiceTranscript(appender)}
        onSelectModel={(model) => props.store.selectGatewayModel(model)}
        onSelectEngine={(engineId) => props.store.selectEngine(engineId)}
        onCycleEffort={() => props.store.cycleReasoningEffort()}
        onClearQuote={() => quotedMessage.set(null)}
        onRemoveQueued={(id) => props.store.removeQueuedMessage(id)}
        onSend={handleSend}
        onEnqueue={(text) => props.store.enqueueMessage(text)}
        onSteer={
          props.store.activeRunId()
            ? (text) => void props.store.steerActiveRun(text)
            : undefined
        }
        onStop={() => void props.store.cancelActiveRun()}
      />
    </View>
  );
}
