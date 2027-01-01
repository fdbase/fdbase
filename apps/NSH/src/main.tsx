/**
 * FDBase NSH Desktop Entrypoint.
 * Wires native macOS/Desktop Window (`minSize: 760×560`, bounds/focus/mode/progress),
 * `Scrollbar.setTheme`, Application Menu (`WORKBENCH_COMMANDS`), dynamic System Tray (top-3 approvals),
 * `Alt+Space` GlobalShortcut, `fdb://` deep links, quit-guard for active recordings & runs,
 * OS Notifications (`initDesktopNotifications`), clean shutdown, and zero-IPC `fdbase-native` session.
 */
import { cleanup, effect, mount, platform, UrlScheme } from "nsh";
import { Scrollbar } from "nsh/base";
import {
  Application,
  GlobalShortcut,
  Menu,
  Tray,
  Window,
} from "nsh/desktop";
import trayIcon from "../assets/trayTemplate.png";
import {
  buildTrayApprovalMenuItems,
  getWindowRunProgress,
  initDesktopNotifications,
  restoreAndFocusMainWindow,
} from "./lib/desktopNotifications";
import { t } from "./lib/i18n";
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
  navigate,
  openDeepLink,
  prepareAppShutdown,
  quickCaptureOpen,
  quitConfirmOpen,
  requestNewItem,
  setWindowBounds,
  setWindowFocused,
  setWindowMode,
  toggleInspector,
  toggleSidebarCollapsed,
  zenMode,
} from "./lib/store";
import { WorkbenchShell } from "./shell/WorkbenchShell";

function handleDeepLink(rawUri: string): void {
  openDeepLink(rawUri);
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

  // Native System Tray (ZC-33: dynamically includes top-3 pending approvals)
  effect(() => {
    const srvName = activeServer()?.name ?? t("common.localMachine");
    const isRec = activeRecording();
    const approvalMenuItems = buildTrayApprovalMenuItems();
    Tray.set({
      icon: trayIcon,
      tooltip: `FDBase · ${srvName}`,
      menu: [
        { label: t("tray.current", { name: srvName }), disabled: true },
        ...(approvalMenuItems.length > 0
          ? [{ type: "separator" as const }, ...approvalMenuItems]
          : []),
        { type: "separator" },
        { label: t("tray.openWorkbench"), onSelect: restoreAndFocusMainWindow },
        {
          label: t("nav.home"),
          onSelect: () => {
            restoreAndFocusMainWindow();
            navigate("home");
          },
        },
        {
          label: t("tray.quickCapture"),
          onSelect: () => {
            restoreAndFocusMainWindow();
            quickCaptureOpen.set(true);
          },
        },
        { type: "separator" },
        {
          label: isRec ? t("tray.stopRecording") : t("tray.audioSettings"),
          onSelect: () => {
            if (isRec) void nativeBridge.audioStop();
            else {
              restoreAndFocusMainWindow();
              navigate("settings", { settingsSection: "audio" });
            }
          },
        },
        {
          label: t("tray.settings"),
          onSelect: () => {
            restoreAndFocusMainWindow();
            navigate("settings");
          },
        },
        { type: "separator" },
        {
          label: t("menu.quit"),
          onSelect: handleQuitIntent,
        },
      ],
      onClick: restoreAndFocusMainWindow,
    });
  });

  // Global Hotkey: Alt+Space opens Quick Capture
  void GlobalShortcut.register(WORKBENCH_COMMANDS.quickCapture.combo, () => {
    restoreAndFocusMainWindow();
    quickCaptureOpen.update((v) => !v);
  });

  // Deep Links (`fdb://` -> resource IDs, pair params, OIDC auth-callback)
  const stopUrl = UrlScheme.on("open", ({ url }) => handleDeepLink(url));

  // Quit request guard when audio recording or active runs are in flight
  const stopQuit = Application.on("quitRequest", handleQuitIntent);

  return () => {
    stopNotifications();
    unbindShortcuts();
    stopUrl();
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
