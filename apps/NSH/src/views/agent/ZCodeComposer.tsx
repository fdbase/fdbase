/**
 * ZCodeComposer — Unified ZCode-grade single-box native composer (`rounded-[22px]`)
 * shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`).
 * - Supports per-key draft isolation (`sharedNshDraftStore` + controlled `draftValue`),
 *   optional `dictationSlot` (C6), Chinese IME & repeat guards, and 500ms double-Esc emergency stop.
 * - Top strip: streaming stage label, quote reply banner, attachment chips (`FileTypeIcon` +
 *   `tabular-nums` size + uploading/remove), and queued follow-up pills with "立即插队".
 * - Floating popovers: `ModelSelectorPopover`, `SlashCommandPopover` (`/`), and grouped
 *   `@mention` picker (Bots + Workspace resources), all conditionally mounted via `<If>`.
 * - Center: auto-growing multi-line `<Input>` (zero nested box, Chinese IME guarded,
 *   per-conversation `draftKey` sync, and empty-input `↑` edit-last callback).
 * - Bottom toolbar:
 *   - Left: Model Selector trigger + Thought Level cycle + `@mention` trigger + optional
 *     attachment picker icon button + optional quick mentions / voice toggle.
 *   - Right: Esc armed hint + Context Usage (`tabular-nums`) + queue action + fixed `28×28` Send ↔ Stop button.
 */
import {
  cleanup,
  computed,
  effect,
  type JSX,
  keymap,
  linkedSignal,
  Scroll,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { Button, Input } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import type {
  GatewayModelItem,
  HarnessAgentInfo,
  ReasoningEffortLevel,
} from "../../lib/types";
import {
  EngineIcon,
  FileTypeIcon,
  resolveFileIconKind,
  ToneIcon,
  type ToneIconName,
  ToneTooltip,
} from "../../ui";
import { insertAtMention } from "../bots/botsData";
import { appendMentionToken, resolveAgentEngineIconId } from "./agentState";
import { ModelSelectorPopover } from "./ModelSelectorPopover";
import { AGENT_MOTION, G2 } from "./motionPresets";
import {
  type ComposerSlashCommand,
  SlashCommandPopover,
} from "./SlashCommandPopover";
import {
  computeContextUsageDisplay,
  createDoubleEscController,
  DOUBLE_ESC_WINDOW_MS,
  getEffortMeterProgress,
  type QueuedMessageItem,
  sharedNshDraftStore,
} from "./zcodeChatModel";

export type { ComposerSlashCommand };

export interface ComposerQuoteRef {
  id: string;
  senderLabel: string;
  content: string;
}

export type ComposerAttachmentKind = "image" | "pdf" | "code" | "file";

export interface ComposerAttachmentItem {
  id: string;
  name: string;
  sizeBytes?: number;
  kind?: ComposerAttachmentKind;
  uploading?: boolean;
  uri?: string;
}

export type ComposerMentionGroup = "bot" | "workspace";
export type ComposerMentionResourceKind = "page" | "table" | "file";

export interface ComposerMentionOption {
  slug: string;
  label: string;
  subtitle?: string;
  testID: string;
  group?: ComposerMentionGroup;
  resourceKind?: ComposerMentionResourceKind;
  insertText?: string;
}

export interface ZCodeComposerProps {
  testIDPrefix: string;
  placeholder: string;
  accessibilityLabel: string;
  initialText?: string;
  draftKey?: string;
  draftValue?: string;
  onDraftChange?: (text: string, draftKey?: string) => void;
  streaming: boolean;
  hasOpenOverlay?: boolean;
  streamingStageLabel?: string | null;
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
  slashCommands?: readonly ComposerSlashCommand[];
  onExecuteSlashCommand?: (
    command: ComposerSlashCommand,
    args: string,
  ) => void | Promise<void>;
  voiceDictationActive?: boolean;
  dictationSlot?: JSX.Element | null;
  onToggleVoice?: () => void;
  onPickAttachment?: () => void;
  onEditLastUserMessage?: () => void;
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

/** Formats attachment byte size into crisp tabular-friendly text (e.g. `512 B`, `4.2 KB`, `1.8 MB`). */
export function formatAttachmentSize(sizeBytes?: number): string {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return "";
  }
  if (sizeBytes < 1024) {
    return `${Math.round(sizeBytes)} B`;
  }
  if (sizeBytes < 1024 * 1024) {
    const kb = sizeBytes / 1024;
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  const mb = sizeBytes / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

/** Maps an attachment's name and optional `kind` to a filename recognized by `FileTypeIcon`. */
export function resolveAttachmentIconName(att: ComposerAttachmentItem): string {
  const name = (att.name || "").trim();
  if (name && resolveFileIconKind(name) !== "file") {
    return name;
  }
  switch (att.kind) {
    case "image":
      return "attachment.png";
    case "pdf":
      return "attachment.pdf";
    case "code":
      return "attachment.ts";
    default:
      return name || "attachment.bin";
  }
}

/** Extracts active `/query` prefix when input starts with `/` on a single line without whitespace. */
export function extractComposerSlashQuery(text: string): string | null {
  if (!text.startsWith("/")) return null;
  if (/[\s\r\n]/.test(text)) return null;
  return text.slice(1);
}

/** Filters slash commands by command slug, id, title, or description (case-insensitive). */
export function filterComposerSlashCommands(
  commands: readonly ComposerSlashCommand[],
  query: string,
): ComposerSlashCommand[] {
  const q = query.trim().toLowerCase().replace(/^\/+/, "");
  if (!q) return [...commands];
  return commands.filter((item) => {
    const cmd = item.command.toLowerCase().replace(/^\/+/, "");
    return (
      cmd.includes(q) ||
      item.id.toLowerCase().includes(q) ||
      item.title.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q)
    );
  });
}

/** Matches a submitted `/command [args]` line against configured slash commands. */
export function matchSlashSubmission(
  text: string,
  commands: readonly ComposerSlashCommand[],
): { command: ComposerSlashCommand; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/") || commands.length === 0) return null;
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const token = match[1].toLowerCase();
  const args = (match[2] ?? "").trim();
  const hit = commands.find(
    (c) =>
      c.command.toLowerCase().replace(/^\/+/, "") === token ||
      c.id.toLowerCase() === token,
  );
  return hit ? { command: hit, args } : null;
}

/** Extracts trailing `@query` token (ASCII or CJK/Unicode, no whitespace) at end of input. */
export function extractComposerMentionQuery(text: string): string | null {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text);
  return match ? match[1] : null;
}

/** Inserts a mention option, preferring `option.insertText` over `@slug`. */
export function insertMentionOption(
  text: string,
  option: ComposerMentionOption,
  autoMentionTrigger: boolean,
): string {
  const custom = option.insertText?.trim();
  if (custom) {
    if (autoMentionTrigger && /(?:^|\s)@[^\s@]*$/.test(text)) {
      return text.replace(/(^|\s)@[^\s@]*$/, (_, lead: string) => `${lead}${custom} `);
    }
    const sep = text.length === 0 || /\s$/.test(text) ? "" : " ";
    return `${text}${sep}${custom} `;
  }
  if (autoMentionTrigger) {
    if (/(?:^|\s)@[^\s@]*$/.test(text)) {
      const clean = option.slug.replace(/^@+/, "");
      return text.replace(/(^|\s)@[^\s@]*$/, (_, lead: string) => `${lead}@${clean} `);
    }
    return insertAtMention(text, option.slug);
  }
  return appendMentionToken(text, option.slug);
}

function resolveMentionIconName(opt: ComposerMentionOption): ToneIconName {
  if (opt.group === "workspace" || opt.resourceKind) {
    if (opt.resourceKind === "page") return "file-text";
    if (opt.resourceKind === "table") return "table-2";
    return "file";
  }
  return opt.slug === "all" ? "users" : "sparkles";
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
  // Independent per-field signals per NSH v0.12; linkedSignal resets cleanly on `draftKey` change
  // while preserving per-key draft isolation via `sharedNshDraftStore` when uncontrolled.
  const composerText = linkedSignal<string>(() => {
    const key = props.draftKey;
    if (key === undefined) {
      return untracked(() => props.initialText ?? "");
    }
    return untracked(() => {
      if (props.draftValue !== undefined) return props.draftValue;
      if (key) {
        const cached = sharedNshDraftStore.get(key);
        if (cached) return cached;
      }
      return props.initialText ?? "";
    });
  });
  const composerFocused = signal(false);
  const composerComposing = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });
  const mentionPickerForced = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });
  const mentionDismissed = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });
  const mentionActiveIdx = linkedSignal<number>(() => {
    void props.draftKey;
    return 0;
  });
  const slashDismissed = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });
  const slashActiveIdx = linkedSignal<number>(() => {
    void props.draftKey;
    return 0;
  });
  const modelPickerOpen = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });
  const escArmedHint = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });

  let lastSubmitAt = 0;
  let escHintTimer: ReturnType<typeof setTimeout> | null = null;
  const doubleEsc = createDoubleEscController(DOUBLE_ESC_WINDOW_MS);

  cleanup(() => {
    if (escHintTimer !== null) {
      clearTimeout(escHintTimer);
      escHintTimer = null;
    }
  });

  const isZh = () => resolvedLocale() === "zh-CN";

  const setComposerTextAndNotify = (next: string) => {
    composerText.set(next);
    if (props.draftKey) {
      sharedNshDraftStore.set(props.draftKey, next);
    }
    slashDismissed.set(false);
    slashActiveIdx.set(0);
    mentionDismissed.set(false);
    mentionActiveIdx.set(0);
    props.onDraftChange?.(next, props.draftKey);
  };

  if (props.onRegisterTextAppender) {
    const unregister = props.onRegisterTextAppender((snippet) => {
      const cur = composerText();
      const next = cur.trim() ? `${cur.trimEnd()} ${snippet}` : snippet;
      setComposerTextAndNotify(next);
    });
    cleanup(() => {
      unregister();
    });
  }

  /* ── Slash Commands Filtering & Trigger ─────────────────────────── */

  const activeSlashQuery = computed<string | null>(() => {
    if (composerComposing()) return null;
    if (!props.slashCommands || props.slashCommands.length === 0) return null;
    return extractComposerSlashQuery(composerText());
  });

  const filteredSlashCommands = computed<ComposerSlashCommand[]>(() => {
    const q = activeSlashQuery();
    if (q === null) return [];
    return filterComposerSlashCommands(props.slashCommands ?? [], q);
  });

  const showSlashPicker = computed<boolean>(
    () =>
      !composerComposing() &&
      !slashDismissed() &&
      activeSlashQuery() !== null &&
      filteredSlashCommands().length > 0,
  );

  const handleSelectSlashCommand = async (cmd: ComposerSlashCommand, args = "") => {
    setComposerTextAndNotify("");
    slashDismissed.set(false);
    slashActiveIdx.set(0);
    mentionPickerForced.set(false);
    modelPickerOpen.set(false);
    await Promise.resolve(props.onExecuteSlashCommand?.(cmd, args));
  };

  /* ── @mention Grouping & Filtering ──────────────────────────────── */

  const activeMentionQuery = computed<string | null>(() => {
    if (composerComposing()) return null;
    return props.autoMentionTrigger ? extractComposerMentionQuery(composerText()) : null;
  });

  const filteredMentionOptions = computed<ComposerMentionOption[]>(() => {
    const all = props.mentionOptions ?? [];
    const q = activeMentionQuery();
    if (!q) return all;
    const lower = q.toLowerCase();
    return all.filter((opt) => {
      if (opt.slug === "all" && (opt.group ?? "bot") === "bot") {
        return "all".includes(lower) || opt.label.toLowerCase().includes(lower);
      }
      return (
        opt.slug.toLowerCase().includes(lower) ||
        opt.label.toLowerCase().includes(lower) ||
        (opt.subtitle?.toLowerCase().includes(lower) ?? false) ||
        (opt.insertText?.toLowerCase().includes(lower) ?? false)
      );
    });
  });

  const botMentionOptions = computed<ComposerMentionOption[]>(() =>
    filteredMentionOptions().filter((opt) => (opt.group ?? "bot") === "bot"),
  );

  const workspaceMentionOptions = computed<ComposerMentionOption[]>(() =>
    filteredMentionOptions().filter((opt) => opt.group === "workspace"),
  );

  const orderedMentionOptions = computed<ComposerMentionOption[]>(() => [
    ...botMentionOptions(),
    ...workspaceMentionOptions(),
  ]);

  const showMentionGroupHeaders = computed<boolean>(
    () =>
      workspaceMentionOptions().length > 0 ||
      orderedMentionOptions().some((opt) => opt.group !== undefined),
  );

  const showMentionPicker = computed<boolean>(
    () =>
      !showSlashPicker() &&
      orderedMentionOptions().length > 0 &&
      (mentionPickerForced() ||
        (!composerComposing() && !mentionDismissed() && activeMentionQuery() !== null)),
  );

  const handlePickMentionOption = (opt: ComposerMentionOption) => {
    const next = insertMentionOption(composerText(), opt, Boolean(props.autoMentionTrigger));
    setComposerTextAndNotify(next);
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
  };

  /* ── Submit / Enqueue ───────────────────────────────────────────── */

  const handleSubmitOrEnqueue = async () => {
    if (composerComposing()) return;

    if (showSlashPicker()) {
      const list = filteredSlashCommands();
      const idx = Math.min(slashActiveIdx(), Math.max(0, list.length - 1));
      const picked = list[idx];
      if (picked) {
        await handleSelectSlashCommand(picked, "");
        return;
      }
    }

    if (showMentionPicker()) {
      const list = orderedMentionOptions();
      const idx = Math.min(mentionActiveIdx(), Math.max(0, list.length - 1));
      const picked = list[idx];
      if (picked) {
        handlePickMentionOption(picked);
        return;
      }
    }

    const now = Date.now();
    if (now - lastSubmitAt < 120) return;
    lastSubmitAt = now;

    const raw = composerText().trim();
    if (!raw) return;

    if (props.slashCommands && props.slashCommands.length > 0 && props.onExecuteSlashCommand) {
      const matched = matchSlashSubmission(raw, props.slashCommands);
      if (matched) {
        await handleSelectSlashCommand(matched.command, matched.args);
        return;
      }
    }

    if (props.streaming) {
      if (props.onEnqueue) {
        setComposerTextAndNotify("");
        mentionPickerForced.set(false);
        modelPickerOpen.set(false);
        props.onEnqueue(raw);
      }
      return;
    }

    setComposerTextAndNotify("");
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
    modelPickerOpen.set(false);
    await Promise.resolve(props.onSend(raw));
  };

  /* ── Keyboard Navigation + 500ms Double-Esc Stop (0-Leak Cleanup) ── */

  effect(() => {
    const unbinds: (() => void)[] = [];
    const blockingOverlay =
      showSlashPicker() || showMentionPicker() || modelPickerOpen() || Boolean(props.hasOpenOverlay);

    if (blockingOverlay || !props.streaming) {
      doubleEsc.reset();
      if (untracked(escArmedHint)) escArmedHint.set(false);
    }

    if (showSlashPicker()) {
      unbinds.push(
        keymap.bind(
          "down",
          () => {
            const len = filteredSlashCommands().length;
            if (len > 0) slashActiveIdx.update((i) => (i + 1) % len);
          },
          { when: "always" },
        ),
        keymap.bind(
          "up",
          () => {
            const len = filteredSlashCommands().length;
            if (len > 0) slashActiveIdx.update((i) => (i - 1 + len) % len);
          },
          { when: "always" },
        ),
        keymap.bind(
          "enter",
          () => {
            if (composerComposing()) return;
            const list = filteredSlashCommands();
            const idx = Math.min(slashActiveIdx(), Math.max(0, list.length - 1));
            const cmd = list[idx];
            if (cmd) void handleSelectSlashCommand(cmd, "");
          },
          { when: "always" },
        ),
        keymap.bind(
          "escape",
          () => {
            slashDismissed.set(true);
            slashActiveIdx.set(0);
          },
          { when: "always" },
        ),
      );
    } else if (showMentionPicker()) {
      unbinds.push(
        keymap.bind(
          "down",
          () => {
            const len = orderedMentionOptions().length;
            if (len > 0) mentionActiveIdx.update((i) => (i + 1) % len);
          },
          { when: "always" },
        ),
        keymap.bind(
          "up",
          () => {
            const len = orderedMentionOptions().length;
            if (len > 0) mentionActiveIdx.update((i) => (i - 1 + len) % len);
          },
          { when: "always" },
        ),
        keymap.bind(
          "enter",
          () => {
            if (composerComposing()) return;
            const list = orderedMentionOptions();
            const idx = Math.min(mentionActiveIdx(), Math.max(0, list.length - 1));
            const opt = list[idx];
            if (opt) handlePickMentionOption(opt);
          },
          { when: "always" },
        ),
        keymap.bind(
          "escape",
          () => {
            mentionPickerForced.set(false);
            mentionDismissed.set(true);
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
    } else {
      if (props.streaming && props.onStop) {
        unbinds.push(
          keymap.bind(
            "escape",
            () => {
              const action = doubleEsc.handleEscape({
                nowMs: Date.now(),
                isStreaming: props.streaming,
                hasBlockingOverlay: Boolean(props.hasOpenOverlay),
                isComposing: composerComposing(),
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
      if (
        Boolean(props.onEditLastUserMessage) &&
        composerFocused() &&
        !composerComposing() &&
        composerText().length === 0
      ) {
        unbinds.push(
          keymap.bind(
            "up",
            () => {
              if (composerComposing() || composerText().length > 0) return;
              props.onEditLastUserMessage?.();
            },
            { when: "always" },
          ),
        );
      }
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

      {/* Floating `/` Slash Command Popover */}
      <If when={showSlashPicker()}>
        <View class="items-center px-5 pb-1.5">
          <SlashCommandPopover
            commands={filteredSlashCommands()}
            activeIndex={slashActiveIdx()}
            query={activeSlashQuery() ?? ""}
            testIDPrefix={props.testIDPrefix}
            onSelect={(cmd) => void handleSelectSlashCommand(cmd, "")}
          />
        </View>
      </If>

      {/* Floating Grouped `@mention` Picker (Bots + Workspace Resources) */}
      <If when={showMentionPicker()}>
        <View class="items-center px-5 pb-1.5">
          <View
            testID={`${props.testIDPrefix}-mention-picker`}
            style={AGENT_MOTION.popover}
            class="w-full max-w-[780px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
          >
            <Scroll class="max-h-[260px]" contentClass="gap-0.5">
              {/* Bots Group */}
              <If when={botMentionOptions().length > 0}>
                <View class="gap-0.5">
                  <If when={showMentionGroupHeaders()}>
                    <View class="px-2.5 pt-1 pb-0.5">
                      <Text
                        testID={`${props.testIDPrefix}-mention-group-bot`}
                        class="text-[11px] font-medium text-ink-tertiary"
                      >
                        {isZh() ? "AI 同事" : "Bots"}
                      </Text>
                    </View>
                  </If>
                  <Each of={botMentionOptions()} key={(m) => `bot:${m.slug}:${m.testID}`}>
                    {(opt, idx) => (
                      <Button
                        testID={opt().testID}
                        style={AGENT_MOTION.hover}
                        selected={mentionActiveIdx() === idx()}
                        onPress={() => handlePickMentionOption(opt())}
                        class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${
                          mentionActiveIdx() === idx()
                            ? "bg-tint-strong"
                            : "bg-transparent hover:bg-tint-field"
                        }`}
                      >
                        <View class="flex-row items-center gap-2 flex-1 min-w-0">
                          <If when={showMentionGroupHeaders()}>
                            <ToneIcon
                              name={resolveMentionIconName(opt())}
                              size={13}
                              class="tint-ink-secondary shrink-0"
                            />
                          </If>
                          <Text class="text-sm font-medium text-foreground truncate">
                            {opt().label}
                          </Text>
                        </View>
                        <Text class="text-xs text-ink-tertiary shrink-0">
                          {opt().subtitle ?? `@${opt().slug}`}
                        </Text>
                      </Button>
                    )}
                  </Each>
                </View>
              </If>

              {/* Workspace Resources Group */}
              <If when={workspaceMentionOptions().length > 0}>
                <View
                  class={
                    botMentionOptions().length > 0
                      ? "pt-1 mt-0.5 border-t border-border gap-0.5"
                      : "gap-0.5"
                  }
                >
                  <View class="px-2.5 pt-1 pb-0.5">
                    <Text
                      testID={`${props.testIDPrefix}-mention-group-workspace`}
                      class="text-[11px] font-medium text-ink-tertiary"
                    >
                      {isZh() ? "工作区资源" : "Workspace"}
                    </Text>
                  </View>
                  <Each
                    of={workspaceMentionOptions()}
                    key={(m) => `ws:${m.slug}:${m.testID}`}
                  >
                    {(opt, idx) => {
                      const globalIdx = () => botMentionOptions().length + idx();
                      return (
                        <Button
                          testID={opt().testID}
                          style={AGENT_MOTION.hover}
                          selected={mentionActiveIdx() === globalIdx()}
                          onPress={() => handlePickMentionOption(opt())}
                          class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${
                            mentionActiveIdx() === globalIdx()
                              ? "bg-tint-strong"
                              : "bg-transparent hover:bg-tint-field"
                          }`}
                        >
                          <View class="flex-row items-center gap-2 flex-1 min-w-0">
                            <ToneIcon
                              name={resolveMentionIconName(opt())}
                              size={13}
                              class="tint-ink-secondary shrink-0"
                            />
                            <Text class="text-sm font-medium text-foreground truncate">
                              {opt().label}
                            </Text>
                          </View>
                          <Text class="text-xs text-ink-tertiary shrink-0 truncate max-w-[200px]">
                            {opt().subtitle ?? opt().insertText ?? `@${opt().slug}`}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </If>
            </Scroll>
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

          {/* Optional Restrained Streaming Stage Strip (single line, zero pulsing dots) */}
          <If when={Boolean(props.streamingStageLabel?.trim())}>
            <View
              testID={`${props.testIDPrefix}-streaming-stage`}
              class="px-1.5 flex-row items-center"
            >
              <Text class="text-xs text-ink-tertiary truncate tabular-nums">
                {props.streamingStageLabel?.trim() ?? ""}
              </Text>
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

          {/* Top Bar: Attachments Strip (`FileTypeIcon` + `tabular-nums` size + uploading/remove) */}
          <If when={Boolean(props.attachments && props.attachments.length > 0)}>
            <View
              testID={`${props.testIDPrefix}-attachments-strip`}
              class="flex-row flex-wrap items-center gap-1.5"
            >
              <Each of={props.attachments ?? []} key={(a) => a.id}>
                {(att) => {
                  const sizeText = () => formatAttachmentSize(att().sizeBytes);
                  return (
                    <View
                      testID={`${props.testIDPrefix}-attachment-${att().id}`}
                      style={G2}
                      class="px-2.5 py-1 rounded-[10px] bg-tint-field flex-row items-center gap-1.5"
                    >
                      <FileTypeIcon name={resolveAttachmentIconName(att())} size={14} />
                      <Text class="text-xs text-foreground truncate max-w-[160px]">
                        {att().name}
                      </Text>
                      <If when={Boolean(sizeText())}>
                        <Text class="text-[11px] text-ink-tertiary tabular-nums shrink-0">
                          {sizeText()}
                        </Text>
                      </If>
                      <If when={Boolean(att().uploading)}>
                        <Text class="text-[11px] text-ink-secondary shrink-0">
                          {isZh() ? "上传中…" : "Uploading…"}
                        </Text>
                      </If>
                      <If when={Boolean(props.onRemoveAttachment)}>
                        <Button
                          testID={`${props.testIDPrefix}-attachment-remove-${att().id}`}
                          accessibilityLabel={t("common.remove")}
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
              composerComposing.set(composing);
              composerFocused.set(true);
            }}
            onChange={({ value }) => {
              composerFocused.set(true);
              setComposerTextAndNotify(value);
            }}
            onSubmit={() => {
              if (!composerComposing()) void handleSubmitOrEnqueue();
            }}
          />

          {/* Bottom Toolbar */}
          <View class="flex-row items-center justify-between gap-2">
            {/* Left Controls: Model Selector + Thought Level + @mention + Attach + Quick Mentions + Voice */}
            <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
              <Button
                testID={props.modelTriggerTestID ?? `${props.testIDPrefix}-model-trigger`}
                accessibilityLabel={t("agent.selectEngineA11y")}
                style={AGENT_MOTION.press}
                onPress={() => {
                  mentionPickerForced.set(false);
                  slashDismissed.set(true);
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
                    slashDismissed.set(true);
                    mentionDismissed.set(false);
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

              {/* Restrained Attachment Picker Icon Button */}
              <If when={Boolean(props.onPickAttachment)}>
                <Button
                  testID={`${props.testIDPrefix}-attach-btn`}
                  accessibilityLabel={isZh() ? "添加附件" : "Add attachment"}
                  tooltip={
                    <ToneTooltip
                      label={isZh() ? "添加附件" : "Add attachment"}
                      placement="top"
                    />
                  }
                  style={AGENT_MOTION.press}
                  onPress={() => props.onPickAttachment?.()}
                  class="w-7 h-7 rounded-full items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.96] shrink-0"
                >
                  <ToneIcon name="paperclip" size={14} class="tint-ink-secondary" />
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
                          handlePickMentionOption({
                            slug: qm().slug,
                            label: qm().label,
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
