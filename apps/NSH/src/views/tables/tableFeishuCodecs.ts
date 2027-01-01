/**
 * tableFeishuCodecs.ts — Codecs & formatters for the 18 Feishu Bitable strong field types:
 * currency, progress, rating, phone, barcode, location, attachment, stage, group,
 * bi_relation, lookup, system columns (created_time/updated_time/created_by/updated_by/auto_number),
 * button, and ai_field.
 */
import { resolvedBcp47 } from "../../lib/i18n";
import type {
  TableAttachmentItem,
  TableField,
  TableGroupRef,
  TableLocationValue,
  TableRecord,
} from "../../lib/types";
import type { ExtendedFieldKind, ExtendedFieldMeta, SpaceMemberOption } from "./tableFieldTypes";

const CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: "¥",
  RMB: "¥",
  USD: "$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  HKD: "HK$",
  SGD: "S$",
  AUD: "A$",
  CAD: "C$",
};

export function currencySymbolForCode(code?: string): string {
  const norm = (code ?? "CNY").trim().toUpperCase();
  return CURRENCY_SYMBOLS[norm] ?? `${norm} `;
}

export function formatCurrencyValue(raw: unknown, meta?: ExtendedFieldMeta | null): string {
  if (raw === null || raw === undefined || raw === "") return "";
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return String(raw);
  const code = meta?.currency?.currencyCode ?? "CNY";
  const precision = meta?.currency?.precision ?? 2;
  const symbol = currencySymbolForCode(code);
  const formatted = n.toLocaleString(resolvedBcp47(), {
    minimumFractionDigits: precision,
    maximumFractionDigits: precision,
  });
  return `${symbol}${formatted}`;
}

export function computeProgressPercent(raw: unknown, meta?: ExtendedFieldMeta | null): {
  numeric: number | null;
  percent: number;
  label: string;
} {
  if (raw === null || raw === undefined || raw === "") {
    return { numeric: null, percent: 0, label: "" };
  }
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return { numeric: null, percent: 0, label: String(raw) };
  const min = meta?.progress?.min ?? 0;
  const max = meta?.progress?.max ?? 100;
  const span = max - min;
  const ratio = span > 0 ? (n - min) / span : 0;
  const clamped = Math.max(0, Math.min(1, ratio));
  const pct = Math.round(clamped * 100);
  const showPercent = meta?.progress?.showPercent ?? true;
  return {
    numeric: n,
    percent: pct,
    label: showPercent ? `${pct}%` : `${n}`,
  };
}

export function parseRatingValue(raw: unknown, meta?: ExtendedFieldMeta | null): {
  score: number;
  max: number;
} {
  const max = Math.max(1, Math.min(10, meta?.rating?.max ?? 5));
  if (raw === null || raw === undefined || raw === "") return { score: 0, max };
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return { score: 0, max };
  return { score: Math.max(0, Math.min(max, Math.round(n))), max };
}

export function parseLocationValue(raw: unknown): TableLocationValue | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? { address: trimmed } : null;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const address = typeof obj.address === "string" ? obj.address.trim() : "";
    const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : undefined;
    const lat = typeof obj.lat === "number" && Number.isFinite(obj.lat) ? obj.lat : undefined;
    const lng = typeof obj.lng === "number" && Number.isFinite(obj.lng) ? obj.lng : undefined;
    if (!address && !name) return null;
    return {
      address: address || name || "",
      ...(name ? { name } : {}),
      ...(lat !== undefined ? { lat } : {}),
      ...(lng !== undefined ? { lng } : {}),
    };
  }
  return null;
}

export function serializeLocationValue(val: TableLocationValue | null): TableLocationValue | null {
  if (!val) return null;
  const address = val.address.trim();
  if (!address) return null;
  return {
    address,
    ...(val.name?.trim() ? { name: val.name.trim() } : {}),
    ...(typeof val.lat === "number" && Number.isFinite(val.lat) ? { lat: val.lat } : {}),
    ...(typeof val.lng === "number" && Number.isFinite(val.lng) ? { lng: val.lng } : {}),
  };
}

export function formatLocationValue(raw: unknown): string {
  const loc = parseLocationValue(raw);
  if (!loc) return "";
  if (loc.name && loc.address && loc.name !== loc.address) return `${loc.name} · ${loc.address}`;
  return loc.name || loc.address;
}

export function parseAttachmentItems(raw: unknown): TableAttachmentItem[] {
  if (!Array.isArray(raw)) return [];
  const out: TableAttachmentItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    const url = typeof obj.url === "string" ? obj.url.trim() : "";
    if (!name || !url) continue;
    out.push({
      name,
      url,
      ...(typeof obj.file_id === "string" && obj.file_id.trim() ? { file_id: obj.file_id.trim() } : {}),
      ...(typeof obj.mime_type === "string" && obj.mime_type.trim() ? { mime_type: obj.mime_type.trim() } : {}),
      ...(typeof obj.size === "number" && Number.isFinite(obj.size) ? { size: obj.size } : {}),
    });
  }
  return out;
}

export function serializeAttachmentItems(items: readonly TableAttachmentItem[]): TableAttachmentItem[] | null {
  const cleaned = items.filter((i) => i.name.trim() && i.url.trim());
  return cleaned.length > 0 ? cleaned : null;
}

export function isImageAttachment(item: TableAttachmentItem): boolean {
  if (item.mime_type && item.mime_type.toLowerCase().startsWith("image/")) return true;
  return /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(item.name) || /\.(png|jpe?g|gif|webp|avif|svg)(\?|$)/i.test(item.url);
}

/** Finds the first image attachment URL on a record for Gallery card cover rendering. */
export function extractRecordCoverAttachmentUrl(
  record: TableRecord,
  fields: readonly TableField[],
  fieldMetaByKey?: Readonly<Record<string, ExtendedFieldMeta>>,
  preferredCoverFieldKey?: string | null,
): string | null {
  const candidates: TableField[] = [];
  if (preferredCoverFieldKey) {
    const pref = fields.find((f) => f.key === preferredCoverFieldKey);
    if (pref) candidates.push(pref);
  }
  for (const f of fields) {
    const sem = fieldMetaByKey?.[f.key]?.semanticType ?? f.semantic_type ?? f.options_json?.semantic_type;
    if (sem === "attachment" && !candidates.some((c) => c.key === f.key)) {
      candidates.push(f);
    }
  }
  for (const f of candidates) {
    const items = parseAttachmentItems(record.cells[f.key]);
    const img = items.find(isImageAttachment);
    if (img) return img.url;
  }
  return null;
}

export function parseGroupEntries(raw: unknown): TableGroupRef[] {
  if (raw === null || raw === undefined || raw === "") return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out: TableGroupRef[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      out.push({ id: item.trim(), name: item.trim() });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : undefined;
      if (id) out.push({ id, ...(name ? { name } : {}) });
    }
  }
  return out;
}

export function serializeGroupEntries(entries: readonly TableGroupRef[]): TableGroupRef[] | null {
  const seen = new Set<string>();
  const out: TableGroupRef[] = [];
  for (const e of entries) {
    const id = e.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, ...(e.name?.trim() ? { name: e.name.trim() } : {}) });
  }
  return out.length > 0 ? out : null;
}

export function formatAutoNumberClient(
  meta: ExtendedFieldMeta | null | undefined,
  rowSeq: number | null | undefined,
  createdAt?: string,
): string {
  const seq = typeof rowSeq === "number" && Number.isFinite(rowSeq) ? Math.max(0, Math.trunc(rowSeq)) : 0;
  const digits = Math.max(1, Math.min(12, meta?.autoNumber?.digits ?? 4));
  const prefix = meta?.autoNumber?.prefix ?? "";
  const suffix = meta?.autoNumber?.suffix ?? "";
  const padded = String(seq).padStart(digits, "0");
  if (meta?.autoNumber?.includeDate) {
    const dt = createdAt ? new Date(createdAt) : new Date();
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const d = String(dt.getUTCDate()).padStart(2, "0");
    return `${prefix}${y}${m}${d}-${padded}${suffix}`;
  }
  return `${prefix}${padded}${suffix}`;
}

export function formatSystemFieldDisplay(
  kind: ExtendedFieldKind,
  record: TableRecord,
  rawCell: unknown,
  meta?: ExtendedFieldMeta | null,
  spaceMembers?: readonly SpaceMemberOption[],
): string {
  if (rawCell !== null && rawCell !== undefined && rawCell !== "") {
    if (kind === "created_by" || kind === "updated_by") {
      const id = String(rawCell).trim();
      const hit = spaceMembers?.find((m) => m.id === id);
      return hit ? hit.name : id;
    }
    if (kind === "created_time" || kind === "updated_time") {
      return formatIsoTimestampShort(String(rawCell));
    }
    return String(rawCell);
  }
  if (kind === "created_time") return formatIsoTimestampShort(record.created_at);
  if (kind === "updated_time") return formatIsoTimestampShort(record.updated_at);
  if (kind === "created_by") {
    const id = record.created_by ?? "";
    if (!id) return "";
    return spaceMembers?.find((m) => m.id === id)?.name ?? id;
  }
  if (kind === "updated_by") {
    const id = record.updated_by ?? "";
    if (!id) return "";
    return spaceMembers?.find((m) => m.id === id)?.name ?? id;
  }
  if (kind === "auto_number") {
    return typeof record.row_seq === "number"
      ? formatAutoNumberClient(meta, record.row_seq, record.created_at)
      : "";
  }
  return "";
}

export function formatIsoTimestampShort(raw?: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const dt = new Date(trimmed);
  if (Number.isNaN(dt.getTime())) return trimmed.slice(0, 16);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

export function parseLookupValues(raw: unknown): string[] {
  if (raw === null || raw === undefined || raw === "") return [];
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (item === null || item === undefined) return "";
        if (typeof item === "object") {
          const obj = item as Record<string, unknown>;
          return String(obj.label ?? obj.name ?? obj.address ?? obj.id ?? JSON.stringify(obj));
        }
        return String(item);
      })
      .filter(Boolean);
  }
  return [String(raw)];
}
