/**
 * ToneInput — Native text field with built-in CJK IME composition guard (#7538 / P1-11).
 *
 * Uses per-field reactive tracking:
 * - `onChange` mirrors raw text changes.
 * - `onCommittedChange` fires ONLY when IME composition is inactive (and flushes on commit),
 *   preventing premature search/filter requests during Chinese/Japanese pinyin input.
 * - `onSubmit` never triggers while IME composition is active.
 */
import { type InputRef, type JSX, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { MOTION } from "./motion";

export interface ToneInputProps {
  value?: string;
  defaultValue?: string;
  label?: string;
  placeholder?: string;
  error?: string | null;
  multiline?: boolean;
  masked?: boolean;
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
  let composing = false;
  let latestValue = props.value ?? props.defaultValue ?? "";

  return (
    <View class={`gap-1 ${props.class ?? ""}`}>
      <If when={Boolean(props.label)}>
        <Text class="text-xs font-medium text-ink-secondary">{props.label}</Text>
      </If>
      <View
        style={MOTION.hover}
        class={`flex-row items-center gap-2 rounded-[8px] bg-tint-field px-2.5 ${props.multiline ? "py-2 items-start border border-border" : "h-8"} ${focused() ? "outline-2 outline-ring bg-composer" : ""} ${props.error ? "outline-1 outline-destructive" : ""}`}
      >
        <If when={Boolean(props.prefix)}>{props.prefix}</If>
        <Input
          ref={(node) => props.ref?.(node)}
          value={props.value}
          defaultValue={props.defaultValue}
          placeholder={props.placeholder}
          multiline={props.multiline}
          masked={props.masked}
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
        <If when={Boolean(props.suffix)}>{props.suffix}</If>
      </View>
      <If when={Boolean(props.error)}>
        <Text class="text-xs text-destructive">{props.error}</Text>
      </If>
    </View>
  );
}
