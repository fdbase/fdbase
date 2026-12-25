import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FeishuTakeoverWizard,
  type FeishuTakeoverApiAdapter,
} from "@/components/tables/FeishuTakeoverWizard";
import { TablePluginSlotHost } from "@/components/tables/TablePluginSlotHost";
import { TablePluginSlotRegistry } from "@/components/tables/table-plugin-slots";
import { I18nProvider } from "@/lib/i18n";
import type {
  ShadowDiffReport,
  TableField,
  TableRecord,
  TakeoverCutoverResponse,
  TakeoverDiscoverResponse,
} from "@/types";

const VALID_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OFFICIAL_ENTRY = `/api/v1/ext/trusted-esm/plugin-tables-pro/${VALID_SHA}/index.mjs`;

const SAMPLE_FIELD: TableField = {
  id: "fld-1",
  table_id: "tbl-1",
  field_key: "amount",
  name: "Amount",
  type: "currency",
};

const SAMPLE_RECORD: TableRecord = {
  id: "rec-1",
  table_id: "tbl-1",
  auto_number: 1,
  data: { amount: 1250 },
  data_version: 1,
};

const DISCOVER_FIXTURE: TakeoverDiscoverResponse = {
  status: "discovered",
  source_system: "feishu",
  connector_slug: "ext-conn-feishu-bitable",
  sidecar_available: true,
  parsed_ref: {
    kind: "base",
    app_token: "bascnDemo123",
    table_id: "tblDemo456",
  },
  tables: [],
  fields: [
    {
      field_key: "customer_name",
      name: "Customer Name",
      type: "text",
      source_type: "Text",
      primary: true,
      required: true,
    },
    {
      field_key: "quote_amount",
      name: "Quote Amount",
      type: "currency",
      source_type: "Currency",
    },
  ],
  suggested_views: [
    { name: "All Records", kind: "grid", recommended: true },
    { name: "Deal Pipeline", kind: "kanban", recommended: true },
    { name: "Executive Dashboard", kind: "dashboard", recommended: false },
  ],
  estimated_rows: 120,
  shadow_stats: {
    record_count: 120,
    field_count: 2,
    source_app_token: "bascnDemo123",
    source_table_id: "tblDemo456",
  },
  discovered_at: "2026-12-25T12:00:00Z",
};

const RECONCILE_READY_FIXTURE: ShadowDiffReport = {
  table_id: "tbl-1",
  backing_mode: "external_projection",
  readiness_score: 100,
  ready_for_cutover: true,
  checked_at: "2026-12-25T12:01:00Z",
  summary: "All 4 shadow dimensions passed.",
  checks: [
    {
      dimension: "row_parity",
      status: "pass",
      score: 100,
      expected: 120,
      actual: 120,
      message: "120/120 rows matched.",
    },
    {
      dimension: "relation_integrity",
      status: "pass",
      score: 100,
      expected: 24,
      actual: 24,
      message: "Zero dangling references.",
    },
    {
      dimension: "formula_health",
      status: "pass",
      score: 100,
      expected: 120,
      actual: 120,
      message: "Zero formula errors.",
    },
    {
      dimension: "attachment_integrity",
      status: "pass",
      score: 100,
      expected: 15,
      actual: 15,
      message: "All 15 attachments stored in VFS.",
    },
  ],
};

const RECONCILE_WARN_FIXTURE: ShadowDiffReport = {
  table_id: "tbl-1",
  backing_mode: "external_projection",
  readiness_score: 75,
  ready_for_cutover: false,
  checked_at: "2026-12-25T12:01:00Z",
  summary: "1 attachment pending VFS sync.",
  checks: [
    {
      dimension: "row_parity",
      status: "pass",
      score: 100,
      expected: 120,
      actual: 120,
      message: "Row counts match.",
    },
    {
      dimension: "relation_integrity",
      status: "pass",
      score: 100,
      expected: 10,
      actual: 10,
      message: "Relations intact.",
    },
    {
      dimension: "formula_health",
      status: "pass",
      score: 100,
      expected: 120,
      actual: 120,
      message: "Formulas healthy.",
    },
    {
      dimension: "attachment_integrity",
      status: "fail",
      score: 50,
      expected: 2,
      actual: 1,
      message: "1 dangling attachment reference.",
      sample_diffs: [
        {
          record_id: "rec-99",
          field_key: "contract_pdf",
          reason: "missing fdb:// VFS URI",
        },
      ],
    },
  ],
};

const CUTOVER_FIXTURE: TakeoverCutoverResponse = {
  table_id: "tbl-1",
  status: "cutover_completed",
  already_native: false,
  backing_mode: "native_table",
  message: "Switched to native_table with zero downtime.",
  audit: {
    cutover_at: "2026-12-25T12:02:00Z",
    previous_backing_mode: "external_projection",
    previous_connector_slug: "ext-conn-feishu-bitable",
    reconcile_score: 100,
    ready_for_cutover: true,
    actor_id: "usr-admin-1",
  },
};

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("FeishuTakeoverWizard 3-step state machine", () => {
  it("completes discover -> 4D reconcile -> cutover happy path and refreshes table", async () => {
    window.localStorage.setItem("fdbase.locale", "en");
    const discover = vi.fn().mockResolvedValue(DISCOVER_FIXTURE);
    const reconcile = vi.fn().mockResolvedValue(RECONCILE_READY_FIXTURE);
    const cutover = vi.fn().mockResolvedValue(CUTOVER_FIXTURE);
    const onCompleted = vi.fn();
    const onClose = vi.fn();

    const adapter: FeishuTakeoverApiAdapter = {
      discover,
      reconcile,
      cutover,
      listConnectors: vi.fn().mockResolvedValue([]),
    };

    render(
      <I18nProvider>
        <FeishuTakeoverWizard
          open
          spaceSlug="ops"
          tableId="tbl-1"
          tableName="Trade Quotes"
          onClose={onClose}
          onCompleted={onCompleted}
          apiAdapter={adapter}
        />
      </I18nProvider>,
    );

    // Guard: empty URL & no connector shows validation error
    fireEvent.click(screen.getByRole("button", { name: /Discover Schema/i }));
    expect(
      await screen.findByText(/Enter a Feishu Bitable URL or select an existing connector/i),
    ).toBeTruthy();
    expect(discover).not.toHaveBeenCalled();

    // Step 1: Discover
    fireEvent.change(screen.getByLabelText(/Feishu Bitable \/ Wiki URL/i), {
      target: { value: "https://example.feishu.cn/base/bascnDemo123?table=tblDemo456" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Discover Schema/i }));

    await waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Customer Name")).toBeTruthy();
    expect(screen.getByText(/Deal Pipeline/i)).toBeTruthy();

    // Advance to Step 2
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    fireEvent.click(screen.getByRole("button", { name: /Run 4D Reconcile/i }));

    await waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));
    expect(reconcile).toHaveBeenCalledWith("tbl-1", {
      source_stats: DISCOVER_FIXTURE.shadow_stats,
    });
    expect(await screen.findByText(/Ready for Zero-Downtime Cutover/i)).toBeTruthy();
    expect(screen.getByText("Row Parity")).toBeTruthy();
    expect(screen.getByText("Relation Integrity")).toBeTruthy();
    expect(screen.getByText("Formula Health")).toBeTruthy();
    expect(screen.getByText("Attachment VFS Rate")).toBeTruthy();

    // Advance to Step 3 and execute cutover
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    fireEvent.click(screen.getByRole("button", { name: /Cut Over to Native Table/i }));

    await waitFor(() => expect(cutover).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Zero-Downtime Cutover Complete/i)).toBeTruthy();
    expect(screen.getByText("usr-admin-1")).toBeTruthy();

    // Finish & refresh
    fireEvent.click(screen.getByRole("button", { name: /Done & Refresh Table/i }));
    expect(onCompleted).toHaveBeenCalledWith(CUTOVER_FIXTURE);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("requires admin force confirmation + reason when reconciliation is not ready and renders expandable sample diffs", async () => {
    window.localStorage.setItem("fdbase.locale", "en");
    const cutover = vi.fn().mockResolvedValue(CUTOVER_FIXTURE);
    const adapter: FeishuTakeoverApiAdapter = {
      discover: vi.fn().mockResolvedValue(DISCOVER_FIXTURE),
      reconcile: vi.fn().mockResolvedValue(RECONCILE_WARN_FIXTURE),
      cutover,
      listConnectors: vi.fn().mockResolvedValue([]),
    };

    render(
      <I18nProvider>
        <FeishuTakeoverWizard
          open
          spaceSlug="ops"
          tableId="tbl-1"
          onClose={() => {}}
          apiAdapter={adapter}
        />
      </I18nProvider>,
    );

    fireEvent.change(screen.getByLabelText(/Feishu Bitable \/ Wiki URL/i), {
      target: { value: "https://example.feishu.cn/base/bascnDemo123?table=tblDemo456" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Discover Schema/i }));
    await screen.findByText("Customer Name");

    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    fireEvent.click(screen.getByRole("button", { name: /Run 4D Reconcile/i }));
    await screen.findByText(/Checks Need Attention/i);

    // Expand sample diffs
    const diffToggle = screen.getByText(/View sample diffs \(1\)/i);
    fireEvent.click(diffToggle);
    expect(await screen.findByText(/missing fdb:\/\/ VFS URI/i)).toBeTruthy();

    // Step 3: Cutover button disabled until force checkbox + reason provided
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    const cutoverBtn = screen.getByRole("button", {
      name: /Cut Over to Native Table/i,
    }) as HTMLButtonElement;
    expect(cutoverBtn.disabled).toBe(true);

    fireEvent.click(screen.getByText(/Admin force cutover/i));
    expect(cutoverBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/Force Cutover Reason/i), {
      target: { value: "Verified legacy PDF archived manually" },
    });
    expect(cutoverBtn.disabled).toBe(false);

    fireEvent.click(cutoverBtn);
    await waitFor(() =>
      expect(cutover).toHaveBeenCalledWith(
        "tbl-1",
        expect.objectContaining({
          force: true,
          reason: "Verified legacy PDF archived manually",
        }),
      ),
    );
  });
});

describe("TablePluginSlotHost ErrorBoundary isolation & mobile (<768px) degradation", () => {
  it("renders built-in fallback directly with zero overhead when no plugins are registered", () => {
    window.localStorage.setItem("fdbase.locale", "en");
    const reg = new TablePluginSlotRegistry("1.0.0");

    const { container } = render(
      <I18nProvider>
        <TablePluginSlotHost
          slot="table.view"
          registry={reg}
          fallback={<div data-testid="builtin-grid">Built-in Grid</div>}
        />
      </I18nProvider>,
    );

    expect(screen.getByTestId("builtin-grid")).toBeTruthy();
    expect(container.querySelector("[data-table-plugin-slot]")).toBeNull();
  });

  it("isolates plugin render crashes via ErrorBoundary without white-screening the surrounding table", () => {
    window.localStorage.setItem("fdbase.locale", "en");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const reg = new TablePluginSlotRegistry("1.0.0");

    reg.register({
      id: "broken:pivot-view",
      pluginId: "plugin-tables-pro",
      slot: "table.view",
      label: "Broken Pivot",
      renderMode: "trusted_esm",
      officialSigned: true,
      entryUrl: OFFICIAL_ENTRY,
      hostSdkRange: ">=1.0.0 <2.0.0",
      viewKind: "pivot",
      renderView() {
        throw new Error("Simulated plugin crash");
      },
    });

    render(
      <I18nProvider>
        <div data-testid="table-shell">
          <span>Surrounding Table Header</span>
          <TablePluginSlotHost
            slot="table.view"
            registry={reg}
            viewportWidth={1280}
            fallback={<div data-testid="builtin-fallback">Built-in Grid Fallback</div>}
          />
        </div>
      </I18nProvider>,
    );

    expect(screen.getByTestId("table-shell")).toBeTruthy();
    expect(screen.getByText("Surrounding Table Header")).toBeTruthy();
    expect(screen.getByText(/Broken Pivot.*failed and was isolated/i)).toBeTruthy();
    expect(screen.getByTestId("builtin-fallback")).toBeTruthy();
    expect(warnSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("automatically falls back to built-in view on <768px mobile viewports and mounts plugin on desktop", () => {
    window.localStorage.setItem("fdbase.locale", "en");
    const reg = new TablePluginSlotRegistry("1.0.0");
    const renderView = vi.fn(() => <div data-testid="desktop-plugin-view">Tables Pro Pivot</div>);

    reg.register({
      id: "tables-pro:pivot",
      pluginId: "plugin-tables-pro",
      slot: "table.view",
      label: "Pivot Matrix",
      renderMode: "trusted_esm",
      officialSigned: true,
      entryUrl: OFFICIAL_ENTRY,
      hostSdkRange: ">=1.0.0 <2.0.0",
      viewKind: "pivot",
      renderView,
    });

    const { rerender } = render(
      <I18nProvider>
        <TablePluginSlotHost
          slot="table.view"
          registry={reg}
          viewportWidth={390}
          fallback={<div data-testid="builtin-grid">Built-in Grid</div>}
        />
      </I18nProvider>,
    );

    // Mobile (<768px): plugin is skipped, built-in view & mobile notice rendered
    expect(renderView).not.toHaveBeenCalled();
    expect(screen.getByTestId("builtin-grid")).toBeTruthy();
    expect(screen.getByText(/Switched to built-in compact view on mobile/i)).toBeTruthy();

    // Desktop (>=768px): plugin mounts live
    rerender(
      <I18nProvider>
        <TablePluginSlotHost
          slot="table.view"
          registry={reg}
          viewportWidth={1280}
          fallback={<div data-testid="builtin-grid">Built-in Grid</div>}
        />
      </I18nProvider>,
    );

    expect(renderView).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("desktop-plugin-view")).toBeTruthy();
  });

  it("hot-plugs table.fieldRenderer, table.recordSidebar, and table.dataSource slots", () => {
    window.localStorage.setItem("fdbase.locale", "en");
    const reg = new TablePluginSlotRegistry("1.0.0");

    reg.register({
      id: "pro:fx-cell",
      pluginId: "plugin-tables-pro",
      slot: "table.fieldRenderer",
      label: "FX Cell",
      renderMode: "builtin",
      fieldTypes: ["currency"],
      renderCell: ({ value }) => <span data-testid="fx-cell">USD {String(value)}</span>,
    });

    reg.register({
      id: "crm:sidebar",
      pluginId: "ext-crm",
      slot: "table.recordSidebar",
      label: "CRM Sidebar",
      title: "CRM Context",
      renderMode: "tone_ir",
      toneIrKind: "crm.card",
      renderSidebar: ({ record }) => <div data-testid="crm-sidebar">Record {record.id}</div>,
    });

    reg.register({
      id: "feishu:ds",
      pluginId: "ext-conn-feishu-bitable",
      slot: "table.dataSource",
      label: "Feishu Bitable",
      provider: "feishu_bitable",
      renderMode: "builtin",
      backingMode: "external_projection",
    });

    render(
      <I18nProvider>
        <TablePluginSlotHost
          slot="table.fieldRenderer"
          query={{ fieldType: "currency" }}
          registry={reg}
          context={{ field: SAMPLE_FIELD, record: SAMPLE_RECORD, value: 1250 }}
          fallback={<span>1250</span>}
        />
        <TablePluginSlotHost
          slot="table.recordSidebar"
          registry={reg}
          context={{
            tableId: "tbl-1",
            spaceSlug: "ops",
            record: SAMPLE_RECORD,
            fields: [SAMPLE_FIELD],
          }}
        />
        <TablePluginSlotHost slot="table.dataSource" registry={reg} />
      </I18nProvider>,
    );

    expect(screen.getByTestId("fx-cell").textContent).toBe("USD 1250");
    expect(screen.getByTestId("crm-sidebar").textContent).toBe("Record rec-1");
    expect(screen.getByText("Feishu Bitable")).toBeTruthy();
    expect(screen.getByText("feishu_bitable")).toBeTruthy();
  });
});
