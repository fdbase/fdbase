/* ==========================================================================
   ZCode-Style Reasoning Auto-Collapse & Elapsed Timer State Machine
   Pure TypeScript for deterministic unit testing and shared Chat/Bots use.
   ========================================================================== */

export interface ReasoningPanelState {
  readonly isOpen: boolean;
  readonly userInteracted: boolean;
  readonly wasStreaming: boolean;
  readonly startedAtMs: number | null;
  readonly elapsedMs: number;
}

export function createInitialReasoningState(
  isStreaming: boolean,
  nowMs = Date.now(),
  initialElapsedMs = 0,
): ReasoningPanelState {
  return {
    isOpen: isStreaming,
    userInteracted: false,
    wasStreaming: isStreaming,
    startedAtMs: isStreaming ? nowMs : null,
    elapsedMs: Math.max(0, initialElapsedMs),
  };
}

/**
 * Transitions the reasoning panel state when streaming starts/continues/finishes.
 * - Auto-expands while streaming (unless the user explicitly toggled it).
 * - Auto-collapses once streaming finishes (unless the user explicitly toggled it).
 * - Tracks live elapsed duration using the maximum of local clock and backend hint.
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
    const nextOpen = prev.userInteracted ? prev.isOpen : true;
    return {
      isOpen: nextOpen,
      userInteracted: prev.userInteracted,
      wasStreaming: true,
      startedAtMs,
      elapsedMs,
    };
  }

  // Transitioning from streaming -> finished
  if (prev.wasStreaming) {
    const localElapsed =
      prev.startedAtMs !== null ? Math.max(0, nowMs - prev.startedAtMs) : prev.elapsedMs;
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

  // Idle -> idle (may receive updated persisted elapsedMs)
  const elapsedMs = Math.max(prev.elapsedMs, safeReported ?? 0);
  if (elapsedMs === prev.elapsedMs) return prev;
  return { ...prev, elapsedMs };
}

/**
 * Handles an explicit user toggle click. Once interacted, auto-collapse /
 * auto-expand rules never override the user's explicit choice.
 */
export function toggleReasoningPanel(prev: ReasoningPanelState): ReasoningPanelState {
  return {
    ...prev,
    isOpen: !prev.isOpen,
    userInteracted: true,
  };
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
