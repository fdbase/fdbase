import type {
  PublicFormFieldView,
  TableFieldView,
  TableRecordView,
} from '../../api/types';
import {
  coerceCellValue,
  isValidIsoDate,
  parseDateRangeValue,
  resolveStrongFieldType,
} from './tableFieldsContract';

function formatUtcIsoDate(year: number, month: number, day: number): string {
  const dt = new Date(Date.UTC(year, month, day));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysIso(iso: string, delta: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return formatUtcIsoDate(y, m - 1, d + delta);
}

function diffDaysIso(startIso: string, endIso: string): number {
  const [sy, sm, sd] = startIso.split('-').map(Number);
  const [ey, em, ed] = endIso.split('-').map(Number);
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86400000);
}

export interface HierarchyRowItem {
  record: TableRecordView;
  depth: number;
  hasChildren: boolean;
  childCount: number;
  isCollapsed: boolean;
}

export function buildHierarchyRows(
  records: readonly TableRecordView[],
  collapsedIds: ReadonlySet<string>,
): HierarchyRowItem[] {
  const byId = new Map<string, TableRecordView>();
  for (const r of records) byId.set(r.id, r);

  const childrenMap = new Map<string, TableRecordView[]>();
  const roots: TableRecordView[] = [];

  for (const r of records) {
    const pid = r.parent_record_id?.trim() || '';
    if (pid && pid !== r.id && byId.has(pid)) {
      const list = childrenMap.get(pid) ?? [];
      list.push(r);
      childrenMap.set(pid, list);
    } else {
      roots.push(r);
    }
  }

  const result: HierarchyRowItem[] = [];
  const visited = new Set<string>();

  const markSubtreeVisited = (nodeId: string) => {
    const kids = childrenMap.get(nodeId) ?? [];
    for (const child of kids) {
      if (!visited.has(child.id)) {
        visited.add(child.id);
        markSubtreeVisited(child.id);
      }
    }
  };

  const walk = (node: TableRecordView, depth: number) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const kids = childrenMap.get(node.id) ?? [];
    const isCollapsed = collapsedIds.has(node.id);
    result.push({
      record: node,
      depth,
      hasChildren: kids.length > 0,
      childCount: kids.length,
      isCollapsed,
    });
    if (isCollapsed) {
      markSubtreeVisited(node.id);
    } else {
      for (const child of kids) walk(child, Math.min(depth + 1, 8));
    }
  };

  for (const root of roots) walk(root, 0);
  for (const r of records) {
    if (!visited.has(r.id)) walk(r, 0);
  }
  return result;
}

export type GanttZoomLevel = 'day' | 'week' | 'month';

export interface GanttBarItem {
  record: TableRecordView;
  startIso: string;
  endIso: string;
  leftPct: number;
  widthPct: number;
  isMilestone: boolean;
}

export interface GanttTick {
  iso: string;
  label: string;
  leftPct: number;
}

export interface GanttLayoutResult {
  startField: TableFieldView | null;
  endField: TableFieldView | null;
  rangeStartIso: string;
  rangeEndIso: string;
  totalDays: number;
  ticks: GanttTick[];
  bars: GanttBarItem[];
  unscheduled: TableRecordView[];
}

export function buildGanttLayout(
  fields: readonly TableFieldView[],
  records: readonly TableRecordView[],
  startFieldKey?: string | null,
  endFieldKey?: string | null,
  zoom: GanttZoomLevel = 'week',
): GanttLayoutResult {
  const startField =
    (startFieldKey ? fields.find((f) => f.key === startFieldKey) : undefined) ??
    fields.find((f) => resolveStrongFieldType(f) === 'date_range') ??
    fields.find((f) => resolveStrongFieldType(f) === 'date') ??
    null;

  const endField =
    endFieldKey && endFieldKey !== startField?.key
      ? (fields.find((f) => f.key === endFieldKey) ?? null)
      : startField && resolveStrongFieldType(startField) !== 'date_range'
        ? (fields.find(
            (f) => f.key !== startField.key && resolveStrongFieldType(f) === 'date',
          ) ?? null)
        : null;

  const parsed: Array<{ record: TableRecordView; startIso: string; endIso: string }> = [];
  const unscheduled: TableRecordView[] = [];

  for (const rec of records) {
    let sIso = '';
    let eIso = '';
    if (startField) {
      const strong = resolveStrongFieldType(startField);
      const rawStart = rec.data[startField.key];
      if (strong === 'date_range') {
        const dr = parseDateRangeValue(rawStart);
        if (dr && isValidIsoDate(dr.start)) {
          sIso = dr.start;
          eIso = dr.end && isValidIsoDate(dr.end) && dr.end >= dr.start ? dr.end : dr.start;
        }
      } else if (typeof rawStart === 'string' && isValidIsoDate(rawStart.trim().slice(0, 10))) {
        sIso = rawStart.trim().slice(0, 10);
        eIso = sIso;
        if (endField) {
          const rawEnd = rec.data[endField.key];
          if (typeof rawEnd === 'string' && isValidIsoDate(rawEnd.trim().slice(0, 10))) {
            const candidate = rawEnd.trim().slice(0, 10);
            if (candidate >= sIso) eIso = candidate;
          }
        }
      }
    }
    if (!sIso) unscheduled.push(rec);
    else parsed.push({ record: rec, startIso: sIso, endIso: eIso || sIso });
  }

  if (parsed.length === 0) {
    const today = new Date();
    const todayIso = formatUtcIsoDate(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
    return {
      startField,
      endField,
      rangeStartIso: todayIso,
      rangeEndIso: addDaysIso(todayIso, 14),
      totalDays: 15,
      ticks: [],
      bars: [],
      unscheduled,
    };
  }

  let minIso = parsed[0].startIso;
  let maxIso = parsed[0].endIso;
  for (const item of parsed) {
    if (item.startIso < minIso) minIso = item.startIso;
    if (item.endIso > maxIso) maxIso = item.endIso;
  }

  const padDays = zoom === 'day' ? 2 : zoom === 'week' ? 5 : 10;
  const rangeStartIso = addDaysIso(minIso, -padDays);
  const rangeEndIso = addDaysIso(maxIso, padDays);
  const totalDays = Math.max(7, diffDaysIso(rangeStartIso, rangeEndIso) + 1);

  const step = zoom === 'day' ? 1 : zoom === 'week' ? 7 : 30;
  const ticks: GanttTick[] = [];
  for (let offset = 0; offset < totalDays; offset += step) {
    const iso = addDaysIso(rangeStartIso, offset);
    ticks.push({
      iso,
      label: zoom === 'month' ? iso.slice(0, 7) : iso.slice(5),
      leftPct: (offset / totalDays) * 100,
    });
  }

  const bars: GanttBarItem[] = parsed.map((item) => {
    const startOffset = diffDaysIso(rangeStartIso, item.startIso);
    const spanDays = Math.max(1, diffDaysIso(item.startIso, item.endIso) + 1);
    return {
      record: item.record,
      startIso: item.startIso,
      endIso: item.endIso,
      leftPct: (startOffset / totalDays) * 100,
      widthPct: Math.max((spanDays / totalDays) * 100, 1.5),
      isMilestone: item.startIso === item.endIso,
    };
  });

  return { startField, endField, rangeStartIso, rangeEndIso, totalDays, ticks, bars, unscheduled };
}

export function validatePublicFormDraft(
  fields: readonly PublicFormFieldView[],
  draft: Record<string, unknown>,
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  const data: Record<string, unknown> = {};
  for (const field of fields) {
    const coerced = coerceCellValue(field, draft[field.key]);
    if (!coerced.ok) return coerced;
    if (coerced.skip) continue;
    const isEmpty =
      coerced.value === null ||
      coerced.value === undefined ||
      coerced.value === '' ||
      (Array.isArray(coerced.value) && coerced.value.length === 0);
    if (field.required && isEmpty) return { ok: false, error: `请填写必填字段「${field.name}」` };
    if (!isEmpty) data[field.key] = coerced.value;
  }
  return { ok: true, data };
}
