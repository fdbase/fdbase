import { expect, open, test } from "nsh/test";
import {
  applyPersistedLocale,
  localePreference,
  localeTransitionSeq,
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

  const seqBefore = localeTransitionSeq();
  setLocalePreference("zh-CN", true);
  setLocalePreference("en", true);
  expect(localeTransitionSeq()).toBeGreaterThan(seqBefore);
  const seqAfter = localeTransitionSeq();
  setLocalePreference("en", true);
  expect(localeTransitionSeq()).toBe(seqAfter);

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

test("switches language live from Settings language selector without reload", async () => {
  const app = await open("../../views/agent/AgentTestHarness.tsx", {
    width: 1360,
    height: 860,
    locale: "zh-Hans-CN",
  });
  await app.press("id:harness-tab-settings");
  await app.waitFor("id:settings-view");
  expect(app.texts()).toContain("常规");
  expect(app.texts()).toContain("外观");
  // Default landing section is `general`, where the language selector lives
  await app.waitFor("id:language-select");
  expect(app.texts()).toContain("语言");

  await app.press("id:language-select");
  await app.waitFor("text:English");
  await app.press("text:English");

  await app.waitFor("text:Appearance");
  expect(app.texts()).toContain("Language");
  expect(app.texts()).toContain("Permissions");
});
