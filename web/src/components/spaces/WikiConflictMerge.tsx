import { AlertTriangle, Check, ClipboardCheck, RotateCcw, Save } from "lucide-react";
import { useState } from "react";

import { ToneDiffViewer } from "@/components/tone/diff-viewer";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneTextarea } from "@/components/ui/textarea";
import { useI18n } from "@/lib/i18n";

export interface WikiConflictMergeProps {
  fileName: string;
  localContent: string;
  serverContent: string;
  saving: boolean;
  onAcceptServer: () => void;
  onOverwriteLocal: () => Promise<void>;
  onSaveMerged?: (merged: string) => Promise<void>;
  onSaveAsSuggestion?: () => Promise<void>;
  onDismiss?: () => void;
}

export function WikiConflictMerge({
  fileName,
  localContent,
  serverContent,
  saving,
  onAcceptServer,
  onOverwriteLocal,
  onSaveMerged,
  onSaveAsSuggestion,
  onDismiss,
}: WikiConflictMergeProps) {
  const { t, toneLocale } = useI18n();
  const [manualMode, setManualMode] = useState(false);
  const [mergedDraft, setMergedDraft] = useState(localContent);
  const [prevConflictInputs, setPrevConflictInputs] = useState({ localContent, serverContent });
  if (
    prevConflictInputs.localContent !== localContent ||
    prevConflictInputs.serverContent !== serverContent
  ) {
    setPrevConflictInputs({ localContent, serverContent });
    setMergedDraft(localContent);
  }
  const [savingSuggestion, setSavingSuggestion] = useState(false);

  const busy = saving || savingSuggestion;

  const handleSaveAsSuggestion = async () => {
    if (!onSaveAsSuggestion || busy) return;
    setSavingSuggestion(true);
    try {
      await onSaveAsSuggestion();
    } finally {
      setSavingSuggestion(false);
    }
  };

  return (
    <ToneCard
      variant="subtle"
      radius="md"
      className="space-y-3 border border-[var(--tone-warning-border)] p-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-warning)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <div className="min-w-0 space-y-0.5">
            <h4 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {t("wiki.conflict.title")}
            </h4>
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("wiki.conflict.desc")}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {onSaveAsSuggestion && (
            <ToneButton
              type="button"
              variant="primary"
              size="xs"
              loading={savingSuggestion}
              disabled={saving}
              onClick={() => void handleSaveAsSuggestion()}
            >
              <ClipboardCheck
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("wiki.conflict.saveAsSuggestion")}
            </ToneButton>
          )}
          <ToneButton
            type="button"
            variant="secondary"
            size="xs"
            disabled={busy}
            onClick={onAcceptServer}
          >
            <RotateCcw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("wiki.conflict.useServer")}
          </ToneButton>
          {onSaveMerged && (
            <ToneButton
              type="button"
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={() => {
                setMergedDraft(localContent);
                setManualMode((v) => !v);
              }}
            >
              {manualMode ? t("wiki.conflict.showDiff") : t("wiki.conflict.manualMerge")}
            </ToneButton>
          )}
          <ToneButton
            type="button"
            variant={onSaveAsSuggestion ? "ghost" : "primary"}
            size="xs"
            loading={saving}
            disabled={savingSuggestion}
            onClick={() => void onOverwriteLocal()}
          >
            <Check className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("wiki.conflict.keepMine")}
          </ToneButton>
          {onDismiss && (
            <ToneButton type="button" variant="ghost" size="xs" disabled={busy} onClick={onDismiss}>
              {t("common.cancel")}
            </ToneButton>
          )}
        </div>
      </div>

      {manualMode && onSaveMerged ? (
        <div className="space-y-2">
          <ToneTextarea
            rows={10}
            value={mergedDraft}
            onChange={(e) => setMergedDraft(e.target.value)}
            aria-label={t("wiki.conflict.manualMerge")}
            className="font-mono! text-[length:var(--tone-text-xs)]"
          />
          <div className="flex justify-end">
            <ToneButton
              type="button"
              variant="primary"
              size="sm"
              loading={saving}
              onClick={() => void onSaveMerged(mergedDraft)}
            >
              <Save className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("wiki.conflict.saveMerged")}
            </ToneButton>
          </div>
        </div>
      ) : (
        <ToneDiffViewer
          key={`${fileName}:${serverContent.length}:${localContent.length}`}
          filename={fileName}
          oldCode={serverContent}
          newCode={localContent}
          defaultViewMode="split"
          readOnly
          locale={toneLocale}
          className="max-h-[320px] overflow-y-auto"
        />
      )}
    </ToneCard>
  );
}
