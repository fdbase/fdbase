"use client";

/* @tone-ui-primitive */

import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneCn } from "@/lib/tone-cn";
import {
  formatToneNumber,
  isToneZhLocale,
  safeToneJsonStringify,
  type ToneLocale,
} from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_INSTANT_TRANSITION,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { Check, ChevronRight, Clock, XCircle } from "lucide-react";
import { m as motion } from "motion/react";
import * as React from "react";

export interface ToneAgentTreeNode {
  id: string;
  name: string;
  role?: string;
  status: "queued" | "running" | "done" | "error";
  startMs: number;
  durationMs: number;
  tokens?: number;
  input?: unknown;
  output?: unknown;
  error?: string;
  children?: ReadonlyArray<ToneAgentTreeNode>;
}

export interface ToneAgentTreeProps {
  nodes: ReadonlyArray<ToneAgentTreeNode>;
  totalDurationMs?: number;
  defaultExpandedIds?: ReadonlyArray<string>;
  selectedNodeId?: string | null;
  onSelectNode?: (node: ToneAgentTreeNode | null) => void;
  locale?: ToneLocale;
  className?: string;
}

function collectMaxEndMs(nodes: ReadonlyArray<ToneAgentTreeNode>): number {
  let maxEnd = 1;
  for (const n of nodes) {
    maxEnd = Math.max(maxEnd, n.startMs + n.durationMs);
    if (n.children) maxEnd = Math.max(maxEnd, collectMaxEndMs(n.children));
  }
  return maxEnd;
}

function collectDefaultExpanded(nodes: ReadonlyArray<ToneAgentTreeNode>): string[] {
  const ids: string[] = [];
  for (const n of nodes) {
    if (n.children && n.children.length > 0) {
      ids.push(n.id, ...collectDefaultExpanded(n.children));
    }
  }
  return ids;
}

function renderTreeStatusIcon(status: ToneAgentTreeNode["status"]) {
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

export function ToneAgentTree({
  nodes,
  totalDurationMs,
  defaultExpandedIds,
  selectedNodeId: controlledSelected,
  onSelectNode,
  locale: localeProp,
  className = "",
}: ToneAgentTreeProps) {
  const activeLocale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(activeLocale);
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const [expanded, setExpanded] = React.useState<Set<string>>(
    () => new Set(defaultExpandedIds ?? collectDefaultExpanded(nodes)),
  );
  const [internalSelected, setInternalSelected] = React.useState<string | null>(null);

  const selectedId = controlledSelected !== undefined ? controlledSelected : internalSelected;
  const totalMs = totalDurationMs ?? collectMaxEndMs(nodes);

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelect = (node: ToneAgentTreeNode) => {
    const next = selectedId === node.id ? null : node;
    if (controlledSelected === undefined) setInternalSelected(next?.id ?? null);
    onSelectNode?.(next);
  };

  const renderNode = (node: ToneAgentTreeNode, depth: number) => {
    const hasChildren = Boolean(node.children && node.children.length > 0);
    const isExpanded = expanded.has(node.id);
    const isSelected = selectedId === node.id;
    const leftPct = Math.min(96, (node.startMs / totalMs) * 100);
    const widthPct = Math.max(3, Math.min(100 - leftPct, (node.durationMs / totalMs) * 100));
    const hasPayload = node.input !== undefined || node.output !== undefined || Boolean(node.error);

    return (
      <div
        key={node.id}
        role="treeitem"
        aria-expanded={hasChildren ? isExpanded : undefined}
        aria-selected={isSelected}
        className="space-y-1"
      >
        <div
          style={{
            backgroundColor: isSelected ? "var(--tone-bg-selected)" : "transparent",
          }}
          className="group flex flex-col gap-1.5 rounded-[var(--tone-radius-lg)] px-2.5 py-2 transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] sm:flex-row sm:items-center sm:justify-between"
        >
          {/* Left Tree Node */}
          <div
            className="flex min-w-0 flex-1 items-center gap-1.5"
            style={{ paddingInlineStart: `${depth * 18}px` }}
          >
            {hasChildren ? (
              <button
                type="button"
                aria-label={
                  isExpanded
                    ? isZh
                      ? `收起 ${node.name}`
                      : `Collapse ${node.name}`
                    : isZh
                      ? `展开 ${node.name}`
                      : `Expand ${node.name}`
                }
                aria-expanded={isExpanded}
                onClick={() => toggleExpand(node.id)}
                className="tone-focus tone-touch-target flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-muted)] hover:text-[var(--tone-ink)]"
              >
                <motion.span
                  animate={{ rotate: isExpanded ? 90 : 0 }}
                  transition={resolveToneTransition(TONE_SPRING_SNAPPY, motionMode)}
                >
                  <ChevronRight size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </motion.span>
              </button>
            ) : (
              <span className="h-5 w-5 shrink-0" aria-hidden="true" />
            )}

            <button
              type="button"
              onClick={() => handleSelect(node)}
              className="tone-focus flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-start [@media(hover:none),(pointer:coarse)]:min-h-[44px]"
            >
              {renderTreeStatusIcon(node.status)}
              <span
                style={{ fontSize: "var(--tone-text-caption)" }}
                className="truncate font-medium text-[var(--tone-ink)]"
              >
                {node.name}
              </span>
              {node.role && (
                <span
                  style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
                  className="hidden shrink-0 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 text-[var(--tone-ink-muted)] sm:inline-block"
                >
                  {node.role}
                </span>
              )}
              {node.tokens !== undefined && (
                <span
                  style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
                  className="tone-tabular hidden shrink-0 text-[var(--tone-ink-muted)] md:inline"
                >
                  {formatToneNumber(node.tokens, { locale: activeLocale })} tok
                </span>
              )}
            </button>
          </div>

          {/* Right Waterfall Timing Bar */}
          <button
            type="button"
            onClick={() => handleSelect(node)}
            aria-label={`${node.name} ${node.durationMs >= 1000 ? `${(node.durationMs / 1000).toFixed(1)}s` : `${node.durationMs}ms`}`}
            className="tone-focus flex w-full shrink-0 cursor-pointer items-center gap-2.5 sm:w-52 [@media(hover:none),(pointer:coarse)]:min-h-[44px]"
          >
            <div className="relative h-2 flex-1 overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)]">
              <motion.span
                initial={reduced ? { scaleX: 1 } : { scaleX: 0 }}
                animate={{ scaleX: 1 }}
                transition={resolveToneTransition(
                  { duration: TONE_DURATIONS.roll, ease: TONE_EASE_OUT },
                  motionMode,
                  TONE_INSTANT_TRANSITION,
                )}
                style={{
                  left: `${leftPct}%`,
                  width: `${widthPct}%`,
                  transformOrigin: "left center",
                  backgroundColor:
                    node.status === "error"
                      ? "var(--tone-danger)"
                      : node.status === "running"
                        ? "var(--tone-chart-4)"
                        : depth === 0
                          ? "var(--tone-chart-1)"
                          : "var(--tone-chart-2)",
                }}
                className="absolute inset-y-0 rounded-[var(--tone-radius-pill)]"
              />
            </div>
            <span
              style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
              className="tone-tabular w-12 shrink-0 text-end text-[var(--tone-ink-muted)]"
            >
              {node.durationMs >= 1000
                ? `${(node.durationMs / 1000).toFixed(1)}s`
                : `${node.durationMs}ms`}
            </span>
          </button>
        </div>

        {/* Inline Input / Output JSON Inspector (lazily serialized only when expanded) */}
        <ToneCollapse open={isSelected && hasPayload} unmountOnExit>
          {isSelected && hasPayload && (
            <div style={{ paddingInlineStart: `${Math.min(48, depth * 18 + 24)}px` }}>
              <div className="my-1 space-y-2 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <span
                    style={{ fontSize: "var(--tone-text-sm)" }}
                    className="font-semibold text-[var(--tone-ink-muted)]"
                  >
                    {isZh ? "输入 / 输出检查器" : "Input / Output Inspector"}
                  </span>
                  <ToneCopyButton
                    value={safeToneJsonStringify({
                      input: node.input,
                      output: node.output,
                      error: node.error,
                    })}
                    label={isZh ? "复制 JSON" : "Copy JSON"}
                    copiedLabel={isZh ? "已复制" : "Copied"}
                    size="sm"
                  />
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {node.input !== undefined && (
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
                        {safeToneJsonStringify(node.input)}
                      </pre>
                    </div>
                  )}
                  {node.output !== undefined && (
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
                        {safeToneJsonStringify(node.output)}
                      </pre>
                    </div>
                  )}
                </div>
                {node.error && (
                  <div
                    style={{
                      fontFamily: "var(--tone-font-mono)",
                      fontSize: "var(--tone-text-sm)",
                      color: "var(--tone-danger-ink)",
                      backgroundColor: "var(--tone-danger-soft)",
                    }}
                    className="rounded-[var(--tone-radius-md)] px-2.5 py-1.5"
                  >
                    {node.error}
                  </div>
                )}
              </div>
            </div>
          )}
        </ToneCollapse>

        {/* Children */}
        {hasChildren && (
          <ToneCollapse open={isExpanded} unmountOnExit>
            <div role="group" className="space-y-1">
              {node.children!.map((child) => renderNode(child, depth + 1))}
            </div>
          </ToneCollapse>
        )}
      </div>
    );
  };

  return (
    <div
      data-slot="tone-agent-tree"
      role="tree"
      aria-label={isZh ? "Multi-Agent 执行树" : "Multi-Agent Execution Tree"}
      className={toneCn(
        "rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3",
        className,
      )}
    >
      <div className="mb-2 flex items-center justify-between border-b border-[var(--tone-border-subtle)] px-2.5 pb-2">
        <span
          style={{ fontSize: "var(--tone-text-caption)" }}
          className="font-semibold text-[var(--tone-ink)]"
        >
          {isZh ? "Multi-Agent 执行树" : "Multi-Agent Execution Tree"}
        </span>
        <span
          style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
          className="tone-tabular text-[var(--tone-ink-muted)]"
        >
          {isZh ? "总耗时" : "Total"} {(totalMs / 1000).toFixed(2)}s
        </span>
      </div>
      <div className="space-y-0.5">{nodes.map((n) => renderNode(n, 0))}</div>
    </div>
  );
}
