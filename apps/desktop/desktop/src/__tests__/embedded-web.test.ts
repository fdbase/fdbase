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
