import { Check, X } from "lucide-react";

import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneFloatingBar } from "@/components/ui/floating-bar";
import { ToneSlideToConfirm } from "@/components/ui/glass";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneStatefulButton, type ToneStatefulButtonStatus } from "@/components/ui/stateful-button";
import type { ApprovalRiskTier, EnrichedApprovalItem } from "@/lib/api-gov-ops";
import { useI18n } from "@/lib/i18n";

export type PendingConfirmAction =
  | {
      kind: "single";
      item: EnrichedApprovalItem;
      cardTitle: string;
      riskLevel: ApprovalRiskTier;
      decision: "approved" | "rejected";
    }
  | {
      kind: "batch";
      decision: "approved" | "rejected";
      ids: string[];
    }
  | {
      kind: "cancel";
      item: EnrichedApprovalItem;
      cardTitle: string;
    };

export interface ApprovalsDialogsAndBarProps {
  selectedIds: ReadonlySet<string>;
  batchNote: string;
  onBatchNoteChange: (val: string) => void;
  batchBusy: boolean;
  batchFeedback: {
    decision: "approved" | "rejected";
    status: ToneStatefulButtonStatus;
  } | null;
  onClearSelection: () => void;
  onTriggerBatchConfirm: (decision: "approved" | "rejected") => void;
  confirmAction: PendingConfirmAction | null;
  confirmBusy: boolean;
  slideDiffPreview: ReadonlyArray<{ field: string; before: string; after: string }>;
  onCloseConfirm: () => void;
  onConfirmAction: () => Promise<void>;
}

export function ApprovalsDialogsAndBar({
  selectedIds,
  batchNote,
  onBatchNoteChange,
  batchBusy,
  batchFeedback,
  onClearSelection,
  onTriggerBatchConfirm,
  confirmAction,
  confirmBusy,
  slideDiffPreview,
  onCloseConfirm,
  onConfirmAction,
}: ApprovalsDialogsAndBarProps) {
  const { toneLocale, t } = useI18n();

  return (
    <>
      {/* Responsive Floating Batch Triage Bar */}
      <ToneFloatingBar
        open={selectedIds.size > 0}
        position="fixed"
        count={selectedIds.size}
        label={t("approvals.batch.selectedLabel")}
        onClear={() => {
          if (!batchBusy) onClearSelection();
        }}
        locale={toneLocale}
        className="max-w-[calc(100vw-1.5rem)] flex-wrap"
      >
        <div className="hidden w-48 sm:block">
          <ToneInput
            size="sm"
            value={batchNote}
            onChange={(e) => onBatchNoteChange(e.target.value)}
            placeholder={t("approvals.batch.notePlaceholder")}
            aria-label={t("approvals.batch.noteAria")}
          />
        </div>
        <ToneStatefulButton
          variant="secondary"
          size="sm"
          className="min-h-[44px] sm:min-h-0"
          status={batchFeedback?.decision === "rejected" ? batchFeedback.status : "idle"}
          locale={toneLocale}
          disabled={batchBusy}
          idleIcon={
            <X
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
          idleLabel={t("approvals.batch.rejectBtn")}
          loadingLabel={t("approvals.action.rejecting")}
          successLabel={t("approvals.batch.rejectedDone")}
          onClick={() => onTriggerBatchConfirm("rejected")}
        />
        <ToneStatefulButton
          variant="primary"
          size="sm"
          className="min-h-[44px] sm:min-h-0"
          status={batchFeedback?.decision === "approved" ? batchFeedback.status : "idle"}
          locale={toneLocale}
          disabled={batchBusy}
          idleIcon={
            <Check
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
          idleLabel={t("approvals.batch.approveBtn")}
          loadingLabel={t("approvals.action.approving")}
          successLabel={t("approvals.batch.approvedDone")}
          onClick={() => onTriggerBatchConfirm("approved")}
        />
      </ToneFloatingBar>

      {/* High-Risk Approve Slide-to-Confirm Dialog (with Diff Summary) */}
      <ToneDialog
        open={Boolean(confirmAction?.kind === "single" && confirmAction.decision === "approved")}
        onClose={() => {
          if (!confirmBusy) onCloseConfirm();
        }}
        closeDisabled={confirmBusy}
        title={
          confirmAction?.kind === "single" && confirmAction.riskLevel === "critical"
            ? t("approvals.slideConfirm.criticalTitle")
            : t("approvals.slideConfirm.highTitle")
        }
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <ToneButton
            variant="secondary"
            size="sm"
            className="min-h-[44px] w-full sm:min-h-0 sm:w-auto"
            disabled={confirmBusy}
            onClick={onCloseConfirm}
          >
            {t("common.cancel")}
          </ToneButton>
        }
      >
        <div className="min-w-0 max-w-full space-y-4">
          {confirmAction?.kind === "single" && (
            <p className="break-words text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]">
              {t("approvals.slideConfirm.desc", { title: confirmAction.cardTitle })}
            </p>
          )}
          {slideDiffPreview.length > 0 && (
            <div className="min-w-0 max-w-full divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] text-[length:var(--tone-text-xs)]">
              {slideDiffPreview.map((d) => (
                <div
                  key={d.field}
                  className="flex min-w-0 flex-col gap-0.5 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-2 sm:py-1.5"
                >
                  <span className="shrink-0 font-medium text-[var(--tone-ink-secondary)]">
                    {d.field}
                  </span>
                  <span className="min-w-0 break-all font-mono text-[var(--tone-ink)] sm:truncate">
                    {d.before} → {d.after}
                  </span>
                </div>
              ))}
            </div>
          )}
          <div className="min-w-0 max-w-full overflow-hidden">
            <ToneSlideToConfirm
              size="md"
              disabled={confirmBusy}
              locale={toneLocale}
              label={t("approvals.slideConfirm.label")}
              className="w-full max-w-full"
              onConfirm={onConfirmAction}
            />
          </div>
        </div>
      </ToneDialog>

      {/* High-Risk Reject / Batch / Cancel Confirm Dialog */}
      <ToneConfirmDialog
        open={Boolean(
          confirmAction &&
          !(confirmAction.kind === "single" && confirmAction.decision === "approved"),
        )}
        onClose={() => {
          if (!confirmBusy) onCloseConfirm();
        }}
        onConfirm={() => void onConfirmAction()}
        loading={confirmBusy}
        destructive={
          confirmAction?.kind === "cancel" ||
          (confirmAction?.kind === "single" && confirmAction.decision === "rejected") ||
          (confirmAction?.kind === "batch" && confirmAction.decision === "rejected")
        }
        title={
          confirmAction?.kind === "batch"
            ? confirmAction.decision === "approved"
              ? t("approvals.confirm.batchApproveTitle", { count: confirmAction.ids.length })
              : t("approvals.confirm.batchRejectTitle", { count: confirmAction.ids.length })
            : confirmAction?.kind === "cancel"
              ? t("approvals.confirm.cancelTitle")
              : t("approvals.confirm.rejectHighRiskTitle")
        }
        message={
          confirmAction?.kind === "batch"
            ? t("approvals.confirm.batchMessage", { count: confirmAction.ids.length })
            : confirmAction?.kind === "cancel"
              ? t("approvals.confirm.cancelMessage", { title: confirmAction.cardTitle })
              : confirmAction?.kind === "single"
                ? t("approvals.confirm.rejectMessage", { title: confirmAction.cardTitle })
                : undefined
        }
        confirmLabel={
          confirmAction?.kind === "cancel"
            ? t("approvals.confirm.cancelBtn")
            : confirmAction?.kind === "batch" && confirmAction.decision === "approved"
              ? t("approvals.confirm.batchApproveBtn")
              : t("approvals.confirm.rejectBtn")
        }
        cancelLabel={t("common.cancel")}
        locale={toneLocale}
      />
    </>
  );
}
