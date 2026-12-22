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

export function extractSourceTitle(source?: CellSource | null): string {
  if (!source) return "";
  if (source.title && source.title.trim()) return source.title.trim();
  const rel = resolveSourceRelPath(source);
  if (rel) {
    const parts = rel.split("/");
    return parts[parts.length - 1] || rel;
  }
  if (source.source_uri && source.source_uri.trim()) return source.source_uri.trim();
  if (source.file_id && source.file_id.trim()) return source.file_id.trim();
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
