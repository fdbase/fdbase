/**
 * Storage serialization & width clamping helpers for the Global Companion Side Pane.
 */
import { Storage } from "nsh";
import {
  SIDE_PANE_DEFAULT_WIDTH,
  SIDE_PANE_KIND_META,
  SIDE_PANE_MAX_RECENT_CLOSED,
  SIDE_PANE_MAX_WIDTH,
  SIDE_PANE_MIN_WIDTH,
  type SidePaneRecentClosedEntry,
  type SidePaneTab,
} from "./sidePaneTypes";

export interface PersistedSpaceSidePane {
  width: number;
  tabs: SidePaneTab[];
  activeTabId: string | null;
  recentClosed: SidePaneRecentClosedEntry[];
}

export function sidePaneStorageKey(spaceId: string): string {
  const clean = (spaceId || "default").trim() || "default";
  return `fdbase.sidepane.v1:space:${clean}`;
}

export function clampSidePaneWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDE_PANE_DEFAULT_WIDTH;
  return Math.min(SIDE_PANE_MAX_WIDTH, Math.max(SIDE_PANE_MIN_WIDTH, Math.round(width)));
}

function sanitizeSerializableMeta(
  meta?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  try {
    return JSON.parse(JSON.stringify(meta)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export function savePersistedSidePane(spaceKey: string, data: PersistedSpaceSidePane): void {
  const payload: PersistedSpaceSidePane = {
    width: clampSidePaneWidth(data.width),
    tabs: data.tabs.map((tab) => ({
      ...tab,
      meta: sanitizeSerializableMeta(tab.meta),
    })),
    activeTabId: data.activeTabId,
    recentClosed: data.recentClosed.slice(0, SIDE_PANE_MAX_RECENT_CLOSED).map((entry) => ({
      closedAt: entry.closedAt,
      tab: { ...entry.tab, meta: sanitizeSerializableMeta(entry.tab.meta) },
    })),
  };
  void Storage.setItem(sidePaneStorageKey(spaceKey), JSON.stringify(payload)).catch(
    () => undefined,
  );
}

export async function loadPersistedSidePane(
  spaceKey: string,
): Promise<Partial<PersistedSpaceSidePane> | null> {
  try {
    const raw = await Storage.getItem(sidePaneStorageKey(spaceKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedSpaceSidePane>;
    const tabs = Array.isArray(parsed.tabs)
      ? parsed.tabs.filter(
          (tab): tab is SidePaneTab =>
            Boolean(
              tab &&
                typeof tab.id === "string" &&
                typeof tab.key === "string" &&
                SIDE_PANE_KIND_META[tab.kind],
            ),
        )
      : undefined;
    const recentClosed = Array.isArray(parsed.recentClosed)
      ? parsed.recentClosed
          .filter((entry) => Boolean(entry?.tab?.key && SIDE_PANE_KIND_META[entry.tab.kind]))
          .slice(0, SIDE_PANE_MAX_RECENT_CLOSED)
      : undefined;
    return {
      width:
        typeof parsed.width === "number" && Number.isFinite(parsed.width)
          ? clampSidePaneWidth(parsed.width)
          : undefined,
      tabs,
      activeTabId: typeof parsed.activeTabId === "string" ? parsed.activeTabId : null,
      recentClosed,
    };
  } catch {
    return null;
  }
}
