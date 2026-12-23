import {
  BarChart3,
  Blocks,
  Bot,
  Briefcase,
  Camera,
  CheckSquare,
  ChevronsUpDown,
  ExternalLink,
  FolderKanban,
  Globe,
  Keyboard,
  LogOut,
  Menu,
  Mic,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  Sun,
  Table2,
  Workflow,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tinykeys } from "tinykeys";

import { ApiError, api, isAbortError } from "@/api";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ToneBottomTabBar, type ToneBottomTabItem } from "@/components/tone/bottom-tab-bar";
import { ToneMobileHeader } from "@/components/tone/mobile-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAvatar } from "@/components/ui/avatar";
import { ToneBadge } from "@/components/ui/badge";
import { ToneBanner } from "@/components/ui/banner";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneField } from "@/components/ui/field";
import { ToneHoverHighlight, type ToneHoverHighlightItem } from "@/components/ui/hover-highlight";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneKbd } from "@/components/ui/kbd";
import { TonePageTransition } from "@/components/ui/page-transition";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSidebarNav, type ToneSidebarNavGroup } from "@/components/ui/sidebar-nav";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneStatusView } from "@/components/ui/status-view";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { type AppLocale, normalizeAppLocale } from "@/lib/brand";
import {
  type DesktopAppInfo,
  type DesktopServerSummary,
  generateDesktopNodeSlug,
  getDesktopBridge,
  isFDBaseDesktop,
  needsMacTrafficLightInset,
} from "@/lib/desktop-bridge";
import { useI18n } from "@/lib/i18n";
import {
  type FdbNavigateHandler,
  type HashRoute,
  type NavKey,
  fdbUriToHashRoute,
  parseHashRoute,
  serializeHashRoute,
} from "@/lib/navigation";
import { broadcastAuthRevoked, subscribeAuthRevoked } from "@/lib/sse-leader";
import {
  hasImmediateSecurityAlert,
  isImmediateSecurityAdvisory,
  shouldShowL0UpdateDot,
  shouldShowL2SecurityBanner,
} from "@/lib/system-update";
import { type ColorModePreference, useToneColorMode } from "@/lib/theme";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  AuthMeResponse,
  AuthOrg,
  AuthUser,
  OrgMode,
  SpaceKind,
  SpaceSummary,
  SystemInfo,
  SystemUpdateStatus,
} from "@/types";

import { FdbaseMark } from "./components/FdbaseMark";

const HubView = lazy(() => import("./components/HubView").then((m) => ({ default: m.HubView })));
const CommandPalette = lazy(() =>
  import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const SpacesView = lazy(() =>
  import("./components/SpacesView").then((m) => ({ default: m.SpacesView })),
);
const TablesView = lazy(() =>
  import("./components/TablesView").then((m) => ({ default: m.TablesView })),
);
const ApprovalsView = lazy(() =>
  import("./components/ApprovalsView").then((m) => ({ default: m.ApprovalsView })),
);
const DashboardView = lazy(() =>
  import("./components/DashboardView").then((m) => ({ default: m.DashboardView })),
);
const WorkflowsView = lazy(() =>
  import("./components/WorkflowsView").then((m) => ({ default: m.WorkflowsView })),
);
const DevStudioView = lazy(() =>
  import("./components/DevStudioView").then((m) => ({ default: m.DevStudioView })),
);
const ProjectsView = lazy(() =>
  import("./components/ProjectsView").then((m) => ({ default: m.ProjectsView })),
);
const MeetingsView = lazy(() =>
  import("./components/MeetingsView").then((m) => ({ default: m.MeetingsView })),
);
const MobileCaptureSheet = lazy(() =>
  import("./components/MobileCaptureSheet").then((m) => ({ default: m.MobileCaptureSheet })),
);
const SetupView = lazy(() =>
  import("./components/SetupView").then((m) => ({ default: m.SetupView })),
);
const LoginView = lazy(() =>
  import("./components/LoginView").then((m) => ({ default: m.LoginView })),
);
const SettingsView = lazy(() =>
  import("./components/SettingsView").then((m) => ({ default: m.SettingsView })),
);
const ForcePasswordChangeView = lazy(() =>
  import("./components/ForcePasswordChangeView").then((m) => ({
    default: m.ForcePasswordChangeView,
  })),
);
const ToneShortcutSheet = lazy(() =>
  import("@/components/tone/shortcut-sheet").then((m) => ({ default: m.ToneShortcutSheet })),
);

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable || Boolean(target.closest('[contenteditable="true"]'));
}

type AppGate = "loading" | "setup" | "login" | "ready";

function ViewSkeleton() {
  return (
    <div role="status" aria-busy="true" className="space-y-4 py-2">
      <ToneSkeleton className="h-7 w-44" rounded="md" />
      <div className="grid gap-3 sm:grid-cols-3">
        <ToneSkeleton className="h-24 w-full" rounded="lg" />
        <ToneSkeleton className="h-24 w-full" rounded="lg" />
        <ToneSkeleton className="h-24 w-full" rounded="lg" />
      </div>
      <ToneSkeleton className="h-56 w-full" rounded="lg" />
    </div>
  );
}

function readInitialHash(): HashRoute {
  if (typeof window === "undefined") return { nav: "hub" };
  return parseHashRoute(window.location.hash);
}

function useDesktopShell() {
  const inDesktop = isFDBaseDesktop();
  const [desktopAppInfo, setDesktopAppInfo] = useState<DesktopAppInfo | null>(null);
  const [desktopServer, setDesktopServer] = useState<DesktopServerSummary | null>(null);
  const [chromeOverride, setChromeOverride] = useState<{
    hasTopChrome: boolean;
    isFullScreen: boolean;
  } | null>(null);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    let active = true;
    if (typeof bridge.getAppInfo === "function") {
      bridge
        .getAppInfo()
        .then((info) => {
          if (active && info) setDesktopAppInfo(info);
        })
        .catch(() => {});
    }
    if (typeof bridge.getActiveServer === "function") {
      bridge
        .getActiveServer()
        .then((srv) => {
          if (active) setDesktopServer(srv);
        })
        .catch(() => {});
    }
    const unsubChrome =
      typeof bridge.onTopChromeChange === "function"
        ? bridge.onTopChromeChange((state) => {
            if (active) setChromeOverride(state);
          })
        : undefined;
    return () => {
      active = false;
      unsubChrome?.();
    };
  }, []);

  const openServerLauncher = useCallback(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    const fn = bridge.showServerSwitcher ?? bridge.openServerLauncher;
    if (typeof fn === "function") {
      void fn();
    }
  }, []);

  const openDesktopPreferences = useCallback(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    if (typeof bridge.openDesktopPreferences === "function") {
      void bridge.openDesktopPreferences();
    } else if (typeof bridge.openServerLauncher === "function") {
      void bridge.openServerLauncher();
    }
  }, []);

  const hasTopChrome = chromeOverride ? chromeOverride.hasTopChrome : desktopAppInfo?.hasTopChrome;
  const isFullScreen = chromeOverride ? chromeOverride.isFullScreen : desktopAppInfo?.isFullScreen;

  return {
    inDesktop,
    hasTopChrome: Boolean(hasTopChrome),
    macDesktop: needsMacTrafficLightInset(desktopAppInfo?.platform, hasTopChrome, isFullScreen),
    desktopAppInfo,
    desktopServer,
    openServerLauncher,
    openDesktopPreferences,
  };
}

let explicitSignOutInFlight = false;

export function App() {
  const { preference: colorMode, setPreference: setColorMode } = useToneColorMode();
  const {
    locale,
    toneLocale,
    setLocale,
    toggleLocale,
    hasExplicitLocale,
    brandName,
    updateBrand,
    t,
  } = useI18n();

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

  const [createOpen, setCreateOpen] = useState(false);
  const [creatingSpace, setCreatingSpace] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [newSlug, setNewSlug] = useState("");
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<SpaceKind>("department");
  const [newDesc, setNewDesc] = useState("");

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
      const nextSpace = opts?.spaceSlug ?? selectedSpaceSlug;
      if (opts?.spaceSlug) setSelectedSpaceSlug(opts.spaceSlug);
      setActiveNav(nav);
      if (nav === "spaces" || nav === "tables") {
        setLastVaultNav(nav);
      }
      if (nav === "spaces") {
        setVaultTargetFile(opts?.target ?? null);
        setRouteTargetId(null);
      } else {
        setVaultTargetFile(null);
        setRouteTargetId(opts?.target ?? null);
      }
      setRouteSubTarget(opts?.subTarget ?? null);
      setRouteQuery(opts?.query ?? null);
      syncHash({
        nav,
        spaceSlug: nextSpace,
        target: opts?.target ?? undefined,
        subTarget: opts?.subTarget ?? undefined,
        query: opts?.query ?? undefined,
      });
    },
    [selectedSpaceSlug, syncHash],
  );

  // Listen to browser back / forward hashchange
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onHashChange = () => {
      const parsed = parseHashRoute(window.location.hash);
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

  // Global ⌘K / Ctrl+K Command Palette & ? / ⌘/ Shortcut Sheet via tinykeys + guarded keydown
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

  // Universal fdb:// (and external https://) navigation handler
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
      const route = fdbUriToHashRoute(trimmed, selectedSpaceSlug);
      if (!route) return;
      const resolvedSpace =
        route.spaceSlug && spaces.some((s) => s.slug === route.spaceSlug)
          ? route.spaceSlug
          : route.spaceSlug || selectedSpaceSlug;
      navigateTo(route.nav, {
        spaceSlug: resolvedSpace,
        target: route.target ?? null,
        subTarget: route.subTarget ?? null,
        query: route.query ?? null,
      });
    },
    [navigateTo, selectedSpaceSlug, spaces],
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

  const workspaceNavItems = useMemo(
    () =>
      [
        { key: "hub", label: t("nav.hub"), icon: Bot },
        { key: "spaces", label: t("nav.vault"), icon: FolderKanban },
        { key: "projects", label: t("nav.projects"), icon: Briefcase },
        { key: "tables", label: t("nav.tables"), icon: Table2 },
        { key: "meetings", label: t("nav.meetings"), icon: Mic },
      ] as const,
    [t],
  );

  const opsNavItems = useMemo(
    () =>
      [
        { key: "approvals", label: t("nav.approvals"), icon: CheckSquare },
        { key: "workflows", label: t("nav.automations"), icon: Workflow },
        { key: "dev_studio", label: t("nav.devStudio"), icon: Blocks },
        { key: "dashboard", label: t("nav.dashboard"), icon: BarChart3 },
        { key: "settings", label: t("nav.settings"), icon: Settings },
      ] as const,
    [t],
  );

  const navItems = useMemo(
    () => [...workspaceNavItems, ...opsNavItems],
    [workspaceNavItems, opsNavItems],
  );

  const canReadSystemInfo =
    authDisabled || auth?.user.role === "owner" || auth?.user.role === "admin";
  const hasSecurityUpdateAlert = canReadSystemInfo && hasImmediateSecurityAlert(updateStatus);
  const showL0UpdateDot = canReadSystemInfo && shouldShowL0UpdateDot(updateStatus);
  const showL2SecurityBanner = canReadSystemInfo && shouldShowL2SecurityBanner(updateStatus);
  const appVersionDisplay = (updateStatus?.current_version || sysInfo?.version || "")
    .trim()
    .replace(/^v/i, "");

  const primaryNavGroups = useMemo<ReadonlyArray<ToneSidebarNavGroup>>(
    () => [
      {
        label: t("nav.group.workspace"),
        items: workspaceNavItems.map(({ key, label, icon: Icon }) => ({
          id: key,
          label,
          icon: <Icon className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        })),
      },
      {
        label: t("nav.group.operations"),
        items: opsNavItems.map(({ key, label, icon: Icon }) => ({
          id: key,
          label,
          icon: <Icon className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
          badge:
            key === "approvals" && pendingApprovalsCount > 0
              ? pendingApprovalsCount
              : key === "settings" && showL0UpdateDot
                ? "•"
                : undefined,
        })),
      },
    ],
    [opsNavItems, pendingApprovalsCount, showL0UpdateDot, t, workspaceNavItems],
  );

  const workspaceHighlightItems = useMemo<ReadonlyArray<ToneHoverHighlightItem>>(
    () =>
      workspaceNavItems.map(({ key, label, icon: Icon }) => ({
        id: key,
        label,
        icon: <Icon className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      })),
    [workspaceNavItems],
  );

  const opsHighlightItems = useMemo<ReadonlyArray<ToneHoverHighlightItem>>(
    () =>
      opsNavItems.map(({ key, label, icon: Icon }) => ({
        id: key,
        label,
        icon: <Icon className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        badge:
          key === "approvals" && pendingApprovalsCount > 0 ? (
            <ToneBadge tone="neutral" className="tone-tabular">
              {pendingApprovalsCount}
            </ToneBadge>
          ) : key === "settings" && showL0UpdateDot ? (
            <span
              role="status"
              aria-label={
                hasSecurityUpdateAlert
                  ? t("update.indicator.securityAria")
                  : t("update.indicator.aria")
              }
              title={
                hasSecurityUpdateAlert
                  ? t("update.indicator.securityAria")
                  : t("update.indicator.aria")
              }
              className={toneCn(
                "inline-block h-2 w-2 shrink-0 rounded-full",
                hasSecurityUpdateAlert ? "bg-[var(--tone-danger)]" : "bg-[var(--tone-accent)]",
              )}
            />
          ) : undefined,
      })),
    [hasSecurityUpdateAlert, opsNavItems, pendingApprovalsCount, showL0UpdateDot, t],
  );

  const spaceHighlightItems = useMemo<ReadonlyArray<ToneHoverHighlightItem>>(
    () =>
      spaces.map((space) => ({
        id: space.slug,
        label: space.name,
        icon: (
          <FolderKanban className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
      })),
    [spaces],
  );

  const spaceNavGroups = useMemo<ReadonlyArray<ToneSidebarNavGroup>>(
    () => [
      {
        items: spaces.map((space) => ({
          id: space.slug,
          label: space.name,
          icon: sidebarCollapsed ? (
            <span
              aria-hidden="true"
              className="inline-flex h-5 w-5 items-center justify-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]"
            >
              {(space.name || space.slug).trim().slice(0, 1).toUpperCase()}
            </span>
          ) : (
            <FolderKanban className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ),
        })),
      },
    ],
    [sidebarCollapsed, spaces],
  );

  const mobileBottomTabItems = useMemo<ReadonlyArray<ToneBottomTabItem>>(
    () => [
      {
        id: "hub",
        label: t("nav.hub"),
        icon: <Bot className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      },
      {
        id: "approvals",
        label: t("nav.mobile.approvals"),
        icon: (
          <CheckSquare className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        badge: pendingApprovalsCount > 0 ? pendingApprovalsCount : undefined,
      },
      {
        id: "capture",
        label: t("nav.mobile.capture"),
        icon: <Camera className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      },
      {
        id: "vault",
        label: t("nav.mobile.vaultAndTables"),
        icon: (
          <FolderKanban className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
      },
      {
        id: "dashboard",
        label: t("nav.mobile.dashboard"),
        icon: <BarChart3 className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      },
    ],
    [pendingApprovalsCount, t],
  );

  const mobileVaultTableOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"spaces" | "tables">>>(
    () => [
      { value: "spaces", label: t("nav.vault") },
      { value: "tables", label: t("nav.tables") },
    ],
    [t],
  );

  const spaceKindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "department", label: t("space.kindOption.department") },
      { value: "enterprise", label: t("space.kindOption.enterprise") },
      { value: "project", label: t("space.kindOption.project") },
      { value: "personal", label: t("space.kindOption.personal") },
    ],
    [t],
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
    if (gate !== "ready") {
      prevPendingApprovalsRef.current = null;
    }
  }, [gate]);

  const handleAuthRevoked = useCallback(() => {
    if (authDisabled) return;
    toneToast.dismiss();
    if (explicitSignOutInFlight) return;
    setAuth(null);
    setRevokedNotice(true);
    setGate("login");
  }, [authDisabled]);

  useEffect(() => {
    return subscribeAuthRevoked(() => {
      handleAuthRevoked();
    });
  }, [handleAuthRevoked]);

  const refreshPendingApprovals = useCallback(() => {
    api
      .listApprovals({ status: "pending" })
      .then((list) => {
        const nextCount = list.length;
        const prevCount = prevPendingApprovalsRef.current;
        prevPendingApprovalsRef.current = nextCount;
        setPendingApprovalsCount(nextCount);

        if (prevCount !== null && nextCount > prevCount) {
          const notifyNative = getDesktopBridge()?.notifyNative;
          if (typeof notifyNative === "function") {
            const delta = nextCount - prevCount;
            const isZh = localeRef.current.toLowerCase().startsWith("zh");
            void notifyNative({
              title: isZh ? "FDBase · 待我拍板" : "FDBase · Approval Required",
              body: isZh
                ? `新增 ${delta} 条待审批事项（当前共 ${nextCount} 条），点击处理`
                : `${delta} new pending ${delta === 1 ? "approval" : "approvals"} (${nextCount} total). Click to review.`,
              routePath: "/approvals",
              tag: "approvals-pending",
              category: "approval",
            }).catch(() => {});
          }
        }
      })
      .catch(() => {});
  }, []);

  const mustChangePassword = !authDisabled && Boolean(auth?.user.must_change_password);

  const handleDeferSecurityBanner = useCallback(async () => {
    if (!updateStatus) return;
    const targetVer =
      (updateStatus.latest_version || updateStatus.current_version || "").trim() || "current";
    setDeferringSecurityBanner(true);
    try {
      await api.snoozeSystemUpdate(targetVer, 1);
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
      // Fall back to hiding only for current session if offline/unreachable; never permanently mutes.
      setUpdateStatus((prev) => (prev ? { ...prev, banner_visible: false } : prev));
    } finally {
      setDeferringSecurityBanner(false);
    }
  }, [updateStatus]);

  const refreshWorkspace = useCallback(async () => {
    setRetryingWorkspace(true);
    try {
      const [infoData, spacesData] = await Promise.all([
        canReadSystemInfo ? api.getSystemInfo().catch(() => null) : Promise.resolve(null),
        api.listSpaces(),
      ]);
      setSysInfo(infoData);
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
      setApiError(err instanceof Error ? err.message : tRef.current("nav.connecting"));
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

  // Initial bootstrap: /api/v1/setup/status -> /api/v1/auth/me (NEVER falsely fall back to authDisabled on network failure)
  useEffect(() => {
    let active = true;

    async function bootstrap() {
      try {
        const status = await api.getSetupStatus();
        if (!active) return;

        if (status.brand) {
          updateBrand(status.brand);
        } else {
          api
            .getBrand()
            .then((b) => {
              if (active) updateBrand(b);
            })
            .catch(() => {});
        }

        const serverLocale = normalizeAppLocale(status.default_locale);
        if (serverLocale && !hasExplicitLocaleRef.current) {
          setLocale(serverLocale, false);
        }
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

        try {
          const me = await api.getMe();
          if (!active) return;
          setAuth(me);
          setAuthDisabled(false);
          const userLocale = normalizeAppLocale(me.user.locale || me.org.default_locale);
          if (userLocale && !hasExplicitLocaleRef.current) {
            setLocale(userLocale, false);
          }
          setGate("ready");
        } catch (err) {
          if (!active) return;
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            setAuth(null);
            setAuthDisabled(false);
            setGate("login");
          } else if (err instanceof ApiError && err.status === 404) {
            setAuthDisabled(true);
            setGate("ready");
          } else {
            setBootstrapError(err instanceof Error ? err.message : tRef.current("nav.connecting"));
          }
        }
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiError && err.status === 404) {
          setAuthDisabled(true);
          setGate("ready");
          return;
        }
        setBootstrapError(err instanceof Error ? err.message : tRef.current("nav.connecting"));
      }
    }

    void bootstrap();
    return () => {
      active = false;
    };
  }, [bootstrapTick, setLocale, updateBrand]);

  // Global per-user auth events SSE stream (instant kickout on ANY page)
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
    let closed = false;
    const es = new EventSource("/api/v1/auth/events", { withCredentials: true });
    const onRevoked = () => {
      if (closed) return;
      broadcastAuthRevoked();
      handleAuthRevoked();
    };
    const onApprovalEvent = () => {
      if (closed) return;
      refreshPendingApprovals();
    };
    const onMeetingReadyEvent = (ev: MessageEvent) => {
      if (closed) return;
      const notifyNative = getDesktopBridge()?.notifyNative;
      if (typeof notifyNative !== "function") return;
      let meetingTitle = "";
      try {
        const parsed = JSON.parse(String(ev.data || "{}")) as { title?: string };
        meetingTitle = typeof parsed.title === "string" ? parsed.title.trim() : "";
      } catch {
        // Ignore malformed SSE payload.
      }
      const isZh = localeRef.current.toLowerCase().startsWith("zh");
      void notifyNative({
        title: isZh ? "FDBase · 会议转写与纪要已完成" : "FDBase · Meeting Transcript Ready",
        body:
          meetingTitle || (isZh ? "点击查看最新会议纪要与行动项" : "Click to open meeting summary"),
        routePath: "/meetings",
        tag: `meeting-ready-${meetingTitle || "latest"}`,
        category: "meeting",
      }).catch(() => {});
    };
    const onAgentDoneEvent = (ev: MessageEvent) => {
      if (closed) return;
      const notifyNative = getDesktopBridge()?.notifyNative;
      if (typeof notifyNative !== "function") return;
      let summary = "";
      try {
        const parsed = JSON.parse(String(ev.data || "{}")) as { title?: string; summary?: string };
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
    };
    es.addEventListener("auth_revoked", onRevoked);
    es.addEventListener("session_revoked", onRevoked);
    es.addEventListener("approval_created", onApprovalEvent);
    es.addEventListener("approval_pending", onApprovalEvent);
    es.addEventListener("meeting_transcribed", onMeetingReadyEvent);
    es.addEventListener("meeting_ready", onMeetingReadyEvent);
    es.addEventListener("agent_run_completed", onAgentDoneEvent);
    return () => {
      closed = true;
      es.removeEventListener("auth_revoked", onRevoked);
      es.removeEventListener("session_revoked", onRevoked);
      es.removeEventListener("approval_created", onApprovalEvent);
      es.removeEventListener("approval_pending", onApprovalEvent);
      es.removeEventListener("meeting_transcribed", onMeetingReadyEvent);
      es.removeEventListener("meeting_ready", onMeetingReadyEvent);
      es.removeEventListener("agent_run_completed", onAgentDoneEvent);
      es.close();
    };
  }, [auth, authDisabled, gate, handleAuthRevoked, mustChangePassword, refreshPendingApprovals]);

  // Background approval check in Desktop so native OS notifications fire while window is unfocused
  useEffect(() => {
    if (!inDesktop || gate !== "ready" || mustChangePassword) return;
    const timer = window.setInterval(() => {
      refreshPendingApprovals();
    }, 30_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [gate, inDesktop, mustChangePassword, refreshPendingApprovals]);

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
        const enrolled = await api.enrollComputeNode({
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
    let active = true;
    const controller = new AbortController();
    Promise.all([
      canReadSystemInfo
        ? api.getSystemInfo({ signal: controller.signal }).catch(() => null)
        : Promise.resolve(null),
      api.listSpaces({ signal: controller.signal }),
    ])
      .then(([infoData, spacesData]) => {
        if (!active) return;
        setSysInfo(infoData);
        const nextSpaces = spacesData.items ?? [];
        setSpaces(nextSpaces);
        setSelectedSpaceSlug((prev) =>
          nextSpaces.length > 0 && !nextSpaces.some((s) => s.slug === prev)
            ? nextSpaces[0].slug
            : prev,
        );
        setApiError(null);
        refreshPendingApprovals();
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 401 && !authDisabled) {
          handleAuthRevoked();
          return;
        }
        setApiError(err instanceof Error ? err.message : tRef.current("nav.connecting"));
      })
      .finally(() => {
        if (active) setWorkspaceLoaded(true);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    authDisabled,
    canReadSystemInfo,
    gate,
    handleAuthRevoked,
    mustChangePassword,
    refreshPendingApprovals,
  ]);

  // Admin-only lazy system update probe (fails silently; never disrupts workspace UX)
  useEffect(() => {
    if (gate !== "ready" || mustChangePassword || !canReadSystemInfo) {
      return;
    }
    let active = true;
    const controller = new AbortController();
    void api
      .getSystemUpdateStatus({ signal: controller.signal })
      .then((res) => {
        if (active) setUpdateStatus(res);
      })
      .catch(() => {
        // Silent best-effort check; full diagnostics live inside Settings -> System & Version.
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [canReadSystemInfo, gate, mustChangePassword]);

  // Auto-recover global connection banner when browser regains network connectivity
  useEffect(() => {
    if (gate !== "ready" || !apiError) return;
    const onOnline = () => {
      void refreshWorkspace();
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [apiError, gate, refreshWorkspace]);

  const handleSignOut = useCallback(async () => {
    explicitSignOutInFlight = true;
    toneToast.dismiss();
    try {
      await api.logout();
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
    setCreateError(null);
    setCreateOpen(true);
    setMobileNavOpen(false);
  }, []);

  async function handleCreateSpace() {
    if (creatingSpace) return;
    const slug = newSlug.trim();
    const name = newName.trim();
    if (!slug || !name) {
      setCreateError(t("space.dialog.requiredError"));
      return;
    }
    setCreatingSpace(true);
    setCreateError(null);
    try {
      const created = await api.createSpace({
        slug,
        name,
        kind: newKind,
        description: newDesc.trim(),
      });
      setCreateOpen(false);
      setNewSlug("");
      setNewName("");
      setNewDesc("");
      setNewKind("department");
      await refreshWorkspace();
      navigateTo("spaces", { spaceSlug: created.slug });
      toneToast.success(t("space.dialog.createdToast", { name: created.name }));
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : t("space.dialog.createFailed"));
    } finally {
      setCreatingSpace(false);
    }
  }

  const globalShortcuts = useMemo(() => {
    const generalGroup = t("shortcuts.group.global");
    const hubGroup = t("nav.hub");
    const approvalsGroup = t("nav.approvals");
    const editorGroup = t("shortcuts.group.editing");
    return [
      {
        id: "global-command-palette",
        keys: "mod+k",
        label: t("nav.searchShortcut"),
        group: generalGroup,
      },
      {
        id: "tone-sheet-toggle",
        keys: "shift+?",
        label: t("shortcuts.openSheet"),
        group: generalGroup,
      },
      {
        id: "global-shortcuts-slash",
        keys: "mod+/",
        label: t("shortcuts.toggleSheet"),
        group: generalGroup,
      },
      {
        id: "global-escape",
        keys: "esc",
        label: t("shortcuts.closeDialog"),
        group: generalGroup,
      },
      {
        id: "hub-send",
        keys: "enter",
        label: t("shortcuts.hubSend"),
        group: hubGroup,
      },
      {
        id: "hub-newline",
        keys: "shift+enter",
        label: t("shortcuts.hubNewline"),
        group: hubGroup,
      },
      {
        id: "hub-slash-mode",
        keys: "/",
        label: t("shortcuts.hubSlash"),
        group: hubGroup,
      },
      {
        id: "hub-at-file",
        keys: "@",
        label: t("shortcuts.hubAt"),
        group: hubGroup,
      },
      {
        id: "approvals-next",
        keys: "j",
        label: t("shortcuts.approvalsNext"),
        group: approvalsGroup,
      },
      {
        id: "approvals-prev",
        keys: "k",
        label: t("shortcuts.approvalsPrev"),
        group: approvalsGroup,
      },
      {
        id: "approvals-approve",
        keys: "a",
        label: t("shortcuts.approvalsApprove"),
        group: approvalsGroup,
      },
      {
        id: "approvals-reject",
        keys: "r",
        label: t("shortcuts.approvalsReject"),
        group: approvalsGroup,
      },
      {
        id: "editor-submit",
        keys: "mod+enter",
        label: t("shortcuts.editorSubmit"),
        group: editorGroup,
      },
      {
        id: "editor-save",
        keys: "mod+s",
        label: t("shortcuts.editorSave"),
        group: editorGroup,
      },
    ];
  }, [t]);

  const spaceSwitchMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        type: "radio-group",
        id: "active-space-switcher",
        label: t("nav.switchSpace"),
        value: selectedSpaceSlug,
        onValueChange: (slug) => {
          navigateTo(activeNav, { spaceSlug: slug });
        },
        options: spaces.map((sp) => ({
          value: sp.slug,
          label: sp.name,
          icon: (
            <FolderKanban
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          ),
        })),
      },
    ],
    [activeNav, navigateTo, selectedSpaceSlug, spaces, t],
  );

  const accountMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(() => {
    const items: ToneDropdownMenuItem[] = [
      {
        type: "radio-group",
        id: "appearance",
        label: t("common.appearance"),
        value: colorMode,
        onValueChange: (val) => setColorMode(val as ColorModePreference),
        options: [
          {
            value: "light",
            label: t("common.lightMode"),
            icon: (
              <Sun className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            ),
          },
          {
            value: "dark",
            label: t("common.darkMode"),
            icon: (
              <Moon className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            ),
          },
          {
            value: "system",
            label: t("common.systemMode"),
            icon: (
              <Monitor className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            ),
          },
        ],
      },
      { type: "separator", id: "sep-lang" },
      {
        type: "radio-group",
        id: "language",
        label: t("common.language"),
        value: locale,
        onValueChange: (val) => setLocale(val as AppLocale, true),
        options: [
          {
            value: "zh-CN",
            label: "中文",
            icon: (
              <Globe className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            ),
          },
          {
            value: "en",
            label: "English",
            icon: (
              <Globe className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            ),
          },
        ],
      },
      { type: "separator", id: "sep-links" },
      {
        id: "account-security",
        label: t("nav.accountSecurity"),
        icon: <Shield className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        onSelect: () => {
          navigateTo("settings", { target: "account" });
          setMobileNavOpen(false);
        },
      },
      {
        id: "shortcuts",
        label: t("nav.shortcuts"),
        shortcut: "?",
        icon: (
          <Keyboard className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => {
          openShortcuts();
          setMobileNavOpen(false);
        },
      },
      {
        id: "settings",
        label: t("nav.settings"),
        icon: (
          <Settings className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => {
          navigateTo("settings");
          setMobileNavOpen(false);
        },
      },
      {
        id: "api-docs",
        label: t("common.apiDocs"),
        icon: (
          <ExternalLink
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        ),
        onSelect: () => {
          const docsUrl =
            typeof window !== "undefined" ? new URL("/docs", window.location.origin).href : "/docs";
          const bridge = getDesktopBridge();
          if (bridge && typeof bridge.openExternal === "function") {
            void bridge.openExternal(docsUrl);
            return;
          }
          window.open(docsUrl, "_blank", "noopener,noreferrer");
        },
      },
    ];

    if (auth && !authDisabled) {
      items.push(
        { type: "separator", id: "sep-signout" },
        {
          id: "sign-out",
          label: t("common.signOut"),
          icon: (
            <LogOut className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ),
          destructive: true,
          onSelect: () => void handleSignOut(),
        },
      );
    }

    return items;
  }, [
    auth,
    authDisabled,
    colorMode,
    handleSignOut,
    locale,
    navigateTo,
    openShortcuts,
    setColorMode,
    setLocale,
    t,
  ]);

  const desktopServerMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        id: "switch-server",
        label: t("desktop.switchServer"),
        icon: <Server className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        onSelect: openDesktopServerLauncher,
      },
      {
        id: "desktop-preferences",
        label: t("desktop.preferences"),
        icon: (
          <SlidersHorizontal
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        ),
        onSelect: openDesktopPreferences,
      },
    ],
    [openDesktopPreferences, openDesktopServerLauncher, t],
  );

  if (gate === "loading") {
    if (bootstrapError) {
      return (
        <div
          data-tone-density="default"
          className="flex min-h-dvh flex-col items-center justify-center bg-[var(--tone-bg)] px-4 text-[var(--tone-ink)]"
        >
          <div className="w-full max-w-md">
            <ToneStatusView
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
          </div>
        </div>
      );
    }
    return (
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
  }

  if (gate === "setup") {
    return (
      <Suspense
        fallback={
          <div className="flex min-h-dvh items-center justify-center bg-[var(--tone-bg)]">
            <ToneSpinner size="md" label={t("common.loading")} />
          </div>
        }
      >
        <SetupView
          initialLocale={setupDefaults.locale}
          initialCurrency={setupDefaults.currency}
          initialMode={setupDefaults.mode}
          setupTokenRequired={setupDefaults.setupTokenRequired}
          onAlreadyInitialized={() => {
            if (window.location.pathname === "/setup") {
              window.history.replaceState(null, "", "/");
            }
            setGate("login");
          }}
          onCompleted={({ demoMode: isDemo, response }) => {
            if (window.location.pathname === "/setup") {
              window.history.replaceState(null, "", "/");
            }
            setDemoMode(isDemo);
            if (response.user && response.org) {
              setAuth({ user: response.user, org: response.org });
              setGate("ready");
            } else {
              api
                .getMe()
                .then((me) => {
                  setAuth(me);
                  setGate("ready");
                })
                .catch(() => {
                  setGate("login");
                });
            }
          }}
        />
      </Suspense>
    );
  }

  if (gate === "login") {
    return (
      <Suspense
        fallback={
          <div className="flex min-h-dvh items-center justify-center bg-[var(--tone-bg)]">
            <ToneSpinner size="md" label={t("common.loading")} />
          </div>
        }
      >
        <LoginView
          revokedNotice={revokedNotice}
          onDismissRevokedNotice={() => setRevokedNotice(false)}
          onSuccess={(me) => {
            explicitSignOutInFlight = false;
            setAuth(me);
            setRevokedNotice(false);
            const userLocale = normalizeAppLocale(me.user.locale || me.org.default_locale);
            if (userLocale && !hasExplicitLocale) {
              setLocale(userLocale, false);
            }
            setGate("ready");
          }}
        />
      </Suspense>
    );
  }

  if (!authDisabled && auth?.user.must_change_password) {
    return (
      <Suspense
        fallback={
          <div className="flex min-h-dvh items-center justify-center bg-[var(--tone-bg)]">
            <ToneSpinner size="md" label={t("common.loading")} />
          </div>
        }
      >
        <ForcePasswordChangeView
          auth={auth}
          onCompleted={(nextAuth) => setAuth(nextAuth)}
          onSignOut={() => void handleSignOut()}
        />
      </Suspense>
    );
  }

  const currentSpace = spaces.find((s) => s.slug === selectedSpaceSlug) ?? spaces[0];
  const headerTitle =
    activeNav === "spaces"
      ? (currentSpace?.name ?? selectedSpaceSlug)
      : (navItems.find((i) => i.key === activeNav)?.label ?? brandName);

  const transitionKey =
    activeNav === "spaces" ? `spaces:${currentSpace?.slug ?? selectedSpaceSlug}` : activeNav;

  const sidebarToggleLabel = sidebarCollapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar");

  function renderSidebarContent(inSheet = false, collapsed = false) {
    const compact = !inSheet && collapsed;
    const displayName = auth?.user.display_name || auth?.user.username || brandName;
    const secondaryLabel = auth?.org.name || (sysInfo?.version ?? "");
    const isAccountSecurityActive = activeNav === "settings" && routeTargetId === "account";

    if (inSheet) {
      return (
        <div className="flex h-full min-w-0 flex-col">
          <div className="tone-no-scrollbar flex-1 space-y-4 overflow-y-auto">
            <nav aria-label={t("nav.ariaLabel")} className="space-y-4">
              <div className="space-y-1">
                <div className="px-2.5 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("nav.group.workspace")}
                </div>
                <div className="space-y-0.5">
                  {workspaceNavItems.map(({ key, label, icon: Icon }) => {
                    const isActive = activeNav === key;
                    return (
                      <ToneButton
                        key={key}
                        variant="ghost"
                        size="md"
                        aria-current={isActive ? "page" : undefined}
                        onClick={() => {
                          navigateTo(key);
                          setMobileNavOpen(false);
                        }}
                        className={toneCn(
                          "min-h-11 w-full justify-start gap-2.5 px-2.5 font-medium",
                          isActive
                            ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-selected)]"
                            : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                        )}
                      >
                        <Icon
                          className={toneCn(
                            "h-4 w-4 shrink-0",
                            isActive ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
                          )}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
                      </ToneButton>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1">
                <div className="px-2.5 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("nav.group.operations")}
                </div>
                <div className="space-y-0.5">
                  {opsNavItems.map(({ key, label, icon: Icon }) => {
                    const isActive =
                      key === "settings"
                        ? activeNav === "settings" && !isAccountSecurityActive
                        : activeNav === key;
                    const badge =
                      key === "approvals" && pendingApprovalsCount > 0
                        ? pendingApprovalsCount
                        : undefined;
                    return (
                      <ToneButton
                        key={key}
                        variant="ghost"
                        size="md"
                        aria-current={isActive ? "page" : undefined}
                        onClick={() => {
                          navigateTo(key);
                          setMobileNavOpen(false);
                        }}
                        className={toneCn(
                          "min-h-11 w-full justify-between gap-2 px-2.5 font-medium",
                          isActive
                            ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-selected)]"
                            : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                        )}
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2.5">
                          <Icon
                            className={toneCn(
                              "h-4 w-4 shrink-0",
                              isActive ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
                            )}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          <span className="min-w-0 truncate text-left">{label}</span>
                        </span>
                        {badge !== undefined ? (
                          <ToneBadge tone="neutral" className="tone-tabular shrink-0">
                            {badge}
                          </ToneBadge>
                        ) : key === "settings" && showL0UpdateDot ? (
                          <span
                            role="status"
                            aria-label={
                              hasSecurityUpdateAlert
                                ? t("update.indicator.securityAria")
                                : t("update.indicator.aria")
                            }
                            className={toneCn(
                              "inline-block h-2 w-2 shrink-0 rounded-full",
                              hasSecurityUpdateAlert
                                ? "bg-[var(--tone-danger)]"
                                : "bg-[var(--tone-accent)]",
                            )}
                          />
                        ) : null}
                      </ToneButton>
                    );
                  })}
                  <ToneButton
                    variant="ghost"
                    size="md"
                    aria-current={isAccountSecurityActive ? "page" : undefined}
                    onClick={() => {
                      navigateTo("settings", { target: "account" });
                      setMobileNavOpen(false);
                    }}
                    className={toneCn(
                      "min-h-11 w-full justify-start gap-2.5 px-2.5 font-medium",
                      isAccountSecurityActive
                        ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-selected)]"
                        : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                    )}
                  >
                    <Shield
                      className={toneCn(
                        "h-4 w-4 shrink-0",
                        isAccountSecurityActive
                          ? "text-[var(--tone-ink)]"
                          : "text-[var(--tone-ink-muted)]",
                      )}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span className="min-w-0 flex-1 truncate text-left">
                      {t("nav.accountSecurity")}
                    </span>
                  </ToneButton>
                </div>
              </div>
            </nav>

            <ToneSeparator />

            <div className="space-y-1">
              <div className="flex items-center justify-between px-2.5">
                <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("nav.vault")}
                </span>
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  className="tone-touch-target min-h-11 min-w-11 -mr-2"
                  onClick={openCreateDialog}
                  aria-label={t("nav.newSpace")}
                >
                  <Plus className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </ToneButton>
              </div>
              {spaces.length > 0 && (
                <div className="space-y-0.5">
                  {spaces.map((space) => {
                    const isSpaceActive = space.slug === selectedSpaceSlug;
                    return (
                      <ToneButton
                        key={space.slug}
                        variant="ghost"
                        size="md"
                        aria-current={isSpaceActive ? "true" : undefined}
                        onClick={() => {
                          const nextNav =
                            activeNav === "settings" ||
                            activeNav === "approvals" ||
                            activeNav === "dashboard"
                              ? "spaces"
                              : activeNav;
                          navigateTo(nextNav, { spaceSlug: space.slug });
                          setMobileNavOpen(false);
                        }}
                        className={toneCn(
                          "min-h-11 w-full justify-start gap-2.5 px-2.5 font-medium",
                          isSpaceActive
                            ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-selected)]"
                            : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                        )}
                      >
                        <FolderKanban
                          className={toneCn(
                            "h-4 w-4 shrink-0",
                            isSpaceActive
                              ? "text-[var(--tone-ink)]"
                              : "text-[var(--tone-ink-muted)]",
                          )}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        <span className="min-w-0 flex-1 truncate text-left">{space.name}</span>
                      </ToneButton>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="mt-3 space-y-2.5 pt-1">
            <ToneSeparator />
            <ToneDropdownMenu
              side="top"
              align="start"
              locale={toneLocale}
              mobileTitle={t("nav.accountMenu")}
              items={accountMenuItems}
              className="w-full"
              trigger={
                <ToneButton
                  variant="ghost"
                  size="md"
                  aria-label={t("nav.accountMenu")}
                  className="min-h-11 h-auto w-full justify-between gap-2 px-2.5 py-2 font-normal"
                >
                  <span className="flex min-w-0 items-center gap-2.5 text-left">
                    <ToneAvatar name={displayName} size="sm" locale={toneLocale} />
                    <span className="min-w-0">
                      <span className="block truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                        {displayName}
                      </span>
                      {secondaryLabel && (
                        <span className="block truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {secondaryLabel}
                        </span>
                      )}
                    </span>
                  </span>
                  <ChevronsUpDown
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              }
            />
          </div>
        </div>
      );
    }

    return (
      <div className="flex h-full flex-col">
        {!inSheet && (
          <div className="mb-4">
            {compact ? (
              <ToneTooltip content={t("nav.goHome", { brand: brandName })} side="right">
                <ToneButton
                  variant="ghost"
                  size="md"
                  onClick={() => navigateTo("hub")}
                  aria-label={t("nav.goHome", { brand: brandName })}
                  className="tone-pressable h-auto w-full justify-center px-0 py-1 font-normal"
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]">
                    <FdbaseMark size={18} animated />
                  </span>
                </ToneButton>
              </ToneTooltip>
            ) : (
              <ToneButton
                variant="ghost"
                size="md"
                onClick={() => navigateTo("hub")}
                aria-label={t("nav.goHome", { brand: brandName })}
                className="tone-pressable h-auto w-full justify-start gap-2.5 px-2 py-1 font-normal"
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]">
                  <FdbaseMark size={18} animated />
                </span>
                <span className="min-w-0 truncate text-[length:var(--tone-text-caption)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                  {brandName}
                </span>
              </ToneButton>
            )}
          </div>
        )}

        <div className="tone-no-scrollbar flex-1 overflow-y-auto">
          {compact ? (
            <ToneSidebarNav
              groups={primaryNavGroups}
              activeId={activeNav}
              onSelect={(id) => {
                navigateTo(id as NavKey);
                setMobileNavOpen(false);
              }}
              collapsed
              ariaLabel={t("nav.ariaLabel")}
              locale={toneLocale}
            />
          ) : (
            <nav aria-label={t("nav.ariaLabel")} className="space-y-4">
              <div className="space-y-1">
                <div className="px-2.5 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("nav.group.workspace")}
                </div>
                <ToneHoverHighlight
                  items={workspaceHighlightItems}
                  activeId={activeNav}
                  showActiveIndicator
                  ariaLabel={t("nav.group.workspace")}
                  onSelect={(id) => {
                    navigateTo(id as NavKey);
                    setMobileNavOpen(false);
                  }}
                />
              </div>

              <div className="space-y-1">
                <div className="px-2.5 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("nav.group.operations")}
                </div>
                <ToneHoverHighlight
                  items={opsHighlightItems}
                  activeId={isAccountSecurityActive ? "" : activeNav}
                  showActiveIndicator
                  ariaLabel={t("nav.group.operations")}
                  onSelect={(id) => {
                    navigateTo(id as NavKey);
                    setMobileNavOpen(false);
                  }}
                />
              </div>
            </nav>
          )}

          <ToneSeparator className="my-3.5" />

          <div>
            {compact ? (
              <div className="mb-1.5 flex justify-center">
                <ToneTooltip content={t("nav.newSpace")} side="right">
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    className="tone-touch-target tone-pressable"
                    onClick={openCreateDialog}
                    aria-label={t("nav.newSpace")}
                  >
                    <Plus
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneButton>
                </ToneTooltip>
              </div>
            ) : (
              <div className="mb-1.5 flex items-center justify-between px-2">
                <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("nav.vault")}
                </span>
                <ToneTooltip content={t("nav.newSpace")} side="right">
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    className="tone-touch-target tone-pressable"
                    onClick={openCreateDialog}
                    aria-label={t("nav.newSpace")}
                  >
                    <Plus
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneButton>
                </ToneTooltip>
              </div>
            )}

            {spaces.length > 0 &&
              (compact ? (
                <ToneSidebarNav
                  groups={spaceNavGroups}
                  activeId={selectedSpaceSlug}
                  onSelect={(slug) => {
                    const nextNav =
                      activeNav === "settings" ||
                      activeNav === "approvals" ||
                      activeNav === "dashboard"
                        ? "spaces"
                        : activeNav;
                    navigateTo(nextNav, { spaceSlug: slug });
                    setMobileNavOpen(false);
                  }}
                  collapsed
                  ariaLabel={t("nav.vault")}
                  locale={toneLocale}
                />
              ) : (
                <ToneHoverHighlight
                  items={spaceHighlightItems}
                  activeId={selectedSpaceSlug}
                  showActiveIndicator
                  ariaLabel={t("nav.vault")}
                  onSelect={(slug) => {
                    const nextNav =
                      activeNav === "settings" ||
                      activeNav === "approvals" ||
                      activeNav === "dashboard"
                        ? "spaces"
                        : activeNav;
                    navigateTo(nextNav, { spaceSlug: slug });
                    setMobileNavOpen(false);
                  }}
                />
              ))}
          </div>
        </div>

        {/* Slim Bottom Account & Preferences Popover */}
        <div className="mt-3 space-y-2.5">
          <ToneSeparator />
          <ToneDropdownMenu
            side="top"
            align="start"
            locale={toneLocale}
            mobileTitle={t("nav.accountMenu")}
            items={accountMenuItems}
            className="w-full"
            trigger={
              <ToneButton
                variant="ghost"
                size="md"
                aria-label={t("nav.accountMenu")}
                className={toneCn(
                  "h-auto w-full py-1.5 font-normal",
                  compact ? "justify-center px-0" : "justify-between gap-2 px-2",
                )}
              >
                <span className="flex min-w-0 items-center gap-2.5 text-left">
                  <ToneAvatar name={displayName} size="sm" locale={toneLocale} />
                  {!compact && (
                    <span className="min-w-0">
                      <span className="block truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                        {displayName}
                      </span>
                      {secondaryLabel && (
                        <span className="block truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {secondaryLabel}
                        </span>
                      )}
                    </span>
                  )}
                </span>
                {!compact && (
                  <ChevronsUpDown
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                )}
              </ToneButton>
            }
          />
          {!compact && appVersionDisplay && (
            <div className="flex items-center justify-between px-2 pt-0.5">
              {canReadSystemInfo ? (
                <button
                  type="button"
                  onClick={() => {
                    navigateTo("settings", { target: "version" });
                    setMobileNavOpen(false);
                  }}
                  title={t("update.footer.versionTooltip")}
                  className="tone-focus inline-flex items-center gap-1.5 rounded-[var(--tone-radius-sm)] font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:text-[var(--tone-ink)]"
                >
                  <span className="tone-tabular">v{appVersionDisplay}</span>
                  {showL0UpdateDot && (
                    <span
                      aria-hidden="true"
                      className={toneCn(
                        "inline-block h-1.5 w-1.5 rounded-full",
                        hasSecurityUpdateAlert
                          ? "bg-[var(--tone-danger)]"
                          : "bg-[var(--tone-accent)]",
                      )}
                    />
                  )}
                </button>
              ) : (
                <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  v{appVersionDisplay}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  const showHeaderSpaceContext =
    spaces.length > 1 &&
    (activeNav === "projects" ||
      activeNav === "tables" ||
      activeNav === "meetings" ||
      activeNav === "workflows" ||
      activeNav === "dev_studio");

  const isFullHeightView = activeNav === "hub";
  const contentContainerClass =
    activeNav === "settings"
      ? "mx-auto w-full max-w-[1360px]"
      : isFullHeightView
        ? "mx-auto flex min-h-0 flex-1 w-full max-w-[1760px] flex-col"
        : "mx-auto w-full max-w-[1760px]";

  return (
    <div
      data-tone-density="default"
      className={toneCn(
        "flex min-h-dvh bg-[var(--tone-bg)] text-[var(--tone-ink)] lg:h-dvh lg:overflow-hidden",
        isFullHeightView && "h-dvh overflow-hidden",
      )}
    >
      <aside
        className={toneCn(
          "tone-vt-persist-sidebar hidden shrink-0 border-r border-[var(--tone-border)] bg-[var(--tone-bg-sidebar)] pb-3.5 lg:flex lg:h-full lg:flex-col",
          macDesktop ? "pt-10" : "pt-3.5",
          sidebarCollapsed ? "w-[68px] px-2" : "w-60 px-3",
        )}
      >
        {renderSidebarContent(false, sidebarCollapsed)}
      </aside>

      <ToneSheet
        open={mobileNavOpen}
        onClose={() => setMobileNavOpen(false)}
        side="left"
        size="sm"
        title={brandName}
        locale={toneLocale}
        className="max-w-[min(86vw,320px)]"
      >
        {renderSidebarContent(true, false)}
      </ToneSheet>

      <div
        className={toneCn(
          "flex min-w-0 flex-1 flex-col lg:h-dvh lg:overflow-hidden",
          isFullHeightView && "h-dvh overflow-hidden",
        )}
      >
        {/* Mobile & Tablet Sticky App Bar (< lg) */}
        <ToneMobileHeader
          title={headerTitle}
          subtitle={showHeaderSpaceContext && currentSpace ? currentSpace.name : undefined}
          align="left"
          sticky
          bordered
          safeTop
          persistViewTransition
          locale={toneLocale}
          className={toneCn("lg:hidden", macDesktop && "desktop-drag-region pl-[76px]")}
          left={
            <ToneButton
              variant="ghost"
              size="icon-lg"
              className="tone-touch-target -ml-1.5 min-h-11 min-w-11 shrink-0"
              onClick={() => setMobileNavOpen(true)}
              aria-label={t("common.openMenu")}
            >
              <Menu
                className="h-[18px] w-[18px]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          }
          right={
            <ToneButton
              variant="ghost"
              size="icon-lg"
              className="tone-touch-target -mr-1.5 min-h-11 min-w-11 shrink-0"
              onClick={openPalette}
              aria-label={t("nav.searchShortcut")}
            >
              <Search
                className="h-[18px] w-[18px]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          }
        />

        {/* Desktop Compact Top Bar (>= lg) — avoid duplicating TonePageHeader H1 on sub-pages */}
        <header
          className={toneCn(
            "hidden h-12 shrink-0 items-center justify-between gap-4 border-b border-[var(--tone-border)] bg-[var(--tone-bg)] px-5 lg:flex xl:px-6",
            inDesktop && "desktop-drag-region",
          )}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <ToneTooltip content={sidebarToggleLabel} side="bottom">
              <ToneButton
                variant="ghost"
                size="icon-sm"
                onClick={toggleSidebarCollapsed}
                aria-label={sidebarToggleLabel}
              >
                {sidebarCollapsed ? (
                  <PanelLeftOpen
                    className="h-4 w-4"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ) : (
                  <PanelLeftClose
                    className="h-4 w-4"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                )}
              </ToneButton>
            </ToneTooltip>
            {activeNav === "hub" && (
              <>
                <h1 className="truncate text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                  {headerTitle}
                </h1>
                {demoMode && <ToneBadge tone="warning">{t("common.demoMode")}</ToneBadge>}
              </>
            )}
            {showHeaderSpaceContext && currentSpace && (
              <ToneDropdownMenu
                side="bottom"
                align="start"
                locale={toneLocale}
                mobileTitle={t("nav.switchSpace")}
                items={spaceSwitchMenuItems}
                trigger={
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    aria-label={t("nav.switchSpace")}
                    className="max-w-[220px] gap-1.5 font-normal text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                  >
                    <FolderKanban
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      aria-hidden="true"
                    />
                    <span className="truncate">{currentSpace.name}</span>
                    <ChevronsUpDown
                      className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      aria-hidden="true"
                    />
                  </ToneButton>
                }
              />
            )}
          </div>

          <div className="flex items-center gap-2">
            {inDesktop && !hasTopChrome && (
              <ToneDropdownMenu
                side="bottom"
                align="end"
                locale={toneLocale}
                mobileTitle={t("desktop.switchServer")}
                items={desktopServerMenuItems}
                trigger={
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    aria-label={t("desktop.switchServer")}
                    className="desktop-no-drag max-w-[200px] gap-1.5 font-normal text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                  >
                    <Server
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      aria-hidden="true"
                    />
                    <span className="truncate">
                      {desktopAppInfo?.serverAlias ||
                        desktopServer?.alias ||
                        desktopServer?.brandName ||
                        desktopServer?.name ||
                        t("desktop.switchServer")}
                    </span>
                    <ChevronsUpDown
                      className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      aria-hidden="true"
                    />
                  </ToneButton>
                }
              />
            )}
            <ToneButton
              variant="secondary"
              size="sm"
              onClick={openPalette}
              aria-label={t("nav.searchShortcut")}
              className="tone-pressable w-56 justify-between px-2.5 font-normal text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
            >
              <span className="flex min-w-0 items-center gap-2">
                <Search
                  className="h-3.5 w-3.5 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="truncate">{t("nav.searchShortcut")}</span>
              </span>
              <ToneKbd>{isApplePlatform ? "⌘K" : "Ctrl+K"}</ToneKbd>
            </ToneButton>
          </div>
        </header>

        {apiError && !(activeNav === "spaces" && !currentSpace && workspaceLoaded) && (
          <ToneBanner
            tone="warning"
            locale={toneLocale}
            title={t("nav.disconnectedTitle")}
            dismissible
            onDismiss={() => setApiError(null)}
            className="border-t-0"
            action={
              <ToneButton
                variant="secondary"
                size="xs"
                loading={retryingWorkspace}
                onClick={() => void refreshWorkspace()}
              >
                <RefreshCw
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("nav.retryConnect")}
              </ToneButton>
            }
          >
            {t("nav.disconnected", { error: apiError })}
          </ToneBanner>
        )}

        {showL2SecurityBanner && updateStatus && (
          <ToneBanner
            tone="destructive"
            variant="accent"
            locale={toneLocale}
            className="border-t-0"
            title={
              updateStatus.current_yanked
                ? t("update.banner.yankedTitle", {
                    version: updateStatus.current_version.replace(/^v/i, ""),
                  })
                : t("update.banner.cveTitle", {
                    version: (updateStatus.latest_version || updateStatus.current_version).replace(
                      /^v/i,
                      "",
                    ),
                  })
            }
            action={
              <div className="flex flex-wrap items-center gap-2">
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() => navigateTo("settings", { target: "version" })}
                >
                  {t("update.banner.viewDetails")}
                </ToneButton>
                <ToneButton
                  variant="ghost"
                  size="xs"
                  loading={deferringSecurityBanner}
                  onClick={() => void handleDeferSecurityBanner()}
                >
                  {t("update.banner.defer24h")}
                </ToneButton>
              </div>
            }
          >
            {updateStatus.current_yanked
              ? updateStatus.yank_reason?.trim()
                ? t("update.banner.yankedDesc", { reason: updateStatus.yank_reason.trim() })
                : t("update.banner.yankedDescDefault")
              : t("update.banner.cveDesc", {
                  advisories: (updateStatus.advisories ?? [])
                    .filter(isImmediateSecurityAdvisory)
                    .map((a) => a.cve || a.id)
                    .filter(Boolean)
                    .join(", "),
                })}
          </ToneBanner>
        )}

        <main
          className={toneCn(
            "tone-scrollbar flex-1 px-3.5 pt-3 sm:px-5 lg:px-5 lg:py-4 xl:px-6",
            isFullHeightView
              ? "flex min-h-0 flex-col overflow-hidden pb-[calc(5rem+var(--tone-safe-bottom))] md:pb-4"
              : "overflow-y-auto pb-[calc(5.25rem+var(--tone-safe-bottom))] md:pb-6",
          )}
        >
          <div className={contentContainerClass}>
            {(activeNav === "spaces" || activeNav === "tables") && (
              <div className="mb-3 flex justify-center md:hidden">
                <ToneSegmentedControl
                  aria-label={t("nav.mobile.vaultAndTables")}
                  size="sm"
                  options={mobileVaultTableOptions}
                  value={activeNav}
                  onChange={(next) => navigateTo(next)}
                />
              </div>
            )}

            <TonePageTransition
              transitionKey={transitionKey}
              kind="sibling"
              spring="fluid"
              className={toneCn("tone-vt-main", isFullHeightView && "flex min-h-0 flex-1 flex-col")}
            >
              <ErrorBoundary
                resetKey={transitionKey}
                title={t("errorBoundary.title")}
                description={t("errorBoundary.desc")}
                retryLabel={t("errorBoundary.retry")}
                homeLabel={t("errorBoundary.goHome")}
                locale={toneLocale}
                onGoHome={() => navigateTo("hub")}
              >
                <Suspense fallback={<ViewSkeleton />}>
                  {activeNav === "hub" && (
                    <HubView
                      spaces={spaces}
                      selectedSpaceSlug={selectedSpaceSlug}
                      onSelectSpace={(slug) => navigateTo("hub", { spaceSlug: slug })}
                      sysInfo={sysInfo}
                      demoMode={demoMode}
                      onOpenSettings={() => navigateTo("settings")}
                      onAuthRevoked={handleAuthRevoked}
                      onNavigateUri={handleNavigateUri}
                      initialConversationId={routeTargetId}
                      onInitialConversationHandled={() => setRouteTargetId(null)}
                      initialPrompt={routeQuery?.prompt ?? null}
                      initialProjectId={routeQuery?.project ?? routeQuery?.project_id ?? null}
                      onInitialRouteQueryHandled={() => setRouteQuery(null)}
                      newChatTrigger={newChatCounter}
                      onActiveConversationChange={(convId) => {
                        syncHash(
                          {
                            nav: "hub",
                            spaceSlug: selectedSpaceSlug,
                            target: convId ?? undefined,
                          },
                          { replace: true },
                        );
                      }}
                    />
                  )}

                  {activeNav === "dashboard" && (
                    <DashboardView
                      spaces={spaces}
                      baseCurrencyFallback={auth?.org.base_currency || "USD"}
                      onGoToApprovals={() => navigateTo("approvals")}
                      onNavigateUri={handleNavigateUri}
                    />
                  )}

                  {activeNav === "spaces" &&
                    (currentSpace ? (
                      <SpacesView
                        key={currentSpace.slug}
                        space={currentSpace}
                        currentUserId={auth?.user?.id}
                        initialFilePath={vaultTargetFile}
                        initialTab={routeQuery?.tab ?? null}
                        onInitialFileHandled={() => setVaultTargetFile(null)}
                        onInitialTabHandled={() => setRouteQuery(null)}
                        onStartAgentInSpace={(slug) => {
                          navigateTo("hub", { spaceSlug: slug });
                        }}
                        onNavigateUri={handleNavigateUri}
                      />
                    ) : !workspaceLoaded ? (
                      <ViewSkeleton />
                    ) : apiError ? (
                      <div className="mx-auto my-8 max-w-lg">
                        <ToneStatusView
                          status="offline"
                          locale={toneLocale}
                          title={t("nav.disconnectedTitle")}
                          description={t("nav.disconnected", { error: apiError })}
                          primaryAction={{
                            label: t("nav.retryConnect"),
                            onClick: () => void refreshWorkspace(),
                            icon: (
                              <RefreshCw
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            ),
                          }}
                        />
                      </div>
                    ) : (
                      <div className="mx-auto my-8 max-w-lg">
                        <ToneStatusView
                          status="empty"
                          locale={toneLocale}
                          title={t("space.emptyTitle")}
                          description={t("space.emptyDesc")}
                          primaryAction={{
                            label: t("nav.newSpace"),
                            onClick: openCreateDialog,
                            icon: (
                              <Plus
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            ),
                          }}
                        />
                      </div>
                    ))}

                  {activeNav === "projects" && (
                    <ProjectsView
                      spaces={spaces}
                      selectedSpaceSlug={selectedSpaceSlug}
                      currentUserId={auth?.user?.id}
                      onSelectSpace={(slug) => navigateTo("projects", { spaceSlug: slug })}
                      onNavigateUri={handleNavigateUri}
                      initialTargetId={routeTargetId ?? undefined}
                      onInitialTargetHandled={() => setRouteTargetId(null)}
                      onSelectedProjectChange={(projectId) => {
                        syncHash(
                          {
                            nav: "projects",
                            spaceSlug: selectedSpaceSlug,
                            target: projectId ?? undefined,
                          },
                          { replace: true },
                        );
                      }}
                    />
                  )}

                  {activeNav === "meetings" && (
                    <MeetingsView
                      spaces={spaces}
                      selectedSpaceSlug={selectedSpaceSlug}
                      currentUserId={auth?.user?.id}
                      onSelectSpace={setSelectedSpaceSlug}
                      onNavigateUri={handleNavigateUri}
                      initialTargetId={routeTargetId ?? routeQuery?.id ?? undefined}
                      initialTimestamp={routeQuery?.t ?? routeQuery?.timestamp}
                    />
                  )}

                  {activeNav === "tables" && (
                    <TablesView
                      spaces={spaces}
                      selectedSpaceSlug={selectedSpaceSlug}
                      currentUserId={auth?.user?.id}
                      onSelectSpace={setSelectedSpaceSlug}
                      onOpenSourceFile={(slug, relPath) => {
                        navigateTo("spaces", { spaceSlug: slug, target: relPath });
                      }}
                      onSampleInstalled={refreshPendingApprovals}
                      onNavigateUri={handleNavigateUri}
                      initialTargetId={routeTargetId ?? undefined}
                      initialRecordId={routeSubTarget ?? undefined}
                    />
                  )}

                  {activeNav === "approvals" && (
                    <ApprovalsView
                      spaces={spaces}
                      selectedSpaceSlug={selectedSpaceSlug}
                      currentUserId={auth?.user?.id}
                      onApprovalsChanged={refreshPendingApprovals}
                      onGoToTables={() => navigateTo("tables")}
                      onNavigateUri={handleNavigateUri}
                      initialTargetId={routeTargetId ?? undefined}
                    />
                  )}

                  {activeNav === "workflows" && (
                    <WorkflowsView
                      spaces={spaces}
                      selectedSpaceSlug={selectedSpaceSlug}
                      onSelectSpace={setSelectedSpaceSlug}
                      onApprovalsChanged={refreshPendingApprovals}
                      onNavigateUri={handleNavigateUri}
                      initialTargetId={routeTargetId ?? undefined}
                    />
                  )}

                  {activeNav === "dev_studio" && (
                    <DevStudioView
                      spaces={spaces}
                      selectedSpaceSlug={selectedSpaceSlug}
                      onSelectSpace={setSelectedSpaceSlug}
                      onWorkspaceChanged={handleWorkspaceChanged}
                      onNavigateUri={handleNavigateUri}
                      initialTargetId={routeTargetId ?? undefined}
                    />
                  )}

                  {activeNav === "settings" && (
                    <SettingsView
                      auth={auth}
                      authDisabled={authDisabled}
                      spaces={spaces}
                      updateStatus={canReadSystemInfo ? updateStatus : null}
                      onUpdateStatusChange={setUpdateStatus}
                      onSignOut={handleSettingsSignOut}
                      onProvidersChanged={handleProvidersChanged}
                      onOrgUpdated={handleOrgUpdated}
                      onUserUpdated={handleUserUpdated}
                      onNavigateUri={handleNavigateUri}
                      initialTargetId={routeTargetId ?? undefined}
                      initialTabQuery={routeQuery?.tab}
                    />
                  )}
                </Suspense>
              </ErrorBoundary>
            </TonePageTransition>
          </div>
        </main>

        {/* Mobile-First PWA Bottom 5-Tab Thumb Dock (< 768px) */}
        <ToneBottomTabBar
          items={mobileBottomTabItems}
          activeId={
            mobileCaptureOpen
              ? "capture"
              : activeNav === "spaces" || activeNav === "tables"
                ? "vault"
                : activeNav
          }
          onChange={(id) => {
            if (id === "capture") {
              openMobileCapture();
            } else if (id === "vault") {
              if (activeNav !== "spaces" && activeNav !== "tables") {
                navigateTo(lastVaultNav);
              }
            } else {
              navigateTo(id as NavKey);
            }
          }}
          position="fixed"
          ariaLabel={t("nav.mobile.ariaLabel")}
          locale={toneLocale}
          className="md:hidden"
        />
      </div>

      {paletteMounted && (
        <Suspense fallback={null}>
          <CommandPalette
            open={paletteOpen}
            onClose={() => setPaletteOpen(false)}
            triggerSource={paletteTriggerSource}
            spaces={spaces}
            selectedSpaceSlug={selectedSpaceSlug}
            onNavigateNav={(nav) => navigateTo(nav)}
            onSelectSpace={(slug) => navigateTo("spaces", { spaceSlug: slug })}
            onNavigateUri={handleNavigateUri}
            onCreateSpace={openCreateDialog}
            onNewChat={() => {
              setNewChatCounter((n) => n + 1);
              navigateTo("hub", { target: null });
            }}
            onCycleTheme={cycleColorMode}
            onToggleLocale={toggleLocale}
            onOpenShortcuts={openShortcuts}
          />
        </Suspense>
      )}

      {shortcutsMounted && (
        <Suspense fallback={null}>
          <ToneShortcutSheet
            open={shortcutsOpen}
            onClose={() => setShortcutsOpen(false)}
            extraShortcuts={globalShortcuts}
            locale={toneLocale}
          />
        </Suspense>
      )}

      {mobileCaptureMounted && (
        <Suspense fallback={null}>
          <MobileCaptureSheet
            open={mobileCaptureOpen}
            onClose={() => setMobileCaptureOpen(false)}
            spaces={spaces}
            selectedSpaceSlug={selectedSpaceSlug}
            onSelectSpace={setSelectedSpaceSlug}
            onOpenVault={(slug) => {
              navigateTo("spaces", { spaceSlug: slug });
            }}
            onOpenHub={(slug) => {
              navigateTo("hub", { spaceSlug: slug });
            }}
            onOpenMeeting={(slug, meetingId) => {
              navigateTo("meetings", { spaceSlug: slug, target: meetingId });
            }}
          />
        </Suspense>
      )}

      <ToneDialog
        open={createOpen}
        onClose={() => {
          if (!creatingSpace) setCreateOpen(false);
        }}
        closeDisabled={creatingSpace}
        title={t("space.dialog.title")}
        locale={toneLocale}
        maxWidth="md"
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingSpace}
              onClick={() => setCreateOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingSpace}
              onClick={() => void handleCreateSpace()}
            >
              {t("space.dialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {createError && (
            <ToneAlert
              tone="destructive"
              title={t("space.dialog.createFailed")}
              locale={toneLocale}
              dismissible
              onDismiss={() => setCreateError(null)}
            >
              {createError}
            </ToneAlert>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField
              htmlFor="space-slug"
              label={t("space.dialog.slug")}
              required
              invalid={Boolean(createError && !newSlug.trim())}
            >
              <ToneInput
                id="space-slug"
                value={newSlug}
                onChange={(e) => {
                  setNewSlug(e.target.value);
                  if (createError) setCreateError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) {
                    e.preventDefault();
                    void handleCreateSpace();
                  }
                }}
                placeholder={t("space.dialog.slugPlaceholder")}
                className="font-mono"
                error={Boolean(createError && !newSlug.trim())}
              />
            </ToneField>

            <ToneField
              htmlFor="space-name"
              label={t("space.dialog.name")}
              required
              invalid={Boolean(createError && !newName.trim())}
            >
              <ToneInput
                id="space-name"
                value={newName}
                onChange={(e) => {
                  setNewName(e.target.value);
                  if (createError) setCreateError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) {
                    e.preventDefault();
                    void handleCreateSpace();
                  }
                }}
                placeholder={t("space.dialog.namePlaceholder")}
                error={Boolean(createError && !newName.trim())}
              />
            </ToneField>
          </div>

          <ToneField htmlFor="space-kind" label={t("space.dialog.kind")}>
            <ToneSelect
              id="space-kind"
              value={newKind}
              onValueChange={(val) => setNewKind(val as SpaceKind)}
              options={spaceKindOptions}
              aria-label={t("space.dialog.kind")}
            />
          </ToneField>

          <ToneField
            htmlFor="space-desc"
            label={t("space.dialog.desc")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="space-desc"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  void handleCreateSpace();
                }
              }}
              placeholder={t("space.dialog.descPlaceholder")}
            />
          </ToneField>
        </div>
      </ToneDialog>
    </div>
  );
}
