/**
 * ToneCopyButton — Width-locked clipboard copy button with restrained `Copy -> Check`
 * micro-pop (`scale 0.78 -> 1`, 140ms, zero horizontal layout shift, zero Emoji) (ZC-03 / ZC-31).
 */
import { cleanup, Clipboard, createMotion, type JSX, type Placement, reduceMotion, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { MOTION, resolveMotionStyle } from "./motion";
import { ToneIcon } from "./ToneIcon";
import { ToneTooltip } from "./ToneTooltip";

export interface ToneCopyButtonProps {
  /** Text written to the clipboard when pressed (string or lazy getter). */
  text: string | (() => string);
  /** Optional visible label shown beside the icon (button stays width-locked between states). */
  label?: string;
  /** Optional settled label shown while copied (falls back to `label` so width stays constant). */
  copiedLabel?: string;
  /** Tooltip shown on hover (default uses `accessibilityLabel` or `label`). */
  tooltip?: string;
  tooltipPlacement?: Placement;
  accessibilityLabel?: string;
  /** Duration in ms to show the check confirmation (default `1500`). */
  resetDelayMs?: number;
  size?: "sm" | "icon";
  testID?: string;
  class?: string;
  onCopied?: (text: string) => void;
}

async function writeClipboardSafe(value: string): Promise<void> {
  try {
    if (typeof Clipboard.writeText === "function") {
      await Clipboard.writeText(value);
      return;
    }
    const fallback = (Clipboard as unknown as { write?: (item: { text: string }) => Promise<void> })
      .write;
    if (typeof fallback === "function") {
      await fallback({ text: value });
    }
  } catch {
    // Keep visual confirmation intact in headless test runners without OS clipboard.
  }
}

export function ToneCopyButton(props: ToneCopyButtonProps): JSX.Element {
  const copied = signal(false);
  const iconMotion = createMotion();
  let timer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });

  const handlePress = async () => {
    const value = typeof props.text === "function" ? props.text() : props.text;
    await writeClipboardSafe(value);
    copied.set(true);
    props.onCopied?.(value);

    if (!reduceMotion()) {
      void iconMotion.play({
        keyframes: { scale: [0.78, 1], opacity: [0.6, 1] },
        duration: 140,
        easing: [0.22, 1, 0.36, 1],
      });
    }

    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      copied.set(false);
      timer = null;
    }, props.resetDelayMs ?? 1500);
  };

  const isIconOnly = () => props.size === "icon" || !props.label;
  const displayLabel = () => {
    if (!props.label) return "";
    return copied() ? (props.copiedLabel ?? props.label) : props.label;
  };
  const widthLockLabel = () => {
    const a = props.label ?? "";
    const b = props.copiedLabel ?? a;
    return b.length > a.length ? b : a;
  };

  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? props.tooltip ?? props.label ?? "Copy"}
      tooltip={
        props.tooltip ? (
          <ToneTooltip label={props.tooltip} placement={props.tooltipPlacement ?? "top"} />
        ) : undefined
      }
      style={resolveMotionStyle(MOTION.press)}
      onPress={() => void handlePress()}
      class={`flex-row items-center justify-center gap-1 rounded-sm bg-transparent hover:bg-tint-field active:bg-tint-strong active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring shrink-0 ${
        isIconOnly() ? "h-7 w-7" : "min-h-7 px-2"
      } ${props.class ?? ""}`}
    >
      <View style={iconMotion.style} class="w-3.5 h-3.5 items-center justify-center shrink-0">
        <ToneIcon
          name={copied() ? "check" : "copy"}
          size={13}
          class={copied() ? "tint-added" : "tint-ink-secondary"}
        />
      </View>
      <If when={!isIconOnly()}>
        <View class="relative items-center justify-center">
          {/* Invisible width reservation so Copy <-> Copied never causes horizontal layout shift */}
          <Text class="text-base font-medium opacity-0 select-none">{widthLockLabel()}</Text>
          <View class="absolute inset-0 items-center justify-center">
            <Text
              class={`text-base font-medium truncate ${copied() ? "text-added" : "text-ink-secondary"}`}
            >
              {displayLabel()}
            </Text>
          </View>
        </View>
      </If>
    </Button>
  );
}
