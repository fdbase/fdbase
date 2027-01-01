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
