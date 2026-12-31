import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { IpcMainInvokeEventLike, IpcRendererEventLike } from "../ipc-types.js";
import { FDBaseDesktopApp, type ElectronRuntimeLike } from "../main.js";
import { createRemotePreloadBridge, exposeRemoteBridge, REMOTE_IPC_CHANNELS } from "../preload-remote.js";
import { createShellPreloadBridge, exposeShellBridge, SHELL_IPC_CHANNELS } from "../preload-shell.js";
import { SHELL_APP_ORIGIN, WORKBENCH_APP_ORIGIN } from "../security.js";

const PHASE2_CHANNELS = [
  "FALLBACK_GET_STATUS",
  "FALLBACK_SET_PROFILES",
  "FALLBACK_CLEAR_HEALTH",
  "USAGE_GET_LIMITS",
  "USAGE_RECORD",
  "SSH_LIST_NODES",
  "SSH_UPSERT_NODE",
  "SSH_REMOVE_NODE",
  "SSH_PROBE_NODE",
  "VOICE_GET_STATUS",
  "VOICE_DISPATCH",
] as const;

function makeRuntime(userDataDir: string) {
  const handlers = new Map<string, (ev: IpcMainInvokeEventLike, ...args: unknown[]) => unknown>();
  let readyResolve!: () => void;
  let nextId = 700;

  class MockView {
    readonly webContents: any;
    constructor() {
      const id = ++nextId;
      let cur = `${SHELL_APP_ORIGIN}/`;
      this.webContents = {
        id,
        loadURL: async (u: string) => { cur = u; },
        getURL: () => cur,
        send: () => {},
        setWindowOpenHandler: () => {},
        on: () => this.webContents,
        isDestroyed: () => false,
        close: () => {},
      };
    }
    setBounds() {}
  }

  class MockBaseWindow {
    readonly contentView = { addChildView() {}, removeChildView() {} };
    getContentBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
    show() {} hide() {} focus() {} restore() {} isMinimized() { return false; } isDestroyed() { return false; }
    setTitle() {} setBackgroundColor() {} on() { return this; }
  }

  const runtime: ElectronRuntimeLike = {
    app: {
      isPackaged: false,
      requestSingleInstanceLock: () => true,
      setAsDefaultProtocolClient: () => true,
      whenReady: () => new Promise<void>((r) => { readyResolve = r; }),
      getPath: () => userDataDir,
      getVersion: () => "0.3.0",
      getLocale: () => "en-US",
      setName: () => {},
      quit: () => {},
      on: () => {},
    },
    BrowserWindow: class {} as never,
    BaseWindow: MockBaseWindow as never,
    WebContentsView: MockView as never,
    protocol: { handle: () => {} },
    session: { defaultSession: {}, fromPartition: () => ({}) },
    Menu: { buildFromTemplate: (items) => ({ items }) },
    Tray: class { setToolTip() {} setContextMenu() {} on() { return this; } destroy() {} } as never,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    nativeTheme: { shouldUseDarkColors: false },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn); } },
  };
  return { runtime, handlers, resolveReady: () => readyResolve() };
}

function makeMockEdge(running = true) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const rec = (method: string, ...args: unknown[]) => { calls.push({ method, args }); };
  const edge = {
    isRunning: running,
    start: async () => ({
      status: "ok", protocol_version: 1, app_version: "0.3.0", sidecar_version: "0.3.0",
      tls_provider: "ring", credential_backend: "file",
    }),
    onEvent: () => () => {},
    onAudioLevel: () => () => {},
    onLocalRunEvent: () => () => {},
    addServer: async () => ({}),
    setLocalCapabilities: async () => ({ ok: true, localCapabilities: {} }),
    updateDiagnosticsPreferences: async () => ({}),
    shutdown: async () => {},
    getFallbackStatus: async () => {
      rec("getFallbackStatus");
      return {
        activeProfileId: "claude-primary",
        profiles: [{
          profile: { id: "claude-primary", engine: "claude", label: "Claude Pro", priority: 0, enabled: true },
          health: "healthy",
          isAvailable: true,
        }],
      };
    },
    setFallbackProfiles: async (profiles: unknown) => {
      rec("setFallbackProfiles", profiles);
      return { profiles: [], activeProfileId: "claude-primary" };
    },
    clearFallbackHealth: async (profileId: string) => {
      rec("clearFallbackHealth", profileId);
      return { ok: true };
    },
    getUsageLimits: async () => {
      rec("getUsageLimits");
      return {
        providers: [{
          provider: "claude",
          available: true,
          source: "localEdgeLedger",
          windows: [{ windowName: "5h", windowSeconds: 18000, usedTokens: 1200, usedRequests: 4 }],
          totalInputTokens: 800,
          totalOutputTokens: 400,
          totalCacheReadTokens: 0,
          collectedAt: "2026-12-31T00:00:00Z",
          stale: false,
        }],
      };
    },
    recordUsage: async (input: unknown) => {
      rec("recordUsage", input);
      return { ok: true };
    },
    listSshNodes: async () => {
      rec("listSshNodes");
      return {
        nodes: [{
          id: "gpu-box",
          label: "GPU Box",
          host: "10.0.0.5",
          port: 22,
          remoteSocketPath: "/run/fdbase/node.sock",
          strictHostKey: "strict",
        }],
      };
    },
    upsertSshNode: async (target: unknown) => {
      rec("upsertSshNode", target);
      return target;
    },
    removeSshNode: async (id: string) => {
      rec("removeSshNode", id);
      return { deleted: true };
    },
    probeSshNode: async (id: string) => {
      rec("probeSshNode", id);
      return { reachable: true, remoteOs: "linux", remoteArch: "x86_64", nodeInstalled: true, latencyMs: 14 };
    },
    getVoiceDictationStatus: async () => {
      rec("getVoiceDictationStatus");
      return { active: false, available: true, language: "en-US", engine: "whisper" };
    },
    dispatchVoiceDictation: async (input: unknown) => {
      rec("dispatchVoiceDictation", input);
      return { ok: true, dispatchedId: "vd-1" };
    },
  };
  return { edge, calls };
}

test("Phase 2 preload bridges expose all new channels on shell & remote without leaking ipcRenderer", async () => {
  const invoked: Array<{ channel: string; args: unknown[] }> = [];
  const mockIpc = {
    invoke: async (channel: string, ...args: unknown[]) => {
      invoked.push({ channel, args });
      return { ok: true };
    },
    on: (_ch: string, _fn: (e: IpcRendererEventLike, ...args: unknown[]) => void) => {},
    removeListener: (_ch: string, _fn: (e: IpcRendererEventLike, ...args: unknown[]) => void) => {},
  };

  for (const key of PHASE2_CHANNELS) {
    assert.equal(SHELL_IPC_CHANNELS[key], REMOTE_IPC_CHANNELS[key], `Channel mismatch for ${key}`);
    assert.match(SHELL_IPC_CHANNELS[key], /^fdb:(fallback|usage|ssh|voice):/);
  }

  const exposed = new Map<string, Record<string, unknown>>();
  const cb = { exposeInMainWorld: (k: string, api: unknown) => { exposed.set(k, api as Record<string, unknown>); } };
  const shell = exposeShellBridge(cb, mockIpc);
  const remote = exposeRemoteBridge(cb, mockIpc);

  assert.equal(Object.isFrozen(shell), true);
  assert.equal(Object.isFrozen(remote), true);
  for (const api of [exposed.get("fdbaseShell")!, exposed.get("fdbaseDesktop")!]) {
    assert.equal("ipcRenderer" in api, false, "Bridge must never leak ipcRenderer");
    assert.equal("require" in api, false, "Bridge must never leak require");
    assert.equal("process" in api, false, "Bridge must never leak process");
  }

  for (const bridge of [createShellPreloadBridge(mockIpc), createRemotePreloadBridge(mockIpc)]) {
    invoked.length = 0;
    await bridge.getFallbackStatus();
    await bridge.setFallbackProfiles([{ id: "p1", engine: "claude", label: "Primary", priority: 0, enabled: true }]);
    await bridge.clearFallbackHealth("p1");
    await bridge.getUsageLimits();
    await bridge.recordUsage({ provider: "claude", inputTokens: 100, outputTokens: 50 });
    await bridge.listSshNodes();
    await bridge.upsertSshNode({
      id: "gpu-1",
      label: "GPU 1",
      host: "10.0.0.9",
      port: 22,
      remoteSocketPath: "/run/fdbase/node.sock",
    });
    await bridge.removeSshNode("gpu-1");
    await bridge.probeSshNode("gpu-1");
    await bridge.getVoiceDictationStatus();
    await bridge.dispatchVoiceDictation({ transcript: "run unit tests", targetKind: "pty", autoSubmit: true });

    assert.equal(invoked.length, PHASE2_CHANNELS.length);
    assert.deepEqual(
      invoked.map((x) => x.channel),
      PHASE2_CHANNELS.map((k) => REMOTE_IPC_CHANNELS[k]),
    );
  }
});

test("Phase 2 main IPC handlers enforce origin checks, input validation, edge-unavailable errors, and forwarding", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-p2-ipc-"));
  try {
    const mock = makeRuntime(tmpDir);
    const { edge, calls } = makeMockEdge(true);
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir: tmpDir,
      edgeSupervisor: edge as never,
      seedDefaultLocalServer: true,
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 20));

    const protoHttps = "https:";
    const protoHttp = "http:";
    const evilEv: IpcMainInvokeEventLike = { senderFrame: { url: `${protoHttps}//evil.example.com/` } };
    const subFrameEv: IpcMainInvokeEventLike = {
      senderFrame: { url: `${SHELL_APP_ORIGIN}/sub` },
      sender: { mainFrame: { url: `${SHELL_APP_ORIGIN}/` } },
    };
    const shellEv: IpcMainInvokeEventLike = { senderFrame: { url: `${SHELL_APP_ORIGIN}/` } };
    const wbEv: IpcMainInvokeEventLike = { senderFrame: { url: `${WORKBENCH_APP_ORIGIN}/spaces/dev` } };
    const activeSrvEv: IpcMainInvokeEventLike = { senderFrame: { url: `${protoHttp}//127.0.0.1:8080/spaces/dev` } };

    // 1. Untrusted origins & subframes MUST be rejected with PERMISSION_DENIED on every Phase 2 channel
    for (const key of PHASE2_CHANNELS) {
      const ch = REMOTE_IPC_CHANNELS[key];
      const fn = mock.handlers.get(ch);
      assert.ok(fn, `Missing handler for ${ch}`);
      await assert.rejects(async () => await fn(evilEv), /PERMISSION_DENIED/, `${ch} must reject evil origin`);
      await assert.rejects(async () => await fn(subFrameEv), /PERMISSION_DENIED/, `${ch} must reject subframe`);
    }

    const C = REMOTE_IPC_CHANNELS;

    // 2. Input validation: malformed/empty profile & node IDs, leading '-' SSH host, empty/oversized voice transcript
    for (const badId of ["", "   ", "-leading", "../escape", "bad/id", "bad\x00id"]) {
      await assert.rejects(
        async () => await mock.handlers.get(C.FALLBACK_CLEAR_HEALTH)!(shellEv, badId),
        /INVALID_INPUT/,
        `profileId "${badId}" must be rejected`,
      );
      await assert.rejects(
        async () => await mock.handlers.get(C.SSH_REMOVE_NODE)!(wbEv, badId),
        /INVALID_INPUT/,
        `nodeId "${badId}" must be rejected`,
      );
      await assert.rejects(
        async () => await mock.handlers.get(C.SSH_PROBE_NODE)!(wbEv, badId),
        /INVALID_INPUT/,
        `probe nodeId "${badId}" must be rejected`,
      );
    }

    for (const badHost of ["-oProxyCommand=id", "--evil", "host;rm -rf /", "bad host", ""]) {
      await assert.rejects(
        async () => await mock.handlers.get(C.SSH_UPSERT_NODE)!(shellEv, {
          id: "node-1",
          label: "Node 1",
          host: badHost,
          port: 22,
          remoteSocketPath: "/run/fdbase/node.sock",
        }),
        /INVALID_INPUT/,
        `SSH host "${badHost}" must be rejected`,
      );
    }

    await assert.rejects(
      async () => await mock.handlers.get(C.SSH_UPSERT_NODE)!(shellEv, {
        id: "node-1",
        label: "Node 1",
        host: "10.0.0.5",
        user: "-oProxyCommand=id",
        remoteSocketPath: "/run/fdbase/node.sock",
      }),
      /INVALID_INPUT/,
    );

    for (const badTranscript of ["", "   \n\t ", "x".repeat(32_769), "hello\0world"]) {
      await assert.rejects(
        async () => await mock.handlers.get(C.VOICE_DISPATCH)!(wbEv, { transcript: badTranscript }),
        /INVALID_INPUT/,
        "Empty, null-byte, or oversized voice transcript must be rejected",
      );
    }

    await assert.rejects(
      async () => await mock.handlers.get(C.FALLBACK_SET_PROFILES)!(shellEv, Array.from({ length: 65 }, (_, i) => ({
        id: `p${i}`, engine: "claude", label: `P${i}`, priority: i, enabled: true,
      }))),
      /INVALID_INPUT/,
      "Oversized fallback profile list must be rejected",
    );

    await assert.rejects(
      async () => await mock.handlers.get(C.USAGE_RECORD)!(wbEv, {
        provider: "claude",
        inputTokens: -1,
        outputTokens: 10,
      }),
      /INVALID_INPUT/,
    );

    // 3. Valid IPC calls from shell, workbench, and active trusted server forward accurately to EdgeSupervisor
    calls.length = 0;
    const fbStatus = await mock.handlers.get(C.FALLBACK_GET_STATUS)!(shellEv) as { activeProfileId: string };
    assert.equal(fbStatus.activeProfileId, "claude-primary");

    await mock.handlers.get(C.FALLBACK_SET_PROFILES)!(wbEv, [
      { id: "claude-primary", engine: "claude", label: "Claude", priority: 0, enabled: true },
    ]);
    assert.equal(await mock.handlers.get(C.FALLBACK_CLEAR_HEALTH)!(activeSrvEv, "claude-primary"), true);

    const usage = await mock.handlers.get(C.USAGE_GET_LIMITS)!(wbEv) as { providers: unknown[] };
    assert.equal(usage.providers.length, 1);
    assert.equal(
      await mock.handlers.get(C.USAGE_RECORD)!(activeSrvEv, {
        provider: "claude",
        profileId: "claude-primary",
        inputTokens: 500,
        outputTokens: 250,
        costUsd: 0.02,
      }),
      true,
    );

    const nodes = await mock.handlers.get(C.SSH_LIST_NODES)!(shellEv) as unknown[];
    assert.equal(nodes.length, 1);
    const upserted = await mock.handlers.get(C.SSH_UPSERT_NODE)!(wbEv, {
      id: "gpu-box",
      label: "GPU Box",
      host: "10.0.0.5",
      port: 2222,
      user: "ubuntu",
      remoteSocketPath: "/run/fdbase/node.sock",
      strictHostKey: "strict",
      tags: ["gpu"],
    }) as { id: string; port: number };
    assert.equal(upserted.id, "gpu-box");
    assert.equal(upserted.port, 2222);
    assert.equal(await mock.handlers.get(C.SSH_REMOVE_NODE)!(shellEv, "gpu-box"), true);
    const probe = await mock.handlers.get(C.SSH_PROBE_NODE)!(activeSrvEv, "gpu-box") as { reachable: boolean };
    assert.equal(probe.reachable, true);

    const voiceStatus = await mock.handlers.get(C.VOICE_GET_STATUS)!(wbEv) as { available: boolean };
    assert.equal(voiceStatus.available, true);
    const dispatched = await mock.handlers.get(C.VOICE_DISPATCH)!(activeSrvEv, {
      transcript: "  deploy staging  ",
      targetSessionId: "pty-1",
      targetKind: "pty",
      language: "en-US",
      autoSubmit: true,
    }) as { ok: boolean; dispatchedId: string };
    assert.equal(dispatched.ok, true);
    assert.equal(dispatched.dispatchedId, "vd-1");

    assert.deepEqual(
      calls.map((c) => c.method),
      [
        "getFallbackStatus",
        "setFallbackProfiles",
        "clearFallbackHealth",
        "getUsageLimits",
        "recordUsage",
        "listSshNodes",
        "upsertSshNode",
        "removeSshNode",
        "probeSshNode",
        "getVoiceDictationStatus",
        "dispatchVoiceDictation",
      ],
    );

    // 4. Structured EDGE_UNAVAILABLE error when edge sidecar is stopped
    edge.isRunning = false;
    await assert.rejects(
      async () => await mock.handlers.get(C.FALLBACK_GET_STATUS)!(shellEv),
      (err: any) => err?.code === "EDGE_UNAVAILABLE" && /EDGE_UNAVAILABLE/.test(String(err?.message)),
    );
    await assert.rejects(
      async () => await mock.handlers.get(C.VOICE_GET_STATUS)!(wbEv),
      (err: any) => err?.code === "EDGE_UNAVAILABLE",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
