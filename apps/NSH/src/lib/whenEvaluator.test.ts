import { describe, expect, test } from "nsh/test";
import golden from "../../../../docs/contracts/when-clause-golden.json";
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
} from "./whenEvaluator";

describe("NSH WhenEvaluator golden contract parity", () => {
  test("matches all contract limits and positive vectors", () => {
    expect(golden.limits.max_expr_length).toBe(MAX_WHEN_EXPR_LENGTH);
    expect(golden.limits.max_tokens).toBe(MAX_WHEN_TOKENS);
    expect(golden.limits.max_depth).toBe(MAX_WHEN_DEPTH);
    expect(golden.limits.max_array_items).toBe(MAX_WHEN_ARRAY_ITEMS);

    for (const c of golden.positive_cases) {
      expect(evaluateWhenClause(c.expr, c.context as WhenContext)).toBe(c.expected);
    }
    expect(evaluateOptionalWhenClause(undefined, {})).toBe(true);
    expect(evaluateOptionalWhenClause(null, {})).toBe(true);
  });

  test("rejects all negative security and limit vectors with matching error codes", () => {
    for (const c of golden.negative_cases) {
      let caught: unknown;
      try {
        parseWhenClause(c.expr);
      } catch (err) {
        caught = err;
      }
      expect(caught instanceof WhenClauseError).toBe(true);
      expect((caught as WhenClauseError).code).toBe(c.expected_error_code);
    }

    let lengthErr: unknown;
    try {
      parseWhenClause("a".repeat(MAX_WHEN_EXPR_LENGTH + 1));
    } catch (err) {
      lengthErr = err;
    }
    expect(lengthErr instanceof WhenClauseError).toBe(true);
    expect((lengthErr as WhenClauseError).code).toBe("expr_length_exceeded");
  });
});
