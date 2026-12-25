import { BarChart3, Download, Filter, PieChart, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent, ToneCardHeader, ToneCardTitle } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneKpiCard } from "@/components/ui/kpi-card";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import {
  apiData,
  type TableAggregateResponse,
  type TableColumnSummary,
  type TableQueryFilter,
} from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { DashboardChartKind, DashboardMetricFn, DashboardViewConfig } from "@/lib/tables-ux";
import type { TableField, TableRecord } from "@/types";
import {
  buildDashboardBuckets,
  buildDashboardKpiCards,
  resolveDashboardConfig,
  serializeDashboardBucketsToCsv,
  type DashboardBucketPoint,
} from "./table-dashboard-utils";
import { triggerUrlDownload } from "./table-diff-utils";
import { isFormulaField, isNumericFieldType } from "./table-format";

const CHART_PALETTE_TOKENS = [
  "var(--tone-accent)",
  "var(--tone-success-solid)",
  "var(--tone-warning-solid)",
  "var(--tone-info-solid)",
  "var(--tone-chart-5)",
  "var(--tone-chart-3)",
] as const;

export interface TablesDashboardViewProps {
  tableId: string;
  tableName: string;
  fields: TableField[];
  records: TableRecord[];
  totalRecords: number;
  search?: string;
  serverFilters?: ReadonlyArray<TableQueryFilter>;
  filterConjunction?: "and" | "or";
  dashboardConfig?: DashboardViewConfig;
  onChangeDashboardConfig?: (patch: Partial<DashboardViewConfig>) => void;
  onDrillDownBucket?: (fieldKey: string, value: string) => void;
}

function formatCompactNum(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(1);
}

function DashboardSvgBarChart({
  buckets,
  title,
  onSelectBucket,
}: {
  buckets: ReadonlyArray<DashboardBucketPoint>;
  title: string;
  onSelectBucket?: (bucket: DashboardBucketPoint) => void;
}) {
  const shown = buckets.slice(0, 12);
  const width = 560;
  const height = 220;
  const padLeft = 28;
  const padRight = 20;
  const padTop = 26;
  const padBottom = 38;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const maxVal = Math.max(...shown.map((b) => Math.max(0, b.value)), 1);
  const step = plotW / Math.max(shown.length, 1);
  const barW = Math.max(16, Math.min(48, step * 0.58));
  const baselineY = padTop + plotH;

  return (
    <svg
      role="img"
      aria-label={title}
      viewBox={`0 0 ${width} ${height}`}
      className="h-auto w-full overflow-visible"
    >
      <title>{title}</title>
      {[0, 0.5, 1].map((ratio) => {
        const y = padTop + plotH * (1 - ratio);
        return (
          <line
            key={ratio}
            x1={padLeft}
            y1={y}
            x2={width - padRight}
            y2={y}
            stroke="var(--tone-border)"
            strokeWidth={1}
            strokeDasharray={ratio === 0 ? undefined : "3 3"}
          />
        );
      })}
      {shown.map((pt, idx) => {
        const barH = Math.max(3, (Math.max(0, pt.value) / maxVal) * plotH);
        const cx = padLeft + step * idx + step / 2;
        const x = cx - barW / 2;
        const y = baselineY - barH;
        const fill = CHART_PALETTE_TOKENS[idx % CHART_PALETTE_TOKENS.length];
        const shortLabel = pt.label.length > 10 ? `${pt.label.slice(0, 9)}…` : pt.label;
        return (
          <g
            key={`${pt.rawKey}-${idx}`}
            onClick={() => onSelectBucket?.(pt)}
            className={onSelectBucket ? "cursor-pointer" : undefined}
          >
            <rect x={x} y={y} width={barW} height={barH} rx={4} fill={fill} />
            <text
              x={cx}
              y={Math.max(14, y - 6)}
              textAnchor="middle"
              fontSize={12}
              fill="var(--tone-ink-secondary)"
            >
              {formatCompactNum(pt.value)}
            </text>
            <text
              x={cx}
              y={height - 12}
              textAnchor="middle"
              fontSize={12}
              fill="var(--tone-ink-muted)"
            >
              {shortLabel}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function DashboardSvgDonutChart({
  buckets,
  title,
  onSelectBucket,
}: {
  buckets: ReadonlyArray<DashboardBucketPoint>;
  title: string;
  onSelectBucket?: (bucket: DashboardBucketPoint) => void;
}) {
  const shown = buckets.slice(0, 8);
  const total = shown.reduce((sum, b) => sum + Math.max(0, b.value), 0) || 1;
  const radius = 64;
  const circumference = 2 * Math.PI * radius;
  const segments = shown.reduce<
    Array<{ bucket: DashboardBucketPoint; dash: number; offset: number; color: string }>
  >((acc, bucket, idx) => {
    const prevSum = acc.reduce((s, item) => s + item.dash, 0);
    const dash = (Math.max(0, bucket.value) / total) * circumference;
    acc.push({
      bucket,
      dash,
      offset: -prevSum,
      color: CHART_PALETTE_TOKENS[idx % CHART_PALETTE_TOKENS.length]!,
    });
    return acc;
  }, []);

  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-center sm:justify-around">
      <svg role="img" aria-label={title} viewBox="0 0 180 180" className="h-44 w-44 shrink-0">
        <title>{title}</title>
        <circle
          cx={90}
          cy={90}
          r={radius}
          fill="none"
          stroke="var(--tone-bg-muted)"
          strokeWidth={22}
        />
        {segments.map((seg) => (
          <circle
            key={seg.bucket.rawKey || seg.bucket.label}
            cx={90}
            cy={90}
            r={radius}
            fill="none"
            stroke={seg.color}
            strokeWidth={22}
            strokeDasharray={`${seg.dash} ${circumference}`}
            strokeDashoffset={seg.offset}
            transform="rotate(-90 90 90)"
            onClick={() => onSelectBucket?.(seg.bucket)}
            className={onSelectBucket ? "cursor-pointer" : undefined}
          />
        ))}
        <text
          x={90}
          y={95}
          textAnchor="middle"
          fontSize={16}
          fontWeight={600}
          fill="var(--tone-ink)"
        >
          {formatCompactNum(total)}
        </text>
      </svg>

      <div className="min-w-0 flex-1 space-y-1.5">
        {segments.map((seg) => (
          <button
            key={seg.bucket.rawKey || seg.bucket.label}
            type="button"
            onClick={() => onSelectBucket?.(seg.bucket)}
            className="tone-focus flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] px-2 py-1 text-left text-[length:var(--tone-text-xs)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
          >
            <span className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                style={{ backgroundColor: seg.color }}
                className="h-2.5 w-2.5 shrink-0 rounded-full"
              />
              <span className="truncate font-medium text-[var(--tone-ink)]">
                {seg.bucket.label}
              </span>
            </span>
            <span className="tone-tabular shrink-0 text-[var(--tone-ink-muted)]">
              {formatCompactNum(seg.bucket.value)} ({seg.bucket.sharePct}%)
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function TablesDashboardView({
  tableId,
  tableName,
  fields,
  records,
  totalRecords,
  search,
  serverFilters,
  filterConjunction = "and",
  dashboardConfig = {},
  onChangeDashboardConfig,
  onDrillDownBucket,
}: TablesDashboardViewProps) {
  const { locale, toneLocale, t } = useI18n();
  const [localChartKind, setLocalChartKind] = useState<DashboardChartKind>("bar");
  const [aggData, setAggData] = useState<TableAggregateResponse | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const chartKind: DashboardChartKind = dashboardConfig.chart_kind ?? localChartKind;
  const resolved = useMemo(
    () => resolveDashboardConfig(fields, dashboardConfig),
    [dashboardConfig, fields],
  );

  const filterSig = useMemo(
    () => JSON.stringify({ f: serverFilters ?? [], c: filterConjunction, s: search ?? "" }),
    [filterConjunction, search, serverFilters],
  );

  const requestKey = `${tableId}\0${resolved.groupField?.field_key ?? ""}\0${resolved.metric}\0${resolved.metricField?.field_key ?? ""}\0${filterSig}\0${refreshTick}`;
  const loading = Boolean(tableId && resolved.groupField && loadedKey !== requestKey);

  useEffect(() => {
    if (!tableId || !resolved.groupField) return;
    let active = true;
    const controller = new AbortController();
    const key = requestKey;
    apiData
      .aggregateTableAdvanced(
        tableId,
        {
          group_by: resolved.groupField.field_key,
          metric: resolved.metric,
          agg_fn: resolved.metric,
          ...(resolved.metricField ? { metric_field: resolved.metricField.field_key } : {}),
          ...(search ? { search } : {}),
          ...(serverFilters && serverFilters.length > 0
            ? { filters: [...serverFilters], filter_conjunction: filterConjunction }
            : {}),
          include_column_summaries: true,
        },
        { signal: controller.signal },
      )
      .then((res) => {
        if (active) setAggData(res);
      })
      .catch(() => {
        if (active) setAggData(null);
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [
    filterConjunction,
    requestKey,
    resolved.groupField,
    resolved.metric,
    resolved.metricField,
    search,
    serverFilters,
    tableId,
  ]);

  const buckets = useMemo(
    () =>
      buildDashboardBuckets({
        serverBuckets: aggData?.buckets,
        records,
        groupField: resolved.groupField,
        metric: resolved.metric,
        metricField: resolved.metricField,
        locale,
      }),
    [aggData?.buckets, locale, records, resolved.groupField, resolved.metric, resolved.metricField],
  );

  const kpiCards = useMemo(
    () =>
      buildDashboardKpiCards({
        fields,
        records,
        totalRecords: aggData?.total_count ?? totalRecords,
        columnSummaries: aggData?.column_summaries as
          | Record<string, TableColumnSummary>
          | undefined,
        locale,
      }),
    [aggData?.column_summaries, aggData?.total_count, fields, locale, records, totalRecords],
  );

  const groupFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      fields
        .filter((f) => !isFormulaField(f) && f.type !== "auto_number" && f.type !== "attachment")
        .map((f) => ({ value: f.field_key, label: f.name })),
    [fields],
  );

  const metricFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      fields
        .filter((f) => isNumericFieldType(f) || f.type === "formula" || f.type === "rollup")
        .map((f) => ({ value: f.field_key, label: f.name })),
    [fields],
  );

  const metricOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "count", label: t("tables.dashboard.metric.count") },
      { value: "sum", label: t("tables.dashboard.metric.sum") },
      { value: "avg", label: t("tables.dashboard.metric.avg") },
      { value: "min", label: t("tables.dashboard.metric.min") },
      { value: "max", label: t("tables.dashboard.metric.max") },
    ],
    [t],
  );

  function handleExportCsvSlice() {
    if (buckets.length === 0) return;
    const csv = serializeDashboardBucketsToCsv(
      resolved.groupField?.name ?? "Group",
      resolved.metricField?.name ??
        t(`tables.dashboard.metric.${resolved.metric}` as Parameters<typeof t>[0]),
      buckets,
    );
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    triggerUrlDownload(url, `${tableName || "table"}-dashboard-slice.csv`);
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    toneToast.success(t("tables.dashboard.exportSuccess"));
  }

  function handleDrill(bucket: DashboardBucketPoint) {
    if (!resolved.groupField || !onDrillDownBucket || !bucket.rawKey) return;
    onDrillDownBucket(resolved.groupField.field_key, bucket.rawKey);
  }

  const maxBucketVal = Math.max(...buckets.map((b) => Math.max(0, b.value)), 1);

  return (
    <div className="min-w-0 max-w-full space-y-4">
      {/* KPI Summary Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {kpiCards.map((kpi) => (
          <ToneKpiCard
            key={kpi.id}
            label={kpi.label}
            value={kpi.value}
            prefix={kpi.prefix}
            suffix={kpi.suffix}
            decimals={kpi.decimals}
            comparison={kpi.sublabel}
            animateNumber={false}
            locale={toneLocale}
          />
        ))}
      </div>

      {/* Dashboard Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {groupFieldOptions.length > 0 && (
            <div className="w-40">
              <ToneSelect
                size="sm"
                locale={toneLocale}
                value={resolved.groupField?.field_key ?? ""}
                options={groupFieldOptions}
                aria-label={t("tables.dashboard.groupBy")}
                onValueChange={(val) => onChangeDashboardConfig?.({ group_by: val })}
              />
            </div>
          )}
          <div className="w-32">
            <ToneSelect
              size="sm"
              locale={toneLocale}
              value={resolved.metric}
              options={metricOptions}
              aria-label={t("tables.dashboard.metricLabel")}
              onValueChange={(val) =>
                onChangeDashboardConfig?.({ metric: val as DashboardMetricFn })
              }
            />
          </div>
          {resolved.metric !== "count" && metricFieldOptions.length > 0 && (
            <div className="w-40">
              <ToneSelect
                size="sm"
                locale={toneLocale}
                value={resolved.metricField?.field_key ?? ""}
                options={metricFieldOptions}
                aria-label={t("tables.dashboard.metricField")}
                onValueChange={(val) => onChangeDashboardConfig?.({ metric_field: val })}
              />
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ToneSegmentedControl
            size="sm"
            variant="track"
            locale={toneLocale}
            aria-label={t("tables.dashboard.chartTypeAria")}
            value={chartKind}
            onChange={(val) => {
              const next = val as DashboardChartKind;
              setLocalChartKind(next);
              onChangeDashboardConfig?.({ chart_kind: next });
            }}
            options={[
              {
                value: "bar",
                label: t("tables.dashboard.chart.bar"),
                icon: (
                  <BarChart3
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ),
              },
              {
                value: "hbar",
                label: t("tables.dashboard.chart.hbar"),
              },
              {
                value: "donut",
                label: t("tables.dashboard.chart.donut"),
                icon: (
                  <PieChart
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ),
              },
            ]}
          />
          <ToneButton
            variant="secondary"
            size="xs"
            onClick={() => setRefreshTick((n) => n + 1)}
            aria-label={t("tables.dashboard.refresh")}
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
          <ToneButton
            variant="secondary"
            size="xs"
            disabled={buckets.length === 0}
            onClick={handleExportCsvSlice}
            className="gap-1.5"
          >
            <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            <span>{t("tables.dashboard.exportSlice")}</span>
          </ToneButton>
        </div>
      </div>

      {/* Main Chart Card */}
      <ToneCard radius="lg">
        <ToneCardHeader className="items-center justify-between gap-2 pb-2">
          <div className="flex items-center gap-2">
            <ToneCardTitle className="text-[length:var(--tone-text-sm)]">
              {resolved.groupField
                ? t("tables.dashboard.chartTitle", {
                    group: resolved.groupField.name,
                    metric:
                      resolved.metricField?.name ??
                      t(`tables.dashboard.metric.${resolved.metric}` as Parameters<typeof t>[0]),
                  })
                : t("tables.dashboard.defaultTitle")}
            </ToneCardTitle>
            {onDrillDownBucket && buckets.length > 0 && (
              <ToneBadge tone="neutral" size="sm">
                <Filter className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("tables.dashboard.drillHint")}
              </ToneBadge>
            )}
          </div>
        </ToneCardHeader>

        <ToneCardContent>
          {loading ? (
            <div className="space-y-3 py-4">
              <ToneSkeleton className="h-44 w-full" />
            </div>
          ) : buckets.length === 0 ? (
            <ToneEmptyState
              compact
              icon={
                <BarChart3
                  className="h-7 w-7 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
              title={t("tables.dashboard.emptyTitle")}
              description={t("tables.dashboard.emptyDesc")}
            />
          ) : chartKind === "bar" ? (
            <DashboardSvgBarChart
              buckets={buckets}
              title={tableName}
              onSelectBucket={onDrillDownBucket ? handleDrill : undefined}
            />
          ) : chartKind === "donut" ? (
            <DashboardSvgDonutChart
              buckets={buckets}
              title={tableName}
              onSelectBucket={onDrillDownBucket ? handleDrill : undefined}
            />
          ) : (
            <div className="space-y-2.5">
              {buckets.slice(0, 15).map((b, idx) => {
                const pct = Math.max(2, (Math.max(0, b.value) / maxBucketVal) * 100);
                const fill = CHART_PALETTE_TOKENS[idx % CHART_PALETTE_TOKENS.length];
                return (
                  <button
                    key={`${b.rawKey}-${idx}`}
                    type="button"
                    onClick={() => handleDrill(b)}
                    className="tone-focus block w-full space-y-1 rounded-[var(--tone-radius-sm)] p-1.5 text-left transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
                  >
                    <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-xs)]">
                      <span className="truncate font-medium text-[var(--tone-ink)]">{b.label}</span>
                      <span className="tone-tabular shrink-0 text-[var(--tone-ink-muted)]">
                        {formatCompactNum(b.value)} · {b.sharePct}%
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--tone-bg-muted)]">
                      <div
                        style={{ width: `${pct}%`, backgroundColor: fill }}
                        className="h-full rounded-full"
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </ToneCardContent>
      </ToneCard>
    </div>
  );
}
