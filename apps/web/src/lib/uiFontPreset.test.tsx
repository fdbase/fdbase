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

import { TypographySection } from '../views/settings/TypographySection';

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

  it('sanitizes all 4 Tone UI presets and transparently migrates legacy bundled -> harmony', () => {
    expect(UI_FONT_PRESET_DEFAULT).toBe('harmony');
    expect(UI_FONT_PRESET_OPTIONS.map((o) => o.value)).toEqual([
      'harmony',
      'oppo',
      'misans',
      'system',
    ]);
    expect(sanitizeUiFontPreset(undefined)).toBe(UI_FONT_PRESET_DEFAULT);
    expect(sanitizeUiFontPreset(null)).toBe(UI_FONT_PRESET_DEFAULT);
    expect(sanitizeUiFontPreset('')).toBe(UI_FONT_PRESET_DEFAULT);
    expect(sanitizeUiFontPreset('unknown')).toBe(UI_FONT_PRESET_DEFAULT);
    expect(sanitizeUiFontPreset('bundled')).toBe('harmony');
    expect(sanitizeUiFontPreset(' BUNDLED ')).toBe('harmony');
    expect(sanitizeUiFontPreset('harmony')).toBe('harmony');
    expect(sanitizeUiFontPreset('misans')).toBe('misans');
    expect(sanitizeUiFontPreset('OPPO')).toBe('oppo');
    expect(sanitizeUiFontPreset('system')).toBe('system');

    expect(isDefaultUiFontPreset('harmony')).toBe(true);
    expect(isDefaultUiFontPreset('misans')).toBe(false);
    expect(resolveUiFontStack('bundled')).toBe(UI_FONT_PRESET_STACKS.harmony);
    expect(resolveUiFontStack('harmony')).toContain('Tone CJK Harmony');
    expect(resolveUiFontStack('harmony')).toContain('HarmonyOS Sans SC');
    expect(resolveUiFontStack('oppo')).toContain('Tone CJK OPPO');
    expect(resolveUiFontStack('misans')).toContain('Tone CJK Sans');
    expect(resolveUiFontStack('system')).toContain('PingFang SC');
  });

  it('reads and writes localStorage safely and tolerates storage errors', () => {
    const storage = createMemoryStorage();
    expect(readStoredUiFontPreset(storage)).toBe('harmony');

    expect(writeStoredUiFontPreset('misans', storage)).toBe('misans');
    expect(storage.getItem(UI_FONT_PRESET_STORAGE_KEY)).toBe('misans');
    expect(readStoredUiFontPreset(storage)).toBe('misans');

    const brokenStorage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readStoredUiFontPreset(brokenStorage)).toBe('harmony');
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
      [UI_FONT_PRESET_STORAGE_KEY]: 'misans',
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
      expect(restored).toBe('misans');
      expect(setProperty).toHaveBeenCalledWith(
        UI_FONT_CSS_VAR,
        UI_FONT_PRESET_STACKS.misans,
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
      expect(observed).toEqual(['oppo', 'harmony']);

      setUiFontPreset('system', storage, document);
      expect(storage.getItem(UI_FONT_PRESET_STORAGE_KEY)).toBe('system');
      expect(observed).toEqual(['oppo', 'harmony', 'system']);

      resetUiFontPreset(storage, document);
      expect(storage.getItem(UI_FONT_PRESET_STORAGE_KEY)).toBe('harmony');
      expect(observed).toEqual(['oppo', 'harmony', 'system', 'harmony']);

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

  it('calibrates semantic font-weight tokens in theme.css for HarmonyOS default (400/500/600/700) and MiSans VF override', () => {
    const themeCss = readFileSync(new URL('../styles/theme.css', import.meta.url), 'utf8');

    // Default :root font stack prioritizes HarmonyOS Sans SC matching UI_FONT_PRESET_STACKS.harmony
    expect(themeCss).toMatch(/--font:\s*'Tone CJK Punct Harmony',\s*'Tone Sans',\s*'Tone CJK Harmony',\s*'HarmonyOS Sans SC',\s*'HarmonyOS Sans'/);

    // Default (:root) & standard CSS weight presets (harmony, oppo, system, mono) use 400/500/600/700
    expect(themeCss).toMatch(
      /:root,[\s\S]*?html\[data-font-preset='harmony'\][\s\S]*?--font-weight-regular:\s*400;[\s\S]*?--font-weight-medium:\s*500;[\s\S]*?--font-weight-semibold:\s*600;[\s\S]*?--font-weight-bold:\s*700;/,
    );
    expect(themeCss).toContain("html[data-font-preset='harmony']");
    expect(themeCss).toContain("html[data-font-preset='oppo']");
    expect(themeCss).toContain("html[data-font-preset='system']");
    expect(themeCss).toContain("html[data-font-preset='mono']");

    // MiSans VF non-standard wght axis calibration strictly scoped to [data-font-preset='misans']
    expect(themeCss).toMatch(
      /html\[data-font-preset='misans'\],\s*\[data-font-preset='misans'\]\s*\{[\s\S]*?--font-weight-regular:\s*330;[\s\S]*?--font-weight-medium:\s*400;[\s\S]*?--font-weight-semibold:\s*490;[\s\S]*?--font-weight-bold:\s*600;/,
    );

    // Regression guard: html[data-theme='light'] / html[data-theme='dark'] must NOT declare
    // --font-weight-* (otherwise explicit light/dark theme specificity beats font presets).
    const lightThemeBlock = themeCss.match(/:root,\s*html\[data-theme='light'\]\s*\{[\s\S]*?\}/);
    expect(lightThemeBlock?.[0]).toBeDefined();
    expect(lightThemeBlock?.[0]).not.toContain('--font-weight-');
    const darkThemeBlock = themeCss.match(/html\[data-theme='dark'\]\s*\{[\s\S]*?\}/);
    expect(darkThemeBlock?.[0]).toBeDefined();
    expect(darkThemeBlock?.[0]).not.toContain('--font-weight-');

    // Body uses semantic regular token, never the legacy over-bold 430
    expect(themeCss).toMatch(/body\s*\{[\s\S]*?font-weight:\s*var\(--font-weight-regular\);/);
    expect(themeCss).not.toMatch(/font-weight:\s*430/);
  });
});

describe('TypographySection Global UI Font Preset controls', () => {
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

  it('renders all 4 font presets, switches live, persists to localStorage, and resets to HarmonyOS Sans', async () => {
    await act(async () => {
      root!.render(<TypographySection />);
    });

    const text = collectText(container!);
    expect(text).toContain('字体方案');
    expect(text).toContain('HarmonyOS Sans');
    expect(text).toContain('OPPO Sans 4.0');
    expect(text).toContain('MiSans VF');
    expect(text).toContain('系统原生');

    const livePreview = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'typography-live-preview',
    )[0];
    expect(livePreview?.getAttribute('data-font-preset')).toBe('harmony');

    // Reset button hidden when default
    expect(
      findAllNodes(
        container!,
        (n) => n.getAttribute('data-testid') === 'typography-reset-btn',
      ),
    ).toHaveLength(0);

    // Select MiSans VF
    const misansBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'ui-font-preset-misans',
    )[0];
    expect(misansBtn).toBeDefined();
    await act(async () => {
      (getReactProps(misansBtn).onClick as () => void)();
    });
    expect(storage.getItem(UI_FONT_PRESET_STORAGE_KEY)).toBe('misans');
    expect(setPropertySpy).toHaveBeenCalledWith(
      UI_FONT_CSS_VAR,
      UI_FONT_PRESET_STACKS.misans,
    );
    expect(setPropertySpy).toHaveBeenCalledWith(
      UI_FONT_SANS_CSS_VAR,
      UI_FONT_PRESET_STACKS.misans,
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

    // Reset back to default HarmonyOS Sans via page-level Reset button
    const resetBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'typography-reset-btn',
    )[0];
    expect(resetBtn).toBeDefined();
    await act(async () => {
      (getReactProps(resetBtn).onClick as () => void)();
    });
    expect(storage.getItem(UI_FONT_PRESET_STORAGE_KEY)).toBe('harmony');
    expect(setPropertySpy).toHaveBeenCalledWith(
      UI_FONT_CSS_VAR,
      UI_FONT_PRESET_STACKS.harmony,
    );
  });
});
