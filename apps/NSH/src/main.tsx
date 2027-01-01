/**
 * FDBase NSH Desktop Entrypoint.
 * Wires native macOS/Desktop Window (`minSize: 760×560`, bounds/focus/mode/progress),
 * `Scrollbar.setTheme`, Application Menu (`WORKBENCH_COMMANDS`), dynamic System Tray (`onMenuOpen`
 * lazy build + native SF Symbols + top-3 pending approvals & recording state), `Application.on("reopen")`
 * Dock focus restore, `Alt+Space` GlobalShortcut, `fdb://` deep links, quit-guard for active
 * recordings & runs, OS Notifications (`initDesktopNotifications`), clean shutdown
 * (`localServerStop` + `shutdown`), and zero-IPC `fdbase-native` session.
 */
import { cleanup, effect, mount, platform, UrlScheme } from "nsh";
import { Scrollbar } from "nsh/base";
import {
  Application,
  GlobalShortcut,
  Menu,
  type MenuItem,
  Tray,
  type TrayTitleRun,
  Window,
} from "nsh/desktop";
import trayIcon from "../assets/trayTemplate.png";
import {
  buildTrayApprovalMenuItems,
  getWindowRunProgress,
  initDesktopNotifications,
  restoreAndFocusMainWindow,
} from "./lib/desktopNotifications";
import { resolvedLocale, t } from "./lib/i18n";
import { nativeBridge } from "./lib/native";
import { registerWorkbenchShortcuts, WORKBENCH_COMMANDS } from "./lib/shortcuts";
import {
  activeRecording,
  activeServer,
  commandPaletteOpen,
  goBack,
  goForward,
  hasActiveWorkForQuitGuard,
  initAppSession,
  localServerStatus,
  navigate,
  openDeepLink,
  pendingApprovalsCount,
  prepareAppShutdown,
  quickCaptureOpen,
  quitConfirmOpen,
  recordingSeconds,
  requestNewItem,
  setWindowBounds,
  setWindowFocused,
  setWindowMode,
  toggleInspector,
  toggleSidebarCollapsed,
  zenMode,
} from "./lib/store";
import { WorkbenchShell } from "./shell/WorkbenchShell";
import {
  hydrateShowMenuBarIcon,
  showMenuBarIcon,
} from "./views/settings/AppearanceAndDiagnosticsPane";

const TRAY_AMBER_HEX = "#F0A030";
const TRAY_CORAL_HEX = "#E07A66";

function handleDeepLink(rawUri: string): void {
  openDeepLink(rawUri);
}

function focusMainWindow(): void {
  const mainWin = Window.get("main");
  try {
    mainWin?.show();
  } catch {
    // ignore in headless test environments
  }
  restoreAndFocusMainWindow();
}

function formatTrayDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function buildDynamicTrayTitle(): readonly TrayTitleRun[] | undefined {
  const pending = pendingApprovalsCount();
  const isRec = activeRecording();
  if (pending > 0 && isRec) {
    return [
      { text: "●", color: TRAY_AMBER_HEX },
      { text: "●", color: TRAY_CORAL_HEX },
    ];
  }
  if (pending > 0) {
    return [{ text: "●", color: TRAY_AMBER_HEX }];
  }
  if (isRec) {
    return [{ text: "●", color: TRAY_CORAL_HEX }];
  }
  return undefined;
}

function buildDynamicTrayTooltip(includeLiveDuration = false): string {
  const srvName = activeServer()?.name ?? t("common.localMachine");
  const isEn = resolvedLocale() === "en";
  const parts = [`FDBase · ${srvName}`];
  const pending = pendingApprovalsCount();
  if (pending > 0) {
    parts.push(isEn ? `${pending} pending approval${pending > 1 ? "s" : ""}` : `待审批 ${pending}`);
  }
  if (activeRecording()) {
    parts.push(
      includeLiveDuration
        ? isEn
          ? `Recording ${formatTrayDuration(recordingSeconds())}`
          : `录音中 ${formatTrayDuration(recordingSeconds())}`
        : isEn
          ? "Recording"
          : "录音中",
    );
  }
  return parts.join(" · ");
}

function buildTrayMenuPlaceholder(): MenuItem[] {
  return [
    {
      label: t("tray.openWorkbench"),
      symbol: "macwindow",
      onSelect: focusMainWindow,
    },
  ];
}

/**
 * Lazily builds the top-level Tray menu right before opening (`onMenuOpen`),
 * surfacing pending approvals and usage/runtime status at the top level with native SF Symbols.
 * Note: the "Show menu bar icon" toggle lives exclusively in Settings (never inside this menu).
 */
function buildTrayMenuItems(): MenuItem[] {
  const srvName = activeServer()?.name ?? t("common.localMachine");
  const pending = pendingApprovalsCount();
  const isRec = activeRecording();
  const phase = localServerStatus().phase;
  const isEn = resolvedLocale() === "en";
  const approvalMenuItems = buildTrayApprovalMenuItems();

  const items: MenuItem[] = [
    {
      label: t("tray.current", { name: srvName }),
      symbol: "server.rack",
      disabled: true,
    },
    {
      label:
        pending > 0
          ? isEn
            ? `Pending Approvals (${pending})`
            : `待审批 · ${pending} 项`
          : isEn
            ? "Approvals · All clear"
            : "待审批 · 无待处理",
      symbol: pending > 0 ? "bell.badge" : "checkmark.circle",
      onSelect: () => {
        focusMainWindow();
        navigate("agent");
      },
    },
    ...(approvalMenuItems.length > 0 ? approvalMenuItems.slice(1) : []),
    {
      label: isEn ? `Compute & Usage · ${phase}` : `算力与用量 · ${phase}`,
      symbol: "gauge.with.dots.needle.50percent",
      onSelect: () => {
        focusMainWindow();
        navigate("settings", { settingsSection: "compute" });
      },
    },
    { type: "separator" },
    {
      label: t("tray.openWorkbench"),
      symbol: "macwindow",
      onSelect: focusMainWindow,
    },
    {
      label: t("nav.home"),
      symbol: "house",
      onSelect: () => {
        focusMainWindow();
        navigate("home");
      },
    },
    {
      label: t("tray.quickCapture"),
      symbol: "bolt",
      onSelect: () => {
        focusMainWindow();
        quickCaptureOpen.set(true);
      },
    },
    { type: "separator" },
    {
      label: isRec
        ? `${t("tray.stopRecording")} (${formatTrayDuration(recordingSeconds())})`
        : t("tray.audioSettings"),
      symbol: isRec ? "stop.circle" : "waveform",
      onSelect: () => {
        if (isRec) {
          void nativeBridge.audioStop();
        } else {
          focusMainWindow();
          navigate("settings", { settingsSection: "audio" });
        }
      },
    },
    {
      label: t("tray.settings"),
      symbol: "gearshape",
      onSelect: () => {
        focusMainWindow();
        navigate("settings");
      },
    },
    { type: "separator" },
    {
      label: t("menu.quit"),
      symbol: "power",
      onSelect: handleQuitIntent,
    },
  ];

  return items;
}

async function shutdownAndQuit(): Promise<void> {
  // prepareAppShutdown stops SSE, localServerStop(), and nativeBridge.shutdown() within 3s.
  await prepareAppShutdown();
  Application.quit();
}

function handleQuitIntent(): void {
  if (hasActiveWorkForQuitGuard()) {
    restoreAndFocusMainWindow();
    quitConfirmOpen.set(true);
  } else {
    void shutdownAndQuit();
  }
}

function setupDesktopIntegration(): () => void {
  const unbindShortcuts = registerWorkbenchShortcuts();
  const stopNotifications = initDesktopNotifications();

  if (platform.idiom !== "desktop") {
    return () => {
      stopNotifications();
      unbindShortcuts();
    };
  }

  void hydrateShowMenuBarIcon();

  // ZC-31: Unified native scrolling scrollbar theme across all ScrollViews (0 JS overhead).
  try {
    Scrollbar.setTheme({
      mode: "scrolling",
      minThumbLength: 48,
      motion: { idle: 900, enter: 120, exit: 220 },
    });
  } catch {
    // ignore in headless test environments
  }

  // Native macOS/Desktop Application Menu (re-runs reactively when locale/recording changes)
  effect(() => {
    const isRec = activeRecording();
    Menu.setApplicationMenu([
      {
        label: "FDBase",
        submenu: [
          { role: "about" },
          { type: "separator" },
          {
            label: t("menu.preferences"),
            shortcut: WORKBENCH_COMMANDS.openSettings.combo,
            onSelect: () => navigate("settings"),
          },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          {
            label: t("menu.quit"),
            shortcut: WORKBENCH_COMMANDS.quit.combo,
            onSelect: handleQuitIntent,
          },
        ],
      },
      {
        label: t("menu.workspace"),
        submenu: [
          {
            label: t("menu.new"),
            shortcut: WORKBENCH_COMMANDS.newItem.combo,
            onSelect: () => requestNewItem(),
          },
          {
            label: t("menu.commandPalette"),
            shortcut: WORKBENCH_COMMANDS.commandPalette.combo,
            onSelect: () => commandPaletteOpen.set(true),
          },
          {
            label: t("menu.quickCapture"),
            shortcut: WORKBENCH_COMMANDS.quickCapture.combo,
            onSelect: () => quickCaptureOpen.set(true),
          },
          { type: "separator" },
          {
            label: t("nav.home"),
            shortcut: WORKBENCH_COMMANDS.navHome.combo,
            onSelect: () => navigate("home"),
          },
          {
            label: t("menu.toggleSidebar"),
            shortcut: WORKBENCH_COMMANDS.toggleSidebar.combo,
            onSelect: () => toggleSidebarCollapsed(),
          },
          {
            label: t("menu.toggleInspector"),
            shortcut: WORKBENCH_COMMANDS.toggleInspector.combo,
            onSelect: () => toggleInspector(),
          },
          {
            label: t("menu.zenMode"),
            shortcut: WORKBENCH_COMMANDS.toggleZen.combo,
            onSelect: () => zenMode.update((v) => !v),
          },
          { type: "separator" },
          {
            label: t("common.back"),
            shortcut: WORKBENCH_COMMANDS.navBack.combo,
            onSelect: goBack,
          },
          {
            label: t("common.forward"),
            shortcut: WORKBENCH_COMMANDS.navForward.combo,
            onSelect: goForward,
          },
        ],
      },
      {
        label: t("menu.audioAndCompute"),
        submenu: [
          {
            label: isRec ? t("menu.stopMeetingAudio") : t("menu.goAudioSettings"),
            onSelect: () => {
              if (isRec) {
                void nativeBridge.audioStop();
              } else {
                navigate("settings", { settingsSection: "audio" });
              }
            },
          },
          {
            label: t("menu.computeStatus"),
            onSelect: () => navigate("settings", { settingsSection: "compute" }),
          },
        ],
      },
    ]);
  });

  // Dynamic Native System Tray with `onMenuOpen` lazy menu building + SF Symbols + top-3 approvals.
  // Respects macOS-only `showMenuBarIcon` preference from Settings.
  const applyTrayState = (includeFullMenu: boolean) => {
    if (platform.os === "macos" && !showMenuBarIcon()) {
      Tray.set(null);
      return;
    }
    Tray.set({
      icon: trayIcon,
      title: buildDynamicTrayTitle(),
      tooltip: buildDynamicTrayTooltip(includeFullMenu),
      // Always provide a non-empty menu so macOS NSStatusItem enables `request_menu`
      // and invokes `onMenuOpen` right before opening to lazily populate live items.
      menu: includeFullMenu ? buildTrayMenuItems() : buildTrayMenuPlaceholder(),
      onMenuOpen: () => {
        applyTrayState(true);
      },
      // Omit `onClick` on macOS so primary-clicking the menu bar icon opens the lazy menu;
      // keep primary-click focus restore on Windows/Linux where secondary click opens the menu.
      ...(platform.os === "macos" ? {} : { onClick: focusMainWindow }),
    });
  };

  effect(() => {
    // Track reactive state that affects tray icon presence, status dot, and tooltip.
    void showMenuBarIcon();
    void pendingApprovalsCount();
    void activeRecording();
    void activeServer();
    void resolvedLocale();
    applyTrayState(false);
  });

  // Global Hotkey: Alt+Space opens Quick Capture
  void GlobalShortcut.register(WORKBENCH_COMMANDS.quickCapture.combo, () => {
    focusMainWindow();
    quickCaptureOpen.update((v) => !v);
  });

  // Deep Links (`fdb://` -> resource IDs, pair params, OIDC auth-callback)
  const stopUrl = UrlScheme.on("open", ({ url }) => handleDeepLink(url));

  // Dock icon click / OS reopen reliably restores main window even when menu bar icon is hidden
  const stopReopen = Application.on("reopen", () => {
    focusMainWindow();
  });

  // Quit request guard when audio recording or active runs are in flight
  const stopQuit = Application.on("quitRequest", handleQuitIntent);

  return () => {
    stopNotifications();
    unbindShortcuts();
    stopUrl();
    stopReopen();
    stopQuit();
    GlobalShortcut.unregister(WORKBENCH_COMMANDS.quickCapture.combo);
    Tray.set(null);
  };
}

function RootApp() {
  const stopSession = initAppSession();
  const stopDesktop = setupDesktopIntegration();

  cleanup(() => {
    stopDesktop();
    stopSession();
  });

  return <WorkbenchShell />;
}

mount(() => (
  <Window
    id="main"
    title="FDBase"
    defaultSize={{ width: 1360, height: 860 }}
    minSize={{ width: 760, height: 560 }}
    restoreBounds={true}
    smoothWheel={true}
    titleBar={{ style: "hidden", height: 46 }}
    progress={getWindowRunProgress()}
    onBoundsChange={({ bounds }) => setWindowBounds(bounds.size.width, bounds.size.height)}
    onFocusChange={({ focused }) => setWindowFocused(focused)}
    onModeChange={({ mode }) => setWindowMode(mode)}
  >
    <RootApp />
  </Window>
));
