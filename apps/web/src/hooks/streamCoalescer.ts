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

export interface QueuedComposerMessage<TPayload = unknown> {
  readonly id: string;
  readonly text: string;
  readonly createdAt: number;
  readonly attachmentCount?: number;
  readonly payload?: TPayload;
}

export function enqueueComposerMessage<TPayload = unknown>(
  queue: readonly QueuedComposerMessage<TPayload>[],
  rawText: string,
  options?: {
    readonly id?: string;
    readonly now?: number;
    readonly maxSize?: number;
    readonly attachmentCount?: number;
    readonly payload?: TPayload;
  },
): readonly QueuedComposerMessage<TPayload>[] {
  const trimmed = rawText.trim();
  const attachmentCount = options?.attachmentCount ?? 0;
  if (!trimmed && attachmentCount <= 0) return queue;
  const maxSize = options?.maxSize ?? 10;
  if (queue.length >= maxSize) return queue;
  const now = options?.now ?? Date.now();
  const id = options?.id ?? `queued-${now}-${queue.length}`;
  const text = trimmed || `已附加 ${attachmentCount} 个文件`;
  return [
    ...queue,
    {
      id,
      text,
      createdAt: now,
      ...(attachmentCount > 0 ? { attachmentCount } : {}),
      ...(options?.payload !== undefined ? { payload: options.payload } : {}),
    },
  ];
}

export function dequeueComposerMessage<TPayload = unknown>(
  queue: readonly QueuedComposerMessage<TPayload>[],
): {
  readonly next: QueuedComposerMessage<TPayload> | null;
  readonly remaining: readonly QueuedComposerMessage<TPayload>[];
} {
  if (queue.length === 0) {
    return { next: null, remaining: queue };
  }
  return {
    next: queue[0],
    remaining: queue.slice(1),
  };
}

export function removeQueuedComposerMessage<TPayload = unknown>(
  queue: readonly QueuedComposerMessage<TPayload>[],
  id: string,
): readonly QueuedComposerMessage<TPayload>[] {
  const filtered = queue.filter((item) => item.id !== id);
  return filtered.length === queue.length ? queue : filtered;
}
