/**
 * ChatStreamPane — ZCode-grade centered chat canvas (`core.chat`):
 * - Single ultra-clean 52px header (Title + optional running badge)
 * - Centered reading column (`max-w-[780px]`) with inverted `<List>`, subtle message entrance motion,
 *   smart auto-scroll + floating `回到底部` pill, and centered empty prompt
 * - ZCode-style `ReasoningBlock` & `ToolGroupBlock`
 * - P0-2 enhancements:
 *   - Clickable `fdb://` link & written Page/Table asset chips opening right-hand split `AssetPreviewPane`
 *   - User message inline 「编辑并重发」 (IME-safe) & Assistant message 「重新生成」
 *   - Context Compaction visual divider + expandable summary card
 *   - Unified `ZCodeComposer` wired with attachments, Space `@` mentions, and `/` slash commands
 */
import { computed, type JSX, List, type ListRef, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../lib/i18n";
import { activeRouteParams, typographyPrefs } from "../../lib/store";
import type { ApprovalItem, ChatMessage } from "../../lib/types";
import { ToneBadge, ToneButton, ToneIcon, ToneInput } from "../../ui";
import {
  formatQuotedMessage,
  MessageActionBar,
  MessageRichBody,
} from "../bots/MessageRichBlocks";
import {
  type AgentWorkbenchStore,
  type PendingPermissionRequest,
  type PermissionDecision,
} from "./agentState";
import {
  type CompactionPayload,
  decodeCompactionMessage,
  extractFdbAssetRefsFromText,
  extractWrittenAssetsFromToolCalls,
  type FdbAssetRef,
} from "./chatP02Model";
import {
  AGENT_MOTION,
  createFloatingPillMotion,
  createMessageEnterMotion,
  G2,
} from "./motionPresets";
import { ReasoningBlock } from "./ReasoningBlock";
import { ToolGroupBlock } from "./ToolGroupBlock";
import { type ComposerMentionOption, type ComposerQuoteRef, ZCodeComposer } from "./ZCodeComposer";
import {
  chatToolCallsToUnifiedSteps,
  formatApprovalPresentation,
} from "./zcodeChatModel";

export interface ChatStreamPaneProps {
  store: AgentWorkbenchStore;
}

function PermissionApprovalCard(props: {
  item: PendingPermissionRequest;
  onDecide: (requestId: string, decision: PermissionDecision) => void;
}): JSX.Element {
  const isPending = () => props.item.status === "pending";
  const isSubmitting = () => props.item.status === "submitting";
  const motion = createMessageEnterMotion();

  const presentation = () =>
    formatApprovalPresentation({
      title: props.item.title,
      toolName: props.item.toolName,
      payloadPreview: props.item.payloadPreview,
    });

  const settledLabel = () => {
    if (props.item.status === "approve_once") return t("agent.perm.approvedOnce");
    if (props.item.status === "allow_workspace") return t("agent.perm.allowedWorkspace");
    if (props.item.status === "deny") return t("agent.perm.denied");
    return t("agent.approval.pending");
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
          <Text class="text-sm font-medium text-foreground truncate">{presentation().title}</Text>
          <If when={Boolean(presentation().toolCode)}>
            <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
              {presentation().toolCode ?? ""}
            </Text>
          </If>
        </View>
        <ToneBadge
          label={settledLabel()}
          tone={isPending() || isSubmitting() ? "warning" : "neutral"}
        />
      </View>

      <If when={Boolean(presentation().payloadPreview)}>
        <View style={G2} class="rounded-[8px] bg-code-bg px-3 py-2">
          <Text class="text-xs font-mono text-foreground">{presentation().payloadPreview}</Text>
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

  const presentation = () =>
    formatApprovalPresentation({
      title: props.approval.title,
      toolName: props.approval.tool_name,
      payloadPreview: props.approval.payload_preview,
    });

  return (
    <View
      testID={`server-approval-${props.approval.id}`}
      style={{ ...G2, ...motion.style }}
      class="rounded-[14px] bg-panel border border-outline p-3 gap-2"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <View
            class={`w-2 h-2 rounded-full shrink-0 ${
              props.approval.status === "pending"
                ? "bg-warning"
                : props.approval.status === "approved"
                  ? "bg-added"
                  : "bg-destructive"
            }`}
          />
          <Text class="text-sm font-medium text-foreground truncate">{presentation().title}</Text>
          <If when={Boolean(presentation().toolCode)}>
            <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
              {presentation().toolCode ?? ""}
            </Text>
          </If>
        </View>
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
      <If when={Boolean(presentation().payloadPreview)}>
        <View style={G2} class="rounded-[8px] bg-code-bg px-3 py-2">
          <Text class="text-xs font-mono text-foreground">{presentation().payloadPreview}</Text>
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

function CompactionDividerCard(props: {
  messageId: string;
  payload: CompactionPayload;
}): JSX.Element {
  const expanded = signal(false);
  return (
    <View testID={`compaction-divider-${props.messageId}`} class="w-full py-2.5 gap-2">
      <View class="w-full flex-row items-center gap-2.5">
        <View class="flex-1 h-[1px] bg-border" />
        <Button
          testID={`compaction-toggle-${props.messageId}`}
          style={AGENT_MOTION.press}
          onPress={() => expanded.update((v) => !v)}
          class="px-2.5 py-1 rounded-full bg-tint-field hover:bg-tint-strong border border-border flex-row items-center gap-1.5"
        >
          <ToneIcon name="layers" size={11} class="tint-ink-secondary" />
          <Text class="text-[11px] font-medium text-ink-secondary">
            {`上下文已压缩 · 折叠 ${props.payload.compactedCount} 条历史消息`}
          </Text>
          <ToneIcon
            name={expanded() ? "chevron-down" : "chevron-right"}
            size={11}
            class="tint-ink-tertiary"
          />
        </Button>
        <View class="flex-1 h-[1px] bg-border" />
      </View>

      <If when={expanded()}>
        <View
          testID={`compaction-summary-${props.messageId}`}
          style={G2}
          class="rounded-[12px] bg-panel border border-border px-3.5 py-2.5 gap-1"
        >
          <Text class="text-xs font-medium text-foreground">历史上下文摘要</Text>
          <Text class="text-xs text-ink-secondary leading-relaxed">{props.payload.summary}</Text>
        </View>
      </If>
    </View>
  );
}

function assetChipIcon(kind: FdbAssetRef["kind"]) {
  if (kind === "table" || kind === "record") return "table-2" as const;
  if (kind === "page") return "book-open" as const;
  if (kind === "code") return "code" as const;
  return "file-text" as const;
}

function MessageRow(props: {
  message: ChatMessage;
  streaming: boolean;
  onQuote: (quote: ComposerQuoteRef) => void;
  onEditResend: (userMsgId: string, newContent: string) => void | Promise<void>;
  onRegenerate: (assistantMsgId: string) => void | Promise<void>;
  onOpenAsset: (refOrUri: string | FdbAssetRef) => void;
  onServerApproval: (approval: ApprovalItem, decision: "approved" | "rejected") => void;
}): JSX.Element {
  const compaction = () => decodeCompactionMessage(props.message);
  const isUser = () => props.message.role === "user";
  const editing = signal(false);
  const editDraft = signal("");
  let editComposing = false;

  const motion = createMessageEnterMotion();
  const senderLabel = () => (isUser() ? "我" : props.message.bot_name || "AI 助手");
  const thinkingStreaming = () =>
    Boolean(props.message.streaming) && !props.message.thinking_done;

  const assetRefs = computed<FdbAssetRef[]>(() => {
    if (isUser()) return [];
    const fromText = extractFdbAssetRefsFromText(props.message.content);
    const fromTools = extractWrittenAssetsFromToolCalls(props.message.tool_calls);
    const merged: FdbAssetRef[] = [];
    const seen = new Set<string>();
    for (const r of [...fromText, ...fromTools]) {
      if (!seen.has(r.uri)) {
        seen.add(r.uri);
        merged.push(r);
      }
    }
    return merged;
  });

  const startEdit = () => {
    editDraft.set(props.message.content);
    editing.set(true);
  };

  const commitEdit = async () => {
    if (editComposing) return;
    const next = editDraft().trim();
    editing.set(false);
    if (!next) return;
    await Promise.resolve(props.onEditResend(props.message.id, next));
  };

  return (
    <If
      when={Boolean(compaction())}
      else={
        <View
          testID={`agent-msg-${props.message.id}`}
          style={motion.style}
          class={`w-full py-1.5 gap-1 ${isUser() ? "items-end" : "items-start"}`}
        >
          <View
            style={G2}
            class={`gap-2 ${
              isUser()
                ? editing()
                  ? "w-full max-w-[90%] rounded-[16px] px-3.5 py-2.5 bg-panel border border-ring"
                  : "max-w-[85%] rounded-[16px] px-3.5 py-2.5 bg-chat-user"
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

            <If when={Boolean(props.message.tool_calls && props.message.tool_calls.length > 0)}>
              <ToolGroupBlock
                steps={chatToolCallsToUnifiedSteps(props.message.tool_calls ?? [])}
                testIDPrefix={`agent-msg-${props.message.id}`}
              />
            </If>

            <If
              when={editing()}
              else={
                <MessageRichBody
                  content={props.message.content}
                  streaming={props.message.streaming}
                  isUser={isUser()}
                  onLinkPress={(url) => {
                    if (url.toLowerCase().startsWith("fdb://")) {
                      props.onOpenAsset(url);
                    }
                  }}
                  testIDPrefix={`agent-msg-${props.message.id}`}
                />
              }
            >
              <View testID={`agent-msg-${props.message.id}-edit-box`} class="gap-2 w-full">
                <Input
                  value={editDraft()}
                  multiline={true}
                  autoFocus={true}
                  accessibilityLabel="编辑消息内容"
                  testID={`agent-msg-${props.message.id}-edit-input`}
                  style={{ fontWeight: typographyPrefs().uiFontWeight }}
                  class="w-full min-h-[44px] max-h-[140px] text-sm text-foreground bg-transparent"
                  onCompositionChange={({ composing }) => {
                    editComposing = composing;
                  }}
                  onChange={({ value }) => editDraft.set(value)}
                  onSubmit={() => {
                    if (!editComposing) void commitEdit();
                  }}
                />
                <View class="flex-row items-center justify-end gap-1.5">
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    label="取消"
                    testID={`agent-msg-${props.message.id}-edit-cancel`}
                    onPress={() => editing.set(false)}
                  />
                  <ToneButton
                    variant="primary"
                    size="sm"
                    label="保存并重发"
                    testID={`agent-msg-${props.message.id}-edit-submit`}
                    onPress={() => void commitEdit()}
                  />
                </View>
              </View>
            </If>

            {/* Clickable fdb:// Citation & Written Asset Preview Chips */}
            <If when={assetRefs().length > 0}>
              <View
                testID={`agent-msg-${props.message.id}-assets`}
                class="flex-row flex-wrap items-center gap-1.5 pt-0.5"
              >
                <Each of={assetRefs()} key={(r) => r.uri}>
                  {(asset) => (
                    <Button
                      testID={`asset-chip-${asset().id}`}
                      style={AGENT_MOTION.press}
                      onPress={() => props.onOpenAsset(asset())}
                      class="px-2.5 py-1 rounded-[10px] bg-tint-field hover:bg-tint-strong border border-border flex-row items-center gap-1.5 active:scale-[0.98]"
                    >
                      <ToneIcon
                        name={assetChipIcon(asset().kind)}
                        size={12}
                        class="tint-foreground shrink-0"
                      />
                      <Text class="text-xs font-medium text-foreground max-w-[180px] truncate">
                        {asset().label}
                      </Text>
                      <ToneIcon name="eye" size={11} class="tint-ink-tertiary shrink-0" />
                    </Button>
                  )}
                </Each>
              </View>
            </If>

            <If when={props.message.approval}>
              {(approval) => (
                <ServerApprovalInlineCard
                  approval={approval()}
                  onDecide={props.onServerApproval}
                />
              )}
            </If>
          </View>

          <If when={!props.message.streaming && !editing() && Boolean(props.message.content.trim())}>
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
              onEdit={isUser() && !props.streaming ? startEdit : undefined}
              onRegenerate={
                !isUser() && !props.streaming
                  ? () => void props.onRegenerate(props.message.id)
                  : undefined
              }
            />
          </If>
        </View>
      }
    >
      <CompactionDividerCard
        messageId={props.message.id}
        payload={compaction()!}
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
  // Independent per-field signal per NSH #7538
  const steerText = signal("");
  const scrolledUp = signal(false);
  const quotedMessage = signal<ComposerQuoteRef | null>(null);

  let listRef: ListRef | null = null;

  const mentionOptions = computed<ComposerMentionOption[]>(() => [
    {
      slug: "all",
      label: "@all",
      subtitle: t("agent.mentionAll"),
      kind: "bot",
      testID: "mention-all-btn",
    },
    ...props.store.bots().map((b) => ({
      slug: b.slug,
      label: `@${b.slug}`,
      subtitle: b.name,
      kind: "bot" as const,
      testID: `mention-bot-${b.slug}`,
    })),
    ...props.store.spaceMentions(),
  ]);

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

  const handleSteer = async () => {
    const text = steerText().trim();
    if (!text) return;
    steerText.set("");
    await props.store.steerActiveRun(text);
  };

  return (
    <View class="flex-1 bg-background flex-col min-w-0">
      {/* Single 52px Chat Header */}
      <View class="h-[52px] px-5 flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <Text testID="agent-chat-title" class="text-base font-semibold text-foreground truncate">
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
                  streaming={props.store.streaming()}
                  onQuote={(q) => quotedMessage.set(q)}
                  onEditResend={(msgId, nextText) =>
                    void props.store.editAndResendMessage(msgId, nextText)
                  }
                  onRegenerate={(msgId) =>
                    void props.store.regenerateAssistantMessage(msgId)
                  }
                  onOpenAsset={(refOrUri) => void props.store.openAssetPreview(refOrUri)}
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

      {/* Unified ZCode Single-Box Native Composer */}
      <ZCodeComposer
        testIDPrefix="agent"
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
        attachments={props.store.attachments()}
        mentionOptions={mentionOptions()}
        autoMentionTrigger={true}
        enableAttachments={true}
        voiceDictationActive={props.store.voiceDictationActive()}
        onToggleVoice={() => void props.store.toggleVoiceDictation()}
        onRegisterTextAppender={(appender) => props.store.onVoiceTranscript(appender)}
        onSelectModel={(model) => props.store.selectGatewayModel(model)}
        onSelectEngine={(engineId) => props.store.selectEngine(engineId)}
        onCycleEffort={() => props.store.cycleReasoningEffort()}
        onClearQuote={() => quotedMessage.set(null)}
        onAddAttachmentPaths={(paths) => props.store.addAttachmentPaths(paths)}
        onAddAttachmentFiles={(files) => props.store.addAttachmentFiles(files)}
        onRemoveAttachment={(id) => props.store.removeAttachment(id)}
        onRemoveQueued={(id) => props.store.removeQueuedMessage(id)}
        onExecuteSlashCommand={(cmd) => void props.store.executeSlashCommand(cmd)}
        onSend={handleSend}
        onEnqueue={(text) => props.store.enqueueMessage(text)}
        onStop={() => void props.store.cancelActiveRun()}
      />
    </View>
  );
}
