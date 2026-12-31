/**
 * ReasoningBlock — ZCode-style native thinking/reasoning panel shared by BOTH
 * `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`).
 * - Auto-expanded while streaming with live `tabular-nums` elapsed timer.
 * - Auto-collapses into a compact expandable summary line (`已思考 3.4s`) when finished,
 *   while preserving explicit manual user toggles (zero signal writes inside `effect`).
 */
import { cleanup, computed, effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { ToneIcon } from "../../ui";
import { AGENT_MOTION, G2 } from "./motionPresets";
import {
  formatReasoningElapsed,
  resolveReasoningLiveSummary,
} from "./zcodeChatModel";

export interface ReasoningBlockProps {
  thinking: string;
  streaming?: boolean;
  elapsedMs?: number | null;
  testIDPrefix?: string;
}

export function ReasoningBlock(props: ReasoningBlockProps): JSX.Element {
  // Pure reactive override: null follows `props.streaming` (open while streaming, collapsed when done);
  // manual click pins user choice without writing signals inside an effect.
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

  effect(() => {
    const isStreaming = Boolean(props.streaming);
    const providedMs = props.elapsedMs;

    if (isStreaming) {
      if (startedAt === null) {
        startedAt = Date.now() - (providedMs ?? 0);
      }
      if (timer === null) {
        timer = setInterval(() => {
          if (startedAt !== null) {
            const elapsed = Math.max(100, Date.now() - startedAt);
            finalMeasuredMs = elapsed;
            timerElapsedMs.set(elapsed);
          }
        }, 100);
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

  const isExpanded = computed<boolean>(() => {
    const manual = userOverride();
    if (manual !== null) return manual;
    return Boolean(props.streaming);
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

  const livePreview = computed<string>(() =>
    props.streaming && !isExpanded() ? resolveReasoningLiveSummary(props.thinking) : "",
  );

  const handleToggle = () => {
    userOverride.set(!isExpanded());
  };

  return (
    <If when={Boolean(props.thinking && props.thinking.length > 0)}>
      <View
        testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning` : undefined}
        class="w-full gap-1.5"
      >
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-toggle` : undefined}
          style={AGENT_MOTION.hover}
          onPress={handleToggle}
          class="self-start max-w-full px-2.5 py-1 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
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
          <ToneIcon
            name={isExpanded() ? "chevron-down" : "chevron-right"}
            size={12}
            class="tint-ink-tertiary shrink-0"
          />
        </Button>

        <If when={isExpanded()}>
          <View
            testID={props.testIDPrefix ? `${props.testIDPrefix}-reasoning-content` : undefined}
            style={G2}
            class="w-full rounded-[10px] bg-tint-field border border-border px-3 py-2 flex-row gap-2.5"
          >
            <View class="w-[2px] rounded-full bg-outline self-stretch shrink-0" />
            <Text class="text-xs text-ink-secondary leading-relaxed flex-1">
              {props.thinking}
            </Text>
          </View>
        </If>
      </View>
    </If>
  );
}
