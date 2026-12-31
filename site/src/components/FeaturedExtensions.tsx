import { ArrowRight } from "lucide-react";
import { useMemo } from "react";
import type { Locale } from "../content";
import { getExtensionSummary, getExtensionTitle } from "../data/extensionCopy";
import type { RegistryEntry } from "../data/registry";
import { ExtensionIcon } from "./ExtensionIcon";

export interface FeaturedExtensionsProps {
  locale: Locale;
  entries: RegistryEntry[];
  onNavigate: (path: string) => void;
}

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";

const CURATED_SLUGS = [
  "ext-office-refinery",
  "ext-matrix-extractor",
  "ext-webhook-ingest",
  "crm-pipeline",
  "project-sprint",
  "kb-wiki-ops",
  "finance-approval",
  "tone-slate-pro",
] as const;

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

export function FeaturedExtensions({
  locale,
  entries,
  onNavigate,
}: FeaturedExtensionsProps) {
  const isZh = locale === "zh";

  const featured = useMemo(() => {
    const bySlug = new Map(entries.map((item) => [item.slug, item]));
    const picked: RegistryEntry[] = [];
    for (const slug of CURATED_SLUGS) {
      const match = bySlug.get(slug);
      if (match) picked.push(match);
    }
    if (picked.length < 8) {
      for (const item of entries) {
        if (picked.length >= 8) break;
        if (!picked.some((existing) => existing.slug === item.slug)) {
          picked.push(item);
        }
      }
    }
    return picked;
  }, [entries]);

  const totalCount = entries.length;

  return (
    <section
      id="extensions-showcase"
      aria-labelledby="featured-extensions-heading"
      className={`${CONTAINER} scroll-mt-16 pb-16 sm:pb-24`}
    >
      <div className="border-t border-[var(--tone-border-subtle)] pt-14 sm:pt-20">
        <div className="flex items-baseline justify-between gap-4">
          <h2
            id="featured-extensions-heading"
            className="text-[24px] leading-[1.24] font-semibold text-[var(--tone-ink)] sm:text-[28px]"
          >
            {isZh ? "连接你每天在用的工具" : "Works with the tools you use daily"}
          </h2>

          <a
            href="/extensions"
            onClick={(e) => handleInternalLinkClick(e, "/extensions", onNavigate)}
            className="tone-focus tone-link-transition tone-touch-target inline-flex shrink-0 items-center gap-1.5 rounded-[var(--tone-radius-sm)] py-1 text-[14px] font-medium text-[var(--tone-ink)] hover:text-[var(--tone-ink-secondary)]"
          >
            <span className="tone-tabular">
              {isZh ? `全部 ${totalCount} 款` : `All ${totalCount}`}
            </span>
            <ArrowRight className="h-4 w-4" strokeWidth={1.6} />
          </a>
        </div>

        <div className="mt-8 grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
          {featured.map((entry) => {
            const detailPath = `/extensions/${entry.slug}`;

            return (
              <a
                key={entry.slug}
                href={detailPath}
                onClick={(e) => handleInternalLinkClick(e, detailPath, onNavigate)}
                className="tone-card tone-pressable tone-press-card tone-focus group flex flex-col gap-3 p-4 hover:border-[var(--tone-border-strong)]"
              >
                <div className="flex items-center gap-3">
                  <ExtensionIcon slug={entry.slug} species={entry.species} size="md" />
                  <h3 className="truncate text-[15px] leading-[1.3] font-semibold text-[var(--tone-ink)]">
                    {getExtensionTitle(entry, locale)}
                  </h3>
                </div>
                <p className="line-clamp-2 text-[13.5px] leading-relaxed text-[var(--tone-ink-secondary)]">
                  {getExtensionSummary(entry, locale)}
                </p>
              </a>
            );
          })}
        </div>
      </div>
    </section>
  );
}
