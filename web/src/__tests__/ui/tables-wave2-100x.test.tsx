import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, ApprovalRequiredError, api, isApprovalRequiredError } from "@/api";
import { TablesView } from "@/components/TablesView";
import { AiFieldPreview } from "@/components/tables/TableRichFieldEditors";
import { TablesAiSelectionBar } from "@/components/tables/TablesAiSelectionBar";
import { TablesHybridSearchBar } from "@/components/tables/TablesHybridSearchBar";
import { TablesPresenceOverlay } from "@/components/tables/TablesPresenceOverlay";
import { resolveAiSelectionTargets } from "@/components/tables/table-ai-fill-utils";
import { resolveCollaboratorColor } from "@/components/tables/table-realtime-utils";
import { apiData } from "@/lib/api-data";
import { I18nProvider } from "@/lib/i18n";
import type { SpaceSummary, TableField, TableRecord, TableSummary, TableView } from "@/types";

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

const SPACE: SpaceSummary = {
  id: "sp-w2",
  slug: "ops",
  name: "Ops Space",
  kind: "department",
  description: "",
  mount_path: "/ops",
};

const TABLE: TableSummary = {
  id: "tbl-w2",
  space_id: "sp-w2",
  slug: "contracts",
  name: "Contracts",
  approval_lock_fields: ["ai_summary"],
};

const FIELDS: TableField[] = [
  { id: "f1", table_id: "tbl-w2", field_key: "title", name: "Contract", type: "text", position: 0 },
  {
    id: "f2",
    table_id: "tbl-w2",
    field_key: "ai_summary",
    name: "AI Summary",
    type: "ai",
    options: { input_fields: ["title"], prompt: "Summarize contract risk" },
    position: 1,
  },
];

const VIEWS: TableView[] = [
  { id: "v-grid", table_id: "tbl-w2", name: "Grid", kind: "grid", config: {} },
];

const RECORDS: TableRecord[] = [
  {
    id: "rec-1",
    table_id: "tbl-w2",
    auto_number: 1,
    data: { title: "Supply Agreement Alpha", ai_summary: "Initial summary" },
    cell_sources: {
      ai_summary: {
        source_type: "ai_column",
        model: "gemini-2.5-flash",
        confidence: 0.94,
        citations: [{ field_key: "title", quote: "Supply Agreement Alpha", title: "Contract" }],
      },
    },
    data_version: 2,
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
  },
  {
    id: "rec-2",
    table_id: "tbl-w2",
    auto_number: 2,
    data: { title: "Logistics Contract Beta", ai_summary: "" },
    data_version: 1,
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
  },
];

describe("Wave 2 100x UI: AI Columns, Selection Bar, Provenance, Presence Overlay & Hybrid Search", () => {
  it("renders AiFieldPreview provenance chips (model, confidence, citations) and runs single-cell recalc", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const onRunAiCell = vi.fn();

    render(
      <I18nProvider>
        <AiFieldPreview
          field={FIELDS[1]!}
          value={RECORDS[0]!.data.ai_summary}
          record={RECORDS[0]!}
          onRunAiCell={onRunAiCell}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("gemini-2.5-flash")).toBeTruthy();
    expect(screen.getByText("94%")).toBeTruthy();
    expect(screen.getByText("1 citation(s)")).toBeTruthy();
    expect(screen.getByText("Contract")).toBeTruthy();

    const recalcBtn = screen.getByRole("button", { name: /AI Recalculate/i });
    fireEvent.click(recalcBtn);
    expect(onRunAiCell).toHaveBeenCalledTimes(1);
  });

  it("supports 1-click AI fill and custom prompt override in TablesAiSelectionBar", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const onRunSelection = vi.fn().mockResolvedValue(undefined);
    const resolution = resolveAiSelectionTargets({
      fields: FIELDS,
      records: RECORDS,
      selectionRange: { startRow: 0, endRow: 1, startCol: 1, endCol: 1 },
    });

    render(
      <I18nProvider>
        <TablesAiSelectionBar
          resolution={resolution}
          runningCount={0}
          onRunSelection={onRunSelection}
          onDismiss={vi.fn()}
        />
      </I18nProvider>,
    );

    // 1-click fill
    fireEvent.click(screen.getByRole("button", { name: /AI Fill \(2\)/i }));
    await waitFor(() => {
      expect(onRunSelection).toHaveBeenCalledWith(["rec-1", "rec-2"], ["ai_summary"], undefined);
    });

    // Prompt override
    fireEvent.click(screen.getByRole("button", { name: /^Prompt$/i }));
    const promptInput = screen.getByPlaceholderText(/Optional prompt override/i);
    fireEvent.change(promptInput, { target: { value: "Flag payment risk in 1 sentence" } });
    fireEvent.click(screen.getByRole("button", { name: /Run with Prompt/i }));
    await waitFor(() => {
      expect(onRunSelection).toHaveBeenLastCalledWith(
        ["rec-1", "rec-2"],
        ["ai_summary"],
        "Flag payment risk in 1 sentence",
      );
    });
  });

  it("renders Feishu/Figma colored collaborator cursors with name & editing tag in TablesPresenceOverlay", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const color = resolveCollaboratorColor("user-alice");

    render(
      <I18nProvider>
        <TablesPresenceOverlay
          boxes={[
            {
              actorId: "user-alice",
              displayName: "Alice Chen",
              editing: true,
              recordId: "rec-1",
              fieldKey: "title",
              left: 110,
              top: 52,
              width: 184,
              height: 48,
              color,
              labelBelow: true,
            },
          ]}
        />
      </I18nProvider>,
    );

    expect(screen.getByTestId("vtable-presence-overlay")).toBeTruthy();
    expect(screen.getByText("Alice Chen")).toBeTruthy();
    expect(screen.getByText(/editing/i)).toBeTruthy();
  });

  it("renders hybrid search relevance badges & snippets in TablesHybridSearchBar and opens clicked record", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const onSelectHitRecord = vi.fn();

    render(
      <I18nProvider>
        <TablesHybridSearchBar
          query="Supply"
          total={1}
          hits={[
            {
              record_id: "rec-1",
              table_id: "tbl-w2",
              space_id: "sp-w2",
              table_name: "Contracts",
              table_slug: "contracts",
              auto_number: 1,
              data: { title: "Supply Agreement Alpha" },
              updated_at: "2026-05-01T00:00:00Z",
              score: 0.94,
              match_snippet: "Supply Agreement Alpha",
              match_kind: "hybrid_vector",
            },
          ]}
          onSelectHitRecord={onSelectHitRecord}
        />
      </I18nProvider>,
    );

    expect(screen.getByText(/Hybrid search matched 1 record/i)).toBeTruthy();
    expect(screen.getByText("94%")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Supply Agreement Alpha/i }));
    expect(onSelectHitRecord).toHaveBeenCalledWith("rec-1");
  });

  it("routes HTTP 202 APPROVAL_REQUIRED on AI cell fill to the Wave 1 approval banner without polluting local rows", async () => {
    window.localStorage.setItem("fdbase-locale", "en");

    vi.spyOn(api, "listTables").mockResolvedValue([TABLE]);
    vi.spyOn(api, "getTable").mockResolvedValue({
      table: TABLE,
      fields: FIELDS,
      views: VIEWS,
    });
    vi.spyOn(apiData, "listTableBatches").mockResolvedValue([]);
    vi.spyOn(apiData, "queryTableRecords").mockResolvedValue({
      items: RECORDS,
      total: RECORDS.length,
      fields: FIELDS,
    });
    vi.spyOn(apiData, "searchTableRecords").mockResolvedValue({
      items: [],
      total: 0,
    });
    const fillSpy = vi.spyOn(apiData, "fillTableAiColumn").mockRejectedValue(
      new ApprovalRequiredError({
        code: "APPROVAL_REQUIRED",
        status: "approval_required",
        approval_id: "appr-777",
        batch_id: "batch-777",
        locked_fields: ["ai_summary"],
        message: "Approval required for ai_summary",
      }),
    );

    render(
      <I18nProvider>
        <TablesView
          spaces={[SPACE]}
          selectedSpaceSlug="ops"
          onSelectSpace={vi.fn()}
          onOpenSourceFile={vi.fn()}
        />
      </I18nProvider>,
    );

    // Wait for records to render in classic grid fallback (generous timeout for busy CI runners)
    await screen.findByText("Initial summary", undefined, { timeout: 4000 });

    // Click single-cell AI recalculate button on row #1
    const recalcBtn = screen.getByRole("button", { name: /AI Recalculate AI Summary #1/i });
    fireEvent.click(recalcBtn);

    await waitFor(() => {
      expect(fillSpy).toHaveBeenCalledWith("tbl-w2", {
        mode: "selection",
        record_ids: ["rec-1"],
        field_keys: ["ai_summary"],
      });
    });

    // Wave 1 Approval banner surfaces with appr-777, and local row value stays untouched ("Initial summary")
    expect(await screen.findByText(/Approval #appr-777/i)).toBeTruthy();
    expect(screen.getByText("Initial summary")).toBeTruthy();
  });

  it("verifies Wave 2 apiData endpoints (records:mget, records:search, provenance, ai/fill 200/202/503)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/records:mget")) {
        return new Response(JSON.stringify({ items: [RECORDS[0]], missing_ids: ["rec-gone"] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/records:search")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                record_id: "rec-1",
                table_id: "tbl-w2",
                space_id: "sp-w2",
                table_name: "Contracts",
                table_slug: "contracts",
                auto_number: 1,
                data: RECORDS[0]!.data,
                updated_at: "2026-05-01T00:00:00Z",
                score: 0.94,
                match_snippet: "Supply Agreement Alpha",
                match_kind: "hybrid_vector",
              },
            ],
            total: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/provenance")) {
        return new Response(
          JSON.stringify({
            table_id: "tbl-w2",
            record_id: "rec-1",
            cells: RECORDS[0]!.cell_sources,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/ai/fill")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { mode?: string };
        if (body.mode === "all") {
          return new Response(
            JSON.stringify({
              code: "APPROVAL_REQUIRED",
              status: "approval_required",
              approval_id: "appr-202",
              batch_id: "batch-202",
              locked_fields: ["ai_summary"],
              message: "Approval required",
            }),
            { status: 202, headers: { "Content-Type": "application/json" } },
          );
        }
        if (body.mode === "empty_only") {
          return new Response(
            JSON.stringify({ code: "AI_PROVIDER_NOT_CONFIGURED", message: "No model" }),
            { status: 503, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            status: "applied",
            mode: "selection",
            updated_count: 1,
            skipped_count: 0,
            failed_count: 0,
            results: [{ record_id: "rec-2", field_key: "ai_summary", value: "Generated" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });

    const mget = await apiData.mgetTableRecords("tbl-w2", ["rec-1", "rec-gone"]);
    expect(mget.items).toHaveLength(1);
    expect(mget.missing_ids).toEqual(["rec-gone"]);

    const search = await apiData.searchTableRecords("tbl-w2", { query: "Supply", limit: 20 });
    expect(search.total).toBe(1);
    expect(search.items[0]?.match_kind).toBe("hybrid_vector");

    const prov = await apiData.getTableRecordProvenance("tbl-w2", "rec-1");
    expect(prov.cells?.ai_summary?.model).toBe("gemini-2.5-flash");

    const applied = await apiData.fillTableAiColumn("tbl-w2", {
      mode: "selection",
      record_ids: ["rec-2"],
      field_keys: ["ai_summary"],
    });
    expect(applied.status).toBe("applied");

    await expect(
      apiData.fillTableAiColumn("tbl-w2", { mode: "all", field_keys: ["ai_summary"] }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        isApprovalRequiredError(err) &&
        err instanceof ApprovalRequiredError &&
        err.approvalId === "appr-202"
      );
    });

    await expect(
      apiData.fillTableAiColumn("tbl-w2", { mode: "empty_only", field_keys: ["ai_summary"] }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ApiError && err.status === 503 && err.code === "AI_PROVIDER_NOT_CONFIGURED"
      );
    });

    expect(fetchSpy).toHaveBeenCalled();
  });
});
