import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";

import { formatViewHeading } from "../lib/ext-calendar-grid.ts";
import { registerBuiltinShellPlugins } from "../shell/builtin-plugins.ts";
import { ShellPluginRegistry, type ShellSlotEntry } from "../shell/plugin-registry.ts";
import { resolveDeclarativeFileBadge, type SpaceFileBadgePayload } from "../shell/slot-helpers.ts";
import type { SpaceSummary } from "../types.ts";
import type { Calendar } from "../types/calendar.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const SRC_DIR = path.join(WEB_ROOT, "src");

describe("#166 P0 Regression: partial ui-manifest nav.workspace slots preserve all enabled builtin modules", () => {
  it("keeps all 12 enterprise modules visible and routable when ui-manifest emits partial nav.workspace slots (including calendar-nav without nav_key)", () => {
    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });

    try {
      registry.applyUIManifest({
        profile: "enterprise",
        capabilities: { fts: true, native_tools: true, refinery: true, rag_pgvector: true },
        extensions: [
          { slug: "ext-conversations", enabled: true },
          { slug: "ext-vfs", enabled: true },
          { slug: "mod-projects", enabled: true },
          { slug: "mod-tables", enabled: true },
          { slug: "mod-ontology", enabled: true },
          { slug: "mod-meetings", enabled: true },
          { slug: "mod-calendar", enabled: true },
          { slug: "mod-workflows", enabled: true },
          { slug: "mod-dev-studio", enabled: true },
          { slug: "ext-refinery", enabled: true },
          { slug: "ext-rag-pgvector", enabled: true },
        ],
        slots: [
          {
            id: "vfs-spaces-nav",
            extension: "ext-vfs",
            slot: "nav.workspace",
            nav_key: "spaces",
            title: "Workspace Vault",
            title_zh: "知识空间",
            order: 20,
          },
          {
            id: "calendar-nav",
            extension: "mod-calendar",
            slot: "nav.workspace",
            path: "/calendar",
            title: "Calendar",
            title_zh: "日历",
            order: 46,
          },
        ],
      });

      const caps = registry.getCapabilitiesSnapshot();
      const workspaceKeys = registry.getVisibleSlots("nav.workspace").map((s) => s.navKey);
      const opsKeys = registry.getVisibleSlots("nav.operations").map((s) => s.navKey);
      const routeKeys = registry.getVisibleSlots("view.route").map((s) => s.navKey);

      assert.equal(
        caps.defaultNav,
        "hub",
        "Post-login defaultNav must remain hub when Hub is enabled",
      );
      assert.deepEqual(
        workspaceKeys,
        ["hub", "spaces", "projects", "tables", "ontology", "meetings", "calendar"],
        "All 7 workspace modules must remain visible with zero duplicate calendar-nav entry",
      );
      assert.deepEqual(
        opsKeys,
        ["approvals", "workflows", "dev_studio", "dashboard", "settings"],
        "All 5 operations modules must remain visible",
      );
      assert.equal(routeKeys.length, 12, "All 12 view.route entries must remain routable");

      for (const nav of [
        "hub",
        "spaces",
        "projects",
        "tables",
        "ontology",
        "meetings",
        "calendar",
        "workflows",
        "dev_studio",
        "approvals",
        "dashboard",
        "settings",
      ]) {
        assert.equal(caps.isNavEnabled(nav), true, `${nav} must be enabled`);
        assert.ok(registry.getRouteEntry(nav), `${nav} route must not redirect to #/approvals`);
      }

      // Third-party plugin nav.workspace contribution appends cleanly alongside builtins
      registry.applyUIManifest({
        profile: "enterprise",
        extensions: [
          { slug: "ext-conversations", enabled: true },
          { slug: "ext-vfs", enabled: true },
          { slug: "mod-projects", enabled: true },
          { slug: "mod-meetings", enabled: false },
          { slug: "ext-crm", enabled: true },
        ],
        slots: [
          { id: "vfs-spaces-nav", extension: "ext-vfs", slot: "nav.workspace", nav_key: "spaces" },
          {
            id: "crm-nav",
            extension: "ext-crm",
            slot: "nav.workspace",
            nav_key: "crm",
            title: "CRM",
            render_tier: "l2_iframe",
            entry_url: "/apps/crm/index.html",
            order: 90,
          },
        ],
      });

      const capsWithThirdParty = registry.getCapabilitiesSnapshot();
      assert.equal(capsWithThirdParty.isNavEnabled("hub"), true);
      assert.equal(capsWithThirdParty.isNavEnabled("spaces"), true);
      assert.equal(capsWithThirdParty.isNavEnabled("projects"), true);
      assert.equal(capsWithThirdParty.isNavEnabled("crm"), true);
      assert.equal(
        capsWithThirdParty.isNavEnabled("meetings"),
        false,
        "Explicitly disabled extension must remain hidden",
      );
    } finally {
      dispose();
    }
  });
});

describe("#173 P2 Regression: Calendar Week view heading formats cleanly in en and zh-CN", () => {
  it("formats same-month, cross-month, and cross-year week ranges without ICU (day: ...) artifacts", () => {
    // Same-month week: Mon Dec 21 – Sun Dec 27, 2026
    const enSame = formatViewHeading("week", "2026-12-24", "en", 1);
    const enUsSame = formatViewHeading("week", "2026-12-24", "en-US", 1);
    const zhSame = formatViewHeading("week", "2026-12-24", "zh-CN", 1);
    for (const heading of [enSame, enUsSame]) {
      assert.equal(heading.includes("(day:"), false, `Malformed heading: ${heading}`);
      assert.match(heading, /Dec\s+21/);
      assert.match(heading, /27/);
      assert.match(heading, /2026/);
    }
    assert.equal(zhSame.includes("(day:"), false);
    assert.match(zhSame, /2026.*12.*21/);
    assert.match(zhSame, /27/);

    // Cross-month week: Mon Nov 30 – Sun Dec 6, 2026
    const enCrossMonth = formatViewHeading("week", "2026-12-02", "en", 1);
    const zhCrossMonth = formatViewHeading("week", "2026-12-02", "zh-CN", 1);
    assert.equal(enCrossMonth.includes("(day:"), false);
    assert.match(enCrossMonth, /Nov\s+30/);
    assert.match(enCrossMonth, /Dec\s+6/);
    assert.match(enCrossMonth, /2026/);
    assert.equal(zhCrossMonth.includes("(day:"), false);
    assert.match(zhCrossMonth, /11.*30/);
    assert.match(zhCrossMonth, /12.*6/);

    // Cross-year week: Mon Dec 28, 2026 – Sun Jan 3, 2027
    const enCrossYear = formatViewHeading("week", "2026-12-30", "en", 1);
    const zhCrossYear = formatViewHeading("week", "2026-12-30", "zh-CN", 1);
    assert.equal(enCrossYear.includes("(day:"), false);
    assert.match(enCrossYear, /Dec\s+28,\s+2026/);
    assert.match(enCrossYear, /Jan\s+3,\s+2027/);
    assert.equal(zhCrossYear.includes("(day:"), false);
    assert.match(zhCrossYear, /2026.*12.*28/);
    assert.match(zhCrossYear, /2027.*1.*3/);
  });
});

describe("#175 P2 Regression: Spaces refinery file badge slot resolves actual status or omits when idle", () => {
  const refinerySlot: ShellSlotEntry<SpaceFileBadgePayload> = {
    id: "refinery-status-badge",
    slot: "space.fileBadge",
    pluginId: "manifest:remote",
    order: 20,
    title: "Refinery Status",
    titleZh: "解析状态",
    extensionSlug: "ext-refinery",
    capability: "refinery",
    requiredCapability: "refinery",
    renderTier: "l1_native",
  };

  const makePayload = (refineryStatus?: string): SpaceFileBadgePayload => ({
    spaceSlug: "demo",
    relPath: "notes.md",
    isDir: false,
    entry: {
      name: "notes.md",
      rel_path: "notes.md",
      mime_type: "text/markdown",
      refinery_status: refineryStatus,
    },
  });

  it("omits the badge when idle and renders localized status when present", () => {
    assert.equal(resolveDeclarativeFileBadge(refinerySlot, makePayload(undefined), false), null);
    assert.equal(resolveDeclarativeFileBadge(refinerySlot, makePayload(""), true), null);
    assert.equal(resolveDeclarativeFileBadge(refinerySlot, makePayload("idle"), false), null);

    assert.deepEqual(resolveDeclarativeFileBadge(refinerySlot, makePayload("pending"), false), {
      id: "refinery-status-badge",
      label: "Pending",
      tone: "neutral",
    });
    assert.deepEqual(resolveDeclarativeFileBadge(refinerySlot, makePayload("parsing"), true), {
      id: "refinery-status-badge",
      label: "解析中",
      tone: "info",
    });
    assert.deepEqual(resolveDeclarativeFileBadge(refinerySlot, makePayload("indexed"), false), {
      id: "refinery-status-badge",
      label: "Indexed",
      tone: "success",
    });
    assert.deepEqual(resolveDeclarativeFileBadge(refinerySlot, makePayload("failed"), false), {
      id: "refinery-status-badge",
      label: "Failed",
      tone: "destructive",
    });
  });
});

describe("SSR & Static Regression Suite for #167 (CSP RollingNumber), #174 (Calendar Layout), #175 (Spaces Polish), #176 (Sidebar Footer)", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createTestViteServer(WEB_ROOT, { logLevel: "error" });
  });

  after(async () => {
    await vite?.close();
  });

  it("#167 eliminates @number-flow/react Shadow DOM <style> injection and renders crisp tabular-nums KPIs", async () => {
    const pkgJson = fs.readFileSync(path.join(WEB_ROOT, "package.json"), "utf8");
    assert.equal(
      pkgJson.includes("@number-flow/react"),
      false,
      "@number-flow/react must be removed to guarantee zero Shadow DOM <style> CSP violations",
    );
    const rollingSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/ui/rolling-number.tsx"),
      "utf8",
    );
    assert.equal(rollingSrc.includes("@number-flow/react"), false);

    const [{ ToneRollingNumber }, { ToneKpiCard }] = await Promise.all([
      vite.ssrLoadModule("/src/components/ui/rolling-number.tsx") as Promise<
        typeof import("../components/ui/rolling-number.tsx")
      >,
      vite.ssrLoadModule("/src/components/ui/kpi-card.tsx") as Promise<
        typeof import("../components/ui/kpi-card.tsx")
      >,
    ]);

    const kpiHtml = renderToStaticMarkup(
      React.createElement(
        "div",
        null,
        React.createElement(ToneKpiCard, {
          label: "Total Cost",
          value: 0,
          prefix: "$",
          decimals: 2,
          locale: "en",
        }),
        React.createElement(ToneRollingNumber, {
          value: 0,
          currency: "USD",
          decimals: 2,
          locale: "en",
        }),
        React.createElement(ToneRollingNumber, {
          value: -1280.5,
          prefix: "$",
          decimals: 2,
          locale: "en",
        }),
        React.createElement(ToneRollingNumber, {
          value: "1.2 MB",
          locale: "en",
        }),
        React.createElement(ToneRollingNumber, {
          value: Number.NaN,
          fallback: "—",
        }),
      ),
    );

    assert.equal(
      kpiHtml.includes("<style"),
      false,
      "Must emit zero inline <style> tags under strict CSP",
    );
    assert.equal(
      kpiHtml.includes("number-flow"),
      false,
      "Must not render Shadow DOM number-flow custom element",
    );
    assert.equal(
      kpiHtml.includes("0123456789"),
      false,
      "Must never render unstyled 0123456789 digit strips",
    );
    assert.match(kpiHtml, /class="sr-only">\$0\.00<\/span>/);
    assert.match(kpiHtml, /aria-hidden="true"/);
    assert.match(kpiHtml, /\$0\.00/);
    assert.match(kpiHtml, /\u2212.*\$1,280\.50|\u2212<span[^>]*>\$<\/span>1,280\.50/);
    assert.match(kpiHtml, /1\.2 MB/);
    assert.match(kpiHtml, /—/);
    assert.match(kpiHtml, /data-slot="rolling-number"/);
    assert.match(kpiHtml, /font-variant-numeric:tabular-nums/);

    // Verify Go production CSP allows style-src-attr while forbidding injected <style> elements
    const routerSrc = fs.readFileSync(
      path.join(WEB_ROOT, "../server/internal/server/router.go"),
      "utf8",
    );
    assert.match(routerSrc, /style-src 'self' 'nonce-/);
    assert.match(routerSrc, /style-src-attr 'unsafe-inline'/);
    assert.equal(
      /<style\b/i.test(kpiHtml),
      false,
      "Rendered KPI HTML must contain zero <style> tags forbidden by production Go style-src CSP",
    );
  });

  it("#174 keeps Calendar header actions on one row on desktop and prevents date input clipping in New event dialog", async () => {
    const [
      { I18nProvider },
      { TonePortalProvider },
      { CalendarView },
      { CalendarEventFormDialog },
    ] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/lib/tone-portal.tsx") as Promise<{
        TonePortalProvider: React.ComponentType<{ inline?: boolean; children?: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/components/CalendarView.tsx") as Promise<
        typeof import("../components/CalendarView.tsx")
      >,
      vite.ssrLoadModule("/src/components/calendar/CalendarEventFormDialog.tsx") as Promise<
        typeof import("../components/calendar/CalendarEventFormDialog.tsx")
      >,
    ]);

    const space: SpaceSummary = {
      id: "sp-1",
      slug: "sales",
      name: "Sales Space",
      kind: "department",
      description: "",
      mount_path: "/spaces/sales",
      created_at: "2026-01-01T00:00:00Z",
    };
    const sampleCal: Calendar = {
      id: "cal-1",
      org_id: "org-1",
      space_id: "sp-1",
      space_slug: "sales",
      owner_id: "u-1",
      name: "Team",
      description: "",
      color_token: "info",
      timezone: "UTC",
      visibility: "shared",
      provider: "local",
      is_read_only: false,
      uri: "fdb://sales/ext:calendar/calendar/cal-1",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    const wrap = (el: React.ReactElement) =>
      renderToStaticMarkup(
        React.createElement(
          TonePortalProvider,
          { inline: true },
          React.createElement(I18nProvider, null, el),
        ),
      );

    const calHtml = wrap(
      React.createElement(CalendarView, {
        spaces: [space],
        selectedSpaceSlug: "sales",
        onSelectSpace: () => {},
        initialView: "week",
      }),
    );
    assert.match(
      calHtml,
      /sm:flex-nowrap/,
      "Calendar header actions must stay on one row on desktop",
    );
    assert.match(
      calHtml,
      /data-tone-input-root=""[^>]*sm:w-\[220px\][^>]*sm:shrink-0/,
      "Calendar search input wrapper must constrain width on desktop instead of full-width wrapping",
    );

    const dialogHtml = wrap(
      React.createElement(CalendarEventFormDialog, {
        open: true,
        onClose: () => {},
        calendars: [sampleCal],
        displayTz: "UTC",
        editingOccurrence: null,
        seed: { dateKey: "2026-12-25", startTime: "09:00", endTime: "10:00" },
        onSaved: () => {},
      }),
    );
    assert.match(
      dialogHtml,
      /data-tone-input-root=""[^>]*min-w-\[160px\] flex-1/,
      "Date input wrapper must have >= 160px flexible width so YYYY/MM/DD never clips",
    );
    assert.match(
      dialogHtml,
      /data-tone-input-root=""[^>]*w-\[132px\] shrink-0/,
      "Time input wrapper must have fixed shrink-0 width so it does not crush the date input",
    );
  });

  it("#175 suppresses duplicate root filename breadcrumb, omits literal Refinery Status pill, and enforces single-primary CTA in DocGovernanceHeader", async () => {
    const govSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/spaces/DocGovernanceHeader.tsx"),
      "utf8",
    );
    assert.equal(
      /variant="primary"/.test(govSrc),
      false,
      "DocGovernanceHeader Publish CTA must be demoted from primary to prevent dual solid primary CTAs",
    );

    const [{ I18nProvider }, { SpacesFileHeader }, { SpacesTreeRow }] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<typeof import("../lib/i18n.tsx")>,
      vite.ssrLoadModule("/src/components/spaces/SpacesFileHeader.tsx") as Promise<
        typeof import("../components/spaces/SpacesFileHeader.tsx")
      >,
      vite.ssrLoadModule("/src/components/spaces/SpacesTreeRow.tsx") as Promise<
        typeof import("../components/spaces/SpacesTreeRow.tsx")
      >,
    ]);

    const wrap = (el: React.ReactElement) =>
      renderToStaticMarkup(React.createElement(I18nProvider, null, el));

    const noopAsync = async () => {};
    const makeHeaderProps = (relPath: string, fileName: string) => ({
      preview: {
        kind: "text" as const,
        file: {
          rel_path: relPath,
          name: fileName,
          mime_type: "text/markdown",
          content: "# Notes",
          size_bytes: 7,
          updated_at: "2026-12-25T00:00:00Z",
        },
      },
      fileName,
      relPath,
      mimeType: "text/markdown",
      isGitBlob: false,
      isMd: true,
      isDirty: false,
      saving: false,
      viewTab: "original" as const,
      onChangeViewTab: () => {},
      mdMode: "preview" as const,
      onChangeMdMode: () => {},
      iconStatus: null,
      refineryEnabled: false,
      ragChunksEnabled: false,
      collabEnabled: false,
      reindexing: false,
      canNativeOpen: false,
      nativeOpening: false,
      downloadUrl: "/download/notes.md",
      fdbUri: `fdb://demo/vfs/file/${relPath}`,
      onSaveTextFile: noopAsync,
      onNativeOpen: noopAsync,
      onReindexWithTier: noopAsync,
      onLoadSheetPage: noopAsync,
      onOpenCollab: () => {},
      onOpenRenameMove: () => {},
      onOpenVersions: () => {},
      onAskAiAboutFile: () => {},
    });

    const rootHeaderHtml = wrap(
      React.createElement(SpacesFileHeader, makeHeaderProps("notes.md", "notes.md")),
    );
    assert.equal(
      rootHeaderHtml.includes('data-slot="breadcrumb"'),
      false,
      "Root-level file must suppress redundant single-segment breadcrumb identical to title",
    );
    const titleMatches = rootHeaderHtml.match(/>notes\.md</g) ?? [];
    assert.equal(
      titleMatches.length,
      1,
      "Root filename must appear once in header, not duplicated",
    );

    const nestedHeaderHtml = wrap(
      React.createElement(SpacesFileHeader, makeHeaderProps("docs/guides/notes.md", "notes.md")),
    );
    assert.match(nestedHeaderHtml, /docs/);
    assert.match(nestedHeaderHtml, /guides/);

    const refinerySlot: ShellSlotEntry<SpaceFileBadgePayload> = {
      id: "refinery-status-badge",
      slot: "space.fileBadge",
      pluginId: "manifest:remote",
      order: 20,
      title: "Refinery Status",
      titleZh: "解析状态",
      extensionSlug: "ext-refinery",
      capability: "refinery",
      renderTier: "l1_native",
    };

    const baseRowProps = {
      spaceSlug: "demo",
      fileBadgeSlots: [refinerySlot],
      globalIdx: 0,
      rowHeight: 32,
      toneLocale: "en" as const,
      isZh: false,
      refineryEnabled: true,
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

    const idleRowHtml = wrap(
      React.createElement(SpacesTreeRow, {
        ...baseRowProps,
        row: {
          rowKey: "notes.md",
          relPath: "notes.md",
          parentPath: "",
          displayName: "notes.md",
          compactSegments: [],
          depth: 0,
          isDir: false,
          isExpanded: false,
          hasChildren: false,
          posInSet: 1,
          setSize: 1,
          guideColumns: [],
          entry: {
            name: "notes.md",
            rel_path: "notes.md",
            kind: "file",
            is_dir: false,
            size_bytes: 128,
            mime_type: "text/markdown",
            updated_at: "2026-12-25T00:00:00Z",
          },
        },
      }),
    );
    assert.equal(idleRowHtml.includes("Refinery Status"), false);
    assert.equal(idleRowHtml.includes('data-slot-id="refinery-status-badge"'), false);

    const indexedRowHtml = wrap(
      React.createElement(SpacesTreeRow, {
        ...baseRowProps,
        row: {
          rowKey: "spec.pdf",
          relPath: "spec.pdf",
          parentPath: "",
          displayName: "spec.pdf",
          compactSegments: [],
          depth: 0,
          isDir: false,
          isExpanded: false,
          hasChildren: false,
          posInSet: 1,
          setSize: 1,
          guideColumns: [],
          entry: {
            name: "spec.pdf",
            rel_path: "spec.pdf",
            kind: "file",
            is_dir: false,
            size_bytes: 2048,
            mime_type: "application/pdf",
            refinery_status: "indexed",
            updated_at: "2026-12-25T00:00:00Z",
          },
        },
      }),
    );
    assert.equal(indexedRowHtml.includes("Refinery Status"), false);
    assert.match(indexedRowHtml, /data-slot-id="refinery-status-badge"/);
    assert.match(indexedRowHtml, />Indexed</);
  });

  it("#176 keeps ShellSidebar desktop footer unclipped via min-h-0 flex scroll container and shrink-0 footer", async () => {
    const workspaceSrc = fs.readFileSync(path.join(SRC_DIR, "shell/ShellWorkspace.tsx"), "utf8");
    assert.match(
      workspaceSrc,
      /lg:flex lg:h-full lg:min-h-0 lg:flex-col lg:overflow-hidden/,
      "Desktop sidebar <aside> must constrain height with lg:min-h-0 lg:overflow-hidden",
    );

    const [{ I18nProvider }, { ShellSidebar }] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<typeof import("../lib/i18n.tsx")>,
      vite.ssrLoadModule("/src/shell/ShellSidebar.tsx") as Promise<
        typeof import("../shell/ShellSidebar.tsx")
      >,
    ]);

    const sidebarHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ShellSidebar, {
          inSheet: false,
          collapsed: false,
          activeNav: "hub",
          routeTargetId: null,
          workspaceSlots: [],
          opsSlots: [],
          routeSlots: [],
          spaces: [],
          selectedSpaceSlug: "org-all",
          auth: null,
          sysInfo: null,
          canReadSystemInfo: true,
          appVersionDisplay: "0.3.0",
          badgeContext: {
            pendingApprovalsCount: 0,
            showL0UpdateDot: false,
            hasSecurityUpdateAlert: false,
          },
          accountMenuItems: [],
          onNavigate: () => {},
          onCloseMobileNav: () => {},
          onOpenCreateSpace: () => {},
        }),
      ),
    );

    assert.match(sidebarHtml, /flex h-full min-h-0 flex-1 flex-col/);
    assert.match(sidebarHtml, /tone-no-scrollbar min-h-0 flex-1 overflow-y-auto/);
    assert.match(sidebarHtml, /mt-2\.5 shrink-0 space-y-2/);
    assert.match(sidebarHtml, /v0\.3\.0/);
  });
});
