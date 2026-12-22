const CHANNEL_NAME = "fdbase-sync";

type SyncBroadcastPayload =
  | { kind: "sse_event"; channelKey: string; eventType: string; data: string }
  | { kind: "auth_revoked" };

export interface LeaderStreamOptions {
  channelKey: string;
  url: string;
  events: ReadonlyArray<string>;
  onEvent: (eventType: string, data: string) => void;
  onAuthRevoked?: () => void;
  onError?: () => void;
}

const authRevokedListeners = new Set<() => void>();
let globalChannel: BroadcastChannel | null = null;

function ensureGlobalChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  if (!globalChannel) {
    globalChannel = new BroadcastChannel(CHANNEL_NAME);
    globalChannel.addEventListener("message", (evt: MessageEvent<SyncBroadcastPayload>) => {
      if (evt.data?.kind === "auth_revoked") {
        notifyLocalAuthRevoked();
      }
    });
  }
  return globalChannel;
}

function notifyLocalAuthRevoked(): void {
  authRevokedListeners.forEach((cb) => {
    try {
      cb();
    } catch {
      // Ignore listener errors during teardown.
    }
  });
}

export function broadcastAuthRevoked(): void {
  const bc = ensureGlobalChannel();
  if (bc) {
    try {
      bc.postMessage({ kind: "auth_revoked" } satisfies SyncBroadcastPayload);
    } catch {
      // Ignore closed channel errors.
    }
  }
  notifyLocalAuthRevoked();
}

export function subscribeAuthRevoked(cb: () => void): () => void {
  ensureGlobalChannel();
  authRevokedListeners.add(cb);
  return () => {
    authRevokedListeners.delete(cb);
  };
}

/**
 * Multiplexes an SSE stream across tabs using Web Locks + BroadcastChannel("fdbase-sync").
 * Gracefully degrades to a direct EventSource on non-HTTPS LAN origins where navigator.locks is absent.
 * Immediately disconnects and triggers global sign-out upon receiving `event: auth_revoked`.
 */
export function openLeaderEventStream(options: LeaderStreamOptions): () => void {
  const { channelKey, url, events, onEvent, onAuthRevoked, onError } = options;
  let closed = false;
  let es: EventSource | null = null;
  let releaseLock: (() => void) | null = null;

  const bc = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL_NAME) : null;

  const stopAll = () => {
    if (closed) return;
    closed = true;
    es?.close();
    es = null;
    releaseLock?.();
    releaseLock = null;
    bc?.close();
  };

  const handleRevoked = (propagate: boolean) => {
    stopAll();
    if (propagate) {
      broadcastAuthRevoked();
    }
    onAuthRevoked?.();
  };

  if (bc) {
    bc.addEventListener("message", (evt: MessageEvent<SyncBroadcastPayload>) => {
      if (closed) return;
      const msg = evt.data;
      if (!msg) return;
      if (msg.kind === "auth_revoked") {
        handleRevoked(false);
        return;
      }
      if (msg.kind === "sse_event" && msg.channelKey === channelKey) {
        onEvent(msg.eventType, msg.data);
      }
    });
  }

  const connectDirect = (asLeader: boolean) => {
    if (closed) return;
    const source = new EventSource(url, { withCredentials: true });
    es = source;

    const dispatch = (eventType: string, raw: string) => {
      if (closed) return;
      if (asLeader && bc) {
        try {
          bc.postMessage({
            kind: "sse_event",
            channelKey,
            eventType,
            data: raw,
          } satisfies SyncBroadcastPayload);
        } catch {
          // Ignore broadcast post errors if channel closed.
        }
      }
      onEvent(eventType, raw);
    };

    source.addEventListener("auth_revoked", () => {
      handleRevoked(true);
    });

    for (const name of events) {
      source.addEventListener(name, (rawEvt) => {
        const data = (rawEvt as MessageEvent<string>).data ?? "";
        dispatch(name, data);
      });
    }

    source.onerror = () => {
      if (closed) return;
      onError?.();
    };
  };

  const canUseWebLocks =
    typeof navigator !== "undefined" &&
    typeof navigator.locks?.request === "function" &&
    bc !== null;

  if (!canUseWebLocks) {
    connectDirect(false);
    return stopAll;
  }

  void navigator.locks
    .request(`fdbase-sse:${channelKey}`, () => {
      if (closed) return Promise.resolve();
      connectDirect(true);
      return new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
    })
    .catch(() => {
      if (!closed) connectDirect(false);
    });

  return stopAll;
}
