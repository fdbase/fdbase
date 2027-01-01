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
  refreshUpdates: vi.fn(async () => {}),
  refreshSpaces: vi.fn(async () => {}),
  setPluginEnabled: vi.fn(async () => ({})),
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
    versionInfo: { version: '1.2.3' },
    updateCheck: null,
  }),
  useAppActions: () => ({
    setTheme: mockStore.setTheme,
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
  apiClient: {},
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
  listProviders: vi.fn(async () => []),
  listSpaces: vi.fn(async () => []),
  listUpdateJobs: vi.fn(async () => []),
  listUpdateReleases: vi.fn(async () => []),
  syncBackupToRemote: vi.fn(async () => ({})),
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
  it('defines exactly 3 groups and 10 items with general as the first default item', () => {
    expect(SETTINGS_NAV_GROUPS.map((g) => g.label)).toEqual([
      '基础设置',
      '工作区与团队',
      '数据与治理',
    ]);
    expect(SETTINGS_NAV_ITEMS.map((item) => item.id)).toEqual([
      'general',
      'appearance',
      'providers',
      'spaces',
      'plugins',
      'members',
      'security',
      'backup',
      'approvals',
      'audit',
    ]);
    expect(SETTINGS_NAV_ITEMS.map((item) => item.icon)).toEqual([
      'SlidersHorizontal',
      'Palette',
      'Cpu',
      'FolderKanban',
      'Blocks',
      'Users',
      'KeyRound',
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

  it('defaults to general, splits appearance & backup cleanly, renders 3 groups/10 items and user footer', async () => {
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
    // Compact bottom user/role footer
    expect(text).toContain('Alice');
    expect(text).toContain('所有者');

    const navBtns = findAllNodes(container!, (n) =>
      (n.getAttribute('class') ?? '').includes('live-settings-nav-btn'),
    );
    expect(navBtns).toHaveLength(10);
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
    expect(getInnerClass()).not.toContain('is-wide');

    await clickNav('数据备份');
    expect(collectText(container!)).toContain('加密备份与恢复');
    expect(getInnerClass()).not.toContain('is-wide');

    await clickNav('审计日志');
    expect(getInnerClass()).toContain('is-wide');

    expect(observed).toEqual(['appearance', 'backup', 'audit']);
  });

  it('filters via fuzzy search, jumps to section on click, and handles Esc + IME guard cleanly', async () => {
    const onBack = vi.fn();
    const onSectionChange = vi.fn();

    await act(async () => {
      root!.render(
        <SettingsView
          onBackToWorkspace={onBack}
          onSectionChange={onSectionChange}
        />,
      );
    });

    const getSearchInput = () =>
      findAllNodes(container!, (n) =>
        (n.getAttribute('class') ?? '').includes('settings-search-input'),
      )[0];

    // 1. IME-composing Escape must be ignored
    await act(async () => {
      (
        getReactProps(getSearchInput()).onKeyDown as (e: unknown) => void
      )({
        key: 'Escape',
        keyCode: 229,
        nativeEvent: { isComposing: true, keyCode: 229 },
        preventDefault: vi.fn(),
      });
    });
    expect(onBack).not.toHaveBeenCalled();

    // 2. Non-IME Escape when search is empty calls onBackToWorkspace
    await act(async () => {
      (
        getReactProps(getSearchInput()).onKeyDown as (e: unknown) => void
      )({
        key: 'Escape',
        keyCode: 27,
        nativeEvent: { isComposing: false, keyCode: 27 },
        preventDefault: vi.fn(),
      });
    });
    expect(onBack).toHaveBeenCalledTimes(1);

    // 3. Typing query shows filtered results; Esc clears query without exiting
    await act(async () => {
      (
        getReactProps(getSearchInput()).onChange as (e: unknown) => void
      )({ target: { value: '主题' } });
    });

    const results = findAllNodes(container!, (n) =>
      (n.getAttribute('class') ?? '').includes('settings-search-result-btn'),
    );
    expect(results.length).toBeGreaterThan(0);

    await act(async () => {
      (
        getReactProps(getSearchInput()).onKeyDown as (e: unknown) => void
      )({
        key: 'Escape',
        keyCode: 27,
        nativeEvent: { isComposing: false, keyCode: 27 },
        preventDefault: vi.fn(),
      });
    });
    // Still 1 call (cleared search instead of exiting)
    expect(onBack).toHaveBeenCalledTimes(1);

    // 4. Search again and click result -> jumps to appearance & clears search
    await act(async () => {
      (
        getReactProps(getSearchInput()).onChange as (e: unknown) => void
      )({ target: { value: '主题' } });
    });
    const themeResult = findAllNodes(container!, (n) =>
      (n.getAttribute('class') ?? '').includes('settings-search-result-btn'),
    )[0];
    await act(async () => {
      (getReactProps(themeResult).onClick as () => void)();
    });

    expect(onSectionChange).toHaveBeenCalledWith('appearance');
    expect(collectText(container!)).toContain('当前设备主题');
  });

  it('normalizes legacy section props seamlessly without crashing', async () => {
    await act(async () => {
      root!.render(<SettingsView section="theme" />);
    });
    expect(collectText(container!)).toContain('当前设备主题');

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
});
