import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMiniDom, type MiniNode } from '../test/miniDom';
import {
  UI_FONT_CSS_VAR,
  UI_FONT_PRESET_DEFAULT,
  UI_FONT_PRESET_OPTIONS,
  UI_FONT_PRESET_STACKS,
  UI_FONT_PRESET_STORAGE_KEY,
  UI_FONT_SANS_CSS_VAR,
  type UiFontPreset,
  applyUiFontPreset,
  isDefaultUiFontPreset,
  readStoredUiFontPreset,
  resetUiFontPreset,
  resolveUiFontStack,
  restoreUiFontPreset,
  sanitizeUiFontPreset,
  setUiFontPreset,
  subscribeUiFontPreset,
  teardownUiFontPresetCrossTabSync,
  writeStoredUiFontPreset,
} from './uiFontPreset';
import { teardownUiFontSizeCrossTabSync } from './uiFontSize';

const NODE_FS_SPECIFIER = 'node:fs';
const { existsSync, readFileSync } = (await import(NODE_FS_SPECIFIER)) as {
  existsSync(path: URL): boolean;
  readFileSync(path: URL, encoding: 'utf8'): string;
};

vi.mock('../hooks/useSettings', () => ({
  useSettingsGeneral: () => ({
    theme: 'system',
    setTheme: vi.fn(),
    settings: {
      site_name: 'FDBase',
      default_theme: 'system',
      update_channel: 'stable',
      update_manifest_url: null,
    },
    form: {
      siteName: 'FDBase',
      defaultTheme: 'system',
      updateChannel: 'stable',
      manifestUrl: '',
    },
    phase: 'idle',
    feedback: { kind: 'none' },
    updateFormField: vi.fn(),
    handleSaveSettings: vi.fn(async () => {}),
  }),
}));

import { AppearanceSection } from '../views/settings/AppearanceSection';

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function collectText(node: MiniNode): string {
  if (node.nodeType === 3) return node.nodeValue ?? '';
  if (node.childNodes.length === 0) return node.textContent ?? '';
  return node.childNodes.map(collectText).join('');
}

function findAllNodes(
  root: MiniNode,
  predicate: (node: MiniNode) => boolean,
): MiniNode[] {
  const out: MiniNode[] = [];
  const walk = (n: MiniNode) => {
    if (predicate(n)) out.push(n);
    for (const child of n.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function getReactProps(node: MiniNode): Record<string, unknown> {
  const rec = node as unknown as Record<string, unknown>;
  const key = Object.keys(rec).find((k) => k.startsWith('__reactProps$'));
  return key ? (rec[key] as Record<string, unknown>) : {};
}

describe('uiFontPreset helper, self-hosted assets, persistence & cross-tab sync', () => {
  afterEach(() => {
    teardownUiFontPresetCrossTabSync();
    vi.restoreAllMocks();
  });

  it('sanitizes all 4 Tone UI presets and transparently migrates legacy bundled -> misans', () => {
    expect(UI_FONT_PRESET_OPTIONS.map((o) => o.value)).toEqual([
      'misans',
      'harmony',
      'oppo',
      'system',
    ]);
    expect(sanitizeUiFontPreset(undefined)).toBe(UI_FONT_PRESET_DEFAULT);
    expect(sanitizeUiFontPreset(null)).toBe(UI_FONT_PRESET_DEFAULT);
    expect(sanitizeUiFontPreset('')).toBe(UI_FONT_PRESET_DEFAULT);
    expect(sanitizeUiFontPreset('unknown')).toBe(UI_FONT_PRESET_DEFAULT);
    expect(sanitizeUiFontPreset('bundled')).toBe('misans');
    expect(sanitizeUiFontPreset(' BUNDLED ')).toBe('misans');
    expect(sanitizeUiFontPreset('harmony')).toBe('harmony');
    expect(sanitizeUiFontPreset('OPPO')).toBe('oppo');
    expect(sanitizeUiFontPreset('system')).toBe('system');

    expect(isDefaultUiFontPreset('misans')).toBe(true);
    expect(isDefaultUiFontPreset('harmony')).toBe(false);
    expect(resolveUiFontStack('bundled')).toBe(UI_FONT_PRESET_STACKS.misans);
    expect(resolveUiFontStack('harmony')).toContain('Tone CJK Harmony');
    expect(resolveUiFontStack('oppo')).toContain('Tone CJK OPPO');
    expect(resolveUiFontStack('system')).toContain('PingFang SC');
  });

  it('reads and writes localStorage safely and tolerates storage errors', () => {
    const storage = createMemoryStorage();
    expect(readStoredUiFontPreset(storage)).toBe('misans');

    expect(writeStoredUiFontPreset('harmony', storage)).toBe('harmony');
    expect(storage.getItem(UI_FONT_PRESET_STORAGE_KEY)).toBe('harmony');
    expect(readStoredUiFontPreset(storage)).toBe('harmony');

    const brokenStorage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readStoredUiFontPreset(brokenStorage)).toBe('misans');
    expect(writeStoredUiFontPreset('oppo', brokenStorage)).toBe('oppo');
  });

  it('applies --font and --font-sans on :root and sets data-font-preset attribute', () => {
    const setProperty = vi.fn();
    const setAttribute = vi.fn();
    const fakeDoc = {
      documentElement: {
        style: { setProperty },
        setAttribute,
      },
    } as unknown as Document;

    const applied = applyUiFontPreset('oppo', fakeDoc);
    expect(applied).toBe('oppo');
    expect(setProperty).toHaveBeenCalledWith(
      UI_FONT_CSS_VAR,
      UI_FONT_PRESET_STACKS.oppo,
    );
    expect(setProperty).toHaveBeenCalledWith(
      UI_FONT_SANS_CSS_VAR,
      UI_FONT_PRESET_STACKS.oppo,
    );
    expect(setAttribute).toHaveBeenCalledWith('data-font-preset', 'oppo');
  });

  it('restores persisted preset on boot and syncs cross-tab storage events', () => {
    const dom = installMiniDom();
    const storageListeners: Array<(ev: StorageEvent) => void> = [];
    const setProperty = vi.fn();
    (document.documentElement.style as unknown as Record<string, unknown>).setProperty =
      setProperty;

    const storage = createMemoryStorage({
      [UI_FONT_PRESET_STORAGE_KEY]: 'harmony',
    });
    Object.defineProperty(window, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, 'addEventListener', {
      value: (type: string, fn: (ev: StorageEvent) => void) => {
        if (type === 'storage') storageListeners.push(fn);
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, 'removeEventListener', {
      value: (type: string, fn: (ev: StorageEvent) => void) => {
        if (type === 'storage') {
          const idx = storageListeners.indexOf(fn);
          if (idx >= 0) storageListeners.splice(idx, 1);
        }
      },
      configurable: true,
      writable: true,
    });

    try {
      const restored = restoreUiFontPreset(storage, document);
      expect(restored).toBe('harmony');
      expect(setProperty).toHaveBeenCalledWith(
        UI_FONT_CSS_VAR,
        UI_FONT_PRESET_STACKS.harmony,
      );

      const observed: UiFontPreset[] = [];
      const unsubscribe = subscribeUiFontPreset((next) => observed.push(next));

      for (const listener of storageListeners) {
        listener({ key: 'fdbase_theme', newValue: 'dark' } as StorageEvent);
      }
      expect(observed).toEqual([]);

      for (const listener of storageListeners) {
        listener({
          key: UI_FONT_PRESET_STORAGE_KEY,
          newValue: 'oppo',
        } as StorageEvent);
      }
      expect(observed).toEqual(['oppo']);
      expect(setProperty).toHaveBeenLastCalledWith(
        UI_FONT_SANS_CSS_VAR,
        UI_FONT_PRESET_STACKS.oppo,
      );

      for (const listener of storageListeners) {
        listener({ key: null, newValue: null } as StorageEvent);
      }
      expect(observed).toEqual(['oppo', 'misans']);

      setUiFontPreset('system', storage, document);
      expect(storage.getItem(UI_FONT_PRESET_STORAGE_KEY)).toBe('system');
      expect(observed).toEqual(['oppo', 'misans', 'system']);

      resetUiFontPreset(storage, document);
      expect(storage.getItem(UI_FONT_PRESET_STORAGE_KEY)).toBe('misans');
      expect(observed).toEqual(['oppo', 'misans', 'system', 'misans']);

      unsubscribe();
    } finally {
      teardownUiFontPresetCrossTabSync();
      dom.teardown();
    }
  });

  it('verifies all self-hosted Tone UI font CSS assets exist locally with zero external URLs and early boot restore', () => {
    const stylesheets = [
      '../../public/fonts/tone-fonts.css',
      '../../public/fonts/tone-fonts-cjk-misans.css',
      '../../public/fonts/tone-fonts-cjk-harmony.css',
      '../../public/fonts/tone-fonts-cjk-oppo.css',
    ];
    for (const rel of stylesheets) {
      const url = new URL(rel, import.meta.url);
      expect(existsSync(url)).toBe(true);
      const css = readFileSync(url, 'utf8');
      expect(css).toMatch(/font-display:\s*swap/);
      expect(css).not.toMatch(/https?:\/\//i);
    }

    const indexHtml = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
    expect(indexHtml).toContain('/fonts/tone-fonts.css');
    expect(indexHtml).toContain('/fonts/tone-fonts-cjk-misans.css');
    expect(indexHtml).toContain('/fonts/tone-fonts-cjk-harmony.css');
    expect(indexHtml).toContain('/fonts/tone-fonts-cjk-oppo.css');

    const mainTsx = readFileSync(new URL('../main.tsx', import.meta.url), 'utf8');
    expect(mainTsx).toContain('restoreUiFontPreset();');
  });
});

describe('AppearanceSection Global UI Font Preset controls', () => {
  let root: Root | null = null;
  let container: MiniNode | null = null;
  let teardownDom: (() => void) | null = null;
  let setPropertySpy: ReturnType<typeof vi.fn>;
  let storage: Storage;

  beforeEach(() => {
    const dom = installMiniDom();
    teardownDom = dom.teardown;
    container = dom.container as unknown as MiniNode;
    storage = createMemoryStorage();
    Object.defineProperty(window, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    });
    setPropertySpy = vi.fn();
    (document.documentElement.style as unknown as Record<string, unknown>).setProperty =
      setPropertySpy;
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container = null;
    teardownUiFontPresetCrossTabSync();
    teardownUiFontSizeCrossTabSync();
    teardownDom?.();
    teardownDom = null;
  });

  it('renders all 4 font presets, switches live, persists to localStorage, and resets to MiSans VF', async () => {
    await act(async () => {
      root!.render(<AppearanceSection isAdmin />);
    });

    const text = collectText(container!);
    expect(text).toContain('字体方案');
    expect(text).toContain('MiSans VF');
    expect(text).toContain('HarmonyOS Sans');
    expect(text).toContain('OPPO Sans 4.0');
    expect(text).toContain('系统原生');

    // Select HarmonyOS Sans
    const harmonyBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'ui-font-preset-harmony',
    )[0];
    expect(harmonyBtn).toBeDefined();
    await act(async () => {
      (getReactProps(harmonyBtn).onClick as () => void)();
    });
    expect(storage.getItem(UI_FONT_PRESET_STORAGE_KEY)).toBe('harmony');
    expect(setPropertySpy).toHaveBeenCalledWith(
      UI_FONT_CSS_VAR,
      UI_FONT_PRESET_STACKS.harmony,
    );
    expect(setPropertySpy).toHaveBeenCalledWith(
      UI_FONT_SANS_CSS_VAR,
      UI_FONT_PRESET_STACKS.harmony,
    );

    // Select OPPO Sans 4.0
    const oppoBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'ui-font-preset-oppo',
    )[0];
    await act(async () => {
      (getReactProps(oppoBtn).onClick as () => void)();
    });
    expect(storage.getItem(UI_FONT_PRESET_STORAGE_KEY)).toBe('oppo');
    expect(setPropertySpy).toHaveBeenCalledWith(
      UI_FONT_CSS_VAR,
      UI_FONT_PRESET_STACKS.oppo,
    );

    // Reset back to default MiSans VF
    const resetBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('aria-label') === '恢复默认字体方案',
    )[0];
    await act(async () => {
      (getReactProps(resetBtn).onClick as () => void)();
    });
    expect(storage.getItem(UI_FONT_PRESET_STORAGE_KEY)).toBe('misans');
    expect(setPropertySpy).toHaveBeenCalledWith(
      UI_FONT_CSS_VAR,
      UI_FONT_PRESET_STACKS.misans,
    );
  });
});
