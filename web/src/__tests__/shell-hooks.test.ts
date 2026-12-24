import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import {
  BUILTIN_SHELL_PLUGIN_IDS,
  ShellContextProvider,
  ShellPluginRegistry,
  type ShellAuthContextValue,
  type ShellAuthSliceInput,
  type ShellCapabilitiesContextValue,
  type ShellNavigationContextValue,
  type ShellNavigationSliceInput,
  type ShellSpaceContextValue,
  type ShellSpaceSliceInput,
  type ShellViewRenderContext,
  shellPluginRegistry,
  useShellAuth,
  useShellCapabilities,
  useShellNavigation,
  useShellSpace,
} from "../shell/index.ts";
import {
  authorityTone,
  buildOrderedPackSections,
  computePackBudgetPercent,
  getMemberRoleKey,
  getMemoryKindKey,
  getMemoryStatusKey,
  getProjectStatusKey,
  getRelationKey,
  getSectionLabelKey,
  getSourceKindKey,
  memoryStatusTone,
  normalizeProjectTargetUri,
  projectStatusTone,
  slugifyNameClient,
} from "../components/projects/project-utils.ts";
import {
  buildClearRangePlan,
  buildInitialRowPayload,
  buildLiveSourceCells,
  buildNormalizedDiffRows,
  buildPasteMatrixPlan,
  computeDiffStats,
  formatSampleKitLabel,
} from "../components/tables/table-diff-utils.ts";
import type {
  AuthOrg,
  AuthUser,
  SpaceSummary,
  SystemUpdateStatus,
  TableField,
  TableRecord,
} from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

function createSampleSlices(): {
  auth: ShellAuthSliceInput;
  space: ShellSpaceSliceInput;
  navigation: ShellNavigationSliceInput;
  calls: Array<{ fn: string; args: unknown[] }>;
} {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const salesSpace: SpaceSummary = {
    id: "sp-1",
    slug: "sales",
    name: "Sales Vault",
    kind: "department",
    description: "Sales docs",
    mount_path: "/spaces/sales",
    created_at: "2026-01-01T00:00:00Z",
  };
  const engSpace: SpaceSummary = {
    id: "sp-2",
    slug: "eng",
    name: "Engineering Vault",
    kind: "department",
    description: "Engineering docs",
    mount_path: "/spaces/eng",
    created_at: "2026-01-02T00:00:00Z",
  };

  const auth: ShellAuthSliceInput = {
    auth: {
      user: {
        id: "u-owner",
        username: "founder",
        display_name: "Founder",
        role: "owner",
        must_change_password: false,
      } as AuthUser,
      org: {
        id: "org-1",
        name: "Acme Corp",
        base_currency: "EUR",
      } as AuthOrg,
    },
    authDisabled: false,
    sysInfo: null,
    updateStatus: {
      current_version: "0.3.0",
      latest_version: "0.3.1",
      update_available: true,
      urgency: "routine",
      banner_visible: true,
    } as SystemUpdateStatus,
    demoMode: false,
    setUpdateStatus: (st) => calls.push({ fn: "setUpdateStatus", args: [st] }),
    onAuthRevoked: () => calls.push({ fn: "onAuthRevoked", args: [] }),
    onSettingsSignOut: () => calls.push({ fn: "onSettingsSignOut", args: [] }),
    onProvidersChanged: (n) => calls.push({ fn: "onProvidersChanged", args: [n] }),
    onOrgUpdated: (o) => calls.push({ fn: "onOrgUpdated", args: [o] }),
    onUserUpdated: (u) => calls.push({ fn: "onUserUpdated", args: [u] }),
  };

  const space: ShellSpaceSliceInput = {
    spaces: [salesSpace, engSpace],
    selectedSpaceSlug: "sales",
    workspaceLoaded: true,
    apiError: null,
    setSelectedSpaceSlug: (slug) => calls.push({ fn: "setSelectedSpaceSlug", args: [slug] }),
    onOpenCreateSpace: () => calls.push({ fn: "onOpenCreateSpace", args: [] }),
    onRefreshWorkspace: async () => {
      calls.push({ fn: "onRefreshWorkspace", args: [] });
    },
    onWorkspaceChanged: () => calls.push({ fn: "onWorkspaceChanged", args: [] }),
    onRefreshPendingApprovals: () => calls.push({ fn: "onRefreshPendingApprovals", args: [] }),
  };

  const navigation: ShellNavigationSliceInput = {
    activeNav: "hub",
    vaultTargetFile: "docs/handbook.md",
    routeTargetId: "target-42",
    routeSubTarget: "rec-7",
    routeQuery: { prompt: "Review Q4", project: "prj-1", tab: "git", t: "02:05" },
    newChatCounter: 1,
    paletteOpen: false,
    shortcutsOpen: false,
    mobileNavOpen: false,
    mobileCaptureOpen: false,
    createSpaceOpen: false,
    setVaultTargetFile: (p) => calls.push({ fn: "setVaultTargetFile", args: [p] }),
    setRouteTargetId: (id) => calls.push({ fn: "setRouteTargetId", args: [id] }),
    setRouteQuery: (q) => calls.push({ fn: "setRouteQuery", args: [q] }),
    navigateTo: (nav, opts) => calls.push({ fn: "navigateTo", args: [nav, opts] }),
    syncHash: (route, opts) => calls.push({ fn: "syncHash", args: [route, opts] }),
    onNavigateUri: (uri) => calls.push({ fn: "onNavigateUri", args: [uri] }),
  };

  return { auth, space, navigation, calls };
}

/**
 * Minimal Node DOM shim allowing React 19 `createRoot` + `React.act` to run real multi-render
 * fiber reconciliation and verify slice memoization / zero-unnecessary-rerender guarantees.
 */
async function withReactTestRoot(
  fn: (api: {
    render: (el: React.ReactElement) => Promise<void>;
    act: typeof React.act;
  }) => Promise<void>,
): Promise<void> {
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");

  interface MockNode {
    nodeType: number;
    nodeName: string;
    tagName?: string;
    namespaceURI?: string;
    style?: Record<string, unknown>;
    childNodes: MockNode[];
    children: MockNode[];
    parentNode?: MockNode | null;
    ownerDocument: unknown;
    nodeValue?: string;
    data?: string;
    appendChild?: (child: MockNode) => MockNode;
    removeChild?: (child: MockNode) => MockNode;
    insertBefore?: (child: MockNode, before: MockNode | null) => MockNode;
    setAttribute?: () => void;
    removeAttribute?: () => void;
    addEventListener?: () => void;
    removeEventListener?: () => void;
  }

  const win = {
    HTMLIFrameElement: class {},
    Event: class {},
    event: undefined,
  };

  const makeElement = (tag: string, ownerDoc: unknown): MockNode => ({
    nodeType: 1,
    nodeName: tag,
    tagName: tag,
    namespaceURI: "http://www.w3.org/1999/xhtml",
    style: {},
    childNodes: [],
    children: [],
    parentNode: null,
    ownerDocument: ownerDoc,
    appendChild(child: MockNode) {
      this.childNodes.push(child);
      child.parentNode = this;
      return child;
    },
    removeChild(child: MockNode) {
      this.childNodes = this.childNodes.filter((n) => n !== child);
      child.parentNode = null;
      return child;
    },
    insertBefore(child: MockNode, before: MockNode | null) {
      const idx = before ? this.childNodes.indexOf(before) : -1;
      if (idx >= 0) {
        this.childNodes.splice(idx, 0, child);
      } else {
        this.childNodes.push(child);
      }
      child.parentNode = this;
      return child;
    },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    removeEventListener() {},
  });

  const doc: Record<string, unknown> = {
    nodeType: 9,
    defaultView: win,
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = makeElement("HTML", doc);
  doc.body = makeElement("BODY", doc);
  doc.createElement = (tag: string) => makeElement(tag.toUpperCase(), doc);
  doc.createElementNS = (_ns: string, tag: string) => makeElement(tag.toUpperCase(), doc);
  doc.createTextNode = (val: string): MockNode => ({
    nodeType: 3,
    nodeName: "#text",
    nodeValue: val,
    data: val,
    childNodes: [],
    children: [],
    ownerDocument: doc,
  });
  doc.createComment = (val: string): MockNode => ({
    nodeType: 8,
    nodeName: "#comment",
    nodeValue: val,
    data: val,
    childNodes: [],
    children: [],
    ownerDocument: doc,
  });

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "window", {
    value: win,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: doc,
    configurable: true,
    writable: true,
  });

  const container = (doc.createElement as (t: string) => Element)("div");
  const root = createRoot(container);

  try {
    await fn({
      act: React.act,
      render: async (el: React.ReactElement) => {
        await React.act(async () => {
          root.render(el);
        });
      },
    });
  } finally {
    await React.act(async () => {
      root.unmount();
    });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    if (prevWindow) {
      Object.defineProperty(globalThis, "window", prevWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
    if (prevDocument) {
      Object.defineProperty(globalThis, "document", prevDocument);
    } else {
      delete (globalThis as Record<string, unknown>).document;
    }
  }
}

describe("Issue #8 Granular Shell Context Hooks (useShellAuth, useShellSpace, useShellNavigation, useShellCapabilities)", () => {
  it("enforces clear missing-provider errors for auth/space/navigation and supports default vs strict capabilities hook", () => {
    const AuthProbe = () => {
      useShellAuth();
      return null;
    };
    const SpaceProbe = () => {
      useShellSpace();
      return null;
    };
    const NavProbe = () => {
      useShellNavigation();
      return null;
    };
    const StrictCapsProbe = () => {
      useShellCapabilities({ requireProvider: true });
      return null;
    };

    assert.throws(
      () => renderToStaticMarkup(React.createElement(AuthProbe)),
      /useShellAuth must be used within a ShellContextProvider/,
    );
    assert.throws(
      () => renderToStaticMarkup(React.createElement(SpaceProbe)),
      /useShellSpace must be used within a ShellContextProvider/,
    );
    assert.throws(
      () => renderToStaticMarkup(React.createElement(NavProbe)),
      /useShellNavigation must be used within a ShellContextProvider/,
    );
    assert.throws(
      () => renderToStaticMarkup(React.createElement(StrictCapsProbe)),
      /useShellCapabilities must be used within a ShellContextProvider/,
    );

    // Default capabilities fallback when rendered standalone outside ShellContextProvider
    let fallbackCaps = null as ShellCapabilitiesContextValue | null;
    const DefaultCapsProbe = () => {
      fallbackCaps = useShellCapabilities();
      return React.createElement("span", null, fallbackCaps.defaultNav);
    };
    const html = renderToStaticMarkup(React.createElement(DefaultCapsProbe));
    assert.ok(html.length > 0);
    assert.equal(fallbackCaps!.registry, shellPluginRegistry);
  });

  it("exposes complete auth, space, navigation, and scoped registry capability helpers", () => {
    const { auth, space, navigation, calls } = createSampleSlices();
    const scopedRegistry = new ShellPluginRegistry();
    scopedRegistry.applyUIManifest({
      profile: "enterprise",
      capabilities: { fts: true, refinery: true, rag_pgvector: false, custom_bi: true },
      extensions: [
        { slug: "ext-refinery", enabled: true },
        { slug: "mod-projects", enabled: true },
        { slug: "mod-meetings", enabled: false },
      ],
      slots: [
        {
          id: "nav.projects",
          slot: "nav.workspace",
          nav_key: "projects",
          title: "Projects",
        },
      ],
    });

    let capturedAuth = null as ShellAuthContextValue | null;
    let capturedSpace = null as ShellSpaceContextValue | null;
    let capturedNav = null as ShellNavigationContextValue | null;
    let capturedCaps = null as ShellCapabilitiesContextValue | null;

    function FullConsumer() {
      capturedAuth = useShellAuth();
      capturedSpace = useShellSpace();
      capturedNav = useShellNavigation();
      capturedCaps = useShellCapabilities({ requireProvider: true });
      return React.createElement("div", null, "OK");
    }

    renderToStaticMarkup(
      React.createElement(
        ShellContextProvider,
        { auth, space, navigation, registry: scopedRegistry },
        React.createElement(FullConsumer),
      ),
    );

    // Auth slice assertions
    assert.ok(capturedAuth);
    assert.equal(capturedAuth!.currentUserId, "u-owner");
    assert.equal(capturedAuth!.user?.username, "founder");
    assert.equal(capturedAuth!.org?.name, "Acme Corp");
    assert.equal(capturedAuth!.baseCurrency, "EUR");
    assert.equal(capturedAuth!.isAdmin, true);
    assert.equal(capturedAuth!.canReadSystemInfo, true);
    capturedAuth!.onSettingsSignOut();
    capturedAuth!.onProvidersChanged(3);
    assert.ok(calls.some((c) => c.fn === "onSettingsSignOut"));
    assert.ok(calls.some((c) => c.fn === "onProvidersChanged" && c.args[0] === 3));

    // Member (non-admin) role & null auth fallback
    let memberAuth = null as ShellAuthContextValue | null;
    renderToStaticMarkup(
      React.createElement(
        ShellContextProvider,
        {
          auth: {
            ...auth,
            auth: {
              user: { ...auth.auth!.user, role: "member" },
              org: { id: "org-2", name: "Team", base_currency: "" } as AuthOrg,
            },
          },
          space,
          navigation,
          registry: scopedRegistry,
        },
        React.createElement(() => {
          memberAuth = useShellAuth();
          return null;
        }),
      ),
    );
    assert.equal(memberAuth!.isAdmin, false);
    assert.equal(memberAuth!.canReadSystemInfo, false);
    assert.equal(memberAuth!.baseCurrency, "USD");

    // Space slice assertions (including automatic currentSpace resolution from selectedSpaceSlug)
    assert.ok(capturedSpace);
    assert.equal(capturedSpace!.currentSpace?.slug, "sales");
    assert.equal(capturedSpace!.spaces.length, 2);
    capturedSpace!.setSelectedSpaceSlug("eng");
    assert.ok(calls.some((c) => c.fn === "setSelectedSpaceSlug" && c.args[0] === "eng"));

    // Navigation slice assertions (including selectView alias)
    assert.ok(capturedNav);
    assert.equal(capturedNav!.activeNav, "hub");
    assert.equal(capturedNav!.routeTargetId, "target-42");
    assert.equal(capturedNav!.paletteOpen, false);
    capturedNav!.selectView("projects", { spaceSlug: "eng", target: "prj-9" });
    assert.ok(
      calls.some(
        (c) =>
          c.fn === "navigateTo" &&
          c.args[0] === "projects" &&
          (c.args[1] as { spaceSlug?: string })?.spaceSlug === "eng",
      ),
    );

    // Capabilities slice assertions (scoped to scopedRegistry, not global shellPluginRegistry)
    assert.ok(capturedCaps);
    assert.equal(capturedCaps!.registry, scopedRegistry);
    assert.equal(capturedCaps!.profile, "enterprise");
    assert.equal(capturedCaps!.hasCapability("refinery"), true);
    assert.equal(capturedCaps!.hasCapability("rag_pgvector"), false);
    assert.equal(capturedCaps!.hasCapability("custom_bi"), true);
    assert.equal(capturedCaps!.hasCapability(""), false);
    assert.equal(capturedCaps!.isExtensionEnabled("mod-meetings"), false);
    assert.equal(capturedCaps!.getVisibleSlots("nav.workspace").length, 1);

    scopedRegistry.reset();
  });

  it("isolates slice updates so navigation transitions do NOT re-render auth, space, or capabilities consumers", async () => {
    const base = createSampleSlices();
    const scopedRegistry = new ShellPluginRegistry();
    scopedRegistry.applyCapabilities({ fts: true });

    let authRenders = 0;
    let spaceRenders = 0;
    let navRenders = 0;
    let capsRenders = 0;

    let lastAuthRef: ShellAuthContextValue | null = null;
    let lastSpaceRef: ShellSpaceContextValue | null = null;
    let lastCapsRef: ShellCapabilitiesContextValue | null = null;

    const AuthConsumer = React.memo(function AuthConsumer() {
      lastAuthRef = useShellAuth();
      authRenders += 1;
      return null;
    });
    const SpaceConsumer = React.memo(function SpaceConsumer() {
      lastSpaceRef = useShellSpace();
      spaceRenders += 1;
      return null;
    });
    const NavConsumer = React.memo(function NavConsumer() {
      useShellNavigation();
      navRenders += 1;
      return null;
    });
    const CapsConsumer = React.memo(function CapsConsumer() {
      lastCapsRef = useShellCapabilities();
      capsRenders += 1;
      return null;
    });

    const staticChildren = React.createElement(
      React.Fragment,
      null,
      React.createElement(AuthConsumer),
      React.createElement(SpaceConsumer),
      React.createElement(NavConsumer),
      React.createElement(CapsConsumer),
    );

    let setNav!: (next: ShellNavigationSliceInput) => void;
    let setSpace!: (next: ShellSpaceSliceInput) => void;

    function Harness() {
      const [navState, _setNav] = React.useState(base.navigation);
      const [spaceState, _setSpace] = React.useState(base.space);
      setNav = _setNav;
      setSpace = _setSpace;
      // Intentionally pass fresh inline wrapper objects for auth & space to prove field-level memoization!
      return React.createElement(
        ShellContextProvider,
        {
          auth: { ...base.auth },
          space: { ...spaceState },
          navigation: { ...navState },
          registry: scopedRegistry,
        },
        staticChildren,
      );
    }

    await withReactTestRoot(async ({ render, act }) => {
      await render(React.createElement(Harness));
      assert.equal(authRenders, 1);
      assert.equal(spaceRenders, 1);
      assert.equal(navRenders, 1);
      assert.equal(capsRenders, 1);

      const initialAuthRef = lastAuthRef;
      const initialSpaceRef = lastSpaceRef;
      const initialCapsRef = lastCapsRef;

      // 1. Update ONLY navigation (hub -> projects -> tables): auth, space, and capabilities MUST NOT re-render!
      await act(async () => {
        setNav({ ...base.navigation, activeNav: "projects", routeTargetId: "prj-2" });
      });
      await act(async () => {
        setNav({ ...base.navigation, activeNav: "tables", routeTargetId: "tbl-9" });
      });

      assert.equal(navRenders, 3, "Navigation consumer should re-render on route changes");
      assert.equal(authRenders, 1, "Auth consumer MUST NOT re-render when navigation changes");
      assert.equal(spaceRenders, 1, "Space consumer MUST NOT re-render when navigation changes");
      assert.equal(
        capsRenders,
        1,
        "Capabilities consumer MUST NOT re-render when navigation changes",
      );
      assert.equal(lastAuthRef, initialAuthRef);
      assert.equal(lastSpaceRef, initialSpaceRef);
      assert.equal(lastCapsRef, initialCapsRef);

      // 2. Update ONLY space (sales -> eng): ONLY space consumer re-renders; auth, nav, capabilities stay at previous counts!
      await act(async () => {
        setSpace({ ...base.space, selectedSpaceSlug: "eng" });
      });
      assert.equal(spaceRenders, 2, "Space consumer should re-render when active space changes");
      assert.equal(authRenders, 1, "Auth consumer MUST NOT re-render when space changes");
      assert.equal(navRenders, 3, "Navigation consumer MUST NOT re-render when space changes");
      assert.equal(capsRenders, 1, "Capabilities consumer MUST NOT re-render when space changes");

      // 3. Mutate capabilities on scopedRegistry: ONLY capabilities consumer re-renders!
      await act(async () => {
        scopedRegistry.applyCapabilities({ refinery: true });
      });
      assert.equal(
        capsRenders,
        2,
        "Capabilities consumer should re-render on registry capability update",
      );
      assert.equal(authRenders, 1);
      assert.equal(spaceRenders, 2);
      assert.equal(navRenders, 3);
    });

    scopedRegistry.reset();
  });
});

describe("Issue #8 ShellViewHost + builtin-plugins zero-prop-drilling integration & legacy renderView compatibility", () => {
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

  it("verifies all 10 builtin routes expose hook-driven component slots and render through zero-prop <ShellViewHost /> as well as legacy renderView plugins", async () => {
    const [{ I18nProvider }, { ShellViewHost }, shellMod] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/shell/ShellViewHost.tsx") as Promise<{
        ShellViewHost: React.ComponentType<{ context?: ShellViewRenderContext }>;
      }>,
      vite.ssrLoadModule("/src/shell/index.ts") as Promise<typeof import("../shell/index.ts")>,
    ]);

    const scopedReg = new shellMod.ShellPluginRegistry();
    const disposeBuiltins = shellMod.registerBuiltinShellPlugins(scopedReg, {
      connectNavigation: false,
    });

    try {
      // 1. Every builtin route entry must define a hook-connected `component`
      assert.equal(BUILTIN_SHELL_PLUGIN_IDS.length, 11);
      const builtinRoutes = scopedReg.getAllRouteEntries();
      assert.equal(builtinRoutes.length, 11);
      for (const route of builtinRoutes) {
        assert.equal(
          typeof route.component,
          "function",
          `Builtin route ${route.id} must expose a hook-driven component`,
        );
      }

      // 2. Missing ShellContextProvider on zero-prop <ShellViewHost /> fails closed with descriptive error
      assert.throws(
        () =>
          renderToStaticMarkup(
            React.createElement(I18nProvider, null, React.createElement(ShellViewHost)),
          ),
        /must be used within a ShellContextProvider/,
      );

      // 3. Register a modern hook-based plugin (`component`) AND a legacy `renderView`-only plugin
      const customCtx = scopedReg.createPluginContext("test:hook-vs-legacy");
      customCtx.registerSlot({
        id: "route.hook_plugin",
        slot: "view.route",
        navKey: "hook_plugin" as never,
        order: 200,
        component: function HookPluginView() {
          const { currentUserId } = shellMod.useShellAuth();
          const { selectedSpaceSlug } = shellMod.useShellSpace();
          const { routeTargetId } = shellMod.useShellNavigation();
          return React.createElement(
            "div",
            { "data-testid": "hook-plugin-out" },
            `${currentUserId}:${selectedSpaceSlug}:${routeTargetId}`,
          );
        },
      });
      customCtx.registerSlot({
        id: "route.legacy_plugin",
        slot: "view.route",
        navKey: "legacy_plugin" as never,
        order: 210,
        renderView: (legacyCtx: ShellViewRenderContext) =>
          React.createElement(
            "div",
            { "data-testid": "legacy-plugin-out" },
            `legacy:${legacyCtx.selectedSpaceSlug}:${legacyCtx.routeSubTarget}`,
          ),
      });

      const slices = createSampleSlices();
      const renderZeroPropHost = (activeNav: string) =>
        renderToStaticMarkup(
          React.createElement(
            I18nProvider,
            null,
            React.createElement(
              shellMod.ShellContextProvider,
              {
                auth: slices.auth,
                space: slices.space,
                navigation: { ...slices.navigation, activeNav: activeNav as never },
                registry: scopedReg,
              },
              React.createElement(ShellViewHost),
            ),
          ),
        );

      const hookHtml = renderZeroPropHost("hook_plugin");
      assert.match(hookHtml, /u-owner:sales:target-42/);

      const legacyHtml = renderZeroPropHost("legacy_plugin");
      assert.match(legacyHtml, /legacy:sales:rec-7/);

      // 4. Builtin route ("projects" / "tables") renders via zero-prop <ShellViewHost /> inside ShellContextProvider
      const projectsBuiltinHtml = renderZeroPropHost("projects");
      assert.ok(projectsBuiltinHtml.length > 0);

      customCtx.dispose();
    } finally {
      disposeBuiltins();
      scopedReg.reset();
    }
  });
});

describe("Issue #8 ProjectsView & TablesView decomposition guardrails and extracted pure helpers", () => {
  it("enforces <= 600 LOC orchestrator ceilings on ProjectsView.tsx & TablesView.tsx and zero ShellViewRenderContext prop-drilling in ShellWorkspace.tsx", () => {
    const countLines = (relPath: string) =>
      fs.readFileSync(path.join(WEB_ROOT, relPath), "utf8").split("\n").length;

    const projectsLoc = countLines("src/components/ProjectsView.tsx");
    const tablesLoc = countLines("src/components/TablesView.tsx");
    assert.ok(
      projectsLoc <= 600,
      `Expected ProjectsView.tsx <= 600 LOC (< 800 ceiling), got ${projectsLoc}`,
    );
    assert.ok(
      tablesLoc <= 600,
      `Expected TablesView.tsx <= 600 LOC (< 800 ceiling), got ${tablesLoc}`,
    );

    const projectSubfiles = fs.readdirSync(path.join(WEB_ROOT, "src/components/projects"), {
      withFileTypes: true,
    });
    assert.ok(projectSubfiles.length >= 12);
    for (const entry of projectSubfiles) {
      if (!entry.isFile()) continue;
      const loc = countLines(path.join("src/components/projects", entry.name));
      assert.ok(
        loc <= 500,
        `Expected src/components/projects/${entry.name} <= 500 LOC, got ${loc}`,
      );
    }

    const newTableSubfiles = [
      "table-diff-utils.ts",
      "useTablesSpaceAndViews.ts",
      "useTableSchemaMutations.ts",
      "useTableRecordsAndBatches.ts",
      "useTableAiDiffBatches.ts",
      "TablesTopHeaderAndBanners.tsx",
      "TablesActionStrip.tsx",
      "TablesWorkspaceBody.tsx",
      "TablesLazyOverlays.tsx",
      "TablesCrudDialogs.tsx",
    ];
    for (const file of newTableSubfiles) {
      const loc = countLines(path.join("src/components/tables", file));
      assert.ok(loc <= 500, `Expected src/components/tables/${file} <= 500 LOC, got ${loc}`);
    }

    const appSrc = fs.readFileSync(path.join(WEB_ROOT, "src/App.tsx"), "utf8");
    const shellWorkspaceSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/shell/ShellWorkspace.tsx"),
      "utf8",
    );
    assert.ok(
      !appSrc.includes("ShellViewRenderContext") && !appSrc.includes("viewRenderContext"),
      "App.tsx must not construct or prop-drill ShellViewRenderContext",
    );
    assert.match(appSrc, /<ShellContextProvider[\s\S]*?<ShellWorkspace/);
    assert.match(shellWorkspaceSrc, /<ShellViewHost\s*\/>/);
  });

  it("verifies extracted ProjectsView pure helpers (slugify, fdb URI normalization, status/role/memory badges, and context pack ordering)", () => {
    assert.equal(
      slugifyNameClient("  Q4 Europe / Supply_Chain 2026!  "),
      "q4-europe-supply-chain-2026",
    );
    assert.equal(slugifyNameClient("///___---"), "");

    assert.equal(normalizeProjectTargetUri("   ", "sales"), null);
    assert.equal(normalizeProjectTargetUri("relative/path.md", "sales"), null);
    assert.equal(
      normalizeProjectTargetUri("fdb://sales/file/docs/q4.md", "eng"),
      "fdb://sales/vfs/file/docs/q4.md",
    );
    assert.equal(normalizeProjectTargetUri("fdb://sales/unknown", "sales"), null);

    assert.equal(projectStatusTone("paused"), "warning");
    assert.equal(projectStatusTone("archived"), "neutral");
    assert.equal(projectStatusTone("active"), "success");
    assert.equal(getProjectStatusKey("completed"), "projects.status.archived");
    assert.equal(getRelationKey("deliverable"), "projects.ext.relation.deliverable");
    assert.equal(getRelationKey("custom"), "projects.ext.relation.reference");
    assert.equal(getMemberRoleKey("owner"), "projects.ext.roleOwner");
    assert.equal(getMemberRoleKey("guest"), null);
    assert.equal(getSourceKindKey("table"), "projects.ext.sourceKind.table");
    assert.equal(memoryStatusTone("proposed"), "warning");
    assert.equal(memoryStatusTone("rejected"), "destructive");
    assert.equal(authorityTone("human"), "info");
    assert.equal(authorityTone("agent"), "ai");
    assert.equal(getMemoryKindKey("open_question"), "projects.memoryKind.open_question");
    assert.equal(getMemoryStatusKey("superseded"), "projects.memoryStatus.superseded");
    assert.equal(getSectionLabelKey("decisions"), "projects.pack.section.decisions");

    const ordered = buildOrderedPackSections({
      manifest: {
        project_id: "p1",
        space_slug: "sales",
        budget_tokens: 2000,
        used_tokens: 900,
        generated_at: "2026-01-01T00:00:00Z",
      },
      sections: [
        { name: "decisions", items: [], used_tokens: 400, budget_tokens: 600 },
        { name: "custom_extra", items: [], used_tokens: 500, budget_tokens: 500 },
      ],
    } as never);
    assert.equal(ordered[0]?.name, "brief");
    assert.equal(ordered[1]?.name, "decisions");
    assert.equal(ordered[ordered.length - 1]?.name, "custom_extra");
    assert.equal(
      computePackBudgetPercent({
        manifest: { budget_tokens: 2000, used_tokens: 900 },
        sections: [],
      } as never),
      45,
    );
  });

  it("verifies extracted TablesView pure helpers (sample kit label, initial row payload, paste/clear plans, diff normalization, and live source cells)", () => {
    assert.equal(formatSampleKitLabel("外贸报价单 / Trade Quote", true, "Fallback"), "外贸报价单");
    assert.equal(
      formatSampleKitLabel("外贸报价单 / Trade Quote", false, "Fallback"),
      "Trade Quote",
    );
    assert.equal(formatSampleKitLabel("", true, "Fallback"), "Fallback");

    const fields: TableField[] = [
      { id: "f1", table_id: "t1", field_key: "title", name: "Title", type: "text", position: 1 },
      {
        id: "f2",
        table_id: "t1",
        field_key: "status",
        name: "Status",
        type: "single_select",
        options: { choices: ["Draft", "Approved"] },
        position: 2,
      },
      {
        id: "f3",
        table_id: "t1",
        field_key: "done",
        name: "Done",
        type: "checkbox",
        position: 3,
      },
      {
        id: "f4",
        table_id: "t1",
        field_key: "total",
        name: "Total",
        type: "formula",
        options: { expression: "{qty}*10" },
        position: 4,
      },
    ];

    const initial = buildInitialRowPayload(fields, { title: "Order A", empty: "" });
    assert.deepEqual(initial, { status: "Draft", done: false, title: "Order A" });

    const records: TableRecord[] = [
      {
        id: "r1",
        table_id: "t1",
        auto_number: 1,
        data: { title: "Row 1", status: "Draft", done: false },
        data_version: 3,
        cell_sources: {
          title: { rel_path: "quotes/q1.pdf", page: 1, confidence: 0.62, reason: "Low OCR" },
        },
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "r2",
        table_id: "t1",
        auto_number: 2,
        locked: true,
        data: { title: "Locked Row", status: "Approved", done: true },
        data_version: 5,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    const pastePlan = buildPasteMatrixPlan(
      0,
      0,
      [
        ["Updated 1", "Approved", "true", "999"],
        ["Blocked", "Draft", "false", "111"],
      ],
      records,
      fields,
      new Map([["r1", 4]]),
    );
    assert.equal(pastePlan.valuesList.length, 1);
    assert.equal(pastePlan.valuesList[0]?.record_id, "r1");
    assert.equal(pastePlan.valuesList[0]?.expected_data_version, 4);
    assert.equal(pastePlan.writtenCells, 3);
    assert.equal(pastePlan.skippedReadOnly, 5);

    const clearPlan = buildClearRangePlan(
      { startRow: 1, startCol: 3, endRow: 0, endCol: 0 },
      records,
      fields,
      new Map(),
    );
    assert.equal(clearPlan.valuesList.length, 1);
    assert.equal(clearPlan.clearedCells, 3);
    assert.deepEqual(clearPlan.valuesList[0]?.data, {
      title: null,
      status: null,
      done: false,
    });

    const fieldMap = new Map(fields.map((f) => [f.field_key, f]));
    const diffRows = buildNormalizedDiffRows(
      {
        batch_id: "b-1",
        rows: [
          {
            record_id: "r1",
            action: "update",
            before_data: { title: "Row 1" },
            after_data: { title: "Row 1 Revised" },
            exceptions: [
              {
                field_key: "title",
                code: "MISMATCH",
                severity: "critical",
                message: "Mismatch",
                confidence: 0.6,
              },
            ],
          },
        ],
      },
      records,
      fieldMap,
      "en",
    );
    assert.equal(diffRows.length, 1);
    assert.equal(diffRows[0]?.rowLabel, "#1");
    const stats = computeDiffStats(diffRows);
    assert.equal(stats.total, 1);
    assert.equal(stats.exceptions, 1);
    assert.equal(stats.critical, 1);

    const liveCells = buildLiveSourceCells(records, fields, "en");
    assert.ok(liveCells.length >= 1);
    assert.equal(liveCells[0]?.rowLabel, "#1");
  });
});
