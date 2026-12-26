import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  IFRAME_RPC_CHANNEL,
  IFRAME_RPC_DESKTOP_AUDIO_EVENT,
  createIframeRpcChannelHost,
  dispatchIframeRpcMessage,
  isDesktopAudioBridgeAllowed,
} from "../shell/iframe-security.ts";
import type { DesktopAudioBridgeLike } from "../shell/iframe-desktop-audio-rpc.ts";

function makeFakeChannel() {
  const sentToIframe: unknown[] = [];
  let port1OnMessage: ((ev: MessageEvent) => unknown) | null = null;
  let closed = false;
  const port1 = {
    get onmessage() {
      return port1OnMessage;
    },
    set onmessage(fn: ((ev: MessageEvent) => unknown) | null) {
      port1OnMessage = fn;
    },
    postMessage(msg: unknown) {
      sentToIframe.push(msg);
    },
    close() {
      closed = true;
    },
    start() {},
  };
  return {
    port1,
    port2: { close() {} },
    sentToIframe,
    isClosed: () => closed,
    sendFromIframe(data: unknown) {
      port1OnMessage?.({ data } as MessageEvent);
    },
  };
}

describe("L2 meetings scoped desktop native-recording RPC bridge", () => {
  it("allowlists only meetings plugin slugs and fails closed for all others", () => {
    assert.equal(isDesktopAudioBridgeAllowed("workspace-meetings"), true);
    assert.equal(isDesktopAudioBridgeAllowed("meetings"), true);
    assert.equal(isDesktopAudioBridgeAllowed("mod-meetings"), true);
    assert.equal(isDesktopAudioBridgeAllowed("workspace-projects"), false);
    assert.equal(isDesktopAudioBridgeAllowed("workspace-calendar"), false);
    assert.equal(isDesktopAudioBridgeAllowed(""), false);
    assert.equal(isDesktopAudioBridgeAllowed(null), false);
    assert.equal(isDesktopAudioBridgeAllowed(undefined), false);
  });

  it("rejects desktop_audio_* RPC over ambient window.postMessage", () => {
    const replies: unknown[] = [];
    const fakeWin = {
      postMessage(payload: unknown) {
        replies.push(payload);
      },
    } as unknown as Window;

    const res = dispatchIframeRpcMessage(
      {
        origin: "https://meetings.example.com",
        source: fakeWin,
        data: {
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "req-1",
          method: "desktop_audio_get_capabilities",
        },
      },
      {
        iframeWindow: fakeWin,
        expectedOrigin: "https://meetings.example.com",
        boundPluginSlug: "workspace-meetings",
        allowDesktopAudioBridge: true,
      },
    );

    assert.equal(res.accepted, false);
    assert.equal(res.reason, "desktop_audio_port_required");
    assert.equal((replies[0] as { error?: string }).error, "DESKTOP_AUDIO_PORT_REQUIRED");
  });

  it("fails closed when allowDesktopAudioBridge is absent or plugin slug is not allowlisted", () => {
    const ch = makeFakeChannel();
    const host = createIframeRpcChannelHost({
      getContext: () => ({
        boundPluginSlug: "workspace-projects",
        allowDesktopAudioBridge: true,
        spaceSlug: "eng",
      }),
      createChannel: () => ch,
    });
    const fakeWin = { postMessage() {} } as unknown as Window;
    assert.equal(host.handleIframeLoad(fakeWin), true);

    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "req-untrusted",
      method: "desktop_audio_start_recording",
      params: { title: "Spy" },
    });

    const reply = ch.sentToIframe.at(-1) as { ok: boolean; error?: string };
    assert.equal(reply.ok, false);
    assert.equal(reply.error, "DESKTOP_AUDIO_FORBIDDEN");
    host.dispose();
  });

  it("enforces PIPL voiceprint lock, space scoping, recording lifecycle, and listener cleanup on dispose", async () => {
    let levelCb: ((f: unknown) => void) | null = null;
    let unsubCount = 0;
    const startCalls: unknown[] = [];

    const mockBridge: DesktopAudioBridgeLike = {
      getAudioDevices: async () => [{ id: "mic-1", name: "Built-in Mic", kind: "input" }],
      startNativeRecording: async (input) => {
        startCalls.push(input);
        return { active: true, sessionId: "rec-42", tccPermissionSuspected: false };
      },
      stopNativeRecording: async () => ({
        sessionId: "rec-42",
        wavPath: "/tmp/rec-42.wav",
        durationMs: 12000,
        sizeBytes: 384000,
        tccPermissionSuspected: false,
      }),
      onRecordingLevel: (fn) => {
        levelCb = fn as (f: unknown) => void;
        return () => {
          unsubCount += 1;
          levelCb = null;
        };
      },
      listMeetingSessions: async () => ({ sessions: [], autoRecordStarted: false }),
      copyComplianceNotice: async () => ({ ok: true, text: "Notice" }),
      listSpooledAudio: async () => [],
      retrySpooledAudio: async (id) => ({ ok: true, id }),
      deleteSpooledAudio: async () => true,
    };

    const ch = makeFakeChannel();
    const host = createIframeRpcChannelHost({
      getContext: () => ({
        boundPluginSlug: "workspace-meetings",
        allowDesktopAudioBridge: true,
        spaceSlug: "eng",
        desktopAudioBridge: mockBridge,
      }),
      createChannel: () => ch,
    });
    const fakeWin = { postMessage() {} } as unknown as Window;
    assert.equal(host.handleIframeLoad(fakeWin), true);

    // 1. Capabilities query
    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "cap",
      method: "desktop_audio_get_capabilities",
    });
    const capReply = ch.sentToIframe.at(-1) as { ok: boolean; result?: { canRecord: boolean } };
    assert.equal(capReply.ok, true);
    assert.equal(capReply.result?.canRecord, true);

    // 2. PIPL voiceprint lock MUST fail closed
    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "pipl",
      method: "desktop_audio_start_recording",
      params: { title: "Standup", enableCrossMeetingVoiceprint: true },
    });
    const piplReply = ch.sentToIframe.at(-1) as { ok: boolean; error?: string };
    assert.equal(piplReply.ok, false);
    assert.equal(piplReply.error, "PIPL_VOICEPRINT_FORBIDDEN");
    assert.equal(startCalls.length, 0);

    // 3. Cross-space mismatch MUST fail closed
    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "space",
      method: "desktop_audio_start_recording",
      params: { title: "Standup", spaceSlug: "finance" },
    });
    const spaceReply = ch.sentToIframe.at(-1) as { ok: boolean; error?: string };
    assert.equal(spaceReply.ok, false);
    assert.equal(spaceReply.error, "SPACE_SWITCH_FORBIDDEN");

    // 4. Valid start + stop recording
    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "start",
      method: "desktop_audio_start_recording",
      params: {
        title: "Design Sync",
        captureMode: "system_and_mic",
        consentMode: "explicit_banner",
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const startReply = ch.sentToIframe.at(-1) as {
      ok: boolean;
      result?: { active: boolean; sessionId: string };
    };
    assert.equal(startReply.ok, true);
    assert.equal(startReply.result?.sessionId, "rec-42");
    assert.deepEqual(startCalls[0], {
      title: "Design Sync",
      spaceSlug: "eng",
      captureMode: "system_and_mic",
      consentMode: "explicit_banner",
    });

    // 5. Subscribe & forward live level event, then verify dispose tears down listeners
    ch.sendFromIframe({
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "sub",
      method: "desktop_audio_subscribe",
    });
    assert.ok(levelCb !== null);
    (levelCb as (f: unknown) => void)({ sessionId: "rec-42", rmsLinear: 0.42 });
    const levelEvent = ch.sentToIframe.at(-1) as {
      event?: string;
      params?: { type: string; payload: { rmsLinear: number } };
    };
    assert.equal(levelEvent.event, IFRAME_RPC_DESKTOP_AUDIO_EVENT);
    assert.equal(levelEvent.params?.type, "recording_level");
    assert.equal(levelEvent.params?.payload.rmsLinear, 0.42);

    host.dispose();
    assert.equal(unsubCount, 1);
    assert.equal(ch.isClosed(), true);
  });
});
