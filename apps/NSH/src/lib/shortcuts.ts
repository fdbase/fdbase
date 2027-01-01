/**
 * Global workbench keyboard shortcuts & unified EscapeDismissStack (ZC-08).
 * - `WORKBENCH_COMMANDS` is the single source of truth for combos, labels, and menu bindings.
 * - `EscapeDismissStack` enforces strict 5-layer dismissal (one innermost layer per Escape press):
 *   P1 modals -> P2 anchored popovers / inline search / rename / find ->
 *   P3 edit / citations / selection -> P4 active stream abort -> P5 exit zenMode.
 * - NSH automatically suppresses shortcuts during active CJK IME composition (including `when: "always"`).
 */
import { keymap, signal } from "nsh";
import { profileEditorOpen } from "./profile";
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

/* ── ZC-08: Single Source of Truth — WORKBENCH_COMMANDS ──────────────── */

export type WorkbenchCommandId =
  | "commandPalette"
  | "navBack"
  | "navForward"
  | "prevSession"
  | "nextSession"
  | "toggleSidebar"
  | "toggleInspector"
  | "globalSearch"
  | "findInPage"
  | "newItem"
  | "toggleZen"
  | "navHome"
  | "quickCapture"
  | "openSettings"
  | "toggleMute"
  | "toggleTerminal"
  | "cycleModel"
  | "shortcutsHelp"
  | "quit"
  | "navAgent"
  | "navHomeSlot"
  | "navWorkspace"
  | "navMemory"
  | "navBots"
  | "navMeetings"
  | "navApprovals"
  | "navPlugins"
  | "navSettingsSlot"
  | "quickCaptureSubmit";

export interface WorkbenchCommandSpec {
  id: WorkbenchCommandId;
  combo: string;
  fallbackLabel: string;
  scope?: "app" | "global" | "local";
}

export const WORKBENCH_COMMANDS: Readonly<Record<WorkbenchCommandId, WorkbenchCommandSpec>> = {
  commandPalette: { id: "commandPalette", combo: "mod+k", fallbackLabel: "⌘K", scope: "app" },
  navBack: { id: "navBack", combo: "mod+[", fallbackLabel: "⌘[", scope: "app" },
  navForward: { id: "navForward", combo: "mod+]", fallbackLabel: "⌘]", scope: "app" },
  prevSession: { id: "prevSession", combo: "mod+shift+[", fallbackLabel: "⇧⌘[", scope: "app" },
  nextSession: { id: "nextSession", combo: "mod+shift+]", fallbackLabel: "⇧⌘]", scope: "app" },
  toggleSidebar: { id: "toggleSidebar", combo: "mod+\\", fallbackLabel: "⌘\\", scope: "app" },
  toggleInspector: { id: "toggleInspector", combo: "mod+j", fallbackLabel: "⌘J", scope: "app" },
  globalSearch: { id: "globalSearch", combo: "mod+shift+f", fallbackLabel: "⇧⌘F", scope: "app" },
  findInPage: { id: "findInPage", combo: "mod+f", fallbackLabel: "⌘F", scope: "app" },
  newItem: { id: "newItem", combo: "mod+n", fallbackLabel: "⌘N", scope: "app" },
  toggleZen: { id: "toggleZen", combo: "mod+shift+z", fallbackLabel: "⇧⌘Z", scope: "app" },
  navHome: { id: "navHome", combo: "mod+shift+h", fallbackLabel: "⇧⌘H", scope: "app" },
  quickCapture: { id: "quickCapture", combo: "alt+space", fallbackLabel: "⌥Space", scope: "global" },
  openSettings: { id: "openSettings", combo: "mod+,", fallbackLabel: "⌘,", scope: "app" },
  toggleMute: { id: "toggleMute", combo: "mod+m", fallbackLabel: "⌘M", scope: "app" },
  toggleTerminal: { id: "toggleTerminal", combo: "ctrl+t", fallbackLabel: "⌃T", scope: "app" },
  cycleModel: { id: "cycleModel", combo: "ctrl+shift+m", fallbackLabel: "⌃⇧M", scope: "app" },
  shortcutsHelp: { id: "shortcutsHelp", combo: "mod+/", fallbackLabel: "⌘/", scope: "app" },
  quit: { id: "quit", combo: "mod+q", fallbackLabel: "⌘Q", scope: "app" },
  navAgent: { id: "navAgent", combo: "mod+1", fallbackLabel: "⌘1", scope: "app" },
  navHomeSlot: { id: "navHomeSlot", combo: "mod+2", fallbackLabel: "⌘2", scope: "app" },
  navWorkspace: { id: "navWorkspace", combo: "mod+3", fallbackLabel: "⌘3", scope: "app" },
  navMemory: { id: "navMemory", combo: "mod+4", fallbackLabel: "⌘4", scope: "app" },
  navBots: { id: "navBots", combo: "mod+5", fallbackLabel: "⌘5", scope: "app" },
  navMeetings: { id: "navMeetings", combo: "mod+6", fallbackLabel: "⌘6", scope: "app" },
  navApprovals: { id: "navApprovals", combo: "mod+7", fallbackLabel: "⌘7", scope: "app" },
  navPlugins: { id: "navPlugins", combo: "mod+8", fallbackLabel: "⌘8", scope: "app" },
  navSettingsSlot: { id: "navSettingsSlot", combo: "mod+9", fallbackLabel: "⌘9", scope: "app" },
  quickCaptureSubmit: { id: "quickCaptureSubmit", combo: "mod+enter", fallbackLabel: "⌘↩", scope: "local" },
} as const;

export const ROUTE_COMMAND_IDS: Readonly<Partial<Record<WorkbenchRoute, WorkbenchCommandId>>> = {
  agent: "navAgent",
  home: "navHomeSlot",
  workspace: "navWorkspace",
  memory: "navMemory",
  bots: "navBots",
  meetings: "navMeetings",
  approvals: "navApprovals",
  plugins: "navPlugins",
  settings: "openSettings",
};

/** Returns platform-formatted shortcut hint from `WORKBENCH_COMMANDS` via `keymap.label()`. */
export function getWorkbenchShortcutLabel(id: WorkbenchCommandId): string {
  const spec = WORKBENCH_COMMANDS[id];
  try {
    return keymap.label(spec.combo) || spec.fallbackLabel;
  } catch {
    return spec.fallbackLabel;
  }
}

/** Reactive bus for view-scoped workbench commands (session switch, find, mute, terminal, model). */
export const workbenchCommandEvent = signal<{ id: WorkbenchCommandId; seq: number } | null>(null);
let commandSeq = 0;

export function emitWorkbenchCommand(id: WorkbenchCommandId): void {
  commandSeq += 1;
  workbenchCommandEvent.set({ id, seq: commandSeq });
}

/* ── ZC-08: 5-Layer EscapeDismissStack ────────────────────────────────── */

/**
 * 1: Modals (Dialog / Sheet / CommandPalette / QuickCapture / QuitConfirm / ProfileEditor)
 * 2: Anchored popovers / inline search / rename / in-page find
 * 3: Active edit / citations / multi-selection
 * 4: Active stream abort (Agent / Bot streaming generation)
 * 5: Exit zenMode
 */
export type EscapeDismissLayer = 1 | 2 | 3 | 4 | 5;

interface EscapeDismissEntry {
  key: string;
  layer: EscapeDismissLayer;
  order: number;
  handler: () => boolean | void;
}

const escapeEntries = new Map<string, EscapeDismissEntry>();
let escapeOrderSeq = 0;

export function registerEscapeDismiss(
  layer: EscapeDismissLayer,
  handler: () => boolean | void,
  id?: string,
): () => void {
  escapeOrderSeq += 1;
  const key = id ?? `esc-${layer}-${escapeOrderSeq}`;
  escapeEntries.set(key, { key, layer, order: escapeOrderSeq, handler });
  return () => {
    const existing = escapeEntries.get(key);
    if (existing && existing.handler === handler) {
      escapeEntries.delete(key);
    }
  };
}

export function resetEscapeDismissStackForTest(): void {
  escapeEntries.clear();
}

function runRegisteredLayer(layer: EscapeDismissLayer): boolean {
  const candidates = Array.from(escapeEntries.values())
    .filter((entry) => entry.layer === layer)
    .sort((a, b) => b.order - a.order);
  for (const entry of candidates) {
    const handled = entry.handler();
    if (handled === true) return true;
  }
  return false;
}

/**
 * Dispatches one Escape key press through the 5-layer stack.
 * Strictly consumes only the single innermost active layer per press.
 */
export function dispatchEscapeDismiss(): boolean {
  // Layer 1: Modals (registered handlers first, then core shell modal signals)
  if (runRegisteredLayer(1)) return true;
  if (quitConfirmOpen()) {
    quitConfirmOpen.set(false);
    return true;
  }
  if (profileEditorOpen()) {
    profileEditorOpen.set(false);
    return true;
  }
  if (commandPaletteOpen()) {
    commandPaletteOpen.set(false);
    return true;
  }
  if (quickCaptureOpen()) {
    quickCaptureOpen.set(false);
    return true;
  }
  if (notificationsOpen()) {
    notificationsOpen.set(false);
    return true;
  }

  // Layer 2: Anchored popovers / inline search / rename / find bar
  if (runRegisteredLayer(2)) return true;

  // Layer 3: Edit mode / citations / multi-selection
  if (runRegisteredLayer(3)) return true;

  // Layer 4: Active stream abort
  if (runRegisteredLayer(4)) return true;

  // Layer 5: Exit zenMode
  if (runRegisteredLayer(5)) return true;
  if (zenMode()) {
    zenMode.set(false);
    return true;
  }

  return false;
}

const NUMBERED_ROUTES: { route: WorkbenchRoute; cmd: WorkbenchCommandId }[] = [
  { route: "agent", cmd: "navAgent" },
  { route: "home", cmd: "navHomeSlot" },
  { route: "workspace", cmd: "navWorkspace" },
  { route: "memory", cmd: "navMemory" },
  { route: "bots", cmd: "navBots" },
  { route: "meetings", cmd: "navMeetings" },
  { route: "approvals", cmd: "navApprovals" },
  { route: "plugins", cmd: "navPlugins" },
  { route: "settings", cmd: "navSettingsSlot" },
];

/**
 * Binds all primary workbench shortcuts from `WORKBENCH_COMMANDS` and returns a single unbind function.
 * Note: `mod+q` is system-reserved on macOS (cannot be passed to `keymap.bind`);
 * Quit with active-work guard is handled by `Application.on("quitRequest")` and `Menu.setApplicationMenu`.
 */
export function registerWorkbenchShortcuts(): () => void {
  const bindings: Record<string, () => void> = {
    [WORKBENCH_COMMANDS.commandPalette.combo]: () => {
      notificationsOpen.set(false);
      commandPaletteOpen.update((v) => !v);
    },
    [WORKBENCH_COMMANDS.openSettings.combo]: () => navigate("settings"),
    [WORKBENCH_COMMANDS.toggleSidebar.combo]: () => toggleSidebarCollapsed(),
    "mod+shift+s": () => toggleSidebarCollapsed(),
    [WORKBENCH_COMMANDS.toggleInspector.combo]: () => toggleInspector(),
    [WORKBENCH_COMMANDS.newItem.combo]: () => requestNewItem(),
    [WORKBENCH_COMMANDS.navHome.combo]: () => navigate("home"),
    [WORKBENCH_COMMANDS.toggleZen.combo]: () => zenMode.update((v) => !v),
    [WORKBENCH_COMMANDS.navBack.combo]: () => goBack(),
    [WORKBENCH_COMMANDS.navForward.combo]: () => goForward(),
    [WORKBENCH_COMMANDS.prevSession.combo]: () => emitWorkbenchCommand("prevSession"),
    [WORKBENCH_COMMANDS.nextSession.combo]: () => emitWorkbenchCommand("nextSession"),
    [WORKBENCH_COMMANDS.globalSearch.combo]: () => {
      notificationsOpen.set(false);
      commandPaletteOpen.set(true);
      emitWorkbenchCommand("globalSearch");
    },
    [WORKBENCH_COMMANDS.findInPage.combo]: () => emitWorkbenchCommand("findInPage"),
    [WORKBENCH_COMMANDS.toggleMute.combo]: () => emitWorkbenchCommand("toggleMute"),
    [WORKBENCH_COMMANDS.toggleTerminal.combo]: () => emitWorkbenchCommand("toggleTerminal"),
    [WORKBENCH_COMMANDS.cycleModel.combo]: () => emitWorkbenchCommand("cycleModel"),
    [WORKBENCH_COMMANDS.shortcutsHelp.combo]: () => {
      notificationsOpen.set(false);
      commandPaletteOpen.set(true);
      emitWorkbenchCommand("shortcutsHelp");
    },
    escape: () => {
      dispatchEscapeDismiss();
    },
  };

  for (const item of NUMBERED_ROUTES) {
    bindings[WORKBENCH_COMMANDS[item.cmd].combo] = () => navigate(item.route);
  }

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
