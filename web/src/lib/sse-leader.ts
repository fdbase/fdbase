const CHANNEL_NAME = "fdbase-sync";

export type LeaderStreamState = "connecting" | "open" | "reconnecting" | "closed";

type SyncBroadcastPayload =
  | { kind: "sse_event"; channelKey: string; eventType: string; data: string; seq?: number }
  | { kind: "sse_state"; channelKey: string; state: LeaderStreamState }
  | { kind: "auth_revoked" };

export interface LeaderStreamOptions {
  channelKey: string;
  url: string;
  /** Optional dynamic URL builder invoked with the latest observed seq on initial connect, reconnect, or follower promotion. */
  getUrl?: (lastSeq: number) => string;
  /** Initial last observed seq cursor before connecting. */
  initialSeq?: number;
  events: ReadonlyArray<string>;
  onEvent: (eventType: string, data: string) => void;
  onAuthRevoked?: () => void;
  onError?: () => void;
  onStateChange?: (state: LeaderStreamState) => void;
  onReconnect?: (lastSeq: number) => void;
  /** Base exponential backoff delay (ms) when EventSource enters CLOSED state (default 1000). */
  reconnectBaseDelayMs?: number;
}

function extractEventSeq(rawEvt: unknown, rawData: string): number {
  const evtId =
    rawEvt && typeof rawEvt === "object" && "lastEventId" in rawEvt
      ? Number((rawEvt as { lastEventId?: string }).lastEventId)
      : NaN;
  if (Number.isFinite(evtId) && evtId > 0) return Math.trunc(evtId);
  if (rawData && rawData.includes('"seq"')) {
    try {
      const parsed = JSON.parse(rawData) as { seq?: unknown };
      if (typeof parsed.seq === "number" && Number.isFinite(parsed.seq) && parsed.seq > 0) {
        return Math.trunc(parsed.seq);
      }
    } catch {
      // Ignore non-JSON payloads
    }
  }
  return 0;
}

function appendAfterSeqParam(baseUrl: string, seq: number): string {
  if (seq <= 0 || !baseUrl) return baseUrl;
  const hashIdx = baseUrl.indexOf("#");
  const withoutHash = hashIdx >= 0 ? baseUrl.slice(0, hashIdx) : baseUrl;
  const hashSuffix = hashIdx >= 0 ? baseUrl.slice(hashIdx) : "";
  const qIdx = withoutHash.indexOf("?");
  const pathPart = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const params = new URLSearchParams(qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "");
  params.set("after_seq", String(Math.trunc(seq)));
  return `${pathPart}?${params.toString()}${hashSuffix}`;
}

const authRevokedListeners = new Set<() => void>();
let globalChannel: BroadcastChannel | null = null;

function ensureGlobalChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  if (!globalChannel) {
    globalChannel = new BroadcastChannel(CHANNEL_NAME);
    (globalChannel as unknown as { unref?: () => void }).unref?.();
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

function postSyncMessage(bc: BroadcastChannel | null, payload: SyncBroadcastPayload): void {
  if (!bc) return;
  try {
    bc.postMessage(payload);
  } catch {
    // Ignore closed channel errors.
  }
}

export function broadcastAuthRevoked(): void {
  postSyncMessage(ensureGlobalChannel(), { kind: "auth_revoked" });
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
 * Tracks monotonic event seq across leader/followers so reconnects and follower promotion resume cleanly.
 * Immediately disconnects and triggers global sign-out upon receiving `event: auth_revoked`.
 */
export function openLeaderEventStream(options: LeaderStreamOptions): () => void {
  const {
    channelKey,
    url,
    getUrl,
    initialSeq = 0,
    events,
    onEvent,
    onAuthRevoked,
    onError,
    onStateChange,
    onReconnect,
    reconnectBaseDelayMs = 1000,
  } = options;
  let closed = false;
  let es: EventSource | null = null;
  let releaseLock: (() => void) | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let hasOpenedOnce = false;
  let lastSeenSeq = Math.max(0, Math.trunc(initialSeq));
  let currentState: LeaderStreamState = "connecting";

  const bc = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL_NAME) : null;

  const emitState = (next: LeaderStreamState, broadcastAsLeader = false) => {
    if (currentState === next) return;
    currentState = next;
    if (broadcastAsLeader && !closed) {
      postSyncMessage(bc, { kind: "sse_state", channelKey, state: next });
    }
    onStateChange?.(next);
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const stopAll = () => {
    if (closed) return;
    closed = true;
    clearReconnectTimer();
    es?.close();
    es = null;
    releaseLock?.();
    releaseLock = null;
    bc?.close();
    emitState("closed", false);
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
      if (msg.kind === "sse_state" && msg.channelKey === channelKey) {
        emitState(msg.state, false);
        return;
      }
      if (msg.kind === "sse_event" && msg.channelKey === channelKey) {
        if (typeof msg.seq === "number" && msg.seq > lastSeenSeq) {
          lastSeenSeq = msg.seq;
        }
        onEvent(msg.eventType, msg.data);
      }
    });
  }

  const connectDirect = (asLeader: boolean) => {
    if (closed) return;
    clearReconnectTimer();
    es?.close();
    const resolvedUrl = getUrl
      ? getUrl(lastSeenSeq)
      : lastSeenSeq > 0
        ? appendAfterSeqParam(url, lastSeenSeq)
        : url;
    const source = new EventSource(resolvedUrl, { withCredentials: true });
    es = source;

    const handleOpen = () => {
      if (closed || es !== source) return;
      const wasReconnect = hasOpenedOnce || reconnectAttempt > 0;
      hasOpenedOnce = true;
      reconnectAttempt = 0;
      emitState("open", asLeader);
      if (wasReconnect) {
        onReconnect?.(lastSeenSeq);
      }
    };

    source.addEventListener("open", handleOpen);

    const dispatch = (eventType: string, raw: string, rawEvt: unknown) => {
      if (closed) return;
      const seq = extractEventSeq(rawEvt, raw);
      if (seq > lastSeenSeq) {
        lastSeenSeq = seq;
      }
      if (asLeader) {
        postSyncMessage(bc, {
          kind: "sse_event",
          channelKey,
          eventType,
          data: raw,
          ...(seq > 0 ? { seq } : {}),
        });
      }
      onEvent(eventType, raw);
    };

    source.addEventListener("auth_revoked", () => {
      handleRevoked(true);
    });

    for (const name of events) {
      source.addEventListener(name, (rawEvt) => {
        const data = (rawEvt as MessageEvent<string>).data ?? "";
        dispatch(name, data, rawEvt);
      });
    }

    source.onerror = () => {
      if (closed || es !== source) return;
      onError?.();
      emitState("reconnecting", asLeader);
      const closedState =
        typeof EventSource !== "undefined" && typeof EventSource.CLOSED === "number"
          ? EventSource.CLOSED
          : 2;
      if (source.readyState === closedState) {
        source.close();
        es = null;
        const delay = Math.min(30_000, Math.max(50, reconnectBaseDelayMs) * 2 ** reconnectAttempt);
        reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!closed) {
            connectDirect(asLeader);
          }
        }, delay);
      }
    };
  };

  onStateChange?.("connecting");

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
