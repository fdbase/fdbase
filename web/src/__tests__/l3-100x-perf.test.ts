import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { api } from "../api.ts";
import {
  CANONICAL_PACK_SECTIONS,
  buildOrderedPackSections,
  listSpaceFilesRecursive,
  normalizeProjectTargetUri,
  slugifyNameClient,
} from "../components/projects/project-utils.ts";
import {
  buildClearRangePlan,
  buildInitialRowPayload,
  buildLiveSourceCells,
  buildNormalizedDiffRows,
  buildPasteMatrixPlan,
  computeDiffStats,
} from "../components/tables/table-diff-utils.ts";
import type { ContextPackResponse, TableField, TableRecord } from "../types.ts";

const originalListSpaceFiles = api.listSpaceFiles;

afterEach(() => {
  api.listSpaceFiles = originalListSpaceFiles;
});

function buildLargeWorkspaceFixture(rowCount: number, colCount: number) {
  const fields: TableField[] = [];
  for (let c = 0; c < colCount; c += 1) {
    if (c === 0) {
      fields.push({
        id: "f0",
        table_id: "t-perf",
        field_key: "title",
        name: "Title",
        type: "text",
        position: 0,
      });
    } else if (c === 1) {
      fields.push({
        id: "f1",
        table_id: "t-perf",
        field_key: "status",
        name: "Status",
        type: "single_select",
        options: {
          choices: Array.from({ length: 40 }, (_, i) => ({
            value: `opt_${i}`,
            label: `Option ${i} / 选项${i}`,
          })),
        },
        position: 1,
      });
    } else if (c === 2) {
      fields.push({
        id: "f2",
        table_id: "t-perf",
        field_key: "gross_margin",
        name: "Gross Margin",
        type: "percent",
        position: 2,
      });
    } else if (c === 3) {
      fields.push({
        id: "f3",
        table_id: "t-perf",
        field_key: "total",
        name: "Total",
        type: "formula",
        options: { expression: "qty * price" },
        position: 3,
      });
    } else if (c === 4) {
      fields.push({
        id: "f4",
        table_id: "t-perf",
        field_key: "tags",
        name: "Tags",
        type: "multi_select",
        options: {
          choices: [
            { value: "vip", label: "VIP / 重点客户" },
            { value: "rush", label: "Rush / 加急" },
            { value: "eu", label: "EU / 欧洲" },
          ],
        },
        position: 4,
      });
    } else {
      fields.push({
        id: `f${c}`,
        table_id: "t-perf",
        field_key: `col_${c}`,
        name: `Col ${c}`,
        type: c % 5 === 0 ? "number" : "text",
        position: c,
      });
    }
  }

  const fieldMap = new Map(fields.map((f) => [f.field_key, f]));
  const records: TableRecord[] = [];
  const recordVersions = new Map<string, number>();

  for (let r = 0; r < rowCount; r += 1) {
    const data: Record<string, unknown> = {
      title: `Item ${r}`,
      status: `opt_${r % 40}`,
      gross_margin: r % 100 === 0 ? 0.1 : 0.35,
      tags: ["vip"],
    };
    for (let c = 5; c < colCount; c += 1) {
      data[`col_${c}`] = c % 5 === 0 ? r * 10 + c : `v${r}_${c}`;
    }
    const rec: TableRecord = {
      id: `rec-${r}`,
      table_id: "t-perf",
      auto_number: r + 1,
      data,
      data_version: 1,
      cell_sources:
        r % 50 === 0
          ? {
              title: { rel_path: `docs/q${r}.pdf`, confidence: 0.7 },
            }
          : undefined,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    records.push(rec);
    recordVersions.set(rec.id, 1);
  }

  return { fields, fieldMap, records, recordVersions };
}

describe("Layer 3 Web 100x hot-path parity & edge cases", () => {
  it("preserves exact edge-case parity in buildNormalizedDiffRows (computed override, NaN/null, unchanged fallback, exceptions, cells mode)", () => {
    const fields: TableField[] = [
      { id: "f1", table_id: "t1", field_key: "sku", name: "SKU", type: "text", position: 0 },
      { id: "f2", table_id: "t1", field_key: "qty", name: "Qty", type: "number", position: 1 },
      {
        id: "f3",
        table_id: "t1",
        field_key: "gross_margin",
        name: "毛利率",
        type: "formula",
        options: { expression: "profit / revenue" },
        position: 2,
      },
    ];
    const fieldMap = new Map(fields.map((f) => [f.field_key, f]));
    const records: TableRecord[] = [
      {
        id: "r1",
        table_id: "t1",
        auto_number: 101,
        data: { sku: "A-1", qty: 10, nested: { x: 1, y: [2, 3] } },
        computed: { gross_margin: 0.25 },
        data_version: 2,
        cell_sources: { sku: { uri: "fdb://sales/vfs/file/q1.pdf", excerpt: "SKU A-1" } },
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    const rows = buildNormalizedDiffRows(
      {
        batch_id: "b-edge",
        rows: [
          // 1. Update where sku & nested are unchanged, preview_computed lowers gross_margin below 15%, and unknown field has warning exception
          {
            record_id: "r1",
            action: "update",
            after_data: { sku: "A-1", qty: 10, nested: { x: 1, y: [2, 3] }, extra_unmapped: 42 },
            preview_computed: { gross_margin: 0.1 },
            exceptions: [
              {
                field_key: "extra_unmapped",
                code: "LOW_CONF",
                severity: "warning",
                message: "Check manual override",
                confidence: 0.8,
              },
            ],
          },
          // 2. Update where ALL fields are unchanged -> falls back to showing all afterKeys
          {
            record_id: "r1",
            action: "update",
            before_data: { sku: "A-1", qty: null },
            after_data: { sku: "A-1", qty: Number.NaN },
          },
          // 3. Explicit cells array mode with unmapped field confidence < 0.75 -> critical
          {
            record_id: "r1",
            action: "update",
            cells: [
              { field_key: "sku", before: "A-1", after: "A-2", confidence: 0.95 },
              { field_key: "ghost", before: 1, after: 2, confidence: 0.6 },
            ],
          },
          // 4. Insert without record_id -> keeps all keys and uses auto_number label
          {
            auto_number: 202,
            action: "insert",
            data: { sku: "B-2", qty: 5 },
          },
        ],
      },
      records,
      fieldMap,
      "en",
    );

    assert.equal(rows.length, 4);
    assert.equal(rows[0]?.rowLabel, "#101");
    assert.deepEqual(
      rows[0]?.cells.map((c) => c.field_key),
      ["extra_unmapped", "gross_margin"],
    );
    assert.equal(rows[0]?.cells[0]?.anomalyLevel, "warning");
    assert.equal(rows[0]?.cells[1]?.before, 0.25);
    assert.equal(rows[0]?.cells[1]?.after, 0.1);
    assert.equal(rows[0]?.cells[1]?.anomalyLevel, "critical");

    // NaN vs null must be treated as equal (matching JSON.stringify), triggering unchanged fallback
    assert.deepEqual(
      rows[1]?.cells.map((c) => c.field_key),
      ["sku", "qty"],
    );

    // Explicit cells mode
    assert.equal(rows[2]?.cells[0]?.source?.source_uri, "fdb://sales/vfs/file/q1.pdf");
    assert.equal(rows[2]?.cells[1]?.anomalyLevel, "critical");
    assert.equal(rows[2]?.cells[1]?.isException, true);

    // Insert row
    assert.equal(rows[3]?.rowLabel, "#202");
    assert.equal(rows[3]?.action, "insert");
    assert.equal(rows[3]?.cells.length, 2);

    const stats = computeDiffStats(rows);
    assert.equal(stats.total, 8);
    assert.equal(stats.exceptions, 3);
    assert.equal(stats.critical, 2);
    assert.equal(stats.warning, 1);
  });

  it("preserves exact parity and zero array aliasing in buildPasteMatrixPlan, buildClearRangePlan, buildInitialRowPayload, and buildLiveSourceCells", () => {
    const fields: TableField[] = [
      { id: "f0", table_id: "t1", field_key: "title", name: "Title", type: "text", position: 0 },
      {
        id: "f1",
        table_id: "t1",
        field_key: "tags",
        name: "Tags",
        type: "multi_select",
        options: { choices: [{ value: "vip", label: "VIP / 重点" }, "rush"] },
        position: 1,
      },
      {
        id: "f2",
        table_id: "t1",
        field_key: "gross_margin",
        name: "Gross Margin",
        type: "percent",
        position: 2,
      },
      {
        id: "f3",
        table_id: "t1",
        field_key: "score",
        name: "Score",
        type: "number",
        options: { min_threshold: 50 },
        position: 3,
      },
    ];
    const init = buildInitialRowPayload(fields, { title: "Hello", drop: "" });
    assert.deepEqual(init, { title: "Hello" });

    const records: TableRecord[] = [
      {
        id: "r1",
        table_id: "t1",
        auto_number: 1,
        data: { title: "A", tags: [], gross_margin: 0.1, score: 40 },
        data_version: 1,
        cell_sources: {
          title: { rel_path: "a.md", confidence: 0.95 },
          score: { rel_path: "a.md", confidence: 0.99 },
        },
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "r2",
        table_id: "t1",
        auto_number: 2,
        data: { title: "B", tags: [], gross_margin: 0.3, score: 80 },
        data_version: 2,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    // Paste identical multi_select values into two rows and verify zero shared array reference aliasing
    const paste = buildPasteMatrixPlan(
      0,
      0,
      [
        ["Row A", "重点，rush", "20%", "75"],
        ["Row B", "重点，rush", "25%", "85"],
      ],
      records,
      fields,
      new Map(),
    );
    assert.equal(paste.valuesList.length, 2);
    assert.deepEqual(paste.valuesList[0]?.data.tags, ["vip", "rush"]);
    assert.deepEqual(paste.valuesList[1]?.data.tags, ["vip", "rush"]);
    assert.notEqual(
      paste.valuesList[0]?.data.tags,
      paste.valuesList[1]?.data.tags,
      "multi_select patches must not share mutable array references across rows",
    );

    // Clear range must also produce distinct [] arrays per row
    const clear = buildClearRangePlan(
      { startRow: 0, startCol: 1, endRow: 1, endCol: 1 },
      records,
      fields,
      new Map(),
    );
    assert.equal(clear.clearedCells, 2);
    assert.notEqual(clear.valuesList[0]?.data.tags, clear.valuesList[1]?.data.tags);

    // Live source cells preserve exact field order and deduplicate sourced threshold fields
    const live = buildLiveSourceCells(records, fields, "en");
    assert.deepEqual(
      live.map((item) => item.key),
      ["r1:title", "r1:gross_margin", "r1:score"],
    );
    assert.equal(live[1]?.anomalyLevel, "critical");
    assert.equal(live[2]?.anomalyLevel, "critical");
  });

  it("preserves exact parity in project-utils (buildOrderedPackSections, slugify, normalizeProjectTargetUri, batched listSpaceFilesRecursive)", async () => {
    // Duplicate canonical section keeps last occurrence; extras keep relative order
    const pack: ContextPackResponse = {
      manifest: {
        project_id: "p1",
        space_slug: "sales",
        budget_tokens: 1000,
        used_tokens: 500,
        generated_at: "2026-01-01T00:00:00Z",
      },
      sections: [
        { name: "extra_a", items: [], used_tokens: 10, budget_tokens: 20 },
        { name: "decisions", items: [], used_tokens: 1, budget_tokens: 10 },
        { name: "decisions", items: [], used_tokens: 99, budget_tokens: 200 },
        { name: "extra_b", items: [], used_tokens: 20, budget_tokens: 30 },
      ],
    } as unknown as ContextPackResponse;
    const ordered = buildOrderedPackSections(pack);
    assert.equal(ordered.length, CANONICAL_PACK_SECTIONS.length + 2);
    assert.equal(ordered[1]?.name, "decisions");
    assert.equal(ordered[1]?.used_tokens, 99);
    assert.equal(ordered[ordered.length - 2]?.name, "extra_a");
    assert.equal(ordered[ordered.length - 1]?.name, "extra_b");

    assert.equal(slugifyNameClient("  Q4__EU / Plan.2026! --- "), "q4-eu-plan-2026");
    assert.equal(slugifyNameClient("中文标题 only"), "only");
    assert.equal(
      normalizeProjectTargetUri("HTTPS://Example.COM/Spec", "sales"),
      "HTTPS://Example.COM/Spec",
    );
    assert.equal(normalizeProjectTargetUri("https://user:pass@example.com/a", "sales"), null);
    assert.equal(
      normalizeProjectTargetUri("FDB://sales/file/docs/spec.md#p=2", "eng"),
      "fdb://sales/vfs/file/docs/spec.md#p=2",
    );

    // Concurrent batched BFS preserves deterministic file order and respects maxDirs/maxDepth
    const tree: Record<string, Array<{ rel_path: string; name: string; is_dir: boolean }>> = {
      "": [
        { rel_path: "a", name: "a", is_dir: true },
        { rel_path: "b", name: "b", is_dir: true },
        { rel_path: "root.md", name: "root.md", is_dir: false },
      ],
      a: [
        { rel_path: "a/1.md", name: "1.md", is_dir: false },
        { rel_path: "a/sub", name: "sub", is_dir: true },
      ],
      b: [{ rel_path: "b/2.md", name: "2.md", is_dir: false }],
      "a/sub": [{ rel_path: "a/sub/3.md", name: "3.md", is_dir: false }],
    };
    let inFlight = 0;
    let peakConcurrency = 0;
    api.listSpaceFiles = (async (_slug: string, dir = "") => {
      inFlight += 1;
      if (inFlight > peakConcurrency) peakConcurrency = inFlight;
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return { items: tree[dir] ?? [] };
    }) as typeof api.listSpaceFiles;

    const files = await listSpaceFilesRecursive("sales");
    assert.ok(peakConcurrency >= 2, `expected concurrent BFS batching, peak=${peakConcurrency}`);
    assert.deepEqual(
      files.map((f) => f.rel_path),
      ["root.md", "a/1.md", "b/2.md", "a/sub/3.md"],
    );
  });
});

describe("Layer 3 Web 100x deterministic performance benchmarks (5,000 rows x 500 cols & 1,500 sources)", () => {
  it("completes 5,000-row x 500-column diff normalization, live source scan, paste matrix, clear range, and 1,500-section pack ordering in milliseconds", () => {
    const ROWS = 5000;
    const COLS = 500;
    const { fields, fieldMap, records, recordVersions } = buildLargeWorkspaceFixture(ROWS, COLS);

    // Worst-case reverse order record_id lookup across 5,000 rows x 500 cols
    const stagedBatch = {
      batch_id: "b-5k-perf",
      rows: Array.from({ length: ROWS }, (_, i) => {
        const idx = ROWS - 1 - i;
        return {
          record_id: `rec-${idx}`,
          action: "update" as const,
          after_data: {
            title: `Item ${idx} updated`,
            col_5: idx * 10 + 5,
            col_6: `v${idx}_6_new`,
          },
        };
      }),
    };

    // Warmup JIT
    buildNormalizedDiffRows(
      { batch_id: "warm", rows: stagedBatch.rows.slice(0, 16) },
      records.slice(0, 16),
      fieldMap,
      "en",
    );

    const tDiff0 = performance.now();
    const diffRows = buildNormalizedDiffRows(stagedBatch, records, fieldMap, "en");
    const stats = computeDiffStats(diffRows);
    const diffMs = performance.now() - tDiff0;
    assert.equal(diffRows.length, ROWS);
    assert.equal(stats.total, ROWS * 2);
    assert.ok(
      diffMs < 150,
      `5,000-row x 500-col buildNormalizedDiffRows + computeDiffStats took ${diffMs.toFixed(1)}ms (baseline ~767ms; budget < 150ms)`,
    );

    const tLive0 = performance.now();
    const liveCells = buildLiveSourceCells(records, fields, "en");
    const liveMs = performance.now() - tLive0;
    // 100 sourced title cells (r % 50 === 0) + 50 low-margin cells (r % 100 === 0) = 150
    assert.equal(liveCells.length, 150);
    assert.ok(
      liveMs < 80,
      `5,000-row x 500-col buildLiveSourceCells took ${liveMs.toFixed(1)}ms (baseline ~122ms; budget < 80ms)`,
    );

    const matrix = Array.from({ length: ROWS }, (_, r) => [
      `New Title ${r}`,
      `选项${r % 40}`,
      "28%",
      "ignored_formula",
      "重点客户，加急",
      `${r * 2}`,
      `val_${r}`,
      `val_${r}`,
    ]);
    const tPaste0 = performance.now();
    const pastePlan = buildPasteMatrixPlan(0, 0, matrix, records, fields, recordVersions);
    const pasteMs = performance.now() - tPaste0;
    assert.equal(pastePlan.valuesList.length, ROWS);
    assert.equal(pastePlan.writtenCells, ROWS * 7);
    assert.equal(pastePlan.skippedReadOnly, ROWS);
    assert.equal(pastePlan.valuesList[0]?.data.status, "opt_0");
    assert.deepEqual(pastePlan.valuesList[0]?.data.tags, ["vip", "rush"]);
    assert.ok(
      pasteMs < 150,
      `5,000-row paste matrix planning took ${pasteMs.toFixed(1)}ms (baseline ~59ms; budget < 150ms)`,
    );

    const tClear0 = performance.now();
    const clearPlan = buildClearRangePlan(
      { startRow: 0, startCol: 0, endRow: ROWS - 1, endCol: 19 },
      records,
      fields,
      recordVersions,
    );
    const clearMs = performance.now() - tClear0;
    assert.equal(clearPlan.valuesList.length, ROWS);
    assert.equal(clearPlan.clearedCells, ROWS * 19);
    assert.ok(clearMs < 80, `5,000-row clear range took ${clearMs.toFixed(1)}ms (budget < 80ms)`);

    // 1,500-section Context Pack ordering x 200 iterations
    const largePack = {
      manifest: {
        project_id: "p-perf",
        space_slug: "sales",
        budget_tokens: 100000,
        used_tokens: 50000,
        generated_at: "2026-01-01T00:00:00Z",
      },
      sections: [
        ...Array.from({ length: 1500 }, (_, i) => ({
          name: `extra_source_${i}`,
          items: [],
          used_tokens: 10,
          budget_tokens: 20,
        })),
        { name: "brief", items: [], used_tokens: 100, budget_tokens: 200 },
        { name: "decisions", items: [], used_tokens: 100, budget_tokens: 200 },
      ],
    } as unknown as ContextPackResponse;
    const tPack0 = performance.now();
    let totalOrdered = 0;
    for (let i = 0; i < 200; i += 1) {
      totalOrdered += buildOrderedPackSections(largePack).length;
    }
    const packMs = performance.now() - tPack0;
    assert.equal(totalOrdered, 200 * (1500 + CANONICAL_PACK_SECTIONS.length));
    assert.ok(
      packMs < 100,
      `200x 1,500-section buildOrderedPackSections took ${packMs.toFixed(1)}ms (budget < 100ms)`,
    );
  });
});
