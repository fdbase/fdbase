import { describe, expect, it } from 'vitest';
import {
  MAX_WHEN_ARRAY_ITEMS,
  MAX_WHEN_DEPTH,
  MAX_WHEN_EXPR_LENGTH,
  MAX_WHEN_TOKENS,
  WhenClauseError,
  evaluateOptionalWhenClause,
  evaluateWhenClause,
  parseWhenClause,
  type WhenContext,
} from './whenEvaluator';

interface GoldenContract {
  limits: {
    max_expr_length: number;
    max_tokens: number;
    max_depth: number;
    max_array_items: number;
  };
  positive_cases: Array<{
    name: string;
    expr: string;
    context: WhenContext;
    expected: boolean;
  }>;
  negative_cases: Array<{
    name: string;
    expr: string;
    expected_error_code: string;
  }>;
}

const NODE_FS = 'node:fs';
const { readFileSync } = (await import(NODE_FS)) as {
  readFileSync(path: URL, encoding: 'utf8'): string;
};

const golden = JSON.parse(
  readFileSync(new URL('../../../../docs/contracts/when-clause-golden.json', import.meta.url), 'utf8'),
) as GoldenContract;

describe('Web WhenEvaluator golden contract parity', () => {
  it('matches all contract limits and positive vectors', () => {
    expect(golden.limits.max_expr_length).toBe(MAX_WHEN_EXPR_LENGTH);
    expect(golden.limits.max_tokens).toBe(MAX_WHEN_TOKENS);
    expect(golden.limits.max_depth).toBe(MAX_WHEN_DEPTH);
    expect(golden.limits.max_array_items).toBe(MAX_WHEN_ARRAY_ITEMS);

    for (const c of golden.positive_cases) {
      expect(evaluateWhenClause(c.expr, c.context), c.name).toBe(c.expected);
    }
    expect(evaluateOptionalWhenClause(undefined, {})).toBe(true);
    expect(evaluateOptionalWhenClause(null, {})).toBe(true);
  });

  it('rejects all negative security and limit vectors with matching error codes', () => {
    for (const c of golden.negative_cases) {
      let caught: unknown;
      try {
        parseWhenClause(c.expr);
      } catch (err) {
        caught = err;
      }
      expect(caught, c.name).toBeInstanceOf(WhenClauseError);
      expect((caught as WhenClauseError).code, c.name).toBe(c.expected_error_code);
    }

    let lengthErr: unknown;
    try {
      parseWhenClause('a'.repeat(MAX_WHEN_EXPR_LENGTH + 1));
    } catch (err) {
      lengthErr = err;
    }
    expect(lengthErr).toBeInstanceOf(WhenClauseError);
    expect((lengthErr as WhenClauseError).code).toBe('expr_length_exceeded');
  });
});
