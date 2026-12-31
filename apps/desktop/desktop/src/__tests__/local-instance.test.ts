import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { LocalInstanceSupervisor } from "../local-instance.js";
import {
  FDBaseDesktopApp,
  TONE_WINDOW_BG_DARK,
  TONE_WINDOW_BG_LIGHT,
  type ElectronRuntimeLike,
} from "../main.js";
import { REMOTE_IPC_CHANNELS } from "../preload-remote.js";
import { SHELL_IPC_CHANNELS } from "../preload-shell.js";
import { SHELL_APP_ORIGIN, WORKBENCH_APP_ORIGIN } from "../security.js";

function createFakeElectronRuntime(opts: { userDataDir: string }) {
  const protocolHandlers = new Map<string, (req: Request) => Response | Promise<Response>>();
  const ipcHandlers = new Map<string, (ev: any, ...args: unknown[]) => unknown>();
  class MockWebContentsView {
    readonly webContents = {
      id: 1, loadURL: async () => {}, getURL: () => `${SHELL_APP_ORIGIN}/`, send: () => {},
      setWindowOpenHandler: () => {}, on: () => this.webContents, isDestroyed: () => false, close: () => {},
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
      isPackaged: false, requestSingleInstanceLock: () => true, setAsDefaultProtocolClient: () => true,
      whenReady: () => Promise.resolve(), getPath: () => opts.userDataDir, getVersion: () => "0.3.0",
      getLocale: () => "en-US", setName: () => {}, quit: () => {}, on: () => {},
    },
    BrowserWindow: class {} as never,
    BaseWindow: MockBaseWindow as never,
    WebContentsView: MockWebContentsView as never,
    protocol: { handle: (scheme, fn) => { protocolHandlers.set(scheme, fn); } },
    session: { fromPartition: () => ({ protocol: { handle: () => {} } }) },
    Menu: { buildFromTemplate: (items) => ({ items }) },
    Tray: class { setToolTip() {} setContextMenu() {} on() { return this; } destroy() {} } as never,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    nativeTheme: { shouldUseDarkColors: false },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: (ch, fn) => { ipcHandlers.set(ch, fn); } },
  };
  return { runtime, ipcHandlers, protocolHandlers };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..", "..");
const HTTP_SCHEME = "http:";
const HTTPS_SCHEME = "https:";

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("LocalInstanceSupervisor: real process spawn, stdin 256-bit token, stdout ready JSON, bootstrap-session HTTP & SIGTERM stop", async () => {
  const dir = makeTmpDir("fdbase-local-inst-");
  const mockBin = path.join(dir, "mock-fdbase.mjs");
  const mockPgBin = path.join(dir, "pg17", "bin");
  fs.mkdirSync(mockPgBin, { recursive: true });
  fs.writeFileSync(path.join(mockPgBin, "postgres"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  fs.writeFileSync(
    mockBin,
    `#!${process.execPath}
import http from "node:http";
let token = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  token += chunk;
  const idx = token.indexOf("\\n");
  if (idx !== -1 && !globalThis.__started) {
    globalThis.__started = true;
    const line = token.slice(0, idx).trim();
    const expected = JSON.parse(line).bootstrap_token;
    const srv = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/v1/local/bootstrap-session") {
        if (req.headers["x-fdbase-bootstrap-token"] !== expected) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ token: "sess_jwt_local_ok", user: { id: "u-local", name: "Local Owner" }, org: { id: "org-local" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const url = "${HTTP_SCHEME}//127.0.0.1:" + addr.port;
      process.stdout.write(JSON.stringify({ event: "fdbase_local_ready", url, pgBin: process.env.FDBASE_PG_BIN_DIR || "" }) + "\\n");
    });
    process.on("SIGTERM", () => {
      srv.close(() => process.exit(0));
    });
  }
});
`,
    { mode: 0o755 },
  );

  const sup = new LocalInstanceSupervisor({
    dataDir: path.join(dir, "data"),
    binaryPath: mockBin,
    pgBinDir: mockPgBin,
    readyTimeoutMs: 5_000,
    shutdownTimeoutMs: 2_000,
  });

  try {
    assert.equal(sup.getStatus().state, "idle");
    const started = await sup.start();
    assert.equal(started.state, "ready");
    assert.ok(started.url?.startsWith(`${HTTP_SCHEME}//127.0.0.1:`));

    // Idempotent second start returns same running instance
    const again = await sup.start();
    assert.equal(again.url, started.url);

    // Bootstrap session exchanges 256-bit stdin token over loopback HTTP
    const session = await sup.exchangeSessionToken();
    assert.equal(session.token, "sess_jwt_local_ok");
    assert.deepEqual(session.user, { id: "u-local", name: "Local Owner" });

    // Unauthorized direct call without token must be rejected 401
    const unauth = await fetch(`${started.url}/api/v1/local/bootstrap-session`, { method: "POST" });
    assert.equal(unauth.status, 401);

    // Clean SIGTERM stop
    await sup.stop();
    assert.equal(sup.getStatus().state, "idle");
    assert.equal(sup.getStatus().url, null);
  } finally {
    await sup.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FDBaseDesktopApp: local instance IPC, dynamic CSP, workbench-only bootstrap-session guard, and shutdown stop", async () => {
  const userDataDir = makeTmpDir("fdbase-main-local-");
  const webDir = makeTmpDir("fdbase-web-bundle-");
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><html><body>Workbench</body></html>");

  const localUrl = `${HTTP_SCHEME}//127.0.0.1:41987`;
  const evilUrl = `${HTTPS_SCHEME}//evil.example.com/`;
  let startCalls = 0;
  let stopCalls = 0;
  let exchangeCalls = 0;
  let currentState: "idle" | "ready" = "idle";
  let currentUrl: string | null = null;
  const mockSupervisor = {
    getStatus: () => ({ state: currentState, url: currentUrl, dataDir: path.join(userDataDir, "local-data"), bundledAvailable: true }),
    start: async () => {
      startCalls++;
      currentState = "ready";
      currentUrl = localUrl;
      return mockSupervisor.getStatus();
    },
    stop: async () => {
      stopCalls++;
      currentState = "idle";
      currentUrl = null;
    },
    exchangeSessionToken: async () => {
      exchangeCalls++;
      return { token: "jwt-wb-123", user: { id: "u1" }, org: { id: "o1" } };
    },
  };

  const { runtime, ipcHandlers, protocolHandlers } = createFakeElectronRuntime({ userDataDir });
  const app = new FDBaseDesktopApp(runtime, {
    userDataDir,
    embeddedWebDir: webDir,
    disableEdgeSidecar: true,
    localInstanceSupervisor: mockSupervisor,
  });

  try {
    app.start();
    await new Promise((r) => setTimeout(r, 25));

    const shellEv = { senderFrame: { url: `${SHELL_APP_ORIGIN}/` }, sender: { getURL: () => `${SHELL_APP_ORIGIN}/`, id: 1 } };
    const wbEv = { senderFrame: { url: `${WORKBENCH_APP_ORIGIN}/` }, sender: { getURL: () => `${WORKBENCH_APP_ORIGIN}/`, id: 2 } };
    const evilEv = { senderFrame: { url: evilUrl }, sender: { getURL: () => evilUrl, id: 3 } };

    // 1. fdb:local:status works from shell
    const st0 = (await ipcHandlers.get(REMOTE_IPC_CHANNELS.LOCAL_STATUS)!(shellEv)) as any;
    assert.equal(st0.state, "idle");
    assert.equal(st0.dataDir, path.join(userDataDir, "local-data"));

    // 2. fdb:local:start starts supervisor, persists local server, opens embedded workbench & updates CSP
    const st1 = (await ipcHandlers.get(REMOTE_IPC_CHANNELS.LOCAL_START)!(shellEv)) as any;
    assert.equal(startCalls, 1);
    assert.equal(st1.state, "ready");
    assert.equal(st1.url, localUrl);
    assert.equal(app.getWorkbenchContext().apiBaseUrl, localUrl);

    const protoHandler = protocolHandlers.get("fdb-app")!;
    const wbRes = await protoHandler(new Request(`${WORKBENCH_APP_ORIGIN}/index.html`));
    assert.equal(wbRes.status, 200);
    const csp = wbRes.headers.get("Content-Security-Policy") ?? "";
    assert.ok(csp.includes(localUrl), `Expected dynamic local URL in CSP, got: ${csp}`);

    // 3. fdb:local:bootstrap-session is STRICTLY restricted to fdb-app://workbench
    await assert.rejects(
      async () => ipcHandlers.get(REMOTE_IPC_CHANNELS.LOCAL_BOOTSTRAP_SESSION)!(shellEv),
      /workbench_origin_required/,
    );
    await assert.rejects(
      async () => ipcHandlers.get(REMOTE_IPC_CHANNELS.LOCAL_BOOTSTRAP_SESSION)!(evilEv),
      /untrusted_origin/,
    );
    const sess = (await ipcHandlers.get(REMOTE_IPC_CHANNELS.LOCAL_BOOTSTRAP_SESSION)!(wbEv)) as any;
    assert.equal(exchangeCalls, 1);
    assert.equal(sess.token, "jwt-wb-123");

    // 4. fdb:workbench:servers & fdb:shell:open-launcher
    const snap = (await ipcHandlers.get(REMOTE_IPC_CHANNELS.WORKBENCH_LIST_SERVERS)!(wbEv)) as any;
    assert.equal(snap.activeServerId, "local");
    assert.ok(snap.servers.some((s: any) => s.id === "local" && s.url === localUrl));
    const opened = await ipcHandlers.get(REMOTE_IPC_CHANNELS.SHELL_OPEN_LAUNCHER)!(wbEv);
    assert.equal(opened, true);

    // 5. shutdown() stops localInstanceSupervisor cleanly
    await app.shutdown();
    assert.equal(stopCalls, 1);
  } finally {
    await app.shutdown();
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(webDir, { recursive: true, force: true });
  }
});

test("after-pack.mjs: Inside-Out signs Helpers/fdbase & Resources/pg17 shared libs before binaries without --deep", async () => {
  const afterPackUrl = new URL("../../scripts/after-pack.mjs", import.meta.url);
  const { default: afterPack } = await import(afterPackUrl.href);
  const tmp = makeTmpDir("fdbase-afterpack-pg17-");
  const appOutDir = path.join(tmp, "mac-arm64");
  const contents = path.join(appOutDir, "FDBase.app", "Contents");
  fs.mkdirSync(path.join(contents, "Helpers"), { recursive: true });
  fs.mkdirSync(path.join(contents, "Resources", "pg17", "lib"), { recursive: true });
  fs.mkdirSync(path.join(contents, "Resources", "pg17", "bin"), { recursive: true });
  fs.writeFileSync(path.join(contents, "Helpers", "fdbase-edge"), "edge", { mode: 0o755 });
  fs.writeFileSync(path.join(contents, "Helpers", "fdbase"), "server", { mode: 0o755 });
  fs.writeFileSync(path.join(contents, "Resources", "pg17", "lib", "libpq.5.dylib"), "dylib", { mode: 0o755 });
  fs.writeFileSync(path.join(contents, "Resources", "pg17", "bin", "postgres"), "pg", { mode: 0o755 });

  const builderYml = fs.readFileSync(path.join(desktopRoot, "electron-builder.yml"), "utf8");
  assert.ok(builderYml.includes("build/pg17"), "electron-builder.yml must bundle build/pg17");
  assert.ok(builderYml.includes("Helpers/fdbase"), "electron-builder.yml must bundle Helpers/fdbase on macOS");

  const macOpts: Record<string, any> = {};
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const execFn = (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    return "";
  };
  try {
    await afterPack({
      electronPlatformName: "darwin",
      appOutDir,
      env: { CSC_NAME: "Developer ID Application: Test (TEAM123)" },
      execFn,
      packager: {
        projectDir: desktopRoot,
        appInfo: { productFilename: "FDBase" },
        platformSpecificBuildOptions: macOpts,
      },
    });
    const signIgnore: string[] = macOpts.signIgnore ?? [];
    assert.ok(signIgnore.some((p) => p.includes("Helpers/fdbase")), "signIgnore must protect Helpers/fdbase");
    assert.ok(signIgnore.some((p) => p.includes("Resources/pg17")), "signIgnore must protect Resources/pg17");
    const signCalls = calls.filter((c) => c.cmd === "codesign" && c.args.includes("--sign"));
    assert.ok(signCalls.length >= 4, `Expected >=4 codesign calls, got ${signCalls.length}`);
    for (const c of signCalls) {
      assert.equal(c.args.includes("--deep"), false, "codesign must NEVER use --deep");
    }
    const dylibIdx = signCalls.findIndex((c) => c.args.some((a) => a.endsWith("libpq.5.dylib")));
    const pgBinIdx = signCalls.findIndex((c) => c.args.some((a) => a.endsWith("bin/postgres")));
    assert.ok(dylibIdx >= 0 && pgBinIdx > dylibIdx, "pg17 shared libs must be signed strictly before bin/ executables");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("packaged app: first launch skips onboarding launcher and opens local workbench directly", async () => {
  const userDataDir = makeTmpDir("fdbase-packaged-autolocal-");
  const webDir = makeTmpDir("fdbase-packaged-web-");
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><html><body>OK</body></html>");
  let startCalls = 0;
  let state: "idle" | "ready" = "idle";
  let url: string | null = null;
  const mockSupervisor = {
    getStatus: () => ({ state, url, dataDir: path.join(userDataDir, "local-data"), bundledAvailable: true }),
    start: async () => {
      startCalls++;
      state = "ready";
      url = "http://127.0.0.1:44123";
      return mockSupervisor.getStatus();
    },
    stop: async () => {},
    exchangeSessionToken: async () => ({ token: "jwt-auto-local" }),
  };

  const { runtime } = createFakeElectronRuntime({ userDataDir });
  (runtime.app as { isPackaged: boolean }).isPackaged = true;
  const app = new FDBaseDesktopApp(runtime, {
    userDataDir,
    embeddedWebDir: webDir,
    disableEdgeSidecar: true,
    localInstanceSupervisor: mockSupervisor,
  });

  try {
    app.start();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(startCalls, 1, "Packaged app with no saved servers must auto-start local instance");
    const ctx = app.getWorkbenchContext();
    assert.equal(ctx.mode, "embedded");
    assert.equal(ctx.activeServerId, "local");
    assert.equal(ctx.apiBaseUrl, "http://127.0.0.1:44123");
  } finally {
    await app.shutdown();
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(webDir, { recursive: true, force: true });
  }
});

test("native craft: Codync window chrome bg, macOS traffic lights (x:14, y:14), embedded RETURN_TO_SERVER & nav-back/forward", async () => {
  assert.equal(TONE_WINDOW_BG_LIGHT, "#ebebec");
  assert.equal(TONE_WINDOW_BG_DARK, "#1e1e1e");

  const userDataDir = makeTmpDir("fdbase-native-craft-");
  const webDir = makeTmpDir("fdbase-native-web-");
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><html><body>OK</body></html>");

  let windowOpts: any = null;
  let appMenuItems: any[] = [];
  const ipcHandlers = new Map<string, (ev: any, ...args: unknown[]) => unknown>();
  const createdViews: Array<{ loadedUrls: string[]; sent: Array<{ ch: string; payload: unknown }> }> = [];

  class RichView {
    readonly loadedUrls: string[] = [];
    readonly sent: Array<{ ch: string; payload: unknown }> = [];
    readonly webContents: any;
    constructor() {
      const self = this;
      this.webContents = {
        id: createdViews.length + 1,
        loadURL: async (u: string) => { self.loadedUrls.push(u); },
        getURL: () => self.loadedUrls[self.loadedUrls.length - 1] ?? "",
        send: (ch: string, payload: unknown) => { self.sent.push({ ch, payload }); },
        setWindowOpenHandler: () => {},
        on: () => self.webContents,
        isDestroyed: () => false,
        close: () => {},
      };
      createdViews.push(this);
    }
    setBounds() {}
  }

  class RichWindow {
    readonly contentView = { addChildView() {}, removeChildView() {} };
    constructor(opts?: unknown) { windowOpts = opts; }
    getContentBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
    show() {} hide() {} focus() {} restore() {} isMinimized() { return false; } isDestroyed() { return false; }
    setTitle() {} setBackgroundColor() {} on() { return this; }
  }

  const runtime: ElectronRuntimeLike = {
    app: {
      isPackaged: true, requestSingleInstanceLock: () => true, setAsDefaultProtocolClient: () => true,
      whenReady: () => Promise.resolve(), getPath: () => userDataDir, getVersion: () => "0.3.0",
      getLocale: () => "zh-CN", setName: () => {}, quit: () => {}, on: () => {},
    },
    BrowserWindow: class {} as never,
    BaseWindow: RichWindow as never,
    WebContentsView: RichView as never,
    protocol: { handle: () => {} },
    session: { fromPartition: () => ({ protocol: { handle: () => {} } }) },
    Menu: {
      buildFromTemplate: (items) => ({ items }),
      setApplicationMenu: (menu) => { appMenuItems = (menu as { items?: any[] })?.items ?? []; },
    },
    Tray: class { setToolTip() {} setContextMenu() {} on() { return this; } destroy() {} } as never,
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    nativeTheme: { shouldUseDarkColors: true },
    shell: { openExternal: async () => {} },
    ipcMain: { handle: (ch, fn) => { ipcHandlers.set(ch, fn); } },
  };

  const mockSup = {
    getStatus: () => ({ state: "ready" as const, url: "http://127.0.0.1:45555", dataDir: path.join(userDataDir, "local-data"), bundledAvailable: true }),
    start: async () => mockSup.getStatus(),
    stop: async () => {},
    exchangeSessionToken: async () => ({ token: "jwt-craft" }),
  };

  const app = new FDBaseDesktopApp(runtime, {
    userDataDir,
    embeddedWebDir: webDir,
    disableEdgeSidecar: true,
    localInstanceSupervisor: mockSup,
  });

  try {
    app.start();
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(windowOpts?.backgroundColor, "#1e1e1e");
    if (process.platform === "darwin") {
      assert.deepEqual(windowOpts?.trafficLightPosition, { x: 14, y: 14 });
    }
    assert.equal(app.getWorkbenchContext().mode, "embedded");

    const wbEv = { senderFrame: { url: `${WORKBENCH_APP_ORIGIN}/` }, sender: { id: 1 } };
    const shellEv = { senderFrame: { url: `${SHELL_APP_ORIGIN}/` }, sender: { id: 2 } };

    // Opening launcher from local workbench switches to shell mode with tab="url"
    await ipcHandlers.get(REMOTE_IPC_CHANNELS.SHELL_OPEN_LAUNCHER)!(wbEv);
    assert.equal(app.getWorkbenchContext().mode, "shell");

    // Returning via RETURN_TO_SERVER MUST restore embedded local workbench (NOT legacy remote server view!)
    const returned = await ipcHandlers.get(SHELL_IPC_CHANNELS.RETURN_TO_SERVER)!(shellEv);
    assert.equal(returned, true);
    assert.equal(app.getWorkbenchContext().mode, "embedded");
    assert.equal(app.getWorkbenchContext().activeServerId, "local");

    // History menu Back/Forward in embedded mode dispatches nav-back / nav-forward OS commands
    const wbView = createdViews.find((v) => v.loadedUrls.includes(`${WORKBENCH_APP_ORIGIN}/`))!;
    wbView.sent.length = 0;
    const histMenu = appMenuItems.find((m) => Array.isArray(m.submenu) && m.submenu.some((s: any) => s.id === "nav-back"));
    histMenu.submenu.find((s: any) => s.id === "nav-back").click();
    histMenu.submenu.find((s: any) => s.id === "nav-forward").click();
    await new Promise((r) => setTimeout(r, 20));
    const cmds = wbView.sent
      .filter((m) => m.ch === REMOTE_IPC_CHANNELS.EVENT_OS_COMMAND)
      .map((m) => (m.payload as { command: string }).command);
    assert.deepEqual(cmds, ["nav-back", "nav-forward"]);
  } finally {
    await app.shutdown();
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(webDir, { recursive: true, force: true });
  }
});
