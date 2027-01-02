/**
 * ToneButton — Restrained Tone UI press target built on `nsh/base` Button (P1-09, P1-11, ZC-31).
 * - Enforces G² squircle corners and <=120ms tactile press (zero `transition-all`).
 * - Busy state preserves full semantic contrast (zero `opacity-70` graying) and overlays a
 *   width-locked 30Hz spinner (`refresh-cw`) that pauses when unfocused or under `reduceMotion()`.
 */
import { cleanup, createMotion, effect, type JSX, type Placement, reduceMotion, Text, View } from "nsh";
import { Button } from "nsh/base";
import {
  createRestrainedSpinMotion,
  isWindowActiveForMotion,
  MOTION,
  resolveMotionStyle,
} from "./motion";
import { ToneIcon } from "./ToneIcon";
import { ToneTooltip } from "./ToneTooltip";

export type ToneButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ToneButtonSize = "sm" | "md" | "icon";

export interface ToneButtonProps {
  label?: string;
  variant?: ToneButtonVariant;
  size?: ToneButtonSize;
  disabled?: boolean;
  busy?: boolean;
  selected?: boolean;
  accessibilityLabel?: string;
  tooltip?: string;
  tooltipShortcut?: string;
  tooltipPlacement?: Placement;
  testID?: string;
  class?: string;
  onPress?: () => void;
  children?: JSX.Element;
}

const VARIANT_CLASSES: Record<ToneButtonVariant, string> = {
  primary:
    "bg-primary active:bg-primary/90 active:scale-[0.98] disabled:bg-tint-strong",
  secondary:
    "bg-tint-field hover:bg-tint-strong active:scale-[0.98] disabled:bg-tint-group",
  ghost:
    "bg-transparent hover:bg-tint-field active:bg-tint-strong active:scale-[0.98]",
  danger:
    "bg-destructive active:bg-destructive/90 active:scale-[0.98] disabled:bg-tint-strong",
};

const BUSY_VARIANT_CLASSES: Record<ToneButtonVariant, string> = {
  primary: "bg-primary",
  secondary: "bg-tint-strong",
  ghost: "bg-tint-field",
  danger: "bg-destructive",
};

const TEXT_CLASSES: Record<ToneButtonVariant, string> = {
  primary: "text-primary-foreground font-medium",
  secondary: "text-foreground font-normal",
  ghost: "text-foreground font-normal",
  danger: "text-destructive-foreground font-medium",
};

const TEXT_SIZE_CLASSES: Record<ToneButtonSize, string> = {
  sm: "text-sm",
  md: "text-base",
  icon: "text-sm",
};

const SPINNER_TINT_CLASSES: Record<ToneButtonVariant, string> = {
  primary: "tint-primary-foreground",
  secondary: "tint-foreground",
  ghost: "tint-foreground",
  danger: "tint-destructive-foreground",
};

const SIZE_CLASSES: Record<ToneButtonSize, string> = {
  sm: "min-h-7 px-2.5 py-0.5 rounded-sm",
  md: "min-h-8 px-3.5 py-1 rounded-md",
  icon: "h-8 w-8 rounded-md",
};

export function ToneButton(props: ToneButtonProps): JSX.Element {
  const variant = () => props.variant ?? "secondary";
  const size = () => props.size ?? "md";
  const spinMotion = createMotion();

  effect(() => {
    if (props.busy && !reduceMotion() && isWindowActiveForMotion()) {
      void spinMotion.play(createRestrainedSpinMotion(900));
    } else {
      spinMotion.stop();
    }
  });

  cleanup(() => {
    spinMotion.stop();
  });

  const selectedHighlight = () => {
    if (!props.selected || variant() === "primary" || variant() === "danger") return "";
    return "bg-tint-strong";
  };

  const surfaceClass = () =>
    props.busy ? BUSY_VARIANT_CLASSES[variant()] : VARIANT_CLASSES[variant()];

  return (
    <Button
      disabled={props.disabled || props.busy}
      busy={props.busy}
      selected={props.selected}
      accessibilityLabel={props.accessibilityLabel ?? props.tooltip ?? props.label}
      tooltip={
        props.tooltip ? (
          <ToneTooltip
            label={props.tooltip}
            shortcut={props.tooltipShortcut}
            placement={props.tooltipPlacement}
          />
        ) : undefined
      }
      testID={props.testID}
      onPress={props.onPress}
      style={resolveMotionStyle(MOTION.press)}
      class={`relative flex-row items-center justify-center focus-visible:outline-2 focus-visible:outline-ring ${SIZE_CLASSES[size()]} ${surfaceClass()} ${selectedHighlight()} ${props.class ?? ""}`}
    >
      <View
        class={`flex-row items-center justify-center gap-1.5 ${props.busy ? "opacity-0" : ""}`}
      >
        <If when={Boolean(props.children)}>{props.children}</If>
        <If when={Boolean(props.label)}>
          <Text
            class={`${TEXT_SIZE_CLASSES[size()]} ${TEXT_CLASSES[variant()]} ${props.disabled && !props.busy ? "text-ink-tertiary" : ""}`}
          >
            {props.label}
          </Text>
        </If>
      </View>
      <If when={Boolean(props.busy)}>
        <View
          testID={props.testID ? `${props.testID}-spinner` : undefined}
          style={{ pointerEvents: "none" }}
          class="absolute inset-0 items-center justify-center"
        >
          <View style={spinMotion.style} class="items-center justify-center">
            <ToneIcon
              name="refresh-cw"
              size={size() === "sm" ? 13 : 14}
              class={SPINNER_TINT_CLASSES[variant()]}
            />
          </View>
        </View>
      </If>
    </Button>
  );
}
