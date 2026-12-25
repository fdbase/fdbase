import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { TableField, TableSummary } from "@/types";
import { isRelationField, isSelectField } from "./table-format";
import type { FieldFormState, FormulaFormatMode } from "./table-modals-utils";
import { TableFieldChoiceEditor } from "./TableFieldChoiceEditor";
import { TableFormulaComposer } from "./TableFormulaComposer";

export interface TableFieldTypeConfigSectionProps {
  formKey: string;
  tableId: string;
  fields: ReadonlyArray<TableField>;
  editingField: TableField | null;
  form: FieldFormState;
  linkableTables: ReadonlyArray<TableSummary>;
  linkColumnsInTable: ReadonlyArray<TableField>;
  lookupTargetTableId: string;
  loadingTargetFields: boolean;
  targetFields: ReadonlyArray<TableField>;
  submitting: boolean;
  imeCompositionProps: {
    onCompositionStart: () => void;
    onCompositionEnd: () => void;
  };
  onFieldInputKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => void;
  onPatchForm: (patch: Partial<FieldFormState>) => void;
  onToggleFieldIndex?: (fieldId: string, enable: boolean) => Promise<void>;
}

export function TableFieldTypeConfigSection({
  formKey,
  tableId,
  fields,
  editingField,
  form,
  linkableTables,
  linkColumnsInTable,
  lookupTargetTableId,
  loadingTargetFields,
  targetFields,
  submitting,
  imeCompositionProps,
  onFieldInputKeyDown,
  onPatchForm,
  onToggleFieldIndex,
}: TableFieldTypeConfigSectionProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const {
    type,
    currency,
    formula,
    formulaFormat,
    minThreshold,
    choices,
    targetTableId,
    linkMultiple,
    linkFieldKey,
    targetFieldKey,
    rollupAgg,
    userMultiple,
    attachmentMultiple,
    aiInputFields,
    aiPrompt,
    aiAutoRun,
    required,
    description,
    sensitive,
  } = form;

  return (
    <>
      {/* Currency Config */}
      {type === "currency" && (
        <div className="space-y-1.5">
          <ToneLabel htmlFor="tbl-field-currency">{t("tables.fieldCurrency")}</ToneLabel>
          <ToneInput
            id="tbl-field-currency"
            value={currency}
            onChange={(e) => onPatchForm({ currency: e.target.value })}
            {...imeCompositionProps}
            onKeyDown={onFieldInputKeyDown}
            placeholder="USD"
            className="font-mono"
          />
        </div>
      )}

      {/* Formula Composer + Format & Threshold */}
      {type === "formula" && (
        <div className="space-y-3">
          <TableFormulaComposer
            tableId={tableId}
            fields={[...fields]}
            editingFieldKey={editingField?.field_key}
            expression={formula}
            onChange={(next) => onPatchForm({ formula: next })}
          />
          <div className="grid gap-3 border-t border-[var(--tone-border-subtle)] pt-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <ToneLabel htmlFor="tbl-formula-format">{t("tables.fieldFormulaFormat")}</ToneLabel>
              <ToneSelect
                id="tbl-formula-format"
                size="sm"
                locale={toneLocale}
                value={formulaFormat}
                options={[
                  { value: "number", label: t("tables.fieldFormulaFormat.number") },
                  { value: "currency", label: t("tables.fieldFormulaFormat.currency") },
                  { value: "percent", label: t("tables.fieldFormulaFormat.percent") },
                ]}
                onValueChange={(val) => onPatchForm({ formulaFormat: val as FormulaFormatMode })}
              />
            </div>
            {formulaFormat === "currency" && (
              <div className="space-y-1.5">
                <ToneLabel htmlFor="tbl-formula-currency">{t("tables.fieldCurrency")}</ToneLabel>
                <ToneInput
                  id="tbl-formula-currency"
                  size="sm"
                  value={currency}
                  onChange={(e) => onPatchForm({ currency: e.target.value })}
                  placeholder="USD"
                  className="font-mono"
                />
              </div>
            )}
            <div className="space-y-1.5">
              <ToneLabel htmlFor="tbl-formula-threshold" optionalLabel={t("common.optional")}>
                {t("tables.fieldMinThreshold")}
              </ToneLabel>
              <ToneInput
                id="tbl-formula-threshold"
                size="sm"
                type="number"
                inputMode="decimal"
                value={minThreshold}
                onChange={(e) => onPatchForm({ minThreshold: e.target.value })}
                placeholder={t("tables.fieldMinThresholdPlaceholder")}
                className="tone-tabular"
              />
            </div>
          </div>
        </div>
      )}

      {/* Select / Multi-Select Per-Item Option Builder with 8-Color Restrained Palette */}
      {isSelectField(type) && (
        <TableFieldChoiceEditor
          choices={choices}
          onChangeChoices={(next) => onPatchForm({ choices: next })}
        />
      )}

      {/* Link (Relation) Config */}
      {isRelationField(type) && (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-link-table" required>
              {t("tables.fieldLinkTable")}
            </ToneLabel>
            {linkableTables.length === 0 ? (
              <ToneAlert
                tone="warning"
                locale={toneLocale}
                title={toneLocale === "zh" ? "暂无可关联的数据表" : "No linkable tables"}
              >
                {t("tables.fieldLinkNoTables")}
              </ToneAlert>
            ) : (
              <ToneSelect
                id="tbl-field-link-table"
                locale={toneLocale}
                value={targetTableId}
                options={linkableTables.map((tb) => ({ value: tb.id, label: tb.name }))}
                placeholder={t("tables.fieldLinkTablePlaceholder")}
                onValueChange={(val) => onPatchForm({ targetTableId: val })}
              />
            )}
          </div>
          <ToneSwitch
            checked={linkMultiple}
            onCheckedChange={(v) => onPatchForm({ linkMultiple: v })}
            label={t("tables.fieldLinkMultiple")}
          />
        </div>
      )}

      {/* Lookup & Rollup Config */}
      {(type === "lookup" || type === "rollup") && (
        <div className="space-y-3">
          {linkColumnsInTable.length === 0 ? (
            <ToneAlert
              tone="warning"
              locale={toneLocale}
              title={toneLocale === "zh" ? "缺少关联字段" : "No link columns available"}
            >
              {t("tables.fieldLookupNoLinkCols")}
            </ToneAlert>
          ) : (
            <>
              <div className="space-y-1.5">
                <ToneLabel htmlFor="tbl-lookup-link-col" required>
                  {t("tables.fieldLookupLinkCol")}
                </ToneLabel>
                <ToneSelect
                  id="tbl-lookup-link-col"
                  locale={toneLocale}
                  value={linkFieldKey}
                  options={linkColumnsInTable.map((f) => ({ value: f.field_key, label: f.name }))}
                  placeholder={t("tables.fieldLookupLinkPlaceholder")}
                  onValueChange={(val) => onPatchForm({ linkFieldKey: val, targetFieldKey: "" })}
                />
              </div>

              {lookupTargetTableId && (
                <div className="space-y-1.5">
                  <ToneLabel htmlFor="tbl-lookup-target-col" required>
                    {t("tables.fieldLookupTargetCol")}
                  </ToneLabel>
                  {loadingTargetFields ? (
                    <ToneSkeleton className="h-9 w-full" />
                  ) : (
                    <ToneSelect
                      id="tbl-lookup-target-col"
                      locale={toneLocale}
                      value={targetFieldKey}
                      options={targetFields.map((f) => ({ value: f.field_key, label: f.name }))}
                      placeholder={t("tables.fieldLookupTargetPlaceholder")}
                      onValueChange={(val) => onPatchForm({ targetFieldKey: val })}
                    />
                  )}
                </div>
              )}

              {type === "rollup" && (
                <div className="space-y-1.5">
                  <ToneLabel htmlFor="tbl-rollup-agg">{t("tables.fieldRollupAgg")}</ToneLabel>
                  <ToneSelect
                    id="tbl-rollup-agg"
                    locale={toneLocale}
                    value={rollupAgg}
                    options={[
                      { value: "sum", label: t("tables.fieldRollupAgg.sum") },
                      { value: "avg", label: t("tables.fieldRollupAgg.avg") },
                      { value: "min", label: t("tables.fieldRollupAgg.min") },
                      { value: "max", label: t("tables.fieldRollupAgg.max") },
                      { value: "count", label: t("tables.fieldRollupAgg.count") },
                    ]}
                    onValueChange={(val) => onPatchForm({ rollupAgg: val })}
                  />
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* User (Member) Config */}
      {type === "user" && (
        <div className="space-y-2">
          <ToneSwitch
            checked={userMultiple !== false}
            onCheckedChange={(v) => onPatchForm({ userMultiple: v })}
            label={t("tables.richField.userMultipleToggle")}
          />
        </div>
      )}

      {/* Attachment (VFS) Config */}
      {type === "attachment" && (
        <div className="space-y-2">
          <ToneSwitch
            checked={attachmentMultiple !== false}
            onCheckedChange={(v) => onPatchForm({ attachmentMultiple: v })}
            label={t("tables.richField.attachmentMultipleToggle")}
          />
        </div>
      )}

      {/* AI Autofill Column Config */}
      {type === "ai" && (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <ToneLabel>{t("tables.richField.aiInputFieldsLabel")}</ToneLabel>
            <div className="tone-scrollbar max-h-36 space-y-1 overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-2">
              {fields
                .filter((f) => f.id !== editingField?.id && f.type !== "ai")
                .map((f) => {
                  const selectedList = aiInputFields ?? [];
                  const checked = selectedList.includes(f.field_key);
                  return (
                    <ToneCheckbox
                      key={f.id}
                      size="sm"
                      checked={checked}
                      label={f.name}
                      onCheckedChange={(nextChecked) => {
                        const next = nextChecked
                          ? Array.from(new Set([...selectedList, f.field_key]))
                          : selectedList.filter((k) => k !== f.field_key);
                        onPatchForm({ aiInputFields: next });
                      }}
                    />
                  );
                })}
            </div>
          </div>

          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-ai-prompt" required>
              {t("tables.richField.aiPromptLabel")}
            </ToneLabel>
            <ToneTextarea
              id="tbl-ai-prompt"
              rows={3}
              value={aiPrompt ?? ""}
              onChange={(e) => onPatchForm({ aiPrompt: e.target.value })}
              placeholder={t("tables.richField.aiPromptPlaceholder")}
            />
          </div>

          <ToneSwitch
            checked={aiAutoRun !== false}
            onCheckedChange={(v) => onPatchForm({ aiAutoRun: v })}
            label={t("tables.richField.aiAutoRunToggle")}
          />
        </div>
      )}

      {/* Help description & Advanced settings */}
      <ToneCollapsible
        key={formKey}
        defaultOpen={
          sensitive || Boolean(editingField?.indexed) || required || Boolean(description)
        }
        trigger={
          <span className="text-[var(--tone-ink-secondary)]">{t("setup.provider.advanced")}</span>
        }
        className="border-t border-[var(--tone-border-subtle)] pt-2"
      >
        <div className="space-y-3 pt-1">
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-desc" optionalLabel={t("common.optional")}>
              {t("tables.fieldDescription")}
            </ToneLabel>
            <ToneInput
              id="tbl-field-desc"
              size="sm"
              value={description}
              onChange={(e) => onPatchForm({ description: e.target.value })}
              placeholder={t("tables.fieldDescriptionPlaceholder")}
            />
          </div>

          {type !== "formula" && type !== "lookup" && type !== "rollup" && (
            <ToneSwitch
              checked={required}
              onCheckedChange={(v) => onPatchForm({ required: v })}
              label={t("tables.fieldRequiredToggle")}
            />
          )}

          {(type === "number" || type === "percent") && (
            <div className="space-y-1.5">
              <ToneLabel htmlFor="tbl-num-threshold" optionalLabel={t("common.optional")}>
                {t("tables.fieldMinThreshold")}
              </ToneLabel>
              <ToneInput
                id="tbl-num-threshold"
                size="sm"
                type="number"
                inputMode="decimal"
                value={minThreshold}
                onChange={(e) => onPatchForm({ minThreshold: e.target.value })}
                placeholder={t("tables.fieldMinThresholdPlaceholder")}
                className="tone-tabular"
              />
            </div>
          )}

          <ToneSwitch
            checked={sensitive}
            onCheckedChange={(v) => onPatchForm({ sensitive: v })}
            label={t("tables.fieldSensitive")}
          />

          {editingField && onToggleFieldIndex && (
            <ToneSwitch
              checked={Boolean(editingField.indexed)}
              disabled={submitting}
              onCheckedChange={(v) => void onToggleFieldIndex(editingField.id, v)}
              label={td("tables.ext.fieldIndexed")}
            />
          )}
        </div>
      </ToneCollapsible>
    </>
  );
}
