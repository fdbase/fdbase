import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { shellApi } from "@/api/shell";
import { toneToast } from "@/components/ui/toaster";
import { useShellBootstrap } from "@/hooks/useShellBootstrap";
import { useShellKeyboardAndDesktop } from "@/hooks/useShellKeyboardAndDesktop";
import { useShellNavigation } from "@/hooks/useShellNavigation";
import { getDesktopBridge } from "@/lib/desktop-bridge";
import { clearEtagCache } from "@/lib/http";
import { useI18n } from "@/lib/i18n";
import { type NavKey, parseHashRoute } from "@/lib/navigation";
import {
  broadcastAuthRevoked,
  openLeaderEventStream,
  subscribeAuthRevoked,
} from "@/lib/sse-leader";
import {
  hasImmediateSecurityAlert,
  shouldShowL0UpdateDot,
  shouldShowL2SecurityBanner,
} from "@/lib/system-update";
import { useToneColorMode } from "@/lib/theme";
import { AppLoadingSpinner, renderAppGateScreen } from "@/shell/AppGateScreens";
import {
  type AppGate,
  type SetupDefaults,
  buildAgentCompletedSseNotification,
  buildApprovalNativeNotification,
  buildMeetingReadySseNotification,
  canUserReadSystemInfo,
  computePostSnoozeUpdateStatus,
  computeRouteStateFromHash,
  cycleColorModePreference,
  detectApplePlatform,
  formatAppVersionDisplay,
  normalizePendingApprovalsCount,
  parseApprovalSseCount,
  parsePublicFormTokenFromLocation,
  readInitialHash,
  readSidebarCollapsedPref,
  resolveEffectiveNav,
  writeSidebarCollapsedPref,
} from "@/shell/app-shell-utils";
import { type ShellNavBadgeContext, shellPluginRegistry } from "@/shell/plugin-registry";
import {
  ShellContextProvider,
  type ShellAuthSliceInput,
  type ShellNavigationSliceInput,
  type ShellSpaceSliceInput,
  useShellCapabilities,
} from "@/shell/shell-hooks";
import { useDesktopShell } from "@/shell/useDesktopShell";
import type {
  AuthMeResponse,
  AuthOrg,
  AuthUser,
  SpaceSummary,
  SystemInfo,
  SystemUpdateStatus,
} from "@/types";

const ShellWorkspace = lazy(() =>
  import("@/shell/ShellWorkspace").then((m) => ({ default: m.ShellWorkspace })),
);
const PublicFormPage = lazy(() =>
  import("@/components/PublicFormPage").then((m) => ({ default: m.PublicFormPage })),
);

let explicitSignOutInFlight = false;

export function App() {
  const [publicFormToken, setPublicFormToken] = useState<string | null>(() =>
    parsePublicFormTokenFromLocation(),
  );
  useEffect(() => {
    const syncToken = () => setPublicFormToken(parsePublicFormTokenFromLocation());
    window.addEventListener("popstate", syncToken);
    window.addEventListener("hashchange", syncToken);
    return () => {
      window.removeEventListener("popstate", syncToken);
      window.removeEventListener("hashchange", syncToken);
    };
  }, []);

  if (publicFormToken) {
    return (
      <Suspense fallback={<AppLoadingSpinner label="" />}>
        <PublicFormPage token={publicFormToken} />
      </Suspense>
    );
  }
  return <AuthenticatedApp />;
}

function AuthenticatedApp() {
  const { preference: colorMode, setPreference: setColorMode } = useToneColorMode();
  const { locale, toneLocale, setLocale, hasExplicitLocale, updateBrand, t } = useI18n();

  const initialRawHash = useMemo(
    () => (typeof window === "undefined" ? "" : window.location.hash),
    [],
  );
  const initialRoute = useMemo(
    () => computeRouteStateFromHash(readInitialHash(initialRawHash)),
    [initialRawHash],
  );

  const [gate, setGate] = useState<AppGate>("loading");
  const [auth, setAuth] = useState<AuthMeResponse | null>(null);
  const [authDisabled, setAuthDisabled] = useState(false);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [bootstrapTick, setBootstrapTick] = useState(0);
  const [revokedNotice, setRevokedNotice] = useState(false);
  const [demoMode, setDemoMode] = useState(false);
  const [setupDefaults, setSetupDefaults] = useState<SetupDefaults>({});

  const [activeNav, setActiveNav] = useState<NavKey>(initialRoute.activeNav);
  const [selectedSpaceSlug, setSelectedSpaceSlug] = useState(initialRoute.spaceSlug || "org-all");
  const [vaultTargetFile, setVaultTargetFile] = useState<string | null>(
    initialRoute.vaultTargetFile,
  );
  const [routeTargetId, setRouteTargetId] = useState<string | null>(initialRoute.routeTargetId);
  const [routeSubTarget, setRouteSubTarget] = useState<string | null>(initialRoute.routeSubTarget);
  const [routeQuery, setRouteQuery] = useState<Record<string, string> | null>(
    initialRoute.routeQuery,
  );
  const [pendingApprovalsCount, setPendingApprovalsCount] = useState(0);
  const [sysInfo, setSysInfo] = useState<SystemInfo | null>(null);
  const [updateStatus, setUpdateStatus] = useState<SystemUpdateStatus | null>(null);
  const [deferringSecurityBanner, setDeferringSecurityBanner] = useState(false);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [workspaceLoaded, setWorkspaceLoaded] = useState(false);
  const [retryingWorkspace, setRetryingWorkspace] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileCaptureOpen, setMobileCaptureOpen] = useState(false);
  const [mobileCaptureMounted, setMobileCaptureMounted] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteMounted, setPaletteMounted] = useState(false);
  const [paletteTriggerSource, setPaletteTriggerSource] = useState<"keyboard" | "pointer">(
    "pointer",
  );
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutsMounted, setShortcutsMounted] = useState(false);
  const [newChatCounter, setNewChatCounter] = useState(0);
  const [createOpen, setCreateOpen] = useState(false);

  const {
    inDesktop,
    hasTopChrome,
    macDesktop,
    desktopAppInfo,
    desktopServer,
    openServerLauncher: openDesktopServerLauncher,
    openDesktopPreferences,
  } = useDesktopShell();
  const autoBindAttemptedRef = useRef(false);

  const openShortcuts = useCallback(() => {
    setShortcutsMounted(true);
    setShortcutsOpen(true);
  }, []);

  const openPalette = useCallback(() => {
    setPaletteTriggerSource("pointer");
    setPaletteMounted(true);
    setPaletteOpen(true);
  }, []);

  const togglePalette = useCallback(() => {
    setPaletteTriggerSource("keyboard");
    setPaletteMounted(true);
    setPaletteOpen((prev) => !prev);
  }, []);

  const openMobileCapture = useCallback(() => {
    setMobileCaptureMounted(true);
    setMobileCaptureOpen(true);
  }, []);

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    readSidebarCollapsedPref(),
  );
  const [lastVaultNav, setLastVaultNav] = useState<"spaces" | "tables">(
    initialRoute.lastVaultNav ?? "spaces",
  );

  const isApplePlatform = useMemo(
    () =>
      detectApplePlatform({
        macDesktop,
        desktopPlatform: desktopAppInfo?.platform,
        navigatorPlatform: typeof navigator === "undefined" ? null : navigator.platform,
        userAgent: typeof navigator === "undefined" ? null : navigator.userAgent,
      }),
    [desktopAppInfo?.platform, macDesktop],
  );

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      writeSidebarCollapsedPref(next);
      return next;
    });
  }, []);

  const shellCapabilities = useShellCapabilities();
  const shellCapabilitiesRef = useRef(shellCapabilities);
  useEffect(() => {
    shellCapabilitiesRef.current = shellCapabilities;
  }, [shellCapabilities]);
  const selectedSpaceSlugRef = useRef(selectedSpaceSlug);
  useEffect(() => {
    selectedSpaceSlugRef.current = selectedSpaceSlug;
  }, [selectedSpaceSlug]);
  const spacesRef = useRef(spaces);
  useEffect(() => {
    spacesRef.current = spaces;
  }, [spaces]);
  const bootstrapHydratedRef = useRef(false);
  const manifestFetchedRef = useRef(false);

  const {
    pendingDeepLinkHash,
    resolvedPendingSlice,
    applyRouteSlice,
    clearPendingDeepLink,
    syncHash,
    navigateTo,
    handleNavigateUri,
  } = useShellNavigation({
    initialRawHash,
    shellCapabilities,
    shellCapabilitiesRef,
    selectedSpaceSlugRef,
    spacesRef,
    setSelectedSpaceSlug,
    setCreateOpen,
    setActiveNav,
    setLastVaultNav,
    setVaultTargetFile,
    setRouteTargetId,
    setRouteSubTarget,
    setRouteQuery,
  });

  const effectiveNav: NavKey = resolveEffectiveNav(
    resolvedPendingSlice?.activeNav ?? activeNav,
    shellCapabilities.manifestLoaded,
    shellCapabilities.isNavEnabled,
    shellCapabilities.defaultNav,
  );

  // Keep external URL hash synchronized when ui-manifest disables or cannot resolve the requested route
  useEffect(() => {
    if (gate !== "ready" || !shellCapabilities.manifestLoaded || resolvedPendingSlice) return;
    const staleHash =
      Boolean(pendingDeepLinkHash) &&
      typeof window !== "undefined" &&
      window.location.hash === pendingDeepLinkHash;
    if (effectiveNav !== activeNav || staleHash) {
      if (staleHash) queueMicrotask(clearPendingDeepLink);
      syncHash({ nav: effectiveNav, spaceSlug: selectedSpaceSlug }, { replace: true });
    }
  }, [
    activeNav,
    clearPendingDeepLink,
    effectiveNav,
    gate,
    pendingDeepLinkHash,
    resolvedPendingSlice,
    selectedSpaceSlug,
    shellCapabilities.manifestLoaded,
    syncHash,
  ]);

  // Listen to browser back / forward hashchange
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onHashChange = () => {
      clearPendingDeepLink();
      setCreateOpen(false);
      applyRouteSlice(computeRouteStateFromHash(parseHashRoute(window.location.hash)));
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [applyRouteSlice, clearPendingDeepLink]);

  const cycleColorMode = useCallback(() => {
    setColorMode(cycleColorModePreference(colorMode));
  }, [colorMode, setColorMode]);

  const canReadSystemInfo = canUserReadSystemInfo(authDisabled, auth);
  const hasSecurityUpdateAlert = canReadSystemInfo && hasImmediateSecurityAlert(updateStatus);
  const showL0UpdateDot = canReadSystemInfo && shouldShowL0UpdateDot(updateStatus);
  const showL2SecurityBanner = canReadSystemInfo && shouldShowL2SecurityBanner(updateStatus);
  const appVersionDisplay = formatAppVersionDisplay(updateStatus, sysInfo);

  const badgeContext = useMemo<ShellNavBadgeContext>(
    () => ({ pendingApprovalsCount, showL0UpdateDot, hasSecurityUpdateAlert }),
    [hasSecurityUpdateAlert, pendingApprovalsCount, showL0UpdateDot],
  );

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const hasExplicitLocaleRef = useRef(hasExplicitLocale);
  useEffect(() => {
    hasExplicitLocaleRef.current = hasExplicitLocale;
  }, [hasExplicitLocale]);

  const localeRef = useRef(locale);
  useEffect(() => {
    localeRef.current = locale;
  }, [locale]);

  const prevPendingApprovalsRef = useRef<number | null>(null);
  useEffect(() => {
    if (gate !== "ready") prevPendingApprovalsRef.current = null;
  }, [gate]);

  const handleAuthRevoked = useCallback(() => {
    if (authDisabled) return;
    clearEtagCache();
    toneToast.dismiss();
    if (explicitSignOutInFlight) return;
    setAuth(null);
    setRevokedNotice(true);
    setGate("login");
  }, [authDisabled]);

  useEffect(() => subscribeAuthRevoked(() => handleAuthRevoked()), [handleAuthRevoked]);

  const applyPendingApprovalsCount = useCallback((nextCount: number) => {
    const normalized = normalizePendingApprovalsCount(nextCount);
    const prevCount = prevPendingApprovalsRef.current;
    prevPendingApprovalsRef.current = normalized;
    setPendingApprovalsCount(normalized);

    const payload = buildApprovalNativeNotification(prevCount, normalized, localeRef.current);
    if (payload) {
      const notifyNative = getDesktopBridge()?.notifyNative;
      if (typeof notifyNative === "function") {
        void notifyNative(payload).catch(() => {});
      }
    }
  }, []);

  const refreshPendingApprovals = useCallback(() => {
    shellApi
      .getPendingApprovalsCount()
      .then((nextCount) => applyPendingApprovalsCount(nextCount))
      .catch(() => {});
  }, [applyPendingApprovalsCount]);

  const mustChangePassword = !authDisabled && Boolean(auth?.user.must_change_password);

  const handleDeferSecurityBanner = useCallback(async () => {
    if (!updateStatus) return;
    const targetVer =
      (updateStatus.latest_version || updateStatus.current_version || "").trim() || "current";
    setDeferringSecurityBanner(true);
    try {
      await shellApi.snoozeSystemUpdate(targetVer, 1);
      setUpdateStatus((prev) => computePostSnoozeUpdateStatus(prev, Date.now(), true));
      toneToast.info(tRef.current("update.banner.deferredToast"));
    } catch {
      setUpdateStatus((prev) => computePostSnoozeUpdateStatus(prev, Date.now(), false));
    } finally {
      setDeferringSecurityBanner(false);
    }
  }, [updateStatus]);

  const { refreshWorkspace } = useShellBootstrap({
    gate,
    bootstrapTick,
    authDisabled,
    canReadSystemInfo,
    mustChangePassword,
    selectedSpaceSlug,
    updateStatus,
    apiError,
    tRef,
    hasExplicitLocaleRef,
    bootstrapHydratedRef,
    manifestFetchedRef,
    setLocale,
    updateBrand,
    setGate,
    setAuth,
    setAuthDisabled,
    setBootstrapError,
    setSetupDefaults,
    setSysInfo,
    setSpaces,
    setSelectedSpaceSlug,
    setWorkspaceLoaded,
    setRetryingWorkspace,
    setApiError,
    setUpdateStatus,
    applyPendingApprovalsCount,
    refreshPendingApprovals,
    handleAuthRevoked,
  });

  useShellKeyboardAndDesktop({
    gate,
    inDesktop,
    mustChangePassword,
    autoBindAttemptedRef,
    togglePalette,
    setShortcutsMounted,
    setShortcutsOpen,
    handleNavigateUri,
  });

  // Single global multiplexed SSE channel across all tabs via sse-leader
  useEffect(() => {
    if (
      gate !== "ready" ||
      authDisabled ||
      !auth ||
      mustChangePassword ||
      typeof EventSource === "undefined"
    ) {
      return;
    }

    const stopStream = openLeaderEventStream({
      channelKey: "shell-auth-events",
      url: "/api/v1/auth/events",
      events: [
        "session_revoked",
        "approval_created",
        "approval_pending",
        "approval_decided",
        "meeting_transcribed",
        "meeting_ready",
        "agent_run_completed",
        "ui_manifest_changed",
      ],
      onAuthRevoked: () => handleAuthRevoked(),
      onEvent: (eventType, rawData) => {
        if (eventType === "session_revoked") {
          broadcastAuthRevoked();
          handleAuthRevoked();
          return;
        }
        if (
          eventType === "approval_created" ||
          eventType === "approval_pending" ||
          eventType === "approval_decided"
        ) {
          const directCount = parseApprovalSseCount(rawData);
          if (directCount !== null) {
            applyPendingApprovalsCount(directCount);
            return;
          }
          if (eventType === "approval_created" || eventType === "approval_pending") {
            applyPendingApprovalsCount((prevPendingApprovalsRef.current ?? 0) + 1);
          } else {
            refreshPendingApprovals();
          }
          return;
        }
        if (eventType === "ui_manifest_changed") {
          void shellApi
            .getUIManifest({ etag: true })
            .then((nextManifest) => {
              if (nextManifest) shellPluginRegistry.applyUIManifest(nextManifest);
            })
            .catch(() => {});
          return;
        }
        const notifyNative = getDesktopBridge()?.notifyNative;
        if (typeof notifyNative !== "function") return;
        if (eventType === "meeting_transcribed" || eventType === "meeting_ready") {
          void notifyNative(buildMeetingReadySseNotification(rawData, localeRef.current)).catch(
            () => {},
          );
          return;
        }
        if (eventType === "agent_run_completed") {
          void notifyNative(buildAgentCompletedSseNotification(rawData, localeRef.current)).catch(
            () => {},
          );
        }
      },
    });

    return () => stopStream();
  }, [
    applyPendingApprovalsCount,
    auth,
    authDisabled,
    gate,
    handleAuthRevoked,
    mustChangePassword,
    refreshPendingApprovals,
  ]);

  const handleSignOut = useCallback(async () => {
    explicitSignOutInFlight = true;
    clearEtagCache();
    toneToast.dismiss();
    try {
      await shellApi.logout();
    } catch {
      // Proceed with local sign-out even if server already expired cookie.
    }
    setAuth(null);
    setDemoMode(false);
    setRevokedNotice(false);
    setGate("login");
    broadcastAuthRevoked();
    window.setTimeout(() => {
      explicitSignOutInFlight = false;
    }, 500);
  }, []);

  const handleSettingsSignOut = useCallback(() => {
    void handleSignOut();
  }, [handleSignOut]);

  const handleProvidersChanged = useCallback((count: number) => {
    if (count > 0) setDemoMode(false);
  }, []);

  const handleOrgUpdated = useCallback((updatedOrg: AuthOrg) => {
    setAuth((prev) => (prev ? { ...prev, org: updatedOrg } : prev));
  }, []);

  const handleUserUpdated = useCallback((updatedUser: AuthUser) => {
    setAuth((prev) => (prev ? { ...prev, user: updatedUser } : prev));
  }, []);

  const handleWorkspaceChanged = useCallback(() => {
    void refreshWorkspace();
  }, [refreshWorkspace]);

  const openCreateDialog = useCallback(() => {
    setCreateOpen(true);
    setMobileNavOpen(false);
  }, []);

  const handleSpaceCreated = useCallback(
    async (created: SpaceSummary) => {
      await refreshWorkspace();
      navigateTo("spaces", { spaceSlug: created.slug });
    },
    [navigateTo, refreshWorkspace],
  );

  const handleNewChat = useCallback(() => {
    setNewChatCounter((n) => n + 1);
    const caps = shellCapabilitiesRef.current;
    navigateTo(caps.isNavEnabled("hub") ? "hub" : caps.defaultNav, { target: null });
  }, [navigateTo]);

  const currentSpace = spaces.find((s) => s.slug === selectedSpaceSlug) ?? spaces[0];

  const authSlice = useMemo<ShellAuthSliceInput>(
    () => ({
      auth,
      authDisabled,
      canReadSystemInfo,
      sysInfo,
      updateStatus,
      demoMode,
      setUpdateStatus,
      onAuthRevoked: handleAuthRevoked,
      onSettingsSignOut: handleSettingsSignOut,
      onProvidersChanged: handleProvidersChanged,
      onOrgUpdated: handleOrgUpdated,
      onUserUpdated: handleUserUpdated,
    }),
    [
      auth,
      authDisabled,
      canReadSystemInfo,
      demoMode,
      handleAuthRevoked,
      handleOrgUpdated,
      handleProvidersChanged,
      handleSettingsSignOut,
      handleUserUpdated,
      sysInfo,
      updateStatus,
    ],
  );

  const spaceSlice = useMemo<ShellSpaceSliceInput>(
    () => ({
      spaces,
      currentSpace,
      selectedSpaceSlug,
      workspaceLoaded,
      apiError,
      setSelectedSpaceSlug,
      onOpenCreateSpace: openCreateDialog,
      onRefreshWorkspace: refreshWorkspace,
      onWorkspaceChanged: handleWorkspaceChanged,
      onRefreshPendingApprovals: refreshPendingApprovals,
    }),
    [
      apiError,
      currentSpace,
      handleWorkspaceChanged,
      openCreateDialog,
      refreshPendingApprovals,
      refreshWorkspace,
      selectedSpaceSlug,
      spaces,
      workspaceLoaded,
    ],
  );

  const navigationSlice = useMemo<ShellNavigationSliceInput>(
    () => ({
      activeNav: effectiveNav,
      vaultTargetFile: resolvedPendingSlice
        ? resolvedPendingSlice.vaultTargetFile
        : vaultTargetFile,
      routeTargetId: resolvedPendingSlice ? resolvedPendingSlice.routeTargetId : routeTargetId,
      routeSubTarget: resolvedPendingSlice ? resolvedPendingSlice.routeSubTarget : routeSubTarget,
      routeQuery: resolvedPendingSlice ? resolvedPendingSlice.routeQuery : routeQuery,
      newChatCounter,
      paletteOpen,
      shortcutsOpen,
      mobileNavOpen,
      mobileCaptureOpen,
      createSpaceOpen: createOpen,
      setVaultTargetFile,
      setRouteTargetId,
      setRouteSubTarget,
      setRouteQuery,
      navigateTo,
      syncHash,
      onNavigateUri: handleNavigateUri,
      onOpenPalette: openPalette,
      onOpenShortcuts: openShortcuts,
      onSetMobileNavOpen: setMobileNavOpen,
      onOpenMobileCapture: openMobileCapture,
    }),
    [
      createOpen,
      effectiveNav,
      handleNavigateUri,
      mobileCaptureOpen,
      mobileNavOpen,
      navigateTo,
      newChatCounter,
      openMobileCapture,
      openPalette,
      openShortcuts,
      paletteOpen,
      resolvedPendingSlice,
      routeQuery,
      routeSubTarget,
      routeTargetId,
      shortcutsOpen,
      syncHash,
      vaultTargetFile,
    ],
  );

  const handleDismissApiError = useCallback(() => setApiError(null), []);
  const handleDeferSecurityBannerAction = useCallback(
    () => void handleDeferSecurityBanner(),
    [handleDeferSecurityBanner],
  );
  const handleLoginSuccess = useCallback((me: AuthMeResponse) => {
    explicitSignOutInFlight = false;
    setAuth(me);
    setRevokedNotice(false);
    setGate("ready");
  }, []);

  const gateScreen = renderAppGateScreen({
    gate,
    bootstrapError,
    inDesktop,
    toneLocale,
    t,
    setupDefaults,
    revokedNotice,
    auth,
    authDisabled,
    hasExplicitLocale,
    setLocale,
    openDesktopServerLauncher,
    onRetryBootstrap: () => {
      setBootstrapError(null);
      setBootstrapTick((n) => n + 1);
    },
    onSetupAlreadyInitialized: () => setGate("login"),
    onSetupCompleted: ({ demoMode: isDemo, auth: nextAuth, fallbackToLogin }) => {
      setDemoMode(isDemo);
      if (fallbackToLogin || !nextAuth) {
        setGate("login");
        return;
      }
      setAuth(nextAuth);
      setGate("ready");
    },
    onDismissRevokedNotice: () => setRevokedNotice(false),
    onLoginSuccess: handleLoginSuccess,
    onPasswordChanged: (nextAuth) => setAuth(nextAuth),
    onSignOut: () => void handleSignOut(),
  });
  if (gateScreen) return gateScreen;

  return (
    <ShellContextProvider auth={authSlice} space={spaceSlice} navigation={navigationSlice}>
      <Suspense fallback={<AppLoadingSpinner label={t("common.loading")} />}>
        <ShellWorkspace
          retryingWorkspace={retryingWorkspace}
          appVersionDisplay={appVersionDisplay}
          showL2SecurityBanner={showL2SecurityBanner}
          deferringSecurityBanner={deferringSecurityBanner}
          badgeContext={badgeContext}
          inDesktop={inDesktop}
          hasTopChrome={hasTopChrome}
          macDesktop={macDesktop}
          isApplePlatform={isApplePlatform}
          desktopAppInfo={desktopAppInfo}
          desktopServer={desktopServer}
          sidebarCollapsed={sidebarCollapsed}
          lastVaultNav={lastVaultNav}
          mobileCaptureMounted={mobileCaptureMounted}
          paletteMounted={paletteMounted}
          paletteTriggerSource={paletteTriggerSource}
          shortcutsMounted={shortcutsMounted}
          colorMode={colorMode}
          onSetColorMode={setColorMode}
          onCycleColorMode={cycleColorMode}
          onSetMobileCaptureOpen={setMobileCaptureOpen}
          onSetPaletteOpen={setPaletteOpen}
          onSetShortcutsOpen={setShortcutsOpen}
          onSetCreateOpen={setCreateOpen}
          onSpaceCreated={handleSpaceCreated}
          onToggleSidebarCollapsed={toggleSidebarCollapsed}
          onDismissApiError={handleDismissApiError}
          onDeferSecurityBanner={handleDeferSecurityBannerAction}
          onOpenDesktopServerLauncher={openDesktopServerLauncher}
          onOpenDesktopPreferences={openDesktopPreferences}
          onSignOut={handleSignOut}
          onNewChat={handleNewChat}
        />
      </Suspense>
    </ShellContextProvider>
  );
}
