/**
 * ZCodeComposer — Unified ZCode-grade single-box native composer (`rounded-[22px]`)
 * shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`).
 *
 * Capabilities (ZC-06, ZC-07, ZC-12, ZC-15, ZC-16, ZC-25):
 * - Single-box Steer / Queue switching while streaming + fixed 28×28 Send ↔ Stop morph
 * - Per-conversation draft persistence (250ms throttle), 30-entry `↑/↓` history recall,
 *   failed-send snapshot rollback, Chinese IME `commitComposition`, and 1-frame focus/selection restore
 * - 5-layer `EscapeDismissStack` integration (`POPOVER` -> `INLINE_EDIT` -> `STREAM_ABORT`)
 * - Native `<TonePopover>` anchoring for Model, Mode, Slash (`/` + `、`), multi-source `@`,
 *   Context Usage ring, and narrow-screen overflow menu (0px chat-list jump)
 * - Rich paste routing (`files`/`uris`/`tooLarge`/HTML table plain-text/>=15 KiB chip) + native `onFileDrop`
 */
import { cleanup, computed, effect, type InputRef, type JSX, keymap, type PasteEvent, signal, View } from "nsh";
import { Input } from "nsh/base";
import { t } from "../../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../../lib/shortcuts";
import { pushToast, typographyPrefs } from "../../lib/store";
import type { ExecutionPermissionMode, GatewayModelItem, HarnessAgentInfo, ReasoningEffortLevel } from "../../lib/types";
import { MOTION, resolveMotionStyle } from "../../ui";
import { appendMentionToken } from "./agentState";
import { applyWorkspaceRefSelection, bindComposerNormalKeys, bindPickerNavigationKeys, dispatchBuiltinSlashCommand, extractMentionTriggerAtCaret, extractSlashTrigger, filterAndSortWorkspaceRefs, filterSlashCommandsAndSkills, getBuiltinSlashCommands, groupWorkspaceRefs, type MentionTriggerMatch, normalizeLeadingSlashAlias, type SlashCommandItem, type WorkspaceRefItem } from "./chatWorkspaceRefs";
import { canSubmitComposerPayload, classifyFileDropEvent, classifyPasteEvent, type ComposerAttachment, createFileDragCounter, type FileDropEventLike, type LegacyAttachmentLike, MAX_ATTACHMENT_FILE_BYTES, mergeAttachments, normalizeComposerAttachment } from "./composerAttachments";
import { bindComposerEscapeLayers, clearComposerDraft, type ComposerAttachmentItem, type ComposerMentionOption, type ComposerQuoteRef, getCachedComposerDraft, getCachedPromptHistory, isCaretOnFirstLine, isCaretOnLastLine, loadComposerDraft, loadPromptHistory, navigatePromptHistory, recordSentPrompt, saveComposerDraftNow, scheduleSaveComposerDraft } from "./composerDraftStore";
import { ComposerEffortButton, type ComposerQueueItem, ComposerQueuePanel, ComposerSubmitCluster, ComposerTopBanners, QueuePausedConfirmDialog } from "./ComposerQueuePanel";
import { type ContextUsageBreakdown, ContextUsagePopover } from "./ContextUsagePopover";
import { ModelSelectorPopover, ModelTriggerButton } from "./ModelSelectorPopover";
import { cycleSafePermissionMode, ModeSwitchPopover } from "./ModeSwitchPopover";
import { ComposerChipsStrip, ComposerOverflowMenu, ComposerQuickVoiceCluster, SlashCommandPopover, WorkspaceRefsPopover } from "./SlashCommandPopover";

export type { ComposerAttachmentItem, ComposerMentionOption, ComposerQuoteRef };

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
  attachments?: Array<ComposerAttachment | LegacyAttachmentLike>;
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
  voiceDictationActive?: boolean;
  onToggleVoice?: () => void;
  onRegisterTextAppender?: (appender: (snippet: string) => void) => () => void;
  onSelectModel: (model: GatewayModelItem) => void;
  onSelectEngine?: (engineId: string) => void;
  onCycleEffort: () => void;
  onClearQuote?: () => void;
  onRemoveQueued?: (id: string) => void;
  onSend: (text: string, meta?: ComposerSendPayloadMeta) => void | Promise<void>;
  onEnqueue?: (text: string) => void;
  onSteer?: (text: string) => void | Promise<void>;
  onStop?: () => void;
  modelTriggerTestID?: string;
  modelPickerTestID?: string;
  stopBtnTestID?: string;
}

const EFFORT_KEYS: Record<ReasoningEffortLevel, "agent.effort.off" | "agent.effort.low" | "agent.effort.medium" | "agent.effort.high" | "agent.effort.auto"> = {
  off: "agent.effort.off",
  low: "agent.effort.low",
  medium: "agent.effort.medium",
  high: "agent.effort.high",
  auto: "agent.effort.auto",
};

export function ZCodeComposer(props: ZCodeComposerProps): JSX.Element {
  const initialDraft = props.draftKey
    ? getCachedComposerDraft(props.draftKey) || props.initialText || ""
    : (props.initialText ?? "");

  const composerText = signal(initialDraft);
  const composerFocused = signal(false);
  const composerWidth = signal(720);
  const dropZoneActive = signal(false);
  const modelPickerOpen = signal(false);
  const modePickerOpen = signal(false);
  const mentionPickerForced = signal(false);
  const slashPickerForced = signal(false);
  const contextPopoverOpen = signal(false);
  const moreMenuOpen = signal(false);
  const mentionActiveIdx = signal(0);
  const slashActiveIdx = signal(0);
  const mentionDismissedAt = signal<number | null>(null);
  const slashDismissedText = signal<string | null>(null);
  const suppressTriggersFromHistory = signal(false);
  const streamSubmitMode = signal<"queue" | "steer">("queue");
  const pausedQueuePendingSend = signal<{ text: string; meta: ComposerSendPayloadMeta } | null>(null);
  const internalAttachments = signal<ComposerAttachment[]>([]);
  const internalContextRefs = signal<WorkspaceRefItem[]>([]);
  const remoteWorkspaceRefs = signal<WorkspaceRefItem[]>([]);
  const promptHistory = signal<string[]>(getCachedPromptHistory(props.testIDPrefix));

  let inputRef: InputRef | null = null;
  let lastSelection = { start: initialDraft.length, end: initialDraft.length };
  let composerComposing = false;
  let historyCursor = -1;
  let stashedDraft = "";
  let stashedDraftBeforeEdit: string | null = null;
  let activeEditId: string | null = null;
  let pendingStripLargeText: string | null = null;
  let lastDraftKey = props.draftKey ?? "";
  let remoteFetchSeq = 0;
  let remoteFetchTimer: ReturnType<typeof setTimeout> | null = null;
  const dragCounter = createFileDragCounter();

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

  void loadPromptHistory(props.testIDPrefix).then((items) => {
    if (items.length > 0) promptHistory.set(items);
  });

  effect(() => {
    const key = props.draftKey ?? "";
    if (key === lastDraftKey) return;
    const prevKey = lastDraftKey;
    const prevText = composerText();
    if (prevKey) void saveComposerDraftNow(prevKey, prevText);
    lastDraftKey = key;
    historyCursor = -1;
    stashedDraft = "";
    if (!key) {
      queueMicrotask(() => suppressTriggersFromHistory.set(false));
      return;
    }
    const cached = getCachedComposerDraft(key);
    queueMicrotask(() => {
      if (lastDraftKey !== key) return;
      suppressTriggersFromHistory.set(false);
      composerText.set(cached);
    });
    void loadComposerDraft(key).then((loaded) => {
      if (lastDraftKey === key && composerText() === cached && loaded !== cached) composerText.set(loaded);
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
      composerText.update((cur) => {
        const next = cur.trim() ? `${cur.trimEnd()} ${snippet}` : snippet;
        if (props.draftKey) scheduleSaveComposerDraft(props.draftKey, next);
        return next;
      });
    });
    cleanup(() => unregister());
  }

  cleanup(() => {
    if (remoteFetchTimer !== null) clearTimeout(remoteFetchTimer);
    if (props.draftKey && activeEditId === null) void saveComposerDraftNow(props.draftKey, composerText());
  });

  const activeAttachments = computed<ComposerAttachment[]>(() =>
    props.attachments !== undefined
      ? props.attachments.map((item) => normalizeComposerAttachment(item))
      : internalAttachments(),
  );
  const updateAttachments = (next: ComposerAttachment[]) =>
    props.onAttachmentsChange ? props.onAttachmentsChange(next) : internalAttachments.set(next);

  const activeContextRefs = computed<WorkspaceRefItem[]>(() =>
    props.contextRefs !== undefined ? props.contextRefs : internalContextRefs(),
  );
  const updateContextRefs = (next: WorkspaceRefItem[]) =>
    props.onContextRefsChange ? props.onContextRefsChange(next) : internalContextRefs.set(next);

  const hasMentionSources = computed<boolean>(
    () => (props.mentionOptions?.length ?? 0) > 0 || Boolean(props.workspaceRefsProvider),
  );

  const activeMentionTrigger = computed<MentionTriggerMatch | null>(() => {
    if (props.autoMentionTrigger === false || !hasMentionSources() || suppressTriggersFromHistory()) {
      return null;
    }
    const trigger = extractMentionTriggerAtCaret(composerText(), lastSelection.end);
    return !trigger || mentionDismissedAt() === trigger.start ? null : trigger;
  });

  const showMentionPicker = computed<boolean>(
    () => hasMentionSources() && (mentionPickerForced() || activeMentionTrigger() !== null),
  );

  effect(() => {
    if (!showMentionPicker() || !props.workspaceRefsProvider) return;
    const query = activeMentionTrigger()?.query ?? "";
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
      group: "bot",
      label: opt.label,
      subtitle: opt.subtitle ?? `@${opt.slug}`,
      uri: `bot:${opt.slug}`,
      slug: opt.slug,
      testID: opt.testID,
    }));
    const query = activeMentionTrigger()?.query ?? "";
    return groupWorkspaceRefs(filterAndSortWorkspaceRefs([...remoteWorkspaceRefs(), ...botItems], query));
  });

  const flatWorkspaceRefs = computed<WorkspaceRefItem[]>(() =>
    groupedWorkspaceRefSections().flatMap((s) => s.items),
  );

  const activeSlashTrigger = computed(() => {
    if (suppressTriggersFromHistory()) return null;
    const text = composerText();
    return slashDismissedText() === text ? null : extractSlashTrigger(text, lastSelection.end);
  });

  const showSlashPicker = computed<boolean>(
    () => slashPickerForced() || activeSlashTrigger() !== null,
  );

  const slashCatalog = computed(() =>
    filterSlashCommandsAndSkills(
      getBuiltinSlashCommands(),
      props.skills ?? [],
      activeSlashTrigger()?.query ?? "",
    ),
  );

  const resolvedSlashActiveIdx = computed<number>(() => {
    const catalog = slashCatalog();
    const userIdx = slashActiveIdx();
    if (userIdx >= 0 && userIdx < catalog.flat.length) return userIdx;
    return catalog.bestMatchIndex;
  });

  const handlePickWorkspaceRef = (item: WorkspaceRefItem) => {
    const res = applyWorkspaceRefSelection({
      text: composerText(),
      trigger: activeMentionTrigger(),
      item,
      existingRefs: activeContextRefs(),
      appendBotToken: appendMentionToken,
    });
    composerText.set(res.nextText);
    lastSelection = { start: res.nextCaret, end: res.nextCaret };
    if (res.nextRefs.length !== activeContextRefs().length) updateContextRefs(res.nextRefs);
    if (props.draftKey && activeEditId === null) scheduleSaveComposerDraft(props.draftKey, res.nextText);
    mentionPickerForced.set(false);
    mentionActiveIdx.set(0);
    mentionDismissedAt.set(null);
    restoreFocusAndSelection();
  };

  const handlePickSlashItem = (item: SlashCommandItem) => {
    slashPickerForced.set(false);
    slashDismissedText.set(null);
    composerText.set("");
    lastSelection = { start: 0, end: 0 };
    if (props.draftKey) void clearComposerDraft(props.draftKey);

    if (item.group === "skill") {
      if (props.onSelectSkill) props.onSelectSkill(item);
      else {
        const prompt = `${item.command} `;
        composerText.set(prompt);
        lastSelection = { start: prompt.length, end: prompt.length };
      }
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

    composerText.set("");
    lastSelection = { start: 0, end: 0 };
    mentionPickerForced.set(false);
    slashPickerForced.set(false);
    modelPickerOpen.set(false);
    modePickerOpen.set(false);
    historyCursor = -1;
    stashedDraft = "";
    suppressTriggersFromHistory.set(false);
    updateAttachments([]);
    updateContextRefs([]);
    if (props.draftKey) void clearComposerDraft(props.draftKey);

    try {
      await Promise.resolve(props.onSend(raw, meta));
      if (raw.trim()) promptHistory.set(await recordSentPrompt(raw, props.testIDPrefix));
    } catch {
      composerText.set(snapshotText);
      lastSelection = { start: snapshotText.length, end: snapshotText.length };
      updateAttachments(snapshotAttachments);
      updateContextRefs(snapshotRefs);
      if (props.draftKey) void saveComposerDraftNow(props.draftKey, snapshotText);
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
    } else if (composerComposing) {
      return;
    }

    const raw = composerText().trim();
    const atts = activeAttachments();
    const refs = activeContextRefs();
    if (!canSubmitComposerPayload(raw, atts, refs.length)) return;

    if (activeSlashTrigger() && slashCatalog().flat.length > 0 && !opts?.fromButton) {
      const picked = slashCatalog().flat[resolvedSlashActiveIdx()] ?? slashCatalog().flat[0];
      if (picked) {
        handlePickSlashItem(picked);
        return;
      }
    }

    if (props.streaming) {
      const chosenMode =
        opts?.forceMode ??
        (props.onEnqueue && props.onSteer ? streamSubmitMode() : props.onSteer ? "steer" : "queue");
      if (chosenMode === "steer" && props.onSteer) {
        const snapshot = composerText();
        composerText.set("");
        if (props.draftKey) void clearComposerDraft(props.draftKey);
        try {
          await Promise.resolve(props.onSteer(raw));
        } catch {
          composerText.set(snapshot);
          if (props.draftKey) void saveComposerDraftNow(props.draftKey, snapshot);
        }
        return;
      }
      if (props.onEnqueue && raw) {
        composerText.set("");
        mentionPickerForced.set(false);
        slashPickerForced.set(false);
        modelPickerOpen.set(false);
        if (props.draftKey) void clearComposerDraft(props.draftKey);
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

  const handlePaste = (ev: PasteEvent) => {
    const res = classifyPasteEvent(ev, activeAttachments().length);
    for (const warning of res.warnings) pushToast({ title: warning, severity: "warning" });
    if (res.convertedLargeText && res.strippedText) pendingStripLargeText = res.strippedText;
    if (res.attachments.length > 0) {
      updateAttachments(mergeAttachments(activeAttachments(), res.attachments).next);
    }
  };

  const handleFileDrop = (ev: FileDropEventLike) => {
    dropZoneActive.set(dragCounter.reset());
    const res = classifyFileDropEvent(ev, activeAttachments().length, { repoRoot: props.repoRoot });
    for (const warning of res.warnings) pushToast({ title: warning, severity: "warning" });
    if (res.attachments.length > 0) {
      updateAttachments(mergeAttachments(activeAttachments(), res.attachments).next);
    }
  };

  const handleTextChange = (rawValue: string) => {
    let nextValue = rawValue;
    if (pendingStripLargeText && nextValue.includes(pendingStripLargeText)) {
      nextValue = nextValue.replace(pendingStripLargeText, "");
      pendingStripLargeText = null;
    }
    nextValue = normalizeLeadingSlashAlias(nextValue, composerComposing);
    historyCursor = -1;
    stashedDraft = "";
    suppressTriggersFromHistory.set(false);
    mentionDismissedAt.set(null);
    slashDismissedText.set(null);
    slashActiveIdx.set(-1);
    composerText.set(nextValue);
    if (props.draftKey && activeEditId === null) scheduleSaveComposerDraft(props.draftKey, nextValue);
  };

  const unregEscapes = bindComposerEscapeLayers({
    register: registerEscapeLayer,
    priorities: ESCAPE_PRIORITY,
    closePopovers: () => {
      const closers: Array<[boolean, () => void]> = [
        [modelPickerOpen(), () => modelPickerOpen.set(false)],
        [modePickerOpen(), () => modePickerOpen.set(false)],
        [contextPopoverOpen(), () => contextPopoverOpen.set(false)],
        [moreMenuOpen(), () => moreMenuOpen.set(false)],
        [showSlashPicker(), () => { slashPickerForced.set(false); slashDismissedText.set(composerText()); }],
        [showMentionPicker(), () => { mentionPickerForced.set(false); const tr = activeMentionTrigger(); if (tr) mentionDismissedAt.set(tr.start); }],
      ];
      for (const [isOpen, closeFn] of closers) {
        if (!isOpen) continue;
        closeFn();
        restoreFocusAndSelection();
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
        props.onStop();
        return true;
      }
      return false;
    },
  });
  cleanup(() => unregEscapes());

  effect(() => {
    const unbinds: Array<() => void> = [];
    const bindKey = (combo: string, fn: () => void) => {
      try {
        unbinds.push(keymap.bind(combo, fn, { when: "always" }));
      } catch {
        // Skip OS-reserved shortcuts safely (e.g. macOS Cmd+M minimize).
      }
    };

    if (showSlashPicker()) {
      bindPickerNavigationKeys({
        bind: bindKey,
        getLength: () => slashCatalog().flat.length,
        stepActive: (d) => {
          const len = slashCatalog().flat.length;
          if (len > 0) slashActiveIdx.set((resolvedSlashActiveIdx() + d + len) % len);
        },
        onConfirm: () => { const p = slashCatalog().flat[resolvedSlashActiveIdx()]; if (p) handlePickSlashItem(p); },
        isComposing: () => composerComposing,
      });
    } else if (showMentionPicker()) {
      bindPickerNavigationKeys({
        bind: bindKey,
        getLength: () => flatWorkspaceRefs().length,
        stepActive: (d) => {
          const len = flatWorkspaceRefs().length;
          if (len > 0) mentionActiveIdx.update((i) => (i + d + len) % len);
        },
        onConfirm: () => { const p = flatWorkspaceRefs()[mentionActiveIdx()]; if (p) handlePickWorkspaceRef(p); },
        isComposing: () => composerComposing,
      });
    } else if (composerFocused() && !modelPickerOpen() && !modePickerOpen()) {
      bindComposerNormalKeys({
        bind: bindKey,
        stepHistory: (dir) => {
          if (composerComposing) return;
          const cur = composerText();
          if (dir === "up" && cur.length > 0 && !isCaretOnFirstLine(cur, lastSelection.start, lastSelection.end)) return;
          if (dir === "down" && (historyCursor === -1 || (cur.length > 0 && !isCaretOnLastLine(cur, lastSelection.start, lastSelection.end)))) return;
          const res = navigatePromptHistory({ history: promptHistory(), cursor: historyCursor, stashedDraft, currentText: cur }, dir);
          if (!res.changed) return;
          historyCursor = res.cursor;
          stashedDraft = res.stashedDraft;
          suppressTriggersFromHistory.set(res.cursor !== -1);
          composerText.set(res.nextText);
          lastSelection = { start: res.nextText.length, end: res.nextText.length };
        },
        onModEnter: () => props.streaming && props.onSteer ? void handleSubmit({ forceMode: "steer" }) : void handleSubmit(),
        onToggleModelPicker: () => modelPickerOpen.update((v) => !v),
        onCycleEffort: () => { if (props.supportedEffortLevels.length > 0) props.onCycleEffort(); },
        onCycleMode: () => props.permissionMode && props.onPermissionModeChange?.(cycleSafePermissionMode(props.permissionMode)),
      });
    }
    return () => { for (const unbind of unbinds) unbind(); };
  });

  const canSubmit = computed<boolean>(() =>
    canSubmitComposerPayload(composerText(), activeAttachments(), activeContextRefs().length),
  );
  const isNarrow620 = () => composerWidth() < 620;
  const isCompact520 = () => composerWidth() < 520;
  const isTight440 = () => composerWidth() < 440;

  return (
    <View
      class="w-full shrink-0 relative"
      onFileDragEnter={() => dropZoneActive.set(dragCounter.enter())}
      onFileDragLeave={() => dropZoneActive.set(dragCounter.leave())}
      onFileDrop={(ev) => handleFileDrop(ev)}
    >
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
            attachments={activeAttachments()}
            onRemoveRef={(uri) => updateContextRefs(activeContextRefs().filter((r) => r.uri !== uri))}
            onRemoveAttachment={(id) =>
              props.onRemoveAttachment
                ? props.onRemoveAttachment(id)
                : updateAttachments(activeAttachments().filter((a) => a.id !== id))
            }
            onRetryAttachment={props.onRetryAttachment}
          />
          <ComposerQueuePanel
            testIDPrefix={props.testIDPrefix}
            items={props.queuedMessages ?? []}
            paused={props.queuePaused}
            onReorder={props.onQueueReorder}
            onPromote={props.onQueuePromote}
            onEdit={props.onQueueEdit}
            onRemove={props.onQueueRemove ?? props.onRemoveQueued}
            onTogglePaused={props.onToggleQueuePaused}
            onClearAll={props.onQueueClearAll}
          />

          <Input
            ref={(el) => { inputRef = el; }}
            value={composerText()}
            placeholder={props.placeholder}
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
            onCompositionChange={({ composing }) => { composerComposing = composing; }}
            onPaste={(ev) => handlePaste(ev)}
            onChange={({ value }) => handleTextChange(value)}
            onSubmit={() => { if (!composerComposing) void handleSubmit(); }}
          />

          <View class="flex-row items-center justify-between gap-1.5">
            <View class="flex-row items-center gap-1 flex-1 min-w-0">
              <ModelSelectorPopover
                open={modelPickerOpen()}
                onOpenChange={(open) => { modelPickerOpen.set(open); if (!open) restoreFocusAndSelection(); }}
                models={props.models}
                selectedModelId={props.selectedModelId}
                recentModelIds={props.recentModelIds}
                harnesses={props.harnesses}
                selectedEngineId={props.selectedEngineId}
                showSpaceDefault={props.showSpaceDefault}
                supportedEffortLevels={props.supportedEffortLevels}
                reasoningEffort={props.reasoningEffort}
                onSelectEffort={(level) =>
                  props.onSelectEffort ? props.onSelectEffort(level) : level !== props.reasoningEffort && props.onCycleEffort()
                }
                onSelectModel={(model) => props.onSelectModel(model)}
                onSelectEngine={(engineId) => props.onSelectEngine?.(engineId)}
                onOpenProviderSettings={props.onOpenProviderSettings}
                usageHint={props.usageHint}
                testID={props.modelPickerTestID ?? `${props.testIDPrefix}-model-picker`}
                testIDPrefix={props.testIDPrefix}
                onClose={() => { modelPickerOpen.set(false); restoreFocusAndSelection(); }}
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
                    onOpenChange={(open) => { modePickerOpen.set(open); if (!open) restoreFocusAndSelection(); }}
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
                  <WorkspaceRefsPopover
                    open={showMentionPicker()}
                    onOpenChange={(open) => {
                      mentionPickerForced.set(open);
                      if (!open) {
                        const tr = activeMentionTrigger();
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
                <SlashCommandPopover
                  open={showSlashPicker()}
                  onOpenChange={(open) => {
                    slashPickerForced.set(open);
                    if (!open) { slashDismissedText.set(composerText()); restoreFocusAndSelection(); }
                  }}
                  commands={slashCatalog().commands}
                  skills={slashCatalog().skills}
                  activeIndex={resolvedSlashActiveIdx()}
                  onSelect={(item) => handlePickSlashItem(item)}
                  testIDPrefix={props.testIDPrefix}
                />
                <ComposerQuickVoiceCluster
                  testIDPrefix={props.testIDPrefix}
                  hideQuickMentions={isNarrow620()}
                  quickMentions={props.quickMentions}
                  onPickQuickMention={(slug) => {
                    const next = appendMentionToken(composerText(), slug);
                    composerText.set(next);
                    lastSelection = { start: next.length, end: next.length };
                    restoreFocusAndSelection();
                  }}
                  voiceDictationActive={props.voiceDictationActive}
                  onToggleVoice={props.onToggleVoice}
                />
              </If>

              <If when={isCompact520()}>
                <ComposerOverflowMenu
                  testIDPrefix={props.testIDPrefix}
                  open={moreMenuOpen()}
                  onOpenChange={(open) => { moreMenuOpen.set(open); if (!open) restoreFocusAndSelection(); }}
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
              <ContextUsagePopover
                usedTokens={props.contextUsedTokens ?? 0}
                contextWindow={props.contextWindow ?? 0}
                breakdown={props.contextBreakdown}
                cacheHitRatio={props.cacheHitRatio}
                compacting={props.contextCompacting}
                onCompactContext={props.onCompactContext}
                onOpenRuntimeInspector={props.onOpenRuntimeInspector}
                open={contextPopoverOpen()}
                onOpenChange={(open) => { contextPopoverOpen.set(open); if (!open) restoreFocusAndSelection(); }}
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
                onSteerPress={() => { streamSubmitMode.set("steer"); void handleSubmit({ forceMode: "steer", fromButton: true }); }}
                onEnqueuePress={() => { streamSubmitMode.set("queue"); void handleSubmit({ forceMode: "queue", fromButton: true }); }}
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
