/**
 * tableFieldTypes.ts — Field kinds, icons, palette, and `options_json` canonical read/write.
 */
import type { SelectItem } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { TableField, TableFieldType, TableSemanticFieldType } from "../../lib/types";
import type { ToneIconName } from "../../ui";

export type ExtendedFieldKind = TableFieldType | TableSemanticFieldType;
export type RollupAggregateOp = "count" | "sum" | "avg" | "min" | "max";

export interface RollupConfig {
  relationFieldKey: string;
  targetFieldKey?: string;
  op: RollupAggregateOp;
}

export interface FormulaConfig {
  expression: string;
}

export type CanonicalOptionColor = "gray" | "blue" | "green" | "amber" | "red" | "slate";
export type TagToneKey = "neutral" | "cobalt" | "added" | "warning" | "destructive" | "subtle";

export interface SelectOptionItem {
  label: string;
  color: CanonicalOptionColor;
}

export interface TagToneSpec {
  key: TagToneKey;
  canonicalColor: CanonicalOptionColor;
  labelZh: string;
  labelEn: string;
  badgeClass: string;
  textClass: string;
}

export interface ExtendedFieldMeta {
  semanticType?: ExtendedFieldKind;
  options?: string[];
  optionItems?: SelectOptionItem[];
  optionColors?: Record<string, TagToneKey>;
  relationTarget?: string | null;
  reminderEnabled?: boolean;
  allowMultipleMembers?: boolean;
  rollup?: RollupConfig;
  formula?: FormulaConfig;
}

export interface SpaceMemberOption {
  id: string;
  name: string;
  email?: string;
  role?: string;
}

export interface DateRangeValue {
  start: string;
  end: string;
  reminder?: string;
}

export const TAG_PALETTE: readonly TagToneSpec[] = [
  { key: "neutral", canonicalColor: "gray", labelZh: "中性灰", labelEn: "Gray", badgeClass: "bg-tint-field border border-border", textClass: "text-foreground" },
  { key: "cobalt", canonicalColor: "blue", labelZh: "钴蓝", labelEn: "Blue", badgeClass: "bg-cobalt/12 border border-cobalt/30", textClass: "text-cobalt" },
  { key: "added", canonicalColor: "green", labelZh: "松青", labelEn: "Green", badgeClass: "bg-added/12 border border-added/30", textClass: "text-added" },
  { key: "warning", canonicalColor: "amber", labelZh: "琥珀", labelEn: "Amber", badgeClass: "bg-warning/15 border border-warning/35", textClass: "text-warning" },
  { key: "destructive", canonicalColor: "red", labelZh: "绯红", labelEn: "Red", badgeClass: "bg-destructive/12 border border-destructive/30", textClass: "text-destructive" },
  { key: "subtle", canonicalColor: "slate", labelZh: "石板", labelEn: "Slate", badgeClass: "bg-tint-strong border border-outline/40", textClass: "text-ink-secondary" },
] as const;

export const EXTENDED_FIELD_KINDS: readonly ExtendedFieldKind[] = [
  "text", "number", "boolean", "date", "date_range", "select", "multi_select",
  "member", "url", "email", "relation", "rollup", "formula",
] as const;

export function normalizeColorToTagTone(raw: unknown): TagToneKey | null {
  if (typeof raw !== "string") return null;
  switch (raw.trim().toLowerCase()) {
    case "neutral": case "gray": case "grey": case "zinc": return "neutral";
    case "cobalt": case "blue": case "sky": case "indigo": return "cobalt";
    case "added": case "green": case "emerald": case "teal": return "added";
    case "warning": case "amber": case "yellow": case "orange": return "warning";
    case "destructive": case "red": case "rose": case "pink": return "destructive";
    case "subtle": case "slate": case "purple": case "violet": return "subtle";
    default: return null;
  }
}

export function tagToneToCanonicalColor(tone: TagToneKey | string | undefined): CanonicalOptionColor {
  const normalized = normalizeColorToTagTone(tone);
  if (!normalized) return "gray";
  return TAG_PALETTE.find((p) => p.key === normalized)?.canonicalColor ?? "gray";
}

export function deterministicOptionTone(tag: string): TagToneSpec {
  let hash = 0;
  for (let i = 0; i < tag.length; i += 1) hash = (hash * 31 + tag.charCodeAt(i)) | 0;
  return TAG_PALETTE[Math.abs(hash) % TAG_PALETTE.length] ?? TAG_PALETTE[0];
}

export function getTagToneSpec(tag: string, optionColors?: Record<string, TagToneKey | string>): TagToneSpec {
  const mapped = normalizeColorToTagTone(optionColors?.[tag]);
  if (mapped) {
    const found = TAG_PALETTE.find((p) => p.key === mapped);
    if (found) return found;
  }
  return deterministicOptionTone(tag);
}

export function extractSelectOptions(optionsJson?: Record<string, unknown> | null): SelectOptionItem[] {
  if (!optionsJson || typeof optionsJson !== "object") return [];
  const legacyColors =
    optionsJson.option_colors && typeof optionsJson.option_colors === "object"
      ? (optionsJson.option_colors as Record<string, string>)
      : {};
  const rawList = Array.isArray(optionsJson.options)
    ? optionsJson.options
    : Array.isArray(optionsJson.choices)
      ? optionsJson.choices
      : [];

  const seen = new Set<string>();
  const out: SelectOptionItem[] = [];
  for (const item of rawList) {
    let label = "";
    let rawColor: unknown;
    if (typeof item === "string") {
      label = item.trim();
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const rawLabel = rec.label ?? rec.value ?? rec.name;
      if (typeof rawLabel === "string" || typeof rawLabel === "number") label = String(rawLabel).trim();
      rawColor = rec.color ?? rec.tone;
    } else if (typeof item === "number" || typeof item === "boolean") {
      label = String(item);
    }
    if (!label || seen.has(label)) continue;
    seen.add(label);
    const tone =
      normalizeColorToTagTone(rawColor) ??
      normalizeColorToTagTone(legacyColors[label]) ??
      deterministicOptionTone(label).key;
    out.push({ label, color: tagToneToCanonicalColor(tone) });
  }
  return out;
}

export function optionItemsToColorMap(items: readonly SelectOptionItem[]): Record<string, TagToneKey> {
  const out: Record<string, TagToneKey> = {};
  for (const item of items) {
    out[item.label] = normalizeColorToTagTone(item.color) ?? deterministicOptionTone(item.label).key;
  }
  return out;
}

export function buildCanonicalSelectOptionsJson(
  items: readonly SelectOptionItem[],
  existing?: Record<string, unknown> | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = existing ? { ...existing } : {};
  delete out.choices;
  delete out.option_colors;
  out.options = items.map((item) => ({
    label: item.label.trim(),
    color: tagToneToCanonicalColor(item.color),
  }));
  return out;
}

export function isReadOnlyFieldKind(kind: ExtendedFieldKind): boolean {
  return kind === "rollup" || kind === "formula";
}

export function resolveExtendedFieldKind(field: TableField, meta?: ExtendedFieldMeta | null): ExtendedFieldKind {
  if (meta?.semanticType) return meta.semanticType;
  if (field.semantic_type) return field.semantic_type;
  const optSem = field.options_json?.semantic_type ?? field.options_json?.kind;
  if (
    optSem === "date_range" || optSem === "member" || optSem === "rollup" ||
    optSem === "formula" || optSem === "relation"
  ) {
    return optSem;
  }
  return field.type;
}

export function resolveExtendedFieldIcon(kind: ExtendedFieldKind): ToneIconName {
  switch (kind) {
    case "number": return "hash";
    case "boolean": return "check-square";
    case "date": return "calendar";
    case "date_range": return "clock";
    case "select": return "tag";
    case "multi_select": return "layers";
    case "member": return "users";
    case "url": return "link";
    case "email": return "message-square";
    case "relation": return "git-branch";
    case "rollup": return "sigma";
    case "formula": return "sparkles";
    default: return "type";
  }
}

export function extendedFieldTypeLabel(kind: ExtendedFieldKind): string {
  const zh = resolvedLocale() === "zh-CN";
  switch (kind) {
    case "date_range": return zh ? "日期范围" : "Date range";
    case "member": return zh ? "成员" : "Member";
    case "rollup": return zh ? "汇总 (Rollup)" : "Rollup";
    case "formula": return zh ? "公式 (Formula)" : "Formula";
    default: {
      const translated = (t as (k: string) => string)(`tables.fieldType.${kind}`);
      return translated && !translated.startsWith("tables.fieldType.") ? translated : kind;
    }
  }
}

export function extendedFieldTypeSelectItems(): SelectItem[] {
  return EXTENDED_FIELD_KINDS.map((kind) => ({ value: kind, title: extendedFieldTypeLabel(kind) }));
}

export function extractExtendedFieldMetaFromOptions(
  optionsJson?: Record<string, unknown> | null,
): ExtendedFieldMeta | null {
  if (!optionsJson || typeof optionsJson !== "object") return null;
  const meta: ExtendedFieldMeta = {};
  const sem = optionsJson.semantic_type ?? optionsJson.kind;
  if (typeof sem === "string" && (EXTENDED_FIELD_KINDS as readonly string[]).includes(sem)) {
    meta.semanticType = sem as ExtendedFieldKind;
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
  if (relKey && (rollupOp === "count" || rollupOp === "sum" || rollupOp === "avg" || rollupOp === "min" || rollupOp === "max")) {
    const rawTarget =
      typeof optionsJson.target_field === "string"
        ? optionsJson.target_field
        : typeof optionsJson.rollup_target_field === "string"
          ? optionsJson.rollup_target_field
          : "";
    meta.rollup = { relationFieldKey: relKey, targetFieldKey: rawTarget || undefined, op: rollupOp };
  }
  const rawExpr =
    typeof optionsJson.expression === "string"
      ? optionsJson.expression
      : typeof optionsJson.formula_expr === "string"
        ? optionsJson.formula_expr
        : "";
  if (rawExpr.trim()) meta.formula = { expression: rawExpr.trim() };
  return Object.keys(meta).length > 0 ? meta : null;
}

export function toServerCompatibleFieldType(kind: ExtendedFieldKind): TableFieldType {
  switch (kind) {
    case "date_range": return "date";
    case "member": case "rollup": case "formula": return "text";
    default: return kind;
  }
}

export function buildFieldOptionsJson(
  kind: ExtendedFieldKind,
  meta: ExtendedFieldMeta,
  existingOptionsJson?: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = existingOptionsJson ? { ...existingOptionsJson } : {};
  if (kind === "select" || kind === "multi_select") {
    delete out.semantic_type;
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
  } else if (kind === "relation") {
    out.semantic_type = "relation";
    if (meta.relationTarget) {
      out.target_table_id = meta.relationTarget;
      out.relation_target = meta.relationTarget;
    } else {
      delete out.target_table_id;
      delete out.relation_target;
    }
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
  } else if (kind === "formula") {
    out.semantic_type = "formula";
    if (meta.formula?.expression) {
      out.expression = meta.formula.expression;
      out.formula_expr = meta.formula.expression;
    }
  } else {
    delete out.semantic_type;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
