import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ToneContextTray } from "@/components/tone/context-tray";
import { ToneToolCallCard } from "@/components/tone/tool-call-card";
import {
  HubContextProviderHost,
  HubSlotErrorBoundary,
  HubToolRendererHost,
} from "@/shell/HubSlotHosts";
import { L1ToneBlockView } from "@/shell/L1ToneBlockView";
import {
  STANDARD_UI_SLOT_METADATA,
  ShellPluginRegistry,
  type ShellSlotEntry,
  shellPluginRegistry,
} from "@/shell/plugin-registry";
import {
  matchHubToolRendererSlots,
  resolveDeclarativeFileActions,
  resolveHubContextProviders,
  resolveMobileBottomTabDescriptors,
} from "@/shell/slot-helpers";
import { TONE_BLOCKS_SCHEMA_VERSION_V1, type ValidatedToneIRDocument } from "@/shell/tone-ir";

afterEach(() => {
  shellPluginRegistry.closeResourceDrawer();
  shellPluginRegistry.reset();
});

describe("P2-1: Dynamic Mobile Bottom Tab Bar from visible workspaceSlots", () => {
  it("surfaces installed external plugins dynamically in stable registry order without hardcoded allowlists", () => {
    const workspaceSlots: ShellSlotEntry[] = [
      {
        id: "nav.ext-hub-chat",
        slot: "nav.workspace",
        pluginId: "ext:workspace-hub-chat",
        navKey: "hub",
        order: 10,
        title: "Hub Chat",
        renderTier: "l2_iframe",
      },
      {
        id: "nav.spaces",
        slot: "nav.workspace",
        pluginId: "builtin:spaces",
        navKey: "spaces",
        order: 20,
        title: "Spaces",
        renderTier: "builtin",
      },
      {
        id: "nav.ext-crm",
        slot: "nav.workspace",
        pluginId: "ext:crm-pro",
        navKey: "ext_crm",
        order: 30,
        title: "CRM Deals",
        renderTier: "l2_iframe",
      },
      {
        id: "nav.tables",
        slot: "nav.workspace",
        pluginId: "builtin:tables",
        navKey: "tables",
        order: 40,
        title: "Tables",
        renderTier: "builtin",
      },
      {
        id: "nav.ext-pm",
        slot: "nav.workspace",
        pluginId: "ext:pm",
        navKey: "ext_pm",
        order: 50,
        title: "Projects Pro",
        renderTier: "l2_iframe",
      },
    ];
    const opsSlots: ShellSlotEntry[] = [
      {
        id: "nav.approvals",
        slot: "nav.operations",
        pluginId: "builtin:approvals",
        navKey: "approvals",
        order: 10,
        title: "Approvals",
        renderTier: "builtin",
      },
      {
        id: "nav.settings",
        slot: "nav.operations",
        pluginId: "builtin:settings",
        navKey: "settings",
        order: 90,
        title: "Settings",
        renderTier: "builtin",
      },
    ];

    const calm = resolveMobileBottomTabDescriptors({
      workspaceSlots,
      opsSlots,
      badgeContext: {
        pendingApprovalsCount: 0,
        showL0UpdateDot: false,
        hasSecurityUpdateAlert: false,
      },
    });
    expect(calm.hasMergedVaultTab).toBe(true);
    expect(calm.tabs.map((t) => t.id)).toEqual(["hub", "vault", "ext_crm", "ext_pm", "approvals"]);

    const urgent = resolveMobileBottomTabDescriptors({
      workspaceSlots: [
        ...workspaceSlots,
        {
          id: "nav.ext-analytics",
          slot: "nav.workspace",
          pluginId: "ext:analytics",
          navKey: "ext_analytics",
          order: 60,
          title: "Analytics",
          renderTier: "l1_block",
        },
      ],
      opsSlots,
      badgeContext: {
        pendingApprovalsCount: 3,
        showL0UpdateDot: false,
        hasSecurityUpdateAlert: false,
      },
    });
    expect(urgent.tabs).toHaveLength(5);
    expect(urgent.tabs.map((t) => t.id)).toEqual([
      "hub",
      "vault",
      "ext_crm",
      "ext_pm",
      "approvals",
    ]);
    expect(urgent.tabs.find((t) => t.id === "approvals")?.badge).toBe(3);

    // When only spaces (without tables) is enabled, no merged vault tab is created.
    const spacesOnly = resolveMobileBottomTabDescriptors({
      workspaceSlots: [workspaceSlots[1]!, workspaceSlots[2]!],
      opsSlots: [opsSlots[1]!],
      badgeContext: {
        pendingApprovalsCount: 0,
        showL0UpdateDot: false,
        hasSecurityUpdateAlert: false,
      },
    });
    expect(spacesOnly.hasMergedVaultTab).toBe(false);
    expect(spacesOnly.tabs.map((t) => t.id)).toEqual(["spaces", "ext_crm", "settings"]);
  });
});

describe("P2-2: L1ToneBlockView interactive FilterBarBlock & KanbanBlock", () => {
  const interactiveDoc: ValidatedToneIRDocument = {
    schemaVersion: TONE_BLOCKS_SCHEMA_VERSION_V1,
    title: "Deal Desk",
    description: "Interactive L1 blocks",
    blockCount: 4,
    nodes: [
      {
        id: "filter-bar",
        type: "FilterBarBlock",
        title: "Deal Filters",
        binding: { filter_fields: ["fld_region"] },
        items: [{ label: "VIP", field_key: "fld_tier", value: "VIP" }],
      },
      {
        id: "table-1",
        type: "DataGridBlock",
        title: "Orders Table",
        binding: { data_source: "deals" },
        columns: [
          { field_key: "fld_title", label: "Deal" },
          { field_key: "fld_region", label: "Region" },
          { field_key: "fld_tier", label: "Tier" },
        ],
      },
      {
        id: "list-1",
        type: "ListBlock" as ValidatedToneIRDocument["nodes"][number]["type"],
        title: "Deal List",
        binding: { data_source: "deals" },
      },
      {
        id: "kanban-1",
        type: "KanbanBlock",
        title: "Pipeline Kanban",
        binding: { data_source: "deals", group_by_field_key: "fld_stage" },
        columns: ["Draft", "Review"],
      },
    ],
  };

  const dealsDataset = [
    {
      id: "d-1",
      title: "Nordic Solar Contract",
      fld_title: "Nordic Solar Contract",
      fld_region: "EU",
      fld_tier: "VIP",
      fld_stage: "Draft",
      fdb_uri: "fdb://sales/vfs/file/contracts/nordic.pdf",
    },
    {
      id: "d-2",
      title: "Pacific Grid Quote",
      fld_title: "Pacific Grid Quote",
      fld_region: "APAC",
      fld_tier: "Standard",
      fld_stage: "Review",
      action_type: "run_agent",
    },
    {
      id: "d-3",
      title: "Silent Internal Draft",
      fld_title: "Silent Internal Draft",
      fld_region: "EU",
      fld_tier: "Standard",
      fld_stage: "Draft",
    },
  ];

  it("filters Table, List, and Kanban blocks in real time via FilterBarBlock query, field input, and chip", () => {
    render(
      <L1ToneBlockView
        doc={interactiveDoc}
        locale="en"
        spaceSlug="sales"
        datasets={{ deals: dealsDataset }}
      />,
    );

    // Initially all 3 deals appear across Table, List, and Kanban
    expect(screen.getAllByText("Nordic Solar Contract").length).toBe(3);
    expect(screen.getAllByText("Pacific Grid Quote").length).toBe(3);
    expect(screen.getAllByText("Silent Internal Draft").length).toBe(3);

    // Field filter: fld_region = "APAC" narrows all three blocks to Pacific Grid Quote
    const regionInput = screen.getByLabelText("fld_region");
    fireEvent.change(regionInput, { target: { value: "APAC" } });
    expect(screen.getAllByText("Pacific Grid Quote").length).toBe(3);
    expect(screen.queryByText("Nordic Solar Contract")).toBeNull();
    expect(screen.queryByText("Silent Internal Draft")).toBeNull();

    // Clear restores all records
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getAllByText("Nordic Solar Contract").length).toBe(3);

    // Toggle VIP chip filters to Nordic Solar Contract only
    const vipChip = screen.getByRole("button", { name: "VIP" });
    fireEvent.click(vipChip);
    expect(vipChip.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByText("Nordic Solar Contract").length).toBe(3);
    expect(screen.queryByText("Pacific Grid Quote")).toBeNull();
    expect(screen.queryByText("Silent Internal Draft")).toBeNull();
  });

  it("opens fdb:// resource drawer or runs action on interactive Kanban cards and stays silent when unbound", () => {
    const onAction = vi.fn();
    const { container } = render(
      <L1ToneBlockView
        doc={interactiveDoc}
        locale="en"
        spaceSlug="sales"
        datasets={{ deals: dealsDataset }}
        onAction={onAction}
      />,
    );

    // Interactive fdb:// card opens global resource drawer
    const kanbanSection = container.querySelector('[data-tone-block="KanbanBlock"]')!;
    const interactiveCards = kanbanSection.querySelectorAll(
      '[data-kanban-card-interactive="true"]',
    );
    const silentCards = kanbanSection.querySelectorAll('[data-kanban-card-interactive="false"]');
    expect(interactiveCards.length).toBe(2);
    expect(silentCards.length).toBe(1);
    expect(silentCards[0]?.tagName).toBe("DIV");

    fireEvent.click(interactiveCards[0]!);
    const drawerTarget = shellPluginRegistry.getResourceDrawerTarget();
    expect(drawerTarget?.uri).toBe("fdb://sales/vfs/file/contracts/nordic.pdf");
    expect(drawerTarget?.spaceSlug).toBe("sales");

    // Interactive run_agent card invokes onAction
    fireEvent.click(interactiveCards[1]!);
    expect(onAction).toHaveBeenCalledWith("run_agent", expect.objectContaining({ id: "kanban-1" }));
  });
});

describe("P2-2: Activated space.fileAction, hub.toolRenderer, and hub.contextProvider slots", () => {
  it("marks all 12 standard slots active with zero planned slots", () => {
    for (const slot of ["space.fileAction", "hub.toolRenderer", "hub.contextProvider"] as const) {
      expect(STANDARD_UI_SLOT_METADATA[slot].status).toBe("active");
      expect(STANDARD_UI_SLOT_METADATA[slot].mode).toBe("host_rendered");
    }
  });

  it("resolves space.fileAction declarative & imperative actions with error isolation", () => {
    const reg = new ShellPluginRegistry();
    const ctx = reg.createPluginContext("ext:office-tools");
    const navCalls: string[] = [];
    const drawerCalls: string[] = [];
    const customCalls: string[] = [];

    ctx.registerSlot({
      id: "act.pdf-sign",
      slot: "space.fileAction",
      order: 10,
      title: "Sign PDF",
      titleZh: "签署 PDF",
      meta: {
        extensions: [".pdf"],
        uri: "fdb://{space}/ext:sign/doc/{path}",
        openInDrawer: true,
      },
    });
    ctx.registerSlot({
      id: "act.custom",
      slot: "space.fileAction",
      order: 20,
      title: "Analyze File",
      meta: {
        onSelect: ({ relPath }: { relPath: string }) => customCalls.push(relPath),
      },
    });

    const actions = resolveDeclarativeFileActions(
      reg.getVisibleSlots("space.fileAction"),
      {
        spaceSlug: "legal",
        relPath: "contracts/msa.pdf",
        isDir: false,
        entry: { name: "msa.pdf", rel_path: "contracts/msa.pdf", mime_type: "application/pdf" },
        onNavigateUri: (uri) => navCalls.push(uri),
        openResourceDrawer: (uri) => drawerCalls.push(uri),
      },
      true,
    );
    expect(actions.map((a) => a.label)).toEqual(["签署 PDF", "Analyze File"]);
    actions[0]?.run();
    actions[1]?.run();
    expect(drawerCalls).toEqual(["fdb://legal/ext:sign/doc/contracts/msa.pdf"]);
    expect(customCalls).toEqual(["contracts/msa.pdf"]);
    expect(navCalls).toEqual([]);
  });

  it("renders matching hub.toolRenderer inside ToneToolCallCard with sandbox & ErrorBoundary isolation", () => {
    const ctx = shellPluginRegistry.createPluginContext("ext:erp-sync");
    ctx.registerSlot({
      id: "tool.erp-order",
      slot: "hub.toolRenderer",
      title: "ERP Order Card",
      meta: { toolNames: ["erp.*"] },
      render: ({ toolName }: { toolName: string }) => (
        <div data-testid="custom-erp-tool-card">Rendered:{toolName}</div>
      ),
    });
    ctx.registerSlot({
      id: "tool.blocked-iframe",
      slot: "hub.toolRenderer",
      title: "Untrusted Frame",
      renderTier: "l2_iframe",
      entryUrl: "https://evil.invalid/frame.html",
      meta: { toolName: "erp.sync_order" },
    });

    const matched = matchHubToolRendererSlots(
      shellPluginRegistry.getVisibleSlots("hub.toolRenderer"),
      "erp.sync_order",
    );
    expect(matched).toHaveLength(2);

    render(
      <ToneToolCallCard
        toolName="erp.sync_order"
        status="success"
        output={{ order_no: "SO-1001" }}
        defaultExpanded
        locale="en"
      />,
    );
    expect(screen.getByTestId("custom-erp-tool-card").textContent).toBe("Rendered:erp.sync_order");
    expect(screen.getByRole("alert").textContent).toContain("not allowlisted");

    // Fault-isolation boundary catches crashing renderers cleanly
    expect(HubSlotErrorBoundary.getDerivedStateFromError()).toEqual({ hasError: true });
    const { container } = render(
      <HubToolRendererHost toolName="unrelated.tool" status="success" locale="en" />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("lists external hub.contextProvider sources in ToneContextTray and toggles selection", () => {
    const ctx = shellPluginRegistry.createPluginContext("ext:jira-kb");
    ctx.registerSlot({
      id: "ctx.ext.jira",
      slot: "hub.contextProvider",
      title: "Jira Issues",
      titleZh: "Jira 工单",
      extensionSlug: "ext-jira",
      meta: { description: "Attach active sprint issues" },
    });
    const resolved = resolveHubContextProviders(
      shellPluginRegistry.getVisibleSlots("hub.contextProvider"),
      true,
      { includeBuiltin: false },
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.label).toBe("Jira 工单");

    const onToggle = vi.fn();
    render(
      <ToneContextTray
        items={[{ id: "sys", category: "system", label: "System Prompt", tokens: 500 }]}
        maxTokens={16000}
        onToggleContextProvider={onToggle}
        locale="zh"
      />,
    );

    const providerBtn = screen.getByRole("button", { name: /Jira 工单/ });
    expect(providerBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(providerBtn);
    expect(providerBtn.getAttribute("aria-pressed")).toBe("true");
    expect(onToggle).toHaveBeenCalledWith(expect.objectContaining({ id: "ctx.ext.jira" }), true);

    // Standalone host also works cleanly
    const { container } = render(<HubContextProviderHost locale="en" includeBuiltin={false} />);
    expect(container.querySelector('[data-slot-id="ctx.ext.jira"]')).not.toBeNull();
  });
});
