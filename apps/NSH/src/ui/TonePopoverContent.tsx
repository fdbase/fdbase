/**
 * TonePopover & TonePopoverContent — Unified direction-aware `<Popover>` primitives (ZC-31 & ZC-25).
 * - Syncs actual placement via `<Popover onPosition>` so flip-against-edge animations never slide backwards.
 * - Enforces G² concentric curvature (`rounded-lg` outer shell + `p-1.5` pad -> `rounded-sm` items).
 * - Never attaches a manual toggle `onPress` to triggers (preserving native NSH `<Popover>` toggle contract).
 */
import { type Align, type JSX, type Placement, signal, View, type ViewStyle } from "nsh";
import { Popover, type PopoverProps } from "nsh/base";
import { G2, MOTION } from "./motion";

export interface TonePopoverContentProps {
  /** Additional Tailwind classes for the inner popover layout container. */
  class?: string;
  /** Optional inline style merged with `G2`. */
  style?: ViewStyle;
  testID?: string;
  children?: JSX.Element;
}

/**
 * Standard concentric inner container for `<Popover>` panels (`gap-0.5`, G² curvature).
 * Pair with `TonePopover` or `MOTION.popoverSlide(placement)` on any custom `<Popover>`.
 */
export function TonePopoverContent(props: TonePopoverContentProps): JSX.Element {
  return (
    <View
      testID={props.testID}
      style={{ ...G2, ...(props.style ?? {}) }}
      class={`flex-col gap-0.5 ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

export interface TonePopoverProps
  extends Omit<
    PopoverProps,
    "popupStyle" | "popupStartingClass" | "popupEndingClass" | "popupClass"
  > {
  /** Preferred side of the trigger (default `"bottom"`). Flip updates motion direction automatically. */
  placement?: Placement;
  align?: Align;
  offset?: number;
  /** Extra Tailwind classes appended to the restrained Tone UI panel chrome (`rounded-lg bg-panel ...`). */
  popupClass?: string;
  /** Extra inline styles merged after `MOTION.popoverSlide(...).style`. */
  popupStyle?: ViewStyle;
}

/**
 * Restrained Tone UI `<Popover>` wrapper with automatic `onPosition` direction tracking,
 * `140ms` micro-slide + `scale(0.98 -> 1)` entrance/exit, `reduceMotion()` guard, and
 * concentric `rounded-lg` / `p-1.5` chrome.
 */
export function TonePopover(props: TonePopoverProps): JSX.Element {
  const actualPlacement = signal<Placement>(props.placement ?? "bottom");
  const slideMotion = () => MOTION.popoverSlide(actualPlacement());

  return (
    <Popover
      open={props.open}
      defaultOpen={props.defaultOpen}
      placement={props.placement ?? "bottom"}
      align={props.align ?? "center"}
      offset={props.offset ?? 6}
      margin={props.margin}
      closeOnEscape={props.closeOnEscape}
      closeOnPressOutside={props.closeOnPressOutside}
      anchor={props.anchor}
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
      popupStyle={{ ...slideMotion().style, ...(props.popupStyle ?? {}) }}
      popupStartingClass={slideMotion().startingClass}
      popupEndingClass={slideMotion().endingClass}
      popupClass={`rounded-lg bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5 ${props.popupClass ?? ""}`}
      onOpenChange={props.onOpenChange}
      onOpen={props.onOpen}
      onClose={props.onClose}
      onCancel={props.onCancel}
      onPosition={(event) => {
        if (event.placement !== actualPlacement()) {
          actualPlacement.set(event.placement);
        }
        props.onPosition?.(event);
      }}
      trigger={props.trigger}
    >
      {props.children}
    </Popover>
  );
}
