import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { ApiError, api } from "../api.ts";
import {
  type FDBaseDesktopBridge,
  formatDesktopPathTail,
  generateDesktopNodeSlug,
  getDesktopBridge,
  hasDesktopMethod,
  isFDBaseDesktop,
  isMacDesktop,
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
    redeemManualOidcCode: async () => ({ ok: true }),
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
    assert.match(src, /\bredeemManualOidcCode\b/);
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

  it("forwards execution_locality, billing_mode, work_dir, engine, and compute_node_slug on sendConversationMessage", async () => {
    const calls: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      calls.push({ url, method: init?.method, body });
      return new Response(
        JSON.stringify({
          run: {
            id: "run-local-1",
            status: "running",
            execution_locality: "desktop_local",
            billing_mode: "byos_subscription",
            runner_meta: { lease_epoch: 1 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const res = await api.sendConversationMessage("conv-42", {
      content: "Refactor parser",
      mode: "execute",
      engine: "codex",
      execution_locality: "desktop_local",
      billing_mode: "byos_subscription",
      work_dir: "/Users/dev/FDBase",
      compute_node_slug: "desk-mbp-1a2b3c",
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/v1/conversations/conv-42/messages");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].body?.execution_locality, "desktop_local");
    assert.equal(calls[0].body?.billing_mode, "byos_subscription");
    assert.equal(calls[0].body?.engine, "codex");
    assert.equal(calls[0].body?.work_dir, "/Users/dev/FDBase");
    assert.equal(calls[0].body?.compute_node_slug, "desk-mbp-1a2b3c");
    assert.equal(res.run?.id, "run-local-1");
    assert.equal(res.run?.runner_meta?.lease_epoch, 1);
  });

  it("posts idempotent checkpoint & final payloads to syncExternalRun and surfaces 409 ERR_LEASE_STALE", async () => {
    const calls: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];
    let reqCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      reqCount += 1;
      const url = typeof input === "string" ? input : input.toString();
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      calls.push({ url, method: init?.method, body });
      if (reqCount === 2) {
        return new Response(
          JSON.stringify({ ok: false, code: "ERR_LEASE_STALE", message: "lease expired" }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          run: { id: "run-local-1", status: "completed" },
          deduplicated: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const synced = await api.syncExternalRun("conv-42", "run-local-1", {
      lease_epoch: 1,
      phase: "final",
      status: "completed",
      content_md: "Done.",
      content_json: { thinking: "checked AST" },
      external_message_id: "local-msg-run-local-1",
      external_session_id: "sess-codex-9",
      billing_mode: "byos_subscription",
    });

    assert.equal(calls[0].url, "/api/v1/conversations/conv-42/runs/run-local-1/sync");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].body?.lease_epoch, 1);
    assert.equal(calls[0].body?.phase, "final");
    assert.equal(calls[0].body?.external_message_id, "local-msg-run-local-1");
    assert.equal(synced.run?.status, "completed");

    await assert.rejects(
      () =>
        api.syncExternalRun("conv-42", "run-local-1", {
          lease_epoch: 1,
          phase: "checkpoint",
          status: "running",
          content_md: "stale",
        }),
      (err: unknown) =>
        err instanceof ApiError && err.status === 409 && err.code === "ERR_LEASE_STALE",
    );
  });
});
