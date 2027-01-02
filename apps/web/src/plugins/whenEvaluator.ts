/** Deterministic, zero-script `when` clause evaluator (`when-clause-golden.json`). */
export const MAX_WHEN_EXPR_LENGTH = 1024;
export const MAX_WHEN_TOKENS = 128;
export const MAX_WHEN_DEPTH = 16;
export const MAX_WHEN_ARRAY_ITEMS = 32;
export type WhenValue = boolean | string | null;
export type WhenContext = Readonly<Record<string, WhenValue | undefined>>;
export type WhenErrorCode = 'empty_expression' | 'expr_length_exceeded' | 'token_limit_exceeded' | 'depth_limit_exceeded' | 'array_limit_exceeded' | 'unterminated_string' | 'invalid_token' | 'syntax_error';
export class WhenClauseError extends Error {
  readonly code: WhenErrorCode;
  constructor(code: WhenErrorCode, msg: string) { super(`${code}: ${msg}`); this.name = 'WhenClauseError'; this.code = code; }
}
type Tok = { k: 'op'; v: string } | { k: 'lit'; v: WhenValue } | { k: 'id'; v: string };
type Expr = { t: 'bin'; op: string; l: Expr; r: Expr } | { t: 'not'; e: Expr } | { t: 'in'; l: Expr; items: WhenValue[] } | { t: 'lit'; v: WhenValue } | { t: 'key'; v: string };
const fail = (code: WhenErrorCode, msg: string): never => { throw new WhenClauseError(code, msg); };
function tokenize(input: string): Tok[] {
  const chars = Array.from(input); if (chars.length > MAX_WHEN_EXPR_LENGTH) fail('expr_length_exceeded', 'len');
  const tokens: Tok[] = []; const push = (t: Tok): void => { if (tokens.push(t) > MAX_WHEN_TOKENS) fail('token_limit_exceeded', 'tokens'); };
  for (let i = 0; i < chars.length;) {
    const ch = chars[i]; if (/\s/.test(ch)) { i += 1; continue; }
    const two = ch + (chars[i + 1] ?? '');
    if (two === '&&' || two === '||' || two === '==' || two === '!=') { push({ k: 'op', v: two }); i += 2; continue; }
    if ('!()[],'.includes(ch)) { push({ k: 'op', v: ch }); i += 1; continue; }
    if (ch === '\'' || ch === '"') {
      const q = ch; i += 1; let out = ''; let closed = false;
      while (i < chars.length) {
        const c = chars[i];
        if (c === '\\') { const n = chars[i + 1]; if (n === undefined) fail('unterminated_string', 'esc'); if (n !== '\\' && n !== '\'' && n !== '"') fail('invalid_token', 'esc'); out += n; i += 2; }
        else if (c === q) { i += 1; closed = true; break; } else if (c === '\0') fail('invalid_token', 'nul'); else { out += c; i += 1; }
      }
      if (!closed) fail('unterminated_string', 'eof'); push({ k: 'lit', v: out }); continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const s = i; i += 1; while (i < chars.length && /[A-Za-z0-9_.-]/.test(chars[i])) i += 1;
      const w = chars.slice(s, i).join(''); if (w.endsWith('.') || w.includes('..')) fail('invalid_token', 'key');
      push(w === 'true' ? { k: 'lit', v: true } : w === 'false' ? { k: 'lit', v: false } : w === 'in' ? { k: 'op', v: 'in' } : { k: 'id', v: w }); continue;
    }
    fail('invalid_token', 'char');
  }
  return tokens;
}
class Parser {
  private pos = 0; private depth = 0;
  constructor(private readonly tokens: Tok[]) {}
  parseRoot(): Expr { const r = this.or(); if (this.pos < this.tokens.length) fail('syntax_error', 'trailing'); return r; }
  private eat(op: string): boolean { const t = this.tokens[this.pos]; if (t?.k === 'op' && t.v === op) { this.pos++; return true; } return false; }
  private enter(): void { if (++this.depth > MAX_WHEN_DEPTH) fail('depth_limit_exceeded', 'depth'); }
  private or(): Expr { let l = this.and(); while (this.eat('||')) l = { t: 'bin', op: '||', l, r: this.and() }; return l; }
  private and(): Expr { let l = this.unary(); while (this.eat('&&')) l = { t: 'bin', op: '&&', l, r: this.unary() }; return l; }
  private unary(): Expr { if (this.eat('!')) { this.enter(); const e = this.unary(); this.depth--; return { t: 'not', e }; } return this.cmp(); }
  private cmp(): Expr { const l = this.prim(); if (this.eat('==')) return { t: 'bin', op: '==', l, r: this.prim() }; if (this.eat('!=')) return { t: 'bin', op: '!=', l, r: this.prim() }; return this.eat('in') ? { t: 'in', l, items: this.arr() } : l; }
  private prim(): Expr {
    if (this.eat('(')) { this.enter(); const e = this.or(); this.depth--; if (!this.eat(')')) fail('syntax_error', ')'); return e; }
    const t = this.tokens[this.pos++]; if (t?.k === 'lit') return { t: 'lit', v: t.v }; if (t?.k === 'id') return { t: 'key', v: t.v }; return fail('syntax_error', 'atom');
  }
  private arr(): WhenValue[] {
    if (!this.eat('[')) fail('syntax_error', '['); const items: WhenValue[] = []; if (this.eat(']')) return items;
    while (true) { const t = this.tokens[this.pos++]; if (t?.k !== 'lit') fail('syntax_error', 'lit'); if (items.push(t.v) > MAX_WHEN_ARRAY_ITEMS) fail('array_limit_exceeded', 'arr'); if (this.eat(',')) continue; if (this.eat(']')) return items; fail('syntax_error', ']'); }
  }
}
const truthy = (v: WhenValue): boolean => (typeof v === 'boolean' ? v : typeof v === 'string' && v.length > 0);
function evalExpr(e: Expr, ctx: WhenContext): WhenValue {
  if (e.t === 'lit') return e.v;
  if (e.t === 'key') { if (!Object.prototype.hasOwnProperty.call(ctx, e.v)) return null; const v = ctx[e.v]; return typeof v === 'boolean' || typeof v === 'string' ? v : null; }
  if (e.t === 'not') return !truthy(evalExpr(e.e, ctx));
  if (e.t === 'in') { const v = evalExpr(e.l, ctx); return e.items.some((x) => x === v); }
  if (e.op === '||') return truthy(evalExpr(e.l, ctx)) || truthy(evalExpr(e.r, ctx));
  if (e.op === '&&') return truthy(evalExpr(e.l, ctx)) && truthy(evalExpr(e.r, ctx));
  return e.op === '==' ? evalExpr(e.l, ctx) === evalExpr(e.r, ctx) : evalExpr(e.l, ctx) !== evalExpr(e.r, ctx);
}
export interface CompiledWhenExpr { evaluate(ctx: WhenContext): boolean; }
export function parseWhenClause(expr: string): CompiledWhenExpr {
  const tokens = tokenize(expr); if (tokens.length === 0) fail('empty_expression', 'empty');
  const ast = new Parser(tokens).parseRoot(); return { evaluate: (ctx: WhenContext) => truthy(evalExpr(ast, ctx)) };
}
export const evaluateWhenClause = (expr: string, ctx: WhenContext): boolean => parseWhenClause(expr).evaluate(ctx);
export const evaluateOptionalWhenClause = (expr: string | undefined | null, ctx: WhenContext): boolean => (expr == null ? true : evaluateWhenClause(expr, ctx));
