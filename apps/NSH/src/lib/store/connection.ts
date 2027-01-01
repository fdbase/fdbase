/**
 * System SSE connection status and debounced reconnect banner state.
 */
import { computed, signal } from "nsh";
import type { SseConnectionState } from "../api";
import type { ConnectionStatus } from "./types";

const RECONNECT_BANNER_DELAY_MS = 1_500;

export const connectionState = signal<ConnectionStatus>({
  state: "connected",
  attempt: 0,
  sinceMs: null,
  lastError: null,
});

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

/** Debounced SSE connection state (`dropGrace = 5000ms`, `401` surfaces immediately at `0ms`). */
export const sseConnectionState = signal<SseConnectionState>("connecting");
export const sseOffline = computed<boolean>(() => sseConnectionState() === "offline");
