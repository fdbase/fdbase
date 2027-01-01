/**
 * ToneThinkingOrb — Restrained 30fps monochrome thinking indicator for NSH Desktop.
 * Auto-pauses when inactive, offscreen, screen asleep, backgrounded, or under Reduce Motion.
 */
import { cleanup, computed, effect, type JSX, lifecycle, reduceMotion, signal, View } from "nsh";

export const ORB_MAX_FPS = 30;
export const ORB_FRAME_INTERVAL_MS = Math.round(1000 / ORB_MAX_FPS);

export type ToneThinkingOrbSize = "sm" | "md" | "lg";
export type ToneThinkingOrbTone = "neutral" | "amber" | "coral";
export type OrbPauseReason = "running" | "inactive" | "offscreen" | "screen_asleep" | "reduced_motion";

export interface OrbAnimationInputs {
  active: boolean;
  visible: boolean;
  screenAwake: boolean;
  reducedMotion: boolean;
}

export interface OrbAnimationState {
  running: boolean;
  frameRate: number;
  reason: OrbPauseReason;
}

export interface OrbDotSample {
  readonly scale: number;
  readonly opacity: number;
}

export interface ToneThinkingOrbProps {
  size?: ToneThinkingOrbSize;
  tone?: ToneThinkingOrbTone;
  active?: boolean;
  visible?: boolean;
  screenAwake?: boolean;
  reducedMotion?: boolean;
  label?: string;
  testID?: string;
  class?: string;
}

const SIZE_METRICS: Record<ToneThinkingOrbSize, { dot: number; gap: number; height: number }> = {
  sm: { dot: 4, gap: 3, height: 14 },
  md: { dot: 5, gap: 4, height: 18 },
  lg: { dot: 7, gap: 5, height: 24 },
};

const TONE_DOT_CLASS: Record<ToneThinkingOrbTone, string> = {
  neutral: "bg-foreground",
  amber: "bg-warning",
  coral: "bg-dot-failed",
};

export function resolveOrbAnimationState(inputs: OrbAnimationInputs): OrbAnimationState {
  if (inputs.reducedMotion) return { running: false, frameRate: 0, reason: "reduced_motion" };
  if (!inputs.screenAwake) return { running: false, frameRate: 0, reason: "screen_asleep" };
  if (!inputs.visible) return { running: false, frameRate: 0, reason: "offscreen" };
  if (!inputs.active) return { running: false, frameRate: 0, reason: "inactive" };
  return { running: true, frameRate: ORB_MAX_FPS, reason: "running" };
}

export function sampleOrbDots(
  phase: number,
  reducedMotionEnabled: boolean,
): readonly [OrbDotSample, OrbDotSample, OrbDotSample] {
  if (reducedMotionEnabled || !Number.isFinite(phase)) {
    return [
      { scale: 1, opacity: 0.55 },
      { scale: 1, opacity: 0.85 },
      { scale: 1, opacity: 0.55 },
    ];
  }
  const tau = Math.PI * 2;
  const dotAt = (offset: number): OrbDotSample => {
    const wave = 0.5 + 0.5 * Math.sin((phase + offset) * tau);
    return {
      scale: Math.round((0.82 + wave * 0.24) * 1000) / 1000,
      opacity: Math.round((0.36 + wave * 0.64) * 1000) / 1000,
    };
  };
  return [dotAt(0), dotAt(0.28), dotAt(0.56)];
}

export function ToneThinkingOrb(props: ToneThinkingOrbProps): JSX.Element {
  const phase = signal(0);
  const animState = computed<OrbAnimationState>(() =>
    resolveOrbAnimationState({
      active: props.active ?? true,
      visible: (props.visible ?? true) && lifecycle() !== "background",
      screenAwake: props.screenAwake ?? true,
      reducedMotion: props.reducedMotion ?? reduceMotion(),
    }),
  );

  effect(() => {
    if (!animState().running) return;
    const stepPerTick = ORB_FRAME_INTERVAL_MS / 1200;
    const timer = setInterval(() => phase.update((p) => (p + stepPerTick) % 1), ORB_FRAME_INTERVAL_MS);
    cleanup(() => clearInterval(timer));
  });

  const metrics = () => SIZE_METRICS[props.size ?? "md"];
  const dotClass = () => TONE_DOT_CLASS[props.tone ?? "neutral"];
  const dots = computed(() => sampleOrbDots(phase(), !animState().running));
  const dotStyle = (index: 0 | 1 | 2) => {
    const sample = dots()[index];
    const size = metrics().dot;
    return {
      width: size,
      height: size,
      borderRadius: size / 2,
      opacity: sample.opacity,
      scale: sample.scale,
      animationFrameRate: animState().running ? ORB_MAX_FPS : undefined,
    };
  };

  return (
    <View
      testID={props.testID ?? "tone-thinking-orb"}
      accessibilityLabel={props.label ?? "正在思考"}
      role="progressbar"
      class={`flex-row items-center justify-center ${props.class ?? ""}`}
      style={{ height: metrics().height, gap: metrics().gap }}
    >
      <View class={dotClass()} style={dotStyle(0)} />
      <View class={dotClass()} style={dotStyle(1)} />
      <View class={dotClass()} style={dotStyle(2)} />
    </View>
  );
}
