/**
 * ToneSlider — Tone UI restrained native NSH `<Slider>` wrapper with crisp track,
 * active range fill, tactile thumb, and optional `-` / `+` micro-stepper controls.
 */
import { type JSX, Text, View } from "nsh";
import { Button, Slider } from "nsh/base";
import { MOTION, resolveMotionStyle } from "./motion";

export interface ToneSliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  valueLabel?: string;
  class?: string;
  onChange: (next: number) => void;
}

export function ToneSlider(props: ToneSliderProps): JSX.Element {
  const step = () => props.step ?? 1;

  const clampStep = (raw: number): number => {
    const s = step();
    const clamped = Math.min(props.max, Math.max(props.min, raw));
    if (s <= 0) return clamped;
    return Math.min(props.max, Math.max(props.min, props.min + Math.round((clamped - props.min) / s) * s));
  };

  const canDec = () => !props.disabled && props.value > props.min;
  const canInc = () => !props.disabled && props.value < props.max;

  return (
    <View class={`flex-row items-center gap-2.5 ${props.class ?? ""}`}>
      <Button
        disabled={!canDec()}
        accessibilityLabel={props.accessibilityLabel ? `${props.accessibilityLabel} -` : "-"}
        testID={props.testID ? `${props.testID}-dec` : undefined}
        style={resolveMotionStyle(MOTION.press)}
        onPress={() => props.onChange(clampStep(props.value - step()))}
        class={`h-6 w-6 rounded-sm items-center justify-center active:scale-[0.95] ${
          canDec() ? "bg-tint-field hover:bg-tint-strong" : "bg-tint-group"
        }`}
      >
        <Text class={`text-xs font-medium ${canDec() ? "text-foreground" : "text-ink-tertiary"}`}>−</Text>
      </Button>

      <Slider
        value={props.value}
        min={props.min}
        max={props.max}
        step={step()}
        disabled={props.disabled}
        accessibilityLabel={props.accessibilityLabel}
        testID={props.testID}
        class="w-[144px]"
        trackClass="h-6 justify-center"
        indicatorClass="h-1.5 rounded-full bg-tint-strong"
        rangeClass="rounded-full bg-primary"
        thumbClass="w-3.5 h-3.5 rounded-full bg-primary border border-background shadow-tone-s hover:scale-[1.08] active:scale-[1.12] focus-visible:outline-2 focus-visible:outline-ring"
        onChange={({ value }) => {
          const numeric = Array.isArray(value) ? value[0] : value;
          if (typeof numeric === "number" && Number.isFinite(numeric)) {
            props.onChange(clampStep(numeric));
          }
        }}
      />

      <Button
        disabled={!canInc()}
        accessibilityLabel={props.accessibilityLabel ? `${props.accessibilityLabel} +` : "+"}
        testID={props.testID ? `${props.testID}-inc` : undefined}
        style={resolveMotionStyle(MOTION.press)}
        onPress={() => props.onChange(clampStep(props.value + step()))}
        class={`h-6 w-6 rounded-sm items-center justify-center active:scale-[0.95] ${
          canInc() ? "bg-tint-field hover:bg-tint-strong" : "bg-tint-group"
        }`}
      >
        <Text class={`text-xs font-medium ${canInc() ? "text-foreground" : "text-ink-tertiary"}`}>+</Text>
      </Button>

      <If when={Boolean(props.valueLabel)}>
        <Text
          testID={props.testID ? `${props.testID}-value` : undefined}
          class="text-xs text-ink-secondary font-mono tabular-nums min-w-[78px] text-right"
        >
          {props.valueLabel}
        </Text>
      </If>
    </View>
  );
}
