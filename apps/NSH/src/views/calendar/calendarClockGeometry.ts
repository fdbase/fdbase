/**
 * Pure horology geometry constants & trigonometric helpers for FDBase's
 * 12-hour Astronomical Mechanical Watch Dial (aligned with FlareMo's 210x210 SVG proportions).
 */

export const DIAL_SIZE = 196;
export const CX = DIAL_SIZE / 2;
export const CY = DIAL_SIZE / 2;
export const R_ORBIT = 80;
export const R_INNER_GUIDE = 41;
export const R_TICK_OUT = 71;
export const R_TICK_IN_NORMAL = 60.5;
export const R_TICK_IN_CARDINAL = 56;
export const R_GEM = 73;
export const HOUR_HAND_LEN = 31;
export const MINUTE_HAND_LEN = 46;
export const SECOND_TAIL_LEN = 14;

export interface WakeParticle {
  key: string;
  x: number;
  y: number;
  size: number;
  opacityClass: string;
}

export const SATELLITE_WAKE_PARTICLES: readonly WakeParticle[] = [
  { angleDeg: -3.8, size: 4.2, opacityClass: "bg-dot-failed/70" },
  { angleDeg: -7.8, size: 3.2, opacityClass: "bg-dot-failed/45" },
  { angleDeg: -12.2, size: 2.2, opacityClass: "bg-dot-failed/22" },
].map((p, idx) => {
  const rad = (p.angleDeg * Math.PI) / 180;
  return {
    key: `wake-${idx}`,
    x: CX + R_ORBIT * Math.sin(rad),
    y: CY - R_ORBIT * Math.cos(rad),
    size: p.size,
    opacityClass: p.opacityClass,
  };
});

export const CLOCK_POSITIONS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;

export interface OrbitDot {
  key: string;
  x: number;
  y: number;
  isQuarter: boolean;
}

export interface ClockTickGeometry {
  pos: number;
  isCardinal: boolean;
  deg: number;
  tickLen: number;
  tickCx: number;
  tickCy: number;
  gemX: number;
  gemY: number;
}

function buildRingDots(radius: number, count: number, prefix: string): OrbitDot[] {
  const dots: OrbitDot[] = [];
  for (let i = 0; i < count; i += 1) {
    const rad = ((i / count) * 360 - 90) * (Math.PI / 180);
    dots.push({
      key: `${prefix}-${i}`,
      x: CX + radius * Math.cos(rad),
      y: CY + radius * Math.sin(rad),
      isQuarter: count >= 4 && i % (count / 4) === 0,
    });
  }
  return dots;
}

export const OUTER_ORBIT_DOTS: readonly OrbitDot[] = buildRingDots(R_ORBIT, 60, "outer");
export const INNER_GUIDE_DOTS: readonly OrbitDot[] = buildRingDots(R_INNER_GUIDE, 32, "inner");

export const CLOCK_TICKS: readonly ClockTickGeometry[] = CLOCK_POSITIONS.map((pos) => {
  const isCardinal = pos % 3 === 0;
  const deg = (pos / 12) * 360;
  const rad = ((deg - 90) * Math.PI) / 180;
  const tickLen = isCardinal
    ? R_TICK_OUT - R_TICK_IN_CARDINAL
    : R_TICK_OUT - R_TICK_IN_NORMAL;
  const tickMidR = R_TICK_OUT - tickLen / 2;
  return {
    pos,
    isCardinal,
    deg,
    tickLen,
    tickCx: CX + tickMidR * Math.cos(rad),
    tickCy: CY + tickMidR * Math.sin(rad),
    gemX: CX + R_GEM * Math.cos(rad),
    gemY: CY + R_GEM * Math.sin(rad),
  };
});

export function readExactSecondDeg(d: Date): number {
  return ((d.getSeconds() + d.getMilliseconds() / 1000) / 60) * 360;
}

export function readExactMinuteDeg(d: Date): number {
  return ((d.getMinutes() + d.getSeconds() / 60 + d.getMilliseconds() / 60_000) / 60) * 360;
}

export function readExactHourDeg(d: Date): number {
  return (((d.getHours() % 12) + d.getMinutes() / 60 + d.getSeconds() / 3600) / 12) * 360;
}
