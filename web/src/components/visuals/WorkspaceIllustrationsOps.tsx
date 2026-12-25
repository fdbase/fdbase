import { IllustrationCanvas, type SceneIllustrationProps } from "./WorkspaceIllustrations";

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
