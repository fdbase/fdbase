/**
 * Unit & integration verification for SettingsView three-layer scope architecture (ZC-30),
 * global fuzzy search index (ZC-27), Providers presets / URL normalization / key sniffing /
 * upstream model fetch / sparse overrides / concurrent speed test / redacted diagnostics /
 * zero-secret template export & Dry-Run import / non-OrgAdmin read-only mode (ZC-10 / ZC-20 / ZC-22 / ZC-28).
 */
import { describe, expect, test } from "nsh/test";
import { setLocalePreference } from "../../lib/i18n";
import type { ProviderSummary, ProviderTestResponse } from "../../lib/types";
import {
  PROVIDER_BRAND_ASSETS,
  resolveModelIconKey,
  resolveProviderIconKey,
} from "../../ui";
import {
  CURATED_PROVIDER_TEMPLATES,
  hostOfUrl,
} from "./providerTemplates";
import {
  analyzeApiKeyInput,
  buildRedactedDiagnostics,
  cleanPastedBaseUrl,
  CONFIG_TEMPLATE_SCHEMA,
  exportZeroSecretTemplate,
  findProviderPreset,
  hasVersionPathSegment,
  isOrgAdminRole,
  parseModelListInput,
  parseZeroSecretTemplate,
  PROVIDER_PRESETS,
  resolveEndpointPreview,
  runConcurrentProbes,
  scrubSecretsFromText,
  validateExtraBodyJson,
  validateExtraHeadersJson,
} from "./providerPresets";
import {
  resolveSettingsSectionAlias,
  searchSettings,
  SETTINGS_SEARCH_INDEX,
  settingsHighlightAnchor,
  triggerSettingsHighlight,
} from "./settingsSearchIndex";

const SAMPLE_PROVIDERS: ProviderSummary[] = [
  {
    id: "prov-openai",
    org_id: "org-secret-uuid-001",
    name: "OpenAI Main",
    kind: "openai_compatible",
    base_url: "https://api.openai.com/v1",
    default_model: "gpt-4.1",
    models: ["gpt-4.1", "gpt-4.1-mini"],
    has_api_key: true,
    is_default: true,
    enabled: true,
    extra_headers: { "X-Trace-Source": "desktop", Authorization: "Bearer sk-should-never-export" },
    extra_body: { temperature: 0.2 },
    model_overrides: {
      "gpt-4.1": {
        context_window: 1000000,
        max_output_tokens: 32768,
        thinking: false,
        vision: true,
      },
    },
    sort_order: 0,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "prov-anthropic",
    org_id: "org-secret-uuid-001",
    name: "Anthropic",
    kind: "anthropic",
    base_url: "https://api.anthropic.com",
    default_model: "claude-sonnet-4-20250514",
    models: ["claude-sonnet-4-20250514"],
    has_api_key: true,
    is_default: false,
    enabled: true,
    sort_order: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

describe("Neutral provider presets & Base URL preview (ZC-10)", () => {
  test("provides all 8 vendor-neutral presets including OpenAI Responses and Ollama", () => {
    const ids = PROVIDER_PRESETS.map((p) => p.id);
    expect(ids).toEqual([
      "openai",
      "openai_responses",
      "anthropic",
      "gemini",
      "deepseek",
      "ollama",
      "openrouter",
      "custom",
    ]);
    expect(findProviderPreset("openai_responses")?.kind).toBe("openai_responses");
    expect(findProviderPreset("ollama")?.apiKeyOptional).toBe(true);
  });

  test("resolves endpoint previews accurately and preserves non-/v1 version prefixes", () => {
    expect(hasVersionPathSegment("https://open.bigmodel.cn/api/paas/v4")).toBe(true);
    expect(hasVersionPathSegment("https://ark.cn-beijing.volces.com/api/v3")).toBe(true);
    expect(hasVersionPathSegment("https://api.example.com")).toBe(false);

    expect(resolveEndpointPreview("openai_compatible", "https://api.openai.com")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(resolveEndpointPreview("openai_compatible", "https://open.bigmodel.cn/api/paas/v4")).toBe(
      "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    );
    expect(resolveEndpointPreview("openai_compatible", "https://ark.cn-beijing.volces.com/api/v3")).toBe(
      "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
    );
    expect(resolveEndpointPreview("openai_responses", "https://api.openai.com/v1")).toBe(
      "https://api.openai.com/v1/responses",
    );
    expect(resolveEndpointPreview("anthropic", "https://api.anthropic.com")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect(
      resolveEndpointPreview("gemini", "https://generativelanguage.googleapis.com", "gemini-2.5-pro"),
    ).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent");
    expect(resolveEndpointPreview("ollama", "http://127.0.0.1:11434")).toBe(
      "http://127.0.0.1:11434/api/chat",
    );
    // Trailing # forces verbatim literal endpoint
    expect(
      resolveEndpointPreview("openai_compatible", "https://proxy.corp.local/custom/chat#"),
    ).toBe("https://proxy.corp.local/custom/chat");
    // Idempotent when action suffix already present
    expect(
      resolveEndpointPreview("openai_compatible", "https://api.openai.com/v1/chat/completions"),
    ).toBe("https://api.openai.com/v1/chat/completions");
  });

  test("smart-cleans pasted full URLs across 6+ protocols while preserving custom version paths", () => {
    const r1 = cleanPastedBaseUrl("https://api.openai.com/v1/chat/completions");
    expect(r1.changed).toBe(true);
    expect(r1.cleaned).toBe("https://api.openai.com/v1");
    expect(r1.strippedSuffix).toBe("/chat/completions");
    expect(r1.suggestedKind).toBe("openai_compatible");

    const r2 = cleanPastedBaseUrl("https://open.bigmodel.cn/api/paas/v4/chat/completions");
    expect(r2.cleaned).toBe("https://open.bigmodel.cn/api/paas/v4");

    const r3 = cleanPastedBaseUrl("https://ark.cn-beijing.volces.com/api/v3/chat/completions");
    expect(r3.cleaned).toBe("https://ark.cn-beijing.volces.com/api/v3");

    const r4 = cleanPastedBaseUrl("https://api.anthropic.com/v1/messages");
    expect(r4.cleaned).toBe("https://api.anthropic.com");
    expect(r4.suggestedKind).toBe("anthropic");

    const r5 = cleanPastedBaseUrl("https://api.openai.com/v1/responses");
    expect(r5.cleaned).toBe("https://api.openai.com/v1");
    expect(r5.suggestedKind).toBe("openai_responses");

    const r6 = cleanPastedBaseUrl(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?key=AIzaSecretLeak",
    );
    expect(r6.cleaned).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(r6.cleaned).not.toContain("AIzaSecretLeak");
    expect(r6.suggestedKind).toBe("gemini");

    const r7 = cleanPastedBaseUrl("http://127.0.0.1:11434/api/chat");
    expect(r7.cleaned).toBe("http://127.0.0.1:11434");
    expect(r7.suggestedKind).toBe("ollama");

    // Verbatim # URL must never be stripped
    const r8 = cleanPastedBaseUrl("https://custom.local/v1/chat/completions#");
    expect(r8.changed).toBe(false);
    expect(r8.cleaned).toBe("https://custom.local/v1/chat/completions#");
  });
});

describe("Local zero-egress API Key sniffing, JSON guards & redacted diagnostics (ZC-10 / ZC-20)", () => {
  test("sanitizes Bearer/quotes/env prefixes and sniffs protocol mismatches locally", () => {
    const ant = analyzeApiKeyInput("Bearer sk-ant-api03-abcdef123456\n", "openai_compatible");
    expect(ant.sanitized).toBe("sk-ant-api03-abcdef123456");
    expect(ant.detectedPresetId).toBe("anthropic");
    expect(ant.suggestedKind).toBe("anthropic");
    expect(ant.kindMismatch).toBe(true);

    const gem = analyzeApiKeyInput('GEMINI_API_KEY="AIzaSyD-1234567890"', "openai_compatible");
    expect(gem.sanitized).toBe("AIzaSyD-1234567890");
    expect(gem.detectedPresetId).toBe("gemini");
    expect(gem.suggestedKind).toBe("gemini");
    expect(gem.kindMismatch).toBe(true);

    const orKey = analyzeApiKeyInput("sk-or-v1-9876543210abcdef", "anthropic");
    expect(orKey.detectedPresetId).toBe("openrouter");
    expect(orKey.suggestedKind).toBe("openai_compatible");
    expect(orKey.kindMismatch).toBe(true);

    const aligned = analyzeApiKeyInput("sk-ant-api03-aligned", "anthropic");
    expect(aligned.kindMismatch).toBe(false);
  });

  test("blocks sensitive authentication headers in extra_headers and validates JSON", () => {
    expect(validateExtraHeadersJson('{"X-Tenant-Id": "acme"}').ok).toBe(true);
    expect(validateExtraHeadersJson('{"Authorization": "Bearer secret"}')).toEqual({
      ok: false,
      errorCode: "sensitive_header",
      blockedHeader: "Authorization",
    });
    expect(validateExtraHeadersJson('{"x-api-key": "123"}').errorCode).toBe("sensitive_header");
    expect(validateExtraHeadersJson('{"x-goog-api-key": "123"}').errorCode).toBe("sensitive_header");
    expect(validateExtraHeadersJson('{"Host": "evil.com"}').errorCode).toBe("sensitive_header");
    expect(validateExtraHeadersJson("{not-json}").errorCode).toBe("invalid_json");

    expect(validateExtraBodyJson('{"temperature": 0.3}').ok).toBe(true);
    expect(validateExtraBodyJson("[1,2,3]").ok).toBe(false);
  });

  test("redacts all API keys, Bearer tokens and query secrets from diagnostic reports", () => {
    const leakyProbe: ProviderTestResponse = {
      ok: false,
      latency_ms: 412,
      http_status: 401,
      error_code: "auth_failed",
      upstream_request_id: "req_abc123",
      resolved_url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro?key=AIzaSuperSecret999",
      message: "Upstream rejected Bearer sk-ant-api03-TOPSECRET999 with x-api-key: sk-proj-SECRET123456",
      remediation: "Check key AIzaSuperSecret999",
    };
    const diag = buildRedactedDiagnostics(SAMPLE_PROVIDERS[0], leakyProbe);
    expect(diag).not.toContain("sk-ant-api03-TOPSECRET999");
    expect(diag).not.toContain("sk-proj-SECRET123456");
    expect(diag).not.toContain("AIzaSuperSecret999");
    expect(diag).toContain("req_abc123");
    expect(diag).toContain("auth_failed");
    expect(scrubSecretsFromText("Authorization: Bearer tok_1234567890")).toContain("[REDACTED]");
  });

  test("deduplicates model lists preserving default model first", () => {
    expect(parseModelListInput("gpt-4.1-mini, gpt-4.1\no4-mini", "gpt-4.1")).toEqual([
      "gpt-4.1",
      "gpt-4.1-mini",
      "o4-mini",
    ]);
  });
});

describe("Zero-secret config template & Dry-Run conflict merge (ZC-28)", () => {
  test("exports zero-secret template without keys, auth headers, or org UUIDs and detects conflicts with default skip", () => {
    const exported = exportZeroSecretTemplate(SAMPLE_PROVIDERS);
    expect(exported).toContain(CONFIG_TEMPLATE_SCHEMA);
    expect(exported).toContain('"$secret_required": true');
    expect(exported).not.toContain("sk-should-never-export");
    expect(exported).not.toContain("org-secret-uuid-001");
    expect(exported).toContain("X-Trace-Source");

    const parsed = parseZeroSecretTemplate(exported, [SAMPLE_PROVIDERS[0]]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.items.length).toBe(2);

    const openaiItem = parsed.items.find((i) => i.item.name === "OpenAI Main");
    const anthropicItem = parsed.items.find((i) => i.item.name === "Anthropic");
    expect(openaiItem?.conflictStatus).toBe("conflict");
    expect(openaiItem?.action).toBe("skip");
    expect(openaiItem?.item.model_overrides?.["gpt-4.1"]?.context_window).toBe(1000000);

    expect(anthropicItem?.conflictStatus).toBe("new");
    expect(anthropicItem?.action).toBe("create");

    expect(parseZeroSecretTemplate("{bad json", []).ok).toBe(false);
  });
});

describe("3-way concurrent speed test runner & AbortController cancellation (ZC-10)", () => {
  test("bounds in-flight probes to <= 3 and stops scheduling remaining items on abort", async () => {
    const items = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];
    let inFlight = 0;
    let peak = 0;
    const ctrl = new AbortController();

    const results = await runConcurrentProbes(
      items,
      3,
      async (item) => {
        inFlight += 1;
        if (inFlight > peak) peak = inFlight;
        await new Promise((r) => setTimeout(r, 12));
        inFlight -= 1;
        return `ok:${item}`;
      },
      ctrl.signal,
    );

    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(results.size).toBe(7);

    // Abort mid-flight
    const abortCtrl = new AbortController();
    let started = 0;
    const abortedResults = await runConcurrentProbes(
      items,
      3,
      async (item) => {
        started += 1;
        if (started === 2) abortCtrl.abort();
        await new Promise((r) => setTimeout(r, 10));
        return item;
      },
      abortCtrl.signal,
    );
    expect(abortedResults.size).toBeLessThan(items.length);
  });
});

describe("Three-layer scope RBAC (ZC-30) & bilingual settings fuzzy search (ZC-27)", () => {
  test("enforces non-OrgAdmin read-only on remote servers while keeping local PG17 writable", () => {
    expect(isOrgAdminRole("member", true)).toBe(true);
    expect(isOrgAdminRole("viewer", true)).toBe(true);
    expect(isOrgAdminRole("owner", false)).toBe(true);
    expect(isOrgAdminRole("admin", false)).toBe(true);
    expect(isOrgAdminRole("org_admin", false)).toBe(true);
    expect(isOrgAdminRole("member", false)).toBe(false);
    expect(isOrgAdminRole("viewer", false)).toBe(false);
    expect(isOrgAdminRole("guest", false)).toBe(false);
  });

  test("indexes all 3 scopes and matches Chinese & English queries accurately", () => {
    setLocalePreference("zh-CN");
    const scopes = new Set(SETTINGS_SEARCH_INDEX.map((e) => e.scope));
    expect(scopes.has("instance")).toBe(true);
    expect(scopes.has("edge")).toBe(true);
    expect(scopes.has("app")).toBe(true);

    const proxyHits = searchSettings("代理");
    expect(proxyHits.length).toBeGreaterThan(0);
    expect(proxyHits.some((h) => h.entry.section === "general" && h.entry.anchor === "network-proxy")).toBe(true);

    const airgapHits = searchSettings("气隙");
    expect(airgapHits[0]?.entry.section).toBe("diagnostics");
    expect(airgapHits[0]?.entry.anchor).toBe("diagnostics-prefs");

    const mcpHits = searchSettings("MCP");
    expect(mcpHits[0]?.entry.section).toBe("mcp");

    const fallbackHits = searchSettings("fallback");
    expect(fallbackHits[0]?.entry.section).toBe("models");
    expect(fallbackHits[0]?.entry.anchor).toBe("fallback-chain");

    const roleHits = searchSettings("subagent");
    expect(roleHits[0]?.entry.section).toBe("models");
    expect(roleHits[0]?.entry.anchor).toBe("model-roles");

    // Backwards-compatible legacy section aliasing
    expect(resolveSettingsSectionAlias("providers")).toEqual({ section: "models" });
    expect(resolveSettingsSectionAlias("ai")).toEqual({ section: "models" });
    expect(resolveSettingsSectionAlias("network")).toEqual({
      section: "general",
      anchor: "network-proxy",
    });
    expect(resolveSettingsSectionAlias("harness")).toEqual({ section: "engines" });
    expect(resolveSettingsSectionAlias("trust")).toEqual({ section: "permissions" });
    expect(resolveSettingsSectionAlias(undefined)).toEqual({ section: "general" });

    const emptyHits = searchSettings("zzzz-no-such-setting-xyz");
    expect(emptyHits.length).toBe(0);

    triggerSettingsHighlight("network-proxy");
    expect(settingsHighlightAnchor()).toBe("network-proxy");
    triggerSettingsHighlight(null);
    expect(settingsHighlightAnchor()).toBeNull();
  });
});

describe("Provider & Model brand logos and curated template gallery (dsh-provider-studio parity)", () => {
  test("resolves provider brand logos by name, URL, model fallback, and protocol", () => {
    expect(
      resolveProviderIconKey({
        name: "CherryBook DeepSeek",
        baseUrl: "https://relay.example.com/v1",
        kind: "openai_compatible",
        defaultModel: "deepseek-v4.1-flash",
      }),
    ).toBe("deepseek");
    expect(
      resolveProviderIconKey({
        name: "My Relay",
        baseUrl: "https://open.bigmodel.cn/api/paas/v4",
        kind: "openai_compatible",
      }),
    ).toBe("bigmodel");
    expect(
      resolveProviderIconKey({
        name: "Work Gateway",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        kind: "openai_compatible",
      }),
    ).toBe("alibaba");
    expect(
      resolveProviderIconKey({
        name: "Custom Proxy",
        baseUrl: "https://proxy.internal/v1",
        kind: "openai_compatible",
        defaultModel: "claude-sonnet-4-20250514",
      }),
    ).toBe("anthropic");
    expect(
      resolveProviderIconKey({
        name: "Local",
        baseUrl: "http://127.0.0.1:11434",
        kind: "ollama",
      }),
    ).toBe("ollama");
    expect(
      resolveProviderIconKey({
        name: "Unknown Gateway",
        baseUrl: "https://custom.local/v1",
        kind: "openai_compatible",
        defaultModel: "my-private-model",
      }),
    ).toBeNull();
  });

  test("resolves model-family brand logos accurately across major labs", () => {
    expect(resolveModelIconKey("deepseek-v4.1-flash")).toBe("deepseek");
    expect(resolveModelIconKey("anthropic/claude-sonnet-4")).toBe("anthropic");
    expect(resolveModelIconKey("gpt-4.1-mini")).toBe("openai");
    expect(resolveModelIconKey("o4-mini")).toBe("openai");
    expect(resolveModelIconKey("gemini-2.5-pro")).toBe("gemini");
    expect(resolveModelIconKey("Qwen/Qwen2.5-72B-Instruct")).toBe("alibaba");
    expect(resolveModelIconKey("glm-4.5")).toBe("bigmodel");
    expect(resolveModelIconKey("kimi-k2-0711-preview")).toBe("moonshot");
    expect(resolveModelIconKey("grok-3")).toBe("xai");
    expect(resolveModelIconKey("meta-llama/Llama-3.3-70B-Instruct-Turbo")).toBe("meta");
    expect(resolveModelIconKey("mistral-large-latest")).toBe("mistral");
    expect(resolveModelIconKey("doubao-1-5-pro-32k")).toBe("volcengine");
  });

  test("every curated provider template maps to an existing bundled SVG asset and clean host", () => {
    expect(CURATED_PROVIDER_TEMPLATES.length).toBeGreaterThanOrEqual(40);
    for (const tpl of CURATED_PROVIDER_TEMPLATES) {
      expect(Boolean(PROVIDER_BRAND_ASSETS[tpl.icon])).toBe(true);
      expect(hostOfUrl(tpl.baseUrl).length).toBeGreaterThan(0);
    }
  });
});
