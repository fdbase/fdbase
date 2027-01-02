/**
 * System SSE connection status, debounced reconnect banner state, and
 * ADR-0009 §3.3 5s Wall-Clock Jump `Pulse` sleep/wake detector.
 */
import { computed, signal } from "nsh";
import type { SseConnectionState } from "../api";
import type { ConnectionStatus } from "./types";

const RECONNECT_BANNER_DELAY_MS = 1_500;

/** Pulse checks wall-clock progress every 5s. */
export const PULSE_CHECK_INTERVAL_MS = 5_000;
/** Any forward wall-clock jump >10s indicates OS sleep/wake and triggers an immediate reconnect probe. */
export const PULSE_WAKE_JUMP_THRESHOLD_MS = 10_000;

export interface PulseWakeEvent {
  previousMs: number;
  nowMs: number;
  elapsedMs: number;
}

export interface PulseWakeDetectorOptions {
  intervalMs?: number;
  jumpThresholdMs?: number;
  now?: () => number;
  setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (handle: ReturnType<typeof setInterval>) => void;
  onWakeJump: (event: PulseWakeEvent) => void;
}

export interface PulseWakeDetector {
  start: () => void;
  stop: () => void;
  tick: () => PulseWakeEvent | null;
  isRunning: () => boolean;
}

export const connectionState = signal<ConnectionStatus>({
  state: "connected",
  attempt: 0,
  sinceMs: null,
  lastError: null,
});

/** Most recent wall-clock wake jump detected by `Pulse`. */
export const lastPulseWakeEvent = signal<PulseWakeEvent | null>(null);

/** ZC-29: Shown when SSE has >=1 consecutive failure or stays disconnected >1.5s; auto-hides on recovery. */
export const showReconnectBanner = signal<boolean>(false);
let reconnectBannerTimer: ReturnType<typeof setTimeout> | null = null;

export function clearReconnectBannerTimer(): void {
  if (reconnectBannerTimer) {
    clearTimeout(reconnectBannerTimer);
    reconnectBannerTimer = null;
  }
}

export function updateConnectionState(next: {
  status: "connecting" | "connected" | "reconnecting" | "offline";
  consecutiveFailures: number;
  lastError?: string | null;
}): void {
  const prev = connectionState();
  const now = Date.now();
  if (next.status === "connected") {
    clearReconnectBannerTimer();
    connectionState.set({
      state: "connected",
      attempt: 0,
      sinceMs: null,
      lastError: null,
    });
    showReconnectBanner.set(false);
    return;
  }

  const mappedState = next.status === "offline" ? "offline" : "reconnecting";
  const sinceMs = prev.sinceMs ?? now;
  connectionState.set({
    state: mappedState,
    attempt: next.consecutiveFailures,
    sinceMs,
    lastError: next.lastError ?? null,
  });

  if (next.consecutiveFailures >= 1 || now - sinceMs >= RECONNECT_BANNER_DELAY_MS) {
    clearReconnectBannerTimer();
    showReconnectBanner.set(true);
  } else if (!reconnectBannerTimer) {
    reconnectBannerTimer = setTimeout(() => {
      reconnectBannerTimer = null;
      if (connectionState().state !== "connected") {
        showReconnectBanner.set(true);
      }
    }, RECONNECT_BANNER_DELAY_MS);
  }
}

/**
 * Creates a 5s wall-clock jump detector (`Pulse`) that fires immediately on laptop
 * sleep/wake (elapsed wall-clock > 10s) so reconnect probes bypass 60s backoff timers.
 */
export function createPulseWakeDetector(
  options: PulseWakeDetectorOptions,
): PulseWakeDetector {
  const intervalMs = options.intervalMs ?? PULSE_CHECK_INTERVAL_MS;
  const jumpThresholdMs = options.jumpThresholdMs ?? PULSE_WAKE_JUMP_THRESHOLD_MS;
  const now = options.now ?? (() => Date.now());
  const setIntervalFn =
    options.setIntervalFn ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearIntervalFn =
    options.clearIntervalFn ?? ((handle: ReturnType<typeof setInterval>) => clearInterval(handle));

  let handle: ReturnType<typeof setInterval> | null = null;
  let lastWallMs = now();

  const tick = (): PulseWakeEvent | null => {
    const currentMs = now();
    const elapsedMs = currentMs - lastWallMs;
    const previousMs = lastWallMs;
    lastWallMs = currentMs;

    // Ignore backward NTP adjustments; trigger only on forward jumps > jumpThresholdMs.
    if (elapsedMs > jumpThresholdMs) {
      const event: PulseWakeEvent = { previousMs, nowMs: currentMs, elapsedMs };
      lastPulseWakeEvent.set(event);
      options.onWakeJump(event);
      return event;
    }
    return null;
  };

  return {
    start: () => {
      if (handle !== null) return;
      lastWallMs = now();
      handle = setIntervalFn(() => {
        tick();
      }, intervalMs);
    },
    stop: () => {
      if (handle === null) return;
      clearIntervalFn(handle);
      handle = null;
    },
    tick,
    isRunning: () => handle !== null,
  };
}

let activePulseDetector: PulseWakeDetector | null = null;

export function startConnectionPulseMonitor(onWakeJump: (event: PulseWakeEvent) => void): () => void {
  stopConnectionPulseMonitor();
  const detector = createPulseWakeDetector({ onWakeJump });
  activePulseDetector = detector;
  detector.start();
  return () => {
    if (activePulseDetector === detector) {
      stopConnectionPulseMonitor();
    } else {
      detector.stop();
    }
  };
}

export function stopConnectionPulseMonitor(): void {
  if (activePulseDetector) {
    activePulseDetector.stop();
    activePulseDetector = null;
  }
}

/** Debounced SSE connection state (`dropGrace = 5000ms`, `401` surfaces immediately at `0ms`). */
export const sseConnectionState = signal<SseConnectionState>("connecting");
export const sseOffline = computed<boolean>(() => sseConnectionState() === "offline");
