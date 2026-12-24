import type { DashboardDualLedgerV2, DashboardOverviewResponse } from "../../lib/api-gov-ops.ts";
import type { DashboardWidgetItem } from "../../lib/api-ops.ts";
import type { DualLedgerResponse } from "../../types.ts";

export type DashboardCostLedger = DashboardDualLedgerV2["cost_ledger"];
export type DashboardImpactLedger = DashboardDualLedgerV2["impact_ledger"];

export type PeriodKey = "1" | "7" | "30" | "90";

export type PinnedMetricKey =
  | "pending_approvals"
  | "approvals_decided"
  | "documents_processed"
  | "risks_blocked"
  | "estimated_hours_saved"
  | "total_cost_cents"
  | "total_tokens"
  | "local_ratio"
  | "security_events";

export interface ProportionBarRow {
  id: string;
  label: string;
  sublabel?: string;
  value: number;
  valueText: string;
  spaceSlug?: string;
}

// Indicative display FX rates relative to USD for boss multi-currency viewing
export const FX_PER_USD: Readonly<Record<string, number>> = {
  USD: 1,
  CNY: 7.2,
  EUR: 0.92,
  HKD: 7.8,
  JPY: 154,
};

export function convertCentsForDisplay(
  cents: number,
  fromCurrency: string,
  toCurrency: string,
): number {
  const from = (fromCurrency || "USD").toUpperCase();
  const to = (toCurrency || from).toUpperCase();
  if (from === to) return cents;
  const fromRate = FX_PER_USD[from];
  const toRate = FX_PER_USD[to];
  if (!fromRate || !toRate) return cents;
  return Math.round((cents / fromRate) * toRate);
}

export function formatCurrencyFromCents(cents: number, currency: string, locale: string): string {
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

export function formatDashboardNumber(n: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale).format(n);
  } catch {
    return String(n);
  }
}

export function normalizePercent(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const pct = raw <= 1 ? raw * 100 : raw;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function formatDeltaBadge(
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

export function adaptLegacyDualLedgerToOverview(
  legacy: DualLedgerResponse,
  days: number,
  baseCurrencyFallback: string,
  nowIso: string = new Date().toISOString(),
): DashboardOverviewResponse {
  const hasUsage = (legacy.cost_ledger.total_tokens ?? 0) > 0;
  return {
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
      ask_ai_prompt_en: "Analyze executive dashboard metrics and recommend optimizations",
    },
  };
}

export function buildExecutiveMarkdownReport(params: {
  period: PeriodKey;
  activeCurrency: string;
  impact: DashboardImpactLedger;
  cost: DashboardCostLedger;
  cacheHitPct: number;
  locale: string;
  isZh: boolean;
  fmtDisplayCents: (cents: number) => string;
}): string {
  const { period, activeCurrency, impact, cost, cacheHitPct, locale, isZh, fmtDisplayCents } =
    params;
  return [
    `# ${isZh ? "经营与治理简报" : "Executive Governance Report"} (${period}d)`,
    "",
    `- ${isZh ? "统计币种" : "Currency"}: ${activeCurrency}`,
    `- ${isZh ? "处理文档与会议" : "Docs & Meetings"}: ${impact.documents_processed}`,
    `- ${isZh ? "风险拦截" : "Risks Blocked"}: ${impact.risks_blocked}`,
    `- ${isZh ? "已拍板审批" : "Approvals Decided"}: ${impact.approvals_decided} (${isZh ? "待审" : "Pending"}: ${impact.pending_approvals})`,
    `- ${isZh ? "预计节省工时" : "Est. Hours Saved"}: ${impact.estimated_hours_saved.toFixed(1)}h`,
    `- ${isZh ? "模型总消耗" : "Total Model Spend"}: ${fmtDisplayCents(cost.total_cost_cents)} (${formatDashboardNumber(cost.total_tokens, locale)} tokens)`,
    `- ${isZh ? "缓存节省" : "Cache Saved"}: ${fmtDisplayCents(cost.cache_saved_cents)} (${cacheHitPct}%)`,
    `- ${isZh ? "安全与风控事件" : "Security Events"}: ${cost.security_events}`,
  ].join("\n");
}

export function buildSpaceBarRows(params: {
  bySpace: DashboardCostLedger["by_space"];
  spaceUsesCost: boolean;
  locale: string;
  tokensUnit: string;
  fmtDisplayCents: (cents: number) => string;
}): ProportionBarRow[] {
  const { bySpace, spaceUsesCost, locale, tokensUnit, fmtDisplayCents } = params;
  return bySpace.slice(0, 6).map((item, idx) => ({
    id: item.space_id || item.space_slug || `space-${idx}`,
    label: item.space_name || item.space_slug || `Space ${idx + 1}`,
    sublabel: `${formatDashboardNumber(item.total_tokens, locale)} ${tokensUnit}`,
    value: spaceUsesCost ? item.cost_cents : item.total_tokens,
    valueText: fmtDisplayCents(item.cost_cents),
    spaceSlug: item.space_slug,
  }));
}

export function buildModelBarRows(params: {
  byModel: DashboardCostLedger["by_model"];
  modelUsesCost: boolean;
  locale: string;
  tokensUnit: string;
  requestsUnit: string;
  fmtDisplayCents: (cents: number) => string;
}): ProportionBarRow[] {
  const { byModel, modelUsesCost, locale, tokensUnit, requestsUnit, fmtDisplayCents } = params;
  return byModel.slice(0, 6).map((item, idx) => ({
    id: `${item.model}-${idx}`,
    label: item.model,
    sublabel: `${formatDashboardNumber(item.total_tokens, locale)} ${tokensUnit}${item.requests ? ` · ${formatDashboardNumber(item.requests, locale)} ${requestsUnit}` : ""}`,
    value: modelUsesCost ? item.cost_cents : item.total_tokens,
    valueText: fmtDisplayCents(item.cost_cents),
  }));
}

export interface PinnedMetricSpec {
  value: string;
  tone: "neutral" | "warning";
  actionKind?: "approvals" | "audit_impact" | "audit_security";
}

export function resolvePinnedMetricSpec(params: {
  metricKey?: string;
  impact: DashboardImpactLedger;
  cost: DashboardCostLedger;
  hasUsage: boolean;
  localPct: number;
  locale: string;
  isZh: boolean;
  hoursUnit: string;
  tokensUnit: string;
  fmtDisplayCents: (cents: number) => string;
}): PinnedMetricSpec | null {
  const {
    metricKey,
    impact,
    cost,
    hasUsage,
    localPct,
    locale,
    isZh,
    hoursUnit,
    tokensUnit,
    fmtDisplayCents,
  } = params;

  switch (metricKey) {
    case "pending_approvals":
      return {
        value: formatDashboardNumber(impact.pending_approvals, locale),
        tone: impact.pending_approvals > 0 ? "warning" : "neutral",
        actionKind: "approvals",
      };
    case "approvals_decided":
      return {
        value: formatDashboardNumber(impact.approvals_decided, locale),
        tone: "neutral",
        actionKind: "approvals",
      };
    case "documents_processed":
      return {
        value: formatDashboardNumber(impact.documents_processed, locale),
        tone: "neutral",
        actionKind: "audit_impact",
      };
    case "risks_blocked":
      return {
        value: formatDashboardNumber(impact.risks_blocked, locale),
        tone: impact.risks_blocked > 0 ? "warning" : "neutral",
        actionKind: "audit_security",
      };
    case "estimated_hours_saved":
      return {
        value: `${Number(impact.estimated_hours_saved || 0).toFixed(1)} ${hoursUnit}`,
        tone: "neutral",
      };
    case "total_cost_cents":
      return { value: fmtDisplayCents(cost.total_cost_cents), tone: "neutral" };
    case "total_tokens":
      return {
        value: `${formatDashboardNumber(cost.total_tokens, locale)} ${tokensUnit}`,
        tone: "neutral",
      };
    case "local_ratio":
      return {
        value: hasUsage ? `${localPct}%` : isZh ? "暂无用量" : "No usage",
        tone: "neutral",
      };
    case "security_events":
      return {
        value: formatDashboardNumber(cost.security_events, locale),
        tone: cost.security_events > 0 ? "warning" : "neutral",
        actionKind: "audit_security",
      };
    default:
      return null;
  }
}

export function reorderWidgetsList(
  widgets: ReadonlyArray<DashboardWidgetItem>,
  index: number,
  delta: -1 | 1,
): { next: DashboardWidgetItem[]; targetIdx: number } | null {
  const targetIdx = index + delta;
  if (index < 0 || index >= widgets.length || targetIdx < 0 || targetIdx >= widgets.length) {
    return null;
  }
  const next = [...widgets];
  const [moved] = next.splice(index, 1);
  next.splice(targetIdx, 0, moved);
  return { next, targetIdx };
}

export function buildDashboardWidgetUpsertPayload(params: {
  editingWidgetId: string | null;
  pinKind: string;
  pinTitle: string;
  pinUri: string;
  pinTargetLabel: string;
  pinMetricKey: PinnedMetricKey;
  pinNote: string;
  existingPosition?: number;
  totalWidgets: number;
}): {
  id?: string;
  kind: string;
  config_json: Record<string, unknown>;
  position: number;
} {
  const {
    editingWidgetId,
    pinKind,
    pinTitle,
    pinUri,
    pinTargetLabel,
    pinMetricKey,
    pinNote,
    existingPosition,
    totalWidgets,
  } = params;
  return {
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
    position: existingPosition ?? totalWidgets + 1,
  };
}
