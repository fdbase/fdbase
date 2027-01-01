import type { ConversationId } from '../../api/types';
import type { NavSection } from '../NavRail';
import {
  clampSidePaneWidth,
  readStoredSpaceSidePaneState,
  writeStoredSpaceSidePaneState,
} from './sidePaneStorage';
import {
  inferDefaultTabScope,
  SIDE_PANE_MAX_CLOSED,
  type ClosedSidePaneTab,
  type SidePaneSpaceState,
  type SidePaneTab,
  type SidePaneTabDescriptor,
} from './sidePaneTypes';

export {
  clampSidePaneWidth,
  readStoredSpaceSidePaneState,
  writeStoredSpaceSidePaneState,
};

let tabIdCounter = 0;
function createTabId(kind: string): string {
  tabIdCounter += 1;
  return `sp-${kind}-${Date.now().toString(36)}-${tabIdCounter}`;
}

export function isTabVisibleInContext(
  tab: SidePaneTab,
  activeSection: NavSection,
  activeConversationId: ConversationId | null,
): boolean {
  if (tab.scope === 'workspace' || tab.pinned) return true;
  if (activeSection !== 'chat') return false;
  if (!tab.sessionId) return true;
  return tab.sessionId === activeConversationId;
}

export function filterVisibleSidePaneTabs(
  tabs: readonly SidePaneTab[],
  activeSection: NavSection,
  activeConversationId: ConversationId | null,
): readonly SidePaneTab[] {
  return tabs.filter((tab) =>
    isTabVisibleInContext(tab, activeSection, activeConversationId),
  );
}

function createNewTabRecord(now: number): SidePaneTab {
  return {
    id: createTabId('new_tab'),
    kind: 'new_tab',
    title: '新标签页',
    uri: `sidepane://new-tab/${now}-${tabIdCounter + 1}`,
    scope: 'workspace',
    pinned: false,
    sessionId: null,
    createdAt: now,
    lastActivatedAt: now,
  };
}

function pushClosedTabs(
  existing: readonly ClosedSidePaneTab[],
  closing: readonly SidePaneTab[],
  now: number,
): readonly ClosedSidePaneTab[] {
  const candidates = closing.filter((t) => t.kind !== 'new_tab');
  if (candidates.length === 0) return existing;
  const dedupedExisting = existing.filter(
    (entry) => !candidates.some((c) => c.uri === entry.tab.uri),
  );
  const added = candidates.map((tab) => ({ tab, closedAt: now }));
  return [...added, ...dedupedExisting].slice(0, SIDE_PANE_MAX_CLOSED);
}

export type SidePaneAction =
  | { type: 'load_space'; state: SidePaneSpaceState }
  | {
      type: 'open_tab';
      descriptor: SidePaneTabDescriptor;
      activeSection: NavSection;
      activeConversationId: ConversationId | null;
      now: number;
    }
  | { type: 'open_new_tab'; now: number }
  | { type: 'activate_tab'; tabId: string; now: number }
  | {
      type: 'close_tab';
      tabId: string;
      activeSection: NavSection;
      activeConversationId: ConversationId | null;
      now: number;
    }
  | {
      type: 'close_other_tabs';
      keepTabId: string;
      activeSection: NavSection;
      activeConversationId: ConversationId | null;
      now: number;
    }
  | {
      type: 'close_all_tabs';
      activeSection: NavSection;
      activeConversationId: ConversationId | null;
      now: number;
    }
  | { type: 'reopen_closed'; tabId?: string; now: number }
  | { type: 'toggle_pin'; tabId: string }
  | {
      type: 'toggle_open';
      activeSection: NavSection;
      activeConversationId: ConversationId | null;
      now: number;
    }
  | { type: 'set_open'; open: boolean; now: number }
  | { type: 'toggle_fullscreen' }
  | { type: 'set_width'; width: number };

export function sidePaneReducer(
  state: SidePaneSpaceState,
  action: SidePaneAction,
): SidePaneSpaceState {
  switch (action.type) {
    case 'load_space':
      return action.state;

    case 'open_tab': {
      const { descriptor, activeConversationId, now } = action;
      const scope =
        descriptor.scope ??
        inferDefaultTabScope(descriptor.kind, descriptor.payload);
      const sessionId =
        scope === 'session'
          ? (descriptor.sessionId ?? activeConversationId ?? null)
          : (descriptor.sessionId ?? null);

      const existing = state.tabs.find((t) => {
        if (t.uri !== descriptor.uri) return false;
        if (t.scope === 'session' && scope === 'session') {
          return t.sessionId === sessionId;
        }
        return true;
      });

      if (existing) {
        const updatedTab: SidePaneTab = {
          ...existing,
          title: descriptor.title || existing.title,
          payload: descriptor.payload ?? existing.payload,
          lastActivatedAt: now,
        };
        const withoutReplacedNewTab =
          descriptor.replaceActiveNewTab && state.activeTabId
            ? state.tabs.filter(
                (t) =>
                  t.id === existing.id ||
                  !(t.id === state.activeTabId && t.kind === 'new_tab'),
              )
            : state.tabs;
        return {
          ...state,
          open: true,
          tabs: withoutReplacedNewTab.map((t) =>
            t.id === existing.id ? updatedTab : t,
          ),
          activeTabId: existing.id,
        };
      }

      const nextTab: SidePaneTab = {
        id: descriptor.id ?? createTabId(descriptor.kind),
        kind: descriptor.kind,
        title: descriptor.title,
        uri: descriptor.uri,
        scope,
        pinned: Boolean(descriptor.pinned),
        sessionId,
        pluginId: descriptor.pluginId,
        payload: descriptor.payload,
        createdAt: now,
        lastActivatedAt: now,
      };

      const activeTab = state.tabs.find((t) => t.id === state.activeTabId);
      const shouldReplace =
        Boolean(descriptor.replaceActiveNewTab) &&
        activeTab?.kind === 'new_tab';
      const nextTabs = shouldReplace
        ? state.tabs.map((t) => (t.id === activeTab!.id ? nextTab : t))
        : [...state.tabs, nextTab];

      return {
        ...state,
        open: true,
        tabs: nextTabs,
        activeTabId: nextTab.id,
      };
    }

    case 'open_new_tab': {
      const currentActive = state.tabs.find((t) => t.id === state.activeTabId);
      if (state.open && currentActive?.kind === 'new_tab') return state;
      const nextTab = createNewTabRecord(action.now);
      return {
        ...state,
        open: true,
        tabs: [...state.tabs, nextTab],
        activeTabId: nextTab.id,
      };
    }

    case 'activate_tab': {
      const found = state.tabs.find((t) => t.id === action.tabId);
      if (!found) return state;
      return {
        ...state,
        open: true,
        activeTabId: found.id,
        tabs: state.tabs.map((t) =>
          t.id === found.id ? { ...t, lastActivatedAt: action.now } : t,
        ),
      };
    }

    case 'close_tab': {
      const target = state.tabs.find((t) => t.id === action.tabId);
      if (!target) return state;
      const visibleBefore = filterVisibleSidePaneTabs(
        state.tabs,
        action.activeSection,
        action.activeConversationId,
      );
      const visibleIdx = visibleBefore.findIndex((t) => t.id === action.tabId);
      const remainingTabs = state.tabs.filter((t) => t.id !== action.tabId);
      const remainingVisible = filterVisibleSidePaneTabs(
        remainingTabs,
        action.activeSection,
        action.activeConversationId,
      );
      const recentClosed = pushClosedTabs(
        state.recentClosed,
        [target],
        action.now,
      );

      if (remainingVisible.length === 0) {
        return {
          ...state,
          open: false,
          fullscreen: false,
          tabs: remainingTabs,
          activeTabId: remainingTabs[0]?.id ?? null,
          recentClosed,
        };
      }

      let nextActiveId = state.activeTabId;
      if (state.activeTabId === action.tabId) {
        const nextIdx = Math.min(
          Math.max(0, visibleIdx),
          remainingVisible.length - 1,
        );
        nextActiveId = remainingVisible[nextIdx]?.id ?? remainingVisible[0].id;
      }
      return {
        ...state,
        tabs: remainingTabs,
        activeTabId: nextActiveId,
        recentClosed,
      };
    }

    case 'close_other_tabs': {
      const visible = filterVisibleSidePaneTabs(
        state.tabs,
        action.activeSection,
        action.activeConversationId,
      );
      const keep = visible.find((t) => t.id === action.keepTabId);
      if (!keep) return state;
      const otherIds = new Set(
        visible.filter((t) => t.id !== action.keepTabId).map((t) => t.id),
      );
      const closing = state.tabs.filter((t) => otherIds.has(t.id));
      return {
        ...state,
        tabs: state.tabs.filter((t) => !otherIds.has(t.id)),
        activeTabId: keep.id,
        recentClosed: pushClosedTabs(state.recentClosed, closing, action.now),
      };
    }

    case 'close_all_tabs': {
      const visible = filterVisibleSidePaneTabs(
        state.tabs,
        action.activeSection,
        action.activeConversationId,
      );
      const visibleIds = new Set(visible.map((t) => t.id));
      const closing = state.tabs.filter((t) => visibleIds.has(t.id));
      const remainingTabs = state.tabs.filter((t) => !visibleIds.has(t.id));
      return {
        ...state,
        open: false,
        fullscreen: false,
        tabs: remainingTabs,
        activeTabId: remainingTabs[0]?.id ?? null,
        recentClosed: pushClosedTabs(state.recentClosed, closing, action.now),
      };
    }

    case 'reopen_closed': {
      if (state.recentClosed.length === 0) return state;
      const idx = action.tabId
        ? state.recentClosed.findIndex((c) => c.tab.id === action.tabId)
        : 0;
      const safeIdx = idx >= 0 ? idx : 0;
      const picked = state.recentClosed[safeIdx];
      if (!picked) return state;
      const restClosed = state.recentClosed.filter((_, i) => i !== safeIdx);
      const existing = state.tabs.find((t) => t.uri === picked.tab.uri);
      if (existing) {
        return {
          ...state,
          open: true,
          activeTabId: existing.id,
          recentClosed: restClosed,
        };
      }
      const restored: SidePaneTab = {
        ...picked.tab,
        lastActivatedAt: action.now,
      };
      return {
        ...state,
        open: true,
        tabs: [...state.tabs, restored],
        activeTabId: restored.id,
        recentClosed: restClosed,
      };
    }

    case 'toggle_pin':
      return {
        ...state,
        tabs: state.tabs.map((t) =>
          t.id === action.tabId ? { ...t, pinned: !t.pinned } : t,
        ),
      };

    case 'toggle_open': {
      if (state.open) return { ...state, open: false, fullscreen: false };
      const visible = filterVisibleSidePaneTabs(
        state.tabs,
        action.activeSection,
        action.activeConversationId,
      );
      if (visible.length === 0) {
        const nextTab = createNewTabRecord(action.now);
        return {
          ...state,
          open: true,
          tabs: [...state.tabs, nextTab],
          activeTabId: nextTab.id,
        };
      }
      const activeIsVisible = visible.some((t) => t.id === state.activeTabId);
      return {
        ...state,
        open: true,
        activeTabId: activeIsVisible
          ? state.activeTabId
          : visible[visible.length - 1].id,
      };
    }

    case 'set_open': {
      if (!action.open) return { ...state, open: false, fullscreen: false };
      if (state.tabs.length === 0) {
        const nextTab = createNewTabRecord(action.now);
        return {
          ...state,
          open: true,
          tabs: [nextTab],
          activeTabId: nextTab.id,
        };
      }
      return { ...state, open: true };
    }

    case 'toggle_fullscreen':
      return state.open ? { ...state, fullscreen: !state.fullscreen } : state;

    case 'set_width':
      return { ...state, width: clampSidePaneWidth(action.width) };
  }
}
