import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SystemEvent,
  UpdateCheckResponse,
  UpdateProgressSnapshot,
  UpdaterLifecycleEvent,
} from '../api/types';
import { UPDATER_LIFECYCLE_EVENT_TYPES, isUpdaterLifecycleEvent } from '../api/types';
import { useSettingsBackupUpdater } from '../hooks/useSettingsBackupUpdater';
import { UpdaterLiveToast } from '../shell/UpdaterLiveToast';
import { installMiniDom, type MiniNode } from '../test/miniDom';

const mockBridge = vi.hoisted(() => {
  let systemEventHandler: ((ev: SystemEvent) => void) | null = null;
  let nextCheckResponse: UpdateCheckResponse = {
    current_version: '1.0.0',
    latest_version: '1.0.0',
    update_available: false,
    notes_md: '',
    channel: 'stable',
    status: 'up_to_date',
    published_at: null,
  };
  let nextProgressResponse: UpdateProgressSnapshot | null = null;

  return {
    getSystemEventHandler: () => systemEventHandler,
    setSystemEventHandler: (fn: ((ev: SystemEvent) => void) | null) => {
      systemEventHandler = fn;
    },
    setNextCheckResponse: (res: UpdateCheckResponse) => {
      nextCheckResponse = res;
    },
    setNextProgressResponse: (res: UpdateProgressSnapshot | null) => {
      nextProgressResponse = res;
    },
    listPlugins: vi.fn(async () => ({ plugins: [] })),
    listSpaces: vi.fn(async () => [
      {
        id: 'space-1',
        org_id: 'org-1',
        name: 'General',
        slug: 'general',
        description: '',
        is_default: true,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    ]),
    listConversations: vi.fn(async () => []),
    listApprovals: vi.fn(async () => []),
    listTools: vi.fn(async () => []),
    checkUpdates: vi.fn(async () => nextCheckResponse),
    getUpdateProgress: vi.fn(async () => nextProgressResponse),
    listUpdateReleases: vi.fn(async () => []),
    fetchSetupStatus: vi.fn(async () => ({
      initialized: true,
      site_name: 'FDBase',
    })),
    fetchVersion: vi.fn(async () => ({
      version: '1.0.0',
      git_sha: 'abc',
      build_time: '2026-01-01T00:00:00Z',
    })),
    fetchMe: vi.fn(async () => ({
      user: {
        id: 'user-1',
        org_id: 'org-1',
        email: 'alice@example.com',
        display_name: 'Alice',
        role: 'owner' as const,
        created_at: '2026-01-01T00:00:00Z',
      },
      org: {
        id: 'org-1',
        name: 'FDBase Lab',
        slug: 'fdbase',
        created_at: '2026-01-01T00:00:00Z',
      },
    })),
  };
});

vi.mock('../api/client', () => ({
  apiClient: {
    listPlugins: mockBridge.listPlugins,
    updatePluginState: vi.fn(),
  },
  ApiRequestError: class ApiRequestError extends Error {
    status = 500;
  },
  clearStoredToken: vi.fn(),
  closeAllActiveEventStreams: vi.fn(),
  ensureDesktopApiReady: vi.fn(async () => {}),
  getStoredToken: vi.fn(() => 'test-token'),
  humanizeApiError: (err: unknown) => String(err),
  onUnauthorized: vi.fn(() => () => {}),
  refreshDesktopApiBaseUrl: vi.fn(async () => {}),
  setStoredToken: vi.fn(),
  subscribeSystemEvents: vi.fn(
    (_token: string, handler: (ev: SystemEvent) => void) => {
      mockBridge.setSystemEventHandler(handler);
      return () => {
        mockBridge.setSystemEventHandler(null);
      };
    },
  ),
}));

vi.mock('../api/desktopBridge', () => ({
  desktopBridge: {
    getWorkbenchContext: vi.fn(async () => null),
    listWorkspaces: vi.fn(async () => null),
    getLocalInstanceStatus: vi.fn(async () => null),
    startLocalInstance: vi.fn(async () => null),
    exchangeLocalSession: vi.fn(async () => null),
    switchWorkspace: vi.fn(async () => false),
    openWorkspaceLauncher: vi.fn(async () => false),
  },
  isEmbeddedDesktopMode: () => false,
}));

vi.mock('../api/endpoints', () => ({
  applyUpdate: vi.fn(async () => ({})),
  checkUpdates: mockBridge.checkUpdates,
  createEncryptedBackup: vi.fn(async () => ({})),
  fetchMe: mockBridge.fetchMe,
  fetchSetupStatus: mockBridge.fetchSetupStatus,
  fetchVersion: mockBridge.fetchVersion,
  getUpdateProgress: mockBridge.getUpdateProgress,
  listApprovals: mockBridge.listApprovals,
  listConversations: mockBridge.listConversations,
  listSpaces: mockBridge.listSpaces,
  listTools: mockBridge.listTools,
  listUpdateReleases: mockBridge.listUpdateReleases,
  logout: vi.fn(async () => {}),
  syncBackupToRemote: vi.fn(async () => ({})),
  verifyOrRestoreBackup: vi.fn(async () => ({})),
  verifyUpdateManifest: vi.fn(async () => ({})),
}));

import { AppProvider, useAppRealtime, useAppSession } from './app-store';
import {
  applyUpdaterEventToCheck,
  applyUpdaterEventToProgress,
  formatUpdaterLifecycleNotice,
} from './updaterLiveBus';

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

describe('ADR-0010 updater.* live SSE event handling', () => {
  let root: Root | null = null;
  let container: MiniNode | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mockBridge.setSystemEventHandler(null);
    mockBridge.setNextCheckResponse({
      current_version: '1.0.0',
      latest_version: '1.0.0',
      update_available: false,
      notes_md: '',
      channel: 'stable',
      status: 'up_to_date',
      published_at: null,
    });
    mockBridge.setNextProgressResponse(null);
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

  it('recognizes all 6 canonical updater.* event types and formats pure reducers honestly', () => {
    expect(UPDATER_LIFECYCLE_EVENT_TYPES).toEqual([
      'updater.available',
      'updater.downloading',
      'updater.verified',
      'updater.completed',
      'updater.rolled_back',
      'updater.failed',
    ]);
    for (const type of UPDATER_LIFECYCLE_EVENT_TYPES) {
      expect(isUpdaterLifecycleEvent({ type })).toBe(true);
    }
    expect(isUpdaterLifecycleEvent({ type: 'heartbeat' })).toBe(false);

    const checkFailed = applyUpdaterEventToCheck(
      null,
      {
        type: 'updater.failed',
        job_id: null,
        phase: 'checking',
        error_code: 'manifest_unreachable',
        sanitized_message: 'Upstream returned 503',
      },
      '1.0.0',
    );
    expect(checkFailed?.status).toBe('check_failed');
    expect(checkFailed?.update_available).toBe(false);
    expect(checkFailed?.latest_version).toBeNull();
    expect(checkFailed?.message).toBe('Upstream returned 503');

    const verifiedProg = applyUpdaterEventToProgress(
      null,
      {
        type: 'updater.verified',
        job_id: 'job-1',
        target_version: '1.2.0',
        verified_sha256: 'deadbeef',
      },
      '1.0.0',
    );
    expect(verifiedProg?.phase).toBe('verifying');
    expect(verifiedProg?.progress_percent).toBeGreaterThanOrEqual(75);

    const completedNotice = formatUpdaterLifecycleNotice(
      {
        type: 'updater.completed',
        job_id: 'job-1',
        from_version: '1.0.0',
        to_version: '1.2.0',
        duration_ms: 4200,
      },
      1,
    );
    expect(completedNotice.tone).toBe('success');
    expect(completedNotice.title).toContain('v1.2.0');
    expect(completedNotice.detail).toContain('4.2 秒');
  });

  it('handles all 6 live updater.* SSE events across AppProvider, UpdaterLiveToast, and useSettingsBackupUpdater', async () => {
    const probe: {
      latestCheck: UpdateCheckResponse | null;
      latestEpoch: number;
      latestOps: ReturnType<typeof useSettingsBackupUpdater> | null;
    } = {
      latestCheck: null,
      latestEpoch: 0,
      latestOps: null,
    };
    const onOpenUpdaterSettings = vi.fn();

    function Probe() {
      const { updateCheck } = useAppSession();
      const { updaterEventEpoch } = useAppRealtime();
      const ops = useSettingsBackupUpdater(true);
      probe.latestCheck = updateCheck;
      probe.latestEpoch = updaterEventEpoch;
      probe.latestOps = ops;
      return null;
    }

    await act(async () => {
      root!.render(
        <AppProvider>
          <Probe />
          <UpdaterLiveToast onOpenUpdaterSettings={onOpenUpdaterSettings} />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const emit = mockBridge.getSystemEventHandler();
    expect(emit).toBeTypeOf('function');
    const initialCheckCalls = mockBridge.checkUpdates.mock.calls.length;
    const initialProgressCalls = mockBridge.getUpdateProgress.mock.calls.length;

    // 1. updater.available -> updates check state, triggers refreshUpdates, renders toast
    mockBridge.setNextCheckResponse({
      current_version: '1.0.0',
      latest_version: '1.2.0',
      update_available: true,
      notes_md: '- 新增事件驱动自动化',
      channel: 'stable',
      status: 'available',
      published_at: '2027-01-02T00:00:00Z',
    });
    const availableEvent: UpdaterLifecycleEvent = {
      type: 'updater.available',
      target: 'server',
      channel: 'stable',
      current_version: '1.0.0',
      latest_version: '1.2.0',
      published_at: '2027-01-02T00:00:00Z',
      notes_summary: '新增事件驱动自动化',
    };
    await act(async () => {
      emit!(availableEvent);
      await Promise.resolve();
    });

    expect(probe.latestEpoch).toBe(1);
    expect(probe.latestCheck?.status).toBe('available');
    expect(probe.latestCheck?.latest_version).toBe('1.2.0');
    expect(mockBridge.checkUpdates.mock.calls.length).toBeGreaterThan(
      initialCheckCalls,
    );
    expect(collectText(container!)).toContain('发现新版本 v1.2.0');

    // 2. updater.downloading -> updates progress state + refreshes snapshot
    await act(async () => {
      emit!({
        type: 'updater.downloading',
        job_id: 'job-42',
        target_version: '1.2.0',
        source_url: 'https://fdbase.com/releases/v1.2.0.tar.gz',
        size_bytes: 1024000,
      });
      await Promise.resolve();
    });
    expect(probe.latestOps?.progress?.phase).toBe('downloading');
    expect(probe.latestOps?.progress?.target_version).toBe('1.2.0');
    expect(mockBridge.getUpdateProgress.mock.calls.length).toBeGreaterThan(
      initialProgressCalls,
    );

    // 3. updater.verified -> advances progress phase to verifying
    await act(async () => {
      emit!({
        type: 'updater.verified',
        job_id: 'job-42',
        target_version: '1.2.0',
        verified_sha256: 'abc123',
      });
      await Promise.resolve();
    });
    expect(probe.latestOps?.progress?.phase).toBe('verifying');
    expect(collectText(container!)).toContain('更新包 v1.2.0 验签通过');

    // 4. updater.completed -> marks completed 100%, refreshes check to up_to_date
    mockBridge.setNextCheckResponse({
      current_version: '1.2.0',
      latest_version: '1.2.0',
      update_available: false,
      notes_md: '',
      channel: 'stable',
      status: 'up_to_date',
      published_at: null,
    });
    await act(async () => {
      emit!({
        type: 'updater.completed',
        job_id: 'job-42',
        from_version: '1.0.0',
        to_version: '1.2.0',
        duration_ms: 2500,
      });
      await Promise.resolve();
    });
    expect(probe.latestOps?.progress?.phase).toBe('completed');
    expect(probe.latestOps?.progress?.progress_percent).toBe(100);
    expect(probe.latestCheck?.status).toBe('up_to_date');
    expect(collectText(container!)).toContain('系统升级已完成（v1.2.0）');

    // 5. updater.rolled_back -> alert toast + error feedback + rolled_back progress
    // Per @server-events #25: from_version = failed candidate, to_version = restored active version.
    await act(async () => {
      emit!({
        type: 'updater.rolled_back',
        job_id: 'job-43',
        from_version: '1.3.0',
        to_version: '1.2.0',
        reason: '/healthz probe timed out',
        backup_ref: 'fdbased.bak',
      });
      await Promise.resolve();
    });
    expect(probe.latestOps?.progress?.phase).toBe('rolled_back');
    expect(probe.latestOps?.progress?.current_version).toBe('1.2.0');
    expect(probe.latestOps?.progress?.target_version).toBe('1.3.0');
    expect(probe.latestOps?.progress?.rollback_performed).toBe(true);
    expect(probe.latestOps?.feedback.kind).toBe('error');
    const toastEl = findAllNodes(
      container!,
      (n) => n.getAttribute('data-updater-event') === 'updater.rolled_back',
    )[0];
    expect(toastEl).toBeDefined();
    expect(toastEl.getAttribute('role')).toBe('alert');
    expect(collectText(toastEl)).toContain('升级失败已自动回滚至 v1.2.0');
    expect(collectText(toastEl)).toContain('v1.3.0');

    // 6. updater.failed -> danger alert toast and dismiss button clears it cleanly
    await act(async () => {
      emit!({
        type: 'updater.failed',
        job_id: 'job-44',
        phase: 'applying',
        error_code: 'checksum_mismatch',
        sanitized_message: 'SHA-256 verification failed',
      });
      await Promise.resolve();
    });
    expect(probe.latestOps?.progress?.phase).toBe('failed');
    expect(probe.latestOps?.feedback.kind).toBe('error');
    expect(collectText(container!)).toContain('SHA-256 verification failed');

    // Click dismiss button on toast
    const closeBtn = findAllNodes(
      container!,
      (n) => n.getAttribute('aria-label') === '关闭更新通知',
    )[0];
    expect(closeBtn).toBeDefined();
    await act(async () => {
      (getReactProps(closeBtn).onClick as () => void)();
    });
    expect(
      findAllNodes(
        container!,
        (n) => n.getAttribute('data-updater-event') !== null,
      ),
    ).toHaveLength(0);
  });
});
