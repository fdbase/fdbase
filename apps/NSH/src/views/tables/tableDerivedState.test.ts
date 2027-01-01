/**
 * Unit tests for `createTableCanvasState` & `createTableDerivedState` (Slice 5).
 */
import { signal } from "nsh";
import { describe, expect, test } from "nsh/test";
import type { TableRecord, TableSchema } from "../../lib/types";
import type { PageChromeMeta } from "../workspace/chrome/WorkspacePageChrome";
import { createTableCanvasState } from "./tableCanvasState";
import { createTableDerivedState } from "./tableDerivedState";

const TABLE_A: TableSchema = {
  id: "tbl-a",
  space_id: "sp-1",
  name: "Tasks",
  fields: [
    { id: "f1", key: "title", name: "Title", type: "text" },
    { id: "f2", key: "status", name: "Status", type: "select", options: ["Todo", "Done"] },
    { id: "f3", key: "points", name: "Points", type: "number" },
  ],
  views: [],
  updated_at: "2026-01-01T00:00:00Z",
};

const TABLE_B: TableSchema = {
  id: "tbl-b",
  space_id: "sp-1",
  name: "Projects",
  fields: [{ id: "fb1", key: "name", name: "Name", type: "text" }],
  views: [],
  updated_at: "2026-01-01T00:00:00Z",
};

const SAMPLE_RECORDS: TableRecord[] = [
  {
    id: "r1",
    table_id: "tbl-a",
    cells: { title: "Alpha", status: "Done", points: 5 },
    version: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "r2",
    table_id: "tbl-a",
    cells: { title: "Beta", status: "Todo", points: 10 },
    version: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

describe("TableCanvas derived state projections (Slice 5)", () => {
  test("computes active/sibling tables, reactive chrome overrides, filters, sorts, and frozen/hidden columns", () => {
    const state = createTableCanvasState();
    const externalMeta = signal<PageChromeMeta | null>(null);
    const derived = createTableDerivedState(state, {
      getNodeMeta: () => externalMeta(),
      getExternalBreadcrumbs: () => null,
    });

    try {
      state.tables.set([TABLE_A, TABLE_B]);
      state.activeTableId.set("tbl-a");
      state.records.set(SAMPLE_RECORDS);
      state.recordsTotal.set(5);

      expect(derived.activeTable()?.id).toBe("tbl-a");
      expect(derived.siblingTables().map((t) => t.id)).toEqual(["tbl-b"]);
      expect(derived.hasMoreRecords()).toBe(true);

      // Local fallback chrome vs reactive external nodeMeta override
      state.localIcon.set("icon:grid");
      state.localIsPinned.set(false);
      expect(derived.effectiveIcon()).toBe("icon:grid");
      expect(derived.effectiveIsPinned()).toBe(false);

      externalMeta.set({ icon: "icon:star", isPinned: true });
      expect(derived.effectiveIcon()).toBe("icon:star");
      expect(derived.effectiveIsPinned()).toBe(true);

      // Hidden + frozen column order
      state.hiddenColumnKeys.set(["status"]);
      state.frozenColumnKeys.set(["points"]);
      expect(derived.visibleFields().map((f) => f.key)).toEqual(["points", "title"]);
      expect(derived.dataTableColumns().map((c) => c.key)).toEqual(["points", "title"]);

      // Legacy filter + sort fallback
      state.filterFieldKey.set("status");
      state.filterValueCommitted.set("Todo");
      expect(derived.visibleRecords().map((r) => r.id)).toEqual(["r2"]);

      state.filterFieldKey.set("__all__");
      state.filterValueCommitted.set("");
      state.tableSort.set({ key: "points", direction: "descending" });
      expect(derived.effectiveSorts()).toEqual([{ field: "points", dir: "desc" }]);
      expect(derived.visibleRecords().map((r) => r.id)).toEqual(["r2", "r1"]);
      expect(derived.dataTableRows()[0]?.title).toBe("Beta");
    } finally {
      state.rowEditorSession.dispose();
    }
  });
});
