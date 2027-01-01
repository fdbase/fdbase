/**
 * Public barrel for the NSH Global Companion Side Pane (`apps/NSH/src/shell/sidepane/`).
 */
export {
  defaultIconForTabKind,
  defaultScopeForTabKind,
  SIDE_PANE_DEFAULT_WIDTH,
  SIDE_PANE_KIND_META,
  SIDE_PANE_MAX_RECENT_CLOSED,
  SIDE_PANE_MAX_WIDTH,
  SIDE_PANE_MIN_WIDTH,
  SIDE_PANE_NEW_TAB_KEY,
  SIDE_PANE_SUSPENDED_ROUTES,
  type SidePaneKindMeta,
  type SidePaneLauncherItem,
  type SidePaneRecentClosedEntry,
  type SidePaneRecommendationItem,
  type SidePaneRecommendationProvider,
  type SidePaneRendererContext,
  type SidePaneTab,
  type SidePaneTabDescriptor,
  type SidePaneTabKind,
  type SidePaneTabRenderer,
  type SidePaneTabScope,
} from "./sidePaneTypes";

export {
  activateSidePaneTab,
  activeSessionScopeId,
  activeSidePaneTab,
  activeSidePaneTabId,
  allSpaceSidePaneTabs,
  clampSidePaneWidth,
  closeAllTabs,
  closeOtherTabs,
  closeSidePaneTab,
  effectiveSidePaneVisible,
  ensureSidePaneHasTabWhenOpened,
  hydrateSidePaneForSpace,
  isSidePaneSuspended,
  keepAliveSidePaneTabs,
  openNewTab,
  openSidePaneTab,
  type OpenSidePaneTabOptions,
  recentClosedTabs,
  reopenClosedTab,
  resetSidePaneForTest,
  setActiveSessionScope,
  setSidePaneWidth,
  sidePaneFullscreen,
  sidePaneOpen,
  sidePaneStorageKey,
  sidePaneWidth,
  toggleFullscreen,
  togglePinTab,
  toggleSidePane,
  visibleSidePaneTabs,
} from "./sidePaneStore";

export {
  collectSidePaneRecommendations,
  ensureDefaultLauncherItems,
  getOverflowLauncherItems,
  getPrimaryLauncherItems,
  getSidePaneRenderer,
  isLocalHarnessAvailable,
  isSidePanePluginEffectiveEnabled,
  isSidePaneTabKindEnabled,
  registerSidePaneLauncherItem,
  registerSidePaneRecommendationProvider,
  registerSidePaneRenderer,
  resetSidePaneRegistryForTest,
  sidePaneRegistryVersion,
} from "./sidePaneRegistry";

export { SidePaneHost, type SidePaneHostProps, renderSidePaneResizeHandle } from "./SidePaneHost";
export { SidePaneNewTabLauncher, type SidePaneNewTabLauncherProps } from "./SidePaneNewTabLauncher";
export { SidePaneQuickChatPane, type SidePaneQuickChatPaneProps } from "./SidePaneQuickChatPane";
export { SidePaneTabOverview } from "./SidePaneTabOverview";
export {
  openCalendarEventInSidePane,
  openCompanionChatInSidePane,
  openMeetingInSidePane,
  openMemoryEntryInSidePane,
  openWorkflowRunInSidePane,
  openWorkspaceNodeInSidePane,
  renderDefaultCrossModuleTab,
} from "./sidePaneDefaultRenderers";
