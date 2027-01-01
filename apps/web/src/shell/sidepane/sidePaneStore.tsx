import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  type ReactNode,
} from 'react';
import type { ConversationId, SpaceId } from '../../api/types';
import type { NavSection } from '../NavRail';
import {
  clampSidePaneWidth,
  filterVisibleSidePaneTabs,
  isTabVisibleInContext,
  readStoredSpaceSidePaneState,
  sidePaneReducer,
  writeStoredSpaceSidePaneState,
  type SidePaneAction,
} from './sidePaneReducer';
import {
  SIDE_PANE_SUSPENDED_SECTIONS,
  type SidePaneNavigationBridge,
  type SidePaneSpaceState,
  type SidePaneTab,
  type SidePaneTabDescriptor,
} from './sidePaneTypes';

/* eslint-disable react-refresh/only-export-components -- Store module exports provider, reducer helpers, and domain hooks. */
export {
  clampSidePaneWidth,
  filterVisibleSidePaneTabs,
  isTabVisibleInContext,
  sidePaneReducer,
  type SidePaneAction,
};

export interface SidePaneContextValue {
  readonly state: SidePaneSpaceState;
  readonly visibleTabs: readonly SidePaneTab[];
  readonly activeTab: SidePaneTab | null;
  readonly suspended: boolean;
  readonly isRenderedOpen: boolean;
  readonly activeSpaceId: SpaceId | null;
  readonly activeSection: NavSection;
  readonly activeConversationId: ConversationId | null;
  readonly isLocalRuntime: boolean;
  readonly navigation: SidePaneNavigationBridge;
  readonly openSidePaneTab: (descriptor: SidePaneTabDescriptor) => void;
  readonly openNewTab: () => void;
  readonly activateTab: (tabId: string) => void;
  readonly closeSidePaneTab: (tabId: string) => void;
  readonly closeOtherTabs: (keepTabId: string) => void;
  readonly closeAllTabs: () => void;
  readonly reopenClosedTab: (tabId?: string) => void;
  readonly togglePinTab: (tabId: string) => void;
  readonly toggleSidePane: () => void;
  readonly collapseSidePane: () => void;
  readonly toggleFullscreen: () => void;
  readonly setSidePaneWidth: (width: number) => void;
}

const SidePaneContext = createContext<SidePaneContextValue | null>(null);

export interface SidePaneProviderProps {
  readonly activeSpaceId: SpaceId | null;
  readonly activeSection: NavSection;
  readonly activeConversationId: ConversationId | null;
  readonly isLocalRuntime: boolean;
  readonly navigation: SidePaneNavigationBridge;
  readonly children: ReactNode;
}

interface SpaceStateBucket {
  readonly spaceId: SpaceId | null;
  readonly state: SidePaneSpaceState;
}

type BucketAction =
  | {
      type: 'sync_space';
      spaceId: SpaceId | null;
      state: SidePaneSpaceState;
    }
  | Exclude<SidePaneAction, { type: 'load_space' }>;

function sidePaneBucketReducer(
  bucket: SpaceStateBucket,
  action: BucketAction,
): SpaceStateBucket {
  if (action.type === 'sync_space') {
    return { spaceId: action.spaceId, state: action.state };
  }
  const nextState = sidePaneReducer(bucket.state, action);
  if (nextState === bucket.state) return bucket;
  return { spaceId: bucket.spaceId, state: nextState };
}

export function SidePaneProvider({
  activeSpaceId,
  activeSection,
  activeConversationId,
  isLocalRuntime,
  navigation,
  children,
}: SidePaneProviderProps) {
  const [bucket, dispatch] = useReducer(
    sidePaneBucketReducer,
    activeSpaceId,
    (initialSpaceId): SpaceStateBucket => ({
      spaceId: initialSpaceId,
      state: readStoredSpaceSidePaneState(initialSpaceId),
    }),
  );

  const isSpaceSynced = bucket.spaceId === activeSpaceId;
  const state = useMemo(
    () =>
      isSpaceSynced ? bucket.state : readStoredSpaceSidePaneState(activeSpaceId),
    [activeSpaceId, bucket.state, isSpaceSynced],
  );

  useEffect(() => {
    if (bucket.spaceId === activeSpaceId) return;
    dispatch({
      type: 'sync_space',
      spaceId: activeSpaceId,
      state: readStoredSpaceSidePaneState(activeSpaceId),
    });
  }, [activeSpaceId, bucket.spaceId]);

  useEffect(() => {
    if (bucket.spaceId !== activeSpaceId) return;
    writeStoredSpaceSidePaneState(activeSpaceId, bucket.state);
  }, [activeSpaceId, bucket]);

  const suspended = SIDE_PANE_SUSPENDED_SECTIONS.has(activeSection);
  const visibleTabs = useMemo(
    () =>
      filterVisibleSidePaneTabs(state.tabs, activeSection, activeConversationId),
    [activeConversationId, activeSection, state.tabs],
  );
  const activeTab = useMemo(() => {
    if (visibleTabs.length === 0) return null;
    return (
      visibleTabs.find((t) => t.id === state.activeTabId) ??
      visibleTabs[visibleTabs.length - 1]
    );
  }, [state.activeTabId, visibleTabs]);

  const isRenderedOpen = !suspended && state.open && visibleTabs.length > 0;

  const openSidePaneTab = useCallback(
    (descriptor: SidePaneTabDescriptor) => {
      dispatch({
        type: 'open_tab',
        descriptor,
        activeSection,
        activeConversationId,
        now: Date.now(),
      });
    },
    [activeConversationId, activeSection],
  );

  const openNewTab = useCallback(() => {
    dispatch({ type: 'open_new_tab', now: Date.now() });
  }, []);

  const activateTab = useCallback((tabId: string) => {
    dispatch({ type: 'activate_tab', tabId, now: Date.now() });
  }, []);

  const closeSidePaneTab = useCallback(
    (tabId: string) => {
      dispatch({
        type: 'close_tab',
        tabId,
        activeSection,
        activeConversationId,
        now: Date.now(),
      });
    },
    [activeConversationId, activeSection],
  );

  const closeOtherTabs = useCallback(
    (keepTabId: string) => {
      dispatch({
        type: 'close_other_tabs',
        keepTabId,
        activeSection,
        activeConversationId,
        now: Date.now(),
      });
    },
    [activeConversationId, activeSection],
  );

  const closeAllTabs = useCallback(() => {
    dispatch({
      type: 'close_all_tabs',
      activeSection,
      activeConversationId,
      now: Date.now(),
    });
  }, [activeConversationId, activeSection]);

  const reopenClosedTab = useCallback((tabId?: string) => {
    dispatch({ type: 'reopen_closed', tabId, now: Date.now() });
  }, []);

  const togglePinTab = useCallback((tabId: string) => {
    dispatch({ type: 'toggle_pin', tabId });
  }, []);

  const toggleSidePane = useCallback(() => {
    if (suspended) return;
    dispatch({
      type: 'toggle_open',
      activeSection,
      activeConversationId,
      now: Date.now(),
    });
  }, [activeConversationId, activeSection, suspended]);

  const collapseSidePane = useCallback(() => {
    dispatch({ type: 'set_open', open: false, now: Date.now() });
  }, []);

  const toggleFullscreen = useCallback(() => {
    dispatch({ type: 'toggle_fullscreen' });
  }, []);

  const setSidePaneWidth = useCallback((width: number) => {
    dispatch({ type: 'set_width', width });
  }, []);

  const value = useMemo<SidePaneContextValue>(
    () => ({
      state,
      visibleTabs,
      activeTab,
      suspended,
      isRenderedOpen,
      activeSpaceId,
      activeSection,
      activeConversationId,
      isLocalRuntime,
      navigation,
      openSidePaneTab,
      openNewTab,
      activateTab,
      closeSidePaneTab,
      closeOtherTabs,
      closeAllTabs,
      reopenClosedTab,
      togglePinTab,
      toggleSidePane,
      collapseSidePane,
      toggleFullscreen,
      setSidePaneWidth,
    }),
    [
      activateTab,
      activeConversationId,
      activeSection,
      activeSpaceId,
      activeTab,
      closeAllTabs,
      closeOtherTabs,
      closeSidePaneTab,
      collapseSidePane,
      isLocalRuntime,
      isRenderedOpen,
      navigation,
      openNewTab,
      openSidePaneTab,
      reopenClosedTab,
      setSidePaneWidth,
      state,
      suspended,
      toggleFullscreen,
      togglePinTab,
      toggleSidePane,
      visibleTabs,
    ],
  );

  return (
    <SidePaneContext.Provider value={value}>
      {children}
    </SidePaneContext.Provider>
  );
}

export function useSidePane(): SidePaneContextValue {
  const ctx = useContext(SidePaneContext);
  if (!ctx) {
    throw new Error('useSidePane must be used inside SidePaneProvider');
  }
  return ctx;
}

export function useSidePaneOptional(): SidePaneContextValue | null {
  return useContext(SidePaneContext);
}
/* eslint-enable react-refresh/only-export-components */
