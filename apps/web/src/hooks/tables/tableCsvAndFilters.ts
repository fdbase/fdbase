import type {
  TableFieldView,
  TableFilterCondition,
  TableFilterGroup,
  TableFilterLogicOp,
  TableFilterOperator,
  TableRecordView,
} from '../../api/types';
import {
  coerceCellValue,
  formatCellDisplay,
  isComputedField,
  safeDisplayUnknown,
} from './tableFieldsContract';
import { MAX_BULK_IMPORT_ROWS } from './tablePresets';

/* ==========================================================================
   RFC 4180 Multi-Line Quoted CSV Parser & Bulk Import
   ========================================================================== */

export function parseCsvRows(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new Error('CSV 存在未闭合的双引号，请检查格式。');
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }
  return rows;
}

export function parseImportText(
  rawText: string,
  fields: readonly TableFieldView[],
): Record<string, unknown>[] {
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new Error('请输入要导入的 JSON 数组或 CSV 数据。');
  }

  const fieldByKey = new Map<string, TableFieldView>();
  const fieldByName = new Map<string, TableFieldView>();
  for (const f of fields) {
    if (isComputedField(f)) continue;
    fieldByKey.set(f.key.toLowerCase(), f);
    fieldByName.set(f.name.trim().toLowerCase(), f);
  }

  const normalizeRow = (
    obj: Record<string, unknown>,
    rowNum: number,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const lower = k.trim().toLowerCase();
      const matched = fieldByKey.get(lower) ?? fieldByName.get(lower);
      if (!matched) continue;
      const coerced = coerceCellValue(matched, v);
      if (!coerced.ok) throw new Error(`第 ${rowNum} 行：${coerced.error}`);
      if (!coerced.skip && coerced.value !== null && coerced.value !== undefined) {
        out[matched.key] = coerced.value;
      }
    }
    return out;
  };

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const parsed: unknown = JSON.parse(trimmed);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    if (arr.length === 0) throw new Error('JSON 数组为空。');
    if (arr.length > MAX_BULK_IMPORT_ROWS) {
      throw new Error(
        `单次最多导入 ${MAX_BULK_IMPORT_ROWS} 行，当前共 ${arr.length} 行，请分批导入。`,
      );
    }
    return arr.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error(`JSON 第 ${idx + 1} 项必须是对象。`);
      }
      return normalizeRow(item as Record<string, unknown>, idx + 1);
    });
  }

  const parsedRows = parseCsvRows(trimmed);
  if (parsedRows.length < 2) {
    throw new Error('CSV 至少需要包含表头行和一行数据。');
  }
  const dataRowCount = parsedRows.length - 1;
  if (dataRowCount > MAX_BULK_IMPORT_ROWS) {
    throw new Error(
      `单次最多导入 ${MAX_BULK_IMPORT_ROWS} 行，当前共 ${dataRowCount} 行，请分批导入。`,
    );
  }
  const headers = parsedRows[0];
  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i < parsedRows.length; i += 1) {
    const cells = parsedRows[i];
    const rawObj: Record<string, unknown> = {};
    headers.forEach((h, idx) => {
      rawObj[h] = cells[idx] ?? '';
    });
    rows.push(normalizeRow(rawObj, i));
  }
  return rows;
}

/* ==========================================================================
   Unified Server-Backed FilterGroup Serialization & Safe Evaluation
   ========================================================================== */

export interface UiFilterCondition {
  id: string;
  fieldKey: string;
  operator: TableFilterOperator;
  value: string;
}

export interface UiFilterGroup {
  op: TableFilterLogicOp;
  conditions: UiFilterCondition[];
}

export const EMPTY_UI_FILTER_GROUP: UiFilterGroup = {
  op: 'and',
  conditions: [],
};

export function countActiveFilterConditions(group: UiFilterGroup): number {
  return group.conditions.filter(
    (c) =>
      Boolean(c.fieldKey) &&
      (c.operator === 'is_empty' ||
        c.operator === 'is_not_empty' ||
        c.value.trim().length > 0),
  ).length;
}

export function serializeServerFilterGroup(
  group: UiFilterGroup,
  fields: readonly TableFieldView[],
): TableFilterGroup | null {
  const fieldMap = new Map(fields.map((f) => [f.key, f]));
  const conditions: TableFilterCondition[] = [];

  for (const cond of group.conditions) {
    if (!cond.fieldKey) continue;
    if (cond.operator === 'is_empty' || cond.operator === 'is_not_empty') {
      conditions.push({ field: cond.fieldKey, op: cond.operator });
      continue;
    }
    const trimmed = cond.value.trim();
    if (!trimmed) continue;

    const field = fieldMap.get(cond.fieldKey);
    let typedValue: unknown = trimmed;
    if (cond.operator === 'in') {
      typedValue = trimmed.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    } else if (field?.field_type === 'number') {
      const n = Number(trimmed);
      if (Number.isFinite(n)) typedValue = n;
    } else if (field?.field_type === 'boolean') {
      const lower = trimmed.toLowerCase();
      if (lower === 'true' || lower === '1' || lower === '是') typedValue = true;
      else if (lower === 'false' || lower === '0' || lower === '否') typedValue = false;
    }
    conditions.push({ field: cond.fieldKey, op: cond.operator, value: typedValue });
  }

  return conditions.length > 0 ? { op: group.op, conditions } : null;
}

export function deserializeServerFilterGroup(
  group: TableFilterGroup | null | undefined,
): UiFilterGroup {
  if (!group || !Array.isArray(group.conditions)) {
    return { op: 'and', conditions: [] };
  }
  const formatFilterInputVal = (v: unknown): string => {
    if (v === undefined || v === null) return '';
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    return safeDisplayUnknown(v);
  };
  const conditions: UiFilterCondition[] = [];
  group.conditions.forEach((node, idx) => {
    if ('field' in node && typeof node.field === 'string') {
      const val = Array.isArray(node.value)
        ? node.value.map((v) => formatFilterInputVal(v)).join(', ')
        : formatFilterInputVal(node.value);
      conditions.push({
        id: `srv-flt-${idx}-${node.field}`,
        fieldKey: node.field,
        operator: node.op,
        value: val,
      });
    }
  });
  return { op: group.op === 'or' ? 'or' : 'and', conditions };
}

function parseFiniteNumericValue(raw: unknown): number | null {
  if (
    raw === null ||
    raw === undefined ||
    raw === '' ||
    typeof raw === 'boolean' ||
    Array.isArray(raw) ||
    typeof raw === 'object'
  ) {
    return null;
  }
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  return Number.isFinite(n) ? n : null;
}

export function evaluateUiFilterGroup(
  records: readonly TableRecordView[],
  group: UiFilterGroup,
  fields: readonly TableFieldView[] = [],
): TableRecordView[] {
  const active = group.conditions.filter(
    (c) =>
      Boolean(c.fieldKey) &&
      (c.operator === 'is_empty' ||
        c.operator === 'is_not_empty' ||
        c.value.trim().length > 0),
  );
  if (active.length === 0) return [...records];

  const fieldMap = new Map(fields.map((f) => [f.key, f]));
  const matchCond = (rec: TableRecordView, cond: UiFilterCondition): boolean => {
    const raw = rec.data[cond.fieldKey];
    const isEmpty =
      raw === null ||
      raw === undefined ||
      raw === '' ||
      (Array.isArray(raw) && raw.length === 0);

    if (cond.operator === 'is_empty') return isEmpty;
    if (cond.operator === 'is_not_empty') return !isEmpty;

    const target = cond.value.trim();
    if (!target) return true;

    const field = fieldMap.get(cond.fieldKey);
    const str = field ? formatCellDisplay(field, raw) : safeDisplayUnknown(raw);

    switch (cond.operator) {
      case 'contains':
        return str.toLowerCase().includes(target.toLowerCase());
      case 'not_contains':
        return !str.toLowerCase().includes(target.toLowerCase());
      case 'eq':
        return str.toLowerCase() === target.toLowerCase();
      case 'neq':
        return str.toLowerCase() !== target.toLowerCase();
      case 'in': {
        const set = new Set(
          target.split(/[,，]/).map((s) => s.trim().toLowerCase()).filter(Boolean),
        );
        return set.has(str.toLowerCase());
      }
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        if (isEmpty) return false;
        const numVal = parseFiniteNumericValue(raw);
        const numTarget = parseFiniteNumericValue(target);
        if (numVal !== null && numTarget !== null) {
          if (cond.operator === 'gt') return numVal > numTarget;
          if (cond.operator === 'gte') return numVal >= numTarget;
          if (cond.operator === 'lt') return numVal < numTarget;
          return numVal <= numTarget;
        }
        if (cond.operator === 'gt') return str > target;
        if (cond.operator === 'gte') return str >= target;
        if (cond.operator === 'lt') return str < target;
        return str <= target;
      }
    }
  };

  return records.filter((rec) =>
    group.op === 'and'
      ? active.every((c) => matchCond(rec, c))
      : active.some((c) => matchCond(rec, c)),
  );
}
