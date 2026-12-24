import {
  ChevronRight,
  Clock,
  Database,
  Layers,
  Package,
  SlidersHorizontal,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSkeleton } from "@/components/ui/skeleton";
import {
  apiFitout,
  type FitoutBundle,
  type FitoutEffectiveConfig,
  type FitoutRelease,
  resolveStorageIsolation,
} from "@/lib/api-fitout";
import { isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { SpaceSummary } from "@/types";

import { type FitoutI18nKey, formatFitoutText, formatFitoutTimestamp } from "./fitout-i18n";
import { FitoutImportPanel } from "./FitoutImportPanel";
import { FitoutOverlayInspector } from "./FitoutOverlayInspector";
import { FitoutReleaseTimeline } from "./FitoutReleaseTimeline";

const ORG_SCOPE_VALUE = "__org__";

type DetailSection = "overlay" | "releases";

export interface FitoutCenterTabProps {
  spaces?: SpaceSummary[];
  refreshTick?: number;
  canManage?: boolean;
}

export function FitoutCenterTab({
  spaces,
  refreshTick = 0,
  canManage = false,
}: FitoutCenterTabProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tf = useCallback(
    (key: FitoutI18nKey, vars?: Record<string, string | number>) =>
      formatFitoutText(locale, key, vars),
    [locale],
  );

  const [bundles, setBundles] = useState<FitoutBundle[]>([]);
  const [overlaySummaries, setOverlaySummaries] = useState<
    Record<string, { active: boolean; count: number }>
  >({});
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [showImport, setShowImport] = useState(false);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<DetailSection>("overlay");
  const [spaceScope, setSpaceScope] = useState<string>(ORG_SCOPE_VALUE);

  const [effective, setEffective] = useState<FitoutEffectiveConfig | null>(null);
  const [loadingEffective, setLoadingEffective] = useState(false);
  const [effectiveError, setEffectiveError] = useState<string | null>(null);

  const [releases, setReleases] = useState<FitoutRelease[]>([]);
  const [loadingReleases, setLoadingReleases] = useState(false);
  const [releasesError, setReleasesError] = useState<string | null>(null);

  const [reloadNonce, setReloadNonce] = useState(0);

  const activeSpaceId = spaceScope === ORG_SCOPE_VALUE ? undefined : spaceScope;

  // Load installed bundles + lightweight org-level overlay badges
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    void (async () => {
      await Promise.resolve();
      if (!active) return;
      setLoadingList(true);
      setListError(null);
      try {
        const items = await apiFitout.listFitouts({ signal: controller.signal });
        if (!active) return;
        setBundles(items);
        setSelectedSlug((prev) => {
          if (prev && items.some((b) => b.slug === prev)) return prev;
          return items[0]?.slug ?? null;
        });

        const settled = await Promise.allSettled(
          items.map((b) =>
            apiFitout.getFitoutEffective(b.slug, undefined, { signal: controller.signal }),
          ),
        );
        if (!active) return;
        const summaryMap: Record<string, { active: boolean; count: number }> = {};
        settled.forEach((res, idx) => {
          const slug = items[idx]?.slug;
          if (!slug) return;
          if (res.status === "fulfilled") {
            summaryMap[slug] = {
              active: res.value.overlay_active,
              count: res.value.overridden_keys.length,
            };
          }
        });
        setOverlaySummaries(summaryMap);
      } catch (err) {
        if (!active || isAbortError(err)) return;
        setListError(formatHumanError(err, t, "settings.loadFailed").message);
      } finally {
        if (active) setLoadingList(false);
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [refreshTick, reloadNonce, t]);

  // Load selected bundle's effective config (for current scope)
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    void (async () => {
      await Promise.resolve();
      if (!active) return;
      if (!selectedSlug) {
        setEffective(null);
        setEffectiveError(null);
        setLoadingEffective(false);
        return;
      }
      setLoadingEffective(true);
      setEffectiveError(null);
      try {
        const res = await apiFitout.getFitoutEffective(selectedSlug, activeSpaceId, {
          signal: controller.signal,
        });
        if (!active) return;
        setEffective(res);
        if (!activeSpaceId) {
          setOverlaySummaries((prev) => ({
            ...prev,
            [selectedSlug]: {
              active: res.overlay_active,
              count: res.overridden_keys.length,
            },
          }));
        }
      } catch (err) {
        if (!active || isAbortError(err)) return;
        setEffectiveError(
          formatHumanError(err, t, "settings.loadFailed").message ||
            tf("fitout.overlay.loadFailed"),
        );
      } finally {
        if (active) setLoadingEffective(false);
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedSlug, activeSpaceId, refreshTick, reloadNonce, t, tf]);

  // Load selected bundle's immutable release history
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    void (async () => {
      await Promise.resolve();
      if (!active) return;
      if (!selectedSlug) {
        setReleases([]);
        setReleasesError(null);
        setLoadingReleases(false);
        return;
      }
      setLoadingReleases(true);
      setReleasesError(null);
      try {
        const items = await apiFitout.listFitoutReleases(selectedSlug, {
          signal: controller.signal,
        });
        if (!active) return;
        setReleases(items);
      } catch (err) {
        if (!active || isAbortError(err)) return;
        setReleasesError(
          formatHumanError(err, t, "settings.loadFailed").message ||
            tf("fitout.releases.loadFailed"),
        );
      } finally {
        if (active) setLoadingReleases(false);
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedSlug, refreshTick, reloadNonce, t, tf]);

  const selectedBundle = useMemo(
    () => bundles.find((b) => b.slug === selectedSlug) ?? null,
    [bundles, selectedSlug],
  );

  const detailOptions = useMemo<ReadonlyArray<ToneSegmentedOption<DetailSection>>>(
    () => [
      { value: "overlay", label: tf("fitout.detail.overlayTab") },
      {
        value: "releases",
        label:
          releases.length > 0
            ? `${tf("fitout.detail.releasesTab")} (${releases.length})`
            : tf("fitout.detail.releasesTab"),
      },
    ],
    [releases.length, tf],
  );

  const triggerReload = useCallback((focusSlug?: string) => {
    if (focusSlug) setSelectedSlug(focusSlug);
    setReloadNonce((n) => n + 1);
  }, []);

  return (
    <div className="min-w-0 space-y-6">
      {/* Section 1: Installed Fit-Out Bundles (L0 Overview) */}
      <ToneSettingsSection
        title={tf("fitout.tab.title")}
        hint={tf("fitout.tab.subtitle")}
        status={
          bundles.length > 0 ? (
            <ToneBadge tone="neutral">
              {tf("fitout.installed.count", { count: bundles.length })}
            </ToneBadge>
          ) : undefined
        }
        action={
          canManage ? (
            <ToneButton
              variant={showImport ? "secondary" : "primary"}
              size="sm"
              onClick={() => setShowImport((prev) => !prev)}
            >
              <Upload className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {showImport ? tf("fitout.action.hideImport") : tf("fitout.action.import")}
            </ToneButton>
          ) : undefined
        }
      >
        <div className="space-y-4">
          {listError && (
            <ToneAlert
              tone="destructive"
              title={tf("fitout.installed.title")}
              dismissible
              onDismiss={() => setListError(null)}
              locale={toneLocale}
            >
              {listError}
            </ToneAlert>
          )}

          {loadingList ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <ToneSkeleton variant="text" className="h-28 w-full" />
              <ToneSkeleton variant="text" className="h-28 w-full" />
            </div>
          ) : bundles.length === 0 ? (
            <ToneEmptyState
              icon={
                <Package className="h-5 w-5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              }
              title={tf("fitout.installed.emptyTitle")}
              description={tf("fitout.installed.emptyDesc")}
              action={
                canManage && !showImport ? (
                  <ToneButton variant="primary" size="sm" onClick={() => setShowImport(true)}>
                    <Upload
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {tf("fitout.installed.emptyAction")}
                  </ToneButton>
                ) : undefined
              }
            />
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {bundles.map((bundle) => {
                const isSelected = bundle.slug === selectedSlug;
                const isolation = resolveStorageIsolation(bundle.schema_name);
                const overlayInfo = overlaySummaries[bundle.slug];
                return (
                  <button
                    key={bundle.slug}
                    type="button"
                    onClick={() => setSelectedSlug(bundle.slug)}
                    className="tone-focus block w-full cursor-pointer text-start"
                  >
                    <ToneCard
                      className={`h-full space-y-2.5 p-4 transition-colors duration-[var(--tone-dur-micro)] ${
                        isSelected
                          ? "border-[var(--tone-accent)] bg-[var(--tone-bg-surface)]"
                          : "hover:border-[var(--tone-border-strong)]"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                            {bundle.display_name || bundle.slug}
                          </div>
                          <div className="truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            {bundle.slug}
                          </div>
                        </div>
                        <ToneBadge tone={isSelected ? "accent" : "neutral"} className="font-mono">
                          {bundle.version}
                        </ToneBadge>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <ToneBadge
                          tone="neutral"
                          icon={<Database strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
                        >
                          {isolation.isolated && isolation.schemaName
                            ? isolation.schemaName
                            : tf("fitout.card.isolation.shared")}
                        </ToneBadge>
                        {overlayInfo && (
                          <ToneBadge
                            tone={overlayInfo.active ? "accent" : "neutral"}
                            icon={
                              overlayInfo.active ? (
                                <SlidersHorizontal
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ) : null
                            }
                          >
                            {overlayInfo.active
                              ? tf("fitout.card.overlay.active", { count: overlayInfo.count })
                              : tf("fitout.card.overlay.clean")}
                          </ToneBadge>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2 pt-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        <span className="inline-flex items-center gap-1">
                          <Clock
                            className="h-3 w-3 shrink-0"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {tf("fitout.card.updatedAt", {
                            time: formatFitoutTimestamp(bundle.updated_at, isZh),
                          })}
                        </span>
                        <span className="inline-flex items-center gap-0.5 font-medium text-[var(--tone-ink-secondary)]">
                          {isSelected ? tf("fitout.card.selected") : tf("fitout.card.inspect")}
                          <ChevronRight
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </span>
                      </div>
                    </ToneCard>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </ToneSettingsSection>

      {/* Section 2: Collapsible .fdbpkg Archive Import & Dry-Run Panel */}
      {canManage && showImport && (
        <FitoutImportPanel
          spaces={spaces}
          onApplied={(res) => {
            setShowImport(false);
            triggerReload(res.bundle?.slug || res.spec.slug);
          }}
        />
      )}

      {/* Section 3: Selected Bundle L1 Inspector (Overlay & Release History) */}
      {selectedBundle && (
        <ToneSettingsSection
          title={selectedBundle.display_name || selectedBundle.slug}
          hint={tf("fitout.card.version", { version: selectedBundle.version })}
          status={
            <ToneBadge
              tone="neutral"
              icon={<Layers strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
            >
              {selectedBundle.schema_name || tf("fitout.card.isolation.shared")}
            </ToneBadge>
          }
          bordered
        >
          <div className="space-y-4">
            <ToneSegmentedControl
              size="sm"
              options={detailOptions}
              value={detailTab}
              onChange={setDetailTab}
              aria-label={selectedBundle.display_name || selectedBundle.slug}
            />

            {detailTab === "overlay" ? (
              <FitoutOverlayInspector
                key={selectedBundle.slug}
                bundle={selectedBundle}
                effective={effective}
                loading={loadingEffective}
                error={effectiveError}
                spaces={spaces}
                spaceScope={spaceScope}
                onSpaceScopeChange={setSpaceScope}
                canManage={canManage}
                onOverlayChanged={(nextEff) => {
                  setEffective(nextEff);
                  if (!activeSpaceId) {
                    setOverlaySummaries((prev) => ({
                      ...prev,
                      [selectedBundle.slug]: {
                        active: nextEff.overlay_active,
                        count: nextEff.overridden_keys.length,
                      },
                    }));
                  }
                }}
                onUninstalled={() => {
                  setSelectedSlug(null);
                  triggerReload();
                }}
              />
            ) : (
              <FitoutReleaseTimeline
                key={selectedBundle.slug}
                slug={selectedBundle.slug}
                spaceId={activeSpaceId}
                releases={releases}
                loading={loadingReleases}
                error={releasesError}
                canManage={canManage}
                onRolledBack={() => triggerReload(selectedBundle.slug)}
              />
            )}
          </div>
        </ToneSettingsSection>
      )}
    </div>
  );
}

export default FitoutCenterTab;
