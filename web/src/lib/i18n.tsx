import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import {
  type AppLocale,
  type BrandConfig,
  getInitialBrand,
  mergeBrandConfig,
  normalizeAppLocale,
  resolveBrandCopy,
  syncDocumentBrand,
} from "./brand";
import type { TranslationDict, TranslationKey } from "./locales/zh-CN";

const LOCALE_STORAGE_KEY = "fdbase-locale";

const BOOT_FALLBACK: Record<AppLocale, Partial<Record<TranslationKey, string>>> = {
  "zh-CN": {
    "common.loading": "正在加载…",
    "common.cancel": "取消",
    "nav.connecting": "正在连接服务…",
    "nav.hub": "AI 指挥中心",
    "errorBoundary.title": "当前视图渲染遇到异常",
    "errorBoundary.retry": "重新加载",
    "errorBoundary.goHome": "返回 AI 指挥中心",
  },
  en: {
    "common.loading": "Loading…",
    "common.cancel": "Cancel",
    "nav.connecting": "Connecting…",
    "nav.hub": "AI Hub",
    "errorBoundary.title": "This view ran into an unexpected error",
    "errorBoundary.retry": "Reload view",
    "errorBoundary.goHome": "Back to AI Hub",
  },
};

const dictCache: Partial<Record<AppLocale, TranslationDict>> = {};
const inflightLoads: Partial<Record<AppLocale, Promise<TranslationDict>>> = {};

async function loadLocaleDict(target: AppLocale): Promise<TranslationDict> {
  const cached = dictCache[target];
  if (cached) return cached;

  let promise = inflightLoads[target];
  if (!promise) {
    promise =
      target === "en"
        ? import("./locales/en").then((m) => {
            dictCache.en = m.en;
            return m.en;
          })
        : import("./locales/zh-CN").then((m) => {
            dictCache["zh-CN"] = m.zhCN;
            return m.zhCN;
          });
    inflightLoads[target] = promise;
  }
  return promise;
}

function readStoredLocale(): AppLocale | null {
  if (typeof window === "undefined") return null;
  try {
    return normalizeAppLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function detectInitialLocale(brand: BrandConfig): AppLocale {
  const stored = readStoredLocale();
  if (stored) return stored;
  if (typeof navigator !== "undefined" && navigator.language) {
    const navLocale = normalizeAppLocale(navigator.language);
    if (navLocale) return navLocale;
  }
  return brand.defaultLocale;
}

// Kick off initial locale chunk fetch as early as possible on browser boot.
const INITIAL_BRAND = getInitialBrand();
const INITIAL_LOCALE = detectInitialLocale(INITIAL_BRAND);
if (typeof window !== "undefined") {
  void loadLocaleDict(INITIAL_LOCALE);
}

export interface I18nContextValue {
  locale: AppLocale;
  toneLocale: "zh" | "en";
  localeReady: boolean;
  setLocale: (next: AppLocale, persist?: boolean) => void;
  toggleLocale: () => void;
  hasExplicitLocale: boolean;
  brand: BrandConfig;
  brandName: string;
  brandTagline: string;
  updateBrand: (raw: (Partial<BrandConfig> & Record<string, unknown>) | null | undefined) => void;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [brand, setBrand] = useState<BrandConfig>(() => INITIAL_BRAND);
  const [hasExplicitLocale, setHasExplicitLocale] = useState<boolean>(
    () => readStoredLocale() !== null,
  );
  const [locale, setLocaleState] = useState<AppLocale>(() => INITIAL_LOCALE);
  const [loadedDicts, setLoadedDicts] = useState<Partial<Record<AppLocale, TranslationDict>>>(() =>
    dictCache[INITIAL_LOCALE] ? { [INITIAL_LOCALE]: dictCache[INITIAL_LOCALE] } : {},
  );

  const activeDict = loadedDicts[locale] ?? dictCache[locale] ?? null;

  useEffect(() => {
    if (dictCache[locale]) return;
    let active = true;
    void loadLocaleDict(locale).then((loaded) => {
      if (active) {
        setLoadedDicts((prev) => ({ ...prev, [locale]: loaded }));
      }
    });
    return () => {
      active = false;
    };
  }, [locale]);

  const setLocale = useCallback((next: AppLocale, persist = true) => {
    setLocaleState(next);
    if (persist) {
      setHasExplicitLocale(true);
      try {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
      } catch {
        // Ignore storage errors in restricted environments.
      }
    }
  }, []);

  const toggleLocale = useCallback(() => {
    setLocale(locale === "zh-CN" ? "en" : "zh-CN", true);
  }, [locale, setLocale]);

  const updateBrand = useCallback(
    (raw: (Partial<BrandConfig> & Record<string, unknown>) | null | undefined) => {
      if (!raw) return;
      setBrand((prev) => mergeBrandConfig({ ...prev, ...raw }));
    },
    [],
  );

  useEffect(() => {
    syncDocumentBrand(brand, locale);
  }, [brand, locale]);

  const t = useCallback(
    (key: TranslationKey, vars?: Record<string, string | number>): string => {
      const template =
        activeDict?.[key] ??
        dictCache[locale]?.[key] ??
        BOOT_FALLBACK[locale][key] ??
        BOOT_FALLBACK["zh-CN"][key] ??
        key;
      if (!vars) return template;
      return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
        const val = vars[name];
        return val === undefined ? "" : String(val);
      });
    },
    [activeDict, locale],
  );

  const brandCopy = useMemo(() => resolveBrandCopy(brand, locale), [brand, locale]);
  const toneLocale: "zh" | "en" = locale === "zh-CN" ? "zh" : "en";
  const localeReady = activeDict !== null;

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      toneLocale,
      localeReady,
      setLocale,
      toggleLocale,
      hasExplicitLocale,
      brand,
      brandName: brandCopy.brandName,
      brandTagline: brandCopy.tagline,
      updateBrand,
      t,
    }),
    [
      locale,
      toneLocale,
      localeReady,
      setLocale,
      toggleLocale,
      hasExplicitLocale,
      brand,
      brandCopy.brandName,
      brandCopy.tagline,
      updateBrand,
      t,
    ],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used within I18nProvider");
  }
  return ctx;
}
