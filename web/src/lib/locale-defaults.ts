import type { ToneSelectOption } from "@/components/ui/select";
import type { AppLocale } from "@/lib/brand";

/**
 * High-frequency global & cross-border trade currencies pinned at the top of selectors.
 */
export const POPULAR_CURRENCIES: ReadonlyArray<string> = [
  "CNY",
  "USD",
  "EUR",
  "GBP",
  "JPY",
  "HKD",
  "SGD",
  "TWD",
  "KRW",
  "AUD",
  "CAD",
  "CHF",
  "NZD",
  "MYR",
  "THB",
  "VND",
  "IDR",
  "PHP",
  "INR",
  "AED",
  "SAR",
  "BRL",
  "MXN",
];

/**
 * Common global business & cross-border hub timezones pinned at the top of selectors.
 */
export const COMMON_TIMEZONES: ReadonlyArray<string> = [
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Taipei",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Asia/Bangkok",
  "Asia/Jakarta",
  "Asia/Kolkata",
  "Asia/Dubai",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Europe/Zurich",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Toronto",
  "America/Vancouver",
  "America/Sao_Paulo",
  "Australia/Sydney",
  "Pacific/Auckland",
  "UTC",
];

/**
 * Single source of truth: ISO 3166-1 alpha-2 country code -> IANA timezones.
 * Drives both timezone flag icons AND timezone -> default currency inference.
 */
const COUNTRY_TIMEZONES: Record<string, ReadonlyArray<string>> = {
  // Asia & Middle East
  CN: [
    "Asia/Shanghai",
    "Asia/Chongqing",
    "Asia/Chungking",
    "Asia/Harbin",
    "Asia/Urumqi",
    "Asia/Kashgar",
  ],
  HK: ["Asia/Hong_Kong"],
  MO: ["Asia/Macau", "Asia/Macao"],
  TW: ["Asia/Taipei"],
  SG: ["Asia/Singapore"],
  JP: ["Asia/Tokyo"],
  KR: ["Asia/Seoul"],
  KP: ["Asia/Pyongyang"],
  TH: ["Asia/Bangkok"],
  MY: ["Asia/Kuala_Lumpur", "Asia/Kuching"],
  ID: ["Asia/Jakarta", "Asia/Makassar", "Asia/Jayapura", "Asia/Pontianak"],
  VN: ["Asia/Ho_Chi_Minh", "Asia/Saigon"],
  PH: ["Asia/Manila"],
  KH: ["Asia/Phnom_Penh"],
  LA: ["Asia/Vientiane"],
  MM: ["Asia/Yangon", "Asia/Rangoon"],
  BN: ["Asia/Brunei"],
  TL: ["Asia/Dili"],
  IN: ["Asia/Kolkata", "Asia/Calcutta"],
  BD: ["Asia/Dhaka"],
  PK: ["Asia/Karachi"],
  LK: ["Asia/Colombo"],
  NP: ["Asia/Kathmandu", "Asia/Katmandu"],
  BT: ["Asia/Thimphu"],
  AF: ["Asia/Kabul"],
  AE: ["Asia/Dubai"],
  SA: ["Asia/Riyadh"],
  QA: ["Asia/Qatar"],
  KW: ["Asia/Kuwait"],
  BH: ["Asia/Bahrain"],
  OM: ["Asia/Muscat"],
  YE: ["Asia/Aden"],
  IL: ["Asia/Jerusalem"],
  JO: ["Asia/Amman"],
  LB: ["Asia/Beirut"],
  SY: ["Asia/Damascus"],
  IQ: ["Asia/Baghdad"],
  IR: ["Asia/Tehran"],
  CY: ["Asia/Nicosia", "Asia/Famagusta"],
  KZ: [
    "Asia/Almaty",
    "Asia/Aqtau",
    "Asia/Aqtobe",
    "Asia/Atyrau",
    "Asia/Oral",
    "Asia/Qostanay",
    "Asia/Qyzylorda",
  ],
  UZ: ["Asia/Tashkent", "Asia/Samarkand"],
  KG: ["Asia/Bishkek"],
  TJ: ["Asia/Dushanbe"],
  TM: ["Asia/Ashgabat"],
  AZ: ["Asia/Baku"],
  GE: ["Asia/Tbilisi"],
  AM: ["Asia/Yerevan"],
  MN: ["Asia/Ulaanbaatar", "Asia/Hovd", "Asia/Choibalsan"],

  // Europe
  GB: ["Europe/London"],
  IE: ["Europe/Dublin"],
  DE: ["Europe/Berlin", "Europe/Busingen"],
  FR: ["Europe/Paris"],
  CH: ["Europe/Zurich"],
  NL: ["Europe/Amsterdam"],
  BE: ["Europe/Brussels"],
  LU: ["Europe/Luxembourg"],
  AT: ["Europe/Vienna"],
  IT: ["Europe/Rome"],
  ES: ["Europe/Madrid", "Atlantic/Canary"],
  PT: ["Europe/Lisbon", "Atlantic/Azores", "Atlantic/Madeira"],
  SE: ["Europe/Stockholm"],
  NO: ["Europe/Oslo"],
  DK: ["Europe/Copenhagen"],
  FI: ["Europe/Helsinki"],
  PL: ["Europe/Warsaw"],
  CZ: ["Europe/Prague"],
  HU: ["Europe/Budapest"],
  RO: ["Europe/Bucharest"],
  BG: ["Europe/Sofia"],
  GR: ["Europe/Athens"],
  TR: ["Europe/Istanbul"],
  RU: [
    "Europe/Moscow",
    "Europe/Kaliningrad",
    "Europe/Samara",
    "Europe/Saratov",
    "Europe/Volgograd",
    "Europe/Astrakhan",
    "Europe/Kirov",
    "Europe/Ulyanovsk",
    "Asia/Yekaterinburg",
    "Asia/Omsk",
    "Asia/Novosibirsk",
    "Asia/Barnaul",
    "Asia/Tomsk",
    "Asia/Novokuznetsk",
    "Asia/Krasnoyarsk",
    "Asia/Irkutsk",
    "Asia/Chita",
    "Asia/Yakutsk",
    "Asia/Khandyga",
    "Asia/Vladivostok",
    "Asia/Ust-Nera",
    "Asia/Magadan",
    "Asia/Sakhalin",
    "Asia/Srednekolymsk",
    "Asia/Kamchatka",
    "Asia/Anadyr",
  ],
  UA: ["Europe/Kyiv", "Europe/Kiev"],
  BY: ["Europe/Minsk"],
  EE: ["Europe/Tallinn"],
  LV: ["Europe/Riga"],
  LT: ["Europe/Vilnius"],
  RS: ["Europe/Belgrade"],
  HR: ["Europe/Zagreb"],
  SI: ["Europe/Ljubljana"],
  SK: ["Europe/Bratislava"],
  BA: ["Europe/Sarajevo"],
  MK: ["Europe/Skopje"],
  ME: ["Europe/Podgorica"],
  AL: ["Europe/Tirane"],
  MD: ["Europe/Chisinau"],
  MT: ["Europe/Malta"],
  AD: ["Europe/Andorra"],
  MC: ["Europe/Monaco"],
  SM: ["Europe/San_Marino"],
  VA: ["Europe/Vatican"],
  LI: ["Europe/Vaduz"],
  GI: ["Europe/Gibraltar"],
  GG: ["Europe/Guernsey"],
  JE: ["Europe/Jersey"],
  IM: ["Europe/Isle_of_Man"],
  IS: ["Atlantic/Reykjavik"],
  FO: ["Atlantic/Faroe"],

  // Americas
  US: [
    "America/New_York",
    "America/Chicago",
    "America/Denver",
    "America/Los_Angeles",
    "America/Phoenix",
    "America/Anchorage",
    "America/Detroit",
    "America/Boise",
    "America/Adak",
    "America/Juneau",
    "America/Metlakatla",
    "America/Nome",
    "America/Sitka",
    "America/Yakutat",
    "America/Menominee",
    "Pacific/Honolulu",
  ],
  CA: [
    "America/Toronto",
    "America/Vancouver",
    "America/Montreal",
    "America/Edmonton",
    "America/Winnipeg",
    "America/Halifax",
    "America/St_Johns",
    "America/Regina",
    "America/Yellowknife",
    "America/Whitehorse",
    "America/Dawson",
    "America/Dawson_Creek",
    "America/Fort_Nelson",
    "America/Glace_Bay",
    "America/Goose_Bay",
    "America/Inuvik",
    "America/Iqaluit",
    "America/Moncton",
    "America/Rankin_Inlet",
    "America/Resolute",
    "America/Swift_Current",
    "America/Thunder_Bay",
    "America/Cambridge_Bay",
    "America/Creston",
  ],
  MX: [
    "America/Mexico_City",
    "America/Cancun",
    "America/Monterrey",
    "America/Tijuana",
    "America/Merida",
    "America/Chihuahua",
    "America/Ciudad_Juarez",
    "America/Hermosillo",
    "America/Mazatlan",
    "America/Matamoros",
    "America/Ojinaga",
    "America/Bahia_Banderas",
  ],
  BR: [
    "America/Sao_Paulo",
    "America/Manaus",
    "America/Fortaleza",
    "America/Recife",
    "America/Bahia",
    "America/Belem",
    "America/Cuiaba",
    "America/Campo_Grande",
    "America/Porto_Velho",
    "America/Rio_Branco",
    "America/Araguaina",
    "America/Boa_Vista",
    "America/Eirunepe",
    "America/Maceio",
    "America/Noronha",
    "America/Santarem",
  ],
  AR: ["America/Buenos_Aires"],
  CL: ["America/Santiago", "America/Punta_Arenas", "Pacific/Easter"],
  CO: ["America/Bogota"],
  PE: ["America/Lima"],
  VE: ["America/Caracas"],
  EC: ["America/Guayaquil", "Pacific/Galapagos"],
  UY: ["America/Montevideo"],
  PY: ["America/Asuncion"],
  BO: ["America/La_Paz"],
  PA: ["America/Panama"],
  CR: ["America/Costa_Rica"],
  GT: ["America/Guatemala"],
  SV: ["America/El_Salvador"],
  HN: ["America/Tegucigalpa"],
  NI: ["America/Managua"],
  BZ: ["America/Belize"],
  CU: ["America/Havana"],
  DO: ["America/Santo_Domingo"],
  JM: ["America/Jamaica"],
  PR: ["America/Puerto_Rico"],
  HT: ["America/Port-au-Prince"],
  BS: ["America/Nassau"],
  BB: ["America/Barbados"],
  TT: ["America/Port_of_Spain"],
  GY: ["America/Guyana"],
  SR: ["America/Paramaribo"],
  GF: ["America/Cayenne"],
  GL: ["America/Nuuk", "America/Godthab"],
  BM: ["Atlantic/Bermuda"],

  // Oceania & Pacific
  NZ: ["Pacific/Auckland", "Pacific/Chatham"],
  FJ: ["Pacific/Fiji"],
  GU: ["Pacific/Guam"],
  PG: ["Pacific/Port_Moresby"],
  WS: ["Pacific/Apia"],
  TO: ["Pacific/Tongatapu"],
  NC: ["Pacific/Noumea"],
  PF: ["Pacific/Tahiti"],
  SB: ["Pacific/Guadalcanal"],
  VU: ["Pacific/Efate"],
  PW: ["Pacific/Palau"],
  MH: ["Pacific/Majuro"],
  KI: ["Pacific/Tarawa"],
  NR: ["Pacific/Nauru"],

  // Africa & Indian Ocean
  EG: ["Africa/Cairo"],
  ZA: ["Africa/Johannesburg"],
  NG: ["Africa/Lagos"],
  KE: ["Africa/Nairobi"],
  MA: ["Africa/Casablanca"],
  DZ: ["Africa/Algiers"],
  TN: ["Africa/Tunis"],
  LY: ["Africa/Tripoli"],
  GH: ["Africa/Accra"],
  ET: ["Africa/Addis_Ababa"],
  TZ: ["Africa/Dar_es_Salaam"],
  UG: ["Africa/Kampala"],
  RW: ["Africa/Kigali"],
  CD: ["Africa/Kinshasa", "Africa/Lubumbashi"],
  AO: ["Africa/Luanda"],
  SN: ["Africa/Dakar"],
  CI: ["Africa/Abidjan"],
  ZW: ["Africa/Harare"],
  ZM: ["Africa/Lusaka"],
  MZ: ["Africa/Maputo"],
  NA: ["Africa/Windhoek"],
  BW: ["Africa/Gaborone"],
  SD: ["Africa/Khartoum"],
  CM: ["Africa/Douala"],
  ML: ["Africa/Bamako"],
  GN: ["Africa/Conakry"],
  SL: ["Africa/Freetown"],
  LR: ["Africa/Monrovia"],
  SO: ["Africa/Mogadishu"],
  DJ: ["Africa/Djibouti"],
  CV: ["Atlantic/Cape_Verde"],
  MG: ["Indian/Antananarivo"],
  MU: ["Indian/Mauritius"],
  MV: ["Indian/Maldives"],
  SC: ["Indian/Mahe"],
  RE: ["Indian/Reunion"],
  KM: ["Indian/Comoro"],
  CX: ["Indian/Christmas"],
  CC: ["Indian/Cocos"],
};

const TIMEZONE_TO_COUNTRY = new Map<string, string>();
for (const [country, zones] of Object.entries(COUNTRY_TIMEZONES)) {
  for (const tz of zones) {
    TIMEZONE_TO_COUNTRY.set(tz, country);
  }
}

const EUROZONE_COUNTRIES = new Set([
  "AD",
  "AT",
  "BE",
  "CY",
  "DE",
  "EE",
  "ES",
  "FI",
  "FR",
  "GF",
  "GR",
  "HR",
  "IE",
  "IT",
  "LT",
  "LU",
  "LV",
  "MC",
  "ME",
  "MT",
  "NL",
  "PT",
  "RE",
  "SI",
  "SK",
  "SM",
  "VA",
]);

/** Single country -> currency table (Eurozone resolved via EUROZONE_COUNTRIES). */
const COUNTRY_CURRENCY_MAP: Record<string, string> = {
  AE: "AED",
  AR: "ARS",
  AU: "AUD",
  BD: "BDT",
  BG: "BGN",
  BH: "BHD",
  BR: "BRL",
  CA: "CAD",
  CH: "CHF",
  CL: "CLP",
  CN: "CNY",
  CO: "COP",
  CZ: "CZK",
  DK: "DKK",
  EG: "EGP",
  GB: "GBP",
  HK: "HKD",
  HU: "HUF",
  ID: "IDR",
  IL: "ILS",
  IN: "INR",
  IS: "ISK",
  JP: "JPY",
  KE: "KES",
  KR: "KRW",
  KW: "KWD",
  KZ: "KZT",
  LI: "CHF",
  LK: "LKR",
  MA: "MAD",
  MO: "MOP",
  MX: "MXN",
  MY: "MYR",
  NG: "NGN",
  NO: "NOK",
  NZ: "NZD",
  OM: "OMR",
  PE: "PEN",
  PH: "PHP",
  PK: "PKR",
  PL: "PLN",
  PR: "USD",
  QA: "QAR",
  RO: "RON",
  RU: "RUB",
  SA: "SAR",
  SE: "SEK",
  SG: "SGD",
  TH: "THB",
  TR: "TRY",
  TW: "TWD",
  UA: "UAH",
  US: "USD",
  UY: "UYU",
  VN: "VND",
  ZA: "ZAR",
};

const SPECIAL_CURRENCY_EMOJIS: Record<string, string> = {
  EUR: "🇪🇺",
  XOF: "🌍",
  XAF: "🌍",
  XCD: "🌎",
  XPF: "🌏",
  XDR: "🌐",
  XSU: "🌐",
  XUA: "🌐",
  XXX: "🌐",
  XAU: "🪙",
  XAG: "🪙",
  XPT: "🪙",
  XPD: "🪙",
  ANG: "🇨🇼",
  XCG: "🇨🇼",
};

const CURRENCY_FALLBACK_SYMBOLS: Record<string, string> = {
  CNY: "¥",
  USD: "$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  HKD: "HK$",
  SGD: "S$",
  TWD: "NT$",
  KRW: "₩",
  AUD: "A$",
  CAD: "C$",
  CHF: "CHF",
  NZD: "NZ$",
  MYR: "RM",
  THB: "฿",
  VND: "₫",
  IDR: "Rp",
  PHP: "₱",
  INR: "₹",
  AED: "AED",
  SAR: "SAR",
  BRL: "R$",
  MXN: "MX$",
};

const TIMEZONE_REGION_LABELS: Record<string, { zh: string; en: string }> = {
  Asia: { zh: "亚洲", en: "Asia" },
  America: { zh: "美洲", en: "Americas" },
  Europe: { zh: "欧洲", en: "Europe" },
  Australia: { zh: "大洋洲", en: "Oceania" },
  Pacific: { zh: "太平洋", en: "Pacific" },
  Africa: { zh: "非洲", en: "Africa" },
  Atlantic: { zh: "大西洋", en: "Atlantic" },
  Indian: { zh: "印度洋", en: "Indian Ocean" },
  Antarctica: { zh: "南极洲", en: "Antarctica" },
  Arctic: { zh: "北极", en: "Arctic" },
  Other: { zh: "其他", en: "Other" },
};

type IntlWithSupportedValues = typeof Intl & {
  supportedValuesOf?: (key: "currency" | "timeZone") => string[];
};

const currencyListCache = new Map<AppLocale, ReadonlyArray<ToneSelectOption>>();
const timezoneListCache = new Map<AppLocale, ReadonlyArray<ToneSelectOption>>();
let regionDisplayNames: Intl.DisplayNames | null | undefined;

function isValidIsoRegion(iso2: string): boolean {
  if (!/^[A-Z]{2}$/.test(iso2) || iso2 === "ZZ" || iso2.startsWith("X")) return false;
  if (regionDisplayNames === undefined) {
    try {
      regionDisplayNames =
        typeof Intl.DisplayNames === "function"
          ? new Intl.DisplayNames(["en"], { type: "region" })
          : null;
    } catch {
      regionDisplayNames = null;
    }
  }
  if (!regionDisplayNames) return true;
  try {
    const resolved = regionDisplayNames.of(iso2);
    return Boolean(resolved && resolved !== iso2 && resolved !== "Unknown Region");
  } catch {
    return false;
  }
}

export function countryCodeToFlag(iso2: string): string {
  const code = iso2.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return "🌐";
  return String.fromCodePoint(0x1f1e6 + code.charCodeAt(0) - 65, 0x1f1e6 + code.charCodeAt(1) - 65);
}

/**
 * Resolve the ISO 3166-1 alpha-2 country code for an IANA timezone from the single registry.
 */
export function resolveTimezoneCountry(timezone: string): string | null {
  const tz = timezone.trim();
  if (!tz || tz === "UTC" || tz.startsWith("Etc/") || tz === "GMT") return null;

  const exact = TIMEZONE_TO_COUNTRY.get(tz);
  if (exact) return exact;

  if (tz.startsWith("Australia/")) return "AU";
  if (tz.startsWith("America/Argentina/")) return "AR";
  if (
    tz.startsWith("America/Indiana/") ||
    tz.startsWith("America/Kentucky/") ||
    tz.startsWith("America/North_Dakota/")
  ) {
    return "US";
  }
  if (tz.startsWith("Antarctica/")) return "AQ";
  return null;
}

/**
 * Resolve a recognizable flag or globe emoji for any ISO 4217 currency code.
 * Nearly all ISO 4217 codes start with their ISO 3166-1 alpha-2 country code.
 */
export function getCurrencyEmoji(currencyCode: string): string {
  const code = currencyCode.trim().toUpperCase();
  if (SPECIAL_CURRENCY_EMOJIS[code]) return SPECIAL_CURRENCY_EMOJIS[code];
  if (!/^[A-Z]{3}$/.test(code) || code.startsWith("X")) return "🌐";
  const region = code.slice(0, 2);
  return isValidIsoRegion(region) ? countryCodeToFlag(region) : "🌐";
}

/**
 * Resolve a recognizable country flag or regional globe emoji for any IANA timezone.
 */
export function getTimezoneEmoji(timezone: string): string {
  const country = resolveTimezoneCountry(timezone);
  if (country) return countryCodeToFlag(country);

  const tz = timezone.trim();
  const prefix = tz.includes("/") ? tz.split("/")[0] : "";
  if (prefix === "Asia" || prefix === "Pacific" || prefix === "Indian") return "🌏";
  if (prefix === "America") return "🌎";
  if (prefix === "Europe" || prefix === "Africa" || prefix === "Atlantic" || prefix === "Arctic") {
    return "🌍";
  }
  return "🌐";
}

function getSupportedCurrencies(): ReadonlyArray<string> {
  try {
    const intl = Intl as IntlWithSupportedValues;
    if (typeof intl.supportedValuesOf === "function") {
      const values = intl.supportedValuesOf("currency");
      if (values.length > 0) return values;
    }
  } catch {
    // Fallback below
  }
  return POPULAR_CURRENCIES;
}

function getSupportedTimezones(): ReadonlyArray<string> {
  try {
    const intl = Intl as IntlWithSupportedValues;
    if (typeof intl.supportedValuesOf === "function") {
      const values = intl.supportedValuesOf("timeZone");
      if (values.length > 0) {
        return values.includes("UTC") ? values : [...values, "UTC"];
      }
    }
  } catch {
    // Fallback below
  }
  return COMMON_TIMEZONES;
}

function getCurrencyDisplayName(code: string, locale: AppLocale): string {
  try {
    if (typeof Intl.DisplayNames === "function") {
      const dn = new Intl.DisplayNames([locale], { type: "currency" });
      const resolved = dn.of(code);
      if (resolved && resolved !== code) return resolved;
    }
  } catch {
    // Ignore unsupported code
  }
  return "";
}

function getCurrencySymbol(code: string, locale: AppLocale): string {
  const known = CURRENCY_FALLBACK_SYMBOLS[code];
  if (known) return known;
  try {
    const parts = new Intl.NumberFormat(locale, {
      style: "currency",
      currency: code,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).formatToParts(0);
    const sym = parts.find((p) => p.type === "currency")?.value;
    if (sym && sym !== code) return sym;
  } catch {
    // Fallback to empty
  }
  return "";
}

function formatCurrencyOptionLabel(code: string, locale: AppLocale): string {
  const name = getCurrencyDisplayName(code, locale);
  const symbol = getCurrencySymbol(code, locale);
  const suffix = symbol && symbol !== code ? ` (${symbol})` : "";
  if (name) return `${code} · ${name}${suffix}`;
  return `${code}${suffix}`;
}

function parseOffsetMinutes(offsetLabel: string): number {
  if (offsetLabel === "UTC+00:00" || offsetLabel === "UTC") return 0;
  const match = /^UTC([+-])(\d{2}):(\d{2})$/.exec(offsetLabel);
  if (!match) return 0;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

export function getTimezoneUtcOffset(timezone: string, referenceDate = new Date()): string {
  if (timezone === "UTC" || timezone === "Etc/UTC" || timezone === "Etc/GMT") {
    return "UTC+00:00";
  }
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "shortOffset",
    }).formatToParts(referenceDate);
    const raw = parts.find((p) => p.type === "timeZoneName")?.value ?? "";
    if (!raw || raw === "GMT" || raw === "UTC") return "UTC+00:00";
    const match = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(raw);
    if (match) {
      const sign = match[1];
      const hh = match[2].padStart(2, "0");
      const mm = (match[3] ?? "00").padStart(2, "0");
      return `UTC${sign}${hh}:${mm}`;
    }
  } catch {
    // Ignore invalid timezone
  }
  return "UTC+00:00";
}

function formatTimezoneOptionLabel(timezone: string, referenceDate: Date): string {
  const offset = getTimezoneUtcOffset(timezone, referenceDate);
  return `${timezone} · ${offset}`;
}

function getTimezoneRegionGroup(timezone: string, locale: AppLocale): string {
  const prefix = timezone.includes("/") ? timezone.split("/")[0] : "Other";
  const info = TIMEZONE_REGION_LABELS[prefix] ?? TIMEZONE_REGION_LABELS.Other;
  return locale === "zh-CN" ? info.zh : info.en;
}

export function detectBrowserTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) return tz;
  } catch {
    // Fallback below
  }
  return "Asia/Shanghai";
}

/**
 * Intelligently infer a default accounting currency from timezone (via its resolved country) and UI locale.
 * - Distinct regional countries (HK, TW, SG, JP, KR, GB, Eurozone, AU, CA, SEA, Middle East, LATAM, etc.)
 *   automatically map to their local ISO 4217 currency.
 * - CN / US zones respect explicit zh-CN <-> en switching (zh-CN -> CNY, en -> USD).
 */
export function inferBaseCurrency(timezone: string, locale: AppLocale): string {
  const country = resolveTimezoneCountry(timezone);
  if (country === "CN" || country === "US") {
    return locale === "zh-CN" ? "CNY" : "USD";
  }
  if (country) {
    if (EUROZONE_COUNTRIES.has(country)) return "EUR";
    const mapped = COUNTRY_CURRENCY_MAP[country];
    if (mapped) return mapped;
  }
  if (timezone.startsWith("Europe/")) return "EUR";
  return locale === "zh-CN" ? "CNY" : "USD";
}

export function formatCurrencySummary(currency: string, locale: AppLocale): string {
  const code = currency.toUpperCase();
  const emoji = getCurrencyEmoji(code);
  const name = getCurrencyDisplayName(code, locale);
  if (locale === "zh-CN" && name) return `${emoji} ${name} (${code})`;
  const symbol = getCurrencySymbol(code, locale);
  if (symbol && symbol !== code) return `${emoji} ${code} (${symbol})`;
  return `${emoji} ${code}`;
}

function buildBaseCurrencyOptions(locale: AppLocale): ReadonlyArray<ToneSelectOption> {
  const cached = currencyListCache.get(locale);
  if (cached) return cached;

  const popularGroup = locale === "zh-CN" ? "常用币种" : "Popular";
  const allGroup = locale === "zh-CN" ? "全部国际币种 (ISO 4217)" : "All Currencies (ISO 4217)";

  const supportedSet = new Set(getSupportedCurrencies());
  const popularSet = new Set(POPULAR_CURRENCIES);
  const result: ToneSelectOption[] = [];

  for (const code of POPULAR_CURRENCIES) {
    result.push({
      value: code,
      label: formatCurrencyOptionLabel(code, locale),
      icon: getCurrencyEmoji(code),
      group: popularGroup,
    });
  }

  const remaining = Array.from(supportedSet)
    .filter((code) => /^[A-Z]{3}$/.test(code) && !popularSet.has(code))
    .sort((a, b) => a.localeCompare(b));

  for (const code of remaining) {
    result.push({
      value: code,
      label: formatCurrencyOptionLabel(code, locale),
      icon: getCurrencyEmoji(code),
      group: allGroup,
    });
  }

  currencyListCache.set(locale, result);
  return result;
}

export function buildCurrencyOptions(
  currentCurrency: string,
  locale: AppLocale = "zh-CN",
): ReadonlyArray<ToneSelectOption> {
  const base = buildBaseCurrencyOptions(locale);
  const normalized = currentCurrency.trim().toUpperCase();
  if (!normalized || base.some((opt) => opt.value === normalized)) {
    return base;
  }
  return [
    {
      value: normalized,
      label: formatCurrencyOptionLabel(normalized, locale),
      icon: getCurrencyEmoji(normalized),
      group: locale === "zh-CN" ? "当前选择" : "Current",
    },
    ...base,
  ];
}

function buildBaseTimezoneOptions(locale: AppLocale): ReadonlyArray<ToneSelectOption> {
  const cached = timezoneListCache.get(locale);
  if (cached) return cached;

  const now = new Date();
  const commonGroup = locale === "zh-CN" ? "常用时区" : "Common";
  const commonSet = new Set(COMMON_TIMEZONES);

  const result: ToneSelectOption[] = COMMON_TIMEZONES.map((tz) => ({
    value: tz,
    label: formatTimezoneOptionLabel(tz, now),
    icon: getTimezoneEmoji(tz),
    group: commonGroup,
  }));

  const remaining = getSupportedTimezones()
    .filter((tz) => !commonSet.has(tz))
    .map((tz) => {
      const offset = getTimezoneUtcOffset(tz, now);
      return {
        tz,
        offset,
        minutes: parseOffsetMinutes(offset),
        region: getTimezoneRegionGroup(tz, locale),
      };
    });

  // Preserve predictable continent ordering, sorted by UTC offset then name inside each region.
  const regionOrder = Object.values(TIMEZONE_REGION_LABELS).map((r) =>
    locale === "zh-CN" ? r.zh : r.en,
  );
  const byRegion = new Map<string, typeof remaining>();
  for (const item of remaining) {
    const bucket = byRegion.get(item.region) ?? [];
    bucket.push(item);
    byRegion.set(item.region, bucket);
  }

  for (const region of regionOrder) {
    const bucket = byRegion.get(region);
    if (!bucket || bucket.length === 0) continue;
    bucket.sort((a, b) => a.minutes - b.minutes || a.tz.localeCompare(b.tz));
    for (const item of bucket) {
      result.push({
        value: item.tz,
        label: `${item.tz} · ${item.offset}`,
        icon: getTimezoneEmoji(item.tz),
        group: region,
      });
    }
  }

  timezoneListCache.set(locale, result);
  return result;
}

export function buildTimezoneOptions(
  currentTimezone: string,
  locale: AppLocale = "zh-CN",
): ReadonlyArray<ToneSelectOption> {
  const base = buildBaseTimezoneOptions(locale);
  const normalized = currentTimezone.trim();
  if (!normalized || base.some((opt) => opt.value === normalized)) {
    return base;
  }
  const now = new Date();
  return [
    {
      value: normalized,
      label: formatTimezoneOptionLabel(normalized, now),
      icon: getTimezoneEmoji(normalized),
      group: locale === "zh-CN" ? "当前选择" : "Current",
    },
    ...base,
  ];
}

/**
 * Detect known provider preset slug from an API key prefix (only unambiguous prefixes).
 */
export function detectPresetSlugFromApiKey(rawKey: string): string | null {
  const key = rawKey.trim();
  if (key.length < 8) return null;
  if (key.startsWith("sk-ant-")) return "anthropic";
  if (key.startsWith("AIza")) return "gemini";
  if (key.startsWith("sk-or-")) return "openrouter";
  if (key.startsWith("sk-proj-")) return "openai";
  return null;
}
