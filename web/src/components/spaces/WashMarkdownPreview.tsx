import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { useMemo } from "react";

import { ToneCheckbox } from "@/components/ui/checkbox";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneTextarea } from "@/components/ui/textarea";
import type { WashNumericAudit } from "@/lib/api-kb-living";
import { useI18n } from "@/lib/i18n";
import { SafeMarkdown } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { formatSecurityAlertText } from "./living-kb-p1-utils";

export interface WashMarkdownPreviewProps {
  numericAudit?: WashNumericAudit;
  mdTab: "preview" | "edit";
  onChangeMdTab: (next: "preview" | "edit") => void;
  markdownDraft: string;
  onChangeMarkdownDraft: (next: string) => void;
  submitAsProposal: boolean;
  onChangeSubmitAsProposal: (next: boolean) => void;
  disabled?: boolean;
  onNavigateUri?: FdbNavigateHandler;
}

export function WashMarkdownPreview({
  numericAudit,
  mdTab,
  onChangeMdTab,
  markdownDraft,
  onChangeMarkdownDraft,
  submitAsProposal,
  onChangeSubmitAsProposal,
  disabled = false,
  onNavigateUri,
}: WashMarkdownPreviewProps) {
  const { t, toneLocale } = useI18n();

  const mdTabOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"preview" | "edit">>>(
    () => [
      { value: "preview", label: t("kbLiving.wash.previewTab") },
      { value: "edit", label: t("kbLiving.wash.editTab") },
    ],
    [t],
  );

  return (
    <div className="space-y-4">
      {numericAudit && (
        <div
          data-slot="wash-numeric-audit"
          className={
            numericAudit.passed
              ? "flex flex-wrap items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-success-border)] bg-[var(--tone-success-soft)] px-3.5 py-2.5 text-[length:var(--tone-text-xs)] text-[var(--tone-success-ink)]"
              : "space-y-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-warning-border)] bg-[var(--tone-warning-soft)] px-3.5 py-2.5 text-[length:var(--tone-text-xs)] text-[var(--tone-warning-ink)]"
          }
        >
          <div className="flex items-center gap-1.5 font-medium">
            {numericAudit.passed ? (
              <CheckCircle2
                className="h-4 w-4 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            ) : (
              <AlertTriangle
                className="h-4 w-4 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            )}
            <span>
              {numericAudit.passed
                ? t("kbLiving.wash.numericPassed", {
                    count: numericAudit.source_token_count,
                  })
                : t("kbLiving.wash.numericWarning")}
            </span>
          </div>
          {!numericAudit.passed && (
            <div className="space-y-1 pl-5">
              {numericAudit.unmatched_tokens.length > 0 && (
                <div>
                  {t("kbLiving.wash.numericUnmatched", {
                    tokens: numericAudit.unmatched_tokens.join("、"),
                  })}
                </div>
              )}
              {numericAudit.added_tokens.length > 0 && (
                <div>
                  {t("kbLiving.wash.numericAdded", {
                    tokens: numericAudit.added_tokens.join("、"),
                  })}
                </div>
              )}
              {numericAudit.warnings.map((w, idx) => (
                <div key={idx}>{formatSecurityAlertText(w, t, toneLocale)}</div>
              ))}
            </div>
          )}
        </div>
      )}

      <div data-slot="wash-markdown-preview" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToneSegmentedControl
            size="sm"
            options={mdTabOptions}
            value={mdTab}
            disabled={disabled}
            onChange={onChangeMdTab}
            aria-label={t("kbLiving.wash.previewTab")}
          />
          <ToneCheckbox
            size="sm"
            checked={submitAsProposal}
            disabled={disabled}
            onCheckedChange={onChangeSubmitAsProposal}
            label={t("kbLiving.wash.submitAsProposal")}
            locale={toneLocale}
          />
        </div>
        {mdTab === "preview" ? (
          <div className="max-h-[320px] overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4">
            <SafeMarkdown content={markdownDraft} onNavigateUri={onNavigateUri} />
          </div>
        ) : (
          <ToneTextarea
            rows={12}
            disabled={disabled}
            value={markdownDraft}
            onChange={(e) => onChangeMarkdownDraft(e.target.value)}
            aria-label={t("kbLiving.wash.editTab")}
            className="font-mono! text-[length:var(--tone-text-xs)]"
          />
        )}
      </div>
    </div>
  );
}
