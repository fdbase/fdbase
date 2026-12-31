/**
 * ToneSwitch — Native NSH Switch with Apple-grade horizontal thumb slide,
 * subtle press stretch (`active:scale-x-125`), and WCAG AAA Light/Dark contrast.
 */
import { type JSX } from "nsh";
import { Switch } from "nsh/base";

export type ToneSwitchSize = "sm" | "md";

export interface ToneSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  size?: ToneSwitchSize;
  disabled?: boolean;
  accessibilityLabel?: string;
  testID?: string;
}

export function ToneSwitch(props: ToneSwitchProps): JSX.Element {
  const isSm = () => props.size === "sm";

  return (
    <Switch
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
      hitSlop={6}
      trackClass={`${isSm() ? "w-9 h-5" : "w-10 h-6"} rounded-full bg-tint-strong checked:bg-primary p-0.5 transition-colors duration-150 shrink-0`}
      thumbClass={`${isSm() ? "w-4 h-4" : "w-5 h-5"} rounded-full bg-white dark:bg-foreground checked:bg-primary-foreground shadow-tone-s checked:translate-x-4 origin-left checked:origin-right active:scale-x-125 transition-transform duration-150`}
      onChange={({ checked }) => props.onChange(checked)}
    />
  );
}
