import type {
  SelectOptionItem,
  StrongFieldType,
  TableFieldView,
} from '../../api/types';
import { toBaseFieldType } from './tablePresets';

const SEMANTIC_ALIAS_MAP: Record<string, StrongFieldType> = {
  text: 'text',
  number: 'number',
  boolean: 'boolean',
  checkbox: 'boolean',
  date: 'date',
  select: 'select',
  single_select: 'select',
  multi_select: 'multi_select',
  url: 'url',
  email: 'email',
  date_range: 'date_range',
  member: 'member',
  person: 'member',
  relation: 'relation',
  rollup: 'rollup',
  formula: 'formula',
  currency: 'currency',
  progress: 'progress',
  rating: 'rating',
  phone: 'phone',
  barcode: 'barcode',
  location: 'location',
  attachment: 'attachment',
  stage: 'stage',
  group: 'group',
  bi_relation: 'bi_relation',
  lookup: 'lookup',
  created_time: 'created_time',
  updated_time: 'updated_time',
  created_by: 'created_by',
  updated_by: 'updated_by',
  auto_number: 'auto_number',
  button: 'button',
  ai_field: 'ai_field',
};

const STRONG_FIELD_LABELS: Record<StrongFieldType, string> = {
  text: '文本',
  number: '数字',
  boolean: '勾选框',
  date: '日期',
  select: '单选',
  multi_select: '多选',
  url: '链接 URL',
  email: '邮箱',
  date_range: '日期范围',
  member: '成员',
  relation: '单向关联',
  rollup: '汇总（只读）',
  formula: '公式（只读）',
  currency: '货币',
  progress: '进度条',
  rating: '评分',
  phone: '电话号码',
  barcode: '条码 / 二维码',
  location: '地理位置',
  attachment: '附件 / 图片',
  stage: '阶段流程',
  group: '群组',
  bi_relation: '双向关联',
  lookup: '查找引用（只读）',
  created_time: '创建时间',
  updated_time: '最后更新时间',
  created_by: '创建人',
  updated_by: '修改人',
  auto_number: '自动编号',
  button: '交互按钮',
  ai_field: 'AI 自动填充',
};

export const READ_ONLY_STRONG_TYPES = new Set<StrongFieldType>([
  'rollup',
  'formula',
  'lookup',
  'created_time',
  'updated_time',
  'created_by',
  'updated_by',
  'auto_number',
  'button',
]);

export const SYSTEM_STRONG_TYPES = new Set<StrongFieldType>([
  'created_time',
  'updated_time',
  'created_by',
  'updated_by',
  'auto_number',
]);

export const NUMERIC_STRONG_TYPES = new Set<StrongFieldType>([
  'number',
  'currency',
  'progress',
  'rating',
]);

export function resolveStrongFieldType(
  field: Pick<TableFieldView, 'field_type' | 'options_json'>,
): StrongFieldType {
  const opts =
    field.options_json && typeof field.options_json === 'object'
      ? field.options_json
      : {};
  const rawSemantic =
    typeof opts.semantic_type === 'string'
      ? opts.semantic_type
      : typeof opts.kind === 'string'
        ? opts.kind
        : '';
  const explicit = rawSemantic
    ? SEMANTIC_ALIAS_MAP[rawSemantic.trim().toLowerCase()]
    : undefined;
  if (explicit) return explicit;
  if (opts.expression !== undefined && opts.expression !== null) return 'formula';
  if (opts.relation_field != null && opts.agg != null) return 'rollup';
  if (opts.relation_field != null && opts.target_field != null) return 'lookup';
  if (opts.target_table_id != null || opts.relation_target != null) return 'relation';
  return field.field_type;
}

/** True for computed, system-synthesized, and action fields excluded from manual record PATCHes. */
export function isComputedField(
  field: Pick<TableFieldView, 'field_type' | 'options_json'>,
): boolean {
  return READ_ONLY_STRONG_TYPES.has(resolveStrongFieldType(field));
}

export function isReadOnlyField(
  field: Pick<TableFieldView, 'field_type' | 'options_json'>,
): boolean {
  return READ_ONLY_STRONG_TYPES.has(resolveStrongFieldType(field));
}

export function isSystemField(
  field: Pick<TableFieldView, 'field_type' | 'options_json'>,
): boolean {
  return SYSTEM_STRONG_TYPES.has(resolveStrongFieldType(field));
}

export function isNumericStrongField(
  field: Pick<TableFieldView, 'field_type' | 'options_json'>,
): boolean {
  return NUMERIC_STRONG_TYPES.has(resolveStrongFieldType(field));
}

export function getStrongFieldLabel(type: StrongFieldType): string {
  return STRONG_FIELD_LABELS[type];
}

export function getSelectOptions(
  field: Pick<TableFieldView, 'options_json'>,
): SelectOptionItem[] {
  const opts =
    field.options_json && typeof field.options_json === 'object'
      ? field.options_json
      : {};
  const legacyColors =
    opts.option_colors &&
    typeof opts.option_colors === 'object' &&
    !Array.isArray(opts.option_colors)
      ? (opts.option_colors as Record<string, unknown>)
      : null;

  const result: SelectOptionItem[] = [];
  const seen = new Set<string>();
  const pushOption = (labelRaw: string, colorRaw?: unknown) => {
    const label = labelRaw.trim();
    if (!label || seen.has(label)) return;
    seen.add(label);
    const directColor =
      typeof colorRaw === 'string' && colorRaw.trim() ? colorRaw.trim() : undefined;
    const mappedColor =
      !directColor && legacyColors && typeof legacyColors[label] === 'string'
        ? (legacyColors[label] as string).trim() || undefined
        : undefined;
    result.push({ label, color: directColor ?? mappedColor ?? null });
  };

  if (Array.isArray(opts.options)) {
    for (const item of opts.options) {
      if (typeof item === 'string') pushOption(item);
      else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.label === 'string') pushOption(rec.label, rec.color);
      }
    }
  }
  if (result.length === 0 && Array.isArray(opts.choices)) {
    for (const item of opts.choices) {
      if (typeof item === 'string') pushOption(item);
    }
  }
  return result;
}

export function getFieldChoices(
  field: Pick<TableFieldView, 'options_json'>,
): string[] {
  return getSelectOptions(field).map((item) => item.label);
}

export function parseChoicesInput(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter((s, idx, arr) => s.length > 0 && arr.indexOf(s) === idx);
}

export { toBaseFieldType };
export * from './tableFieldOptionsMerge';
export * from './tableCellValues';
