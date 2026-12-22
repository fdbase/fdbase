import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCsvFromRecords,
  clamp01,
  classifyCellAnomaly,
  countRecordAnomalies,
  deriveIdentifierFromName,
  extractSourceTitle,
  filterDiffRowsForReview,
  filterRecordsForReview,
  getRecordFieldValue,
  getRowAnomalyLevel,
  hasSourceAnchor,
  IME_COMPOSITION_END_GUARD_MS,
  isLowMarginValue,
  isValidFieldKey,
  isValidTableSlug,
  normalizeBBox,
  resolveInlineEditKeyAction,
  resolveSourceRelPath,
  shouldIgnoreEnterForIME,
} from "../lib/tables-ux.ts";
import type { TableField, TableRecord } from "../types.ts";

const sampleFields: TableField[] = [
  { id: "f-sku", field_key: "sku", name: "SKU", type: "text" },
  { id: "f-quote", field_key: "quote_usd", name: "报价 (USD)", type: "currency" },
  { id: "f-margin", field_key: "gross_margin", name: "毛利率", type: "percent" },
];

const sampleRecords: TableRecord[] = [
  {
    id: "rec-clean",
    auto_number: 1,
    data_version: 1,
    data: { sku: "SKU-100", quote_usd: 120, gross_margin: 0.24 },
    cell_sources: {
      quote_usd: {
        rel_path: "quotes/clean.pdf",
        page: 1,
        bbox: [0.1, 0.2, 0.5, 0.3],
        confidence: 0.96,
      },
    },
  },
  {
    id: "rec-critical-margin",
    auto_number: 2,
    data_version: 1,
    data: { sku: "SKU-200", quote_usd: 88, gross_margin: 11.4 },
    cell_sources: {
      quote_usd: {
        rel_path: "quotes/eu-rfq.pdf",
        page: 2,
        bbox: [0.12, 0.34, 0.88, 0.46],
        confidence: 0.91,
      },
    },
  },
  {
    id: "rec-warning-conf",
    auto_number: 3,
    data_version: 1,
    data: { sku: "SKU-300", quote_usd: 95, gross_margin: 0.21 },
    cell_sources: {
      quote_usd: {
        source_uri: "fdb://trade/file/factory/price-list.xlsx",
        sheet: "Quote",
        row: 14,
        confidence: 0.81,
        reason: "Unit price rounded from factory sheet",
      },
    },
  },
];

describe("tables-ux: Only Anomalies traffic-light classification & filtering", () => {
  it("detects low-margin values in both decimal (0.12) and percentage (12) representations", () => {
    const marginField = sampleFields[2];
    assert.equal(isLowMarginValue(marginField, 0.12), true);
    assert.equal(isLowMarginValue(marginField, 14.9), true);
    assert.equal(isLowMarginValue(marginField, 0.15), false);
    assert.equal(isLowMarginValue(marginField, 22), false);
    assert.equal(isLowMarginValue(marginField, null), false);
    assert.equal(isLowMarginValue(sampleFields[0], 5), false);
  });

  it("classifies critical (red), warning (amber), and clean cells accurately", () => {
    const quoteField = sampleFields[1];
    const marginField = sampleFields[2];

    assert.equal(classifyCellAnomaly(marginField, 0.11).level, "critical");
    assert.equal(classifyCellAnomaly(quoteField, 100, { anomaly: true }).level, "critical");
    assert.equal(classifyCellAnomaly(quoteField, 100, { confidence: 0.72 }).level, "critical");
    assert.equal(classifyCellAnomaly(quoteField, 100, { flag: "low_margin" }).level, "critical");

    assert.equal(classifyCellAnomaly(quoteField, 100, { confidence: 0.8 }).level, "warning");
    assert.equal(classifyCellAnomaly(quoteField, 100, { flag: "needs_check" }).level, "warning");
    assert.equal(
      classifyCellAnomaly(quoteField, 100, { confidence: 0.95, reason: "Manual override" }).level,
      "warning",
    );

    assert.equal(
      classifyCellAnomaly(quoteField, 100, { confidence: 0.95, flag: "ok" }).level,
      "none",
    );
    assert.equal(getRowAnomalyLevel(sampleRecords[0], sampleFields), "none");
    assert.equal(getRowAnomalyLevel(sampleRecords[1], sampleFields), "critical");
    assert.equal(getRowAnomalyLevel(sampleRecords[2], sampleFields), "warning");
  });

  it("counts and filters records for Only Anomalies, Critical, Warning, and search queries", () => {
    const counts = countRecordAnomalies(sampleRecords, sampleFields);
    assert.equal(counts.criticalRows, 1);
    assert.equal(counts.warningRows, 1);
    assert.equal(counts.anomalyRows, 2);
    assert.equal(counts.anomalyCells, 2);

    const onlyAnomalies = filterRecordsForReview(sampleRecords, sampleFields, {
      onlyAnomalies: true,
    });
    assert.deepEqual(
      onlyAnomalies.map((r) => r.id),
      ["rec-critical-margin", "rec-warning-conf"],
    );

    const criticalOnly = filterRecordsForReview(sampleRecords, sampleFields, {
      anomalyFilter: "critical",
    });
    assert.deepEqual(
      criticalOnly.map((r) => r.id),
      ["rec-critical-margin"],
    );

    const warningOnly = filterRecordsForReview(sampleRecords, sampleFields, {
      anomalyFilter: "warning",
    });
    assert.deepEqual(
      warningOnly.map((r) => r.id),
      ["rec-warning-conf"],
    );

    const combinedSearch = filterRecordsForReview(sampleRecords, sampleFields, {
      anomalyFilter: "anomalies",
      searchQuery: "sku-300",
    });
    assert.deepEqual(
      combinedSearch.map((r) => r.id),
      ["rec-warning-conf"],
    );
  });

  it("filters staged diff rows to exception cells only when onlyAnomalies is enabled", () => {
    const diffRows = [
      {
        key: "r1",
        rowLabel: "#1",
        action: "update",
        cells: [
          { field_key: "sku", before: "A", after: "A1", isException: false },
          { field_key: "quote_usd", before: 100, after: 82, isException: true },
        ],
      },
      {
        key: "r2",
        rowLabel: "#2",
        action: "update",
        cells: [{ field_key: "sku", before: "B", after: "B1", isException: false }],
      },
    ];

    assert.equal(filterDiffRowsForReview(diffRows, false).length, 2);
    const filtered = filterDiffRowsForReview(diffRows, true);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].key, "r1");
    assert.equal(filtered[0].cells.length, 1);
    assert.equal(filtered[0].cells[0].field_key, "quote_usd");
  });
});

describe("tables-ux: bbox [0, 1] clamping & source anchor helpers", () => {
  it("clamps scalar coordinates strictly into [0, 1] and handles non-finite inputs", () => {
    assert.equal(clamp01(-0.25), 0);
    assert.equal(clamp01(0), 0);
    assert.equal(clamp01(0.42), 0.42);
    assert.equal(clamp01(1.35), 1);
    assert.equal(clamp01(Number.NaN), 0);
    assert.equal(clamp01(Number.POSITIVE_INFINITY), 0);
  });

  it("normalizes valid, out-of-bounds, and inverted [x0, y0, x1, y1] bboxes accurately", () => {
    const standard = normalizeBBox([0.12, 0.34, 0.88, 0.46]);
    assert.ok(standard);
    assert.equal(standard.x0, 0.12);
    assert.equal(standard.y0, 0.34);
    assert.equal(standard.x1, 0.88);
    assert.equal(standard.y1, 0.46);
    assert.equal(standard.leftPct, 12);
    assert.equal(standard.topPct, 34);
    assert.equal(standard.widthPct, 76);
    assert.equal(standard.heightPct, 12);

    // Out-of-range coordinates must clamp to [0, 1]
    const clamped = normalizeBBox([-0.4, 0.25, 1.8, 1.2]);
    assert.ok(clamped);
    assert.equal(clamped.x0, 0);
    assert.equal(clamped.y0, 0.25);
    assert.equal(clamped.x1, 1);
    assert.equal(clamped.y1, 1);
    assert.equal(clamped.widthPct, 100);
    assert.equal(clamped.heightPct, 75);

    // Inverted coordinates must be sorted so width/height stay non-negative
    const inverted = normalizeBBox([0.8, 0.9, 0.2, 0.3]);
    assert.ok(inverted);
    assert.equal(inverted.x0, 0.2);
    assert.equal(inverted.y0, 0.3);
    assert.equal(inverted.x1, 0.8);
    assert.equal(inverted.y1, 0.9);
    assert.equal(inverted.widthPct, 60);
    assert.equal(inverted.heightPct, 60);

    // Invalid inputs return null
    assert.equal(normalizeBBox(null), null);
    assert.equal(normalizeBBox([0.1, 0.2, 0.3]), null);
    assert.equal(normalizeBBox([0.1, Number.NaN, 0.5, 0.6]), null);
  });

  it("resolves rel_path, source_uri, and titles for bbox source viewer", () => {
    assert.equal(
      resolveSourceRelPath({ source_uri: "fdb://trade/file/quotes/eu%20rfq.pdf#p=2" }),
      "quotes/eu rfq.pdf",
    );
    assert.equal(
      extractSourceTitle({ source_uri: "fdb://trade/file/quotes/eu%20rfq.pdf" }),
      "eu rfq.pdf",
    );
    assert.equal(
      extractSourceTitle({ file_id: "file-99", title: "Factory Quote PDF" }),
      "Factory Quote PDF",
    );
    assert.equal(hasSourceAnchor({ file_id: "file-99", bbox: [0.1, 0.2, 0.4, 0.3] }), true);
    assert.equal(hasSourceAnchor({}), false);
  });
});

describe("tables-ux: Chinese IME composition guard", () => {
  it("blocks Enter confirmation while IME composition is active via ref, event flag, or keyCode 229", () => {
    assert.equal(shouldIgnoreEnterForIME({ key: "Enter" }, true), true);
    assert.equal(resolveInlineEditKeyAction({ key: "Enter" }, true), "ignore");

    assert.equal(shouldIgnoreEnterForIME({ key: "Enter", isComposing: true }, false), true);
    assert.equal(
      resolveInlineEditKeyAction({ key: "Enter", nativeEvent: { isComposing: true } }, false),
      "ignore",
    );

    assert.equal(shouldIgnoreEnterForIME({ key: "Enter", keyCode: 229 }, false), true);
    assert.equal(
      resolveInlineEditKeyAction({ key: "Enter", nativeEvent: { keyCode: 229 } }, false),
      "ignore",
    );
  });

  it("does not flag generic percent fields without margin naming or explicit min_threshold", () => {
    const progressField: TableField = {
      id: "f-progress",
      field_key: "progress",
      name: "完成率",
      type: "percent",
    };
    assert.equal(isLowMarginValue(progressField, 0.05), false);
    assert.equal(classifyCellAnomaly(progressField, 5, undefined, "zh-CN").level, "none");

    const thresholdField: TableField = {
      id: "f-sla",
      field_key: "sla_rate",
      name: "SLA",
      type: "percent",
      options: { min_threshold: 95 },
    };
    assert.equal(isLowMarginValue(thresholdField, 90), true);
    assert.equal(isLowMarginValue(thresholdField, 98), false);
    assert.equal(
      classifyCellAnomaly(sampleFields[2], 0.1, undefined, "zh-CN").reason,
      "毛利率低于 15% 安全阈值",
    );
  });

  it("reads computed values for lookup fields via getRecordFieldValue", () => {
    const lookupField: TableField = {
      id: "f-lookup",
      field_key: "supplier_name",
      name: "Supplier",
      type: "lookup",
    };
    const rec: TableRecord = {
      id: "rec-l1",
      auto_number: 9,
      data_version: 1,
      data: {},
      computed: { supplier_name: "Acme Factory" },
    };
    assert.equal(getRecordFieldValue(rec, lookupField), "Acme Factory");
  });

  it("blocks Enter inside Safari post-compositionend guard window and unlocks after", () => {
    const endAt = 1000;
    assert.equal(
      shouldIgnoreEnterForIME({ key: "Enter", isComposing: false }, false, endAt, endAt + 10),
      true,
    );
    assert.equal(
      resolveInlineEditKeyAction(
        { key: "Enter", isComposing: false },
        false,
        endAt,
        endAt + IME_COMPOSITION_END_GUARD_MS - 1,
      ),
      "ignore",
    );
    assert.equal(
      resolveInlineEditKeyAction(
        { key: "Enter", isComposing: false },
        false,
        endAt,
        endAt + IME_COMPOSITION_END_GUARD_MS + 5,
      ),
      "commit",
    );
  });

  it("derives & validates table slugs and field keys and builds RFC4180 CSV", () => {
    assert.equal(deriveIdentifierFromName("Target Quote USD", "field_key"), "target_quote_usd");
    assert.equal(deriveIdentifierFromName("2026 Deals", "field_key"), "f_2026_deals");
    assert.equal(deriveIdentifierFromName("Trade Quotes 2026", "slug"), "trade-quotes-2026");
    assert.equal(isValidFieldKey("quote_usd"), true);
    assert.equal(isValidFieldKey("123bad"), false);
    assert.equal(isValidTableSlug("trade_quotes-1"), true);
    assert.equal(isValidTableSlug("Bad Slug"), false);

    const csv = buildCsvFromRecords(
      [
        { id: "f1", field_key: "name", name: "Name", type: "text" },
        { id: "f2", field_key: "tags", name: "Tags", type: "multi_select" },
      ],
      [
        {
          id: "r1",
          auto_number: 1,
          data_version: 1,
          data: { name: 'Motor, "Pro"', tags: ["EU", "Fast"] },
        },
      ],
    );
    assert.equal(csv.startsWith("\ufeff#,name,tags\r\n"), true);
    assert.equal(csv.includes('1,"Motor, ""Pro""","EU, Fast"'), true);
  });

  it("commits on normal Enter and cancels on Escape once IME composition ends", () => {
    assert.equal(shouldIgnoreEnterForIME({ key: "Enter", isComposing: false }, false), false);
    assert.equal(resolveInlineEditKeyAction({ key: "Enter", isComposing: false }, false), "commit");
    assert.equal(
      resolveInlineEditKeyAction({ key: "Escape", isComposing: false }, false),
      "cancel",
    );
    assert.equal(resolveInlineEditKeyAction({ key: "a", isComposing: false }, false), "ignore");
  });
});
