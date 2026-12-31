import { useMemo } from 'react';
import './codync-avatar.css';

export type CodyncAvatarSize = 'xs' | 'sm' | 'md' | 'lg';
export type CodyncAvatarVariant = 'bot' | 'room' | 'space';

export interface CodyncAvatarProps {
  /** Stable identifier (bot id, handle, space id, or conversation title) */
  seed: string;
  size?: CodyncAvatarSize;
  variant?: CodyncAvatarVariant;
  className?: string;
}

/**
 * 8x8 symmetric Codync-inspired dot-matrix robot masks.
 * Each string row is 8 chars: '#' = primary lit dot, '.' = dim/structural dot, ' ' = off.
 */
const BOT_MASKS: readonly (readonly string[])[] = [
  // Classic antenna bot
  [
    '   ##   ',
    '  ####  ',
    ' ###### ',
    '## ## ##',
    '########',
    ' # ## # ',
    '  ####  ',
    '  #  #  ',
  ],
  // Visor scout bot
  [
    '  ####  ',
    ' ###### ',
    '##....##',
    '########',
    ' ##  ## ',
    ' ###### ',
    '  ####  ',
    ' #    # ',
  ],
  // Twin-ear reviewer bot
  [
    '#  ##  #',
    '########',
    '## ## ##',
    '########',
    ' ###### ',
    '  #..#  ',
    ' ###### ',
    '  #  #  ',
  ],
  // Signal relay bot
  [
    '  #  #  ',
    '  ####  ',
    '########',
    '# #..# #',
    '########',
    ' ###### ',
    '  ####  ',
    ' ##  ## ',
  ],
  // Core pacer bot
  [
    '  ####  ',
    '##.##.##',
    '########',
    '## ## ##',
    '########',
    ' #....# ',
    '  ####  ',
    ' # ## # ',
  ],
  // Compact harbor bot
  [
    '   ##   ',
    ' ###### ',
    '## ## ##',
    '########',
    ' # ## # ',
    '########',
    '  ####  ',
    ' #    # ',
  ],
];

// Multi-bot room silhouette (like Codync "Ship room")
const ROOM_MASK: readonly string[] = [
  '   ##   ',
  '  ####  ',
  '  #..#  ',
  ' # ## # ',
  '###  ###',
  '#.#  #.#',
  '###  ###',
  ' #    # ',
];

// Workspace / node geometric glyph
const SPACE_MASK: readonly string[] = [
  '  ####  ',
  ' ###### ',
  '##....##',
  '## ## ##',
  '## ## ##',
  '##....##',
  ' ###### ',
  '  ####  ',
];

const TONE_COUNT = 6;

function hashSeed(seed: string): number {
  let h = 2166136261;
  const input = seed.trim() || 'fdbase';
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

interface DotCell {
  readonly key: string;
  readonly cx: number;
  readonly cy: number;
  readonly kind: 'primary' | 'secondary';
}

function buildDots(mask: readonly string[], splitSecondary: boolean): DotCell[] {
  const cells: DotCell[] = [];
  for (let row = 0; row < mask.length; row += 1) {
    const line = mask[row] ?? '';
    for (let col = 0; col < line.length; col += 1) {
      const ch = line[col];
      if (ch !== '#' && ch !== '.') continue;
      const isSecondary =
        ch === '.' || (splitSecondary && row >= 4 && col >= 4);
      cells.push({
        key: `${row}-${col}`,
        cx: 1.5 + col * 1.85,
        cy: 1.5 + row * 1.85,
        kind: isSecondary ? 'secondary' : 'primary',
      });
    }
  }
  return cells;
}

export function CodyncAvatar({
  seed,
  size = 'md',
  variant = 'bot',
  className,
}: CodyncAvatarProps) {
  const { toneIndex, dots } = useMemo(() => {
    const h = hashSeed(seed);
    const tone = h % TONE_COUNT;
    const mask =
      variant === 'room'
        ? ROOM_MASK
        : variant === 'space'
          ? SPACE_MASK
          : BOT_MASKS[(h >>> 4) % BOT_MASKS.length];
    return {
      toneIndex: tone,
      dots: buildDots(mask, variant === 'room'),
    };
  }, [seed, variant]);

  const cls = [
    'codync-avatar',
    `codync-avatar--${size}`,
    `codync-avatar--tone-${toneIndex}`,
    variant === 'room' ? 'codync-avatar--room' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={cls} aria-hidden="true">
      <svg
        className="codync-avatar-svg"
        viewBox="0 0 16 16"
        focusable="false"
        aria-hidden="true"
      >
        {dots.map((dot) => (
          <circle
            key={dot.key}
            cx={dot.cx}
            cy={dot.cy}
            r={0.74}
            className={
              dot.kind === 'secondary'
                ? 'codync-avatar-dot is-secondary'
                : 'codync-avatar-dot'
            }
          />
        ))}
      </svg>
    </span>
  );
}
