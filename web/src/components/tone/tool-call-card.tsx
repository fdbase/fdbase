"use client";
/* @tone-ui-primitive */

import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneAlert } from "@/components/ui/alert";
import { ToneApprovalCard } from "@/components/ui/approval-card";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneCn } from "@/lib/tone-cn";
import {
  isToneZhLocale,
  sanitizeToneSafeHref,
  type ToneLocale,
  triggerToneSound,
} from "@/lib/tone-format";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { HubToolRendererHost, type HubToolRendererPayload } from "@/shell/HubSlotHosts";
import type { ShellSlotEntry } from "@/shell/plugin-registry";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  Globe,
  RotateCcw,
  Search,
  Square,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import { m as motion } from "motion/react";
import * as React from "react";

function safeAiJsonStringify(value: unknown, maxChars = 64_000): string {
  const seen = new WeakSet();
  try {
    const result = JSON.stringify(
      value,
      (_key, val) => {
        if (typeof val === "bigint") return `${val.toString()}n`;
        if (typeof val === "object" && val !== null) {
          if (seen.has(val)) return "[Circular]";
          seen.add(val);
        }
        return val;
      },
      2,
    );
    if (result === undefined) return "undefined";
    return result.length > maxChars
      ? `${result.slice(0, maxChars)}\n… [truncated ${result.length - maxChars} chars]`
      : result;
  } catch {
    try {
      const fallback = String(value);
      return fallback.length > maxChars
        ? `${fallback.slice(0, maxChars)}\n… [truncated]`
        : fallback;
    } catch {
      return "[Unserializable payload]";
    }
  }
}

export type ToneToolCallKind = "terminal" | "sql" | "search" | "screenshot" | "generic";

export type ToneToolCallStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "success"
  | "error"
  | "cancelled";

export interface ToneToolSearchResult {
  title: string;
  url?: string;
  domain?: string;
  snippet?: string;
}

export interface ToneToolSqlResult {
  columns: ReadonlyArray<string>;
  rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null>>;
  rowCount?: number;
}

export interface ToneToolCallCardProps {
  kind?: ToneToolCallKind;
  toolName: string;
  title?: string;
  status: ToneToolCallStatus;
  durationMs?: number;
  command?: string;
  logs?: string | ReadonlyArray<string>;
  exitCode?: number;
  query?: string;
  sqlResult?: ToneToolSqlResult;
  searchQuery?: string;
  searchResults?: ReadonlyArray<ToneToolSearchResult>;
  url?: string;
  imageSrc?: string;
  imageAlt?: string;
  viewportLabel?: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  /** Optional approval prompt message rendered when `status === "awaiting_approval"` */
  approvalReason?: string;
  /** Approve execution when `status === "awaiting_approval"` */
  onApprove?: () => void;
  /** Reject execution when `status === "awaiting_approval"` */
  onReject?: () => void;
  /** Cancel/abort an active tool execution when `status === "running"` or `"queued"` */
  onCancel?: () => void;
  /** Retry a failed or cancelled tool execution */
  onRetry?: () => void;
  defaultExpanded?: boolean;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  locale?: ToneLocale;
  spaceSlug?: string;
  /** Optional explicit `hub.toolRenderer` slots override for isolated testing. */
  toolRendererSlots?: ReadonlyArray<ShellSlotEntry<HubToolRendererPayload>>;
  className?: string;
}

function formatToolDuration(ms?: number): string | null {
  if (ms === undefined || !Number.isFinite(ms)) return null;
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

const SUMMARY_INPUT_KEYS = [
  "path",
  "rel_path",
  "file",
  "uri",
  "url",
  "query",
  "q",
  "sql",
  "command",
  "table",
  "title",
  "name",
  "slug",
] as const;

function resolveToolTraceSummary(params: {
  title?: string;
  command?: string;
  query?: string;
  searchQuery?: string;
  url?: string;
  input?: unknown;
}): string | null {
  const direct = params.title ?? params.command ?? params.query ?? params.searchQuery ?? params.url;
  if (direct && direct.trim()) {
    const clean = direct.trim().replace(/\s+/g, " ");
    return clean.length > 72 ? `${clean.slice(0, 72)}…` : clean;
  }
  if (params.input && typeof params.input === "object" && !Array.isArray(params.input)) {
    const rec = params.input as Record<string, unknown>;
    for (const key of SUMMARY_INPUT_KEYS) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) {
        const clean = val.trim().replace(/\s+/g, " ");
        return clean.length > 72 ? `${clean.slice(0, 72)}…` : clean;
      }
    }
  }
  return null;
}

export function ToneToolCallCard({
  kind = "generic",
  toolName,
  title,
  status,
  durationMs,
  command,
  logs,
  exitCode,
  query,
  sqlResult,
  searchQuery,
  searchResults,
  url,
  imageSrc,
  imageAlt,
  viewportLabel,
  input,
  output,
  error,
  approvalReason,
  onApprove,
  onReject,
  onCancel,
  onRetry,
  defaultExpanded = true,
  expanded: controlledExpanded,
  onExpandedChange,
  locale: localeProp,
  spaceSlug,
  toolRendererSlots,
  className = "",
}: ToneToolCallCardProps) {
  const activeLocale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(activeLocale);
  const motionMode = useToneMotionMode();

  const [internalExpanded, setInternalExpanded] = React.useState(defaultExpanded);
  const [ioOpen, setIoOpen] = React.useState(false);

  const isExpanded = controlledExpanded ?? internalExpanded;
  const setExpanded = (next: boolean) => {
    if (controlledExpanded === undefined) setInternalExpanded(next);
    onExpandedChange?.(next);
  };

  const normalizedLogs = React.useMemo<string>(() => {
    if (!logs) return "";
    return typeof logs === "string" ? logs : logs.join("\n");
  }, [logs]);

  const hasStructuredIO = input !== undefined || output !== undefined;
  const formattedDuration = formatToolDuration(durationMs);
  const safeScreenshotUrl = sanitizeToneSafeHref(url);
  const traceSummary = React.useMemo(
    () =>
      resolveToolTraceSummary({
        title,
        command,
        query,
        searchQuery,
        url,
        input,
      }),
    [title, command, query, searchQuery, url, input],
  );
  const isRunningWithoutOutput =
    status === "running" &&
    !normalizedLogs &&
    !sqlResult &&
    (!searchResults || searchResults.length === 0) &&
    !imageSrc &&
    output === undefined &&
    !error;

  const serializedIO = React.useMemo(() => {
    if (!ioOpen || !hasStructuredIO) return null;
    return {
      combined: safeAiJsonStringify({ input, output }),
      inputStr: input !== undefined ? safeAiJsonStringify(input) : null,
      outputStr: output !== undefined ? safeAiJsonStringify(output) : null,
    };
  }, [ioOpen, hasStructuredIO, input, output]);

  const kindIcon =
    kind === "terminal" ? (
      <Terminal size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
    ) : kind === "sql" ? (
      <Database size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
    ) : kind === "search" ? (
      <Search size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
    ) : kind === "screenshot" ? (
      <Globe size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
    ) : (
      <Wrench size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
    );

  const renderToolCallStatusIcon = (s: ToneToolCallStatus) => {
    if (s === "running") {
      return (
        <ToneSpinner
          size="sm"
          role="presentation"
          aria-hidden="true"
          className="h-3 w-3 shrink-0"
        />
      );
    }
    if (s === "success") {
      return (
        <Check
          size={13}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          aria-hidden="true"
          className="shrink-0 text-[var(--tone-ink-secondary)]"
        />
      );
    }
    if (s === "awaiting_approval") {
      return (
        <AlertTriangle
          size={13}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          aria-hidden="true"
          className="shrink-0 text-[var(--tone-warning)]"
        />
      );
    }
    if (s === "error") {
      return (
        <XCircle
          size={13}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          aria-hidden="true"
          className="shrink-0 text-[var(--tone-danger)]"
        />
      );
    }
    return (
      <Clock
        size={13}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
        className="shrink-0 text-[var(--tone-ink-faint)]"
      />
    );
  };

  const statusLabel: Record<ToneToolCallStatus, string> = {
    queued: isZh ? "排队中" : "Queued",
    running: isZh ? "运行中" : "Running",
    awaiting_approval: isZh ? "待审批" : "Needs approval",
    success: isZh ? "完成" : "Done",
    error: isZh ? "失败" : "Error",
    cancelled: isZh ? "已中止" : "Cancelled",
  };

  return (
    <div
      data-slot="tone-tool-call-card"
      data-tone-tool-call={kind}
      data-status={status}
      className={toneCn(
        "overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
        className,
      )}
    >
      {/* Header Row */}
      <button
        type="button"
        data-slot="tool-call-trigger"
        aria-expanded={isExpanded}
        onClick={() => {
          triggerToneHaptic("selection");
          triggerToneSound("tick");
          setExpanded(!isExpanded);
        }}
        className="tone-focus tone-touch-target flex w-full cursor-pointer items-center justify-between gap-3 bg-[var(--tone-bg-subtle)] px-3.5 py-2.5 text-left transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
      >
        <div className="flex min-w-0 items-center gap-2">
          {renderToolCallStatusIcon(status)}
          <span className="shrink-0 text-[var(--tone-ink-muted)]">{kindIcon}</span>
          <span
            style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-caption)" }}
            className="truncate font-semibold text-[var(--tone-ink)]"
          >
            {toolName}
          </span>
          {status === "running" ? (
            <ToneThinkingShimmer
              text={traceSummary ? `${statusLabel.running} · ${traceSummary}` : statusLabel.running}
              className="hidden truncate text-[length:var(--tone-text-xs)] sm:inline"
            />
          ) : (
            traceSummary && (
              <span
                style={{ fontSize: "var(--tone-text-sm)" }}
                className="hidden truncate text-[var(--tone-ink-muted)] sm:inline"
              >
                {traceSummary}
              </span>
            )
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {status === "running" ? (
            <ToneThinkingShimmer
              text={statusLabel.running}
              className="text-[length:var(--tone-text-xs)] sm:hidden"
            />
          ) : (
            <ToneBadge
              tone={
                status === "success"
                  ? "success"
                  : status === "error"
                    ? "destructive"
                    : status === "awaiting_approval"
                      ? "warning"
                      : "neutral"
              }
            >
              {statusLabel[status]}
            </ToneBadge>
          )}
          {formattedDuration && (
            <span className="font-sans tone-tabular inline-flex items-center gap-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              <Clock
                size={11}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
                className="shrink-0 text-[var(--tone-ink-faint)]"
              />
              {formattedDuration}
            </span>
          )}
          <motion.span
            animate={{ rotate: isExpanded ? 180 : 0 }}
            transition={resolveToneTransition(TONE_SPRING_SNAPPY, motionMode)}
            className="text-[var(--tone-ink-faint)]"
          >
            <ChevronDown size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </motion.span>
        </div>
      </button>

      <ToneCollapse open={isExpanded} unmountOnExit>
        <div className="border-t border-[var(--tone-border-subtle)]">
          <div className="space-y-3 p-3.5">
            {isRunningWithoutOutput && (
              <div className="flex items-center gap-2 py-0.5">
                <ToneSpinner
                  size="xs"
                  role="presentation"
                  aria-hidden="true"
                  className="shrink-0"
                />
                <ToneThinkingShimmer
                  text={isZh ? `正在执行 ${toolName}…` : `Executing ${toolName}…`}
                  className="text-[length:var(--tone-text-xs)]"
                />
              </div>
            )}

            {/* 1. Terminal View */}
            {kind === "terminal" && (
              <div className="overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-recessed)]">
                <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                  <code
                    style={{
                      fontFamily: "var(--tone-font-mono)",
                      fontSize: "var(--tone-text-sm)",
                    }}
                    className="truncate text-[var(--tone-ink)]"
                  >
                    <span className="mr-1.5 text-[var(--tone-ink-faint)] select-none">$</span>
                    {command ?? toolName}
                  </code>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {exitCode !== undefined && (
                      <ToneBadge
                        tone={exitCode === 0 ? "success" : "destructive"}
                        className="tone-tabular font-mono"
                      >
                        exit {exitCode}
                      </ToneBadge>
                    )}
                    {(normalizedLogs || command) && (
                      <ToneCopyButton
                        value={normalizedLogs || command || ""}
                        label={isZh ? "复制" : "Copy"}
                        copiedLabel={isZh ? "已复制" : "Copied"}
                        variant="ghost"
                        size="sm"
                      />
                    )}
                  </div>
                </div>
                {normalizedLogs && (
                  <pre
                    style={{
                      fontFamily: "var(--tone-font-mono)",
                      fontSize: "var(--tone-text-sm)",
                    }}
                    className="tone-scrollbar max-h-52 overflow-auto px-3 py-2.5 leading-5 whitespace-pre text-[var(--tone-ink-secondary)]"
                  >
                    {normalizedLogs}
                  </pre>
                )}
              </div>
            )}

            {/* 2. SQL View */}
            {kind === "sql" && (
              <div className="space-y-2.5">
                {query && (
                  <div className="overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-recessed)]">
                    <div className="flex items-center justify-between border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1">
                      <span
                        style={{
                          fontFamily: "var(--tone-font-mono)",
                          fontSize: "var(--tone-text-sm)",
                        }}
                        className="font-semibold text-[var(--tone-ink-faint)]"
                      >
                        SQL
                      </span>
                      <ToneCopyButton
                        value={query}
                        label={isZh ? "复制" : "Copy"}
                        copiedLabel={isZh ? "已复制" : "Copied"}
                        variant="ghost"
                        size="sm"
                      />
                    </div>
                    <pre
                      style={{
                        fontFamily: "var(--tone-font-mono)",
                        fontSize: "var(--tone-text-sm)",
                      }}
                      className="tone-scrollbar max-h-36 overflow-auto px-3 py-2 text-[var(--tone-ink)]"
                    >
                      {query}
                    </pre>
                  </div>
                )}

                {sqlResult && sqlResult.columns.length > 0 && (
                  <div className="overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)]">
                    <div className="tone-scrollbar max-h-52 overflow-auto">
                      <table className="w-full border-collapse text-left">
                        <thead>
                          <tr className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
                            {sqlResult.columns.map((col, idx) => (
                              <th
                                key={idx}
                                style={{
                                  fontFamily: "var(--tone-font-mono)",
                                  fontSize: "var(--tone-text-sm)",
                                }}
                                className="px-3 py-1.5 font-semibold whitespace-nowrap text-[var(--tone-ink-secondary)]"
                              >
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--tone-border-subtle)]">
                          {sqlResult.rows.map((row, rIdx) => (
                            <tr key={rIdx} className="hover:bg-[var(--tone-bg-hover)]">
                              {row.map((cell, cIdx) => (
                                <td
                                  key={cIdx}
                                  style={{
                                    fontFamily: "var(--tone-font-mono)",
                                    fontSize: "var(--tone-text-sm)",
                                  }}
                                  className="tone-tabular px-3 py-1.5 whitespace-nowrap text-[var(--tone-ink)]"
                                >
                                  {cell === null ? (
                                    <span className="text-[var(--tone-ink-faint)]">NULL</span>
                                  ) : (
                                    String(cell)
                                  )}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div
                      style={{ fontSize: "var(--tone-text-sm)" }}
                      className="tone-tabular flex items-center justify-between border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1 text-[var(--tone-ink-faint)]"
                    >
                      <span>
                        {isZh
                          ? `返回 ${sqlResult.rowCount ?? sqlResult.rows.length} 行`
                          : `${sqlResult.rowCount ?? sqlResult.rows.length} rows`}
                      </span>
                      <span>{sqlResult.columns.length} cols</span>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 3. Web Search View */}
            {kind === "search" && (
              <div className="space-y-2">
                {searchQuery && (
                  <div className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5">
                    <span
                      style={{ fontSize: "var(--tone-text-caption)" }}
                      className="truncate font-medium text-[var(--tone-ink)]"
                    >
                      “{searchQuery}”
                    </span>
                    {searchResults && (
                      <span
                        style={{
                          fontFamily: "var(--tone-font-sans)",
                          fontSize: "var(--tone-text-sm)",
                        }}
                        className="tone-tabular shrink-0 text-[var(--tone-ink-muted)]"
                      >
                        {isZh ? `${searchResults.length} 条结果` : `${searchResults.length} hits`}
                      </span>
                    )}
                  </div>
                )}
                {searchResults && searchResults.length > 0 && (
                  <div className="divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)]">
                    {searchResults.map((res, idx) => {
                      const safeResUrl = sanitizeToneSafeHref(res.url);
                      return (
                        <div
                          key={idx}
                          className="space-y-0.5 px-3 py-2 transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            {safeResUrl ? (
                              <a
                                href={safeResUrl}
                                target="_blank"
                                rel="noreferrer noopener"
                                style={{ fontSize: "var(--tone-text-caption)" }}
                                className="tone-focus truncate font-semibold text-[var(--tone-accent-ink)] hover:underline"
                              >
                                {res.title}
                              </a>
                            ) : (
                              <span
                                style={{ fontSize: "var(--tone-text-caption)" }}
                                className="truncate font-semibold text-[var(--tone-ink)]"
                              >
                                {res.title}
                              </span>
                            )}
                            {safeResUrl && (
                              <ArrowUpRight
                                size={12}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                className="shrink-0 text-[var(--tone-ink-faint)]"
                              />
                            )}
                          </div>
                          {res.domain && (
                            <div
                              style={{
                                fontFamily: "var(--tone-font-mono)",
                                fontSize: "var(--tone-text-sm)",
                              }}
                              className="truncate text-[var(--tone-ink-faint)]"
                            >
                              {res.domain}
                            </div>
                          )}
                          {res.snippet && (
                            <p
                              style={{ fontSize: "var(--tone-text-caption)" }}
                              className="line-clamp-2 text-[var(--tone-ink-muted)]"
                            >
                              {res.snippet}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* 4. Browser Screenshot View */}
            {kind === "screenshot" && (
              <div className="overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-recessed)]">
                <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="flex items-center gap-1" aria-hidden="true">
                      <span className="h-2 w-2 rounded-full bg-[var(--tone-border-strong)]" />
                      <span className="h-2 w-2 rounded-full bg-[var(--tone-border-strong)]" />
                      <span className="h-2 w-2 rounded-full bg-[var(--tone-border-strong)]" />
                    </span>
                    <code
                      style={{
                        fontFamily: "var(--tone-font-mono)",
                        fontSize: "var(--tone-text-sm)",
                      }}
                      className="truncate text-[var(--tone-ink-secondary)]"
                    >
                      {url ?? "about:blank"}
                    </code>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {viewportLabel && (
                      <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                        {viewportLabel}
                      </span>
                    )}
                    {safeScreenshotUrl && (
                      <a
                        href={safeScreenshotUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                        aria-label={isZh ? "新窗口打开" : "Open URL"}
                        className="tone-focus tone-touch-target inline-flex items-center justify-center rounded-[var(--tone-radius-sm)] p-1.5 text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                      >
                        <ArrowUpRight
                          size={12}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </a>
                    )}
                  </div>
                </div>
                {imageSrc ? (
                  <img
                    src={imageSrc}
                    alt={imageAlt ?? title ?? toolName}
                    className="max-h-72 w-full object-cover object-top"
                  />
                ) : (
                  <div
                    style={{ fontSize: "var(--tone-text-sm)" }}
                    className="flex h-32 items-center justify-center text-[var(--tone-ink-faint)]"
                  >
                    {isZh ? "等待浏览器截图帧…" : "Waiting for browser frame…"}
                  </div>
                )}
              </div>
            )}

            {/* Approval / Cancel / Retry Action Strip */}
            {status === "awaiting_approval" && (onApprove || onReject || approvalReason) && (
              <ToneApprovalCard
                title={
                  approvalReason ??
                  (isZh
                    ? "此工具调用需要人工确认后执行。"
                    : "This tool call requires approval before execution.")
                }
                riskLevel="medium"
                status="pending"
                onApprove={onApprove}
                onReject={onReject ? () => onReject() : undefined}
                approveLabel={isZh ? "批准执行" : "Approve"}
                rejectLabel={isZh ? "拒绝" : "Reject"}
                locale={localeProp}
              />
            )}

            {((status === "running" || status === "queued") && onCancel) ||
            ((status === "error" || status === "cancelled") && onRetry) ? (
              <div className="flex flex-wrap items-center justify-end gap-2">
                {(status === "running" || status === "queued") && onCancel && (
                  <ToneButton variant="secondary" size="sm" onClick={onCancel}>
                    <Square size={10} fill="currentColor" strokeWidth={0} />
                    <span>{isZh ? "中止调用" : "Cancel"}</span>
                  </ToneButton>
                )}
                {(status === "error" || status === "cancelled") && onRetry && (
                  <ToneButton variant="secondary" size="sm" onClick={onRetry}>
                    <RotateCcw size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    <span>{isZh ? "重试" : "Retry"}</span>
                  </ToneButton>
                )}
              </div>
            ) : null}

            {/* Error Banner */}
            {error && (
              <ToneAlert tone="destructive" locale={localeProp} className="font-mono">
                {error}
              </ToneAlert>
            )}

            {/* Plugin Tool Renderer Slot (`hub.toolRenderer`, sandboxed & fault-isolated) */}
            <HubToolRendererHost
              toolName={toolName}
              status={status}
              input={input}
              output={output}
              error={error}
              locale={activeLocale}
              spaceSlug={spaceSlug}
              slots={toolRendererSlots}
            />

            {/* Collapsible Structured Input / Output Payload (Lazy Serialization) */}
            {hasStructuredIO && (
              <div className="rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]">
                <div className="flex items-center justify-between px-3 py-1.5">
                  <button
                    type="button"
                    aria-expanded={ioOpen}
                    onClick={() => setIoOpen((v) => !v)}
                    style={{ fontSize: "var(--tone-text-sm)" }}
                    className="tone-focus flex cursor-pointer items-center gap-1.5 font-semibold text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                  >
                    <ChevronRight
                      size={12}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      className={toneCn(
                        "transition-transform duration-[var(--tone-dur-micro)]",
                        ioOpen && "rotate-90",
                      )}
                    />
                    <span>{isZh ? "入参 / 出参 (JSON)" : "Parameters / Output (JSON)"}</span>
                  </button>
                  {serializedIO && (
                    <ToneCopyButton
                      value={serializedIO.combined}
                      label={isZh ? "复制 JSON" : "Copy JSON"}
                      copiedLabel={isZh ? "已复制" : "Copied"}
                      variant="ghost"
                      size="sm"
                    />
                  )}
                </div>
                <ToneCollapse open={Boolean(serializedIO)} unmountOnExit>
                  {serializedIO && (
                    <div className="grid grid-cols-1 gap-2 border-t border-[var(--tone-border-subtle)] p-2.5 sm:grid-cols-2">
                      {serializedIO.inputStr !== null && (
                        <div className="space-y-1">
                          <div
                            style={{ fontSize: "var(--tone-text-sm)" }}
                            className="font-medium text-[var(--tone-ink-faint)]"
                          >
                            {isZh ? "输入" : "Input"}
                          </div>
                          <pre
                            style={{
                              fontFamily: "var(--tone-font-mono)",
                              fontSize: "var(--tone-text-sm)",
                            }}
                            className="tone-scrollbar max-h-36 overflow-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-2 text-[var(--tone-ink-secondary)]"
                          >
                            {serializedIO.inputStr}
                          </pre>
                        </div>
                      )}
                      {serializedIO.outputStr !== null && (
                        <div className="space-y-1">
                          <div
                            style={{ fontSize: "var(--tone-text-sm)" }}
                            className="font-medium text-[var(--tone-ink-faint)]"
                          >
                            {isZh ? "输出" : "Output"}
                          </div>
                          <pre
                            style={{
                              fontFamily: "var(--tone-font-mono)",
                              fontSize: "var(--tone-text-sm)",
                            }}
                            className="tone-scrollbar max-h-36 overflow-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-2 text-[var(--tone-ink-secondary)]"
                          >
                            {serializedIO.outputStr}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}
                </ToneCollapse>
              </div>
            )}
          </div>
        </div>
      </ToneCollapse>
    </div>
  );
}
