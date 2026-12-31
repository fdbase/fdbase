import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
  Download,
  ShieldCheck,
} from "lucide-react";
import { useMemo } from "react";
import { ExtensionIcon } from "../components/ExtensionIcon";
import { ExtensionReadme } from "../components/ExtensionReadme";
import type { Locale } from "../content";
import { getExtensionSummary, getExtensionTitle } from "../data/extensionCopy";
import {
  formatBytes,
  getEntryInstallCommand,
  type RegistryArtifact,
  type RegistryEntry,
  type RegistryTier,
} from "../data/registry";
import { ToneButton, ToneCopyButton } from "../tone";

export interface ExtensionDetailPageProps {
  locale: Locale;
  slug: string;
  entries: RegistryEntry[];
  onNavigate: (path: string) => void;
}

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";

function handleInternalLinkClick(
  e: React.MouseEvent<HTMLAnchorElement>,
  path: string,
  onNavigate: (path: string) => void,
) {
  if (
    e.defaultPrevented ||
    e.button !== 0 ||
    e.metaKey ||
    e.ctrlKey ||
    e.shiftKey ||
    e.altKey
  ) {
    return;
  }
  e.preventDefault();
  onNavigate(path);
}

function getRunModeText(tier: RegistryTier, locale: Locale): string {
  if (locale === "zh") {
    switch (tier) {
      case "sidecar":
        return "纯 Rust 独立边车 (Wire v2)";
      case "declarative":
      case "tier1":
        return "纯声明式零代码";
      case "tier1.5":
        return "原生视图";
      case "tier2":
      case "tier3":
        return "独立隔离";
    }
  }
  switch (tier) {
    case "sidecar":
      return "Pure-Rust Sidecar (Wire v2)";
    case "declarative":
    case "tier1":
      return "Declarative Zero-Code";
    case "tier1.5":
      return "Native UI";
    case "tier2":
    case "tier3":
      return "Isolated";
  }
}

function formatPlatformLabel(platform: string, locale: Locale): string {
  switch (platform.toLowerCase()) {
    case "web":
      return "Web";
    case "desktop":
      return locale === "zh" ? "电脑端" : "Desktop";
    case "mobile":
      return locale === "zh" ? "手机端" : "Mobile";
    default:
      return platform;
  }
}

function isSingleArtifact(
  fdbpkg: RegistryArtifact | Record<string, RegistryArtifact>,
): fdbpkg is RegistryArtifact {
  return typeof (fdbpkg as RegistryArtifact).url === "string";
}

function truncateHash(hash: string): string {
  const clean = hash.replace(/^sha256:/i, "");
  if (clean.length <= 20) return hash;
  const prefix = hash.startsWith("sha256:") ? "sha256:" : "";
  return `${prefix}${clean.slice(0, 12)}…${clean.slice(-8)}`;
}

interface ArtifactRow {
  target: string;
  label: string;
  artifact: RegistryArtifact;
}

function extractFdbpkgRows(entry: RegistryEntry, locale: Locale): ArtifactRow[] {
  const fdbpkg = entry.artifacts?.fdbpkg;
  if (!fdbpkg) return [];
  if (isSingleArtifact(fdbpkg)) {
    return [
      {
        target: "universal",
        label: locale === "zh" ? "通用包" : "Universal",
        artifact: fdbpkg,
      },
    ];
  }
  return Object.entries(fdbpkg).map(([arch, artifact]) => ({
    target: arch,
    label: arch,
    artifact,
  }));
}

export function ExtensionDetailPage({
  locale,
  slug,
  entries,
  onNavigate,
}: ExtensionDetailPageProps) {
  const isZh = locale === "zh";

  const entry = useMemo(
    () => entries.find((item) => item.slug === slug),
    [entries, slug],
  );

  const relatedEntries = useMemo(() => {
    if (!entry) return [];
    const others = entries.filter((item) => item.slug !== entry.slug);
    const sameCategory = others.filter(
      (item) =>
        item.species === entry.species &&
        entry.category !== undefined &&
        item.category === entry.category,
    );
    const sameSpecies = others.filter(
      (item) =>
        item.species === entry.species &&
        !sameCategory.some((picked) => picked.slug === item.slug),
    );
    const fallback = others.filter(
      (item) =>
        !sameCategory.some((picked) => picked.slug === item.slug) &&
        !sameSpecies.some((picked) => picked.slug === item.slug),
    );
    return [...sameCategory, ...sameSpecies, ...fallback].slice(0, 3);
  }, [entries, entry]);

  if (!entry) {
    return (
      <div className={`${CONTAINER} pt-10 pb-24 sm:pt-14`}>
        <section className="rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-6 py-16 text-center">
          <h1 className="text-[20px] font-semibold text-[var(--tone-ink)]">
            {isZh ? "未找到该应用" : "App not found"}
          </h1>
          <div className="mt-5">
            <ToneButton
              variant="primary"
              size="md"
              render={
                <a
                  href="/extensions"
                  onClick={(e) => handleInternalLinkClick(e, "/extensions", onNavigate)}
                />
              }
            >
              <ArrowLeft className="h-4 w-4" strokeWidth={1.6} />
              <span>{isZh ? "返回应用商店" : "Back to Store"}</span>
            </ToneButton>
          </div>
        </section>
      </div>
    );
  }

  const title = getExtensionTitle(entry, locale);
  const summary = getExtensionSummary(entry, locale);
  const installCommand = getEntryInstallCommand(entry);
  const egressDomains = entry.egressDomains ?? [];
  const fdbpkgRows = extractFdbpkgRows(entry, locale);
  const ociArtifact = entry.artifacts?.oci;
  const requiresPlugins = entry.requiresPlugins ?? [];

  return (
    <div className={`${CONTAINER} pt-10 pb-20 sm:pt-14 sm:pb-24`}>
      <nav
        aria-label={isZh ? "面包屑" : "Breadcrumb"}
        className="flex flex-wrap items-center gap-1.5 text-[13px] text-[var(--tone-ink-muted)]"
      >
        <a
          href="/extensions"
          onClick={(e) => handleInternalLinkClick(e, "/extensions", onNavigate)}
          className="tone-focus tone-link-transition rounded-[var(--tone-radius-sm)] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
        >
          {isZh ? "应用商店" : "Store"}
        </a>
        <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 text-[var(--tone-ink-faint)]" />
        <span aria-current="page" className="truncate font-medium text-[var(--tone-ink)]">
          {title}
        </span>
      </nav>

      {/* App Store Header */}
      <header className="mt-6 max-w-[720px]">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-4">
            <ExtensionIcon slug={entry.slug} species={entry.species} size="lg" />
            <div className="min-w-0">
              <h1 className="text-[clamp(1.65rem,3.2vw,2.25rem)] leading-[1.16] font-semibold text-[var(--tone-ink)]">
                {title}
              </h1>
              <p className="mt-1 text-[14.5px] text-[var(--tone-ink-secondary)]">{summary}</p>
            </div>
          </div>

          <ToneButton
            variant="primary"
            size="md"
            className="h-10 w-fit shrink-0"
            render={
              <a
                href="/download"
                onClick={(e) => handleInternalLinkClick(e, "/download", onNavigate)}
              />
            }
          >
            <span>{isZh ? "下载 FDBase" : "Download FDBase"}</span>
            <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
          </ToneButton>
        </div>
      </header>

      <ExtensionReadme slug={entry.slug} locale={locale} />

      <section className="mt-10 max-w-[720px]">
        <dl className="divide-y divide-[var(--tone-border-subtle)] border-y border-[var(--tone-border-subtle)]">
          <div className="grid grid-cols-1 gap-1.5 py-4 sm:grid-cols-[120px_1fr] sm:gap-6">
            <dt className="text-[13.5px] font-medium text-[var(--tone-ink-muted)]">
              {isZh ? "适用设备" : "Platforms"}
            </dt>
            <dd className="min-w-0 text-[14px] text-[var(--tone-ink)]">
              {entry.platforms.map((p) => formatPlatformLabel(p, locale)).join(" / ")}
            </dd>
          </div>

          <div className="grid grid-cols-1 gap-1.5 py-4 sm:grid-cols-[120px_1fr] sm:gap-6">
            <dt className="text-[13.5px] font-medium text-[var(--tone-ink-muted)]">
              {isZh ? "联网范围" : "Network"}
            </dt>
            <dd className="min-w-0 text-[14px] text-[var(--tone-ink-secondary)]">
              {egressDomains.length === 0 ? (
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--tone-success)]">
                  <ShieldCheck aria-hidden="true" className="h-4 w-4 shrink-0" strokeWidth={1.8} />
                  <span>{isZh ? "不联网" : "Offline"}</span>
                </span>
              ) : (
                <ul className="flex flex-wrap gap-1.5">
                  {egressDomains.map((domain) => (
                    <li key={domain}>
                      <code className="inline-block break-all rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 font-mono text-[12px] text-[var(--tone-ink)]">
                        {domain}
                      </code>
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </div>

          <div className="grid grid-cols-1 gap-1.5 py-4 sm:grid-cols-[120px_1fr] sm:gap-6">
            <dt className="text-[13.5px] font-medium text-[var(--tone-ink-muted)]">
              {isZh ? "运行方式" : "Runtime"}
            </dt>
            <dd className="min-w-0 text-[14px] text-[var(--tone-ink-secondary)]">
              {getRunModeText(entry.tier, locale)}
            </dd>
          </div>

          <div className="grid grid-cols-1 gap-1.5 py-4 sm:grid-cols-[120px_1fr] sm:gap-6">
            <dt className="text-[13.5px] font-medium text-[var(--tone-ink-muted)]">
              {isZh ? "版本" : "Version"}
            </dt>
            <dd className="tone-tabular flex min-w-0 items-center justify-between gap-3 font-mono text-[13.5px] text-[var(--tone-ink)]">
              <span>
                v{entry.version} · {isZh ? "免费开源" : "Free"}
              </span>
              <a
                href={entry.repository}
                target="_blank"
                rel="noopener noreferrer"
                className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] font-sans text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              >
                <span>GitHub</span>
                <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
              </a>
            </dd>
          </div>

          {requiresPlugins.length > 0 && (
            <div className="grid grid-cols-1 gap-1.5 py-4 sm:grid-cols-[120px_1fr] sm:gap-6">
              <dt className="text-[13.5px] font-medium text-[var(--tone-ink-muted)]">
                {isZh ? "前置应用" : "Requires"}
              </dt>
              <dd>
                <ul className="flex flex-wrap gap-2">
                  {requiresPlugins.map((dep) => {
                    const matched = entries.find(
                      (candidate) => candidate.id === dep || candidate.slug === dep,
                    );
                    if (matched) {
                      const depPath = `/extensions/${matched.slug}`;
                      return (
                        <li key={dep}>
                          <a
                            href={depPath}
                            onClick={(e) => handleInternalLinkClick(e, depPath, onNavigate)}
                            className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[14px] font-medium text-[var(--tone-ink)] underline underline-offset-4 hover:text-[var(--tone-ink-secondary)]"
                          >
                            <span>{getExtensionTitle(matched, locale)}</span>
                            <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
                          </a>
                        </li>
                      );
                    }
                    return (
                      <li key={dep} className="font-mono text-[13px] text-[var(--tone-ink)]">
                        {dep}
                      </li>
                    );
                  })}
                </ul>
              </dd>
            </div>
          )}
        </dl>

        {/* Progressive disclosure (P0-03): CLI & offline packages tucked for IT/ops */}
        <details className="group mt-6 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)]">
          <summary className="tone-focus flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)] [&::-webkit-details-marker]:hidden">
            <span>{isZh ? "IT 与命令行安装" : "IT & CLI install"}</span>
            <ChevronRight
              aria-hidden="true"
              className="h-4 w-4 shrink-0 text-[var(--tone-ink-muted)] transition-transform duration-150 group-open:rotate-90"
              strokeWidth={1.7}
            />
          </summary>

          <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)] px-4">
            <div className="flex items-center justify-between gap-3 py-3.5">
              <pre className="min-w-0 flex-1 overflow-x-auto font-mono text-[13px] text-[var(--tone-ink)]">
                <code>{installCommand}</code>
              </pre>
              <ToneCopyButton
                value={installCommand}
                label={isZh ? "复制" : "Copy"}
                copiedLabel={isZh ? "已复制" : "Copied"}
                failedLabel={isZh ? "失败" : "Failed"}
                variant="secondary"
                size="sm"
                className="shrink-0"
              />
            </div>

            {fdbpkgRows.map(({ target, label, artifact }) => (
              <div
                key={target}
                className="flex flex-col justify-between gap-2.5 py-3.5 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2 text-[13px]">
                    <span className="font-mono font-medium text-[var(--tone-ink)]">{label}</span>
                    {typeof artifact.sizeBytes === "number" && (
                      <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                        {formatBytes(artifact.sizeBytes)}
                      </span>
                    )}
                  </div>
                  {artifact.sha256 && (
                    <code
                      title={artifact.sha256}
                      className="block font-mono text-[12px] text-[var(--tone-ink-faint)]"
                    >
                      {truncateHash(artifact.sha256)}
                    </code>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {artifact.sha256 && (
                    <ToneCopyButton
                      value={artifact.sha256}
                      label="SHA-256"
                      copiedLabel={isZh ? "已复制" : "Copied"}
                      failedLabel={isZh ? "失败" : "Failed"}
                      variant="secondary"
                      size="sm"
                    />
                  )}
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    render={<a href={artifact.url} target="_blank" rel="noopener noreferrer" />}
                  >
                    <Download className="h-3.5 w-3.5" strokeWidth={1.6} />
                    <span>{isZh ? "下载" : "Download"}</span>
                  </ToneButton>
                </div>
              </div>
            ))}

            {ociArtifact && (
              <div className="flex flex-col justify-between gap-2.5 py-3.5 sm:flex-row sm:items-center">
                <div className="min-w-0 space-y-0.5">
                  <span className="block break-all font-mono text-[13px] font-medium text-[var(--tone-ink)]">
                    {ociArtifact.image}
                  </span>
                  {ociArtifact.digest && (
                    <code
                      title={ociArtifact.digest}
                      className="block font-mono text-[12px] text-[var(--tone-ink-faint)]"
                    >
                      {truncateHash(ociArtifact.digest)}
                    </code>
                  )}
                </div>
                <ToneCopyButton
                  value={ociArtifact.digest ? `${ociArtifact.image}@${ociArtifact.digest}` : ociArtifact.image}
                  label={isZh ? "复制" : "Copy"}
                  copiedLabel={isZh ? "已复制" : "Copied"}
                  failedLabel={isZh ? "失败" : "Failed"}
                  variant="secondary"
                  size="sm"
                />
              </div>
            )}
          </div>
        </details>
      </section>

      {relatedEntries.length > 0 && (
        <section className="mt-16 border-t border-[var(--tone-border-subtle)] pt-10">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-[18px] font-semibold text-[var(--tone-ink)]">
              {isZh ? "更多应用" : "More"}
            </h2>
            <a
              href="/extensions"
              onClick={(e) => handleInternalLinkClick(e, "/extensions", onNavigate)}
              className="tone-focus tone-link-transition inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] text-[13.5px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
            >
              <span>{isZh ? "全部" : "All"}</span>
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.6} />
            </a>
          </div>

          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-3">
            {relatedEntries.map((item) => {
              const itemPath = `/extensions/${item.slug}`;
              return (
                <a
                  key={item.slug}
                  href={itemPath}
                  onClick={(e) => handleInternalLinkClick(e, itemPath, onNavigate)}
                  className="tone-card tone-pressable tone-press-card tone-focus group flex min-w-0 items-center gap-3 overflow-hidden p-4 hover:border-[var(--tone-border-strong)]"
                >
                  <ExtensionIcon slug={item.slug} species={item.species} size="sm" />
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate text-[14.5px] font-semibold text-[var(--tone-ink)]">
                      {getExtensionTitle(item, locale)}
                    </h3>
                    <p className="mt-0.5 truncate text-[13px] text-[var(--tone-ink-secondary)]">
                      {getExtensionSummary(item, locale)}
                    </p>
                  </div>
                </a>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
