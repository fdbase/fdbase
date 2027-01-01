/* ==========================================================================
   ZCode-Style Reasoning Capsule, Queued Tail Summary & Elapsed Timer Machine
   Pure TypeScript for deterministic unit testing and shared Chat/Bots use.
   ========================================================================== */

export const REASONING_TIMER_INTERVAL_MS = 250;
export const REASONING_COLLAPSE_UNMOUNT_MS = 300;
export const QUEUED_SUMMARY_MAX_PENDING = 2;
export const QUEUED_SUMMARY_STEP_MS = 180;
export const QUEUED_SUMMARY_DRIFT_JUMP_MS = 250;

export interface ReasoningPanelState {
  readonly isOpen: boolean;
  readonly userInteracted: boolean;
  readonly wasStreaming: boolean;
  readonly startedAtMs: number | null;
  readonly elapsedMs: number;
}

/**
 * Defaults to a compact collapsed capsule (`isOpen: false`) both during
 * streaming and when completed so thinking never pushes prose down.
 */
export function createInitialReasoningState(
  isStreaming: boolean,
  nowMs = Date.now(),
  initialElapsedMs = 0,
): ReasoningPanelState {
  return {
    isOpen: false,
    userInteracted: false,
    wasStreaming: isStreaming,
    startedAtMs: isStreaming ? nowMs : null,
    elapsedMs: Math.max(0, initialElapsedMs),
  };
}

/**
 * Transitions the reasoning panel state when streaming starts/continues/finishes:
 * - Preserves compact collapsed default while streaming unless user opened it.
 * - Auto-collapses once streaming finishes ONLY if user has not toggled it.
 * - Reconciles wall-clock elapsed duration losslessly from `startedAtMs`.
 */
export function transitionReasoningStreaming(
  prev: ReasoningPanelState,
  isStreaming: boolean,
  nowMs: number,
  reportedElapsedMs?: number,
): ReasoningPanelState {
  const safeReported =
    typeof reportedElapsedMs === 'number' && Number.isFinite(reportedElapsedMs)
      ? Math.max(0, reportedElapsedMs)
      : undefined;

  if (isStreaming) {
    const startedAtMs = prev.startedAtMs ?? nowMs;
    const localElapsed = Math.max(0, nowMs - startedAtMs);
    const elapsedMs = Math.max(prev.elapsedMs, localElapsed, safeReported ?? 0);
    if (
      prev.wasStreaming &&
      prev.startedAtMs === startedAtMs &&
      prev.elapsedMs === elapsedMs
    ) {
      return prev;
    }
    return {
      isOpen: prev.isOpen,
      userInteracted: prev.userInteracted,
      wasStreaming: true,
      startedAtMs,
      elapsedMs,
    };
  }

  // Transitioning from streaming -> finished
  if (prev.wasStreaming) {
    const localElapsed =
      prev.startedAtMs !== null
        ? Math.max(0, nowMs - prev.startedAtMs)
        : prev.elapsedMs;
    const elapsedMs = Math.max(prev.elapsedMs, localElapsed, safeReported ?? 0);
    const nextOpen = prev.userInteracted ? prev.isOpen : false;
    return {
      isOpen: nextOpen,
      userInteracted: prev.userInteracted,
      wasStreaming: false,
      startedAtMs: null,
      elapsedMs,
    };
  }

  const elapsedMs = Math.max(prev.elapsedMs, safeReported ?? 0);
  if (elapsedMs === prev.elapsedMs) return prev;
  return { ...prev, elapsedMs };
}

/**
 * Losslessly reconciles elapsed wall time when waking from a paused state
 * (tab visibility return, expanding the capsule, or receiving new content).
 */
export function reconcileReasoningElapsed(
  prev: ReasoningPanelState,
  nowMs: number,
  reportedElapsedMs?: number,
): ReasoningPanelState {
  const safeReported =
    typeof reportedElapsedMs === 'number' && Number.isFinite(reportedElapsedMs)
      ? Math.max(0, reportedElapsedMs)
      : 0;
  const localElapsed =
    prev.startedAtMs !== null ? Math.max(0, nowMs - prev.startedAtMs) : 0;
  const elapsedMs = Math.max(prev.elapsedMs, localElapsed, safeReported);
  if (elapsedMs === prev.elapsedMs) return prev;
  return { ...prev, elapsedMs };
}

/**
 * Timer runs ONLY when actively streaming, expanded, and the document is
 * visible. When collapsed or hidden, zero interval wakeups occur and wall time
 * is losslessly reconciled upon wake.
 */
export function shouldTickReasoningTimer(params: {
  readonly isStreaming: boolean;
  readonly isOpen: boolean;
  readonly isDocumentHidden: boolean;
}): boolean {
  return params.isStreaming && params.isOpen && !params.isDocumentHidden;
}

/**
 * Handles an explicit user toggle click. Once interacted, auto-collapse /
 * auto-expand rules NEVER override the user's explicit choice.
 */
export function toggleReasoningPanel(
  prev: ReasoningPanelState,
  nowMs?: number,
  reportedElapsedMs?: number,
): ReasoningPanelState {
  const nextBase: ReasoningPanelState = {
    ...prev,
    isOpen: !prev.isOpen,
    userInteracted: true,
  };
  if (nowMs !== undefined && prev.wasStreaming) {
    return reconcileReasoningElapsed(nextBase, nowMs, reportedElapsedMs);
  }
  return nextBase;
}

export function formatReasoningDuration(elapsedMs: number): string {
  const safeMs = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  const seconds = safeMs / 1000;
  if (seconds < 0.1) return '0.1s';
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  return `${mins}m ${remSec}s`;
}

export function extractReasoningPreviewLine(content: string): string {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? '';
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

/* ==========================================================================
   QueuedSummaryContent Bounded Queue (maxPending = 2, >250ms drift jump)
   ========================================================================== */

export interface QueuedSummaryState {
  readonly current: string;
  readonly pending: readonly string[];
  readonly scheduledAtMs: number | null;
  readonly transitionSeq: number;
}

export function createQueuedSummaryState(initialLine = ''): QueuedSummaryState {
  return {
    current: initialLine,
    pending: [],
    scheduledAtMs: null,
    transitionSeq: 0,
  };
}

export function enqueueSummaryLine(
  state: QueuedSummaryState,
  nextLine: string,
  nowMs: number,
  maxPending = QUEUED_SUMMARY_MAX_PENDING,
): QueuedSummaryState {
  const trimmed = nextLine.trim();
  if (!trimmed) return state;

  if (!state.current) {
    return {
      current: trimmed,
      pending: [],
      scheduledAtMs: null,
      transitionSeq: state.transitionSeq + 1,
    };
  }

  const lastKnown =
    state.pending.length > 0
      ? state.pending[state.pending.length - 1]
      : state.current;
  if (trimmed === lastKnown) {
    return state;
  }

  const nextPending = [...state.pending, trimmed];
  const bounded =
    nextPending.length > maxPending
      ? nextPending.slice(nextPending.length - maxPending)
      : nextPending;

  return {
    current: state.current,
    pending: bounded,
    scheduledAtMs: state.scheduledAtMs ?? nowMs + QUEUED_SUMMARY_STEP_MS,
    transitionSeq: state.transitionSeq,
  };
}

export function advanceQueuedSummary(
  state: QueuedSummaryState,
  nowMs: number,
  driftJumpMs = QUEUED_SUMMARY_DRIFT_JUMP_MS,
): QueuedSummaryState {
  if (state.pending.length === 0) return state;

  const driftMs =
    state.scheduledAtMs !== null ? nowMs - state.scheduledAtMs : 0;

  // Main-thread drift > 250ms: skip intermediate stale lines and jump to latest.
  if (driftMs > driftJumpMs) {
    const latest = state.pending[state.pending.length - 1] ?? state.current;
    return {
      current: latest,
      pending: [],
      scheduledAtMs: null,
      transitionSeq: state.transitionSeq + 1,
    };
  }

  const [next, ...rest] = state.pending;
  return {
    current: next ?? state.current,
    pending: rest,
    scheduledAtMs: rest.length > 0 ? nowMs + QUEUED_SUMMARY_STEP_MS : null,
    transitionSeq: state.transitionSeq + 1,
  };
}
