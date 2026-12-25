import { CheckCheck, X } from "lucide-react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import type { KBProposal } from "@/lib/api-kb-living";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import { isHighRiskProposal } from "./living-kb-p1-utils";
import {
  formatTargetDisplay,
  resolveRiskBadge,
  resolveStatusBadge,
  resolveTriggerLabelKey,
} from "./proposal-format";

export interface ProposalListPaneProps {
  proposals: ReadonlyArray<KBProposal>;
  total: number;
  hasMore: boolean;
  loadingMore: boolean;
  activeProposalId: string | null;
  batchEligibleProposals: ReadonlyArray<KBProposal>;
  hasHighRiskPending: boolean;
  batchSelectedIds: ReadonlySet<string>;
  batchAction: "approved" | "rejected" | null;
  decidingId: string | null;
  onSelectProposal: (id: string) => void;
  onToggleBatchId: (id: string, checked: boolean) => void;
  onToggleAllEligible: (checked: boolean) => void;
  onBatchApprove: () => void;
  onBatchReject: () => void;
  onLoadMore: () => void;
}

export function ProposalListPane({
  proposals,
  total,
  hasMore,
  loadingMore,
  activeProposalId,
  batchEligibleProposals,
  hasHighRiskPending,
  batchSelectedIds,
  batchAction,
  decidingId,
  onSelectProposal,
  onToggleBatchId,
  onToggleAllEligible,
  onBatchApprove,
  onBatchReject,
  onLoadMore,
}: ProposalListPaneProps) {
  const { t, toneLocale } = useI18n();
  const batchBusy = batchAction !== null;

  const allEligibleSelected =
    batchEligibleProposals.length > 0 &&
    batchEligibleProposals.every((item) => batchSelectedIds.has(item.id));
  const someEligibleSelected =
    !allEligibleSelected && batchEligibleProposals.some((item) => batchSelectedIds.has(item.id));
  const selectedEligibleCount = batchEligibleProposals.filter((item) =>
    batchSelectedIds.has(item.id),
  ).length;

  return (
    <div
      data-slot="kb-proposals-list-pane"
      className="flex min-h-0 flex-col gap-2.5 overflow-hidden"
    >
      {batchEligibleProposals.length > 0 && (
        <div
          data-slot="kb-proposals-batch-bar"
          className="shrink-0 space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-2"
        >
          <ToneCheckbox
            size="sm"
            checked={allEligibleSelected ? true : someEligibleSelected ? "indeterminate" : false}
            onCheckedChange={onToggleAllEligible}
            label={t("kbLiving.proposals.batchSelect")}
            locale={toneLocale}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <ToneButton
              type="button"
              variant="secondary"
              size="xs"
              disabled={selectedEligibleCount === 0 || decidingId !== null || batchBusy}
              loading={batchAction === "approved"}
              onKeyDown={(e) => {
                if (isImeComposing(e) || e.nativeEvent.isComposing || e.keyCode === 229) {
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                }
              }}
              onClick={onBatchApprove}
            >
              <CheckCheck
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("kbLiving.proposals.batchApprove", { count: selectedEligibleCount })}
            </ToneButton>
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              disabled={selectedEligibleCount === 0 || decidingId !== null || batchBusy}
              loading={batchAction === "rejected"}
              onClick={onBatchReject}
            >
              <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("kbLiving.proposals.batchReject", { count: selectedEligibleCount })}
            </ToneButton>
          </div>
        </div>
      )}

      {hasHighRiskPending && (
        <p className="shrink-0 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {t("kbLiving.proposals.batchHighRiskHint")}
        </p>
      )}

      <div className="flex shrink-0 items-center justify-between px-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
        <span className="tone-tabular">
          {t("kbLiving.proposals.countSummary", {
            loaded: proposals.length,
            total: Math.max(total, proposals.length),
          })}
        </span>
      </div>

      <div className="tone-scrollbar min-h-0 flex-1 overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
        <div className="divide-y divide-[var(--tone-border-subtle)]">
          {proposals.map((item) => {
            const isSelected = activeProposalId === item.id;
            const highRisk = isHighRiskProposal(item.risk_level);
            const riskInfo = resolveRiskBadge(item.risk_level);
            const statusInfo = resolveStatusBadge(item.status);
            const batchEligible = item.status === "pending" && !highRisk;

            return (
              <div
                key={item.id}
                data-slot="kb-proposal-list-item"
                className={
                  isSelected
                    ? "flex items-start gap-2 bg-[var(--tone-accent-soft)]/50 px-3 py-2.5"
                    : "flex items-start gap-2 px-3 py-2.5 transition-colors duration-150 hover:bg-[var(--tone-bg-hover)]"
                }
              >
                {item.status === "pending" && (
                  <div className="pt-0.5">
                    <ToneCheckbox
                      size="sm"
                      checked={batchEligible ? batchSelectedIds.has(item.id) : false}
                      disabled={!batchEligible}
                      aria-label={item.title}
                      onCheckedChange={(checked) => onToggleBatchId(item.id, checked)}
                      locale={toneLocale}
                    />
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => onSelectProposal(item.id)}
                  className="tone-focus min-w-0 flex-1 cursor-pointer space-y-1 text-left"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                      {item.title ||
                        formatTargetDisplay(item.target_rel_path, t("kbLiving.topicHome"))}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <ToneBadge tone={riskInfo.tone} size="sm">
                        {t(riskInfo.key)}
                      </ToneBadge>
                      {item.status !== "pending" && (
                        <ToneBadge tone={statusInfo.tone} size="sm">
                          {t(statusInfo.key)}
                        </ToneBadge>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    <span>{t(resolveTriggerLabelKey(item.trigger_source))}</span>
                    <span>·</span>
                    <span className="truncate">
                      {formatTargetDisplay(item.target_rel_path, t("kbLiving.topicHome"))}
                    </span>
                  </div>
                </button>
              </div>
            );
          })}
        </div>

        {hasMore && (
          <div className="border-t border-[var(--tone-border-subtle)] p-2 text-center">
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              loading={loadingMore}
              onClick={onLoadMore}
              className="w-full"
            >
              {t("kbLiving.proposals.loadMore")}
            </ToneButton>
          </div>
        )}
      </div>
    </div>
  );
}
