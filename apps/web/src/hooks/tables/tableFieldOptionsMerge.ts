import type { FieldType, StrongFieldType } from '../../api/types';
import {
  getSelectOptions,
  parseChoicesInput,
} from './tableFieldsContract';
import { BASE_FIELD_TYPES, SELECT_OPTION_COLORS } from './tablePresets';

export interface FieldOptionsDraftPatch {
  choices?: string;
  currency_code?: string;
  precision?: number;
  min?: number;
  max?: number;
  show_percent?: boolean;
  icon?: string;
  format?: string;
  target_table_id?: string;
  reverse_field_key?: string;
  display_field?: string;
  multiple?: boolean;
  relation_field?: string;
  target_field?: string;
  agg?: string;
  expression?: string;
  prefix?: string;
  suffix?: string;
  digits?: number;
  include_date?: boolean;
  label?: string;
  color?: string;
  action_type?: string;
  workflow_id?: string;
  webhook_url?: string;
  url_template?: string;
  target_field_key?: string;
  prompt?: string;
  source_fields?: string[];
  auto_run?: boolean;
  output_format?: string;
}

/**
 * Non-destructive options_json merger preserving all unknown & W20 metadata keys.
 */
export function mergeFieldOptionsJson(
  existingOptions: Record<string, unknown> | null | undefined,
  fieldType: StrongFieldType | FieldType,
  rawChoicesOrPatch?: string | FieldOptionsDraftPatch,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    existingOptions &&
    typeof existingOptions === 'object' &&
    !Array.isArray(existingOptions)
      ? { ...existingOptions }
      : {};

  const patch: FieldOptionsDraftPatch =
    typeof rawChoicesOrPatch === 'string'
      ? { choices: rawChoicesOrPatch }
      : (rawChoicesOrPatch ?? {});

  const isPlainBase = BASE_FIELD_TYPES.has(fieldType as FieldType);
  if (!isPlainBase) {
    base.semantic_type = fieldType;
  } else if (
    typeof base.semantic_type === 'string' &&
    base.semantic_type !== fieldType &&
    typeof rawChoicesOrPatch === 'object'
  ) {
    delete base.semantic_type;
  }

  if (fieldType === 'select' || fieldType === 'multi_select' || fieldType === 'stage') {
    const colorByLabel = new Map<string, string>();
    for (const item of getSelectOptions({ options_json: base })) {
      if (item.color) colorByLabel.set(item.label, item.color);
    }
    const labels = parseChoicesInput(patch.choices ?? '');
    base.options = labels.map((label, idx) => ({
      label,
      color: colorByLabel.get(label) ?? SELECT_OPTION_COLORS[idx % SELECT_OPTION_COLORS.length],
    }));
    delete base.choices;
  } else if (fieldType === 'currency') {
    if (patch.currency_code !== undefined) base.currency_code = patch.currency_code.trim() || 'CNY';
    else if (!base.currency_code) base.currency_code = 'CNY';
    if (patch.precision !== undefined && Number.isFinite(patch.precision)) {
      base.precision = Math.max(0, Math.min(8, Math.round(patch.precision)));
    }
  } else if (fieldType === 'progress') {
    const min = patch.min !== undefined && Number.isFinite(patch.min) ? patch.min : Number(base.min ?? 0);
    const max = patch.max !== undefined && Number.isFinite(patch.max) ? patch.max : Number(base.max ?? 100);
    base.min = min;
    base.max = max > min ? max : min + 100;
    if (patch.show_percent !== undefined) base.show_percent = patch.show_percent;
  } else if (fieldType === 'rating') {
    const max = patch.max !== undefined && Number.isFinite(patch.max) ? patch.max : Number(base.max ?? 5);
    base.max = Math.max(1, Math.min(10, Math.round(max)));
    base.icon = patch.icon || (typeof base.icon === 'string' ? base.icon : 'star');
  } else if (fieldType === 'barcode') {
    base.format = patch.format || (typeof base.format === 'string' ? base.format : 'code128');
  } else if (fieldType === 'member') {
    if (patch.multiple !== undefined) base.multiple = patch.multiple;
  } else if (fieldType === 'relation' || fieldType === 'bi_relation') {
    if (patch.target_table_id !== undefined) base.target_table_id = patch.target_table_id.trim();
    if (patch.display_field !== undefined) {
      if (patch.display_field.trim()) base.display_field = patch.display_field.trim();
      else delete base.display_field;
    }
    if (patch.multiple !== undefined) base.multiple = patch.multiple;
    if (fieldType === 'bi_relation' && patch.reverse_field_key !== undefined) {
      if (patch.reverse_field_key.trim()) base.reverse_field_key = patch.reverse_field_key.trim();
      else delete base.reverse_field_key;
    }
  } else if (fieldType === 'lookup') {
    if (patch.relation_field !== undefined) base.relation_field = patch.relation_field.trim();
    if (patch.target_field !== undefined) base.target_field = patch.target_field.trim();
  } else if (fieldType === 'rollup') {
    if (patch.relation_field !== undefined) base.relation_field = patch.relation_field.trim();
    if (patch.target_field !== undefined) base.target_field = patch.target_field.trim();
    if (patch.agg !== undefined) base.agg = patch.agg.trim() || 'count';
  } else if (fieldType === 'formula') {
    if (patch.expression !== undefined) base.expression = patch.expression.trim();
  } else if (fieldType === 'auto_number') {
    if (patch.prefix !== undefined) base.prefix = patch.prefix;
    if (patch.suffix !== undefined) base.suffix = patch.suffix;
    if (patch.digits !== undefined && Number.isFinite(patch.digits)) {
      base.digits = Math.max(1, Math.min(12, Math.round(patch.digits)));
    } else if (base.digits === undefined) {
      base.digits = 4;
    }
    if (patch.include_date !== undefined) base.include_date = patch.include_date;
  } else if (fieldType === 'button') {
    base.label = (patch.label ?? (typeof base.label === 'string' ? base.label : '')).trim() || '执行';
    base.action_type = patch.action_type || (typeof base.action_type === 'string' ? base.action_type : 'open_url');
    if (patch.color !== undefined) base.color = patch.color || undefined;
    for (const k of ['url_template', 'webhook_url', 'workflow_id', 'target_field_key'] as const) {
      const val = patch[k];
      if (val !== undefined) {
        if (val.trim()) base[k] = val.trim();
        else delete base[k];
      }
    }
  } else if (fieldType === 'ai_field') {
    if (patch.prompt !== undefined) base.prompt = patch.prompt.trim();
    if (patch.source_fields !== undefined) base.source_fields = patch.source_fields;
    if (patch.auto_run !== undefined) base.auto_run = patch.auto_run;
    if (patch.output_format !== undefined) base.output_format = patch.output_format || 'text';
  }

  return base;
}
