"use client";
/* @tone-ui-primitive */

import { ChevronRight } from "lucide-react";
import { LayoutGroup, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE, ToneFileIcon, ToneIconFolder } from "@/components/ui/icons";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import { isImeComposing, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneBadge } from "@/components/ui/badge";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapse } from "@/components/ui/presence";

/**
 * ToneTreeView — General-purpose & IDE file tree with custom icons, controlled expansion,
 * bottom-up leaf-truth multi-select checkboxes (filtering disabled items), WAI-ARIA treeitem
 * semantics (`aria-setsize`/`aria-posinset`), typeahead search, and virtualized keyboard scrolling.
 */

interface ToneVirtualItem {
  index: number;
  start: number;
  size: number;
}

function useToneSimpleVirtualizer(options: {
  count: number;
  getScrollElement: () => HTMLElement | null;
  estimateSize: (index: number) => number;
  measureElement?: (el: HTMLElement) => number;
  overscan?: number;
}) {
  const { count, getScrollElement, estimateSize, overscan = 8 } = options;
  const [scrollState, setScrollState] = React.useState({ scrollTop: 0, viewportHeight: 320 });

  React.useEffect(() => {
    const el = getScrollElement();
    if (!el) return;
    const sync = () => {
      setScrollState((prev) => {
        const nextTop = el.scrollTop;
        const nextHeight = el.clientHeight || 320;
        if (prev.scrollTop === nextTop && prev.viewportHeight === nextHeight) return prev;
        return { scrollTop: nextTop, viewportHeight: nextHeight };
      });
    };
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", sync);
      ro?.disconnect();
    };
  }, [getScrollElement, count]);

  const layout = React.useMemo(() => {
    const offsets: number[] = [];
    const sizes: number[] = [];
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      offsets.push(total);
      const sz = estimateSize(i);
      sizes.push(sz);
      total += sz;
    }
    return { offsets, sizes, total };
  }, [count, estimateSize]);

  const virtualItems = React.useMemo<ToneVirtualItem[]>(() => {
    if (count === 0) return [];
    const { offsets, sizes } = layout;
    const viewTop = scrollState.scrollTop;
    const viewBottom = viewTop + scrollState.viewportHeight;
    let startIdx = 0;
    while (startIdx < count && offsets[startIdx]! + sizes[startIdx]! < viewTop) {
      startIdx += 1;
    }
    let endIdx = startIdx;
    while (endIdx < count && offsets[endIdx]! <= viewBottom) {
      endIdx += 1;
    }
    const from = Math.max(0, startIdx - overscan);
    const to = Math.min(count - 1, endIdx + overscan);
    const items: ToneVirtualItem[] = [];
    for (let i = from; i <= to; i += 1) {
      items.push({ index: i, start: offsets[i]!, size: sizes[i]! });
    }
    return items;
  }, [count, layout, overscan, scrollState.scrollTop, scrollState.viewportHeight]);

  const scrollToIndex = React.useCallback(
    (index: number, _opts?: { align?: "auto" | "start" | "center" | "end" }) => {
      const el = getScrollElement();
      if (!el || index < 0 || index >= count) return;
      const top = layout.offsets[index] ?? 0;
      const size = layout.sizes[index] ?? 32;
      if (top < el.scrollTop) {
        el.scrollTop = top;
      } else if (top + size > el.scrollTop + el.clientHeight) {
        el.scrollTop = Math.max(0, top + size - el.clientHeight);
      }
    },
    [count, getScrollElement, layout],
  );

  return React.useMemo(
    () => ({
      getTotalSize: () => layout.total,
      getVirtualItems: () => virtualItems,
      scrollToIndex,
      measureElement: (_el: HTMLElement | null) => {},
    }),
    [layout.total, scrollToIndex, virtualItems],
  );
}

export interface ToneTreeNode {
  id: string;
  label: string;
  /** Optional node kind (`"folder" | "file"` for file-tree mode; inferred from `children` in default mode). */
  kind?: "folder" | "file";
  icon?: React.ReactNode;
  badge?: string;
  disabled?: boolean;
  children?: ReadonlyArray<ToneTreeNode>;
}

export interface ToneTreeViewProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "onSelect"> {
  nodes: ReadonlyArray<ToneTreeNode>;
  selectedId?: string;
  onSelect?: (id: string) => void;
  /** Visual variant: `"files"` (monospace IDE file tree) or `"default"` (sans-serif org/taxonomy tree). */
  variant?: "default" | "files";
  /** Controlled expanded node IDs. */
  expandedIds?: ReadonlyArray<string>;
  defaultExpanded?: ReadonlyArray<string>;
  onExpandedChange?: (ids: string[]) => void;
  /** Enable multi-select checkboxes with parent/child cascade. */
  checkable?: boolean;
  checkedIds?: ReadonlyArray<string>;
  defaultCheckedIds?: ReadonlyArray<string>;
  onCheckedChange?: (ids: string[]) => void;
  /** Optional custom icon renderer for nodes (overridden by `node.icon` when provided). */
  renderIcon?: (
    node: ToneTreeNode,
    state: { isBranch: boolean; isOpen: boolean },
  ) => React.ReactNode;
  /** Enable lightweight row virtualization (defaults to auto when > 120 visible nodes). */
  virtualize?: boolean;
  /** Scroll viewport max height when virtualized (default `360`). */
  maxHeight?: number | string;
  locale?: ToneLocale;
  className?: string;
}

function isToneTreeBranchNode(node: ToneTreeNode): boolean {
  return node.kind === "folder" || Boolean(node.children && node.children.length > 0);
}

/** Collects enabled target IDs (enabled leaf IDs, or the node itself when it has no enabled child subtree). */
function collectEnabledLeafIds(node: ToneTreeNode): string[] {
  if (node.disabled) return [];
  if (!node.children || node.children.length === 0) return [node.id];
  const leaves: string[] = [];
  for (const child of node.children) {
    leaves.push(...collectEnabledLeafIds(child));
  }
  return leaves;
}

/** Derives visual check state strictly from enabled descendant leaves so stale parent IDs never lock indeterminate. */
function resolveNodeCheckState(
  node: ToneTreeNode,
  checkedSet: Set<string>,
): "checked" | "indeterminate" | "unchecked" {
  if (!node.children || node.children.length === 0) {
    return checkedSet.has(node.id) ? "checked" : "unchecked";
  }
  const leaves = collectEnabledLeafIds(node);
  if (leaves.length === 0) {
    return checkedSet.has(node.id) ? "checked" : "unchecked";
  }
  let count = 0;
  for (const id of leaves) {
    if (checkedSet.has(id)) count += 1;
  }
  if (count === 0) return "unchecked";
  if (count === leaves.length) return "checked";
  return "indeterminate";
}

/** Reconciles branch IDs bottom-up after a leaf set mutation so parents accurately reflect child state. */
function reconcileCheckedIds(nodes: ReadonlyArray<ToneTreeNode>, leafSet: Set<string>): string[] {
  const next = new Set<string>(leafSet);
  const walk = (list: ReadonlyArray<ToneTreeNode>) => {
    for (const node of list) {
      if (node.children && node.children.length > 0) {
        walk(node.children);
        const leaves = collectEnabledLeafIds(node);
        if (leaves.length > 0) {
          if (leaves.every((id) => leafSet.has(id))) {
            next.add(node.id);
          } else {
            next.delete(node.id);
          }
        }
      }
    }
  };
  walk(nodes);
  return Array.from(next);
}

/** Expands any initially checked branch IDs into their enabled leaves so controlled/default branch IDs still work. */
function expandCheckedLeaves(nodes: ReadonlyArray<ToneTreeNode>, rawSet: Set<string>): Set<string> {
  const leafSet = new Set<string>();
  const walk = (list: ReadonlyArray<ToneTreeNode>, ancestorChecked: boolean) => {
    for (const node of list) {
      const selfChecked = rawSet.has(node.id);
      if (node.children && node.children.length > 0) {
        // Only treat branch ID as "all checked" when no individual child states contradict it
        walk(node.children, ancestorChecked || selfChecked);
      } else if (!node.disabled && (selfChecked || ancestorChecked)) {
        leafSet.add(node.id);
      }
    }
  };
  walk(nodes, false);
  return leafSet;
}

export const ToneTreeView = React.forwardRef<HTMLDivElement, ToneTreeViewProps>(
  function ToneTreeView(
    {
      nodes,
      selectedId,
      onSelect,
      variant,
      expandedIds: controlledExpandedIds,
      defaultExpanded = [],
      onExpandedChange,
      checkable = false,
      checkedIds: controlledCheckedIds,
      defaultCheckedIds = [],
      onCheckedChange,
      renderIcon,
      virtualize,
      maxHeight = 360,
      locale: localeProp,
      className = "",
      "aria-label": ariaLabelProp,
      ...rest
    },
    ref,
  ) {
    const isZh = isToneZhLocale(useToneLocale(localeProp));
    const motionMode = useToneMotionMode();
    const springTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);

    const resolvedVariant: "default" | "files" =
      variant ??
      (nodes.some((n) => n.kind === "folder" || n.kind === "file") ? "files" : "default");

    const [uncontrolledExpanded, setUncontrolledExpanded] = React.useState<string[]>(() => [
      ...defaultExpanded,
    ]);
    const isExpandedControlled = controlledExpandedIds !== undefined;
    const activeExpandedList = isExpandedControlled ? controlledExpandedIds : uncontrolledExpanded;
    const expandedSet = React.useMemo(() => new Set(activeExpandedList), [activeExpandedList]);

    const setExpandedFor = React.useCallback(
      (id: string, open: boolean) => {
        const next = open
          ? Array.from(new Set([...activeExpandedList, id]))
          : activeExpandedList.filter((item) => item !== id);
        if (!isExpandedControlled) setUncontrolledExpanded(next);
        onExpandedChange?.(next);
      },
      [activeExpandedList, isExpandedControlled, onExpandedChange],
    );

    const [uncontrolledChecked, setUncontrolledChecked] = React.useState<string[]>(() => [
      ...defaultCheckedIds,
    ]);
    const isCheckedControlled = controlledCheckedIds !== undefined;
    const activeCheckedList = isCheckedControlled ? controlledCheckedIds : uncontrolledChecked;
    const checkedSet = React.useMemo(() => new Set(activeCheckedList), [activeCheckedList]);

    const toggleCheckNode = React.useCallback(
      (node: ToneTreeNode) => {
        if (node.disabled) return;
        const targetLeaves = collectEnabledLeafIds(node);
        if (targetLeaves.length === 0) {
          // Branch with only disabled children: toggle self safely without touching children
          const next = checkedSet.has(node.id)
            ? activeCheckedList.filter((id) => id !== node.id)
            : [...activeCheckedList, node.id];
          if (!isCheckedControlled) setUncontrolledChecked(next);
          onCheckedChange?.(next);
          return;
        }
        // Build current leaf set directly from raw checked leaf IDs (don't re-expand stale parent IDs!)
        const currentLeafSet = new Set<string>();
        const collectCurrentLeaves = (list: ReadonlyArray<ToneTreeNode>) => {
          for (const n of list) {
            if (n.children && n.children.length > 0) {
              collectCurrentLeaves(n.children);
            } else if (!n.disabled && checkedSet.has(n.id)) {
              currentLeafSet.add(n.id);
            }
          }
        };
        collectCurrentLeaves(nodes);
        // If caller seeded only a branch ID with zero leaves explicitly listed, honor it on first toggle
        const allChecked = targetLeaves.every((id) => currentLeafSet.has(id));
        if (currentLeafSet.size === 0 && checkedSet.has(node.id)) {
          const seeded = expandCheckedLeaves(nodes, checkedSet);
          for (const id of seeded) currentLeafSet.add(id);
        }
        const nextLeafSet = new Set(currentLeafSet);
        if (allChecked) {
          for (const id of targetLeaves) nextLeafSet.delete(id);
        } else {
          for (const id of targetLeaves) nextLeafSet.add(id);
        }
        const next = reconcileCheckedIds(nodes, nextLeafSet);
        if (!isCheckedControlled) setUncontrolledChecked(next);
        onCheckedChange?.(next);
      },
      [activeCheckedList, checkedSet, isCheckedControlled, nodes, onCheckedChange],
    );

    const [hoveredId, setHoveredId] = React.useState<string | null>(null);
    const [focusedId, setFocusedId] = React.useState<string | null>(selectedId ?? null);
    const itemRefs = React.useRef<Record<string, HTMLDivElement | null>>({});
    const treeId = React.useId();
    const scrollRef = React.useRef<HTMLDivElement | null>(null);
    const typeaheadRef = React.useRef<{ buffer: string; timer: number | null }>({
      buffer: "",
      timer: null,
    });

    React.useEffect(
      () => () => {
        if (typeaheadRef.current.timer !== null && typeof window !== "undefined") {
          window.clearTimeout(typeaheadRef.current.timer);
        }
      },
      [],
    );

    const visibleEntries = React.useMemo(() => {
      const out: Array<{
        node: ToneTreeNode;
        parentId: string | null;
        depth: number;
        posInSet: number;
        setSize: number;
      }> = [];
      const walk = (list: ReadonlyArray<ToneTreeNode>, parentId: string | null, depth: number) => {
        const setSize = list.length;
        for (let i = 0; i < setSize; i++) {
          const node = list[i]!;
          out.push({ node, parentId, depth, posInSet: i + 1, setSize });
          if (isToneTreeBranchNode(node) && expandedSet.has(node.id) && node.children?.length) {
            walk(node.children, node.id, depth + 1);
          }
        }
      };
      walk(nodes, null, 0);
      return out;
    }, [nodes, expandedSet]);

    const shouldVirtualize = virtualize ?? visibleEntries.length > 120;
    const getScrollElement = React.useCallback(() => scrollRef.current, []);
    const estimateSize = React.useCallback(() => 32, []);
    const rowVirtualizer = useToneSimpleVirtualizer({
      count: shouldVirtualize ? visibleEntries.length : 0,
      getScrollElement,
      estimateSize,
      overscan: 10,
    });

    const tabStopId = React.useMemo(() => {
      if (focusedId && visibleEntries.some((e) => e.node.id === focusedId && !e.node.disabled)) {
        return focusedId;
      }
      if (selectedId && visibleEntries.some((e) => e.node.id === selectedId && !e.node.disabled)) {
        return selectedId;
      }
      return visibleEntries.find((e) => !e.node.disabled)?.node.id ?? null;
    }, [focusedId, selectedId, visibleEntries]);

    const focusNode = React.useCallback(
      (id: string) => {
        setFocusedId(id);
        const existing = itemRefs.current[id];
        if (shouldVirtualize) {
          const targetIdx = visibleEntries.findIndex((entry) => entry.node.id === id);
          if (targetIdx >= 0) {
            rowVirtualizer.scrollToIndex(targetIdx, { align: "auto" });
          }
          if (existing) {
            existing.focus();
          } else if (typeof window !== "undefined") {
            window.requestAnimationFrame(() => {
              itemRefs.current[id]?.focus();
            });
          }
          return;
        }
        existing?.focus();
      },
      [rowVirtualizer, shouldVirtualize, visibleEntries],
    );

    const findNextEnabledIndex = (startIdx: number, delta: 1 | -1): number => {
      let i = startIdx + delta;
      while (i >= 0 && i < visibleEntries.length) {
        if (!visibleEntries[i]?.node.disabled) return i;
        i += delta;
      }
      return -1;
    };

    const handleTreeKeyDown = (
      e: React.KeyboardEvent<HTMLDivElement>,
      node: ToneTreeNode,
      parentId: string | null,
    ) => {
      if (e.target !== e.currentTarget || isImeComposing(e)) return;
      const idx = visibleEntries.findIndex((entry) => entry.node.id === node.id);
      if (idx < 0) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        const nextIdx = findNextEnabledIndex(idx, 1);
        if (nextIdx >= 0) focusNode(visibleEntries[nextIdx]!.node.id);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const prevIdx = findNextEnabledIndex(idx, -1);
        if (prevIdx >= 0) focusNode(visibleEntries[prevIdx]!.node.id);
      } else if (e.key === "Home") {
        e.preventDefault();
        const first = visibleEntries.find((entry) => !entry.node.disabled);
        if (first) focusNode(first.node.id);
      } else if (e.key === "End") {
        e.preventDefault();
        for (let i = visibleEntries.length - 1; i >= 0; i -= 1) {
          if (!visibleEntries[i]?.node.disabled) {
            focusNode(visibleEntries[i]!.node.id);
            break;
          }
        }
      } else if (e.key === "ArrowRight") {
        if (isToneTreeBranchNode(node)) {
          e.preventDefault();
          if (!expandedSet.has(node.id)) {
            setExpandedFor(node.id, true);
          } else if (node.children && node.children.length > 0) {
            const firstChild = node.children.find((child) => !child.disabled);
            if (firstChild) focusNode(firstChild.id);
          }
        }
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (isToneTreeBranchNode(node) && expandedSet.has(node.id)) {
          setExpandedFor(node.id, false);
        } else if (parentId) {
          const parentEntry = visibleEntries.find((entry) => entry.node.id === parentId);
          if (parentEntry && !parentEntry.node.disabled) {
            focusNode(parentId);
          }
        }
      } else if (e.key === " " && checkable) {
        e.preventDefault();
        toggleCheckNode(node);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (node.disabled) return;
        if (isToneTreeBranchNode(node)) {
          setExpandedFor(node.id, !expandedSet.has(node.id));
        }
        onSelect?.(node.id);
      } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // WAI-ARIA TreeView typeahead navigation
        const state = typeaheadRef.current;
        if (state.timer !== null && typeof window !== "undefined") {
          window.clearTimeout(state.timer);
        }
        state.buffer += e.key.toLowerCase();
        if (typeof window !== "undefined") {
          state.timer = window.setTimeout(() => {
            state.buffer = "";
            state.timer = null;
          }, 500);
        }
        const query = state.buffer;
        const total = visibleEntries.length;
        const startOffset = query.length === 1 ? 1 : 0;
        for (let step = startOffset; step < total + startOffset; step++) {
          const entry = visibleEntries[(idx + step) % total]!;
          if (!entry.node.disabled && entry.node.label.toLowerCase().startsWith(query)) {
            focusNode(entry.node.id);
            break;
          }
        }
      }
    };

    const renderRowInner = (
      node: ToneTreeNode,
      _depth: number,
      isBranch: boolean,
      isOpen: boolean,
      _isSelected: boolean,
      checkState: "checked" | "indeterminate" | "unchecked",
    ) => (
      <>
        <span className="relative z-10 flex min-w-0 items-center gap-1.5">
          {isBranch ? (
            <motion.span
              animate={{ rotate: isOpen ? 90 : 0 }}
              transition={springTx}
              className="inline-flex shrink-0 text-[var(--tone-ink-faint)]"
            >
              <ChevronRight
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className={!isOpen ? "tone-rtl-flip" : undefined}
              />
            </motion.span>
          ) : (
            <span className="inline-block w-3 shrink-0" />
          )}

          {checkable && (
            <span
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
              className="inline-flex shrink-0"
            >
              <ToneCheckbox
                checked={
                  checkState === "checked"
                    ? true
                    : checkState === "indeterminate"
                      ? "indeterminate"
                      : false
                }
                disabled={node.disabled}
                onCheckedChange={() => toggleCheckNode(node)}
                aria-label={node.label}
                locale={localeProp}
              />
            </span>
          )}

          {node.icon !== undefined ? (
            <span className="inline-flex shrink-0 text-[var(--tone-ink-muted)]">{node.icon}</span>
          ) : renderIcon ? (
            <span className="inline-flex shrink-0 text-[var(--tone-ink-muted)]">
              {renderIcon(node, { isBranch, isOpen })}
            </span>
          ) : resolvedVariant === "files" ? (
            isBranch ? (
              <ToneIconFolder size={14} active={isOpen} className="text-[var(--tone-ink-muted)]" />
            ) : (
              <ToneFileIcon
                fileName={node.label}
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0"
              />
            )
          ) : null}

          <span
            style={
              resolvedVariant === "files"
                ? { fontFamily: "var(--tone-font-mono)" }
                : { fontFamily: "var(--tone-font-sans)" }
            }
            className="truncate text-[length:var(--tone-text-caption)]"
          >
            {node.label}
          </span>
        </span>
        {node.badge && (
          <ToneBadge
            tone="neutral"
            size="sm"
            className="relative z-10 shrink-0 px-1.5 py-0 text-[length:var(--tone-text-xs)]"
          >
            {node.badge}
          </ToneBadge>
        )}
      </>
    );

    const renderNodes = (
      list: ReadonlyArray<ToneTreeNode>,
      depth: number,
      parentId: string | null,
    ) =>
      list.map((node, i) => {
        const isBranch = isToneTreeBranchNode(node);
        const isOpen = expandedSet.has(node.id);
        const isSelected = selectedId === node.id;
        const isHovered = hoveredId === node.id;
        const checkState = checkable ? resolveNodeCheckState(node, checkedSet) : "unchecked";
        const isTabStop = !node.disabled && node.id === tabStopId;

        return (
          <div
            key={node.id}
            ref={(el) => {
              itemRefs.current[node.id] = el;
            }}
            role="treeitem"
            tabIndex={isTabStop ? 0 : -1}
            aria-expanded={isBranch ? isOpen : undefined}
            aria-selected={isSelected}
            aria-disabled={node.disabled || undefined}
            aria-checked={
              checkable
                ? checkState === "checked"
                  ? true
                  : checkState === "indeterminate"
                    ? "mixed"
                    : false
                : undefined
            }
            aria-level={depth + 1}
            aria-posinset={i + 1}
            aria-setsize={list.length}
            onFocus={(e) => {
              if (e.target === e.currentTarget) setFocusedId(node.id);
            }}
            onKeyDown={(e) => handleTreeKeyDown(e, node, parentId)}
            className="tone-focus rounded-[var(--tone-radius-md)] outline-none"
          >
            <div
              onMouseEnter={() => {
                if (!node.disabled) setHoveredId(node.id);
              }}
              onClick={() => {
                if (node.disabled) return;
                setFocusedId(node.id);
                itemRefs.current[node.id]?.focus();
                if (isBranch) {
                  setExpandedFor(node.id, !isOpen);
                }
                onSelect?.(node.id);
              }}
              style={{ paddingInlineStart: `${depth * 14 + 8}px` }}
              className={toneCn(
                "tone-pressable tone-focus relative flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] py-1.5 pe-2.5 text-start text-[length:var(--tone-text-caption)]",
                isSelected
                  ? "font-medium text-[var(--tone-ink)]"
                  : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                node.disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
              )}
            >
              {isSelected && (
                <motion.span
                  layoutId={`${treeId}-sel`}
                  transition={springTx}
                  className="tone-nav-item-active pointer-events-none absolute inset-0"
                />
              )}
              {isHovered && !isSelected && (
                <motion.span
                  layoutId={`${treeId}-hover`}
                  transition={springTx}
                  className="pointer-events-none absolute inset-0 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-hover)]"
                />
              )}
              {renderRowInner(node, depth, isBranch, isOpen, isSelected, checkState)}
            </div>

            {isBranch && node.children && node.children.length > 0 && (
              <ToneCollapse open={isOpen} unmountOnExit>
                <div role="group" className="relative">
                  <span
                    aria-hidden="true"
                    style={{ insetInlineStart: `${depth * 14 + 13}px` }}
                    className="pointer-events-none absolute top-0.5 bottom-1.5 w-px bg-[var(--tone-border-subtle)]"
                  />
                  {renderNodes(node.children, depth + 1, node.id)}
                </div>
              </ToneCollapse>
            )}
          </div>
        );
      });

    const renderVirtualRows = () => (
      <div
        ref={scrollRef}
        style={{ maxHeight: typeof maxHeight === "number" ? `${maxHeight}px` : maxHeight }}
        className="tone-scrollbar overflow-y-auto"
      >
        <div
          style={{
            height: `${rowVirtualizer.getTotalSize()}px`,
            position: "relative",
            width: "100%",
          }}
        >
          {rowVirtualizer.getVirtualItems().map((vRow) => {
            const entry = visibleEntries[vRow.index]!;
            const { node, parentId, depth, posInSet, setSize } = entry;
            const isBranch = isToneTreeBranchNode(node);
            const isOpen = expandedSet.has(node.id);
            const isSelected = selectedId === node.id;
            const isTabStop = !node.disabled && node.id === tabStopId;
            const checkState = checkable ? resolveNodeCheckState(node, checkedSet) : "unchecked";

            return (
              <div
                key={node.id}
                data-index={vRow.index}
                ref={(el) => {
                  itemRefs.current[node.id] = el;
                  if (el) rowVirtualizer.measureElement(el);
                }}
                role="treeitem"
                tabIndex={isTabStop ? 0 : -1}
                aria-expanded={isBranch ? isOpen : undefined}
                aria-selected={isSelected}
                aria-disabled={node.disabled || undefined}
                aria-checked={
                  checkable
                    ? checkState === "checked"
                      ? true
                      : checkState === "indeterminate"
                        ? "mixed"
                        : false
                    : undefined
                }
                aria-level={depth + 1}
                aria-posinset={posInSet}
                aria-setsize={setSize}
                onFocus={(e) => {
                  if (e.target === e.currentTarget) setFocusedId(node.id);
                }}
                onKeyDown={(e) => handleTreeKeyDown(e, node, parentId)}
                style={{
                  position: "absolute",
                  top: 0,
                  insetInlineStart: 0,
                  width: "100%",
                  transform: `translateY(${vRow.start}px)`,
                }}
                className="tone-focus relative rounded-[var(--tone-radius-md)] outline-none"
              >
                {depth > 0 &&
                  Array.from({ length: depth }, (_, gIdx) => (
                    <span
                      key={gIdx}
                      aria-hidden="true"
                      style={{ insetInlineStart: `${gIdx * 14 + 13}px` }}
                      className="pointer-events-none absolute inset-y-0 z-10 w-px bg-[var(--tone-border-subtle)]"
                    />
                  ))}
                <div
                  onClick={() => {
                    if (node.disabled) return;
                    setFocusedId(node.id);
                    itemRefs.current[node.id]?.focus();
                    if (isBranch) setExpandedFor(node.id, !isOpen);
                    onSelect?.(node.id);
                  }}
                  style={{ paddingInlineStart: `${depth * 14 + 8}px` }}
                  className={toneCn(
                    "tone-pressable tone-focus relative flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] py-1.5 pe-2.5 text-start text-[length:var(--tone-text-caption)]",
                    isSelected
                      ? "tone-nav-item-active"
                      : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                    node.disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
                  )}
                >
                  {renderRowInner(node, depth, isBranch, isOpen, isSelected, checkState)}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );

    return (
      <LayoutGroup id={treeId}>
        <div
          ref={ref}
          data-slot="tree-view"
          role="tree"
          aria-label={
            ariaLabelProp ??
            (resolvedVariant === "files"
              ? isZh
                ? "文件树"
                : "File tree"
              : isZh
                ? "树形列表"
                : "Tree view")
          }
          aria-multiselectable={checkable || undefined}
          onMouseLeave={() => setHoveredId(null)}
          className={toneCn("space-y-0.5", className)}
          {...rest}
        >
          {shouldVirtualize ? renderVirtualRows() : renderNodes(nodes, 0, null)}
        </div>
      </LayoutGroup>
    );
  },
);

ToneTreeView.displayName = "ToneTreeView";

export const TreeView = ToneTreeView;
export type TreeNode = ToneTreeNode;
export type TreeViewProps = ToneTreeViewProps;
