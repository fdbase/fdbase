/**
 * ChatStreamPane — Codync-aligned centered chat canvas (#89 & #90):
 * - Single ultra-clean 52px header (Title + optional running badge; inspector toggle lives once in TitleBar)
 * - Centered reading column (`max-w-[780px]`) with inverted `<List>`, subtle message entrance motion,
 *   smart auto-scroll + floating `回到底部` pill, and centered empty prompt
 * - Shared `MessageRichBody` (standalone `CodeBlockCard` with copy + `ToolTraceCollapsible`)
 *   and minimalist `MessageActionBar` (copy body + quote reply)
 * - Unified single-box `rounded-[22px]` Codync Composer with transparent `<Input>` (zero nested boxes),
 *   IME-safe Enter send / Shift+Enter newline, smooth Engine selector, keyboard-navigable `@mention` picker
 *   (`↑`/`↓`/`Enter`/`Esc`), quote-reply banner, and fixed `28×28` Send ↔ Stop slot
 * - Width-locked inline HITL permission cards (`/api/v1/approvals/{id}/decide` & local harness)
 */
import { cleanup, computed, effect, type JSX, keymap, List, type ListRef, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../lib/i18n";
import { activeRouteParams, typographyPrefs } from "../../lib/store";
import { EngineIcon, ToneBadge, ToneButton, ToneIcon, ToneInput, ToneTooltip } from "../../ui";
import {
  formatQuotedMessage,
  MessageActionBar,
  MessageRichBody,
} from "../bots/MessageRichBlocks";
import {
  appendMentionToken,
  type AgentWorkbenchStore,
  type PendingPermissionRequest,
  type PermissionDecision,
} from "./agentState";
import {
  AGENT_MOTION,
  createFloatingPillMotion,
  createMessageEnterMotion,
  G2,
} from "./motionPresets";
import type { ApprovalItem, ChatMessage } from "../../lib/types";

export interface ChatStreamPaneProps {
  store: AgentWorkbenchStore;
}

interface ChatQuoteRef {
  id: string;
  senderLabel: string;
  content: string;
}

function PermissionApprovalCard(props: {
  item: PendingPermissionRequest;
  onDecide: (requestId: string, decision: PermissionDecision) => void;
}): JSX.Element {
  const isPending = () => props.item.status === "pending";
  const isSubmitting = () => props.item.status === "submitting";
  const motion = createMessageEnterMotion();

  const settledLabel = () => {
    if (props.item.status === "approve_once") return t("agent.perm.approvedOnce");
    if (props.item.status === "allow_workspace") return t("agent.perm.allowedWorkspace");
    if (props.item.status === "deny") return t("agent.perm.denied");
    return props.item.toolName;
  };

  return (
    <View
      testID={`hitl-card-${props.item.requestId}`}
      style={{ ...G2, ...motion.style }}
      class="rounded-[14px] bg-panel border border-outline p-3.5 gap-2.5"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <View class="w-2 h-2 rounded-full bg-warning shrink-0" />
          <Text class="text-sm font-medium text-foreground truncate">{props.item.title}</Text>
        </View>
        <ToneBadge
          label={settledLabel()}
          tone={isPending() || isSubmitting() ? "warning" : "neutral"}
        />
      </View>

      <If when={Boolean(props.item.payloadPreview)}>
        <View style={G2} class="rounded-[8px] bg-code-bg px-3 py-2">
          <Text class="text-xs font-mono text-foreground">{props.item.payloadPreview}</Text>
        </View>
      </If>

      <If when={Boolean(props.item.error)}>
        <Text class="text-xs text-destructive">{props.item.error}</Text>
      </If>

      <If when={isPending() || isSubmitting()}>
        <View class="flex-row items-center justify-end gap-2">
          <ToneButton
            variant="ghost"
            size="sm"
            label={t("agent.perm.deny")}
            disabled={isSubmitting()}
            class="min-w-[60px]"
            testID={`hitl-deny-${props.item.requestId}`}
            onPress={() => props.onDecide(props.item.requestId, "deny")}
          />
          <ToneButton
            variant="secondary"
            size="sm"
            label={t("agent.perm.allowWorkspace")}
            disabled={isSubmitting()}
            class="min-w-[84px]"
            testID={`hitl-workspace-${props.item.requestId}`}
            onPress={() => props.onDecide(props.item.requestId, "allow_workspace")}
          />
          <ToneButton
            variant="primary"
            size="sm"
            label={t("agent.perm.allowOnce")}
            busy={isSubmitting()}
            class="min-w-[84px]"
            testID={`hitl-once-${props.item.requestId}`}
            onPress={() => props.onDecide(props.item.requestId, "approve_once")}
          />
        </View>
      </If>
    </View>
  );
}

function ServerApprovalInlineCard(props: {
  approval: ApprovalItem;
  onDecide: (approval: ApprovalItem, decision: "approved" | "rejected") => void;
}): JSX.Element {
  const submitting = signal(false);
  const motion = createMessageEnterMotion();

  const submit = async (decision: "approved" | "rejected") => {
    submitting.set(true);
    try {
      await Promise.resolve(props.onDecide(props.approval, decision));
    } finally {
      submitting.set(false);
    }
  };

  return (
    <View
      style={{ ...G2, ...motion.style }}
      class="rounded-[14px] bg-panel border border-outline p-3 gap-2"
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-sm font-medium text-foreground">{props.approval.title}</Text>
        <ToneBadge
          label={
            props.approval.status === "pending"
              ? t("agent.approval.pending")
              : props.approval.status === "approved"
                ? t("agent.approval.approved")
                : t("agent.approval.rejected")
          }
          tone={props.approval.status === "pending" ? "warning" : "neutral"}
        />
      </View>
      <If when={Boolean(props.approval.payload_preview)}>
        <View style={G2} class="rounded-[8px] bg-code-bg px-3 py-2">
          <Text class="text-xs font-mono text-foreground">{props.approval.payload_preview}</Text>
        </View>
      </If>
      <If when={props.approval.status === "pending"}>
        <View class="flex-row items-center justify-end gap-2">
          <ToneButton
            variant="ghost"
            size="sm"
            label={t("agent.perm.deny")}
            disabled={submitting()}
            class="min-w-[60px]"
            onPress={() => void submit("rejected")}
          />
          <ToneButton
            variant="primary"
            size="sm"
            label={t("agent.approval.approve")}
            busy={submitting()}
            class="min-w-[60px]"
            onPress={() => void submit("approved")}
          />
        </View>
      </If>
    </View>
  );
}

function MessageRow(props: {
  message: ChatMessage;
  onQuote: (quote: ChatQuoteRef) => void;
  onServerApproval: (approval: ApprovalItem, decision: "approved" | "rejected") => void;
}): JSX.Element {
  const showThinking = signal(false);
  const isUser = () => props.message.role === "user";
  const motion = createMessageEnterMotion();
  const senderLabel = () => (isUser() ? "我" : props.message.bot_name || "AI 助手");

  return (
    <View
      style={motion.style}
      class={`w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"}`}
    >
      <View
        style={G2}
        class={`gap-2 ${isUser() ? "max-w-[85%] rounded-[16px] px-3.5 py-2.5 bg-chat-user" : "max-w-full w-full px-1 py-1.5 bg-chat-agent"}`}
      >
        <If when={Boolean(props.message.thinking)}>
          <View class="gap-1">
            <Button
              style={AGENT_MOTION.hover}
              onPress={() => showThinking.update((v) => !v)}
              class="self-start px-2 py-0.5 rounded-[6px] bg-tint-field hover:bg-tint-strong"
            >
              <Text class="text-xs text-ink-secondary">
                {showThinking() ? t("agent.thinking.hide") : t("agent.thinking.show")}
              </Text>
            </Button>
            <If when={showThinking()}>
              <View style={G2} class="rounded-[8px] bg-code-bg px-2.5 py-2">
                <Text class="text-xs text-ink-secondary">{props.message.thinking}</Text>
              </View>
            </If>
          </View>
        </If>

        <If when={Boolean(props.message.tool_calls && props.message.tool_calls.length > 0)}>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={props.message.tool_calls ?? []} key={(tc) => tc.id}>
              {(tool) => (
                <ToneBadge
                  label={`${tool().name} · ${tool().status === "running" ? t("agent.status.running") : tool().status === "failed" ? t("agent.status.failed") : t("agent.status.done")}`}
                  tone={
                    tool().status === "failed"
                      ? "danger"
                      : tool().status === "running"
                        ? "warning"
                        : "neutral"
                  }
                />
              )}
            </Each>
          </View>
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
  // Per-field signals per NSH #7538
  const composerText = signal(activeRouteParams().initialPrompt ?? "");
  const composerFocused = signal(false);
  const steerText = signal("");
  const mentionPickerOpen = signal(false);
  const mentionActiveIdx = signal(0);
  const enginePickerOpen = signal(false);
  const scrolledUp = signal(false);
  const quotedMessage = signal<ChatQuoteRef | null>(null);

  let composerComposing = false;
  let listRef: ListRef | null = null;

  const mentionOptions = computed(() => [
    { slug: "all", label: t("agent.mentionAll"), testID: "mention-all-btn" },
    ...props.store.bots().map((b) => ({
      slug: b.slug,
      label: b.name,
      testID: `mention-bot-${b.slug}`,
    })),
  ]);

  const handleSend = async () => {
    if (composerComposing) return;
    const text = composerText().trim();
    if (!text) return;
    const quote = quotedMessage();
    const payload = quote
      ? `${formatQuotedMessage(quote.senderLabel, quote.content)}${text}`
      : text;
    composerText.set("");
    quotedMessage.set(null);
    mentionPickerOpen.set(false);
    enginePickerOpen.set(false);
    scrolledUp.set(false);
    listRef?.scrollToOffset({ offset: 0, animated: true });
    await props.store.sendPrompt(payload);
  };

  const handleSteer = async () => {
    const text = steerText().trim();
    if (!text) return;
    steerText.set("");
    await props.store.steerActiveRun(text);
  };

  const handlePickMention = (handle: string) => {
    composerText.update((cur) => appendMentionToken(cur, handle));
    mentionPickerOpen.set(false);
    mentionActiveIdx.set(0);
  };

  // Insert dispatched voice dictation transcript directly into composerText (listener-driven, zero effect signal writes)
  const stopVoiceTranscript = props.store.onVoiceTranscript((snippet) => {
    composerText.update((cur) => (cur.trim() ? `${cur.trimEnd()} ${snippet}` : snippet));
  });
  cleanup(() => {
    stopVoiceTranscript();
  });

  // Keyboard navigation (`↑`/`↓`/`Enter`/`Esc`) when `@mention` or Engine popover is open
  effect(() => {
    const unbinds: (() => void)[] = [];
    if (mentionPickerOpen()) {
      unbinds.push(
        keymap.bind(
          "down",
          () => {
            const len = mentionOptions().length;
            if (len > 0) mentionActiveIdx.update((i) => (i + 1) % len);
          },
          { when: "always" },
        ),
        keymap.bind(
          "up",
          () => {
            const len = mentionOptions().length;
            if (len > 0) mentionActiveIdx.update((i) => (i - 1 + len) % len);
          },
          { when: "always" },
        ),
        keymap.bind(
          "enter",
          () => {
            const opt = mentionOptions()[mentionActiveIdx()];
            if (opt) handlePickMention(opt.slug);
          },
          { when: "always" },
        ),
        keymap.bind(
          "escape",
          () => {
            mentionPickerOpen.set(false);
          },
          { when: "always" },
        ),
      );
    } else if (enginePickerOpen()) {
      unbinds.push(
        keymap.bind(
          "escape",
          () => {
            enginePickerOpen.set(false);
          },
          { when: "always" },
        ),
      );
    }
    return () => {
      for (const unbind of unbinds) {
        unbind();
      }
    };
  });

  return (
    <View class="flex-1 bg-background flex-col min-w-0">
      {/* Single 52px Codync Chat Header (zero duplicate inspector buttons) */}
      <View class="h-[52px] px-5 flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <Text class="text-base font-semibold text-foreground truncate">
            {props.store.activeConversation()?.title ?? t("common.newConversation")}
          </Text>
          <If when={props.store.streaming()}>
            <ToneBadge label={t("agent.status.running")} tone="warning" />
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
                const isAway = ev.offset.y > 48;
                if (isAway !== scrolledUp()) scrolledUp.set(isAway);
              }}
            >
              {(item) => (
                <MessageRow
                  message={item()}
                  onQuote={(q) => quotedMessage.set(q)}
                  onServerApproval={(approval, decision) =>
                    void props.store.decideServerApproval(approval, decision)
                  }
                />
              )}
            </List>
          </View>
        </If>

        {/* Subtle Floating Jump-to-Bottom Pill */}
        <If when={scrolledUp()}>
          <FloatingScrollBottomPill
            onPress={() => {
              scrolledUp.set(false);
              listRef?.scrollToOffset({ offset: 0, animated: true });
            }}
          />
        </If>
      </View>

      {/* Pending Inline HITL Permission Approvals & Server Approvals */}
      <If
        when={
          props.store.pendingPermissions().length > 0 ||
          props.store.serverApprovals().length > 0
        }
      >
        <View class="items-center px-5 pb-2">
          <View class="w-full max-w-[780px] gap-2">
            <Each of={props.store.pendingPermissions()} key={(p) => p.requestId}>
              {(perm) => (
                <PermissionApprovalCard
                  item={perm()}
                  onDecide={(reqId, decision) =>
                    void props.store.respondPermission(reqId, decision)
                  }
                />
              )}
            </Each>
            <Each of={props.store.serverApprovals()} key={(a) => a.id}>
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

      {/* Active Local Run Steer Input */}
      <If when={props.store.streaming() && Boolean(props.store.activeRunId())}>
        <View class="items-center px-5 pb-2">
          <View class="w-full max-w-[780px] flex-row items-center gap-2">
            <ToneInput
              value={steerText()}
              placeholder={t("agent.steerPlaceholder")}
              accessibilityLabel={t("agent.steerA11y")}
              testID="agent-steer-input"
              class="flex-1"
              onChange={(v) => steerText.set(v)}
              onSubmit={() => void handleSteer()}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("agent.steerBtn")}
              testID="agent-steer-btn"
              onPress={() => void handleSteer()}
            />
          </View>
        </View>
      </If>

      {/* Floating Pickers (Engine & @mention) */}
      <If when={enginePickerOpen()}>
        <View class="items-center px-5 pb-1.5">
          <View class="w-full max-w-[780px] items-start">
            <View
              testID="agent-engine-picker"
              style={AGENT_MOTION.popover}
              class="w-[260px] self-start rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
            >
              <Button
                testID="engine-opt-space"
                style={AGENT_MOTION.hover}
                onPress={() => {
                  props.store.selectedEngineId.set("space:default");
                  enginePickerOpen.set(false);
                }}
                class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${props.store.selectedEngineId() === "space:default" ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
              >
                <View class="flex-row items-center gap-2.5 min-w-0">
                  <EngineIcon engineId="space:default" size={16} />
                  <Text class="text-sm font-medium text-foreground">{t("agent.spaceModel")}</Text>
                </View>
                <If when={props.store.selectedEngineId() === "space:default"}>
                  <ToneIcon name="check" size={14} class="tint-foreground" />
                </If>
              </Button>
              <Each of={props.store.availableHarnesses()} key={(h) => h.id}>
                {(agent) => {
                  const key = () => `harness:${agent().id}`;
                  return (
                    <Button
                      testID={`engine-opt-${agent().id}`}
                      style={AGENT_MOTION.hover}
                      onPress={() => {
                        props.store.selectedEngineId.set(key());
                        enginePickerOpen.set(false);
                      }}
                      class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${props.store.selectedEngineId() === key() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
                    >
                      <View class="flex-row items-center gap-2.5 min-w-0">
                        <EngineIcon engineId={agent().id} size={16} />
                        <Text class="text-sm font-medium text-foreground">{agent().name}</Text>
                      </View>
                      <If when={props.store.selectedEngineId() === key()}>
                        <ToneIcon name="check" size={14} class="tint-foreground" />
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </View>
        </View>
      </If>

      <If when={mentionPickerOpen()}>
        <View class="items-center px-5 pb-1.5">
          <View
            testID="agent-mention-picker"
            style={AGENT_MOTION.popover}
            class="w-full max-w-[780px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
          >
            <Each of={mentionOptions()} key={(m) => m.slug}>
              {(opt, idx) => (
                <Button
                  testID={opt().testID}
                  style={AGENT_MOTION.hover}
                  selected={mentionActiveIdx() === idx()}
                  onPress={() => handlePickMention(opt().slug)}
                  class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between ${mentionActiveIdx() === idx() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
                >
                  <Text class="text-sm font-medium text-foreground">@{opt().slug}</Text>
                  <Text class="text-xs text-ink-tertiary">{opt().label}</Text>
                </Button>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Unified Single-Box Floating Codync Composer (22px outer / 10px pad -> 12px inner concentric) */}
      <View class="items-center px-5 pb-4">
        <View
          style={AGENT_MOTION.hover}
          class={`w-full max-w-[780px] rounded-[22px] bg-composer border shadow-tone-s p-2.5 gap-2 ${composerFocused() ? "border-ring" : "border-border hover:border-outline"}`}
        >
          <If when={Boolean(quotedMessage())}>
            <View
              testID="agent-quote-banner"
              style={G2}
              class="rounded-[12px] bg-tint-field px-3 py-1.5 flex-row items-center justify-between gap-2"
            >
              <Text class="text-xs text-ink-secondary truncate flex-1">
                {`引用 ${quotedMessage()?.senderLabel ?? ""}：${(quotedMessage()?.content ?? "").replace(/\s+/g, " ").trim()}`}
              </Text>
              <Button
                testID="agent-quote-clear"
                style={AGENT_MOTION.press}
                onPress={() => quotedMessage.set(null)}
                class="w-5 h-5 rounded-full items-center justify-center hover:bg-tint-strong"
              >
                <ToneIcon name="x" size={11} class="tint-ink-secondary" />
              </Button>
            </View>
          </If>

          <Input
            value={composerText()}
            placeholder={t("agent.composerPlaceholder")}
            multiline={true}
            autoCorrect={false}
            spellCheck={false}
            submitBehavior="submit"
            accessibilityLabel={t("agent.composerA11y")}
            testID="agent-composer-input"
            style={{ fontWeight: typographyPrefs().uiFontWeight }}
            class="w-full min-h-[40px] max-h-[160px] px-1.5 pt-0.5 text-base text-foreground placeholder:text-ink-tertiary bg-transparent"
            onFocus={() => composerFocused.set(true)}
            onBlur={() => composerFocused.set(false)}
            onCompositionChange={({ composing }) => {
              composerComposing = composing;
            }}
            onChange={({ value }) => composerText.set(value)}
            onSubmit={() => {
              if (!composerComposing) void handleSend();
            }}
          />

          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5">
              {/* Compact Engine Selector Pill (12px concentric inside 22px - 10px) */}
              <Button
                testID="agent-engine-trigger"
                accessibilityLabel={t("agent.selectEngineA11y")}
                style={AGENT_MOTION.press}
                onPress={() => {
                  mentionPickerOpen.set(false);
                  enginePickerOpen.update((v) => !v);
                }}
                class="h-7 px-2.5 rounded-[12px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5"
              >
                <EngineIcon engineId={props.store.selectedEngineId()} size={14} />
                <Text class="text-xs font-medium text-foreground">
                  {props.store.selectedEngineLabel()}
                </Text>
                <ToneIcon name="chevron-down" size={12} class="tint-ink-secondary" />
              </Button>

              <Button
                testID="agent-mention-trigger"
                accessibilityLabel={t("agent.mentionBotA11y")}
                selected={mentionPickerOpen()}
                tooltip={<ToneTooltip label={t("agent.mentionTooltip")} placement="top" />}
                style={AGENT_MOTION.press}
                onPress={() => {
                  enginePickerOpen.set(false);
                  mentionActiveIdx.set(0);
                  mentionPickerOpen.update((v) => !v);
                }}
                class={`h-7 px-2.5 rounded-[12px] items-center justify-center active:scale-[0.98] ${mentionPickerOpen() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"}`}
              >
                <Text class="text-xs font-medium text-ink-secondary">@</Text>
              </Button>

              <Button
                testID="agent-voice-toggle"
                accessibilityLabel={
                  props.store.voiceDictationActive()
                    ? t("agent.voiceStopA11y")
                    : t("agent.voiceStartA11y")
                }
                selected={props.store.voiceDictationActive()}
                tooltip={
                  <ToneTooltip
                    label={
                      props.store.voiceDictationActive()
                        ? t("agent.voiceStopTooltip")
                        : t("agent.voiceStartTooltip")
                    }
                    placement="top"
                  />
                }
                style={AGENT_MOTION.press}
                onPress={() => void props.store.toggleVoiceDictation()}
                class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.96] ${props.store.voiceDictationActive() ? "bg-destructive" : "bg-transparent hover:bg-tint-field"}`}
              >
                <ToneIcon
                  name="mic"
                  size={14}
                  class={
                    props.store.voiceDictationActive()
                      ? "tint-destructive-foreground"
                      : "tint-ink-secondary"
                  }
                />
              </Button>
            </View>

            {/* Fixed 28x28 circular Send <-> Stop slot (zero width shift) */}
            <If
              when={props.store.streaming()}
              else={
                <Button
                  testID="agent-send-btn"
                  accessibilityLabel={t("agent.send")}
                  disabled={!composerText().trim()}
                  tooltip={<ToneTooltip label={t("agent.send")} shortcut="⏎" placement="top" />}
                  style={AGENT_MOTION.press}
                  onPress={() => void handleSend()}
                  class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.95] ${composerText().trim() ? "bg-primary" : "bg-tint-field"}`}
                >
                  <Text
                    class={`text-xs font-semibold ${composerText().trim() ? "text-primary-foreground" : "text-ink-tertiary"}`}
                  >
                    ↑
                  </Text>
                </Button>
              }
            >
              <Button
                testID="agent-cancel-btn"
                accessibilityLabel={t("agent.stop")}
                tooltip={<ToneTooltip label={t("agent.stop")} placement="top" />}
                style={AGENT_MOTION.press}
                onPress={() => void props.store.cancelActiveRun()}
                class="w-7 h-7 rounded-full bg-primary items-center justify-center active:scale-[0.95]"
              >
                <View class="w-2.5 h-2.5 rounded-[2px] bg-primary-foreground" />
              </Button>
            </If>
          </View>
        </View>
      </View>
    </View>
  );
}
