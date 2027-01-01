/**
 * tableFieldOptionsJson.ts — Canonical `options_json` extraction & serialization
 * for all 31 Feishu Bitable strong field types.
 */
import type { TableFieldType } from "../../lib/types";
import {
  deterministicOptionTone,
  EXTENDED_FIELD_KINDS,
  type ExtendedFieldKind,
  type ExtendedFieldMeta,
  extractSelectOptions,
  normalizeColorToTagTone,
  optionItemsToColorMap,
  type SelectOptionItem,
  type TagToneKey,
  tagToneToCanonicalColor,
} from "./tableFieldTypes";

const isExtendedFieldKind = (raw: unknown): raw is ExtendedFieldKind =>
  typeof raw === "string" && (EXTENDED_FIELD_KINDS as readonly string[]).includes(raw);

export function toServerCompatibleFieldType(kind: ExtendedFieldKind): TableFieldType {
  switch (kind) {
    case "currency": case "progress": case "rating": return "number";
    case "stage": return "select";
    case "date_range": case "created_time": case "updated_time": return "date";
    case "member": case "rollup": case "formula": case "phone": case "barcode":
    case "location": case "attachment": case "group": case "bi_relation": case "lookup":
    case "created_by": case "updated_by": case "auto_number": case "button": case "ai_field":
      return "text";
    default:
      return kind;
  }
}

export function extractExtendedFieldMetaFromOptions(
  optionsJson?: Record<string, unknown> | null,
): ExtendedFieldMeta | null {
  if (!optionsJson || typeof optionsJson !== "object") return null;
  const meta: ExtendedFieldMeta = {};
  const sem = optionsJson.semantic_type ?? optionsJson.kind;
  if (isExtendedFieldKind(sem)) {
    meta.semanticType = sem;
  }
  const selectItems = extractSelectOptions(optionsJson);
  if (selectItems.length > 0) {
    meta.optionItems = selectItems;
    meta.options = selectItems.map((i) => i.label);
    meta.optionColors = optionItemsToColorMap(selectItems);
  } else if (optionsJson.option_colors && typeof optionsJson.option_colors === "object") {
    const colors: Record<string, TagToneKey> = {};
    for (const [k, v] of Object.entries(optionsJson.option_colors as Record<string, unknown>)) {
      const tone = normalizeColorToTagTone(v);
      if (tone) colors[k] = tone;
    }
    if (Object.keys(colors).length > 0) meta.optionColors = colors;
  }
  if (typeof optionsJson.target_table_id === "string" && optionsJson.target_table_id.trim()) {
    meta.relationTarget = optionsJson.target_table_id.trim();
  } else if (typeof optionsJson.relation_target === "string" && optionsJson.relation_target.trim()) {
    meta.relationTarget = optionsJson.relation_target.trim();
  }
  if (typeof optionsJson.reverse_field_key === "string" && optionsJson.reverse_field_key.trim()) {
    meta.reverseFieldKey = optionsJson.reverse_field_key.trim();
  }
  if (typeof optionsJson.reminder_enabled === "boolean") meta.reminderEnabled = optionsJson.reminder_enabled;
  if (typeof optionsJson.multiple === "boolean") meta.allowMultipleMembers = optionsJson.multiple;
  else if (typeof optionsJson.allow_multiple_members === "boolean") meta.allowMultipleMembers = optionsJson.allow_multiple_members;

  const relKey =
    typeof optionsJson.relation_field === "string"
      ? optionsJson.relation_field
      : typeof optionsJson.rollup_relation_field === "string"
        ? optionsJson.rollup_relation_field
        : "";
  const rollupOp = optionsJson.agg ?? optionsJson.rollup_op;
  const rawTarget =
    typeof optionsJson.target_field === "string"
      ? optionsJson.target_field
      : typeof optionsJson.rollup_target_field === "string"
        ? optionsJson.rollup_target_field
        : "";
  if (relKey && (rollupOp === "count" || rollupOp === "sum" || rollupOp === "avg" || rollupOp === "min" || rollupOp === "max")) {
    meta.rollup = { relationFieldKey: relKey, targetFieldKey: rawTarget || undefined, op: rollupOp };
  } else if (relKey && rawTarget) {
    meta.lookup = { relationFieldKey: relKey, targetFieldKey: rawTarget };
  }
  const rawExpr =
    typeof optionsJson.expression === "string"
      ? optionsJson.expression
      : typeof optionsJson.formula_expr === "string"
        ? optionsJson.formula_expr
        : "";
  if (rawExpr.trim()) meta.formula = { expression: rawExpr.trim() };

  if (typeof optionsJson.currency_code === "string" || meta.semanticType === "currency") {
    meta.currency = {
      currencyCode:
        typeof optionsJson.currency_code === "string" && optionsJson.currency_code.trim()
          ? optionsJson.currency_code.trim().toUpperCase()
          : "CNY",
      precision:
        typeof optionsJson.precision === "number"
          ? Math.max(0, Math.min(6, Math.trunc(optionsJson.precision)))
          : 2,
    };
  }
  if (meta.semanticType === "progress" || typeof optionsJson.show_percent === "boolean") {
    meta.progress = {
      min: typeof optionsJson.min === "number" ? optionsJson.min : 0,
      max: typeof optionsJson.max === "number" ? optionsJson.max : 100,
      showPercent: typeof optionsJson.show_percent === "boolean" ? optionsJson.show_percent : true,
      ...(typeof optionsJson.color === "string" ? { color: optionsJson.color } : {}),
    };
  }
  if (
    meta.semanticType === "rating" ||
    (typeof optionsJson.icon === "string" && ["star", "heart", "flame"].includes(optionsJson.icon))
  ) {
    const iconRaw = optionsJson.icon;
    meta.rating = {
      max: typeof optionsJson.max === "number" ? Math.max(1, Math.min(10, Math.trunc(optionsJson.max))) : 5,
      icon: iconRaw === "heart" || iconRaw === "flame" ? iconRaw : "star",
    };
  }
  if (meta.semanticType === "barcode" || typeof optionsJson.format === "string") {
    const fmt = optionsJson.format;
    meta.barcode = { format: fmt === "qr" || fmt === "ean13" ? fmt : "code128" };
  }
  if (meta.semanticType === "auto_number") {
    meta.autoNumber = {
      prefix: typeof optionsJson.prefix === "string" ? optionsJson.prefix : "",
      suffix: typeof optionsJson.suffix === "string" ? optionsJson.suffix : "",
      digits:
        typeof optionsJson.digits === "number"
          ? Math.max(1, Math.min(12, Math.trunc(optionsJson.digits)))
          : 4,
      includeDate: Boolean(optionsJson.include_date),
    };
  }
  if (meta.semanticType === "button" || typeof optionsJson.action_type === "string") {
    const act = optionsJson.action_type;
    meta.button = {
      label: typeof optionsJson.label === "string" && optionsJson.label.trim() ? optionsJson.label.trim() : "Run",
      ...(typeof optionsJson.color === "string" ? { color: optionsJson.color } : {}),
      actionType: act === "workflow" || act === "webhook" || act === "ai_fill" ? act : "open_url",
      ...(typeof optionsJson.workflow_id === "string" ? { workflowId: optionsJson.workflow_id } : {}),
      ...(typeof optionsJson.webhook_url === "string" ? { webhookUrl: optionsJson.webhook_url } : {}),
      ...(typeof optionsJson.url_template === "string" ? { urlTemplate: optionsJson.url_template } : {}),
      ...(typeof optionsJson.target_field_key === "string" ? { targetFieldKey: optionsJson.target_field_key } : {}),
    };
  }
  if (meta.semanticType === "ai_field" || typeof optionsJson.prompt === "string") {
    const fmt = optionsJson.output_format;
    meta.aiField = {
      prompt: typeof optionsJson.prompt === "string" ? optionsJson.prompt : "",
      sourceFields: Array.isArray(optionsJson.source_fields)
        ? optionsJson.source_fields.filter((x): x is string => typeof x === "string")
        : [],
      autoRun: Boolean(optionsJson.auto_run),
      outputFormat: fmt === "json" || fmt === "markdown" ? fmt : "text",
    };
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

export function buildFieldOptionsJson(
  kind: ExtendedFieldKind,
  meta: ExtendedFieldMeta,
  existingOptionsJson?: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = existingOptionsJson ? { ...existingOptionsJson } : {};
  const writeOptionsList = () => {
    delete out.choices;
    delete out.option_colors;
    const items: SelectOptionItem[] =
      meta.optionItems && meta.optionItems.length > 0
        ? meta.optionItems.map((it) => ({ label: it.label.trim(), color: tagToneToCanonicalColor(it.color) }))
        : (meta.options ?? []).map((label) => label.trim()).filter(Boolean).map((label) => ({
            label,
            color: tagToneToCanonicalColor(meta.optionColors?.[label] ?? deterministicOptionTone(label).key),
          }));
    if (items.length > 0) out.options = items;
    else delete out.options;
  };

  if (kind === "select" || kind === "multi_select") {
    delete out.semantic_type;
    writeOptionsList();
  } else if (kind === "stage") {
    out.semantic_type = "stage";
    writeOptionsList();
  } else if (kind === "relation" || kind === "bi_relation") {
    out.semantic_type = kind;
    if (meta.relationTarget) {
      out.target_table_id = meta.relationTarget;
      out.relation_target = meta.relationTarget;
    } else {
      delete out.target_table_id;
      delete out.relation_target;
    }
    if (kind === "bi_relation" && meta.reverseFieldKey) out.reverse_field_key = meta.reverseFieldKey;
  } else if (kind === "date_range") {
    out.semantic_type = "date_range";
    out.reminder_enabled = Boolean(meta.reminderEnabled);
  } else if (kind === "member") {
    out.semantic_type = "member";
    out.multiple = Boolean(meta.allowMultipleMembers);
    out.allow_multiple_members = Boolean(meta.allowMultipleMembers);
  } else if (kind === "rollup") {
    out.semantic_type = "rollup";
    if (meta.rollup) {
      out.relation_field = meta.rollup.relationFieldKey;
      out.rollup_relation_field = meta.rollup.relationFieldKey;
      if (meta.rollup.targetFieldKey) {
        out.target_field = meta.rollup.targetFieldKey;
        out.rollup_target_field = meta.rollup.targetFieldKey;
      } else {
        delete out.target_field;
        delete out.rollup_target_field;
      }
      out.agg = meta.rollup.op;
      out.rollup_op = meta.rollup.op;
    }
  } else if (kind === "lookup") {
    out.semantic_type = "lookup";
    if (meta.lookup) {
      out.relation_field = meta.lookup.relationFieldKey;
      out.target_field = meta.lookup.targetFieldKey;
    }
  } else if (kind === "formula") {
    out.semantic_type = "formula";
    if (meta.formula?.expression) {
      out.expression = meta.formula.expression;
      out.formula_expr = meta.formula.expression;
    }
  } else if (kind === "currency") {
    out.semantic_type = "currency";
    out.currency_code = meta.currency?.currencyCode || "CNY";
    out.precision = meta.currency?.precision ?? 2;
  } else if (kind === "progress") {
    out.semantic_type = "progress";
    out.min = meta.progress?.min ?? 0;
    out.max = meta.progress?.max ?? 100;
    out.show_percent = meta.progress?.showPercent ?? true;
    if (meta.progress?.color) out.color = meta.progress.color;
  } else if (kind === "rating") {
    out.semantic_type = "rating";
    out.max = meta.rating?.max ?? 5;
    out.icon = meta.rating?.icon ?? "star";
  } else if (kind === "barcode") {
    out.semantic_type = "barcode";
    out.format = meta.barcode?.format ?? "code128";
  } else if (kind === "auto_number") {
    out.semantic_type = "auto_number";
    out.prefix = meta.autoNumber?.prefix ?? "";
    out.suffix = meta.autoNumber?.suffix ?? "";
    out.digits = meta.autoNumber?.digits ?? 4;
    out.include_date = Boolean(meta.autoNumber?.includeDate);
  } else if (kind === "button") {
    out.semantic_type = "button";
    out.label = meta.button?.label?.trim() || "Run";
    out.action_type = meta.button?.actionType ?? "open_url";
    if (meta.button?.color) out.color = meta.button.color;
    if (meta.button?.workflowId) out.workflow_id = meta.button.workflowId;
    if (meta.button?.webhookUrl) out.webhook_url = meta.button.webhookUrl;
    if (meta.button?.urlTemplate) out.url_template = meta.button.urlTemplate;
    if (meta.button?.targetFieldKey) out.target_field_key = meta.button.targetFieldKey;
  } else if (kind === "ai_field") {
    out.semantic_type = "ai_field";
    out.prompt = meta.aiField?.prompt ?? "";
    out.source_fields = meta.aiField?.sourceFields ?? [];
    out.auto_run = Boolean(meta.aiField?.autoRun);
    out.output_format = meta.aiField?.outputFormat ?? "text";
  } else if (
    kind === "phone" || kind === "location" || kind === "attachment" || kind === "group" ||
    kind === "created_time" || kind === "updated_time" || kind === "created_by" || kind === "updated_by"
  ) {
    out.semantic_type = kind;
  } else {
    delete out.semantic_type;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
