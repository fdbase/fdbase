import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import type { CollabGraphNode } from "@/lib/api-gov-ops";

import { computeGraphPeerPositions } from "./collab-utils";

export interface BacklinkMiniGraphProps {
  targetUri: string;
  targetLabel: string;
  nodes: CollabGraphNode[];
  onSelectUri?: (uri: string) => void;
  isZh: boolean;
}

export function BacklinkMiniGraph({
  targetUri,
  targetLabel,
  nodes,
  onSelectUri,
  isZh,
}: BacklinkMiniGraphProps) {
  const cx = 170;
  const cy = 115;
  const positionedPeers = computeGraphPeerPositions(nodes, targetUri, {
    cx,
    cy,
    rx: 118,
    ry: 76,
    maxPeers: 8,
  });

  if (positionedPeers.length === 0) {
    return (
      <ToneEmptyState
        compact
        illustration="inbox"
        title={isZh ? "暂无关联内容" : "No linked items yet"}
      />
    );
  }

  return (
    <ToneCard variant="subtle" radius="md" className="p-2">
      <svg
        viewBox="0 0 340 230"
        className="h-56 w-full"
        role="img"
        aria-label={isZh ? "双链关系图" : "Backlink graph"}
      >
        {positionedPeers.map(({ node, x, y }) => (
          <line
            key={`edge-${node.uri}`}
            x1={cx}
            y1={cy}
            x2={x}
            y2={y}
            stroke="var(--tone-border-strong)"
            strokeWidth="1.2"
            strokeDasharray="3 3"
          />
        ))}

        {/* Center node */}
        <g>
          <rect
            x={cx - 56}
            y={cy - 15}
            width={112}
            height={30}
            rx={15}
            fill="var(--tone-primary)"
          />
          <text
            x={cx}
            y={cy + 4}
            textAnchor="middle"
            fill="var(--tone-ink-on-primary)"
            fontSize="12"
            fontWeight="600"
          >
            {targetLabel.length > 14 ? `${targetLabel.slice(0, 13)}…` : targetLabel}
          </text>
        </g>

        {/* Peer nodes */}
        {positionedPeers.map(({ node, x, y, shortLabel }) => (
          <g
            key={node.uri}
            className={onSelectUri ? "cursor-pointer" : undefined}
            onClick={() => onSelectUri?.(node.uri)}
          >
            <rect
              x={x - 48}
              y={y - 12}
              width={96}
              height={24}
              rx={12}
              fill="var(--tone-bg-surface)"
              stroke="var(--tone-border-strong)"
              strokeWidth="1"
            />
            <text x={x} y={y + 3.5} textAnchor="middle" fill="var(--tone-ink)" fontSize="12">
              {shortLabel}
            </text>
          </g>
        ))}
      </svg>
    </ToneCard>
  );
}
