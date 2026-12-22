import { Link2, LocateFixed, MessageSquarePlus, Save, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDescriptions, type ToneDescriptionItem } from "@/components/ui/descriptions";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSwitch } from "@/components/ui/switch";
import { useI18n } from "@/lib/i18n";
import { useDataT } from "@/lib/api-data";
import {
  type AnomalyLevel,
  classifyCellAnomaly,
  getRecordFieldValue,
  hasSourceAnchor,
  resolveSourceRelPath,
  shouldIgnoreEnterForIME,
} from "@/lib/tables-ux";
import type { CellSource, TableField, TableRecord } from "@/types";
import {
  coerceInputValue,
  extractSelectChoices,
  formatCellValue,
  isFormulaField,
  isSingleSelectField,
  normalizeCellSource,
  rawEditValue,
} from "./table-format";

interface TablesRecordDrawerProps {
  open: boolean;
  record: TableRecord | null;
  fields: TableField[];
  saving: boolean;
  deleting: boolean;
  onClose: () => void;
  onSavePatch: (record: TableRecord, patch: Record<string, unknown>) => Promise<void>;
  onDeleteRecord: (record: TableRecord) => void | Promise<void>;
  onAskAiRecord?: (record: TableRecord) => void;
  onOpenCollabRecord?: (record: TableRecord) => void;
  onOpenSourceInspector: (params: {
    rowLabel: string;
    fieldName: string;
    displayValue: string;
    source: CellSource;
    anomalyLevel: AnomalyLevel;
    anomalyReason?: string;
  }) => void;
}

export function TablesRecordDrawer({
  open,
  record,
  fields,
  saving,
  deleting,
  onClose,
  onSavePatch,
  onDeleteRecord,
  onAskAiRecord,
  onOpenCollabRecord,
  onOpenSourceInspector,
}: TablesRecordDrawerProps) {
  const { locale, toneLocale, t } = useI18n();
  const td = useDataT();
  const recordKey = record ? `${record.id}:${record.data_version ?? 0}` : "";
  const baseDraft = useMemo(() => {
    const init: Record<string, string> = {};
    if (!record) return init;
    for (const f of fields) {
      init[f.field_key] = rawEditValue(f, getRecordFieldValue(record, f));
    }
    return init;
  }, [fields, record]);

  const [overrideState, setOverrideState] = useState<{
    key: string;
    values: Record<string, string>;
  }>({ key: "", values: {} });

  const draft = useMemo(
    () => (overrideState.key === recordKey ? { ...baseDraft, ...overrideState.values } : baseDraft),
    [baseDraft, overrideState, recordKey],
  );

  function updateFieldDraft(fieldKey: string, nextVal: string) {
    setOverrideState((prev) => ({
      key: recordKey,
      values:
        prev.key === recordKey ? { ...prev.values, [fieldKey]: nextVal } : { [fieldKey]: nextVal },
    }));
  }

  function handleSave() {
    if (!record || saving) return;
    const patch: Record<string, unknown> = {};
    for (const f of fields) {
      if (isFormulaField(f) || f.type === "auto_number") continue;
      const prevVal = record.data?.[f.field_key];
      const nextRaw = draft[f.field_key] ?? "";
      const coerced = coerceInputValue(f, nextRaw, prevVal);
      if (String(coerced ?? "") !== String(prevVal ?? "")) {
        patch[f.field_key] = coerced;
      }
    }
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    void onSavePatch(record, patch);
  }

  return (
    <ToneSheet
      open={open && Boolean(record)}
      onClose={onClose}
      side="right"
      title={record ? td("tables.ext.recordDetailTitle", { num: record.auto_number }) : ""}
      locale={toneLocale}
      footer={
        record ? (
          <>
            {!record.locked && (
              <ToneButton
                variant="destructive"
                size="sm"
                loading={deleting}
                disabled={saving}
                onClick={() => void onDeleteRecord(record)}
              >
                <Trash2
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {td("tables.ext.deleteRow")}
              </ToneButton>
            )}
            <div className="flex-1" />
            <ToneButton variant="secondary" size="sm" onClick={onClose} disabled={saving}>
              {t("common.cancel")}
            </ToneButton>
            {!record.locked && (
              <ToneButton variant="primary" size="sm" loading={saving} onClick={handleSave}>
                <Save className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("common.save")}
              </ToneButton>
            )}
          </>
        ) : undefined
      }
    >
      {record && (
        <div className="space-y-4">
          {(onAskAiRecord || onOpenCollabRecord) && (
            <div className="flex flex-wrap items-center gap-2 border-b border-[var(--tone-border-subtle)] pb-3">
              {onAskAiRecord && (
                <ToneButton variant="secondary" size="xs" onClick={() => onAskAiRecord(record)}>
                  <MessageSquarePlus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {td("tables.ext.askAiRecord")}
                </ToneButton>
              )}
              {onOpenCollabRecord && (
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() => onOpenCollabRecord(record)}
                >
                  <Link2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {td("tables.ext.collabRecord")}
                </ToneButton>
              )}
            </div>
          )}

          <ToneDescriptions
            bordered={false}
            columns={2}
            items={
              [
                {
                  id: "auto-number",
                  label: "#",
                  value: `#${record.auto_number}`,
                },
                ...(record.data_version !== undefined
                  ? [
                      {
                        id: "version",
                        label: "v",
                        value: `v${record.data_version}`,
                        mono: true,
                      },
                    ]
                  : []),
              ] satisfies ToneDescriptionItem[]
            }
            className="tone-tabular border-b border-[var(--tone-border-subtle)] pb-3"
          />
          {fields.map((field) => {
            const isFx = isFormulaField(field);
            const isReadOnly = isFx || field.type === "auto_number" || Boolean(record.locked);
            const value = getRecordFieldValue(record, field);
            const displayValue = formatCellValue(field, value, record, locale);
            const source = normalizeCellSource(record.cell_sources?.[field.field_key]);
            const hasSrc = hasSourceAnchor(source);
            const sourcePath = resolveSourceRelPath(source);
            const anomaly = classifyCellAnomaly(field, value, source);
            const choices = isSingleSelectField(field) ? extractSelectChoices(field) : [];

            return (
              <div key={field.id} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <ToneLabel htmlFor={`rec-detail-${field.field_key}`}>
                    {field.name}
                    {field.sensitive && (
                      <span className="ml-1.5 text-[var(--tone-warning-ink)]">
                        ({td("tables.ext.sensitiveTag")})
                      </span>
                    )}
                  </ToneLabel>
                  <div className="flex items-center gap-1.5">
                    {isFx && <ToneBadge tone="ai">FX()</ToneBadge>}
                    {hasSrc && source && (
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          onOpenSourceInspector({
                            rowLabel: `#${record.auto_number}`,
                            fieldName: field.name,
                            displayValue,
                            source,
                            anomalyLevel: anomaly.level,
                            anomalyReason: anomaly.reason,
                          })
                        }
                        aria-label={`${field.name}: ${sourcePath || t("tables.sourceBadge")}`}
                        className={`tone-touch-target h-6 px-1.5 text-[length:var(--tone-text-xs)] ${sourcePath ? "font-mono" : "font-sans"}`}
                      >
                        <LocateFixed
                          className="h-3 w-3"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {sourcePath || t("tables.sourceBadge")}
                      </ToneButton>
                    )}
                  </div>
                </div>

                {isReadOnly ? (
                  <div className="tone-tabular rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-2 font-sans text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
                    {displayValue}
                  </div>
                ) : isSingleSelectField(field) && choices.length > 0 ? (
                  <ToneSelect
                    id={`rec-detail-${field.field_key}`}
                    size="sm"
                    value={draft[field.field_key] ?? ""}
                    options={choices.map((c) => ({ value: c, label: c }))}
                    onValueChange={(next) => updateFieldDraft(field.field_key, next)}
                  />
                ) : field.type === "checkbox" ? (
                  <ToneSwitch
                    id={`rec-detail-${field.field_key}`}
                    checked={draft[field.field_key] === "true"}
                    label={field.name}
                    onCheckedChange={(checked) =>
                      updateFieldDraft(field.field_key, checked ? "true" : "false")
                    }
                  />
                ) : (
                  <ToneInput
                    id={`rec-detail-${field.field_key}`}
                    size="sm"
                    type={
                      field.type === "date"
                        ? "date"
                        : field.type === "number" ||
                            field.type === "currency" ||
                            field.type === "percent"
                          ? "number"
                          : "text"
                    }
                    className={
                      field.type === "number" ||
                      field.type === "currency" ||
                      field.type === "percent"
                        ? "tone-tabular"
                        : undefined
                    }
                    value={draft[field.field_key] ?? ""}
                    onChange={(e) => updateFieldDraft(field.field_key, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                        e.preventDefault();
                        handleSave();
                      }
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </ToneSheet>
  );
}
