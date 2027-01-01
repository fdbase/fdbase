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

/* ── W12: Workspace Navigation & Editing Shortcut Specs & Matchers ────── */

export type WorkspaceShortcutAction =
  | "duplicate"
  | "rename"
  | "moveTo"
  | "navBack"
  | "navForward"
  | "findInPage";

export interface WorkspaceShortcutSpec {
  action: WorkspaceShortcutAction;
  /** NSH `keymap.bind` chord syntax (`"mod+d"`, `"mod+shift+r"`, ...). */
  combo: string;
  /** Canonical macOS shortcut hint (`"⌘D"`, `"⌘⇧R"`, ...). */
  label: string;
  /** Lower-case key identifier (`"d"`, `"r"`, `"p"`, `"["`, `"]"`, `"f"`). */
  key: string;
  /** Requires primary platform modifier (`metaKey` on macOS / `ctrlKey` elsewhere). */
  mod: boolean;
  /** Requires Shift modifier. */
  shift: boolean;
  /** NSH `keymap.bind` focus policy (`"notEditing"` vs `"always"`). */
  when: "notEditing" | "always";
  /** Suppress shortcut when focus is inside a text input/editor. */
  suppressInInput: boolean;
}

export const WORKSPACE_SHORTCUTS: readonly WorkspaceShortcutSpec[] = [
  {
    action: "duplicate",
    combo: "mod+d",
    label: "⌘D",
    key: "d",
    mod: true,
    shift: false,
    when: "notEditing",
    suppressInInput: true,
  },
  {
    action: "rename",
    combo: "mod+shift+r",
    label: "⌘⇧R",
    key: "r",
    mod: true,
    shift: true,
    when: "notEditing",
    suppressInInput: true,
  },
  {
    action: "moveTo",
    combo: "mod+shift+p",
    label: "⌘⇧P",
    key: "p",
    mod: true,
    shift: true,
    when: "notEditing",
    suppressInInput: true,
  },
  {
    action: "navBack",
    combo: "mod+[",
    label: "⌘[",
    key: "[",
    mod: true,
    shift: false,
    when: "notEditing",
    suppressInInput: true,
  },
  {
    action: "navForward",
    combo: "mod+]",
    label: "⌘]",
    key: "]",
    mod: true,
    shift: false,
    when: "notEditing",
    suppressInInput: true,
  },
  {
    action: "findInPage",
    combo: "mod+f",
    label: "⌘F",
    key: "f",
    mod: true,
    shift: false,
    when: "always",
    suppressInInput: false,
  },
] as const;

export const WORKSPACE_SHORTCUT_MAP: Readonly<
  Record<WorkspaceShortcutAction, WorkspaceShortcutSpec>
> = {
  duplicate: WORKSPACE_SHORTCUTS[0],
  rename: WORKSPACE_SHORTCUTS[1],
  moveTo: WORKSPACE_SHORTCUTS[2],
  navBack: WORKSPACE_SHORTCUTS[3],
  navForward: WORKSPACE_SHORTCUTS[4],
  findInPage: WORKSPACE_SHORTCUTS[5],
};

export interface ShortcutKeyEventLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  /** Optional explicit focus flag for NSH / headless callers without DOM `target`. */
  isInputFocused?: boolean;
  target?: {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
  } | null;
}

export interface MatchWorkspaceShortcutOptions {
  /** Override input-focus detection when caller tracks focus state externally. */
  isInputFocused?: boolean;
  /** Override CJK IME composition state when caller tracks `onCompositionChange`. */
  isComposing?: boolean;
  /** Platform modifier policy: `"mac"` (`metaKey`), `"other"` (`ctrlKey`), or `"any"` (either, not both). */
  platform?: "mac" | "other" | "any";
}

/** Returns `true` when a key event belongs to an active IME composition session. */
export function isImeComposingEvent(
  event: Pick<ShortcutKeyEventLike, "isComposing" | "key" | "keyCode">,
): boolean {
  return Boolean(event.isComposing) || event.key === "Process" || event.keyCode === 229;
}

/** Returns `true` when the event target represents an editable text input or contentEditable node. */
export function isEditableEventTarget(target: ShortcutKeyEventLike["target"]): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = (target.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  const role = target.getAttribute?.("role")?.toLowerCase();
  return role === "textbox" || role === "combobox" || role === "searchbox";
}

/**
 * Matches a keyboard event against workspace navigation & editing shortcuts:
 * `⌘D` (`duplicate`), `⌘⇧R` (`rename`), `⌘⇧P` (`moveTo`), `⌘[` (`navBack`),
 * `⌘]` (`navForward`), and `⌘F` (`findInPage`).
 *
 * Always suppresses shortcuts during CJK IME composition, and suppresses editing-conflicting
 * shortcuts while focus is inside an editable text input.
 */
export function matchWorkspaceShortcut(
  event: ShortcutKeyEventLike,
  opts?: MatchWorkspaceShortcutOptions,
): WorkspaceShortcutAction | null {
  if (opts?.isComposing || isImeComposingEvent(event)) return null;
  if (event.altKey) return null;

  const platform = opts?.platform ?? "any";
  const hasMeta = Boolean(event.metaKey);
  const hasCtrl = Boolean(event.ctrlKey);
  const hasMod =
    platform === "mac"
      ? hasMeta && !hasCtrl
      : platform === "other"
        ? hasCtrl && !hasMeta
        : (hasMeta || hasCtrl) && !(hasMeta && hasCtrl);

  if (!hasMod) return null;

  const normalizedKey = (event.key ?? "").toLowerCase();
  if (!normalizedKey) return null;

  const shiftPressed = Boolean(event.shiftKey);
  const inInput =
    opts?.isInputFocused ?? event.isInputFocused ?? isEditableEventTarget(event.target);

  for (const spec of WORKSPACE_SHORTCUTS) {
    if (spec.key !== normalizedKey || spec.shift !== shiftPressed) continue;
    if (inInput && spec.suppressInInput) return null;
    return spec.action;
  }

  return null;
}

/** Returns the platform-formatted shortcut hint label for a workspace action. */
export function getWorkspaceShortcutLabel(action: WorkspaceShortcutAction): string {
  const spec = WORKSPACE_SHORTCUT_MAP[action];
  try {
    return keymap.label(spec.combo) || spec.label;
  } catch {
    return spec.label;
  }
}

export interface WorkspaceShortcutHandlers {
  duplicate?: () => void;
  rename?: () => void;
  moveTo?: () => void;
  navBack?: () => void;
  navForward?: () => void;
  findInPage?: () => void;
  /** Optional guard predicate (e.g. active modal dialog or active IME composition). */
  isBlocked?: () => boolean;
}

/**
 * Binds any provided workspace shortcut handlers via NSH native `keymap.bind` using each
 * shortcut's editing/IME guard policy, and returns a single cleanup function.
 */
export function registerWorkspaceShortcuts(handlers: WorkspaceShortcutHandlers): () => void {
  const unbinders: Array<() => void> = [];
  for (const spec of WORKSPACE_SHORTCUTS) {
    const handler = handlers[spec.action];
    if (!handler) continue;
    const unbind = keymap.bind(
      spec.combo,
      () => {
        if (handlers.isBlocked?.()) return;
        handler();
      },
      { when: spec.when },
    );
    unbinders.push(unbind);
  }
  return () => {
    for (const unbind of unbinders) {
      unbind();
    }
  };
}
