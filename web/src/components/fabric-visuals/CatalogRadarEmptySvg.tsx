import { useId } from "react";

import { toneCn } from "@/lib/tone-cn";

import "./fabric-motion.css";

export interface CatalogRadarEmptySvgProps {
  size?: number;
  scanning?: boolean;
  className?: string;
}

const RADAR_DEGREE_TICKS = [
  0, 22.5, 45, 67.5, 90, 112.5, 135, 157.5, 180, 202.5, 225, 247.5, 270, 292.5, 315, 337.5,
] as const;

/**
 * 64x64px precision concentric radar sweep SVG for empty provider catalog searches.
 */
export function CatalogRadarEmptySvg({
  size = 64,
  scanning = true,
  className,
}: CatalogRadarEmptySvgProps) {
  const uid = useId();
  const sweepGradId = `fabric-catalog-sweep-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      data-fabric-visual="catalog-radar"
      data-scanning={scanning ? "true" : "false"}
      className={toneCn("shrink-0 select-none", className)}
    >
      <defs>
        <linearGradient
          id={sweepGradId}
          x1="32"
          y1="6"
          x2="54"
          y2="26"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="var(--tone-ink)" stopOpacity="0.24" />
          <stop offset="100%" stopColor="var(--tone-ink)" stopOpacity="0" />
        </linearGradient>
      </defs>

      {/* Outer calibrated dial & concentric rings */}
      <circle cx="32" cy="32" r="29" stroke="var(--tone-border-strong)" strokeWidth="1" />
      <circle
        cx="32"
        cy="32"
        r="20"
        stroke="var(--tone-border-strong)"
        strokeWidth="1"
        strokeDasharray="2 3"
        opacity="0.72"
      />
      <circle cx="32" cy="32" r="11" stroke="var(--tone-border)" strokeWidth="1" />

      {/* 16 peripheral degree notches */}
      <g stroke="var(--tone-ink-muted)" strokeLinecap="round">
        {RADAR_DEGREE_TICKS.map((deg) => {
          const major = deg % 90 === 0;
          return (
            <line
              key={deg}
              x1="32"
              y1={major ? "2.5" : "3.6"}
              x2="32"
              y2="5.6"
              strokeWidth={major ? "1.1" : "0.85"}
              opacity={major ? 0.72 : 0.35}
              transform={`rotate(${deg} 32 32)`}
            />
          );
        })}
      </g>

      {/* Precision crosshair */}
      <g stroke="var(--tone-border-strong)" strokeWidth="1" opacity="0.6">
        <line x1="8" y1="32" x2="26" y2="32" />
        <line x1="38" y1="32" x2="56" y2="32" />
        <line x1="32" y1="8" x2="32" y2="26" />
        <line x1="32" y1="38" x2="32" y2="56" />
      </g>

      {/* Gentle rotating radar scan sector */}
      <g className={scanning ? "fabric-radar-sweep" : undefined}>
        <path d="M32 32 L32 3 A29 29 0 0 1 56.5 16.5 Z" fill={`url(#${sweepGradId})`} />
        <line
          x1="32"
          y1="32"
          x2="32"
          y2="3.5"
          stroke="var(--tone-ink)"
          strokeWidth="1.2"
          strokeLinecap="round"
          opacity="0.72"
        />
      </g>

      {/* Subtle phantom signal ticks */}
      <circle
        cx="46"
        cy="20"
        r="1.4"
        fill="var(--tone-ink-muted)"
        opacity="0.45"
        className={scanning ? "fabric-spark-dot" : undefined}
      />
      <circle cx="20" cy="43" r="1.2" fill="var(--tone-ink-muted)" opacity="0.32" />

      {/* Center origin reticle */}
      {scanning && (
        <circle
          cx="32"
          cy="32"
          r="5"
          stroke="var(--tone-ink-muted)"
          strokeWidth="1"
          className="fabric-pulse-ring"
        />
      )}
      <circle
        cx="32"
        cy="32"
        r="2.4"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.2"
      />
    </svg>
  );
}
