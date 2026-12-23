import type * as React from "react";

import "@/components/fabric-visuals/fabric-motion.css";
import { toneCn } from "@/lib/tone-cn";

export const WORKSPACE_ILLUSTRATION_SCENES = [
  "hub-welcome",
  "agent-room",
  "spaces-vault",
  "tables-matrix",
  "meetings-wave",
  "projects-blueprint",
  "workflows-flow",
  "approvals-shield",
  "devstudio-blocks",
  "channels-bridge",
  "search-radar",
  "setup-hero",
] as const;

export type WorkspaceIllustrationScene = (typeof WORKSPACE_ILLUSTRATION_SCENES)[number];
export type WorkspaceIllustrationSize = "sm" | "md" | "lg";

export interface SceneIllustrationProps {
  size?: WorkspaceIllustrationSize;
  /** Enable restrained GPU-composited micro-motion (automatically static under prefers-reduced-motion). */
  animated?: boolean;
  className?: string;
}

export interface WorkspaceIllustrationProps extends SceneIllustrationProps {
  scene: WorkspaceIllustrationScene;
}

const SIZE_DIMENSIONS: Record<WorkspaceIllustrationSize, { width: number; height: number }> = {
  sm: { width: 120, height: 80 },
  md: { width: 180, height: 120 },
  lg: { width: 240, height: 160 },
};

function IllustrationCanvas({
  scene,
  size = "md",
  animated = true,
  className,
  children,
}: {
  scene: WorkspaceIllustrationScene;
  size?: WorkspaceIllustrationSize;
  animated?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const { width, height } = SIZE_DIMENSIONS[size];
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={width}
      height={height}
      viewBox="0 0 240 160"
      fill="none"
      aria-hidden="true"
      data-workspace-illustration={scene}
      data-size={size}
      data-animated={animated ? "true" : "false"}
      className={toneCn("shrink-0 select-none", className)}
    >
      {/* Unified Swiss architectural drafting registration marks */}
      <g stroke="var(--tone-border)" strokeWidth="1" strokeLinecap="round" opacity="0.72">
        <path d="M16 24V16H24" />
        <path d="M216 16H224V24" />
        <path d="M16 136V144H24" />
        <path d="M216 144H224V136" />
        <line x1="28" y1="138" x2="212" y2="138" strokeDasharray="2 5" opacity="0.65" />
      </g>
      {children}
    </svg>
  );
}

/**
 * 1. Hub Welcome — AI conversation star-core workbench.
 */
export function HubWelcomeIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  return (
    <IllustrationCanvas scene="hub-welcome" size={size} animated={animated} className={className}>
      {/* Background workspace sheet */}
      <rect
        x="46"
        y="26"
        width="148"
        height="98"
        rx="10"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border)"
        strokeWidth="1.2"
      />
      {/* Concentric orbital guide */}
      <circle
        cx="120"
        cy="68"
        r="34"
        stroke="var(--tone-border-strong)"
        strokeWidth="1"
        strokeDasharray="2.5 4"
      />
      <circle
        cx="120"
        cy="68"
        r="22"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.2"
      />
      {/* Precision 4-point AI star core */}
      <path
        d="M120 52.5C121.3 61.2 126.8 66.7 135.5 68C126.8 69.3 121.3 74.8 120 83.5C118.7 74.8 113.2 69.3 104.5 68C113.2 66.7 118.7 61.2 120 52.5Z"
        fill="var(--tone-accent-solid)"
        className={animated ? "fdb-illus-breathe" : undefined}
      />
      {/* Left & right dialogue chips */}
      <g className={animated ? "fdb-illus-float" : undefined}>
        <rect
          x="32"
          y="42"
          width="54"
          height="24"
          rx="6"
          fill="var(--tone-bg-surface)"
          stroke="var(--tone-border-strong)"
          strokeWidth="1.2"
        />
        <line
          x1="42"
          y1="51"
          x2="72"
          y2="51"
          stroke="var(--tone-ink-secondary)"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <line
          x1="42"
          y1="57"
          x2="62"
          y2="57"
          stroke="var(--tone-ink-muted)"
          strokeWidth="1.2"
          strokeLinecap="round"
        />
      </g>
      <g
        className={animated ? "fdb-illus-float" : undefined}
        style={animated ? { animationDelay: "1.1s" } : undefined}
      >
        <rect
          x="154"
          y="74"
          width="54"
          height="24"
          rx="6"
          fill="var(--tone-bg-surface)"
          stroke="var(--tone-border-strong)"
          strokeWidth="1.2"
        />
        <line
          x1="164"
          y1="83"
          x2="196"
          y2="83"
          stroke="var(--tone-ink)"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <line
          x1="164"
          y1="89"
          x2="184"
          y2="89"
          stroke="var(--tone-ink-muted)"
          strokeWidth="1.2"
          strokeLinecap="round"
        />
      </g>
      {/* Bottom prompt bar */}
      <rect
        x="64"
        y="108"
        width="112"
        height="16"
        rx="8"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.2"
      />
      <line
        x1="76"
        y1="116"
        x2="128"
        y2="116"
        stroke="var(--tone-ink-muted)"
        strokeWidth="1.3"
        strokeLinecap="round"
        className={animated ? "fdb-illus-draw" : undefined}
      />
      <circle cx="166" cy="116" r="3" fill="var(--tone-accent-solid)" />
    </IllustrationCanvas>
  );
}

/**
 * 2. Agent Room — Multi-agent roundtable collaboration orbit.
 */
export function AgentRoomIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  return (
    <IllustrationCanvas scene="agent-room" size={size} animated={animated} className={className}>
      {/* Outer calibrated orbit */}
      <circle
        cx="120"
        cy="80"
        r="48"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.15"
        strokeDasharray="3 4"
      />
      <circle
        cx="120"
        cy="80"
        r="32"
        stroke="var(--tone-border)"
        strokeWidth="1"
        fill="var(--tone-bg-subtle)"
      />
      {/* Coordination spokes */}
      <g
        stroke="var(--tone-ink-muted)"
        strokeWidth="1.15"
        strokeDasharray="4 6"
        className={animated ? "fdb-illus-dash-flow" : undefined}
      >
        <line x1="120" y1="32" x2="120" y2="62" />
        <line x1="168" y1="80" x2="138" y2="80" />
        <line x1="120" y1="128" x2="120" y2="98" />
        <line x1="72" y1="80" x2="102" y2="80" />
      </g>
      {/* Slow rotating orbital marker */}
      <g className={animated ? "fdb-illus-orbit-slow" : undefined}>
        <circle cx="154" cy="46" r="2.5" fill="var(--tone-accent-solid)" />
      </g>
      {/* Central roundtable consensus core */}
      <circle
        cx="120"
        cy="80"
        r="16"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.4"
      />
      <polygon
        points="120,71 127.8,75.5 127.8,84.5 120,89 112.2,84.5 112.2,75.5"
        fill="var(--tone-accent-soft)"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.3"
      />
      <circle
        cx="120"
        cy="80"
        r="2.4"
        fill="var(--tone-accent-solid)"
        className={animated ? "fdb-illus-breathe" : undefined}
      />
      {/* 4 Satellite Agent Nodes */}
      {[
        { cx: 120, cy: 32, active: true },
        { cx: 168, cy: 80, active: false },
        { cx: 120, cy: 128, active: false },
        { cx: 72, cy: 80, active: false },
      ].map((node, idx) => (
        <g key={idx}>
          <circle
            cx={node.cx}
            cy={node.cy}
            r="10"
            fill="var(--tone-bg-surface)"
            stroke={node.active ? "var(--tone-accent-solid)" : "var(--tone-border-strong)"}
            strokeWidth="1.25"
          />
          <circle
            cx={node.cx}
            cy={node.cy}
            r="3"
            fill={node.active ? "var(--tone-accent-solid)" : "var(--tone-ink-secondary)"}
          />
        </g>
      ))}
    </IllustrationCanvas>
  );
}

/**
 * 3. Spaces Vault — Tiered secure file & knowledge vault.
 */
export function SpacesVaultIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  return (
    <IllustrationCanvas scene="spaces-vault" size={size} animated={animated} className={className}>
      {/* Back depth strata */}
      <path
        d="M62 46h42l8 10h66a8 8 0 0 1 8 8v54a8 8 0 0 1-8 8H62a8 8 0 0 1-8-8V54a8 8 0 0 1 8-8Z"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.25"
      />
      {/* Middle document sheet */}
      <rect
        x="68"
        y="36"
        width="96"
        height="54"
        rx="6"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.2"
        className={animated ? "fdb-illus-float" : undefined}
      />
      <line
        x1="82"
        y1="49"
        x2="130"
        y2="49"
        stroke="var(--tone-ink-secondary)"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      <line
        x1="82"
        y1="57"
        x2="114"
        y2="57"
        stroke="var(--tone-ink-muted)"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
      {/* Front vault face */}
      <rect
        x="50"
        y="64"
        width="140"
        height="62"
        rx="8"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.35"
      />
      {/* Recessed security divider */}
      <line x1="50" y1="84" x2="190" y2="84" stroke="var(--tone-border)" strokeWidth="1" />
      <circle cx="64" cy="74" r="2.2" fill="var(--tone-ink-muted)" />
      <circle cx="74" cy="74" r="2.2" fill="var(--tone-border-strong)" />
      {/* Precision Cobalt vault keyway badge */}
      <rect
        x="104"
        y="92"
        width="32"
        height="24"
        rx="6"
        fill="var(--tone-accent-soft)"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.25"
      />
      <circle
        cx="120"
        cy="102"
        r="2.6"
        fill="var(--tone-accent-solid)"
        className={animated ? "fdb-illus-breathe" : undefined}
      />
      <line
        x1="120"
        y1="104.5"
        x2="120"
        y2="110"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </IllustrationCanvas>
  );
}

/**
 * 4. Tables Matrix — Multi-dimensional data matrix & formula linkage.
 */
export function TablesMatrixIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  return (
    <IllustrationCanvas scene="tables-matrix" size={size} animated={animated} className={className}>
      {/* Main architectural data grid */}
      <rect
        x="42"
        y="30"
        width="156"
        height="96"
        rx="8"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.3"
      />
      {/* Header band */}
      <path d="M42 38a8 8 0 0 1 8-8h140a8 8 0 0 1 8 8v16H42V38Z" fill="var(--tone-bg-subtle)" />
      <line x1="42" y1="54" x2="198" y2="54" stroke="var(--tone-border-strong)" strokeWidth="1.1" />
      <line x1="42" y1="78" x2="198" y2="78" stroke="var(--tone-border)" strokeWidth="1" />
      <line x1="42" y1="102" x2="198" y2="102" stroke="var(--tone-border)" strokeWidth="1" />
      <line x1="94" y1="30" x2="94" y2="126" stroke="var(--tone-border)" strokeWidth="1" />
      <line x1="146" y1="30" x2="146" y2="126" stroke="var(--tone-border)" strokeWidth="1" />

      {/* Column headers */}
      <line
        x1="54"
        y1="42"
        x2="80"
        y2="42"
        stroke="var(--tone-ink)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <line
        x1="106"
        y1="42"
        x2="132"
        y2="42"
        stroke="var(--tone-ink-secondary)"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <line
        x1="158"
        y1="42"
        x2="184"
        y2="42"
        stroke="var(--tone-ink-secondary)"
        strokeWidth="1.4"
        strokeLinecap="round"
      />

      {/* Data rows */}
      <line
        x1="54"
        y1="66"
        x2="82"
        y2="66"
        stroke="var(--tone-ink-muted)"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <line
        x1="106"
        y1="90"
        x2="134"
        y2="90"
        stroke="var(--tone-ink-muted)"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <line
        x1="54"
        y1="114"
        x2="76"
        y2="114"
        stroke="var(--tone-ink-muted)"
        strokeWidth="1.3"
        strokeLinecap="round"
      />

      {/* Source & computed formula cells */}
      <rect
        x="98"
        y="58"
        width="44"
        height="16"
        rx="4"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-ink-secondary)"
        strokeWidth="1.1"
      />
      <rect
        x="150"
        y="106"
        width="44"
        height="16"
        rx="4"
        fill="var(--tone-accent-soft)"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.3"
      />
      {/* Formula linkage spline */}
      <path
        d="M142 66 C168 66, 172 84, 172 104"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeDasharray="4 4"
        className={animated ? "fdb-illus-dash-flow" : undefined}
      />
      <circle
        cx="172"
        cy="114"
        r="2.6"
        fill="var(--tone-accent-solid)"
        className={animated ? "fdb-illus-breathe" : undefined}
      />
    </IllustrationCanvas>
  );
}

/**
 * 5. Meetings Wave — Dual-track acoustic waveform & minutes distillation.
 */
export function MeetingsWaveIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  const waveBars = [
    { x: 44, h: 16, delay: 0 },
    { x: 54, h: 30, delay: 160 },
    { x: 64, h: 46, delay: 320, accent: true },
    { x: 74, h: 24, delay: 480 },
    { x: 84, h: 38, delay: 640 },
    { x: 94, h: 18, delay: 800 },
  ];

  return (
    <IllustrationCanvas scene="meetings-wave" size={size} animated={animated} className={className}>
      {/* Acoustic baseline */}
      <line
        x1="36"
        y1="80"
        x2="104"
        y2="80"
        stroke="var(--tone-border-strong)"
        strokeWidth="1"
        strokeDasharray="2 3"
      />
      {/* Calibrated dual-track acoustic bars */}
      {waveBars.map((bar) => (
        <rect
          key={bar.x}
          x={bar.x}
          y={80 - bar.h / 2}
          width="4.5"
          height={bar.h}
          rx="2.25"
          fill={bar.accent ? "var(--tone-accent-solid)" : "var(--tone-ink)"}
          opacity={bar.accent ? 1 : 0.78}
          className={animated ? "fdb-illus-wave-bar" : undefined}
          style={animated ? { animationDelay: `${bar.delay}ms` } : undefined}
        />
      ))}
      {/* Distillation bridge chevron */}
      <path
        d="M110 80h18m-5-5 5 5-5 5"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Distilled minutes & action items sheet */}
      <rect
        x="136"
        y="36"
        width="68"
        height="88"
        rx="8"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.25"
      />
      <line
        x1="148"
        y1="52"
        x2="188"
        y2="52"
        stroke="var(--tone-ink)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle cx="150" cy="70" r="2.2" fill="var(--tone-accent-solid)" />
      <line
        x1="158"
        y1="70"
        x2="190"
        y2="70"
        stroke="var(--tone-ink-secondary)"
        strokeWidth="1.3"
        strokeLinecap="round"
        className={animated ? "fdb-illus-draw" : undefined}
      />
      <circle cx="150" cy="86" r="2.2" fill="var(--tone-ink-muted)" />
      <line
        x1="158"
        y1="86"
        x2="184"
        y2="86"
        stroke="var(--tone-ink-muted)"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <circle cx="150" cy="102" r="2.2" fill="var(--tone-ink-muted)" />
      <line
        x1="158"
        y1="102"
        x2="178"
        y2="102"
        stroke="var(--tone-ink-muted)"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </IllustrationCanvas>
  );
}

/**
 * 6. Projects Blueprint — Project blueprint & milestone axis.
 */
export function ProjectsBlueprintIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  return (
    <IllustrationCanvas
      scene="projects-blueprint"
      size={size}
      animated={animated}
      className={className}
    >
      {/* Blueprint drafting frame */}
      <rect
        x="38"
        y="30"
        width="164"
        height="96"
        rx="8"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.2"
      />
      {/* Vertical milestone gridlines */}
      <g stroke="var(--tone-border)" strokeWidth="1" strokeDasharray="2 4">
        <line x1="84" y1="30" x2="84" y2="126" />
        <line x1="130" y1="30" x2="130" y2="126" />
        <line x1="174" y1="30" x2="174" y2="126" />
      </g>
      {/* Current milestone cursor axis */}
      <line
        x1="130"
        y1="34"
        x2="130"
        y2="122"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.2"
        opacity="0.65"
      />
      {/* Gantt execution tracks */}
      <rect
        x="52"
        y="48"
        width="64"
        height="12"
        rx="4"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.25"
      />
      <rect
        x="88"
        y="72"
        width="74"
        height="12"
        rx="4"
        fill="var(--tone-accent-soft)"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.3"
      />
      <rect
        x="118"
        y="96"
        width="64"
        height="12"
        rx="4"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.2"
      />
      {/* Precision diamond milestones */}
      <polygon
        points="130,38 135,43 130,48 125,43"
        fill="var(--tone-accent-solid)"
        className={animated ? "fdb-illus-breathe" : undefined}
      />
      <polygon
        points="174,73 179,78 174,83 169,78"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.25"
      />
    </IllustrationCanvas>
  );
}

/**
 * 7. Workflows Flow — Automation node graph & approval vein.
 */
export function WorkflowsFlowIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  return (
    <IllustrationCanvas
      scene="workflows-flow"
      size={size}
      animated={animated}
      className={className}
    >
      {/* Orthogonal flow veins */}
      <path
        d="M66 80H94C102 80 102 52 112 52H128"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      <path
        d="M66 80H94C102 80 102 108 112 108H128"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      <path
        d="M156 52H168C176 52 176 80 184 80H194"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      <path
        d="M156 108H168C176 108 176 80 184 80H194"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      {/* Active Cobalt signal flow overlay */}
      <path
        d="M66 80H94C102 80 102 52 112 52H168C176 52 176 80 184 80H194"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeDasharray="6 8"
        className={animated ? "fdb-illus-dash-flow" : undefined}
      />
      {/* Trigger Node */}
      <rect
        x="34"
        y="66"
        width="32"
        height="28"
        rx="7"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.35"
      />
      <polygon points="47,74 56,80 47,86" fill="var(--tone-ink)" />
      {/* Upper Active Processor Node */}
      <rect
        x="124"
        y="38"
        width="32"
        height="28"
        rx="7"
        fill="var(--tone-accent-soft)"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.35"
      />
      <circle
        cx="140"
        cy="52"
        r="4"
        fill="var(--tone-accent-solid)"
        className={animated ? "fdb-illus-breathe" : undefined}
      />
      {/* Lower HITL Gate Node */}
      <rect
        x="124"
        y="94"
        width="32"
        height="28"
        rx="7"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.25"
      />
      <path
        d="M135 108h10M140 103v10"
        stroke="var(--tone-ink-secondary)"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      {/* Terminal Output Node */}
      <circle
        cx="198"
        cy="80"
        r="10"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.35"
      />
      <path
        d="M194.2 80.2 196.8 82.8 202.2 77.2"
        stroke="var(--tone-success)"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IllustrationCanvas>
  );
}

/**
 * 8. Approvals Shield — HITL human governance trust shield.
 */
export function ApprovalsShieldIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  return (
    <IllustrationCanvas
      scene="approvals-shield"
      size={size}
      animated={animated}
      className={className}
    >
      {/* Concentric governance calibration rings */}
      <circle
        cx="120"
        cy="78"
        r="52"
        stroke="var(--tone-border)"
        strokeWidth="1"
        strokeDasharray="3 5"
      />
      <circle
        cx="120"
        cy="78"
        r="38"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1"
      />
      {/* Outer architectural shield */}
      <path
        d="M120 34 156 48v28c0 24.5-15.4 42.6-36 50-20.6-7.4-36-25.5-36-50V48l36-14Z"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      {/* Inner recessed shield contour */}
      <path
        d="M120 43 147 53.5v21.5c0 18.8-11.4 33-27 39.2-15.6-6.2-27-20.4-27-39.2V53.5L120 43Z"
        fill="var(--tone-accent-soft)"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.15"
        strokeLinejoin="round"
      />
      {/* Precision verified check stroke */}
      <path
        d="M107.5 78.5 116 87 133.5 68.5"
        stroke="var(--tone-accent-solid)"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={animated ? "fdb-illus-draw" : undefined}
      />
      {/* Side audit tick bars */}
      <g stroke="var(--tone-border-strong)" strokeWidth="1.2" strokeLinecap="round">
        <line x1="50" y1="68" x2="66" y2="68" />
        <line x1="56" y1="78" x2="66" y2="78" />
        <line x1="174" y1="68" x2="190" y2="68" />
        <line x1="174" y1="78" x2="184" y2="78" />
      </g>
    </IllustrationCanvas>
  );
}

/**
 * 9. DevStudio Blocks — Modular plugin & sandbox blocks.
 */
export function DevstudioBlocksIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  return (
    <IllustrationCanvas
      scene="devstudio-blocks"
      size={size}
      animated={animated}
      className={className}
    >
      {/* Sandboxed baseplate */}
      <rect
        x="44"
        y="46"
        width="152"
        height="80"
        rx="9"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.2"
        strokeDasharray="4 3"
      />
      {/* Docked Module 1 (Code/MCP) */}
      <rect
        x="58"
        y="62"
        width="54"
        height="48"
        rx="6"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.3"
      />
      <polyline
        points="74,80 68,86 74,92"
        stroke="var(--tone-ink-secondary)"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <polyline
        points="96,80 102,86 96,92"
        stroke="var(--tone-ink-secondary)"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <line
        x1="87"
        y1="78"
        x2="83"
        y2="94"
        stroke="var(--tone-ink-muted)"
        strokeWidth="1.3"
        strokeLinecap="round"
      />

      {/* Docked Module 2 (Runtime Block) */}
      <rect
        x="126"
        y="74"
        width="56"
        height="36"
        rx="6"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.25"
      />
      <line
        x1="138"
        y1="88"
        x2="170"
        y2="88"
        stroke="var(--tone-ink-muted)"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <line
        x1="138"
        y1="96"
        x2="158"
        y2="96"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.3"
        strokeLinecap="round"
      />

      {/* Floating Active Cobalt Plugin Module docking in */}
      <g className={animated ? "fdb-illus-float" : undefined}>
        <rect
          x="126"
          y="28"
          width="56"
          height="34"
          rx="6"
          fill="var(--tone-accent-soft)"
          stroke="var(--tone-accent-solid)"
          strokeWidth="1.35"
        />
        <circle cx="140" cy="45" r="3" fill="var(--tone-accent-solid)" />
        <line
          x1="149"
          y1="45"
          x2="170"
          y2="45"
          stroke="var(--tone-accent-solid)"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </g>
      {/* Connector pin between modules */}
      <line
        x1="112"
        y1="88"
        x2="126"
        y2="88"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </IllustrationCanvas>
  );
}

/**
 * 10. Channels Bridge — 7-channel encrypted reverse tunnel bridge.
 */
export function ChannelsBridgeIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  const channelYs = [36, 50, 64, 78, 92, 106, 120];

  return (
    <IllustrationCanvas
      scene="channels-bridge"
      size={size}
      animated={animated}
      className={className}
    >
      {/* 7 IM channel pins on the left */}
      {channelYs.map((y, idx) => (
        <g key={y}>
          <circle
            cx="46"
            cy={y}
            r="3"
            fill={idx === 3 ? "var(--tone-accent-solid)" : "var(--tone-bg-surface)"}
            stroke={idx === 3 ? "var(--tone-accent-solid)" : "var(--tone-ink-secondary)"}
            strokeWidth="1.2"
          />
          <path
            d={`M50 ${y} C72 ${y}, 74 78, 96 78`}
            stroke={idx === 3 ? "var(--tone-accent-solid)" : "var(--tone-border-strong)"}
            strokeWidth={idx === 3 ? "1.45" : "1"}
          />
        </g>
      ))}
      {/* Encrypted Reverse Tunnel Conduit */}
      <line
        x1="96"
        y1="78"
        x2="164"
        y2="78"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.6"
        strokeDasharray="6 6"
        className={animated ? "fdb-illus-dash-flow" : undefined}
      />
      {/* Central Tunnel Lock Keystone */}
      <rect
        x="108"
        y="60"
        width="34"
        height="36"
        rx="8"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.35"
      />
      <path
        d="M119.5 76v-4.2a5.5 5.5 0 0 1 11 0V76"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
      <rect x="117.5" y="76" width="15" height="10.5" rx="2.5" fill="var(--tone-accent-solid)" />
      {/* Right FDBase Core Receiver Bus */}
      <rect
        x="164"
        y="54"
        width="36"
        height="48"
        rx="8"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.3"
      />
      <circle
        cx="182"
        cy="78"
        r="7"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.3"
      />
      <circle
        cx="182"
        cy="78"
        r="2.4"
        fill="var(--tone-success)"
        className={animated ? "fdb-illus-breathe" : undefined}
      />
    </IllustrationCanvas>
  );
}

/**
 * 11. Search Radar — Hybrid vector & bilingual semantic retrieval radar.
 */
export function SearchRadarIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  return (
    <IllustrationCanvas scene="search-radar" size={size} animated={animated} className={className}>
      {/* Vector coordinate rings */}
      <circle cx="120" cy="80" r="52" stroke="var(--tone-border-strong)" strokeWidth="1.15" />
      <circle
        cx="120"
        cy="80"
        r="35"
        stroke="var(--tone-border-strong)"
        strokeWidth="1"
        strokeDasharray="2.5 4"
      />
      <circle
        cx="120"
        cy="80"
        r="18"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border)"
        strokeWidth="1"
      />
      {/* Coordinate axes */}
      <g stroke="var(--tone-border)" strokeWidth="1">
        <line x1="60" y1="80" x2="180" y2="80" />
        <line x1="120" y1="22" x2="120" y2="138" />
      </g>
      {/* Slow rotating scan reticle */}
      <g className={animated ? "fdb-illus-orbit-slow" : undefined}>
        <line
          x1="120"
          y1="80"
          x2="156"
          y2="44"
          stroke="var(--tone-accent-solid)"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <circle cx="156" cy="44" r="2.2" fill="var(--tone-accent-solid)" />
      </g>
      {/* Semantic cluster matches */}
      <circle cx="94" cy="60" r="3" fill="var(--tone-ink-muted)" />
      <circle cx="144" cy="102" r="2.6" fill="var(--tone-ink-muted)" />
      <line
        x1="94"
        y1="60"
        x2="120"
        y2="80"
        stroke="var(--tone-border-strong)"
        strokeWidth="1"
        strokeDasharray="2 3"
      />
      {/* Locked high-relevance hit */}
      <circle
        cx="148"
        cy="66"
        r="7"
        fill="var(--tone-accent-soft)"
        stroke="var(--tone-accent-solid)"
        strokeWidth="1.2"
        className={animated ? "fdb-illus-breathe" : undefined}
      />
      <circle cx="148" cy="66" r="2.8" fill="var(--tone-accent-solid)" />
      {/* Center origin reticle */}
      <circle
        cx="120"
        cy="80"
        r="4"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-ink)"
        strokeWidth="1.4"
      />
    </IllustrationCanvas>
  );
}

/**
 * 12. Setup Hero — Minimal architectural FDBase OS launch visual.
 */
export function SetupHeroIllustration({
  size = "md",
  animated = true,
  className,
}: SceneIllustrationProps) {
  return (
    <IllustrationCanvas scene="setup-hero" size={size} animated={animated} className={className}>
      {/* Calibrated isometric datum grid */}
      <polygon
        points="120,104 196,126 120,144 44,126"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.1"
      />
      <line x1="82" y1="115" x2="158" y2="135" stroke="var(--tone-border)" strokeWidth="1" />
      <line x1="158" y1="115" x2="82" y2="135" stroke="var(--tone-border)" strokeWidth="1" />

      {/* Outer orbital halo */}
      <ellipse
        cx="120"
        cy="78"
        rx="68"
        ry="24"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.1"
        strokeDasharray="3 5"
      />

      {/* Architectural Concentric Monolith echoing FdbaseMark */}
      <g className={animated ? "fdb-illus-float" : undefined}>
        <rect
          x="84"
          y="28"
          width="72"
          height="72"
          rx="16"
          fill="var(--tone-bg-surface)"
          stroke="var(--tone-ink)"
          strokeWidth="1.5"
        />
        <path
          d="M96 44a8 8 0 0 1 8-8h32a8 8 0 0 1 8 8v12h-12a24 24 0 0 0-24 24v12H104a8 8 0 0 1-8-8V44Z"
          fill="var(--tone-ink)"
        />
        <path
          d="M116 80a16 16 0 0 1 16-16h12v20a8 8 0 0 1-8 8h-20V80Z"
          fill="var(--tone-accent-solid)"
          className={animated ? "fdb-illus-breathe" : undefined}
        />
      </g>

      {/* Subtle vertical elevation rails */}
      <line
        x1="60"
        y1="44"
        x2="60"
        y2="112"
        stroke="var(--tone-border-strong)"
        strokeWidth="1"
        strokeDasharray="2 4"
      />
      <line
        x1="180"
        y1="44"
        x2="180"
        y2="112"
        stroke="var(--tone-border-strong)"
        strokeWidth="1"
        strokeDasharray="2 4"
      />
    </IllustrationCanvas>
  );
}

const SCENE_RENDERERS: Record<
  WorkspaceIllustrationScene,
  React.ComponentType<SceneIllustrationProps>
> = {
  "hub-welcome": HubWelcomeIllustration,
  "agent-room": AgentRoomIllustration,
  "spaces-vault": SpacesVaultIllustration,
  "tables-matrix": TablesMatrixIllustration,
  "meetings-wave": MeetingsWaveIllustration,
  "projects-blueprint": ProjectsBlueprintIllustration,
  "workflows-flow": WorkflowsFlowIllustration,
  "approvals-shield": ApprovalsShieldIllustration,
  "devstudio-blocks": DevstudioBlocksIllustration,
  "channels-bridge": ChannelsBridgeIllustration,
  "search-radar": SearchRadarIllustration,
  "setup-hero": SetupHeroIllustration,
};

/**
 * Unified 12-scene architectural linear-geometric illustration dispatcher.
 * Views can either use `<WorkspaceIllustration scene="..." />` or import individual
 * scene components directly (e.g. `HubWelcomeIllustration`) for optimal tree-shaking.
 */
export function WorkspaceIllustration({
  scene,
  size = "md",
  animated = true,
  className,
}: WorkspaceIllustrationProps) {
  const Renderer = SCENE_RENDERERS[scene];
  return <Renderer size={size} animated={animated} className={className} />;
}
