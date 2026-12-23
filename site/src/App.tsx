import {
  ArrowUpRight,
  Check,
  Copy,
  Globe,
  Maximize2,
  Menu,
  Moon,
  Sun,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArchitectureDiagram } from "./components/ArchitectureDiagram";
import { DeployTerminal } from "./components/DeployTerminal";
import { FdbaseMark } from "./components/FdbaseMark";
import { HeroStage } from "./components/HeroStage";
import { Lightbox } from "./components/Lightbox";
import { PhoneFrame } from "./components/PhoneFrame";
import { WindowFrame } from "./components/WindowFrame";
import {
  COPY,
  GALLERY_ORDER,
  LINKS,
  QUICK_DOCKER_CMD,
  type Locale,
  type SpotlightFeature,
} from "./content";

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
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z" />
    </svg>
  );
}

interface SpotlightRowProps {
  item: SpotlightFeature;
  reversed: boolean;
  dark: boolean;
  t: (typeof COPY)[Locale];
  onInspect: (screenshotId: string, initialDark: boolean) => void;
}

function SpotlightRow({ item, reversed, dark, t, onInspect }: SpotlightRowProps) {
  const isThemeToggle = item.id === "agents" || item.id === "meetings";
  const [selectedView, setSelectedView] = useState<string>(item.views[0]?.id ?? "grid");
  const [themeOverride, setThemeOverride] = useState<"light" | "dark" | null>(null);

  // Sync visual theme with global page theme unless user explicitly clicked toggle
  const effectiveDark = isThemeToggle ? (themeOverride ? themeOverride === "dark" : dark) : false;
  const activeViewId = isThemeToggle ? (effectiveDark ? "dark" : "light") : selectedView;
  const activeView = item.views.find((v) => v.id === activeViewId) ?? item.views[0];
  const asset = t.screenshots[activeView.screenshotId];
  const imgSrc =
    isThemeToggle && effectiveDark && asset.darkSrc ? asset.darkSrc : asset.lightSrc;

  return (
    <div className="grid items-start gap-8 lg:grid-cols-12 lg:gap-12">
      {/* Editorial Copy Column */}
      <div className={`space-y-6 lg:col-span-5 ${reversed ? "lg:order-2" : ""}`}>
        <div className="space-y-3">
          <div className="text-[13px] font-medium text-[var(--tone-accent-ink)]">{item.tag}</div>
          <h3 className="text-[24px] font-semibold leading-[1.24] text-[var(--tone-ink)] sm:text-[28px]">
            {item.title}
          </h3>
          <p className="text-[15px] leading-[1.7] text-[var(--tone-ink-secondary)]">
            {item.description}
          </p>
        </div>

        {/* Space-over-chrome hairline list (P0-04: no nested bordered cards or boxed icons) */}
        <ul className="divide-y divide-[var(--tone-border)] border-t border-b border-[var(--tone-border)]">
          {item.highlights.map((point) => (
            <li key={point.label} className="py-3.5">
              <div className="text-[14px] font-medium text-[var(--tone-ink)]">{point.label}</div>
              <p className="mt-1 text-[13px] leading-relaxed text-[var(--tone-ink-muted)]">
                {point.detail}
              </p>
            </li>
          ))}
        </ul>
      </div>

      {/* Interactive Real Product Window Column */}
      <div className={`lg:col-span-7 ${reversed ? "lg:order-1" : ""}`}>
        {/* Top-aligned view toggle (P1-09: never shifts on click) */}
        <div className="mb-3 flex items-center justify-between gap-3">
          <div
            role="tablist"
            aria-label={item.title}
            className="inline-flex items-center gap-1 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-1"
          >
            {item.views.map((view) => {
              const selected = view.id === activeView.id;
              return (
                <button
                  key={view.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => {
                    if (isThemeToggle) {
                      setThemeOverride(view.id === "dark" ? "dark" : "light");
                    } else {
                      setSelectedView(view.id);
                    }
                  }}
                  className={`tone-focus tone-pressable rounded-[var(--tone-radius-pill)] px-3 py-1.5 text-[12px] font-medium whitespace-nowrap ${
                    selected
                      ? "bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                      : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                  }`}
                >
                  {view.label}
                </button>
              );
            })}
          </div>

          <span className="hidden font-mono text-[12px] text-[var(--tone-ink-muted)] sm:inline">
            {asset.urlPath}
          </span>
        </div>

        <WindowFrame
          src={imgSrc}
          alt={asset.title}
          urlPath={asset.urlPath}
          zoomHint={t.hero.zoomHint}
          compactChrome
          onInspect={() => onInspect(activeView.screenshotId, effectiveDark)}
        />
      </div>
    </div>
  );
}

export function App() {
  const [locale, setLocale] = useState<Locale>(getInitialLocale);
  const [dark, setDark] = useState<boolean>(getInitialDark);
  const [mobileMenuOpen, setMobileMenuOpen] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [lightboxState, setLightboxState] = useState<{
    open: boolean;
    index: number;
    useDark: boolean;
  }>({ open: false, index: 0, useDark: false });

  const t = COPY[locale];

  const galleryItems = useMemo(
    () => GALLERY_ORDER.map((id) => t.screenshots[id]).filter(Boolean),
    [t.screenshots],
  );

  useEffect(() => {
    document.title = t.metaTitle;
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
    try {
      localStorage.setItem("fdbase-site-locale", locale);
    } catch {
      // ignore storage errors
    }
  }, [locale, t.metaTitle]);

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

  const handleCopy = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      // Clipboard API unavailable in restricted contexts
    }
  }, []);

  const openLightbox = useCallback(
    (screenshotId: string, initialDark: boolean) => {
      const idx = Math.max(0, GALLERY_ORDER.indexOf(screenshotId));
      setLightboxState({
        open: true,
        index: idx,
        useDark: initialDark,
      });
    },
    [],
  );

  const closeLightbox = useCallback(() => {
    setLightboxState((prev) => ({ ...prev, open: false }));
  }, []);

  const navigateLightbox = useCallback((nextIndex: number) => {
    setLightboxState((prev) => ({ ...prev, index: nextIndex }));
  }, []);

  const toggleLightboxVariant = useCallback((useDark: boolean) => {
    setLightboxState((prev) => ({ ...prev, useDark }));
  }, []);

  return (
    <div className="min-h-dvh bg-[var(--tone-bg)] text-[var(--tone-ink)]">
      {/* Sticky Glass Header */}
      <header className="tone-header-bar sticky top-0 z-40 border-b border-[var(--tone-border)]">
        <div className="mx-auto flex h-16 max-w-[1200px] items-center justify-between gap-4 px-5 sm:px-8">
          <a
            href="#"
            className="tone-focus inline-flex items-center gap-2.5 rounded-[var(--tone-radius-sm)] text-[17px] font-semibold tracking-tight text-[var(--tone-ink)]"
          >
            <FdbaseMark size={26} />
            <span>FDBase</span>
          </a>

          <nav
            aria-label="Primary"
            className="hidden items-center gap-7 text-[14px] font-medium text-[var(--tone-ink-secondary)] md:flex"
          >
            <a
              href="#capabilities"
              className="tone-focus rounded-[var(--tone-radius-sm)] py-1 transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.nav.capabilities}
            </a>
            <a
              href="#modules"
              className="tone-focus rounded-[var(--tone-radius-sm)] py-1 transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.nav.modules}
            </a>
            <a
              href="#architecture"
              className="tone-focus rounded-[var(--tone-radius-sm)] py-1 transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.nav.architecture}
            </a>
            <a
              href="#deploy"
              className="tone-focus rounded-[var(--tone-radius-sm)] py-1 transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.nav.deploy}
            </a>
          </nav>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setLocale((prev) => (prev === "zh" ? "en" : "zh"))}
              aria-label={locale === "zh" ? "Switch to English" : "切换为中文"}
              className="tone-focus tone-pressable tone-touch-target inline-flex h-9 items-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 text-[13px] font-medium text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <Globe className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>{locale === "zh" ? "EN" : "中文"}</span>
            </button>

            <button
              type="button"
              onClick={() => setDark((prev) => !prev)}
              aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
              className="tone-focus tone-pressable tone-touch-target inline-flex h-9 w-9 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              {dark ? (
                <Sun className="h-4 w-4" strokeWidth={1.6} />
              ) : (
                <Moon className="h-4 w-4" strokeWidth={1.6} />
              )}
            </button>

            <a
              href={LINKS.github}
              target="_blank"
              rel="noreferrer"
              aria-label="FDBase GitHub"
              className="tone-focus tone-pressable hidden h-9 items-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 text-[13px] font-medium text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] sm:inline-flex"
            >
              <GithubMark className="h-4 w-4" />
              <span className="hidden lg:inline">{t.nav.github}</span>
            </a>

            <a
              href={LINKS.liveDemo}
              target="_blank"
              rel="noreferrer"
              className="tone-focus tone-pressable hidden h-9 items-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-primary)] px-3.5 text-[13px] font-medium text-[var(--tone-ink-on-primary)] hover:bg-[var(--tone-primary-hover)] sm:inline-flex"
            >
              <span>{t.nav.liveDemo}</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} />
            </a>

            <button
              type="button"
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              aria-expanded={mobileMenuOpen}
              aria-label={mobileMenuOpen ? t.nav.menuClose : t.nav.menuOpen}
              className="tone-focus tone-pressable tone-touch-target inline-flex h-9 w-9 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] md:hidden"
            >
              {mobileMenuOpen ? (
                <X className="h-4 w-4" strokeWidth={1.75} />
              ) : (
                <Menu className="h-4 w-4" strokeWidth={1.75} />
              )}
            </button>
          </div>
        </div>

        {/* Mobile navigation drawer */}
        {mobileMenuOpen && (
          <div className="border-t border-[var(--tone-border)] bg-[var(--tone-bg)] px-5 py-4 md:hidden">
            <nav aria-label="Mobile" className="flex flex-col gap-1">
              {[
                { href: "#capabilities", label: t.nav.capabilities },
                { href: "#modules", label: t.nav.modules },
                { href: "#architecture", label: t.nav.architecture },
                { href: "#deploy", label: t.nav.deploy },
              ].map((link) => (
                <a
                  key={link.href}
                  href={link.href}
                  onClick={() => setMobileMenuOpen(false)}
                  className="tone-focus rounded-[var(--tone-radius-md)] px-3 py-2.5 text-[15px] font-medium text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                >
                  {link.label}
                </a>
              ))}
              <div className="mt-3 flex items-center gap-2 border-t border-[var(--tone-border)] pt-3">
                <a
                  href={LINKS.liveDemo}
                  target="_blank"
                  rel="noreferrer"
                  className="tone-focus inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-primary)] px-4 text-[14px] font-medium text-[var(--tone-ink-on-primary)]"
                >
                  <span>{t.hero.primaryCta}</span>
                  <ArrowUpRight className="h-4 w-4" />
                </a>
                <a
                  href={LINKS.github}
                  target="_blank"
                  rel="noreferrer"
                  aria-label="FDBase GitHub"
                  className="tone-focus inline-flex h-11 w-11 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]"
                >
                  <GithubMark className="h-4 w-4" />
                </a>
              </div>
            </nav>
          </div>
        )}
      </header>

      <main>
        {/* Hero Band + Interactive Product Stage */}
        <section className="tone-hairline-x">
          <div className="mx-auto max-w-[1200px] px-5 pt-14 pb-16 sm:px-8 sm:pt-20 sm:pb-24">
            <div className="max-w-[820px] space-y-6">
              <h1 className="text-[34px] font-semibold leading-[1.16] text-[var(--tone-ink)] sm:text-[52px] sm:leading-[1.12]">
                {t.hero.title}
              </h1>

              <p className="max-w-[700px] text-[16px] leading-[1.7] text-[var(--tone-ink-secondary)] sm:text-[18px]">
                {t.hero.subtitle}
              </p>

              {/* Single Primary CTA + Demoted Secondary Copy & GitHub */}
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <a
                  href={LINKS.liveDemo}
                  target="_blank"
                  rel="noreferrer"
                  className="tone-focus tone-pressable inline-flex h-11 items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-primary)] px-5 text-[14px] font-medium text-[var(--tone-ink-on-primary)] hover:bg-[var(--tone-primary-hover)]"
                >
                  <span>{t.hero.primaryCta}</span>
                  <ArrowUpRight className="h-4 w-4" strokeWidth={1.75} />
                </a>

                <button
                  type="button"
                  onClick={() => handleCopy("hero-docker", QUICK_DOCKER_CMD)}
                  className="tone-focus tone-pressable inline-flex h-11 min-w-[206px] items-center justify-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] px-4 text-[14px] font-medium text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
                >
                  {copiedKey === "hero-docker" ? (
                    <>
                      <Check className="h-4 w-4 text-[var(--tone-success)]" strokeWidth={2} />
                      <span>{t.hero.copiedDockerCta}</span>
                    </>
                  ) : (
                    <>
                      <Terminal
                        className="h-4 w-4 text-[var(--tone-ink-muted)]"
                        strokeWidth={1.6}
                      />
                      <span>{t.hero.copyDockerCta}</span>
                      <Copy
                        className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                        strokeWidth={1.6}
                      />
                    </>
                  )}
                </button>

                <a
                  href={LINKS.github}
                  target="_blank"
                  rel="noreferrer"
                  className="tone-focus tone-pressable inline-flex h-11 items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] px-3.5 text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                >
                  <GithubMark className="h-4 w-4" />
                  <span>{t.hero.githubCta}</span>
                </a>
              </div>
            </div>

            {/* Crisp Hairline Core Indicators Strip (zero nested cards) */}
            <div className="mt-10 grid grid-cols-2 gap-y-5 border-t border-b border-[var(--tone-border)] py-5 lg:grid-cols-4">
              {t.hero.metrics.map((metric, idx) => (
                <div
                  key={metric.value}
                  className={`${
                    idx > 0 ? "lg:border-l lg:border-[var(--tone-border)] lg:pl-6" : ""
                  } ${idx % 2 === 1 ? "pl-4 sm:pl-6 lg:pl-6" : "pr-4"}`}
                >
                  <div className="tone-tabular text-[18px] font-semibold leading-tight text-[var(--tone-ink)] whitespace-nowrap sm:text-[20px]">
                    {metric.value}
                  </div>
                  <div className="mt-1 text-[13px] text-[var(--tone-ink-muted)]">
                    {metric.label}
                  </div>
                </div>
              ))}
            </div>

            {/* Interactive 6-Tab Real Product Stage */}
            <HeroStage
              tabs={t.hero.stageTabs}
              screenshots={t.screenshots}
              dark={dark}
              zoomHint={t.hero.zoomHint}
              darkAvailableLabel={t.hero.darkAvailable}
              onInspect={openLightbox}
            />
          </div>
        </section>

        {/* Deep-Dive Core Workbench Spotlights */}
        <section id="capabilities" className="tone-hairline-x scroll-mt-16">
          <div className="mx-auto max-w-[1200px] px-5 py-16 sm:px-8 sm:py-24">
            <div className="max-w-[700px] space-y-3">
              <h2 className="text-[28px] font-semibold leading-[1.22] text-[var(--tone-ink)] sm:text-[36px]">
                {t.spotlightsSection.title}
              </h2>
              <p className="text-[15px] leading-[1.7] text-[var(--tone-ink-secondary)] sm:text-[16px]">
                {t.spotlightsSection.subtitle}
              </p>
            </div>

            <div className="mt-14 space-y-20 sm:mt-16 sm:space-y-24">
              {t.spotlightsSection.items.map((item, idx) => (
                <div
                  key={item.id}
                  className={idx > 0 ? "border-t border-[var(--tone-border)] pt-16 sm:pt-20" : ""}
                >
                  <SpotlightRow
                    item={item}
                    reversed={idx % 2 === 1}
                    dark={dark}
                    t={t}
                    onInspect={openLightbox}
                  />
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Enterprise Collaboration & Governance Bento Gallery */}
        <section id="modules" className="tone-hairline-x scroll-mt-16 bg-[var(--tone-bg-subtle)]">
          <div className="mx-auto max-w-[1200px] px-5 py-16 sm:px-8 sm:py-24">
            <div className="max-w-[720px] space-y-3">
              <h2 className="text-[28px] font-semibold leading-[1.22] text-[var(--tone-ink)] sm:text-[36px]">
                {t.bentoSection.title}
              </h2>
              <p className="text-[15px] leading-[1.7] text-[var(--tone-ink-secondary)] sm:text-[16px]">
                {t.bentoSection.subtitle}
              </p>
            </div>

            <div className="mt-12 grid gap-5 lg:grid-cols-12">
              {t.bentoSection.items.map((item) => {
                const asset = t.screenshots[item.screenshotId];
                const spanClass =
                  item.span === "wide"
                    ? "lg:col-span-7"
                    : item.span === "medium"
                      ? "lg:col-span-5"
                      : item.span === "half"
                        ? "lg:col-span-6"
                        : "lg:col-span-4";

                if (item.span === "mobile") {
                  return (
                    <article
                      key={item.id}
                      className={`tone-card flex flex-col justify-between overflow-hidden ${spanClass}`}
                    >
                      <div className="p-6 pb-4">
                        <h3 className="text-[18px] font-semibold leading-snug text-[var(--tone-ink)]">
                          {item.title}
                        </h3>
                        <p className="mt-2 text-[14px] leading-relaxed text-[var(--tone-ink-secondary)]">
                          {item.description}
                        </p>
                      </div>
                      <div className="tone-stage-backdrop border-t border-[var(--tone-border)] px-6 pt-6 pb-5">
                        <PhoneFrame
                          src={asset.lightSrc}
                          alt={asset.title}
                          zoomHint={t.hero.zoomHint}
                          onInspect={() => openLightbox(item.screenshotId, false)}
                        />
                      </div>
                    </article>
                  );
                }

                return (
                  <article
                    key={item.id}
                    className={`tone-card group flex flex-col overflow-hidden ${spanClass}`}
                  >
                    {/* Flush screenshot stage (single card border, no nested box) */}
                    <button
                      type="button"
                      onClick={() => openLightbox(item.screenshotId, false)}
                      aria-label={`${t.hero.zoomHint}: ${asset.title}`}
                      className="tone-focus relative block aspect-[16/10] w-full cursor-zoom-in overflow-hidden border-b border-[var(--tone-border)] bg-[var(--tone-bg-stage)] text-left"
                    >
                      <img
                        src={asset.lightSrc}
                        alt={asset.title}
                        width={1440}
                        height={900}
                        loading="lazy"
                        decoding="async"
                        className="block h-full w-full object-cover object-top transition-transform duration-200 group-hover:scale-[1.012]"
                      />
                      <span
                        aria-hidden="true"
                        className="tone-glass-media tone-hover-reveal pointer-events-none absolute right-3 bottom-3 inline-flex items-center gap-1.5 rounded-[var(--tone-radius-pill)] px-3 py-1.5 text-[12px] font-medium"
                      >
                        <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                        <span>{t.hero.zoomHint}</span>
                      </span>
                    </button>

                    <div className="flex flex-1 flex-col justify-between p-5 sm:p-6">
                      <div>
                        <h3 className="text-[18px] font-semibold leading-snug text-[var(--tone-ink)]">
                          {item.title}
                        </h3>
                        <p className="mt-2 text-[14px] leading-relaxed text-[var(--tone-ink-secondary)]">
                          {item.description}
                        </p>
                      </div>
                      <div className="mt-4 flex items-center justify-between border-t border-[var(--tone-border)] pt-3 text-[12px] text-[var(--tone-ink-muted)]">
                        <span className="font-mono">{asset.urlPath}</span>
                        <button
                          type="button"
                          onClick={() => openLightbox(item.screenshotId, false)}
                          className="tone-focus rounded-[var(--tone-radius-sm)] font-medium text-[var(--tone-accent-ink)] hover:underline"
                        >
                          {t.hero.zoomHint}
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </section>

        {/* Architecture & Security Invariants */}
        <section id="architecture" className="tone-hairline-x scroll-mt-16">
          <div className="mx-auto max-w-[1200px] px-5 py-16 sm:px-8 sm:py-24">
            <div className="max-w-[740px] space-y-3">
              <h2 className="text-[28px] font-semibold leading-[1.22] text-[var(--tone-ink)] sm:text-[36px]">
                {t.architectureSection.title}
              </h2>
              <p className="text-[15px] leading-[1.7] text-[var(--tone-ink-secondary)] sm:text-[16px]">
                {t.architectureSection.subtitle}
              </p>
            </div>

            <div className="mt-10">
              <ArchitectureDiagram copy={t.architectureSection.diagram} />
            </div>

            {/* 4 Architectural Invariants — hairline grid, no nested borders */}
            <div className="mt-12">
              <h3 className="text-[15px] font-semibold text-[var(--tone-ink)]">
                {t.architectureSection.invariantsTitle}
              </h3>
              <div className="mt-5 grid gap-8 border-t border-[var(--tone-border)] pt-6 sm:grid-cols-2 lg:grid-cols-4">
                {t.architectureSection.invariants.map((inv) => (
                  <div key={inv.title} className="space-y-2">
                    <div className="tone-tabular font-mono text-[13px] font-medium text-[var(--tone-accent-ink)] whitespace-nowrap">
                      {inv.metric}
                    </div>
                    <div className="text-[15px] font-semibold text-[var(--tone-ink)]">
                      {inv.title}
                    </div>
                    <p className="text-[13px] leading-relaxed text-[var(--tone-ink-muted)]">
                      {inv.detail}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Interactive Quick Deploy & Ecosystem Cards */}
        <section id="deploy" className="tone-hairline-x scroll-mt-16 bg-[var(--tone-bg-subtle)]">
          <div className="mx-auto max-w-[1200px] px-5 py-16 sm:px-8 sm:py-24">
            <div className="max-w-[700px] space-y-3">
              <h2 className="text-[28px] font-semibold leading-[1.22] text-[var(--tone-ink)] sm:text-[36px]">
                {t.deploySection.title}
              </h2>
              <p className="text-[15px] leading-[1.7] text-[var(--tone-ink-secondary)] sm:text-[16px]">
                {t.deploySection.subtitle}
              </p>
            </div>

            <div className="mt-10">
              <DeployTerminal
                tabs={t.deploySection.tabs}
                copyLabel={t.deploySection.copyLabel}
                copiedLabel={t.deploySection.copiedLabel}
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />
            </div>

            {/* Ecosystem Direct-Access Cards */}
            <div className="mt-14">
              <h3 className="text-[16px] font-semibold text-[var(--tone-ink)]">
                {t.deploySection.ecosystemTitle}
              </h3>
              <div className="mt-4 grid gap-4 md:grid-cols-3">
                {t.deploySection.ecosystemCards.map((card) => (
                  <a
                    key={card.id}
                    href={card.href}
                    target="_blank"
                    rel="noreferrer"
                    className="tone-card tone-focus tone-pressable group flex flex-col justify-between p-6 hover:border-[var(--tone-border-strong)]"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[12px] text-[var(--tone-accent-ink)]">
                          {card.host}
                        </span>
                        <ArrowUpRight
                          className="h-4 w-4 text-[var(--tone-ink-muted)] transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--tone-ink)]"
                          strokeWidth={1.75}
                        />
                      </div>
                      <h4 className="mt-2.5 text-[17px] font-semibold text-[var(--tone-ink)]">
                        {card.title}
                      </h4>
                      <p className="mt-2 text-[14px] leading-relaxed text-[var(--tone-ink-secondary)]">
                        {card.description}
                      </p>
                    </div>
                    <div className="mt-5 text-[13px] font-medium text-[var(--tone-ink)]">
                      {card.actionLabel}
                    </div>
                  </a>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Bottom CTA */}
        <section className="tone-hairline-x">
          <div className="mx-auto flex max-w-[1200px] flex-col items-start justify-between gap-6 px-5 py-16 sm:px-8 sm:py-20 md:flex-row md:items-center">
            <div className="max-w-[620px] space-y-2">
              <h2 className="text-[24px] font-semibold leading-[1.24] text-[var(--tone-ink)] sm:text-[32px]">
                {t.cta.title}
              </h2>
              <p className="text-[15px] text-[var(--tone-ink-secondary)]">{t.cta.subtitle}</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <a
                href={LINKS.liveDemo}
                target="_blank"
                rel="noreferrer"
                className="tone-focus tone-pressable inline-flex h-11 items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-primary)] px-5 text-[14px] font-medium text-[var(--tone-ink-on-primary)] hover:bg-[var(--tone-primary-hover)]"
              >
                <span>{t.cta.primary}</span>
                <ArrowUpRight className="h-4 w-4" strokeWidth={1.75} />
              </a>
              <a
                href={LINKS.github}
                target="_blank"
                rel="noreferrer"
                className="tone-focus tone-pressable inline-flex h-11 items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] px-5 text-[14px] font-medium text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
              >
                <GithubMark className="h-4 w-4" />
                <span>{t.cta.secondary}</span>
              </a>
            </div>
          </div>
        </section>
      </main>

      {/* Calm Footer */}
      <footer className="bg-[var(--tone-bg)]">
        <div className="mx-auto flex max-w-[1200px] flex-col justify-between gap-6 px-5 py-10 text-[13px] text-[var(--tone-ink-muted)] sm:px-8 md:flex-row md:items-center">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 font-semibold text-[var(--tone-ink)]">
              <FdbaseMark size={20} />
              <span>FDBase</span>
            </div>
            <p className="text-[14px] text-[var(--tone-ink-secondary)]">{t.footer.tagline}</p>
            <p className="text-[13px] text-[var(--tone-ink-muted)]">{t.footer.license}</p>
          </div>

          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-[13px] font-medium text-[var(--tone-ink-secondary)]">
            <a
              href={LINKS.liveDemo}
              target="_blank"
              rel="noreferrer"
              className="tone-focus rounded-[var(--tone-radius-sm)] transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.footer.links.live}
            </a>
            <a
              href={LINKS.courses}
              target="_blank"
              rel="noreferrer"
              className="tone-focus rounded-[var(--tone-radius-sm)] transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.footer.links.courses}
            </a>
            <a
              href={LINKS.github}
              target="_blank"
              rel="noreferrer"
              className="tone-focus rounded-[var(--tone-radius-sm)] transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.footer.links.github}
            </a>
            <a
              href={LINKS.author}
              target="_blank"
              rel="noreferrer"
              className="tone-focus rounded-[var(--tone-radius-sm)] transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.footer.links.author}
            </a>
          </div>
        </div>
      </footer>

      {/* Accessible Full-Screen Lightbox */}
      <Lightbox
        open={lightboxState.open}
        items={galleryItems}
        currentIndex={lightboxState.index}
        useDarkVariant={lightboxState.useDark}
        labels={t.lightbox}
        onClose={closeLightbox}
        onNavigate={navigateLightbox}
        onToggleVariant={toggleLightboxVariant}
      />
    </div>
  );
}

export default App;
