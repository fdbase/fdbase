import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import {
  type FDBaseDesktopBridge,
  formatDesktopPathTail,
  generateDesktopNodeSlug,
  getDesktopBridge,
  hasDesktopMethod,
  isFDBaseDesktop,
  isMacDesktop,
  needsMacTrafficLightInset,
  shouldSkipMirroredLocalSseEvent,
} from "../lib/desktop-bridge.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const originalWindow = globalThis.window;
const originalFetch = globalThis.fetch;

function restoreGlobals() {
  if (originalWindow === undefined) {
    delete (globalThis as Record<string, unknown>).window;
  } else {
    globalThis.window = originalWindow;
  }
  globalThis.fetch = originalFetch;
}

function makeMockDesktopBridge(): FDBaseDesktopBridge {
  return {
    getAppInfo: async () => ({
      version: "0.2.0",
      platform: "darwin",
      arch: "arm64",
      shellMode: "hardened-light-shell",
      hostname: "MacBook-Pro.local",
      deviceId: "a1b2c3d4e5f6",
      serverId: "srv-1",
      serverAlias: "Work Prod",
      serverOrigin: "https://fdbase.example.com",
      trustLevel: "standard",
    }),
    getActiveServer: async () => ({
      id: "srv-1",
      name: "Prod FDBase",
      alias: "Work Prod",
      url: "https://fdbase.example.com",
      trustLevel: "standard",
    }),
    openServerLauncher: async () => {},
    openDesktopPreferences: async () => {},
    startOIDCLogin: async () => ({ ok: true }),
    cancelOIDCLogin: async () => true,
    redeemManualOidcCode: async () => ({ ok: true }),
    bindServerVfsToken: async () => ({ ok: true, serverId: "srv-1", hasToken: true }),
    onLocalRunSyncStatus: () => () => {},
    discoverLocalIntelligence: async () => ({
      discovered_at: "2026-01-01T00:00:00Z",
      installed_agents: [],
      cli_agents: [],
      local_models: [],
    }),
    listAllowedRoots: async () => ({ allowedRoots: [], count: 0, failClosed: true }),
    selectAllowedRoot: async () => ({
      canceled: true,
      snapshot: { allowedRoots: [], count: 0, failClosed: true },
    }),
    removeAllowedRoot: async () => ({ allowedRoots: [], count: 0, failClosed: true }),
    getLocalCapabilities: async () => ({
      localFiles: false,
      browserAutomation: false,
      localCliAgents: true,
      localModelBridge: false,
    }),
    setLocalCapabilities: async (patch) => ({
      localFiles: Boolean(patch.localFiles),
      browserAutomation: Boolean(patch.browserAutomation),
      localCliAgents: Boolean(patch.localCliAgents),
      localModelBridge: Boolean(patch.localModelBridge),
    }),
    bindNodeCredentials: async ({ slug }) => ({
      bound: true,
      serverId: "srv-1",
      nodeSlug: slug,
      wsState: "connected",
    }),
    getNodeBindingStatus: async () => ({
      bound: false,
      serverId: "srv-1",
      wsState: "disconnected",
    }),
    getComputeNodeStatus: async () => ({
      state: "stopped",
      enabled: false,
      status: "offline",
      maxSlots: 4,
      activeSlots: 0,
    }),
    setComputeNodeEnabled: async (enabled) => ({
      state: enabled ? "running" : "stopped",
      enabled,
      status: enabled ? "online" : "offline",
      maxSlots: 4,
      activeSlots: 0,
    }),
    onComputeNodeState: () => () => {},
    startLocalRun: async (input) => ({
      runId: input.runId,
      engine: input.engine,
      cwd: input.cwd ?? "/tmp",
      started: true,
    }),
    steerLocalRun: async () => {},
    cancelLocalRun: async () => true,
    respondLocalPermission: async () => {},
    onLocalRunEvent: () => () => {},
    getCompanionStatus: async () => ({
      activeServerUrl: "https://fdbase.example.com",
      activeServerName: "Prod FDBase",
      targets: [],
    }),
    syncCompanion: async () => ({ ok: true, targets: [] }),
    unsyncCompanion: async () => ({ ok: true, targets: [] }),
    openExternal: async () => true,
  };
}

describe("desktop-bridge browser degradation & desktop detection", () => {
  afterEach(() => {
    restoreGlobals();
  });

  it("degrades safely with zero errors when window or window.fdbaseDesktop is absent", () => {
    delete (globalThis as Record<string, unknown>).window;
    assert.equal(getDesktopBridge(), null);
    assert.equal(isFDBaseDesktop(), false);
    assert.equal(isMacDesktop(), false);
    assert.equal(isMacDesktop("darwin"), false);
    assert.equal(hasDesktopMethod("openServerLauncher"), false);

    (globalThis as unknown as { window: Record<string, unknown> }).window = {};
    assert.equal(getDesktopBridge(), null);
    assert.equal(isFDBaseDesktop(), false);
    assert.equal(hasDesktopMethod("startLocalRun"), false);
  });

  it("detects window.fdbaseDesktop, platform, and all 20 required bridge methods", () => {
    const bridge = makeMockDesktopBridge();
    (globalThis as unknown as { window: { fdbaseDesktop?: FDBaseDesktopBridge } }).window = {
      fdbaseDesktop: bridge,
    };

    assert.equal(isFDBaseDesktop(), true);
    assert.equal(getDesktopBridge(), bridge);
    assert.equal(isMacDesktop("darwin"), true);
    assert.equal(isMacDesktop("linux"), false);
    assert.equal(isMacDesktop("win32"), false);
    assert.equal(needsMacTrafficLightInset("darwin", false, false), true);
    assert.equal(needsMacTrafficLightInset("darwin", true, false), false);
    assert.equal(needsMacTrafficLightInset("darwin", false, true), false);
    assert.equal(hasDesktopMethod("cancelOIDCLogin"), true);
    assert.equal(hasDesktopMethod("bindServerVfsToken"), true);

    const requiredMethods: ReadonlyArray<keyof FDBaseDesktopBridge> = [
      "getAppInfo",
      "getActiveServer",
      "openServerLauncher",
      "discoverLocalIntelligence",
      "listAllowedRoots",
      "selectAllowedRoot",
      "removeAllowedRoot",
      "getLocalCapabilities",
      "setLocalCapabilities",
      "bindNodeCredentials",
      "getNodeBindingStatus",
      "startLocalRun",
      "steerLocalRun",
      "cancelLocalRun",
      "respondLocalPermission",
      "onLocalRunEvent",
      "getCompanionStatus",
      "syncCompanion",
      "unsyncCompanion",
      "openExternal",
    ];
    for (const method of requiredMethods) {
      assert.equal(hasDesktopMethod(method), true, `Expected desktop method ${method}`);
    }
  });

  it("generates sanitized desktop node slugs (with deterministic deviceId suffix) and compact path tails", () => {
    const slug = generateDesktopNodeSlug("Alice's MacBook Pro.local");
    assert.match(slug, /^desk-alice-s-macbook-pro-[0-9a-f]{6}$/);

    const stableSlug = generateDesktopNodeSlug("Office-MBP", "A1B2C3-9988");
    assert.equal(stableSlug, "desk-office-mbp-a1b2c3");

    assert.equal(formatDesktopPathTail("/Users/alice/code/FDBase/"), "FDBase");
    assert.equal(formatDesktopPathTail("C:\\Users\\alice\\repo\\"), "repo");
    assert.equal(formatDesktopPathTail("/"), "/");
  });

  it("enforces zero-trust invariant: desktop-bridge.ts never exposes addAllowedRoot or base64 spoolMeetingAudio", () => {
    const bridgePath = path.resolve(__dirname, "../lib/desktop-bridge.ts");
    const src = fs.readFileSync(bridgePath, "utf8");
    assert.equal(/\baddAllowedRoot\b/.test(src), false);
    assert.equal(/\bspoolMeetingAudio\b/.test(src), false);
    assert.match(src, /\bselectAllowedRoot\b/);
    assert.match(src, /\bstartNativeRecording\b/);
    assert.match(src, /\bstopNativeRecording\b/);
    assert.match(src, /\bonRecordingLevel\b/);
    assert.match(src, /\bstartOIDCLogin\b/);
    assert.match(src, /\bcancelOIDCLogin\b/);
    assert.match(src, /\bredeemManualOidcCode\b/);
    assert.match(src, /\bbindServerVfsToken\b/);
    assert.match(src, /\bopenDesktopPreferences\b/);
    assert.match(src, /\bonLocalRunSyncStatus\b/);
    assert.match(src, /\bgetComputeNodeStatus\b/);
    assert.match(src, /\bsetComputeNodeEnabled\b/);
    assert.match(src, /\bonComputeNodeState\b/);
    assert.match(src, /\btokenId\b/);
  });

  it("keeps desktop-bridge.ts strictly <= 3 KB gzip", () => {
    const bridgePath = path.resolve(__dirname, "../lib/desktop-bridge.ts");
    const raw = fs.readFileSync(bridgePath);
    const gzBytes = gzipSync(raw).byteLength;
    assert.ok(gzBytes <= 3072, `desktop-bridge.ts gzip size ${gzBytes}B exceeded 3072B budget`);
  });

  it("skips mirrored SSE streaming deltas for active local runs while preserving abort/terminal events", () => {
    const active = { runId: "run-1", conversationId: "conv-1", settled: false };
    assert.equal(
      shouldSkipMirroredLocalSseEvent(active, "conv-1", "text_delta", { run_id: "run-1" }),
      true,
    );
    assert.equal(shouldSkipMirroredLocalSseEvent(active, "conv-1", "tool_start", {}), true);
    assert.equal(
      shouldSkipMirroredLocalSseEvent(active, "conv-1", "thinking_delta", { runId: "run-1" }),
      true,
    );
    assert.equal(
      shouldSkipMirroredLocalSseEvent(active, "conv-1", "text_delta", { run_id: "run-other" }),
      false,
    );
    assert.equal(
      shouldSkipMirroredLocalSseEvent(active, "conv-2", "text_delta", { run_id: "run-1" }),
      false,
    );
    assert.equal(
      shouldSkipMirroredLocalSseEvent({ ...active, settled: true }, "conv-1", "text_delta", {
        run_id: "run-1",
      }),
      false,
    );
    assert.equal(
      shouldSkipMirroredLocalSseEvent(active, "conv-1", "run.aborted", { run_id: "run-1" }),
      false,
    );
    assert.equal(
      shouldSkipMirroredLocalSseEvent(active, "conv-1", "kill_switch", { run_id: "run-1" }),
      false,
    );
    assert.equal(
      shouldSkipMirroredLocalSseEvent(active, "conv-1", "run.completed", { run_id: "run-1" }),
      false,
    );
  });
});

describe("desktop local execution & external run sync API contract", () => {
  afterEach(() => {
    restoreGlobals();
  });

  it("enforces same-origin and active-view alignment before binding Desktop VFS tokens (P0-1)", async () => {
    const { canBindDesktopVfsTokenForView, isDesktopOriginAligned } =
      await import("../shell/app-shell-utils.ts");
    const originA = ["http:", "//127.0.0.1:8080"].join("");
    const originB = ["http:", "//127.0.0.1:9090"].join("");

    assert.equal(isDesktopOriginAligned(originA, `${originA}/spaces`), true);
    assert.equal(isDesktopOriginAligned(originA, originB), false);
    assert.equal(isDesktopOriginAligned("null", originA), false);
    assert.equal(isDesktopOriginAligned("data:text/html,hi", "data:text/html,hi"), false);

    // Direct LoginView token bind: allows matching view serverMeta even if user switched foreground tab
    assert.equal(
      canBindDesktopVfsTokenForView({
        windowOrigin: originA,
        serverMeta: { serverId: "srv-a", serverOrigin: originA },
        activeServer: { id: "srv-b", url: originB, hasToken: false },
      }),
      true,
    );

    // Direct LoginView token bind: rejects cross-origin mismatch on serverMeta
    assert.equal(
      canBindDesktopVfsTokenForView({
        windowOrigin: originB,
        serverMeta: { serverId: "srv-a", serverOrigin: originA },
      }),
      false,
    );

    // Post-login fallback PAT minting (requireUnboundActiveServer): blocks background tab when foreground activeServer differs
    assert.equal(
      canBindDesktopVfsTokenForView({
        windowOrigin: originA,
        serverMeta: { serverId: "srv-a", serverOrigin: originA },
        activeServer: { id: "srv-b", url: originB, hasToken: false },
        requireUnboundActiveServer: true,
      }),
      false,
    );

    // Post-login fallback PAT minting: blocks when activeServer already has a VFS token
    assert.equal(
      canBindDesktopVfsTokenForView({
        windowOrigin: originA,
        serverMeta: { serverId: "srv-a", serverOrigin: originA },
        activeServer: { id: "srv-a", url: originA, hasToken: true },
        requireUnboundActiveServer: true,
      }),
      false,
    );

    // Post-login fallback PAT minting: allows when windowOrigin, serverMeta, and unbound activeServer all match
    assert.equal(
      canBindDesktopVfsTokenForView({
        windowOrigin: originA,
        serverMeta: { serverId: "srv-a", serverOrigin: originA },
        activeServer: { id: "srv-a", url: originA, hasToken: false },
        requireUnboundActiveServer: true,
      }),
      true,
    );
  });
});
