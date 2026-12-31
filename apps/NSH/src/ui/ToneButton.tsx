/**
 * ToneButton — Restrained Tone UI press target built on `nsh/base` Button.
 * Enforces G² squircle corners, <=120ms tactile press (zero transition-all),
 * width-locked busy state (never swaps label width), and 90/9/1 color restraint.
 */
import { type JSX, type Placement, Text } from "nsh";
import { Button } from "nsh/base";
import { MOTION } from "./motion";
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

const TEXT_CLASSES: Record<ToneButtonVariant, string> = {
  primary: "text-primary-foreground font-medium",
  secondary: "text-foreground font-medium",
  ghost: "text-foreground font-medium",
  danger: "text-destructive-foreground font-medium",
};

const SIZE_CLASSES: Record<ToneButtonSize, string> = {
  sm: "h-7 px-2.5 rounded-sm",
  md: "h-8 px-3.5 rounded-md",
  icon: "h-8 w-8 rounded-md",
};

export function ToneButton(props: ToneButtonProps): JSX.Element {
  const variant = () => props.variant ?? "secondary";
  const size = () => props.size ?? "md";
  const selectedHighlight = () => {
    if (!props.selected || variant() === "primary" || variant() === "danger") return "";
    return variant() === "secondary"
      ? "bg-tint-strong border border-outline"
      : "bg-tint-strong";
  };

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
      style={MOTION.press}
      class={`flex-row items-center justify-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring ${SIZE_CLASSES[size()]} ${VARIANT_CLASSES[variant()]} ${selectedHighlight()} ${props.busy ? "opacity-70" : ""} ${props.class ?? ""}`}
    >
      <If when={Boolean(props.children)}>{props.children}</If>
      <If when={Boolean(props.label)}>
        <Text
          class={`text-sm ${TEXT_CLASSES[variant()]} ${props.disabled && !props.busy ? "text-ink-tertiary" : ""}`}
        >
          {props.label}
        </Text>
      </If>
    </Button>
  );
}
