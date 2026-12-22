import { RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";

import { isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { apiGovOps, type AuditEventRecord } from "@/lib/api-gov-ops";
import type { ToneLocale } from "@/lib/tone-format";

export type AuditDrilldownCategory = "all" | "security" | "approval" | "impact";

export function AuditDrilldownSheet({
  open,
  onClose,
  initialCategory,
  days,
  spaceSlug,
  locale,
  toneLocale,
  isZh,
}: {
  open: boolean;
  onClose: () => void;
  initialCategory: AuditDrilldownCategory;
  days: number;
  spaceSlug: string;
  locale: string;
  toneLocale: ToneLocale;
  isZh: boolean;
}) {
  const [category, setCategory] = useState<AuditDrilldownCategory>(initialCategory);
  const [prevSync, setPrevSync] = useState<{
    open: boolean;
    initialCategory: AuditDrilldownCategory;
  }>({ open, initialCategory });
  const [tick, setTick] = useState(0);

  if (prevSync.open !== open || prevSync.initialCategory !== initialCategory) {
    setPrevSync({ open, initialCategory });
    if (open) {
      setCategory(initialCategory);
    }
  }

  const reqKey = open ? `${days}\0${category}\0${spaceSlug}\0${tick}` : "";
  const [fetchState, setFetchState] = useState<{
    key: string;
    items: AuditEventRecord[];
    total: number;
    error: string | null;
  }>({ key: "", items: [], total: 0, error: null });

  useEffect(() => {
    if (!open) return;
    let active = true;
    const controller = new AbortController();
    const key = reqKey;
    apiGovOps
      .listDashboardAuditEvents({
        days,
        category,
        spaceSlug,
        limit: 40,
        signal: controller.signal,
      })
      .then((res) => {
        if (!active) return;
        setFetchState({ key, items: res.items, total: res.total, error: null });
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setFetchState({
          key,
          items: [],
          total: 0,
          error:
            err instanceof Error
              ? err.message
              : isZh
                ? "加载审计事件失败（仅管理员可查全组织明细）"
                : "Failed to load audit events",
        });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [category, days, isZh, open, reqKey, spaceSlug]);

  const settled = fetchState.key === reqKey;
  const loading = open && !settled;
  const items = settled ? fetchState.items : [];
  const total = settled ? fetchState.total : 0;
  const error = settled ? fetchState.error : null;

  const catOptions: ReadonlyArray<ToneSegmentedOption<AuditDrilldownCategory>> = [
    { value: "all", label: isZh ? "全部" : "All" },
    { value: "security", label: isZh ? "安全与拦截" : "Security" },
    { value: "approval", label: isZh ? "审批流转" : "Approvals" },
    { value: "impact", label: isZh ? "业务产出" : "Impact" },
  ];

  const formatTime = (iso: string) => {
    try {
      return new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  };

  return (
    <ToneSheet
      open={open}
      onClose={onClose}
      side="right"
      title={isZh ? `经营与治理审计明细（近 ${days} 天）` : `Governance Audit Events (${days}d)`}
      locale={toneLocale}
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToneSegmentedControl
            size="sm"
            options={catOptions}
            value={category}
            onChange={setCategory}
            aria-label={isZh ? "事件分类" : "Event category"}
          />
          <ToneButton
            variant="ghost"
            size="icon-sm"
            loading={loading}
            aria-label={isZh ? "刷新" : "Refresh"}
            onClick={() => setTick((n) => n + 1)}
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        </div>

        {error && (
          <ToneAlert
            tone="destructive"
            dismissible
            onDismiss={() => setFetchState((prev) => ({ ...prev, error: null }))}
          >
            {error}
          </ToneAlert>
        )}

        {loading ? (
          <ToneSkeleton variant="text" lines={6} />
        ) : items.length === 0 ? (
          <ToneEmptyState
            compact
            illustration="inbox"
            title={isZh ? "该分类暂无审计事件" : "No audit events in this category"}
            description={
              isZh
                ? "可切换至更长时间窗口或查看全部分类。"
                : "Try switching to a broader period or category."
            }
          />
        ) : (
          <div className="space-y-2">
            <div className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {isZh
                ? `共 ${total} 条记录，展示最新 ${items.length} 条`
                : `Showing ${items.length} of ${total}`}
            </div>
            <div className="divide-y divide-[var(--tone-border-subtle)] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
              {items.map((ev) => {
                const isSec = ev.category === "security";
                return (
                  <div key={ev.id} className="space-y-1 px-3 py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {isSec ? (
                          <ShieldAlert
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-warning)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ) : (
                          <ShieldCheck
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        )}
                        <span className="truncate font-mono text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                          {ev.action}
                        </span>
                      </div>
                      <span className="tone-tabular shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {formatTime(ev.created_at)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      <span>{ev.actor_name || ev.actor_id}</span>
                      {ev.space_slug && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono">{ev.space_slug}</span>
                        </>
                      )}
                      {ev.target_type && <ToneBadge tone="neutral">{ev.target_type}</ToneBadge>}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </ToneSheet>
  );
}
