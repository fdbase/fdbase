/**
 * Regression tests for Wave 2 Slice 1d (final) `store.ts` -> pure barrel decomposition:
 * - Verifies barrel re-export identity for `spaces`, `deepLinks`, and `session`.
 * - Verifies cold-start deep-link TTL/generation guards and space selection side effects.
 */
import { describe, expect, test } from "nsh/test";
import * as barrel from "../store";
import * as deepLinksMod from "./deepLinks";
import * as sessionMod from "./session";
import * as spacesMod from "./spaces";

describe("store Wave 2 Slice 1d pure barrel", () => {
  test("barrel re-exports preserve exact identity for spaces, deepLinks, and session", () => {
    expect(barrel.selectSpace).toBe(spacesMod.selectSpace);
    expect(barrel.createSpace).toBe(spacesMod.createSpace);
    expect(barrel.openDeepLink).toBe(deepLinksMod.openDeepLink);
    expect(barrel.flushPendingDeepLink).toBe(deepLinksMod.flushPendingDeepLink);
    expect(barrel.initAppSession).toBe(sessionMod.initAppSession);
    expect(barrel.hydrateBootstrapData).toBe(sessionMod.hydrateBootstrapData);
    expect(barrel.hydrateServersAndBootstrap).toBe(sessionMod.hydrateServersAndBootstrap);
    expect(barrel.switchServer).toBe(sessionMod.switchServer);
    expect(barrel.disconnectRemoteServer).toBe(sessionMod.disconnectRemoteServer);
    expect(barrel.prepareAppShutdown).toBe(sessionMod.prepareAppShutdown);
  });

  test("flushPendingDeepLink drops expired or stale-generation queued links", () => {
    barrel.bootState.set("ready");
    barrel.pendingDeepLink.set({
      rawUri: "fdb://doc/expired",
      generation: barrel.navigationGeneration(),
      queuedAt: 1_000,
    });
    expect(barrel.flushPendingDeepLink(1_000 + barrel.DEEP_LINK_QUEUE_TTL_MS + 1)).toBe(false);
    expect(barrel.pendingDeepLink()).toBe(null);

    barrel.pendingDeepLink.set({
      rawUri: "fdb://doc/stale",
      generation: barrel.navigationGeneration() - 1,
      queuedAt: 5_000,
    });
    expect(barrel.flushPendingDeepLink(5_001)).toBe(false);
    expect(barrel.pendingDeepLink()).toBe(null);
  });

  test("selectSpace bumps navigation generation and sets the active space", () => {
    const gen = barrel.navigationGeneration();
    barrel.selectSpace("space-s1d");
    expect(barrel.activeSpaceId()).toBe("space-s1d");
    expect(barrel.navigationGeneration()).toBe(gen + 1);
    barrel.activeSpaceId.set("default");
  });
});
