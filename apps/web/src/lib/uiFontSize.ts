/**
 * Global UI Font Size engine for FDBase Web.
 *
 * Anchors the linear-offset type ramp on `--ui-font-size` (default 14px, range 12–20px)
 * via `document.documentElement.style.setProperty('--ui-font-size', ...)` without ever
 * mutating `html` root `font-size`, keeping `rem`-based icons, spacing, and radii stable.
 */

export const UI_FONT_SIZE_STORAGE_KEY = 'fdbase_ui_font_size';
export const UI_FONT_SIZE_CSS_VAR = '--ui-font-size';
export const UI_FONT_SIZE_DEFAULT = 14;
export const UI_FONT_SIZE_MIN = 12;
export const UI_FONT_SIZE_MAX = 20;
export const UI_FONT_SIZE_STEP = 1;

export interface UiFontSizePreset {
  readonly value: number;
  readonly label: string;
}

export const UI_FONT_SIZE_PRESETS: readonly UiFontSizePreset[] = [
  { value: 12, label: '紧凑' },
  { value: 14, label: '标准' },
  { value: 16, label: '舒适' },
  { value: 18, label: '大号' },
  { value: 20, label: '特大' },
];

type UiFontSizeListener = (size: number) => void;

const listeners = new Set<UiFontSizeListener>();
let storageListenerAttached = false;

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore restricted storage access.
  }
  return null;
}

function getDefaultDocument(): Document | null {
  return typeof document !== 'undefined' ? document : null;
}

/** Clamps and rounds any raw input into a valid integer UI font size in [12, 20]. */
export function sanitizeUiFontSize(raw: unknown): number {
  if (typeof raw === 'boolean' || raw === null || raw === undefined) {
    return UI_FONT_SIZE_DEFAULT;
  }
  let parsed: number;
  if (typeof raw === 'number') {
    parsed = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return UI_FONT_SIZE_DEFAULT;
    const match = trimmed.match(/^(-?\d+(?:\.\d+)?)(?:px)?$/i);
    if (!match) return UI_FONT_SIZE_DEFAULT;
    parsed = Number(match[1]);
  } else {
    return UI_FONT_SIZE_DEFAULT;
  }

  if (!Number.isFinite(parsed)) {
    return UI_FONT_SIZE_DEFAULT;
  }
  const rounded = Math.round(parsed);
  return Math.min(UI_FONT_SIZE_MAX, Math.max(UI_FONT_SIZE_MIN, rounded));
}

export function isDefaultUiFontSize(size: number): boolean {
  return sanitizeUiFontSize(size) === UI_FONT_SIZE_DEFAULT;
}

export function readStoredUiFontSize(
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
): number {
  if (!storage) return UI_FONT_SIZE_DEFAULT;
  try {
    const raw = storage.getItem(UI_FONT_SIZE_STORAGE_KEY);
    return sanitizeUiFontSize(raw);
  } catch {
    return UI_FONT_SIZE_DEFAULT;
  }
}

export function writeStoredUiFontSize(
  size: number,
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
): number {
  const sanitized = sanitizeUiFontSize(size);
  if (!storage) return sanitized;
  try {
    storage.setItem(UI_FONT_SIZE_STORAGE_KEY, String(sanitized));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
  return sanitized;
}

/**
 * Applies `--ui-font-size` on `:root` (`document.documentElement`) without touching
 * `documentElement.style.fontSize`.
 */
export function applyUiFontSize(
  size: number,
  doc: Document | null = getDefaultDocument(),
): number {
  const sanitized = sanitizeUiFontSize(size);
  const root = doc?.documentElement;
  if (!root?.style) return sanitized;
  const cssValue = `${sanitized}px`;
  if (typeof root.style.setProperty === 'function') {
    root.style.setProperty(UI_FONT_SIZE_CSS_VAR, cssValue);
  } else {
    (root.style as unknown as Record<string, string>)[UI_FONT_SIZE_CSS_VAR] =
      cssValue;
  }
  return sanitized;
}

function notifyListeners(size: number): void {
  for (const listener of listeners) {
    listener(size);
  }
}

function handleWindowStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== UI_FONT_SIZE_STORAGE_KEY) {
    return;
  }
  const next =
    event.key === null
      ? UI_FONT_SIZE_DEFAULT
      : sanitizeUiFontSize(event.newValue);
  applyUiFontSize(next);
  notifyListeners(next);
}

/** Attaches a singleton cross-tab `storage` listener so changes sync across tabs immediately. */
export function ensureUiFontSizeCrossTabSync(): void {
  if (storageListenerAttached || typeof window === 'undefined') return;
  if (typeof window.addEventListener !== 'function') return;
  window.addEventListener('storage', handleWindowStorageEvent);
  storageListenerAttached = true;
}

/** Detaches cross-tab sync listener (primarily for isolated test cleanup). */
export function teardownUiFontSizeCrossTabSync(): void {
  if (!storageListenerAttached || typeof window === 'undefined') return;
  if (typeof window.removeEventListener === 'function') {
    window.removeEventListener('storage', handleWindowStorageEvent);
  }
  storageListenerAttached = false;
}

/** Restores persisted UI font size early on boot and enables cross-tab synchronization. */
export function restoreUiFontSize(
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
  doc: Document | null = getDefaultDocument(),
): number {
  const restored = readStoredUiFontSize(storage);
  applyUiFontSize(restored, doc);
  ensureUiFontSizeCrossTabSync();
  return restored;
}

/** Persists, applies to DOM, and broadcasts a new global UI font size. */
export function setUiFontSize(
  size: number,
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
  doc: Document | null = getDefaultDocument(),
): number {
  const sanitized = writeStoredUiFontSize(size, storage);
  applyUiFontSize(sanitized, doc);
  notifyListeners(sanitized);
  return sanitized;
}

/** Resets global UI font size back to the 14px default. */
export function resetUiFontSize(
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
  doc: Document | null = getDefaultDocument(),
): number {
  return setUiFontSize(UI_FONT_SIZE_DEFAULT, storage, doc);
}

/** Subscribes to same-tab and cross-tab UI font size changes. */
export function subscribeUiFontSize(listener: UiFontSizeListener): () => void {
  ensureUiFontSizeCrossTabSync();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
