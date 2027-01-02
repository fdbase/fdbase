/**
 * Unit tests for `resolveResourceDeepLink` covering meetings, calendar, workspace,
 * and route-path fallback deep links.
 */
import { describe, expect, test } from "nsh/test";
import { resolveResourceDeepLink } from "./resourceDeepLink";
import {
  activeRoute,
  activeRouteParams,
  bootState,
  navigate,
  openDeepLink,
  pendingHighlightTarget,
} from "./store";
import type { DeepLinkValidationResult } from "./types";

describe("resolveResourceDeepLink", () => {
  test("resolves fdb://<space>/meetings/meeting/<id> to meetings route with nodeId for MeetingsView", () => {
    const verdict: DeepLinkValidationResult = {
      valid: true,
      kind: "resource",
      route: "/spaces/default/resources/meetings/meeting/mtg-2027-01#minutes",
      parsed: {
        kind: "resource",
        resource: {
          raw: "fdb://default/meetings/meeting/mtg-2027-01#minutes",
          canonicalUri: "fdb://default/meetings/meeting/mtg-2027-01#minutes",
          space: "default",
          provider: "meetings",
          kind: "meeting",
          id: "mtg-2027-01",
          anchor: "minutes",
          routePath: "/spaces/default/resources/meetings/meeting/mtg-2027-01#minutes",
        },
      },
    };

    const resolved = resolveResourceDeepLink(verdict);
    expect(resolved).toEqual({
      spaceRef: "default",
      route: "meetings",
      params: { nodeId: "mtg-2027-01", anchor: "minutes" },
      highlight: {
        kind: "resource",
        id: "mtg-2027-01",
        route: "meetings",
        anchor: "minutes",
      },
    });
  });

  test("resolves meetings deep link by kind='meeting' or fallback route path without parsed metadata", () => {
    const byKind = resolveResourceDeepLink({
      valid: true,
      kind: "resource",
      parsed: {
        kind: "resource",
        resource: {
          raw: "fdb://eng/core/meeting/mtg-99",
          canonicalUri: "fdb://eng/core/meeting/mtg-99",
          space: "eng",
          provider: "core",
          kind: "meeting",
          id: "mtg-99",
          anchor: null,
          routePath: "/spaces/eng/resources/core/meeting/mtg-99",
        },
      },
    });
    expect(byKind.spaceRef).toBe("eng");
    expect(byKind.route).toBe("meetings");
    expect(byKind.params).toEqual({ nodeId: "mtg-99" });

    const byRouteOnly = resolveResourceDeepLink({
      valid: true,
      kind: "resource",
      route: "/spaces/default/resources/meetings/meeting/mtg%20encoded",
    });
    expect(byRouteOnly.route).toBe("meetings");
    expect(byRouteOnly.params).toEqual({ nodeId: "mtg encoded" });

    const rootOnly = resolveResourceDeepLink({
      valid: true,
      kind: "resource",
      route: "/meetings",
    });
    expect(rootOnly.route).toBe("meetings");
    expect(rootOnly.params).toEqual({});
    expect(rootOnly.highlight).toBeUndefined();
  });

  test("preserves calendar event deep-link resolution", () => {
    const resolved = resolveResourceDeepLink({
      valid: true,
      kind: "resource",
      route: "/spaces/default/resources/calendar/event/ev-42",
      parsed: {
        kind: "resource",
        resource: {
          raw: "fdb://default/calendar/event/ev-42",
          canonicalUri: "fdb://default/calendar/event/ev-42",
          space: "default",
          provider: "calendar",
          kind: "event",
          id: "ev-42",
          anchor: null,
          routePath: "/spaces/default/resources/calendar/event/ev-42",
        },
      },
    });
    expect(resolved.route).toBe("calendar");
    expect(resolved.params).toEqual({ eventId: "ev-42" });
  });

  test("openDeepLink dispatches fdb://default/meetings/meeting/<id> through store navigation", () => {
    const prevBoot = bootState();
    bootState.set("ready");
    navigate("calendar", {}, { bumpGeneration: false });
    try {
      openDeepLink("fdb://default/meetings/meeting/mtg-e2e-7");
      expect(activeRoute()).toBe("meetings");
      expect(activeRouteParams()).toEqual({ nodeId: "mtg-e2e-7" });
      expect(pendingHighlightTarget()?.route).toBe("meetings");
      expect(pendingHighlightTarget()?.id).toBe("mtg-e2e-7");
    } finally {
      bootState.set(prevBoot);
    }
  });
});
