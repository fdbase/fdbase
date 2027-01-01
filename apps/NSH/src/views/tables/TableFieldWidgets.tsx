/**
 * TableFieldWidgets (W20) — Full strong-typed field UI widgets & pure evaluators:
 * - `multi_select`: Restrained Tone UI palette badges + searchable tag picker Popover
 * - `date_range`: Start / End date range + optional reminder timestamp
 * - `member`: Space member picker / monochrome initial chip
 * - `relation`: Cross-table record selector fetching sibling tables & linking record IDs (`Label|fdb://...`)
 * - `rollup`: Read-only aggregated display badge over linked relation records (`count` / `sum` / `avg` / `min` / `max`)
 * - `formula`: Read-only computed display + safe recursive-descent expression evaluator (zero eval/Function)
 *
 * Strictly zero Emoji and zero Popover trigger `onPress` toggles.
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Popover, type SelectItem } from "nsh/base";
import { resolvedBcp47, resolvedLocale, t } from "../../lib/i18n";
import type { TableField, TableFieldType, TableRecord, TableSchema } from "../../lib/types";
import { MOTION, ToneButton, ToneIcon, type ToneIconName, ToneInput } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  getRecordTitle,
  parseRelationLinks,
  parseTargetUri,
  type RelationLinkItem,
} from "../workspace/workspaceData";

export type ExtendedFieldKind =
  | TableFieldType
  | "date_range"
  | "member"
  | "rollup"
  | "formula";

export type RollupAggregateOp = "count" | "sum" | "avg" | "min" | "max";

export interface RollupConfig {
  relationFieldKey: string;
  targetFieldKey?: string;
  op: RollupAggregateOp;
}

export interface FormulaConfig {
  expression: string;
}

export interface ExtendedFieldMeta {
  semanticType?: ExtendedFieldKind;
  options?: string[];
  optionColors?: Record<string, TagToneKey>;
  relationTarget?: string | null;
  reminderEnabled?: boolean;
  allowMultipleMembers?: boolean;
  rollup?: RollupConfig;
  formula?: FormulaConfig;
}

export interface SpaceMemberOption {
  id: string;
  name: string;
  email?: string;
  role?: string;
}

export interface DateRangeValue {
  start: string;
  end: string;
  reminder?: string;
}

export type TagToneKey = "neutral" | "cobalt" | "added" | "warning" | "destructive" | "subtle";

export interface TagToneSpec {
  key: TagToneKey;
  labelZh: string;
  labelEn: string;
  badgeClass: string;
  textClass: string;
}

/** Restrained Tone UI semantic palette (zero raw hex, 90/9/1 discipline). */
export const TAG_PALETTE: readonly TagToneSpec[] = [
  {
    key: "neutral",
    labelZh: "中性灰",
    labelEn: "Neutral",
    badgeClass: "bg-tint-field border border-border",
    textClass: "text-foreground",
  },
  {
    key: "cobalt",
    labelZh: "钴蓝",
    labelEn: "Cobalt",
    badgeClass: "bg-cobalt/12 border border-cobalt/30",
    textClass: "text-cobalt",
  },
  {
    key: "added",
    labelZh: "松青",
    labelEn: "Green",
    badgeClass: "bg-added/12 border border-added/30",
    textClass: "text-added",
  },
  {
    key: "warning",
    labelZh: "琥珀",
    labelEn: "Amber",
    badgeClass: "bg-warning/15 border border-warning/35",
    textClass: "text-warning",
  },
  {
    key: "destructive",
    labelZh: "绯红",
    labelEn: "Red",
    badgeClass: "bg-destructive/12 border border-destructive/30",
    textClass: "text-destructive",
  },
  {
    key: "subtle",
    labelZh: "石板",
    labelEn: "Slate",
    badgeClass: "bg-tint-strong border border-outline/40",
    textClass: "text-ink-secondary",
  },
] as const;

export const EXTENDED_FIELD_KINDS: readonly ExtendedFieldKind[] = [
  "text",
  "number",
  "boolean",
  "date",
  "date_range",
  "select",
  "multi_select",
  "member",
  "url",
  "email",
  "relation",
  "rollup",
  "formula",
] as const;

export function isReadOnlyFieldKind(kind: ExtendedFieldKind): boolean {
  return kind === "rollup" || kind === "formula";
}

export function resolveExtendedFieldKind(
  field: TableField,
  meta?: ExtendedFieldMeta | null,
): ExtendedFieldKind {
  if (meta?.semanticType) return meta.semanticType;
  const extended = field as TableField & {
    semantic_type?: ExtendedFieldKind;
    options_json?: Record<string, unknown>;
  };
  if (extended.semantic_type) return extended.semantic_type;
  const optSem = extended.options_json?.semantic_type;
  if (
    optSem === "date_range" ||
    optSem === "member" ||
    optSem === "rollup" ||
    optSem === "formula" ||
    optSem === "relation"
  ) {
    return optSem;
  }
  return field.type;
}

export function resolveExtendedFieldIcon(kind: ExtendedFieldKind): ToneIconName {
  switch (kind) {
    case "number":
      return "hash";
    case "boolean":
      return "check-square";
    case "date":
      return "calendar";
    case "date_range":
      return "clock";
    case "select":
      return "tag";
    case "multi_select":
      return "layers";
    case "member":
      return "users";
    case "url":
      return "link";
    case "email":
      return "message-square";
    case "relation":
      return "git-branch";
    case "rollup":
      return "sigma";
    case "formula":
      return "sparkles";
    default:
      return "type";
  }
}

export function extendedFieldTypeLabel(kind: ExtendedFieldKind): string {
  const zh = resolvedLocale() === "zh-CN";
  switch (kind) {
    case "date_range":
      return zh ? "日期范围" : "Date range";
    case "member":
      return zh ? "成员" : "Member";
    case "rollup":
      return zh ? "汇总 (Rollup)" : "Rollup";
    case "formula":
      return zh ? "公式 (Formula)" : "Formula";
    default: {
      const translated = (t as (k: string) => string)(`tables.fieldType.${kind}`);
      return translated && !translated.startsWith("tables.fieldType.") ? translated : kind;
    }
  }
}

export function extendedFieldTypeSelectItems(): SelectItem[] {
  return EXTENDED_FIELD_KINDS.map((kind) => ({
    value: kind,
    title: extendedFieldTypeLabel(kind),
  }));
}

export function extractExtendedFieldMetaFromOptions(
  optionsJson?: Record<string, unknown> | null,
): ExtendedFieldMeta | null {
  if (!optionsJson || typeof optionsJson !== "object") return null;
  const meta: ExtendedFieldMeta = {};
  const sem = optionsJson.semantic_type;
  if (typeof sem === "string" && (EXTENDED_FIELD_KINDS as readonly string[]).includes(sem)) {
    meta.semanticType = sem as ExtendedFieldKind;
  }
  if (Array.isArray(optionsJson.options)) {
    meta.options = optionsJson.options.map((v) => String(v)).filter(Boolean);
  }
  if (optionsJson.option_colors && typeof optionsJson.option_colors === "object") {
    meta.optionColors = optionsJson.option_colors as Record<string, TagToneKey>;
  }
  if (typeof optionsJson.relation_target === "string") {
    meta.relationTarget = optionsJson.relation_target;
  } else if (typeof optionsJson.target_table_id === "string") {
    meta.relationTarget = optionsJson.target_table_id;
  }
  if (typeof optionsJson.reminder_enabled === "boolean") {
    meta.reminderEnabled = optionsJson.reminder_enabled;
  }
  if (typeof optionsJson.allow_multiple_members === "boolean") {
    meta.allowMultipleMembers = optionsJson.allow_multiple_members;
  }
  const relKey =
    typeof optionsJson.relation_field === "string"
      ? optionsJson.relation_field
      : typeof optionsJson.rollup_relation_field === "string"
        ? optionsJson.rollup_relation_field
        : "";
  const rollupOp = optionsJson.agg ?? optionsJson.rollup_op;
  if (
    relKey &&
    (rollupOp === "count" ||
      rollupOp === "sum" ||
      rollupOp === "avg" ||
      rollupOp === "min" ||
      rollupOp === "max")
  ) {
    const rawTarget =
      typeof optionsJson.target_field === "string"
        ? optionsJson.target_field
        : typeof optionsJson.rollup_target_field === "string"
          ? optionsJson.rollup_target_field
          : "";
    meta.rollup = {
      relationFieldKey: relKey,
      targetFieldKey: rawTarget || undefined,
      op: rollupOp,
    };
  }
  const rawExpr =
    typeof optionsJson.expression === "string"
      ? optionsJson.expression
      : typeof optionsJson.formula_expr === "string"
        ? optionsJson.formula_expr
        : "";
  if (rawExpr.trim()) {
    meta.formula = { expression: rawExpr.trim() };
  }
  if (typeof optionsJson.multiple === "boolean") {
    meta.allowMultipleMembers = optionsJson.multiple;
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

export function toServerCompatibleFieldType(kind: ExtendedFieldKind): TableFieldType {
  switch (kind) {
    case "date_range":
      return "date";
    case "member":
    case "rollup":
    case "formula":
      return "text";
    default:
      return kind;
  }
}

export function buildFieldOptionsJson(
  kind: ExtendedFieldKind,
  meta: ExtendedFieldMeta,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (kind === "select" || kind === "multi_select") {
    if (meta.options && meta.options.length > 0) out.options = meta.options;
    if (meta.optionColors && Object.keys(meta.optionColors).length > 0) {
      out.option_colors = meta.optionColors;
    }
  } else if (kind === "relation") {
    out.semantic_type = "relation";
    if (meta.relationTarget) {
      out.target_table_id = meta.relationTarget;
      out.relation_target = meta.relationTarget;
    }
  } else if (kind === "date_range") {
    out.semantic_type = "date_range";
    out.reminder_enabled = Boolean(meta.reminderEnabled);
  } else if (kind === "member") {
    out.semantic_type = "member";
    out.multiple = Boolean(meta.allowMultipleMembers);
    out.allow_multiple_members = Boolean(meta.allowMultipleMembers);
  } else if (kind === "rollup") {
    out.semantic_type = "rollup";
    if (meta.rollup) {
      out.relation_field = meta.rollup.relationFieldKey;
      out.rollup_relation_field = meta.rollup.relationFieldKey;
      if (meta.rollup.targetFieldKey) {
        out.target_field = meta.rollup.targetFieldKey;
        out.rollup_target_field = meta.rollup.targetFieldKey;
      }
      out.agg = meta.rollup.op;
      out.rollup_op = meta.rollup.op;
    }
  } else if (kind === "formula") {
    out.semantic_type = "formula";
    if (meta.formula?.expression) {
      out.expression = meta.formula.expression;
      out.formula_expr = meta.formula.expression;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/* ── Tag Palette Helpers (multi_select & select) ─────────────────────── */

export function getTagToneSpec(
  tag: string,
  optionColors?: Record<string, TagToneKey>,
): TagToneSpec {
  const explicit = optionColors?.[tag];
  if (explicit) {
    const found = TAG_PALETTE.find((p) => p.key === explicit);
    if (found) return found;
  }
  let hash = 0;
  for (let i = 0; i < tag.length; i += 1) {
    hash = (hash * 31 + tag.charCodeAt(i)) | 0;
  }
  const idx = Math.abs(hash) % TAG_PALETTE.length;
  return TAG_PALETTE[idx] ?? TAG_PALETTE[0];
}

export function normalizeMultiSelectValues(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof raw === "string" && raw.trim()) {
    return raw
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/* ── Date Range + Reminder Helpers ───────────────────────────────────── */

/**
 * Parses `"2026-05-01 ~ 2026-05-08 | remind:2026-05-07 09:00"` or `"2026-05-01"` into structured range.
 */
export function parseDateRangeValue(raw: unknown): DateRangeValue {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const rem =
      typeof obj.reminder === "string" && obj.reminder.trim()
        ? obj.reminder.trim()
        : typeof obj.reminder_at === "string" && obj.reminder_at.trim()
          ? obj.reminder_at.trim()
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
    if (remMatch?.[1]) {
      reminder = remMatch[1].trim();
    }
  }

  const rangeParts = mainPart.split(/\s*(?:~|to|\.\.)\s*/i);
  const start = (rangeParts[0] ?? "").trim();
  const end = (rangeParts[1] ?? "").trim();
  return { start, end, ...(reminder ? { reminder } : {}) };
}

export function formatDateRangeValue(val: DateRangeValue): string {
  const start = val.start.trim();
  const end = val.end.trim();
  const reminder = val.reminder?.trim() ?? "";
  if (!start && !end && !reminder) return "";
  const base = start && end ? `${start} ~ ${end}` : start || end;
  return reminder ? `${base} | remind:${reminder}` : base;
}

/* ── Member Helpers ──────────────────────────────────────────────────── */

export function parseMemberValues(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof raw === "string" && raw.trim()) {
    return raw
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export function memberInitial(label: string): string {
  const clean = label.trim();
  if (!clean) return "?";
  return clean.slice(0, 1).toUpperCase();
}

/* ── Relation Record Link Formatting ─────────────────────────────────── */

export function formatRelationRecordToken(
  spaceId: string,
  targetTableId: string,
  record: TableRecord,
  targetFields: readonly TableField[],
): string {
  const title = getRecordTitle(record, [...targetFields]).replace(/[|,]/g, " ").trim();
  const uri = `fdb://${encodeURIComponent(spaceId)}/tables/${encodeURIComponent(targetTableId)}/records/${encodeURIComponent(record.id)}`;
  return `${title || record.id.slice(0, 8)}|${uri}`;
}

/* ── Rollup Evaluator (Read-Only Aggregated Value) ───────────────────── */

export interface RollupResult {
  display: string;
  numericValue: number | null;
  linkedCount: number;
}

export function evaluateRollupValue(
  record: TableRecord,
  meta: ExtendedFieldMeta | null | undefined,
  relatedRecordsByTable: Readonly<Record<string, readonly TableRecord[]>>,
  allFields: readonly TableField[],
): RollupResult {
  const cfg = meta?.rollup;
  if (!cfg || !cfg.relationFieldKey) {
    return { display: "—", numericValue: null, linkedCount: 0 };
  }
  const relRaw = record.cells[cfg.relationFieldKey];
  const links = parseRelationLinks(relRaw);
  if (links.length === 0) {
    return {
      display: cfg.op === "count" ? "0" : "—",
      numericValue: cfg.op === "count" ? 0 : null,
      linkedCount: 0,
    };
  }

  const relField = allFields.find((f) => f.key === cfg.relationFieldKey);
  const fallbackTableId = relField?.relation_target ?? null;

  const matchedRecords: TableRecord[] = [];
  for (const link of links) {
    const parsed = parseTargetUri(link.uri);
    const tableId = parsed.targetId ?? fallbackTableId;
    const pool = tableId ? (relatedRecordsByTable[tableId] ?? []) : Object.values(relatedRecordsByTable).flat();
    let hit: TableRecord | undefined;
    if (parsed.recordId) {
      hit = pool.find((r) => r.id === parsed.recordId);
    }
    if (!hit) {
      const needle = link.label.toLowerCase();
      hit = pool.find(
        (r) =>
          r.id === link.raw ||
          (r.title && r.title.toLowerCase() === needle) ||
          Object.values(r.cells).some((v) => typeof v === "string" && v.toLowerCase() === needle),
      );
    }
    if (hit) matchedRecords.push(hit);
  }

  const linkedCount = matchedRecords.length > 0 ? matchedRecords.length : links.length;
  if (cfg.op === "count") {
    return {
      display: String(linkedCount),
      numericValue: linkedCount,
      linkedCount,
    };
  }

  const targetKey = cfg.targetFieldKey;
  if (!targetKey) {
    return { display: String(linkedCount), numericValue: linkedCount, linkedCount };
  }

  const nums: number[] = [];
  for (const rec of matchedRecords) {
    const raw = rec.cells[targetKey];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      nums.push(raw);
    } else if (typeof raw === "string" && raw.trim() !== "") {
      const n = Number(raw);
      if (Number.isFinite(n)) nums.push(n);
    }
  }

  if (nums.length === 0) {
    return { display: "—", numericValue: null, linkedCount };
  }

  let val = 0;
  if (cfg.op === "sum") val = nums.reduce((a, b) => a + b, 0);
  else if (cfg.op === "avg") val = nums.reduce((a, b) => a + b, 0) / nums.length;
  else if (cfg.op === "min") val = Math.min(...nums);
  else if (cfg.op === "max") val = Math.max(...nums);

  const rounded = Math.round(val * 100) / 100;
  return {
    display: rounded.toLocaleString(resolvedBcp47()),
    numericValue: rounded,
    linkedCount,
  };
}

/* ── Safe Recursive-Descent Formula Evaluator (ZERO eval / Function) ── */

type FormulaValue = number | string | boolean | null;

type FormulaToken =
  | { type: "number"; value: number }
  | { type: "string"; value: string }
  | { type: "ident"; value: string }
  | { type: "field"; value: string }
  | { type: "op"; value: string }
  | { type: "paren"; value: "(" | ")" }
  | { type: "comma" };

function tokenizeFormula(input: string): FormulaToken[] {
  const tokens: FormulaToken[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "{") {
      const end = input.indexOf("}", i + 1);
      if (end < 0) throw new Error("Unclosed field reference");
      tokens.push({ type: "field", value: input.slice(i + 1, end).trim() });
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let str = "";
      i += 1;
      while (i < len && input[i] !== quote) {
        if (input[i] === "\\" && i + 1 < len) {
          str += input[i + 1];
          i += 2;
        } else {
          str += input[i];
          i += 1;
        }
      }
      if (i >= len) throw new Error("Unterminated string literal");
      i += 1;
      tokens.push({ type: "string", value: str });
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let numStr = "";
      while (i < len && /[0-9.]/.test(input[i])) {
        numStr += input[i];
        i += 1;
      }
      const parsed = Number(numStr);
      if (!Number.isFinite(parsed)) throw new Error(`Invalid number: ${numStr}`);
      tokens.push({ type: "number", value: parsed });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let ident = "";
      while (i < len && /[A-Za-z0-9_]/.test(input[i])) {
        ident += input[i];
        i += 1;
      }
      tokens.push({ type: "ident", value: ident });
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ type: "paren", value: ch });
      i += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "comma" });
      i += 1;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === ">=" || two === "<=" || two === "&&" || two === "||") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if ("+-*/%><=!".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    throw new Error(`Unexpected token: ${ch}`);
  }
  return tokens;
}

function toNumber(v: FormulaValue): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function isTruthy(v: FormulaValue): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0 && Number.isFinite(v);
  return v.trim().length > 0;
}

export interface FormulaEvalResult {
  ok: boolean;
  value: FormulaValue;
  display: string;
  error?: string;
}

/**
 * Evaluates a safe formula expression against a table record without `eval` or `Function`.
 * Supports `{field_key}` references, arithmetic (`+ - * / %`), comparisons (`== != > >= < <=`),
 * logic (`&& || !`), and built-ins (`SUM`, `AVG`, `MIN`, `MAX`, `ROUND`, `ABS`, `CONCAT`,
 * `LEN`, `UPPER`, `LOWER`, `IF`, `COALESCE`).
 */
export function evaluateFormulaExpression(
  expression: string,
  record: TableRecord,
  fields: readonly TableField[],
): FormulaEvalResult {
  const trimmed = expression.trim();
  if (!trimmed) {
    return { ok: true, value: null, display: "—" };
  }
  try {
    const tokens = tokenizeFormula(trimmed);
    let pos = 0;

    const peek = (): FormulaToken | undefined => tokens[pos];
    const consume = (): FormulaToken => tokens[pos++];

    const lookupField = (ref: string): FormulaValue => {
      const direct = record.cells[ref];
      if (direct !== undefined) {
        return Array.isArray(direct) ? direct.join(", ") : (direct as FormulaValue);
      }
      const matched = fields.find(
        (f) => f.key.toLowerCase() === ref.toLowerCase() || f.name.toLowerCase() === ref.toLowerCase(),
      );
      if (!matched) return null;
      const val = record.cells[matched.key];
      if (val === undefined) return null;
      return Array.isArray(val) ? val.join(", ") : (val as FormulaValue);
    };

    const callFunction = (name: string, args: FormulaValue[]): FormulaValue => {
      const fn = name.toUpperCase();
      switch (fn) {
        case "SUM":
          return args.reduce<number>((acc, a) => acc + toNumber(a), 0);
        case "AVG":
          return args.length > 0
            ? args.reduce<number>((acc, a) => acc + toNumber(a), 0) / args.length
            : 0;
        case "MIN":
          return args.length > 0 ? Math.min(...args.map(toNumber)) : 0;
        case "MAX":
          return args.length > 0 ? Math.max(...args.map(toNumber)) : 0;
        case "ABS":
          return Math.abs(toNumber(args[0] ?? 0));
        case "ROUND": {
          const val = toNumber(args[0] ?? 0);
          const digits = Math.max(0, Math.min(6, Math.trunc(toNumber(args[1] ?? 0))));
          const factor = Math.pow(10, digits);
          return Math.round(val * factor) / factor;
        }
        case "CONCAT":
          return args.map((a) => (a === null ? "" : String(a))).join("");
        case "LEN":
          return String(args[0] ?? "").length;
        case "UPPER":
          return String(args[0] ?? "").toUpperCase();
        case "LOWER":
          return String(args[0] ?? "").toLowerCase();
        case "IF":
          return isTruthy(args[0] ?? false) ? (args[1] ?? null) : (args[2] ?? null);
        case "COALESCE":
          for (const a of args) {
            if (a !== null && a !== "") return a;
          }
          return null;
        default:
          throw new Error(`Unknown function: ${name}`);
      }
    };

    const parseOr = (): FormulaValue => {
      let left = parseAnd();
      while (peek()?.type === "op" && (peek() as { type: "op"; value: string }).value === "||") {
        consume();
        const right = parseAnd();
        left = isTruthy(left) || isTruthy(right);
      }
      return left;
    };

    const parseAnd = (): FormulaValue => {
      let left = parseCompare();
      while (peek()?.type === "op" && (peek() as { type: "op"; value: string }).value === "&&") {
        consume();
        const right = parseCompare();
        left = isTruthy(left) && isTruthy(right);
      }
      return left;
    };

    const parseCompare = (): FormulaValue => {
      let left = parseAddSub();
      while (
        peek()?.type === "op" &&
        ["==", "!=", "=", ">", ">=", "<", "<="].includes(
          (peek() as { type: "op"; value: string }).value,
        )
      ) {
        const op = (consume() as { type: "op"; value: string }).value;
        const right = parseAddSub();
        if (op === "==" || op === "=") left = left === right || String(left ?? "") === String(right ?? "");
        else if (op === "!=") left = left !== right && String(left ?? "") !== String(right ?? "");
        else if (op === ">") left = toNumber(left) > toNumber(right);
        else if (op === ">=") left = toNumber(left) >= toNumber(right);
        else if (op === "<") left = toNumber(left) < toNumber(right);
        else if (op === "<=") left = toNumber(left) <= toNumber(right);
      }
      return left;
    };

    const parseAddSub = (): FormulaValue => {
      let left = parseMulDiv();
      while (
        peek()?.type === "op" &&
        ((peek() as { type: "op"; value: string }).value === "+" ||
          (peek() as { type: "op"; value: string }).value === "-")
      ) {
        const op = (consume() as { type: "op"; value: string }).value;
        const right = parseMulDiv();
        if (op === "+") {
          if (typeof left === "string" || typeof right === "string") {
            left = `${left ?? ""}${right ?? ""}`;
          } else {
            left = toNumber(left) + toNumber(right);
          }
        } else {
          left = toNumber(left) - toNumber(right);
        }
      }
      return left;
    };

    const parseMulDiv = (): FormulaValue => {
      let left = parseUnary();
      while (
        peek()?.type === "op" &&
        ["*", "/", "%"].includes((peek() as { type: "op"; value: string }).value)
      ) {
        const op = (consume() as { type: "op"; value: string }).value;
        const right = parseUnary();
        const r = toNumber(right);
        if (op === "*") left = toNumber(left) * r;
        else if (op === "/") left = r === 0 ? null : toNumber(left) / r;
        else left = r === 0 ? null : toNumber(left) % r;
      }
      return left;
    };

    const parseUnary = (): FormulaValue => {
      const tok = peek();
      if (tok?.type === "op" && (tok.value === "-" || tok.value === "+" || tok.value === "!")) {
        consume();
        const operand = parseUnary();
        if (tok.value === "-") return -toNumber(operand);
        if (tok.value === "+") return toNumber(operand);
        return !isTruthy(operand);
      }
      return parsePrimary();
    };

    const parsePrimary = (): FormulaValue => {
      const tok = peek();
      if (!tok) throw new Error("Unexpected end of formula");
      if (tok.type === "number") {
        consume();
        return tok.value;
      }
      if (tok.type === "string") {
        consume();
        return tok.value;
      }
      if (tok.type === "field") {
        consume();
        return lookupField(tok.value);
      }
      if (tok.type === "ident") {
        consume();
        const upper = tok.value.toUpperCase();
        if (peek()?.type === "paren" && (peek() as { type: "paren"; value: string }).value === "(") {
          consume(); // "("
          const args: FormulaValue[] = [];
          if (!(peek()?.type === "paren" && (peek() as { type: "paren"; value: string }).value === ")")) {
            args.push(parseOr());
            while (peek()?.type === "comma") {
              consume();
              args.push(parseOr());
            }
          }
          const closing = consume();
          if (!closing || closing.type !== "paren" || closing.value !== ")") {
            throw new Error("Expected ')'");
          }
          return callFunction(tok.value, args);
        }
        if (upper === "TRUE") return true;
        if (upper === "FALSE") return false;
        if (upper === "NULL") return null;
        return lookupField(tok.value);
      }
      if (tok.type === "paren" && tok.value === "(") {
        consume();
        const val = parseOr();
        const closing = consume();
        if (!closing || closing.type !== "paren" || closing.value !== ")") {
          throw new Error("Expected ')'");
        }
        return val;
      }
      throw new Error("Invalid syntax");
    };

    const result = parseOr();
    if (pos < tokens.length) {
      throw new Error("Trailing tokens");
    }
    let display = "—";
    if (typeof result === "number") {
      const rounded = Math.round(result * 10000) / 10000;
      display = rounded.toLocaleString(resolvedBcp47());
    } else if (typeof result === "boolean") {
      display = result ? t("common.yes") : t("common.no");
    } else if (typeof result === "string" && result !== "") {
      display = result;
    }
    return { ok: true, value: result, display };
  } catch (err) {
    return {
      ok: false,
      value: null,
      display: "#ERR",
      error: err instanceof Error ? err.message : "Formula error",
    };
  }
}

/* ── Bilingual Widget Copy ───────────────────────────────────────────── */

function widgetCopy() {
  const zh = resolvedLocale() === "zh-CN";
  return {
    addTagPlaceholder: zh ? "输入新标签后按 Enter" : "New tag, press Enter",
    pickTags: zh ? "选择或新增标签" : "Pick or add tags",
    dateStart: zh ? "开始日期" : "Start date",
    dateEnd: zh ? "结束日期" : "End date",
    reminderLabel: zh ? "截止提醒" : "Reminder",
    reminderPlaceholder: "YYYY-MM-DD HH:mm",
    pickMembers: zh ? "选择空间成员" : "Select space members",
    noMembers: zh ? "暂无空间成员" : "No space members",
    searchMember: zh ? "搜索成员…" : "Search member…",
    linkRecord: zh ? "关联跨表记录" : "Link table record",
    noTargetTable: zh ? "请先在列设置中选择目标表" : "Configure target table in field settings",
    noRecordsToLink: zh ? "目标表暂无记录" : "No records in target table",
    searchRecords: zh ? "搜索目标记录…" : "Search target records…",
    readOnlyRollup: zh ? "汇总字段（自动计算）" : "Rollup (auto-aggregated)",
    readOnlyFormula: zh ? "公式字段（自动计算）" : "Formula (auto-computed)",
    emptyValue: zh ? "空" : "Empty",
  };
}

/* ── Compact Cell Display Widget (Grid Cells & Cards) ────────────────── */

export interface TableFieldCellBadgeProps {
  field: TableField;
  record: TableRecord;
  meta?: ExtendedFieldMeta | null;
  allFields: readonly TableField[];
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
  onOpenRelation?: (link: RelationLinkItem) => void;
}

export function TableFieldCellBadge(props: TableFieldCellBadgeProps): JSX.Element {
  const kind = () => resolveExtendedFieldKind(props.field, props.meta);
  const rawVal = () => props.record.cells[props.field.key];

  return (
    <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
      {/* Multi-select with restrained Tone UI palette badges */}
      <If when={kind() === "multi_select"}>
        <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
          <Each
            of={normalizeMultiSelectValues(rawVal()).slice(0, 3)}
            key={(tag, i) => `ms:${props.record.id}:${props.field.key}:${i}:${tag}`}
          >
            {(tag) => {
              const tone = () => getTagToneSpec(tag(), props.meta?.optionColors);
              return (
                <View class={`px-1.5 py-0.5 rounded-[5px] shrink-0 ${tone().badgeClass}`}>
                  <Text class={`text-xs font-medium truncate max-w-[96px] ${tone().textClass}`}>
                    {tag()}
                  </Text>
                </View>
              );
            }}
          </Each>
          <If when={normalizeMultiSelectValues(rawVal()).length > 3}>
            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
              {`+${normalizeMultiSelectValues(rawVal()).length - 3}`}
            </Text>
          </If>
        </View>
      </If>

      {/* Date range with optional reminder icon */}
      <If when={kind() === "date_range"}>
        {(() => {
          const range = () => parseDateRangeValue(rawVal());
          return (
            <View class="flex-1 flex-row items-center gap-1.5 min-w-0">
              <If when={Boolean(range().start || range().end)}>
                <ToneIcon name="calendar" size={12} class="tint-ink-tertiary shrink-0" />
                <Text class="text-xs text-foreground tabular-nums truncate">
                  {range().start && range().end
                    ? `${range().start} ~ ${range().end}`
                    : range().start || range().end}
                </Text>
              </If>
              <If when={Boolean(range().reminder)}>
                <View class="px-1 py-0.5 rounded-[4px] bg-warning/15 flex-row items-center gap-0.5 shrink-0">
                  <ToneIcon name="bell" size={10} class="tint-warning" />
                </View>
              </If>
            </View>
          );
        })()}
      </If>

      {/* Space Member chips */}
      <If when={kind() === "member"}>
        <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
          <Each
            of={parseMemberValues(rawVal()).slice(0, 2)}
            key={(m, i) => `mem:${props.record.id}:${props.field.key}:${i}:${m}`}
          >
            {(member) => (
              <View class="flex-row items-center gap-1 pl-0.5 pr-1.5 py-0.5 rounded-full bg-tint-field border border-border shrink-0">
                <View class="h-4 w-4 rounded-full bg-tint-strong items-center justify-center">
                  <Text class="text-[10px] font-semibold text-foreground">
                    {memberInitial(member())}
                  </Text>
                </View>
                <Text class="text-xs text-foreground truncate max-w-[84px]">{member()}</Text>
              </View>
            )}
          </Each>
          <If when={parseMemberValues(rawVal()).length > 2}>
            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
              {`+${parseMemberValues(rawVal()).length - 2}`}
            </Text>
          </If>
        </View>
      </If>

      {/* Relation cross-table linked record chips */}
      <If when={kind() === "relation"}>
        <View class="flex-1 flex-row items-center gap-1 min-w-0 overflow-hidden">
          <Each
            of={parseRelationLinks(rawVal()).slice(0, 2)}
            key={(l, i) => `rel:${props.record.id}:${props.field.key}:${i}:${l.raw}`}
          >
            {(link) => (
              <View class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-[5px] bg-tint-field border border-border shrink-0">
                <ToneIcon name="git-branch" size={10} class="tint-ink-tertiary shrink-0" />
                <Text class="text-xs text-foreground truncate max-w-[100px]">{link().label}</Text>
              </View>
            )}
          </Each>
          <If when={parseRelationLinks(rawVal()).length > 2}>
            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
              {`+${parseRelationLinks(rawVal()).length - 2}`}
            </Text>
          </If>
        </View>
      </If>

      {/* Rollup read-only aggregated badge */}
      <If when={kind() === "rollup"}>
        {(() => {
          const res = () =>
            evaluateRollupValue(
              props.record,
              props.meta,
              props.relatedRecordsByTable ?? {},
              props.allFields,
            );
          return (
            <View
              testID={`tables-rollup-badge-${props.record.id}-${props.field.key}`}
              class="flex-row items-center gap-1 px-2 py-0.5 rounded-[6px] bg-tint-group border border-border/80"
            >
              <ToneIcon name="sigma" size={11} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs font-medium text-foreground tabular-nums">{res().display}</Text>
            </View>
          );
        })()}
      </If>

      {/* Formula read-only computed badge */}
      <If when={kind() === "formula"}>
        {(() => {
          const res = () =>
            evaluateFormulaExpression(
              props.meta?.formula?.expression ?? "",
              props.record,
              props.allFields,
            );
          return (
            <View
              testID={`tables-formula-badge-${props.record.id}-${props.field.key}`}
              class={`flex-row items-center gap-1 px-2 py-0.5 rounded-[6px] border ${
                res().ok
                  ? "bg-tint-group border-border/80"
                  : "bg-destructive/10 border-destructive/30"
              }`}
            >
              <ToneIcon
                name={res().ok ? "sparkles" : "alert-circle"}
                size={11}
                class={res().ok ? "tint-ink-secondary shrink-0" : "tint-destructive shrink-0"}
              />
              <Text
                class={`text-xs font-medium tabular-nums truncate ${
                  res().ok ? "text-foreground" : "text-destructive"
                }`}
              >
                {res().display}
              </Text>
            </View>
          );
        })()}
      </If>
    </View>
  );
}

/* ── Full Interactive Field Editor Widget (Row-as-Page & Popover) ────── */

export interface TableFieldWidgetEditorProps {
  spaceId: string;
  field: TableField;
  record: TableRecord;
  value: string | number | boolean | string[] | null | undefined;
  meta?: ExtendedFieldMeta | null;
  allFields: readonly TableField[];
  siblingTables?: readonly TableSchema[];
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
  spaceMembers?: readonly SpaceMemberOption[];
  onEnsureRelatedRecords?: (tableId: string) => void;
  onValueChange: (
    fieldKey: string,
    value: string | number | boolean | string[] | null,
  ) => void;
  onOpenRelation?: (link: RelationLinkItem) => void;
}

export function TableFieldWidgetEditor(props: TableFieldWidgetEditorProps): JSX.Element {
  const kind = computed<ExtendedFieldKind>(() =>
    resolveExtendedFieldKind(props.field, props.meta),
  );
  const copy = () => widgetCopy();

  // Popover open signals (strictly controlled via onOpenChange ONLY — zero trigger onPress!)
  const tagPickerOpen = signal<boolean>(false);
  const newTagDraft = signal<string>("");
  const tagComposing = signal<boolean>(false);
  const memberPickerOpen = signal<boolean>(false);
  const memberSearch = signal<string>("");
  const relationPickerOpen = signal<boolean>(false);
  const relationSearch = signal<string>("");

  // Multi-select helpers
  const currentTags = computed<string[]>(() => normalizeMultiSelectValues(props.value));
  const availableTags = computed<string[]>(() => {
    const merged = new Set<string>([
      ...(props.field.options ?? []),
      ...(props.meta?.options ?? []),
      ...currentTags(),
    ]);
    return [...merged];
  });

  const toggleTag = (tag: string) => {
    const cur = currentTags();
    const next = cur.includes(tag) ? cur.filter((tItem) => tItem !== tag) : [...cur, tag];
    props.onValueChange(props.field.key, next);
  };

  const addDraftTag = () => {
    const clean = newTagDraft().trim();
    if (!clean) return;
    if (!currentTags().includes(clean)) {
      props.onValueChange(props.field.key, [...currentTags(), clean]);
    }
    newTagDraft.set("");
  };

  // Date range helpers
  const dateRange = computed<DateRangeValue>(() => parseDateRangeValue(props.value));
  const updateDateRange = (patch: Partial<DateRangeValue>) => {
    const next: DateRangeValue = {
      ...dateRange(),
      ...patch,
    };
    props.onValueChange(props.field.key, formatDateRangeValue(next) || null);
  };

  // Member helpers
  const currentMembers = computed<string[]>(() => parseMemberValues(props.value));
  const filteredMembers = computed<SpaceMemberOption[]>(() => {
    const q = memberSearch().trim().toLowerCase();
    const pool = props.spaceMembers ?? [];
    if (!q) return [...pool];
    return pool.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        (m.email && m.email.toLowerCase().includes(q)),
    );
  });

  const toggleMember = (member: SpaceMemberOption) => {
    const cur = currentMembers();
    const allowMulti = Boolean(props.meta?.allowMultipleMembers);
    let next: string[];
    if (cur.includes(member.name)) {
      next = cur.filter((m) => m !== member.name);
    } else if (allowMulti) {
      next = [...cur, member.name];
    } else {
      next = [member.name];
    }
    props.onValueChange(props.field.key, allowMulti ? next : (next[0] ?? null));
    if (!allowMulti) memberPickerOpen.set(false);
  };

  // Relation cross-table helpers
  const targetTable = computed<TableSchema | null>(() => {
    const targetRef = props.meta?.relationTarget ?? props.field.relation_target ?? "";
    const siblings = props.siblingTables ?? [];
    if (targetRef) {
      const exact = siblings.find(
        (tb) => tb.id === targetRef || tb.name.toLowerCase() === targetRef.toLowerCase(),
      );
      if (exact) return exact;
    }
    return siblings[0] ?? null;
  });

  const currentRelationLinks = computed<RelationLinkItem[]>(() => parseRelationLinks(props.value));

  const targetTableRecords = computed<readonly TableRecord[]>(() => {
    const tb = targetTable();
    if (!tb) return [];
    const pool = props.relatedRecordsByTable?.[tb.id] ?? [];
    const q = relationSearch().trim().toLowerCase();
    if (!q) return pool;
    return pool.filter((rec) =>
      getRecordTitle(rec, tb.fields).toLowerCase().includes(q),
    );
  });

  const isRecordLinked = (recId: string): boolean =>
    currentRelationLinks().some((link) => {
      const parsed = parseTargetUri(link.uri);
      return parsed.recordId === recId || link.raw.includes(recId);
    });

  const toggleRelationRecord = (rec: TableRecord) => {
    const tb = targetTable();
    if (!tb) return;
    const links = currentRelationLinks();
    if (isRecordLinked(rec.id)) {
      const remaining = links
        .filter((l) => {
          const parsed = parseTargetUri(l.uri);
          return parsed.recordId !== rec.id && !l.raw.includes(rec.id);
        })
        .map((l) => l.raw);
      props.onValueChange(props.field.key, remaining.join(", ") || null);
    } else {
      const token = formatRelationRecordToken(props.spaceId, tb.id, rec, tb.fields);
      const next = [...links.map((l) => l.raw), token];
      props.onValueChange(props.field.key, next.join(", "));
    }
  };

  return (
    <View class="gap-1.5" testID={`tables-field-widget-${props.field.key}`}>
      {/* 1. Multi-select palette badges + tag picker Popover */}
      <If when={kind() === "multi_select"}>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Each of={currentTags()} key={(tag) => `sel:${props.field.key}:${tag}`}>
            {(tag) => {
              const tone = () => getTagToneSpec(tag(), props.meta?.optionColors);
              return (
                <View class={`flex-row items-center gap-1 pl-2 pr-1 py-0.5 rounded-[6px] ${tone().badgeClass}`}>
                  <Text class={`text-xs font-medium ${tone().textClass}`}>{tag()}</Text>
                  <Button
                    testID={`tables-ms-remove-${props.field.key}-${tag()}`}
                    accessibilityLabel={t("common.delete")}
                    class="h-4 w-4 items-center justify-center rounded-full hover:bg-tint-strong"
                    onPress={() => toggleTag(tag())}
                  >
                    <ToneIcon name="x" size={10} class="tint-ink-tertiary" />
                  </Button>
                </View>
              );
            }}
          </Each>

          <Popover
            open={tagPickerOpen()}
            placement="bottom"
            align="start"
            offset={4}
            closeOnEscape={true}
            closeOnPressOutside={true}
            popupStyle={MOTION.popover}
            popupClass="w-[240px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-2 gap-2"
            onOpenChange={({ open }) => tagPickerOpen.set(open)}
            onCancel={() => tagPickerOpen.set(false)}
            trigger={
              <Button
                testID={`tables-ms-picker-btn-${props.field.key}`}
                accessibilityLabel={copy().pickTags}
                style={MOTION.press}
                class="h-6 px-2 rounded-[6px] border border-border bg-tint-group hover:bg-tint-field flex-row items-center gap-1 active:scale-[0.96]"
              >
                <ToneIcon name="plus" size={11} class="tint-ink-secondary" />
                <Text class="text-xs text-ink-secondary">{copy().pickTags}</Text>
              </Button>
            }
          >
            <View class="gap-2" testID={`tables-ms-picker-menu-${props.field.key}`}>
              <View class="flex-row items-center gap-1">
                <Input
                  testID={`tables-ms-new-tag-${props.field.key}`}
                  value={newTagDraft()}
                  placeholder={copy().addTagPlaceholder}
                  submitBehavior="submit"
                  class="flex-1 h-7 px-2 rounded-[6px] bg-tint-field border border-input text-xs text-foreground placeholder:text-ink-tertiary"
                  onCompositionChange={({ composing }) => tagComposing.set(composing)}
                  onChange={({ value }) => newTagDraft.set(value)}
                  onSubmit={() => {
                    if (tagComposing()) return;
                    addDraftTag();
                  }}
                />
                <ToneButton label="+" variant="secondary" size="sm" onPress={addDraftTag} />
              </View>
              <View class="flex-row flex-wrap gap-1">
                <Each of={availableTags()} key={(opt) => `opt:${props.field.key}:${opt}`}>
                  {(opt) => {
                    const picked = () => currentTags().includes(opt());
                    const tone = () => getTagToneSpec(opt(), props.meta?.optionColors);
                    return (
                      <Button
                        testID={`tables-ms-opt-${props.field.key}-${opt()}`}
                        selected={picked()}
                        style={MOTION.press}
                        class={`px-2 py-0.5 rounded-[6px] flex-row items-center gap-1 active:scale-[0.96] ${tone().badgeClass}`}
                        onPress={() => toggleTag(opt())}
                      >
                        <Text class={`text-xs font-medium ${tone().textClass}`}>{opt()}</Text>
                        <If when={picked()}>
                          <ToneIcon name="check" size={10} class="tint-foreground" />
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </View>
          </Popover>
        </View>
      </If>

      {/* 2. Date range (start + end + optional reminder) */}
      <If when={kind() === "date_range"}>
        <View class="gap-1.5" testID={`tables-daterange-${props.field.key}`}>
          <View class="flex-row items-center gap-1.5">
            <ToneInput
              class="flex-1"
              value={dateRange().start}
              placeholder={`${copy().dateStart} (YYYY-MM-DD)`}
              testID={`tables-daterange-start-${props.field.key}`}
              onChange={(v) => updateDateRange({ start: v })}
            />
            <Text class="text-xs text-ink-tertiary">~</Text>
            <ToneInput
              class="flex-1"
              value={dateRange().end}
              placeholder={`${copy().dateEnd} (YYYY-MM-DD)`}
              testID={`tables-daterange-end-${props.field.key}`}
              onChange={(v) => updateDateRange({ end: v })}
            />
          </View>
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="bell" size={12} class="tint-ink-tertiary shrink-0" />
            <ToneInput
              class="flex-1"
              value={dateRange().reminder ?? ""}
              placeholder={`${copy().reminderLabel} (${copy().reminderPlaceholder})`}
              testID={`tables-daterange-reminder-${props.field.key}`}
              onChange={(v) => updateDateRange({ reminder: v })}
            />
          </View>
        </View>
      </If>

      {/* 3. Space Member picker & chip */}
      <If when={kind() === "member"}>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Each of={currentMembers()} key={(m) => `mchip:${props.field.key}:${m}`}>
            {(member) => (
              <View class="flex-row items-center gap-1 pl-1 pr-1.5 py-0.5 rounded-full bg-tint-field border border-border">
                <View class="h-4 w-4 rounded-full bg-tint-strong items-center justify-center">
                  <Text class="text-[10px] font-semibold text-foreground">
                    {memberInitial(member())}
                  </Text>
                </View>
                <Text class="text-xs text-foreground">{member()}</Text>
                <Button
                  accessibilityLabel={t("common.delete")}
                  class="h-4 w-4 items-center justify-center rounded-full hover:bg-tint-strong"
                  onPress={() => {
                    const next = currentMembers().filter((x) => x !== member());
                    props.onValueChange(
                      props.field.key,
                      props.meta?.allowMultipleMembers ? next : (next[0] ?? null),
                    );
                  }}
                >
                  <ToneIcon name="x" size={10} class="tint-ink-tertiary" />
                </Button>
              </View>
            )}
          </Each>

          <Popover
            open={memberPickerOpen()}
            placement="bottom"
            align="start"
            offset={4}
            closeOnEscape={true}
            closeOnPressOutside={true}
            popupStyle={MOTION.popover}
            popupClass="w-[240px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-2 gap-1.5"
            onOpenChange={({ open }) => memberPickerOpen.set(open)}
            onCancel={() => memberPickerOpen.set(false)}
            trigger={
              <Button
                testID={`tables-member-picker-btn-${props.field.key}`}
                accessibilityLabel={copy().pickMembers}
                style={MOTION.press}
                class="h-6 px-2 rounded-[6px] border border-border bg-tint-group hover:bg-tint-field flex-row items-center gap-1 active:scale-[0.96]"
              >
                <ToneIcon name="users" size={11} class="tint-ink-secondary" />
                <Text class="text-xs text-ink-secondary">{copy().pickMembers}</Text>
              </Button>
            }
          >
            <View class="gap-1.5" testID={`tables-member-picker-menu-${props.field.key}`}>
              <Input
                value={memberSearch()}
                placeholder={copy().searchMember}
                class="h-7 px-2 rounded-[6px] bg-tint-field border border-input text-xs text-foreground placeholder:text-ink-tertiary"
                onChange={({ value }) => memberSearch.set(value)}
              />
              <If
                when={filteredMembers().length > 0}
                else={<Text class="text-xs text-ink-tertiary px-1 py-2">{copy().noMembers}</Text>}
              >
                <Scroll class="max-h-[180px]" contentClass="gap-0.5">
                  <Each of={filteredMembers()} key={(m) => m.id}>
                    {(member) => {
                      const picked = () => currentMembers().includes(member().name);
                      return (
                        <Button
                          testID={`tables-member-opt-${props.field.key}-${member().id}`}
                          class="w-full flex-row items-center justify-between gap-2 px-2 py-1.5 rounded-[7px] hover:bg-tint-field"
                          onPress={() => toggleMember(member())}
                        >
                          <View class="flex-row items-center gap-2 min-w-0 flex-1">
                            <View class="h-5 w-5 rounded-full bg-tint-strong items-center justify-center shrink-0">
                              <Text class="text-[10px] font-semibold text-foreground">
                                {memberInitial(member().name)}
                              </Text>
                            </View>
                            <View class="min-w-0 flex-1">
                              <Text class="text-xs font-medium text-foreground truncate">
                                {member().name}
                              </Text>
                              <If when={Boolean(member().email)}>
                                <Text class="text-[11px] text-ink-tertiary truncate">
                                  {member().email ?? ""}
                                </Text>
                              </If>
                            </View>
                          </View>
                          <If when={picked()}>
                            <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
                          </If>
                        </Button>
                      );
                    }}
                  </Each>
                </Scroll>
              </If>
            </View>
          </Popover>
        </View>
      </If>

      {/* 4. Cross-Table Relation Record Selector */}
      <If when={kind() === "relation"}>
        <View class="gap-1.5">
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Each
              of={currentRelationLinks()}
              key={(l, idx) => `${props.field.key}:${idx}:${l.raw}`}
            >
              {(link, idx) => (
                <View class="flex-row items-center gap-1 pl-2 pr-1 py-0.5 rounded-[6px] bg-tint-field border border-border">
                  <Button
                    testID={`tables-relation-chip-${props.field.key}-${idx()}`}
                    accessibilityLabel={t("tables.relationOpenA11y", { label: link().label })}
                    style={MOTION.press}
                    class="flex-row items-center gap-1 hover:opacity-80 active:scale-[0.97]"
                    onPress={() => props.onOpenRelation?.(link())}
                  >
                    <ToneIcon name="git-branch" size={11} class="tint-ink-tertiary" />
                    <Text class="text-xs text-foreground">{link().label}</Text>
                    <ToneIcon name="chevron-right" size={10} class="tint-ink-tertiary" />
                  </Button>
                  <Button
                    accessibilityLabel={t("common.delete")}
                    class="h-4 w-4 items-center justify-center rounded-full hover:bg-tint-strong"
                    onPress={() => {
                      const remaining = currentRelationLinks()
                        .filter((_, i) => i !== idx())
                        .map((item) => item.raw);
                      props.onValueChange(props.field.key, remaining.join(", ") || null);
                    }}
                  >
                    <ToneIcon name="x" size={10} class="tint-ink-tertiary" />
                  </Button>
                </View>
              )}
            </Each>

            <Popover
              open={relationPickerOpen()}
              placement="bottom"
              align="start"
              offset={4}
              closeOnEscape={true}
              closeOnPressOutside={true}
              popupStyle={MOTION.popover}
              popupClass="w-[268px] rounded-[12px] bg-panel border border-outline shadow-tone-m p-2 gap-1.5"
              onOpenChange={({ open }) => {
                relationPickerOpen.set(open);
                if (open && targetTable()) {
                  props.onEnsureRelatedRecords?.(targetTable()!.id);
                }
              }}
              onCancel={() => relationPickerOpen.set(false)}
              trigger={
                <Button
                  testID={`tables-relation-picker-btn-${props.field.key}`}
                  accessibilityLabel={copy().linkRecord}
                  style={MOTION.press}
                  class="h-6 px-2 rounded-[6px] border border-border bg-tint-group hover:bg-tint-field flex-row items-center gap-1 active:scale-[0.96]"
                >
                  <ToneIcon name="plus" size={11} class="tint-ink-secondary" />
                  <Text class="text-xs text-ink-secondary">{copy().linkRecord}</Text>
                </Button>
              }
            >
              <View class="gap-1.5" testID={`tables-relation-picker-menu-${props.field.key}`}>
                <If
                  when={Boolean(targetTable())}
                  else={<Text class="text-xs text-ink-tertiary p-1">{copy().noTargetTable}</Text>}
                >
                  <View class="flex-row items-center gap-1.5 px-1">
                    <ToneIcon name="table-2" size={12} class="tint-ink-tertiary" />
                    <Text class="text-xs font-medium text-ink-secondary truncate">
                      {targetTable()?.name ?? ""}
                    </Text>
                  </View>
                  <Input
                    value={relationSearch()}
                    placeholder={copy().searchRecords}
                    class="h-7 px-2 rounded-[6px] bg-tint-field border border-input text-xs text-foreground placeholder:text-ink-tertiary"
                    onChange={({ value }) => relationSearch.set(value)}
                  />
                  <If
                    when={targetTableRecords().length > 0}
                    else={
                      <Text class="text-xs text-ink-tertiary px-1 py-2">
                        {copy().noRecordsToLink}
                      </Text>
                    }
                  >
                    <Scroll class="max-h-[200px]" contentClass="gap-0.5">
                      <Each of={[...targetTableRecords()]} key={(r) => r.id}>
                        {(rec) => {
                          const linked = () => isRecordLinked(rec().id);
                          return (
                            <Button
                              testID={`tables-relation-pick-${props.field.key}-${rec().id}`}
                              class="w-full flex-row items-center justify-between gap-2 px-2 py-1.5 rounded-[7px] hover:bg-tint-field"
                              onPress={() => toggleRelationRecord(rec())}
                            >
                              <Text class="text-xs text-foreground truncate flex-1">
                                {getRecordTitle(rec(), targetTable()?.fields ?? [])}
                              </Text>
                              <If when={linked()}>
                                <ToneIcon name="check" size={12} class="tint-foreground shrink-0" />
                              </If>
                            </Button>
                          );
                        }}
                      </Each>
                    </Scroll>
                  </If>
                </If>
              </View>
            </Popover>
          </View>
        </View>
      </If>

      {/* 5. Rollup Read-Only Display */}
      <If when={kind() === "rollup"}>
        <View class="flex-row items-center justify-between gap-2 px-2.5 py-1.5 rounded-[8px] bg-tint-group border border-border/70">
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="sigma" size={13} class="tint-ink-secondary" />
            <Text class="text-sm font-semibold text-foreground tabular-nums">
              {
                evaluateRollupValue(
                  props.record,
                  props.meta,
                  props.relatedRecordsByTable ?? {},
                  props.allFields,
                ).display
              }
            </Text>
          </View>
          <Text class="text-xs text-ink-tertiary">{copy().readOnlyRollup}</Text>
        </View>
      </If>

      {/* 6. Formula Read-Only Display */}
      <If when={kind() === "formula"}>
        {(() => {
          const res = () =>
            evaluateFormulaExpression(
              props.meta?.formula?.expression ?? "",
              props.record,
              props.allFields,
            );
          return (
            <View class="flex-row items-center justify-between gap-2 px-2.5 py-1.5 rounded-[8px] bg-tint-group border border-border/70">
              <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                <ToneIcon
                  name={res().ok ? "sparkles" : "alert-circle"}
                  size={13}
                  class={res().ok ? "tint-ink-secondary shrink-0" : "tint-destructive shrink-0"}
                />
                <Text
                  class={`text-sm font-semibold tabular-nums truncate ${
                    res().ok ? "text-foreground" : "text-destructive"
                  }`}
                >
                  {res().display}
                </Text>
              </View>
              <Text class="text-xs text-ink-tertiary shrink-0">{copy().readOnlyFormula}</Text>
            </View>
          );
        })()}
      </If>

      {/* 7. Core fallback fields: boolean, select, text/number/date/url/email */}
      <If when={kind() === "boolean"}>
        <ToneButton
          label={Boolean(props.value) ? t("common.yes") : t("common.no")}
          variant="secondary"
          size="sm"
          selected={Boolean(props.value)}
          onPress={() => props.onValueChange(props.field.key, !Boolean(props.value))}
        />
      </If>

      <If when={kind() === "select" && (props.field.options?.length ?? 0) > 0}>
        <StyledSelect
          items={[
            { value: "__empty__", title: t("common.noneSelected") },
            ...(props.field.options ?? []).map((opt) => ({ value: opt, title: opt })),
          ]}
          value={typeof props.value === "string" && props.value ? props.value : "__empty__"}
          accessibilityLabel={props.field.name}
          onChange={(v) => {
            const next = !v || v === "__empty__" ? null : v;
            props.onValueChange(props.field.key, next);
          }}
        />
      </If>
    </View>
  );
}
