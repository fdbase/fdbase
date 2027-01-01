import { ArrowRight, ArrowUpRight, Search, ShieldCheck, X } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { ExtensionIcon } from "../components/ExtensionIcon";
import type { Locale } from "../content";
import { getExtensionSummary, getExtensionTitle } from "../data/extensionCopy";
import {
  getBuiltinModuleLabel,
  getPresetModeLabel,
  getPresetPositioning,
} from "../data/presetMeta";
import {
  CORE_PLUGINS,
  getPresetStartCommand,
  type RegistryEntry,
  type RegistryPreset,
  type RegistrySpecies,
} from "../data/registry";
import {
  ToneButton,
  ToneCopyButton,
  ToneSegmentedControl,
  type ToneSegmentedOption,
} from "../tone";
import { isImeComposing } from "../tone/runtime";

export interface ExtensionsPageProps {
  locale: Locale;
  entries: RegistryEntry[];
  presets: RegistryPreset[];
  onNavigate: (path: string) => void;
}

type SpeciesFilter = "all" | RegistrySpecies;

const CONTAINER = "mx-auto w-full max-w-[1040px] px-5 sm:px-8";
const REGISTRY_PR_URL = "https://github.com/fdbase/fdbase";
const EXTENSION_STANDARD_URL =
  "https://github.com/fdbase/fdbase/blob/main/docs/adr/0002-unified-workspace-and-plugin-constitution.md";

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

export function ExtensionsPage({
  locale,
  entries,
  presets,
  onNavigate,
}: ExtensionsPageProps) {
  const isZh = locale === "zh";
  const [speciesFilter, setSpeciesFilter] = useState<SpeciesFilter>("all");
  const [query, setQuery] = useState<string>("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const entryBySlug = useMemo(
    () => new Map(entries.map((item) => [item.slug, item])),
    [entries],
  );

  const speciesCounts = useMemo(() => {
    const counts: Record<SpeciesFilter, number> = {
      all: entries.length,
      plugin: 0,
      template: 0,
      theme: 0,
    };
    for (const entry of entries) {
      counts[entry.species] = (counts[entry.species] ?? 0) + 1;
    }
    return counts;
  }, [entries]);

  const speciesOptions = useMemo<ReadonlyArray<ToneSegmentedOption<SpeciesFilter>>>(
    () => [
      {
        value: "all",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <span>{isZh ? "全部" : "All"}</span>
            <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-faint)]">
              {speciesCounts.all}
            </span>
          </span>
        ),
      },
      {
        value: "plugin",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <span>{isZh ? "应用" : "Apps"}</span>
            <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-faint)]">
              {speciesCounts.plugin}
            </span>
          </span>
        ),
      },
      {
        value: "template",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <span>{isZh ? "模板" : "Templates"}</span>
            <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-faint)]">
              {speciesCounts.template}
            </span>
          </span>
        ),
      },
      {
        value: "theme",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <span>{isZh ? "主题" : "Themes"}</span>
            <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-faint)]">
              {speciesCounts.theme}
            </span>
          </span>
        ),
      },
    ],
    [isZh, speciesCounts],
  );

  const normalizedQuery = query.trim().toLowerCase();

  const filteredEntries = useMemo(() => {
    return entries.filter((entry) => {
      if (speciesFilter !== "all" && entry.species !== speciesFilter) return false;
      if (!normalizedQuery) return true;

      const haystack = [
        getExtensionTitle(entry, "zh"),
        getExtensionTitle(entry, "en"),
        getExtensionSummary(entry, "zh"),
        getExtensionSummary(entry, "en"),
        entry.name.en,
        entry.name["zh-CN"],
        entry.slug,
      ]
        .join(" ")
        .toLowerCase();

      return haystack.includes(normalizedQuery);
    });
  }, [entries, normalizedQuery, speciesFilter]);

  const resetFilters = useCallback(() => {
    setSpeciesFilter("all");
    setQuery("");
  }, []);

  return (
    <div className={`${CONTAINER} pt-10 pb-20 sm:pt-14 sm:pb-24`}>
      <header className="flex flex-wrap items-baseline justify-between gap-4">
        <h1 className="text-[clamp(1.9rem,3.6vw,2.65rem)] leading-[1.15] font-semibold text-[var(--tone-ink)]">
          {isZh ? "应用商店" : "Store"}
        </h1>

        <div className="flex items-center gap-5">
          <a
            href={EXTENSION_STANDARD_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="tone-focus tone-link-transition tone-touch-target inline-flex shrink-0 items-center gap-1 rounded-[var(--tone-radius-sm)] text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
          >
            <span>{isZh ? "开发规范" : "Build Guide"}</span>
            <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
          </a>

          <a
            href={REGISTRY_PR_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="tone-focus tone-link-transition tone-touch-target inline-flex shrink-0 items-center gap-1 rounded-[var(--tone-radius-sm)] text-[14px] font-medium text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
          >
            <span>{isZh ? "提交应用" : "Submit"}</span>
            <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.6} />
          </a>
        </div>
      </header>

      {/* Official Declarative Presets (ADR-0014) */}
      {presets.length > 0 && (
        <section
          aria-labelledby="official-presets-heading"
          className="mt-8 border-t border-[var(--tone-border-subtle)] pt-8"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <div>
              <h2
                id="official-presets-heading"
                className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)] sm:text-[22px]"
              >
                {isZh ? "官方预制组合（一键开箱套装）" : "Official Presets (Ready-to-Run Bundles)"}
              </h2>
              <p className="mt-1.5 text-[14px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                {isZh
                  ? "纯声明式清单编排，装后每个模块与扩展皆可独立开关或卸载，绝不删表。"
                  : "Pure declarative bundles. After applying, every module and extension stays independently toggleable without dropping tables."}
              </p>
            </div>

            <span className="tone-tabular inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--tone-success)]">
              <ShieldCheck aria-hidden="true" className="h-4 w-4" strokeWidth={1.8} />
              <span>
                {isZh
                  ? `${presets.length} 套官方签名组合`
                  : `${presets.length} signed official presets`}
              </span>
            </span>
          </div>

          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
            {presets.map((preset) => {
              const command = getPresetStartCommand(preset);
              const externalSlugs = [...preset.plugins, ...preset.templates];

              return (
                <article
                  key={preset.id}
                  className="tone-card flex min-w-0 flex-col justify-between overflow-hidden"
                >
                  <div className="p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-0.5 text-[12px] font-medium text-[var(--tone-ink)]">
                        {getPresetModeLabel(preset.mode, locale)}
                      </span>
                      <code className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
                        {preset.id} · v{preset.version}
                      </code>
                    </div>

                    <h3 className="mt-3 text-[16.5px] leading-[1.35] font-semibold text-[var(--tone-ink)]">
                      {isZh ? preset.name["zh-CN"] : preset.name.en}
                    </h3>

                    <p className="mt-1.5 text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]">
                      {getPresetPositioning(preset, locale)}
                    </p>

                    <div className="mt-4 flex flex-wrap gap-1.5">
                      {preset.builtin_modules.enable.map((mod) => (
                        <span
                          key={mod}
                          className="inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 text-[12px] font-medium text-[var(--tone-ink-secondary)]"
                        >
                          {getBuiltinModuleLabel(mod, locale)}
                        </span>
                      ))}
                      {externalSlugs.map((slug) => {
                        const matched = entryBySlug.get(slug);
                        const label = matched ? getExtensionTitle(matched, locale) : slug;
                        return (
                          <a
                            key={slug}
                            href={`/extensions/${slug}`}
                            onClick={(e) =>
                              handleInternalLinkClick(e, `/extensions/${slug}`, onNavigate)
                            }
                            className="tone-focus tone-color-transition inline-flex items-center gap-0.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2 py-0.5 text-[12px] font-medium text-[var(--tone-ink)] hover:border-[var(--tone-border-strong)] hover:bg-[var(--tone-bg-subtle)]"
                          >
                            <span>{label}</span>
                            <ArrowRight
                              className="h-3 w-3 text-[var(--tone-ink-faint)]"
                              strokeWidth={1.7}
                            />
                          </a>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3 border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-4 py-3">
                    <code className="min-w-0 truncate font-mono text-[12.5px] text-[var(--tone-ink)]">
                      {command}
                    </code>
                    <ToneCopyButton
                      value={command}
                      label={isZh ? "复制" : "Copy"}
                      copiedLabel={isZh ? "已复制" : "Copied"}
                      failedLabel={isZh ? "失败" : "Failed"}
                      variant="secondary"
                      size="sm"
                      className="shrink-0"
                    />
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* Built-in Obsidian-Style Core Plugins (14) */}
      <section
        aria-labelledby="core-plugins-heading"
        className="mt-10 border-t border-[var(--tone-border-subtle)] pt-8"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div>
            <h2
              id="core-plugins-heading"
              className="text-[20px] leading-[1.3] font-semibold text-[var(--tone-ink)] sm:text-[22px]"
            >
              {isZh
                ? `内置核心插件（${CORE_PLUGINS.length} 项 Obsidian 式独立开关）`
                : `Built-in Core Plugins (${CORE_PLUGINS.length} Obsidian-Style Toggles)`}
            </h2>
            <p className="mt-1.5 text-[14px] leading-[1.6] text-[var(--tone-ink-secondary)]">
              {isZh
                ? "随 Rust 单二进制微核原生内置，支持按组织与空间粒度独立启用或关闭，关闭绝不删表。"
                : "Compiled directly into the Rust microkernel and toggleable per org or space without ever dropping tables."}
            </p>
          </div>
          <code className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
            core.chat → core.devstudio
          </code>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {CORE_PLUGINS.map((cp) => (
            <div
              key={cp.id}
              className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-4 py-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="truncate text-[14.5px] font-semibold text-[var(--tone-ink)]">
                  {isZh ? cp.name["zh-CN"] : cp.name.en}
                </h3>
                <code className="shrink-0 font-mono text-[12px] text-[var(--tone-ink-muted)]">
                  {cp.id}
                </code>
              </div>
              <p className="mt-1 line-clamp-2 text-[13px] leading-[1.55] text-[var(--tone-ink-secondary)]">
                {isZh ? cp.description["zh-CN"] : cp.description.en}
              </p>
            </div>
          ))}
        </div>
      </section>

      {/* Full Extensions Catalog */}
      <section
        aria-label={isZh ? "筛选与搜索" : "Filter and search"}
        className="mt-10 border-y border-[var(--tone-border-subtle)] py-4"
      >
        <div className="flex flex-col gap-3.5 md:flex-row md:items-center md:justify-between">
          <ToneSegmentedControl
            variant="track"
            size="md"
            ariaLabel={isZh ? "按分类筛选" : "Filter by category"}
            options={speciesOptions}
            value={speciesFilter}
            onChange={setSpeciesFilter}
          />

          <div className="relative w-full md:w-[260px]">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--tone-ink-faint)]"
              strokeWidth={1.6}
            />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Escape") {
                  if (query) {
                    e.preventDefault();
                    setQuery("");
                  } else {
                    searchInputRef.current?.blur();
                  }
                }
              }}
              placeholder={isZh ? "搜索" : "Search"}
              aria-label={isZh ? "搜索扩展" : "Search extensions"}
              className="tone-focus tone-color-transition h-[var(--tone-control-h-md)] w-full rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] pr-9 pl-9 text-[16px] text-[var(--tone-ink)] shadow-[var(--tone-input-trough)] placeholder:text-[var(--tone-ink-faint)] hover:border-[var(--tone-border-strong)] sm:text-[14px]"
            />
            {query.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  searchInputRef.current?.focus();
                }}
                aria-label={isZh ? "清空搜索" : "Clear search"}
                className="tone-focus tone-color-transition tone-touch-target absolute top-1/2 right-1.5 inline-flex h-7 w-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.7} />
              </button>
            )}
          </div>
        </div>
      </section>

      {filteredEntries.length === 0 ? (
        <section
          aria-live="polite"
          className="mt-8 flex flex-col items-center justify-center rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-6 py-16 text-center"
        >
          <p className="text-[15.5px] font-medium text-[var(--tone-ink)]">
            {isZh ? "无匹配结果" : "No matches"}
          </p>
          <ToneButton variant="secondary" size="sm" onClick={resetFilters} className="mt-4">
            {isZh ? "重置筛选" : "Reset"}
          </ToneButton>
        </section>
      ) : (
        <section
          aria-label={isZh ? "扩展列表" : "Extensions list"}
          className="mt-8 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3"
        >
          {filteredEntries.map((entry) => {
            const detailPath = `/extensions/${entry.slug}`;

            return (
              <a
                key={entry.slug}
                href={detailPath}
                onClick={(e) => handleInternalLinkClick(e, detailPath, onNavigate)}
                className="tone-card tone-pressable tone-press-card tone-focus group flex min-w-0 items-center gap-3.5 overflow-hidden p-4 hover:border-[var(--tone-border-strong)]"
              >
                <ExtensionIcon slug={entry.slug} species={entry.species} size="md" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h2 className="truncate text-[15px] leading-[1.3] font-semibold text-[var(--tone-ink)]">
                      {getExtensionTitle(entry, locale)}
                    </h2>
                    {entry.status !== "published" && (
                      <span className="shrink-0 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 text-[12px] leading-none font-medium text-[var(--tone-ink-muted)]">
                        {isZh ? "即将发布" : "Soon"}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 truncate text-[13.5px] text-[var(--tone-ink-secondary)]">
                    {getExtensionSummary(entry, locale)}
                  </p>
                </div>
              </a>
            );
          })}
        </section>
      )}
    </div>
  );
}
