import type {
  RecordMarkdownProjection,
  TableFieldView,
  TableRecordView,
  TableSummary,
  TableViewConfig,
  TableViewKind,
} from '../../api/types';
import {
  formatCellDisplay,
  getSelectOptions,
  isImageAttachment,
  isValidIsoDate,
  parseAttachmentList,
  parseDateRangeValue,
  resolveStrongFieldType,
  safeDisplayUnknown,
} from './tableFieldsContract';
import { TABLE_VIEW_TABS } from './tablePresets';

export * from './tableGanttAndHierarchy';

const VALID_VIEW_KINDS = new Set<TableViewKind>([
  'grid',
  'kanban',
  'calendar',
  'gallery',
  'gantt',
  'form',
  'dashboard',
]);

export function parseTableViews(table: TableSummary | null): TableViewConfig[] {
  if (!table) return [];
  const rawList = Array.isArray(table.views_json)
    ? table.views_json
    : Array.isArray(table.views)
      ? table.views
      : [];

  const views: TableViewConfig[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawId =
      typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `view-${i + 1}`;
    if (seen.has(rawId)) continue;
    seen.add(rawId);

    const rawKind =
      typeof obj.kind === 'string'
        ? obj.kind.trim().toLowerCase()
        : typeof obj.type === 'string'
          ? obj.type.trim().toLowerCase()
          : 'grid';
    const kind: TableViewKind = VALID_VIEW_KINDS.has(rawKind as TableViewKind)
      ? (rawKind as TableViewKind)
      : 'grid';
    const name =
      typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : TABLE_VIEW_TABS.find((t) => t.kind === kind)?.label ?? '默认视图';

    views.push({ ...obj, id: rawId, name, kind });
  }
  return views;
}

export interface KanbanColumn {
  key: string;
  label: string;
  color?: string | null;
  isUnassigned?: boolean;
  items: TableRecordView[];
}

export function buildKanbanColumns(
  fields: readonly TableFieldView[],
  records: readonly TableRecordView[],
  groupByFieldKey?: string | null,
): { groupField: TableFieldView | null; columns: KanbanColumn[] } {
  const groupField =
    (groupByFieldKey ? fields.find((f) => f.key === groupByFieldKey) : undefined) ??
    fields.find((f) => {
      const s = resolveStrongFieldType(f);
      return s === 'select' || s === 'stage';
    }) ??
    fields.find((f) => resolveStrongFieldType(f) === 'text') ??
    null;

  const bucketMap = new Map<string, { color?: string | null; items: TableRecordView[] }>();
  if (groupField) {
    const strong = resolveStrongFieldType(groupField);
    if (strong === 'select' || strong === 'stage') {
      for (const opt of getSelectOptions(groupField)) {
        bucketMap.set(opt.label, { color: opt.color, items: [] });
      }
    }
  }

  const unassigned: TableRecordView[] = [];
  for (const rec of records) {
    if (!groupField) {
      unassigned.push(rec);
      continue;
    }
    const label = formatCellDisplay(groupField, rec.data[groupField.key]).trim();
    if (!label) unassigned.push(rec);
    else {
      const entry = bucketMap.get(label) ?? { color: null, items: [] };
      entry.items.push(rec);
      bucketMap.set(label, entry);
    }
  }

  const columns: KanbanColumn[] = Array.from(bucketMap.entries()).map(([label, entry]) => ({
    key: label,
    label,
    color: entry.color,
    items: entry.items,
  }));

  if (unassigned.length > 0 || columns.length === 0) {
    columns.push({
      key: '__unassigned__',
      label: groupField ? '未分类' : '全部记录',
      isUnassigned: true,
      items: unassigned,
    });
  }
  return { groupField, columns };
}

export interface CalendarDayCell {
  isoDate: string;
  dayNumber: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  items: Array<{ record: TableRecordView; isMultiDay: boolean; spanLabel?: string }>;
}

export interface CalendarMonthGrid {
  year: number;
  month: number;
  dateField: TableFieldView | null;
  cells: CalendarDayCell[];
  undated: TableRecordView[];
}

function formatUtcIsoDate(year: number, month: number, day: number): string {
  const dt = new Date(Date.UTC(year, month, day));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function addDaysIso(iso: string, delta: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return formatUtcIsoDate(y, m - 1, d + delta);
}

export function buildCalendarMonthGrid(
  year: number,
  month: number,
  fields: readonly TableFieldView[],
  records: readonly TableRecordView[],
  dateFieldKey?: string | null,
  todayIso?: string,
): CalendarMonthGrid {
  const dateField =
    (dateFieldKey ? fields.find((f) => f.key === dateFieldKey) : undefined) ??
    fields.find((f) => {
      const strong = resolveStrongFieldType(f);
      return strong === 'date' || strong === 'date_range';
    }) ??
    null;

  const now = new Date();
  const effectiveToday =
    todayIso ??
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  const firstOfMonth = new Date(Date.UTC(year, month, 1));
  const startDayOffset = 1 - ((firstOfMonth.getUTCDay() + 6) % 7);

  const cells: CalendarDayCell[] = [];
  const cellByIso = new Map<string, CalendarDayCell>();
  for (let i = 0; i < 42; i += 1) {
    const dt = new Date(Date.UTC(year, month, startDayOffset + i));
    const iso = formatUtcIsoDate(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate());
    const cell: CalendarDayCell = {
      isoDate: iso,
      dayNumber: dt.getUTCDate(),
      inCurrentMonth: dt.getUTCMonth() === month,
      isToday: iso === effectiveToday,
      items: [],
    };
    cells.push(cell);
    cellByIso.set(iso, cell);
  }

  const gridStartIso = cells[0].isoDate;
  const gridEndIso = cells[cells.length - 1].isoDate;
  const undated: TableRecordView[] = [];

  for (const rec of records) {
    let startIso = '';
    let endIso = '';

    if (dateField) {
      const strong = resolveStrongFieldType(dateField);
      const raw = rec.data[dateField.key];
      if (strong === 'date_range') {
        const dr = parseDateRangeValue(raw);
        if (dr && isValidIsoDate(dr.start)) {
          startIso = dr.start;
          endIso = dr.end && isValidIsoDate(dr.end) && dr.end >= dr.start ? dr.end : dr.start;
        }
      } else if (typeof raw === 'string' && raw.trim().length >= 10) {
        const candidate = raw.trim().slice(0, 10);
        if (isValidIsoDate(candidate)) {
          startIso = candidate;
          endIso = candidate;
        }
      }
    } else if (rec.updated_at && rec.updated_at.length >= 10) {
      const candidate = rec.updated_at.slice(0, 10);
      if (isValidIsoDate(candidate)) {
        startIso = candidate;
        endIso = candidate;
      }
    }

    if (!startIso) {
      undated.push(rec);
      continue;
    }

    const isMultiDay = Boolean(endIso && endIso > startIso);
    const clampedStart = startIso < gridStartIso ? gridStartIso : startIso;
    const clampedEnd = endIso > gridEndIso ? gridEndIso : endIso;
    if (clampedStart > gridEndIso || clampedEnd < gridStartIso) continue;

    let cursor = clampedStart;
    let guard = 0;
    while (cursor <= clampedEnd && guard < 42) {
      const cell = cellByIso.get(cursor);
      if (cell) {
        cell.items.push({
          record: rec,
          isMultiDay,
          spanLabel: isMultiDay ? `${startIso} ~ ${endIso}` : undefined,
        });
      }
      cursor = addDaysIso(cursor, 1);
      guard += 1;
    }
  }
  return { year, month, dateField, cells, undated };
}

/** Extracts a safe cover image URL from either a plain URL string OR an Attachment field array. */
export function extractCoverUrl(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    return /^https?:\/\//i.test(trimmed) || (trimmed.startsWith('/') && !trimmed.startsWith('//'))
      ? trimmed
      : null;
  }
  if (Array.isArray(raw) || (raw && typeof raw === 'object')) {
    const firstImg = parseAttachmentList(raw).find((a) => isImageAttachment(a));
    return firstImg ? firstImg.url : null;
  }
  return null;
}

export function buildRecordFdbUri(
  table: Pick<TableSummary, 'id' | 'space_id'>,
  record: Pick<TableRecordView, 'id'>,
): string {
  return `fdb://space/${table.space_id}/table/${table.id}/record/${record.id}`;
}

export interface ParsedFdbTableUri {
  spaceSegment: string;
  tableId: string;
  recordId?: string;
}

export function parseFdbTableUri(rawUri: string): ParsedFdbTableUri | null {
  const trimmed = rawUri.trim();
  if (!trimmed.startsWith('fdb://')) return null;
  const [pathPart, rawFragment] = trimmed.slice('fdb://'.length).split('#', 2);
  const fragment = rawFragment?.trim() || undefined;
  const segs = pathPart.split('/').filter(Boolean);
  if (segs.length < 3) return null;

  let spaceSegment = segs[0];
  let rest = segs.slice(1);
  if (segs[0].toLowerCase() === 'space' && segs.length >= 4) {
    spaceSegment = segs[1];
    rest = segs.slice(2);
  }

  const head = rest[0]?.toLowerCase();
  if (head !== 'table' && head !== 'tables') return null;

  const secondLower = rest[1]?.toLowerCase();
  if (head === 'tables' && (secondLower === 'record' || secondLower === 'records')) {
    const recordId = rest[2]?.trim();
    if (!recordId || !fragment) return null;
    return { spaceSegment, tableId: fragment, recordId };
  }

  if (head === 'tables' && secondLower === 'table') rest = rest.slice(1);
  const tableId = rest[1]?.trim();
  if (!tableId) return null;

  let recordId: string | undefined;
  if (rest.length >= 4) {
    const subKind = rest[2].toLowerCase();
    if (subKind === 'record' || subKind === 'records') recordId = rest[3]?.trim() || undefined;
  } else if (rest.length === 3) {
    const candidate = rest[2].trim();
    if (candidate && candidate.toLowerCase() !== 'record' && candidate.toLowerCase() !== 'records') {
      recordId = candidate;
    }
  }
  return { spaceSegment, tableId, ...(recordId ? { recordId } : {}) };
}

function formatYamlValue(field: TableFieldView, value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) {
    const items = value.map((v) => safeDisplayUnknown(v)).filter(Boolean).map((s) => JSON.stringify(s));
    return `[${items.join(', ')}]`;
  }
  return JSON.stringify(formatCellDisplay(field, value));
}

export function buildRecordMarkdownProjection(
  table: TableSummary,
  fields: readonly TableFieldView[],
  record: TableRecordView,
): RecordMarkdownProjection {
  const sourceUri = buildRecordFdbUri(table, record);
  const lines: string[] = [
    '---',
    `fdb_uri: ${JSON.stringify(sourceUri)}`,
    `table: ${JSON.stringify(table.slug || table.name)}`,
    `record_id: ${JSON.stringify(record.id)}`,
    `updated_at: ${JSON.stringify(record.updated_at)}`,
  ];
  for (const field of fields) {
    const val = record.data[field.key];
    if (val !== undefined && val !== null && val !== '') {
      lines.push(`${field.key}: ${formatYamlValue(field, val)}`);
    }
  }
  lines.push('---', '');
  const body = (record.body_markdown ?? '').trim();
  if (body) lines.push(body, '');
  const slugPrefix = (table.slug || 'record').replace(/[^a-zA-Z0-9_-]/g, '-');
  return {
    record_id: record.id,
    filename: `${slugPrefix}-${record.id.slice(0, 8)}.md`,
    source_uri: sourceUri,
    markdown: lines.join('\n'),
  };
}
