import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { shellApi } from "../api/shell.ts";
import { createHubStreamingStore } from "../components/hub/streaming-store.ts";
import { clearEtagCache, createAbortRegistry, requestJSON } from "../lib/http.ts";
import { broadcastAuthRevoked } from "../lib/sse-leader.ts";
import { ShellPluginRegistry } from "../shell/plugin-registry.ts";

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearEtagCache();
});

describe("ShellPluginRegistry & ui-manifest slot lifecycle", () => {
  it("registers slots across all 9 slot kinds and rolls back in LIFO order on dispose()", () => {
    const registry = new ShellPluginRegistry();
    const order: string[] = [];

    const ctx = registry.createPluginContext("ext-demo");
    ctx.registerSlot({ id: "nav-demo", slot: "nav.workspace", navKey: "demo", order: 20 });
    ctx.registerSlot({ id: "ops-demo", slot: "nav.operations", navKey: "demo_ops", order: 30 });
    ctx.registerSlot({ id: "panel-demo", slot: "space.rightPanel", order: 10 });
    ctx.registerSlot({ id: "tab-parsed", slot: "space.previewTab", capability: "refinery" });
    ctx.registerSlot({ id: "badge-demo", slot: "space.fileBadge" });
    ctx.registerSlot({ id: "act-demo", slot: "space.fileAction" });
    ctx.registerSlot({ id: "drawer-demo", slot: "resource.drawer" });
    ctx.registerSlot({ id: "tool-demo", slot: "hub.toolRenderer" });
    ctx.registerSlot({ id: "ops-sec-demo", slot: "settings.opsSection", capability: "refinery" });
    ctx.onDispose(() => order.push("first"));
    ctx.onDispose(() => order.push("second"));

    assert.equal(registry.getSlots("nav.workspace").length, 1);
    assert.equal(registry.getSlots("space.previewTab").length, 1);
    assert.equal(registry.getSlots("resource.drawer").length, 1);
    assert.equal(registry.getCapabilitiesSnapshot().refineryEnabled, true);

    ctx.dispose();

    assert.deepEqual(order, ["second", "first"]);
    assert.equal(registry.getSlots("nav.workspace").length, 0);
    assert.equal(registry.getSlots("space.previewTab").length, 0);
    assert.equal(registry.getSlots("resource.drawer").length, 0);
    assert.equal(registry.getCapabilitiesSnapshot().refineryEnabled, false);
  });

  it("enforces zero Refinery/RAG coupling when ui-manifest profile omits ext-refinery & ext-rag-pgvector", () => {
    const registry = new ShellPluginRegistry();

    registry.applyUIManifest({
      profile: "minimal",
      extensions: [{ slug: "ext-vfs", enabled: true }],
      slots: [{ id: "nav-spaces", slot: "nav.workspace", nav_key: "spaces" }],
    });

    const minSnap = registry.getCapabilitiesSnapshot();
    assert.equal(minSnap.manifestLoaded, true);
    assert.equal(minSnap.refineryEnabled, false);
    assert.equal(minSnap.ragChunksEnabled, false);
    assert.equal(minSnap.isNavEnabled("spaces"), true);
    assert.equal(minSnap.isNavEnabled("hub"), false);
    assert.equal(minSnap.isNavEnabled("approvals"), true);
    assert.equal(minSnap.isNavEnabled("dashboard"), true);
    assert.equal(minSnap.isNavEnabled("settings"), true);
    assert.equal(minSnap.isNavEnabled("meetings"), false);

    // Hot-enable ext-refinery + ext-rag-pgvector via updated manifest
    registry.applyUIManifest({
      profile: "enterprise",
      extensions: [
        { slug: "ext-refinery", enabled: true },
        { slug: "ext-rag-pgvector", enabled: true },
      ],
      slots: [
        { id: "preview-parsed", slot: "space.previewTab", capability: "refinery" },
        { id: "preview-chunks", slot: "space.previewTab", capability: "rag" },
      ],
    });

    const entSnap = registry.getCapabilitiesSnapshot();
    assert.equal(entSnap.refineryEnabled, true);
    assert.equal(entSnap.ragChunksEnabled, true);
    assert.equal(registry.getSlots("space.previewTab").length, 2);
  });

  it("prunes sidebar/routes/optional modules across minimal, workspace, and enterprise ui-manifests with zero 404 leaks", () => {
    const registry = new ShellPluginRegistry();
    const ctx = registry.createPluginContext("builtin:test");
    const entries: Array<{
      id: string;
      slot: "nav.workspace" | "nav.operations";
      navKey: string;
      extensionSlug?: string;
      alwaysEnabled?: boolean;
    }> = [
      { id: "nav.hub", slot: "nav.workspace", navKey: "hub", extensionSlug: "ext-conversations" },
      { id: "nav.spaces", slot: "nav.workspace", navKey: "spaces", extensionSlug: "ext-vfs" },
      {
        id: "nav.projects",
        slot: "nav.workspace",
        navKey: "projects",
        extensionSlug: "mod-projects",
      },
      { id: "nav.tables", slot: "nav.workspace", navKey: "tables", extensionSlug: "mod-tables" },
      {
        id: "nav.meetings",
        slot: "nav.workspace",
        navKey: "meetings",
        extensionSlug: "mod-meetings",
      },
      {
        id: "nav.approvals",
        slot: "nav.operations",
        navKey: "approvals",
        alwaysEnabled: true,
      },
      {
        id: "nav.workflows",
        slot: "nav.operations",
        navKey: "workflows",
        extensionSlug: "mod-workflows",
      },
      {
        id: "nav.dev_studio",
        slot: "nav.operations",
        navKey: "dev_studio",
        extensionSlug: "mod-dev-studio",
      },
      { id: "nav.dashboard", slot: "nav.operations", navKey: "dashboard", alwaysEnabled: true },
      { id: "nav.settings", slot: "nav.operations", navKey: "settings", alwaysEnabled: true },
    ];
    for (const e of entries) ctx.registerSlot(e);

    // 1. Real minimal profile (extensions: [], slots: [], refinery/rag false)
    registry.applyUIManifest({
      profile: "minimal",
      capabilities: { fts: true, refinery: false, rag_pgvector: false },
      extensions: [],
      slots: [],
    });
    const minSnap = registry.getCapabilitiesSnapshot();
    assert.deepEqual(
      registry.getVisibleSlots("nav.workspace").map((s) => s.navKey),
      [],
    );
    assert.deepEqual(
      registry.getVisibleSlots("nav.operations").map((s) => s.navKey),
      ["approvals", "dashboard", "settings"],
    );
    assert.equal(minSnap.refineryEnabled, false);
    assert.equal(minSnap.ragChunksEnabled, false);
    for (const optSlug of [
      "mod-projects",
      "mod-meetings",
      "mod-workflows",
      "mod-dev-studio",
      "mod-agent-rooms",
      "mod-git-kb",
      "mod-cloud-assets",
      "mod-collab",
    ]) {
      assert.equal(
        minSnap.isExtensionEnabled(optSlug),
        false,
        `minimal profile must disable ${optSlug}`,
      );
    }

    // 2. Workspace profile (only ext-conversations + mod-projects + mod-collab active in extensions list)
    registry.applyUIManifest({
      profile: "workspace",
      capabilities: { fts: true, refinery: false, rag_pgvector: false },
      extensions: [
        { slug: "ext-conversations", enabled: true },
        { slug: "mod-projects", enabled: true },
        { slug: "mod-collab", enabled: true },
      ],
      slots: [],
    });
    const wsSnap = registry.getCapabilitiesSnapshot();
    assert.equal(wsSnap.isNavEnabled("hub"), true);
    assert.equal(wsSnap.isNavEnabled("spaces"), true);
    assert.equal(wsSnap.isNavEnabled("tables"), true);
    assert.equal(wsSnap.isNavEnabled("projects"), true);
    assert.equal(wsSnap.isNavEnabled("approvals"), true);
    assert.equal(wsSnap.isNavEnabled("settings"), true);
    assert.equal(wsSnap.isNavEnabled("meetings"), false);
    assert.equal(wsSnap.isNavEnabled("workflows"), false);
    assert.equal(wsSnap.isNavEnabled("dev_studio"), false);
    assert.equal(wsSnap.isExtensionEnabled("mod-collab"), true);
    assert.equal(wsSnap.isExtensionEnabled("mod-agent-rooms"), false);
    assert.equal(wsSnap.isExtensionEnabled("mod-git-kb"), false);
    assert.equal(wsSnap.isExtensionEnabled("mod-cloud-assets"), false);
    assert.equal(wsSnap.isExtensionEnabled("ext-channels"), false);
    assert.equal(wsSnap.isExtensionEnabled("kb-connectors"), false);

    // 2b. Workspace profile with ext-conversations disabled/omitted hides builtin:hub (zero 404 leak)
    registry.applyUIManifest({
      profile: "workspace",
      capabilities: { fts: true, refinery: false, rag_pgvector: false },
      extensions: [{ slug: "mod-projects", enabled: true }],
      slots: [],
    });
    assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("hub"), false);

    // 3. Enterprise profile with all 8 modules + refinery + rag-pgvector
    registry.applyUIManifest({
      profile: "enterprise",
      capabilities: { fts: true, refinery: true, rag_pgvector: true },
      extensions: [
        { slug: "mod-projects", enabled: true },
        { slug: "mod-meetings", enabled: true },
        { slug: "mod-workflows", enabled: true },
        { slug: "mod-dev-studio", enabled: true },
        { slug: "mod-agent-rooms", enabled: true },
        { slug: "mod-git-kb", enabled: true },
        { slug: "mod-cloud-assets", enabled: true },
        { slug: "mod-collab", enabled: true },
      ],
      slots: [],
    });
    const entSnap2 = registry.getCapabilitiesSnapshot();
    assert.equal(entSnap2.refineryEnabled, true);
    assert.equal(entSnap2.ragChunksEnabled, true);
    assert.equal(entSnap2.isNavEnabled("meetings"), true);
    assert.equal(entSnap2.isNavEnabled("workflows"), true);
    assert.equal(entSnap2.isNavEnabled("dev_studio"), true);
    assert.equal(entSnap2.isExtensionEnabled("mod-git-kb"), true);
    assert.equal(entSnap2.isExtensionEnabled("mod-cloud-assets"), true);

    ctx.dispose();
  });

  it("enforces ui-manifest capability gating across high-frequency views (zero unguarded optional module fetches)", () => {
    const guardedFiles = [
      "components/HubView.tsx",
      "components/SpacesView.tsx",
      "components/spaces/SpacesFilePreview.tsx",
      "components/spaces/SpacesSearchBar.tsx",
      "components/spaces/SpacesTree.tsx",
      "components/SettingsOpsTab.tsx",
      "components/SettingsIntelligenceRuntimes.tsx",
      "components/AccountSecurityView.tsx",
      "components/CommandPalette.tsx",
      "components/tables/TablesRecordDrawer.tsx",
      "components/MobileCaptureSheet.tsx",
    ];
    for (const rel of guardedFiles) {
      const src = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
      assert.equal(
        src.includes("useShellCapabilities"),
        true,
        `${rel} must gate optional plugin UI/API calls via useShellCapabilities()`,
      );
    }
  });

  it("manages single-instance global resource.drawer target open/close", () => {
    const registry = new ShellPluginRegistry();
    let notifications = 0;
    const unsub = registry.subscribeDrawer(() => {
      notifications += 1;
    });

    assert.equal(registry.getResourceDrawerTarget(), null);
    registry.openResourceDrawer({
      spaceSlug: "org-all",
      uri: "fdb://org-all/vfs/file/spec.md",
      title: "spec.md",
    });
    assert.equal(registry.getResourceDrawerTarget()?.uri, "fdb://org-all/vfs/file/spec.md");
    assert.equal(notifications, 1);

    registry.closeResourceDrawer();
    assert.equal(registry.getResourceDrawerTarget(), null);
    assert.equal(notifications, 2);
    unsub();
  });
});

describe("Thin HTTP core (ETag/304, AbortRegistry) & 1-RTT shell bootstrap fallbacks", () => {
  it("caches GET responses by ETag and reuses cached payload on HTTP 304", async () => {
    let seenIfNoneMatch: string | null = null;
    let callCount = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenIfNoneMatch = headers["If-None-Match"] ?? null;
      if (callCount === 1) {
        return new Response(JSON.stringify({ profile: "workspace", slots: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: '"manifest-v1"' },
        });
      }
      return new Response(null, { status: 304 });
    }) as typeof fetch;

    const first = await requestJSON<{ profile: string }>(
      "/api/v1/extensions/ui-manifest",
      undefined,
      { etag: true },
    );
    const second = await requestJSON<{ profile: string }>(
      "/api/v1/extensions/ui-manifest",
      undefined,
      { etag: true },
    );

    assert.equal(first.profile, "workspace");
    assert.equal(second.profile, "workspace");
    assert.equal(seenIfNoneMatch, '"manifest-v1"');
  });

  it("persists small bootstrap/ui-manifest ETag entries in sessionStorage across reload and clears on 401/logout/auth-revoked", async () => {
    const store = new Map<string, string>();
    const fakeSessionStorage: Storage = {
      get length() {
        return store.size;
      },
      clear() {
        store.clear();
      },
      getItem(key: string) {
        return store.get(key) ?? null;
      },
      key(index: number) {
        return Array.from(store.keys())[index] ?? null;
      },
      removeItem(key: string) {
        store.delete(key);
      },
      setItem(key: string, value: string) {
        store.set(key, value);
      },
    };
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "sessionStorage", {
      value: fakeSessionStorage,
      configurable: true,
      writable: true,
    });

    try {
      const seenHeaders: Array<{ url: string; ifNoneMatch: string | null }> = [];
      let bootstrapCalls = 0;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seenHeaders.push({ url, ifNoneMatch: headers["If-None-Match"] ?? null });
        if (url === "/api/v1/shell/bootstrap") {
          bootstrapCalls += 1;
          if (bootstrapCalls === 1) {
            return new Response(
              JSON.stringify({ auth_disabled: false, pending_approvals_count: 2 }),
              {
                status: 200,
                headers: { "Content-Type": "application/json", ETag: '"boot-v1"' },
              },
            );
          }
          return new Response(null, { status: 304 });
        }
        if (url === "/api/v1/extensions/ui-manifest") {
          return new Response(
            JSON.stringify({ profile: "enterprise", blob: "x".repeat(300 * 1024) }),
            {
              status: 200,
              headers: { "Content-Type": "application/json", ETag: '"huge-v1"' },
            },
          );
        }
        if (url === "/api/v1/spaces/demo/tree") {
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json", ETag: '"tree-v1"' },
          });
        }
        if (url === "/api/v1/spaces") {
          return new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 });
        }
        if (url === "/api/v1/auth/logout") {
          return new Response(null, { status: 204 });
        }
        return new Response("{}", { status: 200 });
      }) as typeof fetch;

      // 1. Cold bootstrap writes ETag + payload to sessionStorage
      const cold = await requestJSON<{ pending_approvals_count: number }>(
        "/api/v1/shell/bootstrap",
        undefined,
        { etag: true, broadcastUnauthorized: false },
      );
      assert.equal(cold.pending_approvals_count, 2);
      assert.equal(store.size, 1);

      // 2. Oversized (> 256 KB) and non-allowlisted paths must NOT be persisted in sessionStorage
      await requestJSON("/api/v1/extensions/ui-manifest", undefined, { etag: true });
      await requestJSON("/api/v1/spaces/demo/tree", undefined, { etag: true });
      assert.equal(store.size, 1);

      // 3. Simulate hard page reload: snapshot sessionStorage, clear in-memory cache, restore sessionStorage
      const persistedSnapshot = Array.from(store.entries());
      clearEtagCache();
      assert.equal(store.size, 0);
      for (const [k, v] of persistedSnapshot) store.set(k, v);

      const reloaded = await requestJSON<{ pending_approvals_count: number }>(
        "/api/v1/shell/bootstrap",
        undefined,
        { etag: true, broadcastUnauthorized: false },
      );
      assert.equal(reloaded.pending_approvals_count, 2);
      assert.equal(seenHeaders[seenHeaders.length - 1]?.ifNoneMatch, '"boot-v1"');

      // 4. HTTP 401 immediately clears persisted sessionStorage cache
      await assert.rejects(() =>
        requestJSON("/api/v1/spaces", undefined, { broadcastUnauthorized: false }),
      );
      assert.equal(store.size, 0);

      // 5. broadcastAuthRevoked() immediately clears persisted sessionStorage cache
      for (const [k, v] of persistedSnapshot) store.set(k, v);
      assert.equal(store.size, 1);
      broadcastAuthRevoked();
      assert.equal(store.size, 0);

      // 6. Logout also clears persisted sessionStorage cache
      for (const [k, v] of persistedSnapshot) store.set(k, v);
      assert.equal(store.size, 1);
      await shellApi.logout();
      assert.equal(store.size, 0);
    } finally {
      clearEtagCache();
      if (prevStorage) {
        Object.defineProperty(globalThis, "sessionStorage", prevStorage);
      } else {
        delete (globalThis as Record<string, unknown>).sessionStorage;
      }
    }
  });

  it("gracefully degrades getShellBootstrap and getUIManifest to null on 404 and uses /count for approvals", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url === "/api/v1/shell/bootstrap" || url === "/api/v1/extensions/ui-manifest") {
        return new Response("Not Found", { status: 404 });
      }
      if (url === "/api/v1/approvals/count?status=pending") {
        return new Response(JSON.stringify({ count: 7 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    assert.equal(await shellApi.getShellBootstrap(), null);
    assert.equal(await shellApi.getUIManifest(), null);
    assert.equal(await shellApi.getPendingApprovalsCount(), 7);
    assert.ok(requestedUrls.includes("/api/v1/approvals/count?status=pending"));
  });

  it("cancels superseded requests in createAbortRegistry()", () => {
    const registry = createAbortRegistry();
    const s1 = registry.next("tree");
    assert.equal(s1.aborted, false);
    const s2 = registry.next("tree");
    assert.equal(s1.aborted, true);
    assert.equal(s2.aborted, false);
    registry.abortAll();
    assert.equal(s2.aborted, true);
  });
});

describe("O(1) HubStreamingStore & frontend shell architecture guardrails", () => {
  it("coalesces text/thinking deltas, deduplicates seqs, and flushes cleanly for commit", () => {
    const store = createHubStreamingStore();
    let updates = 0;
    const unsub = store.subscribe(() => {
      updates += 1;
    });

    store.start("conv-1", "msg-tail");
    store.pushThinkingDelta("conv-1", "Analyzing ", 1, "msg-tail");
    store.pushThinkingDelta("conv-1", "query", 2, "msg-tail");
    store.pushTextDelta("conv-1", "Hello ", 3, "msg-tail");
    store.pushTextDelta("conv-1", "duplicate", 3, "msg-tail");
    store.pushTextDelta("conv-1", "world!", 4, "msg-tail");

    const snap = store.getSnapshot();
    assert.equal(snap.active, true);
    assert.equal(snap.chatId, "conv-1");
    assert.equal(snap.thinking, "Analyzing query");
    assert.equal(snap.content, "Hello world!");
    assert.equal(snap.lastSeq, 4);
    assert.ok(updates >= 1);

    const committed = store.flushForCommit("conv-1");
    assert.equal(committed?.content, "Hello world!");
    assert.equal(committed?.thinking, "Analyzing query");
    assert.equal(committed?.lastSeq, 4);

    store.complete("conv-1");
    assert.equal(store.getSnapshot().active, false);
    unsub();
  });

  it("enforces entry shell decoupling, single global CollabDrawer, pure-CSS ToneChatThread, and SpacesView bug fix", () => {
    const appSrc = fs.readFileSync(path.join(SRC_DIR, "App.tsx"), "utf8");
    assert.equal(
      appSrc.includes('from "@/api"'),
      false,
      "App.tsx must not statically import @/api",
    );
    assert.equal(
      appSrc.includes('from "@/components/ui/icons"'),
      false,
      "App.tsx must import TONE_ICON_STROKE from icon-constants, not icons.tsx",
    );
    assert.equal(
      appSrc.includes("new EventSource("),
      false,
      "App.tsx must use sse-leader instead of raw EventSource",
    );
    assert.equal(
      appSrc.includes("openLeaderEventStream"),
      true,
      "App.tsx should multiplex global SSE via openLeaderEventStream",
    );
    assert.equal(
      appSrc.includes("30_000"),
      false,
      "App.tsx must not run 30s approval polling interval",
    );

    // Ensure all 6 feature views use the single global resource.drawer host instead of duplicating CollabDrawer
    for (const view of [
      "HubView.tsx",
      "SpacesView.tsx",
      "TablesView.tsx",
      "ProjectsView.tsx",
      "MeetingsView.tsx",
      "ApprovalsView.tsx",
    ]) {
      const src = fs.readFileSync(path.join(SRC_DIR, "components", view), "utf8");
      assert.equal(
        /<(?:Lazy)?CollabDrawer\b|import\(["'](?:\.\/|@\/components\/)CollabDrawer["']\)/.test(src),
        false,
        `${view} must delegate to global ShellResourceDrawerHost instead of mounting its own CollabDrawer`,
      );
    }

    // ToneChatThread must not import motion/react
    const chatThreadSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/tone/chat-thread.tsx"),
      "utf8",
    );
    assert.equal(
      chatThreadSrc.includes('from "motion/react"'),
      false,
      "ToneChatThread must use pure CSS keyframes instead of Framer Motion",
    );

    // SpacesView tree effect must not depend on loadedSpaceSlug state
    const spacesSrc = fs.readFileSync(path.join(SRC_DIR, "components/SpacesView.tsx"), "utf8");
    assert.equal(
      spacesSrc.includes("[loadedSpaceSlug, refreshTick, space.slug]"),
      false,
      "SpacesView tree useEffect must not depend on loadedSpaceSlug (double-fetch bug)",
    );
  });

  it("coalesces multi-slot plugin/manifest mutations into single listener emit and caches stable snapshot getters", () => {
    const registry = new ShellPluginRegistry();
    let notifications = 0;
    const unsub = registry.subscribe(() => {
      notifications += 1;
    });

    try {
      const disposePlugin = registry.registerPlugin({
        id: "ext:batch-test",
        setup(ctx) {
          ctx.registerSlot({ id: "nav.a", slot: "nav.workspace", navKey: "alpha", order: 10 });
          ctx.registerSlot({ id: "nav.b", slot: "nav.operations", navKey: "beta", order: 20 });
          ctx.registerSlot({ id: "route.a", slot: "view.route", navKey: "alpha", order: 10 });
        },
      });
      assert.equal(
        notifications,
        1,
        "registerPlugin must coalesce all slot registrations into 1 emit",
      );

      notifications = 0;
      registry.applyUIManifest({
        profile: "enterprise",
        extensions: [{ slug: "ext-batch", enabled: true }],
        slots: [
          { id: "m.1", slot: "nav.workspace", nav_key: "alpha", order: 10 },
          { id: "m.2", slot: "nav.operations", nav_key: "beta", order: 20 },
          { id: "m.3", slot: "space.rightPanel", order: 30 },
        ],
      });
      assert.equal(notifications, 1, "applyUIManifest must emit strictly once");

      notifications = 0;
      disposePlugin();
      assert.equal(notifications, 1, "plugin LIFO dispose must coalesce into 1 emit");

      // Stable snapshot getters & shared frozen empty slots
      assert.equal(
        registry.getSnapshotGetter("nav.workspace", false),
        registry.getSnapshotGetter("nav.workspace", false),
      );
      assert.equal(
        registry.getSnapshotGetter("nav.workspace", true),
        registry.getSnapshotGetter("nav.workspace", true),
      );
      assert.equal(
        registry.getSnapshotGetter("nav.workspace", false)(),
        registry.getSlots("nav.workspace"),
      );
      assert.equal(
        registry.getSnapshotGetter("nav.workspace", true)(),
        registry.getVisibleSlots("nav.workspace"),
      );
      assert.equal(registry.getSlots("command.provider"), registry.getSlots("hub.toolRenderer"));

      notifications = 0;
      registry.reset();
      assert.equal(notifications, 1, "reset must coalesce into 1 emit");

      // Regression: lower-order remote view.route without routeSlugs/hashFormat must not shadow builtin metadata
      registry.registerSlot({
        id: "route.remote-override",
        slot: "view.route",
        pluginId: "manifest:remote",
        navKey: "custom_tables",
        order: 5,
      });
      registry.registerSlot({
        id: "route.builtin-custom-tables",
        slot: "view.route",
        pluginId: "builtin:custom",
        navKey: "custom_tables",
        order: 50,
        routeSlugs: ["custom-tables", "ct"],
        hashFormat: "tables",
      });
      assert.equal(registry.getSlugForNav("custom_tables"), "custom-tables");
      assert.equal(registry.getHashFormatForNav("custom_tables"), "tables");
    } finally {
      unsub();
    }
  });
});
