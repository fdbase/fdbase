/**
 * tableRollupEngine.ts — O(1) `Map`-indexed Rollup engine + single-pass batch pre-computation.
 */
import { resolvedBcp47 } from "../../lib/i18n";
import type { TableField, TableRecord } from "../../lib/types";
import {
  type ExtendedFieldMeta,
  extractRelationRecordIds,
  parseRelationEntries,
  resolveExtendedFieldKind,
} from "./tableContract";
import { evaluateFormulaExpression, type FormulaValue } from "./tableFormulaEngine";

export interface RollupResult {
  display: string;
  numericValue: number | null;
  linkedCount: number;
}

export interface RelatedRecordIndex {
  byTableAndId: Map<string, Map<string, TableRecord>>;
  byIdGlobal: Map<string, TableRecord>;
  byTableList: Readonly<Record<string, readonly TableRecord[]>>;
}

export interface ComputedCellCacheEntry {
  kind: "rollup" | "formula";
  display: string;
  ok: boolean;
  error?: string;
  numericValue?: number | null;
  value?: FormulaValue;
}

export interface TableDerivedBatchResult {
  enrichedRecords: TableRecord[];
  computedCellMap: Map<string, ComputedCellCacheEntry>;
}

/** Builds O(1) lookup maps for sibling tables once per batch. */
export function buildRelatedRecordIndex(
  relatedRecordsByTable: Readonly<Record<string, readonly TableRecord[]>>,
): RelatedRecordIndex {
  const byTableAndId = new Map<string, Map<string, TableRecord>>();
  const byIdGlobal = new Map<string, TableRecord>();
  for (const [tableId, list] of Object.entries(relatedRecordsByTable)) {
    const inner = new Map<string, TableRecord>();
    for (const rec of list) {
      inner.set(rec.id, rec);
      if (!byIdGlobal.has(rec.id)) byIdGlobal.set(rec.id, rec);
    }
    byTableAndId.set(tableId, inner);
  }
  return { byTableAndId, byIdGlobal, byTableList: relatedRecordsByTable };
}

export function evaluateRollupValue(
  record: TableRecord,
  meta: ExtendedFieldMeta | null | undefined,
  relatedRecordsByTable: Readonly<Record<string, readonly TableRecord[]>>,
  allFields: readonly TableField[],
  precomputedIndex?: RelatedRecordIndex,
): RollupResult {
  const cfg = meta?.rollup;
  if (!cfg || !cfg.relationFieldKey) {
    return { display: "—", numericValue: null, linkedCount: 0 };
  }
  const relRaw = record.cells[cfg.relationFieldKey];
  const relField = allFields.find((f) => f.key === cfg.relationFieldKey);
  const fallbackTableId = relField?.relation_target ?? null;
  const links = parseRelationEntries(relRaw, {
    targetTableId: fallbackTableId,
    relatedRecordsByTable,
  });

  if (links.length === 0) {
    return {
      display: cfg.op === "count" ? "0" : "—",
      numericValue: cfg.op === "count" ? 0 : null,
      linkedCount: 0,
    };
  }

  const index = precomputedIndex ?? buildRelatedRecordIndex(relatedRecordsByTable);
  const seenIds = new Set<string>();
  const matchedRecords: TableRecord[] = [];
  const dedupRawIds = new Set<string>(extractRelationRecordIds(relRaw));

  for (const link of links) {
    const tableId = link.tableId ?? fallbackTableId;
    let hit: TableRecord | undefined;
    if (link.recordId) {
      hit = tableId
        ? index.byTableAndId.get(tableId)?.get(link.recordId)
        : index.byIdGlobal.get(link.recordId);
    }
    if (!hit && link.raw) {
      hit = tableId
        ? index.byTableAndId.get(tableId)?.get(link.raw)
        : index.byIdGlobal.get(link.raw);
    }
    if (!hit) {
      const pool = tableId
        ? (index.byTableList[tableId] ?? [])
        : Object.values(index.byTableList).flat();
      const needle = link.label.toLowerCase();
      hit = pool.find(
        (r) =>
          (r.title && r.title.toLowerCase() === needle) ||
          Object.values(r.cells).some((v) => typeof v === "string" && v.toLowerCase() === needle),
      );
    }
    if (hit && !seenIds.has(hit.id)) {
      seenIds.add(hit.id);
      matchedRecords.push(hit);
    }
  }

  const linkedCount = matchedRecords.length > 0 ? matchedRecords.length : dedupRawIds.size;
  if (cfg.op === "count" || !cfg.targetFieldKey) {
    return { display: String(linkedCount), numericValue: linkedCount, linkedCount };
  }

  const nums: number[] = [];
  for (const rec of matchedRecords) {
    const raw = rec.cells[cfg.targetFieldKey];
    if (typeof raw === "number" && Number.isFinite(raw)) nums.push(raw);
    else if (typeof raw === "string" && raw.trim() !== "") {
      const n = Number(raw);
      if (Number.isFinite(n)) nums.push(n);
    }
  }
  if (nums.length === 0) return { display: "—", numericValue: null, linkedCount };

  let val = 0;
  if (cfg.op === "sum") val = nums.reduce((a, b) => a + b, 0);
  else if (cfg.op === "avg") val = nums.reduce((a, b) => a + b, 0) / nums.length;
  else if (cfg.op === "min") val = Math.min(...nums);
  else if (cfg.op === "max") val = Math.max(...nums);

  const rounded = Math.round(val * 100) / 100;
  return { display: rounded.toLocaleString(resolvedBcp47()), numericValue: rounded, linkedCount };
}

/** Single-pass batch computation for all Rollup + Formula columns using O(1) Map lookups & cached ASTs. */
export function computeTableDerivedBatch(
  records: readonly TableRecord[],
  fields: readonly TableField[],
  fieldMetaByKey: Readonly<Record<string, ExtendedFieldMeta>>,
  relatedRecordsByTable: Readonly<Record<string, readonly TableRecord[]>>,
): TableDerivedBatchResult {
  const computedCellMap = new Map<string, ComputedCellCacheEntry>();
  const rollupFields: { field: TableField; meta: ExtendedFieldMeta | undefined }[] = [];
  const formulaFields: { field: TableField; meta: ExtendedFieldMeta | undefined }[] = [];

  for (const field of fields) {
    const meta = fieldMetaByKey[field.key];
    const kind = resolveExtendedFieldKind(field, meta);
    if (kind === "rollup") rollupFields.push({ field, meta });
    else if (kind === "formula") formulaFields.push({ field, meta });
  }
  if (rollupFields.length === 0 && formulaFields.length === 0) {
    return { enrichedRecords: [...records], computedCellMap };
  }

  const relatedIndex =
    rollupFields.length > 0 ? buildRelatedRecordIndex(relatedRecordsByTable) : undefined;
  const fieldLookupMap = new Map<string, string>();
  for (const f of fields) {
    fieldLookupMap.set(f.key.toLowerCase(), f.key);
    fieldLookupMap.set(f.name.toLowerCase(), f.key);
  }

  const enrichedRecords = records.map((rec) => {
    const nextCells: TableRecord["cells"] = { ...rec.cells };
    for (const { field, meta } of rollupFields) {
      const res = evaluateRollupValue(rec, meta, relatedRecordsByTable, fields, relatedIndex);
      computedCellMap.set(`${rec.id}:${field.key}`, {
        kind: "rollup",
        display: res.display,
        ok: true,
        numericValue: res.numericValue,
        value: res.numericValue,
      });
      if (res.numericValue !== null && Number.isFinite(res.numericValue)) {
        nextCells[field.key] = res.numericValue;
      } else if (res.display && res.display !== "—") {
        nextCells[field.key] = res.display;
      }
    }

    const workingRec: TableRecord = rollupFields.length > 0 ? { ...rec, cells: nextCells } : rec;
    for (const { field, meta } of formulaFields) {
      const res = evaluateFormulaExpression(
        meta?.formula?.expression ?? "",
        workingRec,
        fields,
        fieldLookupMap,
      );
      computedCellMap.set(`${rec.id}:${field.key}`, {
        kind: "formula",
        display: res.display,
        ok: res.ok,
        error: res.error,
        numericValue: typeof res.value === "number" ? res.value : null,
        value: res.value,
      });
      if (res.ok && res.value !== null && res.value !== undefined) {
        nextCells[field.key] = res.value;
      }
    }
    return { ...rec, cells: nextCells };
  });

  return { enrichedRecords, computedCellMap };
}
