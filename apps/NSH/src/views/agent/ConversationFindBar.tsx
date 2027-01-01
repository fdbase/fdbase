/**
 * ConversationFindBar — In-page `⌘F` conversation search bar (`ZC-33`).
 *
 * - IME-safe query input via `<ToneInput onCommittedChange>` (no premature search during pinyin).
 * - `tabular-nums` match counter (`3 / 12` or `0 / 0`).
 * - Registers on `EscapeDismissStack` Layer 2 (`registerEscapeDismiss(2, ...)`) so `Esc`
 *   cleanly dismisses ONLY the find bar without aborting active streams or exiting Zen mode.
 * - Supports `Enter` (next match) and `Shift+Enter` (previous match).
 * - ZERO `bg-tint-field border`, ZERO `text-[11px]`, ZERO emoji, bilingual zh/en.
 */
import { cleanup, effect, type InputRef, type JSX, keymap, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { registerEscapeDismiss } from "../../lib/shortcuts";
import { ToneIcon, ToneInput } from "../../ui";
import {
  AGENT_MOTION,
  createFloatingPillMotion,
  G2,
  resolveMotionStyle,
} from "./motionPresets";

export interface ConversationFindBarProps {
  open: boolean;
  query: string;
  totalMatches: number;
  /** 0-based active match index (`-1` when no match). */
  activeMatchIndex: number;
  onQueryChange: (query: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  testIDPrefix?: string;
}

export function ConversationFindBar(props: ConversationFindBarProps): JSX.Element {
  const rawQuery = signal(props.query);
  const inputFocused = signal(false);
  let inputRef: InputRef | null = null;
  const barMotion = createFloatingPillMotion(true);

  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? "conversation-find-bar";

  effect(() => {
    if (props.query !== rawQuery()) {
      rawQuery.set(props.query);
    }
  });

  let unregisterEsc: (() => void) | null = null;
  let unbindShiftEnter: (() => void) | null = null;

  const clearHandlers = () => {
    if (unregisterEsc) {
      unregisterEsc();
      unregisterEsc = null;
    }
    if (unbindShiftEnter) {
      unbindShiftEnter();
      unbindShiftEnter = null;
    }
  };

  effect(() => {
    clearHandlers();
    if (!props.open) return;

    unregisterEsc = registerEscapeDismiss(
      2,
      () => {
        if (!props.open) return false;
        props.onClose();
        return true;
      },
      `find-bar-esc-${prefix()}`,
    );

    if (inputFocused()) {
      try {
        unbindShiftEnter = keymap.bind(
          "shift+enter",
          () => {
            if (props.totalMatches > 0) props.onPrev();
          },
          { overFocused: true },
        );
      } catch {
        unbindShiftEnter = null;
      }
    }
  });

  cleanup(() => {
    clearHandlers();
  });

  const counterText = (): string => {
    const q = props.query.trim();
    if (!q) return "";
    if (props.totalMatches <= 0) {
      return isEn() ? "0 / 0" : "0 / 0";
    }
    const displayIdx = Math.min(props.totalMatches, Math.max(1, props.activeMatchIndex + 1));
    return `${displayIdx} / ${props.totalMatches}`;
  };

  const hasMatches = () => props.totalMatches > 0;

  return (
    <If when={props.open}>
      <View
        testID={prefix()}
        style={{ ...G2, ...barMotion.style }}
        class="w-full max-w-[380px] rounded-xl bg-sheet border border-outline shadow-tone-m px-2.5 py-1.5 flex-row items-center gap-1.5"
      >
        <ToneInput
          ref={(node) => {
            inputRef = node;
          }}
          value={rawQuery()}
          autoFocus
          placeholder={isEn() ? "Find in conversation…" : "在当前对话中查找…"}
          accessibilityLabel={isEn() ? "Find in conversation" : "在当前对话中查找"}
          testID={`${prefix()}-input`}
          class="flex-1 min-w-0"
          prefix={<ToneIcon name="search" size={13} class="tint-ink-tertiary shrink-0" />}
          onFocus={() => inputFocused.set(true)}
          onBlur={() => inputFocused.set(false)}
          onChange={(val) => rawQuery.set(val)}
          onCommittedChange={(val) => props.onQueryChange(val)}
          onSubmit={() => {
            inputRef?.commitComposition?.();
            if (hasMatches()) props.onNext();
          }}
        />

        <If when={Boolean(counterText())}>
          <Text
            testID={`${prefix()}-count`}
            class={`text-xs font-mono tabular-nums px-1 shrink-0 ${
              hasMatches() ? "text-ink-secondary" : "text-destructive"
            }`}
          >
            {counterText()}
          </Text>
        </If>

        <View class="flex-row items-center gap-0.5 shrink-0">
          <Button
            testID={`${prefix()}-prev`}
            disabled={!hasMatches()}
            accessibilityLabel={isEn() ? "Previous match" : "上一处匹配"}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={props.onPrev}
            class="h-7 w-7 rounded-sm items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ToneIcon
              name="chevron-up"
              size={14}
              class={hasMatches() ? "tint-ink-secondary" : "tint-ink-tertiary"}
            />
          </Button>
          <Button
            testID={`${prefix()}-next`}
            disabled={!hasMatches()}
            accessibilityLabel={isEn() ? "Next match" : "下一处匹配"}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={props.onNext}
            class="h-7 w-7 rounded-sm items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ToneIcon
              name="chevron-down"
              size={14}
              class={hasMatches() ? "tint-ink-secondary" : "tint-ink-tertiary"}
            />
          </Button>
          <Button
            testID={`${prefix()}-close`}
            accessibilityLabel={isEn() ? "Close find bar" : "关闭查找栏"}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={props.onClose}
            class="h-7 w-7 rounded-sm items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ToneIcon name="x" size={14} class="tint-ink-secondary" />
          </Button>
        </View>
      </View>
    </If>
  );
}
