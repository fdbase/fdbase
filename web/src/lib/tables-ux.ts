import type { BatchDiffCell, CellSource, TableField, TableRecord } from "../types";

export type AnomalyLevel = "none" | "warning" | "critical";
export type AnomalyFilterMode = "all" | "anomalies" | "critical" | "warning";

export interface CellAnomalyInfo {
  level: AnomalyLevel;
  isAnomaly: boolean;
  reason?: string;
}

export interface NormalizedBBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
}

export interface IMEKeyDownLike {
  key: string;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

export interface DiffRowLike<TCell extends BatchDiffCell & { isException: boolean }> {
  key: string;
  recordId?: string;
  rowLabel: string;
  action: string;
  cells: TCell[];
}

const CRITICAL_FLAGS = new Set([
  "error",
  "critical",
  "low_margin",
  "blocked",
  "mismatch",
  "rejected",
  "high_risk",
]);

const OK_FLAGS = new Set(["ok", "verified", "clean", "passed"]);

export function getRecordFieldValue(record: TableRecord, field: TableField): unknown {
  if (field.type === "auto_number") return record.auto_number;
  if (field.type === "formula" || field.type === "rollup" || field.type === "lookup") {
    if (record.computed && field.field_key in record.computed) {
      return record.computed[field.field_key];
    }
  }
  return record.data?.[field.field_key];
}

function getConfiguredMinThreshold(field: TableField): number | null {
  const opts = field.options;
  if (!opts) return null;
  const raw = opts.min_threshold ?? opts.min_margin_pct;
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

function isMarginNamedField(field: TableField): boolean {
  const keyLower = field.field_key.toLowerCase();
  return keyLower.includes("margin") || field.name.includes("毛利");
}

export function isLowMarginValue(field: TableField, value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  const customMin = getConfiguredMinThreshold(field);
  const isMargin = isMarginNamedField(field);
  if (customMin === null && !isMargin) return false;
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return false;
  // Handle both decimal (0.12 = 12%) and whole-number (12 = 12%) representations for margin/percent fields
  const usePctScale = field.type === "percent" || isMargin;
  const comparable = usePctScale && num > -1 && num < 1 && num !== 0 ? num * 100 : num;
  const threshold = customMin ?? 15;
  return comparable < threshold;
}

/**
 * Classifies a table cell into traffic-light anomaly tiers:
 * - "critical" (red): explicit anomaly flag, critical flag, low margin (<15% or configured min_threshold), or confidence < 0.75
 * - "warning" (amber): non-ok flag, 0.75 <= confidence < 0.85, or attached warning reason
 * - "none": clean
 */
export function classifyCellAnomaly(
  field: TableField,
  value: unknown,
  source?: CellSource,
  locale?: "zh-CN" | "en",
): CellAnomalyInfo {
  const flagLower = source?.flag?.trim().toLowerCase();

  if (source?.anomaly) {
    return { level: "critical", isAnomaly: true, reason: source.reason };
  }
  if (flagLower && CRITICAL_FLAGS.has(flagLower)) {
    return { level: "critical", isAnomaly: true, reason: source?.reason || source?.flag };
  }
  if (isLowMarginValue(field, value)) {
    const customMin = getConfiguredMinThreshold(field);
    const defaultReason =
      customMin !== null
        ? locale === "zh-CN"
          ? `数值低于 ${customMin} 阈值`
          : `Value below ${customMin} threshold`
        : locale === "zh-CN"
          ? "毛利率低于 15% 安全阈值"
          : "Margin below 15% threshold";
    return {
      level: "critical",
      isAnomaly: true,
      reason: source?.reason || defaultReason,
    };
  }
  if (typeof source?.confidence === "number" && Number.isFinite(source.confidence)) {
    if (source.confidence < 0.75) {
      return { level: "critical", isAnomaly: true, reason: source.reason };
    }
    if (source.confidence < 0.85) {
      return { level: "warning", isAnomaly: true, reason: source.reason };
    }
  }
  if (flagLower && !OK_FLAGS.has(flagLower)) {
    return { level: "warning", isAnomaly: true, reason: source?.reason || source?.flag };
  }
  if (source?.reason && source.reason.trim().length > 0) {
    return { level: "warning", isAnomaly: true, reason: source.reason.trim() };
  }
  return { level: "none", isAnomaly: false };
}

export function isCellAnomaly(field: TableField, value: unknown, source?: CellSource): boolean {
  return classifyCellAnomaly(field, value, source).isAnomaly;
}

export function getRowAnomalyLevel(
  record: TableRecord,
  fields: ReadonlyArray<TableField>,
): AnomalyLevel {
  let highest: AnomalyLevel = "none";
  for (const field of fields) {
    const val = getRecordFieldValue(record, field);
    const src = record.cell_sources?.[field.field_key];
    const info = classifyCellAnomaly(field, val, src);
    if (info.level === "critical") return "critical";
    if (info.level === "warning") highest = "warning";
  }
  return highest;
}

export function countRecordAnomalies(
  records: ReadonlyArray<TableRecord>,
  fields: ReadonlyArray<TableField>,
): { criticalRows: number; warningRows: number; anomalyRows: number; anomalyCells: number } {
  let criticalRows = 0;
  let warningRows = 0;
  let anomalyCells = 0;

  for (const record of records) {
    let rowLevel: AnomalyLevel = "none";
    for (const field of fields) {
      const val = getRecordFieldValue(record, field);
      const src = record.cell_sources?.[field.field_key];
      const info = classifyCellAnomaly(field, val, src);
      if (info.isAnomaly) anomalyCells += 1;
      if (info.level === "critical") {
        rowLevel = "critical";
      } else if (info.level === "warning" && rowLevel === "none") {
        rowLevel = "warning";
      }
    }
    if (rowLevel === "critical") criticalRows += 1;
    else if (rowLevel === "warning") warningRows += 1;
  }

  return {
    criticalRows,
    warningRows,
    anomalyRows: criticalRows + warningRows,
    anomalyCells,
  };
}

export function filterRecordsForReview(
  records: ReadonlyArray<TableRecord>,
  fields: ReadonlyArray<TableField>,
  options: {
    searchQuery?: string;
    anomalyFilter?: AnomalyFilterMode;
    onlyAnomalies?: boolean;
  } = {},
): TableRecord[] {
  const mode: AnomalyFilterMode =
    options.anomalyFilter ?? (options.onlyAnomalies ? "anomalies" : "all");
  const q = (options.searchQuery ?? "").trim().toLowerCase();

  return records.filter((rec) => {
    if (mode !== "all") {
      const level = getRowAnomalyLevel(rec, fields);
      if (mode === "anomalies" && level === "none") return false;
      if (mode === "critical" && level !== "critical") return false;
      if (mode === "warning" && level !== "warning") return false;
    }

    if (!q) return true;
    if (String(rec.auto_number).includes(q)) return true;
    for (const field of fields) {
      const val = getRecordFieldValue(rec, field);
      if (val !== null && val !== undefined && String(val).toLowerCase().includes(q)) {
        return true;
      }
    }
    return false;
  });
}

export function filterDiffRowsForReview<
  TCell extends BatchDiffCell & { isException: boolean },
  TRow extends DiffRowLike<TCell>,
>(rows: ReadonlyArray<TRow>, onlyAnomalies: boolean): TRow[] {
  if (!onlyAnomalies) return [...rows];
  const out: TRow[] = [];
  for (const row of rows) {
    const filteredCells = row.cells.filter((cell) => cell.isException);
    if (filteredCells.length > 0) {
      out.push({ ...row, cells: filteredCells });
    }
  }
  return out;
}

/**
 * Clamps a numeric coordinate strictly into the normalized [0, 1] unit interval.
 */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Normalizes and clamps a raw [x0, y0, x1, y1] bounding box into [0, 1] space,
 * sorting inverted axes and deriving percentage coordinates for overlay rendering.
 */
export function normalizeBBox(raw?: ReadonlyArray<number> | null): NormalizedBBox | null {
  if (!raw || raw.length < 4) return null;
  const r0 = raw[0];
  const r1 = raw[1];
  const r2 = raw[2];
  const r3 = raw[3];
  if (
    typeof r0 !== "number" ||
    typeof r1 !== "number" ||
    typeof r2 !== "number" ||
    typeof r3 !== "number" ||
    !Number.isFinite(r0) ||
    !Number.isFinite(r1) ||
    !Number.isFinite(r2) ||
    !Number.isFinite(r3)
  ) {
    return null;
  }

  const cx0 = clamp01(r0);
  const cy0 = clamp01(r1);
  const cx1 = clamp01(r2);
  const cy1 = clamp01(r3);

  const x0 = Math.min(cx0, cx1);
  const y0 = Math.min(cy0, cy1);
  const x1 = Math.max(cx0, cx1);
  const y1 = Math.max(cy0, cy1);

  return {
    x0,
    y0,
    x1,
    y1,
    leftPct: Number((x0 * 100).toFixed(4)),
    topPct: Number((y0 * 100).toFixed(4)),
    widthPct: Number(((x1 - x0) * 100).toFixed(4)),
    heightPct: Number(((y1 - y0) * 100).toFixed(4)),
  };
}

export const IME_COMPOSITION_END_GUARD_MS = 50;

/**
 * Native Chinese/CJK IME composition guard.
 * Returns true whenever an active composition session is in progress (or ended within
 * Safari's same-tick post-compositionend window) so pressing Enter to confirm candidate
 * characters never commits or swallows text.
 */
export function shouldIgnoreEnterForIME(
  event: IMEKeyDownLike,
  isComposingRefValue: boolean,
  lastCompositionEndAt = 0,
  now = Date.now(),
): boolean {
  if (isComposingRefValue) return true;
  if (event.isComposing === true) return true;
  if (event.nativeEvent?.isComposing === true) return true;
  if (event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return true;
  if (lastCompositionEndAt > 0 && now - lastCompositionEndAt < IME_COMPOSITION_END_GUARD_MS) {
    return true;
  }
  return false;
}

export function resolveInlineEditKeyAction(
  event: IMEKeyDownLike,
  isComposingRefValue: boolean,
  lastCompositionEndAt = 0,
  now = Date.now(),
): "commit" | "cancel" | "ignore" {
  if (shouldIgnoreEnterForIME(event, isComposingRefValue, lastCompositionEndAt, now)) {
    return "ignore";
  }
  if (event.key === "Enter") return "commit";
  if (event.key === "Escape") return "cancel";
  return "ignore";
}

const FIELD_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const TABLE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export function isValidFieldKey(key: string): boolean {
  return FIELD_KEY_RE.test(key.trim());
}

export function isValidTableSlug(slug: string): boolean {
  return TABLE_SLUG_RE.test(slug.trim());
}

export function deriveIdentifierFromName(name: string, kind: "slug" | "field_key"): string {
  const sep = kind === "slug" ? "-" : "_";
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, sep)
    .replace(new RegExp(`^${sep}+|${sep}+$`, "g"), "");
  if (!cleaned) return "";
  if (kind === "field_key") {
    const prefixed = /^[0-9]/.test(cleaned) ? `f_${cleaned}` : cleaned;
    return prefixed.slice(0, 63);
  }
  return cleaned.slice(0, 63);
}

function escapeCsvCell(raw: string): string {
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

/**
 * Serializes a subset of table records into RFC 4180 CSV with UTF-8 BOM.
 */
export function buildCsvFromRecords(
  fields: ReadonlyArray<TableField>,
  records: ReadonlyArray<TableRecord>,
): string {
  const headerRow = ["#", ...fields.map((f) => escapeCsvCell(f.field_key))].join(",");
  const lines = [headerRow];
  for (const rec of records) {
    const cols = [String(rec.auto_number)];
    for (const f of fields) {
      const val = getRecordFieldValue(rec, f);
      let text = "";
      if (val === null || val === undefined) {
        text = "";
      } else if (Array.isArray(val)) {
        text = val.map((item) => String(item ?? "")).join(", ");
      } else if (typeof val === "object" && "amount" in (val as Record<string, unknown>)) {
        const obj = val as { amount?: unknown; currency?: unknown };
        const cur =
          typeof obj.currency === "string" && obj.currency ? `${obj.currency.toUpperCase()} ` : "";
        text = `${cur}${obj.amount ?? ""}`.trim();
      } else if (typeof val === "object") {
        text = JSON.stringify(val);
      } else {
        text = String(val);
      }
      cols.push(escapeCsvCell(text));
    }
    lines.push(cols.join(","));
  }
  return `\ufeff${lines.join("\r\n")}`;
}

export function resolveSourceRelPath(source?: CellSource | null): string | null {
  if (!source) return null;
  if (source.rel_path) return source.rel_path.replace(/^\/+/, "");
  if (source.path) return source.path.replace(/^\/+/, "");
  if (source.source_uri) {
    const clean = source.source_uri.split("#")[0];
    const marker = "/file/";
    const idx = clean.indexOf(marker);
    if (idx >= 0) {
      try {
        return decodeURIComponent(clean.slice(idx + marker.length)).replace(/^\/+/, "");
      } catch {
        return clean.slice(idx + marker.length).replace(/^\/+/, "");
      }
    }
  }
  return null;
}

const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function extractSourceTitle(source?: CellSource | null): string {
  if (!source) return "";
  const explicitTitle =
    source.title ?? ((source as Record<string, unknown>).source_title as string | undefined);
  if (explicitTitle && explicitTitle.trim() && !BARE_UUID_RE.test(explicitTitle.trim())) {
    return explicitTitle.trim();
  }
  const rel = resolveSourceRelPath(source);
  if (rel) {
    const parts = rel.split("/");
    const base = parts[parts.length - 1] || rel;
    if (!BARE_UUID_RE.test(base)) return base;
  }
  if (
    source.source_uri &&
    source.source_uri.trim() &&
    !BARE_UUID_RE.test(source.source_uri.trim())
  ) {
    return source.source_uri.trim();
  }
  if (source.file_id && source.file_id.trim() && !BARE_UUID_RE.test(source.file_id.trim())) {
    return source.file_id.trim();
  }
  return "";
}

export function hasSourceAnchor(source?: CellSource | null): boolean {
  if (!source) return false;
  return Boolean(
    resolveSourceRelPath(source) ||
    source.file_id ||
    source.source_uri ||
    source.page ||
    source.sheet ||
    source.snippet ||
    source.excerpt ||
    (source.bbox && source.bbox.length >= 4),
  );
}

// --- 100x Multi-dimensional Grid / View Config / Clipboard / Summary Helpers ---

export type TableRowDensity = "compact" | "default" | "spacious";

export const TABLE_ROW_HEIGHT_BY_DENSITY: Record<TableRowDensity, number> = {
  compact: 38,
  default: 48,
  spacious: 72,
};

export type ColumnSummaryFn =
  | "none"
  | "count"
  | "non_empty"
  | "empty"
  | "percent_filled"
  | "sum"
  | "avg"
  | "min"
  | "max";

export type FilterOperator =
  | "eq"
  | "neq"
  | "contains"
  | "not_contains"
  | "starts_with"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "is_empty"
  | "is_not_empty";

export interface TableFilterRule {
  id: string;
  field: string;
  op: FilterOperator;
  value: string;
}

export interface TableSortRule {
  field: string;
  dir: "asc" | "desc";
}

export interface KanbanViewConfig {
  group_field?: string;
  title_field?: string;
  card_fields?: string[];
  summary_field?: string;
  summary_fn?: "sum" | "avg" | "count" | "none";
  hide_empty?: boolean;
  collapsed_lanes?: string[];
}

export interface CalendarViewConfig {
  date_field?: string;
  end_date_field?: string;
  title_field?: string;
  color_field?: string;
  sub_view?: "month" | "week" | "agenda";
  week_starts_on?: 0 | 1;
}

export type ConditionalFormatTone = "danger" | "warning" | "success" | "info" | "accent";

export interface ConditionalFormatRule {
  id: string;
  field: string;
  op: FilterOperator;
  value: string;
  scope: "cell" | "row";
  tone: ConditionalFormatTone;
}

export interface GalleryViewConfig {
  cover_field?: string;
  cover_fit?: "cover" | "contain";
  title_field?: string;
  card_fields?: string[];
}

export type GanttZoomScale = "day" | "week" | "month";

export interface GanttViewConfig {
  start_date_field?: string;
  end_date_field?: string;
  title_field?: string;
  color_field?: string;
  zoom?: GanttZoomScale;
}

export type DashboardChartKind = "bar" | "hbar" | "donut";
export type DashboardMetricFn = "count" | "sum" | "avg" | "min" | "max";

export interface DashboardViewConfig {
  group_by?: string;
  metric?: DashboardMetricFn;
  metric_field?: string;
  chart_kind?: DashboardChartKind;
}

export interface NormalizedTableViewConfig {
  filters: TableFilterRule[];
  filter_conjunction: "and" | "or";
  sorts: TableSortRule[];
  group_by?: string;
  conditional_rules?: ConditionalFormatRule[];
  show_summaries?: boolean;
  anomaly_filter: AnomalyFilterMode;
  hidden_fields: string[];
  field_order: string[];
  column_widths: Record<string, number>;
  row_density: TableRowDensity;
  freeze_primary: boolean;
  summaries: Record<string, ColumnSummaryFn>;
  kanban: KanbanViewConfig;
  calendar: CalendarViewConfig;
  gallery?: GalleryViewConfig;
  gantt?: GanttViewConfig;
  dashboard?: DashboardViewConfig;
  form?: Record<string, unknown>;
}

export function createDefaultViewConfig(): NormalizedTableViewConfig {
  return {
    filters: [],
    filter_conjunction: "and",
    sorts: [],
    anomaly_filter: "all",
    hidden_fields: [],
    field_order: [],
    column_widths: {},
    row_density: "default",
    freeze_primary: true,
    summaries: {},
    kanban: {},
    calendar: {},
  };
}

export function parseTableViewConfig(
  raw?: Record<string, unknown> | null,
): NormalizedTableViewConfig {
  const base = createDefaultViewConfig();
  if (!raw || typeof raw !== "object") return base;

  const filterConj = raw.filter_conjunction === "or" ? "or" : "and";
  const rawFilters = Array.isArray(raw.filters) ? raw.filters : [];
  const filters: TableFilterRule[] = [];
  rawFilters.forEach((item, idx) => {
    if (!item || typeof item !== "object") return;
    const obj = item as { id?: unknown; field?: unknown; op?: unknown; value?: unknown };
    const field = typeof obj.field === "string" ? obj.field.trim() : "";
    const op = typeof obj.op === "string" ? obj.op.trim() : "contains";
    if (!field) return;
    const normalizedOp = (op === "not_empty" ? "is_not_empty" : op) as FilterOperator;
    filters.push({
      id: typeof obj.id === "string" && obj.id ? obj.id : `flt-${idx}-${field}`,
      field,
      op: normalizedOp,
      value: obj.value === null || obj.value === undefined ? "" : String(obj.value),
    });
  });

  const sorts: TableSortRule[] = [];
  if (Array.isArray(raw.sorts)) {
    for (const s of raw.sorts) {
      if (!s || typeof s !== "object") continue;
      const obj = s as { field?: unknown; fieldKey?: unknown; dir?: unknown; desc?: unknown };
      const field =
        typeof obj.field === "string"
          ? obj.field
          : typeof obj.fieldKey === "string"
            ? obj.fieldKey
            : "";
      if (!field) continue;
      const dir: "asc" | "desc" = obj.dir === "desc" || obj.desc === true ? "desc" : "asc";
      sorts.push({ field, dir });
    }
  } else if (raw.sort && typeof raw.sort === "object" && !Array.isArray(raw.sort)) {
    const obj = raw.sort as { field?: unknown; fieldKey?: unknown; dir?: unknown; desc?: unknown };
    const field =
      typeof obj.fieldKey === "string"
        ? obj.fieldKey
        : typeof obj.field === "string"
          ? obj.field
          : "";
    if (field) {
      sorts.push({
        field,
        dir: obj.dir === "desc" || obj.desc === true ? "desc" : "asc",
      });
    }
  }

  const anomalyFilter: AnomalyFilterMode =
    raw.anomaly_filter === "anomalies" ||
    raw.anomaly_filter === "critical" ||
    raw.anomaly_filter === "warning"
      ? raw.anomaly_filter
      : "all";

  const hidden_fields = Array.isArray(raw.hidden_fields)
    ? raw.hidden_fields.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];

  const field_order = Array.isArray(raw.field_order)
    ? raw.field_order.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];

  const column_widths: Record<string, number> = {};
  if (
    raw.column_widths &&
    typeof raw.column_widths === "object" &&
    !Array.isArray(raw.column_widths)
  ) {
    for (const [k, v] of Object.entries(raw.column_widths as Record<string, unknown>)) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 80 && n <= 800) {
        column_widths[k] = Math.round(n);
      }
    }
  }

  const row_density: TableRowDensity =
    raw.row_density === "compact" || raw.row_density === "spacious" ? raw.row_density : "default";

  const freeze_primary = raw.freeze_primary === false ? false : true;

  const summaries: Record<string, ColumnSummaryFn> = {};
  if (raw.summaries && typeof raw.summaries === "object" && !Array.isArray(raw.summaries)) {
    for (const [k, v] of Object.entries(raw.summaries as Record<string, unknown>)) {
      if (typeof v === "string") {
        summaries[k] = v as ColumnSummaryFn;
      }
    }
  }

  const rawKanban =
    raw.kanban && typeof raw.kanban === "object" && !Array.isArray(raw.kanban)
      ? (raw.kanban as Record<string, unknown>)
      : {};
  const kanbanCardFields = Array.isArray(rawKanban.card_fields)
    ? rawKanban.card_fields.filter((x): x is string => typeof x === "string")
    : Array.isArray(raw.kanban_card_fields)
      ? raw.kanban_card_fields.filter((x): x is string => typeof x === "string")
      : undefined;
  const kanbanSummaryField =
    typeof rawKanban.summary_field === "string"
      ? rawKanban.summary_field
      : typeof raw.kanban_summary_field === "string"
        ? raw.kanban_summary_field
        : undefined;
  const kanbanGroupField =
    typeof rawKanban.group_field === "string"
      ? rawKanban.group_field
      : typeof raw.group_by === "string"
        ? raw.group_by
        : undefined;

  const kanban: KanbanViewConfig = {
    ...(kanbanGroupField ? { group_field: kanbanGroupField } : {}),
    ...(typeof rawKanban.title_field === "string" && rawKanban.title_field
      ? { title_field: rawKanban.title_field }
      : {}),
    ...(kanbanCardFields ? { card_fields: kanbanCardFields } : {}),
    ...(kanbanSummaryField !== undefined ? { summary_field: kanbanSummaryField } : {}),
    ...(rawKanban.summary_fn === "sum" ||
    rawKanban.summary_fn === "avg" ||
    rawKanban.summary_fn === "count" ||
    rawKanban.summary_fn === "none"
      ? { summary_fn: rawKanban.summary_fn }
      : {}),
    ...(typeof rawKanban.hide_empty === "boolean" ? { hide_empty: rawKanban.hide_empty } : {}),
    ...(Array.isArray(rawKanban.collapsed_lanes)
      ? {
          collapsed_lanes: rawKanban.collapsed_lanes.filter(
            (x): x is string => typeof x === "string",
          ),
        }
      : {}),
  };

  const rawCalendar =
    raw.calendar && typeof raw.calendar === "object" && !Array.isArray(raw.calendar)
      ? (raw.calendar as Record<string, unknown>)
      : {};
  const calendar: CalendarViewConfig = {
    ...(typeof rawCalendar.date_field === "string" && rawCalendar.date_field
      ? { date_field: rawCalendar.date_field }
      : {}),
    ...(typeof rawCalendar.end_date_field === "string" && rawCalendar.end_date_field
      ? { end_date_field: rawCalendar.end_date_field }
      : {}),
    ...(typeof rawCalendar.title_field === "string" && rawCalendar.title_field
      ? { title_field: rawCalendar.title_field }
      : {}),
    ...(typeof rawCalendar.color_field === "string" && rawCalendar.color_field
      ? { color_field: rawCalendar.color_field }
      : {}),
    ...(rawCalendar.sub_view === "month" ||
    rawCalendar.sub_view === "week" ||
    rawCalendar.sub_view === "agenda"
      ? { sub_view: rawCalendar.sub_view }
      : {}),
    ...(rawCalendar.week_starts_on === 0 || rawCalendar.week_starts_on === 1
      ? { week_starts_on: rawCalendar.week_starts_on }
      : {}),
  };

  const conditional_rules: ConditionalFormatRule[] = [];
  if (Array.isArray(raw.conditional_rules)) {
    raw.conditional_rules.forEach((item, idx) => {
      if (!item || typeof item !== "object") return;
      const obj = item as Record<string, unknown>;
      const field = typeof obj.field === "string" ? obj.field.trim() : "";
      if (!field) return;
      const op = (
        typeof obj.op === "string" && obj.op.trim() ? obj.op.trim() : "eq"
      ) as FilterOperator;
      const scope = obj.scope === "row" ? "row" : "cell";
      const rawTone = obj.tone;
      const tone: ConditionalFormatTone =
        rawTone === "danger" ||
        rawTone === "warning" ||
        rawTone === "success" ||
        rawTone === "info" ||
        rawTone === "accent"
          ? rawTone
          : "warning";
      conditional_rules.push({
        id: typeof obj.id === "string" && obj.id ? obj.id : `cf-${idx}-${field}`,
        field,
        op,
        value: obj.value === null || obj.value === undefined ? "" : String(obj.value),
        scope,
        tone,
      });
    });
  }

  const rawGallery =
    raw.gallery && typeof raw.gallery === "object" && !Array.isArray(raw.gallery)
      ? (raw.gallery as Record<string, unknown>)
      : null;
  const gallery: GalleryViewConfig | undefined = rawGallery
    ? {
        ...(typeof rawGallery.cover_field === "string" && rawGallery.cover_field
          ? { cover_field: rawGallery.cover_field }
          : {}),
        ...(rawGallery.cover_fit === "cover" || rawGallery.cover_fit === "contain"
          ? { cover_fit: rawGallery.cover_fit }
          : {}),
        ...(typeof rawGallery.title_field === "string" && rawGallery.title_field
          ? { title_field: rawGallery.title_field }
          : {}),
        ...(Array.isArray(rawGallery.card_fields)
          ? {
              card_fields: rawGallery.card_fields.filter(
                (x): x is string => typeof x === "string" && x.trim().length > 0,
              ),
            }
          : {}),
      }
    : undefined;

  const rawGantt =
    raw.gantt && typeof raw.gantt === "object" && !Array.isArray(raw.gantt)
      ? (raw.gantt as Record<string, unknown>)
      : null;
  const gantt: GanttViewConfig | undefined = rawGantt
    ? {
        ...(typeof rawGantt.start_date_field === "string" && rawGantt.start_date_field
          ? { start_date_field: rawGantt.start_date_field }
          : {}),
        ...(typeof rawGantt.end_date_field === "string" && rawGantt.end_date_field
          ? { end_date_field: rawGantt.end_date_field }
          : {}),
        ...(typeof rawGantt.title_field === "string" && rawGantt.title_field
          ? { title_field: rawGantt.title_field }
          : {}),
        ...(typeof rawGantt.color_field === "string" && rawGantt.color_field
          ? { color_field: rawGantt.color_field }
          : {}),
        ...(rawGantt.zoom === "day" || rawGantt.zoom === "week" || rawGantt.zoom === "month"
          ? { zoom: rawGantt.zoom }
          : {}),
      }
    : undefined;

  const rawDashboard =
    raw.dashboard && typeof raw.dashboard === "object" && !Array.isArray(raw.dashboard)
      ? (raw.dashboard as Record<string, unknown>)
      : null;
  const dashboard: DashboardViewConfig | undefined = rawDashboard
    ? {
        ...(typeof rawDashboard.group_by === "string" && rawDashboard.group_by
          ? { group_by: rawDashboard.group_by }
          : {}),
        ...(rawDashboard.metric === "count" ||
        rawDashboard.metric === "sum" ||
        rawDashboard.metric === "avg" ||
        rawDashboard.metric === "min" ||
        rawDashboard.metric === "max"
          ? { metric: rawDashboard.metric }
          : {}),
        ...(typeof rawDashboard.metric_field === "string" && rawDashboard.metric_field
          ? { metric_field: rawDashboard.metric_field }
          : {}),
        ...(rawDashboard.chart_kind === "bar" ||
        rawDashboard.chart_kind === "hbar" ||
        rawDashboard.chart_kind === "donut"
          ? { chart_kind: rawDashboard.chart_kind }
          : {}),
      }
    : undefined;

  return {
    filters,
    filter_conjunction: filterConj,
    sorts,
    group_by: typeof raw.group_by === "string" && raw.group_by ? raw.group_by : undefined,
    ...(conditional_rules.length > 0 ? { conditional_rules } : {}),
    ...(typeof raw.show_summaries === "boolean" ? { show_summaries: raw.show_summaries } : {}),
    anomaly_filter: anomalyFilter,
    hidden_fields,
    field_order,
    column_widths,
    row_density,
    freeze_primary,
    summaries,
    kanban,
    calendar,
    ...(gallery && Object.keys(gallery).length > 0 ? { gallery } : {}),
    ...(gantt && Object.keys(gantt).length > 0 ? { gantt } : {}),
    ...(dashboard && Object.keys(dashboard).length > 0 ? { dashboard } : {}),
    ...(raw.form && typeof raw.form === "object" && !Array.isArray(raw.form)
      ? { form: raw.form as Record<string, unknown> }
      : {}),
  };
}

export function serializeTableViewConfig(cfg: NormalizedTableViewConfig): Record<string, unknown> {
  const calendarEntries = Object.entries(cfg.calendar).filter(([, v]) => v !== undefined);
  const galleryEntries = cfg.gallery
    ? Object.entries(cfg.gallery).filter(([, v]) => v !== undefined)
    : [];
  const ganttEntries = cfg.gantt
    ? Object.entries(cfg.gantt).filter(([, v]) => v !== undefined)
    : [];
  const dashboardEntries = cfg.dashboard
    ? Object.entries(cfg.dashboard).filter(([, v]) => v !== undefined)
    : [];
  return {
    filters: cfg.filters.map(({ field, op, value }) => ({ field, op, value })),
    filter_conjunction: cfg.filter_conjunction,
    sorts: cfg.sorts,
    ...(cfg.group_by ? { group_by: cfg.group_by } : {}),
    ...(cfg.conditional_rules && cfg.conditional_rules.length > 0
      ? {
          conditional_rules: cfg.conditional_rules.map(({ field, op, value, scope, tone }) => ({
            field,
            op,
            value,
            scope,
            tone,
          })),
        }
      : {}),
    ...(typeof cfg.show_summaries === "boolean" ? { show_summaries: cfg.show_summaries } : {}),
    anomaly_filter: cfg.anomaly_filter,
    hidden_fields: cfg.hidden_fields,
    field_order: cfg.field_order,
    column_widths: cfg.column_widths,
    row_density: cfg.row_density,
    freeze_primary: cfg.freeze_primary,
    summaries: cfg.summaries,
    kanban: cfg.kanban,
    ...(calendarEntries.length > 0 ? { calendar: Object.fromEntries(calendarEntries) } : {}),
    ...(galleryEntries.length > 0 ? { gallery: Object.fromEntries(galleryEntries) } : {}),
    ...(ganttEntries.length > 0 ? { gantt: Object.fromEntries(ganttEntries) } : {}),
    ...(dashboardEntries.length > 0 ? { dashboard: Object.fromEntries(dashboardEntries) } : {}),
    ...(cfg.kanban.card_fields ? { kanban_card_fields: cfg.kanban.card_fields } : {}),
    ...(cfg.kanban.summary_field ? { kanban_summary_field: cfg.kanban.summary_field } : {}),
    ...(cfg.form ? { form: cfg.form } : {}),
  };
}

export function isViewConfigDirty(
  savedRaw: Record<string, unknown> | undefined,
  current: NormalizedTableViewConfig,
): boolean {
  const a = serializeTableViewConfig(parseTableViewConfig(savedRaw));
  const b = serializeTableViewConfig(current);
  return JSON.stringify(a) !== JSON.stringify(b);
}

export function applyFieldVisibilityAndOrder(
  fields: ReadonlyArray<TableField>,
  fieldOrder: ReadonlyArray<string>,
  hiddenFields: ReadonlyArray<string>,
): { orderedAll: TableField[]; visible: TableField[] } {
  const orderIdx = new Map<string, number>();
  fieldOrder.forEach((key, idx) => orderIdx.set(key, idx));
  const orderedAll = [...fields].sort((a, b) => {
    const ia = orderIdx.has(a.field_key) ? orderIdx.get(a.field_key)! : Number.MAX_SAFE_INTEGER;
    const ib = orderIdx.has(b.field_key) ? orderIdx.get(b.field_key)! : Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    const pa = typeof a.position === "number" ? a.position : Number.MAX_SAFE_INTEGER;
    const pb = typeof b.position === "number" ? b.position : Number.MAX_SAFE_INTEGER;
    return pa - pb;
  });
  const hiddenSet = new Set(hiddenFields);
  const visible = orderedAll.filter((f) => !hiddenSet.has(f.field_key));
  return {
    orderedAll,
    visible: visible.length > 0 ? visible : orderedAll.slice(0, 1),
  };
}

export function filterOpNeedsValue(op: string): boolean {
  return op !== "is_empty" && op !== "is_not_empty" && op !== "not_empty";
}

export function getFilterOperatorsForField(field: TableField): FilterOperator[] {
  const t = field.type;
  if (t === "number" || t === "currency" || t === "percent" || t === "auto_number") {
    return ["eq", "neq", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"];
  }
  if (t === "date" || t === "datetime") {
    return ["eq", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"];
  }
  if (t === "checkbox") {
    return ["eq", "neq"];
  }
  if (t === "single_select" || t === "select") {
    return ["eq", "neq", "is_empty", "is_not_empty"];
  }
  if (t === "multi_select" || t === "link" || t === "relation") {
    return ["contains", "not_contains", "is_empty", "is_not_empty"];
  }
  return ["contains", "not_contains", "eq", "neq", "starts_with", "is_empty", "is_not_empty"];
}

export function toServerQueryFilters(
  rules: ReadonlyArray<TableFilterRule>,
  fieldMap: ReadonlyMap<string, TableField>,
): Array<{ field: string; op: string; value?: unknown }> {
  const out: Array<{ field: string; op: string; value?: unknown }> = [];
  for (const rule of rules) {
    if (!rule.field || !fieldMap.has(rule.field)) continue;
    const field = fieldMap.get(rule.field)!;
    if (!filterOpNeedsValue(rule.op)) {
      out.push({ field: rule.field, op: rule.op });
      continue;
    }
    const trimmed = rule.value.trim();
    if (!trimmed) continue;
    let parsedVal: unknown = trimmed;
    if (
      field.type === "number" ||
      field.type === "currency" ||
      field.type === "percent" ||
      field.type === "auto_number"
    ) {
      const n = Number(trimmed.replace(/[,%$¥€£]/g, ""));
      if (!Number.isFinite(n)) continue;
      parsedVal = n;
    } else if (field.type === "checkbox") {
      parsedVal = trimmed === "true" || trimmed === "1";
    }
    out.push({ field: rule.field, op: rule.op, value: parsedVal });
  }
  return out;
}

export interface ServerQueryFilterItem {
  field: string;
  op: string;
  value?: unknown;
}

export interface ServerQuerySortItem {
  field: string;
  dir: "asc" | "desc";
  desc: boolean;
}

/**
 * Produces a deterministic structural signature for table fields so identical schemas
 * returned across queries do not trigger redundant React state updates or effect loops.
 */
export function getTableFieldsSignature(fields: ReadonlyArray<TableField>): string {
  return JSON.stringify(
    fields.map((f) => [
      f.id,
      f.table_id ?? "",
      f.field_key,
      f.name,
      f.type,
      f.ai_block_preset ?? null,
      f.position ?? 0,
      f.indexed ?? false,
      f.sensitive ?? false,
      f.options ?? null,
    ]),
  );
}

export function areTableFieldsEquivalent(
  prev: ReadonlyArray<TableField>,
  next: ReadonlyArray<TableField>,
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  return getTableFieldsSignature(prev) === getTableFieldsSignature(next);
}

export function parseStableFilterKey(filterKey: string): {
  conjunction: "and" | "or";
  filters: ServerQueryFilterItem[];
} {
  try {
    const parsed = JSON.parse(filterKey) as {
      c?: unknown;
      f?: unknown;
    };
    const conjunction = parsed.c === "or" ? "or" : "and";
    const filters = Array.isArray(parsed.f) ? (parsed.f as ServerQueryFilterItem[]) : [];
    return { conjunction, filters };
  } catch {
    return { conjunction: "and", filters: [] };
  }
}

export function parseStableSortKey(sortKey: string): ServerQuerySortItem[] {
  try {
    const parsed = JSON.parse(sortKey) as unknown;
    return Array.isArray(parsed) ? (parsed as ServerQuerySortItem[]) : [];
  } catch {
    return [];
  }
}

export interface LocalColumnSummary {
  field_key: string;
  field_type: string;
  count: number;
  non_empty_count: number;
  empty_count: number;
  percent_filled: number;
  checked_count?: number;
  sum?: number;
  avg?: number;
  min?: number;
  max?: number;
}

export function computeLocalColumnSummary(
  field: TableField,
  records: ReadonlyArray<TableRecord>,
): LocalColumnSummary {
  const count = records.length;
  let nonEmpty = 0;
  let checked = 0;
  let numCount = 0;
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;

  for (const rec of records) {
    const val = getRecordFieldValue(rec, field);
    const empty =
      val === null || val === undefined || val === "" || (Array.isArray(val) && val.length === 0);
    if (!empty) nonEmpty += 1;
    if (field.type === "checkbox" && Boolean(val)) checked += 1;

    let n: number | null = null;
    if (typeof val === "number" && Number.isFinite(val)) {
      n = val;
    } else if (val && typeof val === "object" && "amount" in (val as Record<string, unknown>)) {
      const amt = Number((val as { amount?: unknown }).amount);
      if (Number.isFinite(amt)) n = amt;
    }
    if (n !== null) {
      numCount += 1;
      sum += n;
      if (n < min) min = n;
      if (n > max) max = n;
    }
  }

  const emptyCount = count - nonEmpty;
  const percentFilled = count > 0 ? Number(((nonEmpty / count) * 100).toFixed(1)) : 0;

  return {
    field_key: field.field_key,
    field_type: field.type,
    count,
    non_empty_count: nonEmpty,
    empty_count: emptyCount,
    percent_filled: percentFilled,
    ...(field.type === "checkbox" ? { checked_count: checked } : {}),
    ...(numCount > 0
      ? {
          sum,
          avg: sum / numCount,
          min,
          max,
        }
      : {}),
  };
}

/**
 * Parses spreadsheet TSV (Excel / Google Sheets / Feishu) clipboard text into a 2D matrix,
 * handling RFC-style double-quoted cells with embedded newlines or tabs.
 */
export function parseSpreadsheetClipboard(raw: string): string[][] {
  if (!raw) return [];
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === "\t") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  rows.push(row);

  // Strip a single trailing empty line commonly added by Excel/Sheets on copy
  if (rows.length > 1) {
    const last = rows[rows.length - 1]!;
    if (last.length === 1 && last[0] === "") {
      rows.pop();
    }
  }
  return rows;
}

export function serializeCellsToTsv(matrix: ReadonlyArray<ReadonlyArray<string>>): string {
  return matrix
    .map((row) =>
      row
        .map((cell) => {
          if (/[\t\r\n"]/.test(cell)) {
            return `"${cell.replace(/"/g, '""')}"`;
          }
          return cell;
        })
        .join("\t"),
    )
    .join("\n");
}

export interface GridSelectionRange {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

export function normalizeGridSelection(range: GridSelectionRange): {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
} {
  return {
    minRow: Math.min(range.startRow, range.endRow),
    maxRow: Math.max(range.startRow, range.endRow),
    minCol: Math.min(range.startCol, range.endCol),
    maxCol: Math.max(range.startCol, range.endCol),
  };
}

function toNumericComparable(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object" && "amount" in (value as Record<string, unknown>)) {
    const n = Number((value as { amount?: unknown }).amount);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === "string") {
    const cleaned = value.trim().replace(/[,%$¥€£]/g, "");
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Evaluates a single conditional formatting rule against a record's field value.
 */
export function matchesConditionalRule(
  rule: ConditionalFormatRule,
  record: TableRecord,
  fieldMap: ReadonlyMap<string, TableField>,
): boolean {
  const field = fieldMap.get(rule.field);
  if (!field) return false;
  const raw = getRecordFieldValue(record, field);
  const isEmpty =
    raw === null || raw === undefined || raw === "" || (Array.isArray(raw) && raw.length === 0);

  if (rule.op === "is_empty") return isEmpty;
  if (rule.op === "is_not_empty") return !isEmpty;
  if (isEmpty) return false;

  const target = rule.value.trim();
  const strVal = Array.isArray(raw) ? raw.map((x) => String(x ?? "")).join(", ") : String(raw);

  if (rule.op === "eq") {
    const numA = toNumericComparable(raw);
    const numB = toNumericComparable(target);
    if (numA !== null && numB !== null) return numA === numB;
    return strVal.trim().toLowerCase() === target.toLowerCase();
  }
  if (rule.op === "neq") {
    const numA = toNumericComparable(raw);
    const numB = toNumericComparable(target);
    if (numA !== null && numB !== null) return numA !== numB;
    return strVal.trim().toLowerCase() !== target.toLowerCase();
  }
  if (rule.op === "contains") {
    return strVal.toLowerCase().includes(target.toLowerCase());
  }
  if (rule.op === "not_contains") {
    return !strVal.toLowerCase().includes(target.toLowerCase());
  }
  if (rule.op === "starts_with") {
    return strVal.toLowerCase().startsWith(target.toLowerCase());
  }

  const numA = toNumericComparable(raw);
  const numB = toNumericComparable(target);
  if (numA !== null && numB !== null) {
    if (rule.op === "gt") return numA > numB;
    if (rule.op === "gte") return numA >= numB;
    if (rule.op === "lt") return numA < numB;
    if (rule.op === "lte") return numA <= numB;
  } else {
    if (rule.op === "gt") return strVal > target;
    if (rule.op === "gte") return strVal >= target;
    if (rule.op === "lt") return strVal < target;
    if (rule.op === "lte") return strVal <= target;
  }
  return false;
}

/**
 * Evaluates all configured conditional formatting rules for a given cell,
 * preferring cell-scoped matches over row-scoped matches (first match wins per scope).
 */
export function resolveCellConditionalTone(
  rules: ReadonlyArray<ConditionalFormatRule> | undefined,
  record: TableRecord,
  fieldKey: string,
  fieldMap: ReadonlyMap<string, TableField>,
): ConditionalFormatTone | null {
  if (!rules || rules.length === 0) return null;
  let rowTone: ConditionalFormatTone | null = null;
  for (const rule of rules) {
    if (rule.scope === "cell" && rule.field !== fieldKey) continue;
    if (!matchesConditionalRule(rule, record, fieldMap)) continue;
    if (rule.scope === "cell") return rule.tone;
    if (!rowTone) rowTone = rule.tone;
  }
  return rowTone;
}
