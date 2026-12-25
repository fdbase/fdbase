import {
  Blocks,
  Camera,
  FolderKanban,
  Globe,
  Keyboard,
  LogOut,
  Monitor,
  Moon,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  Sun,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";

import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ToneBottomTabBar, type ToneBottomTabItem } from "@/components/tone/bottom-tab-bar";
import type { ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { TonePageTransition } from "@/components/ui/page-transition";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import type { AppLocale } from "@/lib/brand";
import type { DesktopAppInfo, DesktopServerSummary } from "@/lib/desktop-bridge";
import { useI18n } from "@/lib/i18n";
import type { NavKey } from "@/lib/navigation";
import type { ColorModePreference } from "@/lib/theme";
import { toneCn } from "@/lib/tone-cn";
import { ensureBuiltinShellPlugins, resolveSlotLabel } from "@/shell/builtin-plugins";
import {
  type ShellNavBadgeContext,
  type ShellViewRenderContext,
  resolveActiveRemoteSlot,
  shellPluginRegistry,
} from "@/shell/plugin-registry";
import { ShellResourceDrawerHost } from "@/shell/ResourceDrawerHost";
import { ShellHeader } from "@/shell/ShellHeader";
import { ShellSidebar } from "@/shell/ShellSidebar";
import { ShellViewHost } from "@/shell/ShellViewHost";

const LazyFeedbackModal = lazy(() =>
  import("@/components/feedback/FeedbackModal").then((m) => ({ default: m.FeedbackModal })),
);
import {
  ShellCompatContextBridge,
  useHasShellContext,
  useShellAuth,
  useShellCapabilities,
  useShellNavigation,
  useShellSpace,
  useVisibleShellSlots,
} from "@/shell/shell-hooks";
import type { SpaceSummary } from "@/types";

// Register all first-party modules via the exact same ShellPluginRegistry API as third-party plugins
ensureBuiltinShellPlugins(shellPluginRegistry);

const CommandPalette = lazy(() =>
  import("@/components/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const MobileCaptureSheet = lazy(() =>
  import("@/components/MobileCaptureSheet").then((m) => ({ default: m.MobileCaptureSheet })),
);
const ToneShortcutSheet = lazy(() =>
  import("@/components/tone/shortcut-sheet").then((m) => ({ default: m.ToneShortcutSheet })),
);
const CreateSpaceDialog = lazy(() =>
  import("@/shell/CreateSpaceDialog").then((m) => ({ default: m.CreateSpaceDialog })),
);
const LazyToneSheet = lazy(() =>
  import("@/components/ui/sheet").then((m) => ({ default: m.ToneSheet })),
);

export interface ShellWorkspaceProps {
  retryingWorkspace: boolean;
  appVersionDisplay: string;
  showL2SecurityBanner: boolean;
  deferringSecurityBanner: boolean;
  badgeContext: ShellNavBadgeContext;
  inDesktop: boolean;
  hasTopChrome: boolean;
  macDesktop: boolean;
  isApplePlatform: boolean;
  desktopAppInfo: DesktopAppInfo | null;
  desktopServer: DesktopServerSummary | null;
  sidebarCollapsed: boolean;
  lastVaultNav: "spaces" | "tables";
  mobileCaptureMounted: boolean;
  paletteMounted: boolean;
  paletteTriggerSource: "keyboard" | "pointer";
  shortcutsMounted: boolean;
  colorMode: ColorModePreference;
  onSetColorMode: (mode: ColorModePreference) => void;
  onCycleColorMode: () => void;
  onSetMobileCaptureOpen: (open: boolean) => void;
  onSetPaletteOpen: (open: boolean) => void;
  onSetShortcutsOpen: (open: boolean) => void;
  onSetCreateOpen: (open: boolean) => void;
  onSpaceCreated: (space: SpaceSummary) => Promise<void>;
  onToggleSidebarCollapsed: () => void;
  onDismissApiError: () => void;
  onDeferSecurityBanner: () => void;
  onOpenDesktopServerLauncher: () => void;
  onOpenDesktopPreferences: () => void;
  onSignOut: () => Promise<void>;
  onNewChat: () => void;
  /** Optional standalone bridge context kept for isolated SSR/unit test harnesses. */
  viewRenderContext?: ShellViewRenderContext;
}

const NOOP = () => {};

function ShellWorkspaceInner(props: ShellWorkspaceProps) {
  const {
    retryingWorkspace,
    appVersionDisplay,
    showL2SecurityBanner,
    deferringSecurityBanner,
    badgeContext,
    inDesktop,
    hasTopChrome,
    macDesktop,
    isApplePlatform,
    desktopAppInfo,
    desktopServer,
    sidebarCollapsed,
    lastVaultNav,
    mobileCaptureMounted,
    paletteMounted,
    paletteTriggerSource,
    shortcutsMounted,
    colorMode,
    onSetColorMode,
    onCycleColorMode,
    onSetMobileCaptureOpen,
    onSetPaletteOpen,
    onSetShortcutsOpen,
    onSetCreateOpen,
    onSpaceCreated,
    onToggleSidebarCollapsed,
    onDismissApiError,
    onDeferSecurityBanner,
    onOpenDesktopServerLauncher,
    onOpenDesktopPreferences,
    onSignOut,
    onNewChat,
  } = props;

  const authSlice = useShellAuth();
  const spaceSlice = useShellSpace();
  const navSlice = useShellNavigation();

  const { auth, authDisabled, sysInfo, canReadSystemInfo, updateStatus, demoMode } = authSlice;
  const {
    spaces,
    currentSpace,
    selectedSpaceSlug,
    workspaceLoaded,
    apiError,
    setSelectedSpaceSlug: onSelectSpaceSlug,
    onOpenCreateSpace: onOpenCreateDialog,
    onRefreshWorkspace: refreshWorkspace,
  } = spaceSlice;
  const handleRetryWorkspace = useCallback(() => {
    void refreshWorkspace();
  }, [refreshWorkspace]);

  const effectiveNav = navSlice.activeNav;
  const {
    routeTargetId,
    mobileNavOpen,
    mobileCaptureOpen,
    paletteOpen,
    shortcutsOpen,
    createSpaceOpen: createOpen,
    navigateTo: onNavigateTo,
    onNavigateUri,
  } = navSlice;
  const onSetMobileNavOpen = navSlice.onSetMobileNavOpen ?? NOOP;
  const onOpenMobileCapture = navSlice.onOpenMobileCapture ?? NOOP;
  const onOpenPalette = navSlice.onOpenPalette ?? NOOP;
  const onOpenShortcuts = navSlice.onOpenShortcuts ?? NOOP;

  const { locale, toneLocale, setLocale, toggleLocale, brandName, t } = useI18n();
  const shellCapabilities = useShellCapabilities();
  const workspaceSlots = useVisibleShellSlots("nav.workspace");
  const opsSlots = useVisibleShellSlots("nav.operations");
  const visibleRouteSlots = useVisibleShellSlots("view.route");

  const mobileBottomTabItems = useMemo<ReadonlyArray<ToneBottomTabItem>>(() => {
    const items: ToneBottomTabItem[] = [];
    const seen = new Set<string>();
    const allSlots = [...workspaceSlots, ...opsSlots];
    const findSlot = (navKey: string) => allSlots.find((s) => s.navKey === navKey);
    const pushSlotTab = (navKey: string, badge?: number) => {
      if (seen.has(navKey) || items.length >= 5) return;
      const slot = findSlot(navKey);
      if (!slot) return;
      const Icon = slot.iconComponent ?? Blocks;
      const label = slot.mobileLabelKey
        ? t(slot.mobileLabelKey)
        : resolveSlotLabel(slot, locale, t);
      seen.add(navKey);
      items.push({
        id: navKey,
        label,
        icon: <Icon className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        ...(badge !== undefined ? { badge } : {}),
      });
    };

    if (shellCapabilities.isNavEnabled("hub")) {
      pushSlotTab("hub");
    }
    if (shellCapabilities.isNavEnabled("ontology")) {
      pushSlotTab("ontology");
    }
    if (shellCapabilities.isNavEnabled("calendar")) {
      pushSlotTab("calendar");
    }
    if (shellCapabilities.isNavEnabled("approvals")) {
      pushSlotTab(
        "approvals",
        badgeContext.pendingApprovalsCount > 0 ? badgeContext.pendingApprovalsCount : undefined,
      );
    }
    if (
      items.length < 5 &&
      (shellCapabilities.isNavEnabled("spaces") || shellCapabilities.isNavEnabled("tables"))
    ) {
      const vaultSlot = findSlot("spaces") ?? findSlot("tables");
      const VaultIcon = vaultSlot?.iconComponent ?? FolderKanban;
      seen.add("vault");
      items.push({
        id: "vault",
        label: t("nav.mobile.vaultAndTables"),
        icon: <VaultIcon className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      });
    }
    if (
      items.length < 5 &&
      (shellCapabilities.isNavEnabled("hub") || shellCapabilities.isNavEnabled("meetings"))
    ) {
      seen.add("capture");
      items.push({
        id: "capture",
        label: t("nav.mobile.capture"),
        icon: <Camera className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      });
    }
    if (shellCapabilities.isNavEnabled("dashboard")) {
      pushSlotTab("dashboard");
    }
    if (!shellCapabilities.isNavEnabled("hub") && shellCapabilities.isNavEnabled("settings")) {
      pushSlotTab("settings");
    }
    return items;
  }, [badgeContext.pendingApprovalsCount, locale, opsSlots, shellCapabilities, t, workspaceSlots]);

  const mobileVaultTableOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"spaces" | "tables">>>(
    () =>
      (
        [
          { value: "spaces", label: t("nav.vault") },
          { value: "tables", label: t("nav.tables") },
        ] as const
      ).filter((opt) => shellCapabilities.isNavEnabled(opt.value)),
    [shellCapabilities, t],
  );

  const globalShortcuts = useMemo(() => {
    const generalGroup = t("shortcuts.group.global");
    const hubGroup = t("nav.hub");
    const approvalsGroup = t("nav.approvals");
    const editorGroup = t("shortcuts.group.editing");
    const items = [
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
      { id: "global-escape", keys: "esc", label: t("shortcuts.closeDialog"), group: generalGroup },
    ];
    if (shellCapabilities.isNavEnabled("hub")) {
      items.push(
        { id: "hub-send", keys: "enter", label: t("shortcuts.hubSend"), group: hubGroup },
        {
          id: "hub-newline",
          keys: "shift+enter",
          label: t("shortcuts.hubNewline"),
          group: hubGroup,
        },
        { id: "hub-slash-mode", keys: "/", label: t("shortcuts.hubSlash"), group: hubGroup },
        { id: "hub-at-file", keys: "@", label: t("shortcuts.hubAt"), group: hubGroup },
      );
    }
    if (shellCapabilities.isNavEnabled("approvals")) {
      items.push(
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
      );
    }
    if (
      shellCapabilities.isNavEnabled("spaces") ||
      shellCapabilities.isNavEnabled("tables") ||
      shellCapabilities.isNavEnabled("ontology")
    ) {
      items.push(
        {
          id: "editor-submit",
          keys: "mod+enter",
          label: t("shortcuts.editorSubmit"),
          group: editorGroup,
        },
        { id: "editor-save", keys: "mod+s", label: t("shortcuts.editorSave"), group: editorGroup },
      );
    }
    return items;
  }, [shellCapabilities, t]);

  const spaceSwitchMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        type: "radio-group",
        id: "active-space-switcher",
        label: t("nav.switchSpace"),
        value: selectedSpaceSlug,
        onValueChange: (slug) => {
          onNavigateTo(effectiveNav, { spaceSlug: slug });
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
    [effectiveNav, onNavigateTo, selectedSpaceSlug, spaces, t],
  );

  const accountMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(() => {
    const items: ToneDropdownMenuItem[] = [
      {
        type: "radio-group",
        id: "appearance",
        label: t("common.appearance"),
        value: colorMode,
        onValueChange: (val) => onSetColorMode(val as ColorModePreference),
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
          onNavigateTo("settings", { target: "account" });
          onSetMobileNavOpen(false);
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
          onOpenShortcuts();
          onSetMobileNavOpen(false);
        },
      },
      {
        id: "settings",
        label: t("nav.settings"),
        icon: (
          <Settings className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => {
          onNavigateTo("settings");
          onSetMobileNavOpen(false);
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
          onSelect: () => void onSignOut(),
        },
      );
    }

    return items;
  }, [
    auth,
    authDisabled,
    colorMode,
    locale,
    onNavigateTo,
    onOpenShortcuts,
    onSetColorMode,
    onSetMobileNavOpen,
    onSignOut,
    setLocale,
    t,
  ]);

  const desktopServerMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        id: "switch-server",
        label: t("desktop.switchServer"),
        icon: <Server className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        onSelect: onOpenDesktopServerLauncher,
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
        onSelect: onOpenDesktopPreferences,
      },
    ],
    [onOpenDesktopPreferences, onOpenDesktopServerLauncher, t],
  );

  const activeNavSlot = useMemo(
    () =>
      workspaceSlots.find((s) => s.navKey === effectiveNav) ??
      opsSlots.find((s) => s.navKey === effectiveNav),
    [effectiveNav, opsSlots, workspaceSlots],
  );
  const activeRouteSlot = useMemo(
    () => visibleRouteSlots.find((r) => r.navKey === effectiveNav),
    [effectiveNav, visibleRouteSlots],
  );

  const handleCloseMobileNav = useCallback(() => onSetMobileNavOpen(false), [onSetMobileNavOpen]);
  const handleOpenMobileNav = useCallback(() => onSetMobileNavOpen(true), [onSetMobileNavOpen]);
  const handleOpenVersionSettings = useCallback(
    () => onNavigateTo("settings", { target: "version" }),
    [onNavigateTo],
  );
  const handleGoHome = useCallback(
    () => onNavigateTo(shellCapabilities.defaultNav),
    [onNavigateTo, shellCapabilities.defaultNav],
  );
  const handleClosePalette = useCallback(() => onSetPaletteOpen(false), [onSetPaletteOpen]);
  const handleCloseShortcuts = useCallback(() => onSetShortcutsOpen(false), [onSetShortcutsOpen]);
  const handleCloseMobileCapture = useCallback(
    () => onSetMobileCaptureOpen(false),
    [onSetMobileCaptureOpen],
  );
  const handleCloseCreate = useCallback(() => onSetCreateOpen(false), [onSetCreateOpen]);
  const handleMobileTabChange = useCallback(
    (id: string) => {
      if (id === "capture") {
        onOpenMobileCapture();
      } else if (id === "vault") {
        if (effectiveNav !== "spaces" && effectiveNav !== "tables") {
          const targetVaultNav: NavKey = shellCapabilities.isNavEnabled(lastVaultNav)
            ? lastVaultNav
            : shellCapabilities.isNavEnabled("spaces")
              ? "spaces"
              : shellCapabilities.isNavEnabled("tables")
                ? "tables"
                : shellCapabilities.defaultNav;
          onNavigateTo(targetVaultNav);
        }
      } else {
        onNavigateTo(id as NavKey);
      }
    },
    [effectiveNav, lastVaultNav, onNavigateTo, onOpenMobileCapture, shellCapabilities],
  );

  const headerTitle =
    effectiveNav === "spaces"
      ? (currentSpace?.name ?? selectedSpaceSlug)
      : activeNavSlot
        ? resolveSlotLabel(activeNavSlot, locale, t)
        : brandName;

  const transitionKey =
    effectiveNav === "spaces" ? `spaces:${currentSpace?.slug ?? selectedSpaceSlug}` : effectiveNav;

  const remoteLayout = resolveActiveRemoteSlot(activeRouteSlot, activeNavSlot);
  const showHeaderSpaceContext = spaces.length > 1 && Boolean(remoteLayout.showHeaderSpaceContext);
  const isFullHeightView =
    remoteLayout.fullHeight !== undefined ? remoteLayout.fullHeight : remoteLayout.isRemoteIframe;
  const effectiveMaxWidthClass = remoteLayout.maxWidthClass;
  const contentContainerClass = effectiveMaxWidthClass
    ? isFullHeightView
      ? toneCn("mx-auto flex min-h-0 flex-1 w-full flex-col", effectiveMaxWidthClass)
      : effectiveMaxWidthClass
    : isFullHeightView
      ? "mx-auto flex min-h-0 flex-1 w-full max-w-[1760px] flex-col"
      : "mx-auto w-full max-w-[1760px]";

  const [feedbackOpen, setFeedbackOpen] = useState(false);

  useEffect(() => {
    const onOpenEvent = () => setFeedbackOpen(true);
    window.addEventListener("fdbase:open-feedback", onOpenEvent);
    return () => window.removeEventListener("fdbase:open-feedback", onOpenEvent);
  }, []);

  const handleOpenFeedback = useCallback(() => setFeedbackOpen(true), []);
  const handleCloseFeedback = useCallback(() => setFeedbackOpen(false), []);

  const sidebarSharedProps = useMemo(
    () => ({
      activeNav: effectiveNav,
      routeTargetId,
      workspaceSlots,
      opsSlots,
      routeSlots: visibleRouteSlots,
      spaces,
      selectedSpaceSlug,
      auth,
      sysInfo,
      canReadSystemInfo,
      appVersionDisplay,
      badgeContext,
      accountMenuItems,
      onNavigate: onNavigateTo,
      onCloseMobileNav: handleCloseMobileNav,
      onOpenCreateSpace: onOpenCreateDialog,
      onOpenFeedback: handleOpenFeedback,
    }),
    [
      accountMenuItems,
      appVersionDisplay,
      auth,
      badgeContext,
      canReadSystemInfo,
      effectiveNav,
      handleCloseMobileNav,
      handleOpenFeedback,
      onNavigateTo,
      onOpenCreateDialog,
      opsSlots,
      routeTargetId,
      selectedSpaceSlug,
      spaces,
      sysInfo,
      visibleRouteSlots,
      workspaceSlots,
    ],
  );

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
          "tone-vt-persist-sidebar hidden shrink-0 border-r border-[var(--tone-border)] bg-[var(--tone-bg-sidebar)] pb-4 lg:flex lg:h-full lg:min-h-0 lg:flex-col lg:overflow-hidden",
          macDesktop ? "pt-10" : "pt-3.5",
          sidebarCollapsed ? "w-[68px] px-2" : "w-60 px-3",
        )}
      >
        <ShellSidebar {...sidebarSharedProps} inSheet={false} collapsed={sidebarCollapsed} />
      </aside>

      {mobileNavOpen && (
        <Suspense fallback={null}>
          <LazyToneSheet
            open={mobileNavOpen}
            onClose={handleCloseMobileNav}
            side="left"
            size="sm"
            title={brandName}
            locale={toneLocale}
            className="max-w-[min(86vw,320px)]"
          >
            <ShellSidebar {...sidebarSharedProps} inSheet collapsed={false} />
          </LazyToneSheet>
        </Suspense>
      )}

      <div
        className={toneCn(
          "flex min-w-0 flex-1 flex-col lg:h-dvh lg:overflow-hidden",
          isFullHeightView && "h-dvh overflow-hidden",
        )}
      >
        <ShellHeader
          activeNav={effectiveNav}
          headerTitle={headerTitle}
          currentSpace={currentSpace}
          showHeaderSpaceContext={showHeaderSpaceContext}
          demoMode={demoMode}
          inDesktop={inDesktop}
          hasTopChrome={hasTopChrome}
          macDesktop={macDesktop}
          isApplePlatform={isApplePlatform}
          sidebarCollapsed={sidebarCollapsed}
          desktopAppInfo={desktopAppInfo}
          desktopServer={desktopServer}
          spaceSwitchMenuItems={spaceSwitchMenuItems}
          desktopServerMenuItems={desktopServerMenuItems}
          apiError={apiError}
          workspaceLoaded={workspaceLoaded}
          retryingWorkspace={retryingWorkspace}
          showL2SecurityBanner={showL2SecurityBanner}
          updateStatus={updateStatus}
          deferringSecurityBanner={deferringSecurityBanner}
          onOpenMobileNav={handleOpenMobileNav}
          onOpenPalette={onOpenPalette}
          onToggleSidebarCollapsed={onToggleSidebarCollapsed}
          onDismissApiError={onDismissApiError}
          onRetryWorkspace={handleRetryWorkspace}
          onOpenVersionSettings={handleOpenVersionSettings}
          onDeferSecurityBanner={onDeferSecurityBanner}
        />

        <main
          className={toneCn(
            "tone-scrollbar flex-1 px-3.5 pt-3 sm:px-5 lg:px-5 lg:py-4 xl:px-6",
            isFullHeightView
              ? "flex min-h-0 flex-col overflow-hidden pb-[calc(5rem+var(--tone-safe-bottom))] md:pb-4"
              : "overflow-y-auto pb-[calc(5.25rem+var(--tone-safe-bottom))] md:pb-6",
          )}
        >
          <div className={contentContainerClass}>
            {(effectiveNav === "spaces" || effectiveNav === "tables") &&
              mobileVaultTableOptions.length > 1 && (
                <div className="mb-3 flex justify-center md:hidden">
                  <ToneSegmentedControl
                    aria-label={t("nav.mobile.vaultAndTables")}
                    size="sm"
                    options={mobileVaultTableOptions}
                    value={effectiveNav}
                    onChange={(next) => onNavigateTo(next)}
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
                onGoHome={handleGoHome}
              >
                <ShellViewHost />
              </ErrorBoundary>
            </TonePageTransition>
          </div>
        </main>

        {/* Mobile-First PWA Bottom Thumb Dock (< 768px) */}
        <ToneBottomTabBar
          items={mobileBottomTabItems}
          activeId={
            mobileCaptureOpen
              ? "capture"
              : effectiveNav === "spaces" || effectiveNav === "tables"
                ? "vault"
                : effectiveNav
          }
          onChange={handleMobileTabChange}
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
            onClose={handleClosePalette}
            triggerSource={paletteTriggerSource}
            spaces={spaces}
            selectedSpaceSlug={selectedSpaceSlug}
            onNavigateNav={(nav) => onNavigateTo(nav)}
            onSelectSpace={(slug) =>
              onNavigateTo(
                shellCapabilities.isNavEnabled("spaces") ? "spaces" : shellCapabilities.defaultNav,
                {
                  spaceSlug: slug,
                },
              )
            }
            onNavigateUri={onNavigateUri}
            onCreateSpace={onOpenCreateDialog}
            onNewChat={onNewChat}
            onCycleTheme={onCycleColorMode}
            onToggleLocale={toggleLocale}
            onOpenShortcuts={onOpenShortcuts}
          />
        </Suspense>
      )}

      {shortcutsMounted && (
        <Suspense fallback={null}>
          <ToneShortcutSheet
            open={shortcutsOpen}
            onClose={handleCloseShortcuts}
            extraShortcuts={globalShortcuts}
            locale={toneLocale}
          />
        </Suspense>
      )}

      {mobileCaptureMounted && (
        <Suspense fallback={null}>
          <MobileCaptureSheet
            open={mobileCaptureOpen}
            onClose={handleCloseMobileCapture}
            spaces={spaces}
            selectedSpaceSlug={selectedSpaceSlug}
            onSelectSpace={onSelectSpaceSlug}
            onOpenVault={(slug) => {
              onNavigateTo("spaces", { spaceSlug: slug });
            }}
            onOpenHub={(slug) => {
              onNavigateTo(
                shellCapabilities.isNavEnabled("hub") ? "hub" : shellCapabilities.defaultNav,
                { spaceSlug: slug },
              );
            }}
            onOpenMeeting={(slug, meetingId) => {
              onNavigateTo("meetings", { spaceSlug: slug, target: meetingId });
            }}
          />
        </Suspense>
      )}

      {createOpen && (
        <Suspense fallback={null}>
          <CreateSpaceDialog
            open={createOpen}
            onClose={handleCloseCreate}
            onCreated={onSpaceCreated}
          />
        </Suspense>
      )}
      {feedbackOpen && (
        <Suspense fallback={null}>
          <LazyFeedbackModal
            open={feedbackOpen}
            onClose={handleCloseFeedback}
            routeHint={effectiveNav}
          />
        </Suspense>
      )}
      <ShellResourceDrawerHost
        fallbackSpaceSlug={selectedSpaceSlug}
        currentUserId={auth?.user?.id}
        onNavigateUri={onNavigateUri}
      />
    </div>
  );
}

export function ShellWorkspace(props: ShellWorkspaceProps) {
  const hasShellContext = useHasShellContext();
  if (!hasShellContext && props.viewRenderContext) {
    return (
      <ShellCompatContextBridge context={props.viewRenderContext}>
        <ShellWorkspaceInner {...props} />
      </ShellCompatContextBridge>
    );
  }
  return <ShellWorkspaceInner {...props} />;
}
