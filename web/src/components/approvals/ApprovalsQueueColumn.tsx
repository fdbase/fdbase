import {
  ArrowRight,
  Check,
  Clock,
  Layers,
  ShieldAlert,
  ShieldCheck,
  Table2,
  User,
  X,
} from "lucide-react";
import type { MutableRefObject } from "react";

import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneStatefulButton, type ToneStatefulButtonStatus } from "@/components/ui/stateful-button";
import type { EnrichedApprovalItem, StagedBatchInboxItem } from "@/lib/api-gov-ops";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";

import {
  formatApprovalKind,
  formatSLACountdown,
  isBatchSelectable,
  isHighRiskTier,
  resolveApprovalRisk,
} from "./approval-utils";

export interface ApprovalsStagedBatchesStripProps {
  stagedBatches: StagedBatchInboxItem[];
  hiddenOnMobile: boolean;
  onNavigateUri?: FdbNavigateHandler;
  onGoToTables?: () => void;
}

export function ApprovalsStagedBatchesStrip({
  stagedBatches,
  hiddenOnMobile,
  onNavigateUri,
  onGoToTables,
}: ApprovalsStagedBatchesStripProps) {
  const { t } = useI18n();
  if (stagedBatches.length === 0) return null;

  return (
    <ToneCard
      variant="subtle"
      className={toneCn("min-w-0 p-3", hiddenOnMobile && "hidden lg:block")}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
          <Layers
            className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <span>{t("approvals.stagedBatches.title", { count: stagedBatches.length })}</span>
        </div>
      </div>
      <div className="flex gap-2 overflow-x-auto pb-0.5">
        {stagedBatches.slice(0, 6).map((batch) => (
          <ToneButton
            key={batch.id}
            variant="secondary"
            size="xs"
            className="shrink-0 gap-1.5 font-normal"
            onClick={() => {
              if (onNavigateUri) onNavigateUri(batch.uri);
              else onGoToTables?.();
            }}
          >
            <Table2
              className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span className="max-w-[140px] truncate font-medium text-[var(--tone-ink)]">
              {batch.table_name}
            </span>
            <ToneBadge tone="warning" className="tone-tabular">
              {t("approvals.stagedBatches.rows", { count: batch.row_count })}
            </ToneBadge>
            <ArrowRight
              className="h-3 w-3 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          </ToneButton>
        ))}
      </div>
    </ToneCard>
  );
}

export interface ApprovalsQueueColumnProps {
  items: EnrichedApprovalItem[];
  total: number;
  activeItemId: string | null;
  canDecide: boolean;
  selectedIds: ReadonlySet<string>;
  submittingId: string | null;
  batchBusy: boolean;
  decisionFeedback: {
    id: string;
    decision: "approved" | "rejected";
    status: ToneStatefulButtonStatus;
  } | null;
  hiddenOnMobile: boolean;
  cardRefs: MutableRefObject<Record<string, HTMLDivElement | null>>;
  resolveTitle: (item: EnrichedApprovalItem) => string;
  onSelectItem: (item: EnrichedApprovalItem, idx: number) => void;
  onToggleBatchSelect: (id: string, checked: boolean) => void;
  onRequestDecide: (item: EnrichedApprovalItem, decision: "approved" | "rejected") => void;
  onOpenMobileDetail: (id: string) => void;
  onLoadMore: () => void;
}

export function ApprovalsQueueColumn({
  items,
  total,
  activeItemId,
  canDecide,
  selectedIds,
  submittingId,
  batchBusy,
  decisionFeedback,
  hiddenOnMobile,
  cardRefs,
  resolveTitle,
  onSelectItem,
  onToggleBatchSelect,
  onRequestDecide,
  onOpenMobileDetail,
  onLoadMore,
}: ApprovalsQueueColumnProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZhLocale = locale === "zh-CN";

  return (
    <div className={toneCn("min-w-0 space-y-2.5", hiddenOnMobile && "hidden lg:block")}>
      <ToneAnimatedList staggerMs={28} maxTotalMs={120} className="space-y-2.5">
        {items.map((item, idx) => {
          const title = resolveTitle(item);
          const risk = resolveApprovalRisk(item);
          const isHigh = isHighRiskTier(risk);
          const eligible = isBatchSelectable(item, canDecide);
          const selected = activeItemId === item.id;
          const sla = formatSLACountdown(item, isZhLocale);

          const riskTone =
            risk === "high" || risk === "critical"
              ? "destructive"
              : risk === "medium"
                ? "warning"
                : "neutral";
          const riskShort = {
            low: t("approvals.riskShort.low"),
            medium: t("approvals.riskShort.medium"),
            high: t("approvals.riskShort.high"),
            critical: t("approvals.riskShort.critical"),
          }[risk];

          const approveBtnStatus: ToneStatefulButtonStatus =
            decisionFeedback?.id === item.id && decisionFeedback.decision === "approved"
              ? decisionFeedback.status
              : "idle";
          const rejectBtnStatus: ToneStatefulButtonStatus =
            decisionFeedback?.id === item.id && decisionFeedback.decision === "rejected"
              ? decisionFeedback.status
              : "idle";

          return (
            <ToneAnimatedItem
              key={item.id}
              staggerIndex={idx}
              ref={(el) => {
                cardRefs.current[item.id] = el;
              }}
            >
              <ToneCard
                interactive
                onClick={() => onSelectItem(item, idx)}
                className={toneCn(
                  "tone-card-interactive tone-pressable relative min-w-0 space-y-2 p-3.5",
                  selected &&
                    "border-[var(--tone-border-strong)] bg-[var(--tone-bg-selected)] before:pointer-events-none before:absolute before:inset-y-2 before:start-0.5 before:w-[2.5px] before:rounded-[var(--tone-radius-pill)] before:bg-[var(--tone-accent)]",
                  item.status === "pending" &&
                    isHigh &&
                    !selected &&
                    "border-[var(--tone-danger-border)]",
                )}
              >
                <div className="flex min-w-0 items-start gap-2">
                  {eligible ? (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="mt-0.5 inline-flex shrink-0 items-center"
                    >
                      <ToneCheckbox
                        checked={selectedIds.has(item.id)}
                        onCheckedChange={(checked) => onToggleBatchSelect(item.id, checked)}
                        label={title}
                        className="[&>span:last-child]:sr-only"
                        locale={toneLocale}
                      />
                    </div>
                  ) : isHigh ? (
                    <ShieldAlert
                      aria-hidden="true"
                      className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-danger)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ) : (
                    <ShieldCheck
                      aria-hidden="true"
                      className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}

                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-start justify-between gap-2">
                      <h3 className="min-w-0 flex-1 line-clamp-2 text-[length:var(--tone-text-sm)] font-semibold break-words text-[var(--tone-ink)]">
                        {title}
                      </h3>
                      <ToneBadge tone={riskTone} className="shrink-0 whitespace-nowrap">
                        {riskShort}
                      </ToneBadge>
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      <span className="truncate">{formatApprovalKind(item.kind, isZhLocale)}</span>
                      {item.requested_by_name && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="inline-flex max-w-[110px] items-center gap-0.5 truncate">
                            <User
                              className="h-3 w-3 shrink-0"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <span className="truncate">{item.requested_by_name}</span>
                          </span>
                        </>
                      )}
                      {sla && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span
                            className={toneCn(
                              "tone-tabular inline-flex items-center gap-0.5",
                              sla.tone === "destructive"
                                ? "font-medium text-[var(--tone-danger-ink)]"
                                : sla.tone === "warning"
                                  ? "font-medium text-[var(--tone-warning-ink)]"
                                  : "",
                            )}
                          >
                            <Clock
                              className="h-3 w-3 shrink-0"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {sla.label}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {/* Quick inline action row on mobile (< lg) */}
                {item.status === "pending" && canDecide && item.can_decide !== false && (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2.5 lg:hidden"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <ToneStatefulButton
                        variant={selected ? "primary" : "secondary"}
                        size="sm"
                        className="min-h-[44px] flex-1 sm:flex-initial"
                        status={approveBtnStatus}
                        locale={toneLocale}
                        disabled={submittingId === item.id || batchBusy}
                        idleIcon={
                          <Check
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        }
                        idleLabel={t("approvals.action.approve")}
                        loadingLabel={t("approvals.action.approving")}
                        successLabel={t("approvals.action.approved")}
                        onClick={() => onRequestDecide(item, "approved")}
                      />
                      <ToneStatefulButton
                        variant="secondary"
                        size="sm"
                        className="min-h-[44px] flex-1 sm:flex-initial"
                        status={rejectBtnStatus}
                        locale={toneLocale}
                        disabled={submittingId === item.id || batchBusy}
                        idleIcon={
                          <X
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        }
                        idleLabel={t("approvals.action.reject")}
                        loadingLabel={t("approvals.action.rejecting")}
                        successLabel={t("approvals.action.rejected")}
                        onClick={() => onRequestDecide(item, "rejected")}
                      />
                    </div>
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      className="min-h-[44px] shrink-0"
                      onClick={() => onOpenMobileDetail(item.id)}
                    >
                      {t("approvals.action.details")}
                    </ToneButton>
                  </div>
                )}
              </ToneCard>
            </ToneAnimatedItem>
          );
        })}
      </ToneAnimatedList>

      {items.length < total && (
        <div className="flex justify-center pt-1">
          <ToneButton variant="secondary" size="sm" className="tone-tabular" onClick={onLoadMore}>
            {t("approvals.action.loadMore", { loaded: items.length, total })}
          </ToneButton>
        </div>
      )}
    </div>
  );
}
