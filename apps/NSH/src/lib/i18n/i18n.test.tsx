import { expect, open, test } from "nsh/test";
import { setNativeBridgeForTest } from "../native";
import {
  ALL_LOCALE_IDS,
  ALL_LOCALE_PACKS,
  applyPersistedLocale,
  CANONICAL_MESSAGE_KEY_COUNT,
  canUninstallLocalePack,
  DEFAULT_INSTALLED_LOCALES,
  getInstalledLocalePacksDir,
  getLocalePackCoverage,
  hydrateLocalePacksFromDisk,
  installedLocaleIds,
  installedLocalePacks,
  installedLocales,
  installLocalePack,
  installLocalePackFromFile,
  installLocalePackFromJson,
  isLocalePackInstalled,
  isOfficialLocalePack,
  type LocaleId,
  localePreference,
  parseLocalePackJson,
  reloadLocalePacksFromDisk,
  resetLocalePacksForTest,
  resolvedBcp47,
  resolvedLocale,
  resolveLocaleFromTag,
  setLocalePreference,
  SUPPORTED_LOCALES,
  t,
  uninstallLocalePack,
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

function makeCommunityFrenchPackJson(): string {
  return JSON.stringify({
    schema_version: "fdbase.locale.pack/v1",
    id: "community.locale.fr",
    locale: "fr",
    version: "1.2.0",
    nativeName: "Français",
    englishName: "French",
    scriptGlyph: "Fr",
    specimen: "Bonjour, le monde",
    bcp47: "fr-FR",
    matchPrefixes: ["fr"],
    searchAliases: ["french", "france", "法语"],
    messages: {
      "nav.workspace": "Connaissances",
      "settings.nav.appearance": "Apparence",
      "settings.plugins.tab.locale": "Packs de langue",
      "settings.plugins.toast.localeInstalled": "Pack de langue « {name} » installé",
    },
  });
}

function resetLocaleState(): void {
  setNativeBridgeForTest({});
  resetLocalePacksForTest();
  setLocalePreference("system", false);
}

test("all 5 G0 declarative locale packs have 100% symmetrical keys, non-empty values, identical placeholders, and valid metadata", () => {
  const zhKeys = Object.keys(zhCN).sort();
  const enKeys = Object.keys(en).sort();
  expect(enKeys).toEqual(zhKeys);
  expect(CANONICAL_MESSAGE_KEY_COUNT).toBe(zhKeys.length);
  expect(ALL_LOCALE_IDS).toEqual(["zh-CN", "en", "zh-TW", "ja", "ko"]);
  expect(ALL_LOCALE_PACKS.map((p) => p.id)).toEqual(["zh-CN", "en", "zh-TW", "ja", "ko"]);
  expect(SUPPORTED_LOCALES.map((l) => l.id)).toEqual(["zh-CN", "en", "zh-TW", "ja", "ko"]);

  const expectedPluginIds: Record<string, string> = {
    "zh-CN": "fdbase.locale.zh-cn",
    en: "fdbase.locale.en",
    "zh-TW": "fdbase.locale.zh-tw",
    ja: "fdbase.locale.ja",
    ko: "fdbase.locale.ko",
  };

  for (const pack of ALL_LOCALE_PACKS) {
    expect(pack.schemaVersion).toBe("fdbase.locale.pack/v1");
    expect(pack.pluginId).toBe(expectedPluginIds[pack.id]);
    expect(pack.version).toBe("1.0.0");
    expect(pack.nativeName.trim().length).toBeGreaterThan(0);
    expect(pack.englishName.trim().length).toBeGreaterThan(0);
    expect(pack.scriptGlyph.trim().length).toBeGreaterThan(0);
    expect(pack.specimen.trim().length).toBeGreaterThan(0);
    expect(pack.bcp47.trim().length).toBeGreaterThan(0);
    expect(pack.matchPrefixes.length).toBeGreaterThan(0);
    expect(pack.sizeBytes).toBeGreaterThan(0);

    const coverage = getLocalePackCoverage(pack.id);
    expect(coverage.translated).toBe(zhKeys.length);
    expect(coverage.total).toBe(zhKeys.length);
    expect(coverage.percent).toBe(100);

    const packKeys = Object.keys(pack.messages).sort();
    expect(packKeys).toEqual(zhKeys);

    for (const key of zhKeys as (keyof typeof zhCN)[]) {
      const val = pack.messages[key];
      const refEn = en[key];
      expect(typeof val).toBe("string");
      expect(val.trim().length).toBeGreaterThan(0);
      expect(extractPlaceholders(val)).toEqual(extractPlaceholders(refEn));
    }
  }
});

test("resolves BCP 47 locale tags across all 5 packs and respects installed allowedIds constraints", () => {
  expect(resolveLocaleFromTag("zh-Hans-CN")).toBe("zh-CN");
  expect(resolveLocaleFromTag("zh_SG")).toBe("zh-CN");
  expect(resolveLocaleFromTag("zh-Hant-TW")).toBe("zh-TW");
  expect(resolveLocaleFromTag("zh-HK")).toBe("zh-TW");
  expect(resolveLocaleFromTag("en-US")).toBe("en");
  expect(resolveLocaleFromTag("en-GB")).toBe("en");
  expect(resolveLocaleFromTag("ja-JP")).toBe("ja");
  expect(resolveLocaleFromTag("ko-KR")).toBe("ko");
  expect(resolveLocaleFromTag("fr-FR")).toBe("en");
  expect(resolveLocaleFromTag("")).toBe("en");

  // Constrained to default installed ["zh-CN", "en"]
  expect(resolveLocaleFromTag("ja-JP", ["zh-CN", "en"])).toBe("en");
  expect(resolveLocaleFromTag("ko-KR", ["zh-CN", "en"])).toBe("en");
  // Constrained to ["ja"] only -> falls back to only installed pack
  expect(resolveLocaleFromTag("en-US", ["ja"])).toBe("ja");
});

test("supports disk-backed install/uninstall for all 5 official packs (no built-in privilege), non-resurrection, and last-locale guard", async () => {
  resetLocaleState();
  try {
    expect(DEFAULT_INSTALLED_LOCALES).toEqual(["zh-CN", "en"]);
    expect(installedLocaleIds()).toEqual(["zh-CN", "en"]);
    expect(isLocalePackInstalled("zh-CN")).toBe(true);
    expect(isLocalePackInstalled("en")).toBe(true);
    expect(isLocalePackInstalled("zh-TW")).toBe(false);
    expect(isLocalePackInstalled("ja")).toBe(false);
    expect(isLocalePackInstalled("ko")).toBe(false);

    // Hydrate from disk and verify managed dir + real filePath metadata
    await hydrateLocalePacksFromDisk();
    expect(getInstalledLocalePacksDir()).toBe("/tmp/fdbase-headless/plugins/locales");
    expect(installedLocalePacks().every((p) => Boolean(p.filePath?.endsWith(".json")))).toBe(true);

    // Install ja, ko, zh-TW to disk and switch live
    const jaInstalled = await installLocalePack("ja");
    expect(jaInstalled.id).toBe("ja");
    expect(jaInstalled.filePath).toBe("/tmp/fdbase-headless/plugins/locales/ja.json");
    await installLocalePack("ja"); // idempotent re-install
    await installLocalePack("ko");
    await installLocalePack("zh-TW");
    expect(installedLocaleIds()).toEqual(["zh-CN", "en", "zh-TW", "ja", "ko"]);

    setLocalePreference("ja", false);
    expect(resolvedLocale()).toBe("ja");
    expect(resolvedBcp47()).toBe("ja-JP");
    expect(t("settings.plugins.tab.locale")).toBe("言語パック");
    expect(t("settings.plugins.toast.localeInstalled", { name: "日本語" })).toBe(
      "言語パック「日本語」をインストールしました",
    );

    setLocalePreference("ko", false);
    expect(resolvedLocale()).toBe("ko");
    expect(resolvedBcp47()).toBe("ko-KR");
    expect(t("settings.plugins.tab.locale")).toBe("언어 팩");

    setLocalePreference("zh-TW", false);
    expect(resolvedLocale()).toBe("zh-TW");
    expect(resolvedBcp47()).toBe("zh-TW");
    expect(t("settings.plugins.tab.locale")).toBe("語言包");

    // Uninstall zh-CN and en freely (zero built-in privilege!)
    expect(canUninstallLocalePack("zh-CN")).toBe(true);
    expect(await uninstallLocalePack("zh-CN", false)).toBe(true);
    expect(canUninstallLocalePack("en")).toBe(true);
    expect(await uninstallLocalePack("en", false)).toBe(true);
    expect(installedLocaleIds()).toEqual(["zh-TW", "ja", "ko"]);

    // Reloading from disk NEVER resurrects uninstalled zh-CN or en
    await reloadLocalePacksFromDisk();
    expect(installedLocaleIds()).toEqual(["zh-TW", "ja", "ko"]);

    // Uninstalling the active language smoothly falls back to a remaining installed pack
    expect(resolvedLocale()).toBe("zh-TW");
    expect(await uninstallLocalePack("zh-TW", false)).toBe(true);
    expect(resolvedLocale()).toBe("ja");
    expect(localePreference()).toBe("ja");

    // Uninstall ko -> only ja remains; last-locale guard blocks uninstalling ja
    expect(await uninstallLocalePack("ko", false)).toBe(true);
    expect(installedLocaleIds()).toEqual(["ja"]);
    expect(installedLocales().map((l) => l.id)).toEqual(["ja"]);
    expect(canUninstallLocalePack("ja")).toBe(false);
    expect(await uninstallLocalePack("ja", false)).toBe(false);
    expect(installedLocaleIds()).toEqual(["ja"]);
    expect(resolvedLocale()).toBe("ja");
  } finally {
    setNativeBridgeForTest(null);
    resetLocalePacksForTest();
  }
});

test("supports truly open third-party community JSON language pack (fr) via JSON & file import, live t() + fallback, and clean uninstall", async () => {
  const frJson = makeCommunityFrenchPackJson();
  const parsedFr = parseLocalePackJson(frJson);
  expect(parsedFr.id).toBe("fr");
  expect(parsedFr.isOfficial).toBe(false);
  expect(parsedFr.scriptGlyph).toBe("Fr");

  // Configure stateful bridge mock with custom localePackInstallFile reading frJson
  const customFiles = new Map<string, string>([["/tmp/downloads/fr.json", frJson]]);
  resetLocaleState();
  setNativeBridgeForTest({
    localePackInstallFile: async (sourcePath) => {
      const payload = customFiles.get(sourcePath);
      if (!payload) throw new Error(`FILE_OPEN_FAILED: missing ${sourcePath}`);
      // Delegate to disk-backed JSON install on the active mock
      const parsed = parseLocalePackJson(payload);
      return {
        locale: parsed.id,
        pluginId: parsed.pluginId,
        filePath: `/tmp/fdbase-headless/plugins/locales/${parsed.id}.json`,
        sizeBytes: payload.length,
        rawJson: payload,
      };
    },
  });

  try {
    // Open LocaleId = string (zero closed 5-language union restriction)
    const arbitraryLocale: LocaleId = "fr";
    expect(isOfficialLocalePack(arbitraryLocale)).toBe(false);
    expect(isOfficialLocalePack("zh-CN")).toBe(true);

    // 1. Install arbitrary community pack via raw JSON -> registers live in installedLocales()
    const installedFr = await installLocalePackFromJson(frJson);
    expect(installedFr.id).toBe("fr");
    expect(installedFr.pluginId).toBe("community.locale.fr");
    expect(installedFr.nativeName).toBe("Français");
    expect(installedFr.scriptGlyph).toBe("Fr");
    expect(installedFr.isOfficial).toBe(false);
    expect(installedFr.filePath).toBe("/tmp/fdbase-headless/plugins/locales/fr.json");
    expect(installedLocaleIds()).toEqual(["zh-CN", "en", "fr"]);
    expect(installedLocales().some((l) => l.id === "fr" && l.scriptGlyph === "Fr")).toBe(true);
    expect(resolveLocaleFromTag("fr-CA", installedLocaleIds())).toBe("fr");

    // 2. Switch UI live to third-party fr: translated keys render French, missing keys fall back silently to en
    setLocalePreference(arbitraryLocale, false);
    expect(resolvedLocale()).toBe("fr");
    expect(resolvedBcp47()).toBe("fr-FR");
    expect(t("settings.plugins.tab.locale")).toBe("Packs de langue");
    expect(t("settings.nav.appearance")).toBe("Apparence");
    expect(t("settings.plugins.toast.localeInstalled", { name: "Français" })).toBe(
      "Pack de langue « Français » installé",
    );
    expect(t("nav.pages")).toBe("Pages"); // silent fallback to internal en

    // 3. Uninstall BOTH official zh-CN and en -> third-party fr stands alone and is protected by LAST_LOCALE_GUARD
    expect(await uninstallLocalePack("zh-CN", false)).toBe(true);
    expect(await uninstallLocalePack("en", false)).toBe(true);
    expect(installedLocaleIds()).toEqual(["fr"]);
    await reloadLocalePacksFromDisk();
    expect(installedLocaleIds()).toEqual(["fr"]); // never re-seeded
    expect(canUninstallLocalePack("fr")).toBe(false);
    expect(await uninstallLocalePack("fr", false)).toBe(false);

    // 4. Install ja, then uninstall fr cleanly -> falls back smoothly to ja
    await installLocalePack("ja");
    expect(installedLocaleIds()).toEqual(["ja", "fr"]);
    expect(await uninstallLocalePack("fr", false)).toBe(true);
    expect(installedLocaleIds()).toEqual(["ja"]);
    expect(resolvedLocale()).toBe("ja");
    expect(isLocalePackInstalled("fr")).toBe(false);

    // 5. File-based import installs fr cleanly as well
    const fromFile = await installLocalePackFromFile("/tmp/downloads/fr.json");
    expect(fromFile.id).toBe("fr");
    expect(fromFile.scriptGlyph).toBe("Fr");
    expect(isLocalePackInstalled("fr")).toBe(true);
  } finally {
    setNativeBridgeForTest(null);
    resetLocalePacksForTest();
  }
});

test("switches locale reactively, interpolates params, and maps legacy persisted tags", () => {
  resetLocaleState();
  try {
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
  } finally {
    resetLocaleState();
  }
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

test("switches language live from Settings Language Gallery subpane and syncs installed packs from Plugin Store", async () => {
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

  // Drill into the Language Gallery subpane: ONLY default installed zh-CN & en are shown (minimal UI)
  await app.press("id:language-entry-btn");
  await app.waitFor("id:language-gallery-subpane");
  await app.waitFor("id:language-select");
  await app.waitFor("id:language-opt-system");
  await app.waitFor("id:language-opt-zh-CN");
  await app.waitFor("id:language-opt-en");
  expect(app.shows("id:language-opt-ja")).toBe(false);
  expect(app.shows("id:language-opt-ko")).toBe(false);
  expect(app.shows("id:language-opt-zh-TW")).toBe(false);
  expect(app.texts()).toContain("简");
  expect(app.texts()).toContain("你好，世界");
  expect(app.texts()).toContain("En");
  expect(app.texts()).toContain("Hello, world");
  // Minimalism guard: zero extra "Go to Plugin Store" jump button or dual-section split
  expect(app.texts().some((txt) => txt.includes("插件市场") || txt.includes("更多语言"))).toBe(
    false,
  );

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

  // Install Japanese & Korean from Plugin Store -> immediately appear in Language Gallery and switch live
  await app.press("id:settings-nav-plugins");
  await app.waitFor("id:plugins-store-pane");
  await app.press("id:plugins-tab-locale");
  await app.waitFor("id:plugin-install-locale-locale-ja");
  await app.press("id:plugin-install-locale-locale-ja");
  await app.waitFor("id:plugin-apply-locale-locale-ja");
  await app.press("id:plugin-install-locale-locale-ko");
  await app.waitFor("id:plugin-apply-locale-locale-ko");

  await app.press("id:settings-nav-general");
  await app.waitFor("id:language-entry-btn");
  await app.press("id:language-entry-btn");
  await app.waitFor("id:language-opt-ja");
  await app.waitFor("id:language-opt-ko");
  expect(app.texts()).toContain("あ");
  expect(app.texts()).toContain("こんにちは、世界");
  expect(app.texts()).toContain("한");
  expect(app.texts()).toContain("안녕하세요, 세계");

  await app.press("id:language-opt-ja");
  await app.waitFor("text:外観");
  await app.press("id:language-opt-ko");
  await app.waitFor("text:화면");
});
