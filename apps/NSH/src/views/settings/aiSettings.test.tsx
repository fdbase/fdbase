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
});

describe("Unified Models & Providers Settings Hub (headless E2E)", () => {
  test("full flow: clean level-1 home, default effort, add provider, 4 secondary pages, detail probe & delete, usage 7d", async () => {
    const app = await open("./AiSettingsTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
    });

    // Navigate to Models & Providers section in SettingsView
    await app.waitFor("id:settings-nav-models");
    await app.press("id:settings-nav-models");
    await app.waitFor("id:models-settings-pane");
    await app.waitFor("id:model-defaults-card");
    await app.waitFor("id:provider-row-prov-openai");
    await app.waitFor("id:models-subpages-card");

    // 1. Clean Level-1 home: no KPI overview strip, no segmented tabs, no duplicate bottom add row
    expect(app.shows("id:models-overview-strip")).toBe(false);
    expect(app.shows("id:models-settings-tabs")).toBe(false);
    expect(app.shows("id:provider-list-add-row")).toBe(false);
    expect(app.texts()).toContain("模型与供应商");
    expect(app.texts()).toContain("OpenAI Primary");

    // Switch default reasoning effort directly on Level-1 home
    await app.press("text:深度");
    await app.waitFor("text:effort:high");

    // 2. Add provider via single primary CTA -> template gallery -> DeepSeek -> Create
    await app.press("id:models-add-provider-btn");
    await app.waitFor("id:provider-template-picker");
    await app.waitFor("id:provider-preset-deepseek");
    await app.press("id:provider-preset-deepseek");
    await app.waitFor("id:provider-create-view");
    await app.type("id:provider-form-apikey", "sk-deepseek-test-key");
    await app.press("id:provider-form-save-btn");
    await app.waitFor("id:providers-list");
    await app.waitFor("text:DeepSeek");

    // 3. Drill into All Models Catalog secondary page -> verify capabilities & back
    await app.press("id:models-nav-catalog");
    await app.waitFor("id:model-catalog-subpane");
    await app.waitFor("id:model-catalog-list");
    expect(app.texts()).toContain("思考");
    expect(app.texts()).toContain("视觉");
    await app.press("id:model-catalog-back-btn");
    await app.waitFor("id:models-subpages-card");

    // 4. Drill into Local Models secondary page -> one-click import running Ollama & back
    await app.press("id:models-nav-discovery");
    await app.waitFor("id:local-discovery-subpane");
    await app.waitFor("id:ai-local-import-ollama");
    await app.press("id:ai-local-import-ollama");
    await app.waitFor("text:已接入");
    await app.press("id:local-discovery-back-btn");
    await app.waitFor("id:models-subpages-card");

    // 5. Drill into Role Routing secondary page -> verify roles card & back
    await app.press("id:models-nav-roles");
    await app.waitFor("id:model-roles-subpane");
    await app.waitFor("id:model-roles-card");
    await app.press("id:model-roles-back-btn");
    await app.waitFor("id:models-subpages-card");

    // 6. Drill into Fallback Chain secondary page -> move Codex CLI up & back
    await app.press("id:models-nav-fallback");
    await app.waitFor("id:fallback-chain-subpane");
    await app.waitFor("id:fallback-up-fb-codex");
    await app.press("id:fallback-up-fb-codex");
    await app.waitFor("text:fb:fb-codex,fb-claude");
    await app.press("id:fallback-back-btn");
    await app.waitFor("id:models-subpages-card");

    // 7. Switch to Usage section -> verify 30d tokens & switch to 7d
    await app.press("id:settings-nav-usage");
    await app.waitFor("id:provider-usage-subpane");
    await app.waitFor("id:usage-total-tokens");
    await app.waitFor("text:days:30");
    expect(app.texts()).toContain("240.0K");

    await app.press("id:usage-range-7d");
    await app.waitFor("text:days:7");
    await app.waitFor("text:60.0K");

    // 8. Return to Models -> drill into provider detail -> test probe & delete via overflow menu
    await app.press("id:settings-nav-models");
    await app.waitFor("id:provider-open-prov-openai");
    await app.press("id:provider-open-prov-openai");
    await app.waitFor("id:provider-detail-view");
    await app.waitFor("id:provider-model-row-gpt-4.1");
    await app.press("id:provider-test-inf-prov-openai");
    await app.waitFor("text:142ms");
    await app.press("id:provider-detail-more-btn");
    await app.waitFor("id:provider-detail-delete-prov-openai");
    await app.press("id:provider-detail-delete-prov-openai");
    await app.waitFor("id:provider-delete-confirm-btn");
    await app.press("id:provider-delete-confirm-btn");
    await app.waitFor("text:del:prov-openai");
  });
});
