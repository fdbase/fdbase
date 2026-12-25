import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ClipboardCheck,
  FileText,
  Pencil,
  RefreshCw,
  ShieldAlert,
  X,
} from "lucide-react";
import { Suspense, lazy, useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneLabel } from "@/components/ui/label";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTextarea } from "@/components/ui/textarea";
import type { EvidenceRef, KBProposal } from "@/lib/api-kb-living";
import { useI18n } from "@/lib/i18n";
import { SafeMarkdown } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import {
  extractRelPathFromEvidence,
  isHighRiskProposal,
  parseUnifiedDiffToHunks,
} from "./living-kb-p1-utils";
import {
  formatConflictReason,
  formatSecurityAlertsList,
  formatTargetDisplay,
  resolveRiskBadge,
  resolveStatusBadge,
  resolveTriggerLabelKey,
} from "./proposal-format";

const LazyToneDiffViewer = lazy(() =>
  import("@/components/tone/diff-viewer").then((m) => ({ default: m.ToneDiffViewer })),
);

export interface ProposalDetailPaneProps {
  proposal: KBProposal | null;
  detailLoading: boolean;
  detailError: string | null;
  decidingId: string | null;
  batchBusy: boolean;
  regeneratingId: string | null;
  showMobileBack?: boolean;
  onMobileBack?: () => void;
  onRetryDetail?: () => void;
  onOpenEvidence: (ev: EvidenceRef) => void;
  canOpenEvidence: boolean;
  onDecide: (
    proposal: KBProposal,
    decision: "approved" | "rejected",
    editedContent?: string,
  ) => void;
  onRegenerateConflict: (proposal: KBProposal) => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function ProposalDetailPane({
  proposal,
  detailLoading,
  detailError,
  decidingId,
  batchBusy,
  regeneratingId,
  showMobileBack = false,
  onMobileBack,
  onRetryDetail,
  onOpenEvidence,
  canOpenEvidence,
  onDecide,
  onRegenerateConflict,
  onNavigateUri,
}: ProposalDetailPaneProps) {
  const { t, toneLocale } = useI18n();
  const [editMode, setEditMode] = useState(false);
  const [editedContent, setEditedContent] = useState("");
  const [prevProposalKey, setPrevProposalKey] = useState("");

  const proposalKey = proposal ? `${proposal.id}::${proposal.proposed_content.length}` : "";
  if (proposalKey !== prevProposalKey) {
    setPrevProposalKey(proposalKey);
    setEditMode(false);
    setEditedContent(proposal?.proposed_content ?? "");
  }

  const activeUnifiedDiff = proposal?.unified_diff ?? "";
  const activeDiffHunks = useMemo(
    () => (activeUnifiedDiff ? parseUnifiedDiffToHunks(activeUnifiedDiff) : []),
    [activeUnifiedDiff],
  );

  const translatedAlerts = useMemo(
    () => formatSecurityAlertsList(proposal?.security_alerts, t),
    [proposal?.security_alerts, t],
  );

  if (!proposal) {
    return (
      <div className="flex min-h-[240px] flex-1 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-6 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
        {t("kbLiving.proposals.selectItemHint")}
      </div>
    );
  }

  const riskBadge = resolveRiskBadge(proposal.risk_level);
  const statusBadge = resolveStatusBadge(proposal.status);
  const targetLabel = formatTargetDisplay(proposal.target_rel_path, t("kbLiving.topicHome"));
  const canEditContent =
    proposal.status === "pending" &&
    !detailLoading &&
    Boolean(proposal.proposed_content || editMode);

  const handleApplyClick = () => {
    const trimmedEdited =
      editMode && editedContent !== proposal.proposed_content ? editedContent : undefined;
    onDecide(proposal, "approved", trimmedEdited);
  };

  return (
    <section
      data-slot="kb-proposal-detail"
      className="tone-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
    >
      {showMobileBack && onMobileBack && (
        <div className="lg:hidden">
          <ToneButton type="button" variant="ghost" size="xs" onClick={onMobileBack}>
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("kbLiving.proposals.backToList")}
          </ToneButton>
        </div>
      )}

      <div className="space-y-1.5 border-b border-[var(--tone-border-subtle)] pb-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <ToneBadge tone="neutral" size="sm">
            <ClipboardCheck
              className="mr-1 h-3 w-3"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t(resolveTriggerLabelKey(proposal.trigger_source))}
          </ToneBadge>
          <ToneBadge tone={riskBadge.tone} size="sm">
            {t(riskBadge.key)}
          </ToneBadge>
          <ToneBadge tone={statusBadge.tone} size="sm">
            {t(statusBadge.key)}
          </ToneBadge>
        </div>
        <h3 className="text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
          {proposal.title || targetLabel}
        </h3>
        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {targetLabel}
        </p>
      </div>

      {/* Conflict banner */}
      {proposal.status === "conflict" && (
        <ToneAlert
          tone="warning"
          title={t("kbLiving.proposals.conflictTitle")}
          data-slot="kb-proposal-conflict-alert"
        >
          <div className="space-y-2">
            <p>{formatConflictReason(proposal.conflict_reason, t)}</p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <ToneButton
                type="button"
                variant="primary"
                size="sm"
                loading={regeneratingId === proposal.id}
                onClick={() => onRegenerateConflict(proposal)}
              >
                <RefreshCw
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("kbLiving.proposals.regenerate")}
              </ToneButton>
              <ToneButton
                type="button"
                variant="secondary"
                size="sm"
                loading={decidingId === proposal.id}
                onClick={() => onDecide(proposal, "rejected")}
              >
                {t("kbLiving.proposals.ignore")}
              </ToneButton>
            </div>
          </div>
        </ToneAlert>
      )}

      {/* Quarantined safety banner (L0 translated alerts) */}
      {proposal.status === "quarantined" && (
        <ToneAlert tone="destructive" title={t("kbLiving.proposals.quarantinedTitle")}>
          <div className="space-y-1.5">
            <p>{t("kbLiving.proposals.quarantinedDesc")}</p>
            {translatedAlerts.length > 0 && (
              <ul className="list-disc space-y-0.5 pl-4 text-[length:var(--tone-text-xs)]">
                {translatedAlerts.map((alertText, idx) => (
                  <li key={idx}>{alertText}</li>
                ))}
              </ul>
            )}
          </div>
        </ToneAlert>
      )}

      {/* L0 First-screen mandatory: 1-3 plain-language core change summary points */}
      <div
        data-slot="kb-proposal-summary-points"
        className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-3"
      >
        <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
          {t("kbLiving.proposals.summaryTitle")}
        </div>
        {proposal.summary_points && proposal.summary_points.length > 0 ? (
          <ol className="space-y-1.5 text-[length:var(--tone-text-sm)] leading-relaxed text-[var(--tone-ink)]">
            {proposal.summary_points.slice(0, 3).map((point, idx) => (
              <li key={idx} className="flex items-start gap-2">
                <span className="tone-tabular mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--tone-accent-soft)] text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-accent-ink)]">
                  {idx + 1}
                </span>
                <span className="min-w-0 flex-1">{point}</span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
            {proposal.rationale || t("kbLiving.proposals.noDiffFallback")}
          </p>
        )}
      </div>

      {/* Clickable source citations */}
      {proposal.evidence_uris && proposal.evidence_uris.length > 0 && (
        <div data-slot="kb-proposal-evidence" className="space-y-2">
          <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
            {t("kbLiving.proposals.sourceOriginTitle")}
          </div>
          <div className="space-y-1.5">
            {proposal.evidence_uris.map((ev, idx) => {
              const relPath = extractRelPathFromEvidence(ev);
              const fallbackUri =
                ev.uri && !ev.uri.trim().toLowerCase().startsWith("fdb://") ? ev.uri : "";
              const label =
                ev.title || relPath || fallbackUri || t("kbLiving.proposals.sourceOriginTitle");
              return (
                <button
                  key={`${ev.uri}-${idx}`}
                  type="button"
                  disabled={!relPath || !canOpenEvidence}
                  onClick={() => onOpenEvidence(ev)}
                  className="tone-focus flex w-full cursor-pointer items-start justify-between gap-2.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-2 text-left transition-colors duration-150 hover:bg-[var(--tone-bg-hover)] disabled:cursor-default disabled:opacity-80"
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <FileText
                      className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-accent)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                          {label}
                        </span>
                        {typeof ev.page === "number" && ev.page > 0 && (
                          <ToneBadge tone="neutral" size="sm" className="tone-tabular">
                            {t("kbLiving.proposals.pageHint", { page: ev.page })}
                          </ToneBadge>
                        )}
                        {ev.sheet && (
                          <ToneBadge tone="neutral" size="sm">
                            {t("kbLiving.proposals.sheetHint", { sheet: ev.sheet })}
                          </ToneBadge>
                        )}
                      </div>
                      {ev.excerpt && (
                        <p className="line-clamp-2 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                          {ev.excerpt}
                        </p>
                      )}
                    </div>
                  </div>
                  {relPath && canOpenEvidence && (
                    <span className="shrink-0 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-accent)]">
                      {t("kbLiving.proposals.openSource")}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Exact text diff / proposed content / edit-before-apply editor */}
      <div data-slot="kb-proposal-diff-section" className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
            {editMode
              ? t("kbLiving.proposals.editContentLabel")
              : t("kbLiving.proposals.viewDiffTitle")}
          </span>
          {canEditContent && (
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                if (!editMode) {
                  setEditedContent(proposal.proposed_content);
                }
                setEditMode((v) => !v);
              }}
            >
              <Pencil className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {editMode
                ? t("kbLiving.proposals.cancelEdit")
                : t("kbLiving.proposals.editBeforeApply")}
            </ToneButton>
          )}
        </div>

        {detailLoading && activeDiffHunks.length === 0 && !proposal.proposed_content ? (
          <div className="space-y-2 py-2" data-slot="kb-proposal-detail-loading">
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("kbLiving.proposals.loadingDetail")}
            </p>
            <ToneSkeleton variant="text" lines={4} />
          </div>
        ) : detailError && activeDiffHunks.length === 0 && !proposal.proposed_content ? (
          <ToneAlert
            tone="warning"
            title={t("kbLiving.proposals.detailLoadFailed")}
            action={
              onRetryDetail ? (
                <ToneButton type="button" variant="secondary" size="xs" onClick={onRetryDetail}>
                  {t("common.refresh")}
                </ToneButton>
              ) : undefined
            }
          >
            {detailError}
          </ToneAlert>
        ) : editMode && proposal.status === "pending" ? (
          <div className="space-y-1.5" data-slot="kb-proposal-edit-content">
            <ToneLabel htmlFor={`proposal-edit-${proposal.id}`} className="sr-only">
              {t("kbLiving.proposals.editContentLabel")}
            </ToneLabel>
            <ToneTextarea
              id={`proposal-edit-${proposal.id}`}
              rows={10}
              value={editedContent}
              onChange={(e) => setEditedContent(e.target.value)}
              className="font-mono! text-[length:var(--tone-text-xs)]"
            />
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("kbLiving.proposals.editContentHint")}
            </p>
          </div>
        ) : activeDiffHunks.length > 0 ? (
          <Suspense fallback={<ToneSkeleton variant="text" lines={4} />}>
            <LazyToneDiffViewer
              key={proposal.id}
              filename={targetLabel}
              hunks={activeDiffHunks}
              defaultViewMode="unified"
              readOnly
              locale={toneLocale}
              className="max-h-[320px] overflow-y-auto"
            />
          </Suspense>
        ) : proposal.proposed_content ? (
          <div className="max-h-[300px] overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3 text-[length:var(--tone-text-sm)]">
            <SafeMarkdown content={proposal.proposed_content} onNavigateUri={onNavigateUri} />
          </div>
        ) : (
          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("kbLiving.proposals.noDiffFallback")}
          </p>
        )}
      </div>

      {/* Clear mouse-driven action buttons (plain Enter blocked on publish button only) */}
      {proposal.status === "pending" && (
        <div className="space-y-2 border-t border-[var(--tone-border-subtle)] pt-3">
          {isHighRiskProposal(proposal.risk_level) && (
            <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-warning-ink)]">
              <AlertTriangle
                className="h-3.5 w-3.5 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{t("kbLiving.proposals.batchHighRiskHint")}</span>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <ToneButton
              type="button"
              variant="primary"
              size="md"
              loading={decidingId === proposal.id}
              disabled={batchBusy || decidingId !== null}
              onKeyDown={(e) => {
                if (isImeComposing(e) || e.nativeEvent.isComposing || e.keyCode === 229) {
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                }
              }}
              onClick={handleApplyClick}
            >
              <Check className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("kbLiving.proposals.applyAndPublish")}
            </ToneButton>
            <ToneButton
              type="button"
              variant="secondary"
              size="md"
              disabled={batchBusy || decidingId !== null}
              onClick={() => onDecide(proposal, "rejected")}
            >
              <X className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("kbLiving.proposals.ignore")}
            </ToneButton>
          </div>
          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("kbLiving.proposals.enterGuardHint")}
          </p>
        </div>
      )}

      {proposal.status === "quarantined" && (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-3">
          <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-danger-ink)]">
            <ShieldAlert
              className="h-3.5 w-3.5 shrink-0"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("kbLiving.proposals.statusQuarantined")}
          </span>
          <ToneButton
            type="button"
            variant="secondary"
            size="sm"
            loading={decidingId === proposal.id}
            onClick={() => onDecide(proposal, "rejected")}
          >
            {t("kbLiving.proposals.ignore")}
          </ToneButton>
        </div>
      )}
    </section>
  );
}
