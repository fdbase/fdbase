import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildAgentCompletedSseNotification,
  buildApprovalNativeNotification,
  buildDesktopAutoEnrollRequest,
  buildMeetingReadySseNotification,
  canUserReadSystemInfo,
  computePostSnoozeUpdateStatus,
  computeRouteStateFromHash,
  cycleColorModePreference,
  detectApplePlatform,
  formatAppVersionDisplay,
  isEditableEventTarget,
  normalizePendingApprovalsCount,
  parseApprovalSseCount,
  readInitialHash,
  readSidebarCollapsedPref,
  resolveEffectiveNav,
  resolveNavFromUri,
  resolvePreferredSpaceSlug,
  resolveSetupDefaults,
  writeSidebarCollapsedPref,
} from "../shell/app-shell-utils.ts";
import { BUILTIN_SHELL_PLUGIN_IDS, registerBuiltinShellPlugins } from "../shell/builtin-plugins.ts";
import { ShellPluginRegistry } from "../shell/plugin-registry.ts";
import type { AuthMeResponse, SpaceSummary, SystemUpdateStatus } from "../types.ts";

function makeAuth(role: "owner" | "admin" | "member"): AuthMeResponse {
  return {
    user: {
      id: "u-1",
      org_id: "o-1",
      username: "ada",
      email: "ada@example.com",
      display_name: "Ada",
      role,
      must_change_password: false,
      locale: "en",
      timezone: "UTC",
      status: "active",
    },
    org: {
      id: "o-1",
      name: "FDBase",
      slug: "fdbase",
      mode: "enterprise",
      default_locale: "en",
      base_currency: "USD",
    },
  } as unknown as AuthMeResponse;
}

function makeSpaces(slugs: string[]): SpaceSummary[] {
  return slugs.map((slug) => ({
    id: `sp-${slug}`,
    slug,
    name: slug.toUpperCase(),
  })) as SpaceSummary[];
}

describe("App shell pure helpers: route parsing & navigation resolution", () => {
  it("computes spaces vs non-spaces route state slices accurately", () => {
    const spacesSlice = computeRouteStateFromHash({
      nav: "spaces",
      spaceSlug: "finance",
      target: "reports/q4.md",
      subTarget: "section-2",
      query: { tab: "git" },
    });
    assert.deepEqual(spacesSlice, {
      activeNav: "spaces",
      spaceSlug: "finance",
      vaultTargetFile: "reports/q4.md",
      routeTargetId: null,
      routeSubTarget: "section-2",
      routeQuery: { tab: "git" },
      lastVaultNav: "spaces",
    });

    const tablesSlice = computeRouteStateFromHash({
      nav: "tables",
      spaceSlug: "sales",
      target: "tbl_deals",
      subTarget: "rec_12",
      query: { view: "kanban" },
    });
    assert.deepEqual(tablesSlice, {
      activeNav: "tables",
      spaceSlug: "sales",
      vaultTargetFile: null,
      routeTargetId: "tbl_deals",
      routeSubTarget: "rec_12",
      routeQuery: { view: "kanban" },
      lastVaultNav: "tables",
    });

    const hubSlice = computeRouteStateFromHash({
      nav: "hub",
    });
    assert.deepEqual(hubSlice, {
      activeNav: "hub",
      spaceSlug: null,
      vaultTargetFile: null,
      routeTargetId: null,
      routeSubTarget: null,
      routeQuery: null,
      lastVaultNav: null,
    });
  });

  it("reads explicit initial hashes and falls back cleanly when no window exists", () => {
    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: true });
    try {
      assert.ok(BUILTIN_SHELL_PLUGIN_IDS.length > 0);
      assert.deepEqual(readInitialHash(), { nav: "hub" });
      assert.deepEqual(readInitialHash("#/meetings/mtg-42?space=ops"), {
        nav: "meetings",
        spaceSlug: "ops",
        target: "mtg-42",
        query: undefined,
      });
    } finally {
      dispose();
    }
  });

  it("enforces manifest-disabled fallback only once manifest is loaded", () => {
    const onlySpaces = (nav: string) => nav === "spaces";
    assert.equal(resolveEffectiveNav("meetings", false, onlySpaces, "spaces"), "meetings");
    assert.equal(resolveEffectiveNav("meetings", true, onlySpaces, "spaces"), "spaces");
    assert.equal(resolveEffectiveNav("spaces", true, onlySpaces, "spaces"), "spaces");
  });

  it("resolves external HTTPS, hash routes, and fdb:// URIs consistently", () => {
    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: true });
    const spaces = makeSpaces(["org-all", "sales", "eng"]);

    try {
      assert.deepEqual(resolveNavFromUri("   ", "org-all", spaces), { kind: "noop" });
      assert.deepEqual(resolveNavFromUri("https://fdbase.io/docs", "org-all", spaces), {
        kind: "external",
        url: "https://fdbase.io/docs",
      });
      assert.deepEqual(resolveNavFromUri("HTTP://example.com/path", "org-all", spaces), {
        kind: "external",
        url: "HTTP://example.com/path",
      });

      assert.deepEqual(resolveNavFromUri("#/tables/tbl_9?space=sales", "org-all", spaces), {
        kind: "navigate",
        nav: "tables",
        spaceSlug: "sales",
        target: "tbl_9",
        subTarget: null,
        query: null,
      });

      assert.deepEqual(
        resolveNavFromUri("fdb://sales/vfs/file/contracts/msa.pdf", "org-all", spaces),
        {
          kind: "navigate",
          nav: "spaces",
          spaceSlug: "sales",
          target: "contracts/msa.pdf",
          subTarget: null,
          query: null,
        },
      );

      // Unknown space slug in fdb:// URI is preserved rather than silently overwritten
      assert.deepEqual(
        resolveNavFromUri("fdb://archive/meetings/meeting/mtg_8", "org-all", spaces),
        {
          kind: "navigate",
          nav: "meetings",
          spaceSlug: "archive",
          target: "mtg_8",
          subTarget: null,
          query: null,
        },
      );

      // Malformed non-URI returns noop
      assert.deepEqual(resolveNavFromUri("not-a-valid-uri", "org-all", spaces), { kind: "noop" });
    } finally {
      dispose();
    }
  });
});

describe("App shell pure helpers: preferences, auth roles, spaces, and setup defaults", () => {
  it("cycles color mode preferences deterministically and handles unknown values", () => {
    assert.equal(cycleColorModePreference("light"), "dark");
    assert.equal(cycleColorModePreference("dark"), "system");
    assert.equal(cycleColorModePreference("system"), "light");
    assert.equal(cycleColorModePreference("unexpected" as "light"), "light");
  });

  it("gates system info visibility strictly to owner, admin, or authDisabled", () => {
    assert.equal(canUserReadSystemInfo(true, null), true);
    assert.equal(canUserReadSystemInfo(false, null), false);
    assert.equal(canUserReadSystemInfo(false, makeAuth("member")), false);
    assert.equal(canUserReadSystemInfo(false, makeAuth("admin")), true);
    assert.equal(canUserReadSystemInfo(false, makeAuth("owner")), true);
  });

  it("formats app version display preferring updateStatus and stripping leading v/V", () => {
    assert.equal(
      formatAppVersionDisplay({ current_version: "v1.4.2" }, { version: "v1.4.0" }),
      "1.4.2",
    );
    assert.equal(
      formatAppVersionDisplay({ current_version: "  " }, { version: "V2.0.0-rc1" }),
      "2.0.0-rc1",
    );
    assert.equal(formatAppVersionDisplay(null, null), "");
  });

  it("selects preferred space slug when current exists and falls back to first space otherwise", () => {
    const spaces = makeSpaces(["org-all", "sales", "ops"]);
    assert.equal(resolvePreferredSpaceSlug(spaces, "sales"), "sales");
    assert.equal(resolvePreferredSpaceSlug(spaces, "deleted-space"), "org-all");
    assert.equal(resolvePreferredSpaceSlug([], "org-all"), "org-all");
  });

  it("resolves setup defaults across legacy requires_bootstrap_token and setup_token_required", () => {
    assert.deepEqual(
      resolveSetupDefaults({
        default_locale: "zh-CN",
        base_currency: "CNY",
        mode: "enterprise",
        setup_token_required: true,
      }),
      {
        locale: "zh-CN",
        currency: "CNY",
        mode: "enterprise",
        setupTokenRequired: true,
      },
    );

    assert.deepEqual(
      resolveSetupDefaults({
        default_locale: "en-US",
        base_currency: "USD",
        mode: "opc",
        requires_bootstrap_token: true,
      }),
      {
        locale: "en",
        currency: "USD",
        mode: "opc",
        setupTokenRequired: true,
      },
    );

    assert.deepEqual(
      resolveSetupDefaults({
        default_locale: "fr-FR",
        base_currency: "EUR",
        mode: "enterprise",
      }),
      {
        locale: undefined,
        currency: "EUR",
        mode: "enterprise",
        setupTokenRequired: false,
      },
    );
  });

  it("detects Apple platforms from desktop flags, desktop platform, and navigator strings", () => {
    assert.equal(detectApplePlatform({ macDesktop: true }), true);
    assert.equal(detectApplePlatform({ macDesktop: false, desktopPlatform: "darwin" }), true);
    assert.equal(
      detectApplePlatform({
        macDesktop: false,
        desktopPlatform: "linux",
        navigatorPlatform: "MacIntel",
      }),
      false,
    );
    assert.equal(detectApplePlatform({ macDesktop: false, navigatorPlatform: "MacIntel" }), true);
    assert.equal(
      detectApplePlatform({ macDesktop: false, userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0)" }),
      true,
    );
    assert.equal(
      detectApplePlatform({ macDesktop: false, navigatorPlatform: "Win32", userAgent: "Windows" }),
      false,
    );
  });

  it("reads and writes sidebar collapsed preference safely even if storage throws", () => {
    const map = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };
    assert.equal(readSidebarCollapsedPref(fakeStorage), false);
    writeSidebarCollapsedPref(true, fakeStorage);
    assert.equal(readSidebarCollapsedPref(fakeStorage), true);
    writeSidebarCollapsedPref(false, fakeStorage);
    assert.equal(readSidebarCollapsedPref(fakeStorage), false);

    const brokenStorage = {
      getItem: () => {
        throw new Error("QuotaExceededError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    assert.equal(readSidebarCollapsedPref(brokenStorage), false);
    writeSidebarCollapsedPref(true, brokenStorage);
  });

  it("identifies editable DOM targets without throwing on null or plain objects", () => {
    assert.equal(isEditableEventTarget(null), false);
    assert.equal(isEditableEventTarget({ tagName: "INPUT" } as unknown as EventTarget), true);
    assert.equal(isEditableEventTarget({ tagName: "textarea" } as unknown as EventTarget), true);
    assert.equal(isEditableEventTarget({ tagName: "SELECT" } as unknown as EventTarget), true);
    assert.equal(
      isEditableEventTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget),
      true,
    );
    assert.equal(
      isEditableEventTarget({
        tagName: "SPAN",
        isContentEditable: false,
        closest: (sel: string) => (sel === '[contenteditable="true"]' ? {} : null),
      } as unknown as EventTarget),
      true,
    );
    assert.equal(
      isEditableEventTarget({
        tagName: "BUTTON",
        isContentEditable: false,
        closest: () => null,
      } as unknown as EventTarget),
      false,
    );
  });
});

describe("App shell pure helpers: SSE parsing, notifications, snooze, and desktop enroll", () => {
  it("normalizes pending approval counts and builds localized delta notifications", () => {
    assert.equal(normalizePendingApprovalsCount(-5), 0);
    assert.equal(normalizePendingApprovalsCount(3.9), 3);
    assert.equal(normalizePendingApprovalsCount(Number.NaN), 0);

    // No notification on initial hydration (prevCount === null) or unchanged/decreased counts
    assert.equal(buildApprovalNativeNotification(null, 4, "en"), null);
    assert.equal(buildApprovalNativeNotification(4, 4, "en"), null);
    assert.equal(buildApprovalNativeNotification(4, 2, "zh-CN"), null);

    const enSingle = buildApprovalNativeNotification(2, 3, "en");
    assert.deepEqual(enSingle, {
      title: "FDBase · Approval Required",
      body: "1 new pending approval (3 total). Click to review.",
      routePath: "/approvals",
      tag: "approvals-pending",
      category: "approval",
    });

    const enPlural = buildApprovalNativeNotification(1, 4, "en-US");
    assert.equal(enPlural?.body, "3 new pending approvals (4 total). Click to review.");

    const zhNotif = buildApprovalNativeNotification(0, 2, "zh-CN");
    assert.deepEqual(zhNotif, {
      title: "FDBase · 待我拍板",
      body: "新增 2 条待审批事项（当前共 2 条），点击处理",
      routePath: "/approvals",
      tag: "approvals-pending",
      category: "approval",
    });
  });

  it("parses approval SSE counts and rejects malformed/non-finite payloads", () => {
    assert.equal(parseApprovalSseCount('{"pending_count":7}'), 7);
    assert.equal(parseApprovalSseCount('{"count":3.7}'), 3);
    assert.equal(parseApprovalSseCount('{"pending_count":-2}'), 0);
    assert.equal(parseApprovalSseCount('{"other":1}'), null);
    assert.equal(parseApprovalSseCount("{bad json"), null);
    assert.equal(parseApprovalSseCount(""), null);
  });

  it("builds localized meeting-ready and agent-completed SSE notifications", () => {
    assert.deepEqual(buildMeetingReadySseNotification('{"title":"Q4 Planning"}', "en"), {
      title: "FDBase · Meeting Transcript Ready",
      body: "Q4 Planning",
      routePath: "/meetings",
      tag: "meeting-ready-Q4 Planning",
      category: "meeting",
    });
    assert.deepEqual(buildMeetingReadySseNotification("invalid", "zh-CN"), {
      title: "FDBase · 会议转写与纪要已完成",
      body: "点击查看最新会议纪要与行动项",
      routePath: "/meetings",
      tag: "meeting-ready-latest",
      category: "meeting",
    });

    assert.deepEqual(
      buildAgentCompletedSseNotification('{"summary":"Drafted contract review"}', "en"),
      {
        title: "FDBase · AI Agent Task Done",
        body: "Drafted contract review",
        routePath: "/hub",
        tag: "agent-done-Drafted contract review",
        category: "agent",
      },
    );
    assert.deepEqual(buildAgentCompletedSseNotification('{"title":"  "}', "zh-CN"), {
      title: "FDBase · AI 员工任务已完成",
      body: "后台任务已执行完毕，点击查看结果",
      routePath: "/hub",
      tag: "agent-done-latest",
      category: "agent",
    });
  });

  it("builds desktop auto-enrollment payloads with hostname/platform fallbacks", () => {
    const withHost = buildDesktopAutoEnrollRequest({
      hostname: "  Ada-MBP  ",
      deviceId: "dev-1234",
      platform: "darwin",
    });
    assert.equal(withHost.name, "Ada-MBP");
    assert.equal(withHost.scope, "personal");
    assert.equal(withHost.kind, "desktop_local");
    assert.equal(withHost.transport, "reverse_ws");
    assert.equal(withHost.max_slots, 4);
    assert.ok(withHost.slug.length > 0);

    const macFallback = buildDesktopAutoEnrollRequest({ platform: "darwin" });
    assert.equal(macFallback.name, "Mac Desktop");

    const winFallback = buildDesktopAutoEnrollRequest({ platform: "win32" });
    assert.equal(winFallback.name, "FDBase Desktop");
  });

  it("computes post-snooze update status for success, failure, and null states", () => {
    assert.equal(computePostSnoozeUpdateStatus(null, 1_000_000, true), null);

    const base = {
      current_version: "1.0.0",
      latest_version: "1.1.0",
      banner_visible: true,
    } as SystemUpdateStatus;

    const now = Date.UTC(2026, 5, 1, 12, 0, 0);
    const ok = computePostSnoozeUpdateStatus(base, now, true);
    assert.equal(ok?.banner_visible, false);
    assert.equal(ok?.snoozed_until, new Date(now + 24 * 60 * 60 * 1000).toISOString());

    const failed = computePostSnoozeUpdateStatus(base, now, false);
    assert.equal(failed?.banner_visible, false);
    assert.equal(failed?.snoozed_until, undefined);
  });
});
