/**
 * ZCodeComposer — Unified ZCode-grade single-box native composer (`rounded-[22px]`)
 * shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`).
 * - Top strip: quote reply banner, rich attachment chips (type icon, file size, remove),
 *   and queued follow-up message pills.
 * - Drag-and-drop (`onFileDragEnter` / `onFileDragLeave` / `onFileDrop`) + Clipboard paste (`onPaste`).
 * - Floating pickers (all IME-safe with 0-leak `keymap.bind` cleanup):
 *   - Model / Engine selector popover
 *   - `@` mention picker (Space Page / Table / File assets + Bots)
 *   - `/` Slash command palette (`/summarize`, `/compact`, `/new`, `/search`, `/clear`)
 * - Bottom toolbar:
 *   - Left: Model Selector + Thought Level + Attachment picker + `@` mention + optional Voice/Quick Mentions
 *   - Right: Context Usage + Queue action while streaming + fixed `28×28` Send ↔ Stop button.
 */
import { cleanup, computed, effect, type JSX, keymap, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import type {
  GatewayModelItem,
  HarnessAgentInfo,
  ReasoningEffortLevel,
} from "../../lib/types";
import { EngineIcon, ToneIcon, ToneTooltip } from "../../ui";
import { insertAtMention } from "../bots/botsData";
import { appendMentionToken, resolveAgentEngineIconId } from "./agentState";
import {
  attachmentKindIcon,
  BUILTIN_SLASH_COMMANDS,
  extractAtMentionQueryUniversal,
  extractSlashCommandQuery,
  filterSlashCommands,
  formatFileSize,
  insertMentionTokenUniversal,
  type RichAttachmentKind,
  type SlashCommandItem,
  type SpaceMentionKind,
} from "./chatP02Model";
import { ModelSelectorPopover } from "./ModelSelectorPopover";
import { AGENT_MOTION, G2 } from "./motionPresets";
import {
  computeContextUsageDisplay,
  getEffortMeterProgress,
  type QueuedMessageItem,
} from "./zcodeChatModel";

export interface ComposerQuoteRef {
  id: string;
  senderLabel: string;
  content: string;
}

export interface ComposerAttachmentItem {
  id: string;
  name: string;
  kind?: RichAttachmentKind;
  sizeBytes?: number;
}

export interface ComposerMentionOption {
  slug: string;
  label: string;
  subtitle?: string;
  kind?: SpaceMentionKind;
  uri?: string;
  testID: string;
}

export interface ZCodeComposerProps {
  testIDPrefix: string;
  placeholder: string;
  accessibilityLabel: string;
  initialText?: string;
  streaming: boolean;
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
  slashCommands?: readonly SlashCommandItem[];
  enableAttachments?: boolean;
  voiceDictationActive?: boolean;
  onToggleVoice?: () => void;
  onRegisterTextAppender?: (appender: (snippet: string) => void) => () => void;
  onSelectModel: (model: GatewayModelItem) => void;
  onSelectEngine?: (engineId: string) => void;
  onCycleEffort: () => void;
  onClearQuote?: () => void;
  onAddAttachmentPaths?: (paths: string[]) => void | Promise<void>;
  onAddAttachmentFiles?: (files: { name?: string; size?: number; type?: string }[]) => void;
  onRemoveAttachment?: (id: string) => void;
  onRemoveQueued?: (id: string) => void;
  onExecuteSlashCommand?: (command: string) => void | Promise<void>;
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

function mentionKindBadge(kind?: SpaceMentionKind): string | null {
  if (kind === "page") return "页面";
  if (kind === "table") return "数据表";
  if (kind === "file") return "文件";
  return null;
}

export function ZCodeComposer(props: ZCodeComposerProps): JSX.Element {
  // Independent per-field signal per NSH v0.12
  const composerText = signal(props.initialText ?? "");
  const composerFocused = signal(false);
  const draggingFiles = signal(false);
  const mentionPickerForced = signal(false);
  const mentionActiveIdx = signal(0);
  const slashActiveIdx = signal(0);
  const slashDismissed = signal(false);
  const modelPickerOpen = signal(false);

  let composerComposing = false;

  if (props.onRegisterTextAppender) {
    const unregister = props.onRegisterTextAppender((snippet) => {
      composerText.update((cur) => (cur.trim() ? `${cur.trimEnd()} ${snippet}` : snippet));
    });
    cleanup(() => {
      unregister();
    });
  }

  const activeMentionQuery = computed<string | null>(() => {
    if (!props.autoMentionTrigger) return null;
    if (composerComposing) return null;
    return extractAtMentionQueryUniversal(composerText());
  });

  const visibleMentionOptions = computed<ComposerMentionOption[]>(() => {
    const all = props.mentionOptions ?? [];
    const q = activeMentionQuery();
    if (!q) return all;
    const lower = q.toLowerCase();
    return all.filter(
      (opt) =>
        opt.slug === "all" ||
        opt.slug.toLowerCase().includes(lower) ||
        opt.label.toLowerCase().includes(lower) ||
        (opt.subtitle?.toLowerCase().includes(lower) ?? false),
    );
  });

  const showMentionPicker = computed<boolean>(
    () =>
      (props.mentionOptions?.length ?? 0) > 0 &&
      (mentionPickerForced() || activeMentionQuery() !== null),
  );

  const slashCatalog = computed<readonly SlashCommandItem[]>(
    () => props.slashCommands ?? (props.onExecuteSlashCommand ? BUILTIN_SLASH_COMMANDS : []),
  );

  const activeSlashQuery = computed<string | null>(() => {
    if (slashCatalog().length === 0 || slashDismissed() || composerComposing) return null;
    return extractSlashCommandQuery(composerText());
  });

  const visibleSlashCommands = computed<SlashCommandItem[]>(() => {
    const q = activeSlashQuery();
    if (q === null) return [];
    return filterSlashCommands(q, slashCatalog());
  });

  const showSlashPalette = computed<boolean>(
    () => !showMentionPicker() && !modelPickerOpen() && activeSlashQuery() !== null && visibleSlashCommands().length > 0,
  );

  const handlePickMention = (opt: ComposerMentionOption) => {
    if (opt.kind && opt.kind !== "bot") {
      composerText.set(
        insertMentionTokenUniversal(composerText(), {
          slug: opt.slug,
          label: opt.label,
          kind: opt.kind,
          uri: opt.uri,
        }),
      );
    } else if (props.autoMentionTrigger) {
      composerText.set(insertAtMention(composerText(), opt.slug));
    } else {
      composerText.update((cur) => appendMentionToken(cur, opt.slug));
    }
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
  };

  const handlePickSlashCommand = async (cmd: SlashCommandItem) => {
    composerText.set("");
    slashDismissed.set(false);
    slashActiveIdx.set(0);
    if (props.onExecuteSlashCommand) {
      await Promise.resolve(props.onExecuteSlashCommand(cmd.command));
    } else {
      await Promise.resolve(props.onSend(cmd.command));
    }
  };

  const handlePickFiles = async () => {
    try {
      const picked = await FileDialog.openFiles({
        title: "选择附件",
      });
      if (picked && picked.length > 0) {
        await Promise.resolve(props.onAddAttachmentPaths?.(picked));
      }
    } catch {
      // user cancelled or unavailable in headless test
    }
  };

  const handleSubmitOrEnqueue = async () => {
    if (composerComposing) return;
    if (showSlashPalette()) {
      const cmd = visibleSlashCommands()[slashActiveIdx()];
      if (cmd) {
        await handlePickSlashCommand(cmd);
        return;
      }
    }
    const raw = composerText().trim();
    const hasAtts = Boolean(props.attachments && props.attachments.length > 0);
    if (!raw && !hasAtts) return;

    if (props.streaming) {
      if (props.onEnqueue && raw) {
        composerText.set("");
        mentionPickerForced.set(false);
        modelPickerOpen.set(false);
        props.onEnqueue(raw);
      }
      return;
    }

    composerText.set("");
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
    slashDismissed.set(false);
    slashActiveIdx.set(0);
    modelPickerOpen.set(false);
    await Promise.resolve(props.onSend(raw));
  };

  // Keyboard navigation for pickers with strict 0-leak cleanup
  effect(() => {
    const unbinds: (() => void)[] = [];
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
            if (composerComposing) return;
            const opt = visibleMentionOptions()[mentionActiveIdx()];
            if (opt) handlePickMention(opt);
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
    } else if (showSlashPalette()) {
      unbinds.push(
        keymap.bind(
          "down",
          () => {
            const len = visibleSlashCommands().length;
            if (len > 0) slashActiveIdx.update((i) => (i + 1) % len);
          },
          { when: "always" },
        ),
        keymap.bind(
          "up",
          () => {
            const len = visibleSlashCommands().length;
            if (len > 0) slashActiveIdx.update((i) => (i - 1 + len) % len);
          },
          { when: "always" },
        ),
        keymap.bind(
          "enter",
          () => {
            if (composerComposing) return;
            const cmd = visibleSlashCommands()[slashActiveIdx()];
            if (cmd) void handlePickSlashCommand(cmd);
          },
          { when: "always" },
        ),
        keymap.bind(
          "escape",
          () => {
            slashDismissed.set(true);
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

  const hasText = () =>
    composerText().trim().length > 0 || Boolean(props.attachments && props.attachments.length > 0);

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

      {/* Floating @mention Picker (Space Pages/Tables/Files + Bots) */}
      <If when={showMentionPicker()}>
        <View class="items-center px-5 pb-1.5">
          <View
            testID={`${props.testIDPrefix}-mention-picker`}
            style={AGENT_MOTION.popover}
            class="w-full max-w-[780px] max-h-[240px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
          >
            <Each of={visibleMentionOptions().slice(0, 12)} key={(m) => m.slug}>
              {(opt, idx) => (
                <Button
                  testID={opt().testID}
                  style={AGENT_MOTION.hover}
                  selected={mentionActiveIdx() === idx()}
                  onPress={() => handlePickMention(opt())}
                  class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${
                    mentionActiveIdx() === idx()
                      ? "bg-tint-strong"
                      : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <View class="flex-row items-center gap-2 flex-1 min-w-0">
                    <If when={Boolean(mentionKindBadge(opt().kind))}>
                      <View class="px-1.5 py-0.5 rounded bg-tint-field shrink-0">
                        <Text class="text-[10px] font-medium text-ink-secondary">
                          {mentionKindBadge(opt().kind) ?? ""}
                        </Text>
                      </View>
                    </If>
                    <Text class="text-sm font-medium text-foreground truncate">{opt().label}</Text>
                  </View>
                  <Text class="text-xs text-ink-tertiary shrink-0 max-w-[240px] truncate">
                    {opt().subtitle ?? `@${opt().slug}`}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Floating `/` Slash Command Palette */}
      <If when={showSlashPalette()}>
        <View class="items-center px-5 pb-1.5">
          <View
            testID={`${props.testIDPrefix}-slash-palette`}
            style={AGENT_MOTION.popover}
            class="w-full max-w-[780px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
          >
            <Each of={visibleSlashCommands()} key={(c) => c.id}>
              {(cmd, idx) => (
                <Button
                  testID={`slash-cmd-${cmd().id}`}
                  style={AGENT_MOTION.hover}
                  selected={slashActiveIdx() === idx()}
                  onPress={() => void handlePickSlashCommand(cmd())}
                  class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between gap-3 ${
                    slashActiveIdx() === idx()
                      ? "bg-tint-strong"
                      : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <View class="flex-row items-center gap-2 min-w-0">
                    <ToneIcon name={cmd().icon} size={13} class="tint-ink-secondary shrink-0" />
                    <Text class="text-xs font-mono font-semibold text-foreground shrink-0">
                      {cmd().command}
                    </Text>
                    <Text class="text-xs font-medium text-foreground truncate">{cmd().label}</Text>
                  </View>
                  <Text class="text-[11px] text-ink-tertiary truncate max-w-[280px]">
                    {cmd().description}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Unified Single-Box Floating Composer (22px outer / 10px pad -> 12px concentric inner) */}
      <View class="items-center px-5 pb-4 pt-1">
        <View
          testID={`${props.testIDPrefix}-composer-box`}
          style={AGENT_MOTION.hover}
          onFileDragEnter={() => {
            if (props.enableAttachments) draggingFiles.set(true);
          }}
          onFileDragLeave={() => draggingFiles.set(false)}
          onFileDrop={(ev) => {
            draggingFiles.set(false);
            if (!props.enableAttachments) return;
            if (ev.uris && ev.uris.length > 0 && props.onAddAttachmentPaths) {
              void props.onAddAttachmentPaths(ev.uris);
            } else if (ev.files && ev.files.length > 0 && props.onAddAttachmentFiles) {
              props.onAddAttachmentFiles(
                ev.files.map((f) => ({ name: f.name, size: f.size, type: f.type })),
              );
            }
          }}
          class={`w-full max-w-[780px] rounded-[22px] bg-composer border shadow-tone-s p-2.5 gap-2 ${
            draggingFiles()
              ? "border-primary bg-tint-field"
              : composerFocused()
                ? "border-ring"
                : "border-border hover:border-outline"
          }`}
        >
          {/* Drag-and-drop Active Indicator */}
          <If when={draggingFiles()}>
            <View
              testID={`${props.testIDPrefix}-drop-hint`}
              style={G2}
              class="rounded-[12px] bg-panel border border-outline px-3 py-1.5 flex-row items-center gap-2"
            >
              <ToneIcon name="paperclip" size={12} class="tint-foreground" />
              <Text class="text-xs font-medium text-foreground">释放即可将文件添加为上下文附件</Text>
            </View>
          </If>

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

          {/* Top Bar: Rich Attachments Strip (icon + name + size + remove) */}
          <If when={Boolean(props.attachments && props.attachments.length > 0)}>
            <View
              testID={`${props.testIDPrefix}-attachments-strip`}
              class="flex-row flex-wrap items-center gap-1.5"
            >
              <Each of={props.attachments ?? []} key={(a) => a.id}>
                {(att) => {
                  const sizeLabel = () => formatFileSize(att().sizeBytes);
                  return (
                    <View
                      testID={`${props.testIDPrefix}-attachment-${att().id}`}
                      style={G2}
                      class="px-2.5 py-1 rounded-[10px] bg-tint-field border border-border flex-row items-center gap-1.5"
                    >
                      <ToneIcon
                        name={attachmentKindIcon(att().kind ?? "file")}
                        size={12}
                        class="tint-ink-secondary shrink-0"
                      />
                      <Text class="text-xs text-foreground truncate max-w-[160px]">{att().name}</Text>
                      <If when={Boolean(sizeLabel())}>
                        <Text class="text-[11px] text-ink-tertiary tabular-nums shrink-0">
                          {sizeLabel()}
                        </Text>
                      </If>
                      <If when={Boolean(props.onRemoveAttachment)}>
                        <Button
                          testID={`${props.testIDPrefix}-attachment-remove-${att().id}`}
                          accessibilityLabel="移除附件"
                          style={AGENT_MOTION.press}
                          onPress={() => props.onRemoveAttachment?.(att().id)}
                          class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong shrink-0"
                        >
                          <ToneIcon name="x" size={10} class="tint-ink-secondary" />
                        </Button>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          {/* Top Bar: Queued Follow-Up Messages */}
          <If when={Boolean(props.queuedMessages && props.queuedMessages.length > 0)}>
            <View testID={`${props.testIDPrefix}-queue-bar`} class="gap-1">
              <Each of={props.queuedMessages ?? []} key={(q) => q.id}>
                {(item, idx) => (
                  <View
                    testID={`${props.testIDPrefix}-queue-item-${item().id}`}
                    style={G2}
                    class="rounded-[12px] bg-tint-field border border-border px-2.5 py-1.5 flex-row items-center justify-between gap-2"
                  >
                    <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                      <View class="px-1.5 py-0.5 rounded-full bg-tint-strong shrink-0">
                        <Text class="text-[11px] font-medium text-ink-secondary tabular-nums">
                          {`${t("agent.queue.label")} #${idx() + 1}`}
                        </Text>
                      </View>
                      <Text class="text-xs text-foreground truncate flex-1">{item().text}</Text>
                    </View>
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
                )}
              </Each>
            </View>
          </If>

          {/* Auto-growing Multi-line Input (zero nested box, IME guarded, paste supported) */}
          <Input
            value={composerText()}
            placeholder={props.placeholder}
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
            onChange={({ value }) => {
              slashDismissed.set(false);
              slashActiveIdx.set(0);
              mentionActiveIdx.set(0);
              composerText.set(value);
            }}
            onPaste={(ev) => {
              if (!props.enableAttachments) return;
              if (ev.uris && ev.uris.length > 0 && props.onAddAttachmentPaths) {
                void props.onAddAttachmentPaths(ev.uris);
              } else if (ev.files && ev.files.length > 0 && props.onAddAttachmentFiles) {
                props.onAddAttachmentFiles(
                  ev.files.map((f) => ({ name: f.name, size: f.size, type: f.type })),
                );
              }
            }}
            onSubmit={() => {
              if (!composerComposing) void handleSubmitOrEnqueue();
            }}
          />

          {/* Bottom Toolbar */}
          <View class="flex-row items-center justify-between gap-2">
            {/* Left Controls: Model Selector + Thought Level + Attachment + @mention + Optional Voice/Quick Mentions */}
            <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
              {/* Model / Engine Selector Trigger */}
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

              {/* Thought Level Cycle Control */}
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

              {/* Attachment Picker Button */}
              <If when={Boolean(props.enableAttachments)}>
                <Button
                  testID={`${props.testIDPrefix}-attach-btn`}
                  accessibilityLabel="添加附件"
                  tooltip={<ToneTooltip label="添加图片、PDF、代码或文档附件" placement="top" />}
                  style={AGENT_MOTION.press}
                  onPress={() => void handlePickFiles()}
                  class="w-7 h-7 rounded-full items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.96] shrink-0"
                >
                  <ToneIcon name="paperclip" size={14} class="tint-ink-secondary" />
                </Button>
              </If>

              {/* @mention Trigger */}
              <If when={(props.mentionOptions?.length ?? 0) > 0}>
                <Button
                  testID={`${props.testIDPrefix}-mention-trigger`}
                  accessibilityLabel={t("agent.mentionBotA11y")}
                  selected={showMentionPicker()}
                  tooltip={<ToneTooltip label="引用空间页面、数据表、文件或助手 (@)" placement="top" />}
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

              {/* Quick Mentions (Bots) */}
              <If when={Boolean(props.quickMentions && props.quickMentions.length > 0)}>
                <View class="flex-row items-center gap-1 overflow-hidden">
                  <Each of={props.quickMentions ?? []} key={(q) => q.slug}>
                    {(qm) => (
                      <Button
                        testID={qm().testID}
                        style={AGENT_MOTION.press}
                        onPress={() =>
                          handlePickMention({
                            slug: qm().slug,
                            label: qm().label,
                            kind: "bot",
                            testID: qm().testID,
                          })
                        }
                        class="h-7 px-2 rounded-[12px] bg-transparent hover:bg-tint-field active:scale-[0.98] items-center justify-center shrink-0"
                      >
                        <Text class="text-xs text-ink-secondary">{qm().label}</Text>
                      </Button>
                    )}
                  </Each>
                </View>
              </If>

              {/* Voice Dictation Toggle (Chat) */}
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

            {/* Right Controls: Context Usage + Queue Button (while streaming) + Fixed 28x28 Send/Stop */}
            <View class="flex-row items-center gap-1.5 shrink-0">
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

              <If when={props.streaming && Boolean(props.onEnqueue) && composerText().trim().length > 0}>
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
