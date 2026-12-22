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

export const DEFAULT_BRAND: BrandConfig = {
  schemaVersion: "1.0",
  brandName: "FDBase",
  brandNameZh: "FDBase",
  defaultLocale: "zh-CN",
  tagline: "The 100% Apache-2.0 Open-Source AI Workspace: File Vault × AI Base × Full-Power Agent",
  ecosystem: "FDBase",
  locales: {
    en: {
      brandName: "FDBase",
      tagline:
        "The 100% Apache-2.0 Open-Source AI Workspace: File Vault × AI Base × Full-Power Agent",
    },
    "zh-CN": {
      brandName: "FDBase",
      tagline: "100% 免费开源的全球企业级私有 AI 工作台：空间网盘 × AI 多维表格 × 满血原生 AI 员工",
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

export function mergeBrandConfig(
  raw: (Partial<BrandConfig> & Record<string, unknown>) | null | undefined,
): BrandConfig {
  if (!raw || typeof raw !== "object") return DEFAULT_BRAND;

  const brandName =
    typeof raw.brandName === "string" && raw.brandName.trim()
      ? raw.brandName.trim()
      : typeof raw.brand_name === "string" && raw.brand_name.trim()
        ? raw.brand_name.trim()
        : DEFAULT_BRAND.brandName;

  const brandNameZh =
    typeof raw.brandNameZh === "string" && raw.brandNameZh.trim()
      ? raw.brandNameZh.trim()
      : typeof raw.brand_name_zh === "string" && raw.brand_name_zh.trim()
        ? raw.brand_name_zh.trim()
        : DEFAULT_BRAND.brandNameZh;

  const tagline =
    typeof raw.tagline === "string" && raw.tagline.trim()
      ? raw.tagline.trim()
      : DEFAULT_BRAND.tagline;

  const defaultLocale =
    normalizeAppLocale(
      typeof raw.defaultLocale === "string"
        ? raw.defaultLocale
        : typeof raw.default_locale === "string"
          ? raw.default_locale
          : undefined,
    ) ?? DEFAULT_BRAND.defaultLocale;

  const rawLocales =
    raw.locales && typeof raw.locales === "object"
      ? (raw.locales as Record<string, Partial<BrandLocaleCopy> | undefined>)
      : undefined;

  const enCopy: BrandLocaleCopy = {
    brandName: rawLocales?.en?.brandName?.trim() || brandName,
    tagline: rawLocales?.en?.tagline?.trim() || tagline,
  };

  const zhCopy: BrandLocaleCopy = {
    brandName:
      rawLocales?.["zh-CN"]?.brandName?.trim() ||
      (brandNameZh && brandName !== brandNameZh ? `${brandName}｜${brandNameZh}` : brandName),
    tagline: rawLocales?.["zh-CN"]?.tagline?.trim() || DEFAULT_BRAND.locales["zh-CN"].tagline,
  };

  return {
    schemaVersion:
      typeof raw.schemaVersion === "string" ? raw.schemaVersion : DEFAULT_BRAND.schemaVersion,
    brandName,
    brandNameZh,
    defaultLocale,
    tagline,
    ecosystem:
      typeof raw.ecosystem === "string" && raw.ecosystem.trim()
        ? raw.ecosystem.trim()
        : DEFAULT_BRAND.ecosystem,
    locales: {
      en: enCopy,
      "zh-CN": zhCopy,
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
