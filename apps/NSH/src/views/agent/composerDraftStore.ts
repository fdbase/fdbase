/**
 * composerDraftStore — Per-conversation draft persistence (250ms throttled),
 * sent prompt history recall (last 30 adjacent-deduped entries), model pin/recent
 * persistence (leaf-level self-healing), and composer auto-focus policy (ZC-06 / ZC-15).
 */
import { Storage } from "nsh";
import { resolvedLocale } from "../../lib/i18n";

export const MAX_PROMPT_HISTORY = 30;
export const DRAFT_SAVE_THROTTLE_MS = 250;
export const MAX_RECENT_MODELS = 6;

const DRAFT_STORAGE_PREFIX = "fdbase.composer.draft.v1:";
const HISTORY_STORAGE_PREFIX = "fdbase.composer.history.v1:";
const PINNED_MODELS_KEY = "fdbase.composer.models.pinned.v1";
const RECENT_MODELS_KEY = "fdbase.composer.models.recent.v1";

/** Concise bilingual helper for composer-local labels not yet registered in `locales/*.ts`. */
export function composerLocaleText(zh: string, en: string): string {
  return resolvedLocale() === "zh-CN" ? zh : en;
}

/* ── In-memory write-through caches & throttle timers ─────────────────── */

const draftCache = new Map<string, string>();
const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();
const historyCache = new Map<string, string[]>();
let pinnedModelsCache: string[] = [];
let recentModelsCache: string[] = [];
let pinnedLoaded = false;
let recentLoaded = false;

function storageDraftKey(draftKey: string): string {
  return `${DRAFT_STORAGE_PREFIX}${draftKey}`;
}

function storageHistoryKey(scopeKey: string): string {
  return `${HISTORY_STORAGE_PREFIX}${scopeKey}`;
}

/* ── Draft Persistence (Per Conversation) ─────────────────────────────── */

export function getCachedComposerDraft(draftKey: string): string {
  return draftCache.get(draftKey) ?? "";
}

export async function loadComposerDraft(draftKey: string): Promise<string> {
  if (!draftKey) return "";
  if (draftCache.has(draftKey)) {
    return draftCache.get(draftKey) ?? "";
  }
  try {
    const raw = await Storage.getItem(storageDraftKey(draftKey));
    const value = typeof raw === "string" ? raw : "";
    draftCache.set(draftKey, value);
    return value;
  } catch {
    return draftCache.get(draftKey) ?? "";
  }
}

export async function saveComposerDraftNow(draftKey: string, text: string): Promise<void> {
  if (!draftKey) return;
  const pending = draftTimers.get(draftKey);
  if (pending !== undefined) {
    clearTimeout(pending);
    draftTimers.delete(draftKey);
  }
  draftCache.set(draftKey, text);
  try {
    if (text.length === 0) {
      await Storage.removeItem(storageDraftKey(draftKey));
    } else {
      await Storage.setItem(storageDraftKey(draftKey), text);
    }
  } catch {
    // Headless or storage-quota environments degrade gracefully with in-memory cache.
  }
}

export function scheduleSaveComposerDraft(
  draftKey: string,
  text: string,
  throttleMs = DRAFT_SAVE_THROTTLE_MS,
): void {
  if (!draftKey) return;
  draftCache.set(draftKey, text);
  const existing = draftTimers.get(draftKey);
  if (existing !== undefined) {
    clearTimeout(existing);
  }
  if (throttleMs <= 0) {
    void saveComposerDraftNow(draftKey, text);
    return;
  }
  const timer = setTimeout(() => {
    draftTimers.delete(draftKey);
    void saveComposerDraftNow(draftKey, draftCache.get(draftKey) ?? text);
  }, throttleMs);
  draftTimers.set(draftKey, timer);
}

export async function clearComposerDraft(draftKey: string): Promise<void> {
  await saveComposerDraftNow(draftKey, "");
}

/* ── Sent Prompt History (Adjacent-Deduped, Max 30) ───────────────────── */

export function pushPromptHistory(
  history: readonly string[],
  text: string,
  limit = MAX_PROMPT_HISTORY,
): string[] {
  const clean = text.trim();
  if (!clean) return [...history];
  if (history.length > 0 && history[history.length - 1] === clean) {
    return [...history];
  }
  const next = [...history, clean];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

export function getCachedPromptHistory(scopeKey = "global"): string[] {
  return [...(historyCache.get(scopeKey) ?? [])];
}

export async function loadPromptHistory(scopeKey = "global"): Promise<string[]> {
  if (historyCache.has(scopeKey)) {
    return [...(historyCache.get(scopeKey) ?? [])];
  }
  try {
    const raw = await Storage.getItem(storageHistoryKey(scopeKey));
    if (!raw) {
      historyCache.set(scopeKey, []);
      return [];
    }
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const cleaned = parsed
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .slice(-MAX_PROMPT_HISTORY);
      historyCache.set(scopeKey, cleaned);
      return [...cleaned];
    }
  } catch {
    // Ignore corrupt persisted history.
  }
  historyCache.set(scopeKey, []);
  return [];
}

export async function recordSentPrompt(text: string, scopeKey = "global"): Promise<string[]> {
  const current = historyCache.get(scopeKey) ?? (await loadPromptHistory(scopeKey));
  const next = pushPromptHistory(current, text, MAX_PROMPT_HISTORY);
  historyCache.set(scopeKey, next);
  try {
    await Storage.setItem(storageHistoryKey(scopeKey), JSON.stringify(next));
  } catch {
    // Ignore storage write failure in headless environments.
  }
  return [...next];
}

/* ── First-Line / Last-Line Caret & History Navigation State Machine ──── */

export function isCaretOnFirstLine(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): boolean {
  if (selectionStart !== selectionEnd) return false;
  const clamped = Math.max(0, Math.min(text.length, selectionStart));
  return !text.slice(0, clamped).includes("\n");
}

export function isCaretOnLastLine(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): boolean {
  if (selectionStart !== selectionEnd) return false;
  const clamped = Math.max(0, Math.min(text.length, selectionStart));
  return !text.slice(clamped).includes("\n");
}

export interface PromptHistoryNavState {
  history: readonly string[];
  /** `-1` when editing live draft; `0..history.length - 1` when browsing history. */
  cursor: number;
  stashedDraft: string;
  currentText: string;
}

export interface PromptHistoryNavResult {
  nextText: string;
  cursor: number;
  stashedDraft: string;
  changed: boolean;
}

export function navigatePromptHistory(
  state: PromptHistoryNavState,
  direction: "up" | "down",
): PromptHistoryNavResult {
  const { history, cursor, stashedDraft, currentText } = state;
  if (history.length === 0) {
    return { nextText: currentText, cursor, stashedDraft, changed: false };
  }

  if (direction === "up") {
    if (cursor === -1) {
      const nextCursor = history.length - 1;
      return {
        nextText: history[nextCursor],
        cursor: nextCursor,
        stashedDraft: currentText,
        changed: true,
      };
    }
    if (cursor > 0) {
      const nextCursor = cursor - 1;
      return {
        nextText: history[nextCursor],
        cursor: nextCursor,
        stashedDraft,
        changed: true,
      };
    }
    return { nextText: currentText, cursor, stashedDraft, changed: false };
  }

  // direction === "down"
  if (cursor === -1) {
    return { nextText: currentText, cursor: -1, stashedDraft, changed: false };
  }
  if (cursor < history.length - 1) {
    const nextCursor = cursor + 1;
    return {
      nextText: history[nextCursor],
      cursor: nextCursor,
      stashedDraft,
      changed: true,
    };
  }
  // Exited bottom of history -> restore stashed draft
  return {
    nextText: stashedDraft,
    cursor: -1,
    stashedDraft: "",
    changed: true,
  };
}

/* ── Model Favorites (Pinned) & Recent Persistence (ZC-15) ────────────── */

function parseStringArrayJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item.trim() && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function getCachedPinnedModelIds(): string[] {
  return [...pinnedModelsCache];
}

export function getCachedRecentModelIds(): string[] {
  return [...recentModelsCache];
}

export async function loadPinnedModelIds(): Promise<string[]> {
  if (pinnedLoaded) return [...pinnedModelsCache];
  try {
    const raw = await Storage.getItem(PINNED_MODELS_KEY);
    pinnedModelsCache = parseStringArrayJson(raw);
    pinnedLoaded = true;
  } catch {
    pinnedLoaded = true;
  }
  return [...pinnedModelsCache];
}

export async function togglePinnedModelId(modelId: string): Promise<string[]> {
  const clean = modelId.trim();
  if (!clean) return [...pinnedModelsCache];
  if (!pinnedLoaded) await loadPinnedModelIds();
  const exists = pinnedModelsCache.includes(clean);
  pinnedModelsCache = exists
    ? pinnedModelsCache.filter((id) => id !== clean)
    : [clean, ...pinnedModelsCache];
  try {
    await Storage.setItem(PINNED_MODELS_KEY, JSON.stringify(pinnedModelsCache));
  } catch {
    // Ignore storage write errors in headless mode.
  }
  return [...pinnedModelsCache];
}

export async function loadRecentModelIds(): Promise<string[]> {
  if (recentLoaded) return [...recentModelsCache];
  try {
    const raw = await Storage.getItem(RECENT_MODELS_KEY);
    recentModelsCache = parseStringArrayJson(raw).slice(0, MAX_RECENT_MODELS);
    recentLoaded = true;
  } catch {
    recentLoaded = true;
  }
  return [...recentModelsCache];
}

export async function recordRecentModelId(modelId: string): Promise<string[]> {
  const clean = modelId.trim();
  if (!clean) return [...recentModelsCache];
  if (!recentLoaded) await loadRecentModelIds();
  recentModelsCache = [clean, ...recentModelsCache.filter((id) => id !== clean)].slice(
    0,
    MAX_RECENT_MODELS,
  );
  try {
    await Storage.setItem(RECENT_MODELS_KEY, JSON.stringify(recentModelsCache));
  } catch {
    // Ignore storage write errors in headless mode.
  }
  return [...recentModelsCache];
}

/* ── Three-State Composer Auto-Focus Policy (ZC-06) ───────────────────── */

export type ComposerAutoFocusDecision = "focus-now" | "defer" | "skip";

export function resolveComposerAutoFocus(opts: {
  hasOpenDialog?: boolean;
  hasOpenPopover?: boolean;
  focusInsideOtherEditable?: boolean;
}): ComposerAutoFocusDecision {
  if (opts.hasOpenDialog) return "skip";
  if (opts.hasOpenPopover) return "defer";
  if (opts.focusInsideOtherEditable) return "skip";
  return "focus-now";
}

/** Clears all in-memory caches and pending timers (test-only helper). */
export function clearComposerDraftStoreForTest(): void {
  for (const timer of draftTimers.values()) {
    clearTimeout(timer);
  }
  draftTimers.clear();
  draftCache.clear();
  historyCache.clear();
  pinnedModelsCache = [];
  recentModelsCache = [];
  pinnedLoaded = false;
  recentLoaded = false;
}

/* ── Shared Composer Interface Contracts ──────────────────────────────── */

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

/** Registers the 3 composer Escape layers (POPOVER -> INLINE_EDIT -> STREAM_ABORT) and returns cleanup. */
export function bindComposerEscapeLayers(opts: {
  register: (priority: number, handler: () => boolean | void) => () => void;
  priorities: { POPOVER: number; INLINE_EDIT: number; STREAM_ABORT: number };
  closePopovers: () => boolean;
  cancelInlineEdit: () => boolean;
  abortStream: () => boolean;
}): () => void {
  const unregPop = opts.register(opts.priorities.POPOVER, opts.closePopovers);
  const unregEdit = opts.register(opts.priorities.INLINE_EDIT, opts.cancelInlineEdit);
  const unregStream = opts.register(opts.priorities.STREAM_ABORT, opts.abortStream);
  return () => {
    unregPop();
    unregEdit();
    unregStream();
  };
}
