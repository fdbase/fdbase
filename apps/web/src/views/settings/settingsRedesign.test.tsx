import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMiniDom, type MiniNode } from '../../test/miniDom';
import type { LiveSettingsSection } from '../../hooks/useSettings';
import {
  SETTINGS_NAV_GROUPS,
  SETTINGS_NAV_ITEMS,
  WIDE_SETTINGS_SECTIONS,
  normalizeSettingsSection,
  searchSettings,
} from './settingsSearch';

const NODE_FS_SPECIFIER = 'node:fs';
const { readFileSync } = (await import(NODE_FS_SPECIFIER)) as {
  readFileSync(path: URL, encoding: 'utf8'): string;
};

const mockStore = vi.hoisted(() => ({
  setTheme: vi.fn(),
  setThemePack: vi.fn(),
  setAccentColor: vi.fn(),
  refreshUpdates: vi.fn(async () => {}),
  refreshSpaces: vi.fn(async () => {}),
  setPluginEnabled: vi.fn(async () => ({})),
  listProviders: vi.fn(async () => [] as Array<Record<string, unknown>>),
  testProvider: vi.fn(async () => ({})),
  listSessions: vi.fn(async () => [] as Array<Record<string, unknown>>),
  listApiTokens: vi.fn(async () => [] as Array<Record<string, unknown>>),
  listShareLinks: vi.fn(async () => [] as Array<Record<string, unknown>>),
  listOidcProviders: vi.fn(async () => [] as Array<Record<string, unknown>>),
}));

vi.mock('../../state/app-store', () => ({
  useAppSession: () => ({
    user: {
      id: 'user-1',
      org_id: 'org-1',
      email: 'alice@example.com',
      display_name: 'Alice',
      avatar_color: 'neutral',
      role: 'owner' as const,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00Z',
    },
    org: { id: 'org-1', name: 'Acme Studio', slug: 'acme' },
    theme: 'system',
    themePack: 'tone-paper-light',
    accentColor: 'default',
    versionInfo: { version: '1.2.3' },
    updateCheck: null,
  }),
  useAppActions: () => ({
    setTheme: mockStore.setTheme,
    setThemePack: mockStore.setThemePack,
    setAccentColor: mockStore.setAccentColor,
    refreshUpdates: mockStore.refreshUpdates,
    refreshSpaces: mockStore.refreshSpaces,
    setPluginEnabled: mockStore.setPluginEnabled,
  }),
  useAppWorkspace: () => ({
    spaces: [],
    activeSpaceId: null,
    enabledPlugins: {},
    isPluginEnabled: () => true,
  }),
  useAppApprovals: () => ({
    approvals: [],
    pendingApprovalCount: 0,
  }),
}));

vi.mock('../../api/client', () => ({
  apiClient: {
    listSessions: mockStore.listSessions,
    listApiTokens: mockStore.listApiTokens,
    listShareLinks: mockStore.listShareLinks,
    listOidcProviders: mockStore.listOidcProviders,
  },
  humanizeApiError: (err: unknown) =>
    err instanceof Error ? err.message : String(err),
}));

vi.mock('../../api/endpoints', () => ({
  applyUpdate: vi.fn(async () => ({})),
  checkUpdates: vi.fn(async () => ({
    current_version: '1.2.3',
    latest_version: '1.2.3',
    channel: 'stable',
    update_available: false,
  })),
  createEncryptedBackup: vi.fn(async () => ({})),
  fetchSettings: vi.fn(async () => ({
    site_name: 'FDBase',
    default_theme: 'system',
    update_channel: 'stable',
    update_manifest_url: null,
  })),
  fetchUsage: vi.fn(async () => ({
    total_requests: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    by_model: [],
  })),
  getUpdateProgress: vi.fn(async () => null),
  listAuditLogs: vi.fn(async () => []),
  listMembers: vi.fn(async () => []),
  listProviders: mockStore.listProviders,
  listSpaces: vi.fn(async () => []),
  listUpdateJobs: vi.fn(async () => []),
  listUpdateReleases: vi.fn(async () => []),
  syncBackupToRemote: vi.fn(async () => ({})),
  testProvider: mockStore.testProvider,
  updateSettings: vi.fn(async (body: Record<string, unknown>) => ({
    site_name: body.site_name ?? 'FDBase',
    default_theme: body.default_theme ?? 'system',
    update_channel: body.update_channel ?? 'stable',
    update_manifest_url: body.update_manifest_url ?? null,
  })),
  verifyOrRestoreBackup: vi.fn(async () => ({})),
  verifyUpdateManifest: vi.fn(async () => ({})),
}));

import { SettingsView } from '../SettingsView';
import { HiddenTechDetail, SettingsOptionCards } from './SettingsVisualControls';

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

describe('settingsSearch: grouped nav IA, fuzzy search & legacy alias normalization', () => {
  it('defines exactly 3 groups and 12 items with general first and typography right below appearance', () => {
    expect(SETTINGS_NAV_GROUPS.map((g) => g.label)).toEqual([
      '基础设置',
      '工作区与团队',
      '数据与治理',
    ]);
    expect(SETTINGS_NAV_ITEMS.map((item) => item.id)).toEqual([
      'general',
      'appearance',
      'typography',
      'providers',
      'spaces',
      'plugins',
      'members',
      'security',
      'connect',
      'backup',
      'approvals',
      'audit',
    ]);
    expect(SETTINGS_NAV_ITEMS.map((item) => item.icon)).toEqual([
      'SlidersHorizontal',
      'Palette',
      'Type',
      'Cpu',
      'FolderKanban',
      'Blocks',
      'Users',
      'KeyRound',
      'Globe',
      'DatabaseBackup',
      'CheckSquare',
      'ScrollText',
    ]);
    expect([...WIDE_SETTINGS_SECTIONS].sort()).toEqual([
      'approvals',
      'audit',
      'plugins',
    ]);
  });

  it('fuzzy-matches Chinese, English, multi-token, and subsequence queries', () => {
    expect(searchSettings('')).toEqual([]);
    expect(searchSettings('   ')).toEqual([]);

    const themeHits = searchSettings('主题');
    expect(themeHits.length).toBeGreaterThan(0);
    expect(themeHits[0].section).toBe('appearance');

    const fontSizeHits = searchSettings('字号');
    expect(fontSizeHits.length).toBeGreaterThan(0);
    expect(fontSizeHits[0].section).toBe('typography');

    const fontPresetHits = searchSettings('misans');
    expect(fontPresetHits.length).toBeGreaterThan(0);
    expect(fontPresetHits[0].section).toBe('typography');

    const typographyHits = searchSettings('typography');
    expect(typographyHits.length).toBeGreaterThan(0);
    expect(typographyHits[0].section).toBe('typography');

    const accentHits = searchSettings('accent');
    expect(accentHits.some((r) => r.anchorId === 'appearance-accent-color')).toBe(true);

    const packHits = searchSettings('主题包');
    expect(packHits.some((r) => r.anchorId === 'appearance-theme-pack')).toBe(true);

    const englishModelHits = searchSettings('openai');
    expect(englishModelHits.length).toBeGreaterThan(0);
    expect(englishModelHits[0].section).toBe('providers');

    const multiTokenHits = searchSettings('加密 备份');
    expect(multiTokenHits.length).toBeGreaterThan(0);
    expect(multiTokenHits[0].section).toBe('backup');

    const subseqHits = searchSettings('bckp');
    expect(subseqHits.some((r) => r.section === 'backup')).toBe(true);

    expect(searchSettings('zzzz-not-found-999')).toEqual([]);
  });

  it('normalizes legacy and unknown section names safely', () => {
    expect(normalizeSettingsSection(undefined)).toBe('general');
    expect(normalizeSettingsSection('models')).toBe('providers');
    expect(normalizeSettingsSection('ai')).toBe('providers');
    expect(normalizeSettingsSection('theme')).toBe('appearance');
    expect(normalizeSettingsSection('typography')).toBe('typography');
    expect(normalizeSettingsSection('font')).toBe('typography');
    expect(normalizeSettingsSection('fonts')).toBe('typography');
    expect(normalizeSettingsSection('backups')).toBe('backup');
    expect(normalizeSettingsSection('updates')).toBe('general');
    expect(normalizeSettingsSection('tokens')).toBe('security');
    expect(normalizeSettingsSection('core-plugins')).toBe('plugins');
    expect(normalizeSettingsSection('unknown-legacy-tab')).toBe('general');
  });
});

describe('SettingsView redesign: sidebar, split sections, search jump & back-to-workspace', () => {
  let root: Root | null = null;
  let container: MiniNode | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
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

  it('defaults to general, splits appearance & backup cleanly, and omits redundant subtitles/search/footer', async () => {
    const onBack = vi.fn();
    await act(async () => {
      root!.render(<SettingsView onBackToWorkspace={onBack} />);
    });

    const text = collectText(container!);
    expect(text).toContain('返回工作区');
    expect(text).toContain('基础设置');
    expect(text).toContain('工作区与团队');
    expect(text).toContain('数据与治理');
    expect(text).toContain('站点与更新通道配置');
    expect(text).toContain('增量更新与验签');
    // Appearance & backup are split out of general
    expect(text).not.toContain('当前设备主题');
    expect(text).not.toContain('加密备份与恢复');
    // No redundant page subtitle, search input, or bottom footer
    expect(
      findAllNodes(container!, (n) =>
        (n.getAttribute('class') ?? '').includes('settings-desc'),
      ),
    ).toHaveLength(0);
    expect(
      findAllNodes(container!, (n) =>
        (n.getAttribute('class') ?? '').includes('settings-search-input'),
      ),
    ).toHaveLength(0);
    expect(
      findAllNodes(container!, (n) =>
        (n.getAttribute('class') ?? '').includes('live-settings-footer'),
      ),
    ).toHaveLength(0);

    const navBtns = findAllNodes(container!, (n) =>
      (n.getAttribute('class') ?? '').includes('live-settings-nav-btn'),
    );
    expect(navBtns).toHaveLength(12);
    expect(navBtns[0].getAttribute('aria-current')).toBe('page');

    // Clicking back button invokes onBackToWorkspace
    const backBtn = findAllNodes(container!, (n) =>
      (n.getAttribute('class') ?? '').includes('settings-back-btn'),
    )[0];
    expect(backBtn).toBeDefined();
    await act(async () => {
      (getReactProps(backBtn).onClick as () => void)();
    });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('switches sections across general, appearance, backup, and wide sections (audit/plugins)', async () => {
    const observed: LiveSettingsSection[] = [];
    await act(async () => {
      root!.render(
        <SettingsView
          onSectionChange={(sec) => {
            observed.push(sec);
          }}
        />,
      );
    });

    const clickNav = async (label: string) => {
      const btn = findAllNodes(
        container!,
        (n) =>
          (n.getAttribute('class') ?? '').includes('live-settings-nav-btn') &&
          collectText(n).includes(label),
      )[0];
      expect(btn).toBeDefined();
      await act(async () => {
        (getReactProps(btn).onClick as () => void)();
      });
    };

    const getInnerClass = () =>
      findAllNodes(container!, (n) =>
        (n.getAttribute('class') ?? '').includes('live-settings-inner'),
      )[0]?.getAttribute('class') ?? '';

    expect(getInnerClass()).not.toContain('is-wide');

    await clickNav('外观');
    expect(collectText(container!)).toContain('当前设备主题');
    expect(collectText(container!)).toContain('组织默认主题');
    expect(collectText(container!)).toContain('字体与排版');
    expect(getInnerClass()).not.toContain('is-wide');

    await clickNav('字体与排版');
    expect(collectText(container!)).toContain('界面字号');
    expect(collectText(container!)).toContain('字体方案');
    expect(getInnerClass()).not.toContain('is-wide');

    await clickNav('数据备份');
    expect(collectText(container!)).toContain('加密备份与恢复');
    expect(getInnerClass()).not.toContain('is-wide');

    await clickNav('审计日志');
    expect(getInnerClass()).toContain('is-wide');

    expect(observed).toEqual(['appearance', 'typography', 'backup', 'audit']);
  });

  it('handles Esc to return to workspace while respecting IME composition guard', async () => {
    const onBack = vi.fn();
    let capturedKeydown: ((e: unknown) => void) | null = null;
    const origAdd = window.addEventListener.bind(window);
    const addSpy = vi
      .spyOn(window, 'addEventListener')
      .mockImplementation((type: string, listener: EventListenerOrEventListenerObject, opts?: unknown) => {
        if (type === 'keydown' && typeof listener === 'function') {
          capturedKeydown = listener as (e: unknown) => void;
        }
        return origAdd(type, listener, opts as AddEventListenerOptions);
      });

    try {
      await act(async () => {
        root!.render(<SettingsView onBackToWorkspace={onBack} />);
      });
      expect(capturedKeydown).not.toBeNull();

      // 1. IME-composing Escape must be ignored
      await act(async () => {
        capturedKeydown?.({
          key: 'Escape',
          keyCode: 229,
          isComposing: true,
          defaultPrevented: false,
          target: null,
          preventDefault: vi.fn(),
        });
      });
      expect(onBack).not.toHaveBeenCalled();

      // 2. Non-IME Escape calls onBackToWorkspace
      await act(async () => {
        capturedKeydown?.({
          key: 'Escape',
          keyCode: 27,
          isComposing: false,
          defaultPrevented: false,
          target: null,
          preventDefault: vi.fn(),
        });
      });
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      addSpy.mockRestore();
    }
  });

  it('normalizes legacy section props seamlessly without crashing', async () => {
    await act(async () => {
      root!.render(<SettingsView section="theme" />);
    });
    expect(collectText(container!)).toContain('当前设备主题');

    await act(async () => {
      root!.render(<SettingsView section="font" />);
    });
    expect(collectText(container!)).toContain('界面字号');
    expect(collectText(container!)).toContain('字体方案');

    await act(async () => {
      root!.render(<SettingsView section="fonts" />);
    });
    expect(collectText(container!)).toContain('界面字号');

    await act(async () => {
      root!.render(<SettingsView section="backups" />);
    });
    expect(collectText(container!)).toContain('加密备份与恢复');
  });

  it('verifies dedicated Settings shell contract in App.tsx and ZCode CSS layout dimensions', () => {
    const appSource = readFileSync(
      new URL('../../App.tsx', import.meta.url),
      'utf8',
    );
    const settingsCss = readFileSync(
      new URL('../settings-view.css', import.meta.url),
      'utf8',
    );

    expect(appSource).toContain('isSettingsMode');
    expect(appSource).toContain('isSettingsMode={isSettingsMode}');
    expect(appSource).toContain('!isSettingsMode ? (');
    expect(appSource).toContain('lastWorkspaceSectionRef');
    expect(appSource).toContain('onBackToWorkspace={handleBackToWorkspace}');

    const sidePaneTypesSrc = readFileSync(
      new URL('../../shell/sidepane/sidePaneTypes.ts', import.meta.url),
      'utf8',
    );
    expect(sidePaneTypesSrc).toContain("'settings'");
    expect(sidePaneTypesSrc).toContain("'approvals'");

    expect(settingsCss).toContain('width: 248px;');
    expect(settingsCss).toContain('max-width: 740px;');
    expect(settingsCss).toContain('max-width: 920px;');
    expect(settingsCss).toContain('height: 34px;');
  });

  it('renders Nano Banana visual theme cards in Appearance, channel/mode cards in General & Backup, and collapsible advanced options', async () => {
    await act(async () => {
      root!.render(<SettingsView section="appearance" />);
    });

    const themeRadios = findAllNodes(
      container!,
      (n) =>
        n.getAttribute('role') === 'radio' &&
        (n.getAttribute('class') ?? '').includes('settings-option-card'),
    );
    // 3 cards for device theme + 3 cards for org default theme
    expect(themeRadios).toHaveLength(6);

    // Appearance is decluttered: no inline font preset cards or font-size slider; shows clean drill-down row
    expect(
      findAllNodes(
        container!,
        (n) => (n.getAttribute('class') ?? '').includes('settings-font-family-card'),
      ),
    ).toHaveLength(0);
    expect(
      findAllNodes(
        container!,
        (n) => n.getAttribute('id') === 'settings-ui-font-size',
      ),
    ).toHaveLength(0);

    const drilldownSummary = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'appearance-typography-summary',
    )[0];
    expect(drilldownSummary).toBeDefined();
    expect(collectText(drilldownSummary)).toContain('HarmonyOS Sans');
    expect(collectText(drilldownSummary)).toContain('14px');

    const previewImgs = findAllNodes(
      container!,
      (n) => n.tagName === 'IMG' && (n.getAttribute('class') ?? '').includes('settings-option-card-img'),
    );
    expect(previewImgs).toHaveLength(6);
    expect(previewImgs.map((img) => img.getAttribute('src'))).toEqual([
      '/settings/theme-system.png',
      '/settings/theme-light.png',
      '/settings/theme-dark.png',
      '/settings/theme-system.png',
      '/settings/theme-light.png',
      '/settings/theme-dark.png',
    ]);
    // Zero redundant subtitles on Appearance page
    expect(
      findAllNodes(container!, (n) =>
        (n.getAttribute('class') ?? '').includes('settings-desc'),
      ),
    ).toHaveLength(0);
    expect(
      findAllNodes(container!, (n) =>
        (n.getAttribute('class') ?? '').includes('settings-row-sub'),
      ),
    ).toHaveLength(0);

    // Click dark theme card -> updates device theme
    await act(async () => {
      (getReactProps(themeRadios[2]).onClick as () => void)();
    });
    expect(mockStore.setTheme).toHaveBeenCalledWith('dark');

    // Keyboard ArrowRight on SettingsOptionCards selects next option
    const onSelect = vi.fn();
    await act(async () => {
      root!.render(
        <SettingsOptionCards
          ariaLabel="测试选项"
          value="a"
          onChange={onSelect}
          options={[
            { value: 'a', title: '选项 A' },
            { value: 'b', title: '选项 B' },
            { value: 'c', title: '选项 C' },
          ]}
        />,
      );
    });
    const testRadios = findAllNodes(
      container!,
      (n) => n.getAttribute('role') === 'radio',
    );
    expect(String(testRadios[0].getAttribute('aria-checked'))).toBe('true');
    await act(async () => {
      (getReactProps(testRadios[0]).onKeyDown as (e: unknown) => void)({
        key: 'ArrowRight',
        preventDefault: vi.fn(),
      });
    });
    expect(onSelect).toHaveBeenCalledWith('b');

    // General page uses SettingsOptionCards for update channel (stable/beta) & mode and collapses low-level params in <details>
    await act(async () => {
      root!.render(<SettingsView section="general" />);
    });
    const generalRadios = findAllNodes(
      container!,
      (n) => n.getAttribute('role') === 'radio',
    );
    // 2 update channels (stable, beta) + 2 update modes (binary, docker)
    expect(generalRadios).toHaveLength(4);
    const generalDetails = findAllNodes(
      container!,
      (n) => n.tagName === 'DETAILS',
    );
    expect(generalDetails.length).toBeGreaterThanOrEqual(2);
    expect(
      findAllNodes(container!, (n) =>
        (n.getAttribute('class') ?? '').includes('settings-row-icon'),
      ).length,
    ).toBeGreaterThanOrEqual(3);

    // Backup page uses SettingsOptionCards for restore mode
    await act(async () => {
      root!.render(<SettingsView section="backup" />);
    });
    const backupRadios = findAllNodes(
      container!,
      (n) => n.getAttribute('role') === 'radio',
    );
    expect(backupRadios).toHaveLength(2);
  });

  it('drills down from Appearance to dedicated Typography section with zero-jargon preview, size presets & 2x2 font cards', async () => {
    const observed: LiveSettingsSection[] = [];
    await act(async () => {
      root!.render(
        <SettingsView
          initialSection="appearance"
          onSectionChange={(sec) => {
            observed.push(sec);
          }}
        />,
      );
    });

    const drilldownBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'appearance-typography-drilldown',
    )[0];
    expect(drilldownBtn).toBeDefined();
    await act(async () => {
      (getReactProps(drilldownBtn).onClick as () => void)();
    });

    expect(observed).toEqual(['typography']);
    const inner = findAllNodes(
      container!,
      (n) => n.getAttribute('data-settings-section') === 'typography',
    );
    expect(inner).toHaveLength(1);

    const text = collectText(container!);
    expect(text).toContain('字体与排版');
    expect(text).toContain('界面字号');
    expect(text).toContain('字体方案');
    expect(text).toContain('实时预览');

    // Editorial preview must stay free of developer jargon
    const preview = findAllNodes(
      container!,
      (n) => n.getAttribute('data-testid') === 'typography-live-preview',
    )[0];
    expect(preview).toBeDefined();
    const previewText = collectText(preview);
    expect(previewText).not.toContain('text-lg');
    expect(previewText).not.toContain('var(--text-body)');
    expect(previewText).not.toContain('--ui-font-size');
    expect(previewText).not.toContain('16 / 14 / 13 / 12px');

    // Default state hides Reset button
    expect(
      findAllNodes(
        container!,
        (n) => n.getAttribute('data-testid') === 'typography-reset-btn',
      ),
    ).toHaveLength(0);

    // Quick size presets: 13px, 14px, 16px, 18px
    const presetBtns = findAllNodes(
      container!,
      (n) => (n.getAttribute('class') ?? '').includes('settings-font-preset-btn'),
    );
    expect(presetBtns.map((btn) => collectText(btn))).toEqual([
      '13px',
      '14px',
      '16px',
      '18px',
    ]);

    // 4 generous 2x2 Tone UI font preset cards
    const fontPresetRadios = findAllNodes(
      container!,
      (n) =>
        n.getAttribute('role') === 'radio' &&
        (n.getAttribute('class') ?? '').includes('settings-font-family-card'),
    );
    expect(fontPresetRadios).toHaveLength(4);
    expect(fontPresetRadios.map((card) => collectText(card))).toEqual([
      expect.stringContaining('HarmonyOS Sans'),
      expect.stringContaining('OPPO Sans 4.0'),
      expect.stringContaining('MiSans VF'),
      expect.stringContaining('系统原生'),
    ]);
  });

  it('hides raw technical values by default in HiddenTechDetail, ProvidersSection, and SecuritySection with copy + eye reveal', async () => {
    const writeText = vi.fn(async () => {});
    const prevNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
      writable: true,
    });

    try {
      // 1. Direct HiddenTechDetail behavior: hidden by default, copy works, eye toggles reveal
      await act(async () => {
        root!.render(
          <HiddenTechDetail
            label="接口地址"
            value="https://secret-gateway.internal/v1"
          />,
        );
      });
      expect(collectText(container!)).toContain('接口地址');
      expect(collectText(container!)).not.toContain('https://secret-gateway.internal/v1');

      const copyBtn = findAllNodes(
        container!,
        (n) => n.getAttribute('aria-label') === '复制接口地址',
      )[0];
      expect(copyBtn).toBeDefined();
      await act(async () => {
        await (getReactProps(copyBtn).onClick as () => Promise<void>)();
      });
      expect(writeText).toHaveBeenCalledWith('https://secret-gateway.internal/v1');
      expect(
        findAllNodes(
          container!,
          (n) => n.getAttribute('aria-label') === '已复制接口地址',
        ),
      ).toHaveLength(1);

      const revealBtn = findAllNodes(
        container!,
        (n) => n.getAttribute('aria-label') === '查看接口地址',
      )[0];
      expect(revealBtn).toBeDefined();
      await act(async () => {
        (getReactProps(revealBtn).onClick as () => void)();
      });
      expect(collectText(container!)).toContain('https://secret-gateway.internal/v1');

      const hideBtn = findAllNodes(
        container!,
        (n) => n.getAttribute('aria-label') === '隐藏接口地址',
      )[0];
      expect(hideBtn).toBeDefined();
      await act(async () => {
        (getReactProps(hideBtn).onClick as () => void)();
      });
      expect(collectText(container!)).not.toContain('https://secret-gateway.internal/v1');

      // 2. ProvidersSection: empty state omits mock://local; populated state hides base_url & collapses test tech details
      mockStore.listProviders.mockResolvedValueOnce([]);
      await act(async () => {
        root!.render(<SettingsView section="providers" />);
      });
      expect(collectText(container!)).not.toContain('mock://local');

      mockStore.listProviders.mockResolvedValueOnce([
        {
          id: 'prov-1',
          org_id: 'org-1',
          name: 'OpenAI Prod',
          kind: 'openai_compatible',
          base_url: 'https://api.openai.com/v1',
          default_model: 'gpt-4o',
          models: ['gpt-4o'],
          is_default: true,
          enabled: true,
          has_api_key: true,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ]);
      mockStore.testProvider.mockResolvedValueOnce({
        ok: true,
        message: '连接成功',
        latency_ms: 120,
        ttft_ms: 45,
        tested_model: 'gpt-4o',
        resolved_url: 'https://api.openai.com/v1/chat/completions',
        upstream_request_id: 'req_secret_987',
      });
      await act(async () => {
        root!.render(<SettingsView section="appearance" />);
      });
      await act(async () => {
        root!.render(<SettingsView section="providers" />);
      });
      expect(collectText(container!)).toContain('OpenAI Prod');
      expect(collectText(container!)).toContain('接口地址');
      expect(collectText(container!)).not.toContain('https://api.openai.com/v1');

      const testBtn = findAllNodes(
        container!,
        (n) => n.tagName === 'BUTTON' && collectText(n).includes('测试连通性'),
      )[0];
      expect(testBtn).toBeDefined();
      await act(async () => {
        await (getReactProps(testBtn).onClick as () => Promise<void>)();
      });
      expect(collectText(container!)).toContain('技术详情');
      expect(collectText(container!)).not.toContain('https://api.openai.com/v1/chat/completions');
      expect(collectText(container!)).not.toContain('req_secret_987');

      // 3. SecuritySection: hides raw session IP, OIDC issuer_url & client_id by default
      mockStore.listSessions.mockResolvedValueOnce([
        {
          id: 'sess-1',
          user_agent: 'Safari on macOS',
          ip_addr: '203.0.113.42',
          is_current: true,
          created_at: '2026-01-01T00:00:00Z',
          expires_at: '2026-02-01T00:00:00Z',
        },
      ]);
      mockStore.listOidcProviders.mockResolvedValueOnce([
        {
          id: 'oidc-1',
          slug: 'okta',
          display_name: 'Okta SSO',
          issuer_url: 'https://acme.okta.com/oauth2/default',
          client_id: '0oa1234567890abcdef',
          auto_provision: true,
          has_client_secret: true,
          created_at: '2026-01-01T00:00:00Z',
        },
      ]);
      await act(async () => {
        root!.render(<SettingsView section="security" />);
      });
      const secText = collectText(container!);
      expect(secText).toContain('登录 IP');
      expect(secText).toContain('身份源地址');
      expect(secText).toContain('客户端标识');
      expect(secText).not.toContain('203.0.113.42');
      expect(secText).not.toContain('https://acme.okta.com/oauth2/default');
      expect(secText).not.toContain('0oa1234567890abcdef');
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        value: prevNavigator,
        configurable: true,
        writable: true,
      });
    }
  });
});
