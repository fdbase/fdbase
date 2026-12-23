import type { SiteCopy } from "../content";

interface ArchitectureDiagramProps {
  copy: SiteCopy["architectureSection"]["diagram"];
}

/**
 * Pure SVG layered architecture diagram strictly using Tone UI semantic CSS variables.
 * Automatically adapts to Light and Dark themes with zero hardcoded colors.
 */
export function ArchitectureDiagram({ copy }: ArchitectureDiagramProps) {
  return (
    <div className="tone-card overflow-hidden p-4 sm:p-6">
      <div className="overflow-x-auto">
        <svg
          viewBox="0 0 960 540"
          role="img"
          aria-label={copy.midLayerTitle}
          className="h-auto w-full min-w-[680px]"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
        >
          {/* Tier 3: Clients & Channels */}
          <rect
            x="16"
            y="16"
            width="928"
            height="122"
            rx="14"
            fill="var(--tone-bg-subtle)"
            stroke="var(--tone-border)"
            strokeWidth="1"
          />
          <text
            x="36"
            y="44"
            fill="var(--tone-ink)"
            fontSize="14"
            fontWeight="600"
            fontFamily="var(--tone-font-display)"
          >
            {copy.topLayerTitle}
          </text>

          {copy.topNodes.map((node, i) => {
            const x = 36 + i * 224;
            return (
              <g key={node.title}>
                <rect
                  x={x}
                  y="60"
                  width="208"
                  height="62"
                  rx="10"
                  fill="var(--tone-bg-surface)"
                  stroke="var(--tone-border)"
                  strokeWidth="1"
                />
                <text
                  x={x + 14}
                  y="85"
                  fill="var(--tone-ink)"
                  fontSize="13"
                  fontWeight="600"
                  fontFamily="var(--tone-font-sans)"
                >
                  {node.title}
                </text>
                <text
                  x={x + 14}
                  y="106"
                  fill="var(--tone-ink-muted)"
                  fontSize="12"
                  fontWeight="400"
                  fontFamily="var(--tone-font-sans)"
                >
                  {node.meta}
                </text>
              </g>
            );
          })}

          {/* Top Connector Strip */}
          <line x1="250" y1="138" x2="250" y2="188" stroke="var(--tone-border-strong)" strokeWidth="1" />
          <line x1="710" y1="138" x2="710" y2="188" stroke="var(--tone-border-strong)" strokeWidth="1" />
          <line
            x1="250"
            y1="142"
            x2="250"
            y2="184"
            stroke="var(--tone-accent)"
            strokeWidth="1.5"
            className="tone-signal-dash"
          />
          <line
            x1="710"
            y1="142"
            x2="710"
            y2="184"
            stroke="var(--tone-accent)"
            strokeWidth="1.5"
            className="tone-signal-dash"
          />
          <rect
            x="176"
            y="149"
            width="608"
            height="28"
            rx="14"
            fill="var(--tone-bg-surface)"
            stroke="var(--tone-border)"
            strokeWidth="1"
          />
          <text
            x="480"
            y="167"
            textAnchor="middle"
            fill="var(--tone-ink-secondary)"
            fontSize="12"
            fontWeight="500"
            fontFamily="var(--tone-font-mono)"
          >
            {copy.protocolTop}
          </text>

          {/* Tier 2: Go 1.26 Microkernel Control Plane (Primary Focal Accent Border <=1%) */}
          <rect
            x="16"
            y="188"
            width="928"
            height="170"
            rx="14"
            fill="var(--tone-bg-surface)"
            stroke="var(--tone-accent)"
            strokeWidth="1.5"
          />
          <circle cx="40" cy="215" r="4" fill="var(--tone-accent)" />
          <text
            x="54"
            y="220"
            fill="var(--tone-ink)"
            fontSize="15"
            fontWeight="600"
            fontFamily="var(--tone-font-display)"
          >
            {copy.midLayerTitle}
          </text>
          <text
            x="36"
            y="242"
            fill="var(--tone-ink-muted)"
            fontSize="12"
            fontWeight="400"
            fontFamily="var(--tone-font-sans)"
          >
            {copy.midSubtitle}
          </text>

          {/* 4 Architecture Layer Pills */}
          {copy.midBadges.map((badge, i) => {
            const x = 36 + i * 224;
            return (
              <g key={badge}>
                <rect
                  x={x}
                  y="256"
                  width="208"
                  height="26"
                  rx="6"
                  fill="var(--tone-accent-soft)"
                  stroke="var(--tone-accent-border)"
                  strokeWidth="1"
                />
                <text
                  x={x + 104}
                  y="273"
                  textAnchor="middle"
                  fill="var(--tone-accent-ink)"
                  fontSize="12"
                  fontWeight="500"
                  fontFamily="var(--tone-font-mono)"
                >
                  {badge}
                </text>
              </g>
            );
          })}

          {/* 4 Core Subsystems */}
          {copy.midCoreNodes.map((node, i) => {
            const x = 36 + i * 224;
            return (
              <g key={node.title}>
                <rect
                  x={x}
                  y="292"
                  width="208"
                  height="52"
                  rx="10"
                  fill="var(--tone-bg-subtle)"
                  stroke="var(--tone-border)"
                  strokeWidth="1"
                />
                <text
                  x={x + 14}
                  y="314"
                  fill="var(--tone-ink)"
                  fontSize="13"
                  fontWeight="600"
                  fontFamily="var(--tone-font-sans)"
                >
                  {node.title}
                </text>
                <text
                  x={x + 14}
                  y="333"
                  fill="var(--tone-ink-muted)"
                  fontSize="12"
                  fontWeight="400"
                  fontFamily="var(--tone-font-sans)"
                >
                  {node.meta}
                </text>
              </g>
            );
          })}

          {/* Bottom Connector Strip */}
          <line x1="320" y1="358" x2="320" y2="408" stroke="var(--tone-border-strong)" strokeWidth="1" />
          <line x1="640" y1="358" x2="640" y2="408" stroke="var(--tone-border-strong)" strokeWidth="1" />
          <line
            x1="320"
            y1="362"
            x2="320"
            y2="404"
            stroke="var(--tone-accent)"
            strokeWidth="1.5"
            className="tone-signal-dash"
          />
          <line
            x1="640"
            y1="362"
            x2="640"
            y2="404"
            stroke="var(--tone-accent)"
            strokeWidth="1.5"
            className="tone-signal-dash"
          />
          <rect
            x="136"
            y="369"
            width="688"
            height="28"
            rx="14"
            fill="var(--tone-bg-surface)"
            stroke="var(--tone-border)"
            strokeWidth="1"
          />
          <text
            x="480"
            y="387"
            textAnchor="middle"
            fill="var(--tone-ink-secondary)"
            fontSize="12"
            fontWeight="500"
            fontFamily="var(--tone-font-mono)"
          >
            {copy.protocolBottom}
          </text>

          {/* Tier 1: PostgreSQL 17 + pgvector Single Source of Truth */}
          <rect
            x="16"
            y="408"
            width="928"
            height="116"
            rx="14"
            fill="var(--tone-bg-subtle)"
            stroke="var(--tone-border)"
            strokeWidth="1"
          />
          <text
            x="36"
            y="436"
            fill="var(--tone-ink)"
            fontSize="14"
            fontWeight="600"
            fontFamily="var(--tone-font-display)"
          >
            {copy.bottomLayerTitle}
          </text>
          <text
            x="36"
            y="456"
            fill="var(--tone-ink-muted)"
            fontSize="12"
            fontWeight="400"
            fontFamily="var(--tone-font-sans)"
          >
            {copy.bottomSubtitle}
          </text>

          {copy.bottomNodes.map((node, i) => {
            const x = 36 + i * 300;
            return (
              <g key={node.title}>
                <rect
                  x={x}
                  y="468"
                  width="284"
                  height="42"
                  rx="8"
                  fill="var(--tone-bg-surface)"
                  stroke="var(--tone-border)"
                  strokeWidth="1"
                />
                <text
                  x={x + 14}
                  y="493"
                  fill="var(--tone-ink)"
                  fontSize="13"
                  fontWeight="600"
                  fontFamily="var(--tone-font-sans)"
                >
                  {node.title}
                </text>
                <text
                  x={x + 270}
                  y="493"
                  textAnchor="end"
                  fill="var(--tone-ink-muted)"
                  fontSize="12"
                  fontWeight="400"
                  fontFamily="var(--tone-font-sans)"
                >
                  {node.meta}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
