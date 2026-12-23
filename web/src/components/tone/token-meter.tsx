"use client";

/* @tone-ui-primitive */

import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { TonePopover } from "@/components/ui/popover";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import { triggerToneHaptic, useToneLocale } from "@/lib/tone-runtime";
import { SlidersHorizontal } from "lucide-react";
import * as React from "react";

function normalizePct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const pct = value > 0 && value <= 1 ? value * 100 : value;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export interface ToneTokenBreakdown {
  system: number;
  history: number;
  files: number;
  output: number;
}

export interface ToneTokenMeterProps {
  usedTokens: number;
  maxTokens: number;
  breakdown?: ToneTokenBreakdown;
  cacheHitRate?: number;
  estimatedCostUsd?: number;
  tokensPerSec?: number;
  model?: string;
  align?: "start" | "center" | "end";
  /** Optional trigger inside the popover to open a full `ToneContextTray` */
  onOpenTray?: () => void;
  locale?: ToneLocale;
  className?: string;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

export function ToneTokenMeter({
  usedTokens,
  maxTokens,
  breakdown,
  cacheHitRate,
  estimatedCostUsd,
  tokensPerSec,
  model,
  align = "end",
  onOpenTray,
  locale: localeProp,
  className = "",
}: ToneTokenMeterProps) {
  const activeLocale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(activeLocale);
  const pct = Math.max(0, Math.min(100, Math.round((usedTokens / Math.max(1, maxTokens)) * 100)));
  const ringR = 6.5;
  const ringC = 2 * Math.PI * ringR;
  const ringOffset = ringC * (1 - pct / 100);
  const thresholdLevel: "normal" | "warning" | "danger" =
    pct >= 85 ? "danger" : pct >= 68 ? "warning" : "normal";
  const toneColor =
    thresholdLevel === "danger"
      ? "var(--tone-danger)"
      : thresholdLevel === "warning"
        ? "var(--tone-warning)"
        : "var(--tone-chart-1)";

  const segs = React.useMemo(() => {
    const b = breakdown ?? {
      system: Math.round(usedTokens * 0.14),
      history: Math.round(usedTokens * 0.32),
      files: Math.round(usedTokens * 0.42),
      output: Math.max(0, usedTokens - Math.round(usedTokens * 0.88)),
    };
    return [
      {
        id: "system",
        label: isZh ? "系统提示" : "System",
        tokens: b.system,
        color: "var(--tone-chart-1)",
      },
      {
        id: "history",
        label: isZh ? "对话历史" : "History",
        tokens: b.history,
        color: "var(--tone-chart-2)",
      },
      {
        id: "files",
        label: isZh ? "上下文文件" : "Files",
        tokens: b.files,
        color: "var(--tone-chart-4)",
      },
      {
        id: "output",
        label: isZh ? "模型输出" : "Output",
        tokens: b.output,
        color: "var(--tone-chart-3)",
      },
    ];
  }, [breakdown, usedTokens, isZh]);

  return (
    <TonePopover
      align={align}
      className="w-72 p-3.5"
      trigger={
        <button
          type="button"
          data-slot="tone-token-meter"
          data-threshold={thresholdLevel}
          aria-label={
            isZh
              ? `上下文用量 ${pct}% (${formatCompactTokens(usedTokens)} / ${formatCompactTokens(maxTokens)})`
              : `Context usage ${pct}% (${formatCompactTokens(usedTokens)} / ${formatCompactTokens(maxTokens)})`
          }
          className={toneCn(
            "tone-focus tone-pressable tone-touch-target tone-tabular inline-flex cursor-pointer items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-1 text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:border-[var(--tone-border-hover)]",
            className,
          )}
          style={{ fontSize: "var(--tone-text-sm)" }}
        >
          <svg
            width={16}
            height={16}
            viewBox="0 0 18 18"
            className="shrink-0 -rotate-90"
            aria-hidden="true"
          >
            <circle
              cx={9}
              cy={9}
              r={ringR}
              fill="none"
              stroke="var(--tone-bg-muted)"
              strokeWidth={2.2}
            />
            <circle
              cx={9}
              cy={9}
              r={ringR}
              fill="none"
              stroke={toneColor}
              strokeWidth={2.2}
              strokeDasharray={ringC}
              strokeDashoffset={ringOffset}
              strokeLinecap="round"
              className="transition-[stroke-dashoffset,stroke] duration-[var(--tone-dur-panel)] ease-[var(--tone-ease-out)]"
            />
          </svg>
          <span className="font-semibold">{pct}%</span>
          <span className="text-[var(--tone-ink-muted)]">
            {formatCompactTokens(usedTokens)} / {formatCompactTokens(maxTokens)}
          </span>
          {estimatedCostUsd !== undefined && (
            <span className="hidden border-s border-[var(--tone-border)] ps-2 text-[var(--tone-ink-muted)] sm:inline">
              ${estimatedCostUsd.toFixed(3)}
            </span>
          )}
        </button>
      }
    >
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span
            style={{ fontSize: "var(--tone-text-caption)" }}
            className="font-semibold text-[var(--tone-ink)]"
          >
            {isZh ? "上下文用量" : "Context Usage"}
          </span>
          {model && (
            <span
              style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
              className="inline-flex items-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-muted)] px-1.5 py-0.5 text-[var(--tone-ink-secondary)]"
            >
              {model}
            </span>
          )}
        </div>

        {/* Segmented Proportion Bar (GPU-composited cumulative scaleX layers) */}
        <div className="relative h-2 w-full overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)]">
          {(() => {
            let acc = 0;
            const layers = segs.map((s) => {
              acc += Math.max(0, s.tokens / Math.max(1, maxTokens));
              return { id: s.id, color: s.color, ratio: Math.min(1, acc) };
            });
            return layers.reverse().map((layer) => (
              <span
                key={layer.id}
                style={{
                  transform: `scaleX(${layer.ratio})`,
                  transformOrigin: "left center",
                  backgroundColor: layer.color,
                }}
                className="absolute inset-0 transition-transform duration-[var(--tone-dur-panel)] ease-[var(--tone-ease-out)]"
              />
            ));
          })()}
        </div>

        {/* Breakdown Rows */}
        <div className="space-y-1.5">
          {segs.map((s) => (
            <div
              key={s.id}
              style={{ fontSize: "var(--tone-text-sm)" }}
              className="tone-tabular flex items-center justify-between text-[var(--tone-ink-secondary)]"
            >
              <span className="inline-flex items-center gap-2">
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: s.color }} />
                <span>{s.label}</span>
              </span>
              <span className="font-medium text-[var(--tone-ink)]">
                {formatCompactTokens(s.tokens)}
              </span>
            </div>
          ))}
        </div>

        {/* Bottom Telemetry Strip */}
        {(cacheHitRate !== undefined ||
          estimatedCostUsd !== undefined ||
          tokensPerSec !== undefined) && (
          <div className="grid grid-cols-3 gap-2 border-t border-[var(--tone-border)] pt-2.5 text-center">
            {cacheHitRate !== undefined && (
              <div>
                <div
                  style={{ fontSize: "var(--tone-text-sm)" }}
                  className="text-[var(--tone-ink-muted)]"
                >
                  {isZh ? "缓存命中" : "Cache"}
                </div>
                <div
                  style={{ fontSize: "var(--tone-text-caption)" }}
                  className="tone-tabular font-semibold text-[var(--tone-ink)]"
                >
                  {normalizePct(cacheHitRate)}%
                </div>
              </div>
            )}
            {estimatedCostUsd !== undefined && (
              <div>
                <div
                  style={{ fontSize: "var(--tone-text-sm)" }}
                  className="text-[var(--tone-ink-muted)]"
                >
                  {isZh ? "预估费用" : "Cost"}
                </div>
                <div
                  style={{ fontSize: "var(--tone-text-caption)" }}
                  className="tone-tabular font-semibold text-[var(--tone-ink)]"
                >
                  ${estimatedCostUsd.toFixed(3)}
                </div>
              </div>
            )}
            {tokensPerSec !== undefined && (
              <div>
                <div
                  style={{ fontSize: "var(--tone-text-sm)" }}
                  className="text-[var(--tone-ink-muted)]"
                >
                  {isZh ? "吞吐" : "Speed"}
                </div>
                <div
                  style={{ fontSize: "var(--tone-text-caption)" }}
                  className="tone-tabular font-semibold text-[var(--tone-ink)]"
                >
                  {tokensPerSec} t/s
                </div>
              </div>
            )}
          </div>
        )}

        {onOpenTray && (
          <div className="border-t border-[var(--tone-border)] pt-2.5">
            <ToneButton
              variant="secondary"
              size="sm"
              onClick={() => {
                triggerToneHaptic("selection");
                triggerToneSound("tick");
                onOpenTray();
              }}
              className="w-full justify-center"
            >
              <SlidersHorizontal size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              <span>{isZh ? "管理上下文预算" : "Manage context budget"}</span>
            </ToneButton>
          </div>
        )}
      </div>
    </TonePopover>
  );
}
