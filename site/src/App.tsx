import { ArrowRight, ArrowUpRight, Moon, Sun } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { lazy, type MouseEvent, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { FdbaseMark } from "./components/FdbaseMark";
import { HeroStage } from "./components/HeroStage";
import { COPY, LINKS, type Locale } from "./content";
import { getExtensionTitle } from "./data/extensionCopy";
import {
  fetchLiveRegistry,
  REGISTRY_SNAPSHOT,
  type RegistryEntry,
  type RegistryPreset,
} from "./data/registry";
import { normalizePathname, shouldInterceptLinkClick, useSiteRouter } from "./lib/router";
import {
  resolveToneTransition,
  TONE_EXIT_TRANSITION,
  TONE_SPRING_SNAPPY,
  ToneButton,
  ToneCollapse,
  ToneIconMenu,
  ToneLocaleContext,
  ToneMotionRoot,
  useToneMotionMode,
} from "./tone";

const FeaturedExtensions = lazy(() =>
  import("./components/FeaturedExtensions").then((m) => ({ default: m.FeaturedExtensions })),
);
const PresetMorphShowcase = lazy(() =>
  import("./components/PresetMorphShowcase").then((m) => ({ default: m.PresetMorphShowcase })),
);
const DataUnifyVisual = lazy(() =>
  import("./components/FeatureVisuals").then((m) => ({ default: m.DataUnifyVisual })),
);
const ApprovalGuardVisual = lazy(() =>
  import("./components/FeatureVisuals").then((m) => ({ default: m.ApprovalGuardVisual })),
);
const BrandOwnVisual = lazy(() =>
  import("./components/FeatureVisuals").then((m) => ({ default: m.BrandOwnVisual })),
);
const ExtensionsPage = lazy(() =>
  import("./pages/ExtensionsPage").then((m) => ({ default: m.ExtensionsPage })),
);
const ExtensionDetailPage = lazy(() =>
  import("./pages/ExtensionDetailPage").then((m) => ({ default: m.ExtensionDetailPage })),
);
const SolutionsPage = lazy(() =>
  import("./pages/SolutionsPage").then((m) => ({ default: m.SolutionsPage })),
);
const PlaygroundPage = lazy(() =>
  import("./pages/PlaygroundPage").then((m) => ({ default: m.PlaygroundPage })),
);
const ComparePage = lazy(() =>
  import("./pages/ComparePage").then((m) => ({ default: m.ComparePage })),
);
const DownloadPage = lazy(() =>
  import("./pages/DownloadPage").then((m) => ({ default: m.DownloadPage })),
);
const ArchitecturePage = lazy(() =>
  import("./pages/ArchitecturePage").then((m) => ({ default: m.ArchitecturePage })),
);
const SecurityPage = lazy(() =>
  import("./pages/SecurityPage").then((m) => ({ default: m.SecurityPage })),
);
const ChangelogPage = lazy(() =>
  import("./pages/ChangelogPage").then((m) => ({ default: m.ChangelogPage })),
);
const FdePage = lazy(() =>
  import("./pages/FdePage").then((m) => ({ default: m.FdePage })),
);
const DocsPage = lazy(() =>
  import("./pages/DocsPage").then((m) => ({ default: m.DocsPage })),
);

function getInitialLocale(): Locale {
  try {
    const saved = localStorage.getItem("fdbase-site-locale");
    if (saved === "zh" || saved === "en") return saved;
  } catch {
    // ignore storage access issues
  }
  return typeof navigator !== "undefined" && navigator.language.toLowerCase().startsWith("en")
    ? "en"
    : "zh";
}

function getInitialDark(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.classList.contains("dark");
}

function GithubMark({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
      <path d="M9 18c-4.51 2-5-2-7-2" />
    </svg>
  );
}

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";

function ThemeIcon({ dark }: { dark: boolean }) {
  const mode = useToneMotionMode();
  const reduced = mode !== "normal";
  const enterTx = resolveToneTransition(TONE_SPRING_SNAPPY, mode);
  const exitTx = resolveToneTransition(TONE_EXIT_TRANSITION, mode);

  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.span
        key={dark ? "sun" : "moon"}
        initial={
          mode === "instant" ? false : reduced ? { opacity: 0 } : { opacity: 0, rotate: -35, scale: 0.8 }
        }
        animate={{ opacity: 1, rotate: 0, scale: 1 }}
        exit={
          mode === "instant"
            ? undefined
            : reduced
              ? { opacity: 0, transition: exitTx }
              : { opacity: 0, rotate: 35, scale: 0.8, transition: exitTx }
        }
        transition={enterTx}
        className="inline-flex items-center justify-center"
      >
        {dark ? (
          <Sun className="h-4 w-4" strokeWidth={1.5} />
        ) : (
          <Moon className="h-4 w-4" strokeWidth={1.5} />
        )}
      </motion.span>
    </AnimatePresence>
  );
}

interface InternalNavItem {
  kind: "internal";
  href: string;
  label: string;
  active: boolean;
  badge?: number;
}

interface ExternalNavItem {
  kind: "external";
  href: string;
  label: string;
}

type DrawerNavItem = InternalNavItem | ExternalNavItem;

export function App() {
  const { route, navigate } = useSiteRouter();
  const [locale, setLocale] = useState<Locale>(getInitialLocale);
  const [dark, setDark] = useState<boolean>(getInitialDark);
  const [scrolled, setScrolled] = useState<boolean>(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState<boolean>(false);
  const [registryEntries, setRegistryEntries] = useState<RegistryEntry[]>(
    () => REGISTRY_SNAPSHOT.entries,
  );
  const [registryPresets, setRegistryPresets] = useState<RegistryPreset[]>(
    () => REGISTRY_SNAPSHOT.presets,
  );
  const t = COPY[locale];
  const entryCount = registryEntries.length;

  useEffect(() => {
    const controller = new AbortController();
    fetchLiveRegistry(controller.signal)
      .then((snapshot) => {
        if (snapshot && snapshot.entries.length > 0) {
          setRegistryEntries(snapshot.entries);
          if (snapshot.presets.length > 0) {
            setRegistryPresets(snapshot.presets);
          }
        }
      })
      .catch(() => {
        // Silently keep synchronous snapshot
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileMenuOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileMenuOpen]);

  useEffect(() => {
    let nextTitle = t.routeTitles.home;
    if (route.name === "extensions") {
      nextTitle = t.routeTitles.extensions;
    } else if (route.name === "extension-detail") {
      const entry = registryEntries.find((item) => item.slug === route.slug);
      nextTitle = entry ? `${getExtensionTitle(entry, locale)} — FDBase` : t.routeTitles.extensions;
    } else if (route.name === "solutions") {
      if (
        route.slug === "trade" ||
        route.slug === "law-firm" ||
        route.slug === "interior-renovation" ||
        route.slug === "oem-manufacturing" ||
        route.slug === "sales-crm" ||
        route.slug === "enterprise-kb"
      ) {
        nextTitle = t.routeTitles.solutionSlugs[route.slug];
      } else {
        nextTitle = t.routeTitles.solutions;
      }
    } else if (route.name === "playground") {
      nextTitle = t.routeTitles.playground;
    } else if (route.name === "compare") {
      if (
        route.slug === "foundry" ||
        route.slug === "workflow" ||
        route.slug === "im"
      ) {
        nextTitle = t.routeTitles.compareSlugs[route.slug];
      } else {
        nextTitle = t.routeTitles.compare;
      }
    } else if (route.name === "download") {
      nextTitle = t.routeTitles.download;
    } else if (route.name === "architecture") {
      nextTitle = t.routeTitles.architecture;
    } else if (route.name === "security") {
      nextTitle = t.routeTitles.security;
    } else if (route.name === "changelog") {
      nextTitle = t.routeTitles.changelog;
    } else if (route.name === "fde") {
      nextTitle = t.routeTitles.fde;
    } else if (route.name === "docs") {
      nextTitle = t.routeTitles.docs;
    } else if (route.name === "not-found") {
      nextTitle = locale === "zh" ? "页面未找到 — FDBase" : "Page Not Found — FDBase";
    }

    document.title = nextTitle;
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
    try {
      localStorage.setItem("fdbase-site-locale", locale);
    } catch {
      // ignore storage errors
    }
  }, [locale, registryEntries, route, t.routeTitles]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (route.name === "solutions" && route.slug) {
      const canonicalPath = `/solutions/${route.slug}`;
      if (normalizePathname(window.location.pathname) !== canonicalPath) {
        window.history.replaceState(
          null,
          "",
          `${canonicalPath}${window.location.search}${window.location.hash}`,
        );
      }
    }
  }, [route]);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.add("tone-theme-switching");
    if (dark) {
      root.classList.add("dark");
      root.setAttribute("data-theme", "dark");
      root.style.colorScheme = "dark";
    } else {
      root.classList.remove("dark");
      root.setAttribute("data-theme", "light");
      root.style.colorScheme = "light";
    }
    const themeColor = dark ? "#0a0a0b" : "#ffffff";
    let metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!metaTheme) {
      metaTheme = document.createElement("meta");
      metaTheme.name = "theme-color";
      document.head.appendChild(metaTheme);
    }
    metaTheme.content = themeColor;
    try {
      localStorage.setItem("fdbase-site-theme", dark ? "dark" : "light");
    } catch {
      // ignore storage errors
    }
    const raf = window.requestAnimationFrame(() => {
      root.classList.remove("tone-theme-switching");
    });
    return () => window.cancelAnimationFrame(raf);
  }, [dark]);

  const handleInternalLink = useCallback(
    (to: string) => (event: MouseEvent<HTMLAnchorElement>) => {
      if (!shouldInterceptLinkClick(event)) return;
      event.preventDefault();
      setMobileMenuOpen(false);
      navigate(to);
    },
    [navigate],
  );


  const primaryNavItems: InternalNavItem[] = useMemo(
    () => [
      {
        kind: "internal",
        href: "/extensions",
        label: t.nav.extensions,
        active: route.name === "extensions" || route.name === "extension-detail",
        badge: entryCount,
      },
      {
        kind: "internal",
        href: "/solutions",
        label: t.nav.solutions,
        active: route.name === "solutions",
      },
      {
        kind: "internal",
        href: "/playground",
        label: t.nav.playground,
        active: route.name === "playground",
      },
      {
        kind: "internal",
        href: "/compare",
        label: t.nav.compare,
        active: route.name === "compare",
      },
      {
        kind: "internal",
        href: "/download",
        label: t.nav.download,
        active: route.name === "download",
      },
      {
        kind: "internal",
        href: "/docs",
        label: t.nav.docs,
        active: route.name === "docs",
      },
    ],
    [entryCount, route.name, t.nav],
  );

  const mobileDeepDiveItems: DrawerNavItem[] = useMemo(
    () => [
      {
        kind: "internal",
        href: "/architecture",
        label: t.nav.architecture,
        active: route.name === "architecture",
      },
      {
        kind: "internal",
        href: "/security",
        label: t.nav.security,
        active: route.name === "security",
      },
      {
        kind: "internal",
        href: "/changelog",
        label: t.nav.changelog,
        active: route.name === "changelog",
      },
      {
        kind: "internal",
        href: "/fde",
        label: t.nav.fde,
        active: route.name === "fde",
      },
      {
        kind: "external",
        href: LINKS.courses,
        label: t.nav.courses,
      },
      {
        kind: "external",
        href: LINKS.github,
        label: "GitHub",
      },
    ],
    [route.name, t.nav],
  );

  const execShot = t.screenshots["dashboard-exec"];
  const mobileShot = t.screenshots["mobile-showcase"];

  return (
    <ToneMotionRoot>
      <ToneLocaleContext.Provider value={locale}>
        <div className="flex min-h-dvh flex-col bg-[var(--tone-bg)] text-[var(--tone-ink)]">
          <a
            href="#main-content"
            className="tone-focus sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-[var(--tone-radius-md)] focus:border focus:border-[var(--tone-border)] focus:bg-[var(--tone-bg-surface)] focus:px-4 focus:py-2 focus:text-[14px] focus:font-medium focus:text-[var(--tone-ink)] focus:shadow-[var(--tone-shadow-popover)]"
          >
            {locale === "zh" ? "跳至正文内容" : "Skip to main content"}
          </a>
          <header
            className={`tone-header-transition sticky top-0 z-40 w-full bg-[var(--tone-bg)] ${
              scrolled || mobileMenuOpen
                ? "border-b border-[var(--tone-border-subtle)]"
                : "border-b border-transparent"
            }`}
          >
            <div className={`${CONTAINER} flex h-16 items-center justify-between gap-4`}>
              <a
                href="/"
                onClick={handleInternalLink("/")}
                className="tone-focus tone-touch-target inline-flex shrink-0 items-center gap-2.5 rounded-[var(--tone-radius-sm)] text-[16px] font-semibold tracking-tight text-[var(--tone-ink)]"
              >
                <FdbaseMark size={24} />
                <span>FDBase</span>
              </a>

              <nav
                aria-label={locale === "zh" ? "主导航" : "Primary"}
                className="hidden items-center gap-4 text-[14px] font-medium md:flex lg:gap-6"
              >
                {primaryNavItems.map((item) => (
                  <a
                    key={item.href}
                    href={item.href}
                    onClick={handleInternalLink(item.href)}
                    aria-current={item.active ? "page" : undefined}
                    className={`tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1.5 whitespace-nowrap rounded-[var(--tone-radius-sm)] py-1 ${
                      item.active
                        ? "font-semibold text-[var(--tone-ink)]"
                        : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                    }`}
                  >
                    <span>{item.label}</span>
                    {typeof item.badge === "number" && (
                      <span className="tone-tabular inline-flex h-[18px] min-w-[22px] items-center justify-center rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-1.5 text-[12px] leading-none font-medium text-[var(--tone-ink-muted)]">
                        {item.badge}
                      </span>
                    )}
                  </a>
                ))}
              </nav>

              <div className="flex shrink-0 items-center gap-1">
                <ToneButton
                  variant="ghost"
                  size="icon"
                  onClick={() => setDark((prev) => !prev)}
                  aria-label={
                    locale === "zh"
                      ? dark
                        ? "切换为浅色模式"
                        : "切换为深色模式"
                      : dark
                        ? "Switch to light mode"
                        : "Switch to dark mode"
                  }
                >
                  <ThemeIcon dark={dark} />
                </ToneButton>

                <ToneButton
                  variant="ghost"
                  size="sm"
                  onClick={() => setLocale((prev) => (prev === "zh" ? "en" : "zh"))}
                  aria-label={locale === "zh" ? "Switch to English" : "切换为中文"}
                  className="px-2.5"
                >
                  {locale === "zh" ? "EN" : "中文"}
                </ToneButton>

                <span
                  aria-hidden="true"
                  className="mx-1 hidden h-4 w-px bg-[var(--tone-border)] sm:block"
                />

                <ToneButton
                  variant="ghost"
                  size="icon"
                  aria-label={locale === "zh" ? "访问 GitHub 仓库" : "GitHub"}
                  className="hidden sm:inline-flex"
                  render={<a href={LINKS.github} target="_blank" rel="noopener noreferrer" />}
                >
                  <GithubMark className="h-4 w-4" />
                </ToneButton>

                <ToneButton
                  variant="ghost"
                  size="icon"
                  onClick={() => setMobileMenuOpen((prev) => !prev)}
                  aria-expanded={mobileMenuOpen}
                  aria-label={mobileMenuOpen ? t.nav.menuClose : t.nav.menuOpen}
                  className="md:hidden"
                >
                  <ToneIconMenu active={mobileMenuOpen} size={16} />
                </ToneButton>
              </div>
            </div>

            <ToneCollapse
              open={mobileMenuOpen}
              unmountOnExit
              className="md:hidden"
              innerClassName="border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg)] px-5 py-4"
            >
              <nav aria-label={locale === "zh" ? "移动端导航" : "Mobile"} className="flex flex-col gap-4">
                <div className="flex flex-col gap-1">
                  <p className="px-3 pb-1 text-[12px] font-medium text-[var(--tone-ink-faint)]">
                    {t.nav.mobileCoreGroup}
                  </p>
                  {primaryNavItems.map((item) => (
                    <a
                      key={item.href}
                      href={item.href}
                      onClick={handleInternalLink(item.href)}
                      aria-current={item.active ? "page" : undefined}
                      className={`tone-focus tone-pressable tone-touch-target flex min-h-11 items-center justify-between rounded-[var(--tone-radius-md)] px-3 py-2 text-[15px] font-medium ${
                        item.active
                          ? "bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]"
                          : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                      }`}
                    >
                      <span>{item.label}</span>
                      {typeof item.badge === "number" && (
                        <span className="tone-tabular inline-flex h-5 min-w-6 items-center justify-center rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-1.5 text-[12px] leading-none font-medium text-[var(--tone-ink-muted)]">
                          {item.badge}
                        </span>
                      )}
                    </a>
                  ))}
                </div>

                <div className="flex flex-col gap-1 border-t border-[var(--tone-border-subtle)] pt-3">
                  <p className="px-3 pb-1 text-[12px] font-medium text-[var(--tone-ink-faint)]">
                    {t.nav.mobileDeepDiveGroup}
                  </p>
                  {mobileDeepDiveItems.map((item) =>
                    item.kind === "internal" ? (
                      <a
                        key={item.href}
                        href={item.href}
                        onClick={handleInternalLink(item.href)}
                        aria-current={item.active ? "page" : undefined}
                        className={`tone-focus tone-pressable tone-touch-target flex min-h-11 items-center rounded-[var(--tone-radius-md)] px-3 py-2 text-[15px] font-medium ${
                          item.active
                            ? "bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]"
                            : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                        }`}
                      >
                        {item.label}
                      </a>
                    ) : (
                      <a
                        key={item.href}
                        href={item.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => setMobileMenuOpen(false)}
                        className="tone-focus tone-pressable tone-touch-target flex min-h-11 items-center justify-between rounded-[var(--tone-radius-md)] px-3 py-2 text-[15px] font-medium text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                      >
                        <span>{item.label}</span>
                        <ArrowUpRight className="h-4 w-4 text-[var(--tone-ink-faint)]" strokeWidth={1.6} />
                      </a>
                    ),
                  )}
                </div>
              </nav>
            </ToneCollapse>
          </header>

          <main id="main-content" className="flex-1">
            {route.name === "home" ? (
              <>
                {/* 1. Hero + Live Product Stage */}
                <section className={`${CONTAINER} pt-10 pb-16 sm:pt-16 sm:pb-24`}>
                  <div className="max-w-[780px]">
                    <h1
                      className={
                        locale === "zh"
                          ? "text-[clamp(2.1rem,4.6vw,3.35rem)] leading-[1.14] font-semibold tracking-tight text-[var(--tone-ink)]"
                          : "text-[clamp(2.25rem,4.8vw,3.6rem)] leading-[1.06] font-semibold tracking-tight text-[var(--tone-ink)]"
                      }
                    >
                      {t.hero.title}
                    </h1>

                    <p className="mt-4 max-w-[680px] text-[15.5px] leading-[1.68] text-[var(--tone-ink-secondary)] sm:text-[16.5px]">
                      {t.hero.subtitle}
                    </p>

                    <div className="mt-7 flex flex-wrap items-center gap-x-5 gap-y-3">
                      <ToneButton
                        variant="primary"
                        size="md"
                        className="h-10"
                        render={<a href="/download" onClick={handleInternalLink("/download")} />}
                      >
                        <span>{t.hero.primaryCta}</span>
                        <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
                      </ToneButton>

                      <a
                        href="/playground"
                        onClick={handleInternalLink("/playground")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex min-h-10 items-center gap-1 rounded-[var(--tone-radius-sm)] px-1 text-[14.5px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-ink-secondary)]"
                      >
                        <span>{t.hero.downloadCta}</span>
                        <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                      </a>

                      <a
                        href="/extensions"
                        onClick={handleInternalLink("/extensions")}
                        className="tone-focus tone-link-transition tone-touch-target tone-tabular inline-flex min-h-10 items-center gap-1 rounded-[var(--tone-radius-sm)] px-1 text-[14.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                      >
                        <span>
                          {t.hero.secondaryCtaPrefix}
                          {entryCount}
                          {t.hero.secondaryCtaSuffix}
                        </span>
                        <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                      </a>
                    </div>
                  </div>

                  <HeroStage
                    tabs={t.hero.stageTabs}
                    screenshots={t.screenshots}
                  />
                </section>

                {/* 2. Three Visual Value Cards (Custom SVG Diagrams) */}
                <section className={`${CONTAINER} pb-16 sm:pb-24`}>
                  <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
                    {t.valueCards.map((card) => (
                      <article key={card.id} className="tone-card flex flex-col overflow-hidden">
                        <Suspense
                          fallback={
                            <div
                              className="h-[140px] w-full border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]"
                              aria-hidden="true"
                            />
                          }
                        >
                          {card.id === "unify" ? (
                            <DataUnifyVisual />
                          ) : card.id === "guard" ? (
                            <ApprovalGuardVisual locale={locale} />
                          ) : (
                            <BrandOwnVisual locale={locale} />
                          )}
                        </Suspense>

                        <div className="p-5">
                          <h2 className="text-[16.5px] leading-[1.35] font-semibold text-[var(--tone-ink)]">
                            {card.title}
                          </h2>
                          <p className="mt-2 text-[14px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                            {card.detail}
                          </p>
                        </div>
                      </article>
                    ))}
                  </div>
                </section>

                {/* 2.5 Interactive 4-Mode Preset Morph Showcase (ADR-0014) */}
                <Suspense fallback={<div className="min-h-[380px]" aria-hidden="true" />}>
                  <PresetMorphShowcase
                    locale={locale}
                    presets={registryPresets}
                    entries={registryEntries}
                    onNavigate={navigate}
                  />
                </Suspense>

                {/* 3. Industry Solutions & 30s Playground / FDE Bridge Strip */}
                <section
                  aria-labelledby="home-solutions-heading"
                  className={`${CONTAINER} pb-16 sm:pb-24`}
                >
                  <div className="border-t border-[var(--tone-border-subtle)] pt-14 sm:pt-20">
                    <div className="flex items-baseline justify-between gap-4">
                      <h2
                        id="home-solutions-heading"
                        className="text-[24px] leading-[1.24] font-semibold text-[var(--tone-ink)] sm:text-[28px]"
                      >
                        {t.solutionsStrip.heading}
                      </h2>

                      <a
                        href="/solutions"
                        onClick={handleInternalLink("/solutions")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex shrink-0 items-center gap-1.5 rounded-[var(--tone-radius-sm)] py-1 text-[14px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-ink-secondary)]"
                      >
                        <span>{t.solutionsStrip.viewAll}</span>
                        <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
                      </a>
                    </div>

                    <div className="mt-8 grid grid-cols-1 gap-4 md:grid-cols-2">
                      {t.solutionsStrip.cards.map((item) => (
                        <a
                          key={item.slug}
                          href={item.href}
                          onClick={handleInternalLink(item.href)}
                          className="tone-card tone-pressable tone-press-card tone-focus group flex flex-col justify-between gap-4 p-5 hover:border-[var(--tone-border-strong)]"
                        >
                          <div>
                            <span className="inline-block font-mono text-[12px] font-medium text-[var(--tone-ink-muted)]">
                              {item.tag}
                            </span>
                            <h3 className="mt-2 text-[16.5px] leading-[1.35] font-semibold text-[var(--tone-ink)]">
                              {item.title}
                            </h3>
                            <p className="mt-2 text-[14px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                              {item.detail}
                            </p>
                          </div>

                          <span className="inline-flex items-center gap-1.5 text-[13.5px] font-medium text-[var(--tone-ink)]">
                            <span>{item.cta}</span>
                            <ArrowRight
                              className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                              strokeWidth={1.7}
                            />
                          </span>
                        </a>
                      ))}
                    </div>

                    <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-[1.45fr_1fr]">
                      <div className="flex flex-col justify-between gap-5 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-5 sm:p-6">
                        <div>
                          <span className="tone-tabular inline-block font-mono text-[12px] font-medium text-[var(--tone-ink-muted)]">
                            {t.solutionsStrip.playgroundBadge}
                          </span>
                          <h3 className="mt-2 text-[17px] leading-[1.35] font-semibold text-[var(--tone-ink)]">
                            {t.solutionsStrip.playgroundTitle}
                          </h3>
                          <p className="mt-1.5 text-[14px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                            {t.solutionsStrip.playgroundDetail}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-3">
                          <ToneButton
                            variant="primary"
                            size="sm"
                            render={
                              <a
                                href="/playground"
                                onClick={handleInternalLink("/playground")}
                              />
                            }
                          >
                            <span>{t.solutionsStrip.playgroundCta}</span>
                            <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                          </ToneButton>
                        </div>
                      </div>

                      <div className="flex flex-col justify-between gap-5 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-5 sm:p-6">
                        <div>
                          <span className="inline-block font-mono text-[12px] font-medium text-[var(--tone-ink-muted)]">
                            {t.solutionsStrip.fdeBadge}
                          </span>
                          <h3 className="mt-2 text-[17px] leading-[1.35] font-semibold text-[var(--tone-ink)]">
                            {t.solutionsStrip.fdeTitle}
                          </h3>
                          <p className="mt-1.5 text-[14px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                            {t.solutionsStrip.fdeDetail}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                          <ToneButton
                            variant="secondary"
                            size="sm"
                            render={<a href="/fde" onClick={handleInternalLink("/fde")} />}
                          >
                            <span>{t.solutionsStrip.fdeCta}</span>
                            <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                          </ToneButton>

                          <a
                            href={LINKS.courses}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] py-1 text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                          >
                            <span>{t.solutionsStrip.academyCta}</span>
                            <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                          </a>
                        </div>
                      </div>
                    </div>
                  </div>
                </section>

                {/* 4. Structured Surfaces Bento: Executive Overview + Mobile Approvals */}
                <section className={`${CONTAINER} pb-16 sm:pb-24`}>
                  <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.45fr_1fr]">
                    <article className="tone-card flex flex-col justify-between overflow-hidden">
                      <div className="border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-5 py-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-0.5 font-mono text-[11.5px] font-medium text-[var(--tone-ink)]">
                            {execShot.badge}
                          </span>
                          <span className="font-mono text-[11.5px] text-[var(--tone-ink-muted)]">
                            {execShot.surfaceTag}
                          </span>
                        </div>
                        <h2 className="mt-3 text-[17px] font-semibold text-[var(--tone-ink)]">
                          {t.surfacesSection.execTitle}
                        </h2>
                        <p className="mt-1.5 text-[13.5px] leading-[1.64] text-[var(--tone-ink-secondary)]">
                          {execShot.caption}
                        </p>
                      </div>

                      <div className="flex flex-1 flex-col justify-between gap-4 p-5">
                        <ul className="space-y-2 text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                          {execShot.highlights.map((item) => (
                            <li key={item} className="flex items-start gap-2">
                              <span
                                aria-hidden="true"
                                className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tone-ink)]"
                              />
                              <span>{item}</span>
                            </li>
                          ))}
                        </ul>

                        <dl className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                          {execShot.metrics.map((metric) => (
                            <div
                              key={metric.label}
                              className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2.5"
                            >
                              <dt className="text-[11.5px] text-[var(--tone-ink-muted)]">
                                {metric.label}
                              </dt>
                              <dd className="tone-tabular mt-0.5 font-mono text-[13px] font-semibold text-[var(--tone-ink)]">
                                {metric.value}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      </div>
                    </article>

                    <article className="tone-card flex flex-col justify-between overflow-hidden">
                      <div className="border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-5 py-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-0.5 font-mono text-[11.5px] font-medium text-[var(--tone-ink)]">
                            {mobileShot.badge}
                          </span>
                          <span className="font-mono text-[11.5px] text-[var(--tone-ink-muted)]">
                            {mobileShot.surfaceTag}
                          </span>
                        </div>
                        <h2 className="mt-3 text-[17px] font-semibold text-[var(--tone-ink)]">
                          {t.surfacesSection.mobileTitle}
                        </h2>
                        <p className="mt-1.5 text-[13.5px] leading-[1.64] text-[var(--tone-ink-secondary)]">
                          {mobileShot.caption}
                        </p>
                      </div>

                      <div className="flex flex-1 flex-col justify-between gap-4 p-5">
                        <ul className="space-y-2 text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                          {mobileShot.highlights.map((item) => (
                            <li key={item} className="flex items-start gap-2">
                              <span
                                aria-hidden="true"
                                className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tone-ink)]"
                              />
                              <span>{item}</span>
                            </li>
                          ))}
                        </ul>

                        <dl className="grid grid-cols-1 gap-2.5 sm:grid-cols-3 lg:grid-cols-1">
                          {mobileShot.metrics.map((metric) => (
                            <div
                              key={metric.label}
                              className="flex items-center justify-between rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2"
                            >
                              <dt className="text-[11.5px] text-[var(--tone-ink-muted)]">
                                {metric.label}
                              </dt>
                              <dd className="tone-tabular font-mono text-[12.5px] font-semibold text-[var(--tone-ink)]">
                                {metric.value}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      </div>
                    </article>
                  </div>
                </section>

                {/* 5. App Store Grid (8 Curated Branded Apps) */}
                <Suspense fallback={<div className="min-h-[320px]" aria-hidden="true" />}>
                  <FeaturedExtensions
                    locale={locale}
                    entries={registryEntries}
                    onNavigate={navigate}
                  />
                </Suspense>

                {/* 6. Clean Closing CTA */}
                <section className={`${CONTAINER} pb-20 sm:pb-28`}>
                  <div className="rounded-[var(--tone-radius-xl)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-6 py-12 text-center sm:px-12 sm:py-16">
                    <div className="flex justify-center">
                      <FdbaseMark size={34} />
                    </div>

                    <h2 className="mx-auto mt-5 max-w-[540px] text-[24px] leading-[1.24] font-semibold text-[var(--tone-ink)] sm:text-[30px]">
                      {t.closingSection.title}
                    </h2>

                    <div className="mt-7 flex flex-wrap items-center justify-center gap-x-5 gap-y-3">
                      <ToneButton
                        variant="primary"
                        size="md"
                        className="h-10"
                        render={<a href="/download" onClick={handleInternalLink("/download")} />}
                      >
                        <span>{t.closingSection.primaryCta}</span>
                        <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
                      </ToneButton>

                      <a
                        href="/playground"
                        onClick={handleInternalLink("/playground")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex min-h-10 items-center gap-1 rounded-[var(--tone-radius-sm)] px-1 text-[14.5px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-ink-secondary)]"
                      >
                        <span>{t.closingSection.secondaryCta}</span>
                        <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                      </a>

                      <a
                        href="/security"
                        onClick={handleInternalLink("/security")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex min-h-10 items-center gap-1 rounded-[var(--tone-radius-sm)] px-1 text-[14.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                      >
                        <span>{t.closingSection.securityCta}</span>
                        <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                      </a>
                    </div>
                  </div>
                </section>
              </>
            ) : (
              <Suspense fallback={<div className="min-h-[60vh]" aria-hidden="true" />}>
                {route.name === "extensions" ? (
                  <ExtensionsPage
                    locale={locale}
                    entries={registryEntries}
                    presets={registryPresets}
                    onNavigate={navigate}
                  />
                ) : route.name === "extension-detail" ? (
                  <ExtensionDetailPage
                    locale={locale}
                    slug={route.slug}
                    entries={registryEntries}
                    onNavigate={navigate}
                  />
                ) : route.name === "solutions" ? (
                  <SolutionsPage
                    locale={locale}
                    slug={route.slug}
                    entries={registryEntries}
                    onNavigate={navigate}
                  />
                ) : route.name === "playground" ? (
                  <PlaygroundPage locale={locale} onNavigate={navigate} />
                ) : route.name === "compare" ? (
                  <ComparePage locale={locale} slug={route.slug} onNavigate={navigate} />
                ) : route.name === "download" ? (
                  <DownloadPage locale={locale} onNavigate={navigate} />
                ) : route.name === "architecture" ? (
                  <ArchitecturePage locale={locale} onNavigate={navigate} />
                ) : route.name === "security" ? (
                  <SecurityPage locale={locale} onNavigate={navigate} />
                ) : route.name === "changelog" ? (
                  <ChangelogPage locale={locale} onNavigate={navigate} />
                ) : route.name === "fde" ? (
                  <FdePage locale={locale} onNavigate={navigate} />
                ) : route.name === "docs" ? (
                  <DocsPage locale={locale} entries={registryEntries} onNavigate={navigate} />
                ) : (
                  <section className={`${CONTAINER} py-20 sm:py-28`}>
                    <div className="tone-card mx-auto max-w-[540px] p-6 sm:p-8">
                      <span className="inline-flex items-center rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink-muted)]">
                        404
                      </span>
                      <h1 className="mt-3 text-[24px] leading-[1.25] font-semibold text-[var(--tone-ink)]">
                        {locale === "zh" ? "页面未找到" : "Page not found"}
                      </h1>
                      <p className="mt-2 text-[14.5px] leading-[1.68] text-[var(--tone-ink-secondary)]">
                        {locale === "zh"
                          ? "访问的路径不存在或已迁移。你可以返回首页，或直接浏览应用商店与行业方案。"
                          : "The requested path does not exist or has moved. Return home or explore the App Store and industry solutions."}
                      </p>
                      <p className="mt-3 overflow-x-auto rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2 font-mono text-[12.5px] text-[var(--tone-ink-muted)]">
                        {route.path}
                      </p>
                      <div className="mt-6 flex flex-wrap items-center gap-3">
                        <ToneButton
                          variant="primary"
                          size="sm"
                          render={<a href="/" onClick={handleInternalLink("/")} />}
                        >
                          <span>{locale === "zh" ? "返回首页" : "Back to home"}</span>
                          <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                        </ToneButton>
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          render={<a href="/extensions" onClick={handleInternalLink("/extensions")} />}
                        >
                          <span>{t.nav.extensions}</span>
                        </ToneButton>
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          render={<a href="/solutions" onClick={handleInternalLink("/solutions")} />}
                        >
                          <span>{t.nav.solutions}</span>
                        </ToneButton>
                      </div>
                    </div>
                  </section>
                )}
              </Suspense>
            )}
          </main>

          <footer className="mt-auto w-full border-t border-[var(--tone-border-subtle)]">
            <div className={`${CONTAINER} py-12 sm:py-14`}>
              <div className="grid grid-cols-1 gap-10 sm:grid-cols-2 md:grid-cols-[1.3fr_1fr_1fr_1fr]">
                <div className="flex flex-col gap-3">
                  <a
                    href="/"
                    onClick={handleInternalLink("/")}
                    className="tone-focus tone-touch-target inline-flex w-fit items-center gap-2.5 rounded-[var(--tone-radius-sm)] text-[15px] font-semibold text-[var(--tone-ink)]"
                  >
                    <FdbaseMark size={20} />
                    <span>FDBase</span>
                  </a>
                  <p className="tone-tabular max-w-[260px] text-[13px] leading-relaxed text-[var(--tone-ink-muted)]">
                    {t.footer.taglinePrefix}
                    {entryCount}
                    {t.footer.taglineSuffix}
                  </p>
                  <span className="mt-1 inline-flex w-fit items-center rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-0.5 font-mono text-[12px] text-[var(--tone-ink-muted)]">
                    {t.footer.license}
                  </span>
                  <p className="text-[12px] leading-relaxed text-[var(--tone-ink-faint)]">
                    {t.footer.copyright}
                  </p>
                </div>

                <nav aria-label={t.footer.columns.product} className="flex flex-col gap-2.5">
                  <h2 className="text-[12px] font-semibold text-[var(--tone-ink)]">
                    {t.footer.columns.product}
                  </h2>
                  <ul className="flex flex-col gap-2 text-[13.5px] text-[var(--tone-ink-secondary)]">
                    <li>
                      <a
                        href="/extensions"
                        onClick={handleInternalLink("/extensions")}
                        className="tone-focus tone-link-transition tone-tabular tone-touch-target inline-flex items-center gap-1.5 rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        <span>{t.footer.links.extensions}</span>
                        <span className="text-[12px] text-[var(--tone-ink-faint)]">({entryCount})</span>
                      </a>
                    </li>
                    <li>
                      <a
                        href="/solutions"
                        onClick={handleInternalLink("/solutions")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        {t.footer.links.solutions}
                      </a>
                    </li>
                    <li>
                      <a
                        href="/playground"
                        onClick={handleInternalLink("/playground")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        {t.footer.links.playground}
                      </a>
                    </li>
                    <li>
                      <a
                        href="/download"
                        onClick={handleInternalLink("/download")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        {t.footer.links.download}
                      </a>
                    </li>
                    <li>
                      <a
                        href="/changelog"
                        onClick={handleInternalLink("/changelog")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        {t.footer.links.changelog}
                      </a>
                    </li>
                  </ul>
                </nav>

                <nav aria-label={t.footer.columns.engineering} className="flex flex-col gap-2.5">
                  <h2 className="text-[12px] font-semibold text-[var(--tone-ink)]">
                    {t.footer.columns.engineering}
                  </h2>
                  <ul className="flex flex-col gap-2 text-[13.5px] text-[var(--tone-ink-secondary)]">
                    <li>
                      <a
                        href="/docs"
                        onClick={handleInternalLink("/docs")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        {t.footer.links.docs}
                      </a>
                    </li>
                    <li>
                      <a
                        href="/architecture"
                        onClick={handleInternalLink("/architecture")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        {t.footer.links.architecture}
                      </a>
                    </li>
                    <li>
                      <a
                        href="/security"
                        onClick={handleInternalLink("/security")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        {t.footer.links.security}
                      </a>
                    </li>
                    <li>
                      <a
                        href="/compare"
                        onClick={handleInternalLink("/compare")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        {t.footer.links.compare}
                      </a>
                    </li>
                  </ul>
                </nav>

                <nav aria-label={t.footer.columns.ecosystem} className="flex flex-col gap-2.5">
                  <h2 className="text-[12px] font-semibold text-[var(--tone-ink)]">
                    {t.footer.columns.ecosystem}
                  </h2>
                  <ul className="flex flex-col gap-2 text-[13.5px] text-[var(--tone-ink-secondary)]">
                    <li>
                      <a
                        href="/fde"
                        onClick={handleInternalLink("/fde")}
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        {t.footer.links.fde}
                      </a>
                    </li>
                    <li>
                      <a
                        href={LINKS.courses}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        <span>{t.footer.links.courses}</span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-faint)]" strokeWidth={1.6} />
                      </a>
                    </li>
                    <li>
                      <a
                        href={LINKS.github}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        <span>{t.footer.links.github}</span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-faint)]" strokeWidth={1.6} />
                      </a>
                    </li>
                    <li>
                      <a
                        href={LINKS.registryFeed}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="tone-focus tone-link-transition tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] py-0.5 hover:text-[var(--tone-ink)]"
                      >
                        <span>{t.footer.links.registryFeed}</span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-faint)]" strokeWidth={1.6} />
                      </a>
                    </li>
                  </ul>
                </nav>
              </div>
            </div>
          </footer>

        </div>
      </ToneLocaleContext.Provider>
    </ToneMotionRoot>
  );
}
