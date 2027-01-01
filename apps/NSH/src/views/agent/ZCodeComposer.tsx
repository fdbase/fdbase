/**
 * ZCodeComposer — Unified ZCode-grade single-box native composer (`rounded-[22px]`)
 * shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`).
 *
 * Capabilities (ZC-06, ZC-07, ZC-12, ZC-15, ZC-16, ZC-25 + C6/C9–C18 + ROADMAP §7):
 * - Single-box Steer / Queue switching while streaming + fixed 28×28 Send ↔ Stop morph
 * - Optional `dictationSlot` (C6), 500ms double-Esc emergency stop with armed hint,
 *   and per-key draft isolation (`composerDraftStore` + `sharedNshDraftStore` + controlled `draftValue`)
 * - Restrained streaming stage strip, drag-and-drop indicator, quote reply banner, rich attachment chips
 *   (`FileTypeIcon` + `tabular-nums` size + uploading/error/retry/remove) + ContextRefChips
 * - 30-entry `↑/↓` history recall or empty-input `↑` edit-last-message, failed-send snapshot rollback,
 *   reactive Chinese IME guards
 * - 5-layer `EscapeDismissStack` integration (`POPOVER` -> `INLINE_EDIT` -> `STREAM_ABORT`)
 *   with strict 0-leak `keymap.bind` cleanup
 * - Popovers for Model, Mode, Slash (`/` + `、` + Space Skills or custom `slashCommands`),
 *   grouped `@mention` (Bots + Workspace resources + `workspaceRefsProvider`), Context Usage,
 *   and narrow-screen overflow menu
 * - Rich paste routing (`files`/`uris`/`tooLarge`/HTML table plain-text/>=15 KiB chip) + native `onFileDrop`
 *   with both `onAttachmentsChange` and `onAddAttachmentPaths`/`onAddAttachmentFiles` callbacks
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
  Scroll,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { Button, Input } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../../lib/shortcuts";
import { pushToast, typographyPrefs } from "../../lib/store";
import type {
  ExecutionPermissionMode,
  GatewayModelItem,
  HarnessAgentInfo,
  ReasoningEffortLevel,
} from "../../lib/types";
import {
  FileTypeIcon,
  MOTION,
  resolveFileIconKind,
  resolveMotionStyle,
  ToneIcon,
  type ToneIconName,
  ToneTooltip,
} from "../../ui";
import { insertAtMention } from "../bots/botsData";
import { appendMentionToken } from "./agentState";
import {
  applyWorkspaceRefSelection,
  bindComposerNormalKeys,
  dispatchBuiltinSlashCommand,
  extractMentionTriggerAtCaret,
  extractSlashTrigger,
  filterAndSortWorkspaceRefs,
  filterSlashCommandsAndSkills,
  getBuiltinSlashCommands,
  groupWorkspaceRefs,
  type MentionTriggerMatch,
  normalizeLeadingSlashAlias,
  type SlashCommandItem,
  type WorkspaceRefItem,
} from "./chatWorkspaceRefs";
import {
  canSubmitComposerPayload,
  classifyFileDropEvent,
  classifyPasteEvent,
  type ComposerAttachment,
  createFileDragCounter,
  type FileDropEventLike,
  type LegacyAttachmentLike,
  MAX_ATTACHMENT_FILE_BYTES,
  mergeAttachments,
  normalizeComposerAttachment,
  partitionClassifiedAttachments,
} from "./composerAttachments";
import {
  bindComposerEscapeLayers,
  clearComposerDraft,
  type ComposerQuoteRef,
  getCachedComposerDraft,
  getCachedPromptHistory,
  isCaretOnFirstLine,
  isCaretOnLastLine,
  loadComposerDraft,
  loadPromptHistory,
  navigatePromptHistory,
  recordSentPrompt,
  saveComposerDraftNow,
  scheduleSaveComposerDraft,
} from "./composerDraftStore";
import {
  ComposerEffortButton,
  type ComposerQueueItem,
  ComposerQueuePanel,
  ComposerSubmitCluster,
  ComposerTopBanners,
  QueuePausedConfirmDialog,
} from "./ComposerQueuePanel";
import { type ContextUsageBreakdown, ContextUsagePopover } from "./ContextUsagePopover";
import { ModelSelectorPopover, ModelTriggerButton } from "./ModelSelectorPopover";
import { cycleSafePermissionMode, ModeSwitchPopover } from "./ModeSwitchPopover";
import { AGENT_MOTION, G2 } from "./motionPresets";
import {
  ComposerChipsStrip,
  ComposerOverflowMenu,
  ComposerQuickVoiceCluster,
  type ComposerSlashCommand,
  SlashCommandPopover,
  WorkspaceRefsPopover,
} from "./SlashCommandPopover";
import {
  createDoubleEscController,
  DOUBLE_ESC_WINDOW_MS,
  type QueuedMessageItem,
  sharedNshDraftStore,
} from "./zcodeChatModel";

export type { ComposerQuoteRef, ComposerSlashCommand };

export type ComposerAttachmentKind = "image" | "pdf" | "code" | "file" | "clipboard-text";

export interface ComposerAttachmentItem {
  id: string;
  name: string;
  sizeBytes?: number;
  kind?: ComposerAttachmentKind;
  uploading?: boolean;
  uploadError?: string | null;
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

export interface ComposerSendPayloadMeta {
  attachments: ComposerAttachment[];
  contextRefs: WorkspaceRefItem[];
  permissionMode?: ExecutionPermissionMode;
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
  onSelectEffort?: (level: ReasoningEffortLevel) => void;
  permissionMode?: ExecutionPermissionMode;
  onPermissionModeChange?: (mode: ExecutionPermissionMode) => void;
  contextUsedTokens?: number;
  contextWindow?: number;
  contextBreakdown?: ContextUsageBreakdown;
  cacheHitRatio?: number;
  contextCompacting?: boolean;
  onCompactContext?: () => void;
  onClearConversation?: () => void;
  onOpenProviderSettings?: () => void;
  onOpenRuntimeInspector?: () => void;
  usageHint?: string | null;
  queuedMessages?: ComposerQueueItem[];
  queuePaused?: boolean;
  onToggleQueuePaused?: () => void;
  onQueueReorder?: (from: number, to: number) => void;
  onQueueRemove?: (id: string) => void;
  onQueueEdit?: (id: string, text: string) => void;
  onQueuePromote?: (id: string) => void;
  onQueueClearAll?: () => void;
  quotedMessage?: ComposerQuoteRef | null;
  editingMessage?: { id: string; text: string } | null;
  onCancelEditMessage?: () => void;
  onSubmitEditMessage?: (id: string, text: string) => void | Promise<void>;
  attachments?: Array<ComposerAttachment | LegacyAttachmentLike | ComposerAttachmentItem>;
  onAttachmentsChange?: (next: ComposerAttachment[]) => void;
  onRemoveAttachment?: (id: string) => void;
  onRetryAttachment?: (id: string) => void;
  contextRefs?: WorkspaceRefItem[];
  onContextRefsChange?: (next: WorkspaceRefItem[]) => void;
  workspaceRefsProvider?: (query: string) => Promise<WorkspaceRefItem[]> | WorkspaceRefItem[];
  skills?: SlashCommandItem[];
  onSelectSkill?: (skill: SlashCommandItem) => void;
  repoRoot?: string | null;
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
  onAddAttachmentPaths?: (paths: string[]) => void | Promise<void>;
  onAddAttachmentFiles?: (
    files: { name?: string; size?: number; type?: string; textContent?: string; kind?: "image" | "pdf" | "code" | "file" | "clipboard-text"; uri?: string }[],
  ) => void;
  onEditLastUserMessage?: () => void;
  onRegisterTextAppender?: (appender: (snippet: string) => void) => () => void;
  onSelectModel: (model: GatewayModelItem) => void;
  onSelectEngine?: (engineId: string) => void;
  onCycleEffort: () => void;
  onClearQuote?: () => void;
  onRemoveQueued?: (id: string) => void;
  onSteerQueued?: (item: QueuedMessageItem) => void;
  onSend: (text: string, meta?: ComposerSendPayloadMeta) => void | Promise<void>;
  onEnqueue?: (text: string) => void;
  onSteer?: (text: string) => void | Promise<void>;
  onStop?: () => void;
  modelTriggerTestID?: string;
  modelPickerTestID?: string;
  stopBtnTestID?: string;
}

/* ── Exported Pure Helpers (shared & unit-tested) ─────────────────────── */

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
export function resolveAttachmentIconName(
  att: Pick<ComposerAttachmentItem, "id" | "name"> & { kind?: string },
): string {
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

function normalizeAnyAttachment(
  item: ComposerAttachment | LegacyAttachmentLike | ComposerAttachmentItem,
): ComposerAttachment & { rawKind?: string } {
  const rawKind = item.kind;
  const mappedKind: ComposerAttachment["kind"] =
    rawKind === "image" ||
    rawKind === "clipboard-text" ||
    rawKind === "directory" ||
    rawKind === "link"
      ? rawKind
      : "file";
  const isUploading = "uploading" in item && Boolean(item.uploading);
  const uploadErr = "uploadError" in item && typeof item.uploadError === "string" ? item.uploadError : undefined;
  const base = normalizeComposerAttachment({
    ...item,
    kind: mappedKind,
    status: "status" in item && item.status ? item.status : isUploading ? "uploading" : uploadErr ? "error" : "ready",
    errorMessage: "errorMessage" in item && item.errorMessage ? item.errorMessage : uploadErr,
  });
  return { ...base, rawKind };
}

const EFFORT_KEYS: Record<
  ReasoningEffortLevel,
  "agent.effort.off" | "agent.effort.low" | "agent.effort.medium" | "agent.effort.high" | "agent.effort.auto"
> = {
  off: "agent.effort.off",
  low: "agent.effort.low",
  medium: "agent.effort.medium",
  high: "agent.effort.high",
  auto: "agent.effort.auto",
};

export function ZCodeComposer(props: ZCodeComposerProps): JSX.Element {
  // Independent per-field signals per NSH v0.12; linkedSignal resets cleanly on `draftKey` change
  // while preserving per-key draft isolation via `composerDraftStore` / `sharedNshDraftStore`.
  const composerText = linkedSignal<string>(() => {
    const key = props.draftKey;
    if (props.draftValue !== undefined) {
      void key;
      return untracked(() => props.draftValue ?? "");
    }
    if (key) {
      return untracked(
        () => getCachedComposerDraft(key) || sharedNshDraftStore.get(key) || props.initialText || "",
      );
    }
    return untracked(() => props.initialText ?? "");
  });
  const composerFocused = signal(false);
  const composerComposing = signal(false);
  const composerWidth = signal(720);
  const dropZoneActive = signal(false);
  const modelPickerOpen = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });
  const modePickerOpen = linkedSignal<boolean>(() => {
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
  const slashPickerForced = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });
  const slashDismissed = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });
  const contextPopoverOpen = signal(false);
  const moreMenuOpen = signal(false);
  const mentionActiveIdx = linkedSignal<number>(() => {
    void props.draftKey;
    return 0;
  });
  const slashActiveIdx = linkedSignal<number>(() => {
    void props.draftKey;
    return 0;
  });
  const mentionDismissedAt = signal<number | null>(null);
  const slashDismissedText = signal<string | null>(null);
  const suppressTriggersFromHistory = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });
  const escArmedHint = linkedSignal<boolean>(() => {
    void props.draftKey;
    return false;
  });
  const streamSubmitMode = signal<"queue" | "steer">("queue");
  const pausedQueuePendingSend = signal<{ text: string; meta: ComposerSendPayloadMeta } | null>(null);
  const internalAttachments = signal<ComposerAttachment[]>([]);
  const internalContextRefs = signal<WorkspaceRefItem[]>([]);
  const remoteWorkspaceRefs = signal<WorkspaceRefItem[]>([]);
  const promptHistory = signal<string[]>(getCachedPromptHistory(props.testIDPrefix));

  let inputRef: InputRef | null = null;
  let lastSelection = { start: untracked(() => composerText()).length, end: untracked(() => composerText()).length };
  let historyCursor = -1;
  let stashedDraft = "";
  let stashedDraftBeforeEdit: string | null = null;
  let activeEditId: string | null = null;
  let pendingStripLargeText: string | null = null;
  let lastDraftKey = props.draftKey ?? "";
  let lastSubmitAt = 0;
  let remoteFetchSeq = 0;
  let remoteFetchTimer: ReturnType<typeof setTimeout> | null = null;
  let escHintTimer: ReturnType<typeof setTimeout> | null = null;
  const doubleEsc = createDoubleEscController(DOUBLE_ESC_WINDOW_MS);
  const dragCounter = createFileDragCounter();

  cleanup(() => {
    if (escHintTimer !== null) {
      clearTimeout(escHintTimer);
      escHintTimer = null;
    }
  });

  const isZh = () => resolvedLocale() === "zh-CN";
  const hasCustomSlashCommands = () => Boolean(props.slashCommands && props.slashCommands.length > 0);
  const usesWorkspaceRefsPopover = () => Boolean(props.workspaceRefsProvider);
  const supportsFileDropOrPaste = () =>
    Boolean(
      props.onAttachmentsChange ||
        props.attachments === undefined ||
        props.onAddAttachmentPaths ||
        props.onAddAttachmentFiles,
    );

  const restoreFocusAndSelection = () => {
    queueMicrotask(() => {
      try {
        inputRef?.focus();
        const len = composerText().length;
        const start = Math.max(0, Math.min(len, lastSelection.start));
        const end = Math.max(start, Math.min(len, lastSelection.end));
        inputRef?.setSelection(start, end);
      } catch {
        // Headless harnesses without native InputRef degrade safely.
      }
    });
  };

  const setTextAndNotify = (next: string, opts?: { resetDismissals?: boolean }) => {
    composerText.set(next);
    lastSelection = { start: next.length, end: next.length };
    if (opts?.resetDismissals !== false) {
      slashDismissed.set(false);
      slashDismissedText.set(null);
      slashActiveIdx.set(0);
      mentionDismissed.set(false);
      mentionDismissedAt.set(null);
      mentionActiveIdx.set(0);
    }
    props.onDraftChange?.(next, props.draftKey);
    if (props.draftKey && props.draftValue === undefined && activeEditId === null) {
      sharedNshDraftStore.set(props.draftKey, next);
      scheduleSaveComposerDraft(props.draftKey, next);
    }
  };

  void loadPromptHistory(props.testIDPrefix).then((items) => {
    if (items.length > 0) promptHistory.set(items);
  });

  // Persist previous storage-backed draft & hydrate async storage on `draftKey` change (0 sync signal writes)
  effect(() => {
    const key = props.draftKey ?? "";
    if (key === lastDraftKey) return;
    const prevKey = lastDraftKey;
    const prevText = sharedNshDraftStore.get(prevKey);
    if (prevKey && prevText !== undefined && props.draftValue === undefined) {
      void saveComposerDraftNow(prevKey, prevText);
    }
    lastDraftKey = key;
    historyCursor = -1;
    stashedDraft = "";
    const curLen = untracked(() => composerText()).length;
    lastSelection = { start: curLen, end: curLen };

    if (props.draftValue !== undefined || !key) return;
    const cached = getCachedComposerDraft(key);
    void loadComposerDraft(key).then((loaded) => {
      if (lastDraftKey === key && composerText() === cached && loaded !== cached) {
        composerText.set(loaded);
        lastSelection = { start: loaded.length, end: loaded.length };
      }
    });
  });

  effect(() => {
    const editing = props.editingMessage;
    if (editing && editing.id !== activeEditId) {
      const targetText = editing.text;
      if (activeEditId === null) stashedDraftBeforeEdit = composerText();
      activeEditId = editing.id;
      queueMicrotask(() => {
        if (activeEditId !== editing.id) return;
        composerText.set(targetText);
        restoreFocusAndSelection();
      });
    } else if (!editing && activeEditId !== null) {
      const restored = stashedDraftBeforeEdit;
      activeEditId = null;
      stashedDraftBeforeEdit = null;
      if (restored !== null) {
        queueMicrotask(() => composerText.set(restored));
      }
    }
  });

  if (props.onRegisterTextAppender) {
    const unregister = props.onRegisterTextAppender((snippet) => {
      const cur = composerText();
      const next = cur.trim() ? `${cur.trimEnd()} ${snippet}` : snippet;
      setTextAndNotify(next);
    });
    cleanup(() => unregister());
  }

  cleanup(() => {
    if (remoteFetchTimer !== null) clearTimeout(remoteFetchTimer);
    if (props.draftKey && props.draftValue === undefined && activeEditId === null) {
      void saveComposerDraftNow(props.draftKey, composerText());
    }
  });

  /* ── Attachments & Context Refs ─────────────────────────────────────── */

  const activeAttachments = computed<Array<ComposerAttachment & { rawKind?: string }>>(() =>
    props.attachments !== undefined
      ? props.attachments.map((item) => normalizeAnyAttachment(item))
      : internalAttachments(),
  );
  const updateAttachments = (next: ComposerAttachment[]) =>
    props.onAttachmentsChange ? props.onAttachmentsChange(next) : internalAttachments.set(next);

  const activeContextRefs = computed<WorkspaceRefItem[]>(() =>
    props.contextRefs !== undefined ? props.contextRefs : internalContextRefs(),
  );
  const updateContextRefs = (next: WorkspaceRefItem[]) =>
    props.onContextRefsChange ? props.onContextRefsChange(next) : internalContextRefs.set(next);

  /* ── Slash Commands (Custom `slashCommands` OR ZC-16 Built-in + Skills) */

  const activeCustomSlashQuery = computed<string | null>(() => {
    if (composerComposing() || !hasCustomSlashCommands()) return null;
    return extractComposerSlashQuery(composerText());
  });

  const filteredCustomSlashCommands = computed<ComposerSlashCommand[]>(() => {
    const q = activeCustomSlashQuery();
    if (q === null) return [];
    return filterComposerSlashCommands(props.slashCommands ?? [], q);
  });

  const activeBuiltinSlashTrigger = computed(() => {
    if (composerComposing() || hasCustomSlashCommands() || suppressTriggersFromHistory()) return null;
    const text = composerText();
    return slashDismissedText() === text ? null : extractSlashTrigger(text, lastSelection.end);
  });

  const showCustomSlashPicker = computed<boolean>(
    () =>
      hasCustomSlashCommands() &&
      !composerComposing() &&
      !slashDismissed() &&
      activeCustomSlashQuery() !== null &&
      filteredCustomSlashCommands().length > 0,
  );

  const showBuiltinSlashPicker = computed<boolean>(
    () =>
      !hasCustomSlashCommands() &&
      !composerComposing() &&
      (slashPickerForced() || activeBuiltinSlashTrigger() !== null),
  );

  const showAnySlashPicker = computed<boolean>(
    () => showCustomSlashPicker() || showBuiltinSlashPicker(),
  );

  const builtinSlashCatalog = computed(() =>
    filterSlashCommandsAndSkills(
      getBuiltinSlashCommands(),
      props.skills ?? [],
      activeBuiltinSlashTrigger()?.query ?? "",
    ),
  );

  const resolvedBuiltinSlashActiveIdx = computed<number>(() => {
    const catalog = builtinSlashCatalog();
    const userIdx = slashActiveIdx();
    if (userIdx >= 0 && userIdx < catalog.flat.length) return userIdx;
    return catalog.bestMatchIndex;
  });

  const handleSelectCustomSlashCommand = async (cmd: ComposerSlashCommand, args = "") => {
    setTextAndNotify("");
    slashDismissed.set(false);
    slashActiveIdx.set(0);
    mentionPickerForced.set(false);
    modelPickerOpen.set(false);
    await Promise.resolve(props.onExecuteSlashCommand?.(cmd, args));
  };

  const handlePickBuiltinSlashItem = (item: SlashCommandItem) => {
    slashPickerForced.set(false);
    slashDismissedText.set(null);
    setTextAndNotify("");
    if (props.draftKey && props.draftValue === undefined) void clearComposerDraft(props.draftKey);

    if (item.group === "skill") {
      if (props.onSelectSkill) props.onSelectSkill(item);
      else setTextAndNotify(`${item.command} `);
      restoreFocusAndSelection();
      return;
    }

    const shouldRestoreFocus = dispatchBuiltinSlashCommand(item.command, {
      onCompactContext: props.onCompactContext,
      onClearConversation: props.onClearConversation,
      onPermissionModeChange: props.onPermissionModeChange,
      onOpenRuntimeInspector: props.onOpenRuntimeInspector,
      onOpenModelPicker: () => modelPickerOpen.set(true),
    });
    if (shouldRestoreFocus) restoreFocusAndSelection();
  };

  /* ── `@mention` / Multi-Source Workspace References ─────────────────── */

  const hasMentionSources = computed<boolean>(
    () => (props.mentionOptions?.length ?? 0) > 0 || Boolean(props.workspaceRefsProvider),
  );

  // Mode A: Grouped `mentionOptions` (Bots + Workspace resources with `insertText`)
  const activeSimpleMentionQuery = computed<string | null>(() => {
    if (composerComposing() || usesWorkspaceRefsPopover()) return null;
    if (props.autoMentionTrigger === false) return null;
    return props.autoMentionTrigger ? extractComposerMentionQuery(composerText()) : null;
  });

  const filteredMentionOptions = computed<ComposerMentionOption[]>(() => {
    const all = props.mentionOptions ?? [];
    const q = activeSimpleMentionQuery();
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

  const showGroupedMentionPicker = computed<boolean>(
    () =>
      !usesWorkspaceRefsPopover() &&
      !showAnySlashPicker() &&
      orderedMentionOptions().length > 0 &&
      (mentionPickerForced() ||
        (!composerComposing() && !mentionDismissed() && activeSimpleMentionQuery() !== null)),
  );

  // Mode B: Multi-source `workspaceRefsProvider` (ZC-07 CJK no-space trigger + Git-dirty local files)
  const activeWorkspaceRefTrigger = computed<MentionTriggerMatch | null>(() => {
    if (!usesWorkspaceRefsPopover() || composerComposing() || props.autoMentionTrigger === false || suppressTriggersFromHistory()) {
      return null;
    }
    const trigger = extractMentionTriggerAtCaret(composerText(), lastSelection.end);
    return !trigger || mentionDismissedAt() === trigger.start ? null : trigger;
  });

  const showWorkspaceRefsPicker = computed<boolean>(
    () =>
      usesWorkspaceRefsPopover() &&
      !showAnySlashPicker() &&
      hasMentionSources() &&
      (mentionPickerForced() || activeWorkspaceRefTrigger() !== null),
  );

  effect(() => {
    if (!showWorkspaceRefsPicker() || !props.workspaceRefsProvider) return;
    const query = activeWorkspaceRefTrigger()?.query ?? "";
    const provider = props.workspaceRefsProvider;
    const reqId = (remoteFetchSeq += 1);
    const runFetch = () => {
      try {
        const res = provider(query);
        if (Array.isArray(res)) {
          queueMicrotask(() => {
            if (reqId === remoteFetchSeq) remoteWorkspaceRefs.set(res);
          });
        } else {
          void res
            .then((items) => reqId === remoteFetchSeq && remoteWorkspaceRefs.set(items ?? []))
            .catch(() => undefined);
        }
      } catch {
        // Ignore provider error gracefully.
      }
    };
    if (remoteFetchTimer !== null) clearTimeout(remoteFetchTimer);
    if (!query) runFetch();
    else remoteFetchTimer = setTimeout(runFetch, 150);
  });

  const groupedWorkspaceRefSections = computed(() => {
    const botItems: WorkspaceRefItem[] = (props.mentionOptions ?? []).map((opt) => ({
      id: `bot:${opt.slug}`,
      group: opt.group === "workspace" ? (opt.resourceKind ?? "file") : "bot",
      label: opt.label,
      subtitle: opt.subtitle ?? `@${opt.slug}`,
      uri: opt.insertText?.trim() || `bot:${opt.slug}`,
      slug: opt.group === "workspace" ? undefined : opt.slug,
      testID: opt.testID,
    }));
    const query = activeWorkspaceRefTrigger()?.query ?? "";
    return groupWorkspaceRefs(
      filterAndSortWorkspaceRefs([...remoteWorkspaceRefs(), ...botItems], query),
    );
  });

  const flatWorkspaceRefs = computed<WorkspaceRefItem[]>(() =>
    groupedWorkspaceRefSections().flatMap((s) => s.items),
  );

  const handlePickMentionOption = (opt: ComposerMentionOption) => {
    const next = insertMentionOption(composerText(), opt, Boolean(props.autoMentionTrigger));
    setTextAndNotify(next);
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
    mentionDismissed.set(false);
    if (props.draftValue === undefined) restoreFocusAndSelection();
  };

  const handlePickWorkspaceRef = (item: WorkspaceRefItem) => {
    const res = applyWorkspaceRefSelection({
      text: composerText(),
      trigger: activeWorkspaceRefTrigger(),
      item,
      existingRefs: activeContextRefs(),
      appendBotToken: appendMentionToken,
    });
    composerText.set(res.nextText);
    lastSelection = { start: res.nextCaret, end: res.nextCaret };
    props.onDraftChange?.(res.nextText, props.draftKey);
    if (res.nextRefs.length !== activeContextRefs().length) updateContextRefs(res.nextRefs);
    if (props.draftKey && props.draftValue === undefined && activeEditId === null) {
      scheduleSaveComposerDraft(props.draftKey, res.nextText);
    }
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
    mentionDismissedAt.set(null);
    restoreFocusAndSelection();
  };

  /* ── Submit / Enqueue / Steer ───────────────────────────────────────── */

  const executeSendPayload = async (
    raw: string,
    meta: ComposerSendPayloadMeta,
    isFromButton = false,
  ) => {
    const snapshotText = composerText();
    const snapshotAttachments = [...meta.attachments];
    const snapshotRefs = [...meta.contextRefs];

    if (props.editingMessage && props.onSubmitEditMessage) {
      try {
        await Promise.resolve(props.onSubmitEditMessage(props.editingMessage.id, raw));
        activeEditId = null;
        composerText.set(stashedDraftBeforeEdit ?? "");
        stashedDraftBeforeEdit = null;
      } catch {
        composerText.set(snapshotText);
      }
      return;
    }

    setTextAndNotify("");
    mentionPickerForced.set(false);
    slashPickerForced.set(false);
    modelPickerOpen.set(false);
    modePickerOpen.set(false);
    historyCursor = -1;
    stashedDraft = "";
    suppressTriggersFromHistory.set(false);
    if (props.onAttachmentsChange || props.attachments === undefined) {
      updateAttachments([]);
    }
    updateContextRefs([]);
    if (props.draftKey && props.draftValue === undefined) void clearComposerDraft(props.draftKey);

    try {
      await Promise.resolve(props.onSend(raw, meta));
      if (raw.trim()) promptHistory.set(await recordSentPrompt(raw, props.testIDPrefix));
    } catch {
      composerText.set(snapshotText);
      lastSelection = { start: snapshotText.length, end: snapshotText.length };
      if (props.onAttachmentsChange || props.attachments === undefined) {
        updateAttachments(snapshotAttachments);
      }
      updateContextRefs(snapshotRefs);
      if (props.draftKey && props.draftValue === undefined) {
        void saveComposerDraftNow(props.draftKey, snapshotText);
      }
      if (isFromButton) restoreFocusAndSelection();
    }
  };

  const handleSubmit = async (opts?: { forceMode?: "queue" | "steer"; fromButton?: boolean }) => {
    if (opts?.fromButton) {
      try {
        inputRef?.commitComposition();
      } catch {
        // Ignore in headless harnesses without native IME ref.
      }
    } else if (composerComposing()) {
      return;
    }

    if (showCustomSlashPicker() && !opts?.fromButton) {
      const list = filteredCustomSlashCommands();
      const idx = Math.min(slashActiveIdx(), Math.max(0, list.length - 1));
      const picked = list[idx];
      if (picked) {
        await handleSelectCustomSlashCommand(picked, "");
        return;
      }
    }

    if (showGroupedMentionPicker() && !opts?.fromButton) {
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

    if (props.slashCommands && props.slashCommands.length > 0 && props.onExecuteSlashCommand) {
      const matched = matchSlashSubmission(raw, props.slashCommands);
      if (matched) {
        await handleSelectCustomSlashCommand(matched.command, matched.args);
        return;
      }
    }

    const atts = activeAttachments();
    const refs = activeContextRefs();
    if (!canSubmitComposerPayload(raw, atts, refs.length)) return;

    if (activeBuiltinSlashTrigger() && builtinSlashCatalog().flat.length > 0 && !opts?.fromButton) {
      const picked =
        builtinSlashCatalog().flat[resolvedBuiltinSlashActiveIdx()] ?? builtinSlashCatalog().flat[0];
      if (picked) {
        handlePickBuiltinSlashItem(picked);
        return;
      }
    }

    if (props.streaming) {
      const chosenMode =
        opts?.forceMode ??
        (props.onEnqueue && props.onSteer ? streamSubmitMode() : props.onSteer ? "steer" : "queue");
      if (chosenMode === "steer" && props.onSteer) {
        const snapshot = composerText();
        setTextAndNotify("");
        if (props.draftKey && props.draftValue === undefined) void clearComposerDraft(props.draftKey);
        try {
          await Promise.resolve(props.onSteer(raw));
        } catch {
          composerText.set(snapshot);
          if (props.draftKey && props.draftValue === undefined) {
            void saveComposerDraftNow(props.draftKey, snapshot);
          }
        }
        return;
      }
      if (props.onEnqueue && raw) {
        setTextAndNotify("");
        mentionPickerForced.set(false);
        slashPickerForced.set(false);
        modelPickerOpen.set(false);
        if (props.draftKey && props.draftValue === undefined) void clearComposerDraft(props.draftKey);
        props.onEnqueue(raw);
      }
      return;
    }

    const meta: ComposerSendPayloadMeta = {
      attachments: atts,
      contextRefs: refs,
      permissionMode: props.permissionMode,
    };
    if (props.queuePaused && (props.queuedMessages?.length ?? 0) > 0) {
      pausedQueuePendingSend.set({ text: raw, meta });
      return;
    }
    await executeSendPayload(raw, meta, opts?.fromButton);
  };

  /* ── Rich Paste & File Drop ─────────────────────────────────────────── */

  const forwardClassifiedAttachments = (classified: ComposerAttachment[]) => {
    const { localPaths, fileItems } = partitionClassifiedAttachments(activeAttachments(), classified);
    if (localPaths.length > 0 && props.onAddAttachmentPaths) void props.onAddAttachmentPaths(localPaths);
    if (fileItems.length > 0 && props.onAddAttachmentFiles) props.onAddAttachmentFiles(fileItems);
  };

  const handlePaste = (ev: PasteEvent) => {
    const res = classifyPasteEvent(ev, activeAttachments().length);
    for (const w of res.warnings) pushToast({ title: w, severity: "warning" });
    if (res.convertedLargeText && res.strippedText) pendingStripLargeText = res.strippedText;
    if (res.preferredPlainTextForTable || res.attachments.length === 0) return;
    if (props.onAttachmentsChange || props.attachments === undefined) updateAttachments(mergeAttachments(activeAttachments(), res.attachments).next);
    else forwardClassifiedAttachments(res.attachments);
  };

  const handleFileDrop = (ev: FileDropEventLike) => {
    dropZoneActive.set(dragCounter.reset());
    const res = classifyFileDropEvent(ev, activeAttachments().length, { repoRoot: props.repoRoot });
    for (const w of res.warnings) pushToast({ title: w, severity: "warning" });
    if (res.attachments.length === 0) return;
    if (props.onAttachmentsChange || props.attachments === undefined) updateAttachments(mergeAttachments(activeAttachments(), res.attachments).next);
    else forwardClassifiedAttachments(res.attachments);
  };

  const handleTextChange = (rawValue: string) => {
    let nextValue = rawValue;
    if (pendingStripLargeText && nextValue.includes(pendingStripLargeText)) {
      nextValue = nextValue.replace(pendingStripLargeText, "");
      pendingStripLargeText = null;
    }
    nextValue = normalizeLeadingSlashAlias(nextValue, composerComposing());
    historyCursor = -1;
    stashedDraft = "";
    suppressTriggersFromHistory.set(false);
    composerFocused.set(true);
    slashDismissed.set(false);
    slashDismissedText.set(null);
    slashActiveIdx.set(hasCustomSlashCommands() ? 0 : -1);
    mentionDismissed.set(false);
    mentionDismissedAt.set(null);
    mentionActiveIdx.set(0);
    composerText.set(nextValue);
    lastSelection = { start: nextValue.length, end: nextValue.length };
    props.onDraftChange?.(nextValue, props.draftKey);
    if (props.draftKey && props.draftValue === undefined && activeEditId === null) {
      sharedNshDraftStore.set(props.draftKey, nextValue);
      scheduleSaveComposerDraft(props.draftKey, nextValue);
    }
  };

  /* ── 5-Layer EscapeDismissStack Registration (+ 500ms Double-Esc Stop) ─ */

  const unregEscapes = bindComposerEscapeLayers({
    register: registerEscapeLayer,
    priorities: ESCAPE_PRIORITY,
    closePopovers: () => {
      const closers: Array<[boolean, () => void]> = [
        [modelPickerOpen(), () => modelPickerOpen.set(false)],
        [modePickerOpen(), () => modePickerOpen.set(false)],
        [contextPopoverOpen(), () => contextPopoverOpen.set(false)],
        [moreMenuOpen(), () => moreMenuOpen.set(false)],
        [
          showAnySlashPicker(),
          () => {
            slashPickerForced.set(false);
            slashDismissed.set(true);
            slashDismissedText.set(composerText());
            slashActiveIdx.set(0);
          },
        ],
        [
          showGroupedMentionPicker() || showWorkspaceRefsPicker(),
          () => {
            mentionPickerForced.set(false);
            mentionDismissed.set(true);
            const tr = activeWorkspaceRefTrigger();
            if (tr) mentionDismissedAt.set(tr.start);
          },
        ],
      ];
      for (const [isOpen, closeFn] of closers) {
        if (!isOpen) continue;
        closeFn();
        if (props.draftValue === undefined) restoreFocusAndSelection();
        return true;
      }
      return false;
    },
    cancelInlineEdit: () => {
      if (props.editingMessage && props.onCancelEditMessage) {
        props.onCancelEditMessage();
        restoreFocusAndSelection();
        return true;
      }
      if (props.quotedMessage && props.onClearQuote) {
        props.onClearQuote();
        restoreFocusAndSelection();
        return true;
      }
      return false;
    },
    abortStream: () => {
      if (props.streaming && props.onStop) {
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
          return true;
        }
        if (action === "stop") {
          escArmedHint.set(false);
          props.onStop();
          return true;
        }
      }
      return false;
    },
  });
  cleanup(() => unregEscapes());

  /* ── Keyboard Navigation with Strict 0-Leak Cleanup ─────────────────── */

  effect(() => {
    const unbinds: Array<() => void> = [];
    const bindKey = (combo: string, fn: () => void) => {
      try {
        unbinds.push(keymap.bind(combo, fn, { when: "always" }));
      } catch {
        // Skip OS-reserved shortcuts safely (e.g. macOS Cmd+M minimize).
      }
    };

    if (showCustomSlashPicker()) {
      bindKey("down", () => {
        const len = filteredCustomSlashCommands().length;
        if (len > 0) slashActiveIdx.update((i) => (i + 1) % len);
      });
      bindKey("up", () => {
        const len = filteredCustomSlashCommands().length;
        if (len > 0) slashActiveIdx.update((i) => (i - 1 + len) % len);
      });
      bindKey("enter", () => {
        if (composerComposing()) return;
        const list = filteredCustomSlashCommands();
        const idx = Math.min(slashActiveIdx(), Math.max(0, list.length - 1));
        const cmd = list[idx];
        if (cmd) void handleSelectCustomSlashCommand(cmd, "");
      });
      bindKey("escape", () => { slashDismissed.set(true); slashActiveIdx.set(0); if (props.draftValue === undefined) restoreFocusAndSelection(); });
    } else if (showBuiltinSlashPicker()) {
      bindKey("down", () => {
        const len = builtinSlashCatalog().flat.length;
        if (len > 0) slashActiveIdx.set((resolvedBuiltinSlashActiveIdx() + 1) % len);
      });
      bindKey("up", () => {
        const len = builtinSlashCatalog().flat.length;
        if (len > 0) slashActiveIdx.set((resolvedBuiltinSlashActiveIdx() - 1 + len) % len);
      });
      bindKey("enter", () => {
        if (composerComposing()) return;
        const p = builtinSlashCatalog().flat[resolvedBuiltinSlashActiveIdx()];
        if (p) handlePickBuiltinSlashItem(p);
      });
      bindKey("escape", () => {
        slashPickerForced.set(false);
        slashDismissedText.set(composerText());
        restoreFocusAndSelection();
      });
    } else if (showGroupedMentionPicker()) {
      bindKey("down", () => {
        const len = orderedMentionOptions().length;
        if (len > 0) mentionActiveIdx.update((i) => (i + 1) % len);
      });
      bindKey("up", () => {
        const len = orderedMentionOptions().length;
        if (len > 0) mentionActiveIdx.update((i) => (i - 1 + len) % len);
      });
      bindKey("enter", () => {
        if (composerComposing()) return;
        const list = orderedMentionOptions();
        const idx = Math.min(mentionActiveIdx(), Math.max(0, list.length - 1));
        const opt = list[idx];
        if (opt) handlePickMentionOption(opt);
      });
      bindKey("escape", () => { mentionPickerForced.set(false); mentionDismissed.set(true); if (props.draftValue === undefined) restoreFocusAndSelection(); });
    } else if (showWorkspaceRefsPicker()) {
      bindKey("down", () => {
        const len = flatWorkspaceRefs().length;
        if (len > 0) mentionActiveIdx.update((i) => (i + 1) % len);
      });
      bindKey("up", () => {
        const len = flatWorkspaceRefs().length;
        if (len > 0) mentionActiveIdx.update((i) => (i - 1 + len) % len);
      });
      bindKey("enter", () => {
        if (composerComposing()) return;
        const p = flatWorkspaceRefs()[mentionActiveIdx()];
        if (p) handlePickWorkspaceRef(p);
      });
      bindKey("escape", () => {
        mentionPickerForced.set(false);
        const tr = activeWorkspaceRefTrigger();
        if (tr) mentionDismissedAt.set(tr.start);
        restoreFocusAndSelection();
      });
    } else if (modelPickerOpen()) {
      bindKey("escape", () => {
        modelPickerOpen.set(false);
        if (props.draftValue === undefined) restoreFocusAndSelection();
      });
    } else if (
      props.draftValue === undefined &&
      composerFocused() &&
      !modelPickerOpen() &&
      !modePickerOpen()
    ) {
      bindComposerNormalKeys({
        bind: bindKey,
        stepHistory: (dir) => {
          if (composerComposing()) return;
          const cur = composerText();
          if (
            dir === "up" && cur.length === 0 && historyCursor === -1 &&
            promptHistory().length === 0 && props.onEditLastUserMessage
          ) {
            props.onEditLastUserMessage();
            return;
          }
          if (dir === "up" && cur.length > 0 && !isCaretOnFirstLine(cur, lastSelection.start, lastSelection.end)) return;
          if (dir === "down" && (historyCursor === -1 || (cur.length > 0 && !isCaretOnLastLine(cur, lastSelection.start, lastSelection.end)))) return;
          const res = navigatePromptHistory(
            { history: promptHistory(), cursor: historyCursor, stashedDraft, currentText: cur },
            dir,
          );
          if (!res.changed) return;
          historyCursor = res.cursor;
          stashedDraft = res.stashedDraft;
          suppressTriggersFromHistory.set(res.cursor !== -1);
          composerText.set(res.nextText);
          lastSelection = { start: res.nextText.length, end: res.nextText.length };
          props.onDraftChange?.(res.nextText, props.draftKey);
        },
        onModEnter: () =>
          props.streaming && props.onSteer
            ? void handleSubmit({ forceMode: "steer" })
            : void handleSubmit(),
        onToggleModelPicker: () => modelPickerOpen.update((v) => !v),
        onCycleEffort: () => {
          if (props.supportedEffortLevels.length > 0) props.onCycleEffort();
        },
        onCycleMode: () =>
          props.permissionMode &&
          props.onPermissionModeChange?.(cycleSafePermissionMode(props.permissionMode)),
      });
    } else if (
      props.draftValue !== undefined &&
      Boolean(props.onEditLastUserMessage) &&
      composerFocused() &&
      !composerComposing() &&
      composerText().length === 0
    ) {
      bindKey("up", () => {
        if (composerComposing() || composerText().length > 0) return;
        props.onEditLastUserMessage?.();
      });
    }

    const blockingOverlay =
      showAnySlashPicker() ||
      showGroupedMentionPicker() ||
      showWorkspaceRefsPicker() ||
      modelPickerOpen() ||
      modePickerOpen() ||
      Boolean(props.hasOpenOverlay);
    if (blockingOverlay || !props.streaming) {
      doubleEsc.reset();
      if (untracked(escArmedHint)) escArmedHint.set(false);
    }

    return () => {
      for (const unbind of unbinds) unbind();
    };
  });

  const canSubmit = computed<boolean>(() =>
    canSubmitComposerPayload(composerText(), activeAttachments(), activeContextRefs().length),
  );
  const effectivePlaceholder = computed(() => {
    if (props.streaming) {
      return props.onSteerQueued || props.onSteer
        ? "输入消息排队或插队…"
        : "输入消息加入队列…";
    }
    if (props.quotedMessage) {
      return `回复 ${props.quotedMessage.senderLabel}…`;
    }
    return props.placeholder;
  });
  const isNarrow620 = () => composerWidth() < 620;
  const isCompact520 = () => composerWidth() < 520;
  const isTight440 = () => composerWidth() < 440;

  return (
    <View
      class="w-full shrink-0 relative"
      onFileDragEnter={() => {
        if (supportsFileDropOrPaste()) dropZoneActive.set(dragCounter.enter());
      }}
      onFileDragLeave={() => dropZoneActive.set(dragCounter.leave())}
      onFileDrop={(ev) => handleFileDrop(ev)}
    >
      {/* Floating Custom `/` Slash Command Popover (when `slashCommands` is supplied) */}
      <If when={showCustomSlashPicker()}>
        <View class="items-center px-5 pb-1.5">
          <SlashCommandPopover
            commands={filteredCustomSlashCommands()}
            activeIndex={slashActiveIdx()}
            query={activeCustomSlashQuery() ?? ""}
            testIDPrefix={props.testIDPrefix}
            onSelect={(cmd) => void handleSelectCustomSlashCommand(cmd, "")}
          />
        </View>
      </If>

      {/* Floating Grouped `@mention` Picker (Bots + Workspace Resources) */}
      <If when={showGroupedMentionPicker()}>
        <View class="items-center px-5 pb-1.5">
          <View
            testID={`${props.testIDPrefix}-mention-picker`}
            style={AGENT_MOTION.popover}
            class="w-full max-w-[780px] max-h-[240px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
          >
            <Scroll class="max-h-[260px]" contentClass="gap-0.5">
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
          style={resolveMotionStyle(MOTION.hover)}
          onLayout={({ bounds }) => {
            const w = bounds.size.width;
            if (w > 0 && Math.abs(w - composerWidth()) > 4) composerWidth.set(w);
          }}
          class={`w-full max-w-[780px] rounded-[22px] bg-composer border shadow-tone-s p-2.5 gap-2 relative ${
            dropZoneActive()
              ? "border-cobalt"
              : composerFocused()
                ? "border-ring"
                : "border-border hover:border-outline"
          }`}
        >
          {/* Optional Dictation Slot reserved for C6 */}
          {props.dictationSlot ?? null}

          {/* Optional Restrained Streaming Stage Strip */}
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

          <ComposerTopBanners
            testIDPrefix={props.testIDPrefix}
            dropZoneActive={dropZoneActive()}
            editingMessage={props.editingMessage}
            quotedMessage={props.quotedMessage}
            onCancelEdit={props.onCancelEditMessage}
            onClearQuote={props.onClearQuote}
          />

          {/* Context Reference Chips (ZC-07) */}
          <ComposerChipsStrip
            testIDPrefix={props.testIDPrefix}
            contextRefs={activeContextRefs()}
            attachments={[]}
            onRemoveRef={(uri) => updateContextRefs(activeContextRefs().filter((r) => r.uri !== uri))}
            onRemoveAttachment={() => undefined}
          />

          {/* Attachments Strip (`FileTypeIcon` + `tabular-nums` size + uploading/error/retry/remove) */}
          <If when={activeAttachments().length > 0}>
            <View
              testID={`${props.testIDPrefix}-attachments-strip`}
              class="flex-row flex-wrap items-center gap-1.5"
            >
              <Each of={activeAttachments()} key={(a) => a.id}>
                {(att) => {
                  const sizeText = () => formatAttachmentSize(att().sizeBytes);
                  const isErr = () => att().status === "error";
                  const isUploading = () => att().status === "uploading";
                  return (
                    <View
                      testID={`${props.testIDPrefix}-attachment-${att().id}`}
                      style={G2}
                      class={`px-2.5 py-1 rounded-[10px] flex-row items-center gap-1.5 ${
                        isErr() ? "bg-tint-strong" : "bg-tint-field"
                      }`}
                    >
                      <If
                        when={!isErr()}
                        else={<ToneIcon name="alert-circle" size={13} class="tint-destructive shrink-0" />}
                      >
                        <FileTypeIcon
                          name={resolveAttachmentIconName({
                            id: att().id,
                            name: att().name,
                            kind: att().rawKind ?? att().kind,
                          })}
                          size={14}
                        />
                      </If>
                      <Text class="text-xs text-foreground truncate max-w-[160px]">
                        {att().name}
                      </Text>
                      <If when={Boolean(sizeText())}>
                        <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
                          {sizeText()}
                        </Text>
                      </If>
                      <If when={isUploading()}>
                        <Text class="text-xs text-ink-secondary shrink-0">
                          {isZh() ? "上传中…" : "Uploading…"}
                        </Text>
                      </If>
                      <If when={isErr() && Boolean(props.onRetryAttachment)}>
                        <Button
                          testID={`${props.testIDPrefix}-att-retry-${att().id}`}
                          accessibilityLabel={t("common.retry")}
                          style={resolveMotionStyle(MOTION.press)}
                          onPress={() => props.onRetryAttachment?.(att().id)}
                          class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong shrink-0"
                        >
                          <ToneIcon name="refresh-cw" size={10} class="tint-cobalt" />
                        </Button>
                      </If>
                      <Button
                        testID={`${props.testIDPrefix}-attachment-remove-${att().id}`}
                        accessibilityLabel={t("common.remove")}
                        style={resolveMotionStyle(MOTION.press)}
                        onPress={() =>
                          props.onRemoveAttachment
                            ? props.onRemoveAttachment(att().id)
                            : updateAttachments(activeAttachments().filter((a) => a.id !== att().id))
                        }
                        class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong shrink-0"
                      >
                        <ToneIcon name="x" size={10} class="tint-ink-secondary" />
                      </Button>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <ComposerQueuePanel
            testIDPrefix={props.testIDPrefix}
            items={props.queuedMessages ?? []}
            paused={props.queuePaused}
            onReorder={props.onQueueReorder}
            onPromote={
              props.onQueuePromote ??
              (props.streaming && props.onSteerQueued
                ? (id) => {
                    const hit = props.queuedMessages?.find((q) => q.id === id);
                    if (hit) {
                      props.onSteerQueued?.({
                        id: hit.id,
                        text: hit.text,
                        createdAt: hit.createdAt ?? Date.now(),
                      });
                    }
                  }
                : undefined)
            }
            onEdit={props.onQueueEdit}
            onRemove={props.onQueueRemove ?? props.onRemoveQueued}
            onTogglePaused={props.onToggleQueuePaused}
            onClearAll={props.onQueueClearAll}
          />
          <Input
            ref={(el) => { inputRef = el; }}
            value={composerText()}
            placeholder={effectivePlaceholder()}
            multiline={true}
            autoCorrect={false}
            spellCheck={false}
            submitBehavior="submit"
            pasteBehavior="insert"
            pasteMaxSize={MAX_ATTACHMENT_FILE_BYTES}
            accessibilityLabel={props.accessibilityLabel}
            testID={`${props.testIDPrefix}-composer-input`}
            style={{ fontWeight: typographyPrefs().uiFontWeight }}
            class="w-full min-h-[40px] max-h-[160px] px-1.5 pt-0.5 text-base text-foreground placeholder:text-ink-tertiary bg-transparent"
            onFocus={() => composerFocused.set(true)}
            onBlur={() => composerFocused.set(false)}
            onSelectionChange={({ start, end }) => { lastSelection = { start, end }; }}
            onCompositionChange={({ composing }) => {
              composerComposing.set(composing);
              composerFocused.set(true);
            }}
            onPaste={(ev) => handlePaste(ev)}
            onChange={({ value }) => handleTextChange(value)}
            onSubmit={() => { if (!composerComposing()) void handleSubmit(); }}
          />

          <View class="flex-row items-center justify-between gap-1.5">
            <View class="flex-row items-center gap-1 flex-1 min-w-0">
              <ModelSelectorPopover
                open={modelPickerOpen()}
                onOpenChange={(open) => {
                  modelPickerOpen.set(open);
                  if (!open && props.draftValue === undefined) restoreFocusAndSelection();
                }}
                models={props.models}
                selectedModelId={props.selectedModelId}
                recentModelIds={props.recentModelIds}
                harnesses={props.harnesses}
                selectedEngineId={props.selectedEngineId}
                showSpaceDefault={props.showSpaceDefault}
                supportedEffortLevels={props.supportedEffortLevels}
                reasoningEffort={props.reasoningEffort}
                onSelectEffort={(level) =>
                  props.onSelectEffort
                    ? props.onSelectEffort(level)
                    : level !== props.reasoningEffort && props.onCycleEffort()
                }
                onSelectModel={(model) => props.onSelectModel(model)}
                onSelectEngine={(engineId) => props.onSelectEngine?.(engineId)}
                onOpenProviderSettings={props.onOpenProviderSettings}
                usageHint={props.usageHint}
                testID={props.modelPickerTestID ?? `${props.testIDPrefix}-model-picker`}
                testIDPrefix={props.testIDPrefix}
                onClose={() => {
                  modelPickerOpen.set(false);
                  if (props.draftValue === undefined) restoreFocusAndSelection();
                }}
                trigger={
                  <ModelTriggerButton
                    testID={props.modelTriggerTestID ?? `${props.testIDPrefix}-model-trigger`}
                    labelTestID={`${props.testIDPrefix}-model-label`}
                    engineId={props.selectedEngineId}
                    label={props.selectedModelLabel}
                    tight={isTight440()}
                  />
                }
              />

              <If when={!isCompact520()}>
                <If when={Boolean(props.permissionMode && props.onPermissionModeChange)}>
                  <ModeSwitchPopover
                    mode={props.permissionMode ?? "guarded"}
                    onChange={(nextMode) => props.onPermissionModeChange?.(nextMode)}
                    open={modePickerOpen()}
                    onOpenChange={(open) => {
                      modePickerOpen.set(open);
                      if (!open) restoreFocusAndSelection();
                    }}
                    compact={isNarrow620()}
                    testIDPrefix={props.testIDPrefix}
                  />
                </If>
                <ComposerEffortButton
                  testIDPrefix={props.testIDPrefix}
                  supportedEffortLevels={props.supportedEffortLevels}
                  reasoningEffort={props.reasoningEffort}
                  label={t(EFFORT_KEYS[props.reasoningEffort])}
                  onCycle={() => props.onCycleEffort()}
                />
                <If when={hasMentionSources()}>
                  <If
                    when={usesWorkspaceRefsPopover()}
                    else={
                      <Button
                        testID={`${props.testIDPrefix}-mention-trigger`}
                        accessibilityLabel={t("agent.mentionBotA11y")}
                        selected={showGroupedMentionPicker()}
                        tooltip={<ToneTooltip label={t("agent.mentionTooltip")} placement="top" />}
                        style={resolveMotionStyle(MOTION.press)}
                        onPress={() => {
                          modelPickerOpen.set(false);
                          slashDismissed.set(true);
                          mentionDismissed.set(false);
                          mentionActiveIdx.set(0);
                          mentionPickerForced.update((v) => !v);
                        }}
                        class={`h-7 px-2 rounded-md items-center justify-center active:scale-[0.98] shrink-0 ${
                          showGroupedMentionPicker()
                            ? "bg-tint-strong"
                            : "bg-transparent hover:bg-tint-field"
                        }`}
                      >
                        <Text class="text-xs font-medium text-ink-secondary">@</Text>
                      </Button>
                    }
                  >
                    <WorkspaceRefsPopover
                      open={showWorkspaceRefsPicker()}
                      onOpenChange={(open) => {
                        mentionPickerForced.set(open);
                        if (!open) {
                          const tr = activeWorkspaceRefTrigger();
                          if (tr) mentionDismissedAt.set(tr.start);
                          restoreFocusAndSelection();
                        } else mentionActiveIdx.set(0);
                      }}
                      sections={groupedWorkspaceRefSections()}
                      activeItemId={flatWorkspaceRefs()[mentionActiveIdx()]?.id ?? null}
                      onSelect={(item) => handlePickWorkspaceRef(item)}
                      testIDPrefix={props.testIDPrefix}
                    />
                  </If>
                </If>

                <If when={!hasCustomSlashCommands()}>
                  <SlashCommandPopover
                    open={showBuiltinSlashPicker()}
                    onOpenChange={(open) => {
                      slashPickerForced.set(open);
                      if (!open) {
                        slashDismissedText.set(composerText());
                        restoreFocusAndSelection();
                      }
                    }}
                    commands={builtinSlashCatalog().commands}
                    skills={builtinSlashCatalog().skills}
                    activeIndex={resolvedBuiltinSlashActiveIdx()}
                    onSelect={(item) => handlePickBuiltinSlashItem(item)}
                    testIDPrefix={props.testIDPrefix}
                  />
                </If>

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
                    class="w-7 h-7 rounded-full items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.96] shrink-0"
                  >
                    <ToneIcon name="paperclip" size={14} class="tint-ink-secondary" />
                  </Button>
                </If>

                <ComposerQuickVoiceCluster
                  testIDPrefix={props.testIDPrefix}
                  hideQuickMentions={isNarrow620()}
                  quickMentions={props.quickMentions}
                  onPickQuickMention={(slug) => {
                    const next = appendMentionToken(composerText(), slug);
                    setTextAndNotify(next);
                    if (props.draftValue === undefined) restoreFocusAndSelection();
                  }}
                  voiceDictationActive={props.voiceDictationActive}
                  onToggleVoice={props.onToggleVoice}
                />
              </If>

              <If when={isCompact520()}>
                <ComposerOverflowMenu
                  testIDPrefix={props.testIDPrefix}
                  open={moreMenuOpen()}
                  onOpenChange={(open) => {
                    moreMenuOpen.set(open);
                    if (!open) restoreFocusAndSelection();
                  }}
                  supportedEffortLevels={props.supportedEffortLevels}
                  effortLabel={t(EFFORT_KEYS[props.reasoningEffort])}
                  onCycleEffort={props.onCycleEffort}
                  permissionMode={props.permissionMode}
                  onPermissionModeChange={props.onPermissionModeChange}
                  onToggleVoice={props.onToggleVoice}
                  onOpenRuntimeInspector={props.onOpenRuntimeInspector}
                />
              </If>
            </View>

            <View class="flex-row items-center gap-1.5 shrink-0">
              <If when={escArmedHint()}>
                <View
                  testID={`${props.testIDPrefix}-esc-hint`}
                  class="px-2 py-0.5 rounded-full bg-tint-field"
                >
                  <Text class="text-xs font-medium text-ink-secondary">
                    再按一次 Esc 停止
                  </Text>
                </View>
              </If>

              <ContextUsagePopover
                usedTokens={props.contextUsedTokens ?? 0}
                contextWindow={props.contextWindow ?? 0}
                breakdown={props.contextBreakdown}
                cacheHitRatio={props.cacheHitRatio}
                compacting={props.contextCompacting}
                onCompactContext={props.onCompactContext}
                onOpenRuntimeInspector={props.onOpenRuntimeInspector}
                open={contextPopoverOpen()}
                onOpenChange={(open) => {
                  contextPopoverOpen.set(open);
                  if (!open) restoreFocusAndSelection();
                }}
                compact={isTight440()}
                testIDPrefix={props.testIDPrefix}
              />
              <ComposerSubmitCluster
                testIDPrefix={props.testIDPrefix}
                stopBtnTestID={props.stopBtnTestID}
                streaming={props.streaming}
                canSubmit={canSubmit()}
                streamSubmitMode={streamSubmitMode()}
                hasSteer={Boolean(props.onSteer)}
                hasEnqueue={Boolean(props.onEnqueue)}
                onSteerPress={() => {
                  streamSubmitMode.set("steer");
                  void handleSubmit({ forceMode: "steer", fromButton: true });
                }}
                onEnqueuePress={() => {
                  streamSubmitMode.set("queue");
                  void handleSubmit({ forceMode: "queue", fromButton: true });
                }}
                onSendPress={() => void handleSubmit({ fromButton: true })}
                onStopPress={props.onStop}
              />
            </View>
          </View>
        </View>
      </View>

      <QueuePausedConfirmDialog
        open={Boolean(pausedQueuePendingSend())}
        queueCount={props.queuedMessages?.length ?? 0}
        testIDPrefix={props.testIDPrefix}
        onClose={() => pausedQueuePendingSend.set(null)}
        onClearAndSend={() => {
          const pending = pausedQueuePendingSend();
          pausedQueuePendingSend.set(null);
          if (props.onQueueClearAll) props.onQueueClearAll();
          else {
            const rm = props.onQueueRemove ?? props.onRemoveQueued;
            for (const q of [...(props.queuedMessages ?? [])]) rm?.(q.id);
          }
          if (pending) void executeSendPayload(pending.text, pending.meta, true);
        }}
        onKeepAndSend={() => {
          const pending = pausedQueuePendingSend();
          pausedQueuePendingSend.set(null);
          if (pending) void executeSendPayload(pending.text, pending.meta, true);
        }}
      />
    </View>
  );
}
