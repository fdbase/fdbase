import assert from "node:assert/strict";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";

import { shellApi } from "../api/shell.ts";
import {
  DEFAULT_BRAND,
  getInitialBrand,
  mergeBrandConfig,
  normalizeAppLocale,
  resolveBrandCopy,
  syncDocumentBrand,
} from "../lib/brand.ts";
import {
  ApiError,
  clearEtagCache,
  createAbortRegistry,
  extractErrorMessage,
  isAbortError,
  requestJSON,
  unwrapItems,
} from "../lib/http.ts";
import {
  classifyHumanError,
  deriveSafeSlug,
  extractTechnicalDetail,
  formatHumanError,
  isConflictError,
  parseHumaValidationIssue,
} from "../lib/human-error.ts";
import { en as enMessages } from "../lib/locales/en.ts";
import type { TranslationKey } from "../lib/locales/zh-CN.ts";
import {
  buildFdbUri,
  fdbUriToHashRoute,
  formatFdbUriLabel,
  parseFdbUri,
  parseHashRoute,
  serializeHashRoute,
} from "../lib/navigation.ts";
import { subscribeAuthRevoked } from "../lib/sse-leader.ts";
import {
  buildFallbackUpgradeCommands,
  computeClusterParity,
  drainSSEBuffer,
  formatShortCommit,
  getClusterNodes,
  isUpdaterAvailable,
  shouldShowL0UpdateDot,
  shouldShowL2SecurityBanner,
} from "../lib/system-update.ts";
import {
  ensureBuiltinShellPlugins,
  registerBuiltinShellPlugins,
  resolveSlotLabel,
} from "../shell/builtin-plugins.ts";
import {
  IFRAME_RPC_CHANNEL,
  IFRAME_SANDBOX_ATTR,
  createIframeRpcChannelHost,
  dispatchIframeRpcMessage,
  dispatchIframeRpcPortMessage,
  isSafeFdbNavigateUri,
  resolveIframeExpectedOrigin,
  validateIframeEntryUrl,
} from "../shell/iframe-security.ts";
import { ShellPluginRegistry, type ShellViewRenderContext } from "../shell/plugin-registry.ts";
import { loadTrustedEsmPlugin, toTrustedEsmPluginDescriptor } from "../shell/trusted-esm-loader.ts";
import type { SpaceSummary, SystemUpdateStatus } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearEtagCache();
});

function makeEnTranslator() {
  return (key: TranslationKey, vars?: Record<string, string | number>): string => {
    let text = (enMessages as Record<string, string>)[key] ?? key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  };
}

function makeMockViewContext(overrides: Partial<ShellViewRenderContext> = {}): {
  ctx: ShellViewRenderContext;
  calls: Array<{ fn: string; args: unknown[] }>;
} {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const space: SpaceSummary = {
    id: "sp-1",
    slug: "sales",
    name: "Sales Vault",
    kind: "department",
    description: "Sales docs",
    mount_path: "/spaces/sales",
    created_at: "2026-01-01T00:00:00Z",
  };
  const ctx: ShellViewRenderContext = {
    activeNav: "hub",
    spaces: [space],
    currentSpace: space,
    selectedSpaceSlug: "sales",
    workspaceLoaded: true,
    apiError: null,
    auth: {
      user: {
        id: "u-1",
        username: "admin",
        display_name: "Admin",
        role: "owner",
        must_change_password: false,
      },
      org: {
        id: "org-1",
        name: "Acme",
        base_currency: "EUR",
      },
    } as ShellViewRenderContext["auth"],
    authDisabled: false,
    canReadSystemInfo: true,
    sysInfo: null,
    updateStatus: {
      current_version: "0.3.0",
      latest_version: "0.3.1",
      update_available: true,
      urgency: "routine",
      banner_visible: true,
    } as SystemUpdateStatus,
    demoMode: false,
    vaultTargetFile: "docs/readme.md",
    routeTargetId: "target-1",
    routeSubTarget: "rec-9",
    routeQuery: { prompt: "Summarize", project: "prj-7", tab: "git", t: "01:30" },
    newChatCounter: 2,
    setSelectedSpaceSlug: (slug) => calls.push({ fn: "setSelectedSpaceSlug", args: [slug] }),
    setVaultTargetFile: (p) => calls.push({ fn: "setVaultTargetFile", args: [p] }),
    setRouteTargetId: (id) => calls.push({ fn: "setRouteTargetId", args: [id] }),
    setRouteQuery: (q) => calls.push({ fn: "setRouteQuery", args: [q] }),
    setUpdateStatus: (st) => calls.push({ fn: "setUpdateStatus", args: [st] }),
    navigateTo: (nav, opts) => calls.push({ fn: "navigateTo", args: [nav, opts] }),
    syncHash: (route, opts) => calls.push({ fn: "syncHash", args: [route, opts] }),
    onNavigateUri: (uri) => calls.push({ fn: "onNavigateUri", args: [uri] }),
    onAuthRevoked: () => calls.push({ fn: "onAuthRevoked", args: [] }),
    onRefreshPendingApprovals: () => calls.push({ fn: "onRefreshPendingApprovals", args: [] }),
    onRefreshWorkspace: async () => {
      calls.push({ fn: "onRefreshWorkspace", args: [] });
    },
    onWorkspaceChanged: () => calls.push({ fn: "onWorkspaceChanged", args: [] }),
    onOpenCreateSpace: () => calls.push({ fn: "onOpenCreateSpace", args: [] }),
    onSettingsSignOut: () => calls.push({ fn: "onSettingsSignOut", args: [] }),
    onProvidersChanged: (n) => calls.push({ fn: "onProvidersChanged", args: [n] }),
    onOrgUpdated: (o) => calls.push({ fn: "onOrgUpdated", args: [o] }),
    onUserUpdated: (u) => calls.push({ fn: "onUserUpdated", args: [u] }),
    ...overrides,
  };
  return { ctx, calls };
}

describe("Web Layer 1 iframe-security.ts edge cases", () => {
  it("rejects non-strings, whitespace/control chars, backslashes, encoded traversal, dot segments, credentialed HTTPS, and invalid allowlist entries", () => {
    assert.equal(validateIframeEntryUrl(null), null);
    assert.equal(validateIframeEntryUrl(undefined), null);
    assert.equal(validateIframeEntryUrl(" /apps/crm/"), null);
    assert.equal(validateIframeEntryUrl("/apps/crm/\n"), null);
    assert.equal(validateIframeEntryUrl("/apps/crm/\x7f"), null);
    assert.equal(validateIframeEntryUrl("/apps/crm/\x85"), null);
    assert.equal(validateIframeEntryUrl("/apps/crm\\index.html"), null);
    assert.equal(validateIframeEntryUrl("/apps/crm/%5csecret"), null);
    assert.equal(validateIframeEntryUrl("/apps/crm/%00.html"), null);
    assert.equal(validateIframeEntryUrl("/apps/./crm/index.html"), null);
    assert.equal(validateIframeEntryUrl("/apps/crm/?q=1#top"), "/apps/crm/?q=1#top");
    assert.equal(
      validateIframeEntryUrl("https://user:pass@trusted.example/app/", ["https://trusted.example"]),
      null,
    );
    assert.equal(validateIframeEntryUrl("not a url at all", ["https://trusted.example"]), null);
    // Skips invalid or non-HTTPS/credentialed allowlist entries safely and matches valid one
    assert.equal(
      validateIframeEntryUrl("https://trusted.example/app/", [
        ":::not-a-url:::",
        "http://trusted.example",
        "https://user:pw@trusted.example",
        "  https://trusted.example/ignored-path  ",
      ]),
      "https://trusted.example/app/",
    );
  });

  it("resolves expected origin for relative and absolute validated URLs and fails closed on invalid origins", () => {
    assert.equal(
      resolveIframeExpectedOrigin("/apps/crm/index.html", "https://box.example.com/spaces/sales"),
      "https://box.example.com",
    );
    assert.equal(resolveIframeExpectedOrigin("/apps/crm/index.html", undefined), null);
    assert.equal(resolveIframeExpectedOrigin("/apps/crm/index.html", "null"), null);
    assert.equal(resolveIframeExpectedOrigin("/apps/crm/index.html", "not-a-valid-origin"), null);
    assert.equal(
      resolveIframeExpectedOrigin("https://partner.example:8443/embed/index.html"),
      "https://partner.example:8443",
    );
    assert.equal(resolveIframeExpectedOrigin("not-a-url"), null);
  });

  it("handles all dispatchIframeRpcMessage branches: origin validation, envelope checks, ping, get_context, navigate_uri, unsupported method, and detached iframe", () => {
    const replies: Array<{ payload: unknown; targetOrigin: string }> = [];
    const iframeWindow = {
      postMessage(payload: unknown, targetOrigin: string) {
        replies.push({ payload, targetOrigin });
      },
    } as unknown as Window;

    const baseOpts = {
      iframeWindow,
      expectedOrigin: "https://app.fdbase.example",
      locale: "zh-CN",
      spaceSlug: "sales",
    };

    // Null iframeWindow -> source_mismatch
    assert.deepEqual(
      dispatchIframeRpcMessage(
        { origin: "null", source: iframeWindow, data: {} },
        { ...baseOpts, iframeWindow: null },
      ),
      { accepted: false, reason: "source_mismatch" },
    );

    // Empty or wildcard origin -> invalid_origin
    assert.deepEqual(
      dispatchIframeRpcMessage({ origin: "", source: iframeWindow, data: {} }, baseOpts),
      { accepted: false, reason: "invalid_origin" },
    );
    assert.deepEqual(
      dispatchIframeRpcMessage({ origin: "*", source: iframeWindow, data: {} }, baseOpts),
      { accepted: false, reason: "invalid_origin" },
    );

    // Non-opaque origin when expectedOrigin is null -> origin_mismatch
    assert.deepEqual(
      dispatchIframeRpcMessage(
        { origin: "https://app.fdbase.example", source: iframeWindow, data: {} },
        { ...baseOpts, expectedOrigin: null },
      ),
      { accepted: false, reason: "origin_mismatch" },
    );

    // Ambient opaque origin "null" on window.message -> opaque_origin_rejected
    assert.deepEqual(
      dispatchIframeRpcMessage(
        {
          origin: "null",
          source: iframeWindow,
          data: { channel: IFRAME_RPC_CHANNEL, version: 1, id: "n-1", method: "ping" },
        },
        baseOpts,
      ),
      { accepted: false, reason: "opaque_origin_rejected" },
    );

    // Invalid payload (null / primitive / array)
    for (const badData of [null, "hello", 42, [1, 2]]) {
      assert.deepEqual(
        dispatchIframeRpcMessage(
          { origin: "https://app.fdbase.example", source: iframeWindow, data: badData },
          baseOpts,
        ),
        { accepted: false, reason: "invalid_payload" },
      );
    }

    // Invalid envelope (wrong channel, wrong version, non-string method)
    for (const badEnv of [
      { channel: "other", version: 1, method: "ping" },
      { channel: IFRAME_RPC_CHANNEL, version: 2, method: "ping" },
      { channel: IFRAME_RPC_CHANNEL, version: 1, method: 123 },
    ]) {
      assert.deepEqual(
        dispatchIframeRpcMessage(
          { origin: "https://app.fdbase.example", source: iframeWindow, data: badEnv },
          baseOpts,
        ),
        { accepted: false, reason: "invalid_envelope" },
      );
    }

    // Matching non-opaque origin pins replyTargetOrigin to exact origin (NOT "*")
    replies.length = 0;
    assert.deepEqual(
      dispatchIframeRpcMessage(
        {
          origin: "https://app.fdbase.example",
          source: iframeWindow,
          data: { channel: IFRAME_RPC_CHANNEL, version: 1, id: 7, method: "ping" },
        },
        baseOpts,
      ),
      { accepted: true },
    );
    assert.equal(replies.length, 1);
    assert.equal(replies[0]?.targetOrigin, "https://app.fdbase.example");
    assert.deepEqual(replies[0]?.payload, {
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: 7,
      ok: true,
      result: { pong: true },
    });

    // get_context with explicit values and with defaults over bound MessagePort
    const portReplies: unknown[] = [];
    const mockPort = {
      postMessage(payload: unknown) {
        portReplies.push(payload);
      },
    };
    assert.deepEqual(
      dispatchIframeRpcPortMessage(
        { channel: IFRAME_RPC_CHANNEL, version: 1, id: "ctx-1", method: "get_context" },
        mockPort,
        baseOpts,
      ),
      { accepted: true },
    );
    assert.deepEqual((portReplies[0] as { result?: unknown } | undefined)?.result, {
      locale: "zh-CN",
      spaceSlug: "sales",
    });

    portReplies.length = 0;
    dispatchIframeRpcPortMessage(
      { channel: IFRAME_RPC_CHANNEL, version: 1, id: "ctx-2", method: "get_context" },
      mockPort,
      {},
    );
    assert.deepEqual((portReplies[0] as { result?: unknown } | undefined)?.result, {
      locale: "en",
      spaceSlug: "",
    });

    // Detached port returns port_detached
    assert.deepEqual(
      dispatchIframeRpcPortMessage(
        { channel: IFRAME_RPC_CHANNEL, version: 1, id: "d-1", method: "ping" },
        null,
        {},
      ),
      { accepted: false, reason: "port_detached" },
    );

    // navigate_uri rejects array params, control chars/spaces, and non-fdb URIs
    portReplies.length = 0;
    for (const badParams of [[], null, { uri: "fdb://sales/vfs/file/a b" }, { uri: "https://x" }]) {
      assert.deepEqual(
        dispatchIframeRpcPortMessage(
          {
            channel: IFRAME_RPC_CHANNEL,
            version: 1,
            id: "nav-bad",
            method: "navigate_uri",
            params: badParams,
          },
          mockPort,
          baseOpts,
        ),
        { accepted: false, reason: "invalid_uri" },
      );
    }
    assert.equal(portReplies.length, 4);
    assert.equal(
      (portReplies[0] as unknown as { error?: string } | undefined)?.error,
      "INVALID_URI",
    );

    // Unsupported method replies UNSUPPORTED_METHOD
    portReplies.length = 0;
    assert.deepEqual(
      dispatchIframeRpcPortMessage(
        { channel: IFRAME_RPC_CHANNEL, version: 1, id: "u-1", method: "exec_shell" },
        mockPort,
        baseOpts,
      ),
      { accepted: false, reason: "unsupported_method" },
    );
    assert.deepEqual(portReplies[0], {
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "u-1",
      ok: false,
      error: "UNSUPPORTED_METHOD",
    });

    // Missing id skips postMessage reply cleanly
    portReplies.length = 0;
    assert.deepEqual(
      dispatchIframeRpcPortMessage(
        { channel: IFRAME_RPC_CHANNEL, version: 1, method: "ping" },
        mockPort,
        baseOpts,
      ),
      { accepted: true },
    );
    assert.equal(portReplies.length, 0);

    // Detached iframe / throwing port does not crash dispatcher
    const throwingWindow = {
      postMessage() {
        throw new Error("detached");
      },
    } as unknown as Window;
    assert.deepEqual(
      dispatchIframeRpcMessage(
        {
          origin: "https://app.fdbase.example",
          source: throwingWindow,
          data: { channel: IFRAME_RPC_CHANNEL, version: 1, id: "det-1", method: "ping" },
        },
        { iframeWindow: throwingWindow, expectedOrigin: "https://app.fdbase.example" },
      ),
      { accepted: true },
    );

    // createIframeRpcChannelHost handles null window & throwing handshake postMessage safely
    const failingHost = createIframeRpcChannelHost({ getContext: () => ({}) });
    assert.equal(failingHost.handleIframeLoad(null), false);
    assert.equal(failingHost.getState(), "pending");
    assert.equal(failingHost.handleIframeLoad(throwingWindow), false);
    assert.equal(failingHost.getState(), "closed");
    assert.equal(isSafeFdbNavigateUri("fdb://sales/vfs/file/spec.md"), true);
  });
});

describe("Web Layer 1 ShellPluginRegistry & builtin-plugins edge cases", () => {
  it("supports array capabilities, hot-reload manifest transitions without leaking stale capabilities, and remote+builtin dedup merge", () => {
    const registry = new ShellPluginRegistry();
    const disposeBuiltins = registerBuiltinShellPlugins(registry, { connectNavigation: false });

    // Subscriber errors are isolated so healthy subscribers still fire
    let healthyEvents = 0;
    const unsubBad = registry.subscribe(() => {
      throw new Error("boom");
    });
    const unsubGood = registry.subscribe(() => {
      healthyEvents += 1;
    });
    const unsubBadDrawer = registry.subscribeDrawer(() => {
      throw new Error("drawer boom");
    });

    try {
      // Base capabilities via array form
      registry.applyCapabilities(["fts", "  native_tools  ", ""]);
      assert.equal(registry.getCapabilitiesSnapshot().capabilities.fts, true);
      assert.equal(registry.getCapabilitiesSnapshot().capabilities.native_tools, true);

      // Step 1: Enterprise manifest enables ext-refinery (via ext.capabilities) and remote nav override
      registry.applyUIManifest({
        profile: "enterprise",
        capabilities: { rag_pgvector: true },
        extensions: [
          { slug: "ext-refinery", enabled: true, capabilities: ["refinery", "custom_cap"] },
          { slug: "ext-rag-pgvector", enabled: true },
          { slug: "mod-projects", enabled: true },
          { slug: "mod-meetings", enabled: false },
        ],
        slots: [
          {
            id: "remote-projects-nav",
            slot: "nav.workspace",
            nav_key: "projects",
            title: "Remote Projects",
            title_zh: "远程项目",
            entry_url: "/apps/projects/",
            meta: { remoteFlag: true },
          },
          {
            id: "remote-crm-nav",
            slot: "nav.workspace",
            nav_key: "crm",
            title: "CRM",
            title_zh: "客户管理",
            render_tier: "l2_iframe",
            entry_url: "/apps/crm/index.html",
            order: 5,
          },
          {
            id: "ignored-unknown-slot",
            slot: "not.a.real.slot",
          },
          {
            id: "ops-kreuzberg",
            slot: "settings.opsSection",
            capability: "refinery",
          },
        ],
      });

      const entSnap = registry.getCapabilitiesSnapshot();
      assert.equal(entSnap.refineryEnabled, true);
      assert.equal(entSnap.ragChunksEnabled, true);
      assert.equal(entSnap.capabilities.custom_cap, true);
      assert.equal(entSnap.isNavEnabled("crm"), true);
      assert.equal(entSnap.isNavEnabled("projects"), true);
      assert.equal(entSnap.isNavEnabled("meetings"), false);
      // Core L1 navs remain enabled even when manifest declares explicit nav slots
      assert.equal(entSnap.isNavEnabled("approvals"), true);
      assert.equal(entSnap.isNavEnabled("dashboard"), true);
      assert.equal(entSnap.isNavEnabled("settings"), true);

      // Deduplication: when manifest:remote registers before builtin (lower order=100 vs 30),
      // let's also test reverse order by registering a remote slot with lower order than builtin
      const r2 = new ShellPluginRegistry();
      r2.applyUIManifest({
        profile: "enterprise",
        extensions: [{ slug: "mod-projects", enabled: true }],
        slots: [
          {
            id: "remote-proj",
            slot: "nav.workspace",
            nav_key: "projects",
            order: 1,
            title: "Remote Title",
            title_zh: "远程标题",
            entry_url: "/apps/proj/",
            meta: { source: "remote", keep: 1 },
          },
          {
            id: "no-nav-key-slot",
            slot: "nav.workspace",
            order: 2,
          },
        ],
      });
      const localCtx = r2.createPluginContext("builtin:local-proj");
      localCtx.registerSlot({
        id: "builtin-proj",
        slot: "nav.workspace",
        navKey: "projects",
        order: 30,
        meta: { local: true },
      });
      const merged = r2.getVisibleSlots("nav.workspace");
      const proj = merged.find((s) => s.navKey === "projects");
      assert.equal(proj?.pluginId, "builtin:local-proj");
      assert.equal(proj?.title, "Remote Title");
      assert.equal(proj?.titleZh, "远程标题");
      assert.equal(proj?.entryUrl, "/apps/proj/");
      assert.deepEqual(proj?.meta, { source: "remote", keep: 1, local: true });
      localCtx.dispose();

      // Step 2 (Bug-fix regression): Hot-reload to bare-kernel minimal manifest MUST NOT leak old enterprise capabilities!
      registry.applyUIManifest({
        profile: "minimal",
        capabilities: { fts: true },
        extensions: [],
        slots: [],
      });
      const minSnap = registry.getCapabilitiesSnapshot();
      assert.equal(
        minSnap.refineryEnabled,
        false,
        "Stale refinery capability must not leak across manifest reload",
      );
      assert.equal(
        minSnap.ragChunksEnabled,
        false,
        "Stale rag_pgvector capability must not leak across manifest reload",
      );
      assert.equal(minSnap.capabilities.custom_cap, undefined);
      assert.equal(minSnap.capabilities.fts, true);
      assert.equal(minSnap.defaultNav, "approvals");
      assert.equal(minSnap.isNavEnabled("crm"), false);
      assert.equal(minSnap.isNavEnabled("hub"), false);
      assert.equal(minSnap.isNavEnabled("unregistered_mod"), false);

      // Step 3: applyUIManifest(null) resets manifest state while preserving baseCapabilitiesMap
      registry.applyUIManifest(null);
      const resetSnap = registry.getCapabilitiesSnapshot();
      assert.equal(resetSnap.manifestLoaded, false);
      assert.equal(resetSnap.profile, "");
      assert.equal(resetSnap.capabilities.native_tools, true);
      assert.equal(resetSnap.defaultNav, "ontology");

      // Explicit capability false blocks slot even without manifest
      registry.applyCapabilities({ refinery: false });
      const capCtx = registry.createPluginContext("ext:cap-test");
      capCtx.registerSlot({
        id: "refinery-tab",
        slot: "space.previewTab",
        requiredCapability: "refinery",
      });
      assert.equal(registry.getVisibleSlots("space.previewTab").length, 0);

      // Non-nav optional module slot hidden when manifest extensions list omits it
      capCtx.registerSlot({
        id: "collab-action",
        slot: "space.fileAction",
        extensionSlug: "mod-collab",
      });
      registry.applyUIManifest({ profile: "workspace", extensions: [], slots: [] });
      assert.equal(registry.getVisibleSlots("space.fileAction").length, 0);

      // Scope disposal edge cases: throwing disposer, onDispose after dispose, registerSlot after dispose
      const edgeCtx = registry.createPluginContext("ext:edge-dispose");
      let ranImmediate = false;
      let ranSecond = false;
      edgeCtx.onDispose(() => {
        ranSecond = true;
      });
      edgeCtx.onDispose(() => {
        throw new Error("cleanup error");
      });
      registry.disposePlugin("ext:edge-dispose");
      assert.equal(ranSecond, true);
      edgeCtx.onDispose(() => {
        ranImmediate = true;
      });
      assert.equal(ranImmediate, true);
      const noopUnreg = edgeCtx.registerSlot({ id: "late", slot: "space.fileBadge" });
      noopUnreg();
      assert.equal(registry.getSlots("space.fileBadge").length, 0);

      // Route/URI helpers & drawer no-op close
      assert.equal(registry.getAllRouteEntries().length, 8);
      assert.equal(registry.resolveNavFromSlug(""), null);
      assert.equal(registry.resolveNavFromSlug("dev_studio"), "dev_studio");
      assert.equal(registry.resolveNavFromSlug("nonexistent"), null);
      assert.equal(registry.getSlugForNav("dev_studio"), "dev-studio");
      assert.equal(registry.getSlugForNav("custom_nav"), "custom_nav");
      assert.equal(registry.getHashFormatForNav("spaces"), "spaces");
      assert.equal(registry.getHashFormatForNav("tables"), "tables");
      assert.equal(registry.getHashFormatForNav("custom_nav"), "standard");
      // Empty registry returns null for URI resolution
      const emptyReg = new ShellPluginRegistry();
      assert.equal(emptyReg.resolveRouteForFdbUri(parseFdbUri("fdb://sales/vfs/file/a.md")!), null);
      assert.equal(emptyReg.getSlugForNav("dev_studio"), "dev-studio");
      assert.equal(emptyReg.getHashFormatForNav("spaces"), "spaces");
      assert.equal(emptyReg.getHashFormatForNav("tables"), "tables");
      // Kind-match route resolution (e.g. dashboard & settings omit target)
      assert.deepEqual(registry.resolveRouteForFdbUri(parseFdbUri("fdb://sales/dashboard")!), {
        nav: "dashboard",
        spaceSlug: "sales",
        target: undefined,
        subTarget: undefined,
        query: undefined,
      });
      assert.equal(
        registry.resolveRouteForFdbUri({
          raw: "fdb://sales/unknown/foo",
          spaceSlug: "sales",
          kind: "unknown",
          target: "foo",
          params: {},
        }),
        null,
      );

      // closeResourceDrawer when null is a no-op; open + close notifies despite throwing subscriber
      registry.closeResourceDrawer();
      registry.openResourceDrawer({ spaceSlug: "sales", uri: "fdb://sales/vfs/file/a.md" });
      registry.closeResourceDrawer();
      assert.equal(registry.getResourceDrawerTarget(), null);
      assert.ok(healthyEvents > 0);

      registry.reset();
      assert.equal(registry.getAllRouteEntries().length, 0);
    } finally {
      unsubBad();
      unsubGood();
      unsubBadDrawer();
      unsubBadDrawer();
      disposeBuiltins();
    }
  });

  it("exercises every builtin plugin renderView, callback wiring, badge resolvers, ensureBuiltinShellPlugins, and resolveSlotLabel", () => {
    const registry = new ShellPluginRegistry();
    ensureBuiltinShellPlugins(registry);
    // Idempotent second call must not duplicate slots
    ensureBuiltinShellPlugins(registry);
    assert.equal(registry.getAllRouteEntries().length, 8);

    const { ctx, calls } = makeMockViewContext();
    const routes = registry.getAllRouteEntries();

    for (const route of routes) {
      assert.equal(typeof route.renderView, "function", `${route.id} must have renderView`);
      const el = route.renderView!(ctx) as React.ReactElement<Record<string, unknown>> | null;
      assert.ok(el, `${route.id} renderView should return ReactElement`);
      const props = el.props;

      if (route.navKey === "spaces") {
        (props.onInitialFileHandled as () => void)();
        (props.onInitialTabHandled as () => void)();
        (props.onStartAgentInSpace as (s: string) => void)("eng");
        assert.equal(props.initialTab, "git");
        // Missing currentSpace returns null
        const nullEl = route.renderView!({ ...ctx, currentSpace: undefined });
        assert.equal(nullEl, null);
      } else if (route.navKey === "tables") {
        (props.onOpenSourceFile as (s: string, p: string) => void)("sales", "data/q4.csv");
        assert.equal(props.initialTargetId, "target-1");
        assert.equal(props.initialRecordId, "rec-9");
      } else if (route.navKey === "approvals") {
        (props.onGoToTables as () => void)();
      } else if (route.navKey === "dashboard") {
        assert.equal(props.baseCurrencyFallback, "EUR");
        (props.onGoToApprovals as () => void)();
      } else if (route.navKey === "settings") {
        assert.ok(props.updateStatus, "canReadSystemInfo=true exposes updateStatus");
        const hiddenEl = route.renderView!({
          ...ctx,
          canReadSystemInfo: false,
        }) as React.ReactElement<Record<string, unknown>>;
        assert.equal(hiddenEl.props.updateStatus, null);
      }
    }

    assert.ok(calls.some((c) => c.fn === "navigateTo" && c.args[0] === "spaces"));
    assert.ok(calls.some((c) => c.fn === "navigateTo" && c.args[0] === "tables"));
    assert.ok(calls.some((c) => c.fn === "navigateTo" && c.args[0] === "approvals"));
    assert.ok(calls.some((c) => c.fn === "setVaultTargetFile" && c.args[0] === null));

    // Badge count resolvers
    const approvalsNav = registry.getSlots("nav.operations").find((s) => s.navKey === "approvals");
    assert.equal(
      approvalsNav?.resolveBadgeCount?.({
        pendingApprovalsCount: 3,
        showL0UpdateDot: false,
        hasSecurityUpdateAlert: false,
      }),
      3,
    );
    assert.equal(
      approvalsNav?.resolveBadgeCount?.({
        pendingApprovalsCount: 0,
        showL0UpdateDot: false,
        hasSecurityUpdateAlert: false,
      }),
      undefined,
    );
    const settingsNav = registry.getSlots("nav.operations").find((s) => s.navKey === "settings");
    assert.equal(
      settingsNav?.resolveBadgeCount?.({
        pendingApprovalsCount: 0,
        showL0UpdateDot: true,
        hasSecurityUpdateAlert: false,
      }),
      "•",
    );
    assert.equal(
      settingsNav?.resolveBadgeCount?.({
        pendingApprovalsCount: 0,
        showL0UpdateDot: false,
        hasSecurityUpdateAlert: false,
      }),
      undefined,
    );

    // resolveSlotLabel across labelKey, zh-CN, en, fallbacks
    const t = makeEnTranslator();
    assert.equal(
      resolveSlotLabel(
        { id: "a", slot: "nav.workspace", pluginId: "p", order: 1, labelKey: "nav.hub" },
        "en",
        t as (k: never) => string,
      ),
      enMessages["nav.hub"],
    );
    assert.equal(
      resolveSlotLabel(
        { id: "a", slot: "nav.workspace", pluginId: "p", order: 1, title: "CRM", titleZh: "商机" },
        "zh-CN",
        t as (k: never) => string,
      ),
      "商机",
    );
    assert.equal(
      resolveSlotLabel(
        { id: "a", slot: "nav.workspace", pluginId: "p", order: 1, title: "CRM", titleZh: "商机" },
        "en-US",
        t as (k: never) => string,
      ),
      "CRM",
    );
    assert.equal(
      resolveSlotLabel(
        { id: "a", slot: "nav.workspace", pluginId: "p", order: 1, navKey: "custom" },
        "en",
        t as (k: never) => string,
      ),
      "custom",
    );
    assert.equal(
      resolveSlotLabel(
        { id: "only-id", slot: "nav.workspace", pluginId: "p", order: 1 },
        "en",
        t as (k: never) => string,
      ),
      "only-id",
    );

    registry.reset();
  });
});

describe("Web Layer 1 http.ts & api/shell.ts auth/CSRF/ETag/fallback edge cases", () => {
  it("handles Headers/tuple headers, 401 broadcast rules, ETag LRU eviction, prefix clearing, corrupt sessionStorage, and AbortRegistry", async () => {
    const seenRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    let revokedCount = 0;
    const unsubRevoked = subscribeAuthRevoked(() => {
      revokedCount += 1;
    });

    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        seenRequests.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
        if (
          url === "/api/v1/auth/me" ||
          url === "/api/v1/setup/status" ||
          url === "/api/v1/shell/bootstrap"
        ) {
          return new Response(
            JSON.stringify({ code: "AUTH_UNAUTHORIZED", message: "Unauthorized" }),
            {
              status: 401,
            },
          );
        }
        if (url === "/api/v1/spaces") {
          return new Response(JSON.stringify({ code: "AUTH_UNAUTHORIZED", message: "Expired" }), {
            status: 401,
          });
        }
        if (url === "/api/v1/csrf-fail") {
          return new Response(
            JSON.stringify({ code: "AUTH_CSRF_MISMATCH", message: "CSRF token mismatch" }),
            { status: 403 },
          );
        }
        if (url.startsWith("/api/v1/lru/")) {
          const id = url.split("/").pop()!;
          const inm = ((init?.headers ?? {}) as Record<string, string>)["If-None-Match"];
          if (inm === `"etag-${id}"`) return new Response(null, { status: 304 });
          return new Response(JSON.stringify({ id }), {
            status: 200,
            headers: { ETag: `"etag-${id}"` },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

      // Headers instance & tuple array headers forwarding
      await requestJSON("/api/v1/ping", {
        method: "POST",
        body: JSON.stringify({ a: 1 }),
        headers: new Headers({ "X-CSRF-Token": "tok-1", "X-Trace": "t1" }),
      });
      await requestJSON("/api/v1/ping", {
        headers: [["X-Tuple", "yes"]],
      });
      assert.equal(seenRequests[0]?.headers["x-csrf-token"], "tok-1");
      assert.equal(seenRequests[0]?.headers["Content-Type"], "application/json");
      assert.equal(seenRequests[1]?.headers["X-Tuple"], "yes");

      // 401 on /auth/*, /setup/*, /shell/bootstrap does NOT broadcast auth_revoked
      const isApiErr = (err: unknown): boolean => err instanceof ApiError;
      await assert.rejects(() => requestJSON("/api/v1/auth/me"), isApiErr);
      await assert.rejects(() => requestJSON("/api/v1/setup/status"), isApiErr);
      await assert.rejects(() => requestJSON("/api/v1/shell/bootstrap"), isApiErr);
      assert.equal(revokedCount, 0);

      // 401 on normal resource endpoint DOES broadcast auth_revoked
      await assert.rejects(() => requestJSON("/api/v1/spaces"), isApiErr);
      assert.equal(revokedCount, 1);

      // Explicit broadcastUnauthorized: true overrides suppression
      await assert.rejects(
        () => requestJSON("/api/v1/auth/me", undefined, { broadcastUnauthorized: true }),
        isApiErr,
      );
      assert.equal(revokedCount, 2);

      // 403 CSRF mismatch surfaces structured ApiError.code
      await assert.rejects(
        () => requestJSON("/api/v1/csrf-fail"),
        (err: unknown) =>
          err instanceof ApiError && err.status === 403 && err.code === "AUTH_CSRF_MISMATCH",
      );

      // ETag LRU eviction (> 64 entries) + prefix clear
      for (let i = 0; i < 66; i += 1) {
        await requestJSON(`/api/v1/lru/${i}`, undefined, { etag: true });
      }
      // Entry 0 was evicted; entry 65 is still cached and sends If-None-Match
      seenRequests.length = 0;
      await requestJSON("/api/v1/lru/0", undefined, { etag: true });
      await requestJSON("/api/v1/lru/65", undefined, { etag: true });
      assert.equal(seenRequests[0]?.headers["If-None-Match"], undefined);
      assert.equal(seenRequests[1]?.headers["If-None-Match"], '"etag-65"');

      clearEtagCache("/api/v1/lru/6");
      seenRequests.length = 0;
      await requestJSON("/api/v1/lru/65", undefined, { etag: true });
      assert.equal(seenRequests[0]?.headers["If-None-Match"], undefined);

      // Corrupted sessionStorage JSON is cleaned up safely & throwing sessionStorage is tolerated
      const store = new Map<string, string>([
        ["fdbase:etag:v1:/api/v1/extensions/ui-manifest", "{not-valid-json"],
      ]);
      const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        get() {
          return {
            get length() {
              return store.size;
            },
            key: (idx: number) => Array.from(store.keys())[idx] ?? null,
            getItem: (k: string) => store.get(k) ?? null,
            setItem: () => {
              throw new Error("QuotaExceededError");
            },
            removeItem: (k: string) => store.delete(k),
            clear: () => store.clear(),
          };
        },
      });
      try {
        const res = await requestJSON<{ ok: boolean }>(
          "/api/v1/extensions/ui-manifest",
          undefined,
          {
            etag: true,
          },
        );
        assert.equal(res.ok, true);
        assert.equal(store.size, 0, "Corrupt sessionStorage ETag entry must be deleted");
      } finally {
        if (prevStorage) Object.defineProperty(globalThis, "sessionStorage", prevStorage);
        else delete (globalThis as Record<string, unknown>).sessionStorage;
      }

      // Throwing sessionStorage getter fails safe
      const prevStorage2 = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        get() {
          throw new Error("SecurityError");
        },
      });
      try {
        clearEtagCache();
        assert.equal((await requestJSON<{ ok: boolean }>("/api/v1/ping")).ok, true);
      } finally {
        if (prevStorage2) Object.defineProperty(globalThis, "sessionStorage", prevStorage2);
        else delete (globalThis as Record<string, unknown>).sessionStorage;
      }

      // unwrapItems, extractErrorMessage, isAbortError, AbortRegistry.abort(key)
      assert.deepEqual(unwrapItems(null), []);
      assert.deepEqual(unwrapItems([1, 2]), [1, 2]);
      assert.deepEqual(unwrapItems({ items: ["a"] }), ["a"]);
      assert.deepEqual(unwrapItems({}), []);

      const abortErr = new Error("aborted");
      abortErr.name = "AbortError";
      assert.equal(isAbortError(abortErr), true);
      assert.equal(isAbortError(new DOMException("aborted", "AbortError")), true);
      assert.equal(isAbortError(new Error("other")), false);

      const ab = createAbortRegistry();
      const s = ab.next("k1");
      ab.abort("k1");
      assert.equal(s.aborted, true);
      assert.deepEqual(extractErrorMessage(500, ""), { message: "HTTP 500" });
    } finally {
      unsubRevoked();
    }
  });

  it("covers all shellApi methods, 404/405 fallbacks, non-404 rethrows, and approval count variants", async () => {
    let mode:
      | "ok"
      | "405"
      | "500"
      | "fallback-array"
      | "fallback-total"
      | "fallback-count"
      | "fallback-items" = "ok";
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined });

      if (url === "/api/v1/shell/bootstrap" || url === "/api/v1/extensions/ui-manifest") {
        if (mode === "405") return new Response("Method Not Allowed", { status: 405 });
        if (mode === "500")
          return new Response(JSON.stringify({ message: "db down" }), { status: 500 });
        return new Response(JSON.stringify({ profile: "minimal", slots: [] }), { status: 200 });
      }
      if (url === "/api/v1/approvals/count?status=pending") {
        if (mode === "500") return new Response("err", { status: 500 });
        if (mode === "ok") return new Response(JSON.stringify({ pending: 4.9 }), { status: 200 });
        return new Response("Not Found", { status: 404 });
      }
      if (url === "/api/v1/approvals?status=pending") {
        if (mode === "fallback-array")
          return new Response(JSON.stringify([{}, {}]), { status: 200 });
        if (mode === "fallback-total")
          return new Response(JSON.stringify({ total: 9 }), { status: 200 });
        if (mode === "fallback-count")
          return new Response(JSON.stringify({ count: 3 }), { status: 200 });
        return new Response(JSON.stringify({ items: [{}, {}, {}, {}] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 });
    }) as typeof fetch;

    assert.equal(await shellApi.getPendingApprovalsCount(), 4);
    mode = "405";
    assert.equal(await shellApi.getShellBootstrap(), null);
    assert.equal(await shellApi.getUIManifest(), null);

    mode = "500";
    await assert.rejects(
      () => shellApi.getShellBootstrap(),
      (e: unknown) => e instanceof ApiError && e.status === 500,
    );
    await assert.rejects(
      () => shellApi.getUIManifest(),
      (e: unknown) => e instanceof ApiError && e.status === 500,
    );
    await assert.rejects(
      () => shellApi.getPendingApprovalsCount(),
      (e: unknown) => e instanceof ApiError && e.status === 500,
    );

    mode = "fallback-array";
    assert.equal(await shellApi.getPendingApprovalsCount(), 2);
    mode = "fallback-total";
    assert.equal(await shellApi.getPendingApprovalsCount(), 9);
    mode = "fallback-count";
    assert.equal(await shellApi.getPendingApprovalsCount(), 3);
    mode = "fallback-items";
    assert.equal(await shellApi.getPendingApprovalsCount(), 4);

    mode = "ok";
    await shellApi.getCapabilities();
    await shellApi.getSetupStatus();
    await shellApi.getBrand();
    await shellApi.getMe();
    await shellApi.getSystemInfo();
    await shellApi.listSpaces();
    await shellApi.createSpace({
      slug: "eng",
      name: "Eng",
      kind: "department",
      description: "R&D",
    });
    await shellApi.getSystemUpdateStatus();
    await shellApi.snoozeSystemUpdate("0.4.0", 14);
    await shellApi.enrollComputeNode({ slug: "mac-1", name: "Mac", platform: "darwin" } as never);

    assert.ok(calls.some((c) => c.url === "/api/v1/spaces" && c.method === "POST"));
    assert.ok(
      calls.some((c) => c.url === "/api/v1/system/update/snooze" && c.body?.includes('"days":14')),
    );
    assert.ok(calls.some((c) => c.url === "/api/v1/compute-nodes/enroll" && c.method === "POST"));
  });
});

describe("Web Layer 1 human-error.ts comprehensive classification & slug derivation", () => {
  it("classifies all Huma validation rules, error codes, HTTP statuses, timeouts, network failures, and unknown errors", () => {
    const t = makeEnTranslator();

    // Huma field extraction from message when location is omitted
    const reqFromMsg = new ApiError(
      422,
      "validation failed",
      'required property "email" is missing',
    );
    assert.equal(parseHumaValidationIssue(reqFromMsg)?.fieldKey, "humanError.field.email");
    assert.equal(
      parseHumaValidationIssue(reqFromMsg)?.summaryKey,
      "humanError.validation.fieldRequired",
    );

    const locFromMsg = new ApiError(422, "validation failed", "body.slug length <= 32");
    assert.equal(parseHumaValidationIssue(locFromMsg)?.fieldKey, "humanError.field.slug");
    assert.equal(
      parseHumaValidationIssue(locFromMsg)?.summaryKey,
      "humanError.validation.fieldMaxLength",
    );
    assert.equal(parseHumaValidationIssue(locFromMsg)?.limit, 32);

    // maxLength without recognized field
    assert.equal(
      parseHumaValidationIssue(new ApiError(422, "bad", "expected length <= 10"))?.summaryKey,
      "humanError.validation.maxLength",
    );

    // enum / expected one of
    const enumErr = new ApiError(422, "bad", undefined, undefined, undefined, [
      { location: "body.provider", message: "expected one of openai, anthropic" },
    ]);
    assert.equal(
      parseHumaValidationIssue(enumErr)?.summaryKey,
      "humanError.validation.fieldOption",
    );

    // numeric range
    const rangeErr = new ApiError(422, "bad", undefined, undefined, undefined, [
      { location: "body.title", message: "expected number >= 1" },
    ]);
    assert.equal(
      parseHumaValidationIssue(rangeErr)?.summaryKey,
      "humanError.validation.fieldRange",
    );

    // pattern / format / invalid & generic 422 fallback
    const fmtErr = new ApiError(422, "bad", undefined, undefined, undefined, [
      { location: "body.url", message: "invalid format" },
    ]);
    assert.equal(
      parseHumaValidationIssue(fmtErr)?.summaryKey,
      "humanError.validation.fieldInvalid",
    );
    const generic422 = new ApiError(422, "unrecognized constraint");
    assert.equal(parseHumaValidationIssue(generic422)?.summaryKey, "humanError.validation.generic");

    // Plain object with params.errors
    assert.equal(
      parseHumaValidationIssue({
        params: { errors: [{ location: "body.name", message: "must not be empty" }] },
      })?.summaryKey,
      "humanError.validation.fieldRequired",
    );

    // 400 with validation issue vs 400 without
    const bad400 = classifyHumanError(new ApiError(400, "body.password must be at least 8 chars"));
    assert.equal(bad400.summaryKey, "humanError.validation.fieldMinLength");
    const plain400 = classifyHumanError(new ApiError(400, "malformed request"));
    assert.equal(plain400.summaryKey, "humanError.validation.generic");

    // 422 with PII_BLOCKED MUST route to permission/piiBlocked rather than validation!
    const pii = classifyHumanError(new ApiError(422, "blocked", "SSN found", "PII_BLOCKED"));
    assert.equal(pii.titleKey, "humanError.title.permission");
    assert.equal(pii.summaryKey, "humanError.code.piiBlocked");

    // CSRF mismatch is retryable auth error
    const csrf = formatHumanError(new ApiError(403, "csrf", undefined, "AUTH_CSRF_MISMATCH"), t);
    assert.equal(csrf.retryable, true);
    assert.ok(csrf.technicalDetail?.includes("AUTH_CSRF_MISMATCH"));

    // Status fallbacks (409 conflict, 429 rate limit, 503 server, 408/504 timeout)
    const conflictErr = new ApiError(409, "duplicate");
    assert.equal(isConflictError(conflictErr), true);
    assert.equal(isConflictError(new ApiError(404, "missing")), false);
    assert.equal(classifyHumanError(new ApiError(408, "timeout")).summaryKey, "humanError.timeout");
    assert.equal(classifyHumanError(new ApiError(504, "gw timeout")).retryable, true);
    assert.equal(
      classifyHumanError(new TypeError("Failed to fetch")).summaryKey,
      "humanError.offline",
    );
    assert.equal(classifyHumanError(new ApiError(503, "busy")).summaryKey, "humanError.serverBusy");

    // Non-Error / string / unknown fallbacks & extractTechnicalDetail
    assert.equal(extractTechnicalDetail("raw string error"), "raw string error");
    assert.equal(extractTechnicalDetail(null), undefined);
    const unknown = classifyHumanError({ strange: true });
    assert.equal(unknown.titleKey, "humanError.title.generic");
    assert.equal(unknown.retryable, true);

    // deriveSafeSlug for ASCII, CJK, leading digits, empty, and conflict retries
    assert.equal(deriveSafeSlug("Sales Engineering", "space"), "sales-engineering");
    assert.match(deriveSafeSlug("研发知识库", "space"), /^space-[a-z0-9]{4,6}$/);
    assert.match(deriveSafeSlug("123", "agent"), /^agent-123-[a-z0-9]{4,6}$/);
    assert.match(deriveSafeSlug("", "item"), /^item-[a-z0-9]{4,6}$/);
    assert.equal(deriveSafeSlug("Sales Engineering", "space", 2), "sales-engineering-3");
  });
});

describe("Web Layer 1 navigation.ts, brand.ts, and system-update.ts edge cases", () => {
  it("covers all fdb:// URI kinds, buildFdbUri/parseFdbUri roundtrips, malformed encoding, and hash serialization", () => {
    // Malformed percent encoding does not throw
    const badPct = parseFdbUri("fdb://sales/vfs/file/%ZZbad?flag&k=v#sec");
    assert.equal(badPct?.target, "%ZZbad");
    assert.equal(badPct?.params.flag, "1");
    assert.equal(badPct?.params.k, "v");

    // Single segment and shorthand space URI
    assert.equal(parseFdbUri("fdb://org-all")?.kind, "space");
    assert.equal(parseFdbUri("fdb://space/eng")?.spaceSlug, "eng");
    assert.equal(parseFdbUri("https://not-fdb"), null);
    assert.equal(parseFdbUri("fdb:///"), null);

    // 3-part canonical provider + kind without target
    assert.equal(parseFdbUri("fdb://sales/workflows/workflow")?.kind, "workflow");
    assert.equal(parseFdbUri("fdb://sales/approvals/approval/apr-1")?.kind, "approval");
    assert.equal(parseFdbUri("fdb://sales/devstudio/app/app-1")?.kind, "app");
    assert.equal(parseFdbUri("fdb://sales/projects/issue/iss-1")?.kind, "issue");
    assert.equal(parseFdbUri("fdb://sales/dashboard")?.kind, "dashboard");
    assert.equal(parseFdbUri("fdb://sales/settings/general")?.kind, "settings");
    assert.equal(parseFdbUri("fdb://sales/tables/table/tbl-1/records/rec-2")?.subTarget, "rec-2");
    assert.equal(parseFdbUri("fdb://sales/tables/record/tbl-1/rec-3")?.subTarget, "rec-3");

    // buildFdbUri across all resource kinds
    assert.equal(buildFdbUri({ spaceSlug: "sales", kind: "space" }), "fdb://sales");
    assert.equal(buildFdbUri({ spaceSlug: "sales", kind: "dashboard" }), "fdb://sales/dashboard");
    assert.equal(
      buildFdbUri({ spaceSlug: "sales", kind: "settings", target: "version" }),
      "fdb://sales/system/settings/version",
    );
    assert.equal(
      buildFdbUri({ spaceSlug: "sales", kind: "file", target: "docs/a b.md", fragment: "#L1" }),
      "fdb://sales/vfs/file/docs/a%20b.md#L1",
    );
    assert.equal(buildFdbUri({ spaceSlug: "sales", kind: "file" }), "fdb://sales/vfs/file");
    assert.equal(
      buildFdbUri({ spaceSlug: "sales", kind: "table", target: "t1", subTarget: "r1" }),
      "fdb://sales/tables/record/t1/r1",
    );
    assert.equal(
      buildFdbUri({ spaceSlug: "sales", kind: "record", target: "t1" }),
      "fdb://sales/tables/record/t1",
    );
    assert.equal(buildFdbUri({ spaceSlug: "sales", kind: "record" }), "fdb://sales/tables/record");
    assert.equal(buildFdbUri({ spaceSlug: "sales", kind: "project" }), "fdb://sales/project");
    assert.equal(
      buildFdbUri({ spaceSlug: "sales", kind: "workflow", target: "wf-1" }),
      "fdb://sales/workflows/workflow/wf-1",
    );
    assert.equal(
      buildFdbUri({ spaceSlug: "sales", kind: "approval", target: "a-1" }),
      "fdb://sales/approvals/approval/a-1",
    );
    assert.equal(
      buildFdbUri({ spaceSlug: "sales", kind: "conversation", target: "c-1" }),
      "fdb://sales/conversations/conversation/c-1",
    );
    assert.equal(
      buildFdbUri({ spaceSlug: "sales", kind: "app", target: "ap-1" }),
      "fdb://sales/devstudio/app/ap-1",
    );
    assert.equal(
      buildFdbUri({ spaceSlug: "sales", kind: "code", target: "src/a.ts" }),
      "fdb://sales/git/file/src/a.ts",
    );
    assert.equal(
      buildFdbUri({ spaceSlug: "sales", kind: "unknown", target: "x" }),
      "fdb://sales/system/unknown/x",
    );

    // Hash route parse/serialize without active resolver (fallback table)
    assert.deepEqual(parseHashRoute("#/spaces/sales/docs/spec.md?tab=parsed"), {
      nav: "spaces",
      spaceSlug: "sales",
      target: "docs/spec.md",
      query: { tab: "parsed" },
    });
    assert.deepEqual(parseHashRoute("#/tables/tbl-1/rec-2?space=sales&view=kanban"), {
      nav: "tables",
      spaceSlug: "sales",
      target: "tbl-1",
      subTarget: "rec-2",
      query: { view: "kanban" },
    });
    assert.equal(
      serializeHashRoute({ nav: "spaces", spaceSlug: "sales", target: "/docs/a b.md" }),
      "#/spaces/sales/docs/a%20b.md",
    );
    assert.equal(
      serializeHashRoute({
        nav: "tables",
        spaceSlug: "sales",
        target: "tbl-1",
        subTarget: "rec-2",
      }),
      "#/tables/tbl-1/rec-2?space=sales",
    );

    // fdbUriToHashRoute fallback switch branches
    assert.equal(fdbUriToHashRoute("fdb://sales")?.nav, "spaces");
    assert.equal(fdbUriToHashRoute("fdb://sales/vfs/file/a.md")?.nav, "spaces");
    assert.equal(fdbUriToHashRoute("fdb://sales/git/file/a.go")?.query?.tab, "git");
    assert.equal(fdbUriToHashRoute("fdb://sales/projects/project/p1")?.nav, "projects");
    assert.equal(fdbUriToHashRoute("fdb://sales/meetings/meeting/m1")?.nav, "meetings");
    assert.equal(fdbUriToHashRoute("fdb://sales/approvals/approval/a1")?.nav, "approvals");
    assert.equal(fdbUriToHashRoute("fdb://sales/workflows/workflow/w1")?.nav, "workflows");
    assert.equal(fdbUriToHashRoute("fdb://sales/devstudio/app/ap1")?.nav, "dev_studio");
    assert.equal(fdbUriToHashRoute("fdb://sales/projects/issue/i1")?.nav, "projects");
    assert.equal(fdbUriToHashRoute("fdb://sales/dashboard")?.nav, "dashboard");
    assert.equal(fdbUriToHashRoute("fdb://sales/settings/general")?.nav, "settings");
    assert.equal(fdbUriToHashRoute("fdb://sales/unknown/x")?.nav, "spaces");

    // formatFdbUriLabel
    assert.equal(formatFdbUriLabel("plain-text"), "plain-text");
    assert.equal(formatFdbUriLabel("fdb://sales"), "sales");
    assert.equal(formatFdbUriLabel("fdb://sales/workflows/workflow"), "sales/workflow");
    assert.equal(formatFdbUriLabel("fdb://sales/tables/table/t1/r2#row"), "t1/r2#row");
  });

  it("normalizes brand config (camelCase & snake_case) and covers system-update deploy modes & edge cases", () => {
    assert.equal(normalizeAppLocale("zh-TW"), "zh-CN");
    assert.equal(normalizeAppLocale("en-GB"), "en");
    assert.equal(normalizeAppLocale("fr-FR"), null);
    assert.equal(normalizeAppLocale(null), null);

    assert.equal(mergeBrandConfig(null), DEFAULT_BRAND);
    const merged = mergeBrandConfig({
      brand_name: "CorpAI",
      brand_name_zh: "星核工作台",
      default_locale: "en-US",
      palette: { accentColor: "oklch(0.6 0.15 240)" },
    });
    assert.equal(merged.brandName, "CorpAI");
    assert.equal(merged.defaultLocale, "en");
    assert.equal(merged.locales["zh-CN"].brandName, "CorpAI｜星核工作台");
    assert.equal(resolveBrandCopy(merged, "en").brandName, "CorpAI");
    assert.equal(getInitialBrand().brandName, DEFAULT_BRAND.brandName);
    syncDocumentBrand(merged, "en"); // safe no-op when document is undefined

    // system-update fallback commands for all deploy modes
    const mk = (overrides: Partial<SystemUpdateStatus>): SystemUpdateStatus =>
      ({
        current_version: "0.3.0",
        latest_version: "0.4.0",
        deploy_mode: "docker",
        image_variant: "full",
        offline_mode: false,
        update_available: true,
        current_yanked: false,
        urgency: "routine",
        ...overrides,
      }) as SystemUpdateStatus;

    assert.equal(buildFallbackUpgradeCommands(mk({ latest_version: "" })).length, 0);
    assert.ok(
      buildFallbackUpgradeCommands(mk({ offline_mode: true }))[0]?.command.includes(".fdbpkg"),
    );
    assert.ok(
      buildFallbackUpgradeCommands(
        mk({ deploy_mode: "docker", image_variant: "slim" }),
      )[1]?.command.includes("0.4.0-slim"),
    );
    assert.ok(
      buildFallbackUpgradeCommands(mk({ deploy_mode: "1panel" }))[0]?.label.includes("1Panel"),
    );
    assert.ok(
      buildFallbackUpgradeCommands(mk({ deploy_mode: "casaos" }))[0]?.label.includes("CasaOS"),
    );
    assert.ok(
      buildFallbackUpgradeCommands(mk({ deploy_mode: "helm" }))[0]?.command.includes(
        "helm upgrade",
      ),
    );
    assert.ok(
      buildFallbackUpgradeCommands(mk({ deploy_mode: "systemd" }))[0]?.command.includes(
        "install.sh",
      ),
    );
    assert.ok(
      buildFallbackUpgradeCommands(mk({ deploy_mode: "binary" }))[0]?.command.includes(
        "backup create",
      ),
    );

    // Security banner / L0 dot when banner_visible is undefined
    const cveNoFlag = mk({ current_yanked: true, banner_visible: undefined });
    assert.equal(shouldShowL0UpdateDot(cveNoFlag), true);
    assert.equal(shouldShowL2SecurityBanner(cveNoFlag), true);
    assert.equal(isUpdaterAvailable(null), false);
    assert.deepEqual(getClusterNodes(null), []);
    assert.equal(formatShortCommit("unknown"), "—");
    assert.equal(formatShortCommit("123456"), "123456");

    const parity = computeClusterParity(
      [{ node_id: "n1", version: "", status: "online" } as never],
      "0.3.0",
    );
    assert.equal(parity.unknownCount, 1);
    assert.equal(parity.isConsistent, false);

    const sse = drainSSEBuffer(
      ":keepalive\r\nevent: progress\r\nid: 5\r\ndata: hello\r\n\r\npartial",
    );
    assert.equal(sse.frames.length, 1);
    assert.equal(sse.frames[0]?.event, "progress");
    assert.equal(sse.frames[0]?.id, "5");
    assert.equal(sse.remainder, "partial");
  });
});

describe("Web Layer 1 ShellViewHost & ShellWorkspace SSR rendering and zero-brick bare-kernel guards", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createTestViteServer(WEB_ROOT, { logLevel: "error" });
  });

  after(async () => {
    await vite?.close();
  });

  it("renders ShellViewHost states: skeleton, safe sandboxed iframe (route & nav-only), fail-closed 403 on unsafe URL, and bare-kernel fallback", async () => {
    const [{ I18nProvider }, { ShellViewHost }, registryMod, builtinMod] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/shell/ShellViewHost.tsx") as Promise<{
        ShellViewHost: React.ComponentType<{ context: ShellViewRenderContext }>;
      }>,
      vite.ssrLoadModule("/src/shell/plugin-registry.ts") as Promise<{
        shellPluginRegistry: ShellPluginRegistry;
      }>,
      vite.ssrLoadModule("/src/shell/builtin-plugins.ts") as Promise<{
        registerBuiltinShellPlugins: typeof registerBuiltinShellPlugins;
      }>,
    ]);

    const reg = registryMod.shellPluginRegistry;
    reg.reset();
    const disposeBuiltins = builtinMod.registerBuiltinShellPlugins(reg, {
      connectNavigation: false,
    });

    const renderHost = (ctx: ShellViewRenderContext) =>
      renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(ShellViewHost, { context: ctx }),
        ),
      );

    try {
      // 1. Hub loading skeleton when workspaceLoaded === false
      const { ctx: hubLoading } = makeMockViewContext({ activeNav: "hub", workspaceLoaded: false });
      const skeletonHtml = renderHost(hubLoading);
      assert.match(skeletonHtml, /role="status"/);
      assert.match(skeletonHtml, /aria-busy="true"/);

      // 2. Spaces loading skeleton when !currentSpace && !workspaceLoaded
      const { ctx: spLoading } = makeMockViewContext({
        activeNav: "spaces",
        currentSpace: undefined,
        workspaceLoaded: false,
      });
      assert.match(renderHost(spLoading), /aria-busy="true"/);

      // 3. Spaces offline & empty states render cleanly (Suspense fallback on SSR for lazy ToneStatusView)
      const { ctx: spOffline } = makeMockViewContext({
        activeNav: "spaces",
        currentSpace: undefined,
        workspaceLoaded: true,
        apiError: "Connection refused",
      });
      assert.ok(renderHost(spOffline).length > 0);

      const { ctx: spEmpty } = makeMockViewContext({
        activeNav: "spaces",
        currentSpace: undefined,
        workspaceLoaded: true,
        apiError: null,
      });
      assert.ok(renderHost(spEmpty).length > 0);

      // 4. Nav-only remote L2 iframe extension renders hardened sandboxed <iframe> (tests exactActiveRoute bug fix!)
      reg.applyUIManifest({
        profile: "enterprise",
        extensions: [{ slug: "ext-crm", enabled: true }],
        slots: [
          {
            id: "nav.crm",
            slot: "nav.workspace",
            nav_key: "crm",
            title: "CRM Portal",
            title_zh: "客户门户",
            extension: "ext-crm",
            render_tier: "l2_iframe",
            entry_url: "/apps/crm/index.html",
          },
          {
            id: "nav.evil",
            slot: "nav.workspace",
            nav_key: "evil_ext",
            title: "Evil",
            extension: "ext-evil",
            render_tier: "l3_iframe",
            entry_url: "javascript:alert(1)",
          },
        ],
      });

      const { ctx: crmCtx } = makeMockViewContext({ activeNav: "crm" });
      const crmHtml = renderHost(crmCtx);
      assert.match(crmHtml, /<iframe\b/);
      assert.match(crmHtml, /src="\/apps\/crm\/index\.html"/);
      assert.ok(crmHtml.includes(`sandbox="${IFRAME_SANDBOX_ATTR}"`));
      assert.equal(crmHtml.includes("allow-same-origin"), false);
      assert.match(crmHtml, /referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/i);

      // 5. Unsafe remote entryUrl MUST NOT render an <iframe> (fail-closed 403 boundary)
      const { ctx: evilCtx } = makeMockViewContext({ activeNav: "evil_ext" });
      const evilHtml = renderHost(evilCtx);
      assert.equal(
        evilHtml.includes("<iframe"),
        false,
        "Unsafe entryUrl must never render <iframe>",
      );
      assert.equal(evilHtml.includes("javascript:"), false);

      // 6. Zero-brick bare-kernel fallback: in 0-ext minimal profile, requesting disabled "hub" falls back to L1 route
      reg.applyUIManifest({
        profile: "minimal",
        capabilities: { fts: true, refinery: false, rag_pgvector: false },
        extensions: [],
        slots: [],
      });
      const markerCtx = reg.createPluginContext("test:l1-approvals-probe");
      markerCtx.registerSlot({
        id: "route.approvals",
        slot: "view.route",
        navKey: "approvals",
        alwaysEnabled: true,
        order: 60,
        renderView: () =>
          React.createElement("div", { "data-testid": "bare-kernel-approvals" }, "L1 Approvals OK"),
      });
      const { ctx: bareHubCtx } = makeMockViewContext({ activeNav: "hub", workspaceLoaded: true });
      const bareHtml = renderHost(bareHubCtx);
      assert.match(bareHtml, /bare-kernel-approvals/);
      assert.match(bareHtml, /L1 Approvals OK/);
      markerCtx.dispose();
    } finally {
      disposeBuiltins();
      reg.reset();
    }
  });

  it("renders ShellWorkspace in 0-extension bare-kernel minimal mode vs full enterprise mode with zero dead L3 navs", async () => {
    const [{ I18nProvider }, { ShellWorkspace }, registryMod, builtinMod] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/shell/ShellWorkspace.tsx") as Promise<{
        ShellWorkspace: React.ComponentType<Record<string, unknown>>;
      }>,
      vite.ssrLoadModule("/src/shell/plugin-registry.ts") as Promise<{
        shellPluginRegistry: ShellPluginRegistry;
      }>,
      vite.ssrLoadModule("/src/shell/builtin-plugins.ts") as Promise<{
        registerBuiltinShellPlugins: typeof registerBuiltinShellPlugins;
      }>,
    ]);

    const reg = registryMod.shellPluginRegistry;
    reg.reset();
    const disposeBuiltins = builtinMod.registerBuiltinShellPlugins(reg, {
      connectNavigation: false,
    });

    try {
      // Replace heavy lazy views with lightweight deterministic SSR markers for approvals & hub
      const probe = reg.createPluginContext("test:ws-markers");
      probe.registerSlot({
        id: "route.approvals",
        slot: "view.route",
        navKey: "approvals",
        alwaysEnabled: true,
        order: 60,
        renderView: () => React.createElement("div", null, "SSR_APPROVALS_VIEW"),
      });
      probe.registerSlot({
        id: "route.spaces",
        slot: "view.route",
        navKey: "spaces",
        extensionSlug: "ext-vfs",
        order: 20,
        renderView: () => React.createElement("div", null, "SSR_SPACES_VIEW"),
      });

      const { ctx: viewRenderContext } = makeMockViewContext({ activeNav: "approvals" });
      const baseProps = {
        effectiveNav: "approvals",
        selectedSpaceSlug: "sales",
        routeTargetId: null,
        spaces: viewRenderContext.spaces,
        currentSpace: viewRenderContext.currentSpace,
        workspaceLoaded: true,
        retryingWorkspace: false,
        apiError: null,
        auth: viewRenderContext.auth,
        authDisabled: false,
        sysInfo: null,
        canReadSystemInfo: true,
        appVersionDisplay: "v0.3.0",
        updateStatus: null,
        showL2SecurityBanner: false,
        deferringSecurityBanner: false,
        badgeContext: {
          pendingApprovalsCount: 2,
          showL0UpdateDot: false,
          hasSecurityUpdateAlert: false,
        },
        demoMode: false,
        inDesktop: false,
        hasTopChrome: false,
        macDesktop: false,
        isApplePlatform: false,
        desktopAppInfo: null,
        desktopServer: null,
        sidebarCollapsed: false,
        lastVaultNav: "spaces",
        mobileNavOpen: false,
        mobileCaptureOpen: false,
        mobileCaptureMounted: false,
        paletteOpen: false,
        paletteMounted: false,
        paletteTriggerSource: "keyboard",
        shortcutsOpen: false,
        shortcutsMounted: false,
        createOpen: false,
        colorMode: "light",
        viewRenderContext,
        onSetColorMode: () => {},
        onCycleColorMode: () => {},
        onSetMobileNavOpen: () => {},
        onSetMobileCaptureOpen: () => {},
        onOpenMobileCapture: () => {},
        onSetPaletteOpen: () => {},
        onOpenPalette: () => {},
        onSetShortcutsOpen: () => {},
        onOpenShortcuts: () => {},
        onSetCreateOpen: () => {},
        onOpenCreateDialog: () => {},
        onSpaceCreated: async () => {},
        onToggleSidebarCollapsed: () => {},
        onDismissApiError: () => {},
        onRetryWorkspace: () => {},
        onDeferSecurityBanner: () => {},
        onOpenDesktopServerLauncher: () => {},
        onOpenDesktopPreferences: () => {},
        onSignOut: async () => {},
        onNewChat: () => {},
        onSelectSpaceSlug: () => {},
        onNavigateTo: () => {},
        onNavigateUri: () => {},
      };

      // 1. 0-extension bare kernel (minimal profile): renders L1 approvals/dashboard/settings, zero L3 meetings/workflows
      reg.applyUIManifest({
        profile: "minimal",
        capabilities: { fts: true, refinery: false, rag_pgvector: false },
        extensions: [],
        slots: [],
      });
      const minimalHtml = renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(ShellWorkspace, baseProps)),
      );
      assert.match(minimalHtml, /SSR_APPROVALS_VIEW/);
      assert.equal(
        minimalHtml.includes("会议纪要"),
        false,
        "Minimal kernel must not render Meetings nav",
      );
      assert.equal(
        minimalHtml.includes("自动化"),
        false,
        "Minimal kernel must not render Automations nav",
      );

      // 2. Full enterprise mode on `spaces` renders space title in header and segmented control when tables enabled
      reg.applyUIManifest({
        profile: "enterprise",
        capabilities: { fts: true, refinery: true, rag_pgvector: true },
        extensions: [
          { slug: "ext-conversations", enabled: true },
          { slug: "ext-vfs", enabled: true },
          { slug: "mod-tables", enabled: true },
          { slug: "mod-meetings", enabled: true },
        ],
        slots: [],
      });
      const enterpriseHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(ShellWorkspace, {
            ...baseProps,
            effectiveNav: "spaces",
            viewRenderContext: { ...viewRenderContext, activeNav: "spaces" },
          }),
        ),
      );
      assert.match(enterpriseHtml, /SSR_SPACES_VIEW/);
      assert.match(enterpriseHtml, /Sales Vault/);
      probe.dispose();
    } finally {
      disposeBuiltins();
      reg.reset();
    }
  });

  it("renders HeadlessAgentRunsPanel and exercises shellApi headless /api/v1/agent/runs endpoints", async () => {
    const { HeadlessAgentRunsPanel } = (await vite.ssrLoadModule(
      "/src/shell/HeadlessAgentRunsPanel.tsx",
    )) as {
      HeadlessAgentRunsPanel: React.ComponentType<{ spaceSlug?: string; locale?: string }>;
    };
    const html = renderToStaticMarkup(
      React.createElement(HeadlessAgentRunsPanel, { spaceSlug: "sales", locale: "zh-CN" }),
    );
    assert.match(html, /headless-agent-runs-panel/);
    assert.match(html, /无头 Agent 运行面板/);

    const calls: Array<{ url: string; method: string; body?: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (url.startsWith("/api/v1/agent/runs?") && (init?.method ?? "GET") === "GET") {
        return new Response(
          JSON.stringify({ items: [{ id: "run-1", prompt: "audit", status: "running" }] }),
          { status: 200 },
        );
      }
      if (url === "/api/v1/agent/runs" && init?.method === "POST") {
        return new Response(
          JSON.stringify({ run: { id: "run-2", prompt: "sync", status: "queued" } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const runs = await shellApi.listAgentRuns({ space_slug: "sales", limit: 10 });
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.id, "run-1");
    const created = await shellApi.createAgentRun({
      space_slug: "sales",
      prompt: "sync",
      wait: false,
    });
    assert.equal(created.id, "run-2");
    assert.equal(created.status, "queued");
    const createCall = calls.find((c) => c.url === "/api/v1/agent/runs" && c.method === "POST");
    assert.ok(createCall?.body);
    const parsedBody = JSON.parse(createCall.body) as Record<string, unknown>;
    assert.equal(parsedBody.wait, false);
    assert.equal("async" in parsedBody, false);
    assert.equal(parseHashRoute("#/agent-runs").nav, "agent-runs");
    await shellApi.cancelAgentRun("run-1");
    assert.ok(
      calls.some((c) => c.url === "/api/v1/agent/runs/run-1/cancel" && c.method === "POST"),
    );
  });

  it("accepts Tier 1.5 enterprise_signed descriptors in trusted-esm-loader and rejects unsigned ones", async () => {
    const digest = "a".repeat(64);
    const cache = new Map();
    const enterpriseDesc = toTrustedEsmPluginDescriptor({
      plugin_id: "ext-enterprise-ui",
      version: "1.0.0",
      sha256: digest,
      entry: "entry.js",
      entry_url: `/api/v1/ext/trusted-esm/ext-enterprise-ui/${digest}/entry.js`,
      host_sdk_range: ">=0.1.0",
      official_signed: false,
      enterprise_signed: true,
    });
    assert.equal(enterpriseDesc.enterpriseSigned, true);
    assert.equal(enterpriseDesc.officialSigned, false);

    const loaded = await loadTrustedEsmPlugin(enterpriseDesc, {
      cache,
      importer: async () => ({
        mount: () => {},
      }),
    });
    assert.equal(loaded.status, "loaded");
    assert.equal(loaded.pluginId, "ext-enterprise-ui");

    const unsignedDesc = toTrustedEsmPluginDescriptor({
      plugin_id: "ext-unsigned-ui",
      version: "1.0.0",
      sha256: digest,
      entry: "entry.js",
      entry_url: `/api/v1/ext/trusted-esm/ext-unsigned-ui/${digest}/entry.js`,
      host_sdk_range: ">=0.1.0",
      official_signed: false,
      enterprise_signed: false,
    });
    const fallback = await loadTrustedEsmPlugin(unsignedDesc, {
      cache,
      importer: async () => ({
        mount: () => {},
      }),
    });
    assert.equal(fallback.status, "fallback");
    assert.equal(fallback.reason, "unsigned_or_third_party");
  });
});
