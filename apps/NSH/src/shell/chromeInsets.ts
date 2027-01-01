/**
 * Fixed-anchor chrome geometry & clearance helpers for the frameless full-height 3-column shell.
 *
 * Ensures strict 0px jump on `[◫左]` (`toggle-sidebar`) across `expanded` / `rail` / `hidden`
 * and strict 0px jump on `[◫右]` (`toggle-inspector`) across `collapsed` / `expanded` / `fullscreen`.
 */
import { titleBar } from "nsh/desktop";
import { effectiveSidebarMode } from "../lib/store";
import { effectiveSidePaneVisible } from "./sidepane";

export const SIDEBAR_WIDTH_EXPANDED = 176;
export const SIDEBAR_WIDTH_RAIL = 72;
export const CHROME_TOP_ROW_HEIGHT = 40;
export const FIXED_TOGGLE_SIZE = 28;
/** Aligns 28px fixed buttons on the exact vertical centerline of the 40px top row (`pt-1.5` = 6px + 6px = 12px). */
export const FIXED_TOGGLE_TOP = 12;
export const FIXED_RIGHT_TOGGLE_RIGHT = 14;
export const FALLBACK_TRAFFIC_LIGHT_LEFT = 78;

/** Fixed X coordinate for `[◫左]` pinned directly beside macOS traffic lights (0px jump across all sidebar modes). */
export function fixedLeftToggleX(): number {
  try {
    const left = titleBar().left;
    if (Number.isFinite(left) && left > 0) {
      return Math.round(left) + 6;
    }
  } catch {
    // headless test runners without native window titleBar metrics
  }
  return FALLBACK_TRAFFIC_LIGHT_LEFT;
}

/** Left padding needed inside Main Panel's top `<TitleBar>` so titles/controls never collide with traffic lights + `[◫左]`. */
export function mainHeaderLeftClearance(): number {
  const mode = effectiveSidebarMode();
  if (mode === "expanded") return 14;
  const toggleRightEdge = fixedLeftToggleX() + FIXED_TOGGLE_SIZE + 10;
  if (mode === "rail") {
    return Math.max(14, toggleRightEdge - SIDEBAR_WIDTH_RAIL);
  }
  // Hidden sidebar: Main Panel starts at `pl-2` (8px)
  return Math.max(14, toggleRightEdge - 8);
}

/** Right padding needed inside Main Panel's top `<TitleBar>` so controls never collide with fixed `[◫右]`. */
export function mainHeaderRightClearance(sidePaneShown: boolean = effectiveSidePaneVisible()): number {
  return sidePaneShown ? 14 : 44;
}
