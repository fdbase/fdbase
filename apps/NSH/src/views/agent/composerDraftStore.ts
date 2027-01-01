/**
 * composerDraftStore — Per-conversation draft persistence (250ms throttle),
 * deduplicated prompt history (last 30 entries) with `↑`/`↓` `stashedDraft` recall,
 * 3-state composer auto-focus policy (`focus-now | defer | skip`),
 * Space-scoped model/effort persistence with deleted-model self-heal, and pinned model favorites.
 *
 * Covers ZC-06 and ZC-15 persistence/focus invariants.
 */
import { Storage } from "nsh";
import type { GatewayModelItem, ReasoningEffortLevel } from "../../lib/types";

export const COMPOSER_DRAFTS_STORAGE_KEY = "fdbase.composer.drafts.v2";
export const COMPOSER_HISTORY_STORAGE_KEY = "fdbase.composer.history.v1";
export const SPACE_MODEL_PREFS_STORAGE_KEY = "fdbase.composer.spaceModelPrefs.v1";
export const PINNED_MODELS_STORAGE_KEY = "fdbase.composer.pinnedModels.v1";

export const DRAFT_PERSIST_THROTTLE_MS = 250;
export const MAX_PERSISTED_COMPOSER_DRAFTS = 60;
export const MAX_PROMPT_HISTORY_ENTRIES = 30;

const VALID_EFFORTS: ReadonlySet<string> = new Set<ReasoningEffortLevel>([
  "off",
  "low",
  "medium",
  "high",
  "auto",
]);

/* ── 1. Per-Conversation Drafts (250ms Throttle + LRU) ────────────────── */

interface DraftStoreRecord {
  key: string;
  text: string;
  updatedAt: number;
}

const draftCache = new Map<string, DraftStoreRecord>();
let promptHistoryCache: string[] = [];
let hydrated = false;
let hydratePromise: Promise<void> | null = null;
let draftFlushTimer: ReturnType<typeof setTimeout> | null = null;
let draftDirty = false;

function normalizeDraftKey(raw?: string | null): string {
  return (raw ?? "").trim();
}

function serializeDraftCache(): string {
  const ordered = Array.from(draftCache.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_PERSISTED_COMPOSER_DRAFTS);
  return JSON.stringify(ordered);
}

async function persistDraftsNow(): Promise<void> {
  if (draftFlushTimer !== null) {
    clearTimeout(draftFlushTimer);
    draftFlushTimer = null;
  }
  draftDirty = false;
  try {
    await Storage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, serializeDraftCache());
  } catch {
    // Ignore storage quota or headless teardown errors cleanly.
  }
}

function scheduleDraftPersist(): void {
  draftDirty = true;
  if (draftFlushTimer !== null) return;
  draftFlushTimer = setTimeout(() => {
    draftFlushTimer = null;
    if (draftDirty) {
      void persistDraftsNow();
    }
  }, DRAFT_PERSIST_THROTTLE_MS);
}

/** Hydrates per-conversation drafts and prompt history from NSH `Storage` (idempotent). */
export async function hydrateComposerDraftStore(): Promise<void> {
  if (hydrated) return;
  if (hydratePromise) return hydratePromise;

  hydratePromise = (async () => {
    const [rawDrafts, rawHistory] = await Promise.all([
      Storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY).catch(() => null),
      Storage.getItem(COMPOSER_HISTORY_STORAGE_KEY).catch(() => null),
    ]);

    if (rawDrafts) {
      try {
        const parsed = JSON.parse(rawDrafts) as unknown;
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (!entry || typeof entry !== "object") continue;
            const rec = entry as Partial<DraftStoreRecord>;
            const key = normalizeDraftKey(rec.key);
            if (!key || typeof rec.text !== "string" || !rec.text.trim()) continue;
            if (!draftCache.has(key)) {
              draftCache.set(key, {
                key,
                text: rec.text,
                updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
              });
            }
          }
        }
      } catch {
        // Tolerate corrupted JSON gracefully.
      }
    }

    if (rawHistory && promptHistoryCache.length === 0) {
      try {
        const parsed = JSON.parse(rawHistory) as unknown;
        if (Array.isArray(parsed)) {
          const deduped: string[] = [];
          for (const item of parsed) {
            if (typeof item !== "string") continue;
            const clean = item.trim();
            if (!clean) continue;
            const existingIdx = deduped.indexOf(clean);
            if (existingIdx >= 0) deduped.splice(existingIdx, 1);
            deduped.push(clean);
          }
          promptHistoryCache = deduped.slice(-MAX_PROMPT_HISTORY_ENTRIES);
        }
      } catch {
        // Tolerate corrupted JSON gracefully.
      }
    }

    hydrated = true;
  })();

  return hydratePromise;
}

/** Synchronous cache lookup for a conversation draft. */
export function getComposerDraft(conversationKey: string): string {
  const key = normalizeDraftKey(conversationKey);
  if (!key) return "";
  return draftCache.get(key)?.text ?? "";
}

/** Async lookup ensuring storage hydration before returning the draft. */
export async function readComposerDraft(conversationKey: string): Promise<string> {
  await hydrateComposerDraftStore();
  return getComposerDraft(conversationKey);
}

/**
 * Saves a per-conversation draft in memory immediately and persists to `Storage`
 * using a 250ms throttle (or immediately when `opts.immediate === true`).
 */
export function setComposerDraft(
  conversationKey: string,
  text: string,
  opts?: { immediate?: boolean },
): void {
  const key = normalizeDraftKey(conversationKey);
  if (!key) return;

  if (!text.trim()) {
    draftCache.delete(key);
  } else {
    draftCache.set(key, { key, text, updatedAt: Date.now() });
    if (draftCache.size > MAX_PERSISTED_COMPOSER_DRAFTS) {
      let oldestKey: string | null = null;
      let oldestTs = Infinity;
      for (const [k, v] of draftCache.entries()) {
        if (v.updatedAt < oldestTs) {
          oldestTs = v.updatedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) draftCache.delete(oldestKey);
    }
  }

  if (opts?.immediate) {
    void persistDraftsNow();
  } else {
    scheduleDraftPersist();
  }
}

export function clearComposerDraft(
  conversationKey: string,
  opts?: { immediate?: boolean },
): void {
  setComposerDraft(conversationKey, "", opts);
}

/** Flushes any pending throttled draft writes immediately. */
export async function flushComposerDrafts(): Promise<void> {
  if (draftDirty || draftFlushTimer !== null) {
    await persistDraftsNow();
  }
}

/* ── 2. Prompt History (Last 30 Deduplicated Entries) & ↑/↓ Recall ─────── */

export function getPromptHistory(): readonly string[] {
  return promptHistoryCache;
}

/** Appends a sent prompt to history, deduplicating prior/adjacent occurrences and capping at 30. */
export function pushPromptHistory(prompt: string): string[] {
  const clean = prompt.trim();
  if (!clean) return [...promptHistoryCache];
  const next = promptHistoryCache.filter((item) => item !== clean);
  next.push(clean);
  promptHistoryCache = next.slice(-MAX_PROMPT_HISTORY_ENTRIES);
  void Storage.setItem(
    COMPOSER_HISTORY_STORAGE_KEY,
    JSON.stringify(promptHistoryCache),
  ).catch(() => undefined);
  return [...promptHistoryCache];
}

export async function clearPromptHistory(): Promise<void> {
  promptHistoryCache = [];
  await Storage.setItem(COMPOSER_HISTORY_STORAGE_KEY, "[]").catch(() => undefined);
}

/** Resets in-memory draft & history caches (intended for isolated unit tests). */
export function resetComposerDraftStoreForTest(): void {
  if (draftFlushTimer !== null) {
    clearTimeout(draftFlushTimer);
    draftFlushTimer = null;
  }
  draftDirty = false;
  draftCache.clear();
  promptHistoryCache = [];
  hydrated = false;
  hydratePromise = null;
}

export interface ComposerSelectionRange {
  start: number;
  end: number;
}

export interface PromptHistoryNavState {
  /** `-1` = live draft; `0` = most recent prompt; `N-1` = oldest prompt. */
  cursor: number;
  /** Original unsent draft saved when stepping up into history. */
  stashedDraft: string | null;
}

export function createPromptHistoryNavState(): PromptHistoryNavState {
  return { cursor: -1, stashedDraft: null };
}

/** Returns `true` when selection is collapsed and the caret sits on the first line (or input is empty). */
export function isCaretOnFirstLine(
  text: string,
  selection: ComposerSelectionRange,
): boolean {
  if (selection.start !== selection.end) return false;
  if (text.length === 0) return true;
  const clamped = Math.max(0, Math.min(selection.start, text.length));
  return !text.slice(0, clamped).includes("\n");
}

/** Returns `true` when selection is collapsed and the caret sits on the last line (or input is empty). */
export function isCaretOnLastLine(
  text: string,
  selection: ComposerSelectionRange,
): boolean {
  if (selection.start !== selection.end) return false;
  if (text.length === 0) return true;
  const clamped = Math.max(0, Math.min(selection.start, text.length));
  return !text.slice(clamped).includes("\n");
}

/** Determines whether `↑` / `↓` should step through prompt history instead of moving caret across lines. */
export function shouldRecallHistoryOnArrow(
  direction: "up" | "down",
  text: string,
  selection: ComposerSelectionRange,
  nav: PromptHistoryNavState,
  historyLength: number,
): boolean {
  if (historyLength <= 0) return false;
  if (selection.start !== selection.end) return false;
  if (direction === "up") {
    return text.length === 0 || isCaretOnFirstLine(text, selection);
  }
  return nav.cursor >= 0 && isCaretOnLastLine(text, selection);
}

/**
 * Steps prompt history up or down, preserving `stashedDraft` on entry and restoring it
 * when stepping back down past the newest history item.
 */
export function stepPromptHistory(
  direction: "up" | "down",
  currentText: string,
  history: readonly string[],
  nav: PromptHistoryNavState,
): { nextText: string; nextNav: PromptHistoryNavState; changed: boolean } {
  if (history.length === 0) {
    return { nextText: currentText, nextNav: nav, changed: false };
  }

  if (direction === "up") {
    if (nav.cursor === -1) {
      const nextText = history[history.length - 1];
      return {
        nextText,
        nextNav: { cursor: 0, stashedDraft: currentText },
        changed: true,
      };
    }
    const nextCursor = Math.min(history.length - 1, nav.cursor + 1);
    if (nextCursor === nav.cursor) {
      return { nextText: currentText, nextNav: nav, changed: false };
    }
    const nextText = history[history.length - 1 - nextCursor];
    return {
      nextText,
      nextNav: { cursor: nextCursor, stashedDraft: nav.stashedDraft },
      changed: true,
    };
  }

  // direction === "down"
  if (nav.cursor < 0) {
    return { nextText: currentText, nextNav: nav, changed: false };
  }
  if (nav.cursor === 0) {
    const restored = nav.stashedDraft ?? "";
    return {
      nextText: restored,
      nextNav: { cursor: -1, stashedDraft: null },
      changed: true,
    };
  }
  const nextCursor = nav.cursor - 1;
  const nextText = history[history.length - 1 - nextCursor];
  return {
    nextText,
    nextNav: { cursor: nextCursor, stashedDraft: nav.stashedDraft },
    changed: true,
  };
}

/* ── 3. Three-State Composer Auto-Focus Policy (`focus-now|defer|skip`) ─ */

export type ComposerAutoFocusDecision = "focus-now" | "defer" | "skip";

export interface ComposerAutoFocusContext {
  hasBlockingModal: boolean;
  hasActivePopover: boolean;
  inputMounted: boolean;
  windowFocused: boolean;
  otherEditableFocused?: boolean;
}

/**
 * Computes the ZC-06 3-state composer auto-focus decision:
 * - `"skip"`: window unfocused, another editable field holds focus, or a blocking modal/popover is open
 * - `"defer"`: input node not yet mounted (retry next frame)
 * - `"focus-now"`: safe to focus and restore caret immediately
 */
export function resolveComposerAutoFocus(
  ctx: ComposerAutoFocusContext,
): ComposerAutoFocusDecision {
  if (!ctx.windowFocused) return "skip";
  if (ctx.hasBlockingModal || ctx.hasActivePopover) return "skip";
  if (ctx.otherEditableFocused) return "skip";
  if (!ctx.inputMounted) return "defer";
  return "focus-now";
}

/* ── 4. Space-Scoped Model/Effort Persistence & Deleted-Model Self-Heal ─ */

export interface SpaceModelPref {
  modelId: string | null;
  engineId?: string | null;
  effort?: ReasoningEffortLevel | null;
  updatedAt: number;
}

type SpaceModelPrefMap = Record<string, SpaceModelPref>;

async function readSpaceModelPrefMap(): Promise<SpaceModelPrefMap> {
  try {
    const raw = await Storage.getItem(SPACE_MODEL_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as SpaceModelPrefMap;
  } catch {
    return {};
  }
}

export async function readSpaceModelPref(spaceId: string): Promise<SpaceModelPref | null> {
  const key = spaceId.trim();
  if (!key) return null;
  const map = await readSpaceModelPrefMap();
  const entry = map[key];
  if (!entry || typeof entry !== "object") return null;
  return {
    modelId: typeof entry.modelId === "string" && entry.modelId.trim() ? entry.modelId.trim() : null,
    engineId: typeof entry.engineId === "string" && entry.engineId.trim() ? entry.engineId.trim() : null,
    effort:
      typeof entry.effort === "string" && VALID_EFFORTS.has(entry.effort)
        ? (entry.effort as ReasoningEffortLevel)
        : null,
    updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
  };
}

export async function writeSpaceModelPref(
  spaceId: string,
  patch: Partial<Omit<SpaceModelPref, "updatedAt">>,
): Promise<SpaceModelPref | null> {
  const key = spaceId.trim();
  if (!key) return null;
  const map = await readSpaceModelPrefMap();
  const prev = map[key] ?? { modelId: null, engineId: null, effort: null, updatedAt: Date.now() };
  const next: SpaceModelPref = {
    modelId: patch.modelId !== undefined ? patch.modelId : prev.modelId,
    engineId: patch.engineId !== undefined ? patch.engineId : prev.engineId,
    effort: patch.effort !== undefined ? patch.effort : prev.effort,
    updatedAt: Date.now(),
  };
  map[key] = next;
  await Storage.setItem(SPACE_MODEL_PREFS_STORAGE_KEY, JSON.stringify(map)).catch(() => undefined);
  return next;
}

/**
 * Self-heals a persisted Space model ID when the previously chosen model has been removed
 * or disabled on the gateway: returns the matching model if still present, otherwise falls back
 * to the gateway default model (or first available model), flagging `healed: true`.
 */
export function resolveSelfHealedSpaceModel(
  savedModelId: string | null | undefined,
  models: readonly GatewayModelItem[],
): { model: GatewayModelItem | null; healed: boolean } {
  if (models.length === 0) {
    return { model: null, healed: Boolean(savedModelId) };
  }
  const clean = (savedModelId ?? "").trim();
  if (clean) {
    const exact = models.find((m) => m.id === clean);
    if (exact) return { model: exact, healed: false };
  }
  const fallback = models.find((m) => m.is_default) ?? models[0] ?? null;
  return { model: fallback, healed: Boolean(clean) };
}

/* ── 5. Pinned Favorite Models Persistence (ZC-15) ────────────────────── */

export async function readPinnedModelIds(): Promise<string[]> {
  try {
    const raw = await Storage.getItem(PINNED_MODELS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const id = item.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function writePinnedModelIds(ids: readonly string[]): Promise<string[]> {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      clean.push(id);
    }
  }
  await Storage.setItem(PINNED_MODELS_STORAGE_KEY, JSON.stringify(clean)).catch(() => undefined);
  return clean;
}

export function togglePinnedModelId(current: readonly string[], modelId: string): string[] {
  const id = modelId.trim();
  if (!id) return [...current];
  if (current.includes(id)) {
    return current.filter((item) => item !== id);
  }
  return [id, ...current];
}
