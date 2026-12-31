/**
 * FDBase NSH Desktop Entrypoint.
 * Wires native macOS/Desktop Window, Application Menu, System Tray, `Alt+Space` GlobalShortcut,
 * `fdb://` deep links (resource IDs, pair params, OIDC auth-callback), quit-guard for active
 * recordings, clean shutdown (`localServerStop` + `shutdown`), and zero-IPC `fdbase-native` session.
 */
import { cleanup, effect, mount, platform, UrlScheme } from "nsh";
import {
  Application,
  GlobalShortcut,
  Menu,
  Tray,
  Window,
} from "nsh/desktop";
import trayIcon from "../assets/trayTemplate.png";
import { t } from "./lib/i18n";
import { nativeBridge } from "./lib/native";
import { registerWorkbenchShortcuts } from "./lib/shortcuts";
import {
  activeRecording,
  activeServer,
  commandPaletteOpen,
  goBack,
  goForward,
  initAppSession,
  navigate,
  openDeepLink,
  prepareAppShutdown,
  quickCaptureOpen,
  quitConfirmOpen,
  requestNewItem,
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

function setupDesktopIntegration(): () => void {
  const unbindShortcuts = registerWorkbenchShortcuts();

  if (platform.idiom !== "desktop") {
    return unbindShortcuts;
  }

  // Native macOS/Desktop Application Menu (re-runs reactively when locale changes)
  effect(() => {
    const isRec = activeRecording();
    Menu.setApplicationMenu([
      {
        label: "FDBase",
        submenu: [
          { role: "about" },
          { type: "separator" },
          { label: t("menu.preferences"), shortcut: "mod+,", onSelect: () => navigate("settings") },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          {
            label: t("menu.quit"),
            shortcut: "mod+q",
            onSelect: () => {
              if (activeRecording()) quitConfirmOpen.set(true);
              else void shutdownAndQuit();
            },
          },
        ],
      },
      {
        label: t("menu.workspace"),
        submenu: [
          { label: t("menu.new"), shortcut: "mod+n", onSelect: () => requestNewItem() },
          { label: t("menu.commandPalette"), shortcut: "mod+k", onSelect: () => commandPaletteOpen.set(true) },
          { label: t("menu.quickCapture"), shortcut: "alt+space", onSelect: () => quickCaptureOpen.set(true) },
          { type: "separator" },
          { label: t("nav.home"), shortcut: "mod+shift+h", onSelect: () => navigate("home") },
          { label: t("menu.toggleSidebar"), shortcut: "mod+\\", onSelect: () => toggleSidebarCollapsed() },
          { label: t("menu.toggleInspector"), shortcut: "mod+j", onSelect: () => toggleInspector() },
          { label: t("menu.zenMode"), shortcut: "mod+shift+z", onSelect: () => zenMode.update((v) => !v) },
          { type: "separator" },
          { label: t("common.back"), shortcut: "mod+[", onSelect: goBack },
          { label: t("common.forward"), shortcut: "mod+]", onSelect: goForward },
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

  // Native System Tray (re-runs reactively when locale changes)
  effect(() => {
    const srvName = activeServer()?.name ?? t("common.localMachine");
    const isRec = activeRecording();
    Tray.set({
      icon: trayIcon,
      tooltip: `FDBase · ${srvName}`,
      menu: [
        { label: t("tray.current", { name: srvName }), disabled: true },
        { type: "separator" },
        { label: t("tray.openWorkbench"), onSelect: () => Window.get("main")?.focus() },
        { label: t("nav.home"), onSelect: () => { Window.get("main")?.focus(); navigate("home"); } },
        { label: t("tray.quickCapture"), onSelect: () => { Window.get("main")?.focus(); quickCaptureOpen.set(true); } },
        { type: "separator" },
        {
          label: isRec ? t("tray.stopRecording") : t("tray.audioSettings"),
          onSelect: () => {
            if (isRec) void nativeBridge.audioStop();
            else {
              Window.get("main")?.focus();
              navigate("settings", { settingsSection: "audio" });
            }
          },
        },
        { label: t("tray.settings"), onSelect: () => { Window.get("main")?.focus(); navigate("settings"); } },
        { type: "separator" },
        {
          label: t("menu.quit"),
          onSelect: () => {
            if (activeRecording()) {
              Window.get("main")?.focus();
              quitConfirmOpen.set(true);
            } else {
              void shutdownAndQuit();
            }
          },
        },
      ],
      onClick: () => Window.get("main")?.focus(),
    });
  });

  // Global Hotkey: Alt+Space opens Quick Capture
  void GlobalShortcut.register("alt+space", () => {
    Window.get("main")?.focus();
    quickCaptureOpen.update((v) => !v);
  });

  // Deep Links (`fdb://` -> resource IDs, pair params, OIDC auth-callback)
  const stopUrl = UrlScheme.on("open", ({ url }) => handleDeepLink(url));

  // Quit request guard when audio recording is active
  const stopQuit = Application.on("quitRequest", () => {
    if (activeRecording()) {
      Window.get("main")?.focus();
      quitConfirmOpen.set(true);
    } else {
      void shutdownAndQuit();
    }
  });

  return () => {
    unbindShortcuts();
    stopUrl();
    stopQuit();
    GlobalShortcut.unregister("alt+space");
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
    minSize={{ width: 960, height: 620 }}
    restoreBounds={true}
    smoothWheel={true}
    titleBar={{ style: "hidden", height: 46 }}
  >
    <RootApp />
  </Window>
));
