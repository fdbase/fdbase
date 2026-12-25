/**
 * Pure helpers for Wave 2 AI Native Column execution, selection-to-compute resolution,
 * provenance badge normalization, and hybrid search relevance formatting.
 *
 * Strictly free of `@/` path aliases and `#hex` color literals so `node --test`
 * can import and verify all functions directly.
 */

import type { GridSelectionRange } from "../../lib/tables-ux.ts";
import type { CellSource, CellSourceCitation, TableField, TableRecord } from "../../types.ts";

export type AiFillMode = "selection" | "empty_only" | "all";

export interface TableAiFillResultItem {
  record_id: string;
  field_key: string;
  value?: unknown;
  skipped?: boolean;
  provenance?: CellSource;
  cell_source?: CellSource;
  data_version?: number;
  error?: string;
}

export interface TableAiFillResponse {
  status: "applied" | "approval_required" | string;
  mode?: string;
  updated_count: number;
  skipped_count: number;
  failed_count: number;
  approval_id?: string;
  batch_id?: string;
  locked_fields?: string[];
  message?: string;
  results?: TableAiFillResultItem[];
}

export interface AiSelectionResolution {
  /** All `ai` columns present in the current table view. */
  allAiFields: TableField[];
  /** `ai` columns explicitly intersected by the canvas selection range. */
  intersectedAiFields: TableField[];
  /** Non-AI writable columns intersected by the canvas selection range (usable with prompt_override). */
  intersectedWritableFields: TableField[];
  /** Effective target fields to run (intersected AI fields, else all AI fields, else intersected writable fields when prompt override is used). */
  targetAiFields: TableField[];
  /** True when target fields are writable non-AI columns requiring a custom prompt override. */
  requiresPromptOverride: boolean;
  /** Deduplicated target record IDs covered by selection or checkboxes. */
  recordIds: string[];
  /** Total candidate cells (`recordIds.length * targetAiFields.length`). */
  cellCount: number;
  /** Whether the selection bar should offer AI Fill. */
  canRunAiFill: boolean;
}

export function buildAiCellKey(recordId: string, fieldKey: string): string {
  return `${recordId}:${fieldKey}`;
}

export function collectAiCellKeys(
  recordIds: ReadonlyArray<string>,
  fieldKeys: ReadonlyArray<string>,
): string[] {
  const keys: string[] = [];
  for (const rid of recordIds) {
    for (const fk of fieldKeys) {
      keys.push(buildAiCellKey(rid, fk));
    }
  }
  return keys;
}

const READ_ONLY_FIELD_TYPES = new Set(["formula", "lookup", "rollup", "auto_number"]);

/**
 * Resolves canvas selection ranges and/or checkbox-selected rows into target AI columns & record IDs.
 * Supports both native `ai` columns (1-click run) and writable non-AI columns (run with `prompt_override`).
 */
export function resolveAiSelectionTargets(params: {
  fields: ReadonlyArray<TableField>;
  records: ReadonlyArray<TableRecord>;
  selectionRange: GridSelectionRange | null;
  selectedRowIds?: ReadonlySet<string>;
}): AiSelectionResolution {
  const { fields, records, selectionRange, selectedRowIds } = params;
  const allAiFields = fields.filter((f) => f.type === "ai");
  if (records.length === 0 || fields.length === 0) {
    return {
      allAiFields,
      intersectedAiFields: [],
      intersectedWritableFields: [],
      targetAiFields: [],
      requiresPromptOverride: false,
      recordIds: [],
      cellCount: 0,
      canRunAiFill: false,
    };
  }

  const recordIdSet = new Set<string>();
  const intersectedAiFields: TableField[] = [];
  const intersectedWritableFields: TableField[] = [];
  let isMultiCellSelection = false;

  if (selectionRange) {
    const minRow = Math.max(0, Math.min(selectionRange.startRow, selectionRange.endRow));
    const maxRow = Math.min(
      records.length - 1,
      Math.max(selectionRange.startRow, selectionRange.endRow),
    );
    const minCol = Math.max(0, Math.min(selectionRange.startCol, selectionRange.endCol));
    const maxCol = Math.min(
      fields.length - 1,
      Math.max(selectionRange.startCol, selectionRange.endCol),
    );
    isMultiCellSelection = maxRow > minRow || maxCol > minCol;

    for (let r = minRow; r <= maxRow; r += 1) {
      const rec = records[r];
      if (rec && !rec.locked) recordIdSet.add(rec.id);
    }
    for (let c = minCol; c <= maxCol; c += 1) {
      const field = fields[c];
      if (!field) continue;
      if (field.type === "ai") {
        intersectedAiFields.push(field);
      } else if (!READ_ONLY_FIELD_TYPES.has(field.type)) {
        intersectedWritableFields.push(field);
      }
    }
  }

  if (selectedRowIds && selectedRowIds.size > 0) {
    for (const rec of records) {
      if (selectedRowIds.has(rec.id) && !rec.locked) {
        recordIdSet.add(rec.id);
      }
    }
  }

  const recordIds = Array.from(recordIdSet);
  const isMultiRowOrCheckbox =
    recordIds.length > 1 || (selectedRowIds !== undefined && selectedRowIds.size > 0);
  let targetAiFields: TableField[] = [];
  let requiresPromptOverride = false;

  if (intersectedAiFields.length > 0) {
    targetAiFields = intersectedAiFields;
  } else if (isMultiRowOrCheckbox && allAiFields.length > 0) {
    targetAiFields = allAiFields;
  } else if (isMultiCellSelection && intersectedWritableFields.length > 0) {
    targetAiFields = intersectedWritableFields;
    requiresPromptOverride = true;
  }

  const cellCount = recordIds.length * targetAiFields.length;

  return {
    allAiFields,
    intersectedAiFields,
    intersectedWritableFields,
    targetAiFields,
    requiresPromptOverride,
    recordIds,
    cellCount,
    canRunAiFill: cellCount > 0,
  };
}

/**
 * Collects target record IDs for column-header AI actions (`all` or `empty_only`) on currently loaded rows.
 */
export function collectAiColumnRunCellKeys(
  records: ReadonlyArray<TableRecord>,
  fieldKey: string,
  mode: "all" | "empty_only",
): string[] {
  const keys: string[] = [];
  for (const rec of records) {
    if (rec.locked) continue;
    if (mode === "empty_only") {
      const cur = rec.data?.[fieldKey];
      if (cur !== null && cur !== undefined && String(cur).trim() !== "") {
        continue;
      }
    }
    keys.push(buildAiCellKey(rec.id, fieldKey));
  }
  return keys;
}

/**
 * Applies successful AI fill cell results in-place onto local records and version map.
 * Skips any item with an `error` and leaves untouched rows referentially identical.
 */
export function applyAiFillResultsToRecords(
  records: ReadonlyArray<TableRecord>,
  results: ReadonlyArray<TableAiFillResultItem> | undefined,
  recordVersions?: Map<string, number>,
): { records: TableRecord[]; changedCount: number } {
  if (!results || results.length === 0) {
    return { records: records as TableRecord[], changedCount: 0 };
  }

  const byRecord = new Map<string, TableAiFillResultItem[]>();
  for (const item of results) {
    if (!item.record_id || !item.field_key || item.error || item.skipped) continue;
    const list = byRecord.get(item.record_id);
    if (list) list.push(item);
    else byRecord.set(item.record_id, [item]);
  }
  if (byRecord.size === 0) {
    return { records: records as TableRecord[], changedCount: 0 };
  }

  let changedCount = 0;
  const next = records.map((rec) => {
    const items = byRecord.get(rec.id);
    if (!items || items.length === 0) return rec;
    let nextData = rec.data;
    let nextSources = rec.cell_sources;
    let nextVersion = rec.data_version;

    for (const item of items) {
      if (item.value !== undefined) {
        if (nextData === rec.data) nextData = { ...rec.data };
        nextData[item.field_key] = item.value;
      }
      const prov = item.provenance ?? item.cell_source;
      if (prov) {
        if (!nextSources || nextSources === rec.cell_sources) {
          nextSources = { ...rec.cell_sources };
        }
        nextSources[item.field_key] = prov;
      }
      if (typeof item.data_version === "number" && item.data_version > nextVersion) {
        nextVersion = item.data_version;
      }
      changedCount += 1;
    }

    if (recordVersions && nextVersion > rec.data_version) {
      recordVersions.set(rec.id, nextVersion);
    }

    return {
      ...rec,
      data: nextData,
      ...(nextSources ? { cell_sources: nextSources } : {}),
      data_version: nextVersion,
    };
  });

  return { records: changedCount > 0 ? next : (records as TableRecord[]), changedCount };
}

export interface AiProvenanceCitationItem {
  label: string;
  quote?: string;
  uri?: string;
}

export interface AiProvenanceSummary {
  isAiProvenance: boolean;
  model?: string;
  confidencePct?: number;
  confidenceTone: "destructive" | "warning" | "success";
  citations: AiProvenanceCitationItem[];
  sourceFields: string[];
  promptHash?: string;
  generatedAt?: string;
}

function normalizeCitationEntry(
  entry: string | CellSourceCitation,
): AiProvenanceCitationItem | null {
  if (typeof entry === "string") {
    const clean = entry.trim();
    if (!clean) return null;
    return {
      label: clean.startsWith("fdb://") ? clean.split("/").pop() || clean : clean,
      uri: clean.startsWith("fdb://") ? clean : undefined,
    };
  }
  if (!entry || typeof entry !== "object") return null;
  const label =
    entry.title?.trim() ||
    entry.field_key?.trim() ||
    entry.rel_path?.trim()?.split("/").pop() ||
    entry.quote?.trim()?.slice(0, 32) ||
    entry.snippet?.trim()?.slice(0, 32) ||
    entry.uri?.trim()?.split("/").pop() ||
    "";
  if (!label) return null;
  return {
    label: entry.page ? `${label} p.${entry.page}` : label,
    quote: entry.quote?.trim() || entry.snippet?.trim() || undefined,
    uri: entry.uri?.trim() || undefined,
  };
}

/**
 * Extracts normalized model, confidence, citations, and timestamp chips from a cell's provenance.
 */
export function extractAiProvenanceSummary(source?: CellSource | null): AiProvenanceSummary {
  if (!source) {
    return {
      isAiProvenance: false,
      confidenceTone: "success",
      citations: [],
      sourceFields: [],
    };
  }
  const model =
    typeof source.model === "string" && source.model.trim() ? source.model.trim() : undefined;
  const rawConf =
    typeof source.confidence === "number" && Number.isFinite(source.confidence)
      ? source.confidence
      : undefined;
  const confidencePct =
    rawConf !== undefined
      ? Math.max(0, Math.min(100, Math.round(rawConf <= 1 ? rawConf * 100 : rawConf)))
      : undefined;
  const confidenceTone: "destructive" | "warning" | "success" =
    confidencePct !== undefined && confidencePct < 75
      ? "destructive"
      : confidencePct !== undefined && confidencePct < 85
        ? "warning"
        : "success";

  const citations: AiProvenanceCitationItem[] = [];
  if (Array.isArray(source.citations)) {
    for (const raw of source.citations) {
      const normalized = normalizeCitationEntry(raw);
      if (normalized) citations.push(normalized);
    }
  }
  const sourceFields = Array.isArray(source.source_fields)
    ? source.source_fields.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  const promptHash =
    typeof source.prompt_hash === "string" && source.prompt_hash.trim()
      ? source.prompt_hash.trim()
      : undefined;
  const generatedAt =
    typeof source.generated_at === "string" && source.generated_at.trim()
      ? source.generated_at.trim()
      : typeof source.updated_at === "string" && source.updated_at.trim()
        ? source.updated_at.trim()
        : undefined;

  return {
    isAiProvenance:
      source.source_type === "ai_column" ||
      Boolean(model) ||
      Boolean(promptHash) ||
      citations.length > 0,
    model,
    confidencePct,
    confidenceTone,
    citations,
    sourceFields,
    promptHash,
    generatedAt,
  };
}

/**
 * Formats a hybrid search relevance score for crisp Tone UI badges.
 * Values in (0, 1] format as percentage (e.g. "94%"); higher raw BM25/rank values format to 2 decimals.
 */
export function formatHybridSearchScore(score?: number | null): string | null {
  if (typeof score !== "number" || !Number.isFinite(score) || score <= 0) return null;
  if (score <= 1) {
    return `${Math.max(1, Math.min(100, Math.round(score * 100)))}%`;
  }
  return score.toFixed(2);
}

/**
 * Extracts a concise matched snippet for a table record during search when backend snippet is absent.
 */
export function buildRecordSearchMatchHint(
  record: TableRecord,
  fields: ReadonlyArray<TableField>,
  query: string,
): { fieldName: string; snippet: string } | null {
  if (typeof record.match_snippet === "string" && record.match_snippet.trim()) {
    return { fieldName: "", snippet: record.match_snippet.trim() };
  }
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  for (const field of fields) {
    if (field.sensitive) continue;
    const raw = record.data?.[field.field_key] ?? record.computed?.[field.field_key];
    if (raw === null || raw === undefined) continue;
    const str = typeof raw === "string" ? raw : JSON.stringify(raw);
    const idx = str.toLowerCase().indexOf(needle);
    if (idx >= 0) {
      const start = Math.max(0, idx - 24);
      const end = Math.min(str.length, idx + needle.length + 48);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < str.length ? "…" : "";
      return {
        fieldName: field.name,
        snippet: `${prefix}${str.slice(start, end).trim()}${suffix}`,
      };
    }
  }
  return null;
}
