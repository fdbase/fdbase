import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FDBaseDesktopApp, type ElectronRuntimeLike } from "../main.js";
import {
  buildEmbeddedWebCsp,
  isWorkbenchAppOrigin,
  SECURE_WEB_PREFERENCES,
  SHELL_APP_ORIGIN,
  SHELL_APP_SCHEME,
  WORKBENCH_APP_HOST,
  WORKBENCH_APP_ORIGIN,
} from "../security.js";

function createProtocolMockRuntime(userDataDir: string) {
  const protocolHandlers = new Map<string, (req: Request) => Response | Promise<Response>>();
  let readyResolve!: () => void;

  class MockWebContentsView {
    readonly webContents = {
      id: 1,
      loadURL: async () => {},
      getURL: () => `${SHELL_APP_ORIGIN}/`,
      send: () => {},
      setWindowOpenHandler: () => {},
      on: () => this.webContents,
      isDestroyed: () => false,
      close: () => {},
    };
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
    WebContentsView: MockWebContentsView as never,
    protocol: { handle: (scheme, fn) => { protocolHandlers.set(scheme, fn); } },
    session: {
      fromPartition: () => ({
        protocol: { handle: () => {} },
      }),
    },
    Menu: { buildFromTemplate: (items) => ({ items }) },
    Tray: class { setToolTip() {} setContextMenu() {} on() { return this; } destroy() {} } as never,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    nativeTheme: { shouldUseDarkColors: false },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: () => {} },
  };

  return { runtime, protocolHandlers, resolveReady: () => readyResolve() };
}

test("isWorkbenchAppOrigin accepts fdb-app://workbench/* and rejects spoofed hosts, credentials, ports, and schemes", () => {
  assert.equal(WORKBENCH_APP_HOST, "workbench");
  assert.equal(WORKBENCH_APP_ORIGIN, "fdb-app://workbench");
  assert.equal(isWorkbenchAppOrigin(WORKBENCH_APP_ORIGIN), true);
  assert.equal(isWorkbenchAppOrigin(`${WORKBENCH_APP_ORIGIN}/`), true);
  assert.equal(isWorkbenchAppOrigin(`${WORKBENCH_APP_ORIGIN}/spaces/demo`), true);
  assert.equal(isWorkbenchAppOrigin(`${WORKBENCH_APP_ORIGIN}/assets/app.js`), true);

  const protoHttps = "https:";
  const protoHttp = "http:";
  const protoFile = "file:";
  const rejectedList = [
    "",
    `${SHELL_APP_ORIGIN}/`,
    `${SHELL_APP_SCHEME}://${WORKBENCH_APP_HOST}.spoof/`,
    `${SHELL_APP_SCHEME}://spoof-${WORKBENCH_APP_HOST}/`,
    `${SHELL_APP_SCHEME}://user:pass@${WORKBENCH_APP_HOST}/`,
    `${WORKBENCH_APP_ORIGIN}:8080/`,
    `${protoHttps}//${WORKBENCH_APP_HOST}/`,
    `${protoHttp}//${WORKBENCH_APP_HOST}/`,
    "javascript:alert(1)",
    `${protoFile}///etc/passwd`,
    `${WORKBENCH_APP_ORIGIN}/\r\nX-Inject: 1`,
    ` ${WORKBENCH_APP_ORIGIN}/`,
  ];
  for (const rejected of rejectedList) {
    assert.equal(isWorkbenchAppOrigin(rejected), false, `must reject ${rejected}`);
  }
});

test("buildEmbeddedWebCsp locks core directives and restricts connect-src to normalized safe API origin + ws/wss", () => {
  const loopbackOrigin = "http://127.0.0.1:8080";
  const httpsOrigin = "https://box.example.com";
  const loopbackCsp = buildEmbeddedWebCsp(`${loopbackOrigin}/api/v1`);
  assert.ok(loopbackCsp.includes("default-src 'self'"));
  assert.ok(loopbackCsp.includes("script-src 'self'"));
  assert.ok(loopbackCsp.includes("object-src 'none'"));
  assert.ok(loopbackCsp.includes("base-uri 'none'"));
  assert.ok(loopbackCsp.includes("frame-ancestors 'none'"));
  assert.ok(loopbackCsp.includes("connect-src 'self' http://127.0.0.1:8080 ws://127.0.0.1:8080"));

  const httpsCsp = buildEmbeddedWebCsp(`${httpsOrigin}/spaces/eng`);
  assert.ok(httpsCsp.includes("connect-src 'self' https://box.example.com wss://box.example.com"));

  const protoHttp = "http:";
  const protoHttps = "https:";
  const unsafeOrigins: Array<string | undefined> = [
    undefined,
    "",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    `${httpsOrigin}\r\nX-Injected: true`,
    `${httpsOrigin}\nscript-src 'unsafe-inline'`,
    `${protoHttp}//box.example.com`,
    `${protoHttps}//user:secret@box.example.com`,
  ];
  for (const unsafeOrigin of unsafeOrigins) {
    const csp = buildEmbeddedWebCsp(unsafeOrigin);
    assert.ok(csp.includes("connect-src 'self';"), `unsafe origin ${String(unsafeOrigin)} must be omitted: ${csp}`);
    assert.equal(csp.includes("javascript:"), false);
    assert.equal(csp.includes("\r"), false);
    assert.equal(csp.includes("\n"), false);
  }
});

test("fdb-app://workbench protocol serves embedded web bundle, supports SPA fallback, blocks traversal, and returns 404 when missing", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-embed-web-"));
  const webDir = path.join(tmpDir, "web");
  const assetsDir = path.join(webDir, "assets");
  const outsideFile = path.join(tmpDir, "secret.txt");
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><html><body>FDBase Workbench</body></html>");
  fs.writeFileSync(path.join(assetsDir, "main.js"), "console.log('workbench');");
  fs.writeFileSync(outsideFile, "TOP_SECRET_DATA");
  fs.symlinkSync(outsideFile, path.join(webDir, "escape.txt"));

  try {
    // 1. With embedded web bundle present
    const mock = createProtocolMockRuntime(tmpDir);
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir: tmpDir,
      embeddedWebDir: webDir,
      disableEdgeSidecar: true,
      seedDefaultLocalServer: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    assert.equal(app.hasEmbeddedWebBundle(), true);
    assert.equal(app.getShellState().embeddedWebAvailable, true);
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 20));

    const handler = mock.protocolHandlers.get(SHELL_APP_SCHEME);
    assert.ok(handler, "fdb-app:// protocol handler must be registered");

    // Serves index.html with hardened CSP
    const indexRes = await handler(new Request(`${WORKBENCH_APP_ORIGIN}/index.html`));
    assert.equal(indexRes.status, 200);
    assert.match(await indexRes.text(), /FDBase Workbench/);
    const csp = indexRes.headers.get("content-security-policy") ?? "";
    assert.ok(csp.includes("default-src 'self'"));
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(csp.includes("object-src 'none'"));
    assert.ok(csp.includes("base-uri 'none'"));
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.ok(csp.includes("connect-src 'self' http://127.0.0.1:8080 ws://127.0.0.1:8080"));
    assert.equal(indexRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(indexRes.headers.get("x-frame-options"), "DENY");

    // Serves static JS asset
    const jsRes = await handler(new Request(`${WORKBENCH_APP_ORIGIN}/assets/main.js`));
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /javascript/);
    assert.match(await jsRes.text(), /workbench/);

    // SPA fallback for non-asset client route
    const spaRes = await handler(new Request(`${WORKBENCH_APP_ORIGIN}/spaces/eng/chat`));
    assert.equal(spaRes.status, 200);
    assert.match(await spaRes.text(), /FDBase Workbench/);

    // Missing static asset returns 404 (no SPA fallback for .js)
    const missingAssetRes = await handler(new Request(`${WORKBENCH_APP_ORIGIN}/assets/missing.js`));
    assert.equal(missingAssetRes.status, 404);

    // Path traversal (raw ../../etc/passwd, encoded %2e%2e, and symlink escape) rejected with 403/404
    const rawTravRes = await handler({ method: "GET", url: `${WORKBENCH_APP_ORIGIN}/../../etc/passwd` } as Request);
    assert.ok(rawTravRes.status === 403 || rawTravRes.status === 404, `expected 403/404, got ${rawTravRes.status}`);
    const encTravRes = await handler({ method: "GET", url: `${WORKBENCH_APP_ORIGIN}/%2e%2e/%2e%2e/etc/passwd` } as Request);
    assert.ok(encTravRes.status === 403 || encTravRes.status === 404, `expected 403/404, got ${encTravRes.status}`);
    const symRes = await handler(new Request(`${WORKBENCH_APP_ORIGIN}/escape.txt`));
    assert.equal(symRes.status, 403);
    assert.equal((await symRes.text()).includes("TOP_SECRET_DATA"), false);

    // 2. Missing embedded web bundle returns 404
    const missingDir = path.join(tmpDir, "missing-web");
    const mockMissing = createProtocolMockRuntime(tmpDir);
    const appMissing = new FDBaseDesktopApp(mockMissing.runtime, {
      userDataDir: tmpDir,
      embeddedWebDir: missingDir,
      disableEdgeSidecar: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    assert.equal(appMissing.hasEmbeddedWebBundle(), false);
    assert.equal(appMissing.getShellState().embeddedWebAvailable, false);
    appMissing.start();
    mockMissing.resolveReady();
    await new Promise((r) => setTimeout(r, 20));

    const missingHandler = mockMissing.protocolHandlers.get(SHELL_APP_SCHEME);
    assert.ok(missingHandler);
    const missingRes = await missingHandler(new Request(`${WORKBENCH_APP_ORIGIN}/`));
    assert.equal(missingRes.status, 404);

    // 3. Anti-RCE SECURE_WEB_PREFERENCES remain locked
    assert.equal(Object.isFrozen(SECURE_WEB_PREFERENCES), true);
    assert.equal(SECURE_WEB_PREFERENCES.contextIsolation, true);
    assert.equal(SECURE_WEB_PREFERENCES.sandbox, true);
    assert.equal(SECURE_WEB_PREFERENCES.nodeIntegration, false);
    assert.equal(SECURE_WEB_PREFERENCES.webSecurity, true);
    assert.equal(SECURE_WEB_PREFERENCES.allowRunningInsecureContent, false);
    assert.equal(SECURE_WEB_PREFERENCES.webviewTag, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("openEmbeddedWorkbench mounts hardened WebContentsView, handles missing bundle, and supports opt-in auto-boot", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-wb-boot-"));
  const webDir = path.join(tmpDir, "web");
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><html><body>Embedded Workbench</body></html>");

  const createRichRuntime = (userDataDir: string) => {
    const ipcHandlers = new Map<string, (ev: any, ...args: unknown[]) => unknown>();
    const createdViews: Array<{ opts: any; loadedUrls: string[]; listeners: Map<string, Array<(...a: any[]) => void>>; bounds: any; closed: boolean }> = [];
    const openedExternal: string[] = [];
    let readyResolve!: () => void;
    let nextWcId = 10;

    class MockWebContentsView {
      readonly opts: any;
      readonly loadedUrls: string[] = [];
      readonly listeners = new Map<string, Array<(...a: any[]) => void>>();
      bounds: any = null;
      closed = false;
      readonly webContents: any;

      constructor(opts?: { webPreferences?: unknown }) {
        this.opts = opts;
        const self = this;
        const wcId = nextWcId++;
        this.webContents = {
          id: wcId,
          loadURL: async (url: string) => { self.loadedUrls.push(url); },
          getURL: () => self.loadedUrls[self.loadedUrls.length - 1] ?? "",
          send: () => {},
          setWindowOpenHandler: (fn: (d: { url: string }) => any) => {
            const list = self.listeners.get("window-open") ?? [];
            list.push(fn);
            self.listeners.set("window-open", list);
          },
          on: (event: string, fn: (...a: any[]) => void) => {
            const list = self.listeners.get(event) ?? [];
            list.push(fn);
            self.listeners.set(event, list);
            return self.webContents;
          },
          isDestroyed: () => self.closed,
          close: () => { self.closed = true; },
        };
        createdViews.push(this);
      }
      setBounds(b: any) { this.bounds = b; }
    }

    class MockBaseWindow {
      readonly children: unknown[] = [];
      readonly contentView = {
        addChildView: (v: unknown) => { this.children.push(v); },
        removeChildView: (v: unknown) => {
          const i = this.children.indexOf(v);
          if (i >= 0) this.children.splice(i, 1);
        },
      };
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
      WebContentsView: MockWebContentsView as never,
      protocol: { handle: () => {} },
      session: { fromPartition: () => ({ protocol: { handle: () => {} } }) },
      Menu: { buildFromTemplate: (items) => ({ items }) },
      Tray: class { setToolTip() {} setContextMenu() {} on() { return this; } destroy() {} } as never,
      nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
      nativeTheme: { shouldUseDarkColors: false },
      shell: { openExternal: async (u: string) => { openedExternal.push(u); } },
      ipcMain: { handle: (ch, fn) => { ipcHandlers.set(ch, fn); } },
    };

    return { runtime, ipcHandlers, createdViews, openedExternal, resolveReady: () => readyResolve() };
  };

  try {
    // 1. Returns false cleanly when bundle is absent
    const missingMock = createRichRuntime(path.join(tmpDir, "missing-user"));
    const appMissing = new FDBaseDesktopApp(missingMock.runtime, {
      userDataDir: path.join(tmpDir, "missing-user"),
      embeddedWebDir: path.join(tmpDir, "no-such-web"),
      disableEdgeSidecar: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    assert.equal(await appMissing.openEmbeddedWorkbench(), false);
    assert.equal(missingMock.createdViews.length, 0);

    // 2. Mounts hardened WebContentsView when bundle exists and blocks external navigations
    const mock = createRichRuntime(path.join(tmpDir, "present-user"));
    const shimCalls: Array<{ method: string; urlPath: string; body: unknown }> = [];
    const mockEdge = {
      isRunning: true,
      start: async () => ({ status: "ok", protocol_version: 1, app_version: "0.3.0", sidecar_version: "0.3.0", tls_provider: "rustls", credential_backend: "file" }),
      shutdown: async () => {},
      onAudioLevel: () => () => {},
      onLocalRunEvent: () => () => {},
      onEvent: () => () => {},
      addServer: async () => ({}),
      setLocalCapabilities: async () => ({ ok: true }),
      requestJson: async (method: string, urlPath: string, body?: unknown) => {
        shimCalls.push({ method, urlPath, body });
        return { sessionId: "shim-1", status: "running", cwd: "/tmp/repo" };
      },
    };
    const app = new FDBaseDesktopApp(mock.runtime, {
      userDataDir: path.join(tmpDir, "present-user"),
      embeddedWebDir: webDir,
      edgeSupervisor: mockEdge,
      seedDefaultLocalServer: true,
      autoUpdater: { quitAndInstall: () => {} },
    });
    app.start();
    mock.resolveReady();
    await new Promise((r) => setTimeout(r, 20));

    const opened = await app.openEmbeddedWorkbench();
    assert.equal(opened, true);
    const wbView = mock.createdViews.find((v) => v.loadedUrls.includes(`${WORKBENCH_APP_ORIGIN}/`));
    assert.ok(wbView, "workbench WebContentsView must load fdb-app://workbench/");
    assert.equal(wbView.opts?.webPreferences?.contextIsolation, SECURE_WEB_PREFERENCES.contextIsolation);
    assert.equal(wbView.opts?.webPreferences?.sandbox, SECURE_WEB_PREFERENCES.sandbox);
    assert.equal(wbView.opts?.webPreferences?.nodeIntegration, SECURE_WEB_PREFERENCES.nodeIntegration);
    assert.equal(wbView.opts?.webPreferences?.webSecurity, SECURE_WEB_PREFERENCES.webSecurity);
    assert.equal(wbView.opts?.webPreferences?.allowRunningInsecureContent, SECURE_WEB_PREFERENCES.allowRunningInsecureContent);
    assert.equal(wbView.opts?.webPreferences?.webviewTag, SECURE_WEB_PREFERENCES.webviewTag);
    assert.equal(wbView.opts?.webPreferences?.partition, "persist:fdbase-srv-local");

    // External navigation inside workbenchView is blocked and delegated to shell.openExternal
    const willNav = wbView.listeners.get("will-navigate")?.[0];
    assert.ok(willNav, "will-navigate guard must be attached");
    let prevented = false;
    willNav({ preventDefault: () => { prevented = true; } }, "https://example.com/docs");
    assert.equal(prevented, true);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(mock.openedExternal, ["https://example.com/docs"]);

    // 3. fdb:workbench:context returns expected context and rejects untrusted origins with PERMISSION_DENIED
    const ctxHandler = mock.ipcHandlers.get("fdb:workbench:context");
    assert.ok(ctxHandler, "fdb:workbench:context handler must be registered");
    const wbFrame = { url: `${WORKBENCH_APP_ORIGIN}/` };
    const ctx = await ctxHandler({ senderFrame: wbFrame, sender: { mainFrame: wbFrame } });
    assert.deepEqual(ctx, {
      embeddedWebAvailable: true,
      activeServerId: "local",
      apiBaseUrl: "http://127.0.0.1:8080",
      mode: "embedded",
    });

    const evilFrame = { url: "https://evil.example.com/" };
    await assert.rejects(
      async () => ctxHandler({ senderFrame: evilFrame, sender: { mainFrame: evilFrame } }),
      /PERMISSION_DENIED/,
    );

    // 4. fdb:shim:spawn validates input and forwards POST /v1/shim/spawn to EdgeSupervisor
    const spawnHandler = mock.ipcHandlers.get("fdb:shim:spawn");
    assert.ok(spawnHandler, "fdb:shim:spawn handler must be registered");
    const spawned = await spawnHandler(
      { senderFrame: wbFrame, sender: { mainFrame: wbFrame } },
      { command: "claude", cwd: "/tmp/repo", args: ["--print"], sessionId: "shim-1" },
    );
    assert.deepEqual(spawned, { sessionId: "shim-1", status: "running", cwd: "/tmp/repo" });
    assert.equal(shimCalls.length, 1);
    assert.equal(shimCalls[0]?.method, "POST");
    assert.equal(shimCalls[0]?.urlPath, "/v1/shim/spawn");

    // 5. Opt-in auto-boot when FDBASE_DESKTOP_EMBEDDED_WEB=1
    const prevEnv = process.env["FDBASE_DESKTOP_EMBEDDED_WEB"];
    process.env["FDBASE_DESKTOP_EMBEDDED_WEB"] = "1";
    try {
      const autoMock = createRichRuntime(path.join(tmpDir, "autoboot-user"));
      const autoApp = new FDBaseDesktopApp(autoMock.runtime, {
        userDataDir: path.join(tmpDir, "autoboot-user"),
        embeddedWebDir: webDir,
        disableEdgeSidecar: true,
        seedDefaultLocalServer: true,
        autoUpdater: { quitAndInstall: () => {} },
      });
      autoApp.start();
      autoMock.resolveReady();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(autoApp.getWorkbenchContext().mode, "embedded");
      assert.ok(autoMock.createdViews.some((v) => v.loadedUrls.includes(`${WORKBENCH_APP_ORIGIN}/`)));
    } finally {
      if (prevEnv === undefined) delete process.env["FDBASE_DESKTOP_EMBEDDED_WEB"];
      else process.env["FDBASE_DESKTOP_EMBEDDED_WEB"] = prevEnv;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
