import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { probeFdbaseOrigin } from "../edge-supervisor.js";
import type { IpcMainInvokeEventLike } from "../ipc-types.js";
import { bootstrapElectronMain, FDBaseDesktopApp, type ElectronRuntimeLike } from "../main.js";
import { QUICK_CAPTURE_IPC_CHANNELS } from "../preload-quick-capture.js";
import { REMOTE_IPC_CHANNELS } from "../preload-remote.js";
import { SHELL_IPC_CHANNELS } from "../preload-shell.js";
import {
  DEFAULT_R2_RELEASE_FEED_URL,
  isTrustedReleaseFeedUrl,
  SHELL_APP_ORIGIN,
} from "../security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..", "..", "src");
const LAUNCHER_DIR = path.join(SRC_DIR, "launcher");
const HTTPS_SCHEME = "https" + "://";
const HTTP_SCHEME = "http" + "://";

function makeMockRuntime(
  userDataDir: string,
  opts?: { fetchResp?: (u: string, init?: RequestInit) => Promise<Response> },
) {
  const handlers = new Map<string, (ev: IpcMainInvokeEventLike, ...args: unknown[]) => unknown>();
  const winListeners = new Map<string, Array<(...a: any[]) => void>>();
  let winBounds = { x: 100, y: 120, width: 1200, height: 760 };
  let readyResolve!: () => void;
  let nextWcId = 900;

  interface TrackedView {
    id: number;
    url: string;
    loadUrls: string[];
    reloadCount: number;
    closed: boolean;
    listeners: Map<string, Array<(...a: any[]) => void>>;
    wc: any;
  }
  const views: TrackedView[] = [];
  let qcHiddenCount = 0;

  const makeSession = () => ({
    protocol: { handle: () => {} },
    fetch: opts?.fetchResp,
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    setDisplayMediaRequestHandler: () => {},
    setCertificateVerifyProc: () => {},
    clearStorageData: async () => {},
  });

  class MockView {
    readonly webContents: any;
    constructor() {
      const id = ++nextWcId;
      const listeners = new Map<string, Array<(...a: any[]) => void>>();
      const rec: TrackedView = {
        id,
        url: "",
        loadUrls: [],
        reloadCount: 0,
        closed: false,
        listeners,
        wc: null,
      };
      this.webContents = {
        id,
        loadURL: async (u: string) => {
          rec.url = u;
          rec.loadUrls.push(u);
        },
        reload: () => {
          rec.reloadCount += 1;
        },
        getURL: () => rec.url,
        send: () => {},
        setWindowOpenHandler: () => {},
        on: (ev: string, fn: (...a: any[]) => void) => {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev)!.push(fn);
          return this.webContents;
        },
        isDestroyed: () => rec.closed,
        close: () => {
          rec.closed = true;
        },
      };
      rec.wc = this.webContents;
      views.push(rec);
    }
    setBounds() {}
  }

  class MockBrowserWindow {
    private destroyed = false;
    private visible = false;
    readonly webContents = {
      send: () => {},
      on: () => this.webContents,
      once: () => this.webContents,
      setWindowOpenHandler: () => {},
      loadURL: async () => {},
      isDestroyed: () => this.destroyed,
    };
    show() { this.visible = true; }
    hide() { this.visible = false; qcHiddenCount += 1; }
    focus() {}
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    on() { return this; }
  }

  class MockBaseWindow {
    readonly contentView = { addChildView() {}, removeChildView() {} };
    getContentBounds() { return { x: 0, y: 0, width: winBounds.width, height: winBounds.height }; }
    getBounds() { return { ...winBounds }; }
    isMaximized() { return false; }
    show() {}
    hide() {}
    focus() {}
    restore() {}
    isMinimized() { return false; }
    isDestroyed() { return false; }
    setTitle() {}
    setBackgroundColor() {}
    on(ev: string, fn: (...a: any[]) => void) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev)!.push(fn);
      return this;
    }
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
    WebContentsView: MockView as never,
    protocol: { handle: () => {} },
    session: { defaultSession: makeSession(), fromPartition: () => makeSession() },
    Menu: { buildFromTemplate: (items) => ({ items }), setApplicationMenu: () => {} },
    Tray: class { setToolTip() {} setContextMenu() {} on() { return this; } destroy() {} } as never,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    nativeTheme: { shouldUseDarkColors: false },
    shell: {
      openExternal: async () => {},
      openPath: async () => "",
      showItemInFolder: () => {},
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showMessageBox: async () => ({ response: 0 }),
    } as never,
    ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn); } },
  };

  return {
    runtime,
    handlers,
    views,
    winListeners,
    setBounds: (b: { x: number; y: number; width: number; height: number }) => { winBounds = b; },
    getQcHiddenCount: () => qcHiddenCount,
    resolveReady: () => readyResolve(),
  };
}

test("wave2: isTrustedReleaseFeedUrl accepts R2 default feed and rejects untrusted/http/traversal URLs", () => {
  const feedUrl = DEFAULT_R2_RELEASE_FEED_URL;
  const parsed = new URL(feedUrl);
  assert.equal(parsed.protocol, "https:");
  assert.equal(parsed.pathname, "/desktop/stable");
  assert.equal(isTrustedReleaseFeedUrl(feedUrl), true);
  assert.equal(isTrustedReleaseFeedUrl(`${parsed.origin}/desktop/beta/latest.yml`), true);

  for (const bad of [
    feedUrl.replace(HTTPS_SCHEME, HTTP_SCHEME),
    `${HTTPS_SCHEME}${parsed.hostname}.untrusted.local/desktop/stable`,
    `${HTTPS_SCHEME}untrusted.local/desktop/stable`,
    `${parsed.origin}/desktop/%2e%2e/secret`,
    `${HTTPS_SCHEME}user:pass@${parsed.hostname}/desktop/stable`,
  ]) {
    assert.equal(isTrustedReleaseFeedUrl(bad), false, `must reject ${bad}`);
  }
});

test("wave2: updateServer disposes stale cached serverView on URL or SPKI pin change", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-w2-update-"));
  try {
    const mock = makeMockRuntime(tmpDir);
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir: tmpDir,
      disableEdgeSidecar: true,
      seedDefaultLocalServer: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const firstServerView = mock.views.find((v) => v.url === `${HTTP_SCHEME}127.0.0.1:8080`);
    assert.ok(firstServerView, "initial server view should be created");
    assert.equal(firstServerView.closed, false);

    // URL change disposes stale view and creates fresh view for new origin
    const newUrl = `${HTTP_SCHEME}127.0.0.1:18080`;
    await app.updateServer("local", { url: newUrl });
    assert.equal(firstServerView.closed, true, "old serverView must be closed on URL change");
    const secondServerView = mock.views.find((v) => v.url === newUrl && !v.closed);
    assert.ok(secondServerView, "new serverView should load updated origin");

    // SPKI pin change also disposes cached view
    await app.updateServer("local", { pinnedCertSpkiSha256: "a".repeat(64) });
    assert.equal(secondServerView.closed, true, "serverView must be disposed on SPKI pin change");
    const thirdServerView = mock.views.find((v) => v.id !== secondServerView.id && v.url === newUrl);
    assert.ok(thirdServerView && !thirdServerView.closed);
    await app.shutdown();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("wave2: RETRY_ACTIVE_SERVER forces reload on cached serverView after offline state", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-w2-retry-"));
  try {
    const mock = makeMockRuntime(tmpDir);
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir: tmpDir,
      disableEdgeSidecar: true,
      seedDefaultLocalServer: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const srvView = mock.views.find((v) => v.url === `${HTTP_SCHEME}127.0.0.1:8080`);
    assert.ok(srvView);

    // Simulate HTTP 502 did-navigate -> enters offline state
    const didNav = srvView.listeners.get("did-navigate")?.[0];
    assert.ok(didNav);
    didNav({}, `${HTTP_SCHEME}127.0.0.1:8080/`, 502, "Bad Gateway");

    const shellEv: IpcMainInvokeEventLike = { senderFrame: { url: `${SHELL_APP_ORIGIN}/` } };
    const offlineState = await mock.handlers.get(SHELL_IPC_CHANNELS.GET_OFFLINE_STATE)!(shellEv);
    assert.ok(offlineState, "offlineState should be populated after 502");

    const beforeReloads = srvView.reloadCount;
    const retried = await mock.handlers.get(SHELL_IPC_CHANNELS.RETRY_ACTIVE_SERVER)!(shellEv);
    assert.equal(retried, true);
    assert.equal(srvView.reloadCount, beforeReloads + 1, "RETRY_ACTIVE_SERVER must call reload() on cached view");
    await app.shutdown();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("wave2: Quick Capture note 401/500 fails cleanly and agent/task uploads attached image", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-w2-qc-"));
  const calls: Array<{ method: string; url: string }> = [];
  let noteStatus = 401;
  try {
    const mock = makeMockRuntime(tmpDir, {
      fetchResp: async (url, init) => {
        const method = init?.method ?? "GET";
        calls.push({ method, url });
        if (url.endsWith("/api/v1/kb/documents")) {
          return new Response("err", { status: noteStatus });
        }
        if (url.endsWith("/api/v1/kb/upload")) {
          return new Response(JSON.stringify({ id: "doc-img-123" }), {
            status: 201,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 200 });
      },
    });
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir: tmpDir,
      disableEdgeSidecar: true,
      seedDefaultLocalServer: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const shellEv: IpcMainInvokeEventLike = { senderFrame: { url: `${SHELL_APP_ORIGIN}/quick-capture.html` } };
    const submit = mock.handlers.get(QUICK_CAPTURE_IPC_CHANNELS.SUBMIT)!;

    // 1. note mode HTTP 401 -> ok: false, AUTH_REQUIRED (never OPENED)
    noteStatus = 401;
    const r401 = (await submit(shellEv, { mode: "note", text: "draft 401" })) as any;
    assert.equal(r401.ok, false);
    assert.equal(r401.code, "AUTH_REQUIRED");
    assert.equal(mock.getQcHiddenCount(), 0, "Quick Capture window must stay open on 401");

    // 2. note mode HTTP 500 -> ok: false, NOTE_SAVE_FAILED
    noteStatus = 500;
    const r500 = (await submit(shellEv, { mode: "note", text: "draft 500" })) as any;
    assert.equal(r500.ok, false);
    assert.equal(r500.code, "NOTE_SAVE_FAILED");

    // 3. agent mode with attached PNG -> uploads image and embeds [attachment: ...]
    const png1x1 =
      "data:" +
      "image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    calls.length = 0;
    const rAgent = (await submit(shellEv, { mode: "agent", text: "analyze this", imageDataUrl: png1x1 })) as any;
    assert.equal(rAgent.ok, true);
    assert.equal(rAgent.code, "OPENED");
    assert.ok(calls.some((c) => c.url.endsWith("/api/v1/kb/upload")), "agent mode must upload image to /api/v1/kb/upload");
    const srvView = mock.views.find((v) => v.url.includes("/workspace/hub-chat"));
    assert.ok(srvView, "agent mode must navigate to hub-chat");
    assert.ok(decodeURIComponent(srvView.url).includes("[attachment: notes/attachments/"), "prompt must include attachment ref");

    // 4. task mode with attached PNG -> uploads image too
    calls.length = 0;
    const rTask = (await submit(shellEv, { mode: "task", text: "fix bug", imageDataUrl: png1x1 })) as any;
    assert.equal(rTask.ok, true);
    assert.equal(rTask.code, "OPENED");
    assert.ok(calls.some((c) => c.url.endsWith("/api/v1/kb/upload")), "task mode must upload image to /api/v1/kb/upload");
    await app.shutdown();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("wave2: probeFdbaseOrigin rejects 200 text/html and unrelated JSON with NOT_FDBASE", async () => {
  const probeUrl = `${HTTP_SCHEME}127.0.0.1:9999`;
  const htmlRes = await probeFdbaseOrigin({
    url: probeUrl,
    desktopVersion: "0.3.0",
    allowLoopbackHttp: true,
    fetchFn: async () => new Response("<html><body>Welcome to nginx!</body></html>", {
      status: 200,
      headers: { "Content-Type": "text/html" },
    }),
  });
  assert.equal(htmlRes.ok, false);
  assert.equal(htmlRes.code, "NOT_FDBASE");
  assert.equal(htmlRes.errorCode, "NOT_FDBASE");

  const unrelatedJsonRes = await probeFdbaseOrigin({
    url: probeUrl,
    desktopVersion: "0.3.0",
    allowLoopbackHttp: true,
    fetchFn: async () => new Response(JSON.stringify({ hello: "world", items: [1, 2, 3] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  });
  assert.equal(unrelatedJsonRes.ok, false);
  assert.equal(unrelatedJsonRes.code, "NOT_FDBASE");
  assert.equal(unrelatedJsonRes.errorCode, "NOT_FDBASE");
});

test("wave2: cross-server local-run ownership forwards caller serverId on STEER/CANCEL/RESPOND_LOCAL_PERMISSION", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-w2-owner-"));
  const recorded: Array<{ op: string; serverId?: string }> = [];
  try {
    const fakeEdge = {
      isRunning: true,
      start: async () => ({ status: "ok", protocol_version: 1, app_version: "0.3.0", sidecar_version: "0.3.0", tls_provider: "ring", credential_backend: "file" }),
      addServer: async () => ({}),
      setLocalCapabilities: async () => ({ ok: true, localCapabilities: {} }),
      steerLocalRun: async (_runId: string, _p: string, _m?: string, serverId?: string) => {
        recorded.push({ op: "steer", serverId });
        return { ok: true };
      },
      cancelLocalRun: async (_runId: string, _r?: string, serverId?: string) => {
        recorded.push({ op: "cancel", serverId });
        return { ok: true };
      },
      respondLocalPermission: async (_raw: unknown, serverId?: string) => {
        recorded.push({ op: "perm", serverId });
        return { ok: true };
      },
      onEvent: () => () => {},
      onAudioLevel: () => () => {},
      onLocalRunEvent: () => () => {},
      shutdown: async () => {},
    } as never;

    const mock = makeMockRuntime(tmpDir);
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir: tmpDir,
      edgeSupervisor: fakeEdge,
      seedDefaultLocalServer: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const srvBOrigin = `${HTTPS_SCHEME}srv-b.local`;
    const srvB = await app.addServer({ id: "srv-b", name: "Server B", url: srvBOrigin, setActive: true });
    await app.switchServer(srvB.id);
    const srvBView = mock.views.find((v) => v.url === srvBOrigin);
    assert.ok(srvBView);

    const remoteEvB: IpcMainInvokeEventLike = {
      sender: { id: srvBView.id },
      senderFrame: { url: `${srvBOrigin}/chat` },
    };

    assert.equal(await mock.handlers.get(REMOTE_IPC_CHANNELS.STEER_LOCAL_RUN)!(remoteEvB, "run-1", "continue"), true);
    assert.equal(await mock.handlers.get(REMOTE_IPC_CHANNELS.CANCEL_LOCAL_RUN)!(remoteEvB, "run-1", "stop"), true);
    assert.equal(
      await mock.handlers.get(REMOTE_IPC_CHANNELS.RESPOND_LOCAL_PERMISSION)!(remoteEvB, {
        runId: "run-1",
        requestId: "req-1",
        behavior: "allow",
      }),
      true,
    );

    assert.deepEqual(recorded, [
      { op: "steer", serverId: "srv-b" },
      { op: "cancel", serverId: "srv-b" },
      { op: "perm", serverId: "srv-b" },
    ]);
    await app.shutdown();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("wave2: persistWindowBounds debounces rapid move/resize and flushes on close/shutdown", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-w2-bounds-"));
  try {
    const mock = makeMockRuntime(tmpDir);
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir: tmpDir,
      disableEdgeSidecar: true,
      seedDefaultLocalServer: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const statePath = path.join(tmpDir, "shell-state.json");
    const beforeRaw = fs.readFileSync(statePath, "utf8");
    const beforeState = JSON.parse(beforeRaw);
    assert.equal(beforeState.windowBounds, undefined);

    // Emit 10 rapid resize/move events -> must NOT synchronously write immediately
    for (let i = 0; i < 10; i++) {
      mock.setBounds({ x: 200 + i, y: 150 + i, width: 1300 + i, height: 820 + i });
      for (const fn of mock.winListeners.get("resize") ?? []) fn();
      for (const fn of mock.winListeners.get("move") ?? []) fn();
    }
    const immediateState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(immediateState.windowBounds, undefined, "rapid move/resize must be debounced");

    // Flushing via shutdown immediately persists final bounds without waiting 300ms
    await app.shutdown();
    const afterShutdown = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.deepEqual(afterShutdown.windowBounds, { x: 209, y: 159, width: 1309, height: 829, isMaximized: false });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("wave2: FDBASE_SKIP_AUTO_BOOTSTRAP=1 suppresses auto-bootstrap", async () => {
  const mainSrc = fs.readFileSync(path.join(SRC_DIR, "main.ts"), "utf8");
  assert.ok(
    mainSrc.includes('if (process.env["FDBASE_SKIP_AUTO_BOOTSTRAP"] !== "1")'),
    "main.ts must guard auto-bootstrap with FDBASE_SKIP_AUTO_BOOTSTRAP=1",
  );
  // Also verify bootstrapElectronMain returns null cleanly when isElectronMain() is false
  const res = await bootstrapElectronMain({ isElectronMain: () => false });
  assert.equal(res, null);
});

test("wave2: renderer UI regressions (feedback select CSS, modal & Enter guards, fonts.css, brand stage, prefs search, companion rollback)", () => {
  const css = fs.readFileSync(path.join(LAUNCHER_DIR, "launcher.css"), "utf8");
  assert.match(css, /select\.fdb-diag-input\s*\{[^}]*height:\s*36px;/s);
  assert.match(css, /\.fdb-diag-textarea\s*\{[^}]*background-color:\s*var\(--tone-bg-input\);/s);

  const launcherTs = fs.readFileSync(path.join(LAUNCHER_DIR, "launcher.ts"), "utf8");
  assert.ok(launcherTs.includes("if (isModalOpen()) return;"), "keydown handler must short-circuit when modal is open");
  assert.ok(launcherTs.includes("isEditableTarget(document.activeElement)"), "shortcut guard must check editable targets");
  assert.ok(launcherTs.includes("isSelectedServerFocused"), "saved-server Enter guard must avoid hijacking Edit/Delete buttons");
  assert.ok(launcherTs.includes('setBrandStageState(name === "offline" ? "offline" : "idle")'), "showOnly must update brand stage state");

  for (const htmlFile of ["index.html", "chrome.html", "quick-capture.html"]) {
    const html = fs.readFileSync(path.join(LAUNCHER_DIR, htmlFile), "utf8");
    assert.ok(html.includes('href="/fonts.css"'), `${htmlFile} must link /fonts.css`);
  }
  const fontsCss = fs.readFileSync(path.join(LAUNCHER_DIR, "fonts.css"), "utf8");
  assert.ok(fontsCss.includes('font-family: "InterVariable"'), "fonts.css must declare InterVariable");

  const prefsTs = fs.readFileSync(path.join(LAUNCHER_DIR, "modules", "prefs-view.ts"), "utf8");
  assert.ok(prefsTs.includes("crash") && prefsTs.includes("崩溃"), "prefs search index must include crash/崩溃");
  assert.ok(prefsTs.includes("telemetry") && prefsTs.includes("遥测"), "prefs search index must include telemetry/遥测");
  assert.ok(prefsTs.includes("feedback") && prefsTs.includes("反馈"), "prefs search index must include feedback/反馈");
  assert.ok(
    prefsTs.includes('if (nextMode === "locked" && !lockId)') && prefsTs.includes("return false;"),
    "companion locked mode with 0 servers must return false to roll back segmented control",
  );

  const disclosureTs = fs.readFileSync(path.join(LAUNCHER_DIR, "modules", "disclosure.ts"), "utf8");
  assert.ok(
    disclosureTs.includes("if (result === false)") && disclosureTs.includes("syncPressed(prevValue)"),
    "createSegmentedControl must roll back aria-pressed when onSelect returns false",
  );
});
