import type { CellSource, TableField, TableFieldType, TableRecord } from "@/types";

export function isSingleSelectField(
  field: Pick<TableField, "type"> | string | null | undefined,
): boolean {
  const t = typeof field === "string" ? field : field?.type;
  return t === "single_select" || t === "select";
}

export function normalizeFieldTypeForSubmit(type: TableFieldType): TableFieldType {
  return type === "select" ? "single_select" : type;
}

export function normalizeCellSource(src?: CellSource | null): CellSource | undefined {
  if (!src) return undefined;
  const resolvedUri = src.source_uri ?? src.uri;
  const resolvedSnippet = src.snippet ?? src.excerpt ?? src.anchor;
  if (resolvedUri === src.source_uri && resolvedSnippet === src.snippet) {
    return src;
  }
  return {
    ...src,
    ...(resolvedUri ? { source_uri: resolvedUri, uri: src.uri ?? resolvedUri } : {}),
    ...(resolvedSnippet ? { snippet: resolvedSnippet, anchor: src.anchor ?? resolvedSnippet } : {}),
  };
}

export function extractSelectChoices(field: TableField): string[] {
  const opts = field.options;
  if (!opts) return [];
  const raw = opts.choices ?? opts.options;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object" && "label" in item) {
        return String((item as { label: unknown }).label);
      }
      if (item && typeof item === "object" && "value" in item) {
        return String((item as { value: unknown }).value);
      }
      return "";
    })
    .filter(Boolean);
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

  if (field.type === "currency") {
    let amount: number | null = null;
    let currency =
      (typeof field.options?.currency === "string" && field.options.currency) ||
      (typeof record.data?.currency === "string" && record.data.currency) ||
      "USD";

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
    return String(value);
  }

  if (field.type === "percent") {
    const num = Number(value);
    if (Number.isFinite(num)) {
      const pct = num > -1 && num < 1 && num !== 0 ? num * 100 : num;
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
        try {
          return new Intl.NumberFormat(locale, {
            style: "currency",
            currency: currencyOpt.toUpperCase(),
            maximumFractionDigits: 2,
          }).format(value);
        } catch {
          return `${currencyOpt.toUpperCase()} ${value.toFixed(2)}`;
        }
      }
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
    }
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
    return trimmed
      .split(/[,，]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (field.type === "number" || field.type === "percent") {
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : trimmed;
  }
  if (field.type === "currency") {
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return trimmed;
    if (typeof prevValue === "object" && prevValue !== null && "currency" in prevValue) {
      return { ...(prevValue as Record<string, unknown>), amount: parsed };
    }
    return parsed;
  }
  if (field.type === "checkbox") {
    return trimmed === "true" || trimmed === "1";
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
