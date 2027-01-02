/**
 * Global UI Font Preset engine for FDBase Web.
 *
 * Self-hosts all official Tone UI CJK font presets locally under `/fonts/`
 * (zero external CDN / zero hotlinking) using frequency-clustered WOFF2
 * unicode-range slices with `font-display: swap`, so unused presets incur
 * zero network fetch until selected.
 */

export type UiFontPreset = 'harmony' | 'oppo' | 'misans' | 'system';

export const UI_FONT_PRESET_STORAGE_KEY = 'fdbase_ui_font_preset';
export const UI_FONT_CSS_VAR = '--font';
export const UI_FONT_SANS_CSS_VAR = '--font-sans';
export const UI_FONT_PRESET_DEFAULT: UiFontPreset = 'harmony';

export const UI_FONT_PRESET_STACKS: Readonly<Record<UiFontPreset, string>> = {
  harmony:
    "'Tone CJK Punct Harmony', 'Tone Sans', 'Tone CJK Harmony', 'HarmonyOS Sans SC', 'HarmonyOS Sans', 'Inter Variable', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', sans-serif",
  oppo:
    "'Tone CJK Punct OPPO', 'Tone Sans', 'Tone CJK OPPO', 'OPPO Sans 4.0', 'OPPO Sans', 'Inter Variable', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', sans-serif",
  misans:
    "'Tone CJK Punct Web', 'Tone Sans', 'Tone CJK Sans', 'Inter Variable', 'MiSans VF', 'MiSans', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', sans-serif",
  system:
    "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', sans-serif",
};

export interface UiFontPresetOption {
  readonly value: UiFontPreset;
  readonly label: string;
  readonly subtitle: string;
  readonly specimen: string;
  readonly fontStack: string;
}

export const UI_FONT_PRESET_OPTIONS: readonly UiFontPresetOption[] = [
  {
    value: 'harmony',
    label: 'HarmonyOS Sans',
    subtitle: '默认 · 清晰克制',
    specimen: 'Aa 永',
    fontStack: UI_FONT_PRESET_STACKS.harmony,
  },
  {
    value: 'oppo',
    label: 'OPPO Sans 4.0',
    subtitle: '现代简洁 · 通透易读',
    specimen: 'Aa 永',
    fontStack: UI_FONT_PRESET_STACKS.oppo,
  },
  {
    value: 'misans',
    label: 'MiSans VF',
    subtitle: '小米黑体 · 清晰均衡',
    specimen: 'Aa 永',
    fontStack: UI_FONT_PRESET_STACKS.misans,
  },
  {
    value: 'system',
    label: '系统原生',
    subtitle: 'PingFang / SF Pro',
    specimen: 'Aa 永',
    fontStack: UI_FONT_PRESET_STACKS.system,
  },
];

type UiFontPresetListener = (preset: UiFontPreset) => void;

const listeners = new Set<UiFontPresetListener>();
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

/** Normalizes any raw input into a valid `UiFontPreset`, transparently migrating `"bundled"` → `"harmony"`. */
export function sanitizeUiFontPreset(raw: unknown): UiFontPreset {
  if (typeof raw !== 'string') return UI_FONT_PRESET_DEFAULT;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'bundled' || normalized === 'harmony') return 'harmony';
  if (normalized === 'misans') return 'misans';
  if (normalized === 'oppo') return 'oppo';
  if (normalized === 'system') return 'system';
  return UI_FONT_PRESET_DEFAULT;
}

export function isDefaultUiFontPreset(preset: UiFontPreset): boolean {
  return sanitizeUiFontPreset(preset) === UI_FONT_PRESET_DEFAULT;
}

export function resolveUiFontStack(preset: UiFontPreset | string): string {
  return UI_FONT_PRESET_STACKS[sanitizeUiFontPreset(preset)];
}

export function readStoredUiFontPreset(
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
): UiFontPreset {
  if (!storage) return UI_FONT_PRESET_DEFAULT;
  try {
    return sanitizeUiFontPreset(storage.getItem(UI_FONT_PRESET_STORAGE_KEY));
  } catch {
    return UI_FONT_PRESET_DEFAULT;
  }
}

export function writeStoredUiFontPreset(
  preset: UiFontPreset,
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
): UiFontPreset {
  const sanitized = sanitizeUiFontPreset(preset);
  if (!storage) return sanitized;
  try {
    storage.setItem(UI_FONT_PRESET_STORAGE_KEY, sanitized);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
  return sanitized;
}

/** Applies `--font` and `--font-sans` on `:root` (`document.documentElement`). */
export function applyUiFontPreset(
  preset: UiFontPreset,
  doc: Document | null = getDefaultDocument(),
): UiFontPreset {
  const sanitized = sanitizeUiFontPreset(preset);
  const root = doc?.documentElement;
  if (!root?.style) return sanitized;
  const stack = resolveUiFontStack(sanitized);
  if (typeof root.style.setProperty === 'function') {
    root.style.setProperty(UI_FONT_CSS_VAR, stack);
    root.style.setProperty(UI_FONT_SANS_CSS_VAR, stack);
  } else {
    const styleRec = root.style as unknown as Record<string, string>;
    styleRec[UI_FONT_CSS_VAR] = stack;
    styleRec[UI_FONT_SANS_CSS_VAR] = stack;
  }
  if (typeof root.setAttribute === 'function') {
    root.setAttribute('data-font-preset', sanitized);
  }
  return sanitized;
}

function notifyListeners(preset: UiFontPreset): void {
  for (const listener of listeners) {
    listener(preset);
  }
}

function handleWindowStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== UI_FONT_PRESET_STORAGE_KEY) {
    return;
  }
  const next =
    event.key === null
      ? UI_FONT_PRESET_DEFAULT
      : sanitizeUiFontPreset(event.newValue);
  applyUiFontPreset(next);
  notifyListeners(next);
}

/** Attaches a singleton cross-tab `storage` listener so font changes sync across tabs immediately. */
export function ensureUiFontPresetCrossTabSync(): void {
  if (storageListenerAttached || typeof window === 'undefined') return;
  if (typeof window.addEventListener !== 'function') return;
  window.addEventListener('storage', handleWindowStorageEvent);
  storageListenerAttached = true;
}

/** Detaches cross-tab sync listener (primarily for isolated test cleanup). */
export function teardownUiFontPresetCrossTabSync(): void {
  if (!storageListenerAttached || typeof window === 'undefined') return;
  if (typeof window.removeEventListener === 'function') {
    window.removeEventListener('storage', handleWindowStorageEvent);
  }
  storageListenerAttached = false;
}

/** Restores persisted UI font preset early on boot and enables cross-tab synchronization. */
export function restoreUiFontPreset(
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
  doc: Document | null = getDefaultDocument(),
): UiFontPreset {
  const restored = readStoredUiFontPreset(storage);
  applyUiFontPreset(restored, doc);
  ensureUiFontPresetCrossTabSync();
  return restored;
}

/** Persists, applies to DOM, and broadcasts a new global UI font preset. */
export function setUiFontPreset(
  preset: UiFontPreset,
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
  doc: Document | null = getDefaultDocument(),
): UiFontPreset {
  const sanitized = writeStoredUiFontPreset(preset, storage);
  applyUiFontPreset(sanitized, doc);
  notifyListeners(sanitized);
  return sanitized;
}

/** Resets global UI font preset back to HarmonyOS Sans default. */
export function resetUiFontPreset(
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
  doc: Document | null = getDefaultDocument(),
): UiFontPreset {
  return setUiFontPreset(UI_FONT_PRESET_DEFAULT, storage, doc);
}

/** Subscribes to same-tab and cross-tab UI font preset changes. */
export function subscribeUiFontPreset(
  listener: UiFontPresetListener,
): () => void {
  ensureUiFontPresetCrossTabSync();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
