import { useMemo } from 'react';
import './dot-matrix-avatar.css';

export interface DotMatrixAvatarProps {
  seed: string;
  size?: 'sm' | 'md';
  className?: string;
}

const TONE_COUNT = 6;

/**
 * Deterministic 32-bit FNV-1a hash so the same conversation/agent always maps
 * to the exact same 8x8 dot-matrix glyph and palette tone across sessions.
 */
function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

interface DotCell {
  key: string;
  x: number;
  y: number;
  soft: boolean;
}

/**
 * Generates a horizontally symmetric 8x8 dot-matrix emblem reminiscent of
 * Codync's quiet geometric bot avatars: compact silhouette with eye cutouts
 * and deterministic accents.
 */
function buildMatrix(hash: number): DotCell[] {
  const cells: DotCell[] = [];
  let bits = hash || 1;
  const nextBit = () => {
    bits ^= bits << 13;
    bits ^= bits >>> 17;
    bits ^= bits << 5;
    return bits >>> 0;
  };

  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      // Sculpt a friendly rounded bot/emblem silhouette:
      // corners (0,0) and (0,7) stay open; core rows 1..6 carry dense structure;
      // eye socket at (2, 3) stays open for personality.
      const isOuterCorner = (x === 0 && (y === 0 || y === 7));
      const isEye = x === 2 && y === 3;
      if (isOuterCorner || isEye) continue;

      const isCore =
        (y >= 2 && y <= 5 && x >= 1) ||
        (y === 1 && x >= 2) ||
        (y === 6 && x >= 1 && x <= 2);

      const roll = nextBit() % 10;
      const active = isCore ? roll < 8 : roll < 4;
      if (!active) continue;

      const soft = !isCore || roll === 7;
      cells.push({ key: `${x}-${y}`, x, y, soft });
      const mirrorX = 7 - x;
      cells.push({ key: `${mirrorX}-${y}`, x: mirrorX, y, soft });
    }
  }

  return cells;
}

export function DotMatrixAvatar({
  seed,
  size = 'md',
  className,
}: DotMatrixAvatarProps) {
  const { toneIndex, cells } = useMemo(() => {
    const normalized = seed.trim() || 'fdbase';
    const hash = hashSeed(normalized);
    return {
      toneIndex: hash % TONE_COUNT,
      cells: buildMatrix(hash),
    };
  }, [seed]);

  return (
    <span
      className={`dot-avatar is-${size} tone-${toneIndex}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    >
      <svg
        className="dot-avatar-svg"
        viewBox="0 0 8 8"
        fill="currentColor"
        aria-hidden="true"
      >
        {cells.map((cell) => (
          <rect
            key={cell.key}
            x={cell.x + 0.14}
            y={cell.y + 0.14}
            width={0.72}
            height={0.72}
            rx={0.22}
            className={cell.soft ? 'dot-avatar-cell-soft' : undefined}
          />
        ))}
      </svg>
    </span>
  );
}
