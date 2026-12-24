import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ADD_COL_WIDTH,
  COL_VIRTUAL_THRESHOLD,
  INDEX_COL_WIDTH,
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  buildSelectionCopyMatrix,
  clampColumnResizeWidth,
  clampContextMenuPosition,
  computeAutoFitColumnWidth,
  computeColumnVirtualWindow,
  computeEffectiveColumnSummaries,
  computeNextSortState,
  computeRowVirtualWindow,
  computeScrollTopForRow,
  computeTotalColSpan,
  computeTotalTableWidth,
  findFirstEditableColumnIndex,
  formatSummaryDisplay,
  getDefaultColumnWidth,
  getDefaultSummaryFn,
  isCellReadOnly,
  isGridCellInSelection,
  isInlineTextEditableCell,
  isMultiCellRange,
  isNumericSummaryCapable,
  resolveCopyRange,
  resolveNextCellAfterMove,
  resolvePasteStart,
  type GridSummaryLabels,
} from "../components/tables/table-grid-utils.ts";
import {
  buildFieldSubmitPayload,
  createInitialFieldFormState,
  extractFieldImpactDeps,
  formatCsvFileSize,
  getAllowedEditTypes,
  parseBulkChoicesInput,
  parseCsvHeaderLine,
  parseCsvPreviewStats,
  reorderChoiceRows,
  resolveFormulaFormat,
  resolveInitialUiType,
  toEditableChoiceRows,
  validateFieldForm,
  type EditableChoiceRow,
} from "../components/tables/table-modals-utils.ts";
import type { TableColumnSummary } from "../lib/api-data.ts";
import type { TableField, TableRecord } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const TABLES_DIR = path.join(WEB_ROOT, "src/components/tables");

const SUMMARY_LABELS: GridSummaryLabels = {
  count: "Count",
  nonEmpty: "Filled",
  empty: "Empty",
  filledPct: "Filled %",
  sum: "Sum",
  avg: "Avg",
  min: "Min",
  max: "Max",
};

function makeField(overrides: Partial<TableField>): TableField {
  return {
    id: overrides.id ?? `f-${overrides.field_key ?? "col"}`,
    table_id: "t-1",
    field_key: "col",
    name: "Col",
    type: "text",
    ...overrides,
  };
}

function makeRecord(
  id: string,
  autoNumber: number,
  data: Record<string, unknown>,
  extra?: Partial<TableRecord>,
): TableRecord {
  return {
    id,
    table_id: "t-1",
    auto_number: autoNumber,
    data,
    data_version: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...extra,
  };
}

describe("table-grid-utils: column widths, virtualization windows, and layout math", () => {
  it("returns type-appropriate default column widths and summary defaults", () => {
    assert.equal(getDefaultColumnWidth(makeField({ type: "checkbox" })), 96);
    assert.equal(getDefaultColumnWidth(makeField({ type: "auto_number" })), 92);
    assert.equal(getDefaultColumnWidth(makeField({ type: "percent" })), 144);
    assert.equal(getDefaultColumnWidth(makeField({ type: "number" })), 132);
    assert.equal(getDefaultColumnWidth(makeField({ type: "currency" })), 152);
    assert.equal(getDefaultColumnWidth(makeField({ type: "date" })), 136);
    assert.equal(getDefaultColumnWidth(makeField({ type: "datetime" })), 168);
    assert.equal(getDefaultColumnWidth(makeField({ type: "single_select" })), 156);
    assert.equal(getDefaultColumnWidth(makeField({ type: "select" })), 156);
    assert.equal(getDefaultColumnWidth(makeField({ type: "multi_select" })), 204);
    assert.equal(getDefaultColumnWidth(makeField({ type: "url" })), 204);
    assert.equal(getDefaultColumnWidth(makeField({ type: "email" })), 204);
    assert.equal(getDefaultColumnWidth(makeField({ type: "link" })), 204);
    assert.equal(getDefaultColumnWidth(makeField({ type: "relation" })), 204);
    assert.equal(getDefaultColumnWidth(makeField({ type: "long_text" })), 240);
    assert.equal(getDefaultColumnWidth(makeField({ type: "text" })), 184);

    assert.equal(getDefaultSummaryFn(makeField({ type: "text" }), 0), "count");
    assert.equal(getDefaultSummaryFn(makeField({ type: "currency" }), 1), "sum");
    assert.equal(getDefaultSummaryFn(makeField({ type: "number" }), 2), "sum");
    assert.equal(getDefaultSummaryFn(makeField({ type: "percent" }), 3), "avg");
    assert.equal(getDefaultSummaryFn(makeField({ type: "text" }), 4), "none");

    assert.equal(isNumericSummaryCapable(makeField({ type: "number" })), true);
    assert.equal(isNumericSummaryCapable(makeField({ type: "currency" })), true);
    assert.equal(isNumericSummaryCapable(makeField({ type: "formula" })), true);
    assert.equal(isNumericSummaryCapable(makeField({ type: "rollup" })), true);
    assert.equal(isNumericSummaryCapable(makeField({ type: "text" })), false);
  });

  it("computes non-virtualized and virtualized column windows with frozen primary column", () => {
    const smallFields = Array.from({ length: 6 }, (_, i) =>
      makeField({ id: `f-${i}`, field_key: `c${i}`, name: `Col ${i}`, type: "text" }),
    );
    const getW = (f: TableField) => getDefaultColumnWidth(f);

    const smallFrozen = computeColumnVirtualWindow({
      fields: smallFields,
      freezePrimary: true,
      getColWidth: getW,
      scrollLeft: 0,
      viewportWidth: 1000,
    });
    assert.equal(smallFrozen.frozenCols.length, 1);
    assert.equal(smallFrozen.frozenCols[0]?.colIdx, 0);
    assert.equal(smallFrozen.scrollableCols.length, 5);
    assert.equal(smallFrozen.scrollableCols[0]?.colIdx, 1);
    assert.equal(smallFrozen.leftSpacerWidth, 0);
    assert.equal(smallFrozen.rightSpacerWidth, 0);
    assert.equal(computeTotalColSpan(smallFrozen, true), 1 + 1 + 5 + 1);
    assert.equal(
      computeTotalTableWidth(smallFields, getW, true),
      INDEX_COL_WIDTH + 6 * 184 + ADD_COL_WIDTH,
    );

    const smallUnfrozen = computeColumnVirtualWindow({
      fields: smallFields,
      freezePrimary: false,
      getColWidth: getW,
      scrollLeft: 0,
      viewportWidth: 1000,
    });
    assert.equal(smallUnfrozen.frozenCols.length, 0);
    assert.equal(smallUnfrozen.scrollableCols.length, 6);
    assert.equal(computeTotalColSpan(smallUnfrozen, false), 1 + 6);

    // Wide table exceeding COL_VIRTUAL_THRESHOLD (14)
    const wideFields = Array.from({ length: COL_VIRTUAL_THRESHOLD + 12 }, (_, i) =>
      makeField({ id: `wf-${i}`, field_key: `wc${i}`, name: `Wide ${i}`, type: "text" }),
    );
    const wideMid = computeColumnVirtualWindow({
      fields: wideFields,
      freezePrimary: true,
      getColWidth: () => 200,
      scrollLeft: 1800,
      viewportWidth: 800,
    });
    assert.equal(wideMid.frozenCols.length, 1);
    assert.equal(wideMid.frozenCols[0]?.colIdx, 0);
    assert.ok(wideMid.leftSpacerWidth > 0, "Expected left spacer when scrolled horizontally");
    assert.ok(wideMid.rightSpacerWidth > 0, "Expected right spacer before table end");
    assert.ok(
      wideMid.scrollableCols.length < wideFields.length - 1,
      "Expected bounded virtualized column count",
    );
    const renderedWidth =
      wideMid.leftSpacerWidth + wideMid.scrollableCols.length * 200 + wideMid.rightSpacerWidth;
    assert.equal(renderedWidth, (wideFields.length - 1) * 200);
    assert.equal(
      computeTotalColSpan(wideMid, true),
      1 + 1 + 1 + wideMid.scrollableCols.length + 1 + 1,
    );
  });

  it("computes row virtualization window, resize clamping, and auto-fit column widths", () => {
    const win = computeRowVirtualWindow(200, 480, 480, 48, 8);
    assert.equal(win.totalVirtualHeight, 9600);
    assert.equal(win.startIndex, 2);
    assert.equal(win.endIndex, 28);
    assert.equal(win.topSpacerHeight, 96);
    assert.equal(win.bottomSpacerHeight, (200 - 28) * 48);

    const emptyWin = computeRowVirtualWindow(0, 0, 480, 48);
    assert.equal(emptyWin.startIndex, 0);
    assert.equal(emptyWin.endIndex, 0);
    assert.equal(emptyWin.topSpacerHeight, 0);
    assert.equal(emptyWin.bottomSpacerHeight, 0);

    assert.equal(clampColumnResizeWidth(120, -200), MIN_COL_WIDTH);
    assert.equal(clampColumnResizeWidth(500, 300), MAX_COL_WIDTH);
    assert.equal(clampColumnResizeWidth(150, 33.4), 183);

    const field = makeField({ field_key: "sku", name: "SKU", type: "text" });
    const shortRows = [makeRecord("r1", 1, { sku: "A1" })];
    const longRows = [
      makeRecord("r2", 2, { sku: "VERY-LONG-DESCRIPTION-VALUE-THAT-EXCEEDS-WIDTH-CAP-1234567890" }),
    ];
    assert.equal(computeAutoFitColumnWidth(field, shortRows, "en"), 108);
    assert.equal(computeAutoFitColumnWidth(field, longRows, "en"), 420);
  });
});

describe("table-grid-utils: navigation, selection, copy/paste, summaries, and sorting", () => {
  const fields: TableField[] = [
    makeField({ id: "f1", field_key: "auto", name: "No.", type: "auto_number" }),
    makeField({ id: "f2", field_key: "active", name: "Active", type: "checkbox" }),
    makeField({ id: "f3", field_key: "sku", name: "SKU", type: "text" }),
    makeField({
      id: "f4",
      field_key: "quote",
      name: "Quote",
      type: "currency",
      options: { currency: "USD" },
    }),
    makeField({ id: "f5", field_key: "gross_margin", name: "毛利率", type: "percent" }),
    makeField({
      id: "f6",
      field_key: "total",
      name: "Total",
      type: "formula",
      options: { expression: "quote * 2" },
    }),
  ];

  const records: TableRecord[] = [
    makeRecord(
      "r1",
      1,
      { sku: "SKU-1", quote: 100, gross_margin: 0.25, active: true },
      {
        computed: { total: 200 },
      },
    ),
    makeRecord(
      "r2",
      2,
      { sku: "SKU-2", quote: 300, gross_margin: 0.15, active: false },
      {
        locked: true,
        computed: { total: 600 },
      },
    ),
  ];

  it("evaluates cell editability, first editable column, selection membership, and Tab/Enter navigation", () => {
    assert.equal(isCellReadOnly(fields[0]!, records[0]!), true);
    assert.equal(isCellReadOnly(fields[5]!, records[0]!), true);
    assert.equal(isCellReadOnly(fields[2]!, records[1]!), true);
    assert.equal(isCellReadOnly(fields[2]!, records[0]!), false);

    assert.equal(isInlineTextEditableCell(fields[1]!, records[0]!), false);
    assert.equal(isInlineTextEditableCell(fields[2]!, records[0]!), true);
    assert.equal(findFirstEditableColumnIndex(fields), 2);
    assert.equal(findFirstEditableColumnIndex([fields[0]!, fields[5]!]), 0);

    const bounds = { minRow: 0, maxRow: 1, minCol: 2, maxCol: 3 };
    assert.equal(isGridCellInSelection(bounds, 0, 2), true);
    assert.equal(isGridCellInSelection(bounds, 1, 3), true);
    assert.equal(isGridCellInSelection(bounds, 1, 1), false);
    assert.equal(isGridCellInSelection(null, 0, 0), false);

    assert.equal(isMultiCellRange({ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }), false);
    assert.equal(isMultiCellRange({ startRow: 0, startCol: 0, endRow: 1, endCol: 0 }), true);

    // Tab forward wraps to next row col 0; Shift+Tab backward wraps to prev row last col
    assert.deepEqual(resolveNextCellAfterMove(0, 5, 1, 0, 2, 6), { row: 1, col: 0 });
    assert.deepEqual(resolveNextCellAfterMove(1, 0, -1, 0, 2, 6), { row: 0, col: 5 });
    assert.equal(resolveNextCellAfterMove(1, 5, 1, 0, 2, 6), null);
    assert.equal(resolveNextCellAfterMove(0, 0, -1, 0, 2, 6), null);
    assert.deepEqual(resolveNextCellAfterMove(0, 2, 0, 1, 2, 6), { row: 1, col: 2 });
  });

  it("extracts selection copy matrices, resolves copy/paste ranges, scroll-into-view, and sort cycling", () => {
    const fallbackRange = resolveCopyRange(null, { row: 1, col: 2 });
    assert.deepEqual(fallbackRange, { minRow: 1, maxRow: 1, minCol: 2, maxCol: 2 });
    assert.equal(resolveCopyRange(null, null), null);

    const copy = buildSelectionCopyMatrix(records, fields, {
      minRow: 0,
      maxRow: 1,
      minCol: 2,
      maxCol: 3,
    });
    assert.equal(copy.count, 4);
    assert.deepEqual(copy.matrix, [
      ["SKU-1", "100"],
      ["SKU-2", "300"],
    ]);

    assert.deepEqual(
      resolvePasteStart({ minRow: 1, maxRow: 2, minCol: 3, maxCol: 4 }, { row: 0, col: 0 }),
      { startRow: 1, startCol: 3 },
    );
    assert.deepEqual(resolvePasteStart(null, { row: 2, col: 1 }), { startRow: 2, startCol: 1 });
    assert.equal(resolvePasteStart(null, null), null);

    // Sort cycling: none -> asc -> desc -> null; switch field -> asc
    assert.deepEqual(computeNextSortState(null, "sku"), { fieldKey: "sku", dir: "asc" });
    assert.deepEqual(computeNextSortState({ fieldKey: "sku", dir: "asc" }, "sku"), {
      fieldKey: "sku",
      dir: "desc",
    });
    assert.equal(computeNextSortState({ fieldKey: "sku", dir: "desc" }, "sku"), null);
    assert.deepEqual(computeNextSortState({ fieldKey: "sku", dir: "desc" }, "quote"), {
      fieldKey: "quote",
      dir: "asc",
    });

    // Scroll into view & context menu clamp
    assert.equal(computeScrollTopForRow(0, 48, 200, 400), 0);
    assert.equal(computeScrollTopForRow(10, 48, 0, 400), 528 - (400 - 40 - 36));
    assert.equal(computeScrollTopForRow(2, 48, 48, 400), null);
    assert.deepEqual(clampContextMenuPosition(1250, 790, 1280, 800), { left: 1070, top: 600 });
    assert.deepEqual(clampContextMenuPosition(-10, -5, 1280, 800), { left: 0, top: 0 });
  });

  it("prefers server summaries over local fallback and formats all summary functions cleanly", () => {
    const serverSummaries: Record<string, TableColumnSummary> = {
      quote: {
        field_key: "quote",
        field_type: "currency",
        count: 500,
        non_empty_count: 480,
        empty_count: 20,
        percent_filled: 96,
        sum: 125000,
        avg: 260.416,
        min: 10,
        max: 999,
      },
    };
    const eff = computeEffectiveColumnSummaries(fields, records, serverSummaries);
    assert.equal(eff.get("quote")?.count, 500);
    assert.equal(eff.get("sku")?.count, 2);

    assert.equal(
      formatSummaryDisplay(fields[2]!, "none", eff.get("sku"), records[0], "en-US", SUMMARY_LABELS),
      null,
    );
    assert.deepEqual(
      formatSummaryDisplay(
        fields[2]!,
        "count",
        eff.get("sku"),
        records[0],
        "en-US",
        SUMMARY_LABELS,
      ),
      { prefix: "Count", value: "2" },
    );
    assert.deepEqual(
      formatSummaryDisplay(
        fields[3]!,
        "non_empty",
        eff.get("quote"),
        records[0],
        "en-US",
        SUMMARY_LABELS,
      ),
      { prefix: "Filled", value: "480" },
    );
    assert.deepEqual(
      formatSummaryDisplay(
        fields[3]!,
        "empty",
        eff.get("quote"),
        records[0],
        "en-US",
        SUMMARY_LABELS,
      ),
      { prefix: "Empty", value: "20" },
    );
    assert.deepEqual(
      formatSummaryDisplay(
        fields[3]!,
        "percent_filled",
        eff.get("quote"),
        records[0],
        "en-US",
        SUMMARY_LABELS,
      ),
      { prefix: "Filled %", value: "96%" },
    );

    const sumCurrency = formatSummaryDisplay(
      fields[3]!,
      "sum",
      eff.get("quote"),
      records[0],
      "en-US",
      SUMMARY_LABELS,
    );
    assert.equal(sumCurrency?.prefix, "Sum");
    assert.ok(sumCurrency?.value.includes("125,000"));

    const avgMargin = formatSummaryDisplay(
      fields[4]!,
      "avg",
      eff.get("gross_margin"),
      records[0],
      "en-US",
      SUMMARY_LABELS,
    );
    assert.deepEqual(avgMargin, { prefix: "Avg", value: "20.0%" });

    const missingNumeric = formatSummaryDisplay(
      fields[2]!,
      "min",
      eff.get("sku"),
      records[0],
      "en-US",
      SUMMARY_LABELS,
    );
    assert.deepEqual(missingNumeric, { prefix: "Min", value: "—" });
  });
});

describe("table-modals-utils: field form state, validation, choices, payload building, impact & CSV", () => {
  it("resolves UI field types, allowed edit promotions, formula formats, and initial form state", () => {
    assert.equal(resolveInitialUiType(null), "text");
    assert.equal(
      resolveInitialUiType(makeField({ type: "text", options: { multiline: true } })),
      "long_text",
    );
    assert.equal(
      resolveInitialUiType(makeField({ type: "date", options: { include_time: true } })),
      "datetime",
    );
    assert.equal(resolveInitialUiType(makeField({ type: "select" })), "single_select");
    assert.equal(resolveInitialUiType(makeField({ type: "relation" })), "link");

    assert.deepEqual(getAllowedEditTypes("number"), ["number", "currency"]);
    assert.deepEqual(getAllowedEditTypes("currency"), ["currency", "number"]);
    assert.deepEqual(getAllowedEditTypes("select"), ["single_select", "multi_select", "text"]);
    assert.deepEqual(getAllowedEditTypes("formula"), []);

    assert.equal(resolveFormulaFormat(null), "number");
    assert.equal(
      resolveFormulaFormat(makeField({ type: "formula", options: { currency: "EUR" } })),
      "currency",
    );
    assert.equal(
      resolveFormulaFormat(makeField({ type: "formula", options: { format: "percent" } })),
      "percent",
    );

    const editingField = makeField({
      id: "f-edit",
      field_key: "margin_calc",
      name: "Margin Calc",
      type: "formula",
      sensitive: true,
      options: {
        expression: "profit / revenue",
        format: "percent",
        min_threshold: 0,
        required: true,
        description: "Gross margin formula",
      },
    });
    const init = createInitialFieldFormState("f-edit", editingField);
    assert.equal(init.fieldKey, "margin_calc");
    assert.equal(init.formula, "profit / revenue");
    assert.equal(init.formulaFormat, "percent");
    assert.equal(init.minThreshold, "0");
    assert.equal(init.required, true);
    assert.equal(init.description, "Gross margin formula");
    assert.equal(init.sensitive, true);
  });

  it("validates field form keys, parses deduplicated bulk choices, and reorders choices safely", () => {
    assert.equal(validateFieldForm({ name: "  ", fieldKey: "" }, false).canSubmit, false);
    assert.equal(validateFieldForm({ name: "Price", fieldKey: "" }, false).canSubmit, true);
    assert.equal(
      validateFieldForm({ name: "Price", fieldKey: "unit_price" }, false).canSubmit,
      true,
    );
    assert.equal(validateFieldForm({ name: "Price", fieldKey: "123-bad" }, false).keyValid, false);
    assert.equal(validateFieldForm({ name: "Price", fieldKey: "123-bad" }, true).canSubmit, true);

    const existing: EditableChoiceRow[] = [
      { id: "c-0", value: "open", label: "Open", color: "blue" },
    ];
    const appended = parseBulkChoicesInput(
      " open \r\nIn Progress\nDone\nin progress\n\n",
      existing,
      "b",
    );
    assert.equal(appended.length, 2);
    assert.deepEqual(
      appended.map((c) => c.label),
      ["In Progress", "Done"],
    );

    const combined = [...existing, ...appended];
    const movedUp = reorderChoiceRows(combined, 2, -1);
    assert.deepEqual(
      movedUp.map((c) => c.label),
      ["Open", "Done", "In Progress"],
    );
    // Out-of-bounds move is a safe no-op returning a copy
    const noOp = reorderChoiceRows(combined, 0, -1);
    assert.deepEqual(
      noOp.map((c) => c.label),
      ["Open", "In Progress", "Done"],
    );
    assert.notEqual(noOp, combined);
  });

  it("builds create & edit payloads across all field types (long_text, datetime, formula, select, link, rollup)", () => {
    const emptyNameRes = buildFieldSubmitPayload(createInitialFieldFormState("k", null), null);
    assert.deepEqual(emptyNameRes, { ok: false, errorCode: "empty_name" });

    const invalidKeyRes = buildFieldSubmitPayload(
      { ...createInitialFieldFormState("k", null), name: "Bad", fieldKey: "99invalid" },
      null,
    );
    assert.deepEqual(invalidKeyRes, { ok: false, errorCode: "invalid_field_key" });

    // long_text -> text + multiline: true
    const longTextRes = buildFieldSubmitPayload(
      {
        ...createInitialFieldFormState("k", null),
        name: "Notes",
        type: "long_text",
        required: true,
        description: "Detailed notes",
      },
      null,
    );
    assert.equal(longTextRes.ok, true);
    if (longTextRes.ok && longTextRes.mode === "create") {
      assert.equal(longTextRes.payload.type, "text");
      assert.equal(longTextRes.payload.field_key, "notes");
      assert.equal(longTextRes.payload.options.multiline, true);
      assert.equal(longTextRes.payload.options.required, true);
      assert.equal(longTextRes.payload.options.description, "Detailed notes");
    }

    // datetime -> date + include_time: true
    const dtRes = buildFieldSubmitPayload(
      { ...createInitialFieldFormState("k", null), name: "Due At", type: "datetime" },
      null,
    );
    assert.equal(dtRes.ok && dtRes.mode === "create" && dtRes.payload.type === "date", true);
    if (dtRes.ok && dtRes.mode === "create") {
      assert.equal(dtRes.payload.options.include_time, true);
    }

    // formula with currency + min_threshold
    const formulaRes = buildFieldSubmitPayload(
      {
        ...createInitialFieldFormState("k", null),
        name: "Total USD",
        type: "formula",
        formula: " qty * unit_price ",
        formulaFormat: "currency",
        currency: " eur ",
        minThreshold: "100",
      },
      null,
    );
    assert.equal(formulaRes.ok, true);
    if (formulaRes.ok && formulaRes.mode === "create") {
      assert.equal(formulaRes.payload.options.expression, "qty * unit_price");
      assert.equal(formulaRes.payload.options.currency, "EUR");
      assert.equal(formulaRes.payload.options.min_threshold, 100);
      assert.equal("format" in formulaRes.payload.options, false);
    }

    // single_select with cleaned choices & color map
    const selectRes = buildFieldSubmitPayload(
      {
        ...createInitialFieldFormState("k", null),
        name: "Stage",
        type: "single_select",
        choices: [
          { id: "1", value: "", label: "  Lead  ", color: "blue" },
          { id: "2", value: "won", label: "Won", color: "green" },
          { id: "3", value: "", label: "   ", color: "red" },
        ],
      },
      null,
    );
    assert.equal(selectRes.ok, true);
    if (selectRes.ok && selectRes.mode === "create") {
      assert.deepEqual(selectRes.payload.options.choices, [
        { value: "Lead", label: "Lead", color: "blue" },
        { value: "won", label: "Won", color: "green" },
      ]);
      assert.deepEqual(selectRes.payload.options.choice_colors, {
        Lead: "blue",
        won: "green",
      });
    }

    // link & rollup
    const linkRes = buildFieldSubmitPayload(
      {
        ...createInitialFieldFormState("k", null),
        name: "Customer",
        type: "link",
        targetTableId: "tbl-cust",
        linkMultiple: false,
      },
      null,
    );
    assert.equal(linkRes.ok && linkRes.mode === "create", true);
    if (linkRes.ok && linkRes.mode === "create") {
      assert.equal(linkRes.payload.options.target_table_id, "tbl-cust");
      assert.equal(linkRes.payload.options.multiple, false);
    }

    const rollupRes = buildFieldSubmitPayload(
      {
        ...createInitialFieldFormState("k", null),
        name: "Total Orders",
        type: "rollup",
        linkFieldKey: "customer",
        targetFieldKey: "amount",
        rollupAgg: "avg",
      },
      null,
    );
    assert.equal(rollupRes.ok && rollupRes.mode === "create", true);
    if (rollupRes.ok && rollupRes.mode === "create") {
      assert.equal(rollupRes.payload.options.link_field_key, "customer");
      assert.equal(rollupRes.payload.options.target_field_key, "amount");
      assert.equal(rollupRes.payload.options.aggregation, "avg");
    }

    // Edit promotion: number -> currency preserves unrelated options & sets merge_options: false
    const existingNum = makeField({
      id: "f-num",
      field_key: "amount",
      name: "Amount",
      type: "number",
      options: { custom_meta: "keep", min_threshold: 5 },
    });
    const editRes = buildFieldSubmitPayload(
      {
        ...createInitialFieldFormState("f-num", existingNum),
        name: "Amount USD",
        type: "currency",
        currency: "usd",
      },
      existingNum,
    );
    assert.equal(editRes.ok && editRes.mode === "edit", true);
    if (editRes.ok && editRes.mode === "edit") {
      assert.equal(editRes.fieldId, "f-num");
      assert.equal(editRes.payload.type, "currency");
      assert.equal(editRes.payload.merge_options, false);
      assert.equal(editRes.payload.options.currency, "USD");
      assert.equal(editRes.payload.options.custom_meta, "keep");
    }

    // Choice row mapping
    const choiceRows = toEditableChoiceRows(
      makeField({
        type: "single_select",
        options: { choices: [{ value: "a", label: "A", color: "teal" }] },
      }),
    );
    assert.equal(choiceRows.length, 1);
    assert.equal(choiceRows[0]?.color, "teal");
  });

  it("extracts field deletion impact dependencies and parses CSV file sizes & headers", () => {
    const emptyImpact = extractFieldImpactDeps(null);
    assert.deepEqual(emptyImpact, { deps: [], hasImpact: false });

    const richImpact = extractFieldImpactDeps({
      has_impact: true,
      dependent_fields: [
        "gross_margin",
        { field_id: "f2", field_key: "total", name: "Total", reason: "formula ref" },
      ],
      dependent_views: [{ view_id: "v1", name: "Pipeline Kanban", reason: "group_by" }],
    });
    assert.equal(richImpact.hasImpact, true);
    assert.deepEqual(richImpact.deps, [
      "gross_margin",
      "Total (formula ref)",
      "Pipeline Kanban (group_by)",
    ]);

    assert.equal(formatCsvFileSize(-5), "0 B");
    assert.equal(formatCsvFileSize(512), "512 B");
    assert.equal(formatCsvFileSize(2048), "2.0 KB");
    assert.equal(formatCsvFileSize(1.5 * 1024 * 1024), "1.5 MB");

    assert.deepEqual(parseCsvHeaderLine('sku,"Product, Name","Price ""USD"""'), [
      "sku",
      "Product, Name",
      'Price "USD"',
    ]);
    assert.deepEqual(parseCsvPreviewStats(""), { headers: [], rowCount: 0, hasContent: false });
    assert.deepEqual(parseCsvPreviewStats("sku,name,price\nA1,Motor,120\nA2,Sensor,85\n"), {
      headers: ["sku", "name", "price"],
      rowCount: 2,
      hasContent: true,
    });
  });
});

describe("tables decomposition structural & guardrail checks", () => {
  const DECOMPOSED_TSX_FILES = [
    "TablesGrid.tsx",
    "TablesGridHeader.tsx",
    "TablesGridCell.tsx",
    "TablesGridFooterAndOverlays.tsx",
    "TablesModals.tsx",
    "TableFieldChoiceEditor.tsx",
    "TableFieldTypeConfigSection.tsx",
    "TableSecondaryModals.tsx",
  ];

  const NEW_PURE_TS_FILES = ["table-grid-utils.ts", "table-modals-utils.ts"];

  it("keeps every decomposed .tsx file <= 1,050 LOC and preserves all public entry exports", () => {
    for (const file of DECOMPOSED_TSX_FILES) {
      const fullPath = path.join(TABLES_DIR, file);
      assert.ok(fs.existsSync(fullPath), `Expected file ${file} to exist`);
      const loc = fs.readFileSync(fullPath, "utf8").split("\n").length;
      assert.ok(loc <= 1050, `${file} exceeds 1,050 LOC limit (${loc} lines)`);
    }

    const gridSrc = fs.readFileSync(path.join(TABLES_DIR, "TablesGrid.tsx"), "utf8");
    assert.match(gridSrc, /export\s+type\s+\{\s*TableSortState\s*\}/);
    assert.match(gridSrc, /export\s+function\s+TablesGrid\b/);

    const modalsSrc = fs.readFileSync(path.join(TABLES_DIR, "TablesModals.tsx"), "utf8");
    assert.match(modalsSrc, /export\s+interface\s+FieldModalProps\b/);
    assert.match(modalsSrc, /export\s+function\s+TableFieldModal\b/);
    assert.match(
      modalsSrc,
      /export\s+\{[^}]*DeleteFieldImpactModal[^}]*TableCsvImportModal[^}]*\}/,
    );
  });

  it("enforces zero hex color literals, zero alias imports in pure helpers, and zero forbidden patterns", () => {
    const hexPattern = new RegExp(["#", "[0-9a-f]{3,8}\\b"].join(""), "i");
    const transitionAllPattern = new RegExp(`\\b${["transition", "all"].join("-")}\\b`);
    const rawErrPattern = /\b\w+\s+instanceof\s+Error\s*\?\s*\w+\.message/;

    for (const file of [...DECOMPOSED_TSX_FILES, ...NEW_PURE_TS_FILES]) {
      const content = fs.readFileSync(path.join(TABLES_DIR, file), "utf8");
      assert.equal(hexPattern.test(content), false, `Found hex literal in ${file}`);
      assert.equal(
        transitionAllPattern.test(content),
        false,
        `Found forbidden transition in ${file}`,
      );
      assert.equal(content.includes("@radix-ui/"), false, `Found @radix-ui import in ${file}`);
      assert.equal(rawErrPattern.test(content), false, `Found raw err.message in ${file}`);
    }

    for (const file of NEW_PURE_TS_FILES) {
      const content = fs.readFileSync(path.join(TABLES_DIR, file), "utf8");
      assert.equal(
        content.includes('"@/') || content.includes("'@/"),
        false,
        `Pure helper ${file} must not use @/ aliases`,
      );
    }
  });
});
