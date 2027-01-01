/**
 * FDBase NSH Desktop Entrypoint.
 * Wires native macOS/Desktop Window (`onFocusChange`/`onModeChange`/`onBoundsChange`,
 * `760×520` minSize, Zen 28px TitleBar), `Scrollbar.setTheme`, Application Menu,
 * dynamic System Tray (`onMenuOpen` lazy build + native SF Symbols + direct top-3
 * pending-approval jump items & recording state + macOS `showMenuBarIcon` preference),
 * `Application.on("reopen")` Dock focus restore, OS Notifications & Dock badge/progress,
 * `Alt+Space` GlobalShortcut, `fdb://` deep links, active-recording + active-run quit guard,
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
  type TrayTitleRun,
  Window,
} from "nsh/desktop";
import trayIcon from "../assets/trayTemplate.png";
import { resolvedLocale, t } from "./lib/i18n";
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
  localServerStatus,
  navigate,
  notificationsOpen,
  openDeepLink,
  pendingApprovalNotifications,
  pendingApprovalsCount,
  prepareAppShutdown,
  quickCaptureOpen,
  quitConfirmOpen,
  recordingSeconds,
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
  try {
    const win = Window.get("main");
    win?.show();
    win?.restore();
    win?.focus();
  } catch {
    // ignore in headless test environments or when window handle unavailable
  }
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
  const pendingApprovals = pendingApprovalNotifications();
  const pending = pendingApprovals.length;
  const isRec = activeRecording();
  const phase = localServerStatus().phase;
  const isEn = resolvedLocale() === "en";

  const approvalJumpItems: MenuItem[] = pendingApprovals.slice(0, 3).map((item) => ({
    label: item.body ? `${item.title} · ${item.body.slice(0, 28)}` : item.title,
    symbol: "exclamationmark.circle",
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
  }));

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
        if (pending > 0) {
          notificationsOpen.set(true);
        } else {
          navigate("agent");
        }
      },
    },
    ...approvalJumpItems,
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
      onSelect: requestGuardedQuit,
    },
  ];

  return items;
}

async function shutdownAndQuit(): Promise<void> {
  // prepareAppShutdown stops SSE, localServerStop(), and nativeBridge.shutdown() within 3s.
  await prepareAppShutdown();
  Application.quit();
}

function requestGuardedQuit(): void {
  if (hasActiveWorkBeforeQuit()) {
    focusMainWindow();
    quitConfirmOpen.set(true);
    return;
  }
  void shutdownAndQuit();
}

function setupDesktopIntegration(): () => void {
  const unbindShortcuts = registerWorkbenchShortcuts();

  // ZC-31: Unified native zero-JS scrolling scrollbar fade theme across all ScrollViews.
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

  void hydrateShowMenuBarIcon();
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
    void pendingApprovalNotifications();
    void activeRecording();
    void activeServer();
    void resolvedLocale();
    applyTrayState(false);
  });

  // Global Hotkey: Alt+Space opens Quick Capture
  void GlobalShortcut.register(getWorkbenchShortcutCombo("quick_capture.toggle"), () => {
    focusMainWindow();
    quickCaptureOpen.update((v) => !v);
  });

  // Deep Links (`fdb://` -> resource IDs, pair params, OIDC auth-callback)
  const stopUrl = UrlScheme.on("open", ({ url }) => handleDeepLink(url));

  // Dock icon click / OS reopen reliably restores main window even when menu bar icon is hidden
  const stopReopen = Application.on("reopen", () => {
    focusMainWindow();
  });

  // Quit request guard when audio recording or active local Agent run is in flight
  const stopQuit = Application.on("quitRequest", () => {
    requestGuardedQuit();
  });

  return () => {
    unbindShortcuts();
    stopDesktopNotifs();
    stopUrl();
    stopReopen();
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
