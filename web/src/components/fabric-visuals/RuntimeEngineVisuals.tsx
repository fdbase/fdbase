import { toneCn } from "@/lib/tone-cn";

import "./fabric-motion.css";

export type EngineTurbineState = "idle" | "running" | "active" | "offline";

export interface EngineTurbineIconProps {
  state?: EngineTurbineState;
  size?: number;
  className?: string;
}

export type EngineSignalState = "ready" | "auth_required" | "offline";

export interface SignalBarsIconProps {
  state: EngineSignalState;
  size?: number;
  className?: string;
}

export interface NodeTunnelStripProps {
  hostLabel?: string;
  nodeLabel: string;
  nodeCount?: number;
  latencyMs?: number | null;
  encrypted?: boolean;
  className?: string;
}

const TURBINE_BLADE_ANGLES = [0, 51.43, 102.86, 154.29, 205.71, 257.14, 308.57] as const;
const BEZEL_TICK_ANGLES = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330] as const;

/**
 * Fanito-inspired 7-blade precision turbine SVG with calibrated horological bezel ticks.
 * Spins smoothly at 8s/rev when running, 1.6s/rev when active.
 */
export function EngineTurbineIcon({
  state = "running",
  size = 24,
  className,
}: EngineTurbineIconProps) {
  const rotorClass =
    state === "active"
      ? "fabric-turbine-active"
      : state === "running"
        ? "fabric-turbine-running"
        : undefined;

  const isOffline = state === "offline";
  const ringStroke =
    state === "active"
      ? "var(--tone-success)"
      : isOffline
        ? "var(--tone-border-strong)"
        : "var(--tone-border-strong)";

  const bladeFill = isOffline ? "var(--tone-ink-muted)" : "var(--tone-ink)";

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      data-fabric-visual="engine-turbine"
      data-state={state}
      className={toneCn("shrink-0", isOffline && "opacity-55", className)}
    >
      {/* Outer precision dial ring */}
      <circle cx="16" cy="16" r="14.2" stroke={ringStroke} strokeWidth="1.05" />

      {/* 12 calibrated bezel graduations */}
      <g stroke="var(--tone-ink-muted)" strokeLinecap="round">
        {BEZEL_TICK_ANGLES.map((deg) => {
          const cardinal = deg % 90 === 0;
          return (
            <line
              key={deg}
              x1="16"
              y1={cardinal ? "1.6" : "2.2"}
              x2="16"
              y2="3.5"
              strokeWidth={cardinal ? "1.1" : "0.85"}
              opacity={cardinal ? 0.72 : 0.36}
              transform={`rotate(${deg} 16 16)`}
            />
          );
        })}
      </g>

      {/* Subtle inner stator race */}
      <circle
        cx="16"
        cy="16"
        r="11.2"
        stroke="var(--tone-border)"
        strokeWidth="0.9"
        strokeDasharray="1.5 2.5"
      />

      {/* 7-blade swept precision rotor (transparent race locks exact (16,16) fill-box pivot) */}
      <g className={rotorClass}>
        <circle cx="16" cy="16" r="11" fill="transparent" />
        {TURBINE_BLADE_ANGLES.map((deg) => (
          <path
            key={deg}
            d="M16 13.1 C17.1 10.6 19.3 8.1 21.1 7.7 C21.9 7.5 22.4 8.2 22 9.1 C20.9 11.4 18.8 13.3 17.1 14.3 Z"
            fill={bladeFill}
            opacity={state === "active" ? 0.96 : 0.88}
            transform={`rotate(${deg} 16 16)`}
          />
        ))}
        {/* Machined center hub */}
        <circle
          cx="16"
          cy="16"
          r="3.2"
          fill="var(--tone-bg-surface)"
          stroke={bladeFill}
          strokeWidth="1.2"
        />
        <circle
          cx="16"
          cy="16"
          r="1.15"
          fill={state === "active" ? "var(--tone-success)" : bladeFill}
        />
      </g>
    </svg>
  );
}

/**
 * 4-bar precision signal strength meter for runtime engines.
 * ready: 4 saturated bars (+ gentle breathe) | auth_required: 2 amber bars | offline: 1 dim bar.
 */
export function SignalBarsIcon({ state, size = 18, className }: SignalBarsIconProps) {
  const activeCount = state === "ready" ? 4 : state === "auth_required" ? 2 : 1;
  const activeColor =
    state === "ready"
      ? "var(--tone-success)"
      : state === "auth_required"
        ? "var(--tone-warning)"
        : "var(--tone-ink-muted)";

  const height = Math.round((size * 14) / 18);

  return (
    <svg
      width={size}
      height={height}
      viewBox="0 0 18 14"
      fill="none"
      aria-hidden="true"
      data-fabric-visual="signal-bars"
      data-state={state}
      className={toneCn("shrink-0", className)}
    >
      {[
        { x: 1.2, y: 9.5, h: 3.5, level: 1 },
        { x: 5.6, y: 7, h: 6, level: 2 },
        { x: 10, y: 4.5, h: 8.5, level: 3 },
        { x: 14.4, y: 1.5, h: 11.5, level: 4 },
      ].map((bar) => {
        const lit = bar.level <= activeCount;
        return (
          <rect
            key={bar.level}
            x={bar.x}
            y={bar.y}
            width="2.6"
            height={bar.h}
            rx="1"
            fill={lit ? activeColor : "var(--tone-border-strong)"}
            opacity={lit ? (state === "offline" ? 0.58 : 1) : 0.4}
            className={state === "ready" && lit ? "fabric-signal-breathe" : undefined}
            style={
              state === "ready" && lit
                ? { animationDelay: `${(bar.level - 1) * 180}ms` }
                : undefined
            }
          />
        );
      })}
    </svg>
  );
}

/**
 * Ultra-slim encrypted outbound conduit strip shown when remote fdbase-node(s) are online.
 * Visualizes: fdbased ── encrypted stream ──▶ remote node.
 */
export function NodeTunnelStrip({
  hostLabel = "fdbased",
  nodeLabel,
  nodeCount,
  latencyMs,
  encrypted = true,
  className,
}: NodeTunnelStripProps) {
  const formattedLatency =
    typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0
      ? `${Math.round(latencyMs)}ms`
      : null;

  return (
    <div
      data-fabric-visual="node-tunnel"
      data-encrypted={encrypted ? "true" : "false"}
      className={toneCn(
        "flex h-9 w-full items-center gap-2.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 text-[length:var(--tone-text-xs)] leading-none select-none",
        className,
      )}
    >
      {/* Control Plane Origin */}
      <span className="inline-flex shrink-0 items-center gap-1.5 text-[var(--tone-ink)]">
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--tone-ink)]" aria-hidden="true" />
        <span className="font-mono font-medium">{hostLabel}</span>
      </span>

      {/* Encrypted Outbound Stream Conduit + Aspect-Locked Lock Glyph & Arrow */}
      <div className="relative flex h-5 min-w-[64px] flex-1 items-center">
        <svg
          viewBox="0 0 180 20"
          fill="none"
          aria-hidden="true"
          preserveAspectRatio="none"
          className="h-full w-full overflow-hidden"
        >
          <line
            x1="0"
            y1="10"
            x2="180"
            y2="10"
            stroke="var(--tone-border-strong)"
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
          />
          <line
            x1="0"
            y1="10"
            x2="180"
            y2="10"
            stroke="var(--tone-success)"
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeDasharray="6 10 2 14"
            vectorEffect="non-scaling-stroke"
            className="fabric-beam-flow"
          />
        </svg>

        {encrypted && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect
                x="1"
                y="1"
                width="14"
                height="14"
                rx="4.5"
                fill="var(--tone-bg-surface)"
                stroke="var(--tone-border-strong)"
                strokeWidth="1"
              />
              <path
                d="M6.1 7.6V6.3a1.9 1.9 0 0 1 3.8 0v1.3"
                stroke="var(--tone-success)"
                strokeWidth="1.15"
                strokeLinecap="round"
              />
              <rect x="5.1" y="7.5" width="5.8" height="4.2" rx="1.1" fill="var(--tone-success)" />
            </svg>
          </div>
        )}

        <svg
          width={8}
          height={10}
          viewBox="0 0 8 10"
          fill="none"
          aria-hidden="true"
          className="-ml-0.5 shrink-0"
        >
          <path
            d="M1.8 1.8L5.8 5L1.8 8.2"
            stroke="var(--tone-success)"
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>

      {/* Remote Compute Node Destination */}
      <span className="inline-flex min-w-0 shrink-0 items-center gap-1.5 text-[var(--tone-ink)]">
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tone-success)] fabric-spark-dot"
          aria-hidden="true"
        />
        <span className="max-w-[140px] truncate font-mono font-medium">{nodeLabel}</span>
        {typeof nodeCount === "number" && nodeCount > 1 && (
          <span className="font-sans tone-tabular text-[var(--tone-ink-muted)]">×{nodeCount}</span>
        )}
        {formattedLatency && (
          <span className="font-sans tone-tabular text-[var(--tone-ink-muted)]">
            {formattedLatency}
          </span>
        )}
      </span>
    </div>
  );
}
