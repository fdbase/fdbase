/**
 * Focused unit & behavioral tests for Tables Workbench (W3, W19–W24):
 * - W19: Excel-grade cell focus, keyboard traversal (Tab/Shift+Tab/Enter/Arrows), IME guard, TSV copy/paste
 * - W20: Strong-typed fields (multi_select palette, date_range + reminder, member, relation links, rollup, formula)
 * - W21: Advanced AND/OR filter groups, multi-level sorting via `applyAdvancedTableQuery`, collapsible Group-By
 * - W22: Inline tail `+ New row` builder, column hide/restore, column freeze ordering
 * - W23: Row-as-Page 3-mode viewer normalization/cycling & reorderable property order
 * - W24: 5th view "Dashboard" server aggregate payload mapping & local resolution fallback
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import type { CanvasWidgetItem, TableField, TableRecord, TableSchema } from "../../lib/types";
import { applyAdvancedTableQuery, type TableFilterGroup } from "../workspace/workspaceData";
import { buildCalendarMonthGrid } from "./TableCalendarView";
import {
  buildAggregateRequestForWidget,
  mapAggregateResponseToPoints,
  resolveTableDashboardWidgets,
  stringifyAggregateGroupValue,
} from "./TableDashboardView";
import {
  buildCanonicalSelectOptionsJson,
  buildFieldOptionsJson,
  computeTableDerivedBatch,
  evaluateFormulaExpression,
  evaluateRollupValue,
  type ExtendedFieldMeta,
  extractExtendedFieldMetaFromOptions,
  extractSelectOptions,
  formatDateRangeValue,
  formatRelationRecordToken,
  formatStrongCellValue,
  getTagToneSpec,
  isReadOnlyFieldKind,
  normalizeSavedView,
  parseDateRangeValue,
  parseImportPayload,
  parseMemberValues,
  parseRelationEntries,
  resolveExtendedFieldIcon,
  resolveExtendedFieldKind,
  resolveMemberDisplayName,
  sanitizePartialRecordPatch,
  serializeDateRangeValue,
  serializeMemberValue,
  serializeRelationRefs,
  serializeSavedViewForServer,
  TAG_PALETTE,
} from "./TableFieldWidgets";
import {
  countFilterConditions,
  groupRecordsByConfig,
  normalizeExtendedSavedView,
  toggleGroupCollapsed,
} from "./TableFilterSortBar";
import {
  computeTsvPastePatches,
  isCellInRange,
  normalizeCellRange,
  parseTsvClipboard,
  serializeCellsToTsv,
} from "./TableGridCellEditor";
import {
  applyFrozenColumnOrder,
  buildInlineNewRowCells,
  canHideColumn,
  clampCellCoord,
  cycleRowPageMode,
  getVisibleFields,
  isPrintableDirectTypeKey,
  moveGridCellFocus,
  movePropertyOrder,
  normalizeRowPageMode,
  orderFieldsByPropertyOrder,
  parseInlineCellInput,
  restoreAllHiddenColumns,
  shouldIgnoreKeyForIme,
  toggleColumnVisibility,
  toggleFrozenColumn,
} from "./tableGridHelpers";

const SAMPLE_FIELDS: TableField[] = [
  { id: "f-title", key: "title", name: "任务", type: "text" },
  {
    id: "f-status",
    key: "status",
    name: "状态",
    type: "select",
    options: ["待办", "进行中", "已完成"],
  },
  { id: "f-points", key: "points", name: "点数", type: "number" },
  { id: "f-done", key: "done", name: "完成", type: "boolean" },
  {
    id: "f-tags",
    key: "tags",
    name: "标签",
    type: "multi_select",
    options: ["前端", "后端", "设计"],
  },
  {
    id: "f-rel",
    key: "project",
    name: "所属项目",
    type: "relation",
    relation_target: "tbl-projects",
  },
];

const SAMPLE_RECORDS: TableRecord[] = [
  {
    id: "rec-1",
    table_id: "tbl-tasks",
    cells: {
      title: "完成多维表编辑",
      status: "进行中",
      points: 8,
      done: false,
      tags: ["前端", "设计"],
      project: "核心工作区|fdb://default/tables/tbl-projects/records/proj-1",
    },
    updated_at: "2027-01-01T10:00:00Z",
  },
  {
    id: "rec-2",
    table_id: "tbl-tasks",
    cells: {
      title: "补充后端聚合接口",
      status: "已完成",
      points: 5,
      done: true,
      tags: ["后端"],
      project:
        "核心工作区|fdb://default/tables/tbl-projects/records/proj-1, 仪表盘|fdb://default/tables/tbl-projects/records/proj-2",
    },
    updated_at: "2027-01-01T11:00:00Z",
  },
  {
    id: "rec-3",
    table_id: "tbl-tasks",
    cells: {
      title: "设计双面文件卡片",
      status: "待办",
      points: 3,
      done: false,
      tags: ["设计"],
      project: "",
    },
    updated_at: "2027-01-01T12:00:00Z",
  },
];

const SAMPLE_TABLE: TableSchema = {
  id: "tbl-tasks",
  space_id: "default",
  name: "研发任务表",
  fields: SAMPLE_FIELDS,
  updated_at: "2027-01-01T12:00:00Z",
};

describe("W19: Excel-grade Grid cell navigation & TSV copy/paste", () => {
  test("clamps coordinates and traverses arrows, Tab/Shift+Tab wrap, and Enter commitDown", () => {
    expect(clampCellCoord({ row: -2, col: 99 }, 3, 4)).toEqual({ row: 0, col: 3 });
    expect(clampCellCoord({ row: 0, col: 0 }, 0, 4)).toBeNull();

    // Tab wraps to next row col 0
    expect(moveGridCellFocus({ row: 0, col: 2 }, "next", 3, 3)).toEqual({ row: 1, col: 0 });
    // Shift+Tab wraps to previous row last col
    expect(moveGridCellFocus({ row: 1, col: 0 }, "prev", 3, 3)).toEqual({ row: 0, col: 2 });
    // Enter commits and moves down in same column
    expect(moveGridCellFocus({ row: 0, col: 1 }, "commitDown", 3, 3)).toEqual({ row: 1, col: 1 });
    // Bottom-right boundary clamps cleanly
    expect(moveGridCellFocus({ row: 2, col: 2 }, "commitDown", 3, 3)).toEqual({ row: 2, col: 2 });
    expect(moveGridCellFocus({ row: 2, col: 2 }, "next", 3, 3)).toEqual({ row: 2, col: 2 });
  });

  test("guards CJK IME composition and identifies direct printable keys", () => {
    expect(shouldIgnoreKeyForIme({ isComposing: true }, false)).toBe(true);
    expect(shouldIgnoreKeyForIme({ isComposing: false }, true)).toBe(true);
    expect(shouldIgnoreKeyForIme({ isComposing: false }, false)).toBe(false);

    expect(isPrintableDirectTypeKey({ key: "a" })).toBe(true);
    expect(isPrintableDirectTypeKey({ key: "a", modifiers: { platform: true } })).toBe(false);
    expect(isPrintableDirectTypeKey({ key: "Enter" })).toBe(false);
    expect(isPrintableDirectTypeKey({ key: "a", isComposing: true })).toBe(false);
  });

  test("serializes rectangular cell range to TSV and pastes patches skipping read-only columns", () => {
    const range = { start: { row: 1, col: 2 }, end: { row: 0, col: 0 } };
    expect(normalizeCellRange(range)).toEqual({ minRow: 0, maxRow: 1, minCol: 0, maxCol: 2 });
    expect(isCellInRange(1, 1, range)).toBe(true);
    expect(isCellInRange(2, 0, range)).toBe(false);

    const tsv = serializeCellsToTsv(SAMPLE_RECORDS, SAMPLE_FIELDS, {
      start: { row: 0, col: 0 },
      end: { row: 1, col: 2 },
    });
    expect(tsv).toBe("完成多维表编辑\t进行中\t8\n补充后端聚合接口\t已完成\t5");

    const parsed = parseTsvClipboard("新标题\t已完成\t13\t999\n");
    expect(parsed).toEqual([["新标题", "已完成", "13", "999"]]);

    const fieldsWithFormula: TableField[] = [
      ...SAMPLE_FIELDS.slice(0, 3),
      { id: "f-calc", key: "calc", name: "计算", type: "text" },
    ];
    const metaByKey: Record<string, ExtendedFieldMeta> = {
      calc: { semanticType: "formula", formula: { expression: "{points} * 2" } },
    };

    const patches = computeTsvPastePatches(
      SAMPLE_RECORDS,
      fieldsWithFormula,
      { row: 0, col: 0 },
      parsed,
      metaByKey,
    );
    expect(patches.length).toBe(1);
    expect(patches[0].recordId).toBe("rec-1");
    expect(patches[0].cells.title).toBe("新标题");
    expect(patches[0].cells.status).toBe("已完成");
    expect(patches[0].cells.points).toBe(13);
    // Formula column is read-only and must be skipped during TSV paste
    expect(patches[0].cells.calc).toBeUndefined();
  });
});

describe("W20: Strong-typed field widgets & pure evaluators", () => {
  test("assigns deterministic restrained Tone UI palette classes to multi_select tags", () => {
    expect(TAG_PALETTE.length).toBeGreaterThanOrEqual(5);
    const toneA = getTagToneSpec("前端");
    const toneB = getTagToneSpec("前端");
    expect(toneA.key).toBe(toneB.key);
    expect(getTagToneSpec("紧急", { 紧急: "destructive" }).key).toBe("destructive");
  });

  test("parses and formats date_range values with optional reminder", () => {
    const formatted = formatDateRangeValue({
      start: "2027-02-01",
      end: "2027-02-14",
      reminder: "2027-02-13 09:00",
    });
    expect(formatted).toBe("2027-02-01 ~ 2027-02-14 | remind:2027-02-13 09:00");
    expect(parseDateRangeValue(formatted)).toEqual({
      start: "2027-02-01",
      end: "2027-02-14",
      reminder: "2027-02-13 09:00",
    });
    expect(parseDateRangeValue("2027-03-01")).toEqual({ start: "2027-03-01", end: "" });
  });

  test("parses members, builds cross-table relation tokens, and round-trips options_json", () => {
    expect(parseMemberValues("Alice, Bob")).toEqual(["Alice", "Bob"]);
    expect(parseMemberValues(["Chen"])).toEqual(["Chen"]);

    const projectRecord: TableRecord = {
      id: "proj-1",
      table_id: "tbl-projects",
      cells: { name: "知识库引擎" },
      updated_at: "2027-01-01T00:00:00Z",
    };
    const token = formatRelationRecordToken("default", "tbl-projects", projectRecord, [
      { key: "name", name: "名称", type: "text" },
    ]);
    expect(token).toBe("知识库引擎|fdb://default/tables/tbl-projects/records/proj-1");

    const opts = buildFieldOptionsJson("formula", {
      semanticType: "formula",
      formula: { expression: "ROUND({points} * 1.5, 1)" },
    });
    const hydrated = extractExtendedFieldMetaFromOptions(opts);
    expect(hydrated?.semanticType).toBe("formula");
    expect(hydrated?.formula?.expression).toBe("ROUND({points} * 1.5, 1)");
    expect(isReadOnlyFieldKind("formula")).toBe(true);
    expect(isReadOnlyFieldKind("rollup")).toBe(true);
    expect(isReadOnlyFieldKind("member")).toBe(false);
    expect(resolveExtendedFieldIcon("rollup")).toBe("sigma");
    expect(resolveExtendedFieldIcon("formula")).toBe("sparkles");
    expect(resolveExtendedFieldKind(SAMPLE_FIELDS[0], hydrated)).toBe("formula");
  });

  test("evaluates rollup aggregations (count/sum/avg/min/max) over linked relation records", () => {
    const relatedProjects: Record<string, TableRecord[]> = {
      "tbl-projects": [
        {
          id: "proj-1",
          table_id: "tbl-projects",
          cells: { name: "核心工作区", budget: 100 },
          updated_at: "2027-01-01T00:00:00Z",
        },
        {
          id: "proj-2",
          table_id: "tbl-projects",
          cells: { name: "仪表盘", budget: 50 },
          updated_at: "2027-01-01T00:00:00Z",
        },
      ],
    };

    const countRes = evaluateRollupValue(
      SAMPLE_RECORDS[1],
      { semanticType: "rollup", rollup: { relationFieldKey: "project", op: "count" } },
      relatedProjects,
      SAMPLE_FIELDS,
    );
    expect(countRes.numericValue).toBe(2);

    const sumRes = evaluateRollupValue(
      SAMPLE_RECORDS[1],
      {
        semanticType: "rollup",
        rollup: { relationFieldKey: "project", targetFieldKey: "budget", op: "sum" },
      },
      relatedProjects,
      SAMPLE_FIELDS,
    );
    expect(sumRes.numericValue).toBe(150);

    const avgRes = evaluateRollupValue(
      SAMPLE_RECORDS[1],
      {
        semanticType: "rollup",
        rollup: { relationFieldKey: "project", targetFieldKey: "budget", op: "avg" },
      },
      relatedProjects,
      SAMPLE_FIELDS,
    );
    expect(avgRes.numericValue).toBe(75);
  });

  test("evaluates formula expressions safely without eval (arithmetic, IF, ROUND, CONCAT, error handling)", () => {
    const r1 = evaluateFormulaExpression("ROUND({points} * 1.25, 1)", SAMPLE_RECORDS[0], SAMPLE_FIELDS);
    expect(r1.ok).toBe(true);
    expect(r1.value).toBe(10);

    const r2 = evaluateFormulaExpression('IF({done}, "Done", CONCAT({status}, "-", {points}))', SAMPLE_RECORDS[0], SAMPLE_FIELDS);
    expect(r2.ok).toBe(true);
    expect(r2.value).toBe("进行中-8");

    const r3 = evaluateFormulaExpression('IF({done}, "Done", "Open")', SAMPLE_RECORDS[1], SAMPLE_FIELDS);
    expect(r3.ok).toBe(true);
    expect(r3.value).toBe("Done");

    const bad = evaluateFormulaExpression("ROUND({points", SAMPLE_RECORDS[0], SAMPLE_FIELDS);
    expect(bad.ok).toBe(false);
    expect(bad.display).toContain("#ERR:");
    expect(bad.error).toBeTruthy();
  });
});

describe("W21: Advanced AND/OR filter groups, multi-sort & collapsible group-by", () => {
  test("evaluates recursive AND/OR filter group + multi-level sort via applyAdvancedTableQuery", () => {
    const filterGroup: TableFilterGroup = {
      op: "or",
      conditions: [
        { field: "done", op: "eq", value: true },
        {
          op: "and",
          conditions: [
            { field: "status", op: "eq", value: "进行中" },
            { field: "points", op: "gte", value: 5 },
          ],
        },
      ],
    };

    expect(countFilterConditions(filterGroup)).toBe(3);

    const result = applyAdvancedTableQuery(SAMPLE_RECORDS, SAMPLE_FIELDS, {
      filterGroup,
      sorts: [{ field: "points", dir: "asc" }],
    });
    expect(result.map((r) => r.id)).toEqual(["rec-2", "rec-1"]);
  });

  test("groups records by field and toggles collapsed sections + normalizes saved views", () => {
    const baseGroupBy = { field: "status", collapsed_groups: [] as string[] };
    const sections = groupRecordsByConfig(SAMPLE_RECORDS, SAMPLE_FIELDS, baseGroupBy);
    expect(sections.map((s) => s.key)).toEqual(["待办", "进行中", "已完成"]);
    expect(sections[0].records.length).toBe(1);
    expect(sections[0].collapsed).toBe(false);

    const collapsed = toggleGroupCollapsed(baseGroupBy, "进行中");
    expect(collapsed.collapsed_groups).toEqual(["进行中"]);
    const afterCollapse = groupRecordsByConfig(SAMPLE_RECORDS, SAMPLE_FIELDS, collapsed);
    expect(afterCollapse.find((s) => s.key === "进行中")?.collapsed).toBe(true);

    const sv = normalizeExtendedSavedView({
      id: "sv-adv-1",
      name: "高优任务",
      viewMode: "grid",
      filter_group: { op: "and", conditions: [{ field: "points", op: "gte", value: 5 }] },
      sorts: [{ field: "points", dir: "desc" }],
      group_by: collapsed,
      frozen_columns: ["title"],
    });
    expect(sv?.name).toBe("高优任务");
    expect(sv?.sorts?.[0]).toEqual({ field: "points", dir: "desc" });
    expect(sv?.group_by?.collapsed_groups).toEqual(["进行中"]);
    expect(sv?.frozen_columns).toEqual(["title"]);
  });
});

describe("W22 & W23: Inline new row, column freeze/hide & Row-as-Page 3-mode + property reorder", () => {
  test("builds inline new row cells and enforces column visibility & freeze ordering", () => {
    const built = buildInlineNewRowCells(SAMPLE_FIELDS, "  新任务行  ");
    expect(built.primaryField?.key).toBe("title");
    expect(built.cells).toEqual({ title: "新任务行" });
    expect(parseInlineCellInput(SAMPLE_FIELDS[2], "42.5")).toBe(42.5);

    const hidden1 = toggleColumnVisibility(SAMPLE_FIELDS, [], "points");
    expect(hidden1).toEqual(["points"]);
    expect(getVisibleFields(SAMPLE_FIELDS, hidden1).some((f) => f.key === "points")).toBe(false);
    expect(canHideColumn(SAMPLE_FIELDS, hidden1, "status")).toBe(true);
    expect(restoreAllHiddenColumns()).toEqual([]);

    const frozen = toggleFrozenColumn([], "points");
    expect(frozen).toEqual(["points"]);
    const ordered = applyFrozenColumnOrder(SAMPLE_FIELDS, frozen);
    expect(ordered[0].key).toBe("points");
    expect(ordered[1].key).toBe("title");
    expect(toggleFrozenColumn(frozen, "points")).toEqual([]);
  });

  test("normalizes/cycles Row-as-Page open modes and reorders property list", () => {
    expect(normalizeRowPageMode("center")).toBe("center");
    expect(normalizeRowPageMode("invalid")).toBe("peek");
    expect(cycleRowPageMode("peek")).toBe("center");
    expect(cycleRowPageMode("center")).toBe("full");
    expect(cycleRowPageMode("full")).toBe("peek");

    const movedUp = movePropertyOrder(SAMPLE_FIELDS, [], "points", -1);
    expect(movedUp.slice(0, 3)).toEqual(["title", "points", "status"]);
    const reordered = orderFieldsByPropertyOrder(SAMPLE_FIELDS, movedUp);
    expect(reordered[1].key).toBe("points");
  });
});

describe("W24 & W26: Dashboard aggregate mapping & Dual-sided File summary helper", () => {
  test("builds server aggregate requests, maps responses, and resolves local dashboard widgets", () => {
    const chartWidget: CanvasWidgetItem = {
      id: "w-chart",
      source_id: "table.tbl-tasks",
      title: "按状态汇总点数",
      size: "2x1",
      x: 0,
      y: 0,
      config: { group_by: "status", agg_op: "sum", metric_field: "points", chart_type: "bar" },
    };
    const req = buildAggregateRequestForWidget(SAMPLE_TABLE, chartWidget);
    expect(req).toEqual({
      group_by: { field: "status" },
      metrics: [{ op: "sum", field: "points", alias: "value" }],
      limit: 8,
    });

    const points = mapAggregateResponseToPoints({
      table_id: "tbl-tasks",
      rows: [
        { group: "进行中", metrics: { value: 8 } },
        { group: "已完成", metrics: { value: 5 } },
      ],
      total_groups: 2,
    });
    expect(points).toEqual([
      { x: "进行中", y: 8 },
      { x: "已完成", y: 5 },
    ]);

    const summaryWidget: CanvasWidgetItem = {
      id: "w-sum",
      source_id: "table.tbl-tasks.summary",
      size: "2x1",
      x: 0,
      y: 0,
      config: { mode: "summary" },
    };
    const resolved = resolveTableDashboardWidgets([summaryWidget, chartWidget], SAMPLE_TABLE, SAMPLE_RECORDS);
    expect(resolved["w-sum"]?.spec?.kind).toBe("stat_grid");
    expect(resolved["w-chart"]?.spec?.kind).toBe("chart");
  });
});

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

describe("Cross-platform contract: options_json, relation, member, date_range, aggregate, saved views & CSV", () => {
  test("options_json writes canonical {options:[{label,color}]} and reads {label,color}, string[], choices, and option_colors without [object Object]", () => {
    const canonical = extractSelectOptions({
      options: [
        { label: "进行中", color: "blue" },
        { label: "已完成", color: "green" },
      ],
    });
    expect(canonical).toEqual([
      { label: "进行中", color: "blue" },
      { label: "已完成", color: "green" },
    ]);

    const fromChoices = extractSelectOptions({
      choices: ["高", "低"],
      option_colors: { 高: "destructive", 低: "neutral" },
    });
    expect(fromChoices).toEqual([
      { label: "高", color: "red" },
      { label: "低", color: "gray" },
    ]);

    const fromStrings = extractSelectOptions({ options: ["Alpha", "Beta"] });
    expect(fromStrings.map((i) => i.label)).toEqual(["Alpha", "Beta"]);

    // Canonical write merges non-destructively and strips legacy choices/option_colors
    const written = buildCanonicalSelectOptionsJson(
      [{ label: "P0", color: "red" }],
      { choices: ["old"], option_colors: { old: "blue" }, custom_flag: true },
    );
    expect(written).toEqual({
      custom_flag: true,
      options: [{ label: "P0", color: "red" }],
    });

    // formatStrongCellValue NEVER renders "[object Object]"
    const selectField: TableField = { key: "status", name: "状态", type: "select" };
    expect(formatStrongCellValue(selectField, { label: "进行中", color: "blue" })).toBe("进行中");
  });

  test("relation, member, and date_range serialize canonically and read legacy shapes gracefully", () => {
    // Relation: write {id, label}[], read {id, label}[], string[], AND legacy "Label|fdb://..."
    const relSerialized = serializeRelationRefs([
      { id: "rec-a", label: "项目 A" },
      { id: "rec-a", label: "项目 A" }, // deduplicated
      { id: "rec-b", label: "项目 B" },
    ]);
    expect(relSerialized).toEqual([
      { id: "rec-a", label: "项目 A" },
      { id: "rec-b", label: "项目 B" },
    ]);

    const relFromCanonical = parseRelationEntries(relSerialized, { targetTableId: "tbl-proj" });
    expect(relFromCanonical.map((r) => ({ id: r.recordId, label: r.label }))).toEqual([
      { id: "rec-a", label: "项目 A" },
      { id: "rec-b", label: "项目 B" },
    ]);

    const relFromLegacy = parseRelationEntries(
      "核心工作区|fdb://default/tables/tbl-proj/records/proj-1",
    );
    expect(relFromLegacy[0].recordId).toBe("proj-1");
    expect(relFromLegacy[0].label).toBe("核心工作区");

    const relFromUuidList = parseRelationEntries(["proj-1"], {
      targetTableId: "tbl-proj",
      targetFields: [{ key: "name", name: "名称", type: "text" }],
      relatedRecordsByTable: {
        "tbl-proj": [
          {
            id: "proj-1",
            table_id: "tbl-proj",
            cells: { name: "知识库引擎" },
            updated_at: "2027-01-01T00:00:00Z",
          },
        ],
      },
    });
    expect(relFromUuidList[0].label).toBe("知识库引擎");

    // Member: write user_id / user_id[], resolve display name via spaceMembers with fallback
    expect(serializeMemberValue(["u-1"], false)).toBe("u-1");
    expect(serializeMemberValue(["u-1", "u-2", "u-1"], true)).toEqual(["u-1", "u-2"]);
    const members = [
      { id: "u-1", name: "陈达晃" },
      { id: "u-2", name: "Alice" },
    ];
    expect(resolveMemberDisplayName("u-1", members)).toBe("陈达晃");
    expect(resolveMemberDisplayName("LegacyUser", members)).toBe("LegacyUser");

    // Date range: write canonical {start, end?, reminder_at?}, read both object and legacy string
    const drObj = serializeDateRangeValue({
      start: "2027-04-01",
      end: "2027-04-10",
      reminder: "2027-04-09 09:00",
    });
    expect(drObj).toEqual({
      start: "2027-04-01",
      end: "2027-04-10",
      reminder_at: "2027-04-09 09:00",
    });
    expect(parseDateRangeValue(drObj)).toEqual({
      start: "2027-04-01",
      end: "2027-04-10",
      reminder: "2027-04-09 09:00",
    });
    expect(parseDateRangeValue("2027-04-01 ~ 2027-04-10 | remind:2027-04-09 09:00")).toEqual({
      start: "2027-04-01",
      end: "2027-04-10",
      reminder: "2027-04-09 09:00",
    });
  });

  test("aggregate response safely stringifies arbitrary JSON row.group values without [object Object]", () => {
    expect(stringifyAggregateGroupValue(null, "Other")).toBe("Other");
    expect(stringifyAggregateGroupValue(42, "Other")).toBe("42");
    expect(stringifyAggregateGroupValue({ start: "2027-01-01", end: "2027-01-07" }, "Other")).toBe(
      "2027-01-01 ~ 2027-01-07",
    );
    expect(stringifyAggregateGroupValue(["前端", "设计"], "Other")).toBe("前端, 设计");
    expect(stringifyAggregateGroupValue({ label: "进行中" }, "Other")).toBe("进行中");

    const pts = mapAggregateResponseToPoints({
      table_id: "tbl-1",
      rows: [
        { group: null, metrics: { value: 3 } },
        { group: 100, metrics: { value: "12.5" } },
        { group: { start: "2027-02-01" }, metrics: { value: 4 } },
      ],
      total_groups: 3,
    });
    expect(pts.map((p) => p.y)).toEqual([3, 12.5, 4]);
    expect(pts.some((p) => p.x.includes("[object Object]"))).toBe(false);
  });

  test("saved views support dashboard as first-class viewMode across normalize and serialize", () => {
    const normalized = normalizeSavedView({
      id: "sv-dash",
      name: "团队看板仪表盘",
      kind: "dashboard",
      sorts: [{ field: "points", dir: "desc" }],
    });
    expect(normalized?.viewMode).toBe("dashboard");
    expect(normalized?.kind).toBe("dashboard");

    const serialized = serializeSavedViewForServer(normalized) as Record<string, unknown>;
    expect(serialized.viewMode).toBe("dashboard");
    expect(serialized.kind).toBe("dashboard");
  });

  test("RFC 4180 CSV & JSON import parser handles quoted newlines, skips computed columns, and enforces batch limit", () => {
    const fieldsWithFormula: TableField[] = [
      ...SAMPLE_FIELDS.slice(0, 4),
      { id: "f-f", key: "calc", name: "计算", type: "text", semantic_type: "formula" },
    ];
    const csv = 'title,points,done,calc\n"第一行\n带换行",12,true,999\n"含""引号""",5,false,888';
    const parsed = parseImportPayload(csv, fieldsWithFormula, {
      calc: { semanticType: "formula", formula: { expression: "{points} * 2" } },
    });
    expect(parsed.error).toBeUndefined();
    expect(parsed.records.length).toBe(2);
    expect(parsed.records[0]).toEqual({ title: "第一行\n带换行", points: 12, done: true });
    expect(parsed.records[1]).toEqual({ title: '含"引号"', points: 5, done: false });

    const tooMany = parseImportPayload(
      JSON.stringify(Array.from({ length: 501 }, (_, i) => ({ title: `R${i}` }))),
      fieldsWithFormula,
    );
    expect(tooMany.error).toContain("500");
  });

  test("computeTableDerivedBatch memoizes rollups (deduplicating relation IDs) and formulas in one pass", () => {
    const fields: TableField[] = [
      { id: "f1", key: "title", name: "任务", type: "text" },
      { id: "f2", key: "project", name: "项目", type: "relation", relation_target: "tbl-proj" },
      { id: "f3", key: "budget_sum", name: "总预算", type: "text", semantic_type: "rollup" },
      { id: "f4", key: "status_label", name: "标签", type: "text", semantic_type: "formula" },
    ];
    const meta: Record<string, ExtendedFieldMeta> = {
      budget_sum: {
        semanticType: "rollup",
        rollup: { relationFieldKey: "project", targetFieldKey: "budget", op: "sum" },
      },
      status_label: {
        semanticType: "formula",
        formula: {
          expression: 'IF(AND({budget_sum} >= 100, CONTAINS(TRIM({title}), "核心")), "HIGH", "STD")',
        },
      },
    };
    const recs: TableRecord[] = [
      {
        id: "r1",
        table_id: "t1",
        cells: {
          title: "  核心任务  ",
          // Duplicate relation IDs must be deduplicated in rollup sum!
          project: [
            { id: "p1", label: "P1" },
            { id: "p1", label: "P1" },
            { id: "p2", label: "P2" },
          ] as unknown as string[],
        },
        updated_at: "2027-01-01T00:00:00Z",
      },
    ];
    const related: Record<string, TableRecord[]> = {
      "tbl-proj": [
        { id: "p1", table_id: "tbl-proj", cells: { budget: 60 }, updated_at: "" },
        { id: "p2", table_id: "tbl-proj", cells: { budget: 50 }, updated_at: "" },
      ],
    };

    const batch = computeTableDerivedBatch(recs, fields, meta, related);
    expect(batch.computedCellMap.get("r1:budget_sum")?.numericValue).toBe(110);
    expect(batch.computedCellMap.get("r1:status_label")?.value).toBe("HIGH");
    expect(batch.enrichedRecords[0].cells.budget_sum).toBe(110);
    expect(batch.enrichedRecords[0].cells.status_label).toBe("HIGH");
  });

  test("buildCalendarMonthGrid renders month weeks, spans date_range across days, highlights today, and collects undated", () => {
    const dateField: TableField = {
      id: "fd",
      key: "span",
      name: "排期",
      type: "date",
      semantic_type: "date_range",
    };
    const recs: TableRecord[] = [
      {
        id: "c1",
        table_id: "t1",
        cells: {
          title: "多日冲刺",
          span: { start: "2027-03-10", end: "2027-03-12" } as unknown as string,
        },
        updated_at: "2027-03-01T00:00:00Z",
      },
      {
        id: "c2",
        table_id: "t1",
        cells: { title: "无排期任务", span: null },
        updated_at: "2027-03-01T00:00:00Z",
      },
    ];
    const { weeks, undated } = buildCalendarMonthGrid(2027, 2, recs, dateField, "2027-03-11");
    const allDays = weeks.flat();
    expect(allDays.length % 7).toBe(0);
    expect(allDays.find((d) => d.iso === "2027-03-10")?.records.map((r) => r.id)).toEqual(["c1"]);
    expect(allDays.find((d) => d.iso === "2027-03-11")?.isToday).toBe(true);
    expect(allDays.find((d) => d.iso === "2027-03-12")?.records.map((r) => r.id)).toEqual(["c1"]);
    expect(undated.map((r) => r.id)).toEqual(["c2"]);
  });
});

describe("Headless UI regression: pagination, zero N+1, dynamic multi_select option & Row-as-Page flush", () => {
  test("avoids N+1 GET /tables/{id}, paginates >50 records with Load More, and supports table switching", async () => {
    const detailCalls: string[] = [];
    const recordUrls: string[] = [];

    const app = await open("../workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/spaces/default/members*": jsonResp([
          { user_id: "u-1", display_name: "测试成员" },
        ]),
        "GET */api/v1/tables?space_id=*": jsonResp([
          {
            id: "tbl-a",
            space_id: "default",
            slug: "alpha",
            name: "表 A",
            record_count: 3,
            field_count: 2,
            updated_at: "2027-01-01T10:00:00Z",
          },
          {
            id: "tbl-b",
            space_id: "default",
            slug: "beta",
            name: "表 B",
            record_count: 1,
            field_count: 1,
            updated_at: "2027-01-01T10:00:00Z",
          },
        ]),
        "GET */api/v1/tables/tbl-a": () => {
          detailCalls.push("tbl-a");
          return jsonResp({
            table: {
              id: "tbl-a",
              space_id: "default",
              slug: "alpha",
              name: "表 A",
              record_count: 3,
              field_count: 2,
              updated_at: "2027-01-01T10:00:00Z",
            },
            fields: [
              { id: "fa-1", key: "title", name: "标题", field_type: "text", position: 0, width_px: 200 },
              {
                id: "fa-2",
                key: "tags",
                name: "标签",
                field_type: "multi_select",
                position: 1,
                width_px: 160,
                options_json: { options: [{ label: "前端", color: "blue" }] },
              },
            ],
          });
        },
        "GET */api/v1/tables/tbl-b": () => {
          detailCalls.push("tbl-b");
          return jsonResp({
            table: {
              id: "tbl-b",
              space_id: "default",
              slug: "beta",
              name: "表 B",
              record_count: 1,
              field_count: 1,
              updated_at: "2027-01-01T10:00:00Z",
            },
            fields: [{ id: "fb-1", key: "title", name: "名称", field_type: "text", position: 0, width_px: 200 }],
          });
        },
        "GET */api/v1/tables/tbl-a/records*": (req) => {
          recordUrls.push(req.url);
          if (req.url.includes("offset=2")) {
            return jsonResp({
              records: [
                {
                  id: "ra-3",
                  table_id: "tbl-a",
                  data: { title: "分页第 3 条", tags: ["前端"] },
                  version: 1,
                  updated_at: "2027-01-01T10:00:00Z",
                },
              ],
              total: 3,
            });
          }
          return jsonResp({
            records: [
              {
                id: "ra-1",
                table_id: "tbl-a",
                data: { title: "表A第1条", tags: ["前端"] },
                version: 2,
                updated_at: "2027-01-01T10:00:00Z",
              },
              {
                id: "ra-2",
                table_id: "tbl-a",
                data: { title: "表A第2条", tags: [] },
                version: 1,
                updated_at: "2027-01-01T10:00:00Z",
              },
            ],
            total: 3,
          });
        },
        "GET */api/v1/tables/tbl-b/records*": jsonResp({
          records: [
            {
              id: "rb-1",
              table_id: "tbl-b",
              data: { title: "表B唯一记录" },
              version: 1,
              updated_at: "2027-01-01T10:00:00Z",
            },
          ],
          total: 1,
        }),
      },
    });

    // Navigate to WorkspaceView which embeds TableCanvas cleanly once
    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:tables-grid-view");
    await app.waitFor("id:tables-load-more-btn");

    // 1. Zero N+1 on listTables & zero redundant second GET /tables/tbl-a
    expect(detailCalls.filter((id) => id === "tbl-a").length).toBe(1);
    expect(detailCalls.includes("tbl-b")).toBe(false);
    expect(recordUrls[0]).toContain("limit=100");
    expect(app.texts()).toContain("已加载 2 / 共 3 行");

    // 2. Load More fetches offset=2 and updates total display
    await app.press("id:tables-load-more-btn");
    await app.waitFor("text:共 3 行");
    expect(recordUrls.some((u) => u.includes("offset=2"))).toBe(true);

    // 3. Switch to Table B cleanly loads B's detail on demand without leaking A's rows
    await app.press("id:workspace-node-tbl:tbl-b");
    await app.waitFor("text:表B唯一记录");
    expect(detailCalls.filter((id) => id === "tbl-b").length).toBe(1);
    expect(app.texts()).not.toContain("表A第1条");
  });

  test("registers new multi_select option via PATCH /fields/{id} before patching record, and sends expected_version on Row-as-Page flush", async () => {
    const callOrder: string[] = [];
    let fieldPatchBody: Record<string, unknown> | null = null;
    let recordPatchBody: Record<string, unknown> | null = null;

    const app = await open("../workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/spaces/default/members*": jsonResp([
          { user_id: "u-1", display_name: "陈达晃" },
        ]),
        "GET */api/v1/tables?space_id=*": jsonResp([
          {
            id: "tbl-ms",
            space_id: "default",
            slug: "ms",
            name: "标签表",
            record_count: 1,
            field_count: 2,
            updated_at: "2027-01-01T10:00:00Z",
          },
        ]),
        "GET */api/v1/tables/tbl-ms": jsonResp({
          table: {
            id: "tbl-ms",
            space_id: "default",
            slug: "ms",
            name: "标签表",
            record_count: 1,
            field_count: 2,
            updated_at: "2027-01-01T10:00:00Z",
          },
          fields: [
            { id: "f-title", key: "title", name: "标题", field_type: "text", position: 0, width_px: 200 },
            {
              id: "f-tags",
              key: "tags",
              name: "标签",
              field_type: "multi_select",
              position: 1,
              width_px: 180,
              options_json: { options: [{ label: "已有", color: "blue" }] },
            },
          ],
        }),
        "GET */api/v1/tables/tbl-ms/records*": jsonResp({
          records: [
            {
              id: "r-ms-1",
              table_id: "tbl-ms",
              data: { title: "测试动态标签", tags: ["已有"] },
              body_markdown: "初始正文",
              version: 7,
              updated_at: "2027-01-01T10:00:00Z",
            },
          ],
          total: 1,
        }),
        "PATCH */api/v1/tables/tbl-ms/fields/f-tags": (req) => {
          callOrder.push("PATCH_FIELD");
          fieldPatchBody = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          return jsonResp({
            id: "f-tags",
            key: "tags",
            name: "标签",
            field_type: "multi_select",
            position: 1,
            width_px: 180,
            options_json: fieldPatchBody.options_json,
          });
        },
        "PATCH */api/v1/tables/tbl-ms/records/r-ms-1": (req) => {
          callOrder.push("PATCH_RECORD");
          recordPatchBody = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          return jsonResp({
            id: "r-ms-1",
            table_id: "tbl-ms",
            data: recordPatchBody.data ?? { title: "测试动态标签", tags: ["已有", "新标签"] },
            body_markdown: recordPatchBody.body_markdown ?? "初始正文",
            version: 8,
            updated_at: "2027-01-01T10:01:00Z",
          });
        },
      },
    });

    await app.press("id:harness-nav-tables");
    await app.waitFor("id:tables-grid-view");

    // Open Row-as-Page sheet via inline quick-edit bar -> Row-as-Page
    await app.press("id:tables-quick-inline-btn");
    await app.waitFor("id:tables-inline-open-sheet-btn");
    await app.press("id:tables-inline-open-sheet-btn");
    await app.waitFor("id:tables-ms-picker-btn-tags");

    // Open multi_select tag picker and add a brand-new tag "新标签"
    await app.press("id:tables-ms-picker-btn-tags");
    await app.waitFor("id:tables-ms-new-tag-tags");
    await app.type("id:tables-ms-new-tag-tags", "新标签");
    await app.press("id:tables-ms-new-tag-add-tags");
    await app.waitFor("id:tables-ms-remove-tags-新标签");

    // Dismiss the open tag picker popover before pressing Save
    await app.press("id:tables-ms-picker-done-tags");
    await app.press("id:tables-row-save-btn");

    // Verify PATCH /fields/{id} fired with canonical {options:[{label,color}]} BEFORE PATCH /records/{id}
    expect(callOrder[0]).toBe("PATCH_FIELD");
    expect(callOrder).toContain("PATCH_RECORD");
    expect(fieldPatchBody).toBeTruthy();
    const opts = (fieldPatchBody as unknown as { options_json?: { options?: Array<{ label: string; color: string }> } })
      .options_json?.options;
    expect(opts?.some((o) => o.label === "新标签" && typeof o.color === "string")).toBe(true);
    expect((recordPatchBody as unknown as { expected_version?: number })?.expected_version).toBe(7);
    // Partial patch: ONLY changed "tags" key is sent in data, untouched "title" is omitted!
    const patchedData = (recordPatchBody as unknown as { data?: Record<string, unknown> })?.data ?? {};
    expect(Object.keys(patchedData)).toEqual(["tags"]);
    expect(patchedData.tags).toEqual(["已有", "新标签"]);
  });

  test("PATCH omits computed formula/rollup & untouched keys, and body-only save sends data: {}", async () => {
    // 1. Pure contract check for sanitizePartialRecordPatch & TSV deltaCells
    const fieldsWithComputed: TableField[] = [
      { id: "f1", key: "title", name: "标题", type: "text" },
      { id: "f2", key: "legacy_col", name: "旧列", type: "select", options: ["A"] },
      { id: "f3", key: "calc", name: "公式", type: "text", semantic_type: "formula" },
      { id: "f4", key: "total_rel", name: "汇总", type: "text", semantic_type: "rollup" },
    ];
    const baseline = { title: "旧标题", legacy_col: "STALE_LEGACY", calc: 100, total_rel: 2 };
    const draft = { title: "新标题", legacy_col: "STALE_LEGACY", calc: 200, total_rel: 2 };
    expect(sanitizePartialRecordPatch(draft, fieldsWithComputed, undefined, baseline)).toEqual({
      title: "新标题",
    });
    // Even without baseline, formula/rollup keys are strictly stripped
    expect(
      sanitizePartialRecordPatch({ title: "新标题", calc: 99, total_rel: 5 }, fieldsWithComputed),
    ).toEqual({ title: "新标题" });

    // 2. Headless UI check: editing a table with formula + rollup + untouched legacy column,
    //    plus body-only Row-as-Page save sending `data: {}`
    const recordPatchBodies: Record<string, unknown>[] = [];
    const app = await open("../workspace/WorkspaceTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/spaces/default/members*": jsonResp([]),
        "GET */api/v1/tables?space_id=*": jsonResp([
          {
            id: "tbl-comp",
            space_id: "default",
            slug: "comp",
            name: "计算表",
            record_count: 1,
            field_count: 4,
            updated_at: "2027-01-01T10:00:00Z",
          },
        ]),
        "GET */api/v1/tables/tbl-comp": jsonResp({
          table: {
            id: "tbl-comp",
            space_id: "default",
            slug: "comp",
            name: "计算表",
            record_count: 1,
            field_count: 4,
            updated_at: "2027-01-01T10:00:00Z",
          },
          fields: [
            { id: "fc-1", key: "title", name: "标题", field_type: "text", position: 0, width_px: 200 },
            { id: "fc-2", key: "done", name: "完成", field_type: "boolean", position: 1, width_px: 90 },
            {
              id: "fc-3",
              key: "calc",
              name: "公式列",
              field_type: "text",
              position: 2,
              width_px: 120,
              options_json: { semantic_type: "formula", expression: "1 + 1" },
            },
            {
              id: "fc-4",
              key: "rel_sum",
              name: "汇总列",
              field_type: "text",
              position: 3,
              width_px: 120,
              options_json: { semantic_type: "rollup", relation_field: "title", agg: "count" },
            },
          ],
        }),
        "GET */api/v1/tables/tbl-comp/records*": jsonResp({
          records: [
            {
              id: "rc-1",
              table_id: "tbl-comp",
              data: {
                title: "带公式的记录",
                done: false,
                calc: 2,
                rel_sum: 1,
                untouched_legacy: "OLD_VAL",
              },
              body_markdown: "正文内容",
              version: 3,
              updated_at: "2027-01-01T10:00:00Z",
            },
          ],
          total: 1,
        }),
        "PATCH */api/v1/tables/tbl-comp/records/rc-1": (req) => {
          const parsed = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          recordPatchBodies.push(parsed);
          return jsonResp({
            id: "rc-1",
            table_id: "tbl-comp",
            data: {
              title: "带公式的记录",
              done: true,
              calc: 2,
              rel_sum: 1,
              untouched_legacy: "OLD_VAL",
              ...((parsed.data as Record<string, unknown>) ?? {}),
            },
            body_markdown: parsed.body_markdown ?? "正文内容",
            version: 4,
            updated_at: "2027-01-01T10:01:00Z",
          });
        },
      },
    });

    await app.press("id:harness-nav-workspace");
    await app.waitFor("id:tables-grid-view");

    // A) Single-cell inline toggle on `done` sends ONLY `{ done: true }` — zero computed or untouched keys
    await app.press("id:tables-quick-inline-btn");
    await app.waitFor("id:tables-inline-field-done");
    await app.press("id:tables-inline-field-done");
    await app.waitFor("id:tables-inline-bool-toggle");
    await app.press("id:tables-inline-bool-toggle");
    await app.waitFor("text:完成 已勾选 1/1");

    expect(recordPatchBodies.length).toBeGreaterThanOrEqual(1);
    const cellPatch = recordPatchBodies[0];
    expect(cellPatch.data).toEqual({ done: true });
    expect(cellPatch.expected_version).toBe(3);

    // B) Open Row-as-Page and press Save without changing any cells -> sends `data: {}` + `body_markdown`
    await app.press("id:tables-inline-open-sheet-btn");
    await app.waitFor("id:tables-row-save-btn");
    await app.press("id:tables-row-save-btn");

    const bodyOnlyPatch = recordPatchBodies[recordPatchBodies.length - 1];
    expect(bodyOnlyPatch.data).toEqual({});
    expect(typeof bodyOnlyPatch.body_markdown).toBe("string");
    expect(bodyOnlyPatch.expected_version).toBe(4);
  });
});
