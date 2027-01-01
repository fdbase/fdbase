/**
 * ZCodeComposer — Unified ZCode-grade single-box native composer (`rounded-[22px]`)
 * shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`).
 *
 * Implements ZC-06, ZC-07, ZC-12, ZC-14, ZC-15, ZC-16, and ZC-25:
 * - ZC-06: Per-conversation draft persistence (250ms throttle), 30-entry deduplicated prompt history
 *   (`↑`/`↓` from empty/first-line caret with `stashedDraft` restore), `InputRef` + `onSelectionChange`
 *   exact caret/selection restore 1 frame after popover/dialog close, 3-state auto-focus,
 *   `commitComposition()` before every submit (zero CJK character drop), single-box Steer (`⌘+Enter`)
 *   & Queue (`Enter`), snapshot rollback on send error, `EscapeDismissStack` layers 2 & 4.
 * - ZC-07: CJK-adjacent `@` trigger blocking emails (`foo@bar.com`), 3-group `@mention`
 *   (`bot` + `workspace` + `local_file` with Git-changed priority) + `Tab` completion,
 *   full `PasteEvent` router (max 10, `.ts` MIME fix, `tooLarge` Toast, HTML `<table>` text preference,
 *   `>=15KB` `clipboard-text` chip, per-chip retry, empty-text send with ready attachments, send-lock).
 * - ZC-12: Orthogonal `ModeSwitchPopover` (`Plan` + `ask`/`guarded`/`auto` with `ToneDialog` confirm)
 *   + `⇧Tab` / `Ctrl+Shift+M` mode cycling.
 * - ZC-15: Direction-aware native `<Popover placement="top">` `ModelSelectorPopover` (0px jump),
 *   Effort stepped slider, Pinned favorites, `usageLimits` hint, Space-scoped persistence.
 * - ZC-16: Leading non-composing `、` -> `/` normalization, 8 Slash commands + Space Skills group
 *   in anchored `<Popover placement="top">` + `Tab` completion, and `ContextUsagePopover` ring.
 * - ZC-25: `ComposerQueuePanel` (reorder/promote/steer/inline-edit/auto-pause confirm),
 *   `120ms` `Send ↔ Stop` morph inside fixed `28×28` circle, and 3-level narrow toolbar collapse
 *   (`<620`/`<520`/`<440px`) + `flex-wrap` for `{ en, 16px, 760px }` zero overflow.
 */
import {
  cleanup,
  computed,
  effect,
  type InputRef,
  type JSX,
  keymap,
  linkedSignal,
  type PasteEvent,
  type Placement,
  reduceMotion,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { Button, Input, Popover } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  registerEscapeDismiss,
  workbenchCommandEvent,
} from "../../lib/shortcuts";
import {
  appearanceMode,
  commandPaletteOpen,
  notificationsOpen,
  pushToast,
  quickCaptureOpen,
  quitConfirmOpen,
  typographyPrefs,
  windowActive,
} from "../../lib/store";
import type {
  GatewayModelItem,
  HarnessAgentInfo,
  ReasoningEffortLevel,
  SkillSummary,
  UsageLimitInfo,
} from "../../lib/types";
import {
  directionalPopupClasses,
  EngineIcon,
  FileTypeIcon,
  G2,
  MOTION,
  resolveMotionStyle,
  ToneIcon,
  type ToneIconName,
  ToneScrollFade,
  ToneTooltip,
} from "../../ui";
import { insertAtMention } from "../bots/botsData";
import { appendMentionToken, resolveAgentEngineIconId } from "./agentState";
import {
  extractAtMentionMatch,
  filterGroupedSlashCommands,
  normalizeLeadingSlashAlias,
  skillsToSlashCommands,
} from "./chatWorkspaceRefs";
import {
  type ComposerAttachmentItem,
  type ComposerAttachmentKind,
  type ComposerAttachmentStatus,
  DEFAULT_PASTE_MAX_SIZE_BYTES,
  evaluateComposerSendReadiness,
  formatAttachmentSize,
  MAX_COMPOSER_ATTACHMENTS,
  processComposerPasteEvent,
  resolveAttachmentIconName,
  resolveAttachmentStatus,
} from "./composerAttachments";
import {
  clearComposerDraft,
  type ComposerSelectionRange,
  createPromptHistoryNavState,
  flushComposerDrafts,
  getPromptHistory,
  hydrateComposerDraftStore,
  type PromptHistoryNavState,
  pushPromptHistory,
  resolveComposerAutoFocus,
  setComposerDraft,
  shouldRecallHistoryOnArrow,
  stepPromptHistory,
} from "./composerDraftStore";
import {
  ComposerQueuePanel,
  type QueuePauseReason,
} from "./ComposerQueuePanel";
import { ContextUsagePopover } from "./ContextUsagePopover";
import { ModelSelectorPopover } from "./ModelSelectorPopover";
import {
  type ExecutionPermissionMode,
  ModeSwitchPopover,
  nextExecutionPermissionMode,
} from "./ModeSwitchPopover";
import {
  type ComposerSlashCommand,
  SlashCommandPopover,
} from "./SlashCommandPopover";
import {
  getEffortMeterProgress,
  type QueuedMessageItem,
} from "./zcodeChatModel";

export type {
  ComposerAttachmentItem,
  ComposerAttachmentKind,
  ComposerAttachmentStatus,
  ComposerSlashCommand,
  ExecutionPermissionMode,
  QueuePauseReason,
};
export { formatAttachmentSize, resolveAttachmentIconName };

export interface ComposerQuoteRef {
  id: string;
  senderLabel: string;
  content: string;
}

export type ComposerMentionGroup = "bot" | "workspace" | "local_file";
export type ComposerMentionResourceKind = "page" | "table" | "file";

export interface ComposerMentionOption {
  slug: string;
  label: string;
  subtitle?: string;
  testID: string;
  group?: ComposerMentionGroup;
  resourceKind?: ComposerMentionResourceKind;
  insertText?: string;
  gitChanged?: boolean;
  path?: string;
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
  streamingStageLabel?: string | null;
  models: GatewayModelItem[];
  selectedModelId: string | null;
  recentModelIds?: string[];
  pinnedModelIds?: string[];
  onTogglePinModel?: (modelId: string) => void;
  selectedModelLabel: string;
  selectedEngineId?: string;
  spaceId?: string;
  harnesses?: HarnessAgentInfo[];
  usageLimits?: readonly UsageLimitInfo[];
  showSpaceDefault?: boolean;
  supportedEffortLevels: ReasoningEffortLevel[];
  reasoningEffort: ReasoningEffortLevel;
  onSelectEffort?: (level: ReasoningEffortLevel) => void;
  /** ZC-12 orthogonal Plan & Permission mode controls (rendered when handlers are supplied). */
  planMode?: boolean;
  permissionMode?: ExecutionPermissionMode;
  onChangePlanMode?: (enabled: boolean) => void;
  onChangePermissionMode?: (mode: ExecutionPermissionMode) => void;
  /** ZC-16 Context usage ring & `/compact` controls. */
  contextUsedTokens?: number;
  contextWindow?: number;
  contextInputTokens?: number;
  contextOutputTokens?: number;
  contextCacheReadTokens?: number;
  contextCacheHitRatePct?: number | null;
  compacting?: boolean;
  onCompact?: () => void | Promise<void>;
  /** ZC-25 Queue panel state & manipulation callbacks. */
  queuedMessages?: QueuedMessageItem[];
  queuePaused?: boolean;
  queuePauseReason?: QueuePauseReason | null;
  queuePromptClearConfirm?: boolean;
  onMoveQueuedUp?: (id: string) => void;
  onMoveQueuedDown?: (id: string) => void;
  onPromoteQueued?: (id: string) => void;
  onSteerQueued?: (id: string) => void;
  onEditQueued?: (id: string, nextText: string) => void;
  onPauseQueue?: () => void;
  onResumeQueue?: () => void;
  onClearQueued?: () => void;
  onDismissQueueClearConfirm?: () => void;
  quotedMessage?: ComposerQuoteRef | null;
  attachments?: ComposerAttachmentItem[];
  maxAttachments?: number;
  pasteMaxSizeBytes?: number;
  onAddAttachments?: (items: ComposerAttachmentItem[]) => void;
  onRetryAttachment?: (id: string) => void;
  mentionOptions?: ComposerMentionOption[];
  quickMentions?: { slug: string; label: string; testID: string }[];
  autoMentionTrigger?: boolean;
  slashCommands?: readonly ComposerSlashCommand[];
  spaceSkills?: readonly Pick<SkillSummary, "id" | "slug" | "name" | "description" | "enabled">[];
  onExecuteSlashCommand?: (
    command: ComposerSlashCommand,
    args: string,
  ) => void | Promise<void>;
  voiceDictationActive?: boolean;
  onToggleVoice?: () => void;
  onPickAttachment?: () => void;
  onEditLastUserMessage?: () => void;
  onRegisterTextAppender?: (appender: (snippet: string) => void) => () => void;
  /** Optional registration hook allowing parent dialogs/settings to restore composer focus & selection on close. */
  onRegisterFocusRestorer?: (restorer: () => void) => () => void;
  /** Enables 3-state auto-focus on conversation switch (`focus-now | defer | skip`). */
  autoFocusOnSwitch?: boolean;
  onSelectModel: (model: GatewayModelItem) => void;
  onSelectEngine?: (engineId: string) => void;
  onCycleEffort: () => void;
  onClearQuote?: () => void;
  onRemoveAttachment?: (id: string) => void;
  onRemoveQueued?: (id: string) => void;
  onSend: (text: string) => void | Promise<void>;
  /** ZC-06 single-box Steer callback (`⌘+Enter` while streaming). */
  onSteer?: (text: string) => void | Promise<void>;
  onEnqueue?: (text: string) => void;
  onStop?: () => void;
  modelTriggerTestID?: string;
  modelPickerTestID?: string;
  stopBtnTestID?: string;
}

/** Extracts active `/query` prefix (including leading `、` alias) when on a single line without whitespace or path slashes. */
export function extractComposerSlashQuery(text: string): string | null {
  const normalized = normalizeLeadingSlashAlias(text, false);
  if (!normalized.startsWith("/")) return null;
  if (/[\s\r\n]/.test(normalized)) return null;
  if (normalized.slice(1).includes("/")) return null;
  return normalized.slice(1);
}

/** Filters slash commands by command slug, id, alias, title, or description (case-insensitive). */
export function filterComposerSlashCommands(
  commands: readonly ComposerSlashCommand[],
  query: string,
): ComposerSlashCommand[] {
  const q = query.trim().toLowerCase().replace(/^\/+/, "");
  if (!q) return [...commands];
  return commands.filter((item) => {
    const cmd = item.command.toLowerCase().replace(/^\/+/, "");
    const aliasHit = (item.aliases ?? []).some((a) => a.toLowerCase().includes(q));
    return (
      cmd.includes(q) ||
      item.id.toLowerCase().includes(q) ||
      aliasHit ||
      item.title.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q)
    );
  });
}

/** Matches a submitted `/command [args]` (or leading `、command [args]`) line against configured slash commands. */
export function matchSlashSubmission(
  text: string,
  commands: readonly ComposerSlashCommand[],
): { command: ComposerSlashCommand; args: string } | null {
  const trimmed = normalizeLeadingSlashAlias(text.trim(), false);
  if (!trimmed.startsWith("/") || commands.length === 0) return null;
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const token = match[1].toLowerCase();
  const args = (match[2] ?? "").trim();
  const hit = commands.find(
    (c) =>
      c.command.toLowerCase().replace(/^\/+/, "") === token ||
      c.id.toLowerCase() === token ||
      (c.skillSlug ?? "").toLowerCase() === token ||
      (c.aliases ?? []).some((a) => a.toLowerCase() === token),
  );
  return hit ? { command: hit, args } : null;
}

/**
 * Extracts active `@query` token ending at `cursorPos` (defaults to end of `text`).
 * Supports Chinese/CJK immediately preceding `@` (`请总结@周报`) while blocking emails (`foo@bar.com`).
 */
export function extractComposerMentionQuery(
  text: string,
  cursorPos = text.length,
): string | null {
  const match = extractAtMentionMatch(text, cursorPos);
  return match ? match.query : null;
}

/** Inserts a mention option, preferring `option.insertText` over `@slug`, supporting CJK-adjacent `@`. */
export function insertMentionOption(
  text: string,
  option: ComposerMentionOption,
  autoMentionTrigger: boolean,
  cursorPos = text.length,
): string {
  const custom = option.insertText?.trim();
  const match = autoMentionTrigger ? extractAtMentionMatch(text, cursorPos) : null;

  if (custom) {
    if (match) {
      const before = text.slice(0, match.start);
      const after = text.slice(match.end);
      const trail = after.startsWith(" ") ? "" : " ";
      return `${before}${custom}${trail}${after}`;
    }
    const sep = text.length === 0 || /\s$/.test(text) ? "" : " ";
    return `${text}${sep}${custom} `;
  }

  const clean = option.slug.replace(/^@+/, "");
  if (autoMentionTrigger) {
    if (match) {
      const before = text.slice(0, match.start);
      const after = text.slice(match.end);
      const trail = after.startsWith(" ") ? "" : " ";
      return `${before}@${clean}${trail}${after}`;
    }
    return insertAtMention(text, option.slug);
  }
  return appendMentionToken(text, option.slug);
}

/** Resolves 3-level narrow toolbar collapse tier (`0`: >=620, `1`: <620, `2`: <520, `3`: <440). */
export function resolveComposerNarrowTier(widthPx: number): 0 | 1 | 2 | 3 {
  if (!Number.isFinite(widthPx) || widthPx <= 0 || widthPx >= 620) return 0;
  if (widthPx >= 520) return 1;
  if (widthPx >= 440) return 2;
  return 3;
}

function resolveMentionIconName(opt: ComposerMentionOption): ToneIconName {
  if (opt.group === "local_file") return "file";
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
  void hydrateComposerDraftStore();

  // Independent per-field signals per NSH v0.12; linkedSignal resets cleanly on `draftKey` change
  const composerText = linkedSignal<string>(() => {
    const key = props.draftKey;
    if (key === undefined) {
      return untracked(() => props.initialText ?? "");
    }
    return untracked(() => props.draftValue ?? props.initialText ?? "");
  });
  const composerFocused = signal(false);
  const composerComposing = signal(false);
  const historyNav = linkedSignal<PromptHistoryNavState>(() => {
    void props.draftKey;
    return createPromptHistoryNavState();
  });
  const historySuppressedTriggers = linkedSignal<boolean>(() => {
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
  const mentionPlacement = signal<Placement>("top");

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
  const modePickerOpen = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });
  const modeConfirmAutoOpen = signal(false);

  // Fallback internal attachments list when parent does not manage pasted attachments
  const localPastedAttachments = linkedSignal<ComposerAttachmentItem[]>(() => {
    void props.draftKey;
    return [];
  });

  // Measured composer width for 3-level narrow collapse (`<620`/`<520`/`<440px`)
  const composerWidth = signal<number>(780);
  const composerBoxRef = signal<ViewRef | null>(null);

  // ZC-06 InputRef + exact selection tracking & 1-frame restore
  let inputRef: InputRef | null = null;
  let lastSelectionRef: ComposerSelectionRange = { start: 0, end: 0 };
  let restoreFocusTimer: ReturnType<typeof setTimeout> | null = null;
  let wasComposerFocusedBeforeModal = false;

  const isZh = () => resolvedLocale() === "zh-CN";
  const resolvedAppearance = (): "light" | "dark" =>
    appearanceMode() === "dark" ? "dark" : "light";

  const narrowTier = computed<0 | 1 | 2 | 3>(() =>
    resolveComposerNarrowTier(composerWidth()),
  );

  const effectiveAttachments = computed<ComposerAttachmentItem[]>(() => {
    const external = props.attachments ?? [];
    const local = localPastedAttachments();
    return local.length > 0 ? [...external, ...local] : external;
  });

  const hasBlockingShellModal = (): boolean =>
    commandPaletteOpen() ||
    quickCaptureOpen() ||
    notificationsOpen() ||
    quitConfirmOpen() ||
    modeConfirmAutoOpen();

  const restoreComposerFocusAndSelection = (attempt = 0) => {
    if (restoreFocusTimer !== null) {
      clearTimeout(restoreFocusTimer);
      restoreFocusTimer = null;
    }
    const decision = resolveComposerAutoFocus({
      hasBlockingModal: hasBlockingShellModal(),
      hasActivePopover:
        modelPickerOpen() ||
        modePickerOpen() ||
        showSlashPicker() ||
        showMentionPicker(),
      inputMounted: Boolean(inputRef),
      windowFocused: windowActive(),
    });
    if (decision === "skip") return;
    if (decision === "defer") {
      if (attempt < 2) {
        restoreFocusTimer = setTimeout(() => {
          restoreFocusTimer = null;
          restoreComposerFocusAndSelection(attempt + 1);
        }, 32);
      }
      return;
    }

    const saved = { ...lastSelectionRef };
    restoreFocusTimer = setTimeout(() => {
      restoreFocusTimer = null;
      if (!inputRef) return;
      const len = composerText().length;
      const start = Math.max(0, Math.min(saved.start, len));
      const end = Math.max(start, Math.min(saved.end, len));
      try {
        inputRef.focus();
        inputRef.setSelection(start, end);
      } catch {
        // Ignore in headless test hosts without native selection support.
      }
    }, 16);
  };

  if (props.onRegisterFocusRestorer) {
    const unregister = props.onRegisterFocusRestorer(() =>
      restoreComposerFocusAndSelection(),
    );
    cleanup(() => {
      unregister();
    });
  }

  // Auto-restore focus when shell modals close if composer held focus beforehand
  effect(() => {
    const modalOpen = hasBlockingShellModal();
    if (modalOpen) {
      if (composerFocused()) {
        wasComposerFocusedBeforeModal = true;
      }
    } else if (wasComposerFocusedBeforeModal) {
      wasComposerFocusedBeforeModal = false;
      restoreComposerFocusAndSelection();
    }
  });

  // 3-state auto-focus when switching conversations (when enabled)
  effect(() => {
    void props.draftKey;
    if (!props.autoFocusOnSwitch) return;
    const len = untracked(() => composerText().length);
    lastSelectionRef = { start: len, end: len };
    restoreComposerFocusAndSelection();
  });

  cleanup(() => {
    if (restoreFocusTimer !== null) {
      clearTimeout(restoreFocusTimer);
      restoreFocusTimer = null;
    }
    void flushComposerDrafts();
  });

  const setComposerTextAndNotify = (
    next: string,
    opts?: { fromHistory?: boolean; immediatePersist?: boolean },
  ) => {
    composerText.set(next);
    if (opts?.fromHistory) {
      historySuppressedTriggers.set(true);
      slashDismissed.set(true);
      mentionDismissed.set(true);
    } else {
      historySuppressedTriggers.set(false);
      historyNav.set(createPromptHistoryNavState());
      slashDismissed.set(false);
      slashActiveIdx.set(0);
      mentionDismissed.set(false);
      mentionActiveIdx.set(0);
    }
    if (props.draftKey) {
      setComposerDraft(props.draftKey, next, {
        immediate: opts?.immediatePersist,
      });
    }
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

  /* ── Slash Commands + Space Skills Filtering & Trigger (ZC-16) ──── */

  const mergedSlashCommands = computed<ComposerSlashCommand[]>(() => {
    const base = props.slashCommands ?? [];
    const skills = props.spaceSkills
      ? skillsToSlashCommands(props.spaceSkills, resolvedLocale())
      : [];
    if (skills.length === 0) return [...base];
    const seen = new Set(base.map((c) => c.id));
    return [...base, ...skills.filter((s) => !seen.has(s.id))];
  });

  const activeSlashQuery = computed<string | null>(() => {
    if (composerComposing() || historySuppressedTriggers()) return null;
    if (mergedSlashCommands().length === 0) return null;
    return extractComposerSlashQuery(composerText());
  });

  const groupedSlashResult = computed(() => {
    const q = activeSlashQuery();
    if (q === null) {
      return {
        builtin: [] as ComposerSlashCommand[],
        skills: [] as ComposerSlashCommand[],
        ordered: [] as ComposerSlashCommand[],
        bestMatchIndex: 0,
      };
    }
    const base = mergedSlashCommands();
    const hasGroups = base.some((c) => c.group === "skill");
    if (!hasGroups) {
      const filtered = filterComposerSlashCommands(base, q);
      return {
        builtin: filtered,
        skills: [] as ComposerSlashCommand[],
        ordered: filtered,
        bestMatchIndex: 0,
      };
    }
    const res = filterGroupedSlashCommands(
      base as Parameters<typeof filterGroupedSlashCommands>[0],
      q,
    );
    return {
      builtin: res.builtin as ComposerSlashCommand[],
      skills: res.skills as ComposerSlashCommand[],
      ordered: res.ordered as ComposerSlashCommand[],
      bestMatchIndex: res.bestMatchIndex,
    };
  });

  const filteredSlashCommands = computed<ComposerSlashCommand[]>(
    () => groupedSlashResult().ordered,
  );

  // Keep cross-group best match highlighted when query changes
  effect(() => {
    const q = activeSlashQuery();
    if (q !== null && groupedSlashResult().ordered.length > 0) {
      slashActiveIdx.set(groupedSlashResult().bestMatchIndex);
    }
  });

  const showSlashPicker = computed<boolean>(
    () =>
      !composerComposing() &&
      !historySuppressedTriggers() &&
      !slashDismissed() &&
      activeSlashQuery() !== null &&
      filteredSlashCommands().length > 0,
  );

  const handleSelectSlashCommand = async (cmd: ComposerSlashCommand, args = "") => {
    setComposerTextAndNotify("", { immediatePersist: true });
    if (props.draftKey) clearComposerDraft(props.draftKey, { immediate: true });
    slashDismissed.set(false);
    slashActiveIdx.set(0);
    mentionPickerForced.set(false);
    modelPickerOpen.set(false);
    await Promise.resolve(props.onExecuteSlashCommand?.(cmd, args));
    restoreComposerFocusAndSelection();
  };

  const handleCompleteSlashWithTab = () => {
    const list = filteredSlashCommands();
    const idx = Math.min(slashActiveIdx(), Math.max(0, list.length - 1));
    const cmd = list[idx];
    if (!cmd) return;
    const normalized = cmd.command.startsWith("/") ? cmd.command : `/${cmd.command}`;
    const next = `${normalized} `;
    setComposerTextAndNotify(next);
    slashDismissed.set(true);
    lastSelectionRef = { start: next.length, end: next.length };
    restoreComposerFocusAndSelection();
  };

  /* ── @mention Grouping & Filtering (Bots + Workspace + Local Files) ─ */

  const activeMentionQuery = computed<string | null>(() => {
    if (composerComposing() || historySuppressedTriggers()) return null;
    if (!props.autoMentionTrigger) return null;
    return extractComposerMentionQuery(composerText());
  });

  const filteredMentionOptions = computed<ComposerMentionOption[]>(() => {
    const all = props.mentionOptions ?? [];
    const q = activeMentionQuery();
    if (!q) {
      return [...all].sort((a, b) => {
        if (a.group === "local_file" && b.group === "local_file") {
          if (Boolean(a.gitChanged) !== Boolean(b.gitChanged)) {
            return a.gitChanged ? -1 : 1;
          }
        }
        return 0;
      });
    }
    const lower = q.toLowerCase();
    return all
      .filter((opt) => {
        if (opt.slug === "all" && (opt.group ?? "bot") === "bot") {
          return "all".includes(lower) || opt.label.toLowerCase().includes(lower);
        }
        return (
          opt.slug.toLowerCase().includes(lower) ||
          opt.label.toLowerCase().includes(lower) ||
          (opt.path?.toLowerCase().includes(lower) ?? false) ||
          (opt.subtitle?.toLowerCase().includes(lower) ?? false) ||
          (opt.insertText?.toLowerCase().includes(lower) ?? false)
        );
      })
      .sort((a, b) => {
        if (a.group === "local_file" && b.group === "local_file") {
          if (Boolean(a.gitChanged) !== Boolean(b.gitChanged)) {
            return a.gitChanged ? -1 : 1;
          }
        }
        return 0;
      });
  });

  const botMentionOptions = computed<ComposerMentionOption[]>(() =>
    filteredMentionOptions().filter((opt) => (opt.group ?? "bot") === "bot"),
  );

  const workspaceMentionOptions = computed<ComposerMentionOption[]>(() =>
    filteredMentionOptions().filter((opt) => opt.group === "workspace"),
  );

  const localFileMentionOptions = computed<ComposerMentionOption[]>(() =>
    filteredMentionOptions().filter((opt) => opt.group === "local_file"),
  );

  const orderedMentionOptions = computed<ComposerMentionOption[]>(() => [
    ...botMentionOptions(),
    ...workspaceMentionOptions(),
    ...localFileMentionOptions(),
  ]);

  const showMentionGroupHeaders = computed<boolean>(
    () =>
      workspaceMentionOptions().length > 0 ||
      localFileMentionOptions().length > 0 ||
      orderedMentionOptions().some((opt) => opt.group !== undefined),
  );

  const showMentionPicker = computed<boolean>(
    () =>
      !showSlashPicker() &&
      orderedMentionOptions().length > 0 &&
      (mentionPickerForced() ||
        (!composerComposing() &&
          !historySuppressedTriggers() &&
          !mentionDismissed() &&
          activeMentionQuery() !== null)),
  );

  const handlePickMentionOption = (opt: ComposerMentionOption) => {
    const next = insertMentionOption(
      composerText(),
      opt,
      Boolean(props.autoMentionTrigger),
    );
    setComposerTextAndNotify(next);
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
    lastSelectionRef = { start: next.length, end: next.length };
    restoreComposerFocusAndSelection();
  };

  /* ── PasteEvent Router (ZC-07) ──────────────────────────────────── */

  const handlePasteEvent = (event: PasteEvent) => {
    const maxAtts = props.maxAttachments ?? MAX_COMPOSER_ATTACHMENTS;
    const result = processComposerPasteEvent(event, {
      existingCount: effectiveAttachments().length,
      maxAttachments: maxAtts,
    });

    if (result.tooLargeFiles.length > 0) {
      const names = result.tooLargeFiles
        .map((f) => `${f.name} (${formatAttachmentSize(f.size)})`)
        .join(", ");
      pushToast({
        title: isZh() ? "文件超过粘贴大小上限" : "Pasted file exceeds size limit",
        description: names,
        severity: "warning",
      });
    }

    if (result.droppedByCapCount > 0) {
      pushToast({
        title: isZh()
          ? `最多可添加 ${maxAtts} 个附件`
          : `Maximum ${maxAtts} attachments allowed`,
        description: isZh()
          ? `已忽略超出上限的 ${result.droppedByCapCount} 个项目`
          : `Ignored ${result.droppedByCapCount} item(s) over the limit`,
        severity: "warning",
      });
    }

    if (result.attachments.length > 0) {
      if (props.onAddAttachments) {
        props.onAddAttachments(result.attachments);
      } else {
        localPastedAttachments.update((prev) =>
          [...prev, ...result.attachments].slice(0, maxAtts),
        );
      }
      if (result.convertedLargeText) {
        pushToast({
          title: isZh()
            ? "长文本已转为剪贴板附件"
            : "Large paste converted to clipboard attachment",
          severity: "neutral",
        });
      }
    }

    if (result.insertPlainText !== null) {
      if (inputRef && typeof inputRef.insertText === "function") {
        try {
          inputRef.insertText(result.insertPlainText);
          return;
        } catch {
          // Fall through to controlled state splice in headless environments.
        }
      }
      const cur = composerText();
      const start = Math.max(0, Math.min(lastSelectionRef.start, cur.length));
      const end = Math.max(start, Math.min(lastSelectionRef.end, cur.length));
      const next = `${cur.slice(0, start)}${result.insertPlainText}${cur.slice(end)}`;
      const nextCaret = start + result.insertPlainText.length;
      lastSelectionRef = { start: nextCaret, end: nextCaret };
      setComposerTextAndNotify(next);
    }
  };

  /* ── Submit / Enqueue / Steer with CommitComposition & Rollback ─── */

  const sendReadiness = computed(() =>
    evaluateComposerSendReadiness(composerText(), effectiveAttachments()),
  );

  const commitActiveImeBeforeAction = () => {
    try {
      inputRef?.commitComposition();
    } catch {
      // Headless hosts without native IME commit degrade safely.
    }
  };

  const handleSteerSubmit = async () => {
    commitActiveImeBeforeAction();
    if (composerComposing()) return;
    if (!props.streaming || !props.onSteer) return;

    const prevText = composerText();
    const prevSel = { ...lastSelectionRef };
    const raw = prevText.trim();
    if (!raw) return;

    setComposerTextAndNotify("", { immediatePersist: true });
    if (props.draftKey) clearComposerDraft(props.draftKey, { immediate: true });
    mentionPickerForced.set(false);
    modelPickerOpen.set(false);
    modePickerOpen.set(false);

    try {
      await Promise.resolve(props.onSteer(raw));
      pushPromptHistory(raw);
    } catch (err) {
      // Snapshot rollback on steer error (ZC-06)
      setComposerTextAndNotify(prevText, { immediatePersist: true });
      lastSelectionRef = prevSel;
      restoreComposerFocusAndSelection();
      pushToast({
        title: t("agent.err.steerFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleSubmitOrEnqueue = async () => {
    // Always commit active CJK IME composition before reading/submitting (ZC-06)
    commitActiveImeBeforeAction();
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

    const readiness = sendReadiness();
    if (!readiness.allowed) {
      if (readiness.reason === "uploading") {
        pushToast({
          title: isZh() ? "附件上传中，请稍候发送" : "Attachments are still uploading",
          severity: "neutral",
        });
      } else if (readiness.reason === "failed") {
        pushToast({
          title: isZh()
            ? "存在上传失败的附件，请重试或移除后再发送"
            : "Retry or remove failed attachments before sending",
          severity: "warning",
        });
      }
      return;
    }

    const prevText = composerText();
    const prevSel = { ...lastSelectionRef };
    const raw = prevText.trim();

    if (
      raw &&
      mergedSlashCommands().length > 0 &&
      props.onExecuteSlashCommand
    ) {
      const matched = matchSlashSubmission(raw, mergedSlashCommands());
      if (matched) {
        await handleSelectSlashCommand(matched.command, matched.args);
        return;
      }
    }

    if (props.streaming) {
      if (props.onEnqueue && raw) {
        setComposerTextAndNotify("", { immediatePersist: true });
        if (props.draftKey) clearComposerDraft(props.draftKey, { immediate: true });
        mentionPickerForced.set(false);
        modelPickerOpen.set(false);
        modePickerOpen.set(false);
        pushPromptHistory(raw);
        props.onEnqueue(raw);
      }
      return;
    }

    setComposerTextAndNotify("", { immediatePersist: true });
    if (props.draftKey) clearComposerDraft(props.draftKey, { immediate: true });
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
    modelPickerOpen.set(false);
    modePickerOpen.set(false);

    try {
      await Promise.resolve(props.onSend(raw));
      if (raw) pushPromptHistory(raw);
      localPastedAttachments.set([]);
    } catch (err) {
      // Snapshot rollback on send error (ZC-06)
      setComposerTextAndNotify(prevText, { immediatePersist: true });
      lastSelectionRef = prevSel;
      restoreComposerFocusAndSelection();
      pushToast({
        title: isZh() ? "发送失败，已恢复输入内容" : "Send failed; draft restored",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  /* ── Mode Cycle Helper (⇧Tab / Ctrl+Shift+M) ────────────────────── */

  const handleCyclePermissionMode = () => {
    if (!props.onChangePermissionMode) return;
    const current: ExecutionPermissionMode = props.permissionMode ?? "ask";
    const next = nextExecutionPermissionMode(current);
    if (next === "auto") {
      modePickerOpen.set(false);
      modeConfirmAutoOpen.set(true);
      return;
    }
    props.onChangePermissionMode(next);
  };

  /* ── Workbench Command Bus Subscription (⌘M / ⌃⇧M) ──────────────── */

  let lastHandledCmdSeq = untracked(() => workbenchCommandEvent()?.seq ?? 0);
  effect(() => {
    const ev = workbenchCommandEvent();
    if (!ev || ev.seq <= lastHandledCmdSeq) return;
    lastHandledCmdSeq = ev.seq;
    if (ev.id === "cycleModel") {
      if (props.onChangePermissionMode) {
        handleCyclePermissionMode();
      } else {
        modelPickerOpen.update((v) => !v);
      }
    }
  });

  /* ── EscapeDismissStack Registration (Layer 2 Popovers & Layer 4 Stop) */

  const unregisterEscPopovers = registerEscapeDismiss(
    2,
    () => {
      if (showSlashPicker()) {
        slashDismissed.set(true);
        slashActiveIdx.set(0);
        restoreComposerFocusAndSelection();
        return true;
      }
      if (showMentionPicker()) {
        mentionPickerForced.set(false);
        mentionDismissed.set(true);
        restoreComposerFocusAndSelection();
        return true;
      }
      if (modelPickerOpen()) {
        modelPickerOpen.set(false);
        restoreComposerFocusAndSelection();
        return true;
      }
      if (modePickerOpen()) {
        modePickerOpen.set(false);
        restoreComposerFocusAndSelection();
        return true;
      }
      return false;
    },
    `${props.testIDPrefix}-composer-popovers`,
  );

  const unregisterEscStream = registerEscapeDismiss(
    4,
    () => {
      if (props.streaming && props.onStop) {
        props.onStop();
        return true;
      }
      return false;
    },
    `${props.testIDPrefix}-composer-stream-abort`,
  );

  cleanup(() => {
    unregisterEscPopovers();
    unregisterEscStream();
  });

  /* ── Keyboard Navigation with Strict 0-Leak Cleanup ─────────────── */

  effect(() => {
    const unbinds: (() => void)[] = [];
    const safeBind = (
      spec: string | Record<string, () => void>,
      fn?: () => void,
    ) => {
      try {
        if (typeof spec === "string" && fn) {
          unbinds.push(keymap.bind(spec, fn, { when: "always" }));
        } else if (typeof spec === "object") {
          unbinds.push(keymap.bind(spec, { when: "always" }));
        }
      } catch {
        // Ignore platform-reserved combos cleanly.
      }
    };

    if (showSlashPicker()) {
      safeBind("down", () => {
        const len = filteredSlashCommands().length;
        if (len > 0) slashActiveIdx.update((i) => (i + 1) % len);
      });
      safeBind("up", () => {
        const len = filteredSlashCommands().length;
        if (len > 0) slashActiveIdx.update((i) => (i - 1 + len) % len);
      });
      safeBind({
        enter: () => {
          if (composerComposing()) return;
          const list = filteredSlashCommands();
          const idx = Math.min(slashActiveIdx(), Math.max(0, list.length - 1));
          const cmd = list[idx];
          if (cmd) void handleSelectSlashCommand(cmd, "");
        },
        tab: () => {
          if (composerComposing()) return;
          handleCompleteSlashWithTab();
        },
      });
      safeBind("escape", () => {
        slashDismissed.set(true);
        slashActiveIdx.set(0);
        restoreComposerFocusAndSelection();
      });
    } else if (showMentionPicker()) {
      safeBind("down", () => {
        const len = orderedMentionOptions().length;
        if (len > 0) mentionActiveIdx.update((i) => (i + 1) % len);
      });
      safeBind("up", () => {
        const len = orderedMentionOptions().length;
        if (len > 0) mentionActiveIdx.update((i) => (i - 1 + len) % len);
      });
      safeBind({
        enter: () => {
          if (composerComposing()) return;
          const list = orderedMentionOptions();
          const idx = Math.min(mentionActiveIdx(), Math.max(0, list.length - 1));
          const opt = list[idx];
          if (opt) handlePickMentionOption(opt);
        },
        tab: () => {
          if (composerComposing()) return;
          const list = orderedMentionOptions();
          const idx = Math.min(mentionActiveIdx(), Math.max(0, list.length - 1));
          const opt = list[idx];
          if (opt) handlePickMentionOption(opt);
        },
      });
      safeBind("escape", () => {
        mentionPickerForced.set(false);
        mentionDismissed.set(true);
        restoreComposerFocusAndSelection();
      });
    } else if (composerFocused() && !composerComposing()) {
      const text = composerText();
      const history = getPromptHistory();
      const nav = historyNav();
      const canRecallUp = shouldRecallHistoryOnArrow(
        "up",
        text,
        lastSelectionRef,
        nav,
        history.length,
      );
      const canRecallDown = shouldRecallHistoryOnArrow(
        "down",
        text,
        lastSelectionRef,
        nav,
        history.length,
      );

      if (text.length === 0 && Boolean(props.onEditLastUserMessage) && !canRecallUp) {
        safeBind("up", () => {
          if (composerComposing() || composerText().length > 0) return;
          props.onEditLastUserMessage?.();
        });
      } else if (canRecallUp || canRecallDown) {
        const historyBindings: Record<string, () => void> = {};
        if (canRecallUp) {
          historyBindings.up = () => {
            if (composerComposing()) return;
            const cur = composerText();
            const h = getPromptHistory();
            if (!shouldRecallHistoryOnArrow("up", cur, lastSelectionRef, historyNav(), h.length)) {
              return;
            }
            const res = stepPromptHistory("up", cur, h, historyNav());
            if (res.changed) {
              historyNav.set(res.nextNav);
              setComposerTextAndNotify(res.nextText, { fromHistory: true });
              lastSelectionRef = { start: res.nextText.length, end: res.nextText.length };
            }
          };
        }
        if (canRecallDown) {
          historyBindings.down = () => {
            if (composerComposing()) return;
            const cur = composerText();
            const h = getPromptHistory();
            if (!shouldRecallHistoryOnArrow("down", cur, lastSelectionRef, historyNav(), h.length)) {
              return;
            }
            const res = stepPromptHistory("down", cur, h, historyNav());
            if (res.changed) {
              historyNav.set(res.nextNav);
              setComposerTextAndNotify(res.nextText, { fromHistory: true });
              lastSelectionRef = { start: res.nextText.length, end: res.nextText.length };
            }
          };
        }
        safeBind(historyBindings);
      }

      // Single-box Steer shortcut (`⌘+Enter` while streaming)
      if (props.streaming && Boolean(props.onSteer)) {
        safeBind("mod+enter", () => {
          void handleSteerSubmit();
        });
      }

      // Mode cycle (`⇧Tab` / `Ctrl+Shift+M`) when permission controls are enabled
      if (Boolean(props.onChangePermissionMode || props.onChangePlanMode)) {
        safeBind({
          "shift+tab": () => handleCyclePermissionMode(),
          "ctrl+shift+m": () => handleCyclePermissionMode(),
        });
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

  const hasText = () => composerText().trim().length > 0;
  const canSendNow = () => sendReadiness().allowed;

  const hasModeControls = () =>
    Boolean(props.onChangePlanMode || props.onChangePermissionMode);

  const mentionDirClasses = () => directionalPopupClasses(mentionPlacement());

  const morphBtnStyle = () =>
    resolveMotionStyle({
      borderCurve: "continuous",
      transitionProperty: "background-color, transform, opacity",
      transitionDuration: reduceMotion() ? 0 : 120,
      transitionTimingFunction: "cubic-bezier(0.23, 1, 0.32, 1)",
    });

  const handleRemoveAttachmentItem = (id: string) => {
    const isLocal = localPastedAttachments().some((item) => item.id === id);
    if (isLocal) {
      localPastedAttachments.update((list) => list.filter((item) => item.id !== id));
    } else {
      props.onRemoveAttachment?.(id);
    }
  };

  return (
    <View class="w-full shrink-0">
      {/* Unified Single-Box Floating Composer (22px outer / 10px pad -> 12px concentric inner) */}
      <View class="items-center px-5 pb-4 pt-1">
        <View
          ref={(node) => {
            composerBoxRef.set(node);
          }}
          onLayout={({ bounds }) => {
            const nextWidth = bounds.size.width;
            if (nextWidth > 0 && Math.abs(nextWidth - composerWidth()) >= 2) {
              composerWidth.set(nextWidth);
            }
          }}
          testID={`${props.testIDPrefix}-composer-box`}
          style={resolveMotionStyle(MOTION.hover)}
          class={`w-full max-w-[780px] rounded-[22px] bg-composer border shadow-tone-s p-2.5 gap-2 ${
            composerFocused() ? "border-ring" : "border-border hover:border-outline"
          }`}
        >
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

          {/* Top Bar: Quote Reply Banner (bilingual, zero hardcoded Chinese) */}
          <If when={Boolean(props.quotedMessage)}>
            <View
              testID={`${props.testIDPrefix}-quote-banner`}
              style={G2}
              class="rounded-[12px] bg-tint-field px-3 py-1.5 flex-row items-center justify-between gap-2"
            >
              <Text class="text-xs text-ink-secondary truncate flex-1">
                {isZh()
                  ? `引用 ${props.quotedMessage?.senderLabel ?? ""}：${(props.quotedMessage?.content ?? "").replace(/```tool_trace[\s\S]*?```/g, "").replace(/\s+/g, " ").trim()}`
                  : `Quote ${props.quotedMessage?.senderLabel ?? ""}: ${(props.quotedMessage?.content ?? "").replace(/```tool_trace[\s\S]*?```/g, "").replace(/\s+/g, " ").trim()}`}
              </Text>
              <Button
                testID={`${props.testIDPrefix}-quote-clear`}
                accessibilityLabel={t("common.close")}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => props.onClearQuote?.()}
                class="w-5 h-5 rounded-full items-center justify-center hover:bg-tint-strong shrink-0"
              >
                <ToneIcon name="x" size={11} class="tint-ink-secondary" />
              </Button>
            </View>
          </If>

          {/* Top Bar: Attachments Strip (`FileTypeIcon` + `tabular-nums` size + uploading/retry/remove) */}
          <If when={effectiveAttachments().length > 0}>
            <View
              testID={`${props.testIDPrefix}-attachments-strip`}
              class="flex-row flex-wrap items-center gap-1.5"
            >
              <Each of={effectiveAttachments()} key={(a) => a.id}>
                {(att) => {
                  const sizeText = () => formatAttachmentSize(att().sizeBytes);
                  const status = () => resolveAttachmentStatus(att());
                  return (
                    <View
                      testID={`${props.testIDPrefix}-attachment-${att().id}`}
                      style={G2}
                      class="px-2.5 py-1 rounded-[10px] bg-tint-field flex-row items-center gap-1.5 max-w-full"
                    >
                      <FileTypeIcon name={resolveAttachmentIconName(att())} size={14} />
                      <Text class="text-xs text-foreground truncate max-w-[160px]">
                        {att().name}
                      </Text>
                      <If when={Boolean(sizeText())}>
                        <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                          {sizeText()}
                        </Text>
                      </If>
                      <If when={status() === "uploading"}>
                        <Text class="text-xs text-ink-secondary shrink-0">
                          {isZh() ? "上传中…" : "Uploading…"}
                        </Text>
                      </If>
                      <If when={status() === "failed"}>
                        <View class="flex-row items-center gap-1 shrink-0">
                          <Text class="text-xs text-destructive shrink-0">
                            {isZh() ? "失败" : "Failed"}
                          </Text>
                          <If when={Boolean(props.onRetryAttachment)}>
                            <Button
                              testID={`${props.testIDPrefix}-attachment-retry-${att().id}`}
                              accessibilityLabel={t("common.retry")}
                              style={resolveMotionStyle(MOTION.press)}
                              onPress={() => props.onRetryAttachment?.(att().id)}
                              class="px-1.5 py-0.5 rounded-[6px] bg-tint-strong hover:bg-tint-strong items-center justify-center shrink-0"
                            >
                              <Text class="text-xs font-medium text-foreground">
                                {t("common.retry")}
                              </Text>
                            </Button>
                          </If>
                        </View>
                      </If>
                      <If
                        when={
                          Boolean(props.onRemoveAttachment) ||
                          localPastedAttachments().some((x) => x.id === att().id)
                        }
                      >
                        <Button
                          testID={`${props.testIDPrefix}-attachment-remove-${att().id}`}
                          accessibilityLabel={t("common.remove")}
                          style={resolveMotionStyle(MOTION.press)}
                          onPress={() => handleRemoveAttachmentItem(att().id)}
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

          {/* Top Bar: Full Queue Manipulation Panel (ZC-25) */}
          <ComposerQueuePanel
            items={props.queuedMessages ?? []}
            paused={props.queuePaused}
            pauseReason={props.queuePauseReason}
            streaming={props.streaming}
            promptClearConfirm={props.queuePromptClearConfirm}
            testIDPrefix={props.testIDPrefix}
            onMoveUp={props.onMoveQueuedUp}
            onMoveDown={props.onMoveQueuedDown}
            onPromote={props.onPromoteQueued}
            onSteerNow={props.onSteerQueued}
            onEdit={props.onEditQueued}
            onRemove={props.onRemoveQueued}
            onPause={props.onPauseQueue}
            onResume={props.onResumeQueue}
            onClearAll={props.onClearQueued}
            onDismissClearConfirm={props.onDismissQueueClearConfirm}
          />

          {/* Auto-growing Multi-line Input (zero nested box, InputRef + onSelectionChange + PasteEvent) */}
          <Input
            ref={(node) => {
              inputRef = node;
            }}
            value={composerText()}
            placeholder={props.placeholder}
            multiline={true}
            autoCorrect={false}
            spellCheck={false}
            submitBehavior="submit"
            pasteBehavior="report"
            pasteMaxSize={props.pasteMaxSizeBytes ?? DEFAULT_PASTE_MAX_SIZE_BYTES}
            accessibilityLabel={props.accessibilityLabel}
            testID={`${props.testIDPrefix}-composer-input`}
            style={{ fontWeight: typographyPrefs().uiFontWeight }}
            class="w-full min-h-[40px] max-h-[160px] px-1.5 pt-0.5 text-base text-foreground placeholder:text-ink-tertiary bg-transparent"
            onFocus={() => composerFocused.set(true)}
            onBlur={() => composerFocused.set(false)}
            onSelectionChange={({ start, end }) => {
              lastSelectionRef = { start, end };
            }}
            onCompositionChange={({ composing }) => {
              composerComposing.set(composing);
              composerFocused.set(true);
            }}
            onPaste={handlePasteEvent}
            onChange={({ value }) => {
              composerFocused.set(true);
              const normalized = composerComposing()
                ? value
                : normalizeLeadingSlashAlias(value, false);
              setComposerTextAndNotify(normalized);
            }}
            onSubmit={() => {
              if (!composerComposing()) void handleSubmitOrEnqueue();
            }}
          />

          {/* Bottom Toolbar (3-level narrow collapse `<620`/`<520`/`<440px` + `flex-wrap`) */}
          <View class="flex-row flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
            {/* Left Controls: Model Popover + Effort + Mode Switch + @mention + Attach + Quick Mentions + Voice */}
            <View class="flex-row flex-wrap items-center gap-1.5 flex-1 min-w-0">
              {/* Native Direction-Aware Model / Engine Selector Popover (NO onPress on trigger!) */}
              <ModelSelectorPopover
                open={modelPickerOpen()}
                onOpenChange={(next) => {
                  if (next) {
                    mentionPickerForced.set(false);
                    slashDismissed.set(true);
                    modePickerOpen.set(false);
                  }
                  modelPickerOpen.set(next);
                }}
                models={props.models}
                selectedModelId={props.selectedModelId}
                recentModelIds={props.recentModelIds}
                pinnedModelIds={props.pinnedModelIds}
                onTogglePinModel={props.onTogglePinModel}
                harnesses={props.harnesses}
                selectedEngineId={props.selectedEngineId}
                spaceId={props.spaceId}
                supportedEffortLevels={props.supportedEffortLevels}
                reasoningEffort={props.reasoningEffort}
                onSelectEffort={props.onSelectEffort}
                onCycleEffort={props.onCycleEffort}
                usageLimits={props.usageLimits}
                showSpaceDefault={props.showSpaceDefault}
                testID={props.modelPickerTestID ?? `${props.testIDPrefix}-model-picker`}
                testIDPrefix={props.testIDPrefix}
                onSelectModel={(model) => props.onSelectModel(model)}
                onSelectEngine={(engineId) => props.onSelectEngine?.(engineId)}
                onClose={() => modelPickerOpen.set(false)}
                onCloseRestoreFocus={() => restoreComposerFocusAndSelection()}
                trigger={
                  <Button
                    testID={props.modelTriggerTestID ?? `${props.testIDPrefix}-model-trigger`}
                    selected={modelPickerOpen()}
                    accessibilityLabel={t("agent.selectEngineA11y")}
                    style={resolveMotionStyle(MOTION.press)}
                    class="h-7 px-2.5 rounded-[12px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5 shrink-0 focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <EngineIcon
                      engineId={resolveAgentEngineIconId(props.selectedEngineId)}
                      size={14}
                    />
                    <Text
                      testID={`${props.testIDPrefix}-model-label`}
                      class={`text-xs font-medium text-foreground truncate ${
                        narrowTier() >= 2
                          ? "max-w-[92px]"
                          : narrowTier() === 1
                            ? "max-w-[116px]"
                            : "max-w-[144px]"
                      }`}
                    >
                      {props.selectedModelLabel}
                    </Text>
                    <ToneIcon name="chevron-down" size={12} class="tint-ink-secondary shrink-0" />
                  </Button>
                }
              />

              {/* Thought Level Cycle Control (collapses progressively at narrow tiers) */}
              <If when={props.supportedEffortLevels.length > 0}>
                <Button
                  testID={`${props.testIDPrefix}-effort-cycle`}
                  accessibilityLabel={t("agent.effort.tooltip")}
                  tooltip={
                    <ToneTooltip
                      label={t("agent.effort.tooltip")}
                      shortcut="⌃T"
                      placement="top"
                    />
                  }
                  style={resolveMotionStyle(MOTION.press)}
                  onPress={() => props.onCycleEffort()}
                  class={`h-7 rounded-[12px] active:scale-[0.98] flex-row items-center gap-1.5 shrink-0 focus-visible:outline-2 focus-visible:outline-ring ${
                    narrowTier() >= 2 ? "px-2" : "px-2.5"
                  } ${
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
                        ? "tint-ink-tertiary shrink-0"
                        : "tint-foreground shrink-0"
                    }
                  />
                  <If when={narrowTier() < 2}>
                    <Text
                      testID={`${props.testIDPrefix}-effort-label`}
                      class={`text-xs font-medium shrink-0 ${
                        props.reasoningEffort === "off" ? "text-ink-tertiary" : "text-foreground"
                      }`}
                    >
                      {effortLabelText(props.reasoningEffort)}
                    </Text>
                  </If>
                  <If when={narrowTier() === 0}>
                    <View class="flex-row items-center gap-0.5 shrink-0">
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
                  </If>
                </Button>
              </If>

              {/* Orthogonal Plan / Permission Mode Switch Popover (ZC-12) */}
              <If when={hasModeControls()}>
                <ModeSwitchPopover
                  planMode={Boolean(props.planMode)}
                  permissionMode={props.permissionMode ?? "ask"}
                  compact={narrowTier() >= 2}
                  open={modePickerOpen()}
                  onOpenChange={(next) => {
                    if (next) {
                      modelPickerOpen.set(false);
                      mentionPickerForced.set(false);
                      slashDismissed.set(true);
                    }
                    modePickerOpen.set(next);
                  }}
                  confirmAutoOpen={modeConfirmAutoOpen()}
                  onDismissConfirmAuto={() => modeConfirmAutoOpen.set(false)}
                  onChangePlanMode={(enabled) => props.onChangePlanMode?.(enabled)}
                  onChangePermissionMode={(mode) => props.onChangePermissionMode?.(mode)}
                  onCloseRestoreFocus={() => restoreComposerFocusAndSelection()}
                  testIDPrefix={props.testIDPrefix}
                />
              </If>

              {/* @mention Direction-Aware Native Popover (NO onPress on trigger — avoids double-toggle & backdrop cover) */}
              <If when={(props.mentionOptions?.length ?? 0) > 0}>
                <Popover
                  open={showMentionPicker()}
                  placement="top"
                  align="start"
                  offset={8}
                  closeOnEscape={true}
                  closeOnPressOutside={true}
                  popupStyle={resolveMotionStyle(MOTION.popover)}
                  popupStartingClass={mentionDirClasses().startingClass}
                  popupEndingClass={mentionDirClasses().endingClass}
                  popupClass="w-[460px] max-w-[780px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5"
                  onPosition={({ placement }) => mentionPlacement.set(placement)}
                  onCancel={() => {
                    mentionPickerForced.set(false);
                    mentionDismissed.set(true);
                    restoreComposerFocusAndSelection();
                  }}
                  onOpenChange={({ open }) => {
                    if (open) {
                      modelPickerOpen.set(false);
                      modePickerOpen.set(false);
                      slashDismissed.set(true);
                      mentionDismissed.set(false);
                      mentionActiveIdx.set(0);
                      mentionPickerForced.set(true);
                    } else {
                      mentionPickerForced.set(false);
                      mentionDismissed.set(true);
                      restoreComposerFocusAndSelection();
                    }
                  }}
                  trigger={
                    <Button
                      testID={`${props.testIDPrefix}-mention-trigger`}
                      accessibilityLabel={t("agent.mentionBotA11y")}
                      selected={showMentionPicker()}
                      tooltip={<ToneTooltip label={t("agent.mentionTooltip")} placement="top" />}
                      style={resolveMotionStyle(MOTION.press)}
                      class={`h-7 px-2.5 rounded-[12px] items-center justify-center active:scale-[0.98] shrink-0 focus-visible:outline-2 focus-visible:outline-ring ${
                        showMentionPicker() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                      }`}
                    >
                      <Text class="text-xs font-medium text-ink-secondary">@</Text>
                    </Button>
                  }
                >
                  <If when={showMentionPicker()}>
                    <View
                      testID={`${props.testIDPrefix}-mention-picker`}
                      class="w-full gap-0.5"
                    >
                      <View class="relative">
                        <Scroll class="max-h-[264px]" contentClass="gap-0.5">
                          {/* Bots Group */}
                          <If when={botMentionOptions().length > 0}>
                            <View class="gap-0.5">
                              <If when={showMentionGroupHeaders()}>
                                <View class="px-2.5 pt-1 pb-0.5">
                                  <Text
                                    testID={`${props.testIDPrefix}-mention-group-bot`}
                                    class="text-xs font-medium text-ink-tertiary"
                                  >
                                    {isZh() ? "AI 同事" : "Bots"}
                                  </Text>
                                </View>
                              </If>
                              <Each of={botMentionOptions()} key={(m) => `bot:${m.slug}:${m.testID}`}>
                                {(opt, idx) => (
                                  <Button
                                    testID={opt().testID}
                                    style={resolveMotionStyle(MOTION.hover)}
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
                                  class="text-xs font-medium text-ink-tertiary"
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
                                      style={resolveMotionStyle(MOTION.hover)}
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

                          {/* Local Files Group (Git-changed files prioritized) */}
                          <If when={localFileMentionOptions().length > 0}>
                            <View
                              class={
                                botMentionOptions().length > 0 || workspaceMentionOptions().length > 0
                                  ? "pt-1 mt-0.5 border-t border-border gap-0.5"
                                  : "gap-0.5"
                              }
                            >
                              <View class="px-2.5 pt-1 pb-0.5">
                                <Text
                                  testID={`${props.testIDPrefix}-mention-group-local`}
                                  class="text-xs font-medium text-ink-tertiary"
                                >
                                  {isZh() ? "本地文件" : "Local Files"}
                                </Text>
                              </View>
                              <Each
                                of={localFileMentionOptions()}
                                key={(m) => `local:${m.slug}:${m.testID}`}
                              >
                                {(opt, idx) => {
                                  const globalIdx = () =>
                                    botMentionOptions().length +
                                    workspaceMentionOptions().length +
                                    idx();
                                  return (
                                    <Button
                                      testID={opt().testID}
                                      style={resolveMotionStyle(MOTION.hover)}
                                      selected={mentionActiveIdx() === globalIdx()}
                                      onPress={() => handlePickMentionOption(opt())}
                                      class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${
                                        mentionActiveIdx() === globalIdx()
                                          ? "bg-tint-strong"
                                          : "bg-transparent hover:bg-tint-field"
                                      }`}
                                    >
                                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                                        <FileTypeIcon name={opt().label} size={14} />
                                        <Text class="text-sm font-medium text-foreground truncate">
                                          {opt().label}
                                        </Text>
                                        <If when={Boolean(opt().gitChanged)}>
                                          <View
                                            style={G2}
                                            class="px-1.5 py-0.5 rounded-[5px] bg-tint-field shrink-0"
                                          >
                                            <Text class="text-xs font-mono text-attention">M</Text>
                                          </View>
                                        </If>
                                      </View>
                                      <Text class="text-xs text-ink-tertiary shrink-0 truncate max-w-[200px]">
                                        {opt().path ?? opt().subtitle ?? opt().insertText ?? ""}
                                      </Text>
                                    </Button>
                                  );
                                }}
                              </Each>
                            </View>
                          </If>
                        </Scroll>

                        <If when={orderedMentionOptions().length > 6}>
                          <ToneScrollFade
                            showTop={false}
                            showBottom={true}
                            height={18}
                            surface="popover"
                            appearance={resolvedAppearance()}
                          />
                        </If>
                      </View>
                    </View>
                  </If>
                </Popover>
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
                  style={resolveMotionStyle(MOTION.press)}
                  onPress={() => props.onPickAttachment?.()}
                  class="w-7 h-7 rounded-full items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.96] shrink-0 focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <ToneIcon name="paperclip" size={14} class="tint-ink-secondary" />
                </Button>
              </If>

              {/* Quick Mentions (Bots — hidden on narrow tiers to prevent overflow) */}
              <If
                when={
                  narrowTier() === 0 &&
                  Boolean(props.quickMentions && props.quickMentions.length > 0)
                }
              >
                <View class="flex-row items-center gap-1 overflow-hidden">
                  <Each of={props.quickMentions ?? []} key={(q) => q.slug}>
                    {(qm) => (
                      <Button
                        testID={qm().testID}
                        style={resolveMotionStyle(MOTION.press)}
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
                  style={resolveMotionStyle(MOTION.press)}
                  onPress={() => props.onToggleVoice?.()}
                  class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.96] shrink-0 focus-visible:outline-2 focus-visible:outline-ring ${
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

            {/* Right Controls: Context Ring Popover + Steer/Queue + Fixed 28x28 Send ↔ Stop Morph */}
            <View class="flex-row flex-wrap items-center justify-end gap-1.5 shrink-0">
              {/* Circular Context Usage Ring Popover (ZC-16) */}
              <ContextUsagePopover
                usedTokens={props.contextUsedTokens ?? 0}
                contextWindow={props.contextWindow ?? 0}
                inputTokens={props.contextInputTokens}
                outputTokens={props.contextOutputTokens}
                cacheReadTokens={props.contextCacheReadTokens}
                cacheHitRatePct={props.contextCacheHitRatePct}
                compacting={props.compacting}
                compact={narrowTier() >= 2}
                onCompact={props.onCompact}
                onCloseRestoreFocus={() => restoreComposerFocusAndSelection()}
                testIDPrefix={props.testIDPrefix}
              />

              {/* Single-box Steer button while streaming (⌘+Enter) */}
              <If when={props.streaming && Boolean(props.onSteer) && hasText()}>
                <Button
                  testID={`${props.testIDPrefix}-steer-btn`}
                  accessibilityLabel={isZh() ? "插话调整" : "Steer"}
                  tooltip={
                    <ToneTooltip
                      label={isZh() ? "立即插话调整" : "Steer active run"}
                      shortcut="⌘⏎"
                      placement="top"
                    />
                  }
                  style={resolveMotionStyle(MOTION.press)}
                  onPress={() => void handleSteerSubmit()}
                  class="h-7 px-2.5 rounded-full bg-tint-strong hover:bg-tint-strong active:scale-[0.97] items-center justify-center shrink-0"
                >
                  <Text class="text-xs font-medium text-foreground">
                    {isZh() ? "插话" : "Steer"}
                  </Text>
                </Button>
              </If>

              {/* Queue follow-up button while streaming (Enter) */}
              <If when={props.streaming && Boolean(props.onEnqueue) && hasText()}>
                <Button
                  testID={`${props.testIDPrefix}-enqueue-btn`}
                  style={resolveMotionStyle(MOTION.press)}
                  onPress={() => void handleSubmitOrEnqueue()}
                  class="h-7 px-2.5 rounded-full bg-tint-field hover:bg-tint-strong active:scale-[0.97] items-center justify-center shrink-0"
                >
                  <Text class="text-xs font-medium text-foreground">
                    {t("agent.queue.enqueue")}
                  </Text>
                </Button>
              </If>

              {/* Fixed 28×28 Circular Send ↔ Stop Morph Slot (120ms, zero layout shift) */}
              <View class="w-7 h-7 shrink-0 items-center justify-center">
                <If
                  when={props.streaming}
                  else={
                    <Button
                      testID={`${props.testIDPrefix}-send-btn`}
                      accessibilityLabel={t("agent.send")}
                      disabled={!canSendNow()}
                      tooltip={
                        <ToneTooltip
                          label={
                            sendReadiness().reason === "uploading"
                              ? isZh()
                                ? "附件上传中…"
                                : "Uploading attachments…"
                              : sendReadiness().reason === "failed"
                                ? isZh()
                                  ? "存在失败附件"
                                  : "Failed attachment blocks send"
                                : t("agent.send")
                          }
                          shortcut="⏎"
                          placement="top"
                        />
                      }
                      style={morphBtnStyle()}
                      onPress={() => void handleSubmitOrEnqueue()}
                      class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
                        canSendNow() ? "bg-primary" : "bg-tint-field"
                      }`}
                    >
                      <ToneIcon
                        name="arrow-up"
                        size={14}
                        class={
                          canSendNow()
                            ? "tint-primary-foreground"
                            : "tint-ink-tertiary"
                        }
                      />
                    </Button>
                  }
                >
                  <Button
                    testID={props.stopBtnTestID ?? `${props.testIDPrefix}-cancel-btn`}
                    accessibilityLabel={t("agent.stop")}
                    tooltip={<ToneTooltip label={t("agent.stop")} shortcut="Esc" placement="top" />}
                    style={morphBtnStyle()}
                    onPress={() => props.onStop?.()}
                    class="w-7 h-7 rounded-full bg-primary items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <View class="w-2.5 h-2.5 rounded-[2px] bg-primary-foreground" />
                  </Button>
                </If>
              </View>
            </View>
          </View>
        </View>
      </View>

      {/* Direction-Aware Native Popover for `/` Slash Commands + Space Skills (rendered after anchor) */}
      <SlashCommandPopover
        open={showSlashPicker()}
        anchor={composerBoxRef()}
        commands={filteredSlashCommands()}
        activeIndex={slashActiveIdx()}
        query={activeSlashQuery() ?? ""}
        testIDPrefix={props.testIDPrefix}
        onDismiss={() => {
          slashDismissed.set(true);
          slashActiveIdx.set(0);
          restoreComposerFocusAndSelection();
        }}
        onSelect={(cmd) => void handleSelectSlashCommand(cmd, "")}
      />
    </View>
  );
}
