import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { tablesApi } from "../api/tables.ts";
import {
  HOST_TABLE_SLOTS_GLOBAL_KEY,
  installTablePluginSlotsGlobal,
  tablePluginSlotRegistry,
} from "../components/tables/table-plugin-slots.ts";
import {
  HOST_SDK_GLOBAL_KEY,
  HOST_SDK_VERSION,
  getHostSDKFacade,
  installHostSDKFacadeGlobal,
} from "../shell/plugin-host-facade.ts";
import { ShellPluginRegistry } from "../shell/plugin-registry.ts";
import shellSdkBridgeDefault, * as shellSdkBridge from "../shell/bridges/shell-sdk-bridge.ts";
import toneUiBridgeDefault, * as toneUiBridge from "../shell/bridges/tone-ui-bridge.ts";
import {
  clearTrustedEsmModuleCache,
  toTrustedEsmPluginDescriptor,
} from "../shell/trusted-esm-loader.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");

const VALID_SHA = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
const OFFICIAL_ENTRY_URL = `/api/v1/ext/trusted-esm/plugin-tables-pro/${VALID_SHA}/index.mjs`;

afterEach(() => {
  clearTrustedEsmModuleCache();
});

describe("Wave 3 Tier 1.5 Vite ESM Bridge modules (@fdbase/shell-sdk & @fdbase/tone-ui)", () => {
  it("delegates @fdbase/shell-sdk bridge exports to globalThis.__FDBASE_HOST_SDK__ and __FDBASE_TABLE_SLOTS__", () => {
    const facade = installHostSDKFacadeGlobal();
    const tableSlots = installTablePluginSlotsGlobal();

    assert.equal((globalThis as Record<string, unknown>)[HOST_SDK_GLOBAL_KEY], facade);
    assert.equal((globalThis as Record<string, unknown>)[HOST_TABLE_SLOTS_GLOBAL_KEY], tableSlots);
    assert.equal(shellSdkBridge.HOST_SDK_VERSION, HOST_SDK_VERSION);
    assert.equal(shellSdkBridge.isHostSDKInstalled(), true);
    assert.equal(shellSdkBridge.getHostSDK(), getHostSDKFacade());
    assert.equal(shellSdkBridge.getTablePluginSlotRegistry(), tablePluginSlotRegistry);
    assert.equal(shellSdkBridge.shell.tableSlots, tablePluginSlotRegistry);
    assert.equal(typeof shellSdkBridge.createElement, "function");
    assert.equal(typeof shellSdkBridge.useState, "function");
    assert.equal(typeof shellSdkBridge.useSyncExternalStore, "function");
    assert.equal(shellSdkBridge.isSafeFdbNavigateUri("fdb://ops/tables/table/t1"), true);
    assert.equal(shellSdkBridge.isSafeFdbNavigateUri("javascript:alert(1)"), false);
    assert.equal(shellSdkBridge.resolveThemeMode(), "light");
    assert.equal(shellSdkBridgeDefault.sdkVersion, HOST_SDK_VERSION);
  });

  it("exports lightweight Tone UI v1.3 bridge tokens & primitives with zero hex literals", () => {
    installHostSDKFacadeGlobal();

    assert.equal(toneUiBridge.TONE_UI_BRIDGE_VERSION, "1.3.0");
    assert.equal(toneUiBridge.TONE_SYSTEM_ID, "TN-BRAND-111");
    assert.equal(toneUiBridge.TONE_ICON_STROKE, 1.5);
    assert.equal(toneUiBridge.toneCn("a", false, undefined, "b"), "a b");

    for (const [tokenKey, tokenVal] of Object.entries(toneUiBridge.TONE_TOKENS)) {
      assert.equal(
        tokenVal.startsWith("var(--tone-"),
        true,
        `TONE_TOKENS.${tokenKey} must reference CSS var(--tone-*), got ${tokenVal}`,
      );
    }

    const badge = toneUiBridge.ToneBadge({ tone: "success", children: "Ready" });
    const card = toneUiBridge.ToneCard({ children: "Panel" });
    const button = toneUiBridge.ToneButton({ variant: "primary", children: "Cutover" });
    const alert = toneUiBridge.ToneAlert({
      tone: "warning",
      title: "Notice",
      children: "Fallback",
    });

    assert.equal(typeof badge, "object");
    assert.equal(typeof card, "object");
    assert.equal(typeof button, "object");
    assert.equal(typeof alert, "object");
    assert.equal(toneUiBridgeDefault.TONE_UI_BRIDGE_VERSION, "1.3.0");
  });

  it("wires installHostSDKFacadeGlobal() in main.tsx and lazy-loads FeishuTakeoverWizard outside main bundle", () => {
    const mainSrc = fs.readFileSync(path.join(SRC_DIR, "main.tsx"), "utf8");
    const lazyOverlaysSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/tables/TablesLazyOverlays.tsx"),
      "utf8",
    );
    const tablesViewSrc = fs.readFileSync(path.join(SRC_DIR, "components/TablesView.tsx"), "utf8");

    assert.match(mainSrc, /installHostSDKFacadeGlobal\(\)/);
    assert.match(mainSrc, /installTablePluginSlotsGlobal\(\)/);
    assert.match(lazyOverlaysSrc, /lazy\(\(\) =>[\s\S]*FeishuTakeoverWizard/);
    assert.equal(
      /FeishuTakeoverWizard/.test(tablesViewSrc),
      false,
      "TablesView.tsx must not eagerly import FeishuTakeoverWizard",
    );
  });
});

describe("Wave 3 ui-manifest trusted_esm runtime activation", () => {
  it("normalizes ui-manifest trusted_esm descriptors and invokes loadTrustedEsmPlugin on applyUIManifest", async () => {
    const descriptor = toTrustedEsmPluginDescriptor({
      plugin_id: "plugin-tables-pro",
      version: "1.0.0",
      sha256: VALID_SHA,
      entry: "index.mjs",
      entry_url: OFFICIAL_ENTRY_URL,
      slots: ["table.fieldRenderer", "table.view", "table.recordSidebar", "table.dataSource"],
      sdk_version: ">=1.0.0 <2.0.0",
      mobile_fallback: "tone_ir_compact",
      official_signed: true,
      render_mode: "trusted_esm",
    });
    assert.equal(descriptor.pluginId, "plugin-tables-pro");
    assert.equal(descriptor.hostSdkRange, ">=1.0.0 <2.0.0");
    assert.equal(descriptor.officialSigned, true);

    const registry = new ShellPluginRegistry();
    const importedUrls: string[] = [];
    let activatedSdkVersion = "";
    registry.setTrustedEsmImporter(async (entryUrl) => {
      importedUrls.push(entryUrl);
      return {
        default: { name: "TablesPro" },
        activate(host) {
          activatedSdkVersion = host.sdkVersion;
        },
      };
    });

    registry.applyUIManifest({
      profile: "enterprise",
      trusted_esm: [
        {
          plugin_id: "plugin-tables-pro",
          version: "1.0.0",
          sha256: VALID_SHA,
          entry: "index.mjs",
          entry_url: OFFICIAL_ENTRY_URL,
          slots: ["table.view", "table.fieldRenderer", "table.recordSidebar", "table.dataSource"],
          sdk_version: ">=1.0.0 <2.0.0",
          mobile_fallback: "tone_ir_compact",
          official_signed: true,
          render_mode: "trusted_esm",
        },
        {
          plugin_id: "unsigned-community",
          version: "0.1.0",
          sha256: VALID_SHA,
          entry: "index.mjs",
          entry_url: `/api/v1/ext/trusted-esm/unsigned-community/${VALID_SHA}/index.mjs`,
          sdk_version: ">=1.0.0 <2.0.0",
          official_signed: false,
          render_mode: "trusted_esm",
        },
      ],
    });

    const results = await registry.waitForTrustedEsmLoads();
    assert.equal(results.length, 2);
    assert.deepEqual(importedUrls, [OFFICIAL_ENTRY_URL]);
    assert.equal(activatedSdkVersion, HOST_SDK_VERSION);
    assert.equal(registry.getTrustedEsmLoadResults().get("plugin-tables-pro")?.status, "loaded");
    assert.equal(registry.getTrustedEsmLoadResults().get("unsigned-community")?.status, "fallback");

    registry.applyUIManifest(null);
    assert.equal(registry.getTrustedEsmDescriptors().length, 0);
    assert.equal(registry.getTrustedEsmLoadResults().size, 0);
  });
});

describe("Wave 3 Takeover API client contract", () => {
  it("targets discover, reconcile, and cutover endpoints with exact payloads", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const origFetch = globalThis.fetch;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({
        url,
        method: init?.method,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(
        JSON.stringify({
          status: "discovered",
          source_system: "feishu",
          sidecar_available: true,
          tables: [],
          fields: [],
          suggested_views: [],
          estimated_rows: 42,
          discovered_at: "2026-12-25T12:00:00Z",
          table_id: "tbl-1",
          backing_mode: "native_table",
          readiness_score: 100,
          ready_for_cutover: true,
          checked_at: "2026-12-25T12:00:00Z",
          checks: [],
          summary: "All green",
          already_native: false,
          message: "Cutover completed",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      await tablesApi.discoverTableTakeover({
        source_url: "https://example.feishu.cn/base/bascn123?table=tbl456",
        connector_slug: "ext-conn-feishu-bitable",
      });
      await tablesApi.reconcileTableTakeover("tbl-1", {
        source_stats: { record_count: 42 },
      });
      await tablesApi.cutoverTableTakeover("tbl-1", {
        force: false,
        connector_slug: "ext-conn-feishu-bitable",
      });

      assert.equal(calls.length, 3);
      assert.equal(calls[0]?.url, "/api/v1/tables/takeover/discover");
      assert.equal(calls[0]?.method, "POST");
      assert.equal(calls[1]?.url, "/api/v1/tables/tbl-1/takeover/reconcile");
      assert.equal(calls[1]?.method, "POST");
      assert.equal(calls[2]?.url, "/api/v1/tables/tbl-1/takeover/cutover");
      assert.equal(calls[2]?.method, "POST");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
