import { act, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginSummary } from '../../api/types';
import { installMiniDom } from '../../test/miniDom';

vi.mock('../../primitives', () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
  ActionTooltip: ({ children }: { children: ReactNode }) => children,
  Popover: {
    Root: ({ children }: { children: ReactNode }) => children,
    Trigger: ({
      children,
      className,
      'aria-label': ariaLabel,
    }: {
      children: ReactNode;
      className?: string;
      'aria-label'?: string;
    }) => (
      <button type="button" className={className} aria-label={ariaLabel}>
        {children}
      </button>
    ),
    Portal: ({ children }: { children: ReactNode }) => children,
    Positioner: ({ children }: { children: ReactNode }) => children,
    Popup: ({
      children,
      className,
    }: {
      children: ReactNode;
      className?: string;
    }) => <div className={className}>{children}</div>,
  },
}));

vi.mock('../../api/endpoints', () => ({
  globalSearch: vi.fn(async () => ({
    hits: [
      {
        kind: 'document',
        id: 'doc-1',
        space_id: 'space-1',
        title: '产品路线图',
        snippet: 'Q1 规划',
      },
    ],
  })),
  listKbDocuments: vi.fn(async () => []),
  listTables: vi.fn(async () => []),
  getKbDocument: vi.fn(async () => null),
  getTable: vi.fn(async () => null),
  queryTableRecords: vi.fn(async () => ({ records: [] })),
  createConversation: vi.fn(async () => ({ id: 'conv-new' })),
  listMessages: vi.fn(async () => []),
}));

vi.mock('../../api/calendar', () => ({
  listCalendarEvents: vi.fn(async () => []),
  getCalendarEvent: vi.fn(async () => null),
}));

vi.mock('../../api/meetings', () => ({
  listMeetings: vi.fn(async () => []),
  getMeeting: vi.fn(async () => null),
}));

vi.mock('../../api/client', () => ({
  getUnifiedExtensionCatalog: vi.fn(async () => ({ entries: [] })),
  humanizeApiError: (err: unknown) => String(err),
  streamChatMessage: vi.fn(async () => {}),
}));

const mockWorkspaceState = {
  plugins: [] as PluginSummary[],
  isPluginEnabled: () => true,
};

vi.mock('../../state/app-store', () => ({
  useAppSession: () => ({
    user: { id: 'u-1', role: 'owner', display_name: 'Owner', email: 'o@x.y' },
    isEmbeddedDesktop: false,
    activeWorkspaceId: null,
    workspaces: [],
    org: null,
  }),
  useAppWorkspace: () => mockWorkspaceState,
  useAppConversations: () => ({ conversations: [] }),
  useAppApprovals: () => ({ approvals: [], pendingApprovalCount: 1 }),
  useAppActions: () => ({
    refreshConversations: vi.fn(async () => {}),
    refreshApprovals: vi.fn(async () => {}),
    refreshWorkspaces: vi.fn(async () => {}),
    switchToWorkspace: vi.fn(async () => true),
    openTeamServerLauncher: vi.fn(async () => true),
  }),
}));

import { NavRail } from '../NavRail';
import { createConversation, globalSearch, listMessages } from '../../api/endpoints';
import { streamChatMessage } from '../../api/client';
import { SidePaneAgentChatTab } from './SidePaneAgentChatTab';
import { SidePaneGitDiffTab } from './SidePaneGitDiffTab';
import { SidePaneHost } from './SidePaneHost';
import { SidePaneNewTabLauncher } from './SidePaneNewTabLauncher';
import { SidePaneTabBar } from './SidePaneTabBar';
import { SidePaneAppFrame } from './SidePaneWorkspaceShell';
import {
  getOverflowLauncherItems,
  getPrimaryLauncherCards,
} from './sidePaneLauncherCatalog';
import {
  clampSidePaneWidth,
  filterVisibleSidePaneTabs,
  sidePaneReducer,
} from './sidePaneReducer';
import {
  isSidePaneKindAvailable,
  registerSidePanePluginTab,
} from './sidePaneRegistry';
import { SidePaneProvider, useSidePane, type SidePaneContextValue } from './sidePaneStore';
import {
  createEmptySpaceSidePaneState,
  SIDE_PANE_MIN_WIDTH,
  type SidePaneTab,
} from './sidePaneTypes';

function collectText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as {
    nodeValue?: string | null;
    textContent?: string;
    childNodes?: unknown[];
  };
  if (typeof n.nodeValue === 'string') return n.nodeValue;
  const children = Array.isArray(n.childNodes) ? n.childNodes : [];
  return children.length > 0
    ? children.map(collectText).join('')
    : (n.textContent ?? '');
}

function findNodes(
  node: unknown,
  predicate: (rec: Record<string, unknown>) => boolean,
  acc: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (!node || typeof node !== 'object') return acc;
  const rec = node as Record<string, unknown>;
  if (predicate(rec)) acc.push(rec);
  const children = Array.isArray(rec.childNodes) ? rec.childNodes : [];
  for (const child of children) findNodes(child, predicate, acc);
  return acc;
}

function getReactProps<T = Record<string, unknown>>(
  node: Record<string, unknown>,
): T {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  expect(key).toBeDefined();
  return node[key!] as T;
}

function makePlugin(
  overrides: Partial<PluginSummary> & { id: string; name: string },
): PluginSummary {
  return {
    module_id: overrides.id.replace('core.', ''),
    description: `${overrides.name}描述`,
    category: 'core',
    default_enabled: true,
    org_enabled: true,
    space_override: null,
    enabled: true,
    updated_at: null,
    ...overrides,
  };
}

describe('Global Companion Side Pane — Store & Tab Lifecycle', () => {
  it('handles open, single-instance URI dedup, auto-collapse on last tab, and recent-closed restore', () => {
    let state = createEmptySpaceSidePaneState();
    expect(state.open).toBe(false);

    // 1. Toggle open from empty state -> spawns new_tab
    state = sidePaneReducer(state, {
      type: 'toggle_open',
      activeSection: 'chat',
      activeConversationId: 'conv-1',
      now: 100,
    });
    expect(state.open).toBe(true);
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0].kind).toBe('new_tab');

    // 2. Open doc from launcher replacing active new_tab in-place
    state = sidePaneReducer(state, {
      type: 'open_tab',
      descriptor: {
        kind: 'workspace_doc',
        title: '设计文档',
        uri: 'fdb://space-1/kb/doc-1',
        payload: { documentId: 'doc-1' },
        replaceActiveNewTab: true,
      },
      activeSection: 'chat',
      activeConversationId: 'conv-1',
      now: 200,
    });
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0].kind).toBe('workspace_doc');
    const docTabId = state.tabs[0].id;

    // 3. Open second tab (table)
    state = sidePaneReducer(state, {
      type: 'open_tab',
      descriptor: {
        kind: 'workspace_table',
        title: '任务表',
        uri: 'fdb://space-1/tables/tbl-1',
        payload: { tableId: 'tbl-1' },
      },
      activeSection: 'chat',
      activeConversationId: 'conv-1',
      now: 300,
    });
    expect(state.tabs).toHaveLength(2);
    expect(state.activeTabId).toBe(state.tabs[1].id);

    // 4. Single-instance URI dedup: re-opening doc-1 activates existing tab without duplicating
    state = sidePaneReducer(state, {
      type: 'open_tab',
      descriptor: {
        kind: 'workspace_doc',
        title: '设计文档 v2',
        uri: 'fdb://space-1/kb/doc-1',
        payload: { documentId: 'doc-1' },
      },
      activeSection: 'chat',
      activeConversationId: 'conv-1',
      now: 400,
    });
    expect(state.tabs).toHaveLength(2);
    expect(state.activeTabId).toBe(docTabId);
    expect(state.tabs[0].title).toBe('设计文档 v2');

    // 5. Close other tabs -> keeps doc-1, records table in recentClosed
    state = sidePaneReducer(state, {
      type: 'close_other_tabs',
      keepTabId: docTabId,
      activeSection: 'chat',
      activeConversationId: 'conv-1',
      now: 500,
    });
    expect(state.tabs).toHaveLength(1);
    expect(state.recentClosed).toHaveLength(1);
    expect(state.recentClosed[0].tab.uri).toBe('fdb://space-1/tables/tbl-1');

    // 6. Toggle fullscreen & close last tab -> auto-collapses & resets fullscreen
    state = sidePaneReducer(state, { type: 'toggle_fullscreen' });
    expect(state.fullscreen).toBe(true);

    state = sidePaneReducer(state, {
      type: 'close_tab',
      tabId: docTabId,
      activeSection: 'chat',
      activeConversationId: 'conv-1',
      now: 600,
    });
    expect(state.open).toBe(false);
    expect(state.fullscreen).toBe(false);
    expect(state.tabs).toHaveLength(0);
    expect(state.recentClosed).toHaveLength(2);
    expect(state.recentClosed[0].tab.uri).toBe('fdb://space-1/kb/doc-1');

    // 7. Reopen most recently closed tab -> restores doc-1 & re-opens pane
    state = sidePaneReducer(state, { type: 'reopen_closed', now: 700 });
    expect(state.open).toBe(true);
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0].uri).toBe('fdb://space-1/kb/doc-1');
    expect(state.recentClosed).toHaveLength(1);

    // 8. Width clamp at 280px minimum without auto-collapsing
    state = sidePaneReducer(state, { type: 'set_width', width: 120 });
    expect(state.width).toBe(SIDE_PANE_MIN_WIDTH);
    expect(state.open).toBe(true);
    expect(clampSidePaneWidth(50)).toBe(280);
  });

  it('enforces workspace vs session-soft-bound visibility and Pin promotion', () => {
    let state = createEmptySpaceSidePaneState();

    // Workspace tab (calendar event)
    state = sidePaneReducer(state, {
      type: 'open_tab',
      descriptor: {
        kind: 'calendar_event',
        title: '架构评审',
        uri: 'fdb://s1/calendar/ev-1',
      },
      activeSection: 'calendar',
      activeConversationId: null,
      now: 100,
    });

    // Session-soft-bound tab (git_diff for conv-1)
    state = sidePaneReducer(state, {
      type: 'open_tab',
      descriptor: {
        kind: 'git_diff',
        title: 'src/app.ts',
        uri: 'sidepane://diff/1',
      },
      activeSection: 'chat',
      activeConversationId: 'conv-1',
      now: 200,
    });

    const diffTabId = state.tabs[1].id;
    expect(state.tabs[1].scope).toBe('session');
    expect(state.tabs[1].sessionId).toBe('conv-1');

    // Visible in chat + conv-1 -> both tabs visible
    expect(filterVisibleSidePaneTabs(state.tabs, 'chat', 'conv-1')).toHaveLength(2);
    // Switching to conv-2 -> session tab hidden (prevents cross-talk!)
    expect(filterVisibleSidePaneTabs(state.tabs, 'chat', 'conv-2')).toHaveLength(1);
    // Switching to calendar -> session tab hidden, workspace tab preserved
    expect(filterVisibleSidePaneTabs(state.tabs, 'calendar', 'conv-1')).toHaveLength(1);

    // Pinning promotes session tab to stay visible across routes & sessions
    state = sidePaneReducer(state, { type: 'toggle_pin', tabId: diffTabId });
    expect(filterVisibleSidePaneTabs(state.tabs, 'calendar', 'conv-2')).toHaveLength(2);
  });

  it('opens new_tab on FIRST toggle_open press when only hidden session-scoped tabs exist', () => {
    let state = createEmptySpaceSidePaneState();
    state = sidePaneReducer(state, {
      type: 'open_tab',
      descriptor: {
        kind: 'git_diff',
        title: 'src/app.ts',
        uri: 'sidepane://diff/conv-1',
      },
      activeSection: 'chat',
      activeConversationId: 'conv-1',
      now: 100,
    });
    expect(state.open).toBe(true);
    expect(filterVisibleSidePaneTabs(state.tabs, 'chat', 'conv-2')).toHaveLength(0);

    // Pressing ⌘J once while in conv-2 (or calendar) must open a new_tab immediately
    state = sidePaneReducer(state, {
      type: 'toggle_open',
      activeSection: 'chat',
      activeConversationId: 'conv-2',
      now: 200,
    });
    expect(state.open).toBe(true);
    const visibleNow = filterVisibleSidePaneTabs(state.tabs, 'chat', 'conv-2');
    expect(visibleNow).toHaveLength(1);
    expect(visibleNow[0].kind).toBe('new_tab');
  });
});

describe('Global Companion Side Pane — ADR-0008 Parent-Child Plugin Gating', () => {
  const fullPlugins: PluginSummary[] = [
    makePlugin({
      id: 'core.workspace',
      name: '知识工作区',
      parent_id: null,
      self_enabled: true,
      effective_enabled: true,
    }),
    makePlugin({
      id: 'core.tables',
      name: '多维表格',
      parent_id: 'core.workspace',
      self_enabled: true,
      effective_enabled: true,
    }),
    makePlugin({
      id: 'core.meetings',
      name: '会议录音与纪要',
      parent_id: 'core.workspace',
      self_enabled: true,
      effective_enabled: true,
    }),
    makePlugin({
      id: 'core.calendar',
      name: '日程日历',
      parent_id: 'core.workspace',
      self_enabled: true,
      effective_enabled: true,
    }),
    makePlugin({
      id: 'core.chat',
      name: '统一 AI 中枢',
      parent_id: null,
      self_enabled: true,
      effective_enabled: true,
    }),
    makePlugin({
      id: 'core.workflows',
      name: '自动化与工作流',
      parent_id: 'core.chat',
      self_enabled: true,
      effective_enabled: true,
    }),
    makePlugin({
      id: 'core.agent.harness',
      name: '本机算力',
      parent_id: 'core.chat',
      self_enabled: true,
      effective_enabled: true,
    }),
  ];

  it('hides local-only harness tabs in pure Web mode and surfaces all 4 cards in Desktop mode', () => {
    const webCtx = { plugins: fullPlugins, isLocalRuntime: false };
    expect(isSidePaneKindAvailable('agent_chat', webCtx)).toBe(true);
    expect(isSidePaneKindAvailable('workspace_doc', webCtx)).toBe(true);
    expect(isSidePaneKindAvailable('git_diff', webCtx)).toBe(false);
    expect(isSidePaneKindAvailable('terminal', webCtx)).toBe(false);
    expect(isSidePaneKindAvailable('local_file', webCtx)).toBe(false);
    expect(isSidePaneKindAvailable('worktrees', webCtx)).toBe(false);

    const webCards = getPrimaryLauncherCards(webCtx);
    expect(webCards.map((c) => c.label)).toEqual(['对话', '文件']);

    const desktopCtx = { plugins: fullPlugins, isLocalRuntime: true };
    const desktopCards = getPrimaryLauncherCards(desktopCtx);
    expect(desktopCards.map((c) => c.label)).toEqual(['对话', '文件', '变更', '终端']);
  });

  it('cascades parent off -> children hidden (core.workspace & core.agent)', () => {
    const workspaceOff = fullPlugins.map((p) =>
      p.id === 'core.workspace'
        ? { ...p, enabled: false, self_enabled: false, effective_enabled: false }
        : p,
    );
    const ctx = { plugins: workspaceOff, isLocalRuntime: true };
    expect(isSidePaneKindAvailable('workspace_doc', ctx)).toBe(false);
    expect(isSidePaneKindAvailable('workspace_table', ctx)).toBe(false);
    expect(isSidePaneKindAvailable('meeting', ctx)).toBe(false);
    expect(isSidePaneKindAvailable('calendar_event', ctx)).toBe(false);
    // core.agent siblings unaffected
    expect(isSidePaneKindAvailable('agent_chat', ctx)).toBe(true);
    expect(isSidePaneKindAvailable('git_diff', ctx)).toBe(true);

    const agentOff = fullPlugins.map((p) =>
      p.id === 'core.chat'
        ? { ...p, enabled: false, self_enabled: false, effective_enabled: false }
        : p,
    );
    const ctxAgentOff = { plugins: agentOff, isLocalRuntime: true };
    expect(isSidePaneKindAvailable('agent_chat', ctxAgentOff)).toBe(false);
    expect(isSidePaneKindAvailable('workflow_run', ctxAgentOff)).toBe(false);
    expect(isSidePaneKindAvailable('git_diff', ctxAgentOff)).toBe(false);
    expect(isSidePaneKindAvailable('terminal', ctxAgentOff)).toBe(false);
  });

  it('absorbs detail_inspector extensions into overflow menu with zero uninstalled store ads', () => {
    const unregister = registerSidePanePluginTab({
      extensionId: 'ext-auth-browser',
      title: '内置浏览器',
      description: '已安装扩展视图',
      slot: 'detail_inspector',
    });
    try {
      const overflow = getOverflowLauncherItems(
        { plugins: fullPlugins, isLocalRuntime: false },
        [
          {
            id: 'ext-enabled-inspector',
            name: '合规审计视图',
            grade: 'G1',
            driver: 'wasm',
            capabilities: ['ui'],
            ui_slots: ['inspector'],
            enabled: true,
          },
          {
            id: 'ext-disabled-ad',
            name: '未安装推广插件',
            grade: 'G1',
            driver: 'wasm',
            capabilities: ['ui'],
            ui_slots: ['inspector'],
            enabled: false,
          },
        ],
      );
      const labels = overflow.map((i) => i.label);
      expect(labels).toContain('合规审计视图');
      expect(labels).toContain('内置浏览器');
      expect(labels).not.toContain('未安装推广插件');
    } finally {
      unregister();
    }
  });
});

describe('Global Companion Side Pane — Component Behavior (IME, Auto-Suspend, Diff Purification)', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;
  let container: HTMLElement | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mockWorkspaceState.plugins = [];
    mockWorkspaceState.isPluginEnabled = () => true;
    const dom = installMiniDom();
    container = dom.container;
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
    container = null;
  });

  it('auto-suspends SidePane on Settings and Extensions routes without losing tabs', async () => {
    let observed: SidePaneContextValue | null = null;
    function Probe() {
      observed = useSidePane();
      return null;
    }

    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-suspend-test"
          activeSection="chat"
          activeConversationId="conv-1"
          isLocalRuntime={false}
          navigation={{}}
        >
          <Probe />
        </SidePaneProvider>,
      );
    });

    await act(async () => {
      observed!.openSidePaneTab({
        kind: 'workspace_doc',
        title: '需求说明书',
        uri: 'fdb://s1/kb/doc-9',
      });
    });

    expect(observed!.isRenderedOpen).toBe(true);
    expect(observed!.visibleTabs).toHaveLength(1);

    // Navigate to Settings -> auto-suspends without losing state
    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-suspend-test"
          activeSection="settings"
          activeConversationId="conv-1"
          isLocalRuntime={false}
          navigation={{}}
        >
          <Probe />
        </SidePaneProvider>,
      );
    });

    expect(observed!.suspended).toBe(true);
    expect(observed!.isRenderedOpen).toBe(false);
    expect(observed!.state.tabs).toHaveLength(1);

    // Navigate back to KB -> immediately restored
    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-suspend-test"
          activeSection="kb"
          activeConversationId="conv-1"
          isLocalRuntime={false}
          navigation={{}}
        >
          <Probe />
        </SidePaneProvider>,
      );
    });

    expect(observed!.suspended).toBe(false);
    expect(observed!.isRenderedOpen).toBe(true);
    expect(observed!.visibleTabs).toHaveLength(1);
  });

  it('guards SidePaneNewTabLauncher search Enter key during Chinese IME composition', async () => {
    let ctx: SidePaneContextValue | null = null;
    function Capture() {
      ctx = useSidePane();
      return <SidePaneNewTabLauncher />;
    }

    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-ime-test"
          activeSection="chat"
          activeConversationId="conv-1"
          isLocalRuntime={false}
          navigation={{}}
        >
          <Capture />
        </SidePaneProvider>,
      );
    });

    await act(async () => {
      ctx!.openNewTab();
    });

    const input = findNodes(container, (n) => n.tagName === 'INPUT')[0];
    expect(input).toBeDefined();
    const props = getReactProps<{
      onChange: (e: { target: { value: string } }) => void;
      onCompositionStart: () => void;
      onCompositionEnd: () => void;
      onKeyDown: (e: Record<string, unknown>) => void;
    }>(input);

    // Type a URL so a search hit is immediately available without debounce
    await act(async () => {
      props.onChange({ target: { value: 'https://example.com/spec' } });
    });

    // Press Enter WHILE composing (Chinese IME candidate selection) -> must NOT open tab
    await act(async () => {
      const latestInput = findNodes(container, (n) => n.tagName === 'INPUT')[0];
      const latestProps = getReactProps<typeof props>(latestInput);
      latestProps.onCompositionStart();
      latestProps.onKeyDown({
        key: 'Enter',
        keyCode: 229,
        nativeEvent: { isComposing: true, keyCode: 229 },
        preventDefault: vi.fn(),
      });
    });

    expect(ctx!.state.tabs).toHaveLength(1);
    expect(ctx!.state.tabs[0].kind).toBe('new_tab');

    // Now press Enter AFTER composition completes (beyond Safari 50ms guard) -> opens hit in-place!
    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow);
    try {
      await act(async () => {
        const latestInput = findNodes(container, (n) => n.tagName === 'INPUT')[0];
        const latestProps = getReactProps<typeof props>(latestInput);
        latestProps.onCompositionEnd();
        nowSpy.mockReturnValue(realNow + 100);
        latestProps.onKeyDown({
          key: 'Enter',
          keyCode: 13,
          nativeEvent: { isComposing: false, keyCode: 13 },
          preventDefault: vi.fn(),
        });
      });
    } finally {
      nowSpy.mockRestore();
    }

    expect(ctx!.state.tabs[0].kind).toBe('plugin_view');
    expect(ctx!.state.tabs[0].uri).toBe('https://example.com/spec');
  });

  it('purifies SidePaneGitDiffTab empty state (zero +0 -0, zero disabled Copy Patch, zero split/unified bar) and renders accordion when diff exists', async () => {
    const emptyTab: SidePaneTab = {
      id: 'diff-empty',
      kind: 'git_diff',
      title: '变更',
      uri: 'sidepane://harness/git-diff',
      scope: 'session',
      pinned: false,
      sessionId: 'conv-1',
      createdAt: 1,
      lastActivatedAt: 1,
    };

    // Desktop runtime unbound empty state -> clean empty state with single "选择目录" button
    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-diff-test"
          activeSection="chat"
          activeConversationId="conv-1"
          isLocalRuntime
          navigation={{}}
        >
          <SidePaneGitDiffTab tab={emptyTab} />
        </SidePaneProvider>,
      );
    });

    const emptyText = collectText(container);
    expect(emptyText).toContain('尚未关联本地代码目录');
    expect(emptyText).toContain('选择目录');
    expect(emptyText).not.toContain('+0');
    expect(emptyText).not.toContain('-0');
    expect(emptyText).not.toContain('复制 Patch');
    expect(emptyText).not.toContain('分栏');

    // Non-empty diff -> renders source filter + vertical accordion file list
    const populatedTab: SidePaneTab = {
      ...emptyTab,
      id: 'diff-live',
      payload: {
        diffEntries: [
          {
            id: 'd-1',
            path: 'apps/web/src/App.tsx',
            diff: '@@ -1,2 +1,3 @@\n-const oldVal = 1;\n+const newVal = 2;\n+export { newVal };',
            source: 'agent',
          },
        ],
      },
    };

    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-diff-test"
          activeSection="chat"
          activeConversationId="conv-1"
          isLocalRuntime
          navigation={{}}
        >
          <SidePaneGitDiffTab tab={populatedTab} />
        </SidePaneProvider>,
      );
    });

    const liveText = collectText(container);
    expect(liveText).toContain('本轮改动');
    expect(liveText).toContain('未暂存');
    expect(liveText).toContain('已暂存');
    expect(liveText).toContain('App.tsx');
    expect(liveText).toContain('apps/web/src');
    expect(liveText).toContain('+2');
    expect(liveText).toContain('-1');
  });

  it('isolates per-space localStorage without contaminating spaceB when switching spaceA -> spaceB', async () => {
    const store = new Map<string, string>();
    const storageMock = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    Object.defineProperty(window, 'localStorage', {
      value: storageMock,
      configurable: true,
      writable: true,
    });

    let ctx: SidePaneContextValue | null = null;
    let mountCount = 0;
    let unmountCount = 0;
    function Probe() {
      ctx = useSidePane();
      useEffect(() => {
        mountCount += 1;
        return () => {
          unmountCount += 1;
        };
      }, []);
      return null;
    }

    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-A"
          activeSection="chat"
          activeConversationId="conv-1"
          isLocalRuntime={false}
          navigation={{}}
        >
          <Probe />
        </SidePaneProvider>,
      );
    });

    await act(async () => {
      ctx!.openSidePaneTab({
        kind: 'workspace_doc',
        title: 'Space A 专属文档',
        uri: 'fdb://space-A/kb/doc-a',
      });
    });

    expect(ctx!.state.tabs).toHaveLength(1);

    // Switch to space-B -> must NOT write space-A tabs into space-B storage or render them
    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-B"
          activeSection="chat"
          activeConversationId="conv-1"
          isLocalRuntime={false}
          navigation={{}}
        >
          <Probe />
        </SidePaneProvider>,
      );
    });

    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
    expect(ctx!.state.tabs).toHaveLength(0);
    expect(ctx!.isRenderedOpen).toBe(false);
    const spaceBRaw = store.get('fdbase.sidepane.v1.space-B');
    if (spaceBRaw) {
      expect(JSON.parse(spaceBRaw).tabs).toHaveLength(0);
    }
    const spaceARaw = store.get('fdbase.sidepane.v1.space-A');
    expect(spaceARaw).toBeDefined();
    expect(JSON.parse(spaceARaw!).tabs).toHaveLength(1);
    expect(JSON.parse(spaceARaw!).tabs[0].uri).toBe('fdb://space-A/kb/doc-a');

    // Switch back to space-A -> still zero remounts and space-A tabs intact!
    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-A"
          activeSection="chat"
          activeConversationId="conv-1"
          isLocalRuntime={false}
          navigation={{}}
        >
          <Probe />
        </SidePaneProvider>,
      );
    });

    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
    expect(ctx!.state.tabs).toHaveLength(1);
    expect(ctx!.state.tabs[0].uri).toBe('fdb://space-A/kb/doc-a');
  });

  it('streams deltas into new SidePaneAgentChatTab without wiping the optimistic assistant bubble', async () => {
    vi.mocked(createConversation).mockResolvedValueOnce({
      id: 'conv-created-1',
      org_id: 'org-1',
      space_id: 'space-chat',
      title: '支线提问',
      agent_name: '助手',
      agent_color: 'neutral',
      last_message_preview: '',
      pending_approval_count: 0,
      created_at: '2027-01-01T00:00:00Z',
      updated_at: '2027-01-01T00:00:00Z',
    });
    vi.mocked(streamChatMessage).mockImplementationOnce(async (_convId, _body, onEvent) => {
      onEvent({ type: 'delta', text: '这是流式回复' });
      onEvent({ type: 'delta', text: '内容！' });
    });

    const chatTab: SidePaneTab = {
      id: 'chat-new-1',
      kind: 'agent_chat',
      title: '侧栏对话',
      uri: 'sidepane://chat/new-1',
      scope: 'workspace',
      pinned: false,
      sessionId: null,
      createdAt: 1,
      lastActivatedAt: 1,
    };

    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-chat"
          activeSection="kb"
          activeConversationId={null}
          isLocalRuntime={false}
          navigation={{}}
        >
          <SidePaneAgentChatTab tab={chatTab} />
        </SidePaneProvider>,
      );
    });

    const textarea = findNodes(container, (n) => n.tagName === 'TEXTAREA')[0];
    const taProps = getReactProps<{
      onChange: (e: { target: { value: string } }) => void;
    }>(textarea);

    await act(async () => {
      taProps.onChange({ target: { value: '帮我总结一下' } });
    });

    const sendBtn = findNodes(
      container,
      (n) =>
        n.tagName === 'BUTTON' &&
        (n.attributes as Map<string, string> | undefined)?.get('aria-label') === '发送消息',
    )[0];
    const btnProps = getReactProps<{ onClick: () => void }>(sendBtn);

    await act(async () => {
      btnProps.onClick();
    });

    expect(vi.mocked(listMessages)).not.toHaveBeenCalled();
    const text = collectText(container);
    expect(text).toContain('帮我总结一下');
    expect(text).toContain('这是流式回复内容！');
  });

  it('maps calendar_event hits from globalSearch in SidePaneNewTabLauncher and cleans up col-resizing on SidePaneHost unmount', async () => {
    vi.mocked(globalSearch).mockResolvedValueOnce({
      query: '评审',
      hits: [
        {
          kind: 'calendar_event',
          module_id: 'calendar',
          id: 'ev-42',
          space_id: 'space-cal',
          title: 'Q1 架构评审会',
          snippet: '周三 14:00',
          uri: 'fdb://space-cal/calendar/ev-42',
        },
      ],
    });

    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-cal"
          activeSection="chat"
          activeConversationId="conv-1"
          isLocalRuntime={false}
          navigation={{}}
        >
          <SidePaneNewTabLauncher />
        </SidePaneProvider>,
      );
    });

    const input = findNodes(container, (n) => n.tagName === 'INPUT')[0];
    const inputProps = getReactProps<{
      onChange: (e: { target: { value: string } }) => void;
    }>(input);

    const pendingCallbacks: Array<() => void> = [];
    const setTimeoutSpy = vi
      .spyOn(window, 'setTimeout')
      .mockImplementation(((fn: () => void) => {
        pendingCallbacks.push(fn);
        return 1 as unknown as number;
      }) as typeof window.setTimeout);

    try {
      await act(async () => {
        inputProps.onChange({ target: { value: '评审' } });
      });
      await act(async () => {
        for (const cb of pendingCallbacks) cb();
      });
    } finally {
      setTimeoutSpy.mockRestore();
    }

    const launcherText = collectText(container);
    expect(launcherText).toContain('Q1 架构评审会');
    expect(launcherText).toContain('日程');

    // Verify SidePaneHost cleans up body.col-resizing on unmount
    const removedClasses: string[] = [];
    Object.defineProperty(document.body, 'classList', {
      value: {
        add: () => {},
        remove: (cls: string) => removedClasses.push(cls),
      },
      configurable: true,
    });

    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-cal"
          activeSection="chat"
          activeConversationId="conv-1"
          isLocalRuntime={false}
          navigation={{}}
        >
          <SidePaneHost />
        </SidePaneProvider>,
      );
    });

    await act(async () => {
      root!.render(null);
    });

    expect(removedClasses).toContain('col-resizing');
  });

  it('renders frameless 3-column shell with fixed-anchor [◫左]/[◫右] toggles, zero duplicate SidePane collapse button, and NavRail bottom-left utility zone', async () => {
    const onOpenCommandPalette = vi.fn();
    const onSelectSection = vi.fn();
    const onToggleRoster = vi.fn();
    let ctx: SidePaneContextValue | null = null;

    function FrameProbe() {
      ctx = useSidePane();
      return (
        <SidePaneAppFrame
          showRosterToggle
          rosterCollapsed={false}
          onToggleRoster={onToggleRoster}
          navRail={
            <NavRail
              activeSection="chat"
              onSelectSection={onSelectSection}
              updateCheck={null}
              versionLabel="v1.0.0"
              resolvedTheme="light"
              onToggleTheme={vi.fn()}
              onOpenCommandPalette={onOpenCommandPalette}
              onOpenApprovalLog={vi.fn()}
              spaces={[
                {
                  id: 'sp-1',
                  org_id: 'org-1',
                  name: '默认空间',
                  slug: 'default',
                  description: '',
                  accent_color: 'neutral',
                  is_default: true,
                  created_at: '2027-01-01T00:00:00Z',
                  updated_at: '2027-01-01T00:00:00Z',
                },
              ]}
              activeSpaceId="sp-1"
              onSelectSpace={vi.fn()}
              onOpenWhatsNew={vi.fn()}
              onCheckUpdates={vi.fn()}
              user={{
                id: 'u-1',
                org_id: 'org-1',
                email: 'a@b.c',
                display_name: 'Owner',
                avatar_color: 'neutral',
                role: 'owner',
                status: 'active',
                created_at: '2027-01-01T00:00:00Z',
              }}
              org={null}
              onSignOut={vi.fn()}
            />
          }
          mainStage={<div>主舞台</div>}
        />
      );
    }

    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-frameless-test"
          activeSection="chat"
          activeConversationId="conv-1"
          isLocalRuntime={false}
          navigation={{}}
        >
          <FrameProbe />
        </SidePaneProvider>,
      );
    });

    // Zero top WindowBar header; fixed-anchor left & right toggles present
    const banners = findNodes(
      container,
      (n) => (n.attributes as Map<string, string> | undefined)?.get('role') === 'banner',
    );
    expect(banners).toHaveLength(0);

    const leftToggle = findNodes(
      container,
      (n) =>
        (n.attributes as Map<string, string> | undefined)?.get('data-testid') ===
        'shell-fixed-left-toggle',
    );
    const rightToggle = findNodes(
      container,
      (n) =>
        (n.attributes as Map<string, string> | undefined)?.get('data-testid') ===
        'shell-fixed-right-toggle',
    );
    expect(leftToggle).toHaveLength(1);
    expect(rightToggle).toHaveLength(1);

    // Bottom-left NavRail has Search (⌘K), Notifications bell, Account menu with Settings — NO standalone Settings icon button
    const searchBtn = findNodes(
      container,
      (n) =>
        (n.attributes as Map<string, string> | undefined)?.get('data-testid') ===
        'nav-rail-search-btn',
    );
    expect(searchBtn).toHaveLength(1);
    const settingsRailButtons = findNodes(
      container,
      (n) =>
        n.tagName === 'BUTTON' &&
        (n.attributes as Map<string, string> | undefined)?.get('aria-label') === '系统设置',
    );
    expect(settingsRailButtons).toHaveLength(0);
    const settingsMenuItem = findNodes(
      container,
      (n) =>
        (n.attributes as Map<string, string> | undefined)?.get('data-testid') ===
        'nav-user-settings-item',
    );
    expect(settingsMenuItem).toHaveLength(1);

    // Open Side Pane -> single right toggle only, zero duplicate collapse button inside SidePaneTabBar
    await act(async () => {
      ctx!.openNewTab();
    });

    const duplicateCollapse = findNodes(
      container,
      (n) =>
        (n.attributes as Map<string, string> | undefined)?.get('data-testid') ===
        'sidepane-collapse-btn',
    );
    expect(duplicateCollapse).toHaveLength(0);

    // Fullscreen + new tab bar render cleanly
    await act(async () => {
      root!.render(
        <SidePaneProvider
          activeSpaceId="space-frameless-test"
          activeSection="chat"
          activeConversationId="conv-1"
          isLocalRuntime={false}
          navigation={{}}
        >
          <SidePaneTabBar />
        </SidePaneProvider>,
      );
    });
    const fullscreenBtn = findNodes(
      container,
      (n) =>
        (n.attributes as Map<string, string> | undefined)?.get('data-testid') ===
        'sidepane-fullscreen-btn',
    );
    expect(fullscreenBtn).toHaveLength(1);
  });
});
