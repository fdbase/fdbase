/**
 * ToneTooltip — Native macOS 120fps hover tooltip built on `nsh/base` Tooltip.
 * Pass directly to any `<Button>` or `<View>`'s `tooltip` prop:
 *   `<Button tooltip={<ToneTooltip label="对话" shortcut="⌘6" placement="right" />} />`
 * Automatically inherits NSH's 300ms hover grace period (instant glide across adjacent icons).
 */
import { type JSX, type Placement, Text } from "nsh";
import { Tooltip } from "nsh/base";
import { MOTION } from "./motion";

export interface ToneTooltipProps {
  label: string;
  shortcut?: string;
  placement?: Placement;
  offset?: number;
  delay?: number;
  disabled?: boolean;
}

export function ToneTooltip(props: ToneTooltipProps): JSX.Element {
  return (
    <Tooltip
      placement={props.placement ?? "bottom"}
      offset={props.offset ?? 6}
      delay={props.delay ?? 420}
      disabled={props.disabled}
      style={MOTION.popover}
      startingClass="opacity-0 scale-[0.96]"
      endingClass="opacity-0 scale-[0.96]"
      class="flex-row items-center gap-1.5 rounded-[8px] bg-popover border border-outline shadow-tone-s px-2 py-1"
    >
      <Text class="text-xs font-medium text-popover-foreground">{props.label}</Text>
      <If when={Boolean(props.shortcut)}>
        <Text class="text-xs font-mono text-ink-tertiary tabular-nums">{props.shortcut}</Text>
      </If>
    </Tooltip>
  );
}
