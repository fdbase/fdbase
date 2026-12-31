/**
 * BentoGrid — Responsive 4 → 2 → 1 discrete Bento Grid layout engine.
 * - Normal mode: drag completely disabled; crisp interactive cards.
 * - Edit mode: PanResponder drag-and-drop with dashed drop-slot preview,
 *   subtle elevation (no continuous wiggle), LayoutAnimation <= 200ms
 *   respecting `reduceMotion()`, plus resize / keyboard-reorder / remove controls.
 */
import { computed, type JSX, LayoutAnimation, PanResponder, reduceMotion, signal, View, windowSize } from "nsh";
import type {
  CanvasWidgetItem,
  ResolvedWidgetData,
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
  editMode: boolean;
  handlers?: WidgetInteractionHandlers;
  onMoveWidget: (widgetId: string, x: number, y: number) => void | Promise<void>;
  onResizeWidget: (widgetId: string, size: WidgetSize) => void | Promise<void>;
  onSurfaceChange: (widgetId: string, surface: WidgetSurface) => void;
  onRemoveWidget: (widgetId: string) => void;
  onShiftOrder: (widgetId: string, delta: -1 | 1) => void;
  onRetry?: () => void;
  onQuickAddForWidget?: (widget: CanvasWidgetItem) => void;
  /** Optional error callback invoked when an async layout persistence fails and rolls back. */
  onPersistError?: (error: unknown) => void;
  /** Optional rollback callback invoked with the pre-drag widget layout when persistence fails. */
  onRollbackLayout?: (previousWidgets: CanvasWidgetItem[]) => void;
}

interface DragState {
  widgetId: string;
  dx: number;
  dy: number;
  targetX: number;
  targetY: number;
  spanW: number;
  spanH: number;
}

function triggerReflowAnimation(): void {
  if (reduceMotion()) return;
  try {
    LayoutAnimation.configureNext({
      duration: 180,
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

  const columns = computed<number>(() => {
    const w = measuredWidth() > 0 ? measuredWidth() : Math.max(320, windowSize().width - 260);
    return resolveGridColumns(w);
  });

  const effectiveWidth = computed<number>(() => {
    const w = measuredWidth() > 0 ? measuredWidth() : Math.max(320, windowSize().width - 260);
    return Math.max(280, w);
  });

  const colWidth = computed<number>(() => {
    const cols = columns();
    return Math.max(140, (effectiveWidth() - GRID_GAP * (cols - 1)) / cols);
  });

  const activeWidgets = computed<CanvasWidgetItem[]>(() => optimisticWidgets() ?? props.widgets);

  const packedWidgets = computed<CanvasWidgetItem[]>(() => packGrid(activeWidgets(), columns()));

  // Paint the actively dragged card last so it always floats above sibling cards
  const renderOrderedWidgets = computed<CanvasWidgetItem[]>(() => {
    const list = packedWidgets();
    const draggingId = drag()?.widgetId;
    if (!draggingId) return list;
    const dragged = list.find((w) => w.id === draggingId);
    if (!dragged) return list;
    return [...list.filter((w) => w.id !== draggingId), dragged];
  });

  const totalRows = computed<number>(() => {
    const base = computeGridRows(packedWidgets(), columns());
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
        const span = sizeToSpan(item.size, columns());
        drag.set({
          widgetId: item.id,
          dx: 0,
          dy: 0,
          targetX: item.x,
          targetY: item.y,
          spanW: span.w,
          spanH: span.h,
        });
      },
      onPanResponderMove: (_, gs) => {
        const cols = columns();
        const span = sizeToSpan(item.size, cols);
        const stepX = colWidth() + GRID_GAP;
        const stepY = ROW_HEIGHT + GRID_GAP;
        const rawX = item.x + Math.round(gs.dx / stepX);
        const rawY = item.y + Math.round(gs.dy / stepY);
        const targetX = Math.max(0, Math.min(rawX, cols - span.w));
        const targetY = Math.max(0, rawY);
        drag.set({
          widgetId: item.id,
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
        if (d && (d.targetX !== item.x || d.targetY !== item.y)) {
          const prevWidgets = packedWidgets().map((w) => ({ ...w }));
          const nextWidgets = packGrid(
            prevWidgets.map((w) => (w.id === item.id ? { ...w, x: d.targetX, y: d.targetY } : w)),
            columns(),
            item.id,
          );
          commitWithRollback(prevWidgets, nextWidgets, () =>
            props.onMoveWidget(item.id, d.targetX, d.targetY),
          );
        }
      },
      onPanResponderTerminate: () => {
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
          const item = widget();
          const cols = columns();
          const cw = colWidth();
          const span = sizeToSpan(item.size, cols);
          const baseLeft = item.x * (cw + GRID_GAP);
          const baseTop = item.y * (ROW_HEIGHT + GRID_GAP);
          const width = span.w * cw + (span.w - 1) * GRID_GAP;
          const height = span.h * ROW_HEIGHT + (span.h - 1) * GRID_GAP;
          const activeDrag = drag();
          const isDragging = activeDrag?.widgetId === item.id;
          const left = isDragging ? baseLeft + (activeDrag?.dx ?? 0) : baseLeft;
          const top = isDragging ? baseTop + (activeDrag?.dy ?? 0) : baseTop;

          return (
            <View
              class={isDragging ? "z-50" : "z-0"}
              style={{
                position: "absolute",
                left,
                top,
                width,
                height,
                zIndex: isDragging ? 50 : 1,
              }}
              {...createPanHandlers(item)}
            >
              <WidgetCardShell
                widget={item}
                resolved={props.resolvedMap[item.id] ?? null}
                loading={props.loading}
                editMode={props.editMode}
                dragging={isDragging}
                handlers={props.handlers}
                onQuickAdd={
                  props.onQuickAddForWidget && resolveWidgetQuickAddRoute(item.source_id)
                    ? () => props.onQuickAddForWidget?.(item)
                    : undefined
                }
                onResize={(sz) => {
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
                onSurfaceChange={(surface) => props.onSurfaceChange(item.id, surface)}
                onRemove={() => {
                  triggerReflowAnimation();
                  props.onRemoveWidget(item.id);
                }}
                onShiftOrder={(delta) => {
                  triggerReflowAnimation();
                  props.onShiftOrder(item.id, delta);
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
