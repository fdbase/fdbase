/**
 * ScrollToBottomPill, StreamWaitingRow & StreamingCaret (`ZC-02`).
 *
 * Shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`):
 * - `ScrollToBottomPill`: Monochrome floating jump-to-bottom pill with `tabular-nums`
 *   unread count and live-only entrance motion.
 * - `StreamWaitingRow`: TTFT waiting placeholder locked to first-line height (`min-h-[26px]` +
 *   16px monochrome indicator slot) using 30Hz low-frequency breathing (`1400ms`), paused when
 *   `!windowActive()`, degraded to static high-contrast indicator under `reduceMotion()`.
 * - `StreamingCaret`: `h-3.5` streaming cursor (`850ms`, `frameRate: 30`), static under
 *   `reduceMotion()`, 0px jump on stream finish.
 */
import { cleanup, createMotion, effect, type JSX, reduceMotion, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { windowActive } from "../../lib/store";
import { ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  createFloatingPillMotion,
  createRestrainedBreathMotion,
  G2,
  resolveMotionStyle,
} from "./motionPresets";

/* ── 1. ScrollToBottomPill ────────────────────────────────────────────── */

export interface ScrollToBottomPillProps {
  visible: boolean;
  unreadCount?: number;
  isLive?: boolean;
  onPress: () => void;
  testID?: string;
  class?: string;
}

export function ScrollToBottomPill(props: ScrollToBottomPillProps): JSX.Element {
  const pillMotion = createFloatingPillMotion(props.isLive !== false);
  const isEn = () => resolvedLocale() === "en";
  const unread = () =>
    typeof props.unreadCount === "number" && Number.isFinite(props.unreadCount)
      ? Math.max(0, Math.floor(props.unreadCount))
      : 0;

  const label = () => {
    const count = unread();
    if (isEn()) {
      return count > 0 ? `${count} new · Jump to bottom` : "Jump to bottom";
    }
    return count > 0 ? `${count} 条新消息 · 回到底部` : "回到底部";
  };

  return (
    <If when={props.visible}>
      <View
        style={{ ...G2, ...pillMotion.style }}
        class={`self-center ${props.class ?? ""}`}
      >
        <Button
          testID={props.testID ?? "scroll-to-bottom-pill"}
          accessibilityLabel={label()}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={props.onPress}
          class="h-8 px-3 rounded-full bg-surface border border-outline shadow-tone-s hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ToneIcon name="arrow-down" size={13} class="tint-foreground shrink-0" />
          <Text class="text-xs font-medium text-foreground tabular-nums">{label()}</Text>
        </Button>
      </View>
    </If>
  );
}

/* ── 2. StreamWaitingRow (TTFT height-locked 30Hz low-freq breath) ────── */

export interface StreamWaitingRowProps {
  label?: string;
  testID?: string;
  class?: string;
}

export function StreamWaitingRow(props: StreamWaitingRowProps): JSX.Element {
  const breath = createRestrainedBreathMotion({
    duration: 1400,
    minOpacity: 0.38,
    maxOpacity: 0.92,
  });

  effect(() => {
    if (windowActive() && !reduceMotion()) {
      breath.start();
    } else {
      breath.stop();
    }
  });

  cleanup(() => {
    breath.stop();
  });

  const isEn = () => resolvedLocale() === "en";
  const displayLabel = () => props.label?.trim() || (isEn() ? "Thinking…" : "正在生成…");

  return (
    <View
      testID={props.testID ?? "stream-waiting-row"}
      class={`min-h-[26px] flex-row items-center gap-2 ${props.class ?? ""}`}
    >
      <View
        style={breath.style}
        class="w-4 h-4 items-center justify-center shrink-0"
      >
        <View
          class={`w-2 h-2 rounded-full ${
            reduceMotion() ? "bg-foreground" : "bg-ink-secondary"
          }`}
        />
      </View>
      <Text
        style={breath.style}
        class="text-sm text-ink-secondary leading-[1.72]"
      >
        {displayLabel()}
      </Text>
    </View>
  );
}

/* ── 3. StreamingCaret (850ms 30Hz cursor, static under reduceMotion) ─── */

export interface StreamingCaretProps {
  active?: boolean;
  testID?: string;
  class?: string;
}

export function StreamingCaret(props: StreamingCaretProps): JSX.Element {
  const caretMotion = createMotion();

  effect(() => {
    const isActive = props.active !== false;
    if (isActive && windowActive() && !reduceMotion()) {
      void caretMotion.play({
        keyframes: { opacity: [1, 1, 0.15, 0.15, 1] },
        duration: 850,
        iterations: Infinity,
        easing: "linear",
        frameRate: 30,
      });
    } else {
      try {
        caretMotion.stop();
      } catch {
        // Headless test harnesses without native animation driver degrade silently.
      }
    }
  });

  cleanup(() => {
    try {
      caretMotion.stop();
    } catch {
      // ignore
    }
  });

  return (
    <If when={props.active !== false}>
      <View
        testID={props.testID ?? "streaming-caret"}
        style={reduceMotion() ? undefined : caretMotion.style}
        class={`h-3.5 w-[2px] rounded-full bg-foreground shrink-0 ${props.class ?? ""}`}
      />
    </If>
  );
}
