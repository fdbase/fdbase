/**
 * Space-scoped reactive store & Storage persistence for the Global Companion Side Pane.
 *
 * Key invariants (`docs/design/side-pane.md` §§1, 2, 5):
 * - Single-instance URI/key dedup (re-opening activates & refreshes existing tab).
 * - Closing the last visible tab auto-collapses the side pane.
 * - Toggling open (`⌘J`) when empty opens `new_tab`.
 * - Session-scoped tabs soft-bind to `activeSessionScopeId` and hide outside `agent` unless pinned.
 * - System pages (`settings` / `plugins`) auto-suspend visibility without destroying tabs or PTYs.
 * - Resize width is clamped to `>= 280px` (never accidental auto-collapse on drag).
 */
import { batch, computed, signal } from "nsh";
import { t } from "../../lib/i18n";
import { activeRoute, activeSpaceId, inspectorFullView, inspectorOpen, registerInspectorToggleDelegate } from "../../lib/store";
import { animateLayout } from "../../ui/motion";
import {
  clampSidePaneWidth,
  loadPersistedSidePane,
  savePersistedSidePane,
  sidePaneStorageKey,
} from "./sidePanePersistence";
import {
  defaultIconForTabKind,
  defaultScopeForTabKind,
  SIDE_PANE_DEFAULT_WIDTH,
  SIDE_PANE_KIND_META,
  SIDE_PANE_MAX_RECENT_CLOSED,
  SIDE_PANE_NEW_TAB_KEY,
  SIDE_PANE_SUSPENDED_ROUTES,
  type SidePaneRecentClosedEntry,
  type SidePaneTab,
  type SidePaneTabDescriptor,
} from "./sidePaneTypes";

export { clampSidePaneWidth, sidePaneStorageKey };

const tabsBySpace = signal<Record<string, SidePaneTab[]>>({});
const activeTabIdBySpace = signal<Record<string, string | null>>({});
const recentClosedBySpace = signal<Record<string, SidePaneRecentClosedEntry[]>>({});
const widthBySpace = signal<Record<string, number>>({});
const hydratedSpaces = new Set<string>();
let tabIdSeq = 0;

/** Active Agent conversation ID used for soft-bound `scope === "session"` tabs. */
export const activeSessionScopeId = signal<string | null>(null);

const spaceKeyOf = (spaceId?: string | null): string =>
  (spaceId ?? activeSpaceId() ?? "default").trim() || "default";

function isTabVisible(tab: SidePaneTab, route: string, sessionId: string | null): boolean {
  if (tab.pinned || tab.scope === "workspace") return true;
  if (route !== "agent") return false;
  if (!tab.sessionId) return true;
  return tab.sessionId === sessionId;
}

function persistSpace(spaceKey: string): void {
  savePersistedSidePane(spaceKey, {
    width: widthBySpace()[spaceKey] ?? SIDE_PANE_DEFAULT_WIDTH,
    tabs: tabsBySpace()[spaceKey] ?? [],
    activeTabId: activeTabIdBySpace()[spaceKey] ?? null,
    recentClosed: recentClosedBySpace()[spaceKey] ?? [],
  });
}

/* ── Reactive Selectors ─────────────────────────────────────────────────── */

export const isSidePaneSuspended = computed(() => SIDE_PANE_SUSPENDED_ROUTES.has(activeRoute()));
export const sidePaneOpen = computed(() => inspectorOpen());
export const sidePaneFullscreen = computed(() => inspectorFullView());
export const allSpaceSidePaneTabs = computed(() => tabsBySpace()[spaceKeyOf()] ?? []);

export const visibleSidePaneTabs = computed(() => {
  const route = activeRoute();
  const sessionId = activeSessionScopeId();
  return allSpaceSidePaneTabs().filter((tab) => isTabVisible(tab, route, sessionId));
});

export const effectiveSidePaneVisible = computed(
  () => inspectorOpen() && !isSidePaneSuspended() && visibleSidePaneTabs().length > 0,
);

export const activeSidePaneTabId = computed<string | null>(() => {
  const visible = visibleSidePaneTabs();
  if (visible.length === 0) return null;
  const stored = activeTabIdBySpace()[spaceKeyOf()] ?? null;
  if (stored && visible.some((tab) => tab.id === stored)) return stored;
  return visible.reduce((best, tab) => (tab.lastActiveAt > best.lastActiveAt ? tab : best)).id;
});

export const activeSidePaneTab = computed<SidePaneTab | null>(() => {
  const id = activeSidePaneTabId();
  return id ? visibleSidePaneTabs().find((tab) => tab.id === id) ?? null : null;
});

export const recentClosedTabs = computed(() => recentClosedBySpace()[spaceKeyOf()] ?? []);
export const sidePaneWidth = computed(() =>
  clampSidePaneWidth(widthBySpace()[spaceKeyOf()] ?? SIDE_PANE_DEFAULT_WIDTH),
);
export const keepAliveSidePaneTabs = computed(() =>
  allSpaceSidePaneTabs().filter((tab) => SIDE_PANE_KIND_META[tab.kind].keepAlive),
);

/* ── Actions ────────────────────────────────────────────────────────────── */

export interface OpenSidePaneTabOptions {
  activate?: boolean;
  openPane?: boolean;
  replaceTabId?: string;
}

export function openSidePaneTab(
  descriptor: SidePaneTabDescriptor,
  opts: OpenSidePaneTabOptions = {},
): SidePaneTab {
  const spaceKey = spaceKeyOf();
  const now = Date.now();
  const rawScope = descriptor.scope ?? defaultScopeForTabKind(descriptor.kind, descriptor.meta);
  const promotedOutsideAgent = rawScope === "session" && activeRoute() !== "agent" && opts.openPane !== false;
  const resolvedScope = promotedOutsideAgent ? "workspace" : rawScope;
  const resolvedSessionId =
    resolvedScope === "session"
      ? descriptor.sessionId !== undefined
        ? descriptor.sessionId
        : activeSessionScopeId()
      : null;

  const currentTabs = tabsBySpace()[spaceKey] ?? [];
  const existing = currentTabs.find((tab) => {
    if (tab.key !== descriptor.key) return false;
    if (resolvedScope === "session" && tab.scope === "session" && !tab.pinned) {
      return (tab.sessionId ?? null) === (resolvedSessionId ?? null);
    }
    return true;
  });

  let targetTab: SidePaneTab;
  let nextTabs: SidePaneTab[];

  if (existing) {
    targetTab = {
      ...existing,
      title: descriptor.title || existing.title,
      subtitle: descriptor.subtitle !== undefined ? descriptor.subtitle : existing.subtitle,
      icon: descriptor.icon ?? existing.icon ?? defaultIconForTabKind(descriptor.kind),
      uri: descriptor.uri !== undefined ? descriptor.uri : existing.uri,
      meta: descriptor.meta !== undefined ? { ...(existing.meta ?? {}), ...descriptor.meta } : existing.meta,
      pinned: descriptor.pinned !== undefined ? descriptor.pinned : promotedOutsideAgent ? true : existing.pinned,
      scope: promotedOutsideAgent ? "workspace" : existing.scope,
      lastActiveAt: now,
    };
    nextTabs = currentTabs
      .filter((tab) => !(opts.replaceTabId && tab.id === opts.replaceTabId && tab.id !== existing.id))
      .map((tab) => (tab.id === existing.id ? targetTab : tab));
  } else {
    tabIdSeq += 1;
    targetTab = {
      ...descriptor,
      id: `spt-${now}-${tabIdSeq}`,
      icon: descriptor.icon ?? defaultIconForTabKind(descriptor.kind),
      scope: resolvedScope,
      sessionId: resolvedSessionId,
      pinned: Boolean(descriptor.pinned),
      openedAt: now,
      lastActiveAt: now,
    };
    const replaceIdx = opts.replaceTabId
      ? currentTabs.findIndex((tab) => tab.id === opts.replaceTabId)
      : -1;
    nextTabs =
      replaceIdx >= 0
        ? currentTabs.map((tItem, i) => (i === replaceIdx ? targetTab : tItem))
        : [...currentTabs, targetTab];
  }

  batch(() => {
    tabsBySpace.update((prev) => ({ ...prev, [spaceKey]: nextTabs }));
    if (opts.activate !== false) {
      activeTabIdBySpace.update((prev) => ({ ...prev, [spaceKey]: targetTab.id }));
    }
    if (opts.openPane !== false) inspectorOpen.set(true);
  });
  persistSpace(spaceKey);
  return targetTab;
}

export function openNewTab(opts?: { openPane?: boolean }): SidePaneTab {
  return openSidePaneTab(
    { key: SIDE_PANE_NEW_TAB_KEY, kind: "new_tab", title: t("sidepane.newTab"), icon: "plus", scope: "workspace" },
    { activate: true, openPane: opts?.openPane ?? true },
  );
}

export function activateSidePaneTab(tabId: string): void {
  const spaceKey = spaceKeyOf();
  if (!(tabsBySpace()[spaceKey] ?? []).some((tab) => tab.id === tabId)) return;
  const now = Date.now();
  batch(() => {
    tabsBySpace.update((prev) => ({
      ...prev,
      [spaceKey]: (prev[spaceKey] ?? []).map((tab) =>
        tab.id === tabId ? { ...tab, lastActiveAt: now } : tab,
      ),
    }));
    activeTabIdBySpace.update((prev) => ({ ...prev, [spaceKey]: tabId }));
  });
  persistSpace(spaceKey);
}

function recordClosedTabs(spaceKey: string, closed: SidePaneTab[]): void {
  const recordable = closed.filter((tab) => tab.kind !== "new_tab");
  if (recordable.length === 0) return;
  const now = Date.now();
  recentClosedBySpace.update((prev) => {
    const closedKeys = new Set(recordable.map((tab) => tab.key));
    const added = recordable.map((tab) => ({ tab, closedAt: now }));
    const kept = (prev[spaceKey] ?? []).filter((e) => !closedKeys.has(e.tab.key));
    return { ...prev, [spaceKey]: [...added, ...kept].slice(0, SIDE_PANE_MAX_RECENT_CLOSED) };
  });
}

export function closeSidePaneTab(tabId: string): void {
  const spaceKey = spaceKeyOf();
  const currentTabs = tabsBySpace()[spaceKey] ?? [];
  const target = currentTabs.find((tab) => tab.id === tabId);
  if (!target) return;

  const route = activeRoute();
  const sessionId = activeSessionScopeId();
  const prevVisible = currentTabs.filter((tab) => isTabVisible(tab, route, sessionId));
  const visIdx = prevVisible.findIndex((tab) => tab.id === tabId);
  const nextTabs = currentTabs.filter((tab) => tab.id !== tabId);
  const nextVisible = nextTabs.filter((tab) => isTabVisible(tab, route, sessionId));

  let nextActiveId = activeTabIdBySpace()[spaceKey] ?? null;
  if (nextActiveId === tabId) {
    nextActiveId =
      nextVisible.length === 0
        ? null
        : nextVisible[Math.min(Math.max(0, visIdx), nextVisible.length - 1)]?.id ?? nextVisible[0].id;
  }

  batch(() => {
    tabsBySpace.update((prev) => ({ ...prev, [spaceKey]: nextTabs }));
    activeTabIdBySpace.update((prev) => ({ ...prev, [spaceKey]: nextActiveId }));
    recordClosedTabs(spaceKey, [target]);
    if (nextVisible.length === 0) {
      inspectorOpen.set(false);
      inspectorFullView.set(false);
    }
  });
  persistSpace(spaceKey);
}

export function closeOtherTabs(keepTabId: string): void {
  const spaceKey = spaceKeyOf();
  const route = activeRoute();
  const sessionId = activeSessionScopeId();
  const toClose: SidePaneTab[] = [];
  const nextTabs = (tabsBySpace()[spaceKey] ?? []).filter((tab) => {
    if (tab.id === keepTabId || !isTabVisible(tab, route, sessionId)) return true;
    toClose.push(tab);
    return false;
  });
  batch(() => {
    tabsBySpace.update((prev) => ({ ...prev, [spaceKey]: nextTabs }));
    activeTabIdBySpace.update((prev) => ({ ...prev, [spaceKey]: keepTabId }));
    recordClosedTabs(spaceKey, toClose);
  });
  persistSpace(spaceKey);
}

export function closeAllTabs(): void {
  const spaceKey = spaceKeyOf();
  const route = activeRoute();
  const sessionId = activeSessionScopeId();
  const toClose: SidePaneTab[] = [];
  const nextTabs = (tabsBySpace()[spaceKey] ?? []).filter((tab) => {
    if (!isTabVisible(tab, route, sessionId)) return true;
    toClose.push(tab);
    return false;
  });
  batch(() => {
    tabsBySpace.update((prev) => ({ ...prev, [spaceKey]: nextTabs }));
    activeTabIdBySpace.update((prev) => ({ ...prev, [spaceKey]: null }));
    recordClosedTabs(spaceKey, toClose);
    inspectorOpen.set(false);
    inspectorFullView.set(false);
  });
  persistSpace(spaceKey);
}

export function reopenClosedTab(index = 0): SidePaneTab | null {
  const spaceKey = spaceKeyOf();
  const entry = (recentClosedBySpace()[spaceKey] ?? [])[index];
  if (!entry) return null;
  recentClosedBySpace.update((prev) => ({
    ...prev,
    [spaceKey]: (prev[spaceKey] ?? []).filter((_, idx) => idx !== index),
  }));
  const { id: _id, openedAt: _o, lastActiveAt: _l, ...desc } = entry.tab;
  return openSidePaneTab(desc);
}

export function togglePinTab(tabId: string): void {
  const spaceKey = spaceKeyOf();
  tabsBySpace.update((prev) => ({
    ...prev,
    [spaceKey]: (prev[spaceKey] ?? []).map((tab) =>
      tab.id === tabId ? { ...tab, pinned: !tab.pinned } : tab,
    ),
  }));
  persistSpace(spaceKey);
}

export function ensureSidePaneHasTabWhenOpened(): void {
  if (!inspectorOpen() || isSidePaneSuspended()) return;
  if (visibleSidePaneTabs().length === 0) openNewTab({ openPane: true });
}

export function toggleSidePane(): void {
  if (isSidePaneSuspended()) return;
  animateLayout(200);
  if (inspectorOpen() && visibleSidePaneTabs().length > 0) {
    batch(() => {
      inspectorOpen.set(false);
      inspectorFullView.set(false);
    });
    return;
  }
  batch(() => {
    inspectorOpen.set(true);
    if (visibleSidePaneTabs().length === 0) openNewTab({ openPane: true });
  });
}

export function toggleFullscreen(): void {
  if (isSidePaneSuspended()) return;
  animateLayout(180);
  if (!inspectorOpen()) {
    batch(() => {
      inspectorOpen.set(true);
      if (visibleSidePaneTabs().length === 0) openNewTab({ openPane: true });
      inspectorFullView.set(true);
    });
    return;
  }
  inspectorFullView.update((v) => !v);
}

export function setSidePaneWidth(width: number): void {
  const spaceKey = spaceKeyOf();
  const clamped = clampSidePaneWidth(width);
  if (widthBySpace()[spaceKey] === clamped) return;
  widthBySpace.update((prev) => ({ ...prev, [spaceKey]: clamped }));
  persistSpace(spaceKey);
}

export function setActiveSessionScope(sessionId: string | null): void {
  const clean = sessionId?.trim() || null;
  if (activeSessionScopeId() !== clean) activeSessionScopeId.set(clean);
}

export async function hydrateSidePaneForSpace(spaceId?: string | null): Promise<void> {
  const spaceKey = spaceKeyOf(spaceId);
  if (hydratedSpaces.has(spaceKey)) return;
  hydratedSpaces.add(spaceKey);
  const parsed = await loadPersistedSidePane(spaceKey);
  if (!parsed) return;
  batch(() => {
    if (parsed.width !== undefined) {
      widthBySpace.update((prev) => ({ ...prev, [spaceKey]: parsed.width! }));
    }
    if (parsed.tabs?.length && !(tabsBySpace()[spaceKey]?.length ?? 0)) {
      tabsBySpace.update((prev) => ({ ...prev, [spaceKey]: parsed.tabs! }));
    }
    if (parsed.activeTabId && !activeTabIdBySpace()[spaceKey]) {
      activeTabIdBySpace.update((prev) => ({ ...prev, [spaceKey]: parsed.activeTabId! }));
    }
    if (parsed.recentClosed?.length && !(recentClosedBySpace()[spaceKey]?.length ?? 0)) {
      recentClosedBySpace.update((prev) => ({ ...prev, [spaceKey]: parsed.recentClosed! }));
    }
  });
}

registerInspectorToggleDelegate({ toggle: toggleSidePane, toggleFullView: toggleFullscreen });

export function resetSidePaneForTest(): void {
  hydratedSpaces.clear();
  tabIdSeq = 0;
  batch(() => {
    tabsBySpace.set({});
    activeTabIdBySpace.set({});
    recentClosedBySpace.set({});
    widthBySpace.set({});
    activeSessionScopeId.set(null);
    inspectorOpen.set(false);
    inspectorFullView.set(false);
  });
}
