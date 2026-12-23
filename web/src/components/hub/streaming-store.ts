import { useSyncExternalStore } from "react";

export interface HubStreamingSnapshot {
  active: boolean;
  chatId: string | null;
  messageId: string | null;
  content: string;
  thinking: string;
  thinkingDurationSec?: number;
  tokensPerSec: number;
  lastSeq: number;
}

const IDLE_SNAPSHOT: HubStreamingSnapshot = Object.freeze({
  active: false,
  chatId: null,
  messageId: null,
  content: "",
  thinking: "",
  thinkingDurationSec: undefined,
  tokensPerSec: 0,
  lastSeq: 0,
});

export interface HubStreamingStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => HubStreamingSnapshot;
  isActiveFor: (chatId: string | null | undefined) => boolean;
  start: (chatId: string, messageId?: string | null) => void;
  pushTextDelta: (chatId: string, delta: string, seq?: number, messageId?: string | null) => void;
  pushThinkingDelta: (
    chatId: string,
    delta: string,
    seq?: number,
    messageId?: string | null,
  ) => void;
  /** Synchronously flushes buffered deltas and returns accumulated text/thinking for committing into activeChat. */
  flushForCommit: (chatId: string) => {
    content: string;
    thinking: string;
    thinkingDurationSec?: number;
    lastSeq: number;
    messageId: string | null;
  } | null;
  complete: (chatId?: string) => void;
  abort: (chatId?: string) => void;
  fail: (chatId?: string) => void;
  reset: () => void;
}

export function createHubStreamingStore(): HubStreamingStore {
  const listeners = new Set<() => void>();
  let snapshot: HubStreamingSnapshot = IDLE_SNAPSHOT;

  let active = false;
  let chatId: string | null = null;
  let messageId: string | null = null;
  let content = "";
  let thinking = "";
  let thinkingStartedAt: number | null = null;
  let thinkingDurationSec: number | undefined;
  let startedAt: number | null = null;
  let charCount = 0;
  let lastSeq = 0;
  let rafId: number | null = null;
  let dirty = false;

  const cancelRaf = () => {
    if (rafId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const computeTokensPerSec = (): number => {
    if (!startedAt || charCount <= 0) return 0;
    const elapsedSec = Math.max(0.25, (Date.now() - startedAt) / 1000);
    // Approximate ~3.2 chars/token across mixed CJK + English output
    return Math.round((charCount / 3.2 / elapsedSec) * 10) / 10;
  };

  const publishNow = () => {
    cancelRaf();
    dirty = false;
    snapshot = active
      ? Object.freeze({
          active: true,
          chatId,
          messageId,
          content,
          thinking,
          thinkingDurationSec,
          tokensPerSec: computeTokensPerSec(),
          lastSeq,
        })
      : IDLE_SNAPSHOT;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber teardown errors
      }
    }
  };

  const schedulePublish = () => {
    dirty = true;
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      publishNow();
      return;
    }
    if (rafId === null) {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (dirty) publishNow();
      });
    }
  };

  const clearInternal = () => {
    cancelRaf();
    active = false;
    chatId = null;
    messageId = null;
    content = "";
    thinking = "";
    thinkingStartedAt = null;
    thinkingDurationSec = undefined;
    startedAt = null;
    charCount = 0;
    lastSeq = 0;
    dirty = false;
  };

  const ensureStarted = (nextChatId: string, nextMsgId?: string | null) => {
    if (!active || chatId !== nextChatId) {
      clearInternal();
      active = true;
      chatId = nextChatId;
      messageId = nextMsgId ?? null;
      startedAt = Date.now();
    } else if (nextMsgId && !messageId) {
      messageId = nextMsgId;
    }
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    isActiveFor: (targetChatId) => Boolean(active && targetChatId && chatId === targetChatId),
    start: (nextChatId, nextMsgId) => {
      ensureStarted(nextChatId, nextMsgId);
      publishNow();
    },
    pushTextDelta: (nextChatId, delta, seq = 0, nextMsgId) => {
      if (!delta) return;
      ensureStarted(nextChatId, nextMsgId);
      if (seq > 0 && seq <= lastSeq) return;
      if (seq > lastSeq) lastSeq = seq;
      if (thinkingStartedAt !== null && thinkingDurationSec === undefined) {
        thinkingDurationSec = Math.max(0.1, (Date.now() - thinkingStartedAt) / 1000);
      }
      content += delta;
      charCount += delta.length;
      schedulePublish();
    },
    pushThinkingDelta: (nextChatId, delta, seq = 0, nextMsgId) => {
      if (!delta) return;
      ensureStarted(nextChatId, nextMsgId);
      if (seq > 0 && seq <= lastSeq) return;
      if (seq > lastSeq) lastSeq = seq;
      if (thinkingStartedAt === null) {
        thinkingStartedAt = Date.now();
      }
      thinking += delta;
      charCount += delta.length;
      schedulePublish();
    },
    flushForCommit: (targetChatId) => {
      if (!active || chatId !== targetChatId) return null;
      if (!content && !thinking && lastSeq === 0) return null;
      const result = {
        content,
        thinking,
        thinkingDurationSec,
        lastSeq,
        messageId,
      };
      content = "";
      thinking = "";
      thinkingStartedAt = null;
      thinkingDurationSec = undefined;
      publishNow();
      return result;
    },
    complete: (targetChatId) => {
      if (targetChatId && chatId && chatId !== targetChatId) return;
      clearInternal();
      publishNow();
    },
    abort: (targetChatId) => {
      if (targetChatId && chatId && chatId !== targetChatId) return;
      clearInternal();
      publishNow();
    },
    fail: (targetChatId) => {
      if (targetChatId && chatId && chatId !== targetChatId) return;
      clearInternal();
      publishNow();
    },
    reset: () => {
      clearInternal();
      publishNow();
    },
  };
}

export const hubStreamingStore = createHubStreamingStore();

export function useHubStreamingSnapshot(): HubStreamingSnapshot {
  return useSyncExternalStore(
    hubStreamingStore.subscribe,
    hubStreamingStore.getSnapshot,
    () => IDLE_SNAPSHOT,
  );
}

export function useHubStreamingTail(
  chatId: string | null | undefined,
  messageId?: string | null,
): HubStreamingSnapshot | null {
  const snap = useHubStreamingSnapshot();
  if (!snap.active || !chatId || snap.chatId !== chatId) return null;
  if (snap.messageId && messageId && snap.messageId !== messageId) return null;
  return snap;
}

export function useHubStreamingTokensPerSec(chatId: string | null | undefined): number | undefined {
  const snap = useHubStreamingSnapshot();
  if (!snap.active || !chatId || snap.chatId !== chatId || snap.tokensPerSec <= 0) {
    return undefined;
  }
  return snap.tokensPerSec;
}
