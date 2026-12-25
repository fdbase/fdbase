import { ArrowRight, Check, EyeOff, FilePlus2, ShieldAlert } from "lucide-react";
import { useEffect, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneKpiCard } from "@/components/ui/kpi-card";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import {
  apiKbLiving,
  type KBGapsListResponse,
  type KBHealthResponse,
  type KBKnowledgeGap,
} from "@/lib/api-kb-living";
import { ApiError, isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { formatHealthSecurityAlertReason } from "./living-kb-p1-utils";

const GAP_PAGE_SIZE = 20;

export interface KbHealthPanelProps {
  open: boolean;
  spaceSlug: string;
  onClose: () => void;
  onOpenDocument: (relPath: string) => void;
  onCreateHandbookForGap?: (gap: KBKnowledgeGap) => void;
}

export function KbHealthPanel({
  open,
  spaceSlug,
  onClose,
  onOpenDocument,
  onCreateHandbookForGap,
}: KbHealthPanelProps) {
  const { t, toneLocale } = useI18n();
  const [fetchState, setFetchState] = useState<{
    key: string;
    health: KBHealthResponse | null;
    gaps: KBGapsListResponse | null;
    canViewGaps: boolean;
    gapsError: string | null;
    error: string | null;
  }>({
    key: "",
    health: null,
    gaps: null,
    canViewGaps: false,
    gapsError: null,
    error: null,
  });
  const [busyGapId, setBusyGapId] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [gapLimit, setGapLimit] = useState(GAP_PAGE_SIZE);
  const [visibleGapCount, setVisibleGapCount] = useState(GAP_PAGE_SIZE);
  const [draftingGapId, setDraftingGapId] = useState<string | null>(null);
  const [draftContent, setDraftContent] = useState("");
  const [submittingDraft, setSubmittingDraft] = useState(false);

  const [prevSpaceSlug, setPrevSpaceSlug] = useState(spaceSlug);
  if (prevSpaceSlug !== spaceSlug) {
    setPrevSpaceSlug(spaceSlug);
    setGapLimit(GAP_PAGE_SIZE);
    setVisibleGapCount(GAP_PAGE_SIZE);
    setDraftingGapId(null);
    setDraftContent("");
  }

  const requestKey = open && spaceSlug ? `${spaceSlug}:${gapLimit}:${reloadTick}` : "";
  const isSameSpace = fetchState.key.startsWith(`${spaceSlug}:`);
  const health = isSameSpace ? fetchState.health : null;
  const gaps = isSameSpace ? fetchState.gaps : null;
  const canViewGaps = isSameSpace ? fetchState.canViewGaps : false;
  const gapsError = isSameSpace ? fetchState.gapsError : null;
  const loading = Boolean(requestKey) && fetchState.key !== requestKey;
  const error = fetchState.key === requestKey ? fetchState.error : null;

  useEffect(() => {
    if (!requestKey || !spaceSlug) return;
    let active = true;
    const ctrl = new AbortController();

    const load = async () => {
      try {
        const [healthRes, gapsOutcome] = await Promise.all([
          apiKbLiving.getSpaceHealth(spaceSlug, undefined, { signal: ctrl.signal }),
          apiKbLiving
            .listKnowledgeGaps(
              spaceSlug,
              { status: "open", limit: gapLimit },
              { signal: ctrl.signal },
            )
            .then((value) => ({ ok: true as const, value }))
            .catch((err: unknown) => ({ ok: false as const, err })),
        ]);
        if (!active) return;
        const forbidden =
          !gapsOutcome.ok &&
          gapsOutcome.err instanceof ApiError &&
          (gapsOutcome.err.status === 403 || gapsOutcome.err.code === "FORBIDDEN");
        const nextGapsError =
          !gapsOutcome.ok && !forbidden && !isAbortError(gapsOutcome.err)
            ? formatHumanError(gapsOutcome.err, t, "kbLiving.health.gapsLoadFailed").message
            : null;
        setFetchState({
          key: requestKey,
          health: healthRes,
          gaps: gapsOutcome.ok ? gapsOutcome.value : null,
          canViewGaps: gapsOutcome.ok || !forbidden,
          gapsError: nextGapsError,
          error: null,
        });
      } catch (err) {
        if (!active || isAbortError(err)) return;
        setFetchState((prev) => ({
          ...prev,
          key: requestKey,
          error: formatHumanError(err, t, "kbLiving.health.loadFailed").message,
        }));
      }
    };

    void load();
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [gapLimit, requestKey, spaceSlug, t]);

  const handleUpdateGap = async (gapId: string, status: "resolved" | "dismissed") => {
    if (busyGapId) return;
    setBusyGapId(gapId);
    try {
      await apiKbLiving.patchKnowledgeGap(spaceSlug, gapId, { status });
      setFetchState((prev) => ({
        ...prev,
        gaps: prev.gaps
          ? { ...prev.gaps, items: prev.gaps.items.filter((item) => item.id !== gapId) }
          : prev.gaps,
        health: prev.health
          ? { ...prev.health, open_gaps_count: Math.max(0, prev.health.open_gaps_count - 1) }
          : prev.health,
      }));
      if (draftingGapId === gapId) {
        setDraftingGapId(null);
        setDraftContent("");
      }
      toneToast.success(t("kbLiving.health.gapsUpdated"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "kbLiving.health.gapsUpdateFailed").message);
    } finally {
      setBusyGapId(null);
    }
  };

  const handleDraftGapClick = (gap: KBKnowledgeGap) => {
    if (onCreateHandbookForGap) {
      onCreateHandbookForGap(gap);
      onClose();
      return;
    }
    if (draftingGapId === gap.id) {
      setDraftingGapId(null);
      setDraftContent("");
    } else {
      setDraftingGapId(gap.id);
      setDraftContent(`# ${gap.sample_query}\n\n`);
    }
  };

  const handleSubmitGapDraft = async (gap: KBKnowledgeGap) => {
    const trimmed = draftContent.trim();
    if (!trimmed || submittingDraft) return;
    setSubmittingDraft(true);
    try {
      await apiKbLiving.captureToKb(spaceSlug, {
        title: gap.sample_query,
        content: trimmed,
        rationale: t("kbLiving.health.gapsDraftAction"),
      });
      setDraftingGapId(null);
      setDraftContent("");
      toneToast.success(t("kbLiving.health.gapsDraftSuccess"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "kbLiving.capture.failed").message);
    } finally {
      setSubmittingDraft(false);
    }
  };

  const handleLoadMoreGaps = () => {
    const nextVisible = visibleGapCount + GAP_PAGE_SIZE;
    setVisibleGapCount(nextVisible);
    if (gaps && gaps.items.length < nextVisible) {
      setGapLimit((n) => n + GAP_PAGE_SIZE);
    }
  };

  const needsReviewTotal = health ? health.review_due_count + health.review_overdue_count : 0;
  const visibleGaps = gaps ? gaps.items.slice(0, visibleGapCount) : [];
  const hasMoreGaps = Boolean(
    gaps &&
    (gaps.items.length > visibleGapCount ||
      (gaps.items.length >= gapLimit && (health?.open_gaps_count ?? 0) > gaps.items.length)),
  );

  return (
    <ToneSheet
      open={open}
      onClose={onClose}
      side="right"
      title={t("kbLiving.health.title")}
      description={t("kbLiving.health.desc")}
      locale={toneLocale}
    >
      {loading && !health ? (
        <div className="space-y-3 py-2" data-slot="kb-health-loading">
          <div className="grid grid-cols-2 gap-2.5">
            <ToneSkeleton className="h-20 w-full" rounded="md" />
            <ToneSkeleton className="h-20 w-full" rounded="md" />
          </div>
          <ToneSkeleton variant="text" lines={5} />
        </div>
      ) : error && !health ? (
        <ToneAlert
          tone="destructive"
          title={t("kbLiving.health.loadFailed")}
          action={
            <ToneButton variant="secondary" size="xs" onClick={() => setReloadTick((n) => n + 1)}>
              {t("common.refresh")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      ) : health ? (
        <div data-slot="kb-health-content" className="space-y-6">
          <div className="grid grid-cols-2 gap-2.5">
            <ToneKpiCard
              variant="subtle"
              label={t("kbLiving.health.freshness")}
              value={health.freshness_rate}
              suffix="%"
              animateNumber={false}
              locale={toneLocale}
            />
            <ToneKpiCard
              variant="subtle"
              label={t("kbLiving.health.published")}
              value={health.published_docs}
              suffix={` / ${health.total_docs}`}
              animateNumber={false}
              locale={toneLocale}
            />
            <ToneKpiCard
              variant="subtle"
              label={t("kbLiving.health.needsReview")}
              value={needsReviewTotal}
              animateNumber={false}
              locale={toneLocale}
            />
            {canViewGaps && (
              <ToneKpiCard
                variant="subtle"
                label={t("kbLiving.health.openGaps")}
                value={health.open_gaps_count}
                animateNumber={false}
                locale={toneLocale}
              />
            )}
          </div>

          {health.security_alerts && health.security_alerts.length > 0 && (
            <section className="space-y-2.5" data-slot="kb-health-security-alerts">
              <div className="flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-danger-ink)]">
                <ShieldAlert
                  className="h-4 w-4 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <h3>{t("kbLiving.health.securityAlertsTitle")}</h3>
              </div>
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("kbLiving.health.securityAlertsDesc")}
              </p>
              <div className="divide-y divide-[var(--tone-border-subtle)] rounded-[var(--tone-radius-md)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)]/40">
                {health.security_alerts.map((alertItem) => (
                  <button
                    key={alertItem.file_id || alertItem.rel_path}
                    type="button"
                    onClick={() => {
                      onOpenDocument(alertItem.rel_path);
                      onClose();
                    }}
                    className="tone-focus group flex w-full cursor-pointer items-center justify-between gap-2.5 px-3 py-2.5 text-left transition-colors duration-150 hover:bg-[var(--tone-bg-hover)]"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                        {alertItem.name.replace(/\.(md|markdown)$/i, "") || alertItem.name}
                      </div>
                      <div className="truncate text-[length:var(--tone-text-xs)] text-[var(--tone-danger-ink)]">
                        {formatHealthSecurityAlertReason(alertItem.reason, t, toneLocale)}
                      </div>
                    </div>
                    <ArrowRight
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-faint)] transition-colors duration-150 group-hover:text-[var(--tone-ink)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </button>
                ))}
              </div>
            </section>
          )}

          <section className="space-y-2.5">
            <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {t("kbLiving.health.attentionTitle")}
            </h3>
            {health.attention_docs.length === 0 ? (
              <p className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-2.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("kbLiving.health.attentionEmpty")}
              </p>
            ) : (
              <div className="divide-y divide-[var(--tone-border-subtle)] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
                {health.attention_docs.map((doc) => (
                  <button
                    key={doc.file_id || doc.rel_path}
                    type="button"
                    onClick={() => {
                      onOpenDocument(doc.rel_path);
                      onClose();
                    }}
                    className="tone-focus group flex w-full cursor-pointer items-center justify-between gap-2.5 px-3 py-2.5 text-left transition-colors duration-150 hover:bg-[var(--tone-bg-hover)]"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                        {doc.name.replace(/\.(md|markdown)$/i, "") || doc.name}
                      </div>
                      <ToneBadge
                        tone={doc.review_state === "overdue" ? "destructive" : "warning"}
                        size="sm"
                      >
                        {doc.review_state === "overdue"
                          ? t("kbLiving.health.overdueBadge")
                          : t("kbLiving.health.dueSoonBadge")}
                      </ToneBadge>
                    </div>
                    <ArrowRight
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-faint)] transition-colors duration-150 group-hover:text-[var(--tone-ink)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </button>
                ))}
              </div>
            )}
          </section>

          {canViewGaps && (gaps || gapsError) && (
            <section className="space-y-2.5" data-slot="kb-health-gaps">
              <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                {t("kbLiving.health.gapsTitle")}
              </h3>
              {gapsError ? (
                <ToneAlert
                  tone="destructive"
                  title={t("kbLiving.health.gapsLoadFailed")}
                  data-slot="kb-health-gaps-error"
                  action={
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      onClick={() => setReloadTick((n) => n + 1)}
                    >
                      {t("common.refresh")}
                    </ToneButton>
                  }
                >
                  {gapsError}
                </ToneAlert>
              ) : gaps && gaps.items.length === 0 ? (
                <p className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-2.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {t("kbLiving.health.gapsEmpty")}
                </p>
              ) : gaps ? (
                <div className="space-y-2">
                  {visibleGaps.map((gap) => (
                    <div
                      key={gap.id}
                      className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-2.5"
                    >
                      <div className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                        {gap.sample_query}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-3 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          <span className="tone-tabular">
                            {t("kbLiving.health.gapsAskCount", { count: gap.unique_askers })}
                          </span>
                          <span className="tone-tabular">
                            {t("kbLiving.health.gapsHitCount", { count: gap.hit_count })}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ToneButton
                            variant="secondary"
                            size="xs"
                            disabled={busyGapId !== null}
                            onClick={() => handleDraftGapClick(gap)}
                          >
                            <FilePlus2
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {t("kbLiving.health.gapsDraftAction")}
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            loading={busyGapId === gap.id}
                            disabled={busyGapId !== null}
                            onClick={() => void handleUpdateGap(gap.id, "resolved")}
                          >
                            <Check
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {t("kbLiving.health.gapsResolve")}
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            disabled={busyGapId !== null}
                            onClick={() => void handleUpdateGap(gap.id, "dismissed")}
                          >
                            <EyeOff
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {t("kbLiving.health.gapsDismiss")}
                          </ToneButton>
                        </div>
                      </div>
                      {draftingGapId === gap.id && (
                        <div
                          data-slot="kb-health-gap-draft"
                          className="space-y-2 border-t border-[var(--tone-border-subtle)] pt-2"
                        >
                          <ToneTextarea
                            rows={4}
                            disabled={submittingDraft}
                            value={draftContent}
                            placeholder={t("kbLiving.health.gapsDraftPlaceholder")}
                            onChange={(e) => setDraftContent(e.target.value)}
                          />
                          <div className="flex items-center justify-end gap-1.5">
                            <ToneButton
                              variant="ghost"
                              size="xs"
                              disabled={submittingDraft}
                              onClick={() => {
                                setDraftingGapId(null);
                                setDraftContent("");
                              }}
                            >
                              {t("common.cancel")}
                            </ToneButton>
                            <ToneButton
                              variant="primary"
                              size="xs"
                              loading={submittingDraft}
                              disabled={!draftContent.trim()}
                              onClick={() => void handleSubmitGapDraft(gap)}
                            >
                              {t("kbLiving.health.gapsDraftSubmit")}
                            </ToneButton>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                  {hasMoreGaps && (
                    <ToneButton
                      type="button"
                      variant="secondary"
                      size="xs"
                      loading={loading}
                      data-slot="kb-health-gaps-load-more"
                      onClick={handleLoadMoreGaps}
                      className="w-full"
                    >
                      {t("kbLiving.health.gapsLoadMore")}
                    </ToneButton>
                  )}
                </div>
              ) : null}
              {gaps && gaps.suppressed_count > 0 && (
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {t("kbLiving.health.gapsSuppressedHint", { count: gaps.suppressed_count })}
                </p>
              )}
            </section>
          )}
        </div>
      ) : null}
    </ToneSheet>
  );
}
