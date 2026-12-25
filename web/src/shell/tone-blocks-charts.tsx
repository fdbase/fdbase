import { memo, useMemo } from "react";

import type { ToneIRNode } from "@/shell/tone-ir";
import {
  TONE_STYLES,
  type ToneBlockRuntime,
  asFiniteNumber,
  asRecordList,
  asText,
  resolveNodeDataset,
} from "@/shell/tone-blocks-shared";

export interface ToneChartDataPoint {
  label: string;
  value: number;
}

export type ToneChartVariant = "bar" | "line" | "donut";

const CHART_PALETTE = Object.freeze([
  "var(--tone-accent)",
  "var(--tone-success)",
  "var(--tone-warning)",
  "var(--tone-info)",
  "var(--tone-ai)",
  "var(--tone-chart-2)",
] as const);

export function normalizeChartVariant(rawType: string): ToneChartVariant {
  const lower = rawType.trim().toLowerCase();
  if (lower === "donut" || lower === "pie" || lower === "radialgauge") {
    return "donut";
  }
  if (lower === "line" || lower === "area" || lower === "linearea") {
    return "line";
  }
  return "bar";
}

function pickLabelFromRecord(record: Record<string, unknown>, xKey: string, idx: number): string {
  if (xKey && xKey in record) {
    const bound = asText(record[xKey]);
    if (bound) return bound;
  }
  for (const key of ["label", "name", "category", "title", "x", "date", "month"]) {
    const val = asText(record[key]);
    if (val) return val;
  }
  for (const val of Object.values(record)) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return `Item ${idx + 1}`;
}

function pickValueFromRecord(record: Record<string, unknown>, yKey: string): number | null {
  if (yKey && yKey in record) {
    return asFiniteNumber(record[yKey]);
  }
  for (const key of ["value", "y", "count", "amount", "total", "score"]) {
    if (key in record) {
      const num = asFiniteNumber(record[key]);
      if (num !== null) return num;
    }
  }
  for (const val of Object.values(record)) {
    const num = asFiniteNumber(val);
    if (num !== null) return num;
  }
  return null;
}

export function resolveChartPoints(
  node: ToneIRNode,
  runtime: Pick<ToneBlockRuntime, "datasets" | "resolveDataset">,
): ReadonlyArray<ToneChartDataPoint> {
  const xKey = asText(
    node.binding?.x_field_key ??
      node.props?.x_field_key ??
      node.chart?.x_field_key ??
      node.props?.xKey,
  );
  const yKey = asText(
    node.binding?.y_field_key ??
      node.props?.y_field_key ??
      node.chart?.y_field_key ??
      node.props?.yKey,
  );

  const liveRows = resolveNodeDataset(node, runtime);
  const rawNode = node as unknown as Record<string, unknown>;
  const sourceRecords =
    liveRows && liveRows.length > 0
      ? liveRows
      : asRecordList(
          node.items ??
            node.chart?.data ??
            node.chart?.series ??
            node.props?.data ??
            node.props?.series ??
            rawNode.data ??
            rawNode.series,
        );

  const points: ToneChartDataPoint[] = [];
  for (let i = 0; i < sourceRecords.length; i += 1) {
    const rec = sourceRecords[i]!;
    const val = pickValueFromRecord(rec, yKey);
    if (val === null) continue;
    points.push({
      label: pickLabelFromRecord(rec, xKey, i),
      value: val,
    });
  }
  return points;
}

function formatCompactValue(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(1);
}

function BarSvgChart({
  points,
  ariaLabel,
  title,
}: {
  points: ReadonlyArray<ToneChartDataPoint>;
  ariaLabel: string;
  title: string;
}) {
  const width = 420;
  const height = 190;
  const padLeft = 24;
  const padRight = 16;
  const padTop = 24;
  const padBottom = 34;
  const plotWidth = width - padLeft - padRight;
  const plotHeight = height - padTop - padBottom;
  const maxVal = Math.max(...points.map((p) => Math.max(0, p.value)), 1);
  const step = plotWidth / Math.max(points.length, 1);
  const barWidth = Math.max(12, Math.min(44, step * 0.62));
  const baselineY = padTop + plotHeight;

  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      viewBox={`0 0 ${width} ${height}`}
      className="h-auto w-full overflow-visible"
      data-chart-variant="bar"
    >
      <title>{title}</title>
      {[0, 0.5, 1].map((ratio) => {
        const y = padTop + plotHeight * (1 - ratio);
        return (
          <line
            key={ratio}
            x1={padLeft}
            y1={y}
            x2={width - padRight}
            y2={y}
            stroke="var(--tone-border)"
            strokeWidth={1}
            strokeDasharray={ratio === 0 ? undefined : "3 3"}
          />
        );
      })}
      {points.map((pt, idx) => {
        const clamped = Math.max(0, pt.value);
        const barH = Math.max(2, (clamped / maxVal) * plotHeight);
        const cx = padLeft + step * idx + step / 2;
        const x = cx - barWidth / 2;
        const y = baselineY - barH;
        const fill = CHART_PALETTE[idx % CHART_PALETTE.length];
        const shortLabel = pt.label.length > 10 ? `${pt.label.slice(0, 9)}…` : pt.label;
        return (
          <g key={`${pt.label}-${idx}`}>
            <rect x={x} y={y} width={barWidth} height={barH} rx={4} fill={fill} />
            <text
              x={cx}
              y={Math.max(12, y - 6)}
              textAnchor="middle"
              fontSize={12}
              fill="var(--tone-ink-secondary)"
            >
              {formatCompactValue(pt.value)}
            </text>
            <text
              x={cx}
              y={height - 12}
              textAnchor="middle"
              fontSize={12}
              fill="var(--tone-ink-secondary)"
            >
              {shortLabel}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function LineAreaSvgChart({
  points,
  ariaLabel,
  title,
  showArea,
}: {
  points: ReadonlyArray<ToneChartDataPoint>;
  ariaLabel: string;
  title: string;
  showArea: boolean;
}) {
  const width = 420;
  const height = 190;
  const padLeft = 28;
  const padRight = 24;
  const padTop = 24;
  const padBottom = 34;
  const plotWidth = width - padLeft - padRight;
  const plotHeight = height - padTop - padBottom;
  const values = points.map((p) => p.value);
  const minVal = Math.min(...values, 0);
  const maxVal = Math.max(...values, minVal + 1);
  const range = Math.max(maxVal - minVal, 1);
  const baselineY = padTop + plotHeight;

  const coords = points.map((pt, idx) => {
    const x =
      points.length === 1
        ? padLeft + plotWidth / 2
        : padLeft + (idx / (points.length - 1)) * plotWidth;
    const y = padTop + plotHeight - ((pt.value - minVal) / range) * plotHeight;
    return { x, y, pt };
  });

  const linePoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
  const first = coords[0]!;
  const last = coords[coords.length - 1]!;
  const areaPoints = `${first.x.toFixed(1)},${baselineY.toFixed(1)} ${linePoints} ${last.x.toFixed(1)},${baselineY.toFixed(1)}`;

  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      viewBox={`0 0 ${width} ${height}`}
      className="h-auto w-full overflow-visible"
      data-chart-variant="line"
    >
      <title>{title}</title>
      {[0, 0.5, 1].map((ratio) => {
        const y = padTop + plotHeight * (1 - ratio);
        return (
          <line
            key={ratio}
            x1={padLeft}
            y1={y}
            x2={width - padRight}
            y2={y}
            stroke="var(--tone-border)"
            strokeWidth={1}
            strokeDasharray={ratio === 0 ? undefined : "3 3"}
          />
        );
      })}
      {showArea && coords.length > 1 ? (
        <polygon points={areaPoints} fill="var(--tone-accent)" fillOpacity={0.14} />
      ) : null}
      {coords.length > 1 ? (
        <polyline
          fill="none"
          stroke="var(--tone-accent)"
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          points={linePoints}
        />
      ) : null}
      {coords.map((c, idx) => {
        const shortLabel = c.pt.label.length > 10 ? `${c.pt.label.slice(0, 9)}…` : c.pt.label;
        return (
          <g key={`${c.pt.label}-${idx}`}>
            <circle
              cx={c.x}
              cy={c.y}
              r={4}
              fill="var(--tone-bg-surface)"
              stroke="var(--tone-accent)"
              strokeWidth={2}
            />
            <text
              x={c.x}
              y={Math.max(12, c.y - 8)}
              textAnchor="middle"
              fontSize={12}
              fill="var(--tone-ink-secondary)"
            >
              {formatCompactValue(c.pt.value)}
            </text>
            <text
              x={c.x}
              y={height - 12}
              textAnchor="middle"
              fontSize={12}
              fill="var(--tone-ink-secondary)"
            >
              {shortLabel}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function DonutSvgChart({
  points,
  ariaLabel,
  title,
  isZh,
}: {
  points: ReadonlyArray<ToneChartDataPoint>;
  ariaLabel: string;
  title: string;
  isZh: boolean;
}) {
  const radius = 60;
  const circumference = 2 * Math.PI * radius;

  const { total, segments } = useMemo(() => {
    const positivePoints = points.filter((p) => p.value > 0);
    const sumTotal = positivePoints.reduce((acc, p) => acc + p.value, 0);
    let consumed = 0;
    const built = positivePoints.map((point, idx) => {
      const ratio = sumTotal > 0 ? point.value / sumTotal : 0;
      const dashLength = ratio * circumference;
      const dashOffset = -consumed;
      consumed += dashLength;
      return {
        point,
        ratio,
        dashLength,
        dashOffset,
        color: CHART_PALETTE[idx % CHART_PALETTE.length],
      };
    });
    return { total: sumTotal, segments: built };
  }, [circumference, points]);

  return (
    <div className="flex flex-wrap items-center gap-4">
      <svg
        role="img"
        aria-label={ariaLabel}
        viewBox="0 0 160 160"
        className="h-36 w-36 shrink-0"
        data-chart-variant="donut"
      >
        <title>{title}</title>
        <circle
          cx={80}
          cy={80}
          r={radius}
          fill="none"
          stroke="var(--tone-border)"
          strokeWidth={18}
        />
        {segments.map((seg, idx) => (
          <circle
            key={`${seg.point.label}-${idx}`}
            cx={80}
            cy={80}
            r={radius}
            fill="none"
            stroke={seg.color}
            strokeWidth={18}
            strokeDasharray={`${seg.dashLength.toFixed(2)} ${circumference.toFixed(2)}`}
            strokeDashoffset={seg.dashOffset.toFixed(2)}
            transform="rotate(-90 80 80)"
          />
        ))}
        <text
          x={80}
          y={77}
          textAnchor="middle"
          fontSize={16}
          fontWeight={600}
          fill="var(--tone-ink)"
        >
          {formatCompactValue(total)}
        </text>
        <text x={80} y={94} textAnchor="middle" fontSize={12} fill="var(--tone-ink-secondary)">
          {isZh ? "总计" : "Total"}
        </text>
      </svg>
      <ul className="min-w-0 flex-1 space-y-1.5 text-xs">
        {segments.map((seg, idx) => (
          <li
            key={`${seg.point.label}-${idx}`}
            className="flex items-center justify-between gap-2 text-[var(--tone-ink)]"
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: seg.color }}
              />
              <span className="truncate text-[var(--tone-ink-secondary)]">{seg.point.label}</span>
            </span>
            <span className="tone-tabular shrink-0 font-medium text-[var(--tone-ink)]">
              {formatCompactValue(seg.point.value)} ({Math.round(seg.ratio * 100)}%)
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export const ToneChartBlock = memo(function ToneChartBlock({
  node,
  heading,
  runtime,
}: {
  node: ToneIRNode;
  heading: string;
  runtime: ToneBlockRuntime;
}) {
  const chartType = asText(
    node.chart?.chart_type ?? node.props?.chart_type ?? node.props?.chartType,
  );
  const variant = normalizeChartVariant(chartType);
  const xKey = asText(node.binding?.x_field_key);
  const yKey = asText(node.binding?.y_field_key);
  const { datasets, resolveDataset } = runtime;
  const points = useMemo(
    () => resolveChartPoints(node, { datasets, resolveDataset }),
    [datasets, node, resolveDataset],
  );
  const ariaLabel = chartType ? `${heading} (${chartType})` : heading;
  const showArea = chartType.trim().toLowerCase() !== "line";

  return (
    <section data-tone-block="ChartBlock" className={TONE_STYLES.surfaceCardSpaced}>
      <div className={TONE_STYLES.rowHeader}>
        <span className={TONE_STYLES.heading}>{heading}</span>
        {chartType ? <span className={TONE_STYLES.pill}>{chartType}</span> : null}
      </div>
      {xKey || yKey ? (
        <div className={TONE_STYLES.chipRow}>
          {xKey ? <span className={TONE_STYLES.pill}>{xKey}</span> : null}
          {yKey ? <span className={TONE_STYLES.pill}>{yKey}</span> : null}
        </div>
      ) : null}
      {points.length === 0 || (variant === "donut" && !points.some((p) => p.value > 0)) ? (
        <div className="rounded-[var(--tone-radius-sm)] border border-dashed border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-6 text-center text-xs text-[var(--tone-ink-muted)]">
          {runtime.isZh ? "暂无可展示的图表数据" : "No chart data available"}
        </div>
      ) : variant === "donut" ? (
        <DonutSvgChart points={points} ariaLabel={ariaLabel} title={heading} isZh={runtime.isZh} />
      ) : variant === "line" ? (
        <LineAreaSvgChart
          points={points}
          ariaLabel={ariaLabel}
          title={heading}
          showArea={showArea}
        />
      ) : (
        <BarSvgChart points={points} ariaLabel={ariaLabel} title={heading} />
      )}
    </section>
  );
});
