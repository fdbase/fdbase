/**
 * ZCodeComposer — Unified ZCode-grade single-box native composer (`rounded-[22px]`)
 * shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`).
 *
 * Modularized with `composerHelpers.ts`, `ComposerMentionAndAttachments.tsx`,
 * `ComposerOverflowAndVoice.tsx`, `ComposerQueuePanel.tsx`, and `SlashCommandPopover.tsx`.
 * All Escape dismissal routes strictly through the 5-layer `EscapeDismissStack`
 * (`POPOVER` -> `INLINE_EDIT` -> `STREAM_ABORT`) with zero raw `keymap.bind("escape")`.
 */
import {
  cleanup, computed, effect, type InputRef, type JSX, keymap, linkedSignal,
  type PasteEvent, signal, Text, untracked, View,
} from "nsh";
import { Button, Input } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../../lib/shortcuts";
import { pushToast, typographyPrefs } from "../../lib/store";
import type {
  ExecutionPermissionMode, GatewayModelItem, HarnessAgentInfo, ReasoningEffortLevel,
} from "../../lib/types";
import { MOTION, resolveMotionStyle, ToneIcon, ToneTooltip } from "../../ui";
import { appendMentionToken } from "./agentState";
import {
  applyWorkspaceRefSelection, bindComposerNormalKeys, dispatchBuiltinSlashCommand,
  extractMentionTriggerAtCaret, extractSlashTrigger, filterAndSortWorkspaceRefs,
  filterSlashCommandsAndSkills, getBuiltinSlashCommands, groupWorkspaceRefs,
  type MentionTriggerMatch, normalizeLeadingSlashAlias, type SlashCommandItem,
  type WorkspaceRefItem,
} from "./chatWorkspaceRefs";
import {
  canSubmitComposerPayload, classifyFileDropEvent, classifyPasteEvent,
  type ComposerAttachment, createFileDragCounter, type FileDropEventLike,
  type LegacyAttachmentLike, MAX_ATTACHMENT_FILE_BYTES, mergeAttachments,
  partitionClassifiedAttachments,
} from "./composerAttachments";
import {
  bindComposerEscapeLayers, clearComposerDraft, type ComposerQuoteRef,
  getCachedComposerDraft, getCachedPromptHistory, isCaretOnFirstLine, isCaretOnLastLine,
  loadComposerDraft, loadPromptHistory, navigatePromptHistory, recordSentPrompt,
  saveComposerDraftNow, scheduleSaveComposerDraft,
} from "./composerDraftStore";
import {
  type ComposerAttachmentItem, type ComposerAttachmentKind, type ComposerMentionGroup,
  type ComposerMentionOption, type ComposerMentionResourceKind, type ComposerSendPayloadMeta,
  EFFORT_KEYS, extractComposerMentionQuery, extractComposerSlashQuery,
  filterComposerSlashCommands, formatAttachmentSize, insertMentionOption,
  matchSlashSubmission, normalizeAnyAttachment, resolveAttachmentIconName,
} from "./composerHelpers";
import {
  ComposerAttachmentChipsStrip,
  ComposerGroupedMentionPopover,
} from "./ComposerMentionAndAttachments";
import {
  ComposerOverflowMenu,
  ComposerQuickVoiceCluster,
} from "./ComposerOverflowAndVoice";
import {
  type ComposerQueueItem,
  ComposerQueuePanel,
  ComposerSubmitCluster,
  ComposerTopBanners,
  QueuePausedConfirmDialog,
} from "./ComposerQueuePanel";
import { type ContextUsageBreakdown, ContextUsagePopover } from "./ContextUsagePopover";
import { formatCompactPermissionLabel } from "./ExecutorModeStrip";
import { ModelSelectorPopover, ModelTriggerButton } from "./ModelSelectorPopover";
import { cycleSafePermissionMode } from "./ModeSwitchPopover";
import {
  ComposerStreamingHint,
  SelectionReferenceChipStrip,
  type SelectionReferenceItem,
} from "./SelectionReferenceChip";
import {
  ComposerChipsStrip,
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

export type {
  ComposerAttachmentItem, ComposerAttachmentKind, ComposerMentionGroup,
  ComposerMentionOption, ComposerMentionResourceKind, ComposerQuoteRef,
  ComposerSendPayloadMeta, ComposerSlashCommand, SelectionReferenceItem,
};
export {
  extractComposerMentionQuery, extractComposerSlashQuery, filterComposerSlashCommands,
  formatAttachmentSize, insertMentionOption, matchSlashSubmission, resolveAttachmentIconName,
};

export interface ZCodeComposerProps {
  testIDPrefix: string; placeholder: string; accessibilityLabel: string;
  initialText?: string; draftKey?: string; draftValue?: string;
  onDraftChange?: (text: string, draftKey?: string) => void;
  streaming: boolean; hasOpenOverlay?: boolean; streamingStageLabel?: string | null;
  models: GatewayModelItem[]; selectedModelId: string | null; recentModelIds?: string[];
  selectedModelLabel: string; selectedEngineId?: string; harnesses?: HarnessAgentInfo[];
  showSpaceDefault?: boolean; supportedEffortLevels: ReasoningEffortLevel[];
  reasoningEffort: ReasoningEffortLevel; onSelectEffort?: (level: ReasoningEffortLevel) => void;
  permissionMode?: ExecutionPermissionMode; onPermissionModeChange?: (mode: ExecutionPermissionMode) => void;
  contextUsedTokens?: number; contextWindow?: number; contextBreakdown?: ContextUsageBreakdown;
  cacheHitRatio?: number; contextCompacting?: boolean;
  onCompactContext?: () => void; onClearConversation?: () => void;
  onOpenProviderSettings?: () => void; onOpenRuntimeInspector?: () => void;
  usageHint?: string | null; queuedMessages?: ComposerQueueItem[]; queuePaused?: boolean;
  onToggleQueuePaused?: () => void; onQueueReorder?: (from: number, to: number) => void;
  onQueueRemove?: (id: string) => void; onQueueEdit?: (id: string, text: string) => void;
  onQueuePromote?: (id: string) => void; onQueueClearAll?: () => void;
  quotedMessage?: ComposerQuoteRef | null;
  selectionReferences?: readonly SelectionReferenceItem[];
  onRemoveSelectionReference?: (id: string) => void; onClearSelectionReferences?: () => void;
  onRestoreSelectionReferences?: (refs: SelectionReferenceItem[]) => void;
  editingMessage?: { id: string; text: string } | null;
  onCancelEditMessage?: () => void; onSubmitEditMessage?: (id: string, text: string) => void | Promise<void>;
  attachments?: Array<ComposerAttachment | LegacyAttachmentLike | ComposerAttachmentItem>;
  onAttachmentsChange?: (next: ComposerAttachment[]) => void;
  onRemoveAttachment?: (id: string) => void; onRetryAttachment?: (id: string) => void;
  contextRefs?: WorkspaceRefItem[]; onContextRefsChange?: (next: WorkspaceRefItem[]) => void;
  workspaceRefsProvider?: (query: string) => Promise<WorkspaceRefItem[]> | WorkspaceRefItem[];
  skills?: SlashCommandItem[]; onSelectSkill?: (skill: SlashCommandItem) => void;
  repoRoot?: string | null; mentionOptions?: ComposerMentionOption[];
  quickMentions?: { slug: string; label: string; testID: string }[];
  autoMentionTrigger?: boolean; slashCommands?: readonly ComposerSlashCommand[];
  onExecuteSlashCommand?: (command: ComposerSlashCommand, args: string) => void | Promise<void>;
  voiceDictationActive?: boolean; dictationSlot?: JSX.Element | null;
  onToggleVoice?: () => void; onPickAttachment?: () => void;
  onAddAttachmentPaths?: (paths: string[]) => void | Promise<void>;
  onAddAttachmentFiles?: (files: { name?: string; size?: number; type?: string; textContent?: string; kind?: "image" | "pdf" | "code" | "file" | "clipboard-text"; uri?: string }[]) => void;
  onEditLastUserMessage?: () => void;
  onRecallAfterStop?: () => string | null;
  prefillRequest?: { seq: number; text: string } | null;
  onRegisterTextAppender?: (appender: (snippet: string) => void) => () => void;
  onSelectModel: (model: GatewayModelItem) => void; onSelectEngine?: (engineId: string) => void;
  onCycleEffort: () => void; onClearQuote?: () => void;
  onRemoveQueued?: (id: string) => void; onSteerQueued?: (item: QueuedMessageItem) => void;
  onSend: (text: string, meta?: ComposerSendPayloadMeta) => void | Promise<void>;
  onEnqueue?: (text: string) => void; onSteer?: (text: string) => void | Promise<void>;
  onStop?: () => void;
  modelTriggerTestID?: string; modelPickerTestID?: string; stopBtnTestID?: string;
}

export function ZCodeComposer(props: ZCodeComposerProps): JSX.Element {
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
  let lastSelection = {
    start: untracked(() => composerText()).length,
    end: untracked(() => composerText()).length,
  };
  let historyCursor = -1;
  let stashedDraft = "";
  let stashedDraftBeforeEdit: string | null = null;
  let activeEditId: string | null = null;
  let pendingStripLargeText: string | null = null;
  let lastDraftKey = props.draftKey ?? "";
  let lastSubmitAt = 0;
  let lastPrefillSeq = 0;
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

  // Honor external prefill requests (e.g. message Rewind `回滚到此`)
  effect(() => {
    const req = props.prefillRequest;
    if (!req || req.seq === lastPrefillSeq) return;
    lastPrefillSeq = req.seq;
    queueMicrotask(() => {
      setTextAndNotify(req.text);
      restoreFocusAndSelection();
    });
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

  /* ── Slash Commands ─────────────────────────────────────────────────── */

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
      const executorEffortLabel = computed<string>(() =>
    props.supportedEffortLevels.length > 0 ? t(EFFORT_KEYS[props.reasoningEffort]) : "",
  );
  const executorModeLabel = computed<string>(() =>
    props.permissionMode && props.onPermissionModeChange
      ? formatCompactPermissionLabel(props.permissionMode)
      : "",
  );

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

  const activeWorkspaceRefTrigger = computed<MentionTriggerMatch | null>(() => {
    if (
      !usesWorkspaceRefsPopover() ||
      composerComposing() ||
      props.autoMentionTrigger === false ||
      suppressTriggersFromHistory()
    ) {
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

  const openMentionPicker = () => {
    modelPickerOpen.set(false);
    slashDismissed.set(true);
    mentionDismissed.set(false);
    mentionActiveIdx.set(0);
    mentionPickerForced.update((v) => !v);
  };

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
    const snapshotSelRefs = [...(props.selectionReferences ?? [])];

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
    if (props.onAttachmentsChange || props.attachments === undefined) updateAttachments([]);
    updateContextRefs([]);
    if (props.draftKey && props.draftValue === undefined) void clearComposerDraft(props.draftKey);

    try {
      await Promise.resolve(props.onSend(raw, meta));
      if (raw.trim()) promptHistory.set(await recordSentPrompt(raw, props.testIDPrefix));
    } catch {
      lastSubmitAt = 0;
      composerText.set(snapshotText);
      lastSelection = { start: snapshotText.length, end: snapshotText.length };
      if (props.onAttachmentsChange || props.attachments === undefined) {
        updateAttachments(snapshotAttachments);
      }
      updateContextRefs(snapshotRefs);
      if (snapshotSelRefs.length > 0) props.onRestoreSelectionReferences?.(snapshotSelRefs);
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
    const selRefCount = props.selectionReferences?.length ?? 0;
    if (!canSubmitComposerPayload(raw, atts, refs.length + selRefCount)) return;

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
    if (props.onAttachmentsChange || props.attachments === undefined) {
      updateAttachments(mergeAttachments(activeAttachments(), res.attachments).next);
    } else {
      forwardClassifiedAttachments(res.attachments);
    }
  };

  const handleFileDrop = (ev: FileDropEventLike) => {
    dropZoneActive.set(dragCounter.reset());
    const res = classifyFileDropEvent(ev, activeAttachments().length, { repoRoot: props.repoRoot });
    for (const w of res.warnings) pushToast({ title: w, severity: "warning" });
    if (res.attachments.length === 0) return;
    if (props.onAttachmentsChange || props.attachments === undefined) {
      updateAttachments(mergeAttachments(activeAttachments(), res.attachments).next);
    } else {
      forwardClassifiedAttachments(res.attachments);
    }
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

  /* ── 5-Layer EscapeDismissStack Registration (Single Unified Escape Path) ─ */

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

  /* ── Keyboard Navigation (Arrows/Enter/Shortcuts only; Escape via Stack) ─ */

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
          if (dir === "up" && cur.length === 0 && props.onRecallAfterStop) {
            const recalled = props.onRecallAfterStop();
            if (recalled) {
              setTextAndNotify(recalled);
              return;
            }
          }
          if (
            dir === "up" &&
            cur.length === 0 &&
            historyCursor === -1 &&
            promptHistory().length === 0 &&
            props.onEditLastUserMessage
          ) {
            props.onEditLastUserMessage();
            return;
          }
          if (dir === "up" && cur.length > 0 && !isCaretOnFirstLine(cur, lastSelection.start, lastSelection.end)) {
            return;
          }
          if (
            dir === "down" &&
            (historyCursor === -1 || (cur.length > 0 && !isCaretOnLastLine(cur, lastSelection.start, lastSelection.end)))
          ) {
            return;
          }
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

    const executorEffortLabel = computed<string>(() =>
    props.supportedEffortLevels.length > 0 ? t(EFFORT_KEYS[props.reasoningEffort]) : "",
  );
  const executorModeLabel = computed<string>(() =>
    props.permissionMode && props.onPermissionModeChange
      ? formatCompactPermissionLabel(props.permissionMode)
      : "",
  );

  return () => {
      for (const unbind of unbinds) unbind();
    };
  });

  const canSubmit = computed<boolean>(() =>
    canSubmitComposerPayload(
      composerText(),
      activeAttachments(),
      activeContextRefs().length + (props.selectionReferences?.length ?? 0),
    ),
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

  const executorEffortLabel = computed<string>(() =>
    props.supportedEffortLevels.length > 0 ? t(EFFORT_KEYS[props.reasoningEffort]) : "",
  );
  const executorModeLabel = computed<string>(() =>
    props.permissionMode && props.onPermissionModeChange
      ? formatCompactPermissionLabel(props.permissionMode)
      : "",
  );

  return (
    <View
      class="w-full shrink-0 relative"
      onFileDragEnter={() => {
        if (supportsFileDropOrPaste()) dropZoneActive.set(dragCounter.enter());
      }}
      onFileDragLeave={() => dropZoneActive.set(dragCounter.leave())}
      onFileDrop={(ev) => handleFileDrop(ev)}
    >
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

      <If when={showGroupedMentionPicker()}>
        <ComposerGroupedMentionPopover
          testIDPrefix={props.testIDPrefix}
          isZh={isZh()}
          showGroupHeaders={showMentionGroupHeaders()}
          botOptions={botMentionOptions()}
          workspaceOptions={workspaceMentionOptions()}
          activeIdx={mentionActiveIdx()}
          onSelect={handlePickMentionOption}
        />
      </If>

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
          {props.dictationSlot ?? null}

          <If when={Boolean(props.streamingStageLabel?.trim())}>
            <View
              testID={`${props.testIDPrefix}-streaming-stage`}
              class="px-1.5 flex-row items-center"
            >
              <Text class="text-sm text-ink-tertiary truncate tabular-nums">
                {props.streamingStageLabel?.trim() ?? ""}
              </Text>
            </View>
          </If>

          <SelectionReferenceChipStrip
            testIDPrefix={props.testIDPrefix}
            items={props.selectionReferences ?? []}
            onRemove={(id) => props.onRemoveSelectionReference?.(id)}
            onClearAll={props.onClearSelectionReferences}
          />
          <ComposerTopBanners
            testIDPrefix={props.testIDPrefix}
            dropZoneActive={dropZoneActive()}
            editingMessage={props.editingMessage}
            quotedMessage={props.quotedMessage}
            onCancelEdit={props.onCancelEditMessage}
            onClearQuote={props.onClearQuote}
          />

          <ComposerChipsStrip
            testIDPrefix={props.testIDPrefix}
            contextRefs={activeContextRefs()}
            attachments={[]}
            onRemoveRef={(uri) => updateContextRefs(activeContextRefs().filter((r) => r.uri !== uri))}
            onRemoveAttachment={() => undefined}
          />

          <ComposerAttachmentChipsStrip
            testIDPrefix={props.testIDPrefix}
            isZh={isZh()}
            attachments={activeAttachments()}
            onRetry={props.onRetryAttachment}
            onRemove={(id) =>
              props.onRemoveAttachment
                ? props.onRemoveAttachment(id)
                : updateAttachments(activeAttachments().filter((a) => a.id !== id))
            }
          />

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
            ref={(el) => {
              inputRef = el;
            }}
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
            onSelectionChange={({ start, end }) => {
              lastSelection = { start, end };
            }}
            onCompositionChange={({ composing }) => {
              composerComposing.set(composing);
              composerFocused.set(true);
            }}
            onPaste={(ev) => handlePaste(ev)}
            onChange={({ value }) => handleTextChange(value)}
            onSubmit={() => {
              if (!composerComposing()) void handleSubmit();
            }}
          />

          <View class="flex-row items-center justify-between gap-1.5">
            <View class="flex-row items-center gap-1 flex-1 min-w-0">
              <View
                testID={`${props.testIDPrefix}-executor-chip`}
                class="flex-row items-center rounded-md bg-tint-field shrink-0"
              >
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
                  permissionMode={props.permissionMode}
                  onPermissionModeChange={props.onPermissionModeChange}
                  workspaceHint={props.repoRoot}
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
                      modeLabel={executorModeLabel()}
                      tight={isTight440()}
                    />
                  }
                />
                <If when={!isCompact520() && Boolean(executorEffortLabel())}>
                  <Button
                    testID={`${props.testIDPrefix}-effort-cycle`}
                    accessibilityLabel={t("agent.effort.label")}
                    style={resolveMotionStyle(MOTION.press)}
                    onPress={() => props.onCycleEffort()}
                    class="min-h-8 px-2 py-1 rounded-r-md hover:bg-tint-strong active:scale-[0.97] items-center justify-center shrink-0"
                  >
                    <Text class="text-base text-ink-secondary">{executorEffortLabel()}</Text>
                  </Button>
                </If>
              </View>

              <If when={!isCompact520()}>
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
                        onPress={openMentionPicker}
                        class={`min-h-8 px-2.5 rounded-md items-center justify-center active:scale-[0.98] shrink-0 ${
                          showGroupedMentionPicker()
                            ? "bg-tint-strong"
                            : "bg-transparent hover:bg-tint-field"
                        }`}
                      >
                        <Text class="text-base font-medium text-ink-secondary">@</Text>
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
                  hasMentionSources={hasMentionSources()}
                  onOpenMention={() => {
                    modelPickerOpen.set(false);
                    slashDismissed.set(true);
                    mentionDismissed.set(false);
                    mentionActiveIdx.set(0);
                    mentionPickerForced.set(true);
                  }}
                  onPickAttachment={props.onPickAttachment}
                  onToggleVoice={props.onToggleVoice}
                  onOpenRuntimeInspector={props.onOpenRuntimeInspector}
                />
                <If when={usesWorkspaceRefsPopover() && showWorkspaceRefsPicker()}>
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
              <ComposerStreamingHint
                testIDPrefix={props.testIDPrefix}
                streaming={props.streaming}
                hidden={escArmedHint() || isCompact520()}
                hasEnqueue={Boolean(props.onEnqueue)}
                hasSteer={Boolean(props.onSteer)}
              />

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
