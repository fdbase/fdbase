import { CircleDot, ExternalLink, Mic, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneCitationChip } from "@/components/tone/citation-chip";
import { ToneSourcesBar, type ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneTabs, type ToneTabItem } from "@/components/ui/tabs";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { SearchRadarIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { createAbortRegistry } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { type FdbNavigateHandler, buildFdbUri, formatFdbUriLabel } from "@/lib/navigation";
import { shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type { SearchHit } from "@/types";
import {
  formatHitAnchorUri,
  parseRelPathFromHit,
  resolveHitSourceKind,
  sourceKindLabelKey,
  sourceKindTone,
} from "./space-utils";

type SearchSourceFilter = "all" | "file" | "code" | "issue" | "meeting" | "table";

function formatSearchLocation(rawPath: string | null | undefined, topicHome: string): string {
  if (!rawPath) return "";
  const clean = rawPath.replace(/^\/+/, "");
  if (!clean) return "";
  if (clean.toLowerCase() === "readme.md") return topicHome;
  if (clean.toLowerCase().endsWith("/readme.md")) {
    return `${clean.slice(0, -"/readme.md".length)} / ${topicHome}`;
  }
  return clean;
}

function formatHitTitle(
  hit: SearchHit,
  targetPath: string | null,
  fallback: string,
  topicHome: string,
): string {
  if (hit.title && !hit.title.trim().toLowerCase().startsWith("fdb://")) {
    return hit.title.toLowerCase() === "readme.md" ? topicHome : hit.title;
  }
  if (targetPath) return formatSearchLocation(targetPath, topicHome);
  if (hit.source_uri) {
    return hit.source_uri.trim().toLowerCase().startsWith("fdb://")
      ? formatFdbUriLabel(hit.source_uri)
      : hit.source_uri;
  }
  return fallback;
}

interface SpacesSearchBarProps {
  spaceSlug: string;
  onOpenFileRelPath: (relPath: string) => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function SpacesSearchBar({
  spaceSlug,
  onOpenFileRelPath,
  onNavigateUri,
}: SpacesSearchBarProps) {
  const { toneLocale, t } = useI18n();
  const shellCaps = useShellCapabilities();
  const gitEnabled = shellCaps.isExtensionEnabled("mod-git-kb", [
    "ext-git-kb",
    "ext-git",
    "git-kb",
    "gitkb",
  ]);
  const projectsEnabled = shellCaps.isExtensionEnabled("mod-projects", [
    "ext-projects",
    "projects",
  ]);
  const meetingsEnabled = shellCaps.isExtensionEnabled("mod-meetings", [
    "ext-meetings",
    "meetings",
  ]);
  const tablesEnabled = shellCaps.isNavEnabled("tables");

  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchHit[] | null>(null);
  const [filter, setFilter] = useState<SearchSourceFilter>("all");
  const [error, setError] = useState<string | null>(null);
  const [abortRegistry] = useState(() => createAbortRegistry());
  const searchSeqRef = useRef(0);
  const [prevSpaceSlug, setPrevSpaceSlug] = useState(spaceSlug);
  if (prevSpaceSlug !== spaceSlug) {
    setPrevSpaceSlug(spaceSlug);
    setResults(null);
    setError(null);
    setSearching(false);
  }

  useEffect(() => {
    return () => {
      searchSeqRef.current += 1;
      abortRegistry.abortAll();
    };
  }, [abortRegistry, spaceSlug]);

  const topicHomeLabel = t("kbLiving.topicHome");

  const filterTabItems = useMemo<ReadonlyArray<ToneTabItem<SearchSourceFilter>>>(() => {
    const items: Array<ToneTabItem<SearchSourceFilter>> = [
      { value: "all", label: t("vault.sourceFilter.all") },
      { value: "file", label: t("vault.sourceKind.file") },
    ];
    if (gitEnabled) items.push({ value: "code", label: t("vault.sourceKind.code") });
    if (projectsEnabled) items.push({ value: "issue", label: t("vault.sourceKind.issue") });
    if (meetingsEnabled) items.push({ value: "meeting", label: t("vault.sourceKind.meeting") });
    if (tablesEnabled) items.push({ value: "table", label: t("nav.tables") });
    return items;
  }, [gitEnabled, meetingsEnabled, projectsEnabled, t, tablesEnabled]);

  const activeFilter: SearchSourceFilter = filterTabItems.some((item) => item.value === filter)
    ? filter
    : "all";

  const filtered = useMemo(() => {
    if (!results) return null;
    if (activeFilter === "all") return results;
    return results.filter((hit) => resolveHitSourceKind(hit) === activeFilter);
  }, [activeFilter, results]);

  const citationSources = useMemo<ReadonlyArray<ToneCitationSource>>(() => {
    if (!filtered || filtered.length === 0) return [];
    return filtered.map((hit, idx) => {
      const sourceKind = resolveHitSourceKind(hit);
      const targetPath = parseRelPathFromHit(hit);
      const anchorUri = formatHitAnchorUri(hit);
      return {
        id: hit.id ?? hit.chunk_id ?? `${hit.source_uri ?? "hit"}-${idx}`,
        index: idx + 1,
        title: formatHitTitle(hit, targetPath, `#${idx + 1}`, topicHomeLabel),
        domain: t(sourceKindLabelKey(sourceKind)),
        url: anchorUri || undefined,
        excerpt: (
          hit.snippet ||
          hit.content ||
          formatSearchLocation(targetPath, topicHomeLabel) ||
          ""
        ).trim(),
        confidence:
          typeof hit.score === "number" && Number.isFinite(hit.score) && hit.score <= 1
            ? hit.score
            : undefined,
      };
    });
  }, [filtered, t, topicHomeLabel]);

  async function runSearch() {
    const q = query.trim();
    if (!q) return;
    const signal = abortRegistry.next("search");
    const reqSeq = ++searchSeqRef.current;
    setSearching(true);
    setError(null);
    try {
      const hits = await api.searchSpaceKB(spaceSlug, q, 12, { signal });
      if (signal.aborted || reqSeq !== searchSeqRef.current) return;
      setResults(hits);
    } catch (err) {
      if (isAbortError(err) || signal.aborted || reqSeq !== searchSeqRef.current) return;
      setError(formatHumanError(err, t, "vault.searchFailed").message);
      setResults([]);
    } finally {
      if (reqSeq === searchSeqRef.current) {
        setSearching(false);
      }
    }
  }

  function clearSearch() {
    searchSeqRef.current += 1;
    abortRegistry.abort("search");
    setSearching(false);
    setQuery("");
    setResults(null);
    setError(null);
    setFilter("all");
  }

  function handleOpenHit(hit: SearchHit) {
    const kind = resolveHitSourceKind(hit);
    const targetPath = parseRelPathFromHit(hit);
    if (kind === "file" && targetPath) {
      onOpenFileRelPath(targetPath);
      return;
    }
    const anchorUri = formatHitAnchorUri(hit);
    if (onNavigateUri && anchorUri.startsWith("fdb://")) {
      onNavigateUri(anchorUri);
      return;
    }
    if (onNavigateUri && targetPath) {
      onNavigateUri(buildFdbUri({ spaceSlug, kind: "file", target: targetPath }));
      return;
    }
    if (targetPath) {
      onOpenFileRelPath(targetPath);
    }
  }

  return (
    <div className="min-w-0 max-w-full space-y-3">
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
        <ToneInputGroup size="sm" className="min-w-0 sm:flex-1">
          <ToneInputGroupAddon align="inline-start">
            <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneInputGroupAddon>
          <ToneInput
            size="sm"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                e.preventDefault();
                void runSearch();
              } else if (e.key === "Escape" && (results !== null || query)) {
                clearSearch();
              }
            }}
            placeholder={t("vault.searchPlaceholder")}
            aria-label={t("vault.searchPlaceholder")}
          />
          {(query || results !== null) && (
            <ToneInputGroupAddon align="inline-end" className="bg-transparent px-1">
              <ToneButton
                variant="ghost"
                size="icon-sm"
                onClick={clearSearch}
                aria-label={t("vault.clearSearch")}
                className="h-6 w-6"
              >
                <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </ToneInputGroupAddon>
          )}
        </ToneInputGroup>
        <div className="flex shrink-0 items-center gap-2">
          <ToneButton
            variant="secondary"
            size="sm"
            className="tone-touch-target w-full sm:w-auto"
            loading={searching}
            disabled={!query.trim()}
            onClick={() => void runSearch()}
          >
            <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {searching ? t("vault.searching") : t("vault.searchAction")}
          </ToneButton>
        </div>
      </div>

      {searching && (
        <div role="status" aria-live="polite" className="px-0.5">
          <ToneThinkingShimmer text={t("vault.searching")} />
        </div>
      )}

      {error && (
        <ToneAlert
          tone="destructive"
          title={t("vault.searchFailed")}
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton
              variant="secondary"
              size="xs"
              loading={searching}
              onClick={() => void runSearch()}
            >
              {t("vault.searchAction")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {results !== null && (
        <div className="space-y-2.5">
          {citationSources.length > 0 && (
            <ToneSourcesBar
              sources={citationSources}
              locale={toneLocale}
              onSelectSource={(src) => {
                const hit = filtered?.[src.index - 1];
                if (hit) handleOpenHit(hit);
              }}
            />
          )}

          <ToneCard radius="lg" className="min-w-0 max-w-full space-y-3 p-3.5 sm:p-4">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <span className="tone-tabular text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                {t("vault.searchResultsTitle", {
                  count: filtered?.length ?? results.length,
                })}
              </span>
              {filterTabItems.length > 2 && (
                <div className="max-w-full overflow-x-auto">
                  <ToneTabs
                    aria-label={t("vault.sourceFilter.all")}
                    size="sm"
                    items={filterTabItems}
                    value={activeFilter}
                    onChange={setFilter}
                    locale={toneLocale}
                  />
                </div>
              )}
            </div>

            {!filtered || filtered.length === 0 ? (
              <ToneEmptyState
                compact
                illustration={<SearchRadarIllustration size="sm" animated />}
                title={t("vault.searchEmpty")}
              />
            ) : (
              <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                {filtered.map((hit, idx) => {
                  const targetPath = parseRelPathFromHit(hit);
                  const sourceKind = resolveHitSourceKind(hit);
                  const anchorUri = formatHitAnchorUri(hit);
                  const snippet = (hit.snippet || hit.content || "").trim();
                  const scoreText =
                    typeof hit.score === "number" && Number.isFinite(hit.score)
                      ? hit.score <= 1
                        ? `${Math.round(hit.score * 100)}%`
                        : hit.score.toFixed(2)
                      : null;
                  const canOpen = Boolean(
                    (sourceKind === "file" && targetPath) ||
                    (onNavigateUri && (anchorUri.startsWith("fdb://") || targetPath)),
                  );

                  return (
                    <div
                      key={hit.id ?? hit.chunk_id ?? `${hit.source_uri}-${idx}`}
                      className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          {citationSources[idx] && (
                            <ToneCitationChip
                              source={citationSources[idx]}
                              locale={toneLocale}
                              onSelect={() => handleOpenHit(hit)}
                            />
                          )}
                          <ToneBadge
                            tone={sourceKindTone(sourceKind)}
                            icon={
                              sourceKind === "code" ? (
                                <FileTypeIcon
                                  fileName={targetPath || hit.title || "code.ts"}
                                  size={14}
                                />
                              ) : sourceKind === "issue" ? (
                                <CircleDot
                                  className="h-3 w-3"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ) : sourceKind === "meeting" ? (
                                <Mic
                                  className="h-3 w-3"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ) : sourceKind === "table" ? (
                                <FileTypeIcon kind="fdb-table" size={14} />
                              ) : (
                                <FileTypeIcon
                                  fileName={targetPath || hit.title || "file"}
                                  size={14}
                                />
                              )
                            }
                          >
                            {t(sourceKindLabelKey(sourceKind))}
                          </ToneBadge>

                          {canOpen ? (
                            <ToneButton
                              variant="link"
                              size="xs"
                              onClick={() => handleOpenHit(hit)}
                              className="h-auto min-w-0 justify-start truncate px-0 py-0 text-left text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]"
                            >
                              <span className="truncate">
                                {formatHitTitle(hit, targetPath, `#${idx + 1}`, topicHomeLabel)}
                              </span>
                            </ToneButton>
                          ) : (
                            <span className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                              {formatHitTitle(hit, targetPath, `#${idx + 1}`, topicHomeLabel)}
                            </span>
                          )}

                          {scoreText && (
                            <span className="tone-tabular font-sans text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                              {scoreText}
                            </span>
                          )}
                        </div>

                        {snippet && (
                          <p className="tn-prose-cjk line-clamp-2 text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]">
                            {snippet}
                          </p>
                        )}

                        {targetPath && (
                          <div className="truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                            {formatSearchLocation(targetPath, topicHomeLabel)}
                          </div>
                        )}
                      </div>

                      {canOpen && (
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          className="shrink-0"
                          onClick={() => handleOpenHit(hit)}
                        >
                          <ExternalLink
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {t("vault.ext.openResult")}
                        </ToneButton>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </ToneCard>
        </div>
      )}
    </div>
  );
}
