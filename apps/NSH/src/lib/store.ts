/**
 * Centralized reactive app state for FDBase NSH Desktop.
 * - Auto-boots bundled local `fdbase local` + PG17 on launch and binds its dynamic loopback URL.
 * - Persists non-secret UI preferences (`route`, `space`, `appearance`, `sidebar`) via NSH `Storage`.
 * - Subscribes to both zero-IPC `fdbase-native` EdgeEvents and `/api/v1/events/stream` SSE.
 */

export {
  activeServer,
  activeServerId,
  activeSpace,
  activeSpaceId,
  authToken,
  backendConnected,
  bootError,
  bootState,
  currentUser,
  hasCustomCurrentProfile,
  isSpacePluginEnabled,
  localServerStatus,
  resetCurrentUserProfile,
  servers,
  spaces,
  syncSpacePluginEnabled,
  updateCurrentUserProfile,
} from "./store/authServer";
export * from "./store/botEvents";
export {
  connectionState,
  showReconnectBanner,
  sseConnectionState,
  sseOffline,
  updateConnectionState,
} from "./store/connection";
export { flushPendingDeepLink, openDeepLink } from "./store/deepLinks";
export {
  dispatchEdgeEvent,
  reconnectSystemEventsNow,
  resyncBootstrapInBackground,
  subscribeEdgeEvent,
} from "./store/edgeBus";
export * from "./store/extensionSlots";
export {
  activeEntry,
  activeRoute,
  activeRouteParams,
  bumpNavigationGeneration,
  canGoBack,
  canGoForward,
  canonicalizeSettingsSection,
  clearPendingHighlightTarget,
  clearQuickCaptureDraft,
  commandPaletteOpen,
  computeNodeState,
  cycleSidebarMode,
  dataRefreshTick,
  effectiveSidebarCollapsed,
  effectiveSidebarMode,
  exitSettings,
  goBack,
  goForward,
  handleWindowBoundsChange,
  inspectorFullView,
  inspectorOpen,
  isNarrowWindow,
  navigate,
  navigationGeneration,
  newItemRequest,
  notificationsOpen,
  pendingDeepLink,
  pendingHighlightTarget,
  pendingPairLink,
  persistedWindowBounds,
  previousWorkspaceRoute,
  quickCaptureDraft,
  quickCaptureOpen,
  quitConfirmOpen,
  registerInspectorToggleDelegate,
  requestNewItem,
  requestThreadSwitch,
  resolveCanonicalRoute,
  setPendingHighlightTarget,
  setSidebarMode,
  sidebarCollapsed,
  sidebarMode,
  threadSwitchRequest,
  toggleInspector,
  toggleInspectorFullView,
  toggleSidebarCollapsed,
  triggerDataRefresh,
  windowActive,
  windowBounds,
  windowFocused,
  windowMinimized,
  windowMode,
  windowWidth,
  zenMode,
} from "./store/navigation";
export {
  DEFAULT_PRIMARY_NAV_ORDER,
  isCustomNavOrder,
  movePrimaryNavRoute,
  primaryNavOrder,
  reorderNavList,
  reorderVisibleWithinFullOrder,
  resetPrimaryNavOrder,
  restorePrimaryNavOrder,
  sanitizePrimaryNavOrder,
  setPrimaryNavOrder,
} from "./store/navOrder";
export * from "./store/notification";
export * from "./store/theme";
export {
  dismissToast,
  pushToast,
  toastManager,
  toastPaused,
  toastUndo,
  visibleToasts,
} from "./store/toast";
export {
  DEEP_LINK_QUEUE_TTL_MS,
  NARROW_WINDOW_BREAKPOINT,
  PREF_NAV_ORDER,
  type ConnectionStatus,
  type ConversationActivityInput,
  type HighlightTarget,
  type OsNotificationRequest,
  type PendingDeepLinkEntry,
  type PendingPairLink,
  type QuickCaptureDraft,
  type StoreThemeSlug,
  type WindowBoundsRect,
} from "./store/types";
export { createSpace, selectSpace } from "./store/spaces";
export {
  disconnectRemoteServer,
  hydrateBootstrapData,
  hydrateServersAndBootstrap,
  initAppSession,
  prepareAppShutdown,
  switchServer,
} from "./store/session";
