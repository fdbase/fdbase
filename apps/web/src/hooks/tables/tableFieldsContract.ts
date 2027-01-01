import type {
  FieldType,
  SelectOptionItem,
  StrongFieldType,
  TableFieldView,
} from '../../api/types';
import { SELECT_OPTION_COLORS } from './tablePresets';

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
  relation: '关联记录',
  rollup: '汇总（只读）',
  formula: '公式（只读）',
};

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
  if (opts.expression !== undefined && opts.expression !== null) {
    return 'formula';
  }
  if (
    opts.relation_field !== undefined &&
    opts.relation_field !== null &&
    opts.agg !== undefined &&
    opts.agg !== null
  ) {
    return 'rollup';
  }
  if (
    (opts.target_table_id !== undefined && opts.target_table_id !== null) ||
    (opts.relation_target !== undefined && opts.relation_target !== null)
  ) {
    return 'relation';
  }
  return field.field_type;
}

export function isComputedField(
  field: Pick<TableFieldView, 'field_type' | 'options_json'>,
): boolean {
  const strong = resolveStrongFieldType(field);
  return strong === 'formula' || strong === 'rollup';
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

/** Non-destructive options_json merger preserving all unknown & W20 metadata keys. */
export function mergeFieldOptionsJson(
  existingOptions: Record<string, unknown> | null | undefined,
  fieldType: FieldType,
  rawChoicesInput?: string,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    existingOptions &&
    typeof existingOptions === 'object' &&
    !Array.isArray(existingOptions)
      ? { ...existingOptions }
      : {};

  if (fieldType === 'select' || fieldType === 'multi_select') {
    const colorByLabel = new Map<string, string>();
    for (const item of getSelectOptions({ options_json: base })) {
      if (item.color) colorByLabel.set(item.label, item.color);
    }
    const labels = parseChoicesInput(rawChoicesInput ?? '');
    base.options = labels.map((label, idx) => ({
      label,
      color:
        colorByLabel.get(label) ??
        SELECT_OPTION_COLORS[idx % SELECT_OPTION_COLORS.length],
    }));
    delete base.choices;
  }
  return base;
}

export * from './tableCellValues';
