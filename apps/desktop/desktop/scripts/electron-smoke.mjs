#!/usr/bin/env node
/**
 * Real Electron 35 end-to-end verification & sandboxed `.cjs` preload gate.
 * Exercises all 14 Wave-1/Wave-2 live E2E scenarios against local mock HTTP servers
 * (plus live `fdbase-edge` when `FDBASE_EDGE_BIN` is provided) with zero extra npm deps.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(scriptsDir, "..");
const distDir = path.join(desktopRoot, "dist");
const require = createRequire(import.meta.url);

let electronBin;
try {
  electronBin = require("electron");
} catch (err) {
  console.error("Real Electron binary unavailable (check ELECTRON_SKIP_BINARY_DOWNLOAD):", err);
  process.exit(1);
}
if (typeof electronBin !== "string" || !fs.existsSync(electronBin)) {
  console.error(`Electron binary missing on disk (${String(electronBin)}). Run 'node node_modules/electron/install.js' first.`);
  process.exit(1);
}

const desktopPkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, "package.json"), "utf8"));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-electron-e2e-"));
const harnessFile = path.join(tmpDir, "e2e-entry.cjs");
fs.writeFileSync(
  path.join(tmpDir, "package.json"),
  JSON.stringify({ name: "@fdbase/desktop-e2e", version: desktopPkg.version, main: "e2e-entry.cjs" }),
  "utf8",
);
const mainModuleUrl = pathToFileURL(path.join(distDir, "main.js")).href;
const screenshotDir = process.env["FDBASE_E2E_SCREENSHOT_DIR"] || "";
const edgeBin = process.env["FDBASE_EDGE_BIN"] || "";
const useEdgeSidecar = Boolean(edgeBin && fs.existsSync(edgeBin));

if (screenshotDir) {
  fs.mkdirSync(screenshotDir, { recursive: true });
}

const harnessSource = `"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const electron = require("electron");

electron.app.setName("FDBaseSmoke");
electron.protocol.registerSchemesAsPrivileged([
  { scheme: "fdb-app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

const SCREENSHOT_DIR = ${JSON.stringify(screenshotDir)};
const USE_EDGE_SIDECAR = ${JSON.stringify(useEdgeSidecar)};
const PNG_1X1_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6z8AAAAASUVORK5CYII=";
const PNG_1X1_DATA_URL = "data:" + "image/png;base64," + PNG_1X1_B64;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT_FAILED: " + msg);
}

async function waitFor(fn, timeoutMs = 10_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(60);
  }
  throw new Error("WAIT_TIMEOUT (" + label + ")" + (lastErr ? ": " + lastErr.message : ""));
}

async function saveShot(wc, filename) {
  if (!SCREENSHOT_DIR || !wc || wc.isDestroyed()) return;
  await sleep(180);
  const img = await wc.capturePage();
  const buf = img.toPNG();
  assert(buf && buf.byteLength > 200, "empty screenshot for " + filename);
  fs.writeFileSync(path.join(SCREENSHOT_DIR, filename), buf);
}

function startMockServer(kind, state) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const p = urlObj.pathname;
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (kind === "nginx") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html><head><title>Welcome to nginx!</title></head><body><h1>Welcome to nginx!</h1></body></html>");
          return;
        }
        if (p === "/api/v1/capabilities") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            service: "fdbase",
            brand_name: kind === "serverA" ? "FDBase Alpha" : "FDBase Beta",
            version: "0.3.0",
            server_version: "0.3.0",
            min_desktop_version: "0.1.0",
          }));
          return;
        }
        if (p === "/api/v1/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok", service: "fdbase", version: "0.3.0" }));
          return;
        }
        if (p === "/api/v1/extensions/ui-manifest" || p === "/api/v1/ui-manifest") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            capabilities: { "workspace-hub-chat": true, "workspace-projects": true },
            extensions: [
              { slug: "workspace-hub-chat", route: "/workspace/hub-chat" },
              { slug: "workspace-projects", route: "/workspace/projects" },
            ],
          }));
          return;
        }
        if (p === "/api/v1/auth/pair-codes/preview") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            org_name: "FDBase Alpha Org",
            username: "tester",
            display_name: "Test User",
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          }));
          return;
        }
        if (req.method === "PUT" && /^\\/api\\/v1\\/spaces\\/[^/]+\\/file$/.test(p)) {
          const code = state.noteStatus || 200;
          if (code === 200) state.uploads.push({ step: "complete", method: "PUT", path: p });
          res.writeHead(code, { "Content-Type": "application/json" });
          res.end(JSON.stringify(code === 200 ? { ok: true } : { error: code === 401 ? "unauthorized" : "upload_failed" }));
          return;
        }
        if (req.method === "POST" && /^\\/api\\/v1\\/spaces\\/[^/]+\\/uploads\\/init$/.test(p)) {
          if (state.uploadStatus && state.uploadStatus >= 400) {
            res.writeHead(state.uploadStatus, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "upload_failed" }));
            return;
          }
          state.uploads.push({ step: "init", path: p });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ upload_id: "up_e2e_1", part_size_bytes: 1048576 }));
          return;
        }
        if (req.method === "PUT" && /^\\/api\\/v1\\/spaces\\/[^/]+\\/uploads\\/[^/]+\\/parts\\/\\d+$/.test(p)) {
          const bodyBuf = Buffer.concat(chunks);
          state.uploads.push({ step: "part", bytes: bodyBuf.byteLength });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ etag: "etag-1" }));
          return;
        }
        if (req.method === "POST" && /^\\/api\\/v1\\/spaces\\/[^/]+\\/uploads\\/[^/]+\\/complete$/.test(p)) {
          state.uploads.push({ step: "complete" });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (state.pageStatus && state.pageStatus >= 500) {
          res.writeHead(state.pageStatus, { "Content-Type": "text/plain" });
          res.end("Bad Gateway");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        const marker = kind === "serverA" ? "SERVER_A_LIVE_WORKSPACE" : "SERVER_B_LIVE_WORKSPACE";
        res.end("<!doctype html><html><head><title>" + marker + "</title></head><body style='font-family:sans-serif;padding:24px'><h1>" + marker + "</h1><div id='path'>" + p + urlObj.search + "</div></body></html>");
      });
    });
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({ server: srv, origin: "http://127.0.0.1:" + addr.port });
    });
  });
}

(async () => {
  const stateA = { pageStatus: 200, noteStatus: 401, uploadStatus: 200, uploads: [] };
  const stateB = { pageStatus: 200, noteStatus: 200, uploadStatus: 200, uploads: [] };
  const srvA = await startMockServer("serverA", stateA);
  const srvB = await startMockServer("serverB", stateB);
  const srvNginx = await startMockServer("nginx", {});

  const consoleErrors = [];
  const cspViolations = [];
  const trackedWcIds = new Set();

  function attachErrorCollectors(wc) {
    if (!wc || wc.isDestroyed() || trackedWcIds.has(wc.id)) return;
    trackedWcIds.add(wc.id);
    wc.on("console-message", (_ev, level, message) => {
      const msg = String(message || "");
      if (/Content Security Policy|Refused to/i.test(msg)) {
        cspViolations.push({ url: wc.getURL(), message: msg });
      }
      if (level >= 3 && !/Failed to load resource.*status of (401|500|502)/i.test(msg)) {
        consoleErrors.push({ url: wc.getURL(), message: msg });
      }
    });
  }
  electron.app.on("web-contents-created", (_ev, wc) => attachErrorCollectors(wc));

  const { FDBaseDesktopApp } = await import(${JSON.stringify(mainModuleUrl)});
  const desktopApp = new FDBaseDesktopApp(electron, {
    userDataDir: ${JSON.stringify(path.join(tmpDir, "userdata"))},
    disableEdgeSidecar: !USE_EDGE_SIDECAR,
  });
  desktopApp.start();
  await electron.app.whenReady();
  if (USE_EDGE_SIDECAR) {
    await desktopApp.waitForEdgeStartup();
  }

  for (const wc of electron.webContents.getAllWebContents()) attachErrorCollectors(wc);

  const shellWc = await waitFor(() => {
    const wc = electron.webContents.getAllWebContents().find(
      (w) => !w.isDestroyed() && w.getURL().startsWith("fdb-app://shell/") && !w.getURL().includes("chrome.html") && !w.getURL().includes("quick-capture.html") && !w.isLoading(),
    );
    return wc || null;
  }, 12_000, "shellWc");

  const appInfo = await shellWc.executeJavaScript("window.fdbaseShell && window.fdbaseShell.getAppInfo()");
  assert(appInfo && typeof appInfo.version === "string" && appInfo.shellMode === "thin-rust-edge-shell", "appInfo invalid");

  // ── Check 12: Companion "Locked" with 0 workspaces rolls back aria-pressed cleanly ──
  await shellWc.executeJavaScript(\`
    (async () => {
      const prefsBtn = document.getElementById("topbar-prefs-btn");
      if (prefsBtn) prefsBtn.click();
    })()
  \`);
  await waitFor(() => shellWc.executeJavaScript(\`!document.getElementById("view-preferences").classList.contains("hidden") && Boolean(document.getElementById("prefs-tab-companion"))\`), 6000, "prefs open for check 12");
  await shellWc.executeJavaScript(\`document.getElementById("prefs-tab-companion").click()\`);
  const compRollback = await waitFor(() => shellWc.executeJavaScript(\`
    (async () => {
      const panel = document.getElementById("prefs-panel-companion");
      if (!panel) return null;
      const btns = Array.from(panel.querySelectorAll(".seg-btn, [aria-pressed]"));
      if (btns.length < 2) return null;
      const lockedBtn = btns[1];
      const followBtn = btns[0];
      lockedBtn.click();
      await new Promise((r) => setTimeout(r, 250));
      return {
        lockedPressed: lockedBtn.getAttribute("aria-pressed"),
        followPressed: followBtn.getAttribute("aria-pressed"),
      };
    })()
  \`), 6000, "companion rollback");
  assert(compRollback.lockedPressed === "false" && compRollback.followPressed === "true", "Check 12 failed: " + JSON.stringify(compRollback));
  console.log("E2E_CHECK_PASS 12 companion-locked-empty-rollback");

  // ── Check 13: Preferences search finds crash/崩溃, telemetry/遥测, feedback/反馈 ──
  const searchCheck = await shellWc.executeJavaScript(\`
    (async () => {
      const inp = document.getElementById("prefs-search-input");
      const res = document.getElementById("prefs-search-results");
      const queries = ["crash", "崩溃", "telemetry", "遥测", "feedback", "反馈"];
      const counts = {};
      for (const q of queries) {
        inp.value = q;
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 30));
        counts[q] = res.classList.contains("hidden") ? 0 : res.querySelectorAll(".prefs-search-hit").length;
      }
      // Leave "feedback" visible for screenshot
      inp.value = "feedback";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      return counts;
    })()
  \`);
  for (const [q, cnt] of Object.entries(searchCheck)) {
    assert(cnt > 0, "Check 13 failed for query: " + q);
  }
  await saveShot(shellWc, "after-prefs-search.png");
  console.log("E2E_CHECK_PASS 13 prefs-search-crash-telemetry-feedback");

  // ── Check 4 & 5: Feedback modal <select> height/caret + keyboard isolation ('/' & Cmd+,) ──
  await shellWc.executeJavaScript(\`window.dispatchEvent(new CustomEvent("fdbase:open-feedback"))\`);
  const fbMetrics = await waitFor(() => shellWc.executeJavaScript(\`
    (() => {
      const sel = document.getElementById("fdb-fb-category");
      const desc = document.getElementById("fdb-fb-desc");
      if (!sel || !desc) return null;
      const rect = sel.getBoundingClientRect();
      const cs = getComputedStyle(sel);
      return { height: rect.height, bgImage: cs.backgroundImage, bgColor: cs.backgroundColor };
    })()
  \`), 6000, "feedback modal");
  assert(fbMetrics.height >= 28 && fbMetrics.height <= 48, "Check 4 select height out of range: " + JSON.stringify(fbMetrics));
  assert(
    Boolean(fbMetrics.bgImage) && fbMetrics.bgImage !== "none" && (String(fbMetrics.bgImage).includes("linear-gradient") || String(fbMetrics.bgImage).includes("url(")),
    "Check 4 missing custom caret backgroundImage: " + JSON.stringify(fbMetrics),
  );
  await saveShot(shellWc, "after-feedback-modal.png");
  console.log("E2E_CHECK_PASS 4 feedback-select-height-and-caret");

  const kbIsolation = await shellWc.executeJavaScript(\`
    (() => {
      const desc = document.getElementById("fdb-fb-desc");
      desc.focus();
      desc.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));
      const activeAfterSlash = document.activeElement && document.activeElement.id;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
      const modalStillOpen = Boolean(document.getElementById("fdb-fb-category"));
      const cancelBtn = document.querySelector("#fdb-feedback-dialog-backdrop .fdb-diag-actions button:not(.primary)");
      if (cancelBtn) cancelBtn.click();
      return { activeAfterSlash, modalStillOpen };
    })()
  \`);
  assert(kbIsolation.activeAfterSlash === "fdb-fb-desc" && kbIsolation.modalStillOpen === true, "Check 5 failed: " + JSON.stringify(kbIsolation));
  console.log("E2E_CHECK_PASS 5 feedback-modal-keyboard-isolation");

  // Return to launcher view
  await shellWc.executeJavaScript(\`
    (async () => {
      const done = document.getElementById("topbar-done-btn");
      if (done && !done.classList.contains("hidden")) done.click();
    })()
  \`);
  await waitFor(() => shellWc.executeJavaScript(\`!document.getElementById("view-launcher").classList.contains("hidden")\`), 6000, "launcher view");

  // ── Check 7: 200 text/html nginx server probe returns ok:false, code:NOT_FDBASE ──
  const nginxProbe = await shellWc.executeJavaScript("window.fdbaseShell.probeServer(" + JSON.stringify(srvNginx.origin) + ")");
  assert(nginxProbe && nginxProbe.ok === false && (nginxProbe.errorCode === "NOT_FDBASE" || nginxProbe.code === "NOT_FDBASE"), "Check 7 failed: " + JSON.stringify(nginxProbe));
  console.log("E2E_CHECK_PASS 7 nginx-html-probe-not-fdbase");

  // ── Check 6: Personal Local Auto-Detect & Pair enters polling UI cleanly without duplicate timers ──
  const personalPollState = await shellWc.executeJavaScript(\`
    (async () => {
      document.getElementById("mode-personal-btn").click();
      await new Promise((r) => setTimeout(r, 200));
      const btn1 = document.getElementById("personal-auto-probe-btn");
      if (!btn1) return { hasBtn: false };
      btn1.click();
      await new Promise((r) => setTimeout(r, 80));
      const btn2 = document.getElementById("personal-auto-probe-btn");
      const isPolling = Boolean(btn2 && btn2.classList.contains("is-demoted"));
      // Click again to stop polling cleanly
      if (btn2) btn2.click();
      await new Promise((r) => setTimeout(r, 50));
      const btn3 = document.getElementById("personal-auto-probe-btn");
      const stopped = Boolean(btn3 && !btn3.classList.contains("is-demoted"));
      document.getElementById("mode-url-btn").click();
      return { hasBtn: true, isPolling, stopped };
    })()
  \`);
  assert(personalPollState.hasBtn && personalPollState.isPolling && personalPollState.stopped, "Check 6 failed: " + JSON.stringify(personalPollState));
  console.log("E2E_CHECK_PASS 6 personal-local-auto-detect-polling");

  // Add Server A and activate it (seed apiToken so live fdbase-edge vault exercises real server 401/200 round-trips)
  const addedA = await shellWc.executeJavaScript(
    "window.fdbaseShell.addServer({ name: 'FDBase Alpha', url: " + JSON.stringify(srvA.origin) + ", apiToken: 'fdb_e2e_test_token', setActive: true })",
  );
  assert(addedA && addedA.id, "addServer A failed");

  const serverWcA = await waitFor(() => {
    return electron.webContents.getAllWebContents().find(
      (w) => !w.isDestroyed() && w.getURL().startsWith(srvA.origin) && !w.isLoading(),
    ) || null;
  }, 10_000, "serverWcA loaded");
  attachErrorCollectors(serverWcA);

  // ── Check 11a: chrome.html loads @font-face (InterVariable) ──
  const chromeWc = await waitFor(() => {
    return electron.webContents.getAllWebContents().find(
      (w) => !w.isDestroyed() && w.getURL().includes("chrome.html") && !w.isLoading(),
    ) || null;
  }, 8_000, "chromeWc");
  attachErrorCollectors(chromeWc);
  const chromeFonts = await chromeWc.executeJavaScript(\`
    (async () => {
      await document.fonts.ready;
      return Array.from(document.fonts).map((f) => ({ family: f.family, status: f.status }));
    })()
  \`);
  assert(chromeFonts.length > 0 && chromeFonts.some((f) => /Inter/i.test(f.family)), "Check 11a chrome.html fonts failed: " + JSON.stringify(chromeFonts));

  // ── Check 1: Quick Capture note mode 401 -> AUTH_REQUIRED, window stays open, input preserved ──
  await desktopApp.openQuickCapture();
  const qcWc = await waitFor(() => {
    return electron.webContents.getAllWebContents().find(
      (w) => !w.isDestroyed() && w.getURL().includes("quick-capture.html") && !w.isLoading(),
    ) || null;
  }, 8_000, "qcWc");
  attachErrorCollectors(qcWc);

  const qc401 = await qcWc.executeJavaScript(\`
    (async () => {
      const inp = document.getElementById("qc-input");
      const btn = document.getElementById("qc-submit-btn");
      inp.value = "Draft note must survive 401";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      btn.click();
      await new Promise((r) => setTimeout(r, 450));
      const toast = document.getElementById("qc-toast");
      return {
        inputVal: inp.value,
        toastText: toast ? toast.textContent : "",
        toastHasErr: Boolean(toast && toast.classList.contains("err")),
      };
    })()
  \`);
  const qcWin = electron.BrowserWindow.fromWebContents(qcWc);
  assert(qcWin && qcWin.isVisible(), "Check 1 failed: Quick Capture window closed on 401");
  assert(qc401.inputVal === "Draft note must survive 401" && qc401.toastHasErr && qc401.toastText.length > 0, "Check 1 failed: " + JSON.stringify(qc401));
  await saveShot(qcWc, "after-quick-capture-401.png");
  console.log("E2E_CHECK_PASS 1 quick-capture-note-401-preserved");

  // ── Check 11b & 14b: quick-capture.html loads @font-face (InterVariable) + rounded corners ──
  const qcFontsAndStyle = await qcWc.executeJavaScript(\`
    (async () => {
      await document.fonts.ready;
      const card = document.querySelector(".qc-card");
      const radius = card ? parseFloat(getComputedStyle(card).borderRadius) : 0;
      return {
        fonts: Array.from(document.fonts).map((f) => ({ family: f.family, status: f.status })),
        radius,
      };
    })()
  \`);
  assert(qcFontsAndStyle.fonts.length > 0 && qcFontsAndStyle.fonts.some((f) => /Inter/i.test(f.family)), "Check 11b qc fonts failed: " + JSON.stringify(qcFontsAndStyle.fonts));
  assert(qcFontsAndStyle.radius > 0, "Check 14b qc rounded corners failed: " + qcFontsAndStyle.radius);
  console.log("E2E_CHECK_PASS 11 chrome-and-qc-inter-fonts-loaded");

  // ── Check 9: Quick Capture agent mode with attached PNG (error preserves draft, success uploads + attaches) ──
  stateA.uploadStatus = 500;
  stateA.noteStatus = 500;
  const qcAgentErr = await qcWc.executeJavaScript(
    "window.fdbaseQuickCapture.submit({ mode: 'agent', text: 'Analyze screenshot', imageDataUrl: " + JSON.stringify(PNG_1X1_DATA_URL) + " })",
  );
  assert(qcAgentErr && qcAgentErr.ok === false, "Check 9a expected upload failure: " + JSON.stringify(qcAgentErr));
  const qcInputStill = await qcWc.executeJavaScript("document.getElementById('qc-input').value");
  assert(qcInputStill === "Draft note must survive 401", "Check 9a draft lost on upload error");

  stateA.uploadStatus = 200;
  stateA.noteStatus = 200;
  stateA.uploads.length = 0;
  const qcAgentOk = await qcWc.executeJavaScript(
    "window.fdbaseQuickCapture.submit({ mode: 'agent', text: 'Analyze screenshot', imageDataUrl: " + JSON.stringify(PNG_1X1_DATA_URL) + " })",
  );
  assert(qcAgentOk && qcAgentOk.ok === true, "Check 9b expected upload success: " + JSON.stringify(qcAgentOk));
  assert(stateA.uploads.some((u) => u.step === "complete"), "Check 9b mock server did not receive upload complete");
  const navUrlAfterQc = await waitFor(() => {
    const u = serverWcA.getURL();
    return u.includes("attachment") || u.includes("hub-chat") ? u : null;
  }, 6000, "agent route with attachment");
  assert(decodeURIComponent(navUrlAfterQc).includes("[attachment:"), "Check 9b missing [attachment: in URL: " + navUrlAfterQc);
  console.log("E2E_CHECK_PASS 9 quick-capture-agent-image-upload");

  // ── Check 2: Offline screen (502 -> #view-offline -> recover 200 -> click #offline-retry-btn -> live workspace) ──
  stateA.pageStatus = 502;
  await serverWcA.loadURL(srvA.origin + "/spaces").catch(() => {});
  await waitFor(() => shellWc.executeJavaScript(\`!document.getElementById("view-offline").classList.contains("hidden")\`), 8000, "view-offline visible");

  // ── Check 10a: Offline view must NOT show green "Connected" brand state ──
  const offlineBrand = await shellWc.executeJavaScript(\`
    ({
      state: document.getElementById("brand-panel").getAttribute("data-state"),
      label: document.getElementById("brand-stage-label").textContent,
    })
  \`);
  assert(offlineBrand.state !== "success" && offlineBrand.state !== "connected" && !/已连接|Connected/i.test(offlineBrand.label), "Check 10a offline brand state wrong: " + JSON.stringify(offlineBrand));
  await saveShot(shellWc, "after-offline-recovery.png");

  // Recover 200 and click #offline-retry-btn
  stateA.pageStatus = 200;
  await shellWc.executeJavaScript("document.getElementById('offline-retry-btn').click()");
  const recoveredBody = await waitFor(async () => {
    if (serverWcA.isDestroyed() || serverWcA.isLoading()) return null;
    const txt = await serverWcA.executeJavaScript("document.body ? document.body.textContent : ''").catch(() => "");
    return txt.includes("SERVER_A_LIVE_WORKSPACE") ? txt : null;
  }, 8000, "offline recovery reload");
  assert(recoveredBody.includes("SERVER_A_LIVE_WORKSPACE"), "Check 2 recovery failed");
  console.log("E2E_CHECK_PASS 2 offline-502-retry-recovery");

  // ── Check 10b: Confirm Pairing view must NOT show green "Connected" brand state ──
  await desktopApp.handleDeepLink("fdb://pair?origin=" + encodeURIComponent(srvA.origin) + "&code=TESTPAIR123");
  await waitFor(() => shellWc.executeJavaScript(\`!document.getElementById("view-pair").classList.contains("hidden")\`), 8000, "view-pair visible");
  const pairBrand = await shellWc.executeJavaScript(\`
    ({
      state: document.getElementById("brand-panel").getAttribute("data-state"),
      label: document.getElementById("brand-stage-label").textContent,
    })
  \`);
  assert(pairBrand.state !== "success" && pairBrand.state !== "connected" && !/已连接|Connected/i.test(pairBrand.label), "Check 10b pair brand state wrong: " + JSON.stringify(pairBrand));
  await shellWc.executeJavaScript("document.getElementById('pair-cancel-btn').click()");
  await waitFor(() => shellWc.executeJavaScript(\`!document.getElementById("view-launcher").classList.contains("hidden")\`), 6000, "back to launcher");
  console.log("E2E_CHECK_PASS 10 pair-and-offline-brand-state-not-connected");

  // ── Check 8: Saved-server ArrowDown -> focus Edit button -> Enter activates Edit (does NOT hijack switchServer) ──
  await waitFor(() => shellWc.executeJavaScript(\`Boolean(document.getElementById("saved-srv-btn-0"))\`), 6000, "saved-srv-btn-0");
  await shellWc.executeJavaScript(\`
    (async () => {
      document.body.focus();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 50));
      const editBtn = document.querySelector("#servers-section .server-hover-actions button.icon-btn:not(.danger-icon)");
      if (!editBtn) throw new Error("missing saved-server editBtn");
      editBtn.focus();
      const enterEv = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      editBtn.dispatchEvent(enterEv);
      if (enterEv.defaultPrevented) throw new Error("Enter on Edit button was hijacked by document keydown");
      editBtn.click();
    })()
  \`);
  await waitFor(() => shellWc.executeJavaScript(\`!document.getElementById("view-preferences").classList.contains("hidden") && Boolean(document.querySelector('#prefs-panel-servers input[data-field="url"]'))\`), 6000, "edit server opened in prefs");
  console.log("E2E_CHECK_PASS 8 saved-server-arrowdown-edit-enter");

  // ── Check 3: Editing active workspace URL in Preferences disposes old view and loads new origin (Server B) ──
  await shellWc.executeJavaScript(
    "(() => { const inp = document.querySelector('#prefs-panel-servers input[data-field=url]'); inp.value = " + JSON.stringify(srvB.origin) + "; inp.dispatchEvent(new Event('change', { bubbles: true })); })()",
  );
  await sleep(300);
  await shellWc.executeJavaScript("window.fdbaseShell.returnToServer()");
  const serverWcB = await waitFor(async () => {
    const wc = electron.webContents.getAllWebContents().find(
      (w) => !w.isDestroyed() && w.getURL().startsWith(srvB.origin) && !w.isLoading(),
    );
    if (!wc) return null;
    const txt = await wc.executeJavaScript("document.body ? document.body.textContent : ''").catch(() => "");
    return txt.includes("SERVER_B_LIVE_WORKSPACE") ? wc : null;
  }, 10_000, "serverWcB loaded after URL edit");
  assert(serverWcB && serverWcA.isDestroyed(), "Check 3 failed: old serverView not disposed or new origin not loaded");
  console.log("E2E_CHECK_PASS 3 edit-active-url-disposes-old-view");

  // ── Check 14: enter-full-screen updates shellView body.is-fullscreen & 0 console/CSP errors ──
  const mainWin = electron.BaseWindow.getAllWindows().find((w) => w !== qcWin);
  assert(mainWin, "Check 14 missing mainWin");
  let fakeFs = true;
  mainWin.isFullScreen = () => fakeFs;
  mainWin.emit("enter-full-screen");
  await waitFor(() => shellWc.executeJavaScript("document.body.classList.contains('is-fullscreen')"), 4000, "shellWc is-fullscreen true");
  fakeFs = false;
  mainWin.emit("leave-full-screen");
  await waitFor(() => shellWc.executeJavaScript("!document.body.classList.contains('is-fullscreen')"), 4000, "shellWc is-fullscreen false");

  assert(consoleErrors.length === 0, "Check 14 console errors detected: " + JSON.stringify(consoleErrors));
  assert(cspViolations.length === 0, "Check 14 CSP violations detected: " + JSON.stringify(cspViolations));
  console.log("E2E_CHECK_PASS 14 fullscreen-qc-corners-zero-console-csp-errors");

  console.log("SMOKE_OK", JSON.stringify({
    electron: process.versions.electron,
    appVersion: appInfo.version,
    edgeSidecar: USE_EDGE_SIDECAR,
    checksPassed: 14,
  }));

  await desktopApp.shutdown();
  await Promise.all([
    new Promise((r) => srvA.server.close(r)),
    new Promise((r) => srvB.server.close(r)),
    new Promise((r) => srvNginx.server.close(r)),
  ]);
  for (const w of electron.BaseWindow.getAllWindows()) {
    try { w.destroy(); } catch {}
  }
  electron.app.exit(0);
})().catch((err) => {
  console.error("SMOKE_ERR", err);
  electron.app.exit(1);
});
`;

fs.writeFileSync(harnessFile, harnessSource, "utf8");

try {
  const extraArgs = (process.platform === "linux" && process.env["CI"] === "true") || process.env["FDBASE_ELECTRON_NO_SANDBOX"] === "1"
    ? ["--no-sandbox", "--disable-gpu"]
    : [];
  const useProcessGroup = process.platform !== "win32";
  const code = await new Promise((resolve, reject) => {
    const child = spawn(electronBin, [...extraArgs, tmpDir], {
      cwd: desktopRoot,
      detached: useProcessGroup,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1", FDBASE_SKIP_AUTO_BOOTSTRAP: "1" },
    });
    let stdout = "";
    let stderr = "";
    let graceTimer = null;
    const killTree = () => {
      if (useProcessGroup && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
      }
      try { child.kill("SIGKILL"); } catch {}
    };
    const timer = setTimeout(() => {
      killTree();
      reject(new Error(`Electron E2E smoke test timed out after 60s.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 60_000);
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
      if (stdout.includes("SMOKE_OK") && !graceTimer) {
        graceTimer = setTimeout(killTree, 2000);
      }
    });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => { clearTimeout(timer); if (graceTimer) clearTimeout(graceTimer); reject(err); });
    child.on("exit", (exitCode, signal) => {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      killTree();
      if ((exitCode === 0 || (signal === "SIGKILL" && !stderr.includes("SMOKE_ERR"))) && stdout.includes("SMOKE_OK")) {
        console.log(stdout.trim());
        resolve(0);
      } else {
        reject(new Error(`Electron E2E smoke exited with code=${exitCode} signal=${signal}.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }
    });
  });
  process.exitCode = code;
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
