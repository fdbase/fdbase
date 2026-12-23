import { Coins, Cpu, TrendingUp, Zap } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneKpiCard } from "@/components/ui/kpi-card";
import { ToneMeter } from "@/components/ui/meter";
import { ToneRollingNumber } from "@/components/ui/rolling-number";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSkeleton } from "@/components/ui/skeleton";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import {
  apiSettingsOps,
  type DailyUsagePoint,
  type UsageSummaryExtended,
} from "@/lib/api-settings-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { SpaceSummary } from "@/types";

export interface SettingsUsageTabProps {
  spaces?: SpaceSummary[];
  refreshTick?: number;
}

type WindowDays = "7" | "30";

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

function formatCurrencyFromCents(cents: number, currency: string): string {
  const symbol = currency === "CNY" ? "¥" : "$";
  const amount = (Number.isFinite(cents) ? cents : 0) / 100;
  return `${symbol}${amount.toFixed(amount >= 100 ? 0 : 2)}`;
}

function formatCurrencyFromMicros(micros: number, currency: string): string {
  const symbol = currency === "CNY" ? "¥" : "$";
  const amount = (Number.isFinite(micros) ? micros : 0) / 1_000_000;
  return `${symbol}${amount.toFixed(amount >= 10 ? 2 : 4)}`;
}

function DailyTrendSvg({
  series,
  currency,
  isZh,
}: {
  series: DailyUsagePoint[];
  currency: string;
  isZh: boolean;
}) {
  if (series.length === 0) return null;
  const maxTokens = Math.max(1, ...series.map((p) => p.total_tokens));
  const width = 640;
  const height = 140;
  const padX = 12;
  const padY = 14;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;
  const barGap = 4;
  const barW = Math.max(6, Math.min(28, plotW / series.length - barGap));
  const stepX = plotW / Math.max(1, series.length);

  return (
    <div className="min-w-0 space-y-2">
      <div className="w-full max-w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="h-36 w-full min-w-[320px]"
          role="img"
          aria-label={isZh ? "每日 Token 用量趋势图" : "Daily token usage trend"}
        >
          <line
            x1={padX}
            y1={height - padY}
            x2={width - padX}
            y2={height - padY}
            stroke="var(--tone-border-subtle)"
            strokeWidth="1"
          />
          {series.map((pt, idx) => {
            const ratio = pt.total_tokens / maxTokens;
            const barH = Math.max(3, Math.round(ratio * plotH));
            const x = padX + idx * stepX + (stepX - barW) / 2;
            const y = height - padY - barH;
            const cachedRatio =
              pt.total_tokens > 0 ? Math.min(1, pt.cached_tokens / pt.total_tokens) : 0;
            const cachedH = Math.round(barH * cachedRatio);
            return (
              <g key={pt.date}>
                <title>
                  {`${pt.date}: ${formatCompactTokens(pt.total_tokens)} tokens · ${formatCurrencyFromCents(pt.cost_cents, currency)} (${pt.requests} req)`}
                </title>
                <rect
                  x={x}
                  y={y}
                  width={barW}
                  height={barH}
                  rx="3"
                  fill="var(--tone-ink-secondary)"
                  opacity="0.28"
                />
                {cachedH > 0 && (
                  <rect
                    x={x}
                    y={height - padY - cachedH}
                    width={barW}
                    height={cachedH}
                    rx="3"
                    fill="var(--tone-success)"
                    opacity="0.72"
                  />
                )}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
        <span className="tone-tabular font-mono">
          {series[0]?.date} → {series[series.length - 1]?.date}
        </span>
        <span className="inline-flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-[var(--tone-ink-secondary)] opacity-40" />
            {isZh ? "总 Token" : "Total Tokens"}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-[var(--tone-success)] opacity-80" />
            {isZh ? "缓存命中" : "Cached"}
          </span>
        </span>
      </div>
    </div>
  );
}

export function SettingsUsageTab({ spaces = [], refreshTick = 0 }: SettingsUsageTabProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  const [days, setDays] = useState<WindowDays>("7");
  const [report, setReport] = useState<UsageSummaryExtended | null>(null);
  const [loadedKey, setLoadedKey] = useState("");
  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const queryKey = `${days}|${refreshTick}|${localRefreshTick}`;
  const loading = loadedKey !== queryKey;

  const spaceNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of spaces) {
      map.set(s.id, s.name || s.slug);
    }
    return map;
  }, [spaces]);

  const windowOptions = useMemo<ReadonlyArray<ToneSegmentedOption<WindowDays>>>(
    () => [
      { value: "7", label: isZh ? "近 7 天" : "Last 7d" },
      { value: "30", label: isZh ? "近 30 天" : "Last 30d" },
    ],
    [isZh],
  );

  useEffect(() => {
    let active = true;
    const key = queryKey;
    apiSettingsOps
      .getUsageSummaryExtended(Number(days))
      .then((res) => {
        if (!active) return;
        setReport(res);
        setError(null);
      })
      .catch((err) => {
        if (!active) return;
        setError(formatHumanError(err, t, "settings.loadFailed").message);
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });
    return () => {
      active = false;
    };
  }, [days, queryKey, t]);

  const currency = report?.base_currency || "USD";
  const cacheHitRate =
    report && report.total_prompt_tokens > 0
      ? Math.round((report.total_cached_tokens / report.total_prompt_tokens) * 100)
      : 0;

  return (
    <div className="min-w-0 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {isZh
            ? "按组织汇总模型网关请求、Token 消耗、提示词缓存节省与槽位日预算水位"
            : "Organization gateway requests, token volume, prompt-cache savings, and alias daily budget usage"}
        </span>
        <ToneSegmentedControl
          size="sm"
          options={windowOptions}
          value={days}
          onChange={setDays}
          aria-label={isZh ? "统计周期" : "Usage window"}
        />
      </div>

      {error && (
        <ToneAlert
          tone="destructive"
          title={isZh ? "加载模型用量失败" : "Failed to load usage report"}
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton
              size="xs"
              variant="secondary"
              onClick={() => setLocalRefreshTick((n) => n + 1)}
            >
              {isZh ? "重试" : "Retry"}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {loading && !report ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {[0, 1, 2, 3].map((idx) => (
            <ToneCard key={idx} className="p-4">
              <ToneSkeleton variant="text" className="h-3 w-20" />
              <ToneSkeleton variant="text" className="mt-3 h-7 w-28" />
            </ToneCard>
          ))}
        </div>
      ) : !report || report.total_requests === 0 ? (
        <ToneEmptyState
          illustration="empty"
          title={isZh ? "暂无模型用量记录" : "No model usage yet"}
          description={
            isZh
              ? "在「模型网关」配置并启用上游模型后，AI 对话、会议转写与自动流程的 Token 消耗及成本将在此实时汇聚。"
              : "Configure a provider in Model Gateway to see live token volume, cache savings, and cost breakdowns here."
          }
        />
      ) : (
        <>
          {/* 4-Card KPI Strip */}
          <ToneAnimatedList
            animateOnMount
            disableLayout
            className="grid grid-cols-2 gap-3 lg:grid-cols-4"
          >
            <ToneAnimatedItem staggerIndex={0} className="min-w-0">
              <ToneKpiCard
                label={isZh ? `估算成本 (${currency})` : `Est. Spend (${currency})`}
                value={formatCurrencyFromCents(report.total_cost_cents, currency)}
                locale={toneLocale}
                className="tone-card-interactive h-full"
                icon={
                  <Coins className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                }
              />
            </ToneAnimatedItem>
            <ToneAnimatedItem staggerIndex={1} className="min-w-0">
              <ToneKpiCard
                label={isZh ? "总 Token 消耗" : "Total Tokens"}
                value={formatCompactTokens(report.total_tokens)}
                locale={toneLocale}
                className="tone-card-interactive h-full"
                icon={
                  <Cpu className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                }
              />
            </ToneAnimatedItem>
            <ToneAnimatedItem staggerIndex={2} className="min-w-0">
              <ToneKpiCard
                label={isZh ? "提示词缓存节省" : "Cache Savings"}
                value={formatCurrencyFromCents(report.cache_saved_cents, currency)}
                comparison={isZh ? `命中率 ${cacheHitRate}%` : `${cacheHitRate}% hit`}
                locale={toneLocale}
                className="tone-card-interactive h-full"
                icon={
                  <Zap className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                }
              />
            </ToneAnimatedItem>
            <ToneAnimatedItem staggerIndex={3} className="min-w-0">
              <ToneKpiCard
                label={isZh ? "网关调用次数" : "Gateway Requests"}
                value={report.total_requests}
                locale={toneLocale}
                className="tone-card-interactive h-full"
                icon={
                  <TrendingUp
                    className="h-4 w-4"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                }
              />
            </ToneAnimatedItem>
          </ToneAnimatedList>

          {/* Daily Trend */}
          {report.daily_series && report.daily_series.length > 0 && (
            <ToneSettingsSection title={isZh ? "每日用量趋势" : "Daily Token Trend"} bordered>
              <DailyTrendSvg series={report.daily_series} currency={currency} isZh={isZh} />
            </ToneSettingsSection>
          )}

          {/* Today's Per-Alias Budget Watermarks */}
          {report.by_alias_today &&
            report.by_alias_today.some((a) => (a.daily_budget_micros ?? 0) > 0) && (
              <ToneSettingsSection
                title={isZh ? "路由槽位今日预算水位" : "Alias Daily Budget Watermark"}
                bordered
              >
                <div className="space-y-3">
                  {report.by_alias_today
                    .filter((a) => (a.daily_budget_micros ?? 0) > 0)
                    .map((a) => {
                      const budget = a.daily_budget_micros ?? 1;
                      const cur = a.pricing_currency || currency;
                      return (
                        <ToneMeter
                          key={a.alias}
                          value={a.cost_micros}
                          min={0}
                          max={budget}
                          tone="usage"
                          size="sm"
                          label={`${a.alias} (${a.requests} ${isZh ? "次" : "req"})`}
                          formatValue={() =>
                            `${formatCurrencyFromMicros(a.cost_micros, cur)} / ${formatCurrencyFromMicros(budget, cur)}`
                          }
                          locale={toneLocale}
                        />
                      );
                    })}
                </div>
              </ToneSettingsSection>
            )}

          {/* Breakdown Tables */}
          <div className="grid min-w-0 gap-5 lg:grid-cols-2">
            <ToneSettingsSection
              title={isZh ? "按模型消耗排行" : "Spend by Model"}
              bordered
              contentClassName="p-0"
              className="min-w-0"
            >
              {report.by_model.length === 0 ? (
                <p className="px-5 py-4 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {isZh ? "暂无按模型统计" : "No model breakdown"}
                </p>
              ) : (
                <div className="w-full max-w-full overflow-x-auto">
                  <ToneTable bordered={false} density="compact">
                    <ToneTableHeader>
                      <ToneTableRow>
                        <ToneTableHead>{isZh ? "模型" : "Model"}</ToneTableHead>
                        <ToneTableHead className="text-right">
                          {isZh ? "调用" : "Req"}
                        </ToneTableHead>
                        <ToneTableHead className="text-right">Tokens</ToneTableHead>
                        <ToneTableHead className="text-right">
                          {isZh ? "成本" : "Cost"}
                        </ToneTableHead>
                      </ToneTableRow>
                    </ToneTableHeader>
                    <ToneTableBody>
                      {report.by_model.slice(0, 15).map((m) => (
                        <ToneTableRow key={`${m.model}-${m.original_currency}`}>
                          <ToneTableCell className="max-w-[160px] truncate font-mono text-[length:var(--tone-text-xs)]">
                            {m.model}
                          </ToneTableCell>
                          <ToneTableCell className="tone-tabular whitespace-nowrap text-right">
                            <ToneRollingNumber value={m.requests} locale={toneLocale} />
                          </ToneTableCell>
                          <ToneTableCell className="tone-tabular whitespace-nowrap text-right">
                            <ToneRollingNumber
                              value={formatCompactTokens(m.total_tokens)}
                              locale={toneLocale}
                            />
                          </ToneTableCell>
                          <ToneTableCell className="tone-tabular whitespace-nowrap text-right font-medium">
                            <ToneRollingNumber
                              value={formatCurrencyFromCents(m.cost_cents, currency)}
                              locale={toneLocale}
                            />
                          </ToneTableCell>
                        </ToneTableRow>
                      ))}
                    </ToneTableBody>
                  </ToneTable>
                </div>
              )}
            </ToneSettingsSection>

            <ToneSettingsSection
              title={isZh ? "按空间消耗排行" : "Spend by Space"}
              bordered
              contentClassName="p-0"
              className="min-w-0"
            >
              {report.by_space.length === 0 ? (
                <p className="px-5 py-4 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {isZh ? "暂无按空间统计" : "No space breakdown"}
                </p>
              ) : (
                <div className="w-full max-w-full overflow-x-auto">
                  <ToneTable bordered={false} density="compact">
                    <ToneTableHeader>
                      <ToneTableRow>
                        <ToneTableHead>{isZh ? "空间" : "Space"}</ToneTableHead>
                        <ToneTableHead className="text-right">
                          {isZh ? "调用" : "Req"}
                        </ToneTableHead>
                        <ToneTableHead className="text-right">Tokens</ToneTableHead>
                        <ToneTableHead className="text-right">
                          {isZh ? "成本" : "Cost"}
                        </ToneTableHead>
                      </ToneTableRow>
                    </ToneTableHeader>
                    <ToneTableBody>
                      {report.by_space.slice(0, 15).map((s) => (
                        <ToneTableRow key={s.space_id || "__org__"}>
                          <ToneTableCell className="max-w-[160px] truncate">
                            {s.space_id ? (
                              spaceNameMap.get(s.space_id) || (
                                <span className="font-mono text-[length:var(--tone-text-xs)]">
                                  {s.space_id.slice(0, 8)}…
                                </span>
                              )
                            ) : (
                              <ToneBadge tone="neutral">{isZh ? "组织级" : "Org-wide"}</ToneBadge>
                            )}
                          </ToneTableCell>
                          <ToneTableCell className="tone-tabular whitespace-nowrap text-right">
                            {s.requests.toLocaleString()}
                          </ToneTableCell>
                          <ToneTableCell className="tone-tabular whitespace-nowrap text-right">
                            {formatCompactTokens(s.total_tokens)}
                          </ToneTableCell>
                          <ToneTableCell className="tone-tabular whitespace-nowrap text-right font-medium">
                            {formatCurrencyFromCents(s.cost_cents, currency)}
                          </ToneTableCell>
                        </ToneTableRow>
                      ))}
                    </ToneTableBody>
                  </ToneTable>
                </div>
              )}
            </ToneSettingsSection>
          </div>
        </>
      )}
    </div>
  );
}

export default SettingsUsageTab;
