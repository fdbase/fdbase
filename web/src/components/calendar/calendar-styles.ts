import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { CalendarColorToken } from "@/types/calendar";

export const CALENDAR_COLOR_OPTIONS: ReadonlyArray<{
  token: CalendarColorToken;
  labelKey: TranslationKey;
  swatchClass: string;
  chipClass: string;
  barClass: string;
}> = [
  {
    token: "accent",
    labelKey: "calendar.color.accent",
    swatchClass: "bg-[var(--tone-accent-solid)]",
    chipClass:
      "border-[var(--tone-accent-border)] bg-[var(--tone-accent-soft)] text-[var(--tone-ink)]",
    barClass:
      "border-[var(--tone-accent-border)] bg-[var(--tone-accent-soft)] text-[var(--tone-ink)]",
  },
  {
    token: "info",
    labelKey: "calendar.color.info",
    swatchClass: "bg-[var(--tone-info-solid)]",
    chipClass: "border-[var(--tone-info-border)] bg-[var(--tone-info-soft)] text-[var(--tone-ink)]",
    barClass: "border-[var(--tone-info-border)] bg-[var(--tone-info-soft)] text-[var(--tone-ink)]",
  },
  {
    token: "success",
    labelKey: "calendar.color.success",
    swatchClass: "bg-[var(--tone-success-solid)]",
    chipClass:
      "border-[var(--tone-success-border)] bg-[var(--tone-success-soft)] text-[var(--tone-ink)]",
    barClass:
      "border-[var(--tone-success-border)] bg-[var(--tone-success-soft)] text-[var(--tone-ink)]",
  },
  {
    token: "warning",
    labelKey: "calendar.color.warning",
    swatchClass: "bg-[var(--tone-warning)]",
    chipClass:
      "border-[var(--tone-warning-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]",
    barClass:
      "border-[var(--tone-warning-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]",
  },
  {
    token: "danger",
    labelKey: "calendar.color.danger",
    swatchClass: "bg-[var(--tone-danger-solid)]",
    chipClass:
      "border-[var(--tone-danger-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-danger-ink)]",
    barClass:
      "border-[var(--tone-danger-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-danger-ink)]",
  },
  {
    token: "neutral",
    labelKey: "calendar.color.neutral",
    swatchClass: "bg-[var(--tone-ink-muted)]",
    chipClass:
      "border-[var(--tone-border-strong)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]",
    barClass:
      "border-[var(--tone-border-strong)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]",
  },
];

const COLOR_MAP = new Map(CALENDAR_COLOR_OPTIONS.map((opt) => [opt.token, opt]));

export function getCalendarColorStyle(token?: CalendarColorToken) {
  return COLOR_MAP.get(token ?? "accent") ?? CALENDAR_COLOR_OPTIONS[0];
}

export type RecurrencePreset = "none" | "daily" | "weekdays" | "weekly" | "monthly" | "custom";

export function detectRecurrencePreset(rrule?: string): RecurrencePreset {
  const norm = (rrule ?? "")
    .trim()
    .replace(/^RRULE:/i, "")
    .toUpperCase();
  if (!norm) return "none";
  if (norm === "FREQ=DAILY") return "daily";
  if (norm === "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR") return "weekdays";
  if (norm === "FREQ=WEEKLY") return "weekly";
  if (norm === "FREQ=MONTHLY") return "monthly";
  return "custom";
}

export function buildRruleFromPreset(preset: RecurrencePreset, customRrule: string): string {
  switch (preset) {
    case "none":
      return "";
    case "daily":
      return "FREQ=DAILY";
    case "weekdays":
      return "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR";
    case "weekly":
      return "FREQ=WEEKLY";
    case "monthly":
      return "FREQ=MONTHLY";
    case "custom":
      return customRrule.trim().replace(/^RRULE:/i, "");
  }
}

export function formatRruleHuman(
  rrule: string,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
): string {
  const preset = detectRecurrencePreset(rrule);
  if (preset === "none") return t("calendar.l2.recurrence.none");
  if (preset === "daily") return t("calendar.l2.recurrence.daily");
  if (preset === "weekdays") return t("calendar.l2.recurrence.weekdays");
  if (preset === "weekly") return t("calendar.l2.recurrence.weekly");
  if (preset === "monthly") return t("calendar.l2.recurrence.monthly");
  return rrule.trim();
}

export function isSafeExternalHttpUrl(raw?: string): boolean {
  if (!raw || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}
