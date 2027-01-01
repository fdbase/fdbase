/**
 * ToneSwitch — Native NSH Switch with Apple-grade horizontal thumb slide,
 * subtle press stretch (`active:scale-x-125`), `reduceMotion()` guard, and WCAG AAA contrast.
 */
import { type JSX, reduceMotion, View } from "nsh";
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
  const trackMotion = () => (reduceMotion() ? "" : "transition-colors duration-150");
  const thumbMotion = () => (reduceMotion() ? "" : "active:scale-x-125 transition-transform duration-150");

  return (
    <Switch
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
      hitSlop={6}
      trackClass={`${isSm() ? "w-9 h-5" : "w-10 h-6"} rounded-full p-0.5 shrink-0 ${trackMotion()} ${props.checked ? "bg-primary" : "bg-tint-strong"}`}
      thumbClass={`${isSm() ? "w-4 h-4" : "w-5 h-5"} rounded-full shadow-tone-s origin-left checked:origin-right checked:translate-x-4 ${thumbMotion()} ${props.checked ? "bg-primary-foreground" : "bg-white"}`}
      thumb={
        <View
          testID={props.testID ? `${props.testID}-thumb` : undefined}
          class={`w-full h-full rounded-full ${props.checked ? "bg-primary-foreground" : "bg-white"}`}
        />
      }
      onChange={({ checked }) => props.onChange(checked)}
    />
  );
}
