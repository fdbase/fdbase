/**
 * Slash command menu, `[[` WikiLink autocomplete popup, and floating selection bubble bar
 * controller extracted from `PageEditorCanvas`. Owns the overlay signals, `wikiKeyPlugin`,
 * coordinate calculation, and transaction-driven overlay synchronization.
 */
import { computed, signal } from "nsh";
import {
  exitSuggestion, RichEditorPlugin, type RichEditorSelection,
  type RichEditorSession, type RichRange, setSuggestionOpen,
} from "nsh/base";
import { activeSpaceId } from "../../lib/store";
import type { KbNode } from "../../lib/types";
import {
  applyWikiLinkCompletion, detectWikiLinkInSession, EMPTY_SELECTION_FORMAT,
  executeSlashCommand, filterSlashCommands, filterWikiLinkCandidates,
  readSelectionFormatState, type SelectionFormatState, shouldShowBubbleMenu,
  type SlashCommandDef, type SlashCommandId, type WikiLinkCandidate, type WikiLinkTriggerMatch,
} from "../workspace/editor/editorHelpers";
import { editorCopy } from "../workspace/editor/editorI18n";
import { SLASH_SUGGESTION_KEY } from "./pagesEditorHelpers";

export interface PageOverlaysOptions {
  getSession: () => RichEditorSession;
  getAllNodes: () => KbNode[];
  getSelectedPageId: () => string | null;
  hasSelectedPage: () => boolean;
  isComposing: () => boolean;
  isDisposed: () => boolean;
  isSessionSyncSuppressed: () => boolean;
  getScrollY: () => number;
  getViewportHeight: () => number;
  refreshDocMirrors: () => void;
  syncActiveBlockHandle: () => void;
  scheduleAutoSave: () => void;
  focusEditor: () => void;
}

export function createPageOverlays(opts: PageOverlaysOptions) {
  // Slash command menu signals
  const slashActive = signal<boolean>(false);
  const slashQuery = signal<string>("");
  const slashRange = signal<RichRange | null>(null);
  const slashActiveIndex = signal<number>(0);
  const slashPosition = signal<{ top: number; left: number }>({ top: 44, left: 16 });

  // WikiLink `[[` autocomplete signals
  const wikiTrigger = signal<WikiLinkTriggerMatch | null>(null);
  const wikiActiveIndex = signal<number>(0);
  const wikiPosition = signal<{ top: number; left: number }>({ top: 44, left: 16 });

  // Selection bubble bar format state & selected plain text (W27)
  const selectionFormat = signal<SelectionFormatState>(EMPTY_SELECTION_FORMAT);
  const selectedPlainText = signal<string>("");
  const selectedRange = signal<RichRange | null>(null);

  let lastSlashDecoId: string | null = null;
  let lastSlashKeyCount = 0;
  let wikiDismissedRangeKey: string | null = null;

  const slashCommands = computed<SlashCommandDef[]>(() =>
    filterSlashCommands(slashQuery(), editorCopy()),
  );

  const wikiCandidates = computed<WikiLinkCandidate[]>(() => {
    const trigger = wikiTrigger();
    if (!trigger) return [];
    return filterWikiLinkCandidates(opts.getAllNodes(), trigger.query, opts.getSelectedPageId());
  });

  const bubbleMenuVisible = computed<boolean>(() =>
    shouldShowBubbleMenu(selectionFormat(), {
      editable: opts.hasSelectedPage(),
      composing: opts.isComposing(),
      slashOpen: slashActive(),
      wikiOpen: Boolean(wikiTrigger()),
    }),
  );

  const computeFloatingCoords = (pos: number): { top: number; left: number } => {
    try {
      const rect = opts.getSession().coordsAtPos(pos) as {
        x?: number;
        y?: number;
        height?: number;
      } | null;
      if (rect && typeof rect.x === "number" && typeof rect.y === "number") {
        const relY = rect.y - opts.getScrollY();
        const lineH = typeof rect.height === "number" && rect.height > 0 ? rect.height : 22;
        let top = relY + lineH + 6;
        const viewportH = opts.getViewportHeight();
        if (top + 260 > viewportH && relY > 220) {
          top = Math.max(8, relY - 256);
        }
        const left = Math.max(8, Math.min(rect.x, 420));
        return { top: Math.max(8, top), left };
      }
    } catch {
      // Fallback before view layout completes
    }
    return { top: 44, left: 16 };
  };

  const syncSelectionFormat = (sel?: RichEditorSelection) => {
    try {
      const session = opts.getSession();
      selectionFormat.set(readSelectionFormatState(session, sel));
      const rawSel =
        sel ??
        (() => {
          const s = session.selection;
          const anchor = typeof s.anchor === "number" ? s.anchor : 0;
          const head = typeof s.head === "number" ? s.head : anchor;
          return {
            from: Math.min(anchor, head),
            to: Math.max(anchor, head),
            empty: anchor === head,
          };
        })();
      if (!rawSel.empty && rawSel.to > rawSel.from) {
        selectedRange.set({ from: rawSel.from, to: rawSel.to });
        selectedPlainText.set(session.textBetween(rawSel.from, rawSel.to, "\n"));
      } else {
        selectedRange.set(null);
        selectedPlainText.set("");
      }
    } catch {
      selectionFormat.set(EMPTY_SELECTION_FORMAT);
      selectedRange.set(null);
      selectedPlainText.set("");
    }
  };

  const closeSlashMenu = () => {
    slashActive.set(false);
    slashQuery.set("");
    slashRange.set(null);
    slashActiveIndex.set(0);
    lastSlashDecoId = null;
    lastSlashKeyCount = 0;
  };

  const openSlashAtRange = (range: RichRange) => {
    slashQuery.set("");
    slashRange.set(range);
    slashActiveIndex.set(0);
    slashPosition.set(computeFloatingCoords(range.from));
    slashActive.set(true);
  };

  const closeWikiPopup = () => {
    wikiTrigger.set(null);
    wikiActiveIndex.set(0);
    if (!opts.isDisposed()) {
      wikiKeyPlugin.capturing = false;
    }
  };

  const dismissWikiPopup = () => {
    const trigger = wikiTrigger();
    if (trigger) {
      wikiDismissedRangeKey = `${trigger.from}:${trigger.to}`;
    }
    closeWikiPopup();
  };

  const handleExecuteSlashCommand = (cmdId: SlashCommandId) => {
    const range = slashRange();
    closeSlashMenu();
    const session = opts.getSession();
    try {
      session.run(exitSuggestion(SLASH_SUGGESTION_KEY));
    } catch {
      // ignore if already inactive
    }
    executeSlashCommand(session, cmdId, range, { spaceId: activeSpaceId() });
    opts.refreshDocMirrors();
    syncSelectionFormat();
    opts.syncActiveBlockHandle();
    opts.scheduleAutoSave();
    opts.focusEditor();
  };

  const handleSelectWikiCandidate = (candidate: WikiLinkCandidate) => {
    const trigger = wikiTrigger();
    if (!trigger) return;
    closeWikiPopup();
    wikiDismissedRangeKey = null;
    applyWikiLinkCompletion(opts.getSession(), trigger, candidate.title);
    opts.refreshDocMirrors();
    syncSelectionFormat();
    opts.syncActiveBlockHandle();
    opts.scheduleAutoSave();
    opts.focusEditor();
  };

  const wikiKeyPlugin = new RichEditorPlugin("wikilink-keys").captureKeys(
    ["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"],
    (key) => {
      const trigger = wikiTrigger();
      if (!trigger) return false;
      if (key === "Escape") {
        wikiDismissedRangeKey = `${trigger.from}:${trigger.to}`;
        wikiTrigger.set(null);
        wikiKeyPlugin.capturing = false;
        return true;
      }
      const list = wikiCandidates();
      if (list.length === 0) return false;
      if (key === "ArrowDown") {
        wikiActiveIndex.update((i) => (i + 1) % list.length);
        return true;
      }
      if (key === "ArrowUp") {
        wikiActiveIndex.update((i) => (i - 1 + list.length) % list.length);
        return true;
      }
      if (key === "Enter" || key === "Tab") {
        const chosen = list[wikiActiveIndex()] ?? list[0];
        if (chosen) {
          handleSelectWikiCandidate(chosen);
        }
        return true;
      }
      return false;
    },
  );

  const syncOverlaysFromSession = () => {
    if (opts.isDisposed() || opts.isSessionSyncSuppressed() || opts.isComposing()) {
      return;
    }

    syncSelectionFormat();
    opts.syncActiveBlockHandle();

    const session = opts.getSession();

    // 1. Sync `/` slash command suggestion state
    const slashState = session.suggestion(SLASH_SUGGESTION_KEY);
    if (slashState?.active && !session.isActive("codeBlock")) {
      const nextQuery = slashState.query ?? "";
      const nextDecoId = slashState.decorationId ?? null;
      const isNewSession = nextDecoId !== lastSlashDecoId || !slashActive();

      if (isNewSession) {
        lastSlashDecoId = nextDecoId;
        lastSlashKeyCount = slashState.keyCount;
        slashActiveIndex.set(0);
      } else if (nextQuery !== slashQuery()) {
        slashActiveIndex.set(0);
      }

      slashQuery.set(nextQuery);
      slashRange.set(slashState.range);
      slashPosition.set(computeFloatingCoords(slashState.range.from));
      slashActive.set(true);

      const cmds = filterSlashCommands(nextQuery, editorCopy());
      const shouldCapture = cmds.length > 0;
      if (slashState.open !== shouldCapture) {
        session.run(setSuggestionOpen(shouldCapture, SLASH_SUGGESTION_KEY));
      }

      // Process newly captured navigation / confirm keys from Rust suggestion plugin
      if (!isNewSession && slashState.keyCount > lastSlashKeyCount) {
        lastSlashKeyCount = slashState.keyCount;
        const key = slashState.lastKey;
        if (cmds.length > 0) {
          if (key === "ArrowDown") {
            slashActiveIndex.update((i) => (i + 1) % cmds.length);
          } else if (key === "ArrowUp") {
            slashActiveIndex.update((i) => (i - 1 + cmds.length) % cmds.length);
          } else if (key === "Enter" || key === "Tab") {
            const target = cmds[slashActiveIndex()] ?? cmds[0];
            if (target) {
              handleExecuteSlashCommand(target.id);
              return;
            }
          }
        }
      }

      closeWikiPopup();
      return;
    }

    if (slashActive()) {
      closeSlashMenu();
    }

    // 2. Sync `[[` WikiLink autocomplete trigger
    const wikiMatch = detectWikiLinkInSession(session);
    if (wikiMatch) {
      const rangeKey = `${wikiMatch.from}:${wikiMatch.to}`;
      if (rangeKey === wikiDismissedRangeKey) {
        closeWikiPopup();
        return;
      }
      const prev = wikiTrigger();
      if (!prev || prev.query !== wikiMatch.query) {
        wikiActiveIndex.set(0);
      }
      wikiTrigger.set(wikiMatch);
      wikiPosition.set(computeFloatingCoords(wikiMatch.from));
      wikiKeyPlugin.capturing = true;
    } else {
      wikiDismissedRangeKey = null;
      if (wikiTrigger()) {
        closeWikiPopup();
      }
    }
  };

  return {
    wikiKeyPlugin, slashActive, slashQuery, slashActiveIndex, slashPosition, slashCommands,
    wikiTrigger, wikiActiveIndex, wikiPosition, wikiCandidates, selectionFormat,
    selectedPlainText, selectedRange, bubbleMenuVisible, syncSelectionFormat, closeSlashMenu,
    openSlashAtRange, closeWikiPopup, dismissWikiPopup, handleExecuteSlashCommand,
    handleSelectWikiCandidate, syncOverlaysFromSession,
  };
}
