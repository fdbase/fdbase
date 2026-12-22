import {
  AlertTriangle,
  Link2,
  LocateFixed,
  Lock,
  MessageSquarePlus,
  Save,
  Trash2,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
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
  error?: string | null;
  onDismissError?: () => void;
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
  error,
  onDismissError,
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
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  const draft = useMemo(
    () => (overrideState.key === recordKey ? { ...baseDraft, ...overrideState.values } : baseDraft),
    [baseDraft, overrideState, recordKey],
  );

  const isDirty = useMemo(() => {
    if (!record || record.locked || overrideState.key !== recordKey) return false;
    return Object.entries(overrideState.values).some(([k, val]) => (baseDraft[k] ?? "") !== val);
  }, [baseDraft, overrideState, record, recordKey]);

  function handleRequestClose() {
    if (saving || deleting) return;
    if (isDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    onClose();
  }

  function handleConfirmDiscard() {
    setDiscardConfirmOpen(false);
    setOverrideState({ key: "", values: {} });
    onClose();
  }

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
    <>
      <ToneSheet
        open={open && Boolean(record)}
        onClose={handleRequestClose}
        closeDisabled={saving || deleting}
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
              <ToneButton
                variant="secondary"
                size="sm"
                onClick={handleRequestClose}
                disabled={saving || deleting}
              >
                {t("common.cancel")}
              </ToneButton>
              {!record.locked && (
                <ToneButton
                  variant="primary"
                  size="sm"
                  loading={saving}
                  disabled={deleting}
                  onClick={handleSave}
                >
                  <Save
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("common.save")}
                </ToneButton>
              )}
            </>
          ) : undefined
        }
      >
        {record && (
          <div className="space-y-4">
            {error && (
              <ToneAlert
                tone="destructive"
                dismissible={Boolean(onDismissError)}
                onDismiss={onDismissError}
              >
                {error}
              </ToneAlert>
            )}

            {record.locked && (
              <ToneAlert tone="warning">
                <span className="inline-flex items-center gap-1.5">
                  <Lock
                    className="h-3.5 w-3.5 shrink-0"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{td("tables.ext.recordLockedNotice")}</span>
                </span>
              </ToneAlert>
            )}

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
                    label: td("tables.ext.recordNumberLabel"),
                    value: `#${record.auto_number}`,
                  },
                  ...(record.data_version !== undefined
                    ? [
                        {
                          id: "version",
                          label: td("tables.ext.recordVersionLabel"),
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
              const anomaly = classifyCellAnomaly(field, value, source, locale);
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
                      {anomaly.isAnomaly && (
                        <ToneBadge tone={anomaly.level === "critical" ? "destructive" : "warning"}>
                          {anomaly.level === "critical"
                            ? t("tables.anomalyCriticalFlag")
                            : t("tables.anomalyWarningFlag")}
                        </ToneBadge>
                      )}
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
                      locale={toneLocale}
                      value={draft[field.field_key] ?? ""}
                      options={choices.map((c) => ({ value: c, label: c }))}
                      onValueChange={(next) => updateFieldDraft(field.field_key, next)}
                    />
                  ) : field.type === "checkbox" ? (
                    <div className="py-0.5">
                      <ToneSwitch
                        id={`rec-detail-${field.field_key}`}
                        checked={draft[field.field_key] === "true"}
                        aria-label={field.name}
                        onCheckedChange={(checked) =>
                          updateFieldDraft(field.field_key, checked ? "true" : "false")
                        }
                      />
                    </div>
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
                      inputMode={
                        field.type === "number" ||
                        field.type === "currency" ||
                        field.type === "percent"
                          ? "decimal"
                          : undefined
                      }
                      className={
                        field.type === "number" ||
                        field.type === "currency" ||
                        field.type === "percent"
                          ? "tone-tabular"
                          : undefined
                      }
                      value={draft[field.field_key] ?? ""}
                      onCompositionStart={() => {
                        isComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        isComposingRef.current = false;
                        lastCompositionEndAtRef.current = Date.now();
                      }}
                      onChange={(e) => updateFieldDraft(field.field_key, e.target.value)}
                      onKeyDown={(e) => {
                        if (
                          e.nativeEvent.isComposing ||
                          e.keyCode === 229 ||
                          shouldIgnoreEnterForIME(
                            e,
                            isComposingRef.current,
                            lastCompositionEndAtRef.current,
                          )
                        ) {
                          return;
                        }
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleSave();
                        }
                      }}
                    />
                  )}

                  {anomaly.isAnomaly && anomaly.reason && (
                    <p
                      className={`flex items-center gap-1 text-[length:var(--tone-text-caption)] ${
                        anomaly.level === "critical"
                          ? "text-[var(--tone-danger-ink)]"
                          : "text-[var(--tone-warning-ink)]"
                      }`}
                    >
                      <AlertTriangle
                        className="h-3 w-3 shrink-0"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span>{anomaly.reason}</span>
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </ToneSheet>

      <ToneConfirmDialog
        open={discardConfirmOpen}
        onClose={() => setDiscardConfirmOpen(false)}
        onConfirm={handleConfirmDiscard}
        title={td("tables.ext.unsavedRecordTitle")}
        message={td("tables.ext.unsavedRecordMessage")}
        confirmLabel={td("tables.ext.discardChanges")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />
    </>
  );
}
