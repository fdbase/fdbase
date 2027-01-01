/**
 * ToneCopyButton — Fixed-slot-width copy control (`ZC-03` & `ZC-31`).
 *
 * - Locks slot dimensions so `Copy -> Check` transition causes 0px horizontal layout shift.
 * - Plays a restrained 140ms micro-bounce (`scale: 0.78 -> 1`) on Check confirmation (honors `reduceMotion()`).
 * - Zero `opacity-70` graying.
 */
import {
  cleanup,
  Clipboard,
  createMotion,
  type JSX,
  type Placement,
  reduceMotion,
  signal,
  Text,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { MOTION, resolveMotionStyle } from "./motion";
import { ToneIcon } from "./ToneIcon";
import { ToneTooltip } from "./ToneTooltip";

export type ToneCopyButtonVariant = "ghost" | "secondary";
export type ToneCopyButtonSize = "sm" | "md" | "icon";

export interface ToneCopyButtonProps {
  /** Text (or lazy getter) written to the system clipboard on press. */
  text?: string | (() => string);
  /** Optional custom copy handler; overrides default clipboard write when provided. */
  onCopy?: () => void | Promise<void>;
  /** Called after copy succeeds. */
  onCopied?: () => void;
  /** Optional idle label; when omitted, renders a fixed square icon button. */
  label?: string;
  /** Optional copied state label (defaults to `label` when `label` is set). */
  copiedLabel?: string;
  /** Tooltip shown on hover. */
  tooltip?: string;
  tooltipPlacement?: Placement;
  accessibilityLabel?: string;
  variant?: ToneCopyButtonVariant;
  size?: ToneCopyButtonSize;
  /** Fixed minimum width class when `label` is displayed (prevents width jump across locales). */
  minWidthClass?: string;
  /** Duration in ms before returning to idle icon (default 1500ms). */
  resetDelayMs?: number;
  disabled?: boolean;
  testID?: string;
  class?: string;
}

const VARIANT_CLASSES: Record<ToneCopyButtonVariant, string> = {
  ghost:
    "bg-transparent hover:bg-tint-field active:bg-tint-strong active:scale-[0.98]",
  secondary:
    "bg-tint-field hover:bg-tint-strong active:scale-[0.98] disabled:bg-tint-group",
};

async function writeToClipboard(content: string): Promise<void> {
  if (typeof Clipboard.writeText === "function") {
    await Clipboard.writeText(content);
    return;
  }
  const fallback = (
    Clipboard as unknown as { write?: (item: { text: string }) => Promise<void> }
  ).write;
  if (typeof fallback === "function") {
    await fallback({ text: content });
  }
}

export function ToneCopyButton(props: ToneCopyButtonProps): JSX.Element {
  const copied = signal(false);
  const iconMotion = createMotion();
  let resetTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (resetTimer !== null) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
  });

  const variant = () => props.variant ?? "ghost";
  const hasLabel = () => Boolean(props.label);
  const size = () => props.size ?? (hasLabel() ? "sm" : "icon");
  const iconSize = () => (size() === "md" ? 14 : 13);

  const slotClass = () => {
    if (!hasLabel()) {
      return size() === "md" ? "h-8 w-8 rounded-md shrink-0" : "h-7 w-7 rounded-sm shrink-0";
    }
    const base = size() === "md" ? "h-8 px-2.5 rounded-md shrink-0" : "h-7 px-2 rounded-sm shrink-0";
    return `${base} ${props.minWidthClass ?? "min-w-[76px]"}`;
  };

  const handlePress = async (): Promise<void> => {
    if (props.disabled) return;
    try {
      if (props.onCopy) {
        await props.onCopy();
      } else {
        const value = typeof props.text === "function" ? props.text() : (props.text ?? "");
        await writeToClipboard(value);
      }
      copied.set(true);
      if (!reduceMotion()) {
        void iconMotion.play({
          keyframes: { scale: [0.78, 1], opacity: [0.7, 1] },
          duration: 140,
          easing: [0.22, 1, 0.36, 1],
        });
      }
      props.onCopied?.();
      if (resetTimer !== null) {
        clearTimeout(resetTimer);
      }
      resetTimer = setTimeout(() => {
        copied.set(false);
        resetTimer = null;
      }, props.resetDelayMs ?? 1500);
    } catch {
      // Clipboard failure degrades silently without leaving button stuck in copied state.
      copied.set(false);
    }
  };

  return (
    <Button
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.tooltip ?? props.label ?? "Copy"}
      tooltip={
        props.tooltip ? (
          <ToneTooltip
            label={props.tooltip}
            placement={props.tooltipPlacement ?? "top"}
          />
        ) : undefined
      }
      testID={props.testID}
      onPress={() => {
        void handlePress();
      }}
      style={resolveMotionStyle(MOTION.press)}
      class={`flex-row items-center justify-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring ${slotClass()} ${VARIANT_CLASSES[variant()]} ${props.class ?? ""}`}
    >
      <View
        style={reduceMotion() ? undefined : iconMotion.style}
        class="items-center justify-center shrink-0"
      >
        <ToneIcon
          name={copied() ? "check" : "copy"}
          size={iconSize()}
          class={copied() ? "tint-added" : "tint-ink-secondary"}
        />
      </View>
      <If when={hasLabel()}>
        <Text
          class={`text-xs font-medium truncate ${copied() ? "text-added" : "text-ink-secondary"}`}
        >
          {copied() ? (props.copiedLabel ?? props.label) : props.label}
        </Text>
      </If>
    </Button>
  );
}
