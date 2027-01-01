/**
 * ToneInput — Native text field with built-in CJK IME composition guard (#7538 / P1-11)
 * and optional password/API-key reveal toggle (`ZC-28`).
 *
 * Uses per-field reactive tracking:
 * - `onChange` mirrors raw text changes.
 * - `onCommittedChange` fires ONLY when IME composition is inactive (and flushes on commit),
 *   preventing premature search/filter requests during Chinese/Japanese pinyin input.
 * - `onSubmit` never triggers while IME composition is active.
 */
import { type InputRef, type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { MOTION, resolveMotionStyle } from "./motion";
import { ToneIcon } from "./ToneIcon";

export interface ToneInputProps {
  value?: string;
  defaultValue?: string;
  label?: string;
  placeholder?: string;
  error?: string | null;
  multiline?: boolean;
  masked?: boolean;
  /** Enables an inline eye/eye-off button to toggle plaintext visibility for passwords/API keys. */
  revealToggle?: boolean;
  revealLabel?: string;
  hideLabel?: string;
  readonly?: boolean;
  autoFocus?: boolean;
  autoCorrect?: boolean;
  spellCheck?: boolean;
  submitBehavior?: "submit" | "blurAndSubmit" | "newline";
  accessibilityLabel?: string;
  testID?: string;
  class?: string;
  inputClass?: string;
  prefix?: JSX.Element;
  suffix?: JSX.Element;
  ref?: (node: InputRef) => void;
  onChange?: (value: string) => void;
  onCommittedChange?: (value: string) => void;
  onSubmit?: (value: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
}

export function ToneInput(props: ToneInputProps): JSX.Element {
  const focused = signal(false);
  const revealed = signal(false);
  let composing = false;
  let latestValue = props.value ?? props.defaultValue ?? "";

  const isMasked = () => {
    if (props.revealToggle) {
      return !revealed();
    }
    return Boolean(props.masked);
  };

  return (
    <View class={`gap-1 ${props.class ?? ""}`}>
      <If when={Boolean(props.label)}>
        <Text class="text-xs font-medium text-ink-secondary">{props.label}</Text>
      </If>
      <View
        style={resolveMotionStyle(MOTION.hover)}
        class={`flex-row items-center gap-2 rounded-md bg-tint-field px-2.5 ${props.multiline ? "py-2 items-start" : "h-8"} ${focused() ? "outline-2 outline-ring bg-composer" : ""} ${props.error ? "outline-1 outline-destructive" : ""}`}
      >
        <If when={Boolean(props.prefix)}>{props.prefix}</If>
        <Input
          ref={(node) => props.ref?.(node)}
          value={props.value}
          defaultValue={props.defaultValue}
          placeholder={props.placeholder}
          multiline={props.multiline}
          masked={isMasked()}
          readonly={props.readonly}
          autoFocus={props.autoFocus}
          autoCorrect={props.autoCorrect ?? false}
          spellCheck={props.spellCheck ?? false}
          submitBehavior={props.submitBehavior ?? (props.multiline ? "newline" : "submit")}
          accessibilityLabel={props.accessibilityLabel ?? props.label ?? props.placeholder}
          testID={props.testID}
          class={`flex-1 text-base text-foreground placeholder:text-ink-tertiary ${props.inputClass ?? ""}`}
          onFocus={() => {
            focused.set(true);
            props.onFocus?.();
          }}
          onBlur={() => {
            focused.set(false);
            props.onBlur?.();
          }}
          onCompositionChange={({ composing: isComp }) => {
            composing = isComp;
            if (!isComp) {
              props.onCommittedChange?.(latestValue);
            }
          }}
          onChange={({ value }) => {
            latestValue = value;
            props.onChange?.(value);
            if (!composing) {
              props.onCommittedChange?.(value);
            }
          }}
          onSubmit={({ text }) => {
            if (composing) return;
            props.onSubmit?.(text);
          }}
        />
        <If when={Boolean(props.revealToggle && !props.multiline)}>
          <Button
            accessibilityLabel={
              revealed()
                ? (props.hideLabel ?? "Hide secret")
                : (props.revealLabel ?? "Show secret")
            }
            testID={props.testID ? `${props.testID}-reveal-toggle` : undefined}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => revealed.set(!revealed())}
            class="h-6 w-6 shrink-0 rounded-sm items-center justify-center bg-transparent hover:bg-tint-strong active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ToneIcon
              name={revealed() ? "eye-off" : "eye"}
              size={14}
              class="tint-ink-secondary"
            />
          </Button>
        </If>
        <If when={Boolean(props.suffix)}>{props.suffix}</If>
      </View>
      <If when={Boolean(props.error)}>
        <Text class="text-xs text-destructive">{props.error}</Text>
      </If>
    </View>
  );
}
