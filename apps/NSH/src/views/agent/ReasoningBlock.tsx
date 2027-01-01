/**
 * ReasoningBlock — ZCode-style native thinking/reasoning panel (`ZC-04` & `ZC-31`).
 *
 * Shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`):
 * - Default collapsed (`<=32px` compact single-line pill) displaying live tail excerpt
 *   (`resolveReasoningLiveTailExcerpt`) while streaming.
 * - Native `<Collapsible reveal revealSpring={{ stiffness: 420, damping: 34 }}>` (0-JS reveal,
 *   zero global `animateAgentLayout` calls inside streaming lists).
 * - Expanded content capped at `max-h-[220px]` inside a clean solid `bg-surface` scroll box
 *   (ZERO `bg-tint-field border` stacking, ZERO `text-[11px]`).
 * - Elapsed timer throttled to `250ms` and paused whenever collapsed OR `!windowActive()`,
 *   recomputing lossless elapsed time from wall clock on expand / refocus / completion.
 */
import { cleanup, computed, effect, type JSX, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { t } from "../../lib/i18n";
import { windowActive } from "../../lib/store";
import { ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  COLLAPSIBLE_REVEAL_SPRING,
  createRestrainedBreathMotion,
  G2,
  resolveMotionStyle,
} from "./motionPresets";
import {
  formatReasoningElapsed,
  resolveReasoningLiveTailExcerpt,
} from "./zcodeChatModel";

export const REASONING_TIMER_INTERVAL_MS = 250;

export interface ReasoningBlockProps {
  thinking: string;
  streaming?: boolean;
  elapsedMs?: number | null;
  /** Defaults to `false` (collapsed `<=32px` single-line pill with live tail excerpt). */
  defaultExpanded?: boolean;
  testIDPrefix?: string;
}

export function ReasoningBlock(props: ReasoningBlockProps): JSX.Element {
  const expanded = signal<boolean>(Boolean(props.defaultExpanded));
  const timerElapsedMs = signal<number>(0);

  const breath = createRestrainedBreathMotion({
    duration: 1400,
    minOpacity: 0.42,
    maxOpacity: 0.92,
  });

  let startedAt: number | null = props.streaming ? Date.now() - (props.elapsedMs ?? 0) : null;
  let finalMeasuredMs = props.elapsedMs ?? 0;
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const syncElapsedFromClock = () => {
    if (startedAt === null) return;
    const elapsed = Math.max(100, Date.now() - startedAt);
    finalMeasuredMs = elapsed;
    timerElapsedMs.set(elapsed);
  };

  effect(() => {
    const isStreaming = Boolean(props.streaming);
    const isOpen = expanded();
    const focused = windowActive();
    const providedMs = props.elapsedMs;

    if (isStreaming) {
      if (startedAt === null) {
        startedAt = Date.now() - (providedMs ?? 0);
      }
      if (focused && !reduceMotion()) {
        breath.start();
      } else {
        breath.stop();
      }
      // Pause 250ms tick whenever collapsed or window unfocused; catch up losslessly when open & focused.
      if (isOpen && focused) {
        syncElapsedFromClock();
        if (timer === null) {
          timer = setInterval(syncElapsedFromClock, REASONING_TIMER_INTERVAL_MS);
        }
      } else {
        stopTimer();
      }
    } else {
      if (startedAt !== null) {
        const elapsed = Math.max(100, Date.now() - startedAt);
        finalMeasuredMs = elapsed;
        timerElapsedMs.set(elapsed);
      }
      startedAt = null;
      stopTimer();
      breath.stop();
    }
  });

  cleanup(() => {
    stopTimer();
    breath.stop();
  });

  const effectiveElapsedMs = computed<number>(() => {
    if (typeof props.elapsedMs === "number" && Number.isFinite(props.elapsedMs) && props.elapsedMs > 0) {
      return props.elapsedMs;
    }
    const ticked = timerElapsedMs();
    if (ticked > 0) return ticked;
    return finalMeasuredMs;
  });

  const formattedElapsed = computed<string>(() => formatReasoningElapsed(effectiveElapsedMs()));

  const headerLabel = computed<string>(() => {
    const elapsed = formattedElapsed();
    if (props.streaming) {
      return elapsed
        ? `${t("agent.reasoning.thinking")} · ${elapsed}`
        : `${t("agent.reasoning.thinking")}…`;
    }
    if (elapsed) {
      return t("agent.reasoning.thoughtFor", { elapsed });
    }
    return t("agent.reasoning.thoughtBriefly");
  });

  const liveTailExcerpt = computed<string>(() =>
    !expanded() ? resolveReasoningLiveTailExcerpt(props.thinking) : "",
  );

  const handleToggle = () => {
    expanded.update((v) => !v);
  };

  const chevronStyle = () => ({
    ...resolveMotionStyle(AGENT_MOTION.chevron),
    transform: [{ rotate: expanded() ? "90deg" : "0deg" }],
  });

  return (
    <If when={Boolean(props.thinking && props.thinking.length > 0)}>
      <Collapsible
        open={expanded()}
        reveal
        revealSpring={COLLAPSIBLE_REVEAL_SPRING}
        testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning` : undefined}
        class="w-full gap-1.5"
        content={
          <View
            testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-content` : undefined}
            style={G2}
            class="w-full rounded-lg bg-surface px-3 py-2 flex-row gap-2.5"
          >
            <View class="w-[2px] rounded-full bg-outline self-stretch shrink-0" />
            <Scroll class="flex-1 max-h-[220px]">
              <Text class="text-xs text-ink-secondary leading-relaxed">
                {props.thinking}
              </Text>
            </Scroll>
          </View>
        }
      >
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-toggle` : undefined}
          accessibilityLabel={headerLabel()}
          accessibilityState={{ expanded: expanded() }}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          onPress={handleToggle}
          class="self-start max-w-full h-7 max-h-8 px-2.5 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <View style={props.streaming ? breath.style : undefined} class="shrink-0">
            <ToneIcon
              name="brain"
              size={13}
              class={props.streaming ? "tint-foreground shrink-0" : "tint-ink-secondary shrink-0"}
            />
          </View>
          <Text
            testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-label` : undefined}
            class={`text-xs font-medium tabular-nums shrink-0 ${
              props.streaming ? "text-foreground" : "text-ink-secondary"
            }`}
          >
            {headerLabel()}
          </Text>
          <If when={Boolean(liveTailExcerpt())}>
            <Text
              testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-tail` : undefined}
              class="text-xs text-ink-tertiary truncate flex-1 min-w-0"
            >
              {liveTailExcerpt()}
            </Text>
          </If>
          <View style={chevronStyle()} class="shrink-0">
            <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
          </View>
        </Button>
      </Collapsible>
    </If>
  );
}
