import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { TonePopover } from "@/components/ui/popover";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import { apiData, type TableFieldImpact, useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import {
  deriveIdentifierFromName,
  isValidFieldKey,
  shouldIgnoreEnterForIME,
} from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { TableField, TableFieldType, TableSummary } from "@/types";
import {
  getFormulaExpr,
  getSelectToneStyle,
  isRelationField,
  isSelectField,
  normalizeFieldTypeForSubmit,
  normalizeSelectChoices,
  SELECT_TONE_PALETTE,
  type SelectChoiceItem,
  type SelectToneColor,
} from "./table-format";
import { TableFormulaComposer } from "./TableFormulaComposer";

export interface FieldModalProps {
  open: boolean;
  tableId?: string;
  fields?: TableField[];
  tables?: TableSummary[];
  editingField: TableField | null;
  fieldTypeOptions?: ReadonlyArray<ToneSelectOption>;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmitCreate: (payload: {
    field_key: string;
    name: string;
    type: TableFieldType;
    options: Record<string, unknown>;
    sensitive: boolean;
  }) => Promise<void>;
  onSubmitEdit: (
    fieldId: string,
    payload: {
      name: string;
      type?: TableFieldType;
      options: Record<string, unknown>;
      merge_options?: boolean;
      sensitive: boolean;
    },
  ) => Promise<void>;
  onToggleFieldIndex?: (fieldId: string, enable: boolean) => Promise<void>;
}

interface EditableChoiceRow {
  id: string;
  value: string;
  label: string;
  color: SelectToneColor;
}

type UiFieldType = TableFieldType | "long_text" | "datetime";
type FormulaFormatMode = "number" | "currency" | "percent";

function toEditableChoiceRows(field: TableField | null): EditableChoiceRow[] {
  if (!field) return [];
  return normalizeSelectChoices(field).map((item: SelectChoiceItem, idx: number) => ({
    id: `c-${idx}-${item.value}`,
    value: item.value,
    label: item.label,
    color: item.color,
  }));
}

function getAllowedEditTypes(currentType: TableFieldType): TableFieldType[] {
  const norm = normalizeFieldTypeForSubmit(currentType);
  if (norm === "number") return ["number", "currency"];
  if (norm === "currency") return ["currency", "number"];
  if (norm === "single_select") return ["single_select", "multi_select", "text"];
  return [];
}

function resolveInitialUiType(field: TableField | null): UiFieldType {
  if (!field) return "text";
  if (field.type === "text" && field.options?.multiline === true) return "long_text";
  if (field.type === "date" && field.options?.include_time === true) return "datetime";
  return normalizeFieldTypeForSubmit(field.type);
}

function resolveFormulaFormat(field: TableField | null): FormulaFormatMode {
  if (!field?.options) return "number";
  if (typeof field.options.currency === "string" && field.options.currency.trim())
    return "currency";
  if (field.options.format === "percent") return "percent";
  return "number";
}

function ChoiceColorPicker({
  color,
  onChange,
}: {
  color: SelectToneColor;
  onChange: (next: SelectToneColor) => void;
}) {
  const { toneLocale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const current = getSelectToneStyle(color);

  return (
    <TonePopover
      open={open}
      onOpenChange={setOpen}
      align="start"
      locale={toneLocale}
      className="w-44 p-2"
      trigger={
        <ToneButton
          variant="secondary"
          size="icon-sm"
          aria-label={t("tables.fieldChoiceColor")}
          className="h-8 w-8 shrink-0 shadow-none"
        >
          <span
            aria-hidden="true"
            style={{ backgroundColor: current.dot }}
            className="h-3 w-3 rounded-full"
          />
        </ToneButton>
      }
    >
      <div className="grid grid-cols-4 gap-1.5">
        {SELECT_TONE_PALETTE.map((item) => {
          const active = item.id === color;
          return (
            <ToneButton
              key={item.id}
              variant="secondary"
              size="icon-sm"
              title={toneLocale === "zh" ? item.labelZh : item.labelEn}
              aria-label={toneLocale === "zh" ? item.labelZh : item.labelEn}
              onClick={() => {
                onChange(item.id);
                setOpen(false);
              }}
              style={{
                backgroundColor: item.bg,
                borderColor: active ? item.dot : item.border,
              }}
              className={toneCn(
                "h-8 w-full shadow-none",
                active && "ring-2 ring-[var(--tone-ink)]/20",
              )}
            >
              <span
                aria-hidden="true"
                style={{ backgroundColor: item.dot }}
                className="h-2.5 w-2.5 rounded-full"
              />
            </ToneButton>
          );
        })}
      </div>
    </TonePopover>
  );
}

export function TableFieldModal({
  open,
  tableId = "",
  fields = [],
  tables = [],
  editingField,
  submitting,
  error,
  onClose,
  onSubmitCreate,
  onSubmitEdit,
  onToggleFieldIndex,
}: FieldModalProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const isEdit = Boolean(editingField);
  const formKey = open ? `${editingField?.id ?? "__new__"}` : "__closed__";
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const [localError, setLocalError] = useState<string | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkText, setBulkText] = useState("");
  const [targetFieldsCache, setTargetFieldsCache] = useState<Record<string, TableField[]>>({});

  const [formState, setFormState] = useState<{
    key: string;
    fieldKey: string;
    name: string;
    type: UiFieldType;
    currency: string;
    formula: string;
    formulaFormat: FormulaFormatMode;
    minThreshold: string;
    choices: EditableChoiceRow[];
    targetTableId: string;
    linkMultiple: boolean;
    linkFieldKey: string;
    targetFieldKey: string;
    rollupAgg: string;
    required: boolean;
    description: string;
    sensitive: boolean;
  }>({
    key: "",
    fieldKey: "",
    name: "",
    type: "text",
    currency: "USD",
    formula: "",
    formulaFormat: "number",
    minThreshold: "",
    choices: [],
    targetTableId: "",
    linkMultiple: true,
    linkFieldKey: "",
    targetFieldKey: "",
    rollupAgg: "sum",
    required: false,
    description: "",
    sensitive: false,
  });

  const activeForm =
    formState.key === formKey
      ? formState
      : {
          key: formKey,
          fieldKey: editingField?.field_key ?? "",
          name: editingField?.name ?? "",
          type: resolveInitialUiType(editingField),
          currency:
            typeof editingField?.options?.currency === "string"
              ? editingField.options.currency
              : "USD",
          formula: editingField ? getFormulaExpr(editingField) : "",
          formulaFormat: resolveFormulaFormat(editingField),
          minThreshold:
            editingField?.options?.min_threshold !== undefined &&
            editingField?.options?.min_threshold !== null
              ? String(editingField.options.min_threshold)
              : "",
          choices: toEditableChoiceRows(editingField),
          targetTableId:
            typeof editingField?.options?.target_table_id === "string"
              ? editingField.options.target_table_id
              : "",
          linkMultiple: editingField?.options?.multiple !== false,
          linkFieldKey:
            typeof editingField?.options?.link_field_key === "string"
              ? editingField.options.link_field_key
              : "",
          targetFieldKey:
            typeof editingField?.options?.target_field_key === "string"
              ? editingField.options.target_field_key
              : "",
          rollupAgg:
            typeof editingField?.options?.aggregation === "string"
              ? editingField.options.aggregation
              : "sum",
          required: Boolean(editingField?.options?.required),
          description:
            typeof editingField?.options?.description === "string"
              ? editingField.options.description
              : "",
          sensitive: Boolean(editingField?.sensitive),
        };

  const {
    fieldKey,
    name,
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
    required,
    description,
    sensitive,
  } = activeForm;

  const patchForm = (patch: Partial<typeof activeForm>) => {
    setLocalError(null);
    setFormState({ ...activeForm, ...patch, key: formKey });
  };

  // Full grouped 15+ field types
  const allGroupedTypeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "text", label: t("tables.fieldType.text"), group: t("tables.fieldGroup.basic") },
      {
        value: "long_text",
        label: t("tables.fieldType.longText"),
        group: t("tables.fieldGroup.basic"),
      },
      { value: "number", label: t("tables.fieldType.number"), group: t("tables.fieldGroup.basic") },
      {
        value: "currency",
        label: t("tables.fieldType.currency"),
        group: t("tables.fieldGroup.basic"),
      },
      {
        value: "percent",
        label: t("tables.fieldType.percent"),
        group: t("tables.fieldGroup.basic"),
      },
      { value: "date", label: t("tables.fieldType.date"), group: t("tables.fieldGroup.basic") },
      {
        value: "datetime",
        label: t("tables.fieldType.datetime"),
        group: t("tables.fieldGroup.basic"),
      },
      {
        value: "checkbox",
        label: t("tables.fieldType.checkbox"),
        group: t("tables.fieldGroup.basic"),
      },
      { value: "url", label: t("tables.fieldType.url"), group: t("tables.fieldGroup.basic") },
      { value: "email", label: t("tables.fieldType.email"), group: t("tables.fieldGroup.basic") },
      {
        value: "single_select",
        label: t("tables.fieldType.select"),
        group: t("tables.fieldGroup.choice"),
      },
      {
        value: "multi_select",
        label: t("tables.fieldType.multiSelect"),
        group: t("tables.fieldGroup.choice"),
      },
      { value: "link", label: t("tables.fieldType.link"), group: t("tables.fieldGroup.relation") },
      {
        value: "lookup",
        label: t("tables.fieldType.lookup"),
        group: t("tables.fieldGroup.relation"),
      },
      {
        value: "rollup",
        label: t("tables.fieldType.rollup"),
        group: t("tables.fieldGroup.relation"),
      },
      {
        value: "formula",
        label: t("tables.fieldType.formula"),
        group: t("tables.fieldGroup.relation"),
      },
    ],
    [t],
  );

  const allowedEditTypes = useMemo(
    () => (editingField ? getAllowedEditTypes(editingField.type) : []),
    [editingField],
  );

  const editTypeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      allowedEditTypes.map((ft) => {
        const matched = allGroupedTypeOptions.find((opt) => opt.value === ft);
        return { value: ft, label: matched?.label || ft };
      }),
    [allGroupedTypeOptions, allowedEditTypes],
  );

  const linkableTables = useMemo(() => tables.filter((tb) => tb.id !== tableId), [tableId, tables]);

  const linkColumnsInTable = useMemo(
    () => fields.filter((f) => isRelationField(f) && f.id !== editingField?.id),
    [editingField?.id, fields],
  );

  const selectedLinkColumn = useMemo(
    () => linkColumnsInTable.find((f) => f.field_key === linkFieldKey) ?? null,
    [linkColumnsInTable, linkFieldKey],
  );

  const lookupTargetTableId =
    typeof selectedLinkColumn?.options?.target_table_id === "string"
      ? selectedLinkColumn.options.target_table_id
      : "";

  const loadingTargetFields =
    open &&
    (type === "lookup" || type === "rollup") &&
    Boolean(lookupTargetTableId) &&
    !targetFieldsCache[lookupTargetTableId];

  // Fetch target table fields when configuring lookup / rollup
  useEffect(() => {
    if (!loadingTargetFields || !lookupTargetTableId) return;
    let active = true;
    const controller = new AbortController();
    api
      .getTable(lookupTargetTableId, { signal: controller.signal })
      .then((res) => {
        if (active) {
          setTargetFieldsCache((prev) => ({ ...prev, [lookupTargetTableId]: res.fields ?? [] }));
        }
      })
      .catch((err: unknown) => {
        if (active && !isAbortError(err)) {
          setTargetFieldsCache((prev) => ({ ...prev, [lookupTargetTableId]: [] }));
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [loadingTargetFields, lookupTargetTableId]);

  const targetFields = lookupTargetTableId ? (targetFieldsCache[lookupTargetTableId] ?? []) : [];

  const trimmedKey = fieldKey.trim();
  const keyValid = isEdit || trimmedKey === "" || isValidFieldKey(trimmedKey);
  const canSubmit = Boolean(name.trim()) && keyValid;

  const imeCompositionProps = {
    onCompositionStart: () => {
      isComposingRef.current = true;
    },
    onCompositionEnd: () => {
      isComposingRef.current = false;
      lastCompositionEndAtRef.current = Date.now();
    },
  };

  function handleFieldInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (
      e.nativeEvent.isComposing ||
      e.keyCode === 229 ||
      shouldIgnoreEnterForIME(e, isComposingRef.current, lastCompositionEndAtRef.current)
    ) {
      return;
    }
    if (e.key !== "Enter") return;
    if (!canSubmit || submitting) return;
    e.preventDefault();
    handleSubmit();
  }

  function handleAddChoice() {
    const nextColor =
      SELECT_TONE_PALETTE[choices.length % SELECT_TONE_PALETTE.length]?.id ?? "slate";
    patchForm({
      choices: [
        ...choices,
        { id: `new-${Date.now()}-${choices.length}`, value: "", label: "", color: nextColor },
      ],
    });
  }

  function handleApplyBulkChoices() {
    const lines = bulkText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) return;
    const existingLabels = new Set(choices.map((c) => c.label.toLowerCase()));
    const appended: EditableChoiceRow[] = [];
    for (const line of lines) {
      if (existingLabels.has(line.toLowerCase())) continue;
      existingLabels.add(line.toLowerCase());
      const color =
        SELECT_TONE_PALETTE[(choices.length + appended.length) % SELECT_TONE_PALETTE.length]?.id ??
        "slate";
      appended.push({
        id: `bulk-${Date.now()}-${appended.length}`,
        value: line,
        label: line,
        color,
      });
    }
    if (appended.length > 0) {
      patchForm({ choices: [...choices, ...appended] });
    }
    setBulkText("");
    setBulkOpen(false);
  }

  function moveChoice(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= choices.length) return;
    const next = [...choices];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item!);
    patchForm({ choices: next });
  }

  function handleSubmit() {
    if (!name.trim()) return;
    const resolvedKey = isEdit
      ? editingField!.field_key
      : trimmedKey || deriveIdentifierFromName(name, "field_key");
    if (!isEdit && resolvedKey && !isValidFieldKey(resolvedKey)) {
      setLocalError(td("tables.ext.fieldKeyInvalid"));
      return;
    }

    const submitType: TableFieldType =
      type === "long_text"
        ? "text"
        : type === "datetime"
          ? "date"
          : normalizeFieldTypeForSubmit(type);

    const options: Record<string, unknown> = { ...editingField?.options };
    if (required) options.required = true;
    else delete options.required;

    if (description.trim()) options.description = description.trim();
    else delete options.description;

    if (type === "long_text") {
      options.multiline = true;
    } else if (type === "text") {
      delete options.multiline;
    }

    if (type === "datetime") {
      options.include_time = true;
    } else if (type === "date") {
      delete options.include_time;
    }

    if (submitType === "currency") {
      options.currency = currency.trim().toUpperCase() || "USD";
    } else if (submitType === "formula") {
      if (formula.trim()) {
        options.expression = formula.trim();
      } else {
        delete options.expression;
        delete options.formula;
      }
      if (formulaFormat === "currency") {
        options.currency = currency.trim().toUpperCase() || "USD";
        delete options.format;
      } else if (formulaFormat === "percent") {
        options.format = "percent";
        delete options.currency;
      } else {
        delete options.currency;
        delete options.format;
      }
      if (minThreshold.trim() !== "" && Number.isFinite(Number(minThreshold))) {
        options.min_threshold = Number(minThreshold);
      } else {
        delete options.min_threshold;
      }
    } else if (submitType === "number" || submitType === "percent") {
      if (minThreshold.trim() !== "" && Number.isFinite(Number(minThreshold))) {
        options.min_threshold = Number(minThreshold);
      } else {
        delete options.min_threshold;
      }
    } else if (isSelectField(submitType)) {
      const cleaned = choices
        .map((row) => {
          const cleanLabel = row.label.trim();
          const cleanVal = row.value.trim() || cleanLabel;
          return cleanVal
            ? { value: cleanVal, label: cleanLabel || cleanVal, color: row.color }
            : null;
        })
        .filter((x): x is SelectChoiceItem => x !== null);
      options.choices = cleaned;
      const colorMap: Record<string, string> = {};
      for (const c of cleaned) colorMap[c.value] = c.color;
      options.choice_colors = colorMap;
    } else if (submitType === "link") {
      if (targetTableId) options.target_table_id = targetTableId;
      options.multiple = linkMultiple;
    } else if (submitType === "lookup" || submitType === "rollup") {
      if (linkFieldKey) options.link_field_key = linkFieldKey;
      if (targetFieldKey) options.target_field_key = targetFieldKey;
      if (submitType === "rollup") {
        options.aggregation = rollupAgg || "sum";
      }
    }

    if (editingField) {
      const changedType =
        submitType !== normalizeFieldTypeForSubmit(editingField.type) ? submitType : undefined;
      void onSubmitEdit(editingField.id, {
        name: name.trim(),
        ...(changedType ? { type: changedType } : {}),
        options,
        merge_options: false,
        sensitive,
      });
    } else {
      void onSubmitCreate({
        field_key: resolvedKey,
        name: name.trim(),
        type: submitType,
        options,
        sensitive,
      });
    }
  }

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      closeDisabled={submitting}
      title={isEdit ? td("tables.ext.editField") : t("tables.createFieldTitle")}
      maxWidth={type === "formula" ? "lg" : "md"}
      footer={
        <>
          <ToneButton variant="secondary" size="sm" disabled={submitting} onClick={onClose}>
            {t("common.cancel")}
          </ToneButton>
          <ToneButton
            variant="primary"
            size="sm"
            loading={submitting}
            disabled={!canSubmit}
            onClick={handleSubmit}
          >
            {isEdit ? t("common.save") : t("common.add")}
          </ToneButton>
        </>
      }
    >
      <div className="space-y-4">
        {(localError || error) && (
          <ToneAlert
            tone="destructive"
            locale={toneLocale}
            title={toneLocale === "zh" ? "字段配置无效" : "Invalid field configuration"}
          >
            {localError || error}
          </ToneAlert>
        )}

        <div className="space-y-3">
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-name" required>
              {t("tables.fieldName")}
            </ToneLabel>
            <ToneInput
              id="tbl-field-name"
              value={name}
              onChange={(e) => patchForm({ name: e.target.value })}
              {...imeCompositionProps}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                handleFieldInputKeyDown(e);
              }}
              placeholder={t("tables.fieldNamePlaceholder")}
            />
          </div>

          <ToneL2Disclosure
            label={t("l2.advancedIdentifier")}
            count={!isEdit && fieldKey.trim() ? 1 : undefined}
            open={!keyValid ? true : undefined}
            locale={toneLocale}
          >
            <div className="space-y-1.5">
              <ToneLabel
                htmlFor="tbl-field-key"
                optionalLabel={!isEdit ? t("common.optional") : undefined}
              >
                {t("tables.fieldKey")}
              </ToneLabel>
              <ToneInput
                id="tbl-field-key"
                value={fieldKey}
                disabled={isEdit}
                error={!keyValid ? td("tables.ext.fieldKeyInvalid") : undefined}
                onChange={(e) => patchForm({ fieldKey: e.target.value })}
                {...imeCompositionProps}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  handleFieldInputKeyDown(e);
                }}
                placeholder={
                  !isEdit
                    ? deriveIdentifierFromName(name, "field_key") ||
                      td("tables.ext.fieldKeyAutoHint")
                    : t("tables.fieldKeyPlaceholder")
                }
                className="font-mono"
              />
            </div>
          </ToneL2Disclosure>
        </div>

        {/* Field Type Selector (all 16 grouped types on create; safe promotions on edit) */}
        {!isEdit ? (
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-type">{t("tables.fieldType")}</ToneLabel>
            <ToneSelect
              id="tbl-field-type"
              value={type}
              options={allGroupedTypeOptions}
              locale={toneLocale}
              onValueChange={(val) => patchForm({ type: val as UiFieldType })}
            />
          </div>
        ) : editTypeOptions.length > 0 ? (
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-type-edit">{t("tables.fieldType")}</ToneLabel>
            <ToneSelect
              id="tbl-field-type-edit"
              value={normalizeFieldTypeForSubmit(type as TableFieldType)}
              options={editTypeOptions}
              locale={toneLocale}
              onValueChange={(val) => patchForm({ type: val as UiFieldType })}
            />
          </div>
        ) : null}

        {/* Currency Config */}
        {type === "currency" && (
          <div className="space-y-1.5">
            <ToneLabel htmlFor="tbl-field-currency">{t("tables.fieldCurrency")}</ToneLabel>
            <ToneInput
              id="tbl-field-currency"
              value={currency}
              onChange={(e) => patchForm({ currency: e.target.value })}
              {...imeCompositionProps}
              onKeyDown={handleFieldInputKeyDown}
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
              fields={fields}
              editingFieldKey={editingField?.field_key}
              expression={formula}
              onChange={(next) => patchForm({ formula: next })}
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
                  onValueChange={(val) => patchForm({ formulaFormat: val as FormulaFormatMode })}
                />
              </div>
              {formulaFormat === "currency" && (
                <div className="space-y-1.5">
                  <ToneLabel htmlFor="tbl-formula-currency">{t("tables.fieldCurrency")}</ToneLabel>
                  <ToneInput
                    id="tbl-formula-currency"
                    size="sm"
                    value={currency}
                    onChange={(e) => patchForm({ currency: e.target.value })}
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
                  onChange={(e) => patchForm({ minThreshold: e.target.value })}
                  placeholder={t("tables.fieldMinThresholdPlaceholder")}
                  className="tone-tabular"
                />
              </div>
            </div>
          </div>
        )}

        {/* Select / Multi-Select Per-Item Option Builder with 8-Color Restrained Palette */}
        {isSelectField(type) && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <ToneLabel>{t("tables.fieldChoicesTitle")}</ToneLabel>
              <ToneButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setBulkOpen((v) => !v)}
              >
                {t("tables.fieldChoiceBulkToggle")}
              </ToneButton>
            </div>

            {bulkOpen && (
              <div className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/50 p-2.5">
                <ToneTextarea
                  rows={3}
                  value={bulkText}
                  onChange={(e) => setBulkText(e.target.value)}
                  placeholder={t("tables.fieldChoiceBulkPlaceholder")}
                />
                <div className="flex justify-end gap-1.5">
                  <ToneButton
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      setBulkOpen(false);
                      setBulkText("");
                    }}
                  >
                    {t("common.cancel")}
                  </ToneButton>
                  <ToneButton
                    type="button"
                    variant="primary"
                    size="xs"
                    disabled={!bulkText.trim()}
                    onClick={handleApplyBulkChoices}
                  >
                    {t("tables.fieldChoiceBulkApply")}
                  </ToneButton>
                </div>
              </div>
            )}

            {choices.length === 0 ? (
              <p className="rounded-[var(--tone-radius-md)] border border-dashed border-[var(--tone-border)] px-3 py-3 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("tables.fieldChoiceEmpty")}
              </p>
            ) : (
              <div className="tone-scrollbar max-h-52 space-y-1.5 overflow-y-auto pr-0.5">
                {choices.map((row, idx) => (
                  <div key={row.id} className="flex items-center gap-1.5">
                    <ChoiceColorPicker
                      color={row.color}
                      onChange={(nextColor) => {
                        const next = choices.map((c, i) =>
                          i === idx ? { ...c, color: nextColor } : c,
                        );
                        patchForm({ choices: next });
                      }}
                    />
                    <div className="min-w-0 flex-1">
                      <ToneInput
                        size="sm"
                        value={row.label}
                        placeholder={t("tables.fieldChoicePlaceholder")}
                        onChange={(e) => {
                          const label = e.target.value;
                          const next = choices.map((c, i) =>
                            i === idx
                              ? {
                                  ...c,
                                  label,
                                  value: c.value ? c.value : label,
                                }
                              : c,
                          );
                          patchForm({ choices: next });
                        }}
                      />
                    </div>
                    <ToneButton
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={idx === 0}
                      aria-label={t("tables.fieldChoiceMoveUp")}
                      onClick={() => moveChoice(idx, -1)}
                      className="tone-touch-target h-8 w-7 text-[var(--tone-ink-muted)]"
                    >
                      <ArrowUp
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                    <ToneButton
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={idx === choices.length - 1}
                      aria-label={t("tables.fieldChoiceMoveDown")}
                      onClick={() => moveChoice(idx, 1)}
                      className="tone-touch-target h-8 w-7 text-[var(--tone-ink-muted)]"
                    >
                      <ArrowDown
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                    <ToneButton
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("tables.fieldChoiceRemove")}
                      onClick={() => patchForm({ choices: choices.filter((_, i) => i !== idx) })}
                      className="tone-touch-target h-8 w-7 text-[var(--tone-ink-muted)] hover:text-[var(--tone-danger-ink)]"
                    >
                      <Trash2
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                ))}
              </div>
            )}

            <ToneButton type="button" variant="secondary" size="xs" onClick={handleAddChoice}>
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("tables.fieldChoiceAdd")}
            </ToneButton>
          </div>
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
                  onValueChange={(val) => patchForm({ targetTableId: val })}
                />
              )}
            </div>
            <ToneSwitch
              checked={linkMultiple}
              onCheckedChange={(v) => patchForm({ linkMultiple: v })}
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
                    onValueChange={(val) => patchForm({ linkFieldKey: val, targetFieldKey: "" })}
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
                        onValueChange={(val) => patchForm({ targetFieldKey: val })}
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
                      onValueChange={(val) => patchForm({ rollupAgg: val })}
                    />
                  </div>
                )}
              </>
            )}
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
                onChange={(e) => patchForm({ description: e.target.value })}
                placeholder={t("tables.fieldDescriptionPlaceholder")}
              />
            </div>

            {type !== "formula" && type !== "lookup" && type !== "rollup" && (
              <ToneSwitch
                checked={required}
                onCheckedChange={(v) => patchForm({ required: v })}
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
                  onChange={(e) => patchForm({ minThreshold: e.target.value })}
                  placeholder={t("tables.fieldMinThresholdPlaceholder")}
                  className="tone-tabular"
                />
              </div>
            )}

            <ToneSwitch
              checked={sensitive}
              onCheckedChange={(v) => patchForm({ sensitive: v })}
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
      </div>
    </ToneDialog>
  );
}

interface DeleteFieldImpactModalProps {
  open: boolean;
  tableId: string;
  field: TableField | null;
  deleting: boolean;
  onClose: () => void;
  onConfirmDelete: (field: TableField, force: boolean) => Promise<void>;
}

export function DeleteFieldImpactModal({
  open,
  tableId,
  field,
  deleting,
  onClose,
  onConfirmDelete,
}: DeleteFieldImpactModalProps) {
  const { t, toneLocale } = useI18n();
  const td = useDataT();
  const [impactRetryTick, setImpactRetryTick] = useState(0);
  const impactKey = open && field && tableId ? `${tableId}:${field.id}:${impactRetryTick}` : null;
  const [impactState, setImpactState] = useState<{
    key: string | null;
    data: TableFieldImpact | null;
    error: string | null;
  }>({ key: null, data: null, error: null });
  const [forceState, setForceState] = useState<{ key: string | null; force: boolean }>({
    key: null,
    force: false,
  });
  const impact = impactState.key === impactKey ? impactState.data : null;
  const impactError = impactState.key === impactKey ? impactState.error : null;
  const loadingImpact = impactKey !== null && impactState.key !== impactKey;
  const forceConfirmed = forceState.key === impactKey ? forceState.force : false;

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    if (!impactKey || !field) return;
    let active = true;
    const controller = new AbortController();
    apiData
      .getFieldImpact(tableId, field.id, { signal: controller.signal })
      .then((res) => {
        if (active) setImpactState({ key: impactKey, data: res, error: null });
      })
      .catch((err: unknown) => {
        if (active && !isAbortError(err)) {
          setImpactState({
            key: impactKey,
            data: null,
            error: formatHumanError(err, tRef.current, "tables.loadFailed").message,
          });
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [field, impactKey, tableId]);

  const deps = [
    ...(impact?.dependent_fields ?? []).map((dep) => {
      if (typeof dep === "string") return dep;
      const label = dep.name || dep.field_key || dep.field_id || "";
      return dep.reason ? `${label} (${dep.reason})` : label;
    }),
    ...(impact?.dependent_views ?? []).map((dep) => {
      if (typeof dep === "string") return dep;
      const label = dep.name || dep.view_id || "";
      return dep.reason ? `${label} (${dep.reason})` : label;
    }),
  ].filter(Boolean);
  const hasImpact = Boolean(impact?.has_impact || deps.length > 0);

  return (
    <ToneDialog
      open={open && Boolean(field)}
      role="alertdialog"
      onClose={() => {
        if (!deleting) onClose();
      }}
      closeDisabled={deleting}
      title={field ? td("tables.ext.deleteFieldTitle", { name: field.name }) : ""}
      maxWidth="sm"
      footer={
        <>
          <ToneButton variant="secondary" size="sm" disabled={deleting} onClick={onClose}>
            {t("common.cancel")}
          </ToneButton>
          {field && (
            <ToneButton
              variant="destructive"
              size="sm"
              loading={deleting}
              disabled={loadingImpact || (hasImpact && !forceConfirmed)}
              onClick={() => void onConfirmDelete(field, hasImpact && forceConfirmed)}
            >
              {t("common.delete")}
            </ToneButton>
          )}
        </>
      }
    >
      <div className="space-y-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
        <p>{td("tables.ext.deleteFieldConfirm")}</p>
        {loadingImpact ? (
          <div className="py-2">
            <ToneSkeleton variant="text" lines={2} />
          </div>
        ) : impactError ? (
          <ToneAlert
            tone="warning"
            locale={toneLocale}
            title={toneLocale === "zh" ? "影响检查失败" : "Impact check failed"}
            action={
              <ToneButton
                variant="secondary"
                size="xs"
                onClick={() => setImpactRetryTick((n) => n + 1)}
              >
                {t("common.refresh")}
              </ToneButton>
            }
          >
            {impactError}
          </ToneAlert>
        ) : (
          hasImpact && (
            <div className="space-y-2.5">
              {deps.length > 0 && (
                <ToneAlert
                  tone="destructive"
                  locale={toneLocale}
                  title={toneLocale === "zh" ? "存在依赖关系" : "Dependent items found"}
                >
                  {td("tables.ext.deleteFieldDeps", { deps: deps.join(", ") })}
                </ToneAlert>
              )}
              <ToneCheckbox
                size="sm"
                checked={forceConfirmed}
                onCheckedChange={(v) => setForceState({ key: impactKey, force: v })}
                label={td("tables.ext.forceDeleteField")}
              />
            </div>
          )
        )}
      </div>
    </ToneDialog>
  );
}

interface CsvImportModalProps {
  open: boolean;
  importing: boolean;
  error: string | null;
  onClose: () => void;
  onImport: (csvText: string) => Promise<void>;
}

function formatCsvFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function TableCsvImportModal({
  open,
  importing,
  error,
  onClose,
  onImport,
}: CsvImportModalProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const [csvState, setCsvState] = useState<{
    open: boolean;
    text: string;
    files: ToneUploadFile[];
  }>({
    open: false,
    text: "",
    files: [],
  });
  const csvText = csvState.open === open && open ? csvState.text : "";
  const uploadedFiles = csvState.open === open && open ? csvState.files : [];
  const setCsvText = (text: string) =>
    setCsvState((prev) => ({
      open,
      text,
      files: prev.open === open ? prev.files : [],
    }));

  async function handleFilesSelected(files: File[]) {
    const file = files[0];
    if (!file) return;
    const text = await file.text();
    setCsvState({
      open,
      text,
      files: [
        {
          id: `${file.name}-${file.size}`,
          name: file.name,
          size: formatCsvFileSize(file.size),
          progress: 100,
          status: "done",
        },
      ],
    });
  }

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!importing) onClose();
      }}
      closeDisabled={importing}
      title={td("tables.ext.importCsvTitle")}
      maxWidth="lg"
      footer={
        <>
          <ToneButton variant="secondary" size="sm" disabled={importing} onClick={onClose}>
            {t("common.cancel")}
          </ToneButton>
          <ToneButton
            variant="primary"
            size="sm"
            loading={importing}
            disabled={!csvText.trim()}
            onClick={() => void onImport(csvText)}
          >
            {td("tables.ext.importCsvSubmit")}
          </ToneButton>
        </>
      }
    >
      <div className="space-y-3">
        {error && (
          <ToneAlert
            tone="destructive"
            locale={toneLocale}
            title={toneLocale === "zh" ? "CSV 导入失败" : "CSV import failed"}
          >
            {error}
          </ToneAlert>
        )}
        <ToneFileDropzone
          files={uploadedFiles}
          accept=".csv,text/csv"
          multiple={false}
          maxFiles={1}
          disabled={importing}
          hint={td("tables.ext.importCsvHint")}
          locale={toneLocale}
          onFilesSelected={(files) => void handleFilesSelected(files)}
          onRemoveFile={() => setCsvState({ open, text: "", files: [] })}
        />
        <ToneTextarea
          rows={8}
          value={csvText}
          onChange={(e) => setCsvText(e.target.value)}
          placeholder="sku,name,price_usd&#10;SKU-101,Motor,120"
          className="font-mono"
        />
      </div>
    </ToneDialog>
  );
}
