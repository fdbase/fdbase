/**
 * Magnetic spring drag-and-drop reorder controller for the NSH primary Sidebar.
 *
 * Interaction feel (Arc / macOS Dock grade, zero chrome):
 * - Plain clicks pass through untouched (`onStartShouldSetPanResponder: false`).
 * - Vertical drag past 6px captures pointer and lifts the row with subtle scale + elevation.
 * - Crossing sibling midpoints triggers GPUI `LayoutAnimation` magnetic reflow so siblings
 *   glide out of the way in real time (never a stiff insertion line).
 * - Pulling far horizontally outside the rail or pressing `Esc` previews & snaps back without committing.
 */
import { LayoutAnimation, PanResponder, reduceMotion, signal } from "nsh";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../lib/escapeStack";
import { movePrimaryNavRoute, reorderNavList } from "../lib/store";
import type { WorkbenchRoute } from "../lib/types";

export const NAV_ROW_HEIGHT_EXPANDED = 36;
export const NAV_ROW_HEIGHT_RAIL = 40;
export const NAV_ROW_GAP = 4;
export const NAV_DRAG_THRESHOLD_PX = 6;
const NAV_CANCEL_DX_EXPANDED = 124;
const NAV_CANCEL_DX_RAIL = 88;
const SUPPRESS_CLICK_MS = 180;

export interface SidebarDragState {
  route: WorkbenchRoute;
  originIdx: number;
  targetIdx: number;
  dx: number;
  dy: number;
  cancelled: boolean;
}

export function triggerNavReflow(duration = 160): void {
  if (reduceMotion()) return;
  try {
    LayoutAnimation.configureNext({
      duration: Math.min(180, duration),
      update: { type: "easeInEaseOut" },
    });
  } catch {
    // ignore in headless test environments
  }
}

export function computeMagneticTargetIdx(
  originIdx: number,
  dy: number,
  step: number,
  count: number,
): number {
  if (count <= 1 || step <= 0) return 0;
  const raw = originIdx + Math.round(dy / step);
  return Math.max(0, Math.min(raw, count - 1));
}

export function createSidebarDragController(opts: {
  getVisibleRoutes: () => WorkbenchRoute[];
  isExpanded: () => boolean;
}) {
  const drag = signal<SidebarDragState | null>(null);
  let unregisterEscape: (() => void) | null = null;
  let suppressPressUntil = 0;

  const clearEscape = () => {
    if (unregisterEscape) {
      unregisterEscape();
      unregisterEscape = null;
    }
  };

  const cancelDrag = () => {
    clearEscape();
    if (!drag()) return;
    triggerNavReflow(180);
    drag.set(null);
    suppressPressUntil = Date.now() + SUPPRESS_CLICK_MS;
  };

  const stepForMode = () =>
    (opts.isExpanded() ? NAV_ROW_HEIGHT_EXPANDED : NAV_ROW_HEIGHT_RAIL) + NAV_ROW_GAP;

  const previewRoutes = (): WorkbenchRoute[] => {
    const routes = opts.getVisibleRoutes();
    const d = drag();
    if (!d || d.cancelled) return routes;
    const fromIdx = routes.indexOf(d.route);
    if (fromIdx < 0) return routes;
    return reorderNavList(routes, fromIdx, d.targetIdx);
  };

  const shouldSuppressPress = (): boolean => drag() !== null || Date.now() < suppressPressUntil;

  const createPanHandlers = (route: WorkbenchRoute) => {
    const responder = PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_, gs) =>
        opts.getVisibleRoutes().length > 1 &&
        Math.abs(gs.dy) >= NAV_DRAG_THRESHOLD_PX &&
        Math.abs(gs.dy) >= Math.abs(gs.dx) * 0.65,
      onPanResponderGrant: () => {
        const visible = opts.getVisibleRoutes();
        const originIdx = visible.indexOf(route);
        if (originIdx < 0) return;
        clearEscape();
        unregisterEscape = registerEscapeLayer(ESCAPE_PRIORITY.POPOVER, () => {
          if (!drag()) return false;
          cancelDrag();
          return true;
        });
        drag.set({
          route,
          originIdx,
          targetIdx: originIdx,
          dx: 0,
          dy: 0,
          cancelled: false,
        });
      },
      onPanResponderMove: (_, gs) => {
        const prev = drag();
        if (!prev || prev.route !== route) return;
        const visible = opts.getVisibleRoutes();
        const cancelThreshold = opts.isExpanded() ? NAV_CANCEL_DX_EXPANDED : NAV_CANCEL_DX_RAIL;
        const cancelled = Math.abs(gs.dx) > cancelThreshold;
        const step = stepForMode();
        const nextTarget = cancelled
          ? prev.originIdx
          : computeMagneticTargetIdx(prev.originIdx, gs.dy, step, visible.length);

        if (prev.targetIdx !== nextTarget || prev.cancelled !== cancelled) {
          triggerNavReflow(180);
        }

        drag.set({
          route,
          originIdx: prev.originIdx,
          targetIdx: nextTarget,
          dx: gs.dx,
          dy: gs.dy,
          cancelled,
        });
      },
      onPanResponderRelease: () => {
        const d = drag();
        clearEscape();
        drag.set(null);
        suppressPressUntil = Date.now() + SUPPRESS_CLICK_MS;
        if (!d) return;
        triggerNavReflow(180);
        if (!d.cancelled && d.targetIdx !== d.originIdx) {
          movePrimaryNavRoute(d.route, d.targetIdx, opts.getVisibleRoutes());
        }
      },
      onPanResponderTerminate: () => {
        cancelDrag();
      },
    });
    return responder.panHandlers;
  };

  return {
    drag,
    previewRoutes,
    shouldSuppressPress,
    createPanHandlers,
    cancelDrag,
    cleanup: clearEscape,
  };
}
