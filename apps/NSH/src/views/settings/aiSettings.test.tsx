/**
 * Unit & headless UI integration tests for the Desktop AI & Models settings hub.
 */
import { describe, expect, open, test } from "nsh/test";
import { AI_PROVIDER_PRESETS, getProviderPreset, parseModelListInput } from "./ai/aiPresets";
import {
  buildLocalEngineProviderPayload,
  computeUsageBreakdown,
  formatCompactTokenCount,
  isLocalServerConfigured,
  reorderFallbackProfiles,
  validateProviderForm,
} from "./ai/aiSettingsHelpers";
import { validateOverrideAdvancedJson } from "./ai/ModelOverrideDialog";
import {
  buildRedactedProbeDiagnostic,
  redactDiagnosticText,
  runConcurrentBatch,
  smartAssistApiKey,
  smartAssistBaseUrl,
} from "./ai/providerInputSmartAssist";
import { PROVIDER_PRESETS } from "./ai/providerPresets";
import {
  buildMergedProviderUpdate,
  buildZeroSecretTemplate,
  parseConfigTemplateJson,
  planTemplateImportDryRun,
} from "./ai/providerTemplateCodec";
import { compareLooseSemver, deriveHarnessDiagnostic } from "./HarnessSettingsPane";
import { searchSettingsIndex } from "./settingsSearchIndex";

describe("AI Settings pure helpers & presets", () => {
  test("AI_PROVIDER_PRESETS ships all 11 complete presets across cn/global/local", () => {
    expect(AI_PROVIDER_PRESETS.length).toBe(11);
    const ids = new Set(AI_PROVIDER_PRESETS.map((p) => p.id));
    expect(ids.size).toBe(11);
    for (const preset of AI_PROVIDER_PRESETS) {
      expect(preset.name.length > 0).toBe(true);
      expect(/^https?:\/\//.test(preset.baseUrl)).toBe(true);
      expect(preset.defaultModel.length > 0).toBe(true);
      expect(preset.suggestedModels.length > 0).toBe(true);
    }
  });

  test("parseModelListInput deduplicates and always places defaultModel first", () => {
    expect(parseModelListInput("gpt-4.1-mini, o4-mini，gpt-4.1\no4-mini", "gpt-4.1")).toEqual([
      "gpt-4.1",
      "gpt-4.1-mini",
      "o4-mini",
    ]);
    expect(parseModelListInput("", "deepseek-chat")).toEqual(["deepseek-chat"]);
  });

  test("validateProviderForm validates name, http(s) URL, and defaultModel", () => {
    const deepseekUrl = getProviderPreset("deepseek")!.baseUrl;
    expect(
      validateProviderForm({
        name: "DeepSeek",
        baseUrl: deepseekUrl,
        defaultModel: "deepseek-chat",
      }),
    ).toEqual({ valid: true });

    expect(
      validateProviderForm({
        name: "   ",
        baseUrl: deepseekUrl,
        defaultModel: "deepseek-chat",
      }),
    ).toEqual({ valid: false, error: "nameRequired" });

    expect(
      validateProviderForm({
        name: "DeepSeek",
        baseUrl: "not-a-valid-url",
        defaultModel: "deepseek-chat",
      }),
    ).toEqual({ valid: false, error: "urlInvalid" });

    expect(
      validateProviderForm({
        name: "DeepSeek",
        baseUrl: deepseekUrl,
        defaultModel: "",
      }),
    ).toEqual({ valid: false, error: "modelRequired" });
  });

  test("isLocalServerConfigured deduplicates localhost/127.0.0.1 and trailing /v1", () => {
    const ollamaUrl = getProviderPreset("ollama")!.baseUrl;
    const lmStudioUrl = getProviderPreset("lmstudio")!.baseUrl;
    const openaiUrl = getProviderPreset("openai")!.baseUrl;

    expect(
      isLocalServerConfigured(ollamaUrl.replace("127.0.0.1", "localhost"), [`${ollamaUrl}/v1`]),
    ).toBe(true);
    expect(
      isLocalServerConfigured(`${lmStudioUrl}/`, [
        lmStudioUrl.replace("127.0.0.1", "localhost").replace("/v1", ""),
      ]),
    ).toBe(true);
    expect(isLocalServerConfigured(ollamaUrl, [openaiUrl])).toBe(false);
  });

  test("buildLocalEngineProviderPayload maps ollama and openai_compatible servers", () => {
    const ollamaUrl = getProviderPreset("ollama")!.baseUrl;
    const lmStudioUrl = getProviderPreset("lmstudio")!.baseUrl;

    const ollamaPayload = buildLocalEngineProviderPayload({
      engine: "ollama",
      base_url: ollamaUrl,
      protocol: "ollama",
      models: ["qwen2.5:14b", "qwen2.5:14b", "deepseek-r1:14b"],
    });
    expect(ollamaPayload).toEqual({
      name: "Ollama",
      kind: "ollama",
      base_url: ollamaUrl,
      default_model: "qwen2.5:14b",
      models: ["qwen2.5:14b", "deepseek-r1:14b"],
      enabled: true,
    });

    const lmStudioPayload = buildLocalEngineProviderPayload({
      engine: "lmstudio",
      base_url: lmStudioUrl.replace("/v1", ""),
      protocol: "openai",
      models: [],
    });
    expect(lmStudioPayload.name).toBe("LM Studio");
    expect(lmStudioPayload.kind).toBe("openai_compatible");
    expect(lmStudioPayload.base_url).toBe(lmStudioUrl);
    expect(lmStudioPayload.default_model).toBe("local-model");
  });

  test("formatCompactTokenCount formats raw, K, and M counts cleanly", () => {
    expect(formatCompactTokenCount(0)).toBe("0");
    expect(formatCompactTokenCount(850)).toBe("850");
    expect(formatCompactTokenCount(12_400)).toBe("12.4K");
    expect(formatCompactTokenCount(2_350_000)).toBe("2.4M");
  });

  test("computeUsageBreakdown sorts descending by total tokens and computes sharePct", () => {
    const rows = computeUsageBreakdown([
      { model: "small", requests: 10, prompt_tokens: 200, completion_tokens: 50 },
      { model: "large", requests: 20, prompt_tokens: 600, completion_tokens: 150 },
    ]);
    expect(rows.map((r) => r.model)).toEqual(["large", "small"]);
    expect(rows[0].totalTokens).toBe(750);
    expect(rows[0].sharePct).toBe(75);
    expect(rows[1].sharePct).toBe(25);
  });

  test("reorderFallbackProfiles moves profiles up/down and normalizes 1-based priorities", () => {
    const initial = [
      { id: "a", priority: 1 },
      { id: "b", priority: 2 },
      { id: "c", priority: 3 },
    ];
    expect(reorderFallbackProfiles(initial, "b", "up")).toEqual([
      { id: "b", priority: 1 },
      { id: "a", priority: 2 },
      { id: "c", priority: 3 },
    ]);
    expect(reorderFallbackProfiles(initial, "b", "down")).toEqual([
      { id: "a", priority: 1 },
      { id: "c", priority: 2 },
      { id: "b", priority: 3 },
    ]);
  });

  test("PROVIDER_PRESETS extends neutral catalog to 14 presets", () => {
    expect(PROVIDER_PRESETS.length).toBe(14);
    const ids = new Set(PROVIDER_PRESETS.map((p) => p.id));
    expect(ids.size).toBe(14);
    expect(ids.has("volcengine")).toBe(true);
    expect(ids.has("groq")).toBe(true);
    expect(ids.has("together")).toBe(true);
  });

  test("smartAssistBaseUrl handles 6 paste cases and preserves originalUrl for restore", () => {
    const openaiBase = getProviderPreset("openai")!.baseUrl;
    const anthropicBase = getProviderPreset("anthropic")!.baseUrl;
    const deepseekBase = getProviderPreset("deepseek")!.baseUrl;
    const geminiBase = getProviderPreset("gemini")!.baseUrl;
    const ollamaBase = getProviderPreset("ollama")!.baseUrl;

    const c1 = smartAssistBaseUrl(`${openaiBase}/chat/completions`);
    expect(c1.wasModified).toBe(true);
    expect(c1.cleanedUrl).toBe(openaiBase);
    expect(c1.originalUrl).toBe(`${openaiBase}/chat/completions`);
    expect(c1.previewEndpoint).toBe(`${openaiBase}/chat/completions`);

    const c2 = smartAssistBaseUrl(`${anthropicBase}/v1/messages`, "openai_compatible");
    expect(c2.cleanedUrl).toBe(anthropicBase);
    expect(c2.suggestedKind).toBe("anthropic");

    const c3 = smartAssistBaseUrl(`${deepseekBase}/models`);
    expect(c3.cleanedUrl).toBe(deepseekBase);

    const c4 = smartAssistBaseUrl(`${new URL(geminiBase).origin}/v1beta/models/gemini-2.5-pro:generateContent`, "openai_compatible");
    expect(c4.suggestedKind).toBe("gemini");

    const c5 = smartAssistBaseUrl(`${ollamaBase}/api/chat`, "openai_compatible");
    expect(c5.cleanedUrl).toBe(ollamaBase);
    expect(c5.suggestedKind).toBe("ollama");

    const c6 = smartAssistBaseUrl(openaiBase, "openai_compatible");
    expect(c6.wasModified).toBe(false);
    expect(c6.previewEndpoint).toBe(`${openaiBase}/chat/completions`);
  });

  test("smartAssistApiKey sanitizes Bearer/quotes/newlines locally and flags protocol mismatch", () => {
    const res = smartAssistApiKey('  "Authorization: Bearer sk-ant-api03-secret123456"\n', "openai_compatible");
    expect(res.cleanedKey).toBe("sk-ant-api03-secret123456");
    expect(res.wasSanitized).toBe(true);
    expect(res.detectedKind).toBe("anthropic");
    expect(res.mismatchWarning).toBe(true);

    const gem = smartAssistApiKey("AIzaSyFakeKey1234567890", "gemini");
    expect(gem.detectedKind).toBe("gemini");
    expect(gem.mismatchWarning).toBe(false);
  });

  test("buildRedactedProbeDiagnostic strips all API keys and Authorization headers", () => {
    const openaiBase = getProviderPreset("openai")!.baseUrl;
    const rawSecret = "sk-live-supersecret987654321";
    const diag = buildRedactedProbeDiagnostic(
      {
        name: "OpenAI",
        kind: "openai_compatible",
        base_url: openaiBase,
        default_model: "gpt-4.1",
        has_api_key: true,
      },
      {
        ok: false,
        latency_ms: 42,
        message: `401 Unauthorized: Authorization: Bearer ${rawSecret} failed`,
      },
      [rawSecret],
    );
    expect(diag.includes(rawSecret)).toBe(false);
    expect(diag.includes("[REDACTED]")).toBe(true);
    expect(redactDiagnosticText("x-api-key: sk-ant-abcdef123456").includes("sk-ant-")).toBe(false);
  });

  test("runConcurrentBatch enforces 3-way concurrency and respects AbortSignal", async () => {
    const ctrl = new AbortController();
    let active = 0;
    let peak = 0;
    const items = [1, 2, 3, 4, 5, 6];
    const map = await runConcurrentBatch(
      items,
      3,
      async (item) => {
        active += 1;
        if (active > peak) peak = active;
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
        if (item === 2) ctrl.abort();
        return item * 10;
      },
      ctrl.signal,
    );
    expect(peak <= 3).toBe(true);
    expect(map.size < items.length).toBe(true);
  });

  test("validateOverrideAdvancedJson blocks invalid JSON, forbidden headers, and protected extra_body keys", () => {
    expect(validateOverrideAdvancedJson('{"X-Tenant":"acme"}', '{"temperature":0.2}').valid).toBe(true);
    const badJson = validateOverrideAdvancedJson("{broken", "");
    expect(badJson.valid).toBe(false);
    expect(badJson.expandAdvanced).toBe(true);

    const badHeader = validateOverrideAdvancedJson('{"Authorization":"Bearer xxx"}', "");
    expect(badHeader.valid).toBe(false);
    expect(badHeader.expandAdvanced).toBe(true);

    const badBody = validateOverrideAdvancedJson("", '{"stream":false}');
    expect(badBody.valid).toBe(false);
    expect(badBody.expandAdvanced).toBe(true);
  });

  test("zero-secret template export strips secrets/UUIDs and Dry-Run defaults conflicts to skip", () => {
    const openaiBase = getProviderPreset("openai")!.baseUrl;
    const existing = [
      {
        id: "prov-uuid-1234",
        org_id: "org-1",
        name: "OpenAI",
        kind: "openai_compatible" as const,
        base_url: openaiBase,
        default_model: "gpt-4.1",
        models: ["gpt-4.1"],
        has_api_key: true,
        enabled: true,
        is_default: true,
        created_at: "2027-01-01T00:00:00Z",
        updated_at: "2027-01-01T00:00:00Z",
        extra_headers_json: { Authorization: "Bearer sk-secret", "X-Org": "demo" },
      },
    ];
    const tpl = buildZeroSecretTemplate(existing, { default_chat: "gpt-4.1" });
    const serialized = JSON.stringify(tpl);
    expect(serialized.includes("prov-uuid-1234")).toBe(false);
    expect(serialized.includes("sk-secret")).toBe(false);
    expect(tpl.providers[0].api_key).toEqual({ $secret_required: true });
    expect(tpl.providers[0].extra_headers_json).toEqual({ "X-Org": "demo" });

    const parsed = parseConfigTemplateJson(serialized);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const plan = planTemplateImportDryRun(parsed.template, existing);
      expect(plan[0].status).toBe("conflict");
      expect(plan[0].strategy).toBe("skip");
      expect(buildMergedProviderUpdate(existing[0], plan[0].incoming, "skip")).toBe(null);
      const merged = buildMergedProviderUpdate(existing[0], { ...plan[0].incoming, models: ["o4-mini"] }, "merge");
      expect(merged?.models).toEqual(["gpt-4.1", "o4-mini"]);
    }
  });

  test("global bilingual fuzzy search finds proxy, air-gap, MCP, and BYOK anchors", () => {
    expect(searchSettingsIndex("代理").some((e) => e.entry.section === "servers")).toBe(true);
    expect(searchSettingsIndex("气隙").some((e) => e.entry.section === "diagnostics")).toBe(true);
    expect(searchSettingsIndex("MCP").some((e) => e.entry.section === "plugins")).toBe(true);
    expect(searchSettingsIndex("BYOK").some((e) => e.entry.section === "harness")).toBe(true);
  });

  test("deriveHarnessDiagnostic evaluates SemVer outdated, Claude BYOK, and remediation commands", () => {
    expect(compareLooseSemver("0.9.5", "1.0.0") < 0).toBe(true);
    const outdated = deriveHarnessDiagnostic(
      { id: "claude", name: "Claude Code", tier: "L1", command: "claude", available: true, version: "0.9.5" },
    );
    expect(outdated.healthStatus).toBe("outdated");
    expect(outdated.isClaudeByok).toBe(true);
    expect(Boolean(outdated.remediationCommand)).toBe(true);
  });
});

describe("AI & Models Settings Hub (headless E2E)", () => {
  test("full flow: overview, test provider, preset add, local Ollama import, effort & catalog, engines/fallback, usage 7d, delete", async () => {
    const app = await open("./AiSettingsTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
    });

    // Navigate to AI & Models section in SettingsView
    await app.waitFor("id:settings-nav-ai");
    await app.press("id:settings-nav-ai");
    await app.waitFor("id:ai-settings-pane");
    await app.waitFor("id:ai-provider-row-prov-openai");

    // 1. Overview strip & provider connection test
    expect(app.texts()).toContain("AI 与模型");
    expect(app.texts()).toContain("OpenAI Primary");
    await app.press("id:ai-provider-test-prov-openai");
    await app.waitFor("text:连通正常 · 142 ms");

    // 2. Add provider via DeepSeek preset + API Key -> appears in list
    await app.press("id:ai-add-provider-btn");
    await app.waitFor("id:ai-provider-editor-dialog");
    await app.press("id:ai-preset-deepseek");
    await app.type("id:ai-editor-api-key", "sk-deepseek-test-key");
    await app.press("id:ai-editor-save");
    await app.waitFor("text:DeepSeek");

    // 3. One-click import running local Ollama server -> becomes 已接入
    await app.waitFor("id:ai-local-import-ollama");
    await app.press("id:ai-local-import-ollama");
    await app.waitFor("text:已接入");
    expect(app.texts()).toContain("Ollama");

    // 4. Switch default reasoning effort to high & expand model capability catalog
    await app.press("text:深度");
    await app.waitFor("text:effort:high");
    await app.press("id:ai-catalog-toggle");
    await app.waitFor("text:收起模型目录");
    expect(app.texts()).toContain("思考");
    expect(app.texts()).toContain("视觉");

    // 5. Switch to Local Engines tab -> ZeroClaw + CLI Harnesses + Fallback move up
    await app.press("id:ai-tab-engines");
    await app.waitFor("id:ai-engine-row-zeroclaw");
    await app.waitFor("id:ai-engine-row-claude");
    await app.waitFor("id:ai-fallback-row-fb-codex");
    expect(app.texts()).toContain("ZeroClaw");
    expect(app.texts()).toContain("Claude Code");
    expect(app.texts()).toContain("冷却中 (45s)");

    await app.press("id:ai-fallback-up-fb-codex");
    await app.waitFor("text:fb:fb-codex,fb-claude");

    // 6. Switch to Usage Ledger tab -> verify 30d tokens & switch to 7d
    await app.press("id:ai-tab-usage");
    await app.waitFor("id:ai-usage-total-tokens");
    await app.waitFor("text:days:30");
    expect(app.texts()).toContain("240.0K");
    expect(app.texts()).toContain("5h window");

    await app.press("id:ai-usage-range-7");
    await app.waitFor("text:days:7");
    await app.waitFor("text:60.0K");

    // 7. Return to Providers tab and delete provider via alertdialog confirmation
    await app.press("id:ai-tab-providers");
    await app.waitFor("id:ai-provider-delete-prov-openai");
    await app.press("id:ai-provider-delete-prov-openai");
    await app.waitFor("id:ai-provider-delete-confirm");
    await app.press("id:ai-provider-delete-confirm");
    await app.waitFor("text:del:prov-openai");
  });
});
