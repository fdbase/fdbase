import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";
import { getHostSDKFacade, hasHostSDKFacadeSymbol } from "../shell/plugin-host-facade.ts";
import type { TrustedEsmLoadResult } from "../shell/trusted-esm-loader.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

describe("Wave 1 Tier 1.5 HostSDKFacade (api/events/approvals)", () => {
  it("exposes api, events, and approvals surfaces on frozen HostSDKFacade", () => {
    const facade = getHostSDKFacade();
    for (const sym of [
      "api.request",
      "api.get",
      "api.post",
      "events.subscribe",
      "events.emit",
      "approvals.listPending",
      "approvals.decide",
    ]) {
      assert.equal(hasHostSDKFacadeSymbol(facade, sym), true, `missing ${sym}`);
    }
  });

  it("delivers events.emit to subscribers and isolates throwing listeners", () => {
    const facade = getHostSDKFacade();
    const seen: unknown[] = [];
    const unsub1 = facade.events.subscribe("tables.row.updated", () => {
      throw new Error("boom listener");
    });
    const unsub2 = facade.events.subscribe("tables.row.updated", (detail) => {
      seen.push(detail);
    });
    try {
      facade.events.emit("tables.row.updated", { rowId: "r-42" });
      assert.deepEqual(seen, [{ rowId: "r-42" }]);
    } finally {
      unsub1();
      unsub2();
    }
    facade.events.emit("tables.row.updated", { rowId: "r-43" });
    assert.deepEqual(seen, [{ rowId: "r-42" }]);
  });

  it("blocks unsafe paths and invalid plugin slugs in HostSDKFacade.api.request", async () => {
    const facade = getHostSDKFacade();
    await assert.rejects(
      () => facade.api.get("../evil", "/rows"),
      /Invalid plugin slug/,
    );
    await assert.rejects(
      () => facade.api.get("plugin-tables-pro", "https://evil.example/leak"),
      /Unsafe relative path/,
    );
    await assert.rejects(
      () => facade.api.get("plugin-tables-pro", "//evil.example/leak"),
      /Unsafe relative path/,
    );
    await assert.rejects(
      () => facade.api.get("plugin-tables-pro", "/api/v1/../auth/me"),
      /Unsafe relative path/,
    );
  });
});

describe("Wave 1 TrustedEsmMountBoundary", () => {
  let vite: ViteDevServer;
  let TrustedEsmMountBoundary: React.ComponentType<Record<string, unknown>>;

  before(async () => {
    vite = await createTestViteServer(WEB_ROOT);
    const mod = await vite.ssrLoadModule("/src/shell/TrustedEsmMountBoundary.tsx");
    TrustedEsmMountBoundary = mod.TrustedEsmMountBoundary;
  });

  after(async () => {
    await vite?.close();
  });

  it("renders fallback when loadResult is missing or in fallback status", () => {
    const fallbackRes: TrustedEsmLoadResult = {
      status: "fallback",
      pluginId: "plugin-tables-pro",
      fallbackViewId: "tables",
      reason: "load_error",
      detail: "simulated load failure",
    };
    const html = renderToStaticMarkup(
      React.createElement(TrustedEsmMountBoundary, {
        pluginId: "plugin-tables-pro",
        loadResult: fallbackRes,
        fallback: React.createElement("div", { "data-testid": "fallback-grid" }, "Builtin Grid"),
      }),
    );
    assert.match(html, /data-testid="fallback-grid"/);
    assert.match(html, /Builtin Grid/);
  });

  it("renders a React component export from a loaded Trusted ESM plugin", () => {
    const loadedRes: TrustedEsmLoadResult = {
      status: "loaded",
      pluginId: "plugin-tables-pro",
      sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      fromCache: false,
      entryUrl:
        "/api/v1/ext/trusted-esm/plugin-tables-pro/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/entry.mjs",
      module: {
        default: (props: Record<string, unknown>) =>
          React.createElement(
            "section",
            { "data-testid": "trusted-esm-react-view" },
            `Mounted ${String(props.pluginId)}:${String(props.slotId)}`,
          ),
      },
    };
    const html = renderToStaticMarkup(
      React.createElement(TrustedEsmMountBoundary, {
        pluginId: "plugin-tables-pro",
        loadResult: loadedRes,
        mountProps: { slotId: "table.view_renderer" },
        fallback: React.createElement("div", null, "Fallback"),
      }),
    );
    assert.match(html, /data-testid="trusted-esm-react-view"/);
    assert.match(html, /Mounted plugin-tables-pro:table\.view_renderer/);
  });

  it("renders imperative mount host container when module exports mount()", () => {
    const loadedRes: TrustedEsmLoadResult = {
      status: "loaded",
      pluginId: "plugin-tables-pro",
      sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      fromCache: false,
      entryUrl:
        "/api/v1/ext/trusted-esm/plugin-tables-pro/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/entry.mjs",
      module: {
        mount() {
          return () => undefined;
        },
      },
    };
    const html = renderToStaticMarkup(
      React.createElement(TrustedEsmMountBoundary, {
        pluginId: "plugin-tables-pro",
        loadResult: loadedRes,
        mountProps: { slotId: "table.view_renderer" },
        fallback: React.createElement("div", null, "Fallback"),
      }),
    );
    assert.match(html, /data-trusted-esm-plugin="plugin-tables-pro"/);
    assert.match(html, /data-trusted-esm-slot="table\.view_renderer"/);
  });
});
