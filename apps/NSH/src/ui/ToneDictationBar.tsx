/**
 * ToneDictationBar — In-place single-row on-device speech dictation bar for NSH.
 *
 * Implements:
 * - `DictatedText` (`head` + `words` + `tail`) so concurrent manual typing during dictation
 *   is never overwritten by incoming partial/final transcripts;
 * - `X` discard/undo restoring the original text (`head` + concurrent manual `tail`) cleanly;
 * - Monotonic `generation` gating so stale async events from previous sessions are ignored;
 * - Direct integration with `nativeBridge.speechDictation*` (decoupled from `edge-audio`
 *   meeting recording and offline audio spools).
 */
import { type JSX, cleanup, signal, Text, View } from "nsh";
import { nativeBridge, type NativeSpeechDictationStatus } from "../lib/native";
import type { EdgeEventEnvelope } from "../lib/types";
import { ToneButton } from "./ToneButton";

/** Structured concurrent-edit buffer separating pre-dictation draft, dictated span, and manual tail. */
export interface DictatedTextState {
  head: string;
  words: string;
  tail: string;
  generation: number;
  active: boolean;
}

/** Creates an idle `DictatedTextState` seeded from the current composer value. */
export function createDictatedText(initialText = "", generation = 0): DictatedTextState {
  return {
    head: initialText,
    words: "",
    tail: "",
    generation,
    active: false,
  };
}

/** Composes `head`, `words`, and `tail` into a single display string with clean spacing. */
export function composeDictatedText(state: DictatedTextState): string {
  const parts: string[] = [];
  if (state.head.length > 0) parts.push(state.head);
  if (state.words.length > 0) parts.push(state.words);
  if (state.tail.length > 0) parts.push(state.tail);
  if (parts.length <= 1) return parts[0] ?? "";

  let out = parts[0];
  for (let i = 1; i < parts.length; i += 1) {
    const next = parts[i];
    if (!next) continue;
    const prevEndsWithSpace = /\s$/.test(out);
    const nextStartsWithSpace = /^\s/.test(next);
    const needsSpace =
      !prevEndsWithSpace &&
      !nextStartsWithSpace &&
      /[A-Za-z0-9]$/.test(out) &&
      /^[A-Za-z0-9]/.test(next);
    out = needsSpace ? `${out} ${next}` : `${out}${next}`;
  }
  return out;
}

/** Begins a new dictation session, freezing the current text as `head` and bumping `generation`. */
export function beginDictation(
  currentText: string,
  prevGeneration: number,
  explicitGeneration?: number,
): DictatedTextState {
  const nextGen =
    typeof explicitGeneration === "number" && explicitGeneration > prevGeneration
      ? explicitGeneration
      : prevGeneration + 1;
  return {
    head: currentText,
    words: "",
    tail: "",
    generation: nextGen,
    active: true,
  };
}

/**
 * Applies an incoming partial or final speech transcript ONLY if `eventGeneration === state.generation`
 * and dictation is active. Preserves both `head` and any concurrent manual edits in `tail`.
 */
export function applyDictationWords(
  state: DictatedTextState,
  words: string,
  eventGeneration: number,
): DictatedTextState {
  if (!state.active || eventGeneration !== state.generation) {
    return state;
  }
  return {
    ...state,
    words: words.trim(),
  };
}

/**
 * Reconciles a manual user edit to the full input text while dictation is active.
 * Keeps `words` anchored when still present in the edited string so subsequent speech updates
 * only replace `words` without clobbering concurrent user typing in `head` or `tail`.
 */
export function applyManualEdit(
  state: DictatedTextState,
  editedText: string,
): DictatedTextState {
  if (!state.active) {
    return {
      ...state,
      head: editedText,
      words: "",
      tail: "",
    };
  }

  if (state.words.length === 0) {
    if (editedText.startsWith(state.head)) {
      return {
        ...state,
        tail: editedText.slice(state.head.length),
      };
    }
    return {
      ...state,
      head: editedText,
      tail: "",
    };
  }

  const headPrefixMatches = state.head.length === 0 || editedText.startsWith(state.head);
  const searchFrom = headPrefixMatches ? state.head.length : 0;
  const wordsIdx = editedText.indexOf(state.words, searchFrom);
  if (wordsIdx >= 0) {
    return {
      ...state,
      head: editedText.slice(0, wordsIdx),
      tail: editedText.slice(wordsIdx + state.words.length),
    };
  }

  // User deleted or rewrote the dictated span directly; keep their full manual text as `head`.
  return {
    ...state,
    head: editedText,
    words: "",
    tail: "",
  };
}

/**
 * Discards only the dictated `words` (`X` undo action), restoring `head` + concurrent manual `tail`,
 * and bumps `generation` so any late async speech callbacks are dropped.
 */
export function discardDictation(state: DictatedTextState): {
  nextState: DictatedTextState;
  restoredText: string;
} {
  const restoredText = composeDictatedText({
    head: state.head,
    words: "",
    tail: state.tail,
    generation: state.generation + 1,
    active: false,
  });
  return {
    nextState: {
      head: restoredText,
      words: "",
      tail: "",
      generation: state.generation + 1,
      active: false,
    },
    restoredText,
  };
}

/** Commits the composed text and ends dictation, bumping `generation` to reject late callbacks. */
export function commitDictation(state: DictatedTextState): {
  nextState: DictatedTextState;
  finalText: string;
} {
  const finalText = composeDictatedText(state);
  return {
    nextState: {
      head: finalText,
      words: "",
      tail: "",
      generation: state.generation + 1,
      active: false,
    },
    finalText,
  };
}

export type DictationPhase = "idle" | "downloading" | "listening";

export interface ToneDictationBarProps {
  /** Current text in the host input field. */
  value: () => string;
  /** Called whenever dictation updates or undoes the composed text. */
  onChange: (nextText: string) => void;
  /** Optional send callback shown when dictating inline in a chat composer. */
  onSend?: () => void;
  /** Optional preferred BCP-47 locale override (defaults to system preferredLanguages). */
  locale?: string;
  /** Optional status/error callback for host toast notifications. */
  onError?: (message: string) => void;
  /** Optional testID prefix (default: `tone-dictation`). */
  testIDPrefix?: string;
  /** Disables starting dictation when true. */
  disabled?: boolean;
}

const WAVE_BAR_WEIGHTS = [0.45, 0.85, 0.65, 1.0, 0.55] as const;

export function ToneDictationBar(props: ToneDictationBarProps): JSX.Element {
  const phase = signal<DictationPhase>("idle");
  const downloadProgress = signal<number>(0);
  const rmsLevel = signal<number>(0.25);
  const dictated = signal<DictatedTextState>(createDictatedText(props.value(), 0));
  const lastSyncedValue = signal<string>(props.value());

  const prefix = () => props.testIDPrefix ?? "tone-dictation";

  const syncManualChangesIfNeeded = () => {
    const current = props.value();
    if (current !== lastSyncedValue()) {
      dictated.update((prev) => applyManualEdit(prev, current));
      lastSyncedValue.set(current);
    }
  };

  const applyComposedToHost = (nextText: string) => {
    lastSyncedValue.set(nextText);
    props.onChange(nextText);
  };

  const handleEvent = (ev: EdgeEventEnvelope) => {
    const state = dictated();
    const payload = ev.payload ?? {};
    const evGen = typeof payload.generation === "number" ? payload.generation : -1;

    if (ev.event_type === "speech_dictation_downloading") {
      if (!state.active || evGen !== state.generation) return;
      const pct = typeof payload.progress === "number" ? Math.max(0, Math.min(1, payload.progress)) : 0;
      phase.set("downloading");
      downloadProgress.set(Math.round(pct * 100));
      return;
    }

    if (ev.event_type === "speech_dictation_level") {
      if (!state.active || evGen !== state.generation) return;
      const rms = typeof payload.rms === "number" ? Math.max(0.1, Math.min(1, payload.rms)) : 0.25;
      rmsLevel.set(rms);
      return;
    }

    if (ev.event_type === "speech_dictation_partial" || ev.event_type === "speech_dictation_final") {
      syncManualChangesIfNeeded();
      const latest = dictated();
      if (!latest.active || evGen !== latest.generation) return;
      const text = typeof payload.text === "string" ? payload.text : "";
      phase.set("listening");
      const updated = applyDictationWords(latest, text, evGen);
      dictated.set(updated);
      applyComposedToHost(composeDictatedText(updated));
      return;
    }

    if (ev.event_type === "speech_dictation_error") {
      if (!state.active || (evGen >= 0 && evGen !== state.generation)) return;
      phase.set("idle");
      const { nextState } = commitDictation(state);
      dictated.set(nextState);
      const msg = typeof payload.message === "string" ? payload.message : "语音听写不可用";
      props.onError?.(msg);
      return;
    }

    if (ev.event_type === "speech_dictation_stopped") {
      if (!state.active || (evGen >= 0 && evGen !== state.generation)) return;
      phase.set("idle");
      const { nextState, finalText } = commitDictation(state);
      dictated.set(nextState);
      applyComposedToHost(finalText);
    }
  };

  let stopSub: (() => void) | null = null;
  try {
    stopSub = nativeBridge.onEvent(handleEvent);
  } catch {
    stopSub = null;
  }

  cleanup(() => {
    stopSub?.();
    if (dictated().active) {
      void nativeBridge.speechDictationCancel().catch(() => undefined);
    }
  });

  const start = async () => {
    if (props.disabled || phase() !== "idle") return;
    const current = props.value();
    lastSyncedValue.set(current);
    const pending = beginDictation(current, dictated().generation);
    dictated.set(pending);
    phase.set("listening");

    try {
      const started: NativeSpeechDictationStatus = await nativeBridge.speechDictationStart(
        props.locale ? { locale: props.locale } : undefined,
      );
      const aligned = beginDictation(current, dictated().generation - 1, started.generation);
      dictated.set(aligned);
    } catch (err) {
      phase.set("idle");
      const { nextState } = discardDictation(dictated());
      dictated.set(nextState);
      const msg = err instanceof Error ? err.message : String(err);
      props.onError?.(msg);
    }
  };

  const stop = async () => {
    syncManualChangesIfNeeded();
    const current = dictated();
    if (!current.active) return;
    phase.set("idle");
    try {
      const stopped = await nativeBridge.speechDictationStop();
      let working = dictated();
      if (stopped.transcript && stopped.generation === working.generation) {
        working = applyDictationWords(working, stopped.transcript, stopped.generation);
      }
      const { nextState, finalText } = commitDictation(working);
      dictated.set(nextState);
      applyComposedToHost(finalText);
    } catch {
      const { nextState, finalText } = commitDictation(dictated());
      dictated.set(nextState);
      applyComposedToHost(finalText);
    }
  };

  const cancelAndUndo = async () => {
    syncManualChangesIfNeeded();
    const current = dictated();
    phase.set("idle");
    const { nextState, restoredText } = discardDictation(current);
    dictated.set(nextState);
    applyComposedToHost(restoredText);
    try {
      await nativeBridge.speechDictationCancel();
    } catch {
      // ignore cancel errors after local state has already rolled back
    }
  };

  const stopAndSend = async () => {
    await stop();
    props.onSend?.();
  };

  return (
    <View class="flex-row items-center gap-1.5" testID={`${prefix()}-bar`}>
      <If when={phase() === "idle"}>
        <ToneButton
          variant="ghost"
          size="sm"
          label="语音"
          disabled={props.disabled}
          accessibilityLabel="开始语音听写"
          testID={`${prefix()}-start`}
          onPress={() => void start()}
        />
      </If>

      <If when={phase() === "downloading"}>
        <View
          class="flex-row items-center gap-2 px-2.5 h-7 rounded-md bg-tint-field"
          testID={`${prefix()}-downloading`}
        >
          <ToneButton
            variant="ghost"
            size="sm"
            label="×"
            accessibilityLabel="取消听写"
            testID={`${prefix()}-cancel`}
            onPress={() => void cancelAndUndo()}
          />
          <Text class="text-[12px] text-muted-foreground">
            {`正在准备语音模型… ${downloadProgress()}%`}
          </Text>
        </View>
      </If>

      <If when={phase() === "listening"}>
        <View
          class="flex-row items-center gap-1.5 px-2 h-7 rounded-md bg-tint-field"
          testID={`${prefix()}-listening`}
        >
          <ToneButton
            variant="ghost"
            size="sm"
            label="×"
            accessibilityLabel="撤销听写并恢复原文"
            testID={`${prefix()}-undo`}
            onPress={() => void cancelAndUndo()}
          />

          <View class="flex-row items-center gap-0.5 px-1" testID={`${prefix()}-wave`}>
            {WAVE_BAR_WEIGHTS.map((weight) => {
              const barHeight = Math.max(4, Math.round(14 * weight * rmsLevel()));
              return (
                <View
                  style={{ width: 2, height: barHeight }}
                  class="rounded-full bg-primary"
                />
              );
            })}
          </View>

          <ToneButton
            variant="secondary"
            size="sm"
            label="完成"
            accessibilityLabel="停止语音听写"
            testID={`${prefix()}-stop`}
            onPress={() => void stop()}
          />

          <If when={Boolean(props.onSend)}>
            <ToneButton
              variant="primary"
              size="sm"
              label="发送"
              accessibilityLabel="停止听写并发送"
              testID={`${prefix()}-send`}
              onPress={() => void stopAndSend()}
            />
          </If>
        </View>
      </If>
    </View>
  );
}
