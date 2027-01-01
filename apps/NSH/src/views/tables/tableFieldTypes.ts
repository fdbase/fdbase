/**
 * tableFieldTypes.ts — All 31 Feishu-parity field kinds, icons, palette, and `options_json` canonical read/write.
 */
import type { SelectItem } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { TableField, TableFieldType, TableSemanticFieldType } from "../../lib/types";
import type { ToneIconName } from "../../ui";

export type ExtendedFieldKind = TableFieldType | TableSemanticFieldType;
export type RollupAggregateOp = "count" | "sum" | "avg" | "min" | "max";
export type RatingIconKind = "star" | "heart" | "flame";
export type BarcodeFormatKind = "qr" | "code128" | "ean13";
export type ButtonActionKind = "workflow" | "webhook" | "open_url" | "ai_fill";
export type AiOutputFormatKind = "text" | "json" | "markdown";

export interface RollupConfig {
  relationFieldKey: string;
  targetFieldKey?: string;
  op: RollupAggregateOp;
}

export interface FormulaConfig {
  expression: string;
}

export interface CurrencyConfig {
  currencyCode: string;
  precision: number;
}

export interface ProgressConfig {
  min: number;
  max: number;
  showPercent: boolean;
  color?: string;
}

export interface RatingConfig {
  max: number;
  icon: RatingIconKind;
}

export interface BarcodeConfig {
  format: BarcodeFormatKind;
}

export interface LookupConfig {
  relationFieldKey: string;
  targetFieldKey: string;
}

export interface AutoNumberConfig {
  prefix: string;
  suffix: string;
  digits: number;
  includeDate: boolean;
}

export interface ButtonFieldConfig {
  label: string;
  color?: string;
  actionType: ButtonActionKind;
  workflowId?: string;
  webhookUrl?: string;
  urlTemplate?: string;
  targetFieldKey?: string;
}

export interface AiFieldConfig {
  prompt: string;
  sourceFields: string[];
  autoRun: boolean;
  outputFormat: AiOutputFormatKind;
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
  reverseFieldKey?: string | null;
  reminderEnabled?: boolean;
  allowMultipleMembers?: boolean;
  rollup?: RollupConfig;
  formula?: FormulaConfig;
  currency?: CurrencyConfig;
  progress?: ProgressConfig;
  rating?: RatingConfig;
  barcode?: BarcodeConfig;
  lookup?: LookupConfig;
  autoNumber?: AutoNumberConfig;
  button?: ButtonFieldConfig;
  aiField?: AiFieldConfig;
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

/** All 31 Feishu Bitable strong field types. */
export const EXTENDED_FIELD_KINDS: readonly ExtendedFieldKind[] = [
  "text", "number", "boolean", "date", "date_range", "select", "multi_select",
  "stage", "currency", "progress", "rating",
  "member", "group", "phone", "email", "url", "barcode", "location", "attachment",
  "relation", "bi_relation", "lookup", "rollup", "formula",
  "created_time", "updated_time", "created_by", "updated_by", "auto_number",
  "button", "ai_field",
] as const;

export interface FieldKindGroup {
  id: string;
  labelZh: string;
  labelEn: string;
  kinds: readonly ExtendedFieldKind[];
}

export const FIELD_KIND_GROUPS: readonly FieldKindGroup[] = [
  { id: "basic", labelZh: "基础字段", labelEn: "Basic", kinds: ["text", "number", "boolean", "date", "date_range", "select", "multi_select", "stage"] },
  { id: "numeric_visual", labelZh: "数值与可视化", labelEn: "Numeric & Visual", kinds: ["currency", "progress", "rating"] },
  { id: "contact_media", labelZh: "联系、地理与附件", labelEn: "Contact, Geo & Media", kinds: ["member", "group", "phone", "email", "url", "barcode", "location", "attachment"] },
  { id: "relation_computed", labelZh: "关联与计算", labelEn: "Relation & Computed", kinds: ["relation", "bi_relation", "lookup", "rollup", "formula"] },
  { id: "system_auto", labelZh: "系统与自动化", labelEn: "System & Automation", kinds: ["auto_number", "created_time", "updated_time", "created_by", "updated_by", "button", "ai_field"] },
] as const;

const EXTENDED_FIELD_KIND_SET = new Set<string>(EXTENDED_FIELD_KINDS);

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

/**
 * Returns `true` for computed, system-managed, and action (`button`) columns that MUST be
 * stripped from manual record PATCH payloads.
 */
export function isComputedOrSystemField(kind: ExtendedFieldKind): boolean {
  switch (kind) {
    case "rollup":
    case "formula":
    case "lookup":
    case "created_time":
    case "updated_time":
    case "created_by":
    case "updated_by":
    case "auto_number":
    case "button":
      return true;
    default:
      return false;
  }
}

export function isReadOnlyFieldKind(kind: ExtendedFieldKind): boolean {
  return isComputedOrSystemField(kind);
}

export function isRelationLikeFieldKind(kind: ExtendedFieldKind): boolean {
  return kind === "relation" || kind === "bi_relation";
}

export function isNumericFieldKind(kind: ExtendedFieldKind): boolean {
  return kind === "number" || kind === "currency" || kind === "progress" || kind === "rating";
}

export function resolveExtendedFieldKind(field: TableField, meta?: ExtendedFieldMeta | null): ExtendedFieldKind {
  if (meta?.semanticType && EXTENDED_FIELD_KIND_SET.has(meta.semanticType)) return meta.semanticType;
  if (field.semantic_type && EXTENDED_FIELD_KIND_SET.has(field.semantic_type)) return field.semantic_type;
  const optSem = field.options_json?.semantic_type ?? field.options_json?.kind;
  if (typeof optSem === "string" && EXTENDED_FIELD_KIND_SET.has(optSem)) {
    return optSem as ExtendedFieldKind;
  }
  const opts = field.options_json;
  if (opts) {
    if (typeof opts.expression === "string" && opts.expression.trim()) return "formula";
    if (opts.relation_field && opts.agg) return "rollup";
    if (opts.relation_field && opts.target_field) return "lookup";
    if (opts.target_table_id || opts.relation_target) return "relation";
  }
  return field.type;
}

export function resolveExtendedFieldIcon(kind: ExtendedFieldKind): ToneIconName {
  switch (kind) {
    case "number": case "currency": return "hash";
    case "boolean": return "check-square";
    case "date": case "created_time": case "updated_time": return "calendar";
    case "date_range": return "clock";
    case "select": return "tag";
    case "multi_select": return "layers";
    case "stage": return "sliders-horizontal";
    case "progress": return "target";
    case "rating": return "star";
    case "member": case "group": case "created_by": case "updated_by": return "users";
    case "phone": return "message-square";
    case "url": return "link";
    case "email": return "inbox";
    case "barcode": return "code";
    case "location": return "map-pin";
    case "attachment": return "paperclip";
    case "relation": return "git-branch";
    case "bi_relation": return "arrow-up-down";
    case "lookup": return "search";
    case "rollup": return "sigma";
    case "formula": return "sparkles";
    case "auto_number": return "list-ordered";
    case "button": return "zap";
    case "ai_field": return "wand-2";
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
    case "currency": return zh ? "货币" : "Currency";
    case "progress": return zh ? "进度" : "Progress";
    case "rating": return zh ? "评分" : "Rating";
    case "phone": return zh ? "电话" : "Phone";
    case "barcode": return zh ? "条码 / 二维码" : "Barcode / QR";
    case "location": return zh ? "地理位置" : "Location";
    case "attachment": return zh ? "附件" : "Attachment";
    case "stage": return zh ? "流程阶段" : "Stage";
    case "group": return zh ? "群组 / 部门" : "Group";
    case "bi_relation": return zh ? "双向关联" : "Bi-relation";
    case "lookup": return zh ? "查找引用 (Lookup)" : "Lookup";
    case "created_time": return zh ? "创建时间" : "Created time";
    case "updated_time": return zh ? "修改时间" : "Updated time";
    case "created_by": return zh ? "创建人" : "Created by";
    case "updated_by": return zh ? "修改人" : "Updated by";
    case "auto_number": return zh ? "自动编号" : "Auto number";
    case "button": return zh ? "按钮" : "Button";
    case "ai_field": return zh ? "AI 自动填充" : "AI Field";
    default: {
      const translated = (t as (k: string) => string)(`tables.fieldType.${kind}`);
      return translated && !translated.startsWith("tables.fieldType.") ? translated : kind;
    }
  }
}

export function extendedFieldTypeSelectItems(): SelectItem[] {
  const zh = resolvedLocale() === "zh-CN";
  const items: SelectItem[] = [];
  for (const grp of FIELD_KIND_GROUPS) {
    const prefix = zh ? grp.labelZh : grp.labelEn;
    for (const kind of grp.kinds) {
      items.push({ value: kind, title: `${prefix} · ${extendedFieldTypeLabel(kind)}` });
    }
  }
  return items;
}

export {
  buildFieldOptionsJson,
  extractExtendedFieldMetaFromOptions,
  toServerCompatibleFieldType,
} from "./tableFieldOptionsJson";
