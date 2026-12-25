import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";

import { registerBuiltinShellPlugins } from "../shell/builtin-plugins.ts";
import { ShellPluginRegistry, type ShellSlotEntry } from "../shell/plugin-registry.ts";
import { resolveDeclarativeFileBadge, type SpaceFileBadgePayload } from "../shell/slot-helpers.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const SRC_DIR = path.join(WEB_ROOT, "src");

describe("#166 P0 Regression: partial ui-manifest nav.workspace slots preserve all enabled Stage 3B builtin modules", () => {
  it("keeps all 8 Stage 3B enterprise modules visible and routable when ui-manifest emits partial nav.workspace slots", () => {
    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });

    try {
      registry.applyUIManifest({
        profile: "enterprise",
        capabilities: { fts: true, native_tools: true, refinery: true, rag_pgvector: true },
        extensions: [
          { slug: "ext-vfs", enabled: true },
          { slug: "mod-tables", enabled: true },
          { slug: "mod-ontology", enabled: true },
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
        ],
      });

      const caps = registry.getCapabilitiesSnapshot();
      const workspaceKeys = registry.getVisibleSlots("nav.workspace").map((s) => s.navKey);
      const opsKeys = registry.getVisibleSlots("nav.operations").map((s) => s.navKey);
      const routeKeys = registry.getVisibleSlots("view.route").map((s) => s.navKey);

      assert.equal(
        caps.defaultNav,
        "ontology",
        "Post-login defaultNav must resolve to ontology in Stage 3B",
      );
      assert.deepEqual(
        workspaceKeys,
        ["spaces", "tables", "ontology"],
        "All 3 Stage 3B core workspace modules must remain visible",
      );
      assert.deepEqual(
        opsKeys,
        ["approvals", "workflows", "dev_studio", "dashboard", "settings"],
        "All 5 operations modules must remain visible",
      );
      assert.equal(routeKeys.length, 8, "All 8 Stage 3B view.route entries must remain routable");

      for (const nav of [
        "spaces",
        "tables",
        "ontology",
        "workflows",
        "dev_studio",
        "approvals",
        "dashboard",
        "settings",
      ]) {
        assert.equal(caps.isNavEnabled(nav), true, `${nav} must be enabled`);
        assert.ok(registry.getRouteEntry(nav), `${nav} route must not redirect to #/approvals`);
      }
      assert.equal(
        caps.isNavEnabled("meetings"),
        false,
        "Excised Stage 3B meetings must remain disabled without external sidecar slot",
      );

      // Third-party plugin nav.workspace contribution appends cleanly alongside builtins
      registry.applyUIManifest({
        profile: "enterprise",
        extensions: [
          { slug: "ext-vfs", enabled: true },
          { slug: "mod-tables", enabled: true },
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
      assert.equal(capsWithThirdParty.isNavEnabled("spaces"), true);
      assert.equal(capsWithThirdParty.isNavEnabled("tables"), true);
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

describe("SSR & Static Regression Suite for #167 (CSP RollingNumber), #175 (Spaces Polish), #176 (Sidebar Footer)", () => {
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
    const routerSrc =
      fs.readFileSync(path.join(WEB_ROOT, "../server/internal/server/router.go"), "utf8") +
      "\n" +
      fs.readFileSync(path.join(WEB_ROOT, "../server/internal/server/router_spa.go"), "utf8");
    assert.match(routerSrc, /style-src 'self' 'nonce-/);
    assert.match(routerSrc, /style-src-attr 'unsafe-inline'/);
    assert.equal(
      /<style\b/i.test(kpiHtml),
      false,
      "Rendered KPI HTML must contain zero <style> tags forbidden by production Go style-src CSP",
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
