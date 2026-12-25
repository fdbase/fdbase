import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  COLLAB_MAX_FRAME_BYTES,
  IFRAME_RPC_CHANNEL,
  IFRAME_RPC_COLLAB_EVENT,
  IFRAME_SANDBOX_ATTR,
  type IframeRpcChannelHost,
  type IframeRpcWebSocketLike,
  createIframeRpcChannelHost,
} from "@/shell/iframe-security";
import { SandboxedSlotIframe } from "@/shell/SandboxedSlotIframe";

afterEach(() => {
  cleanup();
});

class MockHostWebSocket implements IframeRpcWebSocketLike {
  readyState = 0;
  binaryType = "blob";
  onopen: ((event: unknown) => unknown) | null = null;
  onmessage: ((event: { data: unknown }) => unknown) | null = null;
  onerror: ((event: unknown) => unknown) | null = null;
  onclose: ((event: { code?: number; reason?: string; wasClean?: boolean }) => unknown) | null =
    null;

  readonly url: string;
  readonly sent: Array<string | Uint8Array | ArrayBuffer> = [];
  readonly closed: Array<{ code?: number; reason?: string }> = [];

  constructor(url: string) {
    this.url = url;
  }

  send(data: string | Uint8Array | ArrayBuffer) {
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closed.push({ code, reason });
  }
}

const SAMPLE_TICKET =
  "fdct_v1.eyJ0aWQiOiIxMjM0NTY3ODkwYWJjZGVmIn0.0123456789abcdef0123456789abcdef";
const SAMPLE_CHANNEL_URL = `/api/v1/ext/collab-channel/${SAMPLE_TICKET}`;

describe("SandboxedSlotIframe L2 collab_channel lifecycle and sandbox guard", () => {
  it("locks same-origin sandbox without allow-same-origin and closes active collab WS on unmount", async () => {
    const sockets: MockHostWebSocket[] = [];
    const hostMessages: Array<Record<string, unknown>> = [];
    let activePort1: {
      onmessage: ((event: MessageEvent) => unknown) | null;
      postMessage(msg: unknown): void;
      close(): void;
      start(): void;
    } | null = null;

    const customCreateChannelHost = (
      opts: Parameters<typeof createIframeRpcChannelHost>[0],
    ): IframeRpcChannelHost =>
      createIframeRpcChannelHost({
        ...opts,
        createChannel: () => {
          activePort1 = {
            onmessage: null,
            postMessage(payload: unknown) {
              hostMessages.push(payload as Record<string, unknown>);
            },
            close() {},
            start() {},
          };
          return { port1: activePort1, port2: { close() {} } };
        },
      });

    const { container, unmount } = render(
      <SandboxedSlotIframe
        entryUrl="/apps/ext-canvas/index.html"
        title="Collaborative Canvas"
        currentOrigin="https://workspace.example.com"
        strictSandbox="allow-scripts allow-same-origin allow-forms"
        sandboxPolicy="auto"
        createChannelHost={customCreateChannelHost}
        rpcContext={{
          spaceSlug: "eng",
          file: {
            spaceSlug: "eng",
            relPath: "boards/diagram.bin",
            fdbUri: "fdb://eng/vfs/file/boards/diagram.bin",
            fileName: "diagram.bin",
            mimeType: "application/octet-stream",
            canWrite: true,
          },
          onRequestCollabTicket: async () => ({
            ticket: SAMPLE_TICKET,
            room_id: "room_0123456789abcdef0123456789abcdef",
            role: "editor",
            expires_at: "2026-12-25T15:00:00Z",
            channel_url: SAMPLE_CHANNEL_URL,
            max_frame_bytes: COLLAB_MAX_FRAME_BYTES,
          }),
          createWebSocket: (url: string) => {
            const ws = new MockHostWebSocket(url);
            sockets.push(ws);
            return ws;
          },
        }}
      />,
    );

    const iframe = container.querySelector("iframe");
    expect(iframe).toBeTruthy();
    // Same-origin iframe MUST stay permanently locked to allow-scripts allow-forms (zero allow-same-origin)
    expect(iframe?.getAttribute("sandbox")).toBe(IFRAME_SANDBOX_ATTR);
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");

    Object.defineProperty(iframe, "contentWindow", {
      value: { postMessage() {} },
      configurable: true,
    });
    fireEvent.load(iframe!);
    expect(activePort1).toBeTruthy();

    // Open collab channel over bound MessagePort
    activePort1!.onmessage?.({
      data: {
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "open-ui",
        method: "collab_channel_open",
        params: { role: "editor" },
      },
    } as MessageEvent);
    await new Promise((r) => setTimeout(r, 15));

    expect(sockets.length).toBe(1);
    expect(sockets[0].url).toBe(`wss://workspace.example.com${SAMPLE_CHANNEL_URL}`);
    const openReply = hostMessages.find((m) => m.id === "open-ui");
    expect(openReply?.ok).toBe(true);
    const channelId = (openReply?.result as { channelId: string } | undefined)?.channelId ?? "";
    expect(channelId).not.toBe("");

    // Server emits open + binary frame -> forwarded over MessagePort
    sockets[0].readyState = 1;
    sockets[0].onopen?.({});
    sockets[0].onmessage?.({ data: new Uint8Array([7, 8, 9]).buffer });
    expect(
      hostMessages.some(
        (m) =>
          m.event === IFRAME_RPC_COLLAB_EVENT &&
          (m.params as { type?: string; channelId?: string }).type === "frame" &&
          (m.params as { channelId?: string }).channelId === channelId,
      ),
    ).toBe(true);

    // Unmounting SandboxedSlotIframe MUST automatically close the active host WebSocket
    unmount();
    expect(sockets[0].closed.length).toBe(1);
    expect(sockets[0].closed[0].code).toBe(1000);
    expect(sockets[0].closed[0].reason).toBe("iframe disposed");
  });
});
