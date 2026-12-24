import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import { registerBuiltinShellPlugins } from "../shell/builtin-plugins.ts";
import { ShellPluginRegistry, type ShellViewRenderContext } from "../shell/plugin-registry.ts";
import type { SpaceSummary, SystemUpdateStatus } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

function makeMockShellViewContext(overrides: Partial<ShellViewRenderContext> = {}): {
  ctx: ShellViewRenderContext;
  calls: Array<{ fn: string; args: unknown[] }>;
} {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const space: SpaceSummary = {
    id: "sp-1",
    slug: "sales",
    name: "Sales Vault",
    kind: "department",
    description: "Sales docs",
    mount_path: "/spaces/sales",
    created_at: "2026-01-01T00:00:00Z",
  };
  const ctx: ShellViewRenderContext = {
    activeNav: "hub",
    spaces: [space],
    currentSpace: space,
    selectedSpaceSlug: "sales",
    workspaceLoaded: true,
    apiError: null,
    auth: {
      user: {
        id: "u-1",
        username: "admin",
        display_name: "Admin",
        role: "owner",
        must_change_password: false,
      },
      org: {
        id: "org-1",
        name: "Acme",
        base_currency: "EUR",
      },
    } as ShellViewRenderContext["auth"],
    authDisabled: false,
    canReadSystemInfo: true,
    sysInfo: null,
    updateStatus: {
      current_version: "0.3.0",
      latest_version: "0.3.1",
      update_available: true,
      urgency: "routine",
      banner_visible: true,
    } as SystemUpdateStatus,
    demoMode: false,
    vaultTargetFile: "docs/readme.md",
    routeTargetId: "target-1",
    routeSubTarget: "rec-9",
    routeQuery: { prompt: "Summarize Q4", project: "prj-7", tab: "git", t: "01:30" },
    newChatCounter: 3,
    setSelectedSpaceSlug: (slug) => calls.push({ fn: "setSelectedSpaceSlug", args: [slug] }),
    setVaultTargetFile: (p) => calls.push({ fn: "setVaultTargetFile", args: [p] }),
    setRouteTargetId: (id) => calls.push({ fn: "setRouteTargetId", args: [id] }),
    setRouteQuery: (q) => calls.push({ fn: "setRouteQuery", args: [q] }),
    setUpdateStatus: (st) => calls.push({ fn: "setUpdateStatus", args: [st] }),
    navigateTo: (nav, opts) => calls.push({ fn: "navigateTo", args: [nav, opts] }),
    syncHash: (route, opts) => calls.push({ fn: "syncHash", args: [route, opts] }),
    onNavigateUri: (uri) => calls.push({ fn: "onNavigateUri", args: [uri] }),
    onAuthRevoked: () => calls.push({ fn: "onAuthRevoked", args: [] }),
    onRefreshPendingApprovals: () => calls.push({ fn: "onRefreshPendingApprovals", args: [] }),
    onRefreshWorkspace: async () => {
      calls.push({ fn: "onRefreshWorkspace", args: [] });
    },
    onWorkspaceChanged: () => calls.push({ fn: "onWorkspaceChanged", args: [] }),
    onOpenCreateSpace: () => calls.push({ fn: "onOpenCreateSpace", args: [] }),
    onSettingsSignOut: () => calls.push({ fn: "onSettingsSignOut", args: [] }),
    onProvidersChanged: (n) => calls.push({ fn: "onProvidersChanged", args: [n] }),
    onOrgUpdated: (o) => calls.push({ fn: "onOrgUpdated", args: [o] }),
    onUserUpdated: (u) => calls.push({ fn: "onUserUpdated", args: [u] }),
    ...overrides,
  };
  return { ctx, calls };
}

describe("Issue #8 TDD Safety Net: ShellViewRenderContext prop-wiring contract across all 10 builtin view slots", () => {
  it("verifies every builtin route renderView(ctx) maps ShellViewRenderContext state & callbacks accurately", () => {
    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });

    try {
      const getProps = (navKey: string, ctx: ShellViewRenderContext): Record<string, unknown> => {
        const entry = registry.getRouteEntry(navKey);
        assert.ok(entry?.renderView, `Expected route slot ${navKey} to expose renderView`);
        const el = entry.renderView(ctx) as React.ReactElement<Record<string, unknown>> | null;
        assert.ok(
          el && typeof el === "object",
          `Expected ${navKey} renderView to return ReactElement`,
        );
        return el.props;
      };

      // 1. Hub
      {
        const { ctx, calls } = makeMockShellViewContext({ activeNav: "hub" });
        const props = getProps("hub", ctx);
        assert.equal(props.selectedSpaceSlug, "sales");
        assert.equal(props.initialConversationId, "target-1");
        assert.equal(props.initialPrompt, "Summarize Q4");
        assert.equal(props.initialProjectId, "prj-7");
        assert.equal(props.newChatTrigger, 3);
        (props.onSelectSpace as (s: string) => void)("ops");
        (props.onOpenSettings as () => void)();
        (props.onInitialConversationHandled as () => void)();
        (props.onInitialRouteQueryHandled as () => void)();
        (props.onActiveConversationChange as (id: string | null) => void)("conv-42");
        assert.deepEqual(calls, [
          { fn: "navigateTo", args: ["hub", { spaceSlug: "ops" }] },
          { fn: "navigateTo", args: ["settings", undefined] },
          { fn: "setRouteTargetId", args: [null] },
          { fn: "setRouteQuery", args: [null] },
          {
            fn: "syncHash",
            args: [{ nav: "hub", spaceSlug: "sales", target: "conv-42" }, { replace: true }],
          },
        ]);
      }

      // 2. Spaces (including null return when currentSpace is absent)
      {
        const { ctx: noSpaceCtx } = makeMockShellViewContext({
          activeNav: "spaces",
          currentSpace: undefined,
        });
        assert.equal(registry.getRouteEntry("spaces")?.renderView?.(noSpaceCtx), null);

        const { ctx, calls } = makeMockShellViewContext({ activeNav: "spaces" });
        const props = getProps("spaces", ctx);
        assert.equal((props.space as SpaceSummary).slug, "sales");
        assert.equal(props.currentUserId, "u-1");
        assert.equal(props.initialFilePath, "docs/readme.md");
        assert.equal(props.initialTab, "git");
        (props.onInitialFileHandled as () => void)();
        (props.onInitialTabHandled as () => void)();
        (props.onStartAgentInSpace as (s: string) => void)("sales");
        assert.deepEqual(calls, [
          { fn: "setVaultTargetFile", args: [null] },
          { fn: "setRouteQuery", args: [null] },
          { fn: "navigateTo", args: ["hub", { spaceSlug: "sales" }] },
        ]);
      }

      // 3. Projects
      {
        const { ctx, calls } = makeMockShellViewContext({ activeNav: "projects" });
        const props = getProps("projects", ctx);
        assert.equal(props.selectedSpaceSlug, "sales");
        assert.equal(props.currentUserId, "u-1");
        assert.equal(props.initialTargetId, "target-1");
        (props.onSelectSpace as (s: string) => void)("eng");
        (props.onInitialTargetHandled as () => void)();
        (props.onSelectedProjectChange as (id: string | null) => void)("prj-9");
        assert.deepEqual(calls, [
          { fn: "navigateTo", args: ["projects", { spaceSlug: "eng" }] },
          { fn: "setRouteTargetId", args: [null] },
          {
            fn: "syncHash",
            args: [{ nav: "projects", spaceSlug: "sales", target: "prj-9" }, { replace: true }],
          },
        ]);
      }

      // 4. Tables
      {
        const { ctx, calls } = makeMockShellViewContext({ activeNav: "tables" });
        const props = getProps("tables", ctx);
        assert.equal(props.initialTargetId, "target-1");
        assert.equal(props.initialRecordId, "rec-9");
        (props.onSelectSpace as (s: string) => void)("finance");
        (props.onOpenSourceFile as (slug: string, path: string) => void)("sales", "quotes/q4.pdf");
        (props.onSampleInstalled as () => void)();
        assert.deepEqual(calls, [
          { fn: "setSelectedSpaceSlug", args: ["finance"] },
          { fn: "navigateTo", args: ["spaces", { spaceSlug: "sales", target: "quotes/q4.pdf" }] },
          { fn: "onRefreshPendingApprovals", args: [] },
        ]);
      }

      // 5. Meetings (including routeTargetId -> routeQuery.id fallback & t/timestamp)
      {
        const { ctx } = makeMockShellViewContext({
          activeNav: "meetings",
          routeTargetId: null,
          routeQuery: { id: "mtg-5", timestamp: "04:20" },
        });
        const props = getProps("meetings", ctx);
        assert.equal(props.initialTargetId, "mtg-5");
        assert.equal(props.initialTimestamp, "04:20");
      }

      // 6. Approvals
      {
        const { ctx, calls } = makeMockShellViewContext({ activeNav: "approvals" });
        const props = getProps("approvals", ctx);
        assert.equal(props.initialTargetId, "target-1");
        (props.onApprovalsChanged as () => void)();
        (props.onGoToTables as () => void)();
        assert.deepEqual(calls, [
          { fn: "onRefreshPendingApprovals", args: [] },
          { fn: "navigateTo", args: ["tables", undefined] },
        ]);
      }

      // 7. Workflows
      {
        const { ctx, calls } = makeMockShellViewContext({ activeNav: "workflows" });
        const props = getProps("workflows", ctx);
        assert.equal(props.initialTargetId, "target-1");
        (props.onSelectSpace as (s: string) => void)("ops");
        (props.onApprovalsChanged as () => void)();
        assert.deepEqual(calls, [
          { fn: "setSelectedSpaceSlug", args: ["ops"] },
          { fn: "onRefreshPendingApprovals", args: [] },
        ]);
      }

      // 8. Dev Studio
      {
        const { ctx, calls } = makeMockShellViewContext({ activeNav: "dev_studio" });
        const props = getProps("dev_studio", ctx);
        assert.equal(props.initialTargetId, "target-1");
        (props.onSelectSpace as (s: string) => void)("dev");
        (props.onWorkspaceChanged as () => void)();
        assert.deepEqual(calls, [
          { fn: "setSelectedSpaceSlug", args: ["dev"] },
          { fn: "onWorkspaceChanged", args: [] },
        ]);
      }

      // 9. Dashboard
      {
        const { ctx, calls } = makeMockShellViewContext({ activeNav: "dashboard" });
        const props = getProps("dashboard", ctx);
        assert.equal(props.baseCurrencyFallback, "EUR");
        (props.onGoToApprovals as () => void)();
        assert.deepEqual(calls, [{ fn: "navigateTo", args: ["approvals", undefined] }]);
      }

      // 10. Settings (including canReadSystemInfo gating of updateStatus)
      {
        const { ctx: restrictedCtx } = makeMockShellViewContext({
          activeNav: "settings",
          canReadSystemInfo: false,
        });
        assert.equal(getProps("settings", restrictedCtx).updateStatus, null);

        const { ctx, calls } = makeMockShellViewContext({ activeNav: "settings" });
        const props = getProps("settings", ctx);
        assert.ok(props.updateStatus);
        assert.equal(props.initialTabQuery, "git");
        (props.onSignOut as () => void)();
        (props.onProvidersChanged as (n: number) => void)(2);
        assert.deepEqual(calls, [
          { fn: "onSettingsSignOut", args: [] },
          { fn: "onProvidersChanged", args: [2] },
        ]);
      }
    } finally {
      dispose();
    }
  });
});

describe("Issue #8 TDD Safety Net: Layer 3 Views & Extension Components SSR Rendering Contracts", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createServer({
      root: WEB_ROOT,
      logLevel: "error",
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: "custom",
    });
  });

  after(async () => {
    await vite?.close();
  });

  it("renders ProjectsView, TablesView, HubView, MeetingsView, WorkflowsView, and DevStudioView cleanly on SSR without browser-global crashes", async () => {
    const [
      { I18nProvider },
      { ProjectsView },
      { TablesView },
      { HubView },
      { MeetingsView },
      { WorkflowsView },
      { DevStudioView },
      registryMod,
    ] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/components/ProjectsView.tsx") as Promise<
        typeof import("../components/ProjectsView.tsx")
      >,
      vite.ssrLoadModule("/src/components/TablesView.tsx") as Promise<
        typeof import("../components/TablesView.tsx")
      >,
      vite.ssrLoadModule("/src/components/HubView.tsx") as Promise<
        typeof import("../components/HubView.tsx")
      >,
      vite.ssrLoadModule("/src/components/MeetingsView.tsx") as Promise<
        typeof import("../components/MeetingsView.tsx")
      >,
      vite.ssrLoadModule("/src/components/WorkflowsView.tsx") as Promise<
        typeof import("../components/WorkflowsView.tsx")
      >,
      vite.ssrLoadModule("/src/components/DevStudioView.tsx") as Promise<
        typeof import("../components/DevStudioView.tsx")
      >,
      vite.ssrLoadModule("/src/shell/plugin-registry.ts") as Promise<{
        shellPluginRegistry: ShellPluginRegistry;
      }>,
    ]);

    const reg = registryMod.shellPluginRegistry;
    reg.reset();
    reg.applyUIManifest({
      profile: "enterprise",
      capabilities: { fts: true, refinery: true, rag_pgvector: true },
      extensions: [
        { slug: "ext-conversations", enabled: true },
        { slug: "ext-vfs", enabled: true },
        { slug: "mod-projects", enabled: true },
        { slug: "mod-tables", enabled: true },
        { slug: "mod-meetings", enabled: true },
        { slug: "mod-workflows", enabled: true },
        { slug: "mod-dev-studio", enabled: true },
        { slug: "mod-agent-rooms", enabled: true },
        { slug: "mod-collab", enabled: true },
      ],
      slots: [],
    });

    const space: SpaceSummary = {
      id: "sp-1",
      slug: "sales",
      name: "Sales Vault",
      kind: "department",
      description: "Sales docs",
      mount_path: "/spaces/sales",
      created_at: "2026-01-01T00:00:00Z",
    };

    const wrap = (el: React.ReactElement) =>
      renderToStaticMarkup(React.createElement(I18nProvider, null, el));

    try {
      // Giant view #1: ProjectsView (3,668 LOC)
      const projectsHtml = wrap(
        React.createElement(ProjectsView, {
          spaces: [space],
          selectedSpaceSlug: "sales",
          currentUserId: "u-1",
          onSelectSpace: () => {},
        }),
      );
      assert.ok(projectsHtml.length > 200, "ProjectsView must render complete SSR shell");
      assert.match(projectsHtml, /nav\.projects|项目|Projects/);
      assert.match(projectsHtml, /Sales Vault/);

      // Giant view #2: TablesView (3,438 LOC)
      const tablesHtml = wrap(
        React.createElement(TablesView, {
          spaces: [space],
          selectedSpaceSlug: "sales",
          currentUserId: "u-1",
          onSelectSpace: () => {},
          onOpenSourceFile: () => {},
        }),
      );
      assert.ok(tablesHtml.length > 200, "TablesView must render complete SSR shell");
      assert.match(tablesHtml, /nav\.tables|tables\.|业务表|多维表|Tables/);

      // HubView (Conversations)
      const hubHtml = wrap(
        React.createElement(HubView, {
          spaces: [space],
          selectedSpaceSlug: "sales",
          onSelectSpace: () => {},
          sysInfo: null,
          onOpenSettings: () => {},
        }),
      );
      assert.ok(hubHtml.length > 200, "HubView must render complete SSR shell");

      // MeetingsView
      const meetingsHtml = wrap(
        React.createElement(MeetingsView, {
          spaces: [space],
          selectedSpaceSlug: "sales",
          currentUserId: "u-1",
          onSelectSpace: () => {},
        }),
      );
      assert.ok(meetingsHtml.length > 200, "MeetingsView must render complete SSR shell");
      assert.match(meetingsHtml, /nav\.meetings|meetings\.|会议|Meetings/);

      // WorkflowsView
      const workflowsHtml = wrap(
        React.createElement(WorkflowsView, {
          spaces: [space],
          selectedSpaceSlug: "sales",
          onSelectSpace: () => {},
        }),
      );
      assert.ok(workflowsHtml.length > 200, "WorkflowsView must render complete SSR shell");
      assert.match(workflowsHtml, /nav\.automations|workflows\.|自动化|Workflows|Automations/);

      // DevStudioView
      const devStudioHtml = wrap(
        React.createElement(DevStudioView, {
          spaces: [space],
          selectedSpaceSlug: "sales",
          onSelectSpace: () => {},
        }),
      );
      assert.ok(devStudioHtml.length > 200, "DevStudioView must render complete SSR shell");
      assert.match(devStudioHtml, /Plugin Center|插件中心/);
      assert.match(devStudioHtml, /Skills &amp; Tools|技能/);
    } finally {
      reg.reset();
    }
  });

  it("renders SettingsChannelsTab, CollabDrawer, ShellResourceDrawerHost, SpacesGitTab, SpacesCloudTab, and ConfigSchemaForm cleanly on SSR", async () => {
    const [
      { I18nProvider },
      { SettingsChannelsTab },
      { CollabDrawer },
      { ShellResourceDrawerHost },
      { SpacesGitTab },
      { SpacesCloudTab },
      { ConfigSchemaForm },
      registryMod,
    ] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/components/SettingsChannelsTab.tsx") as Promise<
        typeof import("../components/SettingsChannelsTab.tsx")
      >,
      vite.ssrLoadModule("/src/components/CollabDrawer.tsx") as Promise<
        typeof import("../components/CollabDrawer.tsx")
      >,
      vite.ssrLoadModule("/src/shell/ResourceDrawerHost.tsx") as Promise<
        typeof import("../shell/ResourceDrawerHost.tsx")
      >,
      vite.ssrLoadModule("/src/components/spaces/SpacesGitTab.tsx") as Promise<
        typeof import("../components/spaces/SpacesGitTab.tsx")
      >,
      vite.ssrLoadModule("/src/components/spaces/SpacesCloudTab.tsx") as Promise<
        typeof import("../components/spaces/SpacesCloudTab.tsx")
      >,
      vite.ssrLoadModule("/src/components/dev-studio/ConfigSchemaForm.tsx") as Promise<
        typeof import("../components/dev-studio/ConfigSchemaForm.tsx")
      >,
      vite.ssrLoadModule("/src/shell/plugin-registry.ts") as Promise<{
        shellPluginRegistry: ShellPluginRegistry;
      }>,
    ]);

    const reg = registryMod.shellPluginRegistry;
    reg.reset();

    const wrap = (el: React.ReactElement) =>
      renderToStaticMarkup(React.createElement(I18nProvider, null, el));

    try {
      // Channels tab renders built-in & official plugin channel cards + Mode A/B protocol rows
      const channelsHtml = wrap(React.createElement(SettingsChannelsTab, { refreshTick: 0 }));
      assert.ok(channelsHtml.length > 100);
      assert.match(channelsHtml, /settings\.channels\.wsEndpoint|Mode A/);
      assert.match(channelsHtml, /settings\.channels\.webhookEndpoint|Mode B/);

      // CollabDrawer closed vs open
      const closedCollab = wrap(
        React.createElement(CollabDrawer, {
          open: false,
          onClose: () => {},
          spaceSlug: "sales",
          targetUri: "fdb://sales/vfs/file/spec.md",
          targetTitle: "spec.md",
        }),
      );
      assert.equal(closedCollab.includes("spec.md"), false);

      // ShellResourceDrawerHost returns empty when no resource.drawer target is active
      const emptyDrawerHost = wrap(
        React.createElement(ShellResourceDrawerHost, {
          fallbackSpaceSlug: "sales",
          currentUserId: "u-1",
        }),
      );
      assert.equal(emptyDrawerHost, "");

      // SpacesGitTab & SpacesCloudTab
      const gitHtml = wrap(React.createElement(SpacesGitTab, { spaceSlug: "sales" }));
      assert.ok(gitHtml.length > 50);

      const cloudLocalOnlyHtml = wrap(
        React.createElement(SpacesCloudTab, {
          spaceSlug: "sales",
          isLocalOnlySpace: true,
          onOpenConflictFile: () => {},
        }),
      );
      assert.ok(cloudLocalOnlyHtml.length > 50);

      // ConfigSchemaForm enforces L0 progressive disclosure when > 4 fields & marks x-secret fields
      const schemaHtml = wrap(
        React.createElement(ConfigSchemaForm, {
          schema: {
            type: "object",
            required: ["app_key", "app_secret"],
            properties: {
              app_key: { type: "string", title: "App Key" },
              app_secret: { type: "string", title: "App Secret", "x-secret": true },
              webhook: { type: "string", title: "Webhook URL" },
              region: { type: "string", title: "Region", enum: ["cn", "us"] },
              timeout: { type: "integer", title: "Timeout" },
              dry_run: { type: "boolean", title: "Dry Run" },
            },
          },
          values: { app_key: "k1" },
          onChange: () => {},
          collapseOptional: true,
        }),
      );
      assert.match(schemaHtml, /App Key/);
      assert.match(schemaHtml, /App Secret/);
      assert.match(schemaHtml, /type="password"/);
    } finally {
      reg.reset();
    }
  });
});
