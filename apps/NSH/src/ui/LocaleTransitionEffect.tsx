/**
 * LocaleTransitionEffect — 120fps native GPU WGSL `<ScreenTransition>` for live language switches.
 *
 * Visual craft ("Breeze Text Drift & Focus Reveal"):
 * - Stationary surfaces, borders, and unchanged chrome stay rock-steady (zero whole-screen wobble).
 * - A gentle left-to-right breeze sweeps across the viewport (520ms):
 *   - Changed outgoing glyphs lift upward & drift softly with directional Gaussian feathering.
 *   - Incoming translated glyphs rise smoothly from below, resolving from soft focus into crisp clarity.
 * - Zero runtime cost while idle; honors macOS Reduce Motion (degrades to 150ms fade).
 */
import { type JSX, reduceMotion, ScreenTransition, shadersAvailable } from "nsh";
import { localeTransitionSeq } from "../lib/i18n";

const BREEZE_TEXT_DRIFT_SHADER = /* wgsl */ `
fn sample_from_soft(uv: vec2f, blurPx: vec2f, size: vec2f) -> vec4f {
  let step = blurPx / size;
  let c0 = sample_from(clamp(uv, vec2f(0.0), vec2f(1.0)));
  let c1 = sample_from(clamp(uv + vec2f(step.x, 0.0), vec2f(0.0), vec2f(1.0)));
  let c2 = sample_from(clamp(uv - vec2f(step.x, 0.0), vec2f(0.0), vec2f(1.0)));
  let c3 = sample_from(clamp(uv + vec2f(0.0, step.y), vec2f(0.0), vec2f(1.0)));
  let c4 = sample_from(clamp(uv - vec2f(0.0, step.y), vec2f(0.0), vec2f(1.0)));
  return c0 * 0.36 + (c1 + c2 + c3 + c4) * 0.16;
}

fn sample_to_soft(uv: vec2f, blurPx: vec2f, size: vec2f) -> vec4f {
  let step = blurPx / size;
  let c0 = sample_to(clamp(uv, vec2f(0.0), vec2f(1.0)));
  let c1 = sample_to(clamp(uv + vec2f(step.x, 0.0), vec2f(0.0), vec2f(1.0)));
  let c2 = sample_to(clamp(uv - vec2f(step.x, 0.0), vec2f(0.0), vec2f(1.0)));
  let c3 = sample_to(clamp(uv + vec2f(0.0, step.y), vec2f(0.0), vec2f(1.0)));
  let c4 = sample_to(clamp(uv - vec2f(0.0, step.y), vec2f(0.0), vec2f(1.0)));
  return c0 * 0.36 + (c1 + c2 + c3 + c4) * 0.16;
}

fn shade(uv: vec2f) -> vec4f {
  let p = clamp(nsh.progress, 0.0, 1.0);
  if (p <= 0.001) {
    return sample_from(uv);
  }
  if (p >= 0.999) {
    return sample_to(uv);
  }

  let size = max(nsh.size, vec2f(1.0, 1.0));

  // Gentle breeze stagger sweeping left-to-right & slightly top-to-bottom across the UI
  let stagger = (uv.x * 0.68 + uv.y * 0.32) * 0.34;
  let localT = clamp((p - stagger) / 0.66, 0.0, 1.0);

  // Outgoing drift phase: accelerates gently upward & right while feathering away
  let outT = smoothstep(0.0, 0.58, localT);
  let outEase = outT * outT;
  let outAlpha = 1.0 - smoothstep(0.08, 0.56, localT);

  // Incoming focus phase: rises softly from below & settles with cubic ease-out
  let inT = smoothstep(0.28, 1.0, localT);
  let invIn = 1.0 - inT;
  let inEase = 1.0 - invIn * invIn * invIn;
  let inAlpha = smoothstep(0.28, 0.88, localT);

  // Exact pixel-space drift vectors (points, scaled cleanly to UV)
  let driftOutPx = vec2f(5.5 * outEase, -14.0 * outEase);
  let driftInPx = vec2f(-3.5 * (1.0 - inEase), 12.0 * (1.0 - inEase));

  let uvOut = clamp(uv - driftOutPx / size, vec2f(0.0), vec2f(1.0));
  let uvIn = clamp(uv - driftInPx / size, vec2f(0.0), vec2f(1.0));

  // Detect changed regions (text/labels) vs. unchanged chrome/surfaces/borders
  let baseFrom = sample_from(uv);
  let baseTo = sample_to(uv);
  let hereDiff = length(baseFrom.rgb - baseTo.rgb);
  let hereChanged = smoothstep(0.015, 0.065, hereDiff);

  let outSrcFrom = sample_from(uvOut);
  let outSrcTo = sample_to(uvOut);
  let outChanged = smoothstep(0.015, 0.065, length(outSrcFrom.rgb - outSrcTo.rgb));

  let inSrcFrom = sample_from(uvIn);
  let inSrcTo = sample_to(uvIn);
  let inChanged = smoothstep(0.015, 0.065, length(inSrcFrom.rgb - inSrcTo.rgb));

  // Soft directional feathering while glyphs are in flight (0 blur at rest)
  let outBlur = vec2f(1.4, 3.2) * outEase;
  let inBlur = vec2f(1.0, 2.6) * (1.0 - inEase);

  let driftedFrom = sample_from_soft(uvOut, outBlur, size);
  let driftedTo = sample_to_soft(uvIn, inBlur, size);

  // Clean surface base: unchanged pixels stay rock-steady; changed footprint dissolves cleanly
  // toward the local surface tone before the incoming glyphs settle onto it.
  let surfaceSample = sample_to(clamp(uv + vec2f(0.0, 18.0 / size.y), vec2f(0.0), vec2f(1.0)));
  let cleanBase = mix(
    mix(baseFrom, baseTo, smoothstep(0.15, 0.85, localT)),
    mix(baseFrom, surfaceSample, smoothstep(0.0, 0.45, localT) * (1.0 - inAlpha)),
    hereChanged * (1.0 - inAlpha * 0.9)
  );

  // Composite floating outgoing glyphs (drifting up & fading) over clean base
  var col = mix(cleanBase, driftedFrom, outChanged * outAlpha);

  // Composite rising incoming glyphs (rising from below & focusing into crisp text)
  col = mix(col, driftedTo, inChanged * inAlpha);

  // Exact convergence to crisp target frame near localT = 1.0
  let settle = smoothstep(0.86, 1.0, localT);
  col = mix(col, baseTo, settle);

  return vec4f(col.rgb, max(baseFrom.a, baseTo.a));
}
`;

export function LocaleTransitionEffect(): JSX.Element {
  return (
    <If when={shadersAvailable()}>
      <ScreenTransition
        value={localeTransitionSeq()}
        duration={reduceMotion() ? 150 : 520}
        source={reduceMotion() ? undefined : BREEZE_TEXT_DRIFT_SHADER}
        fallback="fade"
      />
    </If>
  );
}
