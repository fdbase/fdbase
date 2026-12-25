import { fireEvent, render, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App } from "@/App";
import { useShellNavigation } from "@/hooks/useShellNavigation";
import { clearEtagCache } from "@/lib/http";
import { I18nProvider } from "@/lib/i18n";
import {
  fdbUriToHashRoute,
  parseHashRoute,
  registerNavigationResolver,
  serializeHashRoute,
} from "@/lib/navigation";
import { hasUnresolvedHashRoute, reparseHashAfterManifestLoad } from "@/shell/app-shell-utils";
import { registerBuiltinShellPlugins } from "@/shell/builtin-plugins";
import {
  IFRAME_RPC_CHANNEL,
  IFRAME_RPC_ROUTE_EVENT,
  IFRAME_SANDBOX_ATTR,
  dispatchIframeRpcPortMessage,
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
  clearEtagCache();
  window.localStorage.clear();
  window.history.replaceState(null, "", "#/");
  shellPluginRegistry.reset();
  vi.restoreAllMocks();
});

function createRpcClient(port: MessagePort) {
  return (msg: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("RPC reply timed out")), 1500);
      const prev = port.onmessage;
      port.onmessage = (evt: MessageEvent) => {
        const data = evt.data as Record<string, unknown>;
        if (data && data.id === msg.id) {
          clearTimeout(timer);
          port.onmessage = prev;
          resolve(data);
        }
      };
      port.postMessage(msg);
    });
}

function makeViewRenderContext(
  overrides: Partial<ShellViewRenderContext> = {},
): ShellViewRenderContext {
  const space = {
    id: "sp-1",
    slug: "eng",
    name: "Engineering",
    kind: "department" as const,
    mount_path: "/spaces/eng",
    description: "",
    is_default: true,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
  const space2 = {
    ...space,
    id: "sp-2",
    slug: "sales",
    name: "Sales",
    mount_path: "/spaces/sales",
    is_default: false,
  };
  return {
    activeNav: "ext_pm",
    spaces: [space, space2],
    currentSpace: space,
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
    routeTargetId: null,
    routeSubTarget: null,
    routeQuery: null,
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

describe("Issue #199: Web Shell L2 external plugin routing, metadata, iframe sync & precedence", () => {
  it("preserves remote manifest metadata (multi-segment path, routeSlugs, uriProviders, uriKinds, layout) and resolves nav-only slots", () => {
    const registry = new ShellPluginRegistry();
    const disposeNav = registerNavigationResolver({
      resolveNavFromSlug: (slug) => registry.resolveNavFromSlug(slug),
      getSlugForNav: (nav) => registry.getSlugForNav(nav),
      getHashFormatForNav: (nav) => registry.getHashFormatForNav(nav),
      resolveRouteForFdbUri: (parsed, fallback) => registry.resolveRouteForFdbUri(parsed, fallback),
      getDefaultNav: () => registry.getCapabilitiesSnapshot().defaultNav,
    });

    try {
      registry.applyUIManifest({
        profile: "workspace",
        extensions: [
          { slug: "ext-pm", enabled: true },
          { slug: "ext-calendar", enabled: true },
          { slug: "ext-crm", enabled: true },
        ],
        slots: [
          {
            id: "route-pm",
            slot: "view.route",
            extension: "ext-pm",
            nav_key: "ext_pm",
            title: "PM",
            title_zh: "项目管理",
            path: "/pm/boards",
            uri_pattern: "fdb://*/ext:pm/issue/*",
            render_tier: "l2_iframe",
            entry_url: "/apps/ext-pm/index.html",
            meta: {
              route_slugs: ["pm", "ext-pm"],
              uri_providers: ["ext:pm", "pm"],
              uri_kinds: ["issue", "project"],
              full_height: true,
              show_header_space_context: true,
              max_width_class: "max-w-[1600px]",
            },
          },
          {
            // Multi-segment path colliding with canonical builtin nav ("calendar")
            id: "ext-cal-nav",
            slot: "nav.workspace",
            extension: "ext-calendar",
            title: "Calendar",
            path: "/calendar/week",
            render_tier: "l2_iframe",
            entry_url: "/apps/ext-calendar/index.html",
          },
          {
            // External plugin declaring ONLY a nav.workspace slot (no view.route slot)
            id: "nav-crm",
            slot: "nav.workspace",
            extension: "ext-crm",
            nav_key: "crm_suite",
            title: "CRM",
            path: "/crm/deals",
            uri_pattern: "fdb://*/ext:crm/deal/*",
            render_tier: "l2_iframe",
            entry_url: "/apps/ext-crm/index.html",
            full_height: true,
          },
        ],
      });

      const pmRoute = registry.getRouteEntry("ext_pm");
      expect(pmRoute).toBeDefined();
      expect(pmRoute?.routeSlugs).toEqual(["pm", "ext-pm"]);
      expect(pmRoute?.uriProviders).toEqual(["ext:pm", "pm"]);
      expect(pmRoute?.uriKinds).toEqual(["issue", "project"]);
      expect(pmRoute?.fullHeight).toBe(true);
      expect(pmRoute?.showHeaderSpaceContext).toBe(true);
      expect(pmRoute?.maxWidthClass).toBe("max-w-[1600px]");

      // Multi-segment path `/calendar/week` resolves canonical navKey `calendar`
      const calSlot = registry.getVisibleSlots("nav.workspace").find((s) => s.id === "ext-cal-nav");
      expect(calSlot?.navKey).toBe("calendar");

      // nav.workspace-only external plugin resolves via resolveNavFromSlug, getSlugForNav, and fdb:// URI
      expect(registry.resolveNavFromSlug("crm")).toBe("crm_suite");
      expect(registry.getSlugForNav("crm_suite")).toBe("crm");
      expect(parseHashRoute("#/pm/boards/42?space=eng&tab=open")).toEqual({
        nav: "ext_pm",
        spaceSlug: "eng",
        target: "boards/42",
        query: { tab: "open" },
      });
      expect(
        serializeHashRoute({
          nav: "ext_pm",
          spaceSlug: "eng",
          target: "boards/42",
          query: { tab: "open" },
        }),
      ).toBe("#/pm/boards/42?tab=open&space=eng");
      expect(fdbUriToHashRoute("fdb://eng/ext:crm/deal/d-77")).toEqual({
        nav: "crm_suite",
        spaceSlug: "eng",
        target: "d-77",
        subTarget: undefined,
        query: undefined,
      });
    } finally {
      disposeNav();
    }
  });

  it("re-parses unresolved external deep-link hashes once ui-manifest loads without redirecting to defaultNav", async () => {
    const disposeBuiltins = registerBuiltinShellPlugins(shellPluginRegistry, {
      connectNavigation: true,
    });
    const deepHash = "#/pm/board/42?space=eng&filter=open";
    window.history.replaceState(null, "", deepHash);

    // Before manifest loads, `#/pm/...` is unresolved.
    expect(hasUnresolvedHashRoute(deepHash)).toBe(true);
    expect(reparseHashAfterManifestLoad(deepHash)).toBeNull();

    // Mock /api/v1/shell/bootstrap returning an authenticated workspace + ext-pm slot in fde profile
    // (where built-in `hub` is disabled so a premature redirect would have overwritten hash to `#/ontology`).
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/v1/shell/bootstrap")) {
        return new Response(
          JSON.stringify({
            setup: { initialized: true, default_locale: "en" },
            auth_disabled: true,
            spaces: [
              {
                id: "sp-1",
                slug: "eng",
                name: "Engineering",
                kind: "department",
                mount_path: "/spaces/eng",
              },
            ],
            pending_approvals_count: 0,
            capabilities: { fts: true },
            ui_manifest: {
              profile: "fde",
              capabilities: { fts: true },
              extensions: [
                { slug: "mod-ontology", enabled: true },
                { slug: "ext-pm", enabled: true },
              ],
              slots: [
                {
                  id: "nav-pm",
                  slot: "nav.workspace",
                  extension: "ext-pm",
                  nav_key: "ext_pm",
                  title: "Project Management",
                  path: "/pm",
                  render_tier: "l2_iframe",
                  entry_url: "/apps/ext-pm/index.html",
                },
                {
                  id: "route-pm",
                  slot: "view.route",
                  extension: "ext-pm",
                  nav_key: "ext_pm",
                  title: "Project Management",
                  path: "/pm/board",
                  route_slugs: ["pm", "ext-pm"],
                  full_height: true,
                  render_tier: "l2_iframe",
                  entry_url: "/apps/ext-pm/index.html",
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const { container, unmount } = render(
        <I18nProvider>
          <App />
        </I18nProvider>,
      );

      await waitFor(() => {
        const iframe = container.querySelector("iframe");
        expect(iframe).not.toBeNull();
        expect(iframe?.getAttribute("src")).toBe("/apps/ext-pm/index.html");
      });

      // Hash was preserved (NOT overwritten to #/ontology or #/hub)
      expect(window.location.hash).toBe(deepHash);

      const iframe = container.querySelector("iframe") as HTMLIFrameElement;
      expect(iframe.getAttribute("sandbox")).toBe(IFRAME_SANDBOX_ATTR);
      expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");

      // Bind MessagePort and verify get_context returns the deep-linked sub-route & query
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
      const callRpc = createRpcClient(guestPort);
      try {
        const ctxReply = await callRpc({
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "deep-ctx",
          method: "get_context",
        });
        expect(ctxReply.ok).toBe(true);
        expect(ctxReply.result).toMatchObject({
          navKey: "ext_pm",
          spaceSlug: "eng",
          routeTargetId: "board/42",
          routeQuery: { filter: "open" },
        });
      } finally {
        guestPort.close();
        unmount();
      }
    } finally {
      disposeBuiltins();
    }
  });

  it("bidirectionally syncs iframe route state (push + sync_route RPC with validation) and applies full-height layout in ShellWorkspace", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const registry = new ShellPluginRegistry();
    registry.applyUIManifest({
      profile: "workspace",
      extensions: [{ slug: "ext-pm", enabled: true }],
      slots: [
        {
          id: "nav-pm",
          slot: "nav.workspace",
          extension: "ext-pm",
          nav_key: "ext_pm",
          title: "PM Suite",
          path: "/pm",
          render_tier: "l2_iframe",
          entry_url: "/apps/ext-pm/index.html",
        },
        {
          id: "route-pm",
          slot: "view.route",
          extension: "ext-pm",
          nav_key: "ext_pm",
          title: "PM Suite",
          path: "/pm",
          route_slugs: ["pm"],
          full_height: true,
          show_header_space_context: true,
          max_width_class: "max-w-[1680px]",
          render_tier: "l2_iframe",
          entry_url: "/apps/ext-pm/index.html",
        },
      ],
    });

    const syncHash = vi.fn();
    const setRouteTargetId = vi.fn();
    const setRouteQuery = vi.fn();

    const makeWorkspace = (
      routeTargetId: string | null,
      routeQuery: Record<string, string> | null,
    ) => (
      <ShellRegistryContext.Provider value={registry}>
        <I18nProvider>
          <ShellWorkspace
            retryingWorkspace={false}
            appVersionDisplay="0.3.0"
            showL2SecurityBanner={false}
            deferringSecurityBanner={false}
            badgeContext={{
              pendingApprovalsCount: 0,
              showL0UpdateDot: false,
              hasSecurityUpdateAlert: false,
            }}
            inDesktop={false}
            hasTopChrome={false}
            macDesktop={false}
            isApplePlatform={false}
            desktopAppInfo={null}
            desktopServer={null}
            sidebarCollapsed={false}
            lastVaultNav="spaces"
            mobileCaptureMounted={false}
            paletteMounted={false}
            paletteTriggerSource="pointer"
            shortcutsMounted={false}
            colorMode="light"
            onSetColorMode={vi.fn()}
            onCycleColorMode={vi.fn()}
            onSetMobileCaptureOpen={vi.fn()}
            onSetPaletteOpen={vi.fn()}
            onSetShortcutsOpen={vi.fn()}
            onSetCreateOpen={vi.fn()}
            onSpaceCreated={vi.fn(async () => {})}
            onToggleSidebarCollapsed={vi.fn()}
            onDismissApiError={vi.fn()}
            onDeferSecurityBanner={vi.fn()}
            onOpenDesktopServerLauncher={vi.fn()}
            onOpenDesktopPreferences={vi.fn()}
            onSignOut={vi.fn(async () => {})}
            onNewChat={vi.fn()}
            viewRenderContext={makeViewRenderContext({
              activeNav: "ext_pm",
              routeTargetId,
              routeSubTarget: "sub-1",
              routeQuery,
              syncHash,
              setRouteTargetId,
              setRouteQuery,
            })}
          />
        </I18nProvider>
      </ShellRegistryContext.Provider>
    );

    const { container, rerender, unmount } = render(makeWorkspace("sprint-1", { view: "kanban" }));

    const rootEl = container.firstElementChild as HTMLElement;
    expect(rootEl.className).toContain("h-dvh");
    expect(rootEl.className).toContain("overflow-hidden");

    const mainEl = container.querySelector("main") as HTMLElement;
    expect(mainEl.className).toContain("min-h-0");
    expect(mainEl.className).toContain("flex-col");
    expect(mainEl.innerHTML).toContain("max-w-[1680px]");

    const iframe = container.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("sandbox")).toBe(IFRAME_SANDBOX_ATTR);
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe.className).toContain("h-full");
    expect(iframe.className).toContain("min-h-0");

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
    const receivedEvents: Array<Record<string, unknown>> = [];
    guestPort.onmessage = (evt: MessageEvent) => {
      receivedEvents.push(evt.data as Record<string, unknown>);
    };
    const callRpc = createRpcClient(guestPort);

    try {
      // 1. Iframe -> Host: sync_route RPC updates host hash & route state
      const syncReply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "sr-1",
        method: "sync_route",
        params: {
          target: "sprint-2/item-9",
          subTarget: "comments",
          query: { sort: "newest" },
          replace: false,
        },
      });
      expect(syncReply.ok).toBe(true);
      expect(setRouteTargetId).toHaveBeenCalledWith("sprint-2/item-9");
      expect(setRouteQuery).toHaveBeenCalledWith({ sort: "newest" });
      expect(syncHash).toHaveBeenCalledWith(
        {
          nav: "ext_pm",
          spaceSlug: "eng",
          target: "sprint-2/item-9",
          subTarget: "comments",
          query: { sort: "newest" },
        },
        { replace: false },
      );

      // 2. Host -> Iframe: changing host route pushes route_state_changed over MessagePort without reload
      rerender(makeWorkspace("sprint-3", { view: "gantt" }));
      await waitFor(() => {
        expect(receivedEvents.some((e) => e.event === IFRAME_RPC_ROUTE_EVENT)).toBe(true);
      });
      const routeEvt = receivedEvents.find((e) => e.event === IFRAME_RPC_ROUTE_EVENT);
      expect(routeEvt?.params).toEqual({
        navKey: "ext_pm",
        spaceSlug: "eng",
        routeTargetId: "sprint-3",
        routeSubTarget: "sub-1",
        routeQuery: { view: "gantt" },
      });

      // 3. Security validation: sync_route rejects traversal, scheme injection & unauthorized spaceSlug spoofing fail-closed
      const replies: Array<Record<string, unknown>> = [];
      const mockPort = {
        postMessage(payload: unknown) {
          replies.push(payload as Record<string, unknown>);
        },
      };
      for (const badTarget of ["../admin", "javascript:alert(1)", "a/%2e%2e/b", "//evil.example"]) {
        replies.length = 0;
        const rej = dispatchIframeRpcPortMessage(
          {
            channel: IFRAME_RPC_CHANNEL,
            version: 1,
            id: "bad-sync",
            method: "sync_route",
            params: { target: badTarget },
          },
          mockPort,
          { navKey: "ext_pm", spaceSlug: "eng", syncHash },
        );
        expect(rej.accepted).toBe(false);
        expect(replies[0]).toMatchObject({ ok: false, error: "INVALID_ROUTE_TARGET" });
      }

      // Spoofing another/unauthorized spaceSlug MUST be rejected fail-closed and never call syncHash
      const spoofCallsBefore = syncHash.mock.calls.length;
      const spoofReply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "spoof-space",
        method: "sync_route",
        params: { target: "item-1", spaceSlug: "secret-tenant" },
      });
      expect(spoofReply.ok).toBe(false);
      expect(spoofReply.error).toBe("SPACE_SWITCH_FORBIDDEN");
      expect(syncHash.mock.calls.length).toBe(spoofCallsBefore);
    } finally {
      guestPort.close();
      unmount();
    }
  });

  it("supports configurable Stage 2 precedence allowing remote views to override colliding built-in navKey views", () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const registry = new ShellPluginRegistry();
    const disposeBuiltins = registerBuiltinShellPlugins(registry, { connectNavigation: false });

    // Register synthetic builtin markers for calendar & meetings (both excised in Stage 3A/3B)
    // so we can verify configurable builtin-first vs remote-first precedence on colliding navKeys.
    const markerScope = registry.createPluginContext("test:builtin-calendar-marker");
    markerScope.registerSlot({
      id: "route.calendar",
      slot: "view.route",
      navKey: "calendar",
      order: 55,
      extensionSlug: "mod-calendar",
      extensionAliases: ["ext-calendar", "calendar"],
      renderView: () => <div data-testid="builtin-calendar-view">BUILTIN_CALENDAR</div>,
    });
    markerScope.registerSlot({
      id: "route.meetings",
      slot: "view.route",
      navKey: "meetings",
      order: 50,
      extensionSlug: "mod-meetings",
      extensionAliases: ["ext-meetings", "meetings"],
      renderView: () => <div data-testid="builtin-meetings-view">BUILTIN_MEETINGS</div>,
    });

    try {
      // 1. Default builtin-first: remote calendar WITHOUT override_builtin keeps built-in React view.
      registry.applyUIManifest({
        profile: "workspace",
        extensions: [
          { slug: "mod-calendar", enabled: true },
          { slug: "workspace-calendar", enabled: true },
          { slug: "mod-meetings", enabled: true },
          { slug: "workspace-meetings", enabled: true },
        ],
        slots: [
          {
            id: "ext-cal-route",
            slot: "view.route",
            extension: "workspace-calendar",
            nav_key: "calendar",
            title: "External Calendar",
            render_tier: "l2_iframe",
            entry_url: "/apps/workspace-calendar/index.html",
          },
          {
            id: "ext-mtg-route",
            slot: "view.route",
            extension: "workspace-meetings",
            nav_key: "meetings",
            title: "External Meetings",
            render_tier: "l2_iframe",
            entry_url: "/apps/workspace-meetings/index.html",
          },
        ],
      });

      const defaultCal = registry.getRouteEntry("calendar");
      expect(defaultCal?.pluginId).not.toBe("manifest:remote");
      expect(defaultCal?.renderView).toBeDefined();

      // 2. Per-slot `override_builtin: true`: external calendar iframe overrides built-in calendar,
      // while meetings remains built-in.
      registry.applyUIManifest({
        profile: "workspace",
        extensions: [
          { slug: "mod-calendar", enabled: true },
          { slug: "workspace-calendar", enabled: true },
          { slug: "mod-meetings", enabled: true },
          { slug: "workspace-meetings", enabled: true },
        ],
        slots: [
          {
            id: "ext-cal-route",
            slot: "view.route",
            extension: "workspace-calendar",
            nav_key: "calendar",
            title: "External Calendar",
            render_tier: "l2_iframe",
            entry_url: "/apps/workspace-calendar/index.html",
            override_builtin: true,
          },
          {
            id: "ext-mtg-route",
            slot: "view.route",
            extension: "workspace-meetings",
            nav_key: "meetings",
            title: "External Meetings",
            render_tier: "l2_iframe",
            entry_url: "/apps/workspace-meetings/index.html",
          },
        ],
      });

      const overriddenCal = registry.getRouteEntry("calendar");
      expect(overriddenCal?.pluginId).toBe("manifest:remote");
      expect(overriddenCal?.overrideBuiltin).toBe(true);
      expect(overriddenCal?.component).toBeUndefined();
      expect(overriddenCal?.renderView).toBeUndefined();
      expect(registry.getRouteEntry("meetings")?.pluginId).not.toBe("manifest:remote");

      // ShellViewHost actually renders the sandboxed L2 iframe instead of the built-in React view.
      const { container, unmount } = render(
        <ShellRegistryContext.Provider value={registry}>
          <I18nProvider>
            <ShellViewHost context={makeViewRenderContext({ activeNav: "calendar" })} />
          </I18nProvider>
        </ShellRegistryContext.Provider>,
      );
      try {
        expect(container.querySelector('[data-testid="builtin-calendar-view"]')).toBeNull();
        const iframe = container.querySelector("iframe") as HTMLIFrameElement;
        expect(iframe).not.toBeNull();
        expect(iframe.getAttribute("src")).toBe("/apps/workspace-calendar/index.html");
        expect(iframe.getAttribute("sandbox")).toBe(IFRAME_SANDBOX_ATTR);
      } finally {
        unmount();
      }

      // 3. Manifest-level `prefer_remote_views: ["meetings"]` overrides meetings selectively.
      registry.applyUIManifest({
        profile: "workspace",
        prefer_remote_views: ["meetings"],
        extensions: [
          { slug: "mod-calendar", enabled: true },
          { slug: "workspace-calendar", enabled: true },
          { slug: "mod-meetings", enabled: true },
          { slug: "workspace-meetings", enabled: true },
        ],
        slots: [
          {
            id: "ext-cal-route",
            slot: "view.route",
            extension: "workspace-calendar",
            nav_key: "calendar",
            render_tier: "l2_iframe",
            entry_url: "/apps/workspace-calendar/index.html",
          },
          {
            id: "ext-mtg-route",
            slot: "view.route",
            extension: "workspace-meetings",
            nav_key: "meetings",
            render_tier: "l2_iframe",
            entry_url: "/apps/workspace-meetings/index.html",
          },
        ],
      });
      expect(registry.getRouteEntry("calendar")?.pluginId).not.toBe("manifest:remote");
      expect(registry.getRouteEntry("meetings")?.pluginId).toBe("manifest:remote");

      // 4. Registry-level `setRemoteViewPrecedence("remote-first")` overrides all colliding views.
      registry.setRemoteViewPrecedence("remote-first");
      expect(registry.getRouteEntry("calendar")?.pluginId).toBe("manifest:remote");
      expect(registry.getRouteEntry("meetings")?.pluginId).toBe("manifest:remote");
    } finally {
      markerScope.dispose();
      disposeBuiltins();
    }
  });

  it("supports nav.workspace-only Stage 2 override (iframe render, fullHeight, api_proxy boundPluginSlug) and guards empty overrides", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const registry = new ShellPluginRegistry();
    const disposeBuiltins = registerBuiltinShellPlugins(registry, { connectNavigation: false });
    const markerScope = registry.createPluginContext("test:builtin-cal-nav-only");
    markerScope.registerSlot({
      id: "route.calendar",
      slot: "view.route",
      navKey: "calendar",
      order: 55,
      renderTier: "builtin",
      extensionSlug: "mod-calendar",
      extensionAliases: ["ext-calendar", "calendar"],
      renderView: () => <div data-testid="builtin-calendar-marker">BUILTIN_CAL</div>,
    });

    try {
      // 1. nav.workspace-only override WITH l2_iframe entry_url (NO remote view.route slot!)
      registry.applyUIManifest({
        profile: "workspace",
        extensions: [
          { slug: "mod-calendar", enabled: true },
          { slug: "workspace-calendar", enabled: true },
        ],
        slots: [
          {
            id: "ext-cal-nav-only",
            slot: "nav.workspace",
            extension: "workspace-calendar",
            nav_key: "calendar",
            title: "External Calendar",
            render_tier: "l2_iframe",
            entry_url: "/apps/workspace-calendar/index.html",
            override_builtin: true,
          },
        ],
      });

      const mockFetch = vi.fn(async () => {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;
      globalThis.fetch = mockFetch;

      const { container, unmount } = render(
        <ShellRegistryContext.Provider value={registry}>
          <I18nProvider>
            <ShellWorkspace
              retryingWorkspace={false}
              appVersionDisplay="0.3.0"
              showL2SecurityBanner={false}
              deferringSecurityBanner={false}
              badgeContext={{
                pendingApprovalsCount: 0,
                showL0UpdateDot: false,
                hasSecurityUpdateAlert: false,
              }}
              inDesktop={false}
              hasTopChrome={false}
              macDesktop={false}
              isApplePlatform={false}
              desktopAppInfo={null}
              desktopServer={null}
              sidebarCollapsed={false}
              lastVaultNav="spaces"
              mobileCaptureMounted={false}
              paletteMounted={false}
              paletteTriggerSource="pointer"
              shortcutsMounted={false}
              colorMode="light"
              onSetColorMode={vi.fn()}
              onCycleColorMode={vi.fn()}
              onSetMobileCaptureOpen={vi.fn()}
              onSetPaletteOpen={vi.fn()}
              onSetShortcutsOpen={vi.fn()}
              onSetCreateOpen={vi.fn()}
              onSpaceCreated={vi.fn(async () => {})}
              onToggleSidebarCollapsed={vi.fn()}
              onDismissApiError={vi.fn()}
              onDeferSecurityBanner={vi.fn()}
              onOpenDesktopServerLauncher={vi.fn()}
              onOpenDesktopPreferences={vi.fn()}
              onSignOut={vi.fn(async () => {})}
              onNewChat={vi.fn()}
              viewRenderContext={makeViewRenderContext({ activeNav: "calendar" })}
            />
          </I18nProvider>
        </ShellRegistryContext.Provider>,
      );

      try {
        // Built-in React calendar view is suppressed; remote iframe mounts with fullHeight layout
        expect(container.querySelector('[data-testid="builtin-calendar-marker"]')).toBeNull();
        expect((container.firstElementChild as HTMLElement).className).toContain("h-dvh");
        const iframe = container.querySelector("iframe") as HTMLIFrameElement;
        expect(iframe).not.toBeNull();
        expect(iframe.getAttribute("src")).toBe("/apps/workspace-calendar/index.html");
        expect(iframe.getAttribute("sandbox")).toBe(IFRAME_SANDBOX_ATTR);

        // api_proxy binds workspace-calendar (NOT builtin mod-calendar!)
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
        const callRpc = createRpcClient(guestPort);
        try {
          const proxyReply = await callRpc({
            channel: IFRAME_RPC_CHANNEL,
            version: 1,
            id: "nav-only-proxy",
            method: "api_proxy",
            params: {
              method: "GET",
              path: "/api/v1/ext/routes/workspace-calendar/events",
            },
          });
          expect(proxyReply.ok).toBe(true);
          expect(mockFetch).toHaveBeenCalledTimes(1);
        } finally {
          guestPort.close();
        }
      } finally {
        unmount();
      }

      // 2. Guard: a nav.workspace slot with override_builtin: true but NO remote renderer MUST NOT suppress built-in view.
      registry.applyUIManifest({
        profile: "workspace",
        extensions: [
          { slug: "mod-calendar", enabled: true },
          { slug: "workspace-calendar", enabled: true },
        ],
        slots: [
          {
            id: "ext-cal-empty-override",
            slot: "nav.workspace",
            extension: "workspace-calendar",
            nav_key: "calendar",
            title: "Metadata-only Calendar",
            override_builtin: true,
          },
        ],
      });

      const { container: c2, unmount: unmount2 } = render(
        <ShellRegistryContext.Provider value={registry}>
          <I18nProvider>
            <ShellViewHost context={makeViewRenderContext({ activeNav: "calendar" })} />
          </I18nProvider>
        </ShellRegistryContext.Provider>,
      );
      try {
        expect(c2.querySelector('[data-testid="builtin-calendar-marker"]')).not.toBeNull();
        expect(c2.querySelector("iframe")).toBeNull();
      } finally {
        unmount2();
      }
    } finally {
      markerScope.dispose();
      disposeBuiltins();
    }
  });

  it("resolves pendingDeepLinkHash even when manifestLoaded flips before effect subscribes, and clears it on navigateTo", async () => {
    const registry = new ShellPluginRegistry();
    const disposeNav = registerNavigationResolver({
      resolveNavFromSlug: (slug) => registry.resolveNavFromSlug(slug),
      getSlugForNav: (nav) => registry.getSlugForNav(nav),
      getHashFormatForNav: (nav) => registry.getHashFormatForNav(nav),
      resolveRouteForFdbUri: (parsed, fallback) => registry.resolveRouteForFdbUri(parsed, fallback),
      getDefaultNav: () => registry.getCapabilitiesSnapshot().defaultNav,
    });
    const deepHash = "#/ext-pm/task-9?tab=files";
    window.history.replaceState(null, "", deepHash);

    function Harness({ preloadManifest }: { preloadManifest: boolean }) {
      const [activeNav, setActiveNav] = useState("hub");
      const [spaceSlug, setSpaceSlug] = useState("eng");
      const [routeTargetId, setRouteTargetId] = useState<string | null>(null);
      const [, setRouteSubTarget] = useState<string | null>(null);
      const [routeQuery, setRouteQuery] = useState<Record<string, string> | null>(null);
      const [, setVaultTargetFile] = useState<string | null>(null);
      const [, setCreateOpen] = useState(false);
      const [, setLastVaultNav] = useState<"spaces" | "tables">("spaces");

      const snap = registry.getCapabilitiesSnapshot();
      const caps = {
        ...snap,
        registry,
        getSlots: registry.getSlots.bind(registry),
        getVisibleSlots: registry.getVisibleSlots.bind(registry),
      };
      const capsRef = useRef(caps);
      capsRef.current = caps;
      const spaceRef = useRef(spaceSlug);
      spaceRef.current = spaceSlug;
      const spacesRef = useRef([]);

      const nav = useShellNavigation({
        initialRawHash: deepHash,
        shellCapabilities: caps,
        shellCapabilitiesRef: capsRef,
        selectedSpaceSlugRef: spaceRef,
        spacesRef,
        setSelectedSpaceSlug: setSpaceSlug,
        setCreateOpen,
        setActiveNav,
        setLastVaultNav,
        setVaultTargetFile,
        setRouteTargetId,
        setRouteSubTarget,
        setRouteQuery,
      });
      // Flip manifestLoaded AFTER useState initializes pendingDeepLinkHash but BEFORE useEffect subscribes!
      if (preloadManifest && !registry.getCapabilitiesSnapshot().manifestLoaded) {
        registry.applyUIManifest({
          profile: "workspace",
          extensions: [{ slug: "ext-pm", enabled: true }],
          slots: [
            {
              id: "route-pm",
              slot: "view.route",
              extension: "ext-pm",
              nav_key: "ext_pm",
              path: "/ext-pm",
              route_slugs: ["ext-pm"],
              render_tier: "l2_iframe",
              entry_url: "/apps/ext-pm/index.html",
            },
          ],
        });
      }
      return (
        <div
          data-testid="harness"
          data-nav={activeNav}
          data-target={routeTargetId ?? ""}
          data-tab={routeQuery?.tab ?? ""}
          data-pending={nav.pendingDeepLinkHash ?? ""}
        >
          <button
            type="button"
            data-testid="go-settings"
            onClick={() => nav.navigateTo("settings")}
          >
            Go Settings
          </button>
        </div>
      );
    }

    try {
      // 1. manifestLoaded flips during render before useEffect attaches subscribe()
      const { getByTestId, unmount } = render(<Harness preloadManifest />);
      await waitFor(() => {
        const el = getByTestId("harness");
        expect(el.getAttribute("data-nav")).toBe("ext_pm");
        expect(el.getAttribute("data-target")).toBe("task-9");
        expect(el.getAttribute("data-tab")).toBe("files");
        expect(el.getAttribute("data-pending")).toBe("");
      });
      unmount();

      // 2. Calling navigateTo before manifest loads clears pendingDeepLinkHash immediately
      registry.reset();
      window.history.replaceState(null, "", deepHash);
      const { getByTestId: get2, unmount: unmount2 } = render(<Harness preloadManifest={false} />);
      expect(get2("harness").getAttribute("data-pending")).toBe(deepHash);
      fireEvent.click(get2("go-settings"));
      await waitFor(() => {
        expect(get2("harness").getAttribute("data-pending")).toBe("");
        expect(get2("harness").getAttribute("data-nav")).toBe("settings");
      });
      unmount2();
    } finally {
      disposeNav();
    }
  });
});
