/**
 * Regression tests for Wave 2 Slice 1 `store.ts` decomposition:
 * - Verifies 100% barrel re-export identity (no duplicate signal instances, no TDZ).
 * - Verifies core behaviors of extracted `navigation`, `theme`, `toast`, and `connection` modules.
 */
import { describe, expect, test } from "nsh/test";
import * as barrel from "../store";
import * as connectionMod from "./connection";
import * as navigationMod from "./navigation";
import * as themeMod from "./theme";
import * as toastMod from "./toast";
import * as typesMod from "./types";

describe("store Wave 2 Slice 1 modular decomposition", () => {
  test("barrel re-exports preserve exact signal and function identity across modules", () => {
    expect(barrel.NARROW_WINDOW_BREAKPOINT).toBe(typesMod.NARROW_WINDOW_BREAKPOINT);
    expect(barrel.DEEP_LINK_QUEUE_TTL_MS).toBe(typesMod.DEEP_LINK_QUEUE_TTL_MS);

    expect(barrel.activeRoute).toBe(navigationMod.activeRoute);
    expect(barrel.activeRouteParams).toBe(navigationMod.activeRouteParams);
    expect(barrel.sidebarMode).toBe(navigationMod.sidebarMode);
    expect(barrel.effectiveSidebarMode).toBe(navigationMod.effectiveSidebarMode);
    expect(barrel.windowActive).toBe(navigationMod.windowActive);
    expect(barrel.navigate).toBe(navigationMod.navigate);
    expect(barrel.handleWindowBoundsChange).toBe(navigationMod.handleWindowBoundsChange);

    expect(barrel.appearanceMode).toBe(themeMod.appearanceMode);
    expect(barrel.activeThemePreset).toBe(themeMod.activeThemePreset);
    expect(barrel.typographyPrefs).toBe(themeMod.typographyPrefs);
    expect(barrel.activeRecording).toBe(themeMod.activeRecording);
    expect(barrel.hasActiveWorkBeforeQuit).toBe(themeMod.hasActiveWorkBeforeQuit);
    expect(barrel.registerActiveLocalRun).toBe(themeMod.registerActiveLocalRun);

    expect(barrel.toastManager).toBe(toastMod.toastManager);
    expect(barrel.visibleToasts).toBe(toastMod.visibleToasts);
    expect(barrel.pushToast).toBe(toastMod.pushToast);
    expect(barrel.dismissToast).toBe(toastMod.dismissToast);

    expect(barrel.connectionState).toBe(connectionMod.connectionState);
    expect(barrel.showReconnectBanner).toBe(connectionMod.showReconnectBanner);
    expect(barrel.sseConnectionState).toBe(connectionMod.sseConnectionState);
    expect(barrel.sseOffline).toBe(connectionMod.sseOffline);
    expect(barrel.updateConnectionState).toBe(connectionMod.updateConnectionState);
  });

  test("navigation canonicalizes legacy routes and collapses sidebar on narrow window without mutating persisted mode", () => {
    expect(barrel.resolveCanonicalRoute("pages")).toEqual({
      route: "workspace",
      params: { workspaceKind: "page" },
    });
    expect(barrel.resolveCanonicalRoute("approvals")).toEqual({
      route: "settings",
      params: { settingsSection: "approvals" },
    });

    navigationMod.resetNavigationHistory({ route: "home", params: {} });
    barrel.navigate("tables");
    expect(barrel.activeRoute()).toBe("workspace");
    expect(barrel.activeRouteParams().workspaceKind).toBe("table");
    expect(barrel.canGoBack()).toBe(true);
    barrel.goBack();
    expect(barrel.activeRoute()).toBe("home");
    barrel.goForward();
    expect(barrel.activeRoute()).toBe("workspace");

    barrel.sidebarMode.set("expanded");
    barrel.handleWindowBoundsChange({ x: 0, y: 0, width: 800, height: 700 });
    expect(barrel.isNarrowWindow()).toBe(true);
    expect(barrel.effectiveSidebarMode()).toBe("hidden");
    expect(barrel.sidebarMode()).toBe("expanded");

    barrel.handleWindowBoundsChange({ x: 0, y: 0, width: 1280, height: 800 });
    expect(barrel.isNarrowWindow()).toBe(false);
    expect(barrel.effectiveSidebarMode()).toBe("expanded");

    // Dedicated settings aliasing + previous workspace route tracking
    expect(barrel.resolveCanonicalRoute("settings", { settingsSection: "providers" })).toEqual({
      route: "settings",
      params: { settingsSection: "models" },
    });
    expect(barrel.resolveCanonicalRoute("settings", { settingsSection: "ai" })).toEqual({
      route: "settings",
      params: { settingsSection: "models" },
    });
    expect(barrel.resolveCanonicalRoute("settings", { settingsSection: "network" })).toEqual({
      route: "settings",
      params: { settingsSection: "general", anchor: "network-proxy" },
    });
    expect(barrel.resolveCanonicalRoute("settings", { settingsSection: "harness" })).toEqual({
      route: "settings",
      params: { settingsSection: "engines" },
    });
    expect(barrel.resolveCanonicalRoute("settings", { settingsSection: "trust" })).toEqual({
      route: "settings",
      params: { settingsSection: "permissions" },
    });

    navigationMod.resetNavigationHistory({ route: "home", params: {} });
    barrel.navigate("memory");
    barrel.navigate("settings", { settingsSection: "models" });
    expect(barrel.activeRoute()).toBe("settings");
    expect(barrel.previousWorkspaceRoute()).toBe("memory");
    barrel.navigate("settings", { settingsSection: "appearance" });
    expect(barrel.previousWorkspaceRoute()).toBe("memory");
    barrel.exitSettings();
    expect(barrel.activeRoute()).toBe("memory");

    navigationMod.cleanupNavigationTimers();
  });

  test("theme local runs, toast lifecycle, and connection banner update reactively", () => {
    barrel.activeRecording.set(false);
    barrel.activeLocalRunIds.set([]);
    expect(barrel.hasActiveWorkBeforeQuit()).toBe(false);

    barrel.registerActiveLocalRun("run-slice1");
    expect(barrel.activeRunCount()).toBe(1);
    expect(barrel.hasActiveWorkBeforeQuit()).toBe(true);
    barrel.setLocalRunProgress(0.5);
    expect(barrel.localRunProgress()).toBe(0.5);

    barrel.unregisterActiveLocalRun("run-slice1");
    expect(barrel.activeRunCount()).toBe(0);
    expect(barrel.localRunProgress()).toBe(null);
    expect(barrel.hasActiveWorkBeforeQuit()).toBe(false);

    const toastId = barrel.pushToast({ title: "Slice 1 Toast", severity: "success" });
    expect(barrel.visibleToasts().some((item) => item.id === toastId)).toBe(true);
    barrel.dismissToast(toastId);
    const afterDismiss = barrel.visibleToasts().find((item) => item.id === toastId);
    expect(!afterDismiss || afterDismiss.status === "ending").toBe(true);
    toastMod.cleanupToastTimer();

    barrel.updateConnectionState({ status: "reconnecting", consecutiveFailures: 1, lastError: "net" });
    expect(barrel.connectionState().state).toBe("reconnecting");
    expect(barrel.showReconnectBanner()).toBe(true);

    barrel.updateConnectionState({ status: "connected", consecutiveFailures: 0 });
    expect(barrel.connectionState().state).toBe("connected");
    expect(barrel.showReconnectBanner()).toBe(false);
  });
});
