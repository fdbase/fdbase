/**
 * BentoGrid — Responsive 4 → 2 → 1 discrete Bento Grid layout engine.
 * - Normal mode: drag completely disabled; crisp interactive cards.
 * - Edit mode: PanResponder drag-and-drop with live magnetic reflow preview
 *   (sibling cards glide smoothly out of the way via `packGrid` + `LayoutAnimation` <= 180ms
 *   respecting `reduceMotion()`), dashed drop-slot preview, subtle elevation,
 *   plus resize / duplicate / keyboard-reorder / remove controls.
 */
import { computed, type JSX, LayoutAnimation, PanResponder, reduceMotion, signal, View, windowSize } from "nsh";
import type {
  CanvasWidgetItem,
  ResolvedWidgetData,
  WidgetDensity,
  WidgetSize,
  WidgetSurface,
} from "../../lib/types";
import { G2 } from "../../ui";
import {
  computeGridRows,
  packGrid,
  resolveGridColumns,
  resolveWidgetQuickAddRoute,
  sizeToSpan,
} from "./defaults";
import { WidgetCardShell } from "./WidgetCardShell";
import type { WidgetInteractionHandlers } from "./WidgetPrimitives";

const GRID_GAP = 14;
export const BENTO_ROW_HEIGHT = 244;
const ROW_HEIGHT = BENTO_ROW_HEIGHT;

export interface BentoGridProps {
  widgets: CanvasWidgetItem[];
  resolvedMap: Record<string, ResolvedWidgetData>;
  loading?: boolean;
  refreshingIds?: ReadonlySet<string>;
  editMode: boolean;
  /** Optional explicit container width (px) from an outer bounded host (e.g. inside Scroll). */
  containerWidth?: number;
  /** Optional breakpoint override for 4-column layout (defaults to `resolveGridColumns` 960px). */
  minFourColWidth?: number;
  handlers?: WidgetInteractionHandlers;
  onMoveWidget: (widgetId: string, x: number, y: number) => void | Promise<void>;
  onResizeWidget: (widgetId: string, size: WidgetSize) => void | Promise<void>;
  onSurfaceChange: (widgetId: string, surface: WidgetSurface) => void;
  onRemoveWidget: (widgetId: string) => void;
  onShiftOrder: (widgetId: string, delta: -1 | 1) => void;
  onRenameWidget?: (widgetId: string, title: string) => void;
  onDensityChange?: (widgetId: string, density: WidgetDensity) => void;
  onDuplicateWidget?: (widgetId: string) => void;
  onRefreshWidget?: (widgetId: string) => void;
  onRetry?: () => void;
  onQuickAddForWidget?: (widget: CanvasWidgetItem) => void;
  /** Optional error callback invoked when an async layout persistence fails and rolls back. */
  onPersistError?: (error: unknown) => void;
  /** Optional rollback callback invoked with the pre-drag widget layout when persistence fails. */
  onRollbackLayout?: (previousWidgets: CanvasWidgetItem[]) => void;
}

interface DragState {
  widgetId: string;
  originX: number;
  originY: number;
  dx: number;
  dy: number;
  targetX: number;
  targetY: number;
  spanW: number;
  spanH: number;
}

function triggerReflowAnimation(duration = 160): void {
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

export function BentoGrid(props: BentoGridProps): JSX.Element {
  const measuredWidth = signal<number>(0);
  const drag = signal<DragState | null>(null);
  const optimisticWidgets = signal<CanvasWidgetItem[] | null>(null);

  const effectiveWidth = computed<number>(() => {
    if (typeof props.containerWidth === "number" && props.containerWidth > 0) {
      return Math.max(280, props.containerWidth);
    }
    const w = measuredWidth() > 0 ? measuredWidth() : Math.max(320, windowSize().width - 260);
    return Math.max(280, w);
  });

  const columns = computed<number>(() => {
    const w = effectiveWidth();
    if (typeof props.minFourColWidth === "number" && w >= props.minFourColWidth) {
      return 4;
    }
    return resolveGridColumns(w);
  });

  const colWidth = computed<number>(() => {
    const cols = columns();
    return Math.max(120, (effectiveWidth() - GRID_GAP * (cols - 1)) / cols);
  });

  const activeWidgets = computed<CanvasWidgetItem[]>(() => optimisticWidgets() ?? props.widgets);

  const packedWidgets = computed<CanvasWidgetItem[]>(() => packGrid(activeWidgets(), columns()));

  // Live magnetic reflow preview: while dragging over a new cell, sibling cards glide smoothly aside
  const displayWidgets = computed<CanvasWidgetItem[]>(() => {
    const base = packedWidgets();
    const d = drag();
    if (!props.editMode || !d) return base;
    if (d.targetX === d.originX && d.targetY === d.originY) return base;
    return packGrid(
      base.map((w) => (w.id === d.widgetId ? { ...w, x: d.targetX, y: d.targetY } : w)),
      columns(),
      d.widgetId,
    );
  });

  // Paint the actively dragged card last so it always floats above sibling cards
  const renderOrderedWidgets = computed<CanvasWidgetItem[]>(() => {
    const list = displayWidgets();
    const draggingId = drag()?.widgetId;
    if (!draggingId) return list;
    const dragged = list.find((w) => w.id === draggingId);
    if (!dragged) return list;
    return [...list.filter((w) => w.id !== draggingId), dragged];
  });

  const totalRows = computed<number>(() => {
    const base = computeGridRows(displayWidgets(), columns());
    const d = drag();
    return d ? Math.max(base, d.targetY + d.spanH) : base;
  });

  const containerHeight = computed<number>(() => {
    const rows = totalRows();
    return rows * ROW_HEIGHT + Math.max(0, rows - 1) * GRID_GAP;
  });

  const commitWithRollback = (
    previousWidgets: CanvasWidgetItem[],
    nextWidgets: CanvasWidgetItem[],
    persistFn: () => void | Promise<void>,
  ) => {
    triggerReflowAnimation();
    try {
      const maybePromise = persistFn();
      if (maybePromise && typeof (maybePromise as Promise<void>).then === "function") {
        optimisticWidgets.set(nextWidgets);
        void (maybePromise as Promise<void>)
          .then(() => {
            optimisticWidgets.set(null);
          })
          .catch((err) => {
            triggerReflowAnimation();
            optimisticWidgets.set(null);
            props.onRollbackLayout?.(previousWidgets);
            props.onPersistError?.(err);
          });
      }
    } catch (err) {
      triggerReflowAnimation();
      optimisticWidgets.set(null);
      props.onRollbackLayout?.(previousWidgets);
      props.onPersistError?.(err);
    }
  };

  const createPanHandlers = (item: CanvasWidgetItem) => {
    if (!props.editMode) return {};
    const responder = PanResponder.create({
      onStartShouldSetPanResponder: () => props.editMode,
      onMoveShouldSetPanResponder: (_, gs) =>
        props.editMode && (Math.abs(gs.dx) > 4 || Math.abs(gs.dy) > 4),
      onPanResponderGrant: () => {
        const current = packedWidgets().find((w) => w.id === item.id) ?? item;
        const span = sizeToSpan(current.size, columns());
        drag.set({
          widgetId: current.id,
          originX: current.x,
          originY: current.y,
          dx: 0,
          dy: 0,
          targetX: current.x,
          targetY: current.y,
          spanW: span.w,
          spanH: span.h,
        });
      },
      onPanResponderMove: (_, gs) => {
        const prev = drag();
        const originX = prev?.widgetId === item.id ? prev.originX : item.x;
        const originY = prev?.widgetId === item.id ? prev.originY : item.y;
        const cols = columns();
        const span = sizeToSpan(item.size, cols);
        const stepX = colWidth() + GRID_GAP;
        const stepY = ROW_HEIGHT + GRID_GAP;
        const rawX = originX + Math.round(gs.dx / stepX);
        const rawY = originY + Math.round(gs.dy / stepY);
        const targetX = Math.max(0, Math.min(rawX, cols - span.w));
        const targetY = Math.max(0, rawY);

        if (prev && (prev.targetX !== targetX || prev.targetY !== targetY)) {
          triggerReflowAnimation(160);
        }

        drag.set({
          widgetId: item.id,
          originX,
          originY,
          dx: gs.dx,
          dy: gs.dy,
          targetX,
          targetY,
          spanW: span.w,
          spanH: span.h,
        });
      },
      onPanResponderRelease: () => {
        const d = drag();
        drag.set(null);
        if (d && (d.targetX !== d.originX || d.targetY !== d.originY)) {
          const prevWidgets = packedWidgets().map((w) => ({ ...w }));
          const nextWidgets = packGrid(
            prevWidgets.map((w) => (w.id === item.id ? { ...w, x: d.targetX, y: d.targetY } : w)),
            columns(),
            item.id,
          );
          commitWithRollback(prevWidgets, nextWidgets, () =>
            props.onMoveWidget(item.id, d.targetX, d.targetY),
          );
        } else {
          triggerReflowAnimation(160);
        }
      },
      onPanResponderTerminate: () => {
        triggerReflowAnimation(160);
        drag.set(null);
      },
    });
    return responder.panHandlers;
  };

  return (
    <View
      testID="bento-grid"
      class="relative w-full"
      style={{ height: containerHeight() }}
      onLayout={(ev) => {
        const nextW = Math.round(ev.bounds.size.width);
        if (nextW > 0 && Math.abs(nextW - measuredWidth()) > 2) {
          measuredWidth.set(nextW);
        }
      }}
    >
      {/* Dashed Drop-Slot Preview while dragging in Edit Mode */}
      <If when={Boolean(props.editMode && drag())}>
        {() => {
          const d = drag()!;
          const cw = colWidth();
          const left = d.targetX * (cw + GRID_GAP);
          const top = d.targetY * (ROW_HEIGHT + GRID_GAP);
          const width = d.spanW * cw + (d.spanW - 1) * GRID_GAP;
          const height = d.spanH * ROW_HEIGHT + (d.spanH - 1) * GRID_GAP;
          return (
            <View
              testID="bento-drop-preview"
              style={{ ...G2, position: "absolute", left, top, width, height, zIndex: 0 }}
              class="rounded-[20px] border-2 border-dashed border-ring bg-tint-group/40"
            />
          );
        }}
      </If>

      <Each of={renderOrderedWidgets()} key={(w) => w.id}>
        {(widget) => {
          const isDragging = () => drag()?.widgetId === widget().id;
          const cardStyle = computed(() => {
            const item = widget();
            const cols = columns();
            const cw = colWidth();
            const span = sizeToSpan(item.size, cols);
            const width = Math.floor(span.w * cw + (span.w - 1) * GRID_GAP);
            const height = span.h * ROW_HEIGHT + (span.h - 1) * GRID_GAP;
            const activeDrag = drag();
            const dragging = activeDrag?.widgetId === item.id;
            const left = Math.floor(
              dragging
                ? (activeDrag?.originX ?? item.x) * (cw + GRID_GAP) + (activeDrag?.dx ?? 0)
                : item.x * (cw + GRID_GAP),
            );
            const top = Math.floor(
              dragging
                ? (activeDrag?.originY ?? item.y) * (ROW_HEIGHT + GRID_GAP) + (activeDrag?.dy ?? 0)
                : item.y * (ROW_HEIGHT + GRID_GAP),
            );
            return {
              position: "absolute" as const,
              left,
              top,
              width,
              height,
              zIndex: dragging ? 50 : 1,
            };
          });

          return (
            <View
              class={isDragging() ? "z-50" : "z-0"}
              style={cardStyle()}
              {...createPanHandlers(widget())}
            >
              <WidgetCardShell
                widget={widget()}
                resolved={props.resolvedMap[widget().id] ?? null}
                loading={props.loading}
                refreshing={Boolean(props.refreshingIds?.has(widget().id))}
                editMode={props.editMode}
                dragging={isDragging()}
                handlers={props.handlers}
                onQuickAdd={
                  props.onQuickAddForWidget && resolveWidgetQuickAddRoute(widget().source_id)
                    ? () => props.onQuickAddForWidget?.(widget())
                    : undefined
                }
                onRename={
                  props.onRenameWidget
                    ? (title) => props.onRenameWidget?.(widget().id, title)
                    : undefined
                }
                onResize={(sz) => {
                  const item = widget();
                  const prevWidgets = packedWidgets().map((w) => ({ ...w }));
                  const nextWidgets = packGrid(
                    prevWidgets.map((w) => (w.id === item.id ? { ...w, size: sz } : w)),
                    columns(),
                    item.id,
                  );
                  commitWithRollback(prevWidgets, nextWidgets, () =>
                    props.onResizeWidget(item.id, sz),
                  );
                }}
                onSurfaceChange={(surface) => props.onSurfaceChange(widget().id, surface)}
                onDensityChange={
                  props.onDensityChange
                    ? (density) => props.onDensityChange?.(widget().id, density)
                    : undefined
                }
                onDuplicate={
                  props.onDuplicateWidget
                    ? () => {
                        triggerReflowAnimation();
                        props.onDuplicateWidget?.(widget().id);
                      }
                    : undefined
                }
                onRefreshWidget={
                  props.onRefreshWidget ? () => props.onRefreshWidget?.(widget().id) : undefined
                }
                onRemove={() => {
                  triggerReflowAnimation();
                  props.onRemoveWidget(widget().id);
                }}
                onShiftOrder={(delta) => {
                  triggerReflowAnimation();
                  props.onShiftOrder(widget().id, delta);
                }}
                onRetry={props.onRetry}
              />
            </View>
          );
        }}
      </Each>
    </View>
  );
}
