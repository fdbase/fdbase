import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  applyStreamEvent,
  buildHubContextTrayItems,
  computeHubTokenTelemetry,
  extractFdbCitationSources,
} from "../components/hub/hub-utils.ts";
import { fdbUriToHashRoute, parseHashRoute, serializeHashRoute } from "../lib/navigation.ts";
import { BUILTIN_SHELL_PLUGIN_IDS, registerBuiltinShellPlugins } from "../shell/builtin-plugins.ts";
import { ShellPluginRegistry } from "../shell/plugin-registry.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");

describe("ui-manifest-driven ShellPluginRegistry & dynamic navigation", () => {
  it("registers all first-party modules and third-party plugins through the same slot API and rolls back LIFO", () => {
    const registry = new ShellPluginRegistry();
    const disposeBuiltins = registerBuiltinShellPlugins(registry, { connectNavigation: true });

    try {
      for (const id of BUILTIN_SHELL_PLUGIN_IDS) {
        assert.equal(registry.hasPlugin(id), true, `Expected builtin plugin ${id} to be active`);
      }

      assert.equal(registry.getVisibleSlots("nav.workspace").length, 7);
      assert.equal(registry.getVisibleSlots("nav.operations").length, 5);
      assert.equal(registry.getVisibleSlots("view.route").length, 12);
      assert.ok(registry.getVisibleSlots("hub.contextProvider").length >= 4);
      assert.ok(registry.getVisibleSlots("command.provider").length >= 1);

      // Verify dynamic hash & fdb:// resolution for built-in slots
      assert.deepEqual(parseHashRoute("#/dev-studio/app-42?space=sales"), {
        nav: "dev_studio",
        spaceSlug: "sales",
        target: "app-42",
        query: undefined,
      });
      assert.equal(
        serializeHashRoute({ nav: "dev_studio", spaceSlug: "sales", target: "app-42" }),
        "#/dev-studio/app-42?space=sales",
      );
      assert.deepEqual(fdbUriToHashRoute("fdb://sales/meetings/meeting/mtg_7#t=02:15"), {
        nav: "meetings",
        spaceSlug: "sales",
        target: "mtg_7",
        subTarget: undefined,
        query: { t: "02:15" },
      });
      assert.deepEqual(fdbUriToHashRoute("fdb://sales/git/file/src/main.go"), {
        nav: "spaces",
        spaceSlug: "sales",
        target: "src/main.go",
        subTarget: undefined,
        query: { tab: "git" },
      });

      // Register a third-party plugin using the EXACT same API and verify dynamic route + URI dispatch
      const disposeCrm = registry.registerPlugin({
        id: "ext:crm",
        setup(ctx) {
          ctx.registerSlot({
            id: "nav.crm",
            slot: "nav.workspace",
            navKey: "crm_deals",
            order: 60,
            title: "CRM Deals",
            titleZh: "商机管理",
            extensionSlug: "ext-crm",
          });
          ctx.registerSlot({
            id: "route.crm",
            slot: "view.route",
            navKey: "crm_deals",
            order: 110,
            routeSlugs: ["crm-deals", "crm"],
            uriProviders: ["ext:crm"],
            extensionSlug: "ext-crm",
            renderTier: "l2_iframe",
            entryUrl: "/apps/crm/index.html",
          });
        },
      });

      assert.equal(registry.getVisibleSlots("nav.workspace").length, 8);
      assert.deepEqual(parseHashRoute("#/crm-deals/deal-99?space=sales"), {
        nav: "crm_deals",
        spaceSlug: "sales",
        target: "deal-99",
        query: undefined,
      });
      assert.equal(
        serializeHashRoute({ nav: "crm_deals", spaceSlug: "sales", target: "deal-99" }),
        "#/crm-deals/deal-99?space=sales",
      );
      assert.deepEqual(fdbUriToHashRoute("fdb://sales/ext:crm/deal/deal-99"), {
        nav: "crm_deals",
        spaceSlug: "sales",
        target: "deal-99",
        subTarget: undefined,
        query: undefined,
      });

      disposeCrm();
      assert.equal(registry.getVisibleSlots("nav.workspace").length, 7);
      assert.equal(registry.getRouteEntry("crm_deals"), undefined);
    } finally {
      disposeBuiltins();
    }

    assert.equal(registry.getSlots("nav.workspace").length, 0);
    assert.equal(registry.getSlots("view.route").length, 0);
  });

  it("cleanly hides disabled modules from nav and routes in minimal profile and when explicitly disabled", () => {
    const registry = new ShellPluginRegistry();
    const disposeBuiltins = registerBuiltinShellPlugins(registry, { connectNavigation: false });

    try {
      // Case 1: minimal profile with only ext-vfs active and empty slots[]
      registry.applyUIManifest({
        profile: "minimal",
        capabilities: { fts: true, native_tools: true, refinery: false, rag_pgvector: false },
        extensions: [{ slug: "ext-vfs", enabled: true }],
        slots: [],
      });

      const minWorkspaceNavs = registry.getVisibleSlots("nav.workspace").map((s) => s.navKey);
      const minOpsNavs = registry.getVisibleSlots("nav.operations").map((s) => s.navKey);
      const minCaps = registry.getCapabilitiesSnapshot();

      assert.deepEqual(minWorkspaceNavs, ["spaces"]);
      assert.deepEqual(minOpsNavs, ["approvals", "dashboard", "settings"]);
      assert.equal(minCaps.isNavEnabled("hub"), false);
      assert.equal(minCaps.isNavEnabled("spaces"), true);
      assert.equal(minCaps.isNavEnabled("approvals"), true);
      assert.equal(minCaps.isNavEnabled("dashboard"), true);
      assert.equal(minCaps.isNavEnabled("settings"), true);
      assert.equal(minCaps.isNavEnabled("meetings"), false);
      assert.equal(minCaps.isNavEnabled("projects"), false);
      assert.equal(minCaps.isNavEnabled("workflows"), false);
      assert.equal(registry.getRouteEntry("hub"), undefined);
      assert.equal(registry.getRouteEntry("meetings"), undefined);
      assert.equal(registry.getRouteEntry("dev_studio"), undefined);
      assert.ok(registry.getRouteEntry("spaces"));
      assert.ok(registry.getRouteEntry("approvals"));
      assert.ok(registry.getRouteEntry("dashboard"));
      assert.ok(registry.getRouteEntry("settings"));

      // Case 2: enterprise profile with mod-meetings explicitly disabled
      registry.applyUIManifest({
        profile: "enterprise",
        capabilities: { refinery: true, rag_pgvector: true },
        extensions: [
          { slug: "ext-vfs", enabled: true },
          { slug: "mod-projects", enabled: true },
          { slug: "mod-meetings", enabled: false },
        ],
        slots: [],
      });

      const entCaps = registry.getCapabilitiesSnapshot();
      assert.equal(entCaps.refineryEnabled, true);
      assert.equal(entCaps.ragChunksEnabled, true);
      assert.equal(entCaps.isNavEnabled("projects"), true);
      assert.equal(entCaps.isNavEnabled("meetings"), false);
      assert.equal(registry.getRouteEntry("meetings"), undefined);
      assert.ok(registry.getRouteEntry("projects"));
    } finally {
      disposeBuiltins();
    }
  });
});

describe("HubView decomposition, pure stream reducer & architectural guardrails", () => {
  it("enforces lean LOC ceilings on decomposed HubView.tsx, App.tsx, and modular types.ts barrel", () => {
    const lineCount = (rel: string) =>
      fs.readFileSync(path.join(SRC_DIR, rel), "utf8").split("\n").length;

    assert.ok(
      lineCount("components/HubView.tsx") <= 2000,
      `HubView.tsx must stay <= 2,000 LOC (got ${lineCount("components/HubView.tsx")})`,
    );
    assert.ok(
      lineCount("App.tsx") <= 1500,
      `App.tsx must stay <= 1,500 LOC (got ${lineCount("App.tsx")})`,
    );
    assert.ok(
      lineCount("types.ts") <= 20,
      `types.ts barrel must stay <= 20 LOC (got ${lineCount("types.ts")})`,
    );

    // Verify all 8 domain type modules exist
    for (const domainFile of [
      "core.ts",
      "hub.ts",
      "spaces.ts",
      "tables.ts",
      "meetings.ts",
      "projects.ts",
      "workflows.ts",
      "extensions.ts",
    ]) {
      assert.equal(
        fs.existsSync(path.join(SRC_DIR, "types", domainFile)),
        true,
        `Missing domain types module web/src/types/${domainFile}`,
      );
    }

    // Verify 1440px header title wrap fix (min-w-0 + truncate) is present
    const headerSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/hub/HubConversationHeader.tsx"),
      "utf8",
    );
    assert.ok(
      headerSrc.includes("min-w-0 flex-1 truncate") &&
        headerSrc.includes("min-w-0 max-w-full truncate font-semibold"),
      "HubConversationHeader must guard active title with min-w-0 truncate to avoid 1440px wrapping",
    );

    // Verify unstaged HCI L2Disclosure & deriveSafeSlug are preserved in HubDialogs.tsx
    const dialogsSrc = fs.readFileSync(path.join(SRC_DIR, "components/hub/HubDialogs.tsx"), "utf8");
    assert.ok(dialogsSrc.includes("ToneL2Disclosure"));
    assert.ok(dialogsSrc.includes("deriveSafeSlug"));

    // Verify zero raw err.message passthroughs across decomposed Hub & Shell modules
    const rawErrPattern = /\b\w+\s+instanceof\s+Error\s*\?\s*\w+\.message/g;
    for (const dir of ["components/hub", "shell"]) {
      const fullDir = path.join(SRC_DIR, dir);
      for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
        if (!entry.isFile() || (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx"))) {
          continue;
        }
        const content = fs.readFileSync(path.join(fullDir, entry.name), "utf8");
        assert.equal(
          rawErrPattern.test(content),
          false,
          `${dir}/${entry.name} must use formatHumanError() instead of raw err.message`,
        );
      }
    }
  });

  it("reduces Hub SSE stream events, computes token telemetry, and extracts fdb:// citations accurately", () => {
    const thinkingTimers = new Map<string, number>();
    let msgs = applyStreamEvent([], "assistant_start", { message_id: "m-1" }, thinkingTimers);
    msgs = applyStreamEvent(
      msgs,
      "thinking_delta",
      { message_id: "m-1", delta: "Checking files..." },
      thinkingTimers,
    );
    msgs = applyStreamEvent(
      msgs,
      "tool_start",
      { message_id: "m-1", tool_call_id: "tc-1", tool_name: "kb_search", args: { q: "SLA" } },
      thinkingTimers,
    );
    msgs = applyStreamEvent(
      msgs,
      "tool_end",
      { message_id: "m-1", tool_call_id: "tc-1", result: [{ title: "Handbook" }], duration_ms: 42 },
      thinkingTimers,
    );
    msgs = applyStreamEvent(
      msgs,
      "text_delta",
      {
        message_id: "m-1",
        delta: "See [Handbook](fdb://sales/vfs/file/handbook.md) for margin rules.",
      },
      thinkingTimers,
    );
    msgs = applyStreamEvent(
      msgs,
      "run.completed",
      { message_id: "m-1", status: "done" },
      thinkingTimers,
    );

    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]?.status, "done");
    assert.equal(msgs[0]?.thinking, "Checking files...");
    assert.equal(msgs[0]?.tool_calls?.[0]?.status, "done");
    assert.equal(msgs[0]?.tool_calls?.[0]?.duration_ms, 42);

    const sources = extractFdbCitationSources(msgs[0]?.content ?? "", undefined, "sales/file");
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.title, "Handbook");
    assert.equal(sources[0]?.url, "fdb://sales/vfs/file/handbook.md");

    const telemetry = computeHubTokenTelemetry({
      activeChat: {
        id: "c-1",
        backend: "conversations",
        spaceSlug: "sales",
        title: "Pricing",
        mode: "execute",
        status: "idle",
        lastSeq: 5,
        messages: msgs,
      },
      modelOptions: [{ value: "default", label: "Default", contextWindow: "128K" }],
      activeModelValue: "default",
      activeProjectId: "prj-1",
      selectedMentions: [
        {
          id: "handbook.md",
          label: "handbook.md",
          kind: "file",
          uri: "fdb://sales/vfs/file/handbook.md",
        },
      ],
      composerAttachments: [],
      disabledContextIds: new Set(),
    });
    assert.equal(telemetry.maxTokens, 128_000);
    assert.ok(telemetry.usedTokens > 0);
    assert.equal(telemetry.breakdown.files, 640);

    const trayItems = buildHubContextTrayItems({
      activeChat: {
        id: "c-1",
        backend: "conversations",
        spaceSlug: "sales",
        title: "Pricing",
        mode: "execute",
        status: "idle",
        lastSeq: 5,
        messages: msgs,
      },
      selectedSpaceName: "Sales",
      activeEmployeeLabel: "Default AI",
      activeProjectId: "prj-1",
      activeProjectName: "Q4 Deals",
      selectedMentions: [
        {
          id: "handbook.md",
          label: "handbook.md",
          kind: "file",
          uri: "fdb://sales/vfs/file/handbook.md",
        },
      ],
      composerAttachments: [],
      disabledContextIds: new Set(),
      historyAndOutputTokens: telemetry.breakdown.history + telemetry.breakdown.output,
      toneLocale: "en",
    });
    assert.ok(trayItems.some((item) => item.id === "sys:project-pack"));
    assert.ok(trayItems.some((item) => item.id === "mention:handbook.md"));
  });
});
