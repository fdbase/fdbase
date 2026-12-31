import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { clampWindowBounds } from "../desktop-helpers.js";
import { EdgeSupervisor, type EdgeEventMessage } from "../edge-supervisor.js";
import { DEFAULT_LOCAL_CAPABILITY_FLAGS, type IpcMainInvokeEventLike } from "../ipc-types.js";
import { FDBaseDesktopApp, SHELL_PARTITION, type ElectronRuntimeLike } from "../main.js";
import { DesktopOidcLoopbackManager, renderLoopbackHtml } from "../oidc-loopback.js";
import { QUICK_CAPTURE_IPC_CHANNELS } from "../preload-quick-capture.js";
import { createRemotePreloadBridge, REMOTE_IPC_CHANNELS } from "../preload-remote.js";
import { createShellPreloadBridge, SHELL_IPC_CHANNELS } from "../preload-shell.js";
import { isSecureServerOrigin, SHELL_APP_ORIGIN, stripIpv6Brackets } from "../security.js";
import { buildTrayMenuTemplate } from "../tray.js";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function createRemediationHarness(userDataDir: string, opts?: {
  fetchResp?: (url: string, init?: RequestInit) => Promise<Response>;
  dialogResponse?: () => number;
  focused?: () => boolean;
  fullScreen?: () => boolean;
}) {
  const handlers = new Map<string, (ev: IpcMainInvokeEventLike, ...args: unknown[]) => unknown>();
  const appListeners = new Map<string, Array<(...a: any[]) => void>>();
  const winListeners = new Map<string, Array<(...a: any[]) => void>>();
  const views: Array<{ id: number; url: string; sent: Array<{ ch: string; payload: unknown }>; listeners: Map<string, Array<(...a: any[]) => void>>; partition?: string }> = [];
  const notifications: Array<{ title: string; body: string; onClick?: () => void }> = [];
  const externalUrls: string[] = [];
  const verifyProcs = new Map<string, (req: { hostname: string; certificate: { data: string } }, cb: (r: number) => void) => void>();
  const permReqs = new Map<string, (wc: unknown, perm: string, cb: (ok: boolean) => void, d?: { requestingUrl?: string }) => void>();
  const permChecks = new Map<string, (wc: unknown, perm: string, origin: string, d?: { requestingUrl?: string }) => boolean>();
  const displayMediaHandlers = new Map<string, (req: unknown, cb: (s: Record<string, never>) => void) => void>();
  let nextWcId = 10;
  let quitCalls = 0;
  let showCalls = 0;
  let qcHidden = false;
  let qcPos: { x: number; y: number } | null = null;
  let appMenuTpl: unknown[] = [];
  let readyResolve!: () => void;
  const readyPromise = new Promise<void>((r) => { readyResolve = r; });

  class MockWebContentsView {
    readonly record: (typeof views)[number];
    readonly webContents: Record<string, unknown>;
    constructor(vOpts?: { webPreferences?: { partition?: string } }) {
      const id = nextWcId++;
      const listeners = new Map<string, Array<(...a: any[]) => void>>();
      const sent: Array<{ ch: string; payload: unknown }> = [];
      const rec = { id, url: "", sent, listeners, partition: vOpts?.webPreferences?.partition };
      views.push(rec);
      this.record = rec;
      this.webContents = {
        id,
        loadURL: async (u: string) => { rec.url = u; },
        getURL: () => rec.url,
        send: (ch: string, payload: unknown) => { sent.push({ ch, payload }); },
        setWindowOpenHandler: () => {},
        on: (ev: string, fn: (...a: any[]) => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        isDestroyed: () => false,
        close: () => {},
        focus: () => {},
      };
    }
    setBounds() {}
  }

  class MockBaseWindow {
    contentView = { addChildView() {}, removeChildView() {} };
    on(ev: string, fn: (...a: any[]) => void) {
      const list = winListeners.get(ev) ?? [];
      list.push(fn);
      winListeners.set(ev, list);
    }
    isDestroyed() { return false; }
    isMinimized() { return false; }
    isFocused() { return opts?.focused ? opts.focused() : false; }
    isFullScreen() { return opts?.fullScreen ? opts.fullScreen() : false; }
    isMaximized() { return false; }
    getBounds() { return { x: 100, y: 120, width: 1360, height: 860 }; }
    getContentBounds() { return { x: 0, y: 0, width: 1360, height: 860 }; }
    restore() {}
    show() { showCalls += 1; }
    focus() {}
    hide() { qcHidden = true; }
    setPosition(x: number, y: number) { qcPos = { x, y }; }
    isVisible() { return !qcHidden; }
    destroy() {}
    setTitle() {}
    setBackgroundColor() {}
    async loadURL() {}
    readonly webContents = {
      id: 999,
      loadURL: async () => {},
      getURL: () => `${SHELL_APP_ORIGIN}/quick-capture.html`,
      send: () => {},
      setWindowOpenHandler: () => {},
      on: () => {},
    };
  }

  const makePartition = (name: string) => ({
    protocol: { handle: () => {} },
    fetch: opts?.fetchResp ?? (async () => new Response("{}", { status: 200 })),
    clearStorageData: async () => {},
    setCertificateVerifyProc: (fn: any) => { if (fn) verifyProcs.set(name, fn); else verifyProcs.delete(name); },
    setPermissionRequestHandler: (fn: any) => { if (fn) permReqs.set(name, fn); else permReqs.delete(name); },
    setPermissionCheckHandler: (fn: any) => { if (fn) permChecks.set(name, fn); else permChecks.delete(name); },
    setDisplayMediaRequestHandler: (fn: any) => { if (fn) displayMediaHandlers.set(name, fn); else displayMediaHandlers.delete(name); },
  });

  const nativeThemeState = { shouldUseDarkColors: false, themeSource: "system" as "system" | "light" | "dark" };
  const runtime: ElectronRuntimeLike = {
    app: {
      isPackaged: false,
      requestSingleInstanceLock: () => true,
      setAsDefaultProtocolClient: () => true,
      whenReady: () => readyPromise,
      getPath: () => userDataDir,
      getVersion: () => "0.3.0",
      getLocale: () => "en-US",
      setName: () => {},
      setLoginItemSettings: () => {},
      quit: () => { quitCalls += 1; },
      on: (ev: string, fn: (...a: any[]) => void) => {
        const list = appListeners.get(ev) ?? [];
        list.push(fn);
        appListeners.set(ev, list);
      },
    },
    BrowserWindow: MockBaseWindow as never,
    BaseWindow: MockBaseWindow as never,
    WebContentsView: MockWebContentsView as never,
    protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
    session: {
      defaultSession: makePartition("default"),
      fromPartition: (p: string) => makePartition(p),
    },
    screen: {
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }, { workArea: { x: 1920, y: 0, width: 2560, height: 1440 } }],
      getCursorScreenPoint: () => ({ x: 2200, y: 300 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 1920, y: 0, width: 2560, height: 1440 } }),
    },
    Menu: {
      buildFromTemplate: (tpl) => ({ items: tpl, popup: () => {} }),
      setApplicationMenu: (m: any) => { appMenuTpl = m?.items ?? []; },
    },
    Tray: class { setToolTip() {} setContextMenu() {} on() {} destroy() {} } as never,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    nativeTheme: nativeThemeState,
    clipboard: {
      readText: () => "",
      writeText: () => {},
      readImage: () => ({ isEmpty: () => false, toDataURL: () => "data:image/png;base64,iVBORw0KGgo=" }),
    },
    Notification: class {
      private rec: { title: string; body: string; onClick?: () => void };
      constructor(o: { title: string; body: string }) { this.rec = { title: o.title, body: o.body }; }
      on(ev: string, cb: () => void) { if (ev === "click") this.rec.onClick = cb; }
      show() { notifications.push(this.rec); }
    } as never,
    shell: {
      openExternal: async (u: string) => { externalUrls.push(u); },
      openPath: async () => "",
      showItemInFolder: () => {},
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [userDataDir] }),
      showMessageBox: async () => ({ response: opts?.dialogResponse ? opts.dialogResponse() : 0 }),
    },
    ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn); } },
  };

  return {
    runtime,
    handlers,
    appListeners,
    winListeners,
    views,
    notifications,
    externalUrls,
    verifyProcs,
    permReqs,
    permChecks,
    displayMediaHandlers,
    nativeThemeState,
    getQuitCalls: () => quitCalls,
    getShowCalls: () => showCalls,
    isQcHidden: () => qcHidden,
    setQcHidden: (v: boolean) => { qcHidden = v; },
    getQcPos: () => qcPos,
    getLastMenuTpl: () => appMenuTpl,
    resolveReady: () => readyResolve(),
  };
}

test("P0-1, P1-11 & P2-3: OIDC /api/v1/auth/desktop/exchange path, desktop_token sync, bindServerVfsToken, cancelOIDCLogin, Host guard & 4xx probe survival", async () => {
  // 1. OIDC loopback Host header check + 4xx bad-code survival + no .78 opacity haze
  assert.equal(renderLoopbackHtml(true, "en-US").includes("opacity:.78"), false, "renderLoopbackHtml must use OKLCH secondary ink instead of opacity haze");
  const mgr = new DesktopOidcLoopbackManager();
  let authFocusCount = 0;
  const flow = mgr.startLogin({
    serverId: "srv-corp",
    origin: "https://corp.example.com",
    providerSlug: "okta",
    openExternal: async () => {},
    onAuthenticated: () => { authFocusCount += 1; },
    exchangeCode: async ({ code }) => (code === "valid-code" ? { ok: true } : { ok: false, errorCode: "HTTP_400" }),
  });
  for (let i = 0; i < 40 && !mgr.getPendingMeta(); i++) await new Promise((r) => setTimeout(r, 10));
  const meta = mgr.getPendingMeta()!;

  // Spoofed DNS-rebinding Host header -> 400 without killing listener
  const badHostStatus = await new Promise<number>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: meta.port, path: "/cb?code=valid-code&origin=https://corp.example.com", headers: { Host: `evil.rebind.test:${meta.port}` } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(badHostStatus, 400);
  assert.ok(mgr.getPendingMeta(), "DNS-rebinding probe must not kill pending OIDC listener");

  // 400 invalid-code probe -> 400 HTML while keeping listener alive for real callback!
  const badCodeRes = await fetch(`http://127.0.0.1:${meta.port}/cb?code=scanner-probe&origin=https://corp.example.com`);
  assert.equal(badCodeRes.status, 400);
  assert.ok(mgr.getPendingMeta(), "4xx invalid-code probe must NOT prematurely tear down OIDC listener");

  // Subsequent valid callback succeeds and invokes onAuthenticated
  const okRes = await fetch(`http://127.0.0.1:${meta.port}/cb?code=valid-code&origin=https://corp.example.com`);
  assert.equal(okRes.status, 200);
  assert.deepEqual(await flow, { ok: true });
  assert.equal(authFocusCount, 1);

  // 2. Full FDBaseDesktopApp OIDC exchange path + bindServerVfsToken + cancelOIDCLogin
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdb-p0-1-"));
  try {
    const syncedServers: Array<{ id?: string; apiToken?: string }> = [];
    const exchangedCalls: Array<{ url: string; body: string }> = [];
    const fakeEdge = {
      isRunning: true,
      start: async () => ({ status: "ok", protocol_version: 1, app_version: "0.3.0", sidecar_version: "0.3.0", tls_provider: "ring", credential_backend: "file" }),
      shutdown: async () => {},
      onAudioLevel: () => () => {},
      onLocalRunEvent: () => () => {},
      onEvent: () => () => {},
      addServer: async (req: { id?: string; apiToken?: string }) => { syncedServers.push(req); return {}; },
      setLocalCapabilities: async () => ({}),
      setAllowedRoots: async () => ({}),
    } as unknown as EdgeSupervisor;

    const h = createRemediationHarness(tmpDir, {
      fetchResp: async (url, init) => {
        exchangedCalls.push({ url, body: typeof init?.body === "string" ? init.body : "" });
        if (url.endsWith("/api/v1/auth/desktop/exchange")) {
          return new Response(JSON.stringify({ desktop_token: "fdb_dt_oidc_secret_123" }), { status: 200 });
        }
        if (url.endsWith("/api/v1/auth/web-ticket")) {
          return new Response(JSON.stringify({ ticket: "wt_123" }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      },
    });
    const app = new FDBaseDesktopApp(h.runtime, { userDataDir: tmpDir, edgeSupervisor: fakeEdge, fetchFn: async () => new Response("{}", { status: 200 }) });
    app.start();
    h.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const corp = await app.addServer({ id: "corp", name: "Corp", url: "https://corp.example.com", setActive: true });
    await app.switchServer("corp");
    assert.equal(corp.hasToken, false);
    const corpView = h.views.find((v) => v.partition === "persist:fdbase-srv-corp")!;
    const remoteEv: IpcMainInvokeEventLike = { sender: { id: corpView.id }, senderFrame: { url: "https://corp.example.com/login" } };

    // Start OIDC login & cancel via CANCEL_OIDC_LOGIN
    const login1 = h.handlers.get(REMOTE_IPC_CHANNELS.START_OIDC_LOGIN)!(remoteEv, "okta") as Promise<{ ok: boolean; errorCode?: string }>;
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(await h.handlers.get(REMOTE_IPC_CHANNELS.CANCEL_OIDC_LOGIN)!(remoteEv), true);
    assert.equal((await login1).errorCode, "OIDC_CANCELLED");

    // Start OIDC login & complete via manual code -> hits /api/v1/auth/desktop/exchange (NOT /oidc/desktop/exchange), syncs token & sets hasToken=true
    const login2 = h.handlers.get(REMOTE_IPC_CHANNELS.START_OIDC_LOGIN)!(remoteEv, "okta") as Promise<{ ok: boolean }>;
    await new Promise((r) => setTimeout(r, 25));
    const redeemRes = (await h.handlers.get(REMOTE_IPC_CHANNELS.REDEEM_OIDC_CODE)!(remoteEv, "manual-pkce-code")) as { ok: boolean };
    assert.equal(redeemRes.ok, true);
    assert.equal((await login2).ok, true);
    assert.ok(exchangedCalls.some((c) => c.url === "https://corp.example.com/api/v1/auth/desktop/exchange" && c.body.includes("device_name")));
    assert.equal(exchangedCalls.some((c) => c.url.includes("/auth/oidc/desktop/exchange")), false);
    assert.ok(syncedServers.some((s) => s.id === "corp" && s.apiToken === "fdb_dt_oidc_secret_123"));
    const savedState = JSON.parse(fs.readFileSync(path.join(tmpDir, "shell-state.json"), "utf8"));
    assert.equal(savedState.servers.find((s: any) => s.id === "corp").hasToken, true);

    // Web Studio password/local login bindServerVfsToken binds VFS token cleanly
    const srv2 = await app.addServer({ id: "team", name: "Team", url: "https://team.example.com", setActive: true });
    await app.switchServer("team");
    assert.equal(srv2.hasToken, false);
    const teamView = h.views.find((v) => v.partition === "persist:fdbase-srv-team")!;
    const teamEv: IpcMainInvokeEventLike = { sender: { id: teamView.id }, senderFrame: { url: "https://team.example.com/spaces" } };
    const bindRes = (await h.handlers.get(REMOTE_IPC_CHANNELS.BIND_SERVER_VFS_TOKEN)!(teamEv, "fdb_pat_vfs_scoped_999")) as { ok: boolean; hasToken: boolean };
    assert.equal(bindRes.ok, true);
    assert.equal(bindRes.hasToken, true);
    assert.ok(syncedServers.some((s) => s.id === "team" && s.apiToken === "fdb_pat_vfs_scoped_999"));
    await app.shutdown();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P0-2 & P0-3: SPKI-pinned probeServer/previewPairCode, true per-workspace capability/root/cache isolation & INSECURE_ORIGIN block", async () => {
  assert.equal(isSecureServerOrigin("https://corp.example.com"), true);
  assert.equal(isSecureServerOrigin("http://127.0.0.1:8080"), true);
  assert.equal(isSecureServerOrigin("http://[::1]:8080"), true);
  assert.equal(isSecureServerOrigin("http://192.168.1.50:8080"), false);
  assert.equal(stripIpv6Brackets("[::1]"), "::1");
  assert.equal("browserAutomation" in DEFAULT_LOCAL_CAPABILITY_FLAGS, false, "dead browserAutomation flag must be removed");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdb-p0-2-3-"));
  try {
    const probeReqs: Array<Record<string, unknown>> = [];
    const previewReqs: Array<Record<string, unknown>> = [];
    const capSyncs: Array<{ serverId?: string; caps: unknown }> = [];
    const rootSyncs: Array<{ serverId?: string; roots: readonly string[] }> = [];
    const pinHex = "ab".repeat(32);

    const fakeEdge = {
      isRunning: true,
      start: async () => ({ status: "ok", protocol_version: 1, app_version: "0.3.0", sidecar_version: "0.3.0", tls_provider: "ring", credential_backend: "file" }),
      shutdown: async () => {},
      onAudioLevel: () => () => {},
      onLocalRunEvent: () => () => {},
      onEvent: () => () => {},
      addServer: async () => ({}),
      deleteServer: async () => ({ deleted: true }),
      probeServer: async (req: Record<string, unknown>) => {
        probeReqs.push(req);
        return { ok: Boolean(req["pinnedCertSpkiSha256"]), reachable: Boolean(req["pinnedCertSpkiSha256"]), healthy: true, url: String(req["url"]), status: 200, latencyMs: 5, serverVersion: "0.3.0" };
      },
      previewPairCode: async (req: Record<string, unknown>) => {
        previewReqs.push(req);
        return { ok: true, preview: { orgName: "Pinned LAN Org", username: "ops" } };
      },
      setLocalCapabilities: async (caps: unknown, serverId?: string) => { capSyncs.push({ serverId, caps }); return { ok: true, localCapabilities: caps }; },
      setAllowedRoots: async (roots: readonly string[], serverId?: string) => { rootSyncs.push({ serverId, roots }); return { ok: true, allowedRoots: [...roots] }; },
      getNodeBinding: async () => ({ bound: false, serverId: null, wsState: "disconnected" as const }),
    } as unknown as EdgeSupervisor;

    const h = createRemediationHarness(tmpDir, {
      fetchResp: async () => new Response("pdf-bytes", { status: 200 }),
    });
    const app = new FDBaseDesktopApp(h.runtime, { userDataDir: tmpDir, edgeSupervisor: fakeEdge });
    app.start();
    h.resolveReady();
    await new Promise((r) => setTimeout(r, 25));

    const shellEv: IpcMainInvokeEventLike = { senderFrame: { url: `${SHELL_APP_ORIGIN}/preferences` } };

    // 1. TOFU Confirm & Trust pinned probe delegates SPKI pin to fdbase-edge
    const tofuProbe = await app.probeServer("https://lan.internal:8443", { pinnedCertSpkiSha256: pinHex, force: true });
    assert.equal(tofuProbe.ok, true);
    assert.equal(probeReqs[0]!["pinnedCertSpkiSha256"], pinHex);

    // 2. fdb://pair?...&fp= forwards SPKI pin to previewPairCode
    await app.handleDeepLink(`fdb://pair?origin=https://lan.internal:8443&code=PAIR12&fp=${pinHex}`);
    assert.equal(previewReqs[0]!["pinnedCertSpkiSha256"], pinHex);

    // 3. Per-workspace isolation: HQ HTTPS server vs LAN plaintext HTTP server
    await app.addServer({ id: "hq", name: "HQ", url: "https://hq.example.com", pinnedCertSpkiSha256: pinHex, setActive: true });
    await app.addServer({ id: "lan-http", name: "LAN", url: "http://192.168.1.50:8080", setActive: true });
    await app.switchServer("lan-http");

    // Saved server probe automatically uses stored pinnedCertSpkiSha256 even without explicit opts
    probeReqs.length = 0;
    const savedPinnedProbe = await app.probeServer("hq");
    assert.equal(savedPinnedProbe.ok, true);
    assert.equal(probeReqs[0]!["pinnedCertSpkiSha256"], pinHex);

    // Enabling localCliAgents + allowedRoot on HQ MUST NOT bleed to lan-http!
    await h.handlers.get(SHELL_IPC_CHANNELS.SET_SERVER_LOCAL_CAPABILITIES)!(shellEv, "hq", { localCliAgents: true, localFiles: true });
    await h.handlers.get(SHELL_IPC_CHANNELS.SELECT_SERVER_ALLOWED_ROOT)!(shellEv, "hq");

    const hqCaps = (await h.handlers.get(SHELL_IPC_CHANNELS.GET_SERVER_CAPABILITIES)!(shellEv, "hq")) as any;
    const lanCaps = (await h.handlers.get(SHELL_IPC_CHANNELS.GET_SERVER_CAPABILITIES)!(shellEv, "lan-http")) as any;
    assert.equal(hqCaps.localCapabilities.localCliAgents, true);
    assert.deepEqual(hqCaps.allowedRoots, [tmpDir]);
    assert.equal(lanCaps.localCapabilities.localCliAgents, false, "HQ localCliAgents must NEVER bleed to LAN HTTP workspace");
    assert.deepEqual(lanCaps.allowedRoots, [], "HQ allowedRoots must NEVER bleed to LAN HTTP workspace");
    assert.equal(lanCaps.secureOrigin, false);
    assert.ok(capSyncs.some((c) => c.serverId === "hq"));
    assert.ok(rootSyncs.some((r) => r.serverId === "hq"));

    // Plaintext HTTP server is fail-closed blocked from enabling localCliAgents / localModelBridge / START_LOCAL_RUN
    await assert.rejects(
      () => Promise.resolve(h.handlers.get(SHELL_IPC_CHANNELS.SET_SERVER_LOCAL_CAPABILITIES)!(shellEv, "lan-http", { localCliAgents: true })),
      /INSECURE_ORIGIN/,
    );
    const lanView = h.views.find((v) => v.partition === "persist:fdbase-srv-lan-http")!;
    const lanEv: IpcMainInvokeEventLike = { sender: { id: lanView.id }, senderFrame: { url: "http://192.168.1.50:8080/chat" } };
    await assert.rejects(
      () => Promise.resolve(h.handlers.get(REMOTE_IPC_CHANNELS.SET_LOCAL_CAPABILITIES)!(lanEv, { localModelBridge: true })),
      /INSECURE_ORIGIN/,
    );
    await assert.rejects(
      () => Promise.resolve(h.handlers.get(REMOTE_IPC_CHANNELS.START_LOCAL_RUN)!(lanEv, { runId: "r1", engine: "claude", prompt: "hi", cwd: tmpDir })),
      /INSECURE_ORIGIN/,
    );

    // 4. Per-server file-cache/<serverId> isolation & purge on removeServer()
    const cacheOpen = h.handlers.get(REMOTE_IPC_CHANNELS.CACHE_AND_OPEN_FILE)!;
    const dl = (await cacheOpen(lanEv, { url: "http://192.168.1.50:8080/a.pdf", filename: "a.pdf" })) as { ok: boolean; localPath: string };
    assert.equal(dl.ok, true);
    assert.ok(dl.localPath.includes(path.join("file-cache", "lan-http")));
    await app.removeServer("lan-http");
    assert.equal(fs.existsSync(path.join(tmpDir, "file-cache", "lan-http")), false, "removeServer must purge file-cache/<serverId>");

    await app.shutdown();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P0-5, P0-6, P1-3, P1-6..9, P1-11 & P2-4: cold shell route queue, Quick Capture image VFS upload, before-quit recording guard, SSE server isolation, fullscreen top-chrome & multi-monitor clamping", async () => {
  // Multi-monitor window bounds clamping when external monitor is unplugged
  const clamped = clampWindowBounds({ x: 3200, y: 200, width: 1400, height: 900 }, [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }]);
  assert.ok((clamped.x ?? 0) >= 0 && (clamped.x ?? 0) + clamped.width <= 1440);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdb-p0-5-6-"));
  try {
    const vfsReqs: Array<{ url: string; method: string }> = [];
    let failVfs = false;
    let dialogChoice = 2; // 2 = Cancel, 0 = Stop & Save and Quit
    let isFocused = true;
    let isFullScreen = false;
    let stopRecCalls = 0;
    let edgeHooks: { onEvent?: (ev: EdgeEventMessage) => void; onRun?: (ev: any) => void } = {};

    const fakeEdge = {
      isRunning: true,
      isCrashedExhausted: false,
      start: async () => ({ status: "ok", protocol_version: 1, app_version: "0.3.0", sidecar_version: "0.3.0", tls_provider: "ring", credential_backend: "file" }),
      restartManual: async () => ({ status: "ok", protocol_version: 1, app_version: "0.3.0", sidecar_version: "0.3.0", tls_provider: "ring", credential_backend: "file" }),
      shutdown: async () => {},
      onAudioLevel: () => () => {},
      onLocalRunEvent: (fn: (ev: any) => void) => { edgeHooks.onRun = fn; return () => {}; },
      onEvent: (fn: (ev: EdgeEventMessage) => void) => { edgeHooks.onEvent = fn; return () => {}; },
      addServer: async () => ({}),
      setLocalCapabilities: async () => ({}),
      setAllowedRoots: async () => ({}),
      setNodeEnabled: async (enabled: boolean, serverId?: string) => ({ serverId, enabled, state: enabled ? "connected" : "stopped", maxSlots: 4, activeSlots: 0 }),
      stopNativeRecording: async () => { stopRecCalls += 1; return { sessionId: "s1", wavPath: "/tmp/a.wav", durationMs: 100, sizeBytes: 1024, tccPermissionSuspected: false }; },
    } as unknown as EdgeSupervisor;

    const h = createRemediationHarness(tmpDir, {
      dialogResponse: () => dialogChoice,
      focused: () => isFocused,
      fullScreen: () => isFullScreen,
      fetchResp: async (url, init) => {
        vfsReqs.push({ url, method: init?.method ?? "GET" });
        if (failVfs) return new Response("unavailable", { status: 503 });
        if (url.endsWith("/api/v1/kb/upload")) return new Response(JSON.stringify({ id: "doc-img-1" }), { status: 201 });
        if (url.endsWith("/api/v1/kb/documents")) return new Response(JSON.stringify({ id: "doc-note-1" }), { status: 201 });
        return new Response("{}", { status: 200 });
      },
    });

    // Seed saved state with active server `srv-a` + second server `srv-b` and dark themeSource
    fs.writeFileSync(
      path.join(tmpDir, "shell-state.json"),
      JSON.stringify({
        deviceId: "dev12345",
        activeServerId: "srv-a",
        servers: [
          { id: "srv-a", name: "Alpha", url: "https://alpha.example.com", trustLevel: "standard", hasToken: true, createdAt: "", updatedAt: "" },
          { id: "srv-b", name: "Beta", url: "https://beta.example.com", trustLevel: "standard", hasToken: true, createdAt: "", updatedAt: "" },
        ],
        preferences: { launchAtLogin: false, minimizeToTray: true, crashReportingEnabled: true, telemetryEnabled: true, themeSource: "dark", locale: "zh", notifyOnlyWhenUnfocused: true, notifyApprovals: false },
        serverPolicies: { "srv-a": { capabilities: { localFiles: false, localCliAgents: false, localModelBridge: false }, allowedRoots: [], computeEnabled: true } },
      }),
    );

    const app = new FDBaseDesktopApp(h.runtime, { userDataDir: tmpDir, edgeSupervisor: fakeEdge, fetchFn: async () => new Response("{}", { status: 200 }) });
    app.start();
    h.resolveReady();
    await new Promise((r) => setTimeout(r, 30));

    // P1-11: themeSource initialized on boot + shell partition is persist:fdbase-shell + Cmd+[ / Cmd+1..9 registered
    assert.equal(h.nativeThemeState.themeSource, "dark");
    assert.equal(SHELL_PARTITION, "persist:fdbase-shell");
    const menuJson = JSON.stringify(h.getLastMenuTpl());
    assert.ok(menuJson.includes("CmdOrCtrl+[") && menuJson.includes("CmdOrCtrl+1") && menuJson.includes("CmdOrCtrl+F"));
    assert.ok(h.displayMediaHandlers.has("default"), "defaultSession must install fail-closed setDisplayMediaRequestHandler");

    // P0-6: Cold shellView route queue — active server booted without shellView; opening Preferences queues pending route!
    const shellEv: IpcMainInvokeEventLike = { senderFrame: { url: `${SHELL_APP_ORIGIN}/` } };
    const alphaView = h.views.find((v) => v.partition === "persist:fdbase-srv-srv-a")!;
    const alphaEv: IpcMainInvokeEventLike = { sender: { id: alphaView.id }, senderFrame: { url: "https://alpha.example.com/" } };
    await h.handlers.get(REMOTE_IPC_CHANNELS.OPEN_DESKTOP_PREFERENCES)!(alphaEv);
    const consumed = await h.handlers.get(SHELL_IPC_CHANNELS.CONSUME_PENDING_ROUTE)!(shellEv);
    assert.deepEqual(consumed, { path: "/preferences" });
    assert.equal(await h.handlers.get(SHELL_IPC_CHANNELS.CONSUME_PENDING_ROUTE)!(shellEv), null);

    // P1-6: Switch to srv-b while keeping srv-a in LRU; background did-fail-load on srv-a MUST NOT yank srv-b to /offline!
    await app.switchServer("srv-b");
    for (const fn of alphaView.listeners.get("did-fail-load") ?? []) fn({}, -102, "ERR_CONNECTION_REFUSED", "https://alpha.example.com/", true);
    assert.equal(h.handlers.get(SHELL_IPC_CHANNELS.GET_OFFLINE_STATE)!(shellEv), null, "Inactive LRU server failure must NOT hijack active workspace");

    // Cross-server SSE isolation: run event tagged serverId='srv-a' goes ONLY to alphaView, NOT active betaView!
    const betaView = h.views.find((v) => v.partition === "persist:fdbase-srv-srv-b")!;
    alphaView.sent.length = 0;
    betaView.sent.length = 0;
    edgeHooks.onRun?.({ serverId: "srv-a", runId: "run-alpha", delta: "secret-alpha-output" });
    assert.equal(alphaView.sent.some((s) => s.ch === REMOTE_IPC_CHANNELS.EVENT_LOCAL_RUN_EVENT), true);
    assert.equal(betaView.sent.some((s) => s.ch === REMOTE_IPC_CHANNELS.EVENT_LOCAL_RUN_EVENT), false);

    // Main-frame HTTP 502 on active server navigates to /offline
    for (const fn of betaView.listeners.get("did-navigate") ?? []) fn({}, "https://beta.example.com/", 502, "Bad Gateway");
    assert.equal((h.handlers.get(SHELL_IPC_CHANNELS.GET_OFFLINE_STATE)!(shellEv) as any)?.errorCode, 502);

    // P1-3: Fullscreen transition broadcasts EVENT_TOP_CHROME_STATE & updates GET_APP_INFO.isFullScreen
    isFullScreen = true;
    for (const fn of h.winListeners.get("enter-full-screen") ?? []) fn();
    assert.equal((h.handlers.get(REMOTE_IPC_CHANNELS.GET_APP_INFO)!(alphaEv) as any).isFullScreen, true);
    assert.ok(betaView.sent.some((s) => s.ch === REMOTE_IPC_CHANNELS.EVENT_TOP_CHROME_STATE && (s.payload as any).isFullScreen === true));

    // P0-6: Quick Capture places on cursor display, uploads screenshot via Space VFS, and preserves draft on 503 failure
    await app.openQuickCapture();
    assert.ok((h.getQcPos()?.x ?? 0) >= 1920, "Quick Capture must center on cursor monitor workArea");
    failVfs = true;
    h.setQcHidden(false);
    const qcFail = (await h.handlers.get(QUICK_CAPTURE_IPC_CHANNELS.SUBMIT)!(shellEv, {
      mode: "note",
      text: "Important draft",
      includeImage: true,
      imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    })) as { ok: boolean; errorCode?: string };
    assert.equal(qcFail.ok, false);
    assert.equal(qcFail.errorCode, "HTTP_503");
    assert.equal(h.isQcHidden(), false, "Quick Capture must stay visible on upload failure so draft is preserved");

    failVfs = false;
    vfsReqs.length = 0;
    const qcOk = (await h.handlers.get(QUICK_CAPTURE_IPC_CHANNELS.SUBMIT)!(shellEv, {
      mode: "note",
      text: "With screenshot",
      includeImage: true,
      imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    })) as { ok: boolean; code?: string };
    assert.equal(qcOk.ok, true);
    assert.equal(qcOk.code, "SAVED");
    assert.ok(vfsReqs.some((r) => r.url.endsWith("/api/v1/kb/upload")));
    assert.ok(vfsReqs.some((r) => r.url.endsWith("/api/v1/kb/documents")));

    // P1-11: NOTIFY_NATIVE respects notifyOnlyWhenUnfocused & category toggles
    const betaEv: IpcMainInvokeEventLike = { sender: { id: betaView.id }, senderFrame: { url: "https://beta.example.com/" } };
    h.notifications.length = 0;
    isFocused = true;
    assert.equal(await h.handlers.get(REMOTE_IPC_CHANNELS.NOTIFY_NATIVE)!(betaEv, { title: "T", body: "B", category: "general" }), false);
    isFocused = false;
    assert.equal(await h.handlers.get(REMOTE_IPC_CHANNELS.NOTIFY_NATIVE)!(betaEv, { title: "T", body: "B", category: "approval" }), false);
    assert.equal(await h.handlers.get(REMOTE_IPC_CHANNELS.NOTIFY_NATIVE)!(betaEv, { title: "T", body: "B", category: "general" }), true);
    assert.equal(h.notifications.length, 1);

    // P1-8 & P0-5: audio_recording_state updates Chrome/Tray + before-quit prevents default, respects Cancel, then stops recording before quit
    edgeHooks.onEvent?.({
      kind: "audio_recording_state",
      timestamp: "",
      payload: { serverId: "srv-b", active: true, startedAtMs: 12345, tapFallbackReason: "tap_unavailable", tccPermissionSuspected: false },
    });
    const chromeSt = h.handlers.get(SHELL_IPC_CHANNELS.GET_CHROME_STATE)!(shellEv) as any;
    assert.equal(chromeSt.isRecordingActive, true);
    assert.equal(chromeSt.audioWarning, "tap_fallback");
    const trayItems = buildTrayMenuTemplate(
      { brandName: "FDBase", servers: [], activeServerId: null, computeNode: { state: "stopped", enabled: false, maxSlots: 4, activeSlots: 0 }, isRecordingActive: true, sidecarStatus: "crashed_exhausted", locale: "zh" },
      { onOpenWorkbench: () => {}, onStopMeetingRecording: () => {}, onRestartSidecar: () => {}, onSwitchServer: () => {}, onToggleComputeNode: () => {}, onQuit: () => {} },
    );
    assert.ok(trayItems.some((i) => i.id === "stop-meeting-recording"));
    assert.ok(trayItems.some((i) => i.id === "restart-sidecar"));

    // Simulate OS Cmd+Q / before-quit while recording is active: Cancel keeps app alive!
    let prevented = false;
    dialogChoice = 2; // Cancel
    for (const fn of h.appListeners.get("before-quit") ?? []) fn({ preventDefault: () => { prevented = true; } });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(prevented, true);
    assert.equal(h.getQuitCalls(), 0, "Cancel on active-recording quit prompt must abort quit");

    // Stop & Save and Quit stops recording first, shuts down sidecar, and quits cleanly
    dialogChoice = 0;
    for (const fn of h.appListeners.get("before-quit") ?? []) fn({ preventDefault: () => {} });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(stopRecCalls, 1, "before-quit must stop and finalize active recording before sidecar shutdown");
    assert.equal(h.getQuitCalls(), 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P0-7 & P1-6: after-pack.mjs Inside-Out signing with lazy keychain for BOTH explicit & auto Developer ID + EdgeSupervisor start() mutex", async () => {
  const afterPackUrl = pathToFileURL(path.join(desktopRoot, "scripts", "after-pack.mjs")).href;
  const mod = (await import(afterPackUrl)) as {
    default: (ctx: unknown) => Promise<void>;
    EDGE_HELPER_SIGN_IGNORE: string;
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdb-afterpack-fix-"));
  try {
    const helperDir = path.join(tmpDir, "FDBase.app", "Contents", "Helpers");
    fs.mkdirSync(helperDir, { recursive: true });
    const helperBin = path.join(helperDir, "fdbase-edge");
    fs.writeFileSync(helperBin, "fake-macho");

    for (const envCase of [
      { label: "developer-id-explicit", env: { APPLE_SIGNING_IDENTITY: "Developer ID Application: Example Corp (TEAM123)" } },
      { label: "developer-id-auto", env: { CSC_LINK: "base64-p12" } },
    ]) {
      let keychainEvaluated = false;
      const execCalls: Array<{ cmd: string; args: string[] }> = [];
      const macOpts: Record<string, unknown> = { hardenedRuntime: true };
      await mod.default({
        electronPlatformName: "darwin",
        hostPlatform: "darwin",
        appOutDir: tmpDir,
        env: envCase.env,
        execFn: (cmd: string, args: string[]) => {
          execCalls.push({ cmd, args });
          if (cmd === "/usr/bin/security") {
            return '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Auto Corp (TEAM999)"\n';
          }
          return "";
        },
        packager: {
          projectDir: desktopRoot,
          appInfo: { productFilename: "FDBase" },
          platformSpecificBuildOptions: macOpts,
          codeSigningInfo: {
            get value() {
              keychainEvaluated = true;
              return Promise.resolve({ keychainFile: "/tmp/eb-temp.keychain" });
            },
          },
        },
      });
      assert.equal(keychainEvaluated, true, `${envCase.label} must await packager.codeSigningInfo.value before codesign`);
      const cs = execCalls.find((c) => c.cmd === "codesign");
      assert.ok(cs, `${envCase.label} must invoke codesign on fdbase-edge`);
      assert.ok(cs.args.includes("--keychain") && cs.args.includes("/tmp/eb-temp.keychain"));
      assert.ok(cs.args.some((a) => a.endsWith("entitlements.edge.plist")));
      assert.deepEqual(macOpts["signIgnore"], [mod.EDGE_HELPER_SIGN_IGNORE], `${envCase.label} must add signIgnore so allow-jit is never inherited`);
    }

    // EdgeSupervisor concurrent start() mutex + --parent-pid + crashed_exhausted circuit-breaker
    const spawnsFile = path.join(tmpDir, "spawns.log");
    const sockPath = path.join(tmpDir, "mutex.sock");
    const mockBin = path.join(tmpDir, "mock-edge.mjs");
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
fs.appendFileSync(${JSON.stringify(spawnsFile)}, process.argv.slice(2).join(" ") + "\\n");
try { fs.unlinkSync(${JSON.stringify(sockPath)}); } catch {}
const srv = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200, {"Content-Type":"application/json"}); res.end(JSON.stringify({status:"ok",protocol_version:1,app_version:"0.3.0",sidecar_version:"0.3.0",tls_provider:"ring",credential_backend:"file"})); return; }
  if (req.url === "/v1/shutdown") { res.writeHead(200); res.end("{}"); srv.close(() => process.exit(0)); return; }
  res.writeHead(200, {"Content-Type":"text/event-stream"});
});
setTimeout(() => {
  srv.listen(${JSON.stringify(sockPath)}, () => {
    process.stdout.write(JSON.stringify({ready:true,ipc:${JSON.stringify(sockPath)},protocol_version:1,app_version:"0.3.0",sidecar_version:"0.3.0"}) + "\\n");
  });
}, 60);
`,
      { mode: 0o755 },
    );

    const sup = new EdgeSupervisor({ appVersion: "0.3.0", dataDir: tmpDir, binaryPath: mockBin });
    try {
      const [h1, h2, h3] = await Promise.all([sup.start(), sup.start(), sup.start()]);
      assert.equal(h1.status, "ok");
      assert.equal(h2.status, "ok");
      assert.equal(h3.status, "ok");
      const spawnLines = fs.readFileSync(spawnsFile, "utf8").trim().split("\n");
      assert.equal(spawnLines.length, 1, "Concurrent EdgeSupervisor.start() calls must coalesce into a single process spawn");
      assert.ok(spawnLines[0]!.includes(`--parent-pid ${process.pid}`), "EdgeSupervisor must pass --parent-pid <pid>");
    } finally {
      await sup.shutdown();
    }

    // Verify new preload bridge methods forward cleanly
    const calls: Array<{ ch: string; args: unknown[] }> = [];
    const ipc = { invoke: async (ch: string, ...args: unknown[]) => { calls.push({ ch, args }); return true; }, on: () => {}, removeListener: () => {} };
    const shell = createShellPreloadBridge(ipc);
    const remote = createRemotePreloadBridge(ipc);
    await shell.consumePendingRoute();
    await shell.stopNativeRecording();
    await shell.restartEdgeSidecar();
    await shell.openSystemAudioSettings();
    await remote.bindServerVfsToken("fdb_tok_123");
    await remote.cancelOIDCLogin();
    await remote.notifyNative({ title: "Hi", body: "There", category: "approval" });
    assert.ok(calls.some((c) => c.ch === SHELL_IPC_CHANNELS.CONSUME_PENDING_ROUTE));
    assert.ok(calls.some((c) => c.ch === REMOTE_IPC_CHANNELS.BIND_SERVER_VFS_TOKEN && c.args[0] === "fdb_tok_123"));
    assert.ok(calls.some((c) => c.ch === REMOTE_IPC_CHANNELS.NOTIFY_NATIVE && (c.args[0] as any).category === "approval"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
