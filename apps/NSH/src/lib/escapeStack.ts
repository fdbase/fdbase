/**
 * 5-layer Global Escape Arbitration Stack (`EscapeDismissStack`).
 *
 * Strict priority order (5 highest → 1 lowest, LIFO tie-breaker within equal priority):
 *   5: Popover / Floating Menu / Notification Sheet
 *   4: Modal Dialog (CommandPalette / QuickCapture / ProfileEditor / QuitConfirm)
 *   3: Inline Edit / Active Selection / Mention / Slash / Thread Search
 *   2: Zen Mode / Right Preview / Inspector Full View
 *   1: Abort Active Streaming Generation
 *
 * Guarantees at most ONE global `escape` keymap binding is active at any time
 * (shared between `registerWorkbenchShortcuts()` and standalone test harnesses),
 * eliminating Escape double-fire competition with zero listener leaks.
 */
import { keymap } from "nsh";

export const ESCAPE_PRIORITY = {
  /** Priority 1: Interrupt active streaming generation. */
  STREAM_ABORT: 1,
  /** Priority 2: Exit Zen mode or close right preview/expanded inspector. */
  ZEN_OR_PREVIEW: 2,
  /** Priority 3: Exit inline edit mode, cancel rename/find, or clear selection. */
  INLINE_EDIT: 3,
  /** Priority 4: Close modal dialogs (ToneDialog, CommandPalette, QuickCapture). */
  DIALOG: 4,
  /** Priority 5: Close floating Popover, ContextMenu, or Notification drawer. */
  POPOVER: 5,
} as const;

export type EscapeLayerPriority = 1 | 2 | 3 | 4 | 5 | number;
export type EscapeLayerHandler = () => boolean | void;

interface EscapeLayerEntry {
  id: number;
  priority: EscapeLayerPriority;
  order: number;
  handler: EscapeLayerHandler;
}

const escapeLayers: EscapeLayerEntry[] = [];
let escapeLayerSeq = 0;
let workbenchEscapeBound = false;
let autoEscapeUnbind: (() => void) | null = null;

function syncAutoEscapeBinding(): void {
  if (workbenchEscapeBound) {
    if (autoEscapeUnbind) {
      const release = autoEscapeUnbind;
      autoEscapeUnbind = null;
      release();
    }
    return;
  }
  if (escapeLayers.length > 0) {
    if (!autoEscapeUnbind) {
      try {
        autoEscapeUnbind = keymap.bind(
          "escape",
          () => {
            dispatchEscape();
          },
          { when: "always" },
        );
      } catch {
        // Pure unit tests without a mounted keymap host degrade safely.
      }
    }
  } else if (autoEscapeUnbind) {
    const release = autoEscapeUnbind;
    autoEscapeUnbind = null;
    release();
  }
}

/** Internal hook used by `registerWorkbenchShortcuts` so only one root Escape listener exists. */
export function setWorkbenchEscapeBound(bound: boolean): void {
  workbenchEscapeBound = bound;
  syncAutoEscapeBinding();
}

/**
 * Registers a dismissible Escape layer with priority (5 highest → 1 lowest).
 * Within the same priority, the most recently registered layer runs first (LIFO).
 * Return `false` from `handler` to decline handling and fall through to the next layer;
 * returning `true` or `undefined` (`void`) marks the Escape press as consumed.
 */
export function registerEscapeLayer(
  priority: EscapeLayerPriority,
  handler: EscapeLayerHandler,
): () => void {
  escapeLayerSeq += 1;
  const entry: EscapeLayerEntry = {
    id: escapeLayerSeq,
    priority,
    order: escapeLayerSeq,
    handler,
  };
  escapeLayers.push(entry);
  syncAutoEscapeBinding();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const idx = escapeLayers.findIndex((item) => item.id === entry.id);
    if (idx >= 0) escapeLayers.splice(idx, 1);
    syncAutoEscapeBinding();
  };
}

/**
 * Dispatches a single Escape key press through the 5-layer stack, stopping at the first
 * layer that consumes it. Returns `true` if a layer consumed the event.
 */
export function dispatchEscape(): boolean {
  if (escapeLayers.length === 0) return false;
  const ordered = [...escapeLayers].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.order - a.order;
  });
  for (const entry of ordered) {
    const res = entry.handler();
    if (res !== false) {
      return true;
    }
  }
  return false;
}

/** Returns current count of registered Escape layers (useful for diagnostics/tests). */
export function getEscapeLayerCount(): number {
  return escapeLayers.length;
}

/** Clears all registered Escape layers (test-only helper). */
export function clearEscapeLayersForTest(): void {
  escapeLayers.length = 0;
  syncAutoEscapeBinding();
}

/** Alias for `dispatchEscape` preserved for callers referencing the legacy name. */
export const dispatchEscapeDismiss = dispatchEscape;
