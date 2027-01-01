/**
 * Unit tests for helpers extracted from `PagesView.tsx` (Wave 2 Slice 1):
 * `fdb-embed` cell formatting, chrome storage key, and the page rich-session factory.
 */
import { describe, expect, test } from "nsh/test";
import {
  createPageRichSession,
  formatEmbedCellValue,
  pageChromeStorageKey,
  SLASH_SUGGESTION_KEY,
} from "./pagesEditorHelpers";

describe("pagesEditorHelpers", () => {
  test("pageChromeStorageKey namespaces per page id", () => {
    expect(pageChromeStorageKey("doc-1")).toBe("fdbase.page.chrome.doc-1");
    expect(SLASH_SUGGESTION_KEY).toBe("slash");
  });

  test("formatEmbedCellValue passes primitives through and strips remind metadata", () => {
    expect(formatEmbedCellValue(null)).toBe(null);
    expect(formatEmbedCellValue(undefined)).toBe(undefined);
    expect(formatEmbedCellValue(42)).toBe(42);
    expect(formatEmbedCellValue(true)).toBe(true);
    expect(formatEmbedCellValue("2026-01-12 ~ 2026-02-05 | remind:1d")).toBe(
      "2026-01-12 ~ 2026-02-05",
    );
  });

  test("formatEmbedCellValue renders relation strings, arrays, and objects as labels", () => {
    expect(formatEmbedCellValue("Spec|fdb://s1/page/p1, Plan|fdb://s1/page/p2")).toBe(
      "Spec · Plan",
    );
    expect(formatEmbedCellValue(["a", 2, null, { label: "Label" }])).toBe("a · 2 · Label");
    expect(formatEmbedCellValue({ start: "2026-01-01", end: "2026-01-02" })).toBe(
      "2026-01-01 ~ 2026-01-02",
    );
    expect(formatEmbedCellValue({ display_name: "Alice" })).toBe("Alice");
    expect(formatEmbedCellValue({ unknown: 1 })).toBe("");
  });

  test("createPageRichSession seeds markdown content with slash suggestion enabled", () => {
    const session = createPageRichSession("# Hello\n\nWorld");
    expect(session.getMarkdown()).toContain("# Hello");
    expect(session.suggestion(SLASH_SUGGESTION_KEY)).toBeDefined();
  });
});
