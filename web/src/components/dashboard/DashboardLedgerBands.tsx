import {
  ArrowRight,
  CheckCircle2,
  Clock,
  Coins,
  FileCheck2,
  ShieldAlert,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import type { ReactNode } from "react";

import { ToneBreakdownBar, type ToneBreakdownSegment } from "@/components/tone/breakdown-bar";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneKpiCard } from "@/components/ui/kpi-card";
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { ToneRollingNumber } from "@/components/ui/rolling-number";
import { ToneSkeleton } from "@/components/ui/skeleton";
import type { MetricDeltas } from "@/lib/api-gov-ops";
import { useI18n } from "@/lib/i18n";
import { buildFdbUri, type FdbNavigateHandler } from "@/lib/navigation";
import type { ToneLocale } from "@/lib/tone-format";

import type { AuditDrilldownCategory } from "./AuditDrilldownSheet";
import {
  type DashboardCostLedger,
  type DashboardImpactLedger,
  formatDeltaBadge,
  type PeriodKey,
  type ProportionBarRow,
} from "./dashboard-utils";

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
  emptyAction?: ReactNode;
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
        </div>
      </ToneCard>
    );
  }

  const hasPositiveValue = rows.some((row) => Number.isFinite(row.value) && row.value > 0);
  if (rows.length === 0 || !hasPositiveValue) {
    return (
      <div className="w-full min-w-0 space-y-1.5">
        <div className="px-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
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
    <ToneCard className="min-w-0 max-w-full overflow-hidden p-3.5 sm:p-4">
      <ToneBreakdownBar
        title={title}
        segments={segments}
        valueFormatter={valueFormatter}
        showTotal
        showLegend
        showPercent
        ariaLabel={title}
        locale={toneLocale}
        className="min-w-0 max-w-full [&_button]:min-w-0 [&_button]:max-w-full"
        onSelect={
          onRowClick
            ? (seg) => {
                const matched = rows.find((r) => r.id === seg.id);
                if (matched) onRowClick(matched);
              }
            : undefined
        }
      />
    </ToneCard>
  );
}

export interface DashboardLedgerBandsProps {
  impact: DashboardImpactLedger;
  cost: DashboardCostLedger;
  deltas?: MetricDeltas;
  period: PeriodKey;
  comparisonLabel: string;
  requestsUnit: string;
  hasUsage: boolean;
  localPct: number;
  cacheHitPct: number;
  isInitialLoading: boolean;
  isZh: boolean;
  toneLocale: ToneLocale;
  sparkDocs: number[];
  sparkSec: number[];
  sparkApprovals: number[];
  sparkCost: number[];
  sparkSaved: number[];
  spaceBarRows: ReadonlyArray<ProportionBarRow>;
  modelBarRows: ReadonlyArray<ProportionBarRow>;
  fmtDisplayCents: (cents: number) => string;
  formatSpaceMetric: (value: number) => string;
  formatModelMetric: (value: number) => string;
  onSetPeriod: (period: PeriodKey) => void;
  onOpenApprovals: () => void;
  onOpenAuditDrilldown: (cat: AuditDrilldownCategory) => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function DashboardLedgerBands({
  impact,
  cost,
  deltas,
  period,
  comparisonLabel,
  requestsUnit,
  hasUsage,
  localPct,
  cacheHitPct,
  isInitialLoading,
  isZh,
  toneLocale,
  sparkDocs,
  sparkSec,
  sparkApprovals,
  sparkCost,
  sparkSaved,
  spaceBarRows,
  modelBarRows,
  fmtDisplayCents,
  formatSpaceMetric,
  formatModelMetric,
  onSetPeriod,
  onOpenApprovals,
  onOpenAuditDrilldown,
  onNavigateUri,
}: DashboardLedgerBandsProps) {
  const { t } = useI18n();

  const docsDelta = formatDeltaBadge(deltas?.documents_pct);
  const risksDelta = formatDeltaBadge(deltas?.risks_blocked_pct);
  const apvDelta = formatDeltaBadge(deltas?.approvals_pct);
  const hoursDelta = formatDeltaBadge(deltas?.hours_saved_pct);
  const costDelta = formatDeltaBadge(deltas?.total_cost_pct, true);
  const savedDelta = formatDeltaBadge(deltas?.cache_saved_pct);
  const secDelta = formatDeltaBadge(deltas?.security_events_pct, true);

  return (
    <>
      {/* Band 1: Executive Outcome Impact Ledger */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-secondary)]">
            {t("dashboard.impact.title")}
          </h2>
          <ToneButton variant="ghost" size="xs" onClick={onOpenApprovals}>
            {impact.pending_approvals > 0
              ? isZh
                ? `前往待我拍板 (${impact.pending_approvals})`
                : `Review Pending (${impact.pending_approvals})`
              : t("dashboard.impact.goApprovals")}
            <ArrowRight
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          </ToneButton>
        </div>

        <ToneAnimatedList
          animateOnMount
          disableLayout
          className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4"
        >
          <ToneAnimatedItem staggerIndex={0} className="min-w-0">
            <ToneKpiCard
              label={t("dashboard.impact.docs")}
              value={impact.documents_processed}
              delta={docsDelta?.delta}
              deltaTone={docsDelta?.tone}
              comparison={docsDelta ? comparisonLabel : undefined}
              sparkline={sparkDocs}
              loading={isInitialLoading}
              locale={toneLocale}
              className="tone-card-interactive h-full min-w-0 overflow-hidden p-3 sm:p-[var(--tone-card-p)] max-sm:[&_svg[width='96']]:hidden"
              onClick={() => onOpenAuditDrilldown("impact")}
              icon={
                <FileCheck2
                  aria-hidden="true"
                  className="h-4 w-4"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            />
          </ToneAnimatedItem>
          <ToneAnimatedItem staggerIndex={1} className="min-w-0">
            <ToneKpiCard
              label={t("dashboard.impact.risks")}
              value={impact.risks_blocked}
              delta={risksDelta?.delta}
              deltaTone={risksDelta?.tone}
              comparison={risksDelta ? comparisonLabel : undefined}
              sparkline={sparkSec}
              loading={isInitialLoading}
              locale={toneLocale}
              className="tone-card-interactive h-full min-w-0 overflow-hidden p-3 sm:p-[var(--tone-card-p)] max-sm:[&_svg[width='96']]:hidden"
              onClick={() => onOpenAuditDrilldown("security")}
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
          </ToneAnimatedItem>
          <ToneAnimatedItem staggerIndex={2} className="min-w-0">
            <ToneKpiCard
              label={t("dashboard.impact.decided")}
              value={impact.approvals_decided}
              delta={apvDelta?.delta}
              deltaTone={apvDelta?.tone}
              comparison={
                impact.avg_approval_latency_min > 0
                  ? isZh
                    ? `均耗时 ${impact.avg_approval_latency_min}m`
                    : `avg ${impact.avg_approval_latency_min}m`
                  : apvDelta
                    ? comparisonLabel
                    : undefined
              }
              sparkline={sparkApprovals}
              loading={isInitialLoading}
              locale={toneLocale}
              className="tone-card-interactive h-full min-w-0 overflow-hidden p-3 sm:p-[var(--tone-card-p)] max-sm:[&_svg[width='96']]:hidden"
              status={
                impact.pending_approvals > 0 ? (
                  <ToneBadge tone="warning" className="tone-tabular shrink-0 whitespace-nowrap">
                    {t("dashboard.impact.pending", { count: impact.pending_approvals })}
                  </ToneBadge>
                ) : undefined
              }
              onClick={onOpenApprovals}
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
            />
          </ToneAnimatedItem>
          <ToneAnimatedItem staggerIndex={3} className="min-w-0">
            <ToneKpiCard
              label={t("dashboard.impact.hours")}
              value={impact.estimated_hours_saved}
              decimals={1}
              suffix={` ${t("dashboard.impact.hoursUnit")}`}
              delta={hoursDelta?.delta}
              deltaTone={hoursDelta?.tone}
              comparison={hoursDelta ? comparisonLabel : undefined}
              loading={isInitialLoading}
              locale={toneLocale}
              className="tone-card-interactive h-full min-w-0 overflow-hidden p-3 sm:p-[var(--tone-card-p)]"
              onClick={() => onOpenAuditDrilldown("impact")}
              icon={
                <Clock
                  aria-hidden="true"
                  className="h-4 w-4"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            />
          </ToneAnimatedItem>
        </ToneAnimatedList>
      </section>

      {/* Band 2: Cost & Compute Sovereignty Ledger */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-secondary)]">
            {t("dashboard.cost.title")}
          </h2>
          <span className="tone-tabular inline-flex flex-wrap items-center gap-1 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            <ToneRollingNumber value={cost.total_tokens} locale={toneLocale} />
            <span>tokens</span>
            {hasUsage && cost.total_requests > 0 && (
              <>
                <span>·</span>
                <ToneRollingNumber value={cost.total_requests} locale={toneLocale} />
                <span>{requestsUnit}</span>
              </>
            )}
          </span>
        </div>

        <ToneAnimatedList
          animateOnMount
          disableLayout
          className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4"
        >
          <ToneAnimatedItem staggerIndex={0} className="min-w-0">
            <ToneKpiCard
              label={t("dashboard.cost.total")}
              value={fmtDisplayCents(cost.total_cost_cents)}
              delta={costDelta?.delta}
              deltaTone={costDelta?.tone}
              comparison={costDelta ? comparisonLabel : undefined}
              sparkline={sparkCost}
              loading={isInitialLoading}
              locale={toneLocale}
              className="tone-card-interactive h-full min-w-0 overflow-hidden p-3 sm:p-[var(--tone-card-p)] max-sm:[&_svg[width='96']]:hidden"
              onClick={() => onNavigateUri?.("#/settings?tab=routing")}
              icon={
                <Wallet
                  aria-hidden="true"
                  className="h-4 w-4"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            />
          </ToneAnimatedItem>
          <ToneAnimatedItem staggerIndex={1} className="min-w-0">
            <ToneKpiCard
              label={t("dashboard.cost.cacheSaved")}
              value={fmtDisplayCents(cost.cache_saved_cents)}
              delta={savedDelta?.delta}
              deltaTone={savedDelta?.tone}
              comparison={!hasUsage ? (isZh ? "暂无缓存命中" : "No cache hits yet") : undefined}
              sparkline={sparkSaved}
              loading={isInitialLoading}
              locale={toneLocale}
              className="tone-card-interactive h-full min-w-0 overflow-hidden p-3 sm:p-[var(--tone-card-p)] max-sm:[&_svg[width='96']]:hidden"
              onClick={() => onNavigateUri?.("#/settings?tab=gateway")}
              footer={
                hasUsage ? (
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <span className="truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {isZh ? "缓存命中率" : "Cache hit"}
                    </span>
                    <ToneProgressRing
                      value={cacheHitPct}
                      max={100}
                      size="xs"
                      tone="completion"
                      showValue
                      label={`${isZh ? "缓存命中率" : "Cache hit"} ${cacheHitPct}%`}
                      locale={toneLocale}
                    />
                  </div>
                ) : undefined
              }
              icon={
                <Coins
                  aria-hidden="true"
                  className="h-4 w-4"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            />
          </ToneAnimatedItem>
          {/* Fixed 0-Token bug: never report "云端模型 100%" when total usage == 0 */}
          <ToneAnimatedItem staggerIndex={2} className="min-w-0">
            <ToneKpiCard
              label={t("dashboard.cost.localRatio")}
              value={hasUsage ? localPct : isZh ? "暂无用量" : "No usage"}
              suffix={hasUsage ? "%" : undefined}
              decimals={0}
              animateNumber={hasUsage}
              loading={isInitialLoading}
              locale={toneLocale}
              className="tone-card-interactive h-full min-w-0 overflow-hidden p-3 sm:p-[var(--tone-card-p)]"
              onClick={() => onNavigateUri?.("#/settings?tab=routing")}
              footer={
                hasUsage ? (
                  <div className="flex min-w-0 items-center gap-2 sm:justify-between sm:gap-3">
                    <ToneProgressRing
                      value={localPct}
                      max={100}
                      size="sm"
                      tone="completion"
                      label={`${t("dashboard.cost.localShare")} ${localPct}%`}
                      locale={toneLocale}
                    />
                    <div className="tone-tabular flex min-w-0 flex-1 flex-col gap-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] sm:flex-row sm:items-center sm:justify-between sm:gap-2">
                      <span className="truncate">
                        {t("dashboard.cost.localShare")} {localPct}%
                      </span>
                      <span className="truncate">
                        {t("dashboard.cost.cloudShare")} {100 - localPct}%
                      </span>
                    </div>
                  </div>
                ) : undefined
              }
            />
          </ToneAnimatedItem>
          <ToneAnimatedItem staggerIndex={3} className="min-w-0">
            <ToneKpiCard
              label={t("dashboard.cost.securityEvents")}
              value={cost.security_events}
              delta={secDelta?.delta}
              deltaTone={secDelta?.tone}
              comparison={secDelta ? comparisonLabel : undefined}
              sparkline={sparkSec}
              loading={isInitialLoading}
              locale={toneLocale}
              className="tone-card-interactive h-full min-w-0 overflow-hidden p-3 sm:p-[var(--tone-card-p)] max-sm:[&_svg[width='96']]:hidden"
              onClick={() => onOpenAuditDrilldown("security")}
              icon={
                <ShieldCheck
                  aria-hidden="true"
                  className="h-4 w-4"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            />
          </ToneAnimatedItem>
        </ToneAnimatedList>

        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2">
          <ProportionList
            title={t("dashboard.cost.bySpace")}
            rows={spaceBarRows}
            valueFormatter={formatSpaceMetric}
            emptyTitle={t("dashboard.cost.emptySpace", { days: Number(period) })}
            emptyDescription={t("dashboard.cost.emptySpaceDesc")}
            emptyAction={
              period !== "30" && period !== "90" ? (
                <ToneButton variant="secondary" size="xs" onClick={() => onSetPeriod("30")}>
                  {isZh ? "切换到近 30 天" : "Switch to Last 30d"}
                </ToneButton>
              ) : undefined
            }
            loading={isInitialLoading}
            toneLocale={toneLocale}
            onRowClick={
              onNavigateUri
                ? (row) => {
                    if (row.spaceSlug) {
                      onNavigateUri(buildFdbUri({ spaceSlug: row.spaceSlug, kind: "space" }));
                    }
                  }
                : undefined
            }
          />
          <ProportionList
            title={t("dashboard.cost.byModel")}
            rows={modelBarRows}
            valueFormatter={formatModelMetric}
            emptyTitle={t("dashboard.cost.emptyModel", { days: Number(period) })}
            emptyDescription={t("dashboard.cost.emptyModelDesc")}
            emptyAction={
              period !== "30" && period !== "90" ? (
                <ToneButton variant="secondary" size="xs" onClick={() => onSetPeriod("30")}>
                  {isZh ? "切换到近 30 天" : "Switch to Last 30d"}
                </ToneButton>
              ) : undefined
            }
            loading={isInitialLoading}
            toneLocale={toneLocale}
            onRowClick={() => onNavigateUri?.("#/settings?tab=gateway")}
          />
        </div>
      </section>
    </>
  );
}
