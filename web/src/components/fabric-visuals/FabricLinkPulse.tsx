import { useId } from "react";

import { FdbaseMark } from "@/components/FdbaseMark";
import { ProviderLogo } from "@/components/ProviderLogo";
import { toneCn } from "@/lib/tone-cn";
import type { CatalogIconFrame, CatalogIconTone } from "@/types";

import "./fabric-motion.css";

export type FabricLinkStatus = "idle" | "probing" | "connected" | "error";

export interface FabricLinkProviderInfo {
  name: string;
  iconPath?: string | null;
  iconTone?: CatalogIconTone | string;
  iconFrame?: CatalogIconFrame | string;
}

export interface FabricLinkPulseProps {
  status: FabricLinkStatus;
  provider?: FabricLinkProviderInfo | null;
  latencyMs?: number | null;
  discoveredCount?: number | null;
  className?: string;
}

const CALIBRATION_TICKS = [24, 48, 72, 96, 184, 208, 232, 256] as const;

function resolveSignalStrength(latencyMs?: number | null): number {
  if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs) || latencyMs < 0) {
    return 4;
  }
  if (latencyMs < 300) return 4;
  if (latencyMs < 800) return 3;
  if (latencyMs < 1800) return 2;
  return 1;
}

/**
 * Setup Step 3 top compute power-on energy conduit.
 * Compact (~58px) flat precision instrument connecting FDBase Core <-> Selected Provider.
 */
export function FabricLinkPulse({
  status,
  provider,
  latencyMs,
  discoveredCount,
  className,
}: FabricLinkPulseProps) {
  const uid = useId();
  const scanGradId = `fabric-scan-${uid}`;
  const flowGradId = `fabric-flow-${uid}`;

  const signalBars = resolveSignalStrength(latencyMs);
  const formattedLatency =
    typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0
      ? `${Math.round(latencyMs)} ms`
      : null;
  const hasCount =
    typeof discoveredCount === "number" && Number.isFinite(discoveredCount) && discoveredCount > 0;

  const pinColorClass =
    status === "connected"
      ? "bg-[var(--tone-success)]"
      : status === "error"
        ? "bg-[var(--tone-danger)]"
        : "bg-[var(--tone-ink-muted)]";

  return (
    <div
      data-fabric-visual="link-pulse"
      data-status={status}
      className={toneCn(
        "relative flex h-[58px] w-full items-center gap-2.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 select-none",
        className,
      )}
    >
      {/* Left Terminal: FDBase Miniature Hardware Core + Breathing Ring */}
      <div className="relative flex h-9 w-9 shrink-0 items-center justify-center">
        <svg
          width={36}
          height={36}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          className="absolute inset-0 h-full w-full"
        >
          {(status === "connected" || status === "probing") && (
            <circle
              cx="18"
              cy="18"
              r="15.5"
              stroke={status === "connected" ? "var(--tone-success)" : "var(--tone-ink)"}
              strokeWidth="1"
              className={status === "probing" ? "fabric-pulse-ring-fast" : "fabric-pulse-ring"}
            />
          )}

          <rect
            x="3.5"
            y="3.5"
            width="29"
            height="29"
            rx="8.5"
            fill="var(--tone-bg-surface)"
            stroke={
              status === "connected"
                ? "var(--tone-success)"
                : status === "error"
                  ? "var(--tone-danger)"
                  : status === "probing"
                    ? "var(--tone-ink)"
                    : "var(--tone-border-strong)"
            }
            strokeWidth="1.1"
          />

          {status === "probing" && (
            <circle
              cx="18"
              cy="18"
              r="12.5"
              stroke="var(--tone-ink-muted)"
              strokeWidth="1"
              strokeDasharray="3 4"
              className="fabric-turbine-active"
            />
          )}

          <g stroke="var(--tone-border-strong)" strokeWidth="1" strokeLinecap="round" opacity="0.8">
            <line x1="18" y1="1" x2="18" y2="2.5" />
            <line x1="18" y1="33.5" x2="18" y2="35" />
            <line x1="1" y1="18" x2="2.5" y2="18" />
            <line x1="33.5" y1="18" x2="35" y2="18" />
          </g>
        </svg>

        <FdbaseMark size={15} tone="ink" className="relative z-10" />
      </div>

      {/* Center Stage: Dual-Rail Precision Vector Conduit + Crisp Aspect-Locked Overlays */}
      <div className="relative flex min-w-0 flex-1 items-center">
        {/* Left Socket Pin & Connected Feed Chevron */}
        <span
          className={toneCn("h-1.5 w-1.5 shrink-0 rounded-full", pinColorClass)}
          aria-hidden="true"
        />
        {status === "connected" && (
          <svg
            width={8}
            height={10}
            viewBox="0 0 8 10"
            fill="none"
            aria-hidden="true"
            className="ml-0.5 shrink-0"
          >
            <path
              d="M6.2 1.8L2.2 5L6.2 8.2"
              stroke="var(--tone-success)"
              strokeWidth="1.25"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}

        {/* Stretchable Horizontal Dual-Rail Conduit */}
        <div className="relative mx-1 flex h-[42px] min-w-0 flex-1 items-center">
          <svg
            viewBox="0 0 280 42"
            fill="none"
            aria-hidden="true"
            preserveAspectRatio="none"
            className="h-full w-full overflow-hidden"
          >
            <defs>
              <linearGradient id={scanGradId} x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="var(--tone-ink)" stopOpacity="0" />
                <stop offset="50%" stopColor="var(--tone-ink)" stopOpacity="0.95" />
                <stop offset="100%" stopColor="var(--tone-ink)" stopOpacity="0" />
              </linearGradient>
              <linearGradient id={flowGradId} x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="var(--tone-success)" stopOpacity="0.95" />
                <stop offset="55%" stopColor="var(--tone-ink)" stopOpacity="0.85" />
                <stop offset="100%" stopColor="var(--tone-success)" stopOpacity="0.55" />
              </linearGradient>
            </defs>

            {/* Fine calibration ticks along the conduit */}
            <g stroke="var(--tone-border-strong)" strokeWidth="1" opacity="0.52">
              {CALIBRATION_TICKS.map((x) => (
                <line key={x} x1={x} y1="11.5" x2={x} y2="14" vectorEffect="non-scaling-stroke" />
              ))}
            </g>

            {/* Dual hairline rails */}
            {status === "error" ? (
              <>
                <line
                  x1="0"
                  y1="17.5"
                  x2="116"
                  y2="17.5"
                  stroke="var(--tone-border-strong)"
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                />
                <line
                  x1="0"
                  y1="24.5"
                  x2="116"
                  y2="24.5"
                  stroke="var(--tone-border-strong)"
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                />
                <line
                  x1="164"
                  y1="17.5"
                  x2="280"
                  y2="17.5"
                  stroke="var(--tone-border-strong)"
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                />
                <line
                  x1="164"
                  y1="24.5"
                  x2="280"
                  y2="24.5"
                  stroke="var(--tone-border-strong)"
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                />
              </>
            ) : (
              <>
                <line
                  x1="0"
                  y1="17.5"
                  x2="280"
                  y2="17.5"
                  stroke="var(--tone-border-strong)"
                  strokeWidth="1"
                  strokeDasharray={status === "idle" ? "2 5" : undefined}
                  opacity={status === "connected" ? 0.6 : 0.85}
                  vectorEffect="non-scaling-stroke"
                />
                <line
                  x1="0"
                  y1="24.5"
                  x2="280"
                  y2="24.5"
                  stroke="var(--tone-border-strong)"
                  strokeWidth="1"
                  strokeDasharray={status === "idle" ? "2 5" : undefined}
                  opacity={status === "connected" ? 0.6 : 0.85}
                  vectorEffect="non-scaling-stroke"
                />
              </>
            )}

            {/* IDLE: subtle matrix centerline + calm standby glide */}
            {status === "idle" && (
              <>
                <line
                  x1="0"
                  y1="21"
                  x2="280"
                  y2="21"
                  stroke="var(--tone-border-strong)"
                  strokeWidth="1"
                  strokeDasharray="1.5 5.5"
                  vectorEffect="non-scaling-stroke"
                />
                <g className="fabric-idle-glide">
                  <rect
                    x="126"
                    y="19.8"
                    width="28"
                    height="2.4"
                    rx="1.2"
                    fill="var(--tone-ink-muted)"
                  />
                </g>
              </>
            )}

            {/* PROBING: bidirectional high-velocity scanning beam */}
            {status === "probing" && (
              <>
                <line
                  x1="0"
                  y1="21"
                  x2="280"
                  y2="21"
                  stroke="var(--tone-border-strong)"
                  strokeWidth="1"
                  strokeDasharray="2 4"
                  vectorEffect="non-scaling-stroke"
                />
                <g className="fabric-scan-sweep">
                  <rect
                    x="92"
                    y="16.7"
                    width="96"
                    height="1.5"
                    rx="0.75"
                    fill={`url(#${scanGradId})`}
                  />
                  <rect
                    x="108"
                    y="20.25"
                    width="64"
                    height="1.5"
                    rx="0.75"
                    fill="var(--tone-ink)"
                  />
                  <rect
                    x="92"
                    y="23.8"
                    width="96"
                    height="1.5"
                    rx="0.75"
                    fill={`url(#${scanGradId})`}
                  />
                </g>
              </>
            )}

            {/* CONNECTED: silky continuous flow stream (Provider -> FDBase Core) */}
            {status === "connected" && (
              <>
                <line
                  x1="0"
                  y1="17.5"
                  x2="280"
                  y2="17.5"
                  stroke={`url(#${flowGradId})`}
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeDasharray="8 10 2 12"
                  vectorEffect="non-scaling-stroke"
                  className="fabric-beam-flow-reverse"
                />
                <line
                  x1="0"
                  y1="24.5"
                  x2="280"
                  y2="24.5"
                  stroke="var(--tone-success)"
                  strokeWidth="1.15"
                  strokeLinecap="round"
                  strokeDasharray="4 12 10 6"
                  opacity="0.75"
                  vectorEffect="non-scaling-stroke"
                  className="fabric-beam-flow-reverse"
                />
              </>
            )}
          </svg>

          {/* Center Aspect-Locked Overlay: Probing Reticle */}
          {status === "probing" && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <svg width={20} height={20} viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <circle
                  cx="10"
                  cy="10"
                  r="7.5"
                  fill="var(--tone-bg-surface)"
                  stroke="var(--tone-ink)"
                  strokeWidth="1.1"
                  strokeDasharray="3.2 2.6"
                  className="fabric-turbine-active"
                />
                <circle
                  cx="10"
                  cy="10"
                  r="2.1"
                  fill="var(--tone-ink)"
                  className="fabric-spark-dot"
                />
              </svg>
            </div>
          )}

          {/* Center Aspect-Locked Overlay: Connected Telemetry Pill */}
          {status === "connected" && (formattedLatency || hasCount) && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <div className="inline-flex items-center gap-2 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-0.5 font-sans tone-tabular text-[length:var(--tone-text-xs)] leading-none text-[var(--tone-ink)]">
                <span className="inline-flex items-end gap-[2px]" aria-hidden="true">
                  {[1, 2, 3, 4].map((level) => (
                    <span
                      key={level}
                      style={{ height: `${3 + level * 2}px` }}
                      className={toneCn(
                        "w-[2px] rounded-[1px]",
                        level <= signalBars
                          ? "bg-[var(--tone-success)]"
                          : "bg-[var(--tone-border-strong)]",
                      )}
                    />
                  ))}
                </span>
                {formattedLatency && <span className="tone-tabular">{formattedLatency}</span>}
                {hasCount && (
                  <span className="tone-tabular text-[var(--tone-ink-muted)]">
                    · {discoveredCount}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Center Aspect-Locked Overlay: Error Disconnect Marker */}
          {status === "error" && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <svg
                width={22}
                height={22}
                viewBox="0 0 22 22"
                fill="none"
                aria-hidden="true"
                className="fabric-fault-pulse"
              >
                <circle
                  cx="11"
                  cy="11"
                  r="8.8"
                  fill="var(--tone-danger-soft)"
                  stroke="var(--tone-danger)"
                  strokeWidth="1.15"
                />
                <path
                  d="M7.8 7.8L14.2 14.2M14.2 7.8L7.8 14.2"
                  stroke="var(--tone-danger)"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                />
              </svg>
            </div>
          )}
        </div>

        {/* Right Socket Pin */}
        <span
          className={toneCn("h-1.5 w-1.5 shrink-0 rounded-full", pinColorClass)}
          aria-hidden="true"
        />
      </div>

      {/* Right Terminal: Selected Provider Node + Status Micro-Ring */}
      <div
        className="relative flex h-9 w-9 shrink-0 items-center justify-center"
        title={provider?.name}
      >
        <svg
          width={36}
          height={36}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          className="absolute inset-0 h-full w-full"
        >
          <rect
            x="3.5"
            y="3.5"
            width="29"
            height="29"
            rx="8.5"
            fill="var(--tone-bg-surface)"
            stroke={
              status === "connected"
                ? "var(--tone-success)"
                : status === "error"
                  ? "var(--tone-danger)"
                  : status === "probing"
                    ? "var(--tone-ink)"
                    : "var(--tone-border-strong)"
            }
            strokeWidth="1.1"
          />
          {status === "probing" && (
            <circle
              cx="18"
              cy="18"
              r="15.5"
              stroke="var(--tone-ink-muted)"
              strokeWidth="1"
              strokeDasharray="4 4"
              className="fabric-turbine-active"
            />
          )}
          <circle
            cx="30.5"
            cy="5.5"
            r="2.4"
            fill={
              status === "connected"
                ? "var(--tone-success)"
                : status === "error"
                  ? "var(--tone-danger)"
                  : status === "probing"
                    ? "var(--tone-ink)"
                    : "var(--tone-border-strong)"
            }
            stroke="var(--tone-bg-subtle)"
            strokeWidth="1.2"
          />
        </svg>

        {provider ? (
          <ProviderLogo
            name={provider.name}
            iconPath={provider.iconPath}
            iconTone={provider.iconTone}
            iconFrame={provider.iconFrame}
            size={17}
            className="relative z-10"
          />
        ) : (
          <svg
            width={16}
            height={16}
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
            className="relative z-10 text-[var(--tone-ink-muted)]"
          >
            <circle
              cx="8"
              cy="8"
              r="4.5"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeDasharray="2 2"
            />
            <circle cx="8" cy="8" r="1.5" fill="currentColor" />
          </svg>
        )}
      </div>
    </div>
  );
}
