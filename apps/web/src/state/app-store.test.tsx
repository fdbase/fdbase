import { act, memo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApprovalSummary,
  ConversationSummary,
  SystemEvent,
} from '../api/types';
import { installMiniDom } from '../test/miniDom';

const mockBridge = vi.hoisted(() => {
  let systemEventHandler: ((ev: SystemEvent) => void) | null = null;
  return {
    getSystemEventHandler: () => systemEventHandler,
    setSystemEventHandler: (fn: ((ev: SystemEvent) => void) | null) => {
      systemEventHandler = fn;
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
    checkUpdates: vi.fn(async () => ({
      current_version: '1.0.0',
      latest_version: '1.0.0',
      update_available: false,
      notes_md: '',
      channel: 'stable',
      published_at: null,
    })),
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
        name: 'Acme',
        slug: 'acme',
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
  checkUpdates: mockBridge.checkUpdates,
  fetchMe: mockBridge.fetchMe,
  fetchSetupStatus: mockBridge.fetchSetupStatus,
  fetchVersion: mockBridge.fetchVersion,
  listApprovals: mockBridge.listApprovals,
  listConversations: mockBridge.listConversations,
  listSpaces: mockBridge.listSpaces,
  listTools: mockBridge.listTools,
  logout: vi.fn(async () => {}),
}));

import {
  AppProvider,
  useAppActions,
  useAppApprovals,
  useAppConversations,
  useAppRealtime,
  useAppSession,
  useAppState,
  useAppStore,
  useAppWorkspace,
} from './app-store';

function makeApproval(id: string): ApprovalSummary {
  return {
    id,
    org_id: 'org-1',
    space_id: 'space-1',
    conversation_id: 'conv-1',
    action_kind: 'shell.exec',
    title: 'Run command',
    summary: 'Execute build',
    payload_json: {},
    risk_level: 'high',
    status: 'pending',
    created_at: '2026-01-01T00:00:00Z',
  };
}

function makeConversation(id: string, title: string): ConversationSummary {
  return {
    id,
    org_id: 'org-1',
    space_id: 'space-1',
    title,
    agent_name: 'FDBase Agent',
    agent_color: 'neutral',
    last_message_preview: 'hi',
    pending_approval_count: 0,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:01:00Z',
  };
}

describe('Wave 2 app-store context split & re-render isolation', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mockBridge.setSystemEventHandler(null);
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

  it('isolates SSE approval, conversation, and collab events from unrelated Session, Workspace, and Actions subscribers', async () => {
    const counts = {
      session: 0,
      workspace: 0,
      conversations: 0,
      approvals: 0,
      realtime: 0,
      actions: 0,
      compatStore: 0,
    };
    let latestPendingCount = -1;
    let latestConvCount = -1;
    let latestCollabSeq = -1;
    let latestCompatEmail: string | undefined;

    const SessionProbe = memo(function SessionProbe() {
      const { user, bootState } = useAppSession();
      counts.session += 1;
      void user;
      void bootState;
      return null;
    });

    const WorkspaceProbe = memo(function WorkspaceProbe() {
      const { spaces, activeSpaceId } = useAppWorkspace();
      counts.workspace += 1;
      void spaces;
      void activeSpaceId;
      return null;
    });

    const ConversationsProbe = memo(function ConversationsProbe() {
      const { conversations } = useAppConversations();
      counts.conversations += 1;
      latestConvCount = conversations.length;
      return null;
    });

    const ApprovalsProbe = memo(function ApprovalsProbe() {
      const { pendingApprovalCount } = useAppApprovals();
      counts.approvals += 1;
      latestPendingCount = pendingApprovalCount;
      return null;
    });

    const RealtimeProbe = memo(function RealtimeProbe() {
      const { collabEventSeq } = useAppRealtime();
      counts.realtime += 1;
      latestCollabSeq = collabEventSeq;
      return null;
    });

    const ActionsProbe = memo(function ActionsProbe() {
      const { refreshSpaces, toggleTheme } = useAppActions();
      counts.actions += 1;
      void refreshSpaces;
      void toggleTheme;
      return null;
    });

    const CompatStoreProbe = memo(function CompatStoreProbe() {
      const store = useAppStore();
      const state = useAppState();
      expect(useAppStore).toBe(useAppState);
      expect(store).toStrictEqual(state);
      counts.compatStore += 1;
      latestCompatEmail = store.user?.email;
      return null;
    });

    await act(async () => {
      root!.render(
        <AppProvider>
          <SessionProbe />
          <WorkspaceProbe />
          <ConversationsProbe />
          <ApprovalsProbe />
          <RealtimeProbe />
          <ActionsProbe />
          <CompatStoreProbe />
        </AppProvider>,
      );
    });

    // Wait one microtask flush for initial bootstrap promises to settle.
    await act(async () => {
      await Promise.resolve();
    });

    const emit = mockBridge.getSystemEventHandler();
    expect(emit).toBeTypeOf('function');
    expect(latestCompatEmail).toBe('alice@example.com');

    // Snapshot baseline render counts after boot hydration settles.
    const base = { ...counts };

    // 1. Emit SSE approval_created -> ONLY Approvals (and CompatStore) should re-render.
    await act(async () => {
      emit!({
        type: 'approval_created',
        approval: makeApproval('apr-1'),
      });
    });

    expect(latestPendingCount).toBe(1);
    expect(counts.approvals).toBe(base.approvals + 1);
    expect(counts.session).toBe(base.session);
    expect(counts.workspace).toBe(base.workspace);
    expect(counts.conversations).toBe(base.conversations);
    expect(counts.realtime).toBe(base.realtime);
    expect(counts.actions).toBe(base.actions);
    expect(counts.compatStore).toBe(base.compatStore + 1);

    // 2. Emit SSE conversation_updated -> ONLY Conversations (and CompatStore) should re-render.
    const afterApproval = { ...counts };
    await act(async () => {
      emit!({
        type: 'conversation_updated',
        conversation: makeConversation('conv-1', 'Updated Title'),
      });
    });

    expect(latestConvCount).toBe(1);
    expect(counts.conversations).toBe(afterApproval.conversations + 1);
    expect(counts.session).toBe(afterApproval.session);
    expect(counts.workspace).toBe(afterApproval.workspace);
    expect(counts.approvals).toBe(afterApproval.approvals);
    expect(counts.realtime).toBe(afterApproval.realtime);
    expect(counts.actions).toBe(afterApproval.actions);

    // 3. Emit SSE collab_activity -> ONLY Realtime (and CompatStore) should re-render.
    const afterConv = { ...counts };
    await act(async () => {
      emit!({
        type: 'collab_activity',
        org_id: 'org-1',
        space_id: 'space-1',
        target_uri: 'fdb://page/doc-1',
        thread_id: 'thread-1',
        action: 'comment_created',
        actor_name: 'Alice',
        mentions: ['user-1'],
      });
    });

    expect(latestCollabSeq).toBe(1);
    expect(counts.realtime).toBe(afterConv.realtime + 1);
    expect(counts.session).toBe(afterConv.session);
    expect(counts.workspace).toBe(afterConv.workspace);
    expect(counts.conversations).toBe(afterConv.conversations);
    expect(counts.approvals).toBe(afterConv.approvals);
    expect(counts.actions).toBe(afterConv.actions);
  });
});
