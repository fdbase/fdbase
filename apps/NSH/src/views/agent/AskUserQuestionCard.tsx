/**
 * AskUserQuestionCard — Multi-question clarification form with 5-minute auto-continue
 * state machine (`0..60s` silent -> `60..240s` capsule -> `240..300s` seconds -> auto-submit;
 * any first user interaction snoozes permanently) (ZC-05 / ZC-26).
 * - Initial state has NO pre-selected option; single-select advances smoothly, multi-select toggles.
 * - Custom freeform answer input is CJK IME guarded.
 * - Draft answers cached in memory by `${conversationId}:${requestId}` so scroll recycling keeps edits.
 * - Live-Only entrance motion (`isLive`) prevents recycled list replays.
 */
import { cleanup, computed, effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { windowActive } from "../../lib/store";
import { ToneBadge, ToneButton, ToneIcon, ToneInput } from "../../ui";
import { AGENT_MOTION, createMessageEnterMotion, G2, resolveMotionStyle } from "./motionPresets";

export interface AskUserQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface AskUserQuestionItem {
  id: string;
  prompt: string;
  multiSelect?: boolean;
  options: AskUserQuestionOption[];
  defaultOptionId?: string;
  allowCustom?: boolean;
}

export interface AskUserQuestionRequest {
  requestId: string;
  conversationId: string;
  title?: string;
  questions: AskUserQuestionItem[];
  status?: "pending" | "answered";
  autoContinueEnabled?: boolean;
}

export type AutoContinuePhase = "silent" | "countdown" | "final_minute" | "snoozed" | "triggered";

export interface AutoContinueState {
  elapsedSec: number;
  totalSec: number;
  snoozed: boolean;
  triggered: boolean;
  phase: AutoContinuePhase;
  remainingSec: number;
}

export const AUTO_CONTINUE_TOTAL_SEC = 300;
export const AUTO_CONTINUE_SILENT_SEC = 60;
export const AUTO_CONTINUE_FINAL_MINUTE_SEC = 240;

export function createAutoContinueState(totalSec = AUTO_CONTINUE_TOTAL_SEC): AutoContinueState {
  return {
    elapsedSec: 0,
    totalSec,
    snoozed: false,
    triggered: false,
    phase: "silent",
    remainingSec: totalSec,
  };
}

/** Pure state machine transition for 5-minute AskUserQuestion auto-continue (fake-clock testable). */
export function reduceAutoContinueState(
  prev: AutoContinueState,
  event: { type: "tick"; deltaSec?: number } | { type: "user_interact" },
): AutoContinueState {
  if (prev.triggered) return prev;
  if (event.type === "user_interact") {
    return {
      ...prev,
      snoozed: true,
      phase: "snoozed",
    };
  }
  if (prev.snoozed) return prev;
  const delta = Math.max(0, event.deltaSec ?? 1);
  const nextElapsed = Math.min(prev.totalSec, prev.elapsedSec + delta);
  const remainingSec = Math.max(0, prev.totalSec - nextElapsed);
  if (remainingSec <= 0) {
    return {
      ...prev,
      elapsedSec: prev.totalSec,
      remainingSec: 0,
      triggered: true,
      phase: "triggered",
    };
  }
  let phase: AutoContinuePhase = "silent";
  if (nextElapsed >= AUTO_CONTINUE_FINAL_MINUTE_SEC) {
    phase = "final_minute";
  } else if (nextElapsed >= AUTO_CONTINUE_SILENT_SEC) {
    phase = "countdown";
  }
  return {
    ...prev,
    elapsedSec: nextElapsed,
    remainingSec,
    phase,
  };
}

export function formatAutoContinueRemaining(state: AutoContinueState): string {
  if (state.phase === "final_minute") {
    return `${state.remainingSec}s`;
  }
  const mins = Math.floor(state.remainingSec / 60);
  const secs = state.remainingSec % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

export interface QuestionAnswerDraft {
  selectedOptionIds: Record<string, string[]>;
  customAnswers: Record<string, string>;
  stepIndex: number;
}

const questionDraftCache = new Map<string, QuestionAnswerDraft>();

export function clearQuestionDraftCacheForTest(): void {
  questionDraftCache.clear();
}

export interface AskUserQuestionCardProps {
  request: AskUserQuestionRequest;
  isLive?: boolean;
  onSubmit: (requestId: string, answers: Record<string, string[]>) => void | Promise<void>;
  testID?: string;
}

export function AskUserQuestionCard(props: AskUserQuestionCardProps): JSX.Element {
  const draftKey = `${props.request.conversationId}:${props.request.requestId}`;
  const cached = questionDraftCache.get(draftKey);

  const stepIndex = signal<number>(cached?.stepIndex ?? 0);
  const selectedByQ = signal<Record<string, string[]>>(cached?.selectedOptionIds ?? {});
  const customByQ = signal<Record<string, string>>(cached?.customAnswers ?? {});
  const submitting = signal<boolean>(false);
  const autoState = signal<AutoContinueState>(createAutoContinueState());

  const motion = createMessageEnterMotion(Boolean(props.isLive));

  const persistDraft = () => {
    questionDraftCache.set(draftKey, {
      selectedOptionIds: selectedByQ(),
      customAnswers: customByQ(),
      stepIndex: stepIndex(),
    });
  };

  const markUserInteracted = () => {
    autoState.update((prev) => reduceAutoContinueState(prev, { type: "user_interact" }));
  };

  const questions = () => props.request.questions;
  const totalSteps = () => Math.max(1, questions().length);
  const activeQuestion = computed<AskUserQuestionItem | null>(
    () => questions()[Math.min(stepIndex(), totalSteps() - 1)] ?? null,
  );
  const isAnswered = () => props.request.status === "answered";

  const buildFinalAnswers = (fillDefaults: boolean): Record<string, string[]> => {
    const out: Record<string, string[]> = {};
    const sel = selectedByQ();
    const cust = customByQ();
    for (const q of questions()) {
      const picked = [...(sel[q.id] ?? [])];
      const customText = (cust[q.id] ?? "").trim();
      if (customText) picked.push(customText);
      if (picked.length === 0 && fillDefaults) {
        const def = q.defaultOptionId ?? q.options[0]?.id;
        if (def) picked.push(def);
      }
      out[q.id] = picked;
    }
    return out;
  };

  const handleSubmit = async (fillDefaults = false) => {
    if (isAnswered() || submitting()) return;
    submitting.set(true);
    try {
      await Promise.resolve(props.onSubmit(props.request.requestId, buildFinalAnswers(fillDefaults)));
      questionDraftCache.delete(draftKey);
    } finally {
      submitting.set(false);
    }
  };

  // 1s ticker for 5-minute auto-continue (pauses when answered, snoozed, disabled, or unfocused)
  let timer: ReturnType<typeof setInterval> | null = null;
  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  effect(() => {
    const enabled =
      props.request.autoContinueEnabled !== false &&
      !isAnswered() &&
      !autoState().snoozed &&
      !autoState().triggered &&
      windowActive();
    if (!enabled) {
      stopTimer();
      return;
    }
    if (timer === null) {
      timer = setInterval(() => {
        const next = reduceAutoContinueState(autoState(), { type: "tick", deltaSec: 1 });
        autoState.set(next);
        if (next.triggered) {
          stopTimer();
          void handleSubmit(true);
        }
      }, 1000);
    }
  });

  cleanup(() => {
    stopTimer();
  });

  const handleSelectOption = (q: AskUserQuestionItem, optionId: string) => {
    markUserInteracted();
    selectedByQ.update((prev) => {
      const current = prev[q.id] ?? [];
      if (q.multiSelect) {
        const exists = current.includes(optionId);
        return {
          ...prev,
          [q.id]: exists ? current.filter((x) => x !== optionId) : [...current, optionId],
        };
      }
      return { ...prev, [q.id]: [optionId] };
    });
    if (!q.multiSelect && stepIndex() < totalSteps() - 1) {
      stepIndex.update((i) => Math.min(totalSteps() - 1, i + 1));
    }
    persistDraft();
  };

  const handleCustomChange = (qId: string, val: string) => {
    markUserInteracted();
    customByQ.update((prev) => ({ ...prev, [qId]: val }));
    persistDraft();
  };

  const countdownLabel = () => {
    const st = autoState();
    if (st.phase === "snoozed") return t("agent.question.paused");
    if (st.phase === "countdown" || st.phase === "final_minute") {
      return t("agent.question.autoContinueIn", { time: formatAutoContinueRemaining(st) });
    }
    return "";
  };

  return (
    <View
      testID={props.testID ?? `ask-question-card-${props.request.requestId}`}
      style={{ ...G2, ...motion.style }}
      class="w-full rounded-lg bg-panel border border-outline p-3.5 gap-3"
    >
      <View class="flex-row items-center justify-between gap-2 flex-wrap">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToneIcon name="message-square" size={15} class="tint-cobalt shrink-0" />
          <Text class="text-base font-medium text-foreground truncate">
            {props.request.title || t("agent.question.title")}
          </Text>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={totalSteps() > 1}>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {t("agent.question.stepOf", { current: stepIndex() + 1, total: totalSteps() })}
            </Text>
          </If>
          <If when={isAnswered()}>
            <ToneBadge label={t("agent.question.answered")} tone="success" />
          </If>
          <If when={!isAnswered() && Boolean(countdownLabel())}>
            <ToneBadge
              label={countdownLabel()}
              tone={autoState().phase === "final_minute" ? "warning" : "neutral"}
            />
          </If>
        </View>
      </View>

      <If when={!isAnswered() ? activeQuestion() : null}>
        {(q) => {
          const pickedIds = () => selectedByQ()[q().id] ?? [];
          return (
            <View class="gap-2">
              <Text class="text-base text-foreground leading-relaxed">{q().prompt}</Text>

              <View class="gap-1.5">
                <Each of={q().options} key={(opt) => opt.id}>
                  {(opt) => {
                    const selected = () => pickedIds().includes(opt().id);
                    return (
                      <Button
                        testID={`ask-opt-${q().id}-${opt().id}`}
                        selected={selected()}
                        style={resolveMotionStyle(AGENT_MOTION.hover)}
                        onPress={() => handleSelectOption(q(), opt().id)}
                        class={`w-full px-3 py-2 rounded-md flex-row items-center justify-between gap-2 ${
                          selected()
                            ? "bg-tint-strong border border-outline"
                            : "bg-tint-field hover:bg-tint-strong"
                        }`}
                      >
                        <View class="flex-1 min-w-0 gap-0.5">
                          <Text class="text-base font-medium text-foreground">{opt().label}</Text>
                          <If when={Boolean(opt().description)}>
                            <Text class="text-sm text-ink-secondary">{opt().description}</Text>
                          </If>
                        </View>
                        <If when={selected()}>
                          <ToneIcon name="check" size={14} class="tint-foreground shrink-0" />
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              </View>

              <If when={q().allowCustom !== false}>
                <ToneInput
                  value={customByQ()[q().id] ?? ""}
                  placeholder={t("agent.question.customPlaceholder")}
                  accessibilityLabel={t("agent.question.customPlaceholder")}
                  testID={`ask-custom-${q().id}`}
                  onChange={(val) => handleCustomChange(q().id, val)}
                  onSubmit={() => {
                    if (stepIndex() < totalSteps() - 1) {
                      stepIndex.update((i) => i + 1);
                      persistDraft();
                    } else {
                      void handleSubmit(false);
                    }
                  }}
                />
              </If>

              <View class="flex-row items-center justify-between gap-2 flex-wrap pt-1">
                <View class="flex-row items-center gap-1.5">
                  <If when={stepIndex() > 0}>
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      label={t("agent.find.prev")}
                      onPress={() => {
                        markUserInteracted();
                        stepIndex.update((i) => Math.max(0, i - 1));
                        persistDraft();
                      }}
                    />
                  </If>
                  <If when={stepIndex() < totalSteps() - 1}>
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      label={t("agent.question.skip")}
                      onPress={() => {
                        markUserInteracted();
                        stepIndex.update((i) => Math.min(totalSteps() - 1, i + 1));
                        persistDraft();
                      }}
                    />
                  </If>
                </View>

                <ToneButton
                  variant="primary"
                  size="sm"
                  label={t("agent.question.submit")}
                  busy={submitting()}
                  testID={`ask-submit-${props.request.requestId}`}
                  onPress={() => void handleSubmit(false)}
                />
              </View>
            </View>
          );
        }}
      </If>
    </View>
  );
}
