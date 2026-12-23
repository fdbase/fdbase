import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Coins,
  Download,
  FileCheck2,
  Pencil,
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
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { ToneRollingNumber } from "@/components/ui/rolling-number";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { apiGovOps, type DashboardOverviewResponse } from "@/lib/api-gov-ops";
import { apiOps, type DashboardWidgetItem, useOpsT } from "@/lib/api-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { buildFdbUri, formatFdbUriLabel, type FdbNavigateHandler } from "@/lib/navigation";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";
import type { GlobalSearchHit, SpaceSummary } from "@/types";

import { AuditDrilldownSheet, type AuditDrilldownCategory } from "./dashboard/AuditDrilldownSheet";
import { DashboardBriefCard } from "./dashboard/DashboardBriefCard";
import { GovernanceHealthStrip } from "./dashboard/GovernanceHealthStrip";

export interface DashboardViewProps {
  spaces?: SpaceSummary[];
  baseCurrencyFallback?: string;
  onGoToApprovals?: () => void;
  onNavigateUri?: FdbNavigateHandler;
}

type PeriodKey = "1" | "7" | "30" | "90";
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

interface ProportionBarRow {
  id: string;
  label: string;
  sublabel?: string;
  value: number;
  valueText: string;
  spaceSlug?: string;
}

// Indicative display FX rates relative to USD for boss multi-currency viewing
const FX_PER_USD: Readonly<Record<string, number>> = {
  USD: 1,
  CNY: 7.2,
  EUR: 0.92,
  HKD: 7.8,
  JPY: 154,
};

function convertCentsForDisplay(cents: number, fromCurrency: string, toCurrency: string): number {
  const from = (fromCurrency || "USD").toUpperCase();
  const to = (toCurrency || from).toUpperCase();
  if (from === to) return cents;
  const fromRate = FX_PER_USD[from];
  const toRate = FX_PER_USD[to];
  if (!fromRate || !toRate) return cents;
  return Math.round((cents / fromRate) * toRate);
}

function formatCurrencyFromCents(cents: number, currency: string, locale: string): string {
  const amount = cents / 100;
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: currency || "USD",
      minimumFractionDigits: currency === "JPY" ? 0 : 2,
      maximumFractionDigits: currency === "JPY" ? 0 : 2,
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

function formatDeltaBadge(
  pct: number | undefined,
  invertGood = false,
): { delta: string; tone: "success" | "danger" | "neutral" } | null {
  if (pct === undefined || pct === null || !Number.isFinite(pct)) return null;
  if (Math.abs(pct) < 0.1) return { delta: "0%", tone: "neutral" };
  const sign = pct > 0 ? "+" : "";
  const isPositive = pct > 0;
  const tone = invertGood ? (isPositive ? "danger" : "success") : isPositive ? "success" : "danger";
  return { delta: `${sign}${pct.toFixed(0)}%`, tone };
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

  // Pin / Edit widget dialog state
  const [pinDialogOpen, setPinDialogOpen] = useState(false);
  const [editingWidgetId, setEditingWidgetId] = useState<string | null>(null);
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
              const nowIso = new Date().toISOString();
              const hasUsage = (legacy.cost_ledger.total_tokens ?? 0) > 0;
              setOverview({
                ledger: {
                  org_id: "",
                  base_currency: legacy.base_currency || baseCurrencyFallback,
                  days,
                  since: nowIso,
                  generated_at: nowIso,
                  cost_ledger: {
                    total_cost_cents: legacy.cost_ledger.total_cost_cents,
                    total_tokens: legacy.cost_ledger.total_tokens,
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    cached_tokens: 0,
                    cache_hit_ratio: 0,
                    total_requests: 0,
                    cache_saved_cents: legacy.cost_ledger.cache_saved_cents,
                    local_requests: 0,
                    local_ratio: legacy.cost_ledger.local_ratio,
                    has_usage: hasUsage,
                    by_space: legacy.cost_ledger.by_space.map((s) => ({
                      space_id: s.space_id || "",
                      space_slug: s.space_slug || "",
                      space_name: s.space_name || s.name || s.space_slug || "",
                      requests: s.requests || 0,
                      total_tokens: s.total_tokens || 0,
                      cost_cents: s.cost_cents,
                      cache_saved_cents: 0,
                    })),
                    by_model: legacy.cost_ledger.by_model.map((m) => ({
                      model: m.model,
                      requests: m.requests || 0,
                      total_tokens: m.total_tokens || 0,
                      cost_cents: m.cost_cents,
                      cache_saved_cents: 0,
                    })),
                    security_events: legacy.cost_ledger.security_events,
                  },
                  impact_ledger: {
                    documents_processed: legacy.impact_ledger.documents_processed,
                    risks_blocked: legacy.impact_ledger.risks_blocked,
                    approvals_created: 0,
                    approvals_decided: legacy.impact_ledger.approvals_decided,
                    approvals_approved: 0,
                    approvals_rejected: 0,
                    pending_approvals: legacy.impact_ledger.pending_approvals,
                    expiring_soon_approvals: 0,
                    overdue_approvals: 0,
                    avg_approval_latency_min: 0,
                    ai_drafts_accepted: 0,
                    ai_drafts_edited: 0,
                    estimated_hours_saved: legacy.impact_ledger.estimated_hours_saved,
                    total_audit_events: 0,
                  },
                },
                governance_health: {
                  status: "healthy",
                  pending_approvals: legacy.impact_ledger.pending_approvals,
                  expiring_soon_approvals: 0,
                  overdue_approvals: 0,
                  security_events_7d: legacy.cost_ledger.security_events,
                  dead_letter_jobs: 0,
                  failed_workflow_runs_24h: 0,
                  backup_status: "unavailable",
                },
                brief: {
                  generated_at: nowIso,
                  days,
                  headline_zh: `近 ${days} 天处理 ${legacy.impact_ledger.documents_processed} 份资料，拦截 ${legacy.impact_ledger.risks_blocked} 次风险。`,
                  headline_en: `Last ${days}d: ${legacy.impact_ledger.documents_processed} docs processed, ${legacy.impact_ledger.risks_blocked} risks blocked.`,
                  highlights_zh: [],
                  highlights_en: [],
                  alerts: [],
                  ask_ai_prompt_zh: "分析当前经营看板指标并给出优化建议",
                  ask_ai_prompt_en:
                    "Analyze executive dashboard metrics and recommend optimizations",
                },
              });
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
  const deltas = ledger?.deltas;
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

  const spaceBarRows = useMemo<ReadonlyArray<ProportionBarRow>>(
    () =>
      cost.by_space.slice(0, 6).map((item, idx) => ({
        id: item.space_id || item.space_slug || `space-${idx}`,
        label: item.space_name || item.space_slug || `Space ${idx + 1}`,
        sublabel: `${formatNumber(item.total_tokens, locale)} ${tokensUnit}`,
        value: spaceUsesCost ? item.cost_cents : item.total_tokens,
        valueText: fmtDisplayCents(item.cost_cents),
        spaceSlug: item.space_slug,
      })),
    [cost.by_space, fmtDisplayCents, locale, spaceUsesCost, tokensUnit],
  );

  const modelBarRows = useMemo<ReadonlyArray<ProportionBarRow>>(
    () =>
      cost.by_model.slice(0, 6).map((item, idx) => ({
        id: `${item.model}-${idx}`,
        label: item.model,
        sublabel: `${formatNumber(item.total_tokens, locale)} ${tokensUnit}${item.requests ? ` · ${formatNumber(item.requests, locale)} ${requestsUnit}` : ""}`,
        value: modelUsesCost ? item.cost_cents : item.total_tokens,
        valueText: fmtDisplayCents(item.cost_cents),
      })),
    [cost.by_model, fmtDisplayCents, locale, modelUsesCost, requestsUnit, tokensUnit],
  );

  const formatSpaceMetric = useCallback(
    (v: number) =>
      spaceUsesCost ? fmtDisplayCents(v) : `${formatNumber(Math.round(v), locale)} ${tokensUnit}`,
    [fmtDisplayCents, locale, spaceUsesCost, tokensUnit],
  );

  const formatModelMetric = useCallback(
    (v: number) =>
      modelUsesCost ? fmtDisplayCents(v) : `${formatNumber(Math.round(v), locale)} ${tokensUnit}`,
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

  const handleExportMarkdown = useCallback(() => {
    const md = [
      `# ${isZh ? "经营与治理简报" : "Executive Governance Report"} (${period}d)`,
      "",
      `- ${isZh ? "统计币种" : "Currency"}: ${activeCurrency}`,
      `- ${isZh ? "处理文档与会议" : "Docs & Meetings"}: ${impact.documents_processed}`,
      `- ${isZh ? "风险拦截" : "Risks Blocked"}: ${impact.risks_blocked}`,
      `- ${isZh ? "已拍板审批" : "Approvals Decided"}: ${impact.approvals_decided} (${isZh ? "待审" : "Pending"}: ${impact.pending_approvals})`,
      `- ${isZh ? "预计节省工时" : "Est. Hours Saved"}: ${impact.estimated_hours_saved.toFixed(1)}h`,
      `- ${isZh ? "模型总消耗" : "Total Model Spend"}: ${fmtDisplayCents(cost.total_cost_cents)} (${formatNumber(cost.total_tokens, locale)} tokens)`,
      `- ${isZh ? "缓存节省" : "Cache Saved"}: ${fmtDisplayCents(cost.cache_saved_cents)} (${cacheHitPct}%)`,
      `- ${isZh ? "安全与风控事件" : "Security Events"}: ${cost.security_events}`,
    ].join("\n");
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `fdbase-executive-brief-${period}d.md`;
    a.click();
    URL.revokeObjectURL(url);
    toneToast.success(isZh ? "已导出 Markdown 经营简报" : "Exported Markdown brief");
  }, [activeCurrency, cacheHitPct, cost, fmtDisplayCents, impact, isZh, locale, period]);

  // Pin Widget Search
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
          if (!cancelled) setPinSearchState({ query: q, hits: res.items ?? [], settled: true });
        })
        .catch(() => {
          if (!cancelled) setPinSearchState({ query: q, hits: [], settled: true });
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

  const widgetKindOptions: ReadonlyArray<ToneSelectOption> = [
    { value: "quick_link", label: tOps("ops.dashboard.widgetKind.quick_link") },
    { value: "kpi_metric", label: tOps("ops.dashboard.widgetKind.kpi_metric") },
    { value: "approval_watch", label: tOps("ops.dashboard.widgetKind.approval_watch") },
  ];

  const metricOptions: ReadonlyArray<ToneSelectOption> = [
    { value: "pending_approvals", label: t("dashboard.widget.metric.pending_approvals") },
    { value: "approvals_decided", label: t("dashboard.widget.metric.approvals_decided") },
    { value: "documents_processed", label: t("dashboard.widget.metric.documents_processed") },
    { value: "risks_blocked", label: t("dashboard.widget.metric.risks_blocked") },
    { value: "estimated_hours_saved", label: t("dashboard.widget.metric.estimated_hours_saved") },
    { value: "total_cost_cents", label: t("dashboard.widget.metric.total_cost_cents") },
    { value: "total_tokens", label: t("dashboard.widget.metric.total_tokens") },
    { value: "local_ratio", label: t("dashboard.widget.metric.local_ratio") },
    { value: "security_events", label: t("dashboard.widget.metric.security_events") },
  ];

  const quickTargetOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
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
    const spaceOpts = spaces.map((sp) => ({
      value: buildFdbUri({ spaceSlug: sp.slug, kind: "space" }),
      label: `${t("nav.vault")} · ${sp.name}`,
    }));
    return [...builtIn, ...spaceOpts];
  }, [spaces, t]);

  function openPinDialogForEdit(widget?: DashboardWidgetItem) {
    if (widget) {
      const cfg = widget.config_json ?? {};
      setEditingWidgetId(widget.id);
      setPinKind(widget.kind || "quick_link");
      setPinTitle(typeof cfg.title === "string" ? cfg.title : "");
      setPinUri(typeof cfg.uri === "string" ? cfg.uri : "");
      setPinTargetLabel(typeof cfg.target_label === "string" ? cfg.target_label : "");
      setPinMetricKey(
        (typeof cfg.metric_key === "string"
          ? cfg.metric_key
          : "pending_approvals") as PinnedMetricKey,
      );
      setPinNote(typeof cfg.note === "string" ? cfg.note : "");
    } else {
      setEditingWidgetId(null);
      setPinKind("quick_link");
      setPinTitle("");
      setPinUri("");
      setPinTargetLabel("");
      setPinMetricKey("pending_approvals");
      setPinNote("");
    }
    setPinSearchQuery("");
    setPinSearchState({ query: "", hits: [], settled: true });
    setPinDialogOpen(true);
  }

  async function handleSavePinWidget() {
    if (savingPin || !pinTitle.trim()) return;
    setSavingPin(true);
    try {
      const existing = editingWidgetId ? widgets.find((w) => w.id === editingWidgetId) : undefined;
      const saved = await apiOps.upsertDashboardWidget({
        id: editingWidgetId ?? undefined,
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
        position: existing?.position ?? widgets.length + 1,
      });
      setWidgets((prev) =>
        editingWidgetId
          ? prev.map((w) => (w.id === editingWidgetId ? saved : w))
          : [...prev, saved],
      );
      setPinDialogOpen(false);
      toneToast.success(
        editingWidgetId
          ? isZh
            ? "已更新固定组件"
            : "Widget updated"
          : tOps("ops.dashboard.widgetPinnedToast"),
      );
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "dashboard.loadFailed").message);
    } finally {
      setSavingPin(false);
    }
  }

  async function handleMoveWidget(index: number, delta: -1 | 1) {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= widgets.length) return;
    const next = [...widgets];
    const [moved] = next.splice(index, 1);
    next.splice(targetIdx, 0, moved);
    setWidgets(next);
    try {
      await Promise.all([
        apiOps.upsertDashboardWidget({
          id: next[index].id,
          kind: next[index].kind,
          config_json: next[index].config_json ?? {},
          layout_json: next[index].layout_json,
          position: index + 1,
        }),
        apiOps.upsertDashboardWidget({
          id: next[targetIdx].id,
          kind: next[targetIdx].kind,
          config_json: next[targetIdx].config_json ?? {},
          layout_json: next[targetIdx].layout_json,
          position: targetIdx + 1,
        }),
      ]);
    } catch {
      reload();
    }
  }

  async function handleDeleteWidget(widget: DashboardWidgetItem) {
    if (removingWidgetId) return;
    setRemovingWidgetId(widget.id);
    const snapshotPos = widget.position ?? 1;
    try {
      await apiOps.deleteDashboardWidget(widget.id);
      setWidgets((prev) => prev.filter((w) => w.id !== widget.id));
      toneToast.success(tOps("ops.dashboard.widgetRemovedToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void apiOps
              .upsertDashboardWidget({
                kind: widget.kind,
                config_json: widget.config_json ?? {},
                layout_json: widget.layout_json,
                position: snapshotPos,
              })
              .then((restored) => {
                setWidgets((prev) =>
                  [...prev, restored].sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
                );
                toneToast.success(tOps("ops.dashboard.widgetPinnedToast"));
              })
              .catch(() => {});
          },
        },
      });
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.deleteFailed").message);
    } finally {
      setRemovingWidgetId(null);
    }
  }

  const resolvePinnedMetricDisplay = useCallback(
    (
      metricKey?: string,
    ): { value: string; tone: "neutral" | "warning"; onClick?: () => void } | null => {
      switch (metricKey) {
        case "pending_approvals":
          return {
            value: formatNumber(impact.pending_approvals, locale),
            tone: impact.pending_approvals > 0 ? "warning" : "neutral",
            onClick: handleOpenApprovals,
          };
        case "approvals_decided":
          return {
            value: formatNumber(impact.approvals_decided, locale),
            tone: "neutral",
            onClick: handleOpenApprovals,
          };
        case "documents_processed":
          return {
            value: formatNumber(impact.documents_processed, locale),
            tone: "neutral",
            onClick: () => openAuditDrilldown("impact"),
          };
        case "risks_blocked":
          return {
            value: formatNumber(impact.risks_blocked, locale),
            tone: impact.risks_blocked > 0 ? "warning" : "neutral",
            onClick: () => openAuditDrilldown("security"),
          };
        case "estimated_hours_saved":
          return {
            value: `${Number(impact.estimated_hours_saved || 0).toFixed(1)} ${t("dashboard.impact.hoursUnit")}`,
            tone: "neutral",
          };
        case "total_cost_cents":
          return { value: fmtDisplayCents(cost.total_cost_cents), tone: "neutral" };
        case "total_tokens":
          return {
            value: `${formatNumber(cost.total_tokens, locale)} ${tokensUnit}`,
            tone: "neutral",
          };
        case "local_ratio":
          return {
            value: hasUsage ? `${localPct}%` : isZh ? "暂无用量" : "No usage",
            tone: "neutral",
          };
        case "security_events":
          return {
            value: formatNumber(cost.security_events, locale),
            tone: cost.security_events > 0 ? "warning" : "neutral",
            onClick: () => openAuditDrilldown("security"),
          };
        default:
          return null;
      }
    },
    [
      cost,
      fmtDisplayCents,
      handleOpenApprovals,
      hasUsage,
      impact,
      isZh,
      localPct,
      locale,
      openAuditDrilldown,
      t,
      tokensUnit,
    ],
  );

  const docsDelta = formatDeltaBadge(deltas?.documents_pct);
  const risksDelta = formatDeltaBadge(deltas?.risks_blocked_pct);
  const apvDelta = formatDeltaBadge(deltas?.approvals_pct);
  const hoursDelta = formatDeltaBadge(deltas?.hours_saved_pct);
  const costDelta = formatDeltaBadge(deltas?.total_cost_pct, true);
  const savedDelta = formatDeltaBadge(deltas?.cache_saved_pct);
  const secDelta = formatDeltaBadge(deltas?.security_events_pct, true);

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

          {/* Band 1: Executive Outcome Impact Ledger */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-secondary)]">
                {t("dashboard.impact.title")}
              </h2>
              <ToneButton variant="ghost" size="xs" onClick={handleOpenApprovals}>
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
                  onClick={() => openAuditDrilldown("impact")}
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
                  onClick={() => openAuditDrilldown("security")}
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
                  onClick={handleOpenApprovals}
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
                  onClick={() => openAuditDrilldown("impact")}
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
                  onClick={() => openAuditDrilldown("security")}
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
                    <ToneButton variant="secondary" size="xs" onClick={() => setPeriod("30")}>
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
                    <ToneButton variant="secondary" size="xs" onClick={() => setPeriod("30")}>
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

      {/* Pinned Custom Widgets Grid (with edit, reorder, and bug-free Undo) */}
      {widgets.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-secondary)]">
            <Pin
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{tOps("ops.dashboard.widgetsTitle")}</span>
          </div>
          <ToneAnimatedList
            animateOnMount
            disableLayout
            className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
          >
            {widgets.map((widget, idx) => {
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
                <ToneAnimatedItem key={widget.id} staggerIndex={idx} className="min-w-0">
                  <ToneCard className="tone-card-interactive flex h-full min-w-0 flex-col justify-between gap-3 overflow-hidden p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                          {title}
                        </div>
                        {note && (
                          <p className="mt-0.5 line-clamp-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                            {note}
                          </p>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          disabled={idx === 0}
                          aria-label={isZh ? "前移" : "Move up"}
                          className="h-7 w-7"
                          onClick={() => void handleMoveWidget(idx, -1)}
                        >
                          <ArrowUp
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          disabled={idx === widgets.length - 1}
                          aria-label={isZh ? "后移" : "Move down"}
                          className="h-7 w-7"
                          onClick={() => void handleMoveWidget(idx, 1)}
                        >
                          <ArrowDown
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          aria-label={isZh ? "编辑组件" : "Edit widget"}
                          className="h-7 w-7"
                          onClick={() => openPinDialogForEdit(widget)}
                        >
                          <Pencil
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          loading={removingWidgetId === widget.id}
                          aria-label={`${tOps("ops.dashboard.removeWidget")} ${title}`}
                          className="h-7 w-7"
                          onClick={() => void handleDeleteWidget(widget)}
                        >
                          <X
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2.5">
                      <div>
                        {isApprovalWatch && (
                          <ToneBadge
                            tone={impact.pending_approvals > 0 ? "warning" : "neutral"}
                            className="tone-tabular"
                          >
                            {isZh
                              ? `${impact.pending_approvals} 待拍板`
                              : `${impact.pending_approvals} pending`}
                          </ToneBadge>
                        )}
                        {metricDisplay && (
                          <ToneBadge
                            tone={metricDisplay.tone}
                            className="tone-tabular font-semibold"
                          >
                            <ToneRollingNumber value={metricDisplay.value} locale={toneLocale} />
                          </ToneBadge>
                        )}
                      </div>
                      {(uri || isApprovalWatch || metricDisplay?.onClick) && (
                        <ToneButton
                          variant="link"
                          size="xs"
                          onClick={() => {
                            if (uri && onNavigateUri) onNavigateUri(uri);
                            else if (isApprovalWatch) handleOpenApprovals();
                            else metricDisplay?.onClick?.();
                          }}
                        >
                          <span className="max-w-[140px] truncate">{linkButtonLabel}</span>
                          <ArrowUpRight
                            className="h-3 w-3 shrink-0"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      )}
                    </div>
                  </ToneCard>
                </ToneAnimatedItem>
              );
            })}
          </ToneAnimatedList>
        </section>
      )}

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

      {/* Pin / Edit Widget Dialog */}
      <ToneDialog
        open={pinDialogOpen}
        onClose={() => {
          if (!savingPin) setPinDialogOpen(false);
        }}
        closeDisabled={savingPin}
        title={
          editingWidgetId
            ? isZh
              ? "编辑固定组件"
              : "Edit Pinned Widget"
            : tOps("ops.dashboard.pinDialogTitle")
        }
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              className="min-h-[44px] sm:min-h-0"
              disabled={savingPin}
              onClick={() => setPinDialogOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              className="min-h-[44px] sm:min-h-0"
              loading={savingPin}
              disabled={!pinTitle.trim()}
              onClick={() => void handleSavePinWidget()}
            >
              {editingWidgetId ? t("common.save") : tOps("ops.dashboard.pinWidget")}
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
                  void handleSavePinWidget();
                }
              }}
              placeholder={t("dashboard.widget.titlePlaceholder")}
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
                    if (matched && !pinTitle.trim()) setPinTitle(matched.label);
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
            />
          </ToneField>
        </div>
      </ToneDialog>
    </div>
  );
}
