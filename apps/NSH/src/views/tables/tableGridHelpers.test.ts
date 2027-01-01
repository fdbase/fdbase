/**
 * Unit tests for W19 (Excel-grade grid navigation & inline cell parsing),
 * W22 (column visibility & inline bottom `+ New row`), and W23 (Row-as-Page 3-mode open).
 */
import { describe, expect, test } from "nsh/test";
import type { TableField } from "../../lib/types";
import {
  buildInlineNewRowCells,
  canHideColumn,
  clampCellCoord,
  cycleRowPageMode,
  getHiddenFields,
  getVisibleFields,
  hiddenColumnsStorageKey,
  isPrintableDirectTypeKey,
  moveGridCellFocus,
  normalizeRowPageMode,
  parseInlineCellInput,
  rawCellToEditableText,
  resolveFieldTypeIcon,
  restoreAllHiddenColumns,
  ROW_PAGE_MODES,
  rowPageModeStorageKey,
  sanitizeHiddenColumnKeys,
  shouldIgnoreKeyForIme,
  toggleColumnVisibility,
} from "./tableGridHelpers";

const SAMPLE_FIELDS: TableField[] = [
  { id: "f1", key: "title", name: "Title", type: "text" },
  { id: "f2", key: "status", name: "Status", type: "select", options: ["Todo", "Done"] },
  { id: "f3", key: "points", name: "Points", type: "number" },
  { id: "f4", key: "done", name: "Done", type: "boolean" },
];

describe("W19: Grid cell focus clamping & Excel-grade keyboard traversal", () => {
  test("clampCellCoord handles empty grids and out-of-bounds coordinates", () => {
    expect(clampCellCoord({ row: 0, col: 0 }, 0, 4)).toBeNull();
    expect(clampCellCoord({ row: 0, col: 0 }, 3, 0)).toBeNull();
    expect(clampCellCoord(null, 3, 4)).toBeNull();
    expect(clampCellCoord({ row: -2, col: 99 }, 3, 4)).toEqual({ row: 0, col: 3 });
    expect(clampCellCoord({ row: 10, col: -5 }, 3, 4)).toEqual({ row: 2, col: 0 });
  });

  test("arrow keys clamp cleanly at grid boundaries", () => {
    expect(moveGridCellFocus({ row: 0, col: 0 }, "up", 3, 4)).toEqual({ row: 0, col: 0 });
    expect(moveGridCellFocus({ row: 0, col: 0 }, "left", 3, 4)).toEqual({ row: 0, col: 0 });
    expect(moveGridCellFocus({ row: 2, col: 3 }, "down", 3, 4)).toEqual({ row: 2, col: 3 });
    expect(moveGridCellFocus({ row: 2, col: 3 }, "right", 3, 4)).toEqual({ row: 2, col: 3 });
    expect(moveGridCellFocus({ row: 1, col: 1 }, "right", 3, 4)).toEqual({ row: 1, col: 2 });
    expect(moveGridCellFocus({ row: 1, col: 1 }, "down", 3, 4)).toEqual({ row: 2, col: 1 });
  });

  test("Tab / Shift+Tab wrap across rows and Enter commits downward", () => {
    // Tab wraps to col 0 of next row at row end
    expect(moveGridCellFocus({ row: 0, col: 3 }, "next", 3, 4)).toEqual({ row: 1, col: 0 });
    // Tab stops at final cell
    expect(moveGridCellFocus({ row: 2, col: 3 }, "next", 3, 4)).toEqual({ row: 2, col: 3 });
    // Shift+Tab wraps to last col of previous row at row start
    expect(moveGridCellFocus({ row: 1, col: 0 }, "prev", 3, 4)).toEqual({ row: 0, col: 3 });
    // Shift+Tab stops at (0, 0)
    expect(moveGridCellFocus({ row: 0, col: 0 }, "prev", 3, 4)).toEqual({ row: 0, col: 0 });
    // Enter moves straight down in the same column
    expect(moveGridCellFocus({ row: 0, col: 2 }, "commitDown", 3, 4)).toEqual({ row: 1, col: 2 });
    expect(moveGridCellFocus({ row: 2, col: 2 }, "commitDown", 3, 4)).toEqual({ row: 2, col: 2 });
    // Initial focus when null starts at (0, 0)
    expect(moveGridCellFocus(null, "next", 3, 4)).toEqual({ row: 0, col: 0 });
  });

  test("IME composition guard and direct printable typing detection", () => {
    expect(shouldIgnoreKeyForIme({ isComposing: true }, false)).toBe(true);
    expect(shouldIgnoreKeyForIme({ isComposing: false }, true)).toBe(true);
    expect(shouldIgnoreKeyForIme({ isComposing: false }, false)).toBe(false);

    expect(isPrintableDirectTypeKey({ key: "a" })).toBe(true);
    expect(isPrintableDirectTypeKey({ key: "9", modifiers: { shift: true } })).toBe(true);
    expect(isPrintableDirectTypeKey({ key: "c", modifiers: { platform: true } })).toBe(false);
    expect(isPrintableDirectTypeKey({ key: "c", modifiers: { control: true } })).toBe(false);
    expect(isPrintableDirectTypeKey({ key: "Enter" })).toBe(false);
    expect(isPrintableDirectTypeKey({ key: "a", isComposing: true })).toBe(false);
  });

  test("inline cell parsing, editable text conversion, and field icons", () => {
    expect(parseInlineCellInput(SAMPLE_FIELDS[2], "42.5")).toBe(42.5);
    expect(parseInlineCellInput(SAMPLE_FIELDS[2], "  ")).toBeNull();
    expect(parseInlineCellInput(SAMPLE_FIELDS[2], "not-a-num")).toBeNull();
    expect(parseInlineCellInput(SAMPLE_FIELDS[3], "true")).toBe(true);
    expect(parseInlineCellInput(SAMPLE_FIELDS[3], "是")).toBe(true);
    expect(parseInlineCellInput(SAMPLE_FIELDS[3], "false")).toBe(false);
    expect(
      parseInlineCellInput({ key: "tags", name: "Tags", type: "multi_select" }, "alpha, beta，gamma"),
    ).toEqual(["alpha", "beta", "gamma"]);

    expect(rawCellToEditableText(["a", "b"])).toBe("a, b");
    expect(rawCellToEditableText(null)).toBe("");
    expect(rawCellToEditableText(12)).toBe("12");

    expect(resolveFieldTypeIcon("text")).toBe("type");
    expect(resolveFieldTypeIcon("number")).toBe("hash");
    expect(resolveFieldTypeIcon("boolean")).toBe("check-square");
    expect(resolveFieldTypeIcon("date")).toBe("calendar");
    expect(resolveFieldTypeIcon("relation")).toBe("git-branch");
  });
});

describe("W22: Column visibility & inline bottom + New row helpers", () => {
  test("getVisibleFields, getHiddenFields, and canHideColumn enforce >= 1 visible column", () => {
    expect(getVisibleFields(SAMPLE_FIELDS, []).map((f) => f.key)).toEqual([
      "title",
      "status",
      "points",
      "done",
    ]);
    expect(getVisibleFields(SAMPLE_FIELDS, ["status", "done"]).map((f) => f.key)).toEqual([
      "title",
      "points",
    ]);
    expect(getHiddenFields(SAMPLE_FIELDS, ["status", "done"]).map((f) => f.key)).toEqual([
      "status",
      "done",
    ]);

    // If all keys are listed as hidden, falls back to keeping first column visible
    expect(
      getVisibleFields(SAMPLE_FIELDS, ["title", "status", "points", "done"]).map((f) => f.key),
    ).toEqual(["title"]);

    // Cannot hide the last visible column
    expect(canHideColumn(SAMPLE_FIELDS, ["status", "points", "done"], "title")).toBe(false);
    expect(canHideColumn(SAMPLE_FIELDS, ["status", "points"], "title")).toBe(true);
  });

  test("toggleColumnVisibility, sanitizeHiddenColumnKeys, and restoreAllHiddenColumns", () => {
    let hidden: string[] = [];
    hidden = toggleColumnVisibility(SAMPLE_FIELDS, hidden, "status");
    expect(hidden).toEqual(["status"]);

    hidden = toggleColumnVisibility(SAMPLE_FIELDS, hidden, "points");
    hidden = toggleColumnVisibility(SAMPLE_FIELDS, hidden, "done");
    expect(hidden).toEqual(["status", "points", "done"]);

    // Attempting to hide last remaining visible column ("title") is blocked
    const unchanged = toggleColumnVisibility(SAMPLE_FIELDS, hidden, "title");
    expect(unchanged).toEqual(["status", "points", "done"]);

    // Restoring one column works
    hidden = toggleColumnVisibility(SAMPLE_FIELDS, hidden, "status");
    expect(hidden).toEqual(["points", "done"]);

    // Sanitize strips deleted field keys and duplicates
    expect(sanitizeHiddenColumnKeys(SAMPLE_FIELDS, ["ghost", "points", "points"])).toEqual([
      "points",
    ]);

    expect(restoreAllHiddenColumns()).toEqual([]);
    expect(hiddenColumnsStorageKey("sp-1", "tbl-9")).toBe("fdbase.table.hiddenCols.sp-1.tbl-9");
  });

  test("buildInlineNewRowCells targets primary text field or falls back to first field", () => {
    const res = buildInlineNewRowCells(SAMPLE_FIELDS, "  Ship W19/W22/W23  ");
    expect(res.primaryField?.key).toBe("title");
    expect(res.cells).toEqual({ title: "Ship W19/W22/W23" });

    const emptyRes = buildInlineNewRowCells(SAMPLE_FIELDS, "   ");
    expect(emptyRes.cells).toEqual({});

    const numericOnly: TableField[] = [{ key: "amount", name: "Amount", type: "number" }];
    const numRes = buildInlineNewRowCells(numericOnly, "99");
    expect(numRes.primaryField?.key).toBe("amount");
    expect(numRes.cells).toEqual({ amount: 99 });
  });
});

describe("W23: Row-as-Page 3-mode open helpers", () => {
  test("ROW_PAGE_MODES, normalizeRowPageMode, and cycleRowPageMode", () => {
    expect(ROW_PAGE_MODES).toEqual(["peek", "center", "full"]);
    expect(normalizeRowPageMode("peek")).toBe("peek");
    expect(normalizeRowPageMode("center")).toBe("center");
    expect(normalizeRowPageMode("full")).toBe("full");
    expect(normalizeRowPageMode("unknown")).toBe("peek");
    expect(normalizeRowPageMode(null)).toBe("peek");

    expect(cycleRowPageMode("peek")).toBe("center");
    expect(cycleRowPageMode("center")).toBe("full");
    expect(cycleRowPageMode("full")).toBe("peek");
    expect(rowPageModeStorageKey("sp-1")).toBe("fdbase.table.rowPageMode.sp-1");
  });
});
