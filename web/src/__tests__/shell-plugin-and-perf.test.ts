import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { shellApi } from "../api/shell.ts";
import { createHubStreamingStore } from "../components/hub/streaming-store.ts";
import { clearEtagCache, createAbortRegistry, requestJSON } from "../lib/http.ts";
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
    assert.equal(minSnap.isNavEnabled("hub"), true);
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
});
