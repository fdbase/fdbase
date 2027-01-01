/**
 * Focused unit & behavioral tests for Tables Workbench (W3, W19–W24) and Dual-Sided Files (W26):
 * - W19: Excel-grade cell focus, keyboard traversal (Tab/Shift+Tab/Enter/Arrows), IME guard, TSV copy/paste
 * - W20: Strong-typed fields (multi_select palette, date_range + reminder, member, relation links, rollup, formula)
 * - W21: Advanced AND/OR filter groups, multi-level sorting via `applyAdvancedTableQuery`, collapsible Group-By
 * - W22: Inline tail `+ New row` builder, column hide/restore, column freeze ordering
 * - W23: Row-as-Page 3-mode viewer normalization/cycling & reorderable property order
 * - W24: 5th view "Dashboard" server aggregate payload mapping & local resolution fallback
 * - W26: `FilesView` dual-sided `buildFileRefinerySummary` helper
 */
import { describe, expect, test } from "nsh/test";
import type { CanvasWidgetItem, TableField, TableRecord, TableSchema } from "../../lib/types";
import { buildFileRefinerySummary } from "../FilesView";
import { applyAdvancedTableQuery, type TableFilterGroup } from "../workspace/workspaceData";
import {
  buildAggregateRequestForWidget,
  mapAggregateResponseToPoints,
  resolveTableDashboardWidgets,
} from "./TableDashboardView";
import {
  buildFieldOptionsJson,
  evaluateFormulaExpression,
  evaluateRollupValue,
  type ExtendedFieldMeta,
  extractExtendedFieldMetaFromOptions,
  formatDateRangeValue,
  formatRelationRecordToken,
  getTagToneSpec,
  isReadOnlyFieldKind,
  parseDateRangeValue,
  parseMemberValues,
  resolveExtendedFieldIcon,
  resolveExtendedFieldKind,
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
    expect(bad.display).toBe("#ERR");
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
      group_by: "status",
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

  test("builds structured Refinery file summary from excerpt or markdown content", () => {
    const fromMd = buildFileRefinerySummary({
      name: "architecture.md",
      mimeType: "text/markdown",
      contentText: "# 架构设计\n\n## 核心模块\n\n支持零 IPC 本地桌面融合与多维表。",
    });
    expect(fromMd.source).toBe("derived");
    expect(fromMd.previewKind).toBe("markdown");
    expect(fromMd.headings.map((h) => h.text)).toEqual(["架构设计", "核心模块"]);
    expect(fromMd.summary.includes("架构设计")).toBe(true);
    expect(fromMd.lines).toBe(5);

    const fromExcerpt = buildFileRefinerySummary({
      name: "contract.pdf",
      mimeType: "application/pdf",
      excerpt: "合同总金额 120 万，付款周期 30 天。",
    });
    expect(fromExcerpt.source).toBe("excerpt");
    expect(fromExcerpt.summary).toBe("合同总金额 120 万，付款周期 30 天。");
  });
});
