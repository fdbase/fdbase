/**
 * Notion-style block side handles (`+` add below, grip menu & W14 pointer drag-and-drop reorder)
 * extracted from `PageEditorCanvas`. Owns the hover/drag signals and block-operation wrappers.
 */
import { signal } from "nsh";
import type { RichEditorSession, RichRange } from "nsh/base";
import {
  getSessionMarkdown,
  insertBlockBelowWithSlash,
  listTopLevelBlocks,
  reorderBlockToIndex,
  resolveActiveTopLevelBlock,
  type TopLevelBlockInfo,
} from "../workspace/editor/editorHelpers";

export interface PageBlockHandlesOptions {
  editorSession: RichEditorSession;
  isDisposed: () => boolean;
  refreshDocMirrors: () => void;
  syncSelectionFormat: () => void;
  scheduleAutoSave: () => void;
  openSlashAtRange: (range: RichRange) => void;
  focusEditor: () => void;
}

export function createPageBlockHandles(opts: PageBlockHandlesOptions) {
  const activeBlock = signal<TopLevelBlockInfo | null>(null);
  const totalBlocks = signal<number>(1);
  const blockHandleTop = signal<number>(4);
  const hoveredBlockPos = signal<number | null>(null);
  const draggingBlock = signal<TopLevelBlockInfo | null>(null);
  const dropIndicatorTop = signal<number | null>(null);
  const dropTargetIndex = signal<number | null>(null);

  const syncActiveBlockHandle = (preferredPos?: number | null) => {
    if (opts.isDisposed()) return;
    try {
      const doc = opts.editorSession.getJSON();
      const blocks = listTopLevelBlocks(doc);
      totalBlocks.set(blocks.length);
      const target = resolveActiveTopLevelBlock(
        opts.editorSession,
        preferredPos !== undefined ? preferredPos : hoveredBlockPos(),
      );
      activeBlock.set(target);
      if (!target) return;

      let y: number | null = null;
      try {
        const rect = opts.editorSession.nodeRect(target.pos) as { y?: number } | null;
        if (rect && typeof rect.y === "number" && Number.isFinite(rect.y)) {
          y = rect.y + 2;
        }
      } catch {
        // Fallback below
      }
      if (y === null) {
        try {
          const coords = opts.editorSession.coordsAtPos(Math.max(1, target.pos + 1)) as {
            y?: number;
          } | null;
          if (coords && typeof coords.y === "number" && Number.isFinite(coords.y)) {
            y = coords.y;
          }
        } catch {
          // Fallback below
        }
      }
      blockHandleTop.set(y !== null ? Math.max(0, Math.round(y)) : target.index * 28 + 2);
    } catch {
      // ignore if session disposed
    }
  };

  const handleBlockAddBelow = (block: TopLevelBlockInfo) => {
    const res = insertBlockBelowWithSlash(opts.editorSession, block, true);
    if (!res.applied) return;
    opts.refreshDocMirrors();
    opts.syncSelectionFormat();
    syncActiveBlockHandle();
    opts.scheduleAutoSave();
    if (res.slashRange) {
      opts.openSlashAtRange(res.slashRange);
    }
    opts.focusEditor();
  };

  const runBlockOperation = (op: () => boolean) => {
    if (!op()) return;
    hoveredBlockPos.set(null);
    opts.refreshDocMirrors();
    opts.syncSelectionFormat();
    syncActiveBlockHandle(null);
    opts.scheduleAutoSave();
    opts.focusEditor();
  };

  // W14: Real pointer-driven block drag-and-drop reorder
  const handleDragStartBlock = (blk: TopLevelBlockInfo, clientY: number) => {
    draggingBlock.set(blk);
    dropTargetIndex.set(blk.index);
    dropIndicatorTop.set(blockHandleTop());
    try {
      if (typeof opts.editorSession.dragBlock === "function") {
        opts.editorSession.dragBlock(blk.pos, { x: 80, y: clientY });
      }
    } catch {
      // Fallback to pointer index drop below
    }
  };

  const handleDragMoveBlock = (clientY: number) => {
    const dragging = draggingBlock();
    if (!dragging) return;
    try {
      if (typeof opts.editorSession.dragTo === "function") {
        opts.editorSession.dragTo({ x: 80, y: clientY });
      }
    } catch {
      // ignore before mount
    }
    try {
      const pos = opts.editorSession.posAtPageCoords({ x: 120, y: clientY });
      if (typeof pos === "number") {
        const target = resolveActiveTopLevelBlock(opts.editorSession, pos);
        if (target) {
          dropTargetIndex.set(target.index);
          const rect = opts.editorSession.nodeRect(target.pos) as {
            y?: number;
            height?: number;
          } | null;
          if (rect && typeof rect.y === "number") {
            const indicatorY =
              target.index > dragging.index && typeof rect.height === "number"
                ? rect.y + rect.height
                : rect.y;
            dropIndicatorTop.set(Math.max(0, Math.round(indicatorY)));
          }
        }
      }
    } catch {
      // ignore before mount
    }
  };

  const handleDragEndBlock = () => {
    const dragging = draggingBlock();
    const targetIdx = dropTargetIndex();
    const prevMd = getSessionMarkdown(opts.editorSession);
    try {
      if (typeof opts.editorSession.endDrag === "function") {
        opts.editorSession.endDrag();
      }
    } catch {
      // ignore
    }
    const afterNativeMd = getSessionMarkdown(opts.editorSession);
    if (dragging && targetIdx !== null && targetIdx !== dragging.index && afterNativeMd === prevMd) {
      reorderBlockToIndex(opts.editorSession, dragging.index, targetIdx);
    }
    draggingBlock.set(null);
    dropTargetIndex.set(null);
    dropIndicatorTop.set(null);
    opts.refreshDocMirrors();
    syncActiveBlockHandle(null);
    opts.scheduleAutoSave();
  };

  return {
    activeBlock,
    totalBlocks,
    blockHandleTop,
    hoveredBlockPos,
    draggingBlock,
    dropIndicatorTop,
    syncActiveBlockHandle,
    handleBlockAddBelow,
    runBlockOperation,
    handleDragStartBlock,
    handleDragMoveBlock,
    handleDragEndBlock,
  };
}
