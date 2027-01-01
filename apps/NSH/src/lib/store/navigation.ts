/**
 * Navigation history, canonical routing, shell chrome toggles, window lifecycle,
 * narrow-window collapse, highlight target, and deep-link queue signals.
 */
import { batch, computed, signal, Storage } from "nsh";
import { animateLayout } from "../../ui/motion";
import { nativeBridge } from "../native";
import type {
  CanonicalSettingsSection,
  ComputeNodeStatus,
  RouteParams,
  SettingsSection,
  SidebarMode,
  WorkbenchRoute,
} from "../types";
import {
  NARROW_WINDOW_BREAKPOINT,
  PREF_ROUTE,
  PREF_SIDEBAR,
  PREF_SIDEBAR_MODE,
  PREF_WINDOW_BOUNDS,
  type HighlightTarget,
  type HistoryEntry,
  type PendingDeepLinkEntry,
  type PendingPairLink,
  type QuickCaptureDraft,
  type WindowBoundsRect,
} from "./types";

export const VALID_ROUTES = new Set<WorkbenchRoute>([
  "home",
  "workspace",
  "pages",
  "tables",
  "files",
  "memory",
  "agent",
  "bots",
  "calendar",
  "meetings",
  "workflows",
  "approvals",
  "plugins",
  "settings",
]);

/** Normalizes legacy settings section IDs onto the canonical 14-item navigation set. */
export function canonicalizeSettingsSection(
  section?: SettingsSection | null,
): CanonicalSettingsSection {
  switch (section) {
    case "providers":
    case "ai":
      return "models";
    case "network":
      return "general";
    case "harness":
      return "engines";
    case "trust":
      return "permissions";
    case "general":
    case "appearance":
    case "models":
    case "plugins":
    case "mcp":
    case "skills":
    case "engines":
    case "permissions":
    case "servers":
    case "compute":
    case "audio":
    case "usage":
    case "approvals":
    case "diagnostics":
      return section;
    default:
      return "general";
  }
}

/** Maps legacy parallel routes (`pages`/`tables`/`files`) into the unified `workspace` route. */
export function resolveCanonicalRoute(
  route: WorkbenchRoute,
  params: RouteParams = {},
): { route: WorkbenchRoute; params: RouteParams } {
  if (route === "pages") {
    return {
      route: "workspace",
      params: { ...params, workspaceKind: params.workspaceKind ?? "page" },
    };
  }
  if (route === "tables") {
    return {
      route: "workspace",
      params: { ...params, workspaceKind: params.workspaceKind ?? "table" },
    };
  }
  if (route === "files") {
    return {
      route: "workspace",
      params: { ...params, workspaceKind: params.workspaceKind ?? "file" },
    };
  }
  if (route === "bots") {
    return {
      route: "agent",
      params: { ...params, agentSubMode: params.agentSubMode ?? "bots" },
    };
  }
  if (route === "workflows") {
    return {
      route: "agent",
      params: { ...params, agentSubMode: params.agentSubMode ?? "workflows" },
    };
  }
  if (route === "approvals") {
    return {
      route: "settings",
      params: {
        ...params,
        settingsSection: canonicalizeSettingsSection(params.settingsSection ?? "approvals"),
      },
    };
  }
  if (route === "settings") {
    const requested = params.settingsSection;
    if (requested) {
      const canonicalSection = canonicalizeSettingsSection(requested);
      const nextParams: RouteParams = {
        ...params,
        settingsSection: canonicalSection,
      };
      if (requested === "network" && !nextParams.anchor) {
        nextParams.anchor = "network-proxy";
      }
      return { route, params: nextParams };
    }
  }
  return { route, params };
}

/* ── Navigation & Shell Chrome Signals ────────────────────────────────── */

const historyStack = signal<HistoryEntry[]>([{ route: "home", params: {} }]);
const historyIndex = signal<number>(0);
const lastWorkspaceEntry = signal<HistoryEntry>({ route: "home", params: {} });

export function resetNavigationHistory(entry: HistoryEntry): void {
  historyStack.set([entry]);
  historyIndex.set(0);
  if (entry.route !== "settings") {
    lastWorkspaceEntry.set(entry);
  }
}

export const activeEntry = computed<HistoryEntry>(
  () => historyStack()[historyIndex()] ?? { route: "home", params: {} },
);
export const activeRoute = computed<WorkbenchRoute>(() => activeEntry().route);
export const activeRouteParams = computed<RouteParams>(() => activeEntry().params);
export const previousWorkspaceRoute = computed<WorkbenchRoute>(() => lastWorkspaceEntry().route);
export const canGoBack = computed<boolean>(() => historyIndex() > 0);
export const canGoForward = computed<boolean>(() => historyIndex() < historyStack().length - 1);

export const zenMode = signal<boolean>(false);
export const sidebarMode = signal<SidebarMode>("expanded");
export const sidebarCollapsed = computed<boolean>(() => sidebarMode() === "hidden");
export const inspectorOpen = signal<boolean>(false);
export const inspectorFullView = signal<boolean>(false);
export const commandPaletteOpen = signal<boolean>(false);
export const quickCaptureOpen = signal<boolean>(false);

/** ZC-08: QuickCapture draft preserved across accidental close; cleared only on successful submit or explicit reset. */
export const quickCaptureDraft = signal<QuickCaptureDraft>({
  mode: "note",
  title: "",
  body: "",
});
export const notificationsOpen = signal<boolean>(false);
export const quitConfirmOpen = signal<boolean>(false);

/** Clears QuickCapture text draft after successful submission (Esc preserves draft). */
export function clearQuickCaptureDraft(): void {
  quickCaptureDraft.update((prev) => ({ ...prev, title: "", body: "" }));
}

/* ── Window Lifecycle, Narrow-Window Collapse & Navigation Generation ── */

export const windowFocused = signal<boolean>(true);
export const windowMinimized = signal<boolean>(false);
export const windowActive = computed<boolean>(() => windowFocused() && !windowMinimized());
export const windowMode = signal<"normal" | "maximized" | "fullScreen">("normal");
export const windowBounds = signal<WindowBoundsRect | null>(null);
export const persistedWindowBounds = signal<WindowBoundsRect | null>(null);
export const windowWidth = computed<number>(() => windowBounds()?.width ?? 1360);
export const isNarrowWindow = computed<boolean>(() => windowWidth() < NARROW_WINDOW_BREAKPOINT);

/** Non-destructive override when user explicitly cycles sidebar while narrow. */
const narrowSidebarOverride = signal<SidebarMode | null>(null);
let wasNarrowWindow = false;
let inspectorCollapsedByNarrow = false;
let windowBoundsPersistTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Effective sidebar display mode:
 * - On normal windows (`>= 920px`), mirrors persisted `sidebarMode()`.
 * - On narrow windows (`< 920px`), automatically collapses to `"hidden"` without overwriting
 *   the user's persisted `sidebarMode()` preference unless the user explicitly toggles it.
 */
export const effectiveSidebarMode = computed<SidebarMode>(() => {
  if (!isNarrowWindow()) return sidebarMode();
  const override = narrowSidebarOverride();
  if (override !== null) return override;
  return "hidden";
});

export const effectiveSidebarCollapsed = computed<boolean>(
  () => effectiveSidebarMode() === "hidden",
);

/** Monotonic generation counter incremented on user navigation to guard cold-start deep links. */
export const navigationGeneration = signal<number>(0);

export function bumpNavigationGeneration(): number {
  let next = 0;
  navigationGeneration.update((n) => {
    next = n + 1;
    return next;
  });
  return next;
}

/** Queued cold-start resource deep link waiting for `bootState() === "ready"`. */
export const pendingDeepLink = signal<PendingDeepLinkEntry | null>(null);

/** Pending highlight target consumed by views when arriving from OS/in-app notification or deep link. */
export const pendingHighlightTarget = signal<HighlightTarget | null>(null);
let highlightSeq = 0;
let highlightClearTimer: ReturnType<typeof setTimeout> | null = null;

export function setPendingHighlightTarget(
  target: Omit<HighlightTarget, "requestedAt" | "seq"> | null,
): void {
  if (highlightClearTimer) {
    clearTimeout(highlightClearTimer);
    highlightClearTimer = null;
  }
  if (!target) {
    pendingHighlightTarget.set(null);
    return;
  }
  highlightSeq += 1;
  const seq = highlightSeq;
  pendingHighlightTarget.set({
    ...target,
    requestedAt: Date.now(),
    seq,
  });
  highlightClearTimer = setTimeout(() => {
    if (pendingHighlightTarget()?.seq === seq) {
      pendingHighlightTarget.set(null);
    }
    highlightClearTimer = null;
  }, 3000);
}

export function clearPendingHighlightTarget(seq?: number): void {
  if (seq !== undefined && pendingHighlightTarget()?.seq !== seq) return;
  if (highlightClearTimer) {
    clearTimeout(highlightClearTimer);
    highlightClearTimer = null;
  }
  pendingHighlightTarget.set(null);
}

/** Pending `fdb://pair` payload received via deep link for onboarding/settings pre-fill. */
export const pendingPairLink = signal<PendingPairLink | null>(null);

/** Live compute node status pushed by `compute_node_state` EdgeEvents. */
export const computeNodeState = signal<ComputeNodeStatus | null>(null);

/** Monotonic counter bumped whenever backend data should refresh (e.g. after boot or SSE resync). */
export const dataRefreshTick = signal<number>(0);

export function triggerDataRefresh(): void {
  dataRefreshTick.update((n) => n + 1);
}

/** Contextual `⌘N` signal observed by active views to open their primary creation flow. */
export const newItemRequest = signal<{ route: WorkbenchRoute; seq: number }>({
  route: "home",
  seq: 0,
});

export function requestNewItem(route: WorkbenchRoute = activeRoute()): void {
  newItemRequest.update((prev) => ({ route, seq: prev.seq + 1 }));
}

/** Prev/next conversation switch trigger (`⇧⌘[` / `⇧⌘]`) consumed by AgentWorkbenchView. */
export const threadSwitchRequest = signal<{ direction: "prev" | "next"; seq: number }>({
  direction: "next",
  seq: 0,
});

export function requestThreadSwitch(direction: "prev" | "next"): void {
  threadSwitchRequest.update((prev) => ({ direction, seq: prev.seq + 1 }));
}

interface InspectorToggleDelegate {
  toggle: () => void;
  toggleFullView: () => void;
}
let inspectorToggleDelegate: InspectorToggleDelegate | null = null;

export function registerInspectorToggleDelegate(delegate: InspectorToggleDelegate | null): void {
  inspectorToggleDelegate = delegate;
}

export function toggleInspector(): void {
  if (inspectorToggleDelegate) {
    inspectorToggleDelegate.toggle();
    return;
  }
  animateLayout(200);
  inspectorOpen.update((v) => {
    const next = !v;
    if (!next) inspectorFullView.set(false);
    return next;
  });
}

export function toggleInspectorFullView(): void {
  if (inspectorToggleDelegate) {
    inspectorToggleDelegate.toggleFullView();
    return;
  }
  animateLayout(180);
  if (!inspectorOpen()) {
    inspectorOpen.set(true);
    inspectorFullView.set(true);
    return;
  }
  inspectorFullView.update((v) => !v);
}

export function navigate(
  route: WorkbenchRoute,
  params: RouteParams = {},
  options?: { bumpGeneration?: boolean },
): void {
  const canonical = resolveCanonicalRoute(route, params);
  if (options?.bumpGeneration !== false) {
    bumpNavigationGeneration();
  }
  batch(() => {
    const stack = historyStack().slice(0, historyIndex() + 1);
    const current = stack[stack.length - 1];
    if (current && current.route !== "settings") {
      lastWorkspaceEntry.set(current);
    }
    if (canonical.route !== "settings") {
      lastWorkspaceEntry.set(canonical);
    }
    if (
      current &&
      current.route === canonical.route &&
      JSON.stringify(current.params) === JSON.stringify(canonical.params)
    ) {
      return;
    }
    const nextStack = [...stack, canonical].slice(-64);
    historyStack.set(nextStack);
    historyIndex.set(nextStack.length - 1);
  });
  void Storage.setItem(PREF_ROUTE, canonical.route).catch(() => undefined);
  void nativeBridge.appStatePatch({ activeRoute: canonical.route }).catch(() => undefined);
}

/** Exits dedicated Settings view and returns to the previous non-settings workspace route. */
export function exitSettings(): void {
  const target = lastWorkspaceEntry();
  if (target && target.route !== "settings") {
    navigate(target.route, target.params);
    return;
  }
  navigate("home");
}

export function goBack(): void {
  if (historyIndex() > 0) {
    bumpNavigationGeneration();
    historyIndex.update((i) => i - 1);
    const landed = activeEntry();
    if (landed.route !== "settings") {
      lastWorkspaceEntry.set(landed);
    }
  }
}

export function goForward(): void {
  if (historyIndex() < historyStack().length - 1) {
    bumpNavigationGeneration();
    historyIndex.update((i) => i + 1);
    const landed = activeEntry();
    if (landed.route !== "settings") {
      lastWorkspaceEntry.set(landed);
    }
  }
}

const SIDEBAR_CYCLE: Record<SidebarMode, SidebarMode> = {
  expanded: "rail",
  rail: "hidden",
  hidden: "expanded",
};

export function setSidebarMode(next: SidebarMode): void {
  if (isNarrowWindow()) {
    animateLayout(180);
    narrowSidebarOverride.set(next);
    return;
  }
  if (sidebarMode() === next) return;
  animateLayout(180);
  sidebarMode.set(next);
  const isHidden = next === "hidden";
  void Storage.setItem(PREF_SIDEBAR_MODE, next).catch(() => undefined);
  void Storage.setItem(PREF_SIDEBAR, isHidden ? "1" : "0").catch(() => undefined);
  void nativeBridge.appStatePatch({ sidebarCollapsed: isHidden }).catch(() => undefined);
}

export function cycleSidebarMode(): void {
  const current = isNarrowWindow() ? effectiveSidebarMode() : sidebarMode();
  setSidebarMode(SIDEBAR_CYCLE[current]);
}

export function toggleSidebarCollapsed(): void {
  cycleSidebarMode();
}

export function handleWindowBoundsChange(bounds: WindowBoundsRect): void {
  if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) return;
  windowBounds.set(bounds);
  const narrow = bounds.width < NARROW_WINDOW_BREAKPOINT;
  if (narrow && !wasNarrowWindow) {
    narrowSidebarOverride.set(null);
    if (inspectorOpen()) {
      inspectorCollapsedByNarrow = true;
      inspectorOpen.set(false);
    }
  } else if (!narrow && wasNarrowWindow) {
    narrowSidebarOverride.set(null);
    if (inspectorCollapsedByNarrow) {
      inspectorCollapsedByNarrow = false;
      inspectorOpen.set(true);
    }
  }
  wasNarrowWindow = narrow;

  if (windowBoundsPersistTimer) clearTimeout(windowBoundsPersistTimer);
  windowBoundsPersistTimer = setTimeout(() => {
    windowBoundsPersistTimer = null;
    persistedWindowBounds.set(bounds);
    void Storage.setItem(PREF_WINDOW_BOUNDS, JSON.stringify(bounds)).catch(() => undefined);
  }, 400);
}

export function cleanupNavigationTimers(): void {
  if (windowBoundsPersistTimer) {
    clearTimeout(windowBoundsPersistTimer);
    windowBoundsPersistTimer = null;
  }
  if (highlightClearTimer) {
    clearTimeout(highlightClearTimer);
    highlightClearTimer = null;
  }
}
