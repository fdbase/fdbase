/**
 * ToneTooltip — Native macOS 120fps hover tooltip built on `nsh/base` Tooltip (`ZC-25` & `ZC-31`).
 * Default delay 320ms, directional 4px + scale-[0.98] motion, and `reduceMotion()` zeroing.
 */
import { type JSX, type Placement, reduceMotion, Text } from "nsh";
import { Tooltip } from "nsh/base";
import { directionalPopupClasses, MOTION, resolveMotionStyle } from "./motion";

export interface ToneTooltipProps {
  label: string;
  shortcut?: string;
  placement?: Placement;
  offset?: number;
  delay?: number;
  disabled?: boolean;
}

export function ToneTooltip(props: ToneTooltipProps): JSX.Element {
  const placement = () => props.placement ?? "bottom";
  const popupClasses = () => directionalPopupClasses(placement());

  return (
    <Tooltip
      placement={placement()}
      offset={props.offset ?? 6}
      delay={props.delay ?? 320}
      disabled={props.disabled}
      style={resolveMotionStyle(MOTION.popover, { transitionDuration: 0 })}
      startingClass={reduceMotion() ? "opacity-0" : popupClasses().startingClass}
      endingClass={reduceMotion() ? "opacity-0" : popupClasses().endingClass}
      class="flex-row items-center gap-1.5 rounded-sm bg-popover border border-outline shadow-tone-s px-2 py-1"
    >
      <Text class="text-xs font-medium text-popover-foreground">{props.label}</Text>
      <If when={Boolean(props.shortcut)}>
        <Text class="text-xs font-mono text-ink-tertiary tabular-nums">{props.shortcut}</Text>
      </If>
    </Tooltip>
  );
}
