import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  LOCALE_OPTIONS,
  MAX_FEATURED_PER_GROUP,
  MIN_PASSWORD_LENGTH,
  PROTOCOL_OPTIONS,
  buildFallbackLocalServerEntry,
  buildSetupBootstrapPayload,
  computeAdvancedOverrideCount,
  isStructuredSetupPaste,
  matchOnlineLocalServer,
  mergeModelChoices,
  normalizeProtocolOption,
  resolveInitialDefaultPreset,
  resolveInitialProviderGroup,
  resolveLinkPulseDiscoveredCount,
  resolveLinkPulseStatus,
  resolveWorkspaceOrgName,
  roundCatalogDisplayCount,
  selectVisibleFeaturedEntries,
  validateAccountStep,
  validateWorkspaceStep,
} from "../components/setup/setup-utils.ts";
import { FALLBACK_GATEWAY_PRESETS, groupGatewayPresets } from "../lib/gateway-presets.ts";
import type { CatalogEntry, GatewayPreset, LocalModelServer } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

describe("SetupView pure helpers (setup-utils.ts)", () => {
  it("exposes stable option lists and normalizes protocols + initial locale defaults", () => {
    assert.equal(LOCALE_OPTIONS.length, 2);
    assert.equal(PROTOCOL_OPTIONS.length, 4);
    assert.equal(MIN_PASSWORD_LENGTH, 8);
    assert.equal(MAX_FEATURED_PER_GROUP, 6);

    assert.equal(normalizeProtocolOption("anthropic"), "anthropic");
    assert.equal(normalizeProtocolOption("openai_responses"), "openai_responses");
    assert.equal(normalizeProtocolOption("gemini"), "gemini");
    assert.equal(normalizeProtocolOption("unknown"), "openai");
    assert.equal(normalizeProtocolOption(undefined), "openai");

    assert.equal(resolveInitialProviderGroup("zh-CN"), "domestic");
    assert.equal(resolveInitialProviderGroup("en"), "global");

    const domesticPreset = resolveInitialDefaultPreset("domestic", FALLBACK_GATEWAY_PRESETS);
    const globalPreset = resolveInitialDefaultPreset("global", FALLBACK_GATEWAY_PRESETS);
    assert.equal(domesticPreset.slug, "deepseek");
    assert.equal(globalPreset.slug, "openai");
  });

  it("selects curated featured entries and pins non-top selected entries into the visible slice", () => {
    const extraGlobal: GatewayPreset[] = [
      ...FALLBACK_GATEWAY_PRESETS,
      {
        slug: "custom-top-7",
        name: "Top 7",
        region: "global",
        group: "global",
        tier: "curated",
        protocol: "openai",
        base_url: "https://top7.example/v1",
        pricing_currency: "USD",
        is_local: false,
        sample_models: ["m7"],
      },
      {
        slug: "custom-longtail",
        name: "Longtail Global",
        region: "global",
        group: "global",
        tier: "community",
        protocol: "openai",
        base_url: "https://lt.example/v1",
        pricing_currency: "USD",
        is_local: false,
        sample_models: ["lt-1"],
      },
    ];
    const grouped = groupGatewayPresets(extraGlobal);
    const longtail = extraGlobal.find((p) => p.slug === "custom-longtail") as CatalogEntry;

    // When customMode is false and selectedEntry belongs to the active group but isn't in top slice, it is pinned first
    const pinned = selectVisibleFeaturedEntries(grouped, "global", longtail, false, 3);
    assert.equal(pinned.length, 3);
    assert.equal(pinned[0].slug, "custom-longtail");

    // When customMode is true, selectedEntry is NOT pinned
    const unpinned = selectVisibleFeaturedEntries(grouped, "global", longtail, true, 3);
    assert.equal(
      unpinned.some((p) => p.slug === "custom-longtail"),
      false,
    );
  });

  it("computes advanced override counts, merges deduplicated model choices, and validates steps 1 & 2", () => {
    const baseEntry = { protocol: "openai" as const, base_url: "https://api.openai.com/v1" };
    assert.equal(
      computeAdvancedOverrideCount(false, "openai", "https://api.openai.com/v1", baseEntry),
      0,
    );
    assert.equal(
      computeAdvancedOverrideCount(false, "anthropic", "https://api.openai.com/v1", baseEntry),
      1,
    );
    assert.equal(
      computeAdvancedOverrideCount(false, "anthropic", "https://proxy.corp/v1", baseEntry),
      2,
    );
    assert.equal(
      computeAdvancedOverrideCount(true, "openai", "https://api.openai.com/v1", baseEntry),
      2,
    );

    assert.deepEqual(
      mergeModelChoices([" gpt-5.4 ", "", "o3-mini"], ["gpt-5.4", "gpt-4.1", "  "]),
      ["gpt-5.4", "o3-mini", "gpt-4.1"],
    );

    assert.equal(resolveWorkspaceOrgName("  Acme  ", "enterprise", "My Workspace"), "Acme");
    assert.equal(resolveWorkspaceOrgName("   ", "opc", "My Workspace"), "My Workspace");
    assert.equal(resolveWorkspaceOrgName("   ", "enterprise", "My Workspace"), "");

    assert.equal(validateWorkspaceStep("opc", ""), null);
    assert.equal(validateWorkspaceStep("enterprise", "   "), "org_required");
    assert.equal(validateWorkspaceStep("enterprise", "Acme Corp"), null);

    assert.equal(validateAccountStep("  ", "12345678", false, ""), "username_required");
    assert.equal(validateAccountStep("admin", "short", false, ""), "password_length");
    assert.equal(validateAccountStep("admin", "12345678", true, "   "), "token_required");
    assert.equal(validateAccountStep("admin", "12345678", true, "tok-xyz"), null);
    assert.equal(validateAccountStep("admin", "12345678", false, ""), null);
  });

  it("matches local inference servers, resolves FabricLinkPulse status & counts, and builds fallback entries", () => {
    const ollamaServer: LocalModelServer = {
      engine: "ollama",
      protocol: "openai",
      base_url: "http://127.0.0.1:11434/v1/",
      status: "online",
      latency_ms: 14,
      models: ["qwen3:8b", "llama3.3:8b"],
    };

    assert.equal(
      matchOnlineLocalServer(false, ollamaServer, false, "ollama", "http://127.0.0.1:11434/v1"),
      null,
    );
    assert.equal(
      matchOnlineLocalServer(true, ollamaServer, false, "ollama", "http://other:9999"),
      ollamaServer,
    );
    assert.equal(
      matchOnlineLocalServer(true, ollamaServer, true, "custom", "HTTP://127.0.0.1:11434/v1"),
      ollamaServer,
    );
    assert.equal(
      matchOnlineLocalServer(true, ollamaServer, true, "custom", "http://127.0.0.1:1234/v1"),
      null,
    );

    assert.equal(
      resolveLinkPulseStatus({
        probing: true,
        discoveringModels: false,
        parsingPaste: false,
        probeStatus: "error",
        hasMatchedLocalServer: true,
      }),
      "probing",
    );
    assert.equal(
      resolveLinkPulseStatus({
        probing: false,
        discoveringModels: false,
        parsingPaste: false,
        probeStatus: "error",
        hasMatchedLocalServer: true,
      }),
      "error",
    );
    assert.equal(
      resolveLinkPulseStatus({
        probing: false,
        discoveringModels: false,
        parsingPaste: false,
        probeStatus: "idle",
        hasMatchedLocalServer: true,
      }),
      "connected",
    );
    assert.equal(
      resolveLinkPulseStatus({
        probing: false,
        discoveringModels: false,
        parsingPaste: false,
        probeStatus: "idle",
        hasMatchedLocalServer: false,
      }),
      "idle",
    );

    assert.equal(resolveLinkPulseDiscoveredCount(["a", "b", "c"], ollamaServer), 3);
    assert.equal(resolveLinkPulseDiscoveredCount([], ollamaServer), 2);
    assert.equal(resolveLinkPulseDiscoveredCount([], null), null);

    const synthesized = buildFallbackLocalServerEntry(
      { engine: "vllm", base_url: "http://127.0.0.1:8000/v1", status: "online", models: ["m1"] },
      FALLBACK_GATEWAY_PRESETS as CatalogEntry[],
    );
    assert.equal(synthesized.slug, "vllm");
    assert.equal(synthesized.is_local, true);
    assert.deepEqual(synthesized.sample_models, ["m1"]);

    assert.equal(isStructuredSetupPaste("sk-plain-123"), false);
    assert.equal(isStructuredSetupPaste("curl https://api.deepseek.com/v1"), true);
    assert.equal(isStructuredSetupPaste("KEY=1\nURL=2"), true);
    assert.equal(isStructuredSetupPaste('{"api_key":"sk-1"}'), true);

    assert.equal(roundCatalogDisplayCount(120), 200);
    assert.equal(roundCatalogDisplayCount(226), 220);
  });

  it("builds complete setup bootstrap payloads for cloud, local, and skipped/demo modes", () => {
    const selectedEntry = resolveInitialDefaultPreset("global", FALLBACK_GATEWAY_PRESETS);

    const cloudPayload = buildSetupBootstrapPayload({
      resolvedOrgName: "Acme AI",
      mode: "enterprise",
      baseCurrency: "USD",
      locale: "en",
      timezone: "  ",
      fallbackTimezone: "UTC",
      username: "  founder ",
      password: "super-secret-password",
      setupTokenRequired: true,
      setupToken: "  setup-tok-99 ",
      omitProvider: false,
      customMode: false,
      selectedEntry,
      providerName: "",
      providerProtocol: "openai",
      providerCurrency: "USD",
      providerBaseUrl: "  ",
      providerApiKey: " sk-live-123 ",
      providerIsLocal: false,
      providerModel: "",
    });
    assert.equal(cloudPayload.default_timezone, "UTC");
    assert.equal(cloudPayload.username, "founder");
    assert.equal(cloudPayload.display_name, "founder");
    assert.equal(cloudPayload.setup_token, "setup-tok-99");
    assert.deepEqual(cloudPayload.provider, {
      preset_slug: "openai",
      name: "OpenAI",
      protocol: "openai",
      auth_mode: "api_key",
      pricing_currency: "USD",
      base_url: "https://api.openai.com/v1",
      api_key: "sk-live-123",
      is_local: false,
      default_model: selectedEntry.sample_models[0],
    });

    const localPayload = buildSetupBootstrapPayload({
      resolvedOrgName: "My Studio",
      mode: "opc",
      baseCurrency: "CNY",
      locale: "zh-CN",
      timezone: "Asia/Shanghai",
      fallbackTimezone: "UTC",
      username: "admin",
      password: "password123",
      setupTokenRequired: false,
      setupToken: "ignored-when-not-required",
      omitProvider: false,
      customMode: true,
      selectedEntry,
      providerName: "Local vLLM",
      providerProtocol: "openai",
      providerCurrency: "CNY",
      providerBaseUrl: "http://127.0.0.1:8000/v1",
      providerApiKey: "should-be-cleared-for-local",
      providerIsLocal: true,
      providerModel: "qwen3-32b",
    });
    assert.equal("setup_token" in localPayload, false);
    assert.equal(localPayload.provider?.preset_slug, "custom");
    assert.equal(localPayload.provider?.auth_mode, "none");
    assert.equal(localPayload.provider?.api_key, "");

    const skippedPayload = buildSetupBootstrapPayload({
      resolvedOrgName: "Demo",
      mode: "opc",
      baseCurrency: "USD",
      locale: "en",
      timezone: "UTC",
      fallbackTimezone: "UTC",
      username: "admin",
      password: "password123",
      setupTokenRequired: false,
      setupToken: "",
      omitProvider: true,
      customMode: false,
      selectedEntry,
      providerName: "OpenAI",
      providerProtocol: "openai",
      providerCurrency: "USD",
      providerBaseUrl: "https://api.openai.com/v1",
      providerApiKey: "",
      providerIsLocal: false,
      providerModel: "gpt-5.4",
    });
    assert.equal("provider" in skippedPayload, false);
  });
});

describe("SetupView decomposition architectural guardrails", () => {
  const managedFiles = [
    "src/components/SetupView.tsx",
    "src/components/setup/setup-utils.ts",
    "src/components/setup/SetupBrandSidebar.tsx",
    "src/components/setup/SetupStepModelBody.tsx",
  ];

  it("keeps SetupView and extracted modules <= 1,050 LOC with zero forbidden tokens or raw errors", () => {
    const forbiddenTransition = new RegExp(["transition", "all"].join("-"));
    const hexColorPattern = /#[0-9a-fA-F]{3,8}\b/;
    const sub12pxPattern = /\btext-\[(?:[0-9]|1[01])px\]/;
    const rawErrorPattern = /err instanceof Error \? err\.message/;

    for (const rel of managedFiles) {
      const fullPath = path.join(WEB_ROOT, rel);
      const src = fs.readFileSync(fullPath, "utf8");
      const lines = src.split("\n").length;
      assert.ok(lines <= 1050, `${rel} is ${lines} LOC (must be <= 1050)`);
      assert.equal(hexColorPattern.test(src), false, `${rel} must not contain #hex color literals`);
      assert.equal(
        forbiddenTransition.test(src),
        false,
        `${rel} must not contain catch-all transition utility`,
      );
      assert.equal(/@radix-ui\//.test(src), false, `${rel} must not import @radix-ui/*`);
      assert.equal(sub12pxPattern.test(src), false, `${rel} must not use < 12px font sizes`);
      if (rel.endsWith(".tsx")) {
        assert.equal(
          rawErrorPattern.test(src),
          false,
          `${rel} must not expose raw err.message directly`,
        );
      }
    }
  });
});
