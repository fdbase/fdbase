import { act, type FormEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpaceSummary, UserSummary } from '../../api/types';
import { installMiniDom } from '../../test/miniDom';

const mockApi = vi.hoisted(() => ({
  refreshSpaces: vi.fn(async () => {}),
  listSpaces: vi.fn<() => Promise<SpaceSummary[]>>(async () => [
    {
      id: 'space-1',
      org_id: 'org-1',
      name: 'General',
      slug: 'general',
      description: 'Default space',
      accent_color: 'neutral',
      is_default: true,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  ]),
  listMembers: vi.fn<() => Promise<UserSummary[]>>(async () => [
    {
      id: 'user-1',
      org_id: 'org-1',
      email: 'alice@example.com',
      display_name: 'Alice',
      avatar_color: 'neutral',
      role: 'owner',
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
    },
  ]),
  createSpace: vi.fn(async () => ({})),
  updateSpace: vi.fn(async () => ({})),
  deleteSpace: vi.fn(async () => {}),
  listSpaceMembers: vi.fn(async () => []),
  upsertSpaceMember: vi.fn(async () => ({})),
  removeSpaceMember: vi.fn(async () => {}),
  createMember: vi.fn(async () => ({
    id: 'user-2',
    org_id: 'org-1',
    email: 'bob@example.com',
    display_name: 'Bob',
    role: 'member' as const,
    status: 'active' as const,
    created_at: '2026-01-01T00:00:00Z',
  })),
  updateMember: vi.fn(async () => ({})),
}));

vi.mock('../../state/app-store', () => ({
  useAppActions: () => ({
    refreshSpaces: mockApi.refreshSpaces,
    refreshUpdates: vi.fn(async () => {}),
    setTheme: vi.fn(),
    setPluginEnabled: vi.fn(async () => ({})),
  }),
  useAppSession: () => ({
    user: { id: 'user-1', role: 'owner', display_name: 'Alice', email: 'a@b.c' },
    theme: 'system',
    versionInfo: null,
    updateCheck: null,
  }),
  useAppWorkspace: () => ({
    spaces: [],
    activeSpaceId: 'space-1',
  }),
}));

vi.mock('../../api/client', () => ({
  apiClient: {},
  humanizeApiError: (err: unknown) =>
    err instanceof Error ? err.message : String(err),
}));

vi.mock('../../api/endpoints', () => ({
  checkUpdates: vi.fn(async () => ({})),
  createMember: mockApi.createMember,
  createProvider: vi.fn(async () => ({})),
  createSpace: mockApi.createSpace,
  deleteProvider: vi.fn(async () => {}),
  deleteSpace: mockApi.deleteSpace,
  fetchProviderModels: vi.fn(async () => ({ models: [] })),
  fetchSettings: vi.fn(async () => ({})),
  fetchUsage: vi.fn(async () => ({})),
  listAuditLogs: vi.fn(async () => []),
  listKbDocuments: vi.fn(async () => []),
  listMembers: mockApi.listMembers,
  listProviders: vi.fn(async () => []),
  listSpaceMembers: mockApi.listSpaceMembers,
  listSpaces: mockApi.listSpaces,
  listTables: vi.fn(async () => []),
  listUpdateJobs: vi.fn(async () => []),
  removeSpaceMember: mockApi.removeSpaceMember,
  testProvider: vi.fn(async () => ({})),
  updateMember: mockApi.updateMember,
  updateProvider: vi.fn(async () => ({})),
  updateSettings: vi.fn(async () => ({})),
  updateSpace: mockApi.updateSpace,
  upsertSpaceMember: mockApi.upsertSpaceMember,
}));

import {
  AUDIT_PAGE_SIZE,
  useSettingsMembers as barrelUseSettingsMembers,
  useSettingsSpaces as barrelUseSettingsSpaces,
} from '../useSettings';
import { AUDIT_PAGE_SIZE as directAuditPageSize } from './types';
import { useSettingsMembers } from './useSettingsMembers';
import { useSettingsSpaces } from './useSettingsSpaces';

describe('Wave 2 Slice 1: useSettings decomposed hooks & barrel compatibility', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom();
    teardownDom = dom.teardown;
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

  it('re-exports useSettingsSpaces, useSettingsMembers, and AUDIT_PAGE_SIZE identically from useSettings barrel', () => {
    expect(barrelUseSettingsSpaces).toBe(useSettingsSpaces);
    expect(barrelUseSettingsMembers).toBe(useSettingsMembers);
    expect(AUDIT_PAGE_SIZE).toBe(directAuditPageSize);
  });

  it('useSettingsSpaces loads spaces and refreshes global store after creating a space', async () => {
    let hookValue: ReturnType<typeof useSettingsSpaces> | null = null;
    function Harness() {
      hookValue = useSettingsSpaces();
      return null;
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    expect(hookValue!.spaces).toHaveLength(1);
    expect(hookValue!.orgMembers).toHaveLength(1);

    await act(async () => {
      hookValue!.openCreateDialog();
      hookValue!.updateEditorField('name', 'Engineering');
      hookValue!.updateEditorField('slug', 'eng');
    });

    await act(async () => {
      await hookValue!.handleSaveSpace({
        preventDefault: vi.fn(),
      } as unknown as FormEvent);
    });

    expect(mockApi.createSpace).toHaveBeenCalledWith({
      name: 'Engineering',
      slug: 'eng',
      description: null,
    });
    expect(mockApi.refreshSpaces).toHaveBeenCalledTimes(1);
    expect(hookValue!.feedback).toEqual({
      kind: 'notice',
      message: '已创建空间「Engineering」。',
    });
  });

  it('useSettingsMembers loads members and handles role changes', async () => {
    let hookValue: ReturnType<typeof useSettingsMembers> | null = null;
    function Harness() {
      hookValue = useSettingsMembers();
      return null;
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    expect(hookValue!.members).toHaveLength(1);

    await act(async () => {
      await hookValue!.handleRoleChange(hookValue!.members[0], 'admin');
    });

    expect(mockApi.updateMember).toHaveBeenCalledWith('user-1', {
      role: 'admin',
    });
    expect(hookValue!.feedback).toEqual({
      kind: 'notice',
      message: '已将「Alice」角色调整为管理员。',
    });
  });
});
