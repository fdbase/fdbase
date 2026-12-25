import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  applyAiFillResultsToRecords,
  buildRecordSearchMatchHint,
  collectAiColumnRunCellKeys,
  extractAiProvenanceSummary,
  formatHybridSearchScore,
  resolveAiSelectionTargets,
} from "../components/tables/table-ai-fill-utils.ts";
import {
  computePresenceOverlayBoxes,
  extractPointerHydrationPlan,
  mergeHydratedRecords,
  resolveCollaboratorColor,
} from "../components/tables/table-realtime-utils.ts";
import {
  buildVTableFlatRows,
  resolveVTableCellStyle,
} from "../components/tables/vtable-grid-utils.ts";
import { resolveVTableTonePalette } from "../components/tables/vtable-tone-theme.ts";
import { parseApprovalRequiredPayload } from "../lib/http.ts";
import type { TableField, TableRecord } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

function makeField(overrides: Partial<TableField>): TableField {
  return {
    id: overrides.id ?? `f-${overrides.field_key ?? "col"}`,
    table_id: "t-w2",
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
    table_id: "t-w2",
    auto_number: autoNumber,
    data,
    data_version: 1,
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
    ...extra,
  };
}

describe("Wave 2: AI native column helpers, selection-to-compute & provenance normalization", () => {
  const fields: TableField[] = [
    makeField({ id: "f1", field_key: "title", name: "Title", type: "text" }),
    makeField({ id: "f2", field_key: "total", name: "Total", type: "formula" }),
    makeField({
      id: "f3",
      field_key: "ai_risk",
      name: "AI Risk",
      type: "ai",
      options: { input_fields: ["title"], prompt: "Classify contract risk" },
    }),
  ];
  const records: TableRecord[] = [
    makeRecord("r1", 1, { title: "Acme Supply", ai_risk: "" }, { data_version: 2 }),
    makeRecord("r2", 2, { title: "Beta Export", ai_risk: "Low" }, { data_version: 3 }),
    makeRecord("r3", 3, { title: "Locked Row", ai_risk: "" }, { data_version: 1, locked: true }),
  ];

  it("resolves AI selection targets across intersected AI cells, checkbox rows, and writable overrides", () => {
    // Selecting directly on the AI column (col 2) across rows 0..2 skips locked r3
    const directAi = resolveAiSelectionTargets({
      fields,
      records,
      selectionRange: { startRow: 0, endRow: 2, startCol: 2, endCol: 2 },
    });
    assert.equal(directAi.canRunAiFill, true);
    assert.equal(directAi.requiresPromptOverride, false);
    assert.deepEqual(directAi.recordIds, ["r1", "r2"]);
    assert.deepEqual(
      directAi.targetAiFields.map((f) => f.field_key),
      ["ai_risk"],
    );
    assert.equal(directAi.cellCount, 2);

    // Selecting rows via checkboxes targets all AI columns in the table
    const viaCheckbox = resolveAiSelectionTargets({
      fields,
      records,
      selectionRange: null,
      selectedRowIds: new Set(["r1", "r3"]),
    });
    assert.equal(viaCheckbox.canRunAiFill, true);
    assert.deepEqual(viaCheckbox.recordIds, ["r1"]);
    assert.deepEqual(
      viaCheckbox.targetAiFields.map((f) => f.field_key),
      ["ai_risk"],
    );

    // Table with no AI column still supports multi-cell writable selection with prompt override
    const noAiFields = [fields[0]!, fields[1]!];
    const writableSel = resolveAiSelectionTargets({
      fields: noAiFields,
      records,
      selectionRange: { startRow: 0, endRow: 1, startCol: 0, endCol: 1 },
    });
    assert.equal(writableSel.canRunAiFill, true);
    assert.equal(writableSel.requiresPromptOverride, true);
    assert.deepEqual(
      writableSel.targetAiFields.map((f) => f.field_key),
      ["title"],
    );
  });

  it("collects eligible cell keys for all vs empty_only and merges applied AI results with provenance", () => {
    assert.deepEqual(collectAiColumnRunCellKeys(records, "ai_risk", "all"), [
      "r1:ai_risk",
      "r2:ai_risk",
    ]);
    assert.deepEqual(collectAiColumnRunCellKeys(records, "ai_risk", "empty_only"), ["r1:ai_risk"]);

    const versions = new Map<string, number>([
      ["r1", 2],
      ["r2", 3],
    ]);
    const merged = applyAiFillResultsToRecords(
      records,
      [
        {
          record_id: "r1",
          field_key: "ai_risk",
          value: "High — missing indemnity cap",
          data_version: 3,
          provenance: {
            source_type: "ai_column",
            model: "gemini-2.5-flash",
            confidence: 0.94,
            prompt_hash: "sha256:abc",
            citations: [{ field_key: "title", quote: "Acme Supply", title: "Title" }],
            generated_at: "2026-05-02T10:00:00Z",
          },
        },
        {
          record_id: "r2",
          field_key: "ai_risk",
          skipped: true,
        },
      ],
      versions,
    );

    assert.equal(merged.changedCount, 1);
    assert.equal(merged.records[0]?.data.ai_risk, "High — missing indemnity cap");
    assert.equal(merged.records[0]?.data_version, 3);
    assert.equal(merged.records[0]?.cell_sources?.ai_risk?.model, "gemini-2.5-flash");
    assert.equal(versions.get("r1"), 3);
    assert.equal(merged.records[1], records[1]);

    const summary = extractAiProvenanceSummary(merged.records[0]?.cell_sources?.ai_risk);
    assert.equal(summary.isAiProvenance, true);
    assert.equal(summary.model, "gemini-2.5-flash");
    assert.equal(summary.confidencePct, 94);
    assert.equal(summary.confidenceTone, "success");
    assert.equal(summary.citations.length, 1);
    assert.equal(summary.citations[0]?.label, "Title");
    assert.equal(summary.citations[0]?.quote, "Acme Supply");
  });

  it("formats hybrid search scores and builds match hints cleanly", () => {
    assert.equal(formatHybridSearchScore(0.936), "94%");
    assert.equal(formatHybridSearchScore(1.425), "1.43");
    assert.equal(formatHybridSearchScore(0), null);

    const hint = buildRecordSearchMatchHint(records[0]!, fields, "Acme");
    assert.equal(hint?.fieldName, "Title");
    assert.ok(hint?.snippet.includes("Acme"));
  });
});

describe("Wave 2: Pointer-only SSE hydration & Feishu/Figma collaborator presence overlays", () => {
  const initialRecords: TableRecord[] = [
    makeRecord("r1", 1, { title: "Old 1" }, { data_version: 2 }),
    makeRecord("r2", 2, { title: "Old 2" }, { data_version: 2 }),
  ];

  it("extracts deduplicated hydration IDs from pointer_only SSE patches and merges authorized mget responses", () => {
    const plan = extractPointerHydrationPlan(
      {
        table_id: "t-w2",
        rev: 12,
        op: "cell_patch",
        pointer_only: true,
        record_id: "r1",
        row_ids: ["r1", "r2"],
        changed_keys: ["title"],
      },
      "t-w2",
      10,
    );
    assert.equal(plan.stale, false);
    assert.equal(plan.isPointerOnly, true);
    assert.equal(plan.nextRev, 12);
    assert.deepEqual(plan.recordIds, ["r1", "r2"]);

    // Stale rev is rejected
    const stale = extractPointerHydrationPlan(
      { table_id: "t-w2", rev: 9, op: "cell_patch", pointer_only: true, record_id: "r1" },
      "t-w2",
      10,
    );
    assert.equal(stale.stale, true);

    // Merging hydrated records updates r1 in-place, prunes r2 (no longer visible/deleted), and flags unseen r3
    const versions = new Map<string, number>();
    const merged = mergeHydratedRecords(
      initialRecords,
      [
        makeRecord("r1", 1, { title: "Hydrated 1" }, { data_version: 5 }),
        makeRecord("r3", 3, { title: "New Row 3" }, { data_version: 1 }),
      ],
      ["r1", "r2", "r3"],
      versions,
    );
    assert.equal(merged.changed, true);
    assert.equal(merged.hasUnseenInserted, true);
    assert.equal(merged.records.length, 1);
    assert.equal(merged.records[0]?.data.title, "Hydrated 1");
    assert.equal(versions.get("r1"), 5);
  });

  it("assigns stable HSL collaborator colors (zero #hex) and clips presence cursor overlay boxes", () => {
    const c1 = resolveCollaboratorColor("user-alice");
    const c2 = resolveCollaboratorColor("user-alice");
    assert.deepEqual(c1, c2);
    assert.ok(c1.border.startsWith("hsl("));
    assert.equal(c1.border.includes("#"), false);

    const boxes = computePresenceOverlayBoxes({
      peers: [
        {
          actor_id: "user-alice",
          display_name: "Alice",
          record_id: "r1",
          field_key: "title",
          editing: true,
          last_seen_ms: Date.now(),
        },
        {
          actor_id: "user-bob",
          display_name: "Bob",
          record_id: "r2",
          field_key: "title",
          editing: false,
          last_seen_ms: Date.now(),
        },
      ],
      recordRowIndexById: new Map([
        ["r1", 1],
        ["r2", 2],
      ]),
      fieldColIndexByKey: new Map([["title", 0]]),
      colOffset: 2,
      headerHeight: 40,
      viewportWidth: 800,
      viewportHeight: 400,
      getCellRect: (_col, row) =>
        row === 1
          ? { left: 106, top: 44, width: 184, height: 48 }
          : { left: 106, top: 520, width: 184, height: 48 }, // scrolled below viewport
    });
    assert.equal(boxes.length, 1);
    assert.equal(boxes[0]?.displayName, "Alice");
    assert.equal(boxes[0]?.editing, true);
    assert.equal(boxes[0]?.labelBelow, true);
  });

  it("renders AI running skeleton text & style in VTable flat rows and cell styles", () => {
    const field = makeField({ id: "f-ai", field_key: "ai_risk", name: "AI Risk", type: "ai" });
    const rows = buildVTableFlatRows(
      initialRecords,
      [field],
      "en",
      null,
      undefined,
      new Set(["r1:ai_risk"]),
    );
    assert.equal(rows[0]?.ai_risk, "◌ AI filling…");

    const palette = resolveVTableTonePalette(null);
    const style = resolveVTableCellStyle({
      record: initialRecords[0]!,
      field,
      fieldMap: new Map([["ai_risk", field]]),
      palette,
      locale: "en",
      isAiRunning: true,
    });
    assert.equal(style.bgColor, palette.infoSoft);
    assert.equal(style.color, palette.infoInk);
  });
});

describe("Wave 2: HTTP 202 APPROVAL_REQUIRED payload parsing & Tone UI guardrails", () => {
  it("parses backend AI fill HTTP 202 APPROVAL_REQUIRED payloads cleanly", () => {
    const parsed = parseApprovalRequiredPayload(
      {
        code: "APPROVAL_REQUIRED",
        status: "approval_required",
        approval_id: "appr-99",
        batch_id: "batch-99",
        locked_fields: ["ai_risk"],
        message: "Approval needed",
      },
      202,
    );
    assert.ok(parsed);
    assert.equal(parsed.approval_id, "appr-99");
    assert.equal(parsed.batch_id, "batch-99");
    assert.deepEqual(parsed.locked_fields, ["ai_risk"]);
  });

  it("enforces zero #hex literals, zero inline isZh ?, and zero @/ aliases in new Wave 2 helpers", () => {
    const wave2Files = [
      "src/components/tables/table-ai-fill-utils.ts",
      "src/components/tables/useTableAiColumnFill.ts",
      "src/components/tables/TablesAiSelectionBar.tsx",
      "src/components/tables/TablesPresenceOverlay.tsx",
      "src/components/tables/TablesHybridSearchBar.tsx",
    ];
    const hexPattern = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/;
    for (const rel of wave2Files) {
      const src = fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
      assert.equal(hexPattern.test(src), false, `Found #hex literal in ${rel}`);
      assert.equal(/\bisZh\s*\?/.test(src), false, `Found inline isZh ? in ${rel}`);
      assert.equal(
        /toneLocale\s*===\s*["']zh["']\s*\?/.test(src),
        false,
        `Found toneLocale === zh ? in ${rel}`,
      );
    }
    const pureHelper = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/tables/table-ai-fill-utils.ts"),
      "utf8",
    );
    assert.equal(pureHelper.includes('"@/') || pureHelper.includes("'@/"), false);
  });
});
