/**
 * ReasoningBlock — ZCode-grade native thinking/reasoning panel shared by BOTH
 * `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`) (ZC-04/ZC-14).
 * - ZCode Rhythm: defaults to collapsed single-line capsule (`<= 32px`) even while streaming,
 *   showing a live bounded-queue tail excerpt (`maxPending = 2`, drift `> 250ms` jumps straight
 *   to latest excerpt) so long reasoning models never hijack 220px of viewport by default.
 * - Strictly preserves manual user toggle (`userOverride`): if the user clicks to expand while
 *   streaming, stays expanded and never auto-collapses behind their back.
 * - Subtle 30Hz streaming breathing pulse on active thinking indicator (honors `reduceMotion()`
 *   and pauses when `!windowActive()`, zero `transition-all`).
 * - Uses GPUI native `<Collapsible reveal revealSpring={COLLAPSIBLE_SPRING}>` and `250ms`
 *   unfocused-pausing elapsed timer.
 */
import {
  cleanup,
  computed,
  createMotion,
  effect,
  type JSX,
  reduceMotion,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button, Collapsible } from "nsh/base";
import { t } from "../../lib/i18n";
import { windowActive } from "../../lib/store";
import { ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  COLLAPSIBLE_SPRING,
  createTtftBreathSpec,
  G2,
  resolveMotionStyle,
} from "./motionPresets";
import {
  type BoundedExpandStateStore,
  createBoundedSummaryScroller,
  formatReasoningElapsed,
  resolveReasoningLiveTailExcerpt,
} from "./zcodeChatModel";

export interface ReasoningBlockProps {
  thinking: string;
  streaming?: boolean;
  elapsedMs?: number | null;
  expandStore?: BoundedExpandStateStore;
  expandKey?: string;
  testIDPrefix?: string;
  onUserOverrideChange?: (expanded: boolean) => void;
}

export function ReasoningBlock(props: ReasoningBlockProps): JSX.Element {
  const initialOverride =
    props.expandStore && props.expandKey
      ? (props.expandStore.get(props.expandKey) ?? null)
      : null;
  const userOverride = signal<boolean | null>(initialOverride);
  const timerElapsedMs = signal<number>(0);
  const queuedPreview = signal<string>("");
  const indicatorBreath = createMotion();

  let startedAt: number | null = props.streaming ? Date.now() - (props.elapsedMs ?? 0) : null;
  let finalMeasuredMs = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastPushedExcerpt = "";

  const tailScroller = createBoundedSummaryScroller<string>(
    (excerpt) => {
      queueMicrotask(() => queuedPreview.set(excerpt));
    },
    { stepIntervalMs: 180, maxPending: 2, driftThresholdMs: 250 },
  );

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  // ZCode rhythm: collapsed by default (both streaming & settled); manual toggle always wins.
  const isExpanded = computed<boolean>(() => {
    const manual = userOverride();
    if (manual !== null) return manual;
    return false;
  });

  // 30Hz restrained streaming breathing pulse on active thinking indicator; pauses on blur/reduceMotion.
  effect(() => {
    const shouldPulse = Boolean(props.streaming) && windowActive() && !reduceMotion();
    if (shouldPulse) {
      void indicatorBreath.play(createTtftBreathSpec(1400));
    } else {
      indicatorBreath.stop();
    }
  });

  // 250ms elapsed timer runs while streaming & window active (even when collapsed capsule);
  // pauses automatically when `!windowActive()` or finished, reconciling wall time on wake.
  effect(() => {
    const isStreaming = Boolean(props.streaming);
    const providedMs = props.elapsedMs;
    const active = windowActive();

    if (isStreaming) {
      if (startedAt === null) {
        startedAt = Date.now() - (providedMs ?? 0);
      }
      if (active) {
        const snapshot = Math.max(100, Date.now() - startedAt);
        finalMeasuredMs = snapshot;
        queueMicrotask(() => timerElapsedMs.set(snapshot));
        if (timer === null) {
          timer = setInterval(() => {
            if (startedAt !== null) {
              const elapsed = Math.max(100, Date.now() - startedAt);
              finalMeasuredMs = elapsed;
              timerElapsedMs.set(elapsed);
            }
          }, 250);
        }
      } else {
        stopTimer();
      }
    } else {
      if (startedAt !== null) {
        finalMeasuredMs = Math.max(100, Date.now() - startedAt);
      }
      startedAt = null;
      stopTimer();
    }
  });

  // Feed live tail excerpt through bounded queue (`maxPending = 2`, drift `> 250ms` jump);
  // pause updates while `!windowActive()` or expanded/finished.
  effect(() => {
    const isStreaming = Boolean(props.streaming);
    const expanded = isExpanded();
    const active = windowActive();
    const excerpt =
      isStreaming && !expanded ? resolveReasoningLiveTailExcerpt(props.thinking) : "";

    if (!isStreaming || expanded || !excerpt) {
      lastPushedExcerpt = "";
      tailScroller.dispose();
      queueMicrotask(() => queuedPreview.set(""));
      return;
    }

    if (!active) {
      lastPushedExcerpt = "";
      tailScroller.dispose();
      return;
    }

    if (excerpt !== lastPushedExcerpt) {
      lastPushedExcerpt = excerpt;
      tailScroller.push(excerpt);
    }
  });

  cleanup(() => {
    stopTimer();
    tailScroller.dispose();
    indicatorBreath.stop();
  });

  const effectiveElapsedMs = computed<number>(() => {
    if (
      typeof props.elapsedMs === "number" &&
      Number.isFinite(props.elapsedMs) &&
      props.elapsedMs > 0
    ) {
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

  const livePreview = computed<string>(() =>
    props.streaming && !isExpanded() ? queuedPreview() : "",
  );

  const handleToggle = () => {
    const next = !isExpanded();
    userOverride.set(next);
    if (props.expandStore && props.expandKey) {
      props.expandStore.set(props.expandKey, next);
    }
    props.onUserOverrideChange?.(next);
  };

  return (
    <If when={Boolean(props.thinking && props.thinking.length > 0)}>
      <Collapsible
        testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning` : undefined}
        open={isExpanded()}
        reveal={true}
        revealSpring={COLLAPSIBLE_SPRING}
        class="w-full gap-1.5"
        content={
          <View
            testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-content` : undefined}
            style={G2}
            class="w-full rounded-md bg-tint-field px-3 py-2 flex-row gap-2.5 max-h-[220px]"
          >
            <View class="w-[2px] rounded-full bg-outline self-stretch shrink-0" />
            <Scroll class="flex-1 max-h-[204px]">
              <Text class="text-sm text-ink-secondary leading-relaxed">
                {props.thinking}
              </Text>
            </Scroll>
          </View>
        }
      >
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-toggle` : undefined}
          accessibilityLabel={headerLabel()}
          accessibilityState={{ expanded: isExpanded() }}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          onPress={handleToggle}
          class="self-start max-w-full min-h-7 px-2.5 py-1 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
        >
          <View
            testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-indicator` : undefined}
            style={props.streaming ? indicatorBreath.style : undefined}
            class="items-center justify-center shrink-0"
          >
            <ToneIcon
              name="brain"
              size={13}
              class={props.streaming ? "tint-foreground shrink-0" : "tint-ink-secondary shrink-0"}
            />
          </View>
          <Text
            testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-label` : undefined}
            class={`text-sm font-medium tabular-nums shrink-0 ${
              props.streaming ? "text-foreground" : "text-ink-secondary"
            }`}
          >
            {headerLabel()}
          </Text>
          <If when={Boolean(livePreview())}>
            <Text
              testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-preview` : undefined}
              class="text-sm text-ink-tertiary truncate flex-1 min-w-0"
            >
              {livePreview()}
            </Text>
          </If>
          <View
            style={{
              ...resolveMotionStyle(AGENT_MOTION.chevron),
              transform: isExpanded() ? [{ rotate: "90deg" }] : [{ rotate: "0deg" }],
            }}
            class="shrink-0"
          >
            <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary" />
          </View>
        </Button>
      </Collapsible>
    </If>
  );
}
