import { expect, open, type StubResponse, test } from "nsh/test";
import { createHeadlessNativeBridgeMock, setNativeBridgeForTest } from "../native";
import {
  clearHeadlessRemoteLocalePacks,
  registerHeadlessRemoteLocalePack,
  sha256HexUtf8,
} from "../nativeLocalePackHelpers";
import {
  ALL_LOCALE_IDS,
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
  installLocalePackFromUrl,
  isLocalePackInstalled,
  isOfficialLocalePack,
  type LocaleId,
  localePreference,
  OFFICIAL_LOCALE_CATALOG,
  OFFICIAL_LOCALE_CATALOG_BY_ID,
  type OfficialLocaleId,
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

const SYNTHETIC_OFFICIAL_OVERRIDES: Record<OfficialLocaleId, Record<string, string>> = {
  "zh-CN": zhCN,
  en,
  "zh-TW": {
    ...en,
    "settings.nav.appearance": "外觀",
    "settings.plugins.tab.locale": "語言包",
    "settings.plugins.toast.localeInstalled": "已安裝語言包「{name}」",
    "settings.plugins.locale.lastLocaleGuard": "至少需保留一種介面語言",
  },
  ja: {
    ...en,
    "settings.nav.appearance": "外観",
    "settings.plugins.tab.locale": "言語パック",
    "settings.plugins.toast.localeInstalled": "言語パック「{name}」をインストールしました",
  },
  ko: {
    ...en,
    "settings.nav.appearance": "화면",
    "settings.plugins.tab.locale": "언어 팩",
    "settings.plugins.toast.localeInstalled": "언어 팩 '{name}'을(를) 설치했습니다",
  },
};

function makeSyntheticOfficialPackJson(locale: OfficialLocaleId): string {
  const entry = OFFICIAL_LOCALE_CATALOG_BY_ID[locale];
  return JSON.stringify({
    schema_version: entry.schemaVersion,
    id: entry.pluginId,
    locale: entry.id,
    version: entry.version,
    nativeName: entry.nativeName,
    englishName: entry.englishName,
    scriptGlyph: entry.scriptGlyph,
    specimen: entry.specimen,
    bcp47: entry.bcp47,
    matchPrefixes: [...entry.matchPrefixes],
    searchAliases: [...(entry.searchAliases ?? [])],
    messages: SYNTHETIC_OFFICIAL_OVERRIDES[locale],
  });
}

function makeOfficialLocaleNetworkStubs(): Record<string, StubResponse> {
  const stubs: Record<string, StubResponse> = {};
  for (const entry of OFFICIAL_LOCALE_CATALOG) {
    stubs[`GET ${entry.downloadUrl}`] = {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-fdbase-headless-sha256": entry.sha256,
      },
      body: makeSyntheticOfficialPackJson(entry.id),
    };
  }
  return stubs;
}

function resetLocaleState(): void {
  clearHeadlessRemoteLocalePacks();
  setNativeBridgeForTest({});
  resetLocalePacksForTest();
  setLocalePreference("system", false);
}

test("OFFICIAL_LOCALE_CATALOG has zero bundled translation dictionaries and zh-CN/en fallback catalogs are 100% symmetrical", () => {
  const zhKeys = Object.keys(zhCN).sort();
  const enKeys = Object.keys(en).sort();
  expect(enKeys).toEqual(zhKeys);
  expect(CANONICAL_MESSAGE_KEY_COUNT).toBe(zhKeys.length);
  expect(ALL_LOCALE_IDS).toEqual(["zh-CN", "en", "zh-TW", "ja", "ko"]);
  expect(OFFICIAL_LOCALE_CATALOG.map((p) => p.id)).toEqual(["zh-CN", "en", "zh-TW", "ja", "ko"]);
  expect(SUPPORTED_LOCALES.map((l) => l.id)).toEqual(["zh-CN", "en", "zh-TW", "ja", "ko"]);

  const expectedPluginIds: Record<OfficialLocaleId, string> = {
    "zh-CN": "fdbase.locale.zh-cn",
    en: "fdbase.locale.en",
    "zh-TW": "fdbase.locale.zh-tw",
    ja: "fdbase.locale.ja",
    ko: "fdbase.locale.ko",
  };

  for (const entry of OFFICIAL_LOCALE_CATALOG) {
    expect(entry.schemaVersion).toBe("fdbase.locale.pack/v1");
    expect(entry.pluginId).toBe(expectedPluginIds[entry.id]);
    expect(entry.version).toBe("1.0.0");
    expect(entry.nativeName.trim().length).toBeGreaterThan(0);
    expect(entry.englishName.trim().length).toBeGreaterThan(0);
    expect(entry.scriptGlyph.trim().length).toBeGreaterThan(0);
    expect(entry.specimen.trim().length).toBeGreaterThan(0);
    expect(entry.bcp47.trim().length).toBeGreaterThan(0);
    expect(entry.matchPrefixes.length).toBeGreaterThan(0);
    expect(entry.downloadUrl).toBe(
      `https://github.com/fdbase/fdbase/raw/main/plugins/locales/${entry.id}.json`,
    );
    expect(/^[0-9a-f]{64}$/.test(entry.sha256)).toBe(true);
    expect(entry.sizeBytes).toBeGreaterThan(100_000);
    expect(entry.entriesCount).toBe(zhKeys.length);
    // Lightweight catalog metadata MUST NOT carry bundled translation dictionaries
    expect("messages" in entry).toBe(false);

    const coverage = getLocalePackCoverage(entry.id);
    expect(coverage.translated).toBe(zhKeys.length);
    expect(coverage.total).toBe(zhKeys.length);
    expect(coverage.percent).toBe(100);
  }

  for (const key of zhKeys as (keyof typeof zhCN)[]) {
    const valZh = zhCN[key];
    const valEn = en[key];
    expect(typeof valZh).toBe("string");
    expect(valZh.trim().length).toBeGreaterThan(0);
    expect(typeof valEn).toBe("string");
    expect(valEn.trim().length).toBeGreaterThan(0);
    expect(extractPlaceholders(valZh)).toEqual(extractPlaceholders(valEn));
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

test("supports HTTPS download + SHA-256 verification for all 5 official packs (including re-installing uninstalled zh-CN/en), clean failure handling, non-resurrection, and last-locale guard", async () => {
  resetLocaleState();
  const urlInstallCalls: Array<{ url: string; expectedSha256: string | null | undefined }> = [];
  const syntheticPayloads = new Map<string, string>(
    OFFICIAL_LOCALE_CATALOG.map((entry) => [
      entry.downloadUrl,
      makeSyntheticOfficialPackJson(entry.id),
    ]),
  );
  let forcedFailureForUrl: { url: string; error: string } | null = null;
  const baseMock = createHeadlessNativeBridgeMock();

  setNativeBridgeForTest({
    localePacksList: baseMock.localePacksList,
    localePackInstallJson: baseMock.localePackInstallJson,
    localePackUninstall: baseMock.localePackUninstall,
    localePackInstallUrl: async (url, expectedSha256) => {
      urlInstallCalls.push({ url, expectedSha256 });
      if (forcedFailureForUrl && forcedFailureForUrl.url === url) {
        throw new Error(forcedFailureForUrl.error);
      }
      const payload = syntheticPayloads.get(url);
      if (!payload) {
        return baseMock.localePackInstallUrl(url, expectedSha256);
      }
      return baseMock.localePackInstallJson(payload);
    },
  });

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

    // Download failure / SHA-256 mismatch MUST reject cleanly without faking install
    forcedFailureForUrl = {
      url: OFFICIAL_LOCALE_CATALOG_BY_ID.ja.downloadUrl,
      error: "DOWNLOAD_FAILED: network unreachable",
    };
    let downloadErr = "";
    try {
      await installLocalePack("ja");
    } catch (err) {
      downloadErr = err instanceof Error ? err.message : String(err);
    }
    expect(downloadErr).toContain("DOWNLOAD_FAILED");
    expect(isLocalePackInstalled("ja")).toBe(false);
    expect(urlInstallCalls[urlInstallCalls.length - 1]).toEqual({
      url: OFFICIAL_LOCALE_CATALOG_BY_ID.ja.downloadUrl,
      expectedSha256: OFFICIAL_LOCALE_CATALOG_BY_ID.ja.sha256,
    });

    forcedFailureForUrl = {
      url: OFFICIAL_LOCALE_CATALOG_BY_ID.ja.downloadUrl,
      error: "SHA256_MISMATCH: digest mismatch",
    };
    let shaErr = "";
    try {
      await installLocalePack("ja");
    } catch (err) {
      shaErr = err instanceof Error ? err.message : String(err);
    }
    expect(shaErr).toContain("SHA256_MISMATCH");
    expect(isLocalePackInstalled("ja")).toBe(false);
    forcedFailureForUrl = null;

    // Install ja, ko, zh-TW via HTTPS URL + SHA-256 and switch live
    const jaInstalled = await installLocalePack("ja");
    expect(jaInstalled.id).toBe("ja");
    expect(jaInstalled.filePath).toBe("/tmp/fdbase-headless/plugins/locales/ja.json");
    expect(urlInstallCalls[urlInstallCalls.length - 1]).toEqual({
      url: OFFICIAL_LOCALE_CATALOG_BY_ID.ja.downloadUrl,
      expectedSha256: OFFICIAL_LOCALE_CATALOG_BY_ID.ja.sha256,
    });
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

    // Re-installing uninstalled zh-CN & en MUST invoke nativeBridge.localePackInstallUrl (zero offline backdoor!)
    urlInstallCalls.length = 0;
    await installLocalePack("zh-CN");
    await installLocalePack("en");
    expect(urlInstallCalls).toEqual([
      {
        url: OFFICIAL_LOCALE_CATALOG_BY_ID["zh-CN"].downloadUrl,
        expectedSha256: OFFICIAL_LOCALE_CATALOG_BY_ID["zh-CN"].sha256,
      },
      {
        url: OFFICIAL_LOCALE_CATALOG_BY_ID.en.downloadUrl,
        expectedSha256: OFFICIAL_LOCALE_CATALOG_BY_ID.en.sha256,
      },
    ]);
    expect(installedLocaleIds()).toEqual(["zh-CN", "en", "zh-TW", "ja", "ko"]);
    expect(await uninstallLocalePack("zh-CN", false)).toBe(true);
    expect(await uninstallLocalePack("en", false)).toBe(true);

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
    clearHeadlessRemoteLocalePacks();
    setNativeBridgeForTest(null);
    resetLocalePacksForTest();
  }
});

test("supports truly open third-party community JSON language pack (fr) via HTTPS URL, JSON & file import, live t() + fallback, and clean uninstall", async () => {
  const frJson = makeCommunityFrenchPackJson();
  const frSha256 = sha256HexUtf8(frJson);
  const frRemoteUrl = "https://community.example.com/locales/fr.json";
  const parsedFr = parseLocalePackJson(frJson);
  expect(parsedFr.id).toBe("fr");
  expect(parsedFr.isOfficial).toBe(false);
  expect(parsedFr.scriptGlyph).toBe("Fr");

  // Configure stateful bridge mock with real SHA-256 verification on HTTPS URLs + custom file reader
  const customFiles = new Map<string, string>([["/tmp/downloads/fr.json", frJson]]);
  resetLocaleState();
  registerHeadlessRemoteLocalePack(frRemoteUrl, frJson);
  const jaJson = makeSyntheticOfficialPackJson("ja");
  const baseMock = createHeadlessNativeBridgeMock();
  setNativeBridgeForTest({
    localePacksList: baseMock.localePacksList,
    localePackInstallJson: baseMock.localePackInstallJson,
    localePackUninstall: baseMock.localePackUninstall,
    localePackInstallUrl: async (url, expectedSha256) => {
      if (url === OFFICIAL_LOCALE_CATALOG_BY_ID.ja.downloadUrl) {
        return baseMock.localePackInstallJson(jaJson);
      }
      return baseMock.localePackInstallUrl(url, expectedSha256);
    },
    localePackInstallFile: async (sourcePath) => {
      const payload = customFiles.get(sourcePath);
      if (!payload) throw new Error(`FILE_OPEN_FAILED: missing ${sourcePath}`);
      return baseMock.localePackInstallJson(payload);
    },
  });

  try {
    // Open LocaleId = string (zero closed 5-language union restriction)
    const arbitraryLocale: LocaleId = "fr";
    expect(isOfficialLocalePack(arbitraryLocale)).toBe(false);
    expect(isOfficialLocalePack("zh-CN")).toBe(true);

    // 0. Third-party HTTPS URL guards: reject insecure non-loopback http:// and wrong SHA-256 cleanly
    let insecureErr = "";
    try {
      await installLocalePackFromUrl("http://community.example.com/locales/fr.json", frSha256);
    } catch (err) {
      insecureErr = err instanceof Error ? err.message : String(err);
    }
    expect(insecureErr).toContain("INSECURE_URL");
    expect(isLocalePackInstalled("fr")).toBe(false);

    let wrongShaErr = "";
    try {
      await installLocalePackFromUrl(frRemoteUrl, "0".repeat(64));
    } catch (err) {
      wrongShaErr = err instanceof Error ? err.message : String(err);
    }
    expect(wrongShaErr).toContain("SHA256_MISMATCH");
    expect(isLocalePackInstalled("fr")).toBe(false);

    // 1. Install arbitrary third-party pack over HTTPS with verified SHA-256 -> registers live in installedLocales()
    const installedFr = await installLocalePackFromUrl(frRemoteUrl, frSha256);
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

    // 5. Direct JSON import & file-based import both install fr cleanly as well
    const fromJson = await installLocalePackFromJson(frJson);
    expect(fromJson.id).toBe("fr");
    expect(await uninstallLocalePack("fr", false)).toBe(true);
    const fromFile = await installLocalePackFromFile("/tmp/downloads/fr.json");
    expect(fromFile.id).toBe("fr");
    expect(fromFile.scriptGlyph).toBe("Fr");
    expect(isLocalePackInstalled("fr")).toBe(true);
  } finally {
    clearHeadlessRemoteLocalePacks();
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
    expect(t("nav.home")).toBe("主页");
    expect(t("nav.agent")).toBe("沟通");
    expect(t("nav.plugins")).toBe("插件");
    expect(t("nav.workspace")).toBe("知识");
    expect(t("nav.memory")).toBe("记忆");
    expect(t("nav.calendar")).toBe("日历");
    expect(t("nav.meetings")).toBe("会议");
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
  expect(appEn.texts()).not.toContain("知识");

  const appZh = await open("../../shell/ShellTestHarness.tsx", {
    width: 1280,
    height: 800,
    locale: "zh-Hans-CN",
  });
  expect(appZh.texts()).toContain("沟通");
  expect(appZh.texts()).toContain("插件");
  expect(appZh.texts()).toContain("知识");
  expect(appZh.texts()).toContain("记忆");
});

test("switches language live from Settings Language Gallery subpane and syncs installed packs from Plugin Store", async () => {
  const app = await open("../../views/agent/AgentTestHarness.tsx", {
    width: 1360,
    height: 860,
    locale: "zh-Hans-CN",
    network: makeOfficialLocaleNetworkStubs(),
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
  await app.waitFor("id:plugin-install-locale-ja");
  await app.press("id:plugin-install-locale-ja");
  await app.waitFor("id:plugin-uninstall-locale-ja");
  await app.press("id:plugin-install-locale-ko");
  await app.waitFor("id:plugin-uninstall-locale-ko");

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

test("stale on-disk zh-CN locale pack missing newly added keys falls back to built-in zhCN instead of English", async () => {
  resetLocaleState();
  const staleMessages: Record<string, string> = { ...zhCN };
  delete staleMessages["settings.plugins.tab.recommended"];
  const stalePayload = JSON.stringify({
    schema: "fdbase.locale.pack/v1",
    id: "zh-CN",
    bcp47: "zh-Hans-CN",
    native_name: "简体中文",
    english_name: "Simplified Chinese",
    script_glyph: "简",
    specimen: "你好，世界",
    match_prefixes: ["zh-hans", "zh-cn", "zh-sg", "zh"],
    messages: staleMessages,
  });

  const baseMock = createHeadlessNativeBridgeMock();
  setNativeBridgeForTest({
    localePacksList: async () => ({
      dir: "/tmp/fdbase-headless/plugins/locales",
      packs: [
        {
          locale: "zh-CN",
          pluginId: "fdbase.locale.zh-cn",
          filePath: "/tmp/fdbase-headless/plugins/locales/zh-CN.json",
          sizeBytes: stalePayload.length,
          sha256: "0".repeat(64),
          rawJson: stalePayload,
        },
      ],
    }),
    localePackInstallJson: baseMock.localePackInstallJson,
    localePackUninstall: baseMock.localePackUninstall,
    localePackInstallUrl: baseMock.localePackInstallUrl,
  });

  try {
    await hydrateLocalePacksFromDisk();
    setLocalePreference("zh-CN");
    expect(t("settings.plugins.tab.recommended")).toBe("推荐");
    expect(t("settings.plugins.tab.core")).toBe("核心模块");
  } finally {
    setNativeBridgeForTest(null);
    resetLocaleState();
  }
});
