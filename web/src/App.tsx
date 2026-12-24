import { RefreshCw } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tinykeys } from "tinykeys";

import { shellApi } from "@/api/shell";
import { FdbaseMark } from "@/components/FdbaseMark";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneToast } from "@/components/ui/toaster";
import { type AppLocale, normalizeAppLocale } from "@/lib/brand";
import { generateDesktopNodeSlug, getDesktopBridge } from "@/lib/desktop-bridge";
import { ApiError, clearEtagCache, isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import {
  type FdbNavigateHandler,
  type HashRoute,
  type NavKey,
  fdbUriToHashRoute,
  parseHashRoute,
  serializeHashRoute,
} from "@/lib/navigation";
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
import { type ColorModePreference, useToneColorMode } from "@/lib/theme";
import { isImeComposing } from "@/lib/tone-runtime";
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
  OrgMode,
  SpaceSummary,
  SystemInfo,
  SystemUpdateStatus,
} from "@/types";

const ShellWorkspace = lazy(() =>
  import("@/shell/ShellWorkspace").then((m) => ({ default: m.ShellWorkspace })),
);
const SetupView = lazy(() =>
  import("@/components/SetupView").then((m) => ({ default: m.SetupView })),
);
const LoginView = lazy(() =>
  import("@/components/LoginView").then((m) => ({ default: m.LoginView })),
);
const ForcePasswordChangeView = lazy(() =>
  import("@/components/ForcePasswordChangeView").then((m) => ({
    default: m.ForcePasswordChangeView,
  })),
);
const LazyToneStatusView = lazy(() =>
  import("@/components/ui/status-view").then((m) => ({ default: m.ToneStatusView })),
);

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable || Boolean(target.closest('[contenteditable="true"]'));
}

type AppGate = "loading" | "setup" | "login" | "ready";

function readInitialHash(): HashRoute {
  if (typeof window === "undefined") return { nav: "hub" };
  return parseHashRoute(window.location.hash);
}

let explicitSignOutInFlight = false;

export function App() {
  const { preference: colorMode, setPreference: setColorMode } = useToneColorMode();
  const { locale, toneLocale, setLocale, hasExplicitLocale, updateBrand, t } = useI18n();

  const initialRoute = useMemo(() => readInitialHash(), []);

  const [gate, setGate] = useState<AppGate>("loading");
  const [auth, setAuth] = useState<AuthMeResponse | null>(null);
  const [authDisabled, setAuthDisabled] = useState(false);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [bootstrapTick, setBootstrapTick] = useState(0);
  const [revokedNotice, setRevokedNotice] = useState(false);
  const [demoMode, setDemoMode] = useState(false);
  const [setupDefaults, setSetupDefaults] = useState<{
    locale?: AppLocale;
    currency?: string;
    mode?: OrgMode;
    setupTokenRequired?: boolean;
  }>({});

  const [activeNav, setActiveNav] = useState<NavKey>(initialRoute.nav);
  const [selectedSpaceSlug, setSelectedSpaceSlug] = useState(initialRoute.spaceSlug || "org-all");
  const [vaultTargetFile, setVaultTargetFile] = useState<string | null>(
    initialRoute.nav === "spaces" && initialRoute.target ? initialRoute.target : null,
  );
  const [routeTargetId, setRouteTargetId] = useState<string | null>(
    initialRoute.nav !== "spaces" && initialRoute.target ? initialRoute.target : null,
  );
  const [routeSubTarget, setRouteSubTarget] = useState<string | null>(
    initialRoute.subTarget ?? null,
  );
  const [routeQuery, setRouteQuery] = useState<Record<string, string> | null>(
    initialRoute.query ?? null,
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

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("fdbase.sidebarCollapsed") === "1";
    } catch {
      return false;
    }
  });
  const [lastVaultNav, setLastVaultNav] = useState<"spaces" | "tables">(
    initialRoute.nav === "tables" ? "tables" : "spaces",
  );

  const isApplePlatform = useMemo(() => {
    if (macDesktop) return true;
    if (desktopAppInfo?.platform) return desktopAppInfo.platform === "darwin";
    if (typeof navigator === "undefined") return false;
    return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  }, [desktopAppInfo?.platform, macDesktop]);

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("fdbase.sidebarCollapsed", next ? "1" : "0");
      } catch {
        // Ignore storage write errors.
      }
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

  // Sync route state -> URL hash
  const syncHash = useCallback((route: HashRoute, opts?: { replace?: boolean }) => {
    if (typeof window === "undefined") return;
    const nextHash = serializeHashRoute(route);
    if (window.location.hash !== nextHash) {
      if (opts?.replace) {
        window.history.replaceState(null, "", nextHash);
      } else {
        window.history.pushState(null, "", nextHash);
      }
    }
  }, []);

  const navigateTo = useCallback(
    (
      nav: NavKey,
      opts?: {
        spaceSlug?: string;
        target?: string | null;
        subTarget?: string | null;
        query?: Record<string, string> | null;
      },
    ) => {
      const caps = shellCapabilitiesRef.current;
      const resolvedNav: NavKey = caps.isNavEnabled(nav) ? nav : caps.defaultNav;
      const nextSpace = opts?.spaceSlug ?? selectedSpaceSlugRef.current;
      if (opts?.spaceSlug) setSelectedSpaceSlug(opts.spaceSlug);
      setCreateOpen(false);
      setActiveNav(resolvedNav);
      if (resolvedNav === "spaces" || resolvedNav === "tables") {
        setLastVaultNav(resolvedNav === "spaces" ? "spaces" : "tables");
      }
      if (resolvedNav === "spaces") {
        setVaultTargetFile(opts?.target ?? null);
        setRouteTargetId(null);
      } else {
        setVaultTargetFile(null);
        setRouteTargetId(opts?.target ?? null);
      }
      setRouteSubTarget(opts?.subTarget ?? null);
      setRouteQuery(opts?.query ?? null);
      syncHash({
        nav: resolvedNav,
        spaceSlug: nextSpace,
        target: opts?.target ?? undefined,
        subTarget: opts?.subTarget ?? undefined,
        query: opts?.query ?? undefined,
      });
    },
    [syncHash],
  );

  const effectiveNav: NavKey =
    shellCapabilities.manifestLoaded && !shellCapabilities.isNavEnabled(activeNav)
      ? shellCapabilities.defaultNav
      : activeNav;

  // Keep external URL hash synchronized when ui-manifest disables the requested route
  useEffect(() => {
    if (effectiveNav !== activeNav) {
      syncHash({ nav: effectiveNav, spaceSlug: selectedSpaceSlug }, { replace: true });
    }
  }, [activeNav, effectiveNav, selectedSpaceSlug, syncHash]);

  // Listen to browser back / forward hashchange
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onHashChange = () => {
      const parsed = parseHashRoute(window.location.hash);
      setCreateOpen(false);
      setActiveNav(parsed.nav);
      if (parsed.spaceSlug) setSelectedSpaceSlug(parsed.spaceSlug);
      if (parsed.nav === "spaces") {
        setVaultTargetFile(parsed.target ?? null);
        setRouteTargetId(null);
      } else {
        setVaultTargetFile(null);
        setRouteTargetId(parsed.target ?? null);
      }
      setRouteSubTarget(parsed.subTarget ?? null);
      setRouteQuery(parsed.query ?? null);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // Global ⌘K / Ctrl+K Command Palette & ? / ⌘/ Shortcut Sheet
  useEffect(() => {
    if (gate !== "ready") return;
    const unsubscribe = tinykeys(window, {
      "$mod+KeyK": (event) => {
        if (isImeComposing(event)) return;
        event.preventDefault();
        togglePalette();
      },
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key === "/") {
        event.preventDefault();
        setShortcutsMounted(true);
        setShortcutsOpen((prev) => !prev);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key !== "?") return;
      if (isEditableEventTarget(event.target)) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      setShortcutsMounted(true);
      setShortcutsOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      unsubscribe();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [gate, togglePalette]);

  // Universal fdb:// (and external https://) navigation handler driven by ShellPluginRegistry
  const handleNavigateUri: FdbNavigateHandler = useCallback(
    (uri: string) => {
      const trimmed = uri.trim();
      if (!trimmed) return;
      if (/^https?:\/\//i.test(trimmed)) {
        const bridge = getDesktopBridge();
        if (bridge && typeof bridge.openExternal === "function") {
          void bridge.openExternal(trimmed);
          return;
        }
        window.open(trimmed, "_blank", "noopener,noreferrer");
        return;
      }
      if (trimmed.startsWith("#/")) {
        const parsed = parseHashRoute(trimmed);
        navigateTo(parsed.nav, {
          spaceSlug: parsed.spaceSlug,
          target: parsed.target ?? null,
          subTarget: parsed.subTarget ?? null,
          query: parsed.query ?? null,
        });
        return;
      }
      const currentSlug = selectedSpaceSlugRef.current;
      const currentSpaces = spacesRef.current;
      const route = fdbUriToHashRoute(trimmed, currentSlug);
      if (!route) return;
      const resolvedSpace =
        route.spaceSlug && currentSpaces.some((s) => s.slug === route.spaceSlug)
          ? route.spaceSlug
          : route.spaceSlug || currentSlug;
      navigateTo(route.nav, {
        spaceSlug: resolvedSpace,
        target: route.target ?? null,
        subTarget: route.subTarget ?? null,
        query: route.query ?? null,
      });
    },
    [navigateTo],
  );

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.onDeepLink !== "function") return;
    return bridge.onDeepLink((link) => {
      const target = link?.raw || link?.uri || link?.routePath;
      if (target) handleNavigateUri(target);
    });
  }, [handleNavigateUri]);

  const cycleColorMode = useCallback(() => {
    const order: ColorModePreference[] = ["light", "dark", "system"];
    const idx = order.indexOf(colorMode);
    setColorMode(order[(idx + 1) % order.length]);
  }, [colorMode, setColorMode]);

  const canReadSystemInfo =
    authDisabled || auth?.user.role === "owner" || auth?.user.role === "admin";
  const hasSecurityUpdateAlert = canReadSystemInfo && hasImmediateSecurityAlert(updateStatus);
  const showL0UpdateDot = canReadSystemInfo && shouldShowL0UpdateDot(updateStatus);
  const showL2SecurityBanner = canReadSystemInfo && shouldShowL2SecurityBanner(updateStatus);
  const appVersionDisplay = (updateStatus?.current_version || sysInfo?.version || "")
    .trim()
    .replace(/^v/i, "");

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
    const normalized = Math.max(0, Math.trunc(nextCount));
    const prevCount = prevPendingApprovalsRef.current;
    prevPendingApprovalsRef.current = normalized;
    setPendingApprovalsCount(normalized);

    if (prevCount !== null && normalized > prevCount) {
      const notifyNative = getDesktopBridge()?.notifyNative;
      if (typeof notifyNative === "function") {
        const delta = normalized - prevCount;
        const isZh = localeRef.current.toLowerCase().startsWith("zh");
        void notifyNative({
          title: isZh ? "FDBase · 待我拍板" : "FDBase · Approval Required",
          body: isZh
            ? `新增 ${delta} 条待审批事项（当前共 ${normalized} 条），点击处理`
            : `${delta} new pending ${delta === 1 ? "approval" : "approvals"} (${normalized} total). Click to review.`,
          routePath: "/approvals",
          tag: "approvals-pending",
          category: "approval",
        }).catch(() => {});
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
      setUpdateStatus((prev) =>
        prev
          ? {
              ...prev,
              banner_visible: false,
              snoozed_until: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            }
          : prev,
      );
      toneToast.info(tRef.current("update.banner.deferredToast"));
    } catch {
      setUpdateStatus((prev) => (prev ? { ...prev, banner_visible: false } : prev));
    } finally {
      setDeferringSecurityBanner(false);
    }
  }, [updateStatus]);

  const refreshWorkspace = useCallback(async () => {
    setRetryingWorkspace(true);
    try {
      const [infoData, spacesData, manifestData] = await Promise.all([
        canReadSystemInfo ? shellApi.getSystemInfo().catch(() => null) : Promise.resolve(null),
        shellApi.listSpaces(),
        shellApi.getUIManifest().catch(() => null),
      ]);
      setSysInfo(infoData);
      if (manifestData) {
        manifestFetchedRef.current = true;
        shellPluginRegistry.applyUIManifest(manifestData);
      }
      const nextSpaces = spacesData.items ?? [];
      setSpaces(nextSpaces);
      if (nextSpaces.length > 0 && !nextSpaces.some((s) => s.slug === selectedSpaceSlug)) {
        setSelectedSpaceSlug(nextSpaces[0].slug);
      }
      setApiError(null);
      refreshPendingApprovals();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && !authDisabled) {
        handleAuthRevoked();
        return;
      }
      setApiError(formatHumanError(err, tRef.current, "nav.bootstrapFailedDesc").message);
    } finally {
      setWorkspaceLoaded(true);
      setRetryingWorkspace(false);
    }
  }, [
    authDisabled,
    canReadSystemInfo,
    handleAuthRevoked,
    refreshPendingApprovals,
    selectedSpaceSlug,
  ]);

  // 1-RTT aggregated shell bootstrap (`/api/v1/shell/bootstrap`) with parallel ShellWorkspace prefetch
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void import("@/shell/ShellWorkspace");

    async function bootstrap() {
      try {
        const aggregated = await shellApi
          .getShellBootstrap({ signal: controller.signal, etag: true })
          .catch((err: unknown) => {
            if (isAbortError(err)) throw err;
            return null;
          });
        if (!active) return;

        if (aggregated) {
          if (aggregated.brand) {
            updateBrand(aggregated.brand);
          } else if (aggregated.setup?.brand) {
            updateBrand(aggregated.setup.brand);
          }
          if (aggregated.capabilities) {
            shellPluginRegistry.applyCapabilities(aggregated.capabilities);
          }
          if (aggregated.ui_manifest) {
            manifestFetchedRef.current = true;
            shellPluginRegistry.applyUIManifest(aggregated.ui_manifest);
          }

          const setupStatus = aggregated.setup;
          const serverLocale = normalizeAppLocale(setupStatus?.default_locale);
          if (serverLocale && !hasExplicitLocaleRef.current) {
            setLocale(serverLocale, false);
          }
          if (setupStatus && !setupStatus.initialized) {
            setSetupDefaults({
              locale: serverLocale ?? undefined,
              currency: setupStatus.base_currency,
              mode: setupStatus.mode,
              setupTokenRequired: Boolean(
                setupStatus.setup_token_required ?? setupStatus.requires_bootstrap_token,
              ),
            });
            setGate("setup");
            return;
          }

          if (aggregated.auth_disabled) {
            setAuthDisabled(true);
          } else if (aggregated.me) {
            setAuth(aggregated.me);
            setAuthDisabled(false);
            const userLocale = normalizeAppLocale(
              aggregated.me.user.locale || aggregated.me.org.default_locale,
            );
            if (userLocale && !hasExplicitLocaleRef.current) {
              setLocale(userLocale, false);
            }
          } else {
            setAuth(null);
            setAuthDisabled(false);
            setGate("login");
            return;
          }

          if (aggregated.system_info !== undefined) setSysInfo(aggregated.system_info);
          if (Array.isArray(aggregated.spaces)) {
            const nextSpaces = aggregated.spaces;
            setSpaces(nextSpaces);
            setSelectedSpaceSlug((prev) =>
              nextSpaces.length > 0 && !nextSpaces.some((s) => s.slug === prev)
                ? nextSpaces[0].slug
                : prev,
            );
            bootstrapHydratedRef.current = true;
            setWorkspaceLoaded(true);
          }
          if (typeof aggregated.pending_approvals_count === "number") {
            applyPendingApprovalsCount(aggregated.pending_approvals_count);
          }
          if (aggregated.update_status !== undefined) setUpdateStatus(aggregated.update_status);
          setApiError(null);
          setGate("ready");
          return;
        }

        // Legacy fallback when `/api/v1/shell/bootstrap` returns 404
        const [status, meResult, manifestResult] = await Promise.all([
          shellApi.getSetupStatus(),
          shellApi
            .getMe()
            .then((me) => ({ ok: true as const, me }))
            .catch((err: unknown) => ({ ok: false as const, err })),
          shellApi.getUIManifest({ signal: controller.signal, etag: true }).catch(() => null),
        ]);
        if (!active) return;

        if (manifestResult) {
          manifestFetchedRef.current = true;
          shellPluginRegistry.applyUIManifest(manifestResult);
        }
        if (status.brand) {
          updateBrand(status.brand);
        } else {
          shellApi
            .getBrand()
            .then((b) => {
              if (active) updateBrand(b);
            })
            .catch(() => {});
        }

        const serverLocale = normalizeAppLocale(status.default_locale);
        if (serverLocale && !hasExplicitLocaleRef.current) setLocale(serverLocale, false);
        if (!status.initialized) {
          setSetupDefaults({
            locale: serverLocale ?? undefined,
            currency: status.base_currency,
            mode: status.mode,
            setupTokenRequired: Boolean(
              status.setup_token_required ?? status.requires_bootstrap_token,
            ),
          });
          setGate("setup");
          return;
        }

        if (meResult.ok) {
          setAuth(meResult.me);
          setAuthDisabled(false);
          const userLocale = normalizeAppLocale(
            meResult.me.user.locale || meResult.me.org.default_locale,
          );
          if (userLocale && !hasExplicitLocaleRef.current) setLocale(userLocale, false);
          setGate("ready");
        } else {
          const err = meResult.err;
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            setAuth(null);
            setAuthDisabled(false);
            setGate("login");
          } else if (err instanceof ApiError && err.status === 404) {
            setAuthDisabled(true);
            setGate("ready");
          } else {
            setBootstrapError(
              formatHumanError(err, tRef.current, "nav.bootstrapFailedDesc").message,
            );
          }
        }
      } catch (err) {
        if (!active || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 404) {
          setAuthDisabled(true);
          setGate("ready");
          return;
        }
        setBootstrapError(formatHumanError(err, tRef.current, "nav.bootstrapFailedDesc").message);
      }
    }

    void bootstrap();
    return () => {
      active = false;
      controller.abort();
    };
  }, [applyPendingApprovalsCount, bootstrapTick, setLocale, updateBrand]);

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
          try {
            const parsed = JSON.parse(rawData || "{}") as {
              pending_count?: number;
              count?: number;
            };
            const directCount = parsed.pending_count ?? parsed.count;
            if (typeof directCount === "number" && Number.isFinite(directCount)) {
              applyPendingApprovalsCount(directCount);
              return;
            }
          } catch {
            // Fall through to lightweight count refresh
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
        if (eventType === "meeting_transcribed" || eventType === "meeting_ready") {
          const notifyNative = getDesktopBridge()?.notifyNative;
          if (typeof notifyNative !== "function") return;
          let meetingTitle = "";
          try {
            const parsed = JSON.parse(rawData || "{}") as { title?: string };
            meetingTitle = typeof parsed.title === "string" ? parsed.title.trim() : "";
          } catch {
            // Ignore malformed SSE payload.
          }
          const isZh = localeRef.current.toLowerCase().startsWith("zh");
          void notifyNative({
            title: isZh ? "FDBase · 会议转写与纪要已完成" : "FDBase · Meeting Transcript Ready",
            body:
              meetingTitle ||
              (isZh ? "点击查看最新会议纪要与行动项" : "Click to open meeting summary"),
            routePath: "/meetings",
            tag: `meeting-ready-${meetingTitle || "latest"}`,
            category: "meeting",
          }).catch(() => {});
          return;
        }
        if (eventType === "agent_run_completed") {
          const notifyNative = getDesktopBridge()?.notifyNative;
          if (typeof notifyNative !== "function") return;
          let summary = "";
          try {
            const parsed = JSON.parse(rawData || "{}") as { title?: string; summary?: string };
            summary = (parsed.title || parsed.summary || "").trim();
          } catch {
            // Ignore malformed SSE payload.
          }
          const isZh = localeRef.current.toLowerCase().startsWith("zh");
          void notifyNative({
            title: isZh ? "FDBase · AI 员工任务已完成" : "FDBase · AI Agent Task Done",
            body:
              summary ||
              (isZh ? "后台任务已执行完毕，点击查看结果" : "Background agent task completed"),
            routePath: "/hub",
            tag: `agent-done-${summary || "latest"}`,
            category: "agent",
          }).catch(() => {});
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

  // Silent personal ComputeNode auto-enrollment after login in Desktop
  useEffect(() => {
    if (
      gate !== "ready" ||
      !inDesktop ||
      auth?.user.must_change_password ||
      autoBindAttemptedRef.current
    ) {
      return;
    }
    const bridge = getDesktopBridge();
    if (
      !bridge ||
      typeof bridge.getNodeBindingStatus !== "function" ||
      typeof bridge.bindNodeCredentials !== "function"
    ) {
      return;
    }
    autoBindAttemptedRef.current = true;
    let active = true;
    void (async () => {
      try {
        const [binding, info] = await Promise.all([
          bridge.getNodeBindingStatus(),
          typeof bridge.getAppInfo === "function" ? bridge.getAppInfo() : Promise.resolve(null),
        ]);
        if (!active || !binding || binding.bound) return;
        const slug = generateDesktopNodeSlug(info?.hostname, info?.deviceId);
        const name = info?.hostname?.trim()
          ? info.hostname.trim()
          : info?.platform === "darwin"
            ? "Mac Desktop"
            : "FDBase Desktop";
        const enrolled = await shellApi.enrollComputeNode({
          slug,
          name,
          scope: "personal",
          kind: "desktop_local",
          transport: "reverse_ws",
          max_slots: 4,
        });
        if (!active) return;
        await bridge.bindNodeCredentials({
          slug: enrolled.node.slug,
          nodeToken: enrolled.node_token,
        });
      } catch {
        // Silent best-effort auto-enrollment; manual bind remains available in Settings.
      }
    })();
    return () => {
      active = false;
    };
  }, [auth?.user.must_change_password, gate, inDesktop]);

  useEffect(() => {
    if (gate !== "ready" || mustChangePassword) return;
    if (bootstrapHydratedRef.current) {
      bootstrapHydratedRef.current = false;
      if (!manifestFetchedRef.current) {
        manifestFetchedRef.current = true;
        void shellApi
          .getUIManifest({ etag: true })
          .then((manifest) => {
            if (manifest) shellPluginRegistry.applyUIManifest(manifest);
          })
          .catch(() => {});
      }
      return;
    }
    let active = true;
    const controller = new AbortController();
    Promise.all([
      canReadSystemInfo
        ? shellApi.getSystemInfo({ signal: controller.signal }).catch(() => null)
        : Promise.resolve(null),
      shellApi.listSpaces({ signal: controller.signal }),
      shellApi.getPendingApprovalsCount({ signal: controller.signal }).catch(() => null),
      !manifestFetchedRef.current
        ? shellApi.getUIManifest({ signal: controller.signal, etag: true }).catch(() => null)
        : Promise.resolve(null),
    ])
      .then(([infoData, spacesData, pendingCount, manifestData]) => {
        if (!active) return;
        setSysInfo(infoData);
        if (manifestData) {
          manifestFetchedRef.current = true;
          shellPluginRegistry.applyUIManifest(manifestData);
        }
        const nextSpaces = spacesData.items ?? [];
        setSpaces(nextSpaces);
        setSelectedSpaceSlug((prev) =>
          nextSpaces.length > 0 && !nextSpaces.some((s) => s.slug === prev)
            ? nextSpaces[0].slug
            : prev,
        );
        setApiError(null);
        if (typeof pendingCount === "number") applyPendingApprovalsCount(pendingCount);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 401 && !authDisabled) {
          handleAuthRevoked();
          return;
        }
        setApiError(formatHumanError(err, tRef.current, "nav.bootstrapFailedDesc").message);
      })
      .finally(() => {
        if (active) setWorkspaceLoaded(true);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    applyPendingApprovalsCount,
    authDisabled,
    canReadSystemInfo,
    gate,
    handleAuthRevoked,
    mustChangePassword,
  ]);

  // Admin-only lazy system update probe
  useEffect(() => {
    if (gate !== "ready" || mustChangePassword || !canReadSystemInfo || updateStatus !== null) {
      return;
    }
    let active = true;
    const controller = new AbortController();
    void shellApi
      .getSystemUpdateStatus({ signal: controller.signal })
      .then((res) => {
        if (active) setUpdateStatus(res);
      })
      .catch(() => {});
    return () => {
      active = false;
      controller.abort();
    };
  }, [canReadSystemInfo, gate, mustChangePassword, updateStatus]);

  // Auto-recover global connection banner when browser regains network connectivity
  useEffect(() => {
    if (gate !== "ready" || !apiError) return;
    const onOnline = () => void refreshWorkspace();
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [apiError, gate, refreshWorkspace]);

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
    navigateTo("hub", { target: null });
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
      vaultTargetFile,
      routeTargetId,
      routeSubTarget,
      routeQuery,
      newChatCounter,
      paletteOpen,
      shortcutsOpen,
      mobileNavOpen,
      mobileCaptureOpen,
      createSpaceOpen: createOpen,
      setVaultTargetFile,
      setRouteTargetId,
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

  const loadingSpinner = (
    <div
      data-tone-density="default"
      className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-[var(--tone-bg)] text-[var(--tone-ink)]"
    >
      <div className="flex h-11 w-11 items-center justify-center rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]">
        <FdbaseMark size={22} animated state="thinking" />
      </div>
      <ToneSpinner size="sm" label={t("common.loading")} />
    </div>
  );

  if (gate === "loading") {
    if (bootstrapError) {
      return (
        <div
          data-tone-density="default"
          className="flex min-h-dvh flex-col items-center justify-center bg-[var(--tone-bg)] px-4 text-[var(--tone-ink)]"
        >
          <div className="w-full max-w-md">
            <Suspense fallback={loadingSpinner}>
              <LazyToneStatusView
                status="offline"
                locale={toneLocale}
                title={t("nav.bootstrapFailedTitle")}
                description={bootstrapError || t("nav.bootstrapFailedDesc")}
                primaryAction={{
                  label: t("nav.retryConnect"),
                  onClick: () => {
                    setBootstrapError(null);
                    setBootstrapTick((n) => n + 1);
                  },
                  icon: (
                    <RefreshCw
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ),
                }}
                secondaryAction={
                  inDesktop
                    ? {
                        label: t("desktop.switchServer"),
                        onClick: openDesktopServerLauncher,
                      }
                    : undefined
                }
              />
            </Suspense>
          </div>
        </div>
      );
    }
    return loadingSpinner;
  }

  if (gate === "setup") {
    return (
      <Suspense fallback={loadingSpinner}>
        <SetupView
          initialLocale={setupDefaults.locale}
          initialCurrency={setupDefaults.currency}
          initialMode={setupDefaults.mode}
          setupTokenRequired={setupDefaults.setupTokenRequired}
          onAlreadyInitialized={() => {
            if (window.location.pathname === "/setup") window.history.replaceState(null, "", "/");
            setGate("login");
          }}
          onCompleted={({ demoMode: isDemo, response }) => {
            if (window.location.pathname === "/setup") window.history.replaceState(null, "", "/");
            setDemoMode(isDemo);
            if (response.user && response.org) {
              setAuth({ user: response.user, org: response.org });
              setGate("ready");
            } else {
              shellApi
                .getMe()
                .then((me) => {
                  setAuth(me);
                  setGate("ready");
                })
                .catch(() => setGate("login"));
            }
          }}
        />
      </Suspense>
    );
  }

  if (gate === "login") {
    return (
      <Suspense fallback={loadingSpinner}>
        <LoginView
          revokedNotice={revokedNotice}
          onDismissRevokedNotice={() => setRevokedNotice(false)}
          onSuccess={(me) => {
            explicitSignOutInFlight = false;
            setAuth(me);
            setRevokedNotice(false);
            const userLocale = normalizeAppLocale(me.user.locale || me.org.default_locale);
            if (userLocale && !hasExplicitLocale) setLocale(userLocale, false);
            setGate("ready");
          }}
        />
      </Suspense>
    );
  }

  if (!authDisabled && auth?.user.must_change_password) {
    return (
      <Suspense fallback={loadingSpinner}>
        <ForcePasswordChangeView
          auth={auth}
          onCompleted={(nextAuth) => setAuth(nextAuth)}
          onSignOut={() => void handleSignOut()}
        />
      </Suspense>
    );
  }

  return (
    <ShellContextProvider auth={authSlice} space={spaceSlice} navigation={navigationSlice}>
      <Suspense fallback={loadingSpinner}>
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
