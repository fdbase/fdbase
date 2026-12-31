/* ==========================================================================
   rAF-Batched Stream Delta Coalescer & Streaming Message Queue
   Pure TypeScript — zero DOM/React dependencies for deterministic unit tests.
   ========================================================================== */

export interface StreamDeltaBatch {
  readonly text: string;
  readonly thinking: string;
  readonly thinkingElapsedMs?: number;
}

export interface StreamDeltaCoalescer {
  pushText: (delta: string) => void;
  pushThinking: (delta: string, elapsedMs?: number) => void;
  flush: () => void;
  cancel: () => void;
  hasPending: () => boolean;
}

export type FrameScheduler = (callback: () => void) => number;
export type FrameCanceller = (handle: number) => void;

function defaultScheduleFrame(callback: () => void): number {
  if (typeof requestAnimationFrame === 'function') {
    return requestAnimationFrame(callback);
  }
  return Number(setTimeout(callback, 16));
}

function defaultCancelFrame(handle: number): void {
  if (typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(handle);
    return;
  }
  clearTimeout(handle);
}

/**
 * Coalesces rapid SSE text/thinking deltas into a single flush per animation
 * frame to prevent React render thrashing during high-throughput streaming.
 */
export function createStreamDeltaCoalescer(
  onFlush: (batch: StreamDeltaBatch) => void,
  scheduleFrame: FrameScheduler = defaultScheduleFrame,
  cancelFrame: FrameCanceller = defaultCancelFrame,
): StreamDeltaCoalescer {
  let pendingText = '';
  let pendingThinking = '';
  let pendingThinkingElapsedMs: number | undefined;
  let frameHandle: number | null = null;

  const hasPending = (): boolean =>
    pendingText.length > 0 ||
    pendingThinking.length > 0 ||
    pendingThinkingElapsedMs !== undefined;

  const flush = (): void => {
    if (frameHandle !== null) {
      cancelFrame(frameHandle);
      frameHandle = null;
    }
    if (!hasPending()) return;
    const batch: StreamDeltaBatch = {
      text: pendingText,
      thinking: pendingThinking,
      thinkingElapsedMs: pendingThinkingElapsedMs,
    };
    pendingText = '';
    pendingThinking = '';
    pendingThinkingElapsedMs = undefined;
    onFlush(batch);
  };

  const ensureScheduled = (): void => {
    if (frameHandle !== null) return;
    frameHandle = scheduleFrame(() => {
      frameHandle = null;
      flush();
    });
  };

  return {
    pushText(delta: string) {
      if (!delta) return;
      pendingText += delta;
      ensureScheduled();
    },
    pushThinking(delta: string, elapsedMs?: number) {
      if (!delta && elapsedMs === undefined) return;
      if (delta) {
        pendingThinking += delta;
      }
      if (typeof elapsedMs === 'number' && Number.isFinite(elapsedMs)) {
        pendingThinkingElapsedMs =
          pendingThinkingElapsedMs === undefined
            ? elapsedMs
            : Math.max(pendingThinkingElapsedMs, elapsedMs);
      }
      ensureScheduled();
    },
    flush,
    cancel() {
      if (frameHandle !== null) {
        cancelFrame(frameHandle);
        frameHandle = null;
      }
      pendingText = '';
      pendingThinking = '';
      pendingThinkingElapsedMs = undefined;
    },
    hasPending,
  };
}

/* ==========================================================================
   Streaming Follow-Up Message Queue (ZCode Pattern)
   ========================================================================== */

export interface QueuedComposerMessage {
  readonly id: string;
  readonly text: string;
  readonly createdAt: number;
}

export function enqueueComposerMessage(
  queue: readonly QueuedComposerMessage[],
  rawText: string,
  options?: { readonly id?: string; readonly now?: number; readonly maxSize?: number },
): readonly QueuedComposerMessage[] {
  const text = rawText.trim();
  if (!text) return queue;
  const maxSize = options?.maxSize ?? 10;
  if (queue.length >= maxSize) return queue;
  const now = options?.now ?? Date.now();
  const id = options?.id ?? `queued-${now}-${queue.length}`;
  return [...queue, { id, text, createdAt: now }];
}

export function dequeueComposerMessage(
  queue: readonly QueuedComposerMessage[],
): {
  readonly next: QueuedComposerMessage | null;
  readonly remaining: readonly QueuedComposerMessage[];
} {
  if (queue.length === 0) {
    return { next: null, remaining: queue };
  }
  return {
    next: queue[0],
    remaining: queue.slice(1),
  };
}

export function removeQueuedComposerMessage(
  queue: readonly QueuedComposerMessage[],
  id: string,
): readonly QueuedComposerMessage[] {
  const filtered = queue.filter((item) => item.id !== id);
  return filtered.length === queue.length ? queue : filtered;
}
