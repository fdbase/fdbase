/**
 * Core types & ADR-0008 plugin-aligned tab taxonomy for the Global Companion Side Pane.
 * See `docs/design/side-pane.md` §§1–5 and `docs/adr/0008-unified-agent-hub-and-parent-child-plugins.md`.
 */
import type { JSX } from "nsh";
import type { WorkbenchRoute } from "../../lib/types";
import type { ToneIconName } from "../../ui";

/** 13 first-class Tab Kinds aligned 1:1 with the ADR-0008 two-layer parent-child plugin tree. */
export type SidePaneTabKind =
  | "new_tab"
  | "workspace_doc"
  | "workspace_table"
  | "meeting"
  | "calendar_event"
  | "agent_chat"
  | "agent_inspect"
  | "workflow_run"
  | "local_file"
  | "git_diff"
  | "terminal"
  | "worktrees"
  | "plugin_view";

/**
 * Tab visibility & retention scope:
 * - `"workspace"`: persists across all business routes in the active Space.
 * - `"session"`: soft-bound to the active Agent conversation (`sessionId`), hidden outside
 *   the `agent` route unless promoted via `pinned = true`.
 */
export type SidePaneTabScope = "workspace" | "session";

export interface SidePaneTabDescriptor {
  /** Stable single-instance deduplication key (URI, `file:<path>`, `diff:session`, `plugin:<id>`, etc.). */
  key: string;
  kind: SidePaneTabKind;
  title: string;
  subtitle?: string;
  icon?: ToneIconName;
  scope?: SidePaneTabScope;
  /** Conversation ID for `scope === "session"` tabs. */
  sessionId?: string | null;
  /** Pinned tabs are promoted to workspace-level persistence across routes and sessions. */
  pinned?: boolean;
  /** Optional resource URI (`fdb://...`, local path, or extension URI). */
  uri?: string;
  /** Serializable payload consumed by the registered tab renderer. */
  meta?: Record<string, unknown>;
}

export interface SidePaneTab extends SidePaneTabDescriptor {
  id: string;
  scope: SidePaneTabScope;
  pinned: boolean;
  openedAt: number;
  lastActiveAt: number;
}

export interface SidePaneRecentClosedEntry {
  tab: SidePaneTab;
  closedAt: number;
}

export interface SidePaneKindMeta {
  kind: SidePaneTabKind;
  defaultIcon: ToneIconName;
  /** ADR-0008 canonical or aliased plugin ID gating this tab kind (`null` = shell built-in). */
  pluginId: string | null;
  /** Requires local desktop compute / CLI harness capability. */
  requiresLocalHarness: boolean;
  defaultScope: SidePaneTabScope;
  /** Keep tab component mounted when inactive/collapsed (preserves PTY & draft state). */
  keepAlive: boolean;
}

export const SIDE_PANE_KIND_META: Readonly<Record<SidePaneTabKind, SidePaneKindMeta>> =
  Object.freeze({
    new_tab: {
      kind: "new_tab",
      defaultIcon: "file",
      pluginId: null,
      requiresLocalHarness: false,
      defaultScope: "workspace",
      keepAlive: false,
    },
    workspace_doc: {
      kind: "workspace_doc",
      defaultIcon: "file-text",
      pluginId: "core.workspace",
      requiresLocalHarness: false,
      defaultScope: "workspace",
      keepAlive: false,
    },
    workspace_table: {
      kind: "workspace_table",
      defaultIcon: "table-2",
      pluginId: "core.tables",
      requiresLocalHarness: false,
      defaultScope: "workspace",
      keepAlive: false,
    },
    meeting: {
      kind: "meeting",
      defaultIcon: "mic",
      pluginId: "core.meetings",
      requiresLocalHarness: false,
      defaultScope: "workspace",
      keepAlive: false,
    },
    calendar_event: {
      kind: "calendar_event",
      defaultIcon: "calendar",
      pluginId: "core.calendar",
      requiresLocalHarness: false,
      defaultScope: "workspace",
      keepAlive: false,
    },
    agent_chat: {
      kind: "agent_chat",
      defaultIcon: "message-square",
      pluginId: "core.agent",
      requiresLocalHarness: false,
      defaultScope: "workspace",
      keepAlive: true,
    },
    agent_inspect: {
      kind: "agent_inspect",
      defaultIcon: "cpu",
      pluginId: "core.agent",
      requiresLocalHarness: false,
      defaultScope: "session",
      keepAlive: false,
    },
    workflow_run: {
      kind: "workflow_run",
      defaultIcon: "workflow",
      pluginId: "core.agent.workflows",
      requiresLocalHarness: false,
      defaultScope: "workspace",
      keepAlive: false,
    },
    local_file: {
      kind: "local_file",
      defaultIcon: "file",
      pluginId: "core.agent.harness",
      requiresLocalHarness: true,
      defaultScope: "workspace",
      keepAlive: false,
    },
    git_diff: {
      kind: "git_diff",
      defaultIcon: "git-branch",
      pluginId: "core.agent.harness",
      requiresLocalHarness: true,
      defaultScope: "session",
      keepAlive: false,
    },
    terminal: {
      kind: "terminal",
      defaultIcon: "terminal",
      pluginId: "core.agent.harness",
      requiresLocalHarness: true,
      defaultScope: "workspace",
      keepAlive: true,
    },
    worktrees: {
      kind: "worktrees",
      defaultIcon: "layers",
      pluginId: "core.agent.harness",
      requiresLocalHarness: true,
      defaultScope: "workspace",
      keepAlive: false,
    },
    plugin_view: {
      kind: "plugin_view",
      defaultIcon: "blocks",
      pluginId: null,
      requiresLocalHarness: false,
      defaultScope: "workspace",
      keepAlive: false,
    },
  });

export function defaultScopeForTabKind(
  kind: SidePaneTabKind,
  meta?: Record<string, unknown>,
): SidePaneTabScope {
  if (kind === "agent_chat" && Boolean(meta?.isWorker)) return "session";
  if (kind === "terminal" && Boolean(meta?.isBgTask || meta?.bgTaskId)) return "session";
  return SIDE_PANE_KIND_META[kind].defaultScope;
}

export function defaultIconForTabKind(kind: SidePaneTabKind): ToneIconName {
  return SIDE_PANE_KIND_META[kind].defaultIcon;
}

/** Routes where the Global Side Pane auto-suspends without destroying PTY or tab state. */
export const SIDE_PANE_SUSPENDED_ROUTES: ReadonlySet<WorkbenchRoute> = new Set<WorkbenchRoute>([
  "settings",
  "plugins",
]);

export const SIDE_PANE_MIN_WIDTH = 280;
export const SIDE_PANE_DEFAULT_WIDTH = 440;
export const SIDE_PANE_MAX_WIDTH = 860;
export const SIDE_PANE_MAX_RECENT_CLOSED = 12;
export const SIDE_PANE_NEW_TAB_KEY = "shell:new_tab";

export interface SidePaneRendererContext {
  tab: SidePaneTab;
  isActive: boolean;
  closeSelf: () => void;
  replaceSelf: (next: SidePaneTabDescriptor) => void;
  openTab: (desc: SidePaneTabDescriptor) => SidePaneTab;
}

export type SidePaneTabRenderer = (ctx: SidePaneRendererContext) => JSX.Element;

export interface SidePaneLauncherItem {
  id: string;
  kind: SidePaneTabKind;
  label: () => string;
  description?: () => string;
  icon: ToneIconName;
  /** `"primary"` renders in the single 4-card row; `"overflow"` renders in the `...` popover. */
  placement: "primary" | "overflow";
  order: number;
  pluginId?: string | null;
  requiresLocalHarness?: boolean;
  isEnabled?: () => boolean;
  createDescriptor: () => SidePaneTabDescriptor;
}

export interface SidePaneRecommendationItem {
  id: string;
  kind: SidePaneTabKind;
  title: string;
  subtitle?: string;
  badge?: string;
  icon: ToneIconName;
  priority: number;
  descriptor: SidePaneTabDescriptor;
}

export type SidePaneRecommendationProvider = () => readonly SidePaneRecommendationItem[];
