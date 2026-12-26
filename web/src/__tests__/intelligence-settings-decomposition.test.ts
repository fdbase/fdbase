import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CURRENCY_OPTIONS,
  PROTOCOL_OPTIONS,
  type ProviderDraftSnapshot,
  buildExtraHeadersMutation,
  buildInitialHeaderRows,
  buildModelMatrixItems,
  buildRequestOptionsPayload,
  canUseDraftForProbeOrDiscover,
  clampSliderNumber,
  computeInitialDiscoveredSelection,
  computeUniquePresetSlug,
  countAdvancedOptions,
  filterDiscoveredCandidates,
  filterGatewayProviders,
  hasUnsavedConnectionChanges,
  healthLabelKey,
  healthStatusTone,
  isProviderDraftDirty,
  isStructuredPastePayload,
  lookupCatalogLogoMeta,
  mergeDiscoveredModels,
  normalizeProto,
  resolveProviderLatencyMs,
  slugifyName,
  sortGatewayProviders,
} from "../components/settings/gateway/gateway-utils.ts";
import {
  type AliasSlotDraft,
  CUSTOM_MODEL_SENTINEL,
  STANDARD_SLOTS,
  buildDraftFromAlias,
  buildRoutingCircuitNodes,
  buildSlotKeys,
  buildUpsertAliasPayload,
  countActiveLimits,
  formatBudgetMeterValue,
  isDraftDirty,
  isStandardSlot,
  normalizeStrategy,
  removeFallbackHop,
  reorderFallbackChain,
  resolveModelsForProvider,
  resolveSlotStatusTone,
  sanitizeCustomAliasKey,
} from "../components/settings/routing/routing-utils.ts";
import {
  buildComputeNodeWsCommand,
  buildDesktopNodeDisplayName,
  countEnabledToolGroups,
  countReadyHarnesses,
  filterDetectedCompanionTargets,
  filterOnlineLocalServers,
  hasSyncedCompanionTarget,
  isDiscoveredOrOnlineRuntime,
  normalizeEnrollSlug,
  partitionRuntimes,
  resolveEnrollName,
  resolveRuntimeSignalState,
} from "../components/settings/runtimes/runtimes-utils.ts";
import type {
  CatalogEntry,
  DiscoveredModel,
  LocalModelServer,
  ModelAlias,
  ModelProvider,
  RuntimeInfo,
} from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

function makeProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: "prov-1",
    slug: "openai",
    name: "OpenAI",
    provider_preset: "openai",
    protocol: "openai",
    auth_mode: "api_key",
    pricing_currency: "USD",
    base_url: "https://api.openai.com/v1",
    has_api_key: true,
    api_key_masked: "sk-...9999",
    is_local: false,
    enabled: true,
    health_status: "healthy",
    last_probe_latency_ms: 142,
    revision: 3,
    discovered_models: [{ id: "gpt-5.4" }, { id: "gpt-5.4-mini" }],
    compat_flags: {},
    request_options: { timeout_ms: 60000, max_retries: 2 },
    ...overrides,
  };
}

function makeDraftSnapshot(overrides: Partial<ProviderDraftSnapshot> = {}): ProviderDraftSnapshot {
  return {
    draftName: "OpenAI",
    draftProtocol: "openai",
    draftAuthMode: "api_key",
    draftCurrency: "USD",
    draftBaseUrl: "https://api.openai.com/v1",
    draftApiKey: "",
    clearApiKey: false,
    draftIsLocal: false,
    draftEnabled: true,
    draftTimeoutMs: "60000",
    draftMaxRetries: "2",
    draftModels: [{ id: "gpt-5.4" }, { id: "gpt-5.4-mini" }],
    draftCompatFlags: {},
    draftHeaders: [],
    removedHeaderKeys: [],
    ...overrides,
  };
}

function makeAlias(overrides: Partial<ModelAlias> = {}): ModelAlias {
  return {
    alias: "default",
    provider_id: "prov-1",
    upstream_model: "gpt-5.4",
    routing_strategy: "priority",
    fallback_chain: [],
    rate_limit_rpm: 60,
    rate_limit_tpm: 100000,
    daily_budget_micros: 20_000_000,
    pricing_currency: "USD",
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<RuntimeInfo> = {}): RuntimeInfo {
  return {
    engine: "claude",
    display_name: "Claude Code",
    protocol: "cli",
    billing_mode: "byos_subscription",
    available: true,
    auth_ready: true,
    version: "1.0.25",
    locality: "desktop_local",
    allowed_in_space: true,
    capabilities: {
      engine: "claude",
      display_name: "Claude Code",
      protocol: "cli",
      billing_mode: "byos_subscription",
      supports_streaming: true,
      supports_steer: true,
      supports_fork: false,
      supports_hitl: true,
      supports_local_only: false,
      locality: "desktop_local",
    },
    ...overrides,
  };
}

describe("SettingsIntelligenceGateway pure helpers (gateway-utils.ts)", () => {
  it("normalizes protocols, health tones/labels, slugs, and option catalogs", () => {
    assert.equal(PROTOCOL_OPTIONS.length, 4);
    assert.equal(CURRENCY_OPTIONS.length, 2);

    assert.equal(healthStatusTone("healthy"), "success");
    assert.equal(healthStatusTone("degraded"), "warning");
    assert.equal(healthStatusTone("unhealthy"), "destructive");
    assert.equal(healthStatusTone(undefined), "neutral");

    assert.equal(healthLabelKey("healthy"), "fabric.gw.health.healthy");
    assert.equal(healthLabelKey("degraded"), "fabric.gw.health.degraded");
    assert.equal(healthLabelKey("unhealthy"), "fabric.gw.health.unhealthy");
    assert.equal(healthLabelKey("unknown"), "fabric.gw.health.unknown");

    assert.equal(normalizeProto("anthropic"), "anthropic");
    assert.equal(normalizeProto("openai_responses"), "openai_responses");
    assert.equal(normalizeProto("gemini"), "gemini");
    assert.equal(normalizeProto("legacy-unknown"), "openai");
    assert.equal(normalizeProto(undefined), "openai");

    assert.equal(slugifyName("  DeepSeek V3 (CN) "), "deepseek-v3-cn");
    assert.equal(slugifyName("中文供应商", 1000), `provider-${(1000).toString(36)}`);
  });

  it("sorts enabled providers first, filters by name/slug/protocol, and resolves catalog logos", () => {
    const providers = [
      makeProvider({ id: "p-off", slug: "ollama", name: "Local Ollama", enabled: false }),
      makeProvider({
        id: "p-on",
        slug: "deepseek-2",
        name: "DeepSeek Prod",
        provider_preset: "deepseek",
        protocol: "openai",
        enabled: true,
      }),
      makeProvider({
        id: "p-ant",
        slug: "anthropic",
        name: "Claude",
        protocol: "anthropic",
        enabled: true,
      }),
    ];

    const sorted = sortGatewayProviders(providers);
    assert.deepEqual(
      sorted.map((p) => p.id),
      ["p-on", "p-ant", "p-off"],
    );
    assert.equal(filterGatewayProviders(sorted, "").length, 3);
    assert.deepEqual(
      filterGatewayProviders(sorted, "ANTHROPIC").map((p) => p.id),
      ["p-ant"],
    );
    assert.deepEqual(
      filterGatewayProviders(sorted, "ollama").map((p) => p.id),
      ["p-off"],
    );

    const catalogMap = new Map<string, CatalogEntry>([
      [
        "deepseek",
        {
          slug: "deepseek",
          name: "DeepSeek",
          protocol: "openai",
          base_url: "https://api.deepseek.com/v1",
          pricing_currency: "CNY",
          is_local: false,
          sample_models: ["deepseek-chat"],
          icon_path: "/provider-icons/deepseek.webp",
        } as CatalogEntry,
      ],
    ]);
    assert.equal(
      lookupCatalogLogoMeta({ provider_preset: "deepseek", slug: "custom-ds" }, catalogMap)?.slug,
      "deepseek",
    );
    assert.equal(
      lookupCatalogLogoMeta({ provider_preset: "", slug: "deepseek-3" }, catalogMap)?.slug,
      "deepseek",
    );
    assert.equal(
      lookupCatalogLogoMeta({ provider_preset: "", slug: "unknown-9" }, catalogMap),
      undefined,
    );

    assert.equal(computeUniquePresetSlug("deepseek", [{ slug: "openai" }]), "deepseek");
    assert.equal(
      computeUniquePresetSlug("deepseek", [{ slug: "deepseek" }, { slug: "deepseek-2" }]),
      "deepseek-3",
    );
  });

  it("handles masked HTTP headers mutation semantics across create, partial edit, remove, and clear", () => {
    const prov = makeProvider({
      extra_header_keys: ["X-Org-Id", "X-Region"],
      extra_headers_masked: { "X-Org-Id": "org_****", "X-Region": "us-****" },
    });
    const initialRows = buildInitialHeaderRows(prov);
    assert.equal(initialRows.length, 2);
    assert.equal(initialRows[0].masked, true);
    assert.equal(initialRows[0].value, "org_****");
    assert.deepEqual(buildInitialHeaderRows(null), []);

    // Unchanged masked rows should not resend masked placeholders
    assert.deepEqual(
      buildExtraHeadersMutation(initialRows, ["X-Org-Id", "X-Region"], [], false),
      {},
    );

    // Removing all existing headers triggers clear_extra_headers
    assert.deepEqual(
      buildExtraHeadersMutation([], ["X-Org-Id", "X-Region"], ["X-Org-Id", "X-Region"], false),
      { clear_extra_headers: true },
    );

    // Editing one header and removing another emits both extra_headers and remove_extra_header_keys
    const edited = [
      { id: "h-0", key: "X-Org-Id", value: "org_new_secret", masked: false },
      { id: "h-new", key: "X-Trace", value: "1", masked: false },
    ];
    assert.deepEqual(
      buildExtraHeadersMutation(edited, ["X-Org-Id", "X-Region"], ["X-Region"], false),
      {
        extra_headers: { "X-Org-Id": "org_new_secret", "X-Trace": "1" },
        remove_extra_header_keys: ["X-Region"],
      },
    );

    // Creating a new provider emits only unmasked key/value pairs
    assert.deepEqual(
      buildExtraHeadersMutation(
        [
          { id: "1", key: "X-Api-Version", value: "2025-01", masked: false },
          { id: "2", key: "   ", value: "ignored", masked: false },
        ],
        [],
        [],
        true,
      ),
      { extra_headers: { "X-Api-Version": "2025-01" } },
    );
  });

  it("builds request options, counts advanced overrides, and clamps slider values safely", () => {
    assert.deepEqual(buildRequestOptionsPayload("45000.6", "3"), {
      timeout_ms: 45001,
      max_retries: 3,
    });
    assert.deepEqual(buildRequestOptionsPayload("", "0"), { max_retries: 0 });
    assert.deepEqual(buildRequestOptionsPayload("-50", "-1"), {});

    assert.equal(
      countAdvancedOptions({
        draftAuthMode: "api_key",
        draftIsLocal: false,
        draftHeaders: [],
        draftTimeoutMs: "",
        draftMaxRetries: "",
        draftCompatFlags: {},
      }),
      0,
    );
    assert.equal(
      countAdvancedOptions({
        draftAuthMode: "none",
        draftIsLocal: false,
        draftHeaders: [{ id: "h1", key: "X-Org", value: "1" }],
        draftTimeoutMs: "30000",
        draftMaxRetries: "2",
        draftCompatFlags: { supportsStore: true },
      }),
      5,
    );

    assert.equal(clampSliderNumber("999999", 1000, 300000, 60000), 300000);
    assert.equal(clampSliderNumber("100", 1000, 300000, 60000), 1000);
    assert.equal(clampSliderNumber("not-a-num", 0, 5, 2), 2);
  });

  it("detects dirty state, connection edits, draft probe eligibility, structured paste, and model matrix", () => {
    const provider = makeProvider();
    const clean = makeDraftSnapshot();
    assert.equal(isProviderDraftDirty(clean, provider, false, "USD"), false);
    assert.equal(
      isProviderDraftDirty(makeDraftSnapshot({ draftName: "OpenAI Corp" }), provider, false, "USD"),
      true,
    );
    assert.equal(
      isProviderDraftDirty(makeDraftSnapshot({ clearApiKey: true }), provider, false, "USD"),
      true,
    );
    assert.equal(
      isProviderDraftDirty(
        makeDraftSnapshot({ draftApiKey: "", draftName: "", draftModels: [] }),
        null,
        true,
        "USD",
      ),
      false,
    );
    assert.equal(
      isProviderDraftDirty(makeDraftSnapshot({ draftName: "Custom" }), null, true, "USD"),
      true,
    );

    assert.equal(hasUnsavedConnectionChanges(clean, provider, false), false);
    assert.equal(
      hasUnsavedConnectionChanges(
        makeDraftSnapshot({ draftBaseUrl: "https://proxy.corp/v1" }),
        provider,
        false,
      ),
      true,
    );

    assert.equal(
      canUseDraftForProbeOrDiscover({
        creatingNew: false,
        hasActiveProvider: true,
        hasUnsavedConnectionEdits: false,
        draftAuthMode: "api_key",
        draftApiKey: "",
        clearApiKey: false,
      }),
      false,
    );
    assert.equal(
      canUseDraftForProbeOrDiscover({
        creatingNew: false,
        hasActiveProvider: true,
        hasUnsavedConnectionEdits: true,
        draftAuthMode: "api_key",
        draftApiKey: "sk-new",
        clearApiKey: false,
      }),
      true,
    );

    assert.equal(isStructuredPastePayload("sk-plain-key-123456"), false);
    assert.equal(isStructuredPastePayload("curl https://api.openai.com/v1"), true);
    assert.equal(isStructuredPastePayload('{"api_key":"sk-123"}'), true);
    assert.equal(isStructuredPastePayload("export OPENAI_API_KEY=sk-123"), true);

    assert.equal(resolveProviderLatencyMs(provider), 142);
    assert.equal(resolveProviderLatencyMs(makeProvider({ last_probe_latency_ms: -1 })), null);

    const matrix = buildModelMatrixItems(
      [{ id: "gpt-5.4", name: "GPT 5.4" }, { id: "gpt-5.4-mini" }],
      {
        "gpt-5.4": { status: "ok", latencyMs: 120 },
        "gpt-5.4-mini": { status: "error", message: "404" },
      },
      provider,
    );
    assert.deepEqual(matrix, [
      { id: "gpt-5.4", label: "GPT 5.4", status: "ok", latencyMs: 120 },
      { id: "gpt-5.4-mini", label: "gpt-5.4-mini", status: "error", latencyMs: null },
    ]);

    const fallbackMatrix = buildModelMatrixItems([], {}, provider);
    assert.equal(fallbackMatrix.length, 1);
    assert.equal(fallbackMatrix[0].latencyMs, 142);

    const candidates: DiscoveredModel[] = [
      { id: "gpt-5.4" },
      { id: "gpt-5.4-mini" },
      { id: "o3-mini", name: "O3 Mini" },
    ];
    const initSel = computeInitialDiscoveredSelection(candidates, [{ id: "gpt-5.4" }], 2);
    assert.deepEqual([...initSel], ["gpt-5.4-mini"]);
    const merged = mergeDiscoveredModels([{ id: "gpt-5.4" }], candidates, new Set(["o3-mini"]));
    assert.deepEqual(
      merged.map((m) => m.id),
      ["gpt-5.4", "o3-mini"],
    );
    assert.deepEqual(
      filterDiscoveredCandidates(candidates, "o3").map((m) => m.id),
      ["o3-mini"],
    );
  });
});

describe("SettingsIntelligenceRouting pure helpers (routing-utils.ts)", () => {
  it("validates standard slots, strategies, custom alias keys, and slot key ordering", () => {
    assert.equal(CUSTOM_MODEL_SENTINEL, "__custom__");
    assert.equal(STANDARD_SLOTS.includes("asr"), true);
    assert.equal(isStandardSlot("default"), true);
    assert.equal(isStandardSlot("custom_analytics"), false);

    assert.equal(normalizeStrategy("latency"), "latency");
    assert.equal(normalizeStrategy("round_robin"), "round_robin");
    assert.equal(normalizeStrategy("bogus"), "priority");

    assert.equal(sanitizeCustomAliasKey("  My_Agent-2!@# "), "my_agent-2");
    assert.equal(sanitizeCustomAliasKey("中文!!!"), "");

    const keys = buildSlotKeys(
      [makeAlias({ alias: "default" }), makeAlias({ alias: "reasoning" })],
      ["reasoning", "ops-fast"],
    );
    assert.deepEqual(keys.slice(-2), ["reasoning", "ops-fast"]);
    assert.equal(keys.filter((k) => k === "reasoning").length, 1);
  });

  it("builds drafts from aliases including legacy fallback fields and detects dirty mutations", () => {
    const providers = [
      makeProvider({ id: "p-1", slug: "openai" }),
      makeProvider({ id: "p-2", slug: "deepseek", provider_preset: "deepseek" }),
    ];

    const legacyAlias = makeAlias({
      fallback_chain: undefined,
      fallback_provider_id: "p-2",
      fallback_model: "deepseek-chat",
      daily_budget_micros: 15_500_000,
    });
    const draft = buildDraftFromAlias("default", legacyAlias, "USD", providers);
    assert.equal(draft.daily_budget_units, "15.5");
    assert.deepEqual(draft.fallback_chain, [{ provider_id: "p-2", model: "deepseek-chat" }]);
    assert.equal(isDraftDirty(draft, legacyAlias, "USD", providers), false);

    const slugAlias = makeAlias({
      fallback_chain: [{ provider_slug: "deepseek", model: "deepseek-reasoner" }],
    });
    const slugDraft = buildDraftFromAlias("default", slugAlias, "USD", providers);
    assert.equal(slugDraft.fallback_chain[0].provider_id, "p-2");

    const dirtyDraft: AliasSlotDraft = { ...draft, upstream_model: "gpt-4.1" };
    assert.equal(isDraftDirty(dirtyDraft, legacyAlias, "USD", providers), true);
    assert.equal(countActiveLimits(draft), 3);
    assert.equal(resolveSlotStatusTone(true, legacyAlias), "unsaved");
    assert.equal(resolveSlotStatusTone(false, legacyAlias), "configured");
    assert.equal(resolveSlotStatusTone(false, undefined), "unconfigured");
  });

  it("builds circuit nodes, upsert payloads, reorders/removes fallback hops, and formats budgets", () => {
    const providers = [
      makeProvider({
        id: "p-1",
        slug: "openai",
        name: "OpenAI",
        health_status: "healthy",
        discovered_models: [{ id: "gpt-5.4" }],
      }),
      makeProvider({
        id: "p-2",
        slug: "anthropic",
        name: "Anthropic",
        health_status: "unhealthy",
        discovered_models: [{ id: "claude-sonnet-4-6" }],
      }),
    ];
    const providersById = new Map(providers.map((p) => [p.id, p]));

    const models = resolveModelsForProvider("p-1", providers);
    assert.ok(models.includes("gpt-5.4"));
    assert.ok(models.includes("gpt-4.1"));
    assert.deepEqual(resolveModelsForProvider("missing", providers), []);

    const draft: AliasSlotDraft = {
      alias: "code",
      provider_id: "p-1",
      upstream_model: " gpt-5.4 ",
      routing_strategy: "failover",
      fallback_chain: [
        { provider_id: "p-2", model: " claude-sonnet-4-6 " },
        { provider_id: "p-2", model: "   " },
      ],
      rate_limit_rpm: "120",
      rate_limit_tpm: "",
      daily_budget_units: "12.5",
      pricing_currency: "CNY",
    };

    const circuit = buildRoutingCircuitNodes(draft, providers, providersById);
    assert.equal(circuit.primaryCircuitNode?.label, "gpt-5.4");
    assert.equal(circuit.primaryCircuitNode?.healthy, true);
    assert.equal(circuit.fallbackCircuitNodes.length, 1);
    assert.equal(circuit.fallbackCircuitNodes[0].healthy, false);

    const payload = buildUpsertAliasPayload("code", draft);
    assert.equal(payload.upstream_model, "gpt-5.4");
    assert.equal(payload.rate_limit_rpm, 120);
    assert.equal(payload.rate_limit_tpm, null);
    assert.equal(payload.daily_budget_micros, 12_500_000);
    assert.deepEqual(payload.fallback_chain, [{ provider_id: "p-2", model: "claude-sonnet-4-6" }]);

    const chain = [
      { provider_id: "p-1", model: "m1" },
      { provider_id: "p-2", model: "m2" },
      { provider_id: "p-3", model: "m3" },
    ];
    assert.deepEqual(
      reorderFallbackChain(chain, 1, "up").map((h) => h.model),
      ["m2", "m1", "m3"],
    );
    assert.deepEqual(
      reorderFallbackChain(chain, 1, "down").map((h) => h.model),
      ["m1", "m3", "m2"],
    );
    assert.deepEqual(
      reorderFallbackChain(chain, 0, "up").map((h) => h.model),
      ["m1", "m2", "m3"],
    );
    assert.deepEqual(
      removeFallbackHop(chain, 1).map((h) => h.model),
      ["m1", "m3"],
    );

    assert.equal(
      formatBudgetMeterValue(
        { cost_micros: 1_250_000, daily_budget_micros: 10_000_000, pricing_currency: "CNY" },
        "USD",
      ),
      "¥1.2500 / ¥10.00",
    );
    assert.equal(
      formatBudgetMeterValue({ cost_micros: 500_000, daily_budget_micros: 20_000_000 }, "USD"),
      "$0.5000 / $20.00",
    );
  });
});

describe("SettingsIntelligenceRuntimes pure helpers (runtimes-utils.ts)", () => {
  it("partitions built-in pi, local installed, remote nodes, deduplicated online nodes, and uninstalled engines", () => {
    const runtimes: RuntimeInfo[] = [
      makeRuntime({ engine: "pi", display_name: "Built-in Pi", version: "0.4.0" }),
      makeRuntime({ engine: "claude", available: true, auth_ready: true }),
      makeRuntime({ engine: "codex", available: true, auth_ready: false }),
      makeRuntime({
        engine: "claude",
        node_slug: "mac-studio",
        node_name: "Mac Studio",
        locality: "remote_node",
        available: true,
        auth_ready: true,
      }),
      makeRuntime({
        engine: "gemini",
        node_slug: "mac-studio",
        node_name: "Mac Studio",
        locality: "remote_node",
        available: true,
        auth_ready: false,
      }),
      makeRuntime({
        engine: "aider",
        available: false,
        auth_ready: false,
        version: "",
      }),
    ];

    assert.equal(isDiscoveredOrOnlineRuntime(runtimes[1]), true);
    assert.equal(isDiscoveredOrOnlineRuntime(runtimes[5]), false);
    assert.equal(resolveRuntimeSignalState(runtimes[1]), "ready");
    assert.equal(resolveRuntimeSignalState(runtimes[2]), "auth_required");
    assert.equal(resolveRuntimeSignalState(runtimes[5]), "offline");

    const partitioned = partitionRuntimes(runtimes);
    assert.equal(partitioned.builtinPi?.engine, "pi");
    assert.equal(partitioned.localInstalledRuntimes.length, 2);
    assert.equal(partitioned.remoteNodeRuntimes.length, 2);
    assert.deepEqual(partitioned.onlineRemoteNodes, [{ slug: "mac-studio", label: "Mac Studio" }]);
    assert.equal(partitioned.uninstalledRuntimes.length, 1);
    assert.equal(countReadyHarnesses(partitioned.builtinPi, partitioned.localInstalledRuntimes), 3);
  });

  it("filters local inference servers, desktop companion targets, and builds compute node CLI commands", () => {
    const servers: LocalModelServer[] = [
      { engine: "ollama", base_url: "http://127.0.0.1:11434", status: "online", models: ["qwen3"] },
      { engine: "lmstudio", base_url: "http://127.0.0.1:1234", status: "offline", models: [] },
    ];
    assert.deepEqual(
      filterOnlineLocalServers(servers).map((s) => s.engine),
      ["ollama"],
    );

    assert.equal(
      buildDesktopNodeDisplayName({ hostname: "  dev-mbp  ", platform: "darwin" }),
      "dev-mbp",
    );
    assert.equal(buildDesktopNodeDisplayName({ hostname: "", platform: "darwin" }), "Mac Desktop");
    assert.equal(
      buildDesktopNodeDisplayName({ hostname: "", platform: "win32" }),
      "FDBase Desktop",
    );

    const httpsCmd = buildComputeNodeWsCommand("/api/v1/compute-nodes/gpu-01/ws", "tok_abc", {
      protocol: "https:",
      host: "app.fdbase.io",
    });
    assert.equal(httpsCmd.fullWsUrl, "wss://app.fdbase.io/api/v1/compute-nodes/gpu-01/ws");
    assert.equal(httpsCmd.serverOrigin, "https://app.fdbase.io");
    assert.equal(
      httpsCmd.cliCmd,
      "printf '%s\\n' 'tok_abc' | fdbase-node pair --server 'https://app.fdbase.io' --slug 'gpu-01' --token-stdin && fdbase-node run",
    );
    assert.equal(httpsCmd.cliCmd.includes("--token "), false);
    const defaultCmd = buildComputeNodeWsCommand("/ws/nodes", "tok_local");
    assert.equal(defaultCmd.fullWsUrl, "ws://127.0.0.1:8080/ws/nodes");
    assert.equal(
      defaultCmd.cliCmd,
      "printf '%s\\n' 'tok_local' | fdbase-node pair --server 'http://127.0.0.1:8080' --token-stdin && fdbase-node run",
    );

    assert.equal(normalizeEnrollSlug("  Mac-Mini-01 "), "mac-mini-01");
    assert.equal(resolveEnrollName("  ", "mac-mini-01"), "mac-mini-01");
    assert.equal(resolveEnrollName("Studio Node", "mac-mini-01"), "Studio Node");

    assert.equal(
      countEnabledToolGroups({
        filesystem: true,
        shell: false,
        browser: true,
      } as never),
      2,
    );
    assert.equal(countEnabledToolGroups(null), 0);

    const detected = filterDetectedCompanionTargets({
      activeServerUrl: "http://localhost:8080",
      activeServerName: "Local",
      targets: [
        { id: "claude-desktop", synced: true, detected: true },
        { id: "cursor", synced: false, detected: false },
        { id: "codex", synced: false },
      ],
    });
    assert.deepEqual(
      detected.map((t) => t.id),
      ["claude-desktop", "codex"],
    );
    assert.equal(hasSyncedCompanionTarget(detected), true);
    assert.equal(hasSyncedCompanionTarget([{ synced: false }]), false);
  });
});

describe("Intelligence Settings decomposition architectural guardrails", () => {
  const managedFiles = [
    "src/components/SettingsIntelligenceGateway.tsx",
    "src/components/SettingsIntelligenceRouting.tsx",
    "src/components/SettingsIntelligenceRuntimes.tsx",
    "src/components/settings/gateway/gateway-utils.ts",
    "src/components/settings/gateway/useProviderEditorState.ts",
    "src/components/settings/gateway/GatewayProviderList.tsx",
    "src/components/settings/gateway/GatewayCoreForm.tsx",
    "src/components/settings/gateway/GatewayEditorAlerts.tsx",
    "src/components/settings/gateway/GatewayAdvancedSection.tsx",
    "src/components/settings/gateway/GatewayDiscoverDialog.tsx",
    "src/components/settings/gateway/GatewayDialogs.tsx",
    "src/components/settings/routing/routing-utils.ts",
    "src/components/settings/routing/RoutingProbeResultCallout.tsx",
    "src/components/settings/routing/RoutingFallbackChainEditor.tsx",
    "src/components/settings/routing/RoutingLimitsSection.tsx",
    "src/components/settings/routing/RoutingDialogs.tsx",
    "src/components/settings/runtimes/runtimes-utils.ts",
    "src/components/settings/runtimes/RuntimesPairedNodesSection.tsx",
    "src/components/settings/runtimes/RuntimesDesktopCockpitSection.tsx",
    "src/components/settings/runtimes/RuntimesHarnessDiagnostics.tsx",
    "src/components/settings/runtimes/RuntimesEnrollDialog.tsx",
  ];

  it("keeps every Intelligence Settings file <= 1,050 LOC and enforces design-system + error guardrails", () => {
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
