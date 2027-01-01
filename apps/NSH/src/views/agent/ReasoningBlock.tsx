/**
 * ReasoningBlock — ZCode-grade native thinking/reasoning panel shared by BOTH
 * `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`) (ZC-04/ZC-14).
 * - Uses GPUI native `<Collapsible reveal revealSpring={COLLAPSIBLE_SPRING}>` (zero JS height clip).
 * - Compact height-capped scroll container (`max-h-[220px]`) while expanded; single-line `<=32px`
 *   tail excerpt when collapsed while streaming.
 * - 250ms timer automatically pauses when collapsed or unfocused (`!windowActive()`), and
 *   losslessly reconciles elapsed wall time on re-expand/refocus.
 * - Fill-OR-Border: subtle `bg-tint-field` surface with left vertical accent bar (no double border).
 */
import { cleanup, computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { t } from "../../lib/i18n";
import { windowActive } from "../../lib/store";
import { ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  COLLAPSIBLE_SPRING,
  G2,
  resolveMotionStyle,
} from "./motionPresets";
import {
  formatReasoningElapsed,
  resolveReasoningLiveTailExcerpt,
} from "./zcodeChatModel";

export interface ReasoningBlockProps {
  thinking: string;
  streaming?: boolean;
  elapsedMs?: number | null;
  testIDPrefix?: string;
}

export function ReasoningBlock(props: ReasoningBlockProps): JSX.Element {
  const userOverride = signal<boolean | null>(null);
  const timerElapsedMs = signal<number>(0);

  let startedAt: number | null = props.streaming ? Date.now() - (props.elapsedMs ?? 0) : null;
  let finalMeasuredMs = 0;
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const isExpanded = computed<boolean>(() => {
    const manual = userOverride();
    if (manual !== null) return manual;
    return Boolean(props.streaming);
  });

  // Pause 250ms timer whenever collapsed, finished, or window unfocused; reconcile cleanly on wake.
  effect(() => {
    const isStreaming = Boolean(props.streaming);
    const providedMs = props.elapsedMs;
    const active = windowActive();
    const expanded = isExpanded();

    if (isStreaming) {
      if (startedAt === null) {
        startedAt = Date.now() - (providedMs ?? 0);
      }
      if (expanded && active) {
        const snapshot = Math.max(100, Date.now() - startedAt);
        finalMeasuredMs = snapshot;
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

  cleanup(() => {
    stopTimer();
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
    props.streaming && !isExpanded() ? resolveReasoningLiveTailExcerpt(props.thinking) : "",
  );

  const handleToggle = () => {
    userOverride.set(!isExpanded());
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
          accessibilityState={{ expanded: isExpanded() }}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          onPress={handleToggle}
          class="self-start max-w-full h-7 px-2.5 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
        >
          <ToneIcon
            name="brain"
            size={13}
            class={props.streaming ? "tint-foreground shrink-0" : "tint-ink-secondary shrink-0"}
          />
          <Text
            testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-label` : undefined}
            class={`text-xs font-medium tabular-nums shrink-0 ${
              props.streaming ? "text-foreground" : "text-ink-secondary"
            }`}
          >
            {headerLabel()}
          </Text>
          <If when={Boolean(livePreview())}>
            <Text class="text-xs text-ink-tertiary truncate flex-1 min-w-0">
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
