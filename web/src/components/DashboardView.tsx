import {
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Coins,
  FileCheck2,
  Pin,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Wallet,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api, isAbortError } from "@/api";
import { ToneBreakdownBar, type ToneBreakdownSegment } from "@/components/tone/breakdown-bar";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneKpiCard } from "@/components/ui/kpi-card";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { apiOps, type DashboardWidgetItem, useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import { buildFdbUri, formatFdbUriLabel, type FdbNavigateHandler } from "@/lib/navigation";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";
import type { DualLedgerResponse, GlobalSearchHit, SpaceSummary } from "@/types";

export interface DashboardViewProps {
  spaces?: SpaceSummary[];
  baseCurrencyFallback?: string;
  onGoToApprovals?: () => void;
  onNavigateUri?: FdbNavigateHandler;
}

type PinnedMetricKey =
  | "pending_approvals"
  | "approvals_decided"
  | "documents_processed"
  | "risks_blocked"
  | "estimated_hours_saved"
  | "total_cost_cents"
  | "total_tokens"
  | "local_ratio"
  | "security_events";

type PeriodKey = "7" | "30";

interface ProportionBarRow {
  id: string;
  label: string;
  sublabel?: string;
  value: number;
  valueText: string;
  spaceSlug?: string;
}

function formatCurrencyFromCents(cents: number, currency: string, locale: string): string {
  const amount = cents / 100;
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: currency || "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${currency || "USD"} ${amount.toFixed(2)}`;
  }
}

function formatNumber(n: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale).format(n);
  } catch {
    return String(n);
  }
}

function normalizePercent(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const pct = raw <= 1 ? raw * 100 : raw;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function ProportionList({
  title,
  rows,
  valueFormatter,
  emptyTitle,
  emptyDescription,
  emptyAction,
  loading = false,
  toneLocale,
  onRowClick,
}: {
  title: string;
  rows: ReadonlyArray<ProportionBarRow>;
  valueFormatter: (value: number) => string;
  emptyTitle: string;
  emptyDescription?: string;
  emptyAction?: React.ReactNode;
  loading?: boolean;
  toneLocale: ToneLocale;
  onRowClick?: (row: ProportionBarRow) => void;
}) {
  if (loading) {
    return (
      <ToneCard className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-3">
          <ToneSkeleton className="h-3.5 w-32" />
          <ToneSkeleton className="h-3.5 w-16" />
        </div>
        <ToneSkeleton className="h-2.5 w-full" rounded="full" />
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <ToneSkeleton className="h-3.5 w-24" />
          <ToneSkeleton className="h-3.5 w-20" />
          <ToneSkeleton className="h-3.5 w-28" />
        </div>
      </ToneCard>
    );
  }

  const hasPositiveValue = rows.some((row) => Number.isFinite(row.value) && row.value > 0);

  if (rows.length === 0 || !hasPositiveValue) {
    return (
      <div className="w-full min-w-0 space-y-1.5">
        <div className="px-3.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
          {title}
        </div>
        <ToneEmptyState
          compact
          illustration="inbox"
          title={emptyTitle}
          description={emptyDescription}
          action={emptyAction}
          className="rounded-[var(--tone-radius-lg)] border-0 bg-[var(--tone-bg-subtle)]"
        />
      </div>
    );
  }

  const segments: ToneBreakdownSegment[] = rows.map((row) => ({
    id: row.id,
    label: row.label,
    value: row.value,
  }));

  return (
    <ToneCard className="p-4">
      <ToneBreakdownBar
        title={title}
        segments={segments}
        valueFormatter={valueFormatter}
        showTotal
        showLegend
        showPercent
        ariaLabel={title}
        locale={toneLocale}
        onSelect={
          onRowClick
            ? (seg) => {
                const matched = rows.find((r) => r.id === seg.id);
                if (matched && matched.spaceSlug) {
                  onRowClick(matched);
                }
              }
            : undefined
        }
      />
    </ToneCard>
  );
}

const EMPTY_IMPACT_LEDGER = {
  documents_processed: 0,
  risks_blocked: 0,
  approvals_decided: 0,
  pending_approvals: 0,
  estimated_hours_saved: 0,
};

const EMPTY_COST_LEDGER = {
  total_cost_cents: 0,
  total_tokens: 0,
  cache_saved_cents: 0,
  local_ratio: 0,
  by_space: [],
  by_model: [],
  security_events: 0,
};

export function DashboardView({
  spaces = [],
  baseCurrencyFallback = "USD",
  onGoToApprovals,
  onNavigateUri,
}: DashboardViewProps) {
  const { locale, toneLocale, t } = useI18n();
  const tOps = useOpsT();

  const [period, setPeriod] = useState<PeriodKey>("7");
  const [data, setData] = useState<DualLedgerResponse | null>(null);
  const [widgets, setWidgets] = useState<DashboardWidgetItem[]>([]);
  const [pinDialogOpen, setPinDialogOpen] = useState(false);
  const [pinKind, setPinKind] = useState("quick_link");
  const [pinTitle, setPinTitle] = useState("");
  const [pinUri, setPinUri] = useState("");
  const [pinTargetLabel, setPinTargetLabel] = useState("");
  const [pinMetricKey, setPinMetricKey] = useState<PinnedMetricKey>("pending_approvals");
  const [pinSearchQuery, setPinSearchQuery] = useState("");
  const [pinSearchState, setPinSearchState] = useState<{
    query: string;
    hits: GlobalSearchHit[];
    settled: boolean;
  }>({ query: "", hits: [], settled: true });
  const [pinNote, setPinNote] = useState("");
  const [savingPin, setSavingPin] = useState(false);
  const [removingWidgetId, setRemovingWidgetId] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const queryKey = `${period}\0${refreshTick}`;
  const loading = loadedKey !== queryKey;
  const isInitialLoading = loading && !data;

  const periodOptions = useMemo<ReadonlyArray<ToneSegmentedOption<PeriodKey>>>(
    () => [
      { value: "7", label: t("dashboard.period.7d") },
      { value: "30", label: t("dashboard.period.30d") },
    ],
    [t],
  );

  const widgetKindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "quick_link", label: tOps("ops.dashboard.widgetKind.quick_link") },
      { value: "kpi_metric", label: tOps("ops.dashboard.widgetKind.kpi_metric") },
      { value: "approval_watch", label: tOps("ops.dashboard.widgetKind.approval_watch") },
    ],
    [tOps],
  );

  const metricOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "pending_approvals", label: t("dashboard.widget.metric.pending_approvals") },
      { value: "approvals_decided", label: t("dashboard.widget.metric.approvals_decided") },
      { value: "documents_processed", label: t("dashboard.widget.metric.documents_processed") },
      { value: "risks_blocked", label: t("dashboard.widget.metric.risks_blocked") },
      { value: "estimated_hours_saved", label: t("dashboard.widget.metric.estimated_hours_saved") },
      { value: "total_cost_cents", label: t("dashboard.widget.metric.total_cost_cents") },
      { value: "total_tokens", label: t("dashboard.widget.metric.total_tokens") },
      { value: "local_ratio", label: t("dashboard.widget.metric.local_ratio") },
      { value: "security_events", label: t("dashboard.widget.metric.security_events") },
    ],
    [t],
  );

  const quickTargetOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const defaultSpace = spaces[0]?.slug || "org-all";
    const builtIn: ToneSelectOption[] = [
      { value: "#/hub", label: t("nav.hub") },
      { value: "#/approvals", label: t("nav.approvals") },
      { value: "#/tables", label: t("nav.tables") },
      { value: "#/projects", label: t("nav.projects") },
      { value: "#/meetings", label: t("nav.meetings") },
      { value: "#/workflows", label: t("nav.automations") },
      { value: "#/dev-studio", label: t("nav.devStudio") },
      { value: "#/settings", label: t("nav.settings") },
    ];
    const spaceOpts: ToneSelectOption[] = spaces.map((sp) => ({
      value: buildFdbUri({ spaceSlug: sp.slug, kind: "space" }),
      label: `${t("nav.vault")} · ${sp.name}`,
    }));
    if (spaceOpts.length === 0) {
      spaceOpts.push({
        value: buildFdbUri({ spaceSlug: defaultSpace, kind: "space" }),
        label: t("nav.vault"),
      });
    }
    return [...builtIn, ...spaceOpts];
  }, [spaces, t]);

  const trimmedPinSearch = pinSearchQuery.trim();
  const shouldPinSearch = pinDialogOpen && pinKind === "quick_link" && trimmedPinSearch.length >= 2;

  useEffect(() => {
    if (!shouldPinSearch) return;
    let cancelled = false;
    const q = trimmedPinSearch;
    const timer = window.setTimeout(() => {
      api
        .globalSearch(q, { limit: 6 })
        .then((res) => {
          if (!cancelled) {
            setPinSearchState({ query: q, hits: res.items ?? [], settled: true });
          }
        })
        .catch(() => {
          if (!cancelled) {
            setPinSearchState({ query: q, hits: [], settled: true });
          }
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [shouldPinSearch, trimmedPinSearch]);

  const pinSearchHits =
    shouldPinSearch && pinSearchState.query === trimmedPinSearch ? pinSearchState.hits : [];
  const pinSearching =
    shouldPinSearch && (pinSearchState.query !== trimmedPinSearch || !pinSearchState.settled);

  const reload = useCallback(() => {
    setError(null);
    setRefreshTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let active = true;
    apiOps
      .listDashboardWidgets()
      .then((list) => {
        if (active) setWidgets(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [refreshTick]);

  async function handlePinWidget() {
    if (savingPin || !pinTitle.trim()) return;
    setSavingPin(true);
    try {
      const created = await apiOps.upsertDashboardWidget({
        kind: pinKind,
        config_json: {
          title: pinTitle.trim(),
          ...(pinKind === "quick_link" && pinUri.trim() ? { uri: pinUri.trim() } : {}),
          ...(pinKind === "quick_link" && pinTargetLabel.trim()
            ? { target_label: pinTargetLabel.trim() }
            : {}),
          ...(pinKind === "kpi_metric" ? { metric_key: pinMetricKey } : {}),
          ...(pinNote.trim() ? { note: pinNote.trim() } : {}),
        },
        position: widgets.length + 1,
      });
      setWidgets((prev) => [...prev, created]);
      setPinDialogOpen(false);
      setPinTitle("");
      setPinUri("");
      setPinTargetLabel("");
      setPinSearchQuery("");
      setPinSearchState({ query: "", hits: [], settled: true });
      setPinNote("");
      toneToast.success(tOps("ops.dashboard.widgetPinnedToast"));
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : t("dashboard.loadFailed"));
    } finally {
      setSavingPin(false);
    }
  }

  async function handleDeleteWidget(widget: DashboardWidgetItem) {
    if (removingWidgetId) return;
    setRemovingWidgetId(widget.id);
    try {
      await apiOps.deleteDashboardWidget(widget.id);
      setWidgets((prev) => prev.filter((w) => w.id !== widget.id));
      toneToast.success(tOps("ops.dashboard.widgetRemovedToast"), {
        action: {
          label: toneLocale === "zh" ? "撤销" : "Undo",
          onClick: () => {
            void apiOps
              .upsertDashboardWidget({
                kind: widget.kind,
                config_json: widget.config_json ?? {},
                layout_json: widget.layout_json,
                position: widget.position ?? widgets.length + 1,
              })
              .then((restored) => {
                setWidgets((prev) => [...prev, restored]);
                toneToast.success(tOps("ops.dashboard.widgetPinnedToast"));
              })
              .catch((err) => {
                toneToast.error(err instanceof Error ? err.message : t("dashboard.loadFailed"));
              });
          },
        },
      });
    } catch (err) {
      toneToast.error(err instanceof Error ? err.message : t("settings.deleteFailed"));
    } finally {
      setRemovingWidgetId(null);
    }
  }

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = `${period}\0${refreshTick}`;
    const days = Number(period);

    async function fetchLedger() {
      try {
        const res = await api.getDualLedger(days, { signal: controller.signal });
        if (!active) return;
        setData(res);
        setError(null);
      } catch (err) {
        if (!active || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 404) {
          const [impactRes, usageRes] = await Promise.allSettled([
            api.getImpactSummary(days, { signal: controller.signal }),
            api.getGatewayUsageSummary(days, { signal: controller.signal }),
          ]);
          if (!active) return;
          const impactVal = impactRes.status === "fulfilled" ? impactRes.value : null;
          const usageVal = usageRes.status === "fulfilled" ? usageRes.value : null;
          setData({
            base_currency: usageVal?.base_currency || usageVal?.currency || baseCurrencyFallback,
            days,
            cost_ledger: {
              total_cost_cents: usageVal?.total_cost_cents ?? usageVal?.estimated_cost_cents ?? 0,
              total_tokens:
                usageVal?.total_tokens ??
                (usageVal?.total_prompt_tokens ?? 0) + (usageVal?.total_completion_tokens ?? 0),
              cache_saved_cents: usageVal?.cache_saved_cents ?? 0,
              local_ratio: 0,
              by_space: [],
              by_model: (usageVal?.by_model ?? usageVal?.models ?? []).map((m) => ({
                model: m.model,
                cost_cents: m.cost_cents ?? m.estimated_cost_cents ?? 0,
                total_tokens: m.total_tokens ?? m.prompt_tokens + m.completion_tokens,
                requests: m.requests,
                cached_tokens: m.cached_tokens,
              })),
              security_events: 0,
            },
            impact_ledger: {
              documents_processed: impactVal?.docs_processed ?? 0,
              risks_blocked: impactVal?.exceptions_blocked ?? 0,
              approvals_decided: impactVal?.approvals_decided ?? 0,
              pending_approvals: impactVal?.pending_approvals ?? 0,
              estimated_hours_saved: impactVal?.estimated_hours_saved ?? 0,
            },
          });
          setError(null);
        } else {
          setError(err instanceof Error ? err.message : tRef.current("dashboard.loadFailed"));
        }
      } finally {
        if (active) setLoadedKey(key);
      }
    }

    void fetchLedger();
    return () => {
      active = false;
      controller.abort();
    };
  }, [baseCurrencyFallback, period, refreshTick]);

  const currency = data?.base_currency || baseCurrencyFallback;
  const impact = data?.impact_ledger ?? EMPTY_IMPACT_LEDGER;
  const cost = data?.cost_ledger ?? EMPTY_COST_LEDGER;

  const localPct = normalizePercent(cost.local_ratio);
  const tokensUnit = tOps("ops.dashboard.tokensUnit");
  const requestsUnit = tOps("ops.dashboard.requestsUnit");

  const spaceUsesCost = useMemo(
    () => cost.by_space.some((item) => item.cost_cents > 0),
    [cost.by_space],
  );
  const modelUsesCost = useMemo(
    () => cost.by_model.some((item) => item.cost_cents > 0),
    [cost.by_model],
  );

  const spaceBarRows = useMemo<ReadonlyArray<ProportionBarRow>>(
    () =>
      cost.by_space.slice(0, 6).map((item, idx) => ({
        id: item.space_id || item.space_slug || `space-${idx}`,
        label: item.space_name || item.name || item.space_slug || `Space ${idx + 1}`,
        sublabel:
          item.total_tokens !== undefined
            ? `${formatNumber(item.total_tokens, locale)} ${tokensUnit}`
            : undefined,
        value: spaceUsesCost ? item.cost_cents : (item.total_tokens ?? 0),
        valueText: formatCurrencyFromCents(item.cost_cents, currency, locale),
        spaceSlug: item.space_slug,
      })),
    [cost.by_space, currency, locale, spaceUsesCost, tokensUnit],
  );

  const modelBarRows = useMemo<ReadonlyArray<ProportionBarRow>>(
    () =>
      cost.by_model.slice(0, 6).map((item, idx) => ({
        id: `${item.model}-${idx}`,
        label: item.model,
        sublabel:
          item.total_tokens !== undefined
            ? `${formatNumber(item.total_tokens, locale)} ${tokensUnit}${item.requests ? ` · ${formatNumber(item.requests, locale)} ${requestsUnit}` : ""}`
            : undefined,
        value: modelUsesCost ? item.cost_cents : (item.total_tokens ?? 0),
        valueText: formatCurrencyFromCents(item.cost_cents, currency, locale),
      })),
    [cost.by_model, currency, locale, modelUsesCost, requestsUnit, tokensUnit],
  );

  const formatSpaceMetric = useCallback(
    (v: number) =>
      spaceUsesCost
        ? formatCurrencyFromCents(v, currency, locale)
        : `${formatNumber(Math.round(v), locale)} ${tokensUnit}`,
    [currency, locale, spaceUsesCost, tokensUnit],
  );

  const formatModelMetric = useCallback(
    (v: number) =>
      modelUsesCost
        ? formatCurrencyFromCents(v, currency, locale)
        : `${formatNumber(Math.round(v), locale)} ${tokensUnit}`,
    [currency, locale, modelUsesCost, tokensUnit],
  );

  const handleOpenApprovals = useCallback(() => {
    if (onGoToApprovals) {
      onGoToApprovals();
    } else if (onNavigateUri) {
      onNavigateUri(buildFdbUri({ spaceSlug: "org-all", kind: "approval" }));
    }
  }, [onGoToApprovals, onNavigateUri]);

  const handleOpenSpace = useCallback(
    (row: ProportionBarRow) => {
      if (!row.spaceSlug || !onNavigateUri) return;
      onNavigateUri(buildFdbUri({ spaceSlug: row.spaceSlug, kind: "space" }));
    },
    [onNavigateUri],
  );

  const canJumpApprovals = Boolean(onGoToApprovals || onNavigateUri);
  const resolvePinnedMetricDisplay = useCallback(
    (
      metricKey?: string,
    ): { value: string; tone: "neutral" | "warning"; onClick?: () => void } | null => {
      switch (metricKey) {
        case "pending_approvals":
          return {
            value: formatNumber(impact.pending_approvals, locale),
            tone: impact.pending_approvals > 0 ? "warning" : "neutral",
            onClick: canJumpApprovals ? handleOpenApprovals : undefined,
          };
        case "approvals_decided":
          return {
            value: formatNumber(impact.approvals_decided, locale),
            tone: "neutral",
            onClick: canJumpApprovals ? handleOpenApprovals : undefined,
          };
        case "documents_processed":
          return { value: formatNumber(impact.documents_processed, locale), tone: "neutral" };
        case "risks_blocked":
          return {
            value: formatNumber(impact.risks_blocked, locale),
            tone: impact.risks_blocked > 0 ? "warning" : "neutral",
          };
        case "estimated_hours_saved":
          return {
            value: `${Number(impact.estimated_hours_saved || 0).toFixed(1)} ${t("dashboard.impact.hoursUnit")}`,
            tone: "neutral",
          };
        case "total_cost_cents":
          return {
            value: formatCurrencyFromCents(cost.total_cost_cents, currency, locale),
            tone: "neutral",
          };
        case "total_tokens":
          return {
            value: `${formatNumber(cost.total_tokens, locale)} ${tokensUnit}`,
            tone: "neutral",
          };
        case "local_ratio":
          return { value: `${localPct}%`, tone: "neutral" };
        case "security_events":
          return {
            value: formatNumber(cost.security_events, locale),
            tone: cost.security_events > 0 ? "warning" : "neutral",
          };
        default:
          return null;
      }
    },
    [
      canJumpApprovals,
      cost,
      currency,
      impact,
      handleOpenApprovals,
      localPct,
      locale,
      t,
      tokensUnit,
    ],
  );

  const retryLabel = toneLocale === "zh" ? "重试" : "Retry";
  const periodAriaLabel = toneLocale === "zh" ? "统计周期" : "Time period";
  const showErrorEmptyState = Boolean(error && !data && !loading);

  return (
    <div className="space-y-6">
      <TonePageHeader
        title={t("nav.dashboard")}
        status={
          <ToneBadge tone="neutral" className="font-mono">
            {currency}
          </ToneBadge>
        }
        actions={
          <>
            <ToneSegmentedControl
              aria-label={periodAriaLabel}
              size="sm"
              options={periodOptions}
              value={period}
              onChange={setPeriod}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              onClick={() => {
                setPinKind("quick_link");
                setPinTitle("");
                setPinUri("");
                setPinTargetLabel("");
                setPinMetricKey("pending_approvals");
                setPinSearchQuery("");
                setPinSearchState({ query: "", hits: [], settled: true });
                setPinNote("");
                setPinDialogOpen(true);
              }}
            >
              <Plus
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {tOps("ops.dashboard.pinWidget")}
            </ToneButton>
            <ToneTooltip content={t("common.refresh")}>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                loading={loading}
                aria-label={t("common.refresh")}
                className="tone-touch-target"
                onClick={reload}
              >
                <RefreshCw
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            </ToneTooltip>
          </>
        }
      />

      {error && !showErrorEmptyState && (
        <ToneAlert
          tone="destructive"
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton variant="secondary" size="xs" onClick={reload}>
              {retryLabel}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {showErrorEmptyState ? (
        <div className="pt-8">
          <ToneEmptyState
            illustration="error"
            title={t("dashboard.loadFailed")}
            description={error ?? undefined}
            action={
              <ToneButton variant="primary" size="sm" onClick={reload}>
                <RefreshCw
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {retryLabel}
              </ToneButton>
            }
          />
        </div>
      ) : (
        <>
          {/* Band 1: Executive Outcome Impact Ledger (4 ToneKpiCards on flat stage) */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-secondary)]">
                {t("dashboard.impact.title")}
              </h2>
              {impact.pending_approvals > 0 && canJumpApprovals && (
                <ToneButton variant="ghost" size="xs" onClick={handleOpenApprovals}>
                  {t("dashboard.impact.goApprovals")}
                  <ArrowRight
                    aria-hidden="true"
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <ToneKpiCard
                label={t("dashboard.impact.docs")}
                value={impact.documents_processed}
                loading={isInitialLoading}
                locale={toneLocale}
                icon={
                  <FileCheck2
                    aria-hidden="true"
                    className="h-4 w-4"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
              />
              <ToneKpiCard
                label={t("dashboard.impact.risks")}
                value={impact.risks_blocked}
                loading={isInitialLoading}
                locale={toneLocale}
                icon={
                  <ShieldAlert
                    aria-hidden="true"
                    className={
                      impact.risks_blocked > 0 ? "h-4 w-4 text-[var(--tone-warning)]" : "h-4 w-4"
                    }
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
              />
              <ToneKpiCard
                label={t("dashboard.impact.decided")}
                value={impact.approvals_decided}
                loading={isInitialLoading}
                locale={toneLocale}
                icon={
                  impact.pending_approvals > 0 ? undefined : (
                    <CheckCircle2
                      aria-hidden="true"
                      className="h-4 w-4"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )
                }
                status={
                  impact.pending_approvals > 0 ? (
                    <ToneBadge tone="warning" className="tone-tabular shrink-0 whitespace-nowrap">
                      {t("dashboard.impact.pending", { count: impact.pending_approvals })}
                    </ToneBadge>
                  ) : undefined
                }
                onClick={
                  impact.pending_approvals > 0 && canJumpApprovals ? handleOpenApprovals : undefined
                }
              />
              <ToneKpiCard
                label={t("dashboard.impact.hours")}
                value={impact.estimated_hours_saved}
                decimals={1}
                suffix={` ${t("dashboard.impact.hoursUnit")}`}
                loading={isInitialLoading}
                locale={toneLocale}
                icon={
                  <Clock
                    aria-hidden="true"
                    className="h-4 w-4"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
              />
            </div>
          </section>

          {/* Band 2: Cost & Local-Ratio Ledger */}
          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-secondary)]">
                {t("dashboard.cost.title")}
              </h2>
              <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {tOps("ops.dashboard.tokensTotal", {
                  count: formatNumber(cost.total_tokens, locale),
                })}
              </span>
            </div>

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <ToneKpiCard
                label={t("dashboard.cost.total")}
                value={formatCurrencyFromCents(cost.total_cost_cents, currency, locale)}
                loading={isInitialLoading}
                locale={toneLocale}
                icon={
                  <Wallet
                    aria-hidden="true"
                    className="h-4 w-4"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
              />
              <ToneKpiCard
                label={t("dashboard.cost.cacheSaved")}
                value={formatCurrencyFromCents(cost.cache_saved_cents, currency, locale)}
                loading={isInitialLoading}
                locale={toneLocale}
                icon={
                  <Coins
                    aria-hidden="true"
                    className="h-4 w-4"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
              />
              <ToneKpiCard
                label={t("dashboard.cost.localRatio")}
                value={localPct}
                suffix="%"
                decimals={0}
                loading={isInitialLoading}
                locale={toneLocale}
                footer={
                  <div className="flex items-center justify-between gap-3">
                    <ToneProgressRing
                      value={localPct}
                      max={100}
                      size="sm"
                      tone="completion"
                      label={`${t("dashboard.cost.localShare")} ${localPct}%`}
                      locale={toneLocale}
                    />
                    <div className="flex flex-1 items-center justify-between gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] tone-tabular">
                      <span>
                        {t("dashboard.cost.localShare")} {localPct}%
                      </span>
                      <span>
                        {t("dashboard.cost.cloudShare")} {100 - localPct}%
                      </span>
                    </div>
                  </div>
                }
              />
              <ToneKpiCard
                label={t("dashboard.cost.securityEvents")}
                value={cost.security_events}
                loading={isInitialLoading}
                locale={toneLocale}
                icon={
                  <ShieldCheck
                    aria-hidden="true"
                    className="h-4 w-4"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
              />
            </div>

            <div className="grid items-start gap-4 lg:grid-cols-2">
              <ProportionList
                title={t("dashboard.cost.bySpace")}
                rows={spaceBarRows}
                valueFormatter={formatSpaceMetric}
                emptyTitle={t("dashboard.cost.emptySpace", { days: Number(period) })}
                emptyDescription={
                  toneLocale === "zh"
                    ? "发起 AI 任务或运行自动流程后，将按资料库汇总用量。"
                    : "Usage appears here once AI tasks or workflows run in a vault."
                }
                emptyAction={
                  period === "7" ? (
                    <ToneButton variant="secondary" size="xs" onClick={() => setPeriod("30")}>
                      {t("dashboard.period.30d")}
                    </ToneButton>
                  ) : undefined
                }
                loading={isInitialLoading}
                toneLocale={toneLocale}
                onRowClick={onNavigateUri ? handleOpenSpace : undefined}
              />
              <ProportionList
                title={t("dashboard.cost.byModel")}
                rows={modelBarRows}
                valueFormatter={formatModelMetric}
                emptyTitle={t("dashboard.cost.emptyModel", { days: Number(period) })}
                emptyDescription={
                  toneLocale === "zh"
                    ? "产生模型调用后，将按模型统计 Token 与估算费用。"
                    : "Token volume and estimated cost appear once model calls occur."
                }
                emptyAction={
                  period === "7" ? (
                    <ToneButton variant="secondary" size="xs" onClick={() => setPeriod("30")}>
                      {t("dashboard.period.30d")}
                    </ToneButton>
                  ) : undefined
                }
                loading={isInitialLoading}
                toneLocale={toneLocale}
              />
            </div>
          </section>
        </>
      )}

      {/* Pinned Custom Widgets (Shown only when widgets exist) */}
      {widgets.length > 0 && (
        <ToneListGroup
          title={
            <span className="inline-flex items-center gap-1.5">
              <Pin
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {tOps("ops.dashboard.widgetsTitle")}
            </span>
          }
        >
          <ToneAnimatedList className="divide-y divide-[var(--tone-border-subtle)]">
            {widgets.map((widget) => {
              const cfg = widget.config_json ?? {};
              const title =
                typeof cfg.title === "string" && cfg.title.trim() ? cfg.title : widget.kind;
              const uri = typeof cfg.uri === "string" ? cfg.uri.trim() : "";
              const targetLabel =
                typeof cfg.target_label === "string" && cfg.target_label.trim()
                  ? cfg.target_label.trim()
                  : "";
              const metricKey =
                typeof cfg.metric_key === "string" && cfg.metric_key.trim()
                  ? cfg.metric_key.trim()
                  : "";
              const note = typeof cfg.note === "string" ? cfg.note.trim() : "";
              const isApprovalWatch = widget.kind === "approval_watch";
              const isKpiMetric = widget.kind === "kpi_metric";
              const metricDisplay = isKpiMetric ? resolvePinnedMetricDisplay(metricKey) : null;
              const linkButtonLabel = isApprovalWatch
                ? tOps("ops.dashboard.openApprovals")
                : targetLabel ||
                  (uri.startsWith("fdb://")
                    ? formatFdbUriLabel(uri)
                    : quickTargetOptions.find((opt) => opt.value === uri)?.label ||
                      t("dashboard.widget.openLink"));

              return (
                <ToneAnimatedItem key={widget.id}>
                  <ToneListCell
                    title={title}
                    description={note || undefined}
                    showChevron={false}
                    trailing={
                      <div className="flex items-center gap-2">
                        {isApprovalWatch && (
                          <ToneBadge
                            tone={impact.pending_approvals > 0 ? "warning" : "neutral"}
                            className="tone-tabular shrink-0 whitespace-nowrap"
                          >
                            {impact.pending_approvals}
                          </ToneBadge>
                        )}
                        {metricDisplay && (
                          <ToneBadge
                            tone={metricDisplay.tone}
                            className="tone-tabular shrink-0 whitespace-nowrap font-semibold"
                          >
                            {metricDisplay.value}
                          </ToneBadge>
                        )}
                        {metricDisplay?.onClick && (
                          <ToneButton variant="link" size="xs" onClick={metricDisplay.onClick}>
                            {t("dashboard.widget.openLink")}
                            <ArrowUpRight
                              aria-hidden="true"
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                        )}
                        {(uri || isApprovalWatch) && (onNavigateUri || isApprovalWatch) && (
                          <ToneButton
                            variant="link"
                            size="xs"
                            title={uri || undefined}
                            onClick={() => {
                              if (uri && onNavigateUri) {
                                onNavigateUri(uri);
                              } else if (isApprovalWatch) {
                                handleOpenApprovals();
                              }
                            }}
                          >
                            <span className="max-w-[160px] truncate">{linkButtonLabel}</span>
                            <ArrowUpRight
                              aria-hidden="true"
                              className="h-3 w-3 shrink-0"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                        )}
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          loading={removingWidgetId === widget.id}
                          aria-label={`${tOps("ops.dashboard.removeWidget")} ${title}`}
                          className="tone-touch-target"
                          onClick={() => void handleDeleteWidget(widget)}
                        >
                          <X
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </div>
                    }
                  />
                </ToneAnimatedItem>
              );
            })}
          </ToneAnimatedList>
        </ToneListGroup>
      )}

      {/* Pin Widget Dialog */}
      <ToneDialog
        open={pinDialogOpen}
        onClose={() => {
          if (!savingPin) setPinDialogOpen(false);
        }}
        closeDisabled={savingPin}
        title={tOps("ops.dashboard.pinDialogTitle")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={savingPin}
              onClick={() => setPinDialogOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={savingPin}
              disabled={!pinTitle.trim()}
              onClick={() => void handlePinWidget()}
            >
              {tOps("ops.dashboard.pinWidget")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          <ToneField htmlFor="widget-kind" label={tOps("ops.dashboard.widgetKind")}>
            <ToneSelect
              id="widget-kind"
              value={pinKind}
              onValueChange={(nextKind) => {
                setPinKind(nextKind);
                if (nextKind === "kpi_metric" && !pinTitle.trim()) {
                  const opt = metricOptions.find((m) => m.value === pinMetricKey);
                  if (opt) setPinTitle(opt.label);
                }
              }}
              options={widgetKindOptions}
              aria-label={tOps("ops.dashboard.widgetKind")}
            />
          </ToneField>
          {pinKind === "kpi_metric" && (
            <ToneField htmlFor="widget-metric" label={t("dashboard.widget.metricLabel")}>
              <ToneSelect
                id="widget-metric"
                value={pinMetricKey}
                onValueChange={(nextKey) => {
                  const prevOpt = metricOptions.find((m) => m.value === pinMetricKey);
                  const nextOpt = metricOptions.find((m) => m.value === nextKey);
                  setPinMetricKey(nextKey as PinnedMetricKey);
                  if (nextOpt && (!pinTitle.trim() || pinTitle === prevOpt?.label)) {
                    setPinTitle(nextOpt.label);
                  }
                }}
                options={metricOptions}
                aria-label={t("dashboard.widget.metricLabel")}
              />
            </ToneField>
          )}
          <ToneField htmlFor="widget-title" label={tOps("ops.dashboard.widgetTitle")} required>
            <ToneInput
              id="widget-title"
              value={pinTitle}
              onChange={(e) => setPinTitle(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && pinTitle.trim() && !savingPin) {
                  e.preventDefault();
                  void handlePinWidget();
                }
              }}
              placeholder={toneLocale === "zh" ? "例如：Q4 毛利监控" : "e.g. Q4 Margin Watch"}
            />
          </ToneField>
          {pinKind === "quick_link" && (
            <div className="space-y-3">
              <ToneField htmlFor="widget-preset" label={t("dashboard.widget.targetPreset")}>
                <ToneSelect
                  id="widget-preset"
                  value={quickTargetOptions.some((o) => o.value === pinUri) ? pinUri : ""}
                  onValueChange={(val) => {
                    const matched = quickTargetOptions.find((o) => o.value === val);
                    setPinUri(val);
                    setPinTargetLabel(matched?.label ?? "");
                    if (matched && !pinTitle.trim()) {
                      setPinTitle(matched.label);
                    }
                  }}
                  options={quickTargetOptions}
                  placeholder={t("dashboard.widget.targetPreset")}
                  aria-label={t("dashboard.widget.targetPreset")}
                />
              </ToneField>

              <ToneField
                htmlFor="widget-search"
                label={t("dashboard.widget.targetSearch")}
                optionalLabel={t("common.optional")}
              >
                <ToneInput
                  id="widget-search"
                  size="sm"
                  value={pinSearchQuery}
                  onChange={(e) => setPinSearchQuery(e.target.value)}
                  placeholder={t("dashboard.widget.targetSearch")}
                  leadingIcon={
                    <Search
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                />
                {(pinSearching || pinSearchHits.length > 0) && (
                  <div className="mt-1.5 max-h-36 space-y-0.5 overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-1">
                    {pinSearching ? (
                      <div className="px-2 py-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {t("palette.searching")}
                      </div>
                    ) : (
                      pinSearchHits.map((hit) => (
                        <ToneButton
                          key={`${hit.type}:${hit.id ?? hit.uri}`}
                          variant="ghost"
                          size="xs"
                          className="w-full justify-between gap-2 px-2 text-left font-normal"
                          onClick={() => {
                            const label = hit.title || formatFdbUriLabel(hit.uri);
                            setPinUri(hit.uri);
                            setPinTargetLabel(label);
                            if (!pinTitle.trim()) setPinTitle(label);
                            setPinSearchQuery("");
                            setPinSearchState({ query: "", hits: [], settled: true });
                          }}
                        >
                          <span className="truncate text-[var(--tone-ink)]">{hit.title}</span>
                          <span className="shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            {hit.space_slug || hit.type}
                          </span>
                        </ToneButton>
                      ))
                    )}
                  </div>
                )}
              </ToneField>

              <ToneField
                htmlFor="widget-uri"
                label={t("dashboard.widget.targetCustomUri")}
                optionalLabel={t("common.optional")}
              >
                <ToneInput
                  id="widget-uri"
                  value={pinUri}
                  onChange={(e) => {
                    setPinUri(e.target.value);
                    setPinTargetLabel("");
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter" && pinTitle.trim() && !savingPin) {
                      e.preventDefault();
                      void handlePinWidget();
                    }
                  }}
                  placeholder="fdb://org-all/tables/table/..."
                  className="font-mono"
                />
              </ToneField>
            </div>
          )}
          <ToneField
            htmlFor="widget-note"
            label={tOps("ops.dashboard.widgetNote")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="widget-note"
              value={pinNote}
              onChange={(e) => setPinNote(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && pinTitle.trim() && !savingPin) {
                  e.preventDefault();
                  void handlePinWidget();
                }
              }}
            />
          </ToneField>
        </div>
      </ToneDialog>
    </div>
  );
}
