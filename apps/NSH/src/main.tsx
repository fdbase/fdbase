/**
 * FDBase NSH Desktop Entrypoint.
 * Wires native macOS/Desktop Window, Application Menu, dynamic System Tray (`onMenuOpen` lazy
 * build + native SF Symbols + pending approvals & recording state), `Application.on("reopen")`
 * Dock focus restore, `Alt+Space` GlobalShortcut, `fdb://` deep links, quit-guard for active
 * recordings, clean shutdown (`localServerStop` + `shutdown`), and zero-IPC `fdbase-native` session.
 */
import { cleanup, effect, mount, platform, UrlScheme } from "nsh";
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
import { resolvedLocale, t } from "./lib/i18n";
import { nativeBridge } from "./lib/native";
import { registerWorkbenchShortcuts } from "./lib/shortcuts";
import {
  activeRecording,
  activeServer,
  commandPaletteOpen,
  goBack,
  goForward,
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
  if (!mainWin) return;
  mainWin.show();
  mainWin.focus();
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
      onSelect: () => {
        if (activeRecording()) {
          focusMainWindow();
          quitConfirmOpen.set(true);
        } else {
          void shutdownAndQuit();
        }
      },
    },
  ];

  return items;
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

  void hydrateShowMenuBarIcon();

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

  // Dynamic Native System Tray with `onMenuOpen` lazy menu building + SF Symbols.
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
  void GlobalShortcut.register("alt+space", () => {
    focusMainWindow();
    quickCaptureOpen.update((v) => !v);
  });

  // Deep Links (`fdb://` -> resource IDs, pair params, OIDC auth-callback)
  const stopUrl = UrlScheme.on("open", ({ url }) => handleDeepLink(url));

  // Dock icon click / OS reopen reliably restores main window even when menu bar icon is hidden
  const stopReopen = Application.on("reopen", () => {
    focusMainWindow();
  });

  // Quit request guard when audio recording is active
  const stopQuit = Application.on("quitRequest", () => {
    if (activeRecording()) {
      focusMainWindow();
      quitConfirmOpen.set(true);
    } else {
      void shutdownAndQuit();
    }
  });

  return () => {
    unbindShortcuts();
    stopUrl();
    stopReopen();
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
