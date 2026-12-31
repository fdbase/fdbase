import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { IpcMainInvokeEventLike, IpcRendererLike } from "../ipc-types.js";
import { FDBaseDesktopApp, SHELL_CSP_HEADER, type ElectronRuntimeLike } from "../main.js";
import { QUICK_CAPTURE_IPC_CHANNELS } from "../preload-quick-capture.js";
import { REMOTE_IPC_CHANNELS } from "../preload-remote.js";
import { createShellPreloadBridge, SHELL_IPC_CHANNELS } from "../preload-shell.js";
import { SHELL_APP_ORIGIN } from "../security.js";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

interface MockViewRec {
  wc: any;
  listeners: Map<string, Array<(...a: any[]) => void>>;
  sent: Array<{ channel: string; payload: unknown }>;
  findCalls: Array<{ query: string; opts?: unknown }>;
  stopFindCalls: string[];
  focusCount: number;
}

function createPhaseBMockRuntime(userDataDir: string, opts?: { confirmResponse?: number }) {
  const handlers = new Map<string, (ev: IpcMainInvokeEventLike, ...args: unknown[]) => unknown>();
  const createdViews: MockViewRec[] = [];
  let appMenuItems: any[] = [];
  let confirmResponse = opts?.confirmResponse ?? 1;
  let confirmCount = 0;
  let readyResolve!: () => void;
  let nextWcId = 500;

  function makeViewRec(initialUrl: string): MockViewRec {
    const id = ++nextWcId;
    const listeners = new Map<string, Array<(...a: any[]) => void>>();
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const findCalls: Array<{ query: string; opts?: unknown }> = [];
    const stopFindCalls: string[] = [];
    const rec: MockViewRec = { wc: null, listeners, sent, findCalls, stopFindCalls, focusCount: 0 };
    let curUrl = initialUrl;
    rec.wc = {
      id,
      loadURL: async (u: string) => { curUrl = u; },
      getURL: () => curUrl,
      send: (channel: string, payload: unknown) => { sent.push({ channel, payload }); },
      focus: () => { rec.focusCount += 1; },
      findInPage: (query: string, findOpts?: unknown) => { findCalls.push({ query, opts: findOpts }); return 1; },
      stopFindInPage: (action: string) => { stopFindCalls.push(action); },
      setWindowOpenHandler: () => {},
      on: (ev: string, fn: (...a: any[]) => void) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev)!.push(fn);
        return rec.wc;
      },
      isDestroyed: () => false,
      close: () => {},
    };
    return rec;
  }

  class MockWebContentsView {
    readonly webContents: any;
    constructor() {
      const rec = makeViewRec(`${SHELL_APP_ORIGIN}/`);
      createdViews.push(rec);
      this.webContents = rec.wc;
    }
    setBounds() {}
  }

  class MockBrowserWindow {
    readonly webContents = makeViewRec(`${SHELL_APP_ORIGIN}/quick-capture.html`).wc;
    loadURL(u: string) { return this.webContents.loadURL(u); }
    show() {} hide() {} focus() {} destroy() {} isVisible() { return false; } isDestroyed() { return false; }
    on() { return this; }
  }

  class MockBaseWindow {
    readonly contentView = { addChildView() {}, removeChildView() {} };
    getContentBounds() { return { x: 0, y: 0, width: 1360, height: 860 }; }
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
    BrowserWindow: MockBrowserWindow as never,
    BaseWindow: MockBaseWindow as never,
    WebContentsView: MockWebContentsView as never,
    protocol: { handle: () => {} },
    session: {
      fromPartition: () => ({
        protocol: { handle: () => {} },
        setCertificateVerifyProc: () => {},
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
      }),
    },
    Menu: {
      buildFromTemplate: (items) => ({ items }),
      setApplicationMenu: (menu: any) => { appMenuItems = menu?.items ?? []; },
    },
    Tray: class { setToolTip() {} setContextMenu() {} on() { return this; } destroy() {} } as never,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    nativeTheme: { shouldUseDarkColors: false },
    shell: { openExternal: async () => {}, openPath: async () => "", showItemInFolder: () => {} },
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showMessageBox: async () => { confirmCount += 1; return { response: confirmResponse }; },
    } as never,
    ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn); } },
  };

  return {
    runtime,
    handlers,
    createdViews,
    getAppMenuItems: () => appMenuItems,
    setConfirmResponse: (r: number) => { confirmResponse = r; },
    getConfirmCount: () => confirmCount,
    resolveReady: () => readyResolve(),
  };
}

test("Phase B: Real Find-in-Page IPC, found-in-page forwarding, Cmd+F menu trigger, and clear on navigation", async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-phaseb-find-"));
  try {
    const mock = createPhaseBMockRuntime(userDataDir);
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir,
      disableEdgeSidecar: true,
      seedDefaultLocalServer: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const shellEv: IpcMainInvokeEventLike = { senderFrame: { url: `${SHELL_APP_ORIGIN}/chrome.html` } };
    const serverView = mock.createdViews.find((v) => String(v.wc.getURL()).startsWith("http://127.0.0.1:8080"));
    assert.ok(serverView, "expected server view");
    // Decision D3 = Option A: showTopChrome defaults to false in workspace desktop view
    assert.equal(
      mock.createdViews.find((v) => String(v.wc.getURL()) === `${SHELL_APP_ORIGIN}/chrome.html`),
      undefined,
      "chrome view must stay hidden by default under D3=A",
    );
    await mock.handlers.get(SHELL_IPC_CHANNELS.SET_APP_PREFERENCES)!(shellEv, { showTopChrome: true });
    const chromeView = mock.createdViews.find((v) => String(v.wc.getURL()) === `${SHELL_APP_ORIGIN}/chrome.html`);
    assert.ok(chromeView, "expected chrome view after enabling showTopChrome");
    const findHandler = mock.handlers.get(SHELL_IPC_CHANNELS.FIND_IN_PAGE)!;
    const stopHandler = mock.handlers.get(SHELL_IPC_CHANNELS.STOP_FIND_IN_PAGE)!;

    // Valid query invokes wc.findInPage with sanitized options
    const ok = await findHandler(shellEv, "quarterly report", { forward: true, findNext: false, matchCase: true });
    assert.equal(ok, true);
    assert.equal(serverView.findCalls.length, 1);
    assert.deepEqual(serverView.findCalls[0], {
      query: "quarterly report",
      opts: { forward: true, findNext: false, matchCase: true },
    });

    // Empty, whitespace-only, >512 chars, and control-char queries rejected
    for (const badQuery of ["", "   ", "a".repeat(513), "hello\nworld", "bad\u0000byte"]) {
      assert.equal(await findHandler(shellEv, badQuery), false, `should reject query ${JSON.stringify(badQuery)}`);
    }
    assert.equal(serverView.findCalls.length, 1);

    // found-in-page event forwards { matches, activeMatchOrdinal, finalUpdate } to chromeView
    const foundListeners = serverView.listeners.get("found-in-page") ?? [];
    assert.ok(foundListeners.length >= 1, "found-in-page listener must be attached");
    foundListeners[0]!({}, { matches: 7, activeMatchOrdinal: 2, finalUpdate: true });
    const resultMsg = chromeView.sent.find((m) => m.channel === SHELL_IPC_CHANNELS.EVENT_FIND_RESULT);
    assert.deepEqual(resultMsg?.payload, { matches: 7, activeMatchOrdinal: 2, finalUpdate: true });

    // STOP_FIND_IN_PAGE invokes stopFindInPage("clearSelection")
    assert.equal(await stopHandler(shellEv), true);
    assert.deepEqual(serverView.stopFindCalls, ["clearSelection"]);

    // CmdOrCtrl+F menu item triggers EVENT_OPEN_FIND and focuses chromeView
    const fileMenu = mock.getAppMenuItems().find((m) => Array.isArray(m.submenu) && m.submenu.some((s: any) => s.id === "find-in-workspace"));
    const findMenuItem = fileMenu?.submenu?.find((s: any) => s.id === "find-in-workspace");
    assert.ok(findMenuItem?.click, "CmdOrCtrl+F menu item must exist");
    const prevFocus = chromeView.focusCount;
    findMenuItem.click();
    assert.ok(chromeView.sent.some((m) => m.channel === SHELL_IPC_CHANNELS.EVENT_OPEN_FIND));
    assert.equal(chromeView.focusCount, prevFocus + 1);

    // switchServer() and OPEN_SERVER_LAUNCHER clear active find highlights
    const prevStops = serverView.stopFindCalls.length;
    await app.addServer({ id: "srv-2", name: "Second", url: "https://second.example.com" });
    await app.switchServer("srv-2");
    assert.equal(serverView.stopFindCalls.length, prevStops + 1);
    assert.equal(serverView.stopFindCalls.at(-1), "clearSelection");

    const srv2View = mock.createdViews.find((v) => String(v.wc.getURL()) === "https://second.example.com");
    assert.ok(srv2View, "expected second server view");
    const openLauncher = mock.handlers.get(REMOTE_IPC_CHANNELS.OPEN_SERVER_LAUNCHER)!;
    await openLauncher({ senderFrame: { url: "https://second.example.com/" } });
    assert.deepEqual(srv2View.stopFindCalls, ["clearSelection"]);
    await app.shutdown();
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("Phase B: START_NATIVE_RECORDING validates captureMode and targetProcessBundleId in main process", async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-phaseb-rec-"));
  const recordedInputs: unknown[] = [];
  try {
    const fakeEdge = {
      isRunning: true,
      start: async () => ({ status: "ok", protocol_version: 1, app_version: "0.3.0", sidecar_version: "0.3.0", tls_provider: "ring", credential_backend: "file" }),
      addServer: async () => ({}),
      setLocalCapabilities: async () => ({ ok: true, localCapabilities: { localFiles: false, localCliAgents: false, localModelBridge: false } }),
      setAllowedRoots: async () => ({ ok: true, allowedRoots: [] }),
      startNativeRecording: async (_sid: string, input: unknown) => {
        recordedInputs.push(input);
        return { active: true, sessionId: "rec-ok", startedAtMs: Date.now() };
      },
      onEvent: () => () => {},
      onAudioLevel: () => () => {},
      onLocalRunEvent: () => () => {},
      shutdown: async () => {},
    } as never;

    const mock = createPhaseBMockRuntime(userDataDir, { confirmResponse: 0 });
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir,
      edgeSupervisor: fakeEdge,
      seedDefaultLocalServer: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const startRec = mock.handlers.get(REMOTE_IPC_CHANNELS.START_NATIVE_RECORDING)!;
    const remoteEv: IpcMainInvokeEventLike = { senderFrame: { url: "http://127.0.0.1:8080/meetings" } };

    await assert.rejects(() => Promise.resolve(startRec(remoteEv, { captureMode: "screen" })), /INVALID_INPUT/);
    await assert.rejects(() => Promise.resolve(startRec(remoteEv, { targetProcessBundleId: "com.evil\nbundle" })), /INVALID_INPUT/);
    await assert.rejects(() => Promise.resolve(startRec(remoteEv, { targetProcessBundleId: "../etc" })), /INVALID_INPUT/);
    await assert.rejects(() => Promise.resolve(startRec(remoteEv, { targetProcessBundleId: "a".repeat(130) })), /INVALID_INPUT/);
    assert.equal(recordedInputs.length, 0);
    assert.equal(mock.getConfirmCount(), 0, "invalid inputs must fail before confirmation dialog");

    const ok = (await startRec(remoteEv, {
      captureMode: "system_and_mic",
      targetProcessBundleId: " com.tencent.meeting ",
      title: "Design Review",
    })) as { active: boolean };
    assert.equal(ok.active, true);
    assert.equal(recordedInputs.length, 1);
    assert.equal((recordedInputs[0] as any).captureMode, "system_and_mic");
    assert.equal((recordedInputs[0] as any).targetProcessBundleId, "com.tencent.meeting");
    await app.shutdown();
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("Phase B: Strict SHELL_CSP_HEADER, Quick Capture edge imageDataUrl forwarding, and preload bridge hygiene", async () => {
  // 1. Strict CSP header
  assert.ok(SHELL_CSP_HEADER.includes("style-src 'self';"));
  assert.ok(SHELL_CSP_HEADER.includes("style-src-elem 'self'"));
  assert.ok(SHELL_CSP_HEADER.includes("style-src-attr 'unsafe-inline'"));
  assert.equal(SHELL_CSP_HEADER.includes("style-src 'self' 'unsafe-inline'"), false);

  // 2. Shell preload bridge: findInPage APIs + browserAutomation stripped from setServerLocalCapabilities
  const invoked: Array<{ ch: string; args: unknown[] }> = [];
  const listeners = new Map<string, (...a: any[]) => void>();
  const mockIpc: IpcRendererLike = {
    invoke: async (ch, ...args) => { invoked.push({ ch, args }); return true; },
    on: (ch, fn) => { listeners.set(ch, fn); },
    removeListener: (ch) => { listeners.delete(ch); },
  };
  const bridge = createShellPreloadBridge(mockIpc);
  await bridge.setServerLocalCapabilities("local", { localFiles: true, browserAutomation: true } as any);
  assert.deepEqual(invoked[0], {
    ch: SHELL_IPC_CHANNELS.SET_SERVER_LOCAL_CAPABILITIES,
    args: ["local", { localFiles: true }],
  });
  assert.equal(await bridge.findInPage("   "), false);
  assert.equal(await bridge.findInPage("hello", { matchCase: true }), true);
  assert.deepEqual(invoked.at(-1), { ch: SHELL_IPC_CHANNELS.FIND_IN_PAGE, args: ["hello", { matchCase: true }] });
  assert.equal(await bridge.stopFindInPage(), true);
  let opened = false;
  const unsubOpen = bridge.onOpenFind(() => { opened = true; });
  listeners.get(SHELL_IPC_CHANNELS.EVENT_OPEN_FIND)?.();
  assert.equal(opened, true);
  unsubOpen();
  let lastRes: unknown = null;
  const unsubRes = bridge.onFindResult((r) => { lastRes = r; });
  listeners.get(SHELL_IPC_CHANNELS.EVENT_FIND_RESULT)?.({}, { matches: 3, activeMatchOrdinal: 1, finalUpdate: true });
  assert.deepEqual(lastRes, { matches: 3, activeMatchOrdinal: 1, finalUpdate: true });
  unsubRes();

  // 3. Quick Capture with running edge forwards imageDataUrl directly to edge.submitQuickCapture
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-phaseb-qc-"));
  const edgeSubmits: unknown[] = [];
  let fetchCalled = 0;
  try {
    const fakeEdge = {
      isRunning: true,
      start: async () => ({ status: "ok", protocol_version: 1, app_version: "0.3.0", sidecar_version: "0.3.0", tls_provider: "ring", credential_backend: "file" }),
      addServer: async () => ({}),
      setLocalCapabilities: async () => ({ ok: true, localCapabilities: { localFiles: false, localCliAgents: false, localModelBridge: false } }),
      setAllowedRoots: async () => ({ ok: true, allowedRoots: [] }),
      submitQuickCapture: async (input: unknown) => { edgeSubmits.push(input); return { ok: true, code: "SAVED" }; },
      onEvent: () => () => {},
      onAudioLevel: () => () => {},
      onLocalRunEvent: () => () => {},
      shutdown: async () => {},
    } as never;
    const mock = createPhaseBMockRuntime(userDataDir);
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir,
      edgeSupervisor: fakeEdge,
      seedDefaultLocalServer: true,
      fetchFn: async () => { fetchCalled += 1; return new Response("{}", { status: 200 }); },
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const submit = mock.handlers.get(QUICK_CAPTURE_IPC_CHANNELS.SUBMIT)!;
    const ev: IpcMainInvokeEventLike = { senderFrame: { url: `${SHELL_APP_ORIGIN}/quick-capture.html` } };
    const imgUrl = "data:image/png;base64,iVBORw0KGgo=";
    fetchCalled = 0; // Reset after startup verifyActiveServerHealth probe
    const res = await submit(ev, { mode: "note", spaceSlug: "eng", text: "Screenshot", imageDataUrl: imgUrl });
    assert.deepEqual(res, { ok: true, code: "SAVED" });
    assert.equal(fetchCalled, 0, "Node-side upload must not run when edge sidecar is active");
    assert.equal(edgeSubmits.length, 1);
    assert.equal((edgeSubmits[0] as any).imageDataUrl, imgUrl);
    await app.shutdown();
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("Wave 4 (#349): D3=A top-chrome default, titleBarInset, setTopChromeVisible, downward os-command & tray Home", async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-w4-349-"));
  try {
    const mock = createPhaseBMockRuntime(userDataDir);
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir,
      disableEdgeSidecar: true,
      seedDefaultLocalServer: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const remoteEv: IpcMainInvokeEventLike = { senderFrame: { url: "http://127.0.0.1:8080/" } };
    const info = (await mock.handlers.get(REMOTE_IPC_CHANNELS.GET_APP_INFO)!(remoteEv)) as {
      hasTopChrome?: boolean;
      titleBarInset?: { left: number; right: number; height: number };
    };
    assert.equal(info.hasTopChrome, false, "D3=A must default showTopChrome to false");
    if (process.platform === "darwin") {
      assert.deepEqual(info.titleBarInset, { left: 78, right: 0, height: 36 });
    }

    // setTopChromeVisible toggles top chrome and pushes updated titleBarInset
    const setChrome = mock.handlers.get(REMOTE_IPC_CHANNELS.SET_TOP_CHROME_VISIBLE)!;
    const shown = (await setChrome(remoteEv, true)) as {
      hasTopChrome: boolean;
      titleBarInset: { left: number; right: number; height: number };
    };
    assert.equal(shown.hasTopChrome, true);
    assert.deepEqual(shown.titleBarInset, { left: 0, right: 0, height: 0 });
    const hidden = (await setChrome(remoteEv, false)) as { hasTopChrome: boolean };
    assert.equal(hidden.hasTopChrome, false);

    // Pure downward os-command: MUST NOT register an ipcMain.handle receiver
    assert.equal(mock.handlers.has(REMOTE_IPC_CHANNELS.EVENT_OS_COMMAND), false);

    // App menu CmdOrCtrl+Shift+H (go-home) & CmdOrCtrl+Shift+Z (toggle-zen-mode) dispatch downward os-command
    const serverView = mock.createdViews.find((v) => String(v.wc.getURL()).startsWith("http://127.0.0.1:8080"))!;
    serverView.sent.length = 0;
    const histMenu = mock.getAppMenuItems().find((m) => Array.isArray(m.submenu) && m.submenu.some((s: any) => s.id === "os-go-home"));
    const goHomeItem = histMenu?.submenu?.find((s: any) => s.id === "os-go-home");
    const zenItem = histMenu?.submenu?.find((s: any) => s.id === "os-toggle-zen");
    assert.equal(goHomeItem?.accelerator, "CmdOrCtrl+Shift+H");
    assert.equal(zenItem?.accelerator, "CmdOrCtrl+Shift+Z");
    goHomeItem.click();
    zenItem.click();
    await new Promise((r) => setTimeout(r, 15));
    const cmds = serverView.sent
      .filter((m) => m.channel === REMOTE_IPC_CHANNELS.EVENT_OS_COMMAND)
      .map((m) => (m.payload as { command: string }).command);
    assert.deepEqual(cmds, ["go-home", "toggle-zen-mode"]);
    await app.shutdown();
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("Wave 4 (#350): Thin Electron bridge getEdgeDesktopSnapshot & ingestDroppedFiles (webUtils + path validation)", async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-w4-350-"));
  const dropCalls: unknown[] = [];
  try {
    const fakeEdge = {
      isRunning: true,
      start: async () => ({ status: "ok", protocol_version: 1, app_version: "0.3.0", sidecar_version: "0.3.0", tls_provider: "ring", credential_backend: "file" }),
      addServer: async () => ({}),
      setLocalCapabilities: async () => ({ ok: true, localCapabilities: { localFiles: false, localCliAgents: false, localModelBridge: false } }),
      setAllowedRoots: async () => ({ ok: true, allowedRoots: [] }),
      getDesktopSnapshot: async (sid?: string) => ({
        ok: true,
        generatedAt: new Date().toISOString(),
        appVersion: "0.3.0",
        sidecarVersion: "0.3.0",
        latencyMs: 2,
        compute: { enabled: true, bound: true, state: "running", wsState: "connected", activeSlots: 0, maxSlots: 4 },
        localModels: { engines: 1, healthyEngines: 1, modelsCount: 2 },
        watchFolders: { total: 1, enabled: 1, syncedCount: 5, conflictCount: 0 },
        audioCapture: { spooledCount: 0, spooledBytes: 0 },
        assetCache: { entryCount: 3, totalBytes: 4096, maxBytes: 134217728 },
        dropIngest: { activeJobs: 0, queuedFiles: 0, completedFiles: 1, failedFiles: 0 },
        serverId: sid,
      }),
      dropIngestFiles: async (req: unknown) => {
        dropCalls.push(req);
        return {
          ok: true,
          jobId: "job-1",
          spaceSlug: "personal",
          uploadedCount: 1,
          failedCount: 0,
          skippedCount: 0,
          totalBytes: 1024,
          results: [{ localPath: "/tmp/demo.pdf", remotePath: "inbox/demo.pdf", sizeBytes: 1024, status: "completed" }],
        };
      },
      onEvent: () => () => {},
      onAudioLevel: () => () => {},
      onLocalRunEvent: () => () => {},
      shutdown: async () => {},
    } as never;

    const mock = createPhaseBMockRuntime(userDataDir);
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir,
      edgeSupervisor: fakeEdge,
      seedDefaultLocalServer: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const remoteEv: IpcMainInvokeEventLike = { senderFrame: { url: "http://127.0.0.1:8080/" } };
    const snap = (await mock.handlers.get(REMOTE_IPC_CHANNELS.GET_EDGE_DESKTOP_SNAPSHOT)!(remoteEv)) as {
      ok: boolean;
      assetCache: { entryCount: number };
    };
    assert.equal(snap.ok, true);
    assert.equal(snap.assetCache.entryCount, 3);

    // Reject relative or traversal localPath in INGEST_DROPPED_FILES
    const ingest = mock.handlers.get(REMOTE_IPC_CHANNELS.INGEST_DROPPED_FILES)!;
    await assert.rejects(
      async () => ingest(remoteEv, { spaceSlug: "personal", files: [{ localPath: "relative.pdf" }] }),
      /INVALID_INPUT/,
    );
    await assert.rejects(
      async () => ingest(remoteEv, { spaceSlug: "personal", files: [{ localPath: "/tmp/../etc/passwd" }] }),
      /INVALID_INPUT/,
    );

    const res = (await ingest(remoteEv, {
      spaceSlug: "personal",
      remotePrefix: "inbox",
      files: [{ localPath: "/tmp/demo.pdf", relativeName: "demo.pdf" }],
    })) as { ok: boolean; uploadedCount: number };
    assert.equal(res.ok, true);
    assert.equal(res.uploadedCount, 1);
    assert.equal(dropCalls.length, 1);
    await app.shutdown();
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test("Wave 4 (#350): Main-process TS LOC headroom <= 2,860 / 3,000 and max line <= 120 chars", () => {
  const srcDir = path.join(desktopRoot, "src");
  const tsFiles = fs
    .readdirSync(srcDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".ts") && !d.name.endsWith(".d.ts"))
    .map((d) => path.join(srcDir, d.name));

  let totalLines = 0;
  for (const file of tsFiles) {
    const lines = fs.readFileSync(file, "utf8").replace(/\r?\n$/, "").split(/\r?\n/);
    totalLines += lines.length;
    const maxLen = lines.reduce((m, l) => Math.max(m, l.length), 0);
    assert.ok(maxLen <= 120, `${path.basename(file)} exceeded 120 chars (max=${maxLen})`);
  }
  assert.ok(totalLines <= 2860, `desktop/src/*.ts LOC must be <= 2,860 / 3,000, got ${totalLines}`);
});
