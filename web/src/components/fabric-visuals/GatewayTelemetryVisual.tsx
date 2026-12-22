import { useId } from "react";

import { toneCn } from "@/lib/tone-cn";

import "./fabric-motion.css";

export type ModelCellStatus = "idle" | "probing" | "ok" | "error";

export interface ModelMatrixItem {
  id: string;
  label?: string;
  status: ModelCellStatus;
  latencyMs?: number | null;
}

export interface ModelMatrixStripProps {
  models: ReadonlyArray<ModelMatrixItem>;
  /** Maximum 8x8px cells rendered in the 2xN matrix (default 28, recommended 24-32). */
  maxCells?: number;
  className?: string;
}

export interface LatencySparklineProps {
  samples: ReadonlyArray<number>;
  active?: boolean;
  width?: number;
  height?: number;
  className?: string;
}

export type ProbeIndicatorStatus = "idle" | "probing" | "ok" | "error";

export interface ProbePulseIndicatorProps {
  status: ProbeIndicatorStatus;
  latencyMs?: number | null;
  className?: string;
}

/**
 * Quantizes probe latency into 4 precision signal bars:
 * <300ms -> 4, <800ms -> 3, <1800ms -> 2, >=1800ms -> 1.
 */
export function resolveLatencyBars(latencyMs?: number | null): 0 | 1 | 2 | 3 | 4 {
  if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs) || latencyMs < 0) {
    return 0;
  }
  if (latencyMs < 300) return 4;
  if (latencyMs < 800) return 3;
  if (latencyMs < 1800) return 2;
  return 1;
}

const MATRIX_CELL_CLASS: Record<ModelCellStatus, string> = {
  idle: "bg-[var(--tone-border-strong)] opacity-55",
  probing: "bg-[var(--tone-ink)] fabric-matrix-breathe",
  ok: "bg-[var(--tone-success)]",
  error: "bg-[var(--tone-danger)]",
};

/**
 * Miniature SVG oscilloscope latency trace with terminal breathing spark dot.
 */
export function LatencySparkline({
  samples,
  active = false,
  width = 72,
  height = 20,
  className,
}: LatencySparklineProps) {
  const uid = useId();
  const areaGradId = `fabric-spark-area-${uid}`;
  const validSamples = samples.filter((value) => Number.isFinite(value) && value >= 0);

  const padX = 3;
  const padY = 3.5;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;
  const midY = height / 2;

  let pathD = `M ${padX} ${midY} L ${width - padX} ${midY}`;
  let areaD = "";
  let endX = width - padX;
  let endY = midY;

  if (validSamples.length === 1) {
    const clamped = Math.min(validSamples[0], 2400);
    const y = padY + (clamped / 2400) * plotH;
    pathD = `M ${padX} ${y.toFixed(1)} L ${width - padX} ${y.toFixed(1)}`;
    areaD = `${pathD} L ${width - padX} ${height - 1} L ${padX} ${height - 1} Z`;
    endX = width - padX;
    endY = y;
  } else if (validSamples.length > 1) {
    const min = Math.min(...validSamples);
    const max = Math.max(...validSamples);
    const span = Math.max(max - min, 120);
    const points = validSamples.map((value, idx) => {
      const x = padX + (idx / (validSamples.length - 1)) * plotW;
      // Lower latency sits higher on the precision meter (better performance = higher line)
      const norm = (value - min) / span;
      const y = padY + norm * plotH;
      return { x, y };
    });
    pathD = points
      .map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
      .join(" ");
    const last = points[points.length - 1];
    endX = last.x;
    endY = last.y;
    areaD = `${pathD} L ${endX.toFixed(1)} ${height - 1} L ${padX} ${height - 1} Z`;
  }

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      fill="none"
      aria-hidden="true"
      data-fabric-visual="latency-sparkline"
      className={toneCn("shrink-0 overflow-visible", className)}
    >
      <defs>
        <linearGradient id={areaGradId} x1="0" y1="0" x2="0" y2="1">
          <stop
            offset="0%"
            stopColor={validSamples.length > 0 ? "var(--tone-success)" : "var(--tone-ink)"}
            stopOpacity="0.2"
          />
          <stop
            offset="100%"
            stopColor={validSamples.length > 0 ? "var(--tone-success)" : "var(--tone-ink)"}
            stopOpacity="0"
          />
        </linearGradient>
      </defs>

      {/* Calibrated center reticle line */}
      <line
        x1={padX}
        y1={midY}
        x2={width - padX}
        y2={midY}
        stroke="var(--tone-border-strong)"
        strokeWidth="1"
        strokeDasharray="1.5 3"
        opacity="0.7"
      />

      {areaD && <path d={areaD} fill={`url(#${areaGradId})`} />}

      <path
        d={pathD}
        stroke={
          validSamples.length > 0
            ? "var(--tone-success)"
            : active
              ? "var(--tone-ink)"
              : "var(--tone-ink-muted)"
        }
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity={validSamples.length > 0 || active ? 0.95 : 0.45}
      />

      {/* Oscilloscope terminal spark dot */}
      <circle
        cx={endX}
        cy={endY}
        r={validSamples.length > 0 || active ? 2.1 : 1.5}
        fill={
          validSamples.length > 0
            ? "var(--tone-success)"
            : active
              ? "var(--tone-ink)"
              : "var(--tone-ink-muted)"
        }
        className={validSamples.length > 0 || active ? "fabric-spark-dot" : undefined}
      />
    </svg>
  );
}

/**
 * Fanito-inspired 2xN precision model matrix strip + live latency oscilloscope trace.
 * Each model is rendered as an 8x8px rounded micro-cell with hover telemetry title.
 */
export function ModelMatrixStrip({ models, maxCells = 28, className }: ModelMatrixStripProps) {
  const clampedMax = Math.max(8, Math.min(32, maxCells));
  const visible = models.slice(0, clampedMax);
  const overflow = Math.max(0, models.length - visible.length);
  const isProbing = models.some((item) => item.status === "probing");

  const latencySamples = models
    .filter(
      (item) =>
        item.status === "ok" &&
        typeof item.latencyMs === "number" &&
        Number.isFinite(item.latencyMs),
    )
    .map((item) => item.latencyMs as number);

  if (models.length === 0) {
    return null;
  }

  return (
    <div
      data-fabric-visual="model-matrix"
      data-probing={isProbing ? "true" : "false"}
      className={toneCn(
        "inline-flex max-w-full items-center gap-2.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5 select-none",
        className,
      )}
    >
      {/* 2xN Fanito Precision Cell Matrix */}
      <div
        className="grid auto-cols-[8px] grid-flow-col grid-rows-2 gap-[3px]"
        role="img"
        aria-label={`${models.length} models`}
      >
        {visible.map((item, idx) => {
          const latencySuffix =
            typeof item.latencyMs === "number" && Number.isFinite(item.latencyMs)
              ? ` · ${Math.round(item.latencyMs)} ms`
              : "";
          const tooltip = `${item.label || item.id}${latencySuffix}`;
          return (
            <span
              key={item.id}
              title={tooltip}
              data-cell-status={item.status}
              style={
                item.status === "probing" ? { animationDelay: `${(idx % 8) * 75}ms` } : undefined
              }
              className={toneCn(
                "fabric-cell-transition block h-2 w-2 rounded-[2px]",
                MATRIX_CELL_CLASS[item.status],
              )}
            />
          );
        })}
      </div>

      {overflow > 0 && (
        <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] leading-none text-[var(--tone-ink-muted)]">
          +{overflow}
        </span>
      )}

      {/* Hairline vertical instrument divider */}
      <span
        className="h-4 w-px shrink-0 bg-[var(--tone-border-strong)] opacity-70"
        aria-hidden="true"
      />

      {/* Live Latency Oscilloscope Micro-Band */}
      <LatencySparkline samples={latencySamples} active={isProbing} width={64} height={18} />
    </div>
  );
}

/**
 * Compact per-row probe pulse radar & 4-bar latency signal strength readout.
 */
export function ProbePulseIndicator({ status, latencyMs, className }: ProbePulseIndicatorProps) {
  const uid = useId();
  const radarGradId = `fabric-probe-radar-${uid}`;
  const bars = resolveLatencyBars(latencyMs);

  const barActiveFill =
    bars >= 3 ? "var(--tone-success)" : bars === 2 ? "var(--tone-warning)" : "var(--tone-danger)";

  return (
    <span
      data-fabric-visual="probe-indicator"
      data-status={status}
      data-bars={status === "ok" ? bars : 0}
      className={toneCn(
        "inline-flex items-center gap-1.5 font-sans tone-tabular text-[length:var(--tone-text-xs)] leading-none select-none",
        className,
      )}
    >
      {status === "probing" && (
        <svg
          width={18}
          height={18}
          viewBox="0 0 18 18"
          fill="none"
          aria-hidden="true"
          className="shrink-0"
        >
          <defs>
            <linearGradient id={radarGradId} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="var(--tone-ink)" stopOpacity="0.4" />
              <stop offset="100%" stopColor="var(--tone-ink)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <circle
            cx="9"
            cy="9"
            r="7.2"
            stroke="var(--tone-ink)"
            strokeWidth="1"
            className="fabric-pulse-ring-fast"
          />
          <circle cx="9" cy="9" r="5.6" stroke="var(--tone-border-strong)" strokeWidth="1" />
          <g className="fabric-radar-sweep-fast">
            <path d="M9 9L9 3.4A5.6 5.6 0 0 1 13.85 6.2Z" fill={`url(#${radarGradId})`} />
            <line
              x1="9"
              y1="9"
              x2="9"
              y2="3.4"
              stroke="var(--tone-ink)"
              strokeWidth="1.2"
              strokeLinecap="round"
            />
          </g>
          <circle cx="9" cy="9" r="1.4" fill="var(--tone-ink)" />
        </svg>
      )}

      {status === "ok" && (
        <>
          <svg
            width={16}
            height={14}
            viewBox="0 0 16 14"
            fill="none"
            aria-hidden="true"
            className="shrink-0"
          >
            {[
              { x: 1, y: 9, h: 4, level: 1 },
              { x: 5, y: 6.5, h: 6.5, level: 2 },
              { x: 9, y: 4, h: 9, level: 3 },
              { x: 13, y: 1.5, h: 11.5, level: 4 },
            ].map((bar) => (
              <rect
                key={bar.level}
                x={bar.x}
                y={bar.y}
                width="2.4"
                height={bar.h}
                rx="0.9"
                fill={bar.level <= bars ? barActiveFill : "var(--tone-border-strong)"}
                opacity={bar.level <= bars ? 1 : 0.45}
              />
            ))}
          </svg>
          {typeof latencyMs === "number" && Number.isFinite(latencyMs) && (
            <span className="tone-tabular text-[var(--tone-ink-secondary)]">
              {Math.round(latencyMs)}ms
            </span>
          )}
        </>
      )}

      {status === "error" && (
        <svg
          width={16}
          height={16}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className="shrink-0"
        >
          <circle
            cx="8"
            cy="8"
            r="6.2"
            fill="var(--tone-danger-soft)"
            stroke="var(--tone-danger)"
            strokeWidth="1.1"
          />
          <path
            d="M5.8 5.8L10.2 10.2M10.2 5.8L5.8 10.2"
            stroke="var(--tone-danger)"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
        </svg>
      )}

      {status === "idle" && (
        <svg
          width={16}
          height={14}
          viewBox="0 0 16 14"
          fill="none"
          aria-hidden="true"
          className="shrink-0 opacity-50"
        >
          {[
            { x: 1, y: 9, h: 4 },
            { x: 5, y: 6.5, h: 6.5 },
            { x: 9, y: 4, h: 9 },
            { x: 13, y: 1.5, h: 11.5 },
          ].map((bar) => (
            <rect
              key={bar.x}
              x={bar.x}
              y={bar.y}
              width="2.4"
              height={bar.h}
              rx="0.9"
              fill="var(--tone-border-strong)"
            />
          ))}
        </svg>
      )}
    </span>
  );
}
