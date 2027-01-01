import type { SpaceId } from '../../api/types';
import {
  createEmptySpaceSidePaneState,
  SIDE_PANE_DEFAULT_WIDTH,
  SIDE_PANE_MAX_CLOSED,
  SIDE_PANE_MAX_WIDTH,
  SIDE_PANE_MIN_WIDTH,
  type SidePaneSpaceState,
} from './sidePaneTypes';

const STORAGE_KEY_PREFIX = 'fdbase.sidepane.v1.';

export function clampSidePaneWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDE_PANE_DEFAULT_WIDTH;
  return Math.min(
    SIDE_PANE_MAX_WIDTH,
    Math.max(SIDE_PANE_MIN_WIDTH, Math.round(width)),
  );
}

export function readStoredSpaceSidePaneState(
  spaceId: SpaceId | null,
): SidePaneSpaceState {
  if (!spaceId || typeof window === 'undefined' || !window.localStorage) {
    return createEmptySpaceSidePaneState();
  }
  try {
    const raw = window.localStorage.getItem(`${STORAGE_KEY_PREFIX}${spaceId}`);
    if (!raw) return createEmptySpaceSidePaneState();
    const parsed = JSON.parse(raw) as Partial<SidePaneSpaceState>;
    const tabs = Array.isArray(parsed.tabs) ? parsed.tabs : [];
    const recentClosed = Array.isArray(parsed.recentClosed)
      ? parsed.recentClosed.slice(0, SIDE_PANE_MAX_CLOSED)
      : [];
    const activeTabId =
      typeof parsed.activeTabId === 'string' &&
      tabs.some((t) => t.id === parsed.activeTabId)
        ? parsed.activeTabId
        : (tabs[0]?.id ?? null);
    return {
      open: Boolean(parsed.open) && tabs.length > 0,
      fullscreen: false,
      width: clampSidePaneWidth(parsed.width ?? SIDE_PANE_DEFAULT_WIDTH),
      tabs,
      activeTabId,
      recentClosed,
    };
  } catch {
    return createEmptySpaceSidePaneState();
  }
}

export function writeStoredSpaceSidePaneState(
  spaceId: SpaceId | null,
  state: SidePaneSpaceState,
): void {
  if (!spaceId || typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(
      `${STORAGE_KEY_PREFIX}${spaceId}`,
      JSON.stringify({ ...state, fullscreen: false }),
    );
  } catch {
    // Ignore storage quota errors cleanly.
  }
}
