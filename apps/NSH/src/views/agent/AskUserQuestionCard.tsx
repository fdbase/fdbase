/**
 * AskUserQuestionCard — Multi-question interactive clarification card (`ZC-05`, `ZC-14`, `ZC-26`).
 *
 * - Multi-question pagination (`1 / N` `tabular-nums`), single-select (auto-advances) & multi-select.
 * - Strictly unpreselected initially.
 * - IME-safe custom answer input (`<ToneInput onCommittedChange>`).
 * - Draft persistence keyed by `conversationId:requestId`.
 * - Live-only entrance motion gated by `isLive` (zero replay in `<List inverted>`).
 * - 5-minute unattended auto-continue (`ZC-26`):
 *     `0..60s` silent -> `60..240s` pill -> `240..300s` final-minute seconds countdown ->
 *     auto-continue at `300s`; FIRST valid user interaction immediately transitions to `"snoozed"`
 *     (approvals NEVER use this component or auto-continue).
 */
import { cleanup, effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { ToneBadge, ToneButton, ToneIcon, ToneInput } from "../../ui";
import {
  AGENT_MOTION,
  createMessageEnterMotion,
  G2,
  resolveMotionStyle,
} from "./motionPresets";

export const ASK_USER_AUTO_CONTINUE_SILENT_MS = 60_000;
export const ASK_USER_AUTO_CONTINUE_FINAL_MINUTE_START_MS = 240_000;
export const ASK_USER_AUTO_CONTINUE_TOTAL_MS = 300_000;

export type AutoContinuePhase =
  | "silent"
  | "countdown_minutes"
  | "countdown_seconds"
  | "triggered"
  | "snoozed"
  | "disabled";

export interface AutoContinueState {
  phase: AutoContinuePhase;
  remainingSec: number;
  remainingMin: number;
  elapsedMs: number;
}

/**
 * Pure state resolver for the 5-minute unattended auto-continue lifecycle (`ZC-26`).
 * Exported for deterministic fake-clock unit tests.
 */
export function resolveAutoContinuePhase(
  elapsedMs: number,
  snoozed: boolean,
  enabled: boolean,
): AutoContinueState {
  const safeElapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const remainingMs = Math.max(0, ASK_USER_AUTO_CONTINUE_TOTAL_MS - safeElapsed);
  const remainingSec = Math.ceil(remainingMs / 1000);
  const remainingMin = Math.ceil(remainingSec / 60);

  if (!enabled) {
    return { phase: "disabled", remainingSec, remainingMin, elapsedMs: safeElapsed };
  }
  if (snoozed) {
    return { phase: "snoozed", remainingSec, remainingMin, elapsedMs: safeElapsed };
  }
  if (safeElapsed >= ASK_USER_AUTO_CONTINUE_TOTAL_MS) {
    return { phase: "triggered", remainingSec: 0, remainingMin: 0, elapsedMs: safeElapsed };
  }
  if (safeElapsed < ASK_USER_AUTO_CONTINUE_SILENT_MS) {
    return { phase: "silent", remainingSec, remainingMin, elapsedMs: safeElapsed };
  }
  if (safeElapsed < ASK_USER_AUTO_CONTINUE_FINAL_MINUTE_START_MS) {
    return { phase: "countdown_minutes", remainingSec, remainingMin, elapsedMs: safeElapsed };
  }
  return { phase: "countdown_seconds", remainingSec, remainingMin, elapsedMs: safeElapsed };
}

/* ── Domain Types & Draft Cache (`conversationId:requestId`) ──────────── */

export interface AskUserQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface AskUserQuestionItem {
  id: string;
  header?: string;
  question: string;
  multiSelect?: boolean;
  allowCustom?: boolean;
  options: AskUserQuestionOption[];
}

export interface AskUserQuestionAnswer {
  selectedOptionIds: string[];
  customText?: string;
}

export type AskUserQuestionAnswers = Record<string, AskUserQuestionAnswer>;

export interface AskUserDraftEntry {
  answers: AskUserQuestionAnswers;
  activeIndex: number;
  updatedAt: number;
}

const askUserDraftCache = new Map<string, AskUserDraftEntry>();

export function buildAskUserDraftKey(conversationId: string, requestId: string): string {
  return `${conversationId.trim()}:${requestId.trim()}`;
}

export function readAskUserDraft(
  conversationId: string,
  requestId: string,
): AskUserDraftEntry | null {
  return askUserDraftCache.get(buildAskUserDraftKey(conversationId, requestId)) ?? null;
}

export function writeAskUserDraft(
  conversationId: string,
  requestId: string,
  entry: AskUserDraftEntry,
): void {
  if (!conversationId || !requestId) return;
  askUserDraftCache.set(buildAskUserDraftKey(conversationId, requestId), entry);
}

export function clearAskUserDraft(conversationId: string, requestId: string): void {
  askUserDraftCache.delete(buildAskUserDraftKey(conversationId, requestId));
}

export function clearAllAskUserDrafts(): void {
  askUserDraftCache.clear();
}

/* ── Component ────────────────────────────────────────────────────────── */

export interface AskUserQuestionCardProps {
  conversationId: string;
  requestId: string;
  questions: AskUserQuestionItem[];
  /** Gates entrance animation so history / recycled `<List inverted>` rows never replay. */
  isLive?: boolean;
  /** Enables 5-minute unattended auto-continue (default `true`). */
  autoContinueEnabled?: boolean;
  /** Optional status if already settled (`pending` | `submitted` | `auto_continued`). */
  status?: "pending" | "submitted" | "auto_continued";
  /** Optional custom clock override for testing. */
  nowMs?: () => number;
  /** Optional timer tick interval in ms (default `1000`). */
  tickIntervalMs?: number;
  onSubmit: (answers: AskUserQuestionAnswers) => void | Promise<void>;
  onAutoContinue?: (answers: AskUserQuestionAnswers) => void | Promise<void>;
  onCancel?: () => void;
  testIDPrefix?: string;
}

function hasAnswerForQuestion(ans?: AskUserQuestionAnswer): boolean {
  if (!ans) return false;
  return ans.selectedOptionIds.length > 0 || Boolean(ans.customText && ans.customText.trim().length > 0);
}

export function AskUserQuestionCard(props: AskUserQuestionCardProps): JSX.Element {
  const initialDraft = readAskUserDraft(props.conversationId, props.requestId);
  const answers = signal<AskUserQuestionAnswers>(initialDraft ? { ...initialDraft.answers } : {});
  const activeIndex = signal<number>(
    initialDraft
      ? Math.min(Math.max(0, initialDraft.activeIndex), Math.max(0, props.questions.length - 1))
      : 0,
  );
  const initialCustomDrafts: Record<string, string> = {};
  if (initialDraft) {
    for (const [qid, a] of Object.entries(initialDraft.answers)) {
      if (a.customText) initialCustomDrafts[qid] = a.customText;
    }
  }
  const customDrafts = signal<Record<string, string>>(initialCustomDrafts);
  const submitting = signal(false);
  const snoozed = signal(false);
  const elapsedMs = signal(0);
  const autoTriggered = signal(false);

  const motion = createMessageEnterMotion(Boolean(props.isLive));
  const clock = () => (props.nowMs ? props.nowMs() : Date.now());
  const startedAt = clock();
  let timer: ReturnType<typeof setInterval> | null = null;

  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? `ask-user-${props.requestId}`;
  const isSettled = () =>
    props.status === "submitted" || props.status === "auto_continued" || autoTriggered();
  const totalQuestions = () => props.questions.length;
  const currentQuestion = () => props.questions[activeIndex()] ?? props.questions[0] ?? null;

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const snoozeAutoContinue = () => {
    if (!snoozed()) {
      snoozed.set(true);
      stopTimer();
    }
  };

  const persistDraft = (nextAnswers: AskUserQuestionAnswers, nextIdx: number) => {
    writeAskUserDraft(props.conversationId, props.requestId, {
      answers: nextAnswers,
      activeIndex: nextIdx,
      updatedAt: clock(),
    });
  };

  const autoState = () =>
    resolveAutoContinuePhase(
      elapsedMs(),
      snoozed(),
      props.autoContinueEnabled !== false && !isSettled(),
    );

  effect(() => {
    const enabled = props.autoContinueEnabled !== false && !isSettled() && !snoozed();
    if (!enabled) {
      stopTimer();
      return;
    }
    if (timer === null) {
      timer = setInterval(() => {
        const nextElapsed = Math.max(0, clock() - startedAt);
        elapsedMs.set(nextElapsed);
        const st = resolveAutoContinuePhase(nextElapsed, snoozed(), true);
        if (st.phase === "triggered" && !autoTriggered()) {
          autoTriggered.set(true);
          stopTimer();
          clearAskUserDraft(props.conversationId, props.requestId);
          const payload = answers();
          if (props.onAutoContinue) {
            void Promise.resolve(props.onAutoContinue(payload));
          } else {
            void Promise.resolve(props.onSubmit(payload));
          }
        }
      }, props.tickIntervalMs ?? 1000);
    }
  });

  cleanup(() => {
    stopTimer();
  });

  const currentAnswer = (): AskUserQuestionAnswer => {
    const q = currentQuestion();
    if (!q) return { selectedOptionIds: [] };
    return answers()[q.id] ?? { selectedOptionIds: [] };
  };

  const answeredCount = () =>
    props.questions.filter((q) => hasAnswerForQuestion(answers()[q.id])).length;

  const canSubmit = () => !submitting() && !isSettled() && answeredCount() > 0;

  const handleSelectOption = (q: AskUserQuestionItem, optionId: string) => {
    if (isSettled() || submitting()) return;
    snoozeAutoContinue();

    const prev = answers()[q.id] ?? { selectedOptionIds: [] };
    let nextIds: string[];
    if (q.multiSelect) {
      nextIds = prev.selectedOptionIds.includes(optionId)
        ? prev.selectedOptionIds.filter((id) => id !== optionId)
        : [...prev.selectedOptionIds, optionId];
    } else {
      nextIds = [optionId];
    }

    const nextAnswers: AskUserQuestionAnswers = {
      ...answers(),
      [q.id]: { ...prev, selectedOptionIds: nextIds },
    };
    answers.set(nextAnswers);

    let nextIdx = activeIndex();
    // Single-select auto-advances to the next unanswered question when multi-question.
    if (!q.multiSelect && props.questions.length > 1 && nextIdx < props.questions.length - 1) {
      nextIdx = nextIdx + 1;
      activeIndex.set(nextIdx);
    }
    persistDraft(nextAnswers, nextIdx);
  };

  const handleCustomDraftChange = (q: AskUserQuestionItem, rawVal: string) => {
    snoozeAutoContinue();
    customDrafts.update((m) => ({ ...m, [q.id]: rawVal }));
  };

  const handleCustomCommitted = (q: AskUserQuestionItem, committedVal: string) => {
    if (isSettled() || submitting()) return;
    snoozeAutoContinue();
    const prev = answers()[q.id] ?? { selectedOptionIds: [] };
    const nextAnswers: AskUserQuestionAnswers = {
      ...answers(),
      [q.id]: { ...prev, customText: committedVal },
    };
    answers.set(nextAnswers);
    persistDraft(nextAnswers, activeIndex());
  };

  const goToIndex = (idx: number) => {
    snoozeAutoContinue();
    const clamped = Math.min(Math.max(0, idx), Math.max(0, props.questions.length - 1));
    activeIndex.set(clamped);
    persistDraft(answers(), clamped);
  };

  const handleSubmit = async () => {
    if (!canSubmit()) return;
    snoozeAutoContinue();
    submitting.set(true);
    try {
      clearAskUserDraft(props.conversationId, props.requestId);
      await Promise.resolve(props.onSubmit(answers()));
    } finally {
      submitting.set(false);
    }
  };

  const autoPillLabel = (): string => {
    const st = autoState();
    if (st.phase === "countdown_minutes") {
      return isEn()
        ? `Auto-continuing in ${st.remainingMin}m`
        : `${st.remainingMin} 分钟后自动继续`;
    }
    if (st.phase === "countdown_seconds") {
      return isEn()
        ? `Auto-continuing in ${st.remainingSec}s`
        : `${st.remainingSec} 秒后自动继续`;
    }
    return "";
  };

  return (
    <If when={Boolean(currentQuestion())}>
      <View
        testID={prefix()}
        style={{ ...G2, ...motion.style }}
        class="w-full rounded-xl bg-panel border border-outline p-3.5 gap-3"
      >
        {/* Header row */}
        <View class="flex-row items-center justify-between gap-2 flex-wrap">
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="message-square" size={14} class="tint-cobalt shrink-0" />
            <Text class="text-sm font-medium text-foreground truncate flex-1 min-w-0">
              {currentQuestion()!.header?.trim() ||
                (isEn() ? "Clarification needed" : "需要你的确认")}
            </Text>
          </View>

          <View class="flex-row items-center gap-1.5 shrink-0">
            <If when={Boolean(autoPillLabel())}>
              <Button
                testID={`${prefix()}-autocontinue-pill`}
                accessibilityLabel={isEn() ? "Pause auto-continue" : "暂停自动继续"}
                style={resolveMotionStyle(AGENT_MOTION.press)}
                onPress={snoozeAutoContinue}
                class="h-6 px-2 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1"
              >
                <ToneIcon name="clock" size={11} class="tint-ink-secondary shrink-0" />
                <Text class="text-xs text-ink-secondary tabular-nums">{autoPillLabel()}</Text>
              </Button>
            </If>

            <If when={totalQuestions() > 1}>
              <ToneBadge
                label={`${activeIndex() + 1} / ${totalQuestions()}`}
                tone="neutral"
              />
            </If>

            <If when={props.status === "submitted"}>
              <ToneBadge label={isEn() ? "Answered" : "已提交"} tone="success" />
            </If>
            <If when={props.status === "auto_continued" || autoTriggered()}>
              <ToneBadge label={isEn() ? "Auto-continued" : "已自动继续"} tone="neutral" />
            </If>
          </View>
        </View>

        {/* Active question text */}
        <View class="gap-1">
          <Text testID={`${prefix()}-question-text`} class="text-sm text-foreground leading-relaxed">
            {currentQuestion()!.question}
          </Text>
          <If when={Boolean(currentQuestion()!.multiSelect)}>
            <Text class="text-xs text-ink-tertiary">
              {isEn() ? "Select one or more options" : "可多选"}
            </Text>
          </If>
        </View>

        {/* Options list (strictly unpreselected initially) */}
        <View testID={`${prefix()}-options`} class="gap-1.5">
          <Each of={currentQuestion()!.options} key={(opt) => opt.id}>
            {(opt) => {
              const selected = () => currentAnswer().selectedOptionIds.includes(opt().id);
              return (
                <Button
                  testID={`${prefix()}-opt-${opt().id}`}
                  disabled={isSettled() || submitting()}
                  accessibilityState={{ selected: selected() }}
                  style={resolveMotionStyle(AGENT_MOTION.press)}
                  onPress={() => handleSelectOption(currentQuestion()!, opt().id)}
                  class={`w-full px-3 py-2 rounded-lg flex-row items-start gap-2.5 focus-visible:outline-2 focus-visible:outline-ring ${
                    selected()
                      ? "bg-tint-strong border border-cobalt"
                      : "bg-surface hover:bg-tint-field border border-transparent"
                  }`}
                >
                  <View
                    class={`w-4 h-4 mt-0.5 shrink-0 items-center justify-center border ${
                      currentQuestion()!.multiSelect ? "rounded-sm" : "rounded-full"
                    } ${
                      selected()
                        ? "bg-cobalt border-cobalt"
                        : "bg-transparent border-outline"
                    }`}
                  >
                    <If when={selected()}>
                      <ToneIcon name="check" size={11} class="tint-primary-foreground" />
                    </If>
                  </View>
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-xs font-medium text-foreground">{opt().label}</Text>
                    <If when={Boolean(opt().description)}>
                      <Text class="text-xs text-ink-secondary">{opt().description ?? ""}</Text>
                    </If>
                  </View>
                </Button>
              );
            }}
          </Each>
        </View>

        {/* IME-safe custom answer field */}
        <If when={currentQuestion()!.allowCustom !== false && !isSettled()}>
          <ToneInput
            value={customDrafts()[currentQuestion()!.id] ?? ""}
            placeholder={
              isEn() ? "Or enter a custom answer…" : "或输入自定义回答…"
            }
            accessibilityLabel={isEn() ? "Custom answer" : "自定义回答"}
            testID={`${prefix()}-custom-input`}
            onChange={(val) => handleCustomDraftChange(currentQuestion()!, val)}
            onCommittedChange={(val) => handleCustomCommitted(currentQuestion()!, val)}
          />
        </If>

        {/* Footer: pagination + Submit */}
        <If when={!isSettled()}>
          <View class="flex-row items-center justify-between gap-2 flex-wrap pt-1">
            <View class="flex-row items-center gap-1.5">
              <If when={totalQuestions() > 1}>
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={isEn() ? "Prev" : "上一题"}
                  disabled={activeIndex() <= 0 || submitting()}
                  testID={`${prefix()}-prev`}
                  onPress={() => goToIndex(activeIndex() - 1)}
                />
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={isEn() ? "Next" : "下一题"}
                  disabled={activeIndex() >= totalQuestions() - 1 || submitting()}
                  testID={`${prefix()}-next`}
                  onPress={() => goToIndex(activeIndex() + 1)}
                />
              </If>
            </View>

            <View class="flex-row items-center justify-end gap-2 flex-wrap">
              <If when={Boolean(props.onCancel)}>
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={isEn() ? "Skip" : "跳过"}
                  disabled={submitting()}
                  testID={`${prefix()}-cancel`}
                  onPress={() => {
                    snoozeAutoContinue();
                    clearAskUserDraft(props.conversationId, props.requestId);
                    props.onCancel?.();
                  }}
                />
              </If>
              <ToneButton
                variant="primary"
                size="sm"
                label={isEn() ? "Submit" : "提交回答"}
                disabled={!canSubmit()}
                busy={submitting()}
                testID={`${prefix()}-submit`}
                onPress={() => void handleSubmit()}
              />
            </View>
          </View>
        </If>
      </View>
    </If>
  );
}
