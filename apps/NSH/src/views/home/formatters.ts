/**
 * Bilingual humanization formatters for Home Canvas widgets (ADR-0004 T4).
 *
 * Converts raw Cron expressions, event trigger identifiers, machine status
 * enums, timestamps, and large numeric metrics into natural localized copy
 * via the reactive i18n engine (`t()` / `resolvedLocale()`).
 */
import { type MessageKey, resolvedLocale, t } from "../../lib/i18n";

export type HumanizedBadgeTone = "neutral" | "success" | "warning" | "danger";

export interface HumanizedBadge {
  label: string;
  tone?: HumanizedBadgeTone;
}

const WEEKDAY_NAME_TO_INDEX: Readonly<Record<string, number>> = {
  "0": 0,
  "7": 0,
  sun: 0,
  "1": 1,
  mon: 1,
  "2": 2,
  tue: 2,
  "3": 3,
  wed: 3,
  "4": 4,
  thu: 4,
  "5": 5,
  fri: 5,
  "6": 6,
  sat: 6,
};

const WEEKDAY_KEYS: readonly MessageKey[] = [
  "widget.schedule.weekday.0",
  "widget.schedule.weekday.1",
  "widget.schedule.weekday.2",
  "widget.schedule.weekday.3",
  "widget.schedule.weekday.4",
  "widget.schedule.weekday.5",
  "widget.schedule.weekday.6",
];

const EVENT_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  "table.record.created": "widget.schedule.event.tableRecordCreated",
  "table.record.updated": "widget.schedule.event.tableRecordUpdated",
  "table.record.deleted": "widget.schedule.event.tableRecordDeleted",
  "kb.document.updated": "widget.schedule.event.kbDocumentUpdated",
  "kb.document.created": "widget.schedule.event.kbDocumentCreated",
  "meeting.completed": "widget.schedule.event.meetingCompleted",
  "approval.requested": "widget.schedule.event.approvalRequested",
  "webhook.received": "widget.schedule.event.webhookReceived",
};

const EN_SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

interface BadgeMeta {
  key: MessageKey;
  tone: HumanizedBadgeTone;
}

const BADGE_STATUS_MAP: Readonly<Record<string, BadgeMeta>> = {
  succeeded: { key: "widget.badge.succeeded", tone: "success" },
  completed: { key: "widget.badge.completed", tone: "success" },
  done: { key: "widget.badge.done", tone: "success" },
  enabled: { key: "widget.badge.enabled", tone: "success" },
  active: { key: "widget.badge.active", tone: "success" },
  ok: { key: "widget.badge.ok", tone: "success" },
  approved: { key: "widget.badge.approved", tone: "success" },

  waiting_approval: { key: "widget.badge.waitingApproval", tone: "warning" },
  pending_approval: { key: "widget.badge.pendingApproval", tone: "warning" },
  pending: { key: "widget.badge.pending", tone: "warning" },
  running: { key: "widget.badge.running", tone: "warning" },
  in_progress: { key: "widget.badge.inProgress", tone: "warning" },
  paused: { key: "widget.badge.paused", tone: "warning" },
  warning: { key: "widget.badge.warning", tone: "warning" },

  failed: { key: "widget.badge.failed", tone: "danger" },
  error: { key: "widget.badge.error", tone: "danger" },
  overdue: { key: "widget.badge.overdue", tone: "danger" },
  cancelled: { key: "widget.badge.cancelled", tone: "danger" },
  canceled: { key: "widget.badge.cancelled", tone: "danger" },
  rejected: { key: "widget.badge.rejected", tone: "danger" },
  blocked: { key: "widget.badge.blocked", tone: "danger" },

  idle: { key: "widget.badge.idle", tone: "neutral" },
  disabled: { key: "widget.badge.disabled", tone: "neutral" },
  draft: { key: "widget.badge.draft", tone: "neutral" },
  archived: { key: "widget.badge.archived", tone: "neutral" },
  decision: { key: "widget.badge.decision", tone: "neutral" },
  fact: { key: "widget.badge.fact", tone: "neutral" },
  preference: { key: "widget.badge.preference", tone: "neutral" },
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isZhLocale(locale?: string): boolean {
  const effective = (locale ?? resolvedLocale()).trim().toLowerCase();
  return effective.startsWith("zh");
}

function parseIntInRange(token: string, min: number, max: number): number | null {
  if (!/^\d{1,2}$/.test(token)) return null;
  const val = Number(token);
  if (!Number.isInteger(val) || val < min || val > max) return null;
  return val;
}

function formatCronExpression(expr: string): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minField, hourField, domField, monField, dowField] = fields;

  // Every minute: * * * * *
  if (
    minField === "*" &&
    hourField === "*" &&
    domField === "*" &&
    monField === "*" &&
    dowField === "*"
  ) {
    return t("widget.schedule.everyMinute");
  }

  // Every N minutes: */15 * * * *
  const stepMinMatch = /^\*\/(\d+)$/.exec(minField);
  if (
    stepMinMatch &&
    hourField === "*" &&
    domField === "*" &&
    monField === "*" &&
    dowField === "*"
  ) {
    const step = Number(stepMinMatch[1]);
    if (step === 1) return t("widget.schedule.everyMinute");
    if (step > 1 && step <= 59) {
      return t("widget.schedule.everyNMinutes", { n: step });
    }
  }

  // Every hour: 0 * * * *
  if (
    minField === "0" &&
    hourField === "*" &&
    domField === "*" &&
    monField === "*" &&
    dowField === "*"
  ) {
    return t("widget.schedule.everyHour");
  }

  // Every N hours: 0 */2 * * *
  const stepHourMatch = /^\*\/(\d+)$/.exec(hourField);
  if (
    parseIntInRange(minField, 0, 59) !== null &&
    stepHourMatch &&
    domField === "*" &&
    monField === "*" &&
    dowField === "*"
  ) {
    const step = Number(stepHourMatch[1]);
    if (step === 1) return t("widget.schedule.everyHour");
    if (step > 1 && step <= 23) {
      return t("widget.schedule.everyNHours", { n: step });
    }
  }

  const minute = parseIntInRange(minField, 0, 59);
  const hour = parseIntInRange(hourField, 0, 23);
  if (minute === null || hour === null || monField !== "*") {
    return null;
  }

  const time = `${pad2(hour)}:${pad2(minute)}`;

  // Monthly on day N: 0 9 1 * *
  const dom = parseIntInRange(domField, 1, 31);
  if (dom !== null && dowField === "*") {
    return t("widget.schedule.monthlyAt", { day: dom, time });
  }

  if (domField !== "*") return null;

  // Daily: 0 9 * * *
  if (dowField === "*") {
    return t("widget.schedule.dailyAt", { time });
  }

  const normalizedDow = dowField.toLowerCase();

  // Weekdays: 0 9 * * 1-5 (or mon-fri)
  if (normalizedDow === "1-5" || normalizedDow === "mon-fri") {
    return t("widget.schedule.weekdaysAt", { time });
  }

  // Weekends: 0 9 * * 0,6 / 6,0 / 6-7 / sat-sun
  if (
    normalizedDow === "0,6" ||
    normalizedDow === "6,0" ||
    normalizedDow === "6-7" ||
    normalizedDow === "sat-sun" ||
    normalizedDow === "sat,sun"
  ) {
    return t("widget.schedule.weekendsAt", { time });
  }

  // Specific day of week: 0 17 * * 5 (or fri)
  const dayIndex = WEEKDAY_NAME_TO_INDEX[normalizedDow];
  if (dayIndex !== undefined) {
    const dayLabel = t(WEEKDAY_KEYS[dayIndex]);
    return t("widget.schedule.weeklyAt", { day: dayLabel, time });
  }

  return null;
}

/**
 * Converts a raw schedule expression (Cron or event trigger name, with or without
 * `cron:` / `event:` prefix) into natural localized copy.
 * Non-schedule text is returned unchanged.
 */
export function humanizeSchedule(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;

  const cronPrefix = /^cron\s*:\s*(.+)$/i.exec(trimmed);
  if (cronPrefix) {
    const expr = cronPrefix[1].trim();
    return formatCronExpression(expr) ?? t("widget.schedule.cronFallback", { expr });
  }

  const eventPrefix = /^event\s*:\s*(.+)$/i.exec(trimmed);
  if (eventPrefix) {
    const eventName = eventPrefix[1].trim();
    const key = EVENT_LABEL_KEYS[eventName.toLowerCase()];
    if (key) return t(key);
    return t("widget.schedule.eventFallback", { event: eventName });
  }

  const knownEventKey = EVENT_LABEL_KEYS[trimmed.toLowerCase()];
  if (knownEventKey) {
    return t(knownEventKey);
  }

  const cronFormatted = formatCronExpression(trimmed);
  if (cronFormatted) {
    return cronFormatted;
  }

  return raw;
}

/**
 * Maps machine status enums (e.g. `succeeded`, `waiting_approval`, `in_progress`,
 * `overdue`, `idle`) to natural localized badge labels and semantic tones.
 */
export function humanizeBadgeLabel(raw: string): HumanizedBadge {
  const trimmed = raw.trim();
  if (!trimmed) return { label: "", tone: "neutral" };

  const normalizedKey = trimmed.toLowerCase().replace(/[\s-]+/g, "_");
  const entry = BADGE_STATUS_MAP[normalizedKey];
  if (entry) {
    return {
      label: t(entry.key),
      tone: entry.tone,
    };
  }

  return {
    label: trimmed,
    tone: "neutral",
  };
}

/**
 * Formats an ISO timestamp or Date into concise bilingual relative copy
 * (`刚刚` / `5分钟前` / `昨天 14:20` / `3天前` or `Just now` / `5m ago` / `Yesterday 14:20` / `3d ago`).
 * Invalid date strings safely fall back to the original input string.
 */
export function formatRelativeTime(
  isoOrDate: string | Date,
  locale?: string,
  nowMs: number = Date.now(),
): string {
  const isDateObj = isoOrDate instanceof Date;
  if (!isDateObj) {
    const trimmed = isoOrDate.trim();
    if (!trimmed) return isoOrDate;
  }

  const date = isDateObj ? isoOrDate : new Date(isoOrDate);
  const ts = date.getTime();
  if (!Number.isFinite(ts)) {
    return isDateObj ? "" : isoOrDate;
  }

  const zh = isZhLocale(locale);
  const nowDate = new Date(nowMs);
  const diffMs = nowMs - ts;
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;

  if (diffMs < 0) {
    const absMs = Math.abs(diffMs);
    if (absMs < 60_000) return zh ? "刚刚" : "Just now";
    if (absMs < 3_600_000) {
      const mins = Math.max(1, Math.round(absMs / 60_000));
      return zh ? `${mins}分钟后` : `in ${mins}m`;
    }
    if (absMs < 86_400_000) {
      const hrs = Math.max(1, Math.round(absMs / 3_600_000));
      return zh ? `${hrs}小时后` : `in ${hrs}h`;
    }
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  if (diffMs < 60_000) {
    return zh ? "刚刚" : "Just now";
  }

  if (diffMs < 3_600_000) {
    const mins = Math.floor(diffMs / 60_000);
    return zh ? `${mins}分钟前` : `${mins}m ago`;
  }

  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime();
  const startOfTarget = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
  const calendarDayDiff = Math.round((startOfToday - startOfTarget) / 86_400_000);

  if (calendarDayDiff === 0) {
    const hrs = Math.floor(diffMs / 3_600_000);
    return zh ? `${hrs}小时前` : `${hrs}h ago`;
  }

  if (calendarDayDiff === 1) {
    return zh ? `昨天 ${hhmm}` : `Yesterday ${hhmm}`;
  }

  if (calendarDayDiff > 1 && calendarDayDiff < 7) {
    return zh ? `${calendarDayDiff}天前` : `${calendarDayDiff}d ago`;
  }

  if (date.getFullYear() === nowDate.getFullYear()) {
    return zh
      ? `${date.getMonth() + 1}月${date.getDate()}日`
      : `${EN_SHORT_MONTHS[date.getMonth()]} ${date.getDate()}`;
  }

  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatScaledCompact(scaled: number): string {
  if (scaled >= 100) return String(Math.round(scaled));
  return scaled.toFixed(1).replace(/\.0$/, "");
}

/**
 * Formats numbers compactly for `tabular-nums` KPI and chart readouts.
 * Chinese: `1.2万` / `3.5亿`; English: `1.2K` / `3.5M` / `1.2B`.
 */
export function formatCompactNumber(value: number, locale?: string): string {
  if (!Number.isFinite(value)) return "0";
  if (value === 0) return "0";

  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  const zh = isZhLocale(locale);

  if (zh) {
    if (abs >= 1e8) return `${sign}${formatScaledCompact(abs / 1e8)}亿`;
    if (abs >= 1e4) return `${sign}${formatScaledCompact(abs / 1e4)}万`;
  } else {
    if (abs >= 1e9) return `${sign}${formatScaledCompact(abs / 1e9)}B`;
    if (abs >= 1e6) return `${sign}${formatScaledCompact(abs / 1e6)}M`;
    if (abs >= 1e3) return `${sign}${formatScaledCompact(abs / 1e3)}K`;
  }

  if (Number.isInteger(abs)) {
    return `${sign}${abs}`;
  }
  return `${sign}${Number(abs.toFixed(2))}`;
}
