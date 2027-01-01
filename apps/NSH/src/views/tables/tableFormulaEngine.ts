/**
 * tableFormulaEngine.ts — Safe, cached recursive-descent Formula & O(1) Map-indexed Rollup engine.
 *
 * Highlights:
 * - Zero `eval` / `new Function`
 * - Per-expression compiled AST cache (`Map<string, FormulaAst>`)
 * - Full cross-platform function set: SUM, AVG, MIN, MAX, ABS, ROUND, CONCAT, LEN,
 *   UPPER, LOWER, TRIM, CONTAINS, AND, OR, NOT, IF, COALESCE, TODAY, DAYS_BETWEEN
 * - Real structured error messages (`error` + `#ERR: <reason>`)
 * - O(1) `Map<recordId, TableRecord>` lookup & relation-ID deduplication in Rollups
 * - Single-pass batch pre-computation (`computeTableDerivedBatch`) to eliminate 3x recomputation
 */
import { resolvedBcp47, t } from "../../lib/i18n";
import type { TableField, TableRecord } from "../../lib/types";

export {
  buildRelatedRecordIndex,
  type ComputedCellCacheEntry,
  computeTableDerivedBatch,
  evaluateRollupValue,
  type RelatedRecordIndex,
  type RollupResult,
  type TableDerivedBatchResult,
} from "./tableRollupEngine";

/* ── Compiled AST Safe Recursive-Descent Formula Engine ──────────────── */

export type FormulaValue = number | string | boolean | null;

type FormulaToken =
  | { type: "number"; value: number }
  | { type: "string"; value: string }
  | { type: "ident"; value: string }
  | { type: "field"; value: string }
  | { type: "op"; value: string }
  | { type: "paren"; value: "(" | ")" }
  | { type: "comma" };

type FormulaAst =
  | { kind: "lit"; value: FormulaValue }
  | { kind: "field"; ref: string }
  | { kind: "unary"; op: "-" | "+" | "!"; operand: FormulaAst }
  | { kind: "binary"; op: string; left: FormulaAst; right: FormulaAst }
  | { kind: "call"; name: string; args: FormulaAst[] };

const AST_CACHE_MAX = 256;
const compiledAstCache = new Map<string, { ast?: FormulaAst; error?: string }>();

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
      if (end < 0) throw new Error("Unclosed field reference '}'");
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
      if (i < len && (input[i] === "e" || input[i] === "E")) {
        numStr += input[i++];
        if (i < len && (input[i] === "+" || input[i] === "-")) {
          numStr += input[i++];
        }
        while (i < len && /[0-9]/.test(input[i])) {
          numStr += input[i++];
        }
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

function compileFormulaAst(expression: string): { ast?: FormulaAst; error?: string } {
  const cached = compiledAstCache.get(expression);
  if (cached) return cached;

  let compiled: { ast?: FormulaAst; error?: string };
  try {
    const tokens = tokenizeFormula(expression);
    let pos = 0;
    const peek = (): FormulaToken | undefined => tokens[pos];
    const consume = (): FormulaToken => tokens[pos++];

    const parseOr = (): FormulaAst => {
      let left = parseAnd();
      while (peek()?.type === "op" && (peek() as { type: "op"; value: string }).value === "||") {
        consume();
        left = { kind: "binary", op: "||", left, right: parseAnd() };
      }
      return left;
    };

    const parseAnd = (): FormulaAst => {
      let left = parseCompare();
      while (peek()?.type === "op" && (peek() as { type: "op"; value: string }).value === "&&") {
        consume();
        left = { kind: "binary", op: "&&", left, right: parseCompare() };
      }
      return left;
    };

    const parseCompare = (): FormulaAst => {
      let left = parseAddSub();
      while (
        peek()?.type === "op" &&
        ["==", "!=", "=", ">", ">=", "<", "<="].includes(
          (peek() as { type: "op"; value: string }).value,
        )
      ) {
        const op = (consume() as { type: "op"; value: string }).value;
        left = { kind: "binary", op, left, right: parseAddSub() };
      }
      return left;
    };

    const parseAddSub = (): FormulaAst => {
      let left = parseMulDiv();
      while (
        peek()?.type === "op" &&
        ((peek() as { type: "op"; value: string }).value === "+" ||
          (peek() as { type: "op"; value: string }).value === "-")
      ) {
        const op = (consume() as { type: "op"; value: string }).value;
        left = { kind: "binary", op, left, right: parseMulDiv() };
      }
      return left;
    };

    const parseMulDiv = (): FormulaAst => {
      let left = parseUnary();
      while (
        peek()?.type === "op" &&
        ["*", "/", "%"].includes((peek() as { type: "op"; value: string }).value)
      ) {
        const op = (consume() as { type: "op"; value: string }).value;
        left = { kind: "binary", op, left, right: parseUnary() };
      }
      return left;
    };

    const parseUnary = (): FormulaAst => {
      const tok = peek();
      if (tok?.type === "op" && (tok.value === "-" || tok.value === "+" || tok.value === "!")) {
        consume();
        return { kind: "unary", op: tok.value, operand: parseUnary() };
      }
      return parsePrimary();
    };

    const parsePrimary = (): FormulaAst => {
      const tok = peek();
      if (!tok) throw new Error("Unexpected end of formula");
      if (tok.type === "number") {
        consume();
        return { kind: "lit", value: tok.value };
      }
      if (tok.type === "string") {
        consume();
        return { kind: "lit", value: tok.value };
      }
      if (tok.type === "field") {
        consume();
        return { kind: "field", ref: tok.value };
      }
      if (tok.type === "ident") {
        consume();
        const upper = tok.value.toUpperCase();
        if (peek()?.type === "paren" && (peek() as { type: "paren"; value: string }).value === "(") {
          consume();
          const args: FormulaAst[] = [];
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
          return { kind: "call", name: tok.value, args };
        }
        if (upper === "TRUE") return { kind: "lit", value: true };
        if (upper === "FALSE") return { kind: "lit", value: false };
        if (upper === "NULL") return { kind: "lit", value: null };
        return { kind: "field", ref: tok.value };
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

    const ast = parseOr();
    if (pos < tokens.length) {
      throw new Error("Trailing unexpected tokens");
    }
    compiled = { ast };
  } catch (err) {
    compiled = { error: err instanceof Error ? err.message : "Formula syntax error" };
  }

  if (compiledAstCache.size >= AST_CACHE_MAX) {
    const firstKey = compiledAstCache.keys().next().value;
    if (firstKey !== undefined) compiledAstCache.delete(firstKey);
  }
  compiledAstCache.set(expression, compiled);
  return compiled;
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

function parseIsoDayMs(v: FormulaValue): number | null {
  if (typeof v !== "string") return null;
  const s = v.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

export interface FormulaEvalResult {
  ok: boolean;
  value: FormulaValue;
  display: string;
  error?: string;
}

function evalAstNode(
  node: FormulaAst,
  lookupField: (ref: string) => FormulaValue,
): FormulaValue {
  switch (node.kind) {
    case "lit":
      return node.value;
    case "field":
      return lookupField(node.ref);
    case "unary": {
      const operand = evalAstNode(node.operand, lookupField);
      if (node.op === "-") return -toNumber(operand);
      if (node.op === "+") return toNumber(operand);
      return !isTruthy(operand);
    }
    case "binary": {
      if (node.op === "||") {
        const l = evalAstNode(node.left, lookupField);
        return isTruthy(l) ? true : isTruthy(evalAstNode(node.right, lookupField));
      }
      if (node.op === "&&") {
        const l = evalAstNode(node.left, lookupField);
        return isTruthy(l) ? isTruthy(evalAstNode(node.right, lookupField)) : false;
      }
      const left = evalAstNode(node.left, lookupField);
      const right = evalAstNode(node.right, lookupField);
      switch (node.op) {
        case "+":
          if (typeof left === "string" || typeof right === "string") {
            return `${left ?? ""}${right ?? ""}`;
          }
          return toNumber(left) + toNumber(right);
        case "-":
          return toNumber(left) - toNumber(right);
        case "*":
          return toNumber(left) * toNumber(right);
        case "/": {
          const r = toNumber(right);
          return r === 0 ? null : toNumber(left) / r;
        }
        case "%": {
          const r = toNumber(right);
          return r === 0 ? null : toNumber(left) % r;
        }
        case "==":
        case "=":
          return left === right || String(left ?? "") === String(right ?? "");
        case "!=":
          return left !== right && String(left ?? "") !== String(right ?? "");
        case ">":
          return toNumber(left) > toNumber(right);
        case ">=":
          return toNumber(left) >= toNumber(right);
        case "<":
          return toNumber(left) < toNumber(right);
        case "<=":
          return toNumber(left) <= toNumber(right);
        default:
          throw new Error(`Unknown operator: ${node.op}`);
      }
    }
    case "call": {
      const fn = node.name.toUpperCase();
      if (fn === "IF") {
        const cond = node.args[0] ? evalAstNode(node.args[0], lookupField) : false;
        if (isTruthy(cond)) {
          return node.args[1] ? evalAstNode(node.args[1], lookupField) : null;
        }
        return node.args[2] ? evalAstNode(node.args[2], lookupField) : null;
      }
      const args = node.args.map((arg) => evalAstNode(arg, lookupField));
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
        case "TRIM":
          return String(args[0] ?? "").trim();
        case "CONTAINS":
          return String(args[0] ?? "")
            .toLowerCase()
            .includes(String(args[1] ?? "").toLowerCase());
        case "AND":
          return args.every(isTruthy);
        case "OR":
          return args.some(isTruthy);
        case "NOT":
          return !isTruthy(args[0] ?? false);
        case "TODAY":
          return new Date().toISOString().slice(0, 10);
        case "DAYS_BETWEEN": {
          const msA = parseIsoDayMs(args[0] ?? null);
          const msB = parseIsoDayMs(args[1] ?? null);
          if (msA === null || msB === null) return null;
          return Math.round((msB - msA) / 86_400_000);
        }
        case "COALESCE":
          for (const a of args) {
            if (a !== null && a !== "") return a;
          }
          return null;
        default:
          throw new Error(`Unknown function: ${node.name}`);
      }
    }
  }
}

export function evaluateFormulaExpression(
  expression: string,
  record: TableRecord,
  fields: readonly TableField[],
  fieldLookupMap?: ReadonlyMap<string, string>,
): FormulaEvalResult {
  const trimmed = expression.trim();
  if (!trimmed) {
    return { ok: true, value: null, display: "—" };
  }
  const compiled = compileFormulaAst(trimmed);
  if (compiled.error || !compiled.ast) {
    const errMsg = compiled.error ?? "Formula error";
    return {
      ok: false,
      value: null,
      display: `#ERR: ${errMsg}`,
      error: errMsg,
    };
  }

  const lookupField = (ref: string): FormulaValue => {
    const normalizeRaw = (raw: unknown): FormulaValue => {
      if (raw === undefined || raw === null) return null;
      if (Array.isArray(raw)) return raw.map((v) => String(v)).join(", ");
      if (typeof raw === "object") {
        const obj = raw as Record<string, unknown>;
        if (typeof obj.start === "string") return obj.start;
        if (typeof obj.label === "string") return obj.label;
        return JSON.stringify(obj);
      }
      return raw as FormulaValue;
    };
    const direct = record.cells[ref];
    if (direct !== undefined) return normalizeRaw(direct);
    const lower = ref.toLowerCase();
    const mappedKey = fieldLookupMap?.get(lower);
    if (mappedKey) return normalizeRaw(record.cells[mappedKey]);
    const matched = fields.find(
      (f) => f.key.toLowerCase() === lower || f.name.toLowerCase() === lower,
    );
    if (!matched) return null;
    return normalizeRaw(record.cells[matched.key]);
  };

  try {
    const result = evalAstNode(compiled.ast, lookupField);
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
    const errMsg = err instanceof Error ? err.message : "Formula error";
    return {
      ok: false,
      value: null,
      display: `#ERR: ${errMsg}`,
      error: errMsg,
    };
  }
}
