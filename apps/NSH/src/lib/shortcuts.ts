/**
 * Single source of truth for global workbench shortcuts and the 5-layer EscapeDismissStack.
 *
 * - All shell tooltips, CommandPalette keycaps, and native macOS menus read shortcut metadata
 *   from `WORKBENCH_COMMANDS` (zero hardcoded `"⌘..."` strings across `src/shell/**`).
 * - Single global `escape` binding dispatches through `EscapeDismissStack` in strict priority order:
 *     5: Popover / Floating Menu / Notification Sheet
 *     4: Modal Dialog (CommandPalette / QuickCapture / ProfileEditor / QuitConfirm)
 *     3: Inline Edit / Active Selection / Mention / Slash
 *     2: Zen Mode / Right Preview / Inspector Full View
 *     1: Abort Active Streaming Generation
 *   Each Escape press consumes AT MOST ONE layer (LIFO tie-breaker within equal priority).
 * - NSH automatically suppresses shortcuts during active CJK IME composition (including `when: "always"`).
 */
import { keymap } from "nsh";
import { profileEditorOpen } from "./profile";
import {
  commandPaletteOpen,
  goBack,
  goForward,
  inspectorFullView,
  navigate,
  notificationsOpen,
  quickCaptureOpen,
  quitConfirmOpen,
  requestNewItem,
  requestThreadSwitch,
  toggleInspector,
  toggleInspectorFullView,
  toggleSidebarCollapsed,
  zenMode,
} from "./store";
import type { WorkbenchRoute } from "./types";

/* ── 5-Layer Global Escape Arbitration Stack ──────────────────────────── */

export const ESCAPE_PRIORITY = {
  /** Priority 1: Interrupt active streaming generation. */
  STREAM_ABORT: 1,
  /** Priority 2: Exit Zen mode or close right preview/expanded inspector. */
  ZEN_OR_PREVIEW: 2,
  /** Priority 3: Exit inline edit mode, cancel rename/find, or clear selection. */
  INLINE_EDIT: 3,
  /** Priority 4: Close modal dialogs (ToneDialog, CommandPalette, QuickCapture). */
  DIALOG: 4,
  /** Priority 5: Close floating Popover, ContextMenu, or Notification drawer. */
  POPOVER: 5,
} as const;

export type EscapeLayerPriority = 1 | 2 | 3 | 4 | 5 | number;
export type EscapeLayerHandler = () => boolean | void;

interface EscapeLayerEntry {
  id: number;
  priority: EscapeLayerPriority;
  order: number;
  handler: EscapeLayerHandler;
}

const escapeLayers: EscapeLayerEntry[] = [];
let escapeLayerSeq = 0;

/**
 * Registers a dismissible Escape layer with priority (5 highest → 1 lowest).
 * Within the same priority, the most recently registered layer runs first (LIFO).
 * Return `false` from `handler` to decline handling and fall through to the next layer;
 * returning `true` or `undefined` (`void`) marks the Escape press as consumed.
 */
export function registerEscapeLayer(
  priority: EscapeLayerPriority,
  handler: EscapeLayerHandler,
): () => void {
  escapeLayerSeq += 1;
  const entry: EscapeLayerEntry = {
    id: escapeLayerSeq,
    priority,
    order: escapeLayerSeq,
    handler,
  };
  escapeLayers.push(entry);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const idx = escapeLayers.findIndex((item) => item.id === entry.id);
    if (idx >= 0) escapeLayers.splice(idx, 1);
  };
}

/**
 * Dispatches a single Escape key press through the 5-layer stack, stopping at the first
 * layer that consumes it. Returns `true` if a layer consumed the event.
 */
export function dispatchEscape(): boolean {
  if (escapeLayers.length === 0) return false;
  const ordered = [...escapeLayers].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.order - a.order;
  });
  for (const entry of ordered) {
    const res = entry.handler();
    if (res !== false) {
      return true;
    }
  }
  return false;
}

/** Returns current count of registered Escape layers (useful for diagnostics/tests). */
export function getEscapeLayerCount(): number {
  return escapeLayers.length;
}

/** Clears all registered Escape layers (test-only helper). */
export function clearEscapeLayersForTest(): void {
  escapeLayers.length = 0;
}

/* ── Single-Source-of-Truth Workbench Command & Shortcut Registry ─────── */

export type WorkbenchCommandId =
  | "command_palette.toggle"
  | "quick_capture.toggle"
  | "nav.preferences"
  | "nav.home"
  | "nav.back"
  | "nav.forward"
  | "nav.route_1"
  | "nav.route_2"
  | "nav.route_3"
  | "nav.route_4"
  | "nav.route_5"
  | "nav.route_6"
  | "nav.route_7"
  | "nav.route_8"
  | "nav.route_9"
  | "sidebar.cycle"
  | "inspector.toggle"
  | "inspector.full_view"
  | "item.new"
  | "zen.toggle"
  | "thread.prev"
  | "thread.next"
  | "quick_capture.submit"
  | "quick_capture.mode_note"
  | "quick_capture.mode_agent"
  | "quick_capture.mode_task"
  | "notifications.toggle"
  | "app.quit";

export interface WorkbenchCommandSpec {
  id: WorkbenchCommandId;
  /** NSH `keymap` chord syntax (`"mod+k"`, `"mod+shift+["`, `"alt+space"`). */
  combo: string;
  /** Fallback macOS glyph hint if `keymap.label` is unavailable in headless environments. */
  fallbackLabel: string;
  scope: "global" | "dialog" | "menu";
  route?: WorkbenchRoute;
}

const NUMBERED_ROUTES: readonly WorkbenchRoute[] = [
  "agent",
  "home",
  "workspace",
  "memory",
  "bots",
  "meetings",
  "approvals",
  "plugins",
  "settings",
] as const;

export const WORKBENCH_COMMANDS: readonly WorkbenchCommandSpec[] = [
  { id: "command_palette.toggle", combo: "mod+k", fallbackLabel: "⌘K", scope: "global" },
  { id: "quick_capture.toggle", combo: "alt+space", fallbackLabel: "⌥Space", scope: "menu" },
  { id: "nav.preferences", combo: "mod+,", fallbackLabel: "⌘,", scope: "global" },
  { id: "nav.home", combo: "mod+shift+h", fallbackLabel: "⇧⌘H", scope: "global" },
  { id: "nav.back", combo: "mod+[", fallbackLabel: "⌘[", scope: "global" },
  { id: "nav.forward", combo: "mod+]", fallbackLabel: "⌘]", scope: "global" },
  { id: "nav.route_1", combo: "mod+1", fallbackLabel: "⌘1", scope: "global", route: "agent" },
  { id: "nav.route_2", combo: "mod+2", fallbackLabel: "⌘2", scope: "global", route: "home" },
  { id: "nav.route_3", combo: "mod+3", fallbackLabel: "⌘3", scope: "global", route: "workspace" },
  { id: "nav.route_4", combo: "mod+4", fallbackLabel: "⌘4", scope: "global", route: "memory" },
  { id: "nav.route_5", combo: "mod+5", fallbackLabel: "⌘5", scope: "global", route: "bots" },
  { id: "nav.route_6", combo: "mod+6", fallbackLabel: "⌘6", scope: "global", route: "meetings" },
  { id: "nav.route_7", combo: "mod+7", fallbackLabel: "⌘7", scope: "global", route: "approvals" },
  { id: "nav.route_8", combo: "mod+8", fallbackLabel: "⌘8", scope: "global", route: "plugins" },
  { id: "nav.route_9", combo: "mod+9", fallbackLabel: "⌘9", scope: "global", route: "settings" },
  { id: "sidebar.cycle", combo: "mod+\\", fallbackLabel: "⌘\\", scope: "global" },
  { id: "inspector.toggle", combo: "mod+j", fallbackLabel: "⌘J", scope: "global" },
  { id: "inspector.full_view", combo: "mod+shift+f", fallbackLabel: "⇧⌘F", scope: "global" },
  { id: "item.new", combo: "mod+n", fallbackLabel: "⌘N", scope: "global" },
  { id: "zen.toggle", combo: "mod+shift+z", fallbackLabel: "⇧⌘Z", scope: "global" },
  { id: "thread.prev", combo: "mod+shift+[", fallbackLabel: "⇧⌘[", scope: "global" },
  { id: "thread.next", combo: "mod+shift+]", fallbackLabel: "⇧⌘]", scope: "global" },
  { id: "quick_capture.submit", combo: "mod+enter", fallbackLabel: "⌘↵", scope: "dialog" },
  { id: "quick_capture.mode_note", combo: "mod+1", fallbackLabel: "⌘1", scope: "dialog" },
  { id: "quick_capture.mode_agent", combo: "mod+2", fallbackLabel: "⌘2", scope: "dialog" },
  { id: "quick_capture.mode_task", combo: "mod+3", fallbackLabel: "⌘3", scope: "dialog" },
  { id: "notifications.toggle", combo: "mod+shift+n", fallbackLabel: "⇧⌘N", scope: "global" },
  { id: "app.quit", combo: "mod+q", fallbackLabel: "⌘Q", scope: "menu" },
] as const;

export const WORKBENCH_COMMAND_MAP: Readonly<Record<WorkbenchCommandId, WorkbenchCommandSpec>> =
  Object.fromEntries(WORKBENCH_COMMANDS.map((spec) => [spec.id, spec])) as Readonly<
    Record<WorkbenchCommandId, WorkbenchCommandSpec>
  >;

const ROUTE_TO_COMMAND_ID: Partial<Record<WorkbenchRoute, WorkbenchCommandId>> = {
  agent: "nav.route_1",
  home: "nav.route_2",
  workspace: "nav.route_3",
  pages: "nav.route_3",
  tables: "nav.route_3",
  files: "nav.route_3",
  memory: "nav.route_4",
  bots: "nav.route_5",
  meetings: "nav.route_6",
  approvals: "nav.route_7",
  plugins: "nav.route_8",
  settings: "nav.preferences",
};

/** Returns the NSH `keymap` chord string for a registered workbench command. */
export function getWorkbenchShortcutCombo(id: WorkbenchCommandId): string {
  return WORKBENCH_COMMAND_MAP[id].combo;
}

/** Returns the platform-formatted keycap hint (`⌘K`, `⇧⌘[`, `Ctrl+K`, etc.) for a command. */
export function getWorkbenchShortcutLabel(id: WorkbenchCommandId): string {
  const spec = WORKBENCH_COMMAND_MAP[id];
  try {
    return keymap.label(spec.combo) || spec.fallbackLabel;
  } catch {
    return spec.fallbackLabel;
  }
}

/** Returns the NSH `keymap` chord string for a primary navigation route, if assigned. */
export function getRouteShortcutCombo(route: WorkbenchRoute): string | undefined {
  const cmdId = ROUTE_TO_COMMAND_ID[route];
  return cmdId ? getWorkbenchShortcutCombo(cmdId) : undefined;
}

/** Returns the platform-formatted keycap hint for a primary navigation route, if assigned. */
export function getRouteShortcutLabel(route: WorkbenchRoute): string | undefined {
  const cmdId = ROUTE_TO_COMMAND_ID[route];
  return cmdId ? getWorkbenchShortcutLabel(cmdId) : undefined;
}

/** Alias for `dispatchEscape` preserved for callers referencing the legacy name. */
export const dispatchEscapeDismiss = dispatchEscape;

/**
 * Binds all primary workbench shortcuts and registers the shell's default Escape layers,
 * returning a single cleanup function.
 * Note: `mod+q` is system-reserved on macOS (cannot be passed to `keymap.bind`);
 * Quit with active-recording / active-run guard is handled by `Application.on("quitRequest")`
 * and `Menu.setApplicationMenu`.
 */
export function registerWorkbenchShortcuts(): () => void {
  const unregisterShellEscapes: Array<() => void> = [
    // Priority 5: Notification sheet / Popovers
    registerEscapeLayer(ESCAPE_PRIORITY.POPOVER, () => {
      if (!notificationsOpen()) return false;
      notificationsOpen.set(false);
      return true;
    }),
    // Priority 4: Modal dialogs (one layer per Escape press)
    registerEscapeLayer(ESCAPE_PRIORITY.DIALOG, () => {
      if (quitConfirmOpen()) {
        quitConfirmOpen.set(false);
        return true;
      }
      if (profileEditorOpen()) {
        profileEditorOpen.set(false);
        return true;
      }
      if (quickCaptureOpen()) {
        quickCaptureOpen.set(false);
        return true;
      }
      if (commandPaletteOpen()) {
        commandPaletteOpen.set(false);
        return true;
      }
      return false;
    }),
    // Priority 2: Expanded inspector full-view or Zen mode
    registerEscapeLayer(ESCAPE_PRIORITY.ZEN_OR_PREVIEW, () => {
      if (inspectorFullView()) {
        inspectorFullView.set(false);
        return true;
      }
      if (zenMode()) {
        zenMode.set(false);
        return true;
      }
      return false;
    }),
  ];

  const bindings: Record<string, () => void> = {
    [getWorkbenchShortcutCombo("command_palette.toggle")]: () => {
      notificationsOpen.set(false);
      commandPaletteOpen.update((v) => !v);
    },
    [getWorkbenchShortcutCombo("nav.preferences")]: () => navigate("settings"),
    [getWorkbenchShortcutCombo("sidebar.cycle")]: () => toggleSidebarCollapsed(),
    "mod+shift+s": () => toggleSidebarCollapsed(),
    [getWorkbenchShortcutCombo("inspector.toggle")]: () => toggleInspector(),
    [getWorkbenchShortcutCombo("inspector.full_view")]: () => toggleInspectorFullView(),
    [getWorkbenchShortcutCombo("item.new")]: () => requestNewItem(),
    [getWorkbenchShortcutCombo("nav.home")]: () => navigate("home"),
    [getWorkbenchShortcutCombo("zen.toggle")]: () => zenMode.update((v) => !v),
    [getWorkbenchShortcutCombo("nav.back")]: () => goBack(),
    [getWorkbenchShortcutCombo("nav.forward")]: () => goForward(),
    [getWorkbenchShortcutCombo("thread.prev")]: () => requestThreadSwitch("prev"),
    [getWorkbenchShortcutCombo("thread.next")]: () => requestThreadSwitch("next"),
    [getWorkbenchShortcutCombo("notifications.toggle")]: () =>
      notificationsOpen.update((v) => !v),
    escape: () => {
      dispatchEscape();
    },
  };

  NUMBERED_ROUTES.forEach((route, idx) => {
    bindings[`mod+${idx + 1}`] = () => navigate(route);
  });

  const unbindKeys = keymap.bind(bindings, { scope: "app" });

  return () => {
    unbindKeys();
    for (const unreg of unregisterShellEscapes) {
      unreg();
    }
  };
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
