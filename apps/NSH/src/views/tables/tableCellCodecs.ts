/**
 * tableCellCodecs.ts — Cross-platform strong-typed cell codecs:
 * - `multi_select`, `date_range` (`{ start, end?, reminder_at? }` + legacy string),
 * - `member` (`user_id` / `user_id[]` + display-name lookup),
 * - `relation` (`{ id, label }[]` + legacy `"Title|fdb://..."` + UUID arrays),
 * - `formatStrongCellValue` & `cellValueToEditableText` (zero `"[object Object]"`).
 */
import { resolvedBcp47, t } from "../../lib/i18n";
import type {
  TableCellValue,
  TableDateRangeValue,
  TableField,
  TableRecord,
  TableRelationRef,
} from "../../lib/types";
import type { RelationLinkItem } from "../workspace/workspaceData";
import {
  type DateRangeValue,
  type ExtendedFieldMeta,
  isComputedOrSystemField,
  resolveExtendedFieldKind,
  type SpaceMemberOption,
} from "./tableFieldTypes";
import {
  computeProgressPercent,
  formatCurrencyValue,
  formatIsoTimestampShort,
  formatLocationValue,
  parseAttachmentItems,
  parseGroupEntries,
  parseLookupValues,
  parseRatingValue,
} from "./tableFeishuCodecs";

export interface ParsedRelationItem extends RelationLinkItem {
  recordId?: string | null;
  tableId?: string | null;
}

export interface MemberEntry {
  id: string;
  label?: string;
}

function parseTargetUriLite(uri: string | null | undefined): {
  space: string | null;
  kind: string | null;
  targetId: string | null;
  recordId: string | null;
} {
  if (!uri) return { space: null, kind: null, targetId: null, recordId: null };
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith("fdb://")) {
    return { space: null, kind: null, targetId: null, recordId: null };
  }
  const hashIdx = trimmed.indexOf("#");
  const fragment = hashIdx >= 0 ? decodeURIComponent(trimmed.slice(hashIdx + 1).trim()) : null;
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const queryIdx = withoutHash.indexOf("?");
  const body = (queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash).slice(6);
  const segs = body.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  if (segs.length < 3) return { space: null, kind: null, targetId: null, recordId: null };

  // Shape 1: fdb://space/<space>/table(s)/<tid>[/record(s)/<rid>]
  const hasSpacePrefix = segs[0].toLowerCase() === "space" && segs.length >= 4;
  const space = hasSpacePrefix ? segs[1] : segs[0];
  const rest = hasSpacePrefix ? segs.slice(2) : segs.slice(1);
  const head = rest[0]?.toLowerCase() ?? "";

  // Shape 4: fdb://<space>/tables/record/<rid>#<tid>
  if ((head === "table" || head === "tables") && rest[1]?.toLowerCase() === "record" && rest[2]) {
    return { space, kind: "tables", targetId: fragment || null, recordId: rest[2] };
  }
  // Shape 3: fdb://<space>/tables/table/<tid>[/record(s)/<rid>]
  if ((head === "table" || head === "tables") && rest[1]?.toLowerCase() === "table" && rest[2]) {
    const rid = (rest[3]?.toLowerCase() === "record" || rest[3]?.toLowerCase() === "records") ? (rest[4] ?? null) : null;
    return { space, kind: "tables", targetId: rest[2], recordId: rid };
  }
  // Shape 2: fdb://<space>/<kind>/<tid>[/record(s)/<rid>]
  const rid = (rest[2]?.toLowerCase() === "record" || rest[2]?.toLowerCase() === "records") ? (rest[3] ?? null) : null;
  return { space, kind: head || null, targetId: rest[1] ?? null, recordId: rid };
}

function getRecordTitleLite(record: TableRecord, fields: readonly TableField[]): string {
  if (record.title && record.title.trim()) return record.title.trim();
  const firstText = fields.find((f) => f.type === "text") ?? fields[0];
  if (firstText) {
    const val = record.cells[firstText.key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  return t("tables.recordFallback", { id: record.id.slice(0, 8) });
}

/* ── Multi-Select ────────────────────────────────────────────────────── */

export function normalizeMultiSelectValues(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const v of raw) {
      if (typeof v === "string") {
        const s = v.trim();
        if (s) out.push(s);
      } else if (v && typeof v === "object") {
        const rec = v as Record<string, unknown>;
        const lbl = rec.label ?? rec.value ?? rec.name;
        if (typeof lbl === "string" && lbl.trim()) out.push(lbl.trim());
      } else if (typeof v === "number" || typeof v === "boolean") {
        out.push(String(v));
      }
    }
    return out;
  }
  if (typeof raw === "string" && raw.trim()) {
    return raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

/* ── Date Range ──────────────────────────────────────────────────────── */

export function parseDateRangeValue(raw: unknown): DateRangeValue {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const rem =
      typeof obj.reminder_at === "string" && obj.reminder_at.trim()
        ? obj.reminder_at.trim()
        : typeof obj.reminder === "string" && obj.reminder.trim()
          ? obj.reminder.trim()
          : undefined;
    return {
      start: typeof obj.start === "string" ? obj.start.trim() : "",
      end: typeof obj.end === "string" ? obj.end.trim() : "",
      ...(rem ? { reminder: rem } : {}),
    };
  }
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { start: "", end: "" };

  let mainPart = text;
  let reminder: string | undefined;
  const pipeIdx = text.indexOf("|");
  if (pipeIdx >= 0) {
    mainPart = text.slice(0, pipeIdx).trim();
    const tail = text.slice(pipeIdx + 1).trim();
    const remMatch = /^remind\s*:\s*(.+)$/i.exec(tail);
    if (remMatch?.[1]) reminder = remMatch[1].trim();
  }
  const rangeParts = mainPart.split(/\s*(?:~|to|\.\.)\s*/i);
  return {
    start: (rangeParts[0] ?? "").trim(),
    end: (rangeParts[1] ?? "").trim(),
    ...(reminder ? { reminder } : {}),
  };
}

export function serializeDateRangeValue(val: DateRangeValue): TableDateRangeValue | null {
  const start = val.start.trim();
  const end = val.end.trim();
  const reminderAt = val.reminder?.trim() ?? "";
  if (!start && !end && !reminderAt) return null;
  return {
    start: start || end,
    ...(end ? { end } : {}),
    ...(reminderAt ? { reminder_at: reminderAt } : {}),
  };
}

export function formatDateRangeValue(val: DateRangeValue): string {
  const start = val.start.trim();
  const end = val.end.trim();
  const reminder = val.reminder?.trim() ?? "";
  if (!start && !end && !reminder) return "";
  const base = start && end ? `${start} ~ ${end}` : start || end;
  return reminder ? `${base} | remind:${reminder}` : base;
}

/* ── Member ──────────────────────────────────────────────────────────── */

export function parseMemberEntries(raw: unknown): MemberEntry[] {
  if (raw === null || raw === undefined || raw === "") return [];
  if (Array.isArray(raw)) {
    const out: MemberEntry[] = [];
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        out.push({ id: item.trim() });
      } else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const id = String(obj.id ?? obj.user_id ?? obj.name ?? "").trim();
        const label =
          typeof obj.name === "string"
            ? obj.name.trim()
            : typeof obj.display_name === "string"
              ? obj.display_name.trim()
              : undefined;
        if (id) out.push({ id, ...(label ? { label } : {}) });
      }
    }
    return out;
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const id = String(obj.id ?? obj.user_id ?? obj.name ?? "").trim();
    const label =
      typeof obj.name === "string"
        ? obj.name.trim()
        : typeof obj.display_name === "string"
          ? obj.display_name.trim()
          : undefined;
    return id ? [{ id, ...(label ? { label } : {}) }] : [];
  }
  if (typeof raw === "string") {
    return raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean).map((id) => ({ id }));
  }
  return [];
}

export function parseMemberValues(raw: unknown): string[] {
  return parseMemberEntries(raw).map((m) => m.id);
}

export function resolveMemberDisplayName(
  entry: MemberEntry | string,
  spaceMembers?: readonly SpaceMemberOption[],
): string {
  const id = typeof entry === "string" ? entry : entry.id;
  const fallbackLabel = typeof entry === "string" ? undefined : entry.label;
  if (spaceMembers && spaceMembers.length > 0) {
    const byId = spaceMembers.find((m) => m.id === id);
    if (byId) return byId.name;
    const byName = spaceMembers.find((m) => m.name.toLowerCase() === id.toLowerCase());
    if (byName) return byName.name;
  }
  return fallbackLabel || id;
}

export function serializeMemberValue(
  memberIds: readonly string[],
  allowMultiple: boolean,
): string | string[] | null {
  const cleaned = [...new Set(memberIds.map((m) => m.trim()).filter(Boolean))];
  if (cleaned.length === 0) return null;
  return allowMultiple ? cleaned : cleaned[0];
}

export function memberInitial(label: string): string {
  const clean = label.trim();
  return clean ? clean.slice(0, 1).toUpperCase() : "?";
}

/* ── Relation ────────────────────────────────────────────────────────── */

export function formatRelationRecordToken(
  spaceId: string,
  targetTableId: string,
  record: TableRecord,
  targetFields: readonly TableField[],
): string {
  const title = getRecordTitleLite(record, targetFields).replace(/[|,]/g, " ").trim();
  const uri = `fdb://${encodeURIComponent(spaceId)}/tables/${encodeURIComponent(targetTableId)}/records/${encodeURIComponent(record.id)}`;
  return `${title || record.id.slice(0, 8)}|${uri}`;
}

export function parseRelationEntries(
  raw: unknown,
  opts?: {
    spaceId?: string;
    targetTableId?: string | null;
    targetFields?: readonly TableField[];
    relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
  },
): ParsedRelationItem[] {
  if (raw === null || raw === undefined || raw === "") return [];

  const lookupLabel = (recordId: string, tableId?: string | null): string | null => {
    const map = opts?.relatedRecordsByTable;
    if (!map) return null;
    const pool = tableId ? (map[tableId] ?? []) : Object.values(map).flat();
    const hit = pool.find((r) => r.id === recordId);
    return hit ? getRecordTitleLite(hit, opts?.targetFields ?? []) : null;
  };

  const makeUri = (recordId: string, tableId?: string | null): string | null => {
    if (!tableId) return null;
    return `fdb://${encodeURIComponent(opts?.spaceId ?? "default")}/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`;
  };

  const items: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === "object"
      ? [raw]
      : String(raw).split(/[,，]/).map((s) => s.trim()).filter(Boolean);

  const out: ParsedRelationItem[] = [];
  for (const item of items) {
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      if (!id) continue;
      const explicitLabel = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : null;
      const tableId =
        typeof obj.table_id === "string" && obj.table_id.trim()
          ? obj.table_id.trim()
          : (opts?.targetTableId ?? null);
      out.push({
        label: explicitLabel ?? lookupLabel(id, tableId) ?? id.slice(0, 8),
        uri: makeUri(id, tableId),
        raw: id,
        recordId: id,
        tableId,
      });
      continue;
    }
    if (typeof item !== "string") continue;
    const entry = item.trim();
    if (!entry) continue;

    const pipeIdx = entry.indexOf("|");
    if (pipeIdx > 0) {
      const left = entry.slice(0, pipeIdx).trim();
      const right = entry.slice(pipeIdx + 1).trim();
      if (right.startsWith("fdb://")) {
        const parsed = parseTargetUriLite(right);
        out.push({
          label: left || parsed.recordId || right,
          uri: right,
          raw: entry,
          recordId: parsed.recordId,
          tableId: parsed.targetId,
        });
        continue;
      }
    }

    const wikiMatch = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(entry);
    if (wikiMatch) {
      out.push({
        label: wikiMatch[2]?.trim() || wikiMatch[1].trim(),
        uri: null,
        raw: entry,
        recordId: null,
        tableId: null,
      });
      continue;
    }

    if (entry.startsWith("fdb://")) {
      const parsed = parseTargetUriLite(entry);
      const resolved = parsed.recordId
        ? (lookupLabel(parsed.recordId, parsed.targetId) ?? `${parsed.kind ?? "item"}:${parsed.recordId.slice(0, 8)}`)
        : (parsed.targetId ?? entry);
      out.push({
        label: resolved,
        uri: entry,
        raw: entry,
        recordId: parsed.recordId,
        tableId: parsed.targetId,
      });
      continue;
    }

    out.push({
      label: lookupLabel(entry, opts?.targetTableId) ?? entry,
      uri: makeUri(entry, opts?.targetTableId),
      raw: entry,
      recordId: entry,
      tableId: opts?.targetTableId ?? null,
    });
  }
  return out;
}

export function extractRelationRecordIds(raw: unknown): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const e of parseRelationEntries(raw)) {
    const id = e.recordId || e.raw;
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export function serializeRelationRefs(refs: readonly TableRelationRef[]): TableRelationRef[] | null {
  const seen = new Set<string>();
  const out: TableRelationRef[] = [];
  for (const ref of refs) {
    const id = ref.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, ...(ref.label?.trim() ? { label: ref.label.trim() } : {}) });
  }
  return out.length > 0 ? out : null;
}

/* ── Safe Cell Formatting (ZERO "[object Object]") ───────────────────── */

export function formatStrongCellValue(
  field: TableField,
  raw: unknown,
  opts?: {
    meta?: ExtendedFieldMeta | null;
    spaceMembers?: readonly SpaceMemberOption[];
    relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
    targetFields?: readonly TableField[];
  },
): string {
  if (raw === null || raw === undefined || raw === "") return "";
  const kind = resolveExtendedFieldKind(field, opts?.meta);
  if (kind === "boolean") return raw ? t("common.yes") : t("common.no");
  if (kind === "number" && typeof raw === "number") {
    return Number.isFinite(raw) ? raw.toLocaleString(resolvedBcp47()) : "";
  }
  if (kind === "currency") return formatCurrencyValue(raw, opts?.meta);
  if (kind === "progress") return computeProgressPercent(raw, opts?.meta).label;
  if (kind === "rating") {
    const { score, max } = parseRatingValue(raw, opts?.meta);
    return score > 0 ? `${score}/${max}` : "";
  }
  if (kind === "location") return formatLocationValue(raw);
  if (kind === "attachment") {
    return parseAttachmentItems(raw)
      .map((a) => a.name)
      .join(" · ");
  }
  if (kind === "group") {
    return parseGroupEntries(raw)
      .map((g) => g.name || g.id)
      .join(" · ");
  }
  if (kind === "lookup") return parseLookupValues(raw).join(" · ");
  if (kind === "created_time" || kind === "updated_time") {
    return formatIsoTimestampShort(String(raw));
  }
  if (kind === "created_by" || kind === "updated_by") {
    const id = String(raw).trim();
    return opts?.spaceMembers?.find((m) => m.id === id)?.name ?? id;
  }
  if (kind === "button") return opts?.meta?.button?.label ?? "";
  if (kind === "date_range") return formatDateRangeValue(parseDateRangeValue(raw));
  if (kind === "member") {
    return parseMemberEntries(raw)
      .map((e) => resolveMemberDisplayName(e, opts?.spaceMembers))
      .join(" · ");
  }
  if (kind === "relation" || kind === "bi_relation") {
    return parseRelationEntries(raw, {
      targetTableId: opts?.meta?.relationTarget ?? field.relation_target,
      relatedRecordsByTable: opts?.relatedRecordsByTable,
      targetFields: opts?.targetFields,
    })
      .map((l) => l.label)
      .join(" · ");
  }
  if (kind === "multi_select") return normalizeMultiSelectValues(raw).join(" · ");
  if (kind === "select" || kind === "stage") {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      return String(obj.label ?? obj.value ?? obj.name ?? "");
    }
    return String(raw);
  }
  if (Array.isArray(raw)) {
    return raw
      .map((item) =>
        item && typeof item === "object"
          ? String((item as Record<string, unknown>).label ?? (item as Record<string, unknown>).name ?? (item as Record<string, unknown>).id ?? JSON.stringify(item))
          : String(item),
      )
      .filter(Boolean)
      .join(" · ");
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.start === "string") return formatDateRangeValue(parseDateRangeValue(obj));
    if (typeof obj.label === "string") return obj.label;
    if (typeof obj.name === "string") return obj.name;
    if (typeof obj.id === "string") return obj.id;
    return JSON.stringify(obj);
  }
  return String(raw);
}

export function cellValueToEditableText(
  raw: TableCellValue | unknown,
  field?: TableField | null,
  meta?: ExtendedFieldMeta | null,
): string {
  if (raw === null || raw === undefined) return "";
  if (field) {
    const kind = resolveExtendedFieldKind(field, meta);
    if (kind === "date_range") return formatDateRangeValue(parseDateRangeValue(raw));
    if (kind === "multi_select") return normalizeMultiSelectValues(raw).join(", ");
    if (kind === "member") return parseMemberValues(raw).join(", ");
    if (kind === "relation" || kind === "bi_relation") return parseRelationEntries(raw).map((l) => l.raw).join(", ");
    if (kind === "location") return formatLocationValue(raw);
    if (kind === "attachment") return parseAttachmentItems(raw).map((a) => a.name).join(", ");
    if (kind === "group") return parseGroupEntries(raw).map((g) => g.name || g.id).join(", ");
    if (kind === "lookup") return parseLookupValues(raw).join(", ");
  }
  if (Array.isArray(raw)) {
    return raw
      .map((item) =>
        item && typeof item === "object"
          ? String((item as Record<string, unknown>).label ?? (item as Record<string, unknown>).id ?? "")
          : String(item),
      )
      .filter(Boolean)
      .join(", ");
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.start === "string") return formatDateRangeValue(parseDateRangeValue(obj));
    if (typeof obj.label === "string") return obj.label;
    if (typeof obj.name === "string") return obj.name;
    if (typeof obj.id === "string") return obj.id;
    return JSON.stringify(obj);
  }
  return String(raw);
}

/**
 * Strips read-only computed, system-managed, and button (`rollup`, `formula`, `lookup`,
 * `created_time`, `updated_time`, `created_by`, `updated_by`, `auto_number`, `button`) keys
 * from a PATCH `data` payload, and when `baselineCells` is provided emits ONLY changed keys.
 */
export function sanitizePartialRecordPatch(
  cells: Readonly<Record<string, unknown>> | undefined,
  fields: readonly TableField[],
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>,
  baselineCells?: Readonly<Record<string, unknown>>,
): TableRecord["cells"] {
  if (!cells) return {};
  const computedKeys = new Set<string>();
  for (const field of fields) {
    const kind = resolveExtendedFieldKind(field, fieldMetaByKey?.[field.key]);
    if (isComputedOrSystemField(kind)) computedKeys.add(field.key);
  }
  const out: TableRecord["cells"] = {};
  for (const [key, val] of Object.entries(cells)) {
    if (computedKeys.has(key)) continue;
    if (baselineCells && JSON.stringify(baselineCells[key] ?? null) === JSON.stringify(val ?? null)) {
      continue;
    }
    out[key] = val as TableRecord["cells"][string];
  }
  return out;
}
