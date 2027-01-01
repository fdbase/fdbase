import type { DateRangeValue, TableFieldView } from '../../api/types';
import {
  formatCurrencyValue,
  formatSystemTimestamp,
  parseAttachmentList,
  parseLocationValue,
  parseProgressPercent,
  parseRatingConfig,
} from './tableCellFeishuCodecs';
import {
  isComputedField,
  READ_ONLY_STRONG_TYPES,
  resolveStrongFieldType,
} from './tableFieldsContract';

export * from './tableCellFeishuCodecs';

export interface RelationPill {
  id: string;
  label: string;
  uri?: string;
}

export interface MemberPill {
  id: string;
  label: string;
}

const LEGACY_RELATION_RE = /^(.+?)\|(fdb:\/\/.+)$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function parseDateRangeValue(raw: unknown): DateRangeValue | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const start = typeof obj.start === 'string' ? obj.start.trim().slice(0, 10) : '';
    const end = typeof obj.end === 'string' ? obj.end.trim().slice(0, 10) : '';
    const reminderAt =
      typeof obj.reminder_at === 'string' && obj.reminder_at.trim()
        ? obj.reminder_at.trim()
        : null;
    if (!start) return null;
    return { start, end: end || null, reminder_at: reminderAt };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parts = trimmed.split(/\s*(?:~|至|->|—|–|\.\.)\s*/);
    const start = (parts[0] ?? '').trim().slice(0, 10);
    const end = (parts[1] ?? '').trim().slice(0, 10);
    return start ? { start, end: end || null } : null;
  }
  return null;
}

export function extractRelationPills(raw: unknown): RelationPill[] {
  if (raw === null || raw === undefined || raw === '') return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const pills: RelationPill[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const legacy = LEGACY_RELATION_RE.exec(trimmed);
      if (legacy) {
        const uri = legacy[2];
        const idSeg = uri.split('/').pop() ?? trimmed;
        pills.push({ id: idSeg, label: legacy[1].trim() || idSeg, uri });
      } else {
        pills.push({
          id: trimmed,
          label: trimmed.length > 16 ? `${trimmed.slice(0, 8)}…` : trimmed,
        });
      }
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const id =
        typeof obj.id === 'string'
          ? obj.id.trim()
          : typeof obj.record_id === 'string'
            ? obj.record_id.trim()
            : '';
      const label =
        (typeof obj.label === 'string' && obj.label.trim()) ||
        (typeof obj.title === 'string' && obj.title.trim()) ||
        (id.length > 16 ? `${id.slice(0, 8)}…` : id);
      if (id || label) {
        pills.push({
          id: id || label,
          label: label || id,
          uri: typeof obj.uri === 'string' ? obj.uri : undefined,
        });
      }
    }
  }
  return pills;
}

export function extractMemberPills(
  raw: unknown,
  memberNameMap?: ReadonlyMap<string, string>,
): MemberPill[] {
  if (raw === null || raw === undefined || raw === '') return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const pills: MemberPill[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const id = item.trim();
      if (!id) continue;
      const label = memberNameMap?.get(id) ?? (id.length > 16 ? `${id.slice(0, 8)}…` : id);
      pills.push({ id, label });
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const id =
        typeof obj.id === 'string'
          ? obj.id.trim()
          : typeof obj.user_id === 'string'
            ? obj.user_id.trim()
            : '';
      const label =
        (typeof obj.name === 'string' && obj.name.trim()) ||
        (typeof obj.display_name === 'string' && obj.display_name.trim()) ||
        (id ? memberNameMap?.get(id) : undefined) ||
        (id.length > 16 ? `${id.slice(0, 8)}…` : id);
      if (id || label) pills.push({ id: id || label, label: label || id });
    }
  }
  return pills;
}

export function safeDisplayUnknown(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw.toLocaleString('zh-CN') : '';
  if (typeof raw === 'boolean') return raw ? '是' : '否';
  if (Array.isArray(raw)) return raw.map((i) => safeDisplayUnknown(i)).filter(Boolean).join(' · ');
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.start === 'string') {
      const dr = parseDateRangeValue(obj);
      if (dr) return dr.end ? `${dr.start} ~ ${dr.end}` : dr.start;
    }
    if (typeof obj.address === 'string' && obj.address.trim()) return obj.address.trim();
    for (const k of ['label', 'name', 'display_name', 'title', 'id'] as const) {
      if (typeof obj[k] === 'string' && (obj[k] as string).trim()) return (obj[k] as string).trim();
    }
    try {
      return JSON.stringify(obj);
    } catch {
      return '';
    }
  }
  return '';
}

export function formatCellDisplay(
  field: Pick<TableFieldView, 'field_type' | 'options_json'>,
  raw: unknown,
  memberNameMap?: ReadonlyMap<string, string>,
): string {
  const strong = resolveStrongFieldType(field);
  if (strong === 'button') {
    return typeof field.options_json?.label === 'string' && field.options_json.label.trim()
      ? field.options_json.label.trim()
      : '执行';
  }
  if (raw === undefined || raw === null || raw === '') return '';
  if (strong === 'boolean') return raw ? '是' : '否';
  if (strong === 'currency') return formatCurrencyValue(raw, field.options_json);
  if (strong === 'progress') {
    const p = parseProgressPercent(raw, field.options_json);
    return p ? (p.showPercent ? `${p.percent}%` : String(p.value)) : safeDisplayUnknown(raw);
  }
  if (strong === 'rating') {
    const { max } = parseRatingConfig(field.options_json);
    const n = Math.max(0, Math.min(max, Math.round(Number(raw) || 0)));
    return `${n} / ${max}`;
  }
  if (strong === 'location') {
    const loc = parseLocationValue(raw);
    if (!loc) return '';
    if (loc.address) return loc.address;
    if (loc.lat != null && loc.lng != null) return `${loc.lat.toFixed(4)}, ${loc.lng.toFixed(4)}`;
    return '';
  }
  if (strong === 'attachment') return parseAttachmentList(raw).map((a) => a.name).join(' · ');
  if (strong === 'date_range') {
    const dr = parseDateRangeValue(raw);
    return dr ? (dr.end ? `${dr.start} ~ ${dr.end}` : dr.start) : safeDisplayUnknown(raw);
  }
  if (strong === 'member' || strong === 'created_by' || strong === 'updated_by') {
    return extractMemberPills(raw, memberNameMap).map((p) => p.label).join(' · ');
  }
  if (strong === 'relation' || strong === 'bi_relation') {
    return extractRelationPills(raw).map((p) => p.label).join(' · ');
  }
  if (strong === 'created_time' || strong === 'updated_time') return formatSystemTimestamp(raw);
  return safeDisplayUnknown(raw);
}

export type CoerceCellResult =
  | { ok: true; value: unknown; skip?: boolean }
  | { ok: false; error: string };

export function coerceCellValue(
  field: Pick<TableFieldView, 'name' | 'field_type' | 'options_json'>,
  raw: unknown,
): CoerceCellResult {
  const strong = resolveStrongFieldType(field);
  if (READ_ONLY_STRONG_TYPES.has(strong)) return { ok: true, value: undefined, skip: true };
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (strong === 'boolean') {
    if (typeof raw === 'boolean') return { ok: true, value: raw };
    const s = String(raw).trim().toLowerCase();
    return { ok: true, value: s === 'true' || s === '1' || s === 'yes' || s === '是' };
  }
  if (strong === 'number' || strong === 'currency' || strong === 'progress' || strong === 'rating') {
    let n: number;
    if (typeof raw === 'number') n = raw;
    else {
      const s = String(raw).trim().replace(/^[¥$€£,\s]+|[,%\s]+$/g, '');
      if (!s) return { ok: true, value: null };
      n = Number(s.replace(/,/g, ''));
    }
    if (!Number.isFinite(n)) return { ok: false, error: `「${field.name}」请输入有效数字` };
    if (strong === 'rating') {
      const { max } = parseRatingConfig(field.options_json);
      return { ok: true, value: Math.max(0, Math.min(max, Math.round(n))) };
    }
    return { ok: true, value: n };
  }
  if (strong === 'location') return { ok: true, value: parseLocationValue(raw) };
  if (strong === 'attachment') {
    const list = parseAttachmentList(raw);
    return { ok: true, value: Array.isArray(raw) ? list : list.length > 0 ? list : null };
  }
  if (strong === 'date_range') {
    if (typeof raw === 'string' && !raw.trim()) return { ok: true, value: null };
    const parsed = parseDateRangeValue(raw);
    if (!parsed) return { ok: true, value: null };
    if (!isValidIsoDate(parsed.start)) return { ok: false, error: `「${field.name}」开始日期格式需为 YYYY-MM-DD` };
    if (parsed.end && !isValidIsoDate(parsed.end)) return { ok: false, error: `「${field.name}」结束日期格式需为 YYYY-MM-DD` };
    if (parsed.end && parsed.end < parsed.start) return { ok: false, error: `「${field.name}」结束日期不能早于开始日期` };
    const out: DateRangeValue = { start: parsed.start };
    if (parsed.end) out.end = parsed.end;
    if (parsed.reminder_at) out.reminder_at = parsed.reminder_at;
    return { ok: true, value: out };
  }
  if (strong === 'date') {
    const s = String(raw).trim();
    if (!s) return { ok: true, value: null };
    const datePart = s.slice(0, 10);
    return isValidIsoDate(datePart)
      ? { ok: true, value: datePart }
      : { ok: false, error: `「${field.name}」日期格式需为 YYYY-MM-DD` };
  }
  if (strong === 'multi_select') {
    if (Array.isArray(raw)) return { ok: true, value: raw.map((v) => safeDisplayUnknown(v).trim()).filter(Boolean) };
    const s = String(raw).trim();
    return { ok: true, value: s ? s.split(/[,，;|]/).map((i) => i.trim()).filter(Boolean) : [] };
  }
  if (strong === 'member' || strong === 'relation' || strong === 'bi_relation') {
    if (typeof raw === 'object' || Array.isArray(raw)) return { ok: true, value: raw };
    const s = String(raw).trim();
    if (!s) return { ok: true, value: null };
    const multiple =
      strong === 'relation' || strong === 'bi_relation'
        ? field.options_json?.multiple !== false
        : Boolean(field.options_json?.multiple);
    return multiple && /[,，]/.test(s)
      ? { ok: true, value: s.split(/[,，]/).map((i) => i.trim()).filter(Boolean) }
      : { ok: true, value: s };
  }
  if (typeof raw === 'object') return { ok: true, value: raw };
  const str = String(raw).trim();
  return { ok: true, value: str.length > 0 ? str : null };
}

export function buildRecordWritePayload(
  fields: readonly TableFieldView[],
  draft: Record<string, unknown>,
  options: { omitNull?: boolean } = {},
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  const data: Record<string, unknown> = {};
  for (const field of fields) {
    if (isComputedField(field)) continue;
    const res = coerceCellValue(field, draft[field.key]);
    if (!res.ok) return res;
    if (res.skip) continue;
    if (options.omitNull && (res.value === null || res.value === undefined)) continue;
    data[field.key] = res.value;
  }
  return { ok: true, data };
}

export function isSafeExternalHref(
  raw: string,
  kind: 'url' | 'email' | 'phone',
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (kind === 'email') {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? `mailto:${trimmed}` : null;
  }
  if (kind === 'phone') {
    const cleaned = trimmed.replace(/[\s()-]/g, '');
    return /^\+?[0-9]{4,20}$/.test(cleaned) ? `tel:${cleaned}` : null;
  }
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}
