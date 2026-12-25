import { Copy, Cpu, Download, SlidersHorizontal, Sparkles, Trash2, X } from "lucide-react";
import { useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneFloatingBar } from "@/components/ui/floating-bar";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSpinner } from "@/components/ui/spinner";
import { useI18n } from "@/lib/i18n";
import type { TableField } from "@/types";

import type { AiSelectionResolution } from "./table-ai-fill-utils";
import type { TableAiColumnFillSlice } from "./useTableAiColumnFill";

export interface TablesAiSelectionBarProps {
  resolution: AiSelectionResolution;
  runningCount: number;
  onRunSelection: (
    recordIds: string[],
    fieldKeys: string[],
    promptOverride?: string,
  ) => Promise<void>;
  onDismiss: () => void;
}

/**
 * Tone UI floating selection-to-compute dock for VTable cell & row selections.
 * Supports 1-click AI column fill as well as temporary prompt overrides.
 */
export function TablesAiSelectionBar({
  resolution,
  runningCount,
  onRunSelection,
  onDismiss,
}: TablesAiSelectionBarProps) {
  const { toneLocale, t } = useI18n();
  const [promptOpen, setPromptOpen] = useState(false);
  const [customPrompt, setCustomPrompt] = useState("");

  const isRunning = runningCount > 0;
  const open = resolution.canRunAiFill || isRunning;
  const showPromptInput = promptOpen || resolution.requiresPromptOverride;
  const fieldKeys = resolution.targetAiFields.map((f) => f.field_key);
  const fieldNames = resolution.targetAiFields.map((f) => f.name).join(", ");

  async function triggerFill(withOverride: boolean) {
    if (isRunning || resolution.recordIds.length === 0 || fieldKeys.length === 0) return;
    const trimmedPrompt = withOverride ? customPrompt.trim() : "";
    if (resolution.requiresPromptOverride && !trimmedPrompt) return;
    await onRunSelection(resolution.recordIds, fieldKeys, trimmedPrompt || undefined);
    if (withOverride && trimmedPrompt) {
      setCustomPrompt("");
      setPromptOpen(false);
    }
  }

  return (
    <ToneFloatingBar
      open={open}
      position="inline"
      locale={toneLocale}
      ariaLabel={t("tables.aiFill.fillSelection")}
      onClear={isRunning ? undefined : onDismiss}
      className="w-full justify-between rounded-[var(--tone-radius-md)] border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-1.5 shadow-[var(--tone-shadow-sm)]"
    >
      <div
        data-testid="vtable-ai-selection-bar"
        className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)]"
      >
        <ToneBadge tone="info" size="sm">
          {isRunning ? (
            <ToneSpinner size="xs" />
          ) : (
            <Cpu className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          )}
          {isRunning
            ? t("tables.aiFill.runningProgress", { count: runningCount })
            : t("tables.aiFill.selectionSummary", {
                rows: resolution.recordIds.length,
                cells: resolution.cellCount,
              })}
        </ToneBadge>

        {fieldNames && !isRunning && (
          <span className="max-w-[220px] truncate text-[var(--tone-ink-muted)]" title={fieldNames}>
            {t("tables.aiFill.targetColumnsHint", { columns: fieldNames })}
          </span>
        )}

        {!resolution.requiresPromptOverride && (
          <ToneButton
            type="button"
            variant="primary"
            size="xs"
            disabled={isRunning || resolution.cellCount === 0}
            loading={isRunning}
            onClick={() => void triggerFill(false)}
            className="h-7 gap-1.5"
          >
            <Sparkles className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("tables.aiFill.fillSelectionWithCount", { count: resolution.cellCount })}
          </ToneButton>
        )}

        {!resolution.requiresPromptOverride && (
          <ToneButton
            type="button"
            variant={promptOpen ? "secondary" : "ghost"}
            size="xs"
            disabled={isRunning}
            onClick={() => setPromptOpen((v) => !v)}
            className="h-7 gap-1"
          >
            <SlidersHorizontal
              className="h-3 w-3"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("tables.aiFill.customPromptToggle")}
          </ToneButton>
        )}

        {showPromptInput && (
          <div className="flex min-w-[220px] flex-1 items-center gap-1.5">
            <ToneInput
              size="sm"
              value={customPrompt}
              disabled={isRunning}
              onChange={(e) => setCustomPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void triggerFill(true);
                }
              }}
              placeholder={t("tables.aiFill.customPromptPlaceholder")}
              aria-label={t("tables.aiFill.customPromptPlaceholder")}
              className="h-7 min-w-[180px] flex-1 text-[length:var(--tone-text-xs)]"
            />
            <ToneButton
              type="button"
              variant="secondary"
              size="xs"
              disabled={isRunning || !customPrompt.trim()}
              loading={isRunning}
              onClick={() => void triggerFill(true)}
              className="h-7 shrink-0 gap-1"
            >
              <Sparkles className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("tables.aiFill.customPromptRun")}
            </ToneButton>
            {promptOpen && !resolution.requiresPromptOverride && (
              <ToneButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("common.close")}
                onClick={() => setPromptOpen(false)}
                className="h-6 w-6"
              >
                <X className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            )}
          </div>
        )}
      </div>
    </ToneFloatingBar>
  );
}

export function TablesRowSelectionBar({
  open,
  selectedRowIds,
  fields,
  aiFill,
  onClear,
  onDuplicate,
  onExportCsv,
  onRequestDelete,
}: {
  open: boolean;
  selectedRowIds: ReadonlySet<string>;
  fields: ReadonlyArray<TableField>;
  aiFill?: TableAiColumnFillSlice;
  onClear: () => void;
  onDuplicate: () => void;
  onExportCsv: () => void;
  onRequestDelete: () => void;
}) {
  const { toneLocale, t } = useI18n();
  const aiFields = fields.filter((f) => f.type === "ai");

  return (
    <ToneFloatingBar open={open} position="fixed" locale={toneLocale} onClear={onClear}>
      <span className="tone-tabular pr-1 font-medium text-[var(--tone-ink)]">
        {t("tables.ext.selectedCount", { count: selectedRowIds.size })}
      </span>
      {aiFill && aiFields.length > 0 && (
        <ToneButton
          variant="primary"
          size="xs"
          loading={aiFill.aiRunningCount > 0}
          disabled={aiFill.aiRunningCount > 0}
          onClick={() =>
            void aiFill.handleRunAiSelection(
              Array.from(selectedRowIds),
              aiFields.map((f) => f.field_key),
            )
          }
        >
          <Sparkles className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("tables.aiFill.fillSelection")}
        </ToneButton>
      )}
      <ToneButton variant="secondary" size="xs" onClick={onDuplicate}>
        <Copy className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("tables.ext.bulkDuplicate")}
      </ToneButton>
      <ToneButton variant="secondary" size="xs" onClick={onExportCsv}>
        <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("tables.ext.exportSelectedCsv")}
      </ToneButton>
      <ToneButton variant="destructive" size="xs" onClick={onRequestDelete}>
        <Trash2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        {t("tables.ext.bulkDelete")}
      </ToneButton>
    </ToneFloatingBar>
  );
}
