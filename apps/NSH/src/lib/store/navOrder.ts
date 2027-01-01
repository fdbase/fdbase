/**
 * Reactive primary sidebar navigation order with local preference persistence.
 *
 * - Default order matches the canonical top-level workbench modules.
 * - Any newly added default routes are automatically appended on upgrade without
 *   discarding the user's custom ordering.
 * - Reordering visible items preserves the relative anchors of temporarily hidden
 *   (plugin-disabled) routes.
 */
import { computed, signal, Storage } from "nsh";
import type { WorkbenchRoute } from "../types";
import { PREF_NAV_ORDER } from "./types";

export const DEFAULT_PRIMARY_NAV_ORDER: readonly WorkbenchRoute[] = [
  "agent",
  "home",
  "workspace",
  "memory",
  "calendar",
  "meetings",
  "plugins",
] as const;

const VALID_PRIMARY_SET = new Set<WorkbenchRoute>(DEFAULT_PRIMARY_NAV_ORDER);

/** Sanitizes persisted or user-supplied route order against canonical primary routes. */
export function sanitizePrimaryNavOrder(raw: unknown): WorkbenchRoute[] {
  const seen = new Set<WorkbenchRoute>();
  const result: WorkbenchRoute[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        const route = item as WorkbenchRoute;
        if (VALID_PRIMARY_SET.has(route) && !seen.has(route)) {
          seen.add(route);
          result.push(route);
        }
      }
    }
  }
  for (const fallback of DEFAULT_PRIMARY_NAV_ORDER) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      result.push(fallback);
    }
  }
  return result;
}

/** Pure immutable move of item at `fromIdx` to `toIdx` within `list`. */
export function reorderNavList<T>(list: readonly T[], fromIdx: number, toIdx: number): T[] {
  if (
    fromIdx === toIdx ||
    fromIdx < 0 ||
    toIdx < 0 ||
    fromIdx >= list.length ||
    toIdx >= list.length
  ) {
    return [...list];
  }
  const next = [...list];
  const [moved] = next.splice(fromIdx, 1);
  if (moved === undefined) return [...list];
  next.splice(toIdx, 0, moved);
  return next;
}

/**
 * Reorders `route` to `targetVisibleIdx` inside `visibleRoutes`, projecting the
 * new visible sequence back into the full `fullOrder` while keeping hidden routes
 * anchored in their existing slots.
 */
export function reorderVisibleWithinFullOrder(
  fullOrder: readonly WorkbenchRoute[],
  visibleRoutes: readonly WorkbenchRoute[],
  route: WorkbenchRoute,
  targetVisibleIdx: number,
): WorkbenchRoute[] {
  const fromVisibleIdx = visibleRoutes.indexOf(route);
  if (fromVisibleIdx < 0) return sanitizePrimaryNavOrder(fullOrder);
  const clampedTarget = Math.max(0, Math.min(targetVisibleIdx, visibleRoutes.length - 1));
  if (fromVisibleIdx === clampedTarget) return sanitizePrimaryNavOrder(fullOrder);

  const nextVisible = reorderNavList(visibleRoutes, fromVisibleIdx, clampedTarget);
  const visibleSet = new Set<WorkbenchRoute>(visibleRoutes);
  let cursor = 0;
  const merged = fullOrder.map((entry) => {
    if (visibleSet.has(entry)) {
      const replacement = nextVisible[cursor];
      cursor += 1;
      return replacement ?? entry;
    }
    return entry;
  });
  return sanitizePrimaryNavOrder(merged);
}

export const primaryNavOrder = signal<WorkbenchRoute[]>([...DEFAULT_PRIMARY_NAV_ORDER]);

export const isCustomNavOrder = computed<boolean>(() => {
  const current = primaryNavOrder();
  if (current.length !== DEFAULT_PRIMARY_NAV_ORDER.length) return true;
  return current.some((route, idx) => route !== DEFAULT_PRIMARY_NAV_ORDER[idx]);
});

export function setPrimaryNavOrder(next: readonly WorkbenchRoute[], persist = true): void {
  const sanitized = sanitizePrimaryNavOrder(next);
  const current = primaryNavOrder();
  const unchanged =
    sanitized.length === current.length && sanitized.every((r, idx) => r === current[idx]);
  if (unchanged) return;
  primaryNavOrder.set(sanitized);
  if (persist) {
    void Storage.setItem(PREF_NAV_ORDER, JSON.stringify(sanitized)).catch(() => undefined);
  }
}

export function movePrimaryNavRoute(
  route: WorkbenchRoute,
  targetVisibleIdx: number,
  visibleRoutes: readonly WorkbenchRoute[],
): void {
  const next = reorderVisibleWithinFullOrder(
    primaryNavOrder(),
    visibleRoutes,
    route,
    targetVisibleIdx,
  );
  setPrimaryNavOrder(next, true);
}

export function resetPrimaryNavOrder(): void {
  primaryNavOrder.set([...DEFAULT_PRIMARY_NAV_ORDER]);
  void Storage.removeItem(PREF_NAV_ORDER).catch(() => undefined);
}

export function restorePrimaryNavOrder(rawJson: string | null | undefined): void {
  if (!rawJson) {
    primaryNavOrder.set([...DEFAULT_PRIMARY_NAV_ORDER]);
    return;
  }
  try {
    const parsed: unknown = JSON.parse(rawJson);
    primaryNavOrder.set(sanitizePrimaryNavOrder(parsed));
  } catch {
    primaryNavOrder.set([...DEFAULT_PRIMARY_NAV_ORDER]);
  }
}
