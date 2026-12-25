import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CommandPalette } from "@/components/CommandPalette";
import { I18nProvider } from "@/lib/i18n";
import { registerBuiltinShellPlugins } from "@/shell/builtin-plugins";
import {
  ShellPluginRegistry,
  ShellRegistryContext,
  type ShellViewRenderContext,
} from "@/shell/plugin-registry";
import { ShellWorkspace } from "@/shell/ShellWorkspace";

afterEach(() => {
  window.localStorage.clear();
});

function createRegistryWithBuiltins(): {
  registry: ShellPluginRegistry;
  dispose: () => void;
} {
  const registry = new ShellPluginRegistry();
  const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });
  return { registry, dispose };
}

function makeViewRenderContext(activeNav: string): ShellViewRenderContext {
  const space = {
    id: "sp-1",
    slug: "sales",
    name: "Sales",
    kind: "department" as const,
    mount_path: "/spaces/sales",
    description: "",
    is_default: true,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
  return {
    activeNav,
    spaces: [space],
    currentSpace: space,
    selectedSpaceSlug: "sales",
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
  };
}

describe("CommandPalette & ShellPluginRegistry profile strictGate & unified navigation", () => {
  it("enforces strictGate in base profile (hides unmounted dev_studio & office suite, exposes ontology, gates non-route slots)", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const { registry, dispose } = createRegistryWithBuiltins();
    const drawerCleanup = registry.registerSlot({
      id: "drawer.meetings.notes",
      slot: "resource.drawer",
      pluginId: "builtin:meetings",
      order: 50,
      title: "Meeting Notes Drawer",
      extensionSlug: "mod-meetings",
    });

    try {
      registry.applyUIManifest({
        profile: "base",
        capabilities: {},
        // mod-dev-studio is intentionally omitted to verify base does NOT short-circuit strictGate
        extensions: [{ slug: "mod-ontology", enabled: true }],
        slots: [],
      });

      // Non-route slots for disabled office modules must be gated
      expect(registry.getVisibleSlots("command.provider").some((s) => s.navKey === "hub")).toBe(
        false,
      );
      expect(
        registry.getVisibleSlots("hub.contextProvider").some((s) => s.navKey === "meetings"),
      ).toBe(false);
      expect(
        registry.getVisibleSlots("resource.drawer").some((s) => s.id === "drawer.meetings.notes"),
      ).toBe(false);

      const onNavigateNav = vi.fn();
      const onClose = vi.fn();
      render(
        <ShellRegistryContext.Provider value={registry}>
          <I18nProvider>
            <CommandPalette
              open
              onClose={onClose}
              spaces={[]}
              onNavigateNav={onNavigateNav}
              onSelectSpace={vi.fn()}
              onNavigateUri={vi.fn()}
              onCreateSpace={vi.fn()}
              onNewChat={vi.fn()}
              onCycleTheme={vi.fn()}
              onToggleLocale={vi.fn()}
            />
          </I18nProvider>
        </ShellRegistryContext.Provider>,
      );

      const listbox = await screen.findByRole("listbox");
      const ontologyOption = await within(listbox).findByRole("option", { name: /Ontology/i });
      expect(ontologyOption).toBeTruthy();

      // strictGate must hide Dev Studio when mod-dev-studio is absent from manifest.extensions
      expect(within(listbox).queryByRole("option", { name: /Dev Studio/i })).toBeNull();
      // Office modules and AI Hub must be hidden in base profile
      expect(within(listbox).queryByRole("option", { name: /Meetings/i })).toBeNull();
      expect(within(listbox).queryByRole("option", { name: /New AI Chat/i })).toBeNull();

      // Search placeholder must not advertise disabled office modules
      const searchInput = screen.getByRole("textbox");
      expect(searchInput.getAttribute("placeholder")?.toLowerCase()).not.toContain("meetings");

      // Typing a query must NOT render an "Ask AI" fallback when hub is disabled
      fireEvent.change(searchInput, { target: { value: "quarterly" } });
      expect(within(listbox).queryByRole("option", { name: /Ask AI/i })).toBeNull();

      // Clear query and click Ontology -> navigates to "ontology"
      fireEvent.change(searchInput, { target: { value: "" } });
      fireEvent.click(within(listbox).getByRole("option", { name: /Ontology/i }));
      expect(onNavigateNav).toHaveBeenCalledWith("ontology");
      expect(onClose).toHaveBeenCalled();
    } finally {
      drawerCleanup();
      dispose();
    }
  });

  it("enforces strictGate for workflows in fde profile and exposes ontology + tables in workspace profile (with excised office suite absent)", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const { registry, dispose } = createRegistryWithBuiltins();

    try {
      // 1. fde without mod-workflows -> workflows blocked by strictGate
      registry.applyUIManifest({
        profile: "fde",
        capabilities: {},
        extensions: [{ slug: "mod-ontology", enabled: true }],
        slots: [],
      });

      const onNavigateNav = vi.fn();
      const { rerender } = render(
        <ShellRegistryContext.Provider value={registry}>
          <I18nProvider>
            <CommandPalette
              open
              onClose={vi.fn()}
              spaces={[]}
              onNavigateNav={onNavigateNav}
              onSelectSpace={vi.fn()}
              onNavigateUri={vi.fn()}
              onCreateSpace={vi.fn()}
              onCycleTheme={vi.fn()}
              onToggleLocale={vi.fn()}
            />
          </I18nProvider>
        </ShellRegistryContext.Provider>,
      );

      let listbox = await screen.findByRole("listbox");
      expect(await within(listbox).findByRole("option", { name: /Ontology/i })).toBeTruthy();
      expect(within(listbox).queryByRole("option", { name: /Automations/i })).toBeNull();

      // 2. fde WITH mod-workflows -> workflows enabled while meetings remain hidden
      registry.applyUIManifest({
        profile: "fde",
        capabilities: {},
        extensions: [
          { slug: "mod-ontology", enabled: true },
          { slug: "mod-workflows", enabled: true },
        ],
        slots: [],
      });
      await waitFor(() => {
        expect(
          within(screen.getByRole("listbox")).queryByRole("option", { name: /Automations/i }),
        ).not.toBeNull();
      });
      expect(
        within(screen.getByRole("listbox")).queryByRole("option", { name: /Meetings/i }),
      ).toBeNull();

      // 3. workspace WITH mod-tables -> Ontology and Tables appear in CommandPalette; excised builtin office views stay absent
      registry.applyUIManifest({
        profile: "workspace",
        capabilities: {},
        extensions: [
          { slug: "mod-ontology", enabled: true },
          { slug: "mod-tables", enabled: true },
        ],
        slots: [],
      });
      rerender(
        <ShellRegistryContext.Provider value={registry}>
          <I18nProvider>
            <CommandPalette
              open
              onClose={vi.fn()}
              spaces={[]}
              onNavigateNav={onNavigateNav}
              onSelectSpace={vi.fn()}
              onNavigateUri={vi.fn()}
              onCreateSpace={vi.fn()}
              onCycleTheme={vi.fn()}
              onToggleLocale={vi.fn()}
            />
          </I18nProvider>
        </ShellRegistryContext.Provider>,
      );

      listbox = screen.getByRole("listbox");
      expect(await within(listbox).findByRole("option", { name: /Ontology/i })).toBeTruthy();
      expect(within(listbox).queryByRole("option", { name: /^Calendar$/i })).toBeNull();
      const tablesOpt = await within(listbox).findByRole("option", { name: /Tables/i });
      fireEvent.click(tablesOpt);
      expect(onNavigateNav).toHaveBeenCalledWith("tables");
    } finally {
      dispose();
    }
  });

  it("renders ontology and tables in ShellWorkspace mobile bottom dock and routes brand home via defaultNav", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const { registry, dispose } = createRegistryWithBuiltins();
    const probe = registry.createPluginContext("test:ui-markers");
    probe.registerSlot({
      id: "route.ontology",
      slot: "view.route",
      navKey: "ontology",
      order: 45,
      extensionSlug: "mod-ontology",
      renderView: () => <div data-testid="ontology-marker">ONTOLOGY_READY</div>,
    });

    try {
      registry.applyUIManifest({
        profile: "base",
        capabilities: {},
        extensions: [
          { slug: "mod-ontology", enabled: true },
          { slug: "mod-tables", enabled: true },
        ],
        slots: [],
      });

      const viewCtx = makeViewRenderContext("ontology");
      render(
        <ShellRegistryContext.Provider value={registry}>
          <I18nProvider>
            <ShellWorkspace
              retryingWorkspace={false}
              appVersionDisplay="0.3.0"
              showL2SecurityBanner={false}
              deferringSecurityBanner={false}
              badgeContext={{
                pendingApprovalsCount: 1,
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
              viewRenderContext={viewCtx}
            />
          </I18nProvider>
        </ShellRegistryContext.Provider>,
      );

      const mobileDock = await screen.findByRole("tablist");
      expect(await within(mobileDock).findByRole("tab", { name: /Ontology/i })).toBeTruthy();
      expect(within(mobileDock).getByRole("tab", { name: /Vault & Base/i })).toBeTruthy();
      expect(within(mobileDock).queryByRole("tab", { name: /Calendar/i })).toBeNull();
      expect(within(mobileDock).queryByRole("tab", { name: /AI Assistant|Hub/i })).toBeNull();

      // Clicking brand home button in ShellSidebar must route to defaultNav ("ontology"), never hardcoded "hub"
      const homeBtn = screen.getByRole("button", { name: /Return to .* home/i });
      fireEvent.click(homeBtn);
      expect(viewCtx.navigateTo).toHaveBeenCalledWith("ontology");
    } finally {
      probe.dispose();
      dispose();
    }
  });
});
