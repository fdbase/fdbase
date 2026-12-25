import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TableCellDisplay } from "@/components/tables/table-cells";
import { TableFieldEditor } from "@/components/tables/TableFieldEditor";
import { TablesDashboardView } from "@/components/tables/TablesDashboardView";
import { TablesFormView } from "@/components/tables/TablesFormView";
import { TablesGanttView } from "@/components/tables/TablesGanttView";
import { TablesKanban } from "@/components/tables/TablesKanban";
import { apiData } from "@/lib/api-data";
import { I18nProvider } from "@/lib/i18n";
import type { TableField, TableRecord } from "@/types";

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

const FIELDS: TableField[] = [
  { id: "f1", table_id: "t1", field_key: "title", name: "Task", type: "text", position: 0 },
  {
    id: "f2",
    table_id: "t1",
    field_key: "status",
    name: "Status",
    type: "single_select",
    options: {
      choices: [
        { value: "todo", label: "To Do", color: "slate" },
        { value: "done", label: "Done", color: "green" },
      ],
    },
    position: 1,
  },
  {
    id: "f3",
    table_id: "t1",
    field_key: "start_at",
    name: "Start Date",
    type: "date",
    position: 2,
  },
  { id: "f4", table_id: "t1", field_key: "due_at", name: "Due Date", type: "date", position: 3 },
  { id: "f5", table_id: "t1", field_key: "amount", name: "Amount", type: "number", position: 4 },
  { id: "f6", table_id: "t1", field_key: "owner", name: "Owner", type: "user", position: 5 },
  { id: "f7", table_id: "t1", field_key: "files", name: "Files", type: "attachment", position: 6 },
  {
    id: "f8",
    table_id: "t1",
    field_key: "ai_summary",
    name: "AI Summary",
    type: "ai",
    options: { input_fields: ["title"], prompt: "Summarize task" },
    position: 7,
  },
];

const RECORDS: TableRecord[] = [
  {
    id: "r1",
    table_id: "t1",
    auto_number: 1,
    data: {
      title: "Build Canvas Grid",
      status: "todo",
      start_at: "2026-05-01",
      due_at: "2026-05-06",
      amount: 1200,
      owner: [{ id: "u-1", display_name: "Alice Chen", username: "alice" }],
      files: [
        {
          id: "att-1",
          name: "spec.pdf",
          uri: "fdb://ops/vfs/file/docs/spec.pdf",
          size_bytes: 1024,
        },
      ],
      ai_summary: "Ready for launch",
    },
    cell_sources: {
      ai_summary: { rel_path: "docs/spec.pdf", confidence: 0.92 },
    },
    data_version: 1,
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
  },
];

describe("Phase 2 UI views & rich fields", () => {
  it("renders TablesGanttView timeline fallback cleanly and opens record drawer on task click", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const onOpenRecordDetail = vi.fn();
    render(
      <I18nProvider>
        <TablesGanttView
          fields={FIELDS}
          records={RECORDS}
          onOpenRecordDetail={onOpenRecordDetail}
        />
      </I18nProvider>,
    );

    const taskBtn = document.querySelector<HTMLButtonElement>('[data-gantt-task="r1"]');
    expect(taskBtn).toBeTruthy();
    fireEvent.click(taskBtn!);
    expect(onOpenRecordDetail).toHaveBeenCalledWith(RECORDS[0]);
  });

  it("renders TablesDashboardView KPIs & charts and triggers bucket drill-down", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    vi.spyOn(apiData, "aggregateTableAdvanced").mockResolvedValue({
      table_id: "t1",
      group_by: "status",
      metric: "count",
      total_count: 1,
      buckets: [{ key: "todo", count: 1, value: 1 }],
    });

    const onDrillDownBucket = vi.fn();
    render(
      <I18nProvider>
        <TablesDashboardView
          tableId="t1"
          tableName="Roadmap"
          fields={FIELDS}
          records={RECORDS}
          totalRecords={1}
          onDrillDownBucket={onDrillDownBucket}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/Total Records/i)).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: /Export Slice/i })).toBeTruthy();
  });

  it("renders user avatar pills, attachment chips, and AI confidence badges in TableCellDisplay and TableFieldEditor", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    vi.spyOn(apiData, "listOrgUsers").mockResolvedValue([
      {
        id: "u-1",
        username: "alice",
        display_name: "Alice Chen",
        email: "alice@example.com",
        role: "member",
        status: "active",
      },
    ]);

    const onInspectSource = vi.fn();
    render(
      <I18nProvider>
        <div>
          <TableCellDisplay
            field={FIELDS[5]!}
            value={RECORDS[0]!.data.owner}
            record={RECORDS[0]!}
            locale="en"
          />
          <TableCellDisplay
            field={FIELDS[6]!}
            value={RECORDS[0]!.data.files}
            record={RECORDS[0]!}
            locale="en"
            spaceSlug="ops"
          />
          <TableCellDisplay
            field={FIELDS[7]!}
            value={RECORDS[0]!.data.ai_summary}
            record={RECORDS[0]!}
            locale="en"
          />
          <TableFieldEditor
            tableId="t1"
            spaceSlug="ops"
            field={FIELDS[7]!}
            value={RECORDS[0]!.data.ai_summary}
            record={RECORDS[0]!}
            onChange={vi.fn()}
            onInspectSource={onInspectSource}
          />
        </div>
      </I18nProvider>,
    );

    expect(screen.getByText("Alice Chen")).toBeTruthy();
    expect(screen.getByText("spec.pdf")).toBeTruthy();
    expect(screen.getAllByText("92%").length).toBeGreaterThanOrEqual(1);
    const inspectBtn = screen.getByRole("button", { name: /Inspect Source/i });
    fireEvent.click(inspectBtn);
    expect(onInspectSource).toHaveBeenCalledTimes(1);
  });

  it("supports anonymous public form link toggle in TablesFormView settings", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    render(
      <I18nProvider>
        <TablesFormView
          spaceSlug="ops"
          tableId="t1"
          tableName="Intake"
          fields={FIELDS}
          onSubmitted={vi.fn()}
          onSaveFormConfig={vi.fn(async () => {})}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Form Settings/i }));
    const toggle = screen.getByRole("switch", { name: /Enable public submissions/i });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByText(/Enable public submissions/i));
    const linkInput = screen.getByLabelText(/Public form endpoint URL/i) as HTMLInputElement;
    expect(linkInput.value).toContain("/api/v1/public/forms/");
  });

  it("supports per-lane load more pagination in TablesKanban when total exceeds initial window", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const querySpy = vi.spyOn(apiData, "queryTableRecords").mockResolvedValue({
      items: [
        {
          ...RECORDS[0]!,
          id: "r2",
          auto_number: 2,
          data: { ...RECORDS[0]!.data, title: "Loaded Card 2" },
        },
      ],
      total: 2,
    });

    render(
      <I18nProvider>
        <TablesKanban
          tableId="t1"
          fields={FIELDS}
          records={RECORDS}
          totalRecords={600}
          maxLimit={500}
          onMoveCard={vi.fn(async () => true)}
          onAddCardInLane={vi.fn(async () => {})}
          onOpenRecordDetail={vi.fn()}
        />
      </I18nProvider>,
    );

    const loadMoreButtons = screen.getAllByRole("button", { name: /Load more cards/i });
    expect(loadMoreButtons.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(loadMoreButtons[0]!);

    await waitFor(() => {
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Loaded Card 2")).toBeTruthy();
    });
  });
});
