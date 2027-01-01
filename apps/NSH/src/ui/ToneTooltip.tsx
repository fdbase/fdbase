/**
 * ToneTooltip — Native macOS 120fps hover tooltip built on `nsh/base` Tooltip (ZC-31, ZC-25).
 * Pass directly to any `<Button>` or `<View>`'s `tooltip` prop:
 *   `<Button tooltip={<ToneTooltip label="对话" shortcut="⌘6" placement="right" />} />`
 * Uses direction-aware slide classes, 320ms rest delay, semantic `rounded-sm`, and `reduceMotion()`.
 */
import { type JSX, type Placement, Text } from "nsh";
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
  const motionClasses = () => directionalPopupClasses(placement());

  return (
    <Tooltip
      placement={placement()}
      offset={props.offset ?? 6}
      delay={props.delay ?? 320}
      disabled={props.disabled}
      style={resolveMotionStyle(MOTION.popover)}
      startingClass={motionClasses().startingClass}
      endingClass={motionClasses().endingClass}
      class="flex-row items-center gap-1.5 rounded-sm bg-popover border border-outline shadow-tone-s px-2 py-1"
    >
      <Text class="text-xs font-medium text-popover-foreground">{props.label}</Text>
      <If when={Boolean(props.shortcut)}>
        <Text class="text-xs font-mono text-ink-tertiary tabular-nums">{props.shortcut}</Text>
      </If>
    </Tooltip>
  );
}
