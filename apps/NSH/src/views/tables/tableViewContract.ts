/**
 * tableViewContract.ts — Unified Saved View normalizer/serializer (first-class `dashboard`)
 * & RFC 4180 CSV / JSON bulk import/export helpers.
 */
import type {
  TableDashboardConfig,
  TableField,
  TableFormConfig,
  TableRecord,
  TableSavedView,
  TableSchema,
  TableViewMode,
} from "../../lib/types";
import type { TableFilterGroup, TableGroupByConfig, TableSortRule } from "../workspace/workspaceData";
import {
  formatStrongCellValue,
  parseDateRangeValue,
  serializeDateRangeValue,
} from "./tableCellCodecs";
import {
  type ExtendedFieldMeta,
  isReadOnlyFieldKind,
  resolveExtendedFieldKind,
} from "./tableFieldTypes";

export interface ExtendedTableSavedView extends TableSavedView {
  kind?: TableViewMode;
  filter_group?: TableFilterGroup | null;
  sorts?: TableSortRule[];
  group_by?: TableGroupByConfig | null;
  frozen_columns?: string[];
  hidden_columns?: string[];
  hidden_fields?: string[];
  field_widths?: Record<string, number>;
  kanban_group_by?: string | null;
  calendar_date_field?: string | null;
  end_date_field?: string | null;
  cover_field?: string | null;
  hierarchy_enabled?: boolean;
  locked?: boolean;
  owner_user_id?: string | null;
  form_config?: TableFormConfig | null;
  dashboard_config?: TableDashboardConfig | null;
  dashboard?: Record<string, unknown>;
}

export function normalizeTableViewMode(raw: unknown): TableViewMode {
  if (
    raw === "grid" ||
    raw === "kanban" ||
    raw === "gallery" ||
    raw === "calendar" ||
    raw === "gantt" ||
    raw === "form" ||
    raw === "dashboard"
  ) {
    return raw;
  }
  return "grid";
}

function normalizeSavedSorts(raw: unknown): TableSortRule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: TableSortRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const field = typeof rec.field === "string" ? rec.field.trim() : "";
    if (!field) continue;
    const rawDir = typeof rec.dir === "string" ? rec.dir.toLowerCase() : "asc";
    out.push({ field, dir: rawDir === "desc" || rawDir === "descending" ? "desc" : "asc" });
  }
  return out;
}

function normalizeSavedGroupBy(raw: unknown): TableGroupByConfig | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? { field: trimmed, collapsed_groups: [] } : null;
  }
  if (typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    const field = typeof rec.field === "string" ? rec.field.trim() : "";
    if (!field) return null;
    const rawCollapsed = rec.collapsed_groups ?? rec.collapsedGroups;
    const collapsed_groups = Array.isArray(rawCollapsed)
      ? rawCollapsed.filter((g): g is string => typeof g === "string")
      : [];
    return { field, collapsed_groups };
  }
  return undefined;
}

function normalizeStringArray(raw: unknown): string[] | undefined {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : undefined;
}

export function normalizeSavedView(raw: unknown, fallbackIndex = 0): ExtendedTableSavedView | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name) return null;
  const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `sv-${fallbackIndex}`;
  const viewMode = normalizeTableViewMode(obj.viewMode ?? obj.kind);
  const filterField =
    typeof obj.filterField === "string"
      ? obj.filterField
      : typeof obj.filter_field === "string"
        ? obj.filter_field
        : "__all__";
  const filterValue =
    typeof obj.filterValue === "string"
      ? obj.filterValue
      : typeof obj.filter_value === "string"
        ? obj.filter_value
        : "";
  const searchQuery = typeof obj.searchQuery === "string" ? obj.searchQuery : "";
  const sortKey =
    typeof obj.sortKey === "string"
      ? obj.sortKey
      : typeof obj.sort_field === "string"
        ? obj.sort_field
        : null;
  const rawDir = obj.sortDirection ?? obj.sort_dir;
  const sortDirection: TableSavedView["sortDirection"] =
    rawDir === "ascending" || rawDir === "asc"
      ? "ascending"
      : rawDir === "descending" || rawDir === "desc"
        ? "descending"
        : null;
  const rawFilterGroup = obj.filter_group ?? obj.filterGroup;
  const filter_group =
    rawFilterGroup && typeof rawFilterGroup === "object"
      ? (rawFilterGroup as TableFilterGroup)
      : null;
  const sorts = normalizeSavedSorts(obj.sorts) ?? [];
  const group_by = normalizeSavedGroupBy(obj.group_by ?? obj.groupBy ?? obj.group_by_field) ?? null;
  const frozen_columns = normalizeStringArray(obj.frozen_columns ?? obj.frozenColumns);
  const hidden_columns = normalizeStringArray(obj.hidden_fields ?? obj.hidden_columns ?? obj.hiddenColumns);
  const kanban_group_by =
    typeof obj.kanban_group_by === "string"
      ? obj.kanban_group_by
      : typeof obj.group_by_field === "string"
        ? obj.group_by_field
        : undefined;
  const calendar_date_field =
    typeof obj.calendar_date_field === "string"
      ? obj.calendar_date_field
      : typeof obj.date_field === "string"
        ? obj.date_field
        : undefined;
  const end_date_field =
    typeof obj.end_date_field === "string" && obj.end_date_field.trim()
      ? obj.end_date_field.trim()
      : undefined;
  const cover_field =
    typeof obj.cover_field === "string" && obj.cover_field.trim()
      ? obj.cover_field.trim()
      : undefined;
  const hierarchy_enabled =
    typeof obj.hierarchy_enabled === "boolean" ? obj.hierarchy_enabled : undefined;
  const locked = typeof obj.locked === "boolean" ? obj.locked : undefined;
  const owner_user_id =
    typeof obj.owner_user_id === "string" && obj.owner_user_id.trim()
      ? obj.owner_user_id.trim()
      : undefined;
  const field_widths =
    obj.field_widths && typeof obj.field_widths === "object" && !Array.isArray(obj.field_widths)
      ? (obj.field_widths as Record<string, number>)
      : undefined;
  const form_config =
    obj.form_config && typeof obj.form_config === "object"
      ? (obj.form_config as TableFormConfig)
      : undefined;
  const dashboard_config =
    obj.dashboard_config && typeof obj.dashboard_config === "object"
      ? (obj.dashboard_config as TableDashboardConfig)
      : undefined;
  const dashboard =
    obj.dashboard && typeof obj.dashboard === "object"
      ? (obj.dashboard as Record<string, unknown>)
      : undefined;

  return {
    id,
    name,
    viewMode,
    kind: viewMode,
    filterField,
    filterValue,
    searchQuery,
    sortKey,
    sortDirection,
    filter_group,
    sorts,
    group_by,
    ...(frozen_columns !== undefined ? { frozen_columns } : {}),
    ...(hidden_columns !== undefined ? { hidden_columns, hidden_fields: hidden_columns } : {}),
    ...(field_widths !== undefined ? { field_widths } : {}),
    ...(kanban_group_by !== undefined ? { kanban_group_by } : {}),
    ...(calendar_date_field !== undefined ? { calendar_date_field } : {}),
    ...(end_date_field !== undefined ? { end_date_field } : {}),
    ...(cover_field !== undefined ? { cover_field } : {}),
    ...(hierarchy_enabled !== undefined ? { hierarchy_enabled } : {}),
    ...(locked !== undefined ? { locked } : {}),
    ...(owner_user_id !== undefined ? { owner_user_id } : {}),
    ...(form_config !== undefined ? { form_config } : {}),
    ...(dashboard_config !== undefined ? { dashboard_config } : {}),
    ...(dashboard !== undefined ? { dashboard } : {}),
  };
}

export function serializeSavedViewForServer(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const obj = raw as Record<string, unknown>;
  const viewMode = normalizeTableViewMode(obj.viewMode ?? obj.kind);
  const rawFilterGroup = obj.filter_group ?? obj.filterGroup;
  const filter_group =
    rawFilterGroup && typeof rawFilterGroup === "object" ? rawFilterGroup : undefined;
  const sorts = normalizeSavedSorts(obj.sorts);
  const group_by = normalizeSavedGroupBy(obj.group_by ?? obj.groupBy ?? obj.group_by_field);
  const frozen_columns = normalizeStringArray(obj.frozen_columns ?? obj.frozenColumns);
  const hidden_columns = normalizeStringArray(obj.hidden_fields ?? obj.hidden_columns ?? obj.hiddenColumns);

  const out: Record<string, unknown> = { ...obj, viewMode, kind: viewMode };
  if (filter_group !== undefined) out.filter_group = filter_group;
  else delete out.filter_group;
  delete out.filterGroup;
  if (sorts !== undefined) out.sorts = sorts;
  if (group_by !== undefined && group_by !== null) out.group_by = group_by;
  else if (group_by === null) delete out.group_by;
  delete out.groupBy;
  if (frozen_columns !== undefined) out.frozen_columns = frozen_columns;
  if (hidden_columns !== undefined) {
    out.hidden_columns = hidden_columns;
    out.hidden_fields = hidden_columns;
  }
  if (typeof obj.calendar_date_field === "string" && obj.calendar_date_field.trim()) {
    out.date_field = obj.calendar_date_field.trim();
  }
  if (typeof obj.end_date_field === "string" && obj.end_date_field.trim()) {
    out.end_date_field = obj.end_date_field.trim();
  }
  if (typeof obj.hierarchy_enabled === "boolean") out.hierarchy_enabled = obj.hierarchy_enabled;
  if (typeof obj.locked === "boolean") out.locked = obj.locked;
  if (typeof obj.owner_user_id === "string" && obj.owner_user_id.trim()) {
    out.owner_user_id = obj.owner_user_id.trim();
  } else if (obj.owner_user_id === null) {
    delete out.owner_user_id;
  }
  return out;
}

/* ── RFC 4180 CSV & JSON Bulk Import / Export ────────────────────────── */

export function parseCsvText(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export interface ParsedImportBatch {
  records: Record<string, unknown>[];
  matchedHeaders: string[];
  unmatchedHeaders: string[];
  error?: string;
}

function coerceImportedCellValue(
  field: TableField,
  rawValue: unknown,
  meta?: ExtendedFieldMeta | null,
): unknown {
  if (rawValue === null || rawValue === undefined) return null;
  const kind = resolveExtendedFieldKind(field, meta);
  if (isReadOnlyFieldKind(kind)) return undefined;
  if (typeof rawValue !== "string") return rawValue;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  if (kind === "number") {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  if (kind === "boolean") {
    const low = trimmed.toLowerCase();
    return low === "true" || low === "1" || low === "yes" || low === "是";
  }
  if (kind === "multi_select") {
    return trimmed.split(/[,，;]/).map((s) => s.trim()).filter(Boolean);
  }
  if (kind === "date_range") return serializeDateRangeValue(parseDateRangeValue(trimmed));
  return trimmed;
}

export function parseImportPayload(
  rawText: string,
  fields: readonly TableField[],
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>,
  maxRows = 500,
): ParsedImportBatch {
  const trimmed = rawText.trim();
  if (!trimmed) return { records: [], matchedHeaders: [], unmatchedHeaders: [] };

  const byKey = new Map<string, TableField>();
  const byName = new Map<string, TableField>();
  for (const f of fields) {
    byKey.set(f.key.toLowerCase(), f);
    byName.set(f.name.trim().toLowerCase(), f);
  }
  const resolveField = (h: string): TableField | null => {
    const norm = h.trim().toLowerCase();
    return byKey.get(norm) ?? byName.get(norm) ?? null;
  };

  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) {
        return { records: [], matchedHeaders: [], unmatchedHeaders: [], error: "JSON must be an array of objects" };
      }
      if (parsed.length > maxRows) {
        return { records: [], matchedHeaders: [], unmatchedHeaders: [], error: `Batch exceeds maximum of ${maxRows} rows (${parsed.length})` };
      }
      const matched = new Set<string>();
      const unmatched = new Set<string>();
      const out: Record<string, unknown>[] = [];
      for (const row of parsed) {
        if (!row || typeof row !== "object" || Array.isArray(row)) continue;
        const mapped: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
          const field = resolveField(k);
          if (!field) {
            unmatched.add(k);
            continue;
          }
          matched.add(field.key);
          const coerced = coerceImportedCellValue(field, v, fieldMetaByKey?.[field.key]);
          if (coerced !== undefined) mapped[field.key] = coerced;
        }
        if (Object.keys(mapped).length > 0) out.push(mapped);
      }
      return { records: out, matchedHeaders: [...matched], unmatchedHeaders: [...unmatched] };
    } catch (err) {
      return {
        records: [],
        matchedHeaders: [],
        unmatchedHeaders: [],
        error: err instanceof Error ? err.message : "Invalid JSON",
      };
    }
  }

  const matrix = parseCsvText(trimmed);
  if (matrix.length < 2) {
    return { records: [], matchedHeaders: [], unmatchedHeaders: [], error: "CSV requires a header row and at least one data row" };
  }
  const headers = matrix[0] ?? [];
  const dataRows = matrix.slice(1);
  if (dataRows.length > maxRows) {
    return { records: [], matchedHeaders: [], unmatchedHeaders: [], error: `CSV exceeds maximum of ${maxRows} rows (${dataRows.length})` };
  }
  const headerFields: Array<TableField | null> = [];
  const matched: string[] = [];
  const unmatched: string[] = [];
  for (const h of headers) {
    const f = resolveField(h);
    headerFields.push(f);
    if (f) matched.push(f.key);
    else if (h.trim()) unmatched.push(h.trim());
  }
  const out: Record<string, unknown>[] = [];
  for (const row of dataRows) {
    const mapped: Record<string, unknown> = {};
    for (let c = 0; c < headerFields.length; c += 1) {
      const f = headerFields[c];
      if (!f) continue;
      const coerced = coerceImportedCellValue(f, row[c] ?? "", fieldMetaByKey?.[f.key]);
      if (coerced !== undefined) mapped[f.key] = coerced;
    }
    if (Object.keys(mapped).length > 0) out.push(mapped);
  }
  return { records: out, matchedHeaders: matched, unmatchedHeaders: unmatched };
}

export function recordsToCsv(
  table: TableSchema,
  records: readonly TableRecord[],
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>,
): string {
  const esc = (val: string) => (/[",\r\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val);
  const header = table.fields.map((f) => esc(f.name)).join(",");
  const lines = records.map((rec) =>
    table.fields
      .map((f) => esc(formatStrongCellValue(f, rec.cells[f.key], { meta: fieldMetaByKey?.[f.key] })))
      .join(","),
  );
  return [header, ...lines].join("\r\n");
}
