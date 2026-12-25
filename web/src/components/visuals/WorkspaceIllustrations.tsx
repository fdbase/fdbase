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

export function IllustrationCanvas({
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

import {
  ApprovalsShieldIllustration,
  ChannelsBridgeIllustration,
  DevstudioBlocksIllustration,
  SearchRadarIllustration,
  SetupHeroIllustration,
  WorkflowsFlowIllustration,
} from "./WorkspaceIllustrationsOps";
export {
  ApprovalsShieldIllustration,
  ChannelsBridgeIllustration,
  DevstudioBlocksIllustration,
  SearchRadarIllustration,
  SetupHeroIllustration,
  WorkflowsFlowIllustration,
};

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

export function WorkspaceIllustration({
  scene,
  size = "md",
  animated = true,
  className,
}: WorkspaceIllustrationProps) {
  const Renderer = SCENE_RENDERERS[scene];
  return <Renderer size={size} animated={animated} className={className} />;
}
