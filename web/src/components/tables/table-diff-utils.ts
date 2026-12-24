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
} from "./table-format.ts";
import type { LiveSourceCellItem, NormalizedDiffRow, StagedBatchWithMeta } from "./TablesDiffSheet";

export const TABLE_PAGE_SIZE = 50;
export const DEFAULT_SAMPLE_KIT = "trade-quote-bilingual";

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

export function loadLocalColumnWidths(tableId: string): Record<string, number> {
  if (typeof window === "undefined" || !tableId) return {};
  try {
    const raw = window.localStorage.getItem(`fdbase:table:widths:${tableId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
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
  } catch {
    // Ignore storage quota errors
  }
}

export function triggerUrlDownload(url: string, filename: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function formatSampleKitLabel(
  rawName: string | undefined,
  isZh: boolean,
  fallbackLabel: string,
): string {
  if (!rawName?.trim()) return fallbackLabel;
  const parts = rawName.split(/\s*\/\s*/);
  if (parts.length === 2) {
    return (isZh ? parts[0] : parts[1])?.trim() || fallbackLabel;
  }
  return rawName.trim();
}

export function buildInitialRowPayload(
  fields: TableField[],
  preset?: Record<string, unknown>,
): Record<string, unknown> {
  const initialData: Record<string, unknown> = {};
  for (const f of fields) {
    if (isFormulaField(f) || f.type === "auto_number") continue;
    if (preset && Object.prototype.hasOwnProperty.call(preset, f.field_key)) continue;
    if (isSingleSelectField(f)) {
      const choices = extractSelectChoices(f);
      if (choices[0]) initialData[f.field_key] = choices[0];
    } else if (f.type === "checkbox") {
      initialData[f.field_key] = false;
    }
  }
  const payload: Record<string, unknown> = { ...initialData };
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
): {
  valuesList: Array<{
    record_id?: string;
    expected_data_version?: number;
    data: Record<string, unknown>;
  }>;
  writtenCells: number;
  skippedReadOnly: number;
} {
  const valuesList: Array<{
    record_id?: string;
    expected_data_version?: number;
    data: Record<string, unknown>;
  }> = [];
  let writtenCells = 0;
  let skippedReadOnly = 0;

  for (let rOff = 0; rOff < matrix.length; rOff += 1) {
    const rowVals = matrix[rOff]!;
    const targetRec = displayRecords[startRow + rOff];
    if (targetRec?.locked) {
      skippedReadOnly += rowVals.length;
      continue;
    }
    const patch: Record<string, unknown> = {};
    for (let cOff = 0; cOff < rowVals.length; cOff += 1) {
      const field = visibleFields[startCol + cOff];
      if (!field) continue;
      if (isFormulaField(field) || field.type === "auto_number") {
        skippedReadOnly += 1;
        continue;
      }
      const prevVal = targetRec?.data?.[field.field_key];
      patch[field.field_key] = coerceInputValue(field, rowVals[cOff]!, prevVal);
      writtenCells += 1;
    }
    if (Object.keys(patch).length > 0) {
      valuesList.push({
        ...(targetRec
          ? {
              record_id: targetRec.id,
              expected_data_version: recordVersions.get(targetRec.id) ?? targetRec.data_version,
            }
          : {}),
        data: patch,
      });
    }
  }
  return { valuesList, writtenCells, skippedReadOnly };
}

export function buildClearRangePlan(
  range: GridSelectionRange,
  displayRecords: TableRecord[],
  visibleFields: TableField[],
  recordVersions: ReadonlyMap<string, number>,
): {
  valuesList: Array<{
    record_id: string;
    expected_data_version?: number;
    data: Record<string, unknown>;
  }>;
  clearedCells: number;
} {
  const { minRow, maxRow, minCol, maxCol } = normalizeGridSelection(range);
  const valuesList: Array<{
    record_id: string;
    expected_data_version?: number;
    data: Record<string, unknown>;
  }> = [];
  let clearedCells = 0;

  for (let r = minRow; r <= maxRow; r += 1) {
    const rec = displayRecords[r];
    if (!rec || rec.locked) continue;
    const patch: Record<string, unknown> = {};
    for (let c = minCol; c <= maxCol; c += 1) {
      const field = visibleFields[c];
      if (!field || isFormulaField(field) || field.type === "auto_number") continue;
      patch[field.field_key] =
        field.type === "multi_select" ? [] : field.type === "checkbox" ? false : null;
      clearedCells += 1;
    }
    if (Object.keys(patch).length > 0) {
      valuesList.push({
        record_id: rec.id,
        expected_data_version: recordVersions.get(rec.id) ?? rec.data_version,
        data: patch,
      });
    }
  }
  return { valuesList, clearedCells };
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
  return rawItems.map((item, idx) => {
    const existingRec = item.record_id ? records.find((r) => r.id === item.record_id) : undefined;
    const rowLabel =
      item.row_label ||
      (existingRec
        ? `#${existingRec.auto_number}`
        : item.auto_number
          ? `#${item.auto_number}`
          : `#${idx + 1}`);

    if (item.cells && item.cells.length > 0) {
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
          const info = field
            ? classifyCellAnomaly(
                field,
                c.after,
                {
                  ...src,
                  anomaly: c.anomaly ?? src?.anomaly,
                  confidence: c.confidence ?? src?.confidence,
                  reason: c.reason ?? src?.reason,
                },
                locale,
              )
            : {
                level: (c.anomaly || (typeof c.confidence === "number" && c.confidence < 0.75)
                  ? "critical"
                  : typeof c.confidence === "number" && c.confidence < 0.85
                    ? "warning"
                    : "none") as AnomalyLevel,
                isAnomaly:
                  Boolean(c.anomaly) || (typeof c.confidence === "number" && c.confidence < 0.85),
              };
          return {
            ...c,
            source: src,
            isException: info.isAnomaly,
            anomalyLevel: info.level,
          };
        }),
      };
    }

    const previewComputed = item.preview_computed;
    const afterObj: Record<string, unknown> = {
      ...(item.after_data ?? item.after ?? item.data),
      ...previewComputed,
    };
    const beforeObj: Record<string, unknown> = {
      ...(item.before_data ?? item.before ?? existingRec?.data),
      ...existingRec?.computed,
    };
    const excByField = new Map<
      string,
      { severity: string; message: string; confidence?: number }
    >();
    for (const exc of item.exceptions ?? []) {
      if (exc.field_key && !excByField.has(exc.field_key)) {
        excByField.set(exc.field_key, {
          severity: exc.severity,
          message: exc.message,
          confidence: exc.confidence,
        });
      }
    }
    const isInsert = item.action === "insert" || item.action === "create" || !item.record_id;
    const candidateKeys = Object.keys(afterObj).filter((fk) => {
      if (isInsert) return true;
      if (excByField.has(fk) || item.cell_sources?.[fk]) return true;
      return JSON.stringify(beforeObj[fk] ?? null) !== JSON.stringify(afterObj[fk] ?? null);
    });
    const finalKeys = candidateKeys.length > 0 ? candidateKeys : Object.keys(afterObj);
    const cells = finalKeys.map((fieldKey) => {
      const field = fieldMap.get(fieldKey);
      const src = normalizeCellSource(
        item.cell_sources?.[fieldKey] ?? existingRec?.cell_sources?.[fieldKey],
      );
      const afterVal = afterObj[fieldKey];
      const fieldExc = excByField.get(fieldKey);
      const isFieldCrit = fieldExc?.severity === "error" || fieldExc?.severity === "critical";
      const reason = fieldExc?.message ?? item.exception_reason ?? src?.reason;
      const conf = fieldExc?.confidence ?? src?.confidence;
      const info = field
        ? classifyCellAnomaly(
            field,
            afterVal,
            {
              ...src,
              confidence: conf,
              anomaly: Boolean(isFieldCrit || src?.anomaly),
              reason,
            },
            locale,
          )
        : {
            level: (isFieldCrit
              ? "critical"
              : fieldExc || (typeof conf === "number" && conf < 0.85)
                ? "warning"
                : "none") as AnomalyLevel,
            isAnomaly: Boolean(fieldExc || (typeof conf === "number" && conf < 0.85)),
          };
      return {
        field_key: fieldKey,
        before: beforeObj[fieldKey],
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
  let total = 0;
  let exceptions = 0;
  let critical = 0;
  let warning = 0;
  for (const row of normalizedDiffRows) {
    for (const cell of row.cells) {
      total += 1;
      if (cell.isException) {
        exceptions += 1;
        if (cell.anomalyLevel === "critical") critical += 1;
        else warning += 1;
      }
    }
  }
  return { total, exceptions, critical, warning };
}

export function buildLiveSourceCells(
  records: TableRecord[],
  fields: TableField[],
  locale: "zh-CN" | "en",
): LiveSourceCellItem[] {
  const items: LiveSourceCellItem[] = [];
  for (const rec of records) {
    for (const f of fields) {
      const src = rec.cell_sources?.[f.field_key];
      const val = getRecordFieldValue(rec, f);
      const info = classifyCellAnomaly(f, val, src, locale);
      if (src || info.isAnomaly) {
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
      }
    }
  }
  return items;
}
