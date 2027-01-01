/**
 * ZCodeComposer — Unified ZCode-grade single-box native composer (`rounded-[22px]`)
 * shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`).
 * Supports per-key draft isolation, queue bar with "立即插队", optional `dictationSlot`
 * for C6, Chinese IME & repeat guards, and 500ms double-Esc emergency stop.
 */
import { cleanup, computed, effect, type JSX, keymap, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import type {
  GatewayModelItem,
  HarnessAgentInfo,
  ReasoningEffortLevel,
} from "../../lib/types";
import { EngineIcon, ToneIcon, ToneTooltip } from "../../ui";
import { extractAtMentionQuery, insertAtMention } from "../bots/botsData";
import { appendMentionToken, resolveAgentEngineIconId } from "./agentState";
import { ModelSelectorPopover } from "./ModelSelectorPopover";
import { AGENT_MOTION, G2 } from "./motionPresets";
import {
  computeContextUsageDisplay,
  createDoubleEscController,
  DOUBLE_ESC_WINDOW_MS,
  getEffortMeterProgress,
  type QueuedMessageItem,
  sharedNshDraftStore,
} from "./zcodeChatModel";

export interface ComposerQuoteRef {
  id: string;
  senderLabel: string;
  content: string;
}

export interface ComposerAttachmentItem {
  id: string;
  name: string;
}

export interface ComposerMentionOption {
  slug: string;
  label: string;
  subtitle?: string;
  testID: string;
}

export interface ZCodeComposerProps {
  testIDPrefix: string;
  draftKey?: string;
  placeholder: string;
  accessibilityLabel: string;
  initialText?: string;
  streaming: boolean;
  hasOpenOverlay?: boolean;
  models: GatewayModelItem[];
  selectedModelId: string | null;
  recentModelIds?: string[];
  selectedModelLabel: string;
  selectedEngineId?: string;
  harnesses?: HarnessAgentInfo[];
  showSpaceDefault?: boolean;
  supportedEffortLevels: ReasoningEffortLevel[];
  reasoningEffort: ReasoningEffortLevel;
  contextUsedTokens?: number;
  contextWindow?: number;
  queuedMessages?: QueuedMessageItem[];
  quotedMessage?: ComposerQuoteRef | null;
  attachments?: ComposerAttachmentItem[];
  mentionOptions?: ComposerMentionOption[];
  quickMentions?: { slug: string; label: string; testID: string }[];
  autoMentionTrigger?: boolean;
  voiceDictationActive?: boolean;
  dictationSlot?: JSX.Element | null;
  onToggleVoice?: () => void;
  onRegisterTextAppender?: (appender: (snippet: string) => void) => () => void;
  onSelectModel: (model: GatewayModelItem) => void;
  onSelectEngine?: (engineId: string) => void;
  onCycleEffort: () => void;
  onClearQuote?: () => void;
  onRemoveAttachment?: (id: string) => void;
  onRemoveQueued?: (id: string) => void;
  onSteerQueued?: (item: QueuedMessageItem) => void;
  onSend: (text: string) => void | Promise<void>;
  onEnqueue?: (text: string) => void;
  onStop?: () => void;
  modelTriggerTestID?: string;
  modelPickerTestID?: string;
  stopBtnTestID?: string;
}

function effortLabelText(level: ReasoningEffortLevel): string {
  switch (level) {
    case "off":
      return t("agent.effort.off");
    case "low":
      return t("agent.effort.low");
    case "medium":
      return t("agent.effort.medium");
    case "high":
      return t("agent.effort.high");
    case "auto":
      return t("agent.effort.auto");
  }
}

export function ZCodeComposer(props: ZCodeComposerProps): JSX.Element {
  const initialKey = props.draftKey ?? "";
  const initialDraft =
    props.initialText || (initialKey ? sharedNshDraftStore.get(initialKey) : "");
  const composerText = signal(initialDraft);
  const composerFocused = signal(false);
  const mentionPickerForced = signal(false);
  const mentionActiveIdx = signal(0);
  const modelPickerOpen = signal(false);
  const escArmedHint = signal(false);

  let composerComposing = false;
  let lastDraftKey = initialKey;
  let lastSubmitAt = 0;
  let escHintTimer: ReturnType<typeof setTimeout> | null = null;
  const doubleEsc = createDoubleEscController(DOUBLE_ESC_WINDOW_MS);

  cleanup(() => {
    if (escHintTimer !== null) {
      clearTimeout(escHintTimer);
      escHintTimer = null;
    }
  });

  // Per-target-key draft isolation
  effect(() => {
    const key = props.draftKey ?? "";
    if (key && key !== lastDraftKey) {
      if (lastDraftKey) {
        sharedNshDraftStore.set(lastDraftKey, composerText());
      }
      lastDraftKey = key;
      composerComposing = false;
      doubleEsc.reset();
      escArmedHint.set(false);
      composerText.set(sharedNshDraftStore.get(key));
    }
  });

  const updateDraft = (next: string) => {
    composerText.set(next);
    if (lastDraftKey) {
      sharedNshDraftStore.set(lastDraftKey, next);
    }
  };

  if (props.onRegisterTextAppender) {
    const unregister = props.onRegisterTextAppender((snippet) => {
      const cur = composerText();
      updateDraft(cur.trim() ? `${cur.trimEnd()} ${snippet}` : snippet);
    });
    cleanup(() => {
      unregister();
    });
  }

  const activeMentionQuery = computed<string | null>(() =>
    props.autoMentionTrigger ? extractAtMentionQuery(composerText()) : null,
  );

  const visibleMentionOptions = computed<ComposerMentionOption[]>(() => {
    const all = props.mentionOptions ?? [];
    const q = activeMentionQuery();
    if (!q) return all;
    const lower = q.toLowerCase();
    return all.filter(
      (opt) =>
        opt.slug === "all" ||
        opt.slug.toLowerCase().includes(lower) ||
        opt.label.toLowerCase().includes(lower),
    );
  });

  const showMentionPicker = computed<boolean>(
    () =>
      (props.mentionOptions?.length ?? 0) > 0 &&
      (mentionPickerForced() || activeMentionQuery() !== null),
  );

  const handlePickMention = (slug: string) => {
    if (props.autoMentionTrigger) {
      updateDraft(insertAtMention(composerText(), slug));
    } else {
      updateDraft(appendMentionToken(composerText(), slug));
    }
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
  };

  const handleSubmitOrEnqueue = async () => {
    if (composerComposing) return;
    const now = Date.now();
    if (now - lastSubmitAt < 120) return;
    lastSubmitAt = now;

    const raw = composerText().trim();
    if (!raw) return;

    if (props.streaming) {
      if (props.onEnqueue) {
        updateDraft("");
        mentionPickerForced.set(false);
        modelPickerOpen.set(false);
        props.onEnqueue(raw);
      }
      return;
    }

    updateDraft("");
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
    modelPickerOpen.set(false);
    await Promise.resolve(props.onSend(raw));
  };

  // Keyboard navigation + 500ms double-Esc scope stack emergency stop
  effect(() => {
    const unbinds: (() => void)[] = [];
    const blockingOverlay =
      showMentionPicker() || modelPickerOpen() || Boolean(props.hasOpenOverlay);

    if (blockingOverlay || !props.streaming) {
      doubleEsc.reset();
      escArmedHint.set(false);
    }

    if (showMentionPicker()) {
      unbinds.push(
        keymap.bind(
          "down",
          () => {
            const len = visibleMentionOptions().length;
            if (len > 0) mentionActiveIdx.update((i) => (i + 1) % len);
          },
          { when: "always" },
        ),
        keymap.bind(
          "up",
          () => {
            const len = visibleMentionOptions().length;
            if (len > 0) mentionActiveIdx.update((i) => (i - 1 + len) % len);
          },
          { when: "always" },
        ),
        keymap.bind(
          "enter",
          () => {
            const opt = visibleMentionOptions()[mentionActiveIdx()];
            if (opt) handlePickMention(opt.slug);
          },
          { when: "always" },
        ),
        keymap.bind(
          "escape",
          () => {
            mentionPickerForced.set(false);
          },
          { when: "always" },
        ),
      );
    } else if (modelPickerOpen()) {
      unbinds.push(
        keymap.bind(
          "escape",
          () => {
            modelPickerOpen.set(false);
          },
          { when: "always" },
        ),
      );
    } else if (props.streaming && props.onStop) {
      unbinds.push(
        keymap.bind(
          "escape",
          () => {
            const action = doubleEsc.handleEscape({
              nowMs: Date.now(),
              isStreaming: props.streaming,
              hasBlockingOverlay: Boolean(props.hasOpenOverlay),
              isComposing: composerComposing,
            });
            if (action === "armed") {
              escArmedHint.set(true);
              if (escHintTimer !== null) clearTimeout(escHintTimer);
              escHintTimer = setTimeout(() => {
                escHintTimer = null;
                escArmedHint.set(false);
              }, DOUBLE_ESC_WINDOW_MS + 40);
            } else if (action === "stop") {
              escArmedHint.set(false);
              props.onStop?.();
            }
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

  const effortMeter = computed(() =>
    getEffortMeterProgress(props.supportedEffortLevels, props.reasoningEffort),
  );

  const contextUsage = computed(() =>
    computeContextUsageDisplay(props.contextUsedTokens ?? 0, props.contextWindow ?? 0),
  );

  const effectivePlaceholder = computed(() => {
    if (props.streaming) {
      return props.onSteerQueued
        ? "正在回复中，输入消息可排队或立即插队（双击 Esc 停止）…"
        : "正在回复中，输入消息加入队列（双击 Esc 停止）…";
    }
    if (props.quotedMessage) {
      return `回复 ${props.quotedMessage.senderLabel}…`;
    }
    return props.placeholder;
  });

  const hasText = () => composerText().trim().length > 0;

  return (
    <View class="w-full shrink-0">
      {/* Floating Model / Engine Selector Popover */}
      <If when={modelPickerOpen()}>
        <View class="items-center px-5 pb-1.5">
          <View class="w-full max-w-[780px] items-start">
            <ModelSelectorPopover
              models={props.models}
              selectedModelId={props.selectedModelId}
              recentModelIds={props.recentModelIds}
              harnesses={props.harnesses}
              selectedEngineId={props.selectedEngineId}
              showSpaceDefault={props.showSpaceDefault}
              testID={props.modelPickerTestID ?? `${props.testIDPrefix}-model-picker`}
              testIDPrefix={props.testIDPrefix}
              onSelectModel={(model) => props.onSelectModel(model)}
              onSelectEngine={(engineId) => props.onSelectEngine?.(engineId)}
              onClose={() => modelPickerOpen.set(false)}
            />
          </View>
        </View>
      </If>

      {/* Floating @mention Picker */}
      <If when={showMentionPicker()}>
        <View class="items-center px-5 pb-1.5">
          <View
            testID={`${props.testIDPrefix}-mention-picker`}
            style={AGENT_MOTION.popover}
            class="w-full max-w-[780px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
          >
            <Each of={visibleMentionOptions()} key={(m) => m.slug}>
              {(opt, idx) => (
                <Button
                  testID={opt().testID}
                  style={AGENT_MOTION.hover}
                  selected={mentionActiveIdx() === idx()}
                  onPress={() => handlePickMention(opt().slug)}
                  class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between ${
                    mentionActiveIdx() === idx()
                      ? "bg-tint-strong"
                      : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <Text class="text-sm font-medium text-foreground">{opt().label}</Text>
                  <Text class="text-xs text-ink-tertiary">
                    {opt().subtitle ?? `@${opt().slug}`}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Unified Single-Box Floating Composer */}
      <View class="items-center px-5 pb-4 pt-1">
        <View
          testID={`${props.testIDPrefix}-composer-box`}
          style={AGENT_MOTION.hover}
          class={`w-full max-w-[780px] rounded-[22px] bg-composer border shadow-tone-s p-2.5 gap-2 ${
            composerFocused() ? "border-ring" : "border-border hover:border-outline"
          }`}
        >
          {/* Optional Dictation Slot reserved for C6 */}
          {props.dictationSlot ?? null}

          {/* Top Bar: Quote Reply Banner */}
          <If when={Boolean(props.quotedMessage)}>
            <View
              testID={`${props.testIDPrefix}-quote-banner`}
              style={G2}
              class="rounded-[12px] bg-tint-field px-3 py-1.5 flex-row items-center justify-between gap-2"
            >
              <Text class="text-xs text-ink-secondary truncate flex-1">
                {`引用 ${props.quotedMessage?.senderLabel ?? ""}：${(props.quotedMessage?.content ?? "").replace(/```tool_trace[\s\S]*?```/g, "").replace(/\s+/g, " ").trim()}`}
              </Text>
              <Button
                testID={`${props.testIDPrefix}-quote-clear`}
                style={AGENT_MOTION.press}
                onPress={() => props.onClearQuote?.()}
                class="w-5 h-5 rounded-full items-center justify-center hover:bg-tint-strong"
              >
                <ToneIcon name="x" size={11} class="tint-ink-secondary" />
              </Button>
            </View>
          </If>

          {/* Top Bar: Attachments Strip */}
          <If when={Boolean(props.attachments && props.attachments.length > 0)}>
            <View class="flex-row flex-wrap items-center gap-1.5">
              <Each of={props.attachments ?? []} key={(a) => a.id}>
                {(att) => (
                  <View
                    style={G2}
                    class="px-2.5 py-1 rounded-[10px] bg-tint-field flex-row items-center gap-1.5"
                  >
                    <ToneIcon name="file-text" size={12} class="tint-ink-secondary" />
                    <Text class="text-xs text-foreground truncate max-w-[160px]">{att().name}</Text>
                    <If when={Boolean(props.onRemoveAttachment)}>
                      <Button
                        style={AGENT_MOTION.press}
                        onPress={() => props.onRemoveAttachment?.(att().id)}
                        class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong"
                      >
                        <ToneIcon name="x" size={10} class="tint-ink-secondary" />
                      </Button>
                    </If>
                  </View>
                )}
              </Each>
            </View>
          </If>

          {/* Top Bar: Queued Follow-Up Messages with "立即插队" */}
          <If when={Boolean(props.queuedMessages && props.queuedMessages.length > 0)}>
            <View testID={`${props.testIDPrefix}-queue-bar`} class="gap-1">
              <Each of={props.queuedMessages ?? []} key={(q) => q.id}>
                {(item, idx) => (
                  <View
                    testID={`${props.testIDPrefix}-queue-item-${item().id}`}
                    style={G2}
                    class="rounded-[12px] bg-tint-field px-2.5 py-1.5 flex-row items-center justify-between gap-2"
                  >
                    <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                      <View class="px-1.5 py-0.5 rounded-full bg-tint-strong shrink-0">
                        <Text class="text-[11px] font-medium text-ink-secondary tabular-nums">
                          {`${t("agent.queue.label")} #${idx() + 1}`}
                        </Text>
                      </View>
                      <Text class="text-xs text-foreground truncate flex-1">{item().text}</Text>
                    </View>
                    <View class="flex-row items-center gap-1 shrink-0">
                      <If when={props.streaming && Boolean(props.onSteerQueued)}>
                        <Button
                          testID={`${props.testIDPrefix}-queue-steer-${item().id}`}
                          style={AGENT_MOTION.press}
                          onPress={() => props.onSteerQueued?.(item())}
                          class="px-2 py-0.5 rounded-full bg-tint-strong hover:bg-panel active:scale-[0.97]"
                        >
                          <Text class="text-[11px] font-medium text-foreground">立即插队</Text>
                        </Button>
                      </If>
                      <Button
                        testID={`${props.testIDPrefix}-queue-remove-${item().id}`}
                        accessibilityLabel={t("agent.queue.remove")}
                        style={AGENT_MOTION.press}
                        onPress={() => props.onRemoveQueued?.(item().id)}
                        class="w-5 h-5 rounded-full items-center justify-center hover:bg-tint-strong shrink-0"
                      >
                        <ToneIcon name="x" size={11} class="tint-ink-secondary" />
                      </Button>
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>

          {/* Auto-growing Multi-line Input */}
          <Input
            value={composerText()}
            placeholder={effectivePlaceholder()}
            multiline={true}
            autoCorrect={false}
            spellCheck={false}
            submitBehavior="submit"
            accessibilityLabel={props.accessibilityLabel}
            testID={`${props.testIDPrefix}-composer-input`}
            style={{ fontWeight: typographyPrefs().uiFontWeight }}
            class="w-full min-h-[40px] max-h-[160px] px-1.5 pt-0.5 text-base text-foreground placeholder:text-ink-tertiary bg-transparent"
            onFocus={() => composerFocused.set(true)}
            onBlur={() => composerFocused.set(false)}
            onCompositionChange={({ composing }) => {
              composerComposing = composing;
            }}
            onChange={({ value }) => updateDraft(value)}
            onSubmit={() => {
              if (!composerComposing) void handleSubmitOrEnqueue();
            }}
          />

          {/* Bottom Toolbar */}
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
              <Button
                testID={props.modelTriggerTestID ?? `${props.testIDPrefix}-model-trigger`}
                accessibilityLabel={t("agent.selectEngineA11y")}
                style={AGENT_MOTION.press}
                onPress={() => {
                  mentionPickerForced.set(false);
                  modelPickerOpen.update((v) => !v);
                }}
                class="h-7 px-2.5 rounded-[12px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5 shrink-0"
              >
                <EngineIcon engineId={resolveAgentEngineIconId(props.selectedEngineId)} size={14} />
                <Text
                  testID={`${props.testIDPrefix}-model-label`}
                  class="text-xs font-medium text-foreground max-w-[140px] truncate"
                >
                  {props.selectedModelLabel}
                </Text>
                <ToneIcon name="chevron-down" size={12} class="tint-ink-secondary shrink-0" />
              </Button>

              <If when={props.supportedEffortLevels.length > 0}>
                <Button
                  testID={`${props.testIDPrefix}-effort-cycle`}
                  accessibilityLabel={t("agent.effort.tooltip")}
                  tooltip={<ToneTooltip label={t("agent.effort.tooltip")} placement="top" />}
                  style={AGENT_MOTION.press}
                  onPress={() => props.onCycleEffort()}
                  class={`h-7 px-2.5 rounded-[12px] active:scale-[0.98] flex-row items-center gap-1.5 shrink-0 ${
                    props.reasoningEffort === "off"
                      ? "bg-transparent hover:bg-tint-field"
                      : "bg-tint-field hover:bg-tint-strong"
                  }`}
                >
                  <ToneIcon
                    name="brain"
                    size={13}
                    class={
                      props.reasoningEffort === "off"
                        ? "tint-ink-tertiary"
                        : "tint-foreground"
                    }
                  />
                  <Text
                    testID={`${props.testIDPrefix}-effort-label`}
                    class={`text-xs font-medium ${
                      props.reasoningEffort === "off" ? "text-ink-tertiary" : "text-foreground"
                    }`}
                  >
                    {effortLabelText(props.reasoningEffort)}
                  </Text>
                  <View class="flex-row items-center gap-0.5">
                    <Each
                      of={Array.from({ length: effortMeter().totalSteps }, (_, i) => i)}
                      key={(i) => String(i)}
                    >
                      {(stepIdx) => (
                        <View
                          class={`w-1 h-1 rounded-full ${
                            stepIdx() < effortMeter().activeSteps ? "bg-foreground" : "bg-outline"
                          }`}
                        />
                      )}
                    </Each>
                  </View>
                </Button>
              </If>

              <If when={(props.mentionOptions?.length ?? 0) > 0}>
                <Button
                  testID={`${props.testIDPrefix}-mention-trigger`}
                  accessibilityLabel={t("agent.mentionBotA11y")}
                  selected={showMentionPicker()}
                  tooltip={<ToneTooltip label={t("agent.mentionTooltip")} placement="top" />}
                  style={AGENT_MOTION.press}
                  onPress={() => {
                    modelPickerOpen.set(false);
                    mentionActiveIdx.set(0);
                    mentionPickerForced.update((v) => !v);
                  }}
                  class={`h-7 px-2.5 rounded-[12px] items-center justify-center active:scale-[0.98] shrink-0 ${
                    showMentionPicker() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <Text class="text-xs font-medium text-ink-secondary">@</Text>
                </Button>
              </If>

              <If when={Boolean(props.quickMentions && props.quickMentions.length > 0)}>
                <View class="flex-row items-center gap-1 overflow-hidden">
                  <Each of={props.quickMentions ?? []} key={(q) => q.slug}>
                    {(qm) => (
                      <Button
                        testID={qm().testID}
                        style={AGENT_MOTION.press}
                        onPress={() => handlePickMention(qm().slug)}
                        class="h-7 px-2 rounded-[12px] bg-transparent hover:bg-tint-field active:scale-[0.98] items-center justify-center shrink-0"
                      >
                        <Text class="text-xs text-ink-secondary">{qm().label}</Text>
                      </Button>
                    )}
                  </Each>
                </View>
              </If>

              <If when={Boolean(props.onToggleVoice)}>
                <Button
                  testID={`${props.testIDPrefix}-voice-toggle`}
                  accessibilityLabel={
                    props.voiceDictationActive
                      ? t("agent.voiceStopA11y")
                      : t("agent.voiceStartA11y")
                  }
                  selected={Boolean(props.voiceDictationActive)}
                  tooltip={
                    <ToneTooltip
                      label={
                        props.voiceDictationActive
                          ? t("agent.voiceStopTooltip")
                          : t("agent.voiceStartTooltip")
                      }
                      placement="top"
                    />
                  }
                  style={AGENT_MOTION.press}
                  onPress={() => props.onToggleVoice?.()}
                  class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.96] shrink-0 ${
                    props.voiceDictationActive
                      ? "bg-destructive"
                      : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <ToneIcon
                    name="mic"
                    size={14}
                    class={
                      props.voiceDictationActive
                        ? "tint-destructive-foreground"
                        : "tint-ink-secondary"
                    }
                  />
                </Button>
              </If>
            </View>

            <View class="flex-row items-center gap-1.5 shrink-0">
              <If when={escArmedHint()}>
                <View
                  testID={`${props.testIDPrefix}-esc-hint`}
                  class="px-2 py-0.5 rounded-full bg-tint-field"
                >
                  <Text class="text-[11px] font-medium text-ink-secondary">
                    再按一次 Esc 停止
                  </Text>
                </View>
              </If>

              <If when={Boolean(contextUsage())}>
                <View
                  testID={`${props.testIDPrefix}-context-usage`}
                  class="px-2 py-0.5 rounded-full bg-tint-field"
                >
                  <Text
                    class={`text-[11px] font-medium tabular-nums ${
                      contextUsage()?.tone === "danger"
                        ? "text-destructive"
                        : contextUsage()?.tone === "warning"
                          ? "text-attention"
                          : "text-ink-tertiary"
                    }`}
                  >
                    {contextUsage()?.label ?? ""}
                  </Text>
                </View>
              </If>

              <If when={props.streaming && Boolean(props.onEnqueue) && hasText()}>
                <Button
                  testID={`${props.testIDPrefix}-enqueue-btn`}
                  style={AGENT_MOTION.press}
                  onPress={() => void handleSubmitOrEnqueue()}
                  class="h-7 px-2.5 rounded-full bg-tint-field hover:bg-tint-strong active:scale-[0.97] items-center justify-center"
                >
                  <Text class="text-xs font-medium text-foreground">{t("agent.queue.enqueue")}</Text>
                </Button>
              </If>

              <If
                when={props.streaming}
                else={
                  <Button
                    testID={`${props.testIDPrefix}-send-btn`}
                    accessibilityLabel={t("agent.send")}
                    disabled={!hasText()}
                    tooltip={<ToneTooltip label={t("agent.send")} shortcut="⏎" placement="top" />}
                    style={AGENT_MOTION.press}
                    onPress={() => void handleSubmitOrEnqueue()}
                    class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.95] ${
                      hasText() ? "bg-primary" : "bg-tint-field"
                    }`}
                  >
                    <Text
                      class={`text-xs font-semibold ${
                        hasText() ? "text-primary-foreground" : "text-ink-tertiary"
                      }`}
                    >
                      ↑
                    </Text>
                  </Button>
                }
              >
                <Button
                  testID={props.stopBtnTestID ?? `${props.testIDPrefix}-cancel-btn`}
                  accessibilityLabel={t("agent.stop")}
                  tooltip={<ToneTooltip label={t("agent.stop")} placement="top" />}
                  style={AGENT_MOTION.press}
                  onPress={() => props.onStop?.()}
                  class="w-7 h-7 rounded-full bg-primary items-center justify-center active:scale-[0.95]"
                >
                  <View class="w-2.5 h-2.5 rounded-[2px] bg-primary-foreground" />
                </Button>
              </If>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}
