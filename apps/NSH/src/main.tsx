/**
 * FDBase NSH Desktop Entrypoint.
 * Wires native macOS/Desktop Window (`onFocusChange`/`onModeChange`/`onBoundsChange`,
 * `760×520` minSize, Zen 28px TitleBar), Application Menu, System Tray (with direct
 * pending-approval jump items), OS Notifications & Dock badge/progress, `Alt+Space`
 * GlobalShortcut, `fdb://` deep links, active-recording + active-run quit guard,
 * and clean shutdown (`localServerStop` + `shutdown`).
 */
import { cleanup, effect, mount, platform, UrlScheme } from "nsh";
import { Scrollbar } from "nsh/base";
import {
  Application,
  GlobalShortcut,
  Menu,
  type MenuItem,
  Tray,
  Window,
} from "nsh/desktop";
import trayIcon from "../assets/trayTemplate.png";
import { t } from "./lib/i18n";
import { nativeBridge } from "./lib/native";
import {
  getWorkbenchShortcutCombo,
  registerWorkbenchShortcuts,
} from "./lib/shortcuts";
import {
  activeRecording,
  activeServer,
  commandPaletteOpen,
  goBack,
  goForward,
  handleWindowBoundsChange,
  handleWindowFocusChange,
  handleWindowModeChange,
  hasActiveWorkBeforeQuit,
  initAppSession,
  navigate,
  notificationsOpen,
  openDeepLink,
  pendingApprovalNotifications,
  prepareAppShutdown,
  quickCaptureOpen,
  quitConfirmOpen,
  requestNewItem,
  requestThreadSwitch,
  setPendingHighlightTarget,
  toggleInspector,
  toggleInspectorFullView,
  toggleSidebarCollapsed,
  zenMode,
} from "./lib/store";
import { setupDesktopNotifications } from "./shell/desktopNotifications";
import { shellText } from "./shell/shellHelpers";
import { WorkbenchShell } from "./shell/WorkbenchShell";

function handleDeepLink(rawUri: string): void {
  openDeepLink(rawUri);
}

async function shutdownAndQuit(): Promise<void> {
  // prepareAppShutdown stops SSE, localServerStop(), and nativeBridge.shutdown() within 3s.
  await prepareAppShutdown();
  Application.quit();
}

function requestGuardedQuit(): void {
  if (hasActiveWorkBeforeQuit()) {
    try {
      const win = Window.get("main");
      win?.restore();
      win?.focus();
    } catch {
      // ignore if window handle unavailable
    }
    quitConfirmOpen.set(true);
    return;
  }
  void shutdownAndQuit();
}

function focusMainWindow(): void {
  try {
    const win = Window.get("main");
    win?.restore();
    win?.focus();
  } catch {
    // ignore if window handle unavailable
  }
}

function setupDesktopIntegration(): () => void {
  const unbindShortcuts = registerWorkbenchShortcuts();

  // Configure native zero-JS scrolling scrollbar fade theme (ZC-31)
  try {
    Scrollbar.setTheme({
      mode: "scrolling",
      minThumbLength: 48,
      motion: { idle: 900, enter: 120, exit: 220 },
    });
  } catch {
    // Headless test harnesses without scrollbar host degrade silently.
  }

  if (platform.idiom !== "desktop") {
    return unbindShortcuts;
  }

  const stopDesktopNotifs = setupDesktopNotifications();

  // Keep native Window titleBar height synced with Zen mode (28px draggable bar vs 46px chrome)
  effect(() => {
    const height = zenMode() ? 28 : 46;
    try {
      Window.get("main")?.set({ titleBar: { style: "hidden", height } });
    } catch {
      // ignore before window mount
    }
  });

  // Native macOS/Desktop Application Menu (re-runs reactively when locale changes)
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
            shortcut: getWorkbenchShortcutCombo("nav.preferences"),
            onSelect: () => navigate("settings"),
          },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          {
            label: t("menu.quit"),
            shortcut: getWorkbenchShortcutCombo("app.quit"),
            onSelect: requestGuardedQuit,
          },
        ],
      },
      {
        label: t("menu.workspace"),
        submenu: [
          {
            label: t("menu.new"),
            shortcut: getWorkbenchShortcutCombo("item.new"),
            onSelect: () => requestNewItem(),
          },
          {
            label: t("menu.commandPalette"),
            shortcut: getWorkbenchShortcutCombo("command_palette.toggle"),
            onSelect: () => commandPaletteOpen.set(true),
          },
          {
            label: t("menu.quickCapture"),
            shortcut: getWorkbenchShortcutCombo("quick_capture.toggle"),
            onSelect: () => quickCaptureOpen.set(true),
          },
          { type: "separator" },
          {
            label: t("nav.home"),
            shortcut: getWorkbenchShortcutCombo("nav.home"),
            onSelect: () => navigate("home"),
          },
          {
            label: t("menu.toggleSidebar"),
            shortcut: getWorkbenchShortcutCombo("sidebar.cycle"),
            onSelect: () => toggleSidebarCollapsed(),
          },
          {
            label: t("menu.toggleInspector"),
            shortcut: getWorkbenchShortcutCombo("inspector.toggle"),
            onSelect: () => toggleInspector(),
          },
          {
            label: shellText("检查器宽屏切换", "Toggle Inspector Full View"),
            shortcut: getWorkbenchShortcutCombo("inspector.full_view"),
            onSelect: () => toggleInspectorFullView(),
          },
          {
            label: t("menu.zenMode"),
            shortcut: getWorkbenchShortcutCombo("zen.toggle"),
            onSelect: () => zenMode.update((v) => !v),
          },
          { type: "separator" },
          {
            label: shellText("上一会话", "Previous Chat"),
            shortcut: getWorkbenchShortcutCombo("thread.prev"),
            onSelect: () => requestThreadSwitch("prev"),
          },
          {
            label: shellText("下一会话", "Next Chat"),
            shortcut: getWorkbenchShortcutCombo("thread.next"),
            onSelect: () => requestThreadSwitch("next"),
          },
          { type: "separator" },
          {
            label: t("common.back"),
            shortcut: getWorkbenchShortcutCombo("nav.back"),
            onSelect: goBack,
          },
          {
            label: t("common.forward"),
            shortcut: getWorkbenchShortcutCombo("nav.forward"),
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

  // Native System Tray with direct pending-approval jump items (re-runs reactively)
  effect(() => {
    const srvName = activeServer()?.name ?? t("common.localMachine");
    const isRec = activeRecording();
    const pendingApprovals = pendingApprovalNotifications();

    const approvalMenuItems: MenuItem[] =
      pendingApprovals.length > 0
        ? [
            {
              label: shellText(
                `待审批 (${pendingApprovals.length})`,
                `Pending Approvals (${pendingApprovals.length})`,
              ),
              onSelect: () => {
                focusMainWindow();
                notificationsOpen.set(true);
              },
            },
            ...pendingApprovals.slice(0, 3).map((item) => ({
              label: item.body
                ? `${item.title} · ${item.body.slice(0, 28)}`
                : item.title,
              onSelect: () => {
                focusMainWindow();
                const targetRoute = item.route ?? "agent";
                navigate(targetRoute, item.params ?? {});
                setPendingHighlightTarget({
                  kind: "approval",
                  id: item.approvalId ?? item.id,
                  approvalId: item.approvalId,
                  conversationId: item.params?.conversationId,
                  route: targetRoute,
                });
              },
            })),
            { type: "separator" },
          ]
        : [];

    Tray.set({
      icon: trayIcon,
      tooltip:
        pendingApprovals.length > 0
          ? `FDBase · ${srvName} (${pendingApprovals.length})`
          : `FDBase · ${srvName}`,
      menu: [
        { label: t("tray.current", { name: srvName }), disabled: true },
        { type: "separator" },
        ...approvalMenuItems,
        { label: t("tray.openWorkbench"), onSelect: focusMainWindow },
        {
          label: t("nav.home"),
          onSelect: () => {
            focusMainWindow();
            navigate("home");
          },
        },
        {
          label: t("tray.quickCapture"),
          onSelect: () => {
            focusMainWindow();
            quickCaptureOpen.set(true);
          },
        },
        { type: "separator" },
        {
          label: isRec ? t("tray.stopRecording") : t("tray.audioSettings"),
          onSelect: () => {
            if (isRec) void nativeBridge.audioStop();
            else {
              focusMainWindow();
              navigate("settings", { settingsSection: "audio" });
            }
          },
        },
        {
          label: t("tray.settings"),
          onSelect: () => {
            focusMainWindow();
            navigate("settings");
          },
        },
        { type: "separator" },
        {
          label: t("menu.quit"),
          onSelect: requestGuardedQuit,
        },
      ],
      onClick: focusMainWindow,
    });
  });

  // Global Hotkey: Alt+Space opens Quick Capture
  void GlobalShortcut.register(getWorkbenchShortcutCombo("quick_capture.toggle"), () => {
    focusMainWindow();
    quickCaptureOpen.update((v) => !v);
  });

  // Deep Links (`fdb://` -> resource IDs, pair params, OIDC auth-callback)
  const stopUrl = UrlScheme.on("open", ({ url }) => handleDeepLink(url));

  // Quit request guard when audio recording or local Agent run is active
  const stopQuit = Application.on("quitRequest", () => {
    requestGuardedQuit();
  });

  return () => {
    unbindShortcuts();
    stopDesktopNotifs();
    stopUrl();
    stopQuit();
    GlobalShortcut.unregister(getWorkbenchShortcutCombo("quick_capture.toggle"));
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
    minSize={{ width: 760, height: 520 }}
    restoreBounds={true}
    smoothWheel={true}
    closeOnPress={!hasActiveWorkBeforeQuit()}
    titleBar={{ style: "hidden", height: zenMode() ? 28 : 46 }}
    onFocusChange={({ focused }) => handleWindowFocusChange(focused)}
    onModeChange={({ mode, minimized }) => handleWindowModeChange(mode, minimized)}
    onBoundsChange={({ bounds }) =>
      handleWindowBoundsChange({
        x: bounds.origin.x,
        y: bounds.origin.y,
        width: bounds.size.width,
        height: bounds.size.height,
      })
    }
    onClosePress={() => {
      if (hasActiveWorkBeforeQuit()) {
        quitConfirmOpen.set(true);
      }
    }}
  >
    <RootApp />
  </Window>
));
