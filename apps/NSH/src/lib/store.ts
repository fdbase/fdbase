/**
 * Centralized reactive app state for FDBase NSH Desktop.
 * - Auto-boots bundled local `fdbase local` + PG17 on launch and binds its dynamic loopback URL.
 * - Persists non-secret UI preferences (`route`, `space`, `appearance`, `sidebar`) via NSH `Storage`.
 * - Subscribes to both zero-IPC `fdbase-native` EdgeEvents and `/api/v1/events/stream` SSE.
 */
import { batch, setColorScheme, Storage } from "nsh";
import { apiClient, configureApiClient } from "./api";
import { applyPersistedLocale, PREF_LOCALE, t } from "./i18n";
import { nativeBridge } from "./native";
import { loadUserProfileOverrides } from "./profile";
import { resolveResourceDeepLink } from "./resourceDeepLink";
import { applyTypographyTheme, sanitizeTypographyPrefs } from "./typography";
import type { DesktopPrefs, SpaceItem, WorkbenchRoute } from "./types";
import {
  activeServer,
  activeServerId,
  activeSpaceId,
  authToken,
  bootError,
  bootState,
  currentUser,
  localServerStatus,
  markServerTokenCleared,
  servers,
  spaces,
  updateLocalServerOrigin,
} from "./store/authServer";
import {
  dispatchEdgeEvent,
  registerOidcAuthHydrateHandler,
  restartSystemEventStream,
  stopSystemEventStream,
} from "./store/edgeBus";
import { syncExtensionSlotContributions } from "./store/extensionSlots";
import {
  bumpNavigationGeneration,
  cleanupNavigationTimers,
  navigate,
  navigationGeneration,
  pendingDeepLink,
  pendingPairLink,
  persistedWindowBounds,
  resetNavigationHistory,
  resolveCanonicalRoute,
  setPendingHighlightTarget,
  sidebarMode,
  triggerDataRefresh,
  VALID_ROUTES,
} from "./store/navigation";
import { syncPendingApprovals } from "./store/notification";
import { activeThemePreset, appearanceMode, typographyPrefs } from "./store/theme";
import { cleanupToastTimer, pushToast } from "./store/toast";
import {
  DEEP_LINK_QUEUE_TTL_MS,
  PREF_APPEARANCE,
  PREF_ROUTE,
  PREF_SIDEBAR,
  PREF_SIDEBAR_MODE,
  PREF_SPACE,
  PREF_THEME_PRESET,
  PREF_TYPOGRAPHY,
  PREF_WINDOW_BOUNDS,
  type WindowBoundsRect,
} from "./store/types";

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
  clearPendingHighlightTarget,
  clearQuickCaptureDraft,
  commandPaletteOpen,
  computeNodeState,
  cycleSidebarMode,
  dataRefreshTick,
  effectiveSidebarCollapsed,
  effectiveSidebarMode,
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
  quickCaptureDraft,
  quickCaptureOpen,
  quitConfirmOpen,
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

/* ── Space Switching & Creation ───────────────────────────────────────── */

export function selectSpace(spaceId: string): void {
  bumpNavigationGeneration();
  activeSpaceId.set(spaceId);
  void Storage.setItem(PREF_SPACE, spaceId).catch(() => undefined);
  void nativeBridge.appStatePatch({ activeSpaceId: spaceId }).catch(() => undefined);
  restartSystemEventStream(spaceId);
  void syncPendingApprovals(spaceId);
  void syncExtensionSlotContributions(spaceId);
  triggerDataRefresh();
}

export async function createSpace(name: string): Promise<SpaceItem | null> {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const created = await apiClient.createSpace({ name: trimmed });
  spaces.update((list) => (list.some((s) => s.id === created.id) ? list : [...list, created]));
  selectSpace(created.id);
  return created;
}

function applyResourceDeepLink(
  verdict: ReturnType<typeof nativeBridge.validateDeepLink>,
): void {
  const target = resolveResourceDeepLink(verdict);
  if (target.spaceRef) {
    const matchedSpace = spaces().find(
      (sp) => sp.slug === target.spaceRef || sp.id === target.spaceRef,
    );
    if (matchedSpace && matchedSpace.id !== activeSpaceId()) {
      selectSpace(matchedSpace.id);
    }
  }
  navigate(target.route, target.params);
  if (target.highlight) {
    setPendingHighlightTarget(target.highlight);
  }
}

/**
 * Flushes a cold-start queued resource deep link once `bootState() === "ready"`.
 * Drops stale entries if TTL (`15s`) elapsed or if the user manually navigated (`navigationGeneration` changed).
 */
export function flushPendingDeepLink(nowMs: number = Date.now()): boolean {
  const entry = pendingDeepLink();
  if (!entry) return false;
  if (bootState() !== "ready") return false;
  pendingDeepLink.set(null);

  if (nowMs - entry.queuedAt > DEEP_LINK_QUEUE_TTL_MS) {
    return false;
  }
  if (entry.generation !== navigationGeneration()) {
    return false;
  }

  try {
    const verdict = nativeBridge.validateDeepLink(entry.rawUri);
    if (!verdict.valid) return false;
    applyResourceDeepLink(verdict);
    return true;
  } catch {
    return false;
  }
}

/** Handles validated `fdb://` deep links (called by `main.tsx` and clickable `fdb://` links). */
export function openDeepLink(rawUri: string): void {
  let verdict;
  try {
    verdict = nativeBridge.validateDeepLink(rawUri);
  } catch (err) {
    pushToast({
      title: t("deeplink.blocked"),
      description: err instanceof Error ? err.message : String(err),
      severity: "warning",
    });
    return;
  }
  if (!verdict.valid) {
    pushToast({ title: t("deeplink.blocked"), description: verdict.error, severity: "warning" });
    return;
  }

  if (verdict.kind === "auth-callback") {
    const parsedCb =
      verdict.parsed?.kind === "auth-callback" ? verdict.parsed.authCallback : null;
    let origin = parsedCb?.origin ?? verdict.route ?? "";
    let code = parsedCb?.code ?? "";
    if (!origin || !code) {
      const qIdx = rawUri.indexOf("?");
      if (qIdx >= 0) {
        const qs = new URLSearchParams(rawUri.slice(qIdx + 1));
        origin = origin || qs.get("origin") || "";
        code = code || qs.get("code") || "";
      }
    }
    if (!origin || !code) {
      pushToast({ title: t("deeplink.blocked"), severity: "warning" });
      return;
    }
    void nativeBridge
      .oidcCompleteCallback(origin, code)
      .then((res) => {
        if (!res.ok) {
          pushToast({
            title: t("onboarding.oidcFailed"),
            description: res.rawDetail ?? res.errorCode ?? undefined,
            severity: "danger",
          });
        }
      })
      .catch((err) => {
        pushToast({
          title: t("onboarding.oidcFailed"),
          description: err instanceof Error ? err.message : String(err),
          severity: "danger",
        });
      });
    return;
  }

  if (verdict.kind === "pair") {
    const parsedPair = verdict.parsed?.kind === "pair" ? verdict.parsed.pair : null;
    let origin = parsedPair?.origin ?? verdict.route ?? "";
    let code = parsedPair?.code ?? null;
    let fingerprint = parsedPair?.fingerprint ?? null;
    if (!parsedPair) {
      const qIdx = rawUri.indexOf("?");
      if (qIdx >= 0) {
        const qs = new URLSearchParams(rawUri.slice(qIdx + 1));
        origin = origin || qs.get("origin") || "";
        code = code ?? qs.get("code");
        fingerprint = fingerprint ?? qs.get("fp");
      }
    }
    if (origin) {
      pendingPairLink.set({ origin, code, fingerprint });
    }
    if (bootState() === "ready") {
      navigate("settings", { settingsSection: "servers" });
    } else {
      bootState.set("onboarding");
    }
    return;
  }

  // Cold-start safety: queue resource deep links until workspace is ready and validate generation token
  if (bootState() !== "ready") {
    pendingDeepLink.set({
      rawUri,
      generation: navigationGeneration(),
      queuedAt: Date.now(),
    });
    return;
  }

  applyResourceDeepLink(verdict);
}

async function restorePersistedPreferences(): Promise<DesktopPrefs> {
  try {
    const [
      prefs,
      savedAppearance,
      savedThemePreset,
      savedTypographyRaw,
      savedSidebarMode,
      savedSidebar,
      savedRoute,
      savedLocale,
      savedBoundsRaw,
      savedSpace,
    ] = await Promise.all([
      nativeBridge.appStateGet().catch((): DesktopPrefs => ({})),
      Storage.getItem(PREF_APPEARANCE).catch(() => null),
      Storage.getItem(PREF_THEME_PRESET).catch(() => null),
      Storage.getItem(PREF_TYPOGRAPHY).catch(() => null),
      Storage.getItem(PREF_SIDEBAR_MODE).catch(() => null),
      Storage.getItem(PREF_SIDEBAR).catch(() => null),
      Storage.getItem(PREF_ROUTE).catch(() => null),
      Storage.getItem(PREF_LOCALE).catch(() => null),
      Storage.getItem(PREF_WINDOW_BOUNDS).catch(() => null),
      Storage.getItem(PREF_SPACE).catch(() => null),
      loadUserProfileOverrides().catch(() => undefined),
    ]);
    const mode = prefs.appearanceMode ?? savedAppearance;
    if (mode === "light" || mode === "dark" || mode === "system") {
      appearanceMode.set(mode);
      setColorScheme(mode);
    }
    if (
      savedThemePreset === "tone-paper-light" ||
      savedThemePreset === "tone-obsidian-dark" ||
      savedThemePreset === "tone-slate-pro"
    ) {
      activeThemePreset.set(savedThemePreset);
    } else {
      activeThemePreset.set(
        appearanceMode() === "dark" ? "tone-obsidian-dark" : "tone-paper-light",
      );
    }
    let rawTypography: unknown = prefs.extra?.typography ?? prefs.typography ?? null;
    if (!rawTypography && savedTypographyRaw) {
      try {
        rawTypography = JSON.parse(savedTypographyRaw);
      } catch {
        rawTypography = null;
      }
    }
    const restoredTypography = sanitizeTypographyPrefs(rawTypography);
    typographyPrefs.set(restoredTypography);
    try {
      applyTypographyTheme(restoredTypography);
    } catch {
      // ignore in headless environments without theme host
    }
    applyPersistedLocale(prefs.locale ?? savedLocale);
    if (
      savedSidebarMode === "expanded" ||
      savedSidebarMode === "rail" ||
      savedSidebarMode === "hidden"
    ) {
      sidebarMode.set(savedSidebarMode);
    } else if (prefs.sidebarCollapsed === true || savedSidebar === "1") {
      sidebarMode.set("hidden");
    }
    const restoredSpace = savedSpace ?? prefs.activeSpaceId ?? null;
    if (restoredSpace) {
      activeSpaceId.set(restoredSpace);
    }
    if (savedBoundsRaw) {
      try {
        const parsed = JSON.parse(savedBoundsRaw) as Partial<WindowBoundsRect>;
        if (
          typeof parsed.width === "number" &&
          typeof parsed.height === "number" &&
          parsed.width >= 760 &&
          parsed.height >= 520
        ) {
          persistedWindowBounds.set({
            x: typeof parsed.x === "number" ? parsed.x : 0,
            y: typeof parsed.y === "number" ? parsed.y : 0,
            width: parsed.width,
            height: parsed.height,
          });
        }
      } catch {
        // ignore invalid saved bounds
      }
    }
    const route = prefs.activeRoute ?? savedRoute;
    if (route && VALID_ROUTES.has(route as WorkbenchRoute)) {
      const canonical = resolveCanonicalRoute(route as WorkbenchRoute, {});
      resetNavigationHistory(canonical);
    }
    return prefs;
  } catch {
    return {};
  }
}

export async function hydrateBootstrapData(): Promise<void> {
  if (!authToken()) return;
  try {
    const [boot, savedSpaceId] = await Promise.all([
      apiClient.getBootstrap(),
      Storage.getItem(PREF_SPACE).catch(() => null),
    ]);
    batch(() => {
      currentUser.set(boot.user);
      if (boot.spaces.length > 0) {
        spaces.set(boot.spaces);
        const preferredCandidate = savedSpaceId ?? activeSpaceId();
        const preferred =
          preferredCandidate && boot.spaces.some((sp) => sp.id === preferredCandidate)
            ? preferredCandidate
            : boot.default_space_id ?? boot.spaces[0].id;
        activeSpaceId.set(preferred);
      }
      bootState.set("ready");
      bootError.set(null);
    });
    restartSystemEventStream(activeSpaceId());
    void syncPendingApprovals(activeSpaceId());
    void syncExtensionSlotContributions(activeSpaceId());
    triggerDataRefresh();
    flushPendingDeepLink();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    bootError.set(msg);
    if (activeServer()?.isLocal) {
      bootState.set("local_failed");
    } else {
      bootState.set("onboarding");
    }
  }
}

registerOidcAuthHydrateHandler(hydrateBootstrapData);

/**
 * Configures API client, restores persisted preferences, starts `fdbase-native` event pump,
 * and auto-boots the embedded local `fdbase local` + PG17 runtime when available.
 */
export function initAppSession(): () => void {
  configureApiClient({
    getOrigin: () => {
      const srv = activeServer();
      if (srv?.isLocal && localServerStatus().url) {
        return localServerStatus().url!;
      }
      return srv?.origin ?? "http://127.0.0.1:8787";
    },
    getToken: () => authToken(),
    onUnauthorized: () => {
      authToken.set(null);
      if (activeServer()?.isLocal) {
        void nativeBridge
          .localServerExchangeSession()
          .then((sess) => {
            if (sess.token) {
              authToken.set(sess.token);
              void hydrateBootstrapData();
            } else {
              bootState.set("local_failed");
            }
          })
          .catch((err) => {
            bootError.set(err instanceof Error ? err.message : String(err));
            bootState.set("local_failed");
          });
      } else {
        bootState.set("onboarding");
      }
    },
  });

  let stopEdge: () => void = () => {};
  try {
    stopEdge = nativeBridge.onEvent((ev) => {
      dispatchEdgeEvent(ev);
    });
  } catch (err) {
    bootError.set(err instanceof Error ? err.message : String(err));
  }

  void (async () => {
    const prefs = await restorePersistedPreferences();
    await hydrateServersAndBootstrap(prefs.activeServerId ?? undefined);
  })();

  return () => {
    stopEdge();
    stopSystemEventStream();
    cleanupToastTimer();
    cleanupNavigationTimers();
  };
}

export async function hydrateServersAndBootstrap(preferredServerId?: string): Promise<void> {
  bootState.set("booting");
  bootError.set(null);
  try {
    const [srvList, initialLocal] = await Promise.all([
      nativeBridge.serversList(),
      nativeBridge.localServerStatus(),
    ]);

    let localStatus = initialLocal;
    localServerStatus.set(localStatus);

    if (srvList.length > 0) {
      const hasLocal = srvList.some((s) => s.id === "local" || s.isLocal);
      servers.set(
        hasLocal
          ? srvList
          : [
              {
                id: "local",
                name: "",
                origin: localStatus.url ?? "http://127.0.0.1:8787",
                isLocal: true,
                hasToken: true,
                allowLocalCli: true,
                allowLocalLlm: true,
                allowComputeNode: true,
              },
              ...srvList,
            ],
      );
    }

    const desiredId = preferredServerId ?? activeServerId();
    const targetServer = servers().find((s) => s.id === desiredId) ?? servers()[0];

    if (targetServer && !targetServer.isLocal) {
      activeServerId.set(targetServer.id);
      const secret = await nativeBridge
        .vaultGetSecret(`server:${targetServer.id}:token`)
        .catch(() => null);
      if (secret) {
        authToken.set(secret);
        await hydrateBootstrapData();
      } else {
        authToken.set(null);
        bootState.set("onboarding");
      }
      return;
    }

    // Auto-boot embedded local PG17 + fdbase local via single idempotent localServerEnsureReady
    if (localStatus.phase !== "running" && localStatus.bundledAvailable) {
      localServerStatus.set({ ...localStatus, phase: "starting" });
      try {
        const ensured = await nativeBridge.localServerEnsureReady({ readyTimeoutMs: 25000 });
        localStatus = ensured;
        localServerStatus.set(ensured);
        if (ensured.token) {
          authToken.set(ensured.token);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        localServerStatus.set({ ...localStatus, phase: "error", error: msg });
        bootError.set(msg);
        bootState.set("local_failed");
        return;
      }
    }

    if (localStatus.phase === "error") {
      bootError.set(localStatus.error ?? t("onboarding.localFailedTitle"));
      bootState.set("local_failed");
      return;
    }

    const liveUrl = localStatus.url ?? localStatus.baseUrl;
    if (localStatus.phase === "running" && liveUrl) {
      updateLocalServerOrigin(liveUrl);
      if (!authToken()) {
        try {
          const session = await nativeBridge.localServerExchangeSession();
          if (session.token) {
            authToken.set(session.token);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          bootError.set(msg);
          bootState.set("local_failed");
          return;
        }
      }
    }

    if (authToken()) {
      await hydrateBootstrapData();
    } else if (localStatus.bundledAvailable) {
      bootError.set(localStatus.error ?? t("onboarding.localFailedTitle"));
      bootState.set("local_failed");
    } else {
      bootState.set("onboarding");
    }
  } catch (err) {
    bootError.set(err instanceof Error ? err.message : String(err));
    bootState.set("local_failed");
  }
}

export async function switchServer(serverId: string): Promise<void> {
  const target = servers().find((s) => s.id === serverId);
  if (!target) return;
  activeServerId.set(serverId);
  void nativeBridge.appStatePatch({ activeServerId: serverId }).catch(() => undefined);
  if (target.isLocal) {
    bootState.set("booting");
    bootError.set(null);
    try {
      const ensured = await nativeBridge.localServerEnsureReady({ readyTimeoutMs: 25000 });
      localServerStatus.set(ensured);
      const liveUrl = ensured.url ?? ensured.baseUrl;
      if (liveUrl) updateLocalServerOrigin(liveUrl);
      if (ensured.token) {
        authToken.set(ensured.token);
      } else {
        const session = await nativeBridge.localServerExchangeSession();
        if (session.token) authToken.set(session.token);
      }
      await hydrateBootstrapData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      bootError.set(msg);
      bootState.set("local_failed");
    }
    return;
  }

  const secret = await nativeBridge.vaultGetSecret(`server:${serverId}:token`);
  authToken.set(secret);
  if (secret) {
    await hydrateBootstrapData();
  } else {
    bootState.set("onboarding");
  }
}

export async function disconnectRemoteServer(): Promise<void> {
  const srv = activeServer();
  if (!srv || srv.isLocal) return;

  const maybeLogout = (apiClient as unknown as { logout?: () => Promise<unknown> }).logout;
  if (typeof maybeLogout === "function") {
    await maybeLogout().catch(() => undefined);
  }

  await nativeBridge.vaultDeleteSecret(`server:${srv.id}:token`).catch(() => undefined);

  stopSystemEventStream();

  markServerTokenCleared(srv.id);
  authToken.set(null);

  const localSrv = servers().find((s) => s.id === "local" || s.isLocal);
  if (localSrv) {
    await switchServer(localSrv.id);
  } else {
    bootState.set("onboarding");
  }

  pushToast({
    title: t("account.signedOutToast"),
    description: t("account.signedOutDesc"),
    severity: "neutral",
  });
}

/**
 * Closes open SSE streams, stops the bundled local server + PG17, and shuts down
 * all in-process `fdbase-native` subsystems cleanly before app exit.
 * Bounded to 3s so quitting the desktop window never hangs.
 */
export async function prepareAppShutdown(): Promise<void> {
  stopSystemEventStream();
  await Promise.race([
    (async () => {
      await nativeBridge.localServerStop().catch(() => undefined);
      await nativeBridge.shutdown().catch(() => undefined);
    })(),
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);
}
