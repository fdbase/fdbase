/**
 * ToneScrollEdge — Smoothstep 10-step scroll-edge feathering for NSH panes.
 * Eliminates linear-gradient Mach bands via cubic Hermite smoothstep (3t² - 2t³)
 * with a 20% solid outer band and 0..24px scroll-distance ramp.
 */
import { type JSX, View } from "nsh";

export type ToneScrollEdgePosition = "top" | "bottom";
export type ToneScrollEdgeSurface = "background" | "surface" | "sheet" | "sidebar";

export interface SmoothstepStop {
  percent: number;
  alpha: number;
}

export interface ToneScrollEdgeProps {
  edge: ToneScrollEdgePosition;
  surface?: ToneScrollEdgeSurface;
  dark?: boolean;
  size?: number;
  /** Distance scrolled away from this edge in px; fades in across 0..24px. */
  scrollDistance?: number;
  /** Total scrollable overflow in px; <= 0 hides the edge completely. */
  overflow?: number;
  /** Explicit visibility override when scroll metrics are not tracked. */
  visible?: boolean;
  /** Solid-fade fallback without backdrop blur (mirrors prefers-reduced-transparency). */
  reducedTransparency?: boolean;
  testID?: string;
  class?: string;
}

export const DEFAULT_EDGE_SIZE = 48;
export const SCROLL_RAMP_PX = 24;
export const SMOOTHSTEP_STEPS = 10;
export const SOLID_BAND_RATIO = 0.2;

const SURFACE_RGB: Record<ToneScrollEdgeSurface, { light: [number, number, number]; dark: [number, number, number] }> = {
  background: { light: [255, 255, 255], dark: [22, 22, 22] },
  surface: { light: [248, 248, 248], dark: [27, 27, 27] },
  sheet: { light: [255, 255, 255], dark: [46, 46, 46] },
  sidebar: { light: [244, 244, 244], dark: [17, 17, 17] },
};

/** Cubic Hermite smoothstep with zero derivative at t = 0 and t = 1. */
export function smoothstep(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped * clamped * (3 - 2 * clamped);
}

/**
 * Generates 10-interval (11-stop) smoothstep opacity stops starting after the
 * solid outer band (default 20%) so floating titles never bleed through.
 */
export function buildSmoothstepStops(
  steps: number = SMOOTHSTEP_STEPS,
  solidRatio: number = SOLID_BAND_RATIO,
): SmoothstepStop[] {
  const count = Math.max(1, Math.floor(steps));
  const clampedSolid = Math.max(0, Math.min(0.8, solidRatio));
  const stops: SmoothstepStop[] = [];
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    const percent = Math.round((clampedSolid + (1 - clampedSolid) * t) * 1000) / 10;
    const alpha = Math.round((1 - smoothstep(t)) * 1000) / 1000;
    stops.push({ percent, alpha });
  }
  return stops;
}

/** Builds a CSS `linear-gradient(...)` string for the given edge and surface RGB. */
export function buildSmoothstepGradient(
  edge: ToneScrollEdgePosition,
  rgb: [number, number, number],
  steps: number = SMOOTHSTEP_STEPS,
  solidRatio: number = SOLID_BAND_RATIO,
): string {
  const direction = edge === "top" ? "to bottom" : "to top";
  const [r, g, b] = rgb;
  const stops = buildSmoothstepStops(steps, solidRatio);
  const parts = [
    `rgba(${r}, ${g}, ${b}, 1) 0%`,
    ...stops.map((s) => `rgba(${r}, ${g}, ${b}, ${s.alpha}) ${s.percent}%`),
  ];
  return `linear-gradient(${direction}, ${parts.join(", ")})`;
}

/**
 * Computes scroll-edge opacity (0..1):
 * - 0 when content does not overflow (`overflow <= 0`) or `scrollDistance <= 0`
 * - Smoothly ramps across `0..rampPx` (default 24px) via smoothstep
 */
export function scrollEdgeOpacity(
  scrollDistance: number,
  overflow: number,
  rampPx: number = SCROLL_RAMP_PX,
): number {
  if (!Number.isFinite(overflow) || overflow <= 0) return 0;
  if (!Number.isFinite(scrollDistance) || scrollDistance <= 0) return 0;
  const span = rampPx > 0 ? rampPx : SCROLL_RAMP_PX;
  return Math.round(smoothstep(scrollDistance / span) * 1000) / 1000;
}

export function ToneScrollEdge(props: ToneScrollEdgeProps): JSX.Element {
  const surface = () => props.surface ?? "background";
  const isDark = () => props.dark ?? false;
  const size = () => props.size ?? DEFAULT_EDGE_SIZE;

  const opacity = () => {
    if (typeof props.visible === "boolean") {
      return props.visible ? 1 : 0;
    }
    const overflow = props.overflow ?? 0;
    const distance = props.scrollDistance ?? 0;
    return scrollEdgeOpacity(distance, overflow);
  };

  const backgroundImage = () => {
    const palette = SURFACE_RGB[surface()];
    const rgb = isDark() ? palette.dark : palette.light;
    return buildSmoothstepGradient(props.edge, rgb);
  };

  const positionClass = () =>
    props.edge === "top"
      ? "absolute top-0 left-0 right-0 z-10"
      : "absolute bottom-0 left-0 right-0 z-10";

  return (
    <View
      testID={props.testID ?? `tone-scroll-edge-${props.edge}`}
      class={`${positionClass()} ${props.class ?? ""}`}
      style={{
        height: size(),
        opacity: opacity(),
        backgroundImage: backgroundImage(),
        pointerEvents: "none",
      }}
    />
  );
}
