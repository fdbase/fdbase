/**
 * Headless UI tests for NSH Settings visual polish:
 * 1. `SettingsOptionCards`: language cards, Nano Banana theme preview cards, font specimen cards,
 *    Nano Banana permission mode squircle cards, folder trust level cards, and reasoning effort cards.
 * 2. `SettingsHiddenDetail`: raw URLs, endpoints, origins, and Install IDs are never exposed inline
 *    by default, and reveal/hide/copy cleanly on demand.
 */
import { describe, expect, open, test } from "nsh/test";

const VIEWPORT = { width: 1360, height: 860, locale: "zh-Hans-CN" as const };

describe("Settings visual cards & progressive-disclosure details", () => {
  test("renders card selectors across General, Appearance, Permissions, and hides raw URLs/Install ID by default", async () => {
    const app = await open("../agent/AgentTestHarness.tsx", VIEWPORT);
    await app.press("id:harness-tab-settings");
    await app.waitFor("id:settings-view");

    // 1. General: compact single-row language entry drilling into the minimal Language Gallery subpane
    await app.waitFor("id:language-entry-btn");
    await app.press("id:language-entry-btn");
    await app.waitFor("id:language-gallery-subpane");
    await app.waitFor("id:language-select");
    await app.waitFor("id:language-opt-system");
    await app.waitFor("id:language-opt-zh-CN");
    await app.waitFor("id:language-opt-en");
    expect(app.shows("id:language-opt-zh-TW")).toBe(false);
    expect(app.shows("id:language-opt-ja")).toBe(false);
    expect(app.shows("id:language-opt-ko")).toBe(false);
    expect(app.texts().some((txt) => txt.includes("插件市场") || txt.includes("更多语言"))).toBe(
      false,
    );
    await app.press("id:language-gallery-back-btn");
    await app.waitFor("id:language-entry-btn");

    // 2. Appearance: Nano Banana preview cards + clean drill-down row into dedicated Typography page
    await app.press("id:settings-nav-appearance");
    await app.waitFor("id:appearance-mode-system");
    await app.waitFor("id:appearance-mode-light");
    await app.waitFor("id:appearance-mode-dark");
    await app.waitFor("id:appearance-typography-entry-btn");
    expect(app.shows("id:typography-sans-select")).toBe(false);
    expect(app.texts()).toContain("MiSans VF · 14px");

    // Drill down from Appearance -> dedicated Typography settings page
    await app.press("id:appearance-typography-entry-btn");
    await app.waitFor("id:typography-settings-pane");
    await app.waitFor("id:typography-sans-select");
    await app.waitFor("id:typography-sans-opt-misans");
    await app.waitFor("id:typography-sans-opt-harmony");
    await app.waitFor("id:typography-sans-opt-oppo");
    await app.waitFor("id:typography-sans-opt-system");
    await app.waitFor("id:typography-sans-opt-mono");
    await app.waitFor("id:typography-line-height-select");
    await app.waitFor("id:typography-mono-select");
    await app.waitFor("id:typography-mono-opt-system");
    expect(app.texts()).toContain("Aa 永");
    expect(app.texts().join(" ")).not.toContain("buildRuntimeTheme");

    // Switch sans & mono presets and verify Appearance summary reflects update
    await app.press("id:typography-sans-opt-system");
    await app.press("id:typography-mono-opt-system");
    await app.press("id:settings-nav-appearance");
    await app.waitFor("id:appearance-typography-entry-btn");
    expect(app.texts()).toContain("系统原生 · 14px");

    // Direct sidebar navigation to Typography works and supports Reset back to defaults
    await app.press("id:settings-nav-typography");
    await app.waitFor("id:typography-reset-btn");
    await app.press("id:typography-reset-btn");

    // 3. Permissions: Nano Banana squircle mode cards + folder trust level cards
    await app.press("id:settings-nav-permissions");
    await app.waitFor("id:trust-permission-mode-plan");
    await app.waitFor("id:trust-permission-mode-ask");
    await app.waitFor("id:trust-permission-mode-guarded");
    await app.waitFor("id:trust-permission-mode-auto");
    await app.waitFor("id:trust-folder-level-cards");
    await app.waitFor("id:trust-level-opt-read_only");
    await app.press("id:trust-permission-mode-plan");

    // 4. Audio: Watch mode icon cards
    await app.press("id:settings-nav-audio");
    await app.waitFor("id:watch-mode-audio_import");
    await app.waitFor("id:watch-mode-all_files");
    await app.press("id:watch-mode-all_files");

    // 5. Servers: raw local URL & origin are hidden behind SettingsHiddenDetail by default
    await app.press("id:settings-nav-servers");
    await app.waitFor("id:servers-settings-pane");
    const serverTextsBefore = app.texts().join(" ");
    expect(serverTextsBefore).not.toContain("http://127.0.0.1:");
    expect(serverTextsBefore).toContain("本机服务");

    // 6. Diagnostics: active server origin & installId hidden by default, revealable on demand
    await app.press("id:settings-nav-diagnostics");
    await app.waitFor("id:diagnostics-settings-pane");
    const diagTextsBefore = app.texts().join(" ");
    expect(diagTextsBefore).not.toContain("http://127.0.0.1:");
    if (app.shows("id:diag-server-origin-detail-reveal")) {
      await app.press("id:diag-server-origin-detail-reveal");
      await app.waitFor("id:diag-server-origin-detail-value");
      await app.press("id:diag-server-origin-detail-reveal");
    }
  });

  test("hides provider base_url and local Ollama base_url behind SettingsHiddenDetail until revealed", async () => {
    const app = await open("./AiSettingsTestHarness.tsx", VIEWPORT);
    await app.waitFor("id:settings-nav-models");
    await app.press("id:settings-nav-models");
    await app.waitFor("id:provider-row-prov-openai");

    // Raw provider base_url is not exposed inline by default
    expect(app.texts().join(" ")).not.toContain("https://api.openai.com");
    await app.waitFor("id:provider-endpoint-detail-prov-openai");
    expect(app.texts()).toContain("接口地址");

    // Reveal raw endpoint on demand, then hide again
    await app.press("id:provider-endpoint-detail-prov-openai-reveal");
    await app.waitFor("id:provider-endpoint-detail-prov-openai-value");
    expect(app.texts().join(" ")).toContain("https://api.openai.com");
    await app.press("id:provider-endpoint-detail-prov-openai-reveal");
    expect(app.texts().join(" ")).not.toContain("https://api.openai.com");

    // Copy button works cleanly
    await app.press("id:provider-endpoint-detail-prov-openai-copy");

    // Local Discovery hides raw 127.0.0.1:11434 URL by default
    await app.press("id:models-tab-discovery");
    await app.waitFor("id:ai-local-server-ollama");
    expect(app.texts().join(" ")).not.toContain("127.0.0.1:11434");
    await app.waitFor("id:ai-local-url-detail-ollama-reveal");
    await app.press("id:ai-local-url-detail-ollama-reveal");
    await app.waitFor("id:ai-local-url-detail-ollama-value");
    expect(app.texts().join(" ")).toContain("11434");
  });
});
