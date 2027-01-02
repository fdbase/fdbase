import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMiniDom, type MiniNode } from '../test/miniDom';
import {
  ACCENT_COLOR_OPTIONS,
  ACCENT_COLOR_STORAGE_KEY,
  DEFAULT_ACCENT_COLOR,
  DEFAULT_THEME_PACK,
  DEFAULT_THEME_PREFERENCE,
  THEME_PACK_OPTIONS,
  THEME_PACK_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyAccentColorToDocument,
  applyThemePackToDocument,
  applyThemeToDocument,
  readStoredAccentColor,
  readStoredTheme,
  readStoredThemePack,
  restoreAppTheme,
  sanitizeAccentColor,
  sanitizeThemePack,
  sanitizeThemePreference,
  writeStoredAccentColor,
  writeStoredTheme,
  writeStoredThemePack,
  type AccentColorId,
  type ThemePackId,
} from './appTheme';
import { useAppTheme } from '../state/useAppTheme';
import { AccentColorCard, ThemePackCard } from '../views/settings/AppearanceThemeControls';

const NODE_FS_SPECIFIER = 'node:fs';
const { readFileSync } = (await import(NODE_FS_SPECIFIER)) as {
  readFileSync(path: URL, encoding: 'utf8'): string;
};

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

function hex6ToRgb(hex6: string): [number, number, number] {
  return [
    parseInt(hex6.slice(0, 2), 16),
    parseInt(hex6.slice(2, 4), 16),
    parseInt(hex6.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex6: string): number {
  const [r, g, b] = hex6ToRgb(hex6).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hex6A: string, hex6B: string): number {
  const l1 = relativeLuminance(hex6A);
  const l2 = relativeLuminance(hex6B);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractHex6Var(block: string, varName: string): string {
  const value = extractVarValue(block, varName);
  expect(value, `Expected 6-digit hex color for ${varName}`).toMatch(/^#[0-9a-f]{6}$/);
  return value.slice(1);
}

function extractCssBlock(css: string, selector: string): string {
  const idx = css.indexOf(selector);
  expect(idx, `Expected CSS selector "${selector}" in theme.css`).toBeGreaterThanOrEqual(0);
  const openBrace = selector.endsWith('{')
    ? idx + selector.length - 1
    : css.indexOf('{', idx + selector.length);
  expect(openBrace).toBeGreaterThan(idx);
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return css.slice(openBrace + 1, i);
      }
    }
  }
  throw new Error(`Unclosed CSS block for ${selector}`);
}

function extractVarValue(block: string, varName: string): string {
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = block.match(new RegExp(`${escaped}\\s*:\\s*([^;]+);`));
  expect(match, `Expected ${varName} inside CSS block`).not.toBeNull();
  return match![1].trim().toLowerCase();
}

describe('appTheme helpers: sanitization, persistence & early boot restore', () => {
  it('sanitizes theme, themePack (including fdbase.theme.* plugin IDs), and accentColor safely', () => {
    expect(sanitizeThemePreference('dark')).toBe('dark');
    expect(sanitizeThemePreference('LIGHT')).toBe('light');
    expect(sanitizeThemePreference('unknown')).toBe(DEFAULT_THEME_PREFERENCE);

    expect(sanitizeThemePack('tone-slate-pro')).toBe('tone-slate-pro');
    expect(sanitizeThemePack('fdbase.theme.tone-slate-pro')).toBe('tone-slate-pro');
    expect(sanitizeThemePack('fdbase.theme.tone-obsidian-dark')).toBe('tone-obsidian-dark');
    expect(sanitizeThemePack('invalid')).toBe(DEFAULT_THEME_PACK);

    expect(ACCENT_COLOR_OPTIONS.map((o) => o.value)).toEqual([
      'default',
      'monochrome',
      'cobalt',
      'indigo',
      'emerald',
      'terracotta',
      'rose',
    ]);
    expect(THEME_PACK_OPTIONS.map((o) => o.value)).toEqual([
      'tone-paper-light',
      'tone-obsidian-dark',
      'tone-slate-pro',
    ]);

    for (const option of ACCENT_COLOR_OPTIONS) {
      expect(sanitizeAccentColor(option.value.toUpperCase())).toBe(option.value);
    }
    expect(sanitizeAccentColor('neon-pink')).toBe(DEFAULT_ACCENT_COLOR);
  });

  it('persists and restores all 3 theme layers on DOM dataset while tolerating broken storage', () => {
    const storage = createMemoryStorage();
    expect(readStoredTheme(storage)).toBe('system');
    expect(readStoredThemePack(storage)).toBe('tone-paper-light');
    expect(readStoredAccentColor(storage)).toBe('default');

    writeStoredTheme('dark', storage);
    writeStoredThemePack('tone-slate-pro', storage);
    writeStoredAccentColor('cobalt', storage);

    expect(storage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(storage.getItem(THEME_PACK_STORAGE_KEY)).toBe('tone-slate-pro');
    expect(storage.getItem(ACCENT_COLOR_STORAGE_KEY)).toBe('cobalt');

    const fakeDoc = {
      documentElement: { dataset: {} as Record<string, string> },
    } as unknown as Document;

    const restored = restoreAppTheme(storage, fakeDoc);
    expect(restored).toEqual({
      theme: 'dark',
      themePack: 'tone-slate-pro',
      accentColor: 'cobalt',
    });
    expect(fakeDoc.documentElement.dataset.theme).toBe('dark');
    expect(fakeDoc.documentElement.dataset.themePack).toBe('tone-slate-pro');
    expect(fakeDoc.documentElement.dataset.accent).toBe('cobalt');

    applyThemeToDocument('system', fakeDoc);
    expect(fakeDoc.documentElement.dataset.theme).toBeUndefined();
    applyThemePackToDocument('tone-paper-light', fakeDoc);
    applyAccentColorToDocument('default', fakeDoc);
    expect(fakeDoc.documentElement.dataset.themePack).toBe('tone-paper-light');
    expect(fakeDoc.documentElement.dataset.accent).toBe('default');

    const broken: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readStoredTheme(broken)).toBe('system');
    expect(readStoredThemePack(broken)).toBe('tone-paper-light');
    expect(readStoredAccentColor(broken)).toBe('default');
    expect(writeStoredTheme('light', broken)).toBe('light');
    expect(writeStoredThemePack('tone-slate-pro', broken)).toBe('tone-slate-pro');
    expect(writeStoredAccentColor('emerald', broken)).toBe('emerald');
  });
});

describe('useAppTheme hook: orthogonal 3-layer state, DOM dataset sync & cross-tab storage sync', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;
  let storage: Storage;
  let storageListeners: Array<(ev: StorageEvent) => void>;

  beforeEach(() => {
    const dom = installMiniDom();
    teardownDom = dom.teardown;
    storage = createMemoryStorage();
    storageListeners = [];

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

    root = createRoot(dom.container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    teardownDom?.();
    teardownDom = null;
  });

  it('syncs dataset.theme, dataset.themePack, dataset.accent independently and responds to cross-tab storage events', async () => {
    let api!: ReturnType<typeof useAppTheme>;

    function Probe() {
      api = useAppTheme();
      return null;
    }

    await act(async () => {
      root!.render(<Probe />);
    });

    expect(api.theme).toBe('system');
    expect(api.themePack).toBe('tone-paper-light');
    expect(api.accentColor).toBe('default');
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(document.documentElement.dataset.themePack).toBe('tone-paper-light');
    expect(document.documentElement.dataset.accent).toBe('default');

    // Switch Layer 2 (Theme Pack) -> Layer 1 and Layer 3 remain untouched
    await act(async () => {
      api.setThemePack('tone-slate-pro');
    });
    expect(api.themePack).toBe('tone-slate-pro');
    expect(api.theme).toBe('system');
    expect(api.accentColor).toBe('default');
    expect(document.documentElement.dataset.themePack).toBe('tone-slate-pro');
    expect(storage.getItem(THEME_PACK_STORAGE_KEY)).toBe('tone-slate-pro');

    // Switch Layer 3 (Accent Color) -> Layer 1 and Layer 2 remain untouched
    await act(async () => {
      api.setAccentColor('indigo');
    });
    expect(api.accentColor).toBe('indigo');
    expect(api.themePack).toBe('tone-slate-pro');
    expect(document.documentElement.dataset.accent).toBe('indigo');
    expect(storage.getItem(ACCENT_COLOR_STORAGE_KEY)).toBe('indigo');

    // Switch Layer 1 (Base Color Scheme) -> Layer 2 and Layer 3 remain untouched
    await act(async () => {
      api.setTheme('dark');
    });
    expect(api.theme).toBe('dark');
    expect(api.resolvedTheme).toBe('dark');
    expect(api.themePack).toBe('tone-slate-pro');
    expect(api.accentColor).toBe('indigo');
    expect(document.documentElement.dataset.theme).toBe('dark');

    // Cross-tab storage sync for accentColor, themePack, and theme
    await act(async () => {
      for (const listener of storageListeners) {
        listener({ key: ACCENT_COLOR_STORAGE_KEY, newValue: 'rose' } as StorageEvent);
        listener({ key: THEME_PACK_STORAGE_KEY, newValue: 'tone-obsidian-dark' } as StorageEvent);
        listener({ key: THEME_STORAGE_KEY, newValue: 'light' } as StorageEvent);
      }
    });
    expect(api.accentColor).toBe('rose');
    expect(api.themePack).toBe('tone-obsidian-dark');
    expect(api.theme).toBe('light');
    expect(document.documentElement.dataset.accent).toBe('rose');
    expect(document.documentElement.dataset.themePack).toBe('tone-obsidian-dark');
    expect(document.documentElement.dataset.theme).toBe('light');

    // Cross-tab storage.clear() (key === null) resets all three layers cleanly
    await act(async () => {
      for (const listener of storageListeners) {
        listener({ key: null, newValue: null } as StorageEvent);
      }
    });
    expect(api.theme).toBe('system');
    expect(api.themePack).toBe('tone-paper-light');
    expect(api.accentColor).toBe('default');
  });
});

describe('theme.css 3-layer cascade, WCAG AA contrast & semantic status guardrail', () => {
  const themeCss = readFileSync(new URL('../styles/theme.css', import.meta.url), 'utf8');
  const mainTsx = readFileSync(new URL('../main.tsx', import.meta.url), 'utf8');

  it('enforces strict Layer 1 -> Layer 2 -> Layer 3 cascade order and early boot restore', () => {
    expect(mainTsx).toContain('restoreAppTheme();');

    const layer1DarkIdx = themeCss.indexOf("html[data-theme='dark'] {");
    const layer2SlateIdx = themeCss.indexOf("html[data-theme-pack='tone-slate-pro'] {");
    const layer3CobaltIdx = themeCss.indexOf("html[data-accent='cobalt'] {");

    expect(layer1DarkIdx).toBeGreaterThan(0);
    expect(layer2SlateIdx).toBeGreaterThan(layer1DarkIdx);
    expect(layer3CobaltIdx).toBeGreaterThan(layer2SlateIdx);

    // Media query prefers-color-scheme: dark covers Layer 2 & Layer 3 when data-theme is unset
    expect(themeCss).toContain("html[data-theme-pack='tone-slate-pro']:not([data-theme='light'])");
    expect(themeCss).toContain(":root[data-accent='cobalt']:not([data-theme='light'])");
  });

  it('applies genuine cool-slate surface/ink/border/default-accent overrides for tone-slate-pro in Light & Dark', () => {
    const slateLight = extractCssBlock(themeCss, "html[data-theme-pack='tone-slate-pro'] {");
    const slateDark = extractCssBlock(themeCss, "html[data-theme='dark'][data-theme-pack='tone-slate-pro'] {");

    const slateLightBg = extractHex6Var(slateLight, '--background');
    const slateLightSurf = extractHex6Var(slateLight, '--surface');
    const slateLightAccent = extractHex6Var(slateLight, '--accent-fill');
    const slateLightFg = extractHex6Var(slateLight, '--on-accent');
    expect(slateLightBg).toBe('f8f9fb');
    expect(slateLightSurf).toBe('eff2f6');
    expect(slateLightAccent).toBe('355c8c');
    expect(extractHex6Var(slateLight, '--accent')).toBe('355c8c');
    expect(slateLightFg).toBe('ffffff');
    expect(slateLight).toContain('--border:');
    expect(slateLight).toContain('--text:');

    const slateDarkBg = extractHex6Var(slateDark, '--background');
    const slateDarkSurf = extractHex6Var(slateDark, '--surface');
    const slateDarkAccent = extractHex6Var(slateDark, '--accent-fill');
    const slateDarkFg = extractHex6Var(slateDark, '--on-accent');
    expect(slateDarkBg).toBe('0e1218');
    expect(slateDarkSurf).toBe('161c26');
    expect(slateDarkAccent).toBe('6b9ad4');
    expect(extractHex6Var(slateDark, '--accent')).toBe('6b9ad4');
    expect(slateDarkFg).toBe('070708');
    expect(slateDark).toContain('--border:');
    expect(slateDark).toContain('--text:');

    // Slate default accent passes WCAG AA >= 4.5:1
    expect(contrastRatio(slateLightAccent, slateLightFg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(slateLightAccent, slateLightBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(slateLightAccent, slateLightSurf)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(slateDarkAccent, slateDarkFg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(slateDarkAccent, slateDarkBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(slateDarkAccent, slateDarkSurf)).toBeGreaterThanOrEqual(4.5);
  });

  it('matches the shared 6-accent hex contract with WCAG AA >= 4.5:1 contrast and zero semantic color mutation', () => {
    const expectedAccents: Array<{
      id: Exclude<AccentColorId, 'default'>;
      light: string;
      lightFg: string;
      dark: string;
      darkFg: string;
    }> = [
      { id: 'monochrome', light: '15171c', lightFg: 'ffffff', dark: 'f2f2f5', darkFg: '070708' },
      { id: 'cobalt', light: '0066dd', lightFg: 'ffffff', dark: '4099ff', darkFg: '070708' },
      { id: 'indigo', light: '4f46e5', lightFg: 'ffffff', dark: '818cf8', darkFg: '070708' },
      { id: 'emerald', light: '157347', lightFg: 'ffffff', dark: '34c77b', darkFg: '070708' },
      { id: 'terracotta', light: 'b84a32', lightFg: 'ffffff', dark: 'e57a61', darkFg: '070708' },
      { id: 'rose', light: 'be185d', lightFg: 'ffffff', dark: 'f472b6', darkFg: '070708' },
    ];

    const forbiddenSemanticTokens = [
      '--danger',
      '--danger-fill',
      '--warning',
      '--attention',
      '--added',
      '--removed',
      '--dot-failed',
    ];

    for (const accent of expectedAccents) {
      const lightBlock = extractCssBlock(themeCss, `html[data-accent='${accent.id}'] {`);
      const darkMediaBlock = extractCssBlock(
        themeCss,
        `:root[data-accent='${accent.id}']:not([data-theme='light']) {`,
      );
      const darkExplicitBlock = extractCssBlock(
        themeCss,
        `:root[data-theme='dark'][data-accent='${accent.id}'] {`,
      );

      expect(extractHex6Var(lightBlock, '--accent-fill')).toBe(accent.light);
      expect(extractHex6Var(lightBlock, '--accent')).toBe(accent.light);
      expect(extractHex6Var(lightBlock, '--on-accent')).toBe(accent.lightFg);
      expect(lightBlock).toContain('--focus:');
      expect(lightBlock).toContain('--selection:');

      for (const darkBlock of [darkMediaBlock, darkExplicitBlock]) {
        expect(extractHex6Var(darkBlock, '--accent-fill')).toBe(accent.dark);
        expect(extractHex6Var(darkBlock, '--accent')).toBe(accent.dark);
        expect(extractHex6Var(darkBlock, '--on-accent')).toBe(accent.darkFg);
        expect(darkBlock).toContain('--focus:');
        expect(darkBlock).toContain('--selection:');
      }

      // WCAG AA >= 4.5:1 checks on button fg/bg AND accent-on-background/surface (default & slate)
      expect(contrastRatio(accent.light, accent.lightFg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent.light, 'ffffff')).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent.light, 'f5f6f8')).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent.light, 'f8f9fb')).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent.light, 'eff2f6')).toBeGreaterThanOrEqual(4.5);

      expect(contrastRatio(accent.dark, accent.darkFg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent.dark, '070708')).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent.dark, '15151a')).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent.dark, '0e1218')).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent.dark, '161c26')).toBeGreaterThanOrEqual(4.5);

      // Guardrail: accent overrides NEVER mutate semantic status tokens
      for (const block of [lightBlock, darkMediaBlock, darkExplicitBlock]) {
        for (const forbidden of forbiddenSemanticTokens) {
          expect(block).not.toContain(`${forbidden}:`);
        }
      }
    }
  });
});

describe('AppearanceThemeControls UI: Theme Pack switcher & Accent Color swatch picker', () => {
  let root: Root | null = null;
  let container: MiniNode | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    const dom = installMiniDom();
    teardownDom = dom.teardown;
    container = dom.container as unknown as MiniNode;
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
    teardownDom?.();
    teardownDom = null;
  });

  it('switches Theme Pack, jumps to Plugins/Extensions, and switches/resets Accent Color via click and keyboard', async () => {
    let currentPack: ThemePackId = 'tone-paper-light';
    let currentAccent: AccentColorId = 'default';
    const onPackChange = vi.fn((next: ThemePackId) => {
      currentPack = next;
    });
    const onAccentChange = vi.fn((next: AccentColorId) => {
      currentAccent = next;
    });
    const onOpenPlugins = vi.fn();

    const renderBoth = async () => {
      await act(async () => {
        root!.render(
          <div>
            <ThemePackCard
              themePack={currentPack}
              onChange={onPackChange}
              onOpenPlugins={onOpenPlugins}
            />
            <AccentColorCard
              accentColor={currentAccent}
              onChange={onAccentChange}
            />
          </div>,
        );
      });
    };

    await renderBoth();

    const text = collectText(container!);
    expect(text).toContain('当前主题包');
    expect(text).toContain('Tone Paper Light');
    expect(text).toContain('Tone Obsidian Dark');
    expect(text).toContain('Tone Slate Pro');
    expect(text).toContain('管理主题包插件');
    expect(text).toContain('主题色');
    expect(text).toContain('跟随主题默认');
    expect(text).toContain('主要操作按钮');

    // Click Tone Slate Pro pack
    const slateBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'theme-pack-option-tone-slate-pro',
    )[0];
    expect(slateBtn).toBeDefined();
    await act(async () => {
      (getReactProps(slateBtn).onClick as () => void)();
    });
    expect(onPackChange).toHaveBeenCalledWith('tone-slate-pro');

    // Click jump-to-plugins button
    const pluginsBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'appearance-open-plugins-btn',
    )[0];
    await act(async () => {
      (getReactProps(pluginsBtn).onClick as () => void)();
    });
    expect(onOpenPlugins).toHaveBeenCalledTimes(1);

    // Click Cobalt swatch
    const cobaltBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'accent-swatch-cobalt',
    )[0];
    expect(cobaltBtn).toBeDefined();
    await act(async () => {
      (getReactProps(cobaltBtn).onClick as () => void)();
    });
    expect(onAccentChange).toHaveBeenCalledWith('cobalt');

    // Re-render with cobalt active -> ArrowRight advances to indigo, reset button returns to default
    await renderBoth();
    const cobaltBtnActive = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'accent-swatch-cobalt',
    )[0];
    expect(String(cobaltBtnActive.getAttribute('aria-checked'))).toBe('true');

    await act(async () => {
      (getReactProps(cobaltBtnActive).onKeyDown as (e: unknown) => void)({
        key: 'ArrowRight',
        preventDefault: vi.fn(),
      });
    });
    expect(onAccentChange).toHaveBeenCalledWith('indigo');

    const resetBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'appearance-accent-reset',
    )[0];
    expect(resetBtn).toBeDefined();
    await act(async () => {
      (getReactProps(resetBtn).onClick as () => void)();
    });
    expect(onAccentChange).toHaveBeenCalledWith('default');
  });
});
