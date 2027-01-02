import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApplyUpdateRequest,
  UpdateCheckResponse,
  UpdateProgressSnapshot,
} from '../../api/types';
import { installMiniDom, type MiniNode } from '../../test/miniDom';
import { emitUpdaterLifecycleEvent } from '../../state/updaterLiveBus';
import {
  formatDateTime,
  formatRelativeDateTime,
  parseIsoTimestamp,
} from './settingsFormat';
import {
  DOCKER_UPGRADE_COMMAND,
  formatChannelLabel,
  formatVersionTag,
  normalizeUpdateChannel,
  resolveUpdateCheckStatus,
} from './updaterHelpers';

const mockState = vi.hoisted(() => ({
  updateCheck: null as UpdateCheckResponse | null,
  progress: null as UpdateProgressSnapshot | null,
  refreshUpdates: vi.fn(async () => {}),
  checkUpdates: vi.fn<() => Promise<UpdateCheckResponse>>(async () => ({
    current_version: '1.0.0',
    latest_version: '1.0.0',
    update_available: false,
    notes_md: '',
    channel: 'stable',
    status: 'up_to_date',
    checked_at: '2026-05-01T08:00:00.123456Z',
    deployment_mode: 'binary',
  })),
  applyUpdate: vi.fn<(body: ApplyUpdateRequest) => Promise<unknown>>(
    async (body) => ({
      outcome: {
        target_version: body.target_version,
        rollback_performed: false,
        message: `已成功升级至 v${body.target_version}`,
      },
    }),
  ),
  updateSettings: vi.fn(async (body: Record<string, unknown>) => ({
    site_name: body.site_name ?? 'FDBase',
    default_theme: body.default_theme ?? 'system',
    update_channel: body.update_channel ?? 'stable',
    update_manifest_url: body.update_manifest_url ?? null,
  })),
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
    org: { id: 'org-1', name: 'FDBase Lab', slug: 'fdbase' },
    theme: 'system',
    versionInfo: { version: '1.0.0' },
    updateCheck: mockState.updateCheck,
  }),
  useAppActions: () => ({
    setTheme: vi.fn(),
    refreshUpdates: mockState.refreshUpdates,
    refreshSpaces: vi.fn(async () => {}),
    setPluginEnabled: vi.fn(async () => ({})),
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
  applyUpdate: mockState.applyUpdate,
  checkUpdates: mockState.checkUpdates,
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
  getUpdateProgress: vi.fn(async () => mockState.progress),
  listAuditLogs: vi.fn(async () => []),
  listMembers: vi.fn(async () => []),
  listProviders: vi.fn(async () => []),
  listSpaces: vi.fn(async () => []),
  listUpdateJobs: vi.fn(async () => []),
  listUpdateReleases: vi.fn(async () => []),
  syncBackupToRemote: vi.fn(async () => ({})),
  testProvider: vi.fn(async () => ({})),
  updateSettings: mockState.updateSettings,
  verifyOrRestoreBackup: vi.fn(async () => ({})),
  verifyUpdateManifest: vi.fn(async () => ({})),
}));

vi.mock('./ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    confirmLabel,
    onConfirm,
  }: {
    open: boolean;
    title: string;
    description: string;
    confirmLabel: string;
    onConfirm: () => void;
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        <p>{description}</p>
        <button type="button" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    ) : null,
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

describe('settingsFormat & updaterHelpers: time formatting, channels & honest status resolution', () => {
  it('parses RFC3339 microsecond timestamps and formats local/relative Chinese time without raw ISO strings', () => {
    const baseNow = Date.parse('2026-05-01T10:00:00.000Z');
    const microIso = '2026-05-01T09:59:30.654321Z';

    expect(parseIsoTimestamp(microIso)).not.toBeNull();
    expect(formatRelativeDateTime(microIso, baseNow)).toBe('刚刚');
    expect(
      formatRelativeDateTime('2026-05-01T09:47:30.123456Z', baseNow),
    ).toBe('12 分钟前');
    expect(
      formatRelativeDateTime('2026-05-01T07:00:00.000000Z', baseNow),
    ).toBe('3 小时前');
    expect(
      formatRelativeDateTime('2026-04-29T10:00:00.000000Z', baseNow),
    ).toBe('2 天前');

    const older = formatRelativeDateTime('2026-04-01T08:15:00.987654Z', baseNow);
    expect(older).not.toContain('T08:15:00');
    expect(older).not.toContain('Z');
    expect(older).toMatch(/\d{4}\/\d{2}\/\d{2}/);

    const formatted = formatDateTime('2026-05-01T08:30:00.123456Z');
    expect(formatted).not.toContain('T08:30');
    expect(formatted).not.toContain('Z');

    // Invalid or empty inputs never leak raw strings
    expect(formatDateTime(null)).toBe('—');
    expect(formatDateTime('not-a-timestamp')).toBe('—');
    expect(formatRelativeDateTime('not-a-timestamp', baseNow)).toBe('—');
  });

  it('normalizes update channels strictly to stable/beta and formats version tags cleanly', () => {
    expect(normalizeUpdateChannel('stable')).toBe('stable');
    expect(normalizeUpdateChannel('beta')).toBe('beta');
    expect(normalizeUpdateChannel('nightly')).toBe('stable');
    expect(normalizeUpdateChannel('canary')).toBe('stable');
    expect(normalizeUpdateChannel(undefined)).toBe('stable');

    expect(formatChannelLabel('stable')).toBe('稳定版');
    expect(formatChannelLabel('beta')).toBe('预览版');
    expect(formatChannelLabel('nightly')).toBe('稳定版');

    expect(formatVersionTag('1.0.0')).toBe('v1.0.0');
    expect(formatVersionTag('v1.0.0')).toBe('v1.0.0');
    expect(formatVersionTag(null)).toBe('—');
  });

  it('never resolves up_to_date when unconfigured, failed, or latest_version is missing', () => {
    expect(resolveUpdateCheckStatus(null)).toBe('unchecked');
    expect(
      resolveUpdateCheckStatus({
        current_version: '1.0.0',
        latest_version: null,
        update_available: false,
        notes_md: '',
        channel: 'stable',
        status: 'unconfigured',
        message: 'No update manifest URL configured',
      }),
    ).toBe('unconfigured');
    expect(
      resolveUpdateCheckStatus({
        current_version: '1.0.0',
        latest_version: null,
        update_available: false,
        notes_md: '',
        channel: 'stable',
        status: 'check_failed',
        message: 'DNS lookup failed',
      }),
    ).toBe('check_failed');
    expect(
      resolveUpdateCheckStatus({
        current_version: '1.0.0',
        latest_version: null,
        update_available: false,
        notes_md: '',
        channel: 'stable',
        status: 'up_to_date',
      }),
    ).toBe('unconfigured');
    expect(
      resolveUpdateCheckStatus({
        current_version: '1.0.0',
        latest_version: null,
        update_available: false,
        notes_md: '',
        channel: 'stable',
      }),
    ).toBe('unconfigured');
    expect(
      resolveUpdateCheckStatus({
        current_version: '1.0.0',
        latest_version: '1.0.0',
        update_available: false,
        notes_md: '',
        channel: 'stable',
        status: 'up_to_date',
      }),
    ).toBe('up_to_date');
    expect(
      resolveUpdateCheckStatus({
        current_version: '1.0.0',
        latest_version: '1.1.0',
        update_available: true,
        notes_md: '- Bug fixes',
        channel: 'stable',
        status: 'available',
      }),
    ).toBe('available');
  });
});

describe('GeneralSettings updater UI: 4 states, channels, Docker guidance, one-click apply & advanced disclosure', () => {
  let root: Root | null = null;
  let container: MiniNode | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.updateCheck = null;
    mockState.progress = null;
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

  it('offers only stable (稳定版) and beta (预览版) channels and removes nightly', async () => {
    await act(async () => {
      root!.render(<SettingsView section="general" />);
    });

    const channelGroup = findAllNodes(
      container!,
      (n) => n.getAttribute('id') === 'settings-update-channel',
    )[0];
    expect(channelGroup).toBeDefined();

    const channelRadios = findAllNodes(
      channelGroup,
      (n) => n.getAttribute('role') === 'radio',
    );
    expect(channelRadios).toHaveLength(2);
    expect(channelRadios.map((n) => collectText(n).trim())).toEqual([
      '稳定版',
      '预览版',
    ]);
    expect(collectText(container!)).not.toContain('每日构建');
    expect(collectText(container!)).not.toContain('nightly');
  });

  it('renders honest unconfigured state without green 已是最新 pill or idle 0% progress bar', async () => {
    mockState.updateCheck = {
      current_version: '1.0.0',
      latest_version: null,
      update_available: false,
      notes_md: '',
      channel: 'stable',
      status: 'unconfigured',
      message: 'No update manifest URL configured',
      checked_at: '2026-05-01T08:00:00.123456Z',
      deployment_mode: 'binary',
    };

    await act(async () => {
      root!.render(<SettingsView section="general" />);
    });

    const text = collectText(container!);
    expect(text).toContain('未配置更新源');
    expect(text).not.toContain('已是最新');
    expect(text).not.toContain('2026-05-01T08:00:00');
    expect(
      findAllNodes(container!, (n) =>
        (n.getAttribute('class') ?? '').includes('is-ok'),
      ),
    ).toHaveLength(0);
    // Idle progress bar must not clutter the default view
    expect(
      findAllNodes(container!, (n) => n.getAttribute('role') === 'progressbar'),
    ).toHaveLength(0);
  });

  it('renders honest check_failed state with diagnostic reason and danger pill', async () => {
    mockState.updateCheck = {
      current_version: '1.0.0',
      latest_version: null,
      update_available: false,
      notes_md: '',
      channel: 'beta',
      status: 'check_failed',
      message: 'Upstream manifest returned HTTP 503',
      checked_at: '2026-05-01T08:05:00.999999Z',
      deployment_mode: 'binary',
    };

    await act(async () => {
      root!.render(<SettingsView section="general" />);
    });

    const text = collectText(container!);
    expect(text).toContain('检查失败');
    expect(text).toContain('Upstream manifest returned HTTP 503');
    expect(text).not.toContain('已是最新');
    expect(text).not.toContain('2026-05-01T08:05:00');
    expect(
      findAllNodes(container!, (n) =>
        (n.getAttribute('class') ?? '').includes('is-ok'),
      ),
    ).toHaveLength(0);
    expect(
      findAllNodes(container!, (n) =>
        (n.getAttribute('class') ?? '').includes('is-danger'),
      ).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('renders verified up_to_date state with green 已是最新 pill and formatted checked_at', async () => {
    mockState.updateCheck = {
      current_version: '1.0.0',
      latest_version: '1.0.0',
      update_available: false,
      notes_md: '',
      channel: 'stable',
      status: 'up_to_date',
      checked_at: '2026-05-01T08:10:00.000123Z',
      deployment_mode: 'binary',
    };

    await act(async () => {
      root!.render(<SettingsView section="general" />);
    });

    const text = collectText(container!);
    expect(text).toContain('已是最新');
    expect(text).not.toContain('2026-05-01T08:10:00');
    expect(
      findAllNodes(
        container!,
        (n) =>
          (n.getAttribute('class') ?? '').includes('settings-pill is-ok') &&
          collectText(n).includes('已是最新'),
      ).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('renders available state with release notes, one-click binary upgrade, and collapsed advanced disclosure', async () => {
    mockState.updateCheck = {
      current_version: '1.0.0',
      latest_version: '1.2.0',
      update_available: true,
      notes_md: '- 新增自动增量更新\n- 修复若干界面问题',
      channel: 'stable',
      status: 'available',
      published_at: '2026-05-01T07:00:00.456789Z',
      checked_at: '2026-05-01T08:15:00.123456Z',
      deployment_mode: 'binary',
    };
    mockState.progress = {
      phase: 'downloading',
      current_version: '1.0.0',
      target_version: '1.2.0',
      downloaded_bytes: 512000,
      progress_percent: 45,
      rollback_performed: false,
      updated_at: '2026-05-01T08:16:00.000000Z',
    };

    await act(async () => {
      root!.render(<SettingsView section="general" />);
    });

    const text = collectText(container!);
    expect(text).toContain('发现新版本 v1.2.0');
    expect(text).toContain('新增自动增量更新');
    expect(text).toContain('修复若干界面问题');
    expect(text).toContain('一键升级至 v1.2.0');
    expect(text).toContain('高级 / 离线手动验签与升级');
    expect(text).not.toContain('2026-05-01T07:00:00');
    expect(text).not.toContain('2026-05-01T08:15:00');

    // Progress bar renders when active
    const progressBars = findAllNodes(
      container!,
      (n) => n.getAttribute('role') === 'progressbar',
    );
    expect(progressBars).toHaveLength(1);
    expect(String(progressBars[0].getAttribute('aria-valuenow'))).toBe('45');

    // Advanced disclosure exists and is collapsed by default while keeping raw manual inputs accessible
    const updaterSection = findAllNodes(
      container!,
      (n) => n.getAttribute('data-settings-anchor') === 'general-updater',
    )[0];
    const detailsEl = findAllNodes(
      updaterSection,
      (n) => n.tagName === 'DETAILS',
    )[0];
    expect(detailsEl).toBeDefined();
    expect(detailsEl.getAttribute('open')).toBeNull();
    expect(
      findAllNodes(
        detailsEl,
        (n) => n.getAttribute('id') === 'updater-manifest-b64',
      ),
    ).toHaveLength(1);
    expect(
      findAllNodes(
        detailsEl,
        (n) => n.getAttribute('id') === 'apply-binary-path',
      ),
    ).toHaveLength(1);

    // Click one-click upgrade button -> opens confirm dialog -> confirm calls applyUpdate with simplified payload
    const oneClickBtn = findAllNodes(
      container!,
      (n) =>
        n.tagName === 'BUTTON' &&
        collectText(n).includes('一键升级至 v1.2.0'),
    )[0];
    expect(oneClickBtn).toBeDefined();

    await act(async () => {
      (getReactProps(oneClickBtn).onClick as () => void)();
    });

    const confirmBtn = findAllNodes(
      document.body as unknown as MiniNode,
      (n) => n.tagName === 'BUTTON' && collectText(n).trim() === '确认升级',
    )[0];
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      await (getReactProps(confirmBtn).onClick as () => Promise<void>)();
    });

    expect(mockState.applyUpdate).toHaveBeenCalledWith({
      target_version: '1.2.0',
      mode: 'binary',
    });
  });

  it('shows copyable docker compose guide instead of binary one-click button in docker deployment mode', async () => {
    const writeText = vi.fn(async () => {});
    const prevNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
      writable: true,
    });

    try {
      mockState.updateCheck = {
        current_version: '1.0.0',
        latest_version: '1.3.0',
        update_available: true,
        notes_md: '- Docker image optimization',
        channel: 'stable',
        status: 'available',
        published_at: '2026-05-01T07:00:00Z',
        checked_at: '2026-05-01T08:20:00Z',
        deployment_mode: 'docker',
      };

      await act(async () => {
        root!.render(<SettingsView section="general" />);
      });

      const text = collectText(container!);
      expect(text).toContain('发现新版本 v1.3.0');
      expect(text).toContain(DOCKER_UPGRADE_COMMAND);
      expect(text).not.toContain('一键升级至 v1.3.0');

      const copyBtn = findAllNodes(
        container!,
        (n) => n.getAttribute('aria-label') === '复制 Docker 更新命令',
      )[0];
      expect(copyBtn).toBeDefined();

      await act(async () => {
        await (getReactProps(copyBtn).onClick as () => Promise<void>)();
      });

      expect(writeText).toHaveBeenCalledWith(DOCKER_UPGRADE_COMMAND);
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        value: prevNavigator,
        configurable: true,
        writable: true,
      });
    }
  });

  it('shows concise ADR-0010 workflow automation hint and updates progress live on updater.rolled_back event', async () => {
    mockState.updateCheck = {
      current_version: '1.0.0',
      latest_version: '1.0.0',
      update_available: false,
      notes_md: '',
      channel: 'stable',
      status: 'up_to_date',
      checked_at: '2026-05-01T08:10:00Z',
      deployment_mode: 'binary',
    };

    await act(async () => {
      root!.render(<SettingsView section="general" />);
    });

    const initialText = collectText(container!);
    expect(initialText).toContain('updater.available');
    expect(initialText).toContain('updater.completed');
    expect(initialText).toContain('updater.rolled_back');

    await act(async () => {
      emitUpdaterLifecycleEvent({
        type: 'updater.rolled_back',
        job_id: 'job-99',
        from_version: '1.2.0',
        to_version: '1.0.0',
        reason: 'health probe failed',
        backup_ref: 'fdbased.bak',
      });
      await Promise.resolve();
    });

    const updatedText = collectText(container!);
    expect(updatedText).toContain('已自动回滚');
    expect(updatedText).toContain('已自动回滚至 v1.0.0');
    expect(updatedText).toContain('health probe failed');
  });
});
