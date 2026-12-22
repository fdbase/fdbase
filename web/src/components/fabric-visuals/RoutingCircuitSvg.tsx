import { toneCn } from "@/lib/tone-cn";

import "./fabric-motion.css";

export interface RoutingCircuitNode {
  id: string;
  label: string;
  provider?: string;
  healthy?: boolean;
}

export interface RoutingCircuitSvgProps {
  intentLabel: string;
  primary: RoutingCircuitNode;
  fallbacks?: ReadonlyArray<RoutingCircuitNode>;
  active?: boolean;
  className?: string;
}

const MAX_VISIBLE_FALLBACKS = 2;

function CircuitWire({ variant, active }: { variant: "primary" | "fallback"; active: boolean }) {
  const isPrimary = variant === "primary";
  return (
    <svg
      width={isPrimary ? 44 : 34}
      height={16}
      viewBox={isPrimary ? "0 0 44 16" : "0 0 34 16"}
      fill="none"
      aria-hidden="true"
      className="shrink-0 overflow-visible"
    >
      {/* Left solder pad */}
      <circle
        cx="2.5"
        cy="8"
        r="1.8"
        fill={isPrimary ? "var(--tone-ink)" : "var(--tone-border-strong)"}
      />

      {isPrimary ? (
        <>
          {/* Solid primary signal bus */}
          <line
            x1="4"
            y1="8"
            x2="39"
            y2="8"
            stroke="var(--tone-border-strong)"
            strokeWidth="1.25"
          />
          {/* Flowing current highlight */}
          <line
            x1="4"
            y1="8"
            x2="38"
            y2="8"
            stroke="var(--tone-ink)"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeDasharray="6 10 2 14"
            className={active ? "fabric-beam-flow-slow" : undefined}
          />
          <path
            d="M36 5.4L40.2 8L36 10.6"
            stroke="var(--tone-ink)"
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <>
          {/* Dashed failover branch */}
          <line
            x1="4"
            y1="8"
            x2="29"
            y2="8"
            stroke="var(--tone-ink-muted)"
            strokeWidth="1.1"
            strokeDasharray="2.5 3"
            opacity="0.72"
          />
          <path
            d="M26.5 5.6L30.4 8L26.5 10.4"
            stroke="var(--tone-ink-muted)"
            strokeWidth="1.1"
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity="0.78"
          />
        </>
      )}
    </svg>
  );
}

/**
 * Ultra-slim (~38px) precision signal circuit showing Primary + Failover routing topology:
 * [Intent] ━━stream━━▶ [Primary Model] ┈┈failover┈┈▶ [Fallback 1] ┈┈▶ [Fallback 2]
 */
export function RoutingCircuitSvg({
  intentLabel,
  primary,
  fallbacks = [],
  active = true,
  className,
}: RoutingCircuitSvgProps) {
  const visibleFallbacks = fallbacks.slice(0, MAX_VISIBLE_FALLBACKS);
  const extraFallbacks = Math.max(0, fallbacks.length - visibleFallbacks.length);

  return (
    <div
      data-fabric-visual="routing-circuit"
      data-fallback-count={fallbacks.length}
      className={toneCn(
        "flex h-10 w-full items-center gap-1 overflow-x-auto rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 select-none",
        className,
      )}
    >
      {/* Intent Origin Node */}
      <span
        title={intentLabel}
        className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] px-2 text-[length:var(--tone-text-xs)] leading-none font-medium text-[var(--tone-ink)]"
      >
        <svg width={10} height={10} viewBox="0 0 10 10" fill="none" aria-hidden="true">
          <rect
            x="1.25"
            y="1.25"
            width="7.5"
            height="7.5"
            rx="2"
            stroke="var(--tone-ink)"
            strokeWidth="1.1"
          />
          <circle cx="5" cy="5" r="1.4" fill="var(--tone-ink)" />
        </svg>
        <span className="max-w-[96px] truncate">{intentLabel}</span>
      </span>

      <CircuitWire variant="primary" active={active} />

      {/* Primary Model Node */}
      <span
        title={primary.provider ? `${primary.provider} / ${primary.label}` : primary.label}
        className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] px-2 font-mono text-[length:var(--tone-text-xs)] leading-none text-[var(--tone-ink)]"
      >
        <span
          aria-hidden="true"
          className={toneCn(
            "h-1.5 w-1.5 shrink-0 rounded-full",
            primary.healthy === false
              ? "bg-[var(--tone-danger)]"
              : "bg-[var(--tone-success)] fabric-spark-dot",
          )}
        />
        <span className="max-w-[148px] truncate font-medium">{primary.label}</span>
      </span>

      {/* Failover Branch Nodes */}
      {visibleFallbacks.map((hop, idx) => (
        <div key={`${hop.id}-${idx}`} className="inline-flex shrink-0 items-center gap-1">
          <CircuitWire variant="fallback" active={false} />
          <span
            title={hop.provider ? `${hop.provider} / ${hop.label}` : hop.label}
            className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2 font-mono text-[length:var(--tone-text-xs)] leading-none text-[var(--tone-ink-secondary)]"
          >
            <span
              aria-hidden="true"
              className={toneCn(
                "h-1.5 w-1.5 shrink-0 rounded-full",
                hop.healthy === false ? "bg-[var(--tone-danger)]" : "bg-[var(--tone-ink-faint)]",
              )}
            />
            <span className="max-w-[128px] truncate">{hop.label}</span>
          </span>
        </div>
      ))}

      {extraFallbacks > 0 && (
        <div className="inline-flex shrink-0 items-center gap-1">
          <CircuitWire variant="fallback" active={false} />
          <span className="inline-flex h-6 shrink-0 items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-1.5 font-sans tone-tabular text-[length:var(--tone-text-xs)] leading-none text-[var(--tone-ink-muted)]">
            +{extraFallbacks}
          </span>
        </div>
      )}
    </div>
  );
}
