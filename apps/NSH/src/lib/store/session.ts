/**
 * App session lifecycle: persisted preference restore, bootstrap hydration, server switching,
 * remote disconnect, and graceful shutdown.
 */
import { batch, setColorScheme, Storage } from "nsh";
import { apiClient, configureApiClient } from "../api";
import {
  applyPersistedLocale,
  hydrateLocalePacksFromDisk,
  PREF_LOCALE,
  t,
} from "../i18n";
import { nativeBridge } from "../native";
import { loadUserProfileOverrides } from "../profile";
import { sanitizeAccentColor, sanitizeThemePack } from "../themeEngine";
import { applyRuntimeTheme, sanitizeTypographyPrefs } from "../typography";
import type { DesktopPrefs, WorkbenchRoute } from "../types";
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
} from "./authServer";
import {
  startConnectionPulseMonitor,
  stopConnectionPulseMonitor,
} from "./connection";
import { flushPendingDeepLink } from "./deepLinks";
import {
  dispatchEdgeEvent,
  reconnectSystemEventsNow,
  registerOidcAuthHydrateHandler,
  restartSystemEventStream,
  stopSystemEventStream,
} from "./edgeBus";
import { syncExtensionSlotContributions } from "./extensionSlots";
import {
  cleanupNavigationTimers,
  persistedWindowBounds,
  resetNavigationHistory,
  resolveCanonicalRoute,
  sidebarMode,
  triggerDataRefresh,
  VALID_ROUTES,
} from "./navigation";
import { syncPendingApprovals } from "./notification";
import {
  accentColor,
  activeThemePreset,
  appearanceMode,
  restoreInstalledThemePacks,
  typographyPrefs,
} from "./theme";
import { cleanupToastTimer, pushToast } from "./toast";
import {
  PREF_ACCENT_COLOR,
  PREF_APPEARANCE,
  PREF_INSTALLED_THEMES,
  PREF_NAV_ORDER,
  PREF_ROUTE,
  PREF_SIDEBAR,
  PREF_SIDEBAR_MODE,
  PREF_SPACE,
  PREF_THEME_PRESET,
  PREF_TYPOGRAPHY,
  PREF_WINDOW_BOUNDS,
  type WindowBoundsRect,
} from "./types";
import { restorePrimaryNavOrder } from "./navOrder";

export async function restorePersistedPreferences(): Promise<DesktopPrefs> {
  try {
    const [
      prefs,
      savedAppearance,
      savedThemePreset,
      savedInstalledThemesRaw,
      savedAccentColor,
      savedTypographyRaw,
      savedSidebarMode,
      savedSidebar,
      savedRoute,
      savedLocale,
      savedBoundsRaw,
      savedSpace,
      savedNavOrderRaw,
    ] = await Promise.all([
      nativeBridge.appStateGet().catch((): DesktopPrefs => ({})),
      Storage.getItem(PREF_APPEARANCE).catch(() => null),
      Storage.getItem(PREF_THEME_PRESET).catch(() => null),
      Storage.getItem(PREF_INSTALLED_THEMES).catch(() => null),
      Storage.getItem(PREF_ACCENT_COLOR).catch(() => null),
      Storage.getItem(PREF_TYPOGRAPHY).catch(() => null),
      Storage.getItem(PREF_SIDEBAR_MODE).catch(() => null),
      Storage.getItem(PREF_SIDEBAR).catch(() => null),
      Storage.getItem(PREF_ROUTE).catch(() => null),
      Storage.getItem(PREF_LOCALE).catch(() => null),
      Storage.getItem(PREF_WINDOW_BOUNDS).catch(() => null),
      Storage.getItem(PREF_SPACE).catch(() => null),
      Storage.getItem(PREF_NAV_ORDER).catch(() => null),
      hydrateLocalePacksFromDisk().catch(() => undefined),
      loadUserProfileOverrides().catch(() => undefined),
    ]);
    const mode = prefs.appearanceMode ?? savedAppearance;
    if (mode === "light" || mode === "dark" || mode === "system") {
      appearanceMode.set(mode);
      setColorScheme(mode);
    }
    const rawThemePack = prefs.extra?.themePreset ?? prefs.themePreset ?? savedThemePreset;
    const restoredThemePack =
      rawThemePack === "tone-paper-light" ||
      rawThemePack === "tone-obsidian-dark" ||
      rawThemePack === "tone-slate-pro"
        ? sanitizeThemePack(rawThemePack)
        : appearanceMode() === "dark"
          ? "tone-obsidian-dark"
          : "tone-paper-light";
    activeThemePreset.set(restoredThemePack);
    restoreInstalledThemePacks(savedInstalledThemesRaw, restoredThemePack);

    const rawAccent = prefs.extra?.accentColor ?? prefs.accentColor ?? savedAccentColor;
    const restoredAccent = sanitizeAccentColor(rawAccent);
    accentColor.set(restoredAccent);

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
      applyRuntimeTheme(restoredTypography, restoredThemePack, restoredAccent);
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
    restorePrimaryNavOrder(savedNavOrderRaw);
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

  const stopPulse = startConnectionPulseMonitor(() => {
    reconnectSystemEventsNow();
  });

  void (async () => {
    const prefs = await restorePersistedPreferences();
    await hydrateServersAndBootstrap(prefs.activeServerId ?? undefined);
  })();

  return () => {
    stopPulse();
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
  stopConnectionPulseMonitor();
  stopSystemEventStream();
  await Promise.race([
    (async () => {
      await nativeBridge.localServerStop().catch(() => undefined);
      await nativeBridge.shutdown().catch(() => undefined);
    })(),
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);
}
