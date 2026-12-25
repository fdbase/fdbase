import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  COLLAB_MAX_ACTIVE_CHANNELS,
  COLLAB_MAX_FRAME_BYTES,
  IFRAME_RPC_CHANNEL,
  IFRAME_RPC_COLLAB_EVENT,
  IFRAME_SANDBOX_ATTR,
  type IframeRpcWebSocketLike,
  createIframeRpcChannelHost,
  dispatchIframeRpcMessage,
  dispatchIframeRpcPortMessage,
  resolveCollabWebSocketUrl,
  resolveSlotIframeSecurity,
  validateCollabChannelTarget,
} from "../shell/iframe-security.ts";

class MockWebSocket implements IframeRpcWebSocketLike {
  readyState = 0; // CONNECTING
  binaryType = "blob";
  onopen: ((event: unknown) => unknown) | null = null;
  onmessage: ((event: { data: unknown }) => unknown) | null = null;
  onerror: ((event: unknown) => unknown) | null = null;
  onclose: ((event: { code?: number; reason?: string; wasClean?: boolean }) => unknown) | null =
    null;

  readonly url: string;
  readonly sent: Array<string | Uint8Array | ArrayBuffer> = [];
  readonly closedWith: Array<{ code?: number; reason?: string }> = [];

  constructor(url: string) {
    this.url = url;
  }

  simulateOpen() {
    this.readyState = 1; // OPEN
    this.onopen?.({});
  }

  simulateMessage(data: unknown) {
    this.onmessage?.({ data });
  }

  simulateServerClose(code: number, reason = "", wasClean = true) {
    this.readyState = 3; // CLOSED
    this.onclose?.({ code, reason, wasClean });
  }

  send(data: string | Uint8Array | ArrayBuffer) {
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closedWith.push({ code, reason });
  }
}

function createFakeChannel() {
  const hostMessages: Array<Record<string, unknown>> = [];
  const port1 = {
    onmessage: null as ((event: MessageEvent) => unknown) | null,
    postMessage(payload: unknown) {
      hostMessages.push(payload as Record<string, unknown>);
    },
    closed: false,
    close() {
      this.closed = true;
    },
    start() {},
  };
  const port2 = { close() {} };
  const fakeWindow = {
    postMessage() {},
  } as unknown as Window;

  return {
    port1,
    port2,
    fakeWindow,
    hostMessages,
    sendFromIframe(payload: unknown) {
      port1.onmessage?.({ data: payload } as MessageEvent);
    },
  };
}

const VALID_TICKET = "fdct_v1.eyJ0aWQiOiIxMjM0NTY3ODkwYWJjZGVmIn0.0123456789abcdef0123456789abcdef";
const VALID_CHANNEL_URL = `/api/v1/ext/collab-channel/${VALID_TICKET}`;

describe("L2 universal collab_channel MessageChannel bridge", () => {
  it("validates collab ticket/channel targets strictly and locks same-origin sandbox without allow-same-origin", () => {
    assert.equal(validateCollabChannelTarget(VALID_TICKET), VALID_CHANNEL_URL);
    assert.equal(validateCollabChannelTarget(VALID_CHANNEL_URL), VALID_CHANNEL_URL);

    // Reject arbitrary WS/HTTP URLs, traversal, query smuggling, and scoped-ticket prefix replay
    assert.equal(validateCollabChannelTarget("ws://evil.example/collab"), null);
    assert.equal(
      validateCollabChannelTarget("wss://host.example/api/v1/ext/collab-channel/x"),
      null,
    );
    assert.equal(validateCollabChannelTarget("/api/v1/ext/wire/ws"), null);
    assert.equal(validateCollabChannelTarget(`${VALID_CHANNEL_URL}?token=abc`), null);
    assert.equal(validateCollabChannelTarget(`${VALID_CHANNEL_URL}#frag`), null);
    assert.equal(validateCollabChannelTarget("/api/v1/ext/collab-channel/../secret"), null);
    assert.equal(
      validateCollabChannelTarget(
        "fdft_v1.eyJ0aWQiOiIxMjM0NTY3ODkwYWJjZGVmIn0.0123456789abcdef0123456789abcdef",
      ),
      null,
    );

    assert.equal(
      resolveCollabWebSocketUrl(VALID_CHANNEL_URL, "https://app.example.com"),
      `wss://app.example.com${VALID_CHANNEL_URL}`,
    );
    assert.equal(
      resolveCollabWebSocketUrl(VALID_CHANNEL_URL, "http://127.0.0.1:8080"),
      `ws://127.0.0.1:8080${VALID_CHANNEL_URL}`,
    );
    assert.equal(resolveCollabWebSocketUrl(VALID_CHANNEL_URL, "null"), null);

    // Zero allow-same-origin relaxation guard for same-origin plugin iframes
    const sec = resolveSlotIframeSecurity(
      "/apps/ext-canvas/index.html",
      ["https://trusted.example.com"],
      "https://app.example.com",
    );
    assert.ok(sec);
    assert.equal(sec.isSameOrigin, true);
    assert.equal(sec.sandbox, IFRAME_SANDBOX_ATTR);
    assert.equal(sec.sandbox.includes("allow-same-origin"), false);
  });

  it("rejects all collab RPC methods over ambient window.message (bound MessageChannel port required)", () => {
    const replies: unknown[] = [];
    const iframeWindow = {
      postMessage(payload: unknown) {
        replies.push(payload);
      },
    } as unknown as Window;

    for (const method of [
      "request_collab_ticket",
      "collab_channel_open",
      "collab_channel_send",
      "collab_channel_close",
    ]) {
      const res = dispatchIframeRpcMessage(
        {
          origin: "https://trusted.example.com",
          source: iframeWindow,
          data: { channel: IFRAME_RPC_CHANNEL, version: 1, id: `m-${method}`, method, params: {} },
        },
        {
          iframeWindow,
          expectedOrigin: "https://trusted.example.com",
          onRequestCollabTicket: async () => ({ ticket: VALID_TICKET }),
        },
      );
      assert.deepEqual(res, { accepted: false, reason: "collab_port_required" });
    }
    assert.equal(replies.length, 4);
    for (const r of replies) {
      assert.equal((r as { error?: string }).error, "COLLAB_PORT_REQUIRED");
    }
  });

  it("enforces canWrite permission denial on request_collab_ticket and strips extraneous secret fields", async () => {
    const replies: Array<Record<string, unknown>> = [];
    const mockPort = {
      postMessage(payload: unknown) {
        replies.push(payload as Record<string, unknown>);
      },
    };
    const roFile = {
      spaceSlug: "design",
      relPath: "boards/main.bin",
      fdbUri: "fdb://design/vfs/file/boards/main.bin",
      fileName: "main.bin",
      mimeType: "application/octet-stream",
      canWrite: false,
    };

    // Requesting editor role when canWrite=false MUST be rejected with FORBIDDEN
    let called = false;
    const denied = dispatchIframeRpcPortMessage(
      {
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "t-deny",
        method: "request_collab_ticket",
        params: { role: "editor" },
      },
      mockPort,
      {
        file: roFile,
        onRequestCollabTicket: async () => {
          called = true;
          return { ticket: VALID_TICKET };
        },
      },
    );
    assert.deepEqual(denied, { accepted: false, reason: "forbidden" });
    assert.equal(called, false);
    assert.equal(replies[0]?.error, "FORBIDDEN");

    // Viewer request succeeds and never leaks cookie/jwt/session fields from raw response
    replies.length = 0;
    const ok = dispatchIframeRpcPortMessage(
      {
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "t-ok",
        method: "request_collab_ticket",
        params: { role: "viewer", ttl_seconds: 120 },
      },
      mockPort,
      {
        file: roFile,
        onRequestCollabTicket: async () => ({
          ticket: VALID_TICKET,
          room_id: "room_0123456789abcdef0123456789abcdef",
          role: "viewer",
          expires_at: "2026-12-25T15:00:00Z",
          channel_url: VALID_CHANNEL_URL,
          cookie: "SHOULD_NEVER_LEAK",
          jwt: "SHOULD_NEVER_LEAK",
        }),
      },
    );
    assert.equal(ok.accepted, true);
    await new Promise((r) => setTimeout(r, 10));
    const result = replies[0]?.result as Record<string, unknown>;
    assert.equal(result.ticket, VALID_TICKET);
    assert.equal(result.role, "viewer");
    assert.equal(result.channel_url, VALID_CHANNEL_URL);
    assert.equal("cookie" in result, false);
    assert.equal("jwt" in result, false);
  });

  it("relays Uint8Array and base64 frames, enforces 2 MiB frame ceiling, and closes all WS on dispose/reload", async () => {
    const sockets: MockWebSocket[] = [];
    const ch = createFakeChannel();

    const host = createIframeRpcChannelHost({
      createChannel: () => ({ port1: ch.port1, port2: ch.port2 }),
      getContext: () => ({
        currentOrigin: "https://app.example.com",
        file: {
          spaceSlug: "eng",
          relPath: "models/scene.bin",
          fdbUri: "fdb://eng/vfs/file/models/scene.bin",
          fileName: "scene.bin",
          mimeType: "application/octet-stream",
          canWrite: true,
        },
        onRequestCollabTicket: async () => ({
          ticket: VALID_TICKET,
          room_id: "room_0123456789abcdef0123456789abcdef",
          role: "editor",
          expires_at: "2026-12-25T15:00:00Z",
          channel_url: VALID_CHANNEL_URL,
          max_frame_bytes: COLLAB_MAX_FRAME_BYTES,
        }),
        createWebSocket: (url: string) => {
          const ws = new MockWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      }),
    });

    assert.equal(host.handleIframeLoad(ch.fakeWindow), true);

    // 1. Open channel transparently (auto-acquires ticket)
    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "open-1",
      method: "collab_channel_open",
      params: { role: "editor", encoding: "binary" },
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].url, `wss://app.example.com${VALID_CHANNEL_URL}`);
    assert.equal(sockets[0].binaryType, "arraybuffer");

    const openReply = ch.hostMessages.find((m) => m.id === "open-1");
    assert.ok(openReply);
    assert.equal(openReply.ok, true);
    const channelId = (openReply.result as { channelId: string }).channelId;
    assert.ok(channelId);

    // Simulate WS open event -> forwarded to iframe via MessagePort
    sockets[0].simulateOpen();
    assert.ok(
      ch.hostMessages.some(
        (m) =>
          m.event === IFRAME_RPC_COLLAB_EVENT &&
          (m.params as { type?: string; channelId?: string }).type === "open" &&
          (m.params as { channelId?: string }).channelId === channelId,
      ),
    );

    // 2. Send Uint8Array frame -> reaches host WS
    const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "send-bin",
      method: "collab_channel_send",
      params: { channelId, data: payload },
    });
    assert.equal(sockets[0].sent.length, 1);
    assert.deepEqual(Array.from(sockets[0].sent[0] as Uint8Array), [0xde, 0xad, 0xbe, 0xef]);

    // 3. Send base64 frame -> decoded to Uint8Array and sent over WS
    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "send-b64",
      method: "collab_channel_send",
      params: { channelId, base64: btoa("hello") },
    });
    assert.equal(sockets[0].sent.length, 2);
    assert.deepEqual(Array.from(sockets[0].sent[1] as Uint8Array), [104, 101, 108, 108, 111]);

    // 4. Oversized frame (> 2 MiB) MUST be rejected with FRAME_TOO_LARGE and NEVER sent
    const oversized = new Uint8Array(COLLAB_MAX_FRAME_BYTES + 1);
    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "send-huge",
      method: "collab_channel_send",
      params: { channelId, data: oversized },
    });
    const hugeReply = ch.hostMessages.find((m) => m.id === "send-huge");
    assert.equal(hugeReply?.ok, false);
    assert.equal(hugeReply?.error, "FRAME_TOO_LARGE");
    assert.equal(sockets[0].sent.length, 2);

    // 5. Inbound binary frame from server -> relayed to iframe over MessagePort
    const inbound = new Uint8Array([1, 2, 3, 4]).buffer;
    sockets[0].simulateMessage(inbound);
    const frameEvt = ch.hostMessages.find(
      (m) =>
        m.event === IFRAME_RPC_COLLAB_EVENT && (m.params as { type?: string }).type === "frame",
    );
    assert.ok(frameEvt);
    assert.deepEqual(Array.from((frameEvt.params as { data: Uint8Array }).data), [1, 2, 3, 4]);

    // 6. Channel cap enforcement (<= COLLAB_MAX_ACTIVE_CHANNELS)
    for (let i = 1; i < COLLAB_MAX_ACTIVE_CHANNELS; i++) {
      ch.sendFromIframe({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: `open-extra-${i}`,
        method: "collab_channel_open",
        params: { ticket: VALID_TICKET },
      });
    }
    assert.equal(sockets.length, COLLAB_MAX_ACTIVE_CHANNELS);
    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "open-overflow",
      method: "collab_channel_open",
      params: { ticket: VALID_TICKET },
    });
    const overflowReply = ch.hostMessages.find((m) => m.id === "open-overflow");
    assert.equal(overflowReply?.error, "TOO_MANY_CHANNELS");

    // 7. Explicit collab_channel_close tears down a single channel
    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "close-1",
      method: "collab_channel_close",
      params: { channelId, code: 1000, reason: "user left" },
    });
    assert.equal(sockets[0].closedWith.length, 1);
    assert.equal(sockets[0].closedWith[0].code, 1000);

    // 8. Unmount / dispose MUST close ALL remaining active sockets cleanly
    host.dispose();
    for (let i = 1; i < sockets.length; i++) {
      assert.equal(sockets[i].closedWith.length, 1);
      assert.equal(sockets[i].closedWith[0].code, 1000);
      assert.equal(sockets[i].closedWith[0].reason, "iframe disposed");
    }
    assert.equal(ch.port1.closed, true);
  });
});
