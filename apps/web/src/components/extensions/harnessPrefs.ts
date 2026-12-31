/**
 * Local Harness Plugin Preferences (`localStorage` + live window event).
 * Shared contract with ChatCanvas and BotsMatrixView so toggling a local
 * harness or changing the default engine in Extensions Center takes effect
 * immediately across the workbench.
 */

export const LOCAL_HARNESS_PREFS_STORAGE_KEY = 'fdbase.localHarnessPrefs.v1';
export const HARNESS_PREFS_CHANGED_EVENT = 'fdbase:harness-prefs-changed';

export interface LocalHarnessPrefs {
  readonly disabledIds: readonly string[];
  readonly defaultEngineId: string | null;
}

const DEFAULT_PREFS: LocalHarnessPrefs = {
  disabledIds: [],
  defaultEngineId: null,
};

function sanitizePrefs(raw: unknown): LocalHarnessPrefs {
  if (!raw || typeof raw !== 'object') return DEFAULT_PREFS;
  const rec = raw as Record<string, unknown>;
  const disabledSet = new Set<string>();
  if (Array.isArray(rec.disabledIds)) {
    for (const item of rec.disabledIds) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed) disabledSet.add(trimmed);
      }
    }
  }
  const rawDefault =
    typeof rec.defaultEngineId === 'string' ? rec.defaultEngineId.trim() : '';
  const defaultEngineId =
    rawDefault && !disabledSet.has(rawDefault) ? rawDefault : null;
  return {
    disabledIds: [...disabledSet],
    defaultEngineId,
  };
}

export function readHarnessPrefs(): LocalHarnessPrefs {
  if (typeof window === 'undefined') return DEFAULT_PREFS;
  try {
    const raw = window.localStorage.getItem(LOCAL_HARNESS_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    return sanitizePrefs(JSON.parse(raw));
  } catch {
    return DEFAULT_PREFS;
  }
}

export function writeHarnessPrefs(next: LocalHarnessPrefs): LocalHarnessPrefs {
  const clean = sanitizePrefs(next);
  if (typeof window === 'undefined') return clean;
  try {
    window.localStorage.setItem(
      LOCAL_HARNESS_PREFS_STORAGE_KEY,
      JSON.stringify(clean),
    );
  } catch {
    // Ignore storage quota or private-mode errors gracefully.
  }
  window.dispatchEvent(
    new CustomEvent<LocalHarnessPrefs>(HARNESS_PREFS_CHANGED_EVENT, {
      detail: clean,
    }),
  );
  return clean;
}

export function isHarnessEnabled(
  prefs: LocalHarnessPrefs,
  engineId: string,
): boolean {
  return !prefs.disabledIds.includes(engineId);
}

export function setHarnessEnabled(
  engineId: string,
  enabled: boolean,
): LocalHarnessPrefs {
  const trimmed = engineId.trim();
  if (!trimmed) return readHarnessPrefs();
  const current = readHarnessPrefs();
  const nextDisabled = new Set(current.disabledIds);
  if (enabled) {
    nextDisabled.delete(trimmed);
  } else {
    nextDisabled.add(trimmed);
  }
  const nextDefault =
    !enabled && current.defaultEngineId === trimmed
      ? null
      : current.defaultEngineId;
  return writeHarnessPrefs({
    disabledIds: [...nextDisabled],
    defaultEngineId: nextDefault,
  });
}

export function setDefaultHarnessEngine(
  engineId: string | null,
): LocalHarnessPrefs {
  const current = readHarnessPrefs();
  const trimmed = engineId?.trim() || null;
  if (!trimmed) {
    return writeHarnessPrefs({
      disabledIds: current.disabledIds,
      defaultEngineId: null,
    });
  }
  const nextDisabled = current.disabledIds.filter((id) => id !== trimmed);
  return writeHarnessPrefs({
    disabledIds: nextDisabled,
    defaultEngineId: trimmed,
  });
}

export function subscribeHarnessPrefs(
  listener: (prefs: LocalHarnessPrefs) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const onCustom = (event: Event) => {
    const detail = (event as CustomEvent<LocalHarnessPrefs>).detail;
    listener(detail ? sanitizePrefs(detail) : readHarnessPrefs());
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === LOCAL_HARNESS_PREFS_STORAGE_KEY) {
      listener(readHarnessPrefs());
    }
  };
  window.addEventListener(HARNESS_PREFS_CHANGED_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(HARNESS_PREFS_CHANGED_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}
