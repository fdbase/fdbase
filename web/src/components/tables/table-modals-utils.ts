import type { TableFieldImpact } from "../../lib/api-data.ts";
import { deriveIdentifierFromName, isValidFieldKey } from "../../lib/tables-ux.ts";
import type { TableField, TableFieldType } from "../../types.ts";
import {
  getFormulaExpr,
  isSelectField,
  normalizeFieldTypeForSubmit,
  normalizeSelectChoices,
  SELECT_TONE_PALETTE,
  type SelectChoiceItem,
  type SelectToneColor,
} from "./table-format.ts";

export interface EditableChoiceRow {
  id: string;
  value: string;
  label: string;
  color: SelectToneColor;
}

export type UiFieldType = TableFieldType | "long_text" | "datetime";
export type FormulaFormatMode = "number" | "currency" | "percent";

export interface FieldFormState {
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
  userMultiple?: boolean;
  attachmentMultiple?: boolean;
  aiInputFields?: string[];
  aiPrompt?: string;
  aiAutoRun?: boolean;
  required: boolean;
  description: string;
  sensitive: boolean;
}

export interface FieldCreatePayload {
  field_key: string;
  name: string;
  type: TableFieldType;
  options: Record<string, unknown>;
  sensitive: boolean;
}

export interface FieldEditPayload {
  name: string;
  type?: TableFieldType;
  options: Record<string, unknown>;
  merge_options?: boolean;
  sensitive: boolean;
}

export type BuiltFieldSubmitResult =
  | { ok: false; errorCode: "empty_name" | "invalid_field_key" }
  | { ok: true; mode: "create"; payload: FieldCreatePayload }
  | { ok: true; mode: "edit"; fieldId: string; payload: FieldEditPayload };

export function toEditableChoiceRows(field: TableField | null): EditableChoiceRow[] {
  if (!field) return [];
  return normalizeSelectChoices(field).map((item: SelectChoiceItem, idx: number) => ({
    id: `c-${idx}-${item.value}`,
    value: item.value,
    label: item.label,
    color: item.color,
  }));
}

export function getAllowedEditTypes(currentType: TableFieldType): TableFieldType[] {
  const norm = normalizeFieldTypeForSubmit(currentType);
  if (norm === "number") return ["number", "currency"];
  if (norm === "currency") return ["currency", "number"];
  if (norm === "single_select") return ["single_select", "multi_select", "text"];
  return [];
}

export function resolveInitialUiType(field: TableField | null): UiFieldType {
  if (!field) return "text";
  if (field.type === "text" && field.options?.multiline === true) return "long_text";
  if (field.type === "date" && field.options?.include_time === true) return "datetime";
  return normalizeFieldTypeForSubmit(field.type);
}

export function resolveFormulaFormat(field: TableField | null): FormulaFormatMode {
  if (!field?.options) return "number";
  if (typeof field.options.currency === "string" && field.options.currency.trim()) {
    return "currency";
  }
  if (field.options.format === "percent") return "percent";
  return "number";
}

export function createInitialFieldFormState(
  formKey: string,
  editingField: TableField | null,
): FieldFormState {
  return {
    key: formKey,
    fieldKey: editingField?.field_key ?? "",
    name: editingField?.name ?? "",
    type: resolveInitialUiType(editingField),
    currency:
      typeof editingField?.options?.currency === "string" ? editingField.options.currency : "USD",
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
    userMultiple: editingField?.options?.multiple !== false,
    attachmentMultiple: editingField?.options?.multiple !== false,
    aiInputFields: Array.isArray(editingField?.options?.input_fields)
      ? editingField.options.input_fields.filter((x): x is string => typeof x === "string")
      : [],
    aiPrompt: typeof editingField?.options?.prompt === "string" ? editingField.options.prompt : "",
    aiAutoRun: editingField?.options?.auto_run !== false,
    required: Boolean(editingField?.options?.required),
    description:
      typeof editingField?.options?.description === "string"
        ? editingField.options.description
        : "",
    sensitive: Boolean(editingField?.sensitive),
  };
}

export function validateFieldForm(
  form: Pick<FieldFormState, "name" | "fieldKey">,
  isEdit: boolean,
): { trimmedKey: string; keyValid: boolean; canSubmit: boolean } {
  const trimmedKey = form.fieldKey.trim();
  const keyValid = isEdit || trimmedKey === "" || isValidFieldKey(trimmedKey);
  const canSubmit = Boolean(form.name.trim()) && keyValid;
  return { trimmedKey, keyValid, canSubmit };
}

export function parseBulkChoicesInput(
  bulkText: string,
  existingChoices: ReadonlyArray<EditableChoiceRow>,
  idPrefix = "bulk",
): EditableChoiceRow[] {
  const lines = bulkText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  const existingLabels = new Set(existingChoices.map((c) => c.label.toLowerCase()));
  const appended: EditableChoiceRow[] = [];
  for (const line of lines) {
    if (existingLabels.has(line.toLowerCase())) continue;
    existingLabels.add(line.toLowerCase());
    const color =
      SELECT_TONE_PALETTE[(existingChoices.length + appended.length) % SELECT_TONE_PALETTE.length]
        ?.id ?? "slate";
    appended.push({
      id: `${idPrefix}-${appended.length}`,
      value: line,
      label: line,
      color,
    });
  }
  return appended;
}

export function reorderChoiceRows(
  choices: ReadonlyArray<EditableChoiceRow>,
  index: number,
  delta: -1 | 1,
): EditableChoiceRow[] {
  const target = index + delta;
  if (index < 0 || index >= choices.length || target < 0 || target >= choices.length) {
    return [...choices];
  }
  const next = [...choices];
  const [item] = next.splice(index, 1);
  if (item) {
    next.splice(target, 0, item);
  }
  return next;
}

export function buildFieldSubmitPayload(
  form: FieldFormState,
  editingField: TableField | null,
): BuiltFieldSubmitResult {
  const trimmedName = form.name.trim();
  if (!trimmedName) {
    return { ok: false, errorCode: "empty_name" };
  }

  const isEdit = Boolean(editingField);
  const trimmedKey = form.fieldKey.trim();
  const resolvedKey = isEdit
    ? editingField!.field_key
    : trimmedKey || deriveIdentifierFromName(form.name, "field_key");

  if (!isEdit && resolvedKey && !isValidFieldKey(resolvedKey)) {
    return { ok: false, errorCode: "invalid_field_key" };
  }

  const submitType: TableFieldType =
    form.type === "long_text"
      ? "text"
      : form.type === "datetime"
        ? "date"
        : normalizeFieldTypeForSubmit(form.type);

  const options: Record<string, unknown> = { ...editingField?.options };
  if (form.required) options.required = true;
  else delete options.required;

  if (form.description.trim()) options.description = form.description.trim();
  else delete options.description;

  if (form.type === "long_text") {
    options.multiline = true;
  } else if (form.type === "text") {
    delete options.multiline;
  }

  if (form.type === "datetime") {
    options.include_time = true;
  } else if (form.type === "date") {
    delete options.include_time;
  }

  if (submitType === "currency") {
    options.currency = form.currency.trim().toUpperCase() || "USD";
  } else if (submitType === "formula") {
    if (form.formula.trim()) {
      options.expression = form.formula.trim();
    } else {
      delete options.expression;
      delete options.formula;
    }
    if (form.formulaFormat === "currency") {
      options.currency = form.currency.trim().toUpperCase() || "USD";
      delete options.format;
    } else if (form.formulaFormat === "percent") {
      options.format = "percent";
      delete options.currency;
    } else {
      delete options.currency;
      delete options.format;
    }
    if (form.minThreshold.trim() !== "" && Number.isFinite(Number(form.minThreshold))) {
      options.min_threshold = Number(form.minThreshold);
    } else {
      delete options.min_threshold;
    }
  } else if (submitType === "number" || submitType === "percent") {
    if (form.minThreshold.trim() !== "" && Number.isFinite(Number(form.minThreshold))) {
      options.min_threshold = Number(form.minThreshold);
    } else {
      delete options.min_threshold;
    }
  } else if (isSelectField(submitType)) {
    const cleaned = form.choices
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
    if (form.targetTableId) options.target_table_id = form.targetTableId;
    options.multiple = form.linkMultiple;
  } else if (submitType === "lookup" || submitType === "rollup") {
    if (form.linkFieldKey) options.link_field_key = form.linkFieldKey;
    if (form.targetFieldKey) options.target_field_key = form.targetFieldKey;
    if (submitType === "rollup") {
      options.aggregation = form.rollupAgg || "sum";
    }
  } else if (submitType === "user") {
    options.multiple = form.userMultiple !== false;
  } else if (submitType === "attachment") {
    options.multiple = form.attachmentMultiple !== false;
  } else if (submitType === "ai") {
    options.input_fields = (form.aiInputFields ?? []).filter(Boolean);
    if (form.aiPrompt && form.aiPrompt.trim()) {
      options.prompt = form.aiPrompt.trim();
    } else {
      delete options.prompt;
    }
    options.auto_run = form.aiAutoRun !== false;
  }

  if (editingField) {
    const changedType =
      submitType !== normalizeFieldTypeForSubmit(editingField.type) ? submitType : undefined;
    return {
      ok: true,
      mode: "edit",
      fieldId: editingField.id,
      payload: {
        name: trimmedName,
        ...(changedType ? { type: changedType } : {}),
        options,
        merge_options: false,
        sensitive: form.sensitive,
      },
    };
  }

  return {
    ok: true,
    mode: "create",
    payload: {
      field_key: resolvedKey,
      name: trimmedName,
      type: submitType,
      options,
      sensitive: form.sensitive,
    },
  };
}

export function extractFieldImpactDeps(impact: Partial<TableFieldImpact> | null | undefined): {
  deps: string[];
  hasImpact: boolean;
} {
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
  return { deps, hasImpact };
}

export function formatCsvFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function parseCsvHeaderLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result.filter((cell, idx, arr) => cell.length > 0 || arr.length > 1 || idx > 0);
}

export function parseCsvPreviewStats(csvText: string): {
  headers: string[];
  rowCount: number;
  hasContent: boolean;
} {
  const trimmed = csvText.trim();
  if (!trimmed) {
    return { headers: [], rowCount: 0, hasContent: false };
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return { headers: [], rowCount: 0, hasContent: false };
  }
  const headers = parseCsvHeaderLine(lines[0] ?? "");
  return {
    headers,
    rowCount: Math.max(0, lines.length - 1),
    hasContent: true,
  };
}
