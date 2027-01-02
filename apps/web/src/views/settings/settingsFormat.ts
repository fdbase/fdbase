export function formatNumber(value: number): string {
  return value.toLocaleString('zh-CN');
}

/**
 * Parses an RFC3339 / ISO-8601 timestamp string (including microsecond or
 * nanosecond fractional seconds emitted by Rust `chrono::DateTime<Utc>`) into
 * a valid `Date`, or returns `null` when empty/unparseable.
 */
export function parseIsoTimestamp(
  iso: string | null | undefined,
): Date | null {
  if (!iso) return null;
  const trimmed = iso.trim();
  if (!trimmed) return null;
  // Normalize >3 fractional digits (e.g. .123456Z -> .123Z) for consistent parsing across runtimes.
  const normalized = trimmed.replace(/(\.\d{3})\d+/, '$1');
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDateTime(iso: string | null | undefined): string {
  const date = parseIsoTimestamp(iso);
  if (!date) return '—';
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * Formats an ISO timestamp as concise local/relative Chinese time
 * (e.g. "刚刚", "5 分钟前", "2 小时前", "3 天前", or local date-time).
 * Never leaks raw UTC ISO strings into the UI.
 */
export function formatRelativeDateTime(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  const date = parseIsoTimestamp(iso);
  if (!date) return '—';
  const diffMs = nowMs - date.getTime();
  if (diffMs >= 0 && diffMs < 60_000) {
    return '刚刚';
  }
  if (diffMs >= 60_000 && diffMs < 3_600_000) {
    return `${Math.floor(diffMs / 60_000)} 分钟前`;
  }
  if (diffMs >= 3_600_000 && diffMs < 86_400_000) {
    return `${Math.floor(diffMs / 3_600_000)} 小时前`;
  }
  if (diffMs >= 86_400_000 && diffMs < 7 * 86_400_000) {
    return `${Math.floor(diffMs / 86_400_000)} 天前`;
  }
  return formatDateTime(iso);
}

export function formatJsonDetail(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value);
  }
}
