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

const PHASE1_CHANNELS = [
  "HARNESS_GET_REGISTRY",
  "TRUST_LIST_FOLDERS",
  "TRUST_GRANT_FOLDER",
  "TRUST_REVOKE_FOLDER",
  "TRUST_CHECK_FOLDER",
  "WORKTREE_CREATE",
  "WORKTREE_LIST",
  "WORKTREE_DIFF",
  "WORKTREE_CLEANUP",
  "PTY_SPAWN",
  "PTY_LIST",
  "PTY_WRITE",
  "PTY_RESIZE",
  "PTY_CLOSE",
  "SHIM_LIST",
  "SHIM_RESOLVE_HITL",
  "SHIM_SIGNAL",
] as const;

function makeRuntime(userDataDir: string) {
  const handlers = new Map<string, (ev: IpcMainInvokeEventLike, ...args: unknown[]) => unknown>();
  let readyResolve!: () => void;
  let nextId = 500;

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
    getHarnessRegistry: async () => {
      rec("getHarnessRegistry");
      return { agents: [{ id: "codex", name: "Codex", available: true }], totalCount: 1 };
    },
    listTrustedFolders: async () => {
      rec("listTrustedFolders");
      return { folders: [{ path: "/workspace/demo", trustLevel: "standard" as const }] };
    },
    grantFolderTrust: async (input: unknown) => {
      rec("grantFolderTrust", input);
      return { ...(input as Record<string, unknown>), grantedAt: "2026-12-31T00:00:00Z" };
    },
    revokeFolderTrust: async (p: string) => {
      rec("revokeFolderTrust", p);
      return { deleted: true };
    },
    checkFolderTrust: async (p: string, lvl?: string) => {
      rec("checkFolderTrust", p, lvl);
      return { path: p, allowed: true, trustLevel: "full_agent", requiredLevel: lvl };
    },
    createWorktree: async (input: unknown) => {
      rec("createWorktree", input);
      const i = input as { repoRoot: string; threadId: string };
      return { threadId: i.threadId, repoRoot: i.repoRoot, worktreePath: `${i.repoRoot}/.wt/${i.threadId}`, branch: `wt/${i.threadId}` };
    },
    listWorktrees: async (repoRoot: string) => {
      rec("listWorktrees", repoRoot);
      return { worktrees: [{ threadId: "t1", repoRoot, worktreePath: `${repoRoot}/.wt/t1`, branch: "wt/t1" }] };
    },
    diffWorktree: async (repoRoot: string, threadId: string) => {
      rec("diffWorktree", repoRoot, threadId);
      return { threadId, repoRoot, filesChanged: 2, insertions: 10, deletions: 3 };
    },
    cleanupWorktree: async (input: unknown) => {
      rec("cleanupWorktree", input);
      const i = input as { threadId: string };
      return { ok: true, threadId: i.threadId };
    },
    spawnPty: async (input: unknown) => {
      rec("spawnPty", input);
      const i = input as { command: string; cols?: number; rows?: number };
      return { sessionId: "pty-1", command: i.command, cols: i.cols ?? 80, rows: i.rows ?? 24, status: "running" };
    },
    listPtySessions: async () => {
      rec("listPtySessions");
      return { sessions: [{ sessionId: "pty-1", command: "bash", cols: 80, rows: 24, status: "running" }] };
    },
    writePtyInput: async (sessionId: string, input: string) => {
      rec("writePtyInput", sessionId, input);
      return { ok: true };
    },
    resizePty: async (sessionId: string, cols: number, rows: number) => {
      rec("resizePty", sessionId, cols, rows);
      return { ok: true };
    },
    closePty: async (sessionId: string) => {
      rec("closePty", sessionId);
      return { deleted: true };
    },
    listShimSessions: async () => {
      rec("listShimSessions");
      return { sessions: [{ sessionId: "shim-1", engine: "claude", status: "running" }] };
    },
    resolveShimHitl: async (sessionId: string, requestId: string, decision: string) => {
      rec("resolveShimHitl", sessionId, requestId, decision);
      return { ok: true };
    },
    signalShimSession: async (sessionId: string, signal: string) => {
      rec("signalShimSession", sessionId, signal);
      return { ok: true };
    },
  };
  return { edge, calls };
}

test("Phase 1 preload bridges expose all new channels on shell & remote without leaking ipcRenderer", async () => {
  const invoked: Array<{ channel: string; args: unknown[] }> = [];
  const mockIpc = {
    invoke: async (channel: string, ...args: unknown[]) => {
      invoked.push({ channel, args });
      return { ok: true };
    },
    on: (_ch: string, _fn: (e: IpcRendererEventLike, ...args: unknown[]) => void) => {},
    removeListener: (_ch: string, _fn: (e: IpcRendererEventLike, ...args: unknown[]) => void) => {},
  };

  for (const key of PHASE1_CHANNELS) {
    assert.equal(SHELL_IPC_CHANNELS[key], REMOTE_IPC_CHANNELS[key], `Channel mismatch for ${key}`);
    assert.match(SHELL_IPC_CHANNELS[key], /^fdb:(harness|trust|worktree|pty|shim):/);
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
    await bridge.getHarnessRegistry();
    await bridge.listTrustedFolders();
    await bridge.grantFolderTrust({ path: "/workspace/a", trustLevel: "standard" });
    await bridge.revokeFolderTrust("/workspace/a");
    await bridge.checkFolderTrust("/workspace/a", "read_only");
    await bridge.createWorktree({ repoRoot: "/workspace/repo", threadId: "thr-1" });
    await bridge.listWorktrees("/workspace/repo");
    await bridge.diffWorktree("/workspace/repo", "thr-1");
    await bridge.cleanupWorktree({ repoRoot: "/workspace/repo", threadId: "thr-1", force: true });
    await bridge.spawnPty({ command: "sh", args: ["-l"], cols: 100, rows: 30 });
    await bridge.listPtySessions();
    await bridge.writePtyInput("pty-1", "ls\n");
    await bridge.resizePty("pty-1", 120, 40);
    await bridge.closePty("pty-1");
    await bridge.listShimSessions();
    await bridge.resolveShimHitl("shim-1", "req-1", "allow_once");
    await bridge.signalShimSession("shim-1", "SIGINT");

    assert.equal(invoked.length, PHASE1_CHANNELS.length);
    assert.deepEqual(
      invoked.map((x) => x.channel),
      PHASE1_CHANNELS.map((k) => REMOTE_IPC_CHANNELS[k]),
    );
  }
});

test("Phase 1 main IPC handlers enforce sender-origin checks, input validation, edge-unavailable errors, and forwarding", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-p1-ipc-"));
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

    // 1. Untrusted origins and subframes MUST be rejected with PERMISSION_DENIED on every Phase 1 channel
    for (const key of PHASE1_CHANNELS) {
      const ch = REMOTE_IPC_CHANNELS[key];
      const fn = mock.handlers.get(ch);
      assert.ok(fn, `Missing handler for ${ch}`);
      await assert.rejects(async () => await fn(evilEv), /PERMISSION_DENIED/, `${ch} must reject evil origin`);
      await assert.rejects(async () => await fn(subFrameEv), /PERMISSION_DENIED/, `${ch} must reject subframe`);
    }

    // 2. Input validation rejects malformed threadId, invalid trustLevel, out-of-range PTY dims, and empty/bad session IDs
    const C = REMOTE_IPC_CHANNELS;
    await assert.rejects(
      async () => await mock.handlers.get(C.TRUST_GRANT_FOLDER)!(shellEv, { path: "/tmp/p", trustLevel: "root" }),
      /INVALID_INPUT/,
    );
    await assert.rejects(
      async () => await mock.handlers.get(C.TRUST_CHECK_FOLDER)!(shellEv, "/tmp/../etc", "standard"),
      /INVALID_INPUT/,
    );
    for (const badThread of ["", "   ", "../escape", "a/b", "bad\nid", "-leading-dash"]) {
      await assert.rejects(
        async () => await mock.handlers.get(C.WORKTREE_CREATE)!(wbEv, { repoRoot: "/workspace/r", threadId: badThread }),
        /INVALID_INPUT/,
        `threadId "${badThread}" must be rejected`,
      );
      await assert.rejects(
        async () => await mock.handlers.get(C.WORKTREE_DIFF)!(wbEv, "/workspace/r", badThread),
        /INVALID_INPUT/,
      );
    }
    for (const [cols, rows] of [[0, 24], [80, 0], [-1, 24], [80.5, 24], [501, 24], [80, 201], [NaN, 24]] as const) {
      await assert.rejects(
        async () => await mock.handlers.get(C.PTY_RESIZE)!(wbEv, "pty-1", cols, rows),
        /INVALID_INPUT/,
        `PTY dims (${cols}, ${rows}) must be rejected`,
      );
      await assert.rejects(
        async () => await mock.handlers.get(C.PTY_SPAWN)!(wbEv, { command: "bash", cols, rows }),
        /INVALID_INPUT/,
      );
    }
    for (const badSid of ["", "   ", "bad\x00id", "bad/id", "../x"]) {
      await assert.rejects(async () => await mock.handlers.get(C.PTY_WRITE)!(shellEv, badSid, "hi"), /INVALID_INPUT/);
      await assert.rejects(async () => await mock.handlers.get(C.PTY_CLOSE)!(shellEv, badSid), /INVALID_INPUT/);
      await assert.rejects(
        async () => await mock.handlers.get(C.SHIM_SIGNAL)!(shellEv, badSid, "SIGINT"),
        /INVALID_INPUT/,
      );
    }
    await assert.rejects(
      async () => await mock.handlers.get(C.SHIM_RESOLVE_HITL)!(shellEv, "shim-1", "req-1", "sudo"),
      /INVALID_INPUT/,
    );
    await assert.rejects(
      async () => await mock.handlers.get(C.SHIM_SIGNAL)!(shellEv, "shim-1", "SIGUSR1"),
      /INVALID_INPUT/,
    );

    // 3. Valid calls from shell, workbench, and active server forward cleanly to EdgeSupervisor
    calls.length = 0;
    const reg = await mock.handlers.get(C.HARNESS_GET_REGISTRY)!(shellEv) as { agents: unknown[] };
    assert.equal(reg.agents.length, 1);

    const folders = await mock.handlers.get(C.TRUST_LIST_FOLDERS)!(wbEv) as unknown[];
    assert.equal(folders.length, 1);
    await mock.handlers.get(C.TRUST_GRANT_FOLDER)!(shellEv, { path: "/workspace/demo", trustLevel: "full_agent" });
    assert.equal(await mock.handlers.get(C.TRUST_REVOKE_FOLDER)!(shellEv, "/workspace/demo"), true);
    const chk = await mock.handlers.get(C.TRUST_CHECK_FOLDER)!(activeSrvEv, "/workspace/demo", "standard") as { allowed: boolean };
    assert.equal(chk.allowed, true);

    await mock.handlers.get(C.WORKTREE_CREATE)!(wbEv, { repoRoot: "/workspace/repo", threadId: "feat_123" });
    const wts = await mock.handlers.get(C.WORKTREE_LIST)!(wbEv, "/workspace/repo") as unknown[];
    assert.equal(wts.length, 1);
    const diff = await mock.handlers.get(C.WORKTREE_DIFF)!(activeSrvEv, "/workspace/repo", "feat_123") as { filesChanged: number };
    assert.equal(diff.filesChanged, 2);
    const cln = await mock.handlers.get(C.WORKTREE_CLEANUP)!(wbEv, { repoRoot: "/workspace/repo", threadId: "feat_123", force: true }) as { ok: boolean };
    assert.equal(cln.ok, true);

    const pty = await mock.handlers.get(C.PTY_SPAWN)!(wbEv, { command: "bash", cols: 120, rows: 40 }) as { sessionId: string };
    assert.equal(pty.sessionId, "pty-1");
    assert.equal((await mock.handlers.get(C.PTY_LIST)!(wbEv) as unknown[]).length, 1);
    assert.equal(await mock.handlers.get(C.PTY_WRITE)!(wbEv, "pty-1", "echo hi\r"), true);
    assert.equal(await mock.handlers.get(C.PTY_RESIZE)!(wbEv, "pty-1", 100, 30), true);
    assert.equal(await mock.handlers.get(C.PTY_CLOSE)!(wbEv, "pty-1"), true);

    assert.equal((await mock.handlers.get(C.SHIM_LIST)!(activeSrvEv) as unknown[]).length, 1);
    assert.equal(await mock.handlers.get(C.SHIM_RESOLVE_HITL)!(wbEv, "shim-1", "req-9", "allow_once"), true);
    assert.equal(await mock.handlers.get(C.SHIM_SIGNAL)!(shellEv, "shim-1", "SIGTERM"), true);

    assert.deepEqual(
      calls.map((c) => c.method),
      [
        "getHarnessRegistry",
        "listTrustedFolders",
        "grantFolderTrust",
        "revokeFolderTrust",
        "checkFolderTrust",
        "createWorktree",
        "listWorktrees",
        "diffWorktree",
        "cleanupWorktree",
        "spawnPty",
        "listPtySessions",
        "writePtyInput",
        "resizePty",
        "closePty",
        "listShimSessions",
        "resolveShimHitl",
        "signalShimSession",
      ],
    );

    // 4. Structured EDGE_UNAVAILABLE error when edge sidecar is stopped
    edge.isRunning = false;
    await assert.rejects(
      async () => await mock.handlers.get(C.HARNESS_GET_REGISTRY)!(shellEv),
      (err: any) => err?.code === "EDGE_UNAVAILABLE" && /EDGE_UNAVAILABLE/.test(String(err?.message)),
    );
    await assert.rejects(
      async () => await mock.handlers.get(C.PTY_LIST)!(wbEv),
      (err: any) => err?.code === "EDGE_UNAVAILABLE",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Round 2: workbench local-run IPC, streaming event routing, harness plugin CRUD, and native folder picker", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-r2-harness-"));
  const webDir = path.join(tmpDir, "web");
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><html><body>OK</body></html>");

  const runCalls: Array<{ method: string; args: unknown[] }> = [];
  const wbSent: Array<{ ch: string; payload: unknown }> = [];
  const cbs: { localRun?: (ev: any) => void; edgeEvent?: (ev: any) => void } = {};
  const handlers = new Map<string, (ev: IpcMainInvokeEventLike, ...args: unknown[]) => unknown>();
  let readyResolve!: () => void;

  class RichView {
    readonly webContents: any;
    private url = `${SHELL_APP_ORIGIN}/`;
    constructor() {
      this.webContents = {
        id: Math.floor(Math.random() * 10000) + 100,
        loadURL: async (u: string) => { this.url = u; },
        getURL: () => this.url,
        send: (ch: string, payload: unknown) => {
          if (this.url.startsWith(WORKBENCH_APP_ORIGIN)) wbSent.push({ ch, payload });
        },
        setWindowOpenHandler: () => {},
        on: () => this.webContents,
        isDestroyed: () => false,
        close: () => {},
      };
    }
    setBounds() {}
  }

  class RichBaseWindow {
    readonly contentView = { addChildView() {}, removeChildView() {} };
    getContentBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
    show() {} hide() {} focus() {} restore() {} isMinimized() { return false; } isDestroyed() { return false; }
    setTitle() {} setBackgroundColor() {} on() { return this; }
  }

  const runtime: ElectronRuntimeLike = {
    app: {
      isPackaged: true, requestSingleInstanceLock: () => true, setAsDefaultProtocolClient: () => true,
      whenReady: () => new Promise<void>((r) => { readyResolve = r; }),
      getPath: () => tmpDir, getVersion: () => "0.3.0", getLocale: () => "zh-CN",
      setName: () => {}, quit: () => {}, on: () => {},
    },
    BrowserWindow: class {} as never,
    BaseWindow: RichBaseWindow as never,
    WebContentsView: RichView as never,
    protocol: { handle: () => {} },
    session: { defaultSession: {}, fromPartition: () => ({ protocol: { handle: () => {} } }) },
    Menu: { buildFromTemplate: (items) => ({ items }) },
    Tray: class { setToolTip() {} setContextMenu() {} on() { return this; } destroy() {} } as never,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    nativeTheme: { shouldUseDarkColors: true },
    shell: { openExternal: async () => {} },
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [tmpDir] }),
      showMessageBox: async () => ({ response: 1 }),
    },
    ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn); } },
  };

  const mockEdge = {
    isRunning: true,
    start: async () => ({
      status: "ok", protocol_version: 1, app_version: "0.3.0", sidecar_version: "0.3.0",
      tls_provider: "ring", credential_backend: "file",
    }),
    onEvent: (fn: (ev: any) => void) => { cbs.edgeEvent = fn; return () => {}; },
    onAudioLevel: () => () => {},
    onLocalRunEvent: (fn: (ev: any) => void) => { cbs.localRun = fn; return () => {}; },
    addServer: async () => ({}),
    setLocalCapabilities: async () => ({ ok: true, localCapabilities: {} }),
    updateDiagnosticsPreferences: async () => ({}),
    shutdown: async () => {},
    upsertHarnessAgent: async (inp: unknown) => {
      runCalls.push({ method: "upsertHarnessAgent", args: [inp] });
      return { ...(inp as Record<string, unknown>), builtin: false, available: false, protocol: "acp" };
    },
    removeHarnessAgent: async (id: string) => {
      runCalls.push({ method: "removeHarnessAgent", args: [id] });
      return { deleted: true };
    },
    checkFolderTrust: async (p: string) => ({ path: p, trusted: p === tmpDir, allowed: p === tmpDir }),
    startLocalRun: async (inp: unknown) => {
      runCalls.push({ method: "startLocalRun", args: [inp] });
      return { ok: true, runId: (inp as { runId: string }).runId };
    },
    steerLocalRun: async (id: string, p: string, mode: string, sid?: string) => {
      runCalls.push({ method: "steerLocalRun", args: [id, p, mode, sid] });
      return { ok: true };
    },
    cancelLocalRun: async (id: string, reason?: string, sid?: string) => {
      runCalls.push({ method: "cancelLocalRun", args: [id, reason, sid] });
      return { ok: true };
    },
    respondLocalPermission: async (inp: unknown, sid?: string) => {
      runCalls.push({ method: "respondLocalPermission", args: [inp, sid] });
      return { ok: true };
    },
  };

  const mockLocal = {
    getStatus: () => ({ state: "ready" as const, url: "http://127.0.0.1:45123", dataDir: tmpDir, bundledAvailable: true }),
    start: async () => mockLocal.getStatus(),
    stop: async () => {},
    exchangeSessionToken: async () => ({ token: "jwt-local" }),
  };

  try {
    const app = new FDBaseDesktopApp(runtime, {
      userDataDir: tmpDir,
      embeddedWebDir: webDir,
      edgeSupervisor: mockEdge as never,
      localInstanceSupervisor: mockLocal,
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    readyResolve();
    await new Promise((r) => setTimeout(r, 40));

    const wbFrame = { url: `${WORKBENCH_APP_ORIGIN}/` };
    const wbEv: IpcMainInvokeEventLike = { senderFrame: wbFrame, sender: { id: 1, mainFrame: wbFrame } };
    const C = REMOTE_IPC_CHANNELS;

    // 1. Native folder picker works from embedded workbench
    const picked = await handlers.get(C.TRUST_PICK_DIRECTORY)!(wbEv);
    assert.equal(picked, tmpDir);

    // 2. Harness custom agent upsert & remove work and reject bad input
    const saved = await handlers.get(C.HARNESS_UPSERT_AGENT)!(wbEv, {
      id: "my-cli", name: "My CLI", command: "my-cli", args: ["--acp"],
    }) as { id: string; builtin: boolean };
    assert.equal(saved.id, "my-cli");
    assert.equal(saved.builtin, false);
    assert.equal(await handlers.get(C.HARNESS_REMOVE_AGENT)!(wbEv, "my-cli"), true);
    await assert.rejects(
      async () => await handlers.get(C.HARNESS_UPSERT_AGENT)!(wbEv, { id: "../evil", command: "sh" }),
      /INVALID_INPUT/,
    );

    // 3. Embedded workbench can start/steer/respond/cancel local runs on trusted folder
    const started = await handlers.get(C.START_LOCAL_RUN)!(wbEv, {
      runId: "run-wb-1", engine: "claude", prompt: "hello", cwd: tmpDir, allowPersonalCliOptIn: true,
    }) as { ok: boolean };
    assert.equal(started.ok, true);
    assert.equal(await handlers.get(C.STEER_LOCAL_RUN)!(wbEv, "run-wb-1", "continue"), true);
    assert.equal(await handlers.get(C.RESPOND_LOCAL_PERMISSION)!(wbEv, {
      runId: "run-wb-1", requestId: "perm-1", decision: "allow_once",
    }), true);
    assert.equal(await handlers.get(C.CANCEL_LOCAL_RUN)!(wbEv, "run-wb-1", "user"), true);

    // Reject untrusted directory even from workbench
    await assert.rejects(
      async () => await handlers.get(C.START_LOCAL_RUN)!(wbEv, {
        runId: "run-wb-2", engine: "claude", prompt: "hello", cwd: "/untrusted/path",
      }),
      /INVALID_INPUT/,
    );

    // 4. Streaming local_run_event & local_run_fallback route directly into embedded workbenchView
    wbSent.length = 0;
    cbs.localRun?.({ serverId: "local", runId: "run-wb-1", kind: "TextDelta", delta: "hi" });
    cbs.edgeEvent?.({ kind: "local_run_fallback", timestamp: "", payload: { serverId: "local", runId: "run-wb-1", toEngine: "codex" } });
    assert.equal(wbSent.filter((m) => m.ch === C.EVENT_LOCAL_RUN_EVENT).length, 2);

    await app.shutdown();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
