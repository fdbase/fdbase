import { RotateCcw } from "lucide-react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { useI18n } from "@/lib/i18n";

import type { CommittedBatchInfo } from "./table-diff-utils";
import type { PendingApprovalNotice } from "./useTableRecordsAndBatches";

interface TablesStatusBannersProps {
  pendingApprovalNotice?: PendingApprovalNotice | null;
  lastCommittedBatch: CommittedBatchInfo | null;
  error: string | null;
  undoingBatch: boolean;
  onDismissPendingApproval?: () => void;
  onOpenApproval?: (approvalId?: string) => void;
  onUndoBatch: (batchId: string) => void;
  onDismissCommittedBatch: () => void;
  onDismissError: () => void;
  onRetryError: () => void;
}

export function TablesStatusBanners({
  pendingApprovalNotice,
  lastCommittedBatch,
  error,
  undoingBatch,
  onDismissPendingApproval,
  onOpenApproval,
  onUndoBatch,
  onDismissCommittedBatch,
  onDismissError,
  onRetryError,
}: TablesStatusBannersProps) {
  const { locale, t } = useI18n();
  const toneLocale = locale === "zh-CN" ? "zh" : "en";

  return (
    <>
      {pendingApprovalNotice && (
        <ToneAlert
          tone="warning"
          locale={toneLocale}
          title={t("tables.approval.bannerTitle")}
          dismissible={Boolean(onDismissPendingApproval)}
          onDismiss={onDismissPendingApproval}
          action={
            onOpenApproval ? (
              <ToneButton
                variant="secondary"
                size="xs"
                onClick={() => onOpenApproval(pendingApprovalNotice.approvalId)}
              >
                {t("tables.approval.openQueue")}
              </ToneButton>
            ) : undefined
          }
        >
          <div className="space-y-1">
            <p>
              {pendingApprovalNotice.approvalId
                ? t("tables.approval.bannerDescWithId", { id: pendingApprovalNotice.approvalId })
                : t("tables.approval.bannerDesc")}
            </p>
            {pendingApprovalNotice.lockedFields.length > 0 && (
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("tables.approval.lockedFieldsHint", {
                  fields: pendingApprovalNotice.lockedFields.join(", "),
                })}
              </p>
            )}
          </div>
        </ToneAlert>
      )}

      {lastCommittedBatch && (
        <ToneAlert
          tone="success"
          locale={toneLocale}
          title={t("tables.ext.batchAppliedTitle")}
          action={
            <ToneButton
              variant="secondary"
              size="xs"
              loading={undoingBatch}
              onClick={() => onUndoBatch(lastCommittedBatch.batchId)}
            >
              <RotateCcw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {undoingBatch ? t("tables.undoing") : t("tables.undoAction")}
            </ToneButton>
          }
          dismissible
          onDismiss={onDismissCommittedBatch}
        >
          <span className="tone-tabular">
            {t("tables.undoBanner", { count: lastCommittedBatch.count })}
          </span>
        </ToneAlert>
      )}

      {error && (
        <ToneAlert
          tone="destructive"
          locale={toneLocale}
          title={t("tables.ext.operationFailedTitle")}
          dismissible
          onDismiss={onDismissError}
          action={
            <ToneButton variant="secondary" size="xs" onClick={onRetryError}>
              {t("common.refresh")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}
    </>
  );
}
