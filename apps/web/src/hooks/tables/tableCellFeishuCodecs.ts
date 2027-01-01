import type { AttachmentItem, LocationValue } from '../../api/types';

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|svg|bmp)(?:$|\?)/i;

const CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: '¥',
  RMB: '¥',
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  HKD: 'HK$',
  TWD: 'NT$',
  KRW: '₩',
};

export function getCurrencySymbol(code?: string | null): string {
  if (!code) return '¥';
  const upper = code.trim().toUpperCase();
  return CURRENCY_SYMBOLS[upper] ?? `${upper} `;
}

export function formatCurrencyValue(
  raw: unknown,
  options?: Record<string, unknown>,
): string {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(n)) return '';
  const code = typeof options?.currency_code === 'string' ? options.currency_code : 'CNY';
  const precRaw = typeof options?.precision === 'number' ? options.precision : 2;
  const precision = Math.max(0, Math.min(8, Math.round(precRaw)));
  const symbol = getCurrencySymbol(code);
  const formatted = n.toLocaleString('zh-CN', {
    minimumFractionDigits: precision,
    maximumFractionDigits: precision,
  });
  return `${symbol}${formatted}`;
}

export function parseProgressPercent(
  raw: unknown,
  options?: Record<string, unknown>,
): { value: number; min: number; max: number; percent: number; showPercent: boolean } | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n)) return null;
  const min = typeof options?.min === 'number' && Number.isFinite(options.min) ? options.min : 0;
  const maxRaw = typeof options?.max === 'number' && Number.isFinite(options.max) ? options.max : 100;
  const max = maxRaw > min ? maxRaw : min + 100;
  const clamped = Math.max(min, Math.min(max, n));
  const percent = Math.round(((clamped - min) / (max - min)) * 100);
  const showPercent = options?.show_percent !== false;
  return { value: n, min, max, percent, showPercent };
}

export function parseRatingConfig(options?: Record<string, unknown>): {
  max: number;
  icon: 'star' | 'heart' | 'flame';
} {
  const maxRaw = typeof options?.max === 'number' ? options.max : 5;
  const max = Math.max(1, Math.min(10, Math.round(maxRaw)));
  const iconRaw = typeof options?.icon === 'string' ? options.icon.trim() : 'star';
  const icon = iconRaw === 'heart' || iconRaw === 'flame' ? iconRaw : 'star';
  return { max, icon };
}

export function parseLocationValue(raw: unknown): LocationValue | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string') {
    const address = raw.trim();
    return address ? { address } : null;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const address = typeof obj.address === 'string' ? obj.address.trim() : '';
    const lat = typeof obj.lat === 'number' && Number.isFinite(obj.lat) ? obj.lat : null;
    const lng = typeof obj.lng === 'number' && Number.isFinite(obj.lng) ? obj.lng : null;
    if (!address && lat === null && lng === null) return null;
    return {
      ...(address ? { address } : {}),
      ...(lat !== null ? { lat } : {}),
      ...(lng !== null ? { lng } : {}),
    };
  }
  return null;
}

export function isSafeAttachmentUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return /^https?:\/\//i.test(trimmed) || (trimmed.startsWith('/') && !trimmed.startsWith('//'));
}

export function isImageAttachment(item: AttachmentItem): boolean {
  if (item.mime_type && item.mime_type.toLowerCase().startsWith('image/')) return true;
  return IMAGE_EXT_RE.test(item.url) || IMAGE_EXT_RE.test(item.name);
}

export function parseAttachmentList(raw: unknown): AttachmentItem[] {
  if (raw === null || raw === undefined || raw === '') return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: AttachmentItem[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (isSafeAttachmentUrl(trimmed)) {
        out.push({ name: trimmed.split('/').pop()?.split('?')[0] || '附件', url: trimmed });
      }
      continue;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const url = typeof obj.url === 'string' ? obj.url.trim() : '';
      const fileId = typeof obj.file_id === 'string' ? obj.file_id.trim() : undefined;
      const resolvedUrl =
        url || (fileId ? `/api/v1/kb/documents/${encodeURIComponent(fileId)}/download` : '');
      if (!resolvedUrl || !isSafeAttachmentUrl(resolvedUrl)) continue;
      const name =
        (typeof obj.name === 'string' && obj.name.trim()) ||
        resolvedUrl.split('/').pop()?.split('?')[0] ||
        '附件';
      out.push({
        ...(fileId ? { file_id: fileId } : {}),
        name,
        url: resolvedUrl,
        ...(typeof obj.mime_type === 'string' ? { mime_type: obj.mime_type } : {}),
        ...(typeof obj.size === 'number' && Number.isFinite(obj.size) ? { size: obj.size } : {}),
      });
    }
  }
  return out;
}

export function formatSystemTimestamp(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  return dt.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}
