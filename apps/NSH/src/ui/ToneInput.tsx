/**
 * ToneInput — Native text field with built-in CJK IME composition guard (#7538 / P1-11),
 * optional password/secret reveal toggle (zero Emoji, pure `<ToneIcon>`), smart paste hook,
 * and concentric `rounded-md` (10px) G² curvature (ZC-25 / ZC-28).
 *
 * Uses per-field reactive tracking:
 * - `onChange` mirrors raw text changes.
 * - `onCommittedChange` fires ONLY when IME composition is inactive (and flushes on commit),
 *   preventing premature search/filter requests during Chinese/Japanese pinyin input.
 * - `onSubmit` never triggers while IME composition is active.
 */
import { type InputRef, type JSX, type PasteBehavior, type PasteEvent, signal, Text, View } from "nsh";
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
  /** Shows an inline eye/eye-off toggle button when `masked` is true (single-line inputs). */
  revealToggle?: boolean;
  /** Accessible label for the reveal button when masked (default `"Show value"`). */
  revealLabel?: string;
  /** Accessible label for the hide button when revealed (default `"Hide value"`). */
  hideLabel?: string;
  readonly?: boolean;
  /** Uses a quiet hairline border at rest and subtle border emphasis on focus (no heavy focus ring). */
  subtleFocus?: boolean;
  autoFocus?: boolean;
  autoCorrect?: boolean;
  spellCheck?: boolean;
  submitBehavior?: "submit" | "blurAndSubmit" | "newline";
  /** Controls whether native paste inserts text (`"insert"`) or only reports (`"report"`). */
  pasteBehavior?: PasteBehavior;
  /** Maximum pasted file byte size read into `PasteEvent.files`. */
  pasteMaxSize?: number;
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
  /** Smart paste callback receiving native `PasteEvent` (`text`, `html`, `files`, `uris`, `tooLarge`). */
  onPaste?: (event: PasteEvent) => void;
  onFocus?: () => void;
  onBlur?: () => void;
}

export function ToneInput(props: ToneInputProps): JSX.Element {
  const focused = signal(false);
  const revealed = signal(false);
  let composing = false;
  let latestValue = props.value ?? props.defaultValue ?? "";

  const showRevealToggle = () => Boolean(props.masked && props.revealToggle && !props.multiline);
  const effectiveMasked = () => Boolean(props.masked && !revealed());

  return (
    <View class={`gap-1 ${props.class ?? ""}`}>
      <If when={Boolean(props.label)}>
        <Text class="text-sm font-medium text-ink-secondary">{props.label}</Text>
      </If>
      <View
        style={resolveMotionStyle(MOTION.hover)}
        class={`flex-row items-center gap-2 rounded-md bg-tint-field px-2.5 ${
          props.multiline
            ? "py-2 items-start border border-border"
            : props.subtleFocus
              ? "h-8 border border-border"
              : "h-8"
        } ${
          focused()
            ? props.subtleFocus
              ? "border-outline bg-composer"
              : "outline-2 outline-ring bg-composer"
            : ""
        } ${props.error ? "outline-1 outline-destructive" : ""}`}
      >
        <If when={Boolean(props.prefix)}>{props.prefix}</If>
        <Input
          ref={(node) => props.ref?.(node)}
          value={props.value}
          defaultValue={props.defaultValue}
          placeholder={props.placeholder}
          multiline={props.multiline}
          masked={effectiveMasked()}
          readonly={props.readonly}
          autoFocus={props.autoFocus}
          autoCorrect={props.autoCorrect ?? false}
          spellCheck={props.spellCheck ?? false}
          submitBehavior={props.submitBehavior ?? (props.multiline ? "newline" : "submit")}
          pasteBehavior={props.pasteBehavior}
          pasteMaxSize={props.pasteMaxSize}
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
          onPaste={(event) => {
            props.onPaste?.(event);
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
        <If when={showRevealToggle()}>
          <Button
            testID={props.testID ? `${props.testID}-reveal-toggle` : undefined}
            accessibilityLabel={
              revealed()
                ? (props.hideLabel ?? "Hide value")
                : (props.revealLabel ?? "Show value")
            }
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => revealed.set(!revealed())}
            class="h-6 w-6 shrink-0 items-center justify-center rounded-xs bg-transparent hover:bg-tint-strong active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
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
        <Text class="text-sm text-destructive">{props.error}</Text>
      </If>
    </View>
  );
}
