"use client";

/* @tone-ui-primitive */

import { ToneBadge } from "@/components/ui/badge";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneCn } from "@/lib/tone-cn";
import {
  isToneZhLocale,
  safeToneJsonStringify,
  type ToneLocale,
  triggerToneSound,
} from "@/lib/tone-format";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { Check, Clock, Cpu, Minus, Plus, X, XCircle } from "lucide-react";
import * as React from "react";

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

function formatToolDuration(ms?: number): string | null {
  if (ms === undefined || !Number.isFinite(ms)) return null;
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export interface ToneAgentGraphNode {
  id: string;
  name: string;
  role?: string;
  status: "queued" | "running" | "done" | "error";
  /** Optional explicit column layer; auto-computed via topological BFS when omitted */
  layer?: number;
  durationMs?: number;
  tokens?: number;
  input?: unknown;
  output?: unknown;
  error?: string;
}

export interface ToneAgentGraphEdge {
  id?: string;
  from: string;
  to: string;
  label?: string;
  critical?: boolean;
  retry?: boolean;
}

export interface ToneAgentGraphProps {
  nodes: ReadonlyArray<ToneAgentGraphNode>;
  edges: ReadonlyArray<ToneAgentGraphEdge>;
  title?: string;
  selectedNodeId?: string | null;
  onSelectNode?: (node: ToneAgentGraphNode | null) => void;
  defaultZoom?: number;
  /** Optional canvas height in px (auto-derived from DAG layout when omitted). */
  height?: number;
  /** Allow dragging agent nodes interactively across the canvas (default `true`). */
  draggable?: boolean;
  /** Show an opt-in Tone-themed SVG minimap in the corner (default `false`). */
  showMiniMap?: boolean;
  locale?: ToneLocale;
  className?: string;
}

const DAG_NODE_W = 192;
const DAG_NODE_H = 74;
const DAG_COL_GAP = 78;
const DAG_ROW_GAP = 22;
const DAG_PAD_X = 24;
const DAG_PAD_Y = 24;

export interface ToneDagNodePosition {
  node: ToneAgentGraphNode;
  layer: number;
  x: number;
  y: number;
}

export function computeToneDagLayout(
  nodes: ReadonlyArray<ToneAgentGraphNode>,
  edges: ReadonlyArray<ToneAgentGraphEdge>,
): {
  positions: Map<string, ToneDagNodePosition>;
  width: number;
  height: number;
} {
  const nodeMap = new Map<string, ToneAgentGraphNode>();
  nodes.forEach((n) => nodeMap.set(n.id, n));

  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  nodes.forEach((n) => {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
  });

  // Ignore retry back-edges during topological layering
  for (const edge of edges) {
    if (edge.retry) continue;
    if (!nodeMap.has(edge.from) || !nodeMap.has(edge.to) || edge.from === edge.to) continue;
    outgoing.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const computedLayer = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      queue.push(n.id);
      computedLayer.set(n.id, n.layer ?? 0);
    }
  }

  const visited = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited.add(cur);
    const curLayer = computedLayer.get(cur) ?? 0;
    for (const next of outgoing.get(cur) ?? []) {
      const nextNode = nodeMap.get(next);
      const candidate = nextNode?.layer !== undefined ? nextNode.layer : curLayer + 1;
      computedLayer.set(next, Math.max(computedLayer.get(next) ?? 0, candidate));
      const rem = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }

  for (const n of nodes) {
    if (!visited.has(n.id)) {
      computedLayer.set(n.id, n.layer ?? 0);
    }
    if (n.layer !== undefined) {
      computedLayer.set(n.id, n.layer);
    }
  }

  const columns = new Map<number, ToneAgentGraphNode[]>();
  let maxLayer = 0;
  for (const n of nodes) {
    const layer = Math.max(0, computedLayer.get(n.id) ?? 0);
    maxLayer = Math.max(maxLayer, layer);
    const col = columns.get(layer) ?? [];
    col.push(n);
    columns.set(layer, col);
  }

  let maxColSize = 1;
  columns.forEach((col) => {
    maxColSize = Math.max(maxColSize, col.length);
  });

  const totalContentH = maxColSize * DAG_NODE_H + Math.max(0, maxColSize - 1) * DAG_ROW_GAP;
  const positions = new Map<string, ToneDagNodePosition>();

  for (let layer = 0; layer <= maxLayer; layer += 1) {
    const col = columns.get(layer) ?? [];
    const colH = col.length * DAG_NODE_H + Math.max(0, col.length - 1) * DAG_ROW_GAP;
    const offsetY = Math.round((totalContentH - colH) / 2);
    const x = DAG_PAD_X + layer * (DAG_NODE_W + DAG_COL_GAP);
    col.forEach((node, rowIdx) => {
      const y = DAG_PAD_Y + offsetY + rowIdx * (DAG_NODE_H + DAG_ROW_GAP);
      positions.set(node.id, { node, layer, x, y });
    });
  }

  const width = Math.max(
    360,
    DAG_PAD_X * 2 + (maxLayer + 1) * DAG_NODE_W + Math.max(0, maxLayer) * DAG_COL_GAP,
  );
  const height = Math.max(150, DAG_PAD_Y * 2 + totalContentH);
  return { positions, width, height };
}

function renderAgentGraphStatusIcon(status: ToneAgentGraphNode["status"]) {
  if (status === "running") {
    return (
      <ToneSpinner size="sm" role="presentation" aria-hidden="true" className="h-3 w-3 shrink-0" />
    );
  }
  if (status === "done") {
    return (
      <Check
        size={12}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
        className="shrink-0 text-[var(--tone-ink-secondary)]"
      />
    );
  }
  if (status === "error") {
    return (
      <XCircle
        size={12}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
        className="shrink-0 text-[var(--tone-danger)]"
      />
    );
  }
  return (
    <Clock
      size={12}
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      aria-hidden="true"
      className="shrink-0 text-[var(--tone-ink-muted)]"
    />
  );
}

const AGENT_GRAPH_STATUS_BADGE_TONE: Record<
  ToneAgentGraphNode["status"],
  "neutral" | "accent" | "success" | "destructive"
> = {
  queued: "neutral",
  running: "accent",
  done: "success",
  error: "destructive",
};

/**
 * Pure React + semantic SVG Multi-Agent Execution DAG viewer with topological layering,
 * directional cubic Bezier edges, zoom controls, node dragging, optional minimap,
 * keyboard navigation, and an inline JSON I/O inspector — zero `@xyflow/react` bloat.
 */
export function ToneAgentGraph({
  nodes,
  edges,
  title,
  selectedNodeId: controlledSelected,
  onSelectNode,
  defaultZoom = 1,
  height: heightProp,
  draggable = true,
  showMiniMap = false,
  locale: localeProp,
  className = "",
}: ToneAgentGraphProps) {
  const activeLocale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(activeLocale);
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const markerUid = React.useId().replace(/[^a-zA-Z0-9_-]/g, "");

  const [internalSelectedId, setInternalSelectedId] = React.useState<string | null>(null);
  const clampedInitialZoom = Math.max(0.6, Math.min(1.4, defaultZoom));
  const [zoom, setZoom] = React.useState<number>(clampedInitialZoom);
  const [offsets, setOffsets] = React.useState<Record<string, { dx: number; dy: number }>>({});
  const dragRef = React.useRef<{
    nodeId: string;
    startClientX: number;
    startClientY: number;
    origDx: number;
    origDy: number;
    moved: boolean;
  } | null>(null);
  const nodeButtonRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());

  const selectedId = controlledSelected !== undefined ? controlledSelected : internalSelectedId;
  const selectedNode = React.useMemo(
    () => (selectedId ? (nodes.find((n) => n.id === selectedId) ?? null) : null),
    [nodes, selectedId],
  );

  const layout = React.useMemo(() => computeToneDagLayout(nodes, edges), [nodes, edges]);

  const orderedNodeIds = React.useMemo(() => {
    return [...nodes]
      .sort((a, b) => {
        const pa = layout.positions.get(a.id);
        const pb = layout.positions.get(b.id);
        if (!pa || !pb) return 0;
        if (pa.layer !== pb.layer) return pa.layer - pb.layer;
        return pa.y - pb.y;
      })
      .map((n) => n.id);
  }, [nodes, layout]);

  const getCoords = React.useCallback(
    (nodeId: string) => {
      const base = layout.positions.get(nodeId);
      if (!base) return null;
      const off = offsets[nodeId];
      return {
        x: base.x + (off?.dx ?? 0),
        y: base.y + (off?.dy ?? 0),
        node: base.node,
        layer: base.layer,
      };
    },
    [layout, offsets],
  );

  const handleSelect = React.useCallback(
    (node: ToneAgentGraphNode) => {
      const next = selectedId === node.id ? null : node;
      if (controlledSelected === undefined) setInternalSelectedId(next?.id ?? null);
      triggerToneHaptic("selection");
      triggerToneSound("tick");
      onSelectNode?.(next);
    },
    [selectedId, controlledSelected, onSelectNode],
  );

  const adjustZoom = (delta: number) => {
    setZoom((prev) => Math.max(0.6, Math.min(1.4, Math.round((prev + delta) * 100) / 100)));
  };

  const resetZoom = () => {
    setZoom(1);
    setOffsets({});
  };

  const handleNodeKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, nodeId: string) => {
    const idx = orderedNodeIds.indexOf(nodeId);
    if (idx === -1) return;
    let nextIdx = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIdx = (idx + 1) % orderedNodeIds.length;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIdx = (idx - 1 + orderedNodeIds.length) % orderedNodeIds.length;
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = orderedNodeIds.length - 1;
    } else if (e.key === "Escape" && selectedNode) {
      e.preventDefault();
      handleSelect(selectedNode);
      return;
    }
    if (nextIdx >= 0) {
      e.preventDefault();
      const targetId = orderedNodeIds[nextIdx];
      if (targetId) nodeButtonRefs.current.get(targetId)?.focus();
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>, nodeId: string) => {
    if (!draggable || e.button !== 0) return;
    const cur = offsets[nodeId] ?? { dx: 0, dy: 0 };
    dragRef.current = {
      nodeId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origDx: cur.dx,
      origDy: cur.dy,
      moved: false,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = (e.clientX - drag.startClientX) / zoom;
    const dy = (e.clientY - drag.startClientY) / zoom;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      drag.moved = true;
    }
    if (!drag.moved) return;
    setOffsets((prev) => ({
      ...prev,
      [drag.nodeId]: {
        dx: Math.round(drag.origDx + dx),
        dy: Math.round(drag.origDy + dy),
      },
    }));
  };

  const handlePointerUp = () => {
    dragRef.current = null;
  };

  const canvasHeight = heightProp ?? Math.max(220, Math.min(440, layout.height + 24));

  return (
    <div
      data-slot="tone-agent-graph"
      data-tone-agent-graph="true"
      className={toneCn("tone-card overflow-hidden", className)}
    >
      {/* Top Toolbar with Zoom Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <Cpu
            size={14}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            className="shrink-0 text-[var(--tone-ink-muted)]"
          />
          <span
            style={{ fontSize: "var(--tone-text-caption)" }}
            className="font-semibold text-[var(--tone-ink)]"
          >
            {title ?? (isZh ? "Multi-Agent DAG 执行拓扑" : "Multi-Agent Execution DAG")}
          </span>
          <span
            style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
            className="tone-tabular inline-flex items-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-muted)] px-1.5 py-0.5 text-[var(--tone-ink-muted)]"
          >
            {nodes.length} {isZh ? "节点" : "nodes"}
          </span>
        </div>

        <div
          role="group"
          aria-label={isZh ? "拓扑缩放控制" : "Graph zoom controls"}
          className="inline-flex items-center gap-0.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-0.5"
        >
          <button
            type="button"
            onClick={() => adjustZoom(-0.15)}
            disabled={zoom <= 0.6}
            aria-label={isZh ? "缩小" : "Zoom out"}
            className="tone-focus inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:opacity-35 [@media(hover:none),(pointer:coarse)]:h-11 [@media(hover:none),(pointer:coarse)]:w-11"
          >
            <Minus size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </button>
          <button
            type="button"
            onClick={resetZoom}
            aria-label={isZh ? "重置缩放" : "Reset zoom"}
            style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
            className="tone-focus tone-tabular h-6 min-w-[44px] cursor-pointer rounded-[var(--tone-radius-sm)] px-1.5 font-medium text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] [@media(hover:none),(pointer:coarse)]:h-11"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            onClick={() => adjustZoom(0.15)}
            disabled={zoom >= 1.4}
            aria-label={isZh ? "放大" : "Zoom in"}
            className="tone-focus inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:opacity-35 [@media(hover:none),(pointer:coarse)]:h-11 [@media(hover:none),(pointer:coarse)]:w-11"
          >
            <Plus size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </button>
        </div>
      </div>

      {/* Semantic SVG + Interactive DAG Canvas */}
      <div
        role="region"
        aria-label={title ?? (isZh ? "Multi-Agent DAG 画布" : "Multi-Agent DAG Canvas")}
        style={{
          height: canvasHeight,
          backgroundImage: "radial-gradient(circle, var(--tone-border) 1px, transparent 1px)",
          backgroundSize: "18px 18px",
        }}
        className="tone-scrollbar relative w-full overflow-auto bg-[var(--tone-bg-recessed)]"
      >
        <div
          style={{
            width: Math.round(layout.width * zoom),
            height: Math.round(layout.height * zoom),
            minWidth: "100%",
            minHeight: "100%",
          }}
          className="relative"
        >
          <div
            style={{
              width: layout.width,
              height: layout.height,
              transform: `scale(${zoom})`,
              transformOrigin: "top left",
            }}
            className="relative transition-transform duration-[var(--tone-dur-control)] ease-[var(--tone-ease-out)]"
          >
            {/* Directed Edge Layer */}
            <svg
              width={layout.width}
              height={layout.height}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 overflow-visible"
            >
              <defs>
                <marker
                  id={`${markerUid}-default`}
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--tone-border-strong)" />
                </marker>
                <marker
                  id={`${markerUid}-accent`}
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--tone-accent)" />
                </marker>
                <marker
                  id={`${markerUid}-warning`}
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--tone-warning)" />
                </marker>
              </defs>

              {edges.map((edge, idx) => {
                const src = getCoords(edge.from);
                const dst = getCoords(edge.to);
                if (!src || !dst) return null;

                const isRetry = Boolean(edge.retry);
                const isActive =
                  Boolean(edge.critical) ||
                  (src.node.status === "done" && dst.node.status === "running");
                const strokeColor = isRetry
                  ? "var(--tone-warning)"
                  : isActive
                    ? "var(--tone-accent)"
                    : "var(--tone-border-strong)";
                const markerId = isRetry
                  ? `${markerUid}-warning`
                  : isActive
                    ? `${markerUid}-accent`
                    : `${markerUid}-default`;

                const x1 = src.x + DAG_NODE_W;
                const y1 = src.y + DAG_NODE_H / 2;
                const x2 = dst.x;
                const y2 = dst.y + DAG_NODE_H / 2;

                let pathD: string;
                let labelX: number;
                let labelY: number;

                if (isRetry || x2 <= x1) {
                  const archY = Math.min(src.y, dst.y) - 28;
                  const sx = src.x + DAG_NODE_W / 2;
                  const sy = src.y;
                  const ex = dst.x + DAG_NODE_W / 2;
                  const ey = dst.y;
                  pathD = `M ${sx} ${sy} C ${sx} ${archY}, ${ex} ${archY}, ${ex} ${ey}`;
                  labelX = (sx + ex) / 2;
                  labelY = archY + 6;
                } else {
                  const dx = Math.max(32, (x2 - x1) * 0.5);
                  pathD = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
                  labelX = (x1 + x2) / 2;
                  labelY = (y1 + y2) / 2 - 10;
                }

                return (
                  <g key={edge.id ?? `${edge.from}-${edge.to}-${idx}`}>
                    <path
                      d={pathD}
                      fill="none"
                      stroke={strokeColor}
                      strokeWidth={isActive ? 2 : 1.5}
                      strokeDasharray={isRetry ? "5 4" : isActive && !reduced ? "6 4" : undefined}
                      markerEnd={`url(#${markerId})`}
                    />
                    {edge.label && (
                      <g transform={`translate(${labelX}, ${labelY})`}>
                        <rect
                          x={-Math.max(24, edge.label.length * 4 + 10)}
                          y={-10}
                          width={Math.max(48, edge.label.length * 8 + 20)}
                          height={20}
                          rx={9}
                          fill="var(--tone-bg-surface)"
                          stroke="var(--tone-border)"
                          strokeWidth={1}
                        />
                        <text
                          textAnchor="middle"
                          dominantBaseline="central"
                          fill="var(--tone-ink-muted)"
                          style={{
                            fontFamily: "var(--tone-font-mono)",
                            fontSize: "12px",
                          }}
                        >
                          {edge.label}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </svg>

            {/* Interactive Node Cards */}
            {nodes.map((node) => {
              const coords = getCoords(node.id);
              if (!coords) return null;
              const isSelected = selectedId === node.id;
              const dur = formatToolDuration(node.durationMs);

              return (
                <div
                  key={node.id}
                  onPointerDown={(e) => handlePointerDown(e, node.id)}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  style={{
                    position: "absolute",
                    left: coords.x,
                    top: coords.y,
                    width: DAG_NODE_W,
                    height: DAG_NODE_H,
                  }}
                >
                  {/* Left target port dot */}
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 -left-[4px] h-[7px] w-[7px] -translate-y-1/2 rounded-full border-[1.5px] border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)]"
                  />
                  <button
                    ref={(el) => {
                      if (el) nodeButtonRefs.current.set(node.id, el);
                      else nodeButtonRefs.current.delete(node.id);
                    }}
                    type="button"
                    data-node-id={node.id}
                    data-node-status={node.status}
                    aria-pressed={isSelected}
                    aria-label={`${node.name}${node.role ? ` (${node.role})` : ""} — ${node.status}`}
                    onKeyDown={(e) => handleNodeKeyDown(e, node.id)}
                    onClick={() => {
                      if (dragRef.current?.moved) return;
                      handleSelect(node);
                    }}
                    style={{
                      width: DAG_NODE_W,
                      height: DAG_NODE_H,
                      borderColor: isSelected
                        ? "var(--tone-accent)"
                        : node.status === "error"
                          ? "var(--tone-danger-border)"
                          : "var(--tone-border)",
                    }}
                    className={toneCn(
                      "tone-focus flex cursor-pointer flex-col justify-between rounded-[var(--tone-radius-lg)] border bg-[var(--tone-bg-surface)] px-3 py-2 text-start transition-colors duration-[var(--tone-dur-micro)] hover:border-[var(--tone-border-hover)]",
                      isSelected
                        ? "shadow-[var(--tone-shadow-sm)]"
                        : "shadow-[var(--tone-shadow-xs)]",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {renderAgentGraphStatusIcon(node.status)}
                        <span
                          style={{ fontSize: "var(--tone-text-caption)" }}
                          className="truncate font-semibold text-[var(--tone-ink)]"
                        >
                          {node.name}
                        </span>
                      </div>
                      {node.role && (
                        <span
                          style={{
                            fontFamily: "var(--tone-font-mono)",
                            fontSize: "var(--tone-text-sm)",
                          }}
                          className="inline-block max-w-[68px] shrink-0 truncate rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 text-[var(--tone-ink-muted)]"
                        >
                          {node.role}
                        </span>
                      )}
                    </div>

                    <div
                      style={{
                        fontFamily: "var(--tone-font-mono)",
                        fontSize: "var(--tone-text-sm)",
                      }}
                      className="tone-tabular flex items-center justify-between gap-2 text-[var(--tone-ink-muted)]"
                    >
                      <span>{dur ?? node.status}</span>
                      {node.tokens !== undefined && (
                        <span>{formatCompactTokens(node.tokens)} tok</span>
                      )}
                    </div>
                  </button>
                  {/* Right source port dot */}
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 -right-[4px] h-[7px] w-[7px] -translate-y-1/2 rounded-full border-[1.5px] border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)]"
                  />
                </div>
              );
            })}
          </div>
        </div>

        {/* Optional Lightweight SVG Minimap */}
        {showMiniMap && nodes.length > 0 && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute right-2.5 bottom-2.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-1.5 shadow-[var(--tone-shadow-xs)]"
          >
            <svg
              width={112}
              height={64}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              className="block"
            >
              {nodes.map((node) => {
                const coords = getCoords(node.id);
                if (!coords) return null;
                return (
                  <rect
                    key={node.id}
                    x={coords.x}
                    y={coords.y}
                    width={DAG_NODE_W}
                    height={DAG_NODE_H}
                    rx={10}
                    fill={
                      selectedId === node.id
                        ? "var(--tone-accent)"
                        : node.status === "error"
                          ? "var(--tone-danger)"
                          : "var(--tone-border-strong)"
                    }
                  />
                );
              })}
            </svg>
          </div>
        )}
      </div>

      {/* Selected Node Inspector Drawer */}
      <ToneCollapse open={Boolean(selectedNode)} unmountOnExit>
        {selectedNode && (
          <div className="border-t border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
            <div className="space-y-2.5 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    style={{ fontSize: "var(--tone-text-caption)" }}
                    className="truncate font-semibold text-[var(--tone-ink)]"
                  >
                    {selectedNode.name}
                  </span>
                  {selectedNode.role && <ToneBadge tone="neutral">{selectedNode.role}</ToneBadge>}
                  <ToneBadge tone={AGENT_GRAPH_STATUS_BADGE_TONE[selectedNode.status]}>
                    {selectedNode.status}
                  </ToneBadge>
                </div>

                <div className="flex items-center gap-1.5">
                  <ToneCopyButton
                    value={safeToneJsonStringify({
                      id: selectedNode.id,
                      name: selectedNode.name,
                      status: selectedNode.status,
                      input: selectedNode.input,
                      output: selectedNode.output,
                      error: selectedNode.error,
                    })}
                    label={isZh ? "复制 JSON" : "Copy JSON"}
                    copiedLabel={isZh ? "已复制" : "Copied"}
                    size="sm"
                  />
                  <button
                    type="button"
                    aria-label={isZh ? "关闭检查器" : "Close inspector"}
                    onClick={() => handleSelect(selectedNode)}
                    className="tone-focus tone-touch-target inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                  >
                    <X size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </button>
                </div>
              </div>

              {(selectedNode.input !== undefined || selectedNode.output !== undefined) && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {selectedNode.input !== undefined && (
                    <div className="space-y-1">
                      <div
                        style={{ fontSize: "var(--tone-text-sm)" }}
                        className="font-medium text-[var(--tone-ink-muted)]"
                      >
                        {isZh ? "输入" : "Input"}
                      </div>
                      <pre
                        style={{
                          fontFamily: "var(--tone-font-mono)",
                          fontSize: "var(--tone-text-sm)",
                        }}
                        className="tone-scrollbar max-h-36 overflow-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] p-2 text-[var(--tone-ink-secondary)]"
                      >
                        {safeToneJsonStringify(selectedNode.input)}
                      </pre>
                    </div>
                  )}
                  {selectedNode.output !== undefined && (
                    <div className="space-y-1">
                      <div
                        style={{ fontSize: "var(--tone-text-sm)" }}
                        className="font-medium text-[var(--tone-ink-muted)]"
                      >
                        {isZh ? "输出" : "Output"}
                      </div>
                      <pre
                        style={{
                          fontFamily: "var(--tone-font-mono)",
                          fontSize: "var(--tone-text-sm)",
                        }}
                        className="tone-scrollbar max-h-36 overflow-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] p-2 text-[var(--tone-ink-secondary)]"
                      >
                        {safeToneJsonStringify(selectedNode.output)}
                      </pre>
                    </div>
                  )}
                </div>
              )}

              {selectedNode.error && (
                <div
                  style={{
                    fontFamily: "var(--tone-font-mono)",
                    fontSize: "var(--tone-text-sm)",
                    color: "var(--tone-danger-ink)",
                    backgroundColor: "var(--tone-danger-soft)",
                  }}
                  className="rounded-[var(--tone-radius-md)] border border-[var(--tone-danger-border)] px-2.5 py-1.5"
                >
                  {selectedNode.error}
                </div>
              )}
            </div>
          </div>
        )}
      </ToneCollapse>
    </div>
  );
}
