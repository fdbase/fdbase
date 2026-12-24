import { Download, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { apiGovOps, type DashboardOverviewResponse } from "@/lib/api-gov-ops";
import { apiOps, type DashboardWidgetItem, useOpsT } from "@/lib/api-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type { SpaceSummary } from "@/types";

import { AuditDrilldownSheet, type AuditDrilldownCategory } from "./dashboard/AuditDrilldownSheet";
import { DashboardBriefCard } from "./dashboard/DashboardBriefCard";
import { DashboardLedgerBands } from "./dashboard/DashboardLedgerBands";
import { DashboardPinnedWidgetsSection } from "./dashboard/DashboardPinnedWidgetsSection";
import { GovernanceHealthStrip } from "./dashboard/GovernanceHealthStrip";
import {
  adaptLegacyDualLedgerToOverview,
  buildExecutiveMarkdownReport,
  buildModelBarRows,
  buildSpaceBarRows,
  convertCentsForDisplay,
  formatCurrencyFromCents,
  formatDashboardNumber,
  normalizePercent,
  type PeriodKey,
} from "./dashboard/dashboard-utils";

export interface DashboardViewProps {
  spaces?: SpaceSummary[];
  baseCurrencyFallback?: string;
  onGoToApprovals?: () => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function DashboardView({
  spaces = [],
  baseCurrencyFallback = "USD",
  onGoToApprovals,
  onNavigateUri,
}: DashboardViewProps) {
  const { locale, toneLocale, t } = useI18n();
  const tOps = useOpsT();
  const isZh = locale === "zh-CN";

  const [period, setPeriod] = useState<PeriodKey>("7");
  const [spaceFilter, setSpaceFilter] = useState<string>("all");
  const [displayCurrency, setDisplayCurrency] = useState<string>("");
  const [overview, setOverview] = useState<DashboardOverviewResponse | null>(null);
  const [widgets, setWidgets] = useState<DashboardWidgetItem[]>([]);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);

  // Drill-down sheet state
  const [auditSheetOpen, setAuditSheetOpen] = useState(false);
  const [auditCategory, setAuditCategory] = useState<AuditDrilldownCategory>("all");

  // Pin / Edit widget dialog trigger state
  const [pinDialogOpen, setPinDialogOpen] = useState(false);
  const [editingWidget, setEditingWidget] = useState<DashboardWidgetItem | null>(null);

  const queryKey = `${period}\0${spaceFilter}\0${refreshTick}`;
  const loading = loadedKey !== queryKey;
  const isInitialLoading = loading && !overview;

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

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const days = Number(period);

    apiGovOps
      .getDashboardOverview({
        days,
        spaceSlug: spaceFilter,
        signal: controller.signal,
      })
      .then((res) => {
        if (!active) return;
        setOverview(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 404) {
          // Graceful fallback to legacy dual-ledger
          api
            .getDualLedger(days, { signal: controller.signal })
            .then((legacy) => {
              if (!active) return;
              setOverview(adaptLegacyDualLedgerToOverview(legacy, days, baseCurrencyFallback));
              setError(null);
            })
            .catch((e: unknown) => {
              if (!active || isAbortError(e)) return;
              setError(formatHumanError(e, tRef.current, "dashboard.loadFailed").message);
            });
        } else {
          setError(formatHumanError(err, tRef.current, "dashboard.loadFailed").message);
        }
      })
      .finally(() => {
        if (active) setLoadedKey(queryKey);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [baseCurrencyFallback, period, queryKey, spaceFilter]);

  const baseCurrency = overview?.ledger.base_currency || baseCurrencyFallback;
  const activeCurrency = displayCurrency || baseCurrency;
  const ledger = overview?.ledger;
  const impact = useMemo(
    () =>
      ledger?.impact_ledger ?? {
        documents_processed: 0,
        risks_blocked: 0,
        approvals_created: 0,
        approvals_decided: 0,
        approvals_approved: 0,
        approvals_rejected: 0,
        pending_approvals: 0,
        expiring_soon_approvals: 0,
        overdue_approvals: 0,
        avg_approval_latency_min: 0,
        ai_drafts_accepted: 0,
        ai_drafts_edited: 0,
        estimated_hours_saved: 0,
        total_audit_events: 0,
      },
    [ledger?.impact_ledger],
  );
  const cost = useMemo(
    () =>
      ledger?.cost_ledger ?? {
        total_cost_cents: 0,
        total_tokens: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        cached_tokens: 0,
        cache_hit_ratio: 0,
        total_requests: 0,
        cache_saved_cents: 0,
        local_requests: 0,
        local_ratio: 0,
        has_usage: false,
        by_space: [],
        by_model: [],
        security_events: 0,
      },
    [ledger?.cost_ledger],
  );
  const dailySeries = useMemo(() => ledger?.daily_series ?? [], [ledger?.daily_series]);

  const hasUsage = cost.has_usage || cost.total_tokens > 0 || cost.total_requests > 0;
  const localPct = normalizePercent(cost.local_ratio);
  const cacheHitPct = normalizePercent(cost.cache_hit_ratio);

  const fmtDisplayCents = useCallback(
    (cents: number) =>
      formatCurrencyFromCents(
        convertCentsForDisplay(cents, baseCurrency, activeCurrency),
        activeCurrency,
        locale,
      ),
    [activeCurrency, baseCurrency, locale],
  );

  const periodOptions = useMemo<ReadonlyArray<ToneSegmentedOption<PeriodKey>>>(
    () => [
      { value: "1", label: isZh ? "今日" : "Today" },
      { value: "7", label: isZh ? "近 7 天" : "7d" },
      { value: "30", label: isZh ? "近 30 天" : "30d" },
      { value: "90", label: isZh ? "近 90 天" : "90d" },
    ],
    [isZh],
  );

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: isZh ? "全组织空间" : "All Spaces" },
      ...spaces.map((sp) => ({ value: sp.slug, label: sp.name })),
    ],
    [isZh, spaces],
  );

  const currencyOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const set = new Set([baseCurrency.toUpperCase(), "CNY", "USD", "EUR", "HKD", "JPY"]);
    return Array.from(set).map((code) => ({
      value: code,
      label: code === baseCurrency.toUpperCase() ? `${code} (${isZh ? "本位币" : "Base"})` : code,
    }));
  }, [baseCurrency, isZh]);

  const comparisonLabel = isZh ? `较上 ${period} 天` : `vs prior ${period}d`;
  const tokensUnit = tOps("ops.dashboard.tokensUnit");
  const requestsUnit = tOps("ops.dashboard.requestsUnit");

  const sparkCost = useMemo(() => dailySeries.map((d) => d.cost_cents), [dailySeries]);
  const sparkSaved = useMemo(() => dailySeries.map((d) => d.cache_saved_cents), [dailySeries]);
  const sparkDocs = useMemo(() => dailySeries.map((d) => d.documents_processed), [dailySeries]);
  const sparkApprovals = useMemo(() => dailySeries.map((d) => d.approvals_decided), [dailySeries]);
  const sparkSec = useMemo(() => dailySeries.map((d) => d.security_events), [dailySeries]);

  const spaceUsesCost = useMemo(
    () => cost.by_space.some((item) => item.cost_cents > 0),
    [cost.by_space],
  );
  const modelUsesCost = useMemo(
    () => cost.by_model.some((item) => item.cost_cents > 0),
    [cost.by_model],
  );

  const spaceBarRows = useMemo(
    () =>
      buildSpaceBarRows({
        bySpace: cost.by_space,
        spaceUsesCost,
        locale,
        tokensUnit,
        fmtDisplayCents,
      }),
    [cost.by_space, fmtDisplayCents, locale, spaceUsesCost, tokensUnit],
  );

  const modelBarRows = useMemo(
    () =>
      buildModelBarRows({
        byModel: cost.by_model,
        modelUsesCost,
        locale,
        tokensUnit,
        requestsUnit,
        fmtDisplayCents,
      }),
    [cost.by_model, fmtDisplayCents, locale, modelUsesCost, requestsUnit, tokensUnit],
  );

  const formatSpaceMetric = useCallback(
    (v: number) =>
      spaceUsesCost
        ? fmtDisplayCents(v)
        : `${formatDashboardNumber(Math.round(v), locale)} ${tokensUnit}`,
    [fmtDisplayCents, locale, spaceUsesCost, tokensUnit],
  );

  const formatModelMetric = useCallback(
    (v: number) =>
      modelUsesCost
        ? fmtDisplayCents(v)
        : `${formatDashboardNumber(Math.round(v), locale)} ${tokensUnit}`,
    [fmtDisplayCents, locale, modelUsesCost, tokensUnit],
  );

  const handleOpenApprovals = useCallback(() => {
    if (onGoToApprovals) onGoToApprovals();
    else onNavigateUri?.("#/approvals");
  }, [onGoToApprovals, onNavigateUri]);

  const openAuditDrilldown = useCallback((cat: AuditDrilldownCategory) => {
    setAuditCategory(cat);
    setAuditSheetOpen(true);
  }, []);

  const openPinDialogForEdit = useCallback((widget?: DashboardWidgetItem) => {
    setEditingWidget(widget ?? null);
    setPinDialogOpen(true);
  }, []);

  const handleExportMarkdown = useCallback(() => {
    const md = buildExecutiveMarkdownReport({
      period,
      activeCurrency,
      impact,
      cost,
      cacheHitPct,
      locale,
      isZh,
      fmtDisplayCents,
    });
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `fdbase-executive-brief-${period}d.md`;
    a.click();
    URL.revokeObjectURL(url);
    toneToast.success(isZh ? "已导出 Markdown 经营简报" : "Exported Markdown brief");
  }, [activeCurrency, cacheHitPct, cost, fmtDisplayCents, impact, isZh, locale, period]);

  const showErrorEmptyState = Boolean(error && !overview && !loading);

  return (
    <div className="min-w-0 space-y-6 overflow-x-clip">
      <TonePageHeader
        title={t("nav.dashboard")}
        actions={
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <div className="w-full max-w-full overflow-x-auto pb-0.5 sm:w-auto">
              <ToneSegmentedControl
                aria-label={t("dashboard.periodAria")}
                size="sm"
                options={periodOptions}
                value={period}
                onChange={setPeriod}
                className="w-max"
              />
            </div>
            {spaces.length > 0 && (
              <div className="min-w-[140px] flex-1 sm:w-36 sm:flex-none">
                <ToneSelect
                  size="sm"
                  value={spaceFilter}
                  onValueChange={setSpaceFilter}
                  options={spaceOptions}
                  aria-label={isZh ? "空间筛选" : "Space filter"}
                />
              </div>
            )}
            <div className="min-w-[116px] shrink-0 sm:w-28">
              <ToneSelect
                size="sm"
                value={activeCurrency}
                onValueChange={setDisplayCurrency}
                options={currencyOptions}
                aria-label={isZh ? "显示币种" : "Display currency"}
              />
            </div>
            <ToneTooltip content={isZh ? "导出 Markdown 简报" : "Export Markdown brief"}>
              <ToneButton
                variant="secondary"
                size="sm"
                className="min-h-[44px] sm:min-h-0"
                onClick={handleExportMarkdown}
              >
                <Download
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="hidden sm:inline">{isZh ? "导出" : "Export"}</span>
              </ToneButton>
            </ToneTooltip>
            <ToneButton
              variant="secondary"
              size="sm"
              className="min-h-[44px] sm:min-h-0"
              onClick={() => openPinDialogForEdit()}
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
          </div>
        }
      />

      {error && !showErrorEmptyState && (
        <ToneAlert
          tone="destructive"
          title={t("dashboard.loadFailed")}
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton variant="secondary" size="xs" onClick={reload}>
              {t("common.retry")}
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
                {t("common.retry")}
              </ToneButton>
            }
          />
        </div>
      ) : (
        <>
          {/* Executive Brief & Anomaly Radar */}
          {overview?.brief && (
            <DashboardBriefCard
              brief={overview.brief}
              isZh={isZh}
              onNavigateAction={(to) => onNavigateUri?.(to)}
              onAskAI={(prompt) => {
                onNavigateUri?.(`#/hub?prompt=${encodeURIComponent(prompt)}`);
              }}
            />
          )}

          <DashboardLedgerBands
            impact={impact}
            cost={cost}
            deltas={ledger?.deltas}
            period={period}
            comparisonLabel={comparisonLabel}
            requestsUnit={requestsUnit}
            hasUsage={hasUsage}
            localPct={localPct}
            cacheHitPct={cacheHitPct}
            isInitialLoading={isInitialLoading}
            isZh={isZh}
            toneLocale={toneLocale}
            sparkDocs={sparkDocs}
            sparkSec={sparkSec}
            sparkApprovals={sparkApprovals}
            sparkCost={sparkCost}
            sparkSaved={sparkSaved}
            spaceBarRows={spaceBarRows}
            modelBarRows={modelBarRows}
            fmtDisplayCents={fmtDisplayCents}
            formatSpaceMetric={formatSpaceMetric}
            formatModelMetric={formatModelMetric}
            onSetPeriod={setPeriod}
            onOpenApprovals={handleOpenApprovals}
            onOpenAuditDrilldown={openAuditDrilldown}
            onNavigateUri={onNavigateUri}
          />

          {/* Band 3: Governance & Operational Health Strip */}
          {overview?.governance_health && (
            <GovernanceHealthStrip
              health={overview.governance_health}
              isZh={isZh}
              onNavigate={(to) => onNavigateUri?.(to)}
            />
          )}
        </>
      )}

      <DashboardPinnedWidgetsSection
        spaces={spaces}
        widgets={widgets}
        setWidgets={setWidgets}
        impact={impact}
        cost={cost}
        hasUsage={hasUsage}
        localPct={localPct}
        locale={locale}
        toneLocale={toneLocale}
        isZh={isZh}
        tokensUnit={tokensUnit}
        fmtDisplayCents={fmtDisplayCents}
        onReload={reload}
        onOpenApprovals={handleOpenApprovals}
        onOpenAuditDrilldown={openAuditDrilldown}
        onNavigateUri={onNavigateUri}
        pinDialogOpen={pinDialogOpen}
        editingWidget={editingWidget}
        onRequestEditWidget={openPinDialogForEdit}
        onClosePinDialog={() => setPinDialogOpen(false)}
      />

      {/* Audit Events Drill-Down Sheet */}
      <AuditDrilldownSheet
        open={auditSheetOpen}
        onClose={() => setAuditSheetOpen(false)}
        initialCategory={auditCategory}
        days={Number(period)}
        spaceSlug={spaceFilter}
        locale={locale}
        toneLocale={toneLocale}
        isZh={isZh}
      />
    </div>
  );
}
