import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMiniDom, type MiniNode } from '../test/miniDom';
import {
  UI_FONT_SIZE_CSS_VAR,
  UI_FONT_SIZE_DEFAULT,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  UI_FONT_SIZE_STORAGE_KEY,
  applyUiFontSize,
  isDefaultUiFontSize,
  readStoredUiFontSize,
  resetUiFontSize,
  restoreUiFontSize,
  sanitizeUiFontSize,
  setUiFontSize,
  subscribeUiFontSize,
  teardownUiFontSizeCrossTabSync,
  writeStoredUiFontSize,
} from './uiFontSize';

const NODE_FS_SPECIFIER = 'node:fs';
const { readFileSync } = (await import(NODE_FS_SPECIFIER)) as {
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

describe('uiFontSize helper, DOM application, persistence & cross-tab sync', () => {
  afterEach(() => {
    teardownUiFontSizeCrossTabSync();
    vi.restoreAllMocks();
  });

  it('sanitizes, rounds, and clamps raw inputs to [12, 20] with 14px default', () => {
    expect(sanitizeUiFontSize(undefined)).toBe(UI_FONT_SIZE_DEFAULT);
    expect(sanitizeUiFontSize(null)).toBe(UI_FONT_SIZE_DEFAULT);
    expect(sanitizeUiFontSize('')).toBe(UI_FONT_SIZE_DEFAULT);
    expect(sanitizeUiFontSize('not-a-size')).toBe(UI_FONT_SIZE_DEFAULT);
    expect(sanitizeUiFontSize(true)).toBe(UI_FONT_SIZE_DEFAULT);
    expect(sanitizeUiFontSize(Number.NaN)).toBe(UI_FONT_SIZE_DEFAULT);
    expect(sanitizeUiFontSize(Number.POSITIVE_INFINITY)).toBe(
      UI_FONT_SIZE_DEFAULT,
    );

    expect(sanitizeUiFontSize(8)).toBe(UI_FONT_SIZE_MIN);
    expect(sanitizeUiFontSize(12)).toBe(12);
    expect(sanitizeUiFontSize('15.6px')).toBe(16);
    expect(sanitizeUiFontSize('18')).toBe(18);
    expect(sanitizeUiFontSize(28)).toBe(UI_FONT_SIZE_MAX);

    expect(isDefaultUiFontSize(14)).toBe(true);
    expect(isDefaultUiFontSize(16)).toBe(false);
  });

  it('reads and writes localStorage safely and tolerates storage errors', () => {
    const storage = createMemoryStorage();
    expect(readStoredUiFontSize(storage)).toBe(14);

    expect(writeStoredUiFontSize(17, storage)).toBe(17);
    expect(storage.getItem(UI_FONT_SIZE_STORAGE_KEY)).toBe('17');
    expect(readStoredUiFontSize(storage)).toBe(17);

    expect(writeStoredUiFontSize(99, storage)).toBe(20);
    expect(storage.getItem(UI_FONT_SIZE_STORAGE_KEY)).toBe('20');

    const brokenStorage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readStoredUiFontSize(brokenStorage)).toBe(14);
    expect(writeStoredUiFontSize(16, brokenStorage)).toBe(16);
  });

  it('applies --ui-font-size via style.setProperty and never mutates html root fontSize', () => {
    const setProperty = vi.fn();
    const styleStub: Record<string, unknown> = {
      fontSize: '',
      setProperty,
    };
    const fakeDoc = {
      documentElement: { style: styleStub },
    } as unknown as Document;

    const applied = applyUiFontSize(16, fakeDoc);
    expect(applied).toBe(16);
    expect(setProperty).toHaveBeenCalledTimes(1);
    expect(setProperty).toHaveBeenCalledWith(UI_FONT_SIZE_CSS_VAR, '16px');
    expect(styleStub.fontSize).toBe('');
  });

  it('restores persisted size on boot and syncs cross-tab storage events', () => {
    const dom = installMiniDom();
    const storageListeners: Array<(ev: StorageEvent) => void> = [];
    const setProperty = vi.fn();
    const styleObj = document.documentElement.style as unknown as Record<
      string,
      unknown
    >;
    styleObj.setProperty = setProperty;

    const storage = createMemoryStorage({
      [UI_FONT_SIZE_STORAGE_KEY]: '18',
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
      const restored = restoreUiFontSize(storage, document);
      expect(restored).toBe(18);
      expect(setProperty).toHaveBeenCalledWith(UI_FONT_SIZE_CSS_VAR, '18px');

      const observed: number[] = [];
      const unsubscribe = subscribeUiFontSize((next) => observed.push(next));

      // Unrelated storage key should be ignored
      for (const listener of storageListeners) {
        listener({
          key: 'fdbase_theme',
          newValue: 'dark',
        } as StorageEvent);
      }
      expect(observed).toEqual([]);

      // Matching key from another tab updates DOM & subscribers
      for (const listener of storageListeners) {
        listener({
          key: UI_FONT_SIZE_STORAGE_KEY,
          newValue: '16',
        } as StorageEvent);
      }
      expect(observed).toEqual([16]);
      expect(setProperty).toHaveBeenLastCalledWith(
        UI_FONT_SIZE_CSS_VAR,
        '16px',
      );

      // localStorage.clear() (key === null) resets back to default 14px
      for (const listener of storageListeners) {
        listener({ key: null, newValue: null } as StorageEvent);
      }
      expect(observed).toEqual([16, 14]);
      expect(setProperty).toHaveBeenLastCalledWith(
        UI_FONT_SIZE_CSS_VAR,
        '14px',
      );

      // Same-tab setUiFontSize + resetUiFontSize
      setUiFontSize(20, storage, document);
      expect(storage.getItem(UI_FONT_SIZE_STORAGE_KEY)).toBe('20');
      expect(observed).toEqual([16, 14, 20]);

      resetUiFontSize(storage, document);
      expect(storage.getItem(UI_FONT_SIZE_STORAGE_KEY)).toBe('14');
      expect(observed).toEqual([16, 14, 20, 14]);

      unsubscribe();
    } finally {
      teardownUiFontSizeCrossTabSync();
      dom.teardown();
    }
  });

  it('verifies theme.css linear-offset tokens anchored on --ui-font-size and lifted dark --tertiary', () => {
    const themeCss = readFileSync(
      new URL('../styles/theme.css', import.meta.url),
      'utf8',
    );
    expect(themeCss).toContain(
      `${UI_FONT_SIZE_CSS_VAR}: ${UI_FONT_SIZE_DEFAULT}px;`,
    );
    expect(themeCss).toContain(
      '--text-caption: max(10px, calc(var(--ui-font-size) - 2px));',
    );
    expect(themeCss).toContain(
      '--text-callout: max(11px, calc(var(--ui-font-size) - 1px));',
    );
    expect(themeCss).toContain('--text-body: var(--ui-font-size);');
    expect(themeCss).toContain(
      '--text-title3: calc(var(--ui-font-size) + 2px);',
    );
    expect(themeCss).toContain(
      '--text-title2: calc(var(--ui-font-size) + 4px);',
    );
    expect(themeCss).toContain(
      '--text-title: calc(var(--ui-font-size) + 6px);',
    );
    expect(themeCss).toContain(
      '--text-large-title: calc(var(--ui-font-size) + 12px);',
    );
    expect(themeCss).toContain(
      '--text-display: calc(var(--ui-font-size) + 34px);',
    );
    expect(themeCss).toContain(
      '--badge-text: max(10px, calc(var(--ui-font-size) - 4px));',
    );
    expect(themeCss).toContain('--conversation: var(--ui-font-size);');
    expect(themeCss).toContain(
      '--md-heading-1: calc((var(--ui-font-size) + 4px) * var(--md-scale));',
    );
    expect(themeCss).toContain(
      '--md-heading-2: calc((var(--ui-font-size) + 2px) * var(--md-scale));',
    );
    expect(themeCss).toContain(
      '--md-heading-3: calc(var(--ui-font-size) * var(--md-scale));',
    );
    expect(themeCss).toContain(
      '--md-code: calc(max(11px, calc(var(--ui-font-size) - 2px)) * var(--md-scale));',
    );
    const expectedDarkTertiary = ['#', '8E8E99'].join('');
    const legacyDarkTertiary = ['#', '767680'].join('');
    expect(themeCss).toContain(`--tertiary: ${expectedDarkTertiary};`);
    expect(themeCss).not.toContain(legacyDarkTertiary);

    const mainTsx = readFileSync(new URL('../main.tsx', import.meta.url), 'utf8');
    expect(mainTsx).toContain('restoreUiFontSize();');
  });
});

describe('AppearanceSection Global UI Font Size controls', () => {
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
    teardownUiFontSizeCrossTabSync();
    teardownDom?.();
    teardownDom = null;
  });

  it('renders slider, steppers, presets, live preview, and persists live changes + reset', async () => {
    await act(async () => {
      root!.render(<AppearanceSection isAdmin />);
    });

    const text = collectText(container!);
    expect(text).toContain('全局界面字号');
    expect(text).toContain('14px · 默认');
    expect(text).toContain('实时预览');

    const slider = findAllNodes(
      container!,
      (n) => n.tagName === 'INPUT' && n.getAttribute('id') === 'settings-ui-font-size',
    )[0];
    expect(slider).toBeDefined();
    expect(getReactProps(slider).type).toBe('range');
    expect(String(slider.getAttribute('min') ?? getReactProps(slider).min)).toBe('12');
    expect(String(slider.getAttribute('max') ?? getReactProps(slider).max)).toBe('20');

    // Drag slider to 17px
    await act(async () => {
      (getReactProps(slider).onChange as (ev: unknown) => void)({
        target: { value: '17' },
      });
    });
    expect(collectText(container!)).toContain('17px');
    expect(storage.getItem(UI_FONT_SIZE_STORAGE_KEY)).toBe('17');
    expect(setPropertySpy).toHaveBeenLastCalledWith('--ui-font-size', '17px');

    // Click "+" stepper -> 18px
    const incBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('aria-label') === '增大字号',
    )[0];
    await act(async () => {
      (getReactProps(incBtn).onClick as () => void)();
    });
    expect(storage.getItem(UI_FONT_SIZE_STORAGE_KEY)).toBe('18');
    expect(setPropertySpy).toHaveBeenLastCalledWith('--ui-font-size', '18px');

    // Click preset "紧凑" (12px)
    const compactBtn = findAllNodes(
      container!,
      (n) => n.tagName === 'BUTTON' && collectText(n).includes('紧凑'),
    )[0];
    await act(async () => {
      (getReactProps(compactBtn).onClick as () => void)();
    });
    expect(storage.getItem(UI_FONT_SIZE_STORAGE_KEY)).toBe('12');
    expect(setPropertySpy).toHaveBeenLastCalledWith('--ui-font-size', '12px');

    // Click Reset button -> restores 14px default
    const resetBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('aria-label') === '恢复默认字号',
    )[0];
    await act(async () => {
      (getReactProps(resetBtn).onClick as () => void)();
    });
    expect(storage.getItem(UI_FONT_SIZE_STORAGE_KEY)).toBe('14');
    expect(setPropertySpy).toHaveBeenLastCalledWith('--ui-font-size', '14px');
    expect(collectText(container!)).toContain('14px · 默认');
  });
});
