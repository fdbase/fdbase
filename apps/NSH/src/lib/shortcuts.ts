/**
 * Global workbench keyboard shortcuts wired via NSH native `keymap.bind`.
 * NSH automatically suppresses shortcuts during active CJK IME composition (including `when: "always"`).
 */
import { keymap } from "nsh";
import {
  commandPaletteOpen,
  goBack,
  goForward,
  navigate,
  notificationsOpen,
  quickCaptureOpen,
  quitConfirmOpen,
  requestNewItem,
  toggleInspector,
  toggleSidebarCollapsed,
  zenMode,
} from "./store";
import type { WorkbenchRoute } from "./types";

const NUMBERED_ROUTES: WorkbenchRoute[] = [
  "agent",
  "home",
  "workspace",
  "memory",
  "bots",
  "meetings",
  "approvals",
  "plugins",
  "settings",
];

/**
 * Binds all primary workbench shortcuts and returns a single unbind function.
 * Note: `mod+q` is system-reserved on macOS (cannot be passed to `keymap.bind`);
 * Quit with active-recording guard is handled by `Application.on("quitRequest")` and `Menu.setApplicationMenu`.
 */
export function registerWorkbenchShortcuts(): () => void {
  const bindings: Record<string, () => void> = {
    "mod+k": () => {
      notificationsOpen.set(false);
      commandPaletteOpen.update((v) => !v);
    },
    "mod+,": () => navigate("settings"),
    "mod+\\": () => toggleSidebarCollapsed(),
    "mod+shift+s": () => toggleSidebarCollapsed(),
    "mod+j": () => toggleInspector(),
    "mod+n": () => requestNewItem(),
    "mod+shift+h": () => navigate("home"),
    "mod+shift+z": () => zenMode.update((v) => !v),
    "mod+[": () => goBack(),
    "mod+]": () => goForward(),
    escape: () => {
      if (commandPaletteOpen()) {
        commandPaletteOpen.set(false);
      } else if (quickCaptureOpen()) {
        quickCaptureOpen.set(false);
      } else if (notificationsOpen()) {
        notificationsOpen.set(false);
      } else if (quitConfirmOpen()) {
        quitConfirmOpen.set(false);
      } else if (zenMode()) {
        zenMode.set(false);
      }
    },
  };

  NUMBERED_ROUTES.forEach((route, idx) => {
    bindings[`mod+${idx + 1}`] = () => navigate(route);
  });

  return keymap.bind(bindings, { scope: "app" });
}
