import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";

import {
  STANDARD_UI_SLOT_METADATA,
  STANDARD_UI_SLOTS,
  ShellPluginRegistry,
  type ShellSlotKind,
} from "../shell/plugin-registry.ts";
import {
  matchesFileBadgeSlot,
  resolveCommandProviderEntries,
  resolveDeclarativeFileBadge,
  resolveLocalizedSlotTitle,
} from "../shell/slot-helpers.ts";
import { TONE_BLOCKS_SCHEMA_VERSION_V1 } from "../shell/tone-ir.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const SRC_DIR = path.join(WEB_ROOT, "src");

describe("Wave 1H: STANDARD_UI_SLOT_METADATA parity & honest lifecycle inventory", () => {
  it("maps every single one of the 12 STANDARD_UI_SLOTS with accurate active/capability/planned status", () => {
    const metadataKeys = Object.keys(STANDARD_UI_SLOT_METADATA).sort();
    const standardKeys = [...STANDARD_UI_SLOTS].sort();
    assert.deepEqual(metadataKeys, standardKeys);
    assert.equal(metadataKeys.length, 12);

    const expectedHostRendered: ShellSlotKind[] = [
      "nav.workspace",
      "nav.operations",
      "view.route",
      "resource.drawer",
      "space.rightPanel",
      "space.fileBadge",
      "space.fileAction",
      "hub.toolRenderer",
      "hub.contextProvider",
      "command.provider",
    ];
    for (const slot of expectedHostRendered) {
      const meta = STANDARD_UI_SLOT_METADATA[slot];
      assert.equal(meta.slot, slot);
      assert.equal(meta.status, "active", `${slot} must be marked active`);
      assert.equal(meta.mode, "host_rendered", `${slot} must be host_rendered`);
      assert.ok(meta.host.length > 0);
      assert.ok(meta.description.length > 10);
    }

    const expectedCapabilityFlag: ShellSlotKind[] = ["space.previewTab", "settings.opsSection"];
    for (const slot of expectedCapabilityFlag) {
      const meta = STANDARD_UI_SLOT_METADATA[slot];
      assert.equal(meta.slot, slot);
      assert.equal(meta.status, "active", `${slot} drives active capability flags`);
      assert.equal(meta.mode, "capability_flag", `${slot} must be documented as capability_flag`);
      assert.ok(meta.host.includes("useShellCapabilities"));
    }

    const plannedSlots = Object.values(STANDARD_UI_SLOT_METADATA).filter(
      (meta) => meta.status === "planned" || meta.mode === "planned",
    );
    assert.equal(plannedSlots.length, 0, "All 12 STANDARD_UI_SLOTS must be active (0 planned)");
  });
});

describe("Wave 1H: Pure slot helpers for space.fileBadge & command.provider", () => {
  it("matches and resolves declarative space.fileBadge slots by extension, mimeType, status, and uriPattern", () => {
    const reg = new ShellPluginRegistry();
    const ctx = reg.createPluginContext("ext:compliance");
    ctx.registerSlot({
      id: "badge.pdf-signed",
      slot: "space.fileBadge",
      order: 10,
      title: "Signed",
      titleZh: "已签章",
      meta: {
        extensions: [".pdf"],
        tone: "success",
        tooltip: "Verified signature",
        tooltipZh: "已验证电子签章",
      },
    });
    ctx.registerSlot({
      id: "badge.indexed-only",
      slot: "space.fileBadge",
      order: 20,
      title: "Indexed",
      meta: { matchStatus: "indexed", tone: "info" },
    });
    ctx.registerSlot({
      id: "badge.contracts-glob",
      slot: "space.fileBadge",
      order: 30,
      title: "Legal",
      uriPattern: "contracts/*",
      meta: { tone: "accent" },
    });

    const slots = reg.getVisibleSlots("space.fileBadge");
    assert.equal(slots.length, 3);

    const pdfPayload = {
      spaceSlug: "legal",
      relPath: "contracts/msa.pdf",
      isDir: false,
      entry: {
        name: "msa.pdf",
        rel_path: "contracts/msa.pdf",
        mime_type: "application/pdf",
        refinery_status: "indexed",
      },
    };
    assert.equal(matchesFileBadgeSlot(slots[0]!, pdfPayload), true);
    assert.deepEqual(resolveDeclarativeFileBadge(slots[0]!, pdfPayload, true), {
      id: "badge.pdf-signed",
      label: "已签章",
      tone: "success",
      tooltip: "已验证电子签章",
    });
    assert.deepEqual(resolveDeclarativeFileBadge(slots[1]!, pdfPayload, false), {
      id: "badge.indexed-only",
      label: "Indexed",
      tone: "info",
      tooltip: undefined,
    });
    assert.deepEqual(resolveDeclarativeFileBadge(slots[2]!, pdfPayload, false), {
      id: "badge.contracts-glob",
      label: "Legal",
      tone: "accent",
      tooltip: undefined,
    });

    // Directory is skipped unless includeDirs: true
    const dirPayload = {
      spaceSlug: "legal",
      relPath: "contracts",
      isDir: true,
      entry: { name: "contracts", rel_path: "contracts", is_dir: true },
    };
    assert.equal(resolveDeclarativeFileBadge(slots[0]!, dirPayload, false), null);

    // Non-matching txt file skips pdf & contracts badges
    const txtPayload = {
      spaceSlug: "legal",
      relPath: "notes/todo.txt",
      isDir: false,
      entry: { name: "todo.txt", rel_path: "notes/todo.txt", mime_type: "text/plain" },
    };
    assert.equal(resolveDeclarativeFileBadge(slots[0]!, txtPayload, false), null);
    assert.equal(resolveDeclarativeFileBadge(slots[2]!, txtPayload, false), null);
    assert.equal(resolveLocalizedSlotTitle(slots[0]!, true), "已签章");
    assert.equal(resolveLocalizedSlotTitle(slots[0]!, false), "Signed");
  });

  it("resolves declarative, multi-command, and dynamic command.provider slots with deduplication and error isolation", () => {
    const reg = new ShellPluginRegistry();
    const ctx = reg.createPluginContext("ext:crm");
    const triggered: string[] = [];

    ctx.registerSlot({
      id: "cmd.hub.new-chat",
      slot: "command.provider",
      navKey: "hub",
      title: "New Chat",
      titleZh: "新建对话",
    });
    ctx.registerSlot({
      id: "cmd.crm.deals",
      slot: "command.provider",
      title: "Open CRM Deals",
      titleZh: "打开商机列表",
      path: "/crm/deals",
      extensionSlug: "ext-crm",
      meta: {
        subtitle: "Jump to active pipeline",
        keywords: ["pipeline", "sales"],
        shortcut: "G C",
      },
    });
    ctx.registerSlot({
      id: "cmd.crm.dynamic",
      slot: "command.provider",
      meta: {
        getCommands: ({ query }: { query: string }) => [
          {
            id: "create-deal",
            label: `Create Deal ${query}`.trim(),
            uri: "fdb://sales/ext:crm/deal/new",
            onSelect: () => triggered.push("dynamic-deal"),
          },
        ],
      },
    });
    ctx.registerSlot({
      id: "cmd.broken",
      slot: "command.provider",
      meta: {
        getCommands: () => {
          throw new Error("plugin crash");
        },
      },
    });

    const navCalls: string[] = [];
    const uriCalls: string[] = [];
    const slots = reg.getVisibleSlots("command.provider");

    // Deduplicates cmd.hub.new-chat when builtin New Chat exists
    const allCmds = resolveCommandProviderEntries(
      slots,
      {
        query: "",
        selectedSpaceSlug: "sales",
        navigateNav: (nav) => navCalls.push(nav),
        navigateUri: (uri) => uriCalls.push(uri),
      },
      false,
      { hasBuiltinNewChat: true },
    );
    assert.equal(allCmds.length, 2);
    assert.equal(allCmds[0]?.label, "Open CRM Deals");
    assert.equal(allCmds[0]?.shortcut, "G C");
    allCmds[0]?.run();
    assert.deepEqual(uriCalls, ["#/crm/deals"]);

    allCmds[1]?.run();
    assert.deepEqual(triggered, ["dynamic-deal"]);

    // Query filtering narrows results accurately (both declarative keywords and dynamic query provider)
    const filtered = resolveCommandProviderEntries(
      slots,
      {
        query: "jump to active",
        selectedSpaceSlug: "sales",
        navigateNav: (nav) => navCalls.push(nav),
        navigateUri: (uri) => uriCalls.push(uri),
      },
      false,
      { hasBuiltinNewChat: true },
    );
    assert.equal(filtered.length, 2);
    assert.equal(filtered[0]?.slotId, "cmd.crm.deals");
    assert.equal(filtered[1]?.label, "Create Deal jump to active");

    const exactDealsOnly = resolveCommandProviderEntries(
      slots.filter((s) => s.id !== "cmd.crm.dynamic"),
      {
        query: "pipeline",
        selectedSpaceSlug: "sales",
        navigateNav: (nav) => navCalls.push(nav),
        navigateUri: (uri) => uriCalls.push(uri),
      },
      false,
      { hasBuiltinNewChat: true },
    );
    assert.equal(exactDealsOnly.length, 1);
    assert.equal(exactDealsOnly[0]?.slotId, "cmd.crm.deals");
  });
});

describe("Wave 1H: Wired slot host SSR verification (resource.drawer, space.rightPanel, space.fileBadge, command.provider)", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createTestViteServer(WEB_ROOT, { logLevel: "error" });
  });

  after(async () => {
    await vite?.close();
  });

  it("renders ResourceDrawerPluginContent, SpacesRightCanvas (space.rightPanel), and SpacesTreeRow (space.fileBadge) dynamically", async () => {
    const [
      { I18nProvider },
      { ResourceDrawerPluginContent, ResourceDrawerSlotErrorBoundary, ShellResourceDrawerHost },
      { SpacesRightCanvas },
      { SpacesTreeRow },
      registryMod,
    ] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<typeof import("../lib/i18n.tsx")>,
      vite.ssrLoadModule("/src/shell/ResourceDrawerHost.tsx") as Promise<
        typeof import("../shell/ResourceDrawerHost.tsx")
      >,
      vite.ssrLoadModule("/src/components/spaces/SpacesRightCanvas.tsx") as Promise<
        typeof import("../components/spaces/SpacesRightCanvas.tsx")
      >,
      vite.ssrLoadModule("/src/components/spaces/SpacesTreeRow.tsx") as Promise<
        typeof import("../components/spaces/SpacesTreeRow.tsx")
      >,
      vite.ssrLoadModule("/src/shell/plugin-registry.ts") as Promise<{
        shellPluginRegistry: ShellPluginRegistry;
      }>,
    ]);

    const reg = registryMod.shellPluginRegistry;
    reg.reset();

    const wrap = (el: React.ReactElement) =>
      renderToStaticMarkup(React.createElement(I18nProvider, null, el));

    const sampleSpace = {
      id: "sp-1",
      slug: "sales",
      name: "Sales Vault",
      kind: "department" as const,
      description: "",
      mount_path: "/sales",
      model_policy: "default",
      created_at: "2026-01-01T00:00:00Z",
    };

    const noopAsync = async () => {};
    const baseRightCanvasProps = {
      space: sampleSpace,
      isZh: false,
      effectiveRightPanel: "preview" as const,
      preview: null,
      loadingPreview: false,
      draftContent: "",
      saving: false,
      autoEditPath: null,
      onSetRightPanel: () => {},
      onSourcesCountChange: () => {},
      onChangeDraft: () => {},
      onSaveTextFile: noopAsync,
      onLoadSheetPage: noopAsync,
      onOpenByRelPath: noopAsync,
      onOpenRenameMove: () => {},
      onOpenVersions: () => {},
      onReindexFile: () => {},
      onAskAiAboutFile: () => {},
      onRevealPath: () => {},
    };

    try {
      // 1. SpacesRightCanvas emits ZERO space.rightPanel chrome when 0 plugins are registered
      const cleanCanvasHtml = wrap(React.createElement(SpacesRightCanvas, baseRightCanvasProps));
      assert.equal(
        cleanCanvasHtml.includes('data-shell-slot="space.rightPanel"'),
        false,
        "SpacesRightCanvas must add zero clutter when no space.rightPanel slots are registered",
      );

      // Register space.rightPanel + space.fileBadge + resource.drawer plugins
      const pluginCtx = reg.createPluginContext("ext:deal-inspector");
      pluginCtx.registerSlot({
        id: "panel.deal-summary",
        slot: "space.rightPanel",
        order: 20,
        title: "Deal Summary Panel",
        render: ({ space }: { space: { slug: string } }) =>
          React.createElement(
            "div",
            { "data-testid": "custom-right-panel" },
            `Space:${space.slug}`,
          ),
      });
      pluginCtx.registerSlot({
        id: "panel.deal-l1",
        slot: "space.rightPanel",
        order: 30,
        title: "Deal Metrics L1",
        renderTier: "l1_block",
        meta: {
          tone_ir: {
            schema_version: TONE_BLOCKS_SCHEMA_VERSION_V1,
            blocks: [{ id: "m-1", type: "MetricStrip", title: "Margin" }],
          },
        },
      });
      pluginCtx.registerSlot({
        id: "badge.pdf-verified",
        slot: "space.fileBadge",
        order: 10,
        title: "Verified",
        meta: { extensions: [".pdf"], tone: "success" },
      });
      pluginCtx.registerSlot({
        id: "drawer.audit-log",
        slot: "resource.drawer",
        order: 20,
        title: "Audit Trail",
        render: ({ target }: { target: { uri: string } }) =>
          React.createElement(
            "div",
            { "data-testid": "drawer-plugin-body" },
            `Audit:${target.uri}`,
          ),
      });

      // 2. SpacesRightCanvas renders registered space.rightPanel + multi-panel tablist
      const pluginCanvasHtml = wrap(React.createElement(SpacesRightCanvas, baseRightCanvasProps));
      assert.match(pluginCanvasHtml, /data-shell-slot="space\.rightPanel"/);
      assert.match(pluginCanvasHtml, /Deal Summary Panel/);
      assert.match(pluginCanvasHtml, /Deal Metrics L1/);
      assert.match(pluginCanvasHtml, /Space:sales/);
      assert.match(pluginCanvasHtml, /role="tablist"/);

      // 3. SpacesTreeRow renders registered space.fileBadge on matching file & omits on non-matching
      const rowPropsBase = {
        spaceSlug: "sales",
        globalIdx: 0,
        rowHeight: 32,
        toneLocale: "en" as const,
        isZh: false,
        refineryEnabled: false,
        projectsEnabled: false,
        isSelected: false,
        isFocused: false,
        isLoadingThisDir: false,
        isRenaming: false,
        isDropHighlight: false,
        dragMode: "idle" as const,
        onToggleDir: () => {},
        onOpenFile: () => {},
        onTogglePin: () => {},
        onStartRename: () => {},
        onCommitRename: noopAsync,
        onCancelRename: () => {},
        onOpenMoveDialog: () => {},
        onBatchReindex: noopAsync,
        onDeleteSingle: () => {},
        onDownloadFile: () => {},
        onCopyUri: () => {},
        onMountToProject: () => {},
        onCreateInDir: () => {},
        onOpenUploadDialog: () => {},
        onRowClick: () => {},
        onRowDragStart: () => {},
        onFolderDragOver: () => {},
        onFolderDrop: () => {},
      };

      const pdfRowHtml = wrap(
        React.createElement(SpacesTreeRow, {
          ...rowPropsBase,
          row: {
            rowKey: "quote.pdf",
            relPath: "quote.pdf",
            parentPath: "",
            displayName: "quote.pdf",
            compactSegments: [],
            depth: 0,
            isDir: false,
            isExpanded: false,
            hasChildren: false,
            posInSet: 1,
            setSize: 1,
            guideColumns: [],
            entry: {
              name: "quote.pdf",
              rel_path: "quote.pdf",
              kind: "file",
              is_dir: false,
              size_bytes: 1024,
              mime_type: "application/pdf",
              updated_at: "2026-01-01T00:00:00Z",
            },
          },
        }),
      );
      assert.match(pdfRowHtml, /data-shell-slot="space\.fileBadge"/);
      assert.match(pdfRowHtml, /data-slot-id="badge\.pdf-verified"/);
      assert.match(pdfRowHtml, /Verified/);

      // 3b. SpacesTreeRow reuses caller-provided fileBadgeSlots without subscribing to registry
      const providedEmptyRowHtml = wrap(
        React.createElement(SpacesTreeRow, {
          ...rowPropsBase,
          fileBadgeSlots: [],
          fileActionSlots: [],
          row: {
            rowKey: "quote.pdf",
            relPath: "quote.pdf",
            parentPath: "",
            displayName: "quote.pdf",
            compactSegments: [],
            depth: 0,
            isDir: false,
            isExpanded: false,
            hasChildren: false,
            posInSet: 1,
            setSize: 1,
            guideColumns: [],
            entry: {
              name: "quote.pdf",
              rel_path: "quote.pdf",
              kind: "file",
              is_dir: false,
              size_bytes: 1024,
              mime_type: "application/pdf",
              updated_at: "2026-01-01T00:00:00Z",
            },
          },
        }),
      );
      assert.equal(
        providedEmptyRowHtml.includes("badge.pdf-verified"),
        false,
        "SpacesTreeRow must honor caller-supplied fileBadgeSlots without falling back to registry",
      );

      // 4. ResourceDrawerPluginContent renders custom & invalid L1 Tone IR safely, and ShellResourceDrawerHost stays empty when closed
      const closedHostHtml = wrap(
        React.createElement(ShellResourceDrawerHost, { fallbackSpaceSlug: "sales" }),
      );
      assert.equal(closedHostHtml, "");

      const drawerSlot = reg.getVisibleSlots("resource.drawer")[0]!;
      const drawerBodyHtml = wrap(
        React.createElement(ResourceDrawerPluginContent, {
          slot: drawerSlot as never,
          payload: {
            target: {
              spaceSlug: "sales",
              uri: "fdb://sales/vfs/file/quote.pdf",
              title: "quote.pdf",
            },
            spaceSlug: "sales",
            locale: "en",
            isZh: false,
            closeDrawer: () => {},
          },
        }),
      );
      assert.match(drawerBodyHtml, /data-shell-slot="resource\.drawer"/);
      assert.match(drawerBodyHtml, /Audit:fdb:\/\/sales\/vfs\/file\/quote\.pdf/);

      const invalidL1Html = wrap(
        React.createElement(ResourceDrawerPluginContent, {
          slot: {
            id: "drawer.bad-l1",
            slot: "resource.drawer",
            pluginId: "ext:bad",
            order: 30,
            title: "Bad Drawer",
            renderTier: "l1_block",
            meta: { tone_ir: { blocks: [{ type: "DisallowedEvilWidget" }] } },
          },
          payload: {
            target: { spaceSlug: "sales", uri: "fdb://sales/vfs/file/quote.pdf" },
            spaceSlug: "sales",
            locale: "en",
            isZh: false,
            closeDrawer: () => {},
          },
        }),
      );
      assert.match(invalidL1Html, /role="alert"/);

      // 4b. ResourceDrawerSlotErrorBoundary isolates crashing plugin renderers cleanly
      assert.deepEqual(ResourceDrawerSlotErrorBoundary.getDerivedStateFromError(), {
        hasError: true,
      });
      const errBoundaryInst = new ResourceDrawerSlotErrorBoundary({
        slotId: "drawer.crashing",
        isZh: false,
        children: React.createElement("div", null, "ok"),
      });
      errBoundaryInst.state = { hasError: true };
      const fallbackHtml = renderToStaticMarkup(errBoundaryInst.render() as React.ReactElement);
      assert.match(fallbackHtml, /data-slot-error="true"/);
      assert.match(fallbackHtml, /role="alert"/);
      assert.match(fallbackHtml, /isolated safely/);
    } finally {
      reg.reset();
    }
  });

  it("verifies host files consume their declared UI slots and obey Tone UI / security guardrails", () => {
    const resourceHostSrc = fs.readFileSync(
      path.join(SRC_DIR, "shell/ResourceDrawerHost.tsx"),
      "utf8",
    );
    assert.ok(
      resourceHostSrc.includes(
        'useVisibleShellSlots<ResourceDrawerSlotPayload>("resource.drawer")',
      ),
    );

    const rightCanvasSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/spaces/SpacesRightCanvas.tsx"),
      "utf8",
    );
    assert.ok(
      rightCanvasSrc.includes('useVisibleShellSlots<SpaceRightPanelPayload>("space.rightPanel")'),
    );

    const treeRowSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/spaces/SpacesTreeRow.tsx"),
      "utf8",
    );
    assert.ok(
      treeRowSrc.includes('useVisibleShellSlots<SpaceFileBadgePayload>("space.fileBadge")'),
    );
    assert.ok(
      treeRowSrc.includes('useVisibleShellSlots<SpaceFileActionPayload>("space.fileAction")'),
    );
    assert.ok(
      treeRowSrc.includes(
        "if (props.fileBadgeSlots !== undefined && props.fileActionSlots !== undefined)",
      ),
      "SpacesTreeRow must bypass per-row useVisibleShellSlots subscriptions when slot arrays are passed",
    );

    const hubHostsSrc = fs.readFileSync(path.join(SRC_DIR, "shell/HubSlotHosts.tsx"), "utf8");
    assert.ok(
      hubHostsSrc.includes('useVisibleShellSlots<HubToolRendererPayload>("hub.toolRenderer")'),
    );
    assert.ok(hubHostsSrc.includes('useVisibleShellSlots("hub.contextProvider")'));
    assert.ok(hubHostsSrc.includes("HubSlotErrorBoundary"));

    const toolCardSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/tone/tool-call-card.tsx"),
      "utf8",
    );
    assert.ok(toolCardSrc.includes("HubToolRendererHost"));

    const contextTraySrc = fs.readFileSync(
      path.join(SRC_DIR, "components/tone/context-tray.tsx"),
      "utf8",
    );
    assert.ok(contextTraySrc.includes("HubContextProviderHost"));
    assert.ok(
      resourceHostSrc.includes("ResourceDrawerSlotErrorBoundary"),
      "ResourceDrawerHost must wrap third-party plugin slot output in a local ErrorBoundary",
    );

    const paletteSrc = fs.readFileSync(path.join(SRC_DIR, "components/CommandPalette.tsx"), "utf8");
    assert.ok(paletteSrc.includes('useVisibleShellSlots("command.provider")'));

    const guardedFiles = [
      "shell/L1ToneBlockView.tsx",
      "shell/tone-blocks-shared.ts",
      "shell/tone-blocks-charts.tsx",
      "shell/tone-blocks-interactive.tsx",
      "shell/slot-helpers.ts",
      "shell/ResourceDrawerHost.tsx",
      "shell/HubSlotHosts.tsx",
      "shell/plugin-registry.ts",
      "components/spaces/SpacesRightCanvas.tsx",
      "components/spaces/SpacesTreeRow.tsx",
      "components/CommandPalette.tsx",
    ];
    for (const rel of guardedFiles) {
      const src = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
      assert.equal(
        /dangerouslySetInnerHTML|\binnerHTML\b/.test(src),
        false,
        `${rel} must not use innerHTML`,
      );
      const forbiddenTransition = ["transition", "all"].join("-");
      assert.equal(/@radix-ui/.test(src), false, `${rel} must not import @radix-ui`);
      assert.equal(
        new RegExp(`\\b${forbiddenTransition}\\b`).test(src),
        false,
        `${rel} must not use ${forbiddenTransition}`,
      );
    }
  });
});
