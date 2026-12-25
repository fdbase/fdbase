import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  FALLBACK_EXTENSION_PRESETS,
  MINIMAL_BASE_PRESET_ID,
  extensionsControlApi,
  filterFallbackPresets,
  localizePresetText,
  normalizePresetApplyPlan,
  refreshShellUIManifest,
  resolveRecommendedPresetId,
} from "../api/extensions-control.ts";
import type { UIManifestResponse } from "../api/shell.ts";
import {
  canRegistryInstallItem,
  canRegistryUninstallItem,
  resolveBuiltinModuleLabel,
} from "../components/dev-studio/extension-module-labels.ts";
import { ApiError, clearEtagCache } from "../lib/http.ts";
import { classifyHumanError, formatHumanError } from "../lib/human-error.ts";
import { en } from "../lib/locales/en.ts";
import { zhCN, type TranslationKey } from "../lib/locales/zh-CN.ts";
import type { ExtensionCatalogItem } from "../types/extensions.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");
const originalFetch = globalThis.fetch;

function makeTranslator(dict: Record<string, string>) {
  return (key: TranslationKey, vars?: Record<string, string | number>): string => {
    const template = dict[key] ?? key;
    if (!vars) return template;
    return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
      const val = vars[name];
      return val === undefined ? "" : String(val);
    });
  };
}

interface CapturedRequest {
  url: string;
  method: string;
  body?: unknown;
}

function mockFetch(
  handler: (req: CapturedRequest) => Response | Promise<Response>,
): CapturedRequest[] {
  const calls: CapturedRequest[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown;
    if (typeof init?.body === "string") {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    const req: CapturedRequest = { url, method, body: parsedBody };
    calls.push(req);
    return handler(req);
  }) as typeof fetch;
  return calls;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearEtagCache();
});

describe("extensionsControlApi HTTP contract & active ui-manifest refresh", () => {
  it("fetches builtin modules and triggers active ui-manifest refresh on enable/disable", async () => {
    const appliedManifests: Array<UIManifestResponse | null> = [];
    const fakeRegistry = {
      applyUIManifest(manifest: UIManifestResponse | null) {
        appliedManifests.push(manifest);
      },
    };

    const calls = mockFetch((req) => {
      if (req.url === "/api/v1/extensions/builtin" && req.method === "GET") {
        return jsonRes({
          items: [
            { slug: "kb", enabled: true, core_locked: true, source: "profile" },
            { slug: "workflows", enabled: false, core_locked: false, source: "manual" },
          ],
          active_preset_id: "personal-ai-starter",
        });
      }
      if (req.url === "/api/v1/extensions/builtin/workflows/enable" && req.method === "POST") {
        return jsonRes({
          module: { slug: "workflows", enabled: true, core_locked: false },
        });
      }
      if (req.url === "/api/v1/extensions/builtin/workflows/disable" && req.method === "POST") {
        return jsonRes({
          module: { slug: "workflows", enabled: false, core_locked: false },
        });
      }
      if (req.url === "/api/v1/extensions/ui-manifest" && req.method === "GET") {
        return jsonRes({
          profile: "personal",
          capabilities: { workflows: true },
          extensions: [{ slug: "workflows", enabled: true }],
          slots: [],
        });
      }
      return jsonRes({ detail: "not found" }, 404);
    });

    const list = await extensionsControlApi.listBuiltinModules();
    assert.equal(list.items.length, 2);
    assert.equal(list.items[0]?.core_locked, true);
    assert.equal(list.active_preset_id, "personal-ai-starter");

    const enabled = await extensionsControlApi.enableBuiltinModule("workflows", {
      registry: fakeRegistry,
    });
    assert.equal(enabled.enabled, true);
    assert.equal(appliedManifests.length, 1);
    assert.equal(appliedManifests[0]?.profile, "personal");

    const disabled = await extensionsControlApi.disableBuiltinModule("workflows", {
      registry: fakeRegistry,
    });
    assert.equal(disabled.enabled, false);
    assert.equal(appliedManifests.length, 2);
    assert.equal(
      calls.filter((c) => c.url === "/api/v1/extensions/ui-manifest").length,
      2,
      "Each enable/disable mutation must actively fetch ui-manifest",
    );
  });

  it("handles preset listing, dry_run preview without manifest refresh, and real apply with manifest refresh", async () => {
    const appliedManifests: Array<UIManifestResponse | null> = [];
    const fakeRegistry = {
      applyUIManifest(manifest: UIManifestResponse | null) {
        appliedManifests.push(manifest);
      },
    };

    const calls = mockFetch((req) => {
      if (req.url === "/api/v1/extensions/presets?mode=opc" && req.method === "GET") {
        return jsonRes({
          items: [
            {
              id: "personal-workspace",
              mode: "opc",
              name: { en: "Personal Workspace", "zh-CN": "个人全能工作台" },
              builtin_modules: { enable: ["workflows", "projects"], disable: [] },
              plugins: ["ext-conn-notion"],
              templates: [],
            },
          ],
          active_preset_id: "personal-ai-starter",
        });
      }
      if (req.url === "/api/v1/extensions/presets/apply" && req.method === "POST") {
        const body = req.body as { preset_id: string; dry_run: boolean };
        return jsonRes({
          preset_id: body.preset_id,
          dry_run: body.dry_run,
          applied: !body.dry_run,
          enable_builtin: ["workflows", "projects"],
          disable_builtin: [],
          install_plugins: ["ext-conn-notion"],
          preserves_data: true,
        });
      }
      if (req.url === "/api/v1/extensions/ui-manifest") {
        return jsonRes({ profile: "personal", extensions: [], slots: [] });
      }
      return jsonRes({}, 404);
    });

    const list = await extensionsControlApi.listExtensionPresets("opc");
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0]?.id, "personal-workspace");
    assert.equal(list.degraded, undefined);

    const preview = await extensionsControlApi.applyExtensionPreset(
      { preset_id: "personal-workspace", dry_run: true },
      { registry: fakeRegistry },
    );
    assert.equal(preview.dry_run, true);
    assert.equal(preview.applied, false);
    assert.deepEqual(preview.enable_builtin, ["workflows", "projects"]);
    assert.deepEqual(preview.install_plugins, ["ext-conn-notion"]);
    assert.equal(preview.preserves_data, true);
    assert.equal(appliedManifests.length, 0, "dry_run must not refresh ui-manifest");

    const applied = await extensionsControlApi.applyExtensionPreset(
      { preset_id: "personal-workspace", dry_run: false },
      { registry: fakeRegistry },
    );
    assert.equal(applied.dry_run, false);
    assert.equal(applied.applied, true);
    assert.equal(appliedManifests.length, 1, "real preset apply must refresh ui-manifest");
    assert.equal(
      calls.some((c) => c.url === "/api/v1/extensions/ui-manifest"),
      true,
    );
  });

  it("installs and uninstalls registry plugins and triggers active ui-manifest refresh", async () => {
    const appliedManifests: Array<UIManifestResponse | null> = [];
    const fakeRegistry = {
      applyUIManifest(manifest: UIManifestResponse | null) {
        appliedManifests.push(manifest);
      },
    };

    const calls = mockFetch((req) => {
      if (req.url === "/api/v1/extensions/registry/install" && req.method === "POST") {
        return jsonRes({
          slug: "ext-conn-notion",
          installed: true,
          started: true,
          installed_dependencies: ["ext-base-auth"],
        });
      }
      if (req.url === "/api/v1/extensions/registry/uninstall" && req.method === "POST") {
        return jsonRes({
          slug: "ext-conn-notion",
          removed: true,
          data_preserved: true,
        });
      }
      if (req.url === "/api/v1/extensions/ui-manifest") {
        return jsonRes({ profile: "enterprise", extensions: [], slots: [] });
      }
      return jsonRes({}, 404);
    });

    const installRes = await extensionsControlApi.installRegistryPlugin(
      { slug: "ext-conn-notion", auto_start: true },
      { registry: fakeRegistry },
    );
    assert.equal(installRes.installed, true);
    assert.deepEqual(installRes.installed_dependencies, ["ext-base-auth"]);
    assert.deepEqual(calls[0]?.body, { slug: "ext-conn-notion", auto_start: true });
    assert.equal(appliedManifests.length, 1);

    const uninstallRes = await extensionsControlApi.uninstallRegistryPlugin(
      { slug: "ext-conn-notion" },
      { registry: fakeRegistry },
    );
    assert.equal(uninstallRes.removed, true);
    assert.equal(uninstallRes.data_preserved, true);
    assert.equal(appliedManifests.length, 2);
  });

  it("normalizes exact Wave 2 P0-3 backend payloads (enable_builtin_modules, disable_builtin_modules, skipped_items, install_order, schema_preserved)", async () => {
    const fakeRegistry = { applyUIManifest: () => {} };
    mockFetch((req) => {
      if (req.url === "/api/v1/extensions/presets/apply" && req.method === "POST") {
        return jsonRes({
          preset_id: "personal-workspace",
          dry_run: true,
          applied: false,
          plan: {
            enable_builtin_modules: ["workflows", "projects"],
            disable_builtin_modules: ["meetings"],
            install_plugins: ["ext-conn-notion"],
            install_templates: ["sales-crm-starter"],
            apply_theme: "tone-light",
            skipped_items: [
              { kind: "plugin", slug: "ext-already", reason: "already_installed" },
              { kind: "builtin", slug: "kb", reason: "core_locked" },
            ],
          },
        });
      }
      if (req.url === "/api/v1/extensions/registry/install" && req.method === "POST") {
        return jsonRes({
          slug: "ext-conn-notion",
          installed: true,
          install_order: ["ext-dep-auth", "ext-conn-notion"],
        });
      }
      if (req.url === "/api/v1/extensions/registry/uninstall" && req.method === "POST") {
        return jsonRes({
          slug: "ext-conn-notion",
          uninstalled: true,
          schema_preserved: true,
        });
      }
      if (req.url === "/api/v1/extensions/ui-manifest") {
        return jsonRes({ profile: "personal", extensions: [], slots: [] });
      }
      return jsonRes({}, 404);
    });

    const plan = await extensionsControlApi.applyExtensionPreset(
      { preset_id: "personal-workspace", dry_run: true },
      { registry: fakeRegistry },
    );
    assert.deepEqual(plan.enable_builtin, ["workflows", "projects"]);
    assert.deepEqual(plan.disable_builtin, ["meetings"]);
    assert.deepEqual(plan.install_plugins, ["ext-conn-notion"]);
    assert.deepEqual(plan.install_templates, ["sales-crm-starter"]);
    assert.equal(plan.apply_theme, "tone-light");
    assert.deepEqual(plan.skipped, ["ext-already (already_installed)", "kb (core_locked)"]);

    const inst = await extensionsControlApi.installRegistryPlugin(
      { slug: "ext-conn-notion" },
      { registry: fakeRegistry },
    );
    assert.deepEqual(inst.installed_dependencies, ["ext-dep-auth"]);

    const uninst = await extensionsControlApi.uninstallRegistryPlugin(
      { slug: "ext-conn-notion" },
      { registry: fakeRegistry },
    );
    assert.equal(uninst.removed, true);
    assert.equal(uninst.data_preserved, true);
  });

  it("degrades gently on HTTP 404/405 with built-in 4 official fallback presets and dry_run preview", async () => {
    mockFetch(() => jsonRes({ detail: "Not Found" }, 404));

    const builtins = await extensionsControlApi.listBuiltinModules();
    assert.deepEqual(builtins.items, []);
    assert.equal(builtins.degraded, true);

    const opcPresets = await extensionsControlApi.listExtensionPresets("opc");
    assert.equal(opcPresets.degraded, true);
    assert.equal(opcPresets.items.length, 2);
    assert.equal(opcPresets.items[0]?.id, "personal-ai-starter");

    const entPresets = await extensionsControlApi.listExtensionPresets("enterprise");
    assert.equal(entPresets.degraded, true);
    assert.equal(entPresets.items.length, 2);
    assert.equal(entPresets.items[0]?.id, "enterprise-collab-suite");

    const preview = await extensionsControlApi.applyExtensionPreset({
      preset_id: "personal-workspace",
      dry_run: true,
    });
    assert.equal(preview.degraded, true);
    assert.equal(preview.dry_run, true);
    assert.equal(preview.preserves_data, true);
    assert.ok(preview.enable_builtin.includes("workflows"));

    const manifest = await refreshShellUIManifest({ applyUIManifest: () => {} });
    assert.equal(manifest, null);
  });
});

describe("Wave 2 error codes, helpers, and static wiring guardrails", () => {
  const tZh = makeTranslator(zhCN);
  const tEn = makeTranslator(en);

  it("maps MODULE_DISABLED and extension lifecycle error codes cleanly in zh-CN & en", () => {
    const codes: Array<{ code: string; expectedKey: TranslationKey }> = [
      { code: "MODULE_DISABLED", expectedKey: "humanError.code.moduleDisabled" },
      { code: "MODULE_CORE_LOCKED", expectedKey: "humanError.code.moduleCoreLocked" },
      { code: "PRESET_NOT_FOUND", expectedKey: "humanError.code.presetNotFound" },
      { code: "CYCLIC_DEPENDENCY", expectedKey: "humanError.code.pluginDependencyCycle" },
      { code: "PLUGIN_DEPENDENCY_CYCLE", expectedKey: "humanError.code.pluginDependencyCycle" },
      { code: "PLUGIN_SIGNATURE_INVALID", expectedKey: "humanError.code.pluginSignatureInvalid" },
      { code: "PLUGIN_HOSTING_DISABLED", expectedKey: "humanError.code.pluginHostingDisabled" },
    ];

    for (const tc of codes) {
      const err = new ApiError(404, "raw backend detail", "raw backend detail", tc.code);
      assert.equal(classifyHumanError(err).summaryKey, tc.expectedKey);
      assert.equal(formatHumanError(err, tZh).message.includes("raw backend detail"), false);
      assert.equal(formatHumanError(err, tEn).message.includes("raw backend detail"), false);
    }
  });

  it("localizes presets, builtin labels, and registry install/uninstall eligibility accurately", () => {
    assert.equal(FALLBACK_EXTENSION_PRESETS.length, 4);
    assert.equal(filterFallbackPresets("opc").length, 2);
    assert.equal(filterFallbackPresets("enterprise").length, 2);
    assert.equal(
      resolveRecommendedPresetId(FALLBACK_EXTENSION_PRESETS, "opc"),
      "personal-ai-starter",
    );
    assert.equal(
      resolveRecommendedPresetId(FALLBACK_EXTENSION_PRESETS, "enterprise"),
      "enterprise-collab-suite",
    );
    assert.equal(MINIMAL_BASE_PRESET_ID, "__minimal_base__");
    assert.equal(
      localizePresetText({ en: "Starter", "zh-CN": "个人中枢" }, "zh-CN", "fallback"),
      "个人中枢",
    );
    assert.equal(resolveBuiltinModuleLabel("workflows", "zh-CN", tZh), "自动化流程");
    assert.equal(resolveBuiltinModuleLabel("workflows", "en", tEn), "Automations");

    const plan = normalizePresetApplyPlan(
      {
        plan: {
          modules_to_enable: ["tables"],
          plugins_to_install: ["ext-conn-notion"],
        },
      },
      "personal-ai-starter",
      true,
    );
    assert.deepEqual(plan.enable_builtin, ["tables"]);
    assert.deepEqual(plan.install_plugins, ["ext-conn-notion"]);

    const uninstalledConnector: ExtensionCatalogItem = {
      slug: "ext-conn-notion",
      name: "Notion",
      category: "connector",
      species: "plugin",
      installed: false,
      connected: false,
      enabled: false,
    };
    const installedConnector: ExtensionCatalogItem = {
      ...uninstalledConnector,
      installed: true,
      connected: true,
      enabled: true,
    };
    assert.equal(canRegistryInstallItem(uninstalledConnector), true);
    assert.equal(canRegistryUninstallItem(uninstalledConnector), false);
    assert.equal(canRegistryInstallItem(installedConnector), false);
    assert.equal(canRegistryUninstallItem(installedConnector), true);
  });

  it("verifies FitoutCenterTab syncs ui-manifest on apply/uninstall and PluginCenterTab lazy-loads Presets", () => {
    const fitoutSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/fitout/FitoutCenterTab.tsx"),
      "utf8",
    );
    assert.match(fitoutSrc, /refreshShellUIManifest/);
    assert.match(fitoutSrc, /onApplied[\s\S]*syncShellManifestAfterMutation/);
    assert.match(fitoutSrc, /onUninstalled[\s\S]*syncShellManifestAfterMutation/);

    const pluginCenterSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/dev-studio/PluginCenterTab.tsx"),
      "utf8",
    );
    assert.match(pluginCenterSrc, /lazy\(\(\) =>\s*\n?\s*import\("\.\/PluginPresetsSection"\)/);
  });
});
