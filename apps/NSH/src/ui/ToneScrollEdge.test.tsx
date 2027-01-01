import { expect, test } from "nsh/test";
import {
  buildSmoothstepGradient,
  buildSmoothstepStops,
  SCROLL_RAMP_PX,
  scrollEdgeOpacity,
  SMOOTHSTEP_STEPS,
  smoothstep,
} from "./ToneScrollEdge";

test("smoothstep satisfies boundary conditions, symmetry, and zero-slope ends", () => {
  expect(smoothstep(-1)).toBe(0);
  expect(smoothstep(0)).toBe(0);
  expect(smoothstep(0.5)).toBe(0.5);
  expect(smoothstep(1)).toBe(1);
  expect(smoothstep(2)).toBe(1);

  // Zero-derivative ends: small step near 0/1 changes far less than mid-curve
  const startDelta = smoothstep(0.1) - smoothstep(0);
  const midDelta = smoothstep(0.55) - smoothstep(0.45);
  const endDelta = smoothstep(1) - smoothstep(0.9);
  expect(startDelta).toBeLessThan(0.05);
  expect(endDelta).toBeLessThan(0.05);
  expect(midDelta).toBeGreaterThan(startDelta * 4);
});

test("buildSmoothstepStops produces 10 intervals after the 20% solid outer band", () => {
  const stops = buildSmoothstepStops();
  expect(stops.length).toBe(SMOOTHSTEP_STEPS + 1);
  expect(stops[0]).toEqual({ percent: 20, alpha: 1 });
  expect(stops[5]).toEqual({ percent: 60, alpha: 0.5 });
  expect(stops[10]).toEqual({ percent: 100, alpha: 0 });

  for (let i = 1; i < stops.length; i += 1) {
    expect(stops[i].percent).toBeGreaterThan(stops[i - 1].percent);
    expect(stops[i].alpha).toBeLessThan(stops[i - 1].alpha);
  }
});

test("buildSmoothstepGradient emits valid top/bottom CSS linear-gradient with 10 smoothstep intervals", () => {
  const top = buildSmoothstepGradient("top", [22, 22, 22]);
  const bottom = buildSmoothstepGradient("bottom", [255, 255, 255]);

  expect(top.startsWith("linear-gradient(to bottom, rgba(22, 22, 22, 1) 0%, rgba(22, 22, 22, 1) 20%")).toBe(true);
  expect(top.endsWith("rgba(22, 22, 22, 0) 100%)")).toBe(true);
  expect(bottom.startsWith("linear-gradient(to top, rgba(255, 255, 255, 1) 0%")).toBe(true);
  expect(bottom.endsWith("rgba(255, 255, 255, 0) 100%)")).toBe(true);
});

test("scrollEdgeOpacity stays hidden without overflow and ramps smoothly over 0..24px", () => {
  // Non-overflowing list never shows mask
  expect(scrollEdgeOpacity(0, 0)).toBe(0);
  expect(scrollEdgeOpacity(40, 0)).toBe(0);
  expect(scrollEdgeOpacity(40, -10)).toBe(0);

  // Overflowing list starts hidden at scroll 0, ramps smoothly across 0..24px, saturates at 24px
  expect(scrollEdgeOpacity(0, 200)).toBe(0);
  const mid = scrollEdgeOpacity(SCROLL_RAMP_PX / 2, 200);
  expect(mid).toBe(0.5);
  expect(scrollEdgeOpacity(SCROLL_RAMP_PX, 200)).toBe(1);
  expect(scrollEdgeOpacity(SCROLL_RAMP_PX * 3, 200)).toBe(1);
});
