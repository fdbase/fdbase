import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViteDevServer } from "vite";

import { ApiError } from "../lib/http.ts";
import { classifyHumanError, formatHumanError } from "../lib/human-error.ts";
import { en } from "../lib/locales/en.ts";
import { zhCN } from "../lib/locales/zh-CN.ts";
import { registerBuiltinShellPlugins } from "../shell/builtin-plugins.ts";
import { ShellPluginRegistry } from "../shell/plugin-registry.ts";
import {
  ShellContextProvider,
  type ShellAuthSliceInput,
  type ShellNavigationSliceInput,
  type ShellSpaceSliceInput,
  useShellAuth,
} from "../shell/shell-hooks.ts";
import type { AuthMeResponse, OrgMode, SpaceSummary } from "../types.ts";
import { createTestViteServer } from "./helpers/vite-test-server.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

function makeAuth(mode: OrgMode): AuthMeResponse {
  return {
    user: {
      id: "u-owner",
      org_id: "org-1",
      username: "owner",
      email: "owner@example.com",
      display_name: "Owner",
      role: "owner",
      locale: "zh-CN",
      timezone: "Asia/Shanghai",
      status: "active",
      must_change_password: false,
      has_password: true,
    },
    org: {
      id: "org-1",
      name: mode === "opc" ? "My Workspace" : "Acme Corp",
      mode,
      base_currency: "CNY",
      default_locale: "zh-CN",
      default_timezone: "Asia/Shanghai",
    },
  };
}

function makeSlices(mode: OrgMode): {
  auth: ShellAuthSliceInput;
  space: ShellSpaceSliceInput;
  navigation: ShellNavigationSliceInput;
} {
  const sp: SpaceSummary = {
    id: "sp-1",
    slug: "personal-owner",
    name: "Personal",
    kind: "personal",
    description: "",
    mount_path: "/spaces/personal-owner",
  };
  return {
    auth: {
      auth: makeAuth(mode),
      authDisabled: false,
      sysInfo: null,
      updateStatus: null,
      demoMode: false,
      setUpdateStatus: () => {},
      onAuthRevoked: () => {},
      onSettingsSignOut: () => {},
      onProvidersChanged: () => {},
      onOrgUpdated: () => {},
      onUserUpdated: () => {},
    },
    space: {
      spaces: [sp],
      currentSpace: sp,
      selectedSpaceSlug: sp.slug,
      workspaceLoaded: true,
      apiError: null,
      setSelectedSpaceSlug: () => {},
      onOpenCreateSpace: () => {},
      onRefreshWorkspace: async () => {},
      onWorkspaceChanged: () => {},
      onRefreshPendingApprovals: () => {},
    },
    navigation: {
      activeNav: "spaces",
      vaultTargetFile: null,
      routeTargetId: null,
      routeSubTarget: null,
      routeQuery: null,
      newChatCounter: 0,
      setVaultTargetFile: () => {},
      setRouteTargetId: () => {},
      setRouteQuery: () => {},
      navigateTo: () => {},
      syncHash: () => {},
      onNavigateUri: () => {},
    },
  };
}

describe("P0-4 / P1-1: Personal mode nav, auth hook, and human-error contracts", () => {
  it("unblocks approvals/dashboard from alwaysEnabled hardcoding while keeping settings as sole fallback and quieting personal mode nav", () => {
    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });
    try {
      // Builtin approvals and dashboard slots no longer set alwaysEnabled: true; only settings does.
      const opSlots = registry.getSlots("nav.operations");
      assert.equal(opSlots.find((s) => s.navKey === "approvals")?.alwaysEnabled, undefined);
      assert.equal(opSlots.find((s) => s.navKey === "dashboard")?.alwaysEnabled, undefined);
      assert.equal(opSlots.find((s) => s.navKey === "settings")?.alwaysEnabled, true);

      // Enterprise mode: approvals & dashboard visible in sidebar by default, and can be explicitly disabled.
      registry.setOrgMode("enterprise");
      const entOps = registry.getVisibleSlots("nav.operations").map((s) => s.navKey);
      assert.ok(entOps.includes("approvals"));
      assert.ok(entOps.includes("dashboard"));
      assert.ok(entOps.includes("settings"));

      registry.applyUIManifest({
        profile: "enterprise",
        capabilities: { approvals: false, dashboard: false },
        extensions: [],
        slots: [],
      });
      assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("approvals"), false);
      assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("dashboard"), false);
      assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("settings"), true);

      // Reset manifest capabilities & switch to personal (opc) mode.
      registry.applyUIManifest({
        profile: "enterprise",
        capabilities: {},
        extensions: [],
        slots: [],
      });
      registry.setOrgMode("opc");

      // Personal mode hides approvals & dashboard from primary nav by default, but keeps view.route accessible on demand.
      const opcOpsDefault = registry.getVisibleSlots("nav.operations").map((s) => s.navKey);
      assert.equal(opcOpsDefault.includes("approvals"), false);
      assert.equal(opcOpsDefault.includes("dashboard"), false);
      assert.equal(opcOpsDefault.includes("settings"), true);
      assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("approvals"), true);
      assert.equal(registry.getCapabilitiesSnapshot().isNavEnabled("dashboard"), true);

      // Pending approval count > 0 automatically surfaces approvals nav in personal mode; returning to 0 quiets it again.
      registry.setPendingApprovalsCount(2);
      assert.equal(
        registry.getVisibleSlots("nav.operations").some((s) => s.navKey === "approvals"),
        true,
      );
      registry.setPendingApprovalsCount(0);
      assert.equal(
        registry.getVisibleSlots("nav.operations").some((s) => s.navKey === "approvals"),
        false,
      );

      // Personal user opt-in pinning surfaces approvals & dashboard in sidebar.
      registry.setPersonalNavEnabled("approvals", true);
      registry.setPersonalNavEnabled("dashboard", true);
      const opcOpsPinned = registry.getVisibleSlots("nav.operations").map((s) => s.navKey);
      assert.ok(opcOpsPinned.includes("approvals"));
      assert.ok(opcOpsPinned.includes("dashboard"));
      assert.equal(registry.getCapabilitiesSnapshot().isPersonalNavEnabled("approvals"), true);
      assert.equal(registry.getCapabilitiesSnapshot().isPersonalNavEnabled("dashboard"), true);
    } finally {
      dispose();
    }
  });

  it("derives unified isPersonalMode from useShellAuth()", () => {
    let observedPersonal = false;
    let observedEnterprise = true;

    function Probe({ onRead }: { onRead: (v: boolean) => void }) {
      const { isPersonalMode } = useShellAuth();
      onRead(isPersonalMode);
      return React.createElement("span", null, String(isPersonalMode));
    }

    const opcSlices = makeSlices("opc");
    renderToStaticMarkup(
      React.createElement(
        ShellContextProvider,
        opcSlices,
        React.createElement(Probe, { onRead: (v) => (observedPersonal = v) }),
      ),
    );
    assert.equal(observedPersonal, true);

    const entSlices = makeSlices("enterprise");
    renderToStaticMarkup(
      React.createElement(
        ShellContextProvider,
        entSlices,
        React.createElement(Probe, { onRead: (v) => (observedEnterprise = v) }),
      ),
    );
    assert.equal(observedEnterprise, false);
  });

  it("translates single-owner self-confirm, self-approval forbidden, and multi-member downgrade errors into localized human copy", () => {
    const tZh = (key: keyof typeof zhCN) => zhCN[key];
    const tEn = (key: keyof typeof en) => en[key];

    const codes = [
      {
        status: 400,
        code: "APPROVAL_SELF_CONFIRM_REQUIRED",
        summaryKey: "humanError.code.approvalSelfConfirmRequired",
      },
      {
        status: 403,
        code: "APPROVAL_SELF_APPROVAL_FORBIDDEN",
        summaryKey: "humanError.code.approvalSelfApprovalForbidden",
      },
      {
        status: 409,
        code: "ORG_DOWNGRADE_REQUIRES_SINGLE_MEMBER",
        summaryKey: "humanError.code.orgDowngradeRequiresSingleMember",
      },
    ] as const;

    for (const tc of codes) {
      const err = new ApiError(tc.status, "raw backend detail", "raw backend detail", tc.code);
      const desc = classifyHumanError(err);
      assert.equal(desc.summaryKey, tc.summaryKey);

      const zh = formatHumanError(err, tZh);
      const en = formatHumanError(err, tEn);
      assert.ok(zh.message.length > 0 && !zh.message.includes(tc.code));
      assert.ok(en.message.length > 0 && !en.message.includes(tc.code));
    }
  });
});

describe("P0-4 / P1-1: Personal mode SSR rendering across Spaces & Settings views", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createTestViteServer(WEB_ROOT, { logLevel: "error" });
  });

  after(async () => {
    await vite?.close();
  });

  it("quiets SpacesHeaderActions proposals trigger, hides enterprise Settings tabs/meta, and exposes personal sidebar shortcuts", async () => {
    const [
      { I18nProvider, loadLocaleDict },
      { ShellContextProvider: SsrShellContextProvider },
      { SpacesHeaderActions },
      { SettingsView },
      { SettingsWorkspaceTab },
    ] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<typeof import("../lib/i18n.tsx")>,
      vite.ssrLoadModule("/src/shell/shell-hooks.ts") as Promise<
        typeof import("../shell/shell-hooks.ts")
      >,
      vite.ssrLoadModule("/src/components/spaces/SpacesHeaderActions.tsx") as Promise<
        typeof import("../components/spaces/SpacesHeaderActions.tsx")
      >,
      vite.ssrLoadModule("/src/components/SettingsView.tsx") as Promise<
        typeof import("../components/SettingsView.tsx")
      >,
      vite.ssrLoadModule("/src/components/settings/SettingsWorkspaceTab.tsx") as Promise<
        typeof import("../components/settings/SettingsWorkspaceTab.tsx")
      >,
    ]);
    await loadLocaleDict("zh-CN");

    const wrapWithMode = (mode: OrgMode, node: React.ReactElement) =>
      renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: "zh-CN" },
          React.createElement(SsrShellContextProvider, makeSlices(mode), node),
        ),
      );

    // 1. SpacesHeaderActions hides proposals trigger in personal mode when count=0, shows in enterprise mode.
    const opcHeaderHtml = wrapWithMode(
      "opc",
      React.createElement(SpacesHeaderActions, {
        hasDirtyTextDraft: false,
        uploading: false,
        refreshing: false,
        hubEnabled: true,
        pendingProposalsCount: 0,
        onUpload: () => {},
        onNewFolder: () => {},
        onNewDoc: () => {},
        onAskAssistant: () => {},
        onOpenProposals: () => {},
        onOpenHealth: () => {},
        onRefresh: () => {},
      }),
    );
    assert.equal(opcHeaderHtml.includes("spaces-proposals-trigger"), false);

    const entHeaderHtml = wrapWithMode(
      "enterprise",
      React.createElement(SpacesHeaderActions, {
        hasDirtyTextDraft: false,
        uploading: false,
        refreshing: false,
        hubEnabled: true,
        pendingProposalsCount: 0,
        onUpload: () => {},
        onNewFolder: () => {},
        onNewDoc: () => {},
        onAskAssistant: () => {},
        onOpenProposals: () => {},
        onOpenHealth: () => {},
        onRefresh: () => {},
      }),
    );
    assert.equal(entHeaderHtml.includes("spaces-proposals-trigger"), true);

    // 2. SettingsView hides both Team and Audit tabs in personal mode, and shows them in enterprise mode.
    const opcSettingsHtml = wrapWithMode(
      "opc",
      React.createElement(SettingsView, {
        auth: makeAuth("opc"),
        authDisabled: false,
        onSignOut: () => {},
      }),
    );
    assert.equal(opcSettingsHtml.includes("审计日志"), false);

    const entSettingsHtml = wrapWithMode(
      "enterprise",
      React.createElement(SettingsView, {
        auth: makeAuth("enterprise"),
        authDisabled: false,
        onSignOut: () => {},
      }),
    );
    assert.equal(entSettingsHtml.includes("审计日志"), true);

    // 3. SettingsWorkspaceTab hides enterprise tenant metadata in personal mode & shows personal nav shortcuts.
    const opcWorkspaceHtml = wrapWithMode(
      "opc",
      React.createElement(SettingsWorkspaceTab, {
        auth: makeAuth("opc"),
        authDisabled: false,
      }),
    );
    assert.equal(opcWorkspaceHtml.includes("实例与租户信息"), false);
    assert.equal(opcWorkspaceHtml.includes("租户 ID"), false);
    assert.equal(opcWorkspaceHtml.includes("侧栏常用入口"), true);
    assert.equal(opcWorkspaceHtml.includes("工作区名称"), true);

    const entWorkspaceHtml = wrapWithMode(
      "enterprise",
      React.createElement(SettingsWorkspaceTab, {
        auth: makeAuth("enterprise"),
        authDisabled: false,
      }),
    );
    assert.equal(entWorkspaceHtml.includes("实例与租户信息"), true);
    assert.equal(entWorkspaceHtml.includes("侧栏常用入口"), false);
  });
});
