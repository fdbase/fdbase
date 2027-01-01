/**
 * Pure discrete Bento grid layout engine (zero UI dependencies).
 *
 * Responsibilities:
 * - Responsive column resolution & size-to-span clamping
 * - Collision-free vertical packing (`packGrid`) & free-slot discovery
 * - Live magnetic drag preview (`previewMoveGrid`: smart swap before reflow)
 * - Visual reading-order compaction (`compactGridLayout`: eliminates horizontal & vertical holes)
 * - Directional keyboard nudging (`nudgeWidget`) & sequential order shifting
 */
import type { CanvasWidgetItem, WidgetSize } from "../../lib/types";

export interface GridSpan {
  w: number;
  h: number;
}

export type NudgeDirection = "up" | "down" | "left" | "right";

export const ALL_WIDGET_SIZES: WidgetSize[] = ["1x1", "2x1", "1x2", "2x2", "4x1", "4x2"];

const MAX_SCAN_ROWS = 200;

/** Maps a discrete WidgetSize token to column/row spans, clamped to `columns`. */
export function sizeToSpan(size: WidgetSize, columns = 4): GridSpan {
  const safeCols = Math.max(1, Math.floor(columns));
  let w = 1;
  let h = 1;
  switch (size) {
    case "2x1":
      w = 2;
      h = 1;
      break;
    case "1x2":
      w = 1;
      h = 2;
      break;
    case "2x2":
      w = 2;
      h = 2;
      break;
    case "4x1":
      w = 4;
      h = 1;
      break;
    case "4x2":
      w = 4;
      h = 2;
      break;
    default:
      w = 1;
      h = 1;
      break;
  }
  return { w: Math.min(w, safeCols), h };
}

/** Responsive column breakpoint: >=960px → 4 cols, >=600px → 2 cols, else 1 col. */
export function resolveGridColumns(viewportWidth: number): number {
  if (viewportWidth >= 960) return 4;
  if (viewportWidth >= 600) return 2;
  return 1;
}

function isAreaFree(
  occupied: Set<string>,
  x: number,
  y: number,
  w: number,
  h: number,
  columns: number,
): boolean {
  if (x < 0 || y < 0 || x + w > columns) return false;
  for (let dy = 0; dy < h; dy += 1) {
    for (let dx = 0; dx < w; dx += 1) {
      if (occupied.has(`${x + dx},${y + dy}`)) return false;
    }
  }
  return true;
}

function markArea(occupied: Set<string>, x: number, y: number, w: number, h: number): void {
  for (let dy = 0; dy < h; dy += 1) {
    for (let dx = 0; dx < w; dx += 1) {
      occupied.add(`${x + dx},${y + dy}`);
    }
  }
}

function rectsOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
): boolean {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

function overlapArea(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
): number {
  const ox = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const oy = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  return ox * oy;
}

function pointInRect(px: number, py: number, rx: number, ry: number, rw: number, rh: number): boolean {
  return px >= rx && px <= rx + rw && py >= ry && py <= ry + rh;
}

function sortByReadingOrder(widgets: CanvasWidgetItem[]): CanvasWidgetItem[] {
  return widgets.sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
}

function hasAnyCollisionOrOutOfBounds(
  widgets: readonly CanvasWidgetItem[],
  columns: number,
): boolean {
  const occupied = new Set<string>();
  for (const item of widgets) {
    const span = sizeToSpan(item.size, columns);
    if (!isAreaFree(occupied, item.x, item.y, span.w, span.h, columns)) {
      return true;
    }
    markArea(occupied, item.x, item.y, span.w, span.h);
  }
  return false;
}

/** Finds the first available (x, y) slot scanning row-major from (0, 0). */
export function findNextFreeSlot(
  widgets: readonly CanvasWidgetItem[],
  size: WidgetSize,
  columns = 4,
): { x: number; y: number } {
  const safeCols = Math.max(1, Math.floor(columns));
  const occupied = new Set<string>();
  for (const item of widgets) {
    const span = sizeToSpan(item.size, safeCols);
    const cx = Math.max(0, Math.min(item.x, safeCols - span.w));
    const cy = Math.max(0, item.y);
    markArea(occupied, cx, cy, span.w, span.h);
  }
  const target = sizeToSpan(size, safeCols);
  for (let y = 0; y < MAX_SCAN_ROWS; y += 1) {
    for (let x = 0; x <= safeCols - target.w; x += 1) {
      if (isAreaFree(occupied, x, y, target.w, target.h, safeCols)) {
        return { x, y };
      }
    }
  }
  return { x: 0, y: 0 };
}

/**
 * Deterministic collision-free grid packer.
 * Preserves each widget's preferred (y, x) ordering while pulling cards up into
 * free cells (compact vertical packing) and guaranteeing zero overlap / out-of-bounds.
 */
export function packGrid(
  widgets: readonly CanvasWidgetItem[],
  columns = 4,
  pinnedId?: string,
): CanvasWidgetItem[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const occupied = new Set<string>();
  const placed = new Map<string, CanvasWidgetItem>();

  if (pinnedId) {
    const pinned = widgets.find((w) => w.id === pinnedId);
    if (pinned) {
      const span = sizeToSpan(pinned.size, safeCols);
      const px = Math.max(0, Math.min(pinned.x, safeCols - span.w));
      const py = Math.max(0, pinned.y);
      markArea(occupied, px, py, span.w, span.h);
      placed.set(pinned.id, { ...pinned, x: px, y: py });
    }
  }

  const rest = widgets
    .filter((w) => w.id !== pinnedId)
    .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));

  for (const item of rest) {
    const span = sizeToSpan(item.size, safeCols);
    const prefX = Math.max(0, Math.min(item.x, safeCols - span.w));
    const prefY = Math.max(0, item.y);

    let placedX = -1;
    let placedY = -1;
    if (isAreaFree(occupied, prefX, prefY, span.w, span.h, safeCols)) {
      let bestY = prefY;
      while (bestY > 0 && isAreaFree(occupied, prefX, bestY - 1, span.w, span.h, safeCols)) {
        bestY -= 1;
      }
      placedX = prefX;
      placedY = bestY;
    } else {
      outer: for (let y = 0; y < MAX_SCAN_ROWS; y += 1) {
        for (let x = 0; x <= safeCols - span.w; x += 1) {
          if (isAreaFree(occupied, x, y, span.w, span.h, safeCols)) {
            placedX = x;
            placedY = y;
            break outer;
          }
        }
      }
    }
    if (placedX < 0) {
      placedX = 0;
      placedY = 0;
    }
    markArea(occupied, placedX, placedY, span.w, span.h);
    placed.set(item.id, { ...item, x: placedX, y: placedY });
  }

  return sortByReadingOrder(Array.from(placed.values()));
}

/**
 * Live magnetic collision preview during drag-and-drop.
 *
 * Strategy (never mutates input):
 * 1. If the dragged card overlaps a same-sized card's center (or >= 50% area),
 *    performs an exact in-place swap so sibling cards stay completely still.
 * 2. If the dragged card overlaps a single adjacent card whose center intersects
 *    the target slot and a clean non-colliding swap is valid, performs that swap.
 * 3. Otherwise smoothly reflows & compacts around the pinned target position.
 */
export function previewMoveGrid(
  widgets: readonly CanvasWidgetItem[],
  widgetId: string,
  targetX: number,
  targetY: number,
  columns = 4,
): CanvasWidgetItem[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const moving = widgets.find((w) => w.id === widgetId);
  if (!moving) {
    return widgets.map((w) => ({ ...w }));
  }

  const movingSpan = sizeToSpan(moving.size, safeCols);
  const cx = Math.max(0, Math.min(Math.round(targetX), safeCols - movingSpan.w));
  const cy = Math.max(0, Math.round(targetY));

  if (cx === moving.x && cy === moving.y) {
    return packGrid(widgets, safeCols);
  }

  const targetCenterX = cx + movingSpan.w / 2;
  const targetCenterY = cy + movingSpan.h / 2;
  const movingArea = movingSpan.w * movingSpan.h;

  const colliders: { item: CanvasWidgetItem; span: GridSpan; area: number; centerOverlap: boolean }[] = [];
  for (const other of widgets) {
    if (other.id === widgetId) continue;
    const otherSpan = sizeToSpan(other.size, safeCols);
    if (!rectsOverlap(cx, cy, movingSpan.w, movingSpan.h, other.x, other.y, otherSpan.w, otherSpan.h)) {
      continue;
    }
    const otherCenterX = other.x + otherSpan.w / 2;
    const otherCenterY = other.y + otherSpan.h / 2;
    const centerOverlap =
      pointInRect(targetCenterX, targetCenterY, other.x, other.y, otherSpan.w, otherSpan.h) ||
      pointInRect(otherCenterX, otherCenterY, cx, cy, movingSpan.w, movingSpan.h);
    const area = overlapArea(cx, cy, movingSpan.w, movingSpan.h, other.x, other.y, otherSpan.w, otherSpan.h);
    colliders.push({ item: other, span: otherSpan, area, centerOverlap });
  }

  // 1. Prefer exact swap with a same-sized card when centers overlap (or >= 50% overlap)
  const sameSizeCandidates = colliders
    .filter(
      (c) =>
        c.span.w === movingSpan.w &&
        c.span.h === movingSpan.h &&
        (c.centerOverlap || c.area * 2 >= movingArea),
    )
    .sort((a, b) => b.area - a.area);

  if (sameSizeCandidates.length > 0) {
    const swapTarget = sameSizeCandidates[0].item;
    const swapped = widgets.map((item) => {
      if (item.id === widgetId) {
        return { ...item, x: swapTarget.x, y: swapTarget.y };
      }
      if (item.id === swapTarget.id) {
        return { ...item, x: moving.x, y: moving.y };
      }
      return { ...item };
    });
    if (!hasAnyCollisionOrOutOfBounds(swapped, safeCols)) {
      return sortByReadingOrder(swapped);
    }
  }

  // 2. Single adjacent collider with center overlap: attempt clean non-colliding swap
  if (colliders.length === 1 && colliders[0].centerOverlap) {
    const other = colliders[0].item;
    const otherSpan = colliders[0].span;
    const otherNewX = Math.max(0, Math.min(moving.x, safeCols - otherSpan.w));
    const otherNewY = Math.max(0, moving.y);
    const candidate = widgets.map((item) => {
      if (item.id === widgetId) {
        return { ...item, x: cx, y: cy };
      }
      if (item.id === other.id) {
        return { ...item, x: otherNewX, y: otherNewY };
      }
      return { ...item };
    });
    if (!hasAnyCollisionOrOutOfBounds(candidate, safeCols)) {
      return sortByReadingOrder(candidate);
    }
  }

  // 3. Fallback: smooth push-aside and compact reflow with dragged widget pinned
  const updated = widgets.map((item) =>
    item.id === widgetId ? { ...item, x: cx, y: cy } : { ...item },
  );
  return packGrid(updated, safeCols, widgetId);
}

/**
 * Eliminates both horizontal and vertical holes by re-packing all widgets
 * strictly in top-to-bottom, left-to-right visual reading order.
 * Ideal for `/compact` command or the "Auto-tidy" button.
 */
export function compactGridLayout(
  widgets: readonly CanvasWidgetItem[],
  columns = 4,
): CanvasWidgetItem[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const ordered = [...widgets].sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
  const placed: CanvasWidgetItem[] = [];
  for (const item of ordered) {
    const slot = findNextFreeSlot(placed, item.size, safeCols);
    placed.push({ ...item, x: slot.x, y: slot.y });
  }
  return sortByReadingOrder(placed);
}

/**
 * Nudges a single widget by 1 grid cell in the given cardinal direction
 * for edit-mode keyboard manipulation, respecting grid boundaries.
 */
export function nudgeWidget(
  widgets: readonly CanvasWidgetItem[],
  widgetId: string,
  direction: NudgeDirection,
  columns = 4,
): CanvasWidgetItem[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const target = widgets.find((w) => w.id === widgetId);
  if (!target) {
    return widgets.map((w) => ({ ...w }));
  }

  const span = sizeToSpan(target.size, safeCols);
  let nextX = target.x;
  let nextY = target.y;

  switch (direction) {
    case "left":
      if (target.x <= 0) return widgets.map((w) => ({ ...w }));
      nextX = target.x - 1;
      break;
    case "right":
      if (target.x + span.w >= safeCols) return widgets.map((w) => ({ ...w }));
      nextX = target.x + 1;
      break;
    case "up":
      if (target.y <= 0) return widgets.map((w) => ({ ...w }));
      nextY = target.y - 1;
      break;
    case "down":
      nextY = target.y + 1;
      break;
  }

  return previewMoveGrid(widgets, widgetId, nextX, nextY, safeCols);
}

/** Moves a widget to target (x, y) clamped to grid bounds and reflows collisions. */
export function moveWidgetToCell(
  widgets: readonly CanvasWidgetItem[],
  widgetId: string,
  targetX: number,
  targetY: number,
  columns = 4,
): CanvasWidgetItem[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const updated = widgets.map((item) => {
    if (item.id !== widgetId) return item;
    const span = sizeToSpan(item.size, safeCols);
    return {
      ...item,
      x: Math.max(0, Math.min(Math.round(targetX), safeCols - span.w)),
      y: Math.max(0, Math.round(targetY)),
    };
  });
  return packGrid(updated, safeCols, widgetId);
}

/** Resizes a widget (respecting `supported_sizes` when present) and reflows collisions. */
export function resizeWidget(
  widgets: readonly CanvasWidgetItem[],
  widgetId: string,
  nextSize: WidgetSize,
  columns = 4,
): CanvasWidgetItem[] {
  const safeCols = Math.max(1, Math.floor(columns));
  const updated = widgets.map((item) => {
    if (item.id !== widgetId) return item;
    const allowed = item.supported_sizes?.length ? item.supported_sizes : ALL_WIDGET_SIZES;
    if (!allowed.includes(nextSize)) return item;
    const span = sizeToSpan(nextSize, safeCols);
    return {
      ...item,
      size: nextSize,
      x: Math.max(0, Math.min(item.x, safeCols - span.w)),
    };
  });
  return packGrid(updated, safeCols, widgetId);
}

/** Moves a widget earlier (-1) or later (+1) in reading order (keyboard/button a11y). */
export function shiftWidgetOrder(
  widgets: readonly CanvasWidgetItem[],
  widgetId: string,
  delta: -1 | 1,
  columns = 4,
): CanvasWidgetItem[] {
  const sorted = packGrid(widgets, columns);
  const idx = sorted.findIndex((w) => w.id === widgetId);
  const targetIdx = idx + delta;
  if (idx < 0 || targetIdx < 0 || targetIdx >= sorted.length) return sorted;

  const swapped = [...sorted];
  const [moved] = swapped.splice(idx, 1);
  swapped.splice(targetIdx, 0, moved);

  const safeCols = Math.max(1, Math.floor(columns));
  const placed: CanvasWidgetItem[] = [];
  for (const item of swapped) {
    const slot = findNextFreeSlot(placed, item.size, safeCols);
    placed.push({ ...item, x: slot.x, y: slot.y });
  }
  return placed;
}

/** Computes total occupied rows for grid container height calculation. */
export function computeGridRows(widgets: readonly CanvasWidgetItem[], columns = 4): number {
  const safeCols = Math.max(1, Math.floor(columns));
  let maxRow = 1;
  for (const item of widgets) {
    const span = sizeToSpan(item.size, safeCols);
    maxRow = Math.max(maxRow, item.y + span.h);
  }
  return maxRow;
}
