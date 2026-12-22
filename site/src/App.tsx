import {
  ArrowUpRight,
  Blocks,
  Bot,
  Check,
  Copy,
  FolderLock,
  Globe,
  Layers,
  Moon,
  Palette,
  Server,
  ShieldCheck,
  Sun,
  Table2,
  Terminal,
} from "lucide-react";
import { useEffect, useState } from "react";
import { FdbaseMark } from "./components/FdbaseMark";
import { COPY, LINKS, type Locale } from "./content";

const PILLAR_ICONS: Record<string, typeof FolderLock> = {
  vault: FolderLock,
  tables: Table2,
  agents: Bot,
  ext: Blocks,
  whitelabel: Palette,
  ha: Server,
};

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

export function App() {
  const [locale, setLocale] = useState<Locale>(getInitialLocale);
  const [dark, setDark] = useState<boolean>(getInitialDark);
  const [activeDeploy, setActiveDeploy] = useState<string>("compose");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const t = COPY[locale];
  const currentDeploy = t.deploy.modes.find((m) => m.id === activeDeploy) ?? t.deploy.modes[0];

  useEffect(() => {
    document.title = t.metaTitle;
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
    try {
      localStorage.setItem("fdbase-site-locale", locale);
    } catch {
      // ignore
    }
  }, [locale, t.metaTitle]);

  useEffect(() => {
    const root = document.documentElement;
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
      // ignore
    }
  }, [dark]);

  async function handleCopy(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      // Clipboard API unavailable in non-secure context
    }
  }

  return (
    <div className="min-h-dvh bg-[var(--tone-bg)] text-[var(--tone-ink)]">
      {/* Sticky Minimal Navigation */}
      <header className="tone-header-glass sticky top-0 z-40 border-b border-[var(--tone-border)]">
        <div className="mx-auto flex h-16 max-w-[1120px] items-center justify-between gap-4 px-5 sm:px-8">
          <a
            href="#"
            className="tone-focus inline-flex items-center gap-2.5 rounded-[var(--tone-radius-sm)] text-[17px] font-semibold tracking-tight text-[var(--tone-ink)]"
          >
            <FdbaseMark size={26} />
            <span>FDBase</span>
          </a>

          <nav
            aria-label="Primary"
            className="hidden items-center gap-6 text-[14px] font-medium text-[var(--tone-ink-secondary)] md:flex"
          >
            <a
              href="#capabilities"
              className="tone-focus rounded-sm transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.nav.capabilities}
            </a>
            <a
              href="#architecture"
              className="tone-focus rounded-sm transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.nav.architecture}
            </a>
            <a
              href="#deploy"
              className="tone-focus rounded-sm transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.nav.deploy}
            </a>
            <a
              href="#ecosystem"
              className="tone-focus rounded-sm transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.nav.ecosystem}
            </a>
            <a
              href={LINKS.courses}
              target="_blank"
              rel="noreferrer"
              className="tone-focus inline-flex items-center gap-1 rounded-sm transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.nav.courses}
              <ArrowUpRight className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]" />
            </a>
          </nav>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setLocale((prev) => (prev === "zh" ? "en" : "zh"))}
              aria-label={locale === "zh" ? "Switch to English" : "切换为中文"}
              className="tone-focus inline-flex h-9 items-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 text-[13px] font-medium text-[var(--tone-ink-secondary)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <Globe className="h-3.5 w-3.5" />
              <span>{locale === "zh" ? "EN" : "中文"}</span>
            </button>

            <button
              type="button"
              onClick={() => setDark((prev) => !prev)}
              aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
              className="tone-focus inline-flex h-9 w-9 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>

            <a
              href={LINKS.liveDemo}
              target="_blank"
              rel="noreferrer"
              className="tone-focus hidden h-9 items-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-primary)] px-3.5 text-[13px] font-medium text-[var(--tone-ink-on-primary)] transition-colors duration-150 hover:bg-[var(--tone-primary-hover)] sm:inline-flex"
            >
              <span>{t.nav.liveDemo}</span>
              <ArrowUpRight className="h-3.5 w-3.5" />
            </a>
          </div>
        </div>
      </header>

      <main>
        {/* Editorial Hero Band */}
        <section className="tone-hairline-x">
          <div className="mx-auto max-w-[1120px] px-5 py-16 sm:px-8 sm:py-24">
            <div className="max-w-[740px] space-y-6">
              <div className="inline-flex items-center gap-2 rounded-[var(--tone-radius-pill)] border border-[var(--tone-accent-border)] bg-[var(--tone-accent-soft)] px-3 py-1 text-[13px] font-medium text-[var(--tone-accent)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--tone-accent)]" />
                <span>{t.hero.badge}</span>
              </div>

              <h1 className="text-[36px] font-semibold leading-[1.12] tracking-tight text-[var(--tone-ink)] sm:text-[52px]">
                {t.hero.title}
              </h1>

              <p className="max-w-[660px] text-[16px] leading-[1.7] text-[var(--tone-ink-secondary)] sm:text-[18px]">
                {t.hero.subtitle}
              </p>

              <div className="flex flex-wrap items-center gap-3 pt-2">
                <a
                  href="#deploy"
                  className="tone-focus inline-flex h-11 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-primary)] px-5 text-[14px] font-medium text-[var(--tone-ink-on-primary)] transition-colors duration-150 hover:bg-[var(--tone-primary-hover)]"
                >
                  {t.hero.primaryCta}
                </a>
                <a
                  href={LINKS.liveDemo}
                  target="_blank"
                  rel="noreferrer"
                  className="tone-focus inline-flex h-11 items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] px-5 text-[14px] font-medium text-[var(--tone-ink)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)]"
                >
                  <span>{t.hero.secondaryCta}</span>
                  <ArrowUpRight className="h-4 w-4 text-[var(--tone-ink-muted)]" />
                </a>
                <a
                  href={LINKS.github}
                  target="_blank"
                  rel="noreferrer"
                  className="tone-focus inline-flex h-11 items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] px-3.5 text-[14px] font-medium text-[var(--tone-ink-secondary)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                >
                  <span>{t.hero.githubCta}</span>
                  <ArrowUpRight className="h-4 w-4 text-[var(--tone-ink-muted)]" />
                </a>
              </div>
            </div>

            {/* Quickstart Console */}
            <div className="tone-card mt-12 overflow-hidden">
              <div className="flex items-center justify-between gap-3 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-4 py-2.5 sm:px-5">
                <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--tone-ink-secondary)]">
                  <Terminal className="h-4 w-4 text-[var(--tone-accent)]" />
                  <span>{t.hero.terminalTitle}</span>
                </div>
                <button
                  type="button"
                  onClick={() => handleCopy("hero", t.hero.terminalCommand)}
                  className="tone-focus inline-flex h-8 items-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 text-[12px] font-medium text-[var(--tone-ink-secondary)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                >
                  {copiedKey === "hero" ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-[var(--tone-success)]" />
                      <span>{t.hero.copied}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>{t.hero.copy}</span>
                    </>
                  )}
                </button>
              </div>
              <div className="space-y-3 p-4 font-mono text-[13px] leading-relaxed sm:p-5">
                <div className="overflow-x-auto text-[var(--tone-ink)]">
                  <span className="select-none text-[var(--tone-accent)]">$ </span>
                  <span>{t.hero.terminalCommand}</span>
                </div>
                <div className="space-y-1 border-t border-[var(--tone-border)] pt-3 text-[12px] text-[var(--tone-ink-muted)]">
                  {t.hero.terminalOutput.map((line) => (
                    <div key={line} className="overflow-x-auto whitespace-nowrap">
                      {line}
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Verified Engineering Strip */}
            <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {t.stats.map((item) => (
                <div key={item.label} className="tone-card flex flex-col justify-between p-5">
                  <div className="tone-tabular text-[30px] font-semibold leading-none tracking-tight text-[var(--tone-ink)]">
                    {item.value}
                  </div>
                  <div className="mt-3 text-[14px] font-medium text-[var(--tone-ink)]">
                    {item.label}
                  </div>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--tone-ink-muted)]">
                    {item.note}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Core Capabilities */}
        <section id="capabilities" className="tone-hairline-x scroll-mt-16">
          <div className="mx-auto max-w-[1120px] px-5 py-16 sm:px-8 sm:py-24">
            <div className="max-w-[680px] space-y-3">
              <h2 className="text-[26px] font-semibold leading-[1.2] text-[var(--tone-ink)] sm:text-[34px]">
                {t.capabilities.title}
              </h2>
              <p className="text-[15px] leading-relaxed text-[var(--tone-ink-secondary)] sm:text-[16px]">
                {t.capabilities.subtitle}
              </p>
            </div>

            <div className="mt-10 grid gap-5 md:grid-cols-2 lg:grid-cols-3">
              {t.capabilities.items.map((item) => {
                const Icon = PILLAR_ICONS[item.id] ?? Layers;
                return (
                  <article key={item.id} className="tone-card flex flex-col p-6">
                    <div className="inline-flex h-10 w-10 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]">
                      <Icon className="h-5 w-5" />
                    </div>
                    <h3 className="mt-4 text-[17px] font-semibold text-[var(--tone-ink)]">
                      {item.title}
                    </h3>
                    <p className="mt-2 text-[14px] font-medium text-[var(--tone-ink-secondary)]">
                      {item.summary}
                    </p>
                    <p className="mt-2 text-[13px] leading-relaxed text-[var(--tone-ink-muted)]">
                      {item.detail}
                    </p>
                  </article>
                );
              })}
            </div>
          </div>
        </section>

        {/* Architecture & Invariants */}
        <section id="architecture" className="tone-hairline-x scroll-mt-16 bg-[var(--tone-bg-subtle)]">
          <div className="mx-auto max-w-[1120px] px-5 py-16 sm:px-8 sm:py-24">
            <div className="max-w-[680px] space-y-3">
              <h2 className="text-[26px] font-semibold leading-[1.2] text-[var(--tone-ink)] sm:text-[34px]">
                {t.architecture.title}
              </h2>
              <p className="text-[15px] leading-relaxed text-[var(--tone-ink-secondary)] sm:text-[16px]">
                {t.architecture.subtitle}
              </p>
            </div>

            <div className="mt-10 grid gap-6 lg:grid-cols-12">
              <div className="space-y-3 lg:col-span-7">
                {t.architecture.layers.map((layer) => (
                  <div
                    key={layer.layer}
                    className="tone-card flex flex-col gap-2 p-5 sm:flex-row sm:items-start sm:gap-5"
                  >
                    <span className="tone-tabular inline-flex h-7 w-10 shrink-0 items-center justify-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-accent-border)] bg-[var(--tone-accent-soft)] font-mono text-[12px] font-semibold text-[var(--tone-accent)]">
                      {layer.layer}
                    </span>
                    <div className="min-w-0">
                      <div className="text-[15px] font-semibold text-[var(--tone-ink)]">
                        {layer.name}
                      </div>
                      <p className="mt-1 text-[13px] leading-relaxed text-[var(--tone-ink-secondary)]">
                        {layer.spec}
                      </p>
                    </div>
                  </div>
                ))}
              </div>

              <div className="tone-card flex flex-col justify-between p-6 lg:col-span-5">
                <div>
                  <div className="flex items-center gap-2 text-[15px] font-semibold text-[var(--tone-ink)]">
                    <ShieldCheck className="h-5 w-5 text-[var(--tone-accent)]" />
                    <span>{t.architecture.invariantsTitle}</span>
                  </div>
                  <ul className="mt-5 space-y-3.5 text-[13px] leading-relaxed text-[var(--tone-ink-secondary)]">
                    {t.architecture.invariants.map((rule) => (
                      <li key={rule} className="flex items-start gap-2.5">
                        <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tone-accent)]" />
                        <span>{rule}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Interactive 4-Mode Deployment Band */}
        <section id="deploy" className="tone-hairline-x scroll-mt-16">
          <div className="mx-auto max-w-[1120px] px-5 py-16 sm:px-8 sm:py-24">
            <div className="max-w-[680px] space-y-3">
              <h2 className="text-[26px] font-semibold leading-[1.2] text-[var(--tone-ink)] sm:text-[34px]">
                {t.deploy.title}
              </h2>
              <p className="text-[15px] leading-relaxed text-[var(--tone-ink-secondary)] sm:text-[16px]">
                {t.deploy.subtitle}
              </p>
            </div>

            <div
              className="mt-8 flex flex-wrap items-center gap-1 border-b border-[var(--tone-border)]"
              role="tablist"
              aria-label={t.deploy.title}
            >
              {t.deploy.modes.map((mode) => {
                const selected = mode.id === currentDeploy.id;
                return (
                  <button
                    key={mode.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setActiveDeploy(mode.id)}
                    className={`tone-focus -mb-px h-11 border-b-2 px-4 text-[14px] font-medium transition-colors duration-150 ${
                      selected
                        ? "border-[var(--tone-ink)] text-[var(--tone-ink)]"
                        : "border-transparent text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                    }`}
                  >
                    {mode.label}
                  </button>
                );
              })}
            </div>

            <div className="tone-card mt-6 overflow-hidden">
              <div className="flex flex-col justify-between gap-4 border-b border-[var(--tone-border)] p-6 sm:flex-row sm:items-center">
                <div className="space-y-1">
                  <div className="text-[13px] font-medium text-[var(--tone-accent)]">
                    {currentDeploy.target}
                  </div>
                  <p className="max-w-[700px] text-[14px] leading-relaxed text-[var(--tone-ink-secondary)]">
                    {currentDeploy.summary}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => handleCopy(currentDeploy.id, currentDeploy.command)}
                  className="tone-focus inline-flex h-9 shrink-0 items-center gap-1.5 self-start rounded-[var(--tone-radius-md)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-subtle)] px-3.5 text-[13px] font-medium text-[var(--tone-ink)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)] sm:self-center"
                >
                  {copiedKey === currentDeploy.id ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-[var(--tone-success)]" />
                      <span>{t.deploy.copied}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>{t.deploy.copyCommand}</span>
                    </>
                  )}
                </button>
              </div>

              <pre className="overflow-x-auto bg-[var(--tone-bg-subtle)] p-5 font-mono text-[13px] leading-relaxed text-[var(--tone-ink)] sm:p-6">
                <code>{currentDeploy.command}</code>
              </pre>

              <div className="flex flex-col justify-between gap-3 border-t border-[var(--tone-border)] px-6 py-4 text-[13px] text-[var(--tone-ink-muted)] sm:flex-row sm:items-center">
                <div className="flex flex-wrap gap-x-6 gap-y-1.5">
                  {currentDeploy.notes.map((note) => (
                    <span key={note} className="inline-flex items-center gap-2">
                      <span className="h-1.5 w-1.5 rounded-full bg-[var(--tone-accent)]" />
                      <span>{note}</span>
                    </span>
                  ))}
                </div>
                <span className="shrink-0 text-[12px]">{t.deploy.sourceHint}</span>
              </div>
            </div>
          </div>
        </section>

        {/* Open Standards & Ecosystem */}
        <section id="ecosystem" className="tone-hairline-x scroll-mt-16 bg-[var(--tone-bg-subtle)]">
          <div className="mx-auto max-w-[1120px] px-5 py-16 sm:px-8 sm:py-24">
            <div className="max-w-[680px] space-y-3">
              <h2 className="text-[26px] font-semibold leading-[1.2] text-[var(--tone-ink)] sm:text-[34px]">
                {t.ecosystem.title}
              </h2>
              <p className="text-[15px] leading-relaxed text-[var(--tone-ink-secondary)] sm:text-[16px]">
                {t.ecosystem.subtitle}
              </p>
            </div>

            <div className="mt-10 grid gap-5 lg:grid-cols-2">
              <div className="tone-card p-6">
                <h3 className="text-[16px] font-semibold text-[var(--tone-ink)]">
                  {t.ecosystem.builtinTitle}
                </h3>
                <p className="mt-1.5 text-[13px] text-[var(--tone-ink-muted)]">
                  {t.ecosystem.builtinDesc}
                </p>
                <div className="mt-4 flex flex-wrap gap-2">
                  {t.ecosystem.builtinItems.map((item) => (
                    <span
                      key={item}
                      className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-[13px] font-medium text-[var(--tone-ink)]"
                    >
                      {item}
                    </span>
                  ))}
                </div>

                <div className="mt-7 border-t border-[var(--tone-border)] pt-6">
                  <h3 className="text-[16px] font-semibold text-[var(--tone-ink)]">
                    {t.ecosystem.pluginsTitle}
                  </h3>
                  <p className="mt-1.5 text-[13px] text-[var(--tone-ink-muted)]">
                    {t.ecosystem.pluginsDesc}
                  </p>
                  <div className="mt-4 flex flex-wrap gap-2">
                    {t.ecosystem.pluginItems.map((item) => (
                      <span
                        key={item}
                        className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-1 text-[13px] text-[var(--tone-ink-secondary)]"
                      >
                        {item}
                      </span>
                    ))}
                  </div>
                </div>
              </div>

              <div className="tone-card flex flex-col justify-between p-6">
                <div>
                  <h3 className="text-[16px] font-semibold text-[var(--tone-ink)]">
                    {t.ecosystem.packsTitle}
                  </h3>
                  <p className="mt-1.5 text-[13px] text-[var(--tone-ink-muted)]">
                    {t.ecosystem.packsDesc}
                  </p>
                  <div className="mt-4 space-y-3">
                    {t.ecosystem.packItems.map((pack) => (
                      <div
                        key={pack.name}
                        className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-4"
                      >
                        <div className="font-mono text-[13px] font-semibold text-[var(--tone-ink)]">
                          {pack.name}
                        </div>
                        <p className="mt-1 text-[13px] leading-relaxed text-[var(--tone-ink-secondary)]">
                          {pack.desc}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="mt-7 border-t border-[var(--tone-border)] pt-6">
                  <h3 className="text-[16px] font-semibold text-[var(--tone-ink)]">
                    {t.ecosystem.conformanceTitle}
                  </h3>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--tone-ink-muted)]">
                    {t.ecosystem.conformanceDesc}
                  </p>
                  <div className="mt-3 overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5 font-mono text-[12px] text-[var(--tone-ink)]">
                    $ {t.ecosystem.conformanceCmd}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Bottom CTA */}
        <section className="tone-hairline-x">
          <div className="mx-auto flex max-w-[1120px] flex-col items-start justify-between gap-6 px-5 py-16 sm:px-8 sm:py-20 md:flex-row md:items-center">
            <div className="max-w-[600px] space-y-2">
              <h2 className="text-[24px] font-semibold text-[var(--tone-ink)] sm:text-[30px]">
                {t.cta.title}
              </h2>
              <p className="text-[15px] text-[var(--tone-ink-secondary)]">{t.cta.subtitle}</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <a
                href={LINKS.liveDemo}
                target="_blank"
                rel="noreferrer"
                className="tone-focus inline-flex h-11 items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-primary)] px-5 text-[14px] font-medium text-[var(--tone-ink-on-primary)] transition-colors duration-150 hover:bg-[var(--tone-primary-hover)]"
              >
                <span>{t.cta.primary}</span>
                <ArrowUpRight className="h-4 w-4" />
              </a>
              <a
                href={LINKS.github}
                target="_blank"
                rel="noreferrer"
                className="tone-focus inline-flex h-11 items-center justify-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] px-5 text-[14px] font-medium text-[var(--tone-ink)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)]"
              >
                <span>{t.cta.secondary}</span>
                <ArrowUpRight className="h-4 w-4 text-[var(--tone-ink-muted)]" />
              </a>
            </div>
          </div>
        </section>
      </main>

      {/* Calm Footer */}
      <footer className="bg-[var(--tone-bg)]">
        <div className="mx-auto flex max-w-[1120px] flex-col justify-between gap-6 px-5 py-10 text-[13px] text-[var(--tone-ink-muted)] sm:px-8 md:flex-row md:items-center">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 font-semibold text-[var(--tone-ink)]">
              <FdbaseMark size={20} />
              <span>FDBase</span>
            </div>
            <p className="text-[14px]">{t.footer.tagline}</p>
            <p className="text-[14px] text-[var(--tone-ink-muted)]">{t.footer.license}</p>
          </div>

          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[13px] text-[var(--tone-ink-secondary)]">
            <a
              href={LINKS.liveDemo}
              target="_blank"
              rel="noreferrer"
              className="tone-focus rounded-sm transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.footer.links.live}
            </a>
            <a
              href={LINKS.courses}
              target="_blank"
              rel="noreferrer"
              className="tone-focus rounded-sm transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.footer.links.courses}
            </a>
            <a
              href={LINKS.github}
              target="_blank"
              rel="noreferrer"
              className="tone-focus rounded-sm transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.footer.links.github}
            </a>
            <a
              href={LINKS.author}
              target="_blank"
              rel="noreferrer"
              className="tone-focus rounded-sm transition-colors duration-150 hover:text-[var(--tone-ink)]"
            >
              {t.footer.links.author}
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}

export default App;
