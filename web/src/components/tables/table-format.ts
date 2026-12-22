import type { CellSource, TableField, TableFieldType, TableRecord } from "@/types";

export type SelectToneColor =
  | "slate"
  | "sand"
  | "blue"
  | "green"
  | "amber"
  | "red"
  | "purple"
  | "teal";

export interface SelectToneStyle {
  id: SelectToneColor;
  labelEn: string;
  labelZh: string;
  bg: string;
  border: string;
  text: string;
  dot: string;
}

/**
 * 8-color restrained Tone UI v1.3 semantic palette for select choices & Kanban lane headers.
 * Derived exclusively from Tone CSS custom properties so light/dark contrast stays AA >= 4.5:1.
 */
export const SELECT_TONE_PALETTE: ReadonlyArray<SelectToneStyle> = [
  {
    id: "slate",
    labelEn: "Slate",
    labelZh: "石板灰",
    bg: "var(--tone-bg-subtle)",
    border: "var(--tone-border)",
    text: "var(--tone-ink-secondary)",
    dot: "var(--tone-ink-muted)",
  },
  {
    id: "sand",
    labelEn: "Sand",
    labelZh: "暖砂",
    bg: "color-mix(in srgb, var(--tone-chart-7) 12%, var(--tone-bg-surface))",
    border: "color-mix(in srgb, var(--tone-chart-7) 26%, var(--tone-border))",
    text: "var(--tone-ink)",
    dot: "var(--tone-chart-7)",
  },
  {
    id: "blue",
    labelEn: "Blue",
    labelZh: "天青",
    bg: "var(--tone-info-soft)",
    border: "var(--tone-info-border)",
    text: "var(--tone-info-ink)",
    dot: "var(--tone-info-solid)",
  },
  {
    id: "green",
    labelEn: "Green",
    labelZh: "森绿",
    bg: "var(--tone-success-soft)",
    border: "var(--tone-success-border)",
    text: "var(--tone-success-ink)",
    dot: "var(--tone-success-solid)",
  },
  {
    id: "amber",
    labelEn: "Amber",
    labelZh: "琥珀",
    bg: "var(--tone-warning-soft)",
    border: "var(--tone-warning-border)",
    text: "var(--tone-warning-ink)",
    dot: "var(--tone-warning-solid)",
  },
  {
    id: "red",
    labelEn: "Red",
    labelZh: "朱红",
    bg: "var(--tone-danger-soft)",
    border: "var(--tone-danger-border)",
    text: "var(--tone-danger-ink)",
    dot: "var(--tone-danger-solid)",
  },
  {
    id: "purple",
    labelEn: "Purple",
    labelZh: "靛紫",
    bg: "color-mix(in srgb, var(--tone-chart-5) 12%, var(--tone-bg-surface))",
    border: "color-mix(in srgb, var(--tone-chart-5) 28%, var(--tone-border))",
    text: "var(--tone-ink)",
    dot: "var(--tone-chart-5)",
  },
  {
    id: "teal",
    labelEn: "Teal",
    labelZh: "松青",
    bg: "color-mix(in srgb, var(--tone-chart-3) 12%, var(--tone-bg-surface))",
    border: "color-mix(in srgb, var(--tone-chart-3) 28%, var(--tone-border))",
    text: "var(--tone-ink)",
    dot: "var(--tone-chart-3)",
  },
];

export const SELECT_TONE_MAP: Record<SelectToneColor, SelectToneStyle> = Object.fromEntries(
  SELECT_TONE_PALETTE.map((item) => [item.id, item]),
) as Record<SelectToneColor, SelectToneStyle>;

const COLOR_ALIAS_MAP: Record<string, SelectToneColor> = {
  slate: "slate",
  gray: "slate",
  grey: "slate",
  neutral: "slate",
  sand: "sand",
  stone: "sand",
  brown: "sand",
  blue: "blue",
  sky: "blue",
  info: "blue",
  green: "green",
  emerald: "green",
  success: "green",
  amber: "amber",
  yellow: "amber",
  orange: "amber",
  warning: "amber",
  red: "red",
  rose: "red",
  danger: "red",
  destructive: "red",
  purple: "purple",
  violet: "purple",
  indigo: "purple",
  teal: "teal",
  cyan: "teal",
  sage: "teal",
};

export interface SelectChoiceItem {
  value: string;
  label: string;
  color: SelectToneColor;
}

export interface ResolvedSelectChoice extends SelectChoiceItem {
  displayLabel: string;
}

function stableHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function normalizeSelectColor(raw?: unknown, fallbackKey?: string): SelectToneColor {
  if (typeof raw === "string") {
    const mapped = COLOR_ALIAS_MAP[raw.trim().toLowerCase()];
    if (mapped) return mapped;
  }
  if (fallbackKey) {
    const idx = stableHash(fallbackKey) % SELECT_TONE_PALETTE.length;
    return SELECT_TONE_PALETTE[idx]?.id ?? "slate";
  }
  return "slate";
}

export function getSelectToneStyle(
  color?: SelectToneColor | string,
  fallbackKey?: string,
): SelectToneStyle {
  const key = normalizeSelectColor(color, fallbackKey);
  return SELECT_TONE_MAP[key] ?? SELECT_TONE_MAP.slate;
}

const CJK_RE = /[\u4e00-\u9fff]/;

/**
 * Splits bilingual sample-kit labels like "Draft / 草稿" cleanly based on active UI locale,
 * while preserving ordinary labels that happen to contain a slash (e.g. "USD/CNY").
 */
export function localizeBilingualLabel(label: string, locale?: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/\s+\/\s+/);
  if (parts.length === 2) {
    const left = parts[0]?.trim() ?? "";
    const right = parts[1]?.trim() ?? "";
    const leftHasCjk = CJK_RE.test(left);
    const rightHasCjk = CJK_RE.test(right);
    if (leftHasCjk !== rightHasCjk) {
      const isZh = locale === "zh-CN" || locale === "zh";
      return isZh ? (leftHasCjk ? left : right) : leftHasCjk ? right : left;
    }
  }
  return trimmed;
}

export function isSingleSelectField(
  field: Pick<TableField, "type"> | string | null | undefined,
): boolean {
  const t = typeof field === "string" ? field : field?.type;
  return t === "single_select" || t === "select";
}

export function isMultiSelectField(
  field: Pick<TableField, "type"> | string | null | undefined,
): boolean {
  const t = typeof field === "string" ? field : field?.type;
  return t === "multi_select";
}

export function isSelectField(
  field: Pick<TableField, "type"> | string | null | undefined,
): boolean {
  return isSingleSelectField(field) || isMultiSelectField(field);
}

export function isRelationField(
  field: Pick<TableField, "type"> | string | null | undefined,
): boolean {
  const t = typeof field === "string" ? field : field?.type;
  return t === "link" || t === "relation";
}

export function isNumericFieldType(
  field: Pick<TableField, "type"> | string | null | undefined,
): boolean {
  const t = typeof field === "string" ? field : field?.type;
  return t === "number" || t === "currency" || t === "percent";
}

export function isUrlField(field: Pick<TableField, "type"> | string | null | undefined): boolean {
  const t = typeof field === "string" ? field : field?.type;
  return t === "url";
}

export function isEmailField(field: Pick<TableField, "type"> | string | null | undefined): boolean {
  const t = typeof field === "string" ? field : field?.type;
  return t === "email";
}

export function isDateField(field: Pick<TableField, "type"> | string | null | undefined): boolean {
  const t = typeof field === "string" ? field : field?.type;
  return t === "date" || t === "datetime";
}

export function normalizeFieldTypeForSubmit(type: TableFieldType): TableFieldType {
  if (type === "select") return "single_select";
  if (type === "relation") return "link";
  return type;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isBareUuid(val?: string | null): boolean {
  return Boolean(val && UUID_RE.test(val.trim()));
}

export function normalizeCellSource(src?: CellSource | null): CellSource | undefined {
  if (!src) return undefined;
  const resolvedUri = src.source_uri ?? src.uri;
  const resolvedSnippet = src.snippet ?? src.excerpt ?? src.anchor;
  const resolvedTitle =
    src.title ?? ((src as Record<string, unknown>).source_title as string | undefined) ?? undefined;
  if (
    resolvedUri === src.source_uri &&
    resolvedSnippet === src.snippet &&
    resolvedTitle === src.title
  ) {
    return src;
  }
  return {
    ...src,
    ...(resolvedUri ? { source_uri: resolvedUri, uri: src.uri ?? resolvedUri } : {}),
    ...(resolvedSnippet ? { snippet: resolvedSnippet, anchor: src.anchor ?? resolvedSnippet } : {}),
    ...(resolvedTitle ? { title: resolvedTitle } : {}),
  };
}

/**
 * Returns a human-readable source document name and NEVER exposes a bare 36-char UUID.
 */
export function extractFriendlySourceName(source?: CellSource | null, locale?: string): string {
  const fallback = locale === "zh-CN" || locale === "zh" ? "溯源文档" : "Source doc";
  if (!source) return fallback;
  const explicitTitle =
    source.title ?? ((source as Record<string, unknown>).source_title as string | undefined);
  if (explicitTitle && explicitTitle.trim() && !isBareUuid(explicitTitle)) {
    return explicitTitle.trim();
  }
  const rel = source.rel_path || source.path;
  if (rel && rel.trim()) {
    const clean = rel.replace(/^\/+/, "");
    const parts = clean.split("/");
    const base = parts[parts.length - 1] || clean;
    if (base && !isBareUuid(base)) return base;
  }
  const uri = source.source_uri || source.uri;
  if (uri && uri.trim()) {
    const clean = uri.split("#")[0] ?? uri;
    const marker = "/file/";
    const idx = clean.indexOf(marker);
    if (idx >= 0) {
      const tail = clean.slice(idx + marker.length).replace(/^\/+/, "");
      const segs = tail.split("/");
      const rawBase = segs[segs.length - 1] || tail;
      try {
        const decoded = decodeURIComponent(rawBase);
        if (decoded && !isBareUuid(decoded)) return decoded;
      } catch {
        if (rawBase && !isBareUuid(rawBase)) return rawBase;
      }
    }
    const lastSeg = clean.split("/").pop() ?? "";
    if (lastSeg && !isBareUuid(lastSeg) && !lastSeg.startsWith("fdb:")) {
      return lastSeg;
    }
  }
  if (source.sheet && source.sheet.trim()) return source.sheet.trim();
  return fallback;
}

/**
 * Normalizes field.options.choices / field.options.options into canonical { value, label, color } items.
 * Preserves value/label distinction so stored record values (e.g. "draft") match display labels ("Draft / 草稿").
 */
export function normalizeSelectChoices(field: TableField): SelectChoiceItem[] {
  const opts = field.options;
  if (!opts) return [];
  const raw = opts.choices ?? opts.options;
  if (!Array.isArray(raw)) return [];
  const colorMap =
    opts.choice_colors &&
    typeof opts.choice_colors === "object" &&
    !Array.isArray(opts.choice_colors)
      ? (opts.choice_colors as Record<string, unknown>)
      : undefined;

  const seen = new Set<string>();
  const out: SelectChoiceItem[] = [];
  for (const item of raw) {
    let value = "";
    let label = "";
    let rawColor: unknown;

    if (typeof item === "string") {
      value = item.trim();
      label = value;
    } else if (item && typeof item === "object") {
      const obj = item as { value?: unknown; label?: unknown; name?: unknown; color?: unknown };
      const v = obj.value !== undefined && obj.value !== null ? String(obj.value).trim() : "";
      const l =
        obj.label !== undefined && obj.label !== null
          ? String(obj.label).trim()
          : obj.name !== undefined && obj.name !== null
            ? String(obj.name).trim()
            : "";
      value = v || l;
      label = l || v;
      rawColor = obj.color;
    }

    if (!value || seen.has(value)) continue;
    seen.add(value);
    const mappedColor = rawColor ?? colorMap?.[value] ?? colorMap?.[label];
    out.push({
      value,
      label: label || value,
      color: normalizeSelectColor(mappedColor, value),
    });
  }
  return out;
}

/**
 * Resolves a stored record value to its canonical choice item + localized displayLabel.
 * Matches by exact value, case-insensitive value, exact label, or localized label.
 */
export function resolveSelectChoice(
  field: TableField,
  rawValue: unknown,
  locale?: string,
): ResolvedSelectChoice | null {
  if (rawValue === null || rawValue === undefined) return null;
  const rawStr = String(rawValue).trim();
  if (!rawStr) return null;
  const choices = normalizeSelectChoices(field);
  const lower = rawStr.toLowerCase();

  const matched =
    choices.find((c) => c.value === rawStr) ??
    choices.find((c) => c.value.toLowerCase() === lower) ??
    choices.find((c) => c.label === rawStr) ??
    choices.find((c) => c.label.toLowerCase() === lower) ??
    choices.find((c) => localizeBilingualLabel(c.label, "zh-CN").toLowerCase() === lower) ??
    choices.find((c) => localizeBilingualLabel(c.label, "en").toLowerCase() === lower);

  if (matched) {
    return {
      ...matched,
      displayLabel: localizeBilingualLabel(matched.label, locale),
    };
  }
  return {
    value: rawStr,
    label: rawStr,
    displayLabel: localizeBilingualLabel(rawStr, locale),
    color: normalizeSelectColor(undefined, rawStr),
  };
}

/**
 * Backward-compatible helper returning canonical choice values.
 */
export function extractSelectChoices(field: TableField): string[] {
  return normalizeSelectChoices(field).map((c) => c.value);
}

export function normalizeMultiSelectValues(value: unknown): string[] {
  if (value === null || value === undefined || value === "") return [];
  if (Array.isArray(value)) {
    return value
      .map((item) => (item === null || item === undefined ? "" : String(item).trim()))
      .filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [String(value).trim()].filter(Boolean);
}

export function isFormulaField(field: TableField): boolean {
  if (field.type === "formula" || field.type === "rollup" || field.type === "lookup") return true;
  const expr = field.options?.expression ?? field.options?.formula;
  return typeof expr === "string" && expr.trim().length > 0;
}

export function getFormulaExpr(field: TableField): string {
  const expr = field.options?.expression ?? field.options?.formula;
  return typeof expr === "string" ? expr : "";
}

export function normalizePercentDisplayNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = typeof value === "number" ? value : Number(String(value).replace(/%$/, "").trim());
  if (!Number.isFinite(num)) return null;
  return num > -1 && num < 1 && num !== 0 ? num * 100 : num;
}

export function extractNumericValue(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "object" && "amount" in (value as Record<string, unknown>)) {
    const n = Number((value as { amount?: unknown }).amount);
    return Number.isFinite(n) ? n : null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function resolveFieldCurrencyCode(field: TableField, record?: TableRecord): string {
  const fromField = typeof field.options?.currency === "string" && field.options.currency.trim();
  if (fromField) return fromField.toUpperCase();
  const fromRec =
    record && typeof record.data?.currency === "string" && record.data.currency.trim();
  if (fromRec) return fromRec.toUpperCase();
  return "USD";
}

export function formatCurrencyAmount(amount: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: currency.toUpperCase(),
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${currency.toUpperCase()} ${amount.toFixed(2)}`;
  }
}

export function formatDateValue(value: unknown, includeTime: boolean): string {
  if (value === null || value === undefined || value === "") return "—";
  const str = String(value).trim();
  if (!str) return "—";
  // ISO date-only string "YYYY-MM-DD"
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return str;
  }
  const dt = new Date(str);
  if (Number.isNaN(dt.getTime())) return str;
  const pad = (n: number) => String(n).padStart(2, "0");
  const datePart = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  if (!includeTime) return datePart;
  return `${datePart} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function formatCellValue(
  field: TableField,
  value: unknown,
  record: TableRecord,
  locale: string,
): string {
  if (value === null || value === undefined || value === "") return "—";

  if (field.type === "checkbox") {
    return value ? "✓" : "—";
  }

  if (isSingleSelectField(field)) {
    const resolved = resolveSelectChoice(field, value, locale);
    return resolved ? resolved.displayLabel : String(value);
  }

  if (isMultiSelectField(field)) {
    const items = normalizeMultiSelectValues(value);
    if (items.length === 0) return "—";
    return items
      .map((item) => resolveSelectChoice(field, item, locale)?.displayLabel ?? item)
      .join(", ");
  }

  if (field.type === "date" || field.type === "datetime") {
    return formatDateValue(value, field.type === "datetime");
  }

  if (field.type === "currency") {
    let amount: number | null = null;
    let currency = resolveFieldCurrencyCode(field, record);

    if (typeof value === "object" && value !== null && "amount" in value) {
      const obj = value as { amount?: unknown; currency?: unknown };
      amount = Number(obj.amount);
      if (typeof obj.currency === "string" && obj.currency) {
        currency = obj.currency;
      }
    } else {
      amount = Number(value);
    }

    if (amount !== null && Number.isFinite(amount)) {
      return formatCurrencyAmount(amount, currency, locale);
    }
    return String(value);
  }

  if (field.type === "percent") {
    const pct = normalizePercentDisplayNumber(value);
    if (pct !== null) {
      return `${pct.toFixed(1)}%`;
    }
    return String(value);
  }

  if (field.type === "number" || field.type === "formula" || field.type === "rollup") {
    if (typeof value === "number" && Number.isFinite(value)) {
      if (field.field_key.toLowerCase().includes("margin") || field.name.includes("毛利")) {
        const pct = value > -1 && value < 1 && value !== 0 ? value * 100 : value;
        return `${pct.toFixed(1)}%`;
      }
      const currencyOpt =
        typeof field.options?.currency === "string" ? field.options.currency : null;
      if (currencyOpt) {
        return formatCurrencyAmount(value, currencyOpt, locale);
      }
      if (field.options?.format === "percent") {
        const pct = value > -1 && value < 1 && value !== 0 ? value * 100 : value;
        return `${pct.toFixed(1)}%`;
      }
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
    }
  }

  if (isRelationField(field)) {
    const ids = Array.isArray(value) ? value : [value];
    const parts = ids
      .map((item) => {
        if (item && typeof item === "object") {
          const obj = item as {
            display_title?: unknown;
            title?: unknown;
            auto_number?: unknown;
            id?: unknown;
          };
          if (typeof obj.display_title === "string" && obj.display_title) return obj.display_title;
          if (typeof obj.title === "string" && obj.title) return obj.title;
          if (typeof obj.auto_number === "number") return `#${obj.auto_number}`;
          if (typeof obj.id === "string") return obj.id.slice(0, 8);
        }
        const s = String(item ?? "").trim();
        if (!s) return "";
        return isBareUuid(s) ? `#${s.slice(0, 6)}` : s;
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join(", ") : "—";
  }

  if (Array.isArray(value)) {
    const parts = value
      .map((item) => (item === null || item === undefined ? "" : String(item).trim()))
      .filter(Boolean);
    return parts.length > 0 ? parts.join(", ") : "—";
  }

  if (typeof value === "object") {
    return JSON.stringify(value);
  }

  return String(value);
}

export function rawEditValue(field: TableField, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (field.type === "date" && typeof value === "string") {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
    return m ? m[1]! : value;
  }
  if (field.type === "percent") {
    const pct = normalizePercentDisplayNumber(value);
    if (pct !== null) {
      return Number.isInteger(pct) ? String(pct) : String(Number(pct.toFixed(2)));
    }
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => (item === null || item === undefined ? "" : String(item).trim()))
      .filter(Boolean)
      .join(", ");
  }
  if (
    field.type === "currency" &&
    typeof value === "object" &&
    value !== null &&
    "amount" in value
  ) {
    return String((value as { amount?: unknown }).amount ?? "");
  }
  return String(value);
}

export function coerceInputValue(field: TableField, raw: string, prevValue: unknown): unknown {
  const trimmed = raw.trim();
  if (field.type === "multi_select") {
    if (trimmed === "") return [];
    const choices = normalizeSelectChoices(field);
    return trimmed
      .split(/[,，]/)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((token) => {
        if (choices.length === 0) return token;
        const resolved = resolveSelectChoice(field, token);
        return resolved ? resolved.value : token;
      });
  }
  if (isSingleSelectField(field)) {
    if (trimmed === "") return "";
    const resolved = resolveSelectChoice(field, trimmed);
    return resolved ? resolved.value : trimmed;
  }
  if (field.type === "number") {
    if (trimmed === "") return null;
    const cleaned = trimmed.replace(/,/g, "");
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : trimmed;
  }
  if (field.type === "percent") {
    if (trimmed === "") return null;
    const cleaned = trimmed.replace(/%$/, "").replace(/,/g, "").trim();
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) return trimmed;
    // Preserve decimal representation if previous value was stored as decimal (e.g. 0.24)
    const prevWasDecimal =
      typeof prevValue === "number" &&
      Number.isFinite(prevValue) &&
      prevValue > -1 &&
      prevValue < 1 &&
      prevValue !== 0;
    if (prevWasDecimal && Math.abs(parsed) >= 1) {
      return Number((parsed / 100).toFixed(6));
    }
    return parsed;
  }
  if (field.type === "currency") {
    if (trimmed === "") return null;
    const cleaned = trimmed
      .replace(/^[$¥€£₹]\s*/, "")
      .replace(/,/g, "")
      .trim();
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) return trimmed;
    if (typeof prevValue === "object" && prevValue !== null && "currency" in prevValue) {
      return { ...(prevValue as Record<string, unknown>), amount: parsed };
    }
    return parsed;
  }
  if (field.type === "checkbox") {
    const low = trimmed.toLowerCase();
    return low === "true" || low === "1" || low === "yes" || low === "✓";
  }
  return raw;
}

function toComparable(value: unknown): number | string {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "object" && "amount" in (value as Record<string, unknown>)) {
    const n = Number((value as { amount?: unknown }).amount);
    if (Number.isFinite(n)) return n;
  }
  const asNum = Number(value);
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(asNum)) {
    return asNum;
  }
  return String(value).toLowerCase();
}

export function compareRecordValues(a: unknown, b: unknown, dir: "asc" | "desc"): number {
  const ca = toComparable(a);
  const cb = toComparable(b);
  let cmp = 0;
  if (ca === "" && cb === "") cmp = 0;
  else if (ca === "") cmp = 1;
  else if (cb === "") cmp = -1;
  else if (typeof ca === "number" && typeof cb === "number") cmp = ca - cb;
  else cmp = String(ca).localeCompare(String(cb));
  return dir === "asc" ? cmp : -cmp;
}

export function sanitizeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(trimmed)) return `https://${trimmed}`;
  return null;
}
