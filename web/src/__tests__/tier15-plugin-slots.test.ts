import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  TABLE_PLUGIN_SLOT_KINDS,
  TablePluginSlotError,
  TablePluginSlotRegistry,
} from "../components/tables/table-plugin-slots.ts";
import {
  HOST_SDK_EXPORT_SYMBOLS,
  HOST_SDK_GLOBAL_KEY,
  HOST_SDK_VERSION,
  getHostSDKFacade,
  hasHostSDKFacadeSymbol,
  installHostSDKFacadeGlobal,
} from "../shell/plugin-host-facade.ts";
import {
  type TrustedEsmPluginModule,
  checkHostSdkCompatibility,
  clearTrustedEsmModuleCache,
  loadTrustedEsmPlugin,
  satisfiesHostSdkRange,
  validateTrustedEsmEntryUrl,
} from "../shell/trusted-esm-loader.ts";

const VALID_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OFFICIAL_ENTRY = `/api/v1/ext/trusted-esm/plugin-tables-pro/${VALID_SHA}/entry.mjs`;

afterEach(() => {
  clearTrustedEsmModuleCache();
});

describe("Host SDK Facade symbol regression guard", () => {
  it("pins HOST_SDK_VERSION=1.1.0 and exposes every guaranteed CI export symbol", () => {
    assert.equal(HOST_SDK_VERSION, "1.1.0");
    const facade = getHostSDKFacade();
    assert.equal(facade.sdkVersion, "1.1.0");
    assert.equal(Object.isFrozen(facade), true);

    for (const sym of HOST_SDK_EXPORT_SYMBOLS) {
      assert.equal(
        hasHostSDKFacadeSymbol(facade, sym),
        true,
        `HostSDKFacade regression: missing required symbol ${sym}`,
      );
    }

    const sandboxGlobal: Record<string, unknown> = {};
    installHostSDKFacadeGlobal(sandboxGlobal);
    assert.equal(sandboxGlobal[HOST_SDK_GLOBAL_KEY], facade);
  });
});

describe("Tier 1.5 Trusted ESM loader security & fallback", () => {
  it("validates strict same-origin /api/v1/ext/trusted-esm/ URLs and rejects traversal or external origins", () => {
    const parsed = validateTrustedEsmEntryUrl(OFFICIAL_ENTRY);
    assert.ok(parsed);
    assert.equal(parsed.pluginId, "plugin-tables-pro");
    assert.equal(parsed.sha256, VALID_SHA);
    assert.equal(parsed.asset, "entry.mjs");

    const badUrls = [
      "https://evil.example/api/v1/ext/trusted-esm/plugin-tables-pro/" + VALID_SHA + "/entry.mjs",
      "//evil.example/entry.mjs",
      "javascript:alert(1)",
      "data:text/javascript,alert(1)",
      `/api/v1/ext/trusted-esm/plugin-tables-pro/${VALID_SHA}/../escape.mjs`,
      `/api/v1/ext/trusted-esm/plugin-tables-pro/${VALID_SHA}/index.html`,
      `/api/v1/ext/trusted-esm/plugin-tables-pro/short-sha/entry.mjs`,
      `/api/v1/ext/trusted-esm/plugin-tables-pro/${VALID_SHA}/entry.mjs?token=1`,
    ];
    for (const bad of badUrls) {
      assert.equal(validateTrustedEsmEntryUrl(bad), null, `expected invalid URL rejected: ${bad}`);
    }
  });

  it("evaluates SemVer hostSdkRange accurately", () => {
    assert.equal(satisfiesHostSdkRange("1.0.0", ">=1.0.0 <2.0.0"), true);
    assert.equal(satisfiesHostSdkRange("1.4.2", "^1.0.0"), true);
    assert.equal(satisfiesHostSdkRange("1.0.9", "~1.0.0"), true);
    assert.equal(satisfiesHostSdkRange("2.0.0", ">=1.0.0 <2.0.0"), false);
    assert.equal(satisfiesHostSdkRange("0.9.9", ">=1.0.0 <2.0.0"), false);
    assert.equal(checkHostSdkCompatibility("1.0.0", "bad-range").compatible, false);
  });

  it("loads official signed ESM plugin, invokes activate(), caches result, and falls back safely on errors", async () => {
    let activatedWith = "";
    let importCalls = 0;

    const importer = async (): Promise<TrustedEsmPluginModule> => {
      importCalls++;
      return {
        default: { name: "TablesPro" },
        activate(host) {
          activatedWith = host.sdkVersion;
        },
      };
    };

    const res1 = await loadTrustedEsmPlugin(
      {
        pluginId: "plugin-tables-pro",
        version: "1.0.0",
        renderMode: "trusted_esm",
        entryUrl: OFFICIAL_ENTRY,
        hostSdkRange: ">=1.0.0 <2.0.0",
        officialSigned: true,
        fallbackViewId: "tables-lite-fallback",
      },
      { importer },
    );
    assert.equal(res1.status, "loaded");
    if (res1.status === "loaded") {
      assert.equal(res1.fromCache, false);
      assert.equal(res1.sha256, VALID_SHA);
    }
    assert.equal(activatedWith, HOST_SDK_VERSION);
    assert.equal(importCalls, 1);

    // Second load serves from cache.
    const res2 = await loadTrustedEsmPlugin(
      {
        pluginId: "plugin-tables-pro",
        version: "1.0.0",
        renderMode: "trusted_esm",
        entryUrl: OFFICIAL_ENTRY,
        hostSdkRange: ">=1.0.0 <2.0.0",
        officialSigned: true,
      },
      { importer },
    );
    assert.equal(res2.status, "loaded");
    if (res2.status === "loaded") {
      assert.equal(res2.fromCache, true);
    }
    assert.equal(importCalls, 1);

    // Unsigned third-party plugin MUST fallback (never loaded).
    const resUnsigned = await loadTrustedEsmPlugin(
      {
        pluginId: "plugin-tables-pro",
        version: "1.0.0",
        renderMode: "trusted_esm",
        entryUrl: OFFICIAL_ENTRY,
        hostSdkRange: ">=1.0.0 <2.0.0",
        officialSigned: false,
        fallbackViewId: "tables-lite-fallback",
      },
      { importer },
    );
    assert.equal(resUnsigned.status, "fallback");
    if (resUnsigned.status === "fallback") {
      assert.equal(resUnsigned.reason, "unsigned_or_third_party");
      assert.equal(resUnsigned.fallbackViewId, "tables-lite-fallback");
    }

    // Incompatible hostSdkRange MUST safely degrade to fallback view.
    const resIncompat = await loadTrustedEsmPlugin(
      {
        pluginId: "plugin-tables-pro",
        version: "2.0.0",
        renderMode: "trusted_esm",
        entryUrl: OFFICIAL_ENTRY,
        hostSdkRange: ">=2.0.0 <3.0.0",
        officialSigned: true,
        fallbackViewId: "tables-lite-fallback",
      },
      { importer },
    );
    assert.equal(resIncompat.status, "fallback");
    if (resIncompat.status === "fallback") {
      assert.equal(resIncompat.reason, "incompatible_host_sdk");
    }

    // Runtime import failure MUST safely degrade to fallback view (zero white-screen crash).
    clearTrustedEsmModuleCache();
    const resCrash = await loadTrustedEsmPlugin(
      {
        pluginId: "plugin-tables-pro",
        version: "1.0.0",
        renderMode: "trusted_esm",
        entryUrl: OFFICIAL_ENTRY,
        hostSdkRange: ">=1.0.0 <2.0.0",
        officialSigned: true,
        fallbackViewId: "tables-lite-fallback",
      },
      {
        importer: async () => {
          throw new Error("network 503");
        },
      },
    );
    assert.equal(resCrash.status, "fallback");
    if (resCrash.status === "fallback") {
      assert.equal(resCrash.reason, "load_error");
      assert.equal(resCrash.fallbackViewId, "tables-lite-fallback");
    }
  });
});

describe("In-table 4 standard plugin extension slots", () => {
  it("registers, queries, notifies, and disposes across all 4 slot kinds with official ESM & third-party Tier 1/2", () => {
    assert.deepEqual(TABLE_PLUGIN_SLOT_KINDS, [
      "table.fieldRenderer",
      "table.view",
      "table.recordSidebar",
      "table.dataSource",
    ]);

    const reg = new TablePluginSlotRegistry("1.0.0");
    let notifications = 0;
    const unsub = reg.subscribe(() => {
      notifications++;
    });

    // 1. Official Tier 1.5 ESM field renderer
    const disposeField = reg.register({
      id: "tables-pro:currency-fx",
      pluginId: "plugin-tables-pro",
      slot: "table.fieldRenderer",
      label: "FX Currency Cell",
      renderMode: "trusted_esm",
      officialSigned: true,
      entryUrl: OFFICIAL_ENTRY,
      hostSdkRange: ">=1.0.0 <2.0.0",
      fieldTypes: ["currency"],
      supportsEditor: true,
      order: 10,
    });

    // 2. Official Tier 1.5 ESM custom view
    reg.register({
      id: "tables-pro:pivot-view",
      pluginId: "plugin-tables-pro",
      slot: "table.view",
      label: "Pivot Matrix",
      renderMode: "trusted_esm",
      officialSigned: true,
      entryUrl: OFFICIAL_ENTRY,
      hostSdkRange: ">=1.0.0 <2.0.0",
      viewKind: "pivot",
      supportsGroupBy: true,
      order: 20,
    });

    // 3. Third-party Tier 1 Tone IR record sidebar
    reg.register({
      id: "acme:crm-sidebar",
      pluginId: "acme-crm",
      slot: "table.recordSidebar",
      label: "CRM Context",
      title: "Customer Timeline",
      renderMode: "tone_ir",
      toneIrKind: "crm.timeline_card",
      requiresCellSources: true,
      order: 30,
    });

    // 4. Third-party Tier 2 Sandboxed iframe data source
    reg.register({
      id: "feishu:bitable-source",
      pluginId: "ext-conn-feishu-bitable",
      slot: "table.dataSource",
      label: "Feishu Bitable",
      renderMode: "sandboxed_iframe",
      entryUrl: "/api/v1/ext/routes/ext-conn-feishu-bitable/setup.html",
      provider: "feishu_bitable",
      supportsDiscoverSchema: true,
      supportsWriteback: true,
      backingMode: "external_projection",
      order: 40,
    });

    assert.equal(reg.getSnapshot().count, 4);
    assert.equal(notifications, 4);
    assert.equal(reg.getBySlot("table.fieldRenderer", { fieldType: "currency" }).length, 1);
    assert.equal(reg.getBySlot("table.fieldRenderer", { fieldType: "date" }).length, 0);
    assert.equal(reg.getBySlot("table.view", { viewKind: "pivot" }).length, 1);
    assert.equal(reg.getBySlot("table.recordSidebar").length, 1);
    assert.equal(reg.getBySlot("table.dataSource", { provider: "feishu_bitable" }).length, 1);

    // Idempotent disposal & plugin-wide cleanup
    disposeField();
    disposeField();
    assert.equal(reg.getBySlot("table.fieldRenderer").length, 0);
    assert.equal(reg.unregisterPlugin("plugin-tables-pro"), 1);
    assert.equal(reg.getSnapshot().count, 2);

    unsub();
  });

  it("hard-rejects third-party plugins claiming trusted_esm or unsafe iframe URLs", () => {
    const reg = new TablePluginSlotRegistry("1.0.0");

    assert.throws(
      () =>
        reg.register({
          id: "evil:field",
          pluginId: "evil-third-party",
          slot: "table.fieldRenderer",
          label: "Evil Field",
          renderMode: "trusted_esm",
          officialSigned: false,
          entryUrl: `/api/v1/ext/trusted-esm/evil-third-party/${VALID_SHA}/evil.mjs`,
          hostSdkRange: ">=1.0.0 <2.0.0",
          fieldTypes: ["text"],
        }),
      (err: unknown) =>
        err instanceof TablePluginSlotError &&
        err.code === "TRUSTED_ESM_REQUIRES_OFFICIAL_SIGNATURE",
    );

    assert.throws(
      () =>
        reg.register({
          id: "evil:iframe",
          pluginId: "evil-third-party",
          slot: "table.recordSidebar",
          label: "Evil Sidebar",
          title: "Evil",
          renderMode: "sandboxed_iframe",
          entryUrl: "javascript:alert(1)",
        }),
      (err: unknown) => err instanceof TablePluginSlotError && err.code === "INVALID_IFRAME_ENTRY",
    );
  });
});
