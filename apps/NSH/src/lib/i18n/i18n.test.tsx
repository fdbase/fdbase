import { expect, open, test } from "nsh/test";
import {
  applyPersistedLocale,
  localePreference,
  resolvedBcp47,
  resolvedLocale,
  resolveLocaleFromTag,
  setLocalePreference,
  SUPPORTED_LOCALES,
  t,
} from "./index";
import { en } from "./locales/en";
import { zhCN } from "./locales/zh-CN";

function extractPlaceholders(template: string): string[] {
  const found = new Set<string>();
  for (const match of template.matchAll(/\{(\w+)\}/g)) {
    found.add(match[1]);
  }
  return [...found].sort();
}

test("zh-CN and en catalogs have 100% symmetrical keys, non-empty values, and identical placeholders", () => {
  const zhKeys = Object.keys(zhCN).sort();
  const enKeys = Object.keys(en).sort();
  expect(enKeys).toEqual(zhKeys);

  for (const key of zhKeys as (keyof typeof zhCN)[]) {
    const zhVal = zhCN[key];
    const enVal = en[key];
    expect(zhVal.trim().length).toBeGreaterThan(0);
    expect(enVal.trim().length).toBeGreaterThan(0);
    expect(extractPlaceholders(enVal)).toEqual(extractPlaceholders(zhVal));
  }
});

test("resolves BCP 47 locale tags and falls back cleanly for unknown locales", () => {
  expect(SUPPORTED_LOCALES.map((l) => l.id)).toEqual(["zh-CN", "en"]);
  for (const meta of SUPPORTED_LOCALES) {
    expect(meta.scriptGlyph.trim().length).toBeGreaterThan(0);
    expect(meta.specimen.trim().length).toBeGreaterThan(0);
    expect(meta.englishName.trim().length).toBeGreaterThan(0);
  }
  expect(resolveLocaleFromTag("zh-Hans-CN")).toBe("zh-CN");
  expect(resolveLocaleFromTag("zh_SG")).toBe("zh-CN");
  expect(resolveLocaleFromTag("en-US")).toBe("en");
  expect(resolveLocaleFromTag("en-GB")).toBe("en");
  expect(resolveLocaleFromTag("ja-JP")).toBe("en");
  expect(resolveLocaleFromTag("")).toBe("en");
});

test("switches locale reactively, interpolates params, and maps legacy persisted tags", () => {
  setLocalePreference("zh-CN", false);
  expect(resolvedLocale()).toBe("zh-CN");
  expect(resolvedBcp47()).toBe("zh-CN");
  expect(t("nav.workspace")).toBe("知识库");
  expect(t("nav.pages")).toBe("文档");
  expect(t("settings.plugins.enabledSummary", { enabled: 3, total: 15 })).toBe("已启用 3 / 15");

  setLocalePreference("en", false);
  expect(resolvedLocale()).toBe("en");
  expect(resolvedBcp47()).toBe("en-US");
  expect(t("nav.workspace")).toBe("Knowledge");
  expect(t("nav.pages")).toBe("Pages");
  expect(t("settings.plugins.enabledSummary", { enabled: 3, total: 15 })).toBe("3 / 15 enabled");

  applyPersistedLocale("en-US");
  expect(localePreference()).toBe("en");
  applyPersistedLocale("system");
  expect(localePreference()).toBe("system");
});

test("follows device locale in headless UI and updates Shell live between en and zh-CN", async () => {
  const appEn = await open("../../shell/ShellTestHarness.tsx", {
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  expect(appEn.texts()).toContain("Knowledge");
  expect(appEn.texts()).toContain("Memory");
  expect(appEn.texts()).not.toContain("知识库");

  const appZh = await open("../../shell/ShellTestHarness.tsx", {
    width: 1280,
    height: 800,
    locale: "zh-Hans-CN",
  });
  expect(appZh.texts()).toContain("知识库");
  expect(appZh.texts()).toContain("记忆");
});

test("switches language live from Settings Language Gallery subpane without reload", async () => {
  const app = await open("../../views/agent/AgentTestHarness.tsx", {
    width: 1360,
    height: 860,
    locale: "zh-Hans-CN",
  });
  await app.press("id:harness-tab-settings");
  await app.waitFor("id:settings-view");
  expect(app.texts()).toContain("常规");
  expect(app.texts()).toContain("外观");

  // Default landing section is `general`, showing a compact single-row language entry
  await app.waitFor("id:language-entry-btn");
  expect(app.texts()).toContain("语言");
  expect(app.texts()).toContain("简体中文");

  // Drill into the Language Gallery subpane
  await app.press("id:language-entry-btn");
  await app.waitFor("id:language-gallery-subpane");
  await app.waitFor("id:language-select");
  await app.waitFor("id:language-opt-system");
  await app.waitFor("id:language-opt-zh-CN");
  await app.waitFor("id:language-opt-en");
  expect(app.texts()).toContain("简");
  expect(app.texts()).toContain("你好，世界");
  expect(app.texts()).toContain("En");
  expect(app.texts()).toContain("Hello, world");

  // Search filters gallery tiles cleanly and supports clear
  await app.type("id:language-gallery-search", "english");
  expect(app.shows("id:language-opt-en")).toBe(true);
  expect(app.shows("id:language-opt-zh-CN")).toBe(false);

  await app.type("id:language-gallery-search", "klingon");
  await app.waitFor("id:language-gallery-empty");
  await app.press("id:language-gallery-clear-search");
  await app.waitFor("id:language-opt-zh-CN");

  // Switch live to English without reload
  await app.press("id:language-opt-en");
  await app.waitFor("text:Appearance");
  expect(app.texts()).toContain("Interface Language");
  expect(app.texts()).toContain("Permissions");

  // Return cleanly to General Settings and verify updated summary
  await app.press("id:language-gallery-back-btn");
  await app.waitFor("id:language-entry-btn");
  expect(app.texts()).toContain("Language");
  expect(app.texts()).toContain("English");
});
