import {
  classifyCellAnomaly,
  getRecordFieldValue,
  normalizeGridSelection,
  type AnomalyLevel,
  type GridSelectionRange,
} from "../../lib/tables-ux.ts";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type { BatchDiffItem, CellSource, SpaceSummary, TableField, TableRecord } from "@/types";

import {
  coerceInputValue,
  extractSelectChoices,
  formatCellValue,
  isFormulaField,
  isSingleSelectField,
  normalizeCellSource,
  resolveSelectChoice,
} from "./table-format.ts";
import type { LiveSourceCellItem, NormalizedDiffRow, StagedBatchWithMeta } from "./TablesDiffSheet";

export const TABLE_PAGE_SIZE = 50;
export const DEFAULT_SAMPLE_KIT = "trade-quote-bilingual";

const EMPTY_RECORD: Readonly<Record<string, unknown>> = Object.freeze({});
const hasOwn = Object.prototype.hasOwnProperty;

export interface TablesViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  currentUserId?: string;
  onSelectSpace: (slug: string) => void;
  onOpenSourceFile: (spaceSlug: string, relPath: string) => void;
  onSampleInstalled?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
  initialRecordId?: string;
}

export interface SourceInspectorParams {
  rowLabel: string;
  fieldName: string;
  displayValue: string;
  source: CellSource;
  anomalyLevel: AnomalyLevel;
  anomalyReason?: string;
}

export interface CommittedBatchInfo {
  batchId: string;
  count: number;
}

export interface DiffStatsSummary {
  total: number;
  exceptions: number;
  critical: number;
  warning: number;
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  const av = a ?? null;
  const bv = b ?? null;
  if (av === bv) return true;
  if (typeof av !== "object" && typeof bv !== "object") {
    return (
      typeof av === "number" &&
      typeof bv === "number" &&
      !Number.isFinite(av) &&
      !Number.isFinite(bv)
    );
  }
  if (av === null) return typeof bv === "number" && !Number.isFinite(bv);
  if (bv === null) return typeof av === "number" && !Number.isFinite(av);
  return JSON.stringify(av) === JSON.stringify(bv);
}

function fieldHasThreshold(field: TableField): boolean {
  const raw = field.options?.min_threshold ?? field.options?.min_margin_pct;
  if (raw !== null && raw !== undefined && raw !== "" && Number.isFinite(Number(raw))) return true;
  return field.field_key.toLowerCase().includes("margin") || field.name.includes("毛利");
}

function resolvePasteSelect(
  field: TableField,
  raw: string,
  isMulti: boolean,
  cache: Map<string, string>,
): string | string[] {
  const pick = (tok: string) => {
    let v = cache.get(tok);
    if (v === undefined) cache.set(tok, (v = resolveSelectChoice(field, tok)?.value ?? tok));
    return v;
  };
  const t = raw.trim();
  if (!isMulti) return t ? pick(t) : "";
  const out: string[] = [];
  if (t) for (const s of t.split(/[,，]/)) if (s.trim()) out.push(pick(s.trim()));
  return out;
}

type PastePatch = {
  record_id?: string;
  expected_data_version?: number;
  data: Record<string, unknown>;
};
type ClearPatch = PastePatch & { record_id: string };

export function loadLocalColumnWidths(tableId: string): Record<string, number> {
  if (typeof window === "undefined" || !tableId) return {};
  try {
    const raw = window.localStorage.getItem(`fdbase:table:widths:${tableId}`);
    if (!raw) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, unknown>)) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 80 && n <= 800) out[k] = Math.round(n);
    }
    return out;
  } catch {
    return {};
  }
}

export function saveLocalColumnWidths(tableId: string, widths: Record<string, number>): void {
  if (typeof window === "undefined" || !tableId) return;
  try {
    window.localStorage.setItem(`fdbase:table:widths:${tableId}`, JSON.stringify(widths));
  } catch {}
}

export function triggerUrlDownload(url: string, filename: string): void {
  const a = Object.assign(document.createElement("a"), {
    href: url,
    download: filename,
    rel: "noopener",
  });
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function formatSampleKitLabel(
  rawName: string | undefined,
  isZh: boolean,
  fallbackLabel: string,
): string {
  const t = rawName?.trim();
  if (!t) return fallbackLabel;
  const parts = t.split(/\s*\/\s*/);
  return parts.length === 2 ? (isZh ? parts[0] : parts[1])?.trim() || fallbackLabel : t;
}

export function buildInitialRowPayload(
  fields: TableField[],
  preset?: Record<string, unknown>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const f of fields) {
    if (isFormulaField(f) || f.type === "auto_number") continue;
    if (preset && hasOwn.call(preset, f.field_key)) continue;
    if (isSingleSelectField(f)) {
      const first = extractSelectChoices(f)[0];
      if (first) payload[f.field_key] = first;
    } else if (f.type === "checkbox") payload[f.field_key] = false;
  }
  if (preset) {
    for (const [k, v] of Object.entries(preset)) {
      if (v === "" || v === undefined) delete payload[k];
      else payload[k] = v;
    }
  }
  return payload;
}

export function buildPasteMatrixPlan(
  startRow: number,
  startCol: number,
  matrix: string[][],
  displayRecords: TableRecord[],
  visibleFields: TableField[],
  recordVersions: ReadonlyMap<string, number>,
): { valuesList: PastePatch[]; writtenCells: number; skippedReadOnly: number } {
  const valuesList: PastePatch[] = [];
  let writtenCells = 0;
  let skippedReadOnly = 0;
  let maxCols = 0;
  for (const row of matrix) if (row.length > maxCols) maxCols = row.length;
  if (maxCols === 0) return { valuesList, writtenCells, skippedReadOnly };

  const cols = Array.from({ length: maxCols }, (_, c) => {
    const field = visibleFields[startCol + c];
    if (!field) return null;
    const ro = isFormulaField(field) || field.type === "auto_number";
    const isMulti = field.type === "multi_select";
    return {
      field,
      ro,
      isMulti,
      cache: !ro && (isSingleSelectField(field) || isMulti) ? new Map<string, string>() : null,
    };
  });

  for (let rOff = 0; rOff < matrix.length; rOff += 1) {
    const rowVals = matrix[rOff]!;
    const targetRec = displayRecords[startRow + rOff];
    if (targetRec?.locked) {
      skippedReadOnly += rowVals.length;
      continue;
    }
    const patch: Record<string, unknown> = {};
    let rowWritten = 0;
    for (let cOff = 0; cOff < rowVals.length; cOff += 1) {
      const col = cols[cOff];
      if (!col) continue;
      if (col.ro) {
        skippedReadOnly += 1;
        continue;
      }
      const raw = rowVals[cOff]!;
      const fk = col.field.field_key;
      patch[fk] = col.cache
        ? resolvePasteSelect(col.field, raw, col.isMulti, col.cache)
        : coerceInputValue(col.field, raw, targetRec?.data?.[fk]);
      rowWritten += 1;
    }
    if (!rowWritten) continue;
    writtenCells += rowWritten;
    valuesList.push(
      targetRec
        ? {
            record_id: targetRec.id,
            expected_data_version: recordVersions.get(targetRec.id) ?? targetRec.data_version,
            data: patch,
          }
        : { data: patch },
    );
  }
  return { valuesList, writtenCells, skippedReadOnly };
}

export function buildClearRangePlan(
  range: GridSelectionRange,
  displayRecords: TableRecord[],
  visibleFields: TableField[],
  recordVersions: ReadonlyMap<string, number>,
): { valuesList: ClearPatch[]; clearedCells: number } {
  const { minRow, maxRow, minCol, maxCol } = normalizeGridSelection(range);
  const clearCols: Array<{ key: string; val: unknown }> = [];
  for (let c = minCol; c <= maxCol; c += 1) {
    const f = visibleFields[c];
    if (f && !isFormulaField(f) && f.type !== "auto_number") {
      clearCols.push({
        key: f.field_key,
        val: f.type === "multi_select" ? "[]" : f.type === "checkbox" ? false : null,
      });
    }
  }
  const valuesList: ClearPatch[] = [];
  if (!clearCols.length) return { valuesList, clearedCells: 0 };

  let clearedCells = 0;
  const rowEnd = Math.min(maxRow, displayRecords.length - 1);
  for (let r = minRow; r <= rowEnd; r += 1) {
    const rec = displayRecords[r];
    if (!rec || rec.locked) continue;
    const patch: Record<string, unknown> = {};
    for (const col of clearCols) patch[col.key] = col.val === "[]" ? [] : col.val;
    clearedCells += clearCols.length;
    valuesList.push({
      record_id: rec.id,
      expected_data_version: recordVersions.get(rec.id) ?? rec.data_version,
      data: patch,
    });
  }
  return { valuesList, clearedCells };
}

function beforeValOf(
  comp: Record<string, unknown> | undefined,
  base: Record<string, unknown> | undefined,
  fk: string,
): unknown {
  return comp && hasOwn.call(comp, fk) ? comp[fk] : base?.[fk];
}

export function buildNormalizedDiffRows(
  stagedBatch: StagedBatchWithMeta | null,
  records: TableRecord[],
  fieldMap: ReadonlyMap<string, TableField>,
  locale: "zh-CN" | "en",
): NormalizedDiffRow[] {
  if (!stagedBatch) return [];
  const rawItems: BatchDiffItem[] =
    stagedBatch.rows ?? stagedBatch.items ?? stagedBatch.diffs ?? stagedBatch.changes ?? [];
  if (rawItems.length === 0) return [];

  const recordById = records.length > 0 ? new Map<string, TableRecord>() : null;
  if (recordById) {
    for (const rec of records) if (!recordById.has(rec.id)) recordById.set(rec.id, rec);
  }

  return rawItems.map((item, idx) => {
    const existingRec = item.record_id && recordById ? recordById.get(item.record_id) : undefined;
    const rowLabel =
      item.row_label ||
      (existingRec
        ? `#${existingRec.auto_number}`
        : item.auto_number
          ? `#${item.auto_number}`
          : `#${idx + 1}`);

    if (item.cells?.length) {
      return {
        key: item.record_id ?? `diff-${idx}`,
        recordId: item.record_id,
        rowLabel,
        action: item.action ?? "update",
        cells: item.cells.map((c) => {
          const field = fieldMap.get(c.field_key);
          const src = normalizeCellSource(
            c.source ??
              item.cell_sources?.[c.field_key] ??
              existingRec?.cell_sources?.[c.field_key],
          );
          const anom = c.anomaly ?? src?.anomaly;
          const conf = c.confidence ?? src?.confidence;
          const reason = c.reason ?? src?.reason;
          const eff =
            src || anom !== undefined || conf !== undefined || reason !== undefined
              ? { ...src, anomaly: anom, confidence: conf, reason }
              : undefined;
          const info = field
            ? classifyCellAnomaly(field, c.after, eff, locale)
            : {
                level: (c.anomaly || (typeof c.confidence === "number" && c.confidence < 0.75)
                  ? "critical"
                  : typeof c.confidence === "number" && c.confidence < 0.85
                    ? "warning"
                    : "none") as AnomalyLevel,
                isAnomaly:
                  Boolean(c.anomaly) || (typeof c.confidence === "number" && c.confidence < 0.85),
              };
          return { ...c, source: src, isException: info.isAnomaly, anomalyLevel: info.level };
        }),
      };
    }

    const afterBase = item.after_data ?? item.after ?? item.data;
    const afterObj: Readonly<Record<string, unknown>> = item.preview_computed
      ? { ...afterBase, ...item.preview_computed }
      : (afterBase ?? EMPTY_RECORD);
    const beforeBase = item.before_data ?? item.before ?? existingRec?.data;
    const beforeComp = existingRec?.computed;

    let excByField: Map<string, { severity: string; message: string; confidence?: number }> | null =
      null;
    if (item.exceptions?.length) {
      excByField = new Map();
      for (const e of item.exceptions) {
        if (e.field_key && !excByField.has(e.field_key)) excByField.set(e.field_key, e);
      }
    }

    const isInsert = item.action === "insert" || item.action === "create" || !item.record_id;
    const afterKeys = Object.keys(afterObj);
    let finalKeys = afterKeys;
    if (!isInsert) {
      const changed = afterKeys.filter(
        (fk) =>
          excByField?.has(fk) ||
          Boolean(item.cell_sources?.[fk]) ||
          !jsonValuesEqual(beforeValOf(beforeComp, beforeBase, fk), afterObj[fk]),
      );
      if (changed.length > 0) finalKeys = changed;
    }

    const cells = finalKeys.map((fk) => {
      const field = fieldMap.get(fk);
      const src = normalizeCellSource(item.cell_sources?.[fk] ?? existingRec?.cell_sources?.[fk]);
      const afterVal = afterObj[fk];
      const exc = excByField?.get(fk);
      const isCrit = exc?.severity === "error" || exc?.severity === "critical";
      const reason = exc?.message ?? item.exception_reason ?? src?.reason;
      const conf = exc?.confidence ?? src?.confidence;
      const anom = Boolean(isCrit || src?.anomaly);
      const info = field
        ? classifyCellAnomaly(
            field,
            afterVal,
            src || anom || conf !== undefined || reason !== undefined
              ? { ...src, confidence: conf, anomaly: anom, reason }
              : undefined,
            locale,
          )
        : {
            level: (isCrit
              ? "critical"
              : exc || (typeof conf === "number" && conf < 0.85)
                ? "warning"
                : "none") as AnomalyLevel,
            isAnomaly: Boolean(exc || (typeof conf === "number" && conf < 0.85)),
          };
      return {
        field_key: fk,
        before: beforeValOf(beforeComp, beforeBase, fk),
        after: afterVal,
        confidence: conf,
        anomaly: info.isAnomaly,
        reason,
        source: src,
        isException: info.isAnomaly,
        anomalyLevel: info.level,
      };
    });

    return {
      key: item.record_id ?? `diff-${idx}`,
      recordId: item.record_id,
      rowLabel,
      action: item.action ?? (item.record_id ? "update" : "insert"),
      cells,
    };
  });
}

export function computeDiffStats(normalizedDiffRows: NormalizedDiffRow[]): DiffStatsSummary {
  const s: DiffStatsSummary = { total: 0, exceptions: 0, critical: 0, warning: 0 };
  for (const row of normalizedDiffRows) {
    for (const cell of row.cells) {
      s.total += 1;
      if (!cell.isException) continue;
      s.exceptions += 1;
      if (cell.anomalyLevel === "critical") s.critical += 1;
      else s.warning += 1;
    }
  }
  return s;
}

export function buildLiveSourceCells(
  records: TableRecord[],
  fields: TableField[],
  locale: "zh-CN" | "en",
): LiveSourceCellItem[] {
  const items: LiveSourceCellItem[] = [];
  if (!records.length || !fields.length) return items;

  const hasThreshold: boolean[] = [];
  const thresholdIdxs: number[] = [];
  const idxByKey = new Map<string, number>();
  let uniqueKeys = true;
  fields.forEach((f, i) => {
    const thresh = fieldHasThreshold(f);
    hasThreshold.push(thresh);
    if (thresh) thresholdIdxs.push(i);
    if (idxByKey.has(f.field_key)) uniqueKeys = false;
    else idxByKey.set(f.field_key, i);
  });

  const visit = (rec: TableRecord, f: TableField, src?: CellSource) => {
    const val = getRecordFieldValue(rec, f);
    const info = classifyCellAnomaly(f, val, src, locale);
    if (!src && !info.isAnomaly) return;
    items.push({
      key: `${rec.id}:${f.field_key}`,
      rowLabel: `#${rec.auto_number}`,
      field: f,
      value: val,
      displayValue: formatCellValue(f, val, rec, locale),
      source: src,
      isException: info.isAnomaly,
      anomalyLevel: info.level,
      anomalyReason: info.reason,
    });
  };

  for (const rec of records) {
    const sources = rec.cell_sources;
    const srcKeys = sources ? Object.keys(sources) : null;
    if (!srcKeys?.length) {
      for (const t of thresholdIdxs) visit(rec, fields[t]!, undefined);
    } else if (!uniqueKeys || srcKeys.length * 2 >= fields.length) {
      for (let i = 0; i < fields.length; i += 1) {
        const src = sources![fields[i]!.field_key];
        if (src || hasThreshold[i]) visit(rec, fields[i]!, src);
      }
    } else {
      const idxs = thresholdIdxs.slice();
      for (const key of srcKeys) {
        const fIdx = sources![key] ? idxByKey.get(key) : undefined;
        if (fIdx !== undefined && !hasThreshold[fIdx]) idxs.push(fIdx);
      }
      if (idxs.length > thresholdIdxs.length && idxs.length > 1) idxs.sort((a, b) => a - b);
      for (const idx of idxs) visit(rec, fields[idx]!, sources![fields[idx]!.field_key]);
    }
  }
  return items;
}
