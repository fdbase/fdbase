export { SidePaneHost } from './SidePaneHost';
export { SidePaneAppFrame, type SidePaneAppFrameProps } from './SidePaneWorkspaceShell';
export {
  buildSidePaneDescriptorForArtifact,
  buildSidePaneDescriptorForInspectorTab,
} from './sidePaneArtifactBridge';
export { SidePaneNewTabLauncher } from './SidePaneNewTabLauncher';
export { SidePaneContentRenderer } from './SidePaneContentRenderers';
export { SidePaneGitDiffTab } from './SidePaneGitDiffTab';
export {
  SidePaneProvider,
  useSidePane,
  useSidePaneOptional,
  sidePaneReducer,
  clampSidePaneWidth,
  filterVisibleSidePaneTabs,
  isTabVisibleInContext,
  type SidePaneContextValue,
  type SidePaneProviderProps,
} from './sidePaneStore';
export {
  SIDE_PANE_TAB_REGISTRY,
  isSidePaneKindAvailable,
  isPluginEffectivelyEnabled,
  registerSidePanePluginTab,
  getRegisteredSidePanePluginTabs,
  type SidePaneAvailabilityContext,
  type SidePaneTabRegistration,
  type RegisteredPluginSidePaneTab,
} from './sidePaneRegistry';
export {
  getPrimaryLauncherCards,
  getOverflowLauncherItems,
  type SidePaneLauncherCardSpec,
  type SidePaneOverflowItem,
} from './sidePaneLauncherCatalog';
export {
  SIDE_PANE_MIN_WIDTH,
  SIDE_PANE_DEFAULT_WIDTH,
  SIDE_PANE_MAX_WIDTH,
  SIDE_PANE_MAX_CLOSED,
  SIDE_PANE_SUSPENDED_SECTIONS,
  inferDefaultTabScope,
  createEmptySpaceSidePaneState,
  type SidePaneTabKind,
  type SidePaneTabScope,
  type SidePaneTabDescriptor,
  type SidePaneTab,
  type SidePaneTabPayload,
  type SidePaneDiffEntry,
  type ClosedSidePaneTab,
  type SidePaneSpaceState,
  type SidePaneNavigationBridge,
} from './sidePaneTypes';
