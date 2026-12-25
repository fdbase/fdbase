import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/api";
import { TablesView } from "@/components/TablesView";
import * as tableCellsModule from "@/components/tables/table-cells";
import { TablesGalleryView } from "@/components/tables/TablesGalleryView";
import { TablesGrid } from "@/components/tables/TablesGrid";
import { apiData, type TableQueryAdvancedInput } from "@/lib/api-data";
import { addMonths, getTodayDateKey, parseDateKey } from "@/lib/calendar-grid";
import { I18nProvider } from "@/lib/i18n";
import type { SpaceSummary, TableField, TableRecord, TableSummary, TableView } from "@/types";

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

const SAMPLE_SPACE: SpaceSummary = {
  id: "sp-1",
  slug: "ops",
  name: "Ops Space",
  kind: "department",
  description: "",
  mount_path: "/ops",
};

const SAMPLE_TABLE: TableSummary = {
  id: "tbl-1",
  space_id: "sp-1",
  slug: "deliveries",
  name: "Deliveries",
};

const SAMPLE_FIELDS: TableField[] = [
  {
    id: "fld-title",
    table_id: "tbl-1",
    field_key: "title",
    name: "Order Name",
    type: "text",
    options: {},
    position: 0,
  },
  {
    id: "fld-start",
    table_id: "tbl-1",
    field_key: "ship_date",
    name: "Ship Date",
    type: "date",
    options: {},
    position: 1,
  },
  {
    id: "fld-due",
    table_id: "tbl-1",
    field_key: "eta_date",
    name: "ETA Date",
    type: "date",
    options: {},
    position: 2,
  },
  {
    id: "fld-status",
    table_id: "tbl-1",
    field_key: "status",
    name: "Status",
    type: "single_select",
    options: {
      choices: [{ value: "active", label: "Active", color: "blue" }],
    },
    position: 3,
  },
];

const SAMPLE_VIEWS: TableView[] = [
  { id: "v-grid", table_id: "tbl-1", name: "All Orders", kind: "grid", config: {} },
  { id: "v-gal", table_id: "tbl-1", name: "Card Gallery", kind: "gallery", config: {} },
];

const SAMPLE_RECORDS: TableRecord[] = [
  {
    id: "rec-1",
    table_id: "tbl-1",
    auto_number: 1,
    data: {
      title: "Container A",
      ship_date: getTodayDateKey(),
      eta_date: getTodayDateKey(),
      status: "active",
    },
    data_version: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "rec-2",
    table_id: "tbl-1",
    auto_number: 2,
    data: {
      title: "Container B",
      ship_date: getTodayDateKey(),
      eta_date: getTodayDateKey(),
      status: "active",
    },
    data_version: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

describe("Tables Phase 0 P0 Fixes: Gallery view, Calendar range pushdown, GridCell memo", () => {
  it("renders TablesGalleryView cards, opens record detail on click, and triggers quick-add card", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const onOpenRecordDetail = vi.fn();
    const onQuickAddRow = vi.fn();

    render(
      <I18nProvider>
        <TablesGalleryView
          fields={SAMPLE_FIELDS}
          records={SAMPLE_RECORDS}
          onOpenRecordDetail={onOpenRecordDetail}
          onQuickAddRow={onQuickAddRow}
        />
      </I18nProvider>,
    );

    const card = screen.getByRole("button", { name: /Open record Container A/i });
    fireEvent.click(card);
    expect(onOpenRecordDetail).toHaveBeenCalledTimes(1);
    expect(onOpenRecordDetail).toHaveBeenCalledWith(SAMPLE_RECORDS[0]);

    const addCard = screen.getByRole("button", { name: "New Card" });
    fireEvent.click(addCard);
    expect(onQuickAddRow).toHaveBeenCalledTimes(1);
  });

  it("switches to saved gallery view without falling back to Form, and pushes calendar date range on month navigation", async () => {
    window.localStorage.setItem("fdbase-locale", "en");

    const capturedQueries: TableQueryAdvancedInput[] = [];

    vi.spyOn(api, "listTables").mockResolvedValue([SAMPLE_TABLE]);
    vi.spyOn(api, "getTable").mockResolvedValue({
      table: SAMPLE_TABLE,
      fields: SAMPLE_FIELDS,
      views: SAMPLE_VIEWS,
    });
    vi.spyOn(apiData, "listTableBatches").mockResolvedValue([]);
    vi.spyOn(apiData, "aggregateTableAdvanced").mockResolvedValue({
      total: 2,
      column_summaries: {},
    } as never);
    vi.spyOn(apiData, "queryTableRecords").mockImplementation(async (_tableId, body) => {
      capturedQueries.push(body ?? {});
      return {
        items: SAMPLE_RECORDS,
        total: SAMPLE_RECORDS.length,
        fields: SAMPLE_FIELDS,
      };
    });

    render(
      <I18nProvider>
        <TablesView
          spaces={[SAMPLE_SPACE]}
          selectedSpaceSlug="ops"
          onSelectSpace={vi.fn()}
          onOpenSourceFile={vi.fn()}
        />
      </I18nProvider>,
    );

    // Wait for initial grid load
    await waitFor(() => {
      expect(capturedQueries.length).toBeGreaterThanOrEqual(1);
    });

    // 1. Click saved gallery view tab -> must render gallery cards, NOT Form view
    const galleryTab = await screen.findByRole("tab", { name: /Card Gallery/i });
    fireEvent.click(galleryTab);

    await waitFor(() => {
      expect(screen.getByRole("list", { name: /gallery card grid/i })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Open record Container A/i })).toBeTruthy();
    });

    // 2. Switch to built-in Calendar tab -> pushes current visible 6-week date range [gte, lte]
    const queriesBeforeCalendar = capturedQueries.length;
    const calendarTab = await screen.findByRole("tab", { name: /^Calendar$/i });
    fireEvent.click(calendarTab);

    await waitFor(() => {
      expect(capturedQueries.length).toBeGreaterThan(queriesBeforeCalendar);
    });

    const firstCalQuery = capturedQueries[capturedQueries.length - 1]!;
    expect(firstCalQuery.filter_conjunction).toBe("and");
    const gte1 = firstCalQuery.filters?.find((f) => f.field === "ship_date" && f.op === "gte");
    const lte1 = firstCalQuery.filters?.find((f) => f.field === "ship_date" && f.op === "lte");
    expect(gte1?.value).toBeTruthy();
    expect(String(lte1?.value)).toContain("T23:59:59.999Z");

    // 3. Navigate to next month -> triggers new server query with shifted range & keeps month heading
    const queriesBeforeNextMonth = capturedQueries.length;
    const nextMonthBtn = await screen.findByRole("button", { name: "Next month" });
    fireEvent.click(nextMonthBtn);

    await waitFor(() => {
      expect(capturedQueries.length).toBeGreaterThan(queriesBeforeNextMonth);
    });

    const nextCalQuery = capturedQueries[capturedQueries.length - 1]!;
    const gte2 = nextCalQuery.filters?.find((f) => f.field === "ship_date" && f.op === "gte");
    const lte2 = nextCalQuery.filters?.find((f) => f.field === "ship_date" && f.op === "lte");
    expect(gte2?.value).not.toBe(gte1?.value);
    expect(lte2?.value).not.toBe(lte1?.value);

    // Verify calendar stayed on next month and did NOT unmount-reset back to current month
    const today = parseDateKey(getTodayDateKey())!;
    const expectedNext = addMonths(today.year, today.month, 1);
    const heading = screen.getByRole("heading", { level: 2 });
    expect(heading.textContent).toContain(String(expectedNext.year));
  });

  it("memoizes TablesGridCell so moving focus only re-renders the 2 affected cells instead of the entire viewport", async () => {
    window.localStorage.setItem("fdbase-locale", "en");

    const fields: TableField[] = [
      { id: "f1", table_id: "t1", field_key: "c1", name: "Col 1", type: "text", position: 0 },
      { id: "f2", table_id: "t1", field_key: "c2", name: "Col 2", type: "text", position: 1 },
      { id: "f3", table_id: "t1", field_key: "c3", name: "Col 3", type: "text", position: 2 },
      { id: "f4", table_id: "t1", field_key: "c4", name: "Col 4", type: "text", position: 3 },
    ];
    const records: TableRecord[] = Array.from({ length: 6 }, (_, i) => ({
      id: `r-${i}`,
      table_id: "t1",
      auto_number: i + 1,
      data: { c1: `A${i}`, c2: `B${i}`, c3: `C${i}`, c4: `D${i}` },
      data_version: 1,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    }));

    const displaySpy = vi.spyOn(tableCellsModule, "TableCellDisplay");

    render(
      <I18nProvider>
        <TablesGrid
          fields={fields}
          records={records}
          anomalyFilter="all"
          sortState={null}
          selectedRowIds={new Set()}
          savingCellKey={null}
          onChangeSort={vi.fn()}
          onToggleSelectRow={vi.fn()}
          onToggleSelectAll={vi.fn()}
          onCommitCell={vi.fn(async () => true)}
          onToggleCheckbox={vi.fn(async () => {})}
          onOpenRecordDetail={vi.fn()}
          onOpenSourceInspector={vi.fn()}
          onOpenDiffSheetForException={vi.fn()}
          onEditField={vi.fn()}
          onDeleteField={vi.fn()}
          onResetAnomalyFilter={vi.fn()}
          onQuickAddRow={vi.fn()}
        />
      </I18nProvider>,
    );

    // Wait for initial mount (6 rows * 4 cols = 24 cells)
    const cell00 = document.querySelector<HTMLElement>('[data-grid-cell="0:0"]');
    const cell01 = document.querySelector<HTMLElement>('[data-grid-cell="0:1"]');
    expect(cell00).toBeTruthy();
    expect(cell01).toBeTruthy();

    // Focus cell 0:0 first
    fireEvent.click(cell00!);
    displaySpy.mockClear();

    // Move focus from 0:0 -> 0:1: ONLY cell 0:0 (blur) and cell 0:1 (focus) may re-render
    fireEvent.click(cell01!);
    expect(displaySpy.mock.calls.length).toBeLessThanOrEqual(2);

    // Move focus via ArrowDown from 0:1 -> 1:1: again ONLY 2 cells re-render (not 24)
    displaySpy.mockClear();
    fireEvent.keyDown(cell01!, { key: "ArrowDown" });
    expect(displaySpy.mock.calls.length).toBeLessThanOrEqual(2);
  });
});
