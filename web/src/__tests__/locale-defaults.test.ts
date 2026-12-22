import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCurrencyOptions,
  buildTimezoneOptions,
  detectPresetSlugFromApiKey,
  formatCurrencySummary,
  getCurrencyEmoji,
  getTimezoneEmoji,
  getTimezoneUtcOffset,
  inferBaseCurrency,
  resolveTimezoneCountry,
} from "../lib/locale-defaults.ts";

describe("locale-defaults smart inference & full ISO/IANA catalogs", () => {
  it("infers currency accurately across global regions and locales", () => {
    assert.equal(inferBaseCurrency("Asia/Shanghai", "zh-CN"), "CNY");
    assert.equal(inferBaseCurrency("Asia/Shanghai", "en"), "USD");
    assert.equal(inferBaseCurrency("Asia/Hong_Kong", "zh-CN"), "HKD");
    assert.equal(inferBaseCurrency("Asia/Taipei", "zh-CN"), "TWD");
    assert.equal(inferBaseCurrency("Asia/Singapore", "en"), "SGD");
    assert.equal(inferBaseCurrency("Asia/Tokyo", "en"), "JPY");
    assert.equal(inferBaseCurrency("Asia/Seoul", "en"), "KRW");
    assert.equal(inferBaseCurrency("Asia/Dubai", "en"), "AED");
    assert.equal(inferBaseCurrency("Asia/Kolkata", "en"), "INR");
    assert.equal(inferBaseCurrency("Asia/Bangkok", "en"), "THB");
    assert.equal(inferBaseCurrency("Asia/Ho_Chi_Minh", "en"), "VND");
    assert.equal(inferBaseCurrency("Australia/Sydney", "en"), "AUD");
    assert.equal(inferBaseCurrency("Pacific/Auckland", "en"), "NZD");
    assert.equal(inferBaseCurrency("America/Toronto", "en"), "CAD");
    assert.equal(inferBaseCurrency("America/Sao_Paulo", "en"), "BRL");
    assert.equal(inferBaseCurrency("Europe/London", "en"), "GBP");
    assert.equal(inferBaseCurrency("Europe/Zurich", "en"), "CHF");
    assert.equal(inferBaseCurrency("Europe/Berlin", "en"), "EUR");
    assert.equal(inferBaseCurrency("Europe/Paris", "en"), "EUR");
    assert.equal(inferBaseCurrency("Europe/Budapest", "en"), "HUF");
    assert.equal(inferBaseCurrency("Asia/Jerusalem", "en"), "ILS");
    assert.equal(inferBaseCurrency("America/Bogota", "en"), "COP");
    assert.equal(inferBaseCurrency("America/New_York", "en"), "USD");
    assert.equal(inferBaseCurrency("America/New_York", "zh-CN"), "CNY");
    assert.equal(resolveTimezoneCountry("Asia/Shanghai"), "CN");
    assert.equal(resolveTimezoneCountry("Europe/Paris"), "FR");
    assert.equal(resolveTimezoneCountry("UTC"), null);
  });

  it("provides full ISO 4217 currency coverage with popular currencies pinned and zero duplicates", () => {
    const zhOptions = buildCurrencyOptions("CNY", "zh-CN");
    const enOptions = buildCurrencyOptions("USD", "en");

    assert.ok(zhOptions.length >= 100, `expected >= 100 ISO currencies, got ${zhOptions.length}`);
    assert.equal(zhOptions[0]?.value, "CNY");
    assert.equal(zhOptions[0]?.group, "常用币种");
    assert.equal(enOptions[0]?.group, "Popular");

    const values = new Set(zhOptions.map((o) => o.value));
    assert.equal(values.size, zhOptions.length, "currency options must not contain duplicates");
    assert.ok(values.has("CHF") && values.has("AED") && values.has("BRL") && values.has("TWD"));
    assert.ok(zhOptions.some((o) => o.value === "CNY" && o.label.includes("CNY")));
    assert.ok(enOptions.some((o) => o.value === "USD" && o.label.includes("USD")));
    assert.ok(
      zhOptions.every((o) => typeof o.icon === "string" && o.icon.length > 0),
      "every currency option must include an icon/emoji",
    );
    assert.equal(getCurrencyEmoji("CNY"), "🇨🇳");
    assert.equal(getCurrencyEmoji("USD"), "🇺🇸");
    assert.equal(getCurrencyEmoji("EUR"), "🇪🇺");
    assert.equal(getCurrencyEmoji("JPY"), "🇯🇵");
    assert.equal(getCurrencyEmoji("XDR"), "🌐");
  });

  it("provides full IANA timezone coverage with UTC offsets, region groups, and zero duplicates", () => {
    const zhZones = buildTimezoneOptions("Asia/Shanghai", "zh-CN");
    const enZones = buildTimezoneOptions("America/New_York", "en");

    assert.ok(zhZones.length >= 300, `expected >= 300 IANA timezones, got ${zhZones.length}`);
    assert.equal(zhZones[0]?.group, "常用时区");
    assert.equal(enZones[0]?.group, "Common");

    const values = new Set(zhZones.map((o) => o.value));
    assert.equal(values.size, zhZones.length, "timezone options must not contain duplicates");
    assert.ok(values.has("Asia/Shanghai") && values.has("Pacific/Auckland") && values.has("UTC"));

    assert.equal(getTimezoneUtcOffset("Asia/Shanghai"), "UTC+08:00");
    assert.equal(getTimezoneUtcOffset("UTC"), "UTC+00:00");
    assert.ok(zhZones.every((o) => /UTC[+-]\d{2}:\d{2}$/.test(o.label)));
    assert.ok(
      zhZones.every((o) => typeof o.icon === "string" && o.icon.length > 0),
      "every timezone option must include an icon/emoji",
    );
    assert.equal(getTimezoneEmoji("Asia/Shanghai"), "🇨🇳");
    assert.equal(getTimezoneEmoji("America/New_York"), "🇺🇸");
    assert.equal(getTimezoneEmoji("Europe/London"), "🇬🇧");
    assert.equal(getTimezoneEmoji("Asia/Tokyo"), "🇯🇵");
    assert.equal(getTimezoneEmoji("UTC"), "🌐");
  });

  it("formats concise localized currency summaries", () => {
    assert.ok(formatCurrencySummary("CNY", "zh-CN").includes("🇨🇳"));
    assert.ok(formatCurrencySummary("CNY", "zh-CN").includes("CNY"));
    assert.equal(formatCurrencySummary("USD", "en"), "🇺🇸 USD ($)");
    assert.equal(formatCurrencySummary("ZZZ", "en"), "🌐 ZZZ");
  });

  it("prepends unknown custom timezone or currency cleanly", () => {
    const tzOpts = buildTimezoneOptions("Etc/GMT+5", "en");
    assert.equal(tzOpts[0]?.value, "Etc/GMT+5");

    const curOpts = buildCurrencyOptions("XAU", "en");
    assert.equal(curOpts[0]?.value, "XAU");
  });

  it("auto-detects unmistakable provider prefixes from API keys", () => {
    assert.equal(detectPresetSlugFromApiKey("sk-ant-api03-abcdef123456"), "anthropic");
    assert.equal(detectPresetSlugFromApiKey("AIzaSyD-exampleKey123456"), "gemini");
    assert.equal(detectPresetSlugFromApiKey("sk-or-v1-abcdef123456"), "openrouter");
    assert.equal(detectPresetSlugFromApiKey("sk-proj-abcdef123456"), "openai");
    assert.equal(detectPresetSlugFromApiKey("sk-1234567890abcdef"), null);
    assert.equal(detectPresetSlugFromApiKey("short"), null);
  });
});
