/* ==========================================================================
   Per-Conversation Draft Store & Prompt History Recall (ZCode Parity)
   Pure TypeScript with safe localStorage persistence and ArrowUp/ArrowDown
   history navigation with stashedDraft preservation.
   ========================================================================== */

export const COMPOSER_DRAFTS_STORAGE_KEY = 'fdbase.composer.drafts.v1';
export const COMPOSER_HISTORY_STORAGE_KEY = 'fdbase.composer.history.v1';
export const MAX_PROMPT_HISTORY = 30;
export const MAX_PERSISTED_DRAFTS = 50;
export const DRAFT_PERSIST_DEBOUNCE_MS = 220;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getSafeStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return (globalThis as { localStorage?: StorageLike }).localStorage ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

function readJsonFromStorage<T>(
  storage: StorageLike | null,
  key: string,
  fallback: T,
): T {
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJsonToStorage(
  storage: StorageLike | null,
  key: string,
  value: unknown,
): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore QuotaExceededError / private browsing / disabled storage failures.
  }
}

export function isCaretOnFirstLineCollapsed(
  value: string,
  selectionStart: number | null,
  selectionEnd: number | null,
): boolean {
  if (value.length === 0) return true;
  if (selectionStart === null || selectionEnd === null) return false;
  if (selectionStart !== selectionEnd) return false;
  return value.slice(0, selectionStart).indexOf('\n') === -1;
}

export function isCaretOnLastLineCollapsed(
  value: string,
  selectionStart: number | null,
  selectionEnd: number | null,
): boolean {
  if (value.length === 0) return true;
  if (selectionStart === null || selectionEnd === null) return false;
  if (selectionStart !== selectionEnd) return false;
  return value.slice(selectionStart).indexOf('\n') === -1;
}

export interface ComposerHistoryStoreOptions {
  readonly storage?: StorageLike | null;
  readonly debounceMs?: number;
  readonly maxHistory?: number;
  readonly maxDrafts?: number;
}

export class ComposerHistoryStore {
  private readonly storageOverride?: StorageLike | null;
  private readonly debounceMs: number;
  private readonly maxHistory: number;
  private readonly maxDrafts: number;
  private hydrated = false;
  private drafts = new Map<string, string>();
  private history: string[] = [];
  private draftFlushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ComposerHistoryStoreOptions = {}) {
    this.storageOverride = options.storage;
    this.debounceMs = options.debounceMs ?? DRAFT_PERSIST_DEBOUNCE_MS;
    this.maxHistory = options.maxHistory ?? MAX_PROMPT_HISTORY;
    this.maxDrafts = options.maxDrafts ?? MAX_PERSISTED_DRAFTS;
  }

  private get storage(): StorageLike | null {
    return getSafeStorage(this.storageOverride);
  }

  private ensureHydrated(): void {
    if (this.hydrated) return;
    this.hydrated = true;

    const rawDrafts = readJsonFromStorage<unknown>(
      this.storage,
      COMPOSER_DRAFTS_STORAGE_KEY,
      null,
    );
    if (rawDrafts && typeof rawDrafts === 'object' && !Array.isArray(rawDrafts)) {
      for (const [k, v] of Object.entries(rawDrafts as Record<string, unknown>)) {
        if (typeof v === 'string' && v.length > 0) {
          this.drafts.set(k, v);
        }
      }
    }

    const rawHistory = readJsonFromStorage<unknown>(
      this.storage,
      COMPOSER_HISTORY_STORAGE_KEY,
      null,
    );
    if (Array.isArray(rawHistory)) {
      const cleaned: string[] = [];
      for (const entry of rawHistory) {
        if (typeof entry !== 'string') continue;
        const trimmed = entry.trim();
        if (!trimmed) continue;
        if (cleaned[cleaned.length - 1] === trimmed) continue;
        cleaned.push(trimmed);
      }
      this.history = cleaned.slice(-this.maxHistory);
    }
  }

  private scheduleDraftPersist(): void {
    if (this.draftFlushTimer !== null) {
      clearTimeout(this.draftFlushTimer);
      this.draftFlushTimer = null;
    }
    if (this.debounceMs <= 0) {
      this.flushDrafts();
      return;
    }
    this.draftFlushTimer = setTimeout(() => {
      this.draftFlushTimer = null;
      this.flushDrafts();
    }, this.debounceMs);
  }

  flushDrafts(): void {
    if (this.draftFlushTimer !== null) {
      clearTimeout(this.draftFlushTimer);
      this.draftFlushTimer = null;
    }
    if (!this.hydrated) return;
    const obj: Record<string, string> = {};
    for (const [k, v] of this.drafts.entries()) {
      obj[k] = v;
    }
    writeJsonToStorage(this.storage, COMPOSER_DRAFTS_STORAGE_KEY, obj);
  }

  getDraft(key: string): string {
    if (!key) return '';
    this.ensureHydrated();
    return this.drafts.get(key) ?? '';
  }

  setDraft(key: string, value: string): void {
    if (!key) return;
    this.ensureHydrated();
    const prev = this.drafts.get(key) ?? '';
    if (prev === value) return;
    if (!value) {
      this.drafts.delete(key);
    } else {
      // Refresh insertion order so active conversations are kept under maxDrafts.
      this.drafts.delete(key);
      this.drafts.set(key, value);
      while (this.drafts.size > this.maxDrafts) {
        const oldestKey = this.drafts.keys().next().value;
        if (oldestKey === undefined) break;
        this.drafts.delete(oldestKey);
      }
    }
    this.scheduleDraftPersist();
  }

  clearDraft(key: string): void {
    if (!key) return;
    this.ensureHydrated();
    if (!this.drafts.has(key)) return;
    this.drafts.delete(key);
    this.flushDrafts();
  }

  getHistory(): readonly string[] {
    this.ensureHydrated();
    return this.history;
  }

  pushPrompt(rawPrompt: string): void {
    this.ensureHydrated();
    const trimmed = rawPrompt.trim();
    if (!trimmed) return;
    if (this.history[this.history.length - 1] === trimmed) {
      return;
    }
    this.history = [...this.history, trimmed].slice(-this.maxHistory);
    writeJsonToStorage(this.storage, COMPOSER_HISTORY_STORAGE_KEY, this.history);
  }

  reset(): void {
    if (this.draftFlushTimer !== null) {
      clearTimeout(this.draftFlushTimer);
      this.draftFlushTimer = null;
    }
    this.drafts.clear();
    this.history = [];
    this.hydrated = false;
  }
}

export interface HistoryNavStepResult {
  readonly value: string;
  readonly caret: number;
}

export interface PromptHistoryNavigator {
  isBrowsing(): boolean;
  getStashedDraft(): string;
  reset(): void;
  navigateUp(input: {
    readonly value: string;
    readonly selectionStart: number | null;
    readonly selectionEnd: number | null;
  }): HistoryNavStepResult | null;
  navigateDown(input: {
    readonly value: string;
    readonly selectionStart: number | null;
    readonly selectionEnd: number | null;
  }): HistoryNavStepResult | null;
}

export function createPromptHistoryNavigator(
  store: ComposerHistoryStore,
): PromptHistoryNavigator {
  let cursor = -1;
  let stashedDraft = '';

  return {
    isBrowsing() {
      return cursor !== -1;
    },
    getStashedDraft() {
      return stashedDraft;
    },
    reset() {
      cursor = -1;
      stashedDraft = '';
    },
    navigateUp({ value, selectionStart, selectionEnd }) {
      if (!isCaretOnFirstLineCollapsed(value, selectionStart, selectionEnd)) {
        return null;
      }
      const entries = store.getHistory();
      if (entries.length === 0) return null;

      if (cursor === -1) {
        stashedDraft = value;
        cursor = entries.length - 1;
      } else if (cursor > 0) {
        cursor -= 1;
      }
      const recalled = entries[cursor];
      return { value: recalled, caret: recalled.length };
    },
    navigateDown({ value, selectionStart, selectionEnd }) {
      if (cursor === -1) return null;
      const canStep =
        isCaretOnFirstLineCollapsed(value, selectionStart, selectionEnd) ||
        isCaretOnLastLineCollapsed(value, selectionStart, selectionEnd);
      if (!canStep) return null;

      const entries = store.getHistory();
      if (cursor < entries.length - 1) {
        cursor += 1;
        const recalled = entries[cursor];
        return { value: recalled, caret: recalled.length };
      }

      const restored = stashedDraft;
      cursor = -1;
      stashedDraft = '';
      return { value: restored, caret: restored.length };
    },
  };
}

export const sharedComposerHistoryStore = new ComposerHistoryStore();
