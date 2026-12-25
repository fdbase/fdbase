import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App } from "@/App";
import { clearEtagCache } from "@/lib/http";
import { I18nProvider } from "@/lib/i18n";
import { fdbUriToHashRoute, parseHashRoute, serializeHashRoute } from "@/lib/navigation";
import { resolvePostManifestHashRoute } from "@/shell/app-shell-utils";
import { registerBuiltinShellPlugins } from "@/shell/builtin-plugins";
import {
  IFRAME_RPC_CHANNEL,
  IFRAME_RPC_ROUTE_EVENT,
  IFRAME_SANDBOX_ATTR,
} from "@/shell/iframe-security";
import {
  ShellPluginRegistry,
  ShellRegistryContext,
  type ShellViewRenderContext,
  shellPluginRegistry,
} from "@/shell/plugin-registry";
import { ShellViewHost } from "@/shell/ShellViewHost";
import { ShellWorkspace } from "@/shell/ShellWorkspace";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "#/");
  clearEtagCache();
  shellPluginRegistry.reset();
  vi.restoreAllMocks();
});

function createRpcClient(port: MessagePort) {
  return (msg: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("RPC reply timed out")), 1500);
      const prevHandler = port.onmessage;
      port.onmessage = (evt: MessageEvent) => {
        const data = evt.data as Record<string, unknown>;
        if (data && data.id === msg.id) {
          clearTimeout(timer);
          port.onmessage = prevHandler;
          resolve(data);
        }
      };
      port.postMessage(msg);
    });
}

function makeViewRenderContext(
  overrides: Partial<ShellViewRenderContext> = {},
): ShellViewRenderContext {
  const spaces = [
    {
      id: "sp-eng",
      slug: "eng",
      name: "Engineering",
      kind: "department" as const,
      mount_path: "/spaces/eng",
      description: "",
      is_default: true,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    },
    {
      id: "sp-sales",
      slug: "sales",
      name: "Sales",
      kind: "department" as const,
      mount_path: "/spaces/sales",
      description: "",
      is_default: false,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    },
  ];
  return {
    activeNav: "ext-pm",
    spaces,
    currentSpace: spaces[0],
    selectedSpaceSlug: "eng",
    workspaceLoaded: true,
    apiError: null,
    auth: {
      user: {
        id: "u-1",
        org_id: "org-1",
        username: "admin",
        display_name: "Admin",
        role: "owner",
        locale: "en",
        timezone: "UTC",
        status: "active",
        must_change_password: false,
      },
      org: {
        id: "org-1",
        name: "FDBase",
        mode: "enterprise",
        base_currency: "USD",
        default_locale: "en",
        default_timezone: "UTC",
      },
    },
    authDisabled: false,
    canReadSystemInfo: true,
    sysInfo: null,
    updateStatus: null,
    demoMode: false,
    vaultTargetFile: null,
    routeTargetId: "boards/sprint-42",
    routeSubTarget: "card-7",
    routeQuery: { view: "kanban" },
    newChatCounter: 0,
    setSelectedSpaceSlug: vi.fn(),
    setVaultTargetFile: vi.fn(),
    setRouteTargetId: vi.fn(),
    setRouteQuery: vi.fn(),
    setUpdateStatus: vi.fn(),
    navigateTo: vi.fn(),
    syncHash: vi.fn(),
    onNavigateUri: vi.fn(),
    onAuthRevoked: vi.fn(),
    onRefreshPendingApprovals: vi.fn(),
    onRefreshWorkspace: vi.fn(async () => {}),
    onWorkspaceChanged: vi.fn(),
    onOpenCreateSpace: vi.fn(),
    onSettingsSignOut: vi.fn(),
    onProvidersChanged: vi.fn(),
    onOrgUpdated: vi.fn(),
    onUserUpdated: vi.fn(),
    ...overrides,
  };
}

describe("Issue #199: Web Shell L2 external plugin routing, metadata, iframe RPC & Stage 2 precedence", () => {
  it("Fix 1: resolves refresh/deep-link #/<external-nav>/<subpath> once ui-manifest loads without redirecting to defaultNav", async () => {
    const registry = new ShellPluginRegistry();
    const disposeBuiltins = registerBuiltinShellPlugins(registry, { connectNavigation: false });

    try {
      // Before ui-manifest loads, an external slug is flagged as unresolved while preserving subpath & query.
      const preManifest = parseHashRoute("#/pm-boards/sprint/42?space=eng&tab=kanban", registry);
      expect(preManifest.unresolvedSlug).toBe("pm-boards");
      expect(preManifest.spaceSlug).toBe("eng");
      expect(preManifest.target).toBe("sprint/42");
      expect(preManifest.query).toEqual({ tab: "kanban" });

      // Apply ui-manifest registering external plugin `ext-pm` under `fde` profile (where hub is disabled).
      registry.applyUIManifest({
        profile: "fde",
        extensions: [
          { slug: "ext-ontology", enabled: true },
          { slug: "ext-pm", enabled: true },
        ],
        slots: [
          {
            id: "nav.ext-pm",
            slot: "nav.workspace",
            extension: "ext-pm",
            nav_key: "ext-pm",
            title: "Project Management",
            path: "/pm-boards/*",
            order: 35,
          },
          {
            id: "route.ext-pm",
            slot: "view.route",
            extension: "ext-pm",
            nav_key: "ext-pm",
            title: "Project Management",
            path: "/pm-boards/*",
            render_tier: "l2_iframe",
            entry_url: "/apps/ext-pm/index.html",
            meta: {
              route_slugs: ["pm-boards", "pm"],
              full_height: true,
            },
          },
        ],
      });

      const snap = registry.getCapabilitiesSnapshot();
      expect(snap.defaultNav).toBe("ontology");
      expect(snap.isNavEnabled("ext-pm")).toBe(true);

      // Re-parsing deferred hash now resolves directly to external plugin route + subpath + query!
      const postResolved = resolvePostManifestHashRoute(
        "#/pm-boards/sprint/42?space=eng&tab=kanban",
        snap.isNavEnabled,
        snap.defaultNav,
        registry,
      );
      expect(postResolved).toEqual({
        kind: "resolved",
        slice: {
          activeNav: "ext-pm",
          spaceSlug: "eng",
          vaultTargetFile: null,
          routeTargetId: "sprint/42",
          routeSubTarget: null,
          routeQuery: { tab: "kanban" },
          lastVaultNav: null,
        },
      });

      // Multi-segment subpath round-trips cleanly through serializeHashRoute without escaping `/`.
      expect(
        serializeHashRoute(
          {
            nav: "ext-pm",
            spaceSlug: "eng",
            target: "sprint/42",
            query: { tab: "kanban" },
          },
          registry,
        ),
      ).toBe("#/pm-boards/sprint/42?tab=kanban&space=eng");

      // Truly unknown slug cleanly falls back to defaultNav.
      const unknown = resolvePostManifestHashRoute(
        "#/nonexistent-plugin/item",
        snap.isNavEnabled,
        snap.defaultNav,
        registry,
      );
      expect(unknown).toEqual({ kind: "fallback", nav: "ontology" });
    } finally {
      disposeBuiltins();
    }
  });

  it("Fix 1 (App integration): deep-linking #/<external-nav>/<subpath> mounts external iframe after bootstrap ui-manifest loads", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    window.history.replaceState(null, "", "#/pm-boards/sprint/42?space=eng&tab=kanban");

    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/shell/bootstrap") {
        return new Response(
          JSON.stringify({
            setup: { initialized: true, default_locale: "en", base_currency: "USD" },
            auth_disabled: true,
            spaces: [
              {
                id: "sp-eng",
                slug: "eng",
                name: "Engineering",
                kind: "department",
                mount_path: "/spaces/eng",
              },
            ],
            pending_approvals_count: 0,
            ui_manifest: {
              profile: "fde",
              capabilities: { fts: true },
              extensions: [
                { slug: "ext-ontology", enabled: true },
                { slug: "ext-pm", enabled: true },
              ],
              slots: [
                {
                  id: "nav.ext-pm",
                  slot: "nav.workspace",
                  extension: "ext-pm",
                  nav_key: "ext-pm",
                  title: "PM Workspace",
                  path: "/pm-boards/*",
                  order: 35,
                },
                {
                  id: "route.ext-pm",
                  slot: "view.route",
                  extension: "ext-pm",
                  nav_key: "ext-pm",
                  title: "PM Workspace",
                  path: "/pm-boards/*",
                  render_tier: "l2_iframe",
                  entry_url: "/apps/ext-pm/index.html",
                  meta: {
                    route_slugs: ["pm-boards", "pm"],
                    full_height: true,
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const { container, unmount } = render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );

    try {
      const iframe = await waitFor(
        () => {
          const el = container.querySelector("iframe");
          expect(el).not.toBeNull();
          return el as HTMLIFrameElement;
        },
        { timeout: 5000 },
      );

      expect(iframe.getAttribute("src")).toBe("/apps/ext-pm/index.html");
      expect(iframe.getAttribute("sandbox")).toBe(IFRAME_SANDBOX_ATTR);
      expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(window.location.hash).toBe("#/pm-boards/sprint/42?space=eng&tab=kanban");

      // Bind MessagePort and verify initial deep-link route state is exposed via get_context.
      const initTransfers: Array<{ transfer?: Transferable[] }> = [];
      Object.defineProperty(iframe, "contentWindow", {
        value: {
          postMessage(_p: unknown, _t: string, transfer?: Transferable[]) {
            initTransfers.push({ transfer });
          },
        } as unknown as Window,
        configurable: true,
      });
      fireEvent.load(iframe);

      const guestPort = initTransfers[0]?.transfer?.[0] as MessagePort;
      expect(guestPort).toBeDefined();
      try {
        const callRpc = createRpcClient(guestPort);
        const ctxReply = await callRpc({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "deep-link-ctx",
          method: "get_context",
        });
        expect(ctxReply.ok).toBe(true);
        expect(ctxReply.result).toMatchObject({
          navKey: "ext-pm",
          spaceSlug: "eng",
          routeTargetId: "sprint/42",
          routeSubTarget: null,
          routeQuery: { tab: "kanban" },
        });
      } finally {
        guestPort.close();
      }
    } finally {
      unmount();
    }
  });

  it("Fix 3 (App integration): sync_route updates host React route state without self-echo and browser Back hashchange pushes route_state_changed", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    window.history.replaceState(null, "", "#/pm-boards/sprint/1?space=eng");

    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/shell/bootstrap") {
        return new Response(
          JSON.stringify({
            setup: { initialized: true, default_locale: "en", base_currency: "USD" },
            auth_disabled: true,
            spaces: [
              {
                id: "sp-eng",
                slug: "eng",
                name: "Engineering",
                kind: "department",
                mount_path: "/spaces/eng",
              },
            ],
            pending_approvals_count: 0,
            ui_manifest: {
              profile: "fde",
              capabilities: { fts: true },
              extensions: [
                { slug: "ext-ontology", enabled: true },
                { slug: "ext-pm", enabled: true },
              ],
              slots: [
                {
                  id: "nav.ext-pm",
                  slot: "nav.workspace",
                  extension: "ext-pm",
                  nav_key: "ext-pm",
                  title: "PM Workspace",
                  path: "/pm-boards/*",
                  order: 35,
                },
                {
                  id: "route.ext-pm",
                  slot: "view.route",
                  extension: "ext-pm",
                  nav_key: "ext-pm",
                  title: "PM Workspace",
                  path: "/pm-boards/*",
                  render_tier: "l2_iframe",
                  entry_url: "/apps/ext-pm/index.html",
                  meta: {
                    route_slugs: ["pm-boards", "pm"],
                    full_height: true,
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const { container, unmount } = render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );

    try {
      const iframe = await waitFor(
        () => {
          const el = container.querySelector("iframe");
          expect(el).not.toBeNull();
          return el as HTMLIFrameElement;
        },
        { timeout: 5000 },
      );

      const initTransfers: Array<{ transfer?: Transferable[] }> = [];
      Object.defineProperty(iframe, "contentWindow", {
        value: {
          postMessage(_p: unknown, _t: string, transfer?: Transferable[]) {
            initTransfers.push({ transfer });
          },
        } as unknown as Window,
        configurable: true,
      });
      fireEvent.load(iframe);

      const guestPort = initTransfers[0]?.transfer?.[0] as MessagePort;
      expect(guestPort).toBeDefined();
      const pushedEvents: Array<Record<string, unknown>> = [];
      guestPort.onmessage = (evt: MessageEvent) => {
        const data = evt.data as Record<string, unknown>;
        if (data?.event) pushedEvents.push(data);
      };

      try {
        const callRpc = createRpcClient(guestPort);

        // 1. Initial deep-link state is sprint/1
        const beforeReply = await callRpc({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "app-r-1",
          method: "get_route_state",
        });
        expect(beforeReply.ok).toBe(true);
        expect(beforeReply.result).toEqual({
          navKey: "ext-pm",
          spaceSlug: "eng",
          routeTargetId: "sprint/1",
          routeSubTarget: null,
          routeQuery: null,
        });

        // 2. Iframe calls sync_route -> updates URL hash AND host React state without self-echo
        const syncReply = await callRpc({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "app-s-2",
          method: "sync_route",
          params: {
            target: "sprint/2",
            query: { view: "list" },
            replace: false,
          },
        });
        expect(syncReply.ok).toBe(true);
        expect(window.location.hash).toBe("#/pm-boards/sprint/2?view=list&space=eng");

        // Subsequent get_route_state & get_context immediately reflect sprint/2 + query
        const afterSyncRoute = await callRpc({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "app-r-2",
          method: "get_route_state",
        });
        expect(afterSyncRoute.result).toEqual({
          navKey: "ext-pm",
          spaceSlug: "eng",
          routeTargetId: "sprint/2",
          routeSubTarget: null,
          routeQuery: { view: "list" },
        });
        const afterSyncCtx = await callRpc({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "app-c-2",
          method: "get_context",
        });
        expect(afterSyncCtx.result).toMatchObject({
          navKey: "ext-pm",
          spaceSlug: "eng",
          routeTargetId: "sprint/2",
          routeSubTarget: null,
          routeQuery: { view: "list" },
        });

        // Allow React commit flush and verify the iframe was NOT echoed its own sync_route
        await new Promise((r) => setTimeout(r, 30));
        expect(pushedEvents.filter((e) => e.event === IFRAME_RPC_ROUTE_EVENT)).toHaveLength(0);

        // 3. Simulated browser Back hashchange back to sprint/1 pushes route_state_changed!
        window.history.replaceState(null, "", "#/pm-boards/sprint/1?space=eng");
        window.dispatchEvent(new Event("hashchange"));

        await waitFor(() => {
          expect(pushedEvents.some((e) => e.event === IFRAME_RPC_ROUTE_EVENT)).toBe(true);
        });
        const backEvt = pushedEvents.find((e) => e.event === IFRAME_RPC_ROUTE_EVENT);
        expect(backEvt?.params).toEqual({
          navKey: "ext-pm",
          spaceSlug: "eng",
          routeTargetId: "sprint/1",
          routeSubTarget: null,
          routeQuery: null,
        });

        const afterBackRoute = await callRpc({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "app-r-3",
          method: "get_route_state",
        });
        expect(afterBackRoute.result).toEqual({
          navKey: "ext-pm",
          spaceSlug: "eng",
          routeTargetId: "sprint/1",
          routeSubTarget: null,
          routeQuery: null,
        });
      } finally {
        guestPort.close();
      }
    } finally {
      unmount();
    }
  });

  it("Fix 2: preserves remote ui-manifest metadata (routeSlugs, uriProviders, uriKinds, layout hints), handles `/` paths, and resolves nav slugs across nav & view slots", () => {
    const registry = new ShellPluginRegistry();
    registry.applyUIManifest({
      profile: "workspace",
      extensions: [
        { slug: "ext-pm", enabled: true },
        { slug: "ext-nav-only", enabled: true },
        { slug: "ext-projects", enabled: true },
      ],
      slots: [
        {
          id: "route.pm",
          slot: "view.route",
          extension: "ext-pm",
          nav_key: "ext_pm",
          title: "PM",
          path: "/pm/boards",
          uri_pattern: "fdb://*/ext:pm/issue/*",
          render_tier: "l2_iframe",
          entry_url: "/apps/ext-pm/index.html",
          meta: {
            route_slugs: ["pm-app", "/pm-legacy/"],
            uri_providers: ["ext:pm-alias"],
            uri_kinds: ["issue"],
            full_height: true,
            show_header_space_context: true,
            max_width_class: "mx-auto w-full max-w-[1440px]",
            keep_nav_on_space_switch: true,
          },
        },
        {
          // Nav-only external plugin (no separate view.route slot) with nested path & route_slugs
          id: "nav.nav-only",
          slot: "nav.workspace",
          extension: "ext-nav-only",
          nav_key: "crm_ops",
          title: "CRM Ops",
          path: "/crm/pipeline",
          render_tier: "l2_iframe",
          entry_url: "/apps/ext-nav-only/index.html",
          meta: {
            route_slugs: ["crm-ops"],
            full_height: true,
            max_width_class: "invalid<script>",
          },
        },
        {
          // Path with wildcard `/` maps to canonical navKey `projects` when nav_key is omitted
          id: "route.projects-wildcard",
          slot: "view.route",
          extension: "ext-projects",
          path: "/projects/*",
          render_tier: "l2_iframe",
          entry_url: "/apps/ext-projects/index.html",
        },
      ],
    });

    const pmRoute = registry.getRouteEntry("ext_pm");
    expect(pmRoute).toBeDefined();
    expect(pmRoute?.routeSlugs).toEqual(["pm-app", "pm-legacy", "pm"]);
    expect(pmRoute?.uriProviders).toEqual(["ext:pm-alias", "ext:pm"]);
    expect(pmRoute?.uriKinds).toEqual(["issue"]);
    expect(pmRoute?.fullHeight).toBe(true);
    expect(pmRoute?.showHeaderSpaceContext).toBe(true);
    expect(pmRoute?.maxWidthClass).toBe("mx-auto w-full max-w-[1440px]");
    expect(pmRoute?.keepNavOnSpaceSwitch).toBe(true);

    // resolveNavFromSlug checks routeSlugs, path roots, AND nav.workspace slots (not only view.route)
    expect(registry.resolveNavFromSlug("pm-app")).toBe("ext_pm");
    expect(registry.resolveNavFromSlug("pm-legacy")).toBe("ext_pm");
    expect(registry.resolveNavFromSlug("pm")).toBe("ext_pm");
    expect(registry.resolveNavFromSlug("crm-ops")).toBe("crm_ops");
    expect(registry.resolveNavFromSlug("crm")).toBe("crm_ops");
    expect(registry.getSlugForNav("ext_pm")).toBe("pm-app");
    expect(registry.getSlugForNav("crm_ops")).toBe("crm-ops");

    // Path containing `/` (`"/projects/*"`) resolves cleanly to canonical navKey `projects`.
    const projectsRoute = registry.getRouteEntry("projects");
    expect(projectsRoute?.id).toBe("route.projects-wildcard");
    expect(projectsRoute?.routeSlugs).toEqual(["projects"]);

    // Unsafe max_width_class is rejected/sanitized.
    const crmNav = registry.getVisibleSlots("nav.workspace").find((s) => s.navKey === "crm_ops");
    expect(crmNav?.maxWidthClass).toBeUndefined();

    // fdb:// URI routes to external plugin via preserved uriProviders from meta + uri_pattern.
    expect(fdbUriToHashRoute("fdb://eng/ext:pm/issue/ISS-9", "eng", registry)).toEqual({
      nav: "ext_pm",
      spaceSlug: "eng",
      target: "ISS-9",
      subTarget: undefined,
      query: undefined,
    });
  });

  it("Fix 3: bidirectionally syncs iframe sub-routes via rpcContext and honors fullHeight layout with strict sandbox", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const registry = new ShellPluginRegistry();
    registry.applyUIManifest({
      profile: "workspace",
      extensions: [
        { slug: "ext-pm", enabled: true },
        { slug: "ext-doc", enabled: true },
      ],
      slots: [
        {
          id: "nav.ext-pm",
          slot: "nav.workspace",
          extension: "ext-pm",
          nav_key: "ext-pm",
          title: "PM",
          order: 10,
        },
        {
          id: "route.ext-pm",
          slot: "view.route",
          extension: "ext-pm",
          nav_key: "ext-pm",
          title: "PM Board",
          render_tier: "l2_iframe",
          entry_url: "/apps/ext-pm/index.html",
          meta: {
            full_height: true,
            show_header_space_context: true,
            max_width_class: "max-w-[1600px]",
          },
        },
        {
          id: "route.ext-doc",
          slot: "view.route",
          extension: "ext-doc",
          nav_key: "ext-doc",
          title: "Docs Scrollable",
          render_tier: "l2_iframe",
          entry_url: "/apps/ext-doc/index.html",
          meta: {
            full_height: false,
          },
        },
      ],
    });

    const syncHashMock = vi.fn();
    const initialCtx = makeViewRenderContext({
      activeNav: "ext-pm",
      routeTargetId: "boards/sprint-1",
      routeSubTarget: "task-9",
      routeQuery: { filter: "mine" },
      syncHash: syncHashMock,
    });

    const workspaceProps = {
      retryingWorkspace: false,
      appVersionDisplay: "0.3.0",
      showL2SecurityBanner: false,
      deferringSecurityBanner: false,
      badgeContext: {
        pendingApprovalsCount: 0,
        showL0UpdateDot: false,
        hasSecurityUpdateAlert: false,
      },
      inDesktop: false,
      hasTopChrome: false,
      macDesktop: false,
      isApplePlatform: false,
      desktopAppInfo: null,
      desktopServer: null,
      sidebarCollapsed: false,
      lastVaultNav: "spaces" as const,
      mobileCaptureMounted: false,
      paletteMounted: false,
      paletteTriggerSource: "pointer" as const,
      shortcutsMounted: false,
      colorMode: "light" as const,
      onSetColorMode: vi.fn(),
      onCycleColorMode: vi.fn(),
      onSetMobileCaptureOpen: vi.fn(),
      onSetPaletteOpen: vi.fn(),
      onSetShortcutsOpen: vi.fn(),
      onSetCreateOpen: vi.fn(),
      onSpaceCreated: vi.fn(async () => {}),
      onToggleSidebarCollapsed: vi.fn(),
      onDismissApiError: vi.fn(),
      onDeferSecurityBanner: vi.fn(),
      onOpenDesktopServerLauncher: vi.fn(),
      onOpenDesktopPreferences: vi.fn(),
      onSignOut: vi.fn(async () => {}),
      onNewChat: vi.fn(),
    };

    const { container, rerender, unmount } = render(
      <ShellRegistryContext.Provider value={registry}>
        <I18nProvider>
          <ShellWorkspace {...workspaceProps} viewRenderContext={initialCtx} />
        </I18nProvider>
      </ShellRegistryContext.Provider>,
    );

    try {
      const iframe = container.querySelector("iframe") as HTMLIFrameElement;
      expect(iframe).not.toBeNull();
      // Strict sandbox isolation: NO allow-same-origin
      expect(iframe.getAttribute("sandbox")).toBe(IFRAME_SANDBOX_ATTR);
      expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(iframe.getAttribute("title")).toBe("PM Board");

      // Full-height layout honored on ShellWorkspace <main> AND iframe
      const mainEl = container.querySelector("main") as HTMLElement;
      expect(mainEl.className).toContain("overflow-hidden");
      expect(mainEl.className).toContain("min-h-0");
      expect(iframe.className).toContain("h-full");
      expect(iframe.className).toContain("min-h-0");

      // Bind MessagePort to verify bidirectional route RPC
      const initTransfers: Array<{ transfer?: Transferable[] }> = [];
      Object.defineProperty(iframe, "contentWindow", {
        value: {
          postMessage(_p: unknown, _t: string, transfer?: Transferable[]) {
            initTransfers.push({ transfer });
          },
        } as unknown as Window,
        configurable: true,
      });
      fireEvent.load(iframe);

      const guestPort = initTransfers[0]?.transfer?.[0] as MessagePort;
      expect(guestPort).toBeDefined();
      const pushedEvents: Array<Record<string, unknown>> = [];
      guestPort.onmessage = (evt: MessageEvent) => {
        const data = evt.data as Record<string, unknown>;
        if (data?.event) pushedEvents.push(data);
      };

      try {
        const callRpc = createRpcClient(guestPort);

        // 1. Pull route state via get_route_state & get_context
        const routeReply = await callRpc({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "r-1",
          method: "get_route_state",
        });
        expect(routeReply.ok).toBe(true);
        expect(routeReply.result).toEqual({
          navKey: "ext-pm",
          spaceSlug: "eng",
          routeTargetId: "boards/sprint-1",
          routeSubTarget: "task-9",
          routeQuery: { filter: "mine" },
        });

        // 2. Iframe -> Host sub-route sync via sync_route (bound to own navKey)
        const syncReply = await callRpc({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "s-1",
          method: "sync_route",
          params: {
            target: "boards/sprint-2",
            subTarget: "task-18",
            query: { filter: "all", sort: "priority" },
            replace: false,
          },
        });
        expect(syncReply.ok).toBe(true);
        expect(syncHashMock).toHaveBeenCalledWith(
          {
            nav: "ext-pm",
            spaceSlug: "eng",
            target: "boards/sprint-2",
            subTarget: "task-18",
            query: { filter: "all", sort: "priority" },
          },
          { replace: false },
        );

        // 3. Reject unsafe traversal / injection sub-route payloads fail-closed
        const badSync = await callRpc({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "s-bad",
          method: "sync_route",
          params: { target: "../settings/tokens" },
        });
        expect(badSync.ok).toBe(false);
        expect(badSync.error).toBe("INVALID_ROUTE");
        expect(syncHashMock).toHaveBeenCalledTimes(1);

        // 4. Host -> Iframe live route push on browser back/forward or space change
        rerender(
          <ShellRegistryContext.Provider value={registry}>
            <I18nProvider>
              <ShellWorkspace
                {...workspaceProps}
                viewRenderContext={makeViewRenderContext({
                  activeNav: "ext-pm",
                  routeTargetId: "boards/sprint-3",
                  routeSubTarget: null,
                  routeQuery: { filter: "urgent" },
                  syncHash: syncHashMock,
                })}
              />
            </I18nProvider>
          </ShellRegistryContext.Provider>,
        );

        await waitFor(() => {
          expect(pushedEvents.some((e) => e.event === IFRAME_RPC_ROUTE_EVENT)).toBe(true);
        });
        const routeEvt = pushedEvents.find((e) => e.event === IFRAME_RPC_ROUTE_EVENT);
        expect(routeEvt?.params).toEqual({
          navKey: "ext-pm",
          spaceSlug: "eng",
          routeTargetId: "boards/sprint-3",
          routeSubTarget: null,
          routeQuery: { filter: "urgent" },
        });

        // 5. Explicit `full_height: false` opts out of full-height mode cleanly
        rerender(
          <ShellRegistryContext.Provider value={registry}>
            <I18nProvider>
              <ShellWorkspace
                {...workspaceProps}
                viewRenderContext={makeViewRenderContext({
                  activeNav: "ext-doc",
                  routeTargetId: null,
                  routeSubTarget: null,
                  routeQuery: null,
                  syncHash: syncHashMock,
                })}
              />
            </I18nProvider>
          </ShellRegistryContext.Provider>,
        );
        expect(mainEl.className).toContain("overflow-y-auto");
      } finally {
        guestPort.close();
      }
    } finally {
      unmount();
    }
  });

  it("Fix 4: supports configurable Stage 2 precedence so external plugin views can override colliding built-in navKey views", () => {
    const registry = new ShellPluginRegistry();
    const disposeBuiltins = registerBuiltinShellPlugins(registry, { connectNavigation: false });

    try {
      // 1. Default precedence ("builtin"): built-in React view wins on `projects` collision
      registry.applyUIManifest({
        profile: "enterprise",
        extensions: [
          { slug: "mod-projects", enabled: true },
          { slug: "ext-projects", enabled: true },
        ],
        slots: [
          {
            id: "route.ext-projects",
            slot: "view.route",
            extension: "ext-projects",
            nav_key: "projects",
            title: "External Projects",
            render_tier: "l2_iframe",
            entry_url: "/apps/ext-projects/index.html",
            meta: {
              route_slugs: ["projects-v2"],
              uri_providers: ["ext:projects-v2"],
              full_height: true,
            },
          },
        ],
      });

      const defaultRoute = registry.getRouteEntry("projects");
      expect(defaultRoute?.renderTier).toBe("builtin");
      expect(typeof defaultRoute?.component).toBe("function");

      // 2. Per-slot `override_builtin: true` overrides built-in React view and renders sandboxed iframe
      registry.applyUIManifest({
        profile: "enterprise",
        extensions: [
          { slug: "mod-projects", enabled: true },
          { slug: "ext-projects", enabled: true },
        ],
        slots: [
          {
            id: "route.ext-projects",
            slot: "view.route",
            extension: "ext-projects",
            nav_key: "projects",
            title: "External Projects",
            render_tier: "l2_iframe",
            entry_url: "/apps/ext-projects/index.html",
            meta: {
              override_builtin: true,
              route_slugs: ["projects-v2"],
              uri_providers: ["ext:projects-v2"],
              full_height: true,
            },
          },
        ],
      });

      const overrideRoute = registry.getRouteEntry("projects");
      expect(overrideRoute?.pluginId).toBe("manifest:remote");
      expect(overrideRoute?.renderTier).toBe("l2_iframe");
      expect(overrideRoute?.entryUrl).toBe("/apps/ext-projects/index.html");
      expect(overrideRoute?.extensionSlug).toBe("ext-projects");
      expect(overrideRoute?.component).toBeUndefined();
      // Built-in routing metadata is preserved alongside remote aliases
      expect(overrideRoute?.routeSlugs).toEqual(["projects-v2", "projects"]);
      expect(overrideRoute?.uriProviders).toContain("ext:projects-v2");
      expect(overrideRoute?.uriProviders).toContain("projects");
      expect(overrideRoute?.uriKinds).toContain("project");

      // ShellViewHost mounts the external sandboxed iframe (NOT the built-in React view)
      const { container, unmount } = render(
        <ShellRegistryContext.Provider value={registry}>
          <I18nProvider>
            <ShellViewHost context={makeViewRenderContext({ activeNav: "projects" })} />
          </I18nProvider>
        </ShellRegistryContext.Provider>,
      );
      try {
        const iframe = container.querySelector("iframe") as HTMLIFrameElement;
        expect(iframe).not.toBeNull();
        expect(iframe.getAttribute("src")).toBe("/apps/ext-projects/index.html");
        expect(iframe.getAttribute("sandbox")).toBe(IFRAME_SANDBOX_ATTR);
        expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
      } finally {
        unmount();
      }

      // 3. Manifest-level `remote_view_overrides` and `prefer_remote_views` + registry `setRemoteSlotPrecedence`
      registry.applyUIManifest({
        profile: "enterprise",
        remote_view_overrides: ["projects"],
        extensions: [
          { slug: "mod-projects", enabled: true },
          { slug: "ext-projects", enabled: true },
          { slug: "mod-meetings", enabled: true },
          { slug: "ext-meetings", enabled: true },
        ],
        slots: [
          {
            id: "route.ext-projects",
            slot: "view.route",
            extension: "ext-projects",
            nav_key: "projects",
            render_tier: "l2_iframe",
            entry_url: "/apps/ext-projects/index.html",
          },
          {
            id: "route.ext-meetings",
            slot: "view.route",
            extension: "ext-meetings",
            nav_key: "meetings",
            render_tier: "l2_iframe",
            entry_url: "/apps/ext-meetings/index.html",
          },
          {
            // Metadata-only stub without a remote renderer must NEVER clobber built-in tables
            id: "route.stub-tables",
            slot: "view.route",
            extension: "ext-tables-meta",
            nav_key: "tables",
            meta: { override_builtin: true },
          },
        ],
      });

      expect(registry.getRouteEntry("projects")?.renderTier).toBe("l2_iframe");
      expect(registry.getRouteEntry("meetings")?.renderTier).toBe("builtin");
      expect(registry.getRouteEntry("tables")?.renderTier).toBe("builtin");

      // Switching global registry precedence to `"remote"` promotes meetings too while keeping stub-safe tables
      registry.setRemoteSlotPrecedence("remote");
      expect(registry.getRemoteSlotPrecedence()).toBe("remote");
      expect(registry.getRouteEntry("meetings")?.renderTier).toBe("l2_iframe");
      expect(registry.getRouteEntry("tables")?.renderTier).toBe("builtin");

      registry.setRemoteSlotPrecedence("builtin");
      expect(registry.getRouteEntry("meetings")?.renderTier).toBe("builtin");
    } finally {
      disposeBuiltins();
    }
  });
});
