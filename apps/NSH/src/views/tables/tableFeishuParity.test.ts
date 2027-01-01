/**
 * tableFeishuParity.test.ts — Comprehensive unit tests for Core Tables Feishu 1:1 Parity in NSH:
 * - All 31 StrongFieldTypes, storage mapping, icon mapping, read-only/system/button PATCH stripping
 * - `options_json` canonical build/extract round-trips for all new types
 * - Cell codecs (currency, progress, rating, location, attachment+cover, group, auto_number, lookup)
 * - 7 View modes + view protection (`locked`/`owner_user_id`/`hierarchy_enabled`/`form_config`/`dashboard_config`)
 * - Parent-child hierarchy tree flattening (nesting, collapse, orphan promotion, cycle guard)
 * - Gantt timeline layout (`date_range`, `(start, end)`, milestones, zoom levels, date shift)
 * - BI Dashboard 14 widget specs (`scatter`, `wordcloud`, `combo`, `progress`, `funnel`, `view_embed`, etc.)
 */
import { describe, expect, test } from "nsh/test";
import type { TableField, TableRecord, TableSchema } from "../../lib/types";
import {
  buildFieldOptionsJson,
  computeProgressPercent,
  EXTENDED_FIELD_KINDS,
  type ExtendedFieldKind,
  extractExtendedFieldMetaFromOptions,
  extractRecordCoverAttachmentUrl,
  formatAutoNumberClient,
  formatCurrencyValue,
  formatStrongCellValue,
  formatSystemFieldDisplay,
  isComputedOrSystemField,
  normalizeSavedView,
  normalizeTableViewMode,
  parseAttachmentItems,
  parseGroupEntries,
  parseLocationValue,
  parseLookupValues,
  parseRatingValue,
  resolveExtendedFieldIcon,
  resolveExtendedFieldKind,
  sanitizePartialRecordPatch,
  serializeGroupEntries,
  serializeLocationValue,
  serializeSavedViewForServer,
  toServerCompatibleFieldType,
} from "./tableContract";
import {
  BI_WIDGET_TYPES,
  buildBiWidgetAggregateRequest,
  createDefaultBiDashboardConfig,
  mergeAggregateResponseIntoBiData,
  normalizeDashboardConfig,
  resolveBiWidgetLocally,
} from "./tableDashboardBiHelpers";
import {
  computeGanttTimelineLayout,
  extractRecordGanttSpan,
  shiftIsoDateDays,
} from "./tableGanttHelpers";
import {
  flattenRecordsHierarchy,
  toggleHierarchyCollapsed,
} from "./tableHierarchyHelpers";

describe("Feishu 1:1 Parity — 31 Field Types, Options & PATCH Stripping", () => {
  test("EXTENDED_FIELD_KINDS contains all 31 unique StrongFieldTypes with icons and server mappings", () => {
    expect(EXTENDED_FIELD_KINDS.length).toBe(31);
    expect(new Set(EXTENDED_FIELD_KINDS).size).toBe(31);

    for (const kind of EXTENDED_FIELD_KINDS) {
      expect(resolveExtendedFieldIcon(kind).length).toBeGreaterThan(0);
      const serverType = toServerCompatibleFieldType(kind);
      expect(["text", "number", "boolean", "date", "select", "multi_select", "url", "email", "relation"]).toContain(
        serverType,
      );
    }

    expect(toServerCompatibleFieldType("currency")).toBe("number");
    expect(toServerCompatibleFieldType("progress")).toBe("number");
    expect(toServerCompatibleFieldType("rating")).toBe("number");
    expect(toServerCompatibleFieldType("stage")).toBe("select");
    expect(toServerCompatibleFieldType("created_time")).toBe("date");
    expect(toServerCompatibleFieldType("updated_time")).toBe("date");
    expect(toServerCompatibleFieldType("auto_number")).toBe("text");
    expect(toServerCompatibleFieldType("button")).toBe("text");
    expect(toServerCompatibleFieldType("ai_field")).toBe("text");
  });

  test("isComputedOrSystemField & sanitizePartialRecordPatch strip all 9 read-only/system/button types", () => {
    const strippedKinds: ExtendedFieldKind[] = [
      "rollup",
      "formula",
      "lookup",
      "created_time",
      "updated_time",
      "created_by",
      "updated_by",
      "auto_number",
      "button",
    ];
    for (const k of strippedKinds) {
      expect(isComputedOrSystemField(k)).toBe(true);
    }
    expect(isComputedOrSystemField("ai_field")).toBe(false);
    expect(isComputedOrSystemField("currency")).toBe(false);
    expect(isComputedOrSystemField("rating")).toBe(false);

    const fields: TableField[] = [
      { key: "title", name: "Title", type: "text" },
      { key: "ai_summary", name: "AI", type: "text", semantic_type: "ai_field" },
      { key: "r_sum", name: "Rollup", type: "text", semantic_type: "rollup" },
      { key: "f_calc", name: "Formula", type: "text", semantic_type: "formula" },
      { key: "lkp", name: "Lookup", type: "text", semantic_type: "lookup" },
      { key: "c_at", name: "Created", type: "date", semantic_type: "created_time" },
      { key: "u_at", name: "Updated", type: "date", semantic_type: "updated_time" },
      { key: "c_by", name: "Creator", type: "text", semantic_type: "created_by" },
      { key: "u_by", name: "Updater", type: "text", semantic_type: "updated_by" },
      { key: "seq", name: "ID", type: "text", semantic_type: "auto_number" },
      { key: "act", name: "Action", type: "text", semantic_type: "button" },
    ];

    const patched = sanitizePartialRecordPatch(
      {
        title: "Edited",
        ai_summary: "Manual AI override",
        r_sum: 99,
        f_calc: 123,
        lkp: ["x"],
        c_at: "2026-01-01",
        u_at: "2026-01-02",
        c_by: "u1",
        u_by: "u2",
        seq: "TASK-0001",
        act: { clicked: true },
      },
      fields,
    );
    expect(Object.keys(patched).sort()).toEqual(["ai_summary", "title"]);
  });

  test("buildFieldOptionsJson & extractExtendedFieldMetaFromOptions round-trip all new option types", () => {
    const currencyOpts = buildFieldOptionsJson("currency", {
      currency: { currencyCode: "USD", precision: 3 },
    });
    expect(currencyOpts).toEqual({ semantic_type: "currency", currency_code: "USD", precision: 3 });
    expect(extractExtendedFieldMetaFromOptions(currencyOpts)?.currency).toEqual({
      currencyCode: "USD",
      precision: 3,
    });

    const progressOpts = buildFieldOptionsJson("progress", {
      progress: { min: 10, max: 200, showPercent: false },
    });
    expect(extractExtendedFieldMetaFromOptions(progressOpts)?.progress).toEqual({
      min: 10,
      max: 200,
      showPercent: false,
    });

    const ratingOpts = buildFieldOptionsJson("rating", {
      rating: { max: 7, icon: "flame" },
    });
    expect(extractExtendedFieldMetaFromOptions(ratingOpts)?.rating).toEqual({
      max: 7,
      icon: "flame",
    });

    const autoOpts = buildFieldOptionsJson("auto_number", {
      autoNumber: { prefix: "ORD-", suffix: "-CN", digits: 5, includeDate: true },
    });
    expect(extractExtendedFieldMetaFromOptions(autoOpts)?.autoNumber).toEqual({
      prefix: "ORD-",
      suffix: "-CN",
      digits: 5,
      includeDate: true,
    });

    const btnOpts = buildFieldOptionsJson("button", {
      button: { label: "Open Ticket", actionType: "open_url", urlTemplate: "https://ex.com/{{id}}" },
    });
    expect(extractExtendedFieldMetaFromOptions(btnOpts)?.button).toEqual({
      label: "Open Ticket",
      actionType: "open_url",
      urlTemplate: "https://ex.com/{{id}}",
    });

    const aiOpts = buildFieldOptionsJson("ai_field", {
      aiField: { prompt: "Summarize", sourceFields: ["title", "notes"], autoRun: true, outputFormat: "markdown" },
    });
    expect(extractExtendedFieldMetaFromOptions(aiOpts)?.aiField).toEqual({
      prompt: "Summarize",
      sourceFields: ["title", "notes"],
      autoRun: true,
      outputFormat: "markdown",
    });

    const lkpOpts = buildFieldOptionsJson("lookup", {
      lookup: { relationFieldKey: "project", targetFieldKey: "owner" },
    });
    expect(extractExtendedFieldMetaFromOptions(lkpOpts)?.lookup).toEqual({
      relationFieldKey: "project",
      targetFieldKey: "owner",
    });
    expect(
      resolveExtendedFieldKind({ key: "x", name: "X", type: "text", options_json: lkpOpts }),
    ).toBe("lookup");
  });
});

describe("Feishu 1:1 Parity — Strong Cell Codecs & Formatting", () => {
  test("currency, progress, rating, location, attachment+cover, group, auto_number & lookup codecs", () => {
    expect(formatCurrencyValue(1234.5, { currency: { currencyCode: "USD", precision: 2 } })).toContain("$");
    expect(computeProgressPercent(50, { progress: { min: 0, max: 200, showPercent: true } })).toEqual({
      numeric: 50,
      percent: 25,
      label: "25%",
    });
    expect(parseRatingValue(8, { rating: { max: 5, icon: "star" } })).toEqual({ score: 5, max: 5 });

    const loc = serializeLocationValue(
      parseLocationValue({ address: "上海市浦东新区", name: "陆家嘴", lat: 31.23, lng: 121.5 }),
    );
    expect(loc).toEqual({ address: "上海市浦东新区", name: "陆家嘴", lat: 31.23, lng: 121.5 });

    const attItems = parseAttachmentItems([
      { name: "spec.pdf", url: "/api/v1/kb/documents/d1/download", mime_type: "application/pdf" },
      { name: "cover.png", url: "/api/v1/kb/documents/d2/download", mime_type: "image/png" },
    ]);
    expect(attItems.length).toBe(2);

    const rec: TableRecord = {
      id: "r1",
      table_id: "t1",
      row_seq: 42,
      created_at: "2026-06-15T10:00:00Z",
      updated_at: "2026-06-15T12:00:00Z",
      created_by: "u-alice",
      cells: {
        files: attItems as unknown as TableRecord["cells"][string],
      },
    };
    const fields: TableField[] = [
      { key: "files", name: "Files", type: "text", semantic_type: "attachment" },
      { key: "loc", name: "Loc", type: "text", semantic_type: "location" },
    ];
    expect(extractRecordCoverAttachmentUrl(rec, fields)).toBe("/api/v1/kb/documents/d2/download");
    expect(formatStrongCellValue(fields[1], loc)).toBe("陆家嘴 · 上海市浦东新区");

    expect(
      serializeGroupEntries(parseGroupEntries([{ id: "g1", name: "Engineering" }, "g1"])),
    ).toEqual([{ id: "g1", name: "Engineering" }]);

    expect(
      formatAutoNumberClient(
        { autoNumber: { prefix: "BUG-", suffix: "", digits: 4, includeDate: true } },
        7,
        "2026-06-15T00:00:00Z",
      ),
    ).toBe("BUG-20260615-0007");

    expect(
      formatSystemFieldDisplay("created_by", rec, null, undefined, [{ id: "u-alice", name: "Alice" }]),
    ).toBe("Alice");
    expect(parseLookupValues([{ label: "High" }, "Urgent"])).toEqual(["High", "Urgent"]);
  });
});

describe("Feishu 1:1 Parity — 7 View Modes, Hierarchy Tree, Gantt & 14 BI Widgets", () => {
  test("tableViewContract supports all 7 view modes and protection/form/dashboard configs", () => {
    for (const mode of ["grid", "kanban", "gallery", "calendar", "gantt", "form", "dashboard"] as const) {
      expect(normalizeTableViewMode(mode)).toBe(mode);
    }
    const raw = {
      id: "v-form",
      name: "Intake Form",
      kind: "form",
      locked: true,
      owner_user_id: "user-123",
      hierarchy_enabled: true,
      end_date_field: "due_date",
      hidden_fields: ["internal_notes"],
      form_config: { title: "Bug Report", allow_public_submit: true, visible_field_keys: ["title"] },
      dashboard_config: { widgets: [{ id: "w1", type: "scatter", title: "X vs Y" }] },
    };
    const norm = normalizeSavedView(raw, 0);
    expect(norm?.viewMode).toBe("form");
    expect(norm?.locked).toBe(true);
    expect(norm?.owner_user_id).toBe("user-123");
    expect(norm?.hierarchy_enabled).toBe(true);
    expect(norm?.end_date_field).toBe("due_date");
    expect(norm?.hidden_fields).toEqual(["internal_notes"]);
    expect(norm?.form_config?.allow_public_submit).toBe(true);
    expect(norm?.dashboard_config?.widgets[0]?.type).toBe("scatter");

    const serialized = serializeSavedViewForServer(norm) as Record<string, unknown>;
    expect(serialized.kind).toBe("form");
    expect(serialized.locked).toBe(true);
    expect(serialized.hidden_fields).toEqual(["internal_notes"]);
  });

  test("flattenRecordsHierarchy handles nesting, collapse, orphan promotion, and cycles safely", () => {
    const recs: TableRecord[] = [
      { id: "p1", table_id: "t1", cells: { title: "Parent 1" }, updated_at: "" },
      { id: "c1", table_id: "t1", parent_record_id: "p1", cells: { title: "Child 1" }, updated_at: "" },
      { id: "gc1", table_id: "t1", parent_record_id: "c1", cells: { title: "Grandchild 1" }, updated_at: "" },
      { id: "orphan", table_id: "t1", parent_record_id: "missing-id", cells: { title: "Orphan" }, updated_at: "" },
      { id: "cycA", table_id: "t1", parent_record_id: "cycB", cells: { title: "Cycle A" }, updated_at: "" },
      { id: "cycB", table_id: "t1", parent_record_id: "cycA", cells: { title: "Cycle B" }, updated_at: "" },
    ];

    const expanded = flattenRecordsHierarchy(recs, []);
    expect(expanded.map((r) => `${r.record.id}:${r.depth}`)).toEqual([
      "p1:0",
      "c1:1",
      "gc1:2",
      "orphan:0",
      "cycA:0",
      "cycB:1",
    ]);

    const collapsedIds = toggleHierarchyCollapsed([], "p1");
    const collapsed = flattenRecordsHierarchy(recs, collapsedIds);
    expect(collapsed.map((r) => r.record.id)).toEqual(["p1", "orphan", "cycA", "cycB"]);
    expect(collapsed[0]?.isCollapsed).toBe(true);
    expect(collapsed[0]?.childCount).toBe(1);
  });

  test("Gantt helpers compute date_range, start/end spans, milestones, zoom ticks, and date shifts", () => {
    const fields: TableField[] = [
      { key: "title", name: "Title", type: "text" },
      { key: "start", name: "Start", type: "date" },
      { key: "end", name: "End", type: "date" },
      { key: "window", name: "Window", type: "date", semantic_type: "date_range" },
    ];
    const recs: TableRecord[] = [
      { id: "r1", table_id: "t1", cells: { title: "Phase 1", start: "2026-05-01", end: "2026-05-06" }, updated_at: "" },
      { id: "r2", table_id: "t1", cells: { title: "Launch", start: "2026-05-10", end: "2026-05-10" }, updated_at: "" },
      {
        id: "r3",
        table_id: "t1",
        cells: { title: "Sprint", window: { start: "2026-05-02", end: "2026-05-05" } as unknown as string },
        updated_at: "",
      },
    ];

    const span1 = extractRecordGanttSpan(recs[0], fields, "start", "end");
    expect(span1?.isMilestone).toBe(false);
    expect(span1?.startIso).toBe("2026-05-01");
    expect(span1?.endIso).toBe("2026-05-06");

    const span2 = extractRecordGanttSpan(recs[1], fields, "start", "end");
    expect(span2?.isMilestone).toBe(true);

    const span3 = extractRecordGanttSpan(recs[2], fields, "window", null);
    expect(span3?.startIso).toBe("2026-05-02");
    expect(span3?.endIso).toBe("2026-05-05");

    const layout = computeGanttTimelineLayout(recs.slice(0, 2), fields, {
      startFieldKey: "start",
      endFieldKey: "end",
      zoom: "day",
      todayIso: "2026-05-04",
    });
    expect(layout.bars.length).toBe(2);
    expect(layout.bars[0].widthPx).toBeGreaterThan(layout.bars[1].widthPx);
    expect(layout.bars[1].isMilestone).toBe(true);
    expect(layout.todayOffsetPx).not.toBeNull();
    expect(shiftIsoDateDays("2026-05-01", 3)).toBe("2026-05-04");
  });

  test("BI Dashboard helpers cover all 14 widget types including scatter, wordcloud, combo & progress", () => {
    expect(BI_WIDGET_TYPES.length).toBe(14);
    const table: TableSchema = {
      id: "t1",
      space_id: "s1",
      name: "Deals",
      updated_at: "",
      fields: [
        { key: "name", name: "Name", type: "text" },
        { key: "stage", name: "Stage", type: "select", options: ["Lead", "Won"] },
        { key: "amount", name: "Amount", type: "number" },
        { key: "prob", name: "Prob", type: "number" },
      ],
    };
    const recs: TableRecord[] = [
      { id: "d1", table_id: "t1", cells: { name: "Alpha cloud deal", stage: "Lead", amount: 100, prob: 40 }, updated_at: "" },
      { id: "d2", table_id: "t1", cells: { name: "Beta cloud deal", stage: "Won", amount: 300, prob: 90 }, updated_at: "" },
    ];

    const scatterReq = buildBiWidgetAggregateRequest(table, {
      id: "w-sc",
      type: "scatter",
      title: "Amount vs Prob",
      x_field: "amount",
      y_field: "prob",
      label_field: "name",
    });
    expect(scatterReq?.mode).toBe("scatter");
    expect(scatterReq?.x_field).toBe("amount");
    expect(scatterReq?.y_field).toBe("prob");

    const wcReq = buildBiWidgetAggregateRequest(table, {
      id: "w-wc",
      type: "wordcloud",
      title: "Keywords",
      text_field: "name",
    });
    expect(wcReq?.mode).toBe("wordcloud");
    expect(wcReq?.text_field).toBe("name");

    const comboReq = buildBiWidgetAggregateRequest(table, {
      id: "w-cb",
      type: "combo",
      title: "Combo",
      group_by: "stage",
      agg_op: "sum",
      metric_field: "amount",
      secondary_agg_op: "avg",
      secondary_metric_field: "prob",
    });
    expect(comboReq?.metrics.length).toBe(2);

    const localWc = resolveBiWidgetLocally(table, recs, {
      id: "w-wc",
      type: "wordcloud",
      title: "Keywords",
      text_field: "name",
    });
    expect(localWc.wordFrequencies.some((w) => w.word === "cloud" && w.count === 2)).toBe(true);

    const mergedScatter = mergeAggregateResponseIntoBiData(
      { id: "w-sc", type: "scatter", title: "Scatter" },
      { table_id: "t1", rows: [], total_groups: 0, scatter_points: [{ x: 100, y: 40, label: "Alpha" }] },
      resolveBiWidgetLocally(table, [], { id: "w-sc", type: "scatter", title: "Scatter" }),
    );
    expect(mergedScatter.scatterPoints).toEqual([{ x: 100, y: 40, label: "Alpha" }]);

    const def = createDefaultBiDashboardConfig(table);
    expect(normalizeDashboardConfig(def)?.widgets.length).toBe(2);
  });
});
