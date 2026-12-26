import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";

import {
  broadcastAuthRevoked,
  type LeaderStreamState,
  openLeaderEventStream,
  subscribeAuthRevoked,
} from "../lib/sse-leader.ts";

type Listener = (evt: unknown) => void;

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readonly url: string;
  readonly options?: EventSourceInit;
  readyState = FakeEventSource.OPEN;
  closed = false;
  onerror: ((this: EventSource, ev: Event) => unknown) | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(url: string, options?: EventSourceInit) {
    this.url = url;
    this.options = options;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  emit(type: string, data = "", lastEventId?: string): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of set) {
      listener({ data, lastEventId });
    }
  }

  triggerOpen(): void {
    this.readyState = FakeEventSource.OPEN;
    this.emit("open", "");
  }

  triggerError(markClosed = false): void {
    if (markClosed) {
      this.readyState = FakeEventSource.CLOSED;
    }
    this.onerror?.call(this as unknown as EventSource, {} as Event);
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
}

class FakeBroadcastChannel {
  static channels = new Set<FakeBroadcastChannel>();

  readonly name: string;
  closed = false;
  private readonly listeners = new Set<Listener>();

  constructor(name: string) {
    this.name = name;
    FakeBroadcastChannel.channels.add(this);
  }

  addEventListener(type: string, listener: Listener): void {
    if (type === "message") {
      this.listeners.add(listener);
    }
  }

  postMessage(data: unknown): void {
    if (this.closed) {
      throw new Error("Channel is closed");
    }
    for (const peer of FakeBroadcastChannel.channels) {
      if (peer === this || peer.closed || peer.name !== this.name) continue;
      for (const listener of peer.listeners) {
        listener({ data });
      }
    }
  }

  close(): void {
    this.closed = true;
    FakeBroadcastChannel.channels.delete(this);
  }
}

class FakeLockManager {
  private readonly queues = new Map<string, Array<() => void>>();
  private readonly held = new Set<string>();
  shouldReject = false;

  request(name: string, callback: () => Promise<void> | void): Promise<void> {
    if (this.shouldReject) {
      return Promise.reject(new Error("Web Locks unavailable"));
    }

    const run = async (): Promise<void> => {
      try {
        await callback();
      } finally {
        this.held.delete(name);
        const queue = this.queues.get(name);
        const next = queue?.shift();
        if (next) {
          this.held.add(name);
          next();
        }
      }
    };

    if (!this.held.has(name)) {
      this.held.add(name);
      return Promise.resolve().then(run);
    }

    return new Promise<void>((resolve, reject) => {
      let queue = this.queues.get(name);
      if (!queue) {
        queue = [];
        this.queues.set(name, queue);
      }
      queue.push(() => {
        run().then(resolve, reject);
      });
    });
  }
}

const originalEventSource = globalThis.EventSource;
const originalBroadcastChannel = globalThis.BroadcastChannel;
const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");

function setFakeNavigatorLocks(locks: FakeLockManager | undefined): void {
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: locks ? { locks } : {},
  });
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

afterEach(() => {
  FakeEventSource.instances = [];
});

after(() => {
  globalThis.EventSource = originalEventSource;
  globalThis.BroadcastChannel = originalBroadcastChannel;
  if (originalNavigatorDescriptor) {
    Object.defineProperty(globalThis, "navigator", originalNavigatorDescriptor);
  }
});

describe("sse-leader.ts cross-tab leader election, fallback & auth revocation", () => {
  it("gracefully degrades to direct EventSource on non-HTTPS LAN origins without navigator.locks", () => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    globalThis.BroadcastChannel = undefined as unknown as typeof BroadcastChannel;
    setFakeNavigatorLocks(undefined);

    const received: Array<{ eventType: string; data: string }> = [];
    let errorCount = 0;

    const stop = openLeaderEventStream({
      channelKey: "conv:lan-1",
      url: "/api/v1/conversations/lan-1/stream",
      events: ["delta", "done"],
      onEvent: (eventType, data) => received.push({ eventType, data }),
      onError: () => {
        errorCount += 1;
      },
    });

    assert.equal(FakeEventSource.instances.length, 1);
    const es = FakeEventSource.instances[0];
    assert.equal(es.url, "/api/v1/conversations/lan-1/stream");
    assert.deepEqual(es.options, { withCredentials: true });

    es.emit("delta", '{"text":"hello"}');
    es.emit("done", "{}");
    es.triggerError();

    assert.deepEqual(received, [
      { eventType: "delta", data: '{"text":"hello"}' },
      { eventType: "done", data: "{}" },
    ]);
    assert.equal(errorCount, 1);

    stop();
    assert.equal(es.closed, true);

    // Events or errors after stop() are ignored.
    es.emit("delta", '{"text":"ignored"}');
    es.triggerError();
    assert.equal(received.length, 2);
    assert.equal(errorCount, 1);
  });

  it("elects a single Web Locks leader, broadcasts SSE events to followers, and promotes follower on close", async () => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    globalThis.BroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel;
    const locks = new FakeLockManager();
    setFakeNavigatorLocks(locks);

    const tab1Events: Array<[string, string]> = [];
    const tab2Events: Array<[string, string]> = [];
    const otherChannelEvents: Array<[string, string]> = [];

    const stopTab1 = openLeaderEventStream({
      channelKey: "conv:room-1",
      url: "/api/v1/conversations/room-1/stream",
      events: ["message"],
      onEvent: (type, data) => tab1Events.push([type, data]),
    });

    const stopTab2 = openLeaderEventStream({
      channelKey: "conv:room-1",
      url: "/api/v1/conversations/room-1/stream",
      events: ["message"],
      onEvent: (type, data) => tab2Events.push([type, data]),
    });

    const stopOther = openLeaderEventStream({
      channelKey: "conv:room-2",
      url: "/api/v1/conversations/room-2/stream",
      events: ["message"],
      onEvent: (type, data) => otherChannelEvents.push([type, data]),
    });

    await flushMicrotasks();

    // Only 1 EventSource for conv:room-1 (Tab 1) + 1 for conv:room-2 (Other).
    assert.equal(FakeEventSource.instances.length, 2);
    const room1LeaderEs = FakeEventSource.instances[0];
    assert.equal(room1LeaderEs.url, "/api/v1/conversations/room-1/stream");

    // Leader receives event and fans it out to Tab 2 over BroadcastChannel, isolated from room-2.
    room1LeaderEs.emit("message", '{"seq":1}');
    assert.deepEqual(tab1Events, [["message", '{"seq":1}']]);
    assert.deepEqual(tab2Events, [["message", '{"seq":1}']]);
    assert.deepEqual(otherChannelEvents, []);

    // Closing Tab 1 releases its lock and promotes Tab 2 to leader.
    stopTab1();
    await flushMicrotasks();

    assert.equal(room1LeaderEs.closed, true);
    assert.equal(FakeEventSource.instances.length, 3);
    const promotedEs = FakeEventSource.instances[2];
    assert.equal(promotedEs.url, "/api/v1/conversations/room-1/stream?after_seq=1");

    promotedEs.emit("message", '{"seq":2}');
    assert.equal(tab1Events.length, 1);
    assert.deepEqual(tab2Events, [
      ["message", '{"seq":1}'],
      ["message", '{"seq":2}'],
    ]);

    stopTab2();
    stopOther();
    assert.equal(promotedEs.closed, true);
  });

  it("falls back to direct EventSource when navigator.locks.request rejects", async () => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    globalThis.BroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel;
    const locks = new FakeLockManager();
    locks.shouldReject = true;
    setFakeNavigatorLocks(locks);

    const events: string[] = [];
    const stop = openLeaderEventStream({
      channelKey: "conv:reject-fallback",
      url: "/api/v1/conversations/reject-fallback/stream",
      events: ["ping"],
      onEvent: (_type, data) => events.push(data),
    });

    await flushMicrotasks();
    assert.equal(FakeEventSource.instances.length, 1);
    FakeEventSource.instances[0].emit("ping", "ok");
    assert.deepEqual(events, ["ok"]);

    stop();
  });

  it("propagates auth_revoked across tabs and notifies subscribeAuthRevoked listeners safely", async () => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    globalThis.BroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel;
    const locks = new FakeLockManager();
    setFakeNavigatorLocks(locks);

    let globalListenerCalls = 0;
    const unsubThrowing = subscribeAuthRevoked(() => {
      throw new Error("listener teardown error");
    });
    const unsubGood = subscribeAuthRevoked(() => {
      globalListenerCalls += 1;
    });

    let leaderRevoked = 0;
    let followerRevoked = 0;

    const stopLeader = openLeaderEventStream({
      channelKey: "conv:auth-test",
      url: "/api/v1/conversations/auth-test/stream",
      events: ["message"],
      onEvent: () => {},
      onAuthRevoked: () => {
        leaderRevoked += 1;
      },
    });

    const stopFollower = openLeaderEventStream({
      channelKey: "conv:auth-test",
      url: "/api/v1/conversations/auth-test/stream",
      events: ["message"],
      onEvent: () => {},
      onAuthRevoked: () => {
        followerRevoked += 1;
      },
    });

    await flushMicrotasks();
    const leaderEs = FakeEventSource.instances[0];

    // Receiving event: auth_revoked on leader closes stream and triggers global sign-out everywhere.
    leaderEs.emit("auth_revoked", "");
    assert.equal(leaderEs.closed, true);
    assert.equal(leaderRevoked, 1);
    assert.equal(followerRevoked, 1);
    assert.equal(globalListenerCalls, 1);

    // Explicit broadcastAuthRevoked() notifies active listeners; unsubscribed listeners stay quiet.
    broadcastAuthRevoked();
    assert.equal(globalListenerCalls, 2);

    unsubThrowing();
    unsubGood();
    broadcastAuthRevoked();
    assert.equal(globalListenerCalls, 2);

    stopLeader();
    stopFollower();
  });

  it("resumes promoted follower with latest broadcasted seq and reconnects with backoff when CLOSED", async () => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    globalThis.BroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel;
    const locks = new FakeLockManager();
    setFakeNavigatorLocks(locks);

    const states: LeaderStreamState[] = [];
    const reconnectSeqs: number[] = [];

    const stopLeader = openLeaderEventStream({
      channelKey: "conv:seq-resume",
      url: "/api/v1/conversations/seq-resume/events?after_seq=10",
      initialSeq: 10,
      getUrl: (seq) => `/api/v1/conversations/seq-resume/events?after_seq=${seq}`,
      events: ["text_delta"],
      onEvent: () => {},
    });

    const stopFollower = openLeaderEventStream({
      channelKey: "conv:seq-resume",
      url: "/api/v1/conversations/seq-resume/events?after_seq=10",
      initialSeq: 10,
      getUrl: (seq) => `/api/v1/conversations/seq-resume/events?after_seq=${seq}`,
      events: ["text_delta"],
      onEvent: () => {},
      onStateChange: (st) => states.push(st),
      onReconnect: (seq) => reconnectSeqs.push(seq),
      reconnectBaseDelayMs: 50,
    });

    await flushMicrotasks();
    const leaderEs = FakeEventSource.instances[0];
    assert.equal(leaderEs.url, "/api/v1/conversations/seq-resume/events?after_seq=10");
    leaderEs.triggerOpen();
    leaderEs.emit("text_delta", '{"seq":42,"delta":"hi"}', "42");

    // Promote follower -> must connect with after_seq=42 instead of stale 10!
    stopLeader();
    await flushMicrotasks();

    assert.equal(FakeEventSource.instances.length, 2);
    const promotedEs = FakeEventSource.instances[1];
    assert.equal(promotedEs.url, "/api/v1/conversations/seq-resume/events?after_seq=42");
    promotedEs.triggerOpen();
    promotedEs.emit("text_delta", '{"seq":45,"delta":"!"}', "45");

    // Simulate CLOSED error -> triggers backoff reconnect with after_seq=45
    promotedEs.triggerError(true);
    await new Promise((resolve) => setTimeout(resolve, 90));

    assert.equal(FakeEventSource.instances.length, 3);
    const reconnectedEs = FakeEventSource.instances[2];
    assert.equal(reconnectedEs.url, "/api/v1/conversations/seq-resume/events?after_seq=45");
    reconnectedEs.triggerOpen();

    assert.ok(states.includes("reconnecting"));
    assert.ok(reconnectSeqs.includes(45));

    stopFollower();
  });
});
