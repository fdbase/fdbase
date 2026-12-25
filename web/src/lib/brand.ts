export type AppLocale = "zh-CN" | "en";

export interface BrandLocaleCopy {
  brandName: string;
  tagline: string;
}

export interface BrandPalette {
  mode?: string;
  canvasLight?: string;
  canvasDark?: string;
  surfaceLight?: string;
  surfaceDark?: string;
  borderLight?: string;
  borderDark?: string;
  accentColor?: string;
  accentColorDark?: string;
  inkMutedLight?: string;
  inkMutedDark?: string;
}

export interface BrandConfig {
  schemaVersion: string;
  brandName: string;
  brandNameZh: string;
  defaultLocale: AppLocale;
  tagline: string;
  ecosystem: string;
  locales: Record<AppLocale, BrandLocaleCopy>;
  palette?: BrandPalette;
}

export const POWERED_BY_LABEL = "Powered by FDBase";
export const POWERED_BY_URL = "https://fdbase.com";

export const DEFAULT_BRAND: BrandConfig = {
  schemaVersion: "1.0",
  brandName: "FDBase",
  brandNameZh: "FDBase",
  defaultLocale: "zh-CN",
  tagline: "The Open-Source Enterprise Data & Action Foundation for FDEs",
  ecosystem: "FDBase",
  locales: {
    en: {
      brandName: "FDBase",
      tagline: "The Open-Source Enterprise Data & Action Foundation for FDEs",
    },
    "zh-CN": {
      brandName: "FDBase",
      tagline: "开源企业级数据本体与 AI 行动基座",
    },
  },
};

declare global {
  interface Window {
    __FDBASE_BRAND__?: Partial<BrandConfig> & Record<string, unknown>;
  }
}

export function normalizeAppLocale(raw: string | null | undefined): AppLocale | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "zh" || lower === "zh-cn" || lower.startsWith("zh-")) return "zh-CN";
  if (lower === "en" || lower.startsWith("en-")) return "en";
  return null;
}

function pickNonEmpty(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

export function mergeBrandConfig(
  raw: (Partial<BrandConfig> & Record<string, unknown>) | null | undefined,
): BrandConfig {
  if (!raw || typeof raw !== "object") return DEFAULT_BRAND;

  const brandName = pickNonEmpty(raw.brandName, raw.brand_name) ?? DEFAULT_BRAND.brandName;
  const brandNameZh = pickNonEmpty(raw.brandNameZh, raw.brand_name_zh) ?? DEFAULT_BRAND.brandNameZh;
  const tagline = pickNonEmpty(raw.tagline) ?? DEFAULT_BRAND.tagline;
  const defaultLocale =
    normalizeAppLocale(pickNonEmpty(raw.defaultLocale, raw.default_locale)) ??
    DEFAULT_BRAND.defaultLocale;

  const rawLocales =
    raw.locales && typeof raw.locales === "object"
      ? (raw.locales as Record<string, Partial<BrandLocaleCopy> | undefined>)
      : undefined;

  return {
    schemaVersion:
      typeof raw.schemaVersion === "string" ? raw.schemaVersion : DEFAULT_BRAND.schemaVersion,
    brandName,
    brandNameZh,
    defaultLocale,
    tagline,
    ecosystem: pickNonEmpty(raw.ecosystem) ?? DEFAULT_BRAND.ecosystem,
    locales: {
      en: {
        brandName: rawLocales?.en?.brandName?.trim() || brandName,
        tagline: rawLocales?.en?.tagline?.trim() || tagline,
      },
      "zh-CN": {
        brandName:
          rawLocales?.["zh-CN"]?.brandName?.trim() ||
          (brandNameZh && brandName !== brandNameZh ? `${brandName}｜${brandNameZh}` : brandName),
        tagline: rawLocales?.["zh-CN"]?.tagline?.trim() || DEFAULT_BRAND.locales["zh-CN"].tagline,
      },
    },
    palette:
      raw.palette && typeof raw.palette === "object" ? (raw.palette as BrandPalette) : undefined,
  };
}

export function getInitialBrand(): BrandConfig {
  if (typeof window === "undefined") return DEFAULT_BRAND;
  return mergeBrandConfig(window.__FDBASE_BRAND__);
}

export function resolveBrandCopy(brand: BrandConfig, locale: AppLocale): BrandLocaleCopy {
  const entry = brand.locales[locale];
  if (entry) return entry;
  return locale === "zh-CN" ? brand.locales["zh-CN"] : brand.locales.en;
}

export function syncDocumentBrand(brand: BrandConfig, locale: AppLocale): void {
  if (typeof document === "undefined") return;
  const copy = resolveBrandCopy(brand, locale);
  document.documentElement.lang = locale;
  document.title = copy.brandName;
}
