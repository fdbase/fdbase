import { Flame, Heart, Star } from 'lucide-react';

export interface RatingGlyphProps {
  icon: 'star' | 'heart' | 'flame';
  filled: boolean;
  size?: number;
}

export function RatingGlyph({ icon, filled, size = 14 }: RatingGlyphProps) {
  const fill = filled ? 'currentColor' : 'none';
  if (icon === 'heart') return <Heart size={size} strokeWidth={1.75} fill={fill} />;
  if (icon === 'flame') return <Flame size={size} strokeWidth={1.75} fill={fill} />;
  return <Star size={size} strokeWidth={1.75} fill={fill} />;
}
